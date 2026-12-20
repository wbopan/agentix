import XCTest

/// The composer panel presses like Liquid Glass: a finger on it swells the panel.
/// The test holds the field for 2.5 s and writes a marker when the press starts; a screenshot loop
/// outside the test (`simctl io booted screenshot`) shows the panel at rest and under the finger.
@MainActor
final class GlassPressUITests: XCTestCase {
    private func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

    func testPress() throws {
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES",
                               "-open", "chat-demo-2"]
        app.launch()
        let field = app.textViews["composer-input"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 25), "the composer did not load")
        wait(3)
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("press-rest.png"))
        try? "\(Date().timeIntervalSince1970)".write(to: dir.appendingPathComponent("press-start.txt"), atomically: true, encoding: .utf8)
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 2.5)
        try? "\(Date().timeIntervalSince1970)".write(to: dir.appendingPathComponent("press-end.txt"), atomically: true, encoding: .utf8)
        wait(1.5)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("press-after.png"))
    }
}
