import Foundation

/// Snapshot of an agent's sidebar and navigation state captured immediately before archiving,
/// so Undo can reopen the agent and put it back where it was.
public struct ArchiveUndoSnapshot: Equatable, Sendable {
    public struct PromotedChildState: Equatable, Sendable {
        public let id: String
        public let previousOrder: Double?

        public init(id: String, previousOrder: Double?) {
            self.id = id
            self.previousOrder = previousOrder
        }
    }

    public let id: String
    public let title: String
    public let previousPin: String
    public let previousPinOrder: Double?
    public let previousPinFolded: Bool
    public let promotedChildren: [PromotedChildState]
    public let wasOpenInMain: Bool
    public let wasOpenInPane: Bool
    public let originScopeID: String?
    public let archivedAt: Double

    public init(
        id: String,
        title: String,
        previousPin: String,
        previousPinOrder: Double? = nil,
        previousPinFolded: Bool = false,
        promotedChildren: [PromotedChildState] = [],
        wasOpenInMain: Bool = false,
        wasOpenInPane: Bool = false,
        originScopeID: String? = nil,
        archivedAt: Double = 0
    ) {
        self.id = id
        self.title = title
        self.previousPin = previousPin
        self.previousPinOrder = previousPinOrder
        self.previousPinFolded = previousPinFolded
        self.promotedChildren = promotedChildren
        self.wasOpenInMain = wasOpenInMain
        self.wasOpenInPane = wasOpenInPane
        self.originScopeID = originScopeID
        self.archivedAt = archivedAt
    }

    public var wasPinned: Bool {
        let trimmed = previousPin.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed != "none"
    }
}

/// Resolved actions to execute when undoing an archive against the current live sidebar tree.
public enum ArchiveUndoPlan: Equatable, Sendable {
    /// Agent was unpinned before archiving; reopen without adding it to the sidebar.
    case unarchiveOnly
    /// Agent was pinned before archiving; pinning atomically reopens it on the Hub and restores its slot.
    case restorePin(
        target: String,
        order: Double?,
        folded: Bool,
        reattachChildren: [ArchiveUndoSnapshot.PromotedChildState]
    )
}

/// Tracks active archive Undo / Redo tokens so expired, dismissed, manually unarchived, failed,
/// or cross-server entries registered with `UndoManager` become clean no-ops instead of firing stale actions.
public struct ArchiveUndoGate: Equatable, Sendable {
    private struct Record: Equatable, Sendable {
        let token: UUID
        let sessionID: String
    }

    private var undoable: [Record] = []
    private var redoable: [Record] = []

    public init() {}

    public var isEmpty: Bool { undoable.isEmpty && redoable.isEmpty }

    /// Records a newly archived session and returns its unique token.
    /// Any previous tokens for the same session are superseded.
    @discardableResult
    public mutating func recordArchive(sessionID: String, token: UUID = UUID()) -> UUID {
        invalidate(sessionID: sessionID)
        undoable.append(Record(token: token, sessionID: sessionID))
        return token
    }

    /// Consumes `token` for an Undo transition; moves it to `redoable` when `allowRedo` is true.
    @discardableResult
    public mutating func consumeUndo(token: UUID, allowRedo: Bool) -> Bool {
        guard let idx = undoable.firstIndex(where: { $0.token == token }) else { return false }
        let rec = undoable.remove(at: idx)
        if allowRedo {
            redoable.append(rec)
        }
        return true
    }

    /// Consumes `token` for a Redo transition and moves it back to `undoable`.
    @discardableResult
    public mutating func consumeRedo(token: UUID) -> Bool {
        guard let idx = redoable.firstIndex(where: { $0.token == token }) else { return false }
        let rec = redoable.remove(at: idx)
        undoable.append(rec)
        return true
    }

    /// Invalidates one specific token (e.g. toast expiry or manual Dismiss).
    public mutating func invalidate(token: UUID) {
        undoable.removeAll { $0.token == token }
        redoable.removeAll { $0.token == token }
    }

    /// Invalidates all undo/redo tokens for a session (e.g. manual Unarchive, Pin, or archive rollback).
    public mutating func invalidate(sessionID: String) {
        undoable.removeAll { $0.sessionID == sessionID }
        redoable.removeAll { $0.sessionID == sessionID }
    }

    /// Clears every token (e.g. switching Hub server `base` or `token`).
    public mutating func invalidateAll() {
        undoable.removeAll()
        redoable.removeAll()
    }
}

/// Pure policy helpers for archive Undo restoration and global archived-agent discovery.
public enum ArchiveUndo {
    /// Default lifetime of the floating Undo pill before it auto-dismisses.
    public static let toastDurationSeconds: Double = 8.0

    /// Resolves how to restore an archived agent without failing if its former host was unpinned
    /// or archived, and without disturbing children the user has already moved or removed.
    public static func resolve(
        _ snapshot: ArchiveUndoSnapshot,
        topLevelPinKeys: Set<String>,
        currentTopLevelIDs: Set<String>
    ) -> ArchiveUndoPlan {
        let trimmed = snapshot.previousPin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "none" else {
            return .unarchiveOnly
        }
        if trimmed == "toplevel" {
            let children = snapshot.promotedChildren.filter { currentTopLevelIDs.contains($0.id) }
            return .restorePin(
                target: "toplevel",
                order: snapshot.previousPinOrder,
                folded: snapshot.previousPinFolded,
                reattachChildren: children
            )
        }
        if topLevelPinKeys.contains(trimmed) {
            return .restorePin(
                target: trimmed,
                order: snapshot.previousPinOrder,
                folded: false,
                reattachChildren: []
            )
        }
        // Former host is no longer a top-level pin; safely fall back to top level so Undo never errors.
        return .restorePin(
            target: "toplevel",
            order: nil,
            folded: false,
            reattachChildren: []
        )
    }

    /// Only fall back from a child host target to `"toplevel"` when the Hub explicitly rejected
    /// the host (400/404). Transient 5xx or network errors should surface rather than flattening hierarchy.
    public static func shouldFallbackToTopLevel(statusCode: Int?) -> Bool {
        statusCode == 400 || statusCode == 404
    }

    /// Parses a sidebar search query to detect an explicit archived-agent search while preserving
    /// any trailing filter text (e.g. `"archived lead"` -> `(true, "lead")`).
    /// Requires >= 4 characters for English prefixes (`"arch"`, `"unar"`) so short prefixes like
    /// `"ar"`, `"arc"`, `"un"` never hijack normal agent search (`artifact`, `architecture`, `unit-tests`).
    public static func parseArchivedSearch(_ query: String) -> (isArchivedQuery: Bool, filterTerm: String) {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (false, "") }
        let parts = trimmed.split(maxSplits: 1, whereSeparator: \.isWhitespace)
        let first = String(parts[0]).lowercased()
        let rest = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
        let matched: Bool
        if first == "归档" || first == "已归档" {
            matched = true
        } else if first.count >= 4 {
            matched = ["archived", "archive", "unarchive"].contains { kw in
                kw.hasPrefix(first)
            }
        } else {
            matched = false
        }
        return (matched, matched ? rest : trimmed)
    }

    /// True when a query explicitly asks for archived agents (e.g. `"arch"`, `"archived"`, `"已归档"`).
    public static func matchesArchivedKeyword(_ query: String) -> Bool {
        parseArchivedSearch(query).isArchivedQuery
    }

    /// Lightweight sortable descriptor for listing archived agents most-recently-archived first.
    public struct Entry: Equatable, Sendable {
        public let id: String
        public let label: String
        public let archivedAt: Double
        public let lastWork: Double

        public init(id: String, label: String, archivedAt: Double, lastWork: Double = 0) {
            self.id = id
            self.label = label
            self.archivedAt = archivedAt
            self.lastWork = lastWork
        }
    }

    /// Orders archived agents by most recently archived first, falling back to recent activity and name.
    public static func sortEntries(_ entries: [Entry]) -> [Entry] {
        entries.sorted { a, b in
            if a.archivedAt != b.archivedAt { return a.archivedAt > b.archivedAt }
            if a.lastWork != b.lastWork { return a.lastWork > b.lastWork }
            let cmp = a.label.localizedCaseInsensitiveCompare(b.label)
            if cmp != .orderedSame { return cmp == .orderedAscending }
            return a.id < b.id
        }
    }
}
