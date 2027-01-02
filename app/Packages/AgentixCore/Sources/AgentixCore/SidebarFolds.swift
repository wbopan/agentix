import Foundation

/// Pure view helpers for the flat 2-level pin tree in `ThreadsView`:
/// folding is stored server-side on each top-level host (`pin_folded`), never in `UserDefaults`.
/// A folded host hides all of its children (no badge, no floating rows, chevron only).
public enum SidebarFolds {
    /// Home is a navigation destination outside every drag and fold group.
    public static func movableRoots(_ sessions: [SessionSummary], homeID: String?) -> [SessionSummary] {
        sessions.filter { $0.isPinnedTopLevel && $0.isHome != true && $0.id != homeID }
    }

    public struct Groups {
        public var roots: [SessionSummary]
        public var hostByChild: [String: String] = [:]
        /// Visible only. These rows are neither hosts nor siblings in their displayed group.
        public var displayOnly: Set<String> = []

        public var movable: [SessionSummary] { roots.filter { !displayOnly.contains($0.id) } }
        public var directHosts: [String: String] { hostByChild.filter { !displayOnly.contains($0.key) } }
    }

    /// Recover children from a partial or older list. Only actual top-level rows can
    /// host a group. Keep the original pin intact for the next complete snapshot.
    public static func groups(
        _ sessions: [SessionSummary], homeID: String?, agentIDs: [String: String],
        sessionsByName: [String: String]
    ) -> Groups {
        var byID: [String: SessionSummary] = [:]
        var ids: [String: String] = [:]
        for row in sessions where row.isPinned && row.id != homeID && row.isHome != true {
            byID[row.id] = row
            if let name = agentIDs[row.id], !name.isEmpty { ids[name] = row.id }
        }
        var groups = Groups(roots: movableRoots(sessions, homeID: homeID))
        for row in sessions where byID[row.id] != nil {
            guard var name = row.pinHostName else { continue }
            var seen: Set<String> = [row.id]
            while let parent = byID[ids[name] ?? name] ?? sessionsByName[name].flatMap({ byID[$0] }),
                  seen.insert(parent.id).inserted {
                if parent.isPinnedTopLevel {
                    groups.hostByChild[row.id] = parent.id
                    break
                }
                guard let next = parent.pinHostName else { break }
                groups.displayOnly.insert(row.id)
                name = next
            }
            if groups.hostByChild[row.id] == nil {
                groups.displayOnly.insert(row.id)
                groups.roots.append(row)
            }
        }
        return groups
    }

    /// A default pin is resolved by the hub, including the exact rank between siblings.
    public struct Placement: Decodable, Sendable {
        public let pin: String
        public let pinOrder: Double

        public init(pin: String, pinOrder: Double) {
            self.pin = pin
            self.pinOrder = pinOrder
        }
    }

    /// Whether a top-level host's pinned children are shown. A search temporarily expands every host.
    public static func isExpanded(folded: Bool, searching: Bool) -> Bool {
        searching || !folded
    }

    /// Child IDs visible under a top-level host: all in order while expanded, none while folded.
    public static func shownChildren(_ children: [String], expanded: Bool) -> [String] {
        expanded ? children : []
    }

    /// Whether a top-level row `host` is highlighted: either it is the open chat, or the open chat
    /// is one of its pinned children currently hidden by a fold.
    public static func selectsParent(
        _ host: String,
        selection: String?,
        hostOfSelection: String?,
        shownChildren: [String]
    ) -> Bool {
        guard let selection else { return false }
        if selection == host { return true }
        return hostOfSelection == host && !shownChildren.contains(selection)
    }

    /// One rendered row in the flat 2-level pin tree, used for deterministic same-level drag reordering.
    public enum TreeRow: Equatable, Hashable {
        case top(String)
        case child(id: String, hostID: String)

        public var id: String {
            switch self {
            case .top(let id): id
            case .child(let id, _): id
            }
        }
    }

    /// Computes a same-level reorder result when dragging a row from `sourceIndex` to `destination`
    /// inside a flat list of `TreeRow`s (`List.onMove`).
    /// - Dragging a `.top` reorders `topLevelIDs` only (children stay attached to their host).
    /// - Dragging a `.child` clamps strictly within its own `hostID`'s child slice (no cross-level reparenting).
    /// Returns `(hostID: String?, order: [String])` where `hostID == nil` means `"toplevel"`.
    public static func sameLevelReorder(
        rows: [TreeRow],
        topLevelIDs: [String],
        childrenByHost: [String: [String]],
        from sourceIndex: Int,
        to destination: Int
    ) -> (hostID: String?, order: [String])? {
        guard rows.indices.contains(sourceIndex) else { return nil }
        let clampedDest = max(0, min(rows.count, destination))
        switch rows[sourceIndex] {
        case .top(let movedID):
            guard topLevelIDs.contains(movedID) else { return nil }
            var remaining = topLevelIDs.filter { $0 != movedID }
            // Count how many other top-level hosts start before the drop position.
            var insertAt = 0
            for i in 0..<clampedDest {
                if case .top(let id) = rows[i], id != movedID {
                    insertAt += 1
                }
            }
            insertAt = max(0, min(remaining.count, insertAt))
            remaining.insert(movedID, at: insertAt)
            return remaining == topLevelIDs ? nil : (nil, remaining)

        case .child(let movedID, let hostID):
            let siblings = childrenByHost[hostID] ?? []
            guard siblings.contains(movedID) else { return nil }
            var remaining = siblings.filter { $0 != movedID }
            var insertAt = 0
            for i in 0..<clampedDest {
                if case .child(let id, let h) = rows[i], h == hostID, id != movedID {
                    insertAt += 1
                }
            }
            insertAt = max(0, min(remaining.count, insertAt))
            remaining.insert(movedID, at: insertAt)
            return remaining == siblings ? nil : (hostID, remaining)
        }
    }
}

extension SidebarFolds {
    public struct Drop: Equatable {
        public enum Marker: Equatable {
            case highlight(String)
            case before(String)
            case after(String)
        }

        public let source: String
        public let hostID: String?
        public let order: [String]
        public let marker: Marker

        public init(source: String, hostID: String?, order: [String], marker: Marker) {
            self.source = source
            self.hostID = hostID
            self.order = order
            self.marker = marker
        }
    }

    /// One snapshot for hit testing, feedback and commit. A fold preview changes visible rows
    /// but never the sibling lists (including children that are still hidden).
    public struct Tree: Equatable {
        public let rows: [TreeRow]
        public let top: [String]
        public let children: [String: [String]]

        public func drop(source: String, over target: String, fraction: CGFloat, dx: CGFloat) -> Drop? {
            guard (0...1).contains(fraction),
                  let from = rows.firstIndex(where: { $0.id == source }),
                  let index = rows.firstIndex(where: { $0.id == target }) else { return nil }

            if source == target && dx > -14 && dx < 14 { return nil }
            if case .top = rows[index], (0.2...0.8).contains(fraction) {
                guard source != target else { return nil }
                return insertion(source, under: target, before: nil, marker: .highlight(target))
            }

            // At a group boundary the natural depth follows the row under the pointer.
            // Horizontal travel is relative to the grab point, including the trailing touch grip.
            let gap = index + (fraction < 0.5 ? 0 : 1)
            let previous = rows.prefix(gap).last
            let next = rows.dropFirst(gap).first
            let indent = dx >= 14 || (dx > -14 && rows[index].parent != nil)
            if let previous, indent || (dx > -14 && next?.parent != nil) {
                let host = previous.parent ?? previous.id
                guard source != host else { return nil }
                let before = next?.parent == host ? next?.id : nil
                let marker: Drop.Marker = before.map(Drop.Marker.before) ?? .after(previous.id)
                if rows[from].parent == host {
                    return reorder(from: from, gap: gap, marker: marker)
                }
                return insertion(source, under: host, before: before, marker: marker)
            }

            // Outdenting never splits a host from its children. Snap the line to the
            // actual end of that group, even when pointing between two of its children.
            let end = rows[gap...].firstIndex { $0.parent == nil } ?? rows.count
            let marker: Drop.Marker = end == rows.count ? .after(rows[end - 1].id) : .before(rows[end].id)
            if rows[from].parent == nil {
                return reorder(from: from, gap: end, marker: marker)
            }
            return insertion(source, under: nil, before: end < rows.count ? rows[end].id : nil, marker: marker)
        }

        private func reorder(from: Int, gap: Int, marker: Drop.Marker) -> Drop? {
            guard let result = SidebarFolds.sameLevelReorder(
                rows: rows, topLevelIDs: top, childrenByHost: children, from: from, to: gap
            ) else { return nil }
            return Drop(source: rows[from].id, hostID: result.hostID, order: result.order, marker: marker)
        }

        private func insertion(_ source: String, under host: String?, before: String?, marker: Drop.Marker) -> Drop? {
            let siblings = host.map { children[$0] ?? [] } ?? top
            var order = siblings.filter { $0 != source }
            order.insert(source, at: before.flatMap { order.firstIndex(of: $0) } ?? order.count)
            guard order != siblings else { return nil }
            return Drop(source: source, hostID: host, order: order, marker: marker)
        }

        public init(rows: [TreeRow], top: [String], children: [String: [String]]) {
            self.rows = rows
            self.top = top
            self.children = children
        }
    }
}

extension SidebarFolds.TreeRow {
    public var parent: String? {
        if case .child(_, let hostID) = self { return hostID }
        return nil
    }
}

extension SidebarFolds {
    public static func position(in ranks: [Double], at index: Int) -> Double? {
        guard (0...ranks.count).contains(index) else { return nil }
        if index == ranks.count { return (ranks.last ?? 0) + 1000 }
        if index == 0 { return ranks[0] > 0 ? ranks[0] / 2 : ranks[0] - 1000 }
        let a = ranks[index - 1], b = ranks[index]
        let value = a + (b - a) / 2
        return a < value && value < b ? value : nil
    }
}
