import XCTest

/// Check that the recording panel covers the voice bar and stays at the bottom
/// after a long transcript fills the composer.
@MainActor
final class VoiceClipUITests: XCTestCase {
    func testVoiceClip() throws {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? "iphone"
        func capture(_ name: String) {
            try? XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-voice-\(name).png"), options: .atomic)
        }
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES"]
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(1.5)
        let field = CGVector(dx: voice.frame.minX - 120, dy: voice.frame.minY - 28)
        func record(_ name: String, finish: String = "Cancel voice input") {
            if voice.exists {
                voice.tap()
            } else {
                app.buttons["Add photos or files"].firstMatch.tap()
                let item = app.buttons["Voice input"].firstMatch
                XCTAssertTrue(item.waitForExistence(timeout: 5) && item.isHittable)
                item.tap()
            }
            let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
            if allow.waitForExistence(timeout: 2) { allow.tap() }
            XCTAssertTrue(app.buttons["Stop recording"].firstMatch.waitForExistence(timeout: 8), "recording did not start")
            for k in 0..<4 { wait(0.6); capture("\(name)-\(k)") }
            let b = app.buttons[finish].firstMatch
            if b.exists { b.tap() }
            wait(2)
        }
        record("rest")
        app.coordinate(withNormalizedOffset: .zero).withOffset(field).tap()
        _ = app.keyboards.firstMatch.waitForExistence(timeout: 6)
        wait(1)
        record("kb")
        app.openCoordinator()
        wait(3)
        record("chat")
        record("chat-send", finish: "Stop and send")
        capture("after-send")
        record("stop", finish: "Stop recording")
        capture("after-stop")
    }
}
