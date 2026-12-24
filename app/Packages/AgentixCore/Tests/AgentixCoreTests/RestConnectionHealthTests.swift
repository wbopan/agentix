import Foundation
import Testing
@testable import AgentixCore

@Suite("REST connection health and detail load policy")
@MainActor
struct RestConnectionHealthTests {
    @Test("Consecutive timeouts on a silent HTTP/2 connection rotate once and ignore retired-generation failures")
    func consecutiveTimeoutsRotateOnce() {
        var h = RestConnectionHealth()
        let t0: TimeInterval = 1_798_103_893 // last response on stalled connection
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
        #expect(h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 - 18, at: t0 + 2, critical: true) == nil)
        #expect(h.recordFailure(generation: 1, code: .timedOut, startedAt: t0 - 58, at: t0 + 3, critical: false) == nil)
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
            #expect(h.recordFailure(generation: 1, code: code, startedAt: 100, at: 130, critical: true) == nil)
        }
        #expect(h.generation == 1)
        #expect(h.consecutiveTimeouts == 0)
    }

    @Test("App-active stall check rotates only when load is stale and connection is silent")
    func rotateIfStalledBehavior() {
        var h = RestConnectionHealth()
        let loadStart: TimeInterval = 4_000

        // Below threshold: no rotation.
        #expect(h.rotateIfStalled(since: loadStart, staleAfter: 10, at: loadStart + 5) == nil)

        // Past threshold, but another response arrived 2s ago: connection is alive, no rotation.
        h.recordResponse(generation: 1, at: loadStart + 18)
        #expect(h.rotateIfStalled(since: loadStart, staleAfter: 10, at: loadStart + 20) == nil)

        // Past threshold and 38s since last response (exact Connection 53 app_active window): rotates.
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
}
