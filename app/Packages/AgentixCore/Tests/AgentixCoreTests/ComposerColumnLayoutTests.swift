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

    func testMacColumnIsMonotonicAndPreservesWideStage() {
        var prevWidth = -1.0
        for w in stride(from: 360.0, through: 1440.0, by: 20.0) {
            let side = ComposerColumnLayout.macSidePadding(containerWidth: w)
            let col = ComposerColumnLayout.column(containerWidth: w, side: side, readWidth: ComposerColumnLayout.macReadWidth)
            XCTAssertGreaterThanOrEqual(col.width, prevWidth - 0.001, "Mac stage width shrank at \(w)")
            XCTAssertEqual(col.x * 2 + col.width, w, accuracy: 0.001)
            if w >= 1120 {
                XCTAssertEqual(col.width, 960, accuracy: 0.001)
                XCTAssertEqual(col.x, (w - 960) / 2, accuracy: 0.001)
            }
            prevWidth = col.width
        }
    }

    func testPadColumnIsMonotonicAndPreservesCentered640() {
        var prevWidth = -1.0
        for w in stride(from: 320.0, through: 1366.0, by: 20.0) {
            let side = ComposerColumnLayout.padSidePadding(containerWidth: w)
            let col = ComposerColumnLayout.column(containerWidth: w, side: side, readWidth: ComposerColumnLayout.padReadWidth)
            XCTAssertGreaterThanOrEqual(col.width, prevWidth - 0.001, "iPad stage width shrank at \(w)")
            XCTAssertEqual(col.x * 2 + col.width, w, accuracy: 0.001)
            if w >= 736 {
                XCTAssertEqual(col.width, 640, accuracy: 0.001)
                XCTAssertEqual(col.x, (w - 640) / 2, accuracy: 0.001)
            }
            prevWidth = col.width
        }
    }
}
