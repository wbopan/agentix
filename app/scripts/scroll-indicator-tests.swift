import CoreGraphics
import Foundation

var failed = 0
@MainActor
func check(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \(msg)\n", stderr)
        failed += 1
    }
}

// 1. HostContainerView must reject zero-width / zero-height transient adoption frames.
check(!ScrollIndicatorPolicy.canAdoptFrame(.zero), "zero frame must not be adopted")
check(!ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 0, height: 874)), "0x874 frame must not be adopted")
check(!ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 402, height: 0)), "402x0 frame must not be adopted")
check(!ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 1, height: 874)), "1pt-wide frame must not be adopted")
check(ScrollIndicatorPolicy.canAdoptFrame(CGRect(x: 0, y: 0, width: 402, height: 874)), "402x874 frame must be adopted")

// 2. Cold launch stays suppressed until ready, valid bounds, and post-swap settle all pass.
do {
    var policy = ScrollIndicatorPolicy()
    check(!policy.shouldShowVerticalIndicator(at: 10.0), "fresh policy must hide vertical indicator")
    check(!policy.updateBounds(CGSize(width: 0, height: 874), now: 10.0), "zero-width bounds must keep indicator hidden")
    check(!policy.updateBounds(CGSize(width: 402, height: 874), now: 10.0), "valid bounds before ready must stay hidden")
    check(!policy.beginSwap(), "swap start must keep indicator hidden")
    check(!policy.markReady(now: 10.1), "ready during active swap must keep indicator hidden")
    let delay = policy.endSwap(now: 10.2)
    check(delay != nil && abs((delay ?? 0) - ScrollIndicatorPolicy.settleDelay) < 0.001, "endSwap must schedule settle delay")
    check(!policy.shouldShowVerticalIndicator(at: 10.5), "indicator must stay hidden during 0.3s drawer slide / settle")
    check(policy.shouldShowVerticalIndicator(at: 10.2 + ScrollIndicatorPolicy.settleDelay), "indicator must restore after settle")
    check(policy.pendingRestoreDelay(at: 10.2 + ScrollIndicatorPolicy.settleDelay) == nil, "no pending delay once restored")
}

// 3. Hot chat switch (20261207-172932-iphone): already mounted 402x874 host swaps while drawer closes.
do {
    var policy = ScrollIndicatorPolicy()
    _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
    check(policy.markReady(now: 1.0), "ready + valid bounds with no swap shows indicator")

    // Tap chat in left drawer -> swap(to:) hides immediately before setSession/page_shrink/scroll_jump.
    check(!policy.beginSwap(), "swap(to:) must immediately suppress vertical indicator")
    check(!policy.shouldShowVerticalIndicator(at: 25.822), "indicator must stay hidden during page_shrink / scrollTo")

    // arrived -> endSwap fires ~200 ms before the 0.3 s drawer slide ends.
    let delay = policy.endSwap(now: 25.891)
    check(delay != nil && (delay ?? 0) >= 0.4, "post-swap settle must outlast 0.3s drawer slide")
    check(!policy.shouldShowVerticalIndicator(at: 25.923), "indicator must stay hidden during trailing scroll_jump")
    check(!policy.shouldShowVerticalIndicator(at: 26.095), "indicator must stay hidden while drawer slide finishes")
    check(policy.shouldShowVerticalIndicator(at: 26.35), "indicator must restore cleanly once settled")
}

// 4. Real user drag after endSwap immediately restores the right-edge indicator (never during active swap).
do {
    var policy = ScrollIndicatorPolicy()
    _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
    _ = policy.markReady(now: 1.0)
    _ = policy.beginSwap()
    check(!policy.userBeganDragging(now: 2.0), "drag while swapPending must not restore early")
    _ = policy.endSwap(now: 2.05)
    check(!policy.shouldShowVerticalIndicator(at: 2.2), "still in settle window before user touches")
    check(policy.userBeganDragging(now: 2.2), "real user drag after endSwap restores indicator immediately")
    check(policy.shouldShowVerticalIndicator(at: 2.2), "indicator visible right away on user drag")
}

// 5. Rapid back-to-back swaps keep indicator suppressed until final swap settles.
do {
    var policy = ScrollIndicatorPolicy()
    _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
    _ = policy.markReady(now: 1.0)
    _ = policy.beginSwap()
    _ = policy.endSwap(now: 5.0)
    _ = policy.beginSwap()
    check(!policy.shouldShowVerticalIndicator(at: 5.6), "second swap overrides earlier settle window")
    _ = policy.endSwap(now: 5.7)
    check(!policy.shouldShowVerticalIndicator(at: 6.0), "must wait for second swap settle")
    check(policy.shouldShowVerticalIndicator(at: 6.2), "restores after final swap settles")
}

// 6. Bounds arriving after endSwap still honor remaining settle delay.
do {
    var policy = ScrollIndicatorPolicy()
    _ = policy.markReady(now: 1.0)
    _ = policy.beginSwap()
    check(policy.endSwap(now: 1.1) == nil, "no restore timer while bounds are still zero")
    check(!policy.updateBounds(CGSize(width: 402, height: 874), now: 1.2), "still within settle window after late bounds")
    let remaining = policy.pendingRestoreDelay(at: 1.2)
    check(remaining != nil && abs((remaining ?? 0) - 0.35) < 0.001, "remaining settle delay must be preserved")
    check(policy.shouldShowVerticalIndicator(at: 1.56), "restores once remaining settle elapses")
}

// 7. WebContent process termination resets readiness and hides indicator until reload settles.
do {
    var policy = ScrollIndicatorPolicy()
    _ = policy.updateBounds(CGSize(width: 402, height: 874), now: 1.0)
    _ = policy.markReady(now: 1.0)
    check(policy.shouldShowVerticalIndicator(at: 1.0), "visible before termination")
    policy.markProcessTerminated()
    check(!policy.shouldShowVerticalIndicator(at: 2.0), "hidden after process termination")
    check(policy.markReady(now: 3.0), "restored once reloaded and ready")
}

if failed > 0 {
    fputs("scroll indicator tests: \(failed) FAILED\n", stderr)
    exit(1)
}
print("scroll indicator tests: PASSED")
