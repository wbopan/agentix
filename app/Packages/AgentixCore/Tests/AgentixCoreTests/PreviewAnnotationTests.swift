import CoreGraphics
import Foundation
import Testing
@testable import AgentixCore

@Suite("Preview annotation")
struct PreviewAnnotationTests {
    @Test("Spotlight crop expands around a centered small selection with generous context")
    func spotlightCentered() throws {
        let image = CGSize(width: 1600, height: 1000)
        let selection = CGRect(x: 760, y: 480, width: 80, height: 40)
        let result = try #require(PreviewSpotlight.compute(selection: selection, imageSize: image))

        #expect(result.cropRect.width >= 576, "expands horizontally to include surrounding context")
        #expect(result.cropRect.height >= 360, "expands vertically to include surrounding context")
        #expect(result.cropRect.minX >= 0 && result.cropRect.maxX <= image.width)
        #expect(result.cropRect.minY >= 0 && result.cropRect.maxY <= image.height)
        #expect(abs(result.highlightRect.midX - result.cropRect.width / 2) <= 1.5, "keeps highlight centered when away from edges")
        #expect(abs(result.highlightRect.midY - result.cropRect.height / 2) <= 1.5)
        #expect(result.highlightRect.size == selection.size)
    }

    @Test("Spotlight crop clamps cleanly against image corners while keeping full selection inside")
    func spotlightCornerClamping() throws {
        let image = CGSize(width: 1200, height: 800)
        let topLeft = CGRect(x: 10, y: 12, width: 100, height: 60)
        let r1 = try #require(PreviewSpotlight.compute(selection: topLeft, imageSize: image))
        #expect(r1.cropRect.minX == 0 && r1.cropRect.minY == 0)
        #expect(r1.highlightRect.minX == 10 && r1.highlightRect.minY == 12)
        #expect(r1.cropRect.width >= 432 && r1.cropRect.height >= 288)

        let bottomRight = CGRect(x: 1080, y: 720, width: 110, height: 70)
        let r2 = try #require(PreviewSpotlight.compute(selection: bottomRight, imageSize: image))
        #expect(r2.cropRect.maxX == image.width && r2.cropRect.maxY == image.height)
        #expect(r2.highlightRect.maxX <= r2.cropRect.width)
        #expect(r2.highlightRect.maxY <= r2.cropRect.height)
    }

    @Test("Spotlight crop rejects tiny or out-of-bounds selections")
    func spotlightRejectsTiny() {
        let image = CGSize(width: 800, height: 600)
        #expect(PreviewSpotlight.compute(selection: CGRect(x: 100, y: 100, width: 2, height: 2), imageSize: image) == nil)
        #expect(PreviewSpotlight.compute(selection: CGRect(x: 900, y: 900, width: 50, height: 50), imageSize: image) == nil)
        #expect(PreviewSpotlight.compute(selection: CGRect(x: 10, y: 10, width: 50, height: 50), imageSize: .zero) == nil)
    }

    @Test("Text quote formats source, PDF page, and short-selection anchor context")
    func quoteFormatting() {
        #expect(PreviewQuote.formatText(selected: "   \n ", source: "/tmp/a.pdf", page: 2) == nil)

        let shortQuote = PreviewQuote.formatText(
            selected: "Table 2",
            source: "/home/ada/paper.pdf",
            page: 4,
            before: "As shown in",
            after: "our method reduces latency by 38%."
        )
        #expect(shortQuote == "Table 2\n— /home/ada/paper.pdf (p. 4)\nContext: …As shown in [Table 2] our method reduces latency by 38%.…")

        let longText = String(repeating: "Detailed sentence about architecture. ", count: 5)
        let longQuote = PreviewQuote.formatText(
            selected: longText,
            source: "http://localhost:5173/settings",
            before: "Ignored prefix",
            after: "Ignored suffix"
        )
        #expect(longQuote?.contains("— http://localhost:5173/settings") == true)
        #expect(longQuote?.contains("Context:") == false, "long excerpts omit redundant context line")

        let hugeText = String(repeating: "x", count: 4500)
        let hugeQuote = PreviewQuote.formatText(selected: hugeText, source: "/home/ada/paper.pdf", page: 4)
        #expect(hugeQuote != nil)
        #expect((hugeQuote?.count ?? 0) <= ComposerQuote.maxLength, "stays within ComposerQuote.maxLength")
        #expect(hugeQuote?.hasSuffix("\n— /home/ada/paper.pdf (p. 4)") == true, "preserves source and page even for 4000+ char selections")
    }

    @Test("Region source formatting handles path, URL, and optional page")
    func regionSourceFormatting() {
        #expect(PreviewQuote.formatRegionSource(source: "/home/ada/fig.png") == "/home/ada/fig.png")
        #expect(PreviewQuote.formatRegionSource(source: "/home/ada/paper.pdf", page: 7) == "/home/ada/paper.pdf (p. 7)")
        #expect(PreviewQuote.formatRegionSource(source: nil, page: 3) == "p. 3")
        #expect(PreviewQuote.formatRegionSource(source: "   ", page: nil) == nil)
    }

    @Test("Image aspect-fit coordinate mapping strips letterbox margins")
    func imageCoordinateMapping() throws {
        // 200x100 landscape image fitted inside a 200x200 square container -> occupies y in [50, 150]
        let fitted = PreviewImageMath.aspectFitRect(imageSize: CGSize(width: 200, height: 100), in: CGSize(width: 200, height: 200))
        #expect(fitted == CGRect(x: 0, y: 50, width: 200, height: 100))

        // Drag from y=25..100 (partially in top letterbox) and x=50..150
        let norm = try #require(PreviewImageMath.normalizedRectInImage(
            selectionInImageView: CGRect(x: 50, y: 25, width: 100, height: 75),
            imageViewSize: CGSize(width: 200, height: 200),
            imageSize: CGSize(width: 200, height: 100)
        ))
        #expect(abs(norm.minX - 0.25) < 0.001)
        #expect(abs(norm.minY - 0.0) < 0.001)
        #expect(abs(norm.width - 0.5) < 0.001)
        #expect(abs(norm.height - 0.5) < 0.001)
    }

    @Test("Zoomed and panned viewport coordinate mapping accounts for non-zero scroll offset")
    func zoomedPannedImageMapping() throws {
        // 300x300 square image at 2x zoom, contentOffset=(120, 80), viewport drag=(30, 40, 60, 60):
        // in content: (150, 120, 60, 60) -> in 300x300 imageView: (75, 60, 30, 30) -> normalized: (0.25, 0.20, 0.10, 0.10)
        let norm = try #require(PreviewImageMath.normalizedRectInZoomedViewport(
            selectionInViewport: CGRect(x: 30, y: 40, width: 60, height: 60),
            contentOffset: CGPoint(x: 120, y: 80),
            zoomScale: 2.0,
            imageViewUnscaledSize: CGSize(width: 300, height: 300),
            imageSize: CGSize(width: 300, height: 300)
        ))
        #expect(abs(norm.minX - 0.25) < 0.001)
        #expect(abs(norm.minY - 0.20) < 0.001)
        #expect(abs(norm.width - 0.10) < 0.001)
        #expect(abs(norm.height - 0.10) < 0.001)

        // Selection strictly inside letterbox margin returns nil instead of clamping onto image
        let miss = PreviewImageMath.normalizedRectInZoomedViewport(
            selectionInViewport: CGRect(x: 20, y: 5, width: 40, height: 20),
            contentOffset: .zero,
            zoomScale: 1.0,
            imageViewUnscaledSize: CGSize(width: 200, height: 200),
            imageSize: CGSize(width: 200, height: 100)
        )
        #expect(miss == nil)
    }

    @Test("Safari bar folds inline controls cleanly across narrow and medium iPad and Mac widths")
    func safariBarOverflowGuard() {
        for w: CGFloat in [300, 303, 304, 319, 320, 340, 359, 360, 400, 440, 500] {
            let iosTitleW = SafariBarLayout.addressTitleWidth(availableWidth: w, isMac: false, hasRegionButton: true)
            #expect(iosTitleW >= 60, "iPad width \(w) must keep at least 60pt for address title, got \(iosTitleW)")
            let macTitleW = SafariBarLayout.addressTitleWidth(availableWidth: w, isMac: true, hasRegionButton: true)
            #expect(macTitleW >= 80, "Mac width \(w) must keep at least 80pt for address title, got \(macTitleW)")
        }
    }

    @Test("Preview target routing preserves enclosing iPhone member across multi-level preview stacks")
    func previewTargetRouting() {
        // Split view always targets the visible main chat column beside the preview pane.
        #expect(PreviewTargetRoute.resolve(
            split: true,
            drawerMemberIDsBelowTop: ["peer-1"]
        ) == .main)

        // iPhone multi-level stack: member -> web1 -> web2 (or View Source -> file) still resolves to member.
        #expect(PreviewTargetRoute.resolve(
            split: false,
            drawerMemberIDsBelowTop: ["peer-1"]
        ) == .member("peer-1"))

        // Nested member stack picks the nearest enclosing member.
        #expect(PreviewTargetRoute.resolve(
            split: false,
            drawerMemberIDsBelowTop: ["peer-1", "peer-2"]
        ) == .member("peer-2"))

        // Preview opened over main chat (including after split->compact resize where agentPane held an older member)
        // has no member in the drawer stack beneath it and must route strictly to main.
        #expect(PreviewTargetRoute.resolve(
            split: false,
            drawerMemberIDsBelowTop: []
        ) == .main)
    }

    @Test("PDF files route to native PDF viewer rather than web tab")
    func pdfRouting() {
        let pdf = FileRef(path: "/home/ada/paper.pdf")
        #expect(pdf.isPDF)
        #expect(!pdf.isPage)
        #expect(pdf.symbolName == "doc.richtext")

        let html = FileRef(path: "/home/ada/demo.html")
        #expect(!html.isPDF)
        #expect(html.isPage)

        let pdfSource = FileRef(path: "/home/ada/paper.pdf", forceSource: true)
        #expect(!pdfSource.isPDF)
    }

    @Test("PreviewFilename sanitizes URLs, fragments, percent-encoding, traversal dots, and control chars")
    func previewFilenameSanitization() {
        #expect(PreviewFilename.suggested(from: "/") == "Image")
        #expect(PreviewFilename.suggested(from: "///") == "Image")
        #expect(PreviewFilename.suggested(from: "https://example.com") == "Image")
        #expect(PreviewFilename.suggested(from: "https://example.com/") == "Image")
        #expect(PreviewFilename.suggested(from: "https://example.com/dir/..") == "Image")
        #expect(PreviewFilename.suggested(from: "https://example.com/dir/.") == "Image")
        #expect(PreviewFilename.suggested(from: "data:image/png;base64,abc") == "Image")
        #expect(PreviewFilename.suggested(from: "swarm://draft/1", draftName: "..") == "Image")
        #expect(PreviewFilename.suggested(from: "swarm://draft/1", draftName: "a/b:c\\d\n.png") == "a-b-c-d.png")
        #expect(PreviewFilename.suggested(from: "https://example.com/files/my%20chart%20%E5%9B%BE.png?v=1#frag") == "my chart 图.png")
        #expect(PreviewFilename.suggested(from: "https://example.com/files/sub%2Fpic.png#section") == "sub-pic.png")
        #expect(PreviewFilename.suggested(from: "/v1/fs/raw/plot%201.png?token=abc#top") == "plot 1.png")
        #expect(PreviewFilename.sanitize("   ---   ") == "Image")
    }

    @Test("SelectionOrbLayout Option 1 takes left gutter on wide chat without covering prior lines and falls back on narrow panes")
    func selectionOrbOption1Placement() {
        let wideContainer = CGSize(width: 1200, height: 800)
        // Bubble left edge at x=280 -> available left gutter = 280 - 12 - 10 = 258pt (>= 186pt).
        let midLineSel = CGRect(x: 340, y: 220, width: 220, height: 64)
        let rest = SelectionOrbLayout.place(
            containerSize: wideContainer,
            selectionRect: midLineSel,
            firstLineHeight: 22,
            gutterEdgeX: 280,
            topLimit: 60,
            bottomLimit: 720,
            expanded: false
        )
        #expect(rest.mode == .leftGutter)
        #expect(rest.alignsTrailing)
        #expect(rest.size == CGSize(width: 30, height: 30))
        // Right edge sits 10pt left of the bubble edge (280 - 10 = 270 -> origin.x = 240).
        #expect(rest.origin.x == 240)
        // Vertically centered on first line (220 + 11 - 15 = 216), never overlapping text above.
        #expect(rest.origin.y == 216)

        let expanded = SelectionOrbLayout.place(
            containerSize: wideContainer,
            selectionRect: midLineSel,
            firstLineHeight: 22,
            gutterEdgeX: 280,
            topLimit: 60,
            bottomLimit: 720,
            expanded: true,
            hasNoteText: false
        )
        #expect(expanded.mode == .leftGutter)
        #expect(expanded.size == CGSize(width: 248, height: 32))
        // Trailing edge stays pinned at x = 270 as it blooms leftward into the gutter.
        #expect(expanded.origin.x + expanded.size.width == 270)
        #expect(expanded.origin.x >= SelectionOrbLayout.edgePadding)

        // Typing text keeps identical width and pinned trailing edge (zero horizontal jump).
        let expandedTyping = SelectionOrbLayout.place(
            containerSize: wideContainer,
            selectionRect: midLineSel,
            firstLineHeight: 22,
            gutterEdgeX: 280,
            topLimit: 60,
            bottomLimit: 720,
            expanded: true,
            hasNoteText: true
        )
        #expect(expandedTyping == expanded)

        // When preferLeftGutter is false (FileViewer code/tables, Web, PDF), even wide margins stay top-left.
        let codeMidLine = SelectionOrbLayout.place(
            containerSize: wideContainer,
            selectionRect: midLineSel,
            firstLineHeight: 22,
            gutterEdgeX: 340,
            topLimit: 60,
            bottomLimit: 720,
            expanded: true,
            preferLeftGutter: false
        )
        #expect(codeMidLine.mode == .topLeftEdge)
        #expect(!codeMidLine.alignsTrailing)

        // Narrow split / FileViewer code pane: bubble/selection left edge at x=56 -> falls back to top-left edge.
        let narrowContainer = CGSize(width: 480, height: 700)
        let codeSel = CGRect(x: 56, y: 180, width: 280, height: 40)
        let narrowRest = SelectionOrbLayout.place(
            containerSize: narrowContainer,
            selectionRect: codeSel,
            firstLineHeight: 20,
            gutterEdgeX: 56,
            topLimit: 52,
            bottomLimit: 640,
            expanded: false
        )
        #expect(narrowRest.mode == .topLeftEdge)
        #expect(!narrowRest.alignsTrailing)
        #expect(narrowRest.origin.x == 56)
        #expect(narrowRest.origin.y == 144)

        // Near top bar fallback places below selection instead of clipping top chrome.
        let nearTop = SelectionOrbLayout.place(
            containerSize: narrowContainer,
            selectionRect: CGRect(x: 56, y: 58, width: 200, height: 22),
            firstLineHeight: 22,
            gutterEdgeX: 56,
            topLimit: 52,
            bottomLimit: 640,
            expanded: true
        )
        #expect(nearTop.mode == .topLeftEdge)
        #expect(nearTop.origin.y == 86)

        // Touch mode always uses larger 36/38pt metrics and top-left placement.
        let touch = SelectionOrbLayout.place(
            containerSize: wideContainer,
            selectionRect: midLineSel,
            firstLineHeight: 22,
            gutterEdgeX: 280,
            expanded: true,
            isTouch: true
        )
        #expect(touch.mode == .topLeftEdge)
        #expect(touch.size.height == 38)
    }
}
