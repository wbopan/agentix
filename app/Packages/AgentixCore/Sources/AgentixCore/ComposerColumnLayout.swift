import Foundation

/// Shared horizontal stage and composer column geometry matching `app/Swarm/Web/tokens.css`
/// (`--read-w`, `--read-w-mac`, `--stage-pad-x`).
public enum ComposerColumnLayout {
    public static let macMinSide: Double = 32
    public static let macMaxSide: Double = 80
    public static let macSideRatio: Double = 0.08
    public static let macReadWidth: Double = 960

    public static let padMinSide: Double = 16
    public static let padMaxSide: Double = 48
    public static let padSideRatio: Double = 0.12
    public static let padSideOffset: Double = 32
    public static let padReadWidth: Double = 640

    /// Horizontal breathing margin per side for a Mac chat pane (`clamp(32px, 8vw, 80px)`).
    public static func macSidePadding(containerWidth: Double) -> Double {
        let width = max(0, containerWidth)
        return min(macMaxSide, max(macMinSide, width * macSideRatio))
    }

    /// Horizontal breathing margin per side for an iPad chat pane
    /// (`clamp(16px, calc(12vw - 32px), 48px)`).
    public static func padSidePadding(containerWidth: Double) -> Double {
        let width = max(0, containerWidth)
        return min(padMaxSide, max(padMinSide, width * padSideRatio - padSideOffset))
    }

    /// Snap to the 0.5 pt grid shared with `ChatWebHost` dock geometry so leading/trailing edges
    /// stay symmetric and within <= 0.25 pt of the continuous CSS `clamp(...)` edges with zero
    /// additional rounding loss when bridged to WebKit.
    public static func snapHalf(_ value: Double) -> Double {
        (value * 2).rounded() / 2
    }

    /// Centered stage/composer column leading offset and width inside `containerWidth`.
    public static func column(containerWidth: Double, side: Double, readWidth: Double) -> (x: Double, width: Double) {
        let container = max(0, containerWidth)
        let inset = max(0, side)
        let rawWidth = min(readWidth, max(0, container - 2 * inset))
        let rawLeading = (container - rawWidth) / 2
        let x = snapHalf(rawLeading)
        let trailing = snapHalf(container - rawLeading)
        return (x, max(0, trailing - x))
    }
}
