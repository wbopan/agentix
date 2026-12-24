import Foundation

/// The command center's ranking order. All of its rules live in this file.
///
/// A row's score is how well the text matches (`matchPoints`) plus where the user is (`points`, by the
/// row's `relation`) plus how much he used it lately (`usePoints`). The match steps are wide, so a
/// much better match (the whole name, the start of the name) wins over any place; between close
/// matches the place decides. Use lifts a row by one step of the place table at most.
/// Equal scores go by the loose match score, then by the order the rows came in, so equal rows never
/// trade places between keystrokes. With nothing typed only place and use count.
public enum PaletteRank {
    /// What a row is to the place the command center was opened from.
    public enum Relation {
        /// A command on the agent at the left of the field (rename, pin, archive, stop, details),
        /// or a page command while a web page or remote desktop is on screen.
        case action
        /// An agent pinned in the chat list.
        case pinned
        /// An agent that interacted with the target agent.
        case peer
        /// Any other command.
        case command
        /// Any other agent.
        case other
        /// The target itself.
        case target
    }

    /// The place table. Steps of 10; `usePoints` gives at most 15.
    public static func points(_ relation: Relation) -> Int {
        switch relation {
        case .action: 40
        case .pinned: 30
        case .peer: 20
        case .command, .other: 10
        case .target: 0
        }
    }

    /// Fallback for @ menus after work priority: interacted peers first, then pinned
    /// agents, then the rest. Same steps as `points`.
    public static func mentionPoints(_ relation: Relation) -> Int {
        switch relation {
        case .peer: 40
        case .pinned: 30
        default: 10
        }
    }

    public static func mentionRelation(isPeer: Bool, pinned: Bool) -> Relation {
        if isPeer { return .peer }
        if pinned { return .pinned }
        return .other
    }

    /// The match table: the whole name, its start, the start of a later word, anything looser.
    public static func matchPoints(_ tight: Fuzzy.Tight?) -> Int {
        switch tight {
        case .exact?: 60
        case .prefix?: 40
        case .word?: 20
        case nil: 0
        }
    }

    /// Commands that act on the target agent or its peers.
    public static let agentActions: Set<String> = [
        "pin", "pinUnder", "rename", "avatar", "changeModel", "stop", "archive", "copyID",
        "goToMember", "nextMember", "previousMember", "overview", "artifact",
    ]
    /// Commands about the pane's pages.
    public static let pageActions: Set<String> = ["newTab", "desktop", "closeTab"]

    /// Where the command center was opened.
    public struct Place {
        /// The agent commands act on; nil on Home.
        public var target: String?
        /// Agents pinned in the chat list (top-level and nested).
        public var pinned: Set<String> = []
        /// Agents that interacted with the target.
        public var peers: Set<String> = []
        /// A web page or remote desktop is on screen in the pane.
        public var pageOnScreen = false

        public init(
            target: String? = nil,
            pinned: Set<String> = [],
            peers: Set<String> = [],
            pageOnScreen: Bool = false
        ) {
            self.target = target
            self.pinned = pinned
            self.peers = peers
            self.pageOnScreen = pageOnScreen
        }
    }

    public static func relation(command id: String, at place: Place) -> Relation {
        if place.target != nil, agentActions.contains(id) { return .action }
        if place.pageOnScreen, pageActions.contains(id) { return .action }
        return .command
    }

    public static func relation(agent id: String, at place: Place) -> Relation {
        if id == place.target { return .target }
        if place.pinned.contains(id) { return .pinned }
        if place.peers.contains(id) { return .peer }
        return .other
    }

    /// Recent use: 4 for each use in the last day, 2 in the last week, 1 in the last 30 days, at most 15.
    public static func usePoints(_ times: [Double], now: Double) -> Int {
        let sum = times.reduce(0) { total, t in
            let age = now - t
            return total + (age < 86_400 ? 4 : age < 7 * 86_400 ? 2 : age < 30 * 86_400 ? 1 : 0)
        }
        return min(sum, 15)
    }

    public struct Item {
        /// The texts the query is matched against: the title and its aliases.
        public var texts: [String]
        /// Secondary texts such as brief titles. Never accept loose subsequences here.
        public var extra: [String] = []
        public var relation: Relation
        public var uses = 0
        public var priority: AgentOrder.Priority = .init(now: 0)

        public init(
            texts: [String],
            extra: [String] = [],
            relation: Relation,
            uses: Int = 0,
            priority: AgentOrder.Priority = .init(now: 0)
        ) {
            self.texts = texts
            self.extra = extra
            self.relation = relation
            self.uses = uses
            self.priority = priority
        }
    }

    private enum MentionMatch: Int {
        case brief, fuzzy, phonetic, substring, word, prefix, exact
    }

    /// Literal names and IDs always beat transliterations and descriptions, even for busy agents.
    /// A single letter in a long brief (or a pinyin initial) would match most of the board.
    private static func mentionMatch(_ term: String, _ item: Item) -> MentionMatch? {
        let fields = item.texts.map { $0.folding(options: .widthInsensitive, locale: nil).lowercased() }
        if fields.contains(term) { return .exact }
        if fields.contains(where: { $0.hasPrefix(term) }) { return .prefix }
        if fields.contains(where: { $0.contains(term) }) {
            return Fuzzy.tight(term, item.texts) != nil ? .word : .substring
        }
        guard term.count > 1 || term.first?.isASCII == false else { return nil }
        if Fuzzy.tight(term, item.texts) != nil { return .phonetic }
        if Fuzzy.score(term, item.texts) != nil { return .fuzzy }
        if item.extra.contains(where: { $0.localizedCaseInsensitiveContains(term) })
            || Fuzzy.tight(term, item.extra) != nil { return .brief }
        return nil
    }

    /// The indices of the items to show, best first: those that match `query`, or all of them when
    /// it is empty.
    public static func rank(_ items: [Item], query: String, limit: Int = 60,
                     mentions: Bool = false) -> [Int] {
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        let term = mentions ? trimmed.folding(options: .widthInsensitive, locale: nil).lowercased() : trimmed

        var scored: [(index: Int, match: Int, total: Int, score: Int)] = []
        for (i, item) in items.enumerated() {
            let place = (mentions ? mentionPoints(item.relation) : points(item.relation)) + item.uses
            if term.isEmpty {
                scored.append((i, 0, place, 0))
            } else if mentions {
                if let match = mentionMatch(term, item) {
                    scored.append((i, match.rawValue, place, 0))
                }
            } else if let score = Fuzzy.score(term, item.texts) {
                let tight = [Fuzzy.tight(term, item.texts), Fuzzy.tight(term, item.extra)].compactMap { $0 }.max()
                scored.append((i, 0, matchPoints(tight) + place, score))
            } else if let tight = Fuzzy.tight(term, item.extra) {
                scored.append((i, tight.rawValue, matchPoints(tight) + place, 0))
            }
        }
        scored.sort { a, b in
            // Only agent-only menus supply priority. Preserve the mixed command palette's scoring.
            if mentions {
                let (lhs, rhs) = (items[a.index].priority, items[b.index].priority)
                if a.match != b.match { return a.match > b.match }
                if lhs != rhs { return lhs < rhs }
            }
            if a.total != b.total { return a.total > b.total }
            if a.score != b.score { return a.score > b.score }
            return a.index < b.index
        }
        return scored.prefix(limit).map(\.index)
    }
}
