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
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 320, height: minH))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder

        let contentSize = scroll.contentSize
        let tv = MacComposerTextView(frame: NSRect(origin: .zero, size: contentSize))
        tv.state = state
        tv.delegate = context.coordinator
        tv.isRichText = false
        tv.importsGraphics = false
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticSpellingCorrectionEnabled = false
        tv.isContinuousSpellCheckingEnabled = false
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
        tv.setAccessibilityLabel("Message")
        tv.setAccessibilityIdentifier("composer-input")
        tv.applyTextStyle()

        scroll.documentView = tv
        state.textView = tv
        if !state.text.isEmpty {
            tv.setProgrammaticText(state.text)
        }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let tv = scroll.documentView as? MacComposerTextView else { return }
        tv.state = state
        if state.textView !== tv { state.textView = tv }
        if !tv.hasMarkedText(), tv.string != state.text {
            tv.setProgrammaticText(state.text)
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        let state: MacComposerState
        var pendingInsert: (location: Int, text: String, composing: Bool)?

        init(state: MacComposerState) { self.state = state }

        func textView(_ textView: NSTextView, shouldChangeTextIn affectedCharRange: NSRange, replacementString: String?) -> Bool {
            if let rep = replacementString {
                pendingInsert = (affectedCharRange.location, rep, textView.hasMarkedText())
            }
            return true
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? MacComposerTextView else { return }
            state.text = tv.string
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
    private var bodyAttributes: [NSAttributedString.Key: Any] = [:]

    func applyTextStyle() {
        let m = ComposerMetrics.self
        let font = m.bodyFont
        let line = m.lineHeight
        let insetY = max(6, (m.field - line) / 2)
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
        recomputeHeight()
    }

    func setProgrammaticText(_ value: String) {
        string = value
        if let storage = textStorage, storage.length > 0 {
            storage.beginEditing()
            storage.setAttributes(bodyAttributes, range: NSRange(location: 0, length: storage.length))
            storage.endEditing()
        }
        typingAttributes = bodyAttributes
        recomputeHeight()
    }

    override func setFrameSize(_ newSize: NSSize) {
        let widthChanged = abs(newSize.width - frame.width) > 0.5
        super.setFrameSize(newSize)
        if widthChanged { recomputeHeight() }
    }

    func recomputeHeight() {
        guard let state else { return }
        let m = ComposerMetrics.self
        let line = m.lineHeight
        let insetY = max(6, (m.field - line) / 2)
        let next: CGFloat
        if string.isEmpty {
            next = m.field
        } else if let lm = layoutManager, let tc = textContainer {
            lm.ensureLayout(for: tc)
            let used = lm.usedRect(for: tc).height
            let content = ceil(used + 2 * insetY)
            next = max(m.field, min(content, line * CGFloat(m.maxLines) + 2 * insetY))
        } else {
            next = m.field
        }
        if abs(state.measuredFieldHeight - next) > 0.5 {
            state.measuredFieldHeight = next
            state.onFieldHeightChanged?()
        }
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
