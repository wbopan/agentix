import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Dismisses any active first responder (e.g. WKWebView composer keyboard) before sliding a drawer open.
@MainActor
func dismissKeyboard() {
#if os(iOS)
    PlatformApp.resignFirstResponder()
#endif
}

extension View {
    /// The drawers' pan on iPhone and iPad touch screens. The Mac opens and closes them from buttons
    /// and the keyboard, so there it changes nothing.
    func drawerPan(_ gesture: DrawerPanGesture) -> some View {
#if os(macOS)
        self
#else
        self.gesture(gesture)
#endif
    }
}

#if os(macOS)
/// The Mac keeps the drawer pan's parameters only so shared layouts read the same (`drawerPan`).
struct DrawerPanGesture {
    enum Mode: Equatable {
        case dual(drawer: Nav.Drawer, canOpenLeft: Bool, canOpenRight: Bool, rightCloseMaxX: CGFloat? = nil)
        case trailingOverlay(isOpen: Bool, canOpen: Bool, closeMaxX: CGFloat?)
    }

    let mode: Mode
    var enabled = true
    let onBegin: () -> Void
    let onChange: (_ translationX: CGFloat) -> Void
    let onEnd: (_ translationX: CGFloat, _ velocityX: CGFloat) -> Void
    let onCancel: () -> Void
}
#else
/// Unified UIKit pan recognizer for edge-inward drawer opening and anywhere-reverse closing.
/// Using a UIKit recognizer with `cancelsTouchesInView = true` cancels underlying List/Button presses
/// the moment a horizontal drawer pan begins, preventing accidental row taps when swiping a drawer closed.
struct DrawerPanGesture: UIGestureRecognizerRepresentable {
    /// True while a direct-touch press-and-hold voice gesture is active on the composer, so sliding
    /// toward the left/right edges to snap Stop or Send never pulls a drawer open.
    @MainActor static var voiceHoldActive = false
    /// True while a preview region-capture overlay is active, so dragging near edges draws a box instead of sliding the drawer.
    @MainActor static var regionCaptureActive = false

    enum Mode: Equatable {
        /// Compact iPhone root: left edge opens Chats, right edge opens full-width right pane;
        /// open Chats swipes left to close; open right pane swipes right 1:1 to return to main chat.
        /// When `rightCloseMaxX` is non-nil (e.g. Worker `WKWebView`), right-swipe closing is limited
        /// to `startX <= rightCloseMaxX` or the top bar so inner horizontal scrolling is never stolen.
        case dual(drawer: Nav.Drawer, canOpenLeft: Bool, canOpenRight: Bool, rightCloseMaxX: CGFloat? = nil)
        /// Narrow iPad/Mac full-width right-pane replacement (`SplitDetail` `over`):
        /// right edge opens right pane; right swipe closes it 1:1 back to main chat.
        /// When `closeMaxX` is non-nil (subpages with horizontal scrolling or interactive canvas),
        /// right-swipe closing is limited to `startX <= closeMaxX` or the top bar.
        case trailingOverlay(isOpen: Bool, canOpen: Bool, closeMaxX: CGFloat?)
    }

    let mode: Mode
    var enabled = true
    let onBegin: () -> Void
    let onChange: (_ translationX: CGFloat) -> Void
    let onEnd: (_ translationX: CGFloat, _ velocityX: CGFloat) -> Void
    let onCancel: () -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator(mode: mode)
    }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.isEnabled = enabled
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.delegate = context.coordinator
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.mode = mode
        if recognizer.isEnabled != enabled { recognizer.isEnabled = enabled }
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        guard let view = recognizer.view else { return }
        let tx = recognizer.translation(in: view).x
        let vx = recognizer.velocity(in: view).x
        switch recognizer.state {
        case .began:
            onBegin()
            onChange(tx)
        case .changed:
            onChange(tx)
        case .ended:
            onEnd(tx, vx)
        case .cancelled, .failed:
            onCancel()
        default:
            break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var mode: Mode
        /// The edge strip (`Space.edgeSwipe`): swipes starting there open the drawers; the page leaves it alone.
        private let edgeInset = Space.edgeSwipe
        private var touchInHorizontalScroll = false
        private var touchStart: CGPoint?

        init(mode: Mode) {
            self.mode = mode
        }

        private static func isInsideHorizontalScrollView(_ view: UIView?) -> Bool {
            var current = view
            while let v = current {
                if let scroll = v as? UIScrollView,
                   scroll.isScrollEnabled,
                   scroll.contentSize.width > scroll.bounds.width + 1 {
                    return true
                }
                current = v.superview
            }
            return false
        }

        private func topBarMaxY(in view: UIView) -> CGFloat {
            let originY = view.window.map { view.convert(.zero, to: $0).y } ?? 0
            let winTop = view.window?.safeAreaInsets.top ?? view.safeAreaInsets.top
            let topSafeInView = max(view.safeAreaInsets.top, max(0, winTop - originY))
            return topSafeInView + PaneSafariBar.barHeight + 4
        }

        private func allowsRightPaneClose(x: CGFloat, y: CGFloat, in view: UIView, closeMaxX: CGFloat?) -> Bool {
            let barMaxY = topBarMaxY(in: view)
            if let closeMaxX {
                return x <= closeMaxX || y <= barMaxY
            }
            if touchInHorizontalScroll && x > edgeInset && y > barMaxY {
                return false
            }
            return true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            if DrawerPanGesture.voiceHoldActive || DrawerPanGesture.regionCaptureActive { return false }
            if case .trailingOverlay(let isOpen, let canOpen, _) = mode, !isOpen, !canOpen {
                return false
            }
            // Let split-pane resize handles, segmented controls, and sliders handle drags natively.
            var current: UIView? = touch.view
            while let view = current {
                if view is ResizeHandleUIView || view is UISegmentedControl || view is UISlider { return false }
                current = view.superview
            }
            touchInHorizontalScroll = Self.isInsideHorizontalScrollView(touch.view)
            touchStart = gestureRecognizer.view.map { touch.location(in: $0) }
            return true
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            if DrawerPanGesture.voiceHoldActive || DrawerPanGesture.regionCaptureActive { return false }
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer,
                  let view = pan.view else { return false }
            let v = pan.velocity(in: view)
            // Strict horizontal dominance keeps vertical scrolling and long-press context menus untouched.
            guard abs(v.x) > 0, abs(v.x) > abs(v.y) * 1.5 else { return false }

            let loc = pan.location(in: view)
            let t = pan.translation(in: view)
            // Recover initial touch-down position (pan.location has already moved by translation when shouldBegin fires).
            let startX = touchStart?.x ?? (loc.x - t.x)
            let startY = touchStart?.y ?? (loc.y - t.y)
            let width = view.bounds.width
            let height = view.bounds.height

            // Stay clear of the bottom home-indicator gesture area.
            if startY > height - 20 { return false }

            switch mode {
            case .dual(let drawer, let canOpenLeft, let canOpenRight, let rightCloseMaxX):
                switch drawer {
                case .none:
                    if v.x > 0 { return canOpenLeft && startX <= edgeInset }
                    if v.x < 0 { return canOpenRight && startX >= width - edgeInset }
                    return false
                case .threads:
                    return v.x < 0
                case .swarm:
                    guard v.x > 0 else { return false }
                    return allowsRightPaneClose(x: startX, y: startY, in: view, closeMaxX: rightCloseMaxX)
                }

            case .trailingOverlay(let isOpen, let canOpen, let closeMaxX):
                if !isOpen {
                    return canOpen && v.x < 0 && startX >= width - edgeInset
                }
                guard v.x > 0 else { return false }
                return allowsRightPaneClose(x: startX, y: startY, in: view, closeMaxX: closeMaxX)
            }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            false
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            guard otherGestureRecognizer is UIPanGestureRecognizer,
                  let view = gestureRecognizer.view else { return false }
            let loc = gestureRecognizer.location(in: view)
            let startX = touchStart?.x ?? loc.x
            let startY = touchStart?.y ?? loc.y
            let width = view.bounds.width
            switch mode {
            case .dual(let drawer, let canOpenLeft, let canOpenRight, let rightCloseMaxX):
                switch drawer {
                case .none:
                    if canOpenLeft, startX <= edgeInset { return true }
                    if canOpenRight, startX >= width - edgeInset { return true }
                    return false
                case .threads:
                    return true
                case .swarm:
                    return allowsRightPaneClose(x: startX, y: startY, in: view, closeMaxX: rightCloseMaxX)
                }
            case .trailingOverlay(let isOpen, let canOpen, let closeMaxX):
                if !isOpen {
                    return canOpen && startX >= width - edgeInset
                }
                return allowsRightPaneClose(x: startX, y: startY, in: view, closeMaxX: closeMaxX)
            }
        }
    }
}
#endif
