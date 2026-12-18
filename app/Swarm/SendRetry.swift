import Foundation

/// Retry policy and duplicate-delivery guard for outgoing chat messages across transient
/// runner hot-restarts (~12s window) and brief network drops.
enum SendRetry {
    /// Backoff delays (seconds) after each retryable failure before surfacing manual Retry.
    /// Total backoff = 12.5s; combined with request RTTs this covers ~14–18s runner restart windows.
    static let backoffSeconds: [Double] = [0.5, 1.0, 2.0, 4.0, 5.0]

    /// HTTP status codes guaranteed safe to retry (runner offline/restarting, tunnel reset, gateway timeout).
    static func isRetryableHTTPStatus(_ code: Int) -> Bool {
        code == 502 || code == 503 || code == 504
    }

    /// Transient `URLError.Code` values that warrant automatic retry.
    static func isRetryableURLErrorCode(_ code: URLError.Code) -> Bool {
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
    static func isRetryable(statusCode: Int?, urlErrorCode: URLError.Code?, isCancelled: Bool) -> Bool {
        if isCancelled { return false }
        if let statusCode { return isRetryableHTTPStatus(statusCode) }
        if let urlErrorCode { return isRetryableURLErrorCode(urlErrorCode) }
        return false
    }

    /// Returns the backoff delay for `attempt` (0-indexed failure count), or `nil` when retries are exhausted.
    static func delay(afterFailure attempt: Int, schedule: [Double] = backoffSeconds) -> Double? {
        guard attempt >= 0, attempt < schedule.count else { return nil }
        return schedule[attempt]
    }
}

/// Pure-logic state machine guarding against duplicate sends across concurrent auto-retries,
/// manual Retry taps, reconnect auto-flushes, Discards, and server SSE echoes.
struct SendQueueGuard: Equatable, Sendable {
    struct Entry: Equatable, Sendable {
        let key: String
        let sessionID: String
        let seq: Int
        var retryable: Bool
    }

    private(set) var inFlight: Set<String> = []
    private(set) var discarded: Set<String> = []
    private(set) var unsent: [String: Entry] = [:]

    /// Registers an outgoing send. Returns `false` if `key` is already in flight or discarded.
    mutating func begin(_ key: String) -> Bool {
        guard !inFlight.contains(key), !discarded.contains(key) else { return false }
        unsent.removeValue(forKey: key)
        inFlight.insert(key)
        return true
    }

    /// True if `key` may perform another retry attempt: still in flight, not discarded, and
    /// its local placeholder still exists in the loaded transcript (not already replaced by a server echo).
    func shouldContinueRetry(_ key: String, localPlaceholderPresent: Bool) -> Bool {
        inFlight.contains(key) && !discarded.contains(key) && localPlaceholderPresent
    }

    mutating func succeed(_ key: String) {
        inFlight.remove(key)
        unsent.removeValue(forKey: key)
        discarded.remove(key)
    }

    /// Moves a failed send into `unsent` unless the user discarded it while in flight.
    @discardableResult
    mutating func fail(_ entry: Entry) -> Bool {
        inFlight.remove(entry.key)
        guard !discarded.contains(entry.key) else {
            discarded.remove(entry.key)
            return false
        }
        unsent[entry.key] = entry
        return true
    }

    /// Marks `key` discarded whether currently in flight or sitting in `unsent`.
    mutating func discard(_ key: String) {
        unsent.removeValue(forKey: key)
        if inFlight.contains(key) {
            discarded.insert(key)
        }
    }

    /// Atomically claims one failed message for manual Retry; returns `nil` if already claimed or in flight.
    mutating func claimForManualRetry(_ key: String) -> Entry? {
        guard !inFlight.contains(key), let entry = unsent.removeValue(forKey: key) else { return nil }
        return entry
    }

    /// Atomically claims all retryable failed messages in FIFO `seq` order for reconnect auto-flush.
    mutating func claimRetryableForReconnect() -> [Entry] {
        let ready = unsent.values
            .filter { $0.retryable && !inFlight.contains($0.key) && !discarded.contains($0.key) }
            .sorted { $0.seq < $1.seq }
        for entry in ready {
            unsent.removeValue(forKey: entry.key)
        }
        return ready
    }
}
