import Foundation

/// The order of the Overview's Interacted Agents list: worker priority first, then newest
/// interaction time with a light lift for agents the user opened often in the last week (the user:
/// "frecency, but mainly recency").
///
/// A row's age (now minus the time it shows) is divided by a lift of 1 + 0.1 per open, at most 1.4
/// (four opens). So an often-opened agent passes one up to 1.4 times newer (13m over 10m, 1d over
/// 18h) and never one much newer (13m stays under 8m). Ages under a minute count as a minute, so
/// rows that are all "now" keep their recency order.
public enum AgentOrder {
    public static let workWindow: Double = 10 * 60

    /// Smaller sorts first. A creator association expires as a ranking signal when work goes cold.
    /// Keep in sync with Board.orderPeers, which truncates large lists on the server.
    public struct Priority: Comparable {
        public let tier: Int
        public let work: Double

        public init(own: Bool = false, active: Bool = false, lastWork: Double? = nil, now: Double) {
            let last = lastWork ?? 0
            if active { tier = own ? 0 : 2 }
            else if last > 0 && now - last <= workWindow { tier = own ? 1 : 3 }
            else { tier = 4 }
            work = tier == 4 ? 0 : last
        }

        public static func < (a: Self, b: Self) -> Bool {
            a.tier != b.tier ? a.tier < b.tier : a.work > b.work
        }
    }

    public static let window: Double = 7 * 86_400
    public static let perOpen = 0.1
    public static let maxOpens = 4

    /// Ids by rank, best first. `at` is the time each row shows; ties keep the given order.
    public static func rank(_ rows: [(id: String, at: Double)], opens: [String: Int], now: Double) -> [String] {
        func score(_ r: (id: String, at: Double)) -> Double {
            let age = max(now - r.at, 60)
            let lift = 1 + perOpen * Double(min(opens[r.id] ?? 0, maxOpens))
            return age / lift
        }
        return rows.enumerated()
            .sorted { a, b in
                let (sa, sb) = (score(a.element), score(b.element))
                return sa != sb ? sa < sb : a.offset < b.offset
            }
            .map(\.element.id)
    }

    /// Opens in the last week, by conversation id (`RecentUse`).
    public static func recentOpens(now: Double = Date().timeIntervalSince1970) -> [String: Int] {
        RecentUse.counts(within: window, now: now)
    }

    public static func rankKey(_ p: PeerAgent) -> String { p.session ?? p.name }

    /// What re-sorts the Agents list: a peer or subagent coming or going, a newer interaction, or a state change.
    public static func rankSignature(for peers: [PeerAgent]) -> String {
        peers
            .map { "\(rankKey($0)):\(Int($0.effectiveTs)):\($0.state)" }
            .joined(separator: ",")
    }

    /// Timestamp inputs for `rank(...)` covering both regular peers and running subagents.
    public static func rankRows(for peers: [PeerAgent]) -> [(id: String, at: Double)] {
        peers.map { (id: rankKey($0), at: $0.effectiveTs) }
    }

    /// Builds the Overview's Interacted Agents rows for a conversation:
    /// 1. Direct built-in subagents and regular peers that interacted with this conversation
    ///    (excluding second-level subagents whose `parent` is another peer), deduplicated by id.
    /// 2. Ordered by shared work priority, then by interaction and opens via `rank`
    ///    (newly appearing peers not yet in `rank` float to the top of their group).
    public static func overviewList(
        peers: [PeerAgent],
        selfSessionID: String,
        selfBoardID: String?,
        rank: [String],
        now: Double = Date().timeIntervalSince1970,
        isActive: (PeerAgent) -> Bool
    ) -> [PeerAgent] {
        let rankIndex = Dictionary(rank.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        var seen = Set<String>()
        var eligible: [PeerAgent] = []
        for p in peers {
            if p.session == selfSessionID { continue }
            if let selfBoardID, !selfBoardID.isEmpty, p.name == selfBoardID, !p.isSubagent { continue }
            // Keep subagents belonging to this conversation; skip nested subagents of another peer.
            if p.isSubagent, let parentConv = p.parentConversation, parentConv != selfSessionID { continue }
            if seen.insert(p.id).inserted {
                eligible.append(p)
            }
        }
        let priorities = eligible.map { p in
            Priority(own: p.isSubagent || (selfBoardID != nil && p.spawnedBy == selfBoardID),
                     active: isActive(p), lastWork: p.lastWork, now: now)
        }
        return eligible.enumerated()
            .sorted { a, b in
                let (pa, pb) = (priorities[a.offset], priorities[b.offset])
                if pa != pb { return pa < pb }
                let (ra, rb) = (rankIndex[rankKey(a.element)] ?? -1, rankIndex[rankKey(b.element)] ?? -1)
                return ra != rb ? ra < rb : a.offset < b.offset
            }
            .map(\.element)
    }
}
