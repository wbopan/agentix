import Foundation

/// Pure field-height rules shared by the macOS and iOS composers so typing and voice dictation
/// share the exact same line cap, vertical inset, and width guards (no height jump on voice toggle).
public enum ComposerFieldHeight {
    /// Top and bottom vertical padding inside the text box so a single line centers cleanly in `minHeight`.
    public static func verticalInset(minHeight: Double, lineHeight: Double) -> Double {
        max(6, (minHeight - lineHeight) / 2)
    }

    /// Maximum text-field height before internal scrolling begins. Identical in idle and voice modes.
    public static func maxHeight(minHeight: Double, lineHeight: Double, maxLines: Int) -> Double {
        let inset = verticalInset(minHeight: minHeight, lineHeight: lineHeight)
        return max(minHeight, lineHeight * Double(max(1, maxLines)) + 2 * inset)
    }

    /// Clamps a measured text-box content height (including top and bottom insets) to `[minHeight, maxHeight]`.
    /// Uses `ceil` consistently so `UITextView.contentSize` and `sizeThatFits` never jitter by a sub-pixel.
    public static func clamped(
        measuredContentHeight: Double,
        isEmpty: Bool,
        minHeight: Double,
        lineHeight: Double,
        maxLines: Int
    ) -> Double {
        guard !isEmpty, measuredContentHeight.isFinite else { return minHeight }
        let cap = maxHeight(minHeight: minHeight, lineHeight: lineHeight, maxLines: maxLines)
        return max(minHeight, min(ceil(measuredContentHeight), cap))
    }

    /// Resolves a usable text-container width for layout measurement, refusing degenerate zero or
    /// sub-inset widths that would wrap text one character per line and spike the field height.
    public static func usableTextContainerWidth(
        viewWidth: Double,
        knownFieldWidth: Double,
        horizontalInset: Double
    ) -> Double? {
        let minBoxWidth = 2 * horizontalInset + 1
        if viewWidth.isFinite, viewWidth > minBoxWidth {
            return viewWidth - 2 * horizontalInset
        }
        if knownFieldWidth.isFinite, knownFieldWidth > minBoxWidth {
            return knownFieldWidth - 2 * horizontalInset
        }
        return nil
    }
}
