import SwiftUI

private extension RuntimePluginCheck {
    var resultLabel: String { (ok ? "Healthy" : RuntimeFormat.checkFailure(error)).localized }
}

/// Native Runtime > Plugins view: call-ordered plugin table/list with 7-day sparklines, failure
/// share, check strip, inline detail expansion (wide), and pushed detail view (compact).
struct RuntimePluginsView: View {
    @Environment(AppModel.self) private var model
    @Bindable var store: RuntimeStore
    let compact: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            RuntimeRefreshNotice(date: store.pluginsFetched, error: store.pluginsError) {
                await store.loadPlugins(api: model.api)
            }
            if store.checksTotal > 0 {
                ProgressView(value: Double(store.checksDone), total: Double(store.checksTotal)) {
                    Text("Checked \(store.checksDone) of \(store.checksTotal)").font(.caption).monospacedDigit()
                }
            }
            if (store.plugins?.count ?? 0) > 10 || store.onlyActivePlugins {
                Picker("Plugin activity", selection: $store.onlyActivePlugins) {
                    Text("All").tag(false)
                    Text("Used (7 days)").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(maxWidth: 240)
            }
            if store.pluginSearchActive {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(Color.ink2)
                    TextField("Search plugins", text: $store.pluginQuery)
                        .textFieldStyle(.plain)
                        .noAutocapitalization()
                    if !store.pluginQuery.isEmpty {
                        Button {
                            store.pluginQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.paper, in: .rect(cornerRadius: Corner.row))
                .overlay(
                    RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                        .strokeBorder(Color.cardHairline, lineWidth: 1)
                )
            }

            if store.plugins == nil {
                if store.pluginsError == nil { RuntimeLoadingState() }
            } else {
                let list = store.orderedPlugins
                if list.isEmpty {
                    RuntimeEmptyState(title: store.plugins?.isEmpty == true ? "No Plugins" : "No Matching Plugins")
                } else if compact {
                    RuntimeGroupCard(title: "Calls in the Last 7 Days") {
                        ForEach(Array(list.enumerated()), id: \.element.id) { idx, plugin in
                            if idx > 0 { RuntimeHairline(leadingInset: 54) }
                            compactRow(plugin)
                        }
                    }
                } else {
                    wideTable(list)
                }
            }
        }
    }

    private func openPlugin(_ plugin: RuntimePlugin) {
        if compact {
            store.selectedPlugin = plugin.name
            Task { await store.loadPluginDetail(plugin.name, api: model.api) }
            return
        }
        let opening = store.selectedPlugin != plugin.name
        withAnimation(Motion.quick) {
            store.selectedPlugin = opening ? plugin.name : nil
        }
        if opening {
            Task { await store.loadPluginDetail(plugin.name, api: model.api) }
        }
    }

    private func compactRow(_ plugin: RuntimePlugin) -> some View {
        let calls = plugin.isServer ? (plugin.calls ?? 0) : nil
        let subtitle: String = {
            if !plugin.enabled { return "Off" }
            guard let calls else { return "Local" }
            if calls == 0 { return "No calls".localized }
            return "\(calls.formatted()) \(calls == 1 ? "call" : "calls")"
        }()
        return Button {
            openPlugin(plugin)
        } label: {
            HStack(spacing: 12) {
                RuntimePluginIconView(
                    store: store,
                    name: plugin.name,
                    iconKey: plugin.iconKey,
                    hasRemoteIcon: plugin.icon == true,
                    size: 29
                )
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(plugin.display)
                            .font(.body)
                            .foregroundStyle(plugin.enabled ? .primary : Color.ink2)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let calls, calls > 0, let failures = plugin.fails {
                            Text("\(RuntimeFormat.share(Double(failures) / Double(calls))) failed")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(failures > 0 ? Color.red : Color.ink2)
                                .fixedSize()
                        }
                    }
                    HStack(spacing: 9) {
                        Text(subtitle)
                        if plugin.enabled && plugin.isServer {
                            pluginStateBadge(plugin)
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                }
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .opacity(plugin.enabled ? 1 : 0.6)
    }

    private func wideTable(_ list: [RuntimePlugin]) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Text("Plugin").frame(maxWidth: .infinity, alignment: .leading)
                Text("Calls (7 days)").frame(width: 150, alignment: .leading)
                Text("Failed").frame(width: 100, alignment: .leading)
                Text("Checks (24h)").frame(width: 130, alignment: .trailing)
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(Color.ink2)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            RuntimeHairline(leadingInset: 0)

            ForEach(Array(list.enumerated()), id: \.element.id) { idx, plugin in
                if idx > 0 { RuntimeHairline(leadingInset: 0) }
                let open = store.selectedPlugin == plugin.name
                let calls = plugin.isServer ? (plugin.calls ?? 0) : nil
                Button {
                    openPlugin(plugin)
                } label: {
                    HStack(spacing: 12) {
                        HStack(spacing: 10) {
                            RuntimePluginIconView(
                                store: store,
                                name: plugin.name,
                                iconKey: plugin.iconKey,
                                hasRemoteIcon: plugin.icon == true,
                                size: 20
                            )
                            Text(plugin.display)
                                .font(.subheadline)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        HStack(spacing: 8) {
                            if let calls {
                                SparklineBars(daily: plugin.daily ?? [])
                                Text(calls.formatted())
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(Color.ink2)
                            }
                        }
                        .frame(width: 150, alignment: .leading)

                        Group {
                            if let calls, calls > 0 {
                                failReadout(fails: plugin.fails ?? 0, calls: calls)
                            } else {
                                Color.clear.frame(height: 1)
                            }
                        }
                        .frame(width: 100, alignment: .leading)

                        HStack {
                            Spacer(minLength: 0)
                            pluginStateBadge(plugin)
                        }
                        .frame(width: 130, alignment: .trailing)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(open ? Color.accentSoft : Color.clear)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .opacity(plugin.enabled ? 1 : 0.55)

                if open {
                    RuntimePluginDetailCards(store: store, plugin: plugin, compact: false)
                        .padding(14)
                        .background(Color.bubble)
                }
            }
        }
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 1)
        )
    }

    private func failReadout(fails: Int, calls: Int) -> some View {
        let rate = Double(fails) / Double(max(1, calls))
        return HStack(spacing: 6) {
            RuntimeProgressBar(fraction: rate, tint: rate > 0 ? .red : .secondary, height: 4)
                .frame(width: 44)
            Text(RuntimeFormat.share(rate))
                .font(.caption.monospacedDigit())
                .foregroundStyle(Color.ink2)
        }
    }

    @ViewBuilder
    private func pluginStateBadge(_ plugin: RuntimePlugin) -> some View {
        if !plugin.enabled {
            Text("Off").font(.caption).foregroundStyle(Color.ink2)
        } else if !plugin.isServer || !plugin.isCheckable {
            Text("Local").font(.caption).foregroundStyle(Color.ink2)
        } else if store.checkingPlugins.contains(plugin.name) {
            NativeSpinner(size: compact ? 11 : 13).accessibilityLabel("Checking")
        } else if let recent = plugin.recent, !recent.isEmpty {
            if compact, let check = plugin.check {
                Label(check.resultLabel, systemImage: check.ok ? "checkmark.circle" : "exclamationmark.circle")
                    .labelStyle(.titleAndIcon)
                    .foregroundStyle(check.ok ? Color.ink2 : Color.red)
            } else {
                CheckStripView(checks: Array(recent.suffix(24)), slots: 24, mini: true)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(plugin.check?.resultLabel ?? "Recent checks".localized)
                    .help(plugin.check?.resultLabel ?? "Recent checks".localized)
            }
        } else {
            // The latest result can predate the runner's 24-hour check history.
            Text(plugin.check == nil ? "Not checked" : "No checks in 24h")
                .font(.caption).foregroundStyle(Color.ink2)
        }
    }
}

// MARK: - Pushed iPhone Detail View & Shared Detail Cards

struct RuntimePluginDetailView: View {
    @Environment(AppModel.self) private var model
    let store: RuntimeStore
    let pluginName: String

    var body: some View {
        if let plugin = store.plugin(named: pluginName) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 14) {
                    RuntimePluginIconView(
                        store: store,
                        name: plugin.name,
                        iconKey: plugin.iconKey,
                        hasRemoteIcon: plugin.icon == true,
                        size: 52
                    )
                    VStack(alignment: .leading, spacing: 3) {
                        Text(plugin.display)
                            .font(.title3.weight(.semibold))
                        Text([plugin.name, plugin.version].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " "))
                            .font(.caption.monospaced())
                            .foregroundStyle(Color.ink2)
                    }
                    Spacer()
                }
                .padding(.horizontal, 4)

                RuntimePluginDetailCards(store: store, plugin: plugin, compact: true)
            }
        } else {
            RuntimeEmptyState(title: "No Tool Selected")
        }
    }
}

struct RuntimePluginDetailCards: View {
    @Environment(AppModel.self) private var model
    let store: RuntimeStore
    let plugin: RuntimePlugin
    let compact: Bool
    private var detail: RuntimePluginDetail? { store.pluginDetails[plugin.name] }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            let error = store.pluginDetailErrors[plugin.name]
            RuntimeRefreshNotice(date: store.pluginDetailsFetched[plugin.name], error: error) {
                await store.loadPluginDetail(plugin.name, api: model.api)
            }
            statusCard
            if plugin.isServer {
                if detail != nil {
                    toolsCard
                } else if error == nil {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("MCP Tools").font(.subheadline.weight(.semibold))
                        HStack { Spacer(); NativeSpinner(size: 14); Spacer() }.padding(.vertical, 8)
                    }
                    .padding(14)
                    .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
                }
            }
            contentsCard
        }
    }

    private var statusCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !plugin.isServer || !plugin.isCheckable {
                HStack(spacing: 8) {
                    Circle().fill(Color(.tertiaryLabel)).frame(width: 8, height: 8)
                    Text("Local").font(.subheadline.weight(.semibold))
                }
                Text("Runs locally as a command; checks call remote servers only.")
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
            } else {
                let newerList = plugin.check?.isNewer(than: detail?.check) == true
                let ck = newerList ? plugin.check : detail?.check
                let running = store.checkingPlugins.contains(plugin.name)
                let word = plugin.enabled ? ck?.resultLabel ?? "Not checked" : "Off"
                let failed = plugin.enabled && ck?.ok == false
                let checks: [Bool?] = {
                    if !newerList, let list = detail?.checks {
                        return Array(list.suffix(48)).map { $0?.ok }
                    }
                    return Array((plugin.recent ?? []).suffix(48))
                }()

                HStack(spacing: 8) {
                    Image(systemName: failed ? "exclamationmark.circle" : (plugin.enabled && ck?.ok == true ? "checkmark.circle" : "minus.circle"))
                        .foregroundStyle(failed ? Color.red : Color.ink2)
                    Text(word.localized)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(failed ? Color.red : Color.primary)
                    Spacer(minLength: 4)
                    Button {
                        Task { await store.runCheck(plugin.name, api: model.api) }
                    } label: {
                        HStack(spacing: 5) {
                            if running {
                                NativeSpinner(size: 11)
                            } else {
                                Image(systemName: "arrow.clockwise").font(.caption2.weight(.semibold))
                            }
                            Text("Run Check").font(.caption.weight(.medium))
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Color.pillFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .fixedSize()
                    .disabled(running || store.checksTotal > 0)
                }

                if let ts = ck?.ts, ts > 0 {
                    let duration = ck?.secs.map { ", " + RuntimeFormat.secs($0) } ?? ""
                    Text("Last checked \(RuntimeFormat.shortDate(ts))\(duration)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Color.ink2)
                }
                if !checks.isEmpty {
                    CheckStripView(checks: checks, slots: 48, mini: false)
                } else if ck != nil {
                    Text("No checks in 24h").font(.caption).foregroundStyle(Color.ink2)
                }

                if let ck {
                    let msg = (ck.ok ? ck.text : ck.error) ?? ""
                    if !msg.isEmpty {
                        DisclosureGroup(ck.tool ?? "Check details".localized) {
                            Text(verbatim: msg)
                                .font(.caption.monospaced())
                                .foregroundStyle(Color.ink2)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .font(.caption)
                    }
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 1)
        )
    }

    private var toolsCard: some View {
        let tools = detail?.tools ?? []
        let prefix = RuntimeFormat.commonPrefix(tools.map(\.name))

        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("MCP Tools").font(.subheadline.weight(.semibold))
                Spacer()
                Text("Last 7 days").font(.caption).foregroundStyle(Color.ink2)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)

            if tools.isEmpty {
                RuntimeHairline(leadingInset: 0)
                Text("No tools listed yet")
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                    .padding(14)
            } else if compact {
                ForEach(tools) { t in
                    RuntimeHairline(leadingInset: 14)
                    let shortName = String(t.name.dropFirst(prefix.count))
                    let sub: String = {
                        if t.calls > 0 {
                            let ok = Int((Double(t.calls - t.fails) / Double(t.calls) * 100).rounded())
                            return "\(ok)% OK, p95 \(RuntimeFormat.secs(t.p95)), \(RuntimeFormat.kfmt(t.tokens)) tokens"
                        }
                        return t.last != nil ? "Not called in 7 days" : "Never called"
                    }()
                    HStack(spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(shortName)
                                .font(.subheadline.monospaced())
                                .foregroundStyle(t.calls > 0 ? .primary : Color.ink2)
                            Text(sub)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(Color.ink2)
                        }
                        Spacer()
                        if t.calls > 0 {
                            Text(t.calls.formatted())
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(Color.ink2)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                }
            } else {
                RuntimeHairline(leadingInset: 0)
                HStack(spacing: 8) {
                    Text("Tool").frame(maxWidth: .infinity, alignment: .leading)
                    Text("Calls").frame(width: 56, alignment: .trailing)
                    Text("OK").frame(width: 50, alignment: .trailing)
                    Text("p50").frame(width: 60, alignment: .trailing)
                    Text("p95").frame(width: 60, alignment: .trailing)
                    Text("Tokens").frame(width: 64, alignment: .trailing)
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(Color.ink2)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)

                ForEach(tools) { t in
                    RuntimeHairline(leadingInset: 14)
                    let shortName = String(t.name.dropFirst(prefix.count))
                    HStack(spacing: 8) {
                        Text(shortName)
                            .font(.caption.monospaced())
                            .foregroundStyle(t.calls > 0 ? .primary : Color.ink2)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if t.calls > 0 {
                            let ok = Int((Double(t.calls - t.fails) / Double(t.calls) * 100).rounded())
                            Text(t.calls.formatted()).frame(width: 56, alignment: .trailing)
                            Text("\(ok)%").frame(width: 50, alignment: .trailing)
                            Text(RuntimeFormat.secs(t.p50)).frame(width: 60, alignment: .trailing)
                            Text(RuntimeFormat.secs(t.p95)).frame(width: 60, alignment: .trailing)
                            Text(RuntimeFormat.kfmt(t.tokens)).frame(width: 64, alignment: .trailing)
                        } else {
                            Text(t.last != nil ? "Not called in 7 days" : "Never called")
                                .foregroundStyle(Color(.tertiaryLabel))
                                .frame(width: 314, alignment: .trailing)
                        }
                    }
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Color.ink2)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                }
            }
        }
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 1)
        )
    }

    @ViewBuilder
    private var contentsCard: some View {
        let hasServer = plugin.server?.isEmpty == false
        let skills = plugin.skills ?? []
        let clis = plugin.clis ?? []
        let hooks = plugin.hooks ?? []
        if hasServer || !skills.isEmpty || !clis.isEmpty || !hooks.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text("Contents").font(.subheadline.weight(.semibold))
                if let server = plugin.server, !server.isEmpty {
                    contentRow("MCP", value: server)
                }
                if !skills.isEmpty {
                    HStack(alignment: .top, spacing: 12) {
                        Text("Skills")
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                            .frame(width: 52, alignment: .leading)
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(skills) { s in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(s.name).font(.caption.weight(.medium))
                                    if let desc = s.description, !desc.isEmpty {
                                        Text(desc).font(.caption).foregroundStyle(Color.ink2)
                                    }
                                }
                            }
                        }
                    }
                }
                if !clis.isEmpty {
                    contentRow("CLI", value: clis.joined(separator: ", "))
                }
                if !hooks.isEmpty {
                    contentRow("Hooks", value: hooks.joined(separator: ", "))
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                    .strokeBorder(Color.cardHairline, lineWidth: 1)
            )
        }
    }

    private func contentRow(_ key: String, value: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(key.localized)
                .font(.caption)
                .foregroundStyle(Color.ink2)
                .frame(width: 52, alignment: .leading)
            Text(value)
                .font(.caption)
                .foregroundStyle(.primary)
            Spacer(minLength: 0)
        }
    }
}

private struct SparklineBars: View {
    let daily: [Int]

    var body: some View {
        let slice = Array(daily.suffix(7))
        if !slice.isEmpty {
            let maxVal = max(1, slice.max() ?? 1)
            HStack(alignment: .bottom, spacing: 2) {
                ForEach(Array(slice.enumerated()), id: \.offset) { _, val in
                    let h: CGFloat = val > 0 ? max(2, (CGFloat(val) / CGFloat(maxVal) * 16).rounded()) : 1
                    Capsule()
                        .fill(val > 0 ? Color.accentColor : Color(.tertiarySystemFill))
                        .frame(width: 3, height: h)
                }
            }
            .frame(height: 16, alignment: .bottom)
        }
    }
}

private struct CheckStripView: View {
    let checks: [Bool?]
    let slots: Int
    let mini: Bool

    var body: some View {
        let pad = max(0, slots - checks.count)
        HStack(spacing: mini ? 1.5 : 2) {
            ForEach(0..<slots, id: \.self) { i in
                let value: Bool? = i < pad ? nil : checks[i - pad]
                let color: Color = {
                    guard let value else { return Color(.tertiarySystemFill) }
                    return value ? .secondary : .red
                }()
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(color)
                    .frame(width: mini ? 3 : nil, height: mini ? 12 : 16)
                    .frame(maxWidth: mini ? nil : .infinity)
            }
        }
    }
}
