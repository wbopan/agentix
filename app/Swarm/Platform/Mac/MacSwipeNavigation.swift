#if os(macOS)
import AgentixCore
import AppKit
import PDFKit
import SwiftUI
import WebKit

/// Registers the geometry of the detail split container and main column on a Mac chat window so
/// `MacSwipeNavigationController` can route two-finger and three-finger swipes to the right column
/// without touching SwiftUI toolbar or pane layouts.
struct MacSwipeRegionAnchor: NSViewRepresentable {
    enum Region {
        case detailContainer
        case main
    }

    let region: Region

    func makeNSView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.region = region
        return view
    }

    func updateNSView(_ view: AnchorView, context: Context) {
        view.region = region
        view.registerIfAttached()
    }

    final class AnchorView: NSView {
        var region: Region = .main

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            registerIfAttached()
        }

        func registerIfAttached() {
            guard let window else { return }
            MacWindows.registerSwipeAnchor(self, region: region, for: window)
        }
    }
}

/// Shared visual state for the Liquid Glass edge indicator that emerges during a trackpad swipe.
@Observable @MainActor
final class MacSwipeIndicatorState {
    var visible = false
    var direction: SwipeDirection = .back
    var progress: CGFloat = 0
    var armed = false
    var title = ""
}

/// Floating non-interactive Liquid Glass edge chevron pill rendered over the swiped column.
private struct MacSwipeIndicatorContent: View {
    let state: MacSwipeIndicatorState

    private var symbol: String {
        state.direction == .back ? "chevron.left" : "chevron.right"
    }

    private var edgeAlignment: Alignment {
        state.direction == .back ? .leading : .trailing
    }

    var body: some View {
        let p = min(1, max(0, state.progress))
        let reduce = PlatformApp.reduceMotion
        let travel: CGFloat = reduce ? 14 : (-18 + 34 * min(1, p / 0.55))
        let offsetX: CGFloat = state.direction == .back ? travel : -travel
        let opacity: Double = state.visible ? Double(min(1, p * 2.4)) : 0
        let baseScale: CGFloat = reduce ? 1 : (0.86 + 0.14 * min(1, p / 0.45))
        let armedBoost: CGFloat = (state.armed && !reduce) ? 1.04 : 1.0

        ZStack(alignment: edgeAlignment) {
            Color.clear
            if state.visible || opacity > 0.001 {
                pill
                    .scaleEffect(baseScale * armedBoost)
                    .opacity(opacity)
                    .offset(x: offsetX)
                    .animation(reduce ? nil : Motion.quick, value: state.armed)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: edgeAlignment)
        .allowsHitTesting(false)
    }

    @ViewBuilder
    private var pill: some View {
        if state.title.isEmpty {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(state.armed ? Color.accentColor : Color.primary)
                .frame(width: 38, height: 38)
                .glassPanel(.circle)
        } else {
            HStack(spacing: 6) {
                if state.direction == .back {
                    Image(systemName: symbol)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(state.armed ? Color.accentColor : Color.primary)
                }
                Text(state.title)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(state.armed ? Color.primary : Color.ink2)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: 144, alignment: state.direction == .back ? .leading : .trailing)
                if state.direction == .forward {
                    Image(systemName: symbol)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(state.armed ? Color.accentColor : Color.primary)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 36)
            .glassPanel(.capsule)
        }
    }
}

/// Non-interactive AppKit overlay container that clips and hosts `MacSwipeIndicatorContent` above
/// both SwiftUI views and `WKWebView`s inside a column or media preview.
@MainActor
final class MacSwipeOverlayHost: NSView {
    let state = MacSwipeIndicatorState()
    private let hosting: NSHostingView<MacSwipeIndicatorContent>
    private var pulseTask: Task<Void, Never>?

    override init(frame: NSRect) {
        hosting = NSHostingView(rootView: MacSwipeIndicatorContent(state: state))
        super.init(frame: frame)
        wantsLayer = true
        clipsToBounds = true
        hosting.wantsLayer = true
        hosting.layer?.backgroundColor = NSColor.clear.cgColor
        hosting.translatesAutoresizingMaskIntoConstraints = true
        hosting.autoresizingMask = [.width, .height]
        hosting.frame = bounds
        addSubview(hosting)
        isHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func show(in parent: NSView, frame: NSRect, direction: SwipeDirection, title: String) {
        pulseTask?.cancel()
        pulseTask = nil
        if superview !== parent {
            removeFromSuperview()
            parent.addSubview(self, positioned: .above, relativeTo: nil)
        } else {
            parent.addSubview(self, positioned: .above, relativeTo: nil)
        }
        self.frame = frame
        hosting.frame = bounds
        state.direction = direction
        state.title = title
        state.armed = false
        state.progress = 0
        state.visible = true
        isHidden = false
    }

    func update(frame: NSRect? = nil, progress: CGFloat, armed: Bool) {
        if let frame, self.frame != frame {
            self.frame = frame
            hosting.frame = bounds
        }
        state.progress = progress
        state.armed = armed
    }

    func hide() {
        pulseTask?.cancel()
        pulseTask = nil
        state.visible = false
        state.progress = 0
        state.armed = false
        isHidden = true
        removeFromSuperview()
    }

    /// Brief visual confirmation pulse for discrete 3-finger `.swipe` events.
    func pulse(in parent: NSView, frame: NSRect, direction: SwipeDirection, title: String) {
        show(in: parent, frame: frame, direction: direction, title: title)
        state.progress = 0.85
        state.armed = true
        pulseTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(220))
            guard let self, !Task.isCancelled else { return }
            withAnimation(Motion.quick) {
                self.state.progress = 0
                self.state.visible = false
            }
            try? await Task.sleep(for: .milliseconds(180))
            guard !Task.isCancelled else { return }
            self.hide()
        }
    }
}

/// Per-window native macOS trackpad navigation controller:
/// - Tracks two-finger scroll-wheel swipes via `NSEvent.trackSwipeEvent` (respecting System Settings'
///   `NSEvent.isSwipeTrackingFromScrollEventsEnabled`) and three-finger `.swipe` events.
/// - Routes gestures independently to the Main Column (visited chats + Wiki/Runtime/Channels) or
///   Right Pane (Overview / Peer / File / Artifact / Webpage history), yielding to WebKit's own
///   back/forward gestures while a `.web` tab has history and taking over at its boundary.
/// - Strictly avoids stealing horizontal scrolls from code blocks, wide tables, KaTeX, Channels
///   graph/diagram, horizontal SwiftUI scroll strips, zoomed images/PDFs, composer, sidebar,
///   toolbar, and Remote Desktop.
/// - Updates `nav.keys.paneFocused` on pointer clicks so `⌘[` / `⌘]` follow whichever column the
///   user last worked in.
@MainActor
final class MacSwipeNavigationController {
    enum ColumnRegion: Equatable {
        case main
        case rightPane
    }

    private enum ProbeState {
        case notNeeded
        case pending
        case resolved(HorizontalScrollProbe)
    }

    private struct DecidingGesture {
        let gen: Int
        let region: ColumnRegion
        let regionFrame: NSRect
        let originInWindow: NSPoint
        let nativeProbe: HorizontalScrollProbe
        weak var webView: WKWebView?
        let startedAt: TimeInterval
        var motionStartedAt: TimeInterval?
        var accumX: CGFloat = 0
        var accumY: CGFloat = 0
        var webProbe: ProbeState
    }

    private enum GestureState {
        case idle
        case deciding(DecidingGesture)
        case tracking(ColumnRegion, SwipeDirection)
        case passthrough
    }

    weak var window: NSWindow?
    weak var nav: Nav?
    weak var model: AppModel?

    private weak var detailContainerAnchor: NSView?
    private weak var mainAnchor: NSView?
    private let overlay = MacSwipeOverlayHost(frame: .zero)
    private nonisolated(unsafe) var monitor: Any?

    private var state: GestureState = .idle
    private var gestureGen = 0
    private var suppressingMomentum = false
    private var suppressMomentumUntil: TimeInterval = 0

    init(window: NSWindow, nav: Nav, model: AppModel?) {
        self.window = window
        self.nav = nav
        self.model = model
        installMonitor()
    }

    deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }

    func tearDown() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        overlay.hide()
        overlay.removeFromSuperview()
        state = .idle
    }

    func update(nav: Nav, model: AppModel?) {
        self.nav = nav
        if let model { self.model = model }
    }

    func registerAnchor(_ view: NSView, region: MacSwipeRegionAnchor.Region) {
        switch region {
        case .detailContainer: detailContainerAnchor = view
        case .main: mainAnchor = view
        }
    }

    private func installMonitor() {
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel, .swipe, .leftMouseDown]) { [weak self] event in
            let consumed = MainActor.assumeIsolated {
                guard let self else { return false }
                return self.handle(event)
            }
            return consumed ? nil : event
        }
    }

    /// Returns true when the event was consumed and should not propagate further.
    private func handle(_ event: NSEvent) -> Bool {
        guard let window, let nav, event.window === window else { return false }

        switch event.type {
        case .leftMouseDown:
            handleMouseDown(event, window: window, nav: nav)
            return false
        case .swipe:
            return handleThreeFingerSwipe(event, window: window, nav: nav)
        case .scrollWheel:
            return handleScrollWheel(event, window: window, nav: nav)
        default:
            return false
        }
    }

    // MARK: Focus tracking on pointer click

    private func handleMouseDown(_ event: NSEvent, window: NSWindow, nav: Nav) {
        guard MacWindows.frontmostModal(for: window) == nil, nav.keys.palette == nil,
              !ModelPickerPresenter.hasShownPopover(in: window) else { return }
        guard let target = columnTarget(at: event.locationInWindow, in: window, nav: nav) else { return }
        let inRightPane = (target.region == .rightPane)
        if nav.keys.paneFocused != inRightPane {
            nav.keys.paneFocused = inRightPane
        }
        if inRightPane && nav.rootHost.webView.containsFirstResponder {
            window.makeFirstResponder(nil)
        }
    }

    // MARK: Three-finger swipe (.swipe)

    private func handleThreeFingerSwipe(_ event: NSEvent, window: NSWindow, nav: Nav) -> Bool {
        guard isEligibleWindow(window, nav: nav),
              let direction = SwipeNavigationPolicy.threeFingerDirection(deltaX: Double(event.deltaX), deltaY: Double(event.deltaY)),
              let target = columnTarget(at: event.locationInWindow, in: window, nav: nav) else {
            return false
        }
        let hit = hitView(at: event.locationInWindow, in: window)
        guard !isExcludedHitView(hit, region: target.region, nav: nav) else { return false }
        guard !webTabHandlesOwnHistory(region: target.region, direction: direction, nav: nav) else { return false }
        guard canNavigate(region: target.region, direction: direction, nav: nav) else { return false }
        let nativeProbe = nativeHorizontalScrollProbe(from: hit)
        guard nativeProbe.allowsSwipe(in: direction) else { return false }

        let title = destinationTitle(region: target.region, direction: direction, nav: nav)
        performNavigation(region: target.region, direction: direction, nav: nav)
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        if let contentView = window.contentView {
            let frameInContent = contentView.convert(target.frameInWindow, from: nil)
            overlay.pulse(in: contentView, frame: frameInContent, direction: direction, title: title)
        }
        return true
    }

    // MARK: Two-finger fluid swipe (.scrollWheel)

    private func handleScrollWheel(_ event: NSEvent, window: NSWindow, nav: Nav) -> Bool {
        let now = ProcessInfo.processInfo.systemUptime

        // While AppKit's `trackSwipeEvent` is driving the gesture, do not interfere or start another.
        if case .tracking = state {
            return false
        }

        // Absorb stray horizontal momentum right after a tracked swipe finishes so the destination
        // column does not jitter sideways, ending cleanly when momentum finishes or hits the cap.
        if !event.momentumPhase.isEmpty {
            if suppressingMomentum {
                let ended = event.momentumPhase == .ended || event.momentumPhase == .cancelled || now >= suppressMomentumUntil
                if ended { suppressingMomentum = false }
                if abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) {
                    return true
                }
            }
            return false
        }

        // Ignore non-trackpad scroll wheels, modified scrolls (⌘/⇧/⌥/⌃), or disabled System Setting.
        guard NSEvent.isSwipeTrackingFromScrollEventsEnabled,
              event.hasPreciseScrollingDeltas,
              event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty else {
            if event.phase == .ended || event.phase == .cancelled { state = .idle }
            return false
        }

        // Physical gesture termination resets deciding/passthrough state.
        if event.phase == .ended || event.phase == .cancelled {
            state = .idle
            return false
        }

        // New physical touch on the trackpad: resolve column, native scrollability, and fire async DOM probe.
        if event.phase == .began || event.phase == .mayBegin {
            suppressingMomentum = false
            // If `.mayBegin` just started a probe for this same touch sequence, preserve its probe result
            // while anchoring `motionStartedAt` to `.began` so resting fingers never eat the 45 ms wait.
            if event.phase == .began,
               case .deciding(var existing) = state,
               now - existing.startedAt < 0.5,
               hypot(event.locationInWindow.x - existing.originInWindow.x, event.locationInWindow.y - existing.originInWindow.y) < 12 {
                existing.motionStartedAt = now
                existing.accumX = event.scrollingDeltaX
                existing.accumY = event.scrollingDeltaY
                state = .deciding(existing)
                return false
            }
            guard isEligibleWindow(window, nav: nav),
                  let target = columnTarget(at: event.locationInWindow, in: window, nav: nav) else {
                state = .passthrough
                return false
            }
            let hit = hitView(at: event.locationInWindow, in: window)
            if isExcludedHitView(hit, region: target.region, nav: nav) {
                state = .passthrough
                return false
            }
            let canBack = canNavigate(region: target.region, direction: .back, nav: nav)
            let canForward = canNavigate(region: target.region, direction: .forward, nav: nav)
            guard canBack || canForward else {
                state = .passthrough
                return false
            }
            let (nativeProbe, webView) = inspectHitHierarchy(hit)
            if nativeProbe.blocksSwipe {
                state = .passthrough
                return false
            }

            gestureGen &+= 1
            let gen = gestureGen
            let probeState: ProbeState = webView != nil ? .pending : .notNeeded
            var deciding = DecidingGesture(
                gen: gen,
                region: target.region,
                regionFrame: target.frameInWindow,
                originInWindow: event.locationInWindow,
                nativeProbe: nativeProbe,
                webView: webView,
                startedAt: now,
                motionStartedAt: event.phase == .began ? now : nil,
                webProbe: probeState
            )
            if let webView {
                probeWebViewHorizontalScroll(webView, pointInWindow: event.locationInWindow, gen: gen)
            }
            deciding.accumX += event.scrollingDeltaX
            deciding.accumY += event.scrollingDeltaY
            state = .deciding(deciding)
            return false
        }

        guard event.phase == .changed else { return false }

        switch state {
        case .idle, .passthrough:
            return false
        case .tracking:
            return false
        case .deciding(var deciding):
            if deciding.motionStartedAt == nil {
                deciding.motionStartedAt = now
            }
            deciding.accumX += event.scrollingDeltaX
            deciding.accumY += event.scrollingDeltaY
            state = .deciding(deciding)

            let axis = SwipeNavigationPolicy.classify(
                accumX: Double(deciding.accumX),
                accumY: Double(deciding.accumY)
            )
            switch axis {
            case .vertical:
                state = .passthrough
                return false

            case .undecided:
                // When Forward navigation is available in a chat WebView, absorb tiny horizontal-leaning
                // pre-threshold left deltas so swipe-to-quote does not engage before Forward locks in,
                // unless the DOM probe already reported a horizontal scroller (code block / wide table).
                if deciding.accumX < 0,
                   abs(deciding.accumX) > abs(deciding.accumY) * 1.2,
                   deciding.webView is SwarmWebView,
                   canNavigate(region: deciding.region, direction: .forward, nav: nav),
                   !webTabHandlesOwnHistory(region: deciding.region, direction: .forward, nav: nav) {
                    if case .resolved(let dom) = deciding.webProbe, !dom.allowsSwipe(in: .forward) {
                        state = .passthrough
                        return false
                    }
                    return true
                }
                return false

            case .horizontal(let direction):
                let canNav = canNavigate(region: deciding.region, direction: direction, nav: nav)
                let webOwns = webTabHandlesOwnHistory(region: deciding.region, direction: direction, nav: nav)
                if !canNav || webOwns {
                    state = .passthrough
                    return false
                }

                // Wait briefly (up to 45 ms from motion start) for the WebKit DOM probe if still in flight.
                let domProbe: HorizontalScrollProbe
                switch deciding.webProbe {
                case .notNeeded:
                    domProbe = .free
                case .pending:
                    let motionOrigin = deciding.motionStartedAt ?? deciding.startedAt
                    if now - motionOrigin < 0.045 {
                        return true
                    }
                    // Conservative fallback: if WebContent did not answer in time, do not steal scroll.
                    state = .passthrough
                    return false
                case .resolved(let resolved):
                    domProbe = resolved
                }

                let combined = deciding.nativeProbe.merged(with: domProbe)
                guard SwipeNavigationPolicy.canStartSwipe(
                    swipeSettingEnabled: true,
                    direction: direction,
                    canNavigate: canNav,
                    horizontalProbe: combined,
                    webHandlesOwnHistory: webOwns,
                    isExcludedSurface: false
                ) else {
                    state = .passthrough
                    return false
                }

                beginTrackedSwipe(
                    event: event,
                    direction: direction,
                    deciding: deciding,
                    window: window,
                    nav: nav
                )
                return true
            }
        }
    }

    private func beginTrackedSwipe(
        event: NSEvent,
        direction: SwipeDirection,
        deciding: DecidingGesture,
        window: NSWindow,
        nav: Nav
    ) {
        if let swarmWeb = deciding.webView as? SwarmWebView {
            swarmWeb.resetTrackpadGesture()
        }

        state = .tracking(deciding.region, direction)
        let title = destinationTitle(region: deciding.region, direction: direction, nav: nav)
        let bounds = SwipeNavigationPolicy.dampenRange(for: direction)
        let contentView = window.contentView
        if let contentView {
            let frameInContent = contentView.convert(deciding.regionFrame, from: nil)
            overlay.show(in: contentView, frame: frameInContent, direction: direction, title: title)
        }

        let overlayHost = overlay
        var armed = false
        var cancelled = false
        var committed = false

        event.trackSwipeEvent(
            options: [.lockDirection, .clampGestureAmount],
            dampenAmountThresholdMin: CGFloat(bounds.min),
            max: CGFloat(bounds.max)
        ) { [weak self, weak nav, weak window] gestureAmount, phase, isComplete, _ in
            MainActor.assumeIsolated {
                guard let self else {
                    if isComplete { overlayHost.hide() }
                    return
                }
                let progress = SwipeNavigationPolicy.directionalProgress(
                    gestureAmount: Double(gestureAmount),
                    direction: direction
                )
                if phase == .cancelled {
                    cancelled = true
                }
                if phase == .began || phase == .changed {
                    let step = SwipeNavigationPolicy.hapticTransition(progress: progress, wasArmed: armed)
                    armed = step.armed
                    if step.fireHaptic {
                        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                    }
                }
                let updatedFrame: NSRect? = {
                    guard let window, let nav, let contentView = window.contentView,
                          let liveRect = self.liveFrame(for: deciding.region, in: window, nav: nav) else {
                        return nil
                    }
                    return contentView.convert(liveRect, from: nil)
                }()
                overlayHost.update(frame: updatedFrame, progress: CGFloat(progress), armed: armed && !cancelled)

                if !committed,
                   SwipeNavigationPolicy.shouldCommit(
                    phaseEnded: phase == .ended,
                    phaseCancelled: cancelled,
                    isComplete: isComplete,
                    gestureAmount: Double(gestureAmount),
                    direction: direction
                   ) {
                    committed = true
                    if !armed {
                        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                    }
                    if let nav {
                        self.performNavigation(region: deciding.region, direction: direction, nav: nav)
                    }
                    self.suppressingMomentum = true
                    self.suppressMomentumUntil = ProcessInfo.processInfo.systemUptime + 1.5
                }

                if isComplete {
                    overlayHost.hide()
                    self.state = .idle
                    self.suppressingMomentum = true
                    self.suppressMomentumUntil = ProcessInfo.processInfo.systemUptime + 1.5
                }
            }
        }
    }

    // MARK: Column & hit-test helpers

    private func isEligibleWindow(_ window: NSWindow, nav: Nav) -> Bool {
        guard MacWindows.frontmostModal(for: window) == nil,
              nav.keys.palette == nil,
              !ModelPickerPresenter.hasShownPopover(in: window) else {
            return false
        }
        return true
    }

    private func liveFrame(for region: ColumnRegion, in window: NSWindow, nav: Nav) -> NSRect? {
        let contentTop = window.contentLayoutRect.maxY
        guard let detailAnchor = detailContainerAnchor, detailAnchor.window === window else { return nil }
        var detailRect = detailAnchor.convert(detailAnchor.bounds, to: nil)
        guard detailRect.width > 1, detailRect.height > 1 else { return nil }
        detailRect.size.height = max(0, min(detailRect.maxY, contentTop) - detailRect.minY)
        let paneVisible = nav.split && nav.showPane && nav.active != nil && nav.page == nil
        guard paneVisible else {
            return region == .main ? detailRect : nil
        }
        if nav.paneCoversMain {
            return region == .rightPane ? detailRect : nil
        }
        if let mainAnchor, mainAnchor.window === window {
            var mainRect = mainAnchor.convert(mainAnchor.bounds, to: nil)
            mainRect.size.height = max(0, min(mainRect.maxY, contentTop) - mainRect.minY)
            if mainRect.width > 1 {
                switch region {
                case .main: return mainRect
                case .rightPane:
                    return NSRect(
                        x: mainRect.maxX,
                        y: detailRect.minY,
                        width: max(0, detailRect.maxX - mainRect.maxX),
                        height: detailRect.height
                    )
                }
            }
        }
        return region == .main ? detailRect : nil
    }

    private func columnTarget(at pointInWindow: NSPoint, in window: NSWindow, nav: Nav) -> (region: ColumnRegion, frameInWindow: NSRect)? {
        let contentTop = window.contentLayoutRect.maxY
        guard pointInWindow.y <= contentTop else { return nil }
        guard let detailAnchor = detailContainerAnchor, detailAnchor.window === window else { return nil }
        var detailRect = detailAnchor.convert(detailAnchor.bounds, to: nil)
        guard detailRect.width > 1, detailRect.height > 1 else { return nil }
        let clampedHeight = max(0, min(detailRect.maxY, contentTop) - detailRect.minY)
        detailRect.size.height = clampedHeight
        guard detailRect.contains(pointInWindow) else { return nil }

        let paneVisible = nav.split && nav.showPane && nav.active != nil && nav.page == nil
        guard paneVisible else {
            return (.main, detailRect)
        }
        if nav.paneCoversMain {
            return (.rightPane, detailRect)
        }
        if let mainAnchor, mainAnchor.window === window {
            var mainRect = mainAnchor.convert(mainAnchor.bounds, to: nil)
            mainRect.size.height = max(0, min(mainRect.maxY, contentTop) - mainRect.minY)
            if mainRect.width > 1 {
                if pointInWindow.x <= mainRect.maxX {
                    return (.main, mainRect)
                }
                let paneRect = NSRect(
                    x: mainRect.maxX,
                    y: detailRect.minY,
                    width: max(0, detailRect.maxX - mainRect.maxX),
                    height: detailRect.height
                )
                return (.rightPane, paneRect)
            }
        }
        return (.main, detailRect)
    }

    private func hitView(at pointInWindow: NSPoint, in window: NSWindow) -> NSView? {
        guard let contentView = window.contentView else { return nil }
        let pointInSuper = contentView.superview?.convert(pointInWindow, from: nil) ?? pointInWindow
        return contentView.hitTest(pointInSuper)
    }

    private func isExcludedHitView(_ hit: NSView?, region: ColumnRegion, nav: Nav) -> Bool {
        if region == .rightPane {
            if case .desktop = nav.pane { return true }
            if case .web(let id) = nav.pane, nav.webTabs[id]?.capturingRegion == true { return true }
            if case .file = nav.pane, nav.activeFileCapturingRegion { return true }
        }
        var cur = hit
        while let v = cur {
            if v is ComposerView || v is MacComposerTextView || v is PaneResizeHandle.HandleView || v is TitlebarBackground.DragView {
                return true
            }
            cur = v.superview
        }
        return false
    }

    private func nativeHorizontalScrollProbe(from hit: NSView?) -> HorizontalScrollProbe {
        inspectHitHierarchy(hit).0
    }

    private func inspectHitHierarchy(_ hit: NSView?) -> (HorizontalScrollProbe, WKWebView?) {
        var probe = HorizontalScrollProbe.free
        var cur = hit
        while let v = cur {
            if let webView = v as? WKWebView {
                return (probe, webView)
            }
            if let pdfView = v as? PDFView {
                let fit = pdfView.scaleFactorForSizeToFit
                if fit > 0, pdfView.scaleFactor > fit * 1.02 {
                    return (.blocked, nil)
                }
            }
            if let scroll = v as? NSScrollView {
                if scroll.magnification > 1.02 {
                    return (.blocked, nil)
                }
                if let doc = scroll.documentView {
                    let visible = scroll.documentVisibleRect
                    let docBounds = doc.bounds
                    if docBounds.width > visible.width + 1.5 {
                        if visible.minX > docBounds.minX + 1.5 { probe.canScrollLeft = true }
                        if visible.maxX < docBounds.maxX - 1.5 { probe.canScrollRight = true }
                    }
                }
            }
            cur = v.superview
        }
        return (probe, nil)
    }

    private func probeWebViewHorizontalScroll(_ webView: WKWebView, pointInWindow: NSPoint, gen: Int) {
        let local = webView.convert(pointInWindow, from: nil)
        let cssX = local.x
        let cssY = webView.isFlipped ? local.y : (webView.bounds.height - local.y)
        guard cssX.isFinite, cssY.isFinite else {
            resolveProbe(.free, gen: gen)
            return
        }
        let js = Self.horizontalScrollProbeJS(x: cssX, y: cssY)
        webView.evaluateJavaScript(js) { [weak self] result, error in
            MainActor.assumeIsolated {
                guard let self else { return }
                if error != nil {
                    self.resolveProbe(.free, gen: gen)
                    return
                }
                if let dict = result as? [String: Any] {
                    let probe = HorizontalScrollProbe(
                        canScrollLeft: (dict["l"] as? Bool) ?? false,
                        canScrollRight: (dict["r"] as? Bool) ?? false,
                        blocksSwipe: (dict["b"] as? Bool) ?? false
                    )
                    self.resolveProbe(probe, gen: gen)
                } else {
                    self.resolveProbe(.free, gen: gen)
                }
            }
        }
    }

    private func resolveProbe(_ probe: HorizontalScrollProbe, gen: Int) {
        guard case .deciding(var deciding) = state, deciding.gen == gen else { return }
        deciding.webProbe = .resolved(probe)
        state = .deciding(deciding)
    }

    private static func horizontalScrollProbeJS(x: CGFloat, y: CGFloat) -> String {
        """
        (function(x, y) {
          function inspectDoc(doc, px, py) {
            if (!doc || !doc.elementFromPoint) return { l: false, r: false, b: false };
            var el = doc.elementFromPoint(px, py);
            var l = false, r = false;
            if (el && el.tagName === "IFRAME") {
              try {
                var rect = el.getBoundingClientRect();
                var inner = inspectDoc(el.contentDocument, px - rect.left, py - rect.top);
                if (inner.b) return inner;
                l = l || inner.l;
                r = r || inner.r;
              } catch (e) {
                return { l: true, r: true, b: true };
              }
            }
            var cur = el && el.nodeType === 1 ? el : (el && el.parentElement);
            while (cur) {
              if (cur.id === "graph" || cur.id === "seqscroll" ||
                  (cur.matches && cur.matches("[data-no-swipe], input[type='range'], [role='slider']"))) {
                return { l: true, r: true, b: true };
              }
              var st = doc.defaultView && doc.defaultView.getComputedStyle(cur);
              var ox = st ? st.overflowX : "";
              if ((ox === "auto" || ox === "scroll" || ox === "overlay") && cur.scrollWidth > cur.clientWidth + 1) {
                if (cur.scrollLeft > 1) l = true;
                if (cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1) r = true;
                if (l && r) break;
              }
              cur = cur.parentElement;
            }
            var root = doc.scrollingElement || doc.documentElement;
            if (root && root.scrollWidth > root.clientWidth + 1) {
              var win = doc.defaultView;
              var rootOx = win ? win.getComputedStyle(root).overflowX : "";
              var bodyOx = (win && doc.body) ? win.getComputedStyle(doc.body).overflowX : "";
              var hidden = rootOx === "hidden" || rootOx === "clip" || bodyOx === "hidden" || bodyOx === "clip";
              if (!hidden) {
                if (root.scrollLeft > 1) l = true;
                if (root.scrollLeft + root.clientWidth < root.scrollWidth - 1) r = true;
              }
            }
            return { l: l, r: r, b: false };
          }
          return inspectDoc(document, \(Double(x)), \(Double(y)));
        })()
        """
    }

    // MARK: Navigation dispatch

    private func webTabHandlesOwnHistory(region: ColumnRegion, direction: SwipeDirection, nav: Nav) -> Bool {
        guard region == .rightPane else { return false }
        switch direction {
        case .back: return nav.canGoBackActiveWeb
        case .forward: return nav.canGoForwardActiveWeb
        }
    }

    private func canNavigate(region: ColumnRegion, direction: SwipeDirection, nav: Nav) -> Bool {
        switch (region, direction) {
        case (.main, .back): return nav.canGoBackMain
        case (.main, .forward): return nav.canGoForwardMain
        case (.rightPane, .back): return nav.canGoBackPane
        case (.rightPane, .forward): return nav.canGoForwardPane
        }
    }

    private func performNavigation(region: ColumnRegion, direction: SwipeDirection, nav: Nav) {
        switch (region, direction) {
        case (.main, .back):
            nav.keys.paneFocused = false
            nav.goBackMain(model: model)
        case (.main, .forward):
            nav.keys.paneFocused = false
            nav.goForwardMain(model: model)
        case (.rightPane, .back):
            nav.keys.paneFocused = true
            if nav.rootHost.webView.containsFirstResponder { window?.makeFirstResponder(nil) }
            nav.goBackPane()
        case (.rightPane, .forward):
            nav.keys.paneFocused = true
            if nav.rootHost.webView.containsFirstResponder { window?.makeFirstResponder(nil) }
            nav.goForwardPane()
        }
    }

    private func destinationTitle(region: ColumnRegion, direction: SwipeDirection, nav: Nav) -> String {
        switch (region, direction) {
        case (.main, .back): return nav.backMainTitle(model: model) ?? ""
        case (.main, .forward): return nav.forwardMainTitle(model: model) ?? ""
        case (.rightPane, .back): return nav.backPaneTitle(model: model) ?? ""
        case (.rightPane, .forward): return nav.forwardPaneTitle(model: model) ?? ""
        }
    }
}

/// Sheet-scoped macOS trackpad pager for `MediaPreviewSheet`. Survives sibling image swaps,
/// loading/error frames, and sheet resizes cleanly without leaking overlay views.
struct MacMediaSwipeHost: NSViewRepresentable {
    let canPrevious: Bool
    let canNext: Bool
    let onPrevious: @MainActor () -> Void
    let onNext: @MainActor () -> Void

    func makeNSView(context: Context) -> HostView {
        let view = HostView()
        view.update(canPrevious: canPrevious, canNext: canNext, onPrevious: onPrevious, onNext: onNext)
        return view
    }

    func updateNSView(_ view: HostView, context: Context) {
        view.update(canPrevious: canPrevious, canNext: canNext, onPrevious: onPrevious, onNext: onNext)
    }

    static func dismantleNSView(_ view: HostView, coordinator: ()) {
        view.tearDown()
    }

    @MainActor
    final class HostView: NSView {
        private var canPrevious = false
        private var canNext = false
        private var onPrevious: (@MainActor () -> Void)?
        private var onNext: (@MainActor () -> Void)?
        private let overlay = MacSwipeOverlayHost(frame: .zero)
        private nonisolated(unsafe) var monitor: Any?
        private var accumX: CGFloat = 0
        private var accumY: CGFloat = 0
        private var decided = false
        private var tracking = false
        private var suppressingMomentum = false
        private var suppressMomentumUntil: TimeInterval = 0

        deinit {
            if let monitor { NSEvent.removeMonitor(monitor) }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        func update(
            canPrevious: Bool,
            canNext: Bool,
            onPrevious: @escaping @MainActor () -> Void,
            onNext: @escaping @MainActor () -> Void
        ) {
            self.canPrevious = canPrevious
            self.canNext = canNext
            self.onPrevious = onPrevious
            self.onNext = onNext
        }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            super.viewWillMove(toWindow: newWindow)
            if newWindow == nil {
                tearDown()
            }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window != nil {
                installMonitorIfNeeded()
            } else {
                tearDown()
            }
        }

        func tearDown() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            overlay.hide()
            tracking = false
            suppressingMomentum = false
            reset()
        }

        private func installMonitorIfNeeded() {
            guard monitor == nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel, .swipe]) { [weak self] event in
                let consumed = MainActor.assumeIsolated {
                    guard let self else { return false }
                    return self.handle(event)
                }
                return consumed ? nil : event
            }
        }

        private func handle(_ event: NSEvent) -> Bool {
            guard let window, event.window === window else { return false }
            guard MacWindows.frontmostModal(for: window) == nil || MacWindows.frontmostModal(for: window) === window else {
                return false
            }
            guard canPrevious || canNext else { return false }
            // Yield when the cursor is over a zoomed image scroll view or zoomed PDF.
            if isZoomedUnderCursor(event, in: window) { return false }

            switch event.type {
            case .swipe:
                return handleThreeFingerSwipe(event, in: window)
            case .scrollWheel:
                return handleScrollWheel(event, in: window)
            default:
                return false
            }
        }

        private func isZoomedUnderCursor(_ event: NSEvent, in window: NSWindow) -> Bool {
            guard let contentView = window.contentView else { return false }
            let pointInSuper = contentView.superview?.convert(event.locationInWindow, from: nil) ?? event.locationInWindow
            var cur = contentView.hitTest(pointInSuper)
            while let v = cur {
                if let scroll = v as? NSScrollView, scroll.magnification > 1.02 { return true }
                if let pdfView = v as? PDFView {
                    let fit = pdfView.scaleFactorForSizeToFit
                    if fit > 0, pdfView.scaleFactor > fit * 1.02 { return true }
                }
                cur = v.superview
            }
            return false
        }

        private func handleScrollWheel(_ event: NSEvent, in window: NSWindow) -> Bool {
            let now = ProcessInfo.processInfo.systemUptime
            // Must return false (pass event through) while AppKit's trackSwipeEvent owns the stream.
            if tracking { return false }
            if !event.momentumPhase.isEmpty {
                if suppressingMomentum {
                    let ended = event.momentumPhase == .ended || event.momentumPhase == .cancelled || now >= suppressMomentumUntil
                    if ended { suppressingMomentum = false }
                    if abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) { return true }
                }
                return false
            }
            guard NSEvent.isSwipeTrackingFromScrollEventsEnabled,
                  event.hasPreciseScrollingDeltas,
                  event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty else {
                return false
            }
            if event.phase == .ended || event.phase == .cancelled {
                reset()
                return false
            }
            if event.phase == .began || event.phase == .mayBegin {
                suppressingMomentum = false
                reset()
                return false
            }
            guard event.phase == .changed, !decided else { return false }

            accumX += event.scrollingDeltaX
            accumY += event.scrollingDeltaY
            let axis = SwipeNavigationPolicy.classify(accumX: Double(accumX), accumY: Double(accumY))
            switch axis {
            case .undecided:
                return false
            case .vertical:
                decided = true
                return false
            case .horizontal(let direction):
                decided = true
                let allowed = (direction == .back && canPrevious) || (direction == .forward && canNext)
                guard allowed, let contentView = window.contentView else { return false }

                tracking = true
                let bounds = SwipeNavigationPolicy.dampenRange(for: direction)
                let overlayHost = overlay
                overlayHost.show(in: contentView, frame: contentView.bounds, direction: direction, title: "")

                var armed = false
                var cancelled = false
                var committed = false
                event.trackSwipeEvent(
                    options: [.lockDirection, .clampGestureAmount],
                    dampenAmountThresholdMin: CGFloat(bounds.min),
                    max: CGFloat(bounds.max)
                ) { [weak self, weak window] gestureAmount, phase, isComplete, _ in
                    MainActor.assumeIsolated {
                        guard let self else {
                            if isComplete { overlayHost.hide() }
                            return
                        }
                        let progress = SwipeNavigationPolicy.directionalProgress(
                            gestureAmount: Double(gestureAmount),
                            direction: direction
                        )
                        if phase == .cancelled { cancelled = true }
                        if phase == .began || phase == .changed {
                            let step = SwipeNavigationPolicy.hapticTransition(progress: progress, wasArmed: armed)
                            armed = step.armed
                            if step.fireHaptic {
                                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                            }
                        }
                        overlayHost.update(
                            frame: window?.contentView?.bounds,
                            progress: CGFloat(progress),
                            armed: armed && !cancelled
                        )
                        if !committed,
                           SwipeNavigationPolicy.shouldCommit(
                            phaseEnded: phase == .ended,
                            phaseCancelled: cancelled,
                            isComplete: isComplete,
                            gestureAmount: Double(gestureAmount),
                            direction: direction
                           ) {
                            committed = true
                            if !armed {
                                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                            }
                            if direction == .back { self.onPrevious?() } else { self.onNext?() }
                            self.suppressingMomentum = true
                            self.suppressMomentumUntil = ProcessInfo.processInfo.systemUptime + 1.5
                        }
                        if isComplete {
                            overlayHost.hide()
                            self.tracking = false
                            self.reset()
                            self.suppressingMomentum = true
                            self.suppressMomentumUntil = ProcessInfo.processInfo.systemUptime + 1.5
                        }
                    }
                }
                return true
            }
        }

        private func handleThreeFingerSwipe(_ event: NSEvent, in window: NSWindow) -> Bool {
            guard let direction = SwipeNavigationPolicy.threeFingerDirection(deltaX: Double(event.deltaX), deltaY: Double(event.deltaY)) else {
                return false
            }
            let allowed = (direction == .back && canPrevious) || (direction == .forward && canNext)
            guard allowed, let contentView = window.contentView else { return false }
            if direction == .back { onPrevious?() } else { onNext?() }
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
            overlay.pulse(in: contentView, frame: contentView.bounds, direction: direction, title: "")
            return true
        }

        private func reset() {
            accumX = 0
            accumY = 0
            decided = false
        }
    }
}
#endif
