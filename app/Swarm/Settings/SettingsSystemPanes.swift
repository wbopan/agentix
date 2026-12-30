import AgentixCore
import SwiftUI

// MARK: - Group 4: Environment & System (Environment, Network & Services, All Mechanisms)

/// Migrated environment deployment editor (formerly `Runtime > Settings`) plus Host Sandbox & Cleanup.
struct EnvironmentSandboxPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    @State private var newRepoText = ""
    @State private var newSecretText = ""
    @State private var pendingRemoveRepo: String?
    @FocusState private var repoFieldFocused: Bool
    @FocusState private var secretFieldFocused: Bool

    private var store: RuntimeStore { data.runtime }
    private var iconSize: CGFloat { isMac ? 20 : 26 }

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults

        // 1. Host Sandbox & Worktree Cleanup
        SettingsCardSection(title: "Host Sandbox & Disk Cleanup", scope: "Runner host") {
            if let sb = data.config.value?.runtime?.sandbox {
                let choices = sb.selectableChoices
                let isCustom = sb.configured != "auto"
                SettingsControlRow(
                    "Process Sandbox Mode",
                    subtitle: "Active: \(sb.effective). Changes apply on next runner restart.",
                    isModified: isCustom,
                    onReset: { data.saveSandbox(model, choice: "auto") }
                ) {
                    Picker("Process Sandbox Mode", selection: Binding(
                        get: { sb.configured },
                        set: { data.saveSandbox(model, choice: $0) }
                    )) {
                        ForEach(choices, id: \.self) { Text($0).tag($0) }
                    }
                    .frame(maxWidth: isMac ? 150 : nil)
                }
            } else {
                SettingsPolicyDisplayRow(
                    title: "Process Sandbox Mode",
                    subtitle: "Docker-free isolation protecting sibling worktrees and .git metadata",
                    value: SettingsDefaults.sandboxMode,
                    statusLabel: "Server default",
                    isModified: false
                )
            }
            SettingsRowDivider()
            let wtDays = p.effectiveCleanWorktreeDays(defaults: d)
            let wtMod = p.worktreeDays != nil
            SettingsPolicyIntRow(
                title: "Clean Worktree Retention",
                subtitle: "Unified expiry window for clean pushed worktrees (unset keeps 7d / 14d split)",
                value: wtDays,
                presets: [3, 7, 14, 30, 60],
                format: { "\($0)d" },
                isModified: wtMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.worktreeDays = val } },
                onReset: { data.savePolicy(model) { $0.worktreeDays = nil } }
            )
            SettingsRowDivider()
            let depsH = p.effectiveBuildCacheIdleHours(defaults: d)
            let depsMod = p.dependencyHours != nil
                && depsH != (d?.dependencyHours ?? SettingsDefaults.buildCacheIdleHours)
            SettingsPolicyIntRow(
                title: "Idle Build Cache Cleanup",
                subtitle: "Removes node_modules and .venv caches after a worktree sits idle",
                value: depsH,
                presets: [6, 12, 24, 48, 72],
                format: { "\($0)h" },
                isModified: depsMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.dependencyHours = val } },
                onReset: { data.savePolicy(model) { $0.dependencyHours = nil } }
            )
            SettingsRowDivider()
            let diskPct = p.effectiveDiskHighWaterPercent(defaults: d)
            let diskMod = p.diskHighPercent != nil
                && diskPct != (d?.diskHighPercent ?? SettingsDefaults.diskHighWaterPercent)
            SettingsPolicyIntRow(
                title: "High-Water Disk Cleanup",
                subtitle: "Reclaims oldest clean worktrees older than 1 day above threshold",
                value: diskPct,
                presets: [65, 70, 75, 80, 85, 90],
                format: { "\($0)%" },
                isModified: diskMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.diskHighPercent = val } },
                onReset: { data.savePolicy(model) { $0.diskHighPercent = nil } }
            )
            SettingsRowDivider()
            let uploadDays = p.effectiveUploadDays(defaults: d)
            let uploadMod = p.uploadDays != nil
                && uploadDays != (d?.uploadDays ?? SettingsDefaults.uploadDays)
            SettingsPolicyIntRow(
                title: "Temporary Upload Retention",
                subtitle: "Expires uploaded chat media and voice attachments from host staging",
                value: uploadDays,
                presets: [1, 3, 7, 14, 30],
                format: { "\($0)d" },
                isModified: uploadMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.uploadDays = val } },
                onReset: { data.savePolicy(model) { $0.uploadDays = nil } }
            )
        }

        // 2. Machine Deployment (migrated from Runtime > Settings)
        if let env = store.envConfig {
            machineSection(env)
            if !env.accounts.isEmpty { accountsSection(env) }
            reposSection(env)
            if store.plugins != nil { pluginsSection }
            gitSection(env)
            runtimeToolsSection(env)
            secretsSection(env)
        } else if let err = store.envError {
            SettingsCardSection(title: "Machine Deployment", scope: "configs/environment") {
                SettingsPolicyDisplayRow(
                    title: "Environment Unavailable",
                    subtitle: err,
                    value: "Error",
                    statusLabel: "Hub"
                )
            }
        } else {
            SettingsCardSection(title: "Machine Deployment", scope: "configs/environment") {
                SettingsInlineLoadingRow()
            }
        }

        let uploadDays = p.effectiveUploadDays(defaults: d)
        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "env-orphan", name: "Orphan process tree reaping on exit", value: "Active"),
            SettingsGuardItem(id: "env-upload", name: "Temporary uploads auto-expiry", value: "\(uploadDays) days"),
            SettingsGuardItem(id: "env-history", name: "Versioned config history & rollback", value: "50 versions"),
            SettingsGuardItem(id: "env-submod", name: "Worktree auto-heal & submodule init", value: "Active"),
        ])
    }

    private func accountsSection(_ env: RuntimeEnvConfig) -> some View {
        let accounts = env.accounts
        return SettingsCardSection(
            title: "Engine Accounts",
            scope: "\(accounts.count) slot\(accounts.count == 1 ? "" : "s")"
        ) {
            ForEach(Array(accounts.enumerated()), id: \.element.id) { idx, acct in
                if idx > 0 { SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14) }
                let meta = RuntimeFormat.engineDisplay(acct.engine)
                let reported = store.envStatus?.status.secrets?[acct.statusKey]
                let isErr = reported?.state == "error"
                let subtitle = isErr ? RuntimeFormat.secretError(reported?.error) : (acct.email ?? acct.item ?? "")
                HStack(spacing: 10) {
                    SettingsIconSquare(symbol: "sparkles", tint: meta.color, size: iconSize)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(acct.label)
                            .font(isMac ? .subheadline : .body)
                            .foregroundStyle(.primary)
                        if !subtitle.isEmpty {
                            Text(subtitle)
                                .font(.caption)
                                .foregroundStyle(isErr ? .red : Color.ink2)
                        }
                    }
                    Spacer()
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 8 : 2)
            }
        }
    }

    private func machineSection(_ env: RuntimeEnvConfig) -> some View {
        let scopeText: String = {
            if let st = store.envStatus {
                let applied = st.status.appliedVersion ?? 0
                return applied >= env.version ? "Up to date on \(st.machine)" : "Applying v\(env.version) on \(st.machine)"
            }
            return env.version > 0 ? "Version \(env.version)" : "Not configured"
        }()

        return SettingsCardSection(title: "Machine Identity", scope: scopeText) {
            SettingsEditableFieldRow(label: "Machine Name", value: env.field("machine"), symbol: "cpu", tint: .indigo, iconSize: iconSize) { val in
                Task { await store.setField("machine", value: val, api: model.api) }
            }
            SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14)
            SettingsEditableFieldRow(label: "Time Zone", value: env.field("timezone"), symbol: "clock", tint: .orange, iconSize: iconSize) { val in
                Task { await store.setField("timezone", value: val, api: model.api) }
            }
        }
    }

    private func reposSection(_ env: RuntimeEnvConfig) -> some View {
        let repos = env.repos
        return SettingsCardSection(
            title: "Managed Repositories",
            scope: "\(repos.count) repo\(repos.count == 1 ? "" : "s")",
            footer: "Cloned into ~/projects when the environment starts."
        ) {
            ForEach(Array(repos.enumerated()), id: \.element.id) { idx, repo in
                if idx > 0 { SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14) }
                repoRow(repo)
            }
            if !repos.isEmpty { SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14) }
            if store.addingRepo {
                HStack(spacing: 10) {
                    SettingsIconSquare(symbol: "plus", tint: .accentColor, size: iconSize)
                    TextField("github.com/owner/repo", text: $newRepoText)
                        .textFieldStyle(.plain)
                        .noAutocapitalization()
                        .urlKeyboard()
                        .focused($repoFieldFocused)
                        .onSubmit {
                            let val = newRepoText
                            newRepoText = ""
                            Task { await store.addRepo(val, api: model.api) }
                        }
                    Button("Cancel") {
                        newRepoText = ""
                        store.addingRepo = false
                    }
                    .buttonStyle(.plain)
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 9 : 2)
                .onAppear { repoFieldFocused = true }
            } else {
                HStack {
                    Button {
                        newRepoText = ""
                        store.addingRepo = true
                    } label: {
                        HStack(spacing: 10) {
                            SettingsIconSquare(symbol: "plus", tint: .accentColor, size: iconSize)
                            Text("Add Repository")
                                .font(isMac ? .subheadline : .body)
                                .foregroundStyle(Color.accentColor)
                        }
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    if !repos.isEmpty {
                        Button(store.editingRepos ? "Done" : "Edit") {
                            withAnimation(Motion.quick) { store.editingRepos.toggle() }
                        }
                        .buttonStyle(.plain)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color.accentColor)
                    }
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 9 : 2)
            }
        }
        .alert(
            "Remove \(pendingRemoveRepo ?? "")?",
            isPresented: Binding(get: { pendingRemoveRepo != nil }, set: { if !$0 { pendingRemoveRepo = nil } })
        ) {
            Button("Remove", role: .destructive) {
                if let name = pendingRemoveRepo {
                    pendingRemoveRepo = nil
                    Task { await store.removeRepo(named: name, api: model.api) }
                }
            }
            Button("Cancel", role: .cancel) { pendingRemoveRepo = nil }
        } message: {
            if let name = pendingRemoveRepo {
                Text("~/projects/\(name) stays on the machine.")
            }
        }
    }

    private func repoRow(_ repo: RuntimeRepoEntry) -> some View {
        let status = store.envStatus?.status.repos?[repo.name]
        let isErr = status?.state == "error"
        let isCloning = status?.state == "cloning"
        let subtitle: String = {
            guard let status else { return repo.branch ?? "" }
            if isCloning {
                if let prog = status.progress { return "Cloning, \(Int((prog * 100).rounded()))%" }
                return "Cloning"
            }
            if isErr { return RuntimeFormat.cloneError(status.error) }
            if status.state == "missing" { return "Not cloned yet" }
            let branch = repo.branch ?? status.branch ?? "main"
            let wt = status.worktreeCount
            return wt > 0 ? "\(branch), \(wt) \(wt == 1 ? "worktree" : "worktrees")" : branch
        }()

        return HStack(spacing: 10) {
            if store.editingRepos {
                Button {
                    pendingRemoveRepo = repo.name
                } label: {
                    Image(systemName: "minus.circle.fill").foregroundStyle(.red)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove \(repo.name)")
            }
            SettingsIconSquare(symbol: "arrow.triangle.branch", tint: isErr ? .red : .runtimeRepo, size: iconSize)
            VStack(alignment: .leading, spacing: 2) {
                Text(repo.name).font(isMac ? .subheadline : .body).foregroundStyle(.primary)
                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(isErr ? .red : Color.ink2)
                }
            }
            Spacer(minLength: 8)
            if isCloning {
                NativeSpinner(size: 13)
            } else if let head = status?.head, !head.isEmpty {
                Text(String(head.prefix(7)))
                    .font(.caption.monospaced())
                    .foregroundStyle(Color.ink2)
            }
        }
        .padding(.horizontal, isMac ? 14 : 0)
        .padding(.vertical, isMac ? 8 : 2)
    }

    private var pluginsSection: some View {
        let sorted = (store.plugins ?? []).sorted { $0.display.localizedCaseInsensitiveCompare($1.display) == .orderedAscending }
        let enabledCount = sorted.filter(\.enabled).count
        return SettingsCardSection(title: "Plugins", scope: "\(enabledCount) / \(sorted.count) enabled") {
            if isMac {
                let columns = [GridItem(.adaptive(minimum: 220), spacing: 0)]
                LazyVGrid(columns: columns, spacing: 0) {
                    ForEach(sorted) { plugin in
                        pluginRow(plugin)
                    }
                }
                .padding(.vertical, 2)
            } else {
                ForEach(sorted) { plugin in
                    pluginRow(plugin)
                }
            }
        }
    }

    private func pluginRow(_ plugin: RuntimePlugin) -> some View {
        HStack(spacing: 10) {
            RuntimePluginIconView(
                store: store,
                name: plugin.name,
                iconKey: plugin.iconKey,
                hasRemoteIcon: plugin.icon == true,
                size: iconSize
            )
            Text(plugin.display)
                .font(isMac ? .subheadline : .body)
                .foregroundStyle(.primary)
                .lineLimit(1)
            Spacer(minLength: 8)
            Toggle("", isOn: Binding(
                get: { plugin.enabled },
                set: { next in
                    Task { await store.setPluginEnabled(plugin.name, on: next, api: model.api) }
                }
            ))
            .labelsHidden()
            .toggleStyle(.switch)
            .controlSize(isMac ? .small : .regular)
        }
        .padding(.horizontal, isMac ? 14 : 0)
        .padding(.vertical, isMac ? 7 : 2)
    }

    private func gitSection(_ env: RuntimeEnvConfig) -> some View {
        SettingsCardSection(title: "Git Identity", scope: "configs/environment") {
            SettingsEditableFieldRow(label: "Name", value: env.field("git.name"), symbol: "person.fill", tint: .green, iconSize: iconSize) { val in
                Task { await store.setField("git.name", value: val, api: model.api) }
            }
            SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14)
            SettingsEditableFieldRow(label: "Email", value: env.field("git.email"), symbol: "envelope.fill", tint: .green, iconSize: iconSize) { val in
                Task { await store.setField("git.email", value: val, api: model.api) }
            }
        }
    }

    private func runtimeToolsSection(_ env: RuntimeEnvConfig) -> some View {
        let keys = env.runtimeKeys
        return SettingsCardSection(title: "Runtime Tool Versions", scope: "configs/environment") {
            ForEach(Array(keys.enumerated()), id: \.element) { idx, key in
                if idx > 0 { SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14) }
                SettingsEditableFieldRow(
                    label: RuntimeFormat.runtimeToolLabel(key),
                    value: env.field("runtime.\(key)"),
                    symbol: "shippingbox.fill",
                    tint: Color(.systemGray),
                    iconSize: iconSize
                ) { val in
                    Task { await store.setField("runtime.\(key)", value: val, api: model.api) }
                }
            }
        }
    }

    private func secretsSection(_ env: RuntimeEnvConfig) -> some View {
        let secrets = env.secrets
        return SettingsCardSection(
            title: "1Password Secrets",
            scope: "\(secrets.count) item\(secrets.count == 1 ? "" : "s")",
            footer: "Read from 1Password when the environment starts."
        ) {
            ForEach(Array(secrets.enumerated()), id: \.element.id) { idx, sc in
                if idx > 0 { SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14) }
                let reported = store.envStatus?.status.secrets?[sc.statusKey]
                let isErr = reported?.state == "error"
                HStack(spacing: 10) {
                    if store.editingSecrets {
                        Button {
                            Task { await store.removeSecret(at: sc.index, api: model.api) }
                        } label: {
                            Image(systemName: "minus.circle.fill").foregroundStyle(.red)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(sc.item)")
                    }
                    SettingsIconSquare(symbol: "key.fill", tint: .runtimeSecret, size: iconSize)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(sc.item).font(isMac ? .subheadline : .body).foregroundStyle(.primary)
                        if isErr {
                            Text(RuntimeFormat.secretError(reported?.error))
                                .font(.caption)
                                .foregroundStyle(.red)
                        } else if !sc.targetLabel.isEmpty {
                            Text(sc.targetLabel)
                                .font(sc.isMonospacedTarget ? .caption.monospaced() : .caption)
                                .foregroundStyle(Color.ink2)
                        }
                    }
                    Spacer()
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 8 : 2)
            }

            if !secrets.isEmpty || store.editingSecrets {
                SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14)
            }
            if store.editingSecrets {
                HStack(spacing: 10) {
                    SettingsIconSquare(symbol: "plus", tint: .accentColor, size: iconSize)
                    TextField("1Password item", text: $newSecretText)
                        .textFieldStyle(.plain)
                        .noAutocapitalization()
                        .focused($secretFieldFocused)
                        .onSubmit {
                            let val = newSecretText
                            newSecretText = ""
                            Task { await store.addSecret(item: val, api: model.api) }
                        }
                    Button("Done") {
                        newSecretText = ""
                        store.editingSecrets = false
                    }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Color.accentColor)
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 9 : 2)
                .onAppear { secretFieldFocused = true }
            } else {
                HStack {
                    Button {
                        store.editingSecrets = true
                    } label: {
                        Text(secrets.isEmpty ? "Add Secret" : "Edit Secrets")
                            .font(isMac ? .subheadline : .body)
                            .foregroundStyle(Color.accentColor)
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    if let updated = env.updated, updated > 0 {
                        Text("v\(env.version), \(RuntimeFormat.shortDate(updated / 1000))")
                            .font(.caption2)
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 9 : 2)
            }
        }
    }
}

struct NetworkServicesPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    @State private var base = ""
    @State private var token = ""

    private var store: RuntimeStore { data.runtime }
    private var iconSize: CGFloat { isMac ? 20 : 26 }

    var body: some View {
        // 1. Hub Connection
        SettingsCardSection(title: "Hub Connection", scope: "This device only") {
            VStack(alignment: .leading, spacing: 6) {
                Text("Address")
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                TextField("Address", text: $base, axis: .vertical)
                    .noAutocapitalization()
                    .autocorrectionDisabled()
                    .urlKeyboard()
                    .font(.footnote.monospaced())
                    .settingsFieldStyle()
                    .onSubmit(apply)
            }
            .padding(.horizontal, isMac ? 14 : 0)
            .padding(.vertical, isMac ? 9 : 4)

            SettingsRowDivider()

            VStack(alignment: .leading, spacing: 6) {
                Text("Token")
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                SecureField("Token", text: $token)
                    .noAutocapitalization()
                    .autocorrectionDisabled()
                    .settingsFieldStyle()
                    .onSubmit(apply)
            }
            .padding(.horizontal, isMac ? 14 : 0)
            .padding(.vertical, isMac ? 9 : 4)

            SettingsRowDivider()

            HStack {
                Text("Status")
                    .font(isMac ? .subheadline : .body)
                Spacer()
                HStack(spacing: 6) {
                    Circle()
                        .fill(model.connected ? Color.green : Color.orange)
                        .frame(width: 7, height: 7)
                    Text(model.connected ? "Connected" : (model.reconnecting ? "Connecting" : "Not connected"))
                        .font(.subheadline)
                        .foregroundStyle(model.connected ? Color.ink2 : Color.orange)
                }
            }
            .padding(.horizontal, isMac ? 14 : 0)
            .padding(.vertical, isMac ? 9 : 2)

            if let err = model.lastError, !model.connected {
                SettingsRowDivider()
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, isMac ? 14 : 0)
                    .padding(.vertical, isMac ? 8 : 2)
            }

            SettingsRowDivider()

            HStack(spacing: 10) {
                Button("Reconnect") {
                    apply()
                    model.restart(fresh: true)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(isMac ? .small : .regular)

                Button("Reset to Default") {
                    base = API.defaultBase
                    token = API.defaultToken
                    apply()
                }
                .buttonStyle(.bordered)
                .controlSize(isMac ? .small : .regular)
                .disabled(base == API.defaultBase && token == API.defaultToken)

                Spacer()
            }
            .padding(.horizontal, isMac ? 14 : 0)
            .padding(.vertical, isMac ? 9 : 4)
        }
        .onAppear {
            base = model.base
            token = model.token
        }
        .onDisappear(perform: apply)

        // 2. Network Egress & Circuit Breaker
        let outs = store.envConfig?.egressOutbounds ?? []
        let runtimeInfo = data.config.value?.runtime
        SettingsCardSection(title: "Network Egress & Failover", scope: "Two-tier circuit breaker") {
            if outs.isEmpty {
                SettingsPolicyDisplayRow(
                    title: "Outbound Routing",
                    subtitle: "No proxy outbounds declared in environment config",
                    value: "Direct",
                    statusLabel: "Active"
                )
            } else {
                ForEach(Array(outs.enumerated()), id: \.element) { idx, name in
                    if idx > 0 { SettingsRowDivider(leadingInset: isMac ? iconSize + 24 : 14) }
                    let eg = store.envStatus?.status.egress?[name]
                    let active = eg?.active ?? (idx == 0)
                    HStack(spacing: 10) {
                        SettingsIconSquare(symbol: "globe", tint: active ? .accentColor : Color(.systemGray), size: iconSize)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(name).font(isMac ? .subheadline : .body).foregroundStyle(.primary)
                            Text(active ? "In use" : "Standby").font(.caption).foregroundStyle(Color.ink2)
                        }
                        Spacer()
                        if let ms = eg?.ms {
                            Text("\(Int(ms.rounded())) ms")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(Color.ink2)
                        }
                    }
                    .padding(.horizontal, isMac ? 14 : 0)
                    .padding(.vertical, isMac ? 8 : 2)
                }
            }
            if let guardInfo = runtimeInfo?.egressGuard, guardInfo.available {
                SettingsRowDivider()
                let locked = guardInfo.locked == true
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Egress Failover Guard")
                            .font(isMac ? .subheadline : .body)
                            .foregroundStyle(.primary)
                        Text(locked ? "Locked on standby outbound after outage" : "Primary outbound healthy (15s probe / 75s lock)")
                            .font(.caption)
                            .foregroundStyle(locked ? .orange : Color.ink2)
                    }
                    Spacer(minLength: 8)
                    Text(locked ? "Locked" : "Unlocked")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(locked ? .orange : .green)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            (locked ? Color.orange : Color.green).opacity(0.14),
                            in: .rect(cornerRadius: Corner.mark)
                        )
                    Button(data.resettingEgressGuard ? "Resetting..." : "Reset Guard") {
                        data.resetEgressGuard(model)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(isMac ? .small : .regular)
                    .disabled(data.resettingEgressGuard)
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 9 : 4)
            } else {
                SettingsRowDivider()
                SettingsPolicyDisplayRow(
                    title: "Egress Probe & Failover Lock",
                    subtitle: "Tier 1 switches ports on failure; Tier 2 locks standby after outage",
                    value: "15s / 75s",
                    statusLabel: "Built-in"
                )
            }
        }

        // 3. Background Services & Cloud Drive
        let services = store.envConfig?.services ?? []
        let runtimeServices = runtimeInfo?.services ?? []
        let runningByName = Dictionary(runtimeServices.map { ($0.name, $0.running) }, uniquingKeysWith: { _, last in last })
        let drive = store.envConfig?.driveInfo
        let driveMounted = runtimeInfo?.drive?.mounted
        let p = data.policies
        let d = data.policiesDefaults
        let pluginCheckMin = p.effectivePluginCheckMinutes(defaults: d)
        let pluginCheckMod = p.pluginCheckMinutes != nil
            && pluginCheckMin != (d?.pluginCheckMinutes ?? SettingsDefaults.pluginCheckMinutes)

        SettingsCardSection(title: "Background Services & Cloud Drive", scope: "Runner host") {
            if let drive {
                let mountValue = driveMounted.map { $0 ? "Mounted" : "Not mounted" } ?? (drive.enabled ? "Enabled" : "Off")
                SettingsPolicyDisplayRow(
                    title: "Cloud Drive Mount (\(drive.remote))",
                    subtitle: "FUSE mount at \(drive.mount) with 5 GB / 24h VFS cache",
                    value: mountValue,
                    statusLabel: drive.enabled ? "Enabled" : "Disabled"
                )
            } else if let driveMounted {
                SettingsPolicyDisplayRow(
                    title: "Cloud Drive FUSE Mount",
                    subtitle: "Live mount status reported by runner host",
                    value: driveMounted ? "Mounted" : "Not mounted",
                    statusLabel: "Runner"
                )
            } else {
                SettingsPolicyDisplayRow(
                    title: "Cloud Drive FUSE Mount",
                    subtitle: "Mounts configured rclone remote at ~/drive without proxy",
                    value: "Not configured",
                    statusLabel: "configs/environment"
                )
            }
            if !services.isEmpty {
                ForEach(services) { svc in
                    SettingsRowDivider()
                    let live = runningByName[svc.name]
                    let statusText = live.map { $0 ? "Running" : "Stopped" } ?? (svc.enabled ? "Enabled" : "Off")
                    SettingsPolicyDisplayRow(
                        title: svc.name,
                        subtitle: svc.command,
                        value: statusText,
                        statusLabel: svc.enabled ? "Daemon" : "Disabled"
                    )
                }
            } else if !runtimeServices.isEmpty {
                ForEach(runtimeServices) { svc in
                    SettingsRowDivider()
                    SettingsPolicyDisplayRow(
                        title: svc.name,
                        value: svc.running ? "Running" : "Stopped",
                        statusLabel: "Daemon"
                    )
                }
            } else {
                SettingsRowDivider()
                SettingsPolicyDisplayRow(
                    title: "Managed Background Daemons",
                    subtitle: "30s start debounce, 120s offline stop, 5 MB log rotation",
                    value: "No daemons listed",
                    statusLabel: "configs/environment"
                )
            }
            SettingsRowDivider()
            SettingsPolicyIntRow(
                title: "Plugin Canary Probe Interval",
                subtitle: "Interval for read-only MCP plugin health probes (90d telemetry history)",
                value: pluginCheckMin,
                presets: [10, 15, 30, 60, 120],
                format: { "\($0)m" },
                isModified: pluginCheckMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.pluginCheckMinutes = val } },
                onReset: { data.savePolicy(model) { $0.pluginCheckMinutes = nil } }
            )
        }

        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "net-canary", name: "Plugin canary health probe interval", value: "\(pluginCheckMin)m / 90d"),
            SettingsGuardItem(id: "net-r2", name: "R2 state backup & artifacts cap", value: "50 MB cap"),
            SettingsGuardItem(id: "net-mirror", name: "Offline transcript mirror", value: "Active"),
            SettingsGuardItem(id: "net-sse", name: "SSE (boot, seq) incremental resume", value: "45s / 70s"),
            SettingsGuardItem(id: "net-rest", name: "Stalled HTTP/2 REST pool rotation", value: "Auto"),
        ])
    }

    private func apply() {
        let b = base.trimmingCharacters(in: .whitespacesAndNewlines)
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !b.isEmpty, b != model.base { model.base = b }
        if t != model.token { model.token = t }
    }
}

/// All 52 Mechanisms Map + About card (Pane 12).
struct AllMechanismsPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onNavigate: (SettingsPane) -> Void

    @State private var filter: MechanismMapFilter = .all
    @State private var confirmResetLocal = false
    @State private var confirmResetPolicies = false

    private var customCount: Int {
        SettingsCatalog.mechanisms.filter { $0.kind == .configurable }.count
    }

    private var guardCount: Int {
        SettingsCatalog.mechanisms.filter { $0.kind == .builtInGuard }.count
    }

    private var modifiedIDs: Set<String> {
        data.modifiedMechanismIDs(model: model)
    }

    private func matchesFilter(_ item: SettingsMechanism) -> Bool {
        switch filter {
        case .all: true
        case .configurable: item.kind == .configurable
        case .modified: modifiedIDs.contains(item.id)
        case .builtInGuard: item.kind == .builtInGuard
        }
    }

    var body: some View {
        // Filter pills bar
        filterBar

        // Grouped domain cards
        let domains = MechanismDomain.allCases.compactMap { domain -> (MechanismDomain, [SettingsMechanism])? in
            let items = SettingsCatalog.mechanisms(in: domain).filter(matchesFilter)
            return items.isEmpty ? nil : (domain, items)
        }

        if domains.isEmpty {
            SettingsCardSection {
                Text("No mechanisms match the current filter.")
                    .font(.subheadline)
                    .foregroundStyle(Color.ink2)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 20)
            }
        } else if isMac {
            let columns = [GridItem(.flexible(), spacing: 12, alignment: .top), GridItem(.flexible(), spacing: 12, alignment: .top)]
            LazyVGrid(columns: columns, alignment: .leading, spacing: 12) {
                ForEach(domains, id: \.0.id) { domain, items in
                    macDomainCard(domain: domain, items: items)
                }
            }
        } else {
            ForEach(domains, id: \.0.id) { domain, items in
                Section("\(domain.title) (\(items.count))") {
                    ForEach(items) { item in
                        mechanismRow(item, domain: domain)
                    }
                }
            }
        }

        // About & Reset card
        SettingsCardSection(title: "About Agentix", scope: "Build & Configs") {
            SettingsPolicyDisplayRow(
                title: Telemetry.isBeta ? "Agentix Beta" : "Agentix",
                subtitle: "All configuration now lives in Settings; Runtime shows live telemetry only",
                value: AboutInfo.version,
                statusLabel: "App"
            )
            if let agyVer = data.config.value?.version, !agyVer.isEmpty {
                SettingsRowDivider()
                SettingsPolicyDisplayRow(
                    title: "Antigravity CLI",
                    value: agyVer,
                    statusLabel: "Runner"
                )
            }
            if let envVer = data.runtime.envConfig?.version, envVer > 0 {
                SettingsRowDivider()
                SettingsPolicyDisplayRow(
                    title: "Environment Config",
                    value: "v\(envVer)",
                    statusLabel: "50-ver history"
                )
            }
            if data.policiesBackendAvailable && data.policies.modifiedOverrideCount > 0 {
                SettingsRowDivider()
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Reset All Hub Policy Overrides")
                            .font(isMac ? .subheadline : .body)
                            .foregroundStyle(.primary)
                        Text("\(data.policies.modifiedOverrideCount) override\(data.policies.modifiedOverrideCount == 1 ? "" : "s") active at Policy v\(data.policiesVersion)")
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                    }
                    Spacer(minLength: 10)
                    Button("Reset Policies", role: .destructive) {
                        confirmResetPolicies = true
                    }
                    .buttonStyle(.bordered)
                    .controlSize(isMac ? .small : .regular)
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 9 : 4)
            }
            SettingsRowDivider()
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Reset Local Device Preferences")
                        .font(isMac ? .subheadline : .body)
                        .foregroundStyle(.primary)
                    Text("Restores local appearance, input, voice, and feedback defaults on this device")
                        .font(.caption)
                        .foregroundStyle(Color.ink2)
                }
                Spacer(minLength: 10)
                Button("Reset Defaults", role: .destructive) {
                    confirmResetLocal = true
                }
                .buttonStyle(.bordered)
                .controlSize(isMac ? .small : .regular)
            }
            .padding(.horizontal, isMac ? 14 : 0)
            .padding(.vertical, isMac ? 9 : 4)
        }
        .alert("Reset all Hub policies?", isPresented: $confirmResetPolicies) {
            Button("Reset Policies", role: .destructive) {
                data.resetAllPolicies(model)
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Clears all policy overrides on the Hub (keeps 50-version history for rollback).")
        }
        .alert("Reset local defaults?", isPresented: $confirmResetLocal) {
            Button("Reset", role: .destructive) {
                Prefs.resetLocalDefaults()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Synced display toggles, server connection, and Hub configs will not be changed.")
        }
    }

    private var filterBar: some View {
        let counts: [(MechanismMapFilter, String)] = [
            (.all, "All (52)"),
            (.configurable, "Customizable (\(customCount))"),
            (.modified, "Modified (\(modifiedIDs.count))"),
            (.builtInGuard, "Guards (\(guardCount))"),
        ]

        return Group {
            if isMac {
                HStack(spacing: 6) {
                    ForEach(counts, id: \.0.id) { item, label in
                        let active = filter == item
                        Button {
                            withAnimation(Motion.quick) { filter = item }
                        } label: {
                            Text(label)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(active ? .white : Color.ink2)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(
                                    active ? Color.accentColor : Color.paper,
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule()
                                        .strokeBorder(active ? Color.clear : Color.cardHairline, lineWidth: 0.5)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                    Spacer()
                }
            } else {
                Section {
                    Picker("Filter", selection: $filter) {
                        Text("All").tag(MechanismMapFilter.all)
                        Text("Custom").tag(MechanismMapFilter.configurable)
                        Text("Modified").tag(MechanismMapFilter.modified)
                        Text("Guards").tag(MechanismMapFilter.builtInGuard)
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                }
            }
        }
    }

    private func macDomainCard(domain: MechanismDomain, items: [SettingsMechanism]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(domain.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                Spacer()
                Text("\(items.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            VStack(spacing: 0) {
                ForEach(items) { item in
                    mechanismRow(item, domain: domain)
                }
            }
            .padding(.vertical, 4)
        }
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 0.5)
        )
    }

    private func mechanismRow(_ mechanism: SettingsMechanism, domain: MechanismDomain) -> some View {
        let modified = modifiedIDs.contains(mechanism.id)
        let liveValue = data.liveMechanismValue(for: mechanism, model: model)
        return Button {
            onNavigate(mechanism.pane)
        } label: {
            HStack(spacing: 8) {
                Circle()
                    .fill(modified ? Color.accentColor : (mechanism.kind == .configurable ? Color.green : Color(.tertiaryLabel)))
                    .frame(width: 6, height: 6)
                VStack(alignment: .leading, spacing: 1) {
                    Text(mechanism.title)
                        .font(isMac ? .caption.weight(.medium) : .subheadline)
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    if !isMac && mechanism.pane.title != domain.title {
                        Text(mechanism.pane.title)
                            .font(.caption2)
                            .foregroundStyle(Color.ink2)
                    }
                }
                Spacer(minLength: 6)
                Text(liveValue)
                    .font(.caption2.monospaced())
                    .foregroundStyle(modified ? Color.accentColor : Color.ink2)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        modified ? Color.accentSoft : Color(.tertiarySystemFill),
                        in: .rect(cornerRadius: Corner.mark)
                    )
                    .lineLimit(1)
            }
            .padding(.horizontal, isMac ? 10 : 0)
            .padding(.vertical, isMac ? 5 : 2)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Inline Editable Field Row (migrated from RuntimeSettingsView)

private struct SettingsEditableFieldRow: View {
    let label: String
    let value: String
    let symbol: String
    let tint: Color
    let iconSize: CGFloat
    let onCommit: (String) -> Void

    @State private var editing = false
    @State private var draft = ""
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if editing {
                HStack(spacing: 10) {
                    SettingsIconSquare(symbol: symbol, tint: tint, size: iconSize)
                    Text(label)
                        .font(isMac ? .subheadline : .body)
                        .foregroundStyle(.primary)
                    Spacer(minLength: 10)
                    TextField("Not set", text: $draft)
                        .textFieldStyle(.plain)
                        .multilineTextAlignment(.trailing)
                        .noAutocapitalization()
                        .focused($focused)
                        .frame(maxWidth: 240)
                        .onAppear { focused = true }
                        .onSubmit { commit() }
                        .onChange(of: focused) { _, isFocused in
                            if !isFocused, editing { commit() }
                        }
#if os(macOS)
                        .onExitCommand { editing = false }
#endif
                }
            } else {
                Button {
                    draft = value
                    editing = true
                } label: {
                    HStack(spacing: 10) {
                        SettingsIconSquare(symbol: symbol, tint: tint, size: iconSize)
                        Text(label)
                            .font(isMac ? .subheadline : .body)
                            .foregroundStyle(.primary)
                        Spacer(minLength: 10)
                        Text(value.isEmpty ? "Not set" : value)
                            .font(isMac ? .subheadline : .body)
                            .foregroundStyle(value.isEmpty ? Color(.tertiaryLabel) : Color.ink2)
                            .lineLimit(1)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, isMac ? 14 : 0)
        .padding(.vertical, isMac ? 8 : 2)
    }

    private func commit() {
        editing = false
        onCommit(draft)
    }
}

private extension View {
    @ViewBuilder func settingsFieldStyle() -> some View {
        if isMac { textFieldStyle(.roundedBorder) } else { self }
    }
}
