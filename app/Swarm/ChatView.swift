import AgentixCore
import PhotosUI
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import UniformTypeIdentifiers

/// `-step` opens its step once per launch.
@MainActor private var launchStepShown = false
/// `-agentCard` opens the current conversation's Agent Detail sheet once per launch (simulator screenshots).
@MainActor private var launchAgentCardShown = false

struct PreviewRequest: Identifiable {
    let id = UUID()
    let urls: [String]
    let index: Int
    let draftID: UUID?
    let sourceRect: CGRect?

    init(urls: [String], index: Int, draftID: UUID?, sourceRect: CGRect? = nil) {
        self.urls = urls
        self.index = index
        self.draftID = draftID
        self.sourceRect = sourceRect
    }
}

struct AgentCardTarget: Identifiable, Equatable {
    let id: String
    let initialTab: AgentDetailTab
}

/// One conversation. The native shell owns the navigation bar, toolbar, sheets and pickers;
/// `ChatWebHost` renders the scrollable transcript and floating Liquid Glass composer.
@MainActor
final class OwnHost {
    lazy var host = ChatWebHost()
}

/// Calls `changed` when `value` changes. What `value` reads is observed by this view alone.
private struct Watch<Value: Equatable>: View {
    let value: () -> Value
    let changed: () -> Void

    var body: some View {
        Color.clear.onChange(of: value()) { _, _ in changed() }
    }
}

/// Isolates peer status observation for the right-pane toolbar button so peer state updates do not
/// re-evaluate `ChatView.body` or re-layout the navigation bar. Shows only the orange dot when a
/// peer waits on a question (no green working dot).
private struct PaneStatusDot: View {
    @Environment(AppModel.self) private var model
    let sessionID: String

    var body: some View {
        let currentPeers = model.peers(for: sessionID)
        if currentPeers.contains(where: { model.agentState($0) == .asking }) {
            Circle().fill(Color.orange)
                .frame(width: 8, height: 8)
                .offset(x: 4, y: -4)
        }
    }
}

struct ChatView: View {
#if os(macOS)
    @Environment(\.chatColumnWidth) private var chatColumnWidth
    @Environment(\.detailColumnWidth) private var detailColumnWidth
    @Environment(\.windowTopInset) private var windowTopInset
    /// The title item's committed leading edge and window width; zero until first measured.
    @State private var titleItemMinX: CGFloat = 0
    @State private var titleItemWindowWidth: CGFloat = 0
#endif
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.settingsOpener) private var settingsOpener
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let sessionID: String
    private let sharedHost: ChatWebHost?
    /// A member's conversation in the pane beside its swarm: no navigation bar of its own.
    private let inPane: Bool
    /// This chat's own web view when none is shared, made on first use. A view keeps its state
    /// when the stack hands it a different `sharedHost`, so this must not depend on the first one.
    @State private var own = OwnHost()

    // Paging depth belongs to this visit. A switch always lands at the tail.
    @State private var shown = TranscriptWindow.defaultMinItems
    @State private var selectedStep: Item?
    @State private var reasoningTurn: ReasoningTurn?
    @State private var selectedBoard: BoardMessage?
    @State private var markdown: MarkdownSource?
    @State private var previewImages: PreviewRequest?
    @State private var agentCard: AgentCardTarget?
    @State private var pendingAgentCardAction: (@MainActor () -> Void)?
    @State private var photoDraftID: UUID?
    @State private var fileDraftID: UUID?
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var photos: [PhotosPickerItem] = []

    // Diffing snapshot so streaming updates push compact throttled `patch` messages.
    @State private var lastSessionID: String?
    @State private var lastHadDetail = false
    @State private var lastDetailSnapshotVersion = 0
    @State private var lastItems: [String: Item] = [:]
    @State private var lastSnapshot: SessionSnapshot?
    /// Tracks which session ID this view currently holds in `model.visibleSessionIDs`.
    @State private var trackedVisibleID: String?
    @State private var hostOwnerID = UUID()

    init(sessionID: String, sharedHost: ChatWebHost?, inPane: Bool = false) {
        self.sessionID = sessionID
        self.sharedHost = sharedHost
        self.inPane = inPane
    }

    private var host: ChatWebHost { sharedHost ?? own.host }

    private var detail: SessionDetail? { model.details[sessionID] }
    private var state: SessionState? { detail?.state }
    private var summary: SessionSummary? { model.summary(sessionID) }
    private var peers: [PeerAgent] { model.peers(for: sessionID) }
    private var peer: PeerAgent? { model.peer(for: sessionID) }
    /// The same name the chat list, the Overview and the peer capsule show.
    private var title: String {
        if let t = summary?.title, !t.isEmpty { return plain(t) }
        return peer?.label ?? ""
    }
    private func resolvedModel(in models: [ModelInfo]) -> String? {
        for raw in [detail?.state.model, summary?.model] {
            if let canonical = model.canonicalModelID(raw, in: models) {
                return canonical
            }
        }
        return nil
    }

    private struct SessionSnapshot: Equatable {
        var title: String
        var state: String
        var working: Bool
        var question: Question?
        var error: String?
        var readOnly: Bool
        var readOnlyText: String
        var model: String?
        var models: [ModelInfo]
        var chip: ModelChip?
        var peers: [PeerAgent]
        /// Each peer's state from `AppModel.agentState`, by peer id.
        var peerStates: [String: AgentState]
        /// Peer ids (`PeerAgent.id`) whose conversation currently has an unread visible reply.
        var peerUnread: Set<String>
        /// Each peer's mark from `AppModel.looks(of:)`, by peer name.
        var peerLooks: [String: Look]
        var artifacts: [ArtifactSummary]
        var progress: WorkProgress?
        var liveSummary: LiveSummary?
        var hasOlder: Bool
        var refreshing: Bool
        var connection: String
        var look: Look?
        var lookState: AgentState?
        var nextWake: Double?
        var nextWakeTitle: String?
        var backgroundTasks: [BackgroundTask]
    }

    private var offlineNotice: String? {
        guard let state = detail?.state, state.offline == true else { return nil }
        let owner = state.machine ?? model.overviewBySession[sessionID]?.workspace.machine ?? API.machine(of: sessionID)
        guard let owner, !owner.isEmpty else { return "Machine offline".localized }
        let name = nav.machines.first { $0.id == owner && !$0.name.isEmpty }?.name ?? owner
        return "\(name) is offline"
    }

    private var syncToken: Int {
        Perf.time("ChatView.syncToken") { computeSyncToken() }
    }

    private func computeSyncToken() -> Int {
        var h = Hasher()
        h.combine(sessionID)
        h.combine(shown)
        // The chat's transcript and state by how often they changed, not by their content: hashing
        // every item's text on each evaluation cost more than sending the change to the page.
        h.combine(model.details.revision(sessionID))
        h.combine(model.detailSnapshotVersion[sessionID] ?? 0)
        h.combine(model.isRefreshing(sessionID))
        h.combine(model.readStates.revision(sessionID))
        h.combine(model.artifacts(for: sessionID))
        h.combine(model.progress(for: sessionID))
        h.combine(model.liveSummary(for: sessionID))
        let currentPeers = peers
        h.combine(currentPeers)
        h.combine(currentPeers.map { model.agentState($0) })
        h.combine(currentPeers.map { !$0.isSubagent && ($0.session.map { model.hasUnread($0) } ?? false) })
        h.combine(title)
        h.combine(summary?.model)
        h.combine(summary?.account)
        h.combine(model.meta?.models)
        h.combine(model.pickerUsage)
        h.combine(model.meta?.engines)
        h.combine(model.connected)
        h.combine(model.reconnecting)
        h.combine(model.connectionTrouble)
        h.combine(model.connectionNotice)
        h.combine(offlineNotice)
        h.combine(model.otherRouteTitle)
        h.combine(model.loadedOnce)
        h.combine(model.failed[sessionID])
        h.combine(model.lastError)
        h.combine(look?.shape)
        h.combine(look?.hex)
        h.combine(headerState)
        return h.finalize()
    }

    /// True when keyboard shortcuts should act on this chat (routing between main column and right member pane).
    private var handlesCommands: Bool {
        if inPane {
            return nav.isPaneActive && nav.paneMember == sessionID
        }
        return !nav.isPaneActive && nav.active == sessionID
    }

    var body: some View {
        let _ = Perf.count("body.ChatView")
        if inPane {
#if os(macOS)
            chat
                .ignoresSafeArea(.container, edges: [.top, .bottom])
                .overlay(alignment: .top) {
                    archivedBannerOverlay(topPadding: 10)
                }
                .onAppear { applyMacPaneHeaderChrome() }
                .onChange(of: sessionID) { _, _ in applyMacPaneHeaderChrome() }
#else
            chat
                .ignoresSafeArea(.container, edges: [.top, .bottom])
                .ignoresSafeArea(.keyboard, edges: .bottom)
                .overlay(alignment: .top) {
                    archivedBannerOverlay(topPadding: nav.split ? 10 : MembersView.topBarHeight + 10)
                }
                .onAppear { applyIOSPaneHeaderChrome() }
                .onChange(of: nav.split) { _, _ in applyIOSPaneHeaderChrome() }
                .onChange(of: sessionID) { _, _ in applyIOSPaneHeaderChrome() }
#endif
        } else {
            mainChatContent
                .navigationTitle(title)
                .inlineNavigationTitle()
                .toolbar { toolbar }
#if os(macOS)
                // `MacChatHeaderBar` renders the column titlebar; keep the shared window toolbar
                // transparent so the right pane stays unaffected.
                .toolbar(removing: .title)
                .toolbarBackgroundVisibility(.hidden, for: .windowToolbar)
                .onAppear { applyMacHeaderInsets() }
                .onChange(of: windowTopInset) { _, _ in applyMacHeaderInsets() }
                .onChange(of: sessionID) { _, _ in applyMacHeaderInsets() }
#else
                .navigationBarBackgroundHidden()
                .onAppear { applyIOSMainHeaderChrome() }
                .onChange(of: nav.split) { _, _ in applyIOSMainHeaderChrome() }
                .onChange(of: sessionID) { _, _ in applyIOSMainHeaderChrome() }
#endif
        }
    }

    private var isArchivedSession: Bool {
        !sessionID.hasPrefix("new-") && model.archivedSessions.contains(sessionID)
    }

    private var archivedBanner: some View {
        ArchivedSessionBanner(
            canPin: sessionID != model.homeSessionID,
            onUnarchive: { nav.unarchive(sessionID, model: model) },
            onPin: {
                nav.keys.invalidateArchiveUndo(sessionID: sessionID)
                Task { await model.togglePin(sessionID, pinned: false) }
            }
        )
    }

    @ViewBuilder
    private func archivedBannerOverlay(topPadding: CGFloat) -> some View {
        Group {
            if isArchivedSession && !host.finder.visible {
                archivedBanner
                    .padding(.top, topPadding)
                    .transition(.edgeSlide(.top, reduceMotion: reduceMotion))
            }
        }
        .animatedSwap(isArchivedSession, animation: Motion.toast)
        // Archiving this chat brings the banner in; opening an archived one just shows it.
        .id(sessionID)
    }

    @ViewBuilder
    private var mainChatContent: some View {
#if os(macOS)
        // Extend the transcript into the window titlebar (`0 .. windowTopInset`) so scrolled
        // messages dissolve under `MacChatHeaderBar`, which replaces the web `.top-fade`.
        ZStack(alignment: .top) {
            chat
            if chatColumnWidth != 0 {
                MacChatHeaderBar(height: windowTopInset)
            }
            archivedBannerOverlay(topPadding: windowTopInset + 10)
        }
        .ignoresSafeArea(.container, edges: [.top, .bottom])
#else
        chat
            .ignoresSafeArea(.container, edges: [.top, .bottom])
            .ignoresSafeArea(.keyboard, edges: .bottom)
            .overlay(alignment: .top) {
                VStack(spacing: 0) {
                    if nav.split {
                        // Crisp 0.5pt bottom hairline offset up by 0.5pt so it shares the exact
                        // `85.5..86.0pt` anchor with `PaneSafariBar`'s `.overlay(alignment: .bottom)`.
                        Rectangle()
                            .fill(Color.cardHairline)
                            .frame(height: 0.5)
                            .offset(y: -0.5)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                    archivedBannerOverlay(topPadding: 10)
                }
            }
#endif
    }

    /// Room between the toolbar and the transcript's first line: the header sits in the toolbar's row.
    private let headerRoom: Double = 6

#if os(macOS)
    /// Where the centered title goes, measured from the leading edge of its toolbar item.
    private var macTitlePlacement: ChatTitlePlacement {
        ChatTitlePlacement(
            detailWidth: detailColumnWidth,
            chatWidth: chatColumnWidth,
            windowWidth: titleItemWindowWidth,
            itemMinX: titleItemMinX,
            sidebarHidden: nav.keys.columns == .detailOnly,
            hasMoreButton: !sessionID.hasPrefix("new-")
        )
    }

    private func applyMacHeaderInsets() {
        host.suppressTopFade = true
        host.minTopClearance = windowTopInset > 0 ? Double(windowTopInset) + headerRoom : 0
        host.topInset = headerRoom
    }

    private func applyMacPaneHeaderChrome() {
        host.suppressTopFade = true
    }
#else
    private func applyIOSMainHeaderChrome() {
        host.suppressTopFade = true
        host.topEdgeEffectMode = nav.split ? .hard : .hardWhenScrolled
        host.topInset = headerRoom
    }

    private func applyIOSPaneHeaderChrome() {
        host.suppressTopFade = nav.split
        host.topEdgeEffectMode = nav.split ? .hard : .hidden
    }
#endif

    /// The same look the chat list draws for this conversation: a worker's comes from its swarm's
    /// member looks (unique icons and colors), not from its own title.
    private var look: Look? { model.look(of: sessionID) }

    /// What the live area's avatar shows, as in the chat list and the swarm's views.
    private var headerState: AgentState? { model.agentState(sessionID) }


    private func toggleMembers() {
        nav.togglePane()
    }

    /// A search or a link can arrive before the first transcript, especially
    /// on cold launch. Wait for WebKit's arrival event, independent of load time.
    private var presentedTarget: MessageTarget? {
        guard let target = nav.keys.messageTarget, target.session == sessionID,
              host.presentedSession == sessionID else { return nil }
        return target
    }

    private var chat: some View {
        ChatWebView(host: host)
            .modifier(FindOverlay(host: host, identity: sessionID))
            .task(id: presentedTarget) {
                if let presentedTarget { await revealMessage(presentedTarget) }
            }
            .onChange(of: nav.keys.waitingSession == sessionID && host.presentedSession == sessionID,
                      initial: true) { _, ready in
                guard ready, nav.keys.waitingSession == sessionID else { return }
                nav.keys.waitingSession = nil
                // The live question follows the transcript. An explicit jump to it
                // takes precedence over landing on the first unread reply.
                if state?.question != nil { host.sendCommand("scrollToBottom") }
            }
            .background(Color.paper.ignoresSafeArea())
            .sheet(item: $selectedStep) { item in
                StepDetail(item: item, sessionID: sessionID)
                    .modifier(PreviewShortcut(nav: nav))
                    .environment(model)
            }
            .sheet(item: $reasoningTurn) { turn in
                NavigationStack { ReasoningView(fromID: turn.id, sessionID: sessionID) }
                    .modifier(PreviewShortcut(nav: nav))
                    .environment(model)
            }
            .sheet(item: $selectedBoard) { message in
                BoardMessageDetail(message: message)
                    .modifier(PreviewShortcut(nav: nav))
            }
            .sheet(item: $markdown) { source in
                MarkdownSourceView(text: source.text)
                    .modifier(PreviewShortcut(nav: nav))
            }
            .modifier(MediaPreviewPresentation(
                request: $previewImages,
                nav: nav,
                model: model,
                onAnnotateRegion: { req, ann, att in
                    guard let composer = host.composer, composer.draftID == req.draftID,
                          composer.config.screen == .chat,
                          !composer.config.readOnly else { return false }
                    if composer.addAnnotation(ann, attachment: att, focus: false, unique: false) {
                        Haptics.success()
                        return true
                    }
                    return false
                }
            ))
            .sheet(item: $agentCard, onDismiss: {
                if let action = pendingAgentCardAction {
                    pendingAgentCardAction = nil
                    action()
                }
            }) { target in
                AgentCardSheet(id: target.id, initialTab: target.initialTab) { action in
                    pendingAgentCardAction = action
                }
                .modifier(PreviewShortcut(nav: nav))
                .environment(model)
                .environment(nav)
            }
            .photosPicker(isPresented: $showPhotos, selection: $photos, maxSelectionCount: ImagePrep.maxAttachments, matching: .images)
            .onChange(of: photos) { _, items in
                guard !items.isEmpty else { return }
                photos = []
                guard let composer = host.composer, composer.draftID == photoDraftID else { return }
                composer.prepareAttachments { await ImagePrep.photos(items) }
            }
            .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                if case .success(let urls) = result, let composer = host.composer, composer.draftID == fileDraftID {
                    composer.prepareFiles(urls)
                }
            }
            .onChange(of: nav.keys.signal) { _, signal in
                guard let signal else { return }
                if signal.value == .members {
                    if !inPane, nav.active == sessionID { handle(.members) }
                } else if handlesCommands {
                    handle(signal.value)
                }
            }
            .onAppear {
                updateVisibleSession(to: sessionID)
                shown = initialShownCount(for: detail?.items)
                host.claimOwner(hostOwnerID)
                bindHost()
                Task { await model.refreshPickerUsage() }
                host.setTheme(colorScheme == .dark ? "dark" : "light")
                syncHost(forceFull: true)
                nav.syncPaneHostVisibility()
#if os(macOS)
                syncComposerDimming()
#endif
                if UserDefaults.standard.bool(forKey: "focus") {
                    host.sendCommand("focus")
                }
                if let menu = UserDefaults.standard.string(forKey: "menu") {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { host.sendCommand("openMenu", payload: menu) }
                }
            }
            .onChange(of: colorScheme) { _, next in
                host.setTheme(next == .dark ? "dark" : "light")
            }
            .onDisappear {
                host.flushDraft()
                host.suspendVoiceInput()
                host.releaseOwner(hostOwnerID, hide: inPane)
                updateVisibleSession(to: nil)
                if inPane, !nav.isRightPaneVisible { nav.keys.paneFocused = false }
            }
            .onChange(of: sessionID) { oldID, newID in
                let promoted = model.createdNew[oldID] == newID
                if !promoted { host.suspendVoiceInput() }
                updateVisibleSession(to: newID)
                if !promoted { shown = initialShownCount(for: model.details[newID]?.items) }
                host.claimOwner(hostOwnerID)
                bindHost()
                syncHost(forceFull: true)
            }
            // Watched from a view of its own: read in this body, every streamed item would
            // evaluate the whole chat screen (toolbar, sheets) again.
            .background(Watch(value: { syncToken }) { syncHost(forceFull: false) })
#if os(macOS)
            .background(Watch(value: { isUnfocusedDualPane }) { syncComposerDimming() })
#endif
            .onChange(of: VoiceInputDeviceManager.shared.effectiveSelectedUID) { previous, current in
                if host.isVoiceRecording, !previous.isEmpty, current.isEmpty {
                    nav.keys.feedback.show("Microphone selection changed to automatic")
                }
            }
            .onChange(of: handlesCommands ? sessionID : nil, initial: true) { _, session in
                guard let session, model.drafts.consumeMissingFiles(session) else { return }
                nav.keys.feedback.show("Draft attachments couldn’t be restored. Add them again before sending.")
            }
            .onChange(of: model.drafts.recoverable(sessionID).first, initial: true) { _, entry in
                let keys = nav.keys
                guard entry != nil, keys.draftReview?.session != sessionID else { return }
                let drafts = model.drafts
                keys.feedback.show("Delivery unconfirmed", label: "Review") { [weak keys, weak drafts, sessionID] in
                    guard drafts?.recoverable(sessionID).isEmpty == false else { return }
                    keys?.draftReview = DraftReview(session: sessionID)
                }
            }
            .task(id: sessionID) {
                // Opening a chat puts the cursor in the composer wherever typing needs no on-screen
                // keyboard (Mac, iPad or iPhone with a keyboard attached); on touch alone the keyboard
                // would cover the transcript, so it waits for a tap.
                if !inPane, nav.keys.sidebarKeyTarget == sessionID {
                    nav.keys.sidebarKeyTarget = nil
                } else if handlesCommands, HardwareKeyboard.isConnected, nav.keys.palette == nil,
                          !host.finder.visible, UserDefaults.standard.string(forKey: "cycle") == nil {
                    host.sendCommand("focus")
                }
                await model.load(sessionID)
                guard !Task.isCancelled, trackedVisibleID == sessionID else { return }
                syncHost(forceFull: false)
                // Launch argument for screenshots: -step <item id> opens that step's detail.
                if !inPane, !launchStepShown, let step = UserDefaults.standard.string(forKey: "step") {
                    launchStepShown = true
                    handleWebAction(.openStep(itemId: step))
                }
                // Launch argument for screenshots: -agentCard YES opens the Agent Detail sheet/popover.
                if !inPane, !launchAgentCardShown, UserDefaults.standard.bool(forKey: "agentCard") {
                    launchAgentCardShown = true
                    handleWebAction(.openAgentMenu(sessionId: sessionID, rect: CGRect(x: 32, y: 620, width: 32, height: 32), tab: nil))
                }
                await model.loadPeers(sessionID)
                // Fast switches cancel speculative work before it competes with the next chat.
                try? await Task.sleep(for: .seconds(Motion.arriveTime))
                guard !Task.isCancelled else { return }
                await model.prefetchPeers(for: sessionID)
            }
    }

    // MARK: Host wiring & diff sync

#if os(macOS)
    private var isUnfocusedDualPane: Bool {
        nav.split && nav.showPane && !nav.paneCoversMain && nav.paneMember != nil && (nav.keys.paneFocused != inPane)
    }

    private func syncComposerDimming() {
        host.composer?.state.dimmed = isUnfocusedDualPane
    }
#endif

    private func updateVisibleSession(to newID: String?) {
        guard trackedVisibleID != newID else { return }
        if let old = trackedVisibleID { model.releaseVisible(old) }
        if let newID {
            model.retainVisible(
                newID,
                windowID: nav.presenceWindowID,
                allowMarkRead: !inPane || nav.isRightPaneVisible
            )
        }
        trackedVisibleID = newID
    }

    private func bindHost() {
        let generation = model.serverGeneration
        model.drafts.register(host)
        host.composer?.feedback = nav.keys.feedback
#if os(iOS)
        host.composer?.onArchiveShortcut = { [weak nav, weak model, weak host, sessionID] id in
            guard id == sessionID, let model, generation == model.serverGeneration, let nav,
                  host?.isHidden == false, nav.focusedSessionID == id, nav.keys.palette == nil else { return }
            let context = CommandContext(nav: nav, model: model, openWindow: nil, target: id)
            guard Cmd.archive.needs(context) else { return }
            _ = Cmd.archive.run(context)
        }
#endif
        host.onWebReadSupport = { [weak model] supported in
            guard let model, generation == model.serverGeneration else { return }
            model.setWebReadSupport(supported)
        }
        if let supported = host.webReadSupport { model.setWebReadSupport(supported) }
        host.onReadReached = { [weak model, weak host, weak nav, sessionID] id, ts in
            guard id == sessionID, let model, let nav, let host, generation == model.serverGeneration,
                  nav.windowVisibleSessionIDs.contains(id),
                  NotificationManager.shared.isWindowActive(nav.presenceWindowID),
                  host.readVisit.accepts(session: id, timestamp: ts, state: model.readStates.peek(id)) else { return }
            model.markRead(id)
        }
        host.onConnectionAction = { [weak model, settingsOpener] action in
            guard let model, generation == model.serverGeneration else { return }
            model.handleConnectionAction(action, settings: settingsOpener)
        }
        host.apiProvider = { [model] in model.api }
        host.mentionProvider = Mentions.provider(model)
        host.composer?.agentRows = { [model] session, query in await Mentions.rows(session: session, query: query, model: model) }
        host.onAction = { action in
            guard model.serverGeneration == generation else { return }
            handleWebAction(action)
        }
        host.onReloadReady = {
            syncHost(forceFull: true)
        }
        host.onInteraction = { [nav, inPane] in
            nav.keys.paneFocused = inPane
            NotificationManager.shared.recordInteraction(
                activeSession: nav.focusedSessionID ?? nav.active,
                visibleSessions: nav.windowVisibleSessionIDs,
                windowID: nav.presenceWindowID
            )
        }
    }

    private func computedStatus() -> (state: String, error: String?) {
        if let st = detail?.state {
            if st.question != nil { return ("asking", nil) }
            if st.working { return ("working", nil) }
            return ("idle", nil)
        }
        if let e = model.lastError, !model.connected { return ("error", e) }
        if let e = model.failed[sessionID] { return ("error", e) }
        return ("loading", nil)
    }

    /// "claude" / "codex" / "chat" (Antigravity) from the session source or model catalog.
    private static func engine(of modelID: String?, source: String?, claudeModels: [ModelInfo], codexModels: [ModelInfo]) -> String {
        if source == "codex" { return "codex" }
        if source == "claude" { return "claude" }
        if let modelID {
            if codexModels.contains(where: { $0.id == modelID }) || modelID.lowercased().hasPrefix("gpt-") { return "codex" }
            if claudeModels.contains(where: { $0.id == modelID }) { return "claude" }
        }
        return "chat"
    }

    private static func filteredTransientItems(_ transient: [Item], against committed: [Item]) -> [Item] {
        guard !transient.isEmpty else { return [] }
        // An unphased streaming chunk may be saved as either commentary or
        // the final answer. Match both against the same assistant stream.
        func streamKind(_ item: Item) -> String? {
            switch item.kind {
            case "agent", "commentary": return "agent"
            case "thought": return "thought"
            default: return nil
            }
        }
        guard transient.contains(where: { $0.local == nil && $0.live == true && streamKind($0) != nil }) else { return transient }
        let hasPendingUserTurn = transient.contains {
            $0.kind == "user" || $0.kind == "inbox" || $0.kind == "wake"
        }
        let waveFloor: Double = committed
            .filter { streamKind($0) == nil }
            .map(\.ord)
            .max() ?? -.infinity
        let turnFloor: Double = committed
            .filter { $0.kind == "user" || $0.kind == "inbox" || $0.kind == "wake" }
            .map(\.ord)
            .max() ?? -.infinity
        var committedByKind: [String: [String]] = [:]
        var waveByKind: [String: [String]] = [:]
        var turnLastByKind: [String: (ord: Double, text: String)] = [:]
        for item in committed {
            guard let kind = streamKind(item) else { continue }
            let text = item.body.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            if text.count >= 24 {
                committedByKind[kind, default: []].append(text)
            }
            if !hasPendingUserTurn && item.ord > waveFloor {
                waveByKind[kind, default: []].append(text)
            }
            if !hasPendingUserTurn && item.ord > turnFloor {
                if let prev = turnLastByKind[kind] {
                    if item.ord >= prev.ord {
                        turnLastByKind[kind] = (item.ord, text)
                    }
                } else {
                    turnLastByKind[kind] = (item.ord, text)
                }
            }
        }
        return transient.filter { item in
            guard item.local == nil && item.live == true, let kind = streamKind(item) else {
                return true
            }
            let text = item.body.trimmingCharacters(in: .whitespacesAndNewlines)
            if let waveTexts = waveByKind[kind] {
                if text.isEmpty {
                    return false
                }
                if waveTexts.contains(where: { existing in
                    existing == text
                        || (text.count >= 8 && existing.hasSuffix(text))
                        || (text.count >= 12 && (existing.hasPrefix(text) || existing.contains(text)))
                        || (existing.count >= 40 && (text.hasPrefix(existing) || text.hasSuffix(existing) || text.contains(existing)))
                }) {
                    return false
                }
            } else if let last = turnLastByKind[kind]?.text {
                if (text.count >= 8 && last.count > text.count && last.hasSuffix(text))
                    || (text.count >= 16 && (last == text || last.hasPrefix(text) || last.contains(text))) {
                    return false
                }
            }
            if text.count >= 24, let existing = committedByKind[kind],
               existing.contains(where: { $0.hasPrefix(text) || ($0.count >= 80 && text.hasPrefix($0)) }) {
                return false
            }
            return true
        }
    }

    private func syncHost(forceFull: Bool) {
        // Watch may fire before onChange binds the new session and resets its paging depth.
        guard trackedVisibleID == sessionID else { return }
        Perf.time("ChatView.syncHost") { runSyncHost(forceFull: forceFull) }
    }

    private func initialShownCount(for items: [Item]?) -> Int {
        let committed = (items ?? []).filter { $0.local == nil && $0.live != true }
        return TranscriptWindow.initialTailCount(for: committed)
    }

    private func runSyncHost(forceFull: Bool) {
        let allItems = detail?.items ?? []
        let committed = allItems.filter { $0.local == nil && $0.live != true }
        let visibleCommitted = Array(committed.suffix(shown))
        let transient = Self.filteredTransientItems(
            allItems.filter { $0.local != nil || $0.live == true },
            against: committed
        )
        let visible = (visibleCommitted + transient).sorted { $0.ord < $1.ord }
        let hasOlder = (detail?.hasOlder ?? false) || (committed.count > visibleCommitted.count)
        let (statusText, errorText) = computedStatus()
        let title = self.title
        let working = detail?.state.working ?? false
        let question = detail?.state.question
        let readOnly = detail?.state.canSend == false
        let readOnlyText = offlineNotice ?? (detail?.state.subagent == true
            ? "Subagent of \(detail?.state.swarm.flatMap { model.summary($0)?.title } ?? "another agent")"
            : "Read only: from the Antigravity app")
        let source = detail?.state.source ?? model.summary(sessionID)?.source
        let account = detail?.state.account ?? model.summary(sessionID)?.account
        let models = (detail?.state.models?.isEmpty == false ? detail?.state.models : nil)
            ?? model.meta?.fallbackModels(for: source, account: account) ?? []
        let currentModel = resolvedModel(in: models)
        let currentPeers = peers
        let peerStates = Dictionary(currentPeers.map { ($0.id, model.agentState($0)) }, uniquingKeysWith: { a, _ in a })
        let peerUnread = Set(currentPeers.compactMap { p -> String? in
            guard !p.isSubagent, let sid = p.session, model.hasUnread(sid) else { return nil }
            return p.id
        })
        let peerLooks = model.looks(of: currentPeers, parentID: sessionID)
        let artifacts = model.artifacts(for: sessionID)

        let routeChanged = host.otherRouteTitle != model.otherRouteTitle
        host.otherRouteTitle = model.otherRouteTitle
        let snapshot = SessionSnapshot(
            title: title,
            state: statusText,
            working: working,
            question: question,
            error: errorText,
            readOnly: readOnly,
            readOnlyText: readOnlyText,
            model: currentModel,
            models: models,
            chip: readOnly ? nil : model.chip(model.chatSelection(sessionID).map { sel in
                var s = sel
                if let currentModel { s.model = currentModel }
                return s
            }, models: models),
            peers: currentPeers,
            peerStates: peerStates,
            peerUnread: peerUnread,
            peerLooks: peerLooks,
            artifacts: artifacts,
            progress: model.progress(for: sessionID),
            liveSummary: model.liveSummary(for: sessionID),
            hasOlder: hasOlder,
            refreshing: model.isRefreshing(sessionID),
            connection: model.connectionNotice,
            look: look,
            lookState: headerState,
            nextWake: detail?.state.nextWake,
            nextWakeTitle: detail?.state.nextWakeTitle,
            backgroundTasks: detail?.state.backgroundTasks ?? []
        )

        let hasDetail = detail != nil
        let snapVersion = model.detailSnapshotVersion[sessionID] ?? 0
        let refreshedSnapshot = lastSessionID == sessionID && lastHadDetail && hasDetail
            && snapVersion != lastDetailSnapshotVersion
        // The web patch path anchors prepends above the reader, even during momentum.
        let needsFull = forceFull
            || !host.isReady
            || lastSessionID != sessionID
            || refreshedSnapshot
            || (!lastHadDetail && hasDetail)

        let unreadBoundary = host.readVisit.update(
            sessionID, state: model.readStates.peek(sessionID),
            latestReply: visible.last(where: { $0.kind == "agent" && $0.live != true })?.ts,
            full: needsFull
        )
        if needsFull {
            let placeholder = inPane && !title.isEmpty ? "Message \(title)" : "Reply"
            let promotedFrom: String? = {
                if let prev = lastSessionID, model.createdNew[prev] == sessionID {
                    return prev
                }
                return model.createdNew.first(where: { $0.value == sessionID })?.key
            }()
            host.setSession(
                sessionId: sessionID,
                title: title,
                state: statusText,
                working: working,
                loading: statusText == "loading",
                placeholder: placeholder,
                question: question,
                error: errorText,
                readOnly: readOnly,
                readOnlyText: readOnlyText,
                isWorker: false,
                model: currentModel,
                models: models,
                engine: Self.engine(
                    of: currentModel,
                    source: detail?.state.source ?? summary?.source,
                    claudeModels: model.meta?.resolvedClaudeEngines.flatMap(\.models) ?? [],
                    codexModels: model.meta?.resolvedCodexEngines.flatMap(\.models) ?? []
                ),
                chip: snapshot.chip,
                items: visible,
                peers: currentPeers,
                peerStates: peerStates,
                peerUnread: peerUnread,
                peerLookFor: { peerLooks[$0.name] ?? model.look(of: $0.id) },
                artifacts: artifacts,
                progress: snapshot.progress,
                liveSummary: snapshot.liveSummary,
                hasOlder: hasOlder,
                refreshing: snapshot.refreshing,
                connection: snapshot.connection,
                draft: model.drafts[sessionID] ?? "",
                look: snapshot.look.map { ChatWebHost.serializeLook($0, state: snapshot.lookState) } ?? ChatWebHost.pendingLook,
                nextWake: snapshot.nextWake,
                nextWakeTitle: snapshot.nextWakeTitle,
                backgroundTasks: snapshot.backgroundTasks,
                promotedFrom: promotedFrom, unreadBoundary: unreadBoundary
            )
            lastSessionID = sessionID
            lastHadDetail = hasDetail
            lastDetailSnapshotVersion = snapVersion
            lastItems = Dictionary(visible.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
            lastSnapshot = snapshot
            return
        }

        // Incremental patch for same session
        var fields: [String: Any] = [:]
        fields["unreadBoundary"] = unreadBoundary
        if let prev = lastSnapshot {
            if prev.title != snapshot.title { fields["title"] = snapshot.title }
            if prev.state != snapshot.state {
                fields["state"] = snapshot.state
                fields["loading"] = (snapshot.state == "loading")
            }
            if prev.working != snapshot.working { fields["working"] = snapshot.working }
            if prev.question != snapshot.question {
                fields["question"] = snapshot.question.map(ChatWebHost.serializeQuestion) ?? NSNull()
            }
            if prev.error != snapshot.error { fields["error"] = snapshot.error ?? NSNull() }
            if prev.readOnly != snapshot.readOnly { fields["readOnly"] = snapshot.readOnly }
            if prev.readOnlyText != snapshot.readOnlyText { fields["readOnlyText"] = snapshot.readOnlyText }
            if prev.model != snapshot.model { fields["model"] = snapshot.model ?? "" }
            if prev.models != snapshot.models {
                fields["models"] = snapshot.models.map { ["id": $0.id, "name": $0.label] }
            }
            if prev.chip != snapshot.chip { fields["chip"] = snapshot.chip?.json ?? NSNull() }
            if prev.peers != snapshot.peers || prev.peerStates != snapshot.peerStates || prev.peerUnread != snapshot.peerUnread || prev.peerLooks != snapshot.peerLooks {
                let states = snapshot.peerStates
                let unread = snapshot.peerUnread
                let looks = snapshot.peerLooks
                fields["members"] = ChatWebHost.serializePeers(snapshot.peers, lookFor: { looks[$0.name] ?? model.look(of: $0.id) }, unread: { unread.contains($0.id) }) { states[$0.id] ?? .idle }
            }
            if prev.artifacts != snapshot.artifacts {
                fields["artifacts"] = ChatWebHost.serializeArtifacts(snapshot.artifacts)
            }
            if prev.progress != snapshot.progress { fields["progress"] = snapshot.progress?.json ?? NSNull() }
            if prev.liveSummary != snapshot.liveSummary { fields["liveSummary"] = snapshot.liveSummary?.json ?? NSNull() }
            if prev.hasOlder != snapshot.hasOlder { fields["hasOlder"] = snapshot.hasOlder }
            if prev.refreshing != snapshot.refreshing { fields["refreshing"] = snapshot.refreshing }
            if prev.connection != snapshot.connection || routeChanged { fields["connection"] = snapshot.connection }
            if prev.look != snapshot.look || prev.lookState != snapshot.lookState {
                fields["look"] = snapshot.look.map { ChatWebHost.serializeLook($0, state: snapshot.lookState) } ?? ChatWebHost.pendingLook
            }
            if prev.nextWake != snapshot.nextWake {
                fields["nextWake"] = snapshot.nextWake ?? NSNull()
            }
            if prev.nextWakeTitle != snapshot.nextWakeTitle {
                fields["nextWakeTitle"] = snapshot.nextWakeTitle ?? NSNull()
            }
            if prev.backgroundTasks != snapshot.backgroundTasks {
                fields["backgroundTasks"] = ChatWebHost.serializeBackgroundTasks(snapshot.backgroundTasks)
            }
        }

        let currentByID = Dictionary(visible.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let upsert = visible.filter { lastItems[$0.id] != $0 }
        let remove = lastItems.keys.filter { currentByID[$0] == nil }

        if !fields.isEmpty || !upsert.isEmpty || !remove.isEmpty {
            host.enqueuePatch(sessionId: sessionID, fields: fields, upsert: upsert, remove: remove)
            lastItems = currentByID
            lastSnapshot = snapshot
        }
    }

    private func revealMessage(_ target: MessageTarget) async {
        defer {
            if !Task.isCancelled, nav.keys.messageTarget == target { nav.keys.messageTarget = nil }
        }
        // Older renderers cannot land on a message. Avoid paging through
        // history in that case and offer a text search when we have a query.
        if let found = await jumpToItem(target.lookupID) {
            if found { return }
            var itemID = target.lookupID
            let channel = model.hostKey(for: sessionID)
            var remainingPages = 8
            while let detail {
                guard !Task.isCancelled, presentedTarget == target else { return }
                if let i = detail.items.firstIndex(where: { target.matches($0, in: channel) }) {
                    itemID = detail.items[i].id
                    shown = max(shown, detail.items.count - i)
                    syncHost(forceFull: false)
                    break
                }
                guard detail.hasOlder else { break }
                guard remainingPages > 0 else {
                    pauseLookup(target, stalled: false)
                    return
                }
                remainingPages -= 1
                let before = detail.oldestId
                await model.loadOlder(sessionID)
                if let next = model.details[sessionID], next.hasOlder, next.oldestId == before {
                    pauseLookup(target, stalled: true)
                    return
                }
            }
            for _ in 0..<12 {
                guard !Task.isCancelled, presentedTarget == target else { return }
                let found = await jumpToItem(target.lookupID, fallback: itemID)
                if found == true { return }
                if found == nil { break }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
        guard !Task.isCancelled, presentedTarget == target else { return }
        if let term = target.query?.trimmingCharacters(in: .whitespacesAndNewlines), !term.isEmpty,
           host.presentedSession == sessionID {
            host.finder.show()
            host.finder.query = term
            nav.keys.feedback.show("Exact message unavailable. Showing text matches.")
        } else {
            nav.keys.feedback.show("Message unavailable")
        }
    }

    // Bound work initiated by a link, without claiming an unsearched message is missing.
    private func pauseLookup(_ target: MessageTarget, stalled: Bool) {
        guard !Task.isCancelled, presentedTarget == target else { return }
        nav.keys.messageTarget = nil
        nav.keys.feedback.show(stalled ? "Couldn’t load earlier messages" : "More history available",
                               label: stalled ? "Retry" : "Keep Searching", navigation: true) { [weak nav, weak host] in
            guard let nav, host?.presentedSession == target.session,
                  nav.windowVisibleSessionIDs.contains(target.session) else { return }
            nav.keys.messageTarget = MessageTarget(session: target.session, item: target.item,
                                                   query: target.query, predecessor: target.predecessor)
        }
    }

    private func jumpToItem(_ item: String, fallback: String = "") async -> Bool? {
        await withCheckedContinuation { continuation in
            host.webView.callAsyncJavaScript("""
                const chat = window.SwarmChat;
                if (typeof chat?.scrollToItem !== 'function') return null;
                return chat.scrollToItem(item, true) ||
                    (!!fallback && item !== fallback && chat.scrollToItem(fallback, true));
                """, arguments: ["item": item, "fallback": fallback], in: nil, in: .page) { response in
                continuation.resume(returning: (try? response.get()) as? Bool)
            }
        }
    }

    // MARK: JS -> Swift action handling

    private func handleWebAction(_ action: WebAction) {
        NotificationManager.shared.recordInteraction()
        switch action {
        case .send(let rawText, let mode, let incoming):
            let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            let files = incoming.compactMap { $0.resolve() }
            guard files.count == incoming.count else {
                nav.keys.feedback.show("Message not sent. An attachment is unavailable.")
                return
            }
            guard !text.isEmpty || !files.isEmpty else { return }
            host.readVisit = ReadVisit()
            let clientID = model.drafts.beginSend(sessionID, text: text, hasAttachments: !files.isEmpty, from: host)
            // Enter = steer (invert: false), Cmd+Enter = queue (invert: true).
            let invert = (mode == "queue")
            let generation = model.serverGeneration
            Task {
                guard generation == model.serverGeneration else { return }
                await model.send(sessionID, text: text, attachments: files, invert: invert, clientMsgID: clientID)
            }

        case .stop:
            // The page already shows Stopping; a stop the runner never got turns that into a failure.
            Task {
                if !(await model.cancel(sessionID)) {
                    Haptics.error()
                    host.sendCommand("stopFailed")
                }
            }

        case .retry(let itemId):
            guard model.unsentPayloads[itemId]?.sessionID == sessionID else { return }
            Task { await model.retry(itemId) }

        case .editPending(let itemId):
            guard let payload = model.unsentPayloads[itemId], payload.sessionID == sessionID,
                  let composer = host.composer, composer.config.sessionId == sessionID,
                  model.sendGuard.unsent[itemId]?.sessionID == sessionID else { break }
            guard model.drafts[sessionID] == nil, composer.canRestoreSend else {
                nav.keys.feedback.show("Finish your current draft before editing this message.")
                break
            }
            guard composer.restoreSend(text: payload.text, files: payload.attachments) else {
                nav.keys.feedback.show("Couldn’t restore the attachments. The message is still available.")
                break
            }
            model.drafts.publish(payload.text, for: sessionID, from: host)
            model.discard(itemId)
            composer.focus()

        case .discard(let itemId):
            model.discardFailed(itemId, in: sessionID, feedback: nav.keys.feedback, undo: nav.keys.undo)

        case .loadOlder:
            shown = max(shown, initialShownCount(for: detail?.items)) + 80
            if let d = detail, d.hasOlder, d.items.count < shown {
                Task { await model.loadOlder(sessionID) }
            }

        case .setModel(let m):
            guard !m.isEmpty else { return }
            Task { await model.setModel(sessionID, model: m) }

        case .setMode:
            break

        case .openSession(let sid), .openMember(let sid):
            nav.open(sid)

        case .answer(let questionId, let payload):
            Task { await model.answer(questionId, payload: payload, in: sessionID) }

        case .openStep(let itemId):
            if let item = detail?.items.first(where: { $0.id == itemId }) {
#if os(macOS)
                // Resign global first responder so Esc reaches the modal rather than either pane's composer.
                PlatformApp.resignFirstResponder()
                withAnimation(Motion.quick) { nav.step = StepRef(item: item, sessionID: sessionID) }
#else
                selectedStep = item
#endif
            }

        case .openReasoning(let fromId):
#if os(macOS)
            PlatformApp.resignFirstResponder()
            withAnimation(Motion.quick) { nav.step = StepRef(turnFrom: fromId, sessionID: sessionID) }
#else
            reasoningTurn = ReasoningTurn(id: fromId)
#endif

        case .openBoardMessage(let message):
#if os(macOS)
            PlatformApp.resignFirstResponder()
            withAnimation(Motion.quick) { nav.step = StepRef(board: message, sessionID: sessionID) }
#else
            selectedBoard = message
#endif

        case .pickPhotos:
            photoDraftID = host.composer?.draftID
            showPhotos = true

        case .pickFiles:
            fileDraftID = host.composer?.draftID
            showFiles = true

        case .previewImage(let urls, let index, let sourceRect):
            previewImages = PreviewRequest(urls: urls, index: index, draftID: host.composer?.draftID, sourceRect: sourceRect)

        case .draftChanged(let sid, let text):
            model.drafts.publish(text, for: sid.isEmpty ? sessionID : sid, from: host)

        case .copyText(let text):
            Pasteboard.string = text

        case .showMarkdown(let text):
            markdown = MarkdownSource(text: text)

        case .annotateText(let annotation):
            _ = host.composer?.addAnnotation(annotation, focus: false, unique: false)

        case .unfocusedEnter:
            guard !host.isHidden else { break }
            if inPane {
                guard nav.isRightPaneVisible, nav.paneMember == sessionID else { break }
            } else {
                guard nav.active == sessionID else { break }
            }
            _ = nav.handleUnfocusedEnter(model: model, from: host.webView)

        case .retryLoad:
            model.failed[sessionID] = nil
            Task {
                if !model.connected {
                    model.restart()
                } else {
                    API.resetRestSession(reason: "manual_retry")
                }
                await model.load(sessionID, force: true)
            }

        case .openLink(let url):
            if let link = DeepLink(url, endpoints: model.endpoints) {
                nav.follow(link, model: model, settings: settingsOpener)
            } else {
                nav.openWeb(url, in: nav.active ?? sessionID)
            }

        case .openArtifact(let sid, let relPath, _):
            let targetSession = (sid?.isEmpty == false ? sid! : sessionID)
            nav.openArtifact(relPath, in: targetSession)

        case .openSwarmPane(let target, _, _, let focus):
            if target == "overview" {
                let section = focus.flatMap(Nav.OverviewFocus.Section.init(rawValue:))
                nav.openOverview(for: sessionID, focus: section)
            }

        case .openFileLink(let path, let lineStart, let lineEnd, _):
            if let artifact = PaneTab.brainArtifact(from: path, hasLineAnchor: (lineStart ?? 0) > 0) {
                nav.openArtifact(artifact.relPath, in: artifact.sessionID)
                return
            }
            nav.openFile(FileRef(path: path, lineStart: lineStart, lineEnd: lineEnd), in: nav.active ?? sessionID)

        case .openAgentMenu(let sid, _, let rawTab):
            let target = (sid?.isEmpty == false ? sid! : sessionID)
            let initialTab: AgentDetailTab = (rawTab == "steps") ? .steps : .status
            PlatformApp.resignFirstResponder()
            pendingAgentCardAction = nil
            agentCard = AgentCardTarget(id: target, initialTab: initialTab)

        case .openModelPicker(let rect):
            ModelPickerPresenter.present(from: host.webView, rect: rect, model: model, target: .chat(sessionID))

        case .fileState, .loadFileChunk, .openArchiveMember:
            break
        }
    }

    // MARK: Toolbar & navigation helpers

    private func openAgentDetail() {
        PlatformApp.resignFirstResponder()
        pendingAgentCardAction = nil
        agentCard = AgentCardTarget(id: sessionID, initialTab: .status)
    }

    private var principalTitle: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            ChatHeader(
                title: title,
                conversationID: sessionID,
                glassCapsule: !sessionID.hasPrefix("new-"),
                longPressMenu: !nav.split,
                onTap: openAgentDetail
            )
            .frame(maxWidth: 360)
            .transaction(value: sessionID) { $0.animation = nil }
        }
        .sharedBackgroundVisibility(.hidden)
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
#if os(macOS)
        if chatColumnWidth != 0 {
            ToolbarItem(placement: .navigation) {
                let placement = macTitlePlacement
                CenteredChatTitleLayout(center: placement.center, available: placement.available) {
                    ChatHeader(
                        title: title,
                        conversationID: sessionID,
                        avatarSize: MacChatHeaderBar.avatarSize,
                        height: PaneSafariBar.circleSize,
                        fontSize: MacChatHeaderBar.titleSize,
                        glassCapsule: !sessionID.hasPrefix("new-"),
                        longPressMenu: false,
                        onTap: openAgentDetail
                    )
                }
                .background {
                    ToolbarWindowFrameObserver(reportKey: "main-title") { frame, windowWidth in
                        // The item's leading edge does not depend on the title inside it.
                        if abs(frame.minX - titleItemMinX) >= 0.5 { titleItemMinX = frame.minX }
                        if abs(windowWidth - titleItemWindowWidth) >= 0.5 { titleItemWindowWidth = windowWidth }
                    }
                }
                .transaction(value: sessionID) { $0.animation = nil }
            }
            .sharedBackgroundVisibility(.hidden)
        }
        // Keep trailing main-chat actions and right-pane controls anchored cleanly to their trailing edges.
        ToolbarSpacer(.flexible, placement: .primaryAction)
        if chatColumnWidth != 0, !sessionID.hasPrefix("new-") {
            ToolbarItem(placement: .primaryAction) {
                ChatHeaderMoreButton(
                    sessionID: sessionID,
                    size: PaneSafariBar.circleSize
                )
                .padding(.trailing, 8)
            }
            .sharedBackgroundVisibility(.hidden)
        }
#else
        principalTitle
#endif
        if nav.hasDrawer {
            ToolbarItem(placement: .barLeading) {
                Button { nav.toggle() } label: { RoundIcon(glyph: .chats) }
                    .buttonBorderShape(.circle)
                    .accessibilityLabel("Chats")
            }
        }
        if !nav.split {
            ToolbarItem(placement: .primaryAction) {
                Button { toggleMembers() } label: {
                    RoundIcon(glyph: .pane)
                        .overlay(alignment: .topTrailing) {
                            PaneStatusDot(sessionID: sessionID)
                        }
                }
                .buttonBorderShape(.circle)
                .accessibilityLabel("Show Right Pane")
            }
        }
#if os(iOS)
        if nav.split && !sessionID.hasPrefix("new-") {
            ToolbarItem(placement: .primaryAction) {
                ChatHeaderMoreButton(
                    sessionID: sessionID,
                    size: PaneSafariBar.circleSize
                )
                .padding(.trailing, (!nav.showPane || nav.paneCoversMain) ? PaneSafariBar.circleSize + 10 : 0)
            }
            .sharedBackgroundVisibility(.hidden)
        }
#endif
    }

    private func handle(_ command: ChatCommand) {
        switch command {
        case .members: toggleMembers()
        case .focus: host.sendCommand("focus")
        case .attach: handleWebAction(.pickFiles)
        case .queue: host.sendCommand("submitQueue")
        case .stop: host.sendCommand("stop")  // through the page, which shows it at once
        case .voice: host.sendCommand("toggleVoice")
        }
    }
}
