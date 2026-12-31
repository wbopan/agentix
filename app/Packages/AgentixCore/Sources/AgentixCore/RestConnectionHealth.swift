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
    // A short first page still covers the initial visible window. Keep the larger
    // overlap when reconciling a stale cache or opening on an unread/decision.
    public static func pageLimit(cached: Bool, unread: Bool, waiting: Bool) -> Int {
        cached || unread || waiting ? 80 : 20
    }

    /// Foreground initial/refresh attempt timeouts (seconds). Attempt 1 fails fast (20s, above
    /// normal cold-load latency and well below the hub's 45s GET relay ceiling), then retries once
    /// on a fresh connection with a 35s budget.
    public static let foregroundTimeouts: [TimeInterval] = [20, 35]
    /// Background prefetch (`warm: true`) gets one bounded attempt and never retries.
    public static let warmTimeout: TimeInterval = 20
    /// Scroll-up pagination (`loadOlder`) gets one fast attempt plus one retry.
    public static let olderTimeouts: [TimeInterval] = [20, 35]
    /// Elapsed attempt duration (seconds) after which app activation treats an unanswered visible
    /// detail load as stalled and rotates a silent connection.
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

/// Tracks per-session logical detail loads across retries, REST session rotations, warm-to-foreground
/// promotions, and app-activation recovery.
///
/// Binding the retry budget to the logical load prevents staggered dual-pane timeouts from resetting
/// each other's attempt counters in a sustained REST outage.
public struct DetailLoadTracker: Equatable, Sendable {
    public struct Entry: Equatable, Sendable {
        public let generation: Int
        public var attempt: Int
        public let maxAttempts: Int
        public var restGeneration: Int
        public var attemptStartedAt: TimeInterval
        public let isWarm: Bool

        public init(
            generation: Int,
            attempt: Int,
            maxAttempts: Int,
            restGeneration: Int,
            attemptStartedAt: TimeInterval,
            isWarm: Bool
        ) {
            self.generation = generation
            self.attempt = attempt
            self.maxAttempts = maxAttempts
            self.restGeneration = restGeneration
            self.attemptStartedAt = attemptStartedAt
            self.isWarm = isWarm
        }
    }

    public struct SupersedePlan: Equatable, Sendable {
        public let sessionID: String
        public let expectedGeneration: Int
        public let nextAttempt: Int
        public let promoteFromWarm: Bool

        public init(
            sessionID: String,
            expectedGeneration: Int,
            nextAttempt: Int,
            promoteFromWarm: Bool
        ) {
            self.sessionID = sessionID
            self.expectedGeneration = expectedGeneration
            self.nextAttempt = nextAttempt
            self.promoteFromWarm = promoteFromWarm
        }
    }

    public struct AppActiveRecovery: Equatable, Sendable {
        public let failedToReload: [String]
        public let retiredPlans: [SupersedePlan]
        public let stalledSince: TimeInterval?

        public init(
            failedToReload: [String],
            retiredPlans: [SupersedePlan],
            stalledSince: TimeInterval?
        ) {
            self.failedToReload = failedToReload
            self.retiredPlans = retiredPlans
            self.stalledSince = stalledSince
        }
    }

    public private(set) var active: [String: Entry] = [:]

    public init() {}

    public func entry(for id: String) -> Entry? { active[id] }

    /// Registers a new load task for `id` with its starting attempt index and retry budget.
    @discardableResult
    public mutating func begin(
        id: String,
        generation: Int,
        startingAttempt: Int = 0,
        restGeneration: Int,
        now: TimeInterval,
        warm: Bool
    ) -> Entry {
        let maxAttempts = warm ? 1 : DetailLoadPolicy.foregroundTimeouts.count
        let clamped = max(0, min(startingAttempt, max(0, maxAttempts - 1)))
        let entry = Entry(
            generation: generation,
            attempt: clamped,
            maxAttempts: maxAttempts,
            restGeneration: restGeneration,
            attemptStartedAt: now,
            isWarm: warm
        )
        active[id] = entry
        return entry
    }

    /// Advances an active load to its next retry attempt, resetting `attemptStartedAt` and
    /// claiming the latest `restGeneration` so rotation callbacks do not double-fetch it.
    @discardableResult
    public mutating func advanceAttempt(
        id: String,
        generation: Int,
        to nextAttempt: Int,
        restGeneration: Int,
        now: TimeInterval
    ) -> Bool {
        guard var current = active[id], current.generation == generation else { return false }
        guard nextAttempt >= 0, nextAttempt < current.maxAttempts else { return false }
        current.attempt = nextAttempt
        current.restGeneration = restGeneration
        current.attemptStartedAt = now
        active[id] = current
        return true
    }

    /// Removes the active entry if it still belongs to `generation`.
    public mutating func finish(id: String, generation: Int) {
        if active[id]?.generation == generation {
            active.removeValue(forKey: id)
        }
    }

    /// True if a non-forced caller may join the active load rather than superseding it.
    /// Tasks running on a retired REST `URLSession` generation are never joined.
    public func canJoin(id: String, currentRestGeneration: Int) -> Bool {
        guard let current = active[id] else { return false }
        return current.restGeneration >= currentRestGeneration
    }

    /// Plans which visible active loads should be superseded after `restSession` rotated to
    /// `newRestGeneration`. Consumes one attempt from each foreground load's budget; loads already
    /// on their final attempt are left to finish or surface Retry cleanly.
    public func plansForRotation(
        visibleSessionIDs: Set<String>,
        newRestGeneration: Int
    ) -> [SupersedePlan] {
        var plans: [SupersedePlan] = []
        for id in visibleSessionIDs.sorted() {
            guard let current = active[id], current.restGeneration < newRestGeneration else { continue }
            if let plan = supersedePlan(for: id, entry: current) {
                plans.append(plan)
            }
        }
        return plans
    }

    /// Plans recovery for visible unloaded sessions when the app becomes active.
    /// Never cancels an in-flight attempt newer than `staleAfter` or running on a live connection.
    public func appActiveRecovery(
        visibleUnloadedIDs: Set<String>,
        failedIDs: Set<String>,
        currentRestGeneration: Int,
        staleAfter: TimeInterval = DetailLoadPolicy.appActiveStaleThreshold,
        now: TimeInterval
    ) -> AppActiveRecovery {
        var failedToReload: [String] = []
        var retiredPlans: [SupersedePlan] = []
        var stalledSince: TimeInterval?

        for id in visibleUnloadedIDs.sorted() {
            if let current = active[id] {
                if current.restGeneration < currentRestGeneration {
                    if let plan = supersedePlan(for: id, entry: current) {
                        retiredPlans.append(plan)
                    }
                } else if now - current.attemptStartedAt >= staleAfter {
                    if supersedePlan(for: id, entry: current) != nil {
                        stalledSince = stalledSince.map { min($0, current.attemptStartedAt) } ?? current.attemptStartedAt
                    }
                }
            } else if failedIDs.contains(id) {
                failedToReload.append(id)
            }
        }
        return AppActiveRecovery(
            failedToReload: failedToReload,
            retiredPlans: retiredPlans,
            stalledSince: stalledSince
        )
    }

    /// True when a thrown error should exit silently instead of surfacing `failed[id]`.
    /// Prevents unexpected `URLSession` `-999` errors on an active uncancelled task from stranding
    /// the UI on a spinner with no running task.
    public static func shouldIgnoreCancellation(taskCancelled: Bool, generationMatches: Bool) -> Bool {
        taskCancelled || !generationMatches
    }

    private func supersedePlan(for id: String, entry: Entry) -> SupersedePlan? {
        if entry.isWarm {
            return SupersedePlan(
                sessionID: id,
                expectedGeneration: entry.generation,
                nextAttempt: 0,
                promoteFromWarm: true
            )
        }
        let next = entry.attempt + 1
        guard next < entry.maxAttempts else { return nil }
        return SupersedePlan(
            sessionID: id,
            expectedGeneration: entry.generation,
            nextAttempt: next,
            promoteFromWarm: false
        )
    }
}
