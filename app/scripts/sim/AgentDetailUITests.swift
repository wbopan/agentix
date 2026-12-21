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

        // Switch to Steps tab where Turn #1 renders the 180-mention recycled inbox seed.
        let stepsBtn = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Steps'")).firstMatch
        XCTAssertTrue(stepsBtn.waitForExistence(timeout: 10), "Steps tab button missing")
        stepsBtn.tap()
        wait(2.5)

        // App must still be alive and showing Turn #1 and Turn #2 in TraceExplorerView.
        XCTAssertEqual(app.state, .runningForeground, "App crashed after switching to Steps tab")
        let turn1 = app.staticTexts["#1"].firstMatch
        XCTAssertTrue(turn1.waitForExistence(timeout: 8), "Turn #1 missing in Steps tab")

        // Close sheet cleanly.
        let closeBtn = app.buttons["Close"].firstMatch
        XCTAssertTrue(closeBtn.waitForExistence(timeout: 5), "Close button missing on Steps tab")
        closeBtn.tap()
        wait(1)
        XCTAssertEqual(app.state, .runningForeground, "App crashed after closing Agent Detail")
    }
}
