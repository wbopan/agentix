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
