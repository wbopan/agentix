import Foundation

/// Presentation and collapsing policy for multiline values in Agent Detail's property inspector.
///
/// Thinking steps and explicitly prose-paragraph-primary tools render in full without folding.
/// Everything else (shell logs, file reads/writes, patches, web fetches, searches, structured
/// arrays, unknown external tools) folds only once it exceeds roughly half of the reader pane's
/// visible height so the inspector uses available space generously without risking huge raw dumps.
public enum TraceContentPresentation {
    public struct Style: Equatable, Sendable {
        public let isProse: Bool
        public let neverCollapse: Bool

        public init(isProse: Bool, neverCollapse: Bool) {
            self.isProse = isProse
            self.neverCollapse = neverCollapse
        }
    }

    public struct ClampBudget: Equatable, Sendable {
        /// Approximate visual height (in points) reserved for a collapsed raw block.
        public let targetHeight: Double
        /// Maximum estimated wrapped visual lines shown while collapsed.
        public let maxVisualLines: Int
        /// Estimated display columns (ASCII = 1, wide/CJK = 2) per wrapped line.
        public let colsPerLine: Int

        public init(targetHeight: Double, maxVisualLines: Int, colsPerLine: Int) {
            self.targetHeight = targetHeight
            self.maxVisualLines = maxVisualLines
            self.colsPerLine = colsPerLine
        }
    }

    public struct ClampResult: Equatable, Sendable {
        public let text: String
        public let isClamped: Bool
        public let lineCount: Int

        public init(text: String, isClamped: Bool, lineCount: Int) {
            self.text = text
            self.isClamped = isClamped
            self.lineCount = lineCount
        }
    }

    /// Non-tool item kinds whose body is natural-language thinking or prose paragraphs.
    private static let proseItemKinds: Set<String> = [
        "thought", "agent", "commentary", "user", "inbox", "wake",
    ]

    /// Tool names dedicated to thinking or structured reasoning.
    private static let thinkingToolNames: Set<String> = [
        "think", "thinking", "thought", "reasoning", "reflect",
        "sequentialthinking", "sequential_thinking",
    ]

    /// Allowlisted collaboration, messaging, and delegation tools whose primary payload consists
    /// of authored natural-language paragraphs rather than raw external dumps.
    private static let proseToolNames: Set<String> = [
        "send_message", "user_message", "update_message", "request_decision", "post_widget",
        "post", "post_message",
        "spawn", "swarm",
        "invoke_subagent", "agent",
        "ask_question",
        "no_reply_needed",
        "report_issue",
        "feedback",
    ]

    /// Subset of `proseToolNames` whose `response.result` or `response.output` is itself
    /// natural-language prose (e.g., subagent report or user answer).
    private static let proseResultTools: Set<String> = [
        "invoke_subagent", "agent", "ask_question", "feedback",
    ]

    /// Leaf property keys (lowercased) that carry natural-language prose paragraphs on
    /// allowlisted `proseToolNames`.
    private static let proseLeafKeys: Set<String> = [
        "thinking", "thought", "reasoning", "reflection",
        "text", "content", "cited_from_user",
        "brief", "brief_title", "prompt", "instructions",
        "title", "subject", "note", "notes", "message", "body",
        "summary", "details", "description", "reason",
        "question", "answer", "reply", "rationale", "explanation",
        "analysis", "review", "verdict", "comment", "feedback", "bubbles",
    ]

    public static func isThinkingTool(_ normalizedName: String) -> Bool {
        if thinkingToolNames.contains(normalizedName) { return true }
        return normalizedName.hasPrefix("think_")
            || normalizedName.hasSuffix("_thinking")
            || normalizedName.hasSuffix("_thought")
    }

    public static func isProseTool(_ normalizedName: String) -> Bool {
        proseToolNames.contains(normalizedName)
    }

    /// Classifies how a multiline property row should be styled and whether it should bypass folding.
    public static func style(
        for item: Item,
        property: TraceFlatProperty,
        forceMono: Bool = false
    ) -> Style {
        if forceMono {
            return Style(isProse: false, neverCollapse: false)
        }
        if proseItemKinds.contains(item.kind) {
            return Style(isProse: true, neverCollapse: true)
        }
        guard item.kind == "tool" else {
            return Style(isProse: false, neverCollapse: false)
        }

        let toolName = TraceWireProperties.stripMcpPrefix(
            TraceWireProperties.rawToolName(for: item)
        ).lowercased()

        if isThinkingTool(toolName) {
            return Style(isProse: true, neverCollapse: true)
        }

        guard isProseTool(toolName) else {
            return Style(isProse: false, neverCollapse: false)
        }

        let leaf = property.leafKey.lowercased()
        if proseLeafKeys.contains(leaf) {
            return Style(isProse: true, neverCollapse: true)
        }
        if proseResultTools.contains(toolName),
           property.pathComponents.first == "response",
           (leaf == "result" || leaf == "output") {
            return Style(isProse: true, neverCollapse: true)
        }

        return Style(isProse: false, neverCollapse: false)
    }

    /// Bounded check for whether a string should render in a multiline property block without
    /// scanning megabytes of single-line text.
    public static func isMultiline(_ text: String, threshold: Int = 72) -> Bool {
        if text.index(text.startIndex, offsetBy: threshold, limitedBy: text.endIndex) != nil {
            return true
        }
        return text.contains(where: \.isNewline)
    }

    /// Compact count badge label for clamped content without doing full grapheme scans on huge
    /// single-line payloads.
    public static func countLabel(for text: String, lineCount: Int) -> String {
        if lineCount > 1 {
            return "\(lineCount) lines"
        }
        let bytes = text.utf8.count
        if bytes > 20_000 {
            let kb = max(1, (Double(bytes) / 1024.0).rounded())
            return "\(Int(kb)) KB"
        }
        return "\(text.count) chars"
    }

    /// Computes a collapsed preview budget sized to roughly half of the reader's visible height.
    public static func clampBudget(
        viewportWidth: Double,
        viewportHeight: Double,
        embedded: Bool,
        isProse: Bool = false
    ) -> ClampBudget {
        let fallbackHeight = embedded ? 720.0 : 640.0
        let fallbackWidth = embedded ? 620.0 : 390.0
        let effectiveHeight = (viewportHeight.isFinite && viewportHeight > 1) ? viewportHeight : fallbackHeight
        let effectiveWidth = (viewportWidth.isFinite && viewportWidth > 1) ? viewportWidth : fallbackWidth

        let fraction = embedded ? 0.55 : 0.50
        let minHeight = embedded ? 280.0 : 260.0
        let maxHeight = embedded ? 640.0 : 520.0
        let targetHeight = min(maxHeight, max(minHeight, (effectiveHeight * fraction).rounded()))

        let lineHeight = isProse ? 18.5 : 16.0
        let verticalPadding = 18.0
        let maxVisualLines = max(15, Int(((targetHeight - verticalPadding) / lineHeight).rounded(.down)))

        let horizontalInset = embedded ? 60.0 : 56.0
        let usableWidth = max(220.0, effectiveWidth - horizontalInset)
        let charWidth = isProse ? 7.4 : 7.05
        let colsPerLine = max(32, Int((usableWidth / charWidth).rounded(.down)))

        return ClampBudget(
            targetHeight: targetHeight,
            maxVisualLines: maxVisualLines,
            colsPerLine: colsPerLine
        )
    }

    /// Single-pass streaming clamp that handles LF (`\n`), CRLF (`\r\n`), and CR (`\r`), ignores a
    /// single trailing newline so standard shell/file output does not mis-clamp at the exact
    /// boundary, and exits immediately once the visual-line budget is exceeded (`O(budget)` work).
    public static func clamp(text: String, budget: ClampBudget) -> ClampResult {
        let maxLines = max(1, budget.maxVisualLines)
        let colsPerLine = max(16, budget.colsPerLine)

        var visualLines = 0
        var colInRow = 0
        var idx = text.startIndex

        while idx < text.endIndex {
            let ch = text[idx]
            let next = text.index(after: idx)

            if ch.isNewline {
                // Ignore a single trailing newline at the very end of the text.
                if next == text.endIndex {
                    break
                }
                visualLines += 1
                colInRow = 0
                if visualLines >= maxLines {
                    let prefix = text[..<idx]
                    let rendered = prefix.isEmpty ? "…" : "\(prefix)\n…"
                    return ClampResult(
                        text: rendered,
                        isClamped: true,
                        lineCount: logicalLineCount(of: text)
                    )
                }
            } else {
                let w = displayColumns(of: ch)
                if colInRow > 0 && colInRow + w > colsPerLine {
                    visualLines += 1
                    if visualLines >= maxLines {
                        // Keep the ellipsis on the last visible row if it was completely filled.
                        let cutIdx = (colInRow + 1 > colsPerLine && idx > text.startIndex)
                            ? text.index(before: idx)
                            : idx
                        return ClampResult(
                            text: "\(text[..<cutIdx])…",
                            isClamped: true,
                            lineCount: logicalLineCount(of: text)
                        )
                    }
                    colInRow = w
                } else {
                    colInRow += w
                }
            }

            idx = next
        }

        return ClampResult(
            text: text,
            isClamped: false,
            lineCount: logicalLineCount(of: text)
        )
    }

    /// Fast byte-level logical line count handling LF, CRLF, and bare CR while ignoring a single
    /// trailing newline so `"a\nb\n"` reports 2 lines.
    public static func logicalLineCount(of text: String) -> Int {
        let bytes = text.utf8
        guard !bytes.isEmpty else { return 1 }
        var lines = 1
        var i = bytes.startIndex
        while i < bytes.endIndex {
            let b = bytes[i]
            let next = bytes.index(after: i)
            if b == 0x0A { // \n
                if next < bytes.endIndex { lines += 1 }
                i = next
            } else if b == 0x0D { // \r or \r\n
                let after = (next < bytes.endIndex && bytes[next] == 0x0A)
                    ? bytes.index(after: next)
                    : next
                if after < bytes.endIndex { lines += 1 }
                i = after
            } else {
                i = next
            }
        }
        return lines
    }

    private static func displayColumns(of ch: Character) -> Int {
        if ch == "\t" { return 4 }
        // Treat non-ASCII (e.g. CJK / emoji) as double-width columns for conservative wrap sizing.
        for scalar in ch.unicodeScalars where scalar.value > 0x7F {
            return 2
        }
        return 1
    }
}

extension TraceContentPresentation {
    public struct Command: Sendable {
        public let source: String
        public let node: String?
        public let directory: String?
        public var location: String? {
            let fields = [node, directory].compactMap { $0 }.filter { !$0.isEmpty }
            return fields.isEmpty ? nil : fields.joined(separator: "  ")
        }
        public let exit: Int?
        /// A transcript with combined output gives no evidence about either stream.
        public let combined: String?
        public let stdout: String?
        public let stderr: String?

        public var outputSize: String? {
            if let combined { return "\(combined.utf8.count) B" }
            let sizes = [stderr.map { "\($0.utf8.count) B stderr" }, stdout.map { "\($0.utf8.count) B stdout" }]
                .compactMap { $0 }
            return sizes.isEmpty ? nil : sizes.joined(separator: ", ")
        }
    }

    public struct Edit: Sendable {
        public enum Line: Equatable, Sendable {
            case context(String), addition(String), removal(String), header(String)
        }
        public let path: String?
        public let lines: [Line]
        public var added: Int { lines.count { if case .addition = $0 { true } else { false } } }
        public var removed: Int { lines.count { if case .removal = $0 { true } else { false } } }

        /// Preview actual changes, even when the patch starts with a long unchanged prefix.
        /// Include both sides of a replacement when one side would fill the preview.
        public var preview: [Line] {
            let changed = lines.lazy.filter { line in
                switch line {
                case .addition, .removal: true
                default: false
                }
            }
            var result = Array(changed.prefix(6))
            if result.count == 6, let first = result.first {
                let other = changed.first { line in
                    switch (first, line) {
                    case (.addition, .removal), (.removal, .addition): true
                    default: false
                    }
                }
                if let other, !result.contains(other) { result[5] = other }
            }
            return result
        }

        /// Keep blank lines, including a change to/from an empty file. Bound the quadratic
        /// worst case for entirely different files; the original values remain in Raw.
        static func replacement(from old: String, to new: String) -> [Line]? {
            let before = splitLines(old), after = splitLines(new)
            guard before.count + after.count <= 2_000 else { return nil }
            // Keep an otherwise invisible line-ending-only change in the literal field view.
            if before == after && old != new { return nil }
            let diff = after.difference(from: before)
            var deleted = Set<Int>(), inserted = Set<Int>()
            for change in diff {
                switch change {
                case .remove(let i, _, _): deleted.insert(i)
                case .insert(let i, _, _): inserted.insert(i)
                }
            }
            var i = 0, j = 0, rows: [Line] = []
            while i < before.count || j < after.count {
                if deleted.contains(i) {
                    rows.append(.removal(before[i]))
                    i += 1
                } else if inserted.contains(j) {
                    rows.append(.addition(after[j]))
                    j += 1
                } else {
                    rows.append(.context(before[i]))
                    i += 1
                    j += 1
                }
            }
            return rows
        }

        static func splitLines(_ text: String) -> [String] {
            guard !text.isEmpty else { return [] }
            var lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
            if lines.last == "" { lines.removeLast() }
            return lines
        }

        static func literalPatch(_ source: String) -> String? {
            let parts = source.trimmingCharacters(in: .whitespacesAndNewlines)
                .split(separator: "`", omittingEmptySubsequences: false)
            guard parts.count == 3 else { return nil }
            let raw = parts[0].hasSuffix("String.raw")
            let call = raw ? parts[0].dropLast("String.raw".count) : parts[0]
            let closing: String
            switch call {
            case "await tools.apply_patch(": closing = ")"
            case "text(await tools.apply_patch(": closing = "))"
            default: return nil
            }
            guard parts[2] == closing || parts[2] == closing + ";",
                  parts[1].hasPrefix("*** Begin Patch"), parts[1].hasSuffix("*** End Patch"),
                  !parts[1].contains("${"), raw || !parts[1].contains("\\") else { return nil }
            return String(parts[1])
        }

        static func patch(_ text: String, path: String?) -> Edit? {
            let lines = splitLines(text)
            guard lines.count <= 4_000 else { return nil }
            var inHunk = false
            var remaining: (old: Int, new: Int)?
            var rows: [Line] = []
            var targets: [String] = []
            for line in lines {
                if line.hasPrefix("*** ") || line.hasPrefix("diff --git ") || line.hasPrefix("@@") {
                    // A unified diff may have no "diff --git" separator between files.
                    // Honor hunk lengths so a --- or +++ within a hunk remains real content.
                    guard remaining == nil else { return nil }
                    if let header = line.prefixMatch(of: /^@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@/) {
                        guard let old = Int(header.1 ?? "1"), let new = Int(header.2 ?? "1") else { return nil }
                        remaining = (old, new)
                    }
                    if line.hasPrefix("*** Update File: ") || line.hasPrefix("*** Add File: ") {
                        let prefix = line.hasPrefix("*** Update") ? "*** Update File: " : "*** Add File: "
                        targets.append(String(line.dropFirst(prefix.count)))
                    } else if line.hasPrefix("*** Move to: "), !targets.isEmpty {
                        targets[targets.count - 1] = String(line.dropFirst("*** Move to: ".count))
                    } else if line.hasPrefix("*** Delete File:") {
                        // This patch format omits the old contents. Do not report partial counts.
                        return nil
                    }
                    inHunk = line.hasPrefix("@@") || line.hasPrefix("*** Add File:")
                        || line.hasPrefix("*** Update File:") || line.hasPrefix("*** Move to:")
                    rows.append(.header(line))
                } else if !inHunk && (line.hasPrefix("--- ") || line.hasPrefix("+++ ")) {
                    if line.hasPrefix("+++ b/") { targets.append(String(line.dropFirst("+++ b/".count))) }
                    rows.append(.header(line))
                } else if inHunk, line.hasPrefix("+") {
                    remaining?.new -= 1
                    rows.append(.addition(String(line.dropFirst())))
                } else if inHunk, line.hasPrefix("-") {
                    remaining?.old -= 1
                    rows.append(.removal(String(line.dropFirst())))
                } else if inHunk, line.hasPrefix(" ") {
                    remaining?.old -= 1
                    remaining?.new -= 1
                    rows.append(.context(String(line.dropFirst())))
                } else {
                    rows.append(.header(line))
                }
                if let left = remaining {
                    guard left.old >= 0 && left.new >= 0 else { return nil }
                    if left.old == 0 && left.new == 0 {
                        inHunk = false
                        remaining = nil
                    }
                }
            }
            guard remaining == nil, rows.contains(where: {
                switch $0 {
                case .addition, .removal: return true
                default: return false
                }
            }) else { return nil }
            let singlePath = targets.count > 1 ? nil : path ?? targets.first
            return Edit(path: singlePath, lines: rows)
        }
    }

    /// Count only complete, successful edit requests. Transcript summaries omit most
    /// arguments, so an incomplete turn has no total rather than an understated one.
    public static func editCounts(for steps: [Item]) -> (added: Int, removed: Int)? {
        var added = 0, removed = 0
        for step in steps where step.tool?.status == "done" && TraceFilter.category(step) == .edits {
            guard step.live != true, !TraceFilter.isError(step), step.tool?.args != nil,
                  case .edit(let edit) = overview(for: step) else { return nil }
            added += edit.added
            removed += edit.removed
        }
        return added + removed > 0 ? (added, removed) : nil
    }

    /// Interpret paths on the remote machine. Never resolve them against the app's directory.
    public static func sourcePath(_ path: String, directory: String?) -> String? {
        guard !path.isEmpty, !path.contains(where: \.isNewline), !path.hasSuffix("/") else { return nil }
        if path.hasPrefix("/") || path.hasPrefix("~/") { return path }
        guard let directory, directory.hasPrefix("/"), !path.hasPrefix("~"),
              !path.contains("://"), FileRef.split(path).machine == nil else { return nil }
        return PaneTab.normalizedFilePath(directory + "/" + path)
    }

    public static func diagnostic(_ text: String) -> String {
        let lines = text.split(whereSeparator: \.isNewline)
        let firstError = lines.first { line in
            line.localizedCaseInsensitiveContains("error:") || line.localizedCaseInsensitiveContains("fatal:")
        }
        let selected = firstError ?? lines.first { !$0.allSatisfy(\.isWhitespace) }
        return selected.map { String($0.prefix(480)).trimmingCharacters(in: .whitespaces) } ?? ""
    }

    public static func firstNonblank(_ candidates: String?...) -> String? {
        candidates.compactMap { $0 }.first { !$0.allSatisfy(\.isWhitespace) }
    }

    /// Claude transcripts report a model ID even in the display name field.
    /// Preserve custom names and dated or qualified IDs verbatim.
    public static func modelTitle(_ raw: String) -> String {
        guard let match = raw.wholeMatch(of: /claude-([a-z]+)-([0-9]{1,2})(?:-([0-9]{1,2}))?/) else {
            return raw
        }
        let version = [match.2, match.3].compactMap { $0 }.joined(separator: ".")
        return "Claude \(match.1.capitalized) \(version)"
    }

    /// A session's machine and path describe the runner, not a remote shell or container.
    /// Keep that distinction even before the full command arrives.
    public static func executionLocation(
        for item: Item, command: Command?, sessionNode: String?, sessionDirectory: String?
    ) -> (node: String?, directory: String?) {
        let key = TraceWireProperties.displayName(for: item).lowercased()
        // Without arguments a wrapped MCP call hasn't told us which tool ran yet.
        let useSession = command?.node == nil && !TraceWireProperties.isRemoteExecution(key)
            && key != "container_exec" && key != "call_mcp_tool"
        return (
            command?.node ?? (useSession ? sessionNode : nil),
            firstNonblank(command?.directory, item.tool?.cwd, useSession ? sessionDirectory : nil)
        )
    }

    /// Mirror the visible row, including unescaped literals from the requested edit.
    /// Don't copy large results or file writes into the search index.
    static func activityText(for item: Item) -> String {
        if item.kind == "thought" { return item.body }
        var fields: [String] = []
        if TraceFilter.isError(item) {
            fields.append(diagnostic(TraceWireProperties.failureDetail(for: item).message))
        }
        switch overview(for: item) {
        case .command(let command):
            fields.append(command.source)
        case .edit(let edit):
            if let path = edit.path { fields.append(path) }
            for line in edit.preview {
                switch line {
                case .addition(let value): fields.append("+ " + value)
                case .removal(let value): fields.append("- " + value)
                default: break
                }
            }
        case .write(let path, _):
            fields.append(path)
        default: break
        }
        return fields.joined(separator: "\n")
    }

    public enum RecordState: Sendable {
        case current, finishedSincePreview, mismatched
    }

    public static func recordState(for preview: Item, full: Item) -> RecordState {
        guard preview.id == full.id, preview.ord == full.ord, preview.ts == full.ts,
              preview.kind == full.kind, preview.tool?.name == full.tool?.name else { return .mismatched }
        if preview.tool?.running == true, let tool = full.tool, tool.status != nil,
           !tool.running, full.live != true {
            return .finishedSincePreview
        }
        guard preview.tool?.status == full.tool?.status, (preview.live == true) == (full.live == true)
        else { return .mismatched }
        return .current
    }

    /// Only settled records can decorate the activity stream.
    public static func matchesPreview(_ preview: Item, full: Item) -> Bool {
        preview.live != true && recordState(for: preview, full: full) == .current
    }

    /// Formatted follows the live stream. Raw and copy always export the same complete
    /// response, including an empty output, without mixing in abbreviated list fields.
    public struct ReaderContent: Equatable, Sendable {
        public let formatted: Item
        public let record: Item?

        public init(preview: Item, full: Item?) {
            guard preview.local == nil, let full, recordState(for: preview, full: full) == .current else {
                formatted = preview
                record = preview.isStep && preview.local == nil ? nil : preview
                return
            }
            record = full
            if preview.live == true || preview.tool?.running == true {
                var latest = preview
                if latest.tool?.args == nil { latest.tool?.args = full.tool?.args }
                formatted = latest
            } else {
                formatted = full
            }
        }
    }

    public enum Overview: Sendable {
        case prose(title: String?, audience: String?, body: String)
        case command(Command)
        case edit(Edit)
        case write(path: String, content: String)
        case error(String)
    }

    public static func overview(for item: Item, stripInbox: (String) -> String = { $0 }) -> Overview? {
        if item.kind == "error" { return .error(item.body) }
        if proseItemKinds.contains(item.kind) {
            let inbox = item.kind == "inbox" || item.kind == "wake"
            let parts = [item.cite, inbox ? stripInbox(item.body) : item.body].compactMap { $0 }.filter { !$0.isEmpty }
            guard !parts.isEmpty else { return nil }
            return .prose(title: item.title, audience: item.sender.map { "@\($0)" }, body: parts.joined(separator: "\n\n"))
        }
        guard let tool = item.tool else { return nil }
        guard let category = TraceFilter.category(item) else { return nil }
        let args = TraceWireProperties.unwrappedArguments(TraceWireProperties.toolArguments(for: item), for: tool)
        func string(_ keys: String...) -> String? {
            for key in keys {
                if case .string(let value)? = args[key] { return value }
            }
            return nil
        }
        func strings(_ key: String) -> [String] {
            guard case .array(let values)? = args[key] else { return [] }
            return values.compactMap { if case .string(let value) = $0 { value } else { nil } }
        }
        let key = TraceWireProperties.displayName(for: item).lowercased()
        switch category {
        case .commands:
            let command = tool.command ?? string("command", "CommandLine", "cmd", "input", "code")
                ?? strings("command").joined(separator: " ")
            guard !command.isEmpty else { return nil }
            let remote = TraceWireProperties.remoteOutput(for: item)
            let exit = remote?.exit ?? tool.exit
            let directory = firstNonblank(string("workdir"), string("cwd"), string("Cwd"),
                                          string("working_directory"), tool.cwd)
            return .command(Command(source: command, node: firstNonblank(string("node_id")), directory: directory,
                                    exit: exit, combined: remote == nil ? tool.output : nil,
                                    stdout: remote?.stdout, stderr: remote?.stderr))
        case .edits:
            let path = string("file_path", "Path", "path", "TargetFile")
            if key == "write_file" || key == "write", let path, let content = string("Content", "content") {
                // A replacement or append may not include the old file. Show the literal request.
                return .write(path: path, content: content)
            }
            if let source = string("patch", "input", "diff", "raw", "code", "script"),
               source.utf8.count <= 256_000 {
                let patch: String
                if key == "exec" {
                    // A wrapper's command may just be a filename. Only inspect a single,
                    // uninterpolated, literal patch. Leave dynamic programs in Raw.
                    guard let literal = Edit.literalPatch(source) else { return nil }
                    patch = literal
                } else {
                    patch = source
                }
                if let edit = Edit.patch(patch, path: path) { return .edit(edit) }
            }
            var pairs = [args]
            if case .array(let edits)? = args["edits"] ?? args["Edits"] ?? args["ReplacementChunks"] {
                pairs = edits.compactMap { if case .object(let pair) = $0 { pair } else { nil } }
                guard pairs.count == edits.count, pairs.count <= 100 else { return nil }
            }
            var lines: [Edit.Line] = []
            for pair in pairs {
                guard case .string(let old)? = pair["old_string"] ?? pair["Target"] ?? pair["TargetContent"],
                      case .string(let new)? = pair["new_string"] ?? pair["Replacement"] ?? pair["ReplacementContent"],
                      old.utf8.count + new.utf8.count <= 256_000,
                      let changes = Edit.replacement(from: old, to: new) else { return nil }
                if !lines.isEmpty { lines.append(.header("@@")) }
                lines += changes
                guard lines.count <= 4_000 else { return nil }
            }
            if !lines.isEmpty { return .edit(Edit(path: path, lines: lines)) }
            return nil
        case .board:
            if (key == "read_board" || tool.posts != nil), !TraceFilter.isError(item) {
                // The original response retains citations the runner's post previews may have clipped.
                let body: String
                if let output = tool.output, !output.isEmpty {
                    body = output
                } else {
                    body = (tool.posts ?? []).map { post in
                        let header = [post.seq.map { "#\($0)" }, post.agent.map { $0.isEmpty ? "" : "@\($0)" }, post.title]
                            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "  ")
                        return [header, post.text].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n")
                    }.joined(separator: "\n\n")
                }
                guard !body.isEmpty else { return nil }
                return .prose(title: nil, audience: string("channel").map { "#" + $0 }, body: body)
            }
            let bubbles = strings("bubbles")
            let message = bubbles.isEmpty
                ? string("text", "message", "Message", "brief", "prompt", "body", "reason") ?? tool.post ?? item.userMessageText
                : bubbles.joined(separator: "\n\n")
            guard let message, !message.isEmpty else { return nil }
            var names = strings("to")
            if names.isEmpty, let one = string("to", "Recipient"), !one.isEmpty { names = [one] }
            if names.isEmpty, key == "spawn", let name = string("id") { names = [name] }
            let recipients = names.map { $0.hasPrefix("@") ? $0 : "@" + $0 }.joined(separator: ", ")
            let audience = [recipients, string("channel").map { "#" + $0 }].compactMap { $0 }
                .filter { !$0.isEmpty }.joined(separator: "  ")
            return .prose(title: string("title"), audience: audience.isEmpty ? nil : audience, body: message)
        default: return nil
        }
    }
}
