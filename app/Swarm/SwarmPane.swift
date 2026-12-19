import AgentixCore
import SwiftUI

// iPad and Mac: a two-level right pane beside any conversation.
// Level 1 is native SwiftUI `PaneOverviewView` (Progress -> Artifacts -> Threads -> Webpages/Remote Desktop, optional sections omitted when empty).
// Level 2 is the selected subpage (Peer Agent, Webpage, Artifact, File, or Remote Desktop) under a
// single-row floating Safari-style top bar (`PaneSafariBar`).
//
// Hard rule: never apply `.clipped` to `SwarmPane` (zeros iPad WKWebView bottom safe area).

/// The detail column: the conversation, and beside it the right pane whenever any conversation is active.
/// When the window is too narrow for both (< 760 pt), the pane slides over the conversation instead.
struct SplitDetail<Content: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    /// Only the top of the stack shows the pane, so the pane's one web view has one home.
    var active = true
    @ViewBuilder var content: Content

    /// The pane's width while its edge is being dragged; committed to `nav.paneRatio` on release.
    @State private var dragging: CGFloat?
    /// Three columns: the main chat's and the content's widths while a column edge is being dragged.
    @State private var draggingMain: CGFloat?
    @State private var draggingContent: CGFloat?
    /// Live horizontal drag offset while sliding the narrow (`over`) overlay pane open or closed.
    @State private var overlayDrag: CGFloat = 0
    @State private var isDraggingOverlay = false
    /// Window top safe area: status bar on iPadOS (excluding `NavigationSplitView`'s detail bar)
    /// and macOS titlebar height (~52pt windowed, 0pt fullscreen) on Mac Catalyst.
    @State private var windowTopInset: CGFloat = WindowTopSafeAreaObserver.initialTopInset

    private var paneTopSafeInset: CGFloat {
        windowTopInset
    }

    /// Top inset inside `PaneSafariBar`:
    /// - Mac Catalyst: vertically centers the 32pt bar inside the ~52pt window titlebar (`topPad = 10`,
    ///   `midY = 26pt`) while staying comfortable in fullscreen (`windowTopInset == 0`).
    /// - iPadOS: places 44pt Liquid Glass buttons at `midY = 54pt` when `window.safeAreaInsets.top == 32pt`,
    ///   matching native toolbar buttons at 0.0pt error.
    private var paneBarTopPad: CGFloat {
#if targetEnvironment(macCatalyst)
        if windowTopInset >= PaneSafariBar.circleSize {
            return ((windowTopInset - PaneSafariBar.circleSize) / 2).rounded()
        }
        return PaneSafariBar.topPad
#else
        if windowTopInset >= 30 { return 0 }
        if windowTopInset >= 20 { return 4 }
        return 6
#endif
    }

    private var paneBarHeight: CGFloat {
        PaneSafariBar.barHeight(topPad: paneBarTopPad)
    }

    private var handleHitWidth: CGFloat {
#if targetEnvironment(macCatalyst)
        12
#else
        24
#endif
    }

    private var resizeHandleTopInset: CGFloat {
#if targetEnvironment(macCatalyst)
        paneBarHeight
#else
        paneTopSafeInset + paneBarHeight
#endif
    }

    init(active: Bool = true, @ViewBuilder content: () -> Content) {
        self.active = active
        self.content = content()
    }

    var body: some View {
        let _ = Perf.count("body.SplitDetail")
        // Read `nav` pane visibility/routing unconditionally in `SplitDetail.body` (outside
        // `GeometryReader` and without short-circuiting `&&`) so SwiftUI always tracks `showPane`.
        let scopeID = nav.active
        let isSplit = nav.split
        let isShown = nav.showPane
        let currentPane = nav.pane
        let currentAgentPane = nav.agentPane
        let canShow = active && isSplit && scopeID != nil
        let visible = canShow && isShown
        GeometryReader { geo in
            // On iPad, SplitDetail wraps NavigationSplitView; deduct the side-by-side sidebar (~320pt)
            // when visible on wide screens so the middle conversation never gets squeezed below 320pt.
            let sidebarReserve: CGFloat = {
#if targetEnvironment(macCatalyst)
                0
#else
                (nav.keys.sidebarVisible && geo.size.width >= 1024) ? 320 : 0
#endif
            }()
            let detailSpace = max(320, geo.size.width - sidebarReserve)
            // Below 760 pt the conversation would be too cramped beside it, so the pane replaces the screen
            // at 100% full width (clean edge-to-edge slide, no partial floating gap or dim scrim).
            let over = detailSpace < 760
            let width = dragging.map { Nav.clampPane($0, in: detailSpace) }
                ?? Nav.paneWidth(forRatio: nav.paneRatio, in: detailSpace)
            // Three columns (main, agent, content) when content was opened beside a worker or the Board
            // and the window has room; otherwise the content stacks over that agent in one pane.
            let wantsThree = visible && !over && !currentPane.isAgent && currentAgentPane != nil
            let three = wantsThree && detailSpace >= Nav.threeColumnMinWidth
            let shares = Nav.columnWidths(main: nav.mainShare, content: nav.contentShare, in: detailSpace)
            let contentWidth = draggingContent ?? shares.content
            let mainWidth = draggingMain ?? min(shares.main, detailSpace - contentWidth - Nav.minAgentColumn)
            let agentWidth = max(Nav.minAgentColumn, detailSpace - mainWidth - contentWidth - 2)
            let overlayWidth = geo.size.width
            let overlayOffset: CGFloat = {
                guard over else { return overlayWidth }
                let base: CGFloat = visible ? 0 : overlayWidth
                return max(0, min(overlayWidth, base + overlayDrag))
            }()
            let overlayProgress = over ? max(0, min(1, 1 - overlayOffset / max(1, overlayWidth))) : 0

            let closedStatusColor: Color? = {
                guard let scopeID else { return nil }
                let peers = model.peers(for: scopeID)
                if peers.contains(where: { model.agentState($0) == .asking }) { return .orange }
                if peers.contains(where: { model.agentState($0).isBusy }) { return .green }
                return nil
            }()

            let overlayCloseMaxX: CGFloat? = {
                guard over && visible else { return nil }
                switch currentPane {
                case .members:
                    return nil
                case .desktop:
                    return 0
                case .member, .web, .artifact, .file:
                    return Space.edgeSwipe
                }
            }()

            let overlayLeadingClearance: CGFloat = {
#if targetEnvironment(macCatalyst)
                (over && !nav.keys.sidebarVisible) ? 108 : 0
#else
                0
#endif
            }()

            ZStack(alignment: .trailing) {
                HStack(spacing: 0) {
                    content.frame(maxWidth: .infinity)
                    if visible, !over, let scopeID {
                        Divider()
                            .ignoresSafeArea()
                            .allowsHitTesting(false)
                        if three, let agent = currentAgentPane {
                            SwarmPane(
                                scopeID: scopeID,
                                shown: agent,
                                column: .agent,
                                topSafeInset: paneTopSafeInset,
                                barTopPad: paneBarTopPad,
                                titlebarInteractive: true
                            )
                                .frame(width: agentWidth)
#if targetEnvironment(macCatalyst)
                                .ignoresSafeArea(.container, edges: .top)
#endif
                            Divider()
                                .ignoresSafeArea()
                                .allowsHitTesting(false)
                        }
                        SwarmPane(
                            scopeID: scopeID,
                            shown: currentPane,
                            column: three ? .content : .single,
                            topSafeInset: paneTopSafeInset,
                            barTopPad: paneBarTopPad,
                            titlebarInteractive: true
                        )
                            .frame(width: three ? contentWidth : width)
                            .transition(reduceMotion ? .opacity : .move(edge: .trailing))
#if targetEnvironment(macCatalyst)
                            .ignoresSafeArea(.container, edges: .top)
#endif
                    }
                }
                .offset(x: over ? -(overlayWidth * overlayProgress) : 0)
                .allowsHitTesting(!(over && visible) && !isDraggingOverlay)
                .accessibilityHidden(over && visible)

                if three {
                    // Between the main chat and the agent: moves the main chat's edge, content keeps its width.
                    let rightWidth = agentWidth + 1 + contentWidth
                    PaneResizeHandle(
                        width: rightWidth,
                        total: detailSpace,
                        range: (Nav.minAgentColumn + contentWidth + 1)...max(Nav.minAgentColumn + contentWidth + 1, detailSpace - Nav.minMainColumn),
                        hitWidth: handleHitWidth,
                        onDragChanged: { next in draggingMain = detailSpace - next },
                        onDragEnded: { final in
                            if let final { nav.mainShare = (detailSpace - final) / detailSpace }
                            draggingMain = nil
                        },
                        onReset: {
                            withAnimation(Motion.standard) {
                                nav.mainShare = Nav.defaultMainShare
                                nav.contentShare = Nav.defaultContentShare
                            }
                        }
                    )
                    .frame(width: handleHitWidth)
                    .frame(maxHeight: .infinity)
                    .padding(.top, resizeHandleTopInset)
                    .padding(.trailing, max(0, rightWidth + 0.5 - handleHitWidth / 2))
                    .ignoresSafeArea(.container, edges: [.top, .bottom])
                    .zIndex(2)
                    .accessibilityHidden(true)
                    // Between the agent and the content.
                    PaneResizeHandle(
                        width: contentWidth,
                        total: detailSpace,
                        range: Nav.minContentColumn...max(Nav.minContentColumn, detailSpace - mainWidth - Nav.minAgentColumn - 2),
                        hitWidth: handleHitWidth,
                        onDragChanged: { next in draggingContent = next },
                        onDragEnded: { final in
                            if let final { nav.contentShare = final / detailSpace }
                            draggingContent = nil
                        },
                        onReset: {
                            withAnimation(Motion.standard) {
                                nav.mainShare = Nav.defaultMainShare
                                nav.contentShare = Nav.defaultContentShare
                            }
                        }
                    )
                    .frame(width: handleHitWidth)
                    .frame(maxHeight: .infinity)
                    .padding(.top, resizeHandleTopInset)
                    .padding(.trailing, max(0, contentWidth + 0.5 - handleHitWidth / 2))
                    .ignoresSafeArea(.container, edges: [.top, .bottom])
                    .zIndex(2)
                    .accessibilityHidden(true)
                } else if visible, !over {
                    PaneResizeHandle(
                        width: width,
                        total: detailSpace,
                        hitWidth: handleHitWidth,
                        onDragChanged: { next in dragging = next },
                        onDragEnded: { final in
                            if let final {
                                nav.paneRatio = Nav.paneRatio(forWidth: final, in: detailSpace)
                            }
                            dragging = nil
                        },
                        onReset: {
                            withAnimation(Motion.standard) {
                                nav.paneRatio = Nav.defaultPaneRatio
                            }
                        }
                    )
                    .frame(width: handleHitWidth)
                    .frame(maxHeight: .infinity)
                    .padding(.top, resizeHandleTopInset)
                    // Center the 12pt hit strip squarely over the 1pt Divider (`trailing = width..width+1`).
                    .padding(.trailing, max(0, width + 0.5 - handleHitWidth / 2))
                    .ignoresSafeArea(.container, edges: [.top, .bottom])
                    .zIndex(2)
                    .accessibilityHidden(true)
                }
                if over, canShow, let scopeID {
                    SwarmPane(
                        scopeID: scopeID,
                        shown: currentPane,
                        topSafeInset: paneTopSafeInset,
                        barTopPad: paneBarTopPad,
                        isFullWidthOverlay: true,
                        leadingClearance: overlayLeadingClearance,
                        titlebarInteractive: visible && !isDraggingOverlay
                    )
                        .frame(width: overlayWidth)
                        .background(Color.paper.ignoresSafeArea())
#if targetEnvironment(macCatalyst)
                        .ignoresSafeArea(.container, edges: .top)
#endif
                        .offset(x: overlayOffset)
                        .opacity(overlayProgress > 0 ? 1 : 0)
                        .allowsHitTesting(visible && !isDraggingOverlay)
                        .accessibilityHidden(!visible)
                        .background {
                            if visible {
                                Button("Close Pane") { nav.togglePane() }
                                    .keyboardShortcut(.cancelAction)
                                    .hidden()
                            }
                        }
                }
                // Right-sidebar toggle pinned at identical top/trailing coordinates when pane is closed.
                if canShow, !visible {
                    VStack {
                        HStack {
                            Spacer(minLength: 0)
                            PaneSidebarToggle(
                                darkSurface: false,
                                statusColor: closedStatusColor,
                                titlebarInteractive: !over || overlayProgress < 0.05
                            )
                        }
                        .padding(.top, paneBarTopPad)
                        .padding(.trailing, PaneSafariBar.horizontalPad)
                        Spacer(minLength: 0)
                    }
#if targetEnvironment(macCatalyst)
                    .ignoresSafeArea(.container, edges: .top)
#endif
                    .opacity(over ? max(0, 1 - overlayProgress * 3) : 1)
                    .zIndex(3)
                }
            }
            .animation(reduceMotion || !nav.paneTransitionAnimated ? nil : Motion.slow, value: visible)
            .animation(reduceMotion || isDraggingOverlay ? nil : Motion.slow, value: overlayDrag)
            .background {
                WindowTopSafeAreaObserver { top in
                    if abs(top - windowTopInset) > 0.5 {
                        windowTopInset = top
                    }
                }
            }
            .onChange(of: nav.paneMember) { _, _ in nav.revealSplitIfReady() }
            .onChange(of: nav.showPane) { _, _ in nav.revealSplitIfReady() }
            .onChange(of: over, initial: true) { _, coversMain in
                if active { nav.paneCoversMain = coversMain }
            }
            .onChange(of: over && visible) { _, overlayOpen in
                if overlayOpen { dismissKeyboard() }
            }
            .onChange(of: three, initial: true) { _, now in
                if active, nav.threeColumns != now { nav.threeColumns = now }
            }

            .gesture(
                DrawerPanGesture(
                    mode: .trailingOverlay(
                        isOpen: over && visible,
                        canOpen: over && canShow && !isShown,
                        closeMaxX: overlayCloseMaxX
                    ),
                    onBegin: {
                        nav.beginDrawerDrag()
                        isDraggingOverlay = true
                        dismissKeyboard()
                    },
                    onChange: { tx in
                        overlayDrag = tx
                    },
                    onEnd: { tx, vx in
                        nav.endDrawerDrag()
                        isDraggingOverlay = false
                        let passed = abs(tx) > overlayWidth * 0.22 || (abs(tx) > 24 && abs(vx) > 420)
                        var next = nav.showPane
                        if !nav.showPane, tx < 0, passed, vx <= 100 { next = true }
                        else if nav.showPane, tx > 0, passed, vx >= -100 { next = false }
                        overlayDrag = 0
                        nav.setShowPane(next, animated: true)
                    },
                    onCancel: {
                        nav.endDrawerDrag()
                        isDraggingOverlay = false
                        overlayDrag = 0
                    }
                )
            )
        }
    }
}

/// Native UIKit split-pane resize strip straddling the 1pt divider above adjacent `WKWebView`s and
/// `ScrollView`s. Mounts `ResizeHandleUIView` directly above SwiftUI's `HostingView` (synced from a
/// transparent SwiftUI layout anchor) so SwiftUI's display-list hit-tester never creates a center
/// dead zone over the divider hairline. Uses window-space `UIPanGestureRecognizer` (zero coordinate
/// drift), double-tap ratio reset, and `UIPointerInteraction` + Mac `NSCursor.resizeLeftRightCursor`.
private struct PaneResizeHandle: UIViewRepresentable {
    let width: CGFloat
    let total: CGFloat
    /// Allowed widths to the right of the handle; the two-column pane's limits when nil.
    var range: ClosedRange<CGFloat>? = nil
    let hitWidth: CGFloat
    let onDragChanged: (CGFloat) -> Void
    let onDragEnded: (CGFloat?) -> Void
    let onReset: () -> Void

    func makeUIView(context: Context) -> ResizeHandleAnchorView {
        let anchor = ResizeHandleAnchorView()
        anchor.onLayout = { [weak coordinator = context.coordinator, weak anchor] in
            guard let coordinator, let anchor else { return }
            coordinator.syncOverlay(from: anchor)
        }
        context.coordinator.attachHandle()
        return anchor
    }

    func updateUIView(_ uiView: ResizeHandleAnchorView, context: Context) {
        let layoutChanged = abs(context.coordinator.currentWidth - width) > 0.25
            || abs(context.coordinator.total - total) > 0.25
        context.coordinator.currentWidth = width
        context.coordinator.total = total
        context.coordinator.range = range
        context.coordinator.onDragChanged = onDragChanged
        context.coordinator.onDragEnded = onDragEnded
        context.coordinator.onReset = onReset
        context.coordinator.syncOverlay(from: uiView)
        DispatchQueue.main.async { [weak coordinator = context.coordinator, weak uiView] in
            guard let coordinator, let uiView else { return }
            coordinator.syncOverlay(from: uiView)
        }
        if layoutChanged {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { [weak coordinator = context.coordinator, weak uiView] in
                guard let coordinator, let uiView else { return }
                coordinator.syncOverlay(from: uiView)
            }
        }
    }

    static func dismantleUIView(_ uiView: ResizeHandleAnchorView, coordinator: Coordinator) {
        uiView.onLayout = nil
        coordinator.teardown()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            currentWidth: width,
            total: total,
            onDragChanged: onDragChanged,
            onDragEnded: onDragEnded,
            onReset: onReset
        )
    }

    @MainActor
    final class Coordinator: NSObject, UIPointerInteractionDelegate, UIGestureRecognizerDelegate {
        var currentWidth: CGFloat
        var total: CGFloat
        var range: ClosedRange<CGFloat>?
        var onDragChanged: (CGFloat) -> Void
        var onDragEnded: (CGFloat?) -> Void
        var onReset: () -> Void

        private func clamp(_ w: CGFloat) -> CGFloat {
            guard let range else { return Nav.clampPane(w, in: total) }
            return min(range.upperBound, max(range.lowerBound, w))
        }

        let handleView = ResizeHandleUIView()
        private var attached = false
        private var tornDown = false
        private var startWidth: CGFloat?
        private var startGlobalX: CGFloat = 0
        private var lastClamped: CGFloat?
        private var hovering = false
        private var dragging = false

        init(
            currentWidth: CGFloat,
            total: CGFloat,
            onDragChanged: @escaping (CGFloat) -> Void,
            onDragEnded: @escaping (CGFloat?) -> Void,
            onReset: @escaping () -> Void
        ) {
            self.currentWidth = currentWidth
            self.total = total
            self.onDragChanged = onDragChanged
            self.onDragEnded = onDragEnded
            self.onReset = onReset
        }

        func attachHandle() {
            guard !attached else { return }
            attached = true
            handleView.coordinator = self

            let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
            pan.minimumNumberOfTouches = 1
            pan.maximumNumberOfTouches = 1
            pan.cancelsTouchesInView = true
            pan.delaysTouchesBegan = false
            pan.allowedTouchTypes = [
                NSNumber(value: UITouch.TouchType.direct.rawValue),
                NSNumber(value: UITouch.TouchType.indirectPointer.rawValue),
            ]
            pan.delegate = self
            handleView.addGestureRecognizer(pan)

            let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
            doubleTap.numberOfTapsRequired = 2
            doubleTap.delaysTouchesBegan = false
            doubleTap.delegate = self
            handleView.addGestureRecognizer(doubleTap)

            let hover = UIHoverGestureRecognizer(target: self, action: #selector(handleHover(_:)))
            hover.cancelsTouchesInView = false
            handleView.addGestureRecognizer(hover)

            handleView.addInteraction(UIPointerInteraction(delegate: self))
        }

        func syncOverlay(from anchor: ResizeHandleAnchorView) {
            guard !tornDown, anchor.window != nil else {
                handleView.removeFromSuperview()
                return
            }
            if let parent = Self.overlayParent(for: anchor) {
                anchor.isUserInteractionEnabled = false
                if handleView.superview !== parent {
                    handleView.removeFromSuperview()
                    parent.addSubview(handleView)
                }
                parent.bringSubviewToFront(handleView)
                let rect = anchor.convert(anchor.bounds, to: parent)
                if rect.width > 0, rect.height > 0 {
                    if handleView.frame != rect {
                        handleView.frame = rect
                    }
                    handleView.isHidden = false
                } else {
                    handleView.isHidden = true
                }
            } else {
                // Root-hosted fallback (e.g. iPadOS where HostingView sits directly on UIWindow):
                // keep handleView inside anchor so it never floats above presented sheets.
                anchor.isUserInteractionEnabled = true
                if handleView.superview !== anchor {
                    handleView.removeFromSuperview()
                    anchor.addSubview(handleView)
                }
                if handleView.frame != anchor.bounds {
                    handleView.frame = anchor.bounds
                }
                handleView.isHidden = anchor.bounds.width <= 0 || anchor.bounds.height <= 0
            }
        }

        /// Returns the UIKit container immediately above SwiftUI's `HostingView` (e.g.
        /// `UIViewControllerWrapperView`), never `UIWindow`, so `ResizeHandleUIView` is hit-tested
        /// purely by UIKit before SwiftUI's display-list hit-tester runs while staying below modals.
        private static func overlayParent(for anchor: UIView) -> UIView? {
            var cur: UIView? = anchor.superview
            var passedHosting = false
            while let v = cur {
                let name = String(describing: type(of: v))
                if name.contains("HostingView") {
                    passedHosting = true
                    cur = v.superview
                    continue
                }
                if passedHosting {
                    return (v is UIWindow) ? nil : v
                }
                cur = v.superview
            }
            return nil
        }

        func teardown() {
            tornDown = true
            handleView.removeFromSuperview()
            if hovering || dragging {
                hovering = false
                dragging = false
                ResizeCursor.set(false)
            }
            startWidth = nil
            lastClamped = nil
        }

        private func updateHighlight() {
            handleView.setHighlighted(hovering || dragging)
        }

        @objc private func handleHover(_ g: UIHoverGestureRecognizer) {
            switch g.state {
            case .began, .changed:
                hovering = true
                updateHighlight()
                ResizeCursor.set(true)
            case .ended, .cancelled, .failed:
                hovering = false
                updateHighlight()
                if !dragging { ResizeCursor.set(false) }
            default:
                break
            }
        }

        @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
            let globalX = pan.location(in: nil).x
            switch pan.state {
            case .began:
                dragging = true
                startWidth = currentWidth
                startGlobalX = globalX
                lastClamped = currentWidth
                updateHighlight()
                ResizeCursor.set(true)
                let next = clamp(currentWidth)
                lastClamped = next
                onDragChanged(next)
            case .changed:
                let base = startWidth ?? currentWidth
                let dx = globalX - startGlobalX
                let next = clamp(base - dx)
                lastClamped = next
                ResizeCursor.set(true)
                onDragChanged(next)
            case .ended, .cancelled, .failed:
                let final = lastClamped
                dragging = false
                startWidth = nil
                lastClamped = nil
                updateHighlight()
                ResizeCursor.set(hovering)
                onDragEnded(final)
            default:
                break
            }
        }

        @objc private func handleDoubleTap(_ tap: UITapGestureRecognizer) {
            guard tap.state == .ended else { return }
            onReset()
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            false
        }

        func pointerInteraction(_ interaction: UIPointerInteraction, styleFor region: UIPointerRegion) -> UIPointerStyle? {
            let style = UIPointerStyle(shape: .verticalBeam(length: 20))
            style.accessories = [.arrow(.left), .arrow(.right)]
            return style
        }
    }
}

/// Transparent SwiftUI layout anchor that tracks the divider strip's geometry and synchronizes the
/// sibling `ResizeHandleUIView` mounted above SwiftUI's `HostingView`.
private final class ResizeHandleAnchorView: UIView {
    var onLayout: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        onLayout?()
        if window != nil {
            DispatchQueue.main.async { [weak self] in
                self?.onLayout?()
            }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }
}

/// Concrete `UIView` class for `PaneResizeHandle` so `DrawerPanGesture` can yield to it cleanly
/// and hit-testing always lands above adjacent `WKWebView`s and SwiftUI's `HostingView`.
final class ResizeHandleUIView: UIView {
    weak var coordinator: AnyObject?
    private let highlightLayer = CALayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = true
        isOpaque = false
        // Guaranteed non-zero 8-bit alpha (1/255 = 0.004) so Catalyst / CoreAnimation hit-testing
        // never treats the strip as transparent click-through over an underlying WKWebView.
        backgroundColor = UIColor(white: 0.5, alpha: 0.004)

        highlightLayer.backgroundColor = UIColor.label.withAlphaComponent(0.22).cgColor
        highlightLayer.opacity = 0
        layer.addSublayer(highlightLayer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let lineW: CGFloat = 3
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        highlightLayer.frame = CGRect(
            x: (bounds.width - lineW) / 2,
            y: 0,
            width: lineW,
            height: bounds.height
        )
        CATransaction.commit()
    }

    func setHighlighted(_ on: Bool) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        highlightLayer.opacity = on ? 1 : 0
        CATransaction.commit()
    }
}

/// The Mac's left-right resize pointer over the pane's edge. UIKit's `UIPointerInteraction` covers
/// iPadOS, and on Mac Catalyst this additionally reinforces AppKit's `NSCursor.resizeLeftRightCursor`.
@MainActor
enum ResizeCursor {
    static func set(_ resize: Bool) {
#if targetEnvironment(macCatalyst)
        guard let cls = NSClassFromString("NSCursor") as? NSObject.Type else { return }
        let name = resize ? "resizeLeftRightCursor" : "arrowCursor"
        guard let cursor = cls.perform(NSSelectorFromString(name))?.takeUnretainedValue() as? NSObject else { return }
        cursor.perform(NSSelectorFromString("set"))
#endif
    }
}

/// Tracks the window's true top safe area (status bar on iPhone and iPadOS, macOS titlebar height on Mac
/// Catalyst) so `SwarmPane`, `PaneSafariBar`, `MemberPane`, `PhoneMemberPane` and closed `PaneSidebarToggle` stay
/// aligned across windowed, fullscreen, Split View, and Stage Manager configurations.
struct WindowTopSafeAreaObserver: UIViewRepresentable {
    let onChange: (CGFloat) -> Void

    @MainActor
    static var initialTopInset: CGFloat {
        for scene in UIApplication.shared.connectedScenes {
            guard let ws = scene as? UIWindowScene else { continue }
            if let window = ws.keyWindow ?? ws.windows.first {
                let top = window.safeAreaInsets.top
                if top > 0 { return top }
            }
        }
#if targetEnvironment(macCatalyst)
        return 52
#else
        return 24
#endif
    }

    func makeUIView(context: Context) -> ObserverView {
        let view = ObserverView()
        view.onChange = onChange
        return view
    }

    func updateUIView(_ uiView: ObserverView, context: Context) {
        uiView.onChange = onChange
        uiView.report()
    }

    final class ObserverView: UIView {
        var onChange: ((CGFloat) -> Void)?
        private var lastReported: CGFloat = -1

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            backgroundColor = .clear
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            report()
            // On Mac Catalyst, `UIWindow.safeAreaInsets.top` updates to the titlebar height (~52pt)
            // on the first layout pass after the toolbar attaches, without firing `safeAreaInsetsDidChange`
            // on subviews whose ancestor already consumed the bar inset.
            DispatchQueue.main.async { [weak self] in
                self?.report()
            }
        }

        override func safeAreaInsetsDidChange() {
            super.safeAreaInsetsDidChange()
            report()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            report()
        }

        func report() {
            guard let window else { return }
            let top = window.safeAreaInsets.top
            guard abs(top - lastReported) > 0.5 else { return }
            lastReported = top
            DispatchQueue.main.async { [weak self] in
                self?.onChange?(top)
            }
        }
    }
}

/// Which part of the right side a `SwarmPane` is: the only pane, or one of two columns
/// (agent beside content) when the window has room for three.
enum PaneColumn { case single, agent, content }

/// What a pane shows as a whole, for its page transition.
private struct PaneFace: Equatable {
    let scope: String
    let shown: Nav.Pane
}

struct SwarmPane: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    /// The page this pane shows: `nav.pane`, or `nav.agentPane` for the agent column.
    let shown: Nav.Pane
    var column: PaneColumn = .single
    var topSafeInset: CGFloat = 0
    var barTopPad: CGFloat = PaneSafariBar.topPad
    var isFullWidthOverlay: Bool = false
    var leadingClearance: CGFloat = 0
    var titlebarInteractive: Bool = true

    @State private var desktopSession = DesktopSession()
    @State private var fileController = FileViewerController()
    @State private var artifactReload = 0
    @State private var fileReload = 0

    private var isDesktop: Bool {
        if case .desktop = shown { return true }
        return false
    }

    /// Content scrolls under the bar everywhere except a remote screen and a web page (which
    /// starts below the bar).
    private var showsTopEdge: Bool {
        switch shown {
        case .desktop, .web: return false
        default: return true
        }
    }

    private var effectiveBarHeight: CGFloat {
        PaneSafariBar.barHeight(topPad: barTopPad)
    }

    private var artifactTopPadding: CGFloat {
#if targetEnvironment(macCatalyst)
        // SwarmPane ignores top safe area on Mac Catalyst, so ArtifactWebView sits at y = 0 and
        // already receives `env(safe-area-inset-top) == topSafeInset` (~52pt windowed, 0 fullscreen).
        // Subtracting `topSafeInset` directly avoids queuing a stale pre-attach inset in `ChatWebHost`.
        max(0, effectiveBarHeight + 6 - topSafeInset)
#else
        effectiveBarHeight + 6
#endif
    }

    private var artifactMinTopClearance: CGFloat {
#if targetEnvironment(macCatalyst)
        0
#else
        topSafeInset + effectiveBarHeight + 6
#endif
    }

    var body: some View {
        let _ = Perf.count("body.SwarmPane")
        ZStack(alignment: .top) {
            ZStack { content }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // The pane's pages (Overview, Board, a worker, a web page, a file) and another
                // chat's Overview replace each other in one frame: the old one fades out over it.
#if !targetEnvironment(macCatalyst)
                .splitCover(nav.pendingSplit)
#endif
                .fadeSwap(PaneFace(scope: scopeID, shown: shown), top: topSafeInset + effectiveBarHeight)
            if showsTopEdge {
                TopEdgeBlur(depth: effectiveBarHeight + 22)
            }
            PaneSafariBar(
                scopeID: scopeID,
                shown: shown,
                column: column,
                desktopSession: desktopSession,
                fileController: fileController,
                onArtifactReload: { artifactReload += 1 },
                onFileReload: { fileReload += 1 },
                topPadOverride: barTopPad,
                isFullWidthOverlay: isFullWidthOverlay,
                leadingClearance: leadingClearance,
                titlebarInteractive: titlebarInteractive
            )
        }
        .background((isDesktop ? Color.black : Color.paper).ignoresSafeArea())
        .onChange(of: shown, initial: true) { _, pane in
            if case .web(let id) = pane { nav.touch(id) }
        }
        .onChange(of: nav.machines) { _, _ in
            nav.validateRestoredPane(for: scopeID)
        }
    }

    @ViewBuilder private var content: some View {
        switch shown {
        case .members:
            overview

        case .member(let id):
            MemberPane(conversation: id, topSafeInset: topSafeInset, barHeight: effectiveBarHeight)

        case .web(let id):
            if let tab = nav.webTabs[id] {
                PageView(tab: tab)
                    .overlay {
                        if tab.url == nil {
                            Color.paper.allowsHitTesting(false)
                        }
                    }
                    .id(tab.id)
                    .padding(.top, effectiveBarHeight)
                    .ignoresSafeArea(.container, edges: .bottom)
            } else {
                overview.onAppear { fallBack() }
            }

        case .desktop(let node):
            DesktopView(session: desktopSession, node: node)
                .id(node)
                .ignoresSafeArea(.container, edges: [.top, .bottom])

        case .artifact(let relPath):
            ArtifactPaneView(
                sessionID: nav.artifactSessionID ?? nav.active ?? scopeID,
                relPath: relPath,
                scopeID: scopeID,
                topPadding: artifactTopPadding,
                minTopClearance: artifactMinTopClearance,
                reloadTrigger: artifactReload
            )
            .ignoresSafeArea(.container, edges: [.top, .bottom])

        case .file(let ref):
            FileViewerView(
                ref: ref,
                scopeID: scopeID,
                topPadding: (ref.isImage || ref.isMedia || ref.isQuickLook) ? effectiveBarHeight : artifactTopPadding,
                minTopClearance: (ref.isImage || ref.isMedia || ref.isQuickLook) ? 0 : artifactMinTopClearance,
                reloadTrigger: fileReload,
                controller: fileController
            )
            .ignoresSafeArea(.container, edges: [.top, .bottom])
        }
    }

    private var overview: some View {
        PaneOverviewView(
            scopeID: scopeID,
            current: nav.active ?? "",
            topPadding: effectiveBarHeight + 6,
            onOpenPeer: { nav.openBeside($0) }
        )
    }

    /// The page this pane shows is gone: show the Overview in its place.
    private func fallBack() {
        if column == .agent { nav.agentPane = .members } else { nav.pane = .members }
    }
}

/// One peer's own conversation in the pane, scrolling cleanly under the floating `PaneSafariBar`.
private struct MemberPane: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let conversation: String
    var topSafeInset: CGFloat = 0
    var barHeight: CGFloat = PaneSafariBar.barHeight

    private var paneTopInset: Double {
#if targetEnvironment(macCatalyst)
        // `SwarmPane` ignores top safe area so the peer WKWebView sits at y = 0 and already
        // receives `env(safe-area-inset-top) == topSafeInset` (~52pt windowed, 0 fullscreen).
        // Subtracting `topSafeInset` directly ensures `ChatWebHost` queues the exact inset before `ready`.
        max(0, Double(barHeight + 6 - topSafeInset))
#else
        Double(barHeight + 6)
#endif
    }

    private var paneMinTopClearance: Double {
#if targetEnvironment(macCatalyst)
        0
#else
        Double(topSafeInset + barHeight + 6)
#endif
    }

    private func applyInsets() {
        nav.paneHost.minTopClearance = paneMinTopClearance
        nav.paneHost.topInset = paneMinTopClearance > 0 ? 0 : paneTopInset
    }

    var body: some View {
        let _ = Perf.count("body.MemberPane")
        ChatView(sessionID: conversation, sharedHost: nav.paneHost, inPane: true)
            .onAppear { applyInsets() }
            .onChange(of: conversation) { _, _ in applyInsets() }
            .onChange(of: topSafeInset) { _, _ in applyInsets() }
            .onChange(of: barHeight) { _, _ in applyInsets() }
    }
}
