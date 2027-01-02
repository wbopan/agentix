#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - AppKit NSTextView Field

struct MacComposerTextField: NSViewRepresentable {
    let state: MacComposerState

    func makeCoordinator() -> Coordinator { Coordinator(state: state) }

    func makeNSView(context: Context) -> NSScrollView {
        let minH = ComposerMetrics.field
        let initialWidth = state.fieldWidth > 1 ? state.fieldWidth : 320
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: initialWidth, height: minH))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder

        let contentSize = scroll.contentSize
        let tv = MacComposerTextView(frame: NSRect(origin: .zero, size: contentSize))
        // Eagerly bind TextKit 1 before any IME composition: lazy TextKit 2 -> TextKit 1 fallback
        // on the first `layoutManager` access (e.g. inside `recomputeHeight()`) wipes `markedRange`.
        _ = tv.layoutManager
        tv.state = state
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
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.minSize = NSSize(width: 0, height: minH)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        tv.autoresizingMask = [.width]
        tv.textContainer?.containerSize = NSSize(width: contentSize.width, height: CGFloat.greatestFiniteMagnitude)
        tv.textContainer?.widthTracksTextView = true
        tv.textContainer?.lineFragmentPadding = 0
        tv.setAccessibilityLabel("Message".localized)
        tv.setAccessibilityIdentifier("composer-input")
        let voiceActive = state.voicePhase != .idle
        tv.isEditable = !voiceActive
        tv.isSelectable = !voiceActive
        tv.applyTextStyle(deferStateNotify: true)

        scroll.documentView = tv
        state.textView = tv
        let initialText = state.displayedText
        if !initialText.isEmpty {
            tv.setProgrammaticText(
                initialText,
                scrollToCaret: voiceActive ? state.voicePreviewCaret : nil,
                deferStateNotify: true
            )
        }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let tv = scroll.documentView as? MacComposerTextView else { return }
        tv.state = state
        if state.textView !== tv { state.textView = tv }
        let voiceActive = state.voicePhase != .idle
        if tv.isEditable == voiceActive { tv.isEditable = !voiceActive }
        if tv.isSelectable == voiceActive { tv.isSelectable = !voiceActive }
        let displayed = state.displayedText
        if !tv.hasMarkedText(), tv.string != displayed {
            tv.syncVoiceDisplay(
                active: voiceActive,
                text: displayed,
                scrollToCaret: voiceActive ? state.voicePreviewCaret : nil,
                animateVoiceTransition: voiceActive,
                deferStateNotify: true
            )
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        let state: MacComposerState
        private let textUndoManager = UndoManager()
        var pendingInsert: (location: Int, text: String, composing: Bool)?

        init(state: MacComposerState) { self.state = state }

        func undoManager(for view: NSTextView) -> UndoManager? {
            textUndoManager
        }

        func textView(_ textView: NSTextView, shouldChangeTextIn affectedCharRange: NSRange, replacementString: String?) -> Bool {
            if let rep = replacementString {
                pendingInsert = (affectedCharRange.location, rep, textView.hasMarkedText())
            }
            return true
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? MacComposerTextView else { return }
            if tv.isProgrammaticTextChange {
                tv.syncMarkedTextState()
                return
            }
            tv.finishVoiceFadeIfNeeded()
            state.text = tv.string
            tv.syncMarkedTextState()
            tv.recomputeHeight()
            if !tv.hasMarkedText() {
                state.onTextEdited?(tv.string, pendingInsert)
                pendingInsert = nil
            }
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let tv = notification.object as? MacComposerTextView, !tv.hasMarkedText() else { return }
            state.onSelectionChanged?()
        }

        func textDidBeginEditing(_ notification: Notification) {
            state.onInteraction?()
        }
    }
}

@MainActor
final class MacComposerTextView: NSTextView {
    weak var state: MacComposerState?
    private(set) var isProgrammaticTextChange = false
    private var bodyAttributes: [NSAttributedString.Key: Any] = [:]
    private var pendingDeferredHeight = false
    private var imeUpdateDepth = 0
    private lazy var voiceFade = MacVoiceTextFadeController(textView: self)

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow == nil {
            voiceFade.detachFromWindow()
        }
        super.viewWillMove(toWindow: newWindow)
    }

    func finishVoiceFadeIfNeeded() {
        if voiceFade.isAnimating {
            voiceFade.finishImmediately()
        }
    }

    /// Keeps `state.hasMarkedText` (and committed text after silent IME cancellations such as
    /// select-all -> `setMarkedText` -> `setMarkedText("")`) synchronized across the IME lifecycle.
    func syncMarkedTextState() {
        guard imeUpdateDepth == 0, let state else { return }
        let marked = hasMarkedText()
        if !marked, !isProgrammaticTextChange, state.voicePhase == .idle, state.text != string {
            state.text = string
            state.onTextEdited?(string, nil)
        }
        if state.hasMarkedText != marked {
            state.hasMarkedText = marked
        }
    }

    func discardMarkedTextIfNeeded() {
        guard hasMarkedText() else { return }
        let wasProgrammatic = isProgrammaticTextChange
        isProgrammaticTextChange = true
        imeUpdateDepth += 1
        inputContext?.discardMarkedText()
        if hasMarkedText() {
            unmarkText()
        }
        imeUpdateDepth -= 1
        syncMarkedTextState()
        isProgrammaticTextChange = wasProgrammatic
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        if !isProgrammaticTextChange { finishVoiceFadeIfNeeded() }
        imeUpdateDepth += 1
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 {
            syncMarkedTextState()
            if !isProgrammaticTextChange { recomputeHeight() }
        }
    }

    override func unmarkText() {
        imeUpdateDepth += 1
        super.unmarkText()
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 {
            syncMarkedTextState()
            if !isProgrammaticTextChange { recomputeHeight() }
        }
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        if !isProgrammaticTextChange { finishVoiceFadeIfNeeded() }
        imeUpdateDepth += 1
        super.insertText(string, replacementRange: replacementRange)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 {
            syncMarkedTextState()
            if !isProgrammaticTextChange { recomputeHeight() }
        }
    }

    override func doCommand(by selector: Selector) {
        if !isProgrammaticTextChange { finishVoiceFadeIfNeeded() }
        imeUpdateDepth += 1
        super.doCommand(by: selector)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 {
            syncMarkedTextState()
            if !isProgrammaticTextChange { recomputeHeight() }
        }
    }

    override func resignFirstResponder() -> Bool {
        imeUpdateDepth += 1
        let ok = super.resignFirstResponder()
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 {
            syncMarkedTextState()
            if !isProgrammaticTextChange { recomputeHeight() }
        }
        return ok
    }

    func applyTextStyle(deferStateNotify: Bool = false) {
        let m = ComposerMetrics.self
        let font = m.bodyFont
        let line = m.lineHeight
        let insetY = CGFloat(ComposerFieldHeight.verticalInset(minHeight: Double(m.field), lineHeight: Double(line)))
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = line
        style.maximumLineHeight = line
        bodyAttributes = [
            .font: font,
            .foregroundColor: NSColor.labelColor,
            .paragraphStyle: style,
            .baselineOffset: (line - (font.ascender - font.descender + font.leading)) / 2,
        ]
        self.font = font
        self.textColor = .labelColor
        self.insertionPointColor = .labelColor
        self.typingAttributes = bodyAttributes
        self.textContainerInset = NSSize(width: 16, height: insetY)
        self.minSize = NSSize(width: 0, height: m.field)
        if frame.height < m.field {
            setFrameSize(NSSize(width: max(frame.width, 1), height: m.field))
        }
        if let storage = textStorage, storage.length > 0 {
            let sel = selectedRange()
            storage.beginEditing()
            storage.setAttributes(bodyAttributes, range: NSRange(location: 0, length: storage.length))
            storage.endEditing()
            setSelectedRange(sel)
        }
        recomputeHeight(deferStateNotify: deferStateNotify)
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.window?.firstResponder === self else { return }
                self.state?.onInteraction?()
            }
        }
        return ok
    }

    /// Switches the persistent text view in place between live editing and read-only voice preview,
    /// avoiding view teardown/recreation and preserving scroll position when text has not changed.
    func syncVoiceDisplay(
        active: Bool,
        text: String,
        scrollToCaret: Int? = nil,
        animateVoiceTransition: Bool = false,
        deferStateNotify: Bool = false
    ) {
        if isEditable == active { isEditable = !active }
        if isSelectable == active { isSelectable = !active }
        if string != text {
            if animateVoiceTransition {
                let previous = string
                voiceFade.transition(from: previous, to: text, animated: true) {
                    self.setProgrammaticText(
                        text,
                        scrollToCaret: scrollToCaret,
                        deferStateNotify: deferStateNotify,
                        preserveVoiceFade: true
                    )
                }
            } else {
                setProgrammaticText(
                    text,
                    scrollToCaret: scrollToCaret,
                    deferStateNotify: deferStateNotify
                )
            }
        } else {
            if !animateVoiceTransition {
                voiceFade.reset(settledText: text)
            }
            syncMarkedTextState()
            recomputeHeight(deferStateNotify: deferStateNotify)
            if let caret = scrollToCaret {
                revealCaret(caret)
            }
        }
    }

    /// Smoothly fades in newly recovered voice text inserted while the composer is idle.
    func setVoiceInsertedText(_ value: String, animated: Bool) {
        let previous = string
        voiceFade.transition(from: previous, to: value, animated: animated) {
            self.setProgrammaticText(value, notifyHeightChange: false, preserveVoiceFade: true)
        }
    }

    func setProgrammaticText(
        _ value: String,
        scrollToCaret: Int? = nil,
        deferStateNotify: Bool = false,
        notifyHeightChange: Bool = true,
        preserveVoiceFade: Bool = false
    ) {
        if !preserveVoiceFade {
            voiceFade.reset(settledText: value)
        }
        isProgrammaticTextChange = true
        imeUpdateDepth += 1
        if hasMarkedText() {
            inputContext?.discardMarkedText()
            if hasMarkedText() {
                unmarkText()
            }
        }
        string = value
        imeUpdateDepth -= 1
        syncMarkedTextState()
        isProgrammaticTextChange = false
        if let storage = textStorage, storage.length > 0 {
            storage.beginEditing()
            storage.setAttributes(bodyAttributes, range: NSRange(location: 0, length: storage.length))
            storage.endEditing()
        }
        typingAttributes = bodyAttributes
        recomputeHeight(deferStateNotify: deferStateNotify, notifyHeightChange: notifyHeightChange)
        if let caret = scrollToCaret {
            revealCaret(caret)
        }
    }

    private func revealCaret(_ caret: Int) {
        if let lm = layoutManager, let tc = textContainer {
            lm.ensureLayout(for: tc)
        }
        let clamped = max(0, min(caret, (string as NSString).length))
        scrollRangeToVisible(NSRange(location: clamped, length: 0))
    }

    /// True when the full draft fits within the auto-grow ceiling (`ComposerMetrics.maxLines`),
    /// so the box grows upward to reveal new lines instead of scrolling line 1 out of view.
    private func contentFitsWithoutScrolling() -> Bool {
        if string.isEmpty { return true }
        let m = ComposerMetrics.self
        let line = m.lineHeight
        let maxH = CGFloat(ComposerFieldHeight.maxHeight(
            minHeight: Double(m.field),
            lineHeight: Double(line),
            maxLines: m.maxLines + m.additionalLines(expanded: self.state?.expandedDraft == true && self.state?.voicePhase == .idle, height: window?.contentView?.bounds.height ?? 0)
        ))
        guard let state, let lm = layoutManager, let tc = textContainer else { return true }
        guard let usableWidth = ComposerFieldHeight.usableTextContainerWidth(
            viewWidth: Double(frame.width),
            knownFieldWidth: Double(state.fieldWidth),
            horizontalInset: Double(textContainerInset.width)
        ) else { return true }
        let targetWidth = CGFloat(usableWidth)
        if abs(tc.containerSize.width - targetWidth) > 0.5 {
            tc.containerSize = NSSize(width: targetWidth, height: CGFloat.greatestFiniteMagnitude)
        }
        lm.ensureLayout(for: tc)
        let insetY = CGFloat(ComposerFieldHeight.verticalInset(minHeight: Double(m.field), lineHeight: Double(line)))
        return ceil(lm.usedRect(for: tc).height + 2 * insetY) <= maxH + 0.5
    }

    override func scrollToVisible(_ rect: NSRect) -> Bool {
        if contentFitsWithoutScrolling() {
            if let clip = enclosingScrollView?.contentView, abs(clip.bounds.origin.y) > 0.5 {
                clip.setBoundsOrigin(.zero)
            }
            return false
        }
        return super.scrollToVisible(rect)
    }

    override func setFrameSize(_ newSize: NSSize) {
        let widthChanged = abs(newSize.width - frame.width) > 0.5
        super.setFrameSize(newSize)
        if widthChanged { recomputeHeight(deferStateNotify: true) }
    }

    func recomputeHeight(deferStateNotify: Bool = false, notifyHeightChange: Bool = true) {
        guard let state else { return }
        let m = ComposerMetrics.self
        let line = m.lineHeight
        let insetY = CGFloat(ComposerFieldHeight.verticalInset(minHeight: Double(m.field), lineHeight: Double(line)))
        let maxH = CGFloat(ComposerFieldHeight.maxHeight(
            minHeight: Double(m.field),
            lineHeight: Double(line),
            maxLines: m.maxLines + m.additionalLines(expanded: self.state?.expandedDraft == true && self.state?.voicePhase == .idle, height: window?.contentView?.bounds.height ?? 0)
        ))
        let next: CGFloat
        let fitsWithoutScrolling: Bool
        if string.isEmpty {
            next = m.field
            fitsWithoutScrolling = true
        } else if let lm = layoutManager, let tc = textContainer {
            guard let usableWidth = ComposerFieldHeight.usableTextContainerWidth(
                viewWidth: Double(frame.width),
                knownFieldWidth: Double(state.fieldWidth),
                horizontalInset: Double(textContainerInset.width)
            ) else { return }
            let targetWidth = CGFloat(usableWidth)
            if abs(tc.containerSize.width - targetWidth) > 0.5 {
                tc.containerSize = NSSize(width: targetWidth, height: CGFloat.greatestFiniteMagnitude)
            }
            lm.ensureLayout(for: tc)
            let used = lm.usedRect(for: tc).height
            let needed = Double(used + 2 * insetY)
            fitsWithoutScrolling = ceil(needed) <= Double(maxH) + 0.5
            next = CGFloat(ComposerFieldHeight.clamped(
                measuredContentHeight: needed,
                isEmpty: false,
                minHeight: Double(m.field),
                lineHeight: Double(line),
                maxLines: m.maxLines + m.additionalLines(expanded: self.state?.expandedDraft == true && self.state?.voicePhase == .idle, height: window?.contentView?.bounds.height ?? 0)
            ))
        } else {
            next = m.field
            fitsWithoutScrolling = true
        }
        if fitsWithoutScrolling, let clip = enclosingScrollView?.contentView, abs(clip.bounds.origin.y) > 0.5 {
            clip.setBoundsOrigin(.zero)
        }
        guard abs(state.measuredFieldHeight - next) > 0.5 else { return }
        if deferStateNotify {
            guard !pendingDeferredHeight else { return }
            pendingDeferredHeight = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.pendingDeferredHeight = false
                self.recomputeHeight(deferStateNotify: false, notifyHeightChange: notifyHeightChange)
            }
        } else {
            state.measuredFieldHeight = next
            if notifyHeightChange { state.onFieldHeightChanged?() }
        }
    }

    override func mouseDown(with event: NSEvent) {
        if let phase = state?.voicePhase, phase != .idle {
            if phase == .recording { state?.onVoiceStop?() }
            return
        }
        super.mouseDown(with: event)
    }

    private func hasAttachments(_ pb: NSPasteboard) -> Bool {
        pb.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
            || ComposerView.hasPasteableImage(pb)
    }

    // NSTextView handles drops before its parent and would insert the file path as text.
    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        let pb = sender.draggingPasteboard
        if hasAttachments(pb) { return state?.onAttachments?(pb) ?? false }
        return super.performDragOperation(sender)
    }

    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)), state?.config.readOnly != true, hasAttachments(.general) {
            return true
        }
        return super.validateUserInterfaceItem(item)
    }

    override func paste(_ sender: Any?) {
        if hasAttachments(.general) {
            _ = state?.onAttachments?(.general)
            return
        }
        pasteAsPlainText(sender)
    }

    override func keyDown(with event: NSEvent) {
        // Never intercept while IME composition (e.g. Chinese Pinyin) is active.
        if hasMarkedText() {
            super.keyDown(with: event)
            return
        }
        if state?.completion?.items.isEmpty == false,
           event.modifierFlags.intersection([.shift, .option, .command, .control]) == .control {
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "n": if state?.onSpecialKey?(.down) == true { return }
            case "p", "b": if state?.onSpecialKey?(.up) == true { return }
            default: break
            }
        }
        if event.keyCode == 36 || event.keyCode == 76 { // Return / numpad Enter
            let intent = ReturnIntent.of(flags: UInt(event.modifierFlags.rawValue))
            if state?.onReturn?(intent) == true { return }
            if intent == .lineBreak {
                insertNewline(nil)
                return
            }
        }
        switch event.keyCode {
        case 53: // Escape
            if state?.onSpecialKey?(.escape) == true { return }
        case 48: // Tab
            if !event.hasEditingModifiers, state?.onSpecialKey?(.tab) == true { return }
        case 126: // Up arrow
            if !event.hasEditingModifiers, state?.onSpecialKey?(.up) == true { return }
        case 125: // Down arrow
            if !event.hasEditingModifiers, state?.onSpecialKey?(.down) == true { return }
        default:
            break
        }
        super.keyDown(with: event)
    }
}

#endif
