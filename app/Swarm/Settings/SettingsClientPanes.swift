import AgentixCore
import SwiftUI

// MARK: - Display & Chat, Voice & Input, Notifications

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

    var body: some View {
        Section {
            Picker("Appearance", selection: $appearance) {
                Text("System").tag("system")
                Text("Light").tag("light")
                Text("Dark").tag("dark")
            }
            .settingsReset(appearance != SettingsDefaults.appearance) { appearance = SettingsDefaults.appearance }
            LabeledContent("Language") {
                HStack(spacing: 12) {
                    Text(AppLanguage.name(AppLanguage.current))
                    Button(isMac ? "Open System Settings…" : "Open Settings…") { AppLanguage.openSettings() }
                        .settingsRowButtons()
                }
            }
            LabeledContent("Text size") {
                Slider(value: step, in: 0...Double(Prefs.textScales.count - 1), step: 1) {
                    Text("Text size")
                } minimumValueLabel: {
                    Image(systemName: "textformat.size.smaller")
                } maximumValueLabel: {
                    Image(systemName: "textformat.size.larger")
                }
                .labelsHidden()
                .frame(width: 200)
                .accessibilityValue("\(Int((textScale * 100).rounded()))%")
            }
            .settingsReset(abs(textScale - SettingsDefaults.textScale) > 0.001) { textScale = SettingsDefaults.textScale }
        }

        Section {
            SettingsToggleRow("Hide finished thinking", isOn: $hideThinking, defaultValue: SettingsDefaults.hideThinking)
            SettingsToggleRow("Show events", isOn: $showEvents, defaultValue: SettingsDefaults.showEvents)
            SettingsToggleRow("Show agent messages", isOn: $showAgentMessages, defaultValue: SettingsDefaults.showAgentMessages)
            SettingsToggleRow("Hide restart messages", isOn: $hideRevive, defaultValue: SettingsDefaults.hideRevive)
        } header: {
            Text("Conversation")
        } footer: {
            SettingsFootnote("Events are finished background tasks, timers and engine notices.")
        }

        let p = data.policies
        let d = data.policiesDefaults
        let hours = p.effectiveOverviewSignalExpiryHours(defaults: d)
        Section {
            SettingsPolicyIntRow(
                title: "Clear attention after",
                value: hours,
                presets: [6, 12, 24, 48, 72, 168],
                format: SettingsFormat.hours,
                isModified: p.overviewExpiryHours != nil
                    && hours != (d?.overviewExpiryHours ?? SettingsDefaults.overviewSignalExpiryHours),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.overviewExpiryHours = val } },
                onReset: { data.savePolicy(model) { $0.overviewExpiryHours = nil } }
            )
        } header: {
            Text("Overview")
        } footer: {
            SettingsFootnote("Unanswered cards and unread replies move to Idle after this time.")
        }
    }
}

struct VoiceInputPane: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let data: SettingsData
    private var voiceInputs: VoiceInputDeviceManager { VoiceInputDeviceManager.shared }

    @AppStorage(VoiceProvider.cloudKey) private var cloud = false
    @AppStorage(VoiceProvider.contextKey) private var context = false
    @AppStorage(Prefs.sendAudioAttachment) private var sendAudioAttachment = SettingsDefaults.sendAudioAttachment
    @AppStorage(Prefs.voiceSpeechGain) private var voiceSpeechGain = SettingsDefaults.voiceSpeechGain
    @AppStorage(Prefs.holdSpaceToDictate) private var holdSpaceToDictate = SettingsDefaults.holdSpaceToDictate
    @AppStorage(Prefs.holdSpaceDelayMs) private var holdSpaceDelayMs = SettingsDefaults.holdSpaceDelayMs
    @State private var showingShortcuts = false
    @AppStorage(Haptics.arrivalPreference) private var arrivals = false
    @AppStorage(Prefs.hapticsEnabled) private var hapticsEnabled = SettingsDefaults.hapticsEnabled

    var body: some View {
        VoiceProviderSection()
        Section {
            Picker("Microphone", selection: Binding(
                get: { voiceInputs.effectiveSelectedUID },
                set: { voiceInputs.select(uid: $0) }
            )) {
                Text(VoiceInputDeviceManager.defaultOptionTitle).tag("")
                ForEach(voiceInputs.devices) { device in
                    Text(device.name).tag(device.uid)
                }
            }
            .settingsReset(!voiceInputs.effectiveSelectedUID.isEmpty) { voiceInputs.select(uid: "") }
#if os(macOS)
            SettingsToggleRow("Boost quiet speech", isOn: $voiceSpeechGain, defaultValue: SettingsDefaults.voiceSpeechGain)
#endif
        }
        .onAppear { voiceInputs.refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { voiceInputs.refresh() }
        }

        dictationSection
        if cloud && context { vocabularySection }

#if os(iOS)
        Section {
            SettingsToggleRow("Haptic feedback", isOn: $hapticsEnabled, defaultValue: SettingsDefaults.hapticsEnabled)
            if hapticsEnabled {
                SettingsToggleRow("Questions and completed turns", isOn: $arrivals, defaultValue: false)
            }
        }
#endif

        Section {
            Button("Keyboard Shortcuts…") { showingShortcuts = true }
                .sheet(isPresented: $showingShortcuts) { KeyboardShortcutsSheet() }
        }
        SettingsAdvancedButton(pane: .voice, data: data)
    }

    private var dictationSection: some View {
        Section {
#if os(macOS)
            SettingsToggleRow("Hold Space to dictate", isOn: $holdSpaceToDictate, defaultValue: SettingsDefaults.holdSpaceToDictate)
            Picker("Hold duration", selection: $holdSpaceDelayMs) {
                Text("Short").tag(200)
                Text("Medium").tag(280)
                Text("Long").tag(400)
            }
            .disabled(!holdSpaceToDictate)
            .settingsReset(holdSpaceDelayMs != SettingsDefaults.holdSpaceDelayMs) {
                holdSpaceDelayMs = SettingsDefaults.holdSpaceDelayMs
            }
#endif
            SettingsToggleRow("Send recording with message", isOn: $sendAudioAttachment, defaultValue: SettingsDefaults.sendAudioAttachment)
        } header: {
            Text("Dictation")
        } footer: {
#if os(macOS)
            SettingsFootnote("Hold Space in an empty field to talk, then release to finish.")
#endif
        }
    }

    private var vocabularySection: some View {
        let p = data.policies
        let d = data.policiesDefaults
        let learns = p.effectiveAsrDynamic(defaults: d)
        return Section("Vocabulary") {
            SettingsPolicyToggleRow(
                title: "Learn words from conversations",
                value: learns,
                isModified: p.asrDynamic != nil && learns != (d?.asrDynamic ?? SettingsDefaults.asrDynamic),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.asrDynamic = val } },
                onReset: { data.savePolicy(model) { $0.asrDynamic = nil } }
            )
            SettingsCustomWordsRow(
                words: p.asrHotwords ?? [],
                editable: data.policiesBackendAvailable,
                toast: data.activeToast,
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
                onReset: { data.savePolicy(model) { $0.asrHotwords = nil } }
            )
        }
    }
}

/// Cancelled recordings, the text fade and the Return shortcut.
struct VoiceInputAdvanced: View {
    let data: SettingsData
    @AppStorage(Prefs.voiceKeepCancelledSeconds) private var keepCancelledSeconds = SettingsDefaults.voiceKeepCancelledSeconds
    @AppStorage(Prefs.voiceTextFade) private var voiceTextFade = SettingsDefaults.voiceTextFade
    @AppStorage(Prefs.unfocusedEnterToSend) private var unfocusedEnterToSend = SettingsDefaults.unfocusedEnterToSend

    var body: some View {
        SettingsAdvancedSheet(data: data, onRestore: restoreAdvanced) {
            Section {
                Picker("Keep cancelled recordings", selection: $keepCancelledSeconds) {
                    Text("Never").tag(0)
                    Text("10 seconds or longer").tag(10)
                    Text("15 seconds or longer").tag(15)
                    Text("30 seconds or longer").tag(30)
                }
                .settingsReset(keepCancelledSeconds != SettingsDefaults.voiceKeepCancelledSeconds) {
                    keepCancelledSeconds = SettingsDefaults.voiceKeepCancelledSeconds
                }
                SettingsToggleRow("Fade in dictated text", isOn: $voiceTextFade, defaultValue: SettingsDefaults.voiceTextFade)
            } header: {
                Text("Dictation")
            } footer: {
                SettingsFootnote("A kept recording comes back as a draft.")
            }
#if os(macOS)
            Section {
                SettingsToggleRow("Return sends from anywhere", isOn: $unfocusedEnterToSend, defaultValue: SettingsDefaults.unfocusedEnterToSend)
            } header: {
                Text("Keyboard")
            } footer: {
                SettingsFootnote("Press Return outside a text field to send a ready draft.")
            }
#endif
        }
    }

    private func restoreAdvanced() {
        keepCancelledSeconds = SettingsDefaults.voiceKeepCancelledSeconds
        voiceTextFade = SettingsDefaults.voiceTextFade
#if os(macOS)
        unfocusedEnterToSend = SettingsDefaults.unfocusedEnterToSend
#endif
    }
}

struct NotificationsPane: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let data: SettingsData
    private var notifications: NotificationManager { NotificationManager.shared }

    @AppStorage(Prefs.shakeToReportBug) private var shakeToReportBug = SettingsDefaults.shakeToReportBug

    var body: some View {
        Section {
            LabeledContent("Notifications") {
                HStack(spacing: 10) {
                    Text(notifications.deliveryAvailable ? (notifications.isAuthorizedForDisplay ? "On" : "Off") : "Unavailable")
                    Button(isMac ? "Open System Settings…" : "Open Settings…") { notifications.handleSettingsAction() }
                        .disabled(!notifications.deliveryAvailable)
                }
            }
        }
        .onAppear { notifications.refreshAuthorizationStatus() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { notifications.refreshAuthorizationStatus() }
        }

        let p = data.policies
        let d = data.policiesDefaults
        let delay = p.effectiveActiveNotificationDelaySeconds(defaults: d)
        let children = p.effectiveNotifyChildren(defaults: d)
        let timeSensitive = p.effectiveTimeSensitiveQuestions(defaults: d)
        Section {
            SettingsPolicyIntRow(
                title: "Delay while using Agentix",
                value: delay,
                presets: [0, 30, 60, 90, 120, 180, 240],
                format: { $0 == 0 ? "None" : SettingsFormat.seconds($0) },
                isModified: p.notificationDelaySeconds != nil
                    && delay != (d?.notificationDelaySeconds ?? SettingsDefaults.activeNotificationDelaySeconds),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.notificationDelaySeconds = val } },
                onReset: { data.savePolicy(model) { $0.notificationDelaySeconds = nil } }
            )
            SettingsPolicyToggleRow(
                title: "Notify for expanded child threads",
                value: children,
                isModified: p.notifyChildren != nil && children != (d?.notifyChildren ?? SettingsDefaults.notifyChildren),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.notifyChildren = val } },
                onReset: { data.savePolicy(model) { $0.notifyChildren = nil } }
            )
            SettingsPolicyToggleRow(
                title: "Mark questions as time-sensitive",
                value: timeSensitive,
                isModified: p.timeSensitiveQuestions != nil
                    && timeSensitive != (d?.timeSensitiveQuestions ?? SettingsDefaults.timeSensitiveQuestions),
                editable: data.policiesBackendAvailable,
                onChange: { val in data.savePolicy(model) { $0.timeSensitiveQuestions = val } },
                onReset: { data.savePolicy(model) { $0.timeSensitiveQuestions = nil } }
            )
        } footer: {
            SettingsFootnote("Time-sensitive questions can come through a Focus.")
        }

        Section {
#if os(iOS)
            SettingsToggleRow("Shake to report a bug", isOn: $shakeToReportBug, defaultValue: SettingsDefaults.shakeToReportBug)
#endif
            LabeledContent("Report a bug") {
                Button("Report…") { BugReport.begin(model: model, nav: nil) }
            }
        } footer: {
            SettingsFootnote("Includes a screenshot and the last 15 seconds of activity.")
        }
    }
}
