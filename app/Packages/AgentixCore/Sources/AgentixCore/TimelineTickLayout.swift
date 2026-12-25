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
}

/// Shared vertical layout geometry and bounded context scaling for Agent Detail's two-track
/// Context & Spend timeline (Proposal B: bounded `[0K .. max]` context band on top, slim spend
/// bar track below separated by an explicit gutter, and a dedicated non-scrolling left axis rail).
public struct TimelineTrackGeometry: Equatable, Sendable {
    /// Context utilization ratio at or above which the top ceiling cue warms to amber.
    public static let nearLimitThreshold: Double = 0.85
    /// Smallest non-zero visual height fraction inside `[0K .. max]` so low non-zero usage stays
    /// distinguishable from an exact zero floor without artificially floating mid-track.
    public static let minNonZeroFraction: Double = 0.015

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
            self.canvasHeight = 106
            self.contextBottom = 61
            self.trackGutter = 10
            self.spendTop = 71
            self.spendBottom = 88
            self.tickY = 99
        } else {
            self.canvasHeight = 122
            self.contextBottom = 71
            self.trackGutter = 11
            self.spendTop = 82
            self.spendBottom = 104
            self.tickY = 115
        }
    }

    /// Maps a context utilization fraction in `[0, 1]` to a Y coordinate inside `[contextTop, contextBottom]`.
    public func contextY(forFraction fraction: Double) -> Double {
        if fraction.isNaN || fraction <= 0 { return contextBottom }
        if fraction >= 1.0 { return contextTop }
        let clamped = max(Self.minNonZeroFraction, fraction)
        return contextBottom - clamped * contextHeight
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

    /// Returns context points within `[windowStart, windowEnd]` plus an interpolated or idle-held
    /// window-entry point when the session was already active before `windowStart` and no recycle
    /// or pre-window compaction invalidates continuity.
    public static func visibleContextPoints(
        _ points: [TimelineContextPoint],
        windowStart: Double,
        windowEnd: Double,
        recycles: [Double],
        compactions: [Double],
        carryIdleWhenEmpty: Bool = false,
        idleHoldThreshold: Double = 1800,
        dropThreshold: Double = 0.14
    ) -> [TimelineContextPoint] {
        guard windowEnd > windowStart else { return [] }
        let ordered = points.sorted { $0.ts < $1.ts }
        var visible = ordered.filter { $0.ts >= windowStart && $0.ts <= windowEnd }
        guard let leadIn = ordered.last(where: { $0.ts < windowStart }) else {
            return visible
        }

        if let first = visible.first {
            guard first.ts > windowStart else { return visible }
            let recycledBeforeFirst = recycles.contains { $0 > leadIn.ts && $0 <= first.ts }
            let compactedBeforeWindow = compactions.contains { $0 > leadIn.ts && $0 <= windowStart }
            guard !recycledBeforeFirst, !compactedBeforeWindow else { return visible }

            let dt = first.ts - leadIn.ts
            let isDrop = (leadIn.frac - first.frac) > dropThreshold
            if isDrop {
                visible.insert(TimelineContextPoint(ts: windowStart, frac: leadIn.frac), at: 0)
            } else if dt > idleHoldThreshold {
                visible.insert(TimelineContextPoint(ts: windowStart, frac: leadIn.frac, idleAfter: true), at: 0)
            } else if dt > 0 {
                let ratio = (windowStart - leadIn.ts) / dt
                let interpolated = leadIn.frac + (first.frac - leadIn.frac) * ratio
                visible.insert(TimelineContextPoint(ts: windowStart, frac: interpolated), at: 0)
            }
            return visible
        }

        guard carryIdleWhenEmpty else { return [] }
        let invalidated =
            recycles.contains { $0 > leadIn.ts && $0 <= windowEnd }
            || compactions.contains { $0 > leadIn.ts && $0 <= windowEnd }
        guard !invalidated else { return [] }
        return [
            TimelineContextPoint(ts: windowStart, frac: leadIn.frac, idleAfter: true),
            TimelineContextPoint(ts: windowEnd, frac: leadIn.frac),
        ]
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
