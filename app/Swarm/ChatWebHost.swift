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

    @MainActor
    func resolve() -> Attachment? {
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

/// One engine on Home's model picker: its models and the one chosen for it.
struct HomeEngine {
    var mode: String
    var name: String
    var models: [ModelInfo]
    var model: String?
}

enum WebAction: Sendable {
    case send(text: String, mode: String, attachments: [IncomingAttachment])
    case createSession(mode: String, model: String?, text: String, attachments: [IncomingAttachment])
    case stop
    case retry(itemId: String)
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
    case previewImage(urls: [String], index: Int)
    case draftChanged(sessionId: String, text: String)
    case copyText(text: String)
    case showMarkdown(text: String)
    case retryLoad
    case openAgentMenu(sessionId: String?, rect: CGRect, tab: String? = nil)
    /// The model picker (ModelPicker.swift) at the chip above the composer or at +.
    case openModelPicker(rect: CGRect)
}

// MARK: - WKWebView subclass (transparent + Liquid Glass + clean iOS keyboard)

final class SwarmWebView: WKWebView {
    /// True when the user has a non-empty text selection inside a chat message (synced from JS).
    var canReplySelection = false
    /// Invoked when the user picks "Reply" from the native iOS edit menu or macOS context menu.
    var onReplySelection: (() -> Void)?
    /// The selected agent turn's own actions (Copy Message, View Markdown, steps), synced from JS with
    /// the selection and added to the same menu; a pick goes back to the page by id.
    var selectionActions: [(id: String, title: String, icon: String)] = []
    var onSelectionAction: ((String) -> Void)?
    /// The native composer laid over this page (`HostContainerView` adopts it with the page); nil
    /// for pages without one (an artifact).
    var composer: ComposerView?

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
    /// Set only after the transcript is laid out, never for the delayed spinner.
    var presentedSession: String?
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
    private nonisolated(unsafe) var iconObserver: NSObjectProtocol?
    private nonisolated(unsafe) var voiceDraftsObserver: NSObjectProtocol?
    private var scrollOffsetObservation: NSKeyValueObservation?
    private var contentSizeObservation: NSKeyValueObservation?
    /// The native composer over the page (none on an artifact page).
    let composer: ComposerView?
    private var composerConfig = ComposerConfig()
    /// Home's engine and model, for New Chat.
    private var homeMode = "chat"
    private var homeModel: String?
    /// What the page was last told the composer covers (`--dock-height`).
    var sentCovers: [CGFloat] = []
    /// The latest keyboard move; its `settled` message is sent only if no later move started.
    var keyboardSettleMark = 0
    /// Room the transcript's scroll view lends a pinned chat while the keyboard comes up, until the
    /// page's own padding has grown by as much (see `keyboardMoved`).
    private var lentInset: (amount: CGFloat, until: CGFloat)?
    private var scrollIndicatorRestoreTask: Task<Void, Never>?
    var scrollIndicatorPolicy = ScrollIndicatorPolicy()
#if os(iOS)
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
        webView.underPageBackgroundColor = .clear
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
        // The headers draw their own soft edge (`TopEdgeBlur`); the system's is a hard seam on the
        // Mac and iPad and would stack on ours on iPhone.
        scroll.topEdgeEffect.isHidden = true

        scrollOffsetObservation = scroll.observe(\.contentOffset) { [weak self] scroll, _ in
            MainActor.assumeIsolated {
                guard let self, scroll.isTracking || scroll.isDragging else { return }
                self.handleUserScrollInteraction()
            }
        }
        contentSizeObservation = scroll.observe(\.contentSize) { [weak self] scroll, _ in
            MainActor.assumeIsolated { self?.returnLentInset(scroll) }
        }
#endif
        webView.composer = composer
#if os(iOS)
        webView.suppressFormAccessoryBar()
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
        if let iconObserver { NotificationCenter.default.removeObserver(iconObserver) }
        if let voiceDraftsObserver { NotificationCenter.default.removeObserver(voiceDraftsObserver) }
#if os(iOS)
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
        if let iconObserver { NotificationCenter.default.removeObserver(iconObserver); self.iconObserver = nil }
        if let voiceDraftsObserver { NotificationCenter.default.removeObserver(voiceDraftsObserver); self.voiceDraftsObserver = nil }
        scrollOffsetObservation?.invalidate()
        scrollOffsetObservation = nil
        contentSizeObservation?.invalidate()
        contentSizeObservation = nil
#if os(iOS)
        for observer in keyboardObservers { NotificationCenter.default.removeObserver(observer) }
        keyboardObservers.removeAll()
        for observer in hwKeyboardObservers { NotificationCenter.default.removeObserver(observer) }
        hwKeyboardObservers.removeAll()
#endif
        activeOwnerID = nil
        onAction = nil
        apiProvider = nil
        mentionProvider = nil
        onReloadReady = nil
        onInteraction = nil
        onVoiceRecordingChanged = nil
        setVoiceRecording(false)
        composer?.onEvent = nil
        bridge.host = nil
        webView.onAttachToWindow = nil
        webView.onBoundsChange = nil
        webView.onReplySelection = nil
        webView.onSelectionAction = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "swarm")
        webView.stopLoading()
    }

    func claimOwner(_ id: UUID) {
        activeOwnerID = id
    }

    func releaseOwner(_ id: UUID, hide: Bool = true) {
        guard activeOwnerID == id else { return }
        activeOwnerID = nil
        onAction = nil
        apiProvider = nil
        mentionProvider = nil
        onReloadReady = nil
        if hide { setHidden(true) }
    }

    func setHidden(_ hidden: Bool) {
        guard isHidden != hidden else { return }
        isHidden = hidden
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
                    items: [Item], peers: [PeerAgent], peerStates: [String: AgentState], peerLookFor: (PeerAgent) -> Look, artifacts: [ArtifactSummary] = [], progress: WorkProgress? = nil, liveSummary: LiveSummary? = nil,
                    hasOlder: Bool, refreshing: Bool = false, connection: String = "", draft: String,
                    look: [String: Any] = [:], agentLook: Look? = nil, nextWake: Double? = nil, nextWakeTitle: String? = nil, backgroundTasks: [BackgroundTask] = [],
                    promotedFrom: String? = nil) {
        clearPendingPatch()
        let prevSession = latestBootstrap?["sessionId"] as? String
        let isPromoted = promotedFrom != nil && prevSession == promotedFrom
        let swapping: Bool
        if isPromoted {
            // Promoting a pending `new-*` conversation to its real session id keeps the live
            // transcript and composer intact in place without a full-page swap flash.
            contentKey = "session:" + sessionId
            presentedSession = sessionId
            swapping = false
        } else {
            swapping = swap(to: "session:" + sessionId)
        }
        if !isPromoted && prevSession != sessionId {
            webView.canReplySelection = false
            suspendVoiceInput()
        }
        currentVoiceSessionID = sessionId
        if isPromoted { composer?.promote(to: sessionId) }
        let next = ComposerConfig(screen: .chat, sessionId: sessionId, readOnly: readOnly, readOnlyText: readOnlyText,
                                  working: working, chip: chip, hasModels: !models.isEmpty)
        configureComposer(next, draft: isPromoted || composerConfig.sessionId == sessionId ? nil : draft)
        composer?.setMembers(peers.map { ($0.label, $0.name, $0.session) })
        composer?.agentLook = agentLook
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
            "members": Self.serializePeers(peers, lookFor: peerLookFor) { peerStates[$0.id] ?? .idle },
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
        if isPromoted, let promotedFrom {
            payload["promotedFrom"] = promotedFrom
        }
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    // MARK: Page transition (DESIGN.md "Page transitions")

    /// What the page shows as a whole: a chat, Home, a board, an artifact. When it changes, the old
    /// content fades out and the new fades in (`PageTransition`).
    var contentKey: String?
    private var swapMark = 0
    var swapPending = false
    /// A still picture of the old content, over the web view until the page has taken the new one.
    private var swapCover: PlatformView?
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
        scrollIndicatorPolicy.beginSwap()
        syncVerticalScrollIndicator()
        if swapCover == nil {
            if ready, webView.alpha == 1, let cover = PageTransition.cover(webView, bottom: 0) {
                swapCover = cover
            } else {
#if os(iOS)
                webView.layer.removeAllAnimations()
                webView.alpha = 0
#endif
            }
        }
        swapAwaitsArrived = swapCover == nil && key.hasPrefix("session:")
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
        }
        if !swapAwaitsArrived {
            webView.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
                                        arguments: [:], in: nil, in: .page) { _ in done() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + (swapCover == nil ? 1.2 : 0.3), execute: done)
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

    private func handleWebViewBoundsChange(_ size: CGSize) {
        scrollIndicatorPolicy.updateBounds(size, now: CACurrentMediaTime())
        syncVerticalScrollIndicator()
    }

    private func handleUserScrollInteraction() {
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
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    func fileCommand(_ command: String, extra: [String: Any] = [:]) {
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

    func setHome(mode: String,
                 model: String?, models: [ModelInfo], engines: [HomeEngine] = [], chip: ModelChip? = nil,
                 active: [SessionSummary], sending: Bool, error: String?, draft: String = "") {
        clearPendingPatch()
        webView.canReplySelection = false
        if (latestBootstrap?["type"] as? String) != "setHome" {
            suspendVoiceInput()
        }
        currentVoiceSessionID = nil
        homeMode = mode
        homeModel = model
        configureComposer(ComposerConfig(screen: .home, sending: sending, chip: chip, hasModels: !models.isEmpty, error: error),
                          draft: composerConfig.screen == .home ? nil : draft)
        defer { pushVoiceDrafts() }
        let payload: [String: Any] = [
            "type": "setHome",
            "mode": mode,
            "model": model ?? "",
            "models": models.map { ["id": $0.id, "name": $0.label] },
            "chip": chip?.json ?? NSNull(),
            "engines": engines.map { e in
                [
                    "mode": e.mode,
                    "name": e.name,
                    "models": e.models.map { ["id": $0.id, "name": $0.label] },
                    "model": e.model ?? "",
                ] as [String: Any]
            },
            "active": active.map { s in
                [
                    "id": s.id,
                    "title": plain(s.title),
                    "preview": plain(s.preview),
                    "working": s.working,
                    "waitingOnYou": s.waitingOnYou,
                    "updated": s.updated,
                ] as [String: Any]
            },
            "sending": sending,
            "error": error ?? NSNull(),
            "draft": draft,
        ]
        let swapping = swap(to: "home")
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    func enqueuePatch(sessionId: String, fields: [String: Any] = [:], upsert: [Item] = [], remove: [String] = []) {
        patchComposer(sessionId: sessionId, fields: fields)
        guard ready else { return }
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

    /// Saves picked attachments as draft media and adds them to the composer.
    func stage(_ attachments: [Attachment]) {
        appendAttachments(attachments.map { (ChatMediaCache.shared.saveDraft($0), $0) })
    }

    func appendAttachments(_ attachments: [(id: String, attachment: Attachment)]) {
        composer?.appendAttachments(attachments)
    }

    // MARK: Composer

    private func configureComposer(_ next: ComposerConfig, draft: String?) {
        guard let composer else { return }
        composerConfig = next
        composer.configure(next, draft: draft)
        webView.owner?.composerChanged()
        syncComposerCovers(animated: nil)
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
            onInteraction?()
            onAction?(.send(text: text, mode: mode, attachments: attachments))
            // The page holds the room of the emptied draft until the sent message comes back.
            sendOrQueue(["type": "composerSent"])
        case .createSession(let text, let attachments):
            onInteraction?()
            onAction?(.createSession(mode: homeMode, model: homeModel, text: text, attachments: attachments))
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
        case .draftChanged(let text):
            onAction?(.draftChanged(sessionId: composerConfig.screen == .home ? "" : composerConfig.sessionId ?? "", text: text))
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
        case .previewImages(let urls, let index):
            onAction?(.previewImage(urls: urls, index: index))
        case .voiceStart:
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
            VoiceDrafts.shared.delivered(id)
        case .mentioned(let name, let session):
            Mentions.picked(name, session: session)
        case .layout(let animated):
            webView.owner?.composerChanged(animated: animated)
            syncComposerCovers(animated: animated ? (Motion.springDuration, 7) : nil)
        case .interaction:
            onInteraction?()
        }
    }

    /// Tells the page how much of its foot the composer covers (`--dock-height`) and how wide its
    /// side margin is now, so the transcript, the queued messages and the progress card keep clear.
    /// `settled`: the keyboard's move is over and a pinned chat's offset is where it rides to. The page
    /// waits for this rather than for the duration on its own clock: its frames can come hundreds of
    /// milliseconds apart, and its follower then moved the chat before the app had.
    func syncComposerCovers(animated: (duration: Double, curve: UInt)?, settled: Bool = false, keyboardMoving: Bool = false) {
        guard let owner = webView.owner, owner.hostWebView === webView else { return }
        let half: (CGFloat) -> CGFloat = { ($0 * 2).rounded() / 2 }
        let frame = composer?.panelFrame ?? .zero
        let panel: [CGFloat] = [half(frame.minX), half(frame.width), half(frame.height)]
        let keyboard = half(owner.keyboardCovers)
        let next = [half(owner.composerCovers), keyboard] + panel
        guard next != sentCovers || keyboardMoving || settled else { return }
        sentCovers = next
        var msg: [String: Any] = ["type": "dock", "height": next[0], "keyboard": keyboard, "panel": panel]
        if let animated { msg["duration"] = animated.duration }
        if keyboardMoving { msg["keyboardMoving"] = true }
        if settled { msg["settled"] = true }
        sendOrQueue(msg)
    }

#if os(iOS)
    /// The keyboard came up or went down: the end of a pinned chat rides with the composer in the
    /// keyboard's own animation. Going up, the scroll view lends the room the page's padding has not
    /// grown by yet, so the offset is never cut short; it gives it back once the page caught up.
    func keyboardMoved(from before: CGFloat, to after: CGFloat, duration: Double, curveRaw: UInt) {
        let delta = after - before
        guard abs(delta) > 0.5 else { return }
        let scroll = webView.scrollView
        let maxY = scroll.contentSize.height + scroll.contentInset.bottom - scroll.bounds.height
        let y = scroll.contentOffset.y
        var target = y
        if delta > 0 {
            // A reader in the history stays put; a chat at its end rises with the composer.
            guard maxY > 1, y >= maxY - 2, !scroll.isDragging else { return }
            let lend = (lentInset?.amount ?? 0) + delta
            lentInset = (lend, (lentInset?.until ?? scroll.contentSize.height - 1) + delta)
            scroll.contentInset.bottom += delta
            target = y + delta
        } else {
            // Going down, whatever would be past the shorter page's end comes down with it.
            target = min(y, max(0, maxY + delta))
            if let lent = lentInset {
                lentInset = nil
                scroll.contentInset.bottom = max(0, scroll.contentInset.bottom - lent.amount)
            }
            guard target < y - 0.5 else { return }
        }
        let move = { scroll.contentOffset = CGPoint(x: scroll.contentOffset.x, y: target) }
        if duration > 0.01, webView.window != nil {
            UIView.animate(withDuration: duration, delay: 0, // design-lint: allow (the keyboard's own timing)
                           options: UIView.AnimationOptions(rawValue: curveRaw << 16).union([.beginFromCurrentState, .allowUserInteraction]),
                           animations: move)
        } else {
            move()
        }
        if MotionProbe.enabled { MotionProbe.log("keyboard transcript \(y) -> \(target) lent=\(lentInset?.amount ?? 0)") }
    }

    /// The page's padding grew by what the scroll view lent: give it back. The offset stays valid.
    private func returnLentInset(_ scroll: UIScrollView) {
        guard let lent = lentInset, scroll.contentSize.height >= lent.until else { return }
        lentInset = nil
        scroll.contentInset.bottom = max(0, scroll.contentInset.bottom - lent.amount)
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
    var lastSentTopInset: Double = 0
#if os(iOS)
    /// Interactive keyboard-dismiss tracking state (used by `ChatWebHostDelivery.swift`).
    var keyboardTrack: CADisplayLink?
    var keyboardTrackEnds: CFTimeInterval = .infinity
    weak var keyboardPlaceholder: UIView?
    lazy var quoteHaptic = UIImpactFeedbackGenerator(style: .light) // design-lint: allow (swipe to quote, DESIGN.md)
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
