#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI

/// Click-through AppKit overlay hosting the native macOS 27 Liquid Glass selection annotator
/// directly above `SwarmWebView` and strictly below `ComposerView` popovers.
@MainActor
private final class MacSelectionAnnotatorHostView: NSView {
    override var isFlipped: Bool { true }
    private let model: SelectionAnchorModel
    private let hostingView: NSHostingView<WebSelectionAnnotatorOverlay>
    private var activeHitRect: CGRect?
    private nonisolated(unsafe) var resignObserver: NSObjectProtocol?

    init(model: SelectionAnchorModel) {
        self.model = model
        self.hostingView = NSHostingView(rootView: WebSelectionAnnotatorOverlay(anchor: model))
        super.init(frame: .zero)
        wantsLayer = true
        hostingView.translatesAutoresizingMaskIntoConstraints = true
        hostingView.autoresizingMask = []
        // `HostContainerView` extends full-bleed under the macOS window toolbar while WKWebView JS
        // `getBoundingClientRect()` coordinates start at `y = 0` (`bounds.minY`). Strip container
        // safe areas (mirroring `IOSSelectionAnnotatorHostView`) so the Reply capsule renders at
        // exact web coordinates strictly above the first selected line instead of shifting down by
        // the titlebar height (~52-66pt).
        hostingView.safeAreaRegions = []
        hostingView.layer?.backgroundColor = NSColor.clear.cgColor
        addSubview(hostingView)
        isHidden = (model.current == nil)
        model.onPresenceChanged = { [weak self] present in
            guard let self else { return }
            if !present, let win = self.window,
               let responder = win.firstResponder as? NSView,
               responder.isDescendant(of: self) {
                // Resign cleanly to the window rather than letting AppKit's key-view loop jump
                // focus into an unrelated text field (e.g. sidebar search) when the capsule hides.
                win.makeFirstResponder(nil)
            }
            self.isHidden = !present
            if !present { self.activeHitRect = nil }
        }
        model.onHitRectChanged = { [weak self] rect in
            self?.activeHitRect = rect
        }
    }

    override func layout() {
        super.layout()
        if hostingView.frame != bounds {
            hostingView.frame = bounds
        }
    }

    deinit {
        if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let resignObserver {
            NotificationCenter.default.removeObserver(resignObserver)
            self.resignObserver = nil
        }
        guard let window else { return }
        resignObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didResignKeyNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.model.handleWindowResignedKey() }
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, let hitRect = activeHitRect else { return nil }
        let local = convert(point, from: superview)
        guard hitRect.insetBy(dx: -6, dy: -6).contains(local) else { return nil }
        return super.hitTest(point)
    }
}

/// Per-mount container view on the Mac that adopts a shared `WKWebView` (`SwarmWebView`) and its
/// native `ComposerView`. Mirrors the iOS `HostContainerView` ownership contract (`webView.owner`)
/// so two containers cross-fading on the same shared host never fight over it.
@MainActor
final class HostContainerView: NSView {
    weak var hostWebView: SwarmWebView?
    private weak var composer: ComposerView?
    private var annotatorOverlay: MacSelectionAnnotatorHostView?
    private var lastAdoptedBounds: CGRect = .zero
    private nonisolated(unsafe) var windowActiveObservers: [NSObjectProtocol] = []
    /// The Mac has no docked software keyboard; kept at 0 for shared `ChatWebHost` queries.
    let keyboardOverlap: CGFloat = 0
    var keyboardCovers: CGFloat { 0 }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
    }

    deinit {
        for observer in windowActiveObservers { NotificationCenter.default.removeObserver(observer) }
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
        clearWindowActiveObservers()
        if hostWebView?.owner === self { hostWebView?.owner = nil }
        annotatorOverlay?.removeFromSuperview()
        annotatorOverlay = nil
        hostWebView = nil
        lastAdoptedBounds = .zero
    }

    private func clearWindowActiveObservers() {
        for observer in windowActiveObservers { NotificationCenter.default.removeObserver(observer) }
        windowActiveObservers.removeAll()
    }

    private func installWindowActiveObservers() {
        clearWindowActiveObservers()
        guard let window else { return }
        let center = NotificationCenter.default
        let winNames: [Notification.Name] = [
            NSWindow.didBecomeMainNotification,
            NSWindow.didResignMainNotification,
            NSWindow.didBecomeKeyNotification,
            NSWindow.didResignKeyNotification,
        ]
        let appNames: [Notification.Name] = [
            NSApplication.didBecomeActiveNotification,
            NSApplication.didResignActiveNotification,
        ]
        windowActiveObservers = winNames.map { name in
            center.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.syncWindowActive() }
            }
        } + appNames.map { name in
            center.addObserver(forName: name, object: NSApp, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.syncWindowActive() }
            }
        }
        syncWindowActive()
    }

    private func syncWindowActive() {
        guard let window, let webView = hostWebView, webView.owner === self else { return }
        let active = NSApp.isActive && (window.isMainWindow || window.isKeyWindow)
        webView.onWindowActiveChange?(active)
    }

    /// How much of the page's foot the composer covers: what the page keeps its transcript clear of.
    var composerCovers: CGFloat {
        guard let composer, !composer.isHidden else { return 0 }
        return composer.contentHeight + composer.bottomPadding(safeBottom: 0)
    }

    /// The composer's height changed (a line more, a quote pill, attachments, a recording, an error).
    func composerChanged(animated: Bool = false) {
        guard let composer, composer.superview === self else { return }
        if composer.frame != bounds {
            composer.frame = bounds
        }
        composer.syncLayout(animated: animated)
    }

    private func adopt(notifyIfChanged: Bool = false) {
        guard window != nil, let webView = hostWebView else { return }
        if webView.owner == nil { webView.owner = self }
        guard webView.owner === self else { return }
        if windowActiveObservers.isEmpty { installWindowActiveObservers() }
        let target = bounds
        guard ScrollIndicatorPolicy.canAdoptFrame(target) else { return }
        var adopted = false
        let frameChanged = webView.frame != target || lastAdoptedBounds != target
        if webView.superview !== self || frameChanged {
            Trace.log("web_frame", ["from": webView.frame, "to": target, "adopt": webView.superview !== self])
        }
        if webView.superview !== self {
            let hadFocus = webView.composer?.isEditing == true
            webView.removeFromSuperview()
            webView.translatesAutoresizingMaskIntoConstraints = true
            webView.autoresizingMask = []
            webView.frame = target
            addSubview(webView, positioned: .below, relativeTo: nil)
            adoptAnnotatorOverlay(webView.selectionAnchor, above: webView)
            adoptComposer(webView.composer)
            if hadFocus { webView.composer?.focus(quiet: true) }
            adopted = true
            MotionProbe.shared.watch(webView)
        } else if frameChanged {
            webView.frame = target
        }
        if let annotatorOverlay, annotatorOverlay.superview === self, annotatorOverlay.frame != target {
            annotatorOverlay.frame = target
        }
        var composerResized = false
        if let composer, composer.superview === self, composer.frame != target {
            composer.frame = target
            composer.syncLayout(animated: false)
            composerResized = true
        }
        lastAdoptedBounds = target
        webView.onAttachToWindow?()
        syncWindowActive()
        if adopted || frameChanged {
            webView.onBoundsChange?(target.size)
        }
        if adopted || frameChanged || composerResized || notifyIfChanged {
            webView.onLayoutChange?()
        }
    }

    private func adoptAnnotatorOverlay(_ model: SelectionAnchorModel?, above webView: SwarmWebView) {
        annotatorOverlay?.removeFromSuperview()
        annotatorOverlay = nil
        guard let model else { return }
        let overlay = MacSelectionAnnotatorHostView(model: model)
        overlay.translatesAutoresizingMaskIntoConstraints = true
        overlay.autoresizingMask = []
        overlay.frame = bounds
        addSubview(overlay, positioned: .above, relativeTo: webView)
        annotatorOverlay = overlay
    }

    private func adoptComposer(_ next: ComposerView?) {
        composer = next
        guard let next else { return }
        next.removeFromSuperview()
        next.translatesAutoresizingMaskIntoConstraints = true
        next.autoresizingMask = []
        next.frame = bounds
        let anchorView: NSView? = annotatorOverlay ?? hostWebView
        addSubview(next, positioned: .above, relativeTo: anchorView)
        next.syncLayout(animated: false)
        MotionProbe.shared.keyboardDock = next
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        installWindowActiveObservers()
        adopt(notifyIfChanged: true)
    }

    override func layout() {
        super.layout()
        adopt(notifyIfChanged: false)
    }
}

struct ChatWebView: NSViewRepresentable {
    let host: ChatWebHost

    func makeNSView(context: Context) -> HostContainerView {
        let container = HostContainerView()
        container.claim(host.webView)
        return container
    }

    func updateNSView(_ nsView: HostContainerView, context: Context) {
        if nsView.hostWebView !== host.webView || host.webView.owner == nil {
            nsView.claim(host.webView)
        }
    }

    static func dismantleNSView(_ nsView: HostContainerView, coordinator: ()) {
        nsView.release()
    }
}
#endif
