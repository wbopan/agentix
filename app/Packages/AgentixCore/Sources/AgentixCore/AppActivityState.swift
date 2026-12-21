/// Pure foreground-activity, per-window focus, and banner-suppression state machine shared across
/// iOS, iPadOS, and native macOS AppKit (`NotificationManager`).
///
/// On iOS/iPadOS, SwiftUI's `scenePhase` is the canonical foreground signal and there is one primary
/// window (`primaryWindowID`).
/// On native macOS AppKit, `App`-level `scenePhase` only reflects whether any scene window exists
/// (it does not fire on app focus switches and can arrive stale in `onAppear` during window state
/// restoration), so macOS tracks live AppKit activation, visible non-miniaturized chat window order,
/// and per-window focused/visible sessions.
public struct AppActivityState: Equatable, Sendable {
    public static let primaryWindowID = "primary"

    public let isMac: Bool
    public var sceneActive: Bool
    public var macAppActive: Bool
    public var macHasVisibleWindow: Bool
    public var screenLocked: Bool
    public var isIdle: Bool
    /// Most recently focused session per window ID (`primaryWindowID` on iOS/iPadOS).
    public var focusedSessions: [String: String]
    /// All sessions currently visible on screen per window ID (main column + open split pane).
    public var visibleSessions: [String: Set<String>]

    public init(
        isMac: Bool,
        sceneActive: Bool = true,
        macAppActive: Bool = true,
        macHasVisibleWindow: Bool = true,
        screenLocked: Bool = false,
        isIdle: Bool = false,
        focusedSessions: [String: String] = [:],
        visibleSessions: [String: Set<String>] = [:]
    ) {
        self.isMac = isMac
        self.sceneActive = sceneActive
        self.macAppActive = macAppActive
        self.macHasVisibleWindow = macHasVisibleWindow
        self.screenLocked = screenLocked
        self.isIdle = isIdle
        self.focusedSessions = focusedSessions
        self.visibleSessions = visibleSessions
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

    public mutating func setFocusedSession(_ sessionID: String?, forWindow windowID: String = primaryWindowID) {
        let key = isMac ? windowID : Self.primaryWindowID
        if let sid = sessionID, !sid.isEmpty {
            focusedSessions[key] = sid
        } else {
            focusedSessions.removeValue(forKey: key)
        }
    }

    public mutating func setVisibleSessions(_ sessionIDs: Set<String>, forWindow windowID: String = primaryWindowID) {
        let key = isMac ? windowID : Self.primaryWindowID
        let clean = sessionIDs.filter { !$0.isEmpty }
        if clean.isEmpty {
            visibleSessions.removeValue(forKey: key)
        } else {
            visibleSessions[key] = clean
        }
    }

    public mutating func removeWindow(_ windowID: String) {
        focusedSessions.removeValue(forKey: windowID)
        visibleSessions.removeValue(forKey: windowID)
    }

    /// The single session that should hold the active presence lease given the front-to-back list
    /// of currently visible, non-miniaturized chat window IDs (ignored on iOS/iPadOS).
    public func effectiveSession(visibleWindowOrder: [String]) -> String? {
        if !isMac {
            return focusedSessions[Self.primaryWindowID]
        }
        for wid in visibleWindowOrder {
            if let sid = focusedSessions[wid], !sid.isEmpty {
                return sid
            }
        }
        return nil
    }

    /// Every session currently shown in a visible, non-miniaturized chat window.
    public func effectiveVisibleSessions(visibleWindowOrder: [String]) -> Set<String> {
        if !isMac {
            var out = visibleSessions[Self.primaryWindowID] ?? []
            if let sid = focusedSessions[Self.primaryWindowID], !sid.isEmpty {
                out.insert(sid)
            }
            return out
        }
        var out: Set<String> = []
        for wid in visibleWindowOrder {
            if let set = visibleSessions[wid] {
                out.formUnion(set)
            }
            if let sid = focusedSessions[wid], !sid.isEmpty {
                out.insert(sid)
            }
        }
        return out
    }

    /// True when `sessionID` is displayed in a visible, non-miniaturized chat window.
    public func isViewing(_ sessionID: String, visibleWindowOrder: [String]) -> Bool {
        guard !sessionID.isEmpty else { return false }
        return effectiveVisibleSessions(visibleWindowOrder: visibleWindowOrder).contains(sessionID)
    }

    /// Sessions shown in windows that newly appeared in `nextVisibleWindows` (such as a
    /// deminiaturized chat window while another chat window was already active), gated on `isActive`
    /// so locked or idle states never mark unread chats read.
    public func newlyVisibleSessions(
        previouslyVisibleWindows: Set<String>,
        nextVisibleWindows: [String]
    ) -> Set<String> {
        guard isActive else { return [] }
        let appeared = nextVisibleWindows.filter { !previouslyVisibleWindows.contains($0) }
        guard !appeared.isEmpty else { return [] }
        return effectiveVisibleSessions(visibleWindowOrder: appeared)
    }
}

/// Outbound `/v1/presence` payload queued by `PresenceDeliveryQueue`.
public struct PresencePayload: Equatable, Sendable {
    public var active: Bool
    public var sessionID: String?
    public var useBackgroundTask: Bool

    public init(active: Bool, sessionID: String?, useBackgroundTask: Bool) {
        self.active = active
        self.sessionID = sessionID
        self.useBackgroundTask = useBackgroundTask
    }
}

/// Single-flight coalescer ensuring `/v1/presence` requests run strictly in order so an older
/// request can never overtake a newer session focus or inactive transition on the runner, while
/// tracking whether an active or queued payload needs an iOS background execution assertion.
public struct PresenceDeliveryQueue: Equatable, Sendable {
    public private(set) var inFlightPayload: PresencePayload?
    public private(set) var pending: PresencePayload?

    public var inFlight: Bool { inFlightPayload != nil }

    /// True whenever the in-flight or queued payload requires a background task assertion.
    public var needsBackgroundTask: Bool {
        (inFlightPayload?.useBackgroundTask ?? false) || (pending?.useBackgroundTask ?? false)
    }

    public init() {}

    /// Enqueues a presence update. Returns the payload to transmit immediately when idle, or `nil`
    /// when a request is already in flight (coalescing over any earlier queued payload).
    public mutating func enqueue(_ payload: PresencePayload) -> PresencePayload? {
        if inFlightPayload != nil {
            pending = payload
            return nil
        }
        inFlightPayload = payload
        return payload
    }

    /// Completes the active request and returns the latest queued payload to transmit next, if any.
    public mutating func finishCurrent() -> PresencePayload? {
        if let next = pending {
            pending = nil
            inFlightPayload = next
            return next
        }
        inFlightPayload = nil
        return nil
    }
}
