import AgentixCore
import SwiftUI

#if os(macOS)
enum PaneToolbar {
    /// Reserve the traffic lights, sidebar toggle and toolbar margins even during
    /// a sidebar transition. AppKit can overflow an item before its new width arrives.
    static let leadingInset: CGFloat = 156
}

extension EnvironmentValues {
    /// A visible split has its own chat column. Zero means the pane covers it.
    @Entry var chatColumnWidth: CGFloat? = nil
    /// Total width of the detail column (`detailSpace`) so the chat header clamps safely even when
    /// the right pane is closed in a narrow window.
    @Entry var detailColumnWidth: CGFloat? = nil
    /// The Mac window's top toolbar height (~52 pt windowed, 0 pt fullscreen), shared so the main
    /// chat header and right pane align their bar height and bottom hairline cleanly.
    @Entry var windowTopInset: CGFloat = 52
}
#endif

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
    /// Live horizontal drag offset while sliding the narrow (`over`) overlay pane open or closed.
    @State private var overlayDrag: CGFloat = 0
    @State private var isDraggingOverlay = false
    @State private var overlayDetentArmed = false
    /// Window top safe area: status bar on iPadOS (excluding `NavigationSplitView`'s detail bar)
    /// and the Mac window's titlebar and toolbar height (~52pt windowed, 0pt fullscreen).
    @State private var windowTopInset: CGFloat = WindowTopSafeAreaObserver.initialTopInset

    private var paneTopSafeInset: CGFloat {
        windowTopInset
    }

    /// Top inset inside `PaneSafariBar`:
    /// - Mac: the system toolbar centers its own items.
    /// - iPadOS: places 44pt Liquid Glass buttons at `midY = 54pt` when `window.safeAreaInsets.top == 32pt`,
    ///   matching native toolbar buttons at 0.0pt error.
    private var paneBarTopPad: CGFloat {
#if os(macOS)
        return 0
#else
        if windowTopInset >= 30 { return 0 }
        if windowTopInset >= 20 { return 4 }
        return 6
#endif
    }

    /// Bottom inset inside `PaneSafariBar` on iPadOS so the bar's bottom hairline sits at the exact
    /// bottom of `NavigationStack`'s navigation bar (86 pt on iPad Pro when `windowTopInset == 32`).
    private var paneBarBottomPad: CGFloat {
#if os(macOS)
        return PaneSafariBar.bottomPad
#else
        windowTopInset >= 30 ? 10 : PaneSafariBar.bottomPad
#endif
    }

    private var handleHitWidth: CGFloat {
#if os(macOS)
        12
#else
        24
#endif
    }

    private var resizeHandleTopInset: CGFloat {
#if os(macOS)
        paneTopSafeInset
#else
        paneTopSafeInset + PaneSafariBar.barHeight(topPad: paneBarTopPad, bottomPad: paneBarBottomPad)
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
        let canShow = active && isSplit && scopeID != nil
        let visible = canShow && isShown
        GeometryReader { geo in
            // On iPad, SplitDetail wraps NavigationSplitView; deduct the side-by-side sidebar (~320pt)
            // when visible on wide screens so the middle conversation never gets squeezed below 320pt.
            let sidebarReserve: CGFloat = {
#if os(macOS)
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
#if os(macOS)
            let chatWidth = detailSpace - width - 1
#endif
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

            ZStack(alignment: .trailing) {
                HStack(spacing: 0) {
                    content.frame(maxWidth: .infinity)
#if os(macOS)
                        .environment(\.chatColumnWidth, visible ? (over ? 0 : chatWidth) : nil)
                        .environment(\.detailColumnWidth, detailSpace)
                        .environment(\.windowTopInset, windowTopInset)
#endif
                    if visible, !over, let scopeID {
                        Divider()
                            .ignoresSafeArea()
                            .allowsHitTesting(false)
                        SwarmPane(
                            scopeID: scopeID,
                            shown: currentPane,
                            barWidth: width,
                            topSafeInset: paneTopSafeInset,
                            barTopPad: paneBarTopPad,
                            barBottomPad: paneBarBottomPad,
                            titlebarInteractive: true
                        )
                            .frame(width: width)
                            .transition(reduceMotion ? .opacity : .move(edge: .trailing))
                    }
#if os(macOS)
                    if canShow, !visible {
                        // Trailing sibling after `content` so SwiftUI inserts `PaneSidebarToggle`
                        // after `ChatView`'s flexible spacer and `ChatHeaderMoreButton`.
                        Color.clear
                            .frame(width: 0, height: 0)
                            .toolbar {
                                ToolbarItem(placement: .primaryAction) {
                                    PaneSidebarToggle(statusColor: closedStatusColor)
                                        .padding(.trailing, PaneSafariBar.horizontalPad)
                                }
                                .sharedBackgroundVisibility(.hidden)
                            }
                    }
#endif
                }
                .offset(x: over ? -(overlayWidth * overlayProgress) : 0)
                .allowsHitTesting(!(over && visible) && !isDraggingOverlay)
                .accessibilityHidden(over && visible)

                if visible, !over {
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
                        barWidth: overlayWidth,
                        topSafeInset: paneTopSafeInset,
                        barTopPad: paneBarTopPad,
                        barBottomPad: paneBarBottomPad,
                        isFullWidthOverlay: true,
                        titlebarInteractive: visible && !isDraggingOverlay
                    )
                        .frame(width: overlayWidth)
                        .background(Color.paper.ignoresSafeArea())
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
#if os(iOS)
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
                    .opacity(over ? max(0, 1 - overlayProgress * 3) : 1)
                    .zIndex(3)
                }
#endif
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
                if overlayOpen {
                    dismissKeyboard()
#if os(macOS)
                    if nav.rootHost.webView.containsFirstResponder {
                        nav.rootHost.webView.window?.makeFirstResponder(nil)
                    }
#endif
                }
            }

            .drawerPan(
                DrawerPanGesture(
                    mode: .trailingOverlay(
                        isOpen: over && visible,
                        canOpen: over && canShow && !isShown,
                        closeMaxX: overlayCloseMaxX
                    ),
                    onBegin: {
                        nav.beginDrawerDrag()
                        isDraggingOverlay = true
                        overlayDetentArmed = false
                        Haptics.prepareGesture()
                        dismissKeyboard()
                    },
                    onChange: { tx in
                        overlayDrag = tx
                        let progress = DrawerDetentPolicy.directionalProgress(
                            translationX: tx,
                            activeWidth: overlayWidth,
                            expectsPositive: nav.showPane
                        )
                        let step = DrawerDetentPolicy.step(progress: progress, wasArmed: overlayDetentArmed)
                        overlayDetentArmed = step.armed
                        if step.fireHaptic { Haptics.threshold() }
                    },
                    onEnd: { tx, vx in
                        nav.endDrawerDrag()
                        isDraggingOverlay = false
                        let wasArmed = overlayDetentArmed
                        overlayDetentArmed = false
                        let passed = abs(tx) > overlayWidth * 0.22 || (abs(tx) > 24 && abs(vx) > 420)
                        var next = nav.showPane
                        if !nav.showPane, tx < 0, passed, vx <= 100 { next = true }
                        else if nav.showPane, tx > 0, passed, vx >= -100 { next = false }
                        if DrawerDetentPolicy.shouldFireOnCommit(committed: next != nav.showPane, wasArmed: wasArmed) {
                            Haptics.threshold()
                        }
                        overlayDrag = 0
                        nav.setShowPane(next, animated: true)
                    },
                    onCancel: {
                        nav.endDrawerDrag()
                        isDraggingOverlay = false
                        overlayDetentArmed = false
                        overlayDrag = 0
                    }
                )
            )
        }
    }
}

#if os(iOS)
/// Native UIKit split-pane resize strip straddling the 1pt divider above adjacent `WKWebView`s and
/// `ScrollView`s. Mounts `ResizeHandleUIView` directly above SwiftUI's `HostingView` (synced from a
/// transparent SwiftUI layout anchor) so SwiftUI's display-list hit-tester never creates a center
/// dead zone over the divider hairline. Uses window-space `UIPanGestureRecognizer` (zero coordinate
/// drift), double-tap ratio reset, and `UIPointerInteraction` + Mac `NSCursor.resizeLeftRightCursor`.
private struct PaneResizeHandle: UIViewRepresentable {
    let width: CGFloat
    let total: CGFloat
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
        var onDragChanged: (CGFloat) -> Void
        var onDragEnded: (CGFloat?) -> Void
        var onReset: () -> Void

        private func clamp(_ w: CGFloat) -> CGFloat {
            Nav.clampPane(w, in: total)
        }

        let handleView = ResizeHandleUIView()
        private var attached = false
        private var tornDown = false
        private var startWidth: CGFloat?
        private var startGlobalX: CGFloat = 0
        private var lastClamped: CGFloat?
        private var clampEdge: DrawerDetentPolicy.ClampEdge?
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
                clampEdge = nil
                Haptics.prepareGesture()
                updateHighlight()
                ResizeCursor.set(true)
                let next = clamp(currentWidth)
                lastClamped = next
                onDragChanged(next)
            case .changed:
                let base = startWidth ?? currentWidth
                let dx = globalX - startGlobalX
                let raw = base - dx
                let next = clamp(raw)
                let minW = Nav.minPaneWidth
                let maxW = max(minW, total - Nav.minMainWidth)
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
                ResizeCursor.set(true)
                onDragChanged(next)
            case .ended, .cancelled, .failed:
                let final = lastClamped
                dragging = false
                startWidth = nil
                lastClamped = nil
                clampEdge = nil
                updateHighlight()
                ResizeCursor.set(hovering)
                onDragEnded(final)
            default:
                break
            }
        }

        @objc private func handleDoubleTap(_ tap: UITapGestureRecognizer) {
            guard tap.state == .ended else { return }
            Haptics.detent()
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
        // Guaranteed non-zero 8-bit alpha (1/255 = 0.004) so CoreAnimation hit-testing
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

/// iPadOS shows the resize pointer through `UIPointerInteraction`; nothing more to set.
@MainActor
enum ResizeCursor {
    static func set(_ resize: Bool) {}
}

/// Tracks the window's true top safe area (status bar on iPhone and iPadOS) so `SwarmPane`,
/// `PaneSafariBar`, `MemberPane`, `PhoneMemberPane` and closed `PaneSidebarToggle` stay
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
        return 24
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
            // `UIWindow.safeAreaInsets.top` can update on the first layout pass after a bar attaches,
            // without firing `safeAreaInsetsDidChange` on subviews whose ancestor already consumed it.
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
#endif

/// What a pane shows as a whole, for its page transition.
private struct PaneFace: Equatable {
    let scope: String
    let shown: Nav.Pane
}

struct SwarmPane: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    /// The page this pane shows (`nav.pane`).
    let shown: Nav.Pane
    let barWidth: CGFloat
    var topSafeInset: CGFloat = 0
    var barTopPad: CGFloat = PaneSafariBar.topPad
    var barBottomPad: CGFloat = PaneSafariBar.bottomPad
    var isFullWidthOverlay: Bool = false
    var titlebarInteractive: Bool = true

    @State private var desktopSession = DesktopSession()
    @State private var fileController = FileViewerController()
    @State private var artifactReload = 0
    @State private var fileReload = 0
    @State private var agentCard: AgentCardTarget?
    @State private var pendingAgentCardAction: (@MainActor () -> Void)?
    @State private var overviewFilter: OverviewFilter = .all
    @State private var overviewAutomations = AutomationStore()
#if os(macOS)
    @State private var overviewFilterSyncNonce = 0
    @State private var overviewNow: Double = Date().timeIntervalSince1970
    @State private var measuredPickerWidths: [String: CGFloat] = [:]
    @State private var measuredRightOverhead: CGFloat? = nil
    @State private var lastPickerFrame: CGRect = .zero
    @State private var lastPickerWindowWidth: CGFloat = 0
    @State private var lastPickerExpectedTrailingWidth: CGFloat = -1
    @State private var lastTrailingFrame: CGRect = .zero
    @State private var lastTrailingWindowWidth: CGFloat = 0
    @State private var lastTrailingExpectedTrailingWidth: CGFloat = -1
#endif

    private var isDesktop: Bool {
        if case .desktop = shown { return true }
        return false
    }

    private var isMemberChat: Bool {
        if case .member = shown { return true }
        return false
    }

    private var effectiveBarHeight: CGFloat {
#if os(macOS)
        // The toolbar already reserves this space above the content.
        0
#else
        PaneSafariBar.barHeight(topPad: barTopPad, bottomPad: barBottomPad)
#endif
    }

    private var artifactTopPadding: CGFloat { effectiveBarHeight + 6 }
    private var artifactMinTopClearance: CGFloat {
#if os(macOS)
        topSafeInset > 0 ? topSafeInset + artifactTopPadding : 0
#else
        topSafeInset + artifactTopPadding
#endif
    }

    var body: some View {
        let _ = Perf.count("body.SwarmPane")
#if os(macOS)
        let toolbarFilter: OverviewToolbarState? = (shown == .members) ? overviewToolbarState : nil
        let overviewFilterInToolbar = toolbarFilter?.plan.showInToolbar == true
#else
        let overviewFilterInToolbar = false
#endif
        ZStack(alignment: .top) {
            ZStack { content(overviewFilterInToolbar: overviewFilterInToolbar) }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // The pane's pages (Overview, Board, a worker, a web page, a file) and another
                // chat's Overview replace each other in one frame: the old one fades out over it.
#if os(iOS)
                .splitCover(nav.pendingSplit)
                .safeAreaBar(edge: .top, spacing: 0) {
                    if isMemberChat {
                        // The chat's web view extends under the bar. Keep its native scroll
                        // edge here and place the controls above the web view to receive taps.
                        Color.clear.frame(height: effectiveBarHeight)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    } else if !isDesktop {
                        paneBar
                    }
                }
#endif
                .fadeSwap(PaneFace(scope: scopeID, shown: shown), top: topSafeInset + effectiveBarHeight)
#if os(macOS)
            if !isDesktop {
                MacChatHeaderBar(height: topSafeInset)
                    .ignoresSafeArea(.container, edges: .top)
            }
#else
            if isDesktop || isMemberChat {
                paneBar
            }
#endif
        }
#if os(macOS)
        .toolbar {
            if titlebarInteractive {
                if let toolbarFilter, toolbarFilter.plan.showInToolbar {
                    if isFullWidthOverlay {
                        ToolbarItem(placement: .primaryAction) {
                            PaneOverviewOverlayBackButton()
                                .padding(.leading, PaneSafariBar.horizontalPad)
                                .padding(.trailing, 4)
                        }
                        .sharedBackgroundVisibility(.hidden)
                    }
                    // Empty room left of the centered Picker. It keeps at least 16 pt right of the
                    // split divider (Overview's horizontal padding) and `ChatHeaderMoreButton`
                    // stationary on the left side of the divider.
                    ToolbarItem(placement: .primaryAction) {
                        Color.clear
                            .frame(width: toolbarFilter.plan.leadingWidth, height: 1)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                    .sharedBackgroundVisibility(.hidden)
                    // Standalone ToolbarItem without `.sharedBackgroundVisibility(.hidden)` so
                    // AppKit wraps the intrinsic-size Picker in native `NSToolbarPlatterView` / `NSGlassEffectView`.
                    ToolbarItem(placement: .primaryAction) {
                        overviewToolbarPicker(state: toolbarFilter)
                    }
                    ToolbarItem(placement: .primaryAction) {
                        HStack(spacing: 0) {
                            Spacer(minLength: 0)
                            PaneOverviewTrailingCluster(scopeID: scopeID)
                        }
                        .padding(.trailing, PaneSafariBar.horizontalPad)
                        .frame(width: toolbarFilter.plan.trailingItemWidth)
                        .background(
                            ToolbarWindowFrameObserver(
                                reportKey: "trailing|\(Int((toolbarFilter.plan.trailingItemWidth * 2).rounded()))"
                            ) { frame, windowWidth in
                                recordTrailingToolbarFrame(
                                    frame,
                                    windowWidth: windowWidth,
                                    expectedTrailingWidth: toolbarFilter.plan.trailingItemWidth
                                )
                            }
                        )
                    }
                    .sharedBackgroundVisibility(.hidden)
                } else {
                    ToolbarItem(placement: .primaryAction) {
                        paneBar.frame(width: toolbarWidth)
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
            }
        }
#endif
        .background((isDesktop ? Color.black : Color.paper).ignoresSafeArea())
#if os(iOS)
        .background(
            IOSPaneEdgeBackHost(
                enabled: !isFullWidthOverlay && !isDesktop,
                isExcludedSurface: isDesktop
                    || nav.activeFileCapturingRegion
                    || {
                        if case .web(let id) = shown { return nav.webTabs[id]?.capturingRegion == true }
                        return false
                    }(),
                nav: nav,
                model: model
            )
        )
#endif
        .onChange(of: shown, initial: true) { _, pane in
            if case .web(let id) = pane { nav.touch(id) }
        }
        .onChange(of: nav.machines) { _, _ in
            nav.validateRestoredPane(for: scopeID)
        }
        .onChange(of: overviewFocusID) { _, _ in
            overviewFilter = .all
#if os(macOS)
            overviewNow = Date().timeIntervalSince1970
#endif
        }
#if os(macOS)
        .onChange(of: overviewFilterInToolbar) { _, inToolbar in
            if !inToolbar {
                resetToolbarFrameSamples()
            }
        }
        .onChange(of: model.overviewFetchedAt[overviewFocusID]) { _, fetchedAt in
            if let fetchedAt { overviewNow = max(overviewNow, fetchedAt) }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            overviewNow = Date().timeIntervalSince1970
        }
#endif
        .sheet(item: $agentCard, onDismiss: {
            if let action = pendingAgentCardAction {
                pendingAgentCardAction = nil
                action()
            }
        }) { target in
            AgentCardSheet(id: target.id, initialTab: target.initialTab) { action in
                pendingAgentCardAction = action
            }
            .modifier(PreviewShortcut(nav: nav))
            .environment(model)
            .environment(nav)
        }
    }

    private var overviewFocusID: String {
        let cur = nav.active ?? ""
        return cur.isEmpty ? scopeID : cur
    }

#if os(macOS)
    private struct OverviewToolbarState {
        let filters: [OverviewFilter]
        let selected: OverviewFilter
        let filesCount: Int
        let scheduledCount: Int
        let plan: OverviewToolbarLayout.Plan
    }

    private var overviewToolbarState: OverviewToolbarState {
        let focusID = overviewFocusID
        let ov = model.resolvedOverview(for: focusID, now: overviewNow)
        let schedule = overviewAutomations.schedule(for: ov, in: model)
        let merged = OverviewGrouping.mergedDeliverables(
            overview: ov,
            localArtifacts: model.artifacts(for: focusID),
            sessionID: focusID,
            mainMachine: API.mainMachine
        )
        let hasAnyContent = !ov.tracks.isEmpty
            || !ov.connected.isEmpty
            || !merged.isEmpty
            || !ov.references.isEmpty
            || !schedule.isEmpty
            || !ov.workspace.isEmpty
            || !nav.webTabs(in: scopeID).isEmpty
            || !nav.openDesktopMachines(in: scopeID).isEmpty
        guard hasAnyContent else {
            return OverviewToolbarState(
                filters: [],
                selected: .all,
                filesCount: 0,
                scheduledCount: 0,
                plan: OverviewToolbarLayout.Plan(showInToolbar: false, showCounts: true, pickerWidth: 0, trailingWidth: 0)
            )
        }
        let filters = OverviewGrouping.availableFilters(for: ov, schedule: schedule)
        let recentCount = OverviewGrouping.partitionDeliverables(merged, now: overviewNow).recent.count
        let filesCount = recentCount + ov.workspace.files.count + ov.references.count
        let scheduledCount = schedule.count
        func pickerWidth(showCounts: Bool) -> CGFloat {
            let key = OverviewToolbarLayout.labelsKey(
                filters: filters, filesCount: filesCount, scheduledCount: scheduledCount, showCounts: showCounts
            )
            return measuredPickerWidths[key] ?? OverviewToolbarLayout.toolbarTextWidth(
                filters: filters, filesCount: filesCount, scheduledCount: scheduledCount, showCounts: showCounts
            )
        }
        let plan = OverviewToolbarLayout.resolve(
            paneWidth: isFullWidthOverlay ? toolbarWidth : barWidth,
            centerSpan: barWidth,
            isFullWidthOverlay: isFullWidthOverlay,
            filters: filters,
            filesCount: filesCount,
            scheduledCount: scheduledCount,
            measuredWithCountsWidth: pickerWidth(showCounts: true),
            measuredTitleOnlyWidth: pickerWidth(showCounts: false),
            rightOverhead: measuredRightOverhead ?? OverviewToolbarLayout.initialRightOverhead
        )
        let selected = filters.contains(overviewFilter) ? overviewFilter : .all
        return OverviewToolbarState(
            filters: filters,
            selected: selected,
            filesCount: filesCount,
            scheduledCount: scheduledCount,
            plan: plan
        )
    }

    private func resetToolbarFrameSamples() {
        lastPickerFrame = .zero
        lastPickerWindowWidth = 0
        lastPickerExpectedTrailingWidth = -1
        lastTrailingFrame = .zero
        lastTrailingWindowWidth = 0
        lastTrailingExpectedTrailingWidth = -1
    }

    private func recordPickerToolbarFrame(
        _ frame: CGRect,
        windowWidth: CGFloat,
        labelsKey: String,
        expectedTrailingWidth: CGFloat
    ) {
        let quantizedWidth = (frame.width * 2).rounded() / 2
        if quantizedWidth > 0 {
            let current = measuredPickerWidths[labelsKey]
            if current == nil || abs((current ?? 0) - quantizedWidth) >= 0.5 {
                var tx = Transaction()
                tx.animation = nil
                withTransaction(tx) {
                    if measuredPickerWidths.count >= 64, measuredPickerWidths[labelsKey] == nil {
                        measuredPickerWidths.removeAll(keepingCapacity: true)
                    }
                    measuredPickerWidths[labelsKey] = quantizedWidth
                }
            }
        }
        lastPickerFrame = frame
        lastPickerWindowWidth = windowWidth
        lastPickerExpectedTrailingWidth = expectedTrailingWidth
        recomputeRightOverhead(expectedTrailingWidth: expectedTrailingWidth)
    }

    private func recordTrailingToolbarFrame(
        _ frame: CGRect,
        windowWidth: CGFloat,
        expectedTrailingWidth: CGFloat
    ) {
        lastTrailingFrame = frame
        lastTrailingWindowWidth = windowWidth
        lastTrailingExpectedTrailingWidth = expectedTrailingWidth
        recomputeRightOverhead(expectedTrailingWidth: expectedTrailingWidth)
    }

    private func recomputeRightOverhead(expectedTrailingWidth: CGFloat) {
        // Pair only samples taken for the exact same window width and committed trailingWidth,
        // with Picker strictly to the left of Trailing, so a pane drag or subpage return never
        // mixes an old pickerMaxX with a newly resized trailingWidth.
        guard lastPickerWindowWidth > 0,
              abs(lastPickerWindowWidth - lastTrailingWindowWidth) < 0.5,
              abs(lastPickerExpectedTrailingWidth - expectedTrailingWidth) < 0.5,
              abs(lastTrailingExpectedTrailingWidth - expectedTrailingWidth) < 0.5,
              lastPickerFrame.width > 0,
              lastTrailingFrame.width > 0,
              lastPickerFrame.maxX < lastTrailingFrame.minX,
              abs(lastTrailingFrame.width - expectedTrailingWidth) < 1.0,
              let overhead = OverviewToolbarLayout.measuredRightOverhead(
                  windowWidth: lastPickerWindowWidth,
                  pickerMaxX: lastPickerFrame.maxX,
                  trailingWidth: lastTrailingFrame.width,
                  previous: measuredRightOverhead ?? OverviewToolbarLayout.initialRightOverhead
              ) else {
            return
        }
        if measuredRightOverhead == nil || abs((measuredRightOverhead ?? 0) - overhead) >= 0.5 {
            var tx = Transaction()
            tx.animation = nil
            withTransaction(tx) {
                measuredRightOverhead = overhead
            }
        }
    }

    private func overviewToolbarPicker(state: OverviewToolbarState) -> some View {
        let labelsKey = OverviewToolbarLayout.labelsKey(
            filters: state.filters,
            filesCount: state.filesCount,
            scheduledCount: state.scheduledCount,
            showCounts: state.plan.showCounts
        )
        let selection = Binding<OverviewFilter>(
            get: { state.selected },
            set: { next in
                if nav.isIgnoringDrawerTap {
                    overviewFilterSyncNonce &+= 1
                    return
                }
                if next != state.selected {
                    Haptics.selection()
                }
                if overviewFilter != next {
                    overviewFilter = next
                }
            }
        )
        return Picker("Filter", selection: selection) {
            ForEach(state.filters, id: \.self) { tab in
                Text(
                    OverviewToolbarLayout.label(
                        for: tab,
                        filesCount: state.filesCount,
                        scheduledCount: state.scheduledCount,
                        showCounts: state.plan.showCounts
                    )
                )
                .tag(tab)
            }
        }
        .pickerStyle(.tabs)
        .labelsHidden()
        .fixedSize()
        .id(overviewFilterSyncNonce)
        .background(
            ToolbarWindowFrameObserver(
                reportKey: "\(labelsKey)|\(Int((state.plan.trailingItemWidth * 2).rounded()))"
            ) { frame, windowWidth in
                recordPickerToolbarFrame(
                    frame,
                    windowWidth: windowWidth,
                    labelsKey: labelsKey,
                    expectedTrailingWidth: state.plan.trailingItemWidth
                )
            }
        )
        .padding(.trailing, state.plan.pickerTrailingInset)
    }

    private var toolbarWidth: CGFloat {
        // Leave room for the traffic lights and sidebar toggle when the pane covers the chat.
        // In a split, adjacent toolbar items have no gap and the last item ends 4pt from the edge.
        if isFullWidthOverlay {
            // Three 36pt controls plus a readable title, spacing and edge padding.
            return max(232, barWidth - PaneToolbar.leadingInset)
        }
        return barWidth - 4
    }
#endif

    private var paneBar: some View {
#if os(macOS)
        let availableWidth = toolbarWidth
#else
        let availableWidth = barWidth
#endif
        return PaneSafariBar(
            scopeID: scopeID,
            shown: shown,
            desktopSession: desktopSession,
            fileController: fileController,
            onArtifactReload: { artifactReload += 1 },
            onFileReload: { fileReload += 1 },
            onOpenAgentDetail: { id in
                PlatformApp.resignFirstResponder()
                pendingAgentCardAction = nil
                agentCard = AgentCardTarget(id: id, initialTab: .status)
            },
            availableWidth: availableWidth,
            topPadOverride: barTopPad,
            bottomPadOverride: barBottomPad,
            isFullWidthOverlay: isFullWidthOverlay,
            titlebarInteractive: titlebarInteractive
        )
    }

    @ViewBuilder private func content(overviewFilterInToolbar: Bool) -> some View {
        switch shown {
        case .members:
            overview(inToolbar: overviewFilterInToolbar)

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
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .ignoresSafeArea(.container, edges: .bottom)
            } else {
                overview(inToolbar: false).onAppear { fallBack() }
            }

        case .desktop(let node):
            DesktopView(session: desktopSession, node: node)
                .id(node)
                .ignoresSafeArea(.container, edges: [.top, .bottom])

        case .artifact(let relPath, let ownerSID):
            ArtifactPaneView(
                sessionID: ownerSID ?? nav.artifactSessionID ?? nav.active ?? scopeID,
                relPath: relPath,
                scopeID: scopeID,
                topPadding: artifactTopPadding,
                minTopClearance: artifactMinTopClearance,
                reloadTrigger: artifactReload
            )
            .ignoresSafeArea(.container, edges: [.top, .bottom])

        case .file(let ref):
            let isNativeMedia = ref.isImage || ref.isPDF || ref.isMedia || ref.isQuickLook
            let pdfOverlayTopInset: CGFloat = {
#if os(macOS)
                ref.isPDF ? topSafeInset : 0
#else
                0
#endif
            }()
            FileViewerView(
                ref: ref,
                scopeID: scopeID,
                topPadding: isNativeMedia ? 0 : artifactTopPadding,
                minTopClearance: isNativeMedia ? 0 : artifactMinTopClearance,
                overlayTopInset: pdfOverlayTopInset,
                reloadTrigger: fileReload,
                controller: fileController
            )
#if os(macOS)
            .ignoresSafeArea(.container, edges: (isNativeMedia && !ref.isPDF) ? [.bottom] : [.top, .bottom])
#else
            .ignoresSafeArea(.container, edges: isNativeMedia ? [.bottom] : [.top, .bottom])
#endif
        }
    }

    private func overview(inToolbar: Bool) -> some View {
        PaneOverviewView(
            scopeID: scopeID,
            current: nav.active ?? "",
            topPadding: inToolbar ? 14 : 6,
            topScrollEdgeHard: true,
            externalFilter: $overviewFilter,
            showFilterStrip: !inToolbar,
            onOpenPeer: { nav.open($0) },
            automationStore: overviewAutomations
        )
    }

    /// The page this pane shows is gone: show the Overview in its place.
    private func fallBack() {
        nav.pane = .members
    }
}

/// One peer's own conversation in the pane, scrolling cleanly under the floating `PaneSafariBar`.
private struct MemberPane: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let conversation: String
    var topSafeInset: CGFloat = 0
    var barHeight: CGFloat = PaneSafariBar.barHeight

    private var paneTopInset: Double { Double(barHeight + 6) }

    private var paneMinTopClearance: Double {
#if os(macOS)
        topSafeInset > 0 ? Double(topSafeInset) + 6 : 0
#else
        Double(topSafeInset + barHeight + 6)
#endif
    }

    private func applyInsets() {
#if os(macOS)
        nav.paneHost.suppressTopFade = true
#endif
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
