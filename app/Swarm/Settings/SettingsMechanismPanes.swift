import AgentixCore
import SwiftUI

// MARK: - Group 3: Mechanisms (Context & Lifecycle, Coordination, Memory & Rules)

struct ContextLifecyclePane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let recycleOn = p.effectiveRecycleEnabled(defaults: d)
        let idleMin = p.effectiveRecycleIdleMinutes(defaults: d)
        let tokens = p.recycleTokens ?? d?.recycleTokens ?? SettingsDefaults.recycleTokens
        let compactTok = p.compactTokens ?? d?.compactTokens ?? SettingsDefaults.compactTokens
        let resumeMax = p.effectiveRestartAutoResumeMax(defaults: d)

        SettingsCardSection(title: "Idle Session Recycle", scope: "Hub policy / 50-ver history") {
            let recycleMod = p.recycleEnabled != nil
                && recycleOn != (d?.recycleEnabled ?? SettingsDefaults.recycleEnabled)
            SettingsPolicyToggleRow(
                title: "Cold-Boundary Auto-Recycle",
                subtitle: "Starts a fresh session with structured handoff when idle and large",
                value: recycleOn,
                isModified: recycleMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.recycleEnabled = val } },
                onReset: { data.savePolicy(model) { $0.recycleEnabled = nil } }
            )
            SettingsRowDivider()
            let idleMod = p.recycleIdleMinutes != nil
                && idleMin != (d?.recycleIdleMinutes ?? SettingsDefaults.recycleIdleMinutes)
            SettingsPolicyIntRow(
                title: "Idle Threshold",
                subtitle: "Minimum quiet time before recycling a session",
                value: idleMin,
                presets: [15, 30, 60, 120, 240, 480],
                format: { $0 >= 60 && $0 % 60 == 0 ? "\($0 / 60)h (\($0)m)" : "\($0)m" },
                isModified: idleMod,
                editable: data.policiesBackendAvailable,
                disabled: !recycleOn,
                onChange: { val in data.savePolicy(model) { $0.recycleIdleMinutes = val } },
                onReset: { data.savePolicy(model) { $0.recycleIdleMinutes = nil } }
            )
            SettingsRowDivider()
            let tokensMod = p.recycleTokens != nil
                && tokens != (d?.recycleTokens ?? SettingsDefaults.recycleTokens)
            SettingsPolicyIntRow(
                title: "Context Size Threshold",
                subtitle: "Sessions smaller than this stay warm without recycling",
                value: tokens,
                presets: [80_000, 120_000, 180_000, 250_000, 350_000, 500_000],
                format: { "\($0 / 1_000)K" },
                isModified: tokensMod,
                editable: data.policiesBackendAvailable,
                disabled: !recycleOn,
                onChange: { val in data.savePolicy(model) { $0.recycleTokens = val } },
                onReset: { data.savePolicy(model) { $0.recycleTokens = nil } }
            )
        }

        SettingsCardSection(title: "Compaction & Recovery", scope: "All 3 engines") {
            let compactMod = p.compactTokens != nil
                && compactTok != (d?.compactTokens ?? SettingsDefaults.compactTokens)
            SettingsPolicyIntRow(
                title: "Global Auto-Compaction Limit",
                subtitle: "Default threshold inherited by engines; smaller windows cap at 80%",
                value: compactTok,
                presets: [200_000, 300_000, 400_000, 500_000, 750_000, 1_000_000],
                format: { $0 >= 1_000_000 && $0 % 1_000_000 == 0 ? "\($0 / 1_000_000)M" : "\($0 / 1_000)K" },
                isModified: compactMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.compactTokens = val } },
                onReset: { data.savePolicy(model) { $0.compactTokens = nil } }
            )
            SettingsRowDivider()
            let resumeMod = p.autoResumeMax != nil
                && resumeMax != (d?.autoResumeMax ?? SettingsDefaults.restartAutoResumeMax)
            SettingsPolicyIntRow(
                title: "Restart Auto-Resume",
                subtitle: "Automatically resumes turns interrupted by restarts (rolling 30m window; 0 disables)",
                value: resumeMax,
                presets: [0, 1, 2, 3, 5, 10],
                format: { $0 == 0 ? "Off" : "\($0)x / 30m" },
                isModified: resumeMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.autoResumeMax = val } },
                onReset: { data.savePolicy(model) { $0.autoResumeMax = nil } }
            )
        }

        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "ctx-move", name: "Cross-engine move handoff pack", value: "40K / 24K chars"),
            SettingsGuardItem(id: "ctx-unload", name: "Idle session memory unload", value: "15m"),
            SettingsGuardItem(id: "ctx-reap", name: "Host idle reap (normal / worktree)", value: "30m / 10m"),
            SettingsGuardItem(id: "ctx-rss", name: "Engine process RSS memory rotation", value: "1.5 GB / 2h"),
            SettingsGuardItem(id: "ctx-retry", name: "Undelivered input exponential retry", value: "5s / 6x max"),
            SettingsGuardItem(id: "ctx-archive", name: "Persistent Archive & Undo toast", value: "Cmd+Z enabled"),
        ])
    }
}

struct CoordinationPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    private var queuedSetting: AgySetting? {
        data.config.value?.settings.first(where: { $0.key == "queuedMessages" })
    }

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults

        SettingsCardSection(title: "Messaging & Delivery", scope: "All 3 engines") {
            if let setting = queuedSetting, let options = setting.options {
                let isModified = setting.choice != "send-immediately"
                SettingsControlRow(
                    setting.label,
                    subtitle: "Steer injects mid-turn across Antigravity, Claude Code, and Codex",
                    isModified: isModified,
                    onReset: { data.save(model, setting.key, "send-immediately") }
                ) {
                    Picker(setting.label, selection: Binding(
                        get: { setting.choice },
                        set: { data.save(model, setting.key, $0) }
                    )) {
                        ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
                    }
                    .frame(maxWidth: isMac ? 140 : nil)
                }
            } else {
                let steerVal = (model.meta?.steering ?? true) ? "Steer" : "Queue"
                SettingsPolicyDisplayRow(
                    title: "Message While Working",
                    subtitle: "Steer injects mid-turn across Antigravity, Claude Code, and Codex",
                    value: steerVal,
                    statusLabel: data.config.error == nil ? "Loading" : "Runner offline"
                )
            }

            SettingsRowDivider()
            let maxBubbles = p.effectiveBubbleSplitMax(defaults: d)
            let bubblesMod = p.maxBubbles != nil
                && maxBubbles != (d?.maxBubbles ?? SettingsDefaults.bubbleSplitMax)
            SettingsPolicyIntRow(
                title: "Smart Bubble Splitting",
                subtitle: "Splits multi-paragraph conversational replies into readable short bubbles",
                value: maxBubbles,
                presets: [1, 2, 3, 4, 5, 6],
                format: { $0 == 1 ? "Off (1 bubble)" : "Max \($0)" },
                isModified: bubblesMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.maxBubbles = val } },
                onReset: { data.savePolicy(model) { $0.maxBubbles = nil } }
            )
            SettingsRowDivider()
            let bounceMax = p.effectiveReplyGateUserBounceMax(defaults: d)
            let replyGateMod = p.replyGateMax != nil
                && bounceMax != (d?.replyGateMax ?? SettingsDefaults.replyGateUserBounceMax)
            SettingsPolicyIntRow(
                title: "Reply Gate (Missed-Reply Bounce)",
                subtitle: "Bounces silent turns back when explicit send_message or no_reply_needed is missing",
                value: bounceMax,
                presets: [0, 1, 2, 3, 5],
                format: { $0 == 0 ? "Off" : "\($0)x bounce" },
                isModified: replyGateMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.replyGateMax = val } },
                onReset: { data.savePolicy(model) { $0.replyGateMax = nil } }
            )
            SettingsRowDivider()
            let nudge = p.effectiveProgressNudge(defaults: d)
            let nudgeMod = p.progressNudge != nil
                && nudge != (d?.progressNudge ?? SettingsDefaults.progressNudge)
            SettingsPolicyChoiceRow(
                title: "Long-Turn Progress Nudge",
                subtitle: "Cadence for reminding quiet turns to post a short progress update",
                value: nudge,
                displayValue: SettingsPolicies.formatProgressNudge(nudge),
                options: [
                    ("off", "Off"),
                    ("active", "Active"),
                    ("standard", "Standard"),
                    ("relaxed", "Relaxed"),
                ],
                isModified: nudgeMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.progressNudge = val } },
                onReset: { data.savePolicy(model) { $0.progressNudge = nil } }
            )
        }

        SettingsCardSection(title: "Swarm Guards", scope: "Hub enforced") {
            let loopLimit = p.effectiveSubscriptionLoopLimit(defaults: d)
            let loopMod = p.subscriptionWakeLimit != nil
                && loopLimit != (d?.subscriptionWakeLimit ?? SettingsDefaults.subscriptionLoopLimit)
            SettingsPolicyIntRow(
                title: "Subscription Loop Breaker",
                subtitle: "Auto-unsubscribes peer loops exceeding non-user wake limit in 5 minutes",
                value: loopLimit,
                presets: [4, 6, 8, 12, 20, 50],
                format: { "\($0) / 5m" },
                isModified: loopMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.subscriptionWakeLimit = val } },
                onReset: { data.savePolicy(model) { $0.subscriptionWakeLimit = nil } }
            )
            SettingsRowDivider()
            let autoAttach = p.effectiveAutoAttachUserMessage(defaults: d)
            let autoAttachMod = p.autoAttach != nil
                && autoAttach != (d?.autoAttach ?? SettingsDefaults.autoAttachUserMessage)
            SettingsPolicyToggleRow(
                title: "Auto-Attach User Message on Handoff",
                subtitle: "Server-verified citation on spawn and immediate peer posts",
                value: autoAttach,
                isModified: autoAttachMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.autoAttach = val } },
                onReset: { data.savePolicy(model) { $0.autoAttach = nil } }
            )
            SettingsRowDivider()
            let quietMin = p.effectiveHoldingQuietMinutes(defaults: d)
            let quietMod = p.holdingQuietMinutes != nil
                && quietMin != (d?.holdingQuietMinutes ?? SettingsDefaults.holdingQuietMinutes)
            SettingsPolicyIntRow(
                title: "Holding Updates Quiet Window",
                subtitle: "Quiet period before waking a coordinator with batched peer updates",
                value: quietMin,
                presets: [1, 2, 5, 10, 15],
                format: { "\($0)m" },
                isModified: quietMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in
                    data.savePolicy(model) { pol in
                        pol.holdingQuietMinutes = val
                        if let curMax = pol.holdingMaxMinutes, curMax < val { pol.holdingMaxMinutes = val }
                    }
                },
                onReset: { data.savePolicy(model) { $0.holdingQuietMinutes = nil } }
            )
            SettingsRowDivider()
            let maxMin = p.effectiveHoldingMaxMinutes(defaults: d)
            let maxMod = p.holdingMaxMinutes != nil
                && maxMin != (d?.holdingMaxMinutes ?? SettingsDefaults.holdingMaxMinutes)
            SettingsPolicyIntRow(
                title: "Holding Updates Max Wait",
                subtitle: "Upper bound before forcing a coordinator wake for held peer updates",
                value: maxMin,
                presets: [5, 10, 15, 30, 60],
                format: { "\($0)m" },
                isModified: maxMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in
                    data.savePolicy(model) { pol in
                        pol.holdingMaxMinutes = val
                        if let curQuiet = pol.holdingQuietMinutes, curQuiet > val { pol.holdingQuietMinutes = val }
                    }
                },
                onReset: {
                    let defaultMax = d?.holdingMaxMinutes ?? SettingsDefaults.holdingMaxMinutes
                    data.savePolicy(model) { pol in
                        pol.holdingMaxMinutes = nil
                        if let curQuiet = pol.holdingQuietMinutes, curQuiet > defaultMax {
                            pol.holdingQuietMinutes = defaultMax
                        }
                    }
                }
            )
        }

        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "coord-sub", name: "Spawn auto-subscribe & turn-end join", value: "10s grace"),
            SettingsGuardItem(id: "coord-cite", name: "Citation budget & cycle guard", value: "8 msgs / 32K"),
            SettingsGuardItem(id: "coord-ci", name: "GitHub Actions CI watch webhook", value: "24h TTL"),
            SettingsGuardItem(id: "coord-hook", name: "Engine scheduler intercept hook", value: "Active"),
        ])
    }
}

struct MemoryRulesPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    private var sharedRules: [InstructionRuleItem] {
        data.instructions(forEngine: "shared")
    }

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults

        EngineInstructionsSection(
            title: "Shared Global Instructions",
            scope: "All engines",
            rules: sharedRules,
            loaded: data.instructionsLoaded,
            error: data.instructionsError,
            onEditRule: onEditRule
        )

        SettingsCardSection(title: "Wiki Automation & Recall", scope: "Runner host") {
            let watcherOn = p.effectiveMemoryWatcherEnabled(defaults: d)
            let watcherOnMod = p.memoryWatcherEnabled != nil
                && watcherOn != (d?.memoryWatcherEnabled ?? SettingsDefaults.memoryWatcherEnabled)
            SettingsPolicyToggleRow(
                title: "Wiki Memory Watcher",
                subtitle: "Scans new conversations every 60s and wakes memory maintenance",
                value: watcherOn,
                isModified: watcherOnMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.memoryWatcherEnabled = val } },
                onReset: { data.savePolicy(model) { $0.memoryWatcherEnabled = nil } }
            )
            SettingsRowDivider()
            let msgs = p.effectiveMemoryWatcherMessages(defaults: d)
            let msgsMod = p.memoryBatchSize != nil
                && msgs != (d?.memoryBatchSize ?? SettingsDefaults.memoryWatcherMessages)
            SettingsPolicyIntRow(
                title: "Watcher Batch Size",
                subtitle: "New user/assistant messages required to trigger an immediate sync",
                value: msgs,
                presets: [5, 10, 20, 30, 50],
                format: { "\($0) msgs" },
                isModified: msgsMod,
                editable: data.policiesBackendAvailable,
                disabled: !watcherOn,
                onChange: { val in data.savePolicy(model) { $0.memoryBatchSize = val } },
                onReset: { data.savePolicy(model) { $0.memoryBatchSize = nil } }
            )
            SettingsRowDivider()
            let quiet = p.effectiveMemoryWatcherQuietMinutes(defaults: d)
            let quietMod = p.memoryQuietMinutes != nil
                && quiet != (d?.memoryQuietMinutes ?? SettingsDefaults.memoryWatcherQuietMinutes)
            SettingsPolicyIntRow(
                title: "Watcher Quiet Window",
                subtitle: "Idle minutes before flushing smaller pending batches to Wiki maintenance",
                value: quiet,
                presets: [5, 10, 12, 20, 30, 60],
                format: { "\($0)m" },
                isModified: quietMod,
                editable: data.policiesBackendAvailable,
                disabled: !watcherOn,
                onChange: { val in data.savePolicy(model) { $0.memoryQuietMinutes = val } },
                onReset: { data.savePolicy(model) { $0.memoryQuietMinutes = nil } }
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Wiki On-Demand Semantic Recall",
                subtitle: "Selects relevant topic files per turn and re-recalls after compaction",
                value: "Off / \(SettingsDefaults.wikiSemanticRecallMaxFiles) files",
                statusLabel: "Server default",
                isModified: false
            )
        }

        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "mem-pin", name: "Resident Wiki prefix snapshot pinning", value: "2000 sessions"),
            SettingsGuardItem(id: "mem-dream", name: "Daily Wiki Dream consolidation", value: "04:00"),
            SettingsGuardItem(id: "mem-notes", name: "Repository engineering notes maintainer", value: "Per repo"),
            SettingsGuardItem(id: "mem-swarm", name: "Daily Swarm cost & health audit", value: "07:00"),
        ])
    }
}
