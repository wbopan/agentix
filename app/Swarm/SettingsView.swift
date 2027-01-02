import AgentixCore
import Observation
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Settings: 12 panes in 4 groups, the same system form content on every platform.
// - macOS (`MacSettingsWindow`): sidebar list, sidebar search and a grouped `Form`, all system controls
// - iOS/iPadOS (`SettingsView`): a grouped list with search that pushes the same panes
// Settings people rarely change sit behind each pane's `Advanced…` button.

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
    /// (the board's `settings` tool). Appearance, microphone, and local interaction toggles stay on each device.
    static let shared = [textScale, hideThinking, showEvents, hideRevive, showAgentMessages, sendAudioAttachment]

    /// A shared setting as this device holds it; nil when it was never set here.
    static func value(_ key: String, in defaults: UserDefaults = .standard) -> PrefValue? {
        guard defaults.object(forKey: key) != nil else { return nil }
        switch key {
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
        let localOnlyKeys = [
            VoiceProvider.cloudKey, VoiceProvider.contextKey, VoiceProvider.languageKey, VoiceProvider.runnerKey,
            appearance, holdSpaceToDictate, holdSpaceDelayMs, unfocusedEnterToSend,
            voiceTextFade, voiceSpeechGain, voiceKeepCancelledSeconds, hapticsEnabled, shakeToReportBug,
        ]
        for key in localOnlyKeys { defaults.removeObject(forKey: key) }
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
    @ObservationIgnored private var scope = API.serverScope
    private(set) var config = SharedFetch<AgyConfig>()
    private(set) var runtime = RuntimeStore()

    var instructions: [InstructionRuleItem] = []
    var instructionsLoaded = false
    var instructionsError: String?
    var policies: SettingsPolicies = .empty
    var policiesDefaults: SettingsPolicies?
    var memoryWatcherState: String?
    var memoryWatcherAvailable: Bool {
        policiesBackendAvailable && memoryWatcherState != nil && memoryWatcherState != "unavailable"
    }
    var memoryWatcherStatus: String {
        switch memoryWatcherState {
        case "unavailable": return "No scans are running. This preference applies when @memory-maintainer is available."
        case "disabled": return "Conversation scans are off."
        case "starting": return "Starting conversation scans."
        case "waiting": return "Scanning. Ask @memory-maintainer to schedule its Daily Dream routine to receive batches."
        case "legacy": return "Another watcher holds the lock. The Hub is on standby."
        case "error": return "The last scan failed. The Hub will retry."
        case "active": return "The Hub scans for new messages every minute."
        default: return "Watcher status is unavailable."
        }
    }
    var policiesVersion: Int = 0
    var policiesBackendAvailable = false
    var resettingEgressGuard = false
    private var notices = ToastCenter()
    /// The pane whose `Advanced…` sheet is open.
    var advancedPane: SettingsPane?

    @ObservationIgnored private var loadedExtras = false
    @ObservationIgnored private var toastTask: Task<Void, Never>?
    @ObservationIgnored private var confirmedPolicies: SettingsPolicies = .empty
    @ObservationIgnored private var pendingPolicyMutations: [@Sendable (inout SettingsPolicies) -> Void] = []
    @ObservationIgnored private var isFlushingPolicies = false
    @ObservationIgnored private var sandboxRequestSeq = 0

    var activeToast: String? { notices.first?.text ?? runtime.toastMessage }

    func showToast(_ message: String) {
        notices.show(message)
        guard toastTask == nil else { return }
        toastTask = Task { [weak self] in
            while let notice = self?.notices.first {
                try? await Task.sleep(for: .seconds(3.2))
                guard !Task.isCancelled else { return }
                self?.notices.dismiss(notice.id)
            }
            self?.toastTask = nil
        }
    }

    func loadOnce(_ model: AppModel) async {
        await load(model, refresh: false)
    }

    func load(_ model: AppModel, refresh: Bool = true) async {
        let api = model.api
        if scope != api.scope {
            scope = api.scope
            config = SharedFetch<AgyConfig>()
            runtime = RuntimeStore()
            instructions = []
            instructionsLoaded = false
            instructionsError = nil
            loadedExtras = false
            resetPoliciesState()
            isFlushingPolicies = false
            sandboxRequestSeq += 1
            resettingEgressGuard = false
            toastTask?.cancel()
            toastTask = nil
            notices = ToastCenter()
            advancedPane = nil
        }
        async let cfg: Void = loadConfig(model, api: api, refresh: refresh)
        async let env: Void = loadEnvironment(api: api, refresh: refresh)
        async let instr: Void = loadInstructions(api: api, refresh: refresh)
        async let pol: Void = loadPolicies(model, api: api, refresh: refresh)
        _ = await (cfg, env, instr, pol)
    }

    private func loadConfig(_ model: AppModel, api: API, refresh: Bool) async {
        guard api.scope == API.serverScope else { return }
        let task = config.load(refresh: refresh) {
            let config = try await api.config()
            guard api.scope == API.serverScope else { throw CancellationError() }
            if let q = config.settings.first(where: { $0.key == "queuedMessages" })?.choice {
                model.meta?.steering = (q != "queue")
            }
            return config
        }
        await task?.value
    }

    private func loadEnvironment(api: API, refresh: Bool) async {
        guard api.scope == API.serverScope else { return }
        if !refresh, runtime.envConfig != nil, runtime.plugins != nil { return }
        await runtime.loadEnv(api: api)
        if api.scope == API.serverScope, !Task.isCancelled {
            await runtime.loadPlugins(api: api)
        }
    }

    private func loadInstructions(api: API, refresh: Bool) async {
        guard api.scope == API.serverScope else { return }
        if !refresh, loadedExtras, !instructions.isEmpty { return }
        do {
            let resp = try await api.instructionsList()
            guard api.scope == API.serverScope else { return }
            instructions = resp.list ?? []
            instructionsError = nil
            instructionsLoaded = true
            loadedExtras = true
        } catch {
            if api.scope == API.serverScope, !isCancellation(error) {
                instructionsError = UserFacingError.describe(error)
            }
        }
    }

    // Availability can change without a policy revision, for example when
    // the maintainer schedules its first Dream while this pane is visible.
    func refreshWatcherStatus(_ api: API) async {
        while !Task.isCancelled, api.scope == scope, api.scope == API.serverScope, memoryWatcherState != nil {
            do {
                try await Task.sleep(for: .seconds(memoryWatcherState == "starting" ? 1 : 15))
                let snapshot = try await api.policies()
                guard !Task.isCancelled, api.scope == scope, api.scope == API.serverScope else { return }
                if snapshot.version == policiesVersion && !isFlushingPolicies {
                    memoryWatcherState = snapshot.memoryWatcherState
                }
            } catch { return }
        }
    }

    private func loadPolicies(_ model: AppModel, api: API, refresh: Bool) async {
        guard api.scope == API.serverScope else { return }
        // Avoid racing a passive/pull-to-refresh load against an in-flight PUT flush.
        if isFlushingPolicies { return }
        if !refresh, policiesBackendAvailable { return }
        _ = await reloadPoliciesInternal(model, api: api, notifyOnTransientError: refresh && policiesBackendAvailable)
    }

    @discardableResult
    private func reloadPoliciesInternal(_ model: AppModel, api: API, notifyOnTransientError: Bool) async -> Bool {
        do {
            let env = try await api.policies()
            guard api.scope == API.serverScope else { return false }
            policiesVersion = env.version
            confirmedPolicies = env.body
            policiesDefaults = env.defaults
            memoryWatcherState = env.memoryWatcherState
            policiesBackendAvailable = true
            if pendingPolicyMutations.isEmpty {
                policies = env.body
            } else {
                var replayed = env.body
                for pending in pendingPolicyMutations { pending(&replayed) }
                policies = replayed.normalizedForWire(defaults: env.defaults)
            }
            syncOverviewExpiry(model, refreshVisible: false)
            return true
        } catch APIError.status(404, _) {
            guard api.scope == API.serverScope else { return false }
            // Older Hub without /v1/configs/policies: degrade cleanly to read-only Server defaults.
            resetPoliciesState()
            model.overviewExpiryHours = SettingsDefaults.overviewSignalExpiryHours
            return false
        } catch {
            if api.scope == API.serverScope, !Task.isCancelled {
                // Keep confirmed state intact on transient errors if policies were already active;
                // stay safely read-only if initial load or strict decode failed.
                if !policiesBackendAvailable {
                    resetPoliciesState()
                    model.overviewExpiryHours = SettingsDefaults.overviewSignalExpiryHours
                } else if notifyOnTransientError {
                    showToast(UserFacingError.describe(error))
                }
            }
            return false
        }
    }

    private func syncOverviewExpiry(_ model: AppModel, refreshVisible: Bool) {
        let nextHours = policies.effectiveOverviewSignalExpiryHours(defaults: policiesDefaults)
        let changed = nextHours != model.overviewExpiryHours
        model.overviewExpiryHours = nextHours
        if refreshVisible, changed {
            for sid in model.visibleSessionIDs {
                Task { await model.loadOverview(sid) }
            }
        }
    }

    private func resetPoliciesState() {
        policies = .empty
        confirmedPolicies = .empty
        pendingPolicyMutations.removeAll()
        policiesDefaults = nil
        memoryWatcherState = nil
        policiesVersion = 0
        policiesBackendAvailable = false
    }

    /// Persists a policy override mutation via `PUT /v1/configs/policies` with optimistic version locking
    /// and FIFO coalescing so rapid edits never race against stale versions.
    func savePolicy(_ model: AppModel, _ mutate: @escaping @Sendable (inout SettingsPolicies) -> Void) {
        guard scope == API.serverScope, policiesBackendAvailable else { return }
        var optimistic = policies
        mutate(&optimistic)
        let normalizedOptimistic = optimistic.normalizedForWire(defaults: policiesDefaults)
        policies = normalizedOptimistic
        model.overviewExpiryHours = normalizedOptimistic.effectiveOverviewSignalExpiryHours(defaults: policiesDefaults)
        pendingPolicyMutations.append(mutate)
        guard !isFlushingPolicies else { return }
        isFlushingPolicies = true
        Task { [scope] in await flushPolicyMutations(model, scope: scope) }
    }

    private func flushPolicyMutations(_ model: AppModel, scope: String) async {
        defer { if scope == API.serverScope { isFlushingPolicies = false } }
        while scope == API.serverScope, !pendingPolicyMutations.isEmpty {
            let batch = pendingPolicyMutations
            pendingPolicyMutations.removeAll()
            let version = policiesVersion
            let prevExpiry = confirmedPolicies.effectiveOverviewSignalExpiryHours(defaults: policiesDefaults)
            var draft = confirmedPolicies
            for mutate in batch { mutate(&draft) }
            let normalized = draft.normalizedForWire(defaults: policiesDefaults)
            do {
                let saved = try await model.api.savePolicies(version: version, body: normalized)
                guard scope == API.serverScope else { return }
                confirmedPolicies = saved.body
                policiesVersion = saved.version
                memoryWatcherState = saved.memoryWatcherState
                if let d = saved.defaults { policiesDefaults = d }
                if pendingPolicyMutations.isEmpty {
                    policies = saved.body
                } else {
                    var replayed = saved.body
                    for pending in pendingPolicyMutations { pending(&replayed) }
                    policies = replayed.normalizedForWire(defaults: policiesDefaults)
                }
                let newExpiry = saved.body.effectiveOverviewSignalExpiryHours(defaults: policiesDefaults)
                model.overviewExpiryHours = policies.effectiveOverviewSignalExpiryHours(defaults: policiesDefaults)
                if newExpiry != prevExpiry {
                    for sid in model.visibleSessionIDs {
                        Task { await model.loadOverview(sid) }
                    }
                }
            } catch APIError.status(409, _) {
                guard scope == API.serverScope else { return }
                // Drop pre-409 mutations, reload latest version, and continue looping if the user
                // enqueued a fresh edit while reload was in flight.
                pendingPolicyMutations.removeAll()
                let reloaded = await reloadPoliciesInternal(model, api: model.api, notifyOnTransientError: false)
                guard scope == API.serverScope else { return }
                if reloaded {
                    if pendingPolicyMutations.isEmpty {
                        showToast("Policies changed elsewhere. Reloaded v\(policiesVersion).")
                        return
                    }
                    showToast("Policies changed elsewhere. Reapplying edit on v\(policiesVersion).")
                    continue
                } else {
                    pendingPolicyMutations.removeAll()
                    if policiesBackendAvailable {
                        policies = confirmedPolicies
                        model.overviewExpiryHours = confirmedPolicies.effectiveOverviewSignalExpiryHours(defaults: policiesDefaults)
                    }
                    showToast("Policies changed elsewhere and reload failed.")
                    return
                }
            } catch {
                guard scope == API.serverScope else { return }
                pendingPolicyMutations.removeAll()
                if !Task.isCancelled {
                    policies = confirmedPolicies
                    model.overviewExpiryHours = confirmedPolicies.effectiveOverviewSignalExpiryHours(defaults: policiesDefaults)
                    showToast(UserFacingError.describe(error))
                }
                return
            }
        }
    }

    /// Clears all Hub policy overrides (`body: {}`), inheriting deployment defaults.
    func resetAllPolicies(_ model: AppModel) {
        savePolicy(model) { $0.resetAll() }
    }

    /// Updates the host process sandbox choice via `POST /v1/settings { sandbox }` (applied on next runner restart).
    func saveSandbox(_ model: AppModel, choice: String) {
        guard scope == API.serverScope else { return }
        sandboxRequestSeq += 1
        let seq = sandboxRequestSeq
        let previous = config.value?.runtime?.sandbox?.configured
        if var cur = config.value, var rt = cur.runtime, var sb = rt.sandbox {
            sb.configured = choice
            rt.sandbox = sb
            cur.runtime = rt
            config.value = cur
        }
        Task { [api = model.api] in
            do {
                let updated = try await api.setSandbox(choice)
                guard api.scope == API.serverScope, seq == sandboxRequestSeq else { return }
                config.value = updated
                config.error = nil
                showToast("Sandbox set to \(choice). Restart runner to apply.")
            } catch {
                guard api.scope == API.serverScope, seq == sandboxRequestSeq else { return }
                if !Task.isCancelled {
                    if let previous, var cur = config.value, var rt = cur.runtime, var sb = rt.sandbox {
                        sb.configured = previous
                        rt.sandbox = sb
                        cur.runtime = rt
                        config.value = cur
                    }
                    showToast(UserFacingError.describe(error))
                }
            }
        }
    }

    /// Resets the egress circuit breaker lock via `POST /v1/settings { resetEgressGuard: true }`.
    func resetEgressGuard(_ model: AppModel) {
        guard scope == API.serverScope, !resettingEgressGuard else { return }
        resettingEgressGuard = true
        Task { [api = model.api] in
            defer { if api.scope == API.serverScope { resettingEgressGuard = false } }
            do {
                let updated = try await api.resetEgressGuard()
                guard api.scope == API.serverScope else { return }
                config.value = updated
                config.error = nil
                showToast("Egress guard reset.")
            } catch {
                guard api.scope == API.serverScope else { return }
                if !isCancellation(error) {
                    showToast(UserFacingError.describe(error))
                }
            }
        }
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
        guard scope == API.serverScope else { return }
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
        Task { [api = model.api] in
            do {
                let updated = try await api.setConfig(key, value)
                guard api.scope == API.serverScope else { return }
                config.value = updated
                config.error = nil
            } catch {
                guard api.scope == API.serverScope else { return }
                if !isCancellation(error) { config.error = UserFacingError.describe(error) }
                if let fresh = try? await api.config(), api.scope == API.serverScope { config.value = fresh }
            }
        }
    }

    /// Computes live modified mechanism IDs across local prefs, runner config, and Hub policies.
    func modifiedMechanismIDs(model: AppModel) -> Set<String> {
        var ids = Set<String>()
        let p = policies
        let d = policiesDefaults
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
        let ud = UserDefaults.standard
        if (ud.string(forKey: Prefs.appearance) ?? SettingsDefaults.appearance) != SettingsDefaults.appearance
            || abs((ud.object(forKey: Prefs.textScale) != nil ? ud.double(forKey: Prefs.textScale) : SettingsDefaults.textScale) - SettingsDefaults.textScale) > 0.001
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
        if p.recycleEnabled != nil || p.recycleIdleMinutes != nil || p.recycleTokens != nil {
            ids.insert("idle-recycle")
        }
        if p.compactTokens != nil || p.agyCompactEnabled != nil || p.agyCompactTokens != nil
            || p.claudeCompactTokens != nil || p.codexCompactTokens != nil {
            ids.insert("active-auto-compact")
        }
        if p.autoResumeMax != nil {
            ids.insert("restart-auto-resume")
        }
        if p.replyGateMax != nil || p.progressNudge != nil {
            ids.insert("explicit-reply-gate")
        }
        if p.maxBubbles != nil {
            ids.insert("smart-bubble-splitting")
        }
        if p.holdingQuietMinutes != nil || p.holdingMaxMinutes != nil {
            ids.insert("holding-updates")
        }
        if p.autoAttach != nil {
            ids.insert("auto-attach-cite")
        }
        if p.subscriptionWakeLimit != nil {
            ids.insert("subscription-loop-breaker")
        }
        if p.memoryWatcherEnabled != nil || p.memoryBatchSize != nil || p.memoryQuietMinutes != nil {
            ids.insert("memory-watcher")
        }
        if p.agyReviewPermissions != nil || p.agyCompactEnabled != nil || p.agyCompactTokens != nil {
            ids.insert("antigravity-policies")
        }
        if p.claudeGateways?.isEmpty == false || p.gatewayPlugins != nil {
            ids.insert("custom-gateway-slots")
        }
        if p.pluginCheckMinutes != nil {
            ids.insert("plugin-canary-telemetry")
        }
        if p.worktreeDays != nil || p.dependencyHours != nil || p.diskHighPercent != nil || p.uploadDays != nil {
            ids.insert("worktree-disk-cleanup")
        }
        if p.asrHotwords?.isEmpty == false || p.asrDynamic != nil {
            ids.insert("dynamic-asr-hotwords")
        }
        if p.notificationDelaySeconds != nil || p.notifyChildren != nil || p.timeSensitiveQuestions != nil {
            ids.insert("smart-push-gating")
        }
        if p.effectiveOverviewSignalExpiryHours(defaults: d) != (d?.overviewExpiryHours ?? SettingsDefaults.overviewSignalExpiryHours) {
            ids.insert("overview-signal-expiry")
        }
        return ids
    }

    /// Returns the live status/value pill shown for each of the 52 mechanisms in `All Mechanisms`.
    func liveMechanismValue(for item: SettingsMechanism, model: AppModel) -> String {
        let p = policies
        let d = policiesDefaults
        switch item.id {
        case "idle-recycle":
            return p.effectiveRecycleEnabled(defaults: d)
                ? "\(p.effectiveRecycleIdleMinutes(defaults: d))m / \(p.effectiveRecycleTokenThresholdK(defaults: d))K"
                : "Off"
        case "active-auto-compact":
            return "\(p.effectiveAutoCompactThresholdK(defaults: d))K"
        case "restart-auto-resume":
            let maxR = p.effectiveRestartAutoResumeMax(defaults: d)
            return maxR > 0 ? "\(maxR)x / 30m" : "Off"
        case "explicit-reply-gate":
            let maxB = p.effectiveReplyGateUserBounceMax(defaults: d)
            let nudge = SettingsPolicies.formatProgressNudge(p.effectiveProgressNudge(defaults: d))
            let gate = maxB > 0 ? "\(maxB)x" : "Off"
            return "\(gate) / \(nudge)"
        case "smart-bubble-splitting":
            let maxB = p.effectiveBubbleSplitMax(defaults: d)
            return maxB > 1 ? "Max \(maxB)" : "Off"
        case "holding-updates":
            return "\(p.effectiveHoldingQuietMinutes(defaults: d))m / \(p.effectiveHoldingMaxMinutes(defaults: d))m"
        case "auto-attach-cite":
            return p.effectiveAutoAttachUserMessage(defaults: d) ? "Auto" : "Off"
        case "subscription-loop-breaker":
            return "\(p.effectiveSubscriptionLoopLimit(defaults: d)) / 5m"
        case "steer-while-working":
            let queue = config.value?.settings.first(where: { $0.key == "queuedMessages" })?.choice == "queue"
                || model.meta?.steering == false
            return queue ? "Queue" : "Steer"
        case "memory-watcher":
            guard memoryWatcherAvailable else { return "Unavailable" }
            if memoryWatcherState == "error" { return "Retrying" }
            if memoryWatcherState == "legacy" { return "Standby" }
            if memoryWatcherState == "waiting" { return "Waiting for Dream" }
            return p.effectiveMemoryWatcherEnabled(defaults: d)
                ? "\(p.effectiveMemoryWatcherMessages(defaults: d)) msgs / \(p.effectiveMemoryWatcherQuietMinutes(defaults: d))m"
                : "Off"
        case "antigravity-policies":
            return p.effectiveAgyReviewPermissions(defaults: d) ? "Ask User" : "Bypassed"
        case "plugin-canary-telemetry":
            return "\(p.effectivePluginCheckMinutes(defaults: d))m / 90d"
        case "dynamic-asr-hotwords":
            let count = p.asrHotwords?.count ?? 0
            if !p.effectiveAsrDynamic(defaults: d) { return count > 0 ? "\(count) fixed" : "Off" }
            return count > 0 ? "\(count) custom" : "Auto / 100"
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
        case "haptics-shortcuts":
            let fade = Prefs.bool(Prefs.voiceTextFade, default: SettingsDefaults.voiceTextFade)
            let gain = Prefs.bool(Prefs.voiceSpeechGain, default: SettingsDefaults.voiceSpeechGain)
            let haptics = Prefs.bool(Prefs.hapticsEnabled, default: SettingsDefaults.hapticsEnabled)
            if fade && gain && haptics { return "All On" }
            if !fade && !gain && !haptics { return "All Off" }
            return "Custom"
        case "smart-push-gating":
            return "\(p.effectiveActiveNotificationDelaySeconds(defaults: d))s / 60s"
        case "chat-sanitization-folding":
            let ud = UserDefaults.standard
            var changed = 0
            if (ud.string(forKey: Prefs.appearance) ?? SettingsDefaults.appearance) != SettingsDefaults.appearance { changed += 1 }
            if abs((ud.object(forKey: Prefs.textScale) != nil ? ud.double(forKey: Prefs.textScale) : SettingsDefaults.textScale) - SettingsDefaults.textScale) > 0.001 { changed += 1 }
            if Prefs.bool(Prefs.hideThinking, default: SettingsDefaults.hideThinking) != SettingsDefaults.hideThinking { changed += 1 }
            if Prefs.bool(Prefs.showEvents, default: SettingsDefaults.showEvents) != SettingsDefaults.showEvents { changed += 1 }
            if Prefs.bool(Prefs.showAgentMessages, default: SettingsDefaults.showAgentMessages) != SettingsDefaults.showAgentMessages { changed += 1 }
            if Prefs.bool(Prefs.hideRevive, default: SettingsDefaults.hideRevive) != SettingsDefaults.hideRevive { changed += 1 }
            return changed > 0 ? "\(changed) custom" : "Default"
        case "overview-signal-expiry":
            return "\(p.effectiveOverviewSignalExpiryHours(defaults: d))h / 60 tracks"
        case "blackbox-bug-report":
            return Prefs.bool(Prefs.shakeToReportBug, default: SettingsDefaults.shakeToReportBug) ? "Shake / Cmd" : "Cmd only"
        case "worktree-disk-cleanup":
            return "\(p.effectiveBuildCacheIdleHours(defaults: d))h / \(p.effectiveCleanWorktreeDays(defaults: d))d / \(p.effectiveDiskHighWaterPercent(defaults: d))%"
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
                        Section(group.title.localized) {
                            ForEach(group.panes) { pane in
                                NavigationLink(value: pane) {
                                    LabeledContent {
                                        Text(trailing(pane).localized)
                                            .font(.subheadline.monospacedDigit())
                                            .foregroundStyle(trailingTint(pane))
                                    } label: {
                                        Label {
                                            Text(pane.title.localized)
                                        } icon: {
                                            SettingsIconSquare(pane: pane, size: 28)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .searchable(text: $searchQuery, prompt: "Search")
            .navigationTitle("Settings")
            .inlineNavigationTitle()
            .navigationDestination(for: SettingsPane.self) { pane in
                Form {
                    SettingsPaneContent(
                        pane: pane,
                        data: data,
                        onOpen: { open($0, advanced: $0.opensAdvanced()) },
                        onEditRule: { rule in editingRule = rule }
                    )
                }
                .navigationTitle(pane.title.localized)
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
        .settingsSheets(data, editingRule: $editingRule, model: model)
        .onChange(of: model.requestedSettingsPane, initial: true) { _, target in
            guard let target else { return }
            searchQuery = ""
            path = [target]
            model.requestedSettingsPane = nil
        }
        .settingsToast(data.activeToast)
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
                        if case .mechanism(let item) = hit.kind { open(item, advanced: hit.opensAdvanced) } else { path = [hit.pane] }
                    } label: {
                        HStack(spacing: 12) {
                            SettingsIconSquare(pane: hit.pane, size: 26)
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

    private func open(_ item: SettingsMechanism, advanced: Bool) {
        path = [item.kind == .configurable ? item.pane : .mechanismsMap]
        if advanced { data.advancedPane = item.pane }
    }

    private func trailing(_ pane: SettingsPane) -> String {
        pane == .network && !model.connected ? "Offline" : ""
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
    let onOpen: (SettingsMechanism) -> Void
    let onEditRule: (InstructionRuleItem) -> Void

    var body: some View {
        switch pane {
        case .display:
            DisplayChatPane(data: data)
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
            AdvancedPane(data: data, onOpen: onOpen)
        }

        if let error = paneError {
            Section {
                Text(error).foregroundStyle(.red)
            }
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
        guard let build = info?["CFBundleVersion"] as? String else { return v }
        return "\(v) (\(build))"
    }
}

#if os(macOS)
let isMac = true
#else
let isMac = false
#endif

// MARK: - macOS Settings Window

#if os(macOS)
struct MacSettingsWindow: View {
    @Environment(AppModel.self) private var model
    @State private var data = SettingsData()
    @AppStorage("settingsPane") private var storedPaneID = SettingsPane.antigravity.rawValue
    @AppStorage(Prefs.appearance) private var appearance = SettingsDefaults.appearance
    @State private var pane: SettingsPane = {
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
    @State private var selectedHit: SettingsSearchHit?
    @State private var editingRule: InstructionRuleItem?

    private var isSearching: Bool {
        !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationSplitView {
            sidebar
                .searchable(text: $searchQuery, placement: .sidebar, prompt: "Search")
                .navigationSplitViewColumnWidth(min: 214, ideal: 224, max: 256)
                .toolbar(removing: .sidebarToggle)
        } detail: {
            detail
        }
        .navigationSplitViewStyle(.balanced)
        .frame(minWidth: 720, idealWidth: 780, minHeight: 520, idealHeight: 680)
        .settingsSheets(data, editingRule: $editingRule, model: model)
        .onChange(of: model.requestedSettingsPane, initial: true) { _, target in
            guard let target else { return }
            searchQuery = ""
            selectedHit = nil
            pane = target
            model.requestedSettingsPane = nil
        }
        .task { await data.loadOnce(model) }
        .preferredColorScheme(Prefs.colorScheme(appearance))
        .background {
            Button("Close") { NSApp.keyWindow?.performClose(nil) }
                .keyboardShortcut(.cancelAction)
                .disabled(isSearching)
                .hidden()
        }
    }

    @ViewBuilder private var sidebar: some View {
        if isSearching {
            let hits = SettingsCatalog.search(searchQuery)
            List(hits, selection: Binding(get: { selectedHit }, set: { show($0) })) { hit in
                Label {
                    VStack(alignment: .leading) {
                        Text(hit.title).lineLimit(2)
                        Text(hit.subtitle).font(.subheadline).foregroundStyle(.secondary)
                    }
                } icon: {
                    SettingsIconSquare(pane: hit.pane)
                }
                .tag(hit)
            }
            .overlay {
                if hits.isEmpty { ContentUnavailableView.search(text: searchQuery) }
            }
        } else {
            List(selection: Binding(get: { Optional(pane) }, set: { if let next = $0 { select(next) } })) {
                ForEach(SettingsGroup.allCases) { group in
                    Section {
                        ForEach(group.panes) { entry in
                            Label {
                                Text(entry.title.localized)
                            } icon: {
                                SettingsIconSquare(pane: entry)
                            }
                            .tag(entry)
                        }
                    }
                }
            }
        }
    }

    private var detail: some View {
        Form {
            SettingsPaneContent(
                pane: pane,
                data: data,
                onOpen: { open($0, advanced: $0.opensAdvanced()) },
                onEditRule: { editingRule = $0 }
            )
        }
        .formStyle(.grouped)
        .id(pane)
        .navigationTitle(pane.title.localized)
        .settingsToast(data.activeToast)
    }

    private func select(_ next: SettingsPane) {
        pane = next
        storedPaneID = next.rawValue
    }

    private func show(_ hit: SettingsSearchHit?) {
        selectedHit = hit
        guard let hit else { return }
        if case .mechanism(let item) = hit.kind { open(item, advanced: hit.opensAdvanced) } else { select(hit.pane) }
    }

    /// Built-in mechanisms have no setting, so they open the list that describes them.
    private func open(_ item: SettingsMechanism, advanced: Bool) {
        select(item.kind == .configurable ? item.pane : .mechanismsMap)
        if advanced { data.advancedPane = item.pane }
    }
}
#endif
