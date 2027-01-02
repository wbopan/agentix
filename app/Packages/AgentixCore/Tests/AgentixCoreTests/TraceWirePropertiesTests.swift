import Foundation
import Testing
@testable import AgentixCore

@Suite("Trace Wire Properties")
struct TraceWirePropertiesTests {
    private func makeItem(
        id: String = "it-1",
        kind: String,
        body: String = "",
        tool: ToolInfo? = nil
    ) -> Item {
        Item(id: id, ord: 1, kind: kind, text: body, tool: tool)
    }

    @Test("Colliding dotted key and nested object stay distinct without crashing")
    func collidingDottedAndNestedPaths() {
        let args = #"{"a.b": 1, "a": {"b": 2}}"#
        let item = makeItem(
            kind: "tool",
            tool: ToolInfo(name: "custom_tool", status: "done", args: args)
        )

        let partitioned = TraceWireProperties.partition(item: item)
        let all = partitioned.primary + partitioned.rest
        let dotted = all.first { $0.pathComponents == ["arguments", "a.b"] }
        let nested = all.first { $0.pathComponents == ["arguments", "a", "b"] }

        #expect(dotted != nil)
        #expect(nested != nil)
        #expect(dotted?.value == .int(1))
        #expect(nested?.value == .int(2))
        #expect(dotted?.id != nested?.id)
        #expect(dotted?.namespacePrefix == "arguments.")
        #expect(dotted?.leafKey == "a.b")
        #expect(nested?.namespacePrefix == "arguments.a.")
        #expect(nested?.leafKey == "b")
        #expect(Set(all.map(\.id)).count == all.count)
    }

    @Test("User text containing JSON stays a literal string and is never parsed")
    func userMessageJSONStaysLiteral() {
        let jsonText = #"{"a.b": 1, "a": {"b": 2}}"#
        let userItem = makeItem(kind: "user", body: jsonText)
        let partitioned = TraceWireProperties.partition(item: userItem)
        let all = partitioned.primary + partitioned.rest

        let content = all.first { $0.pathComponents == ["content"] }
        #expect(content?.value == .string(jsonText))
        #expect(all.filter { $0.pathComponents.first == "content" }.count == 1)
    }

    @Test("Nested JSON strings inside tool arguments and file outputs stay literal")
    func nestedStringsInArgsAndReadFileStayLiteral() {
        let embedded = #"{"nested": true, "count": 3}"#
        let postItem = makeItem(
            kind: "tool",
            tool: ToolInfo(
                name: "mcp_demo_board_post",
                status: "done",
                args: #"{"channel":"dev","text":"{\"nested\": true, \"count\": 3}"}"#
            )
        )
        let postPartition = TraceWireProperties.partition(item: postItem)
        let postText = postPartition.primary.first { $0.pathComponents == ["arguments", "text"] }
        #expect(postText?.value == .string(embedded))

        let readItem = makeItem(
            kind: "tool",
            tool: ToolInfo(
                name: "read_file",
                status: "done",
                output: #"{"name":"agentix","private":true}"#,
                args: #"{"Path":"/tmp/package.json"}"#
            )
        )
        let readPartition = TraceWireProperties.partition(item: readItem)
        let readResult = (readPartition.primary + readPartition.rest).first { $0.pathComponents == ["response", "result"] }
        #expect(readResult?.value == .string(#"{"name":"agentix","private":true}"#))
    }

    @Test("Structured MCP tool output unpacks top-level JSON once without exploding inner JSON strings")
    func structuredMcpOutputUnpacksOnce() {
        let innerStdout = #"{"ok":true}"#
        let item = makeItem(
            kind: "tool",
            tool: ToolInfo(
                name: "call_mcp_tool",
                status: "done",
                output: #"{"exit_code":0,"stdout":"{\"ok\":true}"}"#,
                args: #"{"ServerName":"demo_remote","ToolName":"run_remote","Arguments":{"node_id":"node-1","command":"echo hi"}}"#
            )
        )

        #expect(TraceWireProperties.displayName(for: item) == "run_remote")
        let partitioned = TraceWireProperties.partition(item: item)
        let primaryPaths = partitioned.primary.map(\.pathComponents)

        #expect(primaryPaths.contains(["arguments", "Arguments", "node_id"]))
        #expect(primaryPaths.contains(["arguments", "Arguments", "command"]))
        #expect(primaryPaths.contains(["response", "result", "exit_code"]))
        #expect(primaryPaths.contains(["response", "result", "stdout"]))
        let stdoutProp = partitioned.primary.first { $0.pathComponents == ["response", "result", "stdout"] }
        #expect(stdoutProp?.value == .string(innerStdout))
    }

    @Test("Codex exec_command arguments.cmd stays in primary fields")
    func codexExecCommandCuratesCmd() {
        let item = makeItem(
            kind: "tool",
            tool: ToolInfo(
                name: "exec_command",
                status: "done",
                command: "git status",
                output: "clean",
                exit: 0,
                args: #"{"cmd":"git status","workdir":"/tmp/repo"}"#
            )
        )
        let partitioned = TraceWireProperties.partition(item: item)
        let primaryPaths = partitioned.primary.map(\.pathComponents)
        #expect(primaryPaths.contains(["arguments", "cmd"]))
        #expect(primaryPaths.contains(["response", "exit_code"]))
        #expect(primaryPaths.contains(["response", "output"]))
    }

    @Test("Deeply nested objects and huge structured arrays are bounded")
    func deepNestingAndHugeArraysBounded() {
        var deep: JSONValue = .object(["leaf": .string("done")])
        for _ in 0..<14 {
            deep = .object(["n": deep])
        }
        let flat = TraceWireProperties.flatten(["arguments": deep])
        #expect(flat.count == 1)
        #expect(flat[0].pathComponents.count <= 10)

        let hugeArray = (0..<120).map { i in
            JSONValue.object(["title": .string("Step \(i)"), "status": .string("done")])
        }
        let arrFlat = TraceWireProperties.flatten(["arguments": .object(["steps": .array(hugeArray)])])
        #expect(arrFlat.count == 1)
        if case .structuredArray(let formatted) = arrFlat[0].value {
            #expect(formatted.contains("… +70 more items"))
        } else {
            Issue.record("Expected structuredArray value")
        }

        // Huge string array and huge checklist title stay strictly within 12k char cap
        let hugeStrings = (0..<40).map { _ in JSONValue.string(String(repeating: "s", count: 2000)) }
        let strArrFlat = TraceWireProperties.flatten(["arguments": .object(["lines": .array(hugeStrings)])])
        if case .stringArray(let list) = strArrFlat.first?.value {
            #expect(list.joined(separator: ", ").count <= 12_100)
            #expect(list.last?.contains("more") == true)
        } else {
            Issue.record("Expected stringArray value")
        }

        let hugeTitleStep = [JSONValue.object(["title": .string(String(repeating: "t", count: 20_000)), "status": .string("done")])]
        let titleFlat = TraceWireProperties.flatten(["arguments": .object(["steps": .array(hugeTitleStep)])])
        if case .structuredArray(let formatted) = titleFlat.first?.value {
            #expect(formatted.count <= 1300)
            #expect(formatted.hasSuffix("…"))
        } else {
            Issue.record("Expected structuredArray value")
        }
    }
}
