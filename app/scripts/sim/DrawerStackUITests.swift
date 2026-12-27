import Foundation
import XCTest

/// iPhone right drawer as a standard hierarchical companion pane (`Overview` root + `<` Back):
/// - Swiping right from the left edge on any subpage (worker, web, Overview) slides directly back
///   to the main chat in one step, preserving the active subpage.
/// - Swiping left from the right edge of the main chat returns directly to that same active subpage.
/// - Tapping the top-left `<` button inside a subpage returns cleanly to Overview (no tab switcher).
@MainActor
final class DrawerStackUITests: XCTestCase {
    private func wait(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    private func shot(_ name: String) {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        let prefix = env["SIM_PREFIX"] ?? "sim"
        try? XCUIScreen.main.screenshot().pngRepresentation
            .write(to: dir.appendingPathComponent("\(prefix)-stack-\(name).png"))
    }

    private func swipeFromLeftEdge(_ app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
        wait(1)
    }

    private func swipeFromRightEdge(_ app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.99, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
        wait(1)
    }

    func testDrawerStack() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES", "-paneTabs", "", "-paneTabStrips", ""]
        app.launch()
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))

        let chats = app.buttons["Chats"].firstMatch
        XCTAssertTrue(chats.waitForExistence(timeout: 10))
        chats.tap()
        let row = app.sidebarRow("Fast Pipeline Swarm")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        wait(3)

        let show = app.buttons["Show Right Pane"].firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 6))
        show.tap()
        let overview = app.staticTexts["Overview"].firstMatch
        XCTAssertTrue(overview.waitForExistence(timeout: 5), "drawer did not open on the Overview")
        shot("1-overview")

        // Worker: opened from Overview -> left-edge swipe returns directly to main chat (NOT Overview),
        // and right-edge swipe returns directly back to the same worker tab.
        let allAgents = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Agents '")).firstMatch
        if allAgents.waitForExistence(timeout: 3) { allAgents.tap(); wait(1) }
        let agents = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ui-builder' OR label BEGINSWITH 'table-fixer'"))
        let agent = agents.element(boundBy: max(0, agents.count - 2))
        XCTAssertTrue(agent.waitForExistence(timeout: 6), "worker row missing")
        try? app.debugDescription.write(to: dir.appendingPathComponent("overview-tree.txt"), atomically: true, encoding: .utf8)
        agent.tap()
        let back = app.buttons["Back to Overview"].firstMatch
        if !back.waitForExistence(timeout: 5) {
            try? app.debugDescription.write(to: dir.appendingPathComponent("after-tap-tree.txt"), atomically: true, encoding: .utf8)
            shot("2-after-tap")
        }
        XCTAssertTrue(back.exists, "worker page not opened")
        XCTAssertFalse(app.buttons["1 Open Tab"].firstMatch.exists, "retired tab switcher should not appear")
        wait(3)
        shot("2-worker")

        // Left-edge swipe from worker subpage must slide directly back to main chat.
        swipeFromLeftEdge(app)
        XCTAssertTrue(show.waitForExistence(timeout: 4), "left-edge swipe from worker subpage did not return directly to main chat")
        shot("3-back-to-chat")

        // Right-edge swipe from main chat must return directly to the same worker subpage.
        swipeFromRightEdge(app)
        XCTAssertTrue(back.waitForExistence(timeout: 4), "right-edge swipe did not return directly to the active worker subpage")
        shot("3b-returned-to-worker")

        // Back button tap returns to Overview; tapping the same worker again opens cleanly.
        back.tap()
        wait(1)
        XCTAssertTrue(app.buttons["Back to Chat"].firstMatch.waitForExistence(timeout: 4), "Back tap did not return to Overview")
        agent.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 5), "re-tapping worker did not switch back to it")
        XCTAssertFalse(app.buttons["1 Open Tab"].firstMatch.exists, "retired tab switcher should not appear")
        back.tap()
        wait(1)

        // Web page from the + menu: left-edge swipe returns directly to main chat, right-edge swipe returns to the web page.
        let add = app.buttons["Add"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        add.tap()
        let newPage = app.buttons["New Web Page"].firstMatch
        XCTAssertTrue(newPage.waitForExistence(timeout: 4))
        newPage.tap()
        XCTAssertTrue(app.buttons["Previous Page"].firstMatch.waitForExistence(timeout: 5), "web page not opened in drawer")
        wait(1)
        shot("4-web")
        swipeFromLeftEdge(app)
        XCTAssertTrue(show.waitForExistence(timeout: 4), "left-edge swipe on web page did not return directly to main chat")
        shot("5-web-to-chat")
        swipeFromRightEdge(app)
        XCTAssertTrue(app.buttons["Previous Page"].firstMatch.waitForExistence(timeout: 4), "right-edge swipe did not return to web page tab")
        shot("6-returned-to-web")
        swipeFromLeftEdge(app)
        XCTAssertTrue(show.waitForExistence(timeout: 4))

        // A worker link in the chat: opens in the right drawer; `<` must return to Overview
        // (never deadlocking on main chat), while left-edge swipe returns directly to main chat.
        let link = app.webViews.links["table-fixer"].firstMatch
        if link.waitForExistence(timeout: 4) {
            link.tap()
            wait(4)
            shot("7-worker-over-chat")
            let backBtn = app.buttons["Back to Overview"].firstMatch
            XCTAssertTrue(backBtn.waitForExistence(timeout: 4), "worker opened from chat must show Back to Overview")
            backBtn.tap()
            wait(1)
            XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 4),
                          "Back tap on worker opened directly from chat must reach Overview")
            swipeFromLeftEdge(app)
            XCTAssertTrue(show.waitForExistence(timeout: 4), "edge swipe on Overview did not return to chat")
        }
    }

    /// Regression check: sending a message to a member in the iPhone right drawer triggers a
    /// session recycle; Back button returns cleanly to Overview without bouncing back onto the
    /// recycled member, tab count stays deduplicated at 1, and left-edge swipe slides directly to main chat.
    func testRecycledMemberBackUnstuck() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES", "-paneTabs", "", "-paneTabStrips", ""]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))

        let chats = app.buttons["Chats"].firstMatch
        XCTAssertTrue(chats.waitForExistence(timeout: 10))
        chats.tap()
        let row = app.sidebarRow("Fast Pipeline Swarm")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        wait(2.5)

        let show = app.buttons["Show Right Pane"].firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 6))
        show.tap()
        XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 5), "drawer did not open on Overview")

        let allAgents = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Agents '")).firstMatch
        if allAgents.waitForExistence(timeout: 3), allAgents.isHittable { allAgents.tap(); wait(1) }
        // `table-fixer` is unpinned (never in the offscreen sidebar) and idle like a recycled peer.
        let workerCandidates = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'table-fixer'"))
        XCTAssertTrue(workerCandidates.firstMatch.waitForExistence(timeout: 8), "table-fixer row missing")
        let agent = workerCandidates.allElementsBoundByIndex.first(where: \.isHittable) ?? workerCandidates.firstMatch
        agent.tap()
        let backToOverview = app.buttons["Back to Overview"].firstMatch
        XCTAssertTrue(backToOverview.waitForExistence(timeout: 5), "worker page not pushed over Overview")
        wait(2.5)

        // Trigger a session recycle on the open member via the composer send path.
        let baseURL = env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"
        let composerQuery = app.textViews.matching(identifier: "composer-input")
        XCTAssertTrue(composerQuery.firstMatch.waitForExistence(timeout: 8), "member composer missing")
        let composer = composerQuery.allElementsBoundByIndex.first(where: { $0.isHittable && $0.frame.width > 0 && $0.frame.minX >= 0 })
            ?? composerQuery.element(boundBy: max(0, composerQuery.count - 1))
        composer.tap()
        wait(0.5)
        composer.typeText("__recycle__")
        let sendQuery = app.buttons.matching(identifier: "Send")
        let send = sendQuery.allElementsBoundByIndex.first(where: \.isHittable) ?? app.buttons["Send"].firstMatch
        XCTAssertTrue(send.waitForExistence(timeout: 5), "Send button missing")
        send.tap()
        wait(2.5)

        // Confirm the mock server actually recycled the member session into a fresh ID.
        if let url = URL(string: "\(baseURL)/v1/sessions"),
           let data = try? Data(contentsOf: url),
           let text = String(data: data, encoding: .utf8) {
            XCTAssertTrue(text.contains("-r1"), "expected mock server to recycle the member session")
        }

        // After recycle, Back label must still be "Back to Overview" (stack depth 1, not 2).
        XCTAssertTrue(backToOverview.waitForExistence(timeout: 4),
                      "recycled member pushed a duplicate onto phoneStack instead of replacing in place")
        XCTAssertFalse(app.buttons["1 Open Tab"].firstMatch.exists,
                       "retired tab switcher should not appear after recycle")

        // Left-edge swipe from recycled member slides directly back to main chat; right-edge swipe returns to it.
        swipeFromLeftEdge(app)
        XCTAssertTrue(show.waitForExistence(timeout: 4),
                      "left-edge swipe after member recycle did not return directly to main chat")
        swipeFromRightEdge(app)
        XCTAssertTrue(backToOverview.waitForExistence(timeout: 4),
                      "right-edge swipe did not return to recycled member tab")

        // Back button tap returns cleanly to Overview without bouncing back.
        backToOverview.tap()
        wait(1.0)
        XCTAssertTrue(app.buttons["Back to Chat"].firstMatch.waitForExistence(timeout: 4),
                      "Back tap on recycled member did not return to Overview")
        XCTAssertTrue(app.staticTexts["Overview"].firstMatch.exists,
                      "Overview not visible after Back tap on recycled member")
    }

    /// Standard hierarchical iPhone right drawer verification (no tab switcher):
    /// - Overview shows `[ < ] Overview [ + ]` with no Open Tab switcher button
    /// - Opening member, artifact, and web pages shows clean `<` Back to Overview + single trailing action
    /// - Swiping right from any subpage still slides directly back to main chat and preserves the subpage.
    func testHierarchicalRightDrawer() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = [
            "-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180",
            "-token", "mock",
            "-noNotifyPrompt", "YES",
            "-paneTabs", "",
            "-paneTabStrips", "",
        ]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))

        let chats = app.buttons["Chats"].firstMatch
        XCTAssertTrue(chats.waitForExistence(timeout: 10))
        chats.tap()
        let row = app.sidebarRow("Fast Pipeline Swarm")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        wait(2.5)

        let show = app.buttons["Show Right Pane"].firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 6))
        show.tap()
        XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 5))
        wait(1.0)
        XCTAssertTrue(app.buttons["Add"].firstMatch.exists)
        XCTAssertFalse(app.buttons["1 Open Tab"].firstMatch.exists)
        shot("h-1-overview")

        // Open a peer worker -> `<` Back to Overview + single Hide Right Pane button (no tab switcher).
        let workerCandidates = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ui-builder' OR label BEGINSWITH 'table-fixer'"))
        XCTAssertTrue(workerCandidates.firstMatch.waitForExistence(timeout: 8))
        let agent = workerCandidates.allElementsBoundByIndex.first(where: \.isHittable) ?? workerCandidates.firstMatch
        agent.tap()
        XCTAssertTrue(app.buttons["Back to Overview"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["1 Open Tab"].firstMatch.exists)
        wait(1.5)
        shot("h-2-member")

        // Back to Overview -> centered Overview, Add button, zero tab switcher.
        app.buttons["Back to Overview"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Add"].firstMatch.waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["1 Open Tab"].firstMatch.exists)
        wait(0.8)
        shot("h-3-back-overview")

        // Switch to Files tab and open an artifact if present.
        let filesTab = app.buttons["Files"].firstMatch
        if filesTab.waitForExistence(timeout: 3) {
            filesTab.tap()
            wait(0.8)
            shot("h-4-files")
            let artifactBtn = app.buttons.matching(NSPredicate(format: "label CONTAINS 'plan.md'")).firstMatch
            if artifactBtn.waitForExistence(timeout: 4) {
                artifactBtn.tap()
                wait(1.5)
                shot("h-5-artifact")
                swipeFromLeftEdge(app)
                XCTAssertTrue(show.waitForExistence(timeout: 4), "left-edge swipe from artifact did not return directly to main chat")
                swipeFromRightEdge(app)
                XCTAssertTrue(app.buttons["Reload"].firstMatch.waitForExistence(timeout: 4), "right-edge swipe did not return directly to artifact")
                app.buttons["Back"].firstMatch.tap()
                wait(0.8)
            }
        }
    }
}
