import XCTest
@testable import AgentixCore

final class InspectorTests: XCTestCase {
    private func tool(_ name: String, _ args: String = "{}", output: String? = nil) -> Item {
        Item(id: "t", ord: 1, kind: "tool", tool: ToolInfo(name: name, status: "done", output: output, args: args))
    }

    func testExplorationRequiresExplicitSuccessAndExactName() {
        var read = tool("Read")
        XCTAssertTrue(TraceFilter.isExploration(read))
        for status in ["running", "failed", "canceled", nil] {
            read.tool?.status = status
            XCTAssertFalse(TraceFilter.isExploration(read))
        }
        read.tool?.status = "done"
        read.live = true
        XCTAssertFalse(TraceFilter.isExploration(read))
        read.live = false
        read.tool?.exit = 2
        XCTAssertFalse(TraceFilter.isExploration(read))
        for name in ["mcp__cloud__read", "Bash", "Write", "Edit", "send_message", "think", "spawn"] {
            XCTAssertFalse(TraceFilter.isExploration(tool(name)))
        }
        for kind in ["thought", "agent", "commentary", "user", "error", "inbox"] {
            XCTAssertFalse(TraceFilter.isExploration(Item(id: "p", ord: 1, kind: kind)))
        }
    }

    func testRunsStayFlatWithoutCrossingProseOrTurnBoundaries() {
        let entries: [TraceRowLayout.EntryDescriptor] = [
            .turn(id: "one", stepIDs: ["a", "b", "c", "thought", "d", "e", "f", "g"], showThinkingFrontier: true),
            .turn(id: "two", stepIDs: ["g", "h", "i", "j"], showThinkingFrontier: false)
        ]
        let reads = Set("abcdefghij".map(String.init))
        let rows = TraceRowLayout.flatten(entries, readOnlyIDs: reads)
        XCTAssertEqual(rows.map(\.id), ["turn-one", "row-a", "row-b", "row-c", "row-thought",
                                        "explore-d", "thinking-one", "turn-two", "row-h", "row-i", "row-j"])
        XCTAssertEqual(rows[5].kind, .exploration(turnID: "one", itemIDs: ["d", "e", "f", "g"], expanded: false, slice: .middle))
        let expanded = TraceRowLayout.flatten(entries, readOnlyIDs: reads, expandedRuns: ["d"])
        XCTAssertEqual(Array(expanded[6...9].map(\.id)), ["row-d", "row-e", "row-f", "row-g"])
        XCTAssertEqual(TraceRowLayout.bottomTargetID(in: expanded), "row-j")
        XCTAssertEqual(TraceRowLayout.targetID(for: "g", in: rows), "explore-d")
        XCTAssertEqual(TraceRowLayout.targetID(for: "g", in: expanded), "row-g")
    }

    func testZeroCostCallsAndOverlappingMinuteErrors() {
        let items = [Item(id: "a", ord: 0, kind: "error", ts: 121), Item(id: "b", ord: 1, kind: "error", ts: 180)]
        let activity = TraceActivity(start: 120, seconds: 60, spend: [0, 0], calls: [0, 4],
                                     dots: [.init(ts: 121, cat: "error", n: 2), .init(ts: 240, cat: "error", n: 1)], items: items)
        XCTAssertEqual(activity.bars, [0, 4])
        XCTAssertEqual(activity.errors, [0: 2, 1: 1])
        XCTAssertEqual(activity.firstError[1], 180)
        let legacy = TraceActivity(start: 120, seconds: 60, spend: [2, 3], calls: nil, dots: [], items: [])
        XCTAssertNil(legacy.calls)
        XCTAssertEqual(legacy.bars, [2, 3])
    }

    func testTimelineTargetsOnlyLoadedStepsInTheSelectedSlot() {
        let items = [
            Item(id: "previous", ord: 1, kind: "error", ts: 119),
            Item(id: "prose", ord: 2, kind: "agent", ts: 125),
            Item(id: "failed", ord: 3, kind: "tool", ts: 125, tool: ToolInfo(name: "Bash", status: "failed")),
            Item(id: "pending", ord: 4, kind: "user", ts: 131, queued: true),
            Item(id: "later", ord: 5, kind: "thought", ts: 140),
            Item(id: "next", ord: 6, kind: "error", ts: 180)
        ]
        XCTAssertEqual(TraceActivity.target(in: items, range: 120..<180, near: 125, errorsOnly: true)?.id, "failed")
        XCTAssertEqual(TraceActivity.target(in: items, range: 120..<180, near: 138, errorsOnly: false)?.id, "later")
        XCTAssertNil(TraceActivity.target(in: items, range: 126..<180, near: 179, errorsOnly: true))
        XCTAssertNil(TraceActivity.target(in: items, range: 126..<140, near: 131, errorsOnly: false))
    }

    func testShellAndLiteralJSON() {
        let payload = #"{"exit_code":1,"stdout":"a","stderr":"b"}"#
        let local = tool("Bash", #"{"command":"cat result.json"}"#, output: payload)
        let remote = tool("mcp__nodehub__node_exec", #"{"command":"build","node_id":"test"}"#, output: payload)
        guard case .command(let literal) = TraceContentPresentation.overview(for: local),
              case .command(let parsed) = TraceContentPresentation.overview(for: remote) else { return XCTFail() }
        XCTAssertEqual(literal.stdout, payload)
        XCTAssertNil(literal.exit)
        XCTAssertEqual(parsed.stderr, "b")
        XCTAssertEqual(parsed.stdout, "a")
        XCTAssertEqual(parsed.exit, 1)
        XCTAssertTrue(TraceFilter.commands.matches(local, query: "RESULT.json"))
        XCTAssertFalse(TraceFilter.edits.matches(remote))
    }

    func testEditsAndPatches() {
        let edit = tool("Edit", #"{"file_path":"p","old_string":"a\nb\nc","new_string":"a\nX\nc"}"#)
        let patch = tool("apply_patch", #"{"input":"--- a/file\n+++ b/file\n@@ -1 +1 @@\n--- old\n+++ new\n"}"#)
        guard case .edit(let a) = TraceContentPresentation.overview(for: edit),
              case .edit(let b) = TraceContentPresentation.overview(for: patch) else { return XCTFail() }
        XCTAssertEqual(a.path, "p")
        XCTAssertEqual(a.lines, [.context("a"), .removal("b"), .addition("X"), .context("c")])
        XCTAssertEqual(b.added, 1)
        XCTAssertEqual(b.removed, 1)
        XCTAssertNil(TraceContentPresentation.overview(for: tool("Edit", "invalid")))
    }

    func testPatchHeadersAndLineEndingFallback() {
        let edit = tool("apply_patch", "*** Begin Patch\n*** Update File: dir/a.txt\n-old\n+new\n*** End Patch")
        guard case .edit(let value) = TraceContentPresentation.overview(for: edit) else { return XCTFail() }
        XCTAssertEqual(value.removed, 1)
        XCTAssertEqual(value.added, 1)
        XCTAssertNil(TraceContentPresentation.overview(for: tool("apply_patch", "no valid patch")))
        XCTAssertNil(TraceContentPresentation.overview(for: tool("Edit", #"{"old_string":"a","new_string":"a\n"}"#)))
    }

    func testProseAndBoardContentRemainComplete() {
        let body = String(repeating: "Long paragraphs are intentionally displayed.\n\n", count: 2_000)
        for kind in ["thought", "agent", "commentary", "user"] {
            let item = Item(id: kind, ord: 1, kind: kind, text: body)
            guard case .prose(_, _, let message) = TraceContentPresentation.overview(for: item) else { return XCTFail() }
            XCTAssertEqual(message, body)
        }
        let send = tool("send_message", #"{"bubbles":["first","**last**"]}"#)
        guard case .prose(_, _, let message) = TraceContentPresentation.overview(for: send) else { return XCTFail() }
        XCTAssertEqual(message, "first\n\n**last**")
        let wrapped = tool("call_mcp_tool", #"{"ToolName":"post","Arguments":{"channel":"check","to":["review"],"title":"Title","text":"Body"}}"#)
        guard case .prose(let title, let recipients, let text) = TraceContentPresentation.overview(for: wrapped) else { return XCTFail() }
        XCTAssertEqual(title, "Title")
        XCTAssertEqual(recipients, "@review  #check")
        XCTAssertEqual(text, "Body")
        XCTAssertTrue(TraceFilter.board.matches(wrapped, query: "title"))
    }

    func testCadenceKeepsTimezoneAndIrregularIntervals() throws {
        let local = try XCTUnwrap(TimeZone(identifier: "Asia/Tokyo"))
        XCTAssertEqual(RoutineScheduleFormat.cadence("*/5 * * * *"), "Every 5 min")
        XCTAssertEqual(RoutineScheduleFormat.cadence("0 */8 * * *"), "Every 8 hours")
        XCTAssertEqual(RoutineScheduleFormat.cadence("5 * * * *"), "Hourly at :05")
        XCTAssertEqual(RoutineScheduleFormat.cadence("30 7 * * MON-FRI", zone: "UTC", local: local),
                       "Weekdays at 07:30 UTC")
        XCTAssertEqual(RoutineScheduleFormat.cadence("0 9 * * 7", zone: local.identifier, local: local),
                       "Sun at 09:00")
        XCTAssertEqual(RoutineScheduleFormat.cadence("7 21 * * 6,0"), "Weekends at 21:07")
        for cron in ["*/7 * * * *", "0 */5 * * *", "0 24 * * *", "0 8 15 1 *", "0 9 * * MON,WED",
                     "*/0 * * * *", "0 6", "0 0 * * 8", "60 * * * *", "a b c d e"] {
            XCTAssertEqual(RoutineScheduleFormat.cadence(cron, zone: "UTC", local: local), cron + " UTC")
        }
        XCTAssertEqual(RoutineScheduleFormat.outcome("undelivered"), "Not delivered")
        XCTAssertEqual(RoutineScheduleFormat.outcome("future status"), "future status")
    }

    private func trigger(_ id: String, enabled: Bool = true, fields: String = "") throws -> AutomationTrigger {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let json = #"{"id":"\#(id)","agent":"review","enabled":\#(enabled)\#(fields)}"#
        return try decoder.decode(AutomationTrigger.self, from: Data(json.utf8))
    }

    func testAutomationActionsRespectPendingExpiredAndPausedStates() throws {
        let now = Date(timeIntervalSince1970: 100)
        let paused = try trigger("r_daily", enabled: false, fields: #","consecutive_failures":3,"last_status":"offline""#)
        XCTAssertTrue(paused.tripped && paused.badgeVisible)
        XCTAssertEqual(paused.path(for: .resume, now: now), "/v1/routines/r_daily/resume")
        XCTAssertNil(paused.path(for: .pause, now: now))
        let pending = try trigger("r_once", enabled: false, fields: #","at":99000,"last_status":"pending""#)
        XCTAssertTrue(pending.pending && pending.badgeVisible)
        XCTAssertFalse(pending.ended(at: now))
        XCTAssertNil(pending.path(for: .run, now: now))
        XCTAssertNil(pending.path(for: .resume, now: now))
        let ended = try trigger("r_once", enabled: false, fields: #","at":100000,"last_status":"ok""#)
        XCTAssertTrue(ended.ended(at: now))
        XCTAssertNil(ended.path(for: .resume, now: now))
        XCTAssertEqual(ended.path(for: .run, now: now), "/v1/routines/r_once/run")
        let hook = try trigger("h_test", enabled: false, fields: #","consecutive_failures":4"#)
        XCTAssertFalse(hook.tripped || hook.badgeVisible)
        XCTAssertNil(hook.path(for: .run, now: now))
        XCTAssertEqual(hook.path(for: .resume, now: now), "/v1/webhooks/h_test/resume")
        for id in ["r_", "h_", "r_../../agent", "h_#a", "r_run?x", "alert:r_test", "r_test%2Fa", "other"] {
            let invalid = try trigger(id)
            XCTAssertNil(invalid.path(for: .run, now: now))
            XCTAssertNil(invalid.path(for: .pause, now: now))
        }
    }

    func testScheduleDayBoundariesUseCalendarAndCorrectWireUnits() throws {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-03-08T07:55:00Z"))
        let tomorrow = now.addingTimeInterval(600)
        let routine = try trigger("r_check", fields: #","next_run_at":\#(Int(tomorrow.timeIntervalSince1970 * 1000))"#)
        let entry = OverviewScheduleEntry.automation(routine)
        let wake = OverviewScheduled(id: 1, at: tomorrow.timeIntervalSince1970, channel: "release", title: "Check",
                                     sender: "review", agent: "review", agentLabel: "Review")
        XCTAssertEqual(OverviewScheduleEntry.watch(wake).time, entry.time)
        XCTAssertEqual(entry.section(now: now, calendar: cal), .tomorrow)
        XCTAssertEqual(entry.section(now: tomorrow, calendar: cal), .today)
        XCTAssertEqual(entry.section(now: now.addingTimeInterval(-86400), calendar: cal), .later)
        XCTAssertEqual(entry.section(now: tomorrow.addingTimeInterval(23 * 3600), calendar: cal), .earlier)
        XCTAssertEqual(OverviewScheduleEntry.automation(try trigger("r_log", enabled: false)).section(now: now), .paused)
        XCTAssertEqual(OverviewScheduleEntry.automation(try trigger("h_log")).section(now: now), .webhooks)
    }
}
