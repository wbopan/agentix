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

    private(set) var config = ComposerConfig()
    // A promotion changes the session ID in place and keeps the same draft.
    private(set) var draftID = UUID()
    weak var feedback: ToastCenter?
    let draftScope = API.serverScope
    var attachmentLoads = 0
    var draftRevision = 0
    var queuedDictationRevision: Int?
    var isStoppingDictation: Bool { state.voicePhase == .finalizing && state.voiceFinishMode == "stop" }
    private(set) var page = ComposerPageState()
    let state = MacComposerState()
    var draftUndoManager: UndoManager? { state.textView?.undoManager ?? undoManager }

    // `panelHost` spans the full column height above `bottomPad` so its top-left AppKit origin
    // never shifts when the composer grows or shrinks; `hitTest(_:)` gates pointer and scroll
    // delivery strictly to `panelHitFrame` so empty space passes straight through to `SwarmWebView`.
    private let panelHost: NSHostingView<MacComposerPanelView>
    private let downHost: NSHostingView<MacComposerDownView>
    private let completionHost: NSHostingView<MacComposerCompletionView>

    private var errorClear: Task<Void, Never>?
    private var draftTask: Task<Void, Never>?
    private var downHideTask: Task<Void, Never>?
    private var completionHideTask: Task<Void, Never>?
    private var downSeq = 0
    private var completionSeq = 0
    private var panelHitFrame = NSRect.zero
    private var downHitFrame = NSRect.zero
    private var completionHitFrame = NSRect.zero
    private var lastLayoutSize = NSSize.zero
    private var suppressChromeAnimation = false
    /// Held from the tap on another chat until its transcript has arrived (`ChatWebHost.swap`,
    /// `endSwap`): the new chat's draft, attachments, quotes, voice drafts and page state reach the
    /// composer in several calls, and all of them are its first look, never a change to animate.
    var motionHeld = false {
        didSet {
            guard motionHeld != oldValue else { return }
            state.animateTransitions = canMove
        }
    }
    /// The one gate for every animation of the composer.
    private var canMove: Bool { !motionHeld && !suppressChromeAnimation && window != nil }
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
        let hasAnnotations = !state.annotations.isEmpty && config.screen == .chat && !config.readOnly
        let shelfH = hasAnnotations ? max(28, state.measuredShelfHeight) : 0
        let quote: CGFloat = hasAnnotations ? (m.quoteInset + shelfH + m.quoteGap) : 0
        let fieldH = max(m.field, state.measuredFieldHeight)
        return 2 * m.pad + strip + quote + fieldH + m.rowGap + m.toolbar
    }

    private var column: (x: CGFloat, width: CGFloat) {
        ComposerMetrics.column(in: bounds.width)
    }

    /// A new screen or chat resets the draft to `draft`; the same chat keeps what is typed.
    func configure(_ next: ComposerConfig, draft: String?) {
        let changed = next.screen != config.screen || next.sessionId != config.sessionId
        let shouldAnimate = !motionHeld && !changed && draft == nil && config.screen != .none && next.screen == config.screen
        let wasSuppressed = suppressChromeAnimation
        suppressChromeAnimation = !shouldAnimate
        state.animateTransitions = shouldAnimate
        defer { suppressChromeAnimation = wasSuppressed }
        if changed {
            flushDraft()
            draftID = UUID()
            attachmentLoads = 0
            state.expandedDraft = false
            if state.voicePhase != .idle { exitVoice(restore: true, animateVoiceTransition: false) }
            state.attachments = []
            state.annotations = []
            state.annotationThumbs = [:]
            state.inspectedAnnotationID = nil
            state.measuredShelfHeight = 0
            state.errorText = nil
            historyIndex = -1
            mentions = []
            voiceRecordings = []
            page = ComposerPageState()
            state.page = page
            closeComplete(animated: false)
            if draft == nil { setText("", animated: false) }
        }
        let wasReadOnly = config.readOnly
        config = next
        state.config = next
        if next.readOnly, !wasReadOnly {
            if state.voicePhase != .idle { exitVoice(restore: true, animateVoiceTransition: false) }
            state.textView?.discardMarkedTextIfNeeded()
            state.hasMarkedText = false
        }
        if let draft {
            if next.screen == .chat {
                let split = AnnotationCodec.split(draft)
                state.annotations = restoredAnnotations(split.annotations, session: next.sessionId)
                state.annotationThumbs = [:]
                state.inspectedAnnotationID = nil
                rehydrateAnnotationThumbs()
                syncDraftAnnotationsCache()
                setText(split.body, animated: false)
            } else {
                state.annotations = []
                state.annotationThumbs = [:]
                state.inspectedAnnotationID = nil
                setText(draft, animated: false)
            }
        }
        if changed { restoreFiles() }
        isHidden = next.screen == .none
        if isHidden {
            hideDownOverlay(animated: false)
            hideCompletionOverlay(animated: false)
        }
        relayout(animated: shouldAnimate)
    }

    func promote(to sessionId: String) {
        let oldID = config.sessionId
        config.sessionId = sessionId
        state.config.sessionId = sessionId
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
        let canAnimate = canMove
        state.animateTransitions = canAnimate
        page = next
        state.page = next
        syncOverlayLayout(animated: canAnimate)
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
        draftRevision += 1
        rememberFiles([])
        state.expandedDraft = false
        let canAnimate = animated && canMove
        state.animateTransitions = canAnimate
        draftTask?.cancel()
        draftTask = nil
        historyIndex = -1
        voiceRecordings = []
        state.attachments = []
        state.annotations = []
        state.annotationThumbs = [:]
        state.inspectedAnnotationID = nil
        state.measuredShelfHeight = 0
        state.errorText = nil
        syncDraftAnnotationsCache()
        setText("", animated: canAnimate)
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
        if state.annotations.count >= AnnotationCodec.maxAnnotations {
            showError("Up to \(AnnotationCodec.maxAnnotations) annotations per message", clearAfter: 3)
            return false
        }
        if unique, state.annotations.contains(where: {
            $0.kind == rawAnnotation.kind && $0.excerpt == rawAnnotation.excerpt && $0.note == rawAnnotation.note
        }) {
            return false
        }
        var ann = rawAnnotation
        if let attachment {
            let totalAtts = state.attachments.count + state.annotations.filter { $0.attachmentID != nil }.count
            if totalAtts >= ImagePrep.maxAttachments {
                showError("Up to \(ImagePrep.maxAttachments) image attachments per message", clearAfter: 3)
                return false
            }
            let attID = ChatMediaCache.shared.saveDraft(attachment)
            ann.attachmentID = attID
            ann.attachmentName = attachment.name
            if let thumb = PlatformImage.decoded(attachment.data) {
                state.annotationThumbs[attID] = thumb
            }
        }
        state.animateTransitions = canMove
        showError(nil)
        state.annotations.append(ann)
        historyIndex = -1
        syncDraftAnnotationsCache()
        if wantsFocus { focus() }
        scheduleDraftSync()
        relayout(animated: true)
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
        guard let idx = state.annotations.firstIndex(where: { $0.id == id }) else { return }
        state.animateTransitions = canMove
        let removed = state.annotations.remove(at: idx)
        let media = removed.attachmentID.flatMap { ChatMediaCache.shared.draft($0) }
        offerUndo("Annotation removed", name: "Remove Annotation") { composer in
            _ = composer.addAnnotation(removed, attachment: media)
        }
        if let attID = removed.attachmentID { state.annotationThumbs.removeValue(forKey: attID) }
        if state.inspectedAnnotationID == id { state.inspectedAnnotationID = nil }
        if state.annotations.isEmpty { state.measuredShelfHeight = 0 }
        syncDraftAnnotationsCache()
        scheduleDraftSync()
        relayout(animated: true)
    }

    func updateAnnotationNote(id: String, note: String) {
        guard let idx = state.annotations.firstIndex(where: { $0.id == id }) else { return }
        state.annotations[idx].note = AnnotationCodec.normalizeNote(note)
        syncDraftAnnotationsCache()
        scheduleDraftSync()
    }

    private func syncDraftAnnotationsCache() {
        guard config.screen == .chat, let sid = config.sessionId, !sid.isEmpty else { return }
        ChatMediaCache.shared.saveDraftAnnotations(state.annotations, for: sid)
    }

    private func rehydrateAnnotationThumbs() {
        for ann in state.annotations {
            guard let attID = ann.attachmentID, state.annotationThumbs[attID] == nil,
                  let att = ChatMediaCache.shared.draft(attID),
                  let thumb = PlatformImage.decoded(att.data) else { continue }
            state.annotationThumbs[attID] = thumb
        }
    }

    @discardableResult
    func appendAttachments(_ list: [PendingFile], replacing previous: [String]? = nil) -> Int {
        guard draftScope == API.serverScope else { return 0 }
        if let previous {
            guard previous == state.attachments.map(\.id),
                  list.count + state.annotations.filter({ $0.attachmentID != nil }).count <= ImagePrep.maxAttachments
            else { return 0 }
            draftRevision += 1
            state.attachments = []
        } else if list.isEmpty {
            return 0
        }
        motionHeld = false
        state.animateTransitions = canMove
        showError(nil)
        var added = 0
        for entry in list {
            if state.attachments.contains(where: {
                $0.attachment.name == entry.attachment.name && $0.attachment.data == entry.attachment.data
            }) {
                feedback?.show("Already attached")
                continue
            }
            let totalAtts = state.attachments.count + state.annotations.filter { $0.attachmentID != nil }.count
            if totalAtts >= ImagePrep.maxAttachments {
                showError("Up to \(ImagePrep.maxAttachments) attachments per message")
                break
            }
            ChatMediaCache.shared.saveDraft(entry.attachment, key: entry.id)
            let thumb = entry.attachment.isImage ? PlatformImage.decoded(entry.attachment.data) : nil
            state.attachments.append(MacComposerAttachment(id: entry.id, attachment: entry.attachment, thumb: thumb))
            added += 1
        }
        if previous == nil { rememberFiles(state.attachments.map { ($0.id, $0.attachment) }) }
        historyIndex = -1
        relayout(animated: true)
        return added
    }

    @discardableResult
    func addFiles(_ items: [Attachment]) -> Int {
        appendAttachments(items.map { ($0.id.uuidString, $0) })
    }

    func canReplaceSharedDraft(_ previous: String) -> Bool {
        draftTask == nil && !state.hasMarkedText && state.voicePhase == .idle
            && attachmentLoads == 0 && persistedDraft() == previous
    }

    var canRestoreSend: Bool {
        !config.readOnly && attachmentLoads == 0 && text.isEmpty && state.attachments.isEmpty
            && state.annotations.isEmpty && state.voicePhase == .idle && !state.hasMarkedText
    }

    func submit(_ mode: String) {
        guard !config.readOnly, config.screen != .none, state.voicePhase == .idle else { return }
        let raw = expandMentions(state.text.trimmingCharacters(in: .whitespacesAndNewlines))
        guard AnnotationCodec.canSend(text: raw, attachmentCount: state.attachments.count, annotations: state.annotations) else { return }
        guard canSubmitAttachments(state.annotations) else { return }
        motionHeld = false
        closeComplete()
        mentions = []
        let composed = AnnotationCodec.compose(annotations: state.annotations, body: raw)
        let body = Self.appendVoiceRecordings(composed, voiceRecordings)
        voiceRecordings = []
        var atts = state.attachments.map {
            IncomingAttachment(id: $0.id, name: $0.attachment.name, mime: $0.attachment.mime, dataBase64: nil, localFile: $0.attachment)
        }
        for ann in state.annotations {
            if let attID = ann.attachmentID, let staged = ChatMediaCache.shared.draft(attID) {
                atts.append(IncomingAttachment(id: attID, name: ann.attachmentName ?? staged.name, mime: staged.mime, dataBase64: nil))
            }
        }
        onEvent?(.send(text: body, mode: mode == "queue" ? "queue" : "steer", attachments: atts))
        // The send already handed its draft to the store. Clearing only this
        // editor must not publish a second, unconditional deletion.
        clearDraft(animated: true)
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

    var canHandleUnfocusedEnter: Bool {
        guard !isHidden,
              let win = window,
              win.isKeyWindow,
              win.attachedSheet == nil,
              NSApp.modalWindow == nil,
              MacWindows.frontmostModal(for: win) == nil,
              !ModelPickerPresenter.hasShownPopover(in: win),
              !MacKeyMonitor.isMenuTracking,
              config.screen == .chat,
              !config.readOnly,
              state.voicePhase == .idle,
              state.completion == nil,
              !state.completionVisible,
              state.inspectedAnnotationID == nil,
              canSendNow else { return false }
        return true
    }

    func handleUnfocusedEnter() -> Bool {
        guard canHandleUnfocusedEnter else { return false }
        focus(quiet: true)
        submit("steer")
        return true
    }

    var canStartVoice: Bool {
        config.screen == .chat && !config.readOnly && !isHidden && state.voicePhase == .idle
    }

    func isEmptyFocusedTextView(_ responder: NSResponder) -> Bool {
        guard let tv = state.textView, responder === tv else { return false }
        return canStartVoice && state.completion == nil && !state.completionVisible
            && !tv.hasMarkedText() && tv.string.isEmpty
    }

    func toggleVoice() {
        if state.voicePhase == .idle { startVoice() } else { _ = handleVoiceEnter() }
    }

    func startVoiceInput() {
        startVoice()
    }

    @discardableResult
    func stopVoiceToEdit() -> Bool {
        handleVoiceEnter()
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
            state.animateTransitions = canMove
            state.voiceDrafts = items.compactMap { d in
                guard let id = d["id"] as? String else { return nil }
                return MacVoiceDraft(id: id, seconds: (d["seconds"] as? Int) ?? 0, state: (d["state"] as? String) ?? "")
            }
            relayout(animated: canMove)
        case "level":
            guard state.voicePhase == .recording else { return }
            state.pushWaveLevel(CGFloat((msg["level"] as? Double) ?? 0))
        case "preparing", "ready", "partial":
            guard state.voicePhase != .idle else { return }
            state.voiceText = (msg["text"] as? String) ?? ""
            state.voiceUtterances = ((msg["utterances"] as? [[String: Any]]) ?? []).compactMap { u in
                guard let t = u["text"] as? String else { return nil }
                return (t, (u["definite"] as? Bool) ?? false)
            }
            state.refreshVoicePreview()
            state.textView?.syncVoiceDisplay(
                active: true,
                text: state.voicePreviewText,
                scrollToCaret: state.voicePreviewCaret,
                animateVoiceTransition: canMove
            )
            relayout(animated: true)
        case "finalizing":
            guard state.voicePhase != .idle else { return }
            if state.voicePhase == .recording, msg["mode"] as? String == "stop" {
                feedback?.show("Recording interrupted. Finishing dictation…")
            }
            state.animateTransitions = canMove
            state.voicePhase = .finalizing
            if let mode = msg["mode"] as? String, mode == "send" || mode == "stop" { state.voiceFinishMode = mode }
            state.refreshVoicePreview()
            state.textView?.syncVoiceDisplay(
                active: true,
                text: state.voicePreviewText,
                scrollToCaret: state.voicePreviewCaret,
                animateVoiceTransition: canMove
            )
        case "final":
            defer {
                if let id = msg["draftId"] as? String { onEvent?(.voiceDelivered(id)) }
            }
            let finalText = ((msg["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if state.voicePhase == .idle {
                if !finalText.isEmpty {
                    if let path = msg["audioPath"] as? String { voiceRecordings.append(path) }
                    let inserted = Self.insertVoiceText(state.text, "", finalText).text
                    let canAnimate = canMove
                    state.animateTransitions = canAnimate
                    state.text = inserted
                    if let tv = state.textView {
                        tv.setVoiceInsertedText(inserted, animated: canAnimate)
                    } else {
                        state.hasMarkedText = false
                    }
                    relayout(animated: canAnimate)
                    scheduleDraftSync()
                }
                return
            }
            if finalText.isEmpty { feedback?.show("No speech detected") }
            let mode = (msg["mode"] as? String).flatMap { $0 == "send" || $0 == "stop" ? $0 : nil } ?? state.voiceFinishMode
            let pre = state.voicePreDraft, before = state.voicePreBefore, after = state.voicePreAfter
            let editAfter = state.voiceEditAfter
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
        guard bounds.size != lastLayoutSize else { return }
        lastLayoutSize = bounds.size
        syncOverlayLayout(animated: false, forceImmediate: true)
    }

    func syncLayout(animated: Bool = false) {
        let sizeChanged = bounds.size != lastLayoutSize
        if sizeChanged { lastLayoutSize = bounds.size }
        syncOverlayLayout(animated: animated && !sizeChanged, forceImmediate: !animated || sizeChanged)
    }

    private func relayout(animated: Bool = false) {
        let shouldAnimate = animated && canMove
        if shouldAnimate { state.animateTransitions = true }
        syncOverlayLayout(animated: shouldAnimate, forceImmediate: !shouldAnimate)
        onEvent?(.layout(animated: shouldAnimate))
    }

    private func syncOverlayLayout(animated: Bool = false, forceImmediate: Bool = false) {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let canAnimate = animated && !forceImmediate && canMove && !PlatformApp.reduceMotion
        let col = column
        state.fieldWidth = max(0, col.width - 2 * ComposerMetrics.pad)
        let bottomPad = bottomPadding(safeBottom: 0)
        let stackH = contentHeight
        let stackTop = max(0, bounds.height - bottomPad - stackH)
        let targetPanelFrame = CGRect(
            x: col.x,
            y: 0,
            width: col.width,
            height: max(0, bounds.height - bottomPad)
        )
        panelHitFrame = CGRect(x: col.x, y: stackTop, width: col.width, height: stackH)
        let panelHidden = config.screen == .none
        panelHost.isHidden = panelHidden
        if !panelHidden, panelHost.frame != targetPanelFrame {
            panelHost.frame = targetPanelFrame
        }

        let showDown = page.below != nil && config.screen == .chat && !isHidden
        if showDown {
            let side: CGFloat = 32
            let x = col.x + col.width - side - 6
            let y = max(0, stackTop - 10 - side)
            downHitFrame = CGRect(x: x, y: y, width: side, height: side)
            let pad = MacComposerOverlayMetrics.downPad
            // As tall as the panel's host, plus the button's own padding at the right.
            let downFrame = CGRect(x: col.x, y: 0, width: downHitFrame.maxX + pad - col.x, height: targetPanelFrame.height)
            if downHost.frame != downFrame { downHost.frame = downFrame }
            state.downBottom = max(0, targetPanelFrame.height - downHitFrame.maxY - pad)
            state.downBelow = page.below
            state.downUnreadBadge = page.unreadBadge
            state.downUnreadCount = page.belowUnreadCount
            downHideTask?.cancel()
            downHideTask = nil
            if !state.showDown {
                downSeq &+= 1
                let seq = downSeq
                state.showDown = true
                downHost.isHidden = false
                if canAnimate {
                    state.downShown = false
                    downHost.layoutSubtreeIfNeeded()
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.downSeq == seq, self.state.showDown else { return }
                        self.state.downShown = true
                    }
                } else {
                    state.downShown = true
                }
            } else if !canAnimate {
                downSeq &+= 1
                state.downShown = true
            }
        } else {
            hideDownOverlay(animated: canAnimate)
        }

        if let comp = state.completion, !comp.items.isEmpty, !isHidden {
            let top = max(safeAreaInsets.top, window.map { convert($0.contentLayoutRect, from: nil).minY } ?? 0)
            let h = CompletionLayout.height(count: comp.items.count, available: stackTop - 8 - top, maxRows: 5)
            if h > 0 {
                let y = stackTop - 8 - h
                completionHitFrame = CGRect(x: col.x, y: y, width: col.width, height: h)
                let padded = CGRect(x: col.x, y: y, width: col.width, height: h + MacComposerOverlayMetrics.completionBottomBleed)
                state.presentedCompletion = comp
                completionHideTask?.cancel()
                completionHideTask = nil
                if !state.completionVisible {
                    completionSeq &+= 1
                    let seq = completionSeq
                    state.completionVisible = true
                    completionHost.frame = padded
                    completionHost.isHidden = false
                    if canAnimate {
                        state.completionShown = false
                        completionHost.layoutSubtreeIfNeeded()
                        DispatchQueue.main.async { [weak self] in
                            guard let self, self.completionSeq == seq, self.state.completionVisible else { return }
                            self.state.completionShown = true
                        }
                    } else {
                        state.completionShown = true
                    }
                } else if canAnimate {
                    if completionHost.frame != padded {
                        Motion.animateFrame(completionHost, to: padded, duration: Motion.arriveTime)
                    }
                } else {
                    completionSeq &+= 1
                    state.completionShown = true
                    completionHost.frame = padded
                }
            } else {
                hideCompletionOverlay(animated: canAnimate)
            }
        } else {
            hideCompletionOverlay(animated: canAnimate)
        }
    }

    private func hideDownOverlay(animated: Bool) {
        downSeq &+= 1
        let seq = downSeq
        downHideTask?.cancel()
        downHideTask = nil
        downHitFrame = .zero
        if state.showDown && animated && !PlatformApp.reduceMotion && window != nil {
            state.showDown = false
            state.downShown = false
            downHideTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(200))
                guard let self, !Task.isCancelled, self.downSeq == seq else { return }
                self.downHideTask = nil
                self.downHost.isHidden = true
                self.state.downBelow = nil
            }
        } else {
            state.showDown = false
            state.downShown = false
            state.downBelow = nil
            downHost.isHidden = true
        }
    }

    private func hideCompletionOverlay(animated: Bool) {
        completionSeq &+= 1
        let seq = completionSeq
        completionHideTask?.cancel()
        completionHideTask = nil
        completionHitFrame = .zero
        if state.completionVisible && animated && !PlatformApp.reduceMotion && window != nil {
            state.completionVisible = false
            state.completionShown = false
            completionHideTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(200))
                guard let self, !Task.isCancelled, self.completionSeq == seq else { return }
                self.completionHideTask = nil
                self.completionHost.isHidden = true
                self.state.presentedCompletion = nil
            }
        } else {
            state.completionVisible = false
            state.completionShown = false
            state.presentedCompletion = nil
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
        if state.completionVisible, !completionHost.isHidden, completionHitFrame.contains(local),
           let hit = completionHost.hitTest(local) {
            return hit
        }
        if state.showDown, !downHost.isHidden, downHitFrame.contains(local),
           let hit = downHost.hitTest(local) {
            return hit
        }
        if !panelHost.isHidden, panelHitFrame.contains(local),
           let hit = panelHost.hitTest(local) {
            return hit
        }
        return nil
    }

    // MARK: Drag & Drop

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        guard !config.readOnly, config.screen != .none else { return [] }
        state.animateTransitions = canMove
        state.isDropTargeted = true
        return .copy
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) {
        state.animateTransitions = canMove
        state.isDropTargeted = false
    }

    override func draggingEnded(_ sender: any NSDraggingInfo) {
        state.animateTransitions = canMove
        state.isDropTargeted = false
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        state.animateTransitions = canMove
        state.isDropTargeted = false
        let accepted = importAttachments(from: sender.draggingPasteboard)
        if accepted { onEvent?(.interaction) }
        return accepted
    }

    // MARK: Internal actions & state wiring

    private var canSendNow: Bool {
        state.canSendNow
    }

    private func wireStateCallbacks() {
        state.onTextEdited = { [weak self] text, insert in
            guard let self else { return }
            self.motionHeld = false
            self.state.animateTransitions = self.canMove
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
                                                     visible: self.state.completionVisible) {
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
        state.onShelfHeightChanged = { [weak self] in
            guard let self else { return }
            self.relayout(animated: self.canMove)
        }
        state.onRemoveAnnotation = { [weak self] id in self?.removeAnnotation(id: id) }
        state.onUpdateAnnotationNote = { [weak self] id, note in self?.updateAnnotationNote(id: id, note: note) }
        state.onPreviewAnnotationImage = { [weak self] attID in
            self?.onEvent?(.previewImages(urls: ["swarm://draft/\(attID)"], index: 0))
        }
        state.onRemoveAttachment = { [weak self] id in
            guard let self else { return }
            self.state.animateTransitions = self.canMove
            guard let idx = self.state.attachments.firstIndex(where: { $0.id == id }) else { return }
            let removed = self.state.attachments.remove(at: idx)
            self.rememberFiles(self.state.attachments.map { ($0.id, $0.attachment) })
            self.offerUndo("Attachment removed", name: "Remove Attachment") { composer in composer.addFiles([removed.attachment]) }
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
            self?.state.presentedCompletion = comp
        }
    }

    private func setText(_ value: String, animated: Bool = false) {
        let canAnimate = animated && canMove
        state.animateTransitions = canAnimate
        state.text = value
        if let tv = state.textView {
            if state.voicePhase == .idle { tv.setProgrammaticText(value, notifyHeightChange: false) }
        } else {
            state.hasMarkedText = false
            if value.isEmpty {
                state.measuredFieldHeight = ComposerMetrics.field
            }
        }
        relayout(animated: canAnimate)
    }

    private func showError(_ message: String?, clearAfter seconds: Double = 0) {
        errorClear?.cancel()
        state.animateTransitions = canMove
        state.errorText = message
        relayout(animated: true)
        guard let message, seconds > 0 else { return }
        errorClear = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard let self, !Task.isCancelled, self.state.errorText == message else { return }
            self.state.animateTransitions = self.canMove
            self.state.errorText = nil
            self.relayout(animated: true)
        }
    }

    private func persistedDraft() -> String {
        AnnotationCodec.compose(annotations: state.annotations, body: state.text)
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
        syncDraftAnnotationsCache()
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
            prepareFiles(urls)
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
        if var comp = state.completion, state.completionVisible || key == .escape {
            switch key {
            case .escape:
                completeDismissed = comp.key
                closeComplete()
                return true
            case .down where !comp.items.isEmpty:
                comp.index = (comp.index + 1) % comp.items.count
                state.completion = comp
                state.presentedCompletion = comp
                return true
            case .up where !comp.items.isEmpty:
                comp.index = (comp.index - 1 + comp.items.count) % comp.items.count
                state.completion = comp
                state.presentedCompletion = comp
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
        guard state.attachments.isEmpty, state.completion == nil,
              state.annotations.isEmpty || historyIndex >= 0 else { return false }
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
        let split = AnnotationCodec.split(value)
        state.animateTransitions = canMove
        state.annotations = restoredAnnotations(split.annotations)
        state.annotationThumbs = [:]
        state.inspectedAnnotationID = nil
        rehydrateAnnotationThumbs()
        syncDraftAnnotationsCache()
        setText(split.body, animated: true)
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
        let replacing = state.completionVisible
        state.completion = token
        if replacing { hideCompletionOverlay(animated: false) }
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
            self.syncOverlayLayout(animated: !replacing)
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

    private func closeComplete(animated: Bool = true) {
        completeSeq += 1
        guard state.completion != nil || state.completionVisible else { return }
        state.completion = nil
        syncOverlayLayout(animated: animated)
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
        tv.setProgrammaticText(updated, notifyHeightChange: false)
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
        motionHeld = false
        state.animateTransitions = canMove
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
        state.voiceText = "Preparing microphone…"
        state.voiceUtterances = []
        state.voicePhase = .recording
        state.voiceFinishMode = "send"
        state.voiceEditAfter = false
        state.resetWave()
        state.refreshVoicePreview()
        blur()
        state.textView?.syncVoiceDisplay(active: true, text: state.voicePreviewText, scrollToCaret: nil, animateVoiceTransition: false)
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
        state.animateTransitions = canMove
        state.voicePhase = .finalizing
        state.voiceFinishMode = action
        state.refreshVoicePreview()
        state.textView?.syncVoiceDisplay(
            active: true,
            text: state.voicePreviewText,
            scrollToCaret: state.voicePreviewCaret,
            animateVoiceTransition: canMove
        )
        onEvent?(.voiceEnd(mode: action))
        return true
    }

    private func exitVoice(restore: Bool, animateVoiceTransition: Bool = true) {
        exitVoice(finalText: restore ? state.voicePreDraft : nil, scrollToCaret: nil, animateVoiceTransition: animateVoiceTransition)
    }

    private func exitVoice(finalText: String?, scrollToCaret: Int? = nil, animateVoiceTransition: Bool = true) {
        queuedDictationRevision = nil
        let shouldAnimate = canMove
        state.animateTransitions = shouldAnimate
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
            tv.syncVoiceDisplay(
                active: false,
                text: state.text,
                scrollToCaret: scrollToCaret,
                animateVoiceTransition: animateVoiceTransition && shouldAnimate
            )
        } else {
            state.hasMarkedText = false
            if state.text.isEmpty {
                state.measuredFieldHeight = ComposerMetrics.field
            }
        }
        relayout(animated: shouldAnimate)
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
