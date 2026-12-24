import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Turn Model & Preview Helpers

enum TraceEntry: Identifiable {
    case event(Item)
    case turn(TraceTurn)

    var id: String {
        switch self {
        case .event(let it): return "ev-\(it.id)"
        case .turn(let t): return "turn-\(t.id)"
        }
    }
}

struct TraceTurn: Identifiable {
    let id: String
    let number: Int
    let opener: Item?
    let steps: [Item]
    let allSteps: [Item]
    let startTs: Double?
    let endTs: Double?
    let isLatest: Bool
    let isRunning: Bool

    var isUserTriggered: Bool {
        guard let opener else { return false }
        return opener.kind == "user" || !(opener.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    var durationSeconds: Double? {
        guard let s = startTs, let e = endTs, e > s else { return nil }
        return e - s
    }
}

/// Bounded raw head before stripping inbox boilerplate so 50 KB seeds never run prefix regexes
/// across the whole body just to render a `.lineLimit(1)` row.
func boundedInboxPreview(_ body: String, maxChars: Int = 240) -> String {
    let rawHead: String
    if let cut = body.index(body.startIndex, offsetBy: max(1024, maxChars * 4), limitedBy: body.endIndex) {
        rawHead = String(body[..<cut])
    } else {
        rawHead = body
    }
    return plainPreview(StepText.inbox(rawHead), maxChars: maxChars)
}

// MARK: - Flat Dotted Wire Property Model & Per-Tool Key Curation

private struct FlatProp: Identifiable {
    enum Value {
        case string(String)
        case number(NSNumber)
        case bool(Bool)
        case null
        case stringArray([String])
        case structuredArray([Any])
        case emptyObject
    }

    let path: String
    let value: Value

    var id: String { path }

    var leafKey: String {
        path.split(separator: ".").last.map(String.init) ?? path
    }

    var namespacePrefix: String? {
        guard let dot = path.lastIndex(of: ".") else { return nil }
        return String(path[...dot])
    }

    var isEmptyValue: Bool {
        switch value {
        case .null, .emptyObject: return true
        case .string(let s): return s.isEmpty
        case .stringArray(let a): return a.isEmpty
        case .structuredArray(let a): return a.isEmpty
        case .number, .bool: return false
        }
    }

    var copyText: String {
        switch value {
        case .string(let s): return s
        case .number(let n): return n.stringValue
        case .bool(let b): return b ? "true" : "false"
        case .null: return "null"
        case .emptyObject: return "{}"
        case .stringArray(let a): return a.joined(separator: ", ")
        case .structuredArray(let a):
            if let data = try? JSONSerialization.data(withJSONObject: a, options: [.prettyPrinted, .sortedKeys]),
               let str = String(data: data, encoding: .utf8) {
                return str
            }
            return "\(a)"
        }
    }
}

private enum WirePropertyBuilder {
    private static let boilerplatePaths: Set<String> = [
        "type", "status", "name", "role",
        "arguments.toolSummary", "arguments.WaitMsBeforeAsync",
        "arguments.ServerName", "arguments.ToolName",
        "response.duration_ms", "response.result.duration_seconds",
        "response.result.stdout_truncated", "response.result.stderr_truncated",
    ]

    static func displayName(for item: Item) -> String {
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
            let raw = rawToolName(for: item)
            return stripMcpPrefix(raw)
        default:
            return item.kind.capitalized
        }
    }

    static func rawToolName(for item: Item) -> String {
        guard let t = item.tool else { return item.kind }
        if t.name == "call_mcp_tool",
           let args = parseJSONObject(t.args),
           let tn = args["ToolName"] as? String, !tn.isEmpty {
            return tn
        }
        return t.name ?? "tool"
    }

    private static func stripMcpPrefix(_ raw: String) -> String {
        if let range = raw.range(of: #"^mcp_[^_]+_[^_]+_"#, options: .regularExpression) {
            let trimmed = String(raw[range.upperBound...])
            if !trimmed.isEmpty { return trimmed }
        }
        if let range = raw.range(of: #"^mcp__[^_]+__"#, options: .regularExpression) {
            let trimmed = String(raw[range.upperBound...])
            if !trimmed.isEmpty { return trimmed }
        }
        return raw
    }

    static func wireObject(for item: Item) -> [String: Any] {
        switch item.kind {
        case "user":
            var obj: [String: Any] = ["role": "user", "content": item.body]
            if let s = item.sender, !s.isEmpty { obj["sender"] = s }
            return obj
        case "inbox", "wake":
            var obj: [String: Any] = ["role": "user"]
            if let s = item.sender, !s.isEmpty { obj["sender"] = s }
            if let src = item.source, !src.isEmpty { obj["source"] = src }
            if let ch = item.channel, !ch.isEmpty { obj["channel"] = ch }
            if let ttl = item.title, !ttl.isEmpty { obj["title"] = ttl }
            if let cite = item.cite?.trimmingCharacters(in: .whitespacesAndNewlines), !cite.isEmpty {
                obj["cited_from_user"] = cite
            }
            let body = StepText.inbox(item.body).trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty { obj["content"] = body }
            return obj
        case "thought":
            return ["role": "assistant", "type": "thinking", "thinking": item.body]
        case "agent", "commentary":
            return ["role": "assistant", "type": "text", "content": item.body]
        case "error":
            return ["type": "error", "message": item.body]
        case "tool":
            return toolWireObject(for: item)
        default:
            return ["type": item.kind, "content": item.body]
        }
    }

    private static func toolWireObject(for item: Item) -> [String: Any] {
        guard let t = item.tool else { return ["type": "tool_call"] }
        var obj: [String: Any] = [
            "type": "tool_call",
            "name": t.name ?? "tool",
            "status": t.status ?? "done",
        ]

        // Request arguments
        if let parsedArgs = parseJSONObject(t.args), !parsedArgs.isEmpty {
            obj["arguments"] = parsedArgs
        } else if let msgObj = t.msg?.anyObject as? [String: Any], !msgObj.isEmpty {
            obj["arguments"] = msgObj
        } else {
            var fallbackArgs: [String: Any] = [:]
            if let cmd = t.command, !cmd.isEmpty { fallbackArgs["command"] = cmd }
            if let cwd = t.cwd, !cwd.isEmpty { fallbackArgs["cwd"] = cwd }
            if let post = t.post, !post.isEmpty { fallbackArgs["text"] = post }
            if let ch = item.channel, !ch.isEmpty { fallbackArgs["channel"] = ch }
            if let ttl = item.title, !ttl.isEmpty { fallbackArgs["title"] = ttl }
            if let mem = t.member, !mem.isEmpty { fallbackArgs["id"] = mem }
            if let rawArgs = t.args, !rawArgs.isEmpty { fallbackArgs["raw"] = rawArgs }
            if !fallbackArgs.isEmpty { obj["arguments"] = fallbackArgs }
        }

        // Response payload
        var res: [String: Any] = [:]
        if t.running {
            res["status"] = "running"
            if let out = t.output, !out.isEmpty { res["output_so_far"] = out }
        } else {
            if let code = t.exit { res["exit_code"] = code }
            if let cwd = t.cwd, !cwd.isEmpty { res["cwd"] = cwd }
            if let secs = t.secs { res["duration_ms"] = Int((secs * 1000).rounded()) }
            if let out = t.output, !out.isEmpty {
                if t.status == "failed" {
                    res["error"] = out
                } else if t.command != nil {
                    res["output"] = out
                } else if let parsedOut = parseJSONValue(out) {
                    res["result"] = parsedOut
                } else {
                    res["result"] = out
                }
            }
        }
        if !res.isEmpty { obj["response"] = res }
        return obj
    }

    static func rawJSONString(for item: Item) -> String {
        let obj = wireObject(for: item)
        guard JSONSerialization.isValidJSONObject(obj),
              let data = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return item.body
        }
        return str
    }

    static func flatten(_ obj: [String: Any]) -> [FlatProp] {
        var out: [FlatProp] = []
        let topOrder = ["role", "type", "name", "status", "sender", "source", "channel", "title", "cited_from_user", "thinking", "content", "message", "arguments", "response"]
        let sortedKeys = obj.keys.sorted { a, b in
            let ia = topOrder.firstIndex(of: a) ?? Int.max
            let ib = topOrder.firstIndex(of: b) ?? Int.max
            if ia != ib { return ia < ib }
            return a < b
        }
        for key in sortedKeys {
            if let val = obj[key] {
                flattenValue(val, path: key, out: &out)
            }
        }
        return out
    }

    private static func flattenValue(_ raw: Any, path: String, out: inout [FlatProp]) {
        if raw is NSNull {
            out.append(FlatProp(path: path, value: .null))
            return
        }
        if let str = raw as? String {
            if let nested = parseJSONObject(str), !nested.isEmpty {
                for key in nested.keys.sorted() {
                    if let child = nested[key] {
                        flattenValue(child, path: "\(path).\(key)", out: &out)
                    }
                }
                return
            }
            out.append(FlatProp(path: path, value: .string(str)))
            return
        }
        if let dict = raw as? [String: Any] {
            if dict.isEmpty {
                out.append(FlatProp(path: path, value: .emptyObject))
                return
            }
            for key in dict.keys.sorted() {
                if let child = dict[key] {
                    flattenValue(child, path: "\(path).\(key)", out: &out)
                }
            }
            return
        }
        if let arr = raw as? [Any] {
            if arr.allSatisfy({ $0 is String || $0 is NSNumber }) {
                let strings = arr.map { elem -> String in
                    if let s = elem as? String { return s }
                    if let n = elem as? NSNumber { return n.stringValue }
                    return "\(elem)"
                }
                out.append(FlatProp(path: path, value: .stringArray(strings)))
            } else {
                out.append(FlatProp(path: path, value: .structuredArray(arr)))
            }
            return
        }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                out.append(FlatProp(path: path, value: .bool(num.boolValue)))
            } else {
                out.append(FlatProp(path: path, value: .number(num)))
            }
            return
        }
        out.append(FlatProp(path: path, value: .string("\(raw)")))
    }

    static func partition(item: Item) -> (primary: [FlatProp], rest: [FlatProp]) {
        let wire = wireObject(for: item)
        let all = flatten(wire)
        let byPath = Dictionary(uniqueKeysWithValues: all.map { ($0.path, $0) })
        var primary: [FlatProp] = []
        var used: Set<String> = []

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
                if boilerplatePaths.contains(prop.path) || prop.isEmptyValue { continue }
                if prop.path.hasPrefix("arguments.") && argCount < 3 {
                    primary.append(prop); used.insert(prop.path); argCount += 1
                } else if prop.path.hasPrefix("response.") && resCount < 2 {
                    primary.append(prop); used.insert(prop.path); resCount += 1
                } else if !prop.path.hasPrefix("arguments.") && !prop.path.hasPrefix("response.") && primary.count < 5 {
                    primary.append(prop); used.insert(prop.path)
                }
            }
        }

        if primary.isEmpty {
            for prop in all.prefix(5) {
                primary.append(prop)
                used.insert(prop.path)
            }
        }
        let rest = all.filter { !used.contains($0.path) }
        return (primary, rest)
    }

    private static func curatedKeys(for item: Item) -> [String]? {
        switch item.kind {
        case "user", "inbox", "wake":
            return ["sender", "channel", "title", "cited_from_user", "content"]
        case "thought":
            return ["thinking"]
        case "agent", "commentary":
            return ["content"]
        case "error":
            return ["message"]
        case "tool":
            let tool = stripMcpPrefix(rawToolName(for: item)).lowercased()
            switch tool {
            case "run_command", "bash", "exec", "exec_command", "shell_command", "shell", "container_exec":
                return ["arguments.CommandLine", "arguments.command", "response.exit_code", "response.output", "response.output_so_far", "response.error"]
            case "read_file", "read":
                return ["arguments.Path", "arguments.file_path", "arguments.StartLine", "arguments.EndLine", "response.result", "response.output", "response.error"]
            case "edit_file", "edit", "apply_patch":
                return ["arguments.Path", "arguments.file_path", "arguments.Target", "arguments.Replacement", "arguments.Edits", "arguments.old_string", "arguments.new_string", "response.result", "response.error"]
            case "write_file", "write":
                return ["arguments.Path", "arguments.file_path", "arguments.Content", "arguments.content", "response.result", "response.error"]
            case "search_web", "websearch", "grep_search", "grep", "glob", "find_by_name":
                return ["arguments.query", "arguments.pattern", "arguments.path", "response.result", "response.output"]
            case "post", "post_message":
                return ["arguments.channel", "arguments.to", "arguments.at", "arguments.title", "arguments.text"]
            case "send_message", "user_message":
                return ["arguments.text", "arguments.bubbles", "arguments.last_message", "arguments.referenced_agent_ids", "arguments.attached_outputs"]
            case "no_reply_needed":
                return ["arguments.reason", "arguments.note"]
            case "read_board":
                return ["arguments.channel", "arguments.seqs", "arguments.since", "response.result"]
            case "node_exec":
                return ["arguments.Arguments.node_id", "arguments.Arguments.command", "arguments.node_id", "arguments.command", "response.result.exit_code", "response.result.stdout", "response.result.stderr", "response.result.log", "response.result", "response.error"]
            case "spawn", "swarm":
                return ["arguments.Arguments.id", "arguments.Arguments.channel", "arguments.Arguments.repo", "arguments.Arguments.brief_title", "arguments.Arguments.brief", "arguments.id", "arguments.channel", "arguments.brief"]
            case "subscribe":
                return ["arguments.Arguments.channel", "arguments.Arguments.from", "arguments.channel", "arguments.from", "response.result"]
            case "update_steps", "todowrite", "update_plan":
                return ["arguments.steps", "arguments.todos", "response.result"]
            case "manage_task", "invoke_subagent", "agent":
                return ["arguments.Action", "arguments.TaskId", "arguments.Role", "arguments.TypeName", "arguments.Prompt", "response.result"]
            default:
                return nil
            }
        default:
            return nil
        }
    }

    private static func parseJSONObject(_ text: String?) -> [String: Any]? {
        guard let text else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("{"), trimmed.hasSuffix("}"),
              let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return obj
    }

    private static func parseJSONValue(_ text: String?) -> Any? {
        guard let text else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (trimmed.hasPrefix("{") && trimmed.hasSuffix("}")) || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")),
              let data = trimmed.data(using: .utf8) else {
            return nil
        }
        return try? JSONSerialization.jsonObject(with: data)
    }
}

// MARK: - Quiet Native Flat Property Inspector (Mac / iPad / iPhone)

struct TraceItemReader: View {
    @Environment(AppModel.self) private var model

    let item: Item
    let turn: TraceTurn?
    let sessionID: String
    let embedded: Bool

    private enum ViewMode: String, CaseIterable, Identifiable {
        case fields = "Fields"
        case raw = "Raw"
        var id: String { rawValue }
    }

    @State private var fullItem: Item?
    @State private var mode: ViewMode = .fields
    @State private var showMoreFields = false
    @State private var expandedPaths: Set<String> = []
    @State private var copied = false

    private var activeItem: Item { fullItem ?? item }
    private var displayTitle: String { WirePropertyBuilder.displayName(for: activeItem) }
    private var isLive: Bool { activeItem.kind == "tool" && activeItem.tool?.running == true && !StepText.waits(activeItem) }
    private var isError: Bool { activeItem.kind == "error" || activeItem.tool?.status == "failed" }

    var body: some View {
        let current = activeItem
        let rawJSON = WirePropertyBuilder.rawJSONString(for: current)
        let partitioned = WirePropertyBuilder.partition(item: current)

        VStack(spacing: 0) {
            if embedded {
                desktopHeader(current: current, rawJSON: rawJSON)
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
            } else {
                phoneMetaSubbar(current: current)
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
            }

            ScrollView {
                if mode == .raw {
                    Text(rawJSON)
                        .font(.system(size: 11.7, design: .monospaced))
                        .foregroundStyle(Color.primary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .background(Color.bubble.opacity(0.65), in: .rect(cornerRadius: Corner.row))
                        .padding(.horizontal, embedded ? 18 : 16)
                        .padding(.vertical, 12)
                } else {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(partitioned.primary.enumerated()), id: \.element.id) { idx, prop in
                            propertyRow(prop, mutedKey: false)
                            if idx < partitioned.primary.count - 1 {
                                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                            }
                        }

                        if !partitioned.rest.isEmpty {
                            Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                                .padding(.top, 2)
                            Button {
                                withAnimation(Motion.quick) { showMoreFields.toggle() }
                            } label: {
                                HStack(spacing: 7) {
                                    Image(systemName: showMoreFields ? "chevron.down" : "chevron.right")
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                        .frame(width: 10)
                                    Text(showMoreFields
                                         ? "Hide extra fields"
                                         : "\(partitioned.rest.count) more \(partitioned.rest.count == 1 ? "field" : "fields")")
                                        .font(.ui(size: 11.5, weight: .medium))
                                        .foregroundStyle(Color.ink2)
                                    Spacer(minLength: 0)
                                }
                                .padding(.vertical, 10)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)

                            if showMoreFields {
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(Array(partitioned.rest.enumerated()), id: \.element.id) { idx, prop in
                                        propertyRow(prop, mutedKey: true)
                                        if idx < partitioned.rest.count - 1 {
                                            Rectangle().fill(Color.cardHairline.opacity(0.7)).frame(height: 0.5)
                                        }
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 4)
                                .background(Color.bubble.opacity(0.42), in: .rect(cornerRadius: Corner.row))
                                .padding(.bottom, 8)
                            }
                        }
                    }
                    .padding(.horizontal, embedded ? 18 : 16)
                    .padding(.vertical, 6)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.paper)
        .navigationTitle(embedded ? "" : displayTitle)
        .toolbar {
            if !embedded {
                ToolbarItemGroup(placement: .primaryAction) {
                    modeToggle
                    copyButton(rawJSON)
                }
            }
        }
        .task(id: item.id) {
            fullItem = nil
            showMoreFields = false
            expandedPaths.removeAll()
            if let loaded = try? await model.api.item(sessionID, item.id) {
                fullItem = loaded
            }
        }
    }

    private func desktopHeader(current: Item, rawJSON: String) -> some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                if isLive { NativeSpinner(size: 11) }
                Text(displayTitle)
                    .font(.ui(size: 13, weight: .semibold))
                    .foregroundStyle(isLive ? Color.green : (isError ? Color.red : Color.primary))
                    .lineLimit(1)
            }

            HStack(spacing: 7) {
                if let ts = current.ts, ts > 0 {
                    Text(clockHMS(ts))
                }
                if let secs = current.tool?.secs, secs >= 0 {
                    Text(StepText.duration(secs))
                }
            }
            .font(.ui(size: 11))
            .monospacedDigit()
            .foregroundStyle(Color(.tertiaryLabel))
            .lineLimit(1)

            Spacer(minLength: 8)

            modeToggle
            copyButton(rawJSON)
        }
        .padding(.horizontal, ui(18))
        .frame(height: ui(39))
        .background(Color.paper)
    }

    private func phoneMetaSubbar(current: Item) -> some View {
        let summary = StepText.line(current, running: isLive)
        return HStack(spacing: 8) {
            ToolIcon(name: StepText.icon(current), size: 16)
                .foregroundStyle(Color.ink2)
            Text(summary)
                .font(.ui(size: 11.5, weight: .medium))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
            Spacer(minLength: 6)
            if let secs = current.tool?.secs, secs >= 0 {
                Text(StepText.duration(secs))
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            } else if let ts = current.ts, ts > 0 {
                Text(clockHM(ts))
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color.bubble.opacity(0.55))
    }

    private var modeToggle: some View {
        HStack(spacing: 1) {
            ForEach(ViewMode.allCases) { opt in
                let active = mode == opt
                Button {
                    withAnimation(Motion.quick) { mode = opt }
                } label: {
                    Text(opt.rawValue)
                        .font(.ui(size: 10.5, weight: active ? .semibold : .medium))
                        .foregroundStyle(active ? Color.primary : Color.ink2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2.5)
                        .background(active ? Color.paper : Color.clear, in: .rect(cornerRadius: Corner.mark))
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
    }

    private func copyButton(_ rawJSON: String) -> some View {
        Button {
            Pasteboard.string = rawJSON
            withAnimation(Motion.quick) { copied = true }
            Task {
                try? await Task.sleep(for: .milliseconds(1200))
                await MainActor.run { withAnimation(Motion.quick) { copied = false } }
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(copied ? Color.green : Color.ink2)
                .frame(width: 26, height: 26)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Copy JSON")
    }

    @ViewBuilder
    private func propertyRow(_ prop: FlatProp, mutedKey: Bool) -> some View {
        switch prop.value {
        case .string(let text) where text.contains("\n") || text.count > 72:
            multilinePropertyRow(prop: prop, text: text, mutedKey: mutedKey)
        case .structuredArray(let items):
            let formatted = formatStructuredArray(items)
            multilinePropertyRow(prop: prop, text: formatted, mutedKey: mutedKey, forceMono: true)
        default:
            scalarPropertyRow(prop: prop, mutedKey: mutedKey)
        }
    }

    private func scalarPropertyRow(prop: FlatProp, mutedKey: Bool) -> some View {
        Group {
            if embedded {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    dottedKeyLabel(prop, muted: mutedKey)
                        .frame(minWidth: 180, maxWidth: 235, alignment: .leading)
                    scalarValueView(prop)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                VStack(alignment: .leading, spacing: 3) {
                    dottedKeyLabel(prop, muted: mutedKey)
                    scalarValueView(prop)
                }
            }
        }
        .padding(.vertical, 9)
        .contextMenu {
            Button("Copy Value") { Pasteboard.string = prop.copyText }
            Button("Copy Key & Value") { Pasteboard.string = "\(prop.path): \(prop.copyText)" }
        }
    }

    private func multilinePropertyRow(prop: FlatProp, text: String, mutedKey: Bool, forceMono: Bool = false) -> some View {
        let lines = text.components(separatedBy: "\n")
        let needsClamp = lines.count > 10 || text.count > 640
        let isExpanded = expandedPaths.contains(prop.path)
        let isProse = !forceMono && ["text", "thinking", "content", "cited_from_user", "brief", "title", "note"].contains(prop.leafKey)
        let shownText: String = {
            if !needsClamp || isExpanded { return text }
            let headLines = lines.prefix(10).joined(separator: "\n")
            if headLines.count > 640 {
                return String(headLines.prefix(640)) + "…"
            }
            return headLines + (lines.count > 10 ? "\n…" : "")
        }()

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                dottedKeyLabel(prop, muted: mutedKey)
                Spacer(minLength: 4)
                if needsClamp {
                    Text("\(lines.count) lines")
                        .font(.ui(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                    Button {
                        withAnimation(Motion.quick) {
                            if isExpanded { expandedPaths.remove(prop.path) }
                            else { expandedPaths.insert(prop.path) }
                        }
                    } label: {
                        Text(isExpanded ? "Less" : "Show all")
                            .font(.ui(size: 10.5, weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.pillFill, in: .rect(cornerRadius: Corner.mark))
                    }
                    .buttonStyle(.plain)
                }
            }

            Text(shownText)
                .font(isProse ? .ui(size: 12.8) : .system(size: 11.7, design: .monospaced))
                .foregroundStyle(Color.primary)
                .lineSpacing(isProse ? 2.5 : 2)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(Color.bubble.opacity(0.65), in: .rect(cornerRadius: Corner.row))
        }
        .padding(.vertical, 10)
        .contextMenu {
            Button("Copy Value") { Pasteboard.string = text }
        }
    }

    private func dottedKeyLabel(_ prop: FlatProp, muted: Bool) -> some View {
        Group {
            if let ns = prop.namespacePrefix {
                Text(ns).foregroundStyle(Color(.tertiaryLabel))
                    + Text(prop.leafKey).foregroundStyle(muted ? Color.ink2 : Color.primary).fontWeight(muted ? .regular : .medium)
            } else {
                Text(prop.leafKey)
                    .foregroundStyle(muted ? Color.ink2 : Color.primary)
                    .fontWeight(muted ? .regular : .medium)
            }
        }
        .font(.system(size: 11.5, design: .monospaced))
        .lineLimit(1)
        .truncationMode(.middle)
    }

    @ViewBuilder
    private func scalarValueView(_ prop: FlatProp) -> some View {
        switch prop.value {
        case .string(let s):
            Text(s)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(Color.primary)
                .textSelection(.enabled)
        case .number(let n):
            let isExit = prop.leafKey == "exit_code"
            Text(n.stringValue)
                .font(.system(size: 12, weight: isExit ? .semibold : .regular, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(isExit ? (n.intValue == 0 ? Color.green : Color.red) : Color.tokNumber)
                .textSelection(.enabled)
        case .bool(let b):
            Text(b ? "true" : "false")
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(Color.orange)
                .textSelection(.enabled)
        case .null:
            Text("null")
                .font(.system(size: 12, design: .monospaced))
                .italic()
                .foregroundStyle(Color(.tertiaryLabel))
        case .emptyObject:
            Text("{}")
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(Color(.tertiaryLabel))
        case .stringArray(let list):
            if list.isEmpty {
                Text("[]")
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(Color(.tertiaryLabel))
            } else {
                Text(list.joined(separator: ", "))
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(Color.primary)
                    .textSelection(.enabled)
            }
        case .structuredArray:
            EmptyView()
        }
    }

    private func formatStructuredArray(_ items: [Any]) -> String {
        items.map { elem -> String in
            if let dict = elem as? [String: Any],
               let title = dict["title"] as? String,
               let status = dict["status"] as? String {
                let mark = status == "done" ? "✓" : (status == "in_progress" ? "▸" : "○")
                return "\(mark) \(title)"
            }
            if JSONSerialization.isValidJSONObject(elem),
               let data = try? JSONSerialization.data(withJSONObject: elem, options: [.prettyPrinted, .sortedKeys]),
               let str = String(data: data, encoding: .utf8) {
                return str
            }
            return "\(elem)"
        }.joined(separator: "\n")
    }
}
