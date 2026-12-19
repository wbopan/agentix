#if os(macOS)
import AppKit

/// A local key-down monitor (`NSEvent.addLocalMonitorForEvents`) that a feature starts while it
/// needs keys before the focused view sees them, and stops after.
@MainActor
final class MacKeyMonitor {
    private nonisolated(unsafe) var token: Any?

    deinit {
        if let token { NSEvent.removeMonitor(token) }
    }

    var isRunning: Bool { token != nil }

    /// `handler` returns true when it consumed the key, which then reaches nothing else.
    func start(_ handler: @escaping @MainActor (NSEvent) -> Bool) {
        stop()
        token = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let consumed = MainActor.assumeIsolated { handler(event) }
            return consumed ? nil : event
        }
    }

    func stop() {
        if let token { NSEvent.removeMonitor(token) }
        token = nil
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

extension NSApplication {
    /// A sheet is attached over the key window (a modal the key belongs to).
    var keyWindowIsSheet: Bool { keyWindow?.sheetParent != nil }
}
#endif
