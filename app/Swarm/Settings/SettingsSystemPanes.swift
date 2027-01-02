import AgentixCore
import SwiftUI

// MARK: - Environment, Network & Services, Advanced

/// The machine's deployment (`configs/environment`), with sandbox and cleanup policies under Advanced.
struct EnvironmentSandboxPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    @State private var newRepoText = ""
    @State private var newSecretText = ""
    @State private var pendingRemoveRepo: String?
    @FocusState private var repoFieldFocused: Bool
    @FocusState private var secretFieldFocused: Bool

    private var store: RuntimeStore { data.runtime }

    var body: some View {
        if let env = store.envConfig {
            machineSection(env)
            gitSection(env)
            reposSection(env)
            if let plugins = store.plugins, !plugins.isEmpty { pluginsSection(plugins) }
            accountsSection(env)
            secretsSection(env)
            toolsSection(env)
        } else if let error = store.envError {
            Section { SettingsValueRow("Environment".localized, detail: error, value: "Unavailable".localized) }
        } else {
            Section { SettingsLoadingRow() }
        }

        SettingsAdvancedButton(pane: .environment, data: data)
    }

    private func field(_ title: String, _ key: String, _ env: RuntimeEnvConfig) -> some View {
        SettingsTextRow(title, value: env.field(key)) { val in
            Task { [api = model.api, store] in await store.setField(key, value: val, api: api) }
        }
    }

    private func machineSection(_ env: RuntimeEnvConfig) -> some View {
        Section {
            field("Machine name", "machine", env)
            field("Time zone", "timezone", env)
        } footer: {
            if let st = store.envStatus {
                SettingsFootnote((st.status.appliedVersion ?? 0) >= env.version
                    ? "Up to date on \(st.machine)."
                    : "Applying changes on \(st.machine).")
            }
        }
    }

    private func gitSection(_ env: RuntimeEnvConfig) -> some View {
        Section("Git") {
            field("Name", "git.name", env)
            field("Email", "git.email", env)
        }
    }

    private func reposSection(_ env: RuntimeEnvConfig) -> some View {
        let repos = env.repos
        return Section {
            ForEach(repos) { repoRow($0) }
            if store.addingRepo {
                HStack {
                    TextField("Repository", text: $newRepoText, prompt: Text(verbatim: "github.com/owner/repo"))
                        .labelsHidden()
                        .noAutocapitalization()
                        .autocorrectionDisabled()
                        .urlKeyboard()
                        .focused($repoFieldFocused)
                        .onSubmit {
                            let val = newRepoText
                            newRepoText = ""
                            Task { [api = model.api, store] in await store.addRepo(val, api: api) }
                        }
                    Button("Cancel") {
                        newRepoText = ""
                        store.addingRepo = false
                    }
                }
                .onAppear { repoFieldFocused = true }
            } else {
                HStack {
                    Spacer()
                    if !repos.isEmpty {
                        Button(store.editingRepos ? "Done" : "Edit") {
                            withAnimation(Motion.quick) { store.editingRepos.toggle() }
                        }
                    }
                    Button("Add Repository…") {
                        newRepoText = ""
                        store.addingRepo = true
                    }
                }
                .settingsRowButtons()
            }
        } header: {
            Text("Repositories")
        } footer: {
            SettingsFootnote("Cloned into ~/projects when the environment starts.")
        }
        .alert(
            "Remove \(pendingRemoveRepo ?? "")?",
            isPresented: Binding(get: { pendingRemoveRepo != nil }, set: { if !$0 { pendingRemoveRepo = nil } })
        ) {
            Button("Remove", role: .destructive) {
                if let name = pendingRemoveRepo {
                    pendingRemoveRepo = nil
                    Task { [api = model.api, store] in await store.removeRepo(named: name, api: api) }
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
        let failed = status?.state == "error"
        let value: String = {
            guard let status else { return repo.branch ?? "" }
            switch status.state {
            case "cloning": return status.progress.map { "Cloning, \(Int(($0 * 100).rounded()))%" } ?? "Cloning".localized
            case "missing": return "Not cloned yet".localized
            case "error": return "Failed".localized
            default:
                let branch = repo.branch ?? status.branch ?? "main"
                let count = status.worktreeCount
                return count > 0 ? "\(branch), \(SettingsFormat.count(count, "worktree"))" : branch
            }
        }()
        return HStack {
            if store.editingRepos { removeButton(repo.name) { pendingRemoveRepo = repo.name } }
            SettingsValueRow(repo.name, detail: failed ? RuntimeFormat.cloneError(status?.error) : nil, value: value)
        }
    }

    private func removeButton(_ name: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: "minus.circle.fill").foregroundStyle(.red)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("Remove \(name)")
    }

    private func pluginsSection(_ plugins: [RuntimePlugin]) -> some View {
        let sorted = plugins.sorted { $0.display.localizedCaseInsensitiveCompare($1.display) == .orderedAscending }
        return Section("Plugins") {
            ForEach(sorted) { plugin in
                Toggle(isOn: Binding(
                    get: { plugin.enabled },
                    set: { next in Task { [api = model.api, store] in await store.setPluginEnabled(plugin.name, on: next, api: api) } }
                )) {
                    Label {
                        Text(plugin.display)
                    } icon: {
                        RuntimePluginIconView(
                            store: store,
                            name: plugin.name,
                            iconKey: plugin.iconKey,
                            hasRemoteIcon: plugin.icon == true,
                            size: isMac ? 20 : 26
                        )
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func accountsSection(_ env: RuntimeEnvConfig) -> some View {
        if !env.accounts.isEmpty {
            Section("Engine Accounts") {
                ForEach(env.accounts) { account in
                    let reported = store.envStatus?.status.secrets?[account.statusKey]
                    let failed = reported?.state == "error"
                    SettingsValueRow(
                        account.label,
                        detail: failed ? RuntimeFormat.secretError(reported?.error) : nil,
                        value: failed ? "Failed".localized : (account.email ?? account.item ?? "")
                    )
                }
            }
        }
    }

    private func secretsSection(_ env: RuntimeEnvConfig) -> some View {
        let secrets = env.secrets
        return Section {
            ForEach(secrets) { secret in
                let reported = store.envStatus?.status.secrets?[secret.statusKey]
                let failed = reported?.state == "error"
                HStack {
                    if store.editingSecrets {
                        removeButton(secret.item) { Task { [api = model.api, store] in await store.removeSecret(at: secret.index, api: api) } }
                    }
                    SettingsValueRow(
                        secret.item,
                        detail: failed ? RuntimeFormat.secretError(reported?.error) : nil,
                        value: failed ? "Failed".localized : secret.targetLabel
                    )
                }
            }
            if store.editingSecrets {
                HStack {
                    TextField("Secret", text: $newSecretText, prompt: Text("1Password item"))
                        .labelsHidden()
                        .noAutocapitalization()
                        .autocorrectionDisabled()
                        .focused($secretFieldFocused)
                        .onSubmit {
                            let val = newSecretText
                            newSecretText = ""
                            Task { [api = model.api, store] in await store.addSecret(item: val, api: api) }
                        }
                    Button("Done") {
                        newSecretText = ""
                        store.editingSecrets = false
                    }
                }
                .onAppear { secretFieldFocused = true }
            } else {
                HStack {
                    Spacer()
                    Button(secrets.isEmpty ? "Add Secret…" : "Edit Secrets…") { store.editingSecrets = true }
                }
                .settingsRowButtons()
            }
        } header: {
            Text("1Password Secrets")
        } footer: {
            SettingsFootnote("Read from 1Password when the environment starts.")
        }
    }

    @ViewBuilder
    private func toolsSection(_ env: RuntimeEnvConfig) -> some View {
        if !env.runtimeKeys.isEmpty {
            Section("Tool Versions") {
                ForEach(env.runtimeKeys, id: \.self) { key in
                    field(RuntimeFormat.runtimeToolLabel(key), "runtime.\(key)", env)
                }
            }
        }
    }
}

/// Sandbox and disk cleanup.
struct EnvironmentAdvanced: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let cacheHours = p.effectiveBuildCacheIdleHours(defaults: d)
        let diskPercent = p.effectiveDiskHighWaterPercent(defaults: d)
        let uploadDays = p.effectiveUploadDays(defaults: d)

        SettingsAdvancedSheet(data: data, onRestore: restoreAdvanced) {
            Section {
                if let sandbox = data.config.value?.runtime?.sandbox {
                    Picker("Sandbox", selection: Binding(
                        get: { sandbox.configured },
                        set: { data.saveSandbox(model, choice: $0) }
                    )) {
                        ForEach(sandbox.selectableChoices, id: \.self) { Text($0 == "auto" ? "Automatic" : $0).tag($0) }
                    }
                    .settingsReset(sandbox.configured != "auto") { data.saveSandbox(model, choice: "auto") }
                } else {
                    SettingsValueRow("Sandbox".localized, value: "Automatic".localized)
                }
            } footer: {
                if let sandbox = data.config.value?.runtime?.sandbox {
                    SettingsFootnote("Now using \(sandbox.effective). Changes apply when the runner restarts.")
                }
            }
            Section("Cleanup") {
                SettingsPolicyIntRow(
                    title: "Remove clean worktrees after",
                    value: p.effectiveCleanWorktreeDays(defaults: d),
                    presets: [3, 7, 14, 30, 60],
                    format: SettingsFormat.days,
                    isModified: p.worktreeDays != nil,
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.worktreeDays = val } },
                    onReset: { data.savePolicy(model) { $0.worktreeDays = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Remove idle build caches after",
                    value: cacheHours,
                    presets: [6, 12, 24, 48, 72],
                    format: SettingsFormat.hours,
                    isModified: p.dependencyHours != nil
                        && cacheHours != (d?.dependencyHours ?? SettingsDefaults.buildCacheIdleHours),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.dependencyHours = val } },
                    onReset: { data.savePolicy(model) { $0.dependencyHours = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Remove uploads after",
                    value: uploadDays,
                    presets: [1, 3, 7, 14, 30],
                    format: SettingsFormat.days,
                    isModified: p.uploadDays != nil && uploadDays != (d?.uploadDays ?? SettingsDefaults.uploadDays),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.uploadDays = val } },
                    onReset: { data.savePolicy(model) { $0.uploadDays = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Free up space when the disk is",
                    value: diskPercent,
                    presets: [65, 70, 75, 80, 85, 90],
                    format: { "\($0)% full" },
                    isModified: p.diskHighPercent != nil
                        && diskPercent != (d?.diskHighPercent ?? SettingsDefaults.diskHighWaterPercent),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.diskHighPercent = val } },
                    onReset: { data.savePolicy(model) { $0.diskHighPercent = nil } }
                )
            }
        }
    }

    private func restoreAdvanced() {
        data.savePolicy(model) {
            $0.worktreeDays = nil
            $0.dependencyHours = nil
            $0.uploadDays = nil
            $0.diskHighPercent = nil
        }
        if let sandbox = data.config.value?.runtime?.sandbox, sandbox.configured != "auto" {
            data.saveSandbox(model, choice: "auto")
        }
    }
}

struct NetworkServicesPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    @State private var base = ""
    @State private var alternate = ""
    @State private var token = ""

    private var store: RuntimeStore { data.runtime }

    var body: some View {
        hubSection
        egressSection
        servicesSection
    }

    private var hubSection: some View {
        Section {
            Picker("Endpoint", selection: Binding(
                get: { model.endpoints.route },
                set: { apply(route: $0) }
            )) {
                Text("Primary").tag(HubEndpoints.Route.primary)
                Text("Alternate").tag(HubEndpoints.Route.alternate)
            }
            .disabled(!valid || draft.alternate.isEmpty)
            addressField("Primary", text: Binding(get: { base }, set: {
                if base != $0 {
                    base = $0
                    alternate = ""
                }
            }))
            addressField("Alternate", text: $alternate)
            tokenField
                .noAutocapitalization()
                .autocorrectionDisabled()
                .onSubmit { apply() }
            if !valid {
                Text("Enter a valid primary URL and an optional HTTPS alternate without credentials, query or fragment.")
                    .foregroundStyle(.red)
            }
            LabeledContent {
                Text(model.connected ? "Connected" : (model.reconnecting ? "Connecting" : "Not connected"))
            } label: {
                Text("Status")
                if let error = model.lastError, !model.connected { Text(error) }
            }
            HStack {
                Button("Reset to Default") {
                    load(API.defaultEndpoints, token: API.defaultToken)
                    model.configureHub(API.defaultEndpoints, token: API.defaultToken)
                }
                .disabled(!dirty && model.endpoints == API.defaultEndpoints && model.token == API.defaultToken)
                Button("Setup Assistant…") {
                    model.showSettings = false
                    model.onboardingOpenedManually = true
                    model.showOnboarding = true
                }
                Spacer()
                if dirty {
                    Button("Apply") { apply() }.disabled(!valid)
                } else {
                    Button("Reconnect") { model.restart(fresh: true) }
                }
            }
            .settingsRowButtons()
        } header: {
            Text("Hub")
        } footer: {
            SettingsFootnote("Only add a trusted alternate address for the same Hub. Both endpoints use the same token.")
        }
        .onAppear { load(model.endpoints, token: model.token) }
        .onChange(of: model.endpoints) { load(model.endpoints, token: model.token) }
        .onChange(of: model.token) { load(model.endpoints, token: model.token) }
    }

    private func addressField(_ title: String, text: Binding<String>) -> some View {
        Group {
#if os(macOS)
            TextField(title.localized, text: text)
#else
            LabeledContent(title.localized) {
                TextField(title.localized, text: text).multilineTextAlignment(.trailing)
            }
#endif
        }
        .noAutocapitalization()
        .autocorrectionDisabled()
        .urlKeyboard()
        .onSubmit { apply() }
    }

    @ViewBuilder private var tokenField: some View {
#if os(macOS)
        SecureField("Token", text: $token)
#else
        LabeledContent("Token") {
            SecureField("Token", text: $token).multilineTextAlignment(.trailing)
        }
#endif
    }

    @ViewBuilder private var egressSection: some View {
        let outs = store.envConfig?.egressOutbounds ?? []
        let guardInfo = data.config.value?.runtime?.egressGuard
        let hasGuard = guardInfo?.available == true
        if !outs.isEmpty || hasGuard {
            let locked = guardInfo?.locked == true
            Section {
                ForEach(Array(outs.enumerated()), id: \.element) { idx, name in
                    let live = store.envStatus?.status.egress?[name]
                    let state = (live?.active ?? (idx == 0)) ? "In use".localized : "Standby".localized
                    SettingsValueRow(name, value: live?.ms.map { "\(state), \(Int($0.rounded())) ms" } ?? state)
                }
                if hasGuard {
                    LabeledContent("Failover") {
                        HStack(spacing: 10) {
                            Text(locked ? "Locked to standby" : "Ready")
                            if locked || data.resettingEgressGuard {
                                Button("Reset") { data.resetEgressGuard(model) }
                                    .disabled(data.resettingEgressGuard)
                            }
                        }
                    }
                }
            } header: {
                Text("Outbound Connections")
            } footer: {
                if locked { SettingsFootnote("The main connection failed, so traffic stays on standby until you reset it.") }
            }
        }
    }

    private var servicesSection: some View {
        let runtimeInfo = data.config.value?.runtime
        let configured = store.envConfig?.services ?? []
        let reported = runtimeInfo?.services ?? []
        let running = Dictionary(reported.map { ($0.name, $0.running) }, uniquingKeysWith: { _, last in last })
        let mounted = runtimeInfo?.drive?.mounted
        let p = data.policies
        let d = data.policiesDefaults
        let checkMinutes = p.effectivePluginCheckMinutes(defaults: d)

        return Section("Services") {
            if let drive = store.envConfig?.driveInfo {
                SettingsValueRow("Cloud drive".localized, value: mounted.map { $0 ? "Mounted".localized : "Not mounted".localized } ?? (drive.enabled ? "On".localized : "Off".localized))
            } else if let mounted {
                SettingsValueRow("Cloud drive".localized, value: mounted ? "Mounted".localized : "Not mounted".localized)
            }
            ForEach(configured) { service in
                SettingsValueRow(
                    service.name,
                    value: running[service.name].map { $0 ? "Running".localized : "Stopped".localized } ?? (service.enabled ? "On".localized : "Off".localized)
                )
            }
            if configured.isEmpty {
                ForEach(reported) { service in
                    SettingsValueRow(service.name, value: service.running ? "Running".localized : "Stopped".localized)
                }
            }
            SettingsPolicyIntRow(
                title: "Check plugins every",
                value: checkMinutes,
                presets: [10, 15, 30, 60, 120],
                format: SettingsFormat.minutes,
                isModified: p.pluginCheckMinutes != nil
                    && checkMinutes != (d?.pluginCheckMinutes ?? SettingsDefaults.pluginCheckMinutes),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.pluginCheckMinutes = val } },
                onReset: { data.savePolicy(model) { $0.pluginCheckMinutes = nil } }
            )
        }
    }

    private var draft: HubEndpoints {
        HubEndpoints(primary: base, alternate: alternate, route: model.endpoints.route)
    }

    private var valid: Bool {
        HubEndpoints.valid(base, alternate: false)
            && (alternate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !draft.alternate.isEmpty)
    }

    private var dirty: Bool {
        !valid || draft != model.endpoints || token != model.token
    }

    private func load(_ endpoints: HubEndpoints, token: String) {
        base = endpoints.primary
        alternate = endpoints.alternate
        self.token = token
    }

    private func apply(route: HubEndpoints.Route? = nil) {
        guard valid else { return }
        let next = HubEndpoints(primary: base, alternate: alternate, route: route ?? model.endpoints.route)
        let value = token.trimmingCharacters(in: .whitespacesAndNewlines)
        model.configureHub(next, token: value)
        load(next, token: value)
    }
}

/// Versions, resets, and the only list of built-in mechanisms in Settings.
struct AdvancedPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onOpen: (SettingsMechanism) -> Void

    @State private var filter: MechanismMapFilter = .all
    @State private var confirmResetLocal = false
    @State private var confirmResetPolicies = false

    var body: some View {
        Section("Versions") {
            Button {
                Pasteboard.string = AboutInfo.version
                Haptics.copied()
                data.showToast("Version copied")
            } label: {
                SettingsValueRow(Telemetry.isBeta ? "Agentix Beta" : "Agentix", value: AboutInfo.version)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Copy version")
            let runtime = data.config.value?.runtime
            let env = data.runtime.envConfig
            version("Antigravity", data.config.value?.version, nil)
            version("Claude Code", runtime?.claudeVersion, env?.field("runtime.claude_code"))
            version("Codex", runtime?.codexVersion, env?.field("runtime.codex"))
        }

        resetSection

        let modified = data.modifiedMechanismIDs(model: model)
        Section {
            Picker("Show", selection: $filter) {
                Text("All").tag(MechanismMapFilter.all)
                Text("Can be changed").tag(MechanismMapFilter.configurable)
                Text("Changed").tag(MechanismMapFilter.modified)
                Text("Built in").tag(MechanismMapFilter.builtInGuard)
            }
        } header: {
            Text("Mechanisms")
        } footer: {
            SettingsFootnote("What Agentix does on its own. Select one that can be changed to open its setting.")
        }

        ForEach(MechanismDomain.allCases) { domain in
            let items = SettingsCatalog.mechanisms(in: domain).filter { matches($0, modified: modified) }
            if !items.isEmpty {
                Section(domain.title) {
                    ForEach(items) { mechanismRow($0) }
                }
            }
        }
    }

    @ViewBuilder
    private func version(_ name: String, _ live: String?, _ configured: String?) -> some View {
        if let value = [live, configured].compactMap({ $0 }).first(where: { !$0.isEmpty }) {
            SettingsValueRow(name, value: value)
        }
    }

    private var resetSection: some View {
        let overrides = data.policiesBackendAvailable ? data.policies.modifiedOverrideCount : 0
        return Section {
            LabeledContent("This device") {
                Button("Reset…") { confirmResetLocal = true }
                    .alert("Reset this device's settings?", isPresented: $confirmResetLocal) {
                        Button("Reset", role: .destructive) { Prefs.resetLocalDefaults() }
                        Button("Cancel", role: .cancel) {}
                    } message: {
                        Text("Synced settings, the Hub connection and shared settings stay as they are.")
                    }
            }
            LabeledContent("Shared by all devices") {
                HStack(spacing: 10) {
                    if overrides > 0 { Text("\(overrides) changed") }
                    Button("Reset…") { confirmResetPolicies = true }
                        .disabled(overrides == 0)
                        .alert("Reset all shared settings?", isPresented: $confirmResetPolicies) {
                            Button("Reset", role: .destructive) { data.resetAllPolicies(model) }
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text("This applies to every device and agent. The Hub keeps earlier versions.")
                        }
                }
            }
        } header: {
            Text("Restore Defaults")
        }
    }

    private func matches(_ item: SettingsMechanism, modified: Set<String>) -> Bool {
        switch filter {
        case .all: true
        case .configurable: item.kind == .configurable
        case .modified: modified.contains(item.id)
        case .builtInGuard: item.kind == .builtInGuard
        }
    }

    @ViewBuilder
    private func mechanismRow(_ item: SettingsMechanism) -> some View {
        let value = data.liveMechanismValue(for: item, model: model)
        if item.kind == .configurable {
            Button { onOpen(item) } label: {
                LabeledContent(item.title) {
                    HStack(spacing: 6) {
                        Text(value)
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .help(item.summary)
        } else {
            SettingsValueRow(item.title, value: value)
                .help(item.summary)
        }
    }
}
