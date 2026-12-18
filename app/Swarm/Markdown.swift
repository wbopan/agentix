import SwiftUI

/// Markdown as the agents write it: paragraphs, headings, lists, quotes, code blocks and tables.
struct MarkdownText: View {
    let text: String
    var size: CGFloat = 17

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(Self.parse(text).enumerated()), id: \.offset) { _, block in
                view(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    enum Block {
        case paragraph(String)
        case heading(Int, String)
        case item(indent: Int, marker: String, text: String)
        case code(String, lang: String)
        case quote(String)
        case rule
        case table([[String]])
    }

    @ViewBuilder
    private func view(_ block: Block) -> some View {
        switch block {
        case .paragraph(let s):
            Text(Self.inline(s)).font(.ui(size: size)).lineSpacing(4).textSelection(.enabled)
        case .heading(let level, let s):
            Text(Self.inline(s))
                .font(.ui(size: level <= 1 ? size + 5 : (level == 2 ? size + 3 : size + 1), weight: .semibold))
                .textSelection(.enabled)
                .padding(.top, 4)
        case .item(let indent, let marker, let s):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker).font(.ui(size: size)).foregroundStyle(Color.ink2).monospacedDigit()
                Text(Self.inline(s)).font(.ui(size: size)).lineSpacing(4).textSelection(.enabled)
            }
            .padding(.leading, CGFloat(indent) * 18 + 2)
            .padding(.top, -3)
        case .code(let s, let lang):
            CodeBlock(code: s, lang: lang, size: size - 4)
        case .quote(let s):
            Text(Self.inline(s)).font(.ui(size: size)).foregroundStyle(Color.ink2).lineSpacing(4)
                .textSelection(.enabled)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Capsule().fill(Color.line).frame(width: 3) }
        case .rule:
            Rectangle().fill(Color.line).frame(height: 1).padding(.vertical, 4)
        case .table(let rows):
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { r, cells in
                        GridRow {
                            ForEach(Array(cells.enumerated()), id: \.offset) { _, cell in
                                Text(Self.inline(cell))
                                    .font(.ui(size: size - 2, weight: r == 0 ? .semibold : .regular))
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                        }
                        if r == 0 { Divider() }
                    }
                }
                .padding(12)
            }
            .background(Color.bubble.opacity(0.6), in: .rect(cornerRadius: Corner.block))
        }
    }

    /// Parsed blocks and inline runs by source text. A board of a hundred posts re-renders on every
    /// update and tab switch; parsing each post again each time is what made it stutter.
    @MainActor private static var blockCache: [String: [Block]] = [:]
    @MainActor private static var inlineCache: [String: AttributedString] = [:]

    @MainActor static func clearCaches() {
        blockCache.removeAll()
        inlineCache.removeAll()
    }

    @MainActor static func inline(_ s: String) -> AttributedString {
        if let hit = inlineCache[s] { return hit }
        if inlineCache.count > 4000 { inlineCache.removeAll() }
        let out = parseInline(s)
        inlineCache[s] = out
        return out
    }

    @MainActor static func parse(_ text: String) -> [Block] {
        if let hit = blockCache[text] { return hit }
        if blockCache.count > 1000 { blockCache.removeAll() }
        let out = parseBlocks(text)
        blockCache[text] = out
        return out
    }

    nonisolated static func parseInline(_ s: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false,
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible)
        var out = (try? AttributedString(markdown: s, options: options)) ?? AttributedString(s)
        boldLeftovers(&out)
        for run in out.runs where run.inlinePresentationIntent?.contains(.code) == true {
            out[run.range].backgroundColor = Color.bubble
        }
        return out
    }

    /// Apple's parser follows CommonMark's flanking rules, so `**标题（注）**：` or `前**粗（x）**后`
    /// keeps its asterisks: a `**` between full-width punctuation and CJK text does not count. Any
    /// `**…**` left as text (outside code, not starting or ending with a space) becomes bold here.
    nonisolated static func boldLeftovers(_ out: inout AttributedString) {
        var from = 0
        while true {
            let chars = Array(out.characters)
            guard let open = find("**", in: chars, from: from),
                  let close = find("**", in: chars, from: open + 3) else { return }
            let inner = (open + 2)..<close
            if chars[inner.lowerBound].isWhitespace || chars[inner.upperBound - 1].isWhitespace || chars[inner].contains("*") {
                from = open + 1
                continue
            }
            if out[range(out, open, close + 2)].runs.contains(where: { $0.inlinePresentationIntent?.contains(.code) == true }) {
                from = open + 1
                continue
            }
            // Runs as character offsets: indices do not survive a mutation.
            var pieces: [(Int, Int, InlinePresentationIntent?)] = []
            var lo = inner.lowerBound
            for run in out[range(out, inner.lowerBound, inner.upperBound)].runs {
                let n = out[run.range].characters.count
                pieces.append((lo, lo + n, run.inlinePresentationIntent))
                lo += n
            }
            for (a, b, intent) in pieces {
                out[range(out, a, b)].inlinePresentationIntent = (intent ?? []).union(.stronglyEmphasized)
            }
            out.removeSubrange(range(out, close, close + 2))
            out.removeSubrange(range(out, open, open + 2))
            from = close - 2
        }
    }

    private nonisolated static func range(_ s: AttributedString, _ lo: Int, _ hi: Int) -> Range<AttributedString.Index> {
        let c = s.characters
        let start = c.index(c.startIndex, offsetBy: lo)
        return start..<c.index(start, offsetBy: hi - lo)
    }

    private nonisolated static func find(_ marker: String, in chars: [Character], from: Int) -> Int? {
        let m = Array(marker)
        guard from >= 0, chars.count >= m.count else { return nil }
        var i = from
        while i + m.count <= chars.count {
            if Array(chars[i..<(i + m.count)]) == m { return i }
            i += 1
        }
        return nil
    }

    nonisolated static func parseBlocks(_ text: String) -> [Block] {
        var blocks: [Block] = []
        var para: [String] = []
        var code: [String]?
        var codeLang = ""
        var table: [[String]] = []

        func flush() {
            if !para.isEmpty {
                blocks.append(.paragraph(para.joined(separator: "\n")))
                para = []
            }
            if !table.isEmpty {
                blocks.append(.table(table))
                table = []
            }
        }

        for raw in text.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") {
                if let c = code {
                    blocks.append(.code(c.joined(separator: "\n"), lang: codeLang))
                    code = nil
                    codeLang = ""
                } else {
                    flush()
                    code = []
                    codeLang = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                }
                continue
            }
            if code != nil {
                code?.append(raw)
                continue
            }
            if line.isEmpty {
                flush()
                continue
            }
            if line.hasPrefix("|"), line.hasSuffix("|"), line.count > 1 {
                if !para.isEmpty { flush() }
                let cells = line.dropFirst().dropLast().components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
                if !cells.allSatisfy({ !$0.isEmpty && $0.allSatisfy { "-: ".contains($0) } }) { table.append(cells) }
                continue
            }
            if line.hasPrefix("#") {
                let level = line.prefix(while: { $0 == "#" }).count
                let rest = line.dropFirst(level)
                if level <= 6, rest.hasPrefix(" ") {
                    flush()
                    blocks.append(.heading(level, rest.trimmingCharacters(in: .whitespaces)))
                    continue
                }
            }
            if line.count >= 3, line.allSatisfy({ $0 == "-" || $0 == "*" || $0 == "_" }), Set(line).count == 1 {
                flush()
                blocks.append(.rule)
                continue
            }
            if line.hasPrefix(">") {
                flush()
                let body = line.dropFirst().trimmingCharacters(in: .whitespaces)
                if case .quote(let prev)? = blocks.last {
                    blocks[blocks.count - 1] = .quote(prev + "\n" + body)
                } else {
                    blocks.append(.quote(body))
                }
                continue
            }
            let indent = raw.prefix(while: { $0 == " " }).count / 2
            if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("+ ") {
                flush()
                blocks.append(.item(indent: min(indent, 4), marker: "•", text: String(line.dropFirst(2))))
                continue
            }
            let digits = line.prefix(while: { $0.isNumber })
            if !digits.isEmpty, digits.count <= 3 {
                let rest = line.dropFirst(digits.count)
                if rest.hasPrefix(". ") || rest.hasPrefix(") ") {
                    flush()
                    blocks.append(.item(indent: min(indent, 4), marker: "\(digits).", text: String(rest.dropFirst(2))))
                    continue
                }
            }
            if !table.isEmpty { flush() }
            para.append(line)
        }
        if let c = code { blocks.append(.code(c.joined(separator: "\n"), lang: codeLang)) }
        flush()
        return blocks
    }
}
