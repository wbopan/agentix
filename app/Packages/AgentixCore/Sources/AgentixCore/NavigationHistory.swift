import Foundation

/// Bounded linear navigation history (back/forward) with consecutive deduplication,
/// destination validation/pruning, and in-place identity rewriting (e.g. session recycles).
public struct NavigationHistory<Entry: Equatable & Sendable>: Equatable, Sendable {
    public private(set) var entries: [Entry] = []
    public private(set) var index: Int = -1
    public let limit: Int

    public init(limit: Int = 50) {
        self.limit = max(2, limit)
    }

    public var isEmpty: Bool { entries.isEmpty }

    public var current: Entry? {
        guard index >= 0, index < entries.count else { return nil }
        return entries[index]
    }

    /// An open menu may outlive a history rewrite. Select only the exact displayed entry.
    public mutating func select(at position: Int, matching expected: Entry) -> Bool {
        guard entries.indices.contains(position), position != index, entries[position] == expected else { return false }
        index = position
        return true
    }

    public var canGoBack: Bool { index > 0 }
    public var canGoForward: Bool { index >= 0 && index + 1 < entries.count }

    public var previous: Entry? { canGoBack ? entries[index - 1] : nil }
    public var next: Entry? { canGoForward ? entries[index + 1] : nil }

    /// Records a visit to `entry`, dropping any forward branch and trimming oldest items past `limit`.
    public mutating func visit(_ entry: Entry) {
        if current == entry { return }
        if index >= 0, index + 1 < entries.count {
            entries.removeSubrange((index + 1)..<entries.count)
        }
        entries.append(entry)
        if entries.count > limit {
            let excess = entries.count - limit
            entries.removeFirst(excess)
        }
        index = entries.count - 1
    }

    /// Nearest valid backward destination without mutating history.
    public func peekBack(where isValid: (Entry) -> Bool = { _ in true }) -> Entry? {
        guard index > 0 else { return nil }
        var i = index - 1
        while i >= 0 {
            if isValid(entries[i]) && entries[i] != current {
                return entries[i]
            }
            i -= 1
        }
        return nil
    }

    /// Nearest valid forward destination without mutating history.
    public func peekForward(where isValid: (Entry) -> Bool = { _ in true }) -> Entry? {
        guard index >= 0, index + 1 < entries.count else { return nil }
        var i = index + 1
        while i < entries.count {
            if isValid(entries[i]) && entries[i] != current {
                return entries[i]
            }
            i += 1
        }
        return nil
    }

    public func hasValidBack(where isValid: (Entry) -> Bool = { _ in true }) -> Bool {
        peekBack(where: isValid) != nil
    }

    public func hasValidForward(where isValid: (Entry) -> Bool = { _ in true }) -> Bool {
        peekForward(where: isValid) != nil
    }

    /// Steps backward to the nearest valid destination, pruning any skipped invalid entries.
    @discardableResult
    public mutating func goBack(where isValid: (Entry) -> Bool = { _ in true }) -> Entry? {
        guard index > 0 else { return nil }
        let startCurrent = current
        var cursor = index - 1
        while cursor >= 0 {
            if isValid(entries[cursor]) && entries[cursor] != startCurrent {
                // Prune invalid entries strictly between `cursor` and `index`.
                if cursor + 1 < index {
                    entries.removeSubrange((cursor + 1)..<index)
                }
                index = cursor
                return entries[index]
            }
            cursor -= 1
        }
        // No valid earlier entry exists: drop the dead prefix before `index`.
        entries.removeSubrange(0..<index)
        index = 0
        return nil
    }

    /// Steps forward to the nearest valid destination, pruning any skipped invalid entries.
    @discardableResult
    public mutating func goForward(where isValid: (Entry) -> Bool = { _ in true }) -> Entry? {
        guard index >= 0, index + 1 < entries.count else { return nil }
        let startCurrent = current
        var cursor = index + 1
        while cursor < entries.count {
            if isValid(entries[cursor]) && entries[cursor] != startCurrent {
                // Prune invalid entries strictly between `index` and `cursor`.
                if index + 1 < cursor {
                    let removed = cursor - (index + 1)
                    entries.removeSubrange((index + 1)..<cursor)
                    cursor -= removed
                }
                index = cursor
                return entries[index]
            }
            cursor += 1
        }
        // No valid later entry exists: drop the dead suffix after `index`.
        entries.removeSubrange((index + 1)..<entries.count)
        return nil
    }

    /// Rewrites entries in place (returning `nil` drops an entry), collapsing adjacent duplicates
    /// while preserving the active cursor position accurately.
    public mutating func rewrite(_ transform: (Entry) -> Entry?) {
        guard !entries.isEmpty else { return }
        var nextEntries: [Entry] = []
        var nextIndex = -1
        for (i, entry) in entries.enumerated() {
            if let mapped = transform(entry) {
                if nextEntries.last != mapped {
                    nextEntries.append(mapped)
                }
                if i <= index {
                    nextIndex = nextEntries.count - 1
                }
            } else if i <= index {
                nextIndex = nextEntries.count - 1
            }
        }
        entries = nextEntries
        if entries.isEmpty {
            index = -1
        } else if nextIndex < 0 {
            index = 0
        } else {
            index = min(nextIndex, entries.count - 1)
        }
    }

    /// Removes all entries matching `predicate`, collapsing adjacent duplicates cleanly.
    public mutating func removeAll(where predicate: (Entry) -> Bool) {
        rewrite { predicate($0) ? nil : $0 }
    }
}

/// Logical navigation direction for trackpad swipe gestures.
public enum SwipeDirection: String, Equatable, Hashable, Sendable {
    case back
    case forward
}

/// Result of probing horizontal scroll capability under the trackpad pointer.
public struct HorizontalScrollProbe: Equatable, Sendable {
    public var canScrollLeft: Bool
    public var canScrollRight: Bool
    public var blocksSwipe: Bool

    public init(canScrollLeft: Bool = false, canScrollRight: Bool = false, blocksSwipe: Bool = false) {
        self.canScrollLeft = canScrollLeft
        self.canScrollRight = canScrollRight
        self.blocksSwipe = blocksSwipe
    }

    public static let free = HorizontalScrollProbe()
    public static let blocked = HorizontalScrollProbe(canScrollLeft: true, canScrollRight: true, blocksSwipe: true)

    /// True when the underlying scroll container cannot consume a swipe in `direction`.
    /// - `.back` (two fingers moving left -> right, `scrollingDeltaX > 0`) scrolls content toward its left edge;
    ///   allowed only when `canScrollLeft == false`.
    /// - `.forward` (two fingers moving right -> left, `scrollingDeltaX < 0`) scrolls content toward its right edge;
    ///   allowed only when `canScrollRight == false`.
    public func allowsSwipe(in direction: SwipeDirection) -> Bool {
        guard !blocksSwipe else { return false }
        switch direction {
        case .back: return !canScrollLeft
        case .forward: return !canScrollRight
        }
    }

    public func merged(with other: HorizontalScrollProbe) -> HorizontalScrollProbe {
        HorizontalScrollProbe(
            canScrollLeft: canScrollLeft || other.canScrollLeft,
            canScrollRight: canScrollRight || other.canScrollRight,
            blocksSwipe: blocksSwipe || other.blocksSwipe
        )
    }
}

/// Pure decision rules for macOS trackpad back/forward navigation (`trackSwipeEvent` + 3-finger `.swipe`).
public enum SwipeNavigationPolicy {
    public enum AxisDecision: Equatable, Sendable {
        case undecided
        case vertical
        case horizontal(SwipeDirection)
    }

    /// Classifies accumulated two-finger trackpad deltas into horizontal swipe direction, vertical scroll,
    /// or undecided. Uses AppKit `scrollingDeltaX` sign (`> 0` back, `< 0` forward).
    public static func classify(
        accumX: Double,
        accumY: Double,
        horizontalThreshold: Double = 6.0,
        verticalLockThreshold: Double = 8.0,
        axisRatio: Double = 1.6
    ) -> AxisDecision {
        let ax = abs(accumX)
        let ay = abs(accumY)
        if ay >= verticalLockThreshold && ax < ay * axisRatio {
            return .vertical
        }
        if ax >= horizontalThreshold {
            if ax >= ay * axisRatio {
                return .horizontal(accumX > 0 ? .back : .forward)
            }
            return .vertical
        }
        return .undecided
    }

    /// Maps AppKit 3-finger `.swipe` event deltas (`deltaX > 0` back, `deltaX < 0` forward; matches WebKit `WebViewImpl::swipeWithEvent`).
    public static func threeFingerDirection(deltaX: Double, deltaY: Double) -> SwipeDirection? {
        guard abs(deltaX) > 0.1, abs(deltaX) > abs(deltaY) else { return nil }
        return deltaX > 0 ? .back : .forward
    }

    /// Whether AppKit `trackSwipeEvent` may claim the current gesture.
    public static func canStartSwipe(
        swipeSettingEnabled: Bool,
        direction: SwipeDirection,
        canNavigate: Bool,
        horizontalProbe: HorizontalScrollProbe,
        webHandlesOwnHistory: Bool,
        isExcludedSurface: Bool
    ) -> Bool {
        guard swipeSettingEnabled, canNavigate, !isExcludedSurface, !webHandlesOwnHistory else {
            return false
        }
        return horizontalProbe.allowsSwipe(in: direction)
    }

    /// Dampen thresholds passed to `NSEvent.trackSwipeEvent(options:dampenAmountThresholdMin:max:usingHandler:)`.
    /// Matches WebKit `ViewGestureControllerMac`: Back animates `0 -> +1`, Forward animates `0 -> -1`.
    public static func dampenRange(for direction: SwipeDirection) -> (min: Double, max: Double) {
        switch direction {
        case .back: return (0.0, 1.0)
        case .forward: return (-1.0, 0.0)
        }
    }

    /// Directional normalized progress in `0...1` along `direction`.
    public static func directionalProgress(gestureAmount: Double, direction: SwipeDirection) -> Double {
        let signed = direction == .back ? gestureAmount : -gestureAmount
        return min(1.0, max(0.0, signed))
    }

    /// Hysteresis threshold for firing a single macOS Force Touch alignment detent when crossing commit readiness.
    public static func hapticTransition(
        progress: Double,
        wasArmed: Bool,
        armThreshold: Double = 0.35,
        disarmThreshold: Double = 0.22
    ) -> (armed: Bool, fireHaptic: Bool) {
        if !wasArmed && progress >= armThreshold {
            return (true, true)
        }
        if wasArmed && progress < disarmThreshold {
            return (false, false)
        }
        return (wasArmed, false)
    }

    /// Determines whether a tracked swipe gesture committed navigation.
    public static func shouldCommit(
        phaseEnded: Bool,
        phaseCancelled: Bool,
        isComplete: Bool,
        gestureAmount: Double,
        direction: SwipeDirection
    ) -> Bool {
        guard !phaseCancelled else { return false }
        if phaseEnded { return true }
        if isComplete {
            return directionalProgress(gestureAmount: gestureAmount, direction: direction) >= 0.5
        }
        return false
    }
}

/// Pure decision rules for iPadOS continuous trackpad two-finger navigation and split right-pane
/// leading-edge touch swipe-back.
public enum IOSTrackpadSwipePolicy {
    /// Classifies a UIKit continuous trackpad pan using a consistent-unit vector (either both axes
    /// in translation points once movement >= `translationCutoff`, or both axes in velocity pt/s),
    /// never mixing points on one axis with pt/s on the other.
    public static func classifyPan(
        translationX: Double,
        translationY: Double,
        velocityX: Double,
        velocityY: Double,
        translationCutoff: Double = 4.0,
        axisRatio: Double = 1.5
    ) -> SwipeNavigationPolicy.AxisDecision {
        if max(abs(translationX), abs(translationY)) >= translationCutoff {
            return SwipeNavigationPolicy.classify(
                accumX: translationX,
                accumY: translationY,
                horizontalThreshold: translationCutoff,
                verticalLockThreshold: 6.0,
                axisRatio: axisRatio
            )
        }
        return SwipeNavigationPolicy.classify(
            accumX: velocityX,
            accumY: velocityY,
            horizontalThreshold: 60.0,
            verticalLockThreshold: 80.0,
            axisRatio: axisRatio
        )
    }

    /// Directional progress in `0...1` for a UIKit pan translation along `direction`.
    public static func panProgress(
        translationX: Double,
        direction: SwipeDirection,
        fullTravel: Double = 140.0
    ) -> Double {
        let signed = direction == .back ? translationX : -translationX
        return min(1.0, max(0.0, signed / max(1.0, fullTravel)))
    }

    /// Whether a completed UIKit pan gesture commits navigation in `direction`.
    /// Allows either crossing the travel threshold or a decisive flick along `direction`,
    /// while rejecting releases where the user reversed direction cleanly.
    public static func shouldCommitPan(
        translationX: Double,
        velocityX: Double,
        direction: SwipeDirection,
        commitDistance: Double = 64.0,
        flickDistance: Double = 24.0,
        flickVelocity: Double = 420.0,
        reverseVelocityCutoff: Double = -120.0
    ) -> Bool {
        let signedT = direction == .back ? translationX : -translationX
        let signedV = direction == .back ? velocityX : -velocityX
        guard signedT > 0, signedV >= reverseVelocityCutoff else { return false }
        return signedT >= commitDistance || (signedT >= flickDistance && signedV >= flickVelocity)
    }

    /// Whether a leading-edge direct touch inside a side-by-side split right pane may start swipe-back.
    public static func allowsPaneEdgeBack(
        startX: Double,
        startY: Double,
        containerHeight: Double,
        edgeInset: Double = 44.0,
        bottomExclude: Double = 20.0,
        canGoBackPane: Bool,
        webHandlesOwnHistory: Bool,
        isExcludedSurface: Bool,
        horizontalProbe: HorizontalScrollProbe
    ) -> Bool {
        guard canGoBackPane, !webHandlesOwnHistory, !isExcludedSurface else { return false }
        guard startX >= 0, startX <= edgeInset else { return false }
        guard startY <= max(0, containerHeight - bottomExclude) else { return false }
        return horizontalProbe.allowsSwipe(in: .back)
    }
}

/// Pure smart-zoom and fit-detent policy for PDF viewing (pinch bounds, double-tap zoom toggle,
/// and pinch-back-to-fit haptic detent).
public enum PDFZoomPolicy {
    public static func scaleBounds(fitScale: Double) -> (min: Double, max: Double) {
        let fit = max(0.05, fitScale)
        return (min: fit, max: max(4.0, fit * 4.0))
    }

    /// Computes the target scale for a double-tap smart zoom on a PDF page.
    /// When zoomed beyond `fitScale * 1.05`, snaps back to fit-width; otherwise zooms into `fitScale * zoomMultiplier`.
    public static func doubleTapTarget(
        currentScale: Double,
        fitScale: Double,
        maxScale: Double,
        zoomMultiplier: Double = 2.2
    ) -> (scale: Double, resetsToFit: Bool) {
        let fit = max(0.05, fitScale)
        let upper = max(fit, maxScale)
        if currentScale > fit * 1.05 {
            return (scale: fit, resetsToFit: true)
        }
        return (scale: min(upper, fit * zoomMultiplier), resetsToFit: false)
    }

    /// Tracks pinch-zoom state to emit a single tactile detent when returning to fit-width scale.
    public static func pinchDetentTransition(
        currentScale: Double,
        fitScale: Double,
        wasZoomed: Bool
    ) -> (wasZoomed: Bool, fireDetent: Bool) {
        let fit = max(0.05, fitScale)
        if currentScale > fit * 1.10 {
            return (wasZoomed: true, fireDetent: false)
        }
        if wasZoomed && currentScale <= fit * 1.02 {
            return (wasZoomed: false, fireDetent: true)
        }
        return (wasZoomed: wasZoomed, fireDetent: false)
    }
}
