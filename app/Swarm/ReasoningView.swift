import AgentixCore
import Charts
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// A turn opened from its live area or its time and steps button.
struct ReasoningTurn: Identifiable, Hashable { let id: String }

/// A step's icon: an MCP plugin's own app icon ("plugin:calendar", bundled in Web/plugins) or a
/// Material Symbol.
struct ToolIcon: View {
    let name: String
    var size: CGFloat = 20

    var body: some View {
        if name.hasPrefix("plugin:"), let image = Self.plugin(String(name.dropFirst(7))) {
            Image(platformImage: image)
                .resizable()
                .interpolation(.high)
                .frame(width: size, height: size)
                .clipShape(.rect(cornerRadius: Corner.icon(size)))
                .accessibilityHidden(true)
        } else {
            Sym(name.hasPrefix("plugin:") ? "extension" : name, size: size)
        }
    }

    private static var cache: [String: PlatformImage] = [:]
    static func plugin(_ key: String) -> PlatformImage? {
        if let hit = cache[key] { return hit }
        guard let url = Bundle.main.url(forResource: key, withExtension: "png", subdirectory: "Web/plugins"),
              let image = PlatformImage(contentsOfFile: url.path) else { return nil }
        cache[key] = image
        return image
    }
}

/// Every step of one turn, in order: thinking in full, each tool call as a row that opens its
/// details, what the agent said along the way. Follows the conversation live while the turn runs.
struct ReasoningView: View {
    @Environment(AppModel.self) private var model
    let fromID: String
    let sessionID: String

    private var detail: SessionDetail? { model.details[sessionID] }
    @State private var stats: TurnStats?

    /// The turn: from its first item up to the next message from you (or a delivered message).
    private var items: [Item] {
        guard let all = detail?.items, let start = all.firstIndex(where: { $0.id == fromID }) else { return [] }
        var out: [Item] = []
        for item in all[start...] {
            if !out.isEmpty, item.kind == "user" || item.kind == "inbox" || item.kind == "wake" || (item.kind == "event" && item.event != "compacted") { break }
            out.append(item)
        }
        return out
    }

    private var running: Bool {
        guard let detail, detail.state.working, let last = items.last else { return false }
        // Only the newest turn can still be running.
        guard let after = detail.items.firstIndex(where: { $0.id == last.id }) else { return false }
        return !detail.items[(after + 1)...].contains { $0.kind == "user" || $0.kind == "inbox" || $0.kind == "wake" || ($0.kind == "event" && $0.event != "compacted") }
    }

    private var subtitle: String {
        let list = items
        let steps = list.filter(\.isStep).count
        let times = list.compactMap(\.ts).filter { $0 > 0 }
        var parts: [String] = []
        if let lo = times.min(), let hi = times.max(), hi - lo >= 1 {
            parts.append((running ? "Working for " : "Worked for ") + StepText.span(hi - lo))
        } else if running {
            parts.append("Working")
        }
        parts.append("\(steps) step\(steps == 1 ? "" : "s")")
        return parts.joined(separator: ", ")
    }

    private enum Tab: String, CaseIterable { case steps = "Steps", stats = "Stats" }
    @State private var tab: Tab = .steps

    var body: some View {
        Group {
            switch tab {
            case .steps: stepsList
            case .stats: statsPage
            }
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            Picker("View", selection: $tab) {
                ForEach(Tab.allCases, id: \.self) { Text($0.rawValue.localized).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
        }
        .background(Color.paper)
        .task(id: running) { await loadStats() }
        .navigationTitle("Reasoning")
        .navigationSubtitle(subtitle)
        .inlineNavigationTitle()
        .closeButton()
        .navigationDestination(for: Item.self) { item in
            StepDetail(item: item, sessionID: sessionID, showCloseButton: false)
                .environment(model)
        }
    }

    private var stepsList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(items) { item in
                        row(item)
                            .id(item.id)
                        if item.id != items.last?.id { Divider().opacity(0.5) }
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onAppear {
                if running, let id = items.last?.id { proxy.scrollTo(id, anchor: .bottom) }
            }
            .onChange(of: items.last?.id) { _, id in
                guard running, let id else { return }
                withAnimation(Motion.quick) { proxy.scrollTo(id, anchor: .bottom) }
            }
        }
    }

    @ViewBuilder
    private var statsPage: some View {
        if let stats {
            ScrollView {
                TurnStatsView(stats: stats)
                    .padding(.horizontal, 20)
                    .padding(.bottom, 20)
            }
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// The turn's step in agy's conversation: item ids are "s<step>..." for what came from its file.
    private var step: Int? {
        for item in items {
            guard item.id.hasPrefix("s") else { continue }
            if let n = Int(item.id.dropFirst().prefix(while: \.isNumber)) { return n }
        }
        return nil
    }

    private func loadStats() async {
        guard let step else { return }
        stats = try? await model.api.turn(sessionID, step: step)
    }

    @ViewBuilder
    private func row(_ item: Item) -> some View {
        switch item.kind {
        case "thought":
            NavigationLink(value: item) {
                HStack(alignment: .top, spacing: 10) {
                    Sym("lightbulb", size: 18).foregroundStyle(Color.ink2).frame(width: 20, height: 20)
                    MarkdownText(text: item.body, size: 15)
                        .foregroundStyle(Color.ink2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 9)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        case "tool":
            NavigationLink(value: item) { toolRow(item) }.buttonStyle(.plain)
        case "agent":
            HStack(alignment: .top, spacing: 10) {
                Sym("chat_bubble", size: 18).foregroundStyle(Color.ink2).frame(width: 20, height: 20)
                Text(item.body.replacingOccurrences(of: "**", with: ""))
                    .font(.ui(size: 15))
                    .lineLimit(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 9)
        default:
            EmptyView()
        }
    }

    private func toolRow(_ item: Item) -> some View {
        let t = item.tool
        let running = t?.running == true && !StepText.waits(item)
        let act = t?.act.flatMap { $0.count == 2 ? $0[t?.running == true ? 0 : 1] : nil }
        let line = act ?? StepText.line(item, running: t?.running ?? false)
        let detail = act != nil ? (t?.detail ?? "") : ""
        return HStack(alignment: .firstTextBaseline, spacing: 10) {
            ToolIcon(name: StepText.icon(item), size: 18)
                .foregroundStyle(Color.ink2)
                .frame(width: 20, height: 20)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
            // Known agents a tool row names show as their marks and names; unknown @words stay
            // plain text so failed or mistyped tool calls never draw ghost chips.
            Text("\(model.agentText(line, size: 15).fontWeight(.medium))\(model.agentText(detail.isEmpty ? "" : "  " + detail, size: 15).foregroundColor(Color.ink2))")
                .font(.ui(size: 15))
                .lineLimit(2)
                .agentSpans()
                .frame(maxWidth: .infinity, alignment: .leading)
            if running {
                ProgressView().controlSize(.small)
            } else if t?.status == "failed" {
                Image(systemName: "exclamationmark.circle").foregroundStyle(.red).font(.ui(size: 13))
            } else if let s = t?.secs, s >= 1 {
                Text(StepText.span(s)).font(.ui(size: 12)).foregroundStyle(.tertiary).monospacedDigit()
            }
            Image(systemName: "chevron.right").font(.ui(size: 11, weight: .semibold)).foregroundStyle(.tertiary)
        }
        .padding(.vertical, 9)
        .contentShape(.rect)
    }
}

/// A turn's time and its model calls at a glance: one summary card (where the time went, cache hit,
/// speeds, tokens), then two charts with a bar per model call (time, tokens). Selecting a bar shows
/// that call's numbers; the slowest call is selected to begin with.
struct TurnStatsView: View {
    let stats: TurnStats
    @State private var picked: Int?

    private var calls: [TurnStats.Call] { stats.calls }
    private var callTime: [Double] { calls.map { ($0.ttft ?? 0) + ($0.streaming ?? 0) } }
    private var firstTokens: Double { calls.compactMap(\.ttft).reduce(0, +) }
    private var streams: Double { calls.compactMap(\.streaming).reduce(0, +) }

    /// The turn from the message to its last step, or the model calls' time when agy gave no phases.
    private var total: Double {
        let p = stats.phases
        let sum = [p.pending, p.preparing, p.firstToken, p.working].compactMap { $0 }.reduce(0, +)
        return max(sum, firstTokens + streams)
    }

    private var selected: Int {
        if let picked, calls.indices.contains(picked - 1) { return picked }
        return (callTime.indices.max { callTime[$0] < callTime[$1] } ?? 0) + 1
    }

    /// One model's name when every call used it.
    private var model: String? {
        let names = Set(calls.compactMap(\.model))
        return names.count == 1 ? names.first : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            summary.padding(.top, 8)
            if !calls.isEmpty {
                header("Time per call", trailing: model)
                legend([("First token", Self.firstColor), ("Streaming", Self.streamColor)])
                timeChart
                header("Tokens per call")
                legend([("Cached", Self.cachedColor), ("New input", Self.inputColor), ("Output", Self.outputColor)])
                tokenChart
                callCard(selected)
                    .padding(.top, 14)
            }
        }
    }

    // MARK: summary

    private var summary: some View {
        let inputs = calls.map(\.input).reduce(0, +)
        let cached = calls.map(\.cached).reduce(0, +)
        let outputs = calls.map(\.output).reduce(0, +)
        let prefillCalls = calls.filter { $0.prefill != nil }
        let decodeCalls = calls.filter { $0.decode != nil }
        let prefillTime = prefillCalls.compactMap(\.ttft).reduce(0, +)
        let decodeTime = decodeCalls.compactMap(\.streaming).reduce(0, +)
        let prefill = prefillTime > 0 ? Int((Double(prefillCalls.map(\.input).reduce(0, +)) / prefillTime).rounded()) : nil
        let decode = decodeTime > 0 ? Int((Double(decodeCalls.map(\.output).reduce(0, +)) / decodeTime).rounded()) : nil
        let other = max(0, total - firstTokens - streams)
        let last = calls.last
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(StepText.duration(total)).font(.ui(size: 30, weight: .bold))
                Text("\(calls.count) model call\(calls.count == 1 ? "" : "s")")
                    .font(.ui(size: 15, weight: .medium)).foregroundStyle(Color.ink2)
            }
            if total > 0 {
                GeometryReader { geo in
                    HStack(spacing: 0) {
                        let parts = [(firstTokens, Self.firstColor), (streams, Self.streamColor), (other, Self.otherColor)]
                        ForEach(parts.indices, id: \.self) { i in
                            Rectangle().fill(parts[i].1).frame(width: geo.size.width * parts[i].0 / total)
                        }
                    }
                }
                .frame(height: 8)
                .clipShape(.rect(cornerRadius: 2))
                .padding(.top, 10)
                legend([("First token " + StepText.duration(firstTokens), Self.firstColor),
                        ("Streaming " + StepText.duration(streams), Self.streamColor),
                        ("Tools " + StepText.duration(other), Self.otherColor)])
                    .padding(.top, 2)
            }
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 12) {
                GridRow {
                    metric(cached + inputs > 0 ? "\(Int((Double(cached) / Double(cached + inputs) * 100).rounded()))%" : "—", "Cache hit")
                    metric(prefill.map { "\($0)" } ?? "—", "Prefill", unit: prefill == nil ? nil : "tok/s")
                    metric(decode.map { "\($0)" } ?? "—", "Decode", unit: decode == nil ? nil : "tok/s")
                }
                GridRow {
                    metric(compact(inputs), "New input")
                    metric(compact(outputs), "Output")
                    metric(last.map { compact($0.input + $0.cached + $0.output) } ?? "—", "Context")
                }
            }
            .padding(.top, 14)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.bubble, in: .rect(cornerRadius: Corner.card))
    }

    private func metric(_ value: String, _ label: String, unit: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(value).font(.ui(size: 17, weight: .semibold)).monospacedDigit()
                if let unit { Text(unit).font(.ui(size: 11)).foregroundStyle(Color.ink2) }
            }
            Text(label.localized).font(.ui(size: 11)).foregroundStyle(Color.ink2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: charts

    private var timeChart: some View {
        Chart {
            ForEach(Array(calls.enumerated()), id: \.element.id) { n, c in
                BarMark(x: .value("Call", "\(n + 1)"), y: .value("Seconds", c.ttft ?? 0))
                    .foregroundStyle(Self.firstColor)
                BarMark(x: .value("Call", "\(n + 1)"), y: .value("Seconds", c.streaming ?? 0))
                    .foregroundStyle(Self.streamColor)
            }
            RuleMark(x: .value("Call", "\(selected)"))
                .foregroundStyle(Color.ink2.opacity(0.6))
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [2, 2]))
        }
        .chartYAxis {
            AxisMarks(position: .trailing) { v in
                AxisGridLine()
                AxisValueLabel { if let s = v.as(Double.self) { Text(Self.axisTime(s)) } }
            }
        }
        .modifier(CallAxis(count: calls.count, picked: $picked))
        .frame(height: 150)
    }

    private var tokenChart: some View {
        Chart {
            ForEach(Array(calls.enumerated()), id: \.element.id) { n, c in
                BarMark(x: .value("Call", "\(n + 1)"), y: .value("Tokens", c.cached))
                    .foregroundStyle(Self.cachedColor)
                BarMark(x: .value("Call", "\(n + 1)"), y: .value("Tokens", c.input))
                    .foregroundStyle(Self.inputColor)
                BarMark(x: .value("Call", "\(n + 1)"), y: .value("Tokens", c.output))
                    .foregroundStyle(Self.outputColor)
            }
            RuleMark(x: .value("Call", "\(selected)"))
                .foregroundStyle(Color.ink2.opacity(0.6))
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [2, 2]))
        }
        .chartYAxis {
            AxisMarks(position: .trailing) { v in
                AxisGridLine()
                AxisValueLabel { if let n = v.as(Int.self) { Text(compact(n)) } }
            }
        }
        .modifier(CallAxis(count: calls.count, picked: $picked))
        .frame(height: 110)
    }

    private func callCard(_ n: Int) -> some View {
        let c = calls[n - 1]
        var rows: [(String, String)] = []
        if let v = c.ttft { rows.append(("First token", StepText.duration(v))) }
        if let v = c.streaming { rows.append(("Streaming", StepText.duration(v))) }
        rows += [("Input", c.input.formatted()), ("Cached", c.cached.formatted()), ("Output", c.output.formatted())]
        if c.thinking > 0 { rows.append(("Thinking", c.thinking.formatted())) }
        if let v = c.prefill { rows.append(("Prefill", "\(v.formatted()) tok/s")) }
        if let v = c.decode { rows.append(("Decode", "\(v.formatted()) tok/s")) }
        let pairs = stride(from: 0, to: rows.count, by: 2).map { Array(rows[$0..<min($0 + 2, rows.count)]) }
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Model call \(n)").font(.ui(size: 13, weight: .semibold))
                Spacer()
                if model == nil, let m = c.model { Text(m).font(.ui(size: 13)).foregroundStyle(Color.ink2) }
            }
            Grid(horizontalSpacing: 18, verticalSpacing: 5) {
                ForEach(pairs.indices, id: \.self) { i in
                    GridRow {
                        ForEach(0..<2, id: \.self) { j in
                            if j < pairs[i].count {
                                HStack {
                                    Text(pairs[i][j].0.localized).foregroundStyle(Color.ink2)
                                    Spacer(minLength: 4)
                                    Text(pairs[i][j].1).monospacedDigit()
                                }
                            } else {
                                Color.clear.frame(height: 1)
                            }
                        }
                    }
                }
            }
            .font(.ui(size: 13))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(Color.bubble, in: .rect(cornerRadius: Corner.card))
        .animation(nil, value: n)
    }

    private func header(_ title: String, trailing: String? = nil) -> some View {
        HStack {
            Text(title.localized).font(.ui(size: 13, weight: .semibold))
            Spacer()
            if let trailing { Text(trailing).font(.ui(size: 13)).foregroundStyle(Color.ink2).lineLimit(1) }
        }
        .padding(.top, 20)
        .padding(.bottom, 6)
    }

    private func legend(_ items: [(String, Color)]) -> some View {
        HStack(spacing: 12) {
            ForEach(items, id: \.0) { item in
                HStack(spacing: 4) {
                    RoundedRectangle(cornerRadius: 2).fill(item.1).frame(width: 8, height: 8)
                    Text(item.0.localized).lineLimit(1)
                }
            }
        }
        .font(.ui(size: 11))
        .foregroundStyle(Color.ink2)
        .padding(.bottom, 6)
    }

    static let firstColor = Color.blue.opacity(0.4)
    static let streamColor = Color.blue
    static let otherColor = Color(platform: .systemGray4)
    static let cachedColor = Color(platform: .systemGray4)
    static let inputColor = Color.teal
    static let outputColor = Color.green

    static func axisTime(_ s: Double) -> String {
        s >= 60 ? "\(Int(s / 60))m" : "\(Int(s))s"
    }
}

/// The call-number axis both charts share (1, 5, 10,...), and picking a call by touching or
/// pointing at its bar.
private struct CallAxis: ViewModifier {
    let count: Int
    @Binding var picked: Int?
    @State private var raw: String?

    func body(content: Content) -> some View {
        content
            .chartXAxis {
                AxisMarks { v in
                    if let n = v.as(String.self), ticks.contains(n) { AxisValueLabel(n) }
                }
            }
            .chartXSelection(value: $raw)
            .onChange(of: raw) { _, n in
                guard let n, let i = Int(n) else { return }
                picked = min(max(1, i), count)
            }
    }

    private var ticks: Set<String> {
        let step = count <= 12 ? 1 : count <= 30 ? 5 : 10
        return Set(([1] + Array(stride(from: step, through: count, by: step))).map { "\($0)" })
    }
}

extension View {
    /// The system close button (an xmark) at the trailing end of a sheet's navigation bar; Esc
    /// presses it too.
    func closeButton() -> some View { modifier(CloseButton()) }
}

private struct CloseButton: ViewModifier {
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content.toolbar {
#if os(macOS)
            ToolbarItem(placement: .barTrailing) {
                ModalGlassCloseButton { dismiss() }
            }
            .sharedBackgroundVisibility(.hidden)
#else
            ToolbarItem(placement: .barTrailing) {
                Button(role: .close) { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
#endif
        }
    }
}
