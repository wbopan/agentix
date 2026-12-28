import Foundation

// MARK: - Agent Detail Trace Turn Layout

public enum TraceEntry: Identifiable, Sendable {
    case event(Item)
    case turn(TraceTurn)

    public var id: String {
        switch self {
        case .event(let it): return "ev-\(it.id)"
        case .turn(let t): return "turn-\(t.id)"
        }
    }
}

public struct TraceTurn: Identifiable, Sendable {
    public let id: String
    public let number: Int
    public let opener: Item?
    public let steps: [Item]
    public let allSteps: [Item]
    public let startTs: Double?
    public let endTs: Double?
    public let isLatest: Bool
    public let isRunning: Bool

    public init(
        id: String,
        number: Int,
        opener: Item?,
        steps: [Item],
        allSteps: [Item],
        startTs: Double?,
        endTs: Double?,
        isLatest: Bool,
        isRunning: Bool
    ) {
        self.id = id
        self.number = number
        self.opener = opener
        self.steps = steps
        self.allSteps = allSteps
        self.startTs = startTs
        self.endTs = endTs
        self.isLatest = isLatest
        self.isRunning = isRunning
    }

    public var isUserTriggered: Bool {
        guard let opener else { return false }
        return opener.kind == "user" || !(opener.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    public var durationSeconds: Double? {
        guard let s = startTs, let e = endTs, e > s else { return nil }
        return e - s
    }
}

public struct TraceLayoutResult: Sendable {
    public let entries: [TraceEntry]
    public let turns: [TraceTurn]
    public let visibleItems: [Item]
    public let pendingItems: [Item]
    public let traceItems: [Item]
    public let turnsByItem: [String: TraceTurn]
    public let turnsByID: [String: TraceTurn]
    public let eventsByID: [String: Item]
    public let itemsByID: [String: Item]
}

public enum TraceLayout {
    /// A turn opener (user message or queued board/wake inbox item) that has not started executing
    /// yet (queued behind a running turn, held/behind an active step, or failed to send). It must
    /// never steal the active turn's `isRunning` / `Thinking…` frontier or hijack `activeRunningItem`.
    public static func isUnstartedPending(_ item: Item) -> Bool {
        if item.kind == "user" {
            return item.queued == true || item.local == "failed" || item.behind == true || item.held == true
        }
        if item.kind == "inbox" || item.kind == "wake" {
            return item.queued == true || item.behind == true || item.held == true
        }
        return false
    }

    /// Sorts transcript items by `ord` and drops live echoes that already have a committed copy.
    public static func orderedItems(from raw: [Item]) -> [Item] {
        let sorted = raw.sorted { $0.ord < $1.ord }
        let committedIDs = Set(sorted.filter { $0.local == nil && $0.live != true }.map(\.id))
        return sorted.filter { item in
            if item.live == true && committedIDs.contains(item.id) { return false }
            return true
        }
    }

    /// Partitions unstarted pending inputs out of the turn stream so the currently executing turn
    /// retains `isLatest`/`isRunning` (and its `Thinking…` frontier), while pending messages render
    /// separately below the active turn.
    public static func build(from raw: [Item], working: Bool) -> TraceLayoutResult {
        let ordered = orderedItems(from: raw)
        var traceItems: [Item] = []
        var pendingItems: [Item] = []
        traceItems.reserveCapacity(ordered.count)
        for item in ordered {
            if isUnstartedPending(item) {
                pendingItems.append(item)
            } else {
                traceItems.append(item)
            }
        }

        var out: [TraceEntry] = []
        var turns: [TraceTurn] = []
        var visibleFlat: [Item] = []
        var turnLookup: [String: TraceTurn] = [:]
        var turnsByID: [String: TraceTurn] = [:]
        var eventsByID: [String: Item] = [:]
        var itemsByID: [String: Item] = [:]
        for item in pendingItems {
            itemsByID[item.id] = item
        }
        var curOpener: Item? = nil
        var curSteps: [Item] = []
        var turnNumber = 0

        func flush(isLatest: Bool) {
            var allInTurn: [Item] = []
            if let op = curOpener { allInTurn.append(op) }
            allInTurn.append(contentsOf: curSteps)
            guard !allInTurn.isEmpty else {
                curOpener = nil
                curSteps = []
                return
            }
            turnNumber += 1
            let turnID = curOpener?.id ?? allInTurn.first?.id ?? "turn-\(turnNumber)"
            let times = allInTurn.compactMap(\.ts).filter { $0 > 0 }
            let turn = TraceTurn(
                id: turnID,
                number: turnNumber,
                opener: curOpener,
                steps: allInTurn,
                allSteps: allInTurn,
                startTs: times.min(),
                endTs: times.max(),
                isLatest: isLatest,
                isRunning: isLatest && working
            )
            out.append(.turn(turn))
            turns.append(turn)
            turnsByID[turn.id] = turn
            visibleFlat.append(contentsOf: allInTurn)
            for it in allInTurn {
                turnLookup[it.id] = turn
                itemsByID[it.id] = it
            }
            curOpener = nil
            curSteps = []
        }

        for item in traceItems {
            if item.kind == "event" && ["compacted", "recycled", "moved"].contains(item.event ?? "") {
                flush(isLatest: false)
                eventsByID[item.id] = item
                out.append(.event(item))
                continue
            }
            if ["user", "inbox", "wake"].contains(item.kind) {
                if curOpener != nil || !curSteps.isEmpty { flush(isLatest: false) }
                curOpener = item
                continue
            }
            if ["tool", "thought", "agent", "commentary", "error"].contains(item.kind) {
                curSteps.append(item)
            }
        }
        flush(isLatest: true)

        return TraceLayoutResult(
            entries: out,
            turns: turns,
            visibleItems: visibleFlat,
            pendingItems: pendingItems,
            traceItems: traceItems,
            turnsByItem: turnLookup,
            turnsByID: turnsByID,
            eventsByID: eventsByID,
            itemsByID: itemsByID
        )
    }

    /// Selects the currently active execution step for live status/selection, never returning a
    /// queued/unstarted input, live inbox/error item, or a stale thought from a prior turn.
    public static func activeRunningItem(
        in items: [Item],
        working: Bool,
        isWaitingTool: (Item) -> Bool,
        fallbackToThoughtOrCommentary: Bool = false
    ) -> Item? {
        guard working else { return nil }
        let active = orderedItems(from: items).filter { !isUnstartedPending($0) }
        let currentTurnStart = active.lastIndex(where: {
            ["user", "inbox", "wake"].contains($0.kind)
                || ($0.kind == "event" && ["compacted", "recycled", "moved"].contains($0.event ?? ""))
        }).map { active.index(after: $0) } ?? active.startIndex
        let currentTurnSteps = active[currentTurnStart...]

        if let tool = currentTurnSteps.last(where: { $0.kind == "tool" && $0.tool?.running == true && !isWaitingTool($0) }) {
            return tool
        }
        if let liveOutput = currentTurnSteps.last(where: { $0.live == true && ["thought", "commentary", "agent"].contains($0.kind) }) {
            return liveOutput
        }
        if fallbackToThoughtOrCommentary,
           let thought = currentTurnSteps.last(where: { $0.kind == "thought" || $0.kind == "commentary" }) {
            return thought
        }
        return nil
    }
}
