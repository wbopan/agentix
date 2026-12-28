import Testing
@testable import AgentixCore

@Suite("Trace Row Layout")
struct TraceRowLayoutTests {
    @Test("Empty entries produce no rows and no bottom scroll target")
    func emptyEntries() {
        let rows = TraceRowLayout.flatten([])
        #expect(rows.isEmpty)
        #expect(TraceRowLayout.bottomTargetID(in: rows) == nil)
    }

    @Test("Single-step and multi-step turns assign exact card slices")
    func cardSliceAssignment() {
        let single = TraceRowLayout.flatten([
            .turn(id: "t1", stepIDs: ["s1"], showThinkingFrontier: false),
        ])
        #expect(single == [
            TraceFlatRow(id: "turn-t1", kind: .turnHeader(turnID: "t1"), hasTopGap: false),
            TraceFlatRow(id: "row-s1", kind: .step(turnID: "t1", itemID: "s1", slice: .single), hasTopGap: false),
        ])
        #expect(TraceRowLayout.bottomTargetID(in: single) == "row-s1")

        let multi = TraceRowLayout.flatten([
            .turn(id: "t2", stepIDs: ["a", "b", "c"], showThinkingFrontier: false),
        ])
        #expect(multi.map(\.kind) == [
            .turnHeader(turnID: "t2"),
            .step(turnID: "t2", itemID: "a", slice: .first),
            .step(turnID: "t2", itemID: "b", slice: .middle),
            .step(turnID: "t2", itemID: "c", slice: .last),
        ])
        #expect(TraceRowLayout.bottomTargetID(in: multi) == "row-c")
    }

    @Test("Active thinking frontier closes the turn card and becomes the bottom target")
    func thinkingFrontierSlices() {
        let oneStepThinking = TraceRowLayout.flatten([
            .turn(id: "t1", stepIDs: ["s1"], showThinkingFrontier: true),
        ])
        #expect(oneStepThinking.map(\.kind) == [
            .turnHeader(turnID: "t1"),
            .step(turnID: "t1", itemID: "s1", slice: .first),
            .thinkingFrontier(turnID: "t1", slice: .last),
        ])
        #expect(TraceRowLayout.bottomTargetID(in: oneStepThinking) == "thinking-t1")

        let zeroStepThinking = TraceRowLayout.flatten([
            .turn(id: "t0", stepIDs: [], showThinkingFrontier: true),
        ])
        #expect(zeroStepThinking.map(\.kind) == [
            .turnHeader(turnID: "t0"),
            .thinkingFrontier(turnID: "t0", slice: .single),
        ])
        #expect(TraceRowLayout.bottomTargetID(in: zeroStepThinking) == "thinking-t0")
    }

    @Test("Top gap applies between entries and after a leading load-earlier row")
    func topGapSpacingAndEvents() {
        let entries: [TraceRowLayout.EntryDescriptor] = [
            .turn(id: "t1", stepIDs: ["s1"], showThinkingFrontier: false),
            .event(id: "e1"),
            .turn(id: "t2", stepIDs: ["s2", "s3"], showThinkingFrontier: false),
        ]

        let withoutHeader = TraceRowLayout.flatten(entries, hasLeadingHeader: false)
        #expect(withoutHeader.map(\.id) == [
            "turn-t1",
            "row-s1",
            "ev-e1",
            "turn-t2",
            "row-s2",
            "row-s3",
        ])
        #expect(withoutHeader.map(\.hasTopGap) == [
            false,
            false,
            true,
            true,
            false,
            false,
        ])

        let withHeader = TraceRowLayout.flatten(entries, hasLeadingHeader: true)
        #expect(withHeader.first?.hasTopGap == true)
        #expect(withHeader[1].hasTopGap == false)
        #expect(withHeader[2].hasTopGap == true)
        #expect(withHeader[3].hasTopGap == true)
    }

    @Test("Duplicate step IDs within a turn are deduplicated without breaking card slices")
    func duplicateStepIDs() {
        let rows = TraceRowLayout.flatten([
            .turn(id: "t1", stepIDs: ["s1", "s1", "s2"], showThinkingFrontier: false),
        ])
        #expect(rows.map(\.id) == ["turn-t1", "row-s1", "row-s2"])
        #expect(rows.map(\.kind) == [
            .turnHeader(turnID: "t1"),
            .step(turnID: "t1", itemID: "s1", slice: .first),
            .step(turnID: "t1", itemID: "s2", slice: .last),
        ])
    }

    @Test("Cross-turn duplicate step IDs and duplicate turn IDs preserve intact card slices")
    func crossTurnDuplicateStepAndTurnIDs() {
        let rows = TraceRowLayout.flatten([
            .turn(id: "t1", stepIDs: ["s1", "s2"], showThinkingFrontier: false),
            .turn(id: "t2", stepIDs: ["s2", "s3"], showThinkingFrontier: false),
            .turn(id: "t2", stepIDs: ["s4"], showThinkingFrontier: false),
        ])
        #expect(rows.map(\.id) == ["turn-t1", "row-s1", "row-s2", "turn-t2", "row-s3"])
        #expect(rows.map(\.kind) == [
            .turnHeader(turnID: "t1"),
            .step(turnID: "t1", itemID: "s1", slice: .first),
            .step(turnID: "t1", itemID: "s2", slice: .last),
            .turnHeader(turnID: "t2"),
            .step(turnID: "t2", itemID: "s3", slice: .single),
        ])
    }

    @Test("Long session with huge final turn flattens every step to an independent row")
    func largeHeterogeneousSessionFlattening() {
        let entries: [TraceRowLayout.EntryDescriptor] = (1...94).map { n in
            let stepCount = (n == 94) ? 200 : 2
            let stepIDs = (0..<stepCount).map { "t\(n)-s\($0)" }
            return .turn(id: "t\(n)", stepIDs: stepIDs, showThinkingFrontier: n == 94)
        }
        let rows = TraceRowLayout.flatten(entries, hasLeadingHeader: true)

        // 94 headers + (93 * 2 + 200) steps + 1 thinking frontier = 481 rows.
        #expect(rows.count == 481)
        #expect(Set(rows.map(\.id)).count == rows.count)
        #expect(TraceRowLayout.bottomTargetID(in: rows) == "thinking-t94")
        #expect(rows.contains { $0.id == TraceRowLayout.turnHeaderTargetID(for: "t94") })
        #expect(rows.contains { $0.id == TraceRowLayout.turnHeaderTargetID(for: "t1") })
    }

    @Test("Pending items flatten into a separate card below the running turn thinking frontier")
    func pendingSectionAfterThinkingFrontier() {
        let rows = TraceRowLayout.flatten([
            .turn(id: "t1", stepIDs: ["s1"], showThinkingFrontier: true),
            .pending(itemIDs: ["q1", "q1", "q2"]),
        ])
        #expect(rows.map(\.id) == [
            "turn-t1",
            "row-s1",
            "thinking-t1",
            "pending-header",
            "pending-q1",
            "pending-q2",
        ])
        #expect(rows.map(\.kind) == [
            .turnHeader(turnID: "t1"),
            .step(turnID: "t1", itemID: "s1", slice: .first),
            .thinkingFrontier(turnID: "t1", slice: .last),
            .pendingHeader,
            .pendingItem(itemID: "q1", slice: .first),
            .pendingItem(itemID: "q2", slice: .last),
        ])
        #expect(rows.map(\.hasTopGap) == [false, false, false, true, false, false])
        #expect(TraceRowLayout.bottomTargetID(in: rows) == "pending-q2")

        let emptyPending = TraceRowLayout.flatten([.pending(itemIDs: [])])
        #expect(emptyPending.isEmpty)
    }
}
