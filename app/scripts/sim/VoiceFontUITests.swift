import XCTest

/// Dictating keeps the draft's look: the same draft is shown as typed text, then
/// under a recording (`-composerVoiceText`, `-composerVoiceDelay`), and both are saved to compare.
@MainActor
final class VoiceFontUITests: XCTestCase {
    private func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

    func testVoiceKeepsTheDraftStyle() throws { try run(scale: nil) }

    /// Text Size changes once the draft is in (`-composerVoiceScale`), as when another device sets it.
    func testVoiceKeepsTheDraftStyleAfterTextSize() throws { try run(scale: "1.16") }

    private func run(scale: String?) throws {
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES",
                               "-open", "chat-demo-2", "-composerVoice", "YES",
                               "-composerVoiceDelay", "25",
                               "-composerVoiceText", "Composer review at three|, including voice input.| Then we can decide."]
        if let scale { app.launchArguments += ["-composerVoiceScale", scale] }
        app.launch()
        let field = app.textViews["composer-input"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 25), "the composer did not load")
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        wait(1)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("voicefont-typed\(scale.map { "-" + $0 } ?? "").png"))
        // The recording starts 25 s after the chat shows (`-composerVoiceDelay`); its Stop button marks it.
        // The voice bar is in the tree while hidden, so wait until its Stop can be tapped.
        let stop = app.buttons["Stop recording"]
        let shown = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isHittable == true"), object: stop)
        XCTAssertEqual(XCTWaiter().wait(for: [shown], timeout: 45), .completed, "the recording did not start")
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("voicefont-voice\(scale.map { "-" + $0 } ?? "").png"))
    }
}
