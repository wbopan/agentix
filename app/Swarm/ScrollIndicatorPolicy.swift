import CoreGraphics

/// Coordinates vertical scroll-indicator suppression on `WKWebView.scrollView` across cold
/// zero-width mounts, page swaps (`setSession` / `setHome` / `setArtifact` / `setFile` /
/// `setBoard`), and iPhone drawer-close slides.
///
/// Programmatic `window.scrollTo` / `page_shrink` jumps during a page swap or while a shifted
/// container is still sliding/zero-width can cause UIKit/WebKit to lay out and flash
/// `_UIScrollViewScrollIndicator` near the left edge. Keeping `showsVerticalScrollIndicator`
/// suppressed until the host has non-zero bounds, the swap ends, and the post-swap settle window
/// passes (or the user actively begins dragging after the swap) eliminates stray flashes while
/// keeping normal right-edge indicators responsive during real scrolling.
struct ScrollIndicatorPolicy: Sendable {
    /// Minimum width and height (pt) required before adopting a `WKWebView` into a container
    /// or allowing its vertical scroll indicator to become visible.
    static let minValidDimension: CGFloat = 1

    /// Post-swap settle window (seconds) clearing `Motion.slow` (0.30 s) drawer slides and
    /// WebKit's trailing programmatic scroll commits after `arrived`.
    static let settleDelay: Double = 0.45

    private(set) var isReady = false
    private(set) var hasValidBounds = false
    private(set) var isSwapping = false
    private(set) var suppressUntil: Double = 0

    static func canAdoptFrame(_ frame: CGRect) -> Bool {
        frame.width > minValidDimension && frame.height > minValidDimension
    }

    func shouldShowVerticalIndicator(at now: Double) -> Bool {
        isReady && hasValidBounds && !isSwapping && now >= suppressUntil
    }

    /// Remaining seconds before the indicator may be restored, or `nil` when either already
    /// eligible (`shouldShowVerticalIndicator == true`) or blocked on state (`!isReady`,
    /// `!hasValidBounds`, or `isSwapping`).
    func pendingRestoreDelay(at now: Double) -> Double? {
        guard isReady, hasValidBounds, !isSwapping, now < suppressUntil else { return nil }
        return suppressUntil - now
    }

    @discardableResult
    mutating func beginSwap() -> Bool {
        isSwapping = true
        return false
    }

    @discardableResult
    mutating func endSwap(now: Double) -> Double? {
        isSwapping = false
        suppressUntil = max(suppressUntil, now + Self.settleDelay)
        return pendingRestoreDelay(at: now)
    }

    @discardableResult
    mutating func markReady(now: Double) -> Bool {
        isReady = true
        return shouldShowVerticalIndicator(at: now)
    }

    @discardableResult
    mutating func updateBounds(_ size: CGSize, now: Double) -> Bool {
        hasValidBounds = Self.canAdoptFrame(CGRect(origin: .zero, size: size))
        return shouldShowVerticalIndicator(at: now)
    }

    /// Real user drag after a swap has completed overrides the remaining post-swap settle
    /// delay so the right-edge scroll indicator appears immediately on touch.
    @discardableResult
    mutating func userBeganDragging(now: Double) -> Bool {
        guard isReady, hasValidBounds, !isSwapping else { return false }
        suppressUntil = 0
        return true
    }

    mutating func markProcessTerminated() {
        isReady = false
        isSwapping = false
        suppressUntil = 0
    }
}
