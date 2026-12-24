import Foundation
import Testing
@testable import AgentixCore

@Suite("REST connection health and detail load policy")
@MainActor
struct RestConnectionHealthTests {
    @Test("Consecutive timeouts on a silent HTTP/2 connection rotate once and ignore retired-generation failures")
    func consecutiveTimeoutsRotateOnce() {
        var h = RestConnectionHealth()
        let t0: TimeInterval = 1_798_103_893
        h.recordResponse(generation: 1, at: t0)

        // First timeout 11s after last response does not rotate a non-critical call by itself.
        let r1 = h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 - 49, at: t0 + 11, critical: false)
        #expect(r1 == nil)
        #expect(h.generation == 1)
        #expect(h.consecutiveTimeouts == 1)

        // Second consecutive timeout 14s after last response triggers rotation 1 -> 2.
        let r2 = h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 - 47, at: t0 + 14, critical: false)
        #expect(r2 == .init(from: 1, to: 2, reason: "consecutive_timeouts"))
        #expect(h.generation == 2)
        #expect(h.consecutiveTimeouts == 0)

        // Simultaneous timeouts still draining from retired generation 1 are ignored.
        let r3 = h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 - 46, at: t0 + 14.01, critical: true)
        #expect(r3 == nil)
        #expect(h.generation == 2)
    }

    @Test("Recent response suppresses spurious rotation when one slow endpoint times out")
    func recentResponseSuppressesSpuriousRotation() {
        var h = RestConnectionHealth()
        let t0: TimeInterval = 1_000
        h.recordResponse(generation: 1, at: t0)

        // Two timeouts 2s after a healthy response do not rotate the live HTTP/2 pool.
        let r1 = h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 - 18, at: t0 + 2, critical: true)
        let r2 = h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 - 58, at: t0 + 3, critical: false)
        #expect(r1 == nil)
        #expect(r2 == nil)
        #expect(h.generation == 1)
        #expect(h.consecutiveTimeouts == 0)
    }

    @Test("Critical foreground timeout rotates immediately when no response arrived recently")
    func criticalForegroundTimeoutRotatesImmediately() {
        var h = RestConnectionHealth()
        let t0: TimeInterval = 2_000
        h.recordResponse(generation: 1, at: t0)

        // Critical detail load started at t0 + 5 and timed out at t0 + 25 (20s elapsed, 25s since last response).
        let rot = h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 + 5, at: t0 + 25, critical: true)
        #expect(rot == .init(from: 1, to: 2, reason: "critical_timeout"))
        #expect(h.generation == 2)
    }

    @Test("Network connection lost rotates immediately even after a recent response, respecting cooldown")
    func networkConnectionLostAndCooldown() {
        var h = RestConnectionHealth(minRotateInterval: 5)
        let t0: TimeInterval = 3_000
        h.recordResponse(generation: 1, at: t0)

        let rot1 = h.recordFailure(generation: 1, code: .networkConnectionLost, startedAt: t0 + 0.5, at: t0 + 1, critical: false)
        #expect(rot1 == .init(from: 1, to: 2, reason: "connection_lost"))

        // Second drop 2s later on generation 2 is throttled by cooldown.
        let rot2 = h.recordFailure(generation: 2, code: .networkConnectionLost, startedAt: t0 + 2, at: t0 + 3, critical: false)
        #expect(rot2 == nil)
        #expect(h.generation == 2)

        // Drop after cooldown (6s later) rotates cleanly.
        let rot3 = h.recordFailure(generation: 2, code: .networkConnectionLost, startedAt: t0 + 6, at: t0 + 7, critical: false)
        #expect(rot3 == .init(from: 2, to: 3, reason: "connection_lost"))
    }

    @Test("Non-stall errors (cancelled, offline, badURL) never rotate")
    func nonStallErrorsIgnored() {
        var h = RestConnectionHealth()
        for code: URLError.Code in [.cancelled, .notConnectedToInternet, .badURL, .cannotFindHost] {
            let rot = h.recordFailure(generation: 1, code: code, startedAt: 100, at: 130, critical: true)
            #expect(rot == nil)
        }
        #expect(h.generation == 1)
        #expect(h.consecutiveTimeouts == 0)
    }

    @Test("App-active stall check rotates only when load is stale and connection is silent")
    func rotateIfStalledBehavior() {
        var h = RestConnectionHealth()
        let loadStart: TimeInterval = 4_000

        // Below threshold: no rotation.
        let early = h.rotateIfStalled(since: loadStart, staleAfter: 10, at: loadStart + 5)
        #expect(early == nil)

        // Past threshold, but another response arrived 2s ago: connection is alive, no rotation.
        h.recordResponse(generation: 1, at: loadStart + 18)
        let alive = h.rotateIfStalled(since: loadStart, staleAfter: 10, at: loadStart + 20)
        #expect(alive == nil)

        // Past threshold and 38s since last response on a silent pipe: rotates.
        let rot = h.rotateIfStalled(since: loadStart, staleAfter: 10, at: loadStart + 56)
        #expect(rot == .init(from: 1, to: 2, reason: "app_active_stalled"))
        #expect(h.generation == 2)
    }

    @Test("Force rotate always increments generation and resets failure counters")
    func forceRotate() {
        var h = RestConnectionHealth()
        h.recordResponse(generation: 1, at: 10)
        let rot = h.forceRotate(at: 11, reason: "manual_retry")
        #expect(rot == .init(from: 1, to: 2, reason: "manual_retry"))
        #expect(h.generation == 2)
        #expect(h.lastResponseAt == nil)
        #expect(h.consecutiveTimeouts == 0)
    }

    @Test("DetailLoadPolicy timeouts, retry classification, and retry delays")
    func detailLoadPolicyRules() {
        #expect(DetailLoadPolicy.timeout(attempt: 0, warm: false) == 20)
        #expect(DetailLoadPolicy.timeout(attempt: 1, warm: false) == 35)
        #expect(DetailLoadPolicy.timeout(attempt: 2, warm: false) == nil)

        #expect(DetailLoadPolicy.timeout(attempt: 0, warm: true) == 20)
        #expect(DetailLoadPolicy.timeout(attempt: 1, warm: true) == nil)

        #expect(DetailLoadPolicy.olderTimeout(attempt: 0) == 20)
        #expect(DetailLoadPolicy.olderTimeout(attempt: 1) == 35)
        #expect(DetailLoadPolicy.olderTimeout(attempt: 2) == nil)

        #expect(DetailLoadPolicy.isRetryable(statusCode: 502, urlErrorCode: nil, isCancelled: false))
        #expect(DetailLoadPolicy.isRetryable(statusCode: 503, urlErrorCode: nil, isCancelled: false))
        #expect(DetailLoadPolicy.isRetryable(statusCode: 504, urlErrorCode: nil, isCancelled: false))
        #expect(!DetailLoadPolicy.isRetryable(statusCode: 404, urlErrorCode: nil, isCancelled: false))
        #expect(!DetailLoadPolicy.isRetryable(statusCode: 500, urlErrorCode: nil, isCancelled: false))
        #expect(DetailLoadPolicy.isRetryable(statusCode: nil, urlErrorCode: .timedOut, isCancelled: false))
        #expect(DetailLoadPolicy.isRetryable(statusCode: nil, urlErrorCode: .networkConnectionLost, isCancelled: false))
        #expect(!DetailLoadPolicy.isRetryable(statusCode: nil, urlErrorCode: .cancelled, isCancelled: false))
        #expect(!DetailLoadPolicy.isRetryable(statusCode: nil, urlErrorCode: .timedOut, isCancelled: true))

        #expect(DetailLoadPolicy.retryDelay(urlErrorCode: .timedOut) == 0)
        #expect(DetailLoadPolicy.retryDelay(urlErrorCode: .networkConnectionLost) == 0.5)
        #expect(DetailLoadPolicy.retryDelay(urlErrorCode: nil) == 0.5)
    }

    @Test("Staggered dual-pane sustained outage stays bounded and terminates cleanly without livelock")
    func staggeredDualPaneOutageTerminatesBounded() {
        var health = RestConnectionHealth()
        var tracker = DetailLoadTracker()
        let visible: Set<String> = ["pane-a", "pane-b"]
        var requestsSent: [String: Int] = ["pane-a": 0, "pane-b": 0]

        // t=0: pane-a starts attempt 0 (20s) on REST gen 1.
        tracker.begin(id: "pane-a", generation: 1, restGeneration: health.generation, now: 0, warm: false)
        requestsSent["pane-a", default: 0] += 1

        // t=10: pane-b starts attempt 0 (20s) on REST gen 1.
        tracker.begin(id: "pane-b", generation: 1, restGeneration: health.generation, now: 10, warm: false)
        requestsSent["pane-b", default: 0] += 1

        // t=20: pane-a times out -> rotates REST gen 1 -> 2.
        // In production, `onRestSessionRotated` plans supersedes synchronously BEFORE pane-a's
        // catch handler calls `advanceAttempt`, and each scheduled Task re-checks `restGeneration < 2`.
        let rot1 = health.recordFailure(generation: 1, code: .timedOut, startedAt: 0, at: 20, critical: true)
        #expect(rot1 == .init(from: 1, to: 2, reason: "critical_timeout"))
        let plans1 = tracker.plansForRotation(visibleSessionIDs: visible, newRestGeneration: 2)
        #expect(plans1 == [
            .init(sessionID: "pane-a", expectedGeneration: 1, nextAttempt: 1, promoteFromWarm: false),
            .init(sessionID: "pane-b", expectedGeneration: 1, nextAttempt: 1, promoteFromWarm: false),
        ])

        // pane-a's catch handler immediately advances to attempt 1 (final attempt, 35s) on REST gen 2.
        let advancedA = tracker.advanceAttempt(id: "pane-a", generation: 1, to: 1, restGeneration: 2, now: 20)
        #expect(advancedA)
        requestsSent["pane-a", default: 0] += 1

        // Scheduled supersede Tasks run on the next turn: pane-a already claimed gen 2 so its plan
        // is skipped (no double-fetch), while pane-b executes at nextAttempt = 1 (final attempt).
        var executed: [String] = []
        for plan in plans1 {
            if let current = tracker.entry(for: plan.sessionID),
               current.generation == plan.expectedGeneration,
               current.restGeneration < 2 {
                executed.append(plan.sessionID)
                tracker.begin(
                    id: plan.sessionID,
                    generation: current.generation + 1,
                    startingAttempt: plan.nextAttempt,
                    restGeneration: 2,
                    now: 20,
                    warm: false
                )
                requestsSent[plan.sessionID, default: 0] += 1
            }
        }
        #expect(executed == ["pane-b"])

        // Even if another rotation occurs at t=40 (e.g. a third request times out), neither pane-a nor pane-b
        // is reset because both are already on their final attempt.
        let rot2 = health.forceRotate(at: 40, reason: "other_timeout")
        #expect(rot2.to == 3)
        let plans2 = tracker.plansForRotation(visibleSessionIDs: visible, newRestGeneration: 3)
        #expect(plans2.isEmpty, "final-attempt loads must not be reset by another rotation")

        // t=55: both final attempts time out -> no further attempts exist, both finish to terminal Retry state.
        #expect(DetailLoadPolicy.timeout(attempt: 2, warm: false) == nil)
        tracker.finish(id: "pane-a", generation: 1)
        tracker.finish(id: "pane-b", generation: 2)
        #expect(tracker.active.isEmpty)
        #expect(requestsSent["pane-a"] == 2)
        #expect(requestsSent["pane-b"] == 2)
    }

    @Test("Per-attempt timestamp prevents app_active from cancelling a freshly started retry")
    func appActiveRespectsPerAttemptTimestamp() {
        var tracker = DetailLoadTracker()
        tracker.begin(id: "s1", generation: 1, restGeneration: 1, now: 100, warm: false)

        // At t=120, attempt 0 times out and advances to attempt 1 (attemptStartedAt resets to 120).
        let advanced = tracker.advanceAttempt(id: "s1", generation: 1, to: 1, restGeneration: 2, now: 120)
        #expect(advanced)

        // At t=121, user returns to the app: elapsed for attempt 1 is 1s (< 10s), so no stall recovery fires.
        let recovery1 = tracker.appActiveRecovery(
            visibleUnloadedIDs: ["s1"],
            failedIDs: [],
            currentRestGeneration: 2,
            now: 121
        )
        #expect(recovery1 == .init(failedToReload: [], retiredPlans: [], stalledSince: nil))

        // At t=135 on attempt 0 (with budget remaining), app_active reports stalledSince = 100.
        var tracker2 = DetailLoadTracker()
        tracker2.begin(id: "s2", generation: 1, restGeneration: 1, now: 100, warm: false)
        let recovery2 = tracker2.appActiveRecovery(
            visibleUnloadedIDs: ["s2", "s-failed"],
            failedIDs: ["s-failed"],
            currentRestGeneration: 1,
            now: 115
        )
        #expect(recovery2 == .init(failedToReload: ["s-failed"], retiredPlans: [], stalledSince: 100))
    }

    @Test("Warm load on retired generation is never joined and promotes to foreground on rotation")
    func warmLoadPromotionAndJoinPolicy() {
        var tracker = DetailLoadTracker()
        tracker.begin(id: "peer-1", generation: 1, restGeneration: 1, now: 500, warm: true)

        #expect(tracker.canJoin(id: "peer-1", currentRestGeneration: 1))
        #expect(!tracker.canJoin(id: "peer-1", currentRestGeneration: 2))

        let plans = tracker.plansForRotation(visibleSessionIDs: ["peer-1"], newRestGeneration: 2)
        #expect(plans == [.init(sessionID: "peer-1", expectedGeneration: 1, nextAttempt: 0, promoteFromWarm: true)])
    }

    @Test("Unexpected URLSession cancellation on an active uncancelled task surfaces failure instead of stalling")
    func cancellationHandlingDistinguishesDeliberateVsUnexpected() {
        #expect(DetailLoadTracker.shouldIgnoreCancellation(taskCancelled: true, generationMatches: true))
        #expect(DetailLoadTracker.shouldIgnoreCancellation(taskCancelled: false, generationMatches: false))
        #expect(!DetailLoadTracker.shouldIgnoreCancellation(taskCancelled: false, generationMatches: true))
    }
}
