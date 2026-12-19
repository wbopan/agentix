import AgentixCore
import Foundation

#if targetEnvironment(macCatalyst)
import ObjectiveC

/// The intent of the last Return pressed, read when AppKit takes the key event off the queue. A quick
/// Shift-Return sometimes sent the draft: the plain-Return command alone cannot
/// tell which modifiers the press itself carried, so the composer asks this instead.
@MainActor
enum ReturnPress {
    private static var monitor: AnyObject?
    private(set) static var held = ReturnIntent.send

    static func start() {
        let selector = NSSelectorFromString("addLocalMonitorForEventsMatchingMask:handler:")
        guard monitor == nil, let events = NSClassFromString("NSEvent"),
              let method = class_getClassMethod(events, selector) else { return }
        typealias AddMonitor = @convention(c) (AnyClass, Selector, UInt64, AnyObject) -> AnyObject?
        let add = unsafeBitCast(method_getImplementation(method), to: AddMonitor.self)
        let keyDown: @convention(block) (NSObject) -> NSObject? = { event in
            let code = (event.value(forKey: "keyCode") as? UInt16) ?? 0
            if code == 36 || code == 76 {   // Return, keypad Enter
                let flags = (event.value(forKey: "modifierFlags") as? UInt) ?? 0
                MainActor.assumeIsolated { held = ReturnIntent.of(flags: flags) }
            }
            return event
        }
        monitor = add(events, selector, 1 << 10, keyDown as AnyObject)
    }
}
#endif
