import Testing
@testable import AgentixCore

@Suite("AppActivityState")
struct AppActivityStateTests {
    @Test("macOS stays active when AppKit app and chat window are visible even if scenePhase is stale")
    func macIgnoresStaleScenePhase() {
        var state = AppActivityState(
            isMac: true,
            sceneActive: false,
            macAppActive: true,
            macHasVisibleWindow: true,
            screenLocked: false,
            isIdle: false
        )
        #expect(state.isActive)
        #expect(state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: true))

        // AppKit focus switch away disables activity and banner suppression.
        state.macAppActive = false
        #expect(!state.isActive)
        #expect(!state.shouldSuppressBanner(platformActive: false, hasActiveMacWindow: true))

        // Switching back to Agentix restores activity immediately without waiting for scenePhase.
        state.macAppActive = true
        #expect(state.isActive)
    }

    @Test("macOS becomes inactive when all chat windows are closed or minimized")
    func macTracksVisibleChatWindow() {
        var state = AppActivityState(
            isMac: true,
            sceneActive: true,
            macAppActive: true,
            macHasVisibleWindow: true
        )
        #expect(state.isActive)

        state.macHasVisibleWindow = false
        #expect(!state.isActive)
        #expect(!state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: false))

        state.macHasVisibleWindow = true
        #expect(state.isActive)
    }

    @Test("macOS respects screen lock and idle timeout")
    func macRespectsLockAndIdle() {
        var state = AppActivityState(
            isMac: true,
            sceneActive: false,
            macAppActive: true,
            macHasVisibleWindow: true
        )
        state.screenLocked = true
        #expect(!state.isActive)
        #expect(!state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: true))

        state.screenLocked = false
        state.isIdle = true
        #expect(!state.isActive)
        // Idle still suppresses banners when the window is frontmost and unlocked.
        #expect(state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: true))

        state.isIdle = false
        #expect(state.isActive)
    }

    @Test("iOS and iPadOS continue gating activity and suppression on scenePhase")
    func iosUsesScenePhase() {
        var state = AppActivityState(
            isMac: false,
            sceneActive: true,
            macAppActive: false,
            macHasVisibleWindow: false
        )
        state.setFocusedSession("sess-a")
        state.setVisibleSessions(["sess-a", "sess-pane"])
        #expect(state.isActive)
        #expect(state.effectiveSession(visibleWindowOrder: []) == "sess-a")
        #expect(state.isViewing("sess-pane", visibleWindowOrder: []))
        #expect(state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: false))

        state.sceneActive = false
        #expect(!state.isActive)
        #expect(!state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: false))

        state.sceneActive = true
        state.isIdle = true
        #expect(!state.isActive)
    }

    @Test("macOS multi-window focus hands off cleanly on key change, minimize, close, and last-window close")
    func macMultiWindowFocusAndVisibility() {
        var state = AppActivityState(
            isMac: true,
            sceneActive: true,
            macAppActive: true,
            macHasVisibleWindow: true
        )
        state.setFocusedSession("sess-a", forWindow: "win-a")
        state.setVisibleSessions(["sess-a", "sess-a-pane"], forWindow: "win-a")
        state.setFocusedSession("sess-b", forWindow: "win-b")
        state.setVisibleSessions(["sess-b"], forWindow: "win-b")

        // Window A is frontmost -> A holds the presence lease; both visible windows count as viewing.
        #expect(state.effectiveSession(visibleWindowOrder: ["win-a", "win-b"]) == "sess-a")
        #expect(state.isViewing("sess-a", visibleWindowOrder: ["win-a", "win-b"]))
        #expect(state.isViewing("sess-b", visibleWindowOrder: ["win-a", "win-b"]))

        // Clicking Window B makes B key without changing B's navigation -> lease switches to B.
        #expect(state.effectiveSession(visibleWindowOrder: ["win-b", "win-a"]) == "sess-b")

        // Minimizing Window A removes it from visibleWindowOrder -> A is no longer viewed or leased.
        #expect(state.effectiveSession(visibleWindowOrder: ["win-b"]) == "sess-b")
        #expect(!state.isViewing("sess-a", visibleWindowOrder: ["win-b"]))
        #expect(!state.isViewing("sess-a-pane", visibleWindowOrder: ["win-b"]))
        #expect(state.effectiveVisibleSessions(visibleWindowOrder: ["win-b"]) == ["sess-b"])

        // Unminimizing Window A restores its focus without needing another nav change.
        #expect(state.effectiveSession(visibleWindowOrder: ["win-a", "win-b"]) == "sess-a")

        // Closing Window A removes its focus entry and hands off to Window B.
        state.removeWindow("win-a")
        #expect(state.effectiveSession(visibleWindowOrder: ["win-b"]) == "sess-b")
        #expect(!state.isViewing("sess-a", visibleWindowOrder: ["win-b"]))

        // Closing the last chat window (even if Settings remains open) clears effective session and viewing.
        state.removeWindow("win-b")
        state.macHasVisibleWindow = false
        #expect(!state.isActive)
        #expect(state.effectiveSession(visibleWindowOrder: []) == nil)
        #expect(!state.isViewing("sess-b", visibleWindowOrder: []))
    }

    @Test("PresenceDeliveryQueue serializes in-flight updates and coalesces stale bursts")
    func presenceQueueSerializesAndCoalesces() {
        var queue = PresenceDeliveryQueue()
        let first = PresencePayload(active: true, sessionID: "sess-a", useBackgroundTask: false)
        let stale = PresencePayload(active: true, sessionID: "sess-b", useBackgroundTask: false)
        let latest = PresencePayload(active: true, sessionID: "sess-c", useBackgroundTask: false)

        // First update starts immediately.
        #expect(queue.enqueue(first) == first)
        #expect(queue.inFlight)

        // Subsequent updates while in flight coalesce to the newest target instead of racing.
        #expect(queue.enqueue(stale) == nil)
        #expect(queue.enqueue(latest) == nil)
        #expect(queue.pending == latest)

        // Finishing the first request drains only the newest state, then marks idle.
        #expect(queue.finishCurrent() == latest)
        #expect(queue.inFlight)
        #expect(queue.finishCurrent() == nil)
        #expect(!queue.inFlight)
    }
}
