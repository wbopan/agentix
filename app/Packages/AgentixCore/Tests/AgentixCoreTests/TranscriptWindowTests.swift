import Testing
@testable import AgentixCore

@Suite("Transcript window")
struct TranscriptWindowTests {
    private func step(_ ord: Int, kind: String = "tool", toolName: String? = "read_file", status: String? = "done") -> Item {
        let tool = kind == "tool" ? ToolInfo(name: toolName, status: status) : nil
        return Item(id: "i\(ord)", ord: Double(ord), kind: kind, text: kind == "user" || kind == "agent" ? "msg \(ord)" : nil, tool: tool)
    }

    @Test("Keeps default 80-item floor for short or chatty conversations")
    func keepsDefaultFloorForShortOrChatty() {
        let short = (1...20).map { step($0, kind: "user") }
        #expect(TranscriptWindow.initialTailCount(for: short) == 80)

        let chatty = (1...200).map { step($0, kind: $0.isMultiple(of: 2) ? "agent" : "user") }
        #expect(TranscriptWindow.initialTailCount(for: chatty) == 80)
    }

    @Test("Expands past tool-heavy tail until enough visible messages are included")
    func expandsPastToolHeavyTail() {
        var items: [Item] = []
        // Earlier conversation with 12 visible user/user_message turns (ords 1..24)
        for i in 1...12 {
            items.append(step(i * 2 - 1, kind: "user"))
            items.append(step(i * 2, kind: "tool", toolName: "user_message", status: "done"))
        }
        // 180 internal tool steps at the tail, plus 2 visible messages at the very end
        for i in 25...204 {
            items.append(step(i, kind: "tool", toolName: "read_file", status: "done"))
        }
        items.append(step(205, kind: "user"))
        items.append(step(206, kind: "tool", toolName: "user_message", status: "done"))

        let count = TranscriptWindow.initialTailCount(for: items)
        // Needs 10 more visible items before ord 25 -> reaches back to ord 15 (192 items from tail)
        #expect(count == 192)
    }

    @Test("Caps expansion at maxItems even when almost all steps are hidden")
    func capsExpansionAtMaxItems() {
        var items = (1...450).map { step($0, kind: "tool", toolName: "run_command", status: "done") }
        items.append(step(451, kind: "user"))
        #expect(TranscriptWindow.initialTailCount(for: items) == TranscriptWindow.defaultMaxItems)
    }

    @Test("Counts cited inbox messages and done ask_question tools as visible")
    func countsVisibleVariants() {
        var cited = Item(id: "in1", ord: 1, kind: "inbox", text: "note")
        cited.cite = "quoted user speech"
        let plainInbox = Item(id: "in2", ord: 2, kind: "inbox", text: "peer chatter")
        let runningMsg = step(3, kind: "tool", toolName: "user_message", status: "running")
        let asked = step(4, kind: "tool", toolName: "ask_question", status: "done")

        #expect(TranscriptWindow.isTranscriptVisible(cited))
        #expect(!TranscriptWindow.isTranscriptVisible(plainInbox))
        #expect(!TranscriptWindow.isTranscriptVisible(runningMsg))
        #expect(TranscriptWindow.isTranscriptVisible(asked))
    }
}
