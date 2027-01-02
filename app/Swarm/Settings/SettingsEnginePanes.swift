import AgentixCore
import SwiftUI

// MARK: - Engines (Antigravity, Claude Code, Codex): model and permissions, accounts, instructions, Advanced

private let engineFootnote = "Changes apply the next time a session starts."

struct AntigravityEnginePane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let reviews = p.effectiveAgyReviewPermissions(defaults: d)

        Section {
            if let config = data.config.value {
                if let setting = config.settings.first(where: { $0.key == "defaultModel" }), let options = setting.options {
                    modelRows(setting: setting, families: ModelFamily.group(options.map { ($0.value, $0.label) }))
                }
            } else if data.config.error == nil {
                SettingsLoadingRow()
            }
            SettingsPolicyToggleRow(
                title: "Ask before using tools",
                value: reviews,
                isModified: p.agyReviewPermissions != nil
                    && reviews != (d?.agyReviewPermissions ?? SettingsDefaults.agyReviewPermissions),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.agyReviewPermissions = val } },
                onReset: { data.savePolicy(model) { $0.agyReviewPermissions = nil } }
            )
        } footer: {
            SettingsFootnote(engineFootnote)
        }

        EngineAccountsSection(accounts: model.meta?.resolvedAgyEngines ?? [])

        InstructionsSection(
            title: "Instructions",
            rules: data.instructions(forEngine: "antigravity"),
            data: data,
            onEditRule: onEditRule
        )

        SettingsAdvancedButton(pane: .antigravity, data: data)
    }

    @ViewBuilder
    private func modelRows(setting: AgySetting, families: [ModelFamily]) -> some View {
        let family = families.first { $0.variants.contains { $0.value == setting.choice } }
        let effort = family?.variants.first { $0.value == setting.choice }?.effort

        Picker("Default model", selection: Binding(
            get: { family?.name ?? "" },
            set: { name in
                if let f = families.first(where: { $0.name == name }) {
                    data.save(model, setting.key, f.closest(to: effort).value)
                }
            }
        )) {
            ForEach(families, id: \.name) { Text($0.name).tag($0.name) }
        }

        if let family, family.variants.contains(where: { $0.effort != nil }) {
            Picker("Default effort", selection: Binding(
                get: { setting.choice },
                set: { data.save(model, setting.key, $0) }
            )) {
                ForEach(family.variants, id: \.value) { Text(ModelFamily.effortLabel($0.effort)).tag($0.value) }
            }
            .disabled(family.variants.count < 2)
        }
    }
}

/// Compaction, the settings Antigravity reports itself, and its trusted folders.
struct AntigravityAdvanced: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    /// Antigravity's own settings, reported by the runner with their labels.
    private static let ownKeys: Set<String> = [
        "agentMode", "toolPermission", "artifactReviewPolicy",
        "useG1Credits", "allowNonWorkspaceAccess", "enableTerminalSandbox",
    ]

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let compacts = p.effectiveAgyCompactEnabled(defaults: d)
        let own = (data.config.value?.settings ?? []).filter { Self.ownKeys.contains($0.key) }
        let trusted = data.config.value?.trusted ?? []

        SettingsAdvancedSheet(data: data, onRestore: {
            data.savePolicy(model) {
                $0.agyCompactEnabled = nil
                $0.agyCompactTokens = nil
            }
        }) {
            Section("Context") {
                SettingsPolicyToggleRow(
                    title: "Compact between turns",
                    value: compacts,
                    isModified: p.agyCompactEnabled != nil
                        && compacts != (d?.agyCompactEnabled ?? SettingsDefaults.agyCompactEnabled),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.agyCompactEnabled = val } },
                    onReset: { data.savePolicy(model) { $0.agyCompactEnabled = nil } }
                )
                SettingsPolicyChoiceRow(
                    title: "Compact context at",
                    value: p.agyCompactTokens ?? 0,
                    displayValue: compacts ? "\(p.effectiveAgyCompactThresholdK(defaults: d))K" : "Off",
                    options: compactTokenOptions(
                        currentOverride: p.agyCompactTokens,
                        inheritLabel: "Same as all engines (\(p.effectiveAutoCompactThresholdK(defaults: d))K)"
                    ),
                    isModified: p.agyCompactTokens != nil,
                    editable: data.policiesBackendAvailable,
                    disabled: !compacts,
                    onChange: { val in data.savePolicy(model) { $0.agyCompactTokens = val == 0 ? nil : val } },
                    onReset: { data.savePolicy(model) { $0.agyCompactTokens = nil } }
                )
            }
            if !own.isEmpty {
                Section {
                    ForEach(own.filter { $0.options != nil }) { setting in
                        Picker(setting.label, selection: Binding(
                            get: { setting.choice },
                            set: { data.save(model, setting.key, $0) }
                        )) {
                            ForEach(setting.options ?? [], id: \.value) { Text($0.label).tag($0.value) }
                        }
                    }
                    ForEach(own.filter { $0.options == nil }) { setting in
                        Toggle(setting.label, isOn: Binding(
                            get: { setting.on },
                            set: { data.save(model, setting.key, $0) }
                        ))
                    }
                } header: {
                    Text("Antigravity")
                } footer: {
                    SettingsFootnote("Restore Defaults leaves these as they are.")
                }
            }
            if !trusted.isEmpty {
                Section("Trusted Folders") {
                    ForEach(trusted, id: \.self) { Text($0).textSelection(.enabled) }
                }
            }
        }
    }
}

struct ClaudeCodeEnginePane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    private var claudeAccounts: [EngineAccount] {
        model.meta?.resolvedClaudeEngines ?? []
    }

    private var officialAccounts: [EngineAccount] {
        claudeAccounts.filter { !$0.isGateway }
    }

    private var activeDefaultModel: String {
        if let override = data.policies.claudeDefaultModel, !override.isEmpty { return override }
        return officialAccounts.first?.model ?? claudeAccounts.first?.model ?? "opus@medium"
    }

    private var claudeModelOptions: [(String, String)] {
        let baseDefault = officialAccounts.first?.model ?? claudeAccounts.first?.model ?? "opus@medium"
        var out: [(String, String)] = [("", "Default (\(baseDefault))")]
        let catalog = (model.meta?.resolvedClaudeModelCatalog ?? [])
            .filter { SettingsPolicies.isValidClaudeDefaultModel($0.id) }
        for item in catalog {
            let label = item.label.isEmpty ? item.id : (isMac ? "\(item.label) (\(item.id))" : item.label)
            out.append((item.id, label))
        }
        if let current = data.policies.claudeDefaultModel, !current.isEmpty,
           !out.contains(where: { $0.0 == current }) {
            out.append((current, current))
        }
        return out
    }

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let mode = p.effectiveClaudeMode(defaults: d)
        let thinking = p.effectiveClaudeThinkingDisplay(defaults: d)
        let gateways = data.config.value?.runtime?.claudeGateways ?? []
        let gatewayDetail = Dictionary(
            gateways.map { gw in
                (gw.slot, [gw.model, gw.context.map(SettingsFormat.tokens)].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: ", "))
            },
            uniquingKeysWith: { _, last in last }
        )
        let accountIDs = Set(claudeAccounts.map(\.id))

        Section {
            SettingsPolicyChoiceRow(
                title: "Default model",
                value: p.claudeDefaultModel ?? "",
                displayValue: activeDefaultModel,
                options: claudeModelOptions,
                isModified: p.claudeDefaultModel?.isEmpty == false,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.claudeDefaultModel = val.isEmpty ? nil : val } },
                onReset: { data.savePolicy(model) { $0.claudeDefaultModel = nil } }
            )
            SettingsPolicyChoiceRow(
                title: "Permission mode",
                value: mode,
                displayValue: SettingsPolicies.formatClaudeMode(mode),
                options: ["bypassPermissions", "acceptEdits", "auto", "plan", "default"]
                    .map { ($0, SettingsPolicies.formatClaudeMode($0)) },
                isModified: p.claudeMode != nil && mode != (d?.claudeMode ?? SettingsDefaults.claudeMode),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.claudeMode = val } },
                onReset: { data.savePolicy(model) { $0.claudeMode = nil } }
            )
            SettingsPolicyChoiceRow(
                title: "Show thinking",
                value: thinking,
                displayValue: SettingsPolicies.formatClaudeThinkingDisplay(thinking),
                options: [("summarized", "Summarized"), ("omitted", "Omitted")],
                isModified: p.claudeThinkingDisplay != nil
                    && thinking != (d?.claudeThinkingDisplay ?? SettingsDefaults.claudeThinkingDisplay),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.claudeThinkingDisplay = val } },
                onReset: { data.savePolicy(model) { $0.claudeThinkingDisplay = nil } }
            )
        } footer: {
            SettingsFootnote(engineFootnote)
        }

        EngineAccountsSection(
            accounts: claudeAccounts,
            kind: { $0.isGateway ? "Gateway".localized : "Official".localized },
            detail: { gatewayDetail[$0.id] },
            unlisted: gateways.filter { !accountIDs.contains($0.slot) }.map { ($0.slot, gatewayDetail[$0.slot] ?? "") }
        )

        InstructionsSection(
            title: "Instructions",
            rules: data.instructions(forEngine: "claude"),
            data: data,
            onEditRule: onEditRule
        )

        SettingsAdvancedButton(pane: .claude, data: data)
    }
}

/// Compaction, dialog timeout and the plugins gateways may use.
struct ClaudeCodeAdvanced: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let dialogMin = p.effectiveClaudeDialogMinutes(defaults: d)
        let plugins = data.config.value?.runtime?.gatewayPlugins ?? []

        SettingsAdvancedSheet(data: data, onRestore: {
            // The plugin list comes from the runner. While it is missing, keep a choice the user cannot see here.
            let listsPlugins = !plugins.isEmpty
            data.savePolicy(model) {
                $0.claudeCompactTokens = nil
                $0.claudeDialogMinutes = nil
                if listsPlugins { $0.gatewayPlugins = nil }
            }
        }) {
            Section {
                SettingsPolicyChoiceRow(
                    title: "Compact context at",
                    value: p.claudeCompactTokens ?? 0,
                    displayValue: "\(p.effectiveClaudeCompactThresholdK(defaults: d))K",
                    options: compactTokenOptions(
                        currentOverride: p.claudeCompactTokens,
                        inheritLabel: "Same as all engines (\(p.effectiveAutoCompactThresholdK(defaults: d))K)"
                    ),
                    isModified: p.claudeCompactTokens != nil,
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.claudeCompactTokens = val == 0 ? nil : val } },
                    onReset: { data.savePolicy(model) { $0.claudeCompactTokens = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Cancel unanswered dialogs after",
                    value: dialogMin,
                    presets: [10, 15, 30, 60, 120],
                    format: SettingsFormat.minutes,
                    isModified: p.claudeDialogMinutes != nil
                        && dialogMin != (d?.claudeDialogMinutes ?? SettingsDefaults.claudeDialogMinutes),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.claudeDialogMinutes = val } },
                    onReset: { data.savePolicy(model) { $0.claudeDialogMinutes = nil } }
                )
            }
            if !plugins.isEmpty {
                let allowed = Set(p.gatewayPlugins ?? plugins)
                Section("Plugins for Gateways") {
                    ForEach(plugins, id: \.self) { name in
                        SettingsPolicyToggleRow(
                            title: name,
                            value: allowed.contains(name),
                            isModified: !allowed.contains(name),
                            editable: data.policiesBackendAvailable,
                            onChange: { on in setGatewayPlugin(name, on: on, all: plugins) },
                            onReset: { setGatewayPlugin(name, on: true, all: plugins) }
                        )
                    }
                }
            }
        }
    }

    private func setGatewayPlugin(_ name: String, on: Bool, all: [String]) {
        data.savePolicy(model) { pol in
            var next = Set(pol.gatewayPlugins ?? all)
            if on { next.insert(name) } else { next.remove(name) }
            let ordered = all.filter { next.contains($0) }
            pol.gatewayPlugins = ordered.count == all.count ? nil : ordered
        }
    }
}

struct CodexEnginePane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    private var codexAccounts: [EngineAccount] {
        model.meta?.resolvedCodexEngines ?? []
    }

    private var activeDefaultModel: String {
        if let override = data.policies.codexDefaultModel, !override.isEmpty { return override }
        return codexAccounts.first?.model ?? "Default"
    }

    private var codexModelOptions: [(String, String)] {
        let baseDefault = codexAccounts.first?.model ?? "Default"
        var out: [(String, String)] = [("", "Default (\(baseDefault))")]
        for item in model.meta?.resolvedCodexModelCatalog ?? [] {
            let label = item.label.isEmpty ? item.id : (isMac ? "\(item.label) (\(item.id))" : item.label)
            out.append((item.id, label))
        }
        if let current = data.policies.codexDefaultModel, !current.isEmpty,
           !out.contains(where: { $0.0 == current }) {
            out.append((current, current))
        }
        return out
    }

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let mode = p.effectiveCodexMode(defaults: d)

        Section {
            SettingsPolicyChoiceRow(
                title: "Default model",
                value: p.codexDefaultModel ?? "",
                displayValue: activeDefaultModel,
                options: codexModelOptions,
                isModified: p.codexDefaultModel?.isEmpty == false,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexDefaultModel = val.isEmpty ? nil : val } },
                onReset: { data.savePolicy(model) { $0.codexDefaultModel = nil } }
            )
            SettingsPolicyChoiceRow(
                title: "Access",
                value: mode,
                displayValue: SettingsPolicies.formatCodexMode(mode),
                options: ["agent-full-access", "agent", "workspace-write", "read-only"]
                    .map { ($0, SettingsPolicies.formatCodexMode($0)) },
                isModified: p.codexMode != nil && mode != (d?.codexMode ?? SettingsDefaults.codexMode),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexMode = val } },
                onReset: { data.savePolicy(model) { $0.codexMode = nil } }
            )
        } footer: {
            SettingsFootnote(engineFootnote)
        }

        EngineAccountsSection(accounts: codexAccounts)

        InstructionsSection(
            title: "Instructions",
            rules: data.instructions(forEngine: "codex"),
            data: data,
            onEditRule: onEditRule
        )

        SettingsAdvancedButton(pane: .codex, data: data)
    }
}

/// Compaction, instruction limits and sign-in upkeep.
struct CodexAdvanced: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let docBytes = p.effectiveCodexProjectDocBytes(defaults: d)
        let filters = p.effectiveCodexFilterMcpConflicts(defaults: d)
        let refresh = p.effectiveCodexRefreshHours(defaults: d)
        let cooldown = p.effectiveCodexCooldownSeconds(defaults: d)

        SettingsAdvancedSheet(data: data, onRestore: {
            data.savePolicy(model) {
                $0.codexCompactTokens = nil
                $0.codexProjectDocBytes = nil
                $0.codexFilterMcpConflicts = nil
                $0.codexRefreshHours = nil
                $0.codexCooldownSeconds = nil
            }
        }) {
            Section("Context") {
                SettingsPolicyChoiceRow(
                    title: "Compact context at",
                    value: p.codexCompactTokens ?? 0,
                    displayValue: p.codexCompactTokens != nil ? "\(p.effectiveCodexCompactThresholdK(defaults: d))K" : "Set by Codex",
                    options: compactTokenOptions(currentOverride: p.codexCompactTokens, inheritLabel: "Set by Codex"),
                    isModified: p.codexCompactTokens != nil,
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.codexCompactTokens = val == 0 ? nil : val } },
                    onReset: { data.savePolicy(model) { $0.codexCompactTokens = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Project instructions limit",
                    value: docBytes,
                    presets: [65_536, 131_072, 262_144, 524_288, 1_048_576],
                    format: SettingsPolicies.formatBytesKB,
                    isModified: p.codexProjectDocBytes != nil,
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.codexProjectDocBytes = val } },
                    onReset: { data.savePolicy(model) { $0.codexProjectDocBytes = nil } }
                )
                SettingsPolicyToggleRow(
                    title: "Hide tools with conflicting names",
                    value: filters,
                    isModified: p.codexFilterMcpConflicts != nil
                        && filters != (d?.codexFilterMcpConflicts ?? SettingsDefaults.codexFilterMcpConflicts),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.codexFilterMcpConflicts = val } },
                    onReset: { data.savePolicy(model) { $0.codexFilterMcpConflicts = nil } }
                )
            }
            Section("Sign-In") {
                SettingsPolicyIntRow(
                    title: "Refresh every",
                    value: refresh,
                    presets: [2, 4, 6, 12, 24],
                    format: SettingsFormat.hours,
                    isModified: p.codexRefreshHours != nil
                        && refresh != (d?.codexRefreshHours ?? SettingsDefaults.codexRefreshHours),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.codexRefreshHours = val } },
                    onReset: { data.savePolicy(model) { $0.codexRefreshHours = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Wait between recovery attempts",
                    value: cooldown,
                    presets: [30, 60, 120, 300, 600],
                    format: SettingsFormat.seconds,
                    isModified: p.codexCooldownSeconds != nil
                        && cooldown != (d?.codexCooldownSeconds ?? SettingsDefaults.codexCooldownSeconds),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.codexCooldownSeconds = val } },
                    onReset: { data.savePolicy(model) { $0.codexCooldownSeconds = nil } }
                )
            }
        }
    }
}

// MARK: - Shared engine sections

private func compactTokenOptions(currentOverride: Int?, inheritLabel: String) -> [(Int, String)] {
    var presets = [200_000, 300_000, 400_000, 500_000, 750_000, 1_000_000]
    if let cur = currentOverride, cur > 0, !presets.contains(cur) {
        presets.append(cur)
        presets.sort()
    }
    return [(0, inheritLabel)] + presets.map { ($0, SettingsFormat.tokens($0)) }
}

private struct EngineAccountsSection: View {
    let accounts: [EngineAccount]
    var kind: (EngineAccount) -> String = { $0.model ?? "" }
    var detail: (EngineAccount) -> String? = { _ in nil }
    /// Gateways the runner knows that have no account slot yet: name and model.
    var unlisted: [(String, String)] = []

    var body: some View {
        if !accounts.isEmpty || !unlisted.isEmpty {
            Section("Accounts") {
                ForEach(accounts) { account in
                    SettingsValueRow(account.name, detail: detail(account) ?? account.email, value: kind(account))
                }
                ForEach(unlisted, id: \.0) { name, model in
                    SettingsValueRow(name, detail: model, value: "Gateway".localized)
                }
            }
        }
    }
}

struct InstructionsSection: View {
    let title: String
    var footnote: String? = nil
    let rules: [InstructionRuleItem]
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    var body: some View {
        if !rules.isEmpty {
            Section {
                ForEach(rules) { rule in
                    LabeledContent(rule.title) {
                        Button(rule.editable ? "Edit…" : "View…") { onEditRule(rule) }
                            .help(rule.path)
                    }
                }
            } header: {
                Text(title.localized)
            } footer: {
                if let footnote { SettingsFootnote(footnote) }
            }
        } else if let error = data.instructionsError {
            Section(title) { SettingsValueRow("Unavailable".localized, detail: error, value: "") }
        }
    }
}
