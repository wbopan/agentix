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

extension NSEvent {
    /// Shift, Control, Option or Command is held (Caps Lock and Fn do not count).
    var hasEditingModifiers: Bool {
        !modifierFlags.intersection([.shift, .control, .option, .command]).isEmpty
    }

    /// Return or the numeric keypad's Enter.
    var isReturn: Bool { keyCode == 36 || keyCode == 76 }
    var isEscape: Bool { keyCode == 53 }
}
#endif
