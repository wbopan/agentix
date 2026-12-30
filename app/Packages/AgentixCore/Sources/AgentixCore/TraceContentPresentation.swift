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
        "send_message", "user_message", "update_message",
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
