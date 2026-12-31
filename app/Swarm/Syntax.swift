import AgentixCore
import SwiftUI

/// The same small highlighter the page uses (`Web/markdown.js`), for the native code blocks:
/// comments, strings, numbers, keywords, types and call names, no language grammar and no
/// dependency. Colors come from `Color.tok…`, which match the page's `--tok-*`.
enum Syntax {
    private static let common: Set<String> = [
        "async", "await", "break", "case", "catch", "class", "const", "continue",
        "default", "def", "defer", "del", "do", "elif", "else", "enum", "export",
        "extends", "extension", "false", "fileprivate", "finally", "fn", "for",
        "from", "func", "guard", "if", "impl", "import", "in", "init", "interface",
        "internal", "is", "lambda", "let", "match", "mut", "new", "nil", "none",
        "None", "not", "null", "open", "or", "override", "package", "pass",
        "private", "protocol", "pub", "public", "raise", "return", "self", "Self",
        "static", "struct", "super", "switch", "this", "throw", "throws", "trait",
        "true", "True", "False", "try", "type", "typeof", "undefined", "use",
        "var", "void", "where", "while", "with", "yield", "final", "actor", "some",
        "any", "nonisolated", "MainActor",
    ]
    private static let shell: Set<String> = [
        "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
        "case", "esac", "function", "export", "local", "return", "exit", "set",
        "echo", "cd", "git", "sudo", "bash", "sh", "zsh",
    ]

    /// `code` with token colors; plain text for a language we do not pretend to know.
    static func highlight(_ code: String, lang: String) -> AttributedString {
        let l = lang.lowercased().trimmingCharacters(in: .whitespaces)
        if l == "diff" || l == "patch" { return diff(code) }
        if l == "text" || l == "txt" || l == "plain" || l == "log" { return AttributedString(code) }

        let isShell = ["sh", "bash", "zsh", "shell", "console"].contains(l)
        let isPython = l == "py" || l == "python"
        let isJSON = l == "json"
        let hashComments = isPython || isShell || ["yaml", "yml", "toml", "ruby", "rb"].contains(l)
        let words = isShell ? shell : common

        var out = AttributedString()
        let chars = Array(code)
        var i = 0

        func take(_ range: Range<Int>, _ color: Color?) {
            var piece = AttributedString(String(chars[range]))
            if let color { piece.foregroundColor = color }
            out.append(piece)
        }
        func scan(while test: (Character) -> Bool, from start: Int) -> Int {
            var j = start
            while j < chars.count, test(chars[j]) { j += 1 }
            return j
        }

        while i < chars.count {
            let ch = chars[i]
            let next = i + 1 < chars.count ? chars[i + 1] : nil

            // Line comment
            if (!isJSON && ch == "/" && next == "/") || (hashComments && ch == "#") {
                let j = scan(while: { $0 != "\n" }, from: i)
                take(i..<j, .tokComment)
                i = j
                continue
            }
            // Block comment
            if !isJSON, ch == "/", next == "*" {
                var j = i + 2
                while j < chars.count, !(chars[j] == "*" && j + 1 < chars.count && chars[j + 1] == "/") { j += 1 }
                j = min(j + 2, chars.count)
                take(i..<j, .tokComment)
                i = j
                continue
            }
            // String
            if ch == "\"" || ch == "'" || ch == "`" {
                var j = i + 1
                while j < chars.count {
                    if chars[j] == "\\" { j += 2; continue }
                    if chars[j] == ch || chars[j] == "\n" { break }
                    j += 1
                }
                j = min(j + 1, chars.count)
                take(i..<j, .tokString)
                i = j
                continue
            }
            // Number
            if ch.isNumber {
                let j = scan(while: { $0.isHexDigit || $0 == "." || $0 == "x" || $0 == "_" }, from: i)
                take(i..<j, .tokNumber)
                i = j
                continue
            }
            // Decorator or attribute
            if ch == "@", let n = next, n.isLetter || n == "_" {
                let j = scan(while: { $0.isLetter || $0.isNumber || $0 == "_" }, from: i + 1)
                take(i..<j, .tokKeyword)
                i = j
                continue
            }
            // Word
            if ch.isLetter || ch == "_" || ch == "$" {
                let j = scan(while: { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "$" }, from: i)
                let word = String(chars[i..<j])
                if words.contains(word) {
                    take(i..<j, .tokKeyword)
                } else if word.count > 1, let first = word.first, first.isUppercase {
                    take(i..<j, .tokType)
                } else if j < chars.count, chars[j] == "(" {
                    take(i..<j, .tokFunction)
                } else {
                    take(i..<j, nil)
                }
                i = j
                continue
            }
            take(i..<(i + 1), nil)
            i += 1
        }
        return out
    }

    private static func diff(_ code: String) -> AttributedString {
        var out = AttributedString()
        let lines = code.components(separatedBy: "\n")
        for (idx, line) in lines.enumerated() {
            var piece = AttributedString(line)
            if line.hasPrefix("+"), !line.hasPrefix("+++") { piece.foregroundColor = .tokAdded }
            else if line.hasPrefix("-"), !line.hasPrefix("---") { piece.foregroundColor = .tokRemoved }
            else if line.hasPrefix("@@") { piece.foregroundColor = .tokType }
            out.append(piece)
            if idx < lines.count - 1 { out.append(AttributedString("\n")) }
        }
        return out
    }
}

/// A fenced code block: the language, a copy button, and the code itself, wrapped rather than
/// scrolled sideways.
struct CodeBlock: View {
    let code: String
    var lang: String = ""
    var size: CGFloat = 13
    /// Shown in place of the language, for code that is not a fenced block (a step's command, its stdout).
    var label: String? = nil

    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(label ?? (lang.isEmpty ? "code" : lang.lowercased()))
                    .font(.ui(size: 11, design: .monospaced))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                CopyButton(text: code, copied: $copied)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Color.line.opacity(0.14))
            Text(Syntax.highlight(code, lang: lang))
                .font(.ui(size: size, design: .monospaced))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
        }
        .background(Color.bubble, in: .rect(cornerRadius: Corner.block))
        .overlay(RoundedRectangle(cornerRadius: Corner.block).stroke(Color.line, lineWidth: 0.5))
    }
}

/// Copies text and says so for a moment.
struct CopyButton: View {
    let text: String
    @Binding var copied: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button {
            Pasteboard.string = text
            withAnimation(reduceMotion ? nil : Motion.standard) { copied = true }
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                withAnimation(reduceMotion ? nil : Motion.standard) { copied = false }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: ui(12), weight: .medium))
                    .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                Text(copied ? "Copied" : "Copy").font(.ui(size: 12, weight: .medium))
            }
            .foregroundStyle(copied ? Color.green : Color.ink2)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "Copied" : "Copy code")
    }
}
