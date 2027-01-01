#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI

/// The app's windows on the Mac: chat windows keep their own frame, never merge into tabs, and
/// the `-macWindow` launch argument sizes them for screenshots.
@MainActor
enum MacWindows {
    static let mainWindowID = "main"
    private static let frameName = "AgentixChatWindow"
    private static var tracked = NSHashTable<NSWindow>.weakObjects()
    private static var hasAdoptedAnyChatWindow = false
    private static var windowNavs = NSMapTable<NSWindow, Nav>.weakToWeakObjects()
    private static var swipeControllers: [ObjectIdentifier: MacSwipeNavigationController] = [:]
    private final class WeakViewBox { weak var view: NSView?; init(_ view: NSView) { self.view = view } }
    private static var pendingSwipeAnchors: [ObjectIdentifier: [MacSwipeRegionAnchor.Region: WeakViewBox]] = [:]
    private static var closeGuards: [ObjectIdentifier: @MainActor () async -> Bool] = [:]
    private static var closingWindows = Set<ObjectIdentifier>()
    private static var observersInstalled = false
    private static let lifecycleObserver = WindowLifecycleObserver()
    private static var sizedForScreenshots = false
    static var reopenMainWindow: (@MainActor () -> Void)?

    struct SavedDestination: Equatable {
        var sessionID: String?
        var page: Page?
    }

    private static var lastClosedDestination: SavedDestination?

    /// Chat windows that are open now, frontmost first.
    static var chatWindows: [NSWindow] {
        NSApp.orderedWindows.filter { tracked.contains($0) }
    }

    /// Stable process-local identifier for a window used to track per-window session focus.
    static func windowID(for window: NSWindow) -> String {
        String(UInt(bitPattern: ObjectIdentifier(window)))
    }

    /// Visible, non-miniaturized chat window IDs ordered front-to-back (key window first, then main,
    /// then remaining visible chat windows). Excludes `closing` during `willCloseNotification`.
    /// Presence requires exposed content. Reopen and last-close handling still
    /// count ordered windows behind another window or on a different Space.
    static func visibleChatWindowIDs(excluding closing: NSWindow? = nil, requireExposure: Bool = false) -> [String] {
        var ordered: [NSWindow] = []
        var seen: Set<String> = []
        func appendIfVisible(_ w: NSWindow?) {
            guard let w, w !== closing, w.isVisible, !w.isMiniaturized else { return }
            if requireExposure, !w.occlusionState.contains(.visible) || w.alphaValue == 0 { return }
            let id = windowID(for: w)
            if seen.insert(id).inserted { ordered.append(w) }
        }
        if hasAdoptedAnyChatWindow {
            let trackedSet = Set(chatWindows.map { ObjectIdentifier($0) })
            if let key = NSApp?.keyWindow, trackedSet.contains(ObjectIdentifier(key)) { appendIfVisible(key) }
            if let main = NSApp?.mainWindow, trackedSet.contains(ObjectIdentifier(main)) { appendIfVisible(main) }
            for w in chatWindows { appendIfVisible(w) }
        } else {
            // Before the first chat window is adopted during launch, fall back to AppKit's live windows.
            appendIfVisible(NSApp?.keyWindow)
            appendIfVisible(NSApp?.mainWindow)
        }
        return ordered.map { windowID(for: $0) }
    }

    /// True while at least one chat window is on screen (not closed or miniaturized).
    static func hasVisibleChatWindow(excluding closing: NSWindow? = nil) -> Bool {
        !visibleChatWindowIDs(excluding: closing).isEmpty
    }

    /// Binds a chat window to its owning `Nav` so `⌘W`, draft flushing, and trackpad navigation
    /// always inspect the exact window rather than a stale or background window's focused value.
    static func bind(window: NSWindow, nav: Nav, model: AppModel? = nil) {
        adopt(window)
        windowNavs.setObject(nav, forKey: window)
        let key = ObjectIdentifier(window)
        let controller: MacSwipeNavigationController
        if let existing = swipeControllers[key] {
            existing.update(nav: nav, model: model)
            controller = existing
        } else {
            let created = MacSwipeNavigationController(window: window, nav: nav, model: model)
            swipeControllers[key] = created
            controller = created
        }
        if let pending = pendingSwipeAnchors.removeValue(forKey: key) {
            for (region, box) in pending {
                if let view = box.view {
                    controller.registerAnchor(view, region: region)
                }
            }
        }
    }

    static func registerSwipeAnchor(_ view: NSView, region: MacSwipeRegionAnchor.Region, for window: NSWindow) {
        let key = ObjectIdentifier(window)
        if let controller = swipeControllers[key] {
            controller.registerAnchor(view, region: region)
        } else {
            var map = pendingSwipeAnchors[key] ?? [:]
            map[region] = WeakViewBox(view)
            pendingSwipeAnchors[key] = map
        }
    }

    static func swipeController(for window: NSWindow) -> MacSwipeNavigationController? {
        swipeControllers[ObjectIdentifier(window)]
    }

    static func nav(for window: NSWindow) -> Nav? {
        windowNavs.object(forKey: window)
    }

    /// Registers an async pre-close guard (e.g. flushing Wiki auto-saves) for `window`.
    static func setCloseGuard(for window: NSWindow, guard check: @escaping @MainActor () async -> Bool) {
        closeGuards[ObjectIdentifier(window)] = check
    }

    static func clearCloseGuard(for window: NSWindow) {
        closeGuards.removeValue(forKey: ObjectIdentifier(window))
    }

    /// Consumes the destination of the last closed chat window when reopening after a `⌘W` close.
    static func consumeLastClosedDestination() -> SavedDestination? {
        defer { lastClosedDestination = nil }
        return lastClosedDestination
    }

    /// Brings the frontmost chat window forward (deminiaturizing it if needed), or opens a new
    /// one when every chat window has been closed.
    static func bringChatWindowToFront() {
        if let window = chatWindows.first {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            NotificationManager.shared.syncMacActivityState()
        } else {
            reopenMainWindow?()
        }
    }

    /// The frontmost active window that `⌘W` / `⇧⌘W` should act on. Never reaches into an
    /// indeterminate background window when neither key nor main window is visible.
    static var activeCloseTarget: NSWindow? {
        if let key = NSApp.keyWindow, key.isVisible { return key }
        if let main = NSApp.mainWindow, main.isVisible { return main }
        return nil
    }

    /// Outermost modal sheet or visible key-capable popover child attached to `window` (or
    /// `window` itself when it is a sheet or popover).
    static func frontmostModal(for window: NSWindow) -> NSWindow? {
        var sheet: NSWindow? = window.sheetParent != nil ? window : window.attachedSheet
        while let deeper = sheet?.attachedSheet { sheet = deeper }
        if let sheet { return sheet }
        if let childPopover = window.childWindows?.last(where: {
            $0.isVisible && !$0.styleMask.contains(.closable) && $0.canBecomeKey
        }) {
            return childPopover
        }
        if window.parent != nil, !window.styleMask.contains(.closable) {
            return window
        }
        return nil
    }

    /// Dismisses a modal sheet or popover and returns true only once the modal actually disappears.
    @discardableResult
    static func dismissModal(_ modal: NSWindow) -> Bool {
        if let esc = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: modal.windowNumber,
            context: nil,
            characters: "\u{1B}",
            charactersIgnoringModifiers: "\u{1B}",
            isARepeat: false,
            keyCode: 53
        ), modal.performKeyEquivalent(with: esc), !modal.isVisible {
            return true
        }
        if modal.isVisible, modal.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: nil), !modal.isVisible {
            return true
        }
        if modal.isVisible, let parent = modal.sheetParent {
            parent.endSheet(modal)
            if !modal.isVisible { return true }
        }
        if modal.isVisible, modal.parent != nil, !modal.styleMask.contains(.closable) {
            modal.close()
        }
        return !modal.isVisible
    }

    /// Synchronously flushes any debounced composer drafts in `window` before it closes.
    static func flushDrafts(in window: NSWindow) {
        guard let chatNav = nav(for: window) else { return }
        chatNav.rootHost.flushDraft()
        chatNav.loadedPaneHost?.flushDraft()
        chatNav.appModel?.drafts.flush()
    }

    /// Flushes chat drafts and awaits any registered pre-close guard (such as Wiki auto-saves)
    /// before closing `window`. Keeps the window open if unsaved/conflicting edits cannot be saved
    /// or if the user navigated to another page/chat while the guard was awaiting.
    static func closeWindowSafely(_ window: NSWindow) {
        guard window.styleMask.contains(.closable) else { return }
        let key = ObjectIdentifier(window)
        guard !closingWindows.contains(key) else { return }
        flushDrafts(in: window)
        guard let guardCheck = closeGuards[key] else {
            window.performClose(nil)
            return
        }
        let initialNav = nav(for: window)
        let initialPage = initialNav?.page
        let initialSession = initialNav?.current
        closingWindows.insert(key)
        Task { @MainActor [weak window] in
            defer { closingWindows.remove(key) }
            let canClose = await guardCheck()
            guard canClose, let window, window.isVisible else { return }
            if let currentNav = nav(for: window),
               currentNav.page != initialPage || currentNav.current != initialSession {
                return
            }
            flushDrafts(in: window)
            window.performClose(nil)
        }
    }

    /// Runs macOS `File > Close` (`⌘W`): dismisses an active popover/sheet or Command Center first,
    /// closes an open right-pane subpage next, and otherwise closes the active window (Settings,
    /// system panel, or chat).
    static func performClose(model: AppModel, openSettings: SettingsOpener?) {
        guard let target = activeCloseTarget else { return }
        if ModelPickerPresenter.hasShownPopover(in: target) {
            _ = ModelPickerPresenter.dismissIfShown(in: target)
            return
        }
        let modal = frontmostModal(for: target)
        // Exact per-window Nav lookup: Settings, system panels, or another window never borrow a
        // background chat window's Nav.
        let chatNav = nav(for: target)
        let hasPalette = chatNav?.keys.palette != nil
        let hasSubpage: Bool = {
            guard let chatNav else { return false }
            let ctx = CommandContext(nav: chatNav, model: model, openWindow: openSettings, target: chatNav.focusedSessionID)
            return Cmd.closeTab.needs(ctx)
        }()
        guard let action = SwarmRouting.closeAction(
            hasModal: modal != nil,
            hasPalette: hasPalette,
            hasSubpage: hasSubpage,
            hasClosableWindow: target.styleMask.contains(.closable)
        ) else { return }

        switch action {
        case .dismissModal:
            if let modal { _ = dismissModal(modal) }
        case .dismissPalette:
            chatNav?.keys.palette = nil
            chatNav?.keys.paletteStep = nil
        case .closeSubpage:
            if let chatNav {
                let ctx = CommandContext(nav: chatNav, model: model, openWindow: openSettings, target: chatNav.focusedSessionID)
                _ = Cmd.closeTab.run(ctx)
            }
        case .closeWindow:
            closeWindowSafely(target)
        }
    }

    /// Runs macOS `File > Close Window` (`⇧⌘W`): closes the active window directly, skipping
    /// right-pane subpages while still flushing drafts, respecting Wiki save guards, and refusing
    /// to close a window underneath an attached sheet.
    static func performCloseWindow() {
        guard let target = activeCloseTarget else { return }
        let hasSheet = target.sheetParent != nil || target.attachedSheet != nil
        guard !hasSheet, target.styleMask.contains(.closable) else { return }
        if ModelPickerPresenter.hasShownPopover(in: target) {
            _ = ModelPickerPresenter.dismissIfShown(in: target)
        }
        closeWindowSafely(target)
    }

    /// Before the first window shows.
    static func configureApp() {
        // Windows stay windows: no automatic tab bar merging chat and Settings.
        NSWindow.allowsAutomaticWindowTabbing = false
        // "Show scroll bars: Automatically" turns every scroller into an always-visible legacy one
        // as soon as macOS sees any pointing device besides the trackpad (a Bluetooth keyboard
        // with a mouse interface is enough). Agentix keeps overlay scrollers that only show while
        // scrolling; an explicit system choice ("Always") still wins over this registered default.
        UserDefaults.standard.register(defaults: ["AppleShowScrollBars": "WhenScrolling"])
        installLifecycleObservers()
    }

    static func suspendRecordingWindows() {
        for window in chatWindows {
            guard let nav = nav(for: window), nav.isVoiceRecording else { continue }
            nav.suspendAllComposerVoice()
            nav.keys.feedback.show("Dictation interrupted")
        }
    }

    private static func installLifecycleObservers() {
        guard !observersInstalled else { return }
        observersInstalled = true
        _ = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.willSleepNotification,
                                                             object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { suspendRecordingWindows() }
        }
        _ = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification,
                                                   object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                for window in chatWindows { flushDrafts(in: window) }
            }
        }
        NotificationCenter.default.addObserver(
            lifecycleObserver,
            selector: #selector(WindowLifecycleObserver.handleWillClose(_:)),
            name: NSWindow.willCloseNotification,
            object: nil
        )
    }

    fileprivate static func handleWillClose(_ window: NSWindow) {
        guard tracked.contains(window) else { return }
        flushDrafts(in: window)
        if let chatNav = nav(for: window), !hasVisibleChatWindow(excluding: window) {
            lastClosedDestination = SavedDestination(sessionID: chatNav.current, page: chatNav.page)
        }
        clearCloseGuard(for: window)
        let key = ObjectIdentifier(window)
        pendingSwipeAnchors.removeValue(forKey: key)
        swipeControllers.removeValue(forKey: key)?.tearDown()
        windowNavs.removeObject(forKey: window)
    }

    /// A chat window appeared. The first one takes the saved frame and saves it from then on (AppKit
    /// keeps it on a connected screen); later ones open at their default place.
    static func adopt(_ window: NSWindow) {
        guard !tracked.contains(window) else { return }
        hasAdoptedAnyChatWindow = true
        tracked.add(window)
        window.tabbingMode = .disallowed
        if let previous = chatWindows.first(where: { $0 !== window && $0.isVisible }) {
            _ = window.cascadeTopLeft(from: NSPoint(x: previous.frame.minX + 22, y: previous.frame.maxY - 22))
        } else if UserDefaults.standard.string(forKey: "macWindow") == nil, window.setFrameAutosaveName(frameName) {
            window.setFrameUsingName(frameName)
        }
        applyWindowSizeArgument(window)
        NotificationManager.shared.syncMacActivityState()
    }

    /// Self-check screenshots: `-macWindow 1440x900` sizes the chat window once at launch, since a
    /// dev build otherwise restores a small saved frame and nothing unattended may resize it.
    /// `-macWindow 1700x940,1100x800` resizes again three seconds later, to check a layout
    /// survives the window shrinking under it.
    private static func applyWindowSizeArgument(_ window: NSWindow) {
        guard !sizedForScreenshots, let arg = UserDefaults.standard.string(forKey: "macWindow") else { return }
        let sizes = arg.split(separator: ",").map { $0.split(separator: "x").compactMap { Double($0) } }
        guard !sizes.isEmpty, sizes.allSatisfy({ $0.count == 2 }) else { return }
        sizedForScreenshots = true
        for (i, size) in sizes.enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5 + 3 * Double(i)) { [weak window] in
                guard let window else { return }
                let origin = window.screen?.visibleFrame.origin ?? .zero
                window.setFrame(NSRect(x: origin.x + 40, y: origin.y + 40, width: size[0], height: size[1]), display: true)
            }
        }
    }
}

/// Reports the window a SwiftUI view is in once it has one (and again if it moves to another).
@MainActor
private final class WindowLifecycleObserver: NSObject {
    @objc func handleWillClose(_ note: Notification) {
        guard let window = note.object as? NSWindow else { return }
        MacWindows.handleWillClose(window)
    }
}

struct WindowReader: NSViewRepresentable {
    let onWindow: @MainActor (NSWindow) -> Void

    func makeNSView(context: Context) -> ReaderView {
        let view = ReaderView()
        view.onWindow = onWindow
        return view
    }

    func updateNSView(_ view: ReaderView, context: Context) {
        view.onWindow = onWindow
    }

    final class ReaderView: NSView {
        var onWindow: (@MainActor (NSWindow) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window { onWindow?(window) }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

extension View {
    /// Marks the window this view is in as a chat window (`MacWindows.adopt`).
    func macChatWindow() -> some View {
        background(WindowReader { MacWindows.adopt($0) }.frame(width: 0, height: 0))
            .overlay {
                GeometryReader { geometry in
                    // Stay below AppKit's toolbar items and above the first row of content.
                    TitlebarBackground()
                        .frame(height: geometry.safeAreaInsets.top)
                        .offset(y: -geometry.safeAreaInsets.top)
                }
            }
    }

    /// Runs `body` with the window this view is in, once it is in one.
    func macWindow(_ body: @escaping @MainActor (NSWindow) -> Void) -> some View {
        background(WindowReader(onWindow: body).frame(width: 0, height: 0))
    }
}
#endif
