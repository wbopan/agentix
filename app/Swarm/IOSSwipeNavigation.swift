#if os(iOS)
import AgentixCore
import PDFKit
import SwiftUI
import UIKit
import WebKit

// MARK: - Liquid Glass Edge Swipe Indicator (shared by trackpad back/forward, pane edge-back, and media paging)

@Observable @MainActor
final class IOSSwipeIndicatorState {
    var visible = false
    var direction: SwipeDirection = .back
    var progress: CGFloat = 0
    var armed = false
    var title = ""
}

private struct IOSSwipeIndicatorContent: View {
    let state: IOSSwipeIndicatorState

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

/// Non-interactive UIKit overlay that hosts `IOSSwipeIndicatorContent` above SwiftUI and WKWebView columns.
@MainActor
final class IOSSwipeOverlayHost: UIView {
    let state = IOSSwipeIndicatorState()
    private let hosting: UIHostingController<IOSSwipeIndicatorContent>

    override init(frame: CGRect) {
        hosting = UIHostingController(rootView: IOSSwipeIndicatorContent(state: state))
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        clipsToBounds = true
        isUserInteractionEnabled = false
        hosting.view.backgroundColor = .clear
        hosting.view.isOpaque = false
        hosting.view.isUserInteractionEnabled = false
        hosting.safeAreaRegions = []
        hosting.view.frame = bounds
        hosting.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(hosting.view)
        isHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

    func show(in parent: UIView, frame: CGRect, direction: SwipeDirection, title: String) {
        if superview !== parent {
            removeFromSuperview()
            parent.addSubview(self)
        } else {
            parent.bringSubviewToFront(self)
        }
        self.frame = frame
        hosting.view.frame = bounds
        state.direction = direction
        state.title = title
        state.armed = false
        state.progress = 0
        state.visible = true
        isHidden = false
    }

    func update(frame: CGRect? = nil, progress: CGFloat, armed: Bool) {
        if let frame, self.frame != frame {
            self.frame = frame
            hosting.view.frame = bounds
        }
        state.progress = progress
        state.armed = armed
    }

    func hide() {
        state.visible = false
        state.progress = 0
        state.armed = false
        isHidden = true
        removeFromSuperview()
    }
}

// MARK: - Shared UIKit Horizontal Scroll & Exclusion Probing

@MainActor
private enum IOSSwipeProbes {
    static func inspectHierarchy(from hit: UIView?) -> HorizontalScrollProbe {
        var probe = HorizontalScrollProbe.free
        var cur = hit
        while let v = cur {
            if let pdf = v as? PDFView {
                let fit = pdf.scaleFactorForSizeToFit
                if fit > 0, pdf.scaleFactor > fit * 1.02 {
                    return .blocked
                }
            }
            if let scroll = v as? UIScrollView {
                if scroll.zoomScale > 1.02 {
                    return .blocked
                }
                if scroll.isScrollEnabled, scroll.contentSize.width > scroll.bounds.width + 1.5 {
                    let inset = scroll.adjustedContentInset
                    if scroll.contentOffset.x > -inset.left + 1.5 {
                        probe.canScrollLeft = true
                    }
                    if scroll.contentOffset.x + scroll.bounds.width < scroll.contentSize.width + inset.right - 1.5 {
                        probe.canScrollRight = true
                    }
                }
            }
            cur = v.superview
        }
        return probe
    }

    static func isInteractiveControl(_ hit: UIView?) -> Bool {
        var cur = hit
        while let v = cur {
            if v is ComposerView || v is ResizeHandleUIView || v is RegionCaptureUIView
                || v is UISegmentedControl || v is UISlider || v is UITextView || v is UITextField {
                return true
            }
            cur = v.superview
        }
        return false
    }

    static func hasPresentedModal(in window: UIWindow, nav: Nav, model: AppModel?) -> Bool {
        if nav.keys.palette != nil || nav.keys.picking != nil || nav.keys.renaming != nil
            || nav.keys.archiveError != nil || nav.keys.dismissPreview != nil {
            return true
        }
        if let model, model.showSettings || model.bugDraft != nil || model.actionError != nil {
            return true
        }
        if let root = window.rootViewController, root.presentedViewController != nil {
            return true
        }
        return false
    }
}

// MARK: - Per-Window iPadOS Trackpad Two-Finger Back/Forward Controller

/// Anchors the geometry of `.detailContainer` (`SplitDetail`) and `.main` (`Detail`) on iPadOS
/// so `IOSTrackpadSwipeController` can route continuous two-finger Magic Trackpad swipes to the
/// right column without disturbing SwiftUI layouts or `WKWebView` safe areas.
struct IOSSwipeRegionAnchor: UIViewRepresentable {
    enum Region {
        case detailContainer
        case main
    }

    let region: Region
    let nav: Nav
    let model: AppModel

    func makeUIView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.region = region
        view.nav = nav
        view.model = model
        return view
    }

    func updateUIView(_ view: AnchorView, context: Context) {
        view.region = region
        view.nav = nav
        view.model = model
        view.registerIfAttached()
    }

    static func dismantleUIView(_ view: AnchorView, coordinator: ()) {
        view.unregister()
    }

    final class AnchorView: UIView {
        var region: Region = .main
        weak var nav: Nav?
        weak var model: AppModel?
        private weak var registeredWindow: UIWindow?

        override init(frame: CGRect) {
            super.init(frame: frame)
            backgroundColor = .clear
            isOpaque = false
            isUserInteractionEnabled = false
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil {
                registerIfAttached()
            } else {
                unregister()
            }
        }

        func registerIfAttached() {
            guard let window, let nav else { return }
            if let prev = registeredWindow, prev !== window {
                IOSWindowSwipeRegistry.unregister(self, region: region, from: prev)
            }
            registeredWindow = window
            IOSWindowSwipeRegistry.register(self, region: region, nav: nav, model: model, in: window)
        }

        func unregister() {
            if let prev = registeredWindow {
                IOSWindowSwipeRegistry.unregister(self, region: region, from: prev)
            }
            registeredWindow = nil
        }
    }
}

@MainActor
private enum IOSWindowSwipeRegistry {
    private static var controllers = NSMapTable<UIWindow, IOSTrackpadSwipeController>.weakToStrongObjects()

    static func register(
        _ view: UIView,
        region: IOSSwipeRegionAnchor.Region,
        nav: Nav,
        model: AppModel?,
        in window: UIWindow
    ) {
        let controller: IOSTrackpadSwipeController
        if let existing = controllers.object(forKey: window) {
            existing.update(nav: nav, model: model)
            controller = existing
        } else {
            let created = IOSTrackpadSwipeController(window: window, nav: nav, model: model)
            controllers.setObject(created, forKey: window)
            controller = created
        }
        controller.registerAnchor(view, region: region)
    }

    static func unregister(_ view: UIView, region: IOSSwipeRegionAnchor.Region, from window: UIWindow) {
        guard let controller = controllers.object(forKey: window) else { return }
        controller.unregisterAnchor(view, region: region)
        if !controller.hasAnchors {
            controller.tearDown()
            controllers.removeObject(forKey: window)
        }
    }
}

/// Per-window iPadOS trackpad navigation controller:
/// - Listens exclusively to continuous indirect trackpad scroll pans (`allowedTouchTypes = []`,
///   `allowedScrollTypesMask = .continuous`), never intercepting direct touch gestures.
/// - Routes back/forward independently to the main column (`mainHistory`) or split right pane
///   (`paneHistories`), yielding to WebKit's own back/forward history while available and taking
///   over at the boundary.
/// - Shows the Liquid Glass edge chevron pill + destination title and fires `Haptics.threshold()`.
/// - Syncs `nav.keys.paneFocused` when clicking/tapping in the main column vs right pane so
///   `⌘[` / `⌘]` follow the active column just like macOS.
@MainActor
final class IOSTrackpadSwipeController: NSObject, UIGestureRecognizerDelegate {
    private enum ColumnRegion {
        case main
        case rightPane
    }

    weak var window: UIWindow?
    weak var nav: Nav?
    weak var model: AppModel?

    private weak var detailContainerAnchor: UIView?
    private weak var mainAnchor: UIView?

    private let overlay = IOSSwipeOverlayHost(frame: .zero)
    private lazy var pan: UIPanGestureRecognizer = {
        let g = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
        g.allowedTouchTypes = []
        g.allowedScrollTypesMask = .continuous
        g.cancelsTouchesInView = false
        g.delaysTouchesBegan = false
        g.delegate = self
        return g
    }()

    private lazy var focusTap: UITapGestureRecognizer = {
        let g = UITapGestureRecognizer(target: self, action: #selector(handleFocusTap(_:)))
        g.cancelsTouchesInView = false
        g.delaysTouchesBegan = false
        g.delaysTouchesEnded = false
        g.delegate = self
        return g
    }()

    private var activeRegion: ColumnRegion?
    private var activeDirection: SwipeDirection?
    private var armed = false

    init(window: UIWindow, nav: Nav, model: AppModel?) {
        self.window = window
        self.nav = nav
        self.model = model
        super.init()
        window.addGestureRecognizer(pan)
        window.addGestureRecognizer(focusTap)
    }

    var hasAnchors: Bool {
        detailContainerAnchor != nil || mainAnchor != nil
    }

    func update(nav: Nav, model: AppModel?) {
        self.nav = nav
        if let model { self.model = model }
    }

    func registerAnchor(_ view: UIView, region: IOSSwipeRegionAnchor.Region) {
        switch region {
        case .detailContainer: detailContainerAnchor = view
        case .main: mainAnchor = view
        }
    }

    func unregisterAnchor(_ view: UIView, region: IOSSwipeRegionAnchor.Region) {
        switch region {
        case .detailContainer:
            if detailContainerAnchor === view { detailContainerAnchor = nil }
        case .main:
            if mainAnchor === view { mainAnchor = nil }
        }
    }

    func tearDown() {
        window?.removeGestureRecognizer(pan)
        window?.removeGestureRecognizer(focusTap)
        overlay.hide()
        activeRegion = nil
        activeDirection = nil
        armed = false
    }

    // MARK: Focus sync (mirrors macOS handleMouseDown)

    @objc private func handleFocusTap(_ gesture: UITapGestureRecognizer) {
        guard gesture.state == .ended, let window, let nav else { return }
        guard nav.split, !IOSSwipeProbes.hasPresentedModal(in: window, nav: nav, model: model) else { return }
        let point = gesture.location(in: window)
        guard let target = columnTarget(at: point, in: window, nav: nav) else { return }
        let inRightPane = (target.region == .rightPane)
        if nav.keys.paneFocused != inRightPane {
            nav.keys.paneFocused = inRightPane
        }
    }

    // MARK: UIGestureRecognizerDelegate

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer === focusTap { return true }
        return false
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === pan else { return false }
        guard let otherPan = otherGestureRecognizer as? UIPanGestureRecognizer,
              let scroll = otherPan.view as? UIScrollView else { return false }
        // Only hold back vertical-only scroll views so horizontal code blocks / wide tables /
        // zoomed media scroll immediately without waiting on our horizontal-axis check.
        return scroll.zoomScale <= 1.02 && scroll.contentSize.width <= scroll.bounds.width + 1.5
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === focusTap { return true }
        guard gestureRecognizer === pan, let window, let nav else { return false }
        guard nav.split, !IOSSwipeProbes.hasPresentedModal(in: window, nav: nav, model: model) else { return false }

        let v = pan.velocity(in: window)
        let t = pan.translation(in: window)
        let dx = abs(t.x) >= 4 ? Double(t.x) : Double(v.x)
        let dy = abs(t.y) >= 4 ? Double(t.y) : Double(v.y)
        guard case .horizontal(let direction) = SwipeNavigationPolicy.classify(
            accumX: dx,
            accumY: dy,
            horizontalThreshold: 4.0,
            verticalLockThreshold: 6.0,
            axisRatio: 1.5
        ) else {
            return false
        }

        let point = pan.location(in: window)
        guard let target = columnTarget(at: point, in: window, nav: nav) else { return false }
        let hit = window.hitTest(point, with: nil)
        guard !isExcludedSurface(hit: hit, region: target.region, nav: nav) else { return false }

        let canNav = canNavigate(region: target.region, direction: direction, nav: nav)
        let webOwns = webTabHandlesOwnHistory(region: target.region, direction: direction, nav: nav)
        let probe = IOSSwipeProbes.inspectHierarchy(from: hit)
        guard SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true,
            direction: direction,
            canNavigate: canNav,
            horizontalProbe: probe,
            webHandlesOwnHistory: webOwns,
            isExcludedSurface: false
        ) else {
            return false
        }

        activeRegion = target.region
        activeDirection = direction
        armed = false
        return true
    }

    // MARK: Pan tracking

    @objc private func handlePan(_ gesture: UIPanGestureRecognizer) {
        guard let window, let nav, let region = activeRegion, let direction = activeDirection else {
            overlay.hide()
            return
        }
        let tx = gesture.translation(in: window).x
        let vx = gesture.velocity(in: window).x

        switch gesture.state {
        case .began:
            Haptics.prepareGesture()
            let frame = liveFrame(for: region, in: window, nav: nav) ?? window.bounds
            let title = destinationTitle(region: region, direction: direction, nav: nav)
            overlay.show(in: window, frame: frame, direction: direction, title: title)
            updateProgress(tx: tx, region: region, direction: direction, window: window, nav: nav)

        case .changed:
            updateProgress(tx: tx, region: region, direction: direction, window: window, nav: nav)

        case .ended:
            let committed = IOSTrackpadSwipePolicy.shouldCommitPan(
                translationX: Double(tx),
                velocityX: Double(vx),
                direction: direction
            )
            if committed {
                if !armed { Haptics.threshold() }
                performNavigation(region: region, direction: direction, nav: nav)
            }
            resetGesture()

        case .cancelled, .failed:
            resetGesture()

        default:
            break
        }
    }

    private func updateProgress(
        tx: CGFloat,
        region: ColumnRegion,
        direction: SwipeDirection,
        window: UIWindow,
        nav: Nav
    ) {
        let progress = IOSTrackpadSwipePolicy.panProgress(translationX: Double(tx), direction: direction)
        let step = SwipeNavigationPolicy.hapticTransition(progress: progress, wasArmed: armed)
        armed = step.armed
        if step.fireHaptic {
            Haptics.threshold()
        }
        let frame = liveFrame(for: region, in: window, nav: nav)
        overlay.update(frame: frame, progress: CGFloat(progress), armed: armed)
    }

    private func resetGesture() {
        overlay.hide()
        activeRegion = nil
        activeDirection = nil
        armed = false
    }

    // MARK: Geometry & routing

    private func liveFrame(for region: ColumnRegion, in window: UIWindow, nav: Nav) -> CGRect? {
        guard let detailAnchor = detailContainerAnchor, detailAnchor.window === window else { return nil }
        let detailRect = detailAnchor.convert(detailAnchor.bounds, to: window)
        guard detailRect.width > 1, detailRect.height > 1 else { return nil }

        let paneVisible = nav.split && nav.showPane && nav.active != nil && nav.page == nil
        guard paneVisible else {
            return region == .main ? mainColumnRect(in: window, fallback: detailRect) : nil
        }
        if nav.paneCoversMain {
            return region == .rightPane ? detailRect : nil
        }
        if let mainRect = mainColumnRect(in: window, fallback: nil), mainRect.width > 1 {
            switch region {
            case .main:
                return mainRect
            case .rightPane:
                let x = mainRect.maxX
                return CGRect(x: x, y: detailRect.minY, width: max(0, detailRect.maxX - x), height: detailRect.height)
            }
        }
        return region == .main ? detailRect : nil
    }

    private func mainColumnRect(in window: UIWindow, fallback: CGRect?) -> CGRect? {
        if let mainAnchor, mainAnchor.window === window {
            let rect = mainAnchor.convert(mainAnchor.bounds, to: window)
            if rect.width > 1, rect.height > 1 { return rect }
        }
        return fallback
    }

    private func columnTarget(at point: CGPoint, in window: UIWindow, nav: Nav) -> (region: ColumnRegion, frame: CGRect)? {
        // Stay clear of top status / navigation bar chrome.
        let topExclude = max(window.safeAreaInsets.top, 20) + 44
        guard point.y >= topExclude else { return nil }

        if let rightFrame = liveFrame(for: .rightPane, in: window, nav: nav), rightFrame.contains(point) {
            return (.rightPane, rightFrame)
        }
        if let mainFrame = liveFrame(for: .main, in: window, nav: nav), mainFrame.contains(point) {
            return (.main, mainFrame)
        }
        return nil
    }

    private func isExcludedSurface(hit: UIView?, region: ColumnRegion, nav: Nav) -> Bool {
        if IOSSwipeProbes.isInteractiveControl(hit) { return true }
        if region == .main && nav.page == .channels { return true }
        if region == .rightPane {
            if case .desktop = nav.pane { return true }
            if case .web(let id) = nav.pane, nav.webTabs[id]?.capturingRegion == true { return true }
            if case .file = nav.pane, nav.activeFileCapturingRegion { return true }
        }
        return false
    }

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

    private func destinationTitle(region: ColumnRegion, direction: SwipeDirection, nav: Nav) -> String {
        switch (region, direction) {
        case (.main, .back): return nav.backMainTitle(model: model) ?? ""
        case (.main, .forward): return nav.forwardMainTitle(model: model) ?? ""
        case (.rightPane, .back): return nav.backPaneTitle(model: model) ?? ""
        case (.rightPane, .forward): return nav.forwardPaneTitle(model: model) ?? ""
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
            nav.goBackPane()
        case (.rightPane, .forward):
            nav.keys.paneFocused = true
            nav.goForwardPane()
        }
    }
}

// MARK: - Split Right-Pane Leading-Edge Touch Swipe-Back

/// Direct-touch leading-edge swipe-back for side-by-side split right-pane subpages (files,
/// archive members, artifacts, peer threads, and web tabs at history boundary) on iPadOS.
struct IOSPaneEdgeBackGesture: UIGestureRecognizerRepresentable {
    let enabled: Bool
    let isExcludedSurface: Bool
    let nav: Nav
    let model: AppModel

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator(nav: nav, model: model)
    }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.isEnabled = enabled
        pan.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.delegate = context.coordinator
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.enabled = enabled
        context.coordinator.isExcludedSurface = isExcludedSurface
        context.coordinator.nav = nav
        context.coordinator.model = model
        if recognizer.isEnabled != enabled { recognizer.isEnabled = enabled }
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.handle(recognizer)
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var enabled = true
        var isExcludedSurface = false
        weak var nav: Nav?
        weak var model: AppModel?

        private let overlay = IOSSwipeOverlayHost(frame: .zero)
        private var touchStart: CGPoint?
        private var horizontalProbe = HorizontalScrollProbe.free
        private var armed = false

        init(nav: Nav, model: AppModel) {
            self.nav = nav
            self.model = model
        }

        private func allowsStart(in view: UIView, startX: CGFloat, startY: CGFloat) -> Bool {
            guard enabled, let nav else { return false }
            return IOSTrackpadSwipePolicy.allowsPaneEdgeBack(
                startX: Double(startX),
                startY: Double(startY),
                containerHeight: Double(view.bounds.height),
                canGoBackPane: nav.canGoBackPane,
                webHandlesOwnHistory: nav.canGoBackActiveWeb,
                isExcludedSurface: isExcludedSurface,
                horizontalProbe: horizontalProbe
            )
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard enabled, !DrawerPanGesture.voiceHoldActive else { return false }
            guard !IOSSwipeProbes.isInteractiveControl(touch.view) else { return false }
            horizontalProbe = IOSSwipeProbes.inspectHierarchy(from: touch.view)
            touchStart = gestureRecognizer.view.map { touch.location(in: $0) }
            return true
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer,
                  let view = pan.view else { return false }
            let v = pan.velocity(in: view)
            guard v.x > 0, abs(v.x) > abs(v.y) * 1.5 else { return false }
            let loc = pan.location(in: view)
            let t = pan.translation(in: view)
            let startX = touchStart?.x ?? (loc.x - t.x)
            let startY = touchStart?.y ?? (loc.y - t.y)
            return allowsStart(in: view, startX: startX, startY: startY)
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            false
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            guard otherGestureRecognizer is UIPanGestureRecognizer,
                  let view = gestureRecognizer.view,
                  let start = touchStart else { return false }
            return allowsStart(in: view, startX: start.x, startY: start.y)
        }

        func handle(_ pan: UIPanGestureRecognizer) {
            guard let view = pan.view, let nav else {
                overlay.hide()
                armed = false
                return
            }
            let tx = pan.translation(in: view).x
            let vx = pan.velocity(in: view).x

            switch pan.state {
            case .began:
                armed = false
                Haptics.prepareGesture()
                dismissKeyboard()
                let title = nav.backPaneTitle(model: model) ?? ""
                overlay.show(in: view, frame: view.bounds, direction: .back, title: title)
                updateProgress(tx: tx, view: view)

            case .changed:
                updateProgress(tx: tx, view: view)

            case .ended:
                let committed = IOSTrackpadSwipePolicy.shouldCommitPan(
                    translationX: Double(tx),
                    velocityX: Double(vx),
                    direction: .back,
                    commitDistance: 68.0
                )
                if committed {
                    if !armed { Haptics.threshold() }
                    nav.keys.paneFocused = true
                    nav.goBackPane()
                }
                overlay.hide()
                armed = false
                touchStart = nil

            case .cancelled, .failed:
                overlay.hide()
                armed = false
                touchStart = nil

            default:
                break
            }
        }

        private func updateProgress(tx: CGFloat, view: UIView) {
            let progress = IOSTrackpadSwipePolicy.panProgress(
                translationX: Double(tx),
                direction: .back,
                fullTravel: 160.0
            )
            let step = SwipeNavigationPolicy.hapticTransition(progress: progress, wasArmed: armed)
            armed = step.armed
            if step.fireHaptic {
                Haptics.threshold()
            }
            overlay.update(frame: view.bounds, progress: CGFloat(progress), armed: armed)
        }
    }
}

// MARK: - MediaPreviewSheet iPadOS Trackpad Paging

/// Sheet-scoped continuous trackpad pager for `MediaPreviewSheet` on iPadOS (mirrors `MacMediaSwipeHost`).
struct IOSMediaTrackpadSwipeHost: UIViewRepresentable {
    let canPrevious: Bool
    let canNext: Bool
    let onPrevious: @MainActor () -> Void
    let onNext: @MainActor () -> Void

    func makeUIView(context: Context) -> HostView {
        let view = HostView()
        view.update(canPrevious: canPrevious, canNext: canNext, onPrevious: onPrevious, onNext: onNext)
        return view
    }

    func updateUIView(_ view: HostView, context: Context) {
        view.update(canPrevious: canPrevious, canNext: canNext, onPrevious: onPrevious, onNext: onNext)
    }

    static func dismantleUIView(_ view: HostView, coordinator: ()) {
        view.tearDown()
    }

    @MainActor
    final class HostView: UIView, UIGestureRecognizerDelegate {
        private var canPrevious = false
        private var canNext = false
        private var onPrevious: (@MainActor () -> Void)?
        private var onNext: (@MainActor () -> Void)?
        private weak var installedWindow: UIWindow?
        private let overlay = IOSSwipeOverlayHost(frame: .zero)
        private var activeDirection: SwipeDirection?
        private var armed = false

        private lazy var pan: UIPanGestureRecognizer = {
            let g = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
            g.allowedTouchTypes = []
            g.allowedScrollTypesMask = .continuous
            g.cancelsTouchesInView = false
            g.delegate = self
            return g
        }()

        override init(frame: CGRect) {
            super.init(frame: frame)
            backgroundColor = .clear
            isOpaque = false
            isUserInteractionEnabled = false
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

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

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let window {
                if installedWindow !== window {
                    installedWindow?.removeGestureRecognizer(pan)
                    window.addGestureRecognizer(pan)
                    installedWindow = window
                }
            } else {
                tearDown()
            }
        }

        func tearDown() {
            installedWindow?.removeGestureRecognizer(pan)
            installedWindow = nil
            overlay.hide()
            activeDirection = nil
            armed = false
        }

        override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard gestureRecognizer === pan else { return super.gestureRecognizerShouldBegin(gestureRecognizer) }
            guard let window, (canPrevious || canNext) else { return false }
            let point = pan.location(in: window)
            let local = convert(point, from: window)
            guard bounds.contains(local) else { return false }

            // Yield when the pointer is over a zoomed image scroll view.
            let hit = window.hitTest(point, with: nil)
            let probe = IOSSwipeProbes.inspectHierarchy(from: hit)
            guard !probe.blocksSwipe else { return false }

            let v = pan.velocity(in: window)
            let t = pan.translation(in: window)
            let dx = abs(t.x) >= 4 ? Double(t.x) : Double(v.x)
            let dy = abs(t.y) >= 4 ? Double(t.y) : Double(v.y)
            guard case .horizontal(let direction) = SwipeNavigationPolicy.classify(
                accumX: dx,
                accumY: dy,
                horizontalThreshold: 4.0,
                verticalLockThreshold: 6.0,
                axisRatio: 1.5
            ) else {
                return false
            }
            if direction == .back && !canPrevious { return false }
            if direction == .forward && !canNext { return false }
            activeDirection = direction
            armed = false
            return true
        }

        @objc private func handlePan(_ gesture: UIPanGestureRecognizer) {
            guard let window, let direction = activeDirection else {
                overlay.hide()
                return
            }
            let tx = gesture.translation(in: window).x
            let vx = gesture.velocity(in: window).x
            let hostFrame = convert(bounds, to: window)

            switch gesture.state {
            case .began:
                Haptics.prepareGesture()
                overlay.show(in: window, frame: hostFrame, direction: direction, title: "")
                updateProgress(tx: tx, frame: hostFrame, direction: direction)

            case .changed:
                updateProgress(tx: tx, frame: hostFrame, direction: direction)

            case .ended:
                let committed = IOSTrackpadSwipePolicy.shouldCommitPan(
                    translationX: Double(tx),
                    velocityX: Double(vx),
                    direction: direction
                )
                if committed {
                    if !armed { Haptics.threshold() }
                    if direction == .back { onPrevious?() } else { onNext?() }
                }
                overlay.hide()
                activeDirection = nil
                armed = false

            case .cancelled, .failed:
                overlay.hide()
                activeDirection = nil
                armed = false

            default:
                break
            }
        }

        private func updateProgress(tx: CGFloat, frame: CGRect, direction: SwipeDirection) {
            let progress = IOSTrackpadSwipePolicy.panProgress(translationX: Double(tx), direction: direction)
            let step = SwipeNavigationPolicy.hapticTransition(progress: progress, wasArmed: armed)
            armed = step.armed
            if step.fireHaptic { Haptics.threshold() }
            overlay.update(frame: frame, progress: CGFloat(progress), armed: armed)
        }
    }
}
#endif
