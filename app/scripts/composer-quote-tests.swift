import Foundation

// Single embedded reply quote normalization, preview, serialization and draft round-trip.
nonisolated(unsafe) var failed = 0
func check(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \(msg)\n", stderr)
        failed += 1
    }
}

// Normalization: trims surrounding blank lines, converts CRLF, rejects empty/whitespace-only, caps at 4000.
check(ComposerQuote.normalize("   \n\n  ") == nil, "whitespace-only quote is nil")
check(ComposerQuote.normalize("\n\r\n  first line \r\n\r\n  second line  \n\n") == "first line \n\n  second line", "trims outer blank lines and preserves inner break")
let huge = String(repeating: "a", count: 4500)
check(ComposerQuote.normalize(huge)?.count == ComposerQuote.maxLength, "caps quote length at 4000")

// Single-line preview collapses line breaks and repeated whitespace.
check(ComposerQuote.preview("line one\n\n  line   two\tthree") == "line one line two three", "preview collapses whitespace to one line")
check(ComposerQuote.preview("   ") == "", "empty preview")

// Markdown blockquote lines.
check(ComposerQuote.quoteLines("hello") == "> hello", "single line quote")
check(ComposerQuote.quoteLines("first\n\nsecond") == "> first\n>\n> second", "empty interior line uses bare >")

// Compose outgoing Markdown / persisted draft.
check(ComposerQuote.compose(quote: nil, body: "reply") == "reply", "nil quote keeps body")
check(ComposerQuote.compose(quote: "quoted text", body: "reply") == "> quoted text\n\nreply", "quote + body")
check(ComposerQuote.compose(quote: "quoted text", body: "") == "> quoted text", "quote-only draft")

// Round-trip draft splitting.
let r1 = ComposerQuote.splitDraft(ComposerQuote.compose(quote: "alpha", body: "beta"))
check(r1.quote == "alpha" && r1.body == "beta", "single-line round-trip")

let r2 = ComposerQuote.splitDraft(ComposerQuote.compose(quote: "line 1\n\nline 2", body: "my reply\nsecond line"))
check(r2.quote == "line 1\n\nline 2" && r2.body == "my reply\nsecond line", "multi-paragraph round-trip")

let r3 = ComposerQuote.splitDraft(ComposerQuote.compose(quote: "only quote", body: ""))
check(r3.quote == "only quote" && r3.body == "", "quote-only round-trip")

// Non-quote prefixes stay untouched in body.
let py = ComposerQuote.splitDraft(">>> 1 + 1\n2")
check(py.quote == nil && py.body == ">>> 1 + 1\n2", "python prompt >>> stays in body")

let gt = ComposerQuote.splitDraft(">no-space\nbody")
check(gt.quote == nil && gt.body == ">no-space\nbody", "> without space stays in body")

let plain = ComposerQuote.splitDraft("plain draft")
check(plain.quote == nil && plain.body == "plain draft", "plain draft untouched")

if failed > 0 { exit(1) }
print("composer quote tests: passed")
