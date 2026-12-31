#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI

/// The transparent toolbar passes clicks between items to the underlying split view.
/// Handle those gaps only. AppKit still owns the toolbar items and window buttons.
struct TitlebarBackground: NSViewRepresentable {
    func makeNSView(context: Context) -> DragView { DragView() }
    func updateNSView(_ view: DragView, context: Context) {}

    final class DragView: NSView {
        private var trackingDirectClick = false
        private var pendingDragEvent: NSEvent?

        override init(frame: NSRect) {
            super.init(frame: frame)
            // Attach double-click recognition to this view directly so clicks that hit AppKit's
            // toolbar/titlebar views (and later forward `mouseDown:` through the responder chain)
            // never trigger a second zoom on top of AppKit's own titlebar double-click action.
            let doubleClick = NSClickGestureRecognizer(target: self, action: #selector(handleDoubleClick(_:)))
            doubleClick.numberOfClicksRequired = 2
            doubleClick.delaysPrimaryMouseButtonEvents = false
            addGestureRecognizer(doubleClick)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        private func isDirectHit(_ event: NSEvent) -> Bool {
            guard let frameView = window?.contentView?.superview else { return false }
            return frameView.hitTest(event.locationInWindow) === self
        }

        override func mouseDown(with event: NSEvent) {
            guard let window, !window.styleMask.contains(.fullScreen), isDirectHit(event) else {
                trackingDirectClick = false
                pendingDragEvent = nil
                super.mouseDown(with: event)
                return
            }
            trackingDirectClick = true
            pendingDragEvent = event.clickCount == 1 ? event : nil
        }

        override func mouseDragged(with event: NSEvent) {
            guard let window, !window.styleMask.contains(.fullScreen), let downEvent = pendingDragEvent else {
                if !trackingDirectClick { super.mouseDragged(with: event) }
                return
            }
            let dx = event.locationInWindow.x - downEvent.locationInWindow.x
            let dy = event.locationInWindow.y - downEvent.locationInWindow.y
            guard hypot(dx, dy) >= 3 else { return }
            pendingDragEvent = nil
            window.performDrag(with: downEvent)
        }

        override func mouseUp(with event: NSEvent) {
            let wasDirect = trackingDirectClick
            trackingDirectClick = false
            pendingDragEvent = nil
            if !wasDirect { super.mouseUp(with: event) }
        }

        @objc private func handleDoubleClick(_ recognizer: NSClickGestureRecognizer) {
            guard recognizer.state == .ended,
                  let window, !window.styleMask.contains(.fullScreen) else { return }
            let defaults = UserDefaults.standard
            switch defaults.string(forKey: "AppleActionOnDoubleClick") {
            case "None": break
            case "Minimize": window.performMiniaturize(nil)
            case nil where defaults.bool(forKey: "AppleMiniaturizeOnDoubleClick"):
                window.performMiniaturize(nil)
            default: window.performZoom(nil)
            }
        }
    }
}

/// Native in-window glass material for the Mac main chat and right-pane header bars. Blurs
/// scrolling content directly behind the bar while staying click-through so `TitlebarBackground`
/// handles window dragging and double-click zoom.
struct MacHeaderGlass: NSViewRepresentable {
    func makeNSView(context: Context) -> PassThroughVisualEffectView {
        let view = PassThroughVisualEffectView()
        view.material = .headerView
        view.blendingMode = .withinWindow
        view.state = .active
        return view
    }

    func updateNSView(_ view: PassThroughVisualEffectView, context: Context) {
        if view.material != .headerView { view.material = .headerView }
        if view.blendingMode != .withinWindow { view.blendingMode = .withinWindow }
        if view.state != .active { view.state = .active }
    }

    final class PassThroughVisualEffectView: NSVisualEffectView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

/// The strip on the edge between two columns: drag to resize, double-click to reset, the
/// column-resize pointer while over it, and a hairline highlight while hovered or dragged.
struct PaneResizeHandle: NSViewRepresentable {
    let width: CGFloat
    let total: CGFloat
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
        view.totalWidth = total
        view.clamp = { [total] w in
            Nav.clampPane(w, in: total)
        }
        view.onDragChanged = onDragChanged
        view.onDragEnded = onDragEnded
        view.onReset = onReset
    }

    final class HandleView: NSView {
        var currentWidth: CGFloat = 0
        var totalWidth: CGFloat = 0
        var clamp: (CGFloat) -> CGFloat = { $0 }
        var onDragChanged: (CGFloat) -> Void = { _ in }
        var onDragEnded: (CGFloat?) -> Void = { _ in }
        var onReset: () -> Void = {}

        private let highlight = CALayer()
        private var startWidth: CGFloat?
        private var startX: CGFloat = 0
        private var lastClamped: CGFloat?
        private var clampEdge: DrawerDetentPolicy.ClampEdge?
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
                Haptics.detent()
                onReset()
                return
            }
            dragging = true
            startWidth = currentWidth
            startX = event.locationInWindow.x
            clampEdge = nil
            let next = clamp(currentWidth)
            lastClamped = next
            onDragChanged(next)
        }

        override func mouseDragged(with event: NSEvent) {
            guard let base = startWidth else { return }
            let raw = base - (event.locationInWindow.x - startX)
            let next = clamp(raw)
            let minW = Nav.minPaneWidth
            let maxW = max(minW, totalWidth - Nav.minMainWidth)
            let hit = DrawerDetentPolicy.clampEdge(
                rawWidth: raw,
                clampedWidth: next,
                minWidth: minW,
                maxWidth: maxW,
                previous: clampEdge
            )
            clampEdge = hit.edge
            if hit.fireHaptic { Haptics.detent() }
            lastClamped = next
            onDragChanged(next)
        }

        override func mouseUp(with event: NSEvent) {
            guard startWidth != nil else { return }
            let final = lastClamped
            dragging = false
            startWidth = nil
            lastClamped = nil
            clampEdge = nil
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

/// Height above the content for resize handles and previews that extend under the toolbar.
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

extension OverviewToolbarLayout {
    /// Start with the viewer margins of the running OS until both toolbar items report.
    static var initialRightOverhead: CGFloat {
        if #available(macOS 27.4, *) { return baseRightOverhead }
        return defaultRightOverhead
    }

    /// Budget the new labels before the first layout after a count change. The toolbar
    /// uses equal segments, with a 72 pt minimum for Threads and 23 pt of chrome around
    /// the widest count label on macOS 27. Live measurements still take precedence.
    @MainActor static func toolbarTextWidth(
        filters: [OverviewFilter], filesCount: Int, scheduledCount: Int, showCounts: Bool
    ) -> CGFloat {
        let font = NSFont.systemFont(ofSize: NSFont.systemFontSize)
        var segment: CGFloat = 72
        for filter in filters where filter != .all {
            let title = label(for: filter, filesCount: filesCount, scheduledCount: scheduledCount, showCounts: showCounts)
            let width = (title as NSString).size(withAttributes: [.font: font]).width
            segment = max(segment, ceil(width * 2) / 2 + 23)
        }
        return segment * CGFloat(filters.count)
    }
}

/// Reports a toolbar view's committed `NSWindow`-coordinate frame and window width without
/// affecting layout or hit-testing, so macOS Overview aligns its intrinsic-size Liquid Glass
/// Picker cleanly inside the right pane across macOS 27.x toolbar viewer margin differences.
struct ToolbarWindowFrameObserver: NSViewRepresentable {
    let reportKey: String
    let onChange: @MainActor (CGRect, CGFloat) -> Void

    func makeNSView(context: Context) -> ObserverView {
        let view = ObserverView()
        view.reportKey = reportKey
        view.onChange = onChange
        return view
    }

    func updateNSView(_ view: ObserverView, context: Context) {
        view.onChange = onChange
        let keyChanged = view.reportKey != reportKey
        view.reportKey = reportKey
        view.scheduleReport(force: keyChanged)
    }

    final class ObserverView: NSView {
        var reportKey: String = ""
        var onChange: (@MainActor (CGRect, CGFloat) -> Void)?
        private var lastFrame: CGRect = .null
        private var lastWindowWidth: CGFloat = -1
        private var lastReportKey: String = ""
        private var reportGeneration: UInt64 = 0
        private var scheduledGeneration: UInt64?
        private nonisolated(unsafe) var observers: [NSObjectProtocol] = []

        deinit {
            observers.forEach(NotificationCenter.default.removeObserver)
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            guard let window else {
                // Cancel any pending async sample from the previous window lifecycle.
                reportGeneration &+= 1
                scheduledGeneration = nil
                return
            }
            for name in [NSWindow.didResizeNotification, NSWindow.didEndLiveResizeNotification,
                         NSWindow.didEnterFullScreenNotification, NSWindow.didExitFullScreenNotification] {
                observers.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated { self?.scheduleReport(force: false) }
                })
            }
            scheduleReport(force: true)
        }

        override func layout() {
            super.layout()
            scheduleReport(force: false)
        }

        override func setFrameOrigin(_ newOrigin: NSPoint) {
            super.setFrameOrigin(newOrigin)
            scheduleReport(force: false)
        }

        override func setFrameSize(_ newSize: NSSize) {
            super.setFrameSize(newSize)
            scheduleReport(force: false)
        }

        func scheduleReport(force: Bool) {
            if force {
                // Bump generation when `reportKey` changes so any previously queued async
                // callback is dropped instead of attributing pre-layout bounds to the new key.
                reportGeneration &+= 1
                lastReportKey = ""
            }
            let gen = reportGeneration
            guard scheduledGeneration != gen else { return }
            scheduledGeneration = gen
            DispatchQueue.main.async { [weak self] in
                guard let self, self.reportGeneration == gen else { return }
                self.scheduledGeneration = nil
                self.reportNow()
            }
        }

        private func reportNow() {
            guard let window else { return }
            // Ensure pending AppKit toolbar translations and segmented control sizing have
            // committed before reading `bounds` and window-space `convert(bounds, to: nil)`.
            window.layoutIfNeeded()
            guard bounds.width > 0 else { return }
            let frame = convert(bounds, to: nil)
            let winW = window.frame.width
            guard frame.minX.isFinite, frame.maxX.isFinite, frame.width.isFinite, winW.isFinite, winW > 0 else {
                return
            }
            let sameGeom = !lastFrame.isNull
                && abs(frame.minX - lastFrame.minX) < 0.5
                && abs(frame.maxX - lastFrame.maxX) < 0.5
                && abs(frame.width - lastFrame.width) < 0.5
                && abs(winW - lastWindowWidth) < 0.5
            if sameGeom && lastReportKey == reportKey { return }
            lastFrame = frame
            lastWindowWidth = winW
            lastReportKey = reportKey
            onChange?(frame, winW)
        }
    }
}
#endif
