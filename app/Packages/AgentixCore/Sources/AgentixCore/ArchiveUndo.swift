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

    /// Keywords that explicitly ask to list archived agents in Search or Command Center.
    private static let archivedKeywords = ["archived", "archive", "unarchive", "已归档", "归档"]

    /// True when a query asks for archived agents (e.g. `"arch"`, `"archived"`, `"已归档"`).
    public static func matchesArchivedKeyword(_ query: String) -> Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard trimmed.count >= 2 else { return false }
        return archivedKeywords.contains { kw in
            kw.hasPrefix(trimmed) || trimmed.hasPrefix(kw)
        }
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
