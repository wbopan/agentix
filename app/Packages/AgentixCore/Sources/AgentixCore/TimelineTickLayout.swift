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
        guard fraction.isFinite, fraction > 0 else { return contextBottom }
        let clamped = min(1.0, max(Self.minNonZeroFraction, fraction))
        return contextBottom - clamped * contextHeight
    }

    public static func isNearContextLimit(used: Int, max: Int) -> Bool {
        guard max > 0, used > 0 else { return false }
        return Double(used) / Double(max) >= nearLimitThreshold
    }

    public static func maxAxisLabel(maxContext: Int) -> String {
        maxContext > 0 ? AgentixCore.compact(maxContext) : "Max"
    }
}
