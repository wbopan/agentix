import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Shared Context Breakdown + Triggers Section (Used in iPhone Status & Mac Triggers Popover)

struct ContextAndTriggersPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme

    let id: String
    let info: SessionInfo?
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    @State private var showAllSubs = false

    private struct ContextBucket: Identifiable {
        let id: String
        let label: String
        let tokens: Int
        let share: Double
        let opacity: Double
    }

    private var contextBuckets: [ContextBucket] {
        guard let c = info?.context, c.max > 0 else { return [] }
        var messages = 0, tools = 0, thinking = 0, other = 0
        for g in c.groups where g.tokens > 0 {
            switch g.key ?? "" {
            case "user", "replies": messages += g.tokens
            case "results", "tools": tools += g.tokens
            case "thinking": thinking += g.tokens
            default: other += g.tokens
            }
        }
        if messages + tools + thinking + other == 0, c.used > 0 { messages = c.used }
        let raw: [(String, String, Int, Double)] = [
            ("messages", "Msg", messages, 0.84),
            ("tools", "Tools", tools, 0.54),
            ("thinking", "Think", thinking, 0.34),
            ("other", "Other", other, 0.17),
        ]
        return raw.compactMap { id, label, tok, op in
            guard tok > 0 else { return nil }
            return ContextBucket(id: id, label: label, tokens: tok, share: min(1.0, Double(tok) / Double(c.max)), opacity: op)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ui(16)) {
            contextSection
            triggersSection
        }
    }

    private var contextSection: some View {
        let buckets = contextBuckets
        let used = info?.context.map { compact($0.used) } ?? "–"
        let maxText = info?.context.flatMap { $0.max > 0 ? "/ \(compact($0.max))" : nil }
        let dark = colorScheme == .dark
        let caption = buckets.map { "\($0.label) \(compact($0.tokens))" }.joined(separator: "   ")

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("Context")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(used)
                        .font(.ui(size: 14, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.primary)
                    if let maxText {
                        Text(maxText)
                            .font(.ui(size: 12))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                }
            }
            .padding(.bottom, 7)

            GeometryReader { geo in
                let totalW = geo.size.width
                let gap: CGFloat = 2
                let usableW = max(0, totalW - CGFloat(max(0, buckets.count - 1)) * gap)
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(dark ? 0.08 : 0.055))
                    HStack(spacing: gap) {
                        ForEach(buckets) { b in
                            Rectangle()
                                .fill(Color.primary.opacity(b.opacity))
                                .frame(width: max(2, usableW * b.share))
                        }
                        Spacer(minLength: 0)
                    }
                    .clipShape(Capsule())
                }
            }
            .frame(height: 6.5)

            if !caption.isEmpty {
                Text(caption)
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                    .padding(.top, 7)
            }
        }
    }

    private var triggersSection: some View {
        let bgTasks = model.details[id]?.state.backgroundTasks ?? []
        let wakes = info?.triggers?.scheduledWakes ?? []
        let subs = info?.triggers?.subscriptions ?? []
        let visibleSubs = showAllSubs ? subs : Array(subs.prefix(3))
        let hiddenSubCount = max(0, subs.count - visibleSubs.count)
        let isEmpty = bgTasks.isEmpty && wakes.isEmpty && subs.isEmpty

        let summaryText: String = {
            var parts: [String] = []
            if !bgTasks.isEmpty { parts.append("\(bgTasks.count) running") }
            if !wakes.isEmpty { parts.append("\(wakes.count) check-in\(wakes.count == 1 ? "" : "s")") }
            if !subs.isEmpty { parts.append("\(subs.count) sub\(subs.count == 1 ? "" : "s")") }
            return parts.isEmpty ? "Quiet" : parts.joined(separator: ", ")
        }()

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text("Active & Upcoming")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                Text(summaryText)
                    .font(.ui(size: 11.5))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            }

            if isEmpty {
                HStack(spacing: 10) {
                    triggerIconTile {
                        Image(systemName: "moon")
                            .font(.system(size: ui(11.5), weight: .medium))
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                    VStack(alignment: .leading, spacing: 1.5) {
                        Text("Passive only")
                            .font(.ui(size: 13, weight: .medium))
                            .foregroundStyle(Color.ink2)
                        Text("No scheduled check-ins, subscriptions, or background tasks")
                            .font(.ui(size: 11))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 11)
                .background(Color.pillFill, in: .rect(cornerRadius: Corner.block))
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(bgTasks.enumerated()), id: \.element.id) { idx, task in
                        backgroundTaskRow(task)
                        if idx < bgTasks.count - 1 || !wakes.isEmpty || !subs.isEmpty {
                            triggerRowDivider
                        }
                    }
                    ForEach(Array(wakes.enumerated()), id: \.element.id) { idx, wake in
                        scheduledWakeRow(wake)
                        if idx < wakes.count - 1 || !subs.isEmpty {
                            triggerRowDivider
                        }
                    }
                    ForEach(Array(visibleSubs.enumerated()), id: \.offset) { idx, sub in
                        subscriptionRow(sub)
                        if idx < visibleSubs.count - 1 || hiddenSubCount > 0 || (showAllSubs && subs.count > 3) {
                            triggerRowDivider
                        }
                    }
                    if hiddenSubCount > 0 {
                        Button {
                            withAnimation(Motion.quick) { showAllSubs = true }
                        } label: {
                            HStack(spacing: 10) {
                                triggerIconTile {
                                    Image(systemName: "bell")
                                        .font(.system(size: ui(11), weight: .medium))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                }
                                VStack(alignment: .leading, spacing: 1) {
                                    Text("+\(hiddenSubCount) more subscription\(hiddenSubCount == 1 ? "" : "s")")
                                        .font(.ui(size: 12.5, weight: .medium))
                                        .foregroundStyle(Color.ink2)
                                    Text("Show all \(subs.count) channel listeners")
                                        .font(.ui(size: 11))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                }
                                Spacer(minLength: 6)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: ui(10.5), weight: .semibold))
                                    .foregroundStyle(Color(.tertiaryLabel))
                            }
                            .padding(.horizontal, 11)
                            .padding(.vertical, 9)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    } else if showAllSubs && subs.count > 3 {
                        Button {
                            withAnimation(Motion.quick) { showAllSubs = false }
                        } label: {
                            HStack {
                                Spacer(minLength: 0)
                                Text("Show fewer subscriptions")
                                    .font(.ui(size: 11.5, weight: .medium))
                                    .foregroundStyle(Color.ink2)
                                Spacer(minLength: 0)
                            }
                            .padding(.vertical, 8)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .background(Color.pillFill, in: .rect(cornerRadius: Corner.block))
            }
        }
    }

    private var triggerRowDivider: some View {
        Rectangle()
            .fill(Color.cardHairline)
            .frame(height: 0.5)
            .padding(.leading, 45)
    }

    private func triggerIconTile<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .frame(width: 24, height: 24)
            .background(Color.paper, in: .rect(cornerRadius: Corner.row))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                    .strokeBorder(Color.cardHairline, lineWidth: 0.5)
            )
    }

    @ViewBuilder
    private func backgroundTaskRow(_ task: BackgroundTask) -> some View {
        let elapsed: String? = task.since.map { StepText.span(max(1, Date().timeIntervalSince1970 - $0)) }
        let kind = (task.kind ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let subtitle = kind.isEmpty ? "Background task" : "Background \(kind)"
        let row = HStack(spacing: 10) {
            triggerIconTile { NativeSpinner(size: 11.5) }
            VStack(alignment: .leading, spacing: 1.5) {
                Text(task.title.isEmpty ? "Background task" : task.title)
                    .font(.ui(size: 12.5, weight: .medium))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.ui(size: 11))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            if let elapsed {
                Text(elapsed)
                    .font(.ui(size: 12, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.green)
            }
            if task.conversation != nil {
                Image(systemName: "chevron.right")
                    .font(.system(size: ui(10), weight: .semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .contentShape(.rect)

        if let conv = task.conversation, !conv.isEmpty {
            Button {
                if let dismissAndRun {
                    dismissAndRun { NotificationCenter.default.post(name: .openConversationFromDetail, object: conv) }
                }
            } label: { row }
            .buttonStyle(.plain)
        } else {
            row
        }
    }

    private func scheduledWakeRow(_ wake: SessionInfo.Triggers.ScheduledWake) -> some View {
        let title = wake.title.isEmpty ? "Scheduled check-in" : wake.title
        let sub: String = wake.selfWake
            ? (wake.channel.isEmpty ? "Self check-in" : "Check-in in #\(wake.channel)")
            : "Check-in from @\(wake.sender)"
        return HStack(spacing: 10) {
            triggerIconTile {
                Image(systemName: "clock")
                    .font(.system(size: ui(11.5), weight: .medium))
                    .foregroundStyle(Color.ink2)
            }
            VStack(alignment: .leading, spacing: 1.5) {
                Text(title)
                    .font(.ui(size: 12.5, weight: .medium))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                model.agentText(sub, size: 11)
                    .font(.ui(size: 11))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                    .agentSpans()
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .trailing, spacing: 1) {
                Text(clockHM(wake.at))
                    .font(.ui(size: 12, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
                Text(relativeCountdown(wake.at))
                    .font(.ui(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            .fixedSize()
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
    }

    private func subscriptionRow(_ sub: SessionInfo.Triggers.Subscription) -> some View {
        let channelLabel = sub.channel == "*" ? "All channels" : "#\(sub.channel)"
        let filterText = sub.sender.isEmpty ? "all posts" : "from @\(sub.sender)"
        return HStack(spacing: 10) {
            triggerIconTile {
                Image(systemName: "bell")
                    .font(.system(size: ui(11.5), weight: .medium))
                    .foregroundStyle(Color.ink2)
            }
            VStack(alignment: .leading, spacing: 1.5) {
                HStack(spacing: 5) {
                    Text(channelLabel)
                        .font(.ui(size: 12.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                    model.agentText(filterText, size: 12)
                        .font(.ui(size: 12))
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                        .agentSpans()
                }
                Text(sub.once ? "One-shot subscription" : "Persistent subscription")
                    .font(.ui(size: 11))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            Text(sub.once ? "Once" : "Always")
                .font(.ui(size: 10.5, weight: .medium))
                .foregroundStyle(Color.ink2)
                .padding(.horizontal, 7.5)
                .padding(.vertical, 2.5)
                .background(Color.paper, in: Capsule())
                .fixedSize()
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
    }
}


// MARK: - Shared Action Dock & Cache Helpers

struct AgentActionDock: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let id: String
    let state: AgentState
    let compact: Bool
    @Binding var copiedID: Bool
    @Binding var recycling: Bool
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)?

    private var agent: AgentFacts { AgentFacts(id: id, model: model) }

    var body: some View {
        if agent.isSubagent {
            HStack(spacing: ui(6)) {
                if let parent = agent.parentConversation {
                    let parentTitle = model.summary(parent).map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Parent"
                    dockButton(title: "Open \(parentTitle)", icon: "arrow.up.left") {
                        runAfterDismiss { nav.openInMain(parent) }
                    }
                }
                if let copied = agent.copyableBoardID(model) {
                    copyButton(copied)
                }
                if compact { Spacer(minLength: 0) }
            }
        } else {
            let pinned = agent.pinned
            let hasBackgroundTasks = !(model.details[id]?.state.backgroundTasks ?? []).isEmpty
            let canRecycle = agent.boardID(model) != nil && !state.isBusy && !hasBackgroundTasks && !recycling
            HStack(spacing: ui(6)) {
                if id != model.homeSessionID {
                    dockButton(title: pinned ? "Unpin" : "Pin", icon: pinned ? "pin.slash" : "pin") {
                        let targetID = id
                        Task { await model.togglePin(targetID, pinned: pinned) }
                    }
                }
                if agent.boardID(model) != nil {
                    dockButton(title: "Recycle", icon: "arrow.2.circlepath", spinning: recycling, disabled: !canRecycle) {
                        let targetID = id
                        recycling = true
                        Task {
                            defer { recycling = false }
                            await model.recycle(targetID)
                            if let dismissAndRun, model.summary(targetID) == nil || nav.active != targetID {
                                dismissAndRun {}
                            }
                        }
                    }
                }
                if let copied = agent.copyableBoardID(model) {
                    copyButton(copied)
                }
                if compact { Spacer(minLength: 0) }
                if id != model.homeSessionID {
                    dockButton(title: Cmd.archive.title, icon: Cmd.archive.symbol, destructive: true) {
                        let targetID = id
                        runAfterDismiss { nav.archive(targetID, model: model) }
                    }
                }
            }
        }
    }

    private func copyButton(_ copied: String) -> some View {
        dockButton(title: copiedID ? "Copied" : "Copy ID", icon: copiedID ? "checkmark" : "doc.on.doc") {
            Pasteboard.string = copied
            withAnimation(Motion.quick) { copiedID = true }
            Task {
                try? await Task.sleep(for: .milliseconds(1200))
                await MainActor.run { withAnimation(Motion.quick) { copiedID = false } }
            }
        }
    }

    private func dockButton(
        title: String,
        icon: String,
        spinning: Bool = false,
        destructive: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: ui(4.5)) {
                if spinning {
                    NativeSpinner(size: ui(11))
                        .frame(width: ui(11.5), height: ui(11.5))
                } else {
                    Image(systemName: icon)
                        .font(.system(size: ui(11), weight: .medium))
                        .foregroundStyle(destructive ? Color.red.opacity(0.88) : Color.ink2)
                }
                Text(title)
                    .font(.ui(size: 11.5, weight: .medium))
                    .foregroundStyle(destructive ? Color.red : Color.primary)
                    .lineLimit(1)
            }
            .padding(.horizontal, ui(9.5))
            .frame(height: compact ? 34 : ui(28))
        }
        .buttonStyle(CardCapsuleButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
    }

    private func runAfterDismiss(_ action: @escaping @MainActor () -> Void) {
        if let dismissAndRun { dismissAndRun(action) } else { action() }
    }
}

@MainActor
enum AgentCardInfoCache {
    private static var entries: [String: SessionInfo] = [:]
    static func get(_ id: String) -> SessionInfo? { entries[id] }
    static func set(_ info: SessionInfo) {
        if entries.count > 64 { entries.removeAll(keepingCapacity: true) }
        entries[info.id] = info
    }
}

@MainActor
func loadInfo(
    id: String,
    isBusy: Bool,
    model: AppModel,
    onUpdate: @escaping (SessionInfo) -> Void,
    onFailure: (() -> Void)? = nil
) async {
    var loaded = AgentCardInfoCache.get(id) != nil
    var retries = 0
    while !Task.isCancelled {
        do {
            let fresh = try await model.api.info(id)
            guard !Task.isCancelled else { return }
            AgentCardInfoCache.set(fresh)
            onUpdate(fresh)
            loaded = true
            retries = 0
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            if !loaded && retries < 3 {
                retries += 1
                let delay: Double = retries == 1 ? 1.0 : (retries == 2 ? 2.0 : 3.5)
                try? await Task.sleep(for: .seconds(delay))
                continue
            }
            if !loaded {
                onFailure?()
            }
        }
        guard isBusy, !Task.isCancelled else { return }
        try? await Task.sleep(for: .seconds(30))
    }
}

func formattedCostHeadline(_ info: SessionInfo?) -> (amount: String, window: String) {
    if let t72 = info?.timeline72h { return (money(t72.spend24h, estimated: t72.estimated), "24h") }
    if let c48 = info?.cost48h { return (money(c48.total, estimated: c48.estimated), "48h") }
    if let c = info?.cost { return (money(c.total, estimated: c.estimated), "Total") }
    return ("–", "24h")
}

func formattedCacheHit(_ info: SessionInfo?) -> String? {
    if let hit = info?.timeline72h?.cacheHit24h { return "\(Int((hit * 100).rounded()))% cached" }
    if let hit = info?.cost48h?.cacheHit { return "\(Int((hit * 100).rounded()))% cached" }
    if let t = info?.tokens, t.input + t.cached > 0 {
        return "\(Int((Double(t.cached) / Double(t.input + t.cached) * 100).rounded()))% cached"
    }
    return nil
}

func formattedModelName(info: SessionInfo?, fallback: String?) -> String? {
    let raw = info?.modelName ?? info?.model ?? fallback
    guard let raw, !raw.isEmpty else { return nil }
    if let open = raw.firstIndex(of: "("), raw.count > 24 {
        return raw[..<open].trimmingCharacters(in: .whitespaces)
    }
    return raw
}

func clockHM(_ ts: Double) -> String {
    let f = DateFormatter()
    f.dateFormat = "HH:mm"
    return f.string(from: Date(timeIntervalSince1970: ts))
}

func clockHMS(_ ts: Double) -> String {
    let f = DateFormatter()
    f.dateFormat = "HH:mm:ss"
    return f.string(from: Date(timeIntervalSince1970: ts))
}

func relativeCountdown(_ ts: Double) -> String {
    let mins = Int(((ts - Date().timeIntervalSince1970) / 60).rounded())
    if mins <= 0 { return "due now" }
    if mins < 60 { return "in \(mins)m" }
    let h = mins / 60
    let m = mins % 60
    if h < 18 { return m > 0 ? "in \(h)h \(m)m" : "in \(h)h" }
    if Calendar.current.isDateInTomorrow(Date(timeIntervalSince1970: ts)) { return "tomorrow" }
    let f = DateFormatter()
    f.dateFormat = "MMM d"
    return f.string(from: Date(timeIntervalSince1970: ts))
}

struct DownTriangle: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: rect.minX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        p.closeSubpath()
        return p
    }
}

struct CardCapsuleButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed || hovering ? Color.pillPressedFill : Color.pillFill, in: Capsule())
            .contentShape(Capsule())
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1)
            .animation(reduceMotion ? nil : Motion.press, value: configuration.isPressed)
            .animation(Motion.quick, value: hovering)
            .onHover { hovering = $0 }
    }
}

