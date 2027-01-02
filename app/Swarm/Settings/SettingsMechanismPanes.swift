import AgentixCore
import SwiftUI

// MARK: - Context & Lifecycle, Coordination, Memory & Rules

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

        Section {
            SettingsPolicyToggleRow(
                title: "Start fresh after a long idle",
                value: recycleOn,
                isModified: p.recycleEnabled != nil && recycleOn != (d?.recycleEnabled ?? SettingsDefaults.recycleEnabled),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.recycleEnabled = val } },
                onReset: { data.savePolicy(model) { $0.recycleEnabled = nil } }
            )
            SettingsPolicyIntRow(
                title: "Idle for",
                value: idleMin,
                presets: [15, 30, 60, 120, 240, 480],
                format: SettingsFormat.minutes,
                isModified: p.recycleIdleMinutes != nil
                    && idleMin != (d?.recycleIdleMinutes ?? SettingsDefaults.recycleIdleMinutes),
                editable: data.policiesBackendAvailable,
                disabled: !recycleOn,
                onChange: { val in data.savePolicy(model) { $0.recycleIdleMinutes = val } },
                onReset: { data.savePolicy(model) { $0.recycleIdleMinutes = nil } }
            )
            SettingsPolicyIntRow(
                title: "Context larger than",
                value: tokens,
                presets: [80_000, 120_000, 180_000, 250_000, 350_000, 500_000],
                format: SettingsFormat.tokens,
                isModified: p.recycleTokens != nil && tokens != (d?.recycleTokens ?? SettingsDefaults.recycleTokens),
                editable: data.policiesBackendAvailable,
                disabled: !recycleOn,
                onChange: { val in data.savePolicy(model) { $0.recycleTokens = val } },
                onReset: { data.savePolicy(model) { $0.recycleTokens = nil } }
            )
        } header: {
            Text("Idle Conversations")
        } footer: {
            SettingsFootnote("A large conversation that sat idle continues in a new session with a handoff summary.")
        }

        Section {
            SettingsPolicyIntRow(
                title: "Compact context at",
                value: compactTok,
                presets: [200_000, 300_000, 400_000, 500_000, 750_000, 1_000_000],
                format: SettingsFormat.tokens,
                isModified: p.compactTokens != nil && compactTok != (d?.compactTokens ?? SettingsDefaults.compactTokens),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.compactTokens = val } },
                onReset: { data.savePolicy(model) { $0.compactTokens = nil } }
            )
            SettingsPolicyIntRow(
                title: "Resume after a restart",
                value: resumeMax,
                presets: [0, 1, 2, 3, 5, 10],
                format: { $0 == 0 ? "Never" : "Up to \(SettingsFormat.count($0, "time"))" },
                isModified: p.autoResumeMax != nil
                    && resumeMax != (d?.autoResumeMax ?? SettingsDefaults.restartAutoResumeMax),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.autoResumeMax = val } },
                onReset: { data.savePolicy(model) { $0.autoResumeMax = nil } }
            )
        } header: {
            Text("All Engines")
        } footer: {
            SettingsFootnote("The restart limit counts the last 30 minutes. Each engine can set its own compact limit.")
        }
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
        let maxBubbles = p.effectiveBubbleSplitMax(defaults: d)
        let nudge = p.effectiveProgressNudge(defaults: d)
        let autoAttach = p.effectiveAutoAttachUserMessage(defaults: d)

        Section {
            if let setting = queuedSetting, let options = setting.options {
                Picker("Messages while working", selection: Binding(
                    get: { setting.choice },
                    set: { data.save(model, setting.key, $0) }
                )) {
                    ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
                }
                .settingsReset(setting.choice != "send-immediately") { data.save(model, setting.key, "send-immediately") }
            } else {
                SettingsValueRow("Messages while working", value: (model.meta?.steering ?? true) ? "Steer" : "Queue")
            }
            SettingsPolicyIntRow(
                title: "Split long replies",
                value: maxBubbles,
                presets: [1, 2, 3, 4, 5, 6],
                format: { $0 == 1 ? "Off" : "Up to \($0) bubbles" },
                isModified: p.maxBubbles != nil && maxBubbles != (d?.maxBubbles ?? SettingsDefaults.bubbleSplitMax),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.maxBubbles = val } },
                onReset: { data.savePolicy(model) { $0.maxBubbles = nil } }
            )
            SettingsPolicyChoiceRow(
                title: "Progress updates",
                value: nudge,
                displayValue: SettingsPolicies.formatProgressNudge(nudge),
                options: [
                    ("off", "Off"),
                    ("active", "Active"),
                    ("standard", "Standard"),
                    ("relaxed", "Relaxed"),
                ],
                isModified: p.progressNudge != nil && nudge != (d?.progressNudge ?? SettingsDefaults.progressNudge),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.progressNudge = val } },
                onReset: { data.savePolicy(model) { $0.progressNudge = nil } }
            )
        } header: {
            Text("Messages")
        } footer: {
            SettingsFootnote("Steer delivers your message during the current turn. Queue waits until it ends.")
        }

        Section {
            SettingsPolicyToggleRow(
                title: "Pass your message on",
                value: autoAttach,
                isModified: p.autoAttach != nil && autoAttach != (d?.autoAttach ?? SettingsDefaults.autoAttachUserMessage),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.autoAttach = val } },
                onReset: { data.savePolicy(model) { $0.autoAttach = nil } }
            )
        } header: {
            Text("Handing Work Over")
        } footer: {
            SettingsFootnote("When an agent hands work to another, your original words go with it.")
        }

        SettingsAdvancedButton(pane: .coordination, data: data)
    }
}

/// Reply reminders, wake loops and batched updates.
struct CoordinationAdvanced: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let bounceMax = p.effectiveReplyGateUserBounceMax(defaults: d)
        let loopLimit = p.effectiveSubscriptionLoopLimit(defaults: d)
        let quietMin = p.effectiveHoldingQuietMinutes(defaults: d)
        let maxMin = p.effectiveHoldingMaxMinutes(defaults: d)

        SettingsAdvancedSheet(data: data, onRestore: restoreAdvanced) {
            Section {
                SettingsPolicyIntRow(
                    title: "Remind agents that did not reply",
                    value: bounceMax,
                    presets: [0, 1, 2, 3, 5],
                    format: { $0 == 0 ? "Never" : "Up to \(SettingsFormat.count($0, "time"))" },
                    isModified: p.replyGateMax != nil
                        && bounceMax != (d?.replyGateMax ?? SettingsDefaults.replyGateUserBounceMax),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.replyGateMax = val } },
                    onReset: { data.savePolicy(model) { $0.replyGateMax = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Stop wake loops after",
                    value: loopLimit,
                    presets: [4, 6, 8, 12, 20, 50],
                    format: { SettingsFormat.count($0, "wake") },
                    isModified: p.subscriptionWakeLimit != nil
                        && loopLimit != (d?.subscriptionWakeLimit ?? SettingsDefaults.subscriptionLoopLimit),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in data.savePolicy(model) { $0.subscriptionWakeLimit = val } },
                    onReset: { data.savePolicy(model) { $0.subscriptionWakeLimit = nil } }
                )
            } footer: {
                SettingsFootnote("Agents that keep waking each other within 5 minutes are unsubscribed.")
            }
            Section {
                SettingsPolicyIntRow(
                    title: "Send after quiet for",
                    value: quietMin,
                    presets: [1, 2, 5, 10, 15],
                    format: SettingsFormat.minutes,
                    isModified: p.holdingQuietMinutes != nil
                        && quietMin != (d?.holdingQuietMinutes ?? SettingsDefaults.holdingQuietMinutes),
                    editable: data.policiesBackendAvailable,
                    onChange: { val in
                        data.savePolicy(model) { pol in
                            pol.holdingQuietMinutes = val
                            if let curMax = pol.holdingMaxMinutes, curMax < val { pol.holdingMaxMinutes = val }
                        }
                    },
                    onReset: { data.savePolicy(model) { $0.holdingQuietMinutes = nil } }
                )
                SettingsPolicyIntRow(
                    title: "Wait no longer than",
                    value: maxMin,
                    presets: [5, 10, 15, 30, 60],
                    format: SettingsFormat.minutes,
                    isModified: p.holdingMaxMinutes != nil
                        && maxMin != (d?.holdingMaxMinutes ?? SettingsDefaults.holdingMaxMinutes),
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
            } header: {
                Text("Batched Updates")
            } footer: {
                SettingsFootnote("A coordinator can hold updates from its agents and get them together.")
            }
        }
    }

    private func restoreAdvanced() {
        data.savePolicy(model) {
            $0.replyGateMax = nil
            $0.subscriptionWakeLimit = nil
            $0.holdingQuietMinutes = nil
            $0.holdingMaxMinutes = nil
        }
    }
}

struct MemoryRulesPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    let onEditRule: (InstructionRuleItem) -> Void

    var body: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let enabled = p.effectiveMemoryWatcherEnabled(defaults: d)
        let watcherOn = data.memoryWatcherAvailable && enabled
        let msgs = p.effectiveMemoryWatcherMessages(defaults: d)
        let quiet = p.effectiveMemoryWatcherQuietMinutes(defaults: d)

        InstructionsSection(
            title: "Shared Instructions",
            footnote: "Every engine reads these.",
            rules: data.instructions(forEngine: "shared"),
            data: data,
            onEditRule: onEditRule
        )

        Section {
            SettingsPolicyToggleRow(
                title: "Update from conversations",
                value: watcherOn,
                isModified: p.memoryWatcherEnabled != nil
                    && enabled != (d?.memoryWatcherEnabled ?? SettingsDefaults.memoryWatcherEnabled),
                editable: data.policiesBackendAvailable,
                disabled: !data.memoryWatcherAvailable,
                onChange: { val in data.savePolicy(model) { $0.memoryWatcherEnabled = val } },
                onReset: { data.savePolicy(model) { $0.memoryWatcherEnabled = nil } }
            )
            SettingsPolicyIntRow(
                title: "After new messages",
                value: msgs,
                presets: [5, 10, 20, 30, 50],
                format: { "\($0)" },
                isModified: p.memoryBatchSize != nil
                    && msgs != (d?.memoryBatchSize ?? SettingsDefaults.memoryWatcherMessages),
                editable: data.policiesBackendAvailable,
                disabled: !watcherOn,
                onChange: { val in data.savePolicy(model) { $0.memoryBatchSize = val } },
                onReset: { data.savePolicy(model) { $0.memoryBatchSize = nil } }
            )
            SettingsPolicyIntRow(
                title: "Or after quiet for",
                value: quiet,
                presets: [5, 10, 12, 20, 30, 60],
                format: SettingsFormat.minutes,
                isModified: p.memoryQuietMinutes != nil
                    && quiet != (d?.memoryQuietMinutes ?? SettingsDefaults.memoryWatcherQuietMinutes),
                editable: data.policiesBackendAvailable,
                disabled: !watcherOn,
                onChange: { val in data.savePolicy(model) { $0.memoryQuietMinutes = val } },
                onReset: { data.savePolicy(model) { $0.memoryQuietMinutes = nil } }
            )
        } header: {
            Text("Wiki")
        } footer: {
            SettingsFootnote("\(data.memoryWatcherStatus) Automatic reviews use your coding engine’s quota.")
        }
        .task(id: data.memoryWatcherState) {
            await data.refreshWatcherStatus(model.api)
        }
    }
}
