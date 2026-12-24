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
}
