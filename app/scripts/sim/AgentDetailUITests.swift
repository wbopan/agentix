import Foundation
import XCTest

/// Regression check for iPhone Agent Detail crash when a recycled turn opener contains many
/// `@agent` mentions (previously built a linearly nested `Text` tree that overflowed Thread 0's
/// 1 MB stack on iOS).
@MainActor
final class AgentDetailUITests: XCTestCase {
    private func wait(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    func testHeavyMentionStepsDoesNotCrash() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = [
            "-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180",
            "-token", "mock",
            "-noNotifyPrompt", "YES",
            "-open", "detail-heavy-1",
            "-agentCard", "YES",
        ]
        app.launch()

        // Status tab opens cleanly with the heavy session loaded.
        let statusBtn = app.buttons["Status"].firstMatch
        XCTAssertTrue(statusBtn.waitForExistence(timeout: 25), "Agent Detail sheet did not open")

        // Switch to Steps tab where Turn #1 renders the 2,000-mention recycled inbox seed
        // and a literal tool row containing `__init__.py` and `**/*.swift`.
        let stepsBtn = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Steps'")).firstMatch
        XCTAssertTrue(stepsBtn.waitForExistence(timeout: 10), "Steps tab button missing")
        stepsBtn.tap()
        wait(2.5)

        // App must still be alive and showing the heavy session's Turn #1 and literal tool row.
        XCTAssertEqual(app.state, .runningForeground, "App crashed after switching to Steps tab")
        let title = app.staticTexts["Heavy Mention Coordinator"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 8), "Expected detail-heavy-1 header in Steps tab")
        let toolRow = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS '__init__.py' AND label CONTAINS '**/*.swift'")
        ).firstMatch
        XCTAssertTrue(toolRow.waitForExistence(timeout: 8), "Literal filename/glob in tool row was stripped or missing")

        // Close sheet cleanly.
        let closeBtn = app.buttons["Close"].firstMatch
        XCTAssertTrue(closeBtn.waitForExistence(timeout: 5), "Close button missing on Steps tab")
        closeBtn.tap()
        wait(1)
        XCTAssertEqual(app.state, .runningForeground, "App crashed after closing Agent Detail")
    }
}
