import AgentixCore
import SwiftUI

// MARK: - Group 1: Client (Display & Chat, Voice & Input, Notifications)

struct DisplayChatPane: View {
    @Environment(AppModel.self) private var model
    let data: SettingsData
    @AppStorage(Prefs.appearance) private var appearance = SettingsDefaults.appearance
    @AppStorage(Prefs.textScale) private var textScale = SettingsDefaults.textScale
    @AppStorage(Prefs.hideThinking) private var hideThinking = SettingsDefaults.hideThinking
    @AppStorage(Prefs.showEvents) private var showEvents = SettingsDefaults.showEvents
    @AppStorage(Prefs.hideRevive) private var hideRevive = SettingsDefaults.hideRevive
    @AppStorage(Prefs.showAgentMessages) private var showAgentMessages = SettingsDefaults.showAgentMessages

    private var step: Binding<Double> {
        Binding(
            get: { Double(TextScalePolicy.nearestIndex(for: textScale)) },
            set: { textScale = Prefs.textScales[max(0, min(Prefs.textScales.count - 1, Int($0.rounded())))] }
        )
    }

    private var scalePercent: String {
        "\(Int((textScale * 100).rounded()))%"
    }

    var body: some View {
        SettingsCardSection(title: "Appearance & Typography", scope: "Appearance local / Scale synced") {
            SettingsControlRow(
                "Appearance",
                subtitle: "Stays local to this device",
                isModified: appearance != SettingsDefaults.appearance,
                onReset: { appearance = SettingsDefaults.appearance }
            ) {
                Picker("Appearance", selection: $appearance) {
                    Text("System").tag("system")
                    Text("Light").tag("light")
                    Text("Dark").tag("dark")
                }
                .frame(maxWidth: isMac ? 150 : nil)
            }
            SettingsRowDivider()
            SettingsControlRow(
                "Text Size",
                subtitle: "Current scale: \(scalePercent)",
                isModified: abs(textScale - SettingsDefaults.textScale) > 0.001,
                onReset: { textScale = SettingsDefaults.textScale }
            ) {
                HStack(spacing: 8) {
                    Image(systemName: "textformat.size.smaller")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Slider(value: step, in: 0...Double(Prefs.textScales.count - 1), step: 1)
                        .frame(width: isMac ? 150 : 120)
                        .accessibilityValue(scalePercent)
                    Image(systemName: "textformat.size.larger")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }

        SettingsCardSection(
            title: "Conversation Stream",
            scope: "Synced across devices",
            footer: "Events include completed background tasks, scheduled timers, and engine notices."
        ) {
            SettingsToggleRow(
                "Hide finished thinking",
                subtitle: "Collapses completed reasoning steps once a reply finishes",
                isOn: $hideThinking,
                defaultValue: SettingsDefaults.hideThinking
            )
            SettingsRowDivider()
            SettingsToggleRow(
                "Show events",
                subtitle: "Displays background task completions and timer ticks inline",
                isOn: $showEvents,
                defaultValue: SettingsDefaults.showEvents
            )
            SettingsRowDivider()
            SettingsToggleRow(
                "Show agent messages",
                subtitle: "Shows peer-to-peer board posts inside the transcript",
                isOn: $showAgentMessages,
                defaultValue: SettingsDefaults.showAgentMessages
            )
            SettingsRowDivider()
            SettingsToggleRow(
                "Hide revive messages",
                subtitle: "Hides automated restart recovery prompts from the chat stream",
                isOn: $hideRevive,
                defaultValue: SettingsDefaults.hideRevive
            )
        }

        let p = data.policies
        let d = data.policiesDefaults
        let overviewHours = p.effectiveOverviewSignalExpiryHours(defaults: d)
        let overviewMod = p.overviewExpiryHours != nil
            && overviewHours != (d?.overviewExpiryHours ?? SettingsDefaults.overviewSignalExpiryHours)
        SettingsCardSection(title: "Overview Signals", scope: "Board-wide policy") {
            SettingsPolicyIntRow(
                title: "Attention Signal Expiry",
                subtitle: "Unanswered cards and unread replies drop to Idle after this window",
                value: overviewHours,
                presets: [6, 12, 24, 48, 72, 168],
                format: { $0 >= 24 && $0 % 24 == 0 ? "\($0 / 24)d (\($0)h)" : "\($0)h" },
                isModified: overviewMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.overviewExpiryHours = val } },
                onReset: { data.savePolicy(model) { $0.overviewExpiryHours = nil } }
            )
        }

        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "err-collapse", name: "Consecutive error collapsing", value: "xN badge"),
            SettingsGuardItem(id: "conn-soft", name: "Network disconnect softening", value: "Muted row"),
            SettingsGuardItem(id: "long-fold", name: "Long message & quote folding", value: "32% / 3 lines"),
            SettingsGuardItem(id: "overview-exp", name: "Overview attention signal expiry", value: "\(overviewHours)h / 60 tracks"),
            SettingsGuardItem(id: "prefs-sync", name: "Shared preference sync", value: "Hub /v1/prefs"),
        ])
    }
}

struct VoiceInputPane: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let data: SettingsData
    private var voiceInputs: VoiceInputDeviceManager { VoiceInputDeviceManager.shared }

    @AppStorage(Prefs.sendAudioAttachment) private var sendAudioAttachment = SettingsDefaults.sendAudioAttachment
    @AppStorage(Prefs.voiceKeepCancelledSeconds) private var keepCancelledSeconds = SettingsDefaults.voiceKeepCancelledSeconds
    @AppStorage(Prefs.voiceTextFade) private var voiceTextFade = SettingsDefaults.voiceTextFade
    @AppStorage(Prefs.voiceSpeechGain) private var voiceSpeechGain = SettingsDefaults.voiceSpeechGain
    @AppStorage(Prefs.holdSpaceToDictate) private var holdSpaceToDictate = SettingsDefaults.holdSpaceToDictate
    @AppStorage(Prefs.holdSpaceDelayMs) private var holdSpaceDelayMs = SettingsDefaults.holdSpaceDelayMs
    @AppStorage(Prefs.unfocusedEnterToSend) private var unfocusedEnterToSend = SettingsDefaults.unfocusedEnterToSend
    @AppStorage(Prefs.hapticsEnabled) private var hapticsEnabled = SettingsDefaults.hapticsEnabled

    var body: some View {
        SettingsCardSection(title: "Audio Capture & Dictation", scope: "Device and Synced") {
            SettingsControlRow(
                "Microphone",
                subtitle: "Stays local to this device",
                isModified: !voiceInputs.effectiveSelectedUID.isEmpty,
                onReset: { voiceInputs.select(uid: "") }
            ) {
                Picker("Microphone", selection: Binding(
                    get: { voiceInputs.effectiveSelectedUID },
                    set: { voiceInputs.select(uid: $0) }
                )) {
                    Text(VoiceInputDeviceManager.defaultOptionTitle).tag("")
                    ForEach(voiceInputs.devices) { device in
                        Text(device.name).tag(device.uid)
                    }
                }
                .frame(maxWidth: isMac ? 200 : nil)
            }
            SettingsRowDivider()
            SettingsToggleRow(
                "Send Audio as Attachment",
                subtitle: "Uploads recorded WAV in the background so agents can re-listen (synced)",
                isOn: $sendAudioAttachment,
                defaultValue: SettingsDefaults.sendAudioAttachment
            )
            SettingsRowDivider()
            SettingsControlRow(
                "Keep Cancelled Recordings",
                subtitle: "Preserves long cancelled dictations as drafts to guard against accidental taps",
                isModified: keepCancelledSeconds != SettingsDefaults.voiceKeepCancelledSeconds,
                onReset: { keepCancelledSeconds = SettingsDefaults.voiceKeepCancelledSeconds }
            ) {
                Picker("Keep Cancelled Recordings", selection: $keepCancelledSeconds) {
                    Text("Off").tag(0)
                    Text("10s or longer").tag(10)
                    Text("15s or longer").tag(15)
                    Text("30s or longer").tag(30)
                }
                .frame(maxWidth: isMac ? 160 : nil)
            }
            SettingsRowDivider()
            SettingsToggleRow(
                "Voice Text Fade-In",
                subtitle: "Animates incoming dictated words smoothly inside the composer",
                isOn: $voiceTextFade,
                defaultValue: SettingsDefaults.voiceTextFade
            )
#if os(macOS)
            SettingsRowDivider()
            SettingsToggleRow(
                "Automatic Speech Gain",
                subtitle: "Normalizes quiet microphone levels during CoreAudio capture on Mac",
                isOn: $voiceSpeechGain,
                defaultValue: SettingsDefaults.voiceSpeechGain
            )
#endif
        }
        .onAppear { voiceInputs.refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { voiceInputs.refresh() }
        }

        SettingsCardSection(title: "Keyboard, Gestures & Feedback", scope: "This device only") {
#if os(macOS)
            SettingsToggleRow(
                "Hold Spacebar to Dictate",
                subtitle: "Hold Spacebar on passive surfaces or empty inputs; release to finish",
                isOn: $holdSpaceToDictate,
                defaultValue: SettingsDefaults.holdSpaceToDictate
            )
            SettingsRowDivider()
            SettingsControlRow(
                "Spacebar Hold Threshold",
                subtitle: "Shorter taps replay Space or scroll normally",
                isModified: holdSpaceDelayMs != SettingsDefaults.holdSpaceDelayMs,
                onReset: { holdSpaceDelayMs = SettingsDefaults.holdSpaceDelayMs }
            ) {
                Picker("Spacebar Hold Threshold", selection: $holdSpaceDelayMs) {
                    Text("200 ms").tag(200)
                    Text("280 ms").tag(280)
                    Text("400 ms").tag(400)
                }
                .disabled(!holdSpaceToDictate)
                .frame(maxWidth: 130)
            }
            SettingsRowDivider()
            SettingsToggleRow(
                "Unfocused Return to Send",
                subtitle: "Press Return outside text fields when a draft is ready to send",
                isOn: $unfocusedEnterToSend,
                defaultValue: SettingsDefaults.unfocusedEnterToSend
            )
#else
            SettingsToggleRow(
                "Haptic Feedback",
                subtitle: "Soft Taptic feedback on gesture thresholds, voice transitions, and confirmations",
                isOn: $hapticsEnabled,
                defaultValue: SettingsDefaults.hapticsEnabled
            )
#endif
        }

        SettingsCardSection(title: "Speech Recognition Context", scope: "Runner policy") {
            let p = data.policies
            let d = data.policiesDefaults
            let asrDyn = p.effectiveAsrDynamic(defaults: d)
            let asrDynMod = p.asrDynamic != nil && asrDyn != (d?.asrDynamic ?? SettingsDefaults.asrDynamic)
            SettingsPolicyToggleRow(
                title: "Dynamic Conversation Vocabulary",
                subtitle: "Automatically mines recent conversation terms into streaming ASR context",
                value: asrDyn,
                isModified: asrDynMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.asrDynamic = val } },
                onReset: { data.savePolicy(model) { $0.asrDynamic = nil } }
            )
            SettingsRowDivider()
            SettingsAsrHotwordsRow(
                words: p.asrHotwords ?? [],
                editable: data.policiesBackendAvailable,
                onAdd: { added in
                    data.savePolicy(model) { pol in
                        var next = pol.asrHotwords ?? []
                        for item in added where !next.contains(item) && next.count < 100 {
                            next.append(item)
                        }
                        pol.asrHotwords = next.isEmpty ? nil : next
                    }
                },
                onRemove: { word in
                    data.savePolicy(model) { pol in
                        let next = (pol.asrHotwords ?? []).filter { $0 != word }
                        pol.asrHotwords = next.isEmpty ? nil : next
                    }
                },
                onReset: {
                    data.savePolicy(model) { $0.asrHotwords = nil }
                }
            )
            SettingsRowDivider()
            SettingsPolicyDisplayRow(
                title: "Silence Utterance Window",
                subtitle: "Streaming ASR pause threshold before finalizing a segment",
                value: "3000 ms",
                statusLabel: "Built-in"
            )
        }

        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "asr-fallback", name: "Streaming ASR file recovery", value: "8s timeout / 7d"),
            SettingsGuardItem(id: "inline-reply", name: "Selection Reply & Spotlight capture", value: "Option-drag"),
            SettingsGuardItem(id: "voice-route", name: "Shortcut dictation routing", value: "Cmd+D"),
            SettingsGuardItem(id: "cmd-center", name: "Command Center shortcuts", value: "Cmd+P / 40+"),
        ])
    }
}

struct NotificationsPane: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let data: SettingsData
    private var notifications: NotificationManager { NotificationManager.shared }

    @AppStorage(Prefs.shakeToReportBug) private var shakeToReportBug = SettingsDefaults.shakeToReportBug

    var body: some View {
        let enabled = notifications.isAuthorizedForDisplay
        let status = enabled ? "Enabled" : "Off"
        let statusColor: Color = enabled ? .green : .orange

        SettingsCardSection(title: "System Notifications", scope: "This device only") {
            SettingsActionRow(
                title: "Notification Permission",
                subtitle: enabled ? "System push alerts are authorized on this device" : "Enable notifications in System Settings",
                badge: status,
                badgeTint: statusColor
            ) {
                notifications.handleSettingsAction()
            }
        }
        .onAppear { notifications.refreshAuthorizationStatus() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { notifications.refreshAuthorizationStatus() }
        }

        SettingsCardSection(title: "Push Gating & Focus", scope: "Board-wide policy") {
            let p = data.policies
            let d = data.policiesDefaults
            let delay = p.effectiveActiveNotificationDelaySeconds(defaults: d)
            let delayModified = p.notificationDelaySeconds != nil
                && delay != (d?.notificationDelaySeconds ?? SettingsDefaults.activeNotificationDelaySeconds)
            SettingsPolicyIntRow(
                title: "Active-App Notification Delay",
                subtitle: "Delays ordinary replies while you are viewing another chat to avoid alert bursts",
                value: delay,
                presets: [0, 30, 60, 90, 120, 180, 240],
                format: { $0 == 0 ? "Immediate (0s)" : "\($0)s" },
                isModified: delayModified,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.notificationDelaySeconds = val } },
                onReset: { data.savePolicy(model) { $0.notificationDelaySeconds = nil } }
            )
            SettingsRowDivider()
            let notifyChildren = p.effectiveNotifyChildren(defaults: d)
            let notifyChildrenMod = p.notifyChildren != nil
                && notifyChildren != (d?.notifyChildren ?? SettingsDefaults.notifyChildren)
            SettingsPolicyToggleRow(
                title: "Notify Expanded Child Threads",
                subtitle: "Also sends push alerts and counts badges for unfolded children under pinned agents",
                value: notifyChildren,
                isModified: notifyChildrenMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.notifyChildren = val } },
                onReset: { data.savePolicy(model) { $0.notifyChildren = nil } }
            )
            SettingsRowDivider()
            let timeSensitive = p.effectiveTimeSensitiveQuestions(defaults: d)
            let timeSensitiveMod = p.timeSensitiveQuestions != nil
                && timeSensitive != (d?.timeSensitiveQuestions ?? SettingsDefaults.timeSensitiveQuestions)
            SettingsPolicyToggleRow(
                title: "Time-Sensitive Questions",
                subtitle: "Delivers blocking agent questions at Time-Sensitive priority",
                value: timeSensitive,
                isModified: timeSensitiveMod,
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.timeSensitiveQuestions = val } },
                onReset: { data.savePolicy(model) { $0.timeSensitiveQuestions = nil } }
            )
        }

        SettingsCardSection(title: "Diagnostics & Bug Reporting", scope: "This device only") {
#if os(iOS)
            SettingsToggleRow(
                "Shake to Report Bug",
                subtitle: "30 Hz filtered accelerometer gesture capturing screenshot and 15s four-tier trace",
                isOn: $shakeToReportBug,
                defaultValue: SettingsDefaults.shakeToReportBug
            )
            SettingsRowDivider()
#endif
            SettingsActionRow(
                title: "Report a Bug Now",
                subtitle: isMac ? "Captures screenshot and 15s black-box trace (Shift+Cmd+B)" : "Captures screenshot and 15s black-box trace",
                badge: "Capture"
            ) {
                BugReport.begin(model: model, nav: nil)
            }
        }

        SettingsGuardsDisclosure(items: [
            SettingsGuardItem(id: "presence-ttl", name: "Active chat presence suppression", value: "60s TTL"),
            SettingsGuardItem(id: "stale-drop", name: "Stale reply push cutoff", value: "5m max"),
            SettingsGuardItem(id: "agent-avatar", name: "Agent avatar communication push", value: "93 glyphs"),
            SettingsGuardItem(id: "trace-ring", name: "In-memory diagnostic trace ring", value: "4000 events"),
        ])
    }
}
