import AgentixCore
import SwiftUI

/// How a step reads in one line: a verb and what it acted on.
/// Shared by the WebView payload serializer, `StepDetail`, and `InfoView`.
enum StepText {
    /// The step as an English verb phrase: the runner writes it ("Reading app.js from line 120 to 180"
    /// while it runs, "Read app.js from line 120 to 180" once done); a thought reads as its first line.
    static func line(_ item: Item, running: Bool = false) -> String {
        if item.kind == "thought" { return summary(item) }
        guard let t = item.tool else { return "Tool" }
        if let s = running ? t.doing : t.done, !s.isEmpty { return s }
        let parts = [t.verb?.isEmpty == false ? t.verb : t.name, t.summary].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? "Tool" : parts.joined(separator: " ")
    }

    static func summary(_ item: Item) -> String {
        if item.kind == "thought" {
            let line = item.body.split(separator: "\n").first.map(String.init) ?? ""
            return line.replacingOccurrences(of: "**", with: "")
        }
        return item.tool?.summary ?? ""
    }

    /// A step that only waits (for the board, for a timer): the agent is idle meanwhile.
    static func waits(_ item: Item) -> Bool {
        guard let t = item.tool else { return false }
        return t.name == "swarm_wait" || ["Waiting", "Timed", "Scheduled"].contains(t.verb ?? "")
    }

    /// System notes arrive in English.
    static func note(_ text: String) -> String {
        if let r = text.range(of: " timer: Timer has expired") { return "Timer \"\(text[..<r.lowerBound])\" went off" }
        if text.hasSuffix(" finished") { return "Background task \"\(text.dropLast(9))\" finished" }
        return text
    }

    /// The assignment a new member receives, without the line agy puts in front of it.
    static func inbox(_ text: String) -> String {
        text.replacingOccurrences(of: #"^You have just started\. Your assignment \(recorded on the board as #\d+ for @[^)]*\):\s*"#,
                                  with: "", options: .regularExpression)
    }

    static func icon(_ item: Item) -> String {
        item.kind == "thought" ? "lightbulb" : (item.tool?.icon ?? "build")
    }

    static func span(_ seconds: Double) -> String {
        let s = Int(seconds.rounded())
        if s < 60 { return "\(s)s" }
        if s < 3600 { return s % 60 == 0 ? "\(s / 60)m" : "\(s / 60)m \(s % 60)s" }
        return (s % 3600) / 60 == 0 ? "\(s / 3600)h" : "\(s / 3600)h \((s % 3600) / 60)m"
    }

    /// "250 ms", "4.2s", then `span`.
    static func duration(_ secs: Double) -> String {
        if secs < 1 { return "\(max(1, Int((secs * 1000).rounded()))) ms" }
        if secs < 10 { return String(format: "%.1fs", secs) }
        return span(secs)
    }
}

struct StepRef: Identifiable, Equatable {
    var item: Item?
    var board: BoardMessage?
    /// The Reasoning sheet of the turn that starts at this item.
    var turnFrom: String?
    let sessionID: String
    var id: String { board?.id ?? item?.id ?? turnFrom.map { "turn-\($0)" } ?? "" }

    init(turnFrom: String, sessionID: String) { self.turnFrom = turnFrom; self.sessionID = sessionID }

    init(item: Item, sessionID: String) { self.item = item; self.sessionID = sessionID }
    init(board: BoardMessage, sessionID: String) { self.board = board; self.sessionID = sessionID }
}

/// One board message as the transcript showed it, opened in full from its row.
struct BoardMessage: Identifiable, Hashable, Sendable {
    /// "in", "out" or "spawn".
    var dir: String
    /// The sender of a received message; the recipients of a sent one ("All", "#channel", members).
    var who: [String]
    var seq: Int?
    var done: Bool
    var ts: Double?
    /// The post's one-line title, when it has one.
    var heading: String?
    var text: String
    var id: String { "board-\(dir)-\(seq ?? -1)-\(ts ?? 0)-\(text.hashValue)" }

    init?(_ body: [String: Any]) {
        guard let text = body["text"] as? String else { return nil }
        dir = body["dir"] as? String ?? "in"
        who = body["who"] as? [String] ?? []
        let s = (body["seq"] as? NSNumber)?.intValue ?? -1
        seq = s >= 0 ? s : nil
        done = body["done"] as? Bool ?? false
        let t = (body["ts"] as? NSNumber)?.doubleValue ?? 0
        ts = t > 0 ? t : nil
        heading = (body["title"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        self.text = text
    }
}

/// A board message in full: who it went to or came from, its number and time, then the Markdown.
struct BoardMessageDetail: View {
    @Environment(\.dismiss) private var dismiss
    let message: BoardMessage

    private var title: String {
        let names = message.who.map { $0 == "All" || $0.hasPrefix("#") ? $0 : "@\($0)" }
        switch message.dir {
        case "out": return names.isEmpty ? "To Board".localized : "To " + names.joined(separator: ", ")
        case "spawn": return names.isEmpty ? "New member".localized : "New member " + names.joined(separator: ", ")
        default: return names.isEmpty ? "From Board".localized : "From " + names.joined(separator: ", ")
        }
    }

    private var icon: String {
        switch message.dir {
        case "out": return "north_east"
        case "spawn": return "person_add"
        default: return "south_west"
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let heading = message.heading {
                    Text(heading)
                        .font(.ui(size: 17, weight: .semibold))
                        .textSelection(.enabled)
                }
                MarkdownText(text: message.text, size: 16)
                    .textSelection(.enabled)
            }
            .padding(.top, 12)
            .padding(.horizontal, 20)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Color.paper.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            ModalInspectorHeader {
                HStack(spacing: 10) {
                    Sym(icon, size: 18)
                        .foregroundStyle(message.dir == "out" ? Color.accentColor : Color.ink2)
                        .frame(width: 32, height: 32)
                        .background(Color.bubble, in: .rect(cornerRadius: Corner.row))
                    VStack(alignment: .leading, spacing: 1.5) {
                        Text(title)
                            .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                        HStack(spacing: 8) {
                            if let seq = message.seq { Text("#\(seq)").monospacedDigit() }
                            if let ts = message.ts { Text(stamp(ts)) }
                            if message.done {
                                Label("Done", systemImage: "checkmark").labelStyle(.titleAndIcon)
                            }
                        }
                        .font(.ui(size: 11.5))
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                    }
                }
            } trailing: {
                ModalGlassCloseButton { dismiss() }
            }
        }
        .halfSheet()
    }
}

/// Mac: a step, a board message or a turn's Reasoning as a sheet on the window, with unified
/// Liquid Glass modal chrome.
struct StepSheet: View {
    let step: StepRef

    var body: some View {
        Group {
            if let board = step.board {
                BoardMessageDetail(message: board)
            } else if let from = step.turnFrom {
                NavigationStack {
                    ReasoningView(fromID: from, sessionID: step.sessionID)
                }
            } else if let item = step.item {
                StepDetail(item: item, sessionID: step.sessionID)
            }
        }
        .frame(idealWidth: 720, idealHeight: 820)
        .presentationSizing(.fitted)
    }
}

/// What the detail view makes of a tool step: the facts first, then the request as readable
/// fields, then the response as code; the raw request stays folded for whoever wants it.
struct ToolCall {
    var server: String?
    var tool: String?
    var facts: [(label: String, value: String, bad: Bool)] = []
    var command: String?
    /// The arguments, command aside, as fields to read.
    var fields: [Field] = []
    /// Long text pulled out of a JSON response (stdout, stderr, …), shown as code.
    var outputs: [(label: String, text: String)] = []
    /// The whole response: pretty JSON, or the text as it came.
    var response: String?
    var responseIsJSON = false
    var request: String?

    /// Arguments that hold a command or a script rather than a setting.
    private static let commandKeys = ["command", "CommandLine", "cmd", "script", "code", "sql"]
    /// Arguments worth reading first.
    private static let leadKeys = ["node_id", "node", "target", "host", "Path", "path", "AbsolutePath", "cwd", "url", "Url",
                                   "name", "action", "title", "question", "Query", "query"]
    private static let outputKeys = ["stdout", "stderr", "output", "result", "text", "error"]

    init(_ t: ToolInfo) {
        let args = Self.object(t.args)
        var inner = args
        if let a = args, a["ToolName"] != nil || a["ServerName"] != nil {
            tool = a["ToolName"] as? String
            server = (a["ServerName"] as? String).map { $0.split(separator: "_").last.map(String.init) ?? $0 }
            inner = a["Arguments"] as? [String: Any] ?? Self.object(a["Arguments"] as? String) ?? [:]
        }
        let result = Self.object(t.output)

        // Status, exit code, time.
        let exit = t.exit ?? Self.int(result?["exit_code"] ?? result?["exitCode"])
        let resultStatus = (result?["status"] as? String)?.lowercased()
        let status: String
        switch t.status {
        case "running": status = "Running"
        case "failed": status = "Failed"
        case "canceled": status = "Canceled"
        default:
            if let r = resultStatus, ["failed", "error", "timeout", "lost"].contains(r) { status = r.capitalized } else { status = "Done" }
        }
        facts.append(("Status".localized, status.localized, status != "Done" && status != "Running"))
        if let exit { facts.append(("Exit Code".localized, "\(exit)", exit != 0)) }
        if let secs = t.secs ?? Self.double(result?["duration_seconds"]) { facts.append(("Duration".localized, StepText.duration(secs), false)) }
        if let cwd = t.cwd, !cwd.isEmpty { facts.append(("Folder".localized, Self.home(cwd), false)) }

        // The request: a command apart, every other argument as a field.
        command = t.command.flatMap { $0.isEmpty ? nil : $0 }
        if let inner {
            var rest = inner
            if command == nil, let k = Self.commandKeys.first(where: { (inner[$0] as? String)?.isEmpty == false }) {
                command = inner[k] as? String
            }
            for k in Self.commandKeys where (rest[k] as? String) == command { rest[k] = nil }
            fields = Field.list(rest, lead: Self.leadKeys)
        }
        // ask_question answers in plain text, a line per question: "A1: red, my own words".
        if let o = t.output, o.range(of: #"(?m)^A\d+: "#, options: .regularExpression) != nil {
            var answers: [Int: String] = [:]
            for line in o.split(separator: "\n") {
                guard let m = line.firstMatch(of: /^A(\d+): ?(.*)$/), let n = Int(m.1) else { continue }
                answers[n] = String(m.2)
            }
            var n = 0
            fields = fields.map { f in
                guard case .questions(var qs) = f.value else { return f }
                for i in qs.indices { n += 1; qs[i].answer = answers[n] }
                return Field(label: f.label, value: .questions(qs))
            }
        }

        // The response: long text as code of its own, the rest as it came.
        if let result {
            for k in Self.outputKeys {
                guard let v = result[k] as? String, !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                let text = v.replacingOccurrences(of: #"\s+\z"#, with: "", options: .regularExpression)
                if k == "error", !text.contains("\n"), text.count <= 120 { facts.append(("Error".localized, text, true)) } else { outputs.append((k, text)) }
            }
            response = Self.pretty(result) ?? t.output
            responseIsJSON = true
        } else if let o = t.output, !o.isEmpty {
            response = o.replacingOccurrences(of: #"\s+\z"#, with: "", options: .regularExpression)
        }
        if let a = args, !a.isEmpty { request = Self.pretty(a) ?? t.args } else if let raw = t.args, !raw.isEmpty, args == nil { request = raw }
    }

    private static func object(_ s: String?) -> [String: Any]? {
        guard let s, let first = s.first, first == "{", let data = s.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    static func pretty(_ v: Any) -> String? {
        guard JSONSerialization.isValidJSONObject(v),
              let data = try? JSONSerialization.data(withJSONObject: v, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        else { return nil }
        // Foundation writes `"key": value`; read it as everyone else writes JSON.
        return String(data: data, encoding: .utf8)?
            .replacingOccurrences(of: #"(?m)^(\s*"(?:[^"\\]|\\.)*") : "#, with: "$1: ", options: .regularExpression)
    }

    static func isBool(_ v: Any?) -> Bool {
        guard let n = v as? NSNumber else { return false }
        return CFGetTypeID(n) == CFBooleanGetTypeID()
    }

    private static func int(_ v: Any?) -> Int? {
        guard !isBool(v), let n = v as? NSNumber else { return nil }
        return n.intValue
    }

    private static func double(_ v: Any?) -> Double? {
        guard !isBool(v), let n = v as? NSNumber else { return nil }
        return n.doubleValue
    }

    static func home(_ s: String) -> String {
        s.replacingOccurrences(of: #"/(?:Users|home)/[^/]+"#, with: "~", options: .regularExpression)
    }
}

/// One argument of a request, shaped for reading: a short value on the label's row, long text
/// under its label, a list, a group of fields, or questions put to the user.
struct Field: Identifiable {
    enum Value {
        case short(String)
        case text(String)
        case list([String])
        case group([Field])
        case groups([[Field]])
        case questions([AskedQuestion])
    }

    let id = UUID()
    let label: String
    let value: Value

    /// Fields in reading order: the lead keys, then short values, then the rest.
    static func list(_ object: [String: Any], lead: [String] = []) -> [Field] {
        let made = object.compactMap { k, v in field(k, v).map { (k, $0) } }
        func rank(_ k: String, _ f: Field) -> (Int, Int) {
            let r = lead.firstIndex(of: k) ?? Int.max
            if case .short = f.value { return (r, 0) }
            return (r, 1)
        }
        return made.sorted { a, b in
            let ra = rank(a.0, a.1), rb = rank(b.0, b.1)
            if ra.0 != rb.0 { return ra.0 < rb.0 }
            if ra.1 != rb.1 { return ra.1 < rb.1 }
            return a.0.localizedCaseInsensitiveCompare(b.0) == .orderedAscending
        }.map(\.1)
    }

    static func field(_ key: String, _ v: Any) -> Field? {
        let label = words(key)
        if v is NSNull { return nil }
        if ToolCall.isBool(v) { return Field(label: label, value: .short((v as! NSNumber).boolValue ? "Yes".localized : "No".localized)) }
        if let n = v as? NSNumber { return Field(label: label, value: .short(n.stringValue)) }
        if let s = v as? String {
            if s.isEmpty { return nil }
            let s = ToolCall.home(s)
            return Field(label: label, value: !s.contains("\n") && s.count <= 60 ? .short(s) : .text(s))
        }
        if let q = AskedQuestion(v) { return Field(label: label, value: .questions([q])) }
        if let list = v as? [Any] {
            if list.isEmpty { return nil }
            let qs = list.compactMap(AskedQuestion.init)
            if qs.count == list.count { return Field(label: label, value: .questions(qs)) }
            if let strings = scalars(list) {
                let joined = strings.joined(separator: ", ")
                return Field(label: label, value: joined.count <= 60 && strings.count <= 4 ? .short(joined) : .list(strings))
            }
            let groups = list.map { item -> [Field] in
                if let o = item as? [String: Any] { return Field.list(o) }
                return field("value", item).map { [$0] } ?? []
            }
            return Field(label: label, value: .groups(groups))
        }
        if let o = v as? [String: Any] {
            let inner = Field.list(o)
            return inner.isEmpty ? nil : Field(label: label, value: .group(inner))
        }
        return nil
    }

    private static func scalars(_ list: [Any]) -> [String]? {
        var out: [String] = []
        for v in list {
            if ToolCall.isBool(v) { out.append((v as! NSNumber).boolValue ? "Yes".localized : "No".localized) }
            else if let n = v as? NSNumber { out.append(n.stringValue) }
            else if let s = v as? String { out.append(ToolCall.home(s)) }
            else { return nil }
        }
        return out
    }

    /// `is_multi_select` and `isMultiSelect` read as "Multi select".
    static func words(_ key: String) -> String {
        var parts: [String] = []
        var cur = ""
        for ch in key {
            if ch == "_" || ch == "-" || ch == " " {
                if !cur.isEmpty { parts.append(cur); cur = "" }
            } else if ch.isUppercase, let last = cur.last, last.isLowercase {
                parts.append(cur); cur = String(ch)
            } else {
                cur.append(ch)
            }
        }
        if !cur.isEmpty { parts.append(cur) }
        if parts.count > 1, parts.first?.lowercased() == "is" { parts.removeFirst() }
        let acronyms = ["id": "ID", "url": "URL", "uri": "URI", "ms": "ms", "api": "API", "mcp": "MCP", "sql": "SQL"]
        let shown = parts.enumerated().map { i, p -> String in
            if let a = acronyms[p.lowercased()] { return a }
            let low = p.lowercased()
            return i == 0 ? low.prefix(1).uppercased() + low.dropFirst() : low
        }
        return shown.joined(separator: " ")
    }
}

/// A question an agent puts to the user, with its choices.
struct AskedQuestion {
    struct Option { var label: String; var raw: String; var detail: String?; var recommended: Bool }

    var text: String
    var multi: Bool
    var options: [Option]
    /// The user's answer as agy records it: the chosen labels, then any words of their own.
    var answer: String?

    /// The options the answer picked, and what is left of it: the user's own words.
    var picked: (Set<Int>, String?) {
        guard var rest = answer else { return ([], nil) }
        var chosen = Set<Int>()
        // Longest labels first, so one label inside another does not steal its match.
        for (i, o) in options.enumerated().sorted(by: { $0.element.raw.count > $1.element.raw.count }) {
            for label in [o.raw, o.label] where !label.isEmpty {
                if let r = rest.range(of: label) { rest.removeSubrange(r); chosen.insert(i); break }
            }
        }
        let other = rest.trimmingCharacters(in: CharacterSet(charactersIn: ", ").union(.whitespaces))
        return (chosen, other.isEmpty ? nil : other)
    }

    init?(_ v: Any) {
        guard let o = v as? [String: Any],
              let text = (o["question"] ?? o["Question"] ?? o["prompt"]) as? String, !text.isEmpty
        else { return nil }
        let list = (o["options"] ?? o["Options"] ?? o["choices"]) as? [Any] ?? []
        self.text = text
        multi = ["is_multi_select", "multi_select", "multiSelect", "isMultiSelect", "allow_multiple", "multiple"]
            .contains { (o[$0] as? NSNumber)?.boolValue == true }
        options = list.compactMap { item in
            var label: String
            var detail: String?
            if let s = item as? String { label = s }
            else if let d = item as? [String: Any], let s = (d["label"] ?? d["title"] ?? d["text"] ?? d["value"]) as? String {
                label = s
                detail = (d["description"] ?? d["detail"]) as? String
            } else { return nil }
            let raw = label
            var recommended = false
            if let r = label.range(of: #"^\s*[\(（\[]\s*recommended\s*[\)）\]]\s*"#, options: [.regularExpression, .caseInsensitive]) {
                label.removeSubrange(r); recommended = true
            } else if let r = label.range(of: #"\s*[\(（\[]\s*recommended\s*[\)）\]]\s*$"#, options: [.regularExpression, .caseInsensitive]) {
                label.removeSubrange(r); recommended = true
            }
            return Option(label: label, raw: raw, detail: detail, recommended: recommended)
        }
    }
}

/// One step in full: what it did at a glance, then the request as fields, then the response as
/// code; or the whole thought.
struct StepDetail: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let item: Item
    let sessionID: String
    var embedded: Bool = false
    var showCloseButton: Bool = true
    @State private var full: Item?

    private var shown: Item { full ?? item }
    private var showsModalChrome: Bool { !embedded && showCloseButton }

    var body: some View {
        let call = shown.tool.map { ToolCall($0) }
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !showsModalChrome {
                    HStack(spacing: 12) {
                        ToolIcon(name: StepText.icon(item), size: 22)
                            .frame(width: 36, height: 36)
                            .background(Color.bubble, in: .rect(cornerRadius: Corner.tile))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(call?.tool ?? title).font(.ui(size: 17, weight: .semibold)).lineLimit(2)
                            if let sub = subtitle(call) { Text(sub).font(.ui(size: 14)).foregroundStyle(Color.ink2).lineLimit(1) }
                        }
                    }
                }
                if shown.kind == "thought" {
                    MarkdownText(text: shown.body, size: 16)
                } else if let t = shown.tool, let call {
                    Facts(rows: call.facts)
                    let post = t.post.flatMap { $0.isEmpty ? nil : $0 }
                    if call.command != nil || !call.fields.isEmpty || post != nil {
                        DetailSection(title: "Request") {
                            if let c = call.command { CodeBlock(code: c, lang: "bash", label: "command") }
                            if let post {
                                // A board post or a new member's brief: Markdown the agent wrote.
                                MarkdownText(text: post, size: 15)
                                    .padding(12)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Color.bubble, in: .rect(cornerRadius: Corner.block))
                                let rest = call.fields.filter { f in
                                    if case .text(let s) = f.value { return s != post }
                                    return true
                                }
                                if !rest.isEmpty { Fields(fields: rest) }
                            } else if !call.fields.isEmpty {
                                Fields(fields: call.fields)
                            }
                        }
                    }
                    if !call.outputs.isEmpty || call.response != nil {
                        DetailSection(title: "Response") {
                            ForEach(Array(call.outputs.enumerated()), id: \.offset) { _, o in
                                CodeBlock(code: o.text, lang: "text", label: o.label)
                            }
                            if let r = call.response {
                                if call.outputs.isEmpty {
                                    CodeBlock(code: r, lang: call.responseIsJSON ? "json" : "text",
                                              label: call.responseIsJSON ? "json" : (call.command != nil ? "output" : "text"))
                                } else {
                                    RawFold(title: "Response JSON", json: r)
                                }
                            }
                        }
                    }
                    if let r = call.request, !call.fields.isEmpty { RawFold(title: "Request JSON", json: r) }
                }
            }
            .padding(.top, showsModalChrome ? 12 : 20)
            .padding(.horizontal, 20)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(embedded ? Color.clear : Color.paper)
        .safeAreaBar(edge: .top, spacing: 0) {
            if showsModalChrome {
                ModalInspectorHeader {
                    HStack(spacing: 10) {
                        ToolIcon(name: StepText.icon(item), size: 19)
                            .frame(width: 32, height: 32)
                            .background(Color.bubble, in: .rect(cornerRadius: Corner.row))
                        VStack(alignment: .leading, spacing: 1.5) {
                            Text(call?.tool ?? title)
                                .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                                .foregroundStyle(Color.primary)
                                .lineLimit(1)
                            if let sub = subtitle(call) {
                                Text(sub)
                                    .font(.ui(size: 11.5))
                                    .foregroundStyle(Color.ink2)
                                    .lineLimit(1)
                            }
                        }
                    }
                } trailing: {
                    ModalGlassCloseButton { dismiss() }
                }
            }
        }
        .background {
            if !embedded && !showCloseButton {
                Button("Close") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .hidden()
            }
        }
        .modifier(StepDetailPresentation(embedded: embedded))
        .task(id: item.id) {
            full = nil
            // The transcript carries a short copy of long output; fetch the whole step across all
            // engines (agy, Claude Code, Codex) and retired lineage (`sh~<prevSid>~<origId>`).
            if item.local == nil, item.kind == "tool" || item.kind == "thought",
               let whole = try? await model.api.item(sessionID, item.id) { full = whole }
        }
    }

    private var title: String {
        item.kind == "thought" ? "Thought" : StepText.line(shown, running: shown.tool?.running ?? false)
    }

    /// The title is already the whole phrase; an MCP call adds the server it went to.
    private func subtitle(_ call: ToolCall?) -> String? {
        guard shown.tool != nil, let call, call.tool != nil else { return nil }
        return call.server
    }
}

private struct StepDetailPresentation: ViewModifier {
    let embedded: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if embedded {
            content
        } else {
            content.halfSheet()
        }
    }
}

/// A heading over a part of the detail.
private struct DetailSection<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title.localized).font(.ui(size: 13, weight: .semibold)).foregroundStyle(Color.ink2)
                .padding(.leading, 4)
                .accessibilityAddTraits(.isHeader)
            content
        }
        .padding(.top, 4)
    }
}

/// Label left, value right, one row per fact.
private struct Facts: View {
    let rows: [(label: String, value: String, bad: Bool)]

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                if i > 0 { Divider().padding(.leading, 12) }
                HStack(alignment: .firstTextBaseline, spacing: 16) {
                    Text(row.label).font(.ui(size: 14)).foregroundStyle(Color.ink2)
                    Spacer(minLength: 8)
                    Text(row.value)
                        .font(.ui(size: 14))
                        .foregroundStyle(row.bad ? Color.red : Color.primary)
                        .multilineTextAlignment(.trailing)
                        .lineLimit(3)
                        .textSelection(.enabled)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
            }
        }
        .background(Color.bubble, in: .rect(cornerRadius: Corner.block))
    }
}

/// A request's fields in one card: short values on their label's row, everything longer under it.
/// Questions get cards of their own.
private struct Fields: View {
    let fields: [Field]
    var nested = false

    var body: some View {
        let plain = fields.filter { if case .questions = $0.value { return false }; return true }
        VStack(alignment: .leading, spacing: 10) {
            ForEach(fields.filter { if case .questions = $0.value { return true }; return false }) { f in
                if case .questions(let qs) = f.value {
                    ForEach(Array(qs.enumerated()), id: \.offset) { i, q in
                        QuestionCard(question: q, number: qs.count > 1 ? i + 1 : nil)
                    }
                }
            }
            if !plain.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(plain.enumerated()), id: \.element.id) { i, f in
                        if i > 0 { Divider().padding(.leading, 12) }
                        FieldRow(field: f)
                    }
                }
                .background(nested ? Color.paper : Color.bubble, in: .rect(cornerRadius: Corner.block))
            }
        }
    }
}

private struct FieldRow: View {
    let field: Field

    var body: some View {
        Group {
            switch field.value {
            case .short(let v):
                HStack(alignment: .firstTextBaseline, spacing: 16) {
                    label
                    Spacer(minLength: 8)
                    Text(v).font(.ui(size: 14)).multilineTextAlignment(.trailing).textSelection(.enabled)
                }
            case .text(let v):
                VStack(alignment: .leading, spacing: 4) {
                    label
                    Text(v).font(.ui(size: 14)).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            case .list(let items):
                VStack(alignment: .leading, spacing: 4) {
                    label
                    ForEach(Array(items.enumerated()), id: \.offset) { _, s in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Circle().fill(Color.ink2).frame(width: 4, height: 4).alignmentGuide(.firstTextBaseline) { $0[.bottom] + 4 }
                            Text(s).font(.ui(size: 14)).textSelection(.enabled)
                        }
                    }
                }
            case .group(let inner):
                VStack(alignment: .leading, spacing: 6) {
                    label
                    AnyView(Fields(fields: inner, nested: true))
                }
            case .groups(let groups):
                VStack(alignment: .leading, spacing: 6) {
                    label
                    ForEach(Array(groups.enumerated()), id: \.offset) { _, g in
                        AnyView(Fields(fields: g, nested: true))
                    }
                }
            case .questions:
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
    }

    private var label: some View {
        Text(field.label).font(.ui(size: 14)).foregroundStyle(Color.ink2)
    }
}

/// A question as the user would see it: the question, then its choices, round marks for one
/// answer and square ones for several.
private struct QuestionCard: View {
    let question: AskedQuestion
    let number: Int?

    var body: some View {
        let (chosen, other) = question.picked
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if let number { Text("Question \(number)").font(.ui(size: 12, weight: .medium)).foregroundStyle(Color.ink2) }
                Spacer(minLength: 8)
                Text(question.multi ? "Multiple answers" : "One answer").font(.ui(size: 12)).foregroundStyle(Color.ink2)
            }
            Text(question.text).font(.ui(size: 15, weight: .semibold)).textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            if !question.options.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(question.options.enumerated()), id: \.offset) { i, o in
                        let on = chosen.contains(i)
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: question.multi ? (on ? "checkmark.square.fill" : "square")
                                                             : (on ? "largecircle.fill.circle" : "circle"))
                                .font(.system(size: ui(15), weight: .medium))
                                .foregroundStyle(on ? Color.accentColor : Color.ink2)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(o.label).font(.ui(size: 14)).textSelection(.enabled)
                                if let d = o.detail, !d.isEmpty {
                                    Text(d).font(.ui(size: 13)).foregroundStyle(Color.ink2)
                                }
                                if o.recommended {
                                    Text("Recommended")
                                        .font(.ui(size: 11, weight: .semibold))
                                        .foregroundStyle(Color.accentColor)
                                        .padding(.horizontal, 6).padding(.vertical, 2)
                                        .background(Color.accentSoft, in: .capsule)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                }
            }
            if let other {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Other").font(.ui(size: 12)).foregroundStyle(Color.ink2)
                    Text(other).font(.ui(size: 14)).textSelection(.enabled)
                }
            } else if question.answer != nil, chosen.isEmpty {
                Text("Skipped").font(.ui(size: 13)).foregroundStyle(Color.ink2)
            }
        }
        .padding(12)
        .background(Color.bubble, in: .rect(cornerRadius: Corner.block))
    }
}

/// The raw request or response, folded until asked for.
private struct RawFold: View {
    let title: String
    let json: String
    @State private var open = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(reduceMotion ? nil : Motion.fold) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Text(title.localized).font(.ui(size: 15, weight: .medium))
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .font(.system(size: ui(13), weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(Color.bubble, in: .rect(cornerRadius: Corner.block))
                .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title.localized)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            FoldReveal(isExpanded: open) {
                CodeBlock(code: json, lang: "json")
            }
        }
    }
}

/// An answer's Markdown as written, to select and copy from (the long-press menu's View Markdown).
struct MarkdownSource: Identifiable {
    let id = UUID()
    let text: String
}

struct MarkdownSourceView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let text: String
    @State private var copied = false

    var body: some View {
        ScrollView {
            Text(text)
                .font(.ui(size: 14, design: .monospaced))
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 12)
                .padding(.horizontal, 20)
                .padding(.bottom, 24)
        }
        .background(Color.paper.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            ModalInspectorHeader {
                Text("Markdown")
                    .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
            } trailing: {
                HStack(spacing: 8) {
                    ModalGlassCapsuleButton(
                        title: copied ? "Copied" : "Copy",
                        symbol: copied ? "checkmark" : "doc.on.doc"
                    ) {
                        Pasteboard.string = text
                        withAnimation(reduceMotion ? nil : Motion.standard) { copied = true }
                    }
                    .animatedSwap(copied, animation: Motion.standard)

                    ModalGlassCloseButton { dismiss() }
                }
            }
        }
        .halfSheet()
    }
}

extension View {
    /// iPhone and iPad: a sheet that opens at half height. The Mac's sheet has no detents (its
    /// grabber swallowed clicks on the close button).
    @ViewBuilder func halfSheet() -> some View {
#if os(macOS)
        self
#else
        presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
#endif
    }
}
