import Foundation

/// The words of one text, by UTF-16 offset, from a single CFStringTokenizer (`ComposerTokenizer`).
public final class ComposerWords {
    private let tokenizer = CFStringTokenizerCreate(nil, "" as CFString, CFRange(location: 0, length: 0),
                                                    kCFStringTokenizerUnitWord, nil)
    public private(set) var length = 0
    public var stale = true

    public func set(_ text: String) {
        // An immutable copy: the tokenizer keeps the string it was given.
        let copy = NSString(string: text)
        length = copy.length
        CFStringTokenizerSetString(tokenizer, copy, CFRange(location: 0, length: length))
        stale = false
    }

    /// The word that holds the character at `i`.
    public func word(at i: Int) -> CFRange? {
        guard i >= 0, i < length, CFStringTokenizerGoToTokenAtIndex(tokenizer, i).rawValue != 0 else { return nil }
        let r = CFStringTokenizerGetCurrentTokenRange(tokenizer)
        return r.location <= i && i < r.location + r.length ? r : nil
    }

    /// The next edge of a word after `p`.
    public func forward(_ p: Int) -> Int? {
        if let r = word(at: p) { return r.location + r.length }
        for i in max(0, p + 1)..<max(p + 1, length) {
            if let r = word(at: i) { return r.location > p ? r.location : r.location + r.length }
        }
        return nil
    }

    /// The previous edge of a word before `p`.
    public func backward(_ p: Int) -> Int? {
        if let r = word(at: p - 1) { return r.location < p ? r.location : nil }
        var i = p - 2
        while i >= 0 {
            if let r = word(at: i) { return r.location + r.length }
            i -= 1
        }
        return nil
    }

    public func enclosingForward(_ p: Int) -> CFRange? { word(at: p) }
    public func enclosingBackward(_ p: Int) -> CFRange? { word(at: p - 1) }

    public init() {}
}
