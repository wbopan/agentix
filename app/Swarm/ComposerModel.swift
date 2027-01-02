import AgentixCore
import SwiftUI

// MARK: - Native composer (DESIGN.md "Composer")
//
// The composer is a native view laid over the page's web view, not part of the page (UIKit on iOS,
// `Platform/Mac/MacComposer.swift` on the Mac). On iOS it moves with the system keyboard in the
// keyboard's own animation (`HostContainerView`), so it never waits for WebKit to lay the page out
// again: the page only learns how much of its foot the composer covers (`--dock-height`) and keeps
// its transcript clear of it.

/// What the app tells the composer about the screen it sits on.
struct ComposerConfig: Equatable {
    enum Screen: Equatable { case none, chat }
    var screen: Screen = .none
    var sessionId: String?
    var readOnly = false
    var readOnlyText = ""
    var working = false
    var chip: ModelChip?
    var hasModels = false
}

typealias PendingFile = (id: String, attachment: Attachment)

extension ComposerView {
    /// The host reuses one composer across conversations. Capture the destination before
    /// starting asynchronous file access or image conversion, including for transcript drops.
    func prepareAttachments(_ load: @escaping @MainActor () async -> [Attachment]) {
        guard config.screen == .chat, !config.readOnly else { return }
        let destination = draftID
        attachmentLoads += 1
        Task { [weak self] in
            let files = await load()
            guard let self, draftID == destination, draftScope == API.serverScope else { return }
            attachmentLoads -= 1
            guard !config.readOnly else { return }
            if files.isEmpty { feedback?.show("Couldn’t add attachments") }
            else { addFiles(files) }
        }
    }

    func prepareFiles(_ urls: [URL]) {
        guard config.screen == .chat, !config.readOnly else { return }
        let destination = draftID
        attachmentLoads += 1
        Task { [weak self] in
            let batch = await ImagePrep.fileBatch(urls)
            guard let self, draftID == destination, draftScope == API.serverScope else { return }
            attachmentLoads -= 1
            guard !config.readOnly else { return }
            addFiles(batch.files)
            for reason in batch.reasons.sorted() { feedback?.show(reason) }
        }
    }

    func rememberFiles(_ files: [PendingFile]) {
        guard config.screen == .chat, let session = config.sessionId, draftScope == API.serverScope else { return }
        let ids = files.map(\.id)
        let cache = ChatMediaCache.shared
        let previous = cache.pendingFileIDs.peek(session) ?? []
        guard previous != ids else { return }
        cache.pendingFileIDs[session] = ids.isEmpty ? nil : ids
        onEvent?(.filesChanged(session: session, previous: previous, files: files))
    }

    func restoreFiles() {
        let cache = ChatMediaCache.shared
        guard config.screen == .chat, let session = config.sessionId,
              let ids = cache.pendingFileIDs.peek(session) else { return }
        let files: [(String, Attachment)] = ids.compactMap { id in cache.draft(id).map { (id, $0) } }
        if appendAttachments(files) < ids.count {
            if files.isEmpty { rememberFiles([]) }
            feedback?.show("Some attachments are no longer available. Add them again before sending.")
        }
    }

    /// Parsed drafts contain filenames, but only live annotations have a local crop ID.
    /// Keep the note visible when its image has been evicted or the app was relaunched.
    func restoredAnnotations(_ parsed: [DraftAnnotation], session: String? = nil) -> [DraftAnnotation] {
        guard !parsed.isEmpty else { return [] }
        var result = parsed
        if let session, let cached = ChatMediaCache.shared.draftAnnotations(for: session),
           AnnotationCodec.compose(annotations: cached, body: "") == AnnotationCodec.compose(annotations: parsed, body: "") {
            result = cached
        }
        if !hasRegionImages(result) {
            feedback?.show("An annotation is missing its image. Recreate or remove it before sending.")
        }
        return result
    }

    private func hasRegionImages(_ annotations: [DraftAnnotation]) -> Bool {
        annotations.allSatisfy { annotation in
            guard annotation.kind == .region else { return true }
            guard let id = annotation.attachmentID else { return false }
            return ChatMediaCache.shared.draft(id) != nil
        }
    }

    func canSubmitAttachments(_ annotations: [DraftAnnotation]) -> Bool {
        if attachmentLoads > 0 {
            feedback?.show("Preparing attachments…")
            return false
        }
        guard hasRegionImages(annotations) else {
            feedback?.show("Recreate the missing image annotation or remove it before sending.")
            return false
        }
        return true
    }

    /// Preflight every region reference before replacing an empty composer or
    /// relinquishing the original message's retry payload.
    func restoreSend(text: String, files: [Attachment]) -> Bool {
        guard canRestoreSend, let session = config.sessionId, config.screen == .chat, !config.readOnly,
              files.count <= ImagePrep.maxAttachments else { return false }
        var notes = AnnotationCodec.split(text).annotations
        var remaining = files
        var regions: [(Int, Attachment)] = []
        for index in notes.indices.reversed() where notes[index].kind == .region {
            guard let name = notes[index].attachmentName,
                  let position = remaining.lastIndex(where: { $0.name == name }) else { return false }
            regions.append((index, remaining.remove(at: position)))
        }
        for index in remaining.indices {
            let file = remaining[index]
            if remaining[..<index].contains(where: { $0.name == file.name && $0.data == file.data }) { return false }
        }
        let cache = ChatMediaCache.shared
        for (index, file) in regions { notes[index].attachmentID = cache.saveDraft(file) }
        cache.saveDraftAnnotations(notes, for: session)
        draftRevision += 1
        configure(config, draft: text)
        guard addFiles(remaining) == remaining.count,
              notes.compactMap(\.attachmentID).allSatisfy({ cache.draft($0) != nil }) else {
            clearDraft()
            return false
        }
        return true
    }

    func offerUndo(_ title: String, name: String, restore: @escaping @MainActor (ComposerView) -> Void) {
        let destination = draftID
        let revision = draftRevision
        feedback?.offerUndo(title, name: name, manager: draftUndoManager) { [weak self] in
            guard let self, self.draftID == destination, self.draftRevision == revision,
                  !self.config.readOnly else { return }
            restore(self)
        }
    }
}

/// The page's own view of the chat that the composer shows (`composerState` from app.js).
struct ComposerPageState: Equatable {
    var canContinue = false
    var stopping = false
    /// The progress button: nil hides it.
    var progress: Progress?
    /// Earlier prompts, newest first (↑ in an empty composer).
    var history: [String] = []
    /// The agent's badge above the composer while the reader is away from the end of the chat: nil hides it, otherwise
    /// what waits at the end ("working", "unread", "waiting" or "").
    var below: String?
    var belowUnreadCount = 0
    var unreadBadge: String? {
        guard below == "unread", belowUnreadCount > 1 else { return nil }
        return belowUnreadCount > 99 ? "99+" : String(belowUnreadCount)
    }

    struct Progress: Equatable {
        var count: String
        var expanded: Bool
        var wide: Bool
    }
}

/// What the composer asks the app to do.
enum ComposerEvent {
    case send(text: String, mode: String, attachments: [IncomingAttachment])
    case stop
    case continueTurn
    case toggleProgress
    /// The agent's badge above the composer: back to the end of the chat.
    case scrollToBottom
    case draftChanged(String)
    case filesChanged(session: String, previous: [String], files: [PendingFile])
    case pickPhotos
    case pickFiles
    /// The panel's frame in the composer's coordinates.
    case modelPicker(CGRect)
    case previewImages(urls: [String], index: Int, sourceRect: CGRect? = nil)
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
#if os(macOS)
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
    static let side: CGFloat = CGFloat(ComposerColumnLayout.macMinSide)
    static let readWidth: CGFloat = CGFloat(ComposerColumnLayout.macReadWidth)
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
    static let side: CGFloat = CGFloat(ComposerColumnLayout.padMinSide)
    static let readWidth: CGFloat = CGFloat(ComposerColumnLayout.padReadWidth)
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

    static func additionalLines(expanded: Bool, height: CGFloat) -> Int {
        guard expanded, lineHeight > 0, height.isFinite else { return 0 }
        let availableLines = Int((height * 0.55 - field) / lineHeight) + 1
        return max(0, availableLines - maxLines)
    }
    /// Above the docked keyboard and at each side of the panel while it is up (iPhone).
    static let keyboardGap: CGFloat = 10
    /// Between rows stacked above the panel (an error, kept recordings).
    static let stackGap: CGFloat = 10

    static var isPhone: Bool { Idiom.isPhone }

    /// Responsive horizontal margin per side matching `--stage-pad-x` in `Web/tokens.css`.
    static func sidePadding(for containerWidth: CGFloat) -> CGFloat {
#if os(macOS)
        CGFloat(ComposerColumnLayout.macSidePadding(containerWidth: Double(containerWidth)))
#else
        CGFloat(ComposerColumnLayout.padSidePadding(containerWidth: Double(containerWidth)))
#endif
    }

    /// Centered composer column geometry on the 0.5 pt dock grid, shared by Mac and iOS/iPadOS.
    static func column(in containerWidth: CGFloat, sideOverride: CGFloat? = nil) -> (x: CGFloat, width: CGFloat) {
        let side = Double(sideOverride ?? sidePadding(for: containerWidth))
        let col = ComposerColumnLayout.column(
            containerWidth: Double(containerWidth),
            side: side,
            readWidth: Double(readWidth)
        )
        return (CGFloat(col.x), CGFloat(col.width))
    }

    /// iPhone at rest: the panel's corners concentric with the screen's (`--rest-inset`).
    static var restInset: CGFloat {
        let screen = Corner.screen > 0 ? Corner.screen : 55
        return min(26, max(side, screen - radius))
    }

    static var textScale: CGFloat {
        let s = UserDefaults.standard.double(forKey: "textScale")
        return s > 0 ? CGFloat(s) : 1
    }
    static var bodyFont: PlatformFont { .systemFont(ofSize: (baseFont * textScale).rounded(.toNearestOrEven)) }
    static var lineHeight: CGFloat { (baseFont * textScale * lineFactor).rounded() }
}

/// The composer's grays on the glass: a neutral light gray, no system blue cast (`tertiarySystemFill` made the white composer look dirty).
@MainActor
enum ComposerFill {
    static let control = PlatformColor.dynamic(light: PlatformColor.black.withAlphaComponent(0.05), dark: PlatformColor.white.withAlphaComponent(0.1))
    static let quote = PlatformColor.dynamic(light: .white, dark: PlatformColor.white.withAlphaComponent(0.095))
    static let quoteBorder = PlatformColor.dynamic(light: PlatformColor.black.withAlphaComponent(0.08), dark: PlatformColor.white.withAlphaComponent(0.07))
    static let quoteInk = PlatformColor.dynamic(light: PlatformColor.black.withAlphaComponent(0.80), dark: PlatformColor.white.withAlphaComponent(0.84))
}

/// Pure text, mention, voice, and command-ranking helpers shared by the iOS and macOS composers.
enum ComposerTextHelpers {
    /// Expands `"@<display label>"` tags for known peers or picked agents into `"@<agent id>"`.
    static func expandMentions(_ text: String, tags rawTags: [(tag: String, id: String)]) -> String {
        var seen = Set<String>()
        let tags = rawTags.filter { seen.insert($0.tag).inserted }.sorted { $0.tag.count > $1.tag.count }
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
        VoiceAttachment.appendVoiceRecordings(text, paths)
    }

    static func needsVoiceSpace(_ left: String, _ right: String) -> Bool {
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
        let head = before + (needsVoiceSpace(before, v) ? " " : "") + v
        return (head + (needsVoiceSpace(v, after) ? " " : "") + after, (head as NSString).length)
    }

    static func shortModelTitle(_ raw: String) -> String {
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

    static func scoreCommands(_ list: [[String: Any]], query: String) -> [(name: String, detail: String)] {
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
            return (c["name"] as? String ?? "", c["description"] as? String ?? "")
        }
    }
}
