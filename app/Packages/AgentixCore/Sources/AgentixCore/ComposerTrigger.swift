import Foundation

/// The `@` mention or `/` command the caret is typing: from the nearest trigger before the caret, with no
/// space or line break in between. A trigger counts anywhere in the text, right after Chinese, English or
/// punctuation too; the full-width forms an input method types count as well.
public enum ComposerTrigger {
    public enum Kind: Equatable { case slash, mention }

    public struct Token: Equatable {
        public var kind: Kind
        /// The trigger and the query after it, in UTF-16 offsets.
        public var range: NSRange
        public var query: String

        public init(kind: Kind, range: NSRange, query: String) {
            self.kind = kind
            self.range = range
            self.query = query
        }
    }

    /// Whether an edit typed the trigger of `token`: the trigger alone, or an input method committing
    /// text that ends with it. A paste that ends with one does not count.
    public static func typed(_ inserted: String, at location: Int, composing: Bool, token: NSRange) -> Bool {
        let units = (inserted as NSString).length
        guard units > 0, units == 1 || composing,
              ["@", "/", "＠", "／"].contains(inserted.last.map(String.init) ?? "") else { return false }
        return location + units - 1 == token.location
    }

    public static func token(in text: NSString, caret: Int) -> Token? {
        let end = min(caret, text.length)
        var i = end - 1
        while i >= 0 {
            let c = text.character(at: i)
            if let scalar = Unicode.Scalar(c), CharacterSet.whitespacesAndNewlines.contains(scalar) { return nil }
            let kind: Kind? = switch c {
            case 0x40, 0xFF20: .mention   // @ ＠
            case 0x2F, 0xFF0F: .slash     // / ／
            default: nil
            }
            if let kind {
                let range = NSRange(location: i, length: end - i)
                return Token(kind: kind, range: range, query: text.substring(with: NSRange(location: i + 1, length: end - i - 1)))
            }
            i -= 1
        }
        return nil
    }
}

/// Keep the scroll viewport on whole rows, with a fixed inset outside the scrollable area.
public enum CompletionLayout {
    public static let rowHeight: CGFloat = 38
    public static let inset: CGFloat = 5

    public static func height(count: Int, available: CGFloat, maxRows: Int) -> CGFloat {
        let rows = min(CGFloat(min(count, maxRows)), floor((available - 2 * inset) / rowHeight))
        return rows > 0 ? rows * rowHeight + 2 * inset : 0
    }
}
