import CoreGraphics

/// Pure threshold and hysteresis state machines for touch drawer detents and split-pane edge stops.
/// Mirrors `SwipeNavigationPolicy` on macOS so iOS and iPadOS fire at most one crisp haptic per
/// physical threshold crossing without chattering near the boundary.
public enum DrawerDetentPolicy {
    public static let drawerThreshold: CGFloat = 0.22
    public static let phonePopThreshold: CGFloat = 0.30
    public static let defaultHysteresis: CGFloat = 0.04

    public struct StepResult: Equatable, Sendable {
        public let armed: Bool
        public let fireHaptic: Bool

        public init(armed: Bool, fireHaptic: Bool) {
            self.armed = armed
            self.fireHaptic = fireHaptic
        }
    }

    /// Evaluates a live normalized drag progress (`0...1` along the valid commit direction).
    /// Arms and emits a haptic once `progress >= threshold`; disarms quietly only after falling
    /// back below `threshold - hysteresis`.
    public static func step(
        progress: CGFloat,
        wasArmed: Bool,
        threshold: CGFloat = drawerThreshold,
        hysteresis: CGFloat = defaultHysteresis
    ) -> StepResult {
        guard progress.isFinite, threshold.isFinite, hysteresis.isFinite, threshold > 0 else {
            return StepResult(armed: false, fireHaptic: false)
        }
        let clamped = max(0, progress)
        if !wasArmed {
            if clamped >= threshold {
                return StepResult(armed: true, fireHaptic: true)
            }
            return StepResult(armed: false, fireHaptic: false)
        }
        let disarmAt = max(0, threshold - max(0, hysteresis))
        if clamped < disarmAt {
            return StepResult(armed: false, fireHaptic: false)
        }
        return StepResult(armed: true, fireHaptic: false)
    }

    /// Returns true when a gesture commits (e.g. via fast flick velocity) without having already
    /// fired its threshold haptic during the drag.
    public static func shouldFireOnCommit(committed: Bool, wasArmed: Bool) -> Bool {
        committed && !wasArmed
    }

    /// Computes normalized progress along the active commit direction for a drawer or overlay pan.
    public static func directionalProgress(
        translationX: CGFloat,
        activeWidth: CGFloat,
        expectsPositive: Bool
    ) -> CGFloat {
        guard translationX.isFinite, activeWidth.isFinite, activeWidth > 0 else { return 0 }
        let signed = expectsPositive ? translationX : -translationX
        guard signed > 0 else { return 0 }
        return min(1, signed / activeWidth)
    }

    public enum ClampEdge: Equatable, Sendable {
        case min
        case max
    }

    public struct ClampResult: Equatable, Sendable {
        public let edge: ClampEdge?
        public let fireHaptic: Bool

        public init(edge: ClampEdge?, fireHaptic: Bool) {
            self.edge = edge
            self.fireHaptic = fireHaptic
        }
    }

    /// Tracks whether a live split-pane drag has struck its min or max clamp limit, emitting one
    /// detent per boundary hit with a 4 pt release hysteresis so micro-jitter never re-triggers.
    public static func clampEdge(
        rawWidth: CGFloat,
        clampedWidth: CGFloat,
        minWidth: CGFloat,
        maxWidth: CGFloat,
        previous: ClampEdge?,
        releaseMargin: CGFloat = 4
    ) -> ClampResult {
        guard rawWidth.isFinite, clampedWidth.isFinite, minWidth.isFinite, maxWidth.isFinite else {
            return ClampResult(edge: nil, fireHaptic: false)
        }
        let margin = max(0, releaseMargin)
        let next: ClampEdge?
        if rawWidth <= minWidth - 0.5 || (rawWidth < clampedWidth - 0.5 && clampedWidth <= minWidth + 0.5) {
            next = .min
        } else if rawWidth >= maxWidth + 0.5 || (rawWidth > clampedWidth + 0.5 && clampedWidth >= maxWidth - 0.5) {
            next = .max
        } else if previous == .min, rawWidth <= minWidth + margin {
            next = .min
        } else if previous == .max, rawWidth >= maxWidth - margin {
            next = .max
        } else {
            next = nil
        }
        let fired = next != nil && next != previous
        return ClampResult(edge: next, fireHaptic: fired)
    }
}
