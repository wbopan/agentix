import AgentixCore
import SwiftUI
import UIKit

// Native SwiftUI Level 1 Overview shared across Mac/iPad right pane and iPhone drawer.
// Pure work workspace for the current thread (Agent status/stats live in Agent Detail).
// Four focused blocks (each omitted when empty):
//   1. Progress (this conversation's `WorkProgress` checklist)
//   2. Artifacts (this conversation's deliverables; file-backed items open in FileViewer)
//   3. Threads (peers this conversation interacted with + direct subagents; top 6 + Show all)
//   4. Webpages & Remote Desktop (shown only when open in scope)

struct PaneOverviewView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let current: String
    var topPadding: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let onOpenPeer: (String) -> Void

    private static let initialAgentLimit = 6

    @State private var showAllAgents = false
    @State private var picking: IconPickerTarget?
    /// The Agents list's order (`AgentOrder`), taken when the Overview appears and again on a new
    /// peer, interaction timestamp, or state change; never while an agent streams.
    @State private var agentRank: [String] = []
    @State private var rankTime = Date().timeIntervalSince1970
    /// Restrained one-shot highlight pulse when focused from the chat Progress card's expand row.
    @State private var highlightProgress = false
    @State private var progressFocusToken: UUID?

    /// The agent this pane is about: the conversation in the main column.
    private var focusID: String { current.isEmpty ? scopeID : current }

    private var focusProgress: WorkProgress? { model.progress(for: focusID) }

    private var rawPeers: [PeerAgent] { model.peers(for: focusID) }

    private var openWebTabs: [WebTab] {
        nav.webTabs(in: scopeID)
    }

    private var openDesktopMachines: [Machine] {
        nav.openDesktopMachines(in: scopeID)
    }

    private var artifactOwnerID: String {
        if !current.isEmpty, !model.artifacts(for: current).isEmpty { return current }
        if !model.artifacts(for: scopeID).isEmpty { return scopeID }
        return focusID
    }

    private var sessionArtifacts: [ArtifactSummary] {
        model.artifacts(for: artifactOwnerID).filter { $0.userFacing ?? true }
    }

    private var hasOverviewContent: Bool {
        focusProgress != nil
            || !sessionArtifacts.isEmpty
            || !listedAgents.isEmpty
            || !openWebTabs.isEmpty
            || !openDesktopMachines.isEmpty
    }

    /// Direct subagents nested under another peer in `rawPeers`, keyed by parent session id.
    private var subagentsByParentConv: [String: [PeerAgent]] {
        var out: [String: [PeerAgent]] = [:]
        for p in rawPeers where p.isSubagent {
            if let parentConv = p.parentConversation, parentConv != focusID {
                out[parentConv, default: []].append(p)
            }
        }
        return out
    }

    /// Flat list of agents this conversation interacted with (plus its own running subagents),
    /// using the @ menus’ worker priorities before the interaction and open-frequency tie break.
    private var listedAgents: [PeerAgent] {
        AgentOrder.overviewList(
            peers: rawPeers,
            selfSessionID: focusID,
            selfBoardID: model.boardIDs[focusID],
            rank: agentRank,
            now: rankTime,
            isActive: { peer in
                let st = model.agentState(peer)
                return st.isBusy || st == .asking
            }
        )
    }

    private var agentRankSignature: String {
        AgentOrder.rankSignature(for: rawPeers)
    }

    // Wake only at the next window boundary, even if this Overview stays open with no events.
    private var nextExpiry: Double? {
        rawPeers.compactMap(\.lastWork).map { $0 + AgentOrder.workWindow }.filter { $0 >= rankTime }.min()
    }

    private func rerankAgents() {
        rankTime = Date().timeIntervalSince1970
        let rows = AgentOrder.rankRows(for: rawPeers)
        agentRank = AgentOrder.rank(rows, opens: AgentOrder.recentOpens(now: rankTime), now: rankTime)
    }

    private var peerLooks: [String: Look] {
        model.looks(of: rawPeers, parentID: focusID)
    }

    private func resolvedLook(for peer: PeerAgent, in looks: [String: Look]) -> Look {
        if let hit = looks[peer.name] { return hit }
        return model.look(of: peer.id)
    }

    var body: some View {
        let _ = Perf.count("body.PaneOverviewView")
        let pages = openWebTabs
        let desktops = openDesktopMachines
        ScrollViewReader { proxy in
            ScrollView {
                if hasOverviewContent {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        // 1. Progress
                        if let progress = focusProgress {
                            let allSteps = progress.groups.flatMap(\.steps).filter { $0.status != "cancelled" }
                            let doneSteps = allSteps.filter { $0.status == "completed" }.count
                            let progMeta = allSteps.isEmpty ? nil : "\(doneSteps) / \(allSteps.count)"
                            VStack(alignment: .leading, spacing: 6) {
                                sectionHeader("Progress", meta: progMeta)
                                OverviewCard { progressBody(progress) }
                                    .overlay(
                                        RoundedRectangle(cornerRadius: Corner.card, style: .continuous)
                                            .fill(Color.accentColor.opacity(highlightProgress ? 0.06 : 0))
                                            .allowsHitTesting(false)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: Corner.card, style: .continuous)
                                            .strokeBorder(Color.accentColor.opacity(highlightProgress ? 0.55 : 0), lineWidth: 1.5)
                                            .allowsHitTesting(false)
                                    )
                                    .animation(Motion.slow, value: highlightProgress)
                            }
                            .id(Nav.OverviewFocus.Section.progress)
                        }

                        // 2. Artifacts
                        if !sessionArtifacts.isEmpty {
                            artifactsSection(sessionArtifacts)
                        }

                        // 3. Threads (interacted peers + subagents)
                        if !listedAgents.isEmpty {
                            agentsSection
                        }

                        // 4. Browser tabs (& active Remote Desktop sessions)
                        if !pages.isEmpty {
                            webpagesSection(pages)
                        }
                        if !desktops.isEmpty {
                            remoteDesktopSection(desktops)
                        }
                    }
                    .animation(reduceMotion ? nil : Motion.slow, value: focusProgress != nil)
                    .padding(.horizontal, 16)
                    .padding(.top, topPadding)
                    .padding(.bottom, 34)
                } else {
                    ContentUnavailableView("Nothing Open", systemImage: "square.grid.2x2")
                        .frame(maxWidth: .infinity)
                        .padding(.top, topPadding + 56)
                        .padding(.horizontal, 24)
                }
            }
            .background(Color.paper)
#if targetEnvironment(macCatalyst)
            .scrollEdgeEffectHidden(true, for: .top)
#endif
            .iconPicker($picking)
            .onChange(of: focusID) { _, _ in
                showAllAgents = false
                highlightProgress = false
                progressFocusToken = nil
            }
            .onAppear {
                rerankAgents()
                applyOverviewFocus(nav.overviewFocus, proxy: proxy, animated: false)
            }
            .onChange(of: nav.overviewFocus) { _, next in
                applyOverviewFocus(next, proxy: proxy, animated: true)
            }
            .onChange(of: focusProgress != nil) { _, hasProgress in
                if hasProgress {
                    applyOverviewFocus(nav.overviewFocus, proxy: proxy, animated: true)
                }
            }
            .onChange(of: agentRankSignature) { _, _ in rerankAgents() }
            .task(id: nextExpiry) {
                guard let expiry = nextExpiry else { return }
                let delay = max(0, expiry - Date().timeIntervalSince1970)
                try? await Task.sleep(for: .seconds(delay + 0.01))
                if !Task.isCancelled { rerankAgents() }
            }
            .task(id: progressFocusToken) {
                guard progressFocusToken != nil else { return }
                try? await Task.sleep(for: .milliseconds(120))
                guard !Task.isCancelled else { return }
                withAnimation(Motion.standard) { highlightProgress = true }
                try? await Task.sleep(for: .milliseconds(750))
                guard !Task.isCancelled else { return }
                withAnimation(Motion.slow) { highlightProgress = false }
            }
            .task(id: "\(scopeID)|\(current)") {
                Task { await nav.loadMachines() }
                await model.loadPeers(focusID)
                if !current.isEmpty, model.artifacts(for: current).isEmpty {
                    Task { await model.loadArtifacts(current) }
                }
                if scopeID != current, model.artifacts(for: scopeID).isEmpty {
                    Task { await model.loadArtifacts(scopeID) }
                }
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
    }

    private func applyOverviewFocus(_ request: Nav.OverviewFocus?, proxy: ScrollViewProxy, animated: Bool) {
        guard let request, request.section == .progress else { return }
        guard request.sessionID.isEmpty || request.sessionID == focusID else { return }
        guard focusProgress != nil else { return }
        nav.overviewFocus = nil
        progressFocusToken = request.id
        let anchor = UnitPoint(x: 0.5, y: 0.18)
        if animated {
            withAnimation(Motion.slow) {
                proxy.scrollTo(Nav.OverviewFocus.Section.progress, anchor: anchor)
            }
        } else {
            proxy.scrollTo(Nav.OverviewFocus.Section.progress, anchor: anchor)
        }
    }

    // MARK: 2. Progress

    // Matched to the Composer checklist by design-lint.js.
    private enum StepRow {
        static let glyph: CGFloat = 16
#if targetEnvironment(macCatalyst)
        static let height: CGFloat = 30
        static let font: CGFloat = 14
        static let mark: CGFloat = 20
#else
        static let height: CGFloat = 36
        static let font: CGFloat = 16
        static let mark: CGFloat = 24
#endif
    }

    /// The conversation's latest checklist from its engine, one flat list with a slim completion track.
    private func progressBody(_ progress: WorkProgress) -> some View {
        let steps = progress.groups.flatMap(\.steps)
        let activeSteps = steps.filter { $0.status != "cancelled" }
        let doneCount = activeSteps.filter { $0.status == "completed" }.count
        let fraction: Double = activeSteps.isEmpty ? 0 : Double(doneCount) / Double(activeSteps.count)
        return VStack(spacing: 0) {
            if !activeSteps.isEmpty {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.line.opacity(0.45))
                        Capsule()
                            .fill(Color.green)
                            .frame(width: max(fraction > 0 ? 4 : 0, geo.size.width * fraction))
                    }
                }
                .frame(height: 4)
                .padding(.bottom, 8)
            }
            ForEach(steps) { step in
                progressStepRow(step)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func progressStepRow(_ step: WorkProgress.Step) -> some View {
        HStack(spacing: 8) {
            StepGlyph(step: step, size: StepRow.glyph)
                .frame(width: StepRow.mark)
            Text(step.title)
                .font(.system(size: StepRow.font, weight: step.status == "working" ? .medium : .regular))
                .strikethrough(step.status == "cancelled")
                .foregroundStyle(step.status == "cancelled" ? Color(.tertiaryLabel) : step.status == "working" ? Color.primary : Color.ink2)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .frame(minHeight: StepRow.height)
    }

    // MARK: 3. Threads (Interacted Peers & Subagents)

    private var agentsSection: some View {
        let rows = listedAgents
        let looks = peerLooks
        let nestedSubs = subagentsByParentConv
        let visible = showAllAgents ? rows : Array(rows.prefix(Self.initialAgentLimit))
        let hasMore = rows.count > Self.initialAgentLimit

        return VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Threads", meta: "\(rows.count)")
            OverviewCard {
                LazyVStack(spacing: 0) {
                    ForEach(Array(visible.enumerated()), id: \.element.id) { index, peer in
                        if index > 0 { rowDivider }
                        let look = resolvedLook(for: peer, in: looks)
                        peerRow(peer, look: look)
                        if !peer.isSubagent, let conv = peer.session, let mine = nestedSubs[conv], !mine.isEmpty {
                            ForEach(Array(mine.enumerated()), id: \.element.id) { k, sub in
                                subagentRow(sub, look: resolvedLook(for: sub, in: looks), last: k == mine.count - 1, stem: 26)
                            }
                        }
                    }
                    if hasMore {
                        rowDivider
                        Button {
                            guard !nav.isIgnoringDrawerTap else { return }
                            withAnimation(Motion.standard) { showAllAgents.toggle() }
                        } label: {
                            HStack(spacing: 6) {
                                Text(showAllAgents ? "Show less" : "Show all (\(rows.count))")
                                    .font(.ui(size: 14.5, weight: .medium))
                                    .foregroundStyle(Color.accentColor)
                                Spacer(minLength: 0)
                                Image(systemName: showAllAgents ? "chevron.up" : "chevron.down")
                                    .font(.system(size: ui(11.5), weight: .semibold))
                                    .foregroundStyle(Color.ink2)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .hitArea(.rect)
                        }
                        .buttonStyle(OverviewRowButtonStyle())
                    }
                }
                .animation(reduceMotion ? nil : Motion.slow, value: visible.map(\.id))
            }
        }
    }

    private func peerRow(_ p: PeerAgent, look: Look) -> some View {
        let isCurrent = p.session == current
        let role = p.isSubagent ? nil : p.subtitle
        let doing = p.isSubagent ? p.activity.flatMap { $0.isEmpty ? nil : $0 } : nil
        let badge: String? = p.isSubagent ? "Subagent" : nil
        let hasSecondLine = role != nil || doing != nil

        return Button {
            guard !nav.isIgnoringDrawerTap else { return }
            if let session = p.session { onOpenPeer(session) }
        } label: {
            HStack(alignment: hasSecondLine ? .top : .center, spacing: 11) {
                AgentIcon(look: look, size: 28, state: model.agentState(p))
                    .padding(.top, hasSecondLine ? 1 : 0)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(p.label)
                            .font(.ui(size: 16, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                        if let badge {
                            Text(badge)
                                .font(.ui(size: 12, weight: .semibold))
                                .foregroundStyle(Color.ink2)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 1)
                                .background(Color(.tertiarySystemFill), in: Capsule())
                                .fixedSize()
                        }
                        if !p.isSubagent, let conv = p.session, model.isPinned(conv) {
                            Image(systemName: "pin.fill")
                                .font(.system(size: ui(11), weight: .semibold))
                                .foregroundStyle(Color.ink2)
                                .accessibilityLabel("Pinned")
                        }
                    }
                    if let role {
                        Text(role)
                            .font(.ui(size: 14))
                            .foregroundStyle(Color.primary.opacity(0.8))
                            .lineLimit(1)
                    }
                    if let doing {
                        model.agentText(plain(doing), size: 14)
                            .font(.ui(size: 14))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                            .agentSpans()
                    }
                }
                Spacer(minLength: 6)
                HStack(spacing: 5) {
                    if p.isSubagent, let since = p.since, since > 0 {
                        Text(Self.ran(since))
                            .font(.ui(size: 13))
                            .monospacedDigit()
                            .foregroundStyle(Color.ink2)
                    } else if p.effectiveTs > 0 {
                        Text(ago(p.effectiveTs))
                            .font(.ui(size: 13))
                            .monospacedDigit()
                            .foregroundStyle(Color.ink2)
                    }
                    if !p.isSubagent || p.session != nil {
                        disclosureChevron
                    }
                }
                .padding(.top, hasSecondLine ? 2 : 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(isCurrent ? Color.primary.opacity(0.06) : Color.clear)
            .hitArea(.rect)
        }
        .buttonStyle(OverviewRowButtonStyle())
        .disabled(p.session == nil)
        .contextMenu {
            if let conv = p.session { AgentMenu(id: conv) }
        }
    }

    private func subagentRow(_ p: PeerAgent, look: Look, last: Bool, stem: CGFloat) -> some View {
        Button {
            guard !nav.isIgnoringDrawerTap, p.session != nil else { return }
            if let session = p.session { onOpenPeer(session) }
        } label: {
            HStack(spacing: 9) {
                AgentIcon(look: look, size: 18, state: model.agentState(p))
                VStack(alignment: .leading, spacing: 1) {
                    Text(p.label)
                        .font(.ui(size: 14.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                    if let doing = p.activity, !doing.isEmpty {
                        model.agentText(plain(doing), size: 13)
                            .font(.ui(size: 13))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                            .agentSpans()
                    }
                }
                Spacer(minLength: 6)
                if let since = p.since, since > 0 {
                    Text(Self.ran(since))
                        .font(.ui(size: 13))
                        .monospacedDigit()
                        .foregroundStyle(Color.ink2)
                }
            }
            .padding(.leading, stem + 20)
            .padding(.trailing, 12)
            .padding(.vertical, 7)
            .background(alignment: .leading) {
                SubagentStem(last: last)
                    .stroke(Color(.separator), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                    .frame(width: 14)
                    .padding(.leading, stem)
            }
            .hitArea(.rect)
        }
        .buttonStyle(OverviewRowButtonStyle())
        .contextMenu {
            if let conv = p.session { AgentMenu(id: conv) }
        }
    }

    /// How long a subagent has run: "40 s", "3 min", "1 h 5 min".
    private static func ran(_ since: Double) -> String {
        let s = max(0, Int(Date().timeIntervalSince1970 - since))
        if s < 60 { return "\(s) s" }
        if s < 3600 { return "\(s / 60) min" }
        return "\(s / 3600) h \(s % 3600 / 60) min"
    }

    // MARK: 4. Webpages & Remote Desktop (Shown Only When Open)

    private func webpagesSection(_ pages: [WebTab]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                sectionHeader("Webpages")
                Spacer(minLength: 0)
                Button {
                    guard !nav.isIgnoringDrawerTap else { return }
                    nav.openWeb(nil, in: scopeID)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: ui(14), weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 26, height: 26)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .help("New Web Page")
                .accessibilityLabel("New Web Page")
            }
            OverviewCard {
                VStack(spacing: 0) {
                    ForEach(Array(pages.enumerated()), id: \.element.id) { index, tab in
                        if index > 0 { rowDivider }
                        OverviewWebpageRow(tab: tab, scopeID: scopeID)
                    }
                }
            }
        }
    }

    private func remoteDesktopSection(_ machines: [Machine]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Remote Desktop")
            OverviewCard {
                VStack(spacing: 0) {
                    ForEach(Array(machines.enumerated()), id: \.element.id) { index, machine in
                        if index > 0 { rowDivider }
                        OverviewDesktopRow(machine: machine, scopeID: scopeID)
                    }
                }
            }
        }
    }

    // MARK: 5. Artifacts

    private func artifactsSection(_ artifacts: [ArtifactSummary]) -> some View {
        let owner = artifactOwnerID
        return VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Artifacts", meta: "\(artifacts.count)")
            OverviewCard {
                VStack(spacing: 0) {
                    ForEach(Array(artifacts.enumerated()), id: \.element.id) { index, item in
                        if index > 0 { rowDivider }
                        Button {
                            guard !nav.isIgnoringDrawerTap else { return }
                            if item.opensAsFile, let path = item.path {
                                nav.openFile(FileRef(path: path, machine: item.machine), in: scopeID)
                            } else {
                                nav.openArtifact(item.relPath, in: owner)
                            }
                        } label: {
                            HStack(spacing: 11) {
                                tile(symbol: item.symbolName)
                                Text(item.name)
                                    .font(.ui(size: 16, weight: .semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Spacer(minLength: 6)
                                if item.needsReview {
                                    HStack(spacing: 5) {
                                        Circle()
                                            .fill(Color.orange)
                                            .frame(width: 7, height: 7)
                                        Text("Review")
                                            .font(.ui(size: 13, weight: .semibold))
                                            .foregroundStyle(Color.orange)
                                    }
                                }
                                disclosureChevron
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .hitArea(.rect)
                        }
                        .buttonStyle(OverviewRowButtonStyle())
                    }
                }
            }
        }
    }

    // MARK: Shared Card Primitives

    private func sectionHeader(_ title: String, meta: String? = nil) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(.ui(size: 14, weight: .semibold))
                .foregroundStyle(Color.ink2)
            Spacer(minLength: 0)
            if let meta, !meta.isEmpty {
                Text(meta)
                    .font(.ui(size: 12.5, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
        .padding(.horizontal, 12)
    }

    private func tile(symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: ui(15), weight: .medium))
            .foregroundStyle(Color.ink2)
            .frame(width: 30, height: 30)
            .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
            .overlay(RoundedRectangle(cornerRadius: Corner.tile).strokeBorder(Color.line.opacity(0.65), lineWidth: 0.5))
    }

    private var disclosureChevron: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: ui(12), weight: .semibold))
            .foregroundStyle(Color.ink2)
    }

    private var rowDivider: some View {
        Divider()
            .padding(.leading, 53)
            .padding(.trailing, 12)
    }
}

private struct OverviewWebpageRow: View {
    @Environment(Nav.self) private var nav
    let tab: WebTab
    let scopeID: String
    @State private var hovering = false
    @State private var swipeOffset: CGFloat = 0

    private var isLoading: Bool { tab.isLive && tab.page.isLoading }

    private var showInlineClose: Bool {
#if targetEnvironment(macCatalyst)
        hovering
#else
        true
#endif
    }

    var body: some View {
        ZStack(alignment: .trailing) {
            if swipeOffset < -8 {
                Button(role: .destructive) {
                    withAnimation(Motion.standard) {
                        nav.closeTab(.web(tab.id), in: scopeID)
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 56)
                        .frame(maxHeight: .infinity)
                        .background(Color.red)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close Webpage")
            }

            HStack(spacing: 11) {
                Button {
                    guard !nav.isIgnoringDrawerTap else { return }
                    if swipeOffset < -10 {
                        withAnimation(Motion.standard) { swipeOffset = 0 }
                        return
                    }
                    nav.show(tab.id)
                } label: {
                    HStack(spacing: 11) {
                        Image(systemName: "globe")
                            .font(.system(size: ui(15), weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 30, height: 30)
                            .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
                            .overlay(RoundedRectangle(cornerRadius: Corner.tile).strokeBorder(Color.line.opacity(0.65), lineWidth: 0.5))
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(tab.name)
                                    .font(.ui(size: 16, weight: .semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                if isLoading {
                                    NativeSpinner(size: 13)
                                }
                            }
                            Text(tab.address.isEmpty ? "New Page" : tab.address)
                                .font(.ui(size: 14))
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
                        nav.closeTab(.web(tab.id), in: scopeID)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 24, height: 24)
                            .background(Color.primary.opacity(hovering ? 0.1 : 0.05), in: .circle)
                            .hitArea(.circle)
                    }
                    .buttonStyle(.plain)
                    .help("Close Webpage")
                    .accessibilityLabel("Close Webpage")
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: ui(12), weight: .semibold))
                    .foregroundStyle(Color.ink2)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(hovering ? Color.primary.opacity(0.05) : Color.clear)
            .offset(x: swipeOffset)
#if !targetEnvironment(macCatalyst)
            .simultaneousGesture(
                DragGesture(minimumDistance: 16)
                    .onChanged { value in
                        guard abs(value.translation.width) > abs(value.translation.height) * 1.4 else { return }
                        if value.translation.width < 0 {
                            swipeOffset = max(-68, value.translation.width)
                        } else if swipeOffset < 0 {
                            swipeOffset = min(0, swipeOffset + value.translation.width)
                        }
                    }
                    .onEnded { value in
                        withAnimation(Motion.standard) {
                            if value.translation.width < -96 {
                                nav.closeTab(.web(tab.id), in: scopeID)
                                swipeOffset = 0
                            } else if swipeOffset < -30 {
                                swipeOffset = -56
                            } else {
                                swipeOffset = 0
                            }
                        }
                    }
            )
#endif
        }
        .onHover { hovering = $0 }
        .contextMenu {
            if let url = tab.url {
                Button {
                    if let open = tab.browserURL { UIApplication.shared.open(open) }
                } label: {
                    Label("Open in Browser", systemImage: "arrow.up.right.square")
                }
                Button {
                    UIPasteboard.general.url = url
                } label: {
                    Label("Copy Link", systemImage: "link")
                }
                Divider()
            }
            Button(role: .destructive) {
                nav.closeTab(.web(tab.id), in: scopeID)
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
    @State private var swipeOffset: CGFloat = 0

    private var showInlineClose: Bool {
#if targetEnvironment(macCatalyst)
        hovering
#else
        true
#endif
    }

    var body: some View {
        ZStack(alignment: .trailing) {
            if swipeOffset < -8 {
                Button(role: .destructive) {
                    withAnimation(Motion.standard) {
                        nav.closeDesktop(machine.id, in: scopeID)
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 56)
                        .frame(maxHeight: .infinity)
                        .background(Color.red)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Disconnect Remote Desktop")
            }

            HStack(spacing: 11) {
                Button {
                    guard !nav.isIgnoringDrawerTap else { return }
                    if swipeOffset < -10 {
                        withAnimation(Motion.standard) { swipeOffset = 0 }
                        return
                    }
                    nav.openDesktop(machine.id, in: scopeID)
                } label: {
                    HStack(spacing: 11) {
                        Image(systemName: machine.isLocal ? "laptopcomputer" : "desktopcomputer")
                            .font(.system(size: ui(15), weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 30, height: 30)
                            .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
                            .overlay(RoundedRectangle(cornerRadius: Corner.tile).strokeBorder(Color.line.opacity(0.65), lineWidth: 0.5))
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(machine.name)
                                    .font(.ui(size: 16, weight: .semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Circle()
                                    .fill(machine.isLocal ? Color(.tertiaryLabel) : (machine.isOnline ? Color.green : Color(.tertiaryLabel)))
                                    .frame(width: 7, height: 7)
                            }
                            Text(machine.isLocal ? "This Mac" : machine.osLabel)
                                .font(.ui(size: 14))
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
                        nav.closeDesktop(machine.id, in: scopeID)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 24, height: 24)
                            .background(Color.primary.opacity(hovering ? 0.1 : 0.05), in: .circle)
                            .hitArea(.circle)
                    }
                    .buttonStyle(.plain)
                    .help("Disconnect")
                    .accessibilityLabel("Disconnect Remote Desktop")
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: ui(12), weight: .semibold))
                    .foregroundStyle(Color.ink2)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(hovering ? Color.primary.opacity(0.05) : Color.clear)
            .offset(x: swipeOffset)
#if !targetEnvironment(macCatalyst)
            .simultaneousGesture(
                DragGesture(minimumDistance: 16)
                    .onChanged { value in
                        guard abs(value.translation.width) > abs(value.translation.height) * 1.4 else { return }
                        if value.translation.width < 0 {
                            swipeOffset = max(-68, value.translation.width)
                        } else if swipeOffset < 0 {
                            swipeOffset = min(0, swipeOffset + value.translation.width)
                        }
                    }
                    .onEnded { value in
                        withAnimation(Motion.standard) {
                            if value.translation.width < -96 {
                                nav.closeDesktop(machine.id, in: scopeID)
                                swipeOffset = 0
                            } else if swipeOffset < -30 {
                                swipeOffset = -56
                            } else {
                                swipeOffset = 0
                            }
                        }
                    }
            )
#endif
        }
        .onHover { hovering = $0 }
        .contextMenu {
            Button(role: .destructive) {
                nav.closeDesktop(machine.id, in: scopeID)
            } label: {
                Label("Disconnect", systemImage: "network.slash")
            }
        }
    }
}

private struct OverviewCard<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        content
            .background(Color.bubble.opacity(0.75), in: .rect(cornerRadius: Corner.card))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.card)
                    .strokeBorder(Color.line.opacity(0.55), lineWidth: 0.5)
            )
            .clipShape(.rect(cornerRadius: Corner.card))
    }
}

private struct OverviewRowButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed
                    ? Color.primary.opacity(0.08)
                    : (hovering ? Color.primary.opacity(0.045) : Color.clear)
            )
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.985 : 1)
            .animation(reduceMotion ? nil : Motion.press, value: configuration.isPressed)
            .animation(Motion.quick, value: hovering)
            .onHover { hovering = $0 }
    }
}

/// The mark of a step's state, the same in every state: a 14pt circle in a 16pt box. Not started is
/// a hollow circle, working a spinner,
/// done a filled circle with a check, cancelled a circle with a bar. The transcript draws the same.
struct StepGlyph: View {
    let step: WorkProgress.Step
    /// The side of its box; the shapes are drawn for 16 and scaled.
    var size: CGFloat = 16

    var body: some View {
        Group {
            if step.status == "working" {
                NativeSpinner(size: max(10, size * 0.875))
                    .frame(width: size, height: size)
            } else {
                mark
                    .scaleEffect(size / 16)
                    .frame(width: size, height: size)
            }
        }
        .id(step.status)
        .transition(.scale(scale: 0.4).combined(with: .opacity))
        .animation(Motion.pop, value: step.status)
        .accessibilityHidden(true)
    }

    private var mark: some View {
        Group {
            switch step.status {
            case "completed":
                Circle().fill(Color.green).frame(width: 14, height: 14)
                    .overlay {
                        Path { p in
                            p.move(to: CGPoint(x: 3.9, y: 7.2))
                            p.addLine(to: CGPoint(x: 6.0, y: 9.3))
                            p.addLine(to: CGPoint(x: 10.1, y: 4.8))
                        }
                        .stroke(Color.white, style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
                    }
            case "cancelled":
                Circle().stroke(Color(.tertiaryLabel), lineWidth: 1.5).frame(width: 12.5, height: 12.5)
                    .overlay { Capsule().fill(Color(.tertiaryLabel)).frame(width: 6.9, height: 1.5) }
            default:
                Circle().stroke(Color(.tertiaryLabel), lineWidth: 1.5).frame(width: 12.5, height: 12.5)
            }
        }
        .frame(width: 16, height: 16)
    }
}

/// The line a subagent's row hangs from: down from the row above, turning right into the row's middle
/// (7 pt radius), and on down to the next subagent unless this is the last.
struct SubagentStem: Shape {
    let last: Bool

    func path(in r: CGRect) -> Path {
        var p = Path()
        let mid = r.midY, bend: CGFloat = 7
        p.move(to: CGPoint(x: r.minX, y: r.minY - 12))
        p.addLine(to: CGPoint(x: r.minX, y: mid - bend))
        p.addQuadCurve(to: CGPoint(x: r.minX + bend, y: mid), control: CGPoint(x: r.minX, y: mid))
        p.addLine(to: CGPoint(x: r.maxX, y: mid))
        if !last {
            p.move(to: CGPoint(x: r.minX, y: mid - bend))
            p.addLine(to: CGPoint(x: r.minX, y: r.maxY))
        }
        return p
    }
}

/// Loads an authenticated Swarm image path via `ChatMediaCache` (used for progress step image thumbnails).
struct SwarmAsyncImage: View {
    @Environment(AppModel.self) private var model
    let path: String
    var contentMode: ContentMode = .fit

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
                    .transition(.arrive)
            } else if failed {
                Image(systemName: "photo")
                    .font(.system(size: 20, weight: .regular))
                    .foregroundStyle(Color.ink2)
            } else {
                WaitSpinner(small: true)
            }
        }
        .animation(Motion.arrive, value: image != nil)
        .task(id: path) {
            await load()
        }
    }

    private func load() async {
        failed = false
        guard let data = await ChatMediaCache.shared.loadImageData(for: path, api: model.api) else {
            failed = true
            return
        }
        let decoded = await Task.detached(priority: .userInitiated) {
            UIImage(data: data)?.preparingForDisplay()
        }.value
        if let decoded {
            image = decoded
        } else {
            failed = true
        }
    }
}
