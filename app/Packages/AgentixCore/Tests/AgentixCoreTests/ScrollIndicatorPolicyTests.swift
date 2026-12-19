// 1. HostContainerView must reject zero-width / zero-height transient adoption frames.
import CoreGraphics
import Foundation
import Testing
@testable import AgentixCore

@Suite("Scroll indicator policy")
@MainActor
struct ScrollIndicatorPolicyTests {
    @Test("Zero frame must not be adopted")
    func zeroFrameMustNotBeAdopted() {
        #expect(!ScrollIndicatorPolicy.canAdoptFrame(.zero), "zero frame must not be adopted")
        #expect(!ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 0, height: 874)), "0x874 frame must not be adopted")
        #expect(!ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 402, height: 0)), "402x0 frame must not be adopted")
        #expect(!ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 1, height: 874)), "1pt-wide frame must not be adopted")
        #expect(ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 402, height: 874)), "402x874 frame must be adopted")
    }

    @Test("Cold launch stays suppressed until ready, valid bounds, and post-swap settle all pass.")
    func coldLaunchStaysSuppressedUntilReadyValid() {
        var policy = ScrollIndicatorPolicy()
        #expect(!policy.shouldShowVerticalIndicator(at: 10.0), "fresh policy must hide vertical indicator")
        #expect(policy.updateBounds(CGSize(width: 0, height: 874), now: 10.0) == false, "zero-width bounds must keep indicator hidden")
        #expect(policy.updateBounds(CGSize(width: 402, height: 874), now: 10.0) == false, "valid bounds before ready must stay hidden")
        #expect(policy.beginSwap() == false, "swap start must keep indicator hidden")
        #expect(policy.markReady(now: 10.1) == false, "ready during active swap must keep indicator hidden")
        let delay = policy.endSwap(now: 10.2)
        #expect(delay != nil && abs((delay ?? 0) - ScrollIndicatorPolicy.settleDelay) < 0.001, "endSwap must schedule settle delay")
        #expect(!policy.shouldShowVerticalIndicator(at: 10.5), "indicator must stay hidden during 0.3s drawer slide / settle")
        #expect(policy.shouldShowVerticalIndicator(at: 10.2 + ScrollIndicatorPolicy.settleDelay), "indicator must restore after settle")
        #expect(policy.pendingRestoreDelay(at: 10.2 + ScrollIndicatorPolicy.settleDelay) == nil, "no pending delay once restored")
    }

    @Test("Hot chat switch (20261207-172932-iphone): already mounted 402x874 host swaps while drawer closes.")
    func hotChatSwitch20261207172932IphoneAlready() {
        var policy = ScrollIndicatorPolicy()
        _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
        #expect(policy.markReady(now: 1.0) == true, "ready + valid bounds with no swap shows indicator")

        // Tap chat in left drawer -> swap(to:) hides immediately before setSession/page_shrink/scroll_jump.
        #expect(policy.beginSwap() == false, "swap(to:) must immediately suppress vertical indicator")
        #expect(!policy.shouldShowVerticalIndicator(at: 25.822), "indicator must stay hidden during page_shrink / scrollTo")

        // arrived -> endSwap fires ~200 ms before the 0.3 s drawer slide ends.
        let delay = policy.endSwap(now: 25.891)
        #expect(delay != nil && (delay ?? 0) >= 0.4, "post-swap settle must outlast 0.3s drawer slide")
        #expect(!policy.shouldShowVerticalIndicator(at: 25.923), "indicator must stay hidden during trailing scroll_jump")
        #expect(!policy.shouldShowVerticalIndicator(at: 26.095), "indicator must stay hidden while drawer slide finishes")
        #expect(policy.shouldShowVerticalIndicator(at: 26.35), "indicator must restore cleanly once settled")
    }

    @Test("Real user drag after endSwap immediately restores the right-edge indicator (never during active swap).")
    func realUserDragAfterEndswapImmediatelyRestores() {
        var policy = ScrollIndicatorPolicy()
        _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
        _ = policy.markReady(now: 1.0)
        _ = policy.beginSwap()
        #expect(policy.userBeganDragging(now: 2.0) == false, "drag while swapPending must not restore early")
        _ = policy.endSwap(now: 2.05)
        #expect(!policy.shouldShowVerticalIndicator(at: 2.2), "still in settle window before user touches")
        #expect(policy.userBeganDragging(now: 2.2) == true, "real user drag after endSwap restores indicator immediately")
        #expect(policy.shouldShowVerticalIndicator(at: 2.2), "indicator visible right away on user drag")
    }

    @Test("Rapid back-to-back swaps keep indicator suppressed until final swap settles.")
    func rapidBackToBackSwapsKeepIndicator() {
        var policy = ScrollIndicatorPolicy()
        _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
        _ = policy.markReady(now: 1.0)
        _ = policy.beginSwap()
        _ = policy.endSwap(now: 5.0)
        _ = policy.beginSwap()
        #expect(!policy.shouldShowVerticalIndicator(at: 5.6), "second swap overrides earlier settle window")
        _ = policy.endSwap(now: 5.7)
        #expect(!policy.shouldShowVerticalIndicator(at: 6.0), "must wait for second swap settle")
        #expect(policy.shouldShowVerticalIndicator(at: 6.2), "restores after final swap settles")
    }

    @Test("Bounds arriving after endSwap still honor remaining settle delay.")
    func boundsArrivingAfterEndswapStillHonorRemaining() {
        var policy = ScrollIndicatorPolicy()
        _ = policy.markReady(now: 1.0)
        _ = policy.beginSwap()
        #expect(policy.endSwap(now: 1.1) == nil, "no restore timer while bounds are still zero")
        #expect(policy.updateBounds(CGSize(width: 402, height: 874), now: 1.2) == false, "still within settle window after late bounds")
        let remaining = policy.pendingRestoreDelay(at: 1.2)
        #expect(remaining != nil && abs((remaining ?? 0) - 0.35) < 0.001, "remaining settle delay must be preserved")
        #expect(policy.shouldShowVerticalIndicator(at: 1.56), "restores once remaining settle elapses")
    }

    @Test("WebContent process termination resets readiness and hides indicator until reload settles.")
    func webcontentProcessTerminationResetsReadinessAndHides() {
        var policy = ScrollIndicatorPolicy()
        _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
        _ = policy.markReady(now: 1.0)
        #expect(policy.shouldShowVerticalIndicator(at: 1.0), "visible before termination")
        policy.markProcessTerminated()
        #expect(!policy.shouldShowVerticalIndicator(at: 2.0), "hidden after process termination")
        #expect(policy.markReady(now: 3.0) == true, "restored once reloaded and ready")
    }
}
