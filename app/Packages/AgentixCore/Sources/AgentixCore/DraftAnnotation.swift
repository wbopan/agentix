import CoreGraphics
import Foundation

/// A single unified annotation accumulated in the composer (text selection or visual region capture
/// from Chat, File Viewer, PDF, Image, Artifact, or Webpage).
public struct DraftAnnotation: Identifiable, Equatable, Codable, Sendable {
    public enum Kind: String, Equatable, Codable, Sendable {
        case text
        case region
    }

    public struct Source: Equatable, Codable, Sendable {
        /// Surface kind: `"chat"`, `"file"`, `"pdf"`, `"image"`, `"web"`, `"artifact"`.
        public var kind: String
        /// Compact human-readable source name (e.g. `"Chat"`, `"fig2.png"`, `"App.swift#L12-L18"`).
        public var label: String
        /// Full file path or URL when originating outside the chat transcript.
        public var location: String?
        /// Optional 1-based page number (PDF).
        public var page: Int?
        /// Optional line range label (e.g. `"42"` or `"42-48"`).
        public var lines: String?

        public init(
            kind: String,
            label: String,
            location: String? = nil,
            page: Int? = nil,
            lines: String? = nil
        ) {
            self.kind = kind
            self.label = label
            self.location = location
            self.page = page
            self.lines = lines
        }

        public static let chat = Source(kind: "chat", label: "Chat")
    }

    public struct NormalizedBox: Equatable, Codable, Sendable {
        public var x: Double
        public var y: Double
        public var w: Double
        public var h: Double

        public init(x: Double, y: Double, w: Double, h: Double) {
            self.x = max(0, min(1, x))
            self.y = max(0, min(1, y))
            self.w = max(0, min(1, w))
            self.h = max(0, min(1, h))
        }

        public init(_ rect: CGRect) {
            self.init(
                x: Double(rect.minX),
                y: Double(rect.minY),
                w: Double(rect.width),
                h: Double(rect.height)
            )
        }

        public var formatted: String {
            String(format: "%.2f,%.2f,%.2f,%.2f", x, y, w, h)
        }

        public static func parse(_ raw: String) -> NormalizedBox? {
            let parts = raw.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            guard parts.count == 4 else { return nil }
            return NormalizedBox(x: parts[0], y: parts[1], w: parts[2], h: parts[3])
        }
    }

    public var id: String
    public var kind: Kind
    public var source: Source
    /// Selected text excerpt (`.text`) or optional brief caption (`.region`).
    public var excerpt: String
    /// Optional surrounding context kept for short text phrases.
    public var contextBefore: String?
    public var contextAfter: String?
    /// Normalized `[0, 1]` selection rectangle on the source image/page (`.region`).
    public var rect: NormalizedBox?
    /// Staged draft media ID (in `ChatMediaCache`) holding the spotlight crop JPEG (`.region`).
    public var attachmentID: String?
    /// Outgoing filename of the spotlight crop JPEG so the agent links the note to the uploaded image.
    public var attachmentName: String?
    /// Silent DOM selector / accessible snippet captured under the hood for HTML region selections.
    public var domHint: String?
    /// User's inline comment from the floating annotation input (empty means pure quote/reference).
    public var note: String

    public init(
        id: String = UUID().uuidString,
        kind: Kind,
        source: Source,
        excerpt: String = "",
        contextBefore: String? = nil,
        contextAfter: String? = nil,
        rect: NormalizedBox? = nil,
        attachmentID: String? = nil,
        attachmentName: String? = nil,
        domHint: String? = nil,
        note: String = ""
    ) {
        self.id = id
        self.kind = kind
        self.source = source
        self.excerpt = excerpt
        self.contextBefore = contextBefore
        self.contextAfter = contextAfter
        self.rect = rect
        self.attachmentID = attachmentID
        self.attachmentName = attachmentName
        self.domHint = domHint
        self.note = note.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var hasNote: Bool {
        !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Compact single-line text shown inside a wrapping composer capsule.
    /// Always keeps the selected excerpt or source visible alongside any note so an annotation
    /// never appears as a bare unanchored note.
    public var pillLabel: String {
        let trimmedNote = AnnotationCodec.singleLine(note)
        let prefix = shortSourcePrefix
        if kind == .text {
            let ex = AnnotationCodec.singleLine(excerpt)
            if !trimmedNote.isEmpty {
                let shortEx = Self.compactExcerpt(ex, limit: 28)
                if let prefix, !prefix.isEmpty {
                    return shortEx.isEmpty ? "\(prefix): \(trimmedNote)" : "\(prefix) “\(shortEx)” \(trimmedNote)"
                }
                return shortEx.isEmpty ? trimmedNote : "“\(shortEx)” \(trimmedNote)"
            }
            if !ex.isEmpty {
                if let prefix, !prefix.isEmpty {
                    return "\(prefix): \(ex)"
                }
                return ex
            }
        }
        if !trimmedNote.isEmpty {
            if let prefix, !prefix.isEmpty {
                return "\(prefix): \(trimmedNote)"
            }
            return trimmedNote
        }
        if let prefix, !prefix.isEmpty { return prefix }
        return source.label.isEmpty ? "Annotation" : source.label
    }

    /// Compact single-line target summary (selected text excerpt for text annotations, or source label
    /// for visual regions) shown as the leading anchor inside composer capsules.
    public var targetPreview: String {
        let prefix = shortSourcePrefix
        if kind == .text {
            let ex = AnnotationCodec.singleLine(excerpt)
            if let prefix, !prefix.isEmpty {
                return ex.isEmpty ? prefix : "\(prefix): \(ex)"
            }
            if !ex.isEmpty { return ex }
        }
        if let prefix, !prefix.isEmpty { return prefix }
        return source.label.isEmpty ? "Annotation" : source.label
    }

    private static func compactExcerpt(_ text: String, limit: Int) -> String {
        guard !text.isEmpty else { return "" }
        if text.count <= limit { return text }
        let idx = text.index(text.startIndex, offsetBy: max(1, limit - 1))
        return String(text[..<idx]).trimmingCharacters(in: .whitespaces) + "…"
    }

    /// Short source identifier for non-chat annotations (filename, host, or PDF page).
    public var shortSourcePrefix: String? {
        guard source.kind != "chat" else { return nil }
        let base = source.label.trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty {
            if let page = source.page, page > 0 { return "p.\(page)" }
            return nil
        }
        if source.kind == "pdf", let page = source.page, page > 0, !base.contains("p.") {
            return "\(base) p.\(page)"
        }
        return base
    }
}

/// Deterministic serialization and round-trip parsing for unified annotations (`<annotations>...</annotations>`)
/// with full backward compatibility for plain leading `> ` Markdown quotes.
public enum AnnotationCodec {
    public static let maxAnnotations = 20
    public static let maxNoteLength = 2000
    public static let openTag = "<annotations>"
    public static let closeTag = "</annotations>"
    private static let escapedCloseTag = "<\\/annotations>"

    public static func singleLine(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func normalizeNote(_ raw: String) -> String {
        let trimmed = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count > maxNoteLength {
            return String(trimmed.prefix(maxNoteLength)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return trimmed
    }

    /// Builds a normalized text annotation with source metadata and optional anchor context.
    public static func makeText(
        excerpt rawExcerpt: String,
        note rawNote: String = "",
        source: DraftAnnotation.Source = .chat,
        before rawBefore: String? = nil,
        after rawAfter: String? = nil,
        preserveWhitespace: Bool = false
    ) -> DraftAnnotation? {
        guard let normalized = ComposerQuote.normalize(rawExcerpt, preserveWhitespace: preserveWhitespace) else {
            return nil
        }
        let note = normalizeNote(rawNote)
        var ctxBefore: String?
        var ctxAfter: String?
        if normalized.count < PreviewQuote.contextThreshold {
            let b = compactSnippet(rawBefore, keepTail: true)
            let a = compactSnippet(rawAfter, keepTail: false)
            if !b.isEmpty { ctxBefore = b }
            if !a.isEmpty { ctxAfter = a }
        }
        return DraftAnnotation(
            kind: .text,
            source: source,
            excerpt: normalized,
            contextBefore: ctxBefore,
            contextAfter: ctxAfter,
            note: note
        )
    }

    /// Builds a normalized visual region annotation backed by a staged spotlight JPEG attachment.
    public static func makeRegion(
        source: DraftAnnotation.Source,
        rect: DraftAnnotation.NormalizedBox,
        attachmentID: String,
        attachmentName: String,
        note rawNote: String = "",
        domHint rawDomHint: String? = nil
    ) -> DraftAnnotation {
        let hint = rawDomHint.map { singleLine($0) }.flatMap { $0.isEmpty ? nil : String($0.prefix(240)) }
        return DraftAnnotation(
            kind: .region,
            source: source,
            rect: rect,
            attachmentID: attachmentID,
            attachmentName: attachmentName,
            domHint: hint,
            note: normalizeNote(rawNote)
        )
    }

    /// Serializes accumulated annotations and message body into the outgoing Markdown/prompt payload.
    /// A single bare chat text quote with no note stays standard leading `> ` Markdown for zero clutter.
    public static func compose(annotations: [DraftAnnotation], body: String) -> String {
        guard !annotations.isEmpty else { return body }
        if annotations.count == 1,
           let only = annotations.first,
           only.kind == .text,
           only.source.kind == "chat",
           !only.hasNote,
           only.contextBefore == nil,
           only.contextAfter == nil {
            return ComposerQuote.compose(quote: only.excerpt, body: body)
        }

        var blocks: [String] = []
        blocks.reserveCapacity(annotations.count)
        for (idx, ann) in annotations.enumerated() {
            var lines: [String] = []
            let label = singleLine(ann.source.label.isEmpty ? ann.source.kind : ann.source.label)
            lines.append("[\(idx + 1)] \(ann.kind.rawValue) (\(escapeTag(label)))")
            if let loc = ann.source.location?.trimmingCharacters(in: .whitespacesAndNewlines), !loc.isEmpty {
                lines.append("Source: \(escapeTag(singleLine(loc)))")
            }
            if let page = ann.source.page, page > 0 {
                lines.append("Page: \(page)")
            }
            if let lineRange = ann.source.lines?.trimmingCharacters(in: .whitespacesAndNewlines), !lineRange.isEmpty {
                lines.append("Lines: \(escapeTag(singleLine(lineRange)))")
            }
            if let rect = ann.rect {
                lines.append("BBox: \(rect.formatted)")
            }
            if let img = ann.attachmentName?.trimmingCharacters(in: .whitespacesAndNewlines), !img.isEmpty {
                lines.append("Image: \(escapeTag(singleLine(img)))")
            }
            if let dom = ann.domHint?.trimmingCharacters(in: .whitespacesAndNewlines), !dom.isEmpty {
                lines.append("DOM: \(escapeTag(singleLine(dom)))")
            }
            if !ann.excerpt.isEmpty {
                lines.append(formatField("Quote", ann.excerpt))
            }
            if ann.contextBefore != nil || ann.contextAfter != nil {
                let single = ComposerQuote.preview(ann.excerpt)
                let left = ann.contextBefore.map { "…\($0) " } ?? ""
                let right = ann.contextAfter.map { " \($0)…" } ?? ""
                lines.append("Context: \(escapeTag("\(left)[\(single)]\(right)"))")
            }
            if ann.hasNote {
                lines.append(formatField("Note", ann.note))
            }
            blocks.append(lines.joined(separator: "\n"))
        }

        let header = "\(openTag)\n\(blocks.joined(separator: "\n\n"))\n\(closeTag)"
        return body.isEmpty ? header : "\(header)\n\n\(body)"
    }

    /// Parses a leading `<annotations>...</annotations>` block (or legacy `> ` quote run) back into
    /// `(annotations, body)`.
    public static func split(_ raw: String) -> (annotations: [DraftAnnotation], body: String) {
        let text = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if text.hasPrefix("\(openTag)\n") {
            let afterOpen = text.index(text.startIndex, offsetBy: openTag.count + 1)
            var searchStart = afterOpen
            while let closeRange = text.range(of: "\n\(closeTag)", range: searchStart..<text.endIndex) {
                let tailStart = closeRange.upperBound
                if tailStart == text.endIndex || text[tailStart] == "\n" {
                    let inner = String(text[afterOpen..<closeRange.lowerBound])
                    var remainder = String(text[tailStart...])
                    while remainder.hasPrefix("\n") { remainder.removeFirst() }
                    let parsed = parseEntries(inner)
                    if !parsed.isEmpty {
                        return (parsed, remainder)
                    }
                    break
                }
                searchStart = closeRange.upperBound
            }
        }
        let legacy = ComposerQuote.splitDraft(raw)
        if let quote = legacy.quote {
            let ann = DraftAnnotation(kind: .text, source: .chat, excerpt: quote)
            return ([ann], legacy.body)
        }
        return ([], raw)
    }

    /// True when the draft can be submitted (any non-empty text, attachment, or annotation).
    public static func canSend(
        text: String,
        attachmentCount: Int,
        annotations: [DraftAnnotation]
    ) -> Bool {
        if attachmentCount > 0 { return true }
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        return !annotations.isEmpty
    }

    // MARK: Private helpers

    private static func escapeTag(_ s: String) -> String {
        s.replacingOccurrences(of: "<(\\\\*)\\/annotations>", with: "<\\\\$1/annotations>", options: .regularExpression)
    }

    private static func unescapeTag(_ s: String) -> String {
        s.replacingOccurrences(of: "<\\\\(\\\\*)\\/annotations>", with: "<$1/annotations>", options: .regularExpression)
    }

    private static func formatField(_ key: String, _ value: String) -> String {
        let normalized = escapeTag(value)
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let parts = normalized.components(separatedBy: "\n")
        guard let first = parts.first else { return "\(key):" }
        if parts.count == 1 { return "\(key): \(first)" }
        let rest = parts.dropFirst().map { "  \($0)" }.joined(separator: "\n")
        return "\(key): \(first)\n\(rest)"
    }

    private static func parseEntries(_ inner: String) -> [DraftAnnotation] {
        let lines = inner.components(separatedBy: "\n")
        var result: [DraftAnnotation] = []
        var curKind: DraftAnnotation.Kind?
        var curLabel = ""
        var curLocation: String?
        var curPage: Int?
        var curLines: String?
        var curRect: DraftAnnotation.NormalizedBox?
        var curImage: String?
        var curDom: String?
        var curQuoteLines: [String] = []
        var curNoteLines: [String] = []
        var activeMultiline: String? // "quote" | "note"

        func flush() {
            guard let kind = curKind else { return }
            let srcKind: String
            if let page = curPage, page > 0 { srcKind = "pdf" }
            else if let loc = curLocation {
                let lower = loc.lowercased()
                if lower.hasPrefix("http://") || lower.hasPrefix("https://") { srcKind = "web" }
                else if kind == .region { srcKind = "image" }
                else { srcKind = "file" }
            } else if curLabel.lowercased() == "chat" {
                srcKind = "chat"
            } else {
                srcKind = kind == .region ? "image" : "file"
            }
            let src = DraftAnnotation.Source(
                kind: srcKind,
                label: curLabel,
                location: curLocation,
                page: curPage,
                lines: curLines
            )
            let ann = DraftAnnotation(
                kind: kind,
                source: src,
                excerpt: unescapeTag(curQuoteLines.joined(separator: "\n")),
                rect: curRect,
                attachmentName: curImage,
                domHint: curDom,
                note: unescapeTag(curNoteLines.joined(separator: "\n"))
            )
            result.append(ann)
            curKind = nil
            curLabel = ""
            curLocation = nil
            curPage = nil
            curLines = nil
            curRect = nil
            curImage = nil
            curDom = nil
            curQuoteLines = []
            curNoteLines = []
            activeMultiline = nil
        }

        for (idx, line) in lines.enumerated() {
            if line.hasPrefix("  "), let mode = activeMultiline {
                let content = String(line.dropFirst(2))
                if mode == "quote" { curQuoteLines.append(content) }
                else if mode == "note" { curNoteLines.append(content) }
                continue
            }
            if line.isEmpty {
                if let mode = activeMultiline {
                    // Preserve interior blank lines in a multiline Quote/Note even when trailing
                    // indentation spaces on an empty line were stripped upstream.
                    var lookahead = idx + 1
                    while lookahead < lines.count, lines[lookahead].isEmpty { lookahead += 1 }
                    if lookahead < lines.count, lines[lookahead].hasPrefix("  ") {
                        if mode == "quote" { curQuoteLines.append("") }
                        else if mode == "note" { curNoteLines.append("") }
                        continue
                    }
                }
                activeMultiline = nil
                continue
            }
            if let header = parseHeader(line) {
                flush()
                curKind = header.kind
                curLabel = unescapeTag(header.label)
                activeMultiline = nil
                continue
            }
            guard curKind != nil else { continue }
            if line.hasPrefix("Source: ") {
                curLocation = unescapeTag(String(line.dropFirst(8)))
                activeMultiline = nil
            } else if line.hasPrefix("Page: ") {
                let rawPage = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                if let p = Int(rawPage), p > 0 { curPage = p }
                activeMultiline = nil
            } else if line.hasPrefix("Lines: ") {
                curLines = unescapeTag(String(line.dropFirst(7)))
                activeMultiline = nil
            } else if line.hasPrefix("BBox: ") {
                curRect = DraftAnnotation.NormalizedBox.parse(String(line.dropFirst(6)))
                activeMultiline = nil
            } else if line.hasPrefix("Image: ") {
                curImage = unescapeTag(String(line.dropFirst(7)))
                activeMultiline = nil
            } else if line.hasPrefix("DOM: ") {
                curDom = unescapeTag(String(line.dropFirst(5)))
                activeMultiline = nil
            } else if line.hasPrefix("Quote: ") {
                curQuoteLines = [String(line.dropFirst(7))]
                activeMultiline = "quote"
            } else if line.hasPrefix("Note: ") {
                curNoteLines = [String(line.dropFirst(6))]
                activeMultiline = "note"
            } else {
                activeMultiline = nil
            }
        }
        flush()
        return result
    }

    private static func parseHeader(_ line: String) -> (kind: DraftAnnotation.Kind, label: String)? {
        guard line.hasPrefix("["), let closeBracket = line.firstIndex(of: "]") else { return nil }
        let idxPart = line[line.index(after: line.startIndex)..<closeBracket]
        guard !idxPart.isEmpty, idxPart.allSatisfy(\.isNumber) else { return nil }
        let rest = line[line.index(after: closeBracket)...].trimmingCharacters(in: .whitespaces)
        guard let openParen = rest.firstIndex(of: "("), rest.hasSuffix(")") else { return nil }
        let kindRaw = rest[..<openParen].trimmingCharacters(in: .whitespaces)
        guard let kind = DraftAnnotation.Kind(rawValue: kindRaw) else { return nil }
        let labelStart = rest.index(after: openParen)
        let labelEnd = rest.index(before: rest.endIndex)
        guard labelStart < labelEnd else { return nil }
        return (kind, String(rest[labelStart..<labelEnd]))
    }

    private static func compactSnippet(_ raw: String?, keepTail: Bool) -> String {
        guard let raw else { return "" }
        let collapsed = singleLine(raw)
        guard !collapsed.isEmpty else { return "" }
        if collapsed.count <= PreviewQuote.contextRadius { return collapsed }
        if keepTail {
            return String(collapsed.suffix(PreviewQuote.contextRadius)).trimmingCharacters(in: .whitespaces)
        }
        return String(collapsed.prefix(PreviewQuote.contextRadius)).trimmingCharacters(in: .whitespaces)
    }
}
