import Foundation

/// Presentation and collapsing policy for multiline values in Agent Detail's property inspector.
///
/// Thinking steps and prose-paragraph-primary content render in full without folding. Long raw
/// outputs (shell logs, file reads, patches, structured JSON/arrays) fold only once they exceed
/// roughly half of the reader pane's height so the inspector uses available space generously.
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

    /// Code, shell, file, search, and bulk-capture tools whose multiline payloads are raw
    /// technical output rather than authored prose paragraphs.
    private static let rawOutputTools: Set<String> = [
        "run_command", "bash", "exec", "exec_command", "shell_command", "shell",
        "container_exec", "node_exec", "terminal_exec", "android_shell",
        "read_file", "read", "view_file",
        "write_file", "write",
        "edit_file", "edit", "apply_patch", "file_edit",
        "replace_file_content", "multi_replace_file_content",
        "grep", "grep_search", "glob", "find_by_name", "list_dir",
        "read_board", "read_conversation",
        "observe", "screen_text", "node_exec_history",
        "firecrawl_scrape", "firecrawl_crawl", "firecrawl_map", "firecrawl_parse",
        "drive_read", "sheets_read",
    ]

    /// Tools whose `response.result` or `response.output` is primarily natural-language prose.
    private static let proseResultTools: Set<String> = [
        "invoke_subagent", "agent", "ask_question", "search_web", "websearch",
        "post", "post_message", "send_message", "user_message", "update_message",
        "no_reply_needed", "report_issue", "feedback", "spawn", "swarm",
    ]

    /// Leaf property keys (lowercased) that carry natural-language prose paragraphs on non-raw tools.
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

    public static func isRawOutputTool(_ normalizedName: String) -> Bool {
        if rawOutputTools.contains(normalizedName) { return true }
        if normalizedName.hasPrefix("read_")
            || normalizedName.hasSuffix("_read")
            || normalizedName.contains("_read_")
            || normalizedName.hasSuffix("_exec")
            || normalizedName.hasSuffix("_shell")
            || normalizedName.hasSuffix("_scrape")
            || normalizedName.hasSuffix("_crawl")
            || normalizedName.hasSuffix("_transcript")
            || normalizedName.hasSuffix("_history") {
            return true
        }
        return false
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
        if isRawOutputTool(toolName) {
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

    /// Clamps raw multiline text to the estimated visual-line budget without allocating an array
    /// of all lines on large outputs.
    public static func clamp(text: String, budget: ClampBudget) -> ClampResult {
        let lineCount = text.utf8.reduce(1) { $0 + ($1 == 0x0A ? 1 : 0) }
        let maxLines = max(1, budget.maxVisualLines)
        let colsPerLine = max(16, budget.colsPerLine)

        var usedVisualLines = 0
        var lineStart = text.startIndex
        var keptChunks: [Substring] = []

        while lineStart <= text.endIndex {
            let newlineIdx = text[lineStart...].firstIndex(of: "\n")
            let lineEnd = newlineIdx ?? text.endIndex
            let line = text[lineStart..<lineEnd]

            let lineCols = displayColumnWidth(of: line)
            let wrappedRows = max(1, (lineCols + colsPerLine - 1) / colsPerLine)

            if usedVisualLines + wrappedRows <= maxLines {
                keptChunks.append(line)
                usedVisualLines += wrappedRows
            } else {
                let remainingRows = maxLines - usedVisualLines
                if remainingRows > 0 {
                    let maxCols = max(1, remainingRows * colsPerLine - 1)
                    let clipped = prefixByDisplayColumns(line, maxCols: maxCols)
                    keptChunks.append(clipped)
                    let joined = keptChunks.joined(separator: "\n")
                    return ClampResult(text: joined + "…", isClamped: true, lineCount: lineCount)
                } else {
                    let joined = keptChunks.joined(separator: "\n")
                    return ClampResult(
                        text: joined.isEmpty ? "…" : joined + "\n…",
                        isClamped: true,
                        lineCount: lineCount
                    )
                }
            }

            if let nl = newlineIdx {
                lineStart = text.index(after: nl)
            } else {
                break
            }
        }

        return ClampResult(text: text, isClamped: false, lineCount: lineCount)
    }

    private static func displayColumnWidth(of text: Substring) -> Int {
        var cols = 0
        for ch in text {
            cols += displayColumns(of: ch)
        }
        return cols
    }

    private static func prefixByDisplayColumns(_ text: Substring, maxCols: Int) -> Substring {
        var cols = 0
        var idx = text.startIndex
        while idx < text.endIndex {
            let ch = text[idx]
            let w = displayColumns(of: ch)
            if cols + w > maxCols { break }
            cols += w
            idx = text.index(after: idx)
        }
        return text[..<idx]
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
