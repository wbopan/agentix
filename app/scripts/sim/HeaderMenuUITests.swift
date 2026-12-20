import Foundation
import XCTest

/// Verifies that the chat's header is a quiet plain label (no button capsule, no menu on tap).
/// `AgentMenu` lives on the agent's avatar (right-click / long-press on `.live-avatar`, sidebar, Overview).
@MainActor
final class HeaderMenuUITests: XCTestCase {
    private func wait(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    private func shot(_ name: String) {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        let prefix = env["SIM_PREFIX"] ?? "sim"
        try? XCUIScreen.main.screenshot().pngRepresentation
            .write(to: dir.appendingPathComponent("\(prefix)-header-\(name).png"))
    }

    func testHeaderIsQuietLabel() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait

        let app = XCUIApplication()
        app.launchArguments = [
            "-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180",
            "-token", "mock", "-noNotifyPrompt", "YES",
            "-paneTabs", "",
        ]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))

        if !isPad {
            let chats = app.buttons["Chats"].firstMatch
            XCTAssertTrue(chats.waitForExistence(timeout: 10))
            chats.tap()
        }
        let title = "Fast Pipeline Swarm"
        let row = app.sidebarRow(title)
        if !row.waitForExistence(timeout: 10), isPad {
            for name in ["Toggle Sidebar", "Show Sidebar"] where app.buttons[name].firstMatch.exists {
                app.buttons[name].firstMatch.tap()
                break
            }
        }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "chat row missing")
        row.tap()
        wait(3)
        shot("0-chat")

        let label = app.navigationBars.staticTexts[title].firstMatch
        XCTAssertTrue(label.waitForExistence(timeout: 5), "title label missing")
        XCTAssertFalse(app.buttons[title].firstMatch.exists, "title must be a plain label, not a menu button")

        // Tapping the header label must not open the agent menu.
        label.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        wait(1)
        XCTAssertFalse(app.buttons["Rename"].firstMatch.exists, "tapping plain header label must not open agent menu")
        shot("1-after-tap")
    }
}
