import Foundation
import Observation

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
    public var errorCount: Int {
        visibleItems.count(where: TraceFilter.isError) + pendingItems.count(where: TraceFilter.isError)
    }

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

    /// Keep fallback activity and scroll targets in sync with rows the trace can render.
    fileprivate static func isStep(_ item: Item) -> Bool {
        switch item.kind {
        case "user", "inbox", "wake", "tool", "thought", "agent", "commentary", "error": true
        default: false
        }
    }

    /// A queued input, mid-turn message, or earlier session must never become the target
    /// of an action on the current turn. Live tails need not arrive in ordinal order.
    public static func latestTurnOpener(in items: [Item]) -> Item? {
        latestStep(in: items, openerOnly: true)
    }

    /// End the status strip at a session boundary, even before the next turn arrives.
    public static func latestStep(in items: [Item], openerOnly: Bool = false) -> Item? {
        let last = items.lazy.filter { item in
            if item.kind == "event" { return ["recycled", "moved"].contains(item.event ?? "") }
            guard !isUnstartedPending(item) else { return false }
            if openerOnly {
                return ["user", "inbox", "wake"].contains(item.kind) && item.turnStart != false
            }
            return isStep(item)
        }.max { $0.ord < $1.ord }
        return last?.kind == "event" ? nil : last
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
                // Steers and additional board posts are visible inputs within the same turn.
                if item.turnStart == false {
                    curSteps.append(item)
                    continue
                }
                if curOpener != nil || !curSteps.isEmpty { flush(isLatest: false) }
                curOpener = item
                continue
            }
            if isStep(item) {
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
            ($0.turnStart != false && ["user", "inbox", "wake"].contains($0.kind))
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

/// History omits output and shortens thoughts. Keep the extra text shown in the
/// activity stream for this inspection, without retaining every tool result.
@MainActor @Observable
public final class TraceDetailIndex {
    private struct Key: Hashable {
        let generation: Int
        let session: String
        let step: String
    }

    private struct Failure {
        let preview: Item
        let exit: Int
        let message: String

        var presented: Item {
            var item = preview
            item.tool?.exit = exit
            if item.body.isEmpty { item.text = message }
            return item
        }
    }

    private var failures: [Key: Failure] = [:]
    // Separate storage so loading a thought doesn't rebuild the turn layout.
    private var search: [Key: (preview: Item, text: String)] = [:]

    public init() {}

    public func record(_ full: Item, for preview: Item, session: String, generation: Int) {
        guard preview.isStep, preview.local == nil, preview.tool?.running != true,
              TraceContentPresentation.matchesPreview(preview, full: full) else { return }
        let key = Key(generation: generation, session: session, step: preview.id)
        let text = TraceContentPresentation.activityText(for: full)
        if search[key]?.preview != preview || search[key]?.text != text {
            search[key] = (preview, text)
        }
        guard let tool = preview.tool, tool.output == nil, tool.exit == nil else { return }
        let detail = TraceWireProperties.failureDetail(for: full)
        guard let exit = detail.exit, exit != 0 else {
            if failures[key] != nil { failures[key] = nil }
            return
        }
        let message = String(TraceContentPresentation.diagnostic(detail.message).prefix(240))
        if failures[key]?.preview != preview || failures[key]?.exit != exit || failures[key]?.message != message {
            failures[key] = Failure(preview: preview, exit: exit, message: message)
        }
    }

    public func matches(_ item: Item, filter: TraceFilter, query: String, session: String, generation: Int) -> Bool {
        if filter.matches(item, query: query) { return true }
        guard !query.isEmpty, item.isStep, filter.matches(item) else { return false }
        let key = Key(generation: generation, session: session, step: item.id)
        guard let entry = search[key],
              entry.preview == item || (failures[key]?.preview == entry.preview && failures[key]?.presented == item)
        else { return false }
        return entry.text.localizedCaseInsensitiveContains(query)
    }

    /// Use a presentation copy. The session cache and the raw step stay unchanged.
    public func applying(to items: [Item], session: String, generation: Int) -> [Item] {
        guard !failures.isEmpty else { return items }
        var result = items
        for (i, item) in items.enumerated() where item.kind == "tool" {
            let key = Key(generation: generation, session: session, step: item.id)
            guard let failure = failures[key], failure.preview == item else { continue }
            result[i] = failure.presented
        }
        return result
    }
}

public enum TraceFilter: String, CaseIterable, Sendable {
    case all = "All", errors = "Errors", edits = "Edits", commands = "Commands", board = "Board"

    public static func isError(_ item: Item) -> Bool {
        item.kind == "error" || item.local == "failed" || item.tool?.status == "failed"
            || (item.tool?.exit ?? 0) != 0 || (TraceWireProperties.remoteOutput(for: item)?.exit ?? 0) != 0
    }

    public static func isExploration(_ item: Item) -> Bool {
        guard item.kind == "tool", item.live != true, item.local == nil,
              let tool = item.tool, tool.status == "done", !isError(item),
              tool.command == nil, tool.post == nil, tool.msg == nil, tool.posts == nil,
              tool.artifact == nil, tool.member == nil else { return false }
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
        func found(_ text: String?) -> Bool { text?.localizedCaseInsensitiveContains(query) == true }
        let t = item.tool
        let fields: [String?] = [item.body, item.sender, item.title, item.channel, item.cite, t?.name, t?.command,
                                 t?.cwd, t?.summary, t?.detail, t?.post, t?.member, t?.verb, t?.doing, t?.done,
                                 t?.artifact?.name, t?.artifact?.relPath, t?.args, t?.output]
        if fields.contains(where: found) { return true }
        // Compact history can keep the rendered action and structured messages without
        // the original arguments or output. Match phrases spanning the action and detail.
        if let t, let actions = t.act, actions.contains(where: { found($0 + " " + (t.detail ?? "")) }) { return true }
        if let exit = TraceWireProperties.remoteOutput(for: item)?.exit ?? t?.exit, found("Exit \(exit)") { return true }
        if found(item.userMessageText) { return true }
        return t?.posts?.contains { found($0.agent) || found($0.title) || found($0.text) } == true
    }

    public static func category(_ item: Item) -> Self? {
        guard item.kind == "tool", let tool = item.tool else { return nil }
        if tool.post != nil || tool.msg != nil || tool.posts != nil { return .board }
        let raw = TraceWireProperties.rawToolName(for: item)
        let key = TraceWireProperties.stripMcpPrefix(raw).lowercased()
        if key == "exec", tool.icon == "edit" { return .edits }
        if TraceWireProperties.isRemoteExecution(key) { return .commands }
        switch key {
        case "edit", "edit_file", "multiedit", "apply_patch", "write", "write_file", "replace_file_content", "multi_replace_file_content": return .edits
        case "run_command", "bash", "exec", "exec_command", "shell", "shell_command", "container_exec": return .commands
        case "post", "post_message", "send_message", "user_message", "spawn", "swarm", "invoke_subagent",
             "read_board", "update_message", "subscribe", "no_reply_needed", "request_decision", "post_widget",
             "ask_question", "report_issue": return .board
        default: return raw.hasPrefix("mcp__agentix__") ? .board : nil
        }
    }
}

public extension TimelineTickLayout {
    /// A 24-hour window can show just the tail of a 72-hour canvas. Keep grid lines
    /// at their timestamps, but only draw labels that fit in the scrolled window.
    static func visibleTimeLabels(
        candidates: [TimelineTickCandidate], canvasWidth: Double, nowLabelWidth: Double,
        viewport: ClosedRange<Double>
    ) -> (ticks: Set<Int>, now: Bool) {
        let inset = 2.0
        let end = canvasWidth - inset
        let ticks = visibleLabelIndices(
            candidates: candidates, canvasWidth: canvasWidth, nowLabelWidth: nowLabelWidth,
            nowTrailingInset: inset, edgeInset: max(0, viewport.lowerBound) + inset
        ).filter { index in
            let tick = candidates[index]
            return tick.x + tick.labelWidth / 2 <= viewport.upperBound - inset
        }
        return (ticks, viewport.contains(end - nowLabelWidth) && viewport.contains(end))
    }
}

/// The runner counts model calls separately from transcript rows. Its error dots aggregate
/// one UTC minute each and may overlap the loaded transcript or lag the live tail.
public struct TraceActivity: Sendable {
    public enum Unit: Sendable { case calls, cost, loadedSteps }
    public let unit: Unit
    public let bars: [Double]
    /// A live error can arrive after the sampled calls. Keep its slot addressable
    /// without implying the runner measured zero calls in that interval.
    public let slotCount: Int
    public let calls: [Int]?
    public let errors: [Int: Int]
    public let firstError: [Int: Double]

    /// A marker never sends the reader to the wrong turn when older history is not loaded.
    public static func target(in items: [Item], range: Range<Double>, near: Double, errorsOnly: Bool) -> Item? {
        var best: Item?
        var distance = Double.infinity
        for item in items {
            guard let ts = item.ts, range.contains(ts), item.local == nil,
                  !TraceLayout.isUnstartedPending(item), TraceLayout.isStep(item),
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
                dots: [SessionInfo.Timeline72h.CallDot], items: [Item], loadedStepSlots: Int = 0,
                liveEnd: Double? = nil) {
        let counts = calls.flatMap { !$0.isEmpty && (spend.isEmpty || $0.count == spend.count) ? $0 : nil }
        self.calls = counts
        var values = counts?.map(Double.init) ?? spend
        let showSteps = values.isEmpty && loadedStepSlots > 0
        if showSteps { values = Array(repeating: 0, count: loadedStepSlots) }
        unit = showSteps ? .loadedSteps : counts == nil ? .cost : .calls

        func index(_ ts: Double) -> Int? {
            guard seconds > 0, let i = Int(exactly: floor((ts - start) / seconds)), i >= 0 else { return nil }
            if i < values.count { return i }
            guard !showSteps, let liveEnd, ts <= liveEnd else { return nil }
            return i
        }
        var minutes: [Double: (time: Double, count: Int)] = [:]
        var errors: [Int: Int] = [:], first: [Int: Double] = [:]
        func record(_ time: Double, count: Int) {
            guard let slot = index(time) else { return }
            errors[slot, default: 0] += count
            first[slot] = min(time, first[slot] ?? time)
        }

        var seen = Set<String>()
        for item in items where item.local == nil && TraceLayout.isStep(item) {
            guard let ts = item.ts, ts.isFinite, !TraceLayout.isUnstartedPending(item),
                  let slot = index(ts), seen.insert(item.id).inserted else { continue }
            if showSteps { values[slot] += 1 }
            // Runner dots count explicit failure records only. A nonzero exit without
            // a failed status is an additional failure, even in a minute with a dot.
            guard item.kind == "error" || item.tool?.status == "failed" else {
                if TraceFilter.isError(item) { record(ts, count: 1) }
                continue
            }
            let key = floor(ts / 60)
            let existing = minutes[key]
            minutes[key] = (min(existing?.time ?? ts, ts), (existing?.count ?? 0) + 1)
        }
        for dot in dots where dot.cat == "error" && dot.n > 0 && dot.ts.isFinite {
            let key = floor(dot.ts / 60)
            let existing = minutes[key]
            minutes[key] = (existing?.time ?? dot.ts, max(existing?.count ?? 0, dot.n))
        }
        for (time, count) in minutes.values { record(time, count: count) }
        bars = values
        slotCount = max(values.count, (errors.keys.max() ?? -1) + 1)
        self.errors = errors
        firstError = first
    }
}
