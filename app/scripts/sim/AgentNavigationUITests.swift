import XCTest

/// Exercise actual WKWebView taps through the chat bridge and the native drawer.
@MainActor
final class AgentNavigationUITests: XCTestCase {
    func testAgentLinks() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = [
            "-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
            "-appearance", env["SIM_APPEARANCE"] ?? "light", "-open", "coord-demo-1"
        ]
        app.launch()
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory())
        func capture(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent(name + ".png"))
        }
        let first = app.webViews.links["table-fixer"].firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 45))
        // Keep the link between the header and the composer. A full swipe
        // overshoots it when the keyboard is already visible at launch.
        for _ in 0..<5 {
            let y = first.frame.midY
            if (150...380).contains(y) { break }
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y < 150 ? 0.2 : 0.45))
            let delta = max(-180, min(180, 260 - y))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: delta)),
                        withVelocity: 360, thenHoldForDuration: 0.25)
        }
        XCTAssertTrue((150...380).contains(first.frame.midY))
        XCTAssertTrue(first.isHittable)
        try capture("main")
        first.tap()
        let back = app.buttons["Back to Chat"].firstMatch
        XCTAssertTrue(back.wait(for: \.isHittable, toEqual: true, timeout: 5))
        // The drawer bar appears before WKWebView has painted. The outgoing
        // chat remains mounted offscreen and can still match an editor query.
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        let peerText = app.webViews.staticTexts.matching(
            NSPredicate(format: "label BEGINSWITH 'Verified compact table'")).firstMatch
        XCTAssertTrue(peerText.waitForExistence(timeout: 60))
        XCTAssertTrue(peerText.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let editor = try XCTUnwrap(app.textViews.matching(identifier: "composer-input").allElementsBoundByIndex.first { $0.isHittable })
        editor.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let second = app.webViews.links["ui-builder"].firstMatch
        XCTAssertTrue(second.waitForExistence(timeout: 12))
        XCTAssertTrue(back.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(second.wait(for: \.isHittable, toEqual: true, timeout: 5))
        try capture("peer")
        second.tap()
        XCTAssertTrue(app.buttons["Show Right Pane"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 8))
        XCTAssertTrue(app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS 'zero clipping'"))
            .firstMatch.waitForExistence(timeout: 10))
        // The closed drawer keeps its Overview mounted off screen.
        XCTAssertFalse(back.isHittable)
        try capture("destination")
    }
}
