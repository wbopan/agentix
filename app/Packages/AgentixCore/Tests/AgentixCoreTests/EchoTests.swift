// Unit tests for SessionDetail.dropEchoes: your message never shows twice once its saved copy lands.
import Foundation
import Testing
@testable import AgentixCore

private func state() -> SessionState {
    SessionState(id: "c", title: "", cwd: nil, source: "cli", swarm: nil, working: true,
                 waitingOnYou: false, updated: 0, preview: "", model: nil,
                 shape: nil, color: nil, models: nil, question: nil, canSend: true, offline: nil)
}

private func user(_ id: String, _ text: String, ts: Double, ord: Double, live: Bool? = nil, local: String? = nil, images: Int = 0) -> Item {
    var it = Item(id: id, ord: ord, kind: "user", text: text, ts: ts, live: live, local: local)
    if images > 0 { it.media = (0..<images).map { MediaItem(id: "\(id)-\($0)", name: "p.jpg", mime: "image/jpeg", url: "u", thumbUrl: "u") } }
    return it
}

private func makeItem(_ id: String, kind: String, text: String = "", ts: Double? = nil, ord: Double, live: Bool? = nil, local: String? = nil) -> Item {
    Item(id: id, ord: ord, kind: kind, text: text, ts: ts, live: live, local: local)
}

@Suite("Echo")
@MainActor
struct EchoTests {
    @Test("Your message never shows twice once its saved copy lands")
    func messageNeverShowsTwice() {
        var d = SessionDetail(state: state(), items: [user("live1", "这是什么建筑群", ts: 100, ord: 2_050_000_001, live: true, images: 1)])
        d.apply(upsert: [user("s1", "这是什么建筑群", ts: 101, ord: 1, images: 1)], remove: [])
        #expect(d.items.map(\.id) == ["s1"], "saved copy replaces the live one: \(d.items.map(\.id))")

        // The app's own copy, then the saved copy, without the live one ever arriving.
        d = SessionDetail(state: state(), items: [user("local1", "hi", ts: 200, ord: 3_000_000_001, local: "sending")])
        d.apply(upsert: [user("s2", "hi", ts: 199, ord: 2)], remove: [])
        #expect(d.items.map(\.id) == ["s2"], "saved copy replaces the local one")

        // The live copy arriving after the saved one (a late reply to the send) does not come back.
        d.apply(upsert: [user("live2", "hi", ts: 199, ord: 2_050_000_002, live: true)], remove: [])
        #expect(d.items.map(\.id) == ["s2"], "late live copy dropped: \(d.items.map(\.id))")

        // The same words sent again later are a new message, not an echo of the old one.
        d = SessionDetail(state: state(), items: [user("s3", "ok", ts: 100, ord: 3)])
        d.apply(upsert: [user("local2", "ok", ts: 500, ord: 3_000_000_002, local: "sending")], remove: [])
        #expect(d.items.count == 2, "a repeat sent minutes later stays")

        // Two quick "ok"s, one saved so far: one sending copy stays.
        d = SessionDetail(state: state(), items: [user("local3", "ok", ts: 600, ord: 3_000_000_003, local: "sending"),
                                                  user("local4", "ok", ts: 601, ord: 3_000_000_004, local: "sending")])
        d.apply(upsert: [user("s4", "ok", ts: 600, ord: 4)], remove: [])
        #expect(d.items.filter { $0.local != nil }.count == 1, "one saved copy absorbs one sending copy")

        // A photo with no text is not the echo of a text message.
        d = SessionDetail(state: state(), items: [user("local5", "", ts: 700, ord: 3_000_000_005, local: "sending", images: 1)])
        d.apply(upsert: [user("s5", "", ts: 700, ord: 5)], remove: [])
        #expect(d.items.count == 2, "image count must match")

        // A queued repeat of a message sent seconds earlier is NOT dropped as an echo of the saved one.
        var qItem = user("local6", "继续", ts: 820, ord: 3_000_000_006, live: true, local: "sending")
        qItem.queued = true
        d = SessionDetail(state: state(), items: [user("s6", "继续", ts: 800, ord: 6)])
        d.apply(upsert: [qItem], remove: [])
        #expect(d.items.count == 2 && d.items.last?.queued == true, "queued repeat must not be dropped as echo")

        // 1. Cross-machine move / runner restart: old live error stays in cache, new runner upserts a new reply without removing old live id.
        d = SessionDetail(state: state(), items: [
            user("s10", "old msg", ts: 900, ord: 40),
            makeItem("live42", kind: "error", text: "Internal error: You've hit your 5-hour limit", ts: 905, ord: 2_100_000_042, live: true),
        ])
        d.apply(upsert: [
            user("s11", "接下来你都先派遣 neon agent 吧", ts: 1200, ord: 44),
            makeItem("s12a", kind: "agent", text: "好，今天起我派的活一律用 neon。", ts: 1210, ord: 49),
        ], remove: [])
        #expect(d.items.map(\.id) == ["s10", "s11", "s12a"], "stale live error dropped when newer reply arrives: \(d.items.map(\.id))")

        // 2. Old live error is dropped as soon as a newer thought or tool step arrives.
        d = SessionDetail(state: state(), items: [
            makeItem("live43", kind: "error", text: "Internal error", ts: 1000, ord: 2_100_000_043, live: true),
        ])
        d.apply(upsert: [makeItem("s20t", kind: "thought", text: "thinking", ts: 1002, ord: 80)], remove: [])
        #expect(d.items.map(\.id) == ["s20t"], "stale live error dropped when newer thought arrives: \(d.items.map(\.id))")

        // 3. Old live error is dropped as soon as a new non-queued sending/live user message starts a new turn.
        d = SessionDetail(state: state(), items: [
            makeItem("live44", kind: "error", text: "Internal error", ts: 1000, ord: 2_100_000_044, live: true),
        ])
        d.apply(upsert: [user("local9", "retry", ts: 1001, ord: 3_000_000_009, local: "sending")], remove: [])
        #expect(d.items.map(\.id) == ["local9"], "stale live error dropped when user starts a new turn: \(d.items.map(\.id))")

        // 4. Current failed turn's live error is NOT dropped by its own turn's earlier user/thought/tool items
        //    or by its own user message landing slightly after the error, nor by a failed local message or queued item.
        var queuedMsg = user("live50", "later", ts: 1005, ord: 2_050_000_050, live: true)
        queuedMsg.queued = true
        d = SessionDetail(state: state(), items: [
            user("s30", "ask", ts: 998, ord: 120),
            makeItem("s31t", kind: "thought", text: "trying", ts: 999, ord: 124),
            makeItem("s32", kind: "tool", text: "", ts: 999.5, ord: 128),
            makeItem("s33", kind: "error", text: "api error", ts: 1000, ord: 132),
        ])
        d.apply(upsert: [
            makeItem("live45", kind: "error", text: "Internal error", ts: 1000, ord: 2_100_000_045, live: true),
            user("s34", "same turn late flush", ts: 1000.5, ord: 136),
            user("local10", "offline", ts: 1005, ord: 3_000_000_010, local: "failed"),
            queuedMsg,
        ], remove: [])
        #expect(d.items.contains(where: { $0.id == "live45" }), "current turn live error must remain visible: \(d.items.map(\.id))")

        // 5. Persisted errors (live == nil) are part of transcript history and are NEVER dropped.
        d = SessionDetail(state: state(), items: [
            makeItem("s40", kind: "error", text: "You've hit your 5-hour limit", ts: 900, ord: 160),
        ])
        d.apply(upsert: [makeItem("s41a", kind: "agent", text: "done", ts: 1200, ord: 165)], remove: [])
        #expect(d.items.map(\.id) == ["s40", "s41a"], "persisted error must stay in history: \(d.items.map(\.id))")

        // 6. A newer live error supersedes an older live error instead of stacking two at the bottom.
        d = SessionDetail(state: state(), items: [
            makeItem("live46", kind: "error", text: "old error", ts: 1000, ord: 2_100_000_046, live: true),
        ])
        d.apply(upsert: [
            makeItem("live47", kind: "error", text: "new error", ts: 1010, ord: 2_100_000_047, live: true),
        ], remove: [])
        #expect(d.items.map(\.id) == ["live47"], "newer live error supersedes older live error: \(d.items.map(\.id))")

        // 7. Full refresh (AppModel.load) calling dropStaleLiveErrors directly also clears a stale live error.
        d = SessionDetail(state: state(), items: [
            makeItem("s50a", kind: "agent", text: "fresh reply", ts: 1500, ord: 201),
            makeItem("live48", kind: "error", text: "stale", ts: 1000, ord: 2_100_000_048, live: true),
        ])
        d.dropStaleLiveErrors()
        #expect(d.items.map(\.id) == ["s50a"], "dropStaleLiveErrors clears stale error on full load: \(d.items.map(\.id))")

        // A reset can be followed by a snapshot of the question and then only the final state.
        var asking = state()
        asking.preview = "Question"
        var finished = asking
        finished.working = false
        finished.preview = "Answer now"
        d = SessionDetail(state: asking, items: [user("s0", "Question", ts: 1, ord: 0)])
        #expect(d.missingUpdate(finished, receivedItems: false, progress: nil), "a state cannot substitute for a missing answer")
        var idle = asking
        idle.working = false
        #expect(d.missingUpdate(idle, receivedItems: false, progress: nil), "idle alone with no delta")
        var unread = asking
        unread.unreadAt = 5
        #expect(d.missingUpdate(unread, receivedItems: false, progress: nil), "unread alone with no delta")
        #expect(!d.missingUpdate(asking, receivedItems: false, progress: nil), "duplicate state")
        var partial = finished
        partial.working = true
        #expect(d.missingUpdate(partial, receivedItems: true, progress: nil), "other deltas cannot cover a missing preview")
        let answer = makeItem("s2a", kind: "agent", text: "Answer\n  now", ts: 3, ord: 2)
        d.apply(upsert: [answer], remove: [])
        #expect(!d.missingUpdate(finished, receivedItems: true, progress: nil), "normal items then idle needs no fetch")
        d.state = partial
        #expect(!d.missingUpdate(finished, receivedItems: false, progress: nil), "idle after the matching answer needs no fetch")
        d.state = finished
        finished.unreadAt = 6
        #expect(!d.missingUpdate(finished, receivedItems: false, progress: nil), "delayed unread after matching answer")
        var checklist = makeItem("s1", kind: "tool", ts: 2, ord: 1)
        checklist.tool = ToolInfo(name: "update_steps")
        d.apply(upsert: [checklist], remove: [])
        #expect(d.missingUpdate(finished, receivedItems: true, progress: WorkProgress(updated: 1, groups: [])), "lost progress")
        #expect(!d.missingUpdate(finished, receivedItems: true, progress: WorkProgress(updated: 2, groups: [])), "progress arrived")

        // Explicit send_message (`user_message` tool) satisfies preview without triggering a redundant reload.
        var explicitWorking = state()
        explicitWorking.working = true
        explicitWorking.preview = "Question"
        var explicitDone = explicitWorking
        explicitDone.working = false
        explicitDone.preview = "First bubble Second bubble"
        var explicitDetail = SessionDetail(state: explicitWorking, items: [user("e0", "Question", ts: 1, ord: 0)])
        var explicitMsg = makeItem("e1", kind: "tool", ts: 2, ord: 1)
        explicitMsg.tool = ToolInfo(
            name: "user_message",
            status: "done",
            msg: .object(["bubbles": .array([.string("First bubble"), .string("Second bubble")])])
        )
        explicitDetail.apply(upsert: [explicitMsg], remove: [])
        #expect(!explicitDetail.missingUpdate(explicitDone, receivedItems: true, progress: nil), "explicit user_message bubbles match preview")
        #expect(!explicitDetail.missingUpdate(explicitDone, receivedItems: false, progress: nil), "explicit user_message idle state needs no reload")
        var explicitMismatch = explicitDone
        explicitMismatch.preview = "Different text"
        #expect(explicitDetail.missingUpdate(explicitMismatch, receivedItems: true, progress: nil), "mismatched explicit preview still reloads")
        var cardOnlyDone = explicitWorking
        cardOnlyDone.working = false
        cardOnlyDone.preview = "Deploy check"
        var cardOnlyMsg = makeItem("e2", kind: "tool", ts: 3, ord: 2)
        cardOnlyMsg.tool = ToolInfo(
            name: "user_message",
            status: "done",
            msg: .object([
                "bubbles": .array([]),
                "card": .object(["blocks": .array([.object(["type": .string("header"), "text": .string("Deploy check")])])]),
            ])
        )
        explicitDetail.apply(upsert: [cardOnlyMsg], remove: [])
        #expect(!explicitDetail.missingUpdate(cardOnlyDone, receivedItems: true, progress: nil), "explicit card-only user_message matches preview")
    }

    @Test("Opening Everything carries the first send without a recycle divider if the fetch fails")
    func homeFallbackCarriesFirstSend() {
        let local = user("local1", "Hello", ts: 1000, ord: 3_000_000_001, live: true, local: "sending")
        var summary = SessionSummary(id: "real", title: "Everything", working: true,
                                     waitingOnYou: false, updated: 1000, preview: "Hello")
        summary.isHome = true
        let detail = SessionDetail.recycledFallback(
            from: SessionDetail(state: state(), items: [local]), oldID: "home-everything",
            newID: "real", summary: summary, serverItem: nil, localItem: local, now: 1000
        )
        #expect(detail.items.map(\.id) == ["local1"])
    }

    @Test("Recycled session handoff preserves newly sent message and ignores retired sh~ history echoes")
    func recycledHandoffCarriesSendWithoutFalseEchoDrop() {
        // 1. dropEchoes must not drop a new local/live send against a retired predecessor item (`sh~...`)
        //    even when both share identical text within 60 seconds.
        var d = SessionDetail(state: state(), items: [
            user("sh~old-1~s1", "Continue", ts: 1000, ord: -9_999_999_999),
            Item(id: "sh~old-1~ev:boundary", ord: -500_000_000, kind: "event", text: "Context recycled", ts: 1020, event: "recycled"),
        ])
        let localSend = user("local1", "Continue", ts: 1020, ord: 3_000_000_001, live: true, local: "sending")
        d.apply(upsert: [localSend], remove: [])
        #expect(d.items.map(\.id) == ["sh~old-1~s1", "sh~old-1~ev:boundary", "local1"],
                "retired sh~ history must not swallow newly sent local message")

        // 2. carryRecycledSend inserts serverItem (or local fallback) when GET /v1/sessions/<newID>
        //    has not yet included the new turn's user message, and skips duplication once present.
        var raced = SessionDetail(state: state(), items: [
            user("sh~old-1~s1", "Continue", ts: 1000, ord: -9_999_999_999),
            Item(id: "sh~old-1~ev:boundary", ord: -500_000_000, kind: "event", text: "Context recycled", ts: 1020, event: "recycled"),
        ])
        let serverLive = user("live1", "Continue", ts: 1020, ord: 2_050_000_001, live: true)
        raced.carryRecycledSend(serverItem: serverLive, localItem: localSend)
        #expect(raced.items.map(\.id) == ["sh~old-1~s1", "sh~old-1~ev:boundary", "live1"],
                "carryRecycledSend prefers serverItem when new session lacks the user turn")

        // Calling again when the saved user item already exists does not duplicate.
        var alreadySaved = SessionDetail(state: state(), items: [
            user("sh~old-1~s1", "Continue", ts: 1000, ord: -9_999_999_999),
            Item(id: "sh~old-1~ev:boundary", ord: -500_000_000, kind: "event", text: "Context recycled", ts: 1020, event: "recycled"),
            user("s1", "Continue", ts: 1021, ord: 1),
        ])
        alreadySaved.carryRecycledSend(serverItem: serverLive, localItem: localSend)
        #expect(alreadySaved.items.map(\.id) == ["sh~old-1~s1", "sh~old-1~ev:boundary", "s1"],
                "carryRecycledSend must not duplicate an already-loaded user message")

        // Fallback to localItem when serverItem is nil.
        var noServerItem = SessionDetail(state: state(), items: [
            user("sh~old-1~s1", "Continue", ts: 1000, ord: -9_999_999_999),
            Item(id: "sh~old-1~ev:boundary", ord: -500_000_000, kind: "event", text: "Context recycled", ts: 1020, event: "recycled"),
        ])
        noServerItem.carryRecycledSend(serverItem: nil, localItem: localSend)
        #expect(noServerItem.items.map(\.id) == ["sh~old-1~s1", "sh~old-1~ev:boundary", "local1"],
                "carryRecycledSend falls back to localItem when serverItem is nil")

        // 3. recycledFallback maps old history into sh~<oldID>~, shifts prior generations down,
        //    appends the recycled boundary divider, and carries the newly sent user message.
        let oldDetail = SessionDetail(state: state(), items: [
            user("sh~gen0~u0", "Gen0", ts: 500, ord: -9_999_999_999),
            user("u1", "Old prompt", ts: 900, ord: 1),
            makeItem("a1", kind: "agent", text: "Old reply", ts: 905, ord: 2),
            localSend,
        ])
        let fb = SessionDetail.recycledFallback(
            from: oldDetail,
            oldID: "old-1",
            newID: "new-2",
            summary: nil,
            serverItem: nil,
            localItem: localSend,
            now: 1020
        )
        #expect(fb.state.id == "new-2")
        #expect(fb.items.map(\.id) == ["sh~gen0~u0", "sh~old-1~u1", "sh~old-1~a1", "sh~old-1~ev:boundary", "local1"])
        #expect(fb.items[0].ord < fb.items[1].ord && fb.items[1].ord < fb.items[3].ord && fb.items[3].ord < fb.items[4].ord)
    }
}
