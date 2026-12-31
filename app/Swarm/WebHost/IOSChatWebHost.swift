import AgentixCore
import Foundation
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - SwiftUI host wrapper

/// Per-mount container view that adopts a shared `WKWebView` and its native composer. Two containers
/// can be on screen with the same web view at once (Home and a chat cross-fading in the root of the
/// detail stack, both on `nav.rootHost`). Only the last one SwiftUI created or updated owns it
/// (`webView.owner`); the other leaves it alone. Build 48 let both re-adopt it from `layoutSubviews`,
/// and each move re-laid out the other: the main thread spun forever and iOS killed the app whenever
/// a chat was opened from Home.
///
/// The web view always fills the container: the keyboard never resizes the page. The composer is a
/// UIKit view over it, held above the keyboard in the keyboard's own animation (`keyboardChanged`),
/// and the page only hears how much of its foot the composer covers (`ChatWebHost.composerCovers`).
#if os(iOS)
/// Ends editing in the composer when the page is tapped, as a tap outside a web field did. Watched at
/// `UIWindow.sendEvent` (`Trace.input`), outside WebKit's gesture recognizers, which keep a recognizer
/// on the web view from seeing a tap; the page still gets the tap (links, folds, buttons).
@MainActor
enum TranscriptTap {
    private static var start: (point: CGPoint, time: TimeInterval)?

    static func handle(_ event: UIEvent, in window: UIWindow) {
        guard event.type == .touches, let touches = event.allTouches, touches.count == 1,
              let touch = touches.first, touch.type == .direct else { start = nil; return }
        switch touch.phase {
        case .began:
            start = (touch.location(in: window), touch.timestamp)
        case .ended:
            defer { start = nil }
            guard let start, touch.timestamp - start.time < 0.5 else { return }
            let p = touch.location(in: window)
            guard hypot(p.x - start.point.x, p.y - start.point.y) < 10 else { return }
            // The page, or its container while the page is still faded out before its first paint.
            var view = touch.view
            var composer: ComposerView?
            while let v = view {
                if v is ComposerView { return }
                if let web = v as? SwarmWebView { composer = web.composer; break }
                if let host = v as? HostContainerView { composer = host.hostWebView?.composer; break }
                view = v.superview
            }
            guard let composer, composer.isEditing else { return }
            if MotionProbe.enabled { MotionProbe.log("transcript tap") }
            composer.blur()
        case .cancelled:
            start = nil
        default:
            break
        }
    }
}
#endif

#if os(iOS)
/// Click-through UIKit host for the native iOS/iPadOS 27 Liquid Glass selection annotator,
/// mounted inside `HostContainerView` strictly above `SwarmWebView` and below `ComposerView`.
@MainActor
private final class IOSSelectionAnnotatorHostView: UIView {
    private let hostingController: UIHostingController<WebSelectionAnnotatorOverlay>
    private var activeHitRect: CGRect?

    init(model: SelectionAnchorModel) {
        hostingController = UIHostingController(rootView: WebSelectionAnnotatorOverlay(anchor: model))
        super.init(frame: .zero)
        backgroundColor = .clear
        isOpaque = false
        hostingController.view.backgroundColor = .clear
        hostingController.view.isOpaque = false
        hostingController.safeAreaRegions = []
        hostingController.view.translatesAutoresizingMaskIntoConstraints = true
        hostingController.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(hostingController.view)
        isHidden = (model.current == nil)
        model.onPresenceChanged = { [weak self] present in
            guard let self else { return }
            self.isHidden = !present
            if !present { self.activeHitRect = nil }
        }
        model.onHitRectChanged = { [weak self] rect in
            self?.activeHitRect = rect
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        if hostingController.view.frame != bounds {
            hostingController.view.frame = bounds
        }
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, let hitRect = activeHitRect else { return nil }
        guard hitRect.insetBy(dx: -8, dy: -8).contains(point) else { return nil }
        return super.hitTest(point, with: event)
    }
}

final class HostContainerView: UIView {
    weak var hostWebView: SwarmWebView?
    private weak var composer: ComposerView?
    private var annotatorOverlay: IOSSelectionAnnotatorHostView?
    private var composerConstraints: [NSLayoutConstraint] = []
    private var composerHeight: NSLayoutConstraint?
    private var composerBottom: NSLayoutConstraint?
    /// The docked software keyboard's overlap with this container's foot (0 when it is down).
    private(set) var keyboardOverlap: CGFloat = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// SwiftUI made or updated this container: it owns the web view from now on.
    func claim(_ webView: SwarmWebView) {
        hostWebView = webView
        webView.owner = self
        adopt()
    }

    /// Lets go of the web view; a container still showing it takes it back on its next layout.
    func release() {
        if hostWebView?.owner === self { hostWebView?.owner = nil }
        annotatorOverlay?.removeFromSuperview()
        annotatorOverlay = nil
        hostWebView = nil
    }

    private func adopt(notifyIfChanged: Bool = false) {
        guard window != nil, let webView = hostWebView else { return }
        if webView.owner == nil { webView.owner = self }
        guard webView.owner === self else { return }
        var target = bounds
        target.size.height += footGap
        // Skip zero-width/zero-height transient mounts (e.g. `didMoveToWindow` before
        // `layoutSubviews`) so WebKit/UIKit never lays out `_UIScrollViewScrollIndicator` at x = 0
        //.
        guard ScrollIndicatorPolicy.canAdoptFrame(target) else { return }
        var adopted = false
        let frameChanged = webView.frame != target
        if webView.superview !== self || frameChanged {
            Trace.log("web_frame", ["from": webView.frame, "to": target, "adopt": webView.superview !== self,
                                    "safe": safeAreaInsets, "animating": UIView.inheritedAnimationDuration > 0])
        }
        // Layout often runs inside someone else's animation (a navigation push, the keyboard, a
        // SwiftUI transaction). The page must not ride it from its last container's frame.
        UIView.performWithoutAnimation {
            if webView.superview !== self {
                // Leaving the window hierarchy resigns first responder, and the composer is often
                // focused just before SwiftUI moves the shared page into the screen that asked for it
                // Keep the focus through the move.
                let hadFocus = webView.composer?.isEditing == true
                webView.removeFromSuperview()
                webView.translatesAutoresizingMaskIntoConstraints = true
                webView.autoresizingMask = []
                webView.frame = target
                insertSubview(webView, at: 0)
                adoptAnnotatorOverlay(webView.selectionAnchor)
                adoptComposer(webView.composer)
                // The page went to another screen: the cursor stays in
                // the composer but the software keyboard goes down, as WebKit's focus did.
                if hadFocus { webView.composer?.focus(quiet: true) }
                adopted = true
                MotionProbe.shared.watch(webView)
            } else if frameChanged {
                webView.frame = target
            }
            if let annotatorOverlay, annotatorOverlay.superview === self, annotatorOverlay.frame != bounds {
                annotatorOverlay.frame = bounds
            }
            if adopted || frameChanged, webView.scrollView.verticalScrollIndicatorInsets != .zero {
                webView.scrollView.verticalScrollIndicatorInsets = .zero
            }
        }
        webView.onAttachToWindow?()
        if adopted || frameChanged {
            webView.onBoundsChange?(target.size)
        }
        if adopted || frameChanged || notifyIfChanged {
            webView.onLayoutChange?()
        }
    }

    private var selectionKeyboardInset: CGFloat {
        guard keyboardOverlap > 1 else { return 0 }
        guard let composer, !composer.isHidden else { return keyboardOverlap }
        let safeBottom = window?.safeAreaInsets.bottom ?? safeAreaInsets.bottom
        return keyboardOverlap + composer.contentHeight + composer.bottomPadding(safeBottom: safeBottom, keyboardUpOverride: true)
    }

    private func adoptAnnotatorOverlay(_ model: SelectionAnchorModel?) {
        annotatorOverlay?.removeFromSuperview()
        annotatorOverlay = nil
        guard let model else { return }
        model.keyboardInset = selectionKeyboardInset
        let overlay = IOSSelectionAnnotatorHostView(model: model)
        overlay.translatesAutoresizingMaskIntoConstraints = true
        overlay.autoresizingMask = []
        overlay.frame = bounds
        if let webView = hostWebView, webView.superview === self {
            insertSubview(overlay, aboveSubview: webView)
        } else {
            addSubview(overlay)
        }
        annotatorOverlay = overlay
    }

    private func adoptComposer(_ next: ComposerView?) {
        NSLayoutConstraint.deactivate(composerConstraints)
        composerConstraints = []
        composer = next
        guard let next else { return }
        // The composer moves between containers with its page (Home, then a chat). Its height
        // constraint involves only the composer, so leaving the last container does not remove it:
        // two heights fought and the composer kept the old one, its panel cut off at the foot.
        NSLayoutConstraint.deactivate(next.hostConstraints)
        next.removeFromSuperview()
        next.translatesAutoresizingMaskIntoConstraints = false
        addSubview(next)
        let height = next.heightAnchor.constraint(equalToConstant: composerTargetHeight)
        let bottom = next.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -max(0, keyboardOverlap))
        composerConstraints = [
            next.leadingAnchor.constraint(equalTo: leadingAnchor),
            next.trailingAnchor.constraint(equalTo: trailingAnchor),
            bottom,
            height,
        ]
        composerHeight = height
        composerBottom = bottom
        next.hostConstraints = composerConstraints
        NSLayoutConstraint.activate(composerConstraints)
        MotionProbe.shared.keyboardDock = next
        next.keyboardUp = keyboardOverlap > 1
        layoutIfNeeded()
    }

    private var composerTargetHeight: CGFloat {
        guard let composer, !composer.isHidden else { return 0 }
        return composer.contentHeight + composer.bottomPadding(safeBottom: window?.safeAreaInsets.bottom ?? safeAreaInsets.bottom)
    }

    /// Composer height at rest (without the docked keyboard), used to compute the exact extra
    /// bottom clearance added by the keyboard (`keyboardExtraCovers`).
    var restComposerCovers: CGFloat {
        guard let composer, !composer.isHidden else { return 0 }
        let safeBottom = window?.safeAreaInsets.bottom ?? safeAreaInsets.bottom
        return composer.contentHeight + composer.bottomPadding(safeBottom: safeBottom, keyboardUpOverride: false)
    }

    /// How much of the page's foot the composer covers, with the keyboard under it: what the page keeps
    /// its transcript clear of. Worked out from the keyboard's frame rather than read off the composer,
    /// whose place moves inside the keyboard's own animation.
    var composerCovers: CGFloat {
        guard let composer, !composer.isHidden else { return 0 }
        return composerTargetHeight + keyboardCovers
    }

    /// Extra bottom height introduced by the docked keyboard over resting composer clearance (0 when down).
    var keyboardExtraCovers: CGFloat {
        max(0, composerCovers - restComposerCovers)
    }

    /// How much of the page's foot the docked keyboard covers.
    var keyboardCovers: CGFloat { keyboardOverlap > 1 ? keyboardOverlap + footGap : 0 }

    /// On iPhone SwiftUI takes the home indicator's strip off this container while a keyboard is up
    /// (874 to 840 pt, at once, as the keyboard starts to rise). The page keeps reaching the window's
    /// foot: a web view 34 pt shorter cut its pinned end short of the bottom, so the chat no longer
    /// counted as pinned and stayed behind the rising composer.
    private var footGap: CGFloat {
        guard Idiom.isPhone, let window else { return 0 }
        let gap = window.bounds.maxY - convert(bounds, to: window).maxY
        return gap > 0.5 && gap <= window.safeAreaInsets.bottom + 0.5 ? gap : 0
    }

    private var keyboardAnimationSeq = 0
    private var keyboardAnimating = false
    private var keyboardAnimationEnds: CFTimeInterval = 0
    private var keyboardAnimationCurve: UInt = 7

    var isKeyboardAnimating: Bool { keyboardAnimating }

    /// Remaining duration and curve of an in-flight keyboard animation so a mid-flight `footGap`
    /// adjustment retargets smoothly instead of snapping with `duration: 0`.
    var keyboardAnimationRemaining: (duration: Double, curveRaw: UInt)? {
        guard keyboardAnimating else { return nil }
        let remaining = keyboardAnimationEnds - CACurrentMediaTime()
        guard remaining > 0.01 else { return nil }
        return (remaining, keyboardAnimationCurve)
    }

    /// The composer's height changed (a line more, a recording, an error). Interactive draft growth/shrink
    /// eases smoothly with a spring; session switches and keyboard transitions stay immediate or use the keyboard curve.
    func composerChanged(animated: Bool = false) {
        let h = composerTargetHeight
        guard let composerHeight, abs(composerHeight.constant - h) > 0.25 else { return }
        if animated, window != nil, !UIAccessibility.isReduceMotionEnabled {
            composerHeight.constant = h
            // While the keyboard moves (a photo comes in as the picker closes), the new height joins
            // what is left of that move: the foot rides the keyboard and only the top edge grows.
            if let left = keyboardAnimationRemaining {
                UIView.animate(withDuration: left.duration, delay: 0, // design-lint: allow (the keyboard's own timing)
                               options: UIView.AnimationOptions(rawValue: left.curveRaw << 16)
                                   .union([.beginFromCurrentState, .allowUserInteraction])) {
                    self.layoutIfNeeded()
                }
            } else {
                UIView.animate(springDuration: Motion.surfaceResponse, bounce: Motion.surfaceBounce,
                               options: [.beginFromCurrentState, .allowUserInteraction]) {
                    self.layoutIfNeeded()
                }
            }
            return
        }
        UIView.performWithoutAnimation {
            composerHeight.constant = h
            layoutIfNeeded()
        }
    }

    /// The keyboard is coming up, going down or changing height: the composer rides on top of it in
    /// the keyboard's own animation. (`keyboardLayoutGuide` reports no keyboard in this app's
    /// windows, so the keyboard's frame comes from its notifications.)
    func keyboardChanged(overlap: CGFloat, duration: Double, curveRaw: UInt) {
        keyboardOverlap = overlap
        hostWebView?.selectionAnchor?.keyboardInset = selectionKeyboardInset
        guard let composer else { return }
        let apply = {
            composer.keyboardUp = overlap > 1
            self.composerBottom?.constant = -max(0, overlap)
            self.composerHeight?.constant = self.composerTargetHeight
            self.layoutIfNeeded()
        }
        if duration > 0.01, window != nil {
            keyboardAnimationSeq &+= 1
            let seq = keyboardAnimationSeq
            keyboardAnimating = true
            keyboardAnimationEnds = CACurrentMediaTime() + duration
            keyboardAnimationCurve = curveRaw
            UIView.animate(withDuration: duration, delay: 0, // design-lint: allow (the keyboard's own timing)
                           options: UIView.AnimationOptions(rawValue: curveRaw << 16).union([.beginFromCurrentState, .allowUserInteraction]),
                           animations: apply) { _ in
                if self.keyboardAnimationSeq == seq {
                    self.keyboardAnimating = false
                    self.keyboardAnimationEnds = 0
                }
            }
        } else {
            keyboardAnimating = false
            keyboardAnimationEnds = 0
            UIView.performWithoutAnimation(apply)
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        adopt(notifyIfChanged: true)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        adopt(notifyIfChanged: false)
        // A keyboard or window resize can move the dock without changing its bounds.
        if composer?.superview === self { composer?.setNeedsLayout() }
        // The composer's height follows its content in every pass, whoever changed it.
        if let composerHeight, abs(composerHeight.constant - composerTargetHeight) > 0.25 {
            composerHeight.constant = composerTargetHeight
        }
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        composerChanged()
        adopt(notifyIfChanged: true)
    }
}

struct ChatWebView: UIViewRepresentable {
    let host: ChatWebHost

    func makeUIView(context: Context) -> HostContainerView {
        let container = HostContainerView()
        container.claim(host.webView)
        return container
    }

    func updateUIView(_ uiView: HostContainerView, context: Context) {
        if uiView.hostWebView !== host.webView || host.webView.owner == nil { uiView.claim(host.webView) }
    }

    static func dismantleUIView(_ uiView: HostContainerView, coordinator: ()) {
        // Never remove `host.webView` if a newer container has already adopted it.
        uiView.release()
    }
}
#endif
