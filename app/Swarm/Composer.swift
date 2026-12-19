import AgentixCore
import UIKit
import UIKit.UIGestureRecognizerSubclass

// MARK: - Native composer (DESIGN.md "Composer")
//
// The composer is a UIKit view laid over the page's web view, not part of the page. It moves with
// the system keyboard in the keyboard's own animation (`HostContainerView`), so it never waits for
// WebKit to lay the page out again: the page only learns how much of its foot the composer covers
// (`--dock-height`) and keeps its transcript clear of it.

/// What the app tells the composer about the screen it sits on.
struct ComposerConfig: Equatable {
    enum Screen: Equatable { case none, chat, home }
    var screen: Screen = .none
    var sessionId: String?
    var readOnly = false
    var readOnlyText = ""
    var working = false
    /// Home only: New Chat is being created.
    var sending = false
    var chip: ModelChip?
    var hasModels = false
    /// Home only: why creating the chat failed.
    var error: String?
}

/// The page's own view of the chat that the composer shows (`composerState` from app.js).
struct ComposerPageState: Equatable {
    var canContinue = false
    var stopping = false
    /// The progress button: nil hides it.
    var progress: Progress?
    /// Earlier prompts, newest first (↑ in an empty composer).
    var history: [String] = []
    /// New Chat lists active chats under its title: on the iPhone the field leaves the first one room.
    var homeActive = false
    /// The agent's badge above the composer while the reader is away from the end of the chat: nil hides it, otherwise
    /// what waits at the end ("working", "unread", "waiting" or "").
    var below: String?

    struct Progress: Equatable {
        var count: String
        var expanded: Bool
        var wide: Bool
    }
}

/// What the composer asks the app to do.
enum ComposerEvent {
    case send(text: String, mode: String, attachments: [IncomingAttachment])
    case createSession(text: String, attachments: [IncomingAttachment])
    case stop
    case continueTurn
    case toggleProgress
    /// The agent's badge above the composer: back to the end of the chat.
    case scrollToBottom
    case draftChanged(String)
    case pickPhotos
    case pickFiles
    /// The panel's frame in the composer's coordinates.
    case modelPicker(CGRect)
    case previewImages(urls: [String], index: Int)
    case voiceStart
    case voiceEnd(mode: String)
    case voiceCancel
    case voiceDraft(id: String, op: String)
    case voiceDelivered(String)
    case mentioned(name: String, session: String?)
    /// The composer's height or its place changed: the container lays it out again.
    case layout(animated: Bool = false)
    case interaction
}

/// Sizes of the two-row panel (DESIGN.md "Composer", `--composer-*` on the page).
@MainActor
enum ComposerMetrics {
#if targetEnvironment(macCatalyst)
    static let toolbar: CGFloat = 36
    static let field: CGFloat = 36
    static let pad: CGFloat = 6
    static let button: CGFloat = 28
    static let hit = CGSize(width: 42, height: 32)
    static let progress = CGSize(width: 56, height: 28)
    static let baseFont: CGFloat = 15
    static let lineFactor: CGFloat = 1.55
    static let uiFont: CGFloat = 13.5
    static let subFont: CGFloat = 12
    static let plusSymbol: CGFloat = 15
    static let side: CGFloat = 32
    static let readWidth: CGFloat = 756
    static let brand: CGFloat = 15
    static let quoteInset: CGFloat = 4
    static let quoteHeight: CGFloat = 32
    static let quoteIcon: CGFloat = 12
    static let quoteDismiss: CGFloat = 11
#else
    static let toolbar: CGFloat = 44
    static let field: CGFloat = 48
    static let pad: CGFloat = 8
    static let button: CGFloat = 38
    static let hit = CGSize(width: 54, height: 44)
    static let progress = CGSize(width: 68, height: 38)
    static let baseFont: CGFloat = 17
    static let lineFactor: CGFloat = 1.5
    static let uiFont: CGFloat = 15
    static let subFont: CGFloat = 13
    static let plusSymbol: CGFloat = 20
    static let side: CGFloat = 16
    static let readWidth: CGFloat = 640
    static let brand: CGFloat = 17
    static let quoteInset: CGFloat = 5
    static let quoteHeight: CGFloat = 36
    static let quoteIcon: CGFloat = 13
    static let quoteDismiss: CGFloat = 12
#endif
    /// Between the field and the toolbar.
    static let rowGap: CGFloat = 4
    /// Between the embedded quote pill and the typing area inside `field`.
    static let quoteGap: CGFloat = 2
    /// The panel's corners, concentric with the field's.
    static var radius: CGFloat { field / 2 + pad }
    /// The embedded quote pill's corners, concentric with `field` (`radius - pad`).
    static var quoteRadius: CGFloat { (radius - pad) - quoteInset }
    static let maxLines = 8
    /// Above the docked keyboard and at each side of the panel while it is up (iPhone).
    static let keyboardGap: CGFloat = 10
    /// Between rows stacked above the panel (an error, kept recordings).
    static let stackGap: CGFloat = 10

    static var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }

    /// iPhone at rest: the panel's corners concentric with the screen's (`--rest-inset`).
    static var restInset: CGFloat {
        let screen = Corner.screen > 0 ? Corner.screen : 55
        return min(26, max(side, screen - radius))
    }

    static var textScale: CGFloat {
        let s = UserDefaults.standard.double(forKey: "textScale")
        return s > 0 ? CGFloat(s) : 1
    }
    static var bodyFont: UIFont { .systemFont(ofSize: (baseFont * textScale).rounded(.toNearestOrEven)) }
    static var lineHeight: CGFloat { (baseFont * textScale * lineFactor).rounded() }
}

/// The composer's grays on the glass: a neutral light gray, no system blue cast (`tertiarySystemFill` made the white composer look dirty).
/// The field stays a step lighter than the round controls and the progress capsule.
@MainActor
enum ComposerFill {
    static let field = UIColor { $0.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.07) : UIColor.black.withAlphaComponent(0.035) }
    static let control = UIColor { $0.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.1) : UIColor.black.withAlphaComponent(0.05) }
    static let quote = UIColor { $0.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.095) : UIColor.white }
    static let quoteBorder = UIColor { $0.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.07) : UIColor.black.withAlphaComponent(0.08) }
    static let quoteInk = UIColor { $0.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.84) : UIColor.black.withAlphaComponent(0.80) }
}

// MARK: - ComposerView

@MainActor
final class ComposerView: UIView, UITextViewDelegate, UIGestureRecognizerDelegate {
    var onEvent: ((ComposerEvent) -> Void)?
    /// The composer's `@` menu: every board agent for the draft's chat (`Mentions.rows`).
    var agentRows: ((String?, String) async -> [Mentions.Row])?
    var apiProvider: (() -> API?)?
    /// The transcript's scroll view, locked while a hold records.
    weak var lockedScroll: UIScrollView?

    private(set) var config = ComposerConfig()
    private(set) var page = ComposerPageState()
    /// The chat's agent (`AppModel.look(of:)`): its badge is the way back to the end of the chat.
    var agentLook: Look? {
        didSet { if agentLook != oldValue { renderChrome() } }
    }
    /// The keyboard is docked under the composer (iPhone and iPad): the sides and foot tighten.
    var keyboardUp = false {
        didSet { if keyboardUp != oldValue { setNeedsLayout() } }
    }

    // Panel
    private let panel = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    private let field = UIView()
    private let quotePill = ComposerQuotePill()
    // Catalyst's TextKit 2 caret reveal re-typesets the active paragraph on each edit.
    // Use incremental line layout there, including during marked-text updates.
#if targetEnvironment(macCatalyst)
    private let textView = ComposerTextView(usingTextLayoutManager: false)
#else
    private let textView = ComposerTextView()
#endif
    private let placeholder = UILabel()
    private let attachmentStrip = UIScrollView()
    private let toolbar = UIView()
    private let plusButton = UIButton(type: .system)
    private let chipButton = ModelChipButton()
    private let progressButton = ProgressCapsule()
    private let downButton = ComposerDownButton()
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
    private var pendingQuote: String?
    private var showsQuotePill = false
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
    private lazy var startHaptic = UIImpactFeedbackGenerator(style: .medium) // design-lint: allow (voice hold start, DESIGN.md)
    private lazy var snapHaptic = UISelectionFeedbackGenerator() // design-lint: allow (voice hold snap, DESIGN.md)
    private lazy var lightHaptic = UIImpactFeedbackGenerator(style: .light) // design-lint: allow (voice hold cancel, DESIGN.md)

    private struct Completion {
        enum Kind { case slash, mention }
        var kind: Kind
        var range: NSRange
        var query: String
        var items: [CompletionMenu.Item] = []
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
#if targetEnvironment(macCatalyst)
        ReturnPress.start()
#endif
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

#if targetEnvironment(macCatalyst)
        // Keep the symbol and capsule inside our fixed-size slots. AppKit otherwise
        // substitutes a pull-down bezel and a borderless toolbar item.
        plusButton.preferredBehavioralStyle = .pad
#endif
        // The field keeps its own subtle fill on the glass, at rest and while recording, on every device.
        field.backgroundColor = ComposerFill.field
        field.layer.cornerRadius = m.radius - m.pad
        field.layer.cornerCurve = .continuous
        field.clipsToBounds = true
        content.addSubview(field)

        quotePill.isHidden = true
        quotePill.onDismiss = { [weak self] in self?.clearQuote(animated: true) }
        field.addSubview(quotePill)

        textView.backgroundColor = .clear
        textView.delegate = self
        textView.owner = self
        textView.textContainer.lineFragmentPadding = 0
        textView.autocorrectionType = .default
        textView.spellCheckingType = .no
        textView.smartQuotesType = .no
        textView.smartDashesType = .no
        textView.keyboardDismissMode = .none
        textView.showsVerticalScrollIndicator = false
        // Keep native scrolling and caret reveal enabled even before overflow:
        // a disabled UITextView can report only its bounds as its content size.
        textView.alwaysBounceVertical = false
        textView.accessibilityLabel = "Message"
        textView.accessibilityIdentifier = "composer-input"
#if targetEnvironment(macCatalyst)
        // TextKit 1's non-contiguous layout opens a temporary layout hole on each edit and
        // estimates its height without our fixed paragraph lineHeight, dropping
        // contentSize.height mid-keystroke and snapping back ~2 ms later when the hole fills.
        textView.layoutManager.allowsNonContiguousLayout = false
#endif
        applyTextStyle()
        NotificationCenter.default.addObserver(self, selector: #selector(defaultsChanged), name: UserDefaults.didChangeNotification, object: nil)
        field.addSubview(textView)
#if !targetEnvironment(macCatalyst)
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
        plusButton.accessibilityLabel = "Add photos or files"
        plusButton.showsMenuAsPrimaryAction = true
        plusButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.plusMenuItems() ?? [])
        }])
        plusButton.preferredMenuElementOrder = .fixed
        toolbar.addSubview(plusButton)

        chipButton.addTarget(self, action: #selector(chipTapped), for: .touchUpInside)
        chipButton.accessibilityLabel = "Model and effort"
        toolbar.addSubview(chipButton)

        progressButton.isHidden = true
        progressButton.addTarget(self, action: #selector(progressTapped), for: .touchUpInside)
        toolbar.addSubview(progressButton)

        downButton.isHidden = true
        downButton.addTarget(self, action: #selector(downTapped), for: .touchUpInside)
        addSubview(downButton)

        var continueConfig = UIButton.Configuration.filled()
        continueConfig.baseBackgroundColor = .tintColor
        continueConfig.baseForegroundColor = .white
        continueConfig.cornerStyle = .capsule
        continueConfig.image = UIImage(systemName: "play.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10, weight: .semibold))
        continueConfig.imagePadding = 4
        continueConfig.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 11, bottom: 0, trailing: 11)
        let continueTitle = AppModel.configuredLang == "zh" ? "继续" : "Continue"
        continueConfig.attributedTitle = AttributedString(continueTitle, attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 13, weight: .medium)]))
        continueButton.configuration = continueConfig
        continueButton.isHidden = true
        continueButton.accessibilityLabel = "Continue"
        continueButton.addTarget(self, action: #selector(continueTapped), for: .touchUpInside)
        toolbar.addSubview(continueButton)

        actionButton.addTarget(self, action: #selector(actionTapped), for: .touchUpInside)
        toolbar.addSubview(actionButton)
#if targetEnvironment(macCatalyst)
        // A secondary click on the microphone picks the input device (an AppKit menu).
        actionButton.addInteraction(UIContextMenuInteraction(delegate: self))
#endif

        voiceBar.isHidden = true
        content.addSubview(voiceBar)
        voiceCancel.accessibilityLabel = "Cancel voice input"
        voiceStop.accessibilityLabel = "Stop recording"
        voiceSend.accessibilityLabel = "Stop and send"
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
            guard let self, self.complete != nil else { return }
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
        let wasSuppressed = suppressChromeAnimation
        suppressChromeAnimation = true
        defer { suppressChromeAnimation = wasSuppressed }
        if changed {
            flushDraft()
            // The host keeps the recording (`suspendVoiceInput`); its text comes back as a kept draft.
            if voice.phase != .idle { exitVoice(restore: true) }
            attachments = []
            pendingQuote = nil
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
        if next.readOnly, !wasReadOnly, voice.phase != .idle { exitVoice(restore: true) }
        if let draft {
            if next.screen == .chat {
                let split = ComposerQuote.splitDraft(draft)
                pendingQuote = split.quote
                setText(split.body)
            } else {
                pendingQuote = nil
                setText(draft)
            }
        }
        isHidden = next.screen == .none
        chipButton.chip = next.readOnly ? nil : next.chip
        renderQuote(animated: false)
        renderChrome(animated: false)
        relayout(animated: false)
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

    /// Promoting a pending New Chat to its real id keeps the draft and attachments in place.
    func promote(to sessionId: String) {
        config.sessionId = sessionId
    }

    func setMembers(_ list: [(label: String, name: String, conversation: String?)]) {
        members = list.filter { $0.conversation != nil && $0.conversation != config.sessionId && !$0.name.isEmpty }
            .map { (tag: "@" + ($0.label.isEmpty ? $0.name : $0.label), id: $0.name) }
            .sorted { $0.tag.count > $1.tag.count }
    }

    func setPageState(_ next: ComposerPageState) {
        guard next != page else { return }
        let roomChanged = next.homeActive != page.homeActive
        page = next
        renderChrome()
        if roomChanged { relayout() }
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
        let side: CGFloat
        if ComposerMetrics.isPhone {
            side = keyboardUp ? ComposerMetrics.keyboardGap : ComposerMetrics.restInset
        } else {
            side = ComposerMetrics.side
        }
        let width = min(ComposerMetrics.readWidth, max(0, bounds.width - 2 * side))
        return ((bounds.width - width) / 2, width)
    }

    /// Room under the panel: the screen's foot at rest, the keyboard's top while it is docked.
    func bottomPadding(safeBottom: CGFloat) -> CGFloat {
        if keyboardUp { return ComposerMetrics.keyboardGap }
        if ComposerMetrics.isPhone { return max(20, ComposerMetrics.restInset) }
        return max(14, safeBottom)
    }

    private var quoteSectionHeight: CGFloat {
        guard pendingQuote != nil, config.screen == .chat, !config.readOnly else { return 0 }
        let m = ComposerMetrics.self
        return m.quoteInset + m.quoteHeight + m.quoteGap
    }

    private var fieldHeight: CGFloat { measureFieldHeight(forceReflow: false) }

    private func measureFieldHeight(forceReflow: Bool) -> CGFloat {
        let m = ComposerMetrics.self
        let line = m.lineHeight
        let inset = max(6, (m.field - line) / 2)
        let quoteH = quoteSectionHeight
        if voice.phase != .idle {
            let width = max(1, column.width - 2 * m.pad)
            let h = voicePreview.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
            return quoteH + max(m.field, min(ceil(h), line * 6 + 2 * inset))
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
        var lines = CGFloat(m.maxLines)
        if let room = homeRoom { lines = min(lines, max(1, (room - quoteH - 2 * inset) / line).rounded(.down)) }
        return quoteH + max(m.field, min(content, line * lines + 2 * inset))
    }

    /// iPhone New Chat with active chats: the height the field may take so the title, the heading and
    /// one two-line chat stay on screen above it (DESIGN.md "Composer"), with the keyboard up or down.
    private var homeRoom: CGFloat? {
        guard ComposerMetrics.isPhone, config.screen == .home, page.homeActive,
              let host = superview as? HostContainerView else { return nil }
        let m = ComposerMetrics.self
        let top = window?.safeAreaInsets.top ?? host.safeAreaInsets.top
        let space = host.bounds.height - top - 12 - 22 - 44 - 42 - 24 - 62
        let below = host.keyboardOverlap > 1 ? host.keyboardOverlap + m.keyboardGap : bottomPadding(safeBottom: 0)
        return space - m.toolbar - 2 * m.pad - m.rowGap - below
    }

    private var stripHeight: CGFloat { attachments.isEmpty ? 0 : 56 + 12 }

    /// The panel and what stacks above it, without the padding under it.
    var contentHeight: CGFloat {
        guard config.screen != .none else { return 0 }
        let m = ComposerMetrics.self
        var h: CGFloat
        if config.readOnly {
            h = 46
        } else {
            h = 2 * m.pad + stripHeight + (fieldHeightCache > 0 ? fieldHeightCache : fieldHeight) + m.rowGap + m.toolbar
        }
        if showsErrorPill { h += 26 + m.stackGap }
        for _ in voiceDraftRows { h += 40 + 6 }
        if !voiceDraftRows.isEmpty { h += m.stackGap - 6 }
        return h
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
        let shouldAnimate = animated && !suppressChromeAnimation && window != nil && !inLayoutSubviews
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
        let pillFrame = CGRect(x: m.quoteInset, y: m.quoteInset, width: max(0, field.bounds.width - 2 * m.quoteInset), height: m.quoteHeight)
        Self.setUnscaledFrame(quotePill, pillFrame)
        let textBounds = CGRect(x: 0, y: quoteH, width: field.bounds.width, height: max(m.field, fh - quoteH))
        let line = m.lineHeight
        let inset = max(6, (m.field - line) / 2)
        let insets = UIEdgeInsets(top: inset, left: 16, bottom: inset, right: 16)
        if textView.textContainerInset != insets { textView.textContainerInset = insets }
        if voicePreview.textContainerInset != insets { voicePreview.textContainerInset = insets }
        Self.setUnscaledFrame(textView, textBounds)
        placeholder.frame = CGRect(x: 16, y: quoteH + inset, width: field.bounds.width - 32, height: line)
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
        let pad: CGFloat = ComposerMetrics.isPhone || !UIDevice.current.userInterfaceIdiom.isMac ? 7 : 6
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
        guard let complete, !complete.items.isEmpty, !panel.isHidden else {
            if showsCompletion {
                showsCompletion = false
                Motion.setVisible(completion, visible: false, offsetY: 6, scale: 0.96, animated: animated && !suppressChromeAnimation && window != nil)
            } else {
                completion.isHidden = true
            }
            return
        }
        let available = max(120, panel.frame.minY + (superview.map { convert(CGPoint.zero, to: $0).y } ?? 0) - safeAreaInsets.top - 72)
        let height = min(312, completion.contentHeight, available)
        let targetFrame = CGRect(x: panel.frame.minX, y: panel.frame.minY - 8 - height, width: panel.frame.width, height: height)
        let canAnimate = animated && !suppressChromeAnimation && window != nil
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
        let shouldAnimate = animated && !suppressChromeAnimation && window != nil
        setNeedsLayout()
        if !shouldAnimate { superview?.setNeedsLayout() }
        onEvent?(.layout(animated: shouldAnimate))
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        // Only the drawn parts take touches: the rest of the dock lets them through to the page.
        for v in [panel, readOnlyPill, errorPill, completion, downButton] as [UIView]
            where !v.isHidden && v.alpha > 0.05 && v.frame.contains(point) { return true }
        return voiceDraftRows.contains { $0.frame.contains(point) }
    }

    // MARK: Text

    private func setText(_ value: String, animated: Bool = false) {
        settingTextProgrammatically = true
        textView.text = value
        textView.typingAttributes = bodyAttributes
        restyleText()
        settingTextProgrammatically = false
        textChanged(userEdit: false, animated: animated)
    }

    private func restyleText() {
        let selected = textView.selectedRange
        let storage = textView.textStorage
        storage.beginEditing()
        storage.setAttributes(bodyAttributes, range: NSRange(location: 0, length: storage.length))
        storage.endEditing()
        textView.selectedRange = selected
    }

    private func textChanged(userEdit: Bool, animated: Bool = false) {
        placeholder.isHidden = !(textView.text ?? "").isEmpty || voice.phase != .idle
        syncActionButton()
        // Keystrokes that stay on the same line need no panel layout. TextKit
        // notifies us when the text wraps, including after an IME commits.
        if !userEdit { syncFieldHeight(animated: animated, forceReflow: true) }
        if userEdit { scheduleDraftSync() }
    }
    private var fieldHeightCache: CGFloat = 0

    func textViewDidChange(_ textView: UITextView) {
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
        closeComplete()
        onEvent?(.layout(animated: false))
    }

    /// The panel presses like a Liquid Glass control: under a finger it lights up and swells, as the web
    /// composer's box did before the native rewrite. Only while its text has no focus: a change of the panel's
    /// geometry under the caret would drop the edit menu (Paste). Touch only: a click into a text field
    /// does not bounce on the Mac.
    private func updateGlassPress() {
#if targetEnvironment(macCatalyst)
        let interactive = false
#else
        let interactive = !textView.isFirstResponder
#endif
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
#if !targetEnvironment(macCatalyst)
            // An empty input view keeps the software keyboard down; a hardware keyboard still types.
            textView.inputView = quiet ? UIView() : nil
#endif
            textView.becomeFirstResponder()
        } else if !quiet {
            textView.showKeyboard()
        }
        let length = (text as NSString).length
        textView.selectedRange = NSRange(location: min(length, caret ?? length), length: 0)
    }


    func blur() {
        if textView.isFirstResponder { textView.resignFirstResponder() }
    }

    private var serializedDraft: String {
        ComposerQuote.compose(quote: pendingQuote, body: text)
    }

    private func scheduleDraftSync() {
        guard config.screen == .home || (config.screen == .chat && config.sessionId != nil) else { return }
        draftTask?.cancel()
        draftTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard let self, !Task.isCancelled else { return }
            self.draftTask = nil
            self.onEvent?(.draftChanged(self.serializedDraft))
        }
    }

    private func flushDraft() {
        guard draftTask != nil else { return }
        draftTask?.cancel()
        draftTask = nil
        onEvent?(.draftChanged(serializedDraft))
    }

    func clearDraft(animated: Bool = false) {
        draftTask?.cancel()
        draftTask = nil
        historyIndex = -1
        voiceRecordings = []
        attachments = []
        pendingQuote = nil
        errorText = nil
        setText("", animated: animated)
        renderQuote(animated: animated)
        renderAttachments(animated: animated)
        renderChrome(animated: animated)
    }

    /// Sets (or replaces) the composer's single embedded reply quote while preserving any typed draft.
    @discardableResult
    func insertQuote(_ raw: String, focus wantsFocus: Bool, unique: Bool) -> Bool {
        guard config.screen == .chat, !config.readOnly else { return false }
        guard let normalized = ComposerQuote.normalize(raw) else { return false }
        if unique, pendingQuote == normalized { return false }
        let replacing = pendingQuote != nil
        pendingQuote = normalized
        historyIndex = -1
        renderQuote(animated: true, replacing: replacing)
        if wantsFocus { focus() }
        scheduleDraftSync()
        return true
    }

    func clearQuote(animated: Bool = true) {
        guard pendingQuote != nil else { return }
        pendingQuote = nil
        renderQuote(animated: animated)
        scheduleDraftSync()
    }

    private func renderQuote(animated: Bool, replacing: Bool = false) {
        let show = pendingQuote != nil && config.screen == .chat && !config.readOnly
        let canAnimate = animated && !suppressChromeAnimation && window != nil
        if let quote = pendingQuote, show {
            quotePill.setPreview(ComposerQuote.preview(quote), animated: canAnimate && replacing)
        }
        let changed = show != showsQuotePill
        if changed {
            showsQuotePill = show
            if show {
                UIView.performWithoutAnimation {
                    let m = ComposerMetrics.self
                    let w = field.bounds.width > 0 ? field.bounds.width : max(0, column.width - 2 * m.pad)
                    let frame = CGRect(x: m.quoteInset, y: m.quoteInset, width: max(0, w - 2 * m.quoteInset), height: m.quoteHeight)
                    Self.setUnscaledFrame(quotePill, frame)
                    quotePill.layoutIfNeeded()
                }
            }
            Motion.setVisible(quotePill, visible: show, offsetY: -4, scale: 0.98, animated: canAnimate)
            syncFieldHeight(animated: canAnimate, forceReflow: true)
        } else if !show {
            quotePill.isHidden = true
        }
    }

    static func quoteLines(_ raw: String) -> String {
        ComposerQuote.quoteLines(raw)
    }

    // MARK: Send

    private var canSendNow: Bool {
        !attachments.isEmpty || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func submit(_ mode: String) {
        guard !config.readOnly, !config.sending, config.screen != .none else { return }
        let raw = expandMentions(text.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !raw.isEmpty || !attachments.isEmpty else { return }
        closeComplete()
        mentions = []
        let composed = ComposerQuote.compose(quote: pendingQuote, body: raw)
        let body = Self.appendVoiceRecordings(composed, voiceRecordings)
        voiceRecordings = []
        let atts = attachments.map { IncomingAttachment(id: $0.id, name: $0.attachment.name, mime: $0.attachment.mime, dataBase64: nil) }
        if config.screen == .home {
            config.sending = true
            errorText = nil
            renderChrome()
            onEvent?(.createSession(text: body, attachments: atts))
            return
        }
        onEvent?(.send(text: body, mode: mode == "queue" ? "queue" : "steer", attachments: atts))
        clearDraft(animated: true)
        onEvent?(.draftChanged(""))
    }

    static func appendVoiceRecordings(_ text: String, _ paths: [String]) -> String {
        guard !paths.isEmpty else { return text }
        let block = "<voice-recording>\n" +
            "The message above is a voice transcript and may contain recognition errors. Original recording:\n" +
            paths.joined(separator: "\n") + "\n" +
            "If any part of the transcript is unclear or doesn't make sense, read the audio to check. Don't mention the audio or the transcript in your reply.\n" +
            "</voice-recording>"
        return text.isEmpty ? block : text + "\n\n" + block
    }

    /// "@<name the app shows>" of a member or of an agent picked from the menu goes out as "@<its id>".
    private func expandMentions(_ text: String) -> String {
        var seen = Set<String>()
        let tags = (members + mentions).filter { seen.insert($0.tag).inserted }.sorted { $0.tag.count > $1.tag.count }
        guard !tags.isEmpty, text.contains("@") else { return text }
        let chars = Array(text)
        var out = ""
        var i = 0
        let ends: Set<Character> = [" ", "\n", "\t", ",", "，", ".", "。", ":", "：", ";", "；", "!", "?", "！", "？", ")", "）"]
        while i < chars.count {
            if chars[i] == "@", i == 0 || chars[i - 1].isWhitespace,
               let hit = tags.first(where: { t in
                   let tag = Array(t.tag)
                   guard i + tag.count <= chars.count, Array(chars[i..<(i + tag.count)]) == tag else { return false }
                   return i + tag.count == chars.count || ends.contains(chars[i + tag.count])
               }) {
                out += "@" + hit.id
                i += hit.tag.count
            } else {
                out.append(chars[i])
                i += 1
            }
        }
        return out
    }

    // MARK: Chrome (buttons, error, read only)

    private func renderChrome(animated: Bool = true) {
        let canAnimate = animated && !suppressChromeAnimation && window != nil
        let progressWasShown = showsProgress
        readOnlyLabel.text = config.readOnlyText.isEmpty ? "Read only: from the Antigravity app" : config.readOnlyText
        let errorNow = errorText ?? (config.screen == .home ? config.error : nil)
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
            progressButton.show(count: progress.count, icon: !progress.wide, expanded: progress.expanded)
            let isZh = AppModel.configuredLang == "zh"
            progressButton.accessibilityLabel = progress.count.contains("/")
                ? (isZh ? "进度 " : "Progress ") + progress.count
                : (progress.count.isEmpty ? (isZh ? "最近步骤" : "Recent steps") : progress.count)
            progressButton.accessibilityValue = progress.expanded ? "expanded" : "collapsed"
        }
        if progressShouldShow != showsProgress {
            showsProgress = progressShouldShow
            Motion.setVisible(progressButton, visible: progressShouldShow, offsetY: 0, scale: 0.86, animated: canAnimate)
        } else if !progressShouldShow {
            progressButton.isHidden = true
        }
        let downShouldShow = page.below != nil && agentLook != nil && config.screen == .chat
        if let below = page.below, let look = agentLook, downShouldShow {
            downButton.show(below, look: look)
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

    private enum ActionKind: Equatable { case sending, send, stop, stopping, continueTurn, voice }

    private var actionKind: ActionKind {
        if config.sending { return .sending }
        if canSendNow { return .send }
        if config.screen == .chat, config.working { return page.stopping ? .stopping : .stop }
        if config.screen == .chat, !config.readOnly, page.canContinue { return .continueTurn }
        return .voice
    }

    private var displayedAction: ActionKind?

    private func syncActionButton(animated: Bool = true) {
        let kind = actionKind
        guard displayedAction != kind else { return }
        let canAnimate = animated && displayedAction != nil && !suppressChromeAnimation && window != nil
        displayedAction = kind
        let nextContinue = kind == .continueTurn
        let nextAction = !nextContinue
        let swapped = nextContinue != showsContinue || nextAction != showsAction
        showsContinue = nextContinue
        showsAction = nextAction
        Motion.setVisible(continueButton, visible: nextContinue, offsetY: 0, scale: 0.86, animated: canAnimate)
        Motion.setVisible(actionButton, visible: nextAction, offsetY: 0, scale: 0.86, animated: canAnimate)
        switch kind {
        case .sending: actionButton.show(.spinner(onAccent: true), label: "Sending", animated: canAnimate)
        case .send: actionButton.show(.send, label: "Send", animated: canAnimate)
        case .stop: actionButton.show(.stop, label: "Stop", animated: canAnimate)
        case .stopping: actionButton.show(.spinner(onAccent: false), label: "Stopping", animated: canAnimate)
        case .voice: actionButton.show(.voice, label: "Voice input", animated: canAnimate)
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
        case .stop: onEvent?(.stop)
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
            UIAction(title: "Photos", image: UIImage(systemName: "photo")) { [weak self] _ in self?.onEvent?(.pickPhotos) },
            UIAction(title: "Files", image: UIImage(systemName: "paperclip")) { [weak self] _ in self?.onEvent?(.pickFiles) },
        ]
        if actionKind != .voice, !config.sending {
            items.append(UIAction(title: "Voice input", image: UIImage(systemName: "waveform")) { [weak self] _ in
                self?.startVoice(hold: false, at: nil)
            })
        }
        if config.hasModels, let chip = config.chip {
            let subtitle = chip.effort.isEmpty ? chip.title : chip.title + " " + chip.effort
            let model = UIAction(title: "Model", subtitle: subtitle, image: UIImage(systemName: chip.symbol)) { [weak self] _ in
                guard let self else { return }
                self.onEvent?(.modelPicker(self.panel.frame))
            }
            items.append(UIMenu(options: .displayInline, children: [model]))
        }
        return items
    }

    func showError(_ message: String?, clearAfter seconds: Double = 0) {
        errorClear?.cancel()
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

    func appendAttachments(_ list: [(id: String, attachment: Attachment)]) {
        guard !list.isEmpty else { return }
        showError(nil)
        for entry in list {
            if attachments.count >= ImagePrep.maxAttachments {
                showError("Up to \(ImagePrep.maxAttachments) attachments per message")
                break
            }
            let thumb = entry.attachment.isImage ? UIImage(data: entry.attachment.data)?.preparingThumbnail(of: CGSize(width: 168, height: 168)) : nil
            attachments.append((entry.id, entry.attachment, thumb))
        }
        historyIndex = -1
        renderAttachments()
        syncActionButton()
    }

    /// Images and files from paste or a drop, normalized like the pickers' and staged as draft media.
    func addFiles(_ items: [Attachment]) {
        appendAttachments(items.map { (ChatMediaCache.shared.saveDraft($0), $0) })
    }

    private func renderAttachments(animated: Bool = true) {
        let wasEmpty = attachmentStrip.isHidden
        attachmentStrip.subviews.forEach { $0.removeFromSuperview() }
        attachmentStrip.isHidden = attachments.isEmpty
        var x: CGFloat = 8
        for (index, att) in attachments.enumerated() {
            let tile: UIView
            if let thumb = att.thumb {
                let button = UIButton(type: .custom)
                button.setImage(thumb, for: .normal)
                button.imageView?.contentMode = .scaleAspectFill
                button.frame = CGRect(x: x, y: 4, width: 56, height: 56)
                button.layer.cornerRadius = Corner.block
                button.layer.cornerCurve = .continuous
                button.clipsToBounds = true
                button.backgroundColor = .secondarySystemBackground
                button.accessibilityLabel = att.attachment.name
                button.tag = index
                button.addTarget(self, action: #selector(previewAttachment(_:)), for: .touchUpInside)
                tile = button
            } else {
                let chip = UIView(frame: CGRect(x: x, y: 12, width: 0, height: 40))
                chip.backgroundColor = .secondarySystemBackground
                chip.layer.cornerRadius = Corner.block
                chip.layer.cornerCurve = .continuous
                let icon = UIImageView(image: UIImage(systemName: "paperclip"))
                icon.tintColor = .secondaryLabel
                icon.frame = CGRect(x: 10, y: 12, width: 16, height: 16)
                icon.contentMode = .scaleAspectFit
                let label = UILabel()
                label.text = att.attachment.name
                label.font = .systemFont(ofSize: ComposerMetrics.subFont)
                label.lineBreakMode = .byTruncatingMiddle
                let w = min(120, label.sizeThatFits(CGSize(width: 120, height: 40)).width)
                label.frame = CGRect(x: 32, y: 0, width: w, height: 40)
                chip.addSubview(icon)
                chip.addSubview(label)
                chip.frame.size.width = 32 + w + 30
                tile = chip
            }
            attachmentStrip.addSubview(tile)
            let remove = UIButton(type: .system)
            remove.setImage(UIImage(systemName: "xmark.circle.fill"), for: .normal)
            remove.tintColor = .secondaryLabel
            remove.accessibilityLabel = "Remove \(att.attachment.name)"
            remove.tag = index
            remove.frame = CGRect(x: tile.frame.maxX - 22, y: tile.frame.minY - 4, width: 26, height: 26)
            remove.addTarget(self, action: #selector(removeAttachment(_:)), for: .touchUpInside)
            attachmentStrip.addSubview(remove)
            x = tile.frame.maxX + 8
        }
        attachmentStrip.contentSize = CGSize(width: x, height: 56 + 12)
        relayout(animated: animated && wasEmpty != attachmentStrip.isHidden)
    }

    @objc private func removeAttachment(_ sender: UIButton) {
        guard attachments.indices.contains(sender.tag) else { return }
        attachments.remove(at: sender.tag)
        renderAttachments()
        syncActionButton()
    }

    @objc private func previewAttachment(_ sender: UIButton) {
        let images = attachments.filter { $0.thumb != nil }
        guard attachments.indices.contains(sender.tag) else { return }
        let id = attachments[sender.tag].id
        let index = images.firstIndex { $0.id == id } ?? 0
        onEvent?(.previewImages(urls: images.map { "swarm://draft/\($0.id)" }, index: index))
    }

    /// Paste: images become attachments, everything else is text.
    func pasteImages() -> Bool {
        let board = UIPasteboard.general
        guard board.hasImages, !config.readOnly else { return false }
        let images = board.images ?? []
        guard !images.isEmpty else { return false }
        Task { @MainActor [weak self] in
            var out: [Attachment] = []
            for image in images.prefix(ImagePrep.maxAttachments) {
                guard let data = image.pngData() else { continue }
                let name = ImageCounter.nextName(prefix: "image", ext: "png")
                if let att = await ImagePrep.normalizeAsync(data: data, name: name, mime: "image/png") { out.append(att) }
            }
            self?.addFiles(out)
        }
        return true
    }

    // MARK: History (↑ / ↓ in an empty composer)

    /// True when the key was used.
    func historyKey(up: Bool) -> Bool {
        guard attachments.isEmpty, complete == nil, pendingQuote == nil || historyIndex >= 0 else { return false }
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
            let split = ComposerQuote.splitDraft(value)
            pendingQuote = split.quote
            setText(split.body)
            renderQuote(animated: true)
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
        var next = token
        if let prev = complete, prev.kind == token.kind {
            next.items = prev.items
            next.index = prev.query == token.query ? prev.index : 0
        }
        complete = next
        completeSeq += 1
        let seq = completeSeq
        let session = config.screen == .chat ? config.sessionId : nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            let items: [CompletionMenu.Item]
            switch token.kind {
            case .slash: items = await self.commands(session: session, query: token.query)
            case .mention: items = await self.agents(session: session, query: token.query)
            }
            guard seq == self.completeSeq, var state = self.complete else { return }
            state.items = items
            state.index = min(state.index, max(0, items.count - 1))
            self.complete = state
            self.renderComplete()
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
        let q = query.lowercased()
        var scored: [(Int, [String: Any])] = []
        for c in list {
            guard let name = (c["name"] as? String)?.lowercased() else { continue }
            let desc = (c["description"] as? String ?? "").lowercased()
            let score: Int?
            if q.isEmpty || name == q { score = 0 }
            else if name.hasPrefix(q) { score = 1 }
            else if name.split(whereSeparator: { "-_:".contains($0) }).contains(where: { $0.hasPrefix(q) }) { score = 2 }
            else if q.count >= 2, name.contains(q) { score = 3 }
            else if q.count >= 3, desc.contains(q) { score = 4 }
            else { score = nil }
            if let score { scored.append((score, c)) }
        }
        return scored.enumerated().sorted { ($0.element.0, $0.offset) < ($1.element.0, $1.offset) }.map { pair in
            let c = pair.element.1
            return CompletionMenu.Item(kind: .command(c["name"] as? String ?? ""), title: "/" + (c["name"] as? String ?? ""),
                                       detail: c["description"] as? String ?? "")
        }
    }

    private func renderComplete() {
        guard let complete, !complete.items.isEmpty else {
            layoutCompletion(animated: true)
            return
        }
        completion.set(items: complete.items, active: complete.index)
        layoutCompletion(animated: true)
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
        guard !current.items.isEmpty else { return false }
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

    var hasCompletion: Bool { complete.map { !$0.items.isEmpty } ?? false }

    private func pickComplete(_ index: Int) {
        guard let current = complete, current.items.indices.contains(index) else { closeComplete(); return }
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

    /// Enter while no field has the cursor sends the draft waiting in the composer.
    func handleUnfocusedEnter() -> Bool {
        guard !config.readOnly, config.screen != .none, voice.phase == .idle, HardwareKeyboard.isConnected,
              canSendNow else { return false }
        focus(quiet: true)
        submit("steer")
        return true
    }

    // MARK: Voice

    func toggleVoice() {
        if voice.phase == .idle { startVoice(hold: false, at: nil) } else { _ = handleVoiceEnter() }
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

    private var canStartVoice: Bool {
        (config.screen == .chat || config.screen == .home) && !config.readOnly && !config.sending && voice.phase == .idle && !isHidden
    }

    private func startVoice(hold: Bool, at point: CGPoint?) {
        guard canStartVoice else { return }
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
        voice.text = ""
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
            exitVoice(restore: true)
            onEvent?(.voiceCancel)
            return true
        }
        voice.phase = .finalizing
        voice.finishMode = action
        renderVoice()
        onEvent?(.voiceEnd(mode: action))
        return true
    }

    private func exitVoice(restore: Bool) {
        let restored = voice.preDraft
        voice.phase = .idle
        voice.hold = false
        voice.zone = .send
        voice.finishMode = "send"
        voice.text = ""
        voice.utterances = []
        voice.pointer = nil
        releaseHoldLocks()
        if isFirstResponder { resignFirstResponder() }
        if restore { setText(restored) }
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
        let canAnimate = toggled && !suppressChromeAnimation && window != nil
        voiceActiveRendered = active
        voiceCancel.isHidden = voice.hold
        [voiceCancel, voiceStop, voiceSend].forEach { $0.isEnabled = !finalizing && !voice.hold }
        voiceStop.spinning = finalizing && voice.finishMode == "stop"
        voiceSend.spinning = finalizing && voice.finishMode == "send"
        placeholder.isHidden = active || !text.isEmpty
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
        if toggled || suppressChromeAnimation {
            // Pure in-place crossfade (scale: 1): scaling a full-width bar or editor shifts the
            // buttons and draft inward and snaps them back.
            Motion.setVisible(textView, visible: !active, offsetY: 0, scale: 1, animated: canAnimate)
            Motion.setVisible(voicePreview, visible: active, offsetY: 0, scale: 1, animated: canAnimate)
            Motion.setVisible(toolbar, visible: !active, offsetY: 0, scale: 1, animated: canAnimate)
            Motion.setVisible(voiceBar, visible: active, offsetY: 0, scale: 1, animated: canAnimate)
        }
        syncFieldHeight(animated: canAnimate)
        relayout(animated: canAnimate)
    }

    private func renderVoicePreview() {
        guard voice.phase != .idle else { voicePreview.attributedText = nil; return }
        // Words still being recognized draw like the rest: dictating never changes how the draft looks
        //. The web composer had grayed them.
        let base = bodyAttributes
        let out = NSMutableAttributedString()
        let (confirmed, pending) = splitVoicePreview()
        let hasVoice = !voice.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasVoice {
            out.append(NSAttributedString(string: voice.preDraft, attributes: base))
        } else if voice.phase == .finalizing {
            out.append(NSAttributedString(string: Self.insertVoiceText(voice.preBefore, voice.preAfter, voice.text).text, attributes: base))
        } else {
            if !confirmed.isEmpty {
                let trailing = confirmed.hasSuffix(" ") && !pending.isEmpty ? " " : ""
                out.append(NSAttributedString(string: Self.insertVoiceText(voice.preBefore, "", confirmed).text + trailing, attributes: base))
            } else {
                out.append(NSAttributedString(string: voice.preBefore, attributes: base))
            }
            if !pending.isEmpty {
                let lead = confirmed.isEmpty && Self.needsSpace(voice.preBefore, pending) ? " " : ""
                out.append(NSAttributedString(string: lead + pending, attributes: base))
            }
            if !voice.preAfter.isEmpty {
                let tail = pending.isEmpty ? confirmed.trimmingCharacters(in: .whitespaces) : pending
                out.append(NSAttributedString(string: (Self.needsSpace(tail, voice.preAfter) ? " " : "") + voice.preAfter, attributes: base))
            }
        }
        voicePreview.attributedText = out
        if out.length > 0, voicePreview.bounds.height > 0 {
            voicePreview.scrollRangeToVisible(NSRange(location: out.length - 1, length: 1))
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

    static func needsSpace(_ left: String, _ right: String) -> Bool {
        guard let l = left.last, let r = right.first else { return false }
        let noAfter: Set<Character> = ["(", "[", "{", "\"", "'", "“", "‘", "（", "【", "《", "「", "『"]
        let noBefore: Set<Character> = [".", ",", "!", "?", ";", ":", ")", "]", "}", "\"", "'", "”", "’", "）", "】", "》", "」", "』", "、", "。", "！", "？", "，", "；", "："]
        if l.isWhitespace || noAfter.contains(l) || r.isWhitespace || noBefore.contains(r) { return false }
        if isCJK(l) || isCJK(r) { return false }
        return true
    }

    private static func isCJK(_ c: Character) -> Bool {
        guard let v = c.unicodeScalars.first?.value else { return false }
        return (0x4E00...0x9FFF).contains(v) || (0x3000...0x303F).contains(v) || (0xFF00...0xFFEF).contains(v)
    }

    static func insertVoiceText(_ before: String, _ after: String, _ voiceText: String) -> (text: String, caret: Int) {
        let v = voiceText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !v.isEmpty else { return (before + after, (before as NSString).length) }
        let head = before + (needsSpace(before, v) ? " " : "") + v
        return (head + (needsSpace(v, after) ? " " : "") + after, (head as NSString).length)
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
        case "partial":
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
            voice.phase = .finalizing
            if let mode = msg["mode"] as? String, mode == "send" || mode == "stop" { voice.finishMode = mode }
            renderVoice()
        case "final":
            let ack = { if let id = msg["draftId"] as? String { self.onEvent?(.voiceDelivered(id)) } }
            let finalText = ((msg["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if voice.phase == .idle {
                // A recording that outlived its composer, transcribed from the device's copy.
                if !finalText.isEmpty {
                    if let path = msg["audioPath"] as? String { voiceRecordings.append(path) }
                    setText(Self.insertVoiceText(text, "", finalText).text)
                    scheduleDraftSync()
                }
                ack()
                return
            }
            ack()
            let mode = (msg["mode"] as? String).flatMap { $0 == "send" || $0 == "stop" ? $0 : nil } ?? voice.finishMode
            let pre = voice.preDraft, before = voice.preBefore, after = voice.preAfter
            let editAfter = voice.editAfter
            exitVoice(restore: false)
            if !finalText.isEmpty, let path = msg["audioPath"] as? String { voiceRecordings.append(path) }
            if mode == "send" {
                if finalText.isEmpty { setText(pre); return }
                setText(Self.insertVoiceText(before, after, finalText).text)
                submit("steer")
                return
            }
            let (combined, caret) = finalText.isEmpty ? (pre, (before as NSString).length) : Self.insertVoiceText(before, after, finalText)
            setText(combined)
            if editAfter { focus(caret: caret, quiet: !voice.editByTouch) }
            scheduleDraftSync()
        case "cancelled":
            guard voice.phase != .idle else { return }
            exitVoice(restore: true)
        case "error":
            if voice.phase != .idle { exitVoice(restore: true) }
            showError((msg["message"] as? String) ?? "Voice input failed", clearAfter: 4)
        default:
            break
        }
    }

    private func renderVoiceDrafts() {
        voiceDraftRows.forEach { $0.removeFromSuperview() }
        voiceDraftRows = voiceDrafts.map { d in
            let row = VoiceDraftRow(seconds: d.seconds, state: d.state)
            row.onAction = { [weak self] op in self?.onEvent?(.voiceDraft(id: d.id, op: op)) }
            addSubview(row)
            return row
        }
        relayout()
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
        if !quotePill.isHidden, quotePill.frame.contains(touch.location(in: field)) { return false }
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
            startHaptic.impactOccurred()
            snapHaptic.prepare()
            lightHaptic.prepare()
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
                if next == .cancel { lightHaptic.impactOccurred() } else { snapHaptic.selectionChanged() }
            }
            renderHold()
        case .ended:
            releaseHoldLocks()
            guard voice.phase == .recording, voice.hold else { return }
            let zone = resolveZone(p, previous: voice.zone)
            voice.zone = zone
            voice.editAfter = zone == .stop && UIDevice.current.userInterfaceIdiom.isMac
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

#if targetEnvironment(macCatalyst)
extension ComposerView: UIContextMenuInteractionDelegate {
    func contextMenuInteraction(_ interaction: UIContextMenuInteraction,
                                configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        if actionButton.face == .voice { MacVoiceInputMenu.present() }
        return nil
    }
}
#endif

extension ComposerView: UIDropInteractionDelegate {
    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
        !config.readOnly && config.screen != .none && session.hasItemsConforming(toTypeIdentifiers: ["public.item"])
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
        dropRing.isHidden = false
        return UIDropProposal(operation: .copy)
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) { dropRing.isHidden = true }
    func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) { dropRing.isHidden = true }

    func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
        dropRing.isHidden = true
        let providers = session.items.map(\.itemProvider)
        Task { @MainActor [weak self] in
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
            self?.addFiles(out)
        }
    }
}

import UniformTypeIdentifiers

/// UITextView can defer a long press's target action until the next touch event.
/// Start directly on the deadline, keeping UIKit's gesture state for cancellation
/// of taps. A swipe before the deadline remains the text view's own pan.
@MainActor
private final class ComposerHoldGesture: UIGestureRecognizer {
    var onHold: ((State, CGPoint) -> Void)?
    private var deadline: Task<Void, Never>?
    private var origin = CGPoint.zero
    private var holding = false

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard deadline == nil, !holding, touches.count == 1, let touch = touches.first else {
            cancelHold()
            return
        }
        origin = touch.location(in: nil)
        deadline = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(VoiceZone.holdDuration)) } catch { return }
            guard let self, self.state == .possible, self.view?.window != nil else { return }
            self.state = .began
            guard self.state != .failed, self.state != .cancelled else { return }
            self.holding = true
            self.onHold?(.began, self.origin)
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let p = touches.first?.location(in: nil) else { return }
        if holding {
            state = .changed
            onHold?(.changed, p)
        } else if hypot(p.x - origin.x, p.y - origin.y) > VoiceZone.allowableMovement {
            cancelHold()
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        guard holding, let p = touches.first?.location(in: nil) else { cancelHold(); return }
        holding = false
        state = .ended
        onHold?(.ended, p)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { cancelHold() }

    private func cancelHold() {
        deadline?.cancel()
        state = holding ? .cancelled : .failed
    }

    override func reset() {
        deadline?.cancel()
        deadline = nil
        if holding { onHold?(.cancelled, origin) }
        holding = false
        super.reset()
    }
}

// MARK: - The field

#if targetEnvironment(macCatalyst)
/// Word boundaries from one tokenizer kept for the draft. On every key Catalyst asks for the words around
/// the caret (autocorrection and the text input state), and UIKit's own tokenizer makes a new
/// CFStringTokenizer for each question. For Chinese text each new one loads the MeCab dictionary from disk
/// again, about half of a key's time in a long Chinese draft.
/// This keeps one and gives it the text again after an edit. Its answers match UIKit's: the next or previous
/// edge of a word, as `CFStringTokenizerGoToTokenAtIndex` sees it. Layout directions and the other
/// granularities still go to UIKit.
@MainActor
private final class ComposerTokenizer: UITextInputStringTokenizer {
    private weak var editor: UITextView?
    let system: UITextInputTokenizer
    let words: ComposerWords

    init(_ editor: UITextView, system: UITextInputTokenizer) {
        self.editor = editor
        self.system = system
        self.words = ComposerWords()
        super.init(textInput: editor)
        NotificationCenter.default.addObserver(self, selector: #selector(textEdited),
            name: NSTextStorage.willProcessEditingNotification, object: editor.textStorage)
    }

    @objc private func textEdited() {
        words.stale = true
    }

    /// The caret's offset when the question is about words in the order of the text, and the text is not
    /// in the middle of an edit.
    private func offset(_ p: UITextPosition, _ unit: UITextGranularity, _ d: UITextDirection) -> Int? {
        guard unit == .word, d.rawValue <= UITextStorageDirection.backward.rawValue, let editor,
              editor.textStorage.editedMask.isEmpty else { return nil }
        if words.stale { words.set(editor.textStorage.string) }
        return editor.offset(from: editor.beginningOfDocument, to: p)
    }

    override func position(from p: UITextPosition, toBoundary unit: UITextGranularity,
                           inDirection d: UITextDirection) -> UITextPosition? {
        guard let off = offset(p, unit, d), let editor else {
            return system.position(from: p, toBoundary: unit, inDirection: d)
        }
        let forward = d.rawValue == UITextStorageDirection.forward.rawValue
        return (forward ? words.forward(off) : words.backward(off))
            .flatMap { editor.position(from: editor.beginningOfDocument, offset: $0) }
    }

    override func rangeEnclosingPosition(_ p: UITextPosition, with unit: UITextGranularity,
                                         inDirection d: UITextDirection) -> UITextRange? {
        guard let off = offset(p, unit, d), let editor else {
            return system.rangeEnclosingPosition(p, with: unit, inDirection: d)
        }
        let forward = d.rawValue == UITextStorageDirection.forward.rawValue
        guard let r = forward ? words.enclosingForward(off) : words.enclosingBackward(off),
              let start = editor.position(from: editor.beginningOfDocument, offset: r.location),
              let end = editor.position(from: start, offset: r.length) else { return nil }
        return editor.textRange(from: start, to: end)
    }

    override func isPosition(_ p: UITextPosition, atBoundary unit: UITextGranularity, inDirection d: UITextDirection) -> Bool {
        system.isPosition(p, atBoundary: unit, inDirection: d)
    }

    override func isPosition(_ p: UITextPosition, withinTextUnit unit: UITextGranularity, inDirection d: UITextDirection) -> Bool {
        system.isPosition(p, withinTextUnit: unit, inDirection: d)
    }
}
#endif

@MainActor
final class ComposerTextView: UITextView {
#if targetEnvironment(macCatalyst)
    private var wordTokenizer: ComposerTokenizer?
    override var tokenizer: UITextInputTokenizer {
        let system = super.tokenizer
        guard window != nil else { return system }
        if let wordTokenizer, wordTokenizer.system === system { return wordTokenizer }
        let next = ComposerTokenizer(self, system: system)
        wordTokenizer = next
        return next
    }
#endif
    weak var owner: ComposerView?

    override var contentSize: CGSize {
        didSet {
            if oldValue.height != contentSize.height { owner?.syncFieldHeight(animated: true) }
        }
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
#if targetEnvironment(macCatalyst)
        if action == #selector(sendOrPick) { return isFirstResponder && markedTextRange == nil }
#endif
        if action == #selector(paste(_:)), UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override var keyCommands: [UIKeyCommand]? {
        var list = super.keyCommands ?? []
#if targetEnvironment(macCatalyst)
        // Catalyst can route Return to the text system before pressesBegan.
        // Leave Shift-Return and an input method's candidate selection to it.
        if markedTextRange == nil {
            let send = UIKeyCommand(input: "\r", modifierFlags: [], action: #selector(sendOrPick))
            send.wantsPriorityOverSystemBehavior = true
            list.append(send)
        }
#endif
        let queue = UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(queueDraft))
        queue.wantsPriorityOverSystemBehavior = true
        list.append(queue)
        let esc = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(escape))
        esc.wantsPriorityOverSystemBehavior = true
        list.append(esc)
        if owner?.hasCompletion == true {
            let keys: [(String, UIKeyModifierFlags)] = [(UIKeyCommand.inputDownArrow, []), (UIKeyCommand.inputUpArrow, []),
                                                       ("n", .control), ("p", .control), ("\t", [])]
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
#if targetEnvironment(macCatalyst)
        // The command can run after Shift or ⌘ is already up: go by the keys held on the press itself.
        switch ReturnPress.held {
        case .lineBreak: insertText("\n"); return
        case .queue: owner?.submit("queue"); return
        case .send: break
        }
#endif
        if owner?.hasCompletion == true { _ = owner?.completeKey(.pick) }
        else { owner?.submit("steer") }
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
        switch cmd.input {
        case UIKeyCommand.inputDownArrow, "n": _ = owner?.completeKey(.down)
        case UIKeyCommand.inputUpArrow, "p": _ = owner?.completeKey(.up)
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
            if owner?.historyKey(up: true) == true { return }
        case .keyboardDownArrow where mods.isEmpty:
            if owner?.historyKey(up: false) == true { return }
        default:
            break
        }
        super.pressesBegan(presses, with: event)
    }
}

// MARK: - Toolbar pieces

/// The single action at the toolbar's right end: Send, Stop, the waveform, or a spinner.
@MainActor
final class ComposerActionButton: UIControl {
    enum Face: Equatable { case send, stop, voice, spinner(onAccent: Bool) }
    /// A glyph on a `.label` circle. Not `.systemBackground`: on the glass panel that resolved to the
    /// circle's own color, so Stop showed an empty circle in dark mode.
    static let onLabel = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }
    private let circle = UIView()
    private let icon = UIImageView()
    private var spinner: SpinnerContainerView?
    private(set) var face: Face?

    override init(frame: CGRect) {
        super.init(frame: frame)
        circle.isUserInteractionEnabled = false
        circle.layer.cornerCurve = .continuous
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        addSubview(circle)
        addSubview(icon)
        isAccessibilityElement = true
        accessibilityTraits = .button
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func show(_ next: Face, label: String, animated: Bool = true) {
        accessibilityLabel = label
        guard next != face else { return }
        let old = face
        face = next
        spinner?.removeFromSuperview()
        spinner = nil
        let targetBg: UIColor
        let targetImage: UIImage?
        let targetTint: UIColor
        switch next {
        case .send:
            targetBg = .tintColor
            targetImage = UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
            targetTint = .white
        case .stop:
            targetBg = .label
            targetImage = UIImage(systemName: "stop.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
            targetTint = Self.onLabel
        case .voice:
            targetBg = ComposerFill.control
            targetImage = UIImage(systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium))
            targetTint = .label
        case .spinner(let onAccent):
            targetBg = onAccent ? .tintColor : .label
            targetImage = nil
            targetTint = onAccent ? .white : Self.onLabel
            let s = SpinnerContainerView(frame: .zero)
            s.indicator.color = targetTint
            addSubview(s)
            spinner = s
        }
        icon.image = targetImage
        icon.tintColor = targetTint
        let shouldAnimate = animated && old != nil && !UIAccessibility.isReduceMotionEnabled
        if shouldAnimate {
            Motion.springAnimate(duration: 0.24, damping: 0.84) {
                self.circle.backgroundColor = targetBg
            }
            if case .spinner = next {} else {
                icon.alpha = 0
                icon.transform = CGAffineTransform(translationX: 0, y: 5).scaledBy(x: 0.65, y: 0.65)
                Motion.springAnimate(duration: 0.28, damping: 0.72) {
                    self.icon.alpha = 1
                    self.icon.transform = .identity
                }
            }
        } else {
            circle.backgroundColor = targetBg
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let b = ComposerMetrics.button
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        circle.bounds = CGRect(x: 0, y: 0, width: b, height: b)
        circle.center = center
        circle.layer.cornerRadius = b / 2
        icon.bounds = circle.bounds
        icon.center = center
        spinner?.frame = CGRect(x: center.x - b / 2, y: center.y - b / 2, width: b, height: b)
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(circle, pressed: isHighlighted, scale: 0.88, dimAlpha: 0.85)
            Motion.pressScale(icon, pressed: isHighlighted, scale: 0.88)
        }
    }
}

/// The progress and recent steps button: one fixed gray capsule (`ComposerMetrics.progress`) with the
/// checklist and the tally centred side by side, or the tally alone for double-digit totals. Laid out
/// by hand: a `UIButton.Configuration` squeezed into the fixed frame drew the "1" over the checklist
///.
final class ProgressCapsule: UIControl {
    private let fill = UIView()
    private let icon = UIImageView()
    private let label = UILabel()
    static let gap: CGFloat = 4

    override init(frame: CGRect) {
        super.init(frame: frame)
        fill.isUserInteractionEnabled = false
        fill.backgroundColor = ComposerFill.control
        fill.layer.cornerCurve = .continuous
        icon.image = UIImage(systemName: "checklist", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15))
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        label.font = .monospacedDigitSystemFont(ofSize: ComposerMetrics.uiFont, weight: .medium)
        label.isUserInteractionEnabled = false
        [fill, icon, label].forEach(addSubview)
        isAccessibilityElement = true
        accessibilityTraits = .button
        tint(expanded: false)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func show(count: String, icon showIcon: Bool, expanded: Bool) {
        let changed = label.text != count || icon.isHidden == showIcon
        label.text = count
        label.isHidden = count.isEmpty
        icon.isHidden = !showIcon
        tint(expanded: expanded)
        if changed { setNeedsLayout() }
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
        label.frame = CGRect(x: x, y: ((bounds.height - text.height) / 2).rounded(), width: text.width, height: text.height)
    }
}

/// A round button in the recording bar.
@MainActor
final class ComposerRoundButton: UIControl {
    private let circle = UIView()
    private let icon = UIImageView()
    private var spinner: SpinnerContainerView?
    var fill: UIColor = ComposerFill.control { didSet { circle.backgroundColor = fill } }
    override var tintColor: UIColor! { didSet { icon.tintColor = tintColor } }
    var spinning = false {
        didSet {
            guard spinning != oldValue else { return }
            spinner?.removeFromSuperview()
            spinner = nil
            icon.isHidden = spinning
            if spinning {
                let s = SpinnerContainerView(frame: .zero)
                s.indicator.color = icon.tintColor ?? .label
                addSubview(s)
                spinner = s
                setNeedsLayout()
            }
        }
    }

    init(symbol: String, size: CGFloat, weight: UIImage.SymbolWeight = .semibold) {
        super.init(frame: .zero)
        circle.isUserInteractionEnabled = false
        circle.backgroundColor = fill
        icon.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: weight))
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        addSubview(circle)
        addSubview(icon)
        isAccessibilityElement = true
        accessibilityTraits = .button
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        circle.bounds = bounds
        circle.center = center
        circle.layer.cornerRadius = bounds.width / 2
        icon.bounds = bounds
        icon.center = center
        spinner?.frame = bounds
    }

    override var isEnabled: Bool {
        didSet { if !spinning { circle.alpha = isEnabled ? 1 : 0.38; icon.alpha = isEnabled ? 1 : 0.38 } }
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(circle, pressed: isHighlighted, scale: 0.88, dimAlpha: 0.85)
            Motion.pressScale(icon, pressed: isHighlighted, scale: 0.88)
        }
    }
}

/// The model chip beside +: engine logo, the model with its generation, its effort, a dot when the
/// plan ran out. The effort shortens, then goes, before the name gives way (DESIGN.md "Model chip").
@MainActor
final class ModelChipButton: UIControl {
    private let brand = UIImageView()
    private let title = UILabel()
    private let effort = UILabel()
    private let dot = UIView()

    var chip: ModelChip? {
        didSet {
            guard chip != oldValue else { return }
            isHidden = chip == nil
            guard let chip else { return }
            let name = chip.symbol == "asterisk" ? "brand-claude" : chip.symbol == "terminal" ? "brand-openai" : "brand-antigravity"
            brand.image = UIImage(named: name)?.withRenderingMode(.alwaysTemplate)
            title.text = Self.shortTitle(chip.title)
            dot.isHidden = !chip.warn
            accessibilityValue = chip.effort.isEmpty ? chip.title : chip.title + " " + chip.effort
            setNeedsLayout()
        }
    }

    static func shortTitle(_ raw: String) -> String {
        var t = raw.replacingOccurrences(of: "^Claude ", with: "", options: [.regularExpression, .caseInsensitive])
        if let r = t.range(of: "^(?:GPT[- ]|Gemini )(\\d+(?:\\.\\d+)?) (.+)$", options: [.regularExpression, .caseInsensitive]) {
            let parts = t[r].split(separator: " ", maxSplits: 1)
            if parts.count == 2 {
                let version = parts[0].replacingOccurrences(of: "^(GPT[- ]|Gemini)", with: "", options: [.regularExpression, .caseInsensitive])
                let rest = String(parts[1])
                let v = version.isEmpty ? String(rest.split(separator: " ").first ?? "") : version
                let name = version.isEmpty ? rest.split(separator: " ").dropFirst().joined(separator: " ") : rest
                t = name + " " + v
            }
        }
        if let r = t.range(of: "^Orchestrator \\(?([^()]+)\\)?$", options: .regularExpression) {
            t = "Orch. " + t[r].replacingOccurrences(of: "^Orchestrator \\(?", with: "", options: .regularExpression)
                .replacingOccurrences(of: "\\)$", with: "", options: .regularExpression)
        }
        return t
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        brand.tintColor = .label
        brand.contentMode = .scaleAspectFit
        title.font = .systemFont(ofSize: ComposerMetrics.uiFont, weight: .medium)
        title.textColor = .label
        effort.font = .systemFont(ofSize: ComposerMetrics.uiFont)
        effort.textColor = .secondaryLabel
        dot.backgroundColor = .systemOrange
        dot.layer.cornerRadius = 3.5
        [brand, title, effort, dot].forEach { $0.isUserInteractionEnabled = false; addSubview($0) }
        isAccessibilityElement = true
        accessibilityTraits = .button
        isHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let chip else { return }
        let pad: CGFloat = 5
        let gap: CGFloat = 4
        let b = ComposerMetrics.brand
        let available = bounds.width - 2 * pad
        title.font = .systemFont(ofSize: ComposerMetrics.uiFont, weight: .medium)
        let titleW = ceil(title.sizeThatFits(.zero).width)
        let dotW: CGFloat = chip.warn ? 7 + gap : 0
        var showBrand = true
        var effortText = chip.effort
        func effortWidth() -> CGFloat {
            effortText.isEmpty ? 0 : ceil((effortText as NSString).size(withAttributes: [.font: effort.font!]).width) + gap
        }
        var total = b + gap + titleW + effortWidth() + dotW
        if total > available, !effortText.isEmpty {
            effortText = ["Medium": "Med", "Persistent": "Persist"][effortText] ?? effortText
            total = b + gap + titleW + effortWidth() + dotW
        }
        if total > available { effortText = ""; total = b + gap + titleW + dotW }
        if total > available { showBrand = false; total = titleW + dotW }
        var tw = titleW
        if total > available {
            let scale = max(10 / ComposerMetrics.uiFont, (available - dotW) / max(1, titleW))
            title.font = .systemFont(ofSize: ComposerMetrics.uiFont * scale, weight: .medium)
            tw = max(0, available - dotW)
        }
        effort.text = effortText
        effort.isHidden = effortText.isEmpty
        brand.isHidden = !showBrand
        var x = pad
        let mid = bounds.height / 2
        if showBrand {
            brand.frame = CGRect(x: x, y: mid - b / 2, width: b, height: b)
            x += b + gap
        }
        title.frame = CGRect(x: x, y: 0, width: tw, height: bounds.height)
        x += tw
        if !effort.isHidden {
            let ew = effortWidth() - gap
            effort.frame = CGRect(x: x + gap, y: 0, width: ew, height: bounds.height)
            x += gap + ew
        }
        dot.frame = CGRect(x: x + gap, y: mid - 3.5, width: 7, height: 7)
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(self, pressed: isHighlighted, scale: 0.94, dimAlpha: 0.72)
        }
    }
}

/// The live level while recording: 24 bars, louder in the middle, rippling out from the centre.
@MainActor
final class VoiceWaveView: UIView {
    static let bars = 24
    private var levels = [CGFloat](repeating: 0.08, count: bars)
    private var barViews: [UIView] = []
    private static let weights: [CGFloat] = (0..<bars).map { i in
        let norm = (CGFloat(i) - CGFloat(bars - 1) / 2) / (CGFloat(bars - 1) / 2)
        return 0.42 + 0.58 * cos(norm * .pi * 0.48)
    }
    var tint: UIColor = .label { didSet { barViews.forEach { $0.backgroundColor = tint } } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        barViews = (0..<Self.bars).map { _ in
            let v = UIView()
            v.backgroundColor = tint
            v.isUserInteractionEnabled = false
            addSubview(v)
            return v
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func reset() {
        levels = [CGFloat](repeating: 0.06, count: Self.bars)
        setNeedsLayout()
    }

    func push(_ level: CGFloat) {
        let mid = Self.bars / 2
        var next = levels
        for i in 0..<(mid - 1) { next[i] = next[i + 1] }
        for i in stride(from: Self.bars - 1, to: mid, by: -1) { next[i] = next[i - 1] }
        let live = max(0.06, min(1, level))
        next[mid - 1] = live
        next[mid] = live
        levels = next
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let barW: CGFloat = 3
        let gap: CGFloat = 3
        let total = CGFloat(Self.bars) * barW + CGFloat(Self.bars - 1) * gap
        var x = (bounds.width - total) / 2
        let maxH = min(24, bounds.height - 8)
        for (i, v) in barViews.enumerated() {
            let weighted = max(0.14, min(1, 0.14 + levels[i] * 0.86 * Self.weights[i]))
            let h = max(3, maxH * weighted)
            v.frame = CGRect(x: x, y: (bounds.height - h) / 2, width: barW, height: h)
            v.layer.cornerRadius = barW / 2
            x += barW + gap
        }
    }
}

/// A recording kept on the device without text yet: transcribing, or waiting for a retry.
@MainActor
final class VoiceDraftRow: UIVisualEffectView {
    var onAction: ((String) -> Void)?
    private let stack = UIStackView()

    init(seconds: Int, state: String) {
        super.init(effect: UIGlassEffect(style: .regular))
        cornerConfiguration = .capsule()
        clipsToBounds = true
        stack.axis = .horizontal
        stack.alignment = .center
        stack.spacing = 8
        let icon = UIImageView(image: UIImage(systemName: "waveform"))
        icon.tintColor = .label
        let label = UILabel()
        label.font = .monospacedDigitSystemFont(ofSize: ComposerMetrics.subFont, weight: .regular)
        label.text = String(format: "Recording %d:%02d", seconds / 60, seconds % 60)
        stack.addArrangedSubview(icon)
        stack.addArrangedSubview(label)
        let busy = state == "transcribing"
        if busy || state == "failed" {
            let status = UILabel()
            status.font = .systemFont(ofSize: ComposerMetrics.subFont)
            status.textColor = .tertiaryLabel
            status.text = busy ? "Transcribing" : "Not transcribed"
            if busy {
                let spinner = SpinnerContainerView(frame: .zero)
                spinner.widthAnchor.constraint(equalToConstant: 20).isActive = true
                stack.addArrangedSubview(spinner)
            }
            stack.addArrangedSubview(status)
        }
        if !busy { stack.addArrangedSubview(button("arrow.clockwise", label: "Transcribe recording", op: "transcribe")) }
        stack.addArrangedSubview(button("xmark", label: "Discard recording", op: "discard"))
        contentView.addSubview(stack)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func button(_ symbol: String, label: String, op: String) -> UIButton {
        let b = UIButton(type: .system, primaryAction: UIAction { [weak self] _ in self?.onAction?(op) })
        b.setImage(UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)), for: .normal)
        b.tintColor = .secondaryLabel
        b.accessibilityLabel = label
        b.widthAnchor.constraint(equalToConstant: 34).isActive = true
        b.heightAnchor.constraint(equalToConstant: 34).isActive = true
        return b
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        let w = stack.systemLayoutSizeFitting(CGSize(width: 0, height: 40)).width
        return CGSize(width: min(size.width, w + 18), height: 40)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        stack.frame = CGRect(x: 14, y: 0, width: bounds.width - 18, height: bounds.height)
    }
}

/// The / and @ menu above the panel.
@MainActor
final class CompletionMenu: UIVisualEffectView {
    struct Item {
        enum Kind {
            case command(String)
            case agent(name: String, session: String?, look: Look)
        }
        var kind: Kind
        var title: String
        var detail: String
    }

    var onPick: ((Int) -> Void)?
    var onHover: ((Int) -> Void)?
    private let scroll = UIScrollView()
    private var rows: [UIControl] = []
    private var active = 0
    private static let rowHeight: CGFloat = 38

    init() {
        super.init(effect: UIGlassEffect(style: .regular))
        cornerConfiguration = .corners(radius: .fixed(Corner.card))
        clipsToBounds = true
        scroll.showsVerticalScrollIndicator = false
        contentView.addSubview(scroll)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    var contentHeight: CGFloat { CGFloat(rows.count) * Self.rowHeight + 10 }

    func set(items: [Item], active index: Int) {
        rows.forEach { $0.removeFromSuperview() }
        rows = items.enumerated().map { i, item in
            let row = UIControl()
            row.layer.cornerRadius = Corner.row
            row.layer.cornerCurve = .continuous
            row.isAccessibilityElement = true
            row.accessibilityLabel = item.detail.isEmpty ? item.title : item.title + ", " + item.detail
            row.accessibilityTraits = .button
            let icon = UIImageView()
            icon.contentMode = .center
            switch item.kind {
            case .command:
                icon.image = UIImage(systemName: "bolt", withConfiguration: UIImage.SymbolConfiguration(pointSize: 14))
                icon.tintColor = .secondaryLabel
            case .agent(_, _, let look):
                icon.image = AgentMarkImage.image(look, size: 20)
            }
            let title = UILabel()
            title.text = item.title
            title.font = .systemFont(ofSize: ComposerMetrics.uiFont, weight: .semibold)
            let detail = UILabel()
            detail.text = item.detail
            detail.font = .systemFont(ofSize: ComposerMetrics.subFont)
            detail.textColor = .secondaryLabel
            [icon, title, detail].forEach { $0.isUserInteractionEnabled = false; row.addSubview($0) }
            row.tag = i
            row.addTarget(self, action: #selector(tapped(_:)), for: .touchUpInside)
            row.addInteraction(UIPointerInteraction(delegate: nil))
            row.addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(hovered(_:))))
            scroll.addSubview(row)
            return row
        }
        setActive(index)
        setNeedsLayout()
    }

    func setActive(_ index: Int) {
        active = index
        for (i, row) in rows.enumerated() {
            row.backgroundColor = i == index ? UIColor.tintColor.withAlphaComponent(0.14) : .clear
        }
        scrollToActive()
    }

    func scrollToActive() {
        guard rows.indices.contains(active) else { return }
        scroll.scrollRectToVisible(rows[active].frame, animated: false)
    }

    @objc private func tapped(_ sender: UIControl) { onPick?(sender.tag) }

    @objc private func hovered(_ g: UIHoverGestureRecognizer) {
        guard let row = g.view as? UIControl, g.state == .began || g.state == .changed, row.tag != active else { return }
        onHover?(row.tag)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds.insetBy(dx: 5, dy: 5)
        let w = scroll.bounds.width
        for (i, row) in rows.enumerated() {
            row.frame = CGRect(x: 0, y: CGFloat(i) * Self.rowHeight, width: w, height: Self.rowHeight)
            guard row.subviews.count == 3, let icon = row.subviews[0] as? UIImageView,
                  let title = row.subviews[1] as? UILabel, let detail = row.subviews[2] as? UILabel else { continue }
            icon.frame = CGRect(x: 10, y: 0, width: 20, height: Self.rowHeight)
            let tw = min(ceil(title.sizeThatFits(.zero).width), (w - 48) * 0.6)
            title.frame = CGRect(x: 38, y: 0, width: tw, height: Self.rowHeight)
            detail.frame = CGRect(x: 38 + tw + 8, y: 0, width: max(0, w - 38 - tw - 8 - 10), height: Self.rowHeight)
        }
        scroll.contentSize = CGSize(width: w, height: CGFloat(rows.count) * Self.rowHeight)
    }
}

/// Embedded single-line reply quote pill nested inside the top of `ComposerView.field`
/// (DESIGN.md "Composer"): `[↩] <truncated excerpt> [×]`, concentric with `field`.
@MainActor
private final class ComposerQuotePill: UIView {
    var onDismiss: (() -> Void)?

    private let icon = UIImageView()
    private let label = UILabel()
    private let dismissButton = UIButton(type: .system)

    override init(frame: CGRect) {
        super.init(frame: frame)
        let m = ComposerMetrics.self
        backgroundColor = ComposerFill.quote
        layer.cornerRadius = m.quoteRadius
        layer.cornerCurve = .continuous
        layer.borderWidth = 1 / max(1, UIScreen.main.scale)
        accessibilityIdentifier = "composer-quote-pill"

        icon.image = UIImage(systemName: "arrowshape.turn.up.left",
                             withConfiguration: UIImage.SymbolConfiguration(pointSize: m.quoteIcon, weight: .medium))
        icon.tintColor = .secondaryLabel
        icon.contentMode = .scaleAspectFit
        icon.isUserInteractionEnabled = false
        addSubview(icon)

        label.font = .systemFont(ofSize: m.subFont)
        label.textColor = ComposerFill.quoteInk
        label.numberOfLines = 1
        label.lineBreakMode = .byTruncatingTail
        label.isUserInteractionEnabled = false
        addSubview(label)

#if targetEnvironment(macCatalyst)
        dismissButton.preferredBehavioralStyle = .pad
#endif
        dismissButton.setImage(UIImage(systemName: "xmark",
                                       withConfiguration: UIImage.SymbolConfiguration(pointSize: m.quoteDismiss, weight: .semibold)),
                               for: .normal)
        dismissButton.tintColor = .tertiaryLabel
        dismissButton.accessibilityLabel = "Remove quote"
        dismissButton.accessibilityIdentifier = "composer-quote-dismiss"
        dismissButton.addTarget(self, action: #selector(dismissTapped), for: .touchUpInside)
        dismissButton.addTarget(self, action: #selector(dismissDown), for: [.touchDown, .touchDragEnter])
        dismissButton.addTarget(self, action: #selector(dismissUp), for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit])
        addSubview(dismissButton)

        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: ComposerQuotePill, _) in
            view.applySurface()
        }
        applySurface()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func setPreview(_ text: String, animated: Bool) {
        guard label.text != text else { return }
        if animated, !UIAccessibility.isReduceMotionEnabled {
            UIView.transition(with: label, duration: Motion.quickTime, options: [.transitionCrossDissolve, .allowUserInteraction]) {
                self.label.text = text
            }
        } else {
            label.text = text
        }
    }

    private func applySurface() {
        let isDark = traitCollection.userInterfaceStyle == .dark
        layer.borderColor = ComposerFill.quoteBorder.resolvedColor(with: traitCollection).cgColor
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = isDark ? 0 : 0.045
        layer.shadowRadius = 2
        layer.shadowOffset = CGSize(width: 0, height: 1)
    }

    @objc private func dismissTapped() { onDismiss?() }
    @objc private func dismissDown() { Motion.pressScale(dismissButton, pressed: true, scale: 0.86) }
    @objc private func dismissUp() { Motion.pressScale(dismissButton, pressed: false) }

    override func layoutSubviews() {
        super.layoutSubviews()
        let h = bounds.height
        let w = bounds.width
        let lead: CGFloat = ComposerMetrics.isPhone ? 12 : 10
        let iconSide: CGFloat = ComposerMetrics.quoteIcon + 2
        icon.frame = CGRect(x: lead, y: (h - iconSide) / 2, width: iconSide, height: iconSide)
        let dismissX = max(0, w - h)
        dismissButton.bounds = CGRect(x: 0, y: 0, width: h, height: h)
        dismissButton.center = CGPoint(x: dismissX + h / 2, y: h / 2)
        let labelX = icon.frame.maxX + 8
        label.frame = CGRect(x: labelX, y: 0, width: max(0, dismissX - labelX - 2), height: h)
    }
}
