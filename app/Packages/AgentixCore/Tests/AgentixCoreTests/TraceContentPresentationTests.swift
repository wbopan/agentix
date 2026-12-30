import Foundation
import Testing
@testable import AgentixCore

@Suite("Trace Content Presentation")
struct TraceContentPresentationTests {
    private func makeItem(
        kind: String,
        body: String = "",
        tool: ToolInfo? = nil
    ) -> Item {
        Item(id: "it-1", ord: 1, kind: kind, text: body, tool: tool)
    }

    @Test("Thinking and conversational steps render as uncollapsed prose")
    func thinkingAndConversationalStepsNeverCollapse() {
        for kind in ["thought", "agent", "commentary", "user", "inbox", "wake"] {
            let item = makeItem(kind: kind, body: String(repeating: "Paragraph line.\n", count: 60))
            let prop = TraceFlatProperty(
                pathComponents: [kind == "thought" ? "thinking" : "content"],
                value: .string(item.body)
            )
            let style = TraceContentPresentation.style(for: item, property: prop)
            #expect(style.isProse, "Expected prose style for \(kind)")
            #expect(style.neverCollapse, "Expected uncollapsed rendering for \(kind)")
        }
    }

    @Test("Thinking tools never collapse arguments or results")
    func thinkingToolsNeverCollapse() {
        for toolName in ["think", "thinking", "sequentialthinking", "mcp_demo_srv_thinking"] {
            let item = makeItem(
                kind: "tool",
                tool: ToolInfo(name: toolName, status: "done", output: "Deep analysis", args: #"{"thought":"Step 1"}"#)
            )
            let argProp = TraceFlatProperty(pathComponents: ["arguments", "thought"], value: .string("Step 1"))
            let resProp = TraceFlatProperty(pathComponents: ["response", "result"], value: .string("Deep analysis"))

            #expect(TraceContentPresentation.style(for: item, property: argProp) == .init(isProse: true, neverCollapse: true))
            #expect(TraceContentPresentation.style(for: item, property: resProp) == .init(isProse: true, neverCollapse: true))
        }

        let wrapped = makeItem(
            kind: "tool",
            tool: ToolInfo(
                name: "call_mcp_tool",
                status: "done",
                args: #"{"ServerName":"demo","ToolName":"sequential_thinking","Arguments":{"thought":"Reasoning"}}"#
            )
        )
        let prop = TraceFlatProperty(pathComponents: ["arguments", "Arguments", "thought"], value: .string("Reasoning"))
        #expect(TraceContentPresentation.style(for: wrapped, property: prop) == .init(isProse: true, neverCollapse: true))
    }

    @Test("Prose-paragraph tools keep primary text fields uncollapsed")
    func proseToolsNeverCollapse() {
        let sendMsg = makeItem(
            kind: "tool",
            tool: ToolInfo(name: "mcp_demo_board_send_message", status: "done", args: #"{"text":"Hello"}"#)
        )
        let sendProp = TraceFlatProperty(pathComponents: ["arguments", "text"], value: .string("Hello"))
        #expect(TraceContentPresentation.style(for: sendMsg, property: sendProp) == .init(isProse: true, neverCollapse: true))

        let peerSend = makeItem(
            kind: "tool",
            tool: ToolInfo(name: "send_message", status: "done", args: #"{"Recipient":"conv-1","Message":"Report"}"#)
        )
        let peerPartition = TraceWireProperties.partition(item: peerSend)
        let peerMsgProp = peerPartition.primary.first { $0.pathComponents == ["arguments", "Message"] }
        #expect(peerMsgProp != nil)
        #expect(TraceContentPresentation.style(for: peerSend, property: peerMsgProp!) == .init(isProse: true, neverCollapse: true))

        let bubblesProp = TraceFlatProperty(pathComponents: ["arguments", "bubbles"], value: .stringArray(["A", "B"]))
        #expect(TraceContentPresentation.style(for: sendMsg, property: bubblesProp) == .init(isProse: true, neverCollapse: true))

        let post = makeItem(
            kind: "tool",
            tool: ToolInfo(name: "post", status: "done", args: #"{"channel":"dev","title":"Summary","text":"Full body"}"#)
        )
        let postText = TraceFlatProperty(pathComponents: ["arguments", "text"], value: .string("Full body"))
        #expect(TraceContentPresentation.style(for: post, property: postText) == .init(isProse: true, neverCollapse: true))

        let subagent = makeItem(
            kind: "tool",
            tool: ToolInfo(name: "invoke_subagent", status: "done", output: "Detailed findings", args: #"{"Prompt":"Investigate"}"#)
        )
        let promptProp = TraceFlatProperty(pathComponents: ["arguments", "Prompt"], value: .string("Investigate"))
        let resultProp = TraceFlatProperty(pathComponents: ["response", "result"], value: .string("Detailed findings"))
        #expect(TraceContentPresentation.style(for: subagent, property: promptProp) == .init(isProse: true, neverCollapse: true))
        #expect(TraceContentPresentation.style(for: subagent, property: resultProp) == .init(isProse: true, neverCollapse: true))
    }

    @Test("Code, file, shell, and bulk-read tools stay monospace and collapsible")
    func rawOutputToolsStayCollapsible() {
        let cases: [(String, [String])] = [
            ("run_command", ["response", "output"]),
            ("exec_command", ["response", "output"]),
            ("node_exec", ["response", "result", "stdout"]),
            ("read_file", ["response", "result"]),
            ("write_file", ["arguments", "Content"]),
            ("write", ["arguments", "content"]),
            ("edit_file", ["arguments", "Replacement"]),
            ("read_board", ["response", "result"]),
            ("firecrawl_scrape", ["response", "result", "content"]),
            ("drive_read", ["response", "result", "content"]),
            ("wechat_read_chat", ["response", "result", "text"]),
        ]

        for (toolName, path) in cases {
            let item = makeItem(kind: "tool", tool: ToolInfo(name: toolName, status: "done"))
            let prop = TraceFlatProperty(pathComponents: path, value: .string("raw payload"))
            let style = TraceContentPresentation.style(for: item, property: prop)
            #expect(!style.isProse, "Expected monospace style for \(toolName).\(path.joined(separator: "."))")
            #expect(!style.neverCollapse, "Expected collapsible behavior for \(toolName).\(path.joined(separator: "."))")
        }

        // Structured arrays forced to monospace always remain collapsible even on prose tools.
        let post = makeItem(kind: "tool", tool: ToolInfo(name: "post", status: "done"))
        let arrProp = TraceFlatProperty(pathComponents: ["arguments", "text"], value: .structuredArray("[]"))
        #expect(TraceContentPresentation.style(for: post, property: arrProp, forceMono: true) == .init(isProse: false, neverCollapse: false))
    }

    @Test("Half-screen clamp budget scales with viewport and exceeds the legacy 10-line cap")
    func halfScreenBudgetScalesWithViewport() {
        let laptop = TraceContentPresentation.clampBudget(viewportWidth: 640, viewportHeight: 720, embedded: true)
        let tallDesktop = TraceContentPresentation.clampBudget(viewportWidth: 840, viewportHeight: 1000, embedded: true)
        let phone = TraceContentPresentation.clampBudget(viewportWidth: 390, viewportHeight: 680, embedded: false)
        let fallback = TraceContentPresentation.clampBudget(viewportWidth: 0, viewportHeight: 0, embedded: true)

        #expect(laptop.targetHeight >= 360 && laptop.targetHeight <= 420)
        #expect(laptop.maxVisualLines >= 20)
        #expect(tallDesktop.maxVisualLines > laptop.maxVisualLines)
        #expect(tallDesktop.colsPerLine > laptop.colsPerLine)
        #expect(phone.targetHeight >= 300 && phone.targetHeight <= 380)
        #expect(phone.maxVisualLines >= 18)
        #expect(fallback.maxVisualLines >= 20)
    }

    @Test("Medium raw outputs stay uncollapsed while oversized outputs clamp cleanly at visual budget")
    func clampingRespectsVisualLineBudgetAndWrapping() {
        let budget = TraceContentPresentation.clampBudget(viewportWidth: 640, viewportHeight: 720, embedded: true)

        // 18 lines (~1000 chars) previously clamped at 10 lines / 640 chars; now fits comfortably without folding.
        let medium = (1...18).map { "line \($0): " + String(repeating: "a", count: 48) }.joined(separator: "\n")
        let mediumResult = TraceContentPresentation.clamp(text: medium, budget: budget)
        #expect(!mediumResult.isClamped)
        #expect(mediumResult.text == medium)
        #expect(mediumResult.lineCount == 18)

        // Exact visual-line boundary does not clamp; one more line triggers clamping.
        let exact = (1...budget.maxVisualLines).map { "row \($0)" }.joined(separator: "\n")
        let exactResult = TraceContentPresentation.clamp(text: exact, budget: budget)
        #expect(!exactResult.isClamped)
        #expect(exactResult.lineCount == budget.maxVisualLines)

        let overByOne = (1...(budget.maxVisualLines + 1)).map { "row \($0)" }.joined(separator: "\n")
        let overResult = TraceContentPresentation.clamp(text: overByOne, budget: budget)
        #expect(overResult.isClamped)
        #expect(overResult.lineCount == budget.maxVisualLines + 1)
        #expect(overResult.text.hasSuffix("\n…"))
        #expect(!overResult.text.contains("row \(budget.maxVisualLines + 1)"))

        // Long single-line minified JSON wraps by display columns and clamps cleanly.
        let minified = String(repeating: "x", count: budget.maxVisualLines * budget.colsPerLine + 500)
        let singleLineResult = TraceContentPresentation.clamp(text: minified, budget: budget)
        #expect(singleLineResult.isClamped)
        #expect(singleLineResult.lineCount == 1)
        #expect(singleLineResult.text.hasSuffix("…"))
        #expect(singleLineResult.text.count <= budget.maxVisualLines * budget.colsPerLine)

        // Wide CJK characters count as 2 columns so wrapped height does not double.
        let cjkLong = String(repeating: "文", count: budget.maxVisualLines * budget.colsPerLine)
        let cjkResult = TraceContentPresentation.clamp(text: cjkLong, budget: budget)
        #expect(cjkResult.isClamped)
        #expect(cjkResult.text.count <= (budget.maxVisualLines * budget.colsPerLine) / 2 + 1)
    }
}
