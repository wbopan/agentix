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
            let reviewPermsMod = reviewPerms != (d?.agyReviewPermissions ?? SettingsDefaults.agyReviewPermissions)
            SettingsPolicyDisplayRow(
                title: "Native Tool Permission Review",
                subtitle: reviewPerms
                    ? "New hosts omit --dangerously-skip-permissions and prompt you to approve tool calls"
                    : "Off by default: native tool permissions are skipped on new hosts via --dangerously-skip-permissions",
                value: reviewPerms ? "Ask User" : "Bypassed",
                statusLabel: data.policyStatusLabel(isModified: reviewPermsMod),
                isModified: reviewPermsMod
            )
            SettingsRowDivider()
            let agyCompactOn = p.effectiveAgyCompactEnabled(defaults: d)
            let agyCompactK = p.effectiveAgyCompactThresholdK(defaults: d)
            let agyCompactMod = agyCompactOn != (d?.agyCompactEnabled ?? SettingsDefaults.agyCompactEnabled)
                || agyCompactK != ((d?.agyCompactTokens ?? d?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000)
            SettingsPolicyDisplayRow(
                title: "Silent /compact at Context Limit",
                subtitle: "Triggers between turns with 30m success and 60m failure cooldown",
                value: agyCompactOn ? "\(agyCompactK)K" : "Off",
                statusLabel: data.policyStatusLabel(isModified: agyCompactMod),
                isModified: agyCompactMod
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
        let configured = data.runtime.envConfig?.field("runtime.claude_code") ?? ""
        return configured.isEmpty ? "Managed by runner" : configured
    }

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let compactK = p.effectiveClaudeCompactThresholdK(defaults: d)
        let defaultCompactK = (d?.claudeCompactTokens ?? d?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000
        let compactModified = compactK != defaultCompactK
        let mode = p.effectiveClaudeMode(defaults: d)
        let modeMod = mode != (d?.claudeMode ?? SettingsDefaults.claudeMode)
        let thinking = p.effectiveClaudeThinkingDisplay(defaults: d)
        let thinkingMod = thinking != (d?.claudeThinkingDisplay ?? SettingsDefaults.claudeThinkingDisplay)
        let dialogMin = p.effectiveClaudeDialogMinutes(defaults: d)

        // 1. Defaults & Accounts
        SettingsCardSection(title: "Defaults & Accounts", scope: "Synced to Hub") {
            let modelModified = (p.claudeDefaultModel?.isEmpty == false)
            SettingsPolicyDisplayRow(
                title: "Default Model & Effort",
                subtitle: "Applied when spawning new Claude Code sessions without an explicit model",
                value: activeDefaultModel,
                statusLabel: data.policyStatusLabel(isModified: modelModified),
                isModified: modelModified
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Official & Custom Gateway Slots",
                subtitle: slotSummary,
                value: "\(claudeAccounts.count) active",
                statusLabel: cliVersion
            )
            ForEach(claudeAccounts) { acct in
                SettingsRowDivider()
                EngineAccountRow(
                    account: acct,
                    badge: acct.isGateway ? "Gateway" : "Official",
                    tint: acct.isGateway ? .purple : .engineClaude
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
            SettingsPolicyDisplayRow(
                title: "Permission Mode",
                subtitle: "Applied to new and resumed Claude Code sessions",
                value: SettingsPolicies.formatClaudeMode(mode),
                statusLabel: data.policyStatusLabel(isModified: modeMod),
                isModified: modeMod
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Thinking Display",
                subtitle: "Controls how Claude reasoning blocks appear in transcripts",
                value: SettingsPolicies.formatClaudeThinkingDisplay(thinking),
                statusLabel: data.policyStatusLabel(isModified: thinkingMod),
                isModified: thinkingMod
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Auto-Compact Threshold",
                subtitle: "Passed via --autocompact; smaller windows cap automatically at 80%",
                value: "\(compactK)K",
                statusLabel: data.policyStatusLabel(isModified: compactModified),
                isModified: compactModified
            )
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
        let configured = data.runtime.envConfig?.field("runtime.codex") ?? ""
        return configured.isEmpty ? "Managed by runner" : configured
    }

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let mode = p.effectiveCodexMode(defaults: d)
        let modeMod = mode != (d?.codexMode ?? SettingsDefaults.codexMode)
        let docBytes = p.effectiveCodexProjectDocBytes(defaults: d)
        let docMod = docBytes != (d?.codexProjectDocBytes ?? SettingsDefaults.codexProjectDocBytes)
        let compactK = p.effectiveCodexCompactThresholdK(defaults: d)
        let defaultCompactK = (d?.codexCompactTokens ?? d?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000
        let compactMod = compactK != defaultCompactK
        let filterMcp = p.effectiveCodexFilterMcpConflicts(defaults: d)
        let filterMcpMod = filterMcp != (d?.codexFilterMcpConflicts ?? SettingsDefaults.codexFilterMcpConflicts)
        let refreshHours = p.effectiveCodexRefreshHours(defaults: d)
        let cooldownSecs = p.effectiveCodexCooldownSeconds(defaults: d)

        // 1. Defaults & Accounts
        SettingsCardSection(title: "Defaults & Accounts", scope: "Synced to Hub") {
            let modelModified = (p.codexDefaultModel?.isEmpty == false)
            SettingsPolicyDisplayRow(
                title: "Default Model & Reasoning Effort",
                subtitle: "Applied when spawning new Codex sessions without an explicit model",
                value: activeDefaultModel,
                statusLabel: data.policyStatusLabel(isModified: modelModified),
                isModified: modelModified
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
            SettingsPolicyDisplayRow(
                title: "Agent Access Mode",
                subtitle: "Execution sandbox mode passed to Codex sessions",
                value: SettingsPolicies.formatCodexMode(mode),
                statusLabel: data.policyStatusLabel(isModified: modeMod),
                isModified: modeMod
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Auto-Compact Threshold",
                subtitle: "Per-engine compaction target inherited from global policy unless overridden",
                value: "\(compactK)K",
                statusLabel: data.policyStatusLabel(isModified: compactMod),
                isModified: compactMod
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Project Doc Max Size",
                subtitle: "codex-shared/config.toml project_doc_max_bytes cap",
                value: SettingsPolicies.formatBytesKB(docBytes),
                statusLabel: data.policyStatusLabel(isModified: docMod),
                isModified: docMod
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Filter MCP Name Conflicts",
                subtitle: "Strips colliding MCP tool names on new Codex host launches",
                value: filterMcp ? "Enabled" : "Off",
                statusLabel: data.policyStatusLabel(isModified: filterMcpMod),
                isModified: filterMcpMod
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

private struct EngineAccountRow: View {
    let account: EngineAccount
    let badge: String
    let tint: Color

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(account.name)
                    .font(isMac ? .subheadline : .body)
                    .foregroundStyle(.primary)
                let sub = [account.email, account.model].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " / ")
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
