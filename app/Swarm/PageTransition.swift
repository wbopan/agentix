import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The one transition for a large area whose content is replaced (DESIGN.md "Page transitions"):
/// what was there fades out from the moment of the tap (`Motion.leave`), and what comes fades in
/// once it is laid out and painted (`Motion.arrive`). Only opacity changes; nothing moves, and the
/// paper behind is all that ever shows between the two.
///
/// The old content is a still picture laid over its place, so it can fade while the views under it
/// are already the new ones. The new content shows on its own signal: a page's `painted` or
/// `arrived` (`ChatWebHost.swap`, `PageWebHost`), a view's data.
#if os(macOS)
@MainActor
enum PageTransition {
    /// A paper-colored veil laid over `view` while replacement web content paints.
    /// Kept non-opaque (`alphaValue = 0.99`, `isOpaque = false`) rather than hiding `view` at
    /// `alphaValue = 0` or covering it with an opaque sibling: AppKit's occlusion tracker suspends
    /// `WKWebView` `requestAnimationFrame` whenever the web view is at `alphaValue == 0` or fully
    /// occluded by an opaque view, stalling `#root.arriving` and `Page.init` for >1.2 s.
    static func cover(_ view: NSView, bottom: CGFloat = 0) -> NSView? {
        guard let parent = view.superview, view.window != nil,
              view.bounds.width > 1, view.bounds.height > 1 else { return nil }
        let frame = NSRect(
            x: view.frame.minX,
            y: view.frame.minY + bottom,
            width: view.frame.width,
            height: max(0, view.frame.height - bottom)
        )
        let veil = VeilView(frame: frame)
        veil.autoresizingMask = [.width, .height]
        parent.addSubview(veil, positioned: .above, relativeTo: view)
        return veil
    }

    /// Fades a cover out and takes it away.
    static func leave(_ cover: NSView) {
        if PlatformApp.reduceMotion {
            cover.removeFromSuperview()
            return
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = Motion.leaveTime
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            cover.animator().alphaValue = 0
        } completionHandler: {
            Task { @MainActor in cover.removeFromSuperview() }
        }
    }

    /// Fades new content in from nothing.
    static func arrive(_ view: NSView) {
        view.wantsLayer = true
        if PlatformApp.reduceMotion {
            view.alphaValue = 1
            return
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = Motion.arriveTime
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            view.animator().alphaValue = 1
        }
    }

    private final class VeilView: NSView {
        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            alphaValue = 0.99
            updateColor()
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override var isOpaque: Bool { false }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            updateColor()
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            updateColor()
        }

        private func updateColor() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                layer?.backgroundColor = NSColor.systemBackground.cgColor
            }
        }
    }
}
#else
@MainActor
enum PageTransition {
    /// A still picture of what `view` shows now, laid over it. Nil when it shows nothing.
    ///
    /// The strip of `bottom` points at its foot is left out (a chat's composer): it is the same
    /// before and after, so it stays live. The picture is clipped to the view, which may change
    /// size under it (the pane opening with the swap): the old content then fades where it was,
    /// and nothing of it shows beside the view or twice.
    static func cover(_ view: UIView, bottom: CGFloat = 0) -> UIView? {
        let area = view.bounds.inset(by: UIEdgeInsets(top: 0, left: 0, bottom: bottom, right: 0))
        guard view.window != nil, area.width > 1, area.height > 1,
              let picture = view.resizableSnapshotView(from: area, afterScreenUpdates: false, withCapInsets: .zero)
        else { return nil }
        let clip = UIView(frame: view.bounds)
        clip.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        clip.clipsToBounds = true
        clip.isUserInteractionEnabled = false
        picture.frame = area
        clip.addSubview(picture)
        view.addSubview(clip)
        return clip
    }

    /// Fades a picture of the old content out and takes it away.
    static func leave(_ cover: UIView) {
        if UIAccessibility.isReduceMotionEnabled {
            cover.removeFromSuperview()
            return
        }
        UIView.animate(withDuration: Motion.leaveTime, delay: 0, options: [.curveEaseIn, .beginFromCurrentState]) {
            cover.alpha = 0
        } completion: { _ in
            cover.removeFromSuperview()
        }
    }

    /// Fades new content in from nothing.
    static func arrive(_ view: UIView) {
        if UIAccessibility.isReduceMotionEnabled {
            view.alpha = 1
            return
        }
        UIView.animate(withDuration: Motion.arriveTime, delay: 0,
                       options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction]) {
            view.alpha = 1
        }
    }
}
#endif

extension AnyTransition {
    /// Native content that has just become ready fades in (under `.animation(Motion.arrive, value:)`);
    /// the placeholder it replaces goes at once.
    static var arrive: AnyTransition { .asymmetric(insertion: .opacity, removal: .identity) }

    /// Slides a toast or edge banner in from (and back out to) its nearest screen edge.
    static func edgeSlide(_ edge: Edge, reduceMotion: Bool) -> AnyTransition {
        reduceMotion ? .opacity : .move(edge: edge).combined(with: .opacity)
    }

    /// Subtle anchored scale + fade for compact controls and overlays without a screen edge.
    static func spatialPop(scale: CGFloat = 0.88, anchor: UnitPoint = .center, reduceMotion: Bool) -> AnyTransition {
        reduceMotion ? .opacity : .scale(scale: scale, anchor: anchor).combined(with: .opacity)
    }
}

/// Spatial disclosure reveal: content unfolds downward from beneath its header inside a clipped
/// container while sibling layout below shifts smoothly, collapsing back up on close.
struct FoldReveal<Content: View>: View {
    let isExpanded: Bool
    @ViewBuilder let content: () -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if isExpanded {
                content()
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
            }
        }
        .clipped()
    }
}

/// The placeholder for content still loading: nothing for `Motion.wait`, then a spinner fades in.
/// Content that comes sooner never has one.
struct WaitSpinner: View {
    var size: ControlSize = .regular
    @State private var shown = false

    var body: some View {
        ProgressView()
            .controlSize(size)
            .opacity(shown ? 1 : 0)
            .task {
                try? await Task.sleep(for: .seconds(Motion.wait))
                guard !Task.isCancelled else { return }
                withAnimation(Motion.arrive) { shown = true }
            }
    }
}

extension View {
    /// Animates a state or content swap (loading -> ready, tab switches, status indicators,
    /// inline errors) using a shared `Motion` token and automatically disables motion when the
    /// user enables Reduce Motion.
    func animatedSwap<V: Equatable>(_ value: V, animation: Animation = Motion.arrive) -> some View {
        modifier(ReducedMotionAnimationModifier(value: value, animation: animation))
    }

    /// Animates stable-identity list mutations (row inserts, removals, reorders, folds, and
    /// search sections) using `Motion.standard` while honoring Reduce Motion.
    func animatedList<V: Equatable>(_ value: V, animation: Animation = Motion.standard) -> some View {
        modifier(ReducedMotionAnimationModifier(value: value, animation: animation))
    }

    /// Overlay rather than hide the WKWebViews: both must keep painting frames.
    func splitCover(_ pending: String?, spinnerSize: ControlSize = .regular) -> some View {
        overlay {
            if let pending {
                // Keep opacity just below 1.0 on macOS so AppKit's occlusion tracker does not
                // suspend WKWebView requestAnimationFrame underneath while waiting for arrival.
                Color.paper.opacity(isMac ? 0.99 : 1).ignoresSafeArea()
                    .overlay { WaitSpinner(size: spinnerSize) }
                    .id(pending)
                    .transition(.asymmetric(insertion: .identity, removal: .opacity))
            }
        }
    }


    /// Fades the old content of this area out when `key` changes, over whatever the area shows
    /// next. For areas whose content SwiftUI swaps in one frame: the main column between a chat and
    /// a page, the pane between its pages.
    ///
    /// The strip under the bar at the top is left out of the picture (the top safe area, or `top`
    /// for a bar the area draws itself): the bar is not part of the swap, and an old title fading
    /// under the new one reads as a smear.
    ///
    /// The Mac swaps at once: its web views draw outside the app's layers, so there is no picture of
    /// the old content to fade.
    @ViewBuilder
    func fadeSwap<Key: Equatable>(_ key: Key, top: CGFloat = 0, enabled: Bool = true) -> some View {
#if os(macOS)
        self
#else
        overlay { SwapFade(key: key, top: top, enabled: enabled).ignoresSafeArea().allowsHitTesting(false) }
#endif
    }
}

private struct ReducedMotionAnimationModifier<V: Equatable>: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let value: V
    let animation: Animation

    func body(content: Content) -> some View {
        content.animation(reduceMotion ? nil : animation, value: value)
    }
}

#if os(iOS)
private struct SwapFade<Key: Equatable>: UIViewRepresentable {
    let key: Key
    let top: CGFloat
    var enabled: Bool = true

    final class Coordinator {
        var key: Key
        var wasEnabled: Bool
        init(key: Key, enabled: Bool) {
            self.key = key
            self.wasEnabled = enabled
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(key: key, enabled: enabled) }

    func makeUIView(context: Context) -> SwapFadeView { SwapFadeView() }

    /// Runs in the update that swaps the content, before that update reaches the screen: the
    /// picture taken here is still the old content.
    func updateUIView(_ view: SwapFadeView, context: Context) {
        let previouslyEnabled = context.coordinator.wasEnabled
        context.coordinator.wasEnabled = enabled
        guard context.coordinator.key != key else { return }
        context.coordinator.key = key
        // Only crossfade when the surface was already visible and enabled before this swap
        // (avoids snapshotting an offscreen drawer or the main chat underneath when opening
        // directly from chat).
        guard previouslyEnabled && enabled else { return }
        view.swap(top: top)
    }
}

final class SwapFadeView: UIView {
    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func swap(top: CGFloat) {
        let area = bounds.inset(by: UIEdgeInsets(top: max(top, safeAreaInsets.top), left: 0, bottom: 0, right: 0))
        guard let window, area.width > 2, area.height > 2 else { return }
        let frameInWindow = convert(area, to: window)
        guard window.bounds.contains(frameInWindow.insetBy(dx: 1, dy: 1)),
              let picture = window.resizableSnapshotView(from: frameInWindow, afterScreenUpdates: false,
                                                         withCapInsets: .zero) else { return }
        // A picture still fading is part of the one just taken.
        subviews.forEach { $0.removeFromSuperview() }
        picture.frame = area
        addSubview(picture)
        PageTransition.leave(picture)
    }
}
#endif
