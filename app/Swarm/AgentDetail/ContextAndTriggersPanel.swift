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

    var onRecycle: (() -> Void)?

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
        if sumTokens < c.used { other += c.used - sumTokens }
        let effectiveTotal = max(sumTokens, c.used)
        let denom = max(c.max, effectiveTotal, 1)
        let raw: [(String, String, Int, Double)] = [
            ("messages", "Messages", messages, 0.84),
            ("tools", "Tools", tools, 0.54),
            ("thinking", "Thinking", thinking, 0.34),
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
                if infoLoadFailed, let info, let onRetryInfo {
                    RuntimeRefreshNotice(date: AgentCardInfoCache.timestamp(info.id), error: "Couldn’t refresh usage") {
                        onRetryInfo()
                    }
                }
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
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 125), alignment: .leading)], spacing: 6) {
                    ForEach(buckets) { b in
                        HStack(spacing: 3.5) {
                            Circle()
                                .fill(Color.primary.opacity(b.opacity))
                                .frame(width: 5.5, height: 5.5)
                            Text("\(b.label) \(compact(b.tokens))  \(Int((b.share * 100).rounded()))%")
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
            if nearLimit, let onRecycle {
                Button("Recycle Session", action: onRecycle)
                    .controlSize(.small)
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

            HStack {
                Text("Cache hit")
                Text(cacheHitPercent).fontWeight(.semibold)
            }
            .font(.ui(size: 13)).monospacedDigit()
            HStack(spacing: 12) {
                Text("\(primary.label) \(primary.value)")
                if info?.timeline72h != nil { Text("72h Spend \(spend72hValue)") }
            }
            .font(.ui(size: 11)).monospacedDigit().foregroundStyle(Color.ink2)
        }
    }
}

// MARK: - Triggers

struct TriggersPanel: View {
    @Environment(Nav.self) private var nav
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let id: String
    let info: SessionInfo?
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    let automations: AutomationStore
    let infoLoadFailed: Bool
    @State private var showAllSubs = false

    var body: some View {
        let triggers = automations.visible(in: model)
        let bgTasks = model.details[id]?.state.backgroundTasks ?? []
        let wakes = info?.triggers?.scheduledWakes ?? []
        let subs = info?.triggers?.subscriptions ?? []
        let visibleSubs = showAllSubs ? subs : Array(subs.prefix(3))
        let hiddenSubCount = max(0, subs.count - visibleSubs.count)
        let loaded = automations.fetched != nil && automations.failure == nil && info != nil && !infoLoadFailed
        let isEmpty = loaded && bgTasks.isEmpty && wakes.isEmpty && subs.isEmpty && triggers.isEmpty

        let summaryText: String = {
            var parts: [String] = []
            if !triggers.isEmpty { parts.append("\(triggers.count) configured") }
            if !bgTasks.isEmpty { parts.append("\(bgTasks.count) running") }
            if !wakes.isEmpty { parts.append("\(wakes.count) check-in\(wakes.count == 1 ? "" : "s")") }
            if !subs.isEmpty { parts.append("\(subs.count) sub\(subs.count == 1 ? "" : "s")") }
            return isEmpty ? "Quiet" : parts.joined(separator: ", ")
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

            if infoLoadFailed {
                Text(info == nil ? "Check-ins and subscriptions unavailable" : "Check-ins and subscriptions may be out of date")
                    .font(.caption).foregroundStyle(Color.ink2)
            } else if info == nil {
                NativeSpinner(size: 11)
            }
            AutomationRefreshStatus(store: automations)
            if !triggers.isEmpty {
                VStack(spacing: 0) {
                    ForEach(triggers) { item in
                        if item.id != triggers.first?.id { triggerRowDivider }
                        AutomationRow(trigger: item, store: automations, showOwner: false)
                    }
                }
                .background(Color.pillFill, in: .rect(cornerRadius: Corner.block))
                if automations.failure == nil && triggers.contains(where: { $0.pending }) {
                    Button("Refresh") { Task { await automations.load(model, session: id) } }
                        .controlSize(.small)
                        .disabled(automations.busy)
                }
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
        .task(id: "\(id)|\(model.serverGeneration)") { await automations.load(model, session: id) }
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
                    .foregroundStyle(Color.primary)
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
                    dismissAndRun { [nav] in nav.open(conv) }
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
    private static var generation: Int?
    private static var timestamps: [String: Date] = [:]
    static func get(_ id: String, generation gen: Int) -> SessionInfo? {
        if generation != gen { generation = gen; entries.removeAll(); timestamps.removeAll() }
        return entries[id]
    }
    static func timestamp(_ id: String) -> Date? { timestamps[id] }
    static func set(_ info: SessionInfo) {
        if entries.count > 64 { entries.removeAll(keepingCapacity: true); timestamps.removeAll() }
        timestamps[info.id] = .now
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
    let gen = model.serverGeneration
    var loaded = AgentCardInfoCache.get(id, generation: gen) != nil
    var retries = 0
    while !Task.isCancelled && model.serverGeneration == gen {
        do {
            let fresh = try await model.api.info(id)
            guard !Task.isCancelled, model.serverGeneration == gen else { return }
            AgentCardInfoCache.set(fresh)
            onUpdate(fresh)
            loaded = true
            retries = 0
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, model.serverGeneration == gen else { return }
            if !loaded && retries < 3 {
                retries += 1
                let delay: Double = retries == 1 ? 1.0 : (retries == 2 ? 2.0 : 3.5)
                try? await Task.sleep(for: .seconds(delay))
                continue
            }
            onFailure?()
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
