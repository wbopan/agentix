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
}
