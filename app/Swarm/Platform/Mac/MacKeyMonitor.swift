#if os(macOS)
import AgentixCore
import AppKit
import WebKit

/// A local key-down monitor (`NSEvent.addLocalMonitorForEvents`) that a feature starts while it
/// needs keys before the focused view sees them, and stops after.
@MainActor
final class MacKeyMonitor {
    weak var window: NSWindow?
    private nonisolated(unsafe) var token: Any?

    deinit {
        if let token { NSEvent.removeMonitor(token) }
    }

    var isRunning: Bool { token != nil }

    /// `handler` returns true when it consumed the key, which then reaches nothing else.
    func start(_ handler: @escaping @MainActor (NSEvent) -> Bool) {
        stop()
        token = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let consumed = MainActor.assumeIsolated {
                // Local monitors see every app window, including Settings and attached sheets.
                guard let window = self?.window, event.window === window, window.attachedSheet == nil,
                      (window.firstResponder as? NSTextView)?.hasMarkedText() != true else { return false }
                return handler(event)
            }
            return consumed ? nil : event
        }
    }

    func stop() {
        if let token { NSEvent.removeMonitor(token) }
        token = nil
    }

    /// Watches unmodified, non-repeat Return / numpad Enter keyDown events for this window so a
    /// composer with sendable content can submit even when focus is outside the text field.
    func startUnfocusedEnter(_ onReturn: @escaping @MainActor (NSWindow) -> Bool) {
        start { [weak self] event in
            guard event.isReturn, !event.hasEditingModifiers, !event.isARepeat,
                  let window = self?.window else { return false }
            return onReturn(window)
        }
    }

    /// Classifies `window.firstResponder` so unfocused Return-to-send never steals Enter from text
    /// fields, IME composition, editing controls, WebViews (which check DOM `pageOwnsKey()` or own
    /// website forms), or a focused Remote Desktop surface.
    static func classifyUnfocusedEnterResponder(
        in window: NSWindow,
        paneIsDesktop: Bool,
        rootWebView: NSView?,
        rootComposer: NSView?
    ) -> UnfocusedEnterResponder {
        guard let responder = window.firstResponder else { return .passive }
        if responder === window { return .passive }
        if (responder as? any NSTextInputClient)?.hasMarkedText() == true {
            return .textOrControl
        }
        if isInteractiveTextOrControl(responder) {
            return .textOrControl
        }
        if let view = responder as? NSView {
            var cursor: NSView? = view
            while let current = cursor {
                if current is WKWebView { return .webView }
                if isInteractiveTextOrControl(current) {
                    return .textOrControl
                }
                cursor = current.superview
            }
            if paneIsDesktop {
                let inMainChat = (rootWebView.map { view.isDescendant(of: $0) } ?? false)
                    || (rootComposer.map { view.isDescendant(of: $0) } ?? false)
                if !inMainChat {
                    return .remoteDesktop
                }
            }
        }
        return .passive
    }

    /// Classifies `window.firstResponder` for hold-Spacebar dictation so Space never interferes
    /// with normal typing, IME composition, controls, external web pages, DOM inputs, or Remote
    /// Desktop, while allowing hold-to-dictate on passive surfaces and empty Reply / Composer fields.
    static func classifySpaceHoldResponder(
        in window: NSWindow,
        paneIsDesktop: Bool,
        rootWebView: SwarmWebView?,
        paneWebView: SwarmWebView?,
        artifactWebView: SwarmWebView?,
        rootComposer: ComposerView?,
        paneComposer: ComposerView?
    ) -> SpaceHoldResponder {
        guard let responder = window.firstResponder else { return .passive }
        if responder === window { return .passive }
        if (responder as? any NSTextInputClient)?.hasMarkedText() == true {
            return .blocked
        }
        if let replyTV = responder as? InlineReplyNSTextView {
            return (replyTV.allowUserEdits && replyTV.string.isEmpty) ? .emptyInlineReply : .blocked
        }
        if rootComposer?.isEmptyFocusedTextView(responder) == true
            || paneComposer?.isEmptyFocusedTextView(responder) == true {
            return .emptyComposer
        }
        if isSpaceHoldInteractiveControl(responder) {
            return .blocked
        }
        if let view = responder as? NSView {
            var cursor: NSView? = view
            while let current = cursor {
                if let swarmWeb = current as? SwarmWebView {
                    let isKnownChatWeb = (swarmWeb === rootWebView)
                        || (swarmWeb === paneWebView)
                        || (swarmWeb === artifactWebView)
                    if isKnownChatWeb {
                        return swarmWeb.domOwnsKey ? .blocked : .passiveSwarmWebView
                    }
                    return .blocked
                }
                if current is WKWebView { return .blocked }
                if isSpaceHoldInteractiveControl(current) { return .blocked }
                cursor = current.superview
            }
            if paneIsDesktop {
                let inMainChat = (rootWebView.map { view.isDescendant(of: $0) } ?? false)
                    || (rootComposer.map { view.isDescendant(of: $0) } ?? false)
                if !inMainChat {
                    return .blocked
                }
            }
        }
        return .passive
    }

    private static func isSpaceHoldInteractiveControl(_ responder: NSResponder) -> Bool {
        if responder is NSText { return true }
        if let tf = responder as? NSTextField, tf.isEditable { return true }
        // Selectionless sidebar NSOutlineView (SwiftUIOutlineListView) holds sticky focus after
        // clicking the sidebar; only treat tables/outlines/collections as interactive when
        // editing a cell or holding an active row/item selection.
        if let table = responder as? NSTableView {
            return table.editedRow >= 0 || table.numberOfSelectedRows > 0
        }
        if let collection = responder as? NSCollectionView {
            return !collection.selectionIndexPaths.isEmpty
        }
        if responder is NSSearchField
            || responder is NSComboBox
            || responder is NSDatePicker
            || responder is NSButton
            || responder is NSPopUpButton
            || responder is NSSegmentedControl
            || responder is NSSwitch
            || responder is NSSlider
            || responder is NSStepper
            || responder is NSColorWell {
            return true
        }
        return false
    }

    private static func isInteractiveTextOrControl(_ responder: NSResponder) -> Bool {
        if responder is NSText { return true }
        if let tf = responder as? NSTextField, tf.isEditable { return true }
        if responder is NSSearchField
            || responder is NSComboBox
            || responder is NSDatePicker
            || responder is NSButton
            || responder is NSPopUpButton
            || responder is NSSegmentedControl
            || responder is NSSwitch
            || responder is NSSlider
            || responder is NSStepper
            || responder is NSColorWell
            || responder is NSOutlineView
            || responder is NSTableView
            || responder is NSCollectionView {
            return true
        }
        return false
    }
}

/// Window-scoped hold-Spacebar-to-dictate monitor (`280 ms` hold threshold, release to finish).
/// Uses `SpaceHoldVoiceMachine` so short taps replay space/scroll naturally, IME composition and
/// non-empty inputs stay completely untouched, and losing key focus never strands a recording.
@MainActor
final class MacSpaceHoldMonitor {
    struct Context {
        var responder: SpaceHoldResponder
        var target: VoiceShortcutTarget?
        var isModal: Bool
        var voiceAlreadyActive: Bool
        weak var textView: NSTextView?
        weak var webView: SwarmWebView?
    }

    weak var window: NSWindow?
    private static let menuTracker = SpaceMenuTrackingObserver()
    /// True while any AppKit `NSMenu` (menu bar, context menu, SwiftUI `Menu`, or pop-up) is open.
    static var isMenuTracking: Bool {
        menuTracker.installIfNeeded()
        return menuTracker.isTracking
    }

    private nonisolated(unsafe) var eventToken: Any?
    private nonisolated(unsafe) var resignKeyObserver: NSObjectProtocol?
    private nonisolated(unsafe) var resignAppObserver: NSObjectProtocol?
    private nonisolated(unsafe) var menuBeginObserver: NSObjectProtocol?
    private var machine = SpaceHoldVoiceMachine()
    private var holdWorkItem: DispatchWorkItem?
    private weak var pendingEventWindow: NSWindow?
    private weak var pendingTextView: NSTextView?
    private weak var pendingWebView: SwarmWebView?
    private var recordingIsModal = false

    private var resolveContext: ((NSWindow) -> Context)?
    private var onStartVoice: ((VoiceShortcutTarget, Bool) -> Bool)?
    private var onStopVoice: ((VoiceShortcutTarget, Bool) -> Void)?
    private var onCommitVoice: ((VoiceShortcutTarget, Bool) -> Void)?
    private var onCancelVoice: ((VoiceShortcutTarget, Bool) -> Void)?

    deinit {
        if let eventToken { NSEvent.removeMonitor(eventToken) }
        if let resignKeyObserver { NotificationCenter.default.removeObserver(resignKeyObserver) }
        if let resignAppObserver { NotificationCenter.default.removeObserver(resignAppObserver) }
        if let menuBeginObserver { NotificationCenter.default.removeObserver(menuBeginObserver) }
    }

    var isRunning: Bool { eventToken != nil }

    func start(
        resolveContext: @escaping @MainActor (NSWindow) -> Context,
        onStartVoice: @escaping @MainActor (VoiceShortcutTarget, Bool) -> Bool,
        onStopVoice: @escaping @MainActor (VoiceShortcutTarget, Bool) -> Void,
        onCommitVoice: @escaping @MainActor (VoiceShortcutTarget, Bool) -> Void,
        onCancelVoice: @escaping @MainActor (VoiceShortcutTarget, Bool) -> Void
    ) {
        stop()
        Self.menuTracker.installIfNeeded()
        self.resolveContext = resolveContext
        self.onStartVoice = onStartVoice
        self.onStopVoice = onStopVoice
        self.onCommitVoice = onCommitVoice
        self.onCancelVoice = onCancelVoice

        let mask: NSEvent.EventTypeMask = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .rightMouseDown]
        eventToken = NSEvent.addLocalMonitorForEvents(matching: mask) { [weak self] event in
            let consumed = MainActor.assumeIsolated {
                guard let self else { return false }
                return self.handleEvent(event)
            }
            return consumed ? nil : event
        }
        resignKeyObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didResignKeyNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let resigned = note.object as? NSWindow
            MainActor.assumeIsolated {
                guard let self, let win = self.window else { return }
                if resigned === win || resigned?.sheetParent === win {
                    self.interrupt(allowSpaceReplay: false, stopRecording: true)
                }
            }
        }
        resignAppObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didResignActiveNotification,
            object: NSApp,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.interrupt(allowSpaceReplay: false, stopRecording: true)
            }
        }
        menuBeginObserver = NotificationCenter.default.addObserver(
            forName: NSMenu.didBeginTrackingNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.interrupt(allowSpaceReplay: false, stopRecording: true)
            }
        }
    }

    func stop() {
        cancelTimer()
        if case .recording(let target) = machine.phase {
            onStopVoice?(target, recordingIsModal)
        }
        machine = SpaceHoldVoiceMachine()
        clearPending()
        recordingIsModal = false
        if let eventToken { NSEvent.removeMonitor(eventToken) }
        eventToken = nil
        if let resignKeyObserver { NotificationCenter.default.removeObserver(resignKeyObserver) }
        resignKeyObserver = nil
        if let resignAppObserver { NotificationCenter.default.removeObserver(resignAppObserver) }
        resignAppObserver = nil
        if let menuBeginObserver { NotificationCenter.default.removeObserver(menuBeginObserver) }
        menuBeginObserver = nil
    }

    func notifyExternalVoiceEnded() {
        cancelTimer()
        clearPending()
        recordingIsModal = false
        machine.handleExternalVoiceEnded()
    }

    func interruptForOverlay() {
        interrupt(allowSpaceReplay: false, stopRecording: true)
    }

    private func clearPending() {
        pendingEventWindow = nil
        pendingTextView = nil
        pendingWebView = nil
    }

    private func handleEvent(_ event: NSEvent) -> Bool {
        guard let window else { return false }
        // Once a hold-Spacebar press is in flight (.pending or .recording), never drop its Space
        // keyUp even if a menu, popover, or nested sheet changed event.window mid-hold.
        if event.type == .keyUp, event.isSpace, machine.phase != .idle {
            let inScopedWindow = event.window === window || event.window?.sheetParent === window
            if !inScopedWindow {
                interrupt(allowSpaceReplay: false, stopRecording: true)
                return false
            }
            return handleSpaceKeyUp()
        }

        guard let eventWindow = event.window else { return false }
        // Stay strictly scoped to this window or a sheet directly attached to it (e.g. MediaPreviewSheet).
        guard eventWindow === window || eventWindow.sheetParent === window else { return false }

        switch event.type {
        case .keyDown:
            if event.isSpace {
                if case .idle = machine.phase {
                    guard let ctx = resolveContext?(eventWindow) else { return false }
                    // On an attached sheet, only allow hold-Spacebar when an inline Reply capsule owns it.
                    if eventWindow !== window && ctx.target != .inlineReply {
                        return false
                    }
                    let effect = machine.handleSpaceKeyDown(
                        isRepeat: event.isARepeat,
                        hasEditingModifiers: event.hasEditingModifiers,
                        voiceAlreadyActive: ctx.voiceAlreadyActive,
                        responder: ctx.responder,
                        target: ctx.target
                    )
                    switch effect {
                    case .ignore:
                        return false
                    case .consumeRepeat:
                        return true
                    case .consumeAndArm(let expectedTarget, let delay):
                        pendingEventWindow = eventWindow
                        pendingTextView = ctx.textView
                        pendingWebView = ctx.webView
                        armTimer(delay: delay, expectedTarget: expectedTarget)
                        return true
                    }
                } else {
                    let effect = machine.handleSpaceKeyDown(
                        isRepeat: event.isARepeat,
                        hasEditingModifiers: event.hasEditingModifiers,
                        voiceAlreadyActive: true,
                        responder: .blocked,
                        target: nil
                    )
                    return effect == .consumeRepeat
                }
            }
            // Non-Space keyDown while pending or recording.
            switch machine.phase {
            case .idle:
                return false
            case .pending:
                interrupt(allowSpaceReplay: !event.hasEditingModifiers, stopRecording: false)
                return false
            case .recording(let target):
                if event.isEscape && !event.hasEditingModifiers {
                    interrupt(allowSpaceReplay: false, stopRecording: false, cancelRecording: true)
                    return true
                }
                if event.isReturn && !event.hasEditingModifiers {
                    let modal = recordingIsModal
                    cancelTimer()
                    clearPending()
                    recordingIsModal = false
                    machine.handleExternalVoiceEnded()
                    onCommitVoice?(target, modal)
                    return true
                }
                return false
            }

        case .keyUp:
            guard event.isSpace else { return false }
            return handleSpaceKeyUp()

        case .flagsChanged:
            if case .pending = machine.phase, event.hasEditingModifiers {
                interrupt(allowSpaceReplay: false, stopRecording: false)
            }
            return false

        case .leftMouseDown, .rightMouseDown:
            if case .pending = machine.phase {
                interrupt(allowSpaceReplay: false, stopRecording: false)
            }
            return false

        default:
            return false
        }
    }

    private func handleSpaceKeyUp() -> Bool {
        let effect = machine.handleSpaceKeyUp()
        switch effect {
        case .ignore:
            return false
        case .cancelTimerAndReplay(let action):
            cancelTimer()
            replayShortTap(action)
            return true
        case .stopVoice(let target):
            let modal = recordingIsModal
            cancelTimer()
            clearPending()
            recordingIsModal = false
            onStopVoice?(target, modal)
            return true
        }
    }

    private func armTimer(delay: TimeInterval, expectedTarget: VoiceShortcutTarget) {
        cancelTimer()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.holdWorkItem = nil
                guard case .pending = self.machine.phase,
                      let window = self.window,
                      let pendingWin = self.pendingEventWindow,
                      SwarmRouting.allowsVoiceShortcutRunLoop(
                          mode: RunLoop.current.currentMode,
                          isMenuTracking: Self.isMenuTracking
                      ),
                      let ctx = self.resolveContext?(pendingWin),
                      !ctx.voiceAlreadyActive,
                      ctx.responder != .blocked,
                      ctx.target == expectedTarget,
                      pendingWin === window || ctx.target == .inlineReply else {
                    self.clearPending()
                    self.machine.cancelPending()
                    return
                }
                if let tv = self.pendingTextView {
                    guard tv.window?.firstResponder === tv,
                          !tv.hasMarkedText(),
                          tv.string.trimmingCharacters(in: .whitespaces).isEmpty else {
                        self.clearPending()
                        self.machine.cancelPending()
                        return
                    }
                    // Belt-and-suspenders: if whitespace somehow entered an empty field before
                    // the threshold, clear it before starting voice dictation.
                    if !tv.string.isEmpty {
                        tv.string = ""
                        tv.didChangeText()
                    }
                }
                guard let target = self.machine.handleHoldTimerFired() else {
                    self.clearPending()
                    return
                }
                self.clearPending()
                self.recordingIsModal = ctx.isModal
                let started = self.onStartVoice?(target, ctx.isModal) ?? false
                if !started {
                    self.recordingIsModal = false
                    self.machine.handleExternalVoiceEnded()
                }
            }
        }
        holdWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func cancelTimer() {
        holdWorkItem?.cancel()
        holdWorkItem = nil
    }

    private func interrupt(allowSpaceReplay: Bool, stopRecording: Bool, cancelRecording: Bool = false) {
        let modal = recordingIsModal
        let effect = machine.handleInterrupt(
            allowSpaceReplay: allowSpaceReplay,
            stopRecordingOnInterrupt: stopRecording,
            cancelRecordingOnInterrupt: cancelRecording
        )
        switch effect {
        case .none:
            break
        case .cancelTimerAndReplay(let action):
            cancelTimer()
            replayShortTap(action)
        case .stopVoice(let target):
            cancelTimer()
            clearPending()
            recordingIsModal = false
            onStopVoice?(target, modal)
        case .cancelVoice(let target):
            cancelTimer()
            clearPending()
            recordingIsModal = false
            onCancelVoice?(target, modal)
        }
    }

    private func replayShortTap(_ action: SpaceShortTapAction) {
        let tv = pendingTextView
        let web = pendingWebView
        clearPending()
        switch action {
        case .none:
            break
        case .insertSpace:
            guard let tv, tv.window?.firstResponder === tv, tv.isEditable, !tv.hasMarkedText() else { return }
            if let replyTV = tv as? InlineReplyNSTextView, !replyTV.allowUserEdits { return }
            tv.insertText(" ", replacementRange: tv.selectedRange())
        case .scrollWebView:
            guard let web, !web.domOwnsKey else { return }
            web.evaluateJavaScript(
                "window.scrollBy({ top: Math.round(window.innerHeight * 0.85), behavior: 'smooth' })",
                completionHandler: nil
            )
        }
    }
}

@MainActor
private final class SpaceMenuTrackingObserver: NSObject {
    private var installed = false
    private var activeMenus = Set<ObjectIdentifier>()

    var isTracking: Bool { !activeMenus.isEmpty }

    func installIfNeeded() {
        guard !installed else { return }
        installed = true
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(menuDidBeginTracking(_:)), name: NSMenu.didBeginTrackingNotification, object: nil)
        center.addObserver(self, selector: #selector(menuDidEndTracking(_:)), name: NSMenu.didEndTrackingNotification, object: nil)
        center.addObserver(self, selector: #selector(appDidResignActive(_:)), name: NSApplication.didResignActiveNotification, object: nil)
    }

    @objc private func menuDidBeginTracking(_ note: Notification) {
        if let menu = note.object as? NSMenu {
            activeMenus.insert(ObjectIdentifier(menu))
        }
    }

    @objc private func menuDidEndTracking(_ note: Notification) {
        if let menu = note.object as? NSMenu {
            activeMenus.remove(ObjectIdentifier(menu))
        } else {
            activeMenus.removeAll()
        }
    }

    @objc private func appDidResignActive(_ note: Notification) {
        activeMenus.removeAll()
    }
}

extension NSEvent {
    /// Shift, Control, Option or Command is held (Caps Lock and Fn do not count).
    var hasEditingModifiers: Bool {
        !modifierFlags.intersection([.shift, .control, .option, .command]).isEmpty
    }

    /// Return or the numeric keypad's Enter.
    var isReturn: Bool { keyCode == 36 || keyCode == 76 }
    var isEscape: Bool { keyCode == 53 }
    var isSpace: Bool { keyCode == 49 }
}
#endif
