import AgentixCore
import Foundation
import Observation
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import UserNotifications

enum NotificationConstants {
    static let replyCategory = "SWARM_REPLY"
    static let questionCategory = "SWARM_QUESTION"
    static let replyAction = "SWARM_REPLY_ACTION"
    static let markReadAction = "SWARM_MARK_READ"

    static let deviceIDKey = "swarm.deviceID"
    static let pushTokenKey = "swarm.pushTokenHex"
    @MainActor static var pendingDraftsKey: String { API.localKey("swarm.pendingNotificationDrafts") }

    static let presenceHeartbeatSeconds: TimeInterval = 45
    static let idleTimeoutSeconds: TimeInterval = 180
}

/// Deep-link target produced when the user taps a notification or when a background question reply expires.
struct NotificationRoute: Equatable, Sendable {
    let id: UUID
    let sessionID: String
    let requestID: String?

    init(id: UUID = UUID(), sessionID: String, requestID: String? = nil) {
        self.id = id
        self.sessionID = sessionID
        self.requestID = requestID
    }
}

/// Sendable snapshot of notification `userInfo` extracted before crossing actor boundaries.
private struct NotificationPayload: Sendable {
    var kind: String?
    var sessionID: String?
    var requestID: String?
    var stepID: String?
    var answerKey: String?
    var title: String?
    var clearSessionIDs: [String]
    var badge: Int?

    static func parse(_ userInfo: [AnyHashable: Any], fallbackTitle: String? = nil) -> NotificationPayload {
        func str(_ key: String) -> String? {
            guard let v = userInfo[key] as? String else { return nil }
            let trimmed = v.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        var clears: [String] = []
        if let one = str("swarm_clear") {
            clears.append(one)
        } else if let many = userInfo["swarm_clear"] as? [String] {
            clears.append(contentsOf: many.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        }
        var badge: Int?
        if let n = userInfo["swarm_badge"] as? Int {
            badge = n
        } else if let n = userInfo["swarm_badge"] as? NSNumber {
            badge = n.intValue
        } else if let aps = userInfo["aps"] as? [AnyHashable: Any] {
            if let n = aps["badge"] as? Int {
                badge = n
            } else if let n = aps["badge"] as? NSNumber {
                badge = n.intValue
            }
        }
        let answerKey = str("question_other") ?? str("question_key")
        return NotificationPayload(
            kind: str("kind"),
            sessionID: str("session_id"),
            requestID: str("request_id"),
            stepID: str("step_id"),
            answerKey: answerKey,
            title: fallbackTitle,
            clearSessionIDs: clears,
            badge: badge
        )
    }
}

#if os(macOS)
/// Bridges NSApplicationDelegate lifecycle callbacks (APNs token, remote notifications, window setup).
final class SwarmAppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        MacWindows.configureApp()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NotificationManager.shared.configureAtLaunch()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !MacWindows.hasVisibleChatWindow() {
            MacWindows.bringChatWindowToFront()
            return false
        }
        return true
    }

    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        NotificationManager.shared.didRegisterDeviceToken(hex)
    }

    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NSLog("SWARM push registration failed: %@", "\(error)")
        Telemetry.log("push_register_error", ["error": error.localizedDescription])
    }

    func application(_ application: NSApplication, didReceiveRemoteNotification userInfo: [String: Any]) {
        let payload = NotificationPayload.parse(userInfo)
        Task { _ = await NotificationManager.shared.handleSilentRemoteNotification(payload) }
    }
}
#else
/// Bridges UIApplicationDelegate lifecycle callbacks (APNs token, silent background push, synchronous delegate setup).
final class SwarmAppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        NotificationManager.shared.configureAtLaunch()
        // Set again here: UIKit reads the default back in during launch, after `SwarmApp.init` ran.
        application.applicationSupportsShakeToEdit = false
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        NotificationManager.shared.didRegisterDeviceToken(hex)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NSLog("SWARM push registration failed: %@", "\(error)")
        Telemetry.log("push_register_error", ["error": error.localizedDescription])
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        let payload = NotificationPayload.parse(userInfo)
        Task {
            let handled = await NotificationManager.shared.handleSilentRemoteNotification(payload)
            completionHandler(handled ? .newData : .noData)
        }
    }
}
#endif

/// Coordinates push registration, interactive Reply / Mark as Read actions, deep links,
/// cross-device delivered notification cleanup, and server-side presence leases.
@MainActor
@Observable
final class NotificationManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationManager()

    private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    var pendingRoute: NotificationRoute?

    /// True while this device is actively looking at Swarm (used for foreground suppression & read tracking).
    private(set) var isAppActive = true

    @ObservationIgnored private weak var model: AppModel?
    @ObservationIgnored private var configured = false
    @ObservationIgnored private var observersInstalled = false
    @ObservationIgnored private(set) var lastBadgeCount: Int?
    @ObservationIgnored private var didRequestAuth = false

    // Presence state
#if os(macOS)
    @ObservationIgnored private var activity = AppActivityState(isMac: true)
#else
    @ObservationIgnored private var activity = AppActivityState(isMac: false)
    @ObservationIgnored private var scenes = SceneSessions()
#endif
    @ObservationIgnored private var lastInteractionAt = Date()
    @ObservationIgnored private var activeSessionID: String?
    @ObservationIgnored private var lastReportedActive: Bool?
    @ObservationIgnored private var lastReportedSession: String?
    @ObservationIgnored private var lastPresenceSentAt: Date = .distantPast
    @ObservationIgnored private var presenceTask: Task<Void, Never>?
    @ObservationIgnored private var presenceQueue = PresenceDeliveryQueue()
    @ObservationIgnored private var presenceBackgroundTaskID: BackgroundTaskID = .invalid
#if os(macOS)
    @ObservationIgnored private var lastVisibleMacWindowIDs: Set<String> = []
#endif
    @ObservationIgnored private nonisolated(unsafe) var appObservers: [NSObjectProtocol] = []
    @ObservationIgnored private nonisolated(unsafe) var distributedObservers: [NSObjectProtocol] = []

    /// Stable per-install UUID persisted in UserDefaults.
    nonisolated static var deviceID: String {
        let d = UserDefaults.standard
        if let existing = d.string(forKey: NotificationConstants.deviceIDKey), !existing.isEmpty {
            return existing
        }
        let created = UUID().uuidString.lowercased()
        d.set(created, forKey: NotificationConstants.deviceIDKey)
        return created
    }

    static var platformName: String {
#if os(macOS)
        "macos"
#else
        (Idiom.current == .pad) ? "ipados" : "ios"
#endif
    }

    nonisolated static var apnsEnvironment: String {
#if DEBUG
        "sandbox"
#else
        "production"
#endif
    }

    private override init() {
        super.init()
    }

    deinit {
        for obs in appObservers {
            NotificationCenter.default.removeObserver(obs)
        }
#if os(macOS)
        for obs in distributedObservers {
            DistributedNotificationCenter.default().removeObserver(obs)
        }
#endif
    }

    /// Must be called synchronously from `didFinishLaunchingWithOptions` before returning.
    func configureAtLaunch() {
        guard !configured else { return }
        configured = true

        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let replyAction = UNTextInputNotificationAction(
            identifier: NotificationConstants.replyAction,
            title: "Reply",
            options: [],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Reply"
        )
        let answerAction = UNTextInputNotificationAction(
            identifier: NotificationConstants.replyAction,
            title: "Reply",
            options: [],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Answer".localized
        )
        let markReadAction = UNNotificationAction(
            identifier: NotificationConstants.markReadAction,
            title: "Mark as Read",
            options: []
        )

        let replyCategory = UNNotificationCategory(
            identifier: NotificationConstants.replyCategory,
            actions: [replyAction, markReadAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        let questionCategory = UNNotificationCategory(
            identifier: NotificationConstants.questionCategory,
            actions: [answerAction, markReadAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        center.setNotificationCategories([replyCategory, questionCategory])

        installActivityObservers()
        refreshAuthorizationStatus()
    }

    func attach(model: AppModel) {
        self.model = model
        configureAtLaunch()
        syncPushRegistrationIfNeeded()
    }

    // MARK: Authorization & APNs token

    private var remoteGeneration: Int?
    private var localGeneration: Int?
#if os(macOS)
    @ObservationIgnored private var localAlerts = LocalAlertLedger()
    @ObservationIgnored private var localDelivery: Task<Void, Never>?
#endif
    private var remoteEnabled: Bool {
        guard let model else { return false }
        return remoteGeneration == model.serverGeneration && !Telemetry.isBeta
    }
    var deliveryAvailable: Bool {
        guard let model else { return false }
        return remoteEnabled || localGeneration == model.serverGeneration
    }

    /// Each authenticated stream advertises its APNs topic. Unknown hubs never trigger a prompt.
    func consumeFeedEvent(_ event: ServerEvent, model: AppModel) {
        switch event.type {
        case "notification_mode":
            self.model = model
#if os(macOS)
            if localGeneration != model.serverGeneration || event.id != "off" {
                localAlerts = LocalAlertLedger()
            }
#endif
            remoteGeneration = nil
            localGeneration = nil
            guard !Telemetry.isBeta, let topic = event.id else { return }
            if topic == Bundle.main.bundleIdentifier {
                remoteGeneration = model.serverGeneration
                syncPushRegistrationIfNeeded()
                Task { await authorize() }
            }
#if os(macOS)
            if topic == "off" { localGeneration = model.serverGeneration }
#endif
            return
        case "local_notification":
#if os(macOS)
            if let json = event.notification, localGeneration == model.serverGeneration {
                enqueueLocal(json, generation: model.serverGeneration)
            }
#endif
            return
        default: return
        }
    }

    private var authorizationTask: Task<UNAuthorizationStatus, Never>?

    private func authorize() async {
        guard deliveryAvailable else { return }
        configureAtLaunch()
        let center = UNUserNotificationCenter.current()
        var status = await center.notificationSettings().authorizationStatus
        if status == .notDetermined, deliveryAvailable,
           ["cycle", "open", "palette", "bugReport"].allSatisfy({ UserDefaults.standard.string(forKey: $0) == nil }) {
#if DEBUG
            if UserDefaults.standard.bool(forKey: "noNotifyPrompt") { return }
#endif
            if !didRequestAuth {
                didRequestAuth = true
                authorizationTask = Task {
                    _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
                    return await center.notificationSettings().authorizationStatus
                }
            }
            if let authorizationTask { status = await authorizationTask.value }
        }
        authorizationStatus = status
        if isAuthorized(status), remoteEnabled { PlatformApp.registerForRemoteNotifications() }
    }

#if os(macOS)
    private func enqueueLocal(_ json: String, generation: Int) {
        guard let info = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
              let aps = info["aps"] as? [String: Any] else { return }
        let payload = NotificationPayload.parse(info)
        // Invalidate synchronously, then serialize OS operations so a slow clear cannot remove a newer alert.
        localAlerts.clear(expandedClearTargets(for: Set(payload.clearSessionIDs)))
        let previous = localDelivery
        guard let alert = aps["alert"] as? [String: String] else {
            localDelivery = Task {
                await previous?.value
                guard localGeneration == generation, model?.serverGeneration == generation else { return }
                _ = await handleSilentRemoteNotification(payload)
            }
            return
        }
        guard let id = localAlerts.reserve(session: payload.sessionID ?? "", step: payload.stepID,
                                           request: payload.requestID) else { return }
        let content = UNMutableNotificationContent()
        content.title = alert["title"] ?? ""
        content.subtitle = alert["subtitle"] ?? ""
        content.body = alert["body"] ?? ""
        content.threadIdentifier = aps["thread-id"] as? String ?? ""
        content.categoryIdentifier = aps["category"] as? String ?? ""
        if aps["sound"] != nil { content.sound = .default }
        content.userInfo = info
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        localDelivery = Task {
            await previous?.value
            guard localGeneration == generation, model?.serverGeneration == generation else { return }
            defer { if localGeneration == generation { localAlerts.finish(id) } }
            guard localAlerts.isPending(id), !presentationOptions(for: payload).isEmpty else { return }
            await authorize()
            guard localGeneration == generation, model?.serverGeneration == generation,
                  localAlerts.isPending(id), isAuthorizedForDisplay,
                  !presentationOptions(for: payload).isEmpty else { return }
            let center = UNUserNotificationCenter.current()
            do {
                try await center.add(request)
                if !localAlerts.isPending(id) {
                    center.removePendingNotificationRequests(withIdentifiers: [id])
                    center.removeDeliveredNotifications(withIdentifiers: [id])
                }
            } catch { Telemetry.log("local_notification_failed", ["error": error.localizedDescription]) }
        }
    }
#endif

    func refreshAuthorizationStatus() {
        Task {
            let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            authorizationStatus = status
            // Beta gets no pushes: the runner sends with the main app's topic, and one
            // notification per message on each device is enough.
            if isAuthorized(status), remoteEnabled {
                PlatformApp.registerForRemoteNotifications()
            }
        }
    }

    func handleSettingsAction() {
        if authorizationStatus == .notDetermined {
            didRequestAuth = false
            Task { await authorize() }
            return
        }
#if os(macOS)
        let target = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")
#else
        let target = URL(string: UIApplication.openNotificationSettingsURLString)
            ?? URL(string: UIApplication.openSettingsURLString)
#endif
        if let target {
            PlatformApp.open(target)
        }
    }

    var isAuthorizedForDisplay: Bool {
        isAuthorized(authorizationStatus)
    }

    private func isAuthorized(_ status: UNAuthorizationStatus) -> Bool {
        switch status {
        case .authorized, .provisional, .ephemeral: true
        default: false
        }
    }

    func didRegisterDeviceToken(_ tokenHex: String) {
        guard remoteEnabled, !tokenHex.isEmpty else { return }
        UserDefaults.standard.set(tokenHex, forKey: NotificationConstants.pushTokenKey)
        registerStoredTokenWithServer(tokenHex)
    }

    func syncPushRegistrationIfNeeded() {
        guard remoteEnabled, let tokenHex = UserDefaults.standard.string(forKey: NotificationConstants.pushTokenKey),
              !tokenHex.isEmpty else { return }
        registerStoredTokenWithServer(tokenHex)
    }

    private func registerStoredTokenWithServer(_ tokenHex: String) {
        let deviceID = Self.deviceID
        let platform = Self.platformName
        let env = Self.apnsEnvironment
        Task {
            do {
                if let model {
                    try await model.api.registerPushDevice(deviceID: deviceID, token: tokenHex, platform: platform, env: env)
                } else {
                    try await API.registerBackgroundPushDevice(deviceID: deviceID, token: tokenHex, platform: platform, env: env)
                }
            } catch {
                NSLog("SWARM push device register failed: %@", "\(error)")
            }
        }
    }

    func unregisterPushDevice() async {
        let deviceID = Self.deviceID
        if let model {
            try? await model.api.unregisterPushDevice(deviceID: deviceID)
        }
    }

    // MARK: Deep-link routing

    func consumePendingRoute(_ id: UUID) {
        if pendingRoute?.id == id {
            pendingRoute = nil
        }
    }

    // MARK: Badge & delivered notification cleanup

    func updateBadge(_ count: Int, force: Bool = false) {
        let clamped = max(0, count)
        if !force, lastBadgeCount == clamped { return }
        lastBadgeCount = clamped
        Task {
            try? await UNUserNotificationCenter.current().setBadgeCount(clamped)
        }
    }

    /// Drops the cached badge value when an external APNs alert or notification action may have changed
    /// the OS icon badge outside `updateBadge`, ensuring the next sync writes through to `UNUserNotificationCenter`.
    func invalidateBadgeCache() {
        lastBadgeCount = nil
    }

    private nonisolated static let notificationSyncSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 20
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    private struct NotificationSyncState: Decodable, Sendable {
        var activeAlerts: [String]
        var cleared: [String]
        var unreadCount: Int?
    }

    private func expandedClearTargets(for sessionIDs: Set<String>) -> Set<String> {
        sessionIDs
    }

    private func matchingDeliveredIdentifiers(
        in delivered: [UNNotification],
        targets: Set<String>
    ) -> [String] {
        guard !targets.isEmpty else { return [] }
        return delivered.compactMap { note -> String? in
            let content = note.request.content
            let info = NotificationPayload.parse(content.userInfo)
            if info.kind == "local_error" { return nil }
            if !content.threadIdentifier.isEmpty, targets.contains(content.threadIdentifier) {
                return note.request.identifier
            }
            if let sid = info.sessionID, targets.contains(sid) {
                return note.request.identifier
            }
            return nil
        }
    }

    func clearDelivered(sessionID: String) {
        guard !sessionID.isEmpty else { return }
        clearDelivered(sessionIDs: [sessionID])
    }

    func clearDelivered(sessionIDs: Set<String>) {
        guard !sessionIDs.isEmpty else { return }
        let targets = expandedClearTargets(for: sessionIDs)
#if os(macOS)
        localAlerts.clear(targets)
        let previous = localDelivery
        let scope = API.serverScope
        localDelivery = Task {
            await previous?.value
            guard scope == API.serverScope else { return }
            await removeDelivered(targets)
        }
#else
        Task { await removeDelivered(targets) }
#endif
    }

    private func removeDelivered(_ targets: Set<String>) async {
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications()
        let matching = matchingDeliveredIdentifiers(in: delivered, targets: targets)
        if !matching.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: matching)
        }
    }

    /// Reconciles delivered notifications and the app icon badge when returning to foreground.
    func reconcileDelivered(sessions: [SessionSummary]) {
        if let model, model.loadedOnce {
            updateBadge(model.notifiableUnreadCount, force: true)
        }
        let readIDs = Set(sessions.compactMap { s -> String? in
            if let model {
                return model.isUnread(s) ? nil : s.id
            }
            return s.serverUnread ? nil : s.id
        })
        let scope = API.serverScope
        let localTargets = expandedClearTargets(for: readIDs)
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            guard scope == API.serverScope, !delivered.isEmpty else { return }

            var toRemove = Set(matchingDeliveredIdentifiers(in: delivered, targets: localTargets))
            let remaining = delivered.filter { note in
                guard !toRemove.contains(note.request.identifier) else { return false }
                let info = NotificationPayload.parse(note.request.content.userInfo)
                return info.kind != "local_error"
            }

            if !remaining.isEmpty, let syncState = await Self.fetchNotificationSyncState() {
                guard scope == API.serverScope else { return }
                let activeSet = Set(syncState.activeAlerts)
                let clearedSet = Set(syncState.cleared).subtracting(activeSet)
                let extraMatching = matchingDeliveredIdentifiers(in: remaining, targets: clearedSet)
                toRemove.formUnion(extraMatching)
                if let model, model.loadedOnce {
                    updateBadge(model.notifiableUnreadCount, force: true)
                } else if let unread = syncState.unreadCount {
                    updateBadge(unread, force: true)
                }
            }

            if !toRemove.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: Array(toRemove))
            }
        }
    }

    // MARK: Silent remote push (swarm_clear + swarm_badge)

    /// True when the push changed something (iOS reports it as new data).
    fileprivate func handleSilentRemoteNotification(_ payload: NotificationPayload) async -> Bool {
        var handled = false
        var removedCount = 0
        if !payload.clearSessionIDs.isEmpty {
            let targets = expandedClearTargets(for: Set(payload.clearSessionIDs))
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let matching = matchingDeliveredIdentifiers(in: delivered, targets: targets)
            removedCount = matching.count
            if !matching.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: matching)
            }
            handled = true
        }
        if let badge = payload.badge {
            lastBadgeCount = max(0, badge)
            try? await UNUserNotificationCenter.current().setBadgeCount(max(0, badge))
            handled = true
        }
        if handled {
            Telemetry.log(
                "push_silent_clear",
                session: payload.clearSessionIDs.first,
                [
                    "targets": payload.clearSessionIDs.count,
                    "removed": removedCount,
                    "badge": payload.badge ?? -1,
                ]
            )
        }
        return handled
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let payload = NotificationPayload.parse(
            notification.request.content.userInfo,
            fallbackTitle: notification.request.content.title
        )
        return await MainActor.run {
            self.presentationOptions(for: payload)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let actionID = response.actionIdentifier
        let userText = (response as? UNTextInputNotificationResponse)?.userText
        let payload = NotificationPayload.parse(
            response.notification.request.content.userInfo,
            fallbackTitle: response.notification.request.content.title
        )
        let requestIdentifier = response.notification.request.identifier
        await MainActor.run {
            self.dispatchNotificationResponse(
                actionID: actionID,
                userText: userText,
                payload: payload,
                notificationIdentifier: requestIdentifier
            )
        }
    }

    private func presentationOptions(for payload: NotificationPayload) -> UNNotificationPresentationOptions {
        if payload.kind == "local_error" {
            return [.banner, .list, .sound]
        }
        invalidateBadgeCache()
        guard let sid = payload.sessionID, !sid.isEmpty else {
            return [.banner, .list, .sound]
        }
        // Delivery can lag behind a manual mark or an unread reply above the
        // viewport. Suppressing this banner says nothing about what was read.
        if isFrontmostForSuppression, isCurrentlyViewing(sessionID: sid) { return [] }
        return [.banner, .list, .sound]
    }

    private var isFrontmostForSuppression: Bool {
#if os(macOS)
        activity.shouldSuppressBanner(platformActive: PlatformApp.isActive, hasActiveMacWindow: Self.hasActiveMacWindow())
#else
        activity.shouldSuppressBanner(platformActive: PlatformApp.isActive, hasActiveMacWindow: false)
#endif
    }

    private func isCurrentlyViewing(sessionID: String) -> Bool {
#if os(macOS)
        return activity.isViewing(sessionID, visibleWindowOrder: Self.queryVisibleWindowOrder())
#else
        return activity.isViewing(sessionID, visibleWindowOrder: [])
#endif
    }

    /// Sessions currently displayed in a visible, non-miniaturized window while the app is active.
    var activelyVisibleSessionIDs: Set<String> {
        guard isAppActive else { return [] }
#if os(macOS)
        return activity.effectiveVisibleSessions(visibleWindowOrder: Self.queryVisibleWindowOrder())
#else
        return activity.effectiveVisibleSessions(visibleWindowOrder: [])
#endif
    }

    /// True while the app is active and `sessionID` is visible in an on-screen, non-miniaturized window.
    func isSessionActivelyVisible(_ sessionID: String) -> Bool {
        guard isAppActive, !sessionID.isEmpty else { return false }
#if os(macOS)
        return activity.isViewing(sessionID, visibleWindowOrder: Self.queryVisibleWindowOrder())
#else
        return activity.isViewing(sessionID, visibleWindowOrder: [])
#endif
    }

    /// True while the app is active and the given window (when provided on macOS) is visible and not miniaturized.
    func isWindowActive(_ windowID: String?) -> Bool {
        guard isAppActive else { return false }
#if os(macOS)
        // A second window can mount a chat before AppKit binds its identity.
        // The binding callback checks again once the window is on screen.
        guard let windowID, !windowID.isEmpty else { return false }
        return Self.queryVisibleWindowOrder().contains(windowID)
#else
        guard let windowID, windowID != AppActivityState.primaryWindowID else { return true }
        return scenes.isActive(windowID)
#endif
    }

#if os(iOS)
    var activeSceneID: String? { scenes.front }

    func setSceneActive(_ id: String, active: Bool) {
        scenes.activate(id, active)
        projectScenes()
        activeSessionID = activity.effectiveSession(visibleWindowOrder: [])
        recomputePresence(immediate: true)
    }

    private func projectScenes() {
        activity.setFocusedSession(scenes.focused)
        activity.setVisibleSessions(scenes.visible)
    }
#endif

    private func dispatchNotificationResponse(
        actionID: String,
        userText: String?,
        payload: NotificationPayload,
        notificationIdentifier: String
    ) {
        guard let sessionID = payload.sessionID, !sessionID.isEmpty else { return }
        invalidateBadgeCache()
        let scope = API.serverScope
        let clearIDs: Set<String> = [sessionID]

        switch actionID {
        case NotificationConstants.replyAction:
            let trimmed = (userText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            Task {
                guard API.serverScope == scope else { return }
                await handleBackgroundReply(text: trimmed, payload: payload, notificationIdentifier: notificationIdentifier)
            }

        case NotificationConstants.markReadAction:
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [notificationIdentifier])
            clearDelivered(sessionIDs: clearIDs)
            Task {
                guard API.serverScope == scope else { return }
                await handleBackgroundMarkRead(sessionID: sessionID)
            }

        case UNNotificationDismissActionIdentifier:
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [notificationIdentifier])
            clearDelivered(sessionIDs: clearIDs)
            Task {
                guard API.serverScope == scope else { return }
                await handleBackgroundDismiss(sessionID: sessionID)
            }

        case UNNotificationDefaultActionIdentifier:
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [notificationIdentifier])
            clearDelivered(sessionIDs: clearIDs)
            pendingRoute = NotificationRoute(
                sessionID: sessionID,
                requestID: payload.requestID
            )
            recordInteraction()
            activateAppWindowIfNeeded()
            if model == nil || !PlatformApp.isActive {
                Task {
                    guard API.serverScope == scope else { return }
                    await handleBackgroundMarkRead(sessionID: sessionID)
                }
            }

        default:
            break
        }
    }

    private func handleBackgroundReply(
        text: String,
        payload: NotificationPayload,
        notificationIdentifier: String
    ) async {
        guard let sessionID = payload.sessionID, !sessionID.isEmpty else { return }
        let scope = API.serverScope
        let bgID = beginBackgroundTask(name: "swarm-notification-reply")
        defer { endBackgroundTask(bgID) }

        do {
            if let requestID = payload.requestID, !requestID.isEmpty {
                try await API.answerBackgroundQuestion(
                    requestID,
                    sessionID: sessionID,
                    text: text,
                    answerKey: payload.answerKey
                )
            } else {
                try await API.sendBackgroundMessage(sessionID, text: text)
            }
            guard API.serverScope == scope else { return }
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [notificationIdentifier])
            clearDelivered(sessionID: sessionID)
            await markReadAfterBackgroundAction(sessionID: sessionID)
        } catch APIError.status(404, _) where payload.requestID != nil {
            guard API.serverScope == scope else { return }
            // Question expired: preserve typed answer as draft and open the conversation.
            saveFailedReplyDraft(sessionID: sessionID, text: text)
            pendingRoute = NotificationRoute(sessionID: sessionID, requestID: nil)
            if PlatformApp.isActive {
                activateAppWindowIfNeeded()
            } else {
                await postLocalReplyFailure(
                    title: payload.title ?? "Agentix",
                    subtitle: "Question expired".localized,
                    body: "Your answer was saved as a draft.".localized,
                    sessionID: sessionID
                )
            }
        } catch {
            guard API.serverScope == scope else { return }
            NSLog("SWARM background reply failed: %@", "\(error)")
            saveFailedReplyDraft(sessionID: sessionID, text: text)
            await postLocalReplyFailure(
                title: payload.title ?? "Agentix",
                subtitle: "Delivery unconfirmed",
                body: "Your reply was saved as a draft. Check the chat before resending.".localized,
                sessionID: sessionID
            )
        }
    }

    private func handleBackgroundMarkRead(sessionID: String) async {
        let bgID = beginBackgroundTask(name: "swarm-notification-read")
        defer { endBackgroundTask(bgID) }
        await markReadAfterBackgroundAction(sessionID: sessionID)
    }

    private func handleBackgroundDismiss(sessionID: String) async {
        let bgID = beginBackgroundTask(name: "swarm-notification-dismiss")
        defer { endBackgroundTask(bgID) }
        try? await Self.postBackgroundDismiss(sessionID: sessionID, deviceID: Self.deviceID)
    }

    private func markReadAfterBackgroundAction(sessionID: String) async {
        if let model {
            model.markRead(sessionID, force: true)
            if PlatformApp.isActive {
                return
            }
        }
        try? await API.markBackgroundRead(sessionID, deviceID: Self.deviceID)
    }

    private static func buildNotificationRequest(
        path: String,
        method: String = "GET",
        body: [String: Any]? = nil,
        timeout: TimeInterval = 15
    ) throws -> URLRequest {
        let api = API.configured
        return try API.makeRequest(base: api.base, token: api.token, path, method: method,
                                   body: try body.map { try JSONSerialization.data(withJSONObject: $0) }, timeout: timeout)
    }

    private static func postBackgroundDismiss(sessionID: String, deviceID: String) async throws {
        let encoded = sessionID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionID
        var body: [String: Any] = [:]
        if !deviceID.isEmpty {
            body["device_id"] = deviceID
        }
        let req = try buildNotificationRequest(
            path: "/v1/sessions/\(encoded)/notifications/dismiss",
            method: "POST",
            body: body,
            timeout: 15
        )
        let (_, response) = try await notificationSyncSession.data(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw APIError.status(http.statusCode, "")
        }
    }

    private static func fetchNotificationSyncState() async -> NotificationSyncState? {
        guard let req = try? buildNotificationRequest(path: "/v1/notifications/state", method: "GET", timeout: 10) else {
            return nil
        }
        guard let (data, response) = try? await notificationSyncSession.data(for: req),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            return nil
        }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try? decoder.decode(NotificationSyncState.self, from: data)
    }

    private func saveFailedReplyDraft(sessionID: String, text: String) {
        var stored = UserDefaults.standard.dictionary(forKey: NotificationConstants.pendingDraftsKey) as? [String: String] ?? [:]
        let previous = stored[sessionID] ?? ""
        stored[sessionID] = previous.isEmpty || previous == text ? text : previous + "\n" + text
        UserDefaults.standard.set(stored, forKey: NotificationConstants.pendingDraftsKey)
        model?.consumePendingNotificationDrafts()
    }

    private func postLocalReplyFailure(
        title: String,
        subtitle: String,
        body: String,
        sessionID: String
    ) async {
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "Agentix" : title
        content.subtitle = subtitle
        content.body = body
        content.sound = .default
        content.threadIdentifier = sessionID
        content.userInfo = [
            "kind": "local_error",
            "session_id": sessionID,
        ]
        let req = UNNotificationRequest(
            identifier: "reply-failed-\(sessionID)-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        try? await UNUserNotificationCenter.current().add(req)
    }

    // MARK: Presence manager (anti-disturbance lease)

    func updateScenePhase(_ phase: ScenePhase) {
        let active = (phase == .active)
        if active {
            lastInteractionAt = Date()
            activity.isIdle = false
        }
        activity.sceneActive = active
#if os(macOS)
        let visibleIDs = Self.queryVisibleWindowOrder()
        activity.macAppActive = Self.queryMacAppIsActive()
        activity.macHasVisibleWindow = !visibleIDs.isEmpty
        activeSessionID = activity.effectiveSession(visibleWindowOrder: visibleIDs)
#endif
        recomputePresence(immediate: true)
    }

    func updateActiveSession(_ sessionID: String?, windowID: String = AppActivityState.primaryWindowID) {
        let previousEffective = activeSessionID
        activity.setFocusedSession(sessionID, forWindow: windowID)
#if os(macOS)
        let visibleIDs = Self.queryVisibleWindowOrder()
        let nextEffective = activity.effectiveSession(visibleWindowOrder: visibleIDs)
        guard previousEffective != nextEffective else { return }
        activeSessionID = nextEffective
        activity.macAppActive = Self.queryMacAppIsActive()
        activity.macHasVisibleWindow = !visibleIDs.isEmpty
#else
        let nextEffective = activity.effectiveSession(visibleWindowOrder: [])
        guard previousEffective != nextEffective else { return }
        activeSessionID = nextEffective
#endif
        lastInteractionAt = Date()
        activity.isIdle = false
        recomputePresence(immediate: true)
    }

    func updateWindowState(windowID: String, focusedSession: String?, visibleSessions: Set<String>) {
        let previousEffective = activeSessionID
#if os(macOS)
        activity.setFocusedSession(focusedSession, forWindow: windowID)
        activity.setVisibleSessions(visibleSessions, forWindow: windowID)
        let visibleIDs = Self.queryVisibleWindowOrder()
        let nextEffective = activity.effectiveSession(visibleWindowOrder: visibleIDs)
        let appActive = Self.queryMacAppIsActive()
        let hasWindow = !visibleIDs.isEmpty
        let changed = previousEffective != nextEffective
            || activity.macAppActive != appActive
            || activity.macHasVisibleWindow != hasWindow
        guard changed else { return }
        activeSessionID = nextEffective
        activity.macAppActive = appActive
        activity.macHasVisibleWindow = hasWindow
        recomputePresence(immediate: true)
#else
        scenes.update(windowID, focus: focusedSession, visible: visibleSessions)
        projectScenes()
        let nextEffective = activity.effectiveSession(visibleWindowOrder: [])
        guard previousEffective != nextEffective else { return }
        activeSessionID = nextEffective
        recomputePresence(immediate: true)
#endif
    }

    func removeWindow(_ windowID: String) {
#if os(macOS)
        activity.removeWindow(windowID)
        syncMacActivityState()
#else
        scenes.remove(windowID)
        projectScenes()
        activeSessionID = activity.effectiveSession(visibleWindowOrder: [])
        recomputePresence(immediate: true)
#endif
    }

    func recordInteraction() {
        lastInteractionAt = Date()
        var needsRecompute = false
        if activity.isIdle {
            activity.isIdle = false
            needsRecompute = true
        }
#if os(macOS)
        let visibleIDs = Self.queryVisibleWindowOrder()
        let appActive = Self.queryMacAppIsActive()
        let hasWindow = !visibleIDs.isEmpty
        let nextEffective = activity.effectiveSession(visibleWindowOrder: visibleIDs)
        if activity.macAppActive != appActive || activity.macHasVisibleWindow != hasWindow || activeSessionID != nextEffective {
            activity.macAppActive = appActive
            activity.macHasVisibleWindow = hasWindow
            activeSessionID = nextEffective
            needsRecompute = true
        }
#endif
        if needsRecompute {
            recomputePresence(immediate: true)
        }
    }

    /// Atomically updates the target window's focused and visible sessions and clears idle before
    /// emitting a single presence update, preventing an idle A -> B navigation from reporting stale A.
    func recordInteraction(activeSession: String?, visibleSessions: Set<String>? = nil, windowID: String?) {
        lastInteractionAt = Date()
        var needsRecompute = false
        if activity.isIdle {
            activity.isIdle = false
            needsRecompute = true
        }
#if os(macOS)
        let visibleIDs = Self.queryVisibleWindowOrder()
        let resolvedWindowID = windowID ?? visibleIDs.first
        if let resolvedWindowID {
            activity.setFocusedSession(activeSession, forWindow: resolvedWindowID)
            if let visibleSessions {
                activity.setVisibleSessions(visibleSessions, forWindow: resolvedWindowID)
            }
        }
        let appActive = Self.queryMacAppIsActive()
        let hasWindow = !visibleIDs.isEmpty
        let nextEffective = activity.effectiveSession(visibleWindowOrder: visibleIDs)
        if activity.macAppActive != appActive || activity.macHasVisibleWindow != hasWindow || activeSessionID != nextEffective {
            activity.macAppActive = appActive
            activity.macHasVisibleWindow = hasWindow
            activeSessionID = nextEffective
            needsRecompute = true
        }
#else
        let resolvedWindowID = windowID ?? scenes.front ?? AppActivityState.primaryWindowID
        scenes.update(resolvedWindowID, focus: activeSession, visible: visibleSessions, interacted: true)
        projectScenes()
        let nextEffective = activity.effectiveSession(visibleWindowOrder: [])
        if activeSessionID != nextEffective {
            activeSessionID = nextEffective
            needsRecompute = true
        }
#endif
        if needsRecompute {
            recomputePresence(immediate: true)
        }
    }

#if os(macOS)
    func syncMacActivityState(
        activeOverride: Bool? = nil,
        excluding closingWindow: NSWindow? = nil,
        removingClosedWindow: Bool = false
    ) {
        if removingClosedWindow, let closingWindow {
            activity.removeWindow(MacWindows.windowID(for: closingWindow))
        }
        let previousVisibleWindows = lastVisibleMacWindowIDs
        let nextAppActive = activeOverride ?? Self.queryMacAppIsActive()
        let visibleIDs = Self.queryVisibleWindowOrder(excluding: closingWindow)
        let nextVisibleSet = Set(visibleIDs)
        lastVisibleMacWindowIDs = nextVisibleSet
        let newlyAppeared = !nextVisibleSet.subtracting(previousVisibleWindows).isEmpty
        let nextVisible = !visibleIDs.isEmpty
        let nextSession = activity.effectiveSession(visibleWindowOrder: visibleIDs)
        let becameActive = nextAppActive && nextVisible && (!activity.macAppActive || !activity.macHasVisibleWindow || activeOverride == true)
        let stateChanged = activity.macAppActive != nextAppActive
            || activity.macHasVisibleWindow != nextVisible
            || activeSessionID != nextSession
            || (becameActive && activity.isIdle)
        if stateChanged {
            activity.macAppActive = nextAppActive
            activity.macHasVisibleWindow = nextVisible
            activeSessionID = nextSession
            if becameActive {
                lastInteractionAt = Date()
                activity.isIdle = false
            }
            recomputePresence(immediate: true)
        }
        if newlyAppeared, let model {
            let sessionsToRead = activity.newlyVisibleSessions(
                previouslyVisibleWindows: previousVisibleWindows,
                nextVisibleWindows: visibleIDs
            )
            for sid in sessionsToRead {
                model.markReadOnDisplay(sid)
            }
        }
    }
#endif

    private func setScreenLocked(_ locked: Bool) {
        guard activity.screenLocked != locked else { return }
        activity.screenLocked = locked
#if os(macOS)
        if locked { MacWindows.suspendRecordingWindows() }
#endif
        if !locked {
            lastInteractionAt = Date()
            activity.isIdle = false
        }
        recomputePresence(immediate: true)
    }

    private var computedActive: Bool {
        activity.isActive
    }

    private func recomputePresence(immediate: Bool) {
        let nextActive = computedActive
        if isAppActive != nextActive {
            isAppActive = nextActive
        }

        let nextSession = nextActive ? activeSessionID : nil
        let changed = (lastReportedActive != nextActive) || (lastReportedSession != nextSession)
        if immediate || changed {
            sendPresence(active: nextActive, sessionID: nextSession, useBackgroundTask: !nextActive)
        }

        if nextActive {
            ensureHeartbeatRunning()
        } else {
            presenceTask?.cancel()
            presenceTask = nil
        }
    }

    private func ensureHeartbeatRunning() {
        guard presenceTask == nil else { return }
        presenceTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if Task.isCancelled { return }
                guard let self else { return }
                let idleFor = Date().timeIntervalSince(self.lastInteractionAt)
                if idleFor >= NotificationConstants.idleTimeoutSeconds {
                    self.activity.isIdle = true
                    self.recomputePresence(immediate: true)
                    return
                }
                if self.computedActive,
                   Date().timeIntervalSince(self.lastPresenceSentAt) >= NotificationConstants.presenceHeartbeatSeconds {
                    self.sendPresence(active: true, sessionID: self.activeSessionID, useBackgroundTask: false)
                }
            }
        }
    }

    private func sendPresence(active: Bool, sessionID: String?, useBackgroundTask: Bool) {
        lastReportedActive = active
        lastReportedSession = sessionID
        lastPresenceSentAt = Date()
        let payload = PresencePayload(active: active, sessionID: sessionID, useBackgroundTask: useBackgroundTask)
        let initial = presenceQueue.enqueue(payload)
        if presenceQueue.needsBackgroundTask {
            ensurePresenceBackgroundTask()
        } else {
            endPresenceBackgroundTaskIfNeeded()
        }
        guard let initial else { return }
        let scope = API.serverScope
        Task { [weak self] in
            guard let self, scope == API.serverScope else { return }
            var current: PresencePayload? = initial
            while let next = current {
                await self.transmitPresence(next)
                guard scope == API.serverScope else { return }
                current = self.presenceQueue.finishCurrent()
                if !self.presenceQueue.needsBackgroundTask {
                    self.endPresenceBackgroundTaskIfNeeded()
                }
            }
            self.endPresenceBackgroundTaskIfNeeded()
        }
    }

    func resetForServerSwitch() {
        pendingRoute = nil
#if os(iOS)
        scenes = SceneSessions()
#endif
        activity.focusedSessions.removeAll()
        activity.visibleSessions.removeAll()
        activeSessionID = nil
        lastReportedActive = nil
        lastReportedSession = nil
        presenceQueue = PresenceDeliveryQueue()
        endPresenceBackgroundTaskIfNeeded()
    }

    private func ensurePresenceBackgroundTask() {
        guard presenceBackgroundTaskID == .invalid else { return }
        presenceBackgroundTaskID = beginBackgroundTask(name: "swarm-presence-inactive") { [weak self] in
            self?.endPresenceBackgroundTaskIfNeeded()
        }
    }

    private func endPresenceBackgroundTaskIfNeeded() {
        let id = presenceBackgroundTaskID
        guard id != .invalid else { return }
        presenceBackgroundTaskID = .invalid
        endBackgroundTask(id)
    }

    private func transmitPresence(_ payload: PresencePayload) async {
        let deviceID = Self.deviceID
        do {
            if let model {
                try await model.api.updatePresence(deviceID: deviceID, activeSession: payload.sessionID, active: payload.active)
            } else {
                try await API.updateBackgroundPresence(deviceID: deviceID, activeSession: payload.sessionID, active: payload.active)
            }
        } catch {
            // Presence is best-effort and leases expire automatically on the server.
        }
    }

    private func installActivityObservers() {
        guard !observersInstalled else { return }
        observersInstalled = true

#if os(macOS)
        activity.macAppActive = Self.queryMacAppIsActive()
        let initialVisibleIDs = Self.queryVisibleWindowOrder()
        lastVisibleMacWindowIDs = Set(initialVisibleIDs)
        activity.macHasVisibleWindow = !initialVisibleIDs.isEmpty
        let center = NotificationCenter.default
        appObservers.append(
            center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.syncMacActivityState(activeOverride: true) }
            }
        )
        appObservers.append(
            center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.syncMacActivityState(activeOverride: false) }
            }
        )
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didBecomeMainNotification,
                     NSWindow.didDeminiaturizeNotification, NSWindow.didChangeOcclusionStateNotification] {
            appObservers.append(
                center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated { self?.syncMacActivityState() }
                }
            )
        }
        appObservers.append(
            center.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: .main) { [weak self] note in
                nonisolated(unsafe) let window = note.object as? NSWindow
                MainActor.assumeIsolated { self?.syncMacActivityState(excluding: window, removingClosedWindow: true) }
            }
        )
        appObservers.append(
            center.addObserver(forName: NSWindow.didMiniaturizeNotification, object: nil, queue: .main) { [weak self] note in
                nonisolated(unsafe) let window = note.object as? NSWindow
                MainActor.assumeIsolated { self?.syncMacActivityState(excluding: window) }
            }
        )
        let dist = DistributedNotificationCenter.default()
        distributedObservers.append(
            dist.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.setScreenLocked(true) }
            }
        )
        distributedObservers.append(
            dist.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.setScreenLocked(false) }
            }
        )
        isAppActive = computedActive
#endif
    }

    // MARK: Platform helpers

#if os(macOS)
    /// The Mac app keeps running without being asked: nothing to begin or end.
    private func beginBackgroundTask(name: String, onExpire: (@MainActor @Sendable () -> Void)? = nil) -> BackgroundTaskID { .invalid }
    private func endBackgroundTask(_ id: BackgroundTaskID) {}
#else
    private func beginBackgroundTask(name: String, onExpire: (@MainActor @Sendable () -> Void)? = nil) -> BackgroundTaskID {
        var taskID: UIBackgroundTaskIdentifier = .invalid
        taskID = UIApplication.shared.beginBackgroundTask(withName: name) {
            if let onExpire {
                onExpire()
            } else if taskID != .invalid {
                UIApplication.shared.endBackgroundTask(taskID)
                taskID = .invalid
            }
        }
        return taskID
    }

    private func endBackgroundTask(_ id: BackgroundTaskID) {
        if id != .invalid {
            UIApplication.shared.endBackgroundTask(id)
        }
    }
#endif

    private func activateAppWindowIfNeeded() {
#if os(macOS)
        NSApp.activate()
        // The chat window, not Settings: bring it back if minimized or reopen if closed.
        MacWindows.bringChatWindowToFront()
#endif
    }

#if os(macOS)
    private static func queryMacAppIsActive() -> Bool {
        NSApp?.isActive ?? false
    }

    private static func queryVisibleWindowOrder(excluding closingWindow: NSWindow? = nil) -> [String] {
        MacWindows.visibleChatWindowIDs(excluding: closingWindow, requireExposure: true)
    }

    private static func queryMacHasVisibleWindow(excluding closingWindow: NSWindow? = nil) -> Bool {
        !queryVisibleWindowOrder(excluding: closingWindow).isEmpty
    }

    private static func hasActiveMacWindow() -> Bool {
        queryMacHasVisibleWindow() && (NSApp.keyWindow != nil || NSApp.mainWindow != nil)
    }
#endif
}

#if os(macOS)
private struct BackgroundTaskID: Equatable {
    static let invalid = BackgroundTaskID()
}
#else
private typealias BackgroundTaskID = UIBackgroundTaskIdentifier
#endif
