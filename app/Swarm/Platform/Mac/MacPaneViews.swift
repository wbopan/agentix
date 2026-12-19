#if os(macOS)
import AppKit
import SwiftUI

/// The strip on the edge between two columns: drag to resize, double-click to reset, the
/// column-resize pointer while over it, and a hairline highlight while hovered or dragged.
struct PaneResizeHandle: NSViewRepresentable {
    let width: CGFloat
    let total: CGFloat
    /// Allowed widths to the right of the handle; the two-column pane's limits when nil.
    var range: ClosedRange<CGFloat>? = nil
    let hitWidth: CGFloat
    let onDragChanged: (CGFloat) -> Void
    let onDragEnded: (CGFloat?) -> Void
    let onReset: () -> Void

    func makeNSView(context: Context) -> HandleView {
        let view = HandleView()
        update(view)
        return view
    }

    func updateNSView(_ view: HandleView, context: Context) {
        update(view)
    }

    private func update(_ view: HandleView) {
        view.currentWidth = width
        view.clamp = { [total, range] w in
            guard let range else { return Nav.clampPane(w, in: total) }
            return min(range.upperBound, max(range.lowerBound, w))
        }
        view.onDragChanged = onDragChanged
        view.onDragEnded = onDragEnded
        view.onReset = onReset
    }

    final class HandleView: NSView {
        var currentWidth: CGFloat = 0
        var clamp: (CGFloat) -> CGFloat = { $0 }
        var onDragChanged: (CGFloat) -> Void = { _ in }
        var onDragEnded: (CGFloat?) -> Void = { _ in }
        var onReset: () -> Void = {}

        private let highlight = CALayer()
        private var startWidth: CGFloat?
        private var startX: CGFloat = 0
        private var lastClamped: CGFloat?
        private var hovering = false { didSet { updateHighlight() } }
        private var dragging = false { didSet { updateHighlight() } }

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            updateHighlightColor()
            highlight.opacity = 0
            layer?.addSublayer(highlight)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            updateHighlightColor()
        }

        private func updateHighlightColor() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                highlight.backgroundColor = NSColor.labelColor.withAlphaComponent(0.22).cgColor
            }
        }

        override func layout() {
            super.layout()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            highlight.frame = CGRect(x: (bounds.width - 3) / 2, y: 0, width: 3, height: bounds.height)
            CATransaction.commit()
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            trackingAreas.forEach(removeTrackingArea)
            addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                           owner: self, userInfo: nil))
        }

        override func resetCursorRects() {
            addCursorRect(bounds, cursor: .columnResize)
        }

        override func mouseEntered(with event: NSEvent) { hovering = true }
        override func mouseExited(with event: NSEvent) { hovering = false }

        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 {
                onReset()
                return
            }
            dragging = true
            startWidth = currentWidth
            startX = event.locationInWindow.x
            let next = clamp(currentWidth)
            lastClamped = next
            onDragChanged(next)
        }

        override func mouseDragged(with event: NSEvent) {
            guard let base = startWidth else { return }
            let next = clamp(base - (event.locationInWindow.x - startX))
            lastClamped = next
            onDragChanged(next)
        }

        override func mouseUp(with event: NSEvent) {
            guard startWidth != nil else { return }
            let final = lastClamped
            dragging = false
            startWidth = nil
            lastClamped = nil
            onDragEnded(final)
        }

        private func updateHighlight() {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            highlight.opacity = hovering || dragging ? 1 : 0
            CATransaction.commit()
        }
    }
}

/// The Mac window's titlebar and toolbar height above the content (0 in full screen), so the pane's
/// own bar lines up with the window's toolbar buttons.
struct WindowTopSafeAreaObserver: NSViewRepresentable {
    let onChange: (CGFloat) -> Void

    @MainActor
    static var initialTopInset: CGFloat {
        if let window = NSApp.keyWindow ?? NSApp.mainWindow {
            return ObserverView.topInset(of: window)
        }
        return 52
    }

    func makeNSView(context: Context) -> ObserverView {
        let view = ObserverView()
        view.onChange = onChange
        return view
    }

    func updateNSView(_ view: ObserverView, context: Context) {
        view.onChange = onChange
        view.report()
    }

    final class ObserverView: NSView {
        var onChange: ((CGFloat) -> Void)?
        private var lastReported: CGFloat = -1
        private nonisolated(unsafe) var observers: [NSObjectProtocol] = []

        deinit {
            observers.forEach(NotificationCenter.default.removeObserver)
        }

        static func topInset(of window: NSWindow) -> CGFloat {
            max(0, window.frame.height - window.contentLayoutRect.maxY)
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            guard let window else { return }
            for name in [NSWindow.didResizeNotification, NSWindow.didEnterFullScreenNotification,
                         NSWindow.didExitFullScreenNotification] {
                observers.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated { self?.report() }
                })
            }
            report()
            DispatchQueue.main.async { [weak self] in self?.report() }
        }

        override func layout() {
            super.layout()
            report()
        }

        func report() {
            guard let window else { return }
            let top = Self.topInset(of: window)
            guard abs(top - lastReported) > 0.5 else { return }
            lastReported = top
            DispatchQueue.main.async { [weak self] in self?.onChange?(top) }
        }
    }
}
#endif
