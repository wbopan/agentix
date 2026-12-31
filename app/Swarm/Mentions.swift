import AgentixCore
import Foundation

/// An agent on the board, as swarmd's `GET /api/agents` lists it (flat model, with persistent `archived_at`).
/// `API` decodes snake_case keys into camelCase.
struct BoardAgent: Decodable, Sendable {
    var isHome: Bool?
    var name: String
    var label: String
    var briefTitle: String
    var session: String?
    var spawnedBy: String?
    var lastWork: Double?
    var archivedAt: Double?
    var state: String?
    /// `"toplevel"` | `"<host-id>"` | `"none"` (nil treated as `"none"`).
    var pin: String?
    /// The conversations it left behind (a move to another engine, machine or directory), newest first.
    var retired: [String]

    enum CodingKeys: String, CodingKey { case isHome, name, displayName, briefTitle, sessionId, pin, retired, spawnedBy, lastWork, archivedAt, state }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        isHome = try c.decodeIfPresent(Bool.self, forKey: .isHome)
        spawnedBy = try c.decodeIfPresent(String.self, forKey: .spawnedBy)
        lastWork = (try? c.decodeIfPresent(Double.self, forKey: .lastWork)) ?? nil
        archivedAt = (try? c.decodeIfPresent(Double.self, forKey: .archivedAt)) ?? nil
        state = try c.decodeIfPresent(String.self, forKey: .state)
        name = try c.decode(String.self, forKey: .name)
        let display = (try? c.decodeIfPresent(String.self, forKey: .displayName)) ?? nil
        label = display.flatMap { $0.isEmpty ? nil : $0 } ?? name
        briefTitle = ((try? c.decodeIfPresent(String.self, forKey: .briefTitle)) ?? nil) ?? ""
        session = ((try? c.decodeIfPresent(String.self, forKey: .sessionId)) ?? nil).flatMap { $0.isEmpty ? nil : $0 }
        pin = ((try? c.decodeIfPresent(String.self, forKey: .pin)) ?? nil).flatMap { $0.isEmpty ? nil : $0 }
        retired = (((try? c.decodeIfPresent([String].self, forKey: .retired)) ?? nil) ?? []).filter { !$0.isEmpty }
    }

    var isArchived: Bool {
        (archivedAt ?? 0) > 0
    }

    var isPinned: Bool {
        guard let pin else { return false }
        return !pin.isEmpty && pin != "none"
    }
}

/// A board agent's display name and conversation, for `AppModel.agentRef`.
struct BoardLabel: Equatable, Sendable {
    var label: String
    var session: String?
}

/// An agent named in text, resolved (`AppModel.agentRef`): its board id, display name, conversation
/// and mark. `known` is false for an id the app cannot find (deleted): gray mark, the id as its name.
struct AgentRef: Equatable {
    var id: String
    var name: String
    var conversation: String?
    var look: Look
    var known: Bool

    /// A name that never wraps inside: word joiners between its characters (CJK breaks anywhere)
    /// and no-break spaces for its spaces.
    static func unbroken(_ name: String) -> String {
        name.replacingOccurrences(of: " ", with: "\u{00A0}").map(String.init).joined(separator: "\u{2060}")
    }
}

/// The composer's `@` menu, sharing its agent ranking with the command center's @ mode.
/// Served to the page at `/v1/complete/agents`.
@MainActor
enum Mentions {
    private static var agents: [BoardAgent] = []
    private static var loadedAt = Date.distantPast
    private static var snapshot: Lossy<BoardAgent>?
    private static var tag: String?
    private static var pending: Task<Void, Never>?

    static func reset() {
        invalidate()
        agents = []
        snapshot = nil
        tag = nil
    }

    /// Cached board agents for instant lookup in Command Center (`⌘P` / `⌘O`).
    static var cachedAgents: [BoardAgent] { agents }
    /// Moves each time `cachedAgents` is loaded again.
    private(set) static var loads = 0

    private static func load(_ model: AppModel) async {
        guard Date().timeIntervalSince(loadedAt) > 30 else { return }
        if let pending { return await pending.value }
        let task = Task {
            defer { if !Task.isCancelled { pending = nil } }
            await model.waitForVisibleLoads()
            guard !Task.isCancelled,
                  let (list, newTag) = try? await model.api.snapshot("/api/agents?view=mentions", tag: tag, cached: snapshot, timeout: 30),
                  !Task.isCancelled else { return }
            snapshot = list
            tag = newTag
            install(list, model: model)
        }
        pending = task
        await task.value
    }

    private static func install(_ list: Lossy<BoardAgent>, model: AppModel) {
        agents = list.items
        loads += 1
        loadedAt = Date()
        model.setBoardLabels(Dictionary(agents.map { ($0.name, BoardLabel(label: $0.label, session: $0.session)) },
                                        uniquingKeysWith: { a, _ in a }))
        model.setBoardRetired(Dictionary(agents.flatMap { a in a.retired.map { ($0, a.name) } },
                                         uniquingKeysWith: { a, _ in a }))
    }

    /// A new board identity or a completed turn can make cached ranking data obsolete.
    static func invalidate() {
        pending?.cancel()
        pending = nil
        loadedAt = .distantPast
    }

    static func refresh(_ model: AppModel) async { await load(model) }

    /// What a page asks for its agent chips (`ChatWebHost.mentionProvider`, `/v1/agent-labels`).
    static func provider(_ model: AppModel) -> () async -> Data {
        { [model] in await labels(model: model) }
    }

    /// Every agent's name by its id, where they differ (a sent "@id" reads as "@name" in the
    /// transcript), and every agent's mark by its id and by its conversation.
    static func labels(model: AppModel) async -> Data {
        await load(model)
        var labels: [String: String] = [:]
        var looks: [String: [String: String]] = [:]
        for a in agents {
            if a.label != a.name { labels[a.name] = a.label }
            let look = look(a, model: model)
            var row = ["shape": look.shape, "color": look.hex, "name": a.name, "label": a.label]
            if let s = a.session { row["conversation"] = s; looks[s] = row }
            looks[a.name] = row
            // A conversation it left behind still names it in older messages: the chip resolves to
            // this agent and opens its current conversation, never the retired one.
            for old in a.retired where looks[old] == nil { looks[old] = row }
        }
        return (try? JSONSerialization.data(withJSONObject: ["labels": labels, "looks": looks, "pending": false])) ?? Data("{\"labels\":{}}".utf8)
    }

    /// Snapshot the focused conversation once per query. A fresh peer may predate the board cache.
    @MainActor
    struct Ranking {
        let me: String?
        let peers: [String: PeerAgent]
        let pinned: Set<String>
        let model: AppModel
        let now: Double
        let usage: [String: [Double]]

        init(session: String?, model: AppModel, now: Double, usage: [String: [Double]]) {
            self.model = model
            self.now = now
            self.usage = usage
            me = session.flatMap { id in model.boardIDs[id] ?? Mentions.cachedAgents.first { $0.session == id }?.name }
            let rows = session.map { model.peers(for: $0) } ?? []
            peers = Dictionary(rows.filter { !$0.isSubagent }.map { ($0.name, $0) }, uniquingKeysWith: { a, _ in a })
            pinned = Set(model.sessions.filter(\.isPinned).map(\.id))
        }

        func item(name: String, session: String?, texts: [String], board: BoardAgent?) -> PaletteRank.Item {
            let peer = peers[name]
            let state = peer.map { model.agentState($0) } ?? board.flatMap { model.agentState($0) }
                ?? session.flatMap { model.agentState($0) }
            let isPinned = session.map(pinned.contains) == true || board?.isPinned == true
            let brief = board?.briefTitle ?? peer?.brief ?? ""
            let active = state?.isBusy == true || state == .asking
            return PaletteRank.Item(
                texts: texts, extra: brief.isEmpty ? [] : [brief],
                relation: me == name ? .target : PaletteRank.mentionRelation(isPeer: peer != nil, pinned: isPinned),
                uses: PaletteRank.usePoints(usage[Mentions.useKey(name, session: session)] ?? [], now: now),
                priority: AgentOrder.Priority(
                    own: me != nil && (peer?.spawnedBy ?? board?.spawnedBy) == me,
                    active: active && me != name,
                    lastWork: me == name ? nil : max(peer?.lastWork ?? 0, board?.lastWork ?? 0), now: now))
        }
    }

    /// One row of the composer's `@` menu.
    struct Row {
        var name: String
        var label: String
        var detail: String
        var session: String?
        var look: Look
    }

    /// The composer's `@` menu for the draft of conversation `session` (nil on Home) and the text after "@".
    static func rows(session: String?, query: String, model: AppModel) async -> [Row] {
        await load(model)
        let ranking = Ranking(session: session, model: model, now: Date().timeIntervalSince1970, usage: RecentUse.all())
        let candidates = agents.filter { $0.name != ranking.me && (session == nil || $0.session != session) }
        let items = candidates.map { a in
            ranking.item(name: a.name, session: a.session, texts: [a.label, a.name], board: a)
        }
        return PaletteRank.rank(items, query: query, limit: 30, mentions: true).map { i in
            let a = candidates[i]
            let detail = [a.name == a.label ? "" : "@" + a.name, a.briefTitle]
                .filter { !$0.isEmpty }.joined(separator: "  ")
            return Row(name: a.name, label: a.label, detail: detail, session: a.session, look: look(a, model: model))
        }
    }

    /// Picking an agent in the menu is a use of it, as opening it is.
    static func picked(_ name: String, session: String?) {
        RecentUse.note(useKey(name, session: session))
    }

    private static func useKey(_ name: String, session: String?) -> String { session ?? "agent:" + name }

    /// Its mark: the chat list's (`AppModel.look(of:)`), by its conversation.
    private static func look(_ a: BoardAgent, model: AppModel) -> Look {
        model.look(of: a.session ?? a.name)
    }
}
