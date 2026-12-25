#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI

/// Per-mount container view on the Mac that adopts a shared `WKWebView` (`SwarmWebView`) and its
/// native `ComposerView`. Mirrors the iOS `HostContainerView` ownership contract (`webView.owner`)
/// so two containers cross-fading on the same shared host never fight over it.
@MainActor
final class HostContainerView: NSView {
    weak var hostWebView: SwarmWebView?
    private weak var composer: ComposerView?
    private var lastAdoptedBounds: CGRect = .zero
    /// The Mac has no docked software keyboard; kept at 0 for shared `ChatWebHost` queries.
    let keyboardOverlap: CGFloat = 0
    var keyboardCovers: CGFloat { 0 }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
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
        hostWebView = nil
        lastAdoptedBounds = .zero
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
            adoptComposer(webView.composer)
            if hadFocus { webView.composer?.focus(quiet: true) }
            adopted = true
            MotionProbe.shared.watch(webView)
        } else if frameChanged {
            webView.frame = target
        }
        var composerResized = false
        if let composer, composer.superview === self, composer.frame != target {
            composer.frame = target
            composer.syncLayout(animated: false)
            composerResized = true
        }
        lastAdoptedBounds = target
        webView.onAttachToWindow?()
        if adopted || frameChanged {
            webView.onBoundsChange?(target.size)
        }
        if adopted || frameChanged || composerResized || notifyIfChanged {
            webView.onLayoutChange?()
        }
    }

    private func adoptComposer(_ next: ComposerView?) {
        composer = next
        guard let next else { return }
        next.removeFromSuperview()
        next.translatesAutoresizingMaskIntoConstraints = true
        next.autoresizingMask = []
        next.frame = bounds
        addSubview(next, positioned: .above, relativeTo: hostWebView)
        next.syncLayout(animated: false)
        MotionProbe.shared.keyboardDock = next
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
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
