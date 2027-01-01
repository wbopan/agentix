import AgentixCore
import Foundation
#if os(iOS)
import GameController
import UIKit.UIGestureRecognizerSubclass
#endif
import ObjectiveC.runtime
import PhotosUI
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import UniformTypeIdentifiers
import WebKit
import CryptoKit

// MARK: - JS -> Swift actions

struct IncomingAttachment: Sendable {
    var id: String?
    var name: String
    var mime: String
    var dataBase64: String?
    var localFile: Attachment? = nil

    @MainActor
    func resolve() -> Attachment? {
        if let localFile { return localFile }
        if let id, let staged = ChatMediaCache.shared.draft(id) {
            return staged
        }
        guard var b64 = dataBase64, !b64.isEmpty else { return nil }
        if let comma = b64.firstIndex(of: ","), b64.hasPrefix("data:") {
            b64 = String(b64[b64.index(after: comma)...])
        }
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else { return nil }
        return Attachment(name: name.isEmpty ? "image.jpg" : name, mime: mime.isEmpty ? "application/octet-stream" : mime, data: data)
    }
}

enum WebAction: Sendable {
    case send(text: String, mode: String, attachments: [IncomingAttachment])
    case stop
    case retry(itemId: String)
    case editPending(itemId: String)
    case discard(itemId: String)
    case loadOlder
    case setModel(model: String)
    case setMode(mode: String)
    case openSession(sessionId: String)
    case answer(questionId: String, payload: String)
    case openStep(itemId: String)
    case openReasoning(fromId: String)
    case openBoardMessage(BoardMessage)
    case openMember(sessionId: String)
    case openLink(url: URL)
    case openArtifact(sessionId: String?, relPath: String, url: String?)
    case openSwarmPane(target: String?, seq: Int?, channel: String?, focus: String?)
    case openFileLink(path: String, lineStart: Int?, lineEnd: Int?, href: String?)
    case fileState(viewKind: String, mode: String, canToggleMode: Bool, wrap: Bool, headingCount: Int, source: String)
    case loadFileChunk(kind: String, offset: Int, nextOffset: Int)
    case openArchiveMember(archivePath: String, member: String)
    case pickPhotos
    case pickFiles
    case previewImage(urls: [String], index: Int, sourceRect: CGRect? = nil)
    case draftChanged(sessionId: String, text: String)
    case copyText(text: String)
    case showMarkdown(text: String)
    case annotateText(DraftAnnotation)
    case unfocusedEnter
    case retryLoad
    case openAgentMenu(sessionId: String?, rect: CGRect, tab: String? = nil)
    /// The model picker (ModelPicker.swift) at the chip above the composer or at +.
    case openModelPicker(rect: CGRect)
}

// MARK: - WKWebView subclass (transparent + Liquid Glass + clean iOS keyboard)

final class SwarmWebView: WKWebView {
    /// True when the user has a non-empty text selection inside a chat message (synced from JS).
    var canReplySelection = false
    /// True while a DOM editable input, sandboxed iframe, or keyboard-focused (`:focus-visible`) control owns Space in JS.
    var domOwnsKey = false
    /// Invoked when the user picks "Reply" from the native iOS edit menu or macOS context menu.
    var onReplySelection: (() -> Void)?
    /// The selected agent turn's own actions (Copy Message, View Markdown, steps), synced from JS with
    /// the selection and added to the same menu; a pick goes back to the page by id.
    var selectionActions: [(id: String, title: String, icon: String)] = []
    var onSelectionAction: ((String) -> Void)?
    /// The native composer laid over this page (`HostContainerView` adopts it with the page); nil
    /// for pages without one (an artifact).
    var composer: ComposerView?
    /// Native Liquid Glass floating selection annotator model bound to this page's `HostContainerView`.
    var selectionAnchor: SelectionAnchorModel?

#if os(iOS)
    /// The keyboard of the native composer is none of the page's business. WebKit otherwise takes it
    /// for its own (the keyboard comes from another process, so it counts as one WebKit must avoid)
    /// and shrinks and scrolls the page's visual viewport under it: the fixed boxes and the page's
    /// end moved by the keyboard's height a second time. A field of the page itself (a question's
    /// answer) still gets WebKit's own keyboard handling.
    @objc(_shouldUpdateKeyboardWithInfo:)
    private func swarmShouldUpdateKeyboard(withInfo info: NSDictionary?) -> Bool {
        guard pageOwnsKeyboard else { return false }
        return Self.webKitShouldUpdateKeyboard(self, info)
    }

    /// WebKit takes the keyboard's frame once it settled without asking `_shouldUpdateKeyboardWithInfo:`;
    /// it gets the keyboard as down unless its own field has it.
    @objc(_keyboardDidChangeFrame:)
    private func swarmKeyboardDidChangeFrame(_ note: NSNotification) {
        guard let original = Self.webKitKeyboardDidChangeFrame else { return }
        if pageOwnsKeyboard { return original(self, note) }
        var info = note.userInfo ?? [:]
        let screen = window?.windowScene?.screen.bounds ?? bounds
        info[UIResponder.keyboardFrameEndUserInfoKey] = NSValue(cgRect: CGRect(x: 0, y: screen.maxY, width: screen.width, height: 0))
        original(self, NSNotification(name: note.name, object: note.object, userInfo: info))
    }

    private var pageOwnsKeyboard: Bool { scrollView.subviews.contains(where: { $0.isFirstResponder }) }

    private static let webKitShouldUpdateKeyboard: (WKWebView, NSDictionary?) -> Bool = {
        let sel = NSSelectorFromString("_shouldUpdateKeyboardWithInfo:")
        guard let method = class_getInstanceMethod(WKWebView.self, sel) else { return { _, _ in true } }
        typealias Imp = @convention(c) (AnyObject, Selector, NSDictionary?) -> Bool
        let imp = unsafeBitCast(method_getImplementation(method), to: Imp.self)
        return { imp($0, sel, $1) }
    }()

    private static let webKitKeyboardDidChangeFrame: ((WKWebView, NSNotification) -> Void)? = {
        let sel = NSSelectorFromString("_keyboardDidChangeFrame:")
        guard let method = class_getInstanceMethod(WKWebView.self, sel) else { return nil }
        typealias Imp = @convention(c) (AnyObject, Selector, NSNotification) -> Void
        let imp = unsafeBitCast(method_getImplementation(method), to: Imp.self)
        return { imp($0, sel, $1) }
    }()
#endif
    /// The container that shows this web view; see `HostContainerView`.
    weak var owner: HostContainerView?
    /// Invoked when this web view gains first responder or user interaction, for active-pane routing.
    var onInteraction: (() -> Void)?
    /// Invoked when `HostContainerView` attaches this web view to a window (used to lazily reload after WebContent termination).
    var onAttachToWindow: (() -> Void)?
    /// Invoked whenever `HostContainerView` adopts or resizes this web view to a valid non-zero size.
    var onBoundsChange: ((CGSize) -> Void)?
    /// Invoked when `HostContainerView` attaches to a window or its safe area changes.
    var onLayoutChange: (() -> Void)?
    /// Invoked on macOS when the hosting window gains or loses active focus.
    var onWindowActiveChange: ((Bool) -> Void)?

#if os(iOS)
    /// The bottom safe area the page sees (`env(safe-area-inset-bottom)`) is the window's, as far as
    /// this view reaches down to it. SwiftUI hands the views under a root that ignores the keyboard
    /// a bottom safe area of 0 while any keyboard is up, an external keyboard's shortcut bar included,
    /// so on the iPad the composer lost its 20 pt above the home indicator whenever it had focus and
    /// got it back on blur: it sank on focus and rose on blur.
    override var safeAreaInsets: UIEdgeInsets {
        var insets = super.safeAreaInsets
        guard let window else { return insets }
        let gap = window.bounds.maxY - convert(bounds, to: window).maxY
        insets.bottom = max(insets.bottom, window.safeAreaInsets.bottom - max(0, gap))
        return insets
    }
#endif

#if os(macOS)
    /// macOS 27's `NSCampoLightweightUIController` ("Ask Siri" / "Summarize" / "Create Key Points")
    /// gates visibility on `allowsWritingToolsAffordance` (public AppKit property from `NSTextField.h`)
    /// via `NSTextInputContext` and ignores `WKWebViewConfiguration.writingToolsBehavior = .none` on
    /// read-only range selections. Returning `false` suppresses the floating system affordance cleanly.
    @objc var allowsWritingToolsAffordance: Bool { false }

    /// WebKit keeps first responder on its own subviews, so check whether the window's first
    /// responder is in this page or in the composer laid over it.
    var containsFirstResponder: Bool {
        guard let responder = window?.firstResponder as? NSView else { return false }
        return responder.isDescendant(of: self) || composer.map { responder.isDescendant(of: $0) } == true
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onInteraction?() }
        return ok
    }

    /// A click anywhere on the page (the transcript, not only the composer) picks this page for
    /// shortcuts, and ends editing in the composer as a click outside a text field does.
    override func mouseDown(with event: NSEvent) {
        onInteraction?()
        if composer?.isEditing == true { composer?.blur() }
        super.mouseDown(with: event)
    }

    private var trackpadFingers = "rest"

    /// Forwards trackpad finger/momentum phases to `window.SwarmChat?.trackpad` before WebKit sees
    /// the wheel event so swipe-to-quote follows fingers and ignores momentum coasting.
    private func forwardTrackpadPhase(_ event: NSEvent) {
        let state: String
        if !event.phase.intersection([.began, .stationary, .changed]).isEmpty {
            state = "down"
        } else if !event.phase.intersection([.ended, .cancelled]).isEmpty
            || !event.momentumPhase.intersection([.began, .stationary, .changed]).isEmpty {
            state = "lift"
        } else if !event.momentumPhase.intersection([.ended, .cancelled]).isEmpty {
            state = "rest"
        } else {
            return
        }
        guard state != trackpadFingers else { return }
        trackpadFingers = state
        evaluateJavaScript("window.SwarmChat?.trackpad?.('\(state)')", completionHandler: nil)
    }

    /// Cancels in-flight trackpad swipe-to-quote state without committing when native swipe navigation claims a gesture.
    func resetTrackpadGesture() {
        trackpadFingers = "rest"
        evaluateJavaScript("window.SwarmChat?.trackpad?.('cancel')", completionHandler: nil)
    }

    override func scrollWheel(with event: NSEvent) {
        onInteraction?()
        forwardTrackpadPhase(event)
        super.scrollWheel(with: event)
    }

    /// The page's right-click menu gets Reply for a selection, and the selected turn's own actions.
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        guard canReplySelection else { return }
        var items: [NSMenuItem] = [MenuAction.item("Reply", symbol: "arrowshape.turn.up.left") { [weak self] in
            self?.onReplySelection?()
        }]
        for action in selectionActions {
            items.append(MenuAction.item(action.title, symbol: action.icon) { [weak self] in
                self?.onSelectionAction?(action.id)
            })
        }
        menu.insertItem(.separator(), at: 0)
        for item in items.reversed() { menu.insertItem(item, at: 0) }
    }
#else
    /// WebKit keeps first responder on its inner content view, so check the whole subtree, and the
    /// composer laid over the page.
    var containsFirstResponder: Bool {
        func walk(_ v: UIView) -> Bool { v.isFirstResponder || v.subviews.contains(where: walk) }
        return walk(self) || composer.map(walk) == true
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onInteraction?() }
        return ok
    }

    /// A click or touch anywhere on the page (the transcript, not only the composer) picks this page for shortcuts.
    /// WebKit leaves first responder where it was on such a click, so it cannot tell which page was picked.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        if hit != nil, let type = event?.type, type == .touches || type == .scroll { onInteraction?() }
        return hit
    }

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        let reply = UICommand(
            title: "Reply",
            image: UIImage(systemName: "arrowshape.turn.up.left"),
            action: #selector(replySelection(_:))
        )
        let menu = UIMenu(
            title: "",
            image: nil,
            identifier: UIMenu.Identifier("dev.agentix.reply"),
            options: .displayInline,
            children: [reply]
        )
        builder.insertSibling(menu, beforeMenu: .standardEdit)
        guard canReplySelection, !selectionActions.isEmpty else { return }
        let turn = UIMenu(
            title: "",
            image: nil,
            identifier: UIMenu.Identifier("dev.agentix.turn"),
            options: .displayInline,
            children: selectionActions.map {
                UICommand(title: $0.title, image: UIImage(systemName: $0.icon),
                          action: #selector(selectionAction(_:)), propertyList: $0.id)
            }
        )
        builder.insertSibling(turn, afterMenu: .standardEdit)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(replySelection(_:)) {
            return canReplySelection
        }
        if action == #selector(selectionAction(_:)) {
            return canReplySelection && !selectionActions.isEmpty
        }
        return super.canPerformAction(action, withSender: sender)
    }

    @objc private func replySelection(_ sender: Any?) {
        onReplySelection?()
    }

    @objc private func selectionAction(_ sender: Any?) {
        guard let id = (sender as? UICommand)?.propertyList as? String else { return }
        onSelectionAction?(id)
    }
#endif

#if os(iOS)
    override var inputAccessoryView: UIView? { nil }

    /// Removes WebKit's web-form toolbar (< > Done) from the inner `WKContentView` without using private selectors.
    func suppressFormAccessoryBar() {
        guard let contentView = scrollView.subviews.first(where: {
            String(describing: type(of: $0)).hasPrefix("WKContent")
        }) else { return }

        guard let originalClass = object_getClass(contentView) else { return }
        let originalName = String(cString: class_getName(originalClass))
        let suffix = "_SwarmNoAccessory"
        if originalName.hasSuffix(suffix) { return }

        let targetName = originalName + suffix
        let targetClass: AnyClass
        if let existing = objc_getClass(targetName) as? AnyClass {
            targetClass = existing
        } else {
            guard let allocated = objc_allocateClassPair(originalClass, targetName, 0) else { return }
            let block: @convention(block) (AnyObject) -> AnyObject? = { _ in nil }
            let imp = imp_implementationWithBlock(block)
            class_addMethod(allocated, #selector(getter: UIResponder.inputAccessoryView), imp, "@@:")
            objc_registerClassPair(allocated)
            targetClass = allocated
        }
        object_setClass(contentView, targetClass)
    }
#endif
}

// MARK: - ChatWebHost

/// Owns one transparent `WKWebView` serving `Swarm/Web/` at `swarm://app/` and authenticated
/// media at `swarm://api/` + `swarm://draft/`. Kept alive on `Nav.rootHost` for instant root chat
/// switches, while pushed worker conversations get their own isolated instance.
@MainActor
final class ChatWebHost {
    let webView: SwarmWebView
    var apiProvider: (() -> API)?
    /// Every agent's name and mark for the page's chips (`Mentions.labels`).
    var mentionProvider: (() async -> Data)?
    var onAction: ((WebAction) -> Void)?
    weak var draftStore: DraftStore?
    /// Optional delivery handler for text annotations on composerless hosts (`FileViewer`,
    /// `ArtifactPaneView`) that reports whether the annotation was actually accepted by the target
    /// composer so the inline Reply box never dismisses on a failed delivery.
    var onAnnotateText: ((DraftAnnotation) -> Bool)?
    var onConnectionAction: ((String) -> Void)?
    var onReadReached: ((String, Double) -> Void)?
    var onWebReadSupport: ((Bool) -> Void)?
    var webReadSupport: Bool?
    var readVisit = ReadVisit()
    var otherRouteTitle: String?
    lazy var finder = DocumentFind(host: self)
    // Only the arrival of a transcript needs to wake pending navigation.
    // Keep all other WebKit state out of SwiftUI's dependency graph.
    @MainActor @Observable fileprivate final class Presentation {
        var session: String?
    }
    private let presentation = Presentation()
    /// Set only after the transcript is laid out, never for the delayed spinner.
    var presentedSession: String? {
        get { presentation.session }
        set { presentation.session = newValue }
    }
    var onTranscriptReady: (() -> Void)?
    /// Called when the WebContent process recovers after a termination and reaches `ready`.
    var onReloadReady: (() -> Void)?
    /// Called on user interaction inside this host so multi-pane shortcuts route to the active pane.
    var onInteraction: (() -> Void)? {
        didSet { webView.onInteraction = onInteraction }
    }
    /// Called whenever this host enters or leaves active voice recording (for window-level Return shortcut).
    var onVoiceRecordingChanged: ((Bool) -> Void)?
    var isVoiceRecording = false

    let bridge = Bridge()
    let initialURL: URL
    let hostMode: String?
    var ready = false
    var isReady: Bool { ready }
    var needsFullResync = false
    var needsReloadOnAttach = false
    var isHidden = false
    private var activeOwnerID: UUID?
    var hasUserScriptIcons = false
    var sentIcons = false
    var lastVoiceDraftsSignature: String?
    var latestBootstrap: [String: Any]?
    var queuedMessages: [[String: Any]] = []
    var currentTheme: String?
    var currentWindowActive = true
    var currentVoiceSessionID: String?
    var voiceController: VoiceInputController?

    // Coalesced patch queue (24 ms throttle window)
    var pendingPatchSession: String?
    var pendingPatchFields: [String: Any] = [:]
    var pendingUpsertOrder: [String] = []
    var pendingUpsertByID: [String: [String: Any]] = [:]
    var pendingRemove = Set<String>()
    var patchTask: Task<Void, Never>?

    /// Transcript display options, set in Settings > Display and shared by every web view.
    static let displayDefaults: [String: Any] = ["showEvents": false, "hideThinking": true, "hideRevive": false,
                                                  "showAgentMessages": false, "textScale": 1.0]
    static var display: [String: Double] {
        let d = UserDefaults.standard
        return ["showEvents": d.bool(forKey: "showEvents") ? 1 : 0, "hideThinking": d.bool(forKey: "hideThinking") ? 1 : 0,
                "hideRevive": d.bool(forKey: "hideRevive") ? 1 : 0,
                "showAgentMessages": d.bool(forKey: "showAgentMessages") ? 1 : 0,
                "textScale": d.double(forKey: "textScale")]
    }
    var sentDisplay: [String: Double] = [:]
    nonisolated(unsafe) var defaultsObserver: NSObjectProtocol?
    private nonisolated(unsafe) var decisionObserver: NSObjectProtocol?
    private nonisolated(unsafe) var iconObserver: NSObjectProtocol?
    private nonisolated(unsafe) var voiceDraftsObserver: NSObjectProtocol?
    private var scrollOffsetObservation: NSKeyValueObservation?
    /// The native composer over the page (none on an artifact page).
    let composer: ComposerView?
    /// Live text selection anchor reported by JS for the native Liquid Glass floating annotator.
    let selectionAnchor = SelectionAnchorModel()
    private var composerConfig = ComposerConfig()
    /// What the page was last told the composer covers (`--dock-height`).
    var sentCovers: [CGFloat] = []
    /// The latest keyboard move; its `settled` message is sent only if no later move started.
    var keyboardSettleMark = 0
    private var scrollIndicatorRestoreTask: Task<Void, Never>?
    var scrollIndicatorPolicy = ScrollIndicatorPolicy()
#if os(iOS)
    /// True when the initial bootstrap was deferred until `HostContainerView` adopts a valid frame.
    var pendingBootstrapOnAdopt = false
    /// True if incremental patches arrived while initial bootstrap was deferred on adopt.
    var hadPatchWhileDeferred = false
    /// Latest `#root` content height (excluding floor spacer) reported by the page, used so short
    /// chats (`body { min-height: 100dvh }`) know their real content height during keyboard motion.
    var reportedContentHeight: CGFloat?
    /// Temporary `scrollView.contentInset.bottom` held while the keyboard animates (cleared on
    /// `dockApplied` ACK, fallback timer, hide settle, or session swap).
    var keyboardScrollInset: CGFloat = 0
    /// Keyboard extra clearance currently baked into CSS `--dock-height`.
    var keyboardInsetBakedInCSS: CGFloat = 0
    var dockAckSeq = 0
    var pendingDockAckSeq: Int?
    var pendingDockAckExpectedHeight: CGFloat = 0
    var dockAckFallbackTask: Task<Void, Never>?
    struct KeyboardScrollMotion {
        let showing: Bool
        let pinned: Bool
        var startOverlap: CGFloat
        var endOverlap: CGFloat
        var startKbExtra: CGFloat
        var endKbExtra: CGFloat
        let startOffsetY: CGFloat
        var targetOffsetY: CGFloat
        let startTime: CFTimeInterval
        let duration: Double
        /// Document height excluding any keyboard inset already baked into CSS.
        let contentWithoutKb: CGFloat
    }
    var keyboardScrollMotion: KeyboardScrollMotion?
    var keyboardScrollLink: CADisplayLink?
    private nonisolated(unsafe) var keyboardObservers: [NSObjectProtocol] = []
    private nonisolated(unsafe) var hwKeyboardObservers: [NSObjectProtocol] = []
    var lastKeyboardEndFrame: CGRect = .zero
    var lastHardwareKeyboard = HardwareKeyboard.isConnected
#endif

    init(initialURL: String = "swarm://app/index.html", mode: String? = nil) {
        self.initialURL = URL(string: initialURL) ?? URL(string: "swarm://app/index.html")!
        self.hostMode = mode
        composer = mode == nil ? ComposerView() : nil
        UserDefaults.standard.register(defaults: Self.displayDefaults)
        let config = WKWebViewConfiguration()
        config.writingToolsBehavior = .none
        config.setURLSchemeHandler(bridge, forURLScheme: "swarm")
        config.userContentController.add(bridge, name: "swarm")
        if let script = IconIndex.shared.webScript {
            config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart,
                                                                    forMainFrameOnly: true))
            hasUserScriptIcons = true
            sentIcons = true
        }
        Self.enableSystemAppearance(config.preferences)
        if MotionProbe.enabled {
            config.userContentController.addUserScript(WKUserScript(source: MotionProbe.pageScript, injectionTime: .atDocumentEnd,
                                                                    forMainFrameOnly: true))
            config.userContentController.addUserScript(WKUserScript(source: MotionProbe.errorScript, injectionTime: .atDocumentStart,
                                                                    forMainFrameOnly: true))
        }

#if os(macOS)
        // The page leaves its background clear for the native paper behind it on iOS; a Mac web view
        // draws its own, so the page paints the paper itself. When a macOS window is occluded
        // (behind another app, inactive Space, or display asleep), WebKit suspends
        // requestAnimationFrame and CSS transitions, which leaves #root.arriving at opacity 0 until
        // foregrounded; release .arriving after a short fallback whenever document.hidden is true.
        let macBootstrapJS = """
        document.documentElement.style.background = 'var(--paper)';
        (() => {
          const root = document.getElementById('root');
          if (!root) return;
          let timer = 0;
          const release = () => {
            clearTimeout(timer);
            if (!document.hidden || !root.classList.contains('arriving')) return;
            timer = setTimeout(() => {
              if (!document.hidden || !root.classList.contains('arriving')) return;
              root.style.transition = 'none';
              root.classList.remove('arriving');
              window.scrollTo(0, document.documentElement.scrollHeight);
              void root.offsetHeight;
              root.style.transition = '';
              const sid = window.SwarmChat?.getState?.()?.sessionId;
              if (sid) window.webkit?.messageHandlers?.swarm?.postMessage({ action: 'arrived', sessionId: sid, loading: false });
            }, 120);
          };
          new MutationObserver(release).observe(root, { attributes: true, attributeFilter: ['class'] });
          document.addEventListener('visibilitychange', release);
          release();
        })();
        """
        config.userContentController.addUserScript(WKUserScript(
            source: macBootstrapJS,
            injectionTime: .atDocumentEnd, forMainFrameOnly: true))
#endif
        webView = SwarmWebView(frame: .zero, configuration: config)
        BugReport.watch(webView, name: mode ?? "chat")
#if os(macOS)
        // Links get the system menu on right click; the page asks for its own menus.
        webView.wantsLayer = true
        webView.allowsLinkPreview = false
        webView.underPageBackgroundColor = .systemBackground
#else
        // Pin LTR semantics explicitly so UIKit never lays out scroll indicators on the left edge.
        webView.semanticContentAttribute = .forceLeftToRight
        // Links get the system menu on long press (iOS) and right click (Mac); `Bridge` builds it
        // without a page preview.
        webView.allowsLinkPreview = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.underPageBackgroundColor = .clear

        let scroll = webView.scrollView
        scroll.semanticContentAttribute = .forceLeftToRight
        scroll.backgroundColor = .clear
        scroll.keyboardDismissMode = .interactive
        // The page lays out its own safe areas with env(safe-area-inset-*). Automatic adjustment added them a
        // second time as scroll insets, so even an empty page scrolled and the fixed composer rode up with it.
        // Disable automatic scroll-indicator inset adjustments too so off-screen drawer slides never push
        // `_UIScrollViewScrollIndicator` inward toward the left edge.
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.automaticallyAdjustsScrollIndicatorInsets = false
        scroll.verticalScrollIndicatorInsets = .zero
        scroll.bouncesHorizontally = false
        scroll.alwaysBounceHorizontal = false
        scroll.showsHorizontalScrollIndicator = false
        // Kept hidden until ready, adopted at non-zero bounds, and settled after any page swap (`ScrollIndicatorPolicy`).
        scroll.showsVerticalScrollIndicator = false
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 1
        scroll.bouncesZoom = false
        // Native iOS 27 scroll-edge effect is controlled per-surface (`topEdgeEffectMode`):
        // `.hardWhenScrolled` for iPhone main chat, `.hard` for iPad split columns, `.hidden` for iPhone drawer.
        applyTopEdgeEffect()

        scrollOffsetObservation = scroll.observe(\.contentOffset) { [weak self] scroll, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.syncScrolledTopEdgeEffect(scroll: scroll)
                if let touched = self.touchedMedia, abs(scroll.contentOffset.y - touched.scrollY) > 4 {
                    self.touchedMedia = nil
                }
                guard scroll.isTracking || scroll.isDragging else { return }
                self.handleUserScrollInteraction()
            }
        }
#endif
        webView.composer = composer
        webView.selectionAnchor = selectionAnchor
        selectionAnchor.apiProvider = { [weak self] in self?.apiProvider?() }
        selectionAnchor.sessionIDProvider = { [weak self] in self?.currentVoiceSessionID }
        selectionAnchor.onWillStartVoice = { [weak self] in
            self?.suspendVoiceInput()
        }
        selectionAnchor.onCopy = { [weak self] text in
            Pasteboard.string = text
            Haptics.copied()
            self?.onAction?(.copyText(text: text))
        }
        selectionAnchor.onClearSelection = { [weak self] in
            self?.sendCommand("clearSelection")
        }
        selectionAnchor.onHighlightChanged = { [weak self] active in
            self?.sendCommand("selectionHighlight", payload: active)
        }
        selectionAnchor.onCommit = { [weak self] sel, note in
            guard let self else { return false }
            if self.hostMode == nil, let sid = sel.sessionId, let active = self.presentedSession, sid != active {
                return false
            }
            guard let ann = AnnotationCodec.makeText(
                excerpt: sel.text,
                note: note,
                source: sel.source,
                preserveWhitespace: sel.preserveWhitespace
            ) else { return false }
            if let composer = self.composer {
                let added = composer.addAnnotation(ann, focus: false, unique: false)
                if added {
                    self.onInteraction?()
                    Haptics.success()
                }
                return added
            } else if let onAnnotateText = self.onAnnotateText {
                let added = onAnnotateText(ann)
                if added { self.onInteraction?() }
                return added
            } else {
                self.onInteraction?()
                self.onAction?(.annotateText(ann))
                return true
            }
        }
#if os(iOS)
        webView.suppressFormAccessoryBar()
        IOSWebScrollProbeRegistry.install(on: webView, handlerName: "swarm", keyField: "action")
        let mediaDrag = ChatWebMediaDragDelegate(host: self)
        mediaDragDelegate = mediaDrag
        let dragInteraction = UIDragInteraction(delegate: mediaDrag)
        dragInteraction.isEnabled = true
        webView.addInteraction(dragInteraction)
#endif

        webView.navigationDelegate = bridge
        webView.uiDelegate = bridge
        webView.onReplySelection = { [weak self] in
            self?.sendCommand("replySelection")
        }
        webView.onSelectionAction = { [weak self] id in
            self?.sendCommand("menuPick", payload: ["menu": "selection", "id": id])
        }
        webView.onAttachToWindow = { [weak self] in
            self?.reloadIfNeededOnAttach()
        }
        webView.onBoundsChange = { [weak self] size in
            self?.handleWebViewBoundsChange(size)
        }
#if os(iOS)
        composer?.lockedScroll = webView.scrollView
#endif
        composer?.apiProvider = { [weak self] in self?.apiProvider?() }
        composer?.onEvent = { [weak self] event in self?.handleComposer(event) }
        bridge.host = self
        decisionObserver = NotificationCenter.default.addObserver(
            forName: .agentixDecisionChanged, object: nil, queue: .main
        ) { [weak self] notification in
            let id = notification.object as? String
            MainActor.assumeIsolated {
                var message: [String: Any] = ["type": "decisionChanged"]
                message["id"] = id
                self?.deliver(message)
            }
        }
        iconObserver = NotificationCenter.default.addObserver(
            forName: IconIndex.didLoadNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.injectIconNamesIfReady() }
        }
        voiceDraftsObserver = NotificationCenter.default.addObserver(
            forName: VoiceDrafts.changed, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.pushVoiceDrafts() }
        }
        webView.load(URLRequest(url: self.initialURL))
        webView.onLayoutChange = { [weak self] in
            self?.handleLayoutChange()
        }
        webView.onWindowActiveChange = { [weak self] active in
            self?.setWindowActive(active)
        }
#if os(iOS)
        // The keyboard moves the composer and the end of a pinned chat with it, in its own animation.
        let center = NotificationCenter.default
        let kbNames: [Notification.Name] = [
            UIResponder.keyboardWillShowNotification,
            UIResponder.keyboardWillHideNotification,
            UIResponder.keyboardWillChangeFrameNotification,
        ]
        keyboardObservers = kbNames.map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let endFrame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero
                let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
                let curveRaw = (note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
                MainActor.assumeIsolated {
                    self?.handleKeyboardNotification(name: name, endFrame: endFrame, duration: duration, curveRaw: curveRaw)
                }
            }
        }
        scroll.panGestureRecognizer.addTarget(self, action: #selector(transcriptPanned(_:)))
        let hwNames: [Notification.Name] = [
            .GCKeyboardDidConnect,
            .GCKeyboardDidDisconnect,
        ]
        hwKeyboardObservers = hwNames.map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.syncHardwareKeyboard(force: true)
                }
            }
        }
#endif
    }

    deinit {
        patchTask?.cancel()
        scrollIndicatorRestoreTask?.cancel()
        if let defaultsObserver { NotificationCenter.default.removeObserver(defaultsObserver) }
        if let decisionObserver { NotificationCenter.default.removeObserver(decisionObserver) }
        if let iconObserver { NotificationCenter.default.removeObserver(iconObserver) }
        if let voiceDraftsObserver { NotificationCenter.default.removeObserver(voiceDraftsObserver) }
#if os(iOS)
        dockAckFallbackTask?.cancel()
        for observer in keyboardObservers { NotificationCenter.default.removeObserver(observer) }
        for observer in hwKeyboardObservers { NotificationCenter.default.removeObserver(observer) }
#endif
    }

    /// Tears down message handlers, observers, and closures when a host is explicitly discarded.
    func tearDown() {
        patchTask?.cancel()
        patchTask = nil
        scrollIndicatorRestoreTask?.cancel()
        scrollIndicatorRestoreTask = nil
        if let defaultsObserver { NotificationCenter.default.removeObserver(defaultsObserver); self.defaultsObserver = nil }
        if let decisionObserver { NotificationCenter.default.removeObserver(decisionObserver); self.decisionObserver = nil }
        if let iconObserver { NotificationCenter.default.removeObserver(iconObserver); self.iconObserver = nil }
        if let voiceDraftsObserver { NotificationCenter.default.removeObserver(voiceDraftsObserver); self.voiceDraftsObserver = nil }
        scrollOffsetObservation?.invalidate()
        scrollOffsetObservation = nil
#if os(iOS)
        resetKeyboardScrollState(clearBaked: true)
        for observer in keyboardObservers { NotificationCenter.default.removeObserver(observer) }
        keyboardObservers.removeAll()
        for observer in hwKeyboardObservers { NotificationCenter.default.removeObserver(observer) }
        hwKeyboardObservers.removeAll()
#endif
        activeOwnerID = nil
        onAction = nil
        onAnnotateText = nil
        apiProvider = nil
        mentionProvider = nil
        onReloadReady = nil
        onConnectionAction = nil
        onReadReached = nil
        onWebReadSupport = nil
        readVisit = ReadVisit()
        onInteraction = nil
        onVoiceRecordingChanged = nil
        setVoiceRecording(false)
        composer?.onEvent = nil
        bridge.host = nil
        webView.onAttachToWindow = nil
        webView.onBoundsChange = nil
        webView.onWindowActiveChange = nil
        webView.onReplySelection = nil
        webView.onSelectionAction = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "swarm")
        webView.stopLoading()
    }

    func flushDraft() {
        composer?.flushDraft()
    }

    func claimOwner(_ id: UUID) {
        activeOwnerID = id
    }

    func releaseOwner(_ id: UUID, hide: Bool = true) {
        guard activeOwnerID == id else { return }
        activeOwnerID = nil
        onAction = nil
        onAnnotateText = nil
        apiProvider = nil
        mentionProvider = nil
        onReloadReady = nil
        onConnectionAction = nil
        onReadReached = nil
        onWebReadSupport = nil
        readVisit = ReadVisit()
        if hide { setHidden(true) }
    }

    func setHidden(_ hidden: Bool, resignFocus: Bool = true) {
        guard isHidden != hidden else { return }
        isHidden = hidden
        if hidden {
            composer?.queuedDictationRevision = nil
            webView.domOwnsKey = false
            selectionAnchor.clear()
#if os(macOS)
            if resignFocus, webView.containsFirstResponder {
                webView.window?.makeFirstResponder(nil)
            }
#endif
        }
        if !hidden { reloadIfNeededOnAttach() }
        guard ready else { return }
        deliver(["type": "setHidden", "hidden": hidden])
    }

    private func reloadIfNeededOnAttach() {
        guard needsReloadOnAttach, webView.window != nil else { return }
        needsReloadOnAttach = false
        webView.load(URLRequest(url: self.initialURL))
    }

    // MARK: Swift -> JS messages

    func setSession(sessionId: String, title: String, state: String, working: Bool,
                    loading: Bool, placeholder: String,
                    question: Question?, error: String?, readOnly: Bool, readOnlyText: String, isWorker: Bool,
                    model: String?, models: [ModelInfo], engine: String = "", chip: ModelChip? = nil,
                    items: [Item], peers: [PeerAgent], peerStates: [String: AgentState], peerUnread: Set<String> = [], peerLookFor: (PeerAgent) -> Look, artifacts: [ArtifactSummary] = [], progress: WorkProgress? = nil, liveSummary: LiveSummary? = nil,
                    hasOlder: Bool, refreshing: Bool = false, connection: String = "", draft: String,
                    look: [String: Any] = [:], nextWake: Double? = nil, nextWakeTitle: String? = nil, backgroundTasks: [BackgroundTask] = [],
                    promotedFrom: String? = nil, unreadBoundary: Double? = nil) {
        clearPendingPatch()
        let prevSession = latestBootstrap?["sessionId"] as? String
        let isPromoted = promotedFrom != nil && prevSession == promotedFrom
        let swapping: Bool
        if isPromoted {
            // Promoting the home conversation to its real session id keeps the live
            // transcript and composer intact in place without a full-page swap flash.
            contentKey = "session:" + sessionId
            presentedSession = sessionId
            swapping = false
        } else {
            swapping = swap(to: "session:" + sessionId)
        }
        if !isPromoted && prevSession != sessionId {
#if os(iOS)
            touchedMedia = nil
            IOSWebScrollProbeRegistry.reset(for: webView)
#endif
            webView.canReplySelection = false
            selectionAnchor.clear()
            suspendVoiceInput()
        }
        currentVoiceSessionID = sessionId
        if swapping { holdComposerMotion() }
        if isPromoted { composer?.promote(to: sessionId) }
        let next = ComposerConfig(screen: .chat, sessionId: sessionId, readOnly: readOnly, readOnlyText: readOnlyText,
                                  working: working, chip: chip, hasModels: !models.isEmpty)
        configureComposer(next, draft: isPromoted || composerConfig.sessionId == sessionId ? nil : draft)
        composer?.setMembers(peers.map { ($0.label, $0.name, $0.session) })
        defer { pushVoiceDrafts() }
        var payload: [String: Any] = [
            "type": "setSession",
            "sessionId": sessionId,
            "title": title,
            "state": state,
            "working": working,
            "loading": loading,
            "placeholder": placeholder,
            "question": question.map(Self.serializeQuestion) ?? NSNull(),
            "error": error ?? NSNull(),
            "readOnly": readOnly,
            "readOnlyText": readOnlyText,
            "isWorker": isWorker,
            "model": model ?? "",
            "models": models.map { ["id": $0.id, "name": $0.label] },
            "engine": engine,
            "chip": chip?.json ?? NSNull(),
            "items": items.map(Self.serializeItem),
            "members": Self.serializePeers(peers, lookFor: peerLookFor, unread: { peerUnread.contains($0.id) }) { peerStates[$0.id] ?? .idle },
            "artifacts": Self.serializeArtifacts(artifacts),
            "progress": progress?.json ?? NSNull(),
            "liveSummary": liveSummary?.json ?? NSNull(),
            "hasOlder": hasOlder,
            "refreshing": refreshing,
            "connection": connection,
            "draft": draft,
            "look": look,
            "nextWake": nextWake ?? NSNull(),
            "nextWakeTitle": nextWakeTitle ?? NSNull(),
            "backgroundTasks": Self.serializeBackgroundTasks(backgroundTasks),
        ]
        payload["draftId"] = composer?.draftID.uuidString
        payload["unreadBoundary"] = unreadBoundary
        if isPromoted, let promotedFrom {
            payload["promotedFrom"] = promotedFrom
        }
#if os(iOS)
        payload["nativeCover"] = (swapCover != nil || webView.alpha < 1)
#endif
        latestBootstrap = payload
        if ready {
#if os(iOS)
            if webView.window == nil || !ScrollIndicatorPolicy.canAdoptFrame(webView.frame) {
                pendingBootstrapOnAdopt = true
                hadPatchWhileDeferred = false
                return
            }
            pendingBootstrapOnAdopt = false
            hadPatchWhileDeferred = false
#endif
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    // MARK: Page transition (DESIGN.md "Page transitions")

    /// What the page shows as a whole: a chat, a board, an artifact. When it changes, the old
    /// content fades out and the new fades in (`PageTransition`).
    var contentKey: String?
    private var swapMark = 0
    private var motionHoldGen = 0
    var swapPending = false
    /// A still picture of the old content, over the web view until the page has taken the new one.
    var swapCover: PlatformView?
    /// A chat shown from nothing waits for its transcript (`arrived`), so it fades in whole.
    private var swapAwaitsArrived = false

    /// Call before the payload for `key` goes to the page. True when it replaces what the page shows.
    ///
    /// The page handles a payload a frame or more after the tap, and a chat then stays hidden until
    /// it sits at its end (`arrive` in app.js), so the web view cannot show the change itself:
    /// - On screen, a still picture of it (without the composer, which stays live) covers it from the frame of the
    ///   tap. The picture starts to fade once the page has painted the new content (a chat: its transcript still hidden, which
    ///   then fades in by itself).
    /// - Not on screen (a view just mounted, a cold start), it is hidden instead, and fades in whole
    ///   once painted: what it last showed is never seen.
    private func swap(to key: String) -> Bool {
        guard key != contentKey else { return false }
        contentKey = key
        presentedSession = nil
        swapMark += 1
        swapPending = true
#if os(iOS)
        touchedMedia = nil
        IOSWebScrollProbeRegistry.reset(for: webView)
        reportedContentHeight = nil
        resetKeyboardScrollState(clearBaked: false)
#endif
        scrollIndicatorPolicy.beginSwap()
        syncVerticalScrollIndicator()
#if os(iOS)
        if swapCover == nil {
            if ready, webView.alpha == 1, let cover = PageTransition.cover(webView, bottom: 0) {
                swapCover = cover
            } else {
                webView.layer.removeAllAnimations()
                webView.alpha = 0
            }
        }
        swapAwaitsArrived = key.hasPrefix("session:")
#else
        // macOS WKWebView draws out-of-process, so a synchronous old-frame snapshot is not
        // available; covering it with a solid paper VeilView caused a full-page white flash on
        // every switch (and dropped after 2 rAFs while `#root.arriving` was still hidden).
        // Let the web page swap and park synchronously in one frame and wait for `arrived`.
        swapAwaitsArrived = key.hasPrefix("session:")
#endif
        if MotionProbe.enabled { MotionProbe.log("swap \(key) cover=\(swapCover != nil) ready=\(ready) window=\(webView.window != nil)") }
        return true
    }

    /// Call once the payload is with the page: ends the swap when the page has painted it (two
    /// frames after it handled it), or after a limit for a page that does not answer.
    func armSwap() {
        guard swapPending else { return }
        let mark = swapMark
        if MotionProbe.enabled { MotionProbe.log("swap arm \(contentKey ?? "") awaits=\(swapAwaitsArrived)") }
        let done: () -> Void = { [weak self] in
            guard let self, self.swapMark == mark else { return }
            self.endSwap()
            self.releaseComposerMotion()
        }
        if !swapAwaitsArrived {
            webView.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
                                        arguments: [:], in: nil, in: .page) { _ in done() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + (swapCover == nil ? 1.2 : 0.35), execute: done)
    }

    func endSwap() {
        guard swapPending else { return }
        swapPending = false
        swapMark += 1
        scrollIndicatorPolicy.endSwap(now: CACurrentMediaTime())
        syncVerticalScrollIndicator()
        if MotionProbe.enabled { MotionProbe.log("swap end \(contentKey ?? "") cover=\(swapCover != nil) alpha=\(webView.alpha)") }
        if let cover = swapCover {
            swapCover = nil
            PageTransition.leave(cover)
        }
        if webView.alpha < 1 { PageTransition.arrive(webView) }
    }

    /// Holds composer transitions across a chat switch until the new transcript arrives, backed by
    /// a session-generation timeout so a dropped terminal `arrived` (after `loading: true`) never
    /// leaves `motionHeld` latched indefinitely.
    func holdComposerMotion() {
        composer?.motionHeld = true
        refreshComposerMotionHoldTimeout()
    }

    /// Arms or refreshes the bounded generation-tied fallback timeout while `motionHeld` waits on
    /// a loading transcript (`arrived` with `loading: true`).
    func refreshComposerMotionHoldTimeout() {
        guard composer?.motionHeld == true else { return }
        motionHoldGen &+= 1
        let gen = motionHoldGen
        let key = contentKey
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { [weak self] in
            guard let self, self.motionHoldGen == gen, self.contentKey == key else { return }
            self.releaseComposerMotion()
        }
    }

    /// The new chat is all there: its composer may animate again, once what it was given has been
    /// drawn. A chat still loading keeps holding (`motionHeld`) until its transcript comes.
    func releaseComposerMotion() {
        let key = contentKey
        motionHoldGen &+= 1
        let gen = motionHoldGen
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            guard let self, self.contentKey == key, self.motionHoldGen == gen, !self.swapPending else { return }
            self.composer?.motionHeld = false
        }
    }

    private func handleWebViewBoundsChange(_ size: CGSize) {
        scrollIndicatorPolicy.updateBounds(size, now: CACurrentMediaTime())
        syncVerticalScrollIndicator()
    }

    private func handleUserScrollInteraction() {
#if os(iOS)
        touchedMedia = nil
#endif
        if scrollIndicatorPolicy.userBeganDragging(now: CACurrentMediaTime()) {
            syncVerticalScrollIndicator()
        }
    }

    func syncVerticalScrollIndicator() {
        let now = CACurrentMediaTime()
        let show = scrollIndicatorPolicy.shouldShowVerticalIndicator(at: now)
        applyVerticalScrollIndicatorVisibility(show)
        if show {
            scrollIndicatorRestoreTask?.cancel()
            scrollIndicatorRestoreTask = nil
        } else if let delay = scrollIndicatorPolicy.pendingRestoreDelay(at: now) {
            scheduleVerticalScrollIndicatorRestore(after: delay)
        } else {
            scrollIndicatorRestoreTask?.cancel()
            scrollIndicatorRestoreTask = nil
        }
    }

    private func applyVerticalScrollIndicatorVisibility(_ show: Bool) {
#if os(iOS)
        let scroll = webView.scrollView
        if scroll.semanticContentAttribute != .forceLeftToRight {
            scroll.semanticContentAttribute = .forceLeftToRight
        }
        if scroll.automaticallyAdjustsScrollIndicatorInsets {
            scroll.automaticallyAdjustsScrollIndicatorInsets = false
        }
        guard scroll.showsVerticalScrollIndicator != show || (show && scroll.verticalScrollIndicatorInsets != .zero) else { return }
        UIView.performWithoutAnimation {
            if scroll.verticalScrollIndicatorInsets != .zero {
                scroll.verticalScrollIndicatorInsets = .zero
            }
            scroll.showsVerticalScrollIndicator = show
        }
#endif
    }

    private func scheduleVerticalScrollIndicatorRestore(after delay: Double) {
        scrollIndicatorRestoreTask?.cancel()
        let ms = max(10, Int((delay * 1000).rounded(.up)))
        scrollIndicatorRestoreTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(ms))
            guard !Task.isCancelled, let self else { return }
            self.scrollIndicatorRestoreTask = nil
            self.syncVerticalScrollIndicator()
        }
    }

    func setArtifact(sessionId: String, artifact: ArtifactSummary, content: String?, theme: String? = nil) {
        clearPendingPatch()
        if let theme { currentTheme = theme }
        let kind: String = switch artifact.kind {
        case "markdown", "html", "image": artifact.kind
        default: "text"
        }
        var payload: [String: Any] = [
            "type": "setArtifact",
            "sessionId": sessionId,
            "relPath": artifact.relPath,
            "name": artifact.name,
            "kind": kind,
        ]
        if let content { payload["content"] = content }
        if let rawURL = artifact.versionedURL ?? artifact.url {
            payload["url"] = Self.rewriteMediaURL(rawURL)
        }
        if let updatedAt = artifact.updatedAt { payload["updatedAt"] = updatedAt }
        if let theme = theme ?? currentTheme { payload["theme"] = theme }
        let swapping = swap(to: "artifact:\(sessionId):\(artifact.relPath)")
        selectionAnchor.clear()
#if os(iOS)
        touchedMedia = nil
        IOSWebScrollProbeRegistry.reset(for: webView)
        pendingBootstrapOnAdopt = false
        hadPatchWhileDeferred = false
#endif
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    func setFile(_ filePayload: [String: Any], swapKey: String, theme: String? = nil) {
        clearPendingPatch()
        if let theme { currentTheme = theme }
        var payload = filePayload
        payload["type"] = "setFile"
        if let theme = theme ?? currentTheme { payload["theme"] = theme }
        let swapping = swap(to: "file:\(swapKey)")
        selectionAnchor.clear()
#if os(iOS)
        touchedMedia = nil
        IOSWebScrollProbeRegistry.reset(for: webView)
        pendingBootstrapOnAdopt = false
        hadPatchWhileDeferred = false
#endif
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    func fileCommand(_ command: String, extra: [String: Any] = [:]) {
        if command == "find", finder.visible {
            finder.show()
            return
        }
        var payload = extra
        payload["type"] = "fileCommand"
        payload["command"] = command
        if ready { deliver(payload) }
    }

    func setTheme(_ theme: String) {
        guard currentTheme != theme else { return }
        currentTheme = theme
        sendOrQueue(["type": "setTheme", "theme": theme])
    }

    func setWindowActive(_ active: Bool) {
        guard currentWindowActive != active else { return }
        currentWindowActive = active
        sendOrQueue(["type": "setWindowActive", "active": active])
    }

    func enqueuePatch(sessionId: String, fields: [String: Any] = [:], upsert: [Item] = [], remove: [String] = []) {
        patchComposer(sessionId: sessionId, fields: fields)
        guard ready else { return }
#if os(iOS)
        if pendingBootstrapOnAdopt {
            hadPatchWhileDeferred = true
            return
        }
#endif
        if pendingPatchSession != nil, pendingPatchSession != sessionId {
            clearPendingPatch()
        }
        pendingPatchSession = sessionId
        for (k, v) in fields { pendingPatchFields[k] = v }

        for id in remove {
            pendingRemove.insert(id)
            if pendingUpsertByID.removeValue(forKey: id) != nil {
                pendingUpsertOrder.removeAll { $0 == id }
            }
        }
        for item in upsert {
            pendingRemove.remove(item.id)
            if pendingUpsertByID[item.id] == nil {
                pendingUpsertOrder.append(item.id)
            }
            pendingUpsertByID[item.id] = Self.serializeItem(item)
        }

        if upsert.contains(where: { $0.local == "sending" }) {
            patchTask?.cancel()
            flushPatch()
            return
        }

        guard patchTask == nil else { return }
        patchTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(24))
            guard !Task.isCancelled else { return }
            self?.flushPatch()
        }
    }

    // MARK: Composer

    func applySharedDraft(_ draft: String, replacing previous: String, for sessionID: String) {
        guard composerConfig.screen == .chat, composerConfig.sessionId == sessionID,
              let composer, composer.config.sessionId == sessionID, composer.canReplaceSharedDraft(previous) else { return }
        composer.draftRevision += 1
        configureComposer(composerConfig, draft: draft)
    }

    /// Injects an externally updated draft (e.g. failed lock-screen notification reply) directly
    /// into the active composer without triggering a full web transcript reload, preserving any
    /// live text typed in the field that has not yet flushed back to `model.drafts`.
    func applyExternalDraft(_ draft: String, for sessionID: String) {
        guard composerConfig.screen == .chat, composerConfig.sessionId == sessionID else { return }
        let live = (composer?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let incoming = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !incoming.isEmpty, live != incoming else { return }
        let merged = live.isEmpty || incoming.contains(live) ? draft : "\(composer?.text ?? live)\n\(draft)"
        configureComposer(composerConfig, draft: merged)
    }

    /// Applies a composer height change on the container and notifies the web page. While the iOS
    /// keyboard is moving or being dragged interactively, reuses the keyboard's remaining timing
    /// and preserves `keyboardMoving: true` so Web keeps `--dock-height` deferred until `settled`.
    private func syncComposerLayout(animated: Bool) {
        webView.owner?.composerChanged(animated: animated)
#if os(iOS)
        let kbMoving = keyboardTrack != nil || keyboardScrollMotion != nil || (webView.owner?.isKeyboardAnimating == true)
        if kbMoving {
            let remaining = webView.owner?.keyboardAnimationRemaining
            syncComposerCovers(
                animated: remaining.map { ($0.duration, $0.curveRaw) },
                keyboardMoving: true,
                spring: false
            )
            return
        }
#endif
        syncComposerCovers(animated: animated ? (Motion.surfaceSettle, 7) : nil, spring: animated)
    }

    private func configureComposer(_ next: ComposerConfig, draft: String?) {
        guard let composer else { return }
        let sameSession = next.screen == composerConfig.screen && next.sessionId == composerConfig.sessionId && next.screen != .none
        // configure synchronously flushes the previous chat's pending draft via handleComposer.
        composer.configure(next, draft: draft)
        composerConfig = next
        let animated = sameSession && draft == nil
        syncComposerLayout(animated: animated)
    }

    /// A chat's own changes reach the composer at once, whatever the page's 24 ms batching.
    private func patchComposer(sessionId: String, fields: [String: Any]) {
        guard composer != nil, composerConfig.screen == .chat, composerConfig.sessionId == sessionId else { return }
        var next = composerConfig
        if let working = fields["working"] as? Bool { next.working = working }
        if let readOnly = fields["readOnly"] as? Bool { next.readOnly = readOnly }
        if let text = fields["readOnlyText"] as? String { next.readOnlyText = text }
        if let models = fields["models"] as? [Any] { next.hasModels = !models.isEmpty }
        if fields.keys.contains("chip") {
            next.chip = (fields["chip"] as? [String: Any]).flatMap { d in
                guard let title = d["title"] as? String else { return nil }
                return ModelChip(title: title, effort: d["effort"] as? String ?? "", symbol: d["symbol"] as? String ?? "",
                                 warn: d["warn"] as? Bool ?? false)
            }
        }
        if let members = fields["members"] as? [[String: Any]] {
            composer?.setMembers(members.map { (($0["label"] as? String) ?? "", ($0["name"] as? String) ?? "", $0["conversation"] as? String) })
        }
        if next != composerConfig { configureComposer(next, draft: nil) }
    }

    func handleComposer(_ event: ComposerEvent) {
        switch event {
        case .send(let text, let mode, let attachments):
            if selectionAnchor.current != nil {
                selectionAnchor.clear()
                sendCommand("clearSelection")
            }
            onInteraction?()
            onAction?(.send(text: text, mode: mode, attachments: attachments))
            // The page holds the room of the emptied draft until the sent message comes back.
            sendOrQueue(["type": "composerSent"])
        case .stop:
            onInteraction?()
            // Through the page, which shows Stopping on the button and the reasoning card at once.
            sendOrQueue(["type": "command", "name": "stop"])
        case .continueTurn:
            onInteraction?()
            sendOrQueue(["type": "command", "name": "continueTurn"])
        case .toggleProgress:
            onInteraction?()
            sendOrQueue(["type": "command", "name": "toggleProgress"])
        case .scrollToBottom:
            onInteraction?()
            sendOrQueue(["type": "command", "name": "scrollToBottom"])
        case .filesChanged(let session, let previous, let files):
            draftStore?.publishFiles(files, replacing: previous, for: session, from: self)
        case .draftChanged(let text):
            onAction?(.draftChanged(sessionId: composerConfig.sessionId ?? "", text: text))
        case .pickPhotos:
            onInteraction?()
            onAction?(.pickPhotos)
        case .pickFiles:
            onInteraction?()
            onAction?(.pickFiles)
        case .modelPicker(let rect):
            onInteraction?()
            guard let composer else { return }
            onAction?(.openModelPicker(rect: composer.convert(rect, to: webView)))
        case .previewImages(let urls, let index, let sourceRect):
            let converted = sourceRect.flatMap { rect in
                composer.map { $0.convert(rect, to: webView) }
            }
            onAction?(.previewImage(urls: urls, index: index, sourceRect: converted))
        case .voiceStart:
            if selectionAnchor.current != nil {
                selectionAnchor.clear()
                sendCommand("clearSelection")
            }
            onInteraction?()
            setVoiceRecording(true)
            sendOrQueue(["type": "command", "name": "dismissProgress"])
            ensureVoiceController().start(sessionId: currentVoiceSessionID)
        case .voiceEnd(let mode):
            setVoiceRecording(false)
            switch mode {
            case "send": voiceController?.finish(mode: .send)
            case "stop": voiceController?.finish(mode: .stop)
            default: voiceController?.cancel()
            }
        case .voiceCancel:
            setVoiceRecording(false)
            voiceController?.cancel()
        case .voiceDraft(let id, let op):
            if op == "discard" {
                VoiceDrafts.shared.remove(id)
            } else {
                Task { await VoiceDrafts.shared.transcribe(id) }
            }
        case .voiceDelivered(let id):
            guard onAction != nil, let draftStore else { return }
            flushDraft()
            draftStore.acceptRecording(id)
        case .mentioned(let name, let session):
            Mentions.picked(name, session: session)
        case .layout(let animated):
            syncComposerLayout(animated: animated)
        case .interaction:
            if selectionAnchor.current != nil, composer?.isEditing == true {
                selectionAnchor.clear()
                sendCommand("clearSelection")
            }
            onInteraction?()
        }
    }

    /// Tells the page how much of its foot the composer covers (`--dock-height`) and how wide its
    /// side margin is now, so the transcript, the queued messages and the progress card keep clear.
    /// `spring`: the panel is changing height with `Motion.surface`, so what hangs above it takes the same curve.
    /// `settled`: the keyboard's move is over and a pinned chat's offset is where it rides to. The page
    /// waits for this rather than for the duration on its own clock: its frames can come hundreds of
    /// milliseconds apart, and its follower then moved the chat before the app had.
    func syncComposerCovers(animated: (duration: Double, curve: UInt)?, settled: Bool = false, keyboardMoving: Bool = false, spring: Bool = false, dockSeq: Int? = nil) {
        guard let owner = webView.owner, owner.hostWebView === webView else { return }
        let half: (CGFloat) -> CGFloat = { ($0 * 2).rounded() / 2 }
        let frame = composer?.panelFrame ?? .zero
        let panel: [CGFloat] = [half(frame.minX), half(frame.width), half(frame.height)]
        let keyboard = half(owner.keyboardCovers)
        let next = [half(owner.composerCovers), keyboard] + panel
        guard next != sentCovers || keyboardMoving || settled || dockSeq != nil else { return }
        sentCovers = next
        var msg: [String: Any] = ["type": "dock", "height": next[0], "keyboard": keyboard, "panel": panel]
        if let animated { msg["duration"] = animated.duration }
        if keyboardMoving { msg["keyboardMoving"] = true }
        if spring { msg["spring"] = true }
        if settled { msg["settled"] = true }
        if let dockSeq { msg["dockSeq"] = dockSeq }
        sendOrQueue(msg)
    }

#if os(iOS)
    /// Cancels any active keyboard scroll display link / ACK timer and zeroes temporary native inset.
    /// When resetting mid-transition across a session swap (`clearBaked == false`), emits `settled`
    /// so JS immediately releases `dockLayoutDeferred` for the new session.
    func resetKeyboardScrollState(clearBaked: Bool) {
        let wasMoving = keyboardScrollMotion != nil || keyboardTrack != nil || pendingDockAckSeq != nil
        keyboardScrollLink?.invalidate()
        keyboardScrollLink = nil
        keyboardScrollMotion = nil
        keyboardTrack?.invalidate()
        keyboardTrack = nil
        dockAckFallbackTask?.cancel()
        dockAckFallbackTask = nil
        pendingDockAckSeq = nil
        pendingDockAckExpectedHeight = 0
        keyboardSettleMark &+= 1
        if keyboardScrollInset > 0 || webView.scrollView.contentInset.bottom > 0 {
            keyboardScrollInset = 0
            webView.scrollView.contentInset.bottom = 0
        }
        if clearBaked {
            keyboardInsetBakedInCSS = 0
            reportedContentHeight = nil
            pendingBootstrapOnAdopt = false
            hadPatchWhileDeferred = false
        } else if wasMoving {
            if let owner = webView.owner, owner.hostWebView === webView {
                keyboardInsetBakedInCSS = owner.keyboardExtraCovers
            }
            syncComposerCovers(animated: nil, settled: true)
        }
    }

    /// Evaluates UIKit's keyboard ease curve (`cubic-bezier(0.38, 0.7, 0.125, 1)`) as a smooth
    /// fallback when `KeyboardPlaceholder.layer.presentation()` is not yet reporting mid-flight frames.
    private static func keyboardCurveProgress(_ t: CGFloat) -> CGFloat {
        let clamped = max(0, min(1, t))
        // Fast ease-out closely matching iOS keyboard spring curve 7 (passes through ~0.82 at t=0.5).
        let inv = 1 - clamped
        return 1 - inv * inv * inv * inv
    }

    /// Computes real `#root` document height without baked keyboard padding, accounting for
    /// `body { min-height: 100dvh }` keeping `scrollView.contentSize.height >= bounds.height` on short chats.
    private func realContentHeightWithoutKeyboard(scroll: UIScrollView, baked: CGFloat) -> CGFloat {
        let rawHeight: CGFloat
        if let reported = reportedContentHeight {
            rawHeight = reported
        } else if scroll.contentSize.height > scroll.bounds.height + 1 {
            rawHeight = scroll.contentSize.height
        } else {
            // Short chat whose real `#root` height has not been reported yet: avoid blind overshoot.
            rawHeight = 0
        }
        return max(0, rawHeight - baked)
    }

    /// Starts frame-synced native scroll movement for a keyboard show/hide transition.
    /// WebContent keeps `--dock-height` frozen during the animation (zero reflow / zero layer-commit
    /// interruption), while this display link drives `scrollView.contentOffset.y` frame-by-frame in
    /// lockstep with `KeyboardPlaceholder.layer.presentation()`.
    func beginKeyboardScrollMotion(
        startOverlap: CGFloat,
        endOverlap: CGFloat,
        startKbExtra: CGFloat,
        endKbExtra: CGFloat,
        duration: Double
    ) {
        keyboardScrollLink?.invalidate()
        keyboardScrollLink = nil
        keyboardScrollMotion = nil
        dockAckFallbackTask?.cancel()
        dockAckFallbackTask = nil
        pendingDockAckSeq = nil
        pendingDockAckExpectedHeight = 0

        let delta = endKbExtra - startKbExtra
        guard abs(delta) > 0.5 else { return }

        let scroll = webView.scrollView
        let height = scroll.bounds.height
        guard height > 1 else { return }

        let showing = delta > 0
        let baked = keyboardInsetBakedInCSS
        let contentWithoutKb = realContentHeightWithoutKeyboard(scroll: scroll, baked: baked)
        let y0 = scroll.contentOffset.y
        let maxBefore = max(0, contentWithoutKb + startKbExtra - height)
        let maxAfter = max(0, contentWithoutKb + endKbExtra - height)
        let pinned = (maxBefore <= 1 || y0 >= maxBefore - 4) && !scroll.isDragging

        let targetY: CGFloat
        if showing {
            // Lend only the exact inset shortfall above `scroll.contentSize.height` so tiny chats
            // get 0 inset, medium-short chats get `R + E - H`, and long chats get `E`.
            let neededInset = max(0, (contentWithoutKb + endKbExtra) - scroll.contentSize.height)
            if abs(scroll.contentInset.bottom - neededInset) > 0.5 {
                keyboardScrollInset = neededInset
                scroll.contentInset.bottom = neededInset
            }
            targetY = pinned ? maxAfter : y0
        } else {
            // Keep existing bottom clearance (`baked` or `keyboardScrollInset`) until hide settles
            // so UIKit never clamps `contentOffset.y` down early.
            targetY = min(y0, maxAfter)
        }

        if abs(targetY - y0) < 0.5 || duration <= 0.01 || webView.window == nil {
            if abs(targetY - y0) >= 0.5 {
                scroll.contentOffset = CGPoint(x: scroll.contentOffset.x, y: targetY)
            }
            if !showing {
                keyboardScrollInset = 0
                scroll.contentInset.bottom = 0
            }
            if MotionProbe.enabled { MotionProbe.log("keyboard transcript instant \(y0) -> \(targetY) inset=\(scroll.contentInset.bottom)") }
            return
        }

        keyboardScrollMotion = KeyboardScrollMotion(
            showing: showing,
            pinned: pinned,
            startOverlap: startOverlap,
            endOverlap: endOverlap,
            startKbExtra: startKbExtra,
            endKbExtra: endKbExtra,
            startOffsetY: y0,
            targetOffsetY: targetY,
            startTime: CACurrentMediaTime(),
            duration: duration,
            contentWithoutKb: contentWithoutKb
        )
        let link = CADisplayLink(target: self, selector: #selector(stepKeyboardScrollMotion))
        link.add(to: .main, forMode: .common)
        keyboardScrollLink = link
        if MotionProbe.enabled { MotionProbe.log("keyboard transcript track \(y0) -> \(targetY) inset=\(scroll.contentInset.bottom)") }
    }

    /// Updates the in-flight keyboard scroll target if `footGap` adjusted `endOverlap`/`endKbExtra` mid-flight.
    func retargetKeyboardScrollMotion(endOverlap: CGFloat, endKbExtra: CGFloat) {
        guard var motion = keyboardScrollMotion else { return }
        guard abs(motion.endOverlap - endOverlap) > 0.5 || abs(motion.endKbExtra - endKbExtra) > 0.5 else { return }
        let scroll = webView.scrollView
        motion.endOverlap = endOverlap
        motion.endKbExtra = endKbExtra
        let liveContent = max(motion.contentWithoutKb, realContentHeightWithoutKeyboard(scroll: scroll, baked: keyboardInsetBakedInCSS))
        let maxAfter = max(0, liveContent + endKbExtra - scroll.bounds.height)
        if motion.showing {
            let neededInset = max(0, (liveContent + endKbExtra) - scroll.contentSize.height)
            if abs(scroll.contentInset.bottom - neededInset) > 0.5 {
                keyboardScrollInset = neededInset
                scroll.contentInset.bottom = neededInset
            }
            if motion.pinned { motion.targetOffsetY = maxAfter }
        } else {
            motion.targetOffsetY = min(motion.startOffsetY, maxAfter)
        }
        keyboardScrollMotion = motion
    }

    @objc private func stepKeyboardScrollMotion() {
        guard let motion = keyboardScrollMotion else {
            keyboardScrollLink?.invalidate()
            keyboardScrollLink = nil
            return
        }
        let scroll = webView.scrollView
        // Yield immediately if detached or if the user grabs the transcript mid-transition.
        if webView.window == nil || scroll.isTracking || scroll.isDragging {
            finishKeyboardScrollMotion(snapFinal: false)
            return
        }
        let now = CACurrentMediaTime()
        let elapsed = now - motion.startTime
        let timeT = max(0, min(1, CGFloat(elapsed / max(0.01, motion.duration))))

        // Prefer the real iOS keyboard presentation frame when available; fall back to the
        // keyboard timing curve for initial frames before the placeholder layer presents.
        var progress: CGFloat? = nil
        if let owner = webView.owner, owner.hostWebView === webView, let window = owner.window,
           let top = keyboardTop(in: window), abs(motion.endOverlap - motion.startOverlap) > 1 {
            let liveOverlap = max(0, owner.convert(owner.bounds, to: window).maxY - top)
            let raw = (liveOverlap - motion.startOverlap) / (motion.endOverlap - motion.startOverlap)
            if raw >= -0.05 && raw <= 1.05 {
                let clamped = max(0, min(1, raw))
                // Ignore a frozen 0 reading once time has meaningfully progressed (e.g. simulator).
                if clamped > 0.005 || timeT < 0.15 {
                    progress = clamped
                }
            }
        }
        let p = progress ?? Self.keyboardCurveProgress(timeT)
        let liveKbExtra = motion.startKbExtra + (motion.endKbExtra - motion.startKbExtra) * p
        let liveContent = max(motion.contentWithoutKb, realContentHeightWithoutKeyboard(scroll: scroll, baked: keyboardInsetBakedInCSS))
        let liveMaxAfter = max(0, liveContent + motion.endKbExtra - scroll.bounds.height)
        let targetY = motion.showing
            ? (motion.pinned ? liveMaxAfter : motion.targetOffsetY)
            : min(motion.startOffsetY, liveMaxAfter)
        let liveBase = liveContent + liveKbExtra - scroll.bounds.height
        let liveY: CGFloat
        if motion.showing {
            let neededInset = max(0, (liveContent + motion.endKbExtra) - scroll.contentSize.height)
            if neededInset > scroll.contentInset.bottom + 0.5 {
                keyboardScrollInset = neededInset
                scroll.contentInset.bottom = neededInset
            }
            liveY = max(motion.startOffsetY, min(targetY, liveBase))
        } else {
            liveY = max(targetY, min(motion.startOffsetY, liveBase))
        }
        if abs(scroll.contentOffset.y - liveY) >= 0.25 {
            scroll.contentOffset = CGPoint(x: scroll.contentOffset.x, y: liveY)
        }
        if timeT >= 1 {
            finishKeyboardScrollMotion(snapFinal: true)
        }
    }

    func finishKeyboardScrollMotion(snapFinal: Bool) {
        let motion = keyboardScrollMotion
        keyboardScrollLink?.invalidate()
        keyboardScrollLink = nil
        keyboardScrollMotion = nil
        guard let motion else { return }
        let scroll = webView.scrollView
        if snapFinal, !scroll.isTracking, !scroll.isDragging {
            let liveContent = max(motion.contentWithoutKb, realContentHeightWithoutKeyboard(scroll: scroll, baked: keyboardInsetBakedInCSS))
            let liveMaxAfter = max(0, liveContent + motion.endKbExtra - scroll.bounds.height)
            let finalY = motion.showing
                ? (motion.pinned ? liveMaxAfter : motion.targetOffsetY)
                : min(motion.startOffsetY, liveMaxAfter)
            if abs(scroll.contentOffset.y - finalY) >= 0.5 {
                scroll.contentOffset = CGPoint(x: scroll.contentOffset.x, y: finalY)
            }
        }
        if !motion.showing, keyboardScrollInset > 0 || scroll.contentInset.bottom > 0 {
            keyboardScrollInset = 0
            scroll.contentInset.bottom = 0
        }
    }

    /// Commits keyboard settle: on hide, clears native inset immediately; on show, sends an explicit
    /// `dockSeq` so JS applies `--dock-height` and replies `dockApplied` to atomically zero native
    /// `contentInset.bottom` (backed by a 1 s safety timer so inset can never leak even under heavy streaming).
    func settleKeyboardDock(targetKbExtra: CGFloat) {
        finishKeyboardScrollMotion(snapFinal: true)
        if targetKbExtra <= 0.5 {
            dockAckFallbackTask?.cancel()
            dockAckFallbackTask = nil
            pendingDockAckSeq = nil
            pendingDockAckExpectedHeight = 0
            keyboardScrollInset = 0
            if webView.scrollView.contentInset.bottom > 0 {
                webView.scrollView.contentInset.bottom = 0
            }
            keyboardInsetBakedInCSS = 0
            syncComposerCovers(animated: nil, settled: true)
            return
        }
        let scroll = webView.scrollView
        let contentWithoutKb = realContentHeightWithoutKeyboard(scroll: scroll, baked: keyboardInsetBakedInCSS)
        pendingDockAckExpectedHeight = max(scroll.bounds.height, contentWithoutKb + targetKbExtra)
        dockAckSeq &+= 1
        let seq = dockAckSeq
        pendingDockAckSeq = seq
        syncComposerCovers(animated: nil, settled: true, dockSeq: seq)
        dockAckFallbackTask?.cancel()
        dockAckFallbackTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(1000))
            guard !Task.isCancelled, let self, self.pendingDockAckSeq == seq else { return }
            self.completeDockAck(seq: seq, fromFallback: true)
        }
    }

    func completeDockAck(seq: Int, fromFallback: Bool = false) {
        guard pendingDockAckSeq == seq else { return }
        pendingDockAckSeq = nil
        dockAckFallbackTask?.cancel()
        dockAckFallbackTask = nil
        let expectedHeight = pendingDockAckExpectedHeight
        pendingDockAckExpectedHeight = 0
        let scroll = webView.scrollView
        if let owner = webView.owner, owner.hostWebView === webView {
            if !fromFallback || scroll.contentSize.height >= expectedHeight - 1 {
                keyboardInsetBakedInCSS = owner.keyboardExtraCovers
            }
        }
        keyboardScrollInset = 0
        if scroll.contentInset.bottom > 0 {
            scroll.contentInset.bottom = 0
        }
    }
#endif

    /// Room under the toolbar for the native header laid over the page (`ChatHeader`); kept so a
    /// reloaded page gets it again.
    var topInset: Double = 0 {
        didSet { if topInset != oldValue { updateEffectiveTopInset() } }
    }
    /// Minimum total top clearance (`webView.safeAreaInsets.top + inset.top`) for panes that ignore
    /// the split column's navigation-bar safe area on iPadOS.
    var minTopClearance: Double = 0 {
        didSet { if minTopClearance != oldValue { updateEffectiveTopInset() } }
    }
    var bottomInset: Double = 0 {
        didSet { if bottomInset != oldValue { sendInset(top: effectiveTopInset, bottom: bottomInset) } }
    }
    /// Disables the web page's top paper fade (`.top-fade`) when a native header bar
    /// or native iOS scroll-edge effect sits directly over the scrolling transcript.
    var suppressTopFade: Bool = false {
        didSet { if suppressTopFade != oldValue { sendInset(top: effectiveTopInset, bottom: bottomInset, topFade: !suppressTopFade) } }
    }
#if os(iOS)
    /// Controls the native iOS 27 top scroll-edge effect on `webView.scrollView`:
    /// - `.hidden`: disabled (iPhone right drawer, which uses its own chrome).
    /// - `.hard`: always enabled (iPad split columns, paired with an aligned 0.5pt hairline).
    /// - `.hardWhenScrolled`: hidden at rest (`contentOffset.y <= 6`) so top-aligned/empty iPhone
    ///   chats stay borderless over pure OLED black/white, and enabled as `.hard` once messages
    ///   scroll toward the navigation bar.
    enum TopEdgeEffectMode: Equatable {
        case hidden
        case hard
        case hardWhenScrolled
    }

    var topEdgeEffectMode: TopEdgeEffectMode = .hidden {
        didSet {
            guard topEdgeEffectMode != oldValue else { return }
            applyTopEdgeEffect()
        }
    }

    private func applyTopEdgeEffect(scroll: UIScrollView? = nil) {
        let scroll = scroll ?? webView.scrollView
        let effect = scroll.topEdgeEffect
        let shouldShow: Bool
        switch topEdgeEffectMode {
        case .hidden:
            shouldShow = false
        case .hard:
            shouldShow = true
        case .hardWhenScrolled:
            shouldShow = scroll.contentOffset.y > 6
        }
        if shouldShow {
            if effect.style != .hard { effect.style = .hard }
            if effect.isHidden { effect.isHidden = false }
        } else {
            if !effect.isHidden { effect.isHidden = true }
        }
    }

    private func syncScrolledTopEdgeEffect(scroll: UIScrollView) {
        guard topEdgeEffectMode == .hardWhenScrolled else { return }
        applyTopEdgeEffect(scroll: scroll)
    }
#endif
    var lastSentTopInset: Double = 0
#if os(iOS)
    /// Most recently pointer-down'd chat image inside `webView` for native UIKit cross-app drag-out.
    struct TouchedWebMedia {
        let url: String
        let name: String
        let rect: CGRect
        let scrollY: CGFloat
        let timestamp: TimeInterval
    }

    var touchedMedia: TouchedWebMedia?
    private var mediaDragDelegate: ChatWebMediaDragDelegate?

    /// Interactive keyboard-dismiss tracking state (used by `ChatWebHostDelivery.swift`).
    var keyboardTrack: CADisplayLink?
    var keyboardTrackEnds: CFTimeInterval = .infinity
    var lastKeyboardKeepalive: CFTimeInterval = 0
    weak var keyboardPlaceholder: UIView?
#endif

    // MARK: Private WebKit Liquid Glass switch (same as the remote host WebHost)

    /// Enables `-apple-visual-effect: -apple-system-glass-material` inside WKWebView.
    static func enableSystemAppearance(_ preferences: WKPreferences) {
        let selector = NSSelectorFromString("_setUseSystemAppearance:")
        guard preferences.responds(to: selector) else { return }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(preferences.method(for: selector), to: Setter.self)(preferences, selector, true)
    }

}
