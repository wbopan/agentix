import AgentixCore
import SwiftUI

// MARK: - Group 2: Engines (Symmetrical 4-Section First-Class Panes: Antigravity / Claude Code / Codex)

struct AntigravityEnginePane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    private var agyRules: [InstructionRuleItem] {
        data.instructions(forEngine: "antigravity")
    }

    private var agyAccounts: [EngineAccount] {
        model.meta?.resolvedAgyEngines ?? []
    }

    var body: some View {
        let agyOnlyKeys: Set<String> = [
            "agentMode", "toolPermission", "artifactReviewPolicy",
            "useG1Credits", "allowNonWorkspaceAccess", "enableTerminalSandbox",
        ]

        // 1. Defaults & Accounts
        SettingsCardSection(title: "Defaults & Accounts", scope: "Antigravity only") {
            if let config = data.config.value {
                if let modelSetting = config.settings.first(where: { $0.key == "defaultModel" }),
                   let options = modelSetting.options {
                    let families = ModelFamily.group(options.map { ($0.value, $0.label) })
                    modelRows(setting: modelSetting, families: families)
                    SettingsRowDivider()
                }
                SettingsPolicyDisplayRow(
                    title: "Antigravity CLI Version",
                    subtitle: agyAccounts.isEmpty ? nil : "\(agyAccounts.count) active account slot\(agyAccounts.count == 1 ? "" : "s")",
                    value: config.version.isEmpty ? "Unknown" : config.version,
                    statusLabel: "Installed"
                )
            } else if data.config.error == nil {
                SettingsInlineLoadingRow()
            }

            if !agyAccounts.isEmpty {
                ForEach(agyAccounts) { acct in
                    SettingsRowDivider()
                    EngineAccountRow(account: acct, badge: "HOME shim", tint: .engineAntigravity)
                }
            }
        }

        // 2. Instructions & Rules
        EngineInstructionsSection(
            title: "Instructions & Rules",
            scope: "24 KB per-file cap",
            rules: agyRules,
            loaded: data.instructionsLoaded,
            error: data.instructionsError,
            onEditRule: onEditRule
        )

        // 3. Execution & Permissions
        SettingsCardSection(title: "Execution & Permissions", scope: "Antigravity only") {
            let p = data.policies
            let d = data.policiesDefaults
            let reviewPerms = p.effectiveAgyReviewPermissions(defaults: d)
            let reviewPermsMod = p.agyReviewPermissions != nil
                && reviewPerms != (d?.agyReviewPermissions ?? SettingsDefaults.agyReviewPermissions)
            SettingsPolicyToggleRow(
                title: "Native Tool Permission Review",
                subtitle: reviewPerms
                    ? "New hosts omit --dangerously-skip-permissions and prompt you to approve tool calls"
                    : "Off by default: native tool permissions are skipped on new hosts via --dangerously-skip-permissions",
                value: reviewPerms,
                isModified: reviewPermsMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.agyReviewPermissions = val } },
                onReset: { data.savePolicy(model) { $0.agyReviewPermissions = nil } }
            )
            SettingsRowDivider()
            let agyCompactOn = p.effectiveAgyCompactEnabled(defaults: d)
            let agyCompactOnMod = p.agyCompactEnabled != nil
                && agyCompactOn != (d?.agyCompactEnabled ?? SettingsDefaults.agyCompactEnabled)
            SettingsPolicyToggleRow(
                title: "Silent /compact Between Turns",
                subtitle: "Automatically compacts long Antigravity sessions with 30m success and 60m failure cooldown",
                value: agyCompactOn,
                isModified: agyCompactOnMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.agyCompactEnabled = val } },
                onReset: { data.savePolicy(model) { $0.agyCompactEnabled = nil } }
            )
            SettingsRowDivider()
            let globalCompactK = p.effectiveAutoCompactThresholdK(defaults: d)
            let agyCompactSelected = p.agyCompactTokens ?? 0
            let agyCompactOptions = SettingsEngineHelpers.compactTokenOptions(
                currentOverride: p.agyCompactTokens,
                globalK: globalCompactK
            )
            SettingsPolicyChoiceRow(
                title: "Antigravity Compact Threshold",
                subtitle: "Overrides the global compaction limit for Antigravity sessions",
                value: agyCompactSelected,
                displayValue: agyCompactOn ? "\(p.effectiveAgyCompactThresholdK(defaults: d))K" : "Off",
                options: agyCompactOptions,
                isModified: p.agyCompactTokens != nil,
                editable: data.policiesBackendAvailable,
                disabled: !agyCompactOn,
                onChange: { val in data.savePolicy(model) { $0.agyCompactTokens = val == 0 ? nil : val } },
                onReset: { data.savePolicy(model) { $0.agyCompactTokens = nil } }
            )

            if let config = data.config.value {
                let choices = config.settings.filter { agyOnlyKeys.contains($0.key) && $0.options != nil }
                let toggles = config.settings.filter { agyOnlyKeys.contains($0.key) && $0.options == nil }
                ForEach(choices) { setting in
                    SettingsRowDivider()
                    if let options = setting.options {
                        SettingsControlRow(setting.label) {
                            Picker(setting.label, selection: Binding(
                                get: { setting.choice },
                                set: { data.save(model, setting.key, $0) }
                            )) {
                                ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
                            }
                            .frame(maxWidth: isMac ? 180 : nil)
                        }
                    }
                }
                ForEach(toggles) { setting in
                    SettingsRowDivider()
                    SettingsToggleRow(
                        setting.label,
                        isOn: Binding(
                            get: { setting.on },
                            set: { data.save(model, setting.key, $0) }
                        )
                    )
                }
                if !config.trusted.isEmpty {
                    SettingsRowDivider()
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Trusted Folders")
                            .font(isMac ? .subheadline : .body)
                            .foregroundStyle(.primary)
                        ForEach(config.trusted, id: \.self) { folder in
                            Text(folder)
                                .font(.caption.monospaced())
                                .foregroundStyle(Color.ink2)
                                .textSelection(.enabled)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, isMac ? 14 : 0)
                    .padding(.vertical, isMac ? 9 : 4)
                }
            } else if data.config.error == nil {
                SettingsInlineLoadingRow()
            } else {
                SettingsPolicyDisplayRow(
                    title: "Antigravity Settings",
                    subtitle: data.config.error,
                    value: "Unavailable",
                    statusLabel: "Runner offline"
                )
            }
        }

        // 4. Built-in Guards
        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "agy-offline", name: "Offline startup auto-restart", value: "Max 3x"),
            SettingsGuardItem(id: "agy-stall", name: "Stalled session cancel_idle recovery", value: "Active"),
            SettingsGuardItem(id: "agy-drain", name: "Binary upgrade idle drain", value: "Auto"),
            SettingsGuardItem(id: "agy-hook", name: "Hook blocks built-in swarm & schedule", value: "30m MCP cache"),
        ])
    }

    @ViewBuilder
    private func modelRows(setting: AgySetting, families: [ModelFamily]) -> some View {
        let family = families.first { $0.variants.contains { $0.value == setting.choice } }
        let effort = family?.variants.first { $0.value == setting.choice }?.effort

        SettingsControlRow("Default Model") {
            Picker("Default Model", selection: Binding(
                get: { family?.name ?? "" },
                set: { name in
                    if let f = families.first(where: { $0.name == name }) {
                        data.save(model, setting.key, f.closest(to: effort).value)
                    }
                }
            )) {
                ForEach(families, id: \.name) { Text($0.name).tag($0.name) }
            }
            .frame(maxWidth: isMac ? 190 : nil)
        }

        if let family, family.variants.contains(where: { $0.effort != nil }) {
            SettingsRowDivider()
            SettingsControlRow("Default Effort") {
                Picker("Default Effort", selection: Binding(
                    get: { setting.choice },
                    set: { data.save(model, setting.key, $0) }
                )) {
                    ForEach(family.variants, id: \.value) { Text(ModelFamily.effortLabel($0.effort)).tag($0.value) }
                }
                .disabled(family.variants.count < 2)
                .frame(maxWidth: isMac ? 140 : nil)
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

    private var gatewayAccounts: [EngineAccount] {
        claudeAccounts.filter(\.isGateway)
    }

    private var claudeRules: [InstructionRuleItem] {
        data.instructions(forEngine: "claude")
    }

    private var activeDefaultModel: String {
        if let override = data.policies.claudeDefaultModel, !override.isEmpty { return override }
        return officialAccounts.first?.model ?? claudeAccounts.first?.model ?? "opus@medium"
    }

    private var cliVersion: String {
        if let v = data.config.value?.runtime?.claudeVersion, !v.isEmpty { return v }
        let configured = data.runtime.envConfig?.field("runtime.claude_code") ?? ""
        return configured.isEmpty ? "Managed by runner" : configured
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
        let globalCompactK = p.effectiveAutoCompactThresholdK(defaults: d)
        let mode = p.effectiveClaudeMode(defaults: d)
        let modeMod = p.claudeMode != nil && mode != (d?.claudeMode ?? SettingsDefaults.claudeMode)
        let thinking = p.effectiveClaudeThinkingDisplay(defaults: d)
        let thinkingMod = p.claudeThinkingDisplay != nil
            && thinking != (d?.claudeThinkingDisplay ?? SettingsDefaults.claudeThinkingDisplay)
        let dialogMin = p.effectiveClaudeDialogMinutes(defaults: d)
        let dialogMod = p.claudeDialogMinutes != nil
            && dialogMin != (d?.claudeDialogMinutes ?? SettingsDefaults.claudeDialogMinutes)

        // 1. Defaults & Accounts
        SettingsCardSection(title: "Defaults & Accounts", scope: "Synced to Hub") {
            let selectedModel = p.claudeDefaultModel ?? ""
            let modelModified = !selectedModel.isEmpty
            SettingsPolicyChoiceRow(
                title: "Default Model & Effort",
                subtitle: "Applied when spawning new Claude Code sessions without an explicit model",
                value: selectedModel,
                displayValue: activeDefaultModel,
                options: claudeModelOptions,
                isModified: modelModified,
                editable: data.policiesBackendAvailable,
                pickerWidth: 220,
                onChange: { val in data.savePolicy(model) { $0.claudeDefaultModel = val.isEmpty ? nil : val } },
                onReset: { data.savePolicy(model) { $0.claudeDefaultModel = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Official & Custom Gateway Slots",
                subtitle: slotSummary,
                value: "\(claudeAccounts.count) active",
                statusLabel: cliVersion
            )
            let gwBySlot = Dictionary(
                (data.config.value?.runtime?.claudeGateways ?? []).map { ($0.slot, $0) },
                uniquingKeysWith: { _, last in last }
            )
            let accountIDs = Set(claudeAccounts.map(\.id))
            ForEach(claudeAccounts) { acct in
                SettingsRowDivider()
                let gw = gwBySlot[acct.id]
                let extra: String? = gw.map { info in
                    let parts = [info.model, info.context.map { "\($0 / 1_000)K" }]
                        .compactMap { $0?.isEmpty == false ? $0 : nil }
                    return parts.joined(separator: " / ")
                }
                EngineAccountRow(
                    account: acct,
                    badge: acct.isGateway ? "Gateway" : "Official",
                    tint: acct.isGateway ? .purple : .engineClaude,
                    detailOverride: (extra?.isEmpty == false) ? extra : nil
                )
            }
            let orphanGateways = (data.config.value?.runtime?.claudeGateways ?? []).filter { !accountIDs.contains($0.slot) }
            ForEach(orphanGateways) { gw in
                SettingsRowDivider()
                let ctxText = gw.context.map { "\($0 / 1_000)K" } ?? "Default"
                SettingsPolicyDisplayRow(
                    title: gw.slot,
                    subtitle: gw.model ?? "Default gateway model",
                    value: ctxText,
                    statusLabel: "Gateway"
                )
            }
        }

        // 2. Instructions & Rules
        EngineInstructionsSection(
            title: "Instructions & Rules",
            scope: "200 KB budget",
            rules: claudeRules,
            loaded: data.instructionsLoaded,
            error: data.instructionsError,
            onEditRule: onEditRule
        )

        // 3. Execution & Permissions
        SettingsCardSection(title: "Execution & Permissions", scope: "Claude Code only") {
            SettingsPolicyChoiceRow(
                title: "Permission Mode",
                subtitle: "Applied to new and resumed Claude Code sessions",
                value: mode,
                displayValue: SettingsPolicies.formatClaudeMode(mode),
                options: [
                    ("bypassPermissions", "Bypass Permissions"),
                    ("acceptEdits", "Accept Edits"),
                    ("auto", "Auto"),
                    ("plan", "Plan"),
                    ("default", "Default"),
                ],
                isModified: modeMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.claudeMode = val } },
                onReset: { data.savePolicy(model) { $0.claudeMode = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyChoiceRow(
                title: "Thinking Display",
                subtitle: "Controls how Claude reasoning blocks appear in transcripts (new hosts)",
                value: thinking,
                displayValue: SettingsPolicies.formatClaudeThinkingDisplay(thinking),
                options: [
                    ("summarized", "Summarized"),
                    ("omitted", "Omitted"),
                ],
                isModified: thinkingMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.claudeThinkingDisplay = val } },
                onReset: { data.savePolicy(model) { $0.claudeThinkingDisplay = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyChoiceRow(
                title: "Auto-Compact Threshold",
                subtitle: "Passed via --autocompact; smaller windows cap automatically at 80%",
                value: p.claudeCompactTokens ?? 0,
                displayValue: "\(p.effectiveClaudeCompactThresholdK(defaults: d))K",
                options: SettingsEngineHelpers.compactTokenOptions(
                    currentOverride: p.claudeCompactTokens,
                    globalK: globalCompactK
                ),
                isModified: p.claudeCompactTokens != nil,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.claudeCompactTokens = val == 0 ? nil : val } },
                onReset: { data.savePolicy(model) { $0.claudeCompactTokens = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyIntRow(
                title: "Dialog Timeout Guard",
                subtitle: "Auto-cancels stalled interactive Claude permission dialogs after this window",
                value: dialogMin,
                presets: [10, 15, 30, 60, 120],
                format: { "\($0)m" },
                isModified: dialogMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.claudeDialogMinutes = val } },
                onReset: { data.savePolicy(model) { $0.claudeDialogMinutes = nil } }
            )
            if let gwPlugins = data.config.value?.runtime?.gatewayPlugins, !gwPlugins.isEmpty {
                let allowedSet = Set(p.gatewayPlugins ?? gwPlugins)
                let narrowed = p.gatewayPlugins != nil
                SettingsRowDivider()
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        HStack(spacing: 6) {
                            Text("Gateway Plugin Allowlist")
                                .font(isMac ? .subheadline : .body)
                                .foregroundStyle(.primary)
                            if narrowed { SettingsModifiedDot() }
                        }
                        Spacer()
                        if narrowed, data.policiesBackendAvailable {
                            Button("Reset") {
                                data.savePolicy(model) { $0.gatewayPlugins = nil }
                            }
                            .buttonStyle(.plain)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.accentColor)
                        }
                    }
                    Text("Narrows which plugins are exposed to Anthropic-compatible gateway slots (new hosts)")
                        .font(.caption)
                        .foregroundStyle(Color.ink2)
                    ForEach(gwPlugins, id: \.self) { pluginName in
                        let isEnabled = allowedSet.contains(pluginName)
                        HStack {
                            Text(pluginName)
                                .font(.caption.monospaced())
                                .foregroundStyle(.primary)
                            Spacer()
                            if data.policiesBackendAvailable {
                                Toggle(pluginName, isOn: Binding(
                                    get: { isEnabled },
                                    set: { on in
                                        data.savePolicy(model) { pol in
                                            var next = Set(pol.gatewayPlugins ?? gwPlugins)
                                            if on { next.insert(pluginName) } else { next.remove(pluginName) }
                                            let ordered = gwPlugins.filter { next.contains($0) }
                                            pol.gatewayPlugins = (ordered.count == gwPlugins.count) ? nil : ordered
                                        }
                                    }
                                ))
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .controlSize(isMac ? .small : .regular)
                            } else {
                                Text(isEnabled ? "Enabled" : "Off")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(Color.ink2)
                            }
                        }
                    }
                }
                .padding(.horizontal, isMac ? 14 : 0)
                .padding(.vertical, isMac ? 9 : 4)
            }
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Suppress Built-in AutoMemory & Cron",
                subtitle: "Prevents conflict with Agentix Wiki and scheduled board posts",
                value: "Enabled",
                statusLabel: "Enforced"
            )
        }

        // 4. Built-in Guards
        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "cl-oauth", name: "OAuth keepalive & renew", value: "6h"),
            SettingsGuardItem(id: "cl-dialog", name: "Dialog timeout guard", value: "\(dialogMin)m"),
            SettingsGuardItem(id: "cl-gw", name: "Gateway isolated config home", value: "~/.claude-gw"),
            SettingsGuardItem(id: "cl-wiki", name: "Wiki directory filter", value: "Enforced"),
        ])
    }

    private var slotSummary: String {
        if claudeAccounts.isEmpty { return "No Claude Code slots reported by runner" }
        return "\(officialAccounts.count) official, \(gatewayAccounts.count) gateway"
    }
}

struct CodexEnginePane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    private var codexAccounts: [EngineAccount] {
        model.meta?.resolvedCodexEngines ?? []
    }

    private var codexRules: [InstructionRuleItem] {
        data.instructions(forEngine: "codex")
    }

    private var activeDefaultModel: String {
        if let override = data.policies.codexDefaultModel, !override.isEmpty { return override }
        return codexAccounts.first?.model ?? "Default"
    }

    private var cliVersion: String {
        if let v = data.config.value?.runtime?.codexVersion, !v.isEmpty { return v }
        let configured = data.runtime.envConfig?.field("runtime.codex") ?? ""
        return configured.isEmpty ? "Managed by runner" : configured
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
        let globalCompactK = p.effectiveAutoCompactThresholdK(defaults: d)
        let mode = p.effectiveCodexMode(defaults: d)
        let modeMod = p.codexMode != nil && mode != (d?.codexMode ?? SettingsDefaults.codexMode)
        let docBytes = p.effectiveCodexProjectDocBytes(defaults: d)
        let docMod = p.codexProjectDocBytes != nil
        let filterMcp = p.effectiveCodexFilterMcpConflicts(defaults: d)
        let filterMcpMod = p.codexFilterMcpConflicts != nil
            && filterMcp != (d?.codexFilterMcpConflicts ?? SettingsDefaults.codexFilterMcpConflicts)
        let refreshHours = p.effectiveCodexRefreshHours(defaults: d)
        let refreshMod = p.codexRefreshHours != nil
            && refreshHours != (d?.codexRefreshHours ?? SettingsDefaults.codexRefreshHours)
        let cooldownSecs = p.effectiveCodexCooldownSeconds(defaults: d)
        let cooldownMod = p.codexCooldownSeconds != nil
            && cooldownSecs != (d?.codexCooldownSeconds ?? SettingsDefaults.codexCooldownSeconds)

        // 1. Defaults & Accounts
        SettingsCardSection(title: "Defaults & Accounts", scope: "Synced to Hub") {
            let selectedModel = p.codexDefaultModel ?? ""
            let modelModified = !selectedModel.isEmpty
            SettingsPolicyChoiceRow(
                title: "Default Model & Reasoning Effort",
                subtitle: "Applied when spawning new Codex sessions without an explicit model",
                value: selectedModel,
                displayValue: activeDefaultModel,
                options: codexModelOptions,
                isModified: modelModified,
                editable: data.policiesBackendAvailable,
                pickerWidth: 220,
                onChange: { val in data.savePolicy(model) { $0.codexDefaultModel = val.isEmpty ? nil : val } },
                onReset: { data.savePolicy(model) { $0.codexDefaultModel = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Codex Accounts & Token Sources",
                subtitle: codexAccounts.isEmpty ? "No Codex accounts reported by runner" : "\(codexAccounts.count) configured account\(codexAccounts.count == 1 ? "" : "s")",
                value: "\(codexAccounts.count) active",
                statusLabel: cliVersion
            )
            ForEach(codexAccounts) { acct in
                SettingsRowDivider()
                EngineAccountRow(account: acct, badge: "Codex", tint: .engineCodex)
            }
        }

        // 2. Instructions & Rules
        EngineInstructionsSection(
            title: "Instructions & Rules",
            scope: "Shared & Codex rules",
            rules: codexRules,
            loaded: data.instructionsLoaded,
            error: data.instructionsError,
            onEditRule: onEditRule
        )

        // 3. Execution & Native Config
        SettingsCardSection(title: "Execution & Native Config", scope: "Codex only") {
            SettingsPolicyChoiceRow(
                title: "Agent Access Mode",
                subtitle: "Execution sandbox mode passed to Codex sessions",
                value: mode,
                displayValue: SettingsPolicies.formatCodexMode(mode),
                options: [
                    ("agent-full-access", "Full Access"),
                    ("agent", "Agent"),
                    ("workspace-write", "Workspace Write"),
                    ("read-only", "Read-Only"),
                ],
                isModified: modeMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexMode = val } },
                onReset: { data.savePolicy(model) { $0.codexMode = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyChoiceRow(
                title: "Auto-Compact Threshold",
                subtitle: "Retains Codex native window unless explicitly overridden (new hosts)",
                value: p.codexCompactTokens ?? 0,
                displayValue: p.codexCompactTokens != nil ? "\(p.effectiveCodexCompactThresholdK(defaults: d))K" : "Native",
                options: SettingsEngineHelpers.compactTokenOptions(
                    currentOverride: p.codexCompactTokens,
                    globalK: globalCompactK,
                    inheritLabel: "Native window"
                ),
                isModified: p.codexCompactTokens != nil,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexCompactTokens = val == 0 ? nil : val } },
                onReset: { data.savePolicy(model) { $0.codexCompactTokens = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyIntRow(
                title: "Project Doc Max Size",
                subtitle: "codex-shared/config.toml project_doc_max_bytes cap (new hosts)",
                value: docBytes,
                presets: [65_536, 131_072, 262_144, 524_288, 1_048_576],
                format: SettingsPolicies.formatBytesKB,
                isModified: docMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexProjectDocBytes = val } },
                onReset: { data.savePolicy(model) { $0.codexProjectDocBytes = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyToggleRow(
                title: "Filter MCP Name Conflicts",
                subtitle: "Strips colliding MCP tool names on new Codex host launches",
                value: filterMcp,
                isModified: filterMcpMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexFilterMcpConflicts = val } },
                onReset: { data.savePolicy(model) { $0.codexFilterMcpConflicts = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyIntRow(
                title: "OAuth Refresh Interval",
                subtitle: "Periodic Codex token keepalive refresh cadence",
                value: refreshHours,
                presets: [2, 4, 6, 12, 24],
                format: { "\($0)h" },
                isModified: refreshMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexRefreshHours = val } },
                onReset: { data.savePolicy(model) { $0.codexRefreshHours = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyIntRow(
                title: "Gateway 401 Cooldown",
                subtitle: "Cooldown between automatic Codex token recovery attempts",
                value: cooldownSecs,
                presets: [30, 60, 120, 300, 600],
                format: { "\($0)s" },
                isModified: cooldownMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.codexCooldownSeconds = val } },
                onReset: { data.savePolicy(model) { $0.codexCooldownSeconds = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Disable Native Codex Memories",
                subtitle: "Keeps shared Agentix Wiki as the single source of memory",
                value: "Enabled",
                statusLabel: "Enforced"
            )
        }

        // 4. Built-in Guards
        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "cx-401", name: "Gateway 401 token auto-recovery", value: "\(cooldownSecs)s cooldown"),
            SettingsGuardItem(id: "cx-refresh", name: "OAuth token refresh interval", value: "\(refreshHours)h"),
            SettingsGuardItem(id: "cx-auth", name: "Force ChatGPT login (strip API key)", value: "Enforced"),
            SettingsGuardItem(id: "cx-cache", name: "Cached per-model effort map", value: "models_cache"),
            SettingsGuardItem(id: "cx-rules", name: "Deduplicated system prompt rules", value: "Active"),
        ])
    }
}

// MARK: - Shared Engine Helpers

private enum SettingsEngineHelpers {
    static func compactTokenOptions(
        currentOverride: Int?,
        globalK: Int,
        inheritLabel: String? = nil
    ) -> [(Int, String)] {
        var presets = [200_000, 300_000, 400_000, 500_000, 750_000, 1_000_000]
        if let cur = currentOverride, cur > 0, !presets.contains(cur) {
            presets.append(cur)
            presets.sort()
        }
        var out: [(Int, String)] = [(0, inheritLabel ?? "Inherit global (\(globalK)K)")]
        for tok in presets {
            let label = tok >= 1_000_000 && tok % 1_000_000 == 0 ? "\(tok / 1_000_000)M" : "\(tok / 1_000)K"
            out.append((tok, label))
        }
        return out
    }
}

private struct EngineAccountRow: View {
    let account: EngineAccount
    let badge: String
    let tint: Color
    var detailOverride: String? = nil

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(account.name)
                    .font(isMac ? .subheadline : .body)
                    .foregroundStyle(.primary)
                let sub = detailOverride ?? [account.email, account.model].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " / ")
                if !sub.isEmpty {
                    Text(sub)
                        .font(.caption)
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            Text(badge)
                .font(.caption2.weight(.medium))
                .foregroundStyle(tint)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(tint.opacity(0.13), in: .rect(cornerRadius: Corner.mark))
        }
        .padding(.horizontal, isMac ? 14 : 0)
        .padding(.vertical, isMac ? 8 : 2)
    }
}

struct EngineInstructionsSection: View {
    let title: String
    let scope: String
    let rules: [InstructionRuleItem]
    let loaded: Bool
    let error: String?
    let onEditRule: (InstructionRuleItem) -> Void

    var body: some View {
        SettingsCardSection(title: title, scope: scope) {
            if let error, rules.isEmpty {
                SettingsPolicyDisplayRow(
                    title: "Instructions unavailable",
                    subtitle: error,
                    value: "Offline",
                    statusLabel: "Runner"
                )
            } else if rules.isEmpty {
                SettingsPolicyDisplayRow(
                    title: loaded ? "No engine-specific instruction files" : "No instruction files loaded",
                    subtitle: loaded
                        ? "Shared instructions live in Memory & Rules"
                        : "Connect to a runner to read and edit instruction files",
                    value: "0 files",
                    statusLabel: "Runner"
                )
            } else {
                ForEach(Array(rules.enumerated()), id: \.element.id) { idx, rule in
                    if idx > 0 { SettingsRowDivider() }
                    SettingsActionRow(
                        title: rule.title,
                        subtitle: rule.path,
                        badge: rule.sizeSummary,
                        isMonospacedBadge: true
                    ) {
                        onEditRule(rule)
                    }
                }
            }
        }
    }
}

struct SettingsInlineLoadingRow: View {
    var body: some View {
        HStack {
            Spacer()
            NativeSpinner(size: 16)
            Spacer()
        }
        .padding(.vertical, 16)
    }
}
