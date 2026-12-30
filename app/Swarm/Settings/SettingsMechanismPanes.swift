import AgentixCore
import SwiftUI

// MARK: - Group 3: Mechanisms (Context & Lifecycle, Coordination, Memory & Rules)

struct ContextLifecyclePane: View {
    let data: SettingsData

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let recycleOn = p.effectiveRecycleEnabled(defaults: d)
        let idleMin = p.effectiveRecycleIdleMinutes(defaults: d)
        let tokensK = p.effectiveRecycleTokenThresholdK(defaults: d)
        let compactK = p.effectiveAutoCompactThresholdK(defaults: d)
        let resumeOn = p.effectiveRestartAutoResumeEnabled(defaults: d)
        let resumeMax = p.effectiveRestartAutoResumeMax(defaults: d)

        SettingsCardSection(title: "Idle Session Recycle", scope: "Hub policy / 50-ver history") {
            let recycleMod = recycleOn != (d?.recycleEnabled ?? SettingsDefaults.recycleEnabled)
            SettingsPolicyDisplayRow(
                title: "Cold-Boundary Auto-Recycle",
                subtitle: "Starts a fresh session with structured handoff when idle and large",
                value: recycleOn ? "Enabled" : "Off",
                statusLabel: data.policyStatusLabel(isModified: recycleMod),
                isModified: recycleMod
            )
            SettingsRowDivider()
            let idleMod = idleMin != (d?.recycleIdleMinutes ?? SettingsDefaults.recycleIdleMinutes)
            SettingsPolicyDisplayRow(
                title: "Idle Threshold",
                subtitle: "Minimum quiet time before recycling a session",
                value: "\(idleMin)m",
                statusLabel: data.policyStatusLabel(isModified: idleMod),
                isModified: idleMod
            )
            SettingsRowDivider()
            let tokensMod = tokensK != ((d?.recycleTokens ?? SettingsDefaults.recycleTokens) / 1_000)
            SettingsPolicyDisplayRow(
                title: "Context Size Threshold",
                subtitle: "Sessions smaller than this stay warm without recycling",
                value: "\(tokensK)K",
                statusLabel: data.policyStatusLabel(isModified: tokensMod),
                isModified: tokensMod
            )
        }

        SettingsCardSection(title: "Compaction & Recovery", scope: "All 3 engines") {
            let compactMod = compactK != ((d?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000)
            SettingsPolicyDisplayRow(
                title: "Global Auto-Compaction Limit",
                subtitle: "Default threshold inherited by engines; smaller windows cap at 80%",
                value: "\(compactK)K",
                statusLabel: data.policyStatusLabel(isModified: compactMod),
                isModified: compactMod
            )
            SettingsRowDivider()
            let resumeMod = resumeMax != (d?.autoResumeMax ?? SettingsDefaults.restartAutoResumeMax)
            SettingsPolicyDisplayRow(
                title: "Restart Auto-Resume",
                subtitle: "Automatically continues turns interrupted by a runner or host restart",
                value: resumeOn ? "Enabled" : "Off",
                statusLabel: data.policyStatusLabel(isModified: resumeMod),
                isModified: resumeMod
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Max Auto-Resumes",
                subtitle: "Rolling 30-minute window; manual Stop keeps a 30s protection guard",
                value: "\(resumeMax)x / 30m",
                statusLabel: data.policyStatusLabel(isModified: resumeMod),
                isModified: resumeMod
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
            let bubblesOn = p.effectiveBubbleSplittingEnabled(defaults: d)
            let maxBubbles = p.effectiveBubbleSplitMax(defaults: d)
            let bubblesMod = maxBubbles != (d?.maxBubbles ?? SettingsDefaults.bubbleSplitMax)
            SettingsPolicyDisplayRow(
                title: "Smart Bubble Splitting",
                subtitle: "Splits multi-paragraph conversational replies into readable short bubbles",
                value: bubblesOn ? "Max \(maxBubbles)" : "Off",
                statusLabel: data.policyStatusLabel(isModified: bubblesMod),
                isModified: bubblesMod
            )
            SettingsRowDivider()
            let replyGateOn = p.effectiveReplyGateEnabled(defaults: d)
            let bounceMax = p.effectiveReplyGateUserBounceMax(defaults: d)
            let replyGateMod = bounceMax != (d?.replyGateMax ?? SettingsDefaults.replyGateUserBounceMax)
            SettingsPolicyDisplayRow(
                title: "Reply Gate (Missed-Reply Bounce)",
                subtitle: "Bounces silent turns back when explicit send_message or no_reply_needed is missing",
                value: replyGateOn ? "\(bounceMax)x bounce" : "Off",
                statusLabel: data.policyStatusLabel(isModified: replyGateMod),
                isModified: replyGateMod
            )
            SettingsRowDivider()
            let nudge = p.effectiveProgressNudge(defaults: d)
            let nudgeMod = nudge != (d?.progressNudge ?? SettingsDefaults.progressNudge)
            SettingsPolicyDisplayRow(
                title: "Long-Turn Progress Nudge",
                subtitle: "Cadence for reminding quiet turns to post a short progress update (Off, Active, Standard, Relaxed)",
                value: SettingsPolicies.formatProgressNudge(nudge),
                statusLabel: data.policyStatusLabel(isModified: nudgeMod),
                isModified: nudgeMod
            )
        }

        SettingsCardSection(title: "Swarm Guards", scope: "Hub enforced") {
            let loopLimit = p.effectiveSubscriptionLoopLimit(defaults: d)
            let loopMod = loopLimit != (d?.subscriptionWakeLimit ?? SettingsDefaults.subscriptionLoopLimit)
            SettingsPolicyDisplayRow(
                title: "Subscription Loop Breaker",
                subtitle: "Auto-unsubscribes peer loops exceeding non-user wake limit in 5 minutes",
                value: "\(loopLimit) / 5m",
                statusLabel: data.policyStatusLabel(isModified: loopMod),
                isModified: loopMod
            )
            SettingsRowDivider()
            let autoAttach = p.effectiveAutoAttachUserMessage(defaults: d)
            let autoAttachMod = autoAttach != (d?.autoAttach ?? SettingsDefaults.autoAttachUserMessage)
            SettingsPolicyDisplayRow(
                title: "Auto-Attach User Message on Handoff",
                subtitle: "Server-verified citation on spawn and immediate peer posts",
                value: autoAttach ? "Enabled" : "Off",
                statusLabel: data.policyStatusLabel(isModified: autoAttachMod),
                isModified: autoAttachMod
            )
            SettingsRowDivider()
            let quietMin = p.effectiveHoldingQuietMinutes(defaults: d)
            let maxMin = p.effectiveHoldingMaxMinutes(defaults: d)
            let holdMod = quietMin != (d?.holdingQuietMinutes ?? SettingsDefaults.holdingQuietMinutes)
                || maxMin != (d?.holdingMaxMinutes ?? SettingsDefaults.holdingMaxMinutes)
            SettingsPolicyDisplayRow(
                title: "Coordinator Holding Updates",
                subtitle: "Batches peer updates until quiet period or max wait expires",
                value: "\(quietMin)m / \(maxMin)m",
                statusLabel: data.policyStatusLabel(isModified: holdMod),
                isModified: holdMod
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
            let msgs = p.effectiveMemoryWatcherMessages(defaults: d)
            let quiet = p.effectiveMemoryWatcherQuietMinutes(defaults: d)
            let watcherMod = watcherOn != (d?.memoryWatcherEnabled ?? SettingsDefaults.memoryWatcherEnabled)
                || msgs != (d?.memoryBatchSize ?? SettingsDefaults.memoryWatcherMessages)
                || quiet != (d?.memoryQuietMinutes ?? SettingsDefaults.memoryWatcherQuietMinutes)
            SettingsPolicyDisplayRow(
                title: "Memory Watcher Batch Trigger",
                subtitle: "Scans every 60s and wakes memory maintenance, plus daily 04:00 Dream",
                value: watcherOn ? "\(msgs) msgs / \(quiet)m" : "Off",
                statusLabel: data.policyStatusLabel(isModified: watcherMod),
                isModified: watcherMod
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
