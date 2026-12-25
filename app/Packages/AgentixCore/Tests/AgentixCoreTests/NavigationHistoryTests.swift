import Foundation
import Testing
@testable import AgentixCore

@Suite("Navigation history & macOS swipe navigation policy")
@MainActor
struct NavigationHistoryTests {
    @Test("Visit, back, forward, deduplication, branch truncation, and capacity limit")
    func basicTraversalAndLimits() {
        var history = NavigationHistory<String>(limit: 4)
        #expect(!history.canGoBack)
        #expect(!history.canGoForward)
        #expect(history.current == nil)

        history.visit("a")
        history.visit("a") // consecutive duplicate ignored
        #expect(history.entries == ["a"])
        #expect(history.current == "a")
        #expect(!history.canGoBack)

        history.visit("b")
        history.visit("c")
        #expect(history.entries == ["a", "b", "c"])
        #expect(history.canGoBack)
        #expect(!history.canGoForward)
        #expect(history.previous == "b")

        #expect(history.goBack() == "b")
        #expect(history.current == "b")
        #expect(history.canGoBack)
        #expect(history.canGoForward)
        #expect(history.next == "c")

        #expect(history.goBack() == "a")
        #expect(!history.canGoBack)
        #expect(history.goBack() == nil)

        #expect(history.goForward() == "b")
        #expect(history.current == "b")

        // New visit from middle truncates forward branch ("c").
        history.visit("d")
        #expect(history.entries == ["a", "b", "d"])
        #expect(!history.canGoForward)

        // Limit trims oldest entries while preserving current tail.
        history.visit("e")
        history.visit("f")
        #expect(history.entries == ["b", "d", "e", "f"])
        #expect(history.current == "f")
        #expect(history.index == 3)
    }

    @Test("Validated back/forward skips and prunes invalid destinations")
    func validatedTraversalPrunesDeadEntries() {
        var history = NavigationHistory<String>()
        for id in ["overview", "web-dead-1", "file-a", "web-dead-2", "member-b"] {
            history.visit(id)
        }
        let valid: Set<String> = ["overview", "file-a", "member-b"]
        #expect(history.peekBack { valid.contains($0) } == "file-a")
        #expect(history.goBack { valid.contains($0) } == "file-a")
        #expect(history.entries == ["overview", "web-dead-1", "file-a", "member-b"])
        #expect(history.index == 2)

        #expect(history.goBack { valid.contains($0) } == "overview")
        #expect(history.entries == ["overview", "file-a", "member-b"])
        #expect(history.index == 0)

        // Forward skipping a newly invalidated entry.
        let valid2: Set<String> = ["overview", "member-b"]
        #expect(history.peekForward { valid2.contains($0) } == "member-b")
        #expect(history.goForward { valid2.contains($0) } == "member-b")
        #expect(history.entries == ["overview", "member-b"])
        #expect(history.index == 1)

        // All earlier entries invalidated -> goBack returns nil and drops dead prefix.
        #expect(history.goBack { $0 == "member-b" } == nil)
        #expect(history.entries == ["member-b"])
        #expect(history.index == 0)
    }

    @Test("Rewrite handles recycled sessions, drops archived entries, and collapses duplicates")
    func rewriteAndRemoveAll() {
        var history = NavigationHistory<String>()
        for id in ["home", "old-1", "wiki", "old-1", "chat-2"] {
            history.visit(id)
        }
        #expect(history.goBack() == "old-1") // index 3
        #expect(history.current == "old-1")

        // Recycle old-1 -> new-1 in place.
        history.rewrite { $0 == "old-1" ? "new-1" : $0 }
        #expect(history.entries == ["home", "new-1", "wiki", "new-1", "chat-2"])
        #expect(history.current == "new-1")
        #expect(history.index == 3)

        // Remove wiki -> adjacent "new-1", "new-1" collapse cleanly and cursor stays on "new-1".
        history.removeAll { $0 == "wiki" }
        #expect(history.entries == ["home", "new-1", "chat-2"])
        #expect(history.current == "new-1")
        #expect(history.index == 1)

        // Removing the current entry falls back to the preceding surviving entry.
        history.removeAll { $0 == "new-1" }
        #expect(history.entries == ["home", "chat-2"])
        #expect(history.current == "home")
        #expect(history.index == 0)
    }

    @Test("Two-finger delta axis classification and direction signs match AppKit/WebKit")
    func axisClassification() {
        #expect(SwipeNavigationPolicy.classify(accumX: 3, accumY: 0) == .undecided)
        #expect(SwipeNavigationPolicy.classify(accumX: 8, accumY: 2) == .horizontal(.back),
                "positive scrollingDeltaX (two fingers moving right) navigates Back")
        #expect(SwipeNavigationPolicy.classify(accumX: -8, accumY: 2) == .horizontal(.forward),
                "negative scrollingDeltaX (two fingers moving left) navigates Forward")
        #expect(SwipeNavigationPolicy.classify(accumX: 4, accumY: 10) == .vertical,
                "predominantly vertical scroll locks vertical")
        #expect(SwipeNavigationPolicy.classify(accumX: 7, accumY: 6) == .vertical,
                "diagonal drag below 1.6 ratio locks vertical instead of triggering navigation")
    }

    @Test("Three-finger swipe direction matches WebKit WebViewImpl::swipeWithEvent")
    func threeFingerDirection() {
        #expect(SwipeNavigationPolicy.threeFingerDirection(deltaX: 1.0, deltaY: 0) == .back)
        #expect(SwipeNavigationPolicy.threeFingerDirection(deltaX: -1.0, deltaY: 0) == .forward)
        #expect(SwipeNavigationPolicy.threeFingerDirection(deltaX: 0, deltaY: 1.0) == nil)
        #expect(SwipeNavigationPolicy.threeFingerDirection(deltaX: 0.4, deltaY: 0.8) == nil)
    }

    @Test("Horizontal scroll probes, web history handoff, and excluded surfaces guard against hijacking")
    func horizontalScrollAndExclusionGuards() {
        // Code block scrolled mid-way: cannot swipe Back OR Forward.
        let midCode = HorizontalScrollProbe(canScrollLeft: true, canScrollRight: true)
        #expect(!SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .back, canNavigate: true,
            horizontalProbe: midCode, webHandlesOwnHistory: false, isExcludedSurface: false
        ))
        #expect(!SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .forward, canNavigate: true,
            horizontalProbe: midCode, webHandlesOwnHistory: false, isExcludedSurface: false
        ))

        // Code block pinned at scrollLeft == 0: Back allowed, Forward yields to scroll code right.
        let leftEdgeCode = HorizontalScrollProbe(canScrollLeft: false, canScrollRight: true)
        #expect(SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .back, canNavigate: true,
            horizontalProbe: leftEdgeCode, webHandlesOwnHistory: false, isExcludedSurface: false
        ))
        #expect(!SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .forward, canNavigate: true,
            horizontalProbe: leftEdgeCode, webHandlesOwnHistory: false, isExcludedSurface: false
        ))

        // Channels graph / diagram / zoomed image / iframe sets blocksSwipe = true.
        #expect(!SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .back, canNavigate: true,
            horizontalProbe: .blocked, webHandlesOwnHistory: false, isExcludedSurface: false
        ))

        // Webpage with own WebKit history yields; at web history boundary takes over.
        #expect(!SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .back, canNavigate: true,
            horizontalProbe: .free, webHandlesOwnHistory: true, isExcludedSurface: false
        ))
        #expect(SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .back, canNavigate: true,
            horizontalProbe: .free, webHandlesOwnHistory: false, isExcludedSurface: false
        ))

        // Respects System Settings toggle and excluded surfaces (Remote Desktop, Sidebar, Composer).
        #expect(!SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: false, direction: .back, canNavigate: true,
            horizontalProbe: .free, webHandlesOwnHistory: false, isExcludedSurface: false
        ))
        #expect(!SwipeNavigationPolicy.canStartSwipe(
            swipeSettingEnabled: true, direction: .back, canNavigate: true,
            horizontalProbe: .free, webHandlesOwnHistory: false, isExcludedSurface: true
        ))
    }

    @Test("Dampen bounds, haptic hysteresis, and commit detection")
    func dampenHapticAndCommit() {
        let backRange = SwipeNavigationPolicy.dampenRange(for: .back)
        #expect(backRange.min == 0.0 && backRange.max == 1.0)
        let fwdRange = SwipeNavigationPolicy.dampenRange(for: .forward)
        #expect(fwdRange.min == -1.0 && fwdRange.max == 0.0)

        #expect(SwipeNavigationPolicy.directionalProgress(gestureAmount: 0.6, direction: .back) == 0.6)
        #expect(SwipeNavigationPolicy.directionalProgress(gestureAmount: -0.6, direction: .forward) == 0.6)
        #expect(SwipeNavigationPolicy.directionalProgress(gestureAmount: -0.2, direction: .back) == 0.0)

        // Haptic hysteresis: fires once crossing 0.35, does not re-fire hovering near 0.30, re-arms after < 0.22.
        let s1 = SwipeNavigationPolicy.hapticTransition(progress: 0.30, wasArmed: false)
        #expect(!s1.armed && !s1.fireHaptic)
        let s2 = SwipeNavigationPolicy.hapticTransition(progress: 0.36, wasArmed: false)
        #expect(s2.armed && s2.fireHaptic)
        let s3 = SwipeNavigationPolicy.hapticTransition(progress: 0.30, wasArmed: true)
        #expect(s3.armed && !s3.fireHaptic)
        let s4 = SwipeNavigationPolicy.hapticTransition(progress: 0.18, wasArmed: true)
        #expect(!s4.armed && !s4.fireHaptic)
        let s5 = SwipeNavigationPolicy.hapticTransition(progress: 0.38, wasArmed: false)
        #expect(s5.armed && s5.fireHaptic)

        // Commit rules.
        #expect(SwipeNavigationPolicy.shouldCommit(phaseEnded: true, phaseCancelled: false, isComplete: false, gestureAmount: 0.4, direction: .back))
        #expect(!SwipeNavigationPolicy.shouldCommit(phaseEnded: false, phaseCancelled: true, isComplete: true, gestureAmount: 1.0, direction: .back))
        #expect(SwipeNavigationPolicy.shouldCommit(phaseEnded: false, phaseCancelled: false, isComplete: true, gestureAmount: -0.95, direction: .forward))
        #expect(!SwipeNavigationPolicy.shouldCommit(phaseEnded: false, phaseCancelled: false, isComplete: true, gestureAmount: 0.1, direction: .back))
    }
}
