import AgentixCore
import Observation
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Settings (Option A · Classic Apple System Settings):
// - 4 symmetric groups x 3 = 12 first-class panes (Client, Engines, Mechanisms, Environment & System)
// - Antigravity, Claude Code, and Codex share an equal 4-section first-class layout
// - macOS (`MacSettingsWindow`): 846pt NavigationSplitView with live search, colored rounded square
//   icons, light-gray canvas with white grouped cards, and collapsible Built-in Guards
// - iOS/iPadOS (`SettingsView`): 4x3 grouped Form with `.searchable` and native push navigation

/// The app's own preferences, kept in UserDefaults (the web views follow them through `ChatWebHost`).
enum Prefs {
    static let appearance = "appearance"
    static let textScale = "textScale"
    static let hideThinking = "hideThinking"
    static let showEvents = "showEvents"
    static let hideRevive = "hideRevive"
    static let showAgentMessages = "showAgentMessages"
    static let voiceInputDeviceUID = "voiceInputDeviceUID"
    static let sendAudioAttachment = "sendAudioAttachment"

    // Zero-risk local device preferences wired directly to runtime behavior
    static let holdSpaceToDictate = "holdSpaceToDictate"
    static let holdSpaceDelayMs = "holdSpaceDelayMs"
    static let unfocusedEnterToSend = "unfocusedEnterToSend"
    static let voiceTextFade = "voiceTextFade"
    static let voiceSpeechGain = "voiceSpeechGain"
    static let voiceKeepCancelledSeconds = "voiceKeepCancelledSeconds"
    static let hapticsEnabled = "hapticsEnabled"
    static let shakeToReportBug = "shakeToReportBug"

    /// Kept on the runner and shared by every device (AppModel.syncSharedPrefs), where agents can change them too
    /// (the board's `settings` tool). Local device interaction toggles and microphone stay on each device.
    static let shared = [appearance, textScale, hideThinking, showEvents, hideRevive, showAgentMessages,
                         sendAudioAttachment]

    /// A shared setting as this device holds it; nil when it was never set here.
    static func value(_ key: String, in defaults: UserDefaults = .standard) -> PrefValue? {
        guard defaults.object(forKey: key) != nil else { return nil }
        switch key {
        case appearance: return defaults.string(forKey: key).map(PrefValue.string)
        case textScale: return .number(defaults.double(forKey: key))
        default: return .bool(defaults.bool(forKey: key))
        }
    }

    nonisolated static func bool(_ key: String, default fallback: Bool, in defaults: UserDefaults = .standard) -> Bool {
        guard defaults.object(forKey: key) != nil else { return fallback }
        return defaults.bool(forKey: key)
    }

    nonisolated static func int(_ key: String, default fallback: Int, in defaults: UserDefaults = .standard) -> Int {
        guard defaults.object(forKey: key) != nil else { return fallback }
        return defaults.integer(forKey: key)
    }

    nonisolated static var holdSpaceDelaySeconds: TimeInterval {
        let ms = int(holdSpaceDelayMs, default: SettingsDefaults.holdSpaceDelayMs)
        return TimeInterval(max(150, min(800, ms))) / 1000.0
    }

    nonisolated static var voiceKeepCancelledSecondsValue: Double {
        Double(max(0, int(voiceKeepCancelledSeconds, default: SettingsDefaults.voiceKeepCancelledSeconds)))
    }

    @MainActor
    static func resetLocalDefaults(in defaults: UserDefaults = .standard) {
        let keys = [
            appearance, textScale, hideThinking, showEvents, hideRevive, showAgentMessages,
            sendAudioAttachment, holdSpaceToDictate, holdSpaceDelayMs, unfocusedEnterToSend,
            voiceTextFade, voiceSpeechGain, voiceKeepCancelledSeconds, hapticsEnabled, shakeToReportBug,
        ]
        for key in keys { defaults.removeObject(forKey: key) }
        VoiceInputDeviceManager.shared.select(uid: "")
    }

    /// The text sizes the slider stops at, as a scale of the platform's own body size.
    static let textScales: [Double] = TextScalePolicy.scales

    static func colorScheme(_ value: String) -> ColorScheme? {
        switch value {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }

#if os(iOS)
    static func userInterfaceStyle(_ value: String) -> UIUserInterfaceStyle {
        switch value {
        case "light": .light
        case "dark": .dark
        default: .unspecified
        }
    }
#endif
}

/// Unified Settings data coordinator: Antigravity runner config, Hub environment config & plugins,
/// global/engine instructions, and Phase-2 ready `configs("policies")` snapshot.
@MainActor @Observable
final class SettingsData {
    let config = SharedFetch<AgyConfig>()
    let runtime = RuntimeStore()

    var instructions: [InstructionRuleItem] = []
    var instructionsError: String?
    var policies: SettingsPolicies = .empty
    var policiesVersion: Int = 0
    var policiesBackendAvailable = false

    @ObservationIgnored private var loadedExtras = false

    func loadOnce(_ model: AppModel) async {
        await load(model, refresh: false)
    }

    func load(_ model: AppModel, refresh: Bool = true) async {
        async let cfg: Void = loadConfig(model, refresh: refresh)
        async let env: Void = loadEnvironment(model, refresh: refresh)
        async let instr: Void = loadInstructions(model, refresh: refresh)
        async let pol: Void = loadPolicies(model, refresh: refresh)
        _ = await (cfg, env, instr, pol)
    }

    private func loadConfig(_ model: AppModel, refresh: Bool) async {
        let task = config.load(refresh: refresh) {
            let config = try await model.api.config()
            if let q = config.settings.first(where: { $0.key == "queuedMessages" })?.choice {
                model.meta?.steering = (q != "queue")
            }
            return config
        }
        await task?.value
    }

    private func loadEnvironment(_ model: AppModel, refresh: Bool) async {
        if !refresh, runtime.envConfig != nil, runtime.plugins != nil { return }
        await runtime.loadEnv(api: model.api)
        if !Task.isCancelled {
            await runtime.loadPlugins(api: model.api)
        }
    }

    private func loadInstructions(_ model: AppModel, refresh: Bool) async {
        if !refresh, loadedExtras, !instructions.isEmpty { return }
        do {
            let resp = try await model.api.instructionsList()
            instructions = resp.list ?? []
            instructionsError = nil
            loadedExtras = true
        } catch {
            if !isCancellation(error) {
                instructionsError = error.localizedDescription
            }
        }
    }

    private func loadPolicies(_ model: AppModel, refresh: Bool) async {
        if !refresh, policiesBackendAvailable { return }
        do {
            let raw = try await model.api.data("/v1/configs/policies", timeout: 15)
            struct PolicyEnvelope: Decodable {
                var version: Int?
                var body: SettingsPolicies?
            }
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            if let env = try? decoder.decode(PolicyEnvelope.self, from: raw) {
                policiesVersion = env.version ?? 0
                policies = env.body ?? .empty
                policiesBackendAvailable = true
            }
        } catch {
            // Backend policies endpoint not yet enabled or unset; keep clean built-in defaults.
            policiesBackendAvailable = false
        }
    }

    func policyStatusLabel(isModified: Bool) -> String {
        if policiesBackendAvailable {
            return isModified ? "Policy v\(policiesVersion)" : "Policy default"
        }
        return "Server default"
    }

    func instructions(forEngine engine: String) -> [InstructionRuleItem] {
        instructions.filter { $0.matchesEngine(engine) }
    }

    func applySavedInstruction(_ updated: InstructionRuleItem) {
        if let idx = instructions.firstIndex(where: { $0.key == updated.key }) {
            instructions[idx] = updated
        }
    }

    func save(_ model: AppModel, _ key: String, _ value: Any) {
        if let i = config.value?.settings.firstIndex(where: { $0.key == key }) {
            if let b = value as? Bool { config.value?.settings[i].on = b }
            if let s = value as? String { config.value?.settings[i].choice = s }
        }
        if key == "defaultModel", let s = value as? String {
            model.meta?.model = s
        }
        if key == "queuedMessages", let s = value as? String {
            model.meta?.steering = (s != "queue")
        }
        Task {
            do {
                config.value = try await model.api.setConfig(key, value)
                config.error = nil
            } catch {
                if !isCancellation(error) { config.error = error.localizedDescription }
                if let fresh = try? await model.api.config() { config.value = fresh }
            }
        }
    }

    /// Computes live modified mechanism IDs across local prefs, runner config, and Hub policies.
    func modifiedMechanismIDs(model: AppModel) -> Set<String> {
        var ids = Set<String>()
        if Prefs.bool(Prefs.sendAudioAttachment, default: SettingsDefaults.sendAudioAttachment) != SettingsDefaults.sendAudioAttachment {
            ids.insert("voice-audio-attachment")
        }
        if Prefs.int(Prefs.voiceKeepCancelledSeconds, default: SettingsDefaults.voiceKeepCancelledSeconds) != SettingsDefaults.voiceKeepCancelledSeconds {
            ids.insert("streaming-asr-fallback")
        }
        if !Prefs.bool(Prefs.holdSpaceToDictate, default: SettingsDefaults.holdSpaceToDictate)
            || Prefs.int(Prefs.holdSpaceDelayMs, default: SettingsDefaults.holdSpaceDelayMs) != SettingsDefaults.holdSpaceDelayMs {
            ids.insert("hold-space-dictate")
        }
        if !Prefs.bool(Prefs.unfocusedEnterToSend, default: SettingsDefaults.unfocusedEnterToSend) {
            ids.insert("unfocused-enter-send")
        }
        if !Prefs.bool(Prefs.voiceTextFade, default: SettingsDefaults.voiceTextFade)
            || !Prefs.bool(Prefs.voiceSpeechGain, default: SettingsDefaults.voiceSpeechGain)
            || !Prefs.bool(Prefs.hapticsEnabled, default: SettingsDefaults.hapticsEnabled) {
            ids.insert("haptics-shortcuts")
        }
        if !Prefs.bool(Prefs.shakeToReportBug, default: SettingsDefaults.shakeToReportBug) {
            ids.insert("blackbox-bug-report")
        }
        let d = UserDefaults.standard
        if (d.string(forKey: Prefs.appearance) ?? SettingsDefaults.appearance) != SettingsDefaults.appearance
            || abs((d.object(forKey: Prefs.textScale) != nil ? d.double(forKey: Prefs.textScale) : SettingsDefaults.textScale) - SettingsDefaults.textScale) > 0.001
            || Prefs.bool(Prefs.hideThinking, default: SettingsDefaults.hideThinking) != SettingsDefaults.hideThinking
            || Prefs.bool(Prefs.showEvents, default: SettingsDefaults.showEvents) != SettingsDefaults.showEvents
            || Prefs.bool(Prefs.showAgentMessages, default: SettingsDefaults.showAgentMessages) != SettingsDefaults.showAgentMessages
            || Prefs.bool(Prefs.hideRevive, default: SettingsDefaults.hideRevive) != SettingsDefaults.hideRevive {
            ids.insert("chat-sanitization-folding")
        }
        if let steer = config.value?.settings.first(where: { $0.key == "queuedMessages" })?.choice, steer == "queue" {
            ids.insert("steer-while-working")
        } else if model.meta?.steering == false {
            ids.insert("steer-while-working")
        }
        if policies.effectiveRecycleIdleMinutes != SettingsDefaults.recycleIdleMinutes
            || policies.effectiveRecycleTokenThresholdK != SettingsDefaults.recycleTokenThresholdK
            || !policies.effectiveRecycleEnabled {
            ids.insert("idle-recycle")
        }
        if policies.effectiveAutoCompactThresholdK != SettingsDefaults.autoCompactThresholdK {
            ids.insert("active-auto-compact")
        }
        if policies.effectiveCleanWorktreeDays != SettingsDefaults.cleanWorktreeDays
            || policies.effectiveBuildCacheIdleHours != SettingsDefaults.buildCacheIdleHours
            || policies.effectiveDiskHighWaterPercent != SettingsDefaults.diskHighWaterPercent {
            ids.insert("worktree-disk-cleanup")
        }
        return ids
    }

    /// Returns the live status/value pill shown for each of the 52 mechanisms in `All Mechanisms`.
    func liveMechanismValue(for item: SettingsMechanism, model: AppModel) -> String {
        switch item.id {
        case "idle-recycle":
            return policies.effectiveRecycleEnabled
                ? "\(policies.effectiveRecycleIdleMinutes)m / \(policies.effectiveRecycleTokenThresholdK)K"
                : "Off"
        case "active-auto-compact":
            return "\(policies.effectiveAutoCompactThresholdK)K"
        case "steer-while-working":
            let queue = config.value?.settings.first(where: { $0.key == "queuedMessages" })?.choice == "queue"
                || model.meta?.steering == false
            return queue ? "Queue" : "Steer"
        case "voice-audio-attachment":
            return Prefs.bool(Prefs.sendAudioAttachment, default: SettingsDefaults.sendAudioAttachment) ? "On" : "Off"
        case "streaming-asr-fallback":
            let secs = Prefs.int(Prefs.voiceKeepCancelledSeconds, default: SettingsDefaults.voiceKeepCancelledSeconds)
            return secs > 0 ? "\(secs)s keep / 7d" : "No keep / 7d"
        case "hold-space-dictate":
            let on = Prefs.bool(Prefs.holdSpaceToDictate, default: SettingsDefaults.holdSpaceToDictate)
            let ms = Prefs.int(Prefs.holdSpaceDelayMs, default: SettingsDefaults.holdSpaceDelayMs)
            return on ? "On / \(ms)ms" : "Off"
        case "unfocused-enter-send":
            return Prefs.bool(Prefs.unfocusedEnterToSend, default: SettingsDefaults.unfocusedEnterToSend) ? "On" : "Off"
        case "blackbox-bug-report":
            return Prefs.bool(Prefs.shakeToReportBug, default: SettingsDefaults.shakeToReportBug) ? "Shake / Cmd" : "Cmd only"
        case "worktree-disk-cleanup":
            return "\(policies.effectiveBuildCacheIdleHours)h / \(policies.effectiveCleanWorktreeDays)d / \(policies.effectiveDiskHighWaterPercent)%"
        default:
            return item.defaultSummary
        }
    }
}

// MARK: - iPhone & iPad Root Sheet

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var data = SettingsData()
    @State private var searchQuery = ""
    @State private var editingRule: InstructionRuleItem?
    @AppStorage(Prefs.appearance) private var appearance = SettingsDefaults.appearance

    /// Screenshots & deep links: `-settingsPane <pane>` opens a pane at launch.
    @State private var path: [SettingsPane] = (UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["settingsPane"] as? String)
        .flatMap(SettingsPane.resolve(rawValue:)).map { [$0] } ?? []

    private var searchHits: [SettingsSearchHit] {
        SettingsCatalog.search(searchQuery)
    }

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    searchResultsSection
                } else {
                    ForEach(SettingsGroup.allCases) { group in
                        Section(group.title) {
                            ForEach(group.panes) { pane in
                                NavigationLink(value: pane) {
                                    LabeledContent {
                                        Text(trailing(pane))
                                            .font(.subheadline.monospacedDigit())
                                            .foregroundStyle(trailingTint(pane))
                                    } label: {
                                        Label {
                                            Text(pane.title)
                                        } icon: {
                                            SettingsIconSquare(symbol: pane.symbol, tint: pane.tint.color, size: 28)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .searchable(text: $searchQuery, prompt: "Search 52 mechanisms & settings")
            .navigationTitle("Settings")
            .inlineNavigationTitle()
            .navigationDestination(for: SettingsPane.self) { pane in
                Form {
                    SettingsPaneContent(
                        pane: pane,
                        data: data,
                        onNavigate: { target in
                            if path.last != target { path = [target] }
                        },
                        onEditRule: { rule in editingRule = rule }
                    )
                }
                .navigationTitle(pane.title)
                .inlineNavigationTitle()
                .refreshable { await data.load(model) }
                .task { await data.loadOnce(model) }
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                            .keyboardShortcut(.cancelAction)
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
            }
        }
        .sheet(item: $editingRule) { rule in
            SettingsInstructionEditorSheet(rule: rule) { updated in
                data.applySavedInstruction(updated)
            }
            .environment(model)
        }
        .task { await data.loadOnce(model) }
        .preferredColorScheme(Prefs.colorScheme(appearance))
    }

    @ViewBuilder
    private var searchResultsSection: some View {
        if searchHits.isEmpty {
            Section {
                Text("No matching settings or mechanisms")
                    .foregroundStyle(Color.ink2)
            }
        } else {
            Section("Results (\(searchHits.count))") {
                ForEach(searchHits) { hit in
                    Button {
                        searchQuery = ""
                        path = [hit.pane]
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconSquare(symbol: hit.pane.symbol, tint: hit.pane.tint.color, size: 26)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(hit.title)
                                    .foregroundStyle(.primary)
                                Text(hit.subtitle)
                                    .font(.caption)
                                    .foregroundStyle(Color.ink2)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func trailing(_ pane: SettingsPane) -> String {
        switch pane {
        case .mechanismsMap: "52"
        case .network: model.connected ? "" : "Offline"
        default: ""
        }
    }

    private func trailingTint(_ pane: SettingsPane) -> Color {
        if pane == .network && !model.connected { return .orange }
        return Color.ink2
    }
}

// MARK: - Pane Router

struct SettingsPaneContent: View {
    @Environment(AppModel.self) private var model
    let pane: SettingsPane
    let data: SettingsData
    let onNavigate: (SettingsPane) -> Void
    let onEditRule: (InstructionRuleItem) -> Void

    var body: some View {
        switch pane {
        case .display:
            DisplayChatPane()
        case .voice:
            VoiceInputPane(data: data)
        case .notifications:
            NotificationsPane(data: data)
        case .antigravity:
            AntigravityEnginePane(data: data, onEditRule: onEditRule)
        case .claude:
            ClaudeCodeEnginePane(data: data, onEditRule: onEditRule)
        case .codex:
            CodexEnginePane(data: data, onEditRule: onEditRule)
        case .context:
            ContextLifecyclePane(data: data)
        case .coordination:
            CoordinationPane(data: data)
        case .memory:
            MemoryRulesPane(data: data, onEditRule: onEditRule)
        case .environment:
            EnvironmentSandboxPane(data: data)
        case .network:
            NetworkServicesPane(data: data)
        case .mechanismsMap:
            AllMechanismsPane(data: data, onNavigate: onNavigate)
        }

        if let error = paneError {
            SettingsCardSection {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, isMac ? 14 : 0)
                    .padding(.vertical, isMac ? 9 : 4)
            }
            .transition(.opacity)
        }
    }

    private var paneError: String? {
        switch pane {
        case .antigravity, .coordination: data.config.error
        default: nil
        }
    }
}

enum AboutInfo {
    static var version: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "?"
        return v
    }
}

#if os(macOS)
let isMac = true
#else
let isMac = false
#endif

// MARK: - macOS Option A Settings Window (846pt NavigationSplitView + Search + White Cards on Gray Canvas)

#if os(macOS)
struct MacSettingsWindow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.controlActiveState) private var controlActiveState
    @State private var data = SettingsData()
    @AppStorage("settingsPane") private var storedPaneID = SettingsPane.antigravity.rawValue
    @AppStorage(Prefs.appearance) private var appearance = SettingsDefaults.appearance
    @State private var selectedPane: SettingsPane = {
        if let arg = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["settingsPane"] as? String,
           let resolved = SettingsPane.resolve(rawValue: arg) {
            return resolved
        }
        if let saved = UserDefaults.standard.string(forKey: "settingsPane"),
           let resolved = SettingsPane.resolve(rawValue: saved) {
            return resolved
        }
        return .antigravity
    }()
    @State private var searchQuery = ""
    @State private var editingRule: InstructionRuleItem?
    @State private var hoveredPane: SettingsPane?

    private var activePane: SettingsPane { selectedPane }

    private func selectPane(_ pane: SettingsPane) {
        selectedPane = pane
        storedPaneID = pane.rawValue
    }

    private var searchHits: [SettingsSearchHit] {
        SettingsCatalog.search(searchQuery)
    }

    private var isSearching: Bool {
        !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationSplitView {
            macSidebar
                .navigationSplitViewColumnWidth(min: 214, ideal: 224, max: 256)
                .toolbar(removing: .sidebarToggle)
        } detail: {
            macDetailPane
                .navigationTitle("")
                .toolbar(removing: .title)
                .toolbar {
                    ToolbarItem(placement: .navigation) {
                        HStack(spacing: 8) {
                            Text(activePane.title)
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(.primary)
                            SettingsScopePill(
                                text: activePane.scopeBadge,
                                tint: activePane.isEngine ? activePane.tint.color : nil
                            )
                        }
                        .fixedSize()
                    }
                    .sharedBackgroundVisibility(.hidden)
                    ToolbarSpacer(.flexible)
                    ToolbarItem(placement: .primaryAction) {
                        if activePane != .mechanismsMap {
                            Button("All 52 Mechanisms") {
                                selectPane(.mechanismsMap)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
        }
        .navigationSplitViewStyle(.balanced)
        .frame(minWidth: 800, idealWidth: 846, minHeight: 620, idealHeight: 740)
        .sheet(item: $editingRule) { rule in
            SettingsInstructionEditorSheet(rule: rule) { updated in
                data.applySavedInstruction(updated)
            }
            .environment(model)
        }
        .task {
            await data.loadOnce(model)
        }
        .preferredColorScheme(Prefs.colorScheme(appearance))
        .background {
            Button("Close") { NSApp.keyWindow?.performClose(nil) }
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
    }

    private var macSidebar: some View {
        VStack(spacing: 0) {
            // Live search box
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(Color(.tertiaryLabel))
                TextField("Search settings & mechanisms", text: $searchQuery)
                    .textFieldStyle(.plain)
                    .font(.caption)
                if isSearching {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(Color(.tertiarySystemFill), in: .rect(cornerRadius: Corner.row))
            .padding(.horizontal, 10)
            .padding(.top, 4)
            .padding(.bottom, 8)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if isSearching {
                        if searchHits.isEmpty {
                            Text("No matches")
                                .font(.caption)
                                .foregroundStyle(Color(.tertiaryLabel))
                                .padding(.horizontal, 14)
                                .padding(.vertical, 16)
                        } else {
                            ForEach(searchHits) { hit in
                                Button {
                                    selectPane(hit.pane)
                                } label: {
                                    HStack(spacing: 8) {
                                        SettingsIconSquare(symbol: hit.pane.symbol, tint: hit.pane.tint.color, size: 18)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(hit.title)
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(.primary)
                                                .lineLimit(1)
                                            Text(hit.subtitle)
                                                .font(.caption2)
                                                .foregroundStyle(Color.ink2)
                                                .lineLimit(1)
                                        }
                                        Spacer(minLength: 4)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .background(
                                        activePane == hit.pane ? selectionFill : Color.clear,
                                        in: .rect(cornerRadius: Corner.row)
                                    )
                                    .hitArea(.rect(cornerRadius: Corner.row))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    } else {
                        ForEach(SettingsGroup.allCases) { group in
                            Text(group.title)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Color(.tertiaryLabel))
                                .padding(.horizontal, 8)
                                .padding(.top, group == .client ? 2 : 10)
                                .padding(.bottom, 3)

                            ForEach(group.panes) { pane in
                                macSidebarRow(pane)
                            }
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 12)
            }
        }
        .background(Color.bubble)
    }

    private var selectionFill: Color {
        controlActiveState == .inactive ? Color(.tertiarySystemFill) : Color(.systemFill)
    }

    private func macSidebarRow(_ pane: SettingsPane) -> some View {
        let selected = activePane == pane
        let hovered = hoveredPane == pane
        return Button {
            selectPane(pane)
        } label: {
            HStack(spacing: 8) {
                SettingsIconSquare(symbol: pane.symbol, tint: pane.tint.color, size: 20)
                Text(pane.title)
                    .font(.system(size: 13, weight: selected ? .semibold : .regular))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if pane == .mechanismsMap {
                    Text("52")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 30)
            .background(
                selected ? selectionFill : (hovered ? Color(.quaternarySystemFill) : Color.clear),
                in: .rect(cornerRadius: Corner.row)
            )
            .hitArea(.rect(cornerRadius: Corner.row))
        }
        .buttonStyle(.plain)
        .onHover { isHovering in
            hoveredPane = isHovering ? pane : (hoveredPane == pane ? nil : hoveredPane)
        }
    }

    private var macDetailPane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                SettingsPaneContent(
                    pane: activePane,
                    data: data,
                    onNavigate: { target in
                        selectPane(target)
                    },
                    onEditRule: { rule in
                        editingRule = rule
                    }
                )
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 16)
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .background(Color.toolsCanvas)
        .overlay(alignment: .bottom) {
            if let toast = data.runtime.toastMessage {
                Text(toast)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .glassPanel(.capsule)
                    .padding(.bottom, 16)
                    .transition(.opacity)
            }
        }
        .animation(Motion.quick, value: data.runtime.toastMessage)
    }
}
#endif
