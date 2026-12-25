import XCTest
@testable import AgentixCore

final class TimelineTickLayoutTests: XCTestCase {
    func testSuppressesTickCollidingWithNowLabel() {
        // 340pt compact iPhone width; "Now" is 20pt wide at trailing inset 2 => occupies [318, 338].
        // With minGap 8, max allowed tick label right edge is 310.
        // A 26pt tick centered at 300 extends to 313 -> must be suppressed.
        // A 26pt tick centered at 296 extends to 309 -> fits cleanly.
        let candidates = [
            TimelineTickCandidate(ts: 1, x: 80, labelWidth: 26),
            TimelineTickCandidate(ts: 2, x: 200, labelWidth: 26),
            TimelineTickCandidate(ts: 3, x: 296, labelWidth: 26),
            TimelineTickCandidate(ts: 4, x: 300, labelWidth: 26),
            TimelineTickCandidate(ts: 5, x: 332, labelWidth: 26),
        ]
        let kept = TimelineTickLayout.visibleLabelIndices(
            candidates: candidates,
            canvasWidth: 340,
            nowLabelWidth: 20
        )
        XCTAssertEqual(kept, [0, 1, 2])
    }

    func testSuppressesLeftEdgeClippedAndOutOfBoundsTicks() {
        let candidates = [
            TimelineTickCandidate(ts: 0, x: 0, labelWidth: 26),      // left = -13 -> clips
            TimelineTickCandidate(ts: 1, x: 14, labelWidth: 26),     // left = 1 < edgeInset 2 -> clips
            TimelineTickCandidate(ts: 2, x: 15, labelWidth: 26),     // left = 2 -> fits
            TimelineTickCandidate(ts: 3, x: 1200, labelWidth: 26),   // beyond canvas width -> suppressed
        ]
        let kept = TimelineTickLayout.visibleLabelIndices(
            candidates: candidates,
            canvasWidth: 800,
            nowLabelWidth: 22
        )
        XCTAssertEqual(kept, [2])
    }

    func testEnforcesMinimumGapBetweenAdjacentTicks() {
        let candidates = [
            TimelineTickCandidate(ts: 1, x: 50, labelWidth: 26),     // [37, 63] -> kept
            TimelineTickCandidate(ts: 2, x: 80, labelWidth: 26),     // [67, 93] -> gap 4 < 8 -> skipped
            TimelineTickCandidate(ts: 3, x: 85, labelWidth: 26),     // [72, 98] -> gap 9 >= 8 -> kept
        ]
        let kept = TimelineTickLayout.visibleLabelIndices(
            candidates: candidates,
            canvasWidth: 500,
            nowLabelWidth: 20
        )
        XCTAssertEqual(kept, [0, 2])
    }

    func testHandlesEmptyAndNonPositiveCanvas() {
        let candidates = [TimelineTickCandidate(ts: 1, x: 50, labelWidth: 26)]
        XCTAssertEqual(TimelineTickLayout.visibleLabelIndices(candidates: [], canvasWidth: 500, nowLabelWidth: 20), [])
        XCTAssertEqual(TimelineTickLayout.visibleLabelIndices(candidates: candidates, canvasWidth: 0, nowLabelWidth: 20), [])
    }

    func testTrackGeometryMaintainsBoundedContextHierarchyAndGutter() {
        for compact in [false, true] {
            let g = TimelineTrackGeometry(compact: compact)
            // Dedicated crown lane sits above the context ceiling so C/R badges never collide with max.
            XCTAssertGreaterThan(g.contextTop, g.crownHeight)
            // Context corridor gets clear visual dominance (~70/30) over the slim spend track.
            XCTAssertGreaterThan(g.contextHeight, g.spendHeight * 2.0)
            // Explicit breathing gutter separates the 0K floor from spend bars below.
            XCTAssertGreaterThanOrEqual(g.trackGutter, 10)
            XCTAssertEqual(g.spendTop - g.contextBottom, g.trackGutter, accuracy: 0.001)
            // Time axis labels sit cleanly beneath the spend track inside the canvas.
            XCTAssertGreaterThan(g.tickY, g.spendBottom)
            XCTAssertLessThan(g.tickY, g.canvasHeight)
            // Left axis rail leaves room for labels like "512K" / "1.0M" + tick notch.
            XCTAssertGreaterThanOrEqual(g.axisGutterWidth, 34)
        }
    }

    func testContextYMappingHonorsZeroAndMaxBoundaries() {
        let g = TimelineTrackGeometry(compact: false)
        XCTAssertEqual(g.contextY(forFraction: 0), g.contextBottom, accuracy: 0.001)
        XCTAssertEqual(g.contextY(forFraction: -0.2), g.contextBottom, accuracy: 0.001)
        XCTAssertEqual(g.contextY(forFraction: .nan), g.contextBottom, accuracy: 0.001)
        XCTAssertEqual(g.contextY(forFraction: 1.0), g.contextTop, accuracy: 0.001)
        XCTAssertEqual(g.contextY(forFraction: 1.5), g.contextTop, accuracy: 0.001)
        XCTAssertEqual(g.contextY(forFraction: 0.5), g.contextBottom - g.contextHeight * 0.5, accuracy: 0.001)

        // Low non-zero usage stays close to the 0K floor (no artificial 5% float).
        let tinyY = g.contextY(forFraction: 0.005)
        XCTAssertLessThan(tinyY, g.contextBottom)
        XCTAssertGreaterThan(tinyY, g.contextBottom - g.contextHeight * 0.02)
    }

    func testNearContextLimitAndAxisMaxLabel() {
        XCTAssertFalse(TimelineTrackGeometry.isNearContextLimit(used: 0, max: 512_000))
        XCTAssertFalse(TimelineTrackGeometry.isNearContextLimit(used: 200_000, max: 0))
        XCTAssertFalse(TimelineTrackGeometry.isNearContextLimit(used: 430_000, max: 512_000)) // 84.0%
        XCTAssertTrue(TimelineTrackGeometry.isNearContextLimit(used: 435_200, max: 512_000))  // 85.0%
        XCTAssertTrue(TimelineTrackGeometry.isNearContextLimit(used: 462_852, max: 512_000))  // 90.4%

        XCTAssertEqual(TimelineTrackGeometry.maxAxisLabel(maxContext: 0), "Max")
        XCTAssertEqual(TimelineTrackGeometry.maxAxisLabel(maxContext: 512_000), "512K")
        XCTAssertEqual(TimelineTrackGeometry.maxAxisLabel(maxContext: 1_000_000), "1.0M")
    }
}
