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

public enum TraceFilter: String, CaseIterable, Sendable {
    case all = "All", errors = "Errors", edits = "Edits", commands = "Commands", board = "Board"

    public static func isError(_ item: Item) -> Bool {
        item.kind == "error" || item.local == "failed" || item.tool?.status == "failed"
            || (item.tool?.exit ?? 0) != 0
    }

    public static func isExploration(_ item: Item) -> Bool {
        guard item.kind == "tool", item.live != true, item.local == nil,
              let tool = item.tool, tool.status == "done", !isError(item),
              tool.command == nil, tool.post == nil, tool.msg == nil else { return false }
        // Match known read operations exactly. A third-party tool ending in "read" is not proof.
        switch tool.name?.lowercased() {
        case "read_file", "read", "view_file", "grep", "grep_search", "glob", "list_files",
             "list_dir", "find_by_name", "search_web", "toolsearch": return true
        default: return false
        }
    }

    public func matches(_ item: Item, query: String = "") -> Bool {
        switch self {
        case .all: break
        case .errors: guard Self.isError(item) else { return false }
        default: guard item.kind == "tool", Self.category(item) == self else { return false }
        }
        guard !query.isEmpty else { return true }
        let t = item.tool
        return [item.body, item.sender, item.title, item.channel, item.cite, t?.name, t?.command,
                t?.cwd, t?.summary, t?.detail, t?.post, t?.args, t?.output].contains {
            $0?.localizedCaseInsensitiveContains(query) == true
        }
    }

    public static func category(_ item: Item) -> Self? {
        let raw = TraceWireProperties.rawToolName(for: item)
        let key = TraceWireProperties.stripMcpPrefix(raw).lowercased()
        switch key {
        case "edit", "edit_file", "multiedit", "apply_patch", "write", "write_file", "replace_file_content": return .edits
        case "run_command", "bash", "exec", "exec_command", "shell", "shell_command", "node_exec", "container_exec": return .commands
        case "post", "post_message", "send_message", "user_message", "spawn", "swarm", "invoke_subagent",
             "read_board", "update_message", "subscribe", "no_reply_needed", "request_decision", "post_widget": return .board
        default: return raw.hasPrefix("mcp__agentix__") ? .board : nil
        }
    }
}

/// The runner counts model calls separately from transcript rows. Its error dots aggregate
/// one UTC minute each and may overlap the loaded transcript or lag the live tail.
public struct TraceActivity: Sendable {
    public let bars: [Double]
    public let calls: [Int]?
    public let errors: [Int: Int]
    public let firstError: [Int: Double]

    /// A marker never sends the reader to the wrong turn when older history is not loaded.
    public static func target(in items: [Item], range: Range<Double>, near: Double, errorsOnly: Bool) -> Item? {
        var best: Item?
        var distance = Double.infinity
        for item in items {
            guard let ts = item.ts, range.contains(ts), item.local == nil,
                  !TraceLayout.isUnstartedPending(item), item.kind != "event",
                  !errorsOnly || TraceFilter.isError(item) else { continue }
            let delta = abs(ts - near)
            if delta < distance {
                best = item
                distance = delta
            }
        }
        return best
    }

    public init(start: Double, seconds: Double, spend: [Double], calls: [Int]?,
                dots: [SessionInfo.Timeline72h.CallDot], items: [Item]) {
        let counts = calls.flatMap { !$0.isEmpty && (spend.isEmpty || $0.count == spend.count) ? $0 : nil }
        self.calls = counts
        let values = counts?.map(Double.init) ?? spend
        bars = values
        var minutes: [Double: (time: Double, count: Int)] = [:]
        var seen = Set<String>()
        for item in items where TraceFilter.isError(item) && item.local == nil {
            guard let ts = item.ts, ts.isFinite, seen.insert(item.id).inserted else { continue }
            let key = floor(ts / 60)
            let existing = minutes[key]
            minutes[key] = (min(existing?.time ?? ts, ts), (existing?.count ?? 0) + 1)
        }
        for dot in dots where dot.cat == "error" && dot.n > 0 && dot.ts.isFinite {
            let key = floor(dot.ts / 60)
            let existing = minutes[key]
            minutes[key] = (existing?.time ?? dot.ts, max(existing?.count ?? 0, dot.n))
        }
        var errors: [Int: Int] = [:], first: [Int: Double] = [:]
        for (time, count) in minutes.values {
            let index = floor((time - start) / seconds)
            guard index >= 0, index < Double(values.count) else { continue }
            let slot = Int(index)
            errors[slot, default: 0] += count
            first[slot] = min(time, first[slot] ?? time)
        }
        self.errors = errors
        firstError = first
    }
}
