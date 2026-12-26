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
        for compact in [false, true] {
            let g = TimelineTrackGeometry(compact: compact)
            XCTAssertEqual(g.contextY(forFraction: 0), g.contextBottom, accuracy: 0.001)
            XCTAssertEqual(g.contextY(forFraction: -0.2), g.contextBottom, accuracy: 0.001)
            XCTAssertEqual(g.contextY(forFraction: -.infinity), g.contextBottom, accuracy: 0.001)
            XCTAssertEqual(g.contextY(forFraction: .nan), g.contextBottom, accuracy: 0.001)
            XCTAssertEqual(g.contextY(forFraction: 1.0), g.contextTop, accuracy: 0.001)
            XCTAssertEqual(g.contextY(forFraction: 1.5), g.contextTop, accuracy: 0.001)
            XCTAssertEqual(g.contextY(forFraction: .infinity), g.contextTop, accuracy: 0.001)
            XCTAssertEqual(g.contextY(forFraction: 0.5), g.contextBottom - g.contextHeight * 0.5, accuracy: 0.001)

            // Low non-zero usage stays close to the 0K floor (no artificial 5% float).
            let tinyY = g.contextY(forFraction: 0.005)
            XCTAssertLessThan(tinyY, g.contextBottom)
            XCTAssertGreaterThan(tinyY, g.contextBottom - g.contextHeight * 0.02)
            XCTAssertLessThan(g.lifecycleCutTop, g.contextTop)
        }
    }

    func testNearContextLimitAndAxisMaxLabelAndCeiling() {
        XCTAssertFalse(TimelineTrackGeometry.isNearContextLimit(used: 0, max: 512_000))
        XCTAssertFalse(TimelineTrackGeometry.isNearContextLimit(used: 200_000, max: 0))
        XCTAssertFalse(TimelineTrackGeometry.isNearContextLimit(used: 12_000, max: 12_000, hasDeclaredLimit: false))
        XCTAssertFalse(TimelineTrackGeometry.isNearContextLimit(used: 430_000, max: 512_000)) // 84.0%
        XCTAssertTrue(TimelineTrackGeometry.isNearContextLimit(used: 435_200, max: 512_000))  // 85.0%
        XCTAssertTrue(TimelineTrackGeometry.isNearContextLimit(used: 462_852, max: 512_000))  // 90.4%

        XCTAssertEqual(TimelineTrackGeometry.maxAxisLabel(maxContext: 0), "Max")
        XCTAssertEqual(TimelineTrackGeometry.maxAxisLabel(maxContext: 512_000), "512K")
        XCTAssertEqual(TimelineTrackGeometry.maxAxisLabel(maxContext: 1_000_000), "1.0M")

        // When declaredMax is set and historical peak exceeds it (e.g., model switch 512K -> 200K),
        // normalization ceiling stays locked to declaredMax so axis and curve scale never diverge.
        XCTAssertEqual(TimelineTrackGeometry.contextCeiling(declaredMax: 200_000, peakTokens: 400_000), 200_000)
        XCTAssertEqual(TimelineTrackGeometry.contextCeiling(declaredMax: 0, peakTokens: 120_000), 120_000)
        XCTAssertEqual(TimelineTrackGeometry.contextCeiling(declaredMax: 0, peakTokens: 0), 1)

        // Header progress ring fraction and rounded percent clamp cleanly at bounds.
        XCTAssertEqual(TimelineTrackGeometry.contextUtilizationFraction(used: 0, max: 512_000), 0, accuracy: 0.0001)
        XCTAssertEqual(TimelineTrackGeometry.contextUtilizationFraction(used: -10, max: 512_000), 0, accuracy: 0.0001)
        XCTAssertEqual(TimelineTrackGeometry.contextUtilizationFraction(used: 100_000, max: 0), 0, accuracy: 0.0001)
        XCTAssertEqual(TimelineTrackGeometry.contextUtilizationFraction(used: 462_852, max: 512_000), 462_852.0 / 512_000.0, accuracy: 0.0001)
        XCTAssertEqual(TimelineTrackGeometry.contextUtilizationFraction(used: 700_000, max: 512_000), 1.0, accuracy: 0.0001)

        XCTAssertNil(TimelineTrackGeometry.contextPercent(used: 100_000, max: 0))
        XCTAssertEqual(TimelineTrackGeometry.contextPercent(used: 0, max: 512_000), 0)
        XCTAssertEqual(TimelineTrackGeometry.contextPercent(used: -50, max: 512_000), 0)
        XCTAssertEqual(TimelineTrackGeometry.contextPercent(used: 462_852, max: 512_000), 90)
        XCTAssertEqual(TimelineTrackGeometry.contextPercent(used: 700_000, max: 512_000), 100)
    }

    func testVisibleContextPointsInterpolatesActiveEntryAndRespectsCuts() {
        // Active linear climb across windowStart (1000): (100, 0.20) -> (1300, 0.80), dt = 1200 <= 1800.
        // At t = 1000, ratio = 900/1200 = 0.75 => frac = 0.20 + 0.60 * 0.75 = 0.65.
        let activePts = [
            TimelineContextPoint(ts: 100, frac: 0.20),
            TimelineContextPoint(ts: 1300, frac: 0.80),
        ]
        let activeOut = TimelineTrackGeometry.visibleContextPoints(
            activePts,
            windowStart: 1000,
            windowEnd: 4600,
            recycles: [],
            compactions: []
        )
        XCTAssertEqual(activeOut.count, 2)
        XCTAssertEqual(activeOut[0].ts, 1000, accuracy: 0.001)
        XCTAssertEqual(activeOut[0].frac, 0.65, accuracy: 0.001)
        XCTAssertFalse(activeOut[0].idleAfter)

        // Idle hold across windowStart: gap 3600s > 1800s => entry keeps leadIn.frac and marks idleAfter.
        let idlePts = [
            TimelineContextPoint(ts: 1000, frac: 0.42),
            TimelineContextPoint(ts: 4600, frac: 0.50),
        ]
        let idleOut = TimelineTrackGeometry.visibleContextPoints(
            idlePts,
            windowStart: 4300,
            windowEnd: 7900,
            recycles: [],
            compactions: []
        )
        XCTAssertEqual(idleOut.count, 2)
        XCTAssertEqual(idleOut[0], TimelineContextPoint(ts: 4300, frac: 0.42, idleAfter: true))

        // Recycle before first visible point blocks leadIn (no ghost point at windowStart).
        let recycledOut = TimelineTrackGeometry.visibleContextPoints(
            idlePts,
            windowStart: 4300,
            windowEnd: 7900,
            recycles: [4450],
            compactions: []
        )
        XCTAssertEqual(recycledOut, [TimelineContextPoint(ts: 4600, frac: 0.50)])

        // Pre-window compaction blocks stale pre-compaction leadIn.
        let compactedOut = TimelineTrackGeometry.visibleContextPoints(
            activePts,
            windowStart: 1000,
            windowEnd: 4600,
            recycles: [],
            compactions: [800]
        )
        XCTAssertEqual(compactedOut, [TimelineContextPoint(ts: 1300, frac: 0.80)])

        // Quiet window with active held context carries a flat dashed hold across the window.
        let carriedOut = TimelineTrackGeometry.visibleContextPoints(
            [TimelineContextPoint(ts: 500, frac: 0.78)],
            windowStart: 4000,
            windowEnd: 7600,
            recycles: [],
            compactions: [],
            carryIdleWhenEmpty: true
        )
        XCTAssertEqual(carriedOut, [
            TimelineContextPoint(ts: 4000, frac: 0.78, idleAfter: true),
            TimelineContextPoint(ts: 7600, frac: 0.78),
        ])

        // Quiet window invalidated by a recycle returns empty rather than stale context.
        let invalidatedOut = TimelineTrackGeometry.visibleContextPoints(
            [TimelineContextPoint(ts: 500, frac: 0.78)],
            windowStart: 4000,
            windowEnd: 7600,
            recycles: [4200],
            compactions: [],
            carryIdleWhenEmpty: true
        )
        XCTAssertTrue(invalidatedOut.isEmpty)

        // Quiet tail (e.g. idle >24h within a 72h buffer) extends dashed hold to windowEnd when carryIdleTail is enabled.
        let tailCarried = TimelineTrackGeometry.visibleContextPoints(
            [
                TimelineContextPoint(ts: 1000, frac: 0.30),
                TimelineContextPoint(ts: 2000, frac: 0.69),
            ],
            windowStart: 0,
            windowEnd: 95_000,
            recycles: [],
            compactions: [],
            carryIdleTail: true
        )
        XCTAssertEqual(tailCarried, [
            TimelineContextPoint(ts: 1000, frac: 0.30),
            TimelineContextPoint(ts: 2000, frac: 0.69, idleAfter: true),
            TimelineContextPoint(ts: 95_000, frac: 0.69),
        ])

        // Recycle after last point blocks idle tail extension.
        let tailBlocked = TimelineTrackGeometry.visibleContextPoints(
            [TimelineContextPoint(ts: 2000, frac: 0.69)],
            windowStart: 0,
            windowEnd: 95_000,
            recycles: [40_000],
            compactions: [],
            carryIdleTail: true
        )
        XCTAssertEqual(tailBlocked, [TimelineContextPoint(ts: 2000, frac: 0.69)])

        // Compaction after last point also blocks stale idle tail extension.
        let tailCompacted = TimelineTrackGeometry.visibleContextPoints(
            [TimelineContextPoint(ts: 2000, frac: 0.69)],
            windowStart: 0,
            windowEnd: 95_000,
            recycles: [],
            compactions: [40_000],
            carryIdleTail: true
        )
        XCTAssertEqual(tailCompacted, [TimelineContextPoint(ts: 2000, frac: 0.69)])
    }

    func testCanvasSpanAndSpendScalingAndAxisLabel() {
        // Reserving the full trailing bucket keeps an in-progress bucket just past a boundary inside the canvas.
        // 72h / 1h at +5s past the hour: dataSpan = 71h + 5s, bucketSpan = 72h -> canvasSpan = 72h.
        let span72 = TimelineTrackGeometry.canvasSpanSeconds(
            visibleSeconds: 72 * 3600,
            dataSpanSeconds: 71 * 3600 + 5,
            bucketCount: 72,
            bucketSeconds: 3600
        )
        XCTAssertEqual(span72, 72 * 3600, accuracy: 0.001)

        // 24h / 15m at +30s past the quarter-hour: 288 * 900s = 259,200s > 287 * 900 + 30.
        let span24 = TimelineTrackGeometry.canvasSpanSeconds(
            visibleSeconds: 24 * 3600,
            dataSpanSeconds: 287 * 900 + 30,
            bucketCount: 288,
            bucketSeconds: 900
        )
        XCTAssertEqual(span24, 288 * 900, accuracy: 0.001)

        // Visible window peak governs Y-scale so a 40h-old off-screen spike never dwarfs recent bars.
        XCTAssertEqual(TimelineTrackGeometry.spendScaleCeiling(windowPeak: 0.22, allPeak: 6.61), 0.22, accuracy: 0.0001)
        // Tiny non-zero window spend clamps to a 1-cent floor instead of dividing by noise.
        XCTAssertEqual(TimelineTrackGeometry.spendScaleCeiling(windowPeak: 0.004, allPeak: 0.004), 0.01, accuracy: 0.0001)
        // Empty visible window falls back to full-buffer peak so scrolled-back history stays legible.
        XCTAssertEqual(TimelineTrackGeometry.spendScaleCeiling(windowPeak: 0, allPeak: 3.66), 3.66, accuracy: 0.0001)
        XCTAssertEqual(TimelineTrackGeometry.spendScaleCeiling(windowPeak: 0, allPeak: 0), 0.05, accuracy: 0.0001)
        XCTAssertEqual(TimelineTrackGeometry.spendScaleCeiling(windowPeak: .nan, allPeak: .infinity), 0.05, accuracy: 0.0001)

        // Compact left-axis dollar labels: no "$0.00", clean rounding boundaries, K compression >= $1K.
        XCTAssertNil(TimelineTrackGeometry.spendAxisLabel(maxSpend: 0))
        XCTAssertNil(TimelineTrackGeometry.spendAxisLabel(maxSpend: 0.0004))
        XCTAssertNil(TimelineTrackGeometry.spendAxisLabel(maxSpend: 0.0005))
        XCTAssertNil(TimelineTrackGeometry.spendAxisLabel(maxSpend: .nan))
        XCTAssertNil(TimelineTrackGeometry.spendAxisLabel(maxSpend: .infinity))
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 0.004), "$0.01")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 0.22), "$0.22")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 0.994), "$0.99")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 0.995), "$1.0")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 6.61), "$6.6")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 9.94), "$9.9")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 9.95), "$10")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 12.4), "$12")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 128.7), "$129")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 999.4), "$999")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 999.5), "$1.0K")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 1500), "$1.5K")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 9950), "$10K")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 12_400), "$12K")
        XCTAssertEqual(TimelineTrackGeometry.spendAxisLabel(maxSpend: 12_600), "$13K")
    }
}
