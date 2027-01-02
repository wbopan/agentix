import Foundation

// MARK: - Settings Navigation Structure (4 x 3 = 12 Panes)

public enum SettingsGroup: String, CaseIterable, Identifiable, Hashable, Sendable {
    case client
    case engines
    case mechanisms
    case system

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .client: "Client"
        case .engines: "Engines"
        case .mechanisms: "Mechanisms"
        case .system: "Environment & System"
        }
    }

    public var panes: [SettingsPane] {
        SettingsPane.allCases.filter { $0.group == self }
    }
}

public enum SettingsPaneTint: String, Hashable, Sendable {
    case blue
    case purple
    case red
    case engineAntigravity
    case engineClaude
    case engineCodex
    case teal
    case indigo
    case orange
    case slate
    case networkBlue
}

public enum SettingScope: String, Hashable, Sendable {
    case thisDevice
    case syncedAcrossDevices
    case boardWide
    case engineOnly
    case runnerHost

    public var label: String {
        switch self {
        case .thisDevice: "This device only"
        case .syncedAcrossDevices: "Synced across devices"
        case .boardWide: "Board-wide policy"
        case .engineOnly: "Engine only"
        case .runnerHost: "Runner host"
        }
    }
}

public enum SettingsPane: String, CaseIterable, Identifiable, Hashable, Sendable {
    // Client
    case display
    case voice
    case notifications
    // Engines
    case antigravity
    case claude
    case codex
    // Mechanisms
    case context
    case coordination
    case memory
    // Environment & System
    case environment
    case network
    case mechanismsMap

    public var id: String { rawValue }

    public var group: SettingsGroup {
        switch self {
        case .display, .voice, .notifications: .client
        case .antigravity, .claude, .codex: .engines
        case .context, .coordination, .memory: .mechanisms
        case .environment, .network, .mechanismsMap: .system
        }
    }

    public var title: String {
        switch self {
        case .display: "Display & Chat"
        case .voice: "Voice & Input"
        case .notifications: "Notifications"
        case .antigravity: "Antigravity"
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .context: "Context & Lifecycle"
        case .coordination: "Coordination"
        case .memory: "Memory & Rules"
        case .environment: "Environment"
        case .network: "Network & Services"
        case .mechanismsMap: "Advanced"
        }
    }

    public var symbol: String {
        switch self {
        case .display: "display"
        case .voice: "mic.fill"
        case .notifications: "bell.badge.fill"
        case .antigravity: "sparkles"
        case .claude: "asterisk"
        case .codex: "chevron.left.forwardslash.chevron.right"
        case .context: "arrow.trianglehead.2.counterclockwise"
        case .coordination: "checkmark.shield.fill"
        case .memory: "book.closed.fill"
        case .environment: "shippingbox.fill"
        case .network: "network"
        case .mechanismsMap: "gearshape.2.fill"
        }
    }

    public var tint: SettingsPaneTint {
        switch self {
        case .display: .blue
        case .voice: .purple
        case .notifications: .red
        case .antigravity: .engineAntigravity
        case .claude: .engineClaude
        case .codex: .engineCodex
        case .context: .teal
        case .coordination: .indigo
        case .memory: .orange
        case .environment: .slate
        case .network: .networkBlue
        case .mechanismsMap: .slate
        }
    }

    public var isEngine: Bool {
        group == .engines
    }

    public var scopeBadge: String {
        switch self {
        case .display: "Device and Synced"
        case .voice: "Device and Synced"
        case .notifications: "Device and Hub"
        case .antigravity: "Antigravity only"
        case .claude: "Claude Code only"
        case .codex: "Codex only"
        case .context: "Board-wide policy"
        case .coordination: "All 3 engines"
        case .memory: "Wiki and Rules"
        case .environment: "Machine deployment"
        case .network: "Connection and Services"
        case .mechanismsMap: "All mechanisms, versions and reset"
        }
    }

    /// Maps legacy pane IDs (`general`, `connection`, `about`) and current raw values to a valid pane.
    public static func resolve(rawValue: String) -> SettingsPane? {
        if let exact = SettingsPane(rawValue: rawValue) { return exact }
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "general", "agy": return .antigravity
        case "claude-code", "claudecode": return .claude
        case "connection": return .network
        case "about", "mechanisms", "mechanisms_map", "all": return .mechanismsMap
        default: return nil
        }
    }
}

// MARK: - Defaults

public enum SettingsDefaults {
    public static let appearance = "system"
    public static let textScale = TextScalePolicy.defaultScale
    public static let hideThinking = true
    public static let showEvents = false
    public static let hideRevive = false
    public static let showAgentMessages = false
    public static let sendAudioAttachment = false

    // Zero-risk local device preferences
    public static let holdSpaceToDictate = true
    public static let holdSpaceDelayMs = 280
    public static let holdSpaceDelayOptions = [200, 280, 400]
    public static let unfocusedEnterToSend = true
    public static let voiceTextFade = true
    public static let voiceSpeechGain = true
    public static let voiceKeepCancelledSeconds = 15
    public static let voiceKeepCancelledOptions = [0, 10, 15, 30]
    public static let hapticsEnabled = true
    public static let shakeToReportBug = true

    // Board & server defaults (matched to protocol/src/policies.ts policyDefaults)
    public static let recycleEnabled = true
    public static let recycleIdleMinutes = 60
    public static let recycleTokens = 180_000
    public static let recycleTokenThresholdK = 180
    public static let compactTokens = 500_000
    public static let autoCompactThresholdK = 500
    public static let agyCompactEnabled = true
    public static let agyReviewPermissions = false
    public static let claudeMode = "bypassPermissions"
    public static let codexMode = "agent-full-access"
    public static let claudeThinkingDisplay = "summarized"
    public static let codexFilterMcpConflicts = false
    public static let claudeDialogMinutes = 30
    public static let codexProjectDocBytes = 131_072
    public static let codexRefreshHours = 6
    public static let codexCooldownSeconds = 120
    public static let progressNudge = "standard"
    public static let restartAutoResumeEnabled = true
    public static let restartAutoResumeMax = 2
    public static let restartAutoResumeWindowMinutes = 30
    public static let replyGateEnabled = true
    public static let replyGateUserBounceMax = 2
    public static let bubbleSplittingEnabled = true
    public static let bubbleSplitMax = 4
    public static let holdingQuietMinutes = 1
    public static let holdingMaxMinutes = 10
    public static let autoAttachUserMessage = true
    public static let subscriptionLoopLimit = 8
    public static let subscriptionLoopWindowMinutes = 5
    public static let memoryWatcherEnabled = true
    public static let memoryWatcherMessages = 10
    public static let memoryWatcherQuietMinutes = 12
    public static let wikiSemanticRecallEnabled = false
    public static let wikiSemanticRecallMaxFiles = 4
    public static let sandboxMode = "auto"
    public static let cleanWorktreeDays = 7
    public static let buildCacheIdleHours = 12
    public static let diskHighWaterPercent = 75
    public static let uploadDays = 7
    public static let pluginCheckMinutes = 30
    public static let activeNotificationDelaySeconds = 90
    public static let notifyChildren = true
    public static let timeSensitiveQuestions = true
    public static let asrDynamic = true
    public static let overviewSignalExpiryHours = 24
}

// MARK: - Phase-2 Ready Policies Config Abstraction (/v1/configs/policies)

/// Per-slot override inside `PoliciesConfig.claudeGateways`.
public struct ClaudeGatewayPolicyOverride: Codable, Equatable, Sendable {
    public var model: String?
    public var context: Int?

    public init(model: String? = nil, context: Int? = nil) {
        self.model = model
        self.context = context
    }
}

/// Wire-compatible client representation of Hub `configs("policies")` (`protocol/src/policies.ts`).
/// Every override field is optional; nil means the server default applies.
public struct SettingsPolicies: Codable, Equatable, Sendable {
    public var recycleEnabled: Bool?
    public var recycleIdleMinutes: Int?
    public var recycleTokens: Int?
    public var compactTokens: Int?
    public var agyCompactEnabled: Bool?
    public var agyReviewPermissions: Bool?
    public var agyCompactTokens: Int?
    public var claudeCompactTokens: Int?
    public var codexCompactTokens: Int?
    public var claudeDefaultModel: String?
    public var codexDefaultModel: String?
    public var claudeMode: String?
    public var codexMode: String?
    public var claudeThinkingDisplay: String?
    public var claudeGateways: [String: ClaudeGatewayPolicyOverride]?
    public var gatewayPlugins: [String]?
    public var codexFilterMcpConflicts: Bool?
    public var claudeDialogMinutes: Int?
    public var codexProjectDocBytes: Int?
    public var codexRefreshHours: Int?
    public var codexCooldownSeconds: Int?
    public var progressNudge: String?
    public var autoResumeMax: Int?
    public var maxBubbles: Int?
    public var replyGateMax: Int?
    public var holdingQuietMinutes: Int?
    public var holdingMaxMinutes: Int?
    public var subscriptionWakeLimit: Int?
    public var autoAttach: Bool?
    public var overviewExpiryHours: Int?
    public var notificationDelaySeconds: Int?
    public var notifyChildren: Bool?
    public var timeSensitiveQuestions: Bool?
    public var asrHotwords: [String]?
    public var asrDynamic: Bool?
    public var memoryWatcherEnabled: Bool?
    public var memoryBatchSize: Int?
    public var memoryQuietMinutes: Int?
    public var worktreeDays: Int?
    public var dependencyHours: Int?
    public var diskHighPercent: Int?
    public var uploadDays: Int?
    public var pluginCheckMinutes: Int?

    public init(
        recycleEnabled: Bool? = nil,
        recycleIdleMinutes: Int? = nil,
        recycleTokens: Int? = nil,
        compactTokens: Int? = nil,
        agyCompactEnabled: Bool? = nil,
        agyReviewPermissions: Bool? = nil,
        agyCompactTokens: Int? = nil,
        claudeCompactTokens: Int? = nil,
        codexCompactTokens: Int? = nil,
        claudeDefaultModel: String? = nil,
        codexDefaultModel: String? = nil,
        claudeMode: String? = nil,
        codexMode: String? = nil,
        claudeThinkingDisplay: String? = nil,
        claudeGateways: [String: ClaudeGatewayPolicyOverride]? = nil,
        gatewayPlugins: [String]? = nil,
        codexFilterMcpConflicts: Bool? = nil,
        claudeDialogMinutes: Int? = nil,
        codexProjectDocBytes: Int? = nil,
        codexRefreshHours: Int? = nil,
        codexCooldownSeconds: Int? = nil,
        progressNudge: String? = nil,
        autoResumeMax: Int? = nil,
        maxBubbles: Int? = nil,
        replyGateMax: Int? = nil,
        holdingQuietMinutes: Int? = nil,
        holdingMaxMinutes: Int? = nil,
        subscriptionWakeLimit: Int? = nil,
        autoAttach: Bool? = nil,
        overviewExpiryHours: Int? = nil,
        notificationDelaySeconds: Int? = nil,
        notifyChildren: Bool? = nil,
        timeSensitiveQuestions: Bool? = nil,
        asrHotwords: [String]? = nil,
        asrDynamic: Bool? = nil,
        memoryWatcherEnabled: Bool? = nil,
        memoryBatchSize: Int? = nil,
        memoryQuietMinutes: Int? = nil,
        worktreeDays: Int? = nil,
        dependencyHours: Int? = nil,
        diskHighPercent: Int? = nil,
        uploadDays: Int? = nil,
        pluginCheckMinutes: Int? = nil
    ) {
        self.recycleEnabled = recycleEnabled
        self.recycleIdleMinutes = recycleIdleMinutes
        self.recycleTokens = recycleTokens
        self.compactTokens = compactTokens
        self.agyCompactEnabled = agyCompactEnabled
        self.agyReviewPermissions = agyReviewPermissions
        self.agyCompactTokens = agyCompactTokens
        self.claudeCompactTokens = claudeCompactTokens
        self.codexCompactTokens = codexCompactTokens
        self.claudeDefaultModel = claudeDefaultModel
        self.codexDefaultModel = codexDefaultModel
        self.claudeMode = claudeMode
        self.codexMode = codexMode
        self.claudeThinkingDisplay = claudeThinkingDisplay
        self.claudeGateways = claudeGateways
        self.gatewayPlugins = gatewayPlugins
        self.codexFilterMcpConflicts = codexFilterMcpConflicts
        self.claudeDialogMinutes = claudeDialogMinutes
        self.codexProjectDocBytes = codexProjectDocBytes
        self.codexRefreshHours = codexRefreshHours
        self.codexCooldownSeconds = codexCooldownSeconds
        self.progressNudge = progressNudge
        self.autoResumeMax = autoResumeMax
        self.maxBubbles = maxBubbles
        self.replyGateMax = replyGateMax
        self.holdingQuietMinutes = holdingQuietMinutes
        self.holdingMaxMinutes = holdingMaxMinutes
        self.subscriptionWakeLimit = subscriptionWakeLimit
        self.autoAttach = autoAttach
        self.overviewExpiryHours = overviewExpiryHours
        self.notificationDelaySeconds = notificationDelaySeconds
        self.notifyChildren = notifyChildren
        self.timeSensitiveQuestions = timeSensitiveQuestions
        self.asrHotwords = asrHotwords
        self.asrDynamic = asrDynamic
        self.memoryWatcherEnabled = memoryWatcherEnabled
        self.memoryBatchSize = memoryBatchSize
        self.memoryQuietMinutes = memoryQuietMinutes
        self.worktreeDays = worktreeDays
        self.dependencyHours = dependencyHours
        self.diskHighPercent = diskHighPercent
        self.uploadDays = uploadDays
        self.pluginCheckMinutes = pluginCheckMinutes
    }

    public static let empty = SettingsPolicies()

    public func effectiveRecycleEnabled(defaults: SettingsPolicies? = nil) -> Bool {
        recycleEnabled ?? defaults?.recycleEnabled ?? SettingsDefaults.recycleEnabled
    }
    public func effectiveRecycleIdleMinutes(defaults: SettingsPolicies? = nil) -> Int {
        recycleIdleMinutes ?? defaults?.recycleIdleMinutes ?? SettingsDefaults.recycleIdleMinutes
    }
    public func effectiveRecycleTokenThresholdK(defaults: SettingsPolicies? = nil) -> Int {
        (recycleTokens ?? defaults?.recycleTokens ?? SettingsDefaults.recycleTokens) / 1_000
    }
    public func effectiveAutoCompactThresholdK(defaults: SettingsPolicies? = nil) -> Int {
        (compactTokens ?? defaults?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000
    }
    public func effectiveAgyCompactEnabled(defaults: SettingsPolicies? = nil) -> Bool {
        agyCompactEnabled ?? defaults?.agyCompactEnabled ?? SettingsDefaults.agyCompactEnabled
    }
    public func effectiveAgyCompactThresholdK(defaults: SettingsPolicies? = nil) -> Int {
        (agyCompactTokens ?? defaults?.agyCompactTokens ?? compactTokens ?? defaults?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000
    }
    public func effectiveAgyReviewPermissions(defaults: SettingsPolicies? = nil) -> Bool {
        agyReviewPermissions ?? defaults?.agyReviewPermissions ?? SettingsDefaults.agyReviewPermissions
    }
    public func effectiveClaudeCompactThresholdK(defaults: SettingsPolicies? = nil) -> Int {
        (claudeCompactTokens ?? defaults?.claudeCompactTokens ?? compactTokens ?? defaults?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000
    }
    public func effectiveCodexCompactThresholdK(defaults: SettingsPolicies? = nil) -> Int {
        (codexCompactTokens ?? defaults?.codexCompactTokens ?? compactTokens ?? defaults?.compactTokens ?? SettingsDefaults.compactTokens) / 1_000
    }
    public func effectiveClaudeMode(defaults: SettingsPolicies? = nil) -> String {
        claudeMode ?? defaults?.claudeMode ?? SettingsDefaults.claudeMode
    }
    public func effectiveClaudeThinkingDisplay(defaults: SettingsPolicies? = nil) -> String {
        claudeThinkingDisplay ?? defaults?.claudeThinkingDisplay ?? SettingsDefaults.claudeThinkingDisplay
    }
    public func effectiveClaudeDialogMinutes(defaults: SettingsPolicies? = nil) -> Int {
        claudeDialogMinutes ?? defaults?.claudeDialogMinutes ?? SettingsDefaults.claudeDialogMinutes
    }
    public func effectiveCodexMode(defaults: SettingsPolicies? = nil) -> String {
        codexMode ?? defaults?.codexMode ?? SettingsDefaults.codexMode
    }
    public func effectiveCodexProjectDocBytes(defaults: SettingsPolicies? = nil) -> Int {
        codexProjectDocBytes ?? defaults?.codexProjectDocBytes ?? SettingsDefaults.codexProjectDocBytes
    }
    public func effectiveCodexRefreshHours(defaults: SettingsPolicies? = nil) -> Int {
        codexRefreshHours ?? defaults?.codexRefreshHours ?? SettingsDefaults.codexRefreshHours
    }
    public func effectiveCodexCooldownSeconds(defaults: SettingsPolicies? = nil) -> Int {
        codexCooldownSeconds ?? defaults?.codexCooldownSeconds ?? SettingsDefaults.codexCooldownSeconds
    }
    public func effectiveCodexFilterMcpConflicts(defaults: SettingsPolicies? = nil) -> Bool {
        codexFilterMcpConflicts ?? defaults?.codexFilterMcpConflicts ?? SettingsDefaults.codexFilterMcpConflicts
    }
    public func effectiveProgressNudge(defaults: SettingsPolicies? = nil) -> String {
        progressNudge ?? defaults?.progressNudge ?? SettingsDefaults.progressNudge
    }
    public func effectiveRestartAutoResumeMax(defaults: SettingsPolicies? = nil) -> Int {
        autoResumeMax ?? defaults?.autoResumeMax ?? SettingsDefaults.restartAutoResumeMax
    }
    public func effectiveRestartAutoResumeEnabled(defaults: SettingsPolicies? = nil) -> Bool {
        effectiveRestartAutoResumeMax(defaults: defaults) > 0
    }
    public func effectiveReplyGateUserBounceMax(defaults: SettingsPolicies? = nil) -> Int {
        replyGateMax ?? defaults?.replyGateMax ?? SettingsDefaults.replyGateUserBounceMax
    }
    public func effectiveReplyGateEnabled(defaults: SettingsPolicies? = nil) -> Bool {
        effectiveReplyGateUserBounceMax(defaults: defaults) > 0
    }
    public func effectiveBubbleSplitMax(defaults: SettingsPolicies? = nil) -> Int {
        maxBubbles ?? defaults?.maxBubbles ?? SettingsDefaults.bubbleSplitMax
    }
    public func effectiveBubbleSplittingEnabled(defaults: SettingsPolicies? = nil) -> Bool {
        effectiveBubbleSplitMax(defaults: defaults) > 1
    }
    public func effectiveHoldingQuietMinutes(defaults: SettingsPolicies? = nil) -> Int {
        holdingQuietMinutes ?? defaults?.holdingQuietMinutes ?? SettingsDefaults.holdingQuietMinutes
    }
    public func effectiveHoldingMaxMinutes(defaults: SettingsPolicies? = nil) -> Int {
        holdingMaxMinutes ?? defaults?.holdingMaxMinutes ?? SettingsDefaults.holdingMaxMinutes
    }
    public func effectiveAutoAttachUserMessage(defaults: SettingsPolicies? = nil) -> Bool {
        autoAttach ?? defaults?.autoAttach ?? SettingsDefaults.autoAttachUserMessage
    }
    public func effectiveSubscriptionLoopLimit(defaults: SettingsPolicies? = nil) -> Int {
        subscriptionWakeLimit ?? defaults?.subscriptionWakeLimit ?? SettingsDefaults.subscriptionLoopLimit
    }
    public func effectiveMemoryWatcherEnabled(defaults: SettingsPolicies? = nil) -> Bool {
        memoryWatcherEnabled ?? defaults?.memoryWatcherEnabled ?? SettingsDefaults.memoryWatcherEnabled
    }
    public func effectiveMemoryWatcherMessages(defaults: SettingsPolicies? = nil) -> Int {
        memoryBatchSize ?? defaults?.memoryBatchSize ?? SettingsDefaults.memoryWatcherMessages
    }
    public func effectiveMemoryWatcherQuietMinutes(defaults: SettingsPolicies? = nil) -> Int {
        memoryQuietMinutes ?? defaults?.memoryQuietMinutes ?? SettingsDefaults.memoryWatcherQuietMinutes
    }
    public func effectiveCleanWorktreeDays(defaults: SettingsPolicies? = nil) -> Int {
        worktreeDays ?? defaults?.worktreeDays ?? SettingsDefaults.cleanWorktreeDays
    }
    public func effectiveBuildCacheIdleHours(defaults: SettingsPolicies? = nil) -> Int {
        dependencyHours ?? defaults?.dependencyHours ?? SettingsDefaults.buildCacheIdleHours
    }
    public func effectiveDiskHighWaterPercent(defaults: SettingsPolicies? = nil) -> Int {
        diskHighPercent ?? defaults?.diskHighPercent ?? SettingsDefaults.diskHighWaterPercent
    }
    public func effectiveUploadDays(defaults: SettingsPolicies? = nil) -> Int {
        uploadDays ?? defaults?.uploadDays ?? SettingsDefaults.uploadDays
    }
    public func effectivePluginCheckMinutes(defaults: SettingsPolicies? = nil) -> Int {
        pluginCheckMinutes ?? defaults?.pluginCheckMinutes ?? SettingsDefaults.pluginCheckMinutes
    }
    public func effectiveActiveNotificationDelaySeconds(defaults: SettingsPolicies? = nil) -> Int {
        notificationDelaySeconds ?? defaults?.notificationDelaySeconds ?? SettingsDefaults.activeNotificationDelaySeconds
    }
    public func effectiveNotifyChildren(defaults: SettingsPolicies? = nil) -> Bool {
        notifyChildren ?? defaults?.notifyChildren ?? SettingsDefaults.notifyChildren
    }
    public func effectiveTimeSensitiveQuestions(defaults: SettingsPolicies? = nil) -> Bool {
        timeSensitiveQuestions ?? defaults?.timeSensitiveQuestions ?? SettingsDefaults.timeSensitiveQuestions
    }
    public func effectiveAsrDynamic(defaults: SettingsPolicies? = nil) -> Bool {
        asrDynamic ?? defaults?.asrDynamic ?? SettingsDefaults.asrDynamic
    }
    public func effectiveOverviewSignalExpiryHours(defaults: SettingsPolicies? = nil) -> Int {
        overviewExpiryHours ?? defaults?.overviewExpiryHours ?? SettingsDefaults.overviewSignalExpiryHours
    }

    // Convenience zero-arg properties
    public var effectiveRecycleEnabled: Bool { effectiveRecycleEnabled(defaults: nil) }
    public var effectiveRecycleIdleMinutes: Int { effectiveRecycleIdleMinutes(defaults: nil) }
    public var effectiveRecycleTokenThresholdK: Int { effectiveRecycleTokenThresholdK(defaults: nil) }
    public var effectiveAutoCompactThresholdK: Int { effectiveAutoCompactThresholdK(defaults: nil) }
    public var effectiveAgyCompactEnabled: Bool { effectiveAgyCompactEnabled(defaults: nil) }
    public var effectiveAgyReviewPermissions: Bool { effectiveAgyReviewPermissions(defaults: nil) }
    public var effectiveRestartAutoResumeMax: Int { effectiveRestartAutoResumeMax(defaults: nil) }
    public var effectiveRestartAutoResumeEnabled: Bool { effectiveRestartAutoResumeEnabled(defaults: nil) }
    public var effectiveReplyGateUserBounceMax: Int { effectiveReplyGateUserBounceMax(defaults: nil) }
    public var effectiveReplyGateEnabled: Bool { effectiveReplyGateEnabled(defaults: nil) }
    public var effectiveBubbleSplitMax: Int { effectiveBubbleSplitMax(defaults: nil) }
    public var effectiveBubbleSplittingEnabled: Bool { effectiveBubbleSplittingEnabled(defaults: nil) }
    public var effectiveHoldingQuietMinutes: Int { effectiveHoldingQuietMinutes(defaults: nil) }
    public var effectiveHoldingMaxMinutes: Int { effectiveHoldingMaxMinutes(defaults: nil) }
    public var effectiveAutoAttachUserMessage: Bool { effectiveAutoAttachUserMessage(defaults: nil) }
    public var effectiveSubscriptionLoopLimit: Int { effectiveSubscriptionLoopLimit(defaults: nil) }
    public var effectiveMemoryWatcherEnabled: Bool { effectiveMemoryWatcherEnabled(defaults: nil) }
    public var effectiveMemoryWatcherMessages: Int { effectiveMemoryWatcherMessages(defaults: nil) }
    public var effectiveMemoryWatcherQuietMinutes: Int { effectiveMemoryWatcherQuietMinutes(defaults: nil) }
    public var effectiveCleanWorktreeDays: Int { effectiveCleanWorktreeDays(defaults: nil) }
    public var effectiveBuildCacheIdleHours: Int { effectiveBuildCacheIdleHours(defaults: nil) }
    public var effectiveDiskHighWaterPercent: Int { effectiveDiskHighWaterPercent(defaults: nil) }
    public var effectiveActiveNotificationDelaySeconds: Int { effectiveActiveNotificationDelaySeconds(defaults: nil) }
    public var effectiveOverviewSignalExpiryHours: Int { effectiveOverviewSignalExpiryHours(defaults: nil) }

    public static func formatClaudeMode(_ mode: String) -> String {
        switch mode {
        case "bypassPermissions": "Bypass Permissions"
        case "acceptEdits": "Accept Edits"
        case "auto": "Auto"
        case "plan": "Plan"
        case "default": "Default"
        default: mode
        }
    }

    public static func formatClaudeThinkingDisplay(_ display: String) -> String {
        switch display {
        case "summarized": "Summarized"
        case "omitted": "Omitted"
        default: display
        }
    }

    public static func formatCodexMode(_ mode: String) -> String {
        switch mode {
        case "agent-full-access": "Full Access"
        case "agent": "Agent"
        case "workspace-write": "Workspace Write"
        case "read-only": "Read-Only"
        default: mode
        }
    }

    public static func formatProgressNudge(_ level: String) -> String {
        switch level {
        case "off": "Off"
        case "active": "Active"
        case "standard": "Standard"
        case "relaxed": "Relaxed"
        default: level
        }
    }

    public static func formatBytesKB(_ bytes: Int) -> String {
        if bytes >= 1_048_576 && bytes % 1_048_576 == 0 {
            return "\(bytes / 1_048_576) MB"
        }
        return "\(max(1, bytes / 1024)) KB"
    }

    /// Count of override keys explicitly set in this policies payload.
    public var modifiedOverrideCount: Int {
        var count = 0
        if recycleEnabled != nil { count += 1 }
        if recycleIdleMinutes != nil { count += 1 }
        if recycleTokens != nil { count += 1 }
        if compactTokens != nil { count += 1 }
        if agyCompactEnabled != nil { count += 1 }
        if agyReviewPermissions != nil { count += 1 }
        if agyCompactTokens != nil { count += 1 }
        if claudeCompactTokens != nil { count += 1 }
        if codexCompactTokens != nil { count += 1 }
        if let m = claudeDefaultModel, !m.isEmpty { count += 1 }
        if let m = codexDefaultModel, !m.isEmpty { count += 1 }
        if claudeMode != nil { count += 1 }
        if codexMode != nil { count += 1 }
        if claudeThinkingDisplay != nil { count += 1 }
        if let g = claudeGateways, !g.isEmpty { count += 1 }
        if gatewayPlugins != nil { count += 1 }
        if codexFilterMcpConflicts != nil { count += 1 }
        if claudeDialogMinutes != nil { count += 1 }
        if codexProjectDocBytes != nil { count += 1 }
        if codexRefreshHours != nil { count += 1 }
        if codexCooldownSeconds != nil { count += 1 }
        if progressNudge != nil { count += 1 }
        if autoResumeMax != nil { count += 1 }
        if maxBubbles != nil { count += 1 }
        if replyGateMax != nil { count += 1 }
        if holdingQuietMinutes != nil { count += 1 }
        if holdingMaxMinutes != nil { count += 1 }
        if subscriptionWakeLimit != nil { count += 1 }
        if autoAttach != nil { count += 1 }
        if overviewExpiryHours != nil { count += 1 }
        if notificationDelaySeconds != nil { count += 1 }
        if notifyChildren != nil { count += 1 }
        if timeSensitiveQuestions != nil { count += 1 }
        if let hotwords = asrHotwords, !hotwords.isEmpty { count += 1 }
        if asrDynamic != nil { count += 1 }
        if memoryWatcherEnabled != nil { count += 1 }
        if memoryBatchSize != nil { count += 1 }
        if memoryQuietMinutes != nil { count += 1 }
        if worktreeDays != nil { count += 1 }
        if dependencyHours != nil { count += 1 }
        if diskHighPercent != nil { count += 1 }
        if uploadDays != nil { count += 1 }
        if pluginCheckMinutes != nil { count += 1 }
        return count
    }

    public mutating func resetAll() {
        self = .empty
    }

    /// Validates whether a Claude model ID is accepted by `PoliciesConfig.claudeDefaultModel`
    /// (rejects `default*`, `@max`/`@ultra`/`@persistent`, and `haiku@*` / `claude-opus-5@*`).
    public static func isValidClaudeDefaultModel(_ id: String) -> Bool {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 160 else { return false }
        let lower = trimmed.lowercased()
        if lower == "default" || lower.hasPrefix("default@") { return false }
        if lower.hasSuffix("@max") || lower.hasSuffix("@ultra") || lower.hasSuffix("@persistent") { return false }
        if lower.contains("haiku@") || lower.hasPrefix("claude-opus-5@") { return false }
        return true
    }

    /// Normalizes a policy snapshot before `PUT /v1/configs/policies`:
    /// - Keeps `holdingQuietMinutes <= holdingMaxMinutes` against effective defaults.
    /// - Trims and deduplicates `asrHotwords` (capped at 100 entries, <= 64 chars each).
    public func normalizedForWire(defaults: SettingsPolicies? = nil) -> SettingsPolicies {
        var copy = self
        if let words = copy.asrHotwords {
            var seen = Set<String>()
            var cleaned: [String] = []
            for raw in words {
                let w = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !w.isEmpty, w.count <= 64,
                      w.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }),
                      seen.insert(w).inserted else { continue }
                cleaned.append(w)
                if cleaned.count >= 100 { break }
            }
            copy.asrHotwords = cleaned.isEmpty ? nil : cleaned
        }
        let quiet = copy.effectiveHoldingQuietMinutes(defaults: defaults)
        let maxWait = copy.effectiveHoldingMaxMinutes(defaults: defaults)
        if quiet > maxWait {
            if copy.holdingQuietMinutes != nil && copy.holdingMaxMinutes == nil {
                copy.holdingMaxMinutes = quiet
            } else {
                copy.holdingQuietMinutes = maxWait
            }
        }
        return copy
    }
}

/// Wire envelope returned by `GET /v1/configs/policies` and `PUT /v1/configs/policies`.
public struct SettingsPoliciesEnvelope: Codable, Equatable, Sendable {
    public var version: Int
    public var body: SettingsPolicies
    public var defaults: SettingsPolicies?
    public var memoryWatcherState: String?

    public init(version: Int = 0, body: SettingsPolicies = .empty, defaults: SettingsPolicies? = nil) {
        self.version = version
        self.body = body
        self.defaults = defaults
    }

    private enum CodingKeys: String, CodingKey { case version, body, defaults, memoryWatcherState }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decode(Int.self, forKey: .version)
        body = try c.decode(SettingsPolicies.self, forKey: .body)
        defaults = try? c.decodeIfPresent(SettingsPolicies.self, forKey: .defaults)
        memoryWatcherState = try? c.decodeIfPresent(String.self, forKey: .memoryWatcherState)
    }
}

/// Request payload for `PUT /v1/configs/policies`.
public struct SettingsPoliciesUpdatePayload: Codable, Equatable, Sendable {
    public var version: Int
    public var body: SettingsPolicies

    public init(version: Int, body: SettingsPolicies) {
        self.version = version
        self.body = body
    }
}

// MARK: - 52-Item Built-in & Configurable Mechanisms Catalog

public enum MechanismDomain: String, CaseIterable, Identifiable, Hashable, Sendable {
    case contextLifecycle
    case coordinationGuards
    case memoryMaintenance
    case enginesQuota
    case sandboxNetwork
    case voiceInput
    case notificationsDiagnostics

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .contextLifecycle: "Context & Lifecycle"
        case .coordinationGuards: "Coordination & Guards"
        case .memoryMaintenance: "Memory & Maintenance"
        case .enginesQuota: "Engines & Quota"
        case .sandboxNetwork: "Sandbox & Network"
        case .voiceInput: "Voice & Input"
        case .notificationsDiagnostics: "Notifications & Diagnostics"
        }
    }
}

public enum MechanismKind: String, Hashable, Sendable {
    case configurable
    case builtInGuard
}

public enum MechanismMapFilter: String, CaseIterable, Identifiable, Hashable, Sendable {
    case all
    case configurable
    case modified
    case builtInGuard

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .all: "All"
        case .configurable: "Customizable"
        case .modified: "Modified"
        case .builtInGuard: "Built-in Guards"
        }
    }
}

public struct SettingsMechanism: Identifiable, Hashable, Sendable {
    public let number: Int
    public let id: String
    public let title: String
    public let summary: String
    public let domain: MechanismDomain
    public let pane: SettingsPane
    public let kind: MechanismKind
    public let scope: SettingScope
    public let defaultSummary: String
    public let keywords: [String]

    /// Mechanisms whose setting sits behind its pane's `Advanced…` button.
    private static let advancedIDs: Set<String> = [
        "explicit-reply-gate", "holding-updates", "subscription-loop-breaker",
        "host-process-sandbox", "worktree-disk-cleanup",
        "streaming-asr-fallback", "unfocused-enter-send",
    ]

    /// Some mechanisms have settings on both sides of the button. These words name the ones on the other side
    /// from where the mechanism itself opens.
    private static let otherSideTerms: [String: [String]] = [
        "explicit-reply-gate": ["progress", "nudge", "进度提醒", "提醒"],
        "streaming-asr-fallback": ["voice", "asr", "dictation", "streaming", "语音", "听写"],
        "antigravity-policies": [
            "mode", "plan", "review", "credits", "outside", "workspace", "access", "terminal", "sandbox", "trusted",
        ],
        "custom-gateway-slots": ["plugin", "plugins", "allowlists"],
        "haptics-shortcuts": ["fade", "fade-in", "淡入"],
    ]

    /// Multi-word phrases naming settings on the other side when single words are ambiguous (e.g. "tool permission"
    /// lives in Antigravity Advanced while "agy permission" points to the main pane's review switch).
    private static let otherSidePhrases: [String: [String]] = [
        "antigravity-policies": ["tool permission"],
    ]

    /// Specific words that keep a default-Advanced mechanism on the Advanced side even alongside broad domain words.
    private static let keepAdvancedTerms: [String: [String]] = [
        "streaming-asr-fallback": ["cancel", "cancelled", "draft", "fallback", "pcm", "retention", "兜底"],
    ]

    /// Whether the setting is behind its pane's `Advanced…` button. A search passes its query, since the words
    /// say which setting of a mechanism the user is after.
    public func opensAdvanced(for query: String = "") -> Bool {
        let isAdvanced = Self.advancedIDs.contains(id)
        guard let terms = Self.otherSideTerms[id] else { return isAdvanced }
        let tokens = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init).filter { $0.count >= 2 }
        if isAdvanced, let keep = Self.keepAdvancedTerms[id],
           tokens.contains(where: { token in keep.contains { $0.hasPrefix(token) } }) {
            return true
        }
        let normalized = tokens.joined(separator: " ")
        let namesOtherSide = tokens.contains { token in terms.contains { $0.hasPrefix(token) } }
            || (Self.otherSidePhrases[id]?.contains { normalized.contains($0) } ?? false)
        return isAdvanced != namesOtherSide
    }

    public init(
        number: Int,
        id: String,
        title: String,
        summary: String,
        domain: MechanismDomain,
        pane: SettingsPane,
        kind: MechanismKind,
        scope: SettingScope,
        defaultSummary: String,
        keywords: [String]
    ) {
        self.number = number
        self.id = id
        self.title = title
        self.summary = summary
        self.domain = domain
        self.pane = pane
        self.kind = kind
        self.scope = scope
        self.defaultSummary = defaultSummary
        self.keywords = keywords
    }
}

public struct SettingsSearchHit: Identifiable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case pane(SettingsPane)
        case mechanism(SettingsMechanism)
    }

    public let id: String
    public let title: String
    public let subtitle: String
    public let pane: SettingsPane
    public let valueBadge: String?
    public let kind: Kind
    /// The matching setting is in the pane's `Advanced…` sheet.
    public let opensAdvanced: Bool

    public init(
        id: String,
        title: String,
        subtitle: String,
        pane: SettingsPane,
        valueBadge: String? = nil,
        kind: Kind,
        opensAdvanced: Bool = false
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.pane = pane
        self.valueBadge = valueBadge
        self.kind = kind
        self.opensAdvanced = opensAdvanced
    }
}

public enum SettingsCatalog {
    /// Complete inventory of all 52 Agentix custom mechanisms across 7 domains.
    public static let mechanisms: [SettingsMechanism] = [
        // 1. Context & Lifecycle (8)
        SettingsMechanism(
            number: 1, id: "idle-recycle", title: "Cold-Boundary Auto-Recycle",
            summary: "Starts a fresh session with a structured handoff pack when idle and large.",
            domain: .contextLifecycle, pane: .context, kind: .configurable, scope: .boardWide,
            defaultSummary: "60m / 180K",
            keywords: ["recycle", "cold", "handoff", "idle", "token", "回收", "冷边界", "交接"]
        ),
        SettingsMechanism(
            number: 2, id: "active-auto-compact", title: "Active Auto-Compaction",
            summary: "Compacts active sessions at 500K tokens or 80% of smaller context windows.",
            domain: .contextLifecycle, pane: .context, kind: .configurable, scope: .boardWide,
            defaultSummary: "500K / 80%",
            keywords: ["compact", "autocompact", "context", "window", "压缩", "上下文"]
        ),
        SettingsMechanism(
            number: 3, id: "cross-engine-move", title: "Cross-Engine Move Handoff",
            summary: "Retires the old session and builds a structured handoff when switching engine families.",
            domain: .contextLifecycle, pane: .context, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "40K / 24K chars",
            keywords: ["move", "handoff", "switch", "engine", "跨引擎", "热切换"]
        ),
        SettingsMechanism(
            number: 4, id: "idle-session-unload", title: "Idle Session Memory Unload",
            summary: "Closes idle loaded sessions after 15 minutes and reloads transparently on next message.",
            domain: .contextLifecycle, pane: .context, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "15m",
            keywords: ["unload", "memory", "idle", "close", "内存", "卸载"]
        ),
        SettingsMechanism(
            number: 5, id: "host-reap-rss", title: "Host Reap & RSS Memory Rotation",
            summary: "Stops idle engine hosts and rotates processes exceeding 1.5 GB RSS while idle.",
            domain: .contextLifecycle, pane: .context, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "30m / 1.5 GB",
            keywords: ["host", "reap", "rss", "memory", "drain", "宿主", "内存上限"]
        ),
        SettingsMechanism(
            number: 6, id: "restart-auto-resume", title: "Restart Auto-Resume",
            summary: "Automatically resumes turns interrupted by a runner or host restart with duplicate protection.",
            domain: .contextLifecycle, pane: .context, kind: .configurable, scope: .boardWide,
            defaultSummary: "2x / 30m",
            keywords: ["resume", "restart", "crash", "recover", "续跑", "重启"]
        ),
        SettingsMechanism(
            number: 7, id: "retry-stall-recovery", title: "Undelivered Retry & Stall Recovery",
            summary: "Exponentially retries undelivered input and recovers stalled sessions via cancel_idle.",
            domain: .contextLifecycle, pane: .context, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "5s / 6x max",
            keywords: ["retry", "stall", "backoff", "offline", "cancel_idle", "退避", "假死"]
        ),
        SettingsMechanism(
            number: 8, id: "persistent-archive-undo", title: "Persistent Archive & Undo",
            summary: "Archives threads on the hub, clears active subscriptions and timers, and supports Cmd+Z undo.",
            domain: .contextLifecycle, pane: .context, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "Cmd+Z undo",
            keywords: ["archive", "undo", "reopen", "归档", "撤销"]
        ),

        // 2. Coordination & Guards (9)
        SettingsMechanism(
            number: 9, id: "explicit-reply-gate", title: "Explicit Messaging & Reply Gate",
            summary: "Requires explicit send_message or no_reply_needed and bounces silent turns back.",
            domain: .coordinationGuards, pane: .coordination, kind: .configurable, scope: .boardWide,
            defaultSummary: "2x bounce",
            keywords: ["reply", "gate", "bounce", "send_message", "no_reply_needed", "progress nudge", "nudge", "防漏回", "弹回", "进度提醒"]
        ),
        SettingsMechanism(
            number: 10, id: "smart-bubble-splitting", title: "Smart Bubble Splitting",
            summary: "Splits multi-paragraph conversational replies into readable short bubbles.",
            domain: .coordinationGuards, pane: .coordination, kind: .configurable, scope: .boardWide,
            defaultSummary: "Max 4 bubbles",
            keywords: ["bubble", "split", "paragraph", "气泡", "分气泡"]
        ),
        SettingsMechanism(
            number: 11, id: "holding-updates", title: "Coordinator Holding Updates",
            summary: "Batches peer updates after holding_updates until 1 minute quiet or 10 minutes max.",
            domain: .coordinationGuards, pane: .coordination, kind: .configurable, scope: .boardWide,
            defaultSummary: "1m / 10m",
            keywords: ["holding", "batch", "updates", "coordinator", "暂存", "汇总"]
        ),
        SettingsMechanism(
            number: 12, id: "auto-attach-cite", title: "User Citation Auto-Attach & Cycle Guard",
            summary: "Server-verified user quote forwarding on spawn and immediate peer posts with cycle blocking.",
            domain: .coordinationGuards, pane: .coordination, kind: .configurable, scope: .boardWide,
            defaultSummary: "On / 8 msgs",
            keywords: ["cite", "citation", "auto_attach", "cycle", "引用", "防环"]
        ),
        SettingsMechanism(
            number: 13, id: "spawn-auto-subscribe", title: "Spawn Auto-Subscribe & Turn-End Join",
            summary: "Subscribes coordinator and spawned peer bidirectionally and batches turn-end deliveries.",
            domain: .coordinationGuards, pane: .coordination, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "10s grace",
            keywords: ["spawn", "subscribe", "turn", "grace", "订阅", "派工"]
        ),
        SettingsMechanism(
            number: 14, id: "subscription-loop-breaker", title: "Subscription Loop Breaker",
            summary: "Automatically unsubscribes peer loops exceeding 8 non-user wakes within 5 minutes.",
            domain: .coordinationGuards, pane: .coordination, kind: .configurable, scope: .boardWide,
            defaultSummary: "8 / 5m",
            keywords: ["loop", "breaker", "subscription", "circuit", "死循环", "熔断"]
        ),
        SettingsMechanism(
            number: 15, id: "steer-while-working", title: "Message While Working (Steer / Queue)",
            summary: "Controls whether messages sent mid-turn steer immediately or queue across all three engines.",
            domain: .coordinationGuards, pane: .coordination, kind: .configurable, scope: .boardWide,
            defaultSummary: "Steer",
            keywords: ["steer", "queue", "working", "interrupt", "插话", "排队"]
        ),
        SettingsMechanism(
            number: 16, id: "github-ci-watch", title: "GitHub Actions CI Watch Webhook",
            summary: "Wakes watching agents on PR or SHA check completion with 24-hour TTL and deduplication.",
            domain: .coordinationGuards, pane: .coordination, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "24h TTL",
            keywords: ["ci", "github", "webhook", "watch_ci", "actions", "监听"]
        ),
        SettingsMechanism(
            number: 17, id: "engine-tool-hooks", title: "Engine Tool Intercept & MCP Signature Hook",
            summary: "Blocks conflicting native schedulers and injects compact MCP tool signatures with 30m cache.",
            domain: .coordinationGuards, pane: .antigravity, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "30m MCP cache",
            keywords: ["hook", "mcp", "signature", "intercept", "schedule", "钩子", "拦截"]
        ),

        // 3. Memory & Maintenance (7)
        SettingsMechanism(
            number: 18, id: "resident-wiki-pinning", title: "Resident Wiki & Prefix Snapshot Pinning",
            summary: "Loads the four resident memory files and pins per-session content hashes to preserve prompt cache.",
            domain: .memoryMaintenance, pane: .memory, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "2000 sessions",
            keywords: ["wiki", "resident", "prefix", "cache", "pinning", "常驻记忆", "前缀锁定"]
        ),
        SettingsMechanism(
            number: 19, id: "memory-watcher", title: "Wiki Incremental Memory Watcher",
            summary: "The Hub batches messages for the memory maintainer. Reviews use your coding engine’s quota.",
            domain: .memoryMaintenance, pane: .memory, kind: .configurable, scope: .runnerHost,
            defaultSummary: "10 msgs / 12m",
            keywords: ["watcher", "memory", "dream", "batch", "wiki", "记忆", "观察器"]
        ),
        SettingsMechanism(
            number: 20, id: "wiki-semantic-recall", title: "Wiki On-Demand Semantic Recall",
            summary: "Selects up to 4 relevant topic files per conversation turn and re-recalls after compaction.",
            domain: .memoryMaintenance, pane: .memory, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "Off / 4 files",
            keywords: ["recall", "semantic", "wiki", "rag", "召回", "语义记忆"]
        ),
        SettingsMechanism(
            number: 21, id: "global-instructions-rules", title: "Cross-Engine Instructions & Rules",
            summary: "Manages shared AGENTS.md, PRINCIPLES.md, engine-specific instruction files, and custom rules.",
            domain: .memoryMaintenance, pane: .memory, kind: .configurable, scope: .runnerHost,
            defaultSummary: "24 KB / 200 KB",
            keywords: ["instructions", "rules", "agents.md", "principles.md", "claude.md", "codex.md", "指令", "规则"]
        ),
        SettingsMechanism(
            number: 22, id: "notes-maintainer", title: "Repository Engineering Notes Maintainer",
            summary: "Scheduled per-repository maintenance keeping docs/notes accurate against recent commits.",
            domain: .memoryMaintenance, pane: .memory, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "Per repo",
            keywords: ["notes", "docs", "maintainer", "工程笔记", "排雷"]
        ),
        SettingsMechanism(
            number: 23, id: "swarm-maintainer", title: "Daily Swarm Cost & Health Audit",
            summary: "Scans 24h and 72h spend, cold cache ratio, duplicate watchers, and quota pressure daily.",
            domain: .memoryMaintenance, pane: .memory, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "Daily 07:00",
            keywords: ["swarm", "maintainer", "cost", "audit", "巡检", "成本"]
        ),
        SettingsMechanism(
            number: 24, id: "background-services", title: "Managed Background Daemons",
            summary: "Runs configured event listeners and timers with 30s start debounce, 120s offline stop, and 5 MB log rotation.",
            domain: .memoryMaintenance, pane: .network, kind: .configurable, scope: .runnerHost,
            defaultSummary: "30s / 120s",
            keywords: ["services", "daemons", "listeners", "timers", "后台服务", "守护进程"]
        ),

        // 4. Engines & Quota (7)
        SettingsMechanism(
            number: 25, id: "multi-account-keepalive", title: "Multi-Account Slots, HOME Shims & Keepalive",
            summary: "Isolates multiple Antigravity, Claude Code, and Codex accounts with 6-hour OAuth keepalive.",
            domain: .enginesQuota, pane: .claude, kind: .configurable, scope: .runnerHost,
            defaultSummary: "6h keepalive",
            keywords: ["accounts", "oauth", "shim", "claude", "codex", "antigravity", "多账号", "保活"]
        ),
        SettingsMechanism(
            number: 26, id: "custom-gateway-slots", title: "Anthropic-Compatible Gateway Slots",
            summary: "Maps third-party gateway models to isolated Claude Code slots with custom context and plugin allowlists.",
            domain: .enginesQuota, pane: .claude, kind: .configurable, scope: .engineOnly,
            defaultSummary: "Isolated home",
            keywords: ["gateway", "claude", "provider", "kimi", "glm", "deepseek", "网关", "槽位"]
        ),
        SettingsMechanism(
            number: 27, id: "antigravity-policies", title: "Antigravity Execution & Permission Policies",
            summary: "Controls agent mode, tool permission, plan review, AI credits, outside workspace access, and terminal sandbox.",
            domain: .enginesQuota, pane: .antigravity, kind: .configurable, scope: .engineOnly,
            defaultSummary: "6 policies",
            keywords: ["antigravity", "agy", "permission", "sandbox", "credits", "trusted", "权限"]
        ),
        SettingsMechanism(
            number: 28, id: "quota-probes-cache", title: "Cross-Machine Quota Probes & Backoff",
            summary: "Caches provider quotas (3m AGY, 5m Claude and Codex), keeps sleeping snapshots 24h, and backs off on 429.",
            domain: .enginesQuota, pane: .codex, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "3m / 5m / 24h",
            keywords: ["quota", "usage", "probe", "429", "backoff", "配额", "额度"]
        ),
        SettingsMechanism(
            number: 29, id: "metered-cost-accounting", title: "Cross-Engine Metered Cost Accounting",
            summary: "Estimates equivalent API spend across all three engines including cache reads and cache writes.",
            domain: .enginesQuota, pane: .codex, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "API equivalent",
            keywords: ["cost", "metered", "billing", "spend", "计费", "花费"]
        ),
        SettingsMechanism(
            number: 30, id: "plugin-canary-telemetry", title: "Plugin Canary Health & Call Telemetry",
            summary: "Runs read-only plugin health probes every 30m (6h for heavy tools) and retains 90-day call stats.",
            domain: .enginesQuota, pane: .network, kind: .configurable, scope: .runnerHost,
            defaultSummary: "30m / 90d",
            keywords: ["plugin", "canary", "health", "telemetry", "mcp", "插件", "巡检"]
        ),
        SettingsMechanism(
            number: 31, id: "env-sanitization", title: "Child Engine Environment Sanitization",
            summary: "Strips parent engine environment variables before launching child hosts to prevent account bleed.",
            domain: .enginesQuota, pane: .codex, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "Enforced",
            keywords: ["env", "sanitize", "isolation", "claude", "codex", "脱敏", "串号"]
        ),

        // 5. Sandbox & Network (7)
        SettingsMechanism(
            number: 32, id: "host-process-sandbox", title: "Host Process Sandbox (bwrap / Seatbelt)",
            summary: "Docker-free process isolation with read-only root, hidden sibling worktrees, and orphan tree cleanup.",
            domain: .sandboxNetwork, pane: .environment, kind: .configurable, scope: .runnerHost,
            defaultSummary: "auto (bwrap)",
            keywords: ["sandbox", "bwrap", "seatbelt", "isolation", "沙盒", "隔离"]
        ),
        SettingsMechanism(
            number: 33, id: "worktree-disk-cleanup", title: "Sandbox Disk, Worktree & Upload Cleanup",
            summary: "Reclaims idle build caches after 12h, clean worktrees after 7d, uploads after 7d, and high-water disk over 75%.",
            domain: .sandboxNetwork, pane: .environment, kind: .configurable, scope: .runnerHost,
            defaultSummary: "12h / 7d / 75%",
            keywords: ["cleanup", "worktree", "disk", "cache", "uploads", "清理", "工作树", "磁盘"]
        ),
        SettingsMechanism(
            number: 34, id: "worktree-auto-heal", title: "Isolated Worktree Auto-Create & Heal",
            summary: "Creates per-agent git worktrees, resets merged branches to origin default, and initializes submodules.",
            domain: .sandboxNetwork, pane: .environment, kind: .builtInGuard, scope: .runnerHost,
            defaultSummary: "Auto-heal",
            keywords: ["worktree", "git", "branch", "submodule", "工作树", "自愈"]
        ),
        SettingsMechanism(
            number: 35, id: "egress-circuit-breaker", title: "Two-Tier Egress Circuit Breaker",
            summary: "Probes egress every 15s, switches ports on failure, and locks standby outbound after 75s outage.",
            domain: .sandboxNetwork, pane: .network, kind: .configurable, scope: .runnerHost,
            defaultSummary: "15s / 75s lock",
            keywords: ["egress", "proxy", "outbound", "circuit", "failover", "出口", "熔断", "网络"]
        ),
        SettingsMechanism(
            number: 36, id: "cloud-drive-fuse", title: "Cloud Drive FUSE Mount",
            summary: "Mounts cloud storage via rclone with 5 GB / 24h VFS cache, 5m directory cache, and direct routing.",
            domain: .sandboxNetwork, pane: .network, kind: .configurable, scope: .runnerHost,
            defaultSummary: "5 GB / 24h",
            keywords: ["drive", "rclone", "fuse", "mount", "storage", "云盘", "挂载"]
        ),
        SettingsMechanism(
            number: 37, id: "imported-history", title: "Imported History",
            summary: "Reads imported transcripts and attachments from local storage when the originals are unavailable.",
            domain: .sandboxNetwork, pane: .network, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "Read-only",
            keywords: ["history", "offline", "artifacts", "attachments"]
        ),
        SettingsMechanism(
            number: 38, id: "versioned-configs-history", title: "Versioned Configs & 50-Version Rollback",
            summary: "Stores Hub configs with optimistic concurrency locking, 50-version history, and live runner push.",
            domain: .sandboxNetwork, pane: .environment, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "50 versions",
            keywords: ["config", "version", "history", "rollback", "历史", "回滚"]
        ),

        // 6. Voice & Input (7)
        SettingsMechanism(
            number: 39, id: "streaming-asr-fallback", title: "Streaming Dictation & File Recovery",
            summary: "Streams audio live while recording 16 kHz PCM locally for automatic recovery and cancelled draft retention.",
            domain: .voiceInput, pane: .voice, kind: .configurable, scope: .thisDevice,
            defaultSummary: "15s keep / 7d",
            keywords: ["voice", "asr", "dictation", "draft", "pcm", "fallback", "语音", "听写", "兜底"]
        ),
        SettingsMechanism(
            number: 40, id: "dynamic-asr-hotwords", title: "Dynamic ASR Context & Hotword Mining",
            summary: "Extracts conversation context and frequent technical terms up to 100 hotwords per dictation.",
            domain: .voiceInput, pane: .voice, kind: .configurable, scope: .syncedAcrossDevices,
            defaultSummary: "Max 100 words",
            keywords: ["hotword", "vocabulary", "asr", "mining", "context", "热词", "词表"]
        ),
        SettingsMechanism(
            number: 41, id: "voice-audio-attachment", title: "Send Raw Recording as Attachment",
            summary: "Uploads recorded WAV audio in the background and attaches its path so agents can re-listen.",
            domain: .voiceInput, pane: .voice, kind: .configurable, scope: .syncedAcrossDevices,
            defaultSummary: "Off",
            keywords: ["audio", "wav", "attachment", "recording", "录音", "附件"]
        ),
        SettingsMechanism(
            number: 42, id: "hold-space-dictate", title: "Hold Spacebar to Dictate (Mac)",
            summary: "Hold Spacebar on passive surfaces or empty fields to dictate; release to stop, with Cmd+D support.",
            domain: .voiceInput, pane: .voice, kind: .configurable, scope: .thisDevice,
            defaultSummary: "On / 280ms",
            keywords: ["space", "spacebar", "hold", "dictate", "shortcut", "空格", "按住空格", "听写"]
        ),
        SettingsMechanism(
            number: 43, id: "unfocused-enter-send", title: "Unfocused Return to Send (Mac)",
            summary: "Press Return outside text inputs when the composer has a draft to send immediately.",
            domain: .voiceInput, pane: .voice, kind: .configurable, scope: .thisDevice,
            defaultSummary: "On",
            keywords: ["return", "enter", "unfocused", "send", "回车", "未聚焦"]
        ),
        SettingsMechanism(
            number: 44, id: "inline-reply-annotations", title: "Selection Reply & Region Spotlight Capture",
            summary: "Floating Reply on text selection, direct drag on images, and Option-drag region capture on PDF and web.",
            domain: .voiceInput, pane: .voice, kind: .builtInGuard, scope: .thisDevice,
            defaultSummary: "Option-drag",
            keywords: ["reply", "selection", "spotlight", "annotation", "pdf", "划词", "批注", "框选"]
        ),
        SettingsMechanism(
            number: 45, id: "haptics-shortcuts", title: "Restrained Haptics & Voice Speech Conditioning",
            summary: "Soft Taptic feedback on iOS, voice text fade-in, Mac automatic speech gain, and 40+ shortcuts.",
            domain: .voiceInput, pane: .voice, kind: .configurable, scope: .thisDevice,
            defaultSummary: "On",
            keywords: ["haptics", "vibration", "gain", "fade", "shortcuts", "触觉", "震动", "增益", "淡入"]
        ),

        // 7. Notifications & Diagnostics (7)
        SettingsMechanism(
            number: 46, id: "smart-push-gating", title: "Smart Push Gating & Presence Suppression",
            summary: "Notifies only visible pinned threads, suppresses active chats (60s TTL), and delays active-app alerts 90s.",
            domain: .notificationsDiagnostics, pane: .notifications, kind: .configurable, scope: .boardWide,
            defaultSummary: "90s delay / 60s",
            keywords: ["push", "notification", "presence", "delay", "time-sensitive", "推送", "通知", "延迟"]
        ),
        SettingsMechanism(
            number: 47, id: "agent-communication-notifications", title: "Agent Avatar Push & Color Collision Avoidance",
            summary: "Sends communication notifications with each agent's glyph and avoids duplicate sibling colors.",
            domain: .notificationsDiagnostics, pane: .notifications, kind: .builtInGuard, scope: .boardWide,
            defaultSummary: "93 glyphs",
            keywords: ["avatar", "badge", "communication", "glyph", "color", "图标", "避撞"]
        ),
        SettingsMechanism(
            number: 48, id: "chat-sanitization-folding", title: "Transcript Cleanup & Error Collapsing",
            summary: "Collapses consecutive errors as xN, softens connection outages, and folds long messages and quotes.",
            domain: .notificationsDiagnostics, pane: .display, kind: .configurable, scope: .syncedAcrossDevices,
            defaultSummary: "4 display toggles",
            keywords: ["display", "thinking", "events", "error", "collapse", "fold", "显示", "折叠", "报错"]
        ),
        SettingsMechanism(
            number: 49, id: "overview-signal-expiry", title: "Overview Sections & 24h Signal Expiry",
            summary: "Partitions tracks into Needs Attention, Working, Done, and Earlier with configurable expiry on attention signals.",
            domain: .notificationsDiagnostics, pane: .display, kind: .configurable, scope: .boardWide,
            defaultSummary: "24h / 60 tracks",
            keywords: ["overview", "needs attention", "expiry", "24h", "总览", "过期"]
        ),
        SettingsMechanism(
            number: 50, id: "cross-device-prefs-sync", title: "Cross-Device Preference Sync & Local Isolation",
            summary: "Syncs text size, display switches, and audio attachment via Hub while keeping appearance and mic local.",
            domain: .notificationsDiagnostics, pane: .display, kind: .builtInGuard, scope: .syncedAcrossDevices,
            defaultSummary: "Hub /v1/prefs",
            keywords: ["sync", "prefs", "device", "local", "同步", "偏好"]
        ),
        SettingsMechanism(
            number: 51, id: "blackbox-bug-report", title: "15s Black-Box Bug Report & Shake Trigger",
            summary: "Captures a 4000-entry trace ring plus screenshot via iOS shake or Mac Shift+Cmd+B.",
            domain: .notificationsDiagnostics, pane: .notifications, kind: .configurable, scope: .thisDevice,
            defaultSummary: "Shake / Shift+Cmd+B",
            keywords: ["bug", "report", "shake", "trace", "diagnostic", "报bug", "摇一摇", "抓包"]
        ),
        SettingsMechanism(
            number: 52, id: "sse-resume-rest-health", title: "Background Warmup, SSE Resume & REST Rotation",
            summary: "Warms top pinned chats, resumes SSE by (boot, seq), and rotates wedged HTTP/2 pools automatically.",
            domain: .notificationsDiagnostics, pane: .network, kind: .builtInGuard, scope: .thisDevice,
            defaultSummary: "45s / 70s",
            keywords: ["sse", "reconnect", "http", "rest", "warmup", "connection", "重连", "预热"]
        ),
    ]

    public static func mechanisms(in pane: SettingsPane) -> [SettingsMechanism] {
        mechanisms.filter { $0.pane == pane }
    }

    public static func guards(in pane: SettingsPane) -> [SettingsMechanism] {
        mechanisms.filter { $0.pane == pane && $0.kind == .builtInGuard }
    }

    public static func mechanisms(in domain: MechanismDomain) -> [SettingsMechanism] {
        mechanisms.filter { $0.domain == domain }
    }

    /// Searches across all 12 panes and all 52 mechanisms (case-insensitive, supporting English and Chinese keywords).
    public static func search(_ rawQuery: String) -> [SettingsSearchHit] {
        let q = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return [] }
        let tokens = q.split(whereSeparator: \.isWhitespace).map(String.init)
        guard !tokens.isEmpty else { return [] }

        var results: [SettingsSearchHit] = []
        var seenPanes = Set<SettingsPane>()

        for pane in SettingsPane.allCases {
            let aliases: String = switch pane {
            case .display: "font zoom theme appearance dark light text size"
            case .voice: "microphone dictation hotkeys keyboard haptics"
            case .notifications: "dnd do not disturb alerts badge"
            case .network: "offline endpoint connection alternate primary hub token"
            case .mechanismsMap: "version build about"
            default: ""
            }
            let haystack = "\(pane.title) \(pane.group.title) \(pane.scopeBadge) \(pane.rawValue) \(aliases)".lowercased()
            if tokens.allSatisfy({ haystack.contains($0) }) {
                seenPanes.insert(pane)
                results.append(SettingsSearchHit(
                    id: "pane:\(pane.rawValue)",
                    title: pane.title,
                    subtitle: pane.group.title,
                    pane: pane,
                    valueBadge: nil,
                    kind: .pane(pane)
                ))
            }
        }

        for item in mechanisms {
            let kw = item.keywords.joined(separator: " ")
            let haystack = "\(item.title) \(item.summary) \(item.domain.title) \(item.pane.title) \(item.defaultSummary) \(kw)".lowercased()
            if tokens.allSatisfy({ haystack.contains($0) }) {
                results.append(SettingsSearchHit(
                    id: "mech:\(item.id)",
                    title: item.title,
                    subtitle: item.pane.title,
                    pane: item.pane,
                    valueBadge: item.defaultSummary,
                    kind: .mechanism(item),
                    opensAdvanced: item.opensAdvanced(for: q)
                ))
            }
        }

        return results
    }

    /// Returns panes matching a query (either directly by pane name or via any mechanism living in that pane).
    public static func matchingPanes(for rawQuery: String) -> Set<SettingsPane> {
        let q = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return Set(SettingsPane.allCases) }
        return Set(search(q).map(\.pane))
    }
}
