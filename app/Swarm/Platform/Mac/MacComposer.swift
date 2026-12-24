#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Native macOS Composer (SwiftUI Liquid Glass chrome + AppKit NSTextView field)

/// Native macOS composer laid over `SwarmWebView` inside `HostContainerView`.
/// Keeps the same public interface as the iOS `ComposerView` so `ChatWebHost` and `ChatView` share one call surface across both platforms.
@MainActor
final class ComposerView: NSView {
    var onEvent: ((ComposerEvent) -> Void)?
    /// The composer's `@` menu: every board agent for the draft's chat (`Mentions.rows`).
    var agentRows: ((String?, String) async -> [Mentions.Row])?
    var apiProvider: (() -> API?)?

    var agentLook: Look? {
        didSet {
            guard agentLook != oldValue else { return }
            state.agentLook = agentLook
            syncOverlayLayout()
        }
    }

    private(set) var config = ComposerConfig()
    // A promotion changes the session ID in place and keeps the same draft.
    private(set) var draftID = UUID()
    private(set) var page = ComposerPageState()
    let state = MacComposerState()

    // Tightly sized subviews so empty space around the panel passes clicks and scrolls straight
    // through to `SwarmWebView` underneath.
    private let panelHost: NSHostingView<MacComposerPanelView>
    private let downHost: NSHostingView<MacComposerDownView>
    private let completionHost: NSHostingView<MacComposerCompletionView>

    private var errorClear: Task<Void, Never>?
    private var draftTask: Task<Void, Never>?
    private var historyIndex = -1
    private var mentions: [(tag: String, id: String)] = []
    private var members: [(tag: String, id: String)] = []
    private var voiceRecordings: [String] = []
    private var completeSeq = 0
    private var completeDismissed: String?
    private var commandCache: (key: String, at: Date, list: [[String: Any]])?
    private var lastInsert: (location: Int, text: String, composing: Bool)?
    private nonisolated(unsafe) var defaultsObserver: NSObjectProtocol?

    override init(frame: NSRect) {
        panelHost = NSHostingView(rootView: MacComposerPanelView(state: state))
        downHost = NSHostingView(rootView: MacComposerDownView(state: state))
        completionHost = NSHostingView(rootView: MacComposerCompletionView(state: state))
        super.init(frame: frame)
        wantsLayer = true
        registerForDraggedTypes([.fileURL, .png, .tiff])

        for host in [panelHost, downHost, completionHost] {
            host.wantsLayer = true
            host.layer?.backgroundColor = NSColor.clear.cgColor
            addSubview(host)
        }
        downHost.isHidden = true
        completionHost.isHidden = true

        wireStateCallbacks()
        defaultsObserver = NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                let scale = ComposerMetrics.textScale
                if abs(scale - self.state.textScale) > 0.001 {
                    self.state.textScale = scale
                    self.state.textView?.applyTextStyle()
                    self.relayout()
                }
            }
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        if let defaultsObserver { NotificationCenter.default.removeObserver(defaultsObserver) }
    }

    // MARK: Public surface matching iOS ComposerView

    var isEditing: Bool {
        guard let tv = state.textView, let win = tv.window else { return false }
        return win.firstResponder === tv
    }

    var text: String { state.text }
    var isRecording: Bool { state.voicePhase != .idle }

    override var isFlipped: Bool { true }

    /// The panel's frame in `ComposerView` coordinates (top-left origin, matching `WKWebView`).
    var panelFrame: CGRect {
        let col = column
        let h = panelOnlyHeight
        let bottomPad = bottomPadding(safeBottom: 0)
        let yFromTop = max(0, bounds.height - bottomPad - h)
        return CGRect(x: col.x, y: yFromTop, width: col.width, height: h)
    }

    func bottomPadding(safeBottom: CGFloat) -> CGFloat {
        max(14, safeBottom)
    }

    /// Total height of the bottom stack (panel + optional error pill + optional voice draft rows).
    var contentHeight: CGFloat {
        guard config.screen != .none else { return 0 }
        let m = ComposerMetrics.self
        var h: CGFloat = config.readOnly ? 46 : panelOnlyHeight
        if state.activeError != nil { h += 26 + m.stackGap }
        if !state.voiceDrafts.isEmpty {
            h += CGFloat(state.voiceDrafts.count) * (40 + 6) + m.stackGap - 6
        }
        return h
    }

    private var panelOnlyHeight: CGFloat {
        let m = ComposerMetrics.self
        let strip: CGFloat = state.attachments.isEmpty ? 0 : (56 + 12)
        let quote: CGFloat = (state.pendingQuote != nil && config.screen == .chat && !config.readOnly)
            ? (m.quoteInset + m.quoteHeight + m.quoteGap) : 0
        let fieldH = max(m.field, state.measuredFieldHeight)
        return 2 * m.pad + strip + quote + fieldH + m.rowGap + m.toolbar
    }

    private var column: (x: CGFloat, width: CGFloat) {
        let side = ComposerMetrics.side
        let width = min(ComposerMetrics.readWidth, max(0, bounds.width - 2 * side))
        return (((bounds.width - width) / 2).rounded(), width)
    }

    /// A new screen or chat resets the draft to `draft`; the same chat keeps what is typed.
    func configure(_ next: ComposerConfig, draft: String?) {
        let changed = next.screen != config.screen || next.sessionId != config.sessionId
        if changed {
            flushDraft()
            draftID = UUID()
            if state.voicePhase != .idle { exitVoice(restore: true) }
            state.attachments = []
            state.pendingQuote = nil
            state.errorText = nil
            historyIndex = -1
            mentions = []
            voiceRecordings = []
            page = ComposerPageState()
            state.page = page
            closeComplete()
            if draft == nil { setText("") }
        }
        let wasReadOnly = config.readOnly
        config = next
        state.config = next
        if next.readOnly, !wasReadOnly, state.voicePhase != .idle { exitVoice(restore: true) }
        if let draft {
            if next.screen == .chat {
                let split = ComposerQuote.splitDraft(draft)
                state.pendingQuote = split.quote
                setText(split.body)
            } else {
                state.pendingQuote = nil
                setText(draft)
            }
        }
        isHidden = next.screen == .none
        relayout()
    }

    func promote(to sessionId: String) {
        config.sessionId = sessionId
        state.config.sessionId = sessionId
    }

    func setMembers(_ list: [(label: String, name: String, conversation: String?)]) {
        members = list.filter { $0.conversation != nil && $0.conversation != config.sessionId && !$0.name.isEmpty }
            .map { (tag: "@" + ($0.label.isEmpty ? $0.name : $0.label), id: $0.name) }
            .sorted { $0.tag.count > $1.tag.count }
    }

    func setPageState(_ next: ComposerPageState) {
        guard next != page else { return }
        page = next
        state.page = next
        syncOverlayLayout()
    }

    func focus(caret: Int? = nil, quiet: Bool = false) {
        guard state.voicePhase == .idle, !config.readOnly, config.screen != .none else { return }
        let apply: @MainActor @Sendable () -> Void = { [weak self] in
            guard let self, let tv = self.state.textView, let win = tv.window else { return }
            if win.firstResponder !== tv { win.makeFirstResponder(tv) }
            let length = (tv.string as NSString).length
            tv.setSelectedRange(NSRange(location: min(length, caret ?? length), length: 0))
        }
        if state.textView?.window != nil { apply() } else { DispatchQueue.main.async(execute: apply) }
    }

    func blur() {
        guard let tv = state.textView, let win = tv.window, win.firstResponder === tv else { return }
        win.makeFirstResponder(nil)
    }

    func clearDraft(animated: Bool = false) {
        draftTask?.cancel()
        draftTask = nil
        historyIndex = -1
        voiceRecordings = []
        state.attachments = []
        state.pendingQuote = nil
        state.errorText = nil
        setText("")
        relayout(animated: animated)
    }

    /// Sets the single embedded reply quote pill above the typing area.
    @discardableResult
    func insertQuote(_ raw: String, focus wantsFocus: Bool, unique: Bool) -> Bool {
        guard config.screen == .chat, !config.readOnly else { return false }
        guard let normalized = ComposerQuote.normalize(raw) else { return false }
        if unique, state.pendingQuote == normalized { return false }
        state.pendingQuote = normalized
        if wantsFocus { focus() }
        scheduleDraftSync()
        relayout(animated: true)
        return true
    }

    @discardableResult
    func appendAttachments(_ list: [(id: String, attachment: Attachment)]) -> Int {
        guard !list.isEmpty else { return 0 }
        showError(nil)
        var added = 0
        for entry in list {
            if state.attachments.count >= ImagePrep.maxAttachments {
                showError("Up to \(ImagePrep.maxAttachments) attachments per message")
                break
            }
            let thumb = entry.attachment.isImage ? PlatformImage.decoded(entry.attachment.data) : nil
            state.attachments.append(MacComposerAttachment(id: entry.id, attachment: entry.attachment, thumb: thumb))
            added += 1
        }
        historyIndex = -1
        relayout(animated: true)
        return added
    }

    @discardableResult
    func addFiles(_ items: [Attachment]) -> Int {
        appendAttachments(items.map { (ChatMediaCache.shared.saveDraft($0), $0) })
    }

    func submit(_ mode: String) {
        guard !config.readOnly, config.screen != .none, state.voicePhase == .idle else { return }
        let raw = expandMentions(state.text.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !raw.isEmpty || !state.attachments.isEmpty else { return }
        closeComplete()
        mentions = []
        let composed = ComposerQuote.compose(quote: state.pendingQuote, body: raw)
        let body = Self.appendVoiceRecordings(composed, voiceRecordings)
        voiceRecordings = []
        let atts = state.attachments.map {
            IncomingAttachment(id: $0.id, name: $0.attachment.name, mime: $0.attachment.mime, dataBase64: nil)
        }
        onEvent?(.send(text: body, mode: mode == "queue" ? "queue" : "steer", attachments: atts))
        clearDraft(animated: true)
        onEvent?(.draftChanged(""))
    }

    func handleEscape() -> Bool {
        if state.completion != nil {
            completeDismissed = state.completion?.key
            closeComplete()
            return true
        }
        if handleVoiceEscape() { return true }
        if config.screen == .chat, !config.readOnly, config.working {
            onEvent?(.stop)
            return true
        }
        return false
    }

    func handleUnfocusedEnter() -> Bool {
        guard !config.readOnly, config.screen != .none, state.voicePhase == .idle, canSendNow else { return false }
        focus(quiet: true)
        submit("steer")
        return true
    }

    func toggleVoice() {
        if state.voicePhase == .idle { startVoice() } else { _ = handleVoiceEnter() }
    }

    func handleVoiceEnter() -> Bool {
        guard state.voicePhase == .recording else { return false }
        state.voiceEditAfter = true
        return finishVoice("stop")
    }

    func handleVoiceEscape() -> Bool {
        guard state.voicePhase != .idle else { return false }
        let caret = (state.voicePreBefore as NSString).length
        exitVoice(restore: true)
        onEvent?(.voiceCancel)
        focus(caret: caret, quiet: true)
        return true
    }

    func handleVoiceEvent(_ msg: [String: Any]) {
        switch msg["kind"] as? String {
        case "drafts":
            let items = (msg["items"] as? [[String: Any]]) ?? []
            state.voiceDrafts = items.compactMap { d in
                guard let id = d["id"] as? String else { return nil }
                return MacVoiceDraft(id: id, seconds: (d["seconds"] as? Int) ?? 0, state: (d["state"] as? String) ?? "")
            }
            relayout()
        case "level":
            guard state.voicePhase == .recording else { return }
            state.pushWaveLevel(CGFloat((msg["level"] as? Double) ?? 0))
        case "partial":
            guard state.voicePhase != .idle else { return }
            state.voiceText = (msg["text"] as? String) ?? ""
            state.voiceUtterances = ((msg["utterances"] as? [[String: Any]]) ?? []).compactMap { u in
                guard let t = u["text"] as? String else { return nil }
                return (t, (u["definite"] as? Bool) ?? false)
            }
            state.refreshVoicePreview()
            state.textView?.syncVoiceDisplay(active: true, text: state.voicePreviewText, scrollToCaret: state.voicePreviewCaret)
            relayout(animated: true)
        case "finalizing":
            guard state.voicePhase != .idle else { return }
            state.voicePhase = .finalizing
            if let mode = msg["mode"] as? String, mode == "send" || mode == "stop" { state.voiceFinishMode = mode }
            state.refreshVoicePreview()
            state.textView?.syncVoiceDisplay(active: true, text: state.voicePreviewText, scrollToCaret: state.voicePreviewCaret)
        case "final":
            let ack = { if let id = msg["draftId"] as? String { self.onEvent?(.voiceDelivered(id)) } }
            let finalText = ((msg["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if state.voicePhase == .idle {
                if !finalText.isEmpty {
                    if let path = msg["audioPath"] as? String { voiceRecordings.append(path) }
                    setText(Self.insertVoiceText(state.text, "", finalText).text)
                    scheduleDraftSync()
                }
                ack()
                return
            }
            ack()
            let mode = (msg["mode"] as? String).flatMap { $0 == "send" || $0 == "stop" ? $0 : nil } ?? state.voiceFinishMode
            let pre = state.voicePreDraft, before = state.voicePreBefore, after = state.voicePreAfter
            let editAfter = state.voiceEditAfter
            if !finalText.isEmpty, let path = msg["audioPath"] as? String { voiceRecordings.append(path) }
            if mode == "send" {
                if finalText.isEmpty {
                    exitVoice(restore: true)
                    return
                }
                let combined = Self.insertVoiceText(before, after, finalText).text
                exitVoice(finalText: combined)
                submit("steer")
                return
            }
            let (combined, caret) = finalText.isEmpty ? (pre, (before as NSString).length) : Self.insertVoiceText(before, after, finalText)
            exitVoice(finalText: combined, scrollToCaret: caret)
            if editAfter { focus(caret: caret, quiet: true) }
            scheduleDraftSync()
        case "cancelled":
            guard state.voicePhase != .idle else { return }
            exitVoice(restore: true)
        case "error":
            if state.voicePhase != .idle { exitVoice(restore: true) }
            showError((msg["message"] as? String) ?? "Voice input failed", clearAfter: 4)
        default:
            break
        }
    }

    // MARK: Layout & hit-testing

    override func layout() {
        super.layout()
        syncOverlayLayout()
    }

    private func relayout(animated: Bool = false) {
        syncOverlayLayout()
        onEvent?(.layout(animated: animated))
    }

    private func syncOverlayLayout() {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let col = column
        state.fieldWidth = max(0, col.width - 2 * ComposerMetrics.pad)
        let bottomPad = bottomPadding(safeBottom: 0)
        let stackH = contentHeight
        let stackTop = max(0, bounds.height - bottomPad - stackH)
        panelHost.isHidden = config.screen == .none
        panelHost.frame = CGRect(x: col.x, y: stackTop, width: col.width, height: stackH)

        let showDown = page.below != nil && agentLook != nil && config.screen == .chat && !isHidden
        downHost.isHidden = !showDown
        if showDown {
            let side: CGFloat = 28
            let x = col.x + col.width - side - 6
            let y = max(0, stackTop - 10 - side)
            downHost.frame = CGRect(x: x, y: y, width: side, height: side)
        }

        if let comp = state.completion, !comp.items.isEmpty, !isHidden {
            let top = max(safeAreaInsets.top, window.map { convert($0.contentLayoutRect, from: nil).minY } ?? 0)
            let h = CompletionLayout.height(count: comp.items.count, available: stackTop - 8 - top, maxRows: 5)
            let y = stackTop - 8 - h
            completionHost.isHidden = h == 0
            completionHost.frame = CGRect(x: col.x, y: y, width: col.width, height: h)
        } else {
            completionHost.isHidden = true
        }
    }

    /// Pass clicks outside the tight composer subviews straight through to `SwarmWebView`.
    /// AppKit passes `point` in the superview's coordinate system; convert into `self` first and
    /// forward that point directly to each child's `hitTest(_:)` (which expects its superview's coords).
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden else { return nil }
        let local = convert(point, from: superview)
        guard bounds.contains(local) else { return nil }
        for sub in [completionHost, downHost, panelHost] where !sub.isHidden {
            if sub.frame.contains(local), let hit = sub.hitTest(local) {
                return hit
            }
        }
        return nil
    }

    // MARK: Drag & Drop

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        guard !config.readOnly, config.screen != .none else { return [] }
        state.isDropTargeted = true
        return .copy
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) {
        state.isDropTargeted = false
    }

    override func draggingEnded(_ sender: any NSDraggingInfo) {
        state.isDropTargeted = false
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        state.isDropTargeted = false
        return importAttachments(from: sender.draggingPasteboard)
    }

    // MARK: Internal actions & state wiring

    private var canSendNow: Bool {
        !state.attachments.isEmpty || !state.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func wireStateCallbacks() {
        state.onTextEdited = { [weak self] text, insert in
            guard let self else { return }
            self.lastInsert = insert
            self.historyIndex = -1
            if !self.voiceRecordings.isEmpty, text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                self.voiceRecordings = []
            }
            if self.state.errorText != nil { self.showError(nil) }
            self.updateComplete(typed: true)
            self.scheduleDraftSync()
        }
        state.onSelectionChanged = { [weak self] in
            guard let self, self.state.completion != nil else { return }
            self.updateComplete(typed: false)
        }
        state.onFieldHeightChanged = { [weak self] in
            self?.relayout(animated: true)
        }
        state.onInteraction = { [weak self] in self?.onEvent?(.interaction) }
        state.onReturn = { [weak self] intent in
            guard let self else { return false }
            if let menu = self.state.completion, intent == .send {
                switch ReturnIntent.completionAction(loading: menu.loading, hasMatches: !menu.items.isEmpty,
                                                     visible: !self.completionHost.isHidden) {
                case .pick: self.pickComplete(menu.index); return true
                case .wait: return true
                case .send: break
                }
            }
            switch intent {
            case .send: self.submit("steer"); return true
            case .queue: self.submit("queue"); return true
            case .lineBreak: return false
            }
        }
        state.onSpecialKey = { [weak self] key in self?.handleSpecialKey(key) ?? false }
        state.onAttachments = { [weak self] in self?.importAttachments(from: $0) ?? false }
        state.onDismissQuote = { [weak self] in
            guard let self else { return }
            self.state.pendingQuote = nil
            self.scheduleDraftSync()
            self.relayout(animated: true)
        }
        state.onRemoveAttachment = { [weak self] id in
            guard let self else { return }
            self.state.attachments.removeAll { $0.id == id }
            self.relayout(animated: true)
        }
        state.onPreviewAttachment = { [weak self] id in
            guard let self else { return }
            let images = self.state.attachments.filter { $0.thumb != nil }
            let index = images.firstIndex { $0.id == id } ?? 0
            self.onEvent?(.previewImages(urls: images.map { "swarm://draft/\($0.id)" }, index: index))
        }
        state.onAction = { [weak self] in
            guard let self else { return }
            switch self.state.actionKind {
            case .send: self.submit("steer")
            case .stop: self.onEvent?(.stop)
            case .voice: self.startVoice()
            default: break
            }
        }
        state.onContinue = { [weak self] in
            guard let self, self.config.screen == .chat, !self.config.readOnly, !self.config.working else { return }
            self.page.canContinue = false
            self.state.page.canContinue = false
            self.onEvent?(.continueTurn)
        }
        state.onProgress = { [weak self] in
            self?.closeComplete()
            self?.onEvent?(.toggleProgress)
        }
        state.onScrollToBottom = { [weak self] in self?.onEvent?(.scrollToBottom) }
        state.onModelPicker = { [weak self] in
            guard let self else { return }
            self.onEvent?(.modelPicker(self.panelFrame))
        }
        state.onPickPhotos = { [weak self] in self?.onEvent?(.pickPhotos) }
        state.onPickFiles = { [weak self] in self?.onEvent?(.pickFiles) }
        state.onStartVoice = { [weak self] in self?.startVoice() }
        state.onVoiceCancel = { [weak self] in _ = self?.finishVoice("cancel") }
        state.onVoiceStop = { [weak self] in
            self?.state.voiceEditAfter = true
            _ = self?.finishVoice("stop")
        }
        state.onVoiceSend = { [weak self] in _ = self?.finishVoice("send") }
        state.onVoiceDraftOp = { [weak self] id, op in self?.onEvent?(.voiceDraft(id: id, op: op)) }
        state.onPickCompletion = { [weak self] idx in self?.pickComplete(idx) }
        state.onHoverCompletion = { [weak self] idx in
            guard var comp = self?.state.completion, comp.items.indices.contains(idx) else { return }
            comp.index = idx
            self?.state.completion = comp
        }
    }

    private func setText(_ value: String) {
        state.text = value
        if let tv = state.textView {
            if state.voicePhase == .idle { tv.setProgrammaticText(value) }
        } else if value.isEmpty {
            state.measuredFieldHeight = ComposerMetrics.field
        }
        relayout()
    }

    private func showError(_ message: String?, clearAfter seconds: Double = 0) {
        errorClear?.cancel()
        state.errorText = message
        relayout(animated: true)
        guard let message, seconds > 0 else { return }
        errorClear = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard let self, !Task.isCancelled, self.state.errorText == message else { return }
            self.state.errorText = nil
            self.relayout(animated: true)
        }
    }

    private func persistedDraft() -> String {
        ComposerQuote.compose(quote: state.pendingQuote, body: state.text)
    }

    private func scheduleDraftSync() {
        guard (config.screen == .chat && config.sessionId != nil) else { return }
        draftTask?.cancel()
        draftTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard let self, !Task.isCancelled else { return }
            self.draftTask = nil
            self.onEvent?(.draftChanged(self.persistedDraft()))
        }
    }

    func flushDraft() {
        guard draftTask != nil else { return }
        draftTask?.cancel()
        draftTask = nil
        onEvent?(.draftChanged(persistedDraft()))
    }

    /// True when the pasteboard carries a genuine image/screenshot rather than rich text from
    /// spreadsheets or document editors that also export `.pdf` or `.rtf` alongside `.string`.
    static func hasPasteableImage(_ pb: NSPasteboard) -> Bool {
        guard pb.canReadObject(forClasses: [NSImage.self], options: nil) else { return false }
        let types = pb.types ?? []
        let hasString = types.contains(.string)
        let hasRichText = types.contains(.rtf) || types.contains(.rtfd) || types.contains(.html)
        let hasBitmap = types.contains(.png) || types.contains(.tiff)
        if hasString && (hasRichText || !hasBitmap) { return false }
        return true
    }

    private func importAttachments(from pb: NSPasteboard) -> Bool {
        guard !config.readOnly, config.screen == .chat else { return false }
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            prepareAttachments { await ImagePrep.files(urls) }
            return true
        }
        guard Self.hasPasteableImage(pb) else { return false }
        let images = (pb.readObjects(forClasses: [NSImage.self], options: nil) as? [NSImage]) ?? []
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

    private func handleSpecialKey(_ key: MacComposerSpecialKey) -> Bool {
        if var comp = state.completion, !completionHost.isHidden || key == .escape {
            switch key {
            case .escape:
                completeDismissed = comp.key
                closeComplete()
                return true
            case .down where !comp.items.isEmpty:
                comp.index = (comp.index + 1) % comp.items.count
                state.completion = comp
                return true
            case .up where !comp.items.isEmpty:
                comp.index = (comp.index - 1 + comp.items.count) % comp.items.count
                state.completion = comp
                return true
            case .tab where !comp.items.isEmpty:
                pickComplete(comp.index)
                return true
            default:
                break
            }
        }
        switch key {
        case .escape:
            return handleEscape()
        case .up:
            return historyKey(up: true)
        case .down:
            return historyKey(up: false)
        case .tab:
            return false
        }
    }

    private func historyKey(up: Bool) -> Bool {
        guard state.attachments.isEmpty, state.completion == nil else { return false }
        let history = page.history
        if up, state.text.isEmpty || historyIndex >= 0, !history.isEmpty {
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
        let split = ComposerQuote.splitDraft(value)
        state.pendingQuote = split.quote
        setText(split.body)
        historyIndex = index
        focus(quiet: true)
        scheduleDraftSync()
    }

    // MARK: / and @ completion

    private func findToken() -> MacCompletion? {
        guard let tv = state.textView else { return nil }
        let sel = tv.selectedRange()
        guard sel.length == 0,
              let t = ComposerTrigger.token(in: tv.string as NSString, caret: sel.location) else { return nil }
        return MacCompletion(kind: t.kind == .slash ? .slash : .mention, range: t.range, query: t.query)
    }

    private func updateComplete(typed: Bool) {
        let candidate = findToken()
        guard isEditing, !config.readOnly, config.screen != .none, state.voicePhase == .idle,
              let token = candidate else {
            if candidate == nil { completeDismissed = nil }
            closeComplete()
            return
        }
        if completeDismissed == token.key { closeComplete(); return }
        if state.completion?.key != token.key,
           !(typed && lastInsert.map({ ComposerTrigger.typed($0.text, at: $0.location, composing: $0.composing, token: token.range) }) == true) {
            closeComplete()
            return
        }
        completeDismissed = nil
        if let prev = state.completion, prev.key == token.key, prev.query == token.query { return }
        state.completion = token
        completionHost.isHidden = true
        completeSeq += 1
        let seq = completeSeq
        let session = config.screen == .chat ? config.sessionId : nil
        Task { @MainActor [weak self] in
            guard let self, seq == self.completeSeq else { return }
            let items: [MacCompletionItem]
            switch token.kind {
            case .slash: items = await self.commands(session: session, query: token.query)
            case .mention: items = await self.agents(session: session, query: token.query)
            }
            guard seq == self.completeSeq, var current = self.state.completion else { return }
            current.loading = false
            current.items = items
            current.index = min(current.index, max(0, items.count - 1))
            self.state.completion = current
            self.syncOverlayLayout()
        }
    }

    private func agents(session: String?, query: String) async -> [MacCompletionItem] {
        guard let agentRows else { return [] }
        return await agentRows(session, query).map { r in
            MacCompletionItem(kind: .agent(name: r.name, session: r.session, look: r.look),
                              label: r.label.isEmpty ? r.name : r.label, detail: r.detail)
        }
    }

    private func commands(session: String?, query: String) async -> [MacCompletionItem] {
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
            MacCompletionItem(kind: .command($0.name), label: "/" + $0.name, detail: $0.detail)
        }
    }

    private func closeComplete() {
        completeSeq += 1
        guard state.completion != nil else { return }
        state.completion = nil
        syncOverlayLayout()
    }

    private func pickComplete(_ index: Int) {
        guard let current = state.completion, !current.loading, current.items.indices.contains(index),
              let tv = state.textView else { return }
        let item = current.items[index]
        let insert: String
        switch item.kind {
        case .command(let name):
            insert = "/\(name) "
        case .agent(let name, let session, _):
            let tag = "@" + item.label
            mentions = mentions.filter { $0.tag != tag } + [(tag, name)]
            onEvent?(.mentioned(name: name, session: session))
            insert = tag + " "
        }
        let ns = tv.string as NSString
        guard NSMaxRange(current.range) <= ns.length else { closeComplete(); return }
        let updated = ns.replacingCharacters(in: current.range, with: insert)
        state.text = updated
        tv.setProgrammaticText(updated)
        tv.setSelectedRange(NSRange(location: current.range.location + (insert as NSString).length, length: 0))
        completeDismissed = nil
        closeComplete()
        scheduleDraftSync()
        relayout(animated: true)
    }

    // MARK: Voice

    private func startVoice() {
        guard config.screen == .chat,
              !config.readOnly, state.voicePhase == .idle, !isHidden else { return }
        closeComplete()
        showError(nil)
        let draft = state.text
        let ns = draft as NSString
        let sel = isEditing ? (state.textView?.selectedRange() ?? NSRange(location: ns.length, length: 0)) : NSRange(location: ns.length, length: 0)
        let start = min(ns.length, sel.location)
        let end = min(ns.length, NSMaxRange(sel))
        state.voicePreDraft = draft
        state.voicePreBefore = ns.substring(to: start)
        state.voicePreAfter = ns.substring(from: end)
        state.voiceText = ""
        state.voiceUtterances = []
        state.voicePhase = .recording
        state.voiceFinishMode = "send"
        state.voiceEditAfter = false
        state.resetWave()
        state.refreshVoicePreview()
        blur()
        state.textView?.syncVoiceDisplay(active: true, text: state.voicePreviewText, scrollToCaret: nil)
        relayout(animated: true)
        onEvent?(.voiceStart)
    }

    @discardableResult
    private func finishVoice(_ action: String) -> Bool {
        guard state.voicePhase == .recording else { return false }
        if action == "cancel" {
            exitVoice(restore: true)
            onEvent?(.voiceCancel)
            return true
        }
        state.voicePhase = .finalizing
        state.voiceFinishMode = action
        state.refreshVoicePreview()
        state.textView?.syncVoiceDisplay(active: true, text: state.voicePreviewText, scrollToCaret: state.voicePreviewCaret)
        onEvent?(.voiceEnd(mode: action))
        return true
    }

    private func exitVoice(restore: Bool) {
        exitVoice(finalText: restore ? state.voicePreDraft : nil, scrollToCaret: nil)
    }

    private func exitVoice(finalText: String?, scrollToCaret: Int? = nil) {
        state.voicePhase = .idle
        state.voiceFinishMode = "send"
        state.voiceText = ""
        state.voiceUtterances = []
        state.voicePreviewText = ""
        state.voicePreviewCaret = nil
        if let finalText {
            state.text = finalText
        }
        if let tv = state.textView {
            tv.syncVoiceDisplay(active: false, text: state.text, scrollToCaret: scrollToCaret)
        } else if state.text.isEmpty {
            state.measuredFieldHeight = ComposerMetrics.field
        }
        relayout(animated: true)
    }

    // MARK: Mention expansion & voice text assembly

    private func expandMentions(_ text: String) -> String {
        ComposerTextHelpers.expandMentions(text, tags: members + mentions)
    }

    static func appendVoiceRecordings(_ text: String, _ paths: [String]) -> String {
        ComposerTextHelpers.appendVoiceRecordings(text, paths)
    }

    static func insertVoiceText(_ before: String, _ after: String, _ voiceText: String) -> (text: String, caret: Int) {
        ComposerTextHelpers.insertVoiceText(before, after, voiceText)
    }
}

#endif
