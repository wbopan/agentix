import XCTest
@testable import AgentixCore

final class InspectorTests: XCTestCase {
    private func tool(_ name: String, _ args: String = "{}", output: String? = nil) -> Item {
        Item(id: "t", ord: 1, kind: "tool", tool: ToolInfo(name: name, status: "done", output: output, args: args))
    }

    func testTimeLabelsFitTheScrolledWindowWithinTheTimeline() {
        // 24 hours of a 72-hour canvas, with a noon tick 15 minutes from the left.
        let width = 334.0
        let canvas = width * 3
        let candidates = [0.25, 6.25, 12.25, 18.25].map {
            TimelineTickCandidate(ts: $0 * 3600, x: canvas - width + width * $0 / 24, labelWidth: 26)
        }
        func labels(_ viewport: ClosedRange<Double>) -> (ticks: Set<Int>, now: Bool) {
            TimelineTickLayout.visibleTimeLabels(
                candidates: candidates, canvasWidth: canvas, nowLabelWidth: 20, viewport: viewport
            )
        }
        let latest = labels((canvas - width)...canvas)
        XCTAssertEqual(latest.ticks, [1, 2, 3])
        XCTAssertTrue(latest.now)
        let earlier = labels(590...924)
        XCTAssertEqual(earlier.ticks, [0, 1, 2])
        XCTAssertFalse(earlier.now)
        XCTAssertFalse(labels(660...994).now)
        XCTAssertEqual(labels(0...canvas).ticks, [0, 1, 2, 3])
    }

    func testTurnActionsIgnoreQueuedAndMidTurnInputs() {
        let start = Item(id: "a", ord: 1, kind: "user", turnStart: true)
        let queued = Item(id: "b", ord: 4, kind: "wake", queued: true)
        let midTurn = Item(id: "c", ord: 2, kind: "inbox", turnStart: false)
        let failed = Item(id: "d", ord: 3, kind: "user", local: "failed")
        let items = [queued, start, failed, midTurn]
        XCTAssertEqual(TraceLayout.latestTurnOpener(in: items)?.id, start.id)
        let running = Item(id: "tool", ord: 1.5, kind: "tool", tool: ToolInfo(name: "Bash", status: "running"))
        let layout = TraceLayout.build(from: items + [running], working: true)
        XCTAssertEqual(layout.turns.count, 1)
        XCTAssertEqual(layout.turns.first?.steps.map(\.id), [start.id, running.id, midTurn.id])
        XCTAssertEqual(TraceLayout.activeRunningItem(in: items + [running], working: true, isWaitingTool: { _ in false })?.id, running.id)
        for event in ["recycled", "moved"] {
            let boundary = Item(id: "e", ord: 5, kind: "event", event: event)
            XCTAssertNil(TraceLayout.latestTurnOpener(in: items + [boundary]))
            let error = Item(id: "error", ord: 2.5, kind: "error")
            XCTAssertEqual(TraceLayout.latestStep(in: [error] + items)?.id, error.id)
            XCTAssertNil(TraceLayout.latestStep(in: [boundary, error] + items))
            let current = Item(id: "f", ord: 6, kind: "wake")
            XCTAssertEqual(TraceLayout.latestTurnOpener(in: [current, boundary] + items)?.id, current.id)
        }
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

    func testLiveFailureAfterLastSampleHasAnAddressWithoutInventingCallCounts() {
        let step = Item(id: "latest", ord: 1, kind: "error", ts: 181)
        let activity = TraceActivity(start: 60, seconds: 60, spend: [], calls: [1, 3], dots: [], items: [step], liveEnd: 181)
        XCTAssertEqual(activity.calls, [1, 3])
        XCTAssertEqual(activity.bars, [1, 3])
        XCTAssertEqual(activity.errors, [2: 1])
        XCTAssertEqual(activity.slotCount, 3)
        XCTAssertEqual(activity.firstError[2], step.ts)
    }

    func testOfflineActivityOnlyCountsLoadedStepsAndSeparatesExitFailures() {
        var exited = tool("Bash")
        exited.ts = 168
        exited.tool?.exit = 2
        let steps = [
            Item(id: "message", ord: 0, kind: "user", ts: 120),
            Item(id: "error", ord: 2, kind: "error", ts: 168),
            Item(id: "queued", ord: 4, kind: "inbox", ts: 130, queued: true),
            Item(id: "note", ord: 3, kind: "note", ts: 155),
            Item(id: "marker", ord: 5, kind: "event", ts: 180, event: "recycled"),
            Item(id: "a", ord: 6, kind: "agent", ts: 190),
            exited, exited
        ]
        let offline = TraceActivity(start: 120, seconds: 60, spend: [], calls: nil, dots: [],
                                    items: steps, loadedStepSlots: 2)
        XCTAssertNil(offline.calls)
        XCTAssertEqual(offline.unit, .loadedSteps)
        XCTAssertEqual(offline.bars, [3, 1])
        XCTAssertEqual(offline.errors, [0: 2])
        let sampled = TraceActivity(start: 120, seconds: 60, spend: [], calls: [2, 1],
                                    dots: [.init(ts: 168, cat: "error", n: 2)], items: steps)
        XCTAssertEqual(sampled.unit, .calls)
        XCTAssertEqual(sampled.errors, [0: 3])
    }

    @MainActor
    func testLoadingRemoteExitFromSlimHistoryUpdatesEveryErrorSurface() throws {
        let preview = Item(id: "s2", ord: 8, kind: "tool", text: "", ts: 121, tool: ToolInfo(
            name: "mcp__demo_remote__run_remote", status: "done", summary: "Run command"
        ))
        var full = preview
        full.tool?.args = #"{"command":"swift test"}"#
        full.tool?.output = #"{"stdout":"","stderr":"failed test","exit_code":2}"#
        let index = TraceDetailIndex()
        let original = [Item(id: "s1", ord: 4, kind: "user", ts: 120), preview]
        XCTAssertFalse(TraceFilter.isError(preview))
        index.record(full, for: preview, session: "one", generation: 1)
        let items = index.applying(to: original, session: "one", generation: 1)
        let layout = TraceLayout.build(from: items, working: false)
        XCTAssertEqual(layout.errorCount, 1)
        XCTAssertEqual(layout.visibleItems.filter { TraceFilter.errors.matches($0) }.map(\.id), ["s2"])
        let last = try XCTUnwrap(TraceLayout.latestStep(in: items))
        XCTAssertTrue(TraceFilter.errors.matches(last, query: "Exit 2"))
        XCTAssertTrue(TraceFilter.commands.matches(last, query: "failed test"))
        XCTAssertTrue(index.matches(last, filter: .errors, query: "swift test", session: "one", generation: 1))
        XCTAssertFalse(index.matches(last, filter: .edits, query: "swift test", session: "one", generation: 1))
        XCTAssertEqual(TraceWireProperties.failureDetail(for: last).message, "failed test")
        XCTAssertEqual(TraceActivity.target(in: items, range: 120..<180, near: 120, errorsOnly: true)?.id, "s2")
        let activity = TraceActivity(start: 120, seconds: 60, spend: [0], calls: [1],
                                     dots: [.init(ts: 120, cat: "shell", n: 1)], items: items)
        XCTAssertEqual(activity.errors, [0: 1])
        XCTAssertEqual(activity.firstError, [0: 121])
        XCTAssertNil(last.tool?.output)
        XCTAssertNil(original.last?.tool?.exit)
        XCTAssertEqual(original.last?.text, "")
        XCTAssertEqual(index.applying(to: original, session: "two", generation: 1), original)
        XCTAssertEqual(index.applying(to: original, session: "one", generation: 2), original)
        var changed = preview
        changed.tool?.summary = "Another command"
        XCTAssertEqual(index.applying(to: [changed], session: "one", generation: 1), [changed])
        var success = full
        success.tool?.output = #"{"stdout":"passed","stderr":"","exit_code":0}"#
        index.record(success, for: preview, session: "one", generation: 1)
        XCTAssertEqual(index.applying(to: original, session: "one", generation: 1), original)
    }

    @MainActor
    func testMismatchedAndUnfinishedDetailsCannotChangeAPreview() throws {
        let preview = Item(id: "s", ord: 4, kind: "tool", ts: 100, tool: ToolInfo(name: "Bash", status: "done"))
        let index = TraceDetailIndex()
        var full = preview
        full.tool?.exit = 1
        let changes: [(inout Item) -> Void] = [
            { $0.id = "next" }, { $0.ord = 5 }, { $0.ts = 105 }, { $0.kind = "agent" },
            { $0.tool?.name = "Read" }, { $0.tool?.status = "running" }, { $0.live = true }
        ]
        for change in changes {
            var stale = full
            change(&stale)
            index.record(stale, for: preview, session: "one", generation: 1)
            XCTAssertEqual(index.applying(to: [preview], session: "one", generation: 1), [preview])
        }
        full.tool?.output = String(repeating: "x", count: 20_000)
        index.record(full, for: preview, session: "one", generation: 1)
        let item = try XCTUnwrap(index.applying(to: [preview], session: "one", generation: 1).first)
        XCTAssertEqual(item.tool?.exit, 1)
        XCTAssertLessThanOrEqual(item.body.count, 240)
        XCTAssertNil(item.tool?.output)
    }

    @MainActor
    func testSearchUsesVisibleThoughtsEditLinesAndDiagnosticsAfterLoading() {
        let index = TraceDetailIndex()
        let thought = Item(id: "t", ord: 1, kind: "thought", text: "Start…", ts: 10)
        let edit = Item(id: "e", ord: 2, kind: "tool", ts: 11, tool: ToolInfo(name: "Edit", status: "done"))
        let failure = Item(id: "f", ord: 3, kind: "tool", ts: 12, tool: ToolInfo(name: "Bash", status: "failed"))
        let rows = [thought, edit, failure]
        func matches(_ text: String, _ filter: TraceFilter = .all) -> [String] {
            rows.filter { index.matches($0, filter: filter, query: text, session: "one", generation: 1) }.map(\.id)
        }
        var full = thought
        full.text = "Start" + String(repeating: ".", count: 800) + "Final decision"
        for term in ["final decision", "replacement", "module missing"] { XCTAssertTrue(matches(term).isEmpty) }
        index.record(full, for: thought, session: "one", generation: 1)
        full = edit
        full.tool?.args = #"{"file_path":"Sources/Test.swift","old_string":"let x = 0","new_string":"let x = \"replacement\""}"#
        index.record(full, for: edit, session: "one", generation: 1)
        full = failure
        full.tool?.command = "swift build"
        full.tool?.output = "Building\nsource.swift:2: error: module missing\nHidden tail"
        index.record(full, for: failure, session: "one", generation: 1)
        XCTAssertEqual(matches("final DECISION"), ["t"])
        XCTAssertEqual(matches(#"+ let x = "replacement""#, .edits), ["e"])
        XCTAssertEqual(matches("- let x = 0"), ["e"])
        XCTAssertEqual(matches("Sources/Test.swift"), ["e"])
        XCTAssertEqual(matches("module missing", .errors), ["f"])
        XCTAssertEqual(matches("swift build", .commands), ["f"])
        XCTAssertTrue(matches("replacement", .commands).isEmpty)
        XCTAssertTrue(matches("Hidden tail").isEmpty)
        XCTAssertEqual(index.applying(to: rows, session: "one", generation: 1), rows)
    }

    @MainActor
    func testSearchRejectsReplacedOrUnfinishedStepsAndDifferentConnections() {
        let index = TraceDetailIndex()
        let row = Item(id: "t", ord: 1, kind: "thought", text: "Start…", ts: 10)
        var full = row
        full.text = "Start\nDetail"
        func hit(_ item: Item, session: String = "one", generation: Int = 1) -> Bool {
            index.matches(item, filter: .all, query: "Detail", session: session, generation: generation)
        }
        full.live = true
        index.record(full, for: row, session: "one", generation: 1)
        XCTAssertFalse(hit(row))
        full.live = false
        index.record(full, for: row, session: "one", generation: 1)
        XCTAssertTrue(hit(row))
        XCTAssertFalse(hit(row, session: "two"))
        XCTAssertFalse(hit(row, generation: 2))
        var replaced = row
        replaced.text = "Revised…"
        XCTAssertFalse(hit(replaced))
        full.text = "Start\nUpdated"
        index.record(full, for: row, session: "one", generation: 1)
        XCTAssertFalse(hit(row))
        XCTAssertTrue(index.matches(row, filter: .all, query: "Updated", session: "one", generation: 1))
    }

    func testTimelineTargetsOnlyLoadedStepsInTheSelectedSlot() {
        let items = [
            Item(id: "previous", ord: 1, kind: "error", ts: 119),
            Item(id: "prose", ord: 2, kind: "agent", ts: 125),
            Item(id: "failed", ord: 3, kind: "tool", ts: 125, tool: ToolInfo(name: "Bash", status: "failed")),
            Item(id: "pending", ord: 4, kind: "user", ts: 131, queued: true),
            Item(id: "later", ord: 5, kind: "thought", ts: 140),
            Item(id: "next", ord: 6, kind: "error", ts: 180),
            Item(id: "note", ord: 7, kind: "note", ts: 130)
        ]
        XCTAssertEqual(TraceActivity.target(in: items, range: 120..<180, near: 125, errorsOnly: true)?.id, "failed")
        XCTAssertEqual(TraceActivity.target(in: items, range: 120..<180, near: 138, errorsOnly: false)?.id, "later")
        XCTAssertNil(TraceActivity.target(in: items, range: 126..<180, near: 179, errorsOnly: true))
        XCTAssertNil(TraceActivity.target(in: items, range: 126..<140, near: 131, errorsOnly: false))
    }

    func testRawItemPreservesTextMetadataAndStructuredToolArguments() throws {
        var command = tool("custom", " { \"path\": \"a/b\" } \n", output: " { \"result\": 3.00 } \r\n")
        command.tool?.secs = 0.000001
        command.tool?.posts = [BoardReadPost(seq: 1, agent: "reader", title: "Review", text: "First\nLast", done: true)]
        command.ts = 108
        var inbox = Item(id: "w", ord: 0.5, kind: "inbox", text: "Your assignment (recorded on the board):\n\nRead  this. \n")
        inbox.cite = "Quoted message"
        inbox.attachments = ["file.txt"]
        for item in [command, inbox] {
            let raw = TraceWireProperties.itemJSON(for: item)
            let decoded = try JSONDecoder().decode(Item.self, from: Data(raw.utf8))
            XCTAssertEqual(decoded, item)
            XCTAssertEqual(decoded.tool?.output.map { Data($0.utf8) }, item.tool?.output.map { Data($0.utf8) })
        }
    }

    func testShellAndLiteralJSON() {
        let payload = #"{"exit_code":1,"stdout":"a","stderr":"b"}"#
        let local = tool("Bash", #"{"command":"cat result.json"}"#, output: payload)
        let remote = tool("mcp__demo_remote__run_remote", #"{"command":"build","node_id":"test"}"#, output: payload)
        guard case .command(let literal) = TraceContentPresentation.overview(for: local),
              case .command(let parsed) = TraceContentPresentation.overview(for: remote) else { return XCTFail() }
        XCTAssertEqual(literal.combined, payload)
        XCTAssertNil(literal.stdout)
        XCTAssertNil(literal.stderr)
        XCTAssertNil(parsed.combined)
        XCTAssertNil(literal.exit)
        XCTAssertEqual(parsed.stderr, "b")
        XCTAssertEqual(parsed.stdout, "a")
        XCTAssertEqual(parsed.exit, 1)
        XCTAssertTrue(TraceFilter.errors.matches(remote))
        XCTAssertFalse(TraceFilter.errors.matches(local))
        XCTAssertEqual(TraceWireProperties.failureDetail(for: remote).message, "b")
        XCTAssertEqual(TraceWireProperties.failureDetail(for: remote).exit, 1)
        XCTAssertEqual(TraceWireProperties.failureDetail(for: local).message, payload)
        let wrapped = tool("call_mcp_tool", #"{"ServerName":"demo_remote","ToolName":"run_remote","Arguments":{"command":"build"}}"#, output: payload)
        XCTAssertTrue(TraceFilter.errors.matches(wrapped))
        XCTAssertTrue(TraceFilter.commands.matches(wrapped))
        guard case .command(let request) = TraceContentPresentation.overview(for: wrapped) else { return XCTFail() }
        XCTAssertEqual(request.source, "build")
        XCTAssertEqual(request.exit, 1)
        XCTAssertEqual(TraceWireProperties.failureDetail(for: wrapped).message, "b")
        XCTAssertFalse(TraceFilter.errors.matches(tool("mcp__other__run_remote", output: payload)))
        XCTAssertTrue(TraceFilter.commands.matches(local, query: "RESULT.json"))
        XCTAssertFalse(TraceFilter.edits.matches(remote))
    }

    func testRemoteOutputRequiresAnExecutionRequest() {
        let payload = #"{"exit_code":2,"stdout":"output","stderr":"failed"}"#
        let request = #"{"command":"build"}"#
        let remote = tool("mcp__compute__worker_exec", request, output: payload)
        XCTAssertTrue(TraceFilter.commands.matches(remote))
        XCTAssertEqual(TraceWireProperties.failureDetail(for: remote).message, "failed")
        XCTAssertEqual(TraceWireProperties.failureDetail(for: remote).exit, 2)
        for unrelated in [
            tool("mcp__compute__worker_exec", #"{"query":"logs"}"#, output: payload),
            tool("mcp__compute__download_remote", request, output: payload),
            tool("call_mcp_tool", #"{"ToolName":"run_remote","Arguments":{"query":"logs"}}"#, output: payload),
            tool("container_exec", request, output: payload),
            tool("exec_command", request, output: payload)
        ] {
            XCTAssertFalse(TraceFilter.errors.matches(unrelated))
            XCTAssertEqual(TraceWireProperties.failureDetail(for: unrelated).message, payload)
        }
    }

    func testCombinedOutputHasOnlyATotalSizeAndSkipsEmptyDirectories() {
        let message = "error: résumé\n"
        var shell = tool("Bash", #"{"command":"make","cwd":" "}"#, output: message)
        shell.tool?.cwd = ""
        guard case .command(let combined) = TraceContentPresentation.overview(for: shell) else { return XCTFail() }
        XCTAssertEqual(combined.combined, message)
        XCTAssertNil(combined.stdout)
        XCTAssertNil(combined.stderr)
        XCTAssertEqual(combined.outputSize, "16 B")
        XCTAssertNil(combined.directory)
        XCTAssertEqual(TraceContentPresentation.firstNonblank(combined.directory, shell.tool?.cwd, "/work"), "/work")
        XCTAssertNil(TraceContentPresentation.firstNonblank(nil, "", "  \n"))
        shell.tool?.cwd = "/work space"
        guard case .command(let fallback) = TraceContentPresentation.overview(for: shell) else { return XCTFail() }
        XCTAssertEqual(fallback.directory, "/work space")
    }

    func testTraceModelTitleKeepsVersionAndQualifiedNames() {
        XCTAssertEqual(TraceContentPresentation.modelTitle("claude-opus-5-5"), "Claude Opus 5.5")
        XCTAssertEqual(TraceContentPresentation.modelTitle("claude-sonnet-5"), "Claude Sonnet 5")
        for name in ["Claude Opus 5.5", "claude-opus-5-5[1m]", "claude-haiku-4-5-20251001",
                     "custom/claude-opus-5-5", "local-test-1-5", "GPT-6.3 Astra"] {
            XCTAssertEqual(TraceContentPresentation.modelTitle(name), name)
        }
    }

    func testRunningCommandExportsTheCompleteResponseWhileFormattedFollowsLiveOutput() throws {
        var preview = tool("Bash")
        preview.tool?.status = "running"
        preview.tool?.args = nil
        var full = preview
        full.tool?.command = "ls README.md"
        full.tool?.args = #"{"command":"ls README.md","workdir":"/workspace/other"}"#
        full.tool?.cwd = "/workspace/other"
        full.tool?.output = ""
        let waiting = TraceContentPresentation.ReaderContent(preview: preview, full: nil)
        XCTAssertNil(waiting.record)
        preview.tool?.output = "Still running"
        let reading = TraceContentPresentation.ReaderContent(preview: preview, full: full)
        XCTAssertEqual(reading.formatted.tool?.output, "Still running")
        XCTAssertEqual(reading.formatted.tool?.args, full.tool?.args)
        let json = TraceWireProperties.itemJSON(for: try XCTUnwrap(reading.record))
        let exported = try JSONDecoder().decode(Item.self, from: Data(json.utf8))
        XCTAssertEqual(exported, full)
        XCTAssertEqual(exported.tool?.output, "")
    }

    func testRecordWaitsForMatchingStatusAndNeverCrossesSteps() {
        var row = tool("Bash")
        row.tool?.status = "running"
        var response = row
        response.tool?.status = "done"
        response.tool?.output = "README.md"
        XCTAssertEqual(TraceContentPresentation.recordState(for: row, full: response), .finishedSincePreview)
        var unrelated = response
        unrelated.id = "another-command"
        XCTAssertEqual(TraceContentPresentation.recordState(for: row, full: unrelated), .mismatched)
        let gap = TraceContentPresentation.ReaderContent(preview: row, full: response)
        XCTAssertEqual(gap.formatted, row)
        XCTAssertNil(gap.record)
        row.tool?.status = "done"
        let synced = TraceContentPresentation.ReaderContent(preview: row, full: response)
        XCTAssertEqual(synced.record, response)
        XCTAssertEqual(synced.formatted, response)
        response.live = true
        XCTAssertNil(TraceContentPresentation.ReaderContent(preview: row, full: response).record)
        response.live = nil
        response.ord += 1
        XCTAssertNil(TraceContentPresentation.ReaderContent(preview: row, full: response).record)
    }

    func testRemoteCommandDoesNotInheritTheRunnerLocation() {
        func location(_ item: Item) -> (node: String?, directory: String?) {
            let command: TraceContentPresentation.Command?
            if case .command(let value) = TraceContentPresentation.overview(for: item) {
                command = value
            } else {
                command = nil
            }
            return TraceContentPresentation.executionLocation(
                for: item, command: command, sessionNode: "runner", sessionDirectory: "/local"
            )
        }
        let preview = location(tool("mcp__demo_remote__run_remote"))
        XCTAssertNil(preview.node)
        XCTAssertNil(preview.directory)
        let remote = location(tool("mcp__demo_remote__run_remote", #"{"command":"build","node_id":"host"}"#))
        XCTAssertEqual(remote.node, "host")
        XCTAssertNil(remote.directory)
        var unresolved = tool("call_mcp_tool")
        unresolved.tool?.args = nil
        XCTAssertNil(location(unresolved).node)
        XCTAssertNil(location(unresolved).directory)
        let wrapped = location(tool("call_mcp_tool", """
            {"ServerName":"demo_remote","ToolName":"run_remote","Arguments":{"command":"build","working_directory":"/src"}}
            """))
        XCTAssertNil(wrapped.node)
        XCTAssertEqual(wrapped.directory, "/src")
        let container = location(tool("container_exec", #"{"command":"build"}"#))
        XCTAssertNil(container.node)
        XCTAssertNil(container.directory)
        let local = location(tool("Bash", #"{"command":"build","cwd":""}"#))
        XCTAssertEqual(local.node, "runner")
        XCTAssertEqual(local.directory, "/local")
    }

    func testOnlyReportedStreamsHaveLabelsAndSizes() {
        let command = #"{"command":"build","workdir":" ","cwd":"/src","node_id":" "}"#
        let remote = tool("run_remote", command, output: #"{"stderr":"error","exit_code":1}"#)
        guard case .command(let parsed) = TraceContentPresentation.overview(for: remote) else { return XCTFail() }
        XCTAssertEqual(parsed.stderr, "error")
        XCTAssertNil(parsed.stdout)
        XCTAssertNil(parsed.combined)
        XCTAssertEqual(parsed.directory, "/src")
        XCTAssertNil(parsed.node)
        XCTAssertEqual(parsed.outputSize, "5 B stderr")
        XCTAssertTrue(TraceFilter.errors.matches(remote))
        let explicit = tool("run_remote", command, output: #"{"stdout":"abc","stderr":""}"#)
        guard case .command(let both) = TraceContentPresentation.overview(for: explicit) else { return XCTFail() }
        XCTAssertEqual(both.outputSize, "0 B stderr, 3 B stdout")
        let opaque = tool("run_remote", command, output: #"{"message":"unknown"}"#)
        guard case .command(let unparsed) = TraceContentPresentation.overview(for: opaque) else { return XCTFail() }
        XCTAssertEqual(unparsed.combined, opaque.tool?.output)
        XCTAssertNil(unparsed.stdout)
        XCTAssertNil(unparsed.stderr)
    }

    func testFailurePreviewFallsBackWithoutDiscardingOutput() {
        let command = tool("run_remote", output: #"{"exit_code":2,"stderr":" \n","stdout":"Missing file"}"#)
        XCTAssertEqual(TraceWireProperties.failureDetail(for: command).message, "Missing file")
        var quiet = tool("run_remote", output: #"{"exit_code":127,"stdout":""}"#)
        quiet.tool?.command = "build"
        XCTAssertEqual(TraceWireProperties.failureDetail(for: quiet).message, "build")
        XCTAssertEqual(TraceWireProperties.failureDetail(for: quiet).exit, 127)
        var local = tool("Bash", output: "Failed to start")
        local.tool?.exit = 2
        XCTAssertEqual(TraceWireProperties.failureDetail(for: local).exit, 2)
        local.text = "Check your working directory"
        XCTAssertEqual(TraceWireProperties.failureDetail(for: local).message, local.body)
    }

    func testTrackSubtitleAddsInformationWithoutDroppingTheOnlyValue() {
        var track = OverviewTrack(name: "build", displayName: "Build", briefTitle: "Watch compiler output",
                                  nextWakeTitle: "Build", workingDetail: "Build", waitingDetail: " Build ")
        XCTAssertEqual(track.waitingSubtitle, "Watch compiler output")
        XCTAssertEqual(track.workingSubtitle, "Watch compiler output")
        track.nextWakeTitle = "Verify package"
        XCTAssertEqual(track.waitingSubtitle, "Verify package")
        track.nextWakeTitle = nil
        track.briefTitle = ""
        XCTAssertEqual(track.waitingSubtitle, "Build")
        XCTAssertEqual(track.workingSubtitle, "Build")
    }

    func testEditsAndPatches() {
        let edit = tool("Edit", #"{"file_path":"p","old_string":"a\nb\nc","new_string":"a\nX\nc"}"#)
        let patch = tool("apply_patch", #"{"input":"--- a/file\n+++ b/file\n@@ -1 +1 @@\n--- old\n+++ new\n"}"#)
        guard case .edit(let a) = TraceContentPresentation.overview(for: edit),
              case .edit(let b) = TraceContentPresentation.overview(for: patch) else { return XCTFail() }
        XCTAssertEqual(a.path, "p")
        XCTAssertEqual(a.lines, [.context("a"), .removal("b"), .addition("X"), .context("c")])
        XCTAssertEqual(b.path, "file")
        XCTAssertEqual(b.added, 1)
        XCTAssertEqual(b.removed, 1)
        XCTAssertNil(TraceContentPresentation.overview(for: tool("Edit", "invalid")))
    }

    func testWrappedLiteralPatchAndCompleteTurnCounts() {
        let patch = #"{"code":"text(await tools.apply_patch(`*** Begin Patch\n*** Update File: sample\n-old\n+new\n+next\n*** End Patch`))"}"#
        var wrapped = tool("exec", patch)
        wrapped.tool?.icon = "edit"
        wrapped.tool?.command = "sample"
        XCTAssertTrue(TraceFilter.edits.matches(wrapped))
        XCTAssertFalse(TraceFilter.commands.matches(wrapped))
        let edit = tool("Edit", #"{"old_string":"a","new_string":"b"}"#)
        XCTAssertEqual(TraceContentPresentation.editCounts(for: [edit, wrapped])?.added, 3)
        XCTAssertEqual(TraceContentPresentation.editCounts(for: [edit, wrapped])?.removed, 2)
        var missing = wrapped
        missing.tool?.args = nil
        XCTAssertNil(TraceContentPresentation.editCounts(for: [edit, missing]))
        var dynamic = wrapped
        dynamic.tool?.args = patch.replacingOccurrences(of: "+new", with: "+${value}")
        XCTAssertNil(TraceContentPresentation.overview(for: dynamic))
        var failed = wrapped
        failed.tool?.status = "failed"
        XCTAssertEqual(TraceContentPresentation.editCounts(for: [edit, failed])?.removed, 1)
    }

    func testPatchHeadersAndLineEndingFallback() {
        let edit = tool("apply_patch", "*** Begin Patch\n*** Update File: dir/a.txt\n-old\n+new\n*** End Patch")
        guard case .edit(let value) = TraceContentPresentation.overview(for: edit) else { return XCTFail() }
        XCTAssertEqual(value.path, "dir/a.txt")
        XCTAssertEqual(value.removed, 1)
        XCTAssertEqual(value.added, 1)
        XCTAssertNil(TraceContentPresentation.overview(for: tool("apply_patch", "no valid patch")))
        XCTAssertNil(TraceContentPresentation.overview(for: tool("Edit", #"{"old_string":"a","new_string":"a\n"}"#)))
    }

    func testUnifiedFileHeadersDoNotInflateCountsOrCreateTheWrongLink() {
        let patch = tool("apply_patch", """
        --- a/first
        +++ b/first
        @@ -1 +1 @@
        --- old
        +++ new
        --- a/second
        +++ b/second
        @@ -0,0 +1,2 @@
        +First
        +Second
        """)
        guard case .edit(let edit) = TraceContentPresentation.overview(for: patch) else { return XCTFail() }
        XCTAssertNil(edit.path)
        XCTAssertEqual(edit.added, 3)
        XCTAssertEqual(edit.removed, 1)
        XCTAssertTrue(edit.lines.contains(.removal("-- old")))
        XCTAssertTrue(edit.lines.contains(.addition("++ new")))
    }

    func testLiteralRawPatchPreservesBackslashesButRejectsSubstitution() {
        let raw = #"{"code":"text(await tools.apply_patch(String.raw`*** Begin Patch\n*** Add File: pattern\n+\\\\d+\n*** End Patch`))"}"#
        var item = tool("exec", raw)
        item.tool?.icon = "edit"
        guard case .edit(let edit) = TraceContentPresentation.overview(for: item) else {
            return XCTFail("Expected an uninterpolated raw patch")
        }
        XCTAssertEqual(edit.path, "pattern")
        XCTAssertTrue(edit.lines.contains(.addition(#"\\d+"#)))
        item.tool?.args = raw.replacingOccurrences(of: "d+", with: "${pattern}")
        XCTAssertNil(TraceContentPresentation.overview(for: item))
    }

    func testWholeFileWritesAndPatchTargets() {
        let write = tool("Write", #"{"file_path":"report.html","content":"<p>Updated</p>"}"#)
        XCTAssertNotNil(TraceContentPresentation.overview(for: write))
        XCTAssertNil(TraceContentPresentation.editCounts(for: [write]))
        guard case .write(let path, let content) = TraceContentPresentation.overview(for: write) else { return XCTFail() }
        XCTAssertEqual(path, "report.html")
        XCTAssertEqual(content, "<p>Updated</p>")
        let append = tool("write_file", #"{"Path":"/project/notes","Content":"Another line","Append":true}"#)
        guard case .write(_, let suffix) = TraceContentPresentation.overview(for: append) else { return XCTFail() }
        XCTAssertEqual(suffix, "Another line")
        let multi = tool("apply_patch", "*** Begin Patch\n*** Update File: a\n+x\n*** Add File: b\n+y\n*** End Patch")
        let moved = tool("apply_patch", "*** Begin Patch\n*** Update File: a\n*** Move to: src/b\n+x\n*** End Patch")
        guard case .edit(let changes) = TraceContentPresentation.overview(for: multi),
              case .edit(let move) = TraceContentPresentation.overview(for: moved) else { return XCTFail() }
        XCTAssertNil(changes.path)
        XCTAssertEqual(move.path, "src/b")
        let incomplete = tool("apply_patch", "*** Begin Patch\n*** Update File: a\n+x\n*** Delete File: b\n*** End Patch")
        XCTAssertNil(TraceContentPresentation.editCounts(for: [incomplete]))
    }

    func testSourcePathsResolveOnlyWithARemoteBase() {
        let source = TraceContentPresentation.sourcePath
        XCTAssertEqual(source("src/./Review.swift", "/project"), "/project/src/Review.swift")
        XCTAssertEqual(source("/repo/a.html", "/other"), "/repo/a.html")
        XCTAssertEqual(source("~/notes", nil), "~/notes")
        XCTAssertNil(source("entry.swift", nil))
        XCTAssertNil(source("entry.swift", "unknown"))
        XCTAssertNil(source("cloud:/repo", "/repo"))
        XCTAssertNil(source("bad\nname", "/repo"))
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

    func testStructuredBoardMessagesAreSearchableWithoutArgumentsOrOutput() {
        let reply = Item(id: "m", ord: 1, kind: "tool", tool: ToolInfo(
            name: "user_message", status: "done", msg: .object(["bubbles": .array([.string("A new delivery")])])
        ))
        XCTAssertTrue(TraceFilter.board.matches(reply, query: "Delivery"))
        let body = String(repeating: "A long post. ", count: 1_500) + "Final sentence"
        let post = BoardReadPost(seq: 45, agent: "builder", title: "Follow up", text: body, done: false)
        var read = Item(id: "r", ord: 2, kind: "tool", tool: ToolInfo(name: "read_board", status: "done", posts: [post]))
        for term in ["builder", "follow up", "final sentence"] {
            XCTAssertTrue(TraceFilter.board.matches(read, query: term), term)
        }
        XCTAssertFalse(TraceFilter.commands.matches(read, query: "builder"))
        let raw = TraceWireProperties.rawJSONString(for: read)
        XCTAssertTrue(raw.contains("Final sentence"))
        XCTAssertTrue(raw.contains("builder"))
        guard case .prose(_, _, let content) = TraceContentPresentation.overview(for: read) else {
            return XCTFail("Structured posts must still have a readable body.")
        }
        for part in ["#45", "@builder", "Follow up", body] { XCTAssertTrue(content.contains(part)) }
        read.tool?.output = "Full post with its original citation."
        guard case .prose(_, _, let full) = TraceContentPresentation.overview(for: read) else { return XCTFail() }
        XCTAssertEqual(full, read.tool?.output)
    }

    func testSearchMatchesTheLabelsInCompactToolHistory() {
        var command = Item(id: "c", ord: 1, kind: "tool", tool: ToolInfo(
            name: "Bash", status: "done", done: "Run on builder swift test",
            act: ["Run on builder", "Run on builder"], detail: "swift test"
        ))
        XCTAssertTrue(TraceFilter.commands.matches(command, query: "builder swift"))
        XCTAssertFalse(TraceFilter.edits.matches(command, query: "builder swift"))
        command.tool?.done = nil
        XCTAssertTrue(TraceFilter.all.matches(command, query: "Run on builder"))
        XCTAssertTrue(TraceFilter.all.matches(command, query: "builder swift"))
        command.tool?.status = "running"
        command.tool?.doing = "Checking package manifests"
        XCTAssertTrue(TraceFilter.all.matches(command, query: "checking package"))
        command.tool?.status = "failed"
        command.tool?.exit = 42
        XCTAssertTrue(TraceFilter.errors.matches(command, query: "Exit 42"))
        let file = Item(id: "f", ord: 2, kind: "tool", tool: ToolInfo(
            name: "write_file", status: "done", artifact: ToolArtifact(name: "Build report", relPath: "out/report.html")
        ))
        XCTAssertTrue(TraceFilter.edits.matches(file, query: "out/report.html"))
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

    private func trigger(_ id: String, agent: String = "review", enabled: Bool = true, fields: String = "") throws -> AutomationTrigger {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let json = #"{"id":"\#(id)","agent":"\#(agent)","enabled":\#(enabled)\#(fields)}"#
        return try decoder.decode(AutomationTrigger.self, from: Data(json.utf8))
    }

    func testAutomationLabelsExcludeIdentifiersAndLiteralCron() throws {
        let local = try XCTUnwrap(TimeZone(identifier: "UTC"))
        XCTAssertEqual(RoutineScheduleFormat.displayCadence("30 9 * * 1-5", zone: "America/Los_Angeles", local: local),
                       "Weekdays at 09:30 Pacific Time")
        XCTAssertEqual(RoutineScheduleFormat.displayCadence("30 9 * * 1-5", zone: "UTC", local: local),
                       "Weekdays at 09:30")
        for expression in ["", "0 9 15 * *", "*/7 * * * *", "0 */5 * * *"] {
            XCTAssertEqual(RoutineScheduleFormat.displayCadence(expression, zone: "UTC"), "Custom schedule")
        }
        XCTAssertEqual(try trigger("h_sample").displayTitle, "Webhook")
        XCTAssertEqual(try trigger("r_sample", fields: #","title":"r_sample","text":"Check builds""#).displayTitle,
                       "Check builds")
        XCTAssertEqual(try trigger("r_sample", fields: #","title":" ","text":"0 8 * * *","cron":"0 8 * * *""#).displayTitle,
                       "Routine")
    }

    func testScheduleWithTimezoneCannotBecomeTheAutomationTitleOrDescription() throws {
        let fields = #","cron":"30 9 * * 1-5","timezone":"America/Los_Angeles","text":"30  9 * * 1-5 America/Los_Angeles""#
        let trigger = try trigger("r_example", fields: fields)
        XCTAssertEqual(trigger.displayTitle, "Routine")
        XCTAssertNil(trigger.displayDetail)
        XCTAssertEqual(trigger.cron, "30 9 * * 1-5")
        XCTAssertEqual(trigger.timezone, "America/Los_Angeles")
        let titled = try self.trigger("r_example", fields: fields + #","title":"Review pending changes""#)
        XCTAssertEqual(titled.displayTitle, "Review pending changes")
        XCTAssertNil(titled.displayDetail)
    }

    func testCommandMetadataAndDiagnosticPreserveTheOriginalStreams() {
        let output = #"{"stdout":"ready","stderr":"Compiling\nfile.swift:4: error: failed\nfatal: stopped","exit_code":2}"#
        let step = tool("run_remote", #"{"command":"swift test","node_id":"host","workdir":"/work path"}"#, output: output)
        guard case .command(let command) = TraceContentPresentation.overview(for: step) else { return XCTFail() }
        XCTAssertEqual(command.node, "host")
        XCTAssertEqual(command.directory, "/work path")
        XCTAssertEqual(command.exit, 2)
        XCTAssertEqual(command.stdout, "ready")
        XCTAssertEqual(command.stderr.map(TraceContentPresentation.diagnostic), "file.swift:4: error: failed")
        XCTAssertEqual(TraceContentPresentation.diagnostic("\n  \n first\nsecond"), "first")
        XCTAssertEqual(step.tool?.output, output)
    }

    func testInlinePreviewIncludesBothSidesOfLongChanges() {
        let edit = TraceContentPresentation.Edit(path: "File.swift", lines:
            Array(repeating: .context("same"), count: 12) +
            Array(repeating: .removal("before"), count: 10) + [.addition("after")])
        XCTAssertEqual(edit.preview.count, 6)
        XCTAssertEqual(edit.preview.first, .removal("before"))
        XCTAssertEqual(edit.preview.last, .addition("after"))
        XCTAssertEqual(edit.removed, 10)
        XCTAssertEqual(edit.added, 1)
    }

    func testAbbreviatedThoughtAcceptsOnlyItsOwnCompletedResult() {
        let preview = Item(id: "step", ord: 4, kind: "thought", text: "Beginning…", ts: 100)
        var full = preview
        full.text = "Beginning\n\nEnd"
        XCTAssertTrue(TraceContentPresentation.matchesPreview(preview, full: full))
        full.live = true
        XCTAssertFalse(TraceContentPresentation.matchesPreview(preview, full: full))
        full.live = false
        full.ts = 101
        XCTAssertFalse(TraceContentPresentation.matchesPreview(preview, full: full))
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

    func testOverviewRefreshFailurePreservesLastSnapshotAndClearsOnRetry() {
        var state = OverviewRefreshState()
        XCTAssertTrue(state.beginFetch("a"))
        XCTAssertFalse(state.finishFetch("a", startedAt: 10, succeeded: true))
        XCTAssertTrue(state.beginFetch("a"))
        XCTAssertFalse(state.beginFetch("a"))
        XCTAssertTrue(state.finishFetch("a", startedAt: 20, succeeded: false))
        XCTAssertEqual(state.failedRefreshes, ["a"])
        XCTAssertEqual(state.snapshotStartedAt["a"], 10)
        XCTAssertTrue(state.beginFetch("a"))
        XCTAssertFalse(state.finishFetch("a", startedAt: 30, succeeded: true))
        XCTAssertTrue(state.failedRefreshes.isEmpty)
        XCTAssertEqual(state.snapshotStartedAt["a"], 30)
        XCTAssertTrue(state.beginFetch("b"))
        XCTAssertFalse(state.finishFetch("b", startedAt: 40, succeeded: false))
        state.reset()
        XCTAssertTrue(state.failedRefreshes.isEmpty)
    }

    func testScheduleMergesOwnedTriggersAndPreservesLegacyMultiRecipientWakes() throws {
        let json = """
        {"id":-9,"agent":"review","agent_label":"Review","sender":"review","channel":"tests",
         "title":"Report","self_wake":true,"at":180000,"routine_id":"r_report","cron":"0 9 * * *",
         "timezone":"UTC","paused":false,"consecutive_failures":1,"last_status":"offline"}
        """
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let summary = try decoder.decode(OverviewScheduled.self, from: Data(json.utf8))
        XCTAssertEqual(summary.automationID, "r_report")
        XCTAssertEqual(summary.consecutiveFailures, 1)
        let wakes = ["review", "test", "old", "archived"].map { agent in
            OverviewScheduled(id: 3, at: 180000, channel: "tests", title: "Build", sender: "review",
                              agent: agent, agentLabel: agent, agentSession: agent)
        }
        let overview = SessionOverview(session: "review", agent: "review", tracks: [
            .init(name: "test", displayName: "Test", session: "test"),
            .init(name: "old", displayName: "Old", status: .archived),
            .init(name: "archived", displayName: "Archived", session: "archived")
        ], scheduled: [summary] + wakes)
        func merge(_ triggers: [AutomationTrigger]) -> [OverviewScheduleEntry] {
            OverviewGrouping.mergedSchedule(overview: overview, currentAgent: nil,
                                             triggers: triggers, archivedSessions: ["archived"])
        }
        XCTAssertEqual(merge([]).map(\.id), ["r_report", "3:review", "3:test"])
        let triggers = try [
            trigger("r_report"), trigger("h_test", agent: "test"), trigger("r_other", agent: "unrelated"),
            trigger("r_archived", agent: "archived"), trigger("h_old", agent: "old")
        ]
        let entries = merge(triggers)
        XCTAssertEqual(entries.map(\.id), ["3:review", "3:test", "r_report", "h_test"])
        guard case .automation = entries[2] else { return XCTFail("Expected the actionable routine") }
    }

    func testScheduleExcludesArchivedOwnersBeforeCountingWakesAndTriggers() throws {
        let tracks = [OverviewTrack(name: "old", displayName: "Old", archivedAt: 10)]
        let wakes = ["review", "old"].map {
            OverviewScheduled(id: 3, at: 180000, channel: "tests", title: "Build", sender: "review",
                              agent: $0, agentLabel: $0)
        }
        let overview = SessionOverview(session: "s", agent: "review", tracks: tracks, scheduled: wakes)
        let triggers = try [trigger("r_report"), trigger("h_old", agent: "old")]
        let entries = OverviewGrouping.mergedSchedule(
            overview: overview, currentAgent: nil, triggers: triggers, archivedSessions: ["s"]
        )
        XCTAssertTrue(entries.isEmpty)
        XCTAssertEqual(OverviewGrouping.availableFilters(for: overview, schedule: entries), [])
    }

    func testSchedulePickerIncludesTriggerOnlyOwnersAndMatchesTheVisibleRows() throws {
        var overview = SessionOverview(session: "s", agent: "review")
        let active = try trigger("r_active", fields: #","next_run_at":180000000"#)
        let paused = try trigger("r_paused", enabled: false)
        let hook = try trigger("h_main")
        let other = try trigger("r_other", agent: "other")
        for triggers in [[active], [paused], [hook], [active, paused, hook]] {
            let rows = OverviewGrouping.mergedSchedule(
                overview: overview, currentAgent: nil, triggers: triggers + [other], archivedSessions: []
            )
            XCTAssertEqual(OverviewGrouping.availableFilters(for: overview, schedule: rows), [.all, .files, .scheduled])
            XCTAssertEqual(rows.map(\.id), triggers.map(\.id))
        }
        overview.scheduled = [OverviewScheduled(id: 4, at: 10, channel: "tests", title: "Check",
                                                sender: "review", agent: "review", agentLabel: "Review")]
        let rows = OverviewGrouping.mergedSchedule(
            overview: overview, currentAgent: nil, triggers: [active, paused, hook, other], archivedSessions: []
        )
        XCTAssertEqual(rows.count, 4)
        XCTAssertEqual(OverviewToolbarLayout.label(for: .scheduled, filesCount: 0,
                                                    scheduledCount: rows.count, showCounts: true), "Scheduled 4")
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
