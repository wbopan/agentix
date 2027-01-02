import AgentixCore
import SwiftUI

@main
struct SwarmApp: App {
#if os(macOS)
    @NSApplicationDelegateAdaptor(SwarmAppDelegate.self) private var appDelegate
    @Environment(\.openWindow) private var openMainWindow
#else
    @UIApplicationDelegateAdaptor(SwarmAppDelegate.self) private var appDelegate
#endif
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase
    @State private var wentToBackground = false

    init() {
        UserDefaults.standard.removeObject(forKey: "voiceDirectConfig")
        CrashReport.start()
        Trace.start()
        Perf.start()
        IconFont.register()
    }

    private func rootView(_ launch: WindowLaunch?) -> some View {
        RootView(launch: launch)
            .id(model.serverGeneration)
            .writingToolsBehavior(.disabled)
            .writingToolsAffordanceVisibility(.hidden)
            .environment(model)
            .sheet(isPresented: $model.showOnboarding) {
                OnboardingView().environment(model)
            }
            .onAppear {
                NotificationManager.shared.attach(model: model)
                model.consumePendingNotificationDrafts()
                model.start()
                model.presentOnboardingIfNeededOnLaunch()
#if os(macOS)
                MacWindows.reopenMainWindow = { openMainWindow(id: MacWindows.mainWindowID) }
#endif
            }
#if os(macOS)
            .macChatWindow()
#endif
    }

    var body: some Scene {
        WindowGroup(id: "main", for: WindowLaunch.self) { $launch in
            rootView(launch)
        }
        .commands {
            SwarmCommands(model: model)
        }
        .onChange(of: scenePhase, initial: true) { old, phase in
            NotificationManager.shared.updateScenePhase(phase)
            guard old != phase else { return }
            Telemetry.log("phase", ["phase": "\(phase)", "connected": model.connected])
            if phase != .active { Telemetry.shared.flush() }
            if phase == .active {
                model.consumePendingNotificationDrafts()
                NotificationManager.shared.refreshAuthorizationStatus()
                if NotificationManager.shared.isAppActive {
                    for id in NotificationManager.shared.activelyVisibleSessionIDs {
                        model.markReadOnDisplay(id)
                    }
                }
                model.syncBadge(force: true)
                NotificationManager.shared.reconcileDelivered(sessions: model.sessions)
            }
            // The stream does not survive the background on iPhone, but it only notices after its
            // 60 s idle timeout (telemetry: 36 of 40 iPhone disconnects came right after a return).
            // Pause quietly in the background on iOS so we do not log false disconnects, and reconnect
            // smoothly on return. The Mac keeps its stream while in the background.
            if phase == .background {
                wentToBackground = true
#if os(iOS)
                model.pauseForBackground()
#endif
            }
            if phase == .active, wentToBackground || !model.connected {
                wentToBackground = false
                model.restart()
            }
        }
#if os(macOS)
        Settings {
            MacSettingsWindow().id(model.serverGeneration).environment(model)
        }
#endif
    }
}

/// Opens Settings: the Settings window on the Mac, the settings sheet on iPhone and iPad.
#if os(macOS)
typealias SettingsOpener = OpenSettingsAction
extension EnvironmentValues {
    var settingsOpener: SettingsOpener { openSettings }
}
#else
struct SettingsOpener: Sendable {
    var sceneID: String?
}
extension EnvironmentValues {
    @Entry var settingsOpener = SettingsOpener()
}
#endif

extension AppModel {
    func openSettings(_ open: SettingsOpener) {
#if os(macOS)
        open()
#else
        settingsSceneID = open.sceneID ?? NotificationManager.shared.activeSceneID
        showSettings = true
#endif
    }

    func settingsPresented(in nav: Nav?) -> Bool {
#if os(iOS)
        if let owner = settingsSceneID, owner != (nav?.sceneID ?? NotificationManager.shared.activeSceneID) {
            return false
        }
#endif
        return showSettings
    }
}

/// Where the app is: which conversation is the root of the detail stack, what is pushed on it,
/// and whether the chat list drawer is out. One stable object in the environment, so views that
/// navigate do not depend on closures that differ on every render.
@Observable @MainActor
final class Nav {
    let serverScope = API.serverScope
    /// Main-column navigation target (either a conversation or a top-level page).
    enum MainDestination: Hashable, Sendable {
        case chat(String)
        case page(Page)
    }

    var mainHistory = NavigationHistory<MainDestination>()
    /// Back to a page leaves its most recent chat in the forward branch.
    @ObservationIgnored private var lastMainChat: String?
    var paneHistories: [String: NavigationHistory<Pane>] = [:]
    @ObservationIgnored private var isNavigatingMainHistory = false
    @ObservationIgnored private var isNavigatingPaneHistory = false
    /// Hook set by an active `FileViewerView` when an archive member is open so Back returns to the archive list first.
    @ObservationIgnored var activeFileBack: (() -> Bool)?
    @ObservationIgnored var activeFileBackTitle: String?
    @ObservationIgnored var activeFileCapturingRegion = false

    var current: String? {
        didSet {
            if current != oldValue {
                if let current { lastMainChat = current }
                Telemetry.log("nav", session: current, ["what": "current"])
                syncPaneHostVisibility()
            }
        }
    }
    /// Wiki, Environment or Channels, from the rows at the top of the chat list; a chat replaces it.
    var page: Page? {
        didSet {
            if page != oldValue {
                Telemetry.log("nav", ["what": "page", "page": page?.rawValue ?? ""])
                syncPaneHostVisibility()
            }
        }
    }
    let keys = Keys()
#if os(macOS)
    /// Stable ID of the `NSWindow` hosting this `RootView`, used to scope focus & read-ack per window.
    var macWindowID: String?
#else
    let sceneID = UUID().uuidString
#endif
    var presenceWindowID: String? {
#if os(macOS)
        macWindowID
#else
        sceneID
#endif
    }
    /// Every conversation currently shown inside this window (main column + open split pane).
    var windowVisibleSessionIDs: Set<String> {
        guard page == nil else { return [] }
        var out: Set<String> = []
        if let current, !current.isEmpty, !mainChatCovered { out.insert(current) }
        if (split ? showPane : drawer == .swarm), let member = paneMember, !member.isEmpty {
            out.insert(member)
        }
        return out
    }
    /// Mac: the step shown over the whole window (a sheet there cannot be clicked closed).
    var step: StepRef?
    /// Persistent web view for the root detail area (Home and root chats) so switching threads never reloads.
    @ObservationIgnored let rootHost = ChatWebHost()
    /// True while either chat web view is actively recording voice input (routes Return to stop recording).
    var isVoiceRecording = false
    enum Drawer: Equatable {
        case none, threads, swarm
    }

    /// One-shot focus request consumed by `PaneOverviewView` to scroll to and highlight a section.
    struct OverviewFocus: Equatable, Sendable {
        enum Section: String, Hashable, Sendable {
            case progress
        }
        let id: UUID
        let sessionID: String
        let section: Section

        init(sessionID: String, section: Section) {
            self.id = UUID()
            self.sessionID = sessionID
            self.section = section
        }
    }

    var overviewFocus: OverviewFocus?

    func openOverview(for sessionID: String? = nil, focus: OverviewFocus.Section? = nil) {
        if split {
            showAgent(.members)
        } else {
            dismissKeyboard()
            pane = .members
            setDrawer(.swarm, animated: true)
        }
        if let focus {
            let target = (sessionID?.isEmpty == false ? sessionID! : (active ?? ""))
            overviewFocus = OverviewFocus(sessionID: target, section: focus)
        }
    }

    /// Whether the latest `drawer` change should animate (`Nav.slide` for user/navigation
    /// open/close, `nil` for size-class resets and launch state). Driving compact drawer
    /// transitions declaratively avoids SwiftUI's `@Observable` + imperative `withAnimation`
    /// re-entrant `willSet` flush that can drop the drawer or chat-selection invalidation.
    @ObservationIgnored private(set) var drawerTransitionAnimated = false

    private(set) var drawer: Drawer = .none {
        didSet {
            if drawer != oldValue {
                Telemetry.log("nav", ["what": "drawer", "drawer": "\(drawer)"])
                // Load the worker web view while the Overview shows: its first load takes seconds,
                // and a worker pushed before it is ready slides in blank.
                if drawer == .swarm { _ = paneHost }
                syncPaneHostVisibility()
            }
        }
    }

    func setDrawer(_ next: Drawer, animated: Bool) {
        drawerTransitionAnimated = animated
        if drawer != next { drawer = next }
    }

    var showThreads: Bool {
        get { drawer == .threads }
        set { setDrawer(newValue ? .threads : (drawer == .threads ? .none : drawer), animated: false) }
    }
    /// False where the chat list is always visible (iPad, Mac).
    var hasDrawer = false

    /// Tracks active horizontal drawer pans plus a short post-release guard so lifting a finger
    /// off a ThreadRow or MemberRow never fires a spurious Button tap.
    @ObservationIgnored private var drawerDragInFlight = false
    @ObservationIgnored private var drawerDragEndedAt: ContinuousClock.Instant?

    var isIgnoringDrawerTap: Bool {
        if drawerDragInFlight { return true }
        guard let ended = drawerDragEndedAt else { return false }
        return ContinuousClock.now - ended < .milliseconds(200)
    }

    func beginDrawerDrag() {
        drawerDragInFlight = true
        drawerDragEndedAt = nil
    }

    func endDrawerDrag() {
        drawerDragInFlight = false
        drawerDragEndedAt = .now
    }

    /// Per-chat persisted right-pane layout (visibility, selected subpage).
    /// Split width is remembered globally as a ratio (`paneRatio`) so resizing the window,
    /// toggling the sidebar, or switching conversations always preserves the left/right split proportion.
    struct PaneLayout: Codable, Equatable {
        var showPane: Bool
        var pane: Pane
        /// The peer remembered behind stacked content for Back / `⌘W` (`Nav.agentPane`); optional so older layouts decode.
        var agentPane: Pane?
        var artifactSessionID: String?
        var lastUsedAt: Double
    }

    static let defaultPaneRatio: CGFloat = 0.42
    static let minPaneWidth: CGFloat = 300
    static let minMainWidth: CGFloat = 320
    private static let paneRatioKey = "paneRatio"
    private static var paneLayoutsKey: String { API.localKey("paneLayouts") }
    private static let maxSavedPaneLayouts = 200

    /// Back-reference to the app model so `open(_:)` can synchronously restore per-chat pane layout.
    @ObservationIgnored weak var appModel: AppModel?
    @ObservationIgnored private var paneLayouts: [String: PaneLayout] = [:]
    @ObservationIgnored private(set) var activeLayoutScope: String?
    @ObservationIgnored private var isRestoringLayout = false

    /// iPad and Mac: a swarm's members sit in a pane beside the conversation instead of a sheet.
    var split = false {
        didSet {
            if !split { pendingSplit = nil }
            if split != oldValue { syncPaneHostVisibility() }
        }
    }
    /// Whether the latest `showPane` change should animate (`Motion.slow` for user open/close,
    /// `nil` for chat-switch layout restore). Driving `SplitDetail` declaratively avoids SwiftUI's
    /// `@Observable` + imperative `withAnimation` re-entrant `willSet` flush that can drop the
    /// `showPane` invalidation when another property (`pane`, SSE `model`) dirtied the graph first.
    @ObservationIgnored private(set) var paneTransitionAnimated = false

    private(set) var showPane = true {
        didSet {
            if showPane != oldValue {
                saveCurrentPaneLayout()
                syncPaneHostVisibility()
            }
        }
    }

    func setShowPane(_ shown: Bool, animated: Bool) {
        paneTransitionAnimated = animated
        if showPane != shown { showPane = shown }
    }
    var pane: Pane = .members {
        willSet {
            // The page is still on screen here: keep how it looks for when it comes back.
            if newValue != pane, case .web(let id) = pane { webTabs[id]?.capture() }
        }
        didSet {
            guard pane != oldValue else { return }
            // Content opened from the Overview returns to the Overview; opened from a peer,
            // remember that peer (`agentPane`) so Back / `⌘W` returns to it.
            if pane.isAgent {
                agentPane = pane
            } else if oldValue == .members {
                agentPane = nil
            }
            if case .artifact(_, let sid) = pane, let sid, artifactSessionID != sid {
                artifactSessionID = sid
            }
            if !split { syncPhoneStack() }
            if !isRestoringLayout, !isNavigatingPaneHistory, let scope = activeLayoutScope ?? current {
                recordPaneHistory(pane, in: scope)
            }
            saveCurrentPaneLayout()
            syncPaneHostVisibility()
        }
    }

    // MARK: iPhone right drawer: hierarchical spatial push stack
    //
    // - Swiping right from Overview (or a subpage opened directly over chat) slides the entire
    //   drawer off in one step back to the main chat.
    // - Opening a subpage inside an open drawer pushes it in from the trailing edge while the
    //   underneath page parallaxes gently left; tapping `<` or dragging from the leading edge
    //   slides it back out to reveal the page beneath it.
    // - `phoneDrawer` tracks in-drawer `<` return targets and preview annotation ownership.

    var phoneDrawer = PhoneDrawerStack<Pane>()
    var phoneTransition: PhonePushDirection = .none
    /// Cached static snapshots of underlying iPhone drawer subpages when the top page shares the
    /// same singleton `WKWebView` host (`paneHost` or `artifactHost`), so interactive swipe-back
    /// reveals the real prior page instead of blank paper without fighting over one WebView.
    var phoneUnderSnapshots: [Pane: PlatformImage] = [:]

#if os(iOS)
    private func hostWindow(for page: Pane) -> UIWindow? {
        switch page {
        case .member:
            return loadedPaneHost?.webView.window ?? rootHost.webView.window
        case .file, .artifact:
            return loadedArtifactHost?.inner.webView.window ?? rootHost.webView.window
        default:
            return rootHost.webView.window
        }
    }

    private func captureActiveDrawerSnapshot(for page: Pane) -> UIImage? {
        guard let window = hostWindow(for: page),
              window.bounds.width > 1, window.bounds.height > 1 else { return nil }
        var captured = false
        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let image = renderer.image { _ in
            captured = window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
        }
        return captured ? image : nil
    }
#endif

    private func prunePhoneUnderSnapshots() {
        let kept = Set(phoneDrawer.pages)
        phoneUnderSnapshots = phoneUnderSnapshots.filter { kept.contains($0.key) && $0.key != pane }
    }

    /// Pages above the Overview (or above the main chat, see `phoneStackOverChat`), top last.
    var phoneStack: [Pane] {
        get { phoneDrawer.pages }
        set { phoneDrawer.pages = newValue }
    }
    /// The bottom page of `phoneStack` was opened over the main chat, with no Overview under it.
    var phoneStackOverChat: Bool {
        get { phoneDrawer.overChat }
        set { phoneDrawer.overChat = newValue }
    }
    @ObservationIgnored private var replacingTop = false

    private func syncPhoneStack() {
        guard !replacingTop else { return }
        if pane == .members {
            phoneDrawer.reset()
            phoneUnderSnapshots.removeAll()
            return
        }
        let drawerOpen = drawer == .swarm
        _ = phoneDrawer.sync(to: pane, isOverview: false, drawerOpen: drawerOpen)
        prunePhoneUnderSnapshots()
    }

    /// Shows `page` in the iPhone drawer: pushed from the trailing edge when the drawer is open,
    /// otherwise opened over the main chat with the drawer sliding in.
    func phoneOpen(_ page: Pane) {
        dismissKeyboard()
        if drawer == .swarm {
            guard pane != page else { return }
#if os(iOS)
            if pane != .members, pane.sharesSingletonWebHost(with: page),
               let snap = captureActiveDrawerSnapshot(for: pane) {
                phoneUnderSnapshots[pane] = snap
            }
#endif
            let animate = !PlatformApp.reduceMotion
            phoneTransition = animate ? .push : .none
            if animate {
                withAnimation(Nav.slide) {
                    pane = page
                }
            } else {
                pane = page
            }
        } else {
            phoneTransition = .none
            // Publish pane and drawer in one plain transaction; compact drawer motion is declarative.
            pane = page
            setDrawer(.swarm, animated: true)
        }
    }

    /// Swaps the top page without a slide (another artifact picked from the artifact's own menu).
    func phoneReplaceTop(_ page: Pane) {
        phoneTransition = .none
        guard !phoneDrawer.pages.isEmpty else { pane = page; return }
        replacingTop = true
        defer { replacingTop = false }
        phoneDrawer.replaceTop(with: page)
        pane = page
    }

    /// Whether tapping `<` or edge-swiping reveals another page in the drawer (otherwise it slides back to chat).
    var phonePopsInDrawer: Bool {
        phoneDrawer.popsInDrawer
    }

    /// The drawer's `<` button: on any subpage, always pops in-drawer back to the page beneath it
    /// or Overview (never deadlocking subpages opened directly from main chat); only closes the
    /// drawer when already on Overview. One-step return to main chat is handled by `⊞`.
    func phoneBack(then done: (() -> Void)? = nil) {
        dismissKeyboard()
        guard pane != .members else {
            setDrawer(.none, animated: true)
            if let done {
                if PlatformApp.reduceMotion {
                    done()
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.32, execute: done)
                }
            }
            return
        }
        finishPhonePop(animated: true)
        done?()
    }

    /// Pops to the page under the top of `phoneDrawer` (or Overview).
    func finishPhonePop(animated: Bool = false) {
        let next = phoneDrawer.pageUnderTop ?? .members
        let shouldAnimate = animated && drawer == .swarm && !PlatformApp.reduceMotion
        phoneTransition = shouldAnimate ? .pop : .none
        if shouldAnimate {
            withAnimation(Nav.slide) {
                pane = next
            }
        } else {
            withoutAnimation {
                pane = next
            }
        }
    }
    /// The peer (or Overview) remembered behind content stacked in `pane`, used by Back and `⌘W`.
    /// Equal to `pane` while `pane` is an agent page; nil when content was opened from the Overview.
    var agentPane: Pane? {
        didSet {
            if agentPane != oldValue {
                saveCurrentPaneLayout()
                syncPaneHostVisibility()
            }
        }
    }
    /// A restored full-width pane would hide the newly selected conversation.
    var paneCoversMain = false {
        didSet { if paneCoversMain != oldValue { syncPaneHostVisibility() } }
    }

    private var mainChatCovered: Bool {
        split ? (showPane && paneCoversMain) : drawer != .none
    }

    /// Closes the content subpage: back to the peer it was opened from, or the Overview.
    func closeContent() {
        pane = agentPane ?? .members
    }
    /// The right pane's share of the detail column (`0.15...0.85`), persisted across window resizes,
    /// sidebar toggles, and conversation switches.
    var paneRatio: CGFloat = {
        let defaults = UserDefaults.standard
        if defaults.object(forKey: Nav.paneRatioKey) != nil {
            let r = defaults.double(forKey: Nav.paneRatioKey)
            if r.isFinite, r > 0.05, r < 0.95 {
                return Nav.clampPaneRatio(CGFloat(r))
            }
        }
        return Nav.defaultPaneRatio
    }() {
        didSet {
            let clamped = Self.clampPaneRatio(paneRatio)
            if abs(clamped - paneRatio) > 0.0001 {
                paneRatio = clamped
                return
            }
            UserDefaults.standard.set(Double(paneRatio), forKey: Self.paneRatioKey)
        }
    }

    static func clampPaneRatio(_ ratio: CGFloat) -> CGFloat {
        min(0.85, max(0.15, ratio))
    }

    /// Keeps the pane at least `minPaneWidth` (300 pt) and the conversation at least `minMainWidth` (320 pt).
    static func clampPane(_ w: CGFloat, in total: CGFloat) -> CGFloat {
        max(minPaneWidth, min(w, max(minPaneWidth, total - minMainWidth)))
    }

    static func paneWidth(forRatio ratio: CGFloat, in total: CGFloat) -> CGFloat {
        clampPane(total * clampPaneRatio(ratio), in: total)
    }

    static func paneRatio(forWidth width: CGFloat, in total: CGFloat) -> CGFloat {
        guard total > 0 else { return defaultPaneRatio }
        return clampPaneRatio(width / total)
    }
    /// The member conversation open in the pane, created lazily so iPhone never spins up an unused WebContent process.
    @ObservationIgnored private var _paneHost: ChatWebHost?
    var paneHost: ChatWebHost {
        if let existing = _paneHost { return existing }
        let created = ChatWebHost()
        created.selectionAnchor.voiceSurface = .pane
        created.onVoiceRecordingChanged = { [weak self] _ in self?.syncVoiceRecordingState() }
        created.selectionAnchor.onVoiceRecordingChanged = { [weak self] _ in self?.syncVoiceRecordingState() }
        created.onTranscriptReady = { [weak self] in self?.revealSplitIfReady() }
        _paneHost = created
        return created
    }
    var loadedPaneHost: ChatWebHost? { _paneHost }

    func registerInlineReply(_ handle: InlineReplyVoiceHandle) {
        keys.inlineReplyHandles.removeAll { $0.id == handle.id }
        keys.inlineReplyHandles.append(handle)
        syncVoiceRecordingState()
    }

    func unregisterInlineReply(_ id: UUID) {
        keys.inlineReplyHandles.removeAll { $0.id == id }
        syncVoiceRecordingState()
    }

    var modalInlineReplyHandle: InlineReplyVoiceHandle? {
        let handles = keys.inlineReplyHandles.filter { $0.surface == .modalSheet }
        return handles.first(where: { $0.isRecording() })
            ?? handles.last(where: { $0.isFocused() })
            ?? handles.last
    }

    var mainInlineReplyHandle: InlineReplyVoiceHandle? {
        var handles: [InlineReplyVoiceHandle] = []
        if let root = rootHost.selectionAnchor.activeVoiceHandle {
            handles.append(root)
        }
        handles.append(contentsOf: keys.inlineReplyHandles.filter { $0.surface == .mainChat })
        return handles.first(where: { $0.isRecording() })
            ?? handles.last(where: { $0.isFocused() })
            ?? handles.last
    }

    var paneInlineReplyHandle: InlineReplyVoiceHandle? {
        var handles: [InlineReplyVoiceHandle] = []
        if let pane = _paneHost?.selectionAnchor.activeVoiceHandle {
            handles.append(pane)
        }
        if let artifact = _artifactHost?.inner.selectionAnchor.activeVoiceHandle {
            handles.append(artifact)
        }
        handles.append(contentsOf: keys.inlineReplyHandles.filter { $0.surface == .pane })
        return handles.first(where: { $0.isRecording() })
            ?? handles.last(where: { $0.isFocused() })
            ?? handles.last
    }

    /// Surface-aware foreground `Reply` capsule voice handle: modal sheets see only `.modalSheet`
    /// handles; non-modal surfaces exclude hidden panes and main-column capsules covered by a
    /// full-width right pane, preferring recording -> currently focused -> active column.
    func activeInlineReplyHandle(forModal: Bool) -> InlineReplyVoiceHandle? {
        if forModal { return modalInlineReplyHandle }
        let paneCoveredMain = isRightPaneVisible && (!split || paneCoversMain)
        let paneHandle = isRightPaneVisible ? paneInlineReplyHandle : nil
        let mainHandle = paneCoveredMain ? nil : mainInlineReplyHandle
        var candidates: [InlineReplyVoiceHandle] = []
        if isPaneActive {
            if let paneHandle { candidates.append(paneHandle) }
            if let mainHandle { candidates.append(mainHandle) }
        } else {
            if let mainHandle { candidates.append(mainHandle) }
            if let paneHandle { candidates.append(paneHandle) }
        }
        return candidates.first(where: { $0.isRecording() })
            ?? candidates.first(where: { $0.isFocused() })
            ?? candidates.first
    }

    /// Foreground inline `Reply` capsule voice handle across modal or main/pane surfaces.
    var activeInlineReplyHandle: InlineReplyVoiceHandle? {
        modalInlineReplyHandle ?? activeInlineReplyHandle(forModal: false)
    }

    private var allInlineReplyHandles: [InlineReplyVoiceHandle] {
        var list = keys.inlineReplyHandles
        if let root = rootHost.selectionAnchor.activeVoiceHandle { list.append(root) }
        if let pane = _paneHost?.selectionAnchor.activeVoiceHandle { list.append(pane) }
        if let artifact = _artifactHost?.inner.selectionAnchor.activeVoiceHandle { list.append(artifact) }
        return list
    }

    /// Any inline `Reply` capsule currently recording or finalizing across all surfaces.
    var activeRecordingInlineReplyHandle: InlineReplyVoiceHandle? {
        let all = allInlineReplyHandles
        return all.first(where: { $0.isRecording() }) ?? all.first(where: { $0.isActive() })
    }

    var hasActiveVoiceSession: Bool {
        isVoiceRecording
            || rootHost.composer?.isRecording == true
            || _paneHost?.composer?.isRecording == true
            || activeRecordingInlineReplyHandle != nil
    }

    func suspendAllComposerVoice() {
        rootHost.suspendVoiceInput()
        _paneHost?.suspendVoiceInput()
    }

    func syncVoiceRecordingState() {
        let active = rootHost.isVoiceRecording
            || (_paneHost?.isVoiceRecording == true)
            || (rootHost.selectionAnchor.activeVoiceHandle?.isRecording() == true)
            || (_paneHost?.selectionAnchor.activeVoiceHandle?.isRecording() == true)
            || (_artifactHost?.inner.selectionAnchor.activeVoiceHandle?.isRecording() == true)
            || keys.inlineReplyHandles.contains(where: { $0.isRecording() })
        if isVoiceRecording != active { isVoiceRecording = active }
    }

    func finishVoiceWithEnter() {
        if let inline = activeRecordingInlineReplyHandle, inline.isRecording() {
            inline.stopVoice(true)
        } else if let pane = _paneHost, pane.isVoiceRecording {
            pane.sendCommand("voiceEnter")
        } else if rootHost.isVoiceRecording {
            rootHost.sendCommand("voiceEnter")
        }
    }

    func cancelVoiceWithEscape() {
        if let inline = activeRecordingInlineReplyHandle, inline.isActive() {
            inline.cancelVoice()
        } else if let pane = _paneHost, pane.isVoiceRecording {
            pane.sendCommand("voiceCancel")
        } else if rootHost.isVoiceRecording {
            rootHost.sendCommand("voiceCancel")
        }
    }

    /// Pooled lazy web host for the Artifact viewer so switching views never creates extra
    /// `WKWebView` / WebContent processes.
    @ObservationIgnored private var _artifactHost: ArtifactWebHost?
    var artifactHost: ArtifactWebHost {
        if let existing = _artifactHost { return existing }
        let created = ArtifactWebHost()
        created.inner.selectionAnchor.voiceSurface = .pane
        created.inner.selectionAnchor.onWillStartVoice = { [weak self] in self?.suspendAllComposerVoice() }
        created.inner.selectionAnchor.onVoiceRecordingChanged = { [weak self] _ in self?.syncVoiceRecordingState() }
        _artifactHost = created
        return created
    }
    var loadedArtifactHost: ArtifactWebHost? { _artifactHost }

    @ObservationIgnored private var sceneActive = true

    func setSceneActive(_ active: Bool) {
        guard sceneActive != active else { return }
        sceneActive = active
        syncPaneHostVisibility()
    }

    /// Tells every loaded `ChatWebHost` whether it is currently visible so hidden WebViews pause animations/RAF.
    func syncPaneHostVisibility() {
        guard sceneActive else {
            rootHost.setHidden(true, resignFocus: false)
            _paneHost?.setHidden(true, resignFocus: false)
            _artifactHost?.inner.setHidden(true, resignFocus: false)
            return
        }
        rootHost.setHidden(page != nil || mainChatCovered)

        let paneVisible: Bool
        var visiblePanes: [Pane] = []
        if split {
            paneVisible = showPane && current != nil && page == nil
            if paneVisible {
                visiblePanes.append(pane)
            }
        } else {
            paneVisible = drawer == .swarm && current != nil && page == nil
            if paneVisible {
                visiblePanes.append(pane)
            }
        }

        let showsMember = visiblePanes.contains { if case .member = $0 { return true }; return false }
        let showsArtifact = visiblePanes.contains {
            if case .artifact = $0 { return true }
            if case .file = $0 { return true }
            return false
        }

        _paneHost?.setHidden(!showsMember)
        _artifactHost?.inner.setHidden(!showsArtifact)
    }

    /// What the pane shows: Overview (`members`), a peer agent's chat, a web page, desktop, artifact or file.
    enum Pane: Hashable, Codable, Sendable {
        case members
        case member(String)
        case web(UUID)
        /// A machine's remote desktop, by node id.
        case desktop(String)
        /// An artifact file (relative path inside `brain/<conv>/`), carrying its owning session id.
        case artifact(String, sessionID: String? = nil)
        /// A text file on a node, from a `file://` link or heuristic artifact.
        case file(FileRef)

        var isArtifact: Bool {
            if case .artifact = self { return true }
            return false
        }

        /// Overview and peer chats are agent pages; everything else is content.
        var isAgent: Bool {
            switch self {
            case .members, .member: return true
            default: return false
            }
        }

        /// True when two subpages share the same singleton `ChatWebHost` (`paneHost` for `.member`,
        /// or `artifactHost` for `.file` and `.artifact`) and therefore must not be mounted live
        /// side-by-side during a push/pop.
        func sharesSingletonWebHost(with other: Pane) -> Bool {
            switch (self, other) {
            case (.member, .member),
                 (.file, .file), (.artifact, .artifact),
                 (.file, .artifact), (.artifact, .file):
                return true
            default:
                return false
            }
        }
    }

    /// Direction of the active in-drawer iPhone subpage transition.
    enum PhonePushDirection: Equatable {
        case none
        case push
        case pop
    }

    /// Each conversation's closable tabs (pages) by conversation id; see `PaneTabs.swift`.
    var tabs: [String: [Pane]]
    /// Per-conversation right-pane companion tabs (Tab 1 · single-row inline tabs).
    var paneTabStrips: [String: PaneTabStrip] = [:]
    @ObservationIgnored var webTabs: [UUID: WebTab]
    /// iPhone: the machine whose desktop fills the screen.
    var desktopCover: String?
    /// Session that owns the currently open `.artifact(relPath)` in the right pane.
    var artifactSessionID: String? {
        didSet { if artifactSessionID != oldValue { saveCurrentPaneLayout() } }
    }
    /// Machines whose desktops can be opened (`Nav.loadMachines`).
    var machines: [Machine] = []
    /// Remote desktops open beside each chat, kept across launches like its web pages.
    var openDesktops: [String: [String]] = UserDefaults.standard.dictionary(forKey: API.localKey("paneDesktops")) as? [String: [String]] ?? [:] {
        didSet {
            guard serverScope == API.serverScope else { return }
            UserDefaults.standard.set(openDesktops, forKey: API.localKey("paneDesktops"))
        }
    }
    /// Web tabs whose page is loaded, oldest first.
    @ObservationIgnored var livePages: [UUID] = []

    init() {
        (tabs, webTabs) = Self.loadTabs()
        paneLayouts = Self.loadPaneLayouts()
        paneTabStrips = Self.loadPaneTabStrips(validWebIDs: Set(webTabs.keys))
        deduplicatePersistedWebTabs()
        rootHost.onTranscriptReady = { [weak self] in self?.revealSplitIfReady() }
        rootHost.onVoiceRecordingChanged = { [weak self] _ in self?.syncVoiceRecordingState() }
        rootHost.selectionAnchor.onVoiceRecordingChanged = { [weak self] _ in self?.syncVoiceRecordingState() }
    }

    /// One-time startup deduplication of persisted web tabs across `paneTabStrips`, `tabs`,
    /// `webTabs`, and `paneLayouts`. Never runs during live browsing so in-page navigation or
    /// WebKit back/forward cannot unexpectedly destroy an active tab.
    private func deduplicatePersistedWebTabs() {
        let mainMachine = API.mainMachine
        var webRemap: [UUID: UUID] = [:]
        var duplicateEntries: [(UUID, String)] = []
        var stripsChanged = false

        for scope in Array(paneTabStrips.keys) {
            var strip = paneTabStrips[scope] ?? PaneTabStrip()
            let before = strip
            strip.tabs.removeAll { tab in
                if case .web(let id) = tab { return webTabs[id] == nil }
                return false
            }
            var keptWebByKey: [String: UUID] = [:]
            var firstBlankWeb: UUID?
            for tab in strip.tabs {
                guard case .web(let id) = tab, let web = webTabs[id] else { continue }
                if let key = PaneTab.canonicalWebKey(url: web.url, node: web.node, mainMachine: mainMachine) {
                    if let kept = keptWebByKey[key] {
                        if kept != id {
                            webRemap[id] = kept
                            duplicateEntries.append((id, scope))
                        }
                    } else {
                        keptWebByKey[key] = id
                    }
                } else if let kept = firstBlankWeb {
                    if kept != id {
                        webRemap[id] = kept
                        duplicateEntries.append((id, scope))
                    }
                } else {
                    firstBlankWeb = id
                }
            }
            let changed = strip.canonicalize(
                resolveSession: { $0 },
                mainMachine: mainMachine,
                webKey: { id in
                    guard let web = self.webTabs[id] else { return nil }
                    return PaneTab.canonicalWebKey(url: web.url, node: web.node, mainMachine: mainMachine)
                }
            )
            if changed || strip != before {
                paneTabStrips[scope] = strip.isEmpty ? nil : strip
                stripsChanged = true
            }
        }

        if !webRemap.isEmpty {
            var layoutsChanged = false
            for (scope, var layout) in paneLayouts {
                if case .web(let id) = layout.pane, let kept = webRemap[id] {
                    layout.pane = .web(kept)
                    paneLayouts[scope] = layout
                    layoutsChanged = true
                }
            }
            if layoutsChanged { persistPaneLayouts() }
        }
        for (dupID, scope) in duplicateEntries {
            removeWebTabBacking(dupID, in: scope)
        }
        if stripsChanged { savePaneTabStrips() }
    }

    private static var paneTabStripsKey: String { API.localKey("paneTabStrips") }

    private static func loadPaneTabStrips(validWebIDs: Set<UUID>) -> [String: PaneTabStrip] {
        guard let data = UserDefaults.standard.data(forKey: paneTabStripsKey),
              let saved = try? JSONDecoder().decode([String: PaneTabStrip].self, from: data) else {
            return [:]
        }
        var cleaned: [String: PaneTabStrip] = [:]
        for (scope, strip) in saved {
            // Retain only live background web/desktop sessions; transient member/file/artifact
            // visits are no longer persisted now that the multi-tab bar is retired.
            let kept = strip.tabs.filter { tab in
                switch tab {
                case .web(let id): return validWebIDs.contains(id)
                case .desktop: return true
                case .member, .file, .artifact: return false
                }
            }
            let deduped = PaneTabStrip(tabs: kept).deduplicated(mainMachine: API.mainMachine)
            if !deduped.isEmpty { cleaned[scope] = deduped }
        }
        return cleaned
    }

    func savePaneTabStrips() {
        guard serverScope == API.serverScope else { return }
        let nonEmpty = paneTabStrips.filter { !$0.value.isEmpty }
        if let data = try? JSONEncoder().encode(nonEmpty) {
            UserDefaults.standard.set(data, forKey: Self.paneTabStripsKey)
        }
    }

    /// Open companion tabs for `scope` (empty when nothing has been opened beside Overview).
    func openPaneTabs(in scope: String) -> [PaneTab] {
        paneTabStrips[scope]?.tabs ?? []
    }

    /// Normalizes a `PaneTab` against current session-ID aliases, file machine/path formatting,
    /// artifact path formatting, and trimmed desktop node names so `PaneTab.id` stays stable.
    func canonicalTab(_ tab: PaneTab) -> PaneTab {
        let mainMachine = API.mainMachine
        switch tab {
        case .member(let id):
            return .member(resolvedSessionID(id))
        case .file(var ref):
            let trimmedPath = ref.path.trimmingCharacters(in: .whitespacesAndNewlines)
            let isDir = trimmedPath.hasSuffix("/") && trimmedPath.count > 1
            let normPath = PaneTab.normalizedFilePath(trimmedPath)
            ref.path = (isDir && !normPath.hasSuffix("/")) ? (normPath + "/") : normPath
            let normMachine = PaneTab.canonicalMachine(ref.machine, mainMachine: mainMachine)
            ref.machine = normMachine.isEmpty ? nil : normMachine
            return .file(ref)
        case .artifact(let sid, let relPath):
            return .artifact(
                sessionID: resolvedArtifactSessionID(sid),
                relPath: PaneTab.normalizedArtifactPath(relPath)
            )
        case .desktop(let node):
            return .desktop(node.trimmingCharacters(in: .whitespacesAndNewlines))
        case .web:
            return tab
        }
    }

    /// The open `PaneTab` matching the currently visible right-pane subpage, or `nil` on Overview
    /// or when a legacy restored subpage is not tracked in `paneTabStrips[scope]`.
    func activePaneTab(in scope: String) -> PaneTab? {
        let candidate: PaneTab? = switch pane {
        case .members:
            nil
        case .member(let id):
            .member(resolvedSessionID(id))
        case .web(let id):
            .web(id)
        case .file(let ref):
            canonicalTab(.file(ref))
        case .artifact(let relPath, let sid):
            .artifact(
                sessionID: resolvedArtifactSessionID(sid ?? artifactSessionID ?? scope),
                relPath: PaneTab.normalizedArtifactPath(relPath)
            )
        case .desktop(let node):
            .desktop(node.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        guard let candidate else { return nil }
        let mainMachine = API.mainMachine
        let targetKey = candidate.canonicalID(mainMachine: mainMachine)
        return openPaneTabs(in: scope).first(where: { canonicalTab($0).canonicalID(mainMachine: mainMachine) == targetKey })
    }

    private func paneMatches(_ page: Pane, _ tab: PaneTab, defaultArtifactScope: String) -> Bool {
        let mainMachine = API.mainMachine
        let canonical = canonicalTab(tab)
        switch (page, canonical) {
        case (.member(let a), .member(let b)):
            return resolvedSessionID(a) == b
        case (.web(let a), .web(let b)):
            return a == b
        case (.file(let a), .file(let b)):
            return PaneTab.file(a).canonicalID(mainMachine: mainMachine) == PaneTab.file(b).canonicalID(mainMachine: mainMachine)
        case (.artifact(let a, let aSid), .artifact(let bSid, let b)):
            return PaneTab.normalizedArtifactPath(a) == b
                && resolvedArtifactSessionID(aSid ?? defaultArtifactScope) == bSid
        case (.desktop(let a), .desktop(let b)):
            return a.trimmingCharacters(in: .whitespacesAndNewlines) == b
        default:
            return false
        }
    }

    private func paneForTab(_ tab: PaneTab) -> Pane {
        switch canonicalTab(tab) {
        case .member(let id): .member(id)
        case .web(let id): .web(id)
        case .file(let ref): .file(ref)
        case .artifact(let sid, let relPath): .artifact(relPath, sessionID: sid)
        case .desktop(let node): .desktop(node)
        }
    }

    /// Records live background web/desktop sessions in `scope` without duplicating entries or
    /// persisting transient member/file/artifact visits (multi-tab bar retired).
    func recordPaneTab(_ tab: PaneTab, in scope: String?) {
        guard let scope, !scope.isEmpty else { return }
        let canonical = canonicalTab(tab)
        switch canonical {
        case .web, .desktop:
            break
        case .member, .file, .artifact:
            return
        }
        var strip = paneTabStrips[scope] ?? PaneTabStrip()
        strip.open(canonical, mainMachine: API.mainMachine)
        paneTabStrips[scope] = strip
        savePaneTabStrips()
    }

    /// Switches the right pane to `tab` (and ensures it is recorded uniquely in `scope`'s strip).
    func selectPaneTab(_ tab: PaneTab, in scope: String) {
        let canonical = canonicalTab(tab)
        switch canonical {
        case .member(let id):
            open(id)
        case .web(let id):
            recordPaneTab(.web(id), in: scope)
            show(id)
        case .file(let ref):
            recordPaneTab(.file(ref), in: scope)
            if split {
                pane = .file(ref)
                setShowPane(true, animated: false)
            } else {
                phoneOpen(.file(ref))
            }
        case .artifact(let sid, let relPath):
            guard !sid.isEmpty, !relPath.isEmpty else { return }
            recordPaneTab(.artifact(sessionID: sid, relPath: relPath), in: scope)
            artifactSessionID = sid
            if split {
                pane = .artifact(relPath, sessionID: sid)
                setShowPane(true, animated: false)
            } else {
                phoneOpen(.artifact(relPath, sessionID: sid))
            }
        case .desktop(let node):
            recordPaneTab(.desktop(node), in: scope)
            openDesktop(node, in: scope)
        }
    }

    /// Closes `tab` from `scope`'s inline strip, pruning any stale `agentPane` / `phoneDrawer`
    /// references, and selecting the neighbor tab or Overview if `tab` was active.
    func closePaneTab(_ tab: PaneTab, in scope: String) {
        let mainMachine = API.mainMachine
        let canonical = canonicalTab(tab)
        let wasActive = paneMatches(pane, canonical, defaultArtifactScope: scope)
        var strip = paneTabStrips[scope] ?? PaneTabStrip()
        let _ = strip.close(
            canonical,
            active: wasActive ? canonical : activePaneTab(in: scope),
            mainMachine: mainMachine
        )
        paneTabStrips[scope] = strip.isEmpty ? nil : strip
        savePaneTabStrips()

        if case .web(let id) = canonical {
            removeWebTabBacking(id, in: scope)
        } else if case .desktop(let node) = canonical {
            if var list = openDesktops[scope] {
                list.removeAll { $0 == node }
                openDesktops[scope] = list.isEmpty ? nil : list
            }
            if desktopCover == node { desktopCover = nil }
        }
        prunePaneHistory(matching: canonical, in: scope)

        if let rememberedAgent = agentPane, paneMatches(rememberedAgent, canonical, defaultArtifactScope: scope) {
            agentPane = nil
        }

        if !split {
            phoneDrawer.mapPagesInPlace { page in
                paneMatches(page, canonical, defaultArtifactScope: scope) ? nil : page
            }
        }

        guard wasActive else { return }

        // Standard hierarchical right pane (no multi-tab bar): closing the active subpage returns
        // cleanly to Overview (or the parent agent when a file/artifact was stacked over a peer).
        if pane.isAgent || agentPane == nil || agentPane == .members {
            pane = .members
            agentPane = .members
        } else {
            closeContent()
        }
        if !split, pane == .members {
            phoneDrawer.reset()
        }
    }

    private static func loadPaneLayouts() -> [String: PaneLayout] {
        guard let data = UserDefaults.standard.data(forKey: paneLayoutsKey),
              let saved = try? JSONDecoder().decode([String: PaneLayout].self, from: data) else { return [:] }
        return saved
    }

    private func persistPaneLayouts() {
        guard serverScope == API.serverScope else { return }
        if paneLayouts.count > Self.maxSavedPaneLayouts {
            let keep = paneLayouts
                .sorted { $0.value.lastUsedAt > $1.value.lastUsedAt }
                .prefix(Self.maxSavedPaneLayouts)
            paneLayouts = Dictionary(uniqueKeysWithValues: keep.map { ($0.key, $0.value) })
        }
        if let data = try? JSONEncoder().encode(paneLayouts) {
            UserDefaults.standard.set(data, forKey: Self.paneLayoutsKey)
        }
    }

    private func saveCurrentPaneLayout() {
        guard split, !isRestoringLayout, let scope = activeLayoutScope else { return }
        paneLayouts[scope] = PaneLayout(
            showPane: showPane,
            pane: pane,
            agentPane: agentPane,
            artifactSessionID: pane.isArtifact ? artifactSessionID : nil,
            lastUsedAt: Date().timeIntervalSince1970
        )
        persistPaneLayouts()
    }

    /// Saves the outgoing chat's right-pane layout and restores (or initializes) the layout for `scopeID`.
    func activatePaneLayout(for scopeID: String?, model: AppModel? = nil) {
        let resolvedModel = model ?? appModel
        if let resolvedModel { appModel = resolvedModel }
        guard activeLayoutScope != scopeID else { return }

        if activeLayoutScope != nil {
            saveCurrentPaneLayout()
        }
        // The outgoing chat's page is still on screen: keep how it looks for when it comes back.
        if case .web(let id) = pane { webTabs[id]?.capture() }
        activeLayoutScope = scopeID
        paneTransitionAnimated = false
        isRestoringLayout = true
        defer { isRestoringLayout = false }

        guard let scopeID, split else {
            resetPhonePane()
            if let scopeID {
                var history = NavigationHistory<Pane>()
                history.visit(.members)
                paneHistories[scopeID] = history
            }
            return
        }

        if var saved = paneLayouts[scopeID] {
            let validated = validatedPane(
                saved.pane,
                artifactSessionID: saved.artifactSessionID,
                for: scopeID
            )
            setShowPane(saved.showPane && !paneCoversMain, animated: false)
            pane = validated.pane
            agentPane = validated.pane.isAgent ? validated.pane
                : saved.agentPane.map { validatedAgent($0) }
            artifactSessionID = validated.artifactSessionID
            saved.pane = validated.pane
            saved.agentPane = agentPane
            saved.artifactSessionID = validated.artifactSessionID
            saved.lastUsedAt = Date().timeIntervalSince1970
            paneLayouts[scopeID] = saved
            persistPaneLayouts()
        } else {
            // Unvisited chat: default collapsed until the user opens the pane.
            setShowPane(false, animated: false)
            pane = .members
            agentPane = .members
            artifactSessionID = nil
        }
        seedPaneHistoryIfNeeded(for: scopeID)
    }

    /// Re-validates the active pane once async peer/machine metadata finishes loading.
    func validateRestoredPane(for scopeID: String) {
        guard split, !isRestoringLayout, activeLayoutScope == scopeID else { return }
        let validated = validatedPane(
            pane,
            artifactSessionID: artifactSessionID,
            for: scopeID
        )
        if validated.pane != pane || validated.artifactSessionID != artifactSessionID {
            pane = validated.pane
            artifactSessionID = validated.artifactSessionID
        }
        if let agent = agentPane, !pane.isAgent {
            let checked = validatedAgent(agent)
            if checked != agent { agentPane = checked }
        }
    }

    private func validatedAgent(_ candidate: Pane) -> Pane {
        guard candidate.isAgent, let scope = activeLayoutScope else { return .members }
        return validatedPane(candidate, artifactSessionID: nil, for: scope).pane
    }

    private func validatedPane(_ candidate: Pane, artifactSessionID savedArtSID: String?,
                               for scopeID: String) -> (pane: Pane, artifactSessionID: String?) {
        switch candidate {
        case .members:
            return (.members, nil)
        case .member(let convID):
            let resolvedID = resolvedSessionID(convID)
            guard resolvedID != scopeID else { return (.members, nil) }
            let model = appModel
            let keep = SwarmRouting.keepsMemberPane(
                resolvedID,
                listLoaded: model?.loadedOnce ?? false,
                isKnown: model.map { $0.summary(resolvedID) != nil || $0.peer(for: resolvedID) != nil } ?? false
            )
            return keep ? (.member(resolvedID), nil) : (.members, nil)
        case .web(let tabID):
            guard webTabs[tabID] != nil, tabs(in: scopeID).contains(.web(tabID)) else {
                return (.members, nil)
            }
            return (.web(tabID), nil)
        case .desktop(let nodeID):
            guard openDesktopIDs(in: scopeID).contains(nodeID) else {
                return (.members, nil)
            }
            if !machines.isEmpty, !machines.contains(where: { $0.id == nodeID }) {
                return (.members, nil)
            }
            return (.desktop(nodeID), nil)
        case .artifact(let relPath, let sid):
            let ownerSID = resolvedSessionID(sid ?? savedArtSID ?? scopeID)
            let belongsToScope = ownerSID == scopeID
                || (appModel?.peers(for: scopeID).contains(where: { $0.session == ownerSID }) == true)
            guard belongsToScope else { return (.members, nil) }
            if let known = appModel?.artifacts(for: ownerSID), !known.isEmpty,
               !known.contains(where: { $0.relPath == relPath }) {
                return (.members, nil)
            }
            return (.artifact(relPath, sessionID: ownerSID), ownerSID)
        case .file(let ref):
            return (.file(ref), nil)
        }
    }

    func resolvedSessionID(_ id: String) -> String {
        guard let model = appModel else {
            return id.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return SwarmRouting.canonicalSessionID(
            id,
            replacements: model.createdNew,
            boardIDs: model.boardIDs,
            boardRetired: model.boardRetired,
            boardSessions: model.boardSessionsByName
        )
    }

    /// Resolves an artifact's owning session ID only through live in-session promotions (`createdNew`),
    /// never rewriting retired `brain/<oldSID>/` directories across `boardRetired` (which stay at `oldSID`).
    func resolvedArtifactSessionID(_ id: String) -> String {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let map = appModel?.createdNew, !map.isEmpty else { return trimmed }
        return SwarmRouting.resolvedSession(trimmed, replacements: map)
    }

    /// Reconciles right-pane session aliases (`createdNew`, `boardRetired`, `boardIDs`, `boardLabels`)
    /// and removes orphaned missing web tabs without disturbing live web tabs whose URLs changed
    /// through in-page browsing.
    func reconcilePaneTabs(using model: AppModel) {
        appModel = model
        let replacements = model.createdNew
        let boardIDs = model.boardIDs
        let boardRetired = model.boardRetired
        let boardSessions = model.boardSessionsByName
        let mainMachine = API.mainMachine
        let resolveMember: (String) -> String = { raw in
            SwarmRouting.canonicalSessionID(
                raw,
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            )
        }
        let resolveArtifact: (String) -> String = { raw in
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !replacements.isEmpty else { return trimmed }
            return SwarmRouting.resolvedSession(trimmed, replacements: replacements)
        }

        var stripsChanged = false
        for scope in Array(paneTabStrips.keys) {
            var strip = paneTabStrips[scope] ?? PaneTabStrip()
            let before = strip
            strip.tabs.removeAll { tab in
                if case .web(let id) = tab { return webTabs[id] == nil }
                return false
            }
            let changed = strip.canonicalize(
                resolveSession: resolveMember,
                resolveArtifactSession: resolveArtifact,
                excluding: scope,
                mainMachine: mainMachine
            )
            if changed || strip != before {
                paneTabStrips[scope] = strip.isEmpty ? nil : strip
                stripsChanged = true
            }
        }

        let rewritePane: (Pane) -> Pane = { page in
            switch page {
            case .member(let id):
                let next = resolveMember(id)
                return next == id ? page : .member(next)
            case .artifact(let relPath, let sid):
                let normPath = PaneTab.normalizedArtifactPath(relPath)
                let nextSID = sid.map(resolveArtifact)
                if normPath == relPath && nextSID == sid { return page }
                return .artifact(normPath, sessionID: nextSID)
            default:
                return page
            }
        }

        withoutAnimation {
            let resolvedCurrent = current.map(resolveMember)
            let hadStack = !phoneDrawer.pages.isEmpty
            phoneDrawer.mapPagesInPlace { page in
                let updated = rewritePane(page)
                if case .member(let id) = updated, id == resolvedCurrent { return nil }
                return updated
            }
            let rawNextPane = rewritePane(pane)
            let effectivePane: Pane = {
                if case .member(let id) = rawNextPane, id == resolvedCurrent {
                    return split ? .members : (phoneDrawer.pages.last ?? .members)
                }
                return rawNextPane
            }()
            if effectivePane != pane {
                if !split {
                    if effectivePane == .members {
                        phoneDrawer.reset()
                    } else if !hadStack || phoneDrawer.pages.last != effectivePane {
                        phoneDrawer.replaceTop(with: effectivePane)
                        if phoneDrawer.pages.isEmpty {
                            phoneDrawer.pages = [effectivePane]
                        }
                    }
                    replacingTop = true
                    defer { replacingTop = false }
                    pane = effectivePane
                } else {
                    pane = effectivePane
                }
            }
            let effectiveAgentPane: Pane? = agentPane.map { existing in
                let rewritten = rewritePane(existing)
                if case .member(let id) = rewritten, id == resolvedCurrent {
                    return .members
                }
                return rewritten
            }
            if effectiveAgentPane != agentPane {
                agentPane = effectiveAgentPane
            }
            if let artID = artifactSessionID {
                let nextArtID = resolveArtifact(artID)
                if nextArtID != artID { artifactSessionID = nextArtID }
            }
            for scopeKey in Array(paneHistories.keys) {
                if var history = paneHistories[scopeKey] {
                    let resolvedScope = resolveMember(scopeKey)
                    history.rewrite { entry in
                        let updated = rewritePane(entry)
                        if case .member(let id) = updated, id == resolvedScope { return nil }
                        return updated
                    }
                    paneHistories[scopeKey] = history
                }
            }
            if stripsChanged {
                savePaneTabStrips()
            }
        }
    }

    /// The worker chat on screen in the pane.
    var paneMember: String? {
        if case .member(let id) = pane { return id }
        return nil
    }

    /// Collects active session replacements referenced anywhere in pane navigation state
    /// (`pane`, `agentPane`, `phoneStack`, `artifactSessionID`, or forward-pane history).
    func recycledPaneReplacements(in replacements: [String: String]) -> [String: String] {
        guard !replacements.isEmpty else { return [:] }
        var updates: [String: String] = [:]
        func check(_ id: String) {
            let resolved = SwarmRouting.resolvedSession(id, replacements: replacements)
            if resolved != id { updates[id] = resolved }
        }
        if case .member(let id) = pane { check(id) }
        if case .artifact(_, let sid) = pane, let sid { check(sid) }
        if case .member(let id)? = agentPane { check(id) }
        for page in phoneDrawer.pages {
            if case .member(let id) = page { check(id) }
            if case .artifact(_, let sid) = page, let sid { check(sid) }
        }
        if let id = artifactSessionID { check(id) }
        for entry in mainHistory.entries {
            if case .chat(let id) = entry { check(id) }
        }
        for history in paneHistories.values {
            for entry in history.entries {
                if case .member(let id) = entry { check(id) }
                if case .artifact(_, let sid) = entry, let sid { check(sid) }
            }
        }
        for strip in paneTabStrips.values {
            for tab in strip.tabs {
                switch tab {
                case .member(let id): check(id)
                case .artifact(let id, _): check(id)
                default: break
                }
            }
        }
        return updates
    }

    /// Updates open pane state (`pane`, `agentPane`, `phoneStack`, `artifactSessionID`, and
    /// forward-pane history) in place when referenced member sessions are recycled, without
    /// pushing duplicate pages onto the iPhone drawer stack or disturbing `phoneStackOverChat`.
    func applyRecycledMembers(_ replacements: [String: String]) {
        guard !replacements.isEmpty else { return }
        let rewrite: (Pane) -> Pane = { page in
            switch page {
            case .member(let id):
                let next = SwarmRouting.resolvedSession(id, replacements: replacements)
                return next == id ? page : .member(next)
            case .artifact(let relPath, let sid):
                guard let sid else { return page }
                let next = SwarmRouting.resolvedSession(sid, replacements: replacements)
                return next == sid ? page : .artifact(relPath, sessionID: next)
            default:
                return page
            }
        }
        withoutAnimation {
            let nextPane = rewrite(pane)
            let nextAgentPane = agentPane.map(rewrite)
            let hadStack = !phoneDrawer.pages.isEmpty
            phoneDrawer.mapPagesInPlace { page in
                let updated = rewrite(page)
                if case .member(let id) = updated, id == current { return nil }
                return updated
            }
            if nextPane != pane {
                let effectivePane: Pane = {
                    if case .member(let id) = nextPane, id == current {
                        return split ? .members : (phoneDrawer.pages.last ?? .members)
                    }
                    return nextPane
                }()
                if !split {
                    if effectivePane == .members {
                        phoneDrawer.reset()
                    } else if !hadStack || phoneDrawer.pages.last != effectivePane {
                        phoneDrawer.replaceTop(with: effectivePane)
                        if phoneDrawer.pages.isEmpty {
                            phoneDrawer.pages = [effectivePane]
                        }
                    }
                    replacingTop = true
                    defer { replacingTop = false }
                    pane = effectivePane
                } else {
                    pane = effectivePane
                }
            }
            if let nextAgentPane, nextAgentPane != agentPane {
                if case .member(let id) = nextAgentPane, id == current {
                    agentPane = .members
                } else {
                    agentPane = nextAgentPane
                }
            }
            if let artID = artifactSessionID {
                let nextArtID = SwarmRouting.resolvedSession(artID, replacements: replacements)
                if nextArtID != artID { artifactSessionID = nextArtID }
            }
            mainHistory.rewrite { entry in
                guard case .chat(let id) = entry else { return entry }
                return .chat(SwarmRouting.resolvedSession(id, replacements: replacements))
            }
            for scopeKey in Array(paneHistories.keys) {
                if var history = paneHistories[scopeKey] {
                    history.rewrite { entry in
                        let updated = rewrite(entry)
                        if case .member(let id) = updated, id == scopeKey { return nil }
                        return updated
                    }
                    paneHistories[scopeKey] = history
                }
            }
            var stripsChanged = false
            for key in Array(paneTabStrips.keys) {
                var strip = paneTabStrips[key] ?? PaneTabStrip()
                let before = strip
                // Exclude only the owning scope's own session id so another scope's tab pointing
                // to the currently active main chat is preserved.
                strip.rewriteMembers(replacements, excluding: key)
                if strip != before {
                    paneTabStrips[key] = strip.isEmpty ? nil : strip
                    stripsChanged = true
                }
            }
            if stripsChanged {
                savePaneTabStrips()
            }
        }
    }

    /// Updates an open member pane when its session is recycled into a fresh conversation.
    func followRecycledMember(from oldID: String, to newID: String) {
        guard oldID != newID else { return }
        applyRecycledMembers([oldID: newID])
    }

    /// Follows an in-place recycle or home first-send promotion of the main chat (`current`),
    /// keeping any open right pane or iPhone drawer stack intact instead of closing or resetting it.
    func followRecycledCurrent(from oldID: String, to newID: String) {
        let target = resolvedSessionID(newID)
        guard current == oldID, target != oldID else { return }
        RecentUse.note(target)
        withoutAnimation {
            if split, activeLayoutScope == oldID {
                saveCurrentPaneLayout()
                if var migrated = paneLayouts.removeValue(forKey: oldID) {
                    if migrated.pane == .member(oldID) || migrated.pane == .member(target) {
                        migrated.pane = .members
                    }
                    if migrated.agentPane == .member(oldID) || migrated.agentPane == .member(target) {
                        migrated.agentPane = .members
                    }
                    if migrated.artifactSessionID == oldID {
                        migrated.artifactSessionID = target
                    }
                    if case .artifact(let relPath, let sid) = migrated.pane, sid == oldID {
                        migrated.pane = .artifact(relPath, sessionID: target)
                    }
                    paneLayouts[target] = migrated
                    persistPaneLayouts()
                }
                activeLayoutScope = target
            } else if activeLayoutScope == oldID {
                activeLayoutScope = target
            }
            if artifactSessionID == oldID {
                artifactSessionID = target
            }
            if !split {
                phoneDrawer.mapPagesInPlace { page in
                    if page == .member(oldID) || page == .member(target) { return nil }
                    if case .artifact(let relPath, let sid) = page, sid == oldID {
                        return .artifact(relPath, sessionID: target)
                    }
                    return page
                }
                if pane == .member(oldID) || pane == .member(target) {
                    let next = phoneDrawer.pages.last ?? .members
                    replacingTop = true
                    defer { replacingTop = false }
                    pane = next
                } else if case .artifact(let relPath, let sid) = pane, sid == oldID {
                    replacingTop = true
                    defer { replacingTop = false }
                    pane = .artifact(relPath, sessionID: target)
                }
            } else if pane == .member(oldID) || pane == .member(target) {
                pane = .members
            } else if case .artifact(let relPath, let sid) = pane, sid == oldID {
                pane = .artifact(relPath, sessionID: target)
            }
            if agentPane == .member(oldID) || agentPane == .member(target) {
                agentPane = .members
            }
            mainHistory.rewrite { entry in
                entry == .chat(oldID) ? .chat(target) : entry
            }
            if var migratedHistory = paneHistories.removeValue(forKey: oldID) {
                migratedHistory.rewrite { entry in
                    if entry == .member(oldID) || entry == .member(target) { return nil }
                    if case .artifact(let relPath, let sid) = entry, sid == oldID {
                        return .artifact(relPath, sessionID: target)
                    }
                    return entry
                }
                paneHistories[target] = migratedHistory
            }
            if var migratedStrip = paneTabStrips.removeValue(forKey: oldID) {
                migratedStrip.rewriteMembers([oldID: target], excluding: target)
                paneTabStrips[target] = migratedStrip.isEmpty ? nil : migratedStrip
                savePaneTabStrips()
            }
            if let oldWebTabs = tabs.removeValue(forKey: oldID), !oldWebTabs.isEmpty {
                var merged = tabs[target] ?? []
                for entry in oldWebTabs where !merged.contains(entry) {
                    merged.append(entry)
                }
                tabs[target] = merged
                saveTabs()
            }
            if let oldDesktops = openDesktops.removeValue(forKey: oldID), !oldDesktops.isEmpty {
                var merged = openDesktops[target] ?? []
                for node in oldDesktops where !merged.contains(node) {
                    merged.append(node)
                }
                openDesktops[target] = merged
            }
            current = target
        }
    }

    /// Select an agent from any surface. History and explicit Open in Main restore a
    /// specific column and bypass selection. Only switching main chats swaps saved layouts.
    func open(_ id: String) {
        keys.pendingLink = nil
        keys.pageLink = nil
        keys.messageTarget = nil
        let target = resolvedSessionID(id)
        guard !target.isEmpty else { return }
        let model = appModel
        let activeMain = current.map(resolvedSessionID)
        let previous = activeMain == nil ? lastMainChat.map(resolvedSessionID) : nil
        let destination = SwarmRouting.agentDestination(
            target: target, sidebarRow: model?.listed.peek(target),
            archivedSessions: model?.archivedSessions ?? [],
            current: activeMain, previous: previous, home: model?.homeSessionID, split: split
        )
        applyAgentDestination(destination, target: target)
        if model?.manualUnread.peek(target) == true { model?.markRead(target, force: true) }
    }

    private func applyAgentDestination(_ destination: SwarmRouting.AgentDestination, target: String) {
        switch destination {
        case .main:
            openInMain(target)
        case .pane(let main), .drawer(let main):
            if current == nil { openInMain(main) }
            keys.memberCycle = nil
            RecentUse.note(target)
            recordPaneTab(.member(target), in: current)
            if case .drawer = destination {
                phoneOpen(.member(target))
            } else {
                showAgent(.member(target))
            }
            transferChatFocus(toPane: true)
        }
    }

    /// Shortcuts honor the live first responder before the column preference. Release the
    /// previous chat synchronously, even when the destination is read-only or still mounting.
    private func transferChatFocus(toPane: Bool) {
        let old = toPane ? rootHost : loadedPaneHost
        if let old, old.webView.containsFirstResponder {
#if os(macOS)
            old.webView.window?.makeFirstResponder(nil)
#else
            old.webView.window?.endEditing(true)
#endif
        }
        keys.paneFocused = toPane
        // A new ChatView focuses in its session task. Re-selecting an existing chat
        // does not restart that task, so hand the keyboard to its mounted composer here.
        let selected = toPane ? loadedPaneHost : rootHost
        if let selected, let id = toPane ? paneMember : current,
           selected.presentedSession == id, keys.sidebarKeyTarget != id, !selected.webView.containsFirstResponder,
           HardwareKeyboard.isConnected, keys.palette == nil {
            selected.sendCommand("focus")
        }
    }

    /// Screenshot arguments explicitly name the pane, independent of pin state.
    func openBeside(_ id: String) {
        let target = resolvedSessionID(id)
        guard let current, !target.isEmpty, target != resolvedSessionID(current) else { return }
        applyAgentDestination(split ? .pane(main: current) : .drawer(main: current), target: target)
    }

    /// Shows an agent page in the right pane.
    func showAgent(_ agent: Pane) {
        pane = agent
        if !showPane { setShowPane(true, animated: true) }
    }

    func openArtifact(_ relPath: String, in sessionID: String) {
        let normalizedPath = PaneTab.normalizedArtifactPath(relPath)
        let resolvedSID = resolvedArtifactSessionID(sessionID)
        guard !normalizedPath.isEmpty, !resolvedSID.isEmpty else { return }
        artifactSessionID = resolvedSID
        recordPaneTab(.artifact(sessionID: resolvedSID, relPath: normalizedPath), in: current ?? resolvedSID)
        if split {
            pane = .artifact(normalizedPath, sessionID: resolvedSID)
            setShowPane(true, animated: false)
        } else {
            phoneOpen(.artifact(normalizedPath, sessionID: resolvedSID))
        }
    }

    /// Opens a file from a `file://` link beside the conversation (iPad, Mac) or over it (iPhone);
    /// an HTML file opens as a web page in `scope`, and eligible `/.gemini/.../brain/<sid>/<relPath>`
    /// links route to `.artifact` so every entry point deduplicates to one tab.
    func openFile(_ ref: FileRef, in scope: String?) {
        var ref = ref
        let named = FileRef.split(ref.path)
        ref.path = named.path
        // The file is on the machine the link names, else on the linking conversation's machine.
        ref.machine = ref.machine ?? named.machine ?? API.machine(of: scope)
        guard !ref.path.isEmpty else { return }
        if ref.machine == nil, let scope {
            let pending = ref
            Task {
                var ref = pending
                ref.machine = await API.configured.resolveMachine(of: scope) ?? ""
                self.openFile(ref, in: scope)
            }
            return
        }
        if ref.machine == "" { ref.machine = nil }
        if PaneTab.canonicalMachine(ref.machine, mainMachine: API.mainMachine).isEmpty,
           let artifact = PaneTab.brainArtifact(
               from: ref.path,
               forceSource: ref.forceSource,
               hasLineAnchor: ref.lines != nil
           ) {
            openArtifact(artifact.relPath, in: artifact.sessionID)
            return
        }
        if ref.isPage {
            // The page loads through the ports site from the machine that has the file; swarmd finds it when unknown.
            if let node = ref.machine {
                openWeb(URL(fileURLWithPath: ref.path), in: scope, node: node)
                return
            }
            Task {
                let node = await API.configured.fileMachine(ref.path)
                self.openWeb(URL(fileURLWithPath: ref.path), in: scope, node: node)
            }
            return
        }
        let effectiveRef: FileRef
        if case .file(let normalized) = canonicalTab(.file(ref)) {
            effectiveRef = normalized
        } else {
            effectiveRef = ref
        }
        recordPaneTab(.file(effectiveRef), in: scope ?? current)
        if split {
            pane = .file(effectiveRef)
            setShowPane(true, animated: false)
        } else {
            phoneOpen(.file(effectiveRef))
        }
    }

    func togglePane() {
        if split {
            if showPane { dismissKeyboard() }
            setShowPane(!showPane, animated: true)
        } else {
            let opening = drawer != .swarm
            dismissKeyboard()
            setDrawer(opening ? .swarm : .none, animated: true)
        }
    }

    /// Puts a worker in the main column the way a chat from the list goes there: an instant swap in
    /// the main web view, with its swarm's Overview kept on the right. (A pushed route used to play
    /// a full-screen slide, popped back to the coordinator when the pane opened another worker, and
    /// left the second of two pushed workers unable to scroll in the shared worker web view.)
    func openInMain(_ id: String) {
        selectMain(id)
        // iPhone: the drawer resets itself once it has slid away (`resetPhonePane`).
        if split, case .member(let openID) = pane, resolvedSessionID(openID) == resolvedSessionID(id) {
            pane = .members
        }
        transferChatFocus(toPane: false)
    }

    /// The drawers' slide (open, close, follow a finger's release).
    static let slide = Motion.slow

    // Layout and load both columns immediately under one paper cover. The
    // sidebar stays interactive, so a later selection can supersede this one.
    private(set) var pendingSplit: String?

    func revealSplitIfReady() {
        guard let id = pendingSplit, id == current, rootHost.presentedSession == id else { return }
        if showPane, let member = paneMember, loadedPaneHost?.presentedSession != member { return }
        withAnimation(Motion.arrive) { pendingSplit = nil }
    }

    /// Opens a chat in the main column, from anywhere: the chat list (agent or pinned worker row),
    /// the right drawer, a link, a shortcut. All state writes (including closing an open iPhone
    /// drawer) stay in one plain transaction so SwiftUI never triggers a re-entrant `willSet`
    /// transaction flush that drops either the chat swap or the drawer dismissal; the compact
    /// drawer animates its slide declaratively while keeping `Detail()` un-animated.
    private func selectMain(_ id: String) {
        keys.pendingLink = nil
        let target = resolvedSessionID(id)
        if keys.sidebarKeyTarget != target { keys.sidebarKeyTarget = nil }
        keys.memberCycle = nil
        keys.paneFocused = false
        if split && paneCoversMain && showPane && target == current {
            setShowPane(false, animated: true)
        }
        if target != current { Perf.begin("switch"); RecentUse.note(target) }
        let closingDrawer = drawer != .none
        if closingDrawer { dismissKeyboard() }
        page = nil
        let previousCurrent = current
        let promoting = previousCurrent.flatMap { appModel?.createdNew[$0] } == target
        if target != previousCurrent {
            activatePaneLayout(for: target)
#if os(iOS)
            pendingSplit = split && showPane && !promoting && rootHost.presentedSession != target ? target : nil
            if let pending = pendingSplit {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
                    guard let self, self.pendingSplit == pending else { return }
                    withAnimation(Motion.arrive) { self.pendingSplit = nil }
                }
            }
#else
            pendingSplit = nil
#endif
        }
        if !isNavigatingMainHistory {
            if promoting, let previousCurrent {
                mainHistory.rewrite { $0 == .chat(previousCurrent) ? .chat(target) : $0 }
            } else {
                mainHistory.visit(.chat(target))
            }
        }
        current = target
        if closingDrawer { setDrawer(.none, animated: true) }
    }

    func openPage(_ p: Page) {
        keys.pendingLink = nil
        keys.pageLink = nil
        keys.messageTarget = nil
        keys.memberCycle = nil
        paneTransitionAnimated = false
        let closingDrawer = drawer != .none
        if closingDrawer { dismissKeyboard() }
        if current != nil { activatePaneLayout(for: nil) }
        pendingSplit = nil
        current = nil
        page = p
        if !isNavigatingMainHistory {
            mainHistory.visit(.page(p))
        }
        if closingDrawer { setDrawer(.none, animated: true) }
    }

    // MARK: Navigation history (main column + per-chat right pane)

    private func seedPaneHistoryIfNeeded(for scopeID: String) {
        guard paneHistories[scopeID] == nil else { return }
        var history = NavigationHistory<Pane>()
        history.visit(.members)
        if let agentPane, agentPane != .members, agentPane != pane {
            history.visit(agentPane)
        }
        if pane != .members {
            history.visit(pane)
        }
        paneHistories[scopeID] = history
    }

    private func recordPaneHistory(_ next: Pane, in scope: String) {
        var history = paneHistories[scope] ?? NavigationHistory<Pane>()
        if history.isEmpty {
            history.visit(.members)
        }
        history.visit(next)
        paneHistories[scope] = history
    }

    func prunePaneHistory(matching tab: PaneTab, in scope: String) {
        guard var history = paneHistories[scope] else { return }
        history.removeAll { paneMatches($0, tab, defaultArtifactScope: scope) }
        paneHistories[scope] = history
    }

    func pruneArchivedSession(_ id: String) {
        if lastMainChat == id { lastMainChat = nil }
        mainHistory.removeAll { $0 == .chat(id) }
        for scope in Array(paneHistories.keys) {
            if scope == id {
                paneHistories.removeValue(forKey: scope)
            } else if var history = paneHistories[scope] {
                history.removeAll { $0 == .member(id) }
                paneHistories[scope] = history
            }
        }
    }

    private func isValidPaneHistoryEntry(_ entry: Pane, in scope: String) -> Bool {
        switch entry {
        case .members:
            return true
        case .member(let id):
            let resolved = resolvedSessionID(id)
            return resolved != scope
        case .web(let id):
            return webTabs[id] != nil && tabs(in: scope).contains(.web(id))
        case .desktop(let node):
            return openDesktopIDs(in: scope).contains(node)
        case .artifact, .file:
            return true
        }
    }

    var canGoBackMain: Bool {
        mainHistory.hasValidBack()
    }

    var canGoForwardMain: Bool {
        mainHistory.hasValidForward()
    }

    func goBackMain(model: AppModel? = nil) {
        guard let target = mainHistory.goBack() else { return }
        applyMainDestination(target, model: model ?? appModel)
    }

    func goForwardMain(model: AppModel? = nil) {
        guard let target = mainHistory.goForward() else { return }
        applyMainDestination(target, model: model ?? appModel)
    }

    private func applyMainDestination(_ destination: MainDestination, model: AppModel?) {
        isNavigatingMainHistory = true
        defer { isNavigatingMainHistory = false }
        switch destination {
        case .chat(let id):
            openInMain(id)
            let focused = focusedSessionID ?? active ?? current
            NotificationManager.shared.recordInteraction(
                activeSession: focused,
                visibleSessions: windowVisibleSessionIDs,
                windowID: presenceWindowID
            )
            if let current, NotificationManager.shared.isWindowActive(presenceWindowID) {
                model?.markReadOnDisplay(current)
            }
        case .page(let p):
            openPage(p)
        }
    }

    func selectMainHistory(index: Int, entry: MainDestination) {
        guard mainHistory.select(at: index, matching: entry) else { return }
        applyMainDestination(entry, model: appModel)
    }

    func mainHistoryTitle(_ entry: MainDestination) -> String {
        title(for: entry, model: appModel)
    }

    func backMainTitle(model: AppModel? = nil) -> String? {
        mainHistory.peekBack().map { title(for: $0, model: model ?? appModel) }
    }

    func forwardMainTitle(model: AppModel? = nil) -> String? {
        mainHistory.peekForward().map { title(for: $0, model: model ?? appModel) }
    }

    private func title(for destination: MainDestination, model: AppModel?) -> String {
        switch destination {
        case .page(let p):
            return p.title
        case .chat(let id):
            if let model {
                if let summary = model.summary(id), !plain(summary.title).isEmpty {
                    return plain(summary.title)
                }
                if let peer = model.peer(for: id), !peer.label.isEmpty {
                    return peer.label
                }
            }
            return "Chat"
        }
    }

    /// WebKit back/forward state for the currently visible `.web` tab in the right pane.
    var canGoBackActiveWeb: Bool {
        guard case .web(let id) = pane, let tab = webTabs[id], tab.isLive else { return false }
        return !tab.page.backForwardList.backList.isEmpty
    }

    var canGoForwardActiveWeb: Bool {
        guard case .web(let id) = pane, let tab = webTabs[id], tab.isLive else { return false }
        return !tab.page.backForwardList.forwardList.isEmpty
    }

    @discardableResult
    func goBackActiveWeb() -> Bool {
        guard case .web(let id) = pane, let tab = webTabs[id], tab.isLive,
              let item = tab.page.backForwardList.backList.last else { return false }
        tab.page.load(item)
        return true
    }

    @discardableResult
    func goForwardActiveWeb() -> Bool {
        guard case .web(let id) = pane, let tab = webTabs[id], tab.isLive,
              let item = tab.page.backForwardList.forwardList.first else { return false }
        tab.page.load(item)
        return true
    }

    var canGoBackPane: Bool {
        guard let scope = activeLayoutScope ?? current else { return false }
        if case .file = pane, activeFileBack != nil { return true }
        if let history = paneHistories[scope],
           history.hasValidBack(where: { isValidPaneHistoryEntry($0, in: scope) }) {
            return true
        }
        return pane != .members
    }

    var canGoForwardPane: Bool {
        guard let scope = activeLayoutScope ?? current,
              let history = paneHistories[scope] else { return false }
        return history.hasValidForward(where: { isValidPaneHistoryEntry($0, in: scope) })
    }

    func goBackPane() {
        if case .file = pane, let back = activeFileBack, back() {
            return
        }
        guard let scope = activeLayoutScope ?? current else { return }
        if var history = paneHistories[scope] {
            let target = history.goBack(where: { isValidPaneHistoryEntry($0, in: scope) })
            paneHistories[scope] = history
            if let target {
                applyPaneFromHistory(target, in: scope)
                return
            }
        }
        guard pane != .members else { return }
        let outgoing = pane
        let fallback: Pane = (!outgoing.isAgent && agentPane != nil && agentPane != .members) ? agentPane! : .members
        var synced = NavigationHistory<Pane>()
        synced.visit(fallback)
        synced.visit(outgoing)
        _ = synced.goBack()
        paneHistories[scope] = synced
        applyPaneFromHistory(fallback, in: scope)
    }

    func goForwardPane() {
        guard let scope = activeLayoutScope ?? current,
              var history = paneHistories[scope],
              let target = history.goForward(where: { isValidPaneHistoryEntry($0, in: scope) }) else { return }
        paneHistories[scope] = history
        applyPaneFromHistory(target, in: scope)
    }

    func paneHistoryChoices(in scope: String) -> [(index: Int, title: String, pane: Pane)] {
        guard let history = paneHistories[scope] else { return [] }
        return history.entries.indices.reversed().compactMap { index in
            let entry = history.entries[index]
            guard index != history.index, isValidPaneHistoryEntry(entry, in: scope) else { return nil }
            return (index, title(for: entry, scope: scope, model: appModel), entry)
        }
    }

    func selectPaneHistory(in scope: String, index: Int, entry: Pane) {
        guard split, scope == (activeLayoutScope ?? current), isValidPaneHistoryEntry(entry, in: scope),
              paneHistories[scope]?.select(at: index, matching: entry) == true else { return }
        keys.paneFocused = true
        applyPaneFromHistory(entry, in: scope)
    }

    private func applyPaneFromHistory(_ target: Pane, in scope: String) {
        isNavigatingPaneHistory = true
        defer { isNavigatingPaneHistory = false }
        if case .web(let id) = target { touch(id) }
        if case .artifact(_, let sid) = target, let sid { artifactSessionID = sid }
        pane = target
        if split, !showPane { setShowPane(true, animated: true) }
    }

    func backPaneTitle(model: AppModel? = nil) -> String? {
        if case .file = pane, activeFileBack != nil {
            return activeFileBackTitle ?? "Archive"
        }
        guard let scope = activeLayoutScope ?? current else { return nil }
        if let target = paneHistories[scope]?.peekBack(where: { isValidPaneHistoryEntry($0, in: scope) }) {
            return title(for: target, scope: scope, model: model ?? appModel)
        }
        guard pane != .members else { return nil }
        let fallback = (!pane.isAgent ? agentPane : nil) ?? .members
        return title(for: fallback, scope: scope, model: model ?? appModel)
    }

    func forwardPaneTitle(model: AppModel? = nil) -> String? {
        guard let scope = activeLayoutScope ?? current,
              let target = paneHistories[scope]?.peekForward(where: { isValidPaneHistoryEntry($0, in: scope) }) else {
            return nil
        }
        return title(for: target, scope: scope, model: model ?? appModel)
    }

    private func title(for entry: Pane, scope: String, model: AppModel?) -> String {
        switch entry {
        case .members:
            return "Overview"
        case .member(let id):
            let resolved = resolvedSessionID(id)
            if let model {
                return model.peer(for: resolved, in: scope)?.label
                    ?? model.summary(resolved).map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 }
                    ?? "Agent"
            }
            return "Agent"
        case .web(let id):
            return webTabs[id]?.name ?? "Web Page".localized
        case .file(let ref):
            return ref.name
        case .artifact(let relPath, let sid):
            let owner = sid ?? scope
            if let hit = model?.artifacts(for: owner).first(where: { $0.relPath == relPath }) {
                return hit.name
            }
            return (relPath as NSString).lastPathComponent
        case .desktop(let node):
            return machines.first(where: { $0.id == node })?.name ?? node
        }
    }

    func home() {
        keys.memberCycle = nil
        paneTransitionAnimated = false
        let closingDrawer = drawer != .none
        if closingDrawer { dismissKeyboard() }
        page = nil
        activatePaneLayout(for: nil)
        pendingSplit = nil
        current = nil
        if closingDrawer { setDrawer(.none, animated: true) }
    }

    /// iPhone: slides an open drawer closed (and drops the keyboard of a chat inside it).
    func slideClosed() {
        guard drawer != .none else { return }
        dismissKeyboard()
        setDrawer(.none, animated: true)
    }

    private func withoutAnimation(_ body: () -> Void) {
        var quiet = Transaction()
        quiet.disablesAnimations = true
        withTransaction(quiet, body)
    }

    /// iPhone: puts the right drawer back on the Overview when the chat changes. When the change
    /// came from inside that drawer (a worker opened in the main column, the coordinator row), the
    /// drawer is sliding away with the tapped page on it: the reset waits until it is off screen,
    /// unless something else opened a page in it meanwhile.
    func resetPhonePane(afterSlide: Bool = false) {
        let reset = { [weak self] in
            guard let self else { return }
            self.pane = .members
            self.agentPane = .members
            self.artifactSessionID = nil
            self.phoneDrawer.reset()
            self.phoneUnderSnapshots.removeAll()
        }
        guard afterSlide || drawer == .swarm, pane != .members else { return reset() }
        let tapped = pane
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.32) { [weak self] in
            guard let self else { return }
            let stillTapped: Bool = {
                if self.pane == tapped { return true }
                if case .member(let oldID) = tapped,
                   case .member(let currentID) = self.pane {
                    return self.resolvedSessionID(oldID) == currentID
                }
                return false
            }()
            guard stillTapped else { return }
            self.withoutAnimation(reset)
        }
    }

    func toggle() {
        let opening = drawer != .threads
        if opening { dismissKeyboard() }
        setDrawer(opening ? .threads : .none, animated: true)
    }

    func close() {
        slideClosed()
    }
}

#if os(iOS)
/// Lays its content out at the size it had when the window was last active.
///
/// iPadOS resizes a scene in the background to take app-switcher snapshots (other orientation,
/// narrower). With the right pane open the split view gets only the width the pane leaves, which in
/// those sizes is too narrow for its sidebar, so it folded the sidebar and came back folded, and
/// putting it back afterwards flashed. Without the pane it stayed wide enough,
/// which is why only an open pane showed it. The live size comes back a moment after the window is
/// active again, by when the system has restored the real size.
struct FrozenWhileAway<Content: View>: View {
    let live: Bool
    @ViewBuilder var content: Content
    @State private var frozen: CGSize?

    var body: some View {
        GeometryReader { geo in
            let size = frozen ?? geo.size
            content
                .frame(width: size.width, height: size.height)
                .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
                .onChange(of: live, initial: true) { _, isLive in
                    if !isLive {
                        if frozen == nil { frozen = geo.size }
                    } else if frozen != nil {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                            if live { frozen = nil }
                        }
                    }
                }
        }
    }
}
#endif

/// The pages above the chats in the chat list.
enum Page: String, Hashable, CaseIterable, Sendable {
    case memory, environment, channels

    /// A page by name; `wiki` is what Memory has been called since 2026-12-04 and `runtime` what Environment has
    /// been called since 2026-12-15 (the stored names stay).
    static func named(_ raw: String) -> Page? { raw == "wiki" ? .memory : raw == "runtime" ? .environment : Page(rawValue: raw) }

    var title: String {
        switch self {
        case .memory: "Wiki"
        case .environment: "Runtime"
        case .channels: "Channels"
        }
    }
    var symbol: String {
        switch self {
        case .memory: "book.closed"
        case .environment: "gauge.with.dots.needle.67percent"
        case .channels: "number"
        }
    }
}

struct RootView: View {
    var launch: WindowLaunch? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.settingsOpener) private var openWindow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(Prefs.appearance) private var appearance = "system"
    @State private var nav = Nav()
    @State private var dragOffset: CGFloat = 0
    @State private var isDraggingDrawer = false
    @State private var drawerDetentArmed = false
    /// The layout in use (drawer when true); changes only while the window is active (`applySize`).
    @State private var compact: Bool?
    /// When the window last became active: the snapshot resizes can still land just after that.
    @State private var activeSince = Date.distantPast
    /// What the split view last said it shows, even when that write was dropped.
    @State private var splitShows: NavigationSplitViewVisibility?

    /// The window is in front. The Mac takes no background snapshots, and an inactive Mac window can
    /// still be resized, so it always counts.
    private var live: Bool {
#if os(macOS)
        true
#else
        scenePhase == .active
#endif
    }

    /// Lays the window out for a size class: drawer on compact, split view otherwise.
    private func applySize(_ size: UserInterfaceSizeClass?) {
        compact = size == .compact
        nav.appModel = model
        nav.hasDrawer = size == .compact
        nav.split = size != .compact
        if size == .compact {
            nav.setDrawer(.none, animated: false)
            nav.phoneStack = nav.pane == .members ? [] : [nav.pane]
            nav.phoneStackOverChat = nav.pane != .members
            dragOffset = 0
            isDraggingDrawer = false
        } else {
            nav.activatePaneLayout(for: nav.active, model: model)
            // Migrate an open compact full-screen desktop into the split right pane on iPad resize.
            if let node = nav.desktopCover {
                nav.desktopCover = nil
                nav.pane = .desktop(node)
            }
            if nav.pane != .members { nav.setShowPane(true, animated: false) }
        }
    }

    /// The split view writes the sidebar's visibility back when it shows or hides it; writes from a
    /// window in the background come from the snapshot resizes, not from the user, and are dropped.
    private var sidebarColumns: Binding<NavigationSplitViewVisibility> {
        Binding(get: { nav.keys.columns }, set: { value in
            let shown: NavigationSplitViewVisibility = value == .detailOnly ? .detailOnly : .all
            splitShows = shown
#if os(macOS)
            // No iPad snapshot resizes. Accept the first click even as the window activates.
            let settled = true
#else
            let settled = Date().timeIntervalSince(activeSince) > 1
#endif
            Telemetry.log("sidebar", ["shown": shown == .all, "want": nav.keys.columns == .all,
                                      "phase": "\(scenePhase)", "settled": settled, "kept": live && settled])
            guard live, settled else { return }
            nav.keys.columns = shown
        })
    }

    /// The split view hides its sidebar on its own while iPadOS resizes the scene for a snapshot.
    /// Dropping that write keeps the wanted state, but SwiftUI only pushes a changed value to the
    /// split view, so it stayed folded. Once the window has settled, a split view
    /// that disagrees is given its state again, without animation.
    private func reassertSidebar() {
        guard live, compact == false else { return }
        let want = nav.keys.columns
        let hidden = splitShows == .detailOnly || !nav.keys.sidebarVisible
        let disagrees = want == .all ? hidden : splitShows == .all
        guard disagrees else { return }
        Telemetry.log("sidebar", ["reassert": want == .all, "splitShows": splitShows.map { $0 == .all } as Any,
                                  "mounted": nav.keys.sidebarVisible])
        var quiet = Transaction()
        quiet.disablesAnimations = true
        withTransaction(quiet) { nav.keys.columns = want == .all ? .detailOnly : .all }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
            withTransaction(quiet) { nav.keys.columns = want }
            splitShows = want
        }
    }

    private var columns: some View {
        Group {
            if compact ?? (sizeClass == .compact) {
                // iPhone: left Chats stays a push-aside drawer; right Overview replaces 100% of the screen
                // with a clean edge-to-edge horizontal page slide (no partial floating gap or scrim).
                // Read `nav.drawer` unconditionally outside `GeometryReader` and drive slide motion
                // declaratively so SwiftUI never misses drawer dismissal after a chat switch.
                let drawer = nav.drawer
                let drawerAnimation: Animation? = (reduceMotion || isDraggingDrawer || !nav.drawerTransitionAnimated) ? nil : Nav.slide
                let dragResetAnimation: Animation? = (reduceMotion || isDraggingDrawer) ? nil : Nav.slide
                GeometryReader { geo in
                    let fullWidth = geo.size.width + geo.safeAreaInsets.leading + geo.safeAreaInsets.trailing
                    let leftWidth = min(fullWidth * 0.84, 360)
                    let rightWidth = fullWidth
                    let scopeID = nav.active
                    let canOpenLeft = true
                    let canOpenRight = scopeID != nil
                    // Pages that scroll or draw sideways (web views, code/PDF/media files) close
                    // only from the left edge or top bar, matching iPad's `.trailingOverlay`.
                    let rightCloseMaxX: CGFloat? = {
                        guard drawer == .swarm else { return nil }
                        switch nav.pane {
                        case .member, .web, .artifact, .file: return Space.edgeSwipe
                        default: return nil
                        }
                    }()
                    let shift: CGFloat = switch drawer {
                    case .none:
                        max(canOpenRight ? -rightWidth : 0, min(canOpenLeft ? leftWidth : 0, dragOffset))
                    case .threads:
                        max(0, min(leftWidth, leftWidth + dragOffset))
                    case .swarm:
                        max(-rightWidth, min(0, -rightWidth + dragOffset))
                    }
                    let leftProgress = shift > 0 ? min(1, shift / max(1, leftWidth)) : 0
                    let screenCorner = Corner.screen > 0 ? Corner.screen : 44
                    let rightProgress = shift < 0 ? min(1, -shift / max(1, rightWidth)) : 0
                    // The edge and shadow reach full strength in the first third of the slide, so
                    // the card reads as on top while it moves, not only once it rests.
                    let edgeProgress = min(1, max(leftProgress, rightProgress) * 3)

                    ZStack {
                        NavigationStack {
                            ThreadsView(open: { id in
                                guard !nav.isIgnoringDrawerTap else { return }
                                openFromSidebar(id)
                            })
                        }
                        .animation(nil, value: drawer)
                        .animation(nil, value: dragOffset)
                        .frame(width: leftWidth)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .opacity(shift > 0 ? 1 : 0)
                        .animation(drawerAnimation, value: drawer)
                        .animation(dragResetAnimation, value: dragOffset)
                        .allowsHitTesting(drawer == .threads && !isDraggingDrawer)
                        .accessibilityHidden(drawer != .threads)

                        NavigationStack {
                            Detail()
                        }
                        .animation(nil, value: drawer)
                        .animation(nil, value: dragOffset)
                        .overlay {
                            // Catches the tap that closes the drawer. The card is not dimmed: it
                            // sits on top of the drawer, so it stays paper (DESIGN.md "Drawer depth").
                            if leftProgress > 0 || drawer == .threads {
                                Color.clear
                                    .hitArea(.rect)
                                    .allowsHitTesting(drawer == .threads)
                                    .onTapGesture {
                                        guard !nav.isIgnoringDrawerTap else { return }
                                        nav.close()
                                    }
                            }
                        }
                        // The chat slides aside as a card with the screen's own corners, so its
                        // right corners stay concentric with the screen's as it comes to rest.
                        .clipShape(DrawerCard(radius: screenCorner * leftProgress))
                        .overlay {
                            if leftProgress > 0 {
                                DrawerCard(radius: screenCorner * leftProgress)
                                    .strokeBorder(Depth.edge.opacity(edgeProgress), lineWidth: Depth.edgeWidth)
                                    .allowsHitTesting(false)
                            }
                        }
                        .background {
                            if leftProgress > 0 {
                                DrawerCard(radius: screenCorner * leftProgress)
                                    .fill(Color.paper)
                                    .depthShadow(edgeProgress, toward: .leading)
                            }
                        }
                        .offset(x: shift)
                        .animation(drawerAnimation, value: drawer)
                        .animation(dragResetAnimation, value: dragOffset)
                        .allowsHitTesting(drawer == .none && !isDraggingDrawer)
                        .accessibilityHidden(drawer != .none)

                        if let scopeID {
                            NavigationStack {
                                MembersView(scopeID: scopeID, current: nav.active ?? "") { conv in
                                    guard !nav.isIgnoringDrawerTap else { return }
                                    nav.open(conv)
                                }
                                .navigationBarHiddenOnPhone()
                            }
                            .animation(nil, value: drawer)
                            .animation(nil, value: dragOffset)
                            .frame(width: rightWidth)
                            // Its leading edge, over the chat while it slides: the same hairline
                            // and shadow as the chat card, just off screen once it rests.
                            .overlay(alignment: .leading) {
                                if rightProgress > 0 {
                                    Depth.edge.opacity(edgeProgress)
                                        .frame(width: Depth.edgeWidth)
                                        .offset(x: -Depth.edgeWidth)
                                        .allowsHitTesting(false)
                                }
                            }
                            .background {
                                if rightProgress > 0 {
                                    Rectangle().fill(Color.paper).depthShadow(edgeProgress, toward: .leading)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .trailing)
                            .offset(x: rightWidth + shift)
                            .opacity(rightProgress > 0 ? 1 : 0)
                            .animation(drawerAnimation, value: drawer)
                            .animation(dragResetAnimation, value: dragOffset)
                            .allowsHitTesting(drawer == .swarm && !isDraggingDrawer)
                            .accessibilityHidden(drawer != .swarm)
                        }
                    }
                    .background(Color.paper)
                    .drawerPan(
                        DrawerPanGesture(
                            mode: .dual(
                                drawer: drawer,
                                canOpenLeft: canOpenLeft,
                                canOpenRight: canOpenRight,
                                rightCloseMaxX: rightCloseMaxX
                            ),
                            enabled: (drawer != .threads || !nav.keys.reorderingSidebar)
                                && !(drawer == .swarm && nav.phonePopsInDrawer),
                            onBegin: {
                                nav.beginDrawerDrag()
                                isDraggingDrawer = true
                                drawerDetentArmed = false
                                Haptics.prepareGesture()
                                dismissKeyboard()
                            },
                            onChange: { tx in
                                dragOffset = tx
                                let progress: CGFloat
                                switch nav.drawer {
                                case .none:
                                    if tx > 0, canOpenLeft {
                                        progress = DrawerDetentPolicy.directionalProgress(translationX: tx, activeWidth: leftWidth, expectsPositive: true)
                                    } else if tx < 0, canOpenRight {
                                        progress = DrawerDetentPolicy.directionalProgress(translationX: tx, activeWidth: rightWidth, expectsPositive: false)
                                    } else {
                                        progress = 0
                                    }
                                case .threads:
                                    progress = DrawerDetentPolicy.directionalProgress(translationX: tx, activeWidth: leftWidth, expectsPositive: false)
                                case .swarm:
                                    progress = DrawerDetentPolicy.directionalProgress(translationX: tx, activeWidth: rightWidth, expectsPositive: true)
                                }
                                let step = DrawerDetentPolicy.step(progress: progress, wasArmed: drawerDetentArmed)
                                drawerDetentArmed = step.armed
                                if step.fireHaptic { Haptics.threshold() }
                            },
                            onEnd: { tx, vx in
                                nav.endDrawerDrag()
                                isDraggingDrawer = false
                                let wasArmed = drawerDetentArmed
                                drawerDetentArmed = false
                                let activeWidth = (nav.drawer == .swarm || (nav.drawer == .none && tx < 0)) ? rightWidth : leftWidth
                                let passed = abs(tx) > activeWidth * 0.22 || (abs(tx) > 24 && abs(vx) > 420)
                                var next = nav.drawer
                                switch nav.drawer {
                                case .none:
                                    if tx > 0, canOpenLeft, passed, vx >= -100 { next = .threads }
                                    else if tx < 0, canOpenRight, passed, vx <= 100 { next = .swarm }
                                case .threads:
                                    if tx < 0, passed, vx <= 100 { next = .none }
                                case .swarm:
                                    if tx > 0, passed, vx >= -100 { next = .none }
                                }
                                if DrawerDetentPolicy.shouldFireOnCommit(committed: next != nav.drawer, wasArmed: wasArmed) {
                                    Haptics.threshold()
                                }
                                // Browser-tab model: swiping back to main chat preserves the active
                                // right-drawer tab so swiping back returns directly to that tab.
                                dragOffset = 0
                                nav.setDrawer(next, animated: true)
                            },
                            onCancel: {
                                nav.endDrawerDrag()
                                isDraggingDrawer = false
                                drawerDetentArmed = false
                                dragOffset = 0
                            }
                        )
                    )
                }
                .ignoresSafeArea([.container, .keyboard])
                .onChange(of: nav.active == nil) { _, empty in
                    if empty, nav.drawer == .swarm {
                        nav.setDrawer(.none, animated: true)
                    }
                }
            } else {
#if os(macOS)
                NavigationSplitView(columnVisibility: sidebarColumns) {
                    ThreadsView(open: { openFromSidebar($0) }, sidebar: true)
                        .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 360)
                } detail: {
                    NavigationStack {
                        SplitDetail(active: true) {
                            Detail()
                                .background(MacSwipeRegionAnchor(region: .main))
                        }
                        .background(MacSwipeRegionAnchor(region: .detailContainer))
                        .fadeSwap(nav.showPane ? nav.current : nil)
                    }
                }
#else
                // On iPadOS, SplitDetail wraps NavigationSplitView at window root so:
                // 1. NavigationSplitView's outer UINavigationBar (which spans its full width when
                //    the sidebar is hidden) never overlaps SwarmPane or the closed PaneSidebarToggle.
                // 2. SwarmPane and PaneSidebarToggle sit directly under the window status bar (no
                //    86pt detail nav-bar safe area), horizontally level with native top toolbar buttons.
                FrozenWhileAway(live: live) {
                    SplitDetail(active: true) {
                        NavigationSplitView(columnVisibility: sidebarColumns) {
                            ThreadsView(open: { openFromSidebar($0) }, sidebar: true)
                                .background(IOSSwipeRegionAnchor(region: .sidebar, nav: nav, model: model))
                        } detail: {
                            NavigationStack {
                                Detail()
                                    .background(IOSSwipeRegionAnchor(region: .main, nav: nav, model: model))
                            }
                        }
                    }
                    .background(IOSSwipeRegionAnchor(region: .detailContainer, nav: nav, model: model))
                }
                // No keyboard safe area anywhere in the iPad layout; the web view makes room for a real
                // software keyboard itself (`HostContainerView`, the composer rides the keyboard). Two ways it showed up:
                // - The split view is UIKit underneath, so the chat's own `.ignoresSafeArea(.keyboard)`
                //   stops at its column and the layout here shrank the whole split view by an external
                //   keyboard's shortcut bar: the composer jumped up on focus (build 130).
                // - `FrozenWhileAway` measured its size with the shortcut bar still up as the app went
                //   away, and laid everything out that much shorter for its 0.3 s after coming back:
                //   the composer and transcript rose and dropped again (build 133).
                .ignoresSafeArea(.keyboard)
#endif
            }
        }
    }

    private var mountedWindow: some View {
        columns
        .modifier(KeyboardHost())
        .modifier(WindowRoutes(launch: launch, nav: nav))
#if os(iOS)
        .environment(\.settingsOpener, SettingsOpener(sceneID: nav.sceneID))
#endif
        .environment(nav)
        .onAppear {
            nav.appModel = model
            // Screenshots: `-page memory` or `-page environment` opens that page at launch.
            if let raw = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["page"] as? String,
               let page = Page.named(raw) {
                nav.openPage(page)
            } else {
#if os(macOS)
                if launch == nil, UserDefaults.standard.string(forKey: "open") == nil,
                   let restored = MacWindows.consumeLastClosedDestination() {
                    if let page = restored.page {
                        nav.openPage(page)
                    } else if let sid = restored.sessionID {
                        nav.openInMain(sid)
                    }
                }
#endif
            }
            Task { await nav.loadMachines() }
        }
        .onChange(of: nav.active, initial: true) { _, activeID in
            nav.appModel = model
            nav.activatePaneLayout(for: activeID, model: model)
        }
        // iPadOS resizes the scene (other orientation, narrow width) while it takes snapshots in the
        // background; following that tore the split view down and rebuilt it with the sidebar
        // hidden on every return. Only an active window changes its layout.
        .onChange(of: sizeClass, initial: true) { _, size in
            if live || compact == nil { applySize(size) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                nav.rootHost.flushDraft()
                nav.loadedPaneHost?.flushDraft()
                model.drafts.flush()
            }
            nav.setSceneActive(phase == .active)
            guard phase == .active else { return }
            activeSince = Date()
            if compact != (sizeClass == .compact) { applySize(sizeClass) }
#if os(iOS)
            for delay in [0.5, 1.5] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { reassertSidebar() }
            }
#endif
        }
        .task {
            // Launch arguments for screenshots: -open <id> [-push <worker id>] [-web <url>] [-file <file:// link>] [-threads YES] [-drawerDrag <pt>] [-members YES] [-settings YES] [-bugReport YES] [-send <message to the opened chat>]
            // -threads opens the Chats drawer over the opened chat (after -open, which closes it);
            // -drawerDrag holds the chat that many points aside, as a finger mid-swipe would.
            let d = UserDefaults.standard
            if d.bool(forKey: "threads") { nav.setDrawer(.threads, animated: false) }
            if d.bool(forKey: "settings") { model.openSettings(openWindow) }
            if d.bool(forKey: "bugReport") {
                try? await Task.sleep(for: .seconds(6))
                BugReport.begin(model: model, nav: nav)
            }
            if let id = d.string(forKey: "open") {
                try? await Task.sleep(for: .seconds(1))
                if let page = Page.named(id) { nav.openPage(page) } else { nav.openInMain(id) }
                if let text = d.string(forKey: "send") {
                    try? await Task.sleep(for: .seconds(3))
                    guard !Task.isCancelled else { return }
                    await model.send(id, text: text, attachments: [])
                }
                if let w = d.string(forKey: "push") {
                    try? await Task.sleep(for: .seconds(1))
                    nav.openBeside(w)
                }
                if let web = d.string(forKey: "web") {
                    for _ in 0..<10 where nav.active == nil { try? await Task.sleep(for: .milliseconds(300)) }
                    let scope = nav.active
                    nav.openWeb(URL(string: web), in: scope)
                }
                if let node = d.string(forKey: "desktop") {
                    for _ in 0..<10 where nav.active == nil { try? await Task.sleep(for: .milliseconds(300)) }
                    if !nav.machines.contains(where: { $0.id == node }) { nav.machines.append(Machine(id: node, name: node)) }
                    if let scope = nav.active { nav.openDesktop(node, in: scope) }
                }
                if d.bool(forKey: "members"), !nav.split {
                    for _ in 0..<10 where nav.active == nil { try? await Task.sleep(for: .milliseconds(300)) }
                    if nav.active != nil { nav.setDrawer(.swarm, animated: false) }
                }
                if let link = d.string(forKey: "file"), let url = URL(string: link) {
                    for _ in 0..<10 where nav.active == nil { try? await Task.sleep(for: .milliseconds(300)) }
                    let lines = (url.fragment ?? "").split(separator: "-").compactMap { Int($0.drop(while: { $0 == "L" })) }
                    nav.openFile(FileRef(path: url.path, lineStart: lines.first, lineEnd: lines.dropFirst().first), in: nav.active)
                }
                if let art = d.string(forKey: "artifact"), !art.isEmpty {
                    for _ in 0..<15 where model.artifacts(for: id).isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
                    nav.openArtifact(art, in: id)
                }
            }
            if d.bool(forKey: "threads"), d.string(forKey: "open") != nil {
                // After the composer's own focus on a cold launch (about 16 s in the simulator).
                try? await Task.sleep(for: .seconds(18))
                dismissKeyboard()
                nav.setDrawer(.threads, animated: false)
            }
            if d.object(forKey: "drawerDrag") != nil {
                // After the composer's own focus on a cold launch (about 16 s in the simulator).
                try? await Task.sleep(for: .seconds(18))
                dismissKeyboard()
                dragOffset = CGFloat(d.double(forKey: "drawerDrag"))
            }
            // Self-check for chat switches: -cycle <id>,<id>,… opens each in turn through the drawer,
            // the way a tap in the chat list does, so a screen recording shows every frame of a switch.
            if let ids = d.string(forKey: "cycle")?.split(separator: ",").map(String.init), !ids.isEmpty {
                try? await Task.sleep(for: .seconds(4))
                for i in 0..<40 {
                    let id = ids[i % ids.count]
                    // `focus` taps the open chat's composer (keyboard up), `blur` puts the keyboard away.
                    if id == "focus" || id == "blur" {
                        if MotionProbe.enabled {
                            MotionProbe.log("cycle \(id)")
                            MotionProbe.shared.capture("\(i)-\(id)")
                        }
                        if id == "focus" {
                            nav.keys.send(.focus)
                        } else {
                            PlatformApp.resignFirstResponder()
                        }
                        try? await Task.sleep(for: .milliseconds(2000))
                        continue
                    }
                    // `pane:overview` and `pane:<peer id>` change the right pane's
                    // page (iPad, Mac); `memory` and `environment` open those pages.
                    if id.hasPrefix("pane:") {
                        let page = String(id.dropFirst(5))
                        if MotionProbe.enabled {
                            MotionProbe.log("cycle \(id)")
                            MotionProbe.shared.capture("\(i)-\(page)")
                        }
                        switch page {
                        case "overview": nav.pane = .members
                        default: nav.openBeside(page)
                        }
                        try? await Task.sleep(for: .milliseconds(2100))
                        continue
                    }
                    if !nav.split { nav.toggle() }
                    try? await Task.sleep(for: .milliseconds(900))
                    NSLog("SWARMCYCLE open %@", id)
                    if MotionProbe.enabled {
                        MotionProbe.log("cycle open \(id)")
                        MotionProbe.shared.capture("\(i)-\(id)")
                    }
                    if let page = Page.named(id) { nav.openPage(page) }
                    else { nav.openInMain(id) }
                    // A busy main thread (as on the user's Mac) holds back WebKit's viewport update.
                    let stall = d.double(forKey: "motionStall")
                    if stall > 0 {
                        DispatchQueue.main.async {
                            DispatchQueue.main.async {
                                let end = Date().addingTimeInterval(stall / 1000)
                                while Date() < end {}
                            }
                        }
                    }
                    try? await Task.sleep(for: .milliseconds(2100))
                }
            }
        }
    }

    var body: some View {
        let _ = Perf.count("body.RootView")
        mountedWindow
#if os(iOS)
        .sheet(isPresented: Binding(
            get: { model.settingsPresented(in: nav) },
            set: { if !$0 && model.settingsPresented(in: nav) { model.showSettings = false } }
        )) { SettingsView().environment(model) }
#endif
        .onChange(of: model.connected, initial: true) { _, isConnected in
            if isConnected { model.refreshOnboardingStatusIfNeeded() }
        }
        .onChange(of: model.pendingOnboardingSession, initial: true) { _, sid in
            if let sid, !sid.isEmpty {
                model.pendingOnboardingSession = nil
                nav.open(sid)
            }
        }
        .onChange(of: model.pendingOnboardingAgent, initial: true) { _, pending in
            if let pending, let sid = model.sessionID(forAgentName: pending) {
                model.pendingOnboardingAgent = nil
                nav.open(sid)
            }
        }
        .onChange(of: model.boardIDs, initial: true) { _, _ in
            if let pending = model.pendingOnboardingAgent,
               let sid = model.sessionID(forAgentName: pending) {
                model.pendingOnboardingAgent = nil
                nav.open(sid)
            }
        }
        .modifier(BugReportSheetHost())
        .onReceive(NotificationCenter.default.publisher(for: .deviceShaken)) { _ in
            BugReport.begin(model: model, nav: nav)
        }
        .phoneFullScreenCover(isPresented: Binding(get: { nav.hasPhoneCover },
                                              set: { if !$0 { nav.dismissPhoneCover(in: nav.active) } })) {
            PhoneCoverHost(scopeID: nav.active).environment(nav).environment(model)
        }
        .onChange(of: model.loadedOnce ? NotificationManager.shared.pendingRoute : nil, initial: true) { _, route in
            if let route, NotificationManager.shared.pendingRoute?.id == route.id {
#if os(macOS)
                if let front = MacWindows.chatWindows.first, let owner = MacWindows.nav(for: front), owner !== nav { return }
#else
                if let front = NotificationManager.shared.activeSceneID, front != nav.sceneID { return }
#endif
                handleNotificationRoute(route)
            }
        }
        .onChange(of: nav.focusedSessionID ?? nav.active, initial: true) { _, focused in
            syncWindowPresenceState(focused: focused)
        }
        .onChange(of: nav.windowVisibleSessionIDs, initial: true) { _, visible in
            syncWindowPresenceState(focused: nav.focusedSessionID ?? nav.active)
            if NotificationManager.shared.isWindowActive(nav.presenceWindowID) {
                for id in visible where model.hasUnread(id) {
                    model.markReadOnDisplay(id)
                }
            }
        }
#if os(macOS)
        .macWindow { window in
            MacWindows.bind(window: window, nav: nav, model: model)
            let wid = MacWindows.windowID(for: window)
            if nav.macWindowID != wid {
                let previous = nav.macWindowID
                nav.macWindowID = wid
                if let previous { NotificationManager.shared.removeWindow(previous) }
            }
            syncWindowPresenceState(focused: nav.focusedSessionID ?? nav.active)
            if NotificationManager.shared.isWindowActive(wid) {
                for id in nav.windowVisibleSessionIDs {
                    model.markReadOnDisplay(id)
                }
            }
        }
        .onDisappear {
            if let wid = nav.macWindowID {
                NotificationManager.shared.removeWindow(wid)
            }
        }
#else
        .onDisappear {
            if model.settingsPresented(in: nav) { model.showSettings = false }
            NotificationManager.shared.removeWindow(nav.sceneID)
        }
#endif
        .onChange(of: model.connected) { _, connected in Trace.log("connected", ["connected": connected]) }
        .onChange(of: nav.focusedSessionID) { _, focused in Trace.log("focus_chat", ["session": focused ?? ""]) }
        .onChange(of: "\(nav.pane)") { _, pane in Trace.log("pane", ["pane": pane]) }
        .onChange(of: nav.current) { _, current in
            let focused = nav.focusedSessionID ?? nav.active ?? current
            NotificationManager.shared.recordInteraction(
                activeSession: focused,
                visibleSessions: nav.windowVisibleSessionIDs,
                windowID: nav.presenceWindowID
            )
            if let current, NotificationManager.shared.isWindowActive(nav.presenceWindowID) {
                model.markReadOnDisplay(current)
            }
        }
        .onChange(of: nav.pane) { _, _ in
            NotificationManager.shared.recordInteraction(
                activeSession: nav.focusedSessionID ?? nav.active,
                visibleSessions: nav.windowVisibleSessionIDs,
                windowID: nav.presenceWindowID
            )
        }
        .onChange(of: NotificationManager.shared.isAppActive) { _, active in
            guard active else { return }
            if NotificationManager.shared.isWindowActive(nav.presenceWindowID) {
                for id in nav.windowVisibleSessionIDs {
                    model.markReadOnDisplay(id)
                }
            }
            model.syncBadge(force: true)
            NotificationManager.shared.reconcileDelivered(sessions: model.sessions)
        }
        .preferredColorScheme(Prefs.colorScheme(appearance))
    }

    private func syncWindowPresenceState(focused: String?) {
#if os(macOS)
        guard let wid = nav.macWindowID else { return }
        NotificationManager.shared.updateWindowState(
            windowID: wid,
            focusedSession: focused.flatMap { nav.windowVisibleSessionIDs.contains($0) ? $0 : nil },
            visibleSessions: nav.windowVisibleSessionIDs
        )
#else
        NotificationManager.shared.updateWindowState(
            windowID: nav.sceneID,
            focusedSession: focused,
            visibleSessions: nav.windowVisibleSessionIDs
        )
#endif
    }

    private func openFromSidebar(_ id: String) {
        nav.open(id)
        let focused = nav.resolvedSessionID(id)
        NotificationManager.shared.recordInteraction(
            activeSession: focused,
            visibleSessions: nav.windowVisibleSessionIDs,
            windowID: nav.presenceWindowID
        )
        if NotificationManager.shared.isWindowActive(nav.presenceWindowID) {
            model.markReadOnDisplay(focused)
        }
    }

    private func handleNotificationRoute(_ route: NotificationRoute) {
        NotificationManager.shared.consumePendingRoute(route.id)
        if nav.hasPhoneCover {
            nav.dismissPhoneCover(in: nav.active)
        }
        if model.settingsPresented(in: nav) { model.showSettings = false }
        let targetID = nav.resolvedSessionID(route.sessionID)
        nav.open(targetID)
        model.consumePendingNotificationDrafts()
        model.markRead(targetID, force: true)
        Task {
            await model.load(targetID, force: true)
        }
    }
}

/// The root of the detail stack: the picked conversation, or connection status.
private struct Detail: View {
    @Environment(Nav.self) private var nav
    @Environment(AppModel.self) private var model

    var body: some View {
        let _ = Perf.count("body.Detail")
        ZStack {
            if let page = nav.page {
                switch page {
                case .memory: MemoryView()
                case .environment: EnvironmentView()
                case .channels: ChannelsView()
                }
            } else if let current = nav.current {
                ChatView(sessionID: current, sharedHost: nav.rootHost)
                    // Follow first send and later recycles.
                    .onChange(of: model.createdNew[current]) { _, real in
                        if let real, nav.current == current {
                            let target = SwarmRouting.resolvedSession(real, replacements: model.createdNew)
                            nav.followRecycledCurrent(from: current, to: target)
                        }
                    }
            } else {
                ContentUnavailableView {
                    Label(model.connected ? "Waiting for Everything" : "Not connected", systemImage: "network")
                } description: {
                    Text(model.lastError ?? "Connect a Hub to start.".localized)
                } actions: {
                    if !model.connected {
                        Button("Set Up Agentix") {
                            model.onboardingOpenedManually = true
                            model.showOnboarding = true
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    Button("Show Sidebar") {
                        if nav.split { nav.keys.columns = .all }
                        else if !nav.showThreads { nav.toggle() }
                    }
                }
            }
        }
#if os(iOS)
        .splitCover(nav.pendingSplit, spinnerSize: .large)
#endif
        .fadeSwap(nav.page)
        .onChange(of: model.homeSessionID, initial: true) { previous, _ in
            nav.restoreDefaultHome(model, replacing: previous)
        }
        .onChange(of: nav.needsDefaultHome) { _, needed in
            if needed { nav.restoreDefaultHome(model) }
        }
        .onChange(of: nav.recycledPaneReplacements(in: model.createdNew), initial: true) { _, updates in
            if !updates.isEmpty {
                nav.applyRecycledMembers(updates)
            }
        }
        .onChange(of: model.boardIDs, initial: true) { _, _ in
            nav.reconcilePaneTabs(using: model)
        }
        .onChange(of: model.boardRetired, initial: true) { _, _ in
            nav.reconcilePaneTabs(using: model)
        }
        .onChange(of: model.boardLabels, initial: true) { _, _ in
            nav.reconcilePaneTabs(using: model)
        }
    }
}

/// The chat as the card it becomes while the Chats drawer is open. At rest it clips nothing: the
/// stack's own box is sometimes the safe area while the chat inside covers the whole screen, and a
/// clip to that box cut the transcript off under the status bar and the composer off above the home
/// indicator (the user, build 298).
private struct DrawerCard: InsettableShape {
    var radius: CGFloat
    var animatableData: CGFloat {
        get { radius }
        set { radius = newValue }
    }

    var inset: CGFloat = 0

    func path(in rect: CGRect) -> Path {
        guard radius > 0 else { return Path(rect.insetBy(dx: -10_000, dy: -10_000)) }
        return Path(roundedRect: rect.insetBy(dx: inset, dy: inset), cornerRadius: max(0, radius - inset), style: .continuous)
    }

    func inset(by amount: CGFloat) -> DrawerCard {
        DrawerCard(radius: radius, inset: inset + amount)
    }
}
