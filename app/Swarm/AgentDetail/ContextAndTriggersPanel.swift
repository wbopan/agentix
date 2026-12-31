import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Circular Context Progress Ring Button (Header Entry Point for Context & Usage)

struct ContextRingButton: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let info: SessionInfo?
    var infoLoadFailed: Bool = false
    let action: () -> Void

    private var used: Int { info?.context?.used ?? 0 }
    private var maxCtx: Int { info?.context?.max ?? 0 }
    private var hasDeclaredLimit: Bool { maxCtx > 0 }
    private var fraction: Double {
        TimelineTrackGeometry.contextUtilizationFraction(used: used, max: maxCtx)
    }
    private var percent: Int? {
        TimelineTrackGeometry.contextPercent(used: used, max: maxCtx)
    }
    private var nearLimit: Bool {
        TimelineTrackGeometry.isNearContextLimit(used: used, max: maxCtx, hasDeclaredLimit: hasDeclaredLimit)
    }

    private var ringSize: CGFloat {
#if os(macOS)
        17
#else
        19
#endif
    }

    private var accessibilityText: String {
        if let pct = percent {
            return "Context \(pct)%, \(compact(used)) of \(compact(maxCtx))"
        }
        if used > 0 {
            return "Context \(compact(used)) used"
        }
        if info == nil && infoLoadFailed {
            return "Context and usage unavailable"
        }
        return "Context and usage"
    }

    private var tooltipText: String {
        if let pct = percent {
            return "Context \(compact(used)) / \(compact(maxCtx)) (\(pct)%)"
        }
        if used > 0 {
            return "Context \(compact(used)) used"
        }
        if info == nil && infoLoadFailed {
            return "Usage unavailable"
        }
        return "Context and usage"
    }

    var body: some View {
        let dark = colorScheme == .dark
        let visualTrim = fraction > 0 ? max(0.04, fraction) : 0
        let trackColor = Color.primary.opacity(dark ? 0.16 : 0.11)
        let fillColor = nearLimit ? Color.orange : Color.primary.opacity(dark ? 0.88 : 0.84)

        Button(action: action) {
            ZStack {
                if info == nil && infoLoadFailed {
                    Circle()
                        .stroke(trackColor, style: StrokeStyle(lineWidth: 2.0, dash: [2.5, 2.5]))
                } else {
                    Circle()
                        .stroke(trackColor, lineWidth: 2.3)
                }
                Circle()
                    .trim(from: 0, to: visualTrim)
                    .stroke(fillColor, style: StrokeStyle(lineWidth: 2.3, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .opacity(visualTrim > 0 ? 1 : 0)
            }
            .frame(width: ringSize, height: ringSize)
            .frame(width: ModalMetrics.buttonSize, height: ModalMetrics.buttonSize)
            .glassControl(.circle)
            .overlay {
                if nearLimit {
                    Circle()
                        .strokeBorder(Color.orange.opacity(dark ? 0.34 : 0.28), lineWidth: 1)
                }
            }
        }
        .buttonStyle(.plain)
        .contentShape(.circle)
        .padHoverHighlight()
        .accessibilityLabel(accessibilityText)
        .help(tooltipText)
        .animation(reduceMotion ? nil : Motion.quick, value: visualTrim)
    }
}

// MARK: - On-Demand Context & Usage Panel (Opened from Header Context Ring)

struct ContextUsagePanel: View {
    @Environment(\.colorScheme) private var colorScheme

    let info: SessionInfo?
    var infoLoadFailed: Bool = false
    var onRetryInfo: (() -> Void)? = nil

    private struct ContextBucket: Identifiable {
        let id: String
        let label: String
        let tokens: Int
        let share: Double
        let opacity: Double
    }

    private var contextBuckets: [ContextBucket] {
        guard let c = info?.context else { return [] }
        var messages = 0, tools = 0, thinking = 0, other = 0
        for g in c.groups where g.tokens > 0 {
            switch g.key ?? "" {
            case "user", "replies": messages += g.tokens
            case "results", "tools": tools += g.tokens
            case "thinking": thinking += g.tokens
            default: other += g.tokens
            }
        }
        let sumTokens = messages + tools + thinking + other
        if sumTokens == 0, c.used > 0 { messages = c.used }
        let effectiveTotal = max(sumTokens, c.used)
        let denom = max(c.max, effectiveTotal, 1)
        let raw: [(String, String, Int, Double)] = [
            ("messages", "Msg", messages, 0.84),
            ("tools", "Tools", tools, 0.54),
            ("thinking", "Think", thinking, 0.34),
            ("other", "Other", other, 0.17),
        ]
        return raw.compactMap { id, label, tok, op in
            guard tok > 0 else { return nil }
            return ContextBucket(id: id, label: label, tokens: tok, share: min(1.0, Double(tok) / Double(denom)), opacity: op)
        }
    }

    private var tokenSummary: String? {
        guard let t = info?.tokens ?? info?.cost48h?.tokens else { return nil }
        let totalIn = t.input + t.cached
        guard totalIn > 0 || t.output > 0 else { return nil }
        return "\(compact(totalIn)) in, \(compact(t.output)) out"
    }

    private var primarySpend: (label: String, value: String) {
        if let t72 = info?.timeline72h {
            return ("24h Spend", money(t72.spend24h, estimated: t72.estimated))
        }
        if let c48 = info?.cost48h {
            return ("48h Spend", money(c48.total, estimated: c48.estimated))
        }
        if let c = info?.cost {
            return ("Total Spend", money(c.total, estimated: c.estimated))
        }
        return ("24h Spend", "–")
    }

    private var spend72hValue: String {
        if let t72 = info?.timeline72h {
            return money(t72.spend72h, estimated: t72.estimated)
        }
        return "–"
    }

    private var cacheHitPercent: String {
        if let hit = info?.timeline72h?.cacheHit24h {
            return "\(Int((hit * 100).rounded()))%"
        }
        if let hit = info?.cost48h?.cacheHit {
            return "\(Int((hit * 100).rounded()))%"
        }
        if let t = info?.tokens, t.input + t.cached > 0 {
            return "\(Int((Double(t.cached) / Double(t.input + t.cached) * 100).rounded()))%"
        }
        return "–"
    }

    var body: some View {
        if info == nil {
            HStack(spacing: 8) {
                if infoLoadFailed {
                    Text("Usage details unavailable")
                        .font(.ui(size: 12))
                        .foregroundStyle(Color(.tertiaryLabel))
                    Spacer(minLength: 8)
                    if let onRetryInfo {
                        Button(action: onRetryInfo) {
                            Text("Retry")
                                .font(.ui(size: 11.5, weight: .medium))
                                .foregroundStyle(Color.ink2)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(Color.pillFill, in: .capsule)
                                .hitArea(.capsule)
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    NativeSpinner(size: 11)
                    Text("Loading usage…")
                        .font(.ui(size: 12))
                        .foregroundStyle(Color(.tertiaryLabel))
                    Spacer(minLength: 0)
                }
            }
            .padding(.vertical, 4)
        } else {
            VStack(alignment: .leading, spacing: ui(14)) {
                contextSection
                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(height: 0.5)
                usageSection
            }
        }
    }

    private var contextSection: some View {
        let buckets = contextBuckets
        let used = info?.context?.used ?? 0
        let maxCtx = info?.context?.max ?? 0
        let nearLimit = TimelineTrackGeometry.isNearContextLimit(
            used: used,
            max: maxCtx,
            hasDeclaredLimit: maxCtx > 0
        )
        let usedText = info?.context.map { compact($0.used) } ?? "–"
        let pctText = TimelineTrackGeometry.contextPercent(used: used, max: maxCtx).map { " (\($0)%)" } ?? ""
        let maxText = maxCtx > 0 ? "/ \(compact(maxCtx))\(pctText)" : nil
        let dark = colorScheme == .dark

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("Context")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(usedText)
                        .font(.ui(size: 14, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(nearLimit ? Color.orange : Color.primary)
                    if let maxText {
                        Text(maxText)
                            .font(.ui(size: 12))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                }
            }
            .padding(.bottom, 8)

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
                    .frame(width: totalW, alignment: .leading)
                    .clipShape(Capsule())
                }
            }
            .frame(height: 6.5)

            if !buckets.isEmpty {
                HStack(spacing: 8) {
                    ForEach(buckets) { b in
                        HStack(spacing: 3.5) {
                            Circle()
                                .fill(Color.primary.opacity(b.opacity))
                                .frame(width: 5.5, height: 5.5)
                            Text("\(b.label) \(compact(b.tokens))")
                                .font(.ui(size: 10.5))
                                .monospacedDigit()
                                .foregroundStyle(Color(.tertiaryLabel))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                        }
                    }
                }
                .padding(.top, 8)
            }
        }
    }

    private var usageSection: some View {
        let primary = primarySpend
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text("Usage")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                if let tokenSummary {
                    Text(tokenSummary)
                        .font(.ui(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                }
            }

            HStack(spacing: 8) {
                metricCell(label: primary.label, value: primary.value)
                metricCell(label: "72h Spend", value: spend72hValue)
                metricCell(label: "Cache Hit", value: cacheHitPercent)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Color.pillFill, in: .rect(cornerRadius: Corner.block))
        }
    }

    private func metricCell(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.ui(size: 10.5))
                .foregroundStyle(Color(.tertiaryLabel))
                .lineLimit(1)
            Text(value)
                .font(.ui(size: 13, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(Color.primary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Decoupled Triggers Panel (Active & Upcoming Only)

struct TriggersPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let id: String
    let info: SessionInfo?
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    private struct Trigger: Decodable, Identifiable, Sendable {
        let id: String
        let enabled: Bool
        let text: String?
        let cron: String?
        let timezone: String?
        let at: Double?
        let lastStatus: String?
        let nextRunAt: Double?
        let lastReceivedAt: Double?

        var path: String { text == nil ? "/v1/webhooks/\(id)" : "/v1/routines/\(id)" }
        var expired: Bool { at.map { $0 / 1000 <= Date.now.timeIntervalSince1970 } ?? false }
        var detail: String {
            if text == nil {
                let received = lastReceivedAt.map { "Received " + stamp($0) } ?? "No events yet"
                return received + (lastStatus.map { "\nLast " + $0 } ?? "")
            }
            let schedule = cron.map { $0 + " " + (timezone ?? "UTC") } ?? "Once"
            let next = nextRunAt.map { "\nNext " + stamp($0) } ?? ""
            return schedule + next + (lastStatus.map { "\nLast " + $0 } ?? "")
        }
        private func stamp(_ ms: Double) -> String {
            Date(timeIntervalSince1970: ms / 1000).formatted(date: .abbreviated, time: .shortened)
        }
    }

    private struct Routines: Decodable, Sendable { let routines: [Trigger] }
    private struct Hooks: Decodable, Sendable { let webhooks: [Trigger] }
    @State private var triggers: [Trigger] = []
    @State private var failure: String?
    @State private var busy = false
    @State private var showAllSubs = false

    var body: some View {
        let bgTasks = model.details[id]?.state.backgroundTasks ?? []
        let wakes = info?.triggers?.scheduledWakes ?? []
        let subs = info?.triggers?.subscriptions ?? []
        let visibleSubs = showAllSubs ? subs : Array(subs.prefix(3))
        let hiddenSubCount = max(0, subs.count - visibleSubs.count)
        let isEmpty = bgTasks.isEmpty && wakes.isEmpty && subs.isEmpty && triggers.isEmpty && failure == nil && !busy

        let summaryText: String = {
            var parts: [String] = []
            if !triggers.isEmpty { parts.append("\(triggers.count) configured") }
            if !bgTasks.isEmpty { parts.append("\(bgTasks.count) running") }
            if !wakes.isEmpty { parts.append("\(wakes.count) check-in\(wakes.count == 1 ? "" : "s")") }
            if !subs.isEmpty { parts.append("\(subs.count) sub\(subs.count == 1 ? "" : "s")") }
            return parts.isEmpty ? "Quiet" : parts.joined(separator: ", ")
        }()

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text("Triggers")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                Text(summaryText)
                    .font(.ui(size: 11.5))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            }

            if triggers.contains(where: { $0.lastStatus == "pending" }) && failure == nil {
                Button("Refresh") { Task { await loadTriggers() } }.disabled(busy)
            }
            if let failure {
                Text(failure).font(.caption).foregroundStyle(.secondary)
                Button("Retry") { Task { await loadTriggers() } }
            }
            ForEach(triggers) { trigger in
                triggerRow(trigger).disabled(busy)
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
                            withAnimation(reduceMotion ? nil : Motion.fold) { showAllSubs = true }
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
                            withAnimation(reduceMotion ? nil : Motion.fold) { showAllSubs = false }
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
        .task(id: id) { await loadTriggers() }
    }

    private func triggerRow(_ item: Trigger) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(item.text ?? "Webhook " + String(item.id.prefix(10)))
                .font(.subheadline.weight(.medium)).lineLimit(2)
            Text(item.detail).font(.caption).foregroundStyle(.secondary)
            HStack {
                Toggle(item.enabled ? "Active" : (item.expired ? "Ended" : "Paused"), isOn: Binding(
                    get: { item.enabled },
                    set: { value in
                        Task { await loadTriggers(action: item.path + (value ? "/resume" : "/pause")) }
                    }
                ))
                .toggleStyle(.switch)
                .disabled(!item.enabled && item.expired)
                if item.text != nil {
                    Spacer()
                    Button("Run Now") { Task { await loadTriggers(action: item.path + "/run") } }
                        .disabled(item.lastStatus == "pending")
                }
            }
            .controlSize(.small)
        }
        .padding(12)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.block))
    }

    private func loadTriggers(action: String? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        var query = URLComponents()
        query.queryItems = [URLQueryItem(name: "session", value: id)]
        let suffix = "?" + (query.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
        do {
            if let action { try await model.api.post(action) }
            let schedules: Routines = try await model.api.get("/v1/routines" + suffix)
            let hooks: Hooks = try await model.api.get("/v1/webhooks" + suffix)
            triggers = schedules.routines + hooks.webhooks
            failure = nil
        } catch {
            if !Task.isCancelled { failure = error.localizedDescription }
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

// MARK: - Shared Info Cache & Formatting Helpers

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
