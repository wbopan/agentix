import XCTest

/// Start scripts/sim/folded_chat.py on the simulator host before launching this test.
@MainActor
final class FoldedChatUITests: XCTestCase {
    func testFoldedChatAfterRelaunch() {
        continueAfterFailure = false
        let app = XCUIApplication()
        for appearance in ["light", "dark"] {
            let arguments = [
                "-base", "http://127.0.0.1:41181", "-token", "local",
                "-noNotifyPrompt", "YES", "-appearance", appearance,
            ]
            app.launchArguments = arguments + ["-open", "019d0000-0000-7000-8000-000000000085"]
            app.launch()
            let labels = app.webViews.staticTexts
            func text(_ value: String) -> XCUIElement {
                labels.matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
            }
            XCTAssertTrue(text("Archive included").waitForExistence(timeout: 30))
            XCTAssertTrue(text("Index unavailable").waitForExistence(timeout: 10))
            XCTAssertTrue(text("Include the archive").exists)
            for hidden in ["Checking files now", "Checking the queue", "Opening the index", "NO_REPLY"] {
                XCTAssertFalse(text(hidden).exists, "Unexpected chat text: \(hidden)")
            }
            let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            screenshot.name = "folded-chat-\(appearance)"
            screenshot.lifetime = .keepAlways
            add(screenshot)
            app.terminate()

            // Same silent turn, but no visible history and an unfinished checklist:
            // stays quiet beside the resting avatar while the composer button keeps 1/2.
            app.launchArguments = arguments + ["-open", "019d0000-0000-7000-8000-000000000086"]
            app.launch()
            let progress = app.buttons["Progress 1/2"].firstMatch
            XCTAssertTrue(progress.waitForExistence(timeout: 30))
            let status = app.webViews.staticTexts.matching(
                NSPredicate(format: "label BEGINSWITH %@", "Progress 1/2")
            ).firstMatch
            XCTAssertFalse(status.exists)
            XCTAssertFalse(text("Checking the queue").exists)
            XCTAssertFalse(text("NO_REPLY").exists)
            let waiting = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            waiting.name = "silent-progress-\(appearance)"
            waiting.lifetime = .keepAlways
            add(waiting)
            app.terminate()

            // Reopen during a tool call after a steer. Only this turn expands.
            app.launchArguments = arguments + ["-open", "019d0000-0000-7000-8000-000000000087"]
            app.launch()
            XCTAssertTrue(text("Reading the archive").waitForExistence(timeout: 30))
            XCTAssertTrue(text("Checking files now").exists)
            XCTAssertTrue(text("Include the archive").exists)
            for line in ["Checking files now", "Include the archive", "Reading the archive"] {
                let row = text(line)
                XCTAssertTrue(row.isHittable, "Offscreen \(line) at \(row.frame) in \(appearance)")
            }
            XCTAssertFalse(text("Checking the queue").exists)
            XCTAssertFalse(text("NO_REPLY").exists)
            let active = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            active.name = "working-chat-\(appearance)"
            active.lifetime = .keepAlways
            add(active)
            app.terminate()
        }
    }
}
