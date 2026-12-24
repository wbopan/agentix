import XCTest
@testable import AgentixCore

final class ComposerColumnLayoutTests: XCTestCase {
    func testMacSidePaddingMatchesCssClamp() {
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 0), 32, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 360), 32, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 400), 32, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 680), 54.4, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 760), 60.8, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 920), 73.6, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 1000), 80, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.macSidePadding(containerWidth: 1200), 80, accuracy: 0.001)
    }

    func testPadSidePaddingMatchesCssClamp() {
        XCTAssertEqual(ComposerColumnLayout.padSidePadding(containerWidth: 320), 16, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.padSidePadding(containerWidth: 400), 16, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.padSidePadding(containerWidth: 500), 28, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.padSidePadding(containerWidth: 560), 35.2, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.padSidePadding(containerWidth: 640), 44.8, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.padSidePadding(containerWidth: 680), 48, accuracy: 0.001)
        XCTAssertEqual(ComposerColumnLayout.padSidePadding(containerWidth: 820), 48, accuracy: 0.001)
    }

    func testMacColumnIsMonotonicSymmetricAndWithinQuarterPointOfCss() {
        var prevWidth = -1.0
        for wi in 360...1440 {
            let w = Double(wi)
            let side = ComposerColumnLayout.macSidePadding(containerWidth: w)
            let col = ComposerColumnLayout.column(containerWidth: w, side: side, readWidth: ComposerColumnLayout.macReadWidth)
            let cssWidth = min(ComposerColumnLayout.macReadWidth, max(0, w - 2 * side))
            let cssLeft = (w - cssWidth) / 2
            let cssRight = w - cssLeft

            XCTAssertGreaterThanOrEqual(col.width, prevWidth - 0.001, "Mac stage width shrank at \(w)")
            // Exact 0.5pt grid alignment so ChatWebHost dock rounding adds zero extra drift
            XCTAssertEqual(col.x, ComposerColumnLayout.snapHalf(col.x), accuracy: 0.0001)
            XCTAssertEqual(col.width, ComposerColumnLayout.snapHalf(col.width), accuracy: 0.0001)
            // Symmetric and within <= 0.25pt of continuous CSS edges
            XCTAssertEqual(col.x * 2 + col.width, w, accuracy: 0.001)
            XCTAssertLessThanOrEqual(abs(col.x - cssLeft), 0.25 + 0.0001)
            XCTAssertLessThanOrEqual(abs((col.x + col.width) - cssRight), 0.25 + 0.0001)
            if wi >= 1120 {
                XCTAssertEqual(col.width, 960, accuracy: 0.001)
                XCTAssertEqual(col.x, (w - 960) / 2, accuracy: 0.001)
            }
            prevWidth = col.width
        }
    }

    func testPadColumnIsMonotonicSymmetricAndWithinQuarterPointOfCss() {
        var prevWidth = -1.0
        for wi in 320...1366 {
            let w = Double(wi)
            let side = ComposerColumnLayout.padSidePadding(containerWidth: w)
            let col = ComposerColumnLayout.column(containerWidth: w, side: side, readWidth: ComposerColumnLayout.padReadWidth)
            let cssWidth = min(ComposerColumnLayout.padReadWidth, max(0, w - 2 * side))
            let cssLeft = (w - cssWidth) / 2
            let cssRight = w - cssLeft

            XCTAssertGreaterThanOrEqual(col.width, prevWidth - 0.001, "iPad stage width shrank at \(w)")
            XCTAssertEqual(col.x, ComposerColumnLayout.snapHalf(col.x), accuracy: 0.0001)
            XCTAssertEqual(col.width, ComposerColumnLayout.snapHalf(col.width), accuracy: 0.0001)
            XCTAssertEqual(col.x * 2 + col.width, w, accuracy: 0.001)
            XCTAssertLessThanOrEqual(abs(col.x - cssLeft), 0.25 + 0.0001)
            XCTAssertLessThanOrEqual(abs((col.x + col.width) - cssRight), 0.25 + 0.0001)
            if wi >= 736 {
                XCTAssertEqual(col.width, 640, accuracy: 0.001)
                XCTAssertEqual(col.x, (w - 640) / 2, accuracy: 0.001)
            }
            prevWidth = col.width
        }
    }
}
