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
        #expect(state.isActive)
        #expect(state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: false))

        state.sceneActive = false
        #expect(!state.isActive)
        #expect(!state.shouldSuppressBanner(platformActive: true, hasActiveMacWindow: false))

        state.sceneActive = true
        state.isIdle = true
        #expect(!state.isActive)
    }
}
