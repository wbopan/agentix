import XCTest

/// Voice goes straight from the device to Volcengine (mock_swarmd's `/mock-volc` stands in for it):
/// `testDirect` records and stops, and the transcript must land in the composer. `testNoKey` runs against
/// `mock_swarmd.py --no-voice-key` on a fresh simulator (nothing cached): the tap must end in a clear error.
@MainActor
final class VoiceDirectUITests: XCTestCase {
    private func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

    /// Starts with no voice config cached (an argument shadows the stored one), so the runner's answer decides.
    private func launch(missingKey: Bool = false) -> XCUIApplication {
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", missingKey ? "http://127.0.0.1:41185" : (env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"), "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES",
                               "-voiceDirectConfig", ""]
        app.launch()
        return app
    }

    private func capture(_ name: String) {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation
            .write(to: dir.appendingPathComponent("\(env["SIM_PREFIX"] ?? "iphone")-voice-direct-\(name).png"), options: .atomic)
    }

    private func tapVoice(_ app: XCUIApplication) {
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(1.5)
        voice.tap()
    }

    /// The microphone prompt, the first time on a simulator.
    private func allowMicrophone() {
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.exists { allow.tap() }
    }

    private func element(_ app: XCUIApplication, containing text: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", text, text)).firstMatch
    }

    func testDirect() throws {
        let app = launch()
        tapVoice(app)
        let stop = app.buttons["Stop recording"].firstMatch
        for _ in 0..<16 where !stop.exists {
            allowMicrophone()
            wait(0.5)
        }
        XCTAssertTrue(stop.exists, "recording did not start")
        wait(2.5)
        capture("recording")
        app.buttons["Stop recording"].firstMatch.tap()
        let text = element(app, containing: "compare the two builds").waitForExistence(timeout: 10)
        capture("text")
        XCTAssertTrue(text, "the transcript did not reach the composer")
    }

    func testNoKey() throws {
        let app = launch(missingKey: true)
        tapVoice(app)
        // The error shows for 4 s; a loaded Mac can miss it with one long wait, so look and capture in steps.
        let error = element(app, containing: "Voice input unavailable")
        var shown = false
        for k in 0..<20 where !shown {
            allowMicrophone()
            shown = error.exists
            capture("no-key-\(k)")
        }
        XCTAssertTrue(shown, "no error for a missing key")
        XCTAssertFalse(app.buttons["Stop recording"].firstMatch.exists, "still recording after the error")
    }
}
