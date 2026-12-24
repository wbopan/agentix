import Foundation

/// Tracks transport health per `URLSession` generation so a wedged single-connection HTTP/2 pool
/// is retired and replaced promptly rather than trapping every REST request until CFNetwork's
/// multi-minute broken-connection heuristic fires.
public struct RestConnectionHealth: Equatable, Sendable {
    public struct Rotation: Equatable, Sendable {
        public let from: Int
        public let to: Int
        public let reason: String

        public init(from: Int, to: Int, reason: String) {
            self.from = from
            self.to = to
            self.reason = reason
        }
    }

    public private(set) var generation: Int
    public private(set) var lastResponseAt: TimeInterval?
    public private(set) var consecutiveTimeouts: Int
    public private(set) var lastRotatedAt: TimeInterval?

    /// Consecutive timeouts without a recent response on this generation before rotating.
    public let failureThreshold: Int
    /// Minimum wall-clock gap between automatic rotations to avoid thrashing during an outage.
    public let minRotateInterval: TimeInterval
    /// A response arriving within this window proves the shared HTTP/2 connection is live now.
    public let recentResponseGrace: TimeInterval
    /// A single critical foreground request timing out after at least this duration with no recent
    /// response rotates immediately so its retry dials a fresh connection.
    public let singleCriticalTimeoutSeconds: TimeInterval

    public init(
        generation: Int = 1,
        failureThreshold: Int = 2,
        minRotateInterval: TimeInterval = 5,
        recentResponseGrace: TimeInterval = 5,
        singleCriticalTimeoutSeconds: TimeInterval = 15
    ) {
        self.generation = generation
        self.failureThreshold = max(1, failureThreshold)
        self.minRotateInterval = max(0, minRotateInterval)
        self.recentResponseGrace = max(0, recentResponseGrace)
        self.singleCriticalTimeoutSeconds = max(1, singleCriticalTimeoutSeconds)
        self.lastResponseAt = nil
        self.consecutiveTimeouts = 0
        self.lastRotatedAt = nil
    }

    /// Transport errors that point to a wedged or broken underlying connection rather than
    /// cancellation, offline state, or application-level HTTP errors.
    public static func isConnectionStallError(_ code: URLError.Code) -> Bool {
        switch code {
        case .timedOut, .networkConnectionLost:
            return true
        default:
            return false
        }
    }

    /// Records that any HTTP response arrived on `sessionGeneration`, proving the connection is live.
    public mutating func recordResponse(generation sessionGeneration: Int, at now: TimeInterval) {
        guard sessionGeneration == generation else { return }
        if let prev = lastResponseAt {
            lastResponseAt = max(prev, now)
        } else {
            lastResponseAt = now
        }
        consecutiveTimeouts = 0
    }

    /// Records a transport failure on `sessionGeneration`. Returns a `Rotation` when the session
    /// should be retired (`finishTasksAndInvalidate`) and replaced with a fresh `URLSession`.
    public mutating func recordFailure(
        generation sessionGeneration: Int,
        code: URLError.Code,
        startedAt: TimeInterval,
        at now: TimeInterval,
        critical: Bool = false
    ) -> Rotation? {
        guard sessionGeneration == generation else { return nil }
        guard Self.isConnectionStallError(code) else { return nil }

        if code == .networkConnectionLost {
            guard canAutoRotate(at: now) else { return nil }
            return performRotation(at: now, reason: "connection_lost")
        }

        // Another request received a response moments ago: the shared HTTP/2 connection is live,
        // so this timeout belongs to one slow endpoint rather than a dead TCP pipe.
        if hasRecentResponse(at: now) {
            return nil
        }

        consecutiveTimeouts += 1
        let elapsed = max(0, now - startedAt)
        let reason: String
        if critical && elapsed >= singleCriticalTimeoutSeconds {
            reason = "critical_timeout"
        } else if consecutiveTimeouts >= failureThreshold {
            reason = "consecutive_timeouts"
        } else {
            return nil
        }

        guard canAutoRotate(at: now) else { return nil }
        return performRotation(at: now, reason: reason)
    }

    /// Rotates when a visible foreground load has been unanswered for `staleAfter` seconds and no
    /// response has arrived recently on the current session (e.g., returning to the app).
    public mutating func rotateIfStalled(
        since startedAt: TimeInterval,
        staleAfter: TimeInterval,
        at now: TimeInterval,
        reason: String = "app_active_stalled"
    ) -> Rotation? {
        guard now - startedAt >= staleAfter else { return nil }
        guard !hasRecentResponse(at: now) else { return nil }
        guard canAutoRotate(at: now) else { return nil }
        return performRotation(at: now, reason: reason)
    }

    /// Forces a fresh session unconditionally (manual Retry or stream restart).
    public mutating func forceRotate(at now: TimeInterval, reason: String) -> Rotation {
        performRotation(at: now, reason: reason)
    }

    private func hasRecentResponse(at now: TimeInterval) -> Bool {
        guard let lastResponseAt else { return false }
        return now - lastResponseAt < recentResponseGrace
    }

    private func canAutoRotate(at now: TimeInterval) -> Bool {
        guard let lastRotatedAt else { return true }
        return now - lastRotatedAt >= minRotateInterval
    }

    private mutating func performRotation(at now: TimeInterval, reason: String) -> Rotation {
        let old = generation
        generation += 1
        lastResponseAt = nil
        consecutiveTimeouts = 0
        lastRotatedAt = now
        return Rotation(from: old, to: generation, reason: reason)
    }
}

/// Timeout and retry budgets for idempotent `GET /v1/sessions/<id>` transcript fetches.
public enum DetailLoadPolicy {
    /// Foreground initial/refresh attempt timeouts (seconds). Attempt 1 fails fast (20s, above
    /// normal cold-load latency and well below the hub's 45s GET relay ceiling), then retries once
    /// on a fresh connection with a 35s budget.
    public static let foregroundTimeouts: [TimeInterval] = [20, 35]
    /// Background prefetch (`warm: true`) gets one bounded attempt and never retries.
    public static let warmTimeout: TimeInterval = 20
    /// Scroll-up pagination (`loadOlder`) gets one fast attempt plus one retry.
    public static let olderTimeouts: [TimeInterval] = [20, 35]
    /// Elapsed load duration (seconds) after which app activation treats an unanswered visible
    /// detail load as stalled and supersedes it on a fresh connection.
    public static let appActiveStaleThreshold: TimeInterval = 10

    public static func timeout(attempt: Int, warm: Bool) -> TimeInterval? {
        if warm { return attempt == 0 ? warmTimeout : nil }
        guard attempt >= 0, attempt < foregroundTimeouts.count else { return nil }
        return foregroundTimeouts[attempt]
    }

    public static func olderTimeout(attempt: Int) -> TimeInterval? {
        guard attempt >= 0, attempt < olderTimeouts.count else { return nil }
        return olderTimeouts[attempt]
    }

    /// Retryable failures for idempotent GET detail loads: transient transport errors and 502/503/504.
    public static func isRetryable(statusCode: Int?, urlErrorCode: URLError.Code?, isCancelled: Bool) -> Bool {
        SendRetry.isRetryable(statusCode: statusCode, urlErrorCode: urlErrorCode, isCancelled: isCancelled)
    }

    /// Delay before the next retry attempt. Timeouts have already waited a full timeout budget and
    /// rotated the session, so they retry immediately.
    public static func retryDelay(urlErrorCode: URLError.Code?) -> TimeInterval {
        urlErrorCode == .timedOut ? 0 : 0.5
    }
}
