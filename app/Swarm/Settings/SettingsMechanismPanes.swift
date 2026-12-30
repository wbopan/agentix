import AgentixCore
import SwiftUI

// MARK: - Group 3: Mechanisms (Context & Lifecycle, Coordination, Memory & Rules)

struct ContextLifecyclePane: View {
    let data: SettingsData

    var body: some View {
        let p = data.policies
        let idleMin = p.effectiveRecycleIdleMinutes
        let tokensK = p.effectiveRecycleTokenThresholdK
        let compactK = p.effectiveAutoCompactThresholdK
        let resumeOn = p.effectiveRestartAutoResumeEnabled
        let resumeMax = p.effectiveRestartAutoResumeMax

        SettingsCardSection(title: "Idle Session Recycle", scope: "Hub policy / 50-ver history") {
            SettingsPolicyDisplayRow(
                title: "Cold-Boundary Auto-Recycle",
                subtitle: "Starts a fresh session with structured handoff when idle and large",
                value: p.effectiveRecycleEnabled ? "Enabled" : "Off",
                statusLabel: data.policyStatusLabel(isModified: p.effectiveRecycleEnabled != SettingsDefaults.recycleEnabled),
                isModified: p.effectiveRecycleEnabled != SettingsDefaults.recycleEnabled
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Idle Threshold",
                subtitle: "Minimum quiet time before recycling a session",
                value: "\(idleMin)m",
                statusLabel: data.policyStatusLabel(isModified: idleMin != SettingsDefaults.recycleIdleMinutes),
                isModified: idleMin != SettingsDefaults.recycleIdleMinutes
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Context Size Threshold",
                subtitle: "Sessions smaller than this stay warm without recycling",
                value: "\(tokensK)K",
                statusLabel: data.policyStatusLabel(isModified: tokensK != SettingsDefaults.recycleTokenThresholdK),
                isModified: tokensK != SettingsDefaults.recycleTokenThresholdK
            )
        }

        SettingsCardSection(title: "Compaction & Recovery", scope: "All 3 engines") {
            SettingsPolicyDisplayRow(
                title: "Global Auto-Compaction Limit",
                subtitle: "Default threshold inherited by engines; smaller windows cap at 80%",
                value: "\(compactK)K",
                statusLabel: data.policyStatusLabel(isModified: compactK != SettingsDefaults.autoCompactThresholdK),
                isModified: compactK != SettingsDefaults.autoCompactThresholdK
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Restart Auto-Resume",
                subtitle: "Automatically continues turns interrupted by a runner or host restart",
                value: resumeOn ? "Enabled" : "Off",
                statusLabel: data.policyStatusLabel(isModified: resumeOn != SettingsDefaults.restartAutoResumeEnabled),
                isModified: resumeOn != SettingsDefaults.restartAutoResumeEnabled
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Max Auto-Resumes",
                subtitle: "Rolling 30-minute window; manual Stop keeps a 30s protection guard",
                value: "\(resumeMax)x / 30m",
                statusLabel: data.policyStatusLabel(isModified: resumeMax != SettingsDefaults.restartAutoResumeMax),
                isModified: resumeMax != SettingsDefaults.restartAutoResumeMax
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
            let bubblesOn = p.effectiveBubbleSplittingEnabled
            let maxBubbles = p.effectiveBubbleSplitMax
            SettingsPolicyDisplayRow(
                title: "Smart Bubble Splitting",
                subtitle: "Splits multi-paragraph conversational replies into readable short bubbles",
                value: bubblesOn ? "Max \(maxBubbles)" : "Off",
                statusLabel: data.policyStatusLabel(isModified: !bubblesOn || maxBubbles != SettingsDefaults.bubbleSplitMax),
                isModified: !bubblesOn || maxBubbles != SettingsDefaults.bubbleSplitMax
            )
            SettingsRowDivider()
            let replyGateOn = p.effectiveReplyGateEnabled
            let bounceMax = p.effectiveReplyGateUserBounceMax
            SettingsPolicyDisplayRow(
                title: "Reply Gate (Missed-Reply Bounce)",
                subtitle: "Bounces silent turns back when explicit send_message or no_reply_needed is missing",
                value: replyGateOn ? "\(bounceMax)x bounce" : "Off",
                statusLabel: data.policyStatusLabel(isModified: !replyGateOn || bounceMax != SettingsDefaults.replyGateUserBounceMax),
                isModified: !replyGateOn || bounceMax != SettingsDefaults.replyGateUserBounceMax
            )
        }

        SettingsCardSection(title: "Swarm Guards", scope: "Hub enforced") {
            let loopLimit = p.effectiveSubscriptionLoopLimit
            SettingsPolicyDisplayRow(
                title: "Subscription Loop Breaker",
                subtitle: "Auto-unsubscribes peer loops exceeding non-user wake limit in 5 minutes",
                value: "\(loopLimit) / 5m",
                statusLabel: data.policyStatusLabel(isModified: loopLimit != SettingsDefaults.subscriptionLoopLimit),
                isModified: loopLimit != SettingsDefaults.subscriptionLoopLimit
            )
            SettingsRowDivider()
            let autoAttach = p.effectiveAutoAttachUserMessage
            SettingsPolicyDisplayRow(
                title: "Auto-Attach User Message on Handoff",
                subtitle: "Server-verified citation on spawn and immediate peer posts",
                value: autoAttach ? "Enabled" : "Off",
                statusLabel: data.policyStatusLabel(isModified: autoAttach != SettingsDefaults.autoAttachUserMessage),
                isModified: autoAttach != SettingsDefaults.autoAttachUserMessage
            )
            SettingsRowDivider()
            let quietMin = p.effectiveHoldingQuietMinutes
            let maxMin = p.effectiveHoldingMaxMinutes
            SettingsPolicyDisplayRow(
                title: "Coordinator Holding Updates",
                subtitle: "Batches peer updates until quiet period or max wait expires",
                value: "\(quietMin)m / \(maxMin)m",
                statusLabel: data.policyStatusLabel(
                    isModified: quietMin != SettingsDefaults.holdingQuietMinutes || maxMin != SettingsDefaults.holdingMaxMinutes
                ),
                isModified: quietMin != SettingsDefaults.holdingQuietMinutes || maxMin != SettingsDefaults.holdingMaxMinutes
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

        EngineInstructionsSection(
            title: "Shared Global Instructions",
            scope: "All engines",
            rules: sharedRules,
            error: data.instructionsError,
            onEditRule: onEditRule
        )

        SettingsCardSection(title: "Wiki Automation & Recall", scope: "Runner host") {
            let msgs = p.effectiveMemoryWatcherMessages
            let quiet = p.effectiveMemoryWatcherQuietMinutes
            let watcherMod = msgs != SettingsDefaults.memoryWatcherMessages || quiet != SettingsDefaults.memoryWatcherQuietMinutes
            SettingsPolicyDisplayRow(
                title: "Memory Watcher Batch Trigger",
                subtitle: "Scans every 60s and wakes memory maintenance, plus daily 04:00 Dream",
                value: "\(msgs) msgs / \(quiet)m",
                statusLabel: data.policyStatusLabel(isModified: watcherMod),
                isModified: watcherMod
            )
            SettingsRowDivider()
            let recallOn = p.effectiveWikiSemanticRecallEnabled
            let recallFiles = p.effectiveWikiSemanticRecallMaxFiles
            let recallMod = recallOn != SettingsDefaults.wikiSemanticRecallEnabled || recallFiles != SettingsDefaults.wikiSemanticRecallMaxFiles
            SettingsPolicyDisplayRow(
                title: "Wiki On-Demand Semantic Recall",
                subtitle: "Selects relevant topic files per turn and re-recalls after compaction",
                value: recallOn ? "On / \(recallFiles) files" : "Off / \(recallFiles) files",
                statusLabel: data.policyStatusLabel(isModified: recallMod),
                isModified: recallMod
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
