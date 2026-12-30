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

    private func handleEvent(_ msg: [String: Any]) {
        switch msg["kind"] as? String {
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
    var isRecording: () -> Bool
    var isActive: () -> Bool
    var toggleVoice: () -> Void
    var startVoice: () -> Void
    var stopVoice: (_ commitOnFinal: Bool) -> Void
    var cancelVoice: () -> Void

    init(
        surface: Surface = .pane,
        isFocused: @escaping () -> Bool = { false },
        isRecording: @escaping () -> Bool,
        isActive: @escaping () -> Bool,
        toggleVoice: @escaping () -> Void,
        startVoice: @escaping () -> Void,
        stopVoice: @escaping (_ commitOnFinal: Bool) -> Void,
        cancelVoice: @escaping () -> Void
    ) {
        self.surface = surface
        self.isFocused = isFocused
        self.isRecording = isRecording
        self.isActive = isActive
        self.toggleVoice = toggleVoice
        self.startVoice = startVoice
        self.stopVoice = stopVoice
        self.cancelVoice = cancelVoice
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
    var voice: InlineVoiceSession
    let onCopySelection: () -> Void
    let onSubmit: () -> Void
    let onCancel: () -> Void
    var onWillFocus: (() -> Void)? = nil
    var onFocusChanged: ((Bool) -> Void)? = nil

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
        HStack(spacing: 4) {
            ZStack(alignment: .leading) {
                Text(voice.errorMessage ?? "Reply")
                    .font(.ui(size: isTouch ? 14 : 13.5))
                    .foregroundStyle(hasVoiceError ? Color.red : Color.ink2.opacity(0.75))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .opacity(showBasePlaceholder ? 1 : 0)
                    .transaction { if !animateBasePlaceholder { $0.animation = nil } }
                    .animation(
                        animateBasePlaceholder ? (showBasePlaceholder ? Motion.arrive : Motion.leave) : nil,
                        value: showBasePlaceholder
                    )
                    .allowsHitTesting(false)
                let animateListening = !reduceMotion && !hasMarkedText
                Text("Listening…")
                    .font(.ui(size: isTouch ? 14 : 13.5))
                    .foregroundStyle(Color.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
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
                    }
                )
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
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
                .frame(width: micSize, height: micSize)
                .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .disabled(isFinalizing)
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
                .opacity(isFinalizing && !isFinalizingSend ? 0.38 : 1)
                .frame(width: submitSize, height: submitSize)
                .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .disabled(isFinalizing)
            .accessibilityLabel("Submit reply")
        }
        .padding(.trailing, 5)
        .frame(height: barHeight)
        .replyCapsuleChrome()
    }
}

// MARK: - Native Single-Line Reply Text Field (Immediate Focus + IME + `⌘C` Selection Copy)

#if os(macOS)
private struct InlineReplyTextField: NSViewRepresentable {
    @Binding var text: String
    let selectionText: String
    let focusToken: String
    let autoFocus: Bool
    let voiceActive: Bool
    let controlHeight: CGFloat
    let fontSize: CGFloat
    let onCopySelection: () -> Void
    let onSubmit: () -> Void
    let onCancel: () -> Void
    let onWillFocus: (() -> Void)?
    let onFocusChanged: ((Bool) -> Void)?
    let onMarkedTextChanged: ((Bool) -> Void)?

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
        tv.isHorizontallyResizable = true
        tv.isVerticallyResizable = false
        tv.minSize = NSSize(width: 0, height: controlHeight)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: controlHeight)
        tv.textContainer?.widthTracksTextView = false
        tv.textContainer?.heightTracksTextView = false
        tv.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: controlHeight)
        tv.textContainer?.lineFragmentPadding = 0
        tv.textContainer?.maximumNumberOfLines = 1
        _ = tv.layoutManager
        tv.setAccessibilityLabel("Reply")
        tv.applySingleLineStyle(fontSize: fontSize, controlHeight: controlHeight)
        sync(tv, with: context.coordinator)
        scroll.documentView = tv
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = scroll.documentView as? InlineReplyNSTextView else { return }
        sync(tv, with: context.coordinator)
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

    func applySingleLineStyle(fontSize: CGFloat, controlHeight: CGFloat) {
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
        voiceFade.transition(from: previous, to: value, animated: animated, singleLine: true) {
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
        let singleLine = raw
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
        insertText(singleLine, replacementRange: selectedRange())
    }

    override func insertNewline(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.insertNewline(sender)
            return
        }
        // Only bare Return / Enter submits; Shift/Option/Control/Command modifiers stay ignored on a single-line Reply field.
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
    let fontSize: CGFloat
    let onCopySelection: () -> Void
    let onSubmit: () -> Void
    let onCancel: () -> Void
    let onWillFocus: (() -> Void)?
    let onFocusChanged: ((Bool) -> Void)?
    let onMarkedTextChanged: ((Bool) -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> InlineReplyUITextField {
        let field = InlineReplyUITextField(frame: .zero)
        field.borderStyle = .none
        field.backgroundColor = .clear
        field.font = .systemFont(ofSize: fontSize)
        field.textColor = .label
        field.returnKeyType = .send
        field.enablesReturnKeyAutomatically = false
        field.autocorrectionType = .default
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.writingToolsBehavior = .none
        field.accessibilityLabel = "Reply"
        field.delegate = context.coordinator
        field.addTarget(context.coordinator, action: #selector(Coordinator.editingChanged(_:)), for: .editingChanged)
        sync(field, with: context.coordinator)
        return field
    }

    func updateUIView(_ field: InlineReplyUITextField, context: Context) {
        context.coordinator.parent = self
        sync(field, with: context.coordinator)
        if context.coordinator.lastFocusToken != focusToken {
            context.coordinator.lastFocusToken = focusToken
            context.coordinator.wasVoiceActive = voiceActive
            field.resetVoiceFade(settledText: text)
        }
        let wasVoiceActive = context.coordinator.wasVoiceActive
        let isVoiceUpdate = voiceActive || wasVoiceActive
        context.coordinator.wasVoiceActive = voiceActive
        if voiceActive, field.markedTextRange != nil {
            field.unmarkText()
        }
        if field.markedTextRange == nil, (field.text ?? "") != text {
            if isVoiceUpdate {
                field.setVoiceProgrammaticText(text, voiceActive: voiceActive, animated: true)
            } else {
                field.setProgrammaticText(text)
            }
        } else if wasVoiceActive && !voiceActive {
            field.endVoiceMode()
        }
    }

    private func sync(_ field: InlineReplyUITextField, with coordinator: Coordinator) {
        field.isEnabled = true
        field.selectionTextProvider = { [weak coordinator] in coordinator?.parent.selectionText ?? "" }
        field.onCopySelection = { [weak coordinator] in coordinator?.parent.onCopySelection() }
        field.onCancel = { [weak coordinator] in coordinator?.parent.onCancel() }
        field.onWillFocus = { [weak coordinator] in coordinator?.parent.onWillFocus?() }
        field.onMarkedTextChanged = { [weak coordinator] marked in coordinator?.parent.onMarkedTextChanged?(marked) }
        field.autoFocusIfNeeded(token: focusToken, enabled: autoFocus && !voiceActive)
    }

    @MainActor
    final class Coordinator: NSObject, UITextFieldDelegate {
        var parent: InlineReplyTextField
        var wasVoiceActive = false
        var lastFocusToken = ""

        init(parent: InlineReplyTextField) { self.parent = parent }

        @objc func editingChanged(_ sender: UITextField) {
            if let replyField = sender as? InlineReplyUITextField {
                replyField.finishVoiceFadeIfNeeded()
                replyField.flushVoiceFadeRestoreIfNeeded()
            }
            let next = sender.text ?? ""
            if parent.text != next {
                parent.text = next
            }
            parent.onMarkedTextChanged?(sender.markedTextRange != nil)
        }

        func textField(
            _ textField: UITextField,
            shouldChangeCharactersIn range: NSRange,
            replacementString string: String
        ) -> Bool {
            !parent.voiceActive
        }

        func textFieldDidBeginEditing(_ textField: UITextField) {
            parent.onFocusChanged?(true)
        }

        func textFieldDidEndEditing(_ textField: UITextField) {
            parent.onMarkedTextChanged?(false)
            parent.onFocusChanged?(false)
        }

        func textFieldShouldReturn(_ textField: UITextField) -> Bool {
            if textField.markedTextRange != nil { return true }
            parent.onSubmit()
            return false
        }
    }
}

@MainActor
private final class InlineReplyUITextField: UITextField {
    var selectionTextProvider: (() -> String)?
    var onCopySelection: (() -> Void)?
    var onCancel: (() -> Void)?
    var onWillFocus: (() -> Void)?
    var onMarkedTextChanged: ((Bool) -> Void)?

    private var pendingFocusToken: String?
    private var lastFocusedToken: String?
    private lazy var voiceFade = IOSVoiceFieldFadeController(textField: self)

    func resetVoiceFade(settledText: String) {
        voiceFade.reset(settledText: settledText)
    }

    func finishVoiceFadeIfNeeded() {
        if voiceFade.isAnimating {
            voiceFade.finishImmediately()
        }
    }

    func endVoiceMode() {
        voiceFade.endVoiceMode()
    }

    func flushVoiceFadeRestoreIfNeeded() {
        voiceFade.flushDeferredRestoreIfNeeded()
    }

    func setProgrammaticText(_ value: String) {
        voiceFade.reset(settledText: value)
        text = value
    }

    func setVoiceProgrammaticText(_ value: String, voiceActive: Bool, animated: Bool) {
        let previous = text ?? ""
        voiceFade.transition(from: previous, to: value, animated: animated, voiceActive: voiceActive) {
            self.text = value
        }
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
        guard let token = pendingFocusToken, window != nil, isEnabled else { return }
        guard lastFocusedToken != token else { return }
        lastFocusedToken = token
        pendingFocusToken = nil
        if !isFirstResponder {
            onWillFocus?()
            becomeFirstResponder()
        }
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
        return [esc]
    }

    @objc private func handleEscapeKey() {
        onCancel?()
    }

    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        finishVoiceFadeIfNeeded()
        super.setMarkedText(markedText, selectedRange: selectedRange)
        onMarkedTextChanged?(markedTextRange != nil)
    }

    override func setAttributedMarkedText(_ markedText: NSAttributedString?, selectedRange: NSRange) {
        finishVoiceFadeIfNeeded()
        super.setAttributedMarkedText(markedText, selectedRange: selectedRange)
        onMarkedTextChanged?(markedTextRange != nil)
    }

    override func unmarkText() {
        super.unmarkText()
        flushVoiceFadeRestoreIfNeeded()
        onMarkedTextChanged?(markedTextRange != nil)
    }

    override func insertText(_ text: String) {
        finishVoiceFadeIfNeeded()
        super.insertText(text)
        onMarkedTextChanged?(markedTextRange != nil)
    }

    override func deleteBackward() {
        finishVoiceFadeIfNeeded()
        super.deleteBackward()
        onMarkedTextChanged?(markedTextRange != nil)
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { onMarkedTextChanged?(markedTextRange != nil) }
        return ok
    }
}
#endif
