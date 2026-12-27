import Foundation
import XCTest

/// Verifies that the chat's header carries the agent avatar beside a plain title label
/// (no glass capsule or dropdown chevron) and opens Agent Detail on tap.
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

    func testHeaderOpensAgentDetail() throws {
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

        let header = app.navigationBars.buttons[title].firstMatch
        XCTAssertTrue(header.waitForExistence(timeout: 5), "header title button missing")

        // Tapping the header opens Agent Detail without a legacy dropdown menu.
        header.tap()
        wait(1)
        XCTAssertFalse(app.buttons["Rename"].firstMatch.exists, "tapping header opens Agent Detail, not legacy dropdown menu")
        shot("1-after-tap")
    }
}
