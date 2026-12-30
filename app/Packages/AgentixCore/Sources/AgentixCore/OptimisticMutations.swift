import Foundation

/// Explicit three-state patch for optional fields (`shape`, `color`) so "unchanged" stays
/// distinct from "cleared to nil (Automatic)".
public enum FieldPatch<Value: Equatable & Sendable>: Equatable, Sendable {
    case unchanged
    case set(Value)
}

/// Child promoted to `toplevel` tail when its host is archived, unpinned, or demoted.
public struct PromotedChild: Equatable, Sendable {
    public var id: String
    public var order: Double

    public init(id: String, order: Double) {
        self.id = id
        self.order = order
    }
}

/// One in-flight or recently committed optimistic sidebar/session mutation.
public enum OptimisticMutation: Equatable, Sendable {
    /// Archive = kill + unpin (`pin = "none"`), plus promoting any pinned children to `toplevel` tail.
    case archive(id: String, promotedChildren: [PromotedChild])
    /// Explicit unarchive (`archived = false`) keeping the session unpinned.
    case unarchive(id: String)
    /// Pin / unpin / reparent (`target` = `"none"`, `"toplevel"`, or `"<host_agent_name>"`).
    case setPin(
        id: String,
        target: String,
        order: Double,
        promotedChildren: [PromotedChild],
        fallbackRow: SessionSummary?
    )
    /// Fold or expand a top-level host row.
    case setFolded(hostID: String, folded: Bool)
    /// Reorder siblings within one pin level.
    case reorder(order: [String])
    /// Rename and/or change avatar glyph/color.
    case organize(
        id: String,
        title: FieldPatch<String>,
        shape: FieldPatch<String?>,
        color: FieldPatch<String?>
    )
    /// Switch active model in place.
    case setModel(id: String, model: String)
}

/// Tracks in-flight and recently committed optimistic mutations with monotonic version stamps so
/// older in-flight `GET /v1/sessions`, `GET /v1/sessions/<id>`, or delayed SSE `state` / `peers`
/// snapshots cannot briefly snap the UI back to pre-mutation state, while failed mutations roll
/// back cleanly without clobbering newer concurrent mutations.
public struct OptimisticStore: Equatable, Sendable {
    /// Safety ceiling for keeping a committed mutation if no post-commit `refreshList` arrives.
    public static let listGraceSeconds: Double = 15.0
    /// Grace window for ignoring delayed SSE `state` / `peers` events queued before a committed write.
    public static let sseGraceSeconds: Double = 4.0

    public struct Token: Hashable, Sendable {
        public let id: UInt64

        public init(id: UInt64) {
            self.id = id
        }
    }

    public enum Lifecycle: Equatable, Sendable {
        case inFlight
        case committed(version: UInt64, at: Double)
    }

    public struct Entry: Equatable, Sendable {
        public let id: UInt64
        public var lifecycle: Lifecycle
        public let mutation: OptimisticMutation

        public init(id: UInt64, lifecycle: Lifecycle, mutation: OptimisticMutation) {
            self.id = id
            self.lifecycle = lifecycle
            self.mutation = mutation
        }
    }

    public private(set) var version: UInt64 = 0
    private var nextID: UInt64 = 0
    public private(set) var entries: [Entry] = []

    public var isEmpty: Bool { entries.isEmpty }

    @discardableResult
    public mutating func begin(_ mutation: OptimisticMutation) -> Token {
        nextID += 1
        version += 1
        entries.append(Entry(id: nextID, lifecycle: .inFlight, mutation: mutation))
        return Token(id: nextID)
    }

    public mutating func commit(_ token: Token, now: Double) {
        guard let idx = entries.firstIndex(where: { $0.id == token.id }) else { return }
        version += 1
        entries[idx].lifecycle = .committed(version: version, at: now)
    }

    /// Records a server-committed mutation (such as `pinByCreator`) so an older in-flight list fetch
    /// started before the response cannot drop the newly committed row.
    public mutating func commitImmediate(_ mutation: OptimisticMutation, now: Double) {
        nextID += 1
        version += 1
        entries.append(Entry(id: nextID, lifecycle: .committed(version: version, at: now), mutation: mutation))
    }

    /// Reopening keeps the unpin and child promotions, but live turn events must flow immediately.
    public mutating func unarchive(_ id: String) {
        for index in entries.indices {
            let entry = entries[index]
            guard case .committed = entry.lifecycle,
                  case .archive(let targetID, let children) = entry.mutation, targetID == id else { continue }
            version += 1
            entries[index] = Entry(id: entry.id, lifecycle: entry.lifecycle, mutation: .setPin(
                id: id, target: "none", order: 0, promotedChildren: children, fallbackRow: nil
            ))
        }
    }

    public mutating func fail(_ token: Token) {
        guard let idx = entries.firstIndex(where: { $0.id == token.id }) else { return }
        entries.remove(at: idx)
        version += 1
    }

    public mutating func pruneExpired(now: Double) {
        entries.removeAll { entry in
            switch entry.lifecycle {
            case .inFlight:
                return false
            case .committed(_, let at):
                return (now - at) >= Self.listGraceSeconds
            }
        }
    }

    /// Projects active (in-flight + post-`fetchVersion` committed) archive/unarchive/pin mutations
    /// onto an incoming `archived_sessions` set so a stale in-flight `GET /v1/sessions` snapshot
    /// cannot snap a freshly unarchived or re-pinned session back into `archivedSessions`.
    /// Call before `applyToList` (which prunes committed entries older than `fetchVersion`).
    public func applyToArchivedSessions(_ incoming: Set<String>, fetchVersion: UInt64, now: Double) -> Set<String> {
        var out = incoming
        for entry in entries {
            switch entry.lifecycle {
            case .inFlight:
                break
            case .committed(let committedVersion, let at):
                guard fetchVersion < committedVersion && (now - at) < Self.listGraceSeconds else { continue }
            }
            switch entry.mutation {
            case .archive(let id, _):
                out.insert(id)
            case .unarchive(let id):
                out.remove(id)
            case .setPin(let id, let target, _, _, _) where target != "none":
                out.remove(id)
            default:
                break
            }
        }
        return out
    }

    /// Reconciles an incoming `GET /v1/sessions` snapshot started at `fetchVersion`.
    /// Committed mutations older than or equal to `fetchVersion` are pruned; in-flight mutations and
    /// mutations committed after `fetchVersion` stay projected so stale snapshots never snap back.
    public mutating func applyToList(_ incoming: [SessionSummary], fetchVersion: UInt64, now: Double) -> [SessionSummary] {
        entries.removeAll { entry in
            switch entry.lifecycle {
            case .inFlight:
                return false
            case .committed(let committedVersion, let at):
                return fetchVersion >= committedVersion || (now - at) >= Self.listGraceSeconds
            }
        }
        return project(incoming) { entry in
            switch entry.lifecycle {
            case .inFlight:
                return true
            case .committed(let committedVersion, let at):
                return fetchVersion < committedVersion && (now - at) < Self.listGraceSeconds
            }
        }
    }

    /// Projects all active (in-flight + unexpired committed) mutations onto a baseline list,
    /// used when rolling back a failed mutation without clobbering newer concurrent edits.
    public func projectList(_ baseline: [SessionSummary], now: Double) -> [SessionSummary] {
        project(baseline) { entry in
            switch entry.lifecycle {
            case .inFlight:
                return true
            case .committed(_, let at):
                return (now - at) < Self.listGraceSeconds
            }
        }
    }

    /// Projects active mutations onto a `GET /v1/sessions/<id>` detail snapshot started at `fetchVersion`.
    public func applyToDetail(_ state: SessionState, fetchVersion: UInt64, now: Double) -> SessionState {
        projectState(state) { entry in
            switch entry.lifecycle {
            case .inFlight:
                return true
            case .committed(let committedVersion, let at):
                return fetchVersion < committedVersion && (now - at) < Self.listGraceSeconds
            }
        }
    }

    /// Projects active mutations onto an incoming SSE `state` event.
    public func applyToSSEState(_ state: SessionState, now: Double) -> SessionState {
        projectState(state) { entry in
            switch entry.lifecycle {
            case .inFlight:
                return true
            case .committed(_, let at):
                return (now - at) < Self.sseGraceSeconds
            }
        }
    }

    /// Projects active visual/archive mutations onto a `PeerAgent` list.
    public func applyToPeers(_ peers: [PeerAgent], now: Double) -> [PeerAgent] {
        guard !entries.isEmpty, !peers.isEmpty else { return peers }
        var out = peers
        for entry in entries {
            switch entry.lifecycle {
            case .inFlight:
                break
            case .committed(_, let at):
                guard (now - at) < Self.sseGraceSeconds else { continue }
            }
            switch entry.mutation {
            case .archive(let id, _):
                for i in out.indices where out[i].session == id || out[i].id == id {
                    out[i].state = "idle"
                    out[i].pose = nil
                }
            case .organize(let id, let title, let shape, let color):
                for i in out.indices where out[i].session == id || out[i].id == id {
                    if case .set(let t) = title, !t.isEmpty { out[i].displayName = t }
                    if case .set(let s) = shape { out[i].shape = s }
                    if case .set(let c) = color { out[i].color = c }
                }
            case .unarchive, .setPin, .setFolded, .reorder, .setModel:
                break
            }
        }
        return out
    }

    /// True when the latest active pin/archive overlay for `id` is an archive (so stale snapshots or
    /// delayed SSE events cannot flip `AgentStates` back to working/asking).
    public func isArchived(_ id: String, now: Double) -> Bool {
        var archived = false
        for entry in entries {
            switch entry.lifecycle {
            case .inFlight:
                break
            case .committed(_, let at):
                guard (now - at) < Self.sseGraceSeconds else { continue }
            }
            switch entry.mutation {
            case .archive(let targetID, _) where targetID == id:
                archived = true
            case .unarchive(let targetID) where targetID == id:
                archived = false
            case .setPin(let targetID, let target, _, _, _) where targetID == id && target != "none":
                archived = false
            default:
                break
            }
        }
        return archived
    }

    // MARK: Internal Projection

    private func project(_ input: [SessionSummary], include: (Entry) -> Bool) -> [SessionSummary] {
        var rows = input
        for entry in entries where include(entry) {
            apply(entry.mutation, to: &rows)
        }
        return rows
    }

    private func apply(_ mutation: OptimisticMutation, to rows: inout [SessionSummary]) {
        switch mutation {
        case .archive(let id, let promotedChildren):
            promote(promotedChildren, in: &rows)
            rows.removeAll { $0.id == id }

        case .unarchive:
            break

        case .setPin(let id, let target, let order, let promotedChildren, let fallbackRow):
            promote(promotedChildren, in: &rows)
            if target == "none" {
                rows.removeAll { $0.id == id }
            } else if let idx = rows.firstIndex(where: { $0.id == id }) {
                rows[idx].pin = target
                rows[idx].pinOrder = order
                if target != "toplevel" { rows[idx].pinFolded = false }
            } else if var row = fallbackRow {
                row.pin = target
                row.pinOrder = order
                if target != "toplevel" { row.pinFolded = false }
                rows.append(row)
            }

        case .setFolded(let hostID, let folded):
            if let idx = rows.firstIndex(where: { $0.id == hostID }) {
                rows[idx].pinFolded = folded
            }

        case .reorder(let order):
            for (i, sid) in order.enumerated() {
                if let idx = rows.firstIndex(where: { $0.id == sid }) {
                    rows[idx].pinOrder = Double((i + 1) * 1000)
                }
            }

        case .organize(let id, let title, let shape, let color):
            if let idx = rows.firstIndex(where: { $0.id == id }) {
                if case .set(let t) = title, !t.isEmpty { rows[idx].title = t }
                if case .set(let s) = shape { rows[idx].shape = s }
                if case .set(let c) = color { rows[idx].color = c }
            }

        case .setModel(let id, let model):
            if let idx = rows.firstIndex(where: { $0.id == id }) {
                rows[idx].model = model
            }
        }
    }

    private func promote(_ children: [PromotedChild], in rows: inout [SessionSummary]) {
        for child in children {
            if let idx = rows.firstIndex(where: { $0.id == child.id }) {
                rows[idx].pin = "toplevel"
                rows[idx].pinOrder = child.order
                rows[idx].pinFolded = false
            }
        }
    }

    private func projectState(_ input: SessionState, include: (Entry) -> Bool) -> SessionState {
        var st = input
        for entry in entries where include(entry) {
            switch entry.mutation {
            case .archive(let id, let promotedChildren):
                if st.id == id {
                    st.working = false
                    st.waitingOnYou = false
                    st.question = nil
                    st.hasSubs = false
                    st.nextWake = nil
                    st.nextWakeTitle = nil
                    st.pose = nil
                    st.pin = "none"
                    st.pinOrder = 0
                    st.pinFolded = false
                } else if let child = promotedChildren.first(where: { $0.id == st.id }) {
                    st.pin = "toplevel"
                    st.pinOrder = child.order
                    st.pinFolded = false
                }

            case .unarchive:
                break

            case .setPin(let id, let target, let order, let promotedChildren, _):
                if st.id == id {
                    st.pin = target
                    st.pinOrder = target == "none" ? 0 : order
                    if target != "toplevel" { st.pinFolded = false }
                } else if let child = promotedChildren.first(where: { $0.id == st.id }) {
                    st.pin = "toplevel"
                    st.pinOrder = child.order
                    st.pinFolded = false
                }

            case .setFolded(let hostID, let folded):
                if st.id == hostID {
                    st.pinFolded = folded
                }

            case .reorder(let order):
                if let idx = order.firstIndex(of: st.id) {
                    st.pinOrder = Double((idx + 1) * 1000)
                }

            case .organize(let id, let title, let shape, let color):
                if st.id == id {
                    if case .set(let t) = title, !t.isEmpty { st.title = t }
                    if case .set(let s) = shape { st.shape = s }
                    if case .set(let c) = color { st.color = c }
                }

            case .setModel(let id, let model):
                if st.id == id {
                    st.model = model
                }
            }
        }
        return st
    }

    public init() {}
}
