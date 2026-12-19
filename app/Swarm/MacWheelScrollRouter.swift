import AgentixCore
#if targetEnvironment(macCatalyst)
import ObjectiveC.runtime
import UIKit
import WebKit

/// Routes discrete mouse-wheel scrolling to whichever pane is under the pointer on Mac Catalyst.
///
/// UIKit already routes the start of a scroll to the scroll view under the pointer regardless of
/// first responder, but for discrete wheel events (`phase == 0`, `momentumPhase == 0`) Catalyst's
/// `UINSMouseEventTranslator` synthesizes a continuous scroll gesture held open by a ~200 ms
/// `UINSScrollState.relativeTimer`. Any wheel notch arriving before that timer expires is sent as
/// `.changed` to the previously latched scroll view even after the pointer has moved to another
/// pane. With a fast or smooth-scrolling mouse wheel (~60 events/s), moving from the right pane to
/// the left chat keeps scrolling the right pane until the wheel pauses for >200 ms.
///
/// Firing `relativeTimer` right before `_handleRelativeScrollEvent:` whenever the pointer has moved
/// onto a different scrollable pane lets UIKitMacHelper emit its own `.ended` event for the old
/// pane and start a fresh `.began` scroll gesture on the new pane on the very first notch.
@MainActor
enum MacWheelScrollRouter {
    private typealias ScrollEventIMP = @convention(c) (AnyObject, Selector, AnyObject) -> Void
    private typealias ConvertPointIMP = @convention(c) (AnyObject, Selector, CGPoint) -> CGPoint

    private nonisolated(unsafe) static var installed = false
    private nonisolated(unsafe) static var originalHandleRelativeScroll: ScrollEventIMP?

    private struct WeakPane {
        weak var view: UIView?
    }
    private static var lastPaneByTranslator: [ObjectIdentifier: WeakPane] = [:]

    private static let selConvertPoint = NSSelectorFromString("convertWindowLocationToSceneCoordinates:")

    static func install() {
        guard !installed else { return }
        guard let cls: AnyClass = NSClassFromString("UINSMouseEventTranslator") else { return }
        let sel = NSSelectorFromString("_handleRelativeScrollEvent:")
        guard let method = class_getInstanceMethod(cls, sel) else { return }

        originalHandleRelativeScroll = unsafeBitCast(method_getImplementation(method), to: ScrollEventIMP.self)
        let replacement: ScrollEventIMP = { obj, sel, nsEvent in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    MacWheelScrollRouter.willHandleRelativeScroll(translator: obj, nsEvent: nsEvent)
                }
            }
            MacWheelScrollRouter.originalHandleRelativeScroll?(obj, sel, nsEvent)
        }
        let imp = unsafeBitCast(replacement, to: IMP.self)
        if !class_addMethod(cls, sel, imp, method_getTypeEncoding(method)) {
            method_setImplementation(method, imp)
        }
        installed = true
    }

    private static func willHandleRelativeScroll(translator: AnyObject, nsEvent: AnyObject) {
        guard let translatorObj = translator as? NSObject,
              let eventObj = nsEvent as? NSObject else { return }

        let currentPane = scrollablePane(for: translatorObj, nsEvent: eventObj)
        tellPageOfFingers(eventObj, pane: currentPane)
        let key = ObjectIdentifier(translatorObj)
        let previousPane = lastPaneByTranslator[key]?.view

        if let scrollState = translatorObj.value(forKey: "_scrollState") as? NSObject,
           let timer = scrollState.value(forKey: "relativeTimer") as? Timer,
           timer.isValid,
           let previousPane,
           currentPane !== previousPane {
            timer.fire()
        }

        if let currentPane {
            lastPaneByTranslator[key] = WeakPane(view: currentPane)
        } else {
            lastPaneByTranslator.removeValue(forKey: key)
        }
    }

    /// Where the fingers on the trackpad are, from the event's own phases: `down` (touching),
    /// `lift` (they left; momentum may follow), `rest` (the momentum is over). The page cannot see
    /// phases in its wheel events and needs them for swipe to quote: the block follows the fingers
    /// while they touch and springs back when they leave, and the momentum moves nothing. Sent to
    /// the web view under the pointer, only when the state changes; it reaches the page before the
    /// wheel event of the same NSEvent.
    private static var fingers = "rest"

    private static func tellPageOfFingers(_ event: NSObject, pane: UIView?) {
        // NSEventPhase: began 1, stationary 2, changed 4, ended 8, cancelled 16, mayBegin 32.
        let phase = (event.value(forKey: "phase") as? NSNumber)?.intValue ?? 0
        let momentum = (event.value(forKey: "momentumPhase") as? NSNumber)?.intValue ?? 0
        let state: String
        if phase & (1 | 2 | 4) != 0 { state = "down" }
        else if phase & (8 | 16) != 0 || momentum & (1 | 2 | 4) != 0 { state = "lift" }
        else if momentum & (8 | 16) != 0 { state = "rest" }
        else { return }  // a mouse wheel's notch, or a finger resting without moving
        guard state != fingers else { return }
        fingers = state
        (pane as? WKWebView)?.evaluateJavaScript("window.SwarmChat?.trackpad?.('\(state)')", completionHandler: nil)
    }

    private static func scrollablePane(for translator: NSObject, nsEvent: NSObject) -> UIView? {
        guard let locVal = nsEvent.value(forKey: "locationInWindow") as? NSValue,
              let sceneView = translator.value(forKey: "sceneView") as? NSObject,
              let uiWindows = sceneView.value(forKey: "uiWindows") as? [UIWindow],
              let window = uiWindows.first(where: { !$0.isHidden && $0.alpha > 0.01 }) else {
            return nil
        }

        let nsLoc = locVal.cgPointValue
        let uiPoint: CGPoint
        if translator.responds(to: selConvertPoint) {
            let convert = unsafeBitCast(translator.method(for: selConvertPoint), to: ConvertPointIMP.self)
            uiPoint = convert(translator, selConvertPoint, nsLoc)
        } else {
            uiPoint = CGPoint(x: nsLoc.x, y: window.bounds.height - nsLoc.y)
        }

        guard let hit = window.hitTest(uiPoint, with: nil) else { return nil }
        return enclosingScrollPane(of: hit)
    }

    /// Groups nested scroll views inside one `WKWebView` (e.g. `WKChildScrollView` + `WKScrollView`)
    /// into a single pane so scrolling across sub-scrollers within one page is never interrupted.
    private static func enclosingScrollPane(of view: UIView) -> UIView? {
        var cur: UIView? = view
        var nearestScroll: UIScrollView?
        while let v = cur {
            if v is WKWebView { return v }
            if nearestScroll == nil, let scroll = v as? UIScrollView { nearestScroll = scroll }
            cur = v.superview
        }
        return nearestScroll
    }
}
#endif
