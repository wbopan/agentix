import AgentixCore
import SwiftUI

/// Native Runtime > Usage view: account quota tiles + agent metered-cost breakdown by engine.
struct RuntimeUsageView: View {
    @Environment(Nav.self) private var nav
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Bindable var store: RuntimeStore

    private let maxVisibleAgents = 12
    private var compact: Bool { sizeClass == .compact }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            RuntimeRefreshNotice(date: store.usageFetched, error: store.usageError) {
                await store.loadUsage(api: model.api)
            }
            accountsSection
            RuntimeRefreshNotice(date: store.agentsFetched[store.usageDays], error: store.agentUsageErrors[store.usageDays]) {
                await store.loadUsage(api: model.api)
            }
            agentsSection
        }
    }

    // MARK: - Accounts

    private var accountsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Accounts").font(.subheadline.weight(.semibold))
                Spacer()
                if store.usage?.accounts.contains(where: { account in
                    account.windows.contains { RuntimeFormat.pace($0, at: account.updated ?? 0) != nil }
                }) == true {
                    HStack(spacing: 4) {
                        Capsule().fill(Color.primary).frame(width: 2, height: 10)
                        Text("Time left in window").font(.caption)
                    }
                }
            }
            .foregroundStyle(Color.ink2)
            .padding(.horizontal, 4)

            if let usage = store.usage {
                if usage.accounts.isEmpty {
                    RuntimeMetricTile(name: "Accounts", primary: "", secondary: "No accounts")
                } else {
                    let columns = [GridItem(.adaptive(minimum: compact ? 175 : 224), spacing: 12)]
                    LazyVGrid(columns: columns, spacing: compact ? 10 : 12) {
                        ForEach(usage.accounts) { account in
                            accountTile(account)
                        }
                    }
                }
            } else if let err = store.usageError {
                RuntimeMetricTile(name: "Accounts", primary: "", secondary: err)
            } else {
                RuntimeLoadingState()
            }
        }
    }

    private func accountTile(_ snapshot: RuntimeUsageSnapshot.Account) -> some View {
        let account = snapshot.account
        let windows = snapshot.windows
        let time = snapshot.updated ?? (account.stale == true ? nil : store.usageFetched?.timeIntervalSince1970)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(account.name).font(.subheadline.weight(.semibold))
                if let plan = account.plan, !plan.isEmpty {
                    Spacer(minLength: 4)
                    Text(plan).font(.caption).foregroundStyle(Color.ink2)
                }
            }
            if let error = account.error, !error.isEmpty {
                DisclosureGroup("Quota unavailable") {
                    Text(verbatim: error).textSelection(.enabled)
                }
                .font(.caption)
            } else if windows.isEmpty {
                Text("No limits").font(.caption).foregroundStyle(Color.ink2)
            }
            ForEach(Array(windows.enumerated()), id: \.offset) { index, limit in
                let remaining = max(0, min(1, limit.remaining))
                let pace = time.flatMap { RuntimeFormat.pace(limit, at: $0) }
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(limit.title).font(.caption).foregroundStyle(Color.ink2)
                        Spacer(minLength: 3)
                        Text("\(RuntimeFormat.share(remaining)) left")
                            .font(index == 0 ? .subheadline.weight(.semibold) : .caption)
                            .monospacedDigit().fixedSize()
                    }
                    RuntimeProgressBar(fraction: remaining, tint: RuntimeFormat.quotaTint(remaining))
                        .overlay {
                            if let pace {
                                GeometryReader { geo in
                                    Capsule().fill(Color.primary)
                                        .frame(width: 2, height: geo.size.height + 4)
                                        .offset(x: max(0, (geo.size.width - 2) * pace), y: -2)
                                }
                            }
                        }
                        .help(pace.map { "\(RuntimeFormat.share($0)) of the window remaining" } ?? limit.title)
                        .accessibilityLabel("Time remaining")
                        .accessibilityValue(pace.map { RuntimeFormat.share($0) } ?? "")
                        .accessibilityHidden(pace == nil)
                    if let reset = limit.reset, reset > 0 {
                        Text(RuntimeFormat.resetWords(reset)).font(.caption).foregroundStyle(Color.ink2)
                    }
                }
            }
            if let updated = snapshot.updated, updated > 0 {
                let stamp = Date(timeIntervalSince1970: updated).formatted(date: .abbreviated, time: .shortened)
                Text(account.stale == true ? "Cached \(stamp)" : "Updated \(stamp)")
                    .foregroundStyle(Color.ink2).font(.caption)
            } else if account.stale == true {
                Text("Cached quota").font(.caption).foregroundStyle(Color.ink2)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
    }

    // MARK: - Agents

    private var agentsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Agents")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.ink2)
                Spacer()
                Picker("Range", selection: $store.usageDays) {
                    Text("Today").tag(1)
                    Text("7 Days").tag(7)
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .frame(maxWidth: 180)
                .onChange(of: store.usageDays) { _, _ in
                    Task { await store.loadUsage(api: model.api) }
                }
            }
            .padding(.horizontal, 4)

            if let rows = store.agentUsage[store.usageDays] {
                let positive = rows.filter { $0.cost > 0 }.sorted { $0.cost > $1.cost }
                let total = positive.reduce(0) { $0 + $1.cost }
                if total <= 0 {
                    emptyAgentCard("No usage")
                } else {
                    engineSplitBar(positive, total: total)
                    agentTableCard(positive, total: total)
                }
            } else if let err = store.agentUsageErrors[store.usageDays] {
                emptyAgentCard(err, isError: true)
            } else {
                RuntimeLoadingState()
            }
        }
    }

    private func emptyAgentCard(_ text: String, isError: Bool = false) -> some View {
        HStack {
            Text(text)
                .font(.subheadline)
                .foregroundStyle(isError ? Color.red : Color(.tertiaryLabel))
            Spacer()
        }
        .padding(14)
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 1)
        )
    }

    private func engineSplitBar(_ list: [RuntimeAgentUsage], total: Double) -> some View {
        var byEngine: [String: Double] = [:]
        for item in list {
            let key = item.engine ?? "other"
            byEngine[key, default: 0] += item.cost
        }
        let segments = byEngine
            .sorted { $0.value > $1.value }
            .map { key, value in
                let meta = RuntimeFormat.engineDisplay(key)
                return RuntimeSplitSegment(
                    id: key,
                    value: value,
                    color: meta.color,
                    label: "\(meta.label) \(RuntimeFormat.share(value / total))"
                )
            }
        return RuntimeStackedSplitBar(parts: segments)
    }

    private func agentTableCard(_ list: [RuntimeAgentUsage], total: Double) -> some View {
        let top = store.showAllAgents ? list : Array(list.prefix(maxVisibleAgents))
        let rest = store.showAllAgents ? [] : Array(list.dropFirst(maxVisibleAgents))
        let maxCost = max(0.0001, top.first?.cost ?? 1)
        let restCost = rest.reduce(0) { $0 + $1.cost }
        let restLabel = "\(rest.count) other \(rest.count == 1 ? "agent" : "agents")"

        return VStack(spacing: 0) {
            if !compact {
                HStack(spacing: 12) {
                    Text("Agent").frame(maxWidth: .infinity, alignment: .leading)
                    Text("Share").frame(width: 170, alignment: .leading)
                    Text("Plugin calls").frame(width: 120, alignment: .trailing)
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(Color.ink2)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                RuntimeHairline(leadingInset: 0)
            }

            ForEach(Array(top.enumerated()), id: \.element.id) { idx, agent in
                if idx > 0 { RuntimeHairline() }
                let linked = !agent.id.hasPrefix("other:") && model.summary(agent.id) != nil
                Button {
                    if linked { nav.open(agent.id) }
                } label: {
                    Group {
                        if compact {
                            compactAgentRow(agent, total: total, maxCost: maxCost)
                        } else {
                            wideAgentRow(agent, total: total, maxCost: maxCost)
                        }
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(!linked)
            }

            if !rest.isEmpty {
                RuntimeHairline()
                Button {
                    withAnimation(reduceMotion ? nil : Motion.fold) { store.showAllAgents = true }
                } label: {
                    HStack(spacing: 12) {
                        Text(restLabel)
                            .font(.subheadline)
                            .foregroundStyle(Color.ink2)
                        Spacer()
                        Text(RuntimeFormat.share(restCost / total))
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(Color.ink2)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 1)
        )
    }

    private func compactAgentRow(_ agent: RuntimeAgentUsage, total: Double, maxCost: Double) -> some View {
        let meta = RuntimeFormat.engineDisplay(agent.engine)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                if model.summary(agent.id) != nil {
                    AgentIcon(look: model.look(of: agent.id), size: 22, state: model.agentState(agent.id) ?? .idle)
                } else {
                    Image(systemName: "bubble.left.and.bubble.right").foregroundStyle(Color.ink2)
                }
                Text(agent.displayName)
                    .font(.subheadline)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer()
                Text(RuntimeFormat.share(agent.cost / total))
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(Color.ink2)
            }
            RuntimeProgressBar(fraction: max(0.01, agent.cost / maxCost), tint: meta.color, height: 4)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func wideAgentRow(_ agent: RuntimeAgentUsage, total: Double, maxCost: Double) -> some View {
        let meta = RuntimeFormat.engineDisplay(agent.engine)
        return HStack(spacing: 12) {
            HStack(spacing: 8) {
                if model.summary(agent.id) != nil {
                    AgentIcon(look: model.look(of: agent.id), size: 22, state: model.agentState(agent.id) ?? .idle)
                } else {
                    Image(systemName: "bubble.left.and.bubble.right").foregroundStyle(Color.ink2)
                }
                Text(agent.displayName)
                    .font(.subheadline)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                RuntimeProgressBar(fraction: max(0.01, agent.cost / maxCost), tint: meta.color, height: 5)
                    .frame(width: 110)
                Text(RuntimeFormat.share(agent.cost / total))
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(Color.ink2)
                    .frame(width: 44, alignment: .trailing)
            }
            .frame(width: 170, alignment: .leading)

            HStack(spacing: 6) {
                ForEach(agent.plugins.prefix(3)) { call in
                    let p = store.plugin(named: call.name)
                    RuntimePluginIconView(
                        store: store,
                        name: p?.name ?? call.name,
                        iconKey: p?.iconKey ?? call.name.lowercased(),
                        hasRemoteIcon: p?.icon == true,
                        size: 16
                    )
                }
                if let calls = agent.calls, calls > 0 {
                    Text(calls.formatted())
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(Color.ink2)
                }
            }
            .frame(width: 120, alignment: .trailing)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }
}
