import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Inline Voice Input Controller (shared by text-selection and region Reply capsules)

/// Lightweight voice dictation session owned by an inline `Reply` capsule, backed by the same
/// `VoiceInputController` / Volcengine ASR pipeline as the main composer.
@Observable @MainActor
final class InlineVoiceSession {
    enum Phase: Equatable {
        case idle
        case recording
        case finalizing
    }

    var phase: Phase = .idle {
        didSet {
            if phase != oldValue {
                onPhaseChanged?(phase)
            }
        }
    }
    private(set) var finishMode = "stop"
    var errorMessage: String?
    private(set) var listeningLabel = "Preparing microphone…"

    @ObservationIgnored var apiProvider: (() -> API?)?
    @ObservationIgnored var sessionIDProvider: (() -> String?)?
    @ObservationIgnored var onWillStart: (() -> Void)?
    @ObservationIgnored var onPhaseChanged: ((Phase) -> Void)?
    @ObservationIgnored var onTextUpdate: ((String) -> Void)?
    @ObservationIgnored var onCommitFinal: ((String) -> Void)?

    @ObservationIgnored private nonisolated(unsafe) var controller: VoiceInputController?
    @ObservationIgnored private var preText = ""
    @ObservationIgnored private var clearErrorTask: Task<Void, Never>?

    var isActive: Bool { phase != .idle }

    deinit {
        clearErrorTask?.cancel()
        if let ctrl = controller {
            Task { @MainActor in
                ctrl.cancel()
            }
        }
    }

    func clearError() {
        clearErrorTask?.cancel()
        clearErrorTask = nil
        errorMessage = nil
    }

    func toggle(currentText: String) {
        switch phase {
        case .idle:
            start(currentText: currentText)
        case .recording:
            stop(commitOnFinal: false)
        case .finalizing:
            break
        }
    }

    func start(currentText: String) {
        guard phase == .idle else { return }
        onWillStart?()
        clearError()
        preText = currentText
        finishMode = "stop"
        listeningLabel = "Preparing microphone…"
        phase = .recording
        Haptics.selection()
        ensureController().start(sessionId: sessionIDProvider?())
    }

    func stop(commitOnFinal: Bool) {
        guard phase == .recording else { return }
        finishMode = commitOnFinal ? "send" : "stop"
        phase = .finalizing
        controller?.finish(mode: commitOnFinal ? .send : .stop)
    }

    func cancel() {
        let wasActive = phase != .idle
        phase = .idle
        clearError()
        controller?.cancel()
        if wasActive {
            onTextUpdate?(preText)
        }
    }

    private func ensureController() -> VoiceInputController {
        if let existing = controller { return existing }
        let ctrl = VoiceInputController(
            apiProvider: { [weak self] in self?.apiProvider?() },
            ephemeral: true,
            deliver: { [weak self] msg in
                self?.handleEvent(msg)
            }
        )
        controller = ctrl
        return ctrl
    }

    func handleEvent(_ msg: [String: Any]) {
        switch msg["kind"] as? String {
        case "preparing":
            listeningLabel = msg["text"] as? String ?? "Preparing microphone…"
        case "ready":
            listeningLabel = "Listening…"
        case "partial":
            guard phase != .idle else { return }
            let partial = (msg["text"] as? String) ?? ""
            let combined = partial.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? preText
                : ComposerTextHelpers.insertVoiceText(preText, "", partial).text
            onTextUpdate?(combined)
        case "finalizing":
            guard phase != .idle else { return }
            phase = .finalizing
        case "final":
            if let draftId = msg["draftId"] as? String {
                VoiceDrafts.shared.delivered(draftId)
            }
            let wasActive = phase != .idle
            phase = .idle
            guard wasActive else { return }
            let finalText = ((msg["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let mode = (msg["mode"] as? String) ?? finishMode
            let combined = finalText.isEmpty
                ? preText
                : ComposerTextHelpers.insertVoiceText(preText, "", finalText).text
            onTextUpdate?(combined)
            if mode == "send" {
                onCommitFinal?(combined)
            }
        case "cancelled":
            let wasActive = phase != .idle
            phase = .idle
            if wasActive {
                onTextUpdate?(preText)
            }
        case "error":
            let wasActive = phase != .idle
            phase = .idle
            let rawErr = ((msg["message"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            errorMessage = rawErr.isEmpty ? "Voice input failed" : rawErr
            clearErrorTask?.cancel()
            clearErrorTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(3.5))
                guard !Task.isCancelled else { return }
                self?.errorMessage = nil
            }
            Haptics.error()
            if wasActive {
                onTextUpdate?(preText)
            }
        default:
            break
        }
    }
}

// MARK: - Inline Reply Voice Routing Handle

/// Lightweight routing handle registered by a visible `InlineReplyAnchor` or
/// `FloatingRegionNoteBar` so window-level dictation shortcuts (`⌘D`, hold-Spacebar,
/// Return/Escape while recording) drive the visible `Reply` capsule instead of the bottom composer.
@MainActor
final class InlineReplyVoiceHandle {
    enum Surface: Equatable, Sendable {
        case mainChat
        case pane
        case modalSheet
    }

    let id = UUID()
    var surface: Surface
    var isFocused: () -> Bool
    let voice: InlineVoiceSession
    var toggleVoice: () -> Void
    var startVoice: () -> Void

    func isRecording() -> Bool { voice.phase == .recording }
    func isActive() -> Bool { voice.isActive }
    func stopVoice(_ commitOnFinal: Bool) { voice.stop(commitOnFinal: commitOnFinal) }
    func cancelVoice() { voice.cancel() }

    init(
        surface: Surface = .pane,
        isFocused: @escaping () -> Bool = { false },
        voice: InlineVoiceSession,
        toggleVoice: @escaping () -> Void,
        startVoice: @escaping () -> Void
    ) {
        self.surface = surface
        self.isFocused = isFocused
        self.voice = voice
        self.toggleVoice = toggleVoice
        self.startVoice = startVoice
    }
}

// MARK: - Unified Claude Duet Liquid Glass `Reply` Capsule

/// Native macOS/iOS 27 Liquid Glass `Reply` capsule floating directly above a text or region
/// selection: immediately ready for typing (while keeping `⌘C` copy of the underlying selection
/// intact), paired on the right with only a monochrome microphone button and a circular upward
/// arrow submit button.
struct InlineReplyBar: View {
    @Binding var text: String
    let selectionText: String
    let focusToken: String
    var autoFocus: Bool = true
    var isTouch: Bool = false
    var maxHeight: CGFloat = InlineReplyLayout.iosMaxHeight
    var voice: InlineVoiceSession
    let onCopySelection: () -> Void
    let onSubmit: () -> Void
    let onCancel: () -> Void
    var onWillFocus: (() -> Void)? = nil
    var onFocusChanged: ((Bool) -> Void)? = nil
    var onHeightChanged: ((CGFloat) -> Void)? = nil

    @State private var hasMarkedText = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var hasText: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var barHeight: CGFloat {
        isTouch ? InlineReplyLayout.touchHeight : InlineReplyLayout.macHeight
    }

    private var submitSize: CGFloat {
        isTouch ? 28 : 26
    }

    private var micSize: CGFloat {
        isTouch ? 30 : 26
    }

    private var buttonHitWidth: CGFloat {
#if os(iOS)
        isTouch ? 36 : 30
#else
        micSize + 4
#endif
    }

    private var verticalTextPadding: CGFloat {
#if os(iOS)
        isTouch ? 6 : 4
#else
        0
#endif
    }

    private var placeholderTopInset: CGFloat {
#if os(iOS)
        let font = UIFont.systemFont(ofSize: isTouch ? 14 : 13.5)
        let lineHeight = ceil(font.lineHeight)
        let innerHeight = max(lineHeight, barHeight - verticalTextPadding * 2)
        return max(1, ((innerHeight - lineHeight) / 2).rounded(.down))
#else
        0
#endif
    }

    var body: some View {
        let isRecording = voice.phase == .recording
        let isFinalizing = voice.phase == .finalizing
        let isFinalizingSend = isFinalizing && voice.finishMode == "send"
        let isFinalizingStop = isFinalizing && !isFinalizingSend
        let hasVoiceError = !isRecording && !isFinalizing && voice.errorMessage != nil
        let activeSubmit = hasText || isRecording || isFinalizingSend
        let showBasePlaceholder = !voice.isActive && text.isEmpty && !hasMarkedText
        let animateBasePlaceholder = !reduceMotion && !hasMarkedText && text.isEmpty
        let showListening = VoiceListeningPlaceholder.shouldShow(
            voiceActive: voice.isActive,
            displayedText: text,
            hasMarkedText: hasMarkedText
        )
#if os(iOS)
        let rowAlignment: VerticalAlignment = .bottom
        let rowSpacing: CGFloat = 2
        let placeholderAlignment: Alignment = .topLeading
#else
        let rowAlignment: VerticalAlignment = .bottom
        // Include the old gaps in the labels. Unclaimed mouse-downs on the floating bar
        // can reach WKWebView and dismiss the selection before the button sees mouse-up.
        let rowSpacing: CGFloat = 0
        let placeholderAlignment: Alignment = .leading
#endif
        HStack(alignment: rowAlignment, spacing: rowSpacing) {
            ZStack(alignment: placeholderAlignment) {
                Text(voice.errorMessage ?? "Reply")
                    .font(.ui(size: isTouch ? 14 : 13.5))
                    .foregroundStyle(hasVoiceError ? Color.red : Color.ink2.opacity(0.75))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.top, placeholderTopInset)
                    .opacity(showBasePlaceholder ? 1 : 0)
                    .transaction { if !animateBasePlaceholder { $0.animation = nil } }
                    .animation(
                        animateBasePlaceholder ? (showBasePlaceholder ? Motion.arrive : Motion.leave) : nil,
                        value: showBasePlaceholder
                    )
                    .allowsHitTesting(false)
                let animateListening = !reduceMotion && !hasMarkedText
                Text(voice.listeningLabel)
                    .font(.ui(size: isTouch ? 14 : 13.5))
                    .foregroundStyle(Color.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.top, placeholderTopInset)
                    .opacity(showListening ? 1 : 0)
                    .transaction { if !animateListening { $0.animation = nil } }
                    .animation(animateListening ? (showListening ? Motion.arrive : Motion.leave) : nil, value: showListening)
                    .allowsHitTesting(false)
                InlineReplyTextField(
                    text: $text,
                    selectionText: selectionText,
                    focusToken: focusToken,
                    autoFocus: autoFocus,
                    voiceActive: voice.isActive,
                    controlHeight: barHeight,
                    maxHeight: max(barHeight, maxHeight),
                    verticalOuterPadding: verticalTextPadding,
                    fontSize: isTouch ? 14 : 13.5,
                    onCopySelection: onCopySelection,
                    onSubmit: {
                        if voice.phase == .recording {
                            voice.stop(commitOnFinal: true)
                        } else if !voice.isActive {
                            onSubmit()
                        }
                    },
                    onCancel: {
                        if voice.isActive {
                            voice.cancel()
                        } else {
                            onCancel()
                        }
                    },
                    onWillFocus: onWillFocus,
                    onFocusChanged: onFocusChanged,
                    onMarkedTextChanged: { marked in
                        if hasMarkedText != marked { hasMarkedText = marked }
                    },
                    onHeightChanged: onHeightChanged
                )
            }
            .frame(
                minWidth: 0,
                maxWidth: .infinity,
                minHeight: max(1, barHeight - verticalTextPadding * 2),
                maxHeight: .infinity
            )
            .clipped()
            .padding(.vertical, verticalTextPadding)
            .padding(.leading, 14)
            .onChange(of: text) { _, next in
                if !next.isEmpty, voice.errorMessage != nil {
                    voice.clearError()
                }
            }
            .onChange(of: focusToken) { _, _ in
                hasMarkedText = false
            }
            .onChange(of: voice.isActive) { _, active in
                if active { hasMarkedText = false }
            }

            Button {
                voice.toggle(currentText: text)
            } label: {
                ZStack {
                    if isFinalizingStop {
                        NativeSpinner(size: 12)
                    } else if isRecording {
                        Circle()
                            .fill(Color.red.opacity(0.16))
                            .frame(width: micSize, height: micSize)
                        Image(systemName: "stop.fill")
                            .font(.system(size: ui(9.5), weight: .semibold))
                            .foregroundStyle(Color.red)
                    } else {
                        Image(systemName: hasVoiceError ? "mic.slash" : "mic")
                            .font(.system(size: ui(isTouch ? 15 : 14), weight: .regular))
                            .foregroundStyle(hasVoiceError ? Color.red : Color.secondary)
                    }
                }
                .opacity(isFinalizing && !isFinalizingStop ? 0.38 : 1)
                .frame(width: buttonHitWidth, height: barHeight)
                .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .disabled(isFinalizing)
#if os(macOS)
            .allowsHitTesting(!isFinalizing)
#endif
            .help(voice.errorMessage ?? (isRecording ? "Stop voice input" : "Voice input"))
            .accessibilityLabel(isRecording ? "Stop voice input" : "Voice input")

            Button {
                if voice.phase == .recording {
                    voice.stop(commitOnFinal: true)
                } else if !voice.isActive {
                    onSubmit()
                }
            } label: {
                ZStack {
                    ZStack {
                        Circle()
                            .fill(activeSubmit ? Color.accentColor : Color(platform: ComposerFill.control))
                            .animation(Motion.quick, value: activeSubmit)
                        if isFinalizingSend {
                            NativeSpinner(size: 12)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.system(size: ui(isTouch ? 13 : 12), weight: .semibold))
                                .foregroundStyle(activeSubmit ? Color.white : Color.secondary)
                        }
                    }
                    .frame(width: submitSize, height: submitSize)
                }
                .opacity(isFinalizing && !isFinalizingSend ? 0.38 : 1)
                .frame(width: buttonHitWidth, height: barHeight)
#if os(macOS)
                .padding(.trailing, 3)
#endif
                .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .disabled(isFinalizing)
#if os(macOS)
            .allowsHitTesting(!isFinalizing)
#endif
            .accessibilityLabel("Submit reply")
        }
#if os(iOS)
        .padding(.trailing, isTouch ? 2 : 5)
#endif
        .frame(maxWidth: .infinity, minHeight: barHeight, maxHeight: max(barHeight, maxHeight))
        .replyCapsuleChrome(isTouch: isTouch)
    }
}

// MARK: - Native Multiline Reply Text Field (Immediate Focus + IME + `⌘C` Selection Copy)

#if os(macOS)
private struct InlineReplyTextField: NSViewRepresentable {
    @Binding var text: String
    let selectionText: String
    let focusToken: String
    let autoFocus: Bool
    let voiceActive: Bool
    let controlHeight: CGFloat
    let maxHeight: CGFloat
    let verticalOuterPadding: CGFloat
    let fontSize: CGFloat
    let onCopySelection: () -> Void
    let onSubmit: () -> Void
    let onCancel: () -> Void
    let onWillFocus: (() -> Void)?
    let onFocusChanged: ((Bool) -> Void)?
    let onMarkedTextChanged: ((Bool) -> Void)?
    let onHeightChanged: ((CGFloat) -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 180, height: controlHeight))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder

        let tv = InlineReplyNSTextView(frame: NSRect(x: 0, y: 0, width: 180, height: controlHeight))
        tv.delegate = context.coordinator
        tv.isRichText = false
        tv.importsGraphics = false
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticSpellingCorrectionEnabled = false
        tv.isContinuousSpellCheckingEnabled = false
        tv.writingToolsBehavior = .none
        tv.allowsUndo = true
        tv.drawsBackground = false
        tv.isHorizontallyResizable = false
        tv.isVerticallyResizable = true
        tv.autoresizingMask = [.width]
        tv.minSize = NSSize(width: 0, height: controlHeight)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        tv.textContainer?.widthTracksTextView = true
        tv.textContainer?.heightTracksTextView = false
        tv.textContainer?.containerSize = NSSize(width: tv.bounds.width, height: CGFloat.greatestFiniteMagnitude)
        tv.textContainer?.lineFragmentPadding = 0
        _ = tv.layoutManager
        tv.setAccessibilityLabel("Reply".localized)
        tv.applyReplyStyle(fontSize: fontSize, controlHeight: controlHeight)
        sync(tv, with: context.coordinator)
        scroll.documentView = tv
        tv.onHeightChanged = { [weak coordinator = context.coordinator] height in
            coordinator?.parent.onHeightChanged?(height)
        }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = scroll.documentView as? InlineReplyNSTextView else { return }
        sync(tv, with: context.coordinator)
        defer { tv.reportHeightIfNeeded() }
        if context.coordinator.lastFocusToken != focusToken {
            context.coordinator.lastFocusToken = focusToken
            context.coordinator.wasVoiceActive = voiceActive
            tv.resetVoiceFade(settledText: text)
        }
        let isVoiceUpdate = voiceActive || context.coordinator.wasVoiceActive
        context.coordinator.wasVoiceActive = voiceActive
        if voiceActive, tv.hasMarkedText() {
            tv.clearMarkedTextForVoice()
        }
        if !tv.hasMarkedText(), tv.string != text {
            if isVoiceUpdate {
                tv.setVoiceProgrammaticText(text, animated: true)
            } else {
                tv.setProgrammaticText(text)
            }
        }
    }

    private func sync(_ tv: InlineReplyNSTextView, with coordinator: Coordinator) {
        tv.isEditable = true
        tv.isSelectable = true
        tv.allowUserEdits = !voiceActive
        tv.selectionTextProvider = { [weak coordinator] in coordinator?.parent.selectionText ?? "" }
        tv.onCopySelection = { [weak coordinator] in coordinator?.parent.onCopySelection() }
        tv.onSubmit = { [weak coordinator] in coordinator?.parent.onSubmit() }
        tv.onCancel = { [weak coordinator] in coordinator?.parent.onCancel() }
        tv.onWillFocus = { [weak coordinator] in coordinator?.parent.onWillFocus?() }
        tv.onFocusChanged = { [weak coordinator] focused in coordinator?.parent.onFocusChanged?(focused) }
        tv.onMarkedTextChanged = { [weak coordinator] marked in coordinator?.parent.onMarkedTextChanged?(marked) }
        tv.onTextSynced = { [weak coordinator] next in
            guard let coordinator, coordinator.parent.text != next else { return }
            coordinator.parent.text = next
        }
        tv.autoFocusIfNeeded(token: focusToken, enabled: autoFocus && !voiceActive)
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: InlineReplyTextField
        private let textUndoManager = UndoManager()
        var wasVoiceActive = false
        var lastFocusToken = ""

        init(parent: InlineReplyTextField) { self.parent = parent }

        func undoManager(for view: NSTextView) -> UndoManager? {
            textUndoManager
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? InlineReplyNSTextView else { return }
            tv.finishVoiceFadeIfNeeded()
            if parent.text != tv.string {
                parent.text = tv.string
            }
            parent.onMarkedTextChanged?(tv.hasMarkedText())
        }

        func textDidBeginEditing(_ notification: Notification) {
            parent.onFocusChanged?(true)
        }

        func textDidEndEditing(_ notification: Notification) {
            if let tv = notification.object as? InlineReplyNSTextView {
                parent.onMarkedTextChanged?(tv.hasMarkedText())
            } else {
                parent.onMarkedTextChanged?(false)
            }
            parent.onFocusChanged?(false)
        }
    }
}

@MainActor
final class InlineReplyNSTextView: NSTextView {
    @objc var allowsWritingToolsAffordance: Bool { false }

    var allowUserEdits = true
    var selectionTextProvider: (() -> String)?
    var onCopySelection: (() -> Void)?
    var onSubmit: (() -> Void)?
    var onCancel: (() -> Void)?
    var onWillFocus: (() -> Void)?
    var onFocusChanged: ((Bool) -> Void)?
    var onMarkedTextChanged: ((Bool) -> Void)?
    var onTextSynced: ((String) -> Void)?

    var onHeightChanged: ((CGFloat) -> Void)?
    private var reportedHeight: CGFloat = 0

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        reportHeightIfNeeded()
    }

    // Measure after AppKit has applied the scroll view width and laid out wrapped lines.
    // Include the empty fragment after a trailing Shift-Return.
    func reportHeightIfNeeded() {
        guard onHeightChanged != nil, !heightPending else { return }
        heightPending = true
        DispatchQueue.main.async { [weak self] in
            guard let self, let manager = self.layoutManager, let container = self.textContainer else { return }
            manager.ensureLayout(for: container)
            self.heightPending = false
            let content = max(manager.usedRect(for: container).maxY, manager.extraLineFragmentRect.maxY)
            let height = max(InlineReplyLayout.macHeight, ceil(content + 2 * self.textContainerInset.height))
            guard height != self.reportedHeight else { return }
            self.reportedHeight = height
            self.onHeightChanged?(height)
        }
    }

    private var heightPending = false
    private var pendingFocusToken: String?
    private var lastFocusedToken: String?
    private var applyingProgrammaticText = false
    private var unmarkDepth = 0
    private lazy var voiceFade = MacVoiceTextFadeController(textView: self)
    private nonisolated(unsafe) var mouseUpMonitor: Any?
    private nonisolated(unsafe) var mouseDownMonitor: Any?
    private var doubleClickDeferItem: DispatchWorkItem?

    deinit {
        if let mouseUpMonitor {
            NSEvent.removeMonitor(mouseUpMonitor)
        }
        if let mouseDownMonitor {
            NSEvent.removeMonitor(mouseDownMonitor)
        }
    }

    private func clearMouseUpMonitor() {
        if let mouseUpMonitor {
            NSEvent.removeMonitor(mouseUpMonitor)
            self.mouseUpMonitor = nil
        }
    }

    private func clearDoubleClickDefer() {
        doubleClickDeferItem?.cancel()
        doubleClickDeferItem = nil
        if let mouseDownMonitor {
            NSEvent.removeMonitor(mouseDownMonitor)
            self.mouseDownMonitor = nil
        }
    }

    func applyReplyStyle(fontSize: CGFloat, controlHeight: CGFloat) {
        let font = NSFont.systemFont(ofSize: fontSize)
        self.font = font
        self.textColor = .labelColor
        self.insertionPointColor = .labelColor
        let lineHeight = ceil(font.ascender - font.descender + font.leading)
        let insetY = max(0, ((controlHeight - lineHeight) / 2).rounded(.down))
        textContainerInset = NSSize(width: 0, height: insetY)
        typingAttributes = [.font: font, .foregroundColor: NSColor.labelColor]
    }

    func clearMarkedTextForVoice() {
        guard hasMarkedText() else { return }
        applyingProgrammaticText = true
        inputContext?.discardMarkedText()
        if hasMarkedText() {
            unmarkText()
        }
        applyingProgrammaticText = false
    }

    func resetVoiceFade(settledText: String) {
        voiceFade.reset(settledText: settledText)
    }

    func finishVoiceFadeIfNeeded() {
        if !applyingProgrammaticText, voiceFade.isAnimating {
            voiceFade.finishImmediately()
        }
    }

    func setVoiceProgrammaticText(_ value: String, animated: Bool) {
        let previous = string
        voiceFade.transition(from: previous, to: value, animated: animated) {
            self.setProgrammaticText(value, preserveVoiceFade: true)
        }
    }

    func setProgrammaticText(_ value: String, preserveVoiceFade: Bool = false) {
        if !preserveVoiceFade {
            voiceFade.reset(settledText: value)
        }
        applyingProgrammaticText = true
        if hasMarkedText() {
            inputContext?.discardMarkedText()
            if hasMarkedText() {
                unmarkText()
            }
        }
        string = value
        applyingProgrammaticText = false
        let len = (value as NSString).length
        setSelectedRange(NSRange(location: len, length: 0))
        scrollRangeToVisible(NSRange(location: len, length: 0))
    }

    func autoFocusIfNeeded(token: String, enabled: Bool) {
        guard enabled else { return }
        guard lastFocusedToken != token else { return }
        pendingFocusToken = token
        attemptFocusNow()
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow == nil {
            voiceFade.detachFromWindow()
        }
        if newWindow == nil, let win = window, win.firstResponder === self {
            // Release first responder to the window instead of letting AppKit advance the key-view
            // loop into an unrelated input (e.g. sidebar search) as the capsule unmounts.
            win.makeFirstResponder(nil)
        }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        attemptFocusNow()
    }

    private func attemptFocusNow(doubleClickTime: TimeInterval? = nil) {
        guard let token = pendingFocusToken, let win = window, isEditable else { return }
        guard lastFocusedToken != token else { return }
        // Never steal first responder mid-drag (e.g. while dragging across PDFKit/WebKit text);
        // focus the instant the primary mouse button releases, capturing the mouseUp clickCount
        // directly so subsequent .mouseMoved events cannot bypass the double-click defer window.
        if (NSEvent.pressedMouseButtons & 1) != 0 {
            if mouseUpMonitor == nil {
                mouseUpMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseUp) { [weak self] event in
                    let clickTime = event.clickCount == 2 ? event.timestamp : nil
                    MainActor.assumeIsolated {
                        self?.clearMouseUpMonitor()
                        DispatchQueue.main.async { [weak self] in
                            self?.attemptFocusNow(doubleClickTime: clickTime)
                        }
                    }
                    return event
                }
            }
            return
        }
        clearMouseUpMonitor()
        // WebKit may have already waited for a third click before sending the anchor.
        let event = NSApp.currentEvent
        let clickTime = doubleClickTime ?? (event?.type == .leftMouseUp && event?.clickCount == 2 ? event?.timestamp : nil)
        let remaining = clickTime.map { 0.22 - max(0, ProcessInfo.processInfo.systemUptime - $0) } ?? 0
        if remaining > 0 {
            clearDoubleClickDefer()
            mouseDownMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
                let isTriple = event.clickCount >= 3
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.clearDoubleClickDefer()
                    if isTriple {
                        // A third click on a single-word line may keep the same selectionKey; wait
                        // for its matching mouseUp and focus immediately so the capsule never stays unfocused.
                        self.attemptFocusNow()
                    }
                }
                return event
            }
            let item = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.clearDoubleClickDefer()
                    self.commitFocusNow(token: token)
                }
            }
            doubleClickDeferItem = item
            DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: item)
            return
        }
        clearDoubleClickDefer()
        commitFocusNow(token: token)
    }

    private func commitFocusNow(token: String) {
        guard pendingFocusToken == token, let win = window, isEditable else { return }
        guard lastFocusedToken != token else { return }
        guard (NSEvent.pressedMouseButtons & 1) == 0 else {
            attemptFocusNow()
            return
        }
        // Notify WebKit before taking first responder: on macOS, -[WKWebView resignFirstResponder]
        // clears DOM selection, so JS must arm its persistent CSS highlight ahead of that IPC.
        onWillFocus?()
        let ok = win.firstResponder === self || win.makeFirstResponder(self)
        if ok {
            lastFocusedToken = token
            pendingFocusToken = nil
            onFocusChanged?(true)
        } else {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.pendingFocusToken == token, let w = self.window else { return }
                guard (NSEvent.pressedMouseButtons & 1) == 0 else {
                    self.attemptFocusNow()
                    return
                }
                self.lastFocusedToken = token
                self.pendingFocusToken = nil
                if w.firstResponder !== self {
                    self.onWillFocus?()
                    _ = w.makeFirstResponder(self)
                }
                self.onFocusChanged?(w.firstResponder === self)
            }
        }
    }

    override func mouseDown(with event: NSEvent) {
        if window?.firstResponder !== self {
            onWillFocus?()
        }
        super.mouseDown(with: event)
    }

    override func shouldChangeText(in affectedCharRange: NSRange, replacementString: String?) -> Bool {
        if applyingProgrammaticText { return true }
        guard allowUserEdits else { return false }
        return super.shouldChangeText(in: affectedCharRange, replacementString: replacementString)
    }

    private func syncMarkedTextState() {
        guard unmarkDepth == 0, !applyingProgrammaticText else { return }
        let marked = hasMarkedText()
        onMarkedTextChanged?(marked)
        if !marked {
            onTextSynced?(string)
        }
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        finishVoiceFadeIfNeeded()
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        syncMarkedTextState()
    }

    override func unmarkText() {
        unmarkDepth += 1
        defer {
            unmarkDepth -= 1
            syncMarkedTextState()
        }
        super.unmarkText()
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        finishVoiceFadeIfNeeded()
        super.insertText(string, replacementRange: replacementRange)
        syncMarkedTextState()
    }

    override func doCommand(by commandSelector: Selector) {
        finishVoiceFadeIfNeeded()
        super.doCommand(by: commandSelector)
        syncMarkedTextState()
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onFocusChanged?(true) }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok {
            syncMarkedTextState()
            onFocusChanged?(false)
        }
        return ok
    }

    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(copy(_:)) {
            return selectedRange().length > 0 || !(selectionTextProvider?().isEmpty ?? true)
        }
        return super.validateUserInterfaceItem(item)
    }

    override func copy(_ sender: Any?) {
        if selectedRange().length > 0 {
            super.copy(sender)
        } else if let text = selectionTextProvider?(), !text.isEmpty {
            onCopySelection?()
        }
    }

    override func paste(_ sender: Any?) {
        guard allowUserEdits, let raw = NSPasteboard.general.string(forType: .string) else { return }
        let plainText = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        insertText(plainText, replacementRange: selectedRange())
    }

    override func insertNewline(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.insertNewline(sender)
            return
        }
        let mods = NSApp.currentEvent?.modifierFlags.intersection([.shift, .option, .control, .command]) ?? []
        guard mods.isEmpty else { return }
        onSubmit?()
    }

    override func cancelOperation(_ sender: Any?) {
        guard !hasMarkedText() else { return }
        onCancel?()
    }

    override func keyDown(with event: NSEvent) {
        if !allowUserEdits {
            // While voice is actively recording, block text edits while still allowing bare Return (commit) or Escape (cancel).
            let mods = event.modifierFlags.intersection([.shift, .option, .control, .command])
            if (event.keyCode == 36 || event.keyCode == 76), mods.isEmpty {
                onSubmit?()
                return
            }
            if event.keyCode == 53 {
                onCancel?()
                return
            }
            return
        }
        if (event.keyCode == 36 || event.keyCode == 76), !hasMarkedText(),
           event.modifierFlags.intersection([.shift, .option, .control, .command]) == .shift {
            insertText("\n", replacementRange: selectedRange())
            return
        }
        // Let AppKit's input manager handle IME candidate/association windows before dispatching
        // insertNewline(_:) or cancelOperation(_:).
        super.keyDown(with: event)
    }
}
#else
private struct InlineReplyTextField: UIViewRepresentable {
    @Binding var text: String
    let selectionText: String
    let focusToken: String
    let autoFocus: Bool
    let voiceActive: Bool
    let controlHeight: CGFloat
    let maxHeight: CGFloat
    let verticalOuterPadding: CGFloat
    let fontSize: CGFloat
    let onCopySelection: () -> Void
    let onSubmit: () -> Void
    let onCancel: () -> Void
    let onWillFocus: (() -> Void)?
    let onFocusChanged: ((Bool) -> Void)?
    let onMarkedTextChanged: ((Bool) -> Void)?
    let onHeightChanged: ((CGFloat) -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> InlineReplyUITextView {
        let tv = InlineReplyUITextView(frame: .zero)
        tv.backgroundColor = .clear
        tv.isOpaque = false
        tv.textContainer.lineFragmentPadding = 0
        tv.showsHorizontalScrollIndicator = false
        tv.showsVerticalScrollIndicator = false
        tv.alwaysBounceVertical = false
        tv.alwaysBounceHorizontal = false
        tv.isScrollEnabled = true
        tv.keyboardDismissMode = .none
        tv.returnKeyType = .send
        tv.enablesReturnKeyAutomatically = false
        tv.autocorrectionType = .default
        tv.spellCheckingType = .no
        tv.smartQuotesType = .no
        tv.smartDashesType = .no
        tv.writingToolsBehavior = .none
        tv.accessibilityLabel = "Reply".localized
        tv.accessibilityIdentifier = "inline-reply-input"
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.setContentHuggingPriority(.defaultLow, for: .horizontal)
        tv.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        tv.delegate = context.coordinator
        tv.applyLayoutStyle(
            fontSize: fontSize,
            baseHeight: controlHeight,
            maxHeight: maxHeight,
            verticalOuterPadding: verticalOuterPadding
        )
        sync(tv, with: context.coordinator)
        return tv
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: InlineReplyUITextView, context: Context) -> CGSize? {
        let proposedWidth = proposal.width.flatMap { $0.isFinite && $0 > 1 ? $0 : nil }
        let fallbackWidth = uiView.bounds.width > 1 ? uiView.bounds.width : 180
        let width = proposedWidth ?? fallbackWidth
        let height = uiView.measureInnerHeight(forWidth: width).height
        return CGSize(width: width, height: height)
    }

    func updateUIView(_ tv: InlineReplyUITextView, context: Context) {
        context.coordinator.parent = self
        tv.applyLayoutStyle(
            fontSize: fontSize,
            baseHeight: controlHeight,
            maxHeight: maxHeight,
            verticalOuterPadding: verticalOuterPadding
        )
        sync(tv, with: context.coordinator)
        if context.coordinator.lastFocusToken != focusToken {
            context.coordinator.lastFocusToken = focusToken
            context.coordinator.wasVoiceActive = voiceActive
            tv.resetVoiceFade(settledText: text)
        }
        let wasVoiceActive = context.coordinator.wasVoiceActive
        let isVoiceUpdate = voiceActive || wasVoiceActive
        context.coordinator.wasVoiceActive = voiceActive
        if voiceActive, tv.markedTextRange != nil {
            tv.unmarkText()
        }
        if tv.markedTextRange == nil, (tv.text ?? "") != text {
            if isVoiceUpdate {
                tv.setVoiceProgrammaticText(text, voiceActive: voiceActive, animated: true)
            } else {
                tv.setProgrammaticText(text)
            }
        } else if wasVoiceActive && !voiceActive {
            tv.endVoiceMode()
        }
        tv.reportHeightIfNeeded()
    }

    private func sync(_ tv: InlineReplyUITextView, with coordinator: Coordinator) {
        tv.isEditable = true
        tv.isSelectable = true
        tv.allowUserEdits = !voiceActive
        tv.selectionTextProvider = { [weak coordinator] in coordinator?.parent.selectionText ?? "" }
        tv.onCopySelection = { [weak coordinator] in coordinator?.parent.onCopySelection() }
        tv.onCancel = { [weak coordinator] in coordinator?.parent.onCancel() }
        tv.onWillFocus = { [weak coordinator] in coordinator?.parent.onWillFocus?() }
        tv.onMarkedTextChanged = { [weak coordinator] marked in coordinator?.parent.onMarkedTextChanged?(marked) }
        tv.onHeightChanged = { [weak coordinator] height in coordinator?.parent.onHeightChanged?(height) }
        tv.autoFocusIfNeeded(token: focusToken, enabled: autoFocus && !voiceActive)
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: InlineReplyTextField
        var wasVoiceActive = false
        var lastFocusToken = ""

        init(parent: InlineReplyTextField) { self.parent = parent }

        func textViewDidChange(_ textView: UITextView) {
            if let replyView = textView as? InlineReplyUITextView {
                replyView.finishVoiceFadeIfNeeded()
                replyView.reportHeightIfNeeded()
                replyView.scrollCaretToVisibleIfNeeded()
            }
            let next = textView.text ?? ""
            if parent.text != next {
                parent.text = next
            }
            parent.onMarkedTextChanged?(textView.markedTextRange != nil)
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            parent.onMarkedTextChanged?(textView.markedTextRange != nil)
        }

        func textView(
            _ textView: UITextView,
            shouldChangeTextIn range: NSRange,
            replacementText string: String
        ) -> Bool {
            if string == "\n", textView.markedTextRange == nil {
                if parent.voiceActive {
                    parent.onSubmit()
                    return false
                }
                if let replyView = textView as? InlineReplyUITextView, replyView.consumeShiftNewlineFlag() {
                    return true
                }
                parent.onSubmit()
                return false
            }
            guard !parent.voiceActive else { return false }
            return true
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            parent.onFocusChanged?(true)
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            parent.onMarkedTextChanged?(false)
            parent.onFocusChanged?(false)
        }
    }
}

@MainActor
private final class InlineReplyUITextView: UITextView {
    var allowUserEdits = true
    var selectionTextProvider: (() -> String)?
    var onCopySelection: (() -> Void)?
    var onCancel: (() -> Void)?
    var onWillFocus: (() -> Void)?
    var onMarkedTextChanged: ((Bool) -> Void)?
    var onHeightChanged: ((CGFloat) -> Void)?

    private var baseHeight: CGFloat = InlineReplyLayout.touchHeight
    private var maxHeightLimit: CGFloat = InlineReplyLayout.iosMaxHeight
    private var verticalOuterPadding: CGFloat = 6
    private var lastReportedHeight: CGFloat = 0
    private var pendingScrollToEnd = false
    private var pendingFocusToken: String?
    private var lastFocusedToken: String?
    private var allowNextShiftNewline = false
    private lazy var voiceFade = IOSVoiceTextFadeController(textView: self)

    private var innerBaseHeight: CGFloat {
        max(1, baseHeight - verticalOuterPadding * 2)
    }

    private var innerMaxHeight: CGFloat {
        max(innerBaseHeight, maxHeightLimit - verticalOuterPadding * 2)
    }

    func applyLayoutStyle(
        fontSize: CGFloat,
        baseHeight: CGFloat,
        maxHeight: CGFloat,
        verticalOuterPadding: CGFloat
    ) {
        let clampedMax = max(baseHeight, maxHeight)
        let styleChanged = abs(self.baseHeight - baseHeight) > 0.25
            || abs(self.maxHeightLimit - clampedMax) > 0.25
            || abs(self.verticalOuterPadding - verticalOuterPadding) > 0.25
            || font?.pointSize != fontSize
        self.baseHeight = baseHeight
        self.maxHeightLimit = clampedMax
        self.verticalOuterPadding = verticalOuterPadding
        guard styleChanged else { return }
        let uiFont = UIFont.systemFont(ofSize: fontSize)
        font = uiFont
        textColor = .label
        typingAttributes = [.font: uiFont, .foregroundColor: UIColor.label]
        let lineHeight = ceil(uiFont.lineHeight)
        let insetY = max(1, ((innerBaseHeight - lineHeight) / 2).rounded(.down))
        textContainerInset = UIEdgeInsets(top: insetY, left: 0, bottom: insetY, right: 2)
        reportHeightIfNeeded()
    }

    func measureInnerHeight(forWidth width: CGFloat) -> (height: CGFloat, overflows: Bool) {
        let measureWidth = max(1, width)
        let fitting = sizeThatFits(CGSize(width: measureWidth, height: .greatestFiniteMagnitude)).height
        let clamped = min(max(ceil(fitting), innerBaseHeight), innerMaxHeight)
        return (clamped, fitting > innerMaxHeight + 1)
    }

    func reportHeightIfNeeded() {
        let width = bounds.width > 1 ? bounds.width : 180
        let measured = measureInnerHeight(forWidth: width)
        if showsVerticalScrollIndicator != measured.overflows {
            showsVerticalScrollIndicator = measured.overflows
        }
        let total = min(maxHeightLimit, max(baseHeight, measured.height + verticalOuterPadding * 2))
        guard abs(total - lastReportedHeight) > 0.5 else { return }
        lastReportedHeight = total
        invalidateIntrinsicContentSize()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.onHeightChanged?(self.lastReportedHeight)
        }
    }

    func scrollCaretToVisibleIfNeeded() {
        guard showsVerticalScrollIndicator, markedTextRange == nil else { return }
        let range = selectedRange
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.isTracking else { return }
            if range.location >= (self.text as NSString).length {
                let maxY = max(0, self.contentSize.height - self.bounds.height)
                if abs(self.contentOffset.y - maxY) > 1 {
                    self.setContentOffset(CGPoint(x: 0, y: maxY), animated: false)
                }
            } else if self.isFirstResponder {
                self.scrollRangeToVisible(range)
            }
        }
    }

    override var intrinsicContentSize: CGSize {
        let width = bounds.width > 1 ? bounds.width : UIView.noIntrinsicMetric
        let height = bounds.width > 1 ? measureInnerHeight(forWidth: bounds.width).height : innerBaseHeight
        return CGSize(width: width, height: height)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        reportHeightIfNeeded()
        if pendingScrollToEnd, bounds.height > 1, contentSize.height > bounds.height + 1 {
            pendingScrollToEnd = false
            let maxY = max(0, contentSize.height - bounds.height)
            setContentOffset(CGPoint(x: 0, y: maxY), animated: false)
        }
    }

    func resetVoiceFade(settledText: String) {
        voiceFade.reset(settledText: settledText)
    }

    func finishVoiceFadeIfNeeded() {
        if voiceFade.isAnimating {
            voiceFade.finishImmediately()
        }
    }

    func endVoiceMode() {
        voiceFade.finishImmediately()
    }

    func setProgrammaticText(_ value: String) {
        voiceFade.reset(settledText: value)
        text = value
        let len = (value as NSString).length
        selectedRange = NSRange(location: len, length: 0)
        pendingScrollToEnd = !value.isEmpty
        reportHeightIfNeeded()
        scrollCaretToVisibleIfNeeded()
    }

    func setVoiceProgrammaticText(_ value: String, voiceActive: Bool, animated: Bool) {
        let previous = text ?? ""
        voiceFade.transition(from: previous, to: value, animated: animated && voiceActive) {
            self.text = value
        }
        let len = (value as NSString).length
        selectedRange = NSRange(location: len, length: 0)
        pendingScrollToEnd = !value.isEmpty
        reportHeightIfNeeded()
        scrollCaretToVisibleIfNeeded()
    }

    func autoFocusIfNeeded(token: String, enabled: Bool) {
        guard enabled else { return }
        guard lastFocusedToken != token else { return }
        pendingFocusToken = token
        attemptFocusNow()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        attemptFocusNow()
    }

    private func attemptFocusNow() {
        guard let token = pendingFocusToken, window != nil, isEditable else { return }
        guard lastFocusedToken != token else { return }
        lastFocusedToken = token
        pendingFocusToken = nil
        if !isFirstResponder {
            _ = becomeFirstResponder()
        }
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        // Notify WebKit / SelectionAnchorModel BEFORE taking first responder so iOS WKWebView
        // resigning first responder never tears down the active inline Reply box.
        onWillFocus?()
        return super.becomeFirstResponder()
    }

    func consumeShiftNewlineFlag() -> Bool {
        let flag = allowNextShiftNewline
        allowNextShiftNewline = false
        return flag
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.copy(_:)) {
            let hasLocal = selectedTextRange.map { !$0.isEmpty } ?? false
            return hasLocal || !(selectionTextProvider?().isEmpty ?? true)
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func copy(_ sender: Any?) {
        if let range = selectedTextRange, !range.isEmpty {
            super.copy(sender)
        } else if let text = selectionTextProvider?(), !text.isEmpty {
            onCopySelection?()
        }
    }

    override var keyCommands: [UIKeyCommand]? {
        let esc = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(handleEscapeKey))
        esc.wantsPriorityOverSystemBehavior = true
        let shiftReturn = UIKeyCommand(input: "\r", modifierFlags: .shift, action: #selector(handleShiftReturn))
        shiftReturn.wantsPriorityOverSystemBehavior = true
        return [esc, shiftReturn]
    }

    @objc private func handleEscapeKey() {
        onCancel?()
    }

    @objc private func handleShiftReturn() {
        guard allowUserEdits else { return }
        allowNextShiftNewline = true
        defer { allowNextShiftNewline = false }
        insertText("\n")
    }

    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        finishVoiceFadeIfNeeded()
        super.setMarkedText(markedText, selectedRange: selectedRange)
        onMarkedTextChanged?(markedTextRange != nil)
        reportHeightIfNeeded()
    }

    override func setAttributedMarkedText(_ markedText: NSAttributedString?, selectedRange: NSRange) {
        finishVoiceFadeIfNeeded()
        super.setAttributedMarkedText(markedText, selectedRange: selectedRange)
        onMarkedTextChanged?(markedTextRange != nil)
        reportHeightIfNeeded()
    }

    override func unmarkText() {
        super.unmarkText()
        onMarkedTextChanged?(markedTextRange != nil)
        reportHeightIfNeeded()
    }

    override func insertText(_ text: String) {
        finishVoiceFadeIfNeeded()
        super.insertText(text)
        onMarkedTextChanged?(markedTextRange != nil)
        reportHeightIfNeeded()
    }

    override func deleteBackward() {
        finishVoiceFadeIfNeeded()
        super.deleteBackward()
        onMarkedTextChanged?(markedTextRange != nil)
        reportHeightIfNeeded()
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { onMarkedTextChanged?(markedTextRange != nil) }
        return ok
    }
}
#endif
