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
}
