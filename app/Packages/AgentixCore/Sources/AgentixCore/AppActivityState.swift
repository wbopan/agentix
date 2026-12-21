/// Pure foreground-activity and banner-suppression state machine shared across iOS, iPadOS, and
/// native macOS AppKit (`NotificationManager`).
///
/// On iOS/iPadOS, SwiftUI's `scenePhase` is the canonical foreground signal.
/// On native macOS AppKit, `App`-level `scenePhase` only reflects whether any scene window exists
/// (it does not fire on app focus switches and can arrive stale in `onAppear` during window state
/// restoration), so macOS determines activity from live AppKit app activation and visible chat
/// window state instead of letting a stale `scenePhase` lock out read-acks and presence.
public struct AppActivityState: Equatable, Sendable {
    public let isMac: Bool
    public var sceneActive: Bool
    public var macAppActive: Bool
    public var macHasVisibleWindow: Bool
    public var screenLocked: Bool
    public var isIdle: Bool

    public init(
        isMac: Bool,
        sceneActive: Bool = true,
        macAppActive: Bool = true,
        macHasVisibleWindow: Bool = true,
        screenLocked: Bool = false,
        isIdle: Bool = false
    ) {
        self.isMac = isMac
        self.sceneActive = sceneActive
        self.macAppActive = macAppActive
        self.macHasVisibleWindow = macHasVisibleWindow
        self.screenLocked = screenLocked
        self.isIdle = isIdle
    }

    /// True while the user is actively viewing Agentix (gates automatic `markRead` and presence leases).
    public var isActive: Bool {
        guard !screenLocked, !isIdle else { return false }
        if isMac {
            return macAppActive && macHasVisibleWindow
        }
        return sceneActive
    }

    /// True while incoming banner alerts for the currently viewed chat should be suppressed.
    public func shouldSuppressBanner(platformActive: Bool, hasActiveMacWindow: Bool) -> Bool {
        guard !screenLocked else { return false }
        if isMac {
            return macAppActive && hasActiveMacWindow
        }
        return sceneActive && platformActive
    }
}
