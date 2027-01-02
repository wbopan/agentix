import AgentixCore
#if os(iOS)
import QuickLook
import UIKit
import UIKit.UIGestureRecognizerSubclass
import UniformTypeIdentifiers

// MARK: - ComposerView

@MainActor
final class ComposerView: UIView, UITextViewDelegate, UIGestureRecognizerDelegate {
    var onEvent: ((ComposerEvent) -> Void)?
    var onArchiveShortcut: ((String) -> Void)?
    /// The composer's `@` menu: every board agent for the draft's chat (`Mentions.rows`).
    var agentRows: ((String?, String) async -> [Mentions.Row])?
    var apiProvider: (() -> API?)?
    /// The transcript's scroll view, locked while a hold records.
    weak var lockedScroll: UIScrollView?

    private(set) var config = ComposerConfig()
    // A promotion changes the session ID in place and keeps the same draft.
    private(set) var draftID = UUID()
    weak var feedback: ToastCenter?
    let draftScope = API.serverScope
    var attachmentLoads = 0
    var draftRevision = 0
    var queuedDictationRevision: Int?
    var isStoppingDictation: Bool { voice.phase == .finalizing && voice.finishMode == "stop" }
    private(set) var page = ComposerPageState()
    /// The keyboard is docked under the composer (iPhone and iPad): the sides and foot tighten.
    var keyboardUp = false {
        didSet { if keyboardUp != oldValue { setNeedsLayout() } }
    }

    /// Extra room below the top safe area for the title and the active Find bar.
    var transcriptTopInset: CGFloat = 0 {
        didSet { if transcriptTopInset != oldValue { setNeedsLayout() } }
    }

    // Panel
    private let panel = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    private let field = UIView()
    private let annotationShelf = ComposerAnnotationShelf()
    private let textView = ComposerTextView()
    var draftUndoManager: UndoManager? { textView.undoManager ?? undoManager }
    private let placeholder = UILabel()
    private let voiceListeningPlaceholder = UILabel()
    private var showsVoiceListening = false
    private var voiceListeningSeq = 0
    private lazy var voicePreviewFade = IOSVoiceTextFadeController(textView: voicePreview)
    private lazy var textViewFade = IOSVoiceTextFadeController(textView: textView)
    private let attachmentStrip = UIScrollView()
    private var attachmentStripSeq = 0
    private var attachmentStripVisible = false
    private var attachmentTileViews: [String: UIView] = [:]
    private let toolbar = UIView()
    private let plusButton = UIButton(type: .system)
    private let chipButton = ModelChipButton()
    private let progressButton = ProgressCapsule()
    private let downButton = ComposerDownButton()
    private let unreadCount = UILabel()
    private let actionButton = ComposerActionButton()
    private let continueButton = UIButton(type: .system)
    // Voice
    // Non-editable UITextView rather than UILabel: UIGlassEffect thickens UILabel glyphs inside
    // its contentView, making dictated text look visibly bolder than the UITextView draft.
    private let voicePreview = UITextView()
    private let voiceBar = UIView()
    private let voiceCancel = ComposerRoundButton(symbol: "xmark", size: 15)
    private let voiceStop = ComposerRoundButton(symbol: "stop.fill", size: 11)
    private let voiceSend = ComposerRoundButton(symbol: "arrow.up", size: 15, weight: .semibold)
    private static let accent = UIColor(named: "AccentColor") ?? .systemBlue
    private let wave = VoiceWaveView()
    private let zoneWash = UIView()
    private let cancelFloat = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    private let cancelFloatIcon = UIImageView()
    // Rows above the panel
    private let errorPill = UILabel()
    private var voiceDraftRows: [VoiceDraftRow] = []
    private let completion = CompletionMenu()
    private let readOnlyPill = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    private let readOnlyLabel = UILabel()
    private let dropRing = UIView()

    // State
    private var attachments: [(id: String, attachment: Attachment, thumb: UIImage?)] = []
    private var quickLookSession: AttachmentQuickLookSession?
    private var annotations: [DraftAnnotation] = []
    private var annotationThumbs: [String: UIImage] = [:]
    private var showsAnnotationShelf = false
    private var errorText: String?
    private var errorClear: Task<Void, Never>?
    private var draftTask: Task<Void, Never>?
    private var historyIndex = -1
    private var mentions: [(tag: String, id: String)] = []
    private var members: [(tag: String, id: String)] = []
    private var voiceRecordings: [String] = []
    private var voiceDrafts: [(id: String, seconds: Int, state: String)] = []
    private var complete: Completion?
    private var completeSeq = 0
    private var completeDismissed: String?
    /// The last replacement the field made: where, what it inserted, and whether it ended an input
    /// method's composition.
    private var lastInsert: (location: Int, text: String, composing: Bool)?
    /// Suppresses animated chrome/height transitions during initial setup and screen/session swaps.
    private var suppressChromeAnimation = false
    /// Held from the tap on another chat until its transcript has arrived (`ChatWebHost.swap`,
    /// `endSwap`): what reaches the composer meanwhile is the new chat's first look, never a change
    /// to animate.
    var motionHeld = false
    /// The one gate for every animation of the composer.
    private var canMove: Bool { !motionHeld && !suppressChromeAnimation && window != nil }
    private var showsErrorPill = false
    private var showsProgress = false
    private var showsDownButton = false
    private var showsAction = true
    private var showsContinue = false
    private var showsCompletion = false
    private var voiceActiveRendered = false
    private var commandCache: (key: String, at: Date, list: [[String: Any]])?

    private let voice = VoiceState()
    private let holdRecognizer = ComposerHoldGesture()

    private struct Completion {
        enum Kind { case slash, mention }
        var kind: Kind
        var range: NSRange
        var query: String
        var items: [CompletionMenu.Item] = []
        var loading = true
        var index = 0
        var key: String { "\(kind):\(range.location)" }
    }

    final class VoiceState {
        enum Phase { case idle, recording, finalizing }
        var phase = Phase.idle
        var hold = false
        var zone = VoiceZone.send
        var finishMode = "send"
        var softwareKeyboardAtStart = false
        var editAfter = false
        /// The recording ended by a touch on its transcript, to edit: the keyboard comes up.
        var editByTouch = false
        var preDraft = ""
        var preBefore = ""
        var preAfter = ""
        var text = ""
        var utterances: [(text: String, definite: Bool)] = []
        var pointer: CGPoint?
    }

    // MARK: Init

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        clipsToBounds = false
        build()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func build() {
        let m = ComposerMetrics.self
        panel.cornerConfiguration = .corners(radius: .fixed(m.radius))
        panel.clipsToBounds = true
        addSubview(panel)
        updateGlassPress()
        let content = panel.contentView

        zoneWash.isUserInteractionEnabled = false
        zoneWash.alpha = 0
        content.addSubview(zoneWash)

        field.backgroundColor = .clear
        field.layer.cornerRadius = m.radius - m.pad
        field.layer.cornerCurve = .continuous
        field.clipsToBounds = true
        content.addSubview(field)

        annotationShelf.isHidden = true
        annotationShelf.onRemove = { [weak self] id in self?.removeAnnotation(id: id) }
        annotationShelf.onInspect = { [weak self] id in self?.inspectAnnotation(id: id) }
        field.addSubview(annotationShelf)

        textView.backgroundColor = .clear
        textView.delegate = self
        textView.owner = self
        textView.textContainer.lineFragmentPadding = 0
        textView.autocorrectionType = .default
        textView.spellCheckingType = .no
        textView.smartQuotesType = .no
        textView.smartDashesType = .no
        textView.writingToolsBehavior = .none
        textView.keyboardDismissMode = .none
        textView.showsVerticalScrollIndicator = false
        // Keep native scrolling and caret reveal enabled even before overflow:
        // a disabled UITextView can report only its bounds as its content size.
        textView.alwaysBounceVertical = false
        textView.accessibilityLabel = "Message".localized
        textView.accessibilityIdentifier = "composer-input"
        applyTextStyle()
        NotificationCenter.default.addObserver(self, selector: #selector(defaultsChanged), name: UserDefaults.didChangeNotification, object: nil)
        field.addSubview(textView)
#if os(iOS)
        // A scrolling UITextView can consume the touch before touchesBegan
        // reaches the view. Reveal a quiet keyboard on a tap, never on a pan.
        let tap = UITapGestureRecognizer(target: textView, action: #selector(ComposerTextView.showKeyboard))
        tap.cancelsTouchesInView = false
        tap.delegate = self
        textView.addGestureRecognizer(tap)
#endif

        placeholder.text = "Ask anything"
        placeholder.textColor = .tertiaryLabel
        placeholder.isUserInteractionEnabled = false
        placeholder.lineBreakMode = .byTruncatingTail
        field.addSubview(placeholder)

        voiceListeningPlaceholder.text = "Listening…"
        voiceListeningPlaceholder.textColor = .tertiaryLabel
        voiceListeningPlaceholder.isUserInteractionEnabled = false
        voiceListeningPlaceholder.lineBreakMode = .byTruncatingTail
        voiceListeningPlaceholder.alpha = 0
        voiceListeningPlaceholder.isHidden = true
        field.addSubview(voiceListeningPlaceholder)

        voicePreview.backgroundColor = .clear
        voicePreview.isEditable = false
        voicePreview.isSelectable = false
        voicePreview.textContainer.lineFragmentPadding = 0
        voicePreview.showsVerticalScrollIndicator = false
        voicePreview.alwaysBounceVertical = false
        voicePreview.isHidden = true
        voicePreview.isUserInteractionEnabled = true
        voicePreview.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(voicePreviewTapped)))
        field.addSubview(voicePreview)

        attachmentStrip.showsHorizontalScrollIndicator = false
        attachmentStrip.alwaysBounceHorizontal = false
        attachmentStrip.isHidden = true
        content.addSubview(attachmentStrip)

        content.addSubview(toolbar)
        plusButton.setImage(UIImage(systemName: "plus", withConfiguration: UIImage.SymbolConfiguration(pointSize: m.plusSymbol, weight: .regular)), for: .normal)
        plusButton.tintColor = .label
        plusButton.isPointerInteractionEnabled = true
        plusButton.accessibilityLabel = "Add photos or files".localized
        plusButton.showsMenuAsPrimaryAction = true
        plusButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.plusMenuItems() ?? [])
        }])
        plusButton.preferredMenuElementOrder = .fixed
        toolbar.addSubview(plusButton)

        chipButton.addTarget(self, action: #selector(chipTapped), for: .touchUpInside)
        chipButton.accessibilityLabel = "Model and effort".localized
        toolbar.addSubview(chipButton)

        progressButton.isHidden = true
        progressButton.addTarget(self, action: #selector(progressTapped), for: .touchUpInside)
        toolbar.addSubview(progressButton)

        downButton.isHidden = true
        downButton.addTarget(self, action: #selector(downTapped), for: .touchUpInside)
        addSubview(downButton)
        unreadCount.isHidden = true
        unreadCount.textAlignment = .center
        unreadCount.font = .monospacedDigitSystemFont(ofSize: 10, weight: .semibold)
        unreadCount.backgroundColor = Self.accent
        unreadCount.textColor = .white
        unreadCount.layer.cornerRadius = 8
        unreadCount.clipsToBounds = true
        downButton.addSubview(unreadCount)

        var continueConfig = UIButton.Configuration.filled()
        continueConfig.baseBackgroundColor = .tintColor
        continueConfig.baseForegroundColor = .white
        continueConfig.cornerStyle = .capsule
        continueConfig.image = UIImage(systemName: "play.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10, weight: .semibold))
        continueConfig.imagePadding = 4
        continueConfig.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 11, bottom: 0, trailing: 11)
        let continueTitle = String(localized: "Continue")
        continueConfig.attributedTitle = AttributedString(continueTitle, attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 13, weight: .medium)]))
        continueButton.configuration = continueConfig
        continueButton.isPointerInteractionEnabled = true
        continueButton.isHidden = true
        continueButton.accessibilityLabel = continueTitle
        continueButton.addTarget(self, action: #selector(continueTapped), for: .touchUpInside)
        toolbar.addSubview(continueButton)

        actionButton.addTarget(self, action: #selector(actionTapped), for: .touchUpInside)
        toolbar.addSubview(actionButton)

        voiceBar.isHidden = true
        content.addSubview(voiceBar)
        voiceCancel.accessibilityLabel = "Cancel voice input".localized
        voiceStop.accessibilityLabel = "Stop recording".localized
        voiceSend.accessibilityLabel = "Stop and send".localized
        // The app's accent itself: `.tintColor` here would resolve against the button's own white tint
        // and draw a white circle under a white arrow.
        voiceSend.fill = Self.accent
        voiceSend.tintColor = .white
        voiceCancel.tintColor = .secondaryLabel
        voiceStop.tintColor = .label
        voiceCancel.addTarget(self, action: #selector(voiceCancelTapped), for: .touchUpInside)
        voiceStop.addTarget(self, action: #selector(voiceStopTapped), for: .touchUpInside)
        voiceSend.addTarget(self, action: #selector(voiceSendTapped), for: .touchUpInside)
        wave.isUserInteractionEnabled = true
        wave.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(voicePreviewTapped)))
        [voiceCancel, wave, voiceStop, voiceSend].forEach { voiceBar.addSubview($0) }

        cancelFloat.cornerConfiguration = .capsule()
        cancelFloat.clipsToBounds = true
        cancelFloat.isUserInteractionEnabled = false
        cancelFloat.alpha = 0
        cancelFloatIcon.image = UIImage(systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
        cancelFloatIcon.tintColor = .systemRed
        cancelFloatIcon.contentMode = .center
        cancelFloat.contentView.addSubview(cancelFloatIcon)
        addSubview(cancelFloat)

        errorPill.textColor = .systemRed
        errorPill.font = .systemFont(ofSize: ComposerMetrics.subFont)
        errorPill.textAlignment = .center
        errorPill.backgroundColor = .secondarySystemGroupedBackground
        errorPill.layer.borderColor = UIColor.separator.cgColor
        errorPill.layer.borderWidth = 1 / max(1, UIScreen.main.scale)
        errorPill.clipsToBounds = true
        errorPill.isHidden = true
        addSubview(errorPill)

        completion.isHidden = true
        completion.onPick = { [weak self] index in self?.pickComplete(index) }
        completion.onHover = { [weak self] index in
            guard let self, self.complete?.items.indices.contains(index) == true else { return }
            self.complete?.index = index
            self.completion.setActive(index)
        }
        addSubview(completion)

        readOnlyPill.cornerConfiguration = .capsule()
        readOnlyPill.clipsToBounds = true
        readOnlyPill.isHidden = true
        readOnlyLabel.textColor = .secondaryLabel
        readOnlyLabel.font = .systemFont(ofSize: ComposerMetrics.uiFont)
        readOnlyLabel.textAlignment = .center
        readOnlyPill.contentView.addSubview(readOnlyLabel)
        addSubview(readOnlyPill)

        dropRing.isUserInteractionEnabled = false
        dropRing.layer.borderColor = UIColor.tintColor.cgColor
        dropRing.layer.borderWidth = 2
        dropRing.layer.cornerRadius = ComposerMetrics.radius
        dropRing.layer.cornerCurve = .continuous
        dropRing.isHidden = true
        panel.contentView.addSubview(dropRing)

        holdRecognizer.delegate = self
        holdRecognizer.onHold = { [weak self] state, point in
            guard let self else { return }
            self.handleHold(state, at: self.convert(point, from: nil))
        }
        panel.addGestureRecognizer(holdRecognizer)

        addInteraction(UIDropInteraction(delegate: self))
        syncActionButton()
    }

    /// The draft's one text style, at the current Text Size: typed text, the placeholder and the
    /// recording's preview all draw with it, so dictating never changes the text's size or weight.
    private var bodyAttributes: [NSAttributedString.Key: Any] = [:]
    private var appliedTextScale: CGFloat = 0

    private func applyTextStyle() {
        let font = ComposerMetrics.bodyFont
        let line = ComposerMetrics.lineHeight
        let inset = max(6, (ComposerMetrics.field - line) / 2)
        let insets = UIEdgeInsets(top: inset, left: 16, bottom: inset, right: 16)
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = line
        style.maximumLineHeight = line
        bodyAttributes = [.font: font, .foregroundColor: UIColor.label, .paragraphStyle: style,
                          .baselineOffset: (line - font.lineHeight) / 2]
        appliedTextScale = ComposerMetrics.textScale
        textView.typingAttributes = bodyAttributes
        textView.font = font
        textView.textContainerInset = insets
        voicePreview.font = font
        voicePreview.textContainerInset = insets
        placeholder.font = font
        voiceListeningPlaceholder.font = font
    }

    /// Text Size changed (Settings, or another device through the shared prefs): restyle the draft
    /// and the preview together. The field kept the size it was built with before. UserDefaults posts
    /// on the thread that wrote (the voice controller writes from a task), so this hops to the main actor.
    @objc nonisolated private func defaultsChanged() {
        Task { @MainActor [weak self] in
            guard let self, ComposerMetrics.textScale != self.appliedTextScale else { return }
            self.applyTextStyle()
            self.restyleText()
            self.renderVoicePreview()
            self.relayout()
        }
    }

    // MARK: Configuration from the app

    /// A new screen or chat resets the draft to `draft`; the same chat keeps what is typed.
    func configure(_ next: ComposerConfig, draft: String?) {
        let changed = next.screen != config.screen || next.sessionId != config.sessionId
        let shouldAnimate = !motionHeld && !changed && draft == nil && config.screen != .none && next.screen == config.screen
        let wasSuppressed = suppressChromeAnimation
        suppressChromeAnimation = !shouldAnimate
        defer { suppressChromeAnimation = wasSuppressed }
        if changed {
            flushDraft()
            draftID = UUID()
            attachmentLoads = 0
            expandedDraft = false
            // The host keeps the recording (`suspendVoiceInput`); its text comes back as a kept draft.
            if voice.phase != .idle { exitVoice(restore: true, animateVoiceTransition: false) }
            attachments = []
            annotations = []
            annotationThumbs = [:]
            errorText = nil
            historyIndex = -1
            mentions = []
            voiceRecordings = []
            page = ComposerPageState()
            closeComplete(animated: false)
            renderAttachments(animated: false)
            if draft == nil { setText("") }
        }
        let wasReadOnly = config.readOnly
        config = next
        if next.readOnly, !wasReadOnly, voice.phase != .idle { exitVoice(restore: true, animateVoiceTransition: false) }
        if let draft {
            if next.screen == .chat {
                let split = AnnotationCodec.split(draft)
                annotations = restoredAnnotations(split.annotations, session: next.sessionId)
                annotationThumbs = [:]
                rehydrateAnnotationThumbs()
                syncDraftAnnotationsCache()
                setText(split.body)
            } else {
                annotations = []
                annotationThumbs = [:]
                setText(draft)
            }
        }
        if changed { restoreFiles() }
        isHidden = next.screen == .none
        chipButton.chip = next.readOnly ? nil : next.chip
        renderAnnotations(animated: shouldAnimate)
        renderChrome(animated: shouldAnimate)
        relayout(animated: shouldAnimate && next.readOnly != wasReadOnly)
#if DEBUG
        // Screenshots of the recording state (`-composerVoice YES`): starts dictation once, 3 s (`-composerVoiceDelay`) after a chat shows.
        if next.screen == .chat, !Self.voiceShotDone, UserDefaults.standard.bool(forKey: "composerVoice") {
            Self.voiceShotDone = true
            // `-composerVoiceText "draft|confirmed|pending"`: the draft as typed text first, then the
            // same draft under a recording with that transcript, to compare the two renderings.
            let parts = (UserDefaults.standard.string(forKey: "composerVoiceText") ?? "").components(separatedBy: "|")
            // The recording shows without a microphone, so the simulator keeps it on screen.
            if parts.count == 3 { setText(parts[0]); Self.voiceShotOnly = true }
            // `-composerVoiceScale 1.16`: Text Size changes after the draft is in, as from another device.
            let scale = UserDefaults.standard.double(forKey: "composerVoiceScale")
            if scale > 0 { UserDefaults.standard.set(scale, forKey: "textScale") }
            let delay = max(3, UserDefaults.standard.double(forKey: "composerVoiceDelay"))
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.startVoice(hold: false, at: nil)
                guard parts.count == 3 else { return }
                self?.handleVoiceEvent(["kind": "partial", "text": parts[1] + parts[2],
                                        "utterances": [["text": parts[1], "definite": true], ["text": parts[2], "definite": false]]])
            }
        }
#endif
    }
#if DEBUG
    private static var voiceShotDone = false
    private static var voiceShotOnly = false
#endif

    /// Promoting Everything to its real id keeps the draft and attachments in place.
    func promote(to sessionId: String) {
        let oldID = config.sessionId
        config.sessionId = sessionId
        if let oldID {
            ChatMediaCache.shared.migrateDraftAnnotations(from: oldID, to: sessionId)
        }
        syncDraftAnnotationsCache()
    }

    func setMembers(_ list: [(label: String, name: String, conversation: String?)]) {
        members = list.filter { $0.conversation != nil && $0.conversation != config.sessionId && !$0.name.isEmpty }
            .map { (tag: "@" + ($0.label.isEmpty ? $0.name : $0.label), id: $0.name) }
            .sorted { $0.tag.count > $1.tag.count }
    }

    func setPageState(_ next: ComposerPageState) {
        guard next != page else { return }
        page = next
        renderChrome()
    }

    var isEditing: Bool { textView.isFirstResponder }
    var text: String { textView.text ?? "" }
    var isRecording: Bool { voice.phase != .idle }

    override var canBecomeFirstResponder: Bool { voice.phase != .idle }

    // MARK: Layout

    /// The panel's frame, for the page's progress card and the model picker.
    var panelFrame: CGRect { panel.frame }
    /// The constraints the container that shows this composer placed it with (`HostContainerView`).
    var hostConstraints: [NSLayoutConstraint] = []

    private var column: (x: CGFloat, width: CGFloat) {
        let sideOverride: CGFloat? = ComposerMetrics.isPhone
            ? (keyboardUp ? ComposerMetrics.keyboardGap : ComposerMetrics.restInset)
            : nil
        return ComposerMetrics.column(in: bounds.width, sideOverride: sideOverride)
    }

    /// Room under the panel: the screen's foot at rest, the keyboard's top while it is docked.
    func bottomPadding(safeBottom: CGFloat, keyboardUpOverride: Bool? = nil) -> CGFloat {
        if keyboardUpOverride ?? keyboardUp { return ComposerMetrics.keyboardGap }
        if ComposerMetrics.isPhone { return max(20, ComposerMetrics.restInset) }
        return max(14, safeBottom)
    }

    private var quoteSectionHeight: CGFloat {
        guard !annotations.isEmpty, config.screen == .chat, !config.readOnly else { return 0 }
        let m = ComposerMetrics.self
        let availableW = max(120, column.width - 2 * m.pad - 2 * m.quoteInset)
        let shelfH = annotationShelf.height(forWidth: availableW)
        return m.quoteInset + shelfH + m.quoteGap
    }

    private var fieldHeight: CGFloat { measureFieldHeight(forceReflow: false) }

    private var panelChrome: CGFloat {
        let m = ComposerMetrics.self
        return 2 * m.pad + stripHeight + m.rowGap + m.toolbar
    }

    private var stackHeight: CGFloat {
        let gap = ComposerMetrics.stackGap
        let error: CGFloat = showsErrorPill ? 26 + gap : 0
        return error + (voiceDraftRows.isEmpty ? 0 : CGFloat(voiceDraftRows.count) * 46 + gap - 6)
    }

    /// The dock lives inside a full-height host, even with a landscape keyboard.
    /// Keep two lines of conversation above a collapsed editor in tight spaces.
    private func textHeightLimit(expanded: Bool, quote: CGFloat) -> CGFloat {
        let m = ComposerMetrics.self
        guard let host = superview as? HostContainerView, host.bounds.height > 0 else { return .greatestFiniteMagnitude }
        let safeTop = host.hostWebView?.safeAreaInsets.top ?? host.safeAreaInsets.top
        let foot = bottomPadding(safeBottom: window?.safeAreaInsets.bottom ?? host.safeAreaInsets.bottom,
                                 keyboardUpOverride: host.keyboardOverlap > 1)
        let room = host.bounds.height - host.keyboardOverlap - safeTop - transcriptTopInset - foot
        let remaining = room - panelChrome - stackHeight - quote
        return max(m.field, floor(remaining - (expanded ? 0 : 2 * m.lineHeight)))
    }

    private func measureFieldHeight(forceReflow: Bool) -> CGFloat {
        let m = ComposerMetrics.self
        let line = m.lineHeight
        let quoteH = quoteSectionHeight
        if voice.phase != .idle {
            let width = max(1, column.width - 2 * m.pad)
            let isEmpty = (voicePreview.attributedText?.length ?? 0) == 0
            let h = isEmpty ? m.field : voicePreview.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
            let height = CGFloat(ComposerFieldHeight.clamped(
                measuredContentHeight: Double(h),
                isEmpty: isEmpty,
                minHeight: Double(m.field),
                lineHeight: Double(line),
                maxLines: m.maxLines
            ))
            return quoteH + min(height, textHeightLimit(expanded: false, quote: quoteH))
        }
        if (textView.text ?? "").isEmpty { return quoteH + m.field }
        let width = max(1, column.width - 2 * m.pad)
        let content: CGFloat
        // TextKit already laid out this width, including textContainerInset. Asking
        // sizeThatFits with the insets subtracted again reflows the entire draft.
        if !forceReflow, textView.bounds.width == width, textView.contentSize.height > 0 {
            content = textView.contentSize.height
        } else {
            content = textView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        }
        let height = CGFloat(ComposerFieldHeight.clamped(
            measuredContentHeight: Double(content),
            isEmpty: false,
            minHeight: Double(m.field),
            lineHeight: Double(line),
            maxLines: m.maxLines + m.additionalLines(expanded: expandedDraft, height: superview?.bounds.height ?? 0)
        ))
        return quoteH + min(height, textHeightLimit(expanded: expandedDraft, quote: quoteH))
    }

    private var stripHeight: CGFloat { attachments.isEmpty ? 0 : 56 + 12 }

    /// The panel and what stacks above it, without the padding under it.
    var contentHeight: CGFloat {
        guard config.screen != .none else { return 0 }
        if config.readOnly { return 46 + stackHeight }
        return panelChrome + (fieldHeightCache > 0 ? fieldHeightCache : fieldHeight) + stackHeight
    }

    /// Guards against re-entering host layout while `ComposerView.layoutSubviews` is running.
    private var inLayoutSubviews = false
    /// Suppresses premature `contentSize` callbacks while `setText` is still restyling.
    private var settingTextProgrammatically = false

    /// Measures `fieldHeight` and, if it changed, updates `fieldHeightCache` and notifies the host
    /// container synchronously so `ComposerView`'s height constraint and `panel`'s bounds animate
    /// together in one bottom-anchored transaction (never snapping `panel` one frame ahead).
    func syncFieldHeight(animated: Bool, forceReflow: Bool = false) {
        guard !config.readOnly, bounds.width > 0 else { return }
        if settingTextProgrammatically && !forceReflow { return }
        let fh = measureFieldHeight(forceReflow: forceReflow)
        guard abs(fh - fieldHeightCache) > 0.5 else { return }
        let first = fieldHeightCache == 0
        fieldHeightCache = fh
        guard !first else { return }
        let shouldAnimate = animated && canMove && !inLayoutSubviews
        setNeedsLayout()
        if !shouldAnimate { superview?.setNeedsLayout() }
        if inLayoutSubviews {
            DispatchQueue.main.async { [weak self] in self?.onEvent?(.layout(animated: false)) }
        } else {
            onEvent?(.layout(animated: shouldAnimate))
        }
    }

    override func layoutSubviews() {
        inLayoutSubviews = true
        defer { inLayoutSubviews = false }
        super.layoutSubviews()
        let m = ComposerMetrics.self
        let (x, width) = column
        // Fallback measurement for initial layout or width changes (window resize / rotation).
        if !config.readOnly {
            syncFieldHeight(animated: false)
        }
        // Anchor strictly to the bottom edge of `ComposerView` (`bounds.height - bottomPad`), never
        // from `y = 0`: when height grows or shrinks, the bottom stays locked and only the top moves.
        let safeBottom = window?.safeAreaInsets.bottom ?? superview?.safeAreaInsets.bottom ?? safeAreaInsets.bottom
        let bottomPad = bottomPadding(safeBottom: safeBottom)
        var y = bounds.height > 0 ? bounds.height - bottomPad : contentHeight
        if config.readOnly {
            readOnlyPill.isHidden = false
            panel.isHidden = true
            readOnlyPill.frame = CGRect(x: x, y: y - 46, width: width, height: 46)
            readOnlyLabel.frame = readOnlyPill.bounds.insetBy(dx: 16, dy: 0)
            y -= 46
        } else {
            readOnlyPill.isHidden = true
            panel.isHidden = false
            let fh = fieldHeightCache > 0 ? fieldHeightCache : fieldHeight
            let ph = 2 * m.pad + stripHeight + fh + m.rowGap + m.toolbar
            Self.setUnscaledFrame(panel, CGRect(x: x, y: y - ph, width: width, height: ph))
            y -= ph
            layoutPanel(fieldHeight: fh)
        }
        if !voiceDraftRows.isEmpty {
            y -= m.stackGap - 6
            for row in voiceDraftRows.reversed() {
                let size = row.sizeThatFits(CGSize(width: width, height: 40))
                y -= 40 + 6
                row.frame = CGRect(x: x + (width - size.width) / 2, y: y + 6, width: size.width, height: 40)
            }
        }
        if showsErrorPill {
            let size = errorPill.sizeThatFits(CGSize(width: width - 24, height: 26))
            let w = min(width, size.width + 24)
            y -= 26 + m.stackGap
            errorPill.bounds = CGRect(x: 0, y: 0, width: w, height: 26)
            errorPill.center = CGPoint(x: x + width / 2, y: y + 13)
            errorPill.layer.cornerRadius = 13
        }
        let down = ComposerDownButton.side
        downButton.bounds = CGRect(x: 0, y: 0, width: down, height: down)
        downButton.center = CGPoint(x: x + width - down / 2, y: y - 10 - down / 2)
        let side = m.toolbar
        cancelFloat.bounds = CGRect(x: 0, y: 0, width: side, height: side)
        cancelFloat.center = CGPoint(x: panel.frame.midX, y: panel.frame.minY - 12 - side / 2)
        cancelFloatIcon.frame = cancelFloat.bounds
        layoutCompletion(animated: false)
    }

    /// Sizes and positions a view via `bounds` + `center` so an active scale/offset `transform`
    /// (from `Motion.setVisible` or `Motion.pressScale`) never corrupts its `bounds`. Preserves
    /// `bounds.origin` so `UIScrollView` subclasses (`UITextView`) keep their scroll offset.
    private static func setUnscaledFrame(_ view: UIView, _ rect: CGRect) {
        let size = rect.size
        let center = CGPoint(x: rect.midX, y: rect.midY)
        if view.bounds.size != size { view.bounds = CGRect(origin: view.bounds.origin, size: size) }
        if view.center != center { view.center = center }
    }

    private func layoutPanel(fieldHeight fh: CGFloat) {
        let m = ComposerMetrics.self
        let w = panel.bounds.width
        zoneWash.frame = panel.bounds
        var y = m.pad
        if !attachments.isEmpty {
            attachmentStrip.frame = CGRect(x: m.pad, y: y, width: w - 2 * m.pad, height: 56 + 12)
            y += 56 + 12
        }
        Self.setUnscaledFrame(field, CGRect(x: m.pad, y: y, width: w - 2 * m.pad, height: fh))
        let quoteH = quoteSectionHeight
        let shelfW = max(0, field.bounds.width - 2 * m.quoteInset)
        let shelfH = quoteH > 0 ? max(0, quoteH - m.quoteInset - m.quoteGap) : 0
        let shelfFrame = CGRect(x: m.quoteInset, y: m.quoteInset, width: shelfW, height: shelfH)
        Self.setUnscaledFrame(annotationShelf, shelfFrame)
        let textBounds = CGRect(x: 0, y: quoteH, width: field.bounds.width, height: max(m.field, fh - quoteH))
        let line = m.lineHeight
        let inset = max(6, (m.field - line) / 2)
        let insets = UIEdgeInsets(top: inset, left: 16, bottom: inset, right: 16)
        if textView.textContainerInset != insets { textView.textContainerInset = insets }
        if voicePreview.textContainerInset != insets { voicePreview.textContainerInset = insets }
        Self.setUnscaledFrame(textView, textBounds)
        placeholder.frame = CGRect(x: 16, y: quoteH + inset, width: field.bounds.width - 32, height: line)
        voiceListeningPlaceholder.frame = placeholder.frame
        Self.setUnscaledFrame(voicePreview, textBounds)
        dropRing.frame = panel.bounds
        y += fh + m.rowGap
        let barRect = CGRect(x: m.pad, y: y, width: w - 2 * m.pad, height: m.toolbar)
        Self.setUnscaledFrame(toolbar, barRect)
        Self.setUnscaledFrame(voiceBar, barRect)
        layoutToolbar()
        layoutVoiceBar()
        panel.layoutIfNeeded()
    }

    private func layoutToolbar() {
        let m = ComposerMetrics.self
        let h = toolbar.bounds.height
        plusButton.frame = CGRect(x: 0, y: 0, width: m.toolbar, height: h)
        var right = toolbar.bounds.width
        if showsAction {
            right -= m.hit.width
            actionButton.bounds = CGRect(x: 0, y: 0, width: m.hit.width, height: m.hit.height)
            actionButton.center = CGPoint(x: right + m.hit.width / 2, y: h / 2)
        }
        if showsContinue {
            let size = continueButton.sizeThatFits(CGSize(width: 200, height: m.button))
            right -= size.width + 4
            continueButton.bounds = CGRect(x: 0, y: 0, width: size.width, height: m.button)
            continueButton.center = CGPoint(x: right + size.width / 2, y: h / 2)
            right -= 6
        }
        if showsProgress {
            right -= m.progress.width + 4
            progressButton.bounds = CGRect(x: 0, y: 0, width: m.progress.width, height: m.progress.height)
            progressButton.center = CGPoint(x: right + m.progress.width / 2, y: h / 2)
        }
        let chipX = plusButton.frame.maxX
        Self.setUnscaledFrame(chipButton, CGRect(x: chipX, y: 0, width: max(0, right - chipX - 4), height: h))
    }

    private func layoutVoiceBar() {
        let m = ComposerMetrics.self
        let h = voiceBar.bounds.height
        let w = voiceBar.bounds.width
        let b = m.button
        let pad: CGFloat = ComposerMetrics.isPhone || !Idiom.isMac ? 7 : 6
        let gap: CGFloat = 8
        let cy = (h - b) / 2
        if voice.hold {
            let stopRect = CGRect(x: pad, y: cy, width: b, height: b)
            let sendRect = CGRect(x: w - pad - b, y: cy, width: b, height: b)
            Self.setUnscaledFrame(voiceStop, stopRect)
            Self.setUnscaledFrame(voiceSend, sendRect)
            wave.frame = CGRect(x: stopRect.maxX + gap, y: 0, width: max(0, sendRect.minX - gap - stopRect.maxX - gap), height: h)
        } else {
            let cancelRect = CGRect(x: pad, y: cy, width: b, height: b)
            let sendRect = CGRect(x: w - pad - b, y: cy, width: b, height: b)
            let stopRect = CGRect(x: sendRect.minX - gap - b, y: cy, width: b, height: b)
            Self.setUnscaledFrame(voiceCancel, cancelRect)
            Self.setUnscaledFrame(voiceSend, sendRect)
            Self.setUnscaledFrame(voiceStop, stopRect)
            wave.frame = CGRect(x: cancelRect.maxX + gap, y: 0, width: max(0, stopRect.minX - gap - cancelRect.maxX - gap), height: h)
        }
    }

    private func layoutCompletion(animated: Bool) {
        guard complete != nil || showsCompletion else { return }
        // The dock is only as tall as its controls. Measure the space above it in the
        // host, which moves the dock with the keyboard, and clear the window toolbar.
        let bottom = min(0, panel.frame.minY) - 8
        let hostTop = superview.map { convert($0.safeAreaLayoutGuide.layoutFrame, from: $0).minY } ?? 0
        let barBottom = window.map { convert($0.safeAreaLayoutGuide.layoutFrame, from: $0).minY + 56 } ?? hostTop
        let height = CompletionLayout.height(count: complete?.items.count ?? 0,
                                             available: bottom - max(hostTop, barBottom), maxRows: 8)
        let wasVisible = showsCompletion
        defer {
            if showsCompletion != wasVisible { UIMenuSystem.main.setNeedsRebuild() }
        }
        guard height > 0, !panel.isHidden else {
            if showsCompletion {
                showsCompletion = false
                Motion.setVisible(completion, visible: false, offsetY: 6, scale: 0.96, animated: animated && canMove)
            } else {
                completion.isHidden = true
            }
            return
        }
        let targetFrame = CGRect(x: panel.frame.minX, y: bottom - height, width: panel.frame.width, height: height)
        let canAnimate = animated && canMove
        if !showsCompletion {
            showsCompletion = true
            completion.transform = .identity
            Self.setUnscaledFrame(completion, targetFrame)
            Motion.setVisible(completion, visible: true, offsetY: 10, scale: 0.96, animated: canAnimate)
        } else if canAnimate, abs(completion.bounds.height - targetFrame.height) > 0.5 || abs(completion.center.y - targetFrame.midY) > 0.5 {
            Motion.springAnimate(duration: 0.24, damping: 0.88) {
                Self.setUnscaledFrame(self.completion, targetFrame)
                self.completion.layoutIfNeeded()
            }
        } else {
            Self.setUnscaledFrame(completion, targetFrame)
        }
        completion.scrollToActive()
    }

    /// The container lays the composer out again (its height changed).
    private func relayout(animated: Bool = false) {
        let shouldAnimate = animated && canMove
        setNeedsLayout()
        if !shouldAnimate { superview?.setNeedsLayout() }
        onEvent?(.layout(animated: shouldAnimate))
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        // Only the drawn parts take touches: the rest of the dock lets them through to the page.
        for v in [panel, readOnlyPill, errorPill, completion] as [UIView]
            where !v.isHidden && v.alpha > 0.05 && v.frame.contains(point) { return true }
        if !downButton.isHidden && downButton.alpha > 0.05 &&
            downButton.frame.insetBy(dx: -ComposerDownButton.hitOutset, dy: -ComposerDownButton.hitOutset).contains(point) {
            return true
        }
        return voiceDraftRows.contains { $0.frame.contains(point) }
    }

    // MARK: Text

    private func setText(_ value: String, animated: Bool = false) {
        textViewFade.reset(settledText: value)
        settingTextProgrammatically = true
        textView.text = value
        textView.typingAttributes = bodyAttributes
        restyleText()
        settingTextProgrammatically = false
        textChanged(userEdit: false, animated: animated)
    }

    func finishVoiceTextFadeIfNeeded() {
        if textViewFade.isAnimating {
            textViewFade.finishImmediately()
        }
        textView.typingAttributes = bodyAttributes
    }

    private func syncVoiceListeningPlaceholder(animated: Bool) {
        let shouldShow = VoiceListeningPlaceholder.shouldShow(
            voiceActive: voice.phase != .idle,
            displayedText: voicePreview.text ?? "",
            hasMarkedText: textView.markedTextRange != nil
        )
        guard shouldShow != showsVoiceListening else { return }
        showsVoiceListening = shouldShow
        voiceListeningSeq &+= 1
        let seq = voiceListeningSeq
        // Fade in on voice start and fade out when first words arrive; hide immediately when
        // exiting empty voice so "Listening…" never overlaps the restored "Ask anything" label.
        let canAnimate = animated && (shouldShow || voice.phase != .idle)
            && canMove && !PlatformApp.reduceMotion
        if !canAnimate {
            voiceListeningPlaceholder.layer.removeAllAnimations()
            voiceListeningPlaceholder.alpha = shouldShow ? 1 : 0
            voiceListeningPlaceholder.isHidden = !shouldShow
            return
        }
        if shouldShow {
            voiceListeningPlaceholder.isHidden = false
            UIView.animate(
                withDuration: Motion.arriveTime,
                delay: 0,
                options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction]
            ) {
                self.voiceListeningPlaceholder.alpha = 1
            }
        } else {
            UIView.animate(
                withDuration: Motion.leaveTime,
                delay: 0,
                options: [.curveEaseIn, .beginFromCurrentState, .allowUserInteraction]
            ) {
                self.voiceListeningPlaceholder.alpha = 0
            } completion: { [weak self] _ in
                guard let self, self.voiceListeningSeq == seq, !self.showsVoiceListening else { return }
                self.voiceListeningPlaceholder.isHidden = true
            }
        }
    }

    private func restyleText() {
        let selected = textView.selectedRange
        let storage = textView.textStorage
        storage.beginEditing()
        storage.setAttributes(bodyAttributes, range: NSRange(location: 0, length: storage.length))
        storage.endEditing()
        textView.selectedRange = selected
    }

    func syncPlaceholderVisibility() {
        placeholder.isHidden = !ComposerPlaceholderVisibility.shouldShow(
            text: textView.text ?? "",
            hasMarkedText: textView.markedTextRange != nil,
            voiceActive: voice.phase != .idle
        )
    }

    private func textChanged(userEdit: Bool, animated: Bool = false) {
        syncPlaceholderVisibility()
        syncActionButton()
        // Keystrokes that stay on the same line need no panel layout. TextKit
        // notifies us when the text wraps, including after an IME commits.
        if !userEdit { syncFieldHeight(animated: animated, forceReflow: true) }
        if userEdit { scheduleDraftSync() }
    }
    private var expandedDraft = false
    private var fieldHeightCache: CGFloat = 0

    func textViewDidChange(_ textView: UITextView) {
        motionHeld = false
        finishVoiceTextFadeIfNeeded()
        historyIndex = -1
        if textView.markedTextRange == nil {
            if voiceRecordings.count > 0, text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { voiceRecordings = [] }
            updateComplete()
        }
        if errorText != nil { showError(nil) }
        textChanged(userEdit: true)
        // After reading earlier lines, UIKit scrolls just far enough to show the
        // insertion point. Keep the last line's bottom padding inside the field.
        if textView.contentOffset.y + textView.bounds.height < textView.contentSize.height - 1,
           textView.markedTextRange == nil, textView.selectedRange.location == textView.textStorage.length {
            DispatchQueue.main.async { [weak self] in
                guard let view = self?.textView, view.isFirstResponder, !view.isTracking,
                      view.markedTextRange == nil, view.selectedRange.location == view.textStorage.length else { return }
                view.scrollRectToVisible(CGRect(x: 0, y: view.contentSize.height - 1, width: 1, height: 1), animated: true)
            }
        }
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
        lastInsert = (range.location, text, textView.markedTextRange != nil)
        return true
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        if textViewFade.isAnimating {
            textView.typingAttributes = bodyAttributes
        }
        syncPlaceholderVisibility()
        if textView.markedTextRange == nil, complete != nil { updateComplete(typed: false) }
    }

    func textViewDidBeginEditing(_ textView: UITextView) {
        updateGlassPress()
        onEvent?(.interaction)
        onEvent?(.layout(animated: false))
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        updateGlassPress()
        textView.inputView = nil
        syncPlaceholderVisibility()
        closeComplete()
        onEvent?(.layout(animated: false))
    }

    /// The panel presses like a Liquid Glass control: under a finger it lights up and swells, as the web
    /// composer's box did before the native rewrite. Only while its text has no focus: a change of the panel's
    /// geometry under the caret would drop the edit menu (Paste). Touch only: a click into a text field
    /// does not bounce on the Mac.
    private func updateGlassPress() {
        let interactive = !textView.isFirstResponder
        guard (panel.effect as? UIGlassEffect)?.isInteractive != interactive else { return }
        let glass = UIGlassEffect(style: .regular)
        glass.isInteractive = interactive
        panel.effect = glass
    }

    func textViewShouldBeginEditing(_ textView: UITextView) -> Bool {
        voice.phase == .idle && !config.readOnly
    }

#if targetEnvironment(simulator)
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard scrollView === textView, MotionProbe.enabled else { return }
        MotionProbe.log("draft offset \(scrollView.contentOffset.y)")
    }
#endif

    /// `quiet`: the app, not the user, puts the cursor here (a chat opened, a sheet closed, a
    /// recording stopped). Like WebKit's programmatic focus it never raises the software keyboard:
    /// the field takes the cursor with an empty input view (a hardware keyboard types into it as
    /// usual), and a touch on it brings the keyboard.
    func focus(caret: Int? = nil, quiet: Bool = false) {
        guard voice.phase == .idle, !config.readOnly, config.screen != .none else { return }
        if !textView.isFirstResponder {
#if os(iOS)
            // An empty input view keeps the software keyboard down; a hardware keyboard still types.
            textView.inputView = quiet ? UIView() : nil
#endif
            textView.becomeFirstResponder()
        } else if !quiet {
            textView.showKeyboard()
        }
        let length = (text as NSString).length
        textView.selectedRange = NSRange(location: min(length, caret ?? length), length: 0)
        textView.typingAttributes = bodyAttributes
    }


    func blur() {
        if textView.isFirstResponder { textView.resignFirstResponder() }
    }

    private var serializedDraft: String {
        AnnotationCodec.compose(annotations: annotations, body: text)
    }

    private func scheduleDraftSync() {
        guard (config.screen == .chat && config.sessionId != nil) else { return }
        draftTask?.cancel()
        draftTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard let self, !Task.isCancelled else { return }
            self.draftTask = nil
            self.onEvent?(.draftChanged(self.serializedDraft))
        }
    }

    func flushDraft() {
        syncDraftAnnotationsCache()
        guard draftTask != nil else { return }
        draftTask?.cancel()
        draftTask = nil
        onEvent?(.draftChanged(serializedDraft))
    }

    func clearDraft(animated: Bool = false) {
        draftRevision += 1
        rememberFiles([])
        expandedDraft = false
        draftTask?.cancel()
        draftTask = nil
        historyIndex = -1
        voiceRecordings = []
        attachments = []
        annotations = []
        annotationThumbs = [:]
        errorText = nil
        syncDraftAnnotationsCache()
        setText("", animated: animated)
        renderAnnotations(animated: animated)
        renderAttachments(animated: animated)
        renderChrome(animated: animated)
    }

    /// Appends a unified annotation capsule (text excerpt or spotlight region crop) to the composer shelf.
    @discardableResult
    func addAnnotation(
        _ rawAnnotation: DraftAnnotation,
        attachment: Attachment? = nil,
        focus wantsFocus: Bool = false,
        unique: Bool = false
    ) -> Bool {
        guard config.screen == .chat, !config.readOnly else { return false }
        motionHeld = false
        if annotations.count >= AnnotationCodec.maxAnnotations {
            showError("Up to \(AnnotationCodec.maxAnnotations) annotations per message", clearAfter: 3)
            return false
        }
        if unique, annotations.contains(where: {
            $0.kind == rawAnnotation.kind && $0.excerpt == rawAnnotation.excerpt && $0.note == rawAnnotation.note
        }) {
            return false
        }
        var ann = rawAnnotation
        if let attachment {
            let totalAtts = attachments.count + annotations.filter { $0.attachmentID != nil }.count
            if totalAtts >= ImagePrep.maxAttachments {
                showError("Up to \(ImagePrep.maxAttachments) image attachments per message", clearAfter: 3)
                return false
            }
            let attID = ChatMediaCache.shared.saveDraft(attachment)
            ann.attachmentID = attID
            ann.attachmentName = attachment.name
            if let thumb = PlatformImage.decoded(attachment.data) {
                annotationThumbs[attID] = thumb
            }
        }
        annotations.append(ann)
        historyIndex = -1
        syncDraftAnnotationsCache()
        renderAnnotations(animated: true)
        renderChrome(animated: true)
        if wantsFocus { focus() }
        scheduleDraftSync()
        return true
    }

    /// Convenience wrapper preserving legacy callers (swipe-to-quote, context menu Reply).
    @discardableResult
    func insertQuote(_ raw: String, focus wantsFocus: Bool, unique: Bool, preserveWhitespace: Bool = false) -> Bool {
        guard let ann = AnnotationCodec.makeText(
            excerpt: raw,
            note: "",
            source: .chat,
            preserveWhitespace: preserveWhitespace
        ) else { return false }
        return addAnnotation(ann, focus: wantsFocus, unique: unique)
    }

    func removeAnnotation(id: String) {
        guard let idx = annotations.firstIndex(where: { $0.id == id }) else { return }
        let removed = annotations.remove(at: idx)
        let media = removed.attachmentID.flatMap { ChatMediaCache.shared.draft($0) }
        offerUndo("Annotation removed", name: "Remove Annotation") { composer in
            _ = composer.addAnnotation(removed, attachment: media)
        }
        if let attID = removed.attachmentID { annotationThumbs.removeValue(forKey: attID) }
        syncDraftAnnotationsCache()
        renderAnnotations(animated: true)
        renderChrome(animated: true)
        scheduleDraftSync()
    }

    func updateAnnotationNote(id: String, note: String) {
        guard let idx = annotations.firstIndex(where: { $0.id == id }) else { return }
        annotations[idx].note = AnnotationCodec.normalizeNote(note)
        syncDraftAnnotationsCache()
        renderAnnotations(animated: true)
        scheduleDraftSync()
    }

    private func syncDraftAnnotationsCache() {
        guard config.screen == .chat, let sid = config.sessionId, !sid.isEmpty else { return }
        ChatMediaCache.shared.saveDraftAnnotations(annotations, for: sid)
    }

    private func rehydrateAnnotationThumbs() {
        for ann in annotations {
            guard let attID = ann.attachmentID, annotationThumbs[attID] == nil,
                  let att = ChatMediaCache.shared.draft(attID),
                  let thumb = PlatformImage.decoded(att.data) else { continue }
            annotationThumbs[attID] = thumb
        }
    }

    private func inspectAnnotation(id: String) {
        guard let ann = annotations.first(where: { $0.id == id }) else { return }
        guard let presenter = nearestViewController() else { return }
        let title = ann.source.label.isEmpty ? "Annotation".localized : ann.source.label
        var messageParts: [String] = []
        if !ann.excerpt.isEmpty {
            messageParts.append(String(ann.excerpt.prefix(240)))
        }
        if let dom = ann.domHint, !dom.isEmpty {
            messageParts.append(dom)
        }
        let alert = UIAlertController(
            title: title,
            message: messageParts.isEmpty ? nil : messageParts.joined(separator: "\n"),
            preferredStyle: .alert
        )
        alert.addTextField { field in
            field.placeholder = "Reply".localized
            field.text = ann.note
            field.clearButtonMode = .whileEditing
        }
        if let attID = ann.attachmentID {
            alert.addAction(UIAlertAction(title: "View Crop".localized, style: .default) { [weak self] _ in
                self?.onEvent?(.previewImages(urls: ["swarm://draft/\(attID)"], index: 0))
            })
        }
        alert.addAction(UIAlertAction(title: "Remove".localized, style: .destructive) { [weak self] _ in
            self?.removeAnnotation(id: id)
        })
        alert.addAction(UIAlertAction(title: "Cancel".localized, style: .cancel))
        alert.addAction(UIAlertAction(title: "Save".localized, style: .default) { [weak self] _ in
            let nextNote = alert.textFields?.first?.text ?? ""
            self?.updateAnnotationNote(id: id, note: nextNote)
        })
        presenter.present(alert, animated: true)
    }

    private func nearestViewController() -> UIViewController? {
        var r: UIResponder? = next
        while let cur = r {
            if let vc = cur as? UIViewController { return vc }
            r = cur.next
        }
        return window?.rootViewController
    }

    private func renderAnnotations(animated: Bool) {
        let show = !annotations.isEmpty && config.screen == .chat && !config.readOnly
        let canAnimate = animated && canMove
        annotationShelf.configure(annotations: show ? annotations : [], thumbs: annotationThumbs)
        let changed = show != showsAnnotationShelf
        if changed {
            showsAnnotationShelf = show
            if show {
                UIView.performWithoutAnimation {
                    let m = ComposerMetrics.self
                    let w = field.bounds.width > 0 ? field.bounds.width : max(0, column.width - 2 * m.pad)
                    let shelfW = max(0, w - 2 * m.quoteInset)
                    let frame = CGRect(x: m.quoteInset, y: m.quoteInset, width: shelfW, height: annotationShelf.height(forWidth: shelfW))
                    Self.setUnscaledFrame(annotationShelf, frame)
                    annotationShelf.layoutIfNeeded()
                }
            }
            Motion.setVisible(annotationShelf, visible: show, offsetY: -4, scale: 0.98, animated: canAnimate)
        } else if !show {
            annotationShelf.isHidden = true
        }
        syncFieldHeight(animated: canAnimate, forceReflow: true)
        setNeedsLayout()
    }

    static func quoteLines(_ raw: String) -> String {
        ComposerQuote.quoteLines(raw)
    }

    // MARK: Send

    private var canSendNow: Bool {
        AnnotationCodec.canSend(text: text, attachmentCount: attachments.count, annotations: annotations)
    }

    func canReplaceSharedDraft(_ previous: String) -> Bool {
        draftTask == nil && textView.markedTextRange == nil && voice.phase == .idle
            && attachmentLoads == 0 && serializedDraft == previous
    }

    var canRestoreSend: Bool {
        !config.readOnly && attachmentLoads == 0 && text.isEmpty && attachments.isEmpty
            && annotations.isEmpty && voice.phase == .idle && textView.markedTextRange == nil
    }

    func submit(_ mode: String) {
        guard !config.readOnly, config.screen != .none, voice.phase == .idle else { return }
        let raw = expandMentions(text.trimmingCharacters(in: .whitespacesAndNewlines))
        guard AnnotationCodec.canSend(text: raw, attachmentCount: attachments.count, annotations: annotations) else { return }
        guard canSubmitAttachments(annotations) else { return }
        motionHeld = false
        closeComplete()
        mentions = []
        let composed = AnnotationCodec.compose(annotations: annotations, body: raw)
        let body = Self.appendVoiceRecordings(composed, voiceRecordings)
        voiceRecordings = []
        var atts = attachments.map { IncomingAttachment(id: $0.id, name: $0.attachment.name, mime: $0.attachment.mime, dataBase64: nil, localFile: $0.attachment) }
        for ann in annotations {
            if let attID = ann.attachmentID, let staged = ChatMediaCache.shared.draft(attID) {
                atts.append(IncomingAttachment(id: attID, name: ann.attachmentName ?? staged.name, mime: staged.mime, dataBase64: nil))
            }
        }
        onEvent?(.send(text: body, mode: mode == "queue" ? "queue" : "steer", attachments: atts))
        // The send already handed its draft to the store. Clearing only this
        // editor must not publish a second, unconditional deletion.
        clearDraft(animated: true)
    }

    static func appendVoiceRecordings(_ text: String, _ paths: [String]) -> String {
        ComposerTextHelpers.appendVoiceRecordings(text, paths)
    }

    private func expandMentions(_ text: String) -> String {
        ComposerTextHelpers.expandMentions(text, tags: members + mentions)
    }

    // MARK: Chrome (buttons, error, read only)

    private func renderChrome(animated: Bool = true) {
        let canAnimate = animated && canMove
        let progressWasShown = showsProgress
        readOnlyLabel.text = config.readOnlyText.isEmpty ? "Read only: from the Antigravity app" : config.readOnlyText
        let errorNow = errorText
        let errorShouldShow = errorNow != nil && errorNow?.isEmpty == false
        let errorChanged = errorShouldShow != showsErrorPill
        errorPill.text = errorNow
        if errorChanged {
            showsErrorPill = errorShouldShow
            Motion.setVisible(errorPill, visible: errorShouldShow, offsetY: 6, scale: 0.92, animated: canAnimate)
        } else if !errorShouldShow {
            errorPill.isHidden = true
        }
        let progressShouldShow = page.progress != nil && config.screen == .chat && !config.readOnly
        if let progress = page.progress, progressShouldShow {
            progressButton.show(count: progress.count, icon: !progress.wide, expanded: progress.expanded, animated: canAnimate && progressWasShown)
            progressButton.accessibilityLabel = progress.count.contains("/")
                ? String(localized: "Progress \(progress.count)")
                : (progress.count.isEmpty ? String(localized: "Recent steps") : progress.count)
            progressButton.accessibilityValue = progress.expanded ? "expanded" : "collapsed"
        }
        if progressShouldShow != showsProgress {
            showsProgress = progressShouldShow
            Motion.setVisible(progressButton, visible: progressShouldShow, offsetY: 0, scale: 0.86, animated: canAnimate)
        } else if !progressShouldShow {
            progressButton.isHidden = true
        }
        let downShouldShow = page.below != nil && config.screen == .chat
        if let below = page.below, downShouldShow {
            let badge = page.unreadBadge
            downButton.show(badge == nil ? below : "")
            unreadCount.isHidden = badge == nil
            if let badge {
                unreadCount.text = badge
                let width = max(16, ceil(unreadCount.intrinsicContentSize.width) + 6)
                unreadCount.frame = CGRect(x: ComposerDownButton.side + 4 - width, y: -4, width: width, height: 16)
                downButton.accessibilityValue = "\(page.belowUnreadCount) unread messages"
            }
        }
        if downShouldShow != showsDownButton {
            showsDownButton = downShouldShow
            Motion.setVisible(downButton, visible: downShouldShow, offsetY: 10, scale: 0.72, animated: canAnimate)
        } else if !downShouldShow {
            downButton.isHidden = true
        }
        syncActionButton(animated: canAnimate)
        if progressWasShown != showsProgress {
            if canAnimate {
                Motion.springAnimate(duration: 0.24, damping: 0.86) { self.layoutToolbar() }
            } else {
                layoutToolbar()
            }
        }
        if errorChanged { relayout(animated: canAnimate) }
    }

    private enum ActionKind: Equatable { case send, stop, stopping, continueTurn, voice }

    private var actionKind: ActionKind {
        if canSendNow { return .send }
        if config.screen == .chat, config.working { return page.stopping ? .stopping : .stop }
        if config.screen == .chat, !config.readOnly, page.canContinue { return .continueTurn }
        return .voice
    }

    private var displayedAction: ActionKind?

    private func syncActionButton(animated: Bool = true) {
        let kind = actionKind
        guard displayedAction != kind else { return }
        let canAnimate = animated && displayedAction != nil && canMove
        displayedAction = kind
        let nextContinue = kind == .continueTurn
        let nextAction = !nextContinue
        let swapped = nextContinue != showsContinue || nextAction != showsAction
        showsContinue = nextContinue
        showsAction = nextAction
        Motion.setVisible(continueButton, visible: nextContinue, offsetY: 0, scale: 0.86, animated: canAnimate)
        Motion.setVisible(actionButton, visible: nextAction, offsetY: 0, scale: 0.86, animated: canAnimate)
        switch kind {
        case .send: actionButton.show(.send, label: "Send".localized, animated: canAnimate)
        case .stop: actionButton.show(.stop, label: "Stop".localized, animated: canAnimate)
        case .stopping: actionButton.show(.spinner(onAccent: false), label: "Stopping".localized, animated: canAnimate)
        case .voice: actionButton.show(.voice, label: "Voice input".localized, animated: canAnimate)
        case .continueTurn: break
        }
        actionButton.isEnabled = kind == .send || kind == .stop || kind == .voice
        toolbar.setNeedsLayout()
        if swapped, canAnimate {
            Motion.springAnimate(duration: 0.24, damping: 0.86) { self.layoutToolbar() }
        } else {
            layoutToolbar()
        }
    }

    @objc private func actionTapped() {
        switch actionKind {
        case .send: submit("steer")
        case .stop:
            Haptics.interrupt()
            onEvent?(.stop)
        case .voice: startVoice(hold: false, at: nil)
        default: break
        }
    }

    @objc private func continueTapped() {
        guard config.screen == .chat, !config.readOnly, !config.working else { return }
        page.canContinue = false
        syncActionButton()
        onEvent?(.continueTurn)
    }

    @objc private func progressTapped() {
        closeComplete()
        onEvent?(.toggleProgress)
    }

    @objc private func downTapped() {
        onEvent?(.scrollToBottom)
    }

    @objc private func chipTapped() {
        onEvent?(.modelPicker(panel.frame))
    }

    private func plusMenuItems() -> [UIMenuElement] {
        var items: [UIMenuElement] = [
            UIAction(title: "Photos".localized, image: UIImage(systemName: "photo")) { [weak self] _ in self?.onEvent?(.pickPhotos) },
            UIAction(title: "Files".localized, image: UIImage(systemName: "paperclip")) { [weak self] _ in self?.onEvent?(.pickFiles) },
        ]
        let inputs = VoiceInputDeviceManager.shared
        inputs.refresh()
        if inputs.devices.count > 1 {
            let selected = inputs.effectiveSelectedUID
            let sources = [("", VoiceInputDeviceManager.defaultOptionTitle)] + inputs.devices.map { ($0.uid, $0.name) }
            let choices = sources.map { uid, title in
                UIAction(title: title, state: selected == uid ? .on : .off) { _ in inputs.select(uid: uid) }
            }
            items.append(UIMenu(title: "Microphone".localized, image: UIImage(systemName: "mic"), children: choices))
        }
        let quote = quoteSectionHeight
        let visibleText = fieldHeightCache - quote
        let canExpand = !textView.text.isEmpty && min(textView.contentSize.height, textHeightLimit(expanded: true, quote: quote)) > visibleText + 1
        if expandedDraft || canExpand {
            items.append(UIAction(title: expandedDraft ? "Collapse Composer".localized : "Expand Composer".localized,
                                  image: UIImage(systemName: expandedDraft ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")) { [weak self] _ in
                guard let self else { return }
                self.expandedDraft.toggle()
                self.syncFieldHeight(animated: true, forceReflow: true)
            })
        }
        if actionKind != .voice {
            items.append(UIAction(title: "Voice input".localized, image: UIImage(systemName: "waveform")) { [weak self] _ in
                self?.startVoice(hold: false, at: nil)
            })
        }
        if config.hasModels, let chip = config.chip {
            let subtitle = chip.effort.isEmpty ? chip.title : chip.title + " " + chip.effort
            let model = UIAction(title: "Model".localized, subtitle: subtitle, image: UIImage(systemName: chip.symbol)) { [weak self] _ in
                guard let self else { return }
                self.onEvent?(.modelPicker(self.panel.frame))
            }
            items.append(UIMenu(options: .displayInline, children: [model]))
        }
        return items
    }

    func showError(_ message: String?, clearAfter seconds: Double = 0) {
        errorClear?.cancel()
        if let message, !message.isEmpty, message != errorText {
            Haptics.error()
        }
        errorText = message
        renderChrome()
        guard let message, seconds > 0 else { return }
        errorClear = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard let self, !Task.isCancelled, self.errorText == message else { return }
            self.errorText = nil
            self.renderChrome()
        }
    }

    // MARK: Attachments

    @discardableResult
    func appendAttachments(_ list: [PendingFile], replacing previous: [String]? = nil) -> Int {
        guard draftScope == API.serverScope else { return 0 }
        if let previous {
            guard previous == attachments.map(\.id),
                  list.count + annotations.filter({ $0.attachmentID != nil }).count <= ImagePrep.maxAttachments
            else { return 0 }
            draftRevision += 1
            attachments = []
        } else if list.isEmpty {
            return 0
        }
        motionHeld = false
        showError(nil)
        var added = 0
        for entry in list {
            if attachments.contains(where: {
                $0.attachment.name == entry.attachment.name && $0.attachment.data == entry.attachment.data
            }) {
                feedback?.show("Already attached")
                continue
            }
            let totalAtts = attachments.count + annotations.filter { $0.attachmentID != nil }.count
            if totalAtts >= ImagePrep.maxAttachments {
                showError("Up to \(ImagePrep.maxAttachments) attachments per message")
                break
            }
            ChatMediaCache.shared.saveDraft(entry.attachment, key: entry.id)
            let thumb = entry.attachment.isImage ? UIImage(data: entry.attachment.data)?.preparingThumbnail(of: CGSize(width: 168, height: 168)) : nil
            attachments.append((entry.id, entry.attachment, thumb))
            added += 1
        }
        if previous == nil { rememberFiles(attachments.map { ($0.id, $0.attachment) }) }
        historyIndex = -1
        renderAttachments()
        syncActionButton()
        return added
    }

    /// Images and files from paste or a drop, normalized like the pickers' and staged as draft media.
    @discardableResult
    func addFiles(_ items: [Attachment]) -> Int {
        appendAttachments(items.map { ($0.id.uuidString, $0) })
    }

    private func renderAttachments(animated: Bool = true) {
        let wasEmpty = !attachmentStripVisible
        let isEmpty = attachments.isEmpty
        attachmentStripVisible = !isEmpty
        let allowAnimate = animated && canMove && !PlatformApp.reduceMotion
        let heightChanged = wasEmpty != isEmpty
        let animateHeight = allowAnimate && heightChanged
        attachmentStripSeq &+= 1
        let seq = attachmentStripSeq

        if isEmpty {
            let departing = Array(attachmentTileViews.values)
            attachmentTileViews.removeAll()
            if animateHeight {
                // The last tiles shrink and fade while the panel closes over them, then go.
                attachmentStrip.isUserInteractionEnabled = false
                departing.forEach { $0.isUserInteractionEnabled = false }
                UIView.animate(withDuration: Motion.leaveTime, delay: 0, options: [.curveEaseIn, .beginFromCurrentState]) {
                    self.attachmentStrip.alpha = 0
                    for tile in departing {
                        tile.transform = CGAffineTransform(scaleX: 0.72, y: 0.72)
                        tile.alpha = 0
                    }
                } completion: { [weak self] _ in
                    guard let self, self.attachmentStripSeq == seq else { return }
                    self.attachmentStrip.subviews.forEach { $0.removeFromSuperview() }
                    self.attachmentStrip.isHidden = true
                    self.attachmentStrip.alpha = 1
                }
                relayout(animated: true)
                return
            }
            attachmentStrip.layer.removeAllAnimations()
            attachmentStrip.subviews.forEach { $0.removeFromSuperview() }
            attachmentStrip.isHidden = true
            attachmentStrip.alpha = 1
            relayout(animated: false)
            return
        }

        attachmentStrip.isUserInteractionEnabled = true
        let currentIDs = Set(attachments.map(\.id))
        let removedIDs = attachmentTileViews.keys.filter { !currentIDs.contains($0) }
        for id in removedIDs {
            guard let departing = attachmentTileViews.removeValue(forKey: id) else { continue }
            departing.isUserInteractionEnabled = false
            if allowAnimate {
                UIView.animate(withDuration: Motion.leaveTime, delay: 0, options: [.curveEaseIn, .beginFromCurrentState]) {
                    departing.transform = CGAffineTransform(scaleX: 0.7, y: 0.7)
                    departing.alpha = 0
                } completion: { _ in
                    departing.removeFromSuperview()
                }
            } else {
                departing.removeFromSuperview()
            }
        }

        if wasEmpty {
            // Re-entering (including within 150 ms of removing the last item): drop any departing
            // ghosts and resume smoothly from the strip's current presentation alpha.
            let startAlpha: CGFloat = attachmentStrip.isHidden
                ? 0
                : CGFloat(attachmentStrip.layer.presentation()?.opacity ?? Float(attachmentStrip.alpha))
            attachmentStrip.layer.removeAllAnimations()
            for sub in attachmentStrip.subviews where !attachmentTileViews.values.contains(sub) {
                sub.removeFromSuperview()
            }
            attachmentStrip.isHidden = false
            if panel.bounds.width > 0 {
                // In place before the panel opens, so the tiles never fly in from an old frame.
                let m = ComposerMetrics.self
                UIView.performWithoutAnimation {
                    attachmentStrip.frame = CGRect(x: m.pad, y: m.pad, width: panel.bounds.width - 2 * m.pad, height: 56 + 12)
                }
            }
            if allowAnimate {
                attachmentStrip.alpha = startAlpha
                Motion.springAnimate(duration: 0.24, damping: 0.86) {
                    self.attachmentStrip.alpha = 1
                }
            } else {
                attachmentStrip.alpha = 1
            }
        } else if !allowAnimate {
            for sub in attachmentStrip.subviews where !attachmentTileViews.values.contains(sub) {
                sub.removeFromSuperview()
            }
            attachmentStrip.isHidden = false
            attachmentStrip.alpha = 1
        }

        var x: CGFloat = 8
        for (index, att) in attachments.enumerated() {
            let tileWidth: CGFloat
            if att.thumb != nil {
                tileWidth = 56
            } else {
                let probe = UILabel()
                probe.text = att.attachment.name
                probe.font = .systemFont(ofSize: ComposerMetrics.subFont)
                let w = min(120, probe.sizeThatFits(CGSize(width: 120, height: 40)).width)
                tileWidth = 32 + w + 30
            }
            let targetFrame = CGRect(x: x, y: 0, width: tileWidth + 4, height: 68)
            if let existing = attachmentTileViews[att.id] {
                if existing.frame != targetFrame {
                    if allowAnimate {
                        UIView.animate(
                            springDuration: Motion.surfaceResponse,
                            bounce: Motion.surfaceBounce,
                            options: [.beginFromCurrentState, .allowUserInteraction]
                        ) {
                            existing.frame = targetFrame
                        }
                    } else {
                        existing.frame = targetFrame
                    }
                }
                if let btn = existing.subviews.first as? AttachmentTileButton {
                    btn.tag = index
                }
            } else {
                let container = makeAttachmentTileContainer(att: att, index: index, tileWidth: tileWidth)
                container.frame = targetFrame
                attachmentTileViews[att.id] = container
                attachmentStrip.addSubview(container)
                if allowAnimate {
                    container.transform = CGAffineTransform(scaleX: 0.64, y: 0.64)
                    container.alpha = 0
                    UIView.animate(
                        springDuration: Motion.surfaceResponse,
                        bounce: Motion.tileBounce,
                        options: [.beginFromCurrentState, .allowUserInteraction]
                    ) {
                        container.transform = .identity
                        container.alpha = 1
                    }
                }
            }
            x += tileWidth + 8
        }
        attachmentStrip.contentSize = CGSize(width: x, height: 56 + 12)
        relayout(animated: animateHeight)
    }

    private func makeAttachmentTileContainer(
        att: (id: String, attachment: Attachment, thumb: UIImage?),
        index: Int,
        tileWidth: CGFloat
    ) -> UIView {
        let container = UIView(frame: CGRect(x: 0, y: 0, width: tileWidth + 4, height: 68))
        let tile: AttachmentTileButton
        if let thumb = att.thumb {
            let button = AttachmentTileButton(attachmentID: att.id)
            button.setImage(thumb, for: .normal)
            button.imageView?.contentMode = .scaleAspectFill
            button.frame = CGRect(x: 0, y: 4, width: tileWidth, height: 56)
            button.layer.cornerRadius = Corner.block
            button.layer.cornerCurve = .continuous
            button.clipsToBounds = true
            button.backgroundColor = .secondarySystemBackground
            button.accessibilityLabel = att.attachment.name
            button.tag = index
            button.addTarget(self, action: #selector(previewAttachment(_:)), for: .touchUpInside)
            tile = button
        } else {
            let chip = AttachmentTileButton(attachmentID: att.id)
            chip.frame = CGRect(x: 0, y: 12, width: tileWidth, height: 40)
            chip.backgroundColor = .secondarySystemBackground
            chip.layer.cornerRadius = Corner.block
            chip.layer.cornerCurve = .continuous
            chip.clipsToBounds = true
            chip.accessibilityLabel = att.attachment.name
            chip.tag = index
            chip.addTarget(self, action: #selector(previewFileAttachment(_:)), for: .touchUpInside)
            let icon = UIImageView(image: UIImage(systemName: "paperclip"))
            icon.tintColor = .secondaryLabel
            icon.frame = CGRect(x: 10, y: 12, width: 16, height: 16)
            icon.contentMode = .scaleAspectFit
            icon.isUserInteractionEnabled = false
            let label = UILabel()
            label.text = att.attachment.name
            label.font = .systemFont(ofSize: ComposerMetrics.subFont)
            label.lineBreakMode = .byTruncatingMiddle
            label.isUserInteractionEnabled = false
            label.frame = CGRect(x: 32, y: 0, width: max(0, tileWidth - 62), height: 40)
            chip.addSubview(icon)
            chip.addSubview(label)
            tile = chip
        }
        tile.isPointerInteractionEnabled = true
        tile.addInteraction(UIContextMenuInteraction(delegate: self))
        let drag = UIDragInteraction(delegate: self)
        drag.isEnabled = true
        tile.addInteraction(drag)
        container.addSubview(tile)

        let attID = att.id
        let remove = UIButton(type: .system, primaryAction: UIAction { [weak self] _ in
            self?.removeAttachmentByID(attID)
        })
        remove.setImage(UIImage(systemName: "xmark.circle.fill"), for: .normal)
        remove.tintColor = .secondaryLabel
        remove.accessibilityLabel = String(localized: "Remove \(att.attachment.name)")
        remove.frame = CGRect(x: tile.frame.maxX - 22, y: tile.frame.minY - 4, width: 26, height: 26)
        remove.addInteraction(UIPointerInteraction(delegate: CirclePointerDelegate.shared))
        container.addSubview(remove)
        return container
    }

    private func removeAttachmentByID(_ id: String) {
        guard let idx = attachments.firstIndex(where: { $0.id == id }) else { return }
        let removed = attachments.remove(at: idx)
        rememberFiles(attachments.map { ($0.id, $0.attachment) })
        offerUndo("Attachment removed", name: "Remove Attachment") { composer in composer.addFiles([removed.attachment]) }
        renderAttachments()
        syncActionButton()
    }

    @objc private func previewAttachment(_ sender: UIButton) {
        if let tile = sender as? AttachmentTileButton {
            previewImageAttachment(id: tile.attachmentID)
        } else if attachments.indices.contains(sender.tag) {
            previewImageAttachment(id: attachments[sender.tag].id)
        }
    }

    @objc private func previewFileAttachment(_ sender: UIButton) {
        if let tile = sender as? AttachmentTileButton {
            previewQuickLookAttachment(id: tile.attachmentID)
        } else if attachments.indices.contains(sender.tag) {
            previewQuickLookAttachment(id: attachments[sender.tag].id)
        }
    }

    private func previewImageAttachment(id: String) {
        let images = attachments.filter { $0.thumb != nil }
        guard let imageIndex = images.firstIndex(where: { $0.id == id }) else { return }
        let sourceRect: CGRect? = attachmentTileViews[id].flatMap { container in
            let tile = container.subviews.first ?? container
            guard tile.bounds.width > 4, tile.bounds.height > 4 else { return nil }
            return convert(tile.bounds, from: tile)
        }
        onEvent?(.previewImages(urls: images.map { "swarm://draft/\($0.id)" }, index: imageIndex, sourceRect: sourceRect))
    }

    private func topPresenterViewController() -> UIViewController? {
        guard var top = window?.rootViewController else { return nil }
        while let next = top.presentedViewController { top = next }
        return top
    }

    private func writeTempAttachment(_ attachment: Attachment) -> URL? {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("composer-quicklook", isDirectory: true)
        FileDragProvider.pruneStaleExports(in: root)
        let dir = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let safe = PreviewFilename.sanitize(attachment.name)
            let url = dir.appendingPathComponent(safe)
            try attachment.data.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }

    private func previewQuickLookAttachment(id: String) {
        guard let entry = attachments.first(where: { $0.id == id }),
              let presenter = topPresenterViewController(),
              let url = writeTempAttachment(entry.attachment) else { return }
        let token = UUID()
        let session = AttachmentQuickLookSession(url: url, token: token) { [weak self] in
            if self?.quickLookSession?.token == token {
                self?.quickLookSession = nil
            }
        }
        quickLookSession = session
        let ql = QLPreviewController()
        ql.dataSource = session
        ql.delegate = session.dismissDelegate
        presenter.present(ql, animated: true)
    }

    private func shareDraftAttachment(id: String, sourceView: UIView?) {
        guard let entry = attachments.first(where: { $0.id == id }),
              let presenter = topPresenterViewController(),
              let url = writeTempAttachment(entry.attachment) else { return }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
        }
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = sourceView ?? self
            pop.sourceRect = sourceView?.bounds ?? CGRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
        }
        presenter.present(sheet, animated: true)
    }

    /// Paste: images become attachments, everything else is text.
    func pasteImages() -> Bool {
        let board = UIPasteboard.general
        guard board.hasImages, !config.readOnly else { return false }
        let images = board.images ?? []
        guard !images.isEmpty else { return false }
        prepareAttachments {
            var out: [Attachment] = []
            for image in images.prefix(ImagePrep.maxAttachments) {
                guard let data = image.pngData() else { continue }
                let name = ImageCounter.nextName(prefix: "image", ext: "png")
                if let att = await ImagePrep.normalizeAsync(data: data, name: name, mime: "image/png") { out.append(att) }
            }
            return out
        }
        return true
    }

    // MARK: History (↑ / ↓ in an empty composer)

    /// True when the key was used.
    func historyKey(up: Bool) -> Bool {
        guard attachments.isEmpty, complete == nil, annotations.isEmpty || historyIndex >= 0 else { return false }
        let history = page.history
        if up, text.isEmpty || historyIndex >= 0, !history.isEmpty {
            historyIndex = historyIndex < 0 ? 0 : min(history.count - 1, historyIndex + 1)
            recall(history[historyIndex])
            return true
        }
        if !up, historyIndex >= 0 {
            historyIndex -= 1
            recall(historyIndex < 0 ? "" : history[min(historyIndex, history.count - 1)])
            return true
        }
        return false
    }

    private func recall(_ value: String) {
        let index = historyIndex
        if config.screen == .chat {
            let split = AnnotationCodec.split(value)
            annotations = restoredAnnotations(split.annotations)
            annotationThumbs = [:]
            rehydrateAnnotationThumbs()
            syncDraftAnnotationsCache()
            setText(split.body)
            renderAnnotations(animated: true)
        } else {
            setText(value)
        }
        historyIndex = index
        focus(quiet: true)
        scheduleDraftSync()
    }

    // MARK: / and @ menus

    private func findToken() -> Completion? {
        guard textView.selectedRange.length == 0,
              let t = ComposerTrigger.token(in: text as NSString, caret: textView.selectedRange.location) else { return nil }
        return Completion(kind: t.kind == .slash ? .slash : .mention, range: t.range, query: t.query)
    }

    /// Typing `@` or `/` opens a menu; moving the caret, pasting or typing into an old token only keeps
    /// one open, so a path, a link or an address in the draft does not pop one up.
    private func updateComplete(typed: Bool = true) {
        let candidate = findToken()
        guard textView.isFirstResponder, !config.readOnly, config.screen != .none, voice.phase == .idle,
              let token = candidate else {
            if candidate == nil { completeDismissed = nil }
            closeComplete()
            return
        }
        if completeDismissed == token.key { closeComplete(); return }
        // A new menu only when the trigger itself was just typed.
        if complete?.key != token.key,
           !(typed && lastInsert.map({ ComposerTrigger.typed($0.text, at: $0.location, composing: $0.composing, token: token.range) }) == true) {
            closeComplete()
            return
        }
        completeDismissed = nil
        if let prev = complete, prev.key == token.key, prev.query == token.query { return }
        let replacing = showsCompletion
        complete = token
        if replacing {
            completion.set(items: [], active: 0)
            layoutCompletion(animated: false)
        }
        completeSeq += 1
        let seq = completeSeq
        let session = config.screen == .chat ? config.sessionId : nil
        Task { @MainActor [weak self] in
            guard let self, seq == self.completeSeq else { return }
            let items: [CompletionMenu.Item]
            switch token.kind {
            case .slash: items = await self.commands(session: session, query: token.query)
            case .mention: items = await self.agents(session: session, query: token.query)
            }
            guard seq == self.completeSeq, var state = self.complete else { return }
            state.loading = false
            state.items = items
            state.index = min(state.index, max(0, items.count - 1))
            self.complete = state
            self.completion.set(items: items, active: state.index)
            self.layoutCompletion(animated: !replacing)
        }
    }

    private func agents(session: String?, query: String) async -> [CompletionMenu.Item] {
        guard let agentRows else { return [] }
        return await agentRows(session, query).map { r in
            CompletionMenu.Item(kind: .agent(name: r.name, session: r.session, look: r.look),
                                title: r.label.isEmpty ? r.name : r.label, detail: r.detail)
        }
    }

    private func commands(session: String?, query: String) async -> [CompletionMenu.Item] {
        let key = session.map { "session=" + ($0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? $0) } ?? ""
        var list: [[String: Any]]
        if let cache = commandCache, cache.key == key, Date().timeIntervalSince(cache.at) < 60 {
            list = cache.list
        } else {
            list = commandCache?.list ?? []
            if let api = apiProvider?(), let data = try? await api.data("/v1/complete/commands" + (key.isEmpty ? "" : "?" + key)),
               let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                list = json["commands"] as? [[String: Any]] ?? []
                commandCache = (key, Date(), list)
            }
        }
        return ComposerTextHelpers.scoreCommands(list, query: query).map {
            CompletionMenu.Item(kind: .command($0.name), title: "/" + $0.name, detail: $0.detail)
        }
    }

    private func closeComplete(animated: Bool = true) {
        completeSeq += 1
        guard complete != nil || showsCompletion else { return }
        complete = nil
        layoutCompletion(animated: animated)
    }

    /// Keys while a menu is open; true when used.
    func completeKey(_ key: CompletionKey) -> Bool {
        guard let current = complete else { return false }
        if key == .escape {
            completeDismissed = current.key
            closeComplete()
            return true
        }
        guard hasCompletion else { return false }
        switch key {
        case .down: complete?.index = (current.index + 1) % current.items.count
        case .up: complete?.index = (current.index - 1 + current.items.count) % current.items.count
        case .pick: pickComplete(current.index); return true
        case .escape: break
        }
        completion.setActive(complete?.index ?? 0)
        return true
    }

    enum CompletionKey { case up, down, pick, escape }

    func handleReturn() {
        switch ReturnIntent.completionAction(loading: complete?.loading == true,
                                             hasMatches: complete?.items.isEmpty == false, visible: showsCompletion) {
        case .send: submit("steer")
        case .pick: _ = completeKey(.pick)
        case .wait: break
        }
    }

    var hasCompletion: Bool { showsCompletion && complete?.items.isEmpty == false }

    private func pickComplete(_ index: Int) {
        guard let current = complete, hasCompletion, current.items.indices.contains(index) else { return }
        let item = current.items[index]
        let insert: String
        switch item.kind {
        case .command(let name):
            insert = "/\(name) "
        case .agent(let name, let session, _):
            let tag = "@" + item.title
            mentions = mentions.filter { $0.tag != tag } + [(tag, name)]
            onEvent?(.mentioned(name: name, session: session))
            insert = tag + " "
        }
        let ns = text as NSString
        guard NSMaxRange(current.range) <= ns.length else { closeComplete(); return }
        textView.textStorage.replaceCharacters(in: current.range, with: NSAttributedString(string: insert, attributes: textView.typingAttributes))
        textView.selectedRange = NSRange(location: current.range.location + (insert as NSString).length, length: 0)
        completeDismissed = nil
        closeComplete()
        textChanged(userEdit: true)
    }

    // MARK: Escape / Enter from the keyboard

    /// Escape: closes a menu, cancels a recording, or stops the turn. True when used.
    func handleEscape() -> Bool {
        if complete != nil { return completeKey(.escape) }
        if handleVoiceEscape() { return true }
        if config.screen == .chat, !config.readOnly, config.working {
            onEvent?(.stop)
            return true
        }
        return false
    }

    var canHandleUnfocusedEnter: Bool {
        !isHidden
            && window != nil
            && config.screen == .chat
            && !config.readOnly
            && voice.phase == .idle
            && complete == nil
            && HardwareKeyboard.isConnected
            && canSendNow
    }

    /// Enter while no field has the cursor sends the draft waiting in the composer.
    func handleUnfocusedEnter() -> Bool {
        guard canHandleUnfocusedEnter else { return false }
        focus(quiet: true)
        submit("steer")
        return true
    }

    // MARK: Voice

    func toggleVoice() {
        if voice.phase == .idle { startVoice(hold: false, at: nil) } else { _ = handleVoiceEnter() }
    }

    func startVoiceInput() {
        startVoice(hold: false, at: nil)
    }

    @discardableResult
    func stopVoiceToEdit() -> Bool {
        handleVoiceEnter()
    }

    /// Enter (and ⌘D) end recording from the keyboard: the text stays and the caret returns.
    func handleVoiceEnter() -> Bool {
        guard voice.phase == .recording else { return false }
        voice.editAfter = true
        voice.editByTouch = false
        return finishVoice("stop")
    }

    func handleVoiceEscape() -> Bool {
        guard voice.phase != .idle else { return false }
        let caret = (voice.preBefore as NSString).length
        exitVoice(restore: true)
        onEvent?(.voiceCancel)
        if HardwareKeyboard.isConnected { focus(caret: caret, quiet: true) }
        return true
    }

    var canStartVoice: Bool {
        config.screen == .chat && !config.readOnly && voice.phase == .idle && !isHidden
    }

    private func startVoice(hold: Bool, at point: CGPoint?) {
        guard canStartVoice else { return }
        if !hold { Haptics.voiceStart() }
        motionHeld = false
        voice.softwareKeyboardAtStart = textView.isFirstResponder && !HardwareKeyboard.isConnected
        closeComplete()
        showError(nil)
        let draft = text
        let range = textView.isFirstResponder ? textView.selectedRange : NSRange(location: (draft as NSString).length, length: 0)
        let ns = draft as NSString
        let start = min(ns.length, range.location)
        let end = min(ns.length, NSMaxRange(range))
        voice.preDraft = draft
        voice.preBefore = ns.substring(to: start)
        voice.preAfter = ns.substring(from: end)
        voice.text = "Preparing microphone…".localized
        voice.utterances = []
        voice.hold = hold
        voice.phase = .recording
        voice.finishMode = "send"
        voice.editAfter = false
        voice.editByTouch = false
        voice.pointer = point
        voice.zone = point.map { resolveZone($0, previous: nil) } ?? .send
        blur()
        if HardwareKeyboard.isConnected { becomeFirstResponder() }
        wave.reset()
        textViewFade.finishImmediately()
        voicePreviewFade.reset(settledText: draft)
        renderVoice()
#if DEBUG
        if Self.voiceShotOnly { return }
#endif
        onEvent?(.voiceStart)
    }

    @discardableResult
    private func finishVoice(_ action: String) -> Bool {
        guard voice.phase == .recording else { return false }
        if action == "cancel" {
            if !voice.hold { Haptics.voiceCancel() }
            exitVoice(restore: true)
            onEvent?(.voiceCancel)
            return true
        }
        if action == "stop" { Haptics.voiceStop() }
        voice.phase = .finalizing
        voice.finishMode = action
        renderVoice()
        onEvent?(.voiceEnd(mode: action))
        return true
    }

    private func exitVoice(restore: Bool, animateVoiceTransition: Bool = true) {
        exitVoice(finalText: restore ? voice.preDraft : nil, scrollToCaret: nil, animateVoiceTransition: animateVoiceTransition)
    }

    private func applyFinalVoiceTextToEditor(_ finalText: String, scrollToCaret: Int?) {
        settingTextProgrammatically = true
        textView.text = finalText
        textView.typingAttributes = bodyAttributes
        restyleText()
        if let caret = scrollToCaret {
            let clamped = max(0, min(caret, (finalText as NSString).length))
            textView.selectedRange = NSRange(location: clamped, length: 0)
        }
        settingTextProgrammatically = false
        syncActionButton()
    }

    private func exitVoice(finalText: String?, scrollToCaret: Int? = nil, animateVoiceTransition: Bool = true) {
        queuedDictationRevision = nil
        voice.phase = .idle
        voice.hold = false
        voice.zone = .send
        voice.finishMode = "send"
        voice.text = ""
        voice.utterances = []
        voice.pointer = nil
        releaseHoldLocks()
        if isFirstResponder { resignFirstResponder() }
        if let finalText {
            if animateVoiceTransition && canMove {
                textViewFade.handoff(from: voicePreviewFade, to: finalText, animated: true) {
                    self.applyFinalVoiceTextToEditor(finalText, scrollToCaret: scrollToCaret)
                }
            } else {
                voicePreviewFade.reset(settledText: "")
                textViewFade.reset(settledText: finalText)
                applyFinalVoiceTextToEditor(finalText, scrollToCaret: scrollToCaret)
            }
        } else {
            voicePreviewFade.reset(settledText: "")
        }
        renderVoice()
    }

    @objc private func voiceCancelTapped() { finishVoice("cancel") }
    @objc private func voiceSendTapped() { finishVoice("send") }
    @objc private func voiceStopTapped() {
        voice.editAfter = HardwareKeyboard.isConnected && !voice.softwareKeyboardAtStart
        voice.editByTouch = false
        finishVoice("stop")
    }
    /// A tap on the transcript preview stops recording to edit.
    @objc private func voicePreviewTapped() {
        guard voice.phase == .recording, !voice.hold else { return }
        voice.editAfter = true
        voice.editByTouch = true
        finishVoice("stop")
    }

    private func renderVoice() {
        let active = voice.phase != .idle
        let finalizing = voice.phase == .finalizing
        let toggled = active != voiceActiveRendered
        let canAnimate = toggled && canMove
        voiceActiveRendered = active
        voiceCancel.isHidden = voice.hold
        [voiceCancel, voiceStop, voiceSend].forEach { $0.isEnabled = !finalizing && !voice.hold }
        voiceStop.spinning = finalizing && voice.finishMode == "stop"
        voiceSend.spinning = finalizing && voice.finishMode == "send"
        syncPlaceholderVisibility()
        renderVoicePreview()
        renderHold()
        // Position the voice bar, its buttons and the 24 waveform bars synchronously without animation
        // before crossfading, so nothing jumps or flies into place on voice start/stop.
        UIView.performWithoutAnimation {
            if toolbar.bounds.size != .zero {
                if voiceBar.bounds.size != toolbar.bounds.size { voiceBar.bounds = CGRect(origin: .zero, size: toolbar.bounds.size) }
                if voiceBar.center != toolbar.center { voiceBar.center = toolbar.center }
            }
            layoutVoiceBar()
            wave.layoutIfNeeded()
            [voiceCancel, voiceStop, voiceSend].forEach { $0.layoutIfNeeded() }
        }
        if toggled || !canMove {
            // Keep textView and voicePreview at solid opacity across the mode handoff so settled
            // draft/dictated text never dips; per-range fades and Listening… handle the soft entry/exit.
            Motion.setVisible(textView, visible: !active, offsetY: 0, scale: 1, animated: false)
            Motion.setVisible(voicePreview, visible: active, offsetY: 0, scale: 1, animated: false)
            Motion.setVisible(toolbar, visible: !active, offsetY: 0, scale: 1, animated: canAnimate)
            Motion.setVisible(voiceBar, visible: active, offsetY: 0, scale: 1, animated: canAnimate)
        }
        syncFieldHeight(animated: canAnimate, forceReflow: toggled)
        relayout(animated: canAnimate)
    }

    private func renderVoicePreview() {
        guard voice.phase != .idle else {
            voicePreview.attributedText = nil
            voicePreviewFade.reset(settledText: "")
            syncVoiceListeningPlaceholder(animated: canMove)
            return
        }
        // Words still being recognized draw like the rest: dictating never changes how the draft looks
        //. The web composer had grayed them.
        let base = bodyAttributes
        let out = NSMutableAttributedString()
        let (confirmed, pending) = splitVoicePreview()
        let hasVoice = !voice.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        var revealOffset: Int?
        if !hasVoice {
            out.append(NSAttributedString(string: voice.preDraft, attributes: base))
        } else if voice.phase == .finalizing {
            let inserted = Self.insertVoiceText(voice.preBefore, voice.preAfter, voice.text)
            out.append(NSAttributedString(string: inserted.text, attributes: base))
            revealOffset = inserted.caret
        } else {
            if !confirmed.isEmpty {
                let trailing = confirmed.hasSuffix(" ") && !pending.isEmpty ? " " : ""
                out.append(NSAttributedString(string: Self.insertVoiceText(voice.preBefore, "", confirmed).text + trailing, attributes: base))
            } else {
                out.append(NSAttributedString(string: voice.preBefore, attributes: base))
            }
            if !pending.isEmpty {
                let lead = confirmed.isEmpty && ComposerTextHelpers.needsVoiceSpace(voice.preBefore, pending) ? " " : ""
                out.append(NSAttributedString(string: lead + pending, attributes: base))
            }
            revealOffset = out.length
            if !voice.preAfter.isEmpty {
                let tail = pending.isEmpty ? confirmed.trimmingCharacters(in: .whitespaces) : pending
                out.append(NSAttributedString(string: (ComposerTextHelpers.needsVoiceSpace(tail, voice.preAfter) ? " " : "") + voice.preAfter, attributes: base))
            }
        }
        let previousText = voicePreviewFade.currentText
        let nextText = out.string
        let canAnimate = canMove
        voicePreviewFade.transition(from: previousText, to: nextText, animated: canAnimate) {
            self.voicePreview.attributedText = out
        }
        syncVoiceListeningPlaceholder(animated: canMove)
        if !hasVoice {
            if voicePreview.bounds.height > 0 {
                voicePreview.layoutIfNeeded()
                let maxY = max(0, voicePreview.contentSize.height - voicePreview.bounds.height)
                voicePreview.setContentOffset(CGPoint(x: 0, y: min(max(0, textView.contentOffset.y), maxY)), animated: false)
            }
        } else if out.length > 0, voicePreview.bounds.height > 0 {
            let target = max(0, min((revealOffset ?? out.length) - 1, out.length - 1))
            voicePreview.scrollRangeToVisible(NSRange(location: target, length: 1))
        }
    }

    private func splitVoicePreview() -> (String, String) {
        if !voice.utterances.isEmpty {
            let confirmed = voice.utterances.filter(\.definite).map(\.text).joined()
            let pending = voice.utterances.filter { !$0.definite }.map(\.text).joined()
            if !confirmed.isEmpty || !pending.isEmpty { return (confirmed, pending) }
        }
        let raw = voice.text
        if let r = raw.range(of: "^([\\s\\S]*[。！？.!?\\n])\\s*([^\\n]*)$", options: .regularExpression) {
            let whole = String(raw[r])
            if let split = whole.lastIndex(where: { "。！？.!?\n".contains($0) }) {
                let head = String(whole[...split])
                let tail = String(whole[whole.index(after: split)...]).trimmingCharacters(in: .whitespaces)
                return (head + (tail.isEmpty ? "" : " "), tail)
            }
        }
        return ("", raw)
    }

    static func insertVoiceText(_ before: String, _ after: String, _ voiceText: String) -> (text: String, caret: Int) {
        ComposerTextHelpers.insertVoiceText(before, after, voiceText)
    }

    /// Events from `VoiceInputController` and `VoiceDrafts` (`kind`: level, partial, finalizing, final,...).
    func handleVoiceEvent(_ msg: [String: Any]) {
        switch msg["kind"] as? String {
        case "drafts":
            let items = (msg["items"] as? [[String: Any]]) ?? []
            voiceDrafts = items.compactMap { d in
                guard let id = d["id"] as? String else { return nil }
                return (id, (d["seconds"] as? Int) ?? 0, (d["state"] as? String) ?? "")
            }
            renderVoiceDrafts()
        case "level":
            guard voice.phase == .recording else { return }
            wave.push(CGFloat((msg["level"] as? Double) ?? 0))
        case "preparing", "ready", "partial":
            guard voice.phase != .idle else { return }
            voice.text = (msg["text"] as? String) ?? ""
            voice.utterances = ((msg["utterances"] as? [[String: Any]]) ?? []).compactMap { u in
                guard let t = u["text"] as? String else { return nil }
                return (t, (u["definite"] as? Bool) ?? false)
            }
            renderVoicePreview()
            syncFieldHeight(animated: true)
        case "finalizing":
            guard voice.phase != .idle else { return }
            if voice.phase == .recording, msg["mode"] as? String == "stop" {
                feedback?.show("Recording interrupted. Finishing dictation…")
            }
            voice.phase = .finalizing
            if let mode = msg["mode"] as? String, mode == "send" || mode == "stop" { voice.finishMode = mode }
            renderVoice()
        case "final":
            defer {
                if let id = msg["draftId"] as? String { onEvent?(.voiceDelivered(id)) }
            }
            let finalText = ((msg["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if voice.phase == .idle {
                // A recording that outlived its composer, transcribed from the device's copy.
                if !finalText.isEmpty {
                    if let path = msg["audioPath"] as? String { voiceRecordings.append(path) }
                    let prev = text
                    let inserted = Self.insertVoiceText(prev, "", finalText).text
                    let canAnimate = canMove
                    textViewFade.transition(from: prev, to: inserted, animated: canAnimate) {
                        self.settingTextProgrammatically = true
                        self.textView.text = inserted
                        self.textView.typingAttributes = self.bodyAttributes
                        self.restyleText()
                        self.settingTextProgrammatically = false
                        self.textChanged(userEdit: false, animated: canAnimate)
                    }
                    scheduleDraftSync()
                }
                return
            }
            if finalText.isEmpty { feedback?.show("No speech detected") }
            let mode = (msg["mode"] as? String).flatMap { $0 == "send" || $0 == "stop" ? $0 : nil } ?? voice.finishMode
            let pre = voice.preDraft, before = voice.preBefore, after = voice.preAfter
            let editAfter = voice.editAfter
            if !finalText.isEmpty, let path = msg["audioPath"] as? String { voiceRecordings.append(path) }
            let warning = msg["attachmentError"] as? String
            let queue = warning == nil && mode == "stop" && queuedDictationRevision == draftRevision && !isHidden
            if mode == "send" || queue {
                if finalText.isEmpty {
                    exitVoice(restore: true)
                    return
                }
                let combined = Self.insertVoiceText(before, after, finalText).text
                exitVoice(finalText: combined, animateVoiceTransition: false)
                // A blocked submission (e.g. an import still in progress) remains a draft.
                scheduleDraftSync()
                submit(queue ? "queue" : "steer")
                return
            }
            let (combined, caret) = finalText.isEmpty ? (pre, (before as NSString).length) : Self.insertVoiceText(before, after, finalText)
            exitVoice(finalText: combined, scrollToCaret: caret, animateVoiceTransition: true)
            if let warning { showError(warning, clearAfter: 4) }
            if editAfter { focus(caret: caret, quiet: !voice.editByTouch) }
            scheduleDraftSync()
        case "cancelled":
            guard voice.phase != .idle else { return }
            exitVoice(restore: true)
        case "error":
            if voice.phase != .idle { exitVoice(restore: true) }
            showError((msg["message"] as? String) ?? "Voice input failed".localized, clearAfter: 4)
        default:
            break
        }
    }

    private func renderVoiceDrafts() {
        let countChanged = voiceDraftRows.count != voiceDrafts.count
        voiceDraftRows.forEach { $0.removeFromSuperview() }
        voiceDraftRows = voiceDrafts.map { d in
            let row = VoiceDraftRow(seconds: d.seconds, state: d.state)
            row.onAction = { [weak self] op in self?.onEvent?(.voiceDraft(id: d.id, op: op)) }
            addSubview(row)
            return row
        }
        relayout(animated: countChanged)
    }

    // MARK: Hold to talk (three-way magnetic snap)

    private func resolveZone(_ p: CGPoint, previous: VoiceZone?) -> VoiceZone {
        VoiceZone.resolve(p, panel: panel.frame, previous: previous)
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard g === holdRecognizer else { return textView.inputView != nil }
        guard canStartVoice, complete == nil else { return false }
        let p = touch.location(in: panel.contentView)
        if !attachmentStrip.isHidden, attachmentStrip.frame.contains(p) { return false }
        if !annotationShelf.isHidden, annotationShelf.frame.contains(touch.location(in: field)) { return false }
        let inField = field.frame.contains(p)
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        // Focused text keeps its caret, selection and paste; a mouse never takes a non-empty field.
        if inField, hasText, textView.isFirstResponder || touch.type == .indirectPointer { return false }
        if textView.selectedRange.length > 0, textView.isFirstResponder { return false }
        if MotionProbe.enabled { MotionProbe.log("hold down") }
        return true
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        // The field's own taps and presses wait for the hold to fail (a lift before 280 ms).
        g === holdRecognizer && other !== textView.panGestureRecognizer
            && other.view.map { $0.isDescendant(of: textView) } == true
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        g !== holdRecognizer && other !== holdRecognizer
    }

    override func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
        g === holdRecognizer ? canStartVoice : super.gestureRecognizerShouldBegin(g)
    }

    private func handleHold(_ state: UIGestureRecognizer.State, at p: CGPoint) {
        switch state {
        case .began:
            guard canStartVoice else { return }
            Haptics.voiceStart()
            lockedScroll?.isScrollEnabled = false
            DrawerPanGesture.voiceHoldActive = true
            startVoice(hold: true, at: p)
            if MotionProbe.enabled, voice.hold, !voiceBar.isHidden { MotionProbe.log("hold recording") }
        case .changed:
            guard voice.phase == .recording, voice.hold else { return }
            voice.pointer = p
            let next = resolveZone(p, previous: voice.zone)
            if next != voice.zone {
                voice.zone = next
                if next == .cancel { Haptics.voiceCancel() } else { Haptics.voiceSnap() }
            }
            renderHold()
        case .ended:
            releaseHoldLocks()
            guard voice.phase == .recording, voice.hold else { return }
            let zone = resolveZone(p, previous: voice.zone)
            voice.zone = zone
            voice.editAfter = zone == .stop && Idiom.isMac
            finishVoice(zone.rawValue)
        case .cancelled, .failed:
            releaseHoldLocks()
            if voice.phase == .recording, voice.hold { finishVoice("cancel") }
        default:
            break
        }
    }

    private func releaseHoldLocks() {
        lockedScroll?.isScrollEnabled = true
        DrawerPanGesture.voiceHoldActive = false
    }

    private func renderHold() {
        let hold = voice.phase != .idle && voice.hold
        let finalizing = voice.phase == .finalizing
        let zone: VoiceZone = finalizing ? VoiceZone(rawValue: voice.finishMode) ?? .send : voice.zone
        voiceStop.fill = hold && zone == .stop ? .label : ComposerFill.control
        voiceStop.tintColor = hold && zone == .stop ? ComposerActionButton.onLabel : .label
        voiceSend.fill = Self.accent
        let dimStop = hold && zone != .stop
        let dimSend = hold && zone != .send
        let r = panel.frame
        let pull = { (d: CGFloat, cap: CGFloat) in tanh(d / 95) * cap }
        var stopT = CGAffineTransform.identity, sendT = CGAffineTransform.identity, cancelT = CGAffineTransform.identity
        var showCancel = false
        if hold, !finalizing {
            let p = voice.pointer
            showCancel = zone == .cancel || (p.map { $0.y < r.minY + 8 } ?? false)
            let stopScale: CGFloat = zone == .stop ? 1.14 : 0.9
            let sendScale: CGFloat = zone == .send ? 1.16 : 0.9
            var stopDX: CGFloat = 0, stopDY: CGFloat = 0, sendDX: CGFloat = 0, sendDY: CGFloat = 0, cancelDX: CGFloat = 0
            if let p {
                if zone == .stop { stopDX = pull(p.x - (r.minX + 32), 7); stopDY = pull(p.y - (r.maxY - 28), 5) }
                if zone == .send { sendDX = pull(p.x - (r.maxX - 32), 7); sendDY = pull(p.y - (r.maxY - 28), 5) }
                if showCancel { cancelDX = pull(p.x - r.midX, 18) }
            }
            stopT = CGAffineTransform(translationX: stopDX, y: stopDY).scaledBy(x: stopScale, y: stopScale)
            sendT = CGAffineTransform(translationX: sendDX, y: sendDY).scaledBy(x: sendScale, y: sendScale)
            let cancelScale: CGFloat = zone == .cancel ? 1.14 : (showCancel ? 0.96 : 0.8)
            let cancelDY: CGFloat = zone == .cancel ? -4 : (showCancel ? 4 : 14)
            cancelT = CGAffineTransform(translationX: cancelDX, y: cancelDY).scaledBy(x: cancelScale, y: cancelScale)
        }
        wave.tint = hold && zone == .stop ? UIColor.label.withAlphaComponent(0.62)
            : hold && zone == .cancel ? UIColor.systemRed.withAlphaComponent(0.55) : .label
        let engaged = hold && zone == .cancel && !finalizing
        UIView.animate(withDuration: 0.24, delay: 0, usingSpringWithDamping: 0.74, initialSpringVelocity: 0, // design-lint: allow (hold magnet, DESIGN.md)
                       options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.voiceStop.transform = stopT
            self.voiceSend.transform = sendT
            self.voiceStop.alpha = dimStop ? 0.32 : 1
            self.voiceSend.alpha = dimSend ? 0.32 : 1
            self.cancelFloat.transform = cancelT
            self.cancelFloat.alpha = showCancel ? 1 : 0
            self.cancelFloat.backgroundColor = engaged ? .systemRed : .clear
            self.cancelFloatIcon.tintColor = engaged ? .white : .systemRed
            self.panel.transform = engaged ? CGAffineTransform(scaleX: 0.982, y: 0.982) : .identity
            self.voicePreview.alpha = engaged ? 0.4 : 1
            if self.showsVoiceListening {
                self.voiceListeningPlaceholder.alpha = engaged ? 0.4 : 1
            }
            switch (hold, zone) {
            case (true, .stop): self.zoneWash.backgroundColor = UIColor.label.withAlphaComponent(0.06); self.zoneWash.alpha = 1
            case (true, .send): self.zoneWash.backgroundColor = UIColor.tintColor.withAlphaComponent(0.1); self.zoneWash.alpha = 1
            case (true, .cancel): self.zoneWash.backgroundColor = UIColor.systemRed.withAlphaComponent(0.09); self.zoneWash.alpha = 1
            default: self.zoneWash.alpha = 0
            }
        }
    }

    // MARK: Hardware keys while recording (the field gave up the cursor)

    override var keyCommands: [UIKeyCommand]? {
        guard voice.phase != .idle else { return nil }
        let ret = UIKeyCommand(input: "\r", modifierFlags: [], action: #selector(voiceReturn))
        ret.wantsPriorityOverSystemBehavior = true
        let esc = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(voiceEscape))
        esc.wantsPriorityOverSystemBehavior = true
        return [ret, esc]
    }

    @objc private func voiceReturn() { _ = handleVoiceEnter() }
    @objc private func voiceEscape() { _ = handleVoiceEscape() }
}

extension UIUserInterfaceIdiom {
    var isMac: Bool { self == .mac }
}

// MARK: - Drop files on the composer's chat


extension ComposerView: UIDropInteractionDelegate {
    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
        !config.readOnly && config.screen != .none && session.hasItemsConforming(toTypeIdentifiers: ["public.item"])
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
        if dropRing.isHidden { Motion.setVisible(dropRing, visible: true, offsetY: 0, scale: 1) }
        return UIDropProposal(operation: .copy)
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) {
        Motion.setVisible(dropRing, visible: false, offsetY: 0, scale: 1)
    }
    func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) {
        Motion.setVisible(dropRing, visible: false, offsetY: 0, scale: 1)
    }

    func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
        Motion.setVisible(dropRing, visible: false, offsetY: 0, scale: 1)
        let providers = session.items.map(\.itemProvider)
        prepareAttachments {
            var out: [Attachment] = []
            for provider in providers.prefix(ImagePrep.maxAttachments) {
                guard let type = provider.registeredTypeIdentifiers.first else { continue }
                let data: Data? = await withCheckedContinuation { cont in
                    provider.loadDataRepresentation(forTypeIdentifier: type) { data, _ in cont.resume(returning: data) }
                }
                guard let data else { continue }
                let name = provider.suggestedName ?? ImageCounter.nextName(prefix: "file", ext: "dat")
                let mime = UTType(type)?.preferredMIMEType ?? ImagePrep.sniffMIME(data) ?? "application/octet-stream"
                if let att = await ImagePrep.normalizeAsync(data: data, name: name, mime: mime) { out.append(att) }
            }
            return out
        }
    }
}

// MARK: - The field

@MainActor
final class ComposerTextView: UITextView {
    weak var owner: ComposerView?

    override var contentSize: CGSize {
        didSet {
            if oldValue.height != contentSize.height { owner?.syncFieldHeight(animated: true) }
        }
    }

    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        owner?.finishVoiceTextFadeIfNeeded()
        super.setMarkedText(markedText, selectedRange: selectedRange)
        owner?.syncPlaceholderVisibility()
    }

    override func setAttributedMarkedText(_ markedText: NSAttributedString?, selectedRange: NSRange) {
        owner?.finishVoiceTextFadeIfNeeded()
        super.setAttributedMarkedText(markedText, selectedRange: selectedRange)
        owner?.syncPlaceholderVisibility()
    }

    override func unmarkText() {
        super.unmarkText()
        owner?.syncPlaceholderVisibility()
    }

    override func insertText(_ text: String) {
        owner?.finishVoiceTextFadeIfNeeded()
        super.insertText(text)
        owner?.syncPlaceholderVisibility()
    }

    override func deleteBackward() {
        owner?.finishVoiceTextFadeIfNeeded()
        super.deleteBackward()
        owner?.syncPlaceholderVisibility()
    }

    /// A field that took the cursor quietly (`ComposerView.focus(quiet:)`) gets its keyboard.
    @objc func showKeyboard() {
        guard inputView != nil else { return }
        if MotionProbe.enabled { MotionProbe.log("draft show keyboard") }
        inputView = nil
        reloadInputViews()
    }

    override func paste(_ sender: Any?) {
        if owner?.pasteImages() == true { return }
        super.paste(sender)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override var keyCommands: [UIKeyCommand]? {
        var list = super.keyCommands ?? []
        // A focused UITextView can treat Shift-Command-A as Select All before
        // the scene's Chat menu gets it. Keep plain Command-A in the editor.
        if markedTextRange == nil, owner?.config.screen == .chat, owner?.onArchiveShortcut != nil,
           let key = Cmd.archive.key {
            let item = UIKeyCommand(input: String(key.character), modifierFlags: [.command, .shift],
                                    action: #selector(archiveChat))
            item.wantsPriorityOverSystemBehavior = true
            list.append(item)
        }
        let queue = UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(queueDraft))
        queue.wantsPriorityOverSystemBehavior = true
        list.append(queue)
        let esc = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(escape))
        esc.wantsPriorityOverSystemBehavior = true
        list.append(esc)
        if markedTextRange == nil, owner?.hasCompletion == true {
            let keys: [(String, UIKeyModifierFlags)] = [(UIKeyCommand.inputDownArrow, []), (UIKeyCommand.inputUpArrow, []),
                                                       ("n", .control), ("p", .control), ("b", .control), ("\t", [])]
            for (input, mods) in keys {
                let c = UIKeyCommand(input: input, modifierFlags: mods, action: #selector(completionKey(_:)))
                c.wantsPriorityOverSystemBehavior = true
                list.append(c)
            }
        }
        return list
    }

    @objc private func sendOrPick() {
        guard markedTextRange == nil else { return }
        owner?.handleReturn()
    }

    @objc private func archiveChat() {
        guard isFirstResponder, markedTextRange == nil, let owner, owner.config.screen == .chat,
              let id = owner.config.sessionId else { return }
        owner.onArchiveShortcut?(id)
    }

    @objc private func queueDraft() {
        guard markedTextRange == nil else { return }
        owner?.submit("queue")
    }

    @objc private func escape() {
        if markedTextRange != nil { return }
        _ = owner?.handleEscape()
    }

    @objc private func completionKey(_ cmd: UIKeyCommand) {
        guard markedTextRange == nil else { return }
        switch cmd.input {
        case UIKeyCommand.inputDownArrow, "n": _ = owner?.completeKey(.down)
        case UIKeyCommand.inputUpArrow, "p", "b": _ = owner?.completeKey(.up)
        default: _ = owner?.completeKey(.pick)
        }
    }

    /// Plain Return with a keyboard sends (a menu open: picks); on the software keyboard it is a new
    /// line. ↑ and ↓ recall earlier prompts. An input method's own Return commits its candidate.
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        guard markedTextRange == nil, let key = presses.first?.key, presses.count == 1 else {
            super.pressesBegan(presses, with: event)
            return
        }
        let mods = key.modifierFlags.intersection([.shift, .alternate, .command, .control])
        switch key.keyCode {
        case .keyboardReturnOrEnter, .keypadEnter:
            if mods.isEmpty, owner?.hasCompletion == true || HardwareKeyboard.isConnected {
                sendOrPick()
                return
            }
        case .keyboardUpArrow where mods.isEmpty:
            if owner?.completeKey(.up) == true || owner?.historyKey(up: true) == true { return }
        case .keyboardDownArrow where mods.isEmpty:
            if owner?.completeKey(.down) == true || owner?.historyKey(up: false) == true { return }
        case .keyboardN where mods == .control:
            if owner?.completeKey(.down) == true { return }
        case .keyboardP where mods == .control, .keyboardB where mods == .control:
            if owner?.completeKey(.up) == true { return }
        case .keyboardTab where mods.isEmpty:
            if owner?.completeKey(.pick) == true { return }
        case .keyboardEscape where mods.isEmpty:
            if owner?.completeKey(.escape) == true { return }
        default:
            break
        }
        super.pressesBegan(presses, with: event)
    }
}

final class ProgressCapsule: UIControl {
    private let fill = UIView()
    private let icon = UIImageView()
    private let labelClip = UIView()
    private let label = UILabel()
    private var outgoingLabel: UILabel?
    private var rollSeq = 0
    static let gap: CGFloat = 4

    override init(frame: CGRect) {
        super.init(frame: frame)
        fill.isUserInteractionEnabled = false
        fill.backgroundColor = ComposerFill.control
        fill.layer.cornerCurve = .continuous
        icon.image = UIImage(systemName: "checklist", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15))
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        labelClip.isUserInteractionEnabled = false
        labelClip.clipsToBounds = true
        label.font = .monospacedDigitSystemFont(ofSize: ComposerMetrics.uiFont, weight: .medium)
        label.isUserInteractionEnabled = false
        labelClip.addSubview(label)
        [fill, icon, labelClip].forEach(addSubview)
        addInteraction(UIPointerInteraction(delegate: nil))
        isAccessibilityElement = true
        accessibilityTraits = .button
        tint(expanded: false)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private static func leadingNumber(_ text: String) -> Int? {
        let digits = text.prefix(while: \.isNumber)
        return digits.isEmpty ? nil : Int(digits)
    }

    func show(count: String, icon showIcon: Bool, expanded: Bool, animated: Bool = false) {
        let oldCount = label.text ?? ""
        let textChanged = oldCount != count
        let iconChanged = icon.isHidden == showIcon
        let shouldRoll = animated
            && textChanged
            && !oldCount.isEmpty
            && !count.isEmpty
            && !isHidden
            && window != nil
            && !UIAccessibility.isReduceMotionEnabled

        rollSeq &+= 1
        let seq = rollSeq
        outgoingLabel?.removeFromSuperview()
        outgoingLabel = nil
        label.layer.removeAllAnimations()
        label.transform = .identity
        label.alpha = 1

        if shouldRoll {
            let oldNum = Self.leadingNumber(oldCount)
            let newNum = Self.leadingNumber(count)
            let upward = (oldNum != nil && newNum != nil) ? (newNum! >= oldNum!) : true

            let ghost = UILabel(frame: label.frame)
            ghost.font = label.font
            ghost.textColor = label.textColor
            ghost.text = oldCount
            ghost.isUserInteractionEnabled = false
            labelClip.addSubview(ghost)
            outgoingLabel = ghost

            label.text = count
            label.isHidden = false
            icon.isHidden = !showIcon
            tint(expanded: expanded)
            layoutSubviews()

            let dy = max(14, labelClip.bounds.height)
            let sign: CGFloat = upward ? 1 : -1
            label.transform = CGAffineTransform(translationX: 0, y: sign * dy)
            label.alpha = 0
            UIView.animate(
                springDuration: Motion.surfaceResponse,
                bounce: Motion.rollBounce,
                options: [.beginFromCurrentState, .allowUserInteraction]
            ) {
                ghost.transform = CGAffineTransform(translationX: 0, y: -sign * dy)
                ghost.alpha = 0
                self.label.transform = .identity
                self.label.alpha = 1
            } completion: { [weak self] _ in
                ghost.removeFromSuperview()
                if self?.rollSeq == seq {
                    self?.outgoingLabel = nil
                }
            }
            return
        }

        label.text = count
        label.isHidden = count.isEmpty
        icon.isHidden = !showIcon
        tint(expanded: expanded)
        if textChanged || iconChanged { setNeedsLayout() }
    }

    private func tint(expanded: Bool) {
        let color: UIColor = expanded ? .tintColor : .label
        icon.tintColor = color
        label.textColor = color
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(self, pressed: isHighlighted, scale: 0.92, dimAlpha: 0.8)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        fill.frame = bounds
        fill.layer.cornerRadius = bounds.height / 2
        let iconSize = icon.isHidden ? .zero : (icon.image?.size ?? .zero)
        let text = label.isHidden ? .zero : label.sizeThatFits(bounds.size)
        let gap = icon.isHidden || label.isHidden ? 0 : Self.gap
        let total = iconSize.width + gap + text.width
        var x = ((bounds.width - total) / 2).rounded()
        icon.frame = CGRect(x: x, y: ((bounds.height - iconSize.height) / 2).rounded(), width: iconSize.width, height: iconSize.height)
        x += iconSize.width + gap
        let clipHeight = max(text.height, ceil(label.font.lineHeight))
        labelClip.frame = CGRect(x: x, y: ((bounds.height - clipHeight) / 2).rounded(), width: text.width, height: clipHeight)
        label.frame = CGRect(x: 0, y: ((clipHeight - text.height) / 2).rounded(), width: text.width, height: text.height)
    }
}

/// Wrapping multi-capsule annotation shelf nested inside the top of `ComposerView.field` (Proposal B).
@MainActor
private final class ComposerAnnotationShelf: UIView {
    var onRemove: ((String) -> Void)?
    var onInspect: ((String) -> Void)?

    private let scrollView = UIScrollView()
    private var pillViews: [AnnotationChipView] = []
    private let pillHeight: CGFloat = 29
    private let hGap: CGFloat = 5
    private let vGap: CGFloat = 5
    private let maxShelfHeight: CGFloat = 66

    override init(frame: CGRect) {
        super.init(frame: frame)
        accessibilityIdentifier = "composer-annotation-shelf"
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.alwaysBounceVertical = false
        addSubview(scrollView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(annotations: [DraftAnnotation], thumbs: [String: UIImage]) {
        for v in pillViews { v.removeFromSuperview() }
        pillViews = annotations.map { ann in
            let thumb = ann.attachmentID.flatMap { thumbs[$0] }
            let chip = AnnotationChipView(annotation: ann, thumb: thumb)
            chip.onInspect = { [weak self] in self?.onInspect?(ann.id) }
            chip.onRemove = { [weak self] in self?.onRemove?(ann.id) }
            scrollView.addSubview(chip)
            return chip
        }
        setNeedsLayout()
    }

    func height(forWidth width: CGFloat) -> CGFloat {
        guard !pillViews.isEmpty, width > 0 else { return 0 }
        let contentH = layoutPills(inWidth: width, apply: false)
        return min(maxShelfHeight, contentH)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scrollView.frame = bounds
        let contentH = layoutPills(inWidth: bounds.width, apply: true)
        scrollView.contentSize = CGSize(width: bounds.width, height: contentH)
    }

    @discardableResult
    private func layoutPills(inWidth maxW: CGFloat, apply: Bool) -> CGFloat {
        guard !pillViews.isEmpty, maxW > 0 else { return 0 }
        var x: CGFloat = 0
        var y: CGFloat = 0
        let capW = min(260, maxW)
        for chip in pillViews {
            let w = min(capW, chip.preferredWidth(maxWidth: capW))
            if x > 0, x + hGap + w > maxW {
                x = 0
                y += pillHeight + vGap
            }
            if apply {
                chip.frame = CGRect(x: x, y: y, width: w, height: pillHeight)
            }
            x += w + hGap
        }
        return y + pillHeight
    }
}

@MainActor
private final class AnnotationChipView: UIView {
    var onInspect: (() -> Void)?
    var onRemove: (() -> Void)?

    private let iconWrap = UIView()
    private let iconImage = UIImageView()
    private let label = UILabel()
    private let dismissButton = UIButton(type: .system)

    init(annotation: DraftAnnotation, thumb: UIImage?) {
        super.init(frame: .zero)
        let m = ComposerMetrics.self
        backgroundColor = ComposerFill.quote
        layer.cornerRadius = 14.5
        layer.cornerCurve = .continuous
        layer.borderWidth = 1 / max(1, UIScreen.main.scale)
        accessibilityIdentifier = "composer-quote-pill"

        iconWrap.layer.cornerRadius = 9.5
        iconWrap.clipsToBounds = true
        iconWrap.isUserInteractionEnabled = false
        addSubview(iconWrap)

        iconImage.isUserInteractionEnabled = false
        if let thumb {
            iconImage.image = thumb
            iconImage.contentMode = .scaleAspectFill
            iconWrap.backgroundColor = .clear
        } else {
            let isRegion = annotation.kind == .region
            iconWrap.backgroundColor = isRegion
                ? UIColor.systemRed.withAlphaComponent(0.14)
                : UIColor.tintColor.withAlphaComponent(0.14)
            iconImage.image = UIImage(
                systemName: isRegion ? "viewfinder" : "quote.opening",
                withConfiguration: UIImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)
            )
            iconImage.tintColor = isRegion ? .systemRed : .tintColor
            iconImage.contentMode = .center
        }
        iconWrap.addSubview(iconImage)

        let trimmedNote = AnnotationCodec.singleLine(annotation.note)
        if !trimmedNote.isEmpty {
            let target = annotation.targetPreview
            let shortTarget = target.count > 24 ? String(target.prefix(23)).trimmingCharacters(in: .whitespaces) + "…" : target
            let attr = NSMutableAttributedString(
                string: shortTarget + " ",
                attributes: [
                    .font: UIFont.systemFont(ofSize: m.subFont, weight: .regular),
                    .foregroundColor: UIColor.secondaryLabel,
                ]
            )
            attr.append(NSAttributedString(
                string: trimmedNote,
                attributes: [
                    .font: UIFont.systemFont(ofSize: m.subFont, weight: .medium),
                    .foregroundColor: UIColor.label,
                ]
            ))
            label.attributedText = attr
        } else {
            label.text = annotation.pillLabel
            label.font = .systemFont(ofSize: m.subFont, weight: .medium)
            label.textColor = .label
        }
        label.numberOfLines = 1
        label.lineBreakMode = .byTruncatingTail
        label.isUserInteractionEnabled = false
        addSubview(label)

        dismissButton.setImage(
            UIImage(systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)),
            for: .normal
        )
        dismissButton.tintColor = .tertiaryLabel
        dismissButton.isPointerInteractionEnabled = true
        dismissButton.accessibilityLabel = "Remove annotation".localized
        dismissButton.accessibilityIdentifier = "composer-quote-dismiss"
        dismissButton.addTarget(self, action: #selector(dismissTapped), for: .touchUpInside)
        addSubview(dismissButton)

        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(bodyTapped)))
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: AnnotationChipView, _) in
            view.applySurface()
        }
        applySurface()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func preferredWidth(maxWidth: CGFloat) -> CGFloat {
        let textW: CGFloat
        if let attr = label.attributedText, attr.length > 0 {
            textW = ceil(attr.size().width)
        } else {
            textW = ceil((label.text as NSString?)?.size(withAttributes: [.font: label.font as Any]).width ?? 0)
        }
        return min(maxWidth, max(64, 5 + 19 + 6 + textW + 4 + 22 + 4))
    }

    private func applySurface() {
        let isDark = traitCollection.userInterfaceStyle == .dark
        layer.borderColor = ComposerFill.quoteBorder.resolvedColor(with: traitCollection).cgColor
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = isDark ? 0 : 0.045
        layer.shadowRadius = 2
        layer.shadowOffset = CGSize(width: 0, height: 1)
    }

    @objc private func bodyTapped() { onInspect?() }
    @objc private func dismissTapped() { onRemove?() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let h = bounds.height
        let w = bounds.width
        layer.cornerRadius = h / 2
        iconWrap.frame = CGRect(x: 5, y: (h - 19) / 2, width: 19, height: 19)
        iconImage.frame = iconWrap.bounds
        let dismissW: CGFloat = 22
        dismissButton.frame = CGRect(x: max(0, w - dismissW - 3), y: (h - dismissW) / 2, width: dismissW, height: dismissW)
        let labelX = iconWrap.frame.maxX + 6
        label.frame = CGRect(x: labelX, y: 0, width: max(0, dismissButton.frame.minX - labelX - 2), height: h)
    }
}

// MARK: - Composer Draft Attachment Quick Look, Context Menu & Drag-Out

/// Attachment strip button carrying its stable draft `attachmentID` so context menus and drag
/// interactions never mismatch if the attachment list mutates while a menu is open.
@MainActor
private final class AttachmentTileButton: UIButton {
    let attachmentID: String

    init(attachmentID: String) {
        self.attachmentID = attachmentID
        super.init(frame: .zero)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }
}

/// Non-isolated `QLPreviewControllerDelegate` bridge (`QLPreviewControllerDataSource` is `@MainActor`,
/// whereas `QLPreviewControllerDelegate` is non-isolated in the iOS SDK).
private final class QuickLookDismissDelegate: NSObject, QLPreviewControllerDelegate {
    private let onDismiss: @MainActor () -> Void

    init(onDismiss: @escaping @MainActor () -> Void) {
        self.onDismiss = onDismiss
    }

    func previewControllerDidDismiss(_ controller: QLPreviewController) {
        let onDismiss = self.onDismiss
        MainActor.assumeIsolated {
            onDismiss()
        }
    }
}

/// Owns a temporary exported file URL for a presented `QLPreviewController` and cleans it up on dismiss/release.
@MainActor
private final class AttachmentQuickLookSession: NSObject, QLPreviewControllerDataSource {
    let url: URL
    let token: UUID
    let dismissDelegate: QuickLookDismissDelegate

    init(url: URL, token: UUID, onDismiss: @escaping @MainActor () -> Void) {
        self.url = url
        self.token = token
        self.dismissDelegate = QuickLookDismissDelegate(onDismiss: onDismiss)
        super.init()
    }

    deinit {
        try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        url as NSURL
    }
}

/// Aspect-fitted image preview controller for long-pressing an image tile in the composer attachment strip.
@MainActor
private final class DraftImagePreviewViewController: UIViewController {
    private let image: UIImage

    init(image: UIImage) {
        self.image = image
        super.init(nibName: nil, bundle: nil)
        let maxSide: CGFloat = 320
        let w = max(1, image.size.width)
        let h = max(1, image.size.height)
        let scale = min(maxSide / max(w, h), 1)
        preferredContentSize = CGSize(width: max(120, (w * scale).rounded()), height: max(120, (h * scale).rounded()))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .secondarySystemBackground
        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        imageView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(imageView)
        NSLayoutConstraint.activate([
            imageView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            imageView.topAnchor.constraint(equalTo: view.topAnchor),
            imageView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
    }
}

extension ComposerView: UIContextMenuInteractionDelegate, UIDragInteractionDelegate {
    func contextMenuInteraction(
        _ interaction: UIContextMenuInteraction,
        configurationForMenuAtLocation location: CGPoint
    ) -> UIContextMenuConfiguration? {
        guard let tile = interaction.view as? AttachmentTileButton,
              let entry = attachments.first(where: { $0.id == tile.attachmentID }) else { return nil }
        let attachmentID = entry.id
        let isImage = entry.thumb != nil
        let previewProvider: UIContextMenuContentPreviewProvider? = isImage ? {
            let full = UIImage(data: entry.attachment.data) ?? entry.thumb
            return full.map(DraftImagePreviewViewController.init(image:))
        } : nil

        return UIContextMenuConfiguration(
            identifier: attachmentID as NSString,
            previewProvider: previewProvider
        ) { [weak self, weak sourceView = interaction.view] _ in
            var actions: [UIMenuElement] = [
                UIAction(
                    title: isImage ? "Preview".localized : "Quick Look".localized,
                    image: UIImage(systemName: "eye")
                ) { _ in
                    guard let self else { return }
                    if isImage {
                        self.previewImageAttachment(id: attachmentID)
                    } else {
                        self.previewQuickLookAttachment(id: attachmentID)
                    }
                },
            ]
            if isImage {
                actions.append(UIAction(title: "Copy Image".localized, image: UIImage(systemName: "doc.on.doc")) { _ in
                    if let img = UIImage(data: entry.attachment.data) ?? entry.thumb {
                        Pasteboard.copy(img)
                        Haptics.copied()
                    }
                })
            } else if entry.attachment.data.count <= 2_000_000,
                      let text = String(data: entry.attachment.data, encoding: .utf8),
                      !text.isEmpty {
                actions.append(UIAction(title: "Copy Text".localized, image: UIImage(systemName: "doc.on.doc")) { _ in
                    Pasteboard.string = text
                    Haptics.copied()
                })
            }
            actions.append(UIAction(title: "Share…".localized, image: UIImage(systemName: "square.and.arrow.up")) { _ in
                self?.shareDraftAttachment(id: attachmentID, sourceView: sourceView)
            })
            actions.append(UIAction(
                title: "Remove",
                image: UIImage(systemName: "trash"),
                attributes: .destructive
            ) { _ in
                guard let self, let idx = self.attachments.firstIndex(where: { $0.id == attachmentID }) else { return }
                Haptics.interrupt()
                self.attachments.remove(at: idx)
                self.renderAttachments()
                self.syncActionButton()
            })
            return UIMenu(title: PreviewFilename.sanitize(entry.attachment.name), children: actions)
        }
    }

    func contextMenuInteraction(
        _ interaction: UIContextMenuInteraction,
        willPerformPreviewActionForMenuWith configuration: UIContextMenuConfiguration,
        animator: any UIContextMenuInteractionCommitAnimating
    ) {
        guard let attachmentID = configuration.identifier as? String,
              let entry = attachments.first(where: { $0.id == attachmentID }) else { return }
        let isImage = entry.thumb != nil
        animator.addCompletion { [weak self] in
            guard let self else { return }
            if isImage {
                self.previewImageAttachment(id: attachmentID)
            } else {
                self.previewQuickLookAttachment(id: attachmentID)
            }
        }
    }

    func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: any UIDragSession) -> [UIDragItem] {
        guard let tile = interaction.view as? AttachmentTileButton,
              let entry = attachments.first(where: { $0.id == tile.attachmentID }) else { return [] }
        let safeName = PreviewFilename.sanitize(entry.attachment.name)
        let provider: NSItemProvider
        if entry.thumb != nil, let img = UIImage(data: entry.attachment.data) ?? entry.thumb {
            provider = NSItemProvider(object: img)
            provider.suggestedName = safeName
        } else {
            let fallback: UTType = UTType(mimeType: entry.attachment.mime) ?? .data
            provider = FileDragProvider.provider(forData: entry.attachment.data, name: safeName, fallbackType: fallback)
        }
        let item = UIDragItem(itemProvider: provider)
        item.localObject = entry.id
        return [item]
    }
}

#endif
