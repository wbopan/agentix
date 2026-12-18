// Unit tests for OptimisticStore anti-snapback projection and failure rollback.
// Run by scripts/agent-state-check.js, which compiles this with Swarm/Models.swift and Swarm/OptimisticMutations.swift.
import Foundation

nonisolated(unsafe) var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

func makeSummary(
    id: String,
    title: String = "Chat",
    pin: String? = "toplevel",
    pinOrder: Double? = 1000,
    pinFolded: Bool? = false,
    working: Bool = false,
    waitingOnYou: Bool = false,
    model: String? = "opus",
    shape: String? = nil,
    color: String? = nil
) -> SessionSummary {
    SessionSummary(
        id: id,
        title: title,
        working: working,
        pose: working ? "working" : nil,
        waitingOnYou: waitingOnYou,
        pin: pin,
        pinOrder: pinOrder,
        pinFolded: pinFolded,
        hasSubs: true,
        nextWake: 9999,
        updated: 1000,
        preview: "hi",
        model: model,
        shape: shape,
        color: color
    )
}

func makeState(
    id: String,
    title: String = "Chat",
    pin: String? = "toplevel",
    pinOrder: Double? = 1000,
    pinFolded: Bool? = false,
    working: Bool = false,
    waitingOnYou: Bool = false,
    model: String? = "opus",
    shape: String? = nil,
    color: String? = nil
) -> SessionState {
    SessionState(
        id: id,
        title: title,
        working: working,
        pose: working ? "working" : nil,
        waitingOnYou: waitingOnYou,
        pin: pin,
        pinOrder: pinOrder,
        pinFolded: pinFolded,
        hasSubs: true,
        updated: 1000,
        preview: "hi",
        model: model,
        shape: shape,
        color: color,
        nextWake: 9999,
        nextWakeTitle: "Check"
    )
}

func makePeer(id: String, name: String, state: String = "working", shape: String? = nil, color: String? = nil) -> PeerAgent {
    PeerAgent(name: name, displayName: name, session: id, state: state, pose: state == "working" ? "working" : nil, shape: shape, color: color)
}

// 1. Optimistic archive: stale in-flight list snapshot (before & right after commit) cannot snap row back.
do {
    var store = OptimisticStore()
    let host = makeSummary(id: "host", title: "Lead", pin: "toplevel", pinOrder: 1000, working: true)
    let kid = makeSummary(id: "kid", title: "Worker", pin: "lead", pinOrder: 1000)
    let other = makeSummary(id: "other", title: "Other", pin: "toplevel", pinOrder: 2000)
    let staleServerList = [host, kid, other]

    // List fetch #1 starts BEFORE archive begins.
    let staleFetchVersion = store.version
    let tok = store.begin(.archive(id: "host", promotedChildren: [PromotedChild(id: "kid", order: 3000)]))

    // While archive is in-flight, stale snapshot arrives -> host stays removed, kid stays promoted.
    let duringFlight = store.applyToList(staleServerList, fetchVersion: staleFetchVersion, now: 100)
    check(duringFlight.map(\.id) == ["kid", "other"], "in-flight stale list must not re-add archived host")
    check(duringFlight.first(where: { $0.id == "kid" })?.pin == "toplevel", "promoted child stays toplevel during archive")
    check(duringFlight.first(where: { $0.id == "kid" })?.pinOrder == 3000, "promoted child keeps tail pinOrder")
    check(store.isArchived("host", now: 100), "isArchived true while in-flight")

    // Archive HTTP succeeds and commits.
    store.commit(tok, now: 101)

    // Another slow snapshot started BEFORE commit still cannot snap host back.
    let lateStale = store.applyToList(staleServerList, fetchVersion: staleFetchVersion, now: 102)
    check(lateStale.map(\.id) == ["kid", "other"], "stale snapshot started before commit must not snap archived host back")
    check(!store.isEmpty, "committed entry stays until a post-commit snapshot arrives")

    // Fresh list fetch started AT commit version reconciles and prunes the committed entry.
    let freshFetchVersion = store.version
    let freshServerList = [
        makeSummary(id: "other", title: "Other", pin: "toplevel", pinOrder: 2000),
        makeSummary(id: "kid", title: "Worker", pin: "toplevel", pinOrder: 3000),
    ]
    let reconciled = store.applyToList(freshServerList, fetchVersion: freshFetchVersion, now: 103)
    check(reconciled.map(\.id) == ["other", "kid"], "fresh post-commit list applies cleanly")
    check(store.isEmpty, "committed entry pruned after post-commit snapshot reconciles")
}

// 2. Archive protects SSE state, in-flight detail loads, and peers; re-pinning clears isArchived.
do {
    var store = OptimisticStore()
    let detailFetchVersion = store.version
    let tok = store.begin(.archive(id: "s1", promotedChildren: []))

    let staleSSE = makeState(id: "s1", pin: "toplevel", working: true, waitingOnYou: true)
    let projectedSSE = store.applyToSSEState(staleSSE, now: 200)
    check(!projectedSSE.working && !projectedSSE.waitingOnYou, "SSE state during archive stays idle")
    check(projectedSSE.pin == "none" && projectedSSE.hasSubs == false && projectedSSE.nextWake == nil && projectedSSE.pose == nil, "SSE state clears archive fields")

    let projectedDetail = store.applyToDetail(staleSSE, fetchVersion: detailFetchVersion, now: 200)
    check(projectedDetail.pin == "none" && !projectedDetail.working, "stale in-flight detail load stays archived")

    let peers = store.applyToPeers([makePeer(id: "s1", name: "a1", state: "working")], now: 200)
    check(peers[0].state == "idle" && peers[0].pose == nil, "archived peer shows idle")

    store.commit(tok, now: 201)
    check(store.isArchived("s1", now: 202), "isArchived stays true within SSE grace window")
    check(!store.isArchived("s1", now: 201 + OptimisticStore.sseGraceSeconds + 0.1), "isArchived expires after SSE grace window")

    // Re-pinning within the grace window supersedes archived state.
    let repinRow = makeSummary(id: "s1", pin: "toplevel", pinOrder: 5000)
    store.commitImmediate(.setPin(id: "s1", target: "toplevel", order: 5000, promotedChildren: [], fallbackRow: repinRow), now: 202)
    check(!store.isArchived("s1", now: 202.5), "newer pin supersedes prior archive")
}

// 3. Failure rollback restores prior list state cleanly and never clobbers newer concurrent mutations.
do {
    var store = OptimisticStore()
    let baseline = [
        makeSummary(id: "h1", title: "Old Title", pin: "toplevel", pinOrder: 1000, pinFolded: false),
        makeSummary(id: "c1", title: "Child", pin: "h1", pinOrder: 1000),
    ]

    // Archive fails -> rollback restores host and child.
    let archTok = store.begin(.archive(id: "h1", promotedChildren: [PromotedChild(id: "c1", order: 2000)]))
    let afterArch = store.projectList(baseline, now: 300)
    check(afterArch.map(\.id) == ["c1"] && afterArch[0].pin == "toplevel", "archive projects before failure")

    store.fail(archTok)
    let rolledBack = store.projectList(baseline, now: 301)
    check(rolledBack == baseline, "archive rollback restores exact baseline host + child")

    // Concurrent renames: first fails, second stays in flight -> second must NOT be clobbered.
    let r1 = store.begin(.organize(id: "h1", title: .set("First"), shape: .unchanged, color: .unchanged))
    let r2 = store.begin(.organize(id: "h1", title: .set("Second"), shape: .unchanged, color: .unchanged))
    store.fail(r1)
    let afterR1Fail = store.projectList(baseline, now: 302)
    check(afterR1Fail.first(where: { $0.id == "h1" })?.title == "Second", "failing older rename preserves newer rename")
    store.fail(r2)
    let afterR2Fail = store.projectList(baseline, now: 303)
    check(afterR2Fail.first(where: { $0.id == "h1" })?.title == "Old Title", "failing all renames restores original title")
}

// 4. All sibling operations: unpin, fold/expand, reorder, avatar (including clear to nil), model switch.
do {
    var store = OptimisticStore()
    let s1 = makeSummary(id: "s1", title: "Alpha", pin: "toplevel", pinOrder: 1000, pinFolded: false, model: "opus", shape: "flask", color: "#112233")
    let s2 = makeSummary(id: "s2", title: "Beta", pin: "toplevel", pinOrder: 2000, pinFolded: false, model: "sonnet")
    let s3 = makeSummary(id: "s3", title: "Gamma", pin: "toplevel", pinOrder: 3000)
    let stale = [s1, s2, s3]
    let v0 = store.version

    let foldTok = store.begin(.setFolded(hostID: "s1", folded: true))
    let reorderTok = store.begin(.reorder(order: ["s2", "s1"]))
    let unpinTok = store.begin(.setPin(id: "s3", target: "none", order: 0, promotedChildren: [], fallbackRow: nil))
    let avatarTok = store.begin(.organize(id: "s1", title: .set("Alpha 2"), shape: .set(nil), color: .set("#445566")))
    let modelTok = store.begin(.setModel(id: "s2", model: "gemini-4-neon"))

    let listOut = store.applyToList(stale, fetchVersion: v0, now: 400)
    check(listOut.map(\.id) == ["s1", "s2"], "unpinned s3 stays hidden on stale list")
    let out1 = listOut.first(where: { $0.id == "s1" })!
    let out2 = listOut.first(where: { $0.id == "s2" })!
    check(out1.pinFolded == true, "fold state preserved on stale list")
    check(out2.pinOrder == 1000 && out1.pinOrder == 2000, "reorder ranks preserved on stale list")
    check(out1.title == "Alpha 2", "rename preserved on stale list")
    check(out1.shape == nil && out1.color == "#445566", "avatar clear-to-nil and color preserved on stale list")
    check(out2.model == "gemini-4-neon", "optimistic model preserved on stale list")

    let st1 = store.applyToSSEState(makeState(id: "s1", title: "Alpha", pinFolded: false, shape: "flask", color: "#112233"), now: 400)
    check(st1.title == "Alpha 2" && st1.pinFolded == true && st1.shape == nil && st1.color == "#445566", "SSE state preserves fold, rename, and avatar")
    let st2 = store.applyToDetail(makeState(id: "s2", model: "sonnet"), fetchVersion: v0, now: 400)
    check(st2.model == "gemini-4-neon", "in-flight detail load preserves optimistic model")
    let peerOut = store.applyToPeers([makePeer(id: "s1", name: "alpha", shape: "flask", color: "#112233")], now: 400)
    check(peerOut[0].displayName == "Alpha 2" && peerOut[0].shape == nil && peerOut[0].color == "#445566", "peers preserve rename and avatar")

    // Fail model switch only -> s2 reverts to sonnet while s1 edits remain intact.
    store.fail(modelTok)
    let afterModelFail = store.projectList(stale, now: 401)
    check(afterModelFail.first(where: { $0.id == "s2" })?.model == "sonnet", "failed model switch rolls back to sonnet")
    check(afterModelFail.first(where: { $0.id == "s1" })?.title == "Alpha 2", "unrelated mutations stay intact")

    // Commit remaining and verify listGraceSeconds safety expiry prevents leaks.
    store.commit(foldTok, now: 401)
    store.commit(reorderTok, now: 401)
    store.commit(unpinTok, now: 401)
    store.commit(avatarTok, now: 401)
    _ = store.applyToList(stale, fetchVersion: v0, now: 401 + OptimisticStore.listGraceSeconds + 1)
    check(store.isEmpty, "expired committed entries prune cleanly even if fetchVersion lags")
}

// 5. commitImmediate protects pinByCreator against an earlier in-flight list fetch.
do {
    var store = OptimisticStore()
    let v0 = store.version
    let added = makeSummary(id: "new-pin", title: "Pinned", pin: "toplevel", pinOrder: 500)
    store.commitImmediate(.setPin(id: "new-pin", target: "toplevel", order: 500, promotedChildren: [], fallbackRow: added), now: 500)
    let staleOut = store.applyToList([makeSummary(id: "existing", pinOrder: 1000)], fetchVersion: v0, now: 501)
    check(staleOut.contains(where: { $0.id == "new-pin" && $0.pinOrder == 500 }), "stale in-flight list cannot drop newly pinned row")
}

if failures > 0 {
    print("optimistic-mutations tests: \(failures) FAILED")
    exit(1)
}
print("optimistic-mutations tests: PASSED")
