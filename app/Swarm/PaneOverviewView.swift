import AgentixCore
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Native SwiftUI Level 1 Overview shared across Mac/iPad right pane and iPhone drawer.
// Proposal A · Duet Stream: calm frameless paper stream of companion collateral for the current task
// (delegated tracks with real status signals + inline deliverable thumbnails, deliverables grid,
// workspace files, references, scheduled watches, and open webpages/desktops).
// Single-turn step checklists live in the composer and Agent Detail, never here.

struct PaneOverviewView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let current: String
    var topPadding: CGFloat = 0
    var topScrollEdgeHard: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let onOpenPeer: (String) -> Void

    @State private var filter: OverviewFilter = .all
    @State private var showEarlier = false
    @State private var picking: IconPickerTarget?
    @State private var now: Double = Date().timeIntervalSince1970

    /// The conversation this Overview is about.
    private var focusID: String { current.isEmpty ? scopeID : current }

    private var overview: SessionOverview {
        model.resolvedOverview(for: focusID)
    }

    private var availableFilters: [OverviewFilter] {
        OverviewGrouping.availableFilters(for: overview)
    }

    private var effectiveFilter: OverviewFilter {
        availableFilters.contains(filter) ? filter : .all
    }

    private var mergedDeliverables: [OverviewDeliverable] {
        let local = model.artifacts(for: focusID)
        return OverviewGrouping.mergedDeliverables(overview: overview, localArtifacts: local, sessionID: focusID)
    }

    private var partitionedTracks: (active: [OverviewTrack], earlier: [OverviewTrack]) {
        OverviewGrouping.partitionTracks(overview.tracks, now: now)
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

    private var hasAnyContent: Bool {
        !overview.tracks.isEmpty
            || !overview.connected.isEmpty
            || !mergedDeliverables.isEmpty
            || !overview.references.isEmpty
            || !overview.scheduled.isEmpty
            || !overview.workspace.isEmpty
            || !openWebTabs.isEmpty
            || !openDesktopMachines.isEmpty
    }

    var body: some View {
        let _ = Perf.count("body.PaneOverviewView")
        let filters = availableFilters
        let activeFilter = effectiveFilter
        ScrollView {
            if hasAnyContent {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if !filters.isEmpty {
                        filterStrip(filters: filters, selected: activeFilter)
                    }

                    switch activeFilter {
                    case .all:
                        allContent
                    case .files:
                        filesContent
                    case .scheduled:
                        scheduledContent
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, topPadding)
                .padding(.bottom, 34)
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
            now = Date().timeIntervalSince1970
        }
#if os(macOS)
        .scrollEdgeEffectHidden(true, for: .top)
        .clipped()
#else
        .scrollEdgeEffectStyle(topScrollEdgeHard ? .hard : .automatic, for: .top)
#endif
        .iconPicker($picking)
        .onChange(of: focusID) { _, _ in
            filter = .all
            showEarlier = false
            now = Date().timeIntervalSince1970
        }
        .task(id: "\(scopeID)|\(current)") {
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

    // MARK: - Top Filter Strip (Proposal A)

    private func filterStrip(filters: [OverviewFilter], selected: OverviewFilter) -> some View {
        HStack(spacing: 4) {
            ForEach(filters, id: \.self) { tab in
                let isSelected = tab == selected
                Button {
                    guard !nav.isIgnoringDrawerTap else { return }
                    if !isSelected { Haptics.selection() }
                    withAnimation(reduceMotion ? nil : Motion.quick) {
                        filter = tab
                    }
                } label: {
                    Text(tab.title)
                        .font(.ui(size: 13.5, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(isSelected ? Color.primary : Color.ink2)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 5)
                        .background(
                            isSelected ? Color.pillFill : Color.clear,
                            in: RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                        )
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
                .padHoverHighlight()
            }
            Spacer(minLength: 0)
        }
        .padding(.top, 2)
    }

    // MARK: - All Tab Content

    @ViewBuilder
    private var allContent: some View {
        let ov = overview
        let looks = trackLooks
        let pages = openWebTabs
        let desktops = openDesktopMachines

        if ov.isCoordinator {
            let parts = partitionedTracks
            if !parts.active.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    sectionHeader("Active", count: parts.active.count)
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(parts.active.enumerated()), id: \.element.id) { idx, track in
                            if idx > 0 { streamDivider }
                            trackRow(track, look: resolvedLook(for: track, in: looks), showInlineArtifacts: true)
                        }
                    }
                }
            } else if !ov.scheduled.isEmpty && parts.earlier.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    sectionHeader("Active")
                    Text("All tracks are quiet. Scheduled watches are running in Scheduled.")
                        .font(.ui(size: 13.5))
                        .foregroundStyle(Color.ink2)
                }
            }

            if !parts.earlier.isEmpty {
                earlierSection(parts.earlier, looks: looks)
            }

            // Deliverables produced directly by the coordinator itself (if not already shown inline).
            let selfDeliverables = mergedDeliverables.filter { $0.ownerName == nil || $0.ownerName == ov.agent }
            if !selfDeliverables.isEmpty {
                deliverablesGridSection(title: "Deliverables", items: Array(selfDeliverables.prefix(6)), showOwner: false)
            }

            if !ov.references.isEmpty {
                referencesSection(ov.references)
            }
        } else {
            // Standalone worker view: workspace header + deliverables grid + workspace files + references + connected.
            if let repo = ov.workspace.repo, !repo.isEmpty {
                workspaceBadge(repo: repo, branch: ov.workspace.branch)
            } else if let cwd = ov.workspace.cwd, !cwd.isEmpty, !cwd.hasSuffix("/workspace") {
                workspaceBadge(repo: (cwd as NSString).lastPathComponent, branch: nil)
            }

            if !mergedDeliverables.isEmpty {
                deliverablesGridSection(title: "Deliverables", items: mergedDeliverables, showOwner: false)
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
        let deliverables = mergedDeliverables

        if deliverables.isEmpty && ov.workspace.files.isEmpty && ov.references.isEmpty && openWebTabs.isEmpty {
            ContentUnavailableView("No Files Yet", systemImage: "doc.on.doc")
                .frame(maxWidth: .infinity)
                .padding(.top, 36)
        } else {
            if !deliverables.isEmpty {
                deliverablesGridSection(title: "Deliverables", items: deliverables, showOwner: ov.isCoordinator)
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
        }
    }

    // MARK: - Scheduled Tab Content

    @ViewBuilder
    private var scheduledContent: some View {
        let items = overview.scheduled
        if items.isEmpty {
            ContentUnavailableView("No Scheduled Watches", systemImage: "clock")
                .frame(maxWidth: .infinity)
                .padding(.top, 36)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                sectionHeader("Upcoming", count: items.count)
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.rowKey) { idx, item in
                        if idx > 0 { streamDivider }
                        scheduledRow(item)
                    }
                }
            }
        }
    }

    // MARK: - Track Rows (Frameless Duet Stream)

    private func trackRow(_ track: OverviewTrack, look: Look, showInlineArtifacts: Bool) -> some View {
        let peer = track.asPeerAgent
        let statusTint: Color? = switch track.status {
        case .needsInput: .orange
        case .ready: .green
        case .working: Color.ink2
        case .idle: nil
        }

        return VStack(alignment: .leading, spacing: 10) {
            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                if let session = track.session { onOpenPeer(session) }
            } label: {
                HStack(alignment: .top, spacing: 11) {
                    AgentIcon(look: look, size: 28, state: model.agentState(peer))
                        .padding(.top, 1)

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
                            if let timeText = trackTimestamp(track) {
                                Text(timeText)
                                    .font(.ui(size: 12))
                                    .monospacedDigit()
                                    .foregroundStyle(Color(.tertiaryLabel))
                            }
                        }

                        if statusTint != nil || !track.summary.isEmpty {
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                if let statusTint {
                                    Text(track.status.label)
                                        .font(.ui(size: 13, weight: track.status == .working ? .medium : .semibold))
                                        .foregroundStyle(statusTint)
                                        .fixedSize()
                                }
                                if !track.summary.isEmpty {
                                    model.agentText(plain(track.summary), size: 13)
                                        .font(.ui(size: 13))
                                        .foregroundStyle(Color.ink2)
                                        .lineLimit(1)
                                        .agentSpans()
                                }
                            }
                        }
                    }
                }
                .padding(.vertical, 10)
                .hitArea(.rect)
            }
            .buttonStyle(OverviewRowButtonStyle())
            .disabled(track.session == nil)
            .contextMenu {
                if let conv = track.session { AgentMenu(id: conv) }
            }

            if showInlineArtifacts, !track.artifacts.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(track.artifacts) { item in
                            OverviewDeliverableCard(item: item, compact: true, showOwner: false) {
                                openDeliverable(item)
                            }
                            .frame(width: 132)
                            .contextMenu { deliverableContextMenu(item) }
                            .onDrag { deliverableDragProvider(item) }
                        }
                    }
                }
                .padding(.leading, 39)
                .padding(.bottom, 10)
            }
        }
    }

    private func earlierSection(_ tracks: [OverviewTrack], looks: [String: Look]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                Haptics.selection()
                withAnimation(reduceMotion ? nil : Motion.standard) {
                    showEarlier.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Text("Earlier")
                        .font(.ui(size: 13.5, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                    Text("\(tracks.count)")
                        .font(.ui(size: 12, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                    Spacer(minLength: 0)
                    Image(systemName: showEarlier ? "chevron.up" : "chevron.down")
                        .font(.system(size: ui(11), weight: .semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                }
                .padding(.vertical, 6)
                .hitArea(.rect)
            }
            .buttonStyle(.plain)

            if showEarlier {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(tracks.enumerated()), id: \.element.id) { idx, track in
                        if idx > 0 { streamDivider }
                        trackRow(track, look: resolvedLook(for: track, in: looks), showInlineArtifacts: false)
                    }
                }
                .transition(.opacity)
            }
        }
    }

    private func connectedSection(_ tracks: [OverviewTrack], looks: [String: Look]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Connected", count: tracks.count)
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(tracks.enumerated()), id: \.element.id) { idx, track in
                    if idx > 0 { streamDivider }
                    trackRow(track, look: resolvedLook(for: track, in: looks), showInlineArtifacts: false)
                }
            }
        }
    }

    // MARK: - Deliverables, Workspace & References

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

    private func deliverablesGridSection(title: String, items: [OverviewDeliverable], showOwner: Bool) -> some View {
        let columns = [
            GridItem(.flexible(), spacing: 10),
            GridItem(.flexible(), spacing: 10),
        ]
        return VStack(alignment: .leading, spacing: 10) {
            sectionHeader(title, count: items.count)
            LazyVGrid(columns: columns, spacing: 10) {
                ForEach(items) { item in
                    OverviewDeliverableCard(item: item, compact: false, showOwner: showOwner) {
                        openDeliverable(item)
                    }
                    .contextMenu { deliverableContextMenu(item) }
                    .onDrag { deliverableDragProvider(item) }
                }
            }
        }
    }

    private func workspaceFilesSection(_ files: [OverviewDeliverable]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Workspace Files", count: files.count)
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(files.enumerated()), id: \.element.id) { idx, file in
                    if idx > 0 { compactDivider }
                    fileOrRefRow(item: file, subtitle: workspaceSubtitle(file))
                }
            }
        }
    }

    private func referencesSection(_ refs: [OverviewDeliverable]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("References", count: refs.count)
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(refs.enumerated()), id: \.element.id) { idx, ref in
                    if idx > 0 { compactDivider }
                    fileOrRefRow(item: ref, subtitle: referenceSubtitle(ref))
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
                    Text(item.name)
                        .font(.ui(size: 14, weight: .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.ui(size: 12.5))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer(minLength: 6)
                disclosureChevron
            }
            .padding(.vertical, 9)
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
                        Text(Self.scheduleTimeLabel(watch.at))
                            .font(.ui(size: 12.5))
                            .monospacedDigit()
                            .foregroundStyle(Color.ink2)
                        Text("in \(until(watch.at))")
                            .font(.ui(size: 12))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))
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
            .padding(.vertical, 10)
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

    // MARK: - Open Webpages & Remote Desktop (Preserved When Active)

    private func webpagesSection(_ pages: [WebTab]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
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
        VStack(alignment: .leading, spacing: 8) {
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
        return track.effectiveTs > 0 ? ago(track.effectiveTs) : nil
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
            Text(title)
                .font(.ui(size: 13.5, weight: .semibold))
                .foregroundStyle(Color.ink2)
            Spacer(minLength: 0)
            if let count {
                Text("\(count)")
                    .font(.ui(size: 12, weight: .medium))
                    .monospacedDigit()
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
                        Text(tab.address.isEmpty ? "New Page" : tab.address)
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
        .padding(.vertical, 9)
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
        .padding(.vertical, 9)
        .onHover { hovering = $0 }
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
