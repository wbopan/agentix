import Foundation

public struct TimelineTickCandidate: Equatable, Sendable {
    public let ts: Double
    public let x: Double
    public let labelWidth: Double

    public init(ts: Double, x: Double, labelWidth: Double) {
        self.ts = ts
        self.x = x
        self.labelWidth = labelWidth
    }
}

public enum TimelineTickLayout {
    /// Returns the indices of tick candidates whose centered labels fit cleanly inside the canvas
    /// without clipping on the left edge, overlapping previous ticks, or colliding with the trailing "Now" label.
    public static func visibleLabelIndices(
        candidates: [TimelineTickCandidate],
        canvasWidth: Double,
        nowLabelWidth: Double,
        nowTrailingInset: Double = 2,
        edgeInset: Double = 2,
        minGap: Double = 8
    ) -> Set<Int> {
        guard canvasWidth.isFinite, canvasWidth > 0, nowLabelWidth.isFinite, nowLabelWidth >= 0 else {
            return []
        }
        let maxLabelRight = canvasWidth - nowTrailingInset - nowLabelWidth - minGap
        var kept: Set<Int> = []
        var lastRight = -Double.infinity
        for (index, c) in candidates.enumerated() {
            guard c.x.isFinite, c.labelWidth.isFinite, c.labelWidth >= 0 else { continue }
            let left = c.x - c.labelWidth / 2
            let right = c.x + c.labelWidth / 2
            if left < edgeInset { continue }
            if right > maxLabelRight { continue }
            if left < lastRight + minGap { continue }
            kept.insert(index)
            lastRight = right
        }
        return kept
    }

    /// Returns the indices of lifecycle marker crown badges (`R` / `C`) whose clamped pill rects
    /// do not collide horizontally with an earlier kept badge. Callers should still draw all vertical
    /// cut lines at their exact timestamps, and only gate the crown badge pill on this set so
    /// closely spaced genuine events on zoomed-out windows never overprint into smudged text.
    public static func visibleBadgeIndices(
        xs: [Double],
        canvasWidth: Double,
        badgeWidth: Double = 12,
        edgeInset: Double = 1,
        minGap: Double = 2,
        reservedRects: [(left: Double, right: Double)] = []
    ) -> Set<Int> {
        guard canvasWidth.isFinite, canvasWidth > 0, badgeWidth.isFinite, badgeWidth > 0 else {
            return []
        }
        let maxLeft = max(edgeInset, canvasWidth - edgeInset - badgeWidth)
        var kept: Set<Int> = []
        var occupied = reservedRects
        for (index, x) in xs.enumerated() {
            guard x.isFinite, x >= 0, x <= canvasWidth else { continue }
            let left = max(edgeInset, min(maxLeft, x - badgeWidth / 2))
            let right = left + badgeWidth
            let collides = occupied.contains { left < $0.right + minGap && right + minGap > $0.left }
            if collides { continue }
            kept.insert(index)
            occupied.append((left: left, right: right))
        }
        return kept
    }
}

/// Shared vertical layout geometry and bounded context scaling for Agent Detail's two-track
/// Context & Activity timeline (bounded `[0K .. max]` context band on top, slim unlabeled
/// activity bar track below separated by an explicit gutter, and a dedicated non-scrolling left axis rail).
public struct TimelineTrackGeometry: Equatable, Sendable {
    /// Context utilization ratio at or above which the top ceiling cue warms to amber.
    public static let nearLimitThreshold: Double = 0.85
    /// Smallest non-zero visual height fraction inside `[0K .. max]` so low non-zero usage stays
    /// distinguishable from an exact zero floor without artificially floating mid-track.
    public static let minNonZeroFraction: Double = 0.015
    /// Minimum USD spend value considered visible for spend bars, peak readouts, and axis labels.
    public static let minVisibleSpend: Double = 0.0005

    public let compact: Bool
    public let canvasHeight: Double
    public let axisGutterWidth: Double
    public let crownHeight: Double
    public let contextTop: Double
    public let contextBottom: Double
    public let trackGutter: Double
    public let spendTop: Double
    public let spendBottom: Double
    public let tickY: Double

    public var contextHeight: Double { contextBottom - contextTop }
    public var spendHeight: Double { spendBottom - spendTop }
    public var crownBadgeY: Double { 1 }
    public var crownBadgeHeight: Double { max(8, crownHeight - 3) }
    public var lifecycleCutTop: Double { crownBadgeY + crownBadgeHeight + 1 }

    public init(compact: Bool) {
        self.compact = compact
        self.crownHeight = 14
        self.contextTop = 16
        self.axisGutterWidth = compact ? 36 : 40
        if compact {
            self.canvasHeight = 110
            self.contextBottom = 60
            self.trackGutter = 12
            self.spendTop = 72
            self.spendBottom = 92
            self.tickY = 103
        } else {
            self.canvasHeight = 124
            self.contextBottom = 70
            self.trackGutter = 13
            self.spendTop = 83
            self.spendBottom = 106
            self.tickY = 117
        }
    }

    /// Maps a context utilization fraction in `[0, 1]` to a Y coordinate inside `[contextTop, contextBottom]`.
    public func contextY(forFraction fraction: Double) -> Double {
        if fraction.isNaN || fraction <= 0 { return contextBottom }
        if fraction >= 1.0 { return contextTop }
        let clamped = max(Self.minNonZeroFraction, fraction)
        return contextBottom - clamped * contextHeight
    }

    /// Clamped context utilization ratio in `[0, 1]` for the header progress ring and breakdown views.
    public static func contextUtilizationFraction(used: Int, max: Int) -> Double {
        guard max > 0, used > 0 else { return 0 }
        return Swift.min(1.0, Double(used) / Double(max))
    }

    /// Rounded whole-percent context utilization (`0...100`), or `nil` when no context limit is known.
    public static func contextPercent(used: Int, max: Int) -> Int? {
        guard max > 0 else { return nil }
        let clamped = Swift.max(0, Swift.min(max, used))
        return Int((Double(clamped) / Double(max) * 100).rounded())
    }

    public static func isNearContextLimit(used: Int, max: Int, hasDeclaredLimit: Bool = true) -> Bool {
        guard hasDeclaredLimit, max > 0, used > 0 else { return false }
        return Double(used) / Double(max) >= nearLimitThreshold
    }

    public static func maxAxisLabel(maxContext: Int) -> String {
        maxContext > 0 ? AgentixCore.compact(maxContext) : "Max"
    }

    /// Resolves the normalization ceiling so plotted fractions match the axis `maxContext` label.
    public static func contextCeiling(declaredMax: Int, peakTokens: Int) -> Int {
        declaredMax > 0 ? declaredMax : max(peakTokens, 1)
    }

    /// Total timeline span in seconds, reserving the full trailing bucket so an in-progress current
    /// spend bucket just past a clock boundary is never dropped or clipped to a hairline sliver.
    public static func canvasSpanSeconds(
        visibleSeconds: Double,
        dataSpanSeconds: Double,
        bucketCount: Int,
        bucketSeconds: Double
    ) -> Double {
        let bucketSpan = bucketCount > 0 && bucketSeconds > 0 ? Double(bucketCount) * bucketSeconds : 0
        return max(visibleSeconds, dataSpanSeconds, bucketSpan)
    }

    /// Computes the spend bar Y-scale ceiling from the active visible window so an older off-screen
    /// spike in the 72h buffer cannot crush recent bars into flat dots. Falls back to the full buffer
    /// peak when the active window is empty so scrolled-back history still scales proportionally.
    public static func spendScaleCeiling(windowPeak: Double, allPeak: Double) -> Double {
        if windowPeak.isFinite, windowPeak > minVisibleSpend { return max(0.01, windowPeak) }
        if allPeak.isFinite, allPeak > minVisibleSpend { return max(0.01, allPeak) }
        return 0.05
    }

    /// Returns context points within `[windowStart, windowEnd]` plus an interpolated or idle-held
    /// window-entry point when the session was already active before `windowStart`, and optionally
    /// extends a dashed idle tail to `windowEnd` when held context has been quiet without a cut.
    public static func visibleContextPoints(
        _ points: [TimelineContextPoint],
        windowStart: Double,
        windowEnd: Double,
        recycles: [Double],
        compactions: [Double],
        carryIdleWhenEmpty: Bool = false,
        carryIdleTail: Bool = false,
        idleHoldThreshold: Double = 1800,
        dropThreshold: Double = 0.14
    ) -> [TimelineContextPoint] {
        guard windowEnd > windowStart else { return [] }
        let ordered = points.sorted { $0.ts < $1.ts }
        var visible = ordered.filter { $0.ts >= windowStart && $0.ts <= windowEnd }

        if let leadIn = ordered.last(where: { $0.ts < windowStart }) {
            if let first = visible.first {
                if first.ts > windowStart {
                    let recycledBeforeFirst = recycles.contains { $0 > leadIn.ts && $0 <= first.ts }
                    let compactedBeforeWindow = compactions.contains { $0 > leadIn.ts && $0 <= windowStart }
                    if !recycledBeforeFirst, !compactedBeforeWindow {
                        let dt = first.ts - leadIn.ts
                        let isDrop = (leadIn.frac - first.frac) > dropThreshold
                        if dt > idleHoldThreshold {
                            visible.insert(TimelineContextPoint(ts: windowStart, frac: leadIn.frac, idleAfter: true), at: 0)
                        } else if isDrop {
                            visible.insert(TimelineContextPoint(ts: windowStart, frac: leadIn.frac), at: 0)
                        } else if dt > 0 {
                            let ratio = (windowStart - leadIn.ts) / dt
                            let interpolated = leadIn.frac + (first.frac - leadIn.frac) * ratio
                            visible.insert(TimelineContextPoint(ts: windowStart, frac: interpolated), at: 0)
                        }
                    }
                }
            } else if carryIdleWhenEmpty {
                let invalidated =
                    recycles.contains { $0 > leadIn.ts && $0 <= windowEnd }
                    || compactions.contains { $0 > leadIn.ts && $0 <= windowEnd }
                if !invalidated {
                    return [
                        TimelineContextPoint(ts: windowStart, frac: leadIn.frac, idleAfter: true),
                        TimelineContextPoint(ts: windowEnd, frac: leadIn.frac),
                    ]
                }
            }
        }

        if carryIdleTail, let last = visible.last, windowEnd - last.ts > idleHoldThreshold {
            let invalidated =
                recycles.contains { $0 > last.ts && $0 <= windowEnd }
                || compactions.contains { $0 > last.ts && $0 <= windowEnd }
            if !invalidated {
                visible[visible.count - 1] = TimelineContextPoint(ts: last.ts, frac: last.frac, idleAfter: true)
                visible.append(TimelineContextPoint(ts: windowEnd, frac: last.frac))
            }
        }

        return visible
    }
}

public struct TimelineContextPoint: Equatable, Sendable {
    public let ts: Double
    public let frac: Double
    /// Marks that the segment following this point holds flat as an idle stretch regardless of clipped duration.
    public let idleAfter: Bool

    public init(ts: Double, frac: Double, idleAfter: Bool = false) {
        self.ts = ts
        self.frac = frac
        self.idleAfter = idleAfter
    }
}
