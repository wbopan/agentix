import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Full-Conversation Collapsible Turn Model & Searchable Helpers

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
    /// All visible items inside this turn (including opener so every message is selectable & searchable).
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

    var categoryCounts: [(cat: TraceCategory, count: Int)] {
        var map: [TraceCategory: Int] = [:]
        for it in allSteps {
            let c = TraceCategory.classify(it)
            map[c, default: 0] += 1
        }
        return TraceCategory.allCases.compactMap { c in
            guard let n = map[c], n > 0 else { return nil }
            return (c, n)
        }
    }

    var dotFingerprint: [TraceCategory] {
        var seen: [TraceCategory] = []
        for it in allSteps {
            let c = TraceCategory.classify(it)
            if !seen.contains(c) { seen.append(c) }
            if seen.count >= 6 { break }
        }
        return seen
    }
}

func fullMessageContent(of item: Item) -> String {
    switch item.kind {
    case "user":
        return item.body
    case "inbox", "wake":
        let cite = item.cite?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let body = StepText.inbox(item.body).trimmingCharacters(in: .whitespacesAndNewlines)
        if !cite.isEmpty && !body.isEmpty && cite != body {
            return "\(cite)\n\n\(body)"
        }
        return !cite.isEmpty ? cite : body
    case "agent", "commentary", "thought", "error":
        return item.body
    case "tool":
        if let msgTxt = item.userMessageText, !msgTxt.isEmpty { return msgTxt }
        if let post = item.tool?.post, !post.isEmpty { return post }
        return [
            item.tool?.done, item.tool?.doing, item.tool?.summary, item.tool?.detail,
            item.tool?.command, item.tool?.args, item.tool?.output,
        ].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
    default:
        return item.body
    }
}

func searchableHaystack(of item: Item) -> String {
    var parts: [String] = [
        item.sender ?? "",
        item.title ?? "",
        item.channel ?? "",
        item.cite ?? "",
        item.body,
        item.userMessageText ?? "",
    ]
    if let t = item.tool {
        parts.append(contentsOf: [
            t.name ?? "", t.verb ?? "", t.summary ?? "", t.doing ?? "", t.done ?? "",
            t.detail ?? "", t.command ?? "", t.args ?? "", t.post ?? "", t.output ?? "",
        ])
    }
    return parts.joined(separator: "\n").lowercased()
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

func itemDisplayTitle(_ item: Item, turnRunning: Bool) -> (kind: String, preview: String) {
    let cat = TraceCategory.classify(item)
    switch item.kind {
    case "user":
        return ("User", plainPreview(item.body))
    case "inbox", "wake":
        let hasCite = !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let k = hasCite ? "User (cited)" : (item.sender.map { "@\($0)" } ?? (item.source == "timer" ? "Timer" : "Wake"))
        let preview = hasCite ? plainPreview(item.cite ?? item.body) : boundedInboxPreview(item.body)
        return (k, preview)
    case "agent", "commentary":
        return ("Reply", plainPreview(item.body))
    case "thought":
        let trimmed = item.body.drop(while: \.isWhitespace)
        let head = trimmed.index(trimmed.startIndex, offsetBy: 480, limitedBy: trimmed.endIndex)
            .map { trimmed[..<$0] } ?? trimmed
        let firstLine = head.split(maxSplits: 1, whereSeparator: \.isNewline).first.map(String.init) ?? ""
        return ("Think", plainPreview(firstLine.replacingOccurrences(of: "**", with: "")))
    case "error":
        return ("Error", item.body.isEmpty ? "Run failed" : plainPreview(item.body))
    case "tool":
        let t = item.tool
        let isRunning = turnRunning && t?.running == true && !StepText.waits(item)
        if cat == .message, let txt = item.userMessageText, !txt.isEmpty {
            return ("Reply", plainPreview(txt))
        }
        let act = t?.act.flatMap { $0.count == 2 ? $0[isRunning ? 0 : 1] : nil }
        let line = act ?? StepText.line(item, running: isRunning)
        let det = act != nil ? (t?.detail ?? "") : ""
        let full = det.isEmpty ? line : "\(line) \(det)"
        return (t?.name ?? "Tool", literalPreview(full))
    default:
        return (item.kind.capitalized, plainPreview(item.body))
    }
}

// MARK: - Full Untruncated Message & Step Reader (Feature 2)

struct TraceItemReader: View {
    @Environment(AppModel.self) private var model

    let item: Item
    let turn: TraceTurn?
    let sessionID: String
    let searchQuery: String
    let embedded: Bool
    var activeRunningItem: Item? = nil
    var canPrev: Bool = false
    var canNext: Bool = false
    var onPrev: (() -> Void)? = nil
    var onNext: (() -> Void)? = nil
    var onJumpToLive: (() -> Void)? = nil

    @State private var copied = false

    private var cat: TraceCategory { TraceCategory.classify(item) }

    private var badgeTitle: String {
        switch item.kind {
        case "user": return "User Message"
        case "inbox":
            if !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
                return "User Message (Cited)"
            }
            return item.sender.map { "Board Post from @\($0)" } ?? "Board Post"
        case "wake":
            return item.source == "timer" ? "Scheduled Check-in" : "Wake Event"
        case "agent", "commentary":
            return "Agent Reply"
        case "thought":
            return "Thinking"
        case "error":
            return "Run Error"
        case "tool":
            if cat == .message { return "Agent Reply" }
            return item.tool?.name ?? "Tool Call"
        default:
            return item.kind.capitalized
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            readerHeader
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            if item.kind == "tool" && cat != .message {
                VStack(spacing: 0) {
                    if item.tool?.running == true {
                        liveRunningBanner(item)
                    }
                    StepDetail(item: item, sessionID: sessionID, embedded: true)
                        .environment(model)
                }
            } else if item.kind == "thought" {
                StepDetail(item: item, sessionID: sessionID, embedded: true)
                    .environment(model)
            } else {
                fullMessageBody
            }

            if embedded, let live = activeRunningItem, live.id != item.id {
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                liveFooterStrip(live)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(embedded ? Color.clear : Color.paper)
    }

    private var readerHeader: some View {
        let fullText = fullMessageContent(of: item)
        return HStack(spacing: ui(8)) {
            HStack(spacing: 6) {
                Circle()
                    .fill(cat.color)
                    .frame(width: 7, height: 7)
                Text(badgeTitle)
                    .font(.ui(size: 11.5, weight: .semibold))
                    .foregroundStyle(cat == .thought ? Color.primary : cat.color)
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 3.5)
            .background(cat.color.opacity(0.12), in: Capsule())

            HStack(spacing: 7) {
                if let turn {
                    Text("Turn #\(turn.number)")
                }
                if let ts = item.ts, ts > 0 {
                    Text(clockHMS(ts))
                }
                if !fullText.isEmpty && (item.kind != "tool" || cat == .message) {
                    Text("\(fullText.count) chars")
                }
            }
            .font(.ui(size: 11))
            .monospacedDigit()
            .foregroundStyle(Color(.tertiaryLabel))
            .lineLimit(1)

            Spacer(minLength: 6)

            if embedded {
                HStack(spacing: 5) {
                    Button { onPrev?() } label: {
                        Image(systemName: "chevron.up")
                            .font(.system(size: ui(10.5), weight: .semibold))
                            .frame(width: 24, height: 24)
                            .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            .overlay(RoundedRectangle(cornerRadius: Corner.mark, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canPrev)
                    .opacity(canPrev ? 1 : 0.35)

                    Button { onNext?() } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: ui(10.5), weight: .semibold))
                            .frame(width: 24, height: 24)
                            .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            .overlay(RoundedRectangle(cornerRadius: Corner.mark, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canNext)
                    .opacity(canNext ? 1 : 0.35)
                }
            }

            Button {
                Pasteboard.string = fullText
                withAnimation(Motion.quick) { copied = true }
                Task {
                    try? await Task.sleep(for: .milliseconds(1200))
                    await MainActor.run { withAnimation(Motion.quick) { copied = false } }
                }
            } label: {
                Text(copied ? "Copied" : "Copy")
                    .font(.ui(size: 11, weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .padding(.horizontal, 9)
                    .frame(height: 24)
                    .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                    .overlay(RoundedRectangle(cornerRadius: Corner.mark, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, ui(16))
        .padding(.vertical, 9)
        .background(Color(.secondarySystemBackground).opacity(0.65))
    }

    private var fullMessageBody: some View {
        let fullText = fullMessageContent(of: item)
        let isUserMsg = item.kind == "user" || !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)

        return ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !searchQuery.isEmpty {
                    let count = occurrences(of: searchQuery, in: fullText)
                    if count > 0 {
                        HStack(spacing: 6) {
                            Image(systemName: "magnifyingglass")
                                .font(.system(size: ui(10.5), weight: .semibold))
                            Text("\(count) match\(count == 1 ? "" : "es") for \"\(searchQuery)\"")
                                .font(.ui(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Color.accentColor.opacity(0.10), in: Capsule())
                    }
                }

                // Trigger context quote when reading an agent reply inside a turn
                if cat == .message, let opener = turn?.opener, opener.id != item.id {
                    let openerText = fullMessageContent(of: opener)
                    if !openerText.isEmpty {
                        let trigLabel: String = {
                            if opener.kind == "user" || !(opener.cite?.isEmpty ?? true) { return "In reply to your message" }
                            if let s = opener.sender, !s.isEmpty { return "Triggered by @\(s)" }
                            return "Turn trigger"
                        }()
                        VStack(alignment: .leading, spacing: 4) {
                            model.agentText(trigLabel, size: 11)
                                .font(.ui(size: 11, weight: .semibold))
                                .foregroundStyle(opener.kind == "user" ? Color.accentColor : Color.indigo)
                                .agentSpans()
                            Text(openerText)
                                .font(.ui(size: 12))
                                .foregroundStyle(Color.ink2)
                                .lineLimit(4)
                                .textSelection(.enabled)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                    }
                }

                if item.kind == "error" {
                    Text(fullText.isEmpty ? "Run failed" : fullText)
                        .font(.ui(size: 13.5, weight: .medium))
                        .foregroundStyle(Color.red)
                        .textSelection(.enabled)
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.red.opacity(0.08), in: .rect(cornerRadius: Corner.block))
                } else {
                    MarkdownText(text: fullText.isEmpty ? "(Empty message)" : fullText, size: 14.5)
                        .textSelection(.enabled)
                        .padding(isUserMsg ? 14 : 0)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            isUserMsg ? Color(platform: .userBubbleBg) : Color.clear,
                            in: .rect(cornerRadius: Corner.block)
                        )
                }

                // Compact Turn call summary
                if let turn, !turn.categoryCounts.isEmpty {
                    Rectangle().fill(Color.cardHairline).frame(height: 0.5).padding(.top, 4)
                    VStack(alignment: .leading, spacing: 7) {
                        HStack(spacing: 8) {
                            Text("Turn #\(turn.number) Summary")
                                .font(.ui(size: 11, weight: .semibold))
                                .foregroundStyle(Color.ink2)
                            Text("\(turn.allSteps.count) step\(turn.allSteps.count == 1 ? "" : "s")")
                                .font(.ui(size: 11))
                                .monospacedDigit()
                                .foregroundStyle(Color(.tertiaryLabel))
                            if let dur = turn.durationSeconds {
                                Text(StepText.duration(dur))
                                    .font(.ui(size: 11))
                                    .monospacedDigit()
                                    .foregroundStyle(Color(.tertiaryLabel))
                            }
                        }
                        HStack(spacing: 7) {
                            ForEach(turn.categoryCounts.prefix(5), id: \.cat) { entry in
                                HStack(spacing: 5) {
                                    Circle().fill(entry.cat.color).frame(width: 6.5, height: 6.5)
                                    Text("\(entry.cat.shortLabel) \(entry.count)")
                                        .font(.ui(size: 11, weight: .medium))
                                        .monospacedDigit()
                                        .foregroundStyle(Color.primary)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                            }
                        }
                    }
                }
            }
            .padding(ui(18))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func liveRunningBanner(_ running: Item) -> some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
            let elapsed = running.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
            HStack(spacing: 8) {
                NativeSpinner(size: 11.5)
                Text(StepText.line(running, running: true))
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if let elapsed {
                    Text(StepText.duration(elapsed))
                        .font(.ui(size: 11.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.green)
                }
            }
            .padding(.horizontal, ui(16))
            .padding(.vertical, 8)
            .background(Color.green.opacity(0.09))
        }
    }

    private func liveFooterStrip(_ live: Item) -> some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
            let elapsed = live.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
            Button { onJumpToLive?() } label: {
                HStack(spacing: 8) {
                    NativeSpinner(size: 11)
                    Text("Live")
                        .font(.ui(size: 11, weight: .semibold))
                        .foregroundStyle(Color.green)
                    Text(StepText.line(live, running: true))
                        .font(.ui(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    if let elapsed {
                        Text(StepText.duration(elapsed))
                            .font(.ui(size: 11, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.green)
                    }
                }
                .padding(.horizontal, ui(16))
                .padding(.vertical, 8)
                .background(Color.green.opacity(0.08))
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
    }

    private func occurrences(of needle: String, in haystack: String) -> Int {
        let q = needle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return 0 }
        let h = haystack.lowercased()
        var count = 0
        var start = h.startIndex
        while let range = h.range(of: q, range: start..<h.endIndex) {
            count += 1
            start = range.upperBound
        }
        return count
    }
}

