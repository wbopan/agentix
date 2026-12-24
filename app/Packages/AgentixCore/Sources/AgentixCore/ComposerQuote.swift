import Foundation

/// Pure helpers for the composer's single embedded reply quote: normalization, single-line
/// preview formatting, Markdown serialization (`> ` lines), and persisted draft round-tripping.
public enum ComposerQuote {
    public static let maxLength = 4000

    /// Trims blank leading/trailing lines and caps length at `maxLength` characters.
    public static func normalize(_ raw: String, preserveWhitespace: Bool = false) -> String? {
        var lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
        while let first = lines.first, first.trimmingCharacters(in: .whitespaces).isEmpty {
            lines.removeFirst()
        }
        while let last = lines.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            lines.removeLast()
        }
        var joined = lines.joined(separator: "\n")
        if !preserveWhitespace { joined = joined.trimmingCharacters(in: .whitespacesAndNewlines) }
        if joined.count > maxLength { joined = String(joined.prefix(maxLength)) }
        return joined.isEmpty ? nil : joined
    }

    /// Single-line preview shown inside the embedded composer pill (collapses line breaks and
    /// runs of whitespace into single spaces so multi-line quotes read cleanly on one line).
    public static func preview(_ raw: String) -> String {
        guard let normalized = normalize(raw) else { return "" }
        return normalized
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    /// Formats a quote as Markdown blockquote lines (`> ` per line, `>` for blank interior lines).
    public static func quoteLines(_ raw: String) -> String {
        guard let normalized = normalize(raw, preserveWhitespace: true) else { return "" }
        return normalized
            .components(separatedBy: "\n")
            .map { $0.isEmpty ? ">" : "> " + $0 }
            .joined(separator: "\n")
    }

    /// Combines an optional pending quote with the reply body into the outgoing Markdown string
    /// (or persisted chat draft). Returns `body` unchanged when `quote` is empty.
    public static func compose(quote: String?, body: String) -> String {
        guard let quote, !quote.isEmpty else { return body }
        let quoted = quoteLines(quote)
        guard !quoted.isEmpty else { return body }
        return body.isEmpty ? quoted : quoted + "\n\n" + body
    }

    /// Restores a single leading `> ` quote run from a persisted chat draft back into
    /// `(quote, body)`. Only matches `> ` or bare `>` lines emitted by `quoteLines` so pasted
    /// `>>` or `>>>` code prompts stay untouched in the text field.
    public static func splitDraft(_ raw: String) -> (quote: String?, body: String) {
        let text = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = text.components(separatedBy: "\n")
        guard let first = lines.first, first.hasPrefix("> ") || first == ">" else { return (nil, raw) }
        var i = 0
        var qLines: [String] = []
        while i < lines.count {
            let line = lines[i]
            if line.hasPrefix("> ") {
                qLines.append(String(line.dropFirst(2)))
            } else if line == ">" {
                qLines.append("")
            } else {
                break
            }
            i += 1
        }
        while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).isEmpty {
            i += 1
        }
        guard let quote = normalize(qLines.joined(separator: "\n"), preserveWhitespace: true) else {
            return (nil, raw)
        }
        let body = lines[i...].joined(separator: "\n")
        return (quote, body)
    }
}
