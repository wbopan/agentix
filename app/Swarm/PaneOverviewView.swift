import AgentixCore
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Native SwiftUI Overview shared across Mac/iPad right pane and iPhone drawer.
// Proposal A · Calm State Stream: companion collateral for the current conversation without
// multi-tab chrome or inline thread image clutter.
// - Coordinator: deterministic 4-section thread list (Needs Attention, Working, Idle, Archived)
//   with a single subtitle line under every track title (`Failed`/`Needs input`/`Unread`,
//   `Working`/`Waiting`, or `briefTitle`); deliverables & references live in `Files`
//   (deduplicated, >7d artifacts collapsed); upcoming wakes live in `Scheduled`.
// - Worker: workspace repo/branch, recent deliverables, workspace files, references, connected
//   peers, and active background webpages/desktops.

struct PaneOverviewView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let current: String
    var topPadding: CGFloat = 0
    var topScrollEdgeHard: Bool = false
    var externalFilter: Binding<OverviewFilter>? = nil
    var showFilterStrip: Bool = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
#if !os(macOS)
    @Environment(\.scenePhase) private var scenePhase
#endif
    let onOpenPeer: (String) -> Void

    @State private var filter: OverviewFilter = .all
    @State private var inspecting: AgentCardTarget?
    @State private var afterInspection: (@MainActor () -> Void)?
    @State private var hoveringTrack: String?
    // The desktop toolbar passes its store. A standalone drawer owns its own snapshot.
    @State var automationStore = AutomationStore()
    @State private var filterSyncNonce = 0
    @State private var showAllIdle = false
    @State private var showArchived = false
    @State private var showOlderArtifacts = false
    @State private var picking: IconPickerTarget?
    @State private var now: Double = Date().timeIntervalSince1970

    /// The conversation this Overview is about.
    private var focusID: String { current.isEmpty ? scopeID : current }

    private var currentFilter: OverviewFilter {
        externalFilter?.wrappedValue ?? filter
    }

    private func setFilter(_ next: OverviewFilter) {
        if let externalFilter {
            externalFilter.wrappedValue = next
        } else {
            filter = next
        }
    }

    private var overview: SessionOverview {
        model.resolvedOverview(for: focusID, now: now)
    }

    private var mergedDeliverables: [OverviewDeliverable] {
        let local = model.artifacts(for: focusID)
        return OverviewGrouping.mergedDeliverables(
            overview: overview,
            localArtifacts: local,
            sessionID: focusID,
            mainMachine: API.mainMachine
        )
    }

    private var deliverableParts: (recent: [OverviewDeliverable], older: [OverviewDeliverable]) {
        OverviewGrouping.partitionDeliverables(mergedDeliverables, now: now)
    }

    private var trackSections: OverviewTrackSections {
        OverviewGrouping.partitionTrackSections(
            overview.tracks,
            now: now,
            staleSignalWindow: model.overviewStaleSignalWindow
        )
    }

    private var openWebTabs: [WebTab] { nav.webTabs(in: scopeID) }
    private var openDesktopMachines: [Machine] { nav.openDesktopMachines(in: scopeID) }

    private var trackLooks: [String: Look] {
        let peers = (overview.tracks + overview.connected).map(\.asPeerAgent)
        return model.looks(of: peers, parentID: focusID)
    }

    private func resolvedLook(for track: OverviewTrack, in looks: [String: Look]) -> Look {
        if let hit = looks[track.name] { return hit }
        if let sid = track.session { return model.look(of: sid) }
        return model.look(of: track.name)
    }

    private var hasOtherContent: Bool {
        !overview.tracks.isEmpty
            || !overview.connected.isEmpty
            || !mergedDeliverables.isEmpty
            || !overview.references.isEmpty
            || !overview.workspace.isEmpty
            || !openWebTabs.isEmpty
            || !openDesktopMachines.isEmpty
    }

    private var refreshFailed: Bool { model.overviewRefresh.failedRefreshes.contains(focusID) }

    private var refreshNotice: some View {
        HStack {
            if let stamp = model.overviewFetchedAt[focusID] {
                let date = Date(timeIntervalSince1970: stamp).formatted(date: .abbreviated, time: .shortened)
                Text("Couldn’t refresh Overview. Last updated \(date).")
            } else {
                Text("Couldn’t refresh Overview.")
            }
            Spacer(minLength: 6)
            Button("Retry") {
                guard !nav.isIgnoringDrawerTap else { return }
                model.scheduleOverviewRefresh(for: focusID)
            }
            .buttonStyle(.borderless)
            .disabled(model.loadingOverview.contains(focusID))
        }
        .font(.caption).foregroundStyle(Color.ink2)
    }

    private var filesTabCount: Int {
        deliverableParts.recent.count + overview.workspace.files.count + overview.references.count
    }

    var body: some View {
        let _ = Perf.count("body.PaneOverviewView")
        let rows = automationStore.schedule(for: overview, in: model)
        let filters = OverviewGrouping.availableFilters(for: overview, schedule: rows)
        let activeFilter = filters.contains(currentFilter) ? currentFilter : .all
        // The refresh tracker is value state. Follow its observable request lifetime even
        // on a failed request, which deliberately leaves the previous snapshot unchanged.
        let loading = model.loadingOverview.contains(focusID)
        ScrollView {
            if !rows.isEmpty || hasOtherContent {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if showFilterStrip && !filters.isEmpty {
                        filterStrip(filters: filters, selected: activeFilter, scheduledCount: rows.count)
                    }

                    if refreshFailed { refreshNotice }
                    if automationStore.failure != nil && activeFilter == .all {
                        AutomationRefreshStatus(store: automationStore)
                    }
                    switch activeFilter {
                    case .all:
                        allContent
                    case .files:
                        filesContent
                    case .scheduled:
                        scheduledContent(rows)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, topPadding)
                .padding(.bottom, 34)
            } else if refreshFailed {
                refreshNotice.padding(.horizontal, 16).padding(.top, topPadding + 16)
            } else if automationStore.failure != nil {
                AutomationRefreshStatus(store: automationStore).padding(16)
            } else if loading || automationStore.busy {
                NativeSpinner(size: 14).padding(.top, topPadding + 48)
            } else {
                ContentUnavailableView(
                    "Nothing Attached Yet",
                    systemImage: "square.grid.2x2",
                    description: Text("Delegated tracks, deliverables, and references for this task will appear here.")
                )
                .frame(maxWidth: .infinity)
                .padding(.top, topPadding + 56)
                .padding(.horizontal, 24)
            }
        }
        .background(Color.paper)
        .refreshable {
            now = Date().timeIntervalSince1970
            Task { await nav.loadMachines() }
            async let ov: () = model.loadOverview(focusID)
            async let pr: () = model.loadPeers(focusID)
            async let ar: () = model.loadArtifacts(focusID)
            _ = await (ov, pr, ar)
            await automationStore.load(model)
            now = Date().timeIntervalSince1970
        }
#if os(macOS)
        .scrollEdgeEffectHidden(true, for: .top)
#else
        .scrollEdgeEffectStyle(topScrollEdgeHard ? .hard : .automatic, for: .top)
#endif
        .iconPicker($picking)
        .sheet(item: $inspecting, onDismiss: {
            let action = afterInspection
            afterInspection = nil
            action?()
        }) { target in
            AgentCardSheet(id: target.id, initialTab: target.initialTab) { afterInspection = $0 }
                .modifier(PreviewShortcut(nav: nav))
                .environment(model)
                .environment(nav)
        }
        .task(id: "\(focusID)|\(model.serverGeneration)") {
            // A routine or webhook may be the only content attached to this thread.
            await automationStore.load(model)
        }
        .onChange(of: focusID) { _, _ in
            setFilter(.all)
            showArchived = false
            showAllIdle = false
            showOlderArtifacts = false
            now = Date().timeIntervalSince1970
        }
        .onChange(of: filters, initial: true) { _, filters in
            if currentFilter != .all && !filters.contains(currentFilter) {
                setFilter(.all)
            }
        }
        .onChange(of: model.overviewFetchedAt[focusID]) { _, fetchedAt in
            if let fetchedAt { now = max(now, fetchedAt) }
        }
#if os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            now = Date().timeIntervalSince1970
        }
#else
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { now = Date().timeIntervalSince1970 }
        }
#endif
        .task(id: "\(scopeID)|\(current)|\(model.serverGeneration)") {
            now = Date().timeIntervalSince1970
            Task { await nav.loadMachines() }
            async let ov: () = model.loadOverview(focusID)
            async let pr: () = model.loadPeers(focusID)
            async let ar: () = model.loadArtifacts(focusID)
            _ = await (ov, pr, ar)
            now = Date().timeIntervalSince1970
            // Launch argument for screenshots: -icon <peer name> opens that agent's icon picker.
            if let name = UserDefaults.standard.string(forKey: "icon") {
                for _ in 0..<30 {
                    try? await Task.sleep(for: .seconds(1))
                    if let p = model.peers(for: focusID).first(where: { $0.name == name }),
                       let conv = p.session {
                        picking = IconPickerTarget(
                            id: conv,
                            name: p.label,
                            look: model.look(of: conv),
                            custom: [p.shape, p.color].contains { $0 != nil }
                        )
                        break
                    }
                }
            }
        }
    }

    // MARK: - Top Filter Strip (Proposal A: Threads | Files | Scheduled)

    private func filterStrip(filters: [OverviewFilter], selected: OverviewFilter, scheduledCount: Int) -> some View {
        let selection = Binding<OverviewFilter>(
            get: { selected },
            set: { next in
                if nav.isIgnoringDrawerTap {
                    filterSyncNonce &+= 1
                    return
                }
                if next != selected {
                    Haptics.selection()
                }
                if currentFilter != next {
                    setFilter(next)
                }
            }
        )
        return Picker("Filter", selection: selection) {
            ForEach(filters, id: \.self) { tab in
                Text(OverviewToolbarLayout.label(for: tab, filesCount: filesTabCount,
                                                 scheduledCount: scheduledCount, showCounts: true)).tag(tab)
            }
        }
#if os(macOS)
        .pickerStyle(.tabs)
#else
        .pickerStyle(.segmented)
        .gesture(OverviewFilterFocus(nav: nav))
#endif
        .labelsHidden()
        .id(filterSyncNonce)
        .frame(maxWidth: .infinity)
        .padding(.top, 2)
    }

    // MARK: - Threads Tab Content (Proposal A)

    @ViewBuilder
    private var allContent: some View {
        let ov = overview
        let looks = trackLooks
        let pages = openWebTabs
        let desktops = openDesktopMachines

        if ov.isCoordinator {
            let sections = trackSections

            if !refreshFailed, sections.needsAttention.isEmpty, sections.working.isEmpty, model.overviewFetchedAt[focusID] != nil {
                Text("All quiet").font(.ui(size: 13)).foregroundStyle(Color.ink2)
            }

            if !sections.needsAttention.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    sectionHeader("Needs Attention", count: sections.needsAttention.count)
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(sections.needsAttention.enumerated()), id: \.element.id) { idx, track in
                            if idx > 0 { streamDivider }
                            trackRow(track, look: resolvedLook(for: track, in: looks), bucket: .needsAttention)
                        }
                    }
                }
            }

            if !sections.working.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    sectionHeader("Working", count: sections.working.count)
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(sections.working.enumerated()), id: \.element.id) { idx, track in
                            if idx > 0 { streamDivider }
                            trackRow(track, look: resolvedLook(for: track, in: looks), bucket: .working)
                        }
                    }
                }
            }

            if !sections.idle.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    let limit = OverviewGrouping.collapsedIdleCount
                    sectionHeader("Idle", count: sections.idle.count)
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(sections.idle.prefix(showAllIdle ? sections.idle.count : limit).enumerated()), id: \.element.id) { idx, track in
                            if idx > 0 { streamDivider }
                            trackRow(track, look: resolvedLook(for: track, in: looks), bucket: .idle)
                        }
                    }
                    if sections.idle.count > limit {
                        Button(showAllIdle ? "Show less" : "Show \(sections.idle.count - limit) more") {
                            guard !nav.isIgnoringDrawerTap else { return }
                            Haptics.selection()
                            withAnimation(reduceMotion ? nil : Motion.standard) {
                                showAllIdle.toggle()
                            }
                        }
                        .hitArea(.rect)
                        .buttonStyle(.plain)
                        .font(.ui(size: 13, weight: .medium))
                        .foregroundStyle(Color.accentColor)
                    }
                }
            }

            if !sections.archived.isEmpty {
                archivedSection(sections.archived, looks: looks)
            }
        } else {
            // Standalone worker view: workspace context + recent deliverables + workspace files + references + connected.
            if let repo = ov.workspace.repo, !repo.isEmpty {
                workspaceBadge(repo: repo, branch: ov.workspace.branch)
            } else if let cwd = ov.workspace.cwd, !cwd.isEmpty, !cwd.hasSuffix("/workspace") {
                workspaceBadge(repo: (cwd as NSString).lastPathComponent, branch: nil)
            }

            let delivParts = deliverableParts
            if !delivParts.recent.isEmpty {
                deliverablesListSection(title: "Deliverables", items: delivParts.recent, showOwner: false)
            }

            if !ov.workspace.files.isEmpty {
                workspaceFilesSection(ov.workspace.files)
            }

            if !ov.references.isEmpty {
                referencesSection(ov.references)
            }

            if !ov.connected.isEmpty {
                connectedSection(ov.connected, looks: looks)
            }

            if !delivParts.older.isEmpty {
                olderArtifactsSection(delivParts.older, showOwner: false)
            }
        }

        if !pages.isEmpty {
            webpagesSection(pages)
        }
        if !desktops.isEmpty {
            remoteDesktopSection(desktops)
        }
    }

    // MARK: - Files Tab Content

    @ViewBuilder
    private var filesContent: some View {
        let ov = overview
        let delivParts = deliverableParts

        if delivParts.recent.isEmpty && delivParts.older.isEmpty && ov.workspace.files.isEmpty && ov.references.isEmpty && openWebTabs.isEmpty {
            ContentUnavailableView("No Files Yet", systemImage: "doc.on.doc")
                .frame(maxWidth: .infinity)
                .padding(.top, 36)
        } else {
            if !delivParts.recent.isEmpty {
                deliverablesListSection(title: "Recent Deliverables", items: delivParts.recent, showOwner: ov.isCoordinator)
            }
            if !ov.workspace.files.isEmpty {
                workspaceFilesSection(ov.workspace.files)
            }
            if !ov.references.isEmpty {
                referencesSection(ov.references)
            }
            if !openWebTabs.isEmpty {
                webpagesSection(openWebTabs)
            }
            if !delivParts.older.isEmpty {
                olderArtifactsSection(delivParts.older, showOwner: ov.isCoordinator)
            }
        }
    }

    // MARK: - Scheduled Tab Content

    private func scheduledContent(_ rows: [OverviewScheduleEntry]) -> some View {
        let groups = Dictionary(grouping: rows) { $0.section(now: Date(timeIntervalSince1970: now)) }
        return VStack(alignment: .leading, spacing: 14) {
            AutomationRefreshStatus(store: automationStore)
            ForEach(OverviewScheduleEntry.Section.allCases, id: \.self) { section in
                if let group = groups[section] {
                    VStack(alignment: .leading, spacing: 6) {
                        sectionHeader(section.rawValue, count: group.count)
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(group.sorted { $0.time < $1.time }) { row in
                                switch row {
                                case .watch(let watch): scheduledRow(watch)
                                case .automation(let trigger):
                                    AutomationRow(trigger: trigger, store: automationStore, onOpenOwner: onOpenPeer) {
                                        model.scheduleOverviewRefresh(for: focusID)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Track Rows (Frameless Calm State Stream — Zero Inline Images)

    private enum TrackBucket {
        case needsAttention
        case working
        case idle
        case archived
    }

    private struct TrackSubtitle {
        let badgeLabel: String?
        let badgeTint: Color
        let badgeWeight: Font.Weight
        let text: String
    }

    private func trackSubtitle(for track: OverviewTrack, bucket: TrackBucket, isLiveWorking: Bool, isWaitOnly: Bool) -> TrackSubtitle {
        switch bucket {
        case .needsAttention:
            if track.status == .failed {
                TrackSubtitle(badgeLabel: "Failed".localized, badgeTint: .red, badgeWeight: .semibold, text: plain(track.needsAttentionSubtitle))
            } else if track.status == .needsInput {
                TrackSubtitle(badgeLabel: track.inputLabel.localized, badgeTint: Color.orange, badgeWeight: .semibold, text: plain(track.needsAttentionSubtitle))
            } else {
                TrackSubtitle(badgeLabel: "Unread".localized, badgeTint: Color.accentColor, badgeWeight: .semibold, text: plain(track.needsAttentionSubtitle))
            }
        case .working:
            if isLiveWorking {
                TrackSubtitle(badgeLabel: "Working", badgeTint: Color.primary, badgeWeight: .medium, text: plain(track.workingSubtitle))
            } else if isWaitOnly {
                TrackSubtitle(badgeLabel: "Waiting".localized, badgeTint: Color.ink2, badgeWeight: .medium, text: plain(track.waitingSubtitle))
            } else {
                TrackSubtitle(badgeLabel: nil, badgeTint: Color.ink2, badgeWeight: .regular, text: plain(track.missionText))
            }
        case .idle, .archived:
            TrackSubtitle(badgeLabel: nil, badgeTint: Color.ink2, badgeWeight: .regular, text: plain(track.missionText))
        }
    }

    private func trackRow(_ track: OverviewTrack, look: Look, bucket: TrackBucket) -> some View {
        let peer = track.asPeerAgent
        let isLiveWorking = track.status == .working
        let isWaitOnly = bucket == .working && !isLiveWorking && track.hasActiveWait
        let subtitle = trackSubtitle(for: track, bucket: bucket, isLiveWorking: isLiveWorking, isWaitOnly: isWaitOnly)

        return HStack(alignment: .top, spacing: 3) {
            Button {
                if let session = track.session { inspect(session) }
            } label: {
                AgentIcon(look: look, size: 28, state: bucket == .archived ? .idle : model.agentState(peer))
                    .padding(8)
                    .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .padding(.leading, -8)
            .padding(.top, 2)
            .accessibilityLabel("Inspect \(track.label)")
            .help("Inspect \(track.label)")

            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                if let session = track.session { onOpenPeer(session) }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(track.label)
                            .font(.ui(size: 14.5, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if track.subagent {
                            Text("Subagent")
                                .font(.ui(size: 11, weight: .medium))
                                .foregroundStyle(Color.ink2)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Color.pillFill, in: Capsule())
                        }
                        Spacer(minLength: 6)
                        if hoveringTrack == track.id && track.session != nil {
                            Color.clear.frame(width: track.status == .ready ? 62 : 30, height: 1)
                        } else {
                            trackRightMeta(track, isWaitOnly: isWaitOnly)
                        }
                    }

                    if let badgeLabel = subtitle.badgeLabel {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(badgeLabel)
                                .font(.ui(size: 12.5, weight: subtitle.badgeWeight))
                                .foregroundStyle(subtitle.badgeTint)
                                .fixedSize()
                            if !subtitle.text.isEmpty {
                                model.agentText(subtitle.text, size: 12.5)
                                    .font(.ui(size: 12.5))
                                    .foregroundStyle(Color.ink2)
                                    .lineLimit(1)
                                    .agentSpans()
                            }
                        }
                    } else if !subtitle.text.isEmpty {
                        model.agentText(subtitle.text, size: 13)
                            .font(.ui(size: 13))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                            .agentSpans()
                    }
                }
                .padding(.vertical, 9)
                .hitArea(.rect)
            }
            .buttonStyle(OverviewRowButtonStyle())
        }
        .disabled(track.session == nil)
#if os(macOS)
        .overlay(alignment: .topTrailing) {
            if hoveringTrack == track.id, let session = track.session {
                HStack(spacing: 4) {
                    if track.status == .ready {
                        quickAction("Mark Read", symbol: "checkmark.circle") { model.markRead(session, force: true) }
                    }
                    if (bucket == .idle || track.status == .ready) && canArchive(track, session) {
                        quickAction("Archive", symbol: "archivebox") { nav.archive(session, model: model) }
                    } else {
                        quickAction("Inspect", symbol: "list.bullet.indent") { inspect(session) }
                    }
                }
                .padding(.top, 3)
            }
        }
        .onHover { inside in
            if inside { hoveringTrack = track.id }
            else if hoveringTrack == track.id { hoveringTrack = nil }
        }
#endif
        .contextMenu {
            if let conv = track.session { AgentMenu(id: conv) }
        }
    }

    private func inspect(_ session: String) {
        guard !nav.isIgnoringDrawerTap else { return }
        PlatformApp.resignFirstResponder()
        afterInspection = nil
        inspecting = AgentCardTarget(id: session, initialTab: .steps)
    }

#if os(macOS)
    private func canArchive(_ track: OverviewTrack, _ session: String) -> Bool {
        !track.subagent && session != model.homeSessionID && !model.archivedSessions.contains(session)
    }

    private func quickAction(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button {
            guard !nav.isIgnoringDrawerTap else { return }
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: ui(12), weight: .medium))
                .foregroundStyle(Color.ink2)
                .frame(width: 28, height: 28)
                .background(Color.pillFill, in: .circle)
                .hitArea(.circle)
        }
        .buttonStyle(.plain)
        .help(title.localized)
        .accessibilityLabel(title.localized)
    }
#endif

    @ViewBuilder
    private func trackRightMeta(_ track: OverviewTrack, isWaitOnly: Bool) -> some View {
        let hasWakeClock = (track.nextWake ?? 0) > 0
        HStack(spacing: 6) {
            if isWaitOnly && track.waitKind == .ci {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 11)).foregroundStyle(Color.ink2)
                    .accessibilityLabel("Waiting for CI")
            }
            if let wake = track.nextWake, wake > 0 {
                HStack(spacing: 3) {
                    Image(systemName: "clock")
                        .font(.system(size: ui(10.5), weight: .medium))
                    Text(clock(wake))
                        .font(.ui(size: 12))
                        .monospacedDigit()
                }
                .foregroundStyle(Color.ink2)
            }
            if !(isWaitOnly && hasWakeClock), let timeText = trackTimestamp(track) {
                Text(timeText)
                    .font(.ui(size: 12))
                    .monospacedDigit()
                    .foregroundStyle(Color.ink2)
            }
        }
    }

    private func archivedSection(_ tracks: [OverviewTrack], looks: [String: Look]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                Haptics.selection()
                withAnimation(reduceMotion ? nil : Motion.fold) {
                    showArchived.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Text("Archived")
                        .font(.ui(size: 13.5, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                    Text("\(tracks.count)")
                        .font(.ui(size: 12, weight: .medium))
                        .monospacedDigit()
                        .contentTransition(reduceMotion ? .identity : .numericText())
                        .foregroundStyle(Color(.tertiaryLabel))
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                        .font(.system(size: ui(11), weight: .semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .rotationEffect(.degrees(showArchived ? 90 : 0))
                }
                .padding(.vertical, 6)
                .hitArea(.rect)
            }
            .buttonStyle(.plain)

            FoldReveal(isExpanded: showArchived) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(tracks.enumerated()), id: \.element.id) { idx, track in
                        if idx > 0 { streamDivider }
                        OverviewArchivedRow(
                            track: track,
                            look: resolvedLook(for: track, in: looks),
                            subtitle: plain(track.missionText),
                            timeText: trackTimestamp(track),
                            onOpen: {
                                guard !nav.isIgnoringDrawerTap else { return }
                                if let session = track.session { onOpenPeer(session) }
                            },
                            onUnarchive: {
                                guard !nav.isIgnoringDrawerTap, let session = track.session else { return }
                                nav.unarchive(session, model: model)
                            }
                        )
                    }
                }
            }
        }
    }

    private func connectedSection(_ tracks: [OverviewTrack], looks: [String: Look]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Connected", count: tracks.count)
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(tracks.enumerated()), id: \.element.id) { idx, track in
                    if idx > 0 { streamDivider }
                    let bucket: TrackBucket = switch track.status {
                    case .needsInput, .ready, .failed: .needsAttention
                    case .archived: .archived
                    case .working: .working
                    case .idle: track.hasActiveWait ? .working : .idle
                    }
                    if bucket == .archived {
                        OverviewArchivedRow(
                            track: track,
                            look: resolvedLook(for: track, in: looks),
                            subtitle: plain(track.missionText),
                            timeText: trackTimestamp(track),
                            onOpen: {
                                guard !nav.isIgnoringDrawerTap else { return }
                                if let session = track.session { onOpenPeer(session) }
                            },
                            onUnarchive: {
                                guard !nav.isIgnoringDrawerTap, let session = track.session else { return }
                                nav.unarchive(session, model: model)
                            }
                        )
                    } else {
                        trackRow(track, look: resolvedLook(for: track, in: looks), bucket: bucket)
                    }
                }
            }
        }
    }

    // MARK: - Deliverables, Workspace & References (Compact Lists in Files / Worker)

    private func workspaceBadge(repo: String, branch: String?) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: ui(12.5), weight: .medium))
                .foregroundStyle(Color.ink2)
            Text(repo)
                .font(.ui(size: 13, weight: .semibold))
                .foregroundStyle(.primary)
                .lineLimit(1)
            if let branch, !branch.isEmpty {
                Text(branch)
                    .font(.ui(size: 12.5))
                    .foregroundStyle(Color.ink2)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.pillFill, in: RoundedRectangle(cornerRadius: Corner.tile, style: .continuous))
    }

    private func overviewGroupWell<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Corner.well, style: .continuous)
        return VStack(alignment: .leading, spacing: 0) {
            content()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 2)
        .background(Color.overviewWell, in: shape)
        .clipShape(shape)
        .overlay(shape.strokeBorder(Color.cardHairline, lineWidth: 0.5))
    }

    private func deliverablesListSection(title: String, items: [OverviewDeliverable], showOwner: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader(title, count: items.count)
            overviewGroupWell {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                        if idx > 0 { compactDivider }
                        fileOrRefRow(item: item, subtitle: deliverableSubtitle(item, showOwner: showOwner))
                    }
                }
            }
        }
    }

    private func olderArtifactsSection(_ items: [OverviewDeliverable], showOwner: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                Haptics.selection()
                withAnimation(reduceMotion ? nil : Motion.fold) {
                    showOlderArtifacts.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Text("Older Artifacts")
                        .font(.ui(size: 13.5, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                    Text("\(items.count)")
                        .font(.ui(size: 12, weight: .medium))
                        .monospacedDigit()
                        .contentTransition(reduceMotion ? .identity : .numericText())
                        .foregroundStyle(Color(.tertiaryLabel))
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                        .font(.system(size: ui(11), weight: .semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .rotationEffect(.degrees(showOlderArtifacts ? 90 : 0))
                }
                .padding(.vertical, 6)
                .hitArea(.rect)
            }
            .buttonStyle(.plain)

            FoldReveal(isExpanded: showOlderArtifacts) {
                overviewGroupWell {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                            if idx > 0 { compactDivider }
                            fileOrRefRow(item: item, subtitle: deliverableSubtitle(item, showOwner: showOwner))
                        }
                    }
                }
            }
        }
    }

    private func workspaceFilesSection(_ files: [OverviewDeliverable]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Workspace Files", count: files.count)
            overviewGroupWell {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(files.enumerated()), id: \.element.id) { idx, file in
                        if idx > 0 { compactDivider }
                        fileOrRefRow(item: file, subtitle: workspaceSubtitle(file))
                    }
                }
            }
        }
    }

    private func referencesSection(_ refs: [OverviewDeliverable]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("References", count: refs.count)
            overviewGroupWell {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(refs.enumerated()), id: \.element.id) { idx, ref in
                        if idx > 0 { compactDivider }
                        fileOrRefRow(item: ref, subtitle: referenceSubtitle(ref))
                    }
                }
            }
        }
    }

    private func fileOrRefRow(item: OverviewDeliverable, subtitle: String?) -> some View {
        Button {
            guard !nav.isIgnoringDrawerTap else { return }
            openDeliverable(item)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: item.symbolName)
                    .font(.system(size: ui(14), weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 24, height: 24)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(item.name)
                            .font(.ui(size: 14, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if item.needsReview == true && !model.archivedSessions.contains(item.session ?? focusID) {
                            Text("Review")
                                .font(.ui(size: 11, weight: .medium))
                                .foregroundStyle(Color.orange)
                                .fixedSize()
                        }
                    }
                    if let subtitle, !subtitle.isEmpty {
                        HStack(spacing: 4) {
                            if let sid = item.session, let owner = item.ownerLabel, !owner.isEmpty, subtitle.hasPrefix(owner) {
                                BadgeMark(look: model.look(of: sid), size: 12)
                            }
                            Text(subtitle)
                                .font(.ui(size: 12.5))
                                .foregroundStyle(Color.ink2)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                }
                Spacer(minLength: 6)
                disclosureChevron
            }
            .padding(.vertical, 8)
            .hitArea(.rect)
        }
        .buttonStyle(OverviewRowButtonStyle())
        .contextMenu { deliverableContextMenu(item) }
        .onDrag { deliverableDragProvider(item) }
    }

    private func deliverableDragProvider(_ item: OverviewDeliverable) -> NSItemProvider {
        if let externalURL = item.externalWebURL {
            let provider = NSItemProvider(object: externalURL as NSURL)
            provider.suggestedName = PreviewFilename.sanitize(item.name)
            return provider
        }
        if !item.opensAsFile, let rawURL = item.url, rawURL.hasPrefix("/v1/") {
            let appModel = model
            let name = item.name.isEmpty ? PreviewFilename.suggested(from: rawURL) : item.name
            return FileDragProvider.asyncProvider(name: name, fallbackType: .data) {
                try? await appModel.api.data(rawURL, timeout: 120)
            }
        }
        if let path = item.path, path.hasPrefix("/") {
            let fileRef = FileRef(path: path, machine: item.machine)
            let appModel = model
            return FileDragProvider.asyncProvider(name: fileRef.name, fallbackType: .data) {
                try? await appModel.api.data(fileRef.rawPath, timeout: 120)
            }
        }
        let fallback = item.relPath ?? item.name
        return NSItemProvider(object: fallback as NSString)
    }

    @ViewBuilder
    private func deliverableContextMenu(_ item: OverviewDeliverable) -> some View {
        Button {
            openDeliverable(item)
        } label: {
            Label("Open", systemImage: item.isLink ? "safari" : "doc.text")
        }
        if let externalURL = item.externalWebURL {
            if item.isLink {
                Button {
                    let resolvedNode = item.machine ?? API.machine(of: item.session ?? focusID)
                    let open = WebTab(url: externalURL, node: resolvedNode).browserURL ?? externalURL
                    PlatformApp.open(open)
                } label: {
                    Label("Open in Browser", systemImage: "arrow.up.right.square")
                }
            }
            Button {
                Pasteboard.copy(externalURL)
                Haptics.copied()
            } label: {
                Label("Copy Link", systemImage: "link")
            }
        }
        if let path = item.path, !path.isEmpty {
            Button {
                Pasteboard.string = FileRef(path: path, machine: item.machine).reference
                Haptics.copied()
            } label: {
                Label("Copy Path", systemImage: "doc.on.doc")
            }
        } else if let relPath = item.relPath, !relPath.isEmpty {
            Button {
                Pasteboard.string = relPath
                Haptics.copied()
            } label: {
                Label("Copy Path", systemImage: "doc.on.doc")
            }
        }
    }

    private func scheduledRow(_ watch: OverviewScheduled) -> some View {
        let look: Look = {
            if let sid = watch.agentSession { return model.look(of: sid) }
            return model.look(of: watch.agent)
        }()
        return Button {
            guard !nav.isIgnoringDrawerTap else { return }
            if let sid = watch.agentSession { onOpenPeer(sid) }
        } label: {
            HStack(alignment: .top, spacing: 11) {
                AgentIcon(look: look, size: 26, state: watch.agentSession.flatMap { model.agentState($0) } ?? .idle)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    model.agentText(plain(watch.title), size: 14)
                        .font(.ui(size: 14, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .agentSpans()
                    HStack(spacing: 8) {
                        if watch.paused == true {
                            Text("Paused").font(.ui(size: 12)).foregroundStyle(Color.orange)
                        } else if let cron = watch.cron {
                            Text(RoutineScheduleFormat.cadence(cron, zone: watch.timezone))
                                .font(.ui(size: 12)).foregroundStyle(Color.ink2)
                        } else if watch.at > 0 {
                            Text(Self.scheduleTimeLabel(watch.at))
                                .font(.ui(size: 12.5))
                                .monospacedDigit()
                                .foregroundStyle(Color.ink2)
                            if watch.at > now {
                                Text("in \(until(watch.at))")
                                    .font(.ui(size: 12))
                                    .monospacedDigit()
                                    .foregroundStyle(Color(.tertiaryLabel))
                            }
                        }
                        if !watch.agentLabel.isEmpty, watch.agentLabel != watch.title {
                            Text(watch.agentLabel)
                                .font(.ui(size: 12))
                                .foregroundStyle(Color(.tertiaryLabel))
                                .lineLimit(1)
                        }
                    }
                }
                Spacer(minLength: 6)
                if watch.agentSession != nil {
                    disclosureChevron
                        .padding(.top, 4)
                }
            }
            .padding(.vertical, 9)
            .hitArea(.rect)
        }
        .buttonStyle(OverviewRowButtonStyle())
        .disabled(watch.agentSession == nil)
        .contextMenu {
            if let sid = watch.agentSession {
                AgentMenu(id: sid)
            }
        }
    }

    // MARK: - Open Webpages & Remote Desktop (Preserved Without Multi-Tab Chrome)

    private func webpagesSection(_ pages: [WebTab]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                sectionHeader("Webpages", count: pages.count)
                Button {
                    guard !nav.isIgnoringDrawerTap else { return }
                    nav.openWeb(nil, in: scopeID)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: ui(13), weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 24, height: 24)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .help("New Web Page")
                .accessibilityLabel("New Web Page")
            }
            VStack(spacing: 0) {
                ForEach(Array(pages.enumerated()), id: \.element.id) { index, tab in
                    if index > 0 { compactDivider }
                    OverviewWebpageRow(tab: tab, scopeID: scopeID)
                }
            }
        }
    }

    private func remoteDesktopSection(_ machines: [Machine]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Remote Desktop", count: machines.count)
            VStack(spacing: 0) {
                ForEach(Array(machines.enumerated()), id: \.element.id) { index, machine in
                    if index > 0 { compactDivider }
                    OverviewDesktopRow(machine: machine, scopeID: scopeID)
                }
            }
        }
    }

    // MARK: - Actions & Formatting

    private func openDeliverable(_ item: OverviewDeliverable) {
        guard !nav.isIgnoringDrawerTap else { return }
        if item.isLink, let raw = item.url, let url = URL(string: raw) {
            nav.openWeb(url, in: scopeID)
            return
        }
        if item.opensAsFile, let path = item.path {
            nav.openFile(FileRef(path: path, machine: item.machine), in: scopeID)
            return
        }
        if let relPath = item.relPath, !relPath.isEmpty {
            nav.openArtifact(relPath, in: item.session ?? focusID)
            return
        }
        if let path = item.path, !path.isEmpty {
            nav.openFile(FileRef(path: path, machine: item.machine), in: scopeID)
            return
        }
        if let raw = item.url, let url = URL(string: raw) {
            nav.openWeb(url, in: scopeID)
        }
    }

    private func trackTimestamp(_ track: OverviewTrack) -> String? {
        if track.subagent, let since = track.since, since > 0 {
            return Self.ran(since)
        }
        return track.stableTs > 0 ? ago(track.stableTs) : nil
    }

    private func deliverableSubtitle(_ item: OverviewDeliverable, showOwner: Bool) -> String? {
        var parts: [String] = []
        if showOwner, let owner = item.ownerLabel, !owner.isEmpty {
            parts.append(owner)
        } else if let badge = item.badge, !badge.isEmpty {
            parts.append(badge)
        } else if let summary = item.summary, !summary.isEmpty {
            parts.append(plainPreview(summary, maxChars: 64))
        }
        if let mtime = item.mtime, mtime > 0 {
            parts.append(ago(mtime))
        }
        return parts.isEmpty ? nil : parts.joined(separator: "  ")
    }

    private func workspaceSubtitle(_ file: OverviewDeliverable) -> String? {
        let parts = [file.summary, file.badge].compactMap { $0?.isEmpty == false ? $0 : nil }
        return parts.isEmpty ? nil : parts.joined(separator: "  ")
    }

    private func referenceSubtitle(_ ref: OverviewDeliverable) -> String? {
        var parts: [String] = []
        if let badge = ref.badge, !badge.isEmpty { parts.append(badge) }
        if let mtime = ref.mtime, mtime > 0 { parts.append(ago(mtime)) }
        return parts.isEmpty ? nil : parts.joined(separator: "  ")
    }

    private static func ran(_ since: Double) -> String {
        let s = max(0, Int(Date().timeIntervalSince1970 - since))
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m" }
        return "\(s / 3600)h \(s % 3600 / 60)m"
    }

    private static func scheduleTimeLabel(_ ts: Double) -> String {
        let date = Date(timeIntervalSince1970: ts)
        let cal = Calendar.current
        let timeStr = clock(ts)
        if cal.isDateInToday(date) { return "Today \(timeStr)" }
        if cal.isDateInTomorrow(date) { return "Tomorrow \(timeStr)" }
        let df = DateFormatter()
        df.dateFormat = "MMM d HH:mm"
        return df.string(from: date)
    }

    // MARK: - Primitives

    private func sectionHeader(_ title: String, count: Int? = nil) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title.localized)
                .font(.ui(size: 13.5, weight: .semibold))
                .foregroundStyle(Color.ink2)
            Spacer(minLength: 0)
            if let count {
                Text("\(count)")
                    .font(.ui(size: 12, weight: .medium))
                    .monospacedDigit()
                    .contentTransition(reduceMotion ? .identity : .numericText())
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
    }

    private var disclosureChevron: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: ui(11.5), weight: .semibold))
            .foregroundStyle(Color(.tertiaryLabel))
    }

    private var streamDivider: some View {
        Divider()
            .padding(.leading, 39)
    }

    private var compactDivider: some View {
        Divider()
            .padding(.leading, 34)
    }
}

#if os(iOS)
/// In split view, resigning the chat during the picker's value change can restore the
/// previous segment. Release it on touch-down and leave selection entirely to UIKit.
private struct OverviewFilterFocus: UIGestureRecognizerRepresentable {
    let nav: Nav

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator()
    }

    func makeUIGestureRecognizer(context: Context) -> UITapGestureRecognizer {
        let tap = UITapGestureRecognizer()
        context.coordinator.nav = nav
        tap.delegate = context.coordinator
        tap.cancelsTouchesInView = false
        tap.delaysTouchesEnded = false
        return tap
    }

    func updateUIGestureRecognizer(_ tap: UITapGestureRecognizer, context: Context) {
        context.coordinator.nav = nav
    }

    func handleUIGestureRecognizerAction(_ tap: UITapGestureRecognizer, context: Context) {}

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        weak var nav: Nav?

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            if let nav, nav.split, !nav.isIgnoringDrawerTap, touch.view is UISegmentedControl,
               nav.rootHost.webView.containsFirstResponder {
                nav.rootHost.composer?.blur()
                dismissKeyboard()
            }
            return false
        }
    }
}
#endif

private struct OverviewWebpageRow: View {
    @Environment(Nav.self) private var nav
    let tab: WebTab
    let scopeID: String
    @State private var hovering = false

    private var isLoading: Bool { tab.isLive && tab.page.isLoading }

    private var showInlineClose: Bool {
#if os(macOS)
        hovering
#else
        true
#endif
    }

    var body: some View {
        HStack(spacing: 10) {
            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                nav.selectPaneTab(.web(tab.id), in: scopeID)
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "globe")
                        .font(.system(size: ui(14), weight: .medium))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 24, height: 24)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(tab.name)
                                .font(.ui(size: 14, weight: .medium))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if isLoading { NativeSpinner(size: 12) }
                        }
                        Text(tab.address.isEmpty ? "New Page".localized : tab.address)
                            .font(.ui(size: 12.5))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .hitArea(.rect)
            }
            .buttonStyle(.plain)

            if showInlineClose {
                Button {
                    nav.closePaneTab(.web(tab.id), in: scopeID)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 22, height: 22)
                        .background(Color.primary.opacity(hovering ? 0.08 : 0.04), in: .circle)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .help("Close Webpage")
                .accessibilityLabel("Close Webpage")
            }

            Image(systemName: "chevron.right")
                .font(.system(size: ui(11.5), weight: .semibold))
                .foregroundStyle(Color(.tertiaryLabel))
        }
        .padding(.vertical, 8)
        .onHover { hovering = $0 }
        .contextMenu {
            if let url = tab.url {
                Button {
                    if let open = tab.browserURL { PlatformApp.open(open) }
                } label: {
                    Label("Open in Browser", systemImage: "arrow.up.right.square")
                }
                Button {
                    Pasteboard.copy(url)
                    Haptics.copied()
                } label: {
                    Label("Copy Link", systemImage: "link")
                }
                Divider()
            }
            Button(role: .destructive) {
                nav.closePaneTab(.web(tab.id), in: scopeID)
            } label: {
                Label("Close", systemImage: "xmark")
            }
        }
    }
}

private struct OverviewDesktopRow: View {
    @Environment(Nav.self) private var nav
    let machine: Machine
    let scopeID: String
    @State private var hovering = false

    private var showInlineClose: Bool {
#if os(macOS)
        hovering
#else
        true
#endif
    }

    var body: some View {
        HStack(spacing: 10) {
            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                nav.openDesktop(machine.id, in: scopeID)
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: machine.isLocal ? "laptopcomputer" : "desktopcomputer")
                        .font(.system(size: ui(14), weight: .medium))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 24, height: 24)
                    Text(machine.name)
                        .font(.ui(size: 14, weight: .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                }
                .hitArea(.rect)
            }
            .buttonStyle(.plain)

            if showInlineClose {
                Button {
                    nav.closePaneTab(.desktop(machine.id), in: scopeID)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 22, height: 22)
                        .background(Color.primary.opacity(hovering ? 0.08 : 0.04), in: .circle)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .help("Disconnect")
                .accessibilityLabel("Disconnect")
            }

            Image(systemName: "chevron.right")
                .font(.system(size: ui(11.5), weight: .semibold))
                .foregroundStyle(Color(.tertiaryLabel))
        }
        .padding(.vertical, 8)
        .onHover { hovering = $0 }
    }
}

private struct OverviewArchivedRow: View {
    @Environment(AppModel.self) private var model
    let track: OverviewTrack
    let look: Look
    let subtitle: String
    let timeText: String?
    let onOpen: () -> Void
    let onUnarchive: () -> Void
    @State private var hovering = false

    private var showInlineUnarchive: Bool {
#if os(macOS)
        hovering
#else
        true
#endif
    }

    private var showTimeLabel: Bool {
#if os(macOS)
        !showInlineUnarchive
#else
        true
#endif
    }

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            Button(action: onOpen) {
                HStack(alignment: .top, spacing: 11) {
                    AgentIcon(look: look, size: 28, state: .idle)
                        .padding(.top, 1)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(track.label)
                                .font(.ui(size: 14.5, weight: .semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Spacer(minLength: 6)
                            if showTimeLabel, let timeText {
                                Text(timeText)
                                    .font(.ui(size: 12))
                                    .monospacedDigit()
                                    .foregroundStyle(Color(.tertiaryLabel))
                            }
                        }
                        if !subtitle.isEmpty {
                            model.agentText(subtitle, size: 13)
                                .font(.ui(size: 13))
                                .foregroundStyle(Color.ink2)
                                .lineLimit(1)
                                .agentSpans()
                        }
                    }
                }
                .padding(.vertical, 9)
                .hitArea(.rect)
            }
            .buttonStyle(OverviewRowButtonStyle())
            .disabled(track.session == nil)

            if showInlineUnarchive, track.session != nil {
                Button(action: onUnarchive) {
#if os(macOS)
                    Image(systemName: "arrow.up.bin")
                        .font(.system(size: ui(12.5), weight: .medium))
                        .foregroundStyle(Color.accentColor)
                        .frame(width: 28, height: 28)
                        .background(Color.pillFill, in: .circle)
                        .hitArea(.circle)
#else
                    Image(systemName: "arrow.up.bin")
                        .font(.system(size: ui(13.5), weight: .medium))
                        .foregroundStyle(Color.accentColor)
                        .frame(width: 30, height: 30)
                        .background(Color.pillFill, in: .circle)
                        .frame(width: 44, height: 44)
                        .hitArea(.circle)
#endif
                }
                .buttonStyle(.plain)
                .help("Unarchive")
                .accessibilityLabel("Unarchive \(track.label)")
            }
        }
        .onHover { hovering = $0 }
        .contextMenu {
            if let conv = track.session { AgentMenu(id: conv) }
        }
    }
}

private struct OverviewRowButtonStyle: ButtonStyle {
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, 6)
            .background(
                configuration.isPressed
                    ? Color.primary.opacity(0.06)
                    : (hovering ? Color.primary.opacity(0.03) : Color.clear),
                in: RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
            )
            .padding(.horizontal, -6)
            .onHover { hovering = $0 }
    }
}
