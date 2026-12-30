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

    @Test("Thinking tools never collapse arguments or results, including multi-underscore MCP plugin prefixes")
    func thinkingToolsNeverCollapse() {
        for toolName in [
            "think",
            "thinking",
            "sequentialthinking",
            "mcp_demo_srv_thinking",
            "mcp__plugin_demo_thinking__think",
            "mcp__claude_ai_demo__sequential_thinking",
        ] {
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

    @Test("Allowlisted prose tools keep primary text fields uncollapsed, including >1200-char user_message bubbles")
    func proseToolsNeverCollapse() {
        let sendMsg = makeItem(
            kind: "tool",
            tool: ToolInfo(name: "mcp__plugin_demo_board__send_message", status: "done", args: #"{"text":"Hello"}"#)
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

        // End-to-end through TraceWireProperties.partition: user_message bubbles > 1200 chars must not be truncated.
        let longBubbleA = String(repeating: "A", count: 2_500) + "TAIL-A"
        let longBubbleB = String(repeating: "B", count: 2_000) + "TAIL-B"
        let userMsg = makeItem(
            kind: "tool",
            tool: ToolInfo(
                name: "user_message",
                status: "done",
                msg: .object(["bubbles": .array([.string(longBubbleA), .string(longBubbleB)])])
            )
        )
        let userMsgPartition = TraceWireProperties.partition(item: userMsg)
        let bubblesProp = userMsgPartition.primary.first { $0.pathComponents == ["arguments", "bubbles"] }
        #expect(bubblesProp != nil)
        if case .stringArray(let list)? = bubblesProp?.value {
            #expect(list == [longBubbleA, longBubbleB])
        } else {
            Issue.record("Expected full stringArray for user_message bubbles")
        }
        #expect(TraceContentPresentation.style(for: userMsg, property: bubblesProp!) == .init(isProse: true, neverCollapse: true))

        let post = makeItem(
            kind: "tool",
            tool: ToolInfo(name: "mcp__claude_ai_board__post", status: "done", args: #"{"channel":"dev","title":"Summary","text":"Full body"}"#)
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

    @Test("Non-allowlisted tools (raw, fetch, search, download, plugins, unknown) stay monospace and collapsible")
    func nonAllowlistedToolsStayCollapsible() {
        let cases: [(String, [String])] = [
            ("run_command", ["response", "output"]),
            ("exec_command", ["response", "output"]),
            ("node_exec", ["response", "result", "stdout"]),
            ("node_download", ["response", "result", "content"]),
            ("node_upload", ["arguments", "content"]),
            ("read_file", ["response", "result"]),
            ("write_file", ["arguments", "Content"]),
            ("mcp__plugin_demo_fs__write_file", ["arguments", "content"]),
            ("edit_file", ["arguments", "Replacement"]),
            ("read_board", ["response", "result"]),
            ("search_web", ["response", "result"]),
            ("websearch", ["response", "result"]),
            ("web_fetch", ["response", "result", "content"]),
            ("firecrawl_scrape", ["response", "result", "content"]),
            ("firecrawl_search", ["response", "result", "description"]),
            ("mcp__plugin_demo_firecrawl__firecrawl_parse", ["response", "result", "text"]),
            ("get_post", ["response", "result", "body"]),
            ("gmail_get_message", ["response", "result", "body"]),
            ("API-retrieve-page-markdown", ["response", "result", "content"]),
            ("unknown_external_tool", ["response", "result", "text"]),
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

    @Test("stripMcpPrefix strips multi-underscore double-underscore plugin prefixes")
    func stripMcpPrefixHandlesPluginServerNames() {
        #expect(TraceWireProperties.stripMcpPrefix("mcp__plugin_demo_fs__write_file") == "write_file")
        #expect(TraceWireProperties.stripMcpPrefix("mcp__claude_ai_board__post") == "post")
        #expect(TraceWireProperties.stripMcpPrefix("mcp__agentix__send_message") == "send_message")
        #expect(TraceWireProperties.stripMcpPrefix("mcp_demo_board_post") == "post")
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

    @Test("Clamp respects visual-line budget, CRLF, trailing newlines, wrapping, and CJK width")
    func clampingRespectsVisualLineBudgetAndEdgeCases() {
        let budget = TraceContentPresentation.clampBudget(viewportWidth: 640, viewportHeight: 720, embedded: true)

        // 18 lines (~1000 chars) previously clamped at 10 lines / 640 chars; now fits comfortably without folding.
        let medium = (1...18).map { "line \($0): " + String(repeating: "a", count: 48) }.joined(separator: "\n")
        let mediumResult = TraceContentPresentation.clamp(text: medium, budget: budget)
        #expect(!mediumResult.isClamped)
        #expect(mediumResult.text == medium)
        #expect(mediumResult.lineCount == 18)

        // Exact visual-line boundary (with and without trailing LF/CRLF) does not mis-clamp.
        let exact = (1...budget.maxVisualLines).map { "row \($0)" }.joined(separator: "\n")
        let exactResult = TraceContentPresentation.clamp(text: exact, budget: budget)
        #expect(!exactResult.isClamped)
        #expect(exactResult.lineCount == budget.maxVisualLines)

        let exactTrailingLF = exact + "\n"
        let exactTrailingLFResult = TraceContentPresentation.clamp(text: exactTrailingLF, budget: budget)
        #expect(!exactTrailingLFResult.isClamped)
        #expect(exactTrailingLFResult.lineCount == budget.maxVisualLines)

        let exactTrailingCRLF = (1...budget.maxVisualLines).map { "row \($0)" }.joined(separator: "\r\n") + "\r\n"
        let exactTrailingCRLFResult = TraceContentPresentation.clamp(text: exactTrailingCRLF, budget: budget)
        #expect(!exactTrailingCRLFResult.isClamped)
        #expect(exactTrailingCRLFResult.lineCount == budget.maxVisualLines)

        // One line past budget triggers clamping cleanly.
        let overByOne = (1...(budget.maxVisualLines + 1)).map { "row \($0)" }.joined(separator: "\n")
        let overResult = TraceContentPresentation.clamp(text: overByOne, budget: budget)
        #expect(overResult.isClamped)
        #expect(overResult.lineCount == budget.maxVisualLines + 1)
        #expect(overResult.text.hasSuffix("\n…"))
        #expect(!overResult.text.contains("row \(budget.maxVisualLines + 1)"))

        // CRLF lines (e.g. PTY/HTTP output) must not bypass visual-line clamping.
        let crlfMany = String(repeating: "ok\r\n", count: 400)
        let crlfResult = TraceContentPresentation.clamp(text: crlfMany, budget: budget)
        #expect(crlfResult.isClamped)
        #expect(crlfResult.lineCount == 400)
        #expect(crlfResult.text.hasSuffix("\n…"))
        #expect(TraceContentPresentation.logicalLineCount(of: crlfResult.text) == budget.maxVisualLines + 1)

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

        // Bounded multiline check and count labels for huge single-line payloads.
        #expect(!TraceContentPresentation.isMultiline("short"))
        #expect(TraceContentPresentation.isMultiline("a\r\nb"))
        #expect(TraceContentPresentation.isMultiline(String(repeating: "z", count: 100)))
        #expect(TraceContentPresentation.countLabel(for: "a\nb", lineCount: 2) == "2 lines")
        #expect(TraceContentPresentation.countLabel(for: String(repeating: "x", count: 1200), lineCount: 1) == "1200 chars")
        #expect(TraceContentPresentation.countLabel(for: String(repeating: "x", count: 32_768), lineCount: 1) == "32 KB")
    }
}
