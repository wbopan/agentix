import Foundation

/// Retry policy and duplicate-delivery guard for outgoing chat messages across transient
/// runner hot-restarts (~12s window) and brief network drops.
public enum SendRetry {
    /// Backoff delays (seconds) after each retryable failure before surfacing manual Retry.
    /// Total backoff = 12.5s; combined with request RTTs this covers ~14–18s runner restart windows.
    public static let backoffSeconds: [Double] = [0.5, 1.0, 2.0, 4.0, 5.0]

    /// Maximum wall-clock age (seconds) from initial dispatch before automatic retries and
    /// reconnect auto-flushes stop. Prevents a suspended app waking hours later from silently
    /// replaying a stale in-flight request.
    public static let maxAutoRetryAgeSeconds: Double = 60.0

    /// HTTP status codes guaranteed safe to retry (runner offline/restarting, tunnel reset, gateway timeout).
    public static func isRetryableHTTPStatus(_ code: Int) -> Bool {
        code == 502 || code == 503 || code == 504
    }

    /// Transient `URLError.Code` values that warrant automatic retry.
    public static func isRetryableURLErrorCode(_ code: URLError.Code) -> Bool {
        switch code {
        case .notConnectedToInternet,
             .networkConnectionLost,
             .cannotConnectToHost,
             .cannotFindHost,
             .dnsLookupFailed,
             .timedOut,
             .internationalRoamingOff,
             .dataNotAllowed:
            return true
        default:
            return false
        }
    }

    /// Classifies a send failure as retryable vs terminal (never retries 4xx, 500, or cancellations).
    public static func isRetryable(statusCode: Int?, urlErrorCode: URLError.Code?, isCancelled: Bool) -> Bool {
        if isCancelled { return false }
        if let statusCode { return isRetryableHTTPStatus(statusCode) }
        if let urlErrorCode { return isRetryableURLErrorCode(urlErrorCode) }
        return false
    }

    /// True while a send is still fresh enough for automatic retry or reconnect auto-flush.
    public static func withinAutoRetryWindow(
        elapsedSeconds: Double,
        maxAgeSeconds: Double = maxAutoRetryAgeSeconds
    ) -> Bool {
        elapsedSeconds >= 0 && elapsedSeconds < maxAgeSeconds
    }

    /// Returns the backoff delay for `attempt` (0-indexed failure count), or `nil` when retries are
    /// exhausted or the send has exceeded `maxAgeSeconds` of wall-clock time.
    public static func delay(
        afterFailure attempt: Int,
        elapsedSeconds: Double = 0,
        schedule: [Double] = backoffSeconds,
        maxAgeSeconds: Double = maxAutoRetryAgeSeconds
    ) -> Double? {
        guard attempt >= 0, attempt < schedule.count else { return nil }
        guard withinAutoRetryWindow(elapsedSeconds: elapsedSeconds, maxAgeSeconds: maxAgeSeconds) else { return nil }
        let wait = schedule[attempt]
        guard elapsedSeconds + wait <= maxAgeSeconds else { return nil }
        return wait
    }
}

/// Pure-logic state machine guarding against duplicate sends across concurrent auto-retries,
/// manual Retry taps, reconnect auto-flushes, Discards, and server SSE echoes.
public struct SendQueueGuard: Equatable, Sendable {
    public struct Entry: Equatable, Sendable {
        public let key: String
        public let sessionID: String
        public let seq: Int
        public var retryable: Bool
        public let clientMsgID: String
        public let startedAt: TimeInterval?

        public init(
            key: String,
            sessionID: String,
            seq: Int,
            retryable: Bool,
            clientMsgID: String = "",
            startedAt: TimeInterval? = nil
        ) {
            self.key = key
            self.sessionID = sessionID
            self.seq = seq
            self.retryable = retryable
            self.clientMsgID = clientMsgID
            self.startedAt = startedAt
        }
    }

    public private(set) var inFlight: Set<String> = []
    public private(set) var discarded: Set<String> = []
    public private(set) var unsent: [String: Entry] = [:]

    /// Registers an outgoing send. Returns `false` if `key` is already in flight or discarded.
    public mutating func begin(_ key: String) -> Bool {
        guard !inFlight.contains(key), !discarded.contains(key) else { return false }
        unsent.removeValue(forKey: key)
        inFlight.insert(key)
        return true
    }

    /// True if `key` may perform another retry attempt: still in flight, not discarded, and
    /// its local placeholder still exists in the loaded transcript (not already replaced by a server echo).
    public func shouldContinueRetry(_ key: String, localPlaceholderPresent: Bool) -> Bool {
        inFlight.contains(key) && !discarded.contains(key) && localPlaceholderPresent
    }

    public mutating func succeed(_ key: String) {
        inFlight.remove(key)
        unsent.removeValue(forKey: key)
        discarded.remove(key)
    }

    /// Moves a failed send into `unsent` unless the user discarded it while in flight.
    @discardableResult
    public mutating func fail(_ entry: Entry) -> Bool {
        inFlight.remove(entry.key)
        guard !discarded.contains(entry.key) else {
            discarded.remove(entry.key)
            return false
        }
        unsent[entry.key] = entry
        return true
    }

    /// Marks `key` discarded whether currently in flight or sitting in `unsent`.
    public mutating func discard(_ key: String) {
        unsent.removeValue(forKey: key)
        if inFlight.contains(key) {
            discarded.insert(key)
        }
    }

    /// Atomically claims one failed message for manual Retry; returns `nil` if already claimed or in flight.
    public mutating func claimForManualRetry(_ key: String) -> Entry? {
        guard !inFlight.contains(key), let entry = unsent.removeValue(forKey: key) else { return nil }
        return entry
    }

    /// Atomically claims all fresh retryable failed messages in FIFO `seq` order for reconnect auto-flush.
    /// Entries older than `maxAgeSeconds` are demoted to manual-retry-only so waking hours later never
    /// silently replays them.
    public mutating func claimRetryableForReconnect(
        now: TimeInterval? = nil,
        maxAgeSeconds: Double = SendRetry.maxAutoRetryAgeSeconds
    ) -> [Entry] {
        var ready: [Entry] = []
        for entry in unsent.values where entry.retryable && !inFlight.contains(entry.key) && !discarded.contains(entry.key) {
            if let now, let startedAt = entry.startedAt,
               !SendRetry.withinAutoRetryWindow(elapsedSeconds: now - startedAt, maxAgeSeconds: maxAgeSeconds) {
                var stale = entry
                stale.retryable = false
                unsent[entry.key] = stale
                continue
            }
            ready.append(entry)
        }
        ready.sort { $0.seq < $1.seq }
        for entry in ready {
            unsent.removeValue(forKey: entry.key)
        }
        return ready
    }

    public init(inFlight: Set<String> = [], discarded: Set<String> = [], unsent: [String: Entry] = [:]) {
        self.inFlight = inFlight
        self.discarded = discarded
        self.unsent = unsent
    }
}
