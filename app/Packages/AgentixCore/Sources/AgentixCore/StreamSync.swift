import Foundation

/// Sequence watermarks for `/v1/events` so historical SSE replays never overwrite fresher HTTP
/// snapshots (`refreshList`, `load`) or re-trigger `markRead` / redundant resets.
public struct StreamWatermarks: Equatable, Sendable {
    /// Maximum sequence gap across a reconnect for which we rewind `seq` and replay missed SSE
    /// events instead of refreshing everything over HTTP. Matches `swarmd` `MAX_REPLAY`.
    public static let maxResumeGap = 300
    /// How far before the list's number a reconnect that cannot resume starts the stream, so the changes between
    /// the on-screen snapshots (fetched beside the list, so a little older) and the list are not lost.
    public static let reconnectReplay = 100

    public enum ResetAction: Equatable, Sendable {
        /// Historical reset strictly older than our latest snapshot under the same boot.
        case ignore
        /// Reset under the same monotonic boot: reload off-screen state, keep monotonic watermarks.
        case reloadKeepingWatermarks
        /// New boot or unnumbered reset: clear watermarks and reload.
        case reloadAndResetWatermarks
    }

    public private(set) var listSeq: Int?
    public private(set) var detailSeq: [String: Int] = [:]

    /// Whether a reconnect can cheaply replay missed SSE events from `heldSeq`, rather than
    /// staying at `currentSeq` and refreshing off-screen caches over HTTP.
    public static func canResume(
        heldBoot: String,
        heldSeq: Int,
        loaded: Bool,
        currentBoot: String,
        currentSeq: Int,
        maxGap: Int = maxResumeGap
    ) -> Bool {
        guard loaded, !heldBoot.isEmpty, heldBoot == currentBoot else { return false }
        return currentSeq >= heldSeq && (currentSeq - heldSeq) <= maxGap
    }

    /// Where a reconnect starts the stream once the list came back at `listSeq`: where it stopped when that resumes,
    /// otherwise `reconnectReplay` before the list's number (a first load starts at the list).
    public static func reconnectStart(heldSeq: Int, listSeq: Int, resumed: Bool, loaded: Bool) -> Int {
        if resumed { return heldSeq }
        return loaded ? max(0, listSeq - reconnectReplay) : listSeq
    }

    /// Whether a chat fetched beside the list needs fetching again: its snapshot is older than where the stream
    /// starts, so the stream would not bring what happened in between.
    public func detailBehind(_ id: String, streamFrom: Int) -> Bool {
        (detailSeq[id] ?? 0) < streamFrom
    }

    public mutating func recordList(seq: Int) {
        guard seq > 0 else { return }
        if let prev = listSeq, seq <= prev { return }
        listSeq = seq
    }

    public mutating func recordDetail(_ id: String, seq: Int) {
        guard seq > 0 else { return }
        if let prev = detailSeq[id], seq <= prev { return }
        detailSeq[id] = seq
    }

    public mutating func evictDetail(_ id: String) {
        detailSeq.removeValue(forKey: id)
    }

    public mutating func reset() {
        listSeq = nil
        detailSeq.removeAll()
    }

    /// True if an SSE event at `seq` is newer than the last `refreshList` snapshot (or unnumbered).
    public func shouldApplyToList(seq: Int?) -> Bool {
        guard let seq, let mark = listSeq else { return true }
        return seq > mark
    }

    /// True if an SSE event at `seq` is newer than the loaded `details[id]` snapshot (or unnumbered).
    public func shouldApplyToDetail(_ id: String, seq: Int?) -> Bool {
        guard let seq, let mark = detailSeq[id] else { return true }
        return seq > mark
    }

    /// Checks whether an SSE event should apply to a loaded `details[id]`, and advances its watermark if so.
    public mutating func acceptDetail(_ id: String, seq: Int?) -> Bool {
        guard shouldApplyToDetail(id, seq: seq) else { return false }
        if let seq, seq > 0 {
            detailSeq[id] = max(detailSeq[id] ?? 0, seq)
        }
        return true
    }

    /// Decides how to handle a `reset` SSE event relative to the current boot and snapshot watermark.
    public func shouldHandleReset(
        eventBoot: String?, currentBoot: String, seq: Int?, requestedSince: Int? = nil, replaying: Bool = false
    ) -> ResetAction {
        if let eventBoot, !eventBoot.isEmpty, eventBoot == currentBoot, let seq {
            // A Hub restored under the same boot can have a lower head than our request.
            // Compare against the sent cursor, never against a concurrent list response.
            if let requestedSince, seq < requestedSince { return .reloadAndResetWatermarks }
            // During reconnect the reset replaces missed detail deltas. A fallback
            // sidebar may already be newer, but cannot vouch for those transcripts.
            if !replaying, let mark = listSeq, seq < mark { return .ignore }
            return .reloadKeepingWatermarks
        }
        return .reloadAndResetWatermarks
    }

    public init(listSeq: Int? = nil, detailSeq: [String: Int] = [:]) {
        self.listSeq = listSeq
        self.detailSeq = detailSeq
    }
}

/// Coalescing producer-consumer queue that delivers single live events with zero delay while
/// draining bursts that arrive while the consumer is busy into one batch.
public final class EventBatchQueue<Element: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var pending: [Element] = []
    private var ended = false
    private var terminalError: Error?
    private var waiter: CheckedContinuation<[Element]?, Error>?
    private var onCancel: (@Sendable () -> Void)?

    public init() {}

    deinit {
        cancel()
    }

    public func setOnCancel(_ handler: @escaping @Sendable () -> Void) {
        let alreadyEnded = lock.withLock { () -> Bool in
            if ended { return true }
            onCancel = handler
            return false
        }
        if alreadyEnded { handler() }
    }

    public func push(_ element: Element) {
        let resume: (CheckedContinuation<[Element]?, Error>, [Element])? = lock.withLock {
            if ended { return nil }
            if let w = waiter {
                waiter = nil
                var batch = pending
                pending.removeAll(keepingCapacity: true)
                batch.append(element)
                return (w, batch)
            }
            pending.append(element)
            return nil
        }
        if let (w, batch) = resume {
            w.resume(returning: batch)
        }
    }

    private enum FinishAction {
        case none
        case deliver(CheckedContinuation<[Element]?, Error>, [Element])
        case fail(CheckedContinuation<[Element]?, Error>, Error)
        case end(CheckedContinuation<[Element]?, Error>)
    }

    private enum WaiterAction {
        case parked
        case cancelled
        case batch([Element])
        case fail(Error)
        case end
    }

    public func finish(throwing error: Error? = nil) {
        let action: FinishAction = lock.withLock {
            if ended { return .none }
            ended = true
            terminalError = error
            guard let w = waiter else { return .none }
            waiter = nil
            if !pending.isEmpty {
                let batch = pending
                pending.removeAll()
                return .deliver(w, batch)
            }
            if let err = terminalError {
                terminalError = nil
                return .fail(w, err)
            }
            return .end(w)
        }
        switch action {
        case .none: break
        case .deliver(let w, let batch): w.resume(returning: batch)
        case .fail(let w, let err): w.resume(throwing: err)
        case .end(let w): w.resume(returning: nil)
        }
    }

    public func cancel() {
        let (w, cb): (CheckedContinuation<[Element]?, Error>?, (@Sendable () -> Void)?) = lock.withLock {
            ended = true
            pending.removeAll()
            let w = waiter
            waiter = nil
            let cb = onCancel
            onCancel = nil
            return (w, cb)
        }
        w?.resume(throwing: CancellationError())
        cb?()
    }

    private enum PollResult {
        case batch([Element])
        case ended(Error?)
        case wait
    }

    private func pollImmediate() -> PollResult {
        lock.withLock {
            if !pending.isEmpty {
                let batch = pending
                pending.removeAll(keepingCapacity: true)
                return .batch(batch)
            }
            if ended {
                let err = terminalError
                terminalError = nil
                return .ended(err)
            }
            return .wait
        }
    }

    private func registerWaiter(_ cont: CheckedContinuation<[Element]?, Error>) {
        let action: WaiterAction = lock.withLock {
            if Task.isCancelled { return .cancelled }
            if !pending.isEmpty {
                let batch = pending
                pending.removeAll(keepingCapacity: true)
                return .batch(batch)
            }
            if ended {
                if let err = terminalError {
                    terminalError = nil
                    return .fail(err)
                }
                return .end
            }
            waiter = cont
            return .parked
        }
        switch action {
        case .parked: break
        case .cancelled: cont.resume(throwing: CancellationError())
        case .batch(let batch): cont.resume(returning: batch)
        case .fail(let err): cont.resume(throwing: err)
        case .end: cont.resume(returning: nil)
        }
    }

    public func next() async throws -> [Element]? {
        if Task.isCancelled {
            cancel()
            throw CancellationError()
        }
        switch pollImmediate() {
        case .batch(let batch):
            return batch
        case .ended(let err):
            if let err { throw err }
            return nil
        case .wait:
            break
        }

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                registerWaiter(cont)
            }
        } onCancel: {
            self.cancel()
        }
    }
}

/// AsyncSequence wrapper around `EventBatchQueue` so `for try await batch in...` consumes batches
/// directly without an extra unbounded `AsyncThrowingStream` buffer.
public struct EventBatchStream<Item: Sendable>: AsyncSequence, Sendable {
    public typealias Element = [Item]
    public let queue: EventBatchQueue<Item>

    public struct AsyncIterator: AsyncIteratorProtocol {
        public let queue: EventBatchQueue<Item>
        public mutating func next() async throws -> [Item]? {
            try await queue.next()
        }

        public init(queue: EventBatchQueue<Item>) {
            self.queue = queue
        }
    }

    public func makeAsyncIterator() -> AsyncIterator {
        AsyncIterator(queue: queue)
    }

    public init(queue: EventBatchQueue<Item>) {
        self.queue = queue
    }
}

extension Array where Element == ServerEvent {
    /// An older read must run before a newer alert in the same burst. Delivery
    /// metadata and ephemeral notifications do not invalidate a replay snapshot.
    public func applyInOrder(notification: (ServerEvent) -> Void, update: (ServerEvent) -> Void) -> Bool {
        var changed = false
        for event in self {
            switch event.type {
            case "notification_mode", "local_notification": notification(event)
            case "caught_up": continue
            default:
                changed = true
                update(event)
            }
        }
        return changed
    }
}
