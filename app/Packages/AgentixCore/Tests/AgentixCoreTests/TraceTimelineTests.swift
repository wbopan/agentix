import XCTest
@testable import AgentixCore

final class TraceTimelineTests: XCTestCase {
    func testQueuedPendingUserDoesNotStealRunningTurnOrActiveItem() {
        let items: [Item] = [
            Item(id: "s100", ord: 100, kind: "inbox", text: "New posts for you", ts: 1000, sender: "reviewer"),
            Item(id: "s101", ord: 104, kind: "tool", text: "", ts: 1680, tool: ToolInfo(name: "run_command", status: "done", verb: "Run", summary: "lint checks")),
            Item(id: "s102", ord: 108, kind: "thought", text: "Evaluating the latest diagnostics", ts: 1690),
            Item(id: "live1", ord: 2_050_000_001, kind: "user", text: "Run the remaining benchmark", ts: 1300, live: true, queued: true),
        ]

        let layout = TraceLayout.build(from: items, working: true)
        XCTAssertEqual(layout.turns.count, 1)
        XCTAssertEqual(layout.turns[0].id, "s100")
        XCTAssertTrue(layout.turns[0].isLatest)
        XCTAssertTrue(layout.turns[0].isRunning)
        XCTAssertEqual(layout.turns[0].steps.map(\.id), ["s100", "s101", "s102"])

        XCTAssertEqual(layout.pendingItems.map(\.id), ["live1"])
        XCTAssertEqual(layout.traceItems.map(\.id), ["s100", "s101", "s102"])

        // Without a live running tool, activeRunningItem must never return the queued user message.
        let runningExplorer = TraceLayout.activeRunningItem(
            in: items,
            working: true,
            isWaitingTool: { _ in false }
        )
        XCTAssertNil(runningExplorer)

        // Header fallback picks the latest thought from the active turn, not the queued user message.
        let runningHeader = TraceLayout.activeRunningItem(
            in: items,
            working: true,
            isWaitingTool: { _ in false },
            fallbackToThoughtOrCommentary: true
        )
        XCTAssertEqual(runningHeader?.id, "s102")
    }

    func testFailedBehindAndHeldUsersStayPendingWhileNormalSendingUserOpensTurn() {
        let items: [Item] = [
            Item(id: "u1", ord: 10, kind: "user", text: "Active request", ts: 100),
            Item(id: "t1", ord: 14, kind: "thought", text: "Working on it", ts: 110),
            Item(id: "q1", ord: 2_050_000_001, kind: "user", text: "Queued message", ts: 120, live: true, queued: true),
            Item(id: "b1", ord: 2_050_000_002, kind: "user", text: "Behind steer", ts: 125, live: true, behind: true),
            Item(id: "h1", ord: 2_050_000_003, kind: "user", text: "Held steer", ts: 128, live: true, held: true),
            Item(id: "f1", ord: 3_000_000_001, kind: "user", text: "Failed send", ts: 130, live: true, local: "failed"),
        ]

        let layout = TraceLayout.build(from: items, working: true)
        XCTAssertEqual(layout.turns.count, 1)
        XCTAssertTrue(layout.turns[0].isRunning)
        XCTAssertEqual(layout.pendingItems.map(\.id), ["q1", "b1", "h1", "f1"])

        // An immediate non-queued send (e.g. starting a new turn from idle) opens the latest running turn.
        let startedItems: [Item] = [
            Item(id: "u1", ord: 10, kind: "user", text: "Done turn", ts: 100),
            Item(id: "a1", ord: 14, kind: "agent", text: "Done reply", ts: 110),
            Item(id: "loc1", ord: 3_000_000_001, kind: "user", text: "Fresh turn", ts: 200, live: true, local: "sending"),
        ]
        let startedLayout = TraceLayout.build(from: startedItems, working: true)
        XCTAssertEqual(startedLayout.turns.count, 2)
        XCTAssertFalse(startedLayout.turns[0].isRunning)
        XCTAssertTrue(startedLayout.turns[1].isRunning)
        XCTAssertEqual(startedLayout.turns[1].opener?.id, "loc1")
        XCTAssertTrue(startedLayout.pendingItems.isEmpty)
    }

    func testActiveRunningItemPrefersLiveToolAndIgnoresLiveUser() {
        let items: [Item] = [
            Item(id: "u1", ord: 10, kind: "user", text: "Start", ts: 100),
            Item(id: "tool1", ord: 14, kind: "tool", text: "", ts: 105, tool: ToolInfo(name: "run_command", status: "running", verb: "Running", summary: "tests")),
            Item(id: "u2", ord: 2_050_000_001, kind: "user", text: "Queued follow-up", ts: 110, live: true, queued: true),
        ]

        let running = TraceLayout.activeRunningItem(
            in: items,
            working: true,
            isWaitingTool: { _ in false },
            fallbackToThoughtOrCommentary: true
        )
        XCTAssertEqual(running?.id, "tool1")
    }

    func testQueuedInboxStaysPendingAndLiveInboxOrErrorDoesNotHijackActiveRunningItem() {
        let items: [Item] = [
            // Deliberately unsorted by ord to verify activeRunningItem sorts before selecting.
            Item(id: "th2", ord: 20, kind: "thought", text: "Current thought", ts: 220),
            Item(id: "u1", ord: 10, kind: "user", text: "Active turn", ts: 200),
            Item(id: "err1", ord: 22, kind: "error", text: "Transient error", ts: 225, live: true),
            Item(id: "in1", ord: 2_050_000_001, kind: "inbox", text: "Queued board wake", ts: 230, live: true, queued: true, sender: "lead"),
            Item(id: "w1", ord: 2_050_000_002, kind: "wake", text: "Held wake", ts: 235, live: true, held: true),
        ]

        let layout = TraceLayout.build(from: items, working: true)
        XCTAssertEqual(layout.turns.count, 1)
        XCTAssertTrue(layout.turns[0].isRunning)
        XCTAssertEqual(layout.pendingItems.map(\.id), ["in1", "w1"])

        let running = TraceLayout.activeRunningItem(
            in: items,
            working: true,
            isWaitingTool: { _ in false },
            fallbackToThoughtOrCommentary: true
        )
        XCTAssertEqual(running?.id, "th2")
    }

    func testActiveRunningItemDoesNotFallbackToPreviousTurnThoughtAfterNewTurnOpens() {
        let items: [Item] = [
            Item(id: "u1", ord: 10, kind: "user", text: "Old turn", ts: 100),
            Item(id: "th1", ord: 12, kind: "thought", text: "Old thought", ts: 105),
            Item(id: "a1", ord: 14, kind: "agent", text: "Old reply", ts: 110),
            Item(id: "u2", ord: 20, kind: "user", text: "Freshly started turn", ts: 900, live: true, local: "sending"),
        ]

        let running = TraceLayout.activeRunningItem(
            in: items,
            working: true,
            isWaitingTool: { _ in false },
            fallbackToThoughtOrCommentary: true
        )
        XCTAssertNil(running)

        // Once the new turn emits a live agent output, activeRunningItem selects it.
        var withLiveAgent = items
        withLiveAgent.append(Item(id: "a2", ord: 22, kind: "agent", text: "Streaming reply", ts: 905, live: true))
        let runningAgent = TraceLayout.activeRunningItem(
            in: withLiveAgent,
            working: true,
            isWaitingTool: { _ in false },
            fallbackToThoughtOrCommentary: true
        )
        XCTAssertEqual(runningAgent?.id, "a2")
    }
}
