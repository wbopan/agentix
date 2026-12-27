import CoreGraphics
import Testing
@testable import AgentixCore

@Suite("Unified draft annotations")
struct DraftAnnotationTests {
    @Test("Single bare chat quote stays legacy Markdown blockquote")
    func singleBareChatQuote() {
        let ann = AnnotationCodec.makeText(excerpt: "Line one\nLine two", note: "", source: .chat)!
        let composed = AnnotationCodec.compose(annotations: [ann], body: "Fix this")
        #expect(composed == "> Line one\n> Line two\n\nFix this")

        let split = AnnotationCodec.split(composed)
        #expect(split.annotations.count == 1)
        #expect(split.annotations[0].kind == .text)
        #expect(split.annotations[0].excerpt == "Line one\nLine two")
        #expect(split.annotations[0].note.isEmpty)
        #expect(split.body == "Fix this")
    }

    @Test("Multi-modal annotations serialize and round-trip cleanly")
    func multiModalRoundTrip() {
        let textAnn = AnnotationCodec.makeText(
            excerpt: "first line\nsecond line\n</annotations>",
            note: "Rewrite with exact SE\nKeep 2 decimals",
            source: .init(kind: "file", label: "paper.md#L12-L15", location: "/home/ada/paper.md", lines: "12-15")
        )!
        let imgAnn = AnnotationCodec.makeRegion(
            source: .init(kind: "image", label: "fig2.png", location: "/home/ada/fig2.png"),
            rect: .init(CGRect(x: 0.64, y: 0.16, width: 0.31, height: 0.20)),
            attachmentID: "att-1",
            attachmentName: "snip-fig2.jpg",
            note: "Legend overlaps bar"
        )
        let webAnn = AnnotationCodec.makeRegion(
            source: .init(kind: "web", label: "localhost:3000/dashboard", location: "http://localhost:3000/dashboard"),
            rect: .init(x: 0.72, y: 0.08, w: 0.22, h: 0.09),
            attachmentID: "att-2",
            attachmentName: "snip-dashboard.jpg",
            note: "Use capsule radius",
            domHint: "header > button.primary-cta \"Deploy\""
        )

        let payload = AnnotationCodec.compose(annotations: [textAnn, imgAnn, webAnn], body: "Apply all three")
        #expect(payload.hasPrefix("<annotations>\n"))
        #expect(payload.contains("[1] text (paper.md#L12-L15)"))
        #expect(payload.contains("Lines: 12-15"))
        #expect(payload.contains("[2] region (fig2.png)"))
        #expect(payload.contains("BBox: 0.64,0.16,0.31,0.20"))
        #expect(payload.contains("Image: snip-fig2.jpg"))
        #expect(payload.contains("DOM: header > button.primary-cta \"Deploy\""))
        #expect(payload.hasSuffix("\n</annotations>\n\nApply all three"))

        let parsed = AnnotationCodec.split(payload)
        #expect(parsed.body == "Apply all three")
        #expect(parsed.annotations.count == 3)
        #expect(parsed.annotations[0].excerpt == "first line\nsecond line\n</annotations>")
        #expect(parsed.annotations[0].note == "Rewrite with exact SE\nKeep 2 decimals")
        #expect(parsed.annotations[0].source.lines == "12-15")
        #expect(parsed.annotations[1].kind == .region)
        #expect(parsed.annotations[1].attachmentName == "snip-fig2.jpg")
        #expect(parsed.annotations[1].rect?.formatted == "0.64,0.16,0.31,0.20")
        #expect(parsed.annotations[2].source.kind == "web")
        #expect(parsed.annotations[2].domHint == "header > button.primary-cta \"Deploy\"")
    }

    @Test("Pill labels always preserve target excerpt or source alongside note")
    func pillLabels() {
        let chatNote = AnnotationCodec.makeText(excerpt: "Long excerpt", note: "Tighten this", source: .chat)!
        #expect(chatNote.targetPreview == "Long excerpt")
        #expect(chatNote.pillLabel == "“Long excerpt” Tighten this")

        let chatBare = AnnotationCodec.makeText(excerpt: "Bare excerpt", note: "", source: .chat)!
        #expect(chatBare.pillLabel == "Bare excerpt")

        let fileNote = AnnotationCodec.makeText(
            excerpt: "let x = 1",
            note: "Use token",
            source: .init(kind: "file", label: "Theme.swift#L42", location: "/home/ada/Theme.swift", lines: "42")
        )!
        #expect(fileNote.targetPreview == "Theme.swift#L42: let x = 1")
        #expect(fileNote.pillLabel == "Theme.swift#L42 “let x = 1” Use token")

        let regionNoNote = AnnotationCodec.makeRegion(
            source: .init(kind: "image", label: "chart.png", location: "/home/ada/chart.png"),
            rect: .init(x: 0.1, y: 0.2, w: 0.3, h: 0.4),
            attachmentID: "a",
            attachmentName: "snip-chart.jpg"
        )
        #expect(regionNoNote.targetPreview == "chart.png")
        #expect(regionNoNote.pillLabel == "chart.png")
    }

    @Test("Annotations alone enable sending")
    func canSendPolicy() {
        #expect(!AnnotationCodec.canSend(text: "   ", attachmentCount: 0, annotations: []))
        let ann = AnnotationCodec.makeText(excerpt: "Hello", note: "Check", source: .chat)!
        #expect(AnnotationCodec.canSend(text: "", attachmentCount: 0, annotations: [ann]))
    }

    @Test("Closing tag boundary, backslash escape bijection, and strict page parsing")
    func codecEdgeCases() {
        // Trailing characters after </annotations> must not close the block prematurely.
        let malformed = "<annotations>\n[1] text (Chat)\nQuote: hi\n</annotations>extra"
        let splitMalformed = AnnotationCodec.split(malformed)
        #expect(splitMalformed.annotations.isEmpty)
        #expect(splitMalformed.body == malformed)

        // Literal <\/annotations> survives round-trip losslessly.
        let literalEscaped = AnnotationCodec.makeText(excerpt: "a <\\/annotations> b </annotations>", note: "c <\\/annotations>", source: .chat)!
        let composed = AnnotationCodec.compose(annotations: [literalEscaped], body: "ok")
        let parsed = AnnotationCodec.split(composed)
        #expect(parsed.annotations.count == 1)
        #expect(parsed.annotations[0].excerpt == "a <\\/annotations> b </annotations>")
        #expect(parsed.annotations[0].note == "c <\\/annotations>")

        // Uppercase HTTPS still maps to web, non-positive Page is ignored, empty () header is rejected.
        let raw = "<annotations>\n[1] text (Site)\nSource: HTTPS://Example.COM/page\nPage: 0\nQuote: hello\n\n[2] text ()\nQuote: bad\n</annotations>\n\nBody"
        let p2 = AnnotationCodec.split(raw)
        #expect(p2.annotations.count == 1)
        #expect(p2.annotations[0].source.kind == "web")
        #expect(p2.annotations[0].source.page == nil)

        // Interior blank lines inside multiline Quote/Note survive even if trailing spaces were trimmed.
        let multilineTrimmed = "<annotations>\n[1] text (Chat)\nQuote: Paragraph one\n\n  Paragraph two\nNote: First point\n\n  Second point\n</annotations>\n\nBody"
        let p3 = AnnotationCodec.split(multilineTrimmed)
        #expect(p3.annotations.count == 1)
        #expect(p3.annotations[0].excerpt == "Paragraph one\n\nParagraph two")
        #expect(p3.annotations[0].note == "First point\n\nSecond point")
        #expect(p3.body == "Body")
    }
}
