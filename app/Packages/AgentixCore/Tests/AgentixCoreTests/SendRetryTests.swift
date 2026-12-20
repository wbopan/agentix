// Unit tests for SendRetry backoff classification and SendQueueGuard duplicate-delivery prevention.
// 1. Backoff schedule covers >= 12s runner hot-restart window and terminates cleanly.
import Foundation
import Testing
@testable import AgentixCore

@Suite("Send retry")
@MainActor
struct SendRetryTests {
    @Test("Backoff schedule stays within its total budget")
    func backoffWithinBudget() {
        let total = SendRetry.backoffSeconds.reduce(0, +)
        #expect(total >= 12.0, "backoff total (\(total)s) must cover ~12s runner hot-restart window")
        #expect(SendRetry.delay(afterFailure: 0) == 0.5, "first backoff is 0.5s")
        #expect(SendRetry.delay(afterFailure: 1) == 1.0, "second backoff is 1.0s")
        #expect(SendRetry.delay(afterFailure: 2) == 2.0, "third backoff is 2.0s")
        #expect(SendRetry.delay(afterFailure: 3) == 4.0, "fourth backoff is 4.0s")
        #expect(SendRetry.delay(afterFailure: 4) == 5.0, "fifth backoff is 5.0s")
        #expect(SendRetry.delay(afterFailure: 5) == nil, "backoff stops after schedule exhausted")
        #expect(SendRetry.delay(afterFailure: -1) == nil, "negative attempt returns nil")
    }

    @Test("Retryable vs non-retryable error classification.")
    func retryableVsNonRetryableErrorClassification() {
        for code in [502, 503, 504] {
            #expect(SendRetry.isRetryable(statusCode: code, urlErrorCode: nil, isCancelled: false), "HTTP \(code) must be retryable")
        }
        for code in [400, 401, 403, 404, 409, 413, 422, 500] {
            #expect(!SendRetry.isRetryable(statusCode: code, urlErrorCode: nil, isCancelled: false), "HTTP \(code) must NOT auto-retry")
        }
        for urlCode: URLError.Code in [.notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .timedOut] {
            #expect(SendRetry.isRetryable(statusCode: nil, urlErrorCode: urlCode, isCancelled: false), "URLError \(urlCode.rawValue) must be retryable")
        }
        #expect(!SendRetry.isRetryable(statusCode: nil, urlErrorCode: .cancelled, isCancelled: false), "URLError.cancelled must NOT retry")
        #expect(!SendRetry.isRetryable(statusCode: 503, urlErrorCode: nil, isCancelled: true), "cancelled task must NOT retry even with 503")
        #expect(!SendRetry.isRetryable(statusCode: nil, urlErrorCode: .badURL, isCancelled: false), "badURL must NOT retry")
        #expect(!SendRetry.isRetryable(statusCode: nil, urlErrorCode: nil, isCancelled: false), "unknown error must NOT retry")
    }

    @Test("Duplicate-delivery prevention across in-flight retries, server echo, discard, manual retry, and reconnect…")
    func duplicateDeliveryPreventionAcrossInFlightRetries() {
        var g = SendQueueGuard()
        #expect(g.begin("local1") == true, "first begin succeeds")
        #expect(g.begin("local1") == false, "duplicate begin while in-flight is rejected")
        #expect(g.shouldContinueRetry("local1", localPlaceholderPresent: true), "in-flight with placeholder continues retrying")
        #expect(!g.shouldContinueRetry("local1", localPlaceholderPresent: false), "missing placeholder (server echo matched) aborts retry")

        // Discard while in flight: aborts retries and prevents re-entering unsent on failure.
        g.discard("local1")
        #expect(!g.shouldContinueRetry("local1", localPlaceholderPresent: true), "discarded in-flight send aborts retry")
        #expect(g.fail(.init(key: "local1", sessionID: "s1", seq: 1, retryable: true)) == false, "discarded send does not re-enter unsent")
        #expect(g.unsent["local1"] == nil, "discarded send is absent from unsent")

        // Exhausted retries land in unsent; manual Retry atomically claims so reconnect flush cannot double-send.
        #expect(g.begin("local2") == true, "begin local2")
        #expect(g.begin("local3") == true, "begin local3")
        #expect(g.begin("local4") == true, "begin local4")
        #expect(g.fail(.init(key: "local4", sessionID: "s1", seq: 4, retryable: true)) == true, "local4 enters unsent")
        #expect(g.fail(.init(key: "local2", sessionID: "s1", seq: 2, retryable: true)) == true, "local2 enters unsent")
        #expect(g.fail(.init(key: "local3", sessionID: "s1", seq: 3, retryable: false)) == true, "local3 enters unsent (non-retryable)")

        let manual = g.claimForManualRetry("local2")
        #expect(manual?.key == "local2", "manual Retry claims local2")
        #expect(g.claimForManualRetry("local2") == nil, "second manual Retry claim is rejected (no duplicate send)")

        // Reconnect flush claims only remaining retryable entries in FIFO seq order, skipping non-retryable local3.
        #expect(g.begin("local5") == true, "begin local5")
        #expect(g.fail(.init(key: "local5", sessionID: "s1", seq: 5, retryable: true)) == true, "local5 enters unsent")
        let flush = g.claimRetryableForReconnect()
        #expect(flush.map(\.key) == ["local4", "local5"], "reconnect flush returns retryable entries in strict FIFO order")
        #expect(g.claimRetryableForReconnect().isEmpty, "second reconnect flush returns empty (no duplicate flush)")
        #expect(g.unsent["local3"] != nil, "non-retryable entry stays in unsent for manual Retry only")

        // Succeed clears all tracking state cleanly.
        #expect(g.begin("local4") == true, "re-begin claimed local4")
        g.succeed("local4")
        #expect(!g.inFlight.contains("local4") && g.unsent["local4"] == nil, "succeed clears tracking state")
    }

    @Test("Wall-clock retry ceiling blocks stale background-wake retries and demotes stale reconnect flushes")
    func wallClockCeilingAndClientMsgIDPreservation() {
        #expect(SendRetry.maxAutoRetryAgeSeconds == 60.0)
        #expect(SendRetry.withinAutoRetryWindow(elapsedSeconds: 0))
        #expect(SendRetry.withinAutoRetryWindow(elapsedSeconds: 59.9))
        #expect(!SendRetry.withinAutoRetryWindow(elapsedSeconds: 60.0))
        #expect(!SendRetry.withinAutoRetryWindow(elapsedSeconds: -1.0))

        // Fresh send stays within ceiling; attempt whose backoff would reach or cross 60s stops cleanly.
        #expect(SendRetry.delay(afterFailure: 0, elapsedSeconds: 10.0) == 0.5)
        #expect(SendRetry.delay(afterFailure: 4, elapsedSeconds: 54.9) == 5.0)
        #expect(SendRetry.delay(afterFailure: 4, elapsedSeconds: 55.0) == nil, "55s + 5s reaches 60s ceiling")
        #expect(SendRetry.delay(afterFailure: 3, elapsedSeconds: 58.0) == nil, "58s + 4s exceeds 60s ceiling")
        #expect(SendRetry.delay(afterFailure: 0, elapsedSeconds: 60.0) == nil, "60s elapsed stops auto-retry")
        #expect(SendRetry.delay(afterFailure: 0, elapsedSeconds: 8337.3) == nil, "2h19m background wake must never auto-retry")

        // SendQueueGuard preserves clientMsgID and demotes stale unsent entries out of reconnect auto-flush.
        var g = SendQueueGuard()
        let t0: TimeInterval = 1_800_000_000
        let began10 = g.begin("local10")
        let began11 = g.begin("local11")
        #expect(began10)
        #expect(began11)
        let failed10 = g.fail(.init(key: "local10", sessionID: "s-old", seq: 10, retryable: true, clientMsgID: "cid-stale", startedAt: t0))
        let failed11 = g.fail(.init(key: "local11", sessionID: "s-cur", seq: 11, retryable: true, clientMsgID: "cid-fresh", startedAt: t0 + 100))
        #expect(failed10)
        #expect(failed11)

        // At t0 + 120: local10 is 120s old (stale -> demoted to manual-only), local11 is 20s old (flushed).
        let flushed = g.claimRetryableForReconnect(now: t0 + 120)
        #expect(flushed.map(\.key) == ["local11"])
        #expect(flushed.first?.clientMsgID == "cid-fresh", "reconnect auto-flush preserves clientMsgID")
        #expect(g.unsent["local10"]?.retryable == false, "stale entry is demoted to manual-retry-only")
        let secondFlush = g.claimRetryableForReconnect(now: t0 + 121)
        #expect(secondFlush.isEmpty, "subsequent reconnect does not flush demoted entry")

        // Explicit manual retry still claims local10 and preserves the original clientMsgID for hub deduplication.
        let manual = g.claimForManualRetry("local10")
        #expect(manual?.clientMsgID == "cid-stale")
        #expect(g.unsent["local10"] == nil)
    }
}
