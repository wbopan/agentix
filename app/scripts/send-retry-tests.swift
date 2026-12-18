// Unit tests for SendRetry backoff classification and SendQueueGuard duplicate-delivery prevention.
// Run by scripts/agent-state-check.js, which compiles this with Swarm/SendRetry.swift.
import Foundation

nonisolated(unsafe) var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

// 1. Backoff schedule covers >= 12s runner hot-restart window and terminates cleanly.
do {
    let total = SendRetry.backoffSeconds.reduce(0, +)
    check(total >= 12.0, "backoff total (\(total)s) must cover ~12s runner hot-restart window")
    check(SendRetry.delay(afterFailure: 0) == 0.5, "first backoff is 0.5s")
    check(SendRetry.delay(afterFailure: 1) == 1.0, "second backoff is 1.0s")
    check(SendRetry.delay(afterFailure: 2) == 2.0, "third backoff is 2.0s")
    check(SendRetry.delay(afterFailure: 3) == 4.0, "fourth backoff is 4.0s")
    check(SendRetry.delay(afterFailure: 4) == 5.0, "fifth backoff is 5.0s")
    check(SendRetry.delay(afterFailure: 5) == nil, "backoff stops after schedule exhausted")
    check(SendRetry.delay(afterFailure: -1) == nil, "negative attempt returns nil")
}

// 2. Retryable vs non-retryable error classification.
do {
    for code in [502, 503, 504] {
        check(SendRetry.isRetryable(statusCode: code, urlErrorCode: nil, isCancelled: false), "HTTP \(code) must be retryable")
    }
    for code in [400, 401, 403, 404, 409, 413, 422, 500] {
        check(!SendRetry.isRetryable(statusCode: code, urlErrorCode: nil, isCancelled: false), "HTTP \(code) must NOT auto-retry")
    }
    for urlCode: URLError.Code in [.notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .timedOut] {
        check(SendRetry.isRetryable(statusCode: nil, urlErrorCode: urlCode, isCancelled: false), "URLError \(urlCode.rawValue) must be retryable")
    }
    check(!SendRetry.isRetryable(statusCode: nil, urlErrorCode: .cancelled, isCancelled: false), "URLError.cancelled must NOT retry")
    check(!SendRetry.isRetryable(statusCode: 503, urlErrorCode: nil, isCancelled: true), "cancelled task must NOT retry even with 503")
    check(!SendRetry.isRetryable(statusCode: nil, urlErrorCode: .badURL, isCancelled: false), "badURL must NOT retry")
    check(!SendRetry.isRetryable(statusCode: nil, urlErrorCode: nil, isCancelled: false), "unknown error must NOT retry")
}

// 3. Duplicate-delivery prevention across in-flight retries, server echo, discard, manual retry, and reconnect flush.
do {
    var g = SendQueueGuard()
    check(g.begin("local1"), "first begin succeeds")
    check(!g.begin("local1"), "duplicate begin while in-flight is rejected")
    check(g.shouldContinueRetry("local1", localPlaceholderPresent: true), "in-flight with placeholder continues retrying")
    check(!g.shouldContinueRetry("local1", localPlaceholderPresent: false), "missing placeholder (server echo matched) aborts retry")

    // Discard while in flight: aborts retries and prevents re-entering unsent on failure.
    g.discard("local1")
    check(!g.shouldContinueRetry("local1", localPlaceholderPresent: true), "discarded in-flight send aborts retry")
    check(!g.fail(.init(key: "local1", sessionID: "s1", seq: 1, retryable: true)), "discarded send does not re-enter unsent")
    check(g.unsent["local1"] == nil, "discarded send is absent from unsent")

    // Exhausted retries land in unsent; manual Retry atomically claims so reconnect flush cannot double-send.
    check(g.begin("local2"), "begin local2")
    check(g.begin("local3"), "begin local3")
    check(g.begin("local4"), "begin local4")
    check(g.fail(.init(key: "local4", sessionID: "s1", seq: 4, retryable: true)), "local4 enters unsent")
    check(g.fail(.init(key: "local2", sessionID: "s1", seq: 2, retryable: true)), "local2 enters unsent")
    check(g.fail(.init(key: "local3", sessionID: "s1", seq: 3, retryable: false)), "local3 enters unsent (non-retryable)")

    let manual = g.claimForManualRetry("local2")
    check(manual?.key == "local2", "manual Retry claims local2")
    check(g.claimForManualRetry("local2") == nil, "second manual Retry claim is rejected (no duplicate send)")

    // Reconnect flush claims only remaining retryable entries in FIFO seq order, skipping non-retryable local3.
    check(g.begin("local5"), "begin local5")
    check(g.fail(.init(key: "local5", sessionID: "s1", seq: 5, retryable: true)), "local5 enters unsent")
    let flush = g.claimRetryableForReconnect()
    check(flush.map(\.key) == ["local4", "local5"], "reconnect flush returns retryable entries in strict FIFO order")
    check(g.claimRetryableForReconnect().isEmpty, "second reconnect flush returns empty (no duplicate flush)")
    check(g.unsent["local3"] != nil, "non-retryable entry stays in unsent for manual Retry only")

    // Succeed clears all tracking state cleanly.
    check(g.begin("local4"), "re-begin claimed local4")
    g.succeed("local4")
    check(!g.inFlight.contains("local4") && g.unsent["local4"] == nil, "succeed clears tracking state")
}

if failures > 0 {
    print("send-retry tests: \(failures) FAILED")
    exit(1)
}
print("send-retry tests: PASSED")
