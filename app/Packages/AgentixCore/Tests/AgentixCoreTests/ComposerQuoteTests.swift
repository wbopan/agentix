// Single embedded reply quote normalization, preview, serialization and draft round-trip.
import Foundation
import Testing
@testable import AgentixCore

@Suite("Composer quote")
struct ComposerQuoteTests {
    @Test("Normalization trims surrounding blank lines, converts CRLF, rejects empty, and caps at 4000")
    func normalization() {
        #expect(ComposerQuote.normalize("   \n\n  ") == nil, "whitespace-only quote is nil")
        #expect(
            ComposerQuote.normalize("\n\r\n  first line \r\n\r\n  second line  \n\n") == "first line \n\n  second line",
            "trims outer blank lines and preserves inner break"
        )
        let huge = String(repeating: "a", count: 4500)
        #expect(ComposerQuote.normalize(huge)?.count == ComposerQuote.maxLength, "caps quote length at 4000")
    }

    @Test("Single-line preview collapses line breaks and repeated whitespace")
    func preview() {
        #expect(ComposerQuote.preview("line one\n\n  line   two\tthree") == "line one line two three", "preview collapses whitespace to one line")
        #expect(ComposerQuote.preview("   ") == "", "empty preview")
    }

    @Test("Markdown blockquote lines and outgoing draft composition")
    func quoteLinesAndCompose() {
        #expect(ComposerQuote.quoteLines("hello") == "> hello", "single line quote")
        #expect(ComposerQuote.quoteLines("first\n\nsecond") == "> first\n>\n> second", "empty interior line uses bare >")

        #expect(ComposerQuote.compose(quote: nil, body: "reply") == "reply", "nil quote keeps body")
        #expect(ComposerQuote.compose(quote: "quoted text", body: "reply") == "> quoted text\n\nreply", "quote + body")
        #expect(ComposerQuote.compose(quote: "quoted text", body: "") == "> quoted text", "quote-only draft")
    }

    @Test("A selected code excerpt retains indentation through draft restoration and send")
    func indentedSelection() {
        let code = "    foo()\n    bar()"
        let quote = ComposerQuote.normalize(code, preserveWhitespace: true)
        let draft = ComposerQuote.compose(quote: quote, body: "Reply")
        #expect(draft == ">     foo()\n>     bar()\n\nReply")
        #expect(ComposerQuote.splitDraft(draft).quote == code)
    }

    @Test("Round-trip draft splitting preserves non-quote prefixes")
    func splitDraftRoundTrip() {
        let r1 = ComposerQuote.splitDraft(ComposerQuote.compose(quote: "alpha", body: "beta"))
        #expect(r1.quote == "alpha" && r1.body == "beta", "single-line round-trip")

        let r2 = ComposerQuote.splitDraft(ComposerQuote.compose(quote: "line 1\n\nline 2", body: "my reply\nsecond line"))
        #expect(r2.quote == "line 1\n\nline 2" && r2.body == "my reply\nsecond line", "multi-paragraph round-trip")

        let r3 = ComposerQuote.splitDraft(ComposerQuote.compose(quote: "only quote", body: ""))
        #expect(r3.quote == "only quote" && r3.body == "", "quote-only round-trip")

        let py = ComposerQuote.splitDraft(">>> 1 + 1\n2")
        #expect(py.quote == nil && py.body == ">>> 1 + 1\n2", "python prompt >>> stays in body")

        let gt = ComposerQuote.splitDraft(">no-space\nbody")
        #expect(gt.quote == nil && gt.body == ">no-space\nbody", "> without space stays in body")

        let plain = ComposerQuote.splitDraft("plain draft")
        #expect(plain.quote == nil && plain.body == "plain draft", "plain draft untouched")
    }
}
