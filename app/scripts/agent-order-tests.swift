// Unit tests for AgentOrder.overviewList / rankSignature / rankRows (flat peer model).
// Run by scripts/agent-state-check.js, compiled with Swarm/AgentOrder.swift, Swarm/RecentUse.swift,
// and Swarm/Models.swift.
import Foundation

var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

func peer(
    _ name: String,
    session: String? = nil,
    state: String = "waiting",
    lastTs: Double? = nil
) -> PeerAgent {
    PeerAgent(
        name: name,
        session: session ?? "conv-\(name)",
        state: state,
        lastTs: lastTs
    )
}

func subagent(
    _ name: String,
    session: String? = nil,
    parentConversation: String? = "conv-self",
    state: String = "working",
    since: Double? = nil
) -> PeerAgent {
    PeerAgent(
        name: name,
        session: session ?? "sub-\(name)",
        state: state,
        subagent: true,
        parentConversation: parentConversation,
        since: since
    )
}

let now: Double = 1_700_000_000

// 1. Active/asking peers come first, then idle peers by recency; self and nested subagents excluded.
do {
    let selfPeer = peer("self-agent", session: "conv-self", state: "waiting", lastTs: now)
    let pOld = peer("peer-old", session: "c-old", state: "waiting", lastTs: now - 3600)
    let pRecent = peer("peer-recent", session: "c-recent", state: "waiting", lastTs: now - 120)
    let pBusy = peer("peer-busy", session: "c-busy", state: "working", lastTs: now - 1800)
    let pAsk = peer("peer-ask", session: "c-ask", state: "asking", lastTs: now - 900)
    let subDirect = subagent("Direct Sub", session: "c-sub", parentConversation: "conv-self", state: "working", since: now - 60)
    let subNested = subagent("Nested Sub", session: "c-nested", parentConversation: "c-busy", state: "working", since: now - 10)
    let all = [selfPeer, pOld, pRecent, pBusy, pAsk, subDirect, subNested]

    let rank = AgentOrder.rank(AgentOrder.rankRows(for: all), opens: [:], now: now)
    let listed = AgentOrder.overviewList(
        peers: all,
        selfSessionID: "conv-self",
        selfBoardID: "self-agent",
        rank: rank,
        isActive: { $0.state == "working" || $0.state == "asking" }
    )
    let names = listed.map(\.name)
    check(names == ["Direct Sub", "peer-ask", "peer-busy", "peer-recent", "peer-old"],
          "expected active/asking by recency then idle by recency, got \(names)")
}

// 2. Newly appearing peer not yet in `rank` floats ahead of older ranked peers in its group.
do {
    let pRanked = peer("p-ranked", session: "c-ranked", state: "waiting", lastTs: now - 600)
    let pNew = peer("p-new", session: "c-new", state: "waiting", lastTs: now - 5)
    let oldRank = AgentOrder.rank(AgentOrder.rankRows(for: [pRanked]), opens: [:], now: now)
    let listed = AgentOrder.overviewList(
        peers: [pRanked, pNew],
        selfSessionID: "conv-self",
        selfBoardID: nil,
        rank: oldRank,
        isActive: { _ in false }
    )
    check(listed.map(\.name) == ["p-new", "p-ranked"],
          "unranked new peer should float ahead of older ranked peer, got \(listed.map(\.name))")
}

// 3. Deduplication and rankSignature sensitivity to state / timestamp changes.
do {
    let p1 = peer("p1", session: "c-1", state: "waiting", lastTs: now - 300)
    let p2 = peer("p1", session: "c-1", state: "working", lastTs: now - 300)
    let s1 = subagent("Sub A", session: "c-s1", parentConversation: "conv-self", state: "working", since: now - 30)
    check(AgentOrder.rankSignature(for: [p1]) != AgentOrder.rankSignature(for: [p2]),
          "rankSignature changes when peer state changes")
    check(AgentOrder.rankSignature(for: [p1]) != AgentOrder.rankSignature(for: [p1, s1]),
          "rankSignature changes when a subagent starts")

    let dup = AgentOrder.overviewList(
        peers: [p1, p1, s1, s1],
        selfSessionID: "conv-self",
        selfBoardID: nil,
        rank: [],
        isActive: { $0.state == "working" }
    )
    check(dup.map(\.id) == ["c-s1", "c-1"], "duplicate ids must be excluded, got \(dup.map(\.id))")
}

// Work timestamps and spawn provenance are independent of mentions and last interaction.
do {
    var cold = peer("cold", lastTs: now)
    cold.spawnedBy = "me"
    cold.lastWork = now - 601
    var mine = peer("mine")
    mine.spawnedBy = "me"
    mine.lastWork = now - 600
    var live = peer("live", state: "working")
    live.spawnedBy = "me"
    var other = peer("other", state: "working")
    other.direct = true
    other.spawnedBy = "someone"
    var recent = peer("recent")
    recent.lastWork = now - 1
    let rows = [cold, other, recent, mine, live]
    func names(_ owner: String?, _ time: Double) -> [String] {
        AgentOrder.overviewList(peers: rows, selfSessionID: "self", selfBoardID: owner,
                                rank: rows.map(\.id), now: time, isActive: { $0.state == "working" }).map(\.name)
    }
    check(names("me", now) == ["live", "mine", "other", "recent", "cold"], "inclusive 10 minute boundary")
    check(names("me", now + 1) == ["live", "other", "recent", "cold", "mine"], "expired work loses boost")
    check(names(nil, now) == ["other", "live", "recent", "mine", "cold"], "no owner means no creator boost")
}

print(failures == 0 ? "agent order tests: ok" : "agent order tests: \(failures) failed")
exit(failures == 0 ? 0 : 1)
