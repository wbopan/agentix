import Foundation

/// A single leaf property produced by flattening a wire JSON payload using independent path components.
public struct TraceFlatProperty: Identifiable, Hashable, Sendable {
    public enum Value: Hashable, Sendable {
        case string(String)
        case int(Int64)
        case double(Double)
        case bool(Bool)
        case null
        case stringArray([String])
        case structuredArray(String)
        case emptyObject
    }

    public let pathComponents: [String]
    public let value: Value

    public init(pathComponents: [String], value: Value) {
        self.pathComponents = pathComponents
        self.value = value
    }

    /// Collision-free canonical identifier derived from the raw path components
    /// (length-prefixed so `["a.b"]` and `["a", "b"]` never collide).
    public var id: String {
        pathComponents.map { "\($0.utf8.count):\($0)" }.joined(separator: "/")
    }

    public var displayPath: String {
        pathComponents.joined(separator: ".")
    }

    public var leafKey: String {
        pathComponents.last ?? ""
    }

    public var namespacePrefix: String? {
        guard pathComponents.count > 1 else { return nil }
        return pathComponents.dropLast().joined(separator: ".") + "."
    }

    public var isEmptyValue: Bool {
        switch value {
        case .null, .emptyObject: return true
        case .string(let s): return s.isEmpty
        case .stringArray(let a): return a.isEmpty
        case .structuredArray(let s): return s.isEmpty
        case .int, .double, .bool: return false
        }
    }

    public var numberString: String? {
        switch value {
        case .int(let i): return String(i)
        case .double(let d): return String(d)
        default: return nil
        }
    }

    public var copyText: String {
        switch value {
        case .string(let s): return s
        case .int(let i): return String(i)
        case .double(let d): return String(d)
        case .bool(let b): return b ? "true" : "false"
        case .null: return "null"
        case .emptyObject: return "{}"
        case .stringArray(let a): return a.joined(separator: ", ")
        case .structuredArray(let s): return s
        }
    }
}

/// Pure wire-payload builder, collision-safe flattener, and per-tool primary-field curation
/// for the native Agent Detail inspector.
public enum TraceWireProperties {
    private static let boilerplatePaths: Set<[String]> = [
        ["type"], ["status"], ["name"], ["role"],
        ["arguments", "toolSummary"], ["arguments", "WaitMsBeforeAsync"],
        ["arguments", "ServerName"], ["arguments", "ToolName"],
        ["response", "duration_ms"], ["response", "result", "duration_seconds"],
        ["response", "result", "stdout_truncated"], ["response", "result", "stderr_truncated"],
    ]

    /// Tools whose `output` is literal text (file contents, grep results, patches) rather than
    /// a structured JSON envelope to unpack.
    private static let literalOutputTools: Set<String> = [
        "read_file", "read", "view_file",
        "write_file", "write",
        "edit_file", "edit", "apply_patch",
        "grep", "grep_search", "glob", "find_by_name",
    ]

    public static func displayName(for item: Item) -> String {
        switch item.kind {
        case "user": return "User"
        case "inbox":
            if !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
                return "User"
            }
            return item.sender.map { "@\($0)" } ?? "Board Post"
        case "wake":
            return item.source == "timer" ? "Scheduled" : "Wake"
        case "agent", "commentary": return "Reply"
        case "thought": return "Thought"
        case "error": return "Error"
        case "tool":
            return stripMcpPrefix(rawToolName(for: item))
        default:
            return item.kind.capitalized
        }
    }

    public static func rawToolName(for item: Item) -> String {
        guard let t = item.tool else { return item.kind }
        if t.name == "call_mcp_tool",
           let args = decodeJSONObject(t.args),
           case .string(let tn)? = args["ToolName"],
           !tn.isEmpty {
            return tn
        }
        return t.name ?? "tool"
    }

    public static func stripMcpPrefix(_ raw: String) -> String {
        guard raw.hasPrefix("mcp_") else { return raw }
        if let range = raw.range(of: #"^mcp__.+?__"#, options: .regularExpression) {
            let trimmed = String(raw[range.upperBound...])
            if !trimmed.isEmpty { return trimmed }
        }
        if let range = raw.range(of: #"^mcp_[^_]+_[^_]+_"#, options: .regularExpression) {
            let trimmed = String(raw[range.upperBound...])
            if !trimmed.isEmpty { return trimmed }
        }
        return raw
    }

    /// Slim previews have a tool name but may not have arguments yet.
    static func isRemoteExecution(_ key: String) -> Bool {
        key == "run_remote" || (key.hasSuffix("_exec") && key != "container_exec")
    }

    /// A local command printing JSON with these keys is literal combined output.
    struct RemoteOutput: Decodable {
        let stdout: String?
        let stderr: String?
        let exit: Int?
        enum CodingKeys: String, CodingKey { case stdout, stderr, exit = "exit_code" }
    }

    static func remoteOutput(for item: Item) -> RemoteOutput? {
        guard let tool = item.tool, let name = tool.name, let output = tool.output, !output.isEmpty,
              isRemoteExecution(displayName(for: item).lowercased()) else { return nil }
        // MCP servers can reuse the same tool name for unrelated operations. Require
        // the command request as well. Older direct results can omit the input.
        let args = unwrappedArguments(decodeJSONObject(tool.args) ?? [:], for: tool)
        let directResult = !name.hasPrefix("mcp_") && name != "call_mcp_tool" && args.isEmpty
        if !directResult && tool.command?.isEmpty != false {
            guard case .string(let command)? = args["command"], !command.isEmpty else { return nil }
        }
        guard let result = try? JSONDecoder().decode(RemoteOutput.self, from: Data(output.utf8)),
              result.stdout != nil || result.stderr != nil else { return nil }
        return result
    }

    /// Prefer a diagnostic over progress output in the one-line error row.
    /// The reader still has the unmodified output.
    public static func failureDetail(for item: Item) -> (message: String, exit: Int?) {
        let tool = item.tool
        let remote = remoteOutput(for: item)
        let exit = remote?.exit ?? tool?.exit
        let sources = [item.body, remote?.stderr, remote == nil ? tool?.output : remote?.stdout, tool?.summary, tool?.command]
        for case let message? in sources where message.contains(where: { !$0.isWhitespace }) {
            return (message, exit)
        }
        return ("Run failed", exit)
    }

    public static func wireObject(
        for item: Item,
        stripInbox: (String) -> String = { $0 }
    ) -> [String: JSONValue] {
        switch item.kind {
        case "user":
            var obj: [String: JSONValue] = ["role": .string("user"), "content": .string(item.body)]
            if let s = item.sender, !s.isEmpty { obj["sender"] = .string(s) }
            return obj
        case "inbox", "wake":
            var obj: [String: JSONValue] = ["role": .string("user")]
            if let s = item.sender, !s.isEmpty { obj["sender"] = .string(s) }
            if let src = item.source, !src.isEmpty { obj["source"] = .string(src) }
            if let ch = item.channel, !ch.isEmpty { obj["channel"] = .string(ch) }
            if let ttl = item.title, !ttl.isEmpty { obj["title"] = .string(ttl) }
            if let cite = item.cite?.trimmingCharacters(in: .whitespacesAndNewlines), !cite.isEmpty {
                obj["cited_from_user"] = .string(cite)
            }
            let body = stripInbox(item.body).trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty { obj["content"] = .string(body) }
            return obj
        case "thought":
            return ["role": .string("assistant"), "type": .string("thinking"), "thinking": .string(item.body)]
        case "agent", "commentary":
            return ["role": .string("assistant"), "type": .string("text"), "content": .string(item.body)]
        case "error":
            return ["type": .string("error"), "message": .string(item.body)]
        case "tool":
            return toolWireObject(for: item)
        default:
            return ["type": .string(item.kind), "content": .string(item.body)]
        }
    }

    /// The overview only needs arguments. Do not parse an unrelated, potentially large
    /// response until the user opens Fields or Raw.
    static func toolArguments(for item: Item) -> [String: JSONValue] {
        guard let t = item.tool else { return [:] }
        if let parsedArgs = decodeJSONObject(t.args), !parsedArgs.isEmpty {
            return parsedArgs
        } else if case .object(let msgObj)? = t.msg, !msgObj.isEmpty {
            return msgObj
        } else {
            var fallbackArgs: [String: JSONValue] = [:]
            if let cmd = t.command, !cmd.isEmpty { fallbackArgs["command"] = .string(cmd) }
            if let cwd = t.cwd, !cwd.isEmpty { fallbackArgs["cwd"] = .string(cwd) }
            if let post = t.post, !post.isEmpty { fallbackArgs["text"] = .string(post) }
            if let ch = item.channel, !ch.isEmpty { fallbackArgs["channel"] = .string(ch) }
            if let ttl = item.title, !ttl.isEmpty { fallbackArgs["title"] = .string(ttl) }
            if let mem = t.member, !mem.isEmpty { fallbackArgs["id"] = .string(mem) }
            if let rawArgs = t.args, !rawArgs.isEmpty { fallbackArgs["raw"] = .string(rawArgs) }
            return fallbackArgs
        }
    }

    static func unwrappedArguments(_ args: [String: JSONValue], for tool: ToolInfo) -> [String: JSONValue] {
        if tool.name == "call_mcp_tool", case .object(let nested)? = args["Arguments"] { return nested }
        return args
    }

    private static func toolWireObject(for item: Item) -> [String: JSONValue] {
        guard let t = item.tool else { return ["type": .string("tool_call")] }
        var obj: [String: JSONValue] = [
            "type": .string("tool_call"),
            "name": .string(t.name ?? "tool"),
            "status": .string(t.status ?? "done"),
        ]

        let args = toolArguments(for: item)
        if !args.isEmpty { obj["arguments"] = .object(args) }

        // Response payload: keep command/file/error text literal; parse structured tool JSON once.
        let toolKey = stripMcpPrefix(rawToolName(for: item)).lowercased()
        var res: [String: JSONValue] = [:]
        if t.running {
            res["status"] = .string("running")
            if let out = t.output, !out.isEmpty { res["output_so_far"] = .string(out) }
        } else {
            if let code = t.exit { res["exit_code"] = .int(Int64(code)) }
            if let cwd = t.cwd, !cwd.isEmpty { res["cwd"] = .string(cwd) }
            if let secs = t.secs { res["duration_ms"] = .int(Int64((secs * 1000).rounded())) }
            if let out = t.output, !out.isEmpty {
                if t.status == "failed" {
                    res["error"] = .string(out)
                } else if t.command != nil {
                    res["output"] = .string(out)
                } else if literalOutputTools.contains(toolKey) {
                    res["result"] = .string(out)
                } else if let parsedOut = decodeJSONValue(out) {
                    res["result"] = parsedOut
                } else {
                    res["result"] = .string(out)
                }
            }
        }
        if t.output?.isEmpty != false, let posts = t.posts, !posts.isEmpty {
            res["result"] = .array(posts.map { post in
                var fields: [String: JSONValue] = [:]
                if let seq = post.seq { fields["seq"] = .int(Int64(seq)) }
                if let agent = post.agent { fields["agent"] = .string(agent) }
                if let title = post.title { fields["title"] = .string(title) }
                if let text = post.text { fields["text"] = .string(text) }
                if let done = post.done { fields["done"] = .bool(done) }
                return .object(fields)
            })
        }
        if !res.isEmpty { obj["response"] = .object(res) }
        return obj
    }

    /// The field projection can unpack JSON, strip a message prefix and omit metadata.
    /// Raw must preserve every value in the loaded item, including literal argument strings.
    public static func itemJSON(for item: Item) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(item) else { return rawJSONString(for: item) }
        return String(decoding: data, as: UTF8.self)
    }

    /// The normalized request and response used by the Fields view.
    public static func rawJSONString(
        for item: Item,
        stripInbox: (String) -> String = { $0 }
    ) -> String {
        let anyObj = JSONValue.object(wireObject(for: item, stripInbox: stripInbox)).anyObject
        guard JSONSerialization.isValidJSONObject(anyObj),
              let data = try? JSONSerialization.data(withJSONObject: anyObj, options: [.prettyPrinted, .sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return item.body
        }
        return str
    }

    private static let maxFlattenDepth = 8
    private static let maxFlatProperties = 200
    private static let maxStructuredArrayItems = 50
    private static let maxArrayElementChars = 1200
    private static let maxStructuredArrayChars = 12_000

    /// Flattens a `JSONValue` dictionary into independent-component properties.
    /// String values are NEVER parsed as JSON here, so user messages and literal payloads stay intact.
    public static func flatten(_ obj: [String: JSONValue]) -> [TraceFlatProperty] {
        var out: [TraceFlatProperty] = []
        let topOrder = [
            "role", "type", "name", "status", "sender", "source",
            "channel", "title", "cited_from_user", "thinking",
            "content", "message", "arguments", "response",
        ]
        let sortedKeys = obj.keys.sorted { a, b in
            let ia = topOrder.firstIndex(of: a) ?? Int.max
            let ib = topOrder.firstIndex(of: b) ?? Int.max
            if ia != ib { return ia < ib }
            return a < b
        }
        for key in sortedKeys {
            if out.count >= maxFlatProperties { break }
            if let val = obj[key] {
                flattenValue(val, path: [key], depth: 0, out: &out)
            }
        }
        return out
    }

    private static func flattenValue(
        _ value: JSONValue,
        path: [String],
        depth: Int,
        out: inout [TraceFlatProperty]
    ) {
        guard out.count < maxFlatProperties else { return }
        switch value {
        case .null:
            out.append(TraceFlatProperty(pathComponents: path, value: .null))
        case .bool(let b):
            out.append(TraceFlatProperty(pathComponents: path, value: .bool(b)))
        case .int(let i):
            out.append(TraceFlatProperty(pathComponents: path, value: .int(i)))
        case .double(let d):
            out.append(TraceFlatProperty(pathComponents: path, value: .double(d)))
        case .string(let s):
            out.append(TraceFlatProperty(pathComponents: path, value: .string(s)))
        case .object(let dict):
            if dict.isEmpty {
                out.append(TraceFlatProperty(pathComponents: path, value: .emptyObject))
            } else if depth >= maxFlattenDepth {
                let preview = compactJSONSnippet(.object(dict), maxChars: 600)
                out.append(TraceFlatProperty(pathComponents: path, value: .string(preview)))
            } else {
                for key in dict.keys.sorted() {
                    if out.count >= maxFlatProperties { break }
                    if let child = dict[key] {
                        flattenValue(child, path: path + [key], depth: depth + 1, out: &out)
                    }
                }
            }
        case .array(let arr):
            if arr.allSatisfy({ elem in
                switch elem {
                case .string, .int, .double: return true
                default: return false
                }
            }) {
                let preserveFullElements = path.first == "arguments" && path.last?.lowercased() == "bubbles"
                var strings: [String] = []
                var totalChars = 0
                var omitted = 0
                for (index, elem) in arr.enumerated() {
                    if index >= maxStructuredArrayItems {
                        omitted = arr.count - index
                        break
                    }
                    let raw: String
                    switch elem {
                    case .string(let s): raw = s
                    case .int(let i): raw = String(i)
                    case .double(let d): raw = String(d)
                    default: raw = ""
                    }
                    if preserveFullElements {
                        strings.append(raw)
                        continue
                    }
                    let clipped = raw.count > maxArrayElementChars
                        ? String(raw.prefix(maxArrayElementChars)) + "…"
                        : raw
                    let addedCost = clipped.count + (strings.isEmpty ? 0 : 2)
                    let suffixReserve = (index + 1 < arr.count) ? 24 : 0
                    if !strings.isEmpty && totalChars + addedCost + suffixReserve > maxStructuredArrayChars {
                        omitted = arr.count - index
                        break
                    }
                    strings.append(clipped)
                    totalChars += addedCost
                }
                if omitted > 0 {
                    strings.append("… +\(omitted) more")
                }
                out.append(TraceFlatProperty(pathComponents: path, value: .stringArray(strings)))
            } else {
                out.append(TraceFlatProperty(pathComponents: path, value: .structuredArray(formatStructuredArray(arr))))
            }
        }
    }

    public static func partition(
        item: Item,
        stripInbox: (String) -> String = { $0 }
    ) -> (primary: [TraceFlatProperty], rest: [TraceFlatProperty]) {
        let wire = wireObject(for: item, stripInbox: stripInbox)
        let all = flatten(wire)
        let byPath = Dictionary(all.map { ($0.pathComponents, $0) }, uniquingKeysWith: { first, _ in first })
        var primary: [TraceFlatProperty] = []
        var used: Set<[String]> = []

        if let curated = curatedKeys(for: item) {
            for key in curated {
                if primary.count >= 5 { break }
                guard let prop = byPath[key], !prop.isEmptyValue else { continue }
                primary.append(prop)
                used.insert(key)
            }
        } else {
            var argCount = 0
            var resCount = 0
            for prop in all {
                if boilerplatePaths.contains(prop.pathComponents) || prop.isEmptyValue { continue }
                let head = prop.pathComponents.first
                if head == "arguments" && argCount < 3 {
                    primary.append(prop); used.insert(prop.pathComponents); argCount += 1
                } else if head == "response" && resCount < 2 {
                    primary.append(prop); used.insert(prop.pathComponents); resCount += 1
                } else if head != "arguments" && head != "response" && primary.count < 5 {
                    primary.append(prop); used.insert(prop.pathComponents)
                }
            }
        }

        if primary.isEmpty {
            for prop in all.prefix(5) {
                primary.append(prop)
                used.insert(prop.pathComponents)
            }
        }
        let rest = all.filter { !used.contains($0.pathComponents) }
        return (primary, rest)
    }

    private static func curatedKeys(for item: Item) -> [[String]]? {
        switch item.kind {
        case "user", "inbox", "wake":
            return [["sender"], ["channel"], ["title"], ["cited_from_user"], ["content"]]
        case "thought":
            return [["thinking"]]
        case "agent", "commentary":
            return [["content"]]
        case "error":
            return [["message"]]
        case "tool":
            let tool = stripMcpPrefix(rawToolName(for: item)).lowercased()
            switch tool {
            case "run_command", "bash", "exec", "exec_command", "shell_command", "shell", "container_exec":
                return [
                    ["arguments", "CommandLine"], ["arguments", "command"], ["arguments", "cmd"],
                    ["arguments", "input"], ["arguments", "code"], ["arguments", "script"],
                    ["response", "exit_code"], ["response", "output"],
                    ["response", "output_so_far"], ["response", "error"],
                ]
            case "read_file", "read":
                return [
                    ["arguments", "Path"], ["arguments", "file_path"],
                    ["arguments", "StartLine"], ["arguments", "EndLine"],
                    ["response", "result"], ["response", "output"], ["response", "error"],
                ]
            case "edit_file", "edit", "apply_patch":
                return [
                    ["arguments", "Path"], ["arguments", "file_path"],
                    ["arguments", "Target"], ["arguments", "Replacement"],
                    ["arguments", "Edits"], ["arguments", "old_string"], ["arguments", "new_string"],
                    ["response", "result"], ["response", "error"],
                ]
            case "write_file", "write":
                return [
                    ["arguments", "Path"], ["arguments", "file_path"],
                    ["arguments", "Content"], ["arguments", "content"],
                    ["response", "result"], ["response", "error"],
                ]
            case "search_web", "websearch", "grep_search", "grep", "glob", "find_by_name":
                return [
                    ["arguments", "query"], ["arguments", "pattern"], ["arguments", "path"],
                    ["response", "result"], ["response", "output"],
                ]
            case "post", "post_message":
                return [
                    ["arguments", "channel"], ["arguments", "to"], ["arguments", "at"],
                    ["arguments", "title"], ["arguments", "text"],
                ]
            case "send_message", "user_message", "update_message":
                return [
                    ["arguments", "text"], ["arguments", "bubbles"],
                    ["arguments", "Recipient"], ["arguments", "Message"],
                    ["arguments", "last_message"], ["arguments", "referenced_agent_ids"],
                    ["arguments", "attached_outputs"],
                ]
            case "no_reply_needed":
                return [["arguments", "reason"], ["arguments", "note"]]
            case "read_board":
                return [
                    ["arguments", "channel"], ["arguments", "seqs"],
                    ["arguments", "since"], ["response", "result"],
                ]
            case "spawn", "swarm":
                return [
                    ["arguments", "Arguments", "id"], ["arguments", "Arguments", "channel"],
                    ["arguments", "Arguments", "repo"], ["arguments", "Arguments", "brief_title"],
                    ["arguments", "Arguments", "brief"],
                    ["arguments", "id"], ["arguments", "channel"], ["arguments", "brief"],
                ]
            case "subscribe":
                return [
                    ["arguments", "Arguments", "channel"], ["arguments", "Arguments", "from"],
                    ["arguments", "channel"], ["arguments", "from"], ["response", "result"],
                ]
            case "update_steps", "todowrite", "update_plan":
                return [["arguments", "steps"], ["arguments", "todos"], ["response", "result"]]
            case "manage_task", "invoke_subagent", "agent":
                return [
                    ["arguments", "Action"], ["arguments", "TaskId"],
                    ["arguments", "Role"], ["arguments", "TypeName"],
                    ["arguments", "Prompt"], ["response", "result"],
                ]
            default:
                return nil
            }
        default:
            return nil
        }
    }

    private static func formatStructuredArray(_ items: [JSONValue]) -> String {
        var pieces: [String] = []
        var totalChars = 0
        var omitted = 0

        for (index, elem) in items.enumerated() {
            if index >= maxStructuredArrayItems {
                omitted = items.count - index
                break
            }
            let rendered: String
            if case .object(let dict) = elem,
               case .string(let title)? = dict["title"],
               case .string(let status)? = dict["status"] {
                let mark = status == "done" ? "✓" : (status == "in_progress" ? "▸" : "○")
                let clippedTitle = title.count > maxArrayElementChars
                    ? String(title.prefix(maxArrayElementChars)) + "…"
                    : title
                rendered = "\(mark) \(clippedTitle)"
            } else {
                rendered = compactJSONSnippet(elem, maxChars: maxArrayElementChars)
            }
            let addedCost = rendered.count + (pieces.isEmpty ? 0 : 1)
            let suffixReserve = (index + 1 < items.count) ? 28 : 0
            if !pieces.isEmpty && totalChars + addedCost + suffixReserve > maxStructuredArrayChars {
                omitted = items.count - index
                break
            }
            pieces.append(rendered)
            totalChars += addedCost
        }
        if omitted > 0 {
            pieces.append("… +\(omitted) more items")
        }
        return pieces.joined(separator: "\n")
    }

    private static func compactJSONSnippet(_ value: JSONValue, maxChars: Int) -> String {
        let anyObj = value.anyObject
        let raw: String
        if JSONSerialization.isValidJSONObject(anyObj),
           let data = try? JSONSerialization.data(withJSONObject: anyObj, options: [.prettyPrinted, .sortedKeys]),
           let str = String(data: data, encoding: .utf8) {
            raw = str
        } else if case .string(let s) = value {
            raw = s
        } else {
            raw = "\(anyObj)"
        }
        if raw.count <= maxChars { return raw }
        return String(raw.prefix(maxChars)) + "\n…"
    }

    private static func decodeJSONObject(_ text: String?) -> [String: JSONValue]? {
        guard case .object(let obj)? = decodeJSONValue(text) else { return nil }
        return obj
    }

    private static func decodeJSONValue(_ text: String?) -> JSONValue? {
        guard let text else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (trimmed.hasPrefix("{") && trimmed.hasSuffix("}")) || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")),
              let data = trimmed.data(using: .utf8) else {
            return nil
        }
        return try? JSONDecoder().decode(JSONValue.self, from: data)
    }
}
