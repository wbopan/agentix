#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Native macOS Composer (SwiftUI Liquid Glass chrome + AppKit NSTextView field)

/// Native macOS composer laid over `SwarmWebView` inside `HostContainerView`.
/// Keeps the same public interface as the iOS `ComposerView` so `ChatWebHost`, `ChatView`, and
/// `HomeView` share one call surface across both platforms.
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
        let fieldH = state.voicePhase != .idle
            ? max(m.field, min(140, state.measuredFieldHeight))
            : max(m.field, state.measuredFieldHeight)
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

    func appendAttachments(_ list: [(id: String, attachment: Attachment)]) {
        guard !list.isEmpty else { return }
        showError(nil)
        for entry in list {
            if state.attachments.count >= ImagePrep.maxAttachments {
                showError("Up to \(ImagePrep.maxAttachments) attachments per message")
                break
            }
            let thumb = entry.attachment.isImage ? PlatformImage.decoded(entry.attachment.data) : nil
            state.attachments.append(MacComposerAttachment(id: entry.id, attachment: entry.attachment, thumb: thumb))
        }
        historyIndex = -1
        relayout(animated: true)
    }

    func addFiles(_ items: [Attachment]) {
        appendAttachments(items.map { (ChatMediaCache.shared.saveDraft($0), $0) })
    }

    func submit(_ mode: String) {
        guard !config.readOnly, !config.sending, config.screen != .none else { return }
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
        if config.screen == .home {
            config.sending = true
            state.config.sending = true
            state.errorText = nil
            onEvent?(.createSession(text: body, attachments: atts))
            return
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
            relayout(animated: true)
        case "finalizing":
            guard state.voicePhase != .idle else { return }
            state.voicePhase = .finalizing
            if let mode = msg["mode"] as? String, mode == "send" || mode == "stop" { state.voiceFinishMode = mode }
            state.refreshVoicePreview()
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
            let h = min(220, CGFloat(comp.items.count) * 38 + 10)
            let y = max(0, stackTop - 8 - h)
            completionHost.isHidden = false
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
        guard !config.readOnly, config.screen != .none else { return false }
        let pb = sender.draggingPasteboard
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            Task { @MainActor [weak self] in
                let files = await ImagePrep.files(urls)
                self?.addFiles(files)
            }
            return true
        }
        if let image = pb.readObjects(forClasses: [NSImage.self], options: nil)?.first as? NSImage,
           let data = image.pngData() {
            Task { @MainActor [weak self] in
                let name = ImageCounter.nextName(prefix: "image", ext: "png")
                if let att = await ImagePrep.normalizeAsync(data: data, name: name, mime: "image/png") {
                    self?.addFiles([att])
                }
            }
            return true
        }
        return false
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
            if self.state.completion != nil, intent == .send {
                self.pickComplete(self.state.completion?.index ?? 0)
                return true
            }
            switch intent {
            case .send: self.submit("steer"); return true
            case .queue: self.submit("queue"); return true
            case .lineBreak: return false
            }
        }
        state.onSpecialKey = { [weak self] key in self?.handleSpecialKey(key) ?? false }
        state.onPasteImages = { [weak self] in self?.pasteImages() ?? false }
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
            guard var comp = self?.state.completion else { return }
            comp.index = idx
            self?.state.completion = comp
        }
    }

    private func setText(_ value: String) {
        state.text = value
        state.textView?.setProgrammaticText(value)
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
        guard config.screen == .home || (config.screen == .chat && config.sessionId != nil) else { return }
        draftTask?.cancel()
        draftTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard let self, !Task.isCancelled else { return }
            self.draftTask = nil
            self.onEvent?(.draftChanged(self.persistedDraft()))
        }
    }

    private func flushDraft() {
        guard draftTask != nil else { return }
        draftTask?.cancel()
        draftTask = nil
        onEvent?(.draftChanged(persistedDraft()))
    }

    /// True when the pasteboard carries a genuine image/screenshot rather than rich text from
    /// spreadsheets or document editors that also export `.pdf` or `.rtf` alongside `.string`.
    static func hasPasteableImage(_ pb: NSPasteboard = .general) -> Bool {
        guard pb.canReadObject(forClasses: [NSImage.self], options: nil) else { return false }
        let types = pb.types ?? []
        let hasString = types.contains(.string)
        let hasRichText = types.contains(.rtf) || types.contains(.rtfd) || types.contains(.html)
        let hasBitmap = types.contains(.png) || types.contains(.tiff)
        if hasString && (hasRichText || !hasBitmap) { return false }
        return true
    }

    private func pasteImages() -> Bool {
        guard !config.readOnly else { return false }
        if let urls = NSPasteboard.general.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            Task { @MainActor [weak self] in
                let files = await ImagePrep.files(urls)
                self?.addFiles(files)
            }
            return true
        }
        guard Self.hasPasteableImage() else { return false }
        let images = (NSPasteboard.general.readObjects(forClasses: [NSImage.self], options: nil) as? [NSImage]) ?? []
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

    private func handleSpecialKey(_ key: MacComposerSpecialKey) -> Bool {
        if var comp = state.completion {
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
        var next = token
        if let prev = state.completion, prev.kind == token.kind {
            next.items = prev.items
            next.index = prev.query == token.query ? prev.index : 0
        }
        state.completion = next
        completeSeq += 1
        let seq = completeSeq
        let session = config.screen == .chat ? config.sessionId : nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            let items: [MacCompletionItem]
            switch token.kind {
            case .slash: items = await self.commands(session: session, query: token.query)
            case .mention: items = await self.agents(session: session, query: token.query)
            }
            guard seq == self.completeSeq, var current = self.state.completion else { return }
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
                              title: r.label.isEmpty ? r.name : r.label, detail: r.detail)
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
            return MacCompletionItem(kind: .command(c["name"] as? String ?? ""),
                                     title: "/" + (c["name"] as? String ?? ""),
                                     detail: c["description"] as? String ?? "")
        }
    }

    private func closeComplete() {
        completeSeq += 1
        guard state.completion != nil else { return }
        state.completion = nil
        syncOverlayLayout()
    }

    private func pickComplete(_ index: Int) {
        guard let current = state.completion, current.items.indices.contains(index),
              let tv = state.textView else { closeComplete(); return }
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
        guard (config.screen == .chat || config.screen == .home),
              !config.readOnly, !config.sending, state.voicePhase == .idle, !isHidden else { return }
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
        onEvent?(.voiceEnd(mode: action))
        return true
    }

    private func exitVoice(restore: Bool) {
        let restored = state.voicePreDraft
        state.voicePhase = .idle
        state.voiceFinishMode = "send"
        state.voiceText = ""
        state.voiceUtterances = []
        state.voicePreviewText = ""
        if restore { setText(restored) }
        relayout(animated: true)
    }

    // MARK: Mention expansion & voice text assembly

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

    static func appendVoiceRecordings(_ text: String, _ paths: [String]) -> String {
        guard !paths.isEmpty else { return text }
        let block = "<voice-recording>\n" +
            "The message above is a voice transcript and may contain recognition errors. Original recording:\n" +
            paths.joined(separator: "\n") + "\n" +
            "If any part of the transcript is unclear or doesn't make sense, read the audio to check. Don't mention the audio or the transcript in your reply.\n" +
            "</voice-recording>"
        return text.isEmpty ? block : text + "\n\n" + block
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
}

// MARK: - Observable State

enum MacComposerSpecialKey { case up, down, tab, escape }

struct MacComposerAttachment: Identifiable {
    let id: String
    let attachment: Attachment
    let thumb: NSImage?
}

struct MacVoiceDraft: Identifiable, Equatable {
    let id: String
    let seconds: Int
    let state: String
}

struct MacCompletionItem: Identifiable {
    enum Kind {
        case command(String)
        case agent(name: String, session: String?, look: Look)
    }
    let id = UUID()
    var kind: Kind
    var title: String
    var detail: String
}

struct MacCompletion {
    enum Kind { case slash, mention }
    var kind: Kind
    var range: NSRange
    var query: String
    var items: [MacCompletionItem] = []
    var index = 0
    var key: String { "\(kind):\(range.location)" }
}

@MainActor @Observable
final class MacComposerState {
    enum VoicePhase: Equatable { case idle, recording, finalizing }
    enum ActionKind: Equatable { case sending, send, stop, stopping, continueTurn, voice }

    var config = ComposerConfig()
    var page = ComposerPageState()
    var agentLook: Look?
    var text = ""
    var pendingQuote: String?
    var attachments: [MacComposerAttachment] = []
    var errorText: String?
    var voiceDrafts: [MacVoiceDraft] = []
    var completion: MacCompletion?
    var measuredFieldHeight: CGFloat = ComposerMetrics.field
    var textScale: CGFloat = ComposerMetrics.textScale
    var isDropTargeted = false

    // Voice state
    var voicePhase: VoicePhase = .idle
    var voiceFinishMode = "send"
    var voicePreviewText = ""
    var waveLevels = [CGFloat](repeating: 0.08, count: 24)
    @ObservationIgnored var voiceEditAfter = false
    @ObservationIgnored var voicePreDraft = ""
    @ObservationIgnored var voicePreBefore = ""
    @ObservationIgnored var voicePreAfter = ""
    @ObservationIgnored var voiceText = ""
    @ObservationIgnored var voiceUtterances: [(text: String, definite: Bool)] = []
    @ObservationIgnored weak var textView: MacComposerTextView?

    // Callbacks wired by ComposerView
    @ObservationIgnored var onTextEdited: ((String, (location: Int, text: String, composing: Bool)?) -> Void)?
    @ObservationIgnored var onSelectionChanged: (() -> Void)?
    @ObservationIgnored var onFieldHeightChanged: (() -> Void)?
    @ObservationIgnored var onInteraction: (() -> Void)?
    @ObservationIgnored var onReturn: ((ReturnIntent) -> Bool)?
    @ObservationIgnored var onSpecialKey: ((MacComposerSpecialKey) -> Bool)?
    @ObservationIgnored var onPasteImages: (() -> Bool)?
    @ObservationIgnored var onDismissQuote: (() -> Void)?
    @ObservationIgnored var onRemoveAttachment: ((String) -> Void)?
    @ObservationIgnored var onPreviewAttachment: ((String) -> Void)?
    @ObservationIgnored var onAction: (() -> Void)?
    @ObservationIgnored var onContinue: (() -> Void)?
    @ObservationIgnored var onProgress: (() -> Void)?
    @ObservationIgnored var onScrollToBottom: (() -> Void)?
    @ObservationIgnored var onModelPicker: (() -> Void)?
    @ObservationIgnored var onPickPhotos: (() -> Void)?
    @ObservationIgnored var onPickFiles: (() -> Void)?
    @ObservationIgnored var onStartVoice: (() -> Void)?
    @ObservationIgnored var onVoiceCancel: (() -> Void)?
    @ObservationIgnored var onVoiceStop: (() -> Void)?
    @ObservationIgnored var onVoiceSend: (() -> Void)?
    @ObservationIgnored var onVoiceDraftOp: ((String, String) -> Void)?
    @ObservationIgnored var onPickCompletion: ((Int) -> Void)?
    @ObservationIgnored var onHoverCompletion: ((Int) -> Void)?

    var activeError: String? {
        let e = errorText ?? (config.screen == .home ? config.error : nil)
        return (e?.isEmpty == false) ? e : nil
    }

    var canSendNow: Bool {
        !attachments.isEmpty || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var actionKind: ActionKind {
        if config.sending { return .sending }
        if canSendNow { return .send }
        if config.screen == .chat, config.working { return page.stopping ? .stopping : .stop }
        if config.screen == .chat, !config.readOnly, page.canContinue { return .continueTurn }
        return .voice
    }

    func resetWave() {
        waveLevels = [CGFloat](repeating: 0.06, count: 24)
    }

    func pushWaveLevel(_ level: CGFloat) {
        let bars = waveLevels.count
        let mid = bars / 2
        var next = waveLevels
        for i in 0..<(mid - 1) { next[i] = next[i + 1] }
        for i in stride(from: bars - 1, to: mid, by: -1) { next[i] = next[i - 1] }
        let live = max(0.06, min(1, level))
        next[mid - 1] = live
        next[mid] = live
        waveLevels = next
    }

    func refreshVoicePreview() {
        guard voicePhase != .idle else { voicePreviewText = ""; return }
        let hasVoice = !voiceText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasVoice {
            voicePreviewText = voicePreDraft
        } else {
            voicePreviewText = ComposerView.insertVoiceText(voicePreBefore, voicePreAfter, voiceText).text
        }
    }
}

// MARK: - SwiftUI Panel & Overlays

private struct MacComposerPanelView: View {
    let state: MacComposerState
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let m = ComposerMetrics.self
        VStack(spacing: m.stackGap) {
            if !state.voiceDrafts.isEmpty {
                VStack(spacing: 6) {
                    ForEach(state.voiceDrafts) { draft in
                        voiceDraftRow(draft)
                    }
                }
            }
            if let error = state.activeError {
                Text(error)
                    .font(.system(size: m.subFont))
                    .foregroundStyle(Color.red)
                    .padding(.horizontal, 12)
                    .frame(height: 26)
                    .background(Color.bubble, in: .capsule)
                    .overlay(Capsule().stroke(Color.line, lineWidth: 0.5))
            }
            if state.config.readOnly {
                Text(state.config.readOnlyText.isEmpty ? "Read only: from the Antigravity app" : state.config.readOnlyText)
                    .font(.system(size: m.uiFont))
                    .foregroundStyle(Color.ink2)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .glassPanel(.capsule)
            } else {
                mainPanel
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }

    private var mainPanel: some View {
        let m = ComposerMetrics.self
        let panelShape = RoundedRectangle(cornerRadius: m.radius, style: .continuous)
        let fieldShape = RoundedRectangle(cornerRadius: m.radius - m.pad, style: .continuous)
        return VStack(spacing: 0) {
            if !state.attachments.isEmpty {
                attachmentStrip
                    .frame(height: 56 + 12)
            }
            VStack(spacing: m.quoteGap) {
                if let quote = state.pendingQuote, state.config.screen == .chat {
                    quotePill(quote)
                        .padding(.top, m.quoteInset)
                        .padding(.horizontal, m.quoteInset)
                }
                if state.voicePhase != .idle {
                    ScrollView {
                        Text(state.voicePreviewText)
                            .font(.system(size: (m.baseFont * state.textScale).rounded(.toNearestOrEven)))
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 16)
                            .padding(.vertical, max(6, (m.field - m.lineHeight) / 2))
                    }
                    .frame(height: max(m.field, min(140, state.measuredFieldHeight)))
                    .contentShape(.rect)
                    .onTapGesture { state.onVoiceStop?() }
                } else {
                    ZStack(alignment: .topLeading) {
                        MacComposerTextField(state: state)
                            .frame(height: max(m.field, state.measuredFieldHeight))
                        if state.text.isEmpty {
                            Text("Ask anything")
                                .font(.system(size: (m.baseFont * state.textScale).rounded(.toNearestOrEven)))
                                .foregroundStyle(Color(.tertiaryLabel))
                                .padding(.horizontal, 16)
                                .padding(.top, max(6, (m.field - m.lineHeight) / 2))
                                .allowsHitTesting(false)
                        }
                    }
                }
            }
            .background(Color(platform: ComposerFill.field), in: fieldShape)
            .clipShape(fieldShape)

            Spacer().frame(height: m.rowGap)

            if state.voicePhase != .idle {
                voiceBar.frame(height: m.toolbar)
            } else {
                toolbar.frame(height: m.toolbar)
            }
        }
        .padding(m.pad)
        .glassPanel(panelShape)
        .overlay {
            if state.isDropTargeted {
                panelShape.strokeBorder(Color.accentColor, lineWidth: 2)
                    .allowsHitTesting(false)
            }
        }
    }

    private func quotePill(_ raw: String) -> some View {
        let m = ComposerMetrics.self
        let shape = RoundedRectangle(cornerRadius: m.quoteRadius, style: .continuous)
        return HStack(spacing: 7) {
            Image(systemName: "arrowshape.turn.up.left")
                .font(.system(size: m.quoteIcon, weight: .semibold))
                .foregroundStyle(Color.ink2)
            Text(ComposerQuote.preview(raw)) // design-lint: allow (plain quote excerpt matching iOS ComposerQuotePill)
                .font(.system(size: m.subFont))
                .foregroundStyle(Color(platform: ComposerFill.quoteInk))
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                state.onDismissQuote?()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: m.quoteDismiss, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 24, height: 24)
                    .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove quote")
        }
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .frame(height: m.quoteHeight)
        .background(Color(platform: ComposerFill.quote), in: shape)
        .overlay(shape.strokeBorder(Color(platform: ComposerFill.quoteBorder), lineWidth: 0.5))
        .shadow(color: colorScheme == .dark ? .clear : Color.black.opacity(0.045), radius: 2, y: 1)
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(state.attachments) { item in
                    ZStack(alignment: .topTrailing) {
                        if let thumb = item.thumb {
                            Button { state.onPreviewAttachment?(item.id) } label: {
                                Image(platformImage: thumb)
                                    .resizable()
                                    .scaledToFill()
                                    .frame(width: 56, height: 56)
                                    .clipShape(.rect(cornerRadius: Corner.block))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(item.attachment.name)
                        } else {
                            HStack(spacing: 6) {
                                Image(systemName: "paperclip")
                                    .font(.system(size: 13))
                                    .foregroundStyle(Color.ink2)
                                Text(item.attachment.name)
                                    .font(.system(size: ComposerMetrics.subFont))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .frame(maxWidth: 120)
                            }
                            .padding(.horizontal, 10)
                            .frame(height: 40)
                            .background(Color.bubble, in: .rect(cornerRadius: Corner.block))
                        }
                        Button { state.onRemoveAttachment?(item.id) } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 15))
                                .foregroundStyle(Color.ink2)
                                .background(Color.paper, in: .circle)
                        }
                        .buttonStyle(.plain)
                        .offset(x: 4, y: -4)
                        .accessibilityLabel("Remove \(item.attachment.name)")
                    }
                    .padding(.top, 6)
                }
            }
            .padding(.horizontal, 8)
        }
    }

    private var toolbar: some View {
        let m = ComposerMetrics.self
        return HStack(spacing: 6) {
            Menu {
                Button { state.onPickPhotos?() } label: { Label("Photos", systemImage: "photo") }
                Button { state.onPickFiles?() } label: { Label("Files", systemImage: "paperclip") }
                if state.actionKind != .voice, !state.config.sending {
                    Button { state.onStartVoice?() } label: { Label("Voice input", systemImage: "waveform") }
                }
                if state.config.hasModels, let chip = state.config.chip {
                    Divider()
                    let label = chip.effort.isEmpty ? chip.title : "\(chip.title) \(chip.effort)"
                    Button { state.onModelPicker?() } label: { Label("Model: \(label)", systemImage: chip.symbol) }
                }
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: m.plusSymbol, weight: .regular))
                    .foregroundStyle(.primary)
                    .frame(width: m.button, height: m.button)
                    .hitArea(.circle)
            }
            .modifier(QuietMenu())
            .accessibilityLabel("Add photos or files")

            if let chip = state.config.chip, !state.config.readOnly {
                Button { state.onModelPicker?() } label: {
                    HStack(spacing: 4) {
                        let name = chip.symbol == "asterisk" ? "brand-claude"
                            : chip.symbol == "terminal" ? "brand-openai" : "brand-antigravity"
                        Image(name)
                            .renderingMode(.template)
                            .resizable()
                            .scaledToFit()
                            .frame(width: m.brand, height: m.brand)
                            .foregroundStyle(.primary)
                        Text(shortModelTitle(chip.title))
                            .font(.system(size: m.uiFont, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if !chip.effort.isEmpty {
                            Text(chip.effort)
                                .font(.system(size: m.uiFont))
                                .foregroundStyle(Color.ink2)
                                .lineLimit(1)
                        }
                        if chip.warn {
                            Circle().fill(Color.orange).frame(width: 7, height: 7)
                        }
                    }
                    .padding(.horizontal, 6)
                    .frame(height: m.button)
                    .hitArea(.capsule)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Model and effort")
            }

            Spacer(minLength: 4)

            if let progress = state.page.progress, state.config.screen == .chat, !state.config.readOnly {
                Button { state.onProgress?() } label: {
                    HStack(spacing: 4) {
                        if !progress.wide {
                            Image(systemName: "checklist")
                                .font(.system(size: 13.5))
                        }
                        if !progress.count.isEmpty {
                            Text(progress.count)
                                .font(.system(size: m.uiFont, weight: .medium).monospacedDigit())
                        }
                    }
                    .foregroundStyle(progress.expanded ? Color.accentColor : Color.primary)
                    .frame(width: m.progress.width, height: m.progress.height)
                    .background(Color(platform: ComposerFill.control), in: .capsule)
                }
                .buttonStyle(.plain)
            }

            if state.actionKind == .continueTurn {
                Button { state.onContinue?() } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "play.fill").font(.system(size: 10, weight: .semibold))
                        Text(AppModel.configuredLang == "zh" ? "继续" : "Continue")
                            .font(.system(size: 13, weight: .medium))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 11)
                    .frame(height: m.button)
                    .background(Color.accentColor, in: .capsule)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Continue")
            } else {
                actionButton
            }
        }
        .padding(.horizontal, 4)
    }

    @ViewBuilder
    private var actionButton: some View {
        let m = ComposerMetrics.self
        let kind = state.actionKind
        let onAccent = kind == .send || kind == .sending
        let button = Button { state.onAction?() } label: {
            ZStack {
                Circle().fill(onAccent ? Color.accentColor : Color(platform: ComposerFill.control))
                switch kind {
                case .sending:
                    NativeSpinner(size: 13)
                case .stopping:
                    NativeSpinner(size: 13)
                case .send:
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white)
                case .stop:
                    Image(systemName: "stop.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.primary)
                case .voice:
                    Image(systemName: "waveform")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(.primary)
                case .continueTurn:
                    EmptyView()
                }
            }
            .frame(width: m.button, height: m.button)
        }
        .buttonStyle(.plain)
        .disabled(kind == .sending || kind == .stopping)
        .accessibilityLabel(kind == .send ? "Send" : kind == .stop ? "Stop" : kind == .voice ? "Voice input" : "Working")

        if kind == .voice {
            button.overlay(RightClickVoiceMenuCatcher())
        } else {
            button
        }
    }

    private var voiceBar: some View {
        let m = ComposerMetrics.self
        let finalizing = state.voicePhase == .finalizing
        return HStack(spacing: 8) {
            Button { state.onVoiceCancel?() } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: m.button, height: m.button)
                    .background(Color(platform: ComposerFill.control), in: .circle)
            }
            .buttonStyle(.plain)
            .disabled(finalizing)
            .accessibilityLabel("Cancel voice input")

            HStack(spacing: 3) {
                ForEach(Array(state.waveLevels.enumerated()), id: \.offset) { idx, level in
                    let norm = (CGFloat(idx) - 11.5) / 11.5
                    let weight = 0.42 + 0.58 * cos(norm * .pi * 0.48)
                    let h = max(3, 22 * max(0.14, min(1, 0.14 + level * 0.86 * weight)))
                    Capsule()
                        .fill(Color.primary)
                        .frame(width: 3, height: h)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(.rect)
            .onTapGesture { state.onVoiceStop?() }

            Button { state.onVoiceStop?() } label: {
                ZStack {
                    Circle().fill(Color(platform: ComposerFill.control))
                    if finalizing && state.voiceFinishMode == "stop" {
                        NativeSpinner(size: 13)
                    } else {
                        Image(systemName: "stop.fill").font(.system(size: 10, weight: .semibold)).foregroundStyle(.primary)
                    }
                }
                .frame(width: m.button, height: m.button)
            }
            .buttonStyle(.plain)
            .disabled(finalizing)
            .accessibilityLabel("Stop recording")

            Button { state.onVoiceSend?() } label: {
                ZStack {
                    Circle().fill(Color.accentColor)
                    if finalizing && state.voiceFinishMode == "send" {
                        NativeSpinner(size: 13)
                    } else {
                        Image(systemName: "arrow.up").font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                    }
                }
                .frame(width: m.button, height: m.button)
            }
            .buttonStyle(.plain)
            .disabled(finalizing)
            .accessibilityLabel("Stop and send")
        }
        .padding(.horizontal, 4)
    }

    private func voiceDraftRow(_ draft: MacVoiceDraft) -> some View {
        let busy = draft.state == "transcribing"
        return HStack(spacing: 8) {
            Image(systemName: "waveform").foregroundStyle(.primary)
            Text(String(format: "Recording %d:%02d", draft.seconds / 60, draft.seconds % 60))
                .font(.system(size: ComposerMetrics.subFont).monospacedDigit())
            if busy || draft.state == "failed" {
                if busy { NativeSpinner(size: 13) }
                Text(busy ? "Transcribing" : "Not transcribed")
                    .font(.system(size: ComposerMetrics.subFont))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            if !busy {
                Button { state.onVoiceDraftOp?(draft.id, "transcribe") } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 28, height: 28)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Transcribe recording")
            }
            Button { state.onVoiceDraftOp?(draft.id, "discard") } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 28, height: 28)
                    .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Discard recording")
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .frame(height: 40)
        .glassPanel(.capsule)
    }

    private func shortModelTitle(_ raw: String) -> String {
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
}

/// Secondary-click catcher on the mic button that opens `MacVoiceInputMenu` without interfering
/// with primary click.
private struct RightClickVoiceMenuCatcher: NSViewRepresentable {
    func makeNSView(context: Context) -> CatcherView { CatcherView() }
    func updateNSView(_ nsView: CatcherView, context: Context) {}

    final class CatcherView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard NSApp.currentEvent?.type == .rightMouseDown || NSApp.currentEvent?.modifierFlags.contains(.control) == true else {
                return nil
            }
            return bounds.contains(convert(point, from: superview)) ? self : nil
        }

        override func rightMouseDown(with event: NSEvent) {
            MacVoiceInputMenu.present()
        }

        override func mouseDown(with event: NSEvent) {
            if event.modifierFlags.contains(.control) {
                MacVoiceInputMenu.present()
            } else {
                super.mouseDown(with: event)
            }
        }
    }
}

private struct MacComposerDownView: View {
    let state: MacComposerState

    var body: some View {
        if let below = state.page.below, let look = state.agentLook {
            let iconState: AgentState? = below == "working" ? .working : below == "waiting" ? .asking : nil
            Button { state.onScrollToBottom?() } label: {
                AgentIcon(look: look, size: 28, state: iconState, unread: below == "unread")
                    .shadow(color: .black.opacity(0.16), radius: 6, y: 2)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Back to bottom")
        }
    }
}

private struct MacComposerCompletionView: View {
    let state: MacComposerState

    var body: some View {
        if let comp = state.completion, !comp.items.isEmpty {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(Array(comp.items.enumerated()), id: \.element.id) { idx, item in
                            Button { state.onPickCompletion?(idx) } label: {
                                HStack(spacing: 10) {
                                    switch item.kind {
                                    case .command:
                                        Image(systemName: "bolt")
                                            .font(.system(size: 13))
                                            .foregroundStyle(Color.ink2)
                                            .frame(width: 20, height: 20)
                                    case .agent(_, _, let look):
                                        BadgeMark(look: look, size: 20)
                                    }
                                    Text(item.title)
                                        .font(.system(size: ComposerMetrics.uiFont, weight: .semibold))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    if !item.detail.isEmpty {
                                        Text(item.detail)
                                            .font(.system(size: ComposerMetrics.subFont))
                                            .foregroundStyle(Color.ink2)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 10)
                                .frame(height: 38)
                                .background(
                                    idx == comp.index ? Color.accentSoft : Color.clear,
                                    in: .rect(cornerRadius: Corner.row)
                                )
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .id(idx)
                            .onHover { over in
                                if over { state.onHoverCompletion?(idx) }
                            }
                        }
                    }
                    .padding(5)
                }
                .onChange(of: comp.index) { _, idx in
                    proxy.scrollTo(idx, anchor: .center)
                }
            }
            .glassPanel(.rect(cornerRadius: Corner.card))
        }
    }
}

// MARK: - AppKit NSTextView Field

private struct MacComposerTextField: NSViewRepresentable {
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

    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)), state?.config.readOnly != true {
            let pb = NSPasteboard.general
            if pb.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
                || ComposerView.hasPasteableImage(pb) {
                return true
            }
        }
        return super.validateUserInterfaceItem(item)
    }

    override func paste(_ sender: Any?) {
        if state?.onPasteImages?() == true { return }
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
