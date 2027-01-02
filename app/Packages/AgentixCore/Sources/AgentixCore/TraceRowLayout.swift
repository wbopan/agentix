import Foundation

/// Position of a flattened row inside its grouped inset turn card so each row can draw its
/// matching top/middle/bottom/single card slice without nesting all steps in one monolithic view.
public enum TraceCardSlice: Equatable, Hashable, Sendable {
    case single
    case first
    case middle
    case last

    public var isFirst: Bool {
        self == .single || self == .first
    }

    public var isLast: Bool {
        self == .single || self == .last
    }
}

/// Flattened, bounded-height row kinds for `TraceExplorerView`'s `LazyVStack`.
public enum TraceFlatRowKind: Equatable, Hashable, Sendable {
    case event(id: String)
    case turnHeader(turnID: String)
    case step(turnID: String, itemID: String, slice: TraceCardSlice)
    case exploration(turnID: String, itemIDs: [String], expanded: Bool, slice: TraceCardSlice)
    case thinkingFrontier(turnID: String, slice: TraceCardSlice)
    case pendingHeader
    case pendingItem(itemID: String, slice: TraceCardSlice)
}

/// One row rendered directly inside `TraceExplorerView`'s `LazyVStack`.
///
/// Flattening each turn card into one header row plus one row per step keeps every direct child of
/// `LazyVStack` within a small, uniform height band (~22-52 pt). Monolithic per-turn cards can
/// span thousands of points on long turns, which causes SwiftUI's macOS `LazyVStack` virtual
/// height estimator to overshoot past the final card into blank space when anchoring to bottom.
public struct TraceFlatRow: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: TraceFlatRowKind
    public let hasTopGap: Bool

    public init(id: String, kind: TraceFlatRowKind, hasTopGap: Bool) {
        self.id = id
        self.kind = kind
        self.hasTopGap = hasTopGap
    }
}

/// Pure flattening and scroll-target helpers for the Agent Detail step explorer.
public enum TraceRowLayout {
    public enum EntryDescriptor: Equatable, Sendable {
        case event(id: String)
        case turn(id: String, stepIDs: [String], showThinkingFrontier: Bool)
        case pending(itemIDs: [String])
    }

    public static func eventRowID(for eventID: String) -> String {
        "ev-\(eventID)"
    }

    public static func turnHeaderTargetID(for turnID: String) -> String {
        "turn-\(turnID)"
    }

    public static func stepRowID(for itemID: String) -> String {
        "row-\(itemID)"
    }

    public static func thinkingFrontierRowID(for turnID: String) -> String {
        "thinking-\(turnID)"
    }

    public static func pendingHeaderRowID() -> String {
        "pending-header"
    }

    public static func pendingItemRowID(for itemID: String) -> String {
        "pending-\(itemID)"
    }

    /// Flattens grouped turn/event entries into direct `LazyVStack` rows with stable, unique IDs.
    public static func flatten(
        _ entries: [EntryDescriptor],
        hasLeadingHeader: Bool = false,
        readOnlyIDs: Set<String> = [],
        expandedRuns: Set<String> = []
    ) -> [TraceFlatRow] {
        var rows: [TraceFlatRow] = []
        var seenIDs = Set<String>()
        var reservedSteps = Set<String>()
        var hasContentAbove = hasLeadingHeader

        func appendUnique(_ row: TraceFlatRow) {
            guard seenIDs.insert(row.id).inserted else { return }
            rows.append(row)
        }

        for entry in entries {
            switch entry {
            case .event(let eventID):
                appendUnique(TraceFlatRow(
                    id: eventRowID(for: eventID),
                    kind: .event(id: eventID),
                    hasTopGap: hasContentAbove
                ))
                hasContentAbove = true

            case .turn(let turnID, let rawStepIDs, let showThinkingFrontier):
                let headerID = turnHeaderTargetID(for: turnID)
                guard !seenIDs.contains(headerID) else { continue }

                var uniqueSteps: [String] = []

                for sid in rawStepIDs {
                    guard reservedSteps.insert(sid).inserted else { continue }
                    uniqueSteps.append(sid)
                }

                appendUnique(TraceFlatRow(
                    id: headerID,
                    kind: .turnHeader(turnID: turnID),
                    hasTopGap: hasContentAbove
                ))
                hasContentAbove = true

                let thinkingID = thinkingFrontierRowID(for: turnID)
                let includeThinking = showThinkingFrontier && !seenIDs.contains(thinkingID)
                // Form runs before assigning card edges. Hidden members still reserve their IDs.
                var slices: [(id: String, run: [String])] = []
                var start = 0
                while start < uniqueSteps.count {
                    var end = start
                    while end < uniqueSteps.count && readOnlyIDs.contains(uniqueSteps[end]) { end += 1 }
                    if end == start { end += 1 }
                    let first = uniqueSteps[start]
                    let grouped = end - start >= 4
                    if grouped { slices.append((first, Array(uniqueSteps[start..<end]))) }
                    if !grouped || expandedRuns.contains(first) {
                        for id in uniqueSteps[start..<end] { slices.append((id, [])) }
                    }
                    start = end
                }
                let totalCardRows = slices.count + (includeThinking ? 1 : 0)
                for (idx, row) in slices.enumerated() {
                    let slice = cardSlice(index: idx, count: totalCardRows)
                    let grouped = !row.run.isEmpty
                    appendUnique(TraceFlatRow(
                        id: grouped ? "explore-\(row.id)" : stepRowID(for: row.id),
                        kind: grouped
                            ? .exploration(turnID: turnID, itemIDs: row.run, expanded: expandedRuns.contains(row.id), slice: slice)
                            : .step(turnID: turnID, itemID: row.id, slice: slice),
                        hasTopGap: false
                    ))
                }

                if includeThinking {
                    let slice = cardSlice(index: totalCardRows - 1, count: totalCardRows)
                    appendUnique(TraceFlatRow(
                        id: thinkingID,
                        kind: .thinkingFrontier(turnID: turnID, slice: slice),
                        hasTopGap: false
                    ))
                }

            case .pending(let rawItemIDs):
                let headerID = pendingHeaderRowID()
                guard !seenIDs.contains(headerID) else { continue }

                var uniquePending: [String] = []
                var seenPendingIDs = Set<String>()
                for itemID in rawItemIDs {
                    let rowID = pendingItemRowID(for: itemID)
                    guard !seenIDs.contains(rowID), seenPendingIDs.insert(itemID).inserted else { continue }
                    uniquePending.append(itemID)
                }
                guard !uniquePending.isEmpty else { continue }

                appendUnique(TraceFlatRow(
                    id: headerID,
                    kind: .pendingHeader,
                    hasTopGap: hasContentAbove
                ))
                hasContentAbove = true

                for (idx, itemID) in uniquePending.enumerated() {
                    let slice = cardSlice(index: idx, count: uniquePending.count)
                    appendUnique(TraceFlatRow(
                        id: pendingItemRowID(for: itemID),
                        kind: .pendingItem(itemID: itemID, slice: slice),
                        hasTopGap: false
                    ))
                }
            }
        }

        return rows
    }

    /// A timeline selection may point inside a collapsed run. Its first tap should land
    /// on the group instead of silently trying to scroll to a nonexistent row.
    public static func targetID(for item: String, in rows: [TraceFlatRow]) -> String {
        for row in rows {
            if case .exploration(_, let ids, false, _) = row.kind, ids.contains(item) { return row.id }
        }
        return stepRowID(for: item)
    }

    /// Concrete bottom row ID to scroll to instead of an unmeasured trailing spacer.
    public static func bottomTargetID(in rows: [TraceFlatRow]) -> String? {
        rows.last?.id
    }

    private static func cardSlice(index: Int, count: Int) -> TraceCardSlice {
        if count <= 1 { return .single }
        if index == 0 { return .first }
        if index == count - 1 { return .last }
        return .middle
    }
}
