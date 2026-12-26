import Foundation
import XCTest

/// iPhone right drawer as a browser-like companion pane:
/// - Swiping right from the left edge on any tab (worker, web, Overview) slides directly back to
///   the main chat in one step, preserving the active tab.
/// - Swiping left from the right edge of the main chat returns directly to that same active tab.
/// - Re-opening an already-open session switches to its existing tab without creating duplicates.
/// - Tapping the top-left `<` button inside a subpage still returns cleanly to Overview.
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
        let oneTab = app.buttons["1 Open Tab"].firstMatch
        XCTAssertTrue(oneTab.waitForExistence(timeout: 4), "expected 1 Open Tab after opening worker")
        wait(3)
        shot("2-worker")

        // Left-edge swipe from worker tab must slide directly back to main chat.
        swipeFromLeftEdge(app)
        XCTAssertTrue(show.waitForExistence(timeout: 4), "left-edge swipe from worker tab did not return directly to main chat")
        shot("3-back-to-chat")

        // Right-edge swipe from main chat must return directly to the same worker tab (still 1 Open Tab).
        swipeFromRightEdge(app)
        XCTAssertTrue(back.waitForExistence(timeout: 4), "right-edge swipe did not return directly to the active worker tab")
        XCTAssertTrue(oneTab.exists, "active worker tab count changed unexpectedly")
        shot("3b-returned-to-worker")

        // Back button tap returns to Overview; tapping the same worker again must reuse the existing tab (still 1 Open Tab).
        back.tap()
        wait(1)
        XCTAssertTrue(app.buttons["Back to Chat"].firstMatch.waitForExistence(timeout: 4), "Back tap did not return to Overview")
        agent.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 5), "re-tapping worker did not switch back to it")
        XCTAssertTrue(oneTab.waitForExistence(timeout: 4), "re-opening the same worker created a duplicate tab")
        XCTAssertFalse(app.buttons["2 Open Tabs"].firstMatch.exists, "duplicate tab created for the same worker")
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

        // A worker link in the chat: opens in the right drawer; Back returns to the chat.
        let link = app.webViews.links["table-fixer"].firstMatch
        if link.waitForExistence(timeout: 4) {
            link.tap()
            wait(4)
            shot("7-worker-over-chat")
            let backBtn = app.buttons["Back to Chat"].firstMatch.exists
                ? app.buttons["Back to Chat"].firstMatch
                : app.buttons["Back to Overview"].firstMatch
            XCTAssertTrue(backBtn.waitForExistence(timeout: 4), "worker opened from chat missing Back button")
            swipeFromLeftEdge(app)
            XCTAssertTrue(show.waitForExistence(timeout: 4), "edge swipe on worker opened from chat did not return to chat")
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

        // After recycle, Back label must still be "Back to Overview" (stack depth 1, not 2)
        // and open tab count must remain deduplicated at 1.
        XCTAssertTrue(backToOverview.waitForExistence(timeout: 4),
                      "recycled member pushed a duplicate onto phoneStack instead of replacing in place")
        XCTAssertTrue(app.buttons["1 Open Tab"].firstMatch.waitForExistence(timeout: 4),
                      "recycled member duplicated its tab instead of updating in place")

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

    /// Proposal B single-row Safari tab switcher verification:
    /// - 0 tabs on Overview hides `[N]` and keeps `[ < ] Overview [ + ]`
    /// - Opening member, artifact, and web pages shows `[ op | N ]` on one 50pt row
    /// - Tapping `[N]` opens the floating Liquid Glass dropdown with Overview, open tabs,
    ///   per-row `×` close (keeping dropdown open while tabs remain), and `Close All`.
    func testSingleRowTabSwitcher() throws {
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
        // 0 tabs: Add exists, no Open Tab switcher button yet.
        XCTAssertTrue(app.buttons["Add"].firstMatch.exists)
        XCTAssertFalse(app.buttons["1 Open Tab"].firstMatch.exists)
        shot("b-1-overview-0tabs")

        // Open a peer worker -> 1 Open Tab.
        let workerCandidates = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ui-builder' OR label BEGINSWITH 'table-fixer'"))
        XCTAssertTrue(workerCandidates.firstMatch.waitForExistence(timeout: 8))
        let agent = workerCandidates.allElementsBoundByIndex.first(where: \.isHittable) ?? workerCandidates.firstMatch
        agent.tap()
        let oneTab = app.buttons["1 Open Tab"].firstMatch
        XCTAssertTrue(oneTab.waitForExistence(timeout: 5), "1 Open Tab switcher button missing on member page")
        wait(1.5)
        shot("b-2-member-1tab")

        // Back to Overview -> still shows [ + | 1 ] while Overview stays centered.
        app.buttons["Back to Overview"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(oneTab.waitForExistence(timeout: 4), "1 Open Tab switcher button missing on Overview")
        wait(0.8)
        shot("b-3-overview-1tab")

        // Open an artifact from Overview deliverables -> 2 Open Tabs; left-edge swipe returns
        // directly to main chat and right-edge swipe returns directly to the artifact tab.
        let artifactBtn = app.buttons.matching(NSPredicate(format: "label CONTAINS 'plan.md'")).firstMatch
        if artifactBtn.waitForExistence(timeout: 4) {
            artifactBtn.tap()
            wait(1.5)
            shot("b-4-artifact-2tabs")
            swipeFromLeftEdge(app)
            XCTAssertTrue(show.waitForExistence(timeout: 4), "left-edge swipe from artifact tab did not return directly to main chat")
            swipeFromRightEdge(app)
            XCTAssertTrue(app.buttons["Reload"].firstMatch.waitForExistence(timeout: 4), "right-edge swipe did not return directly to artifact tab")
        }

        // Open dropdown -> tap New Web Page -> URL edit expands full-width, then cancel URL edit to verify [ ••• | N ].
        let tabsBtn = app.buttons.matching(NSPredicate(format: "label ENDSWITH 'Open Tab' OR label ENDSWITH 'Open Tabs'")).firstMatch
        XCTAssertTrue(tabsBtn.waitForExistence(timeout: 5))
        tabsBtn.tap()
        let newWeb = app.buttons["New Web Page"].firstMatch
        XCTAssertTrue(newWeb.waitForExistence(timeout: 4), "Tab dropdown did not show New Web Page")
        wait(0.6)
        shot("b-5-dropdown-open")
        newWeb.tap()
        wait(1.0)
        shot("b-6-web-editing")

        // Dismiss URL editing to reveal resting address bar + [ ••• | N ].
        let cancelBtn = app.buttons["Cancel"].firstMatch
        if cancelBtn.waitForExistence(timeout: 3) {
            cancelBtn.tap()
            wait(0.8)
        }
        XCTAssertTrue(tabsBtn.waitForExistence(timeout: 5), "Tab switcher did not reappear after cancelling URL edit")
        let countBeforeDupBlank = tabsBtn.label
        shot("b-7-web-resting")

        // Tapping bottom-bar New Web Page while a blank page already exists must reuse it (no duplicate blank tab).
        let bottomNewWeb = app.buttons["New Web Page"].firstMatch
        if bottomNewWeb.waitForExistence(timeout: 3) {
            bottomNewWeb.tap()
            wait(0.6)
            if cancelBtn.waitForExistence(timeout: 2) {
                cancelBtn.tap()
                wait(0.6)
            }
            XCTAssertEqual(tabsBtn.label, countBeforeDupBlank, "tapping New Web Page created a duplicate blank tab")
        }

        // Open dropdown on Web page, close one tab via per-row ×, then Close All.
        tabsBtn.tap()
        let closeAll = app.buttons["Close All"].firstMatch
        XCTAssertTrue(closeAll.waitForExistence(timeout: 4), "Close All missing with multiple tabs")
        wait(0.6)
        shot("b-8-web-dropdown")

        let closeRow = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Close ' AND label != 'Close All'")).firstMatch
        XCTAssertTrue(closeRow.waitForExistence(timeout: 4), "Per-row close button missing")
        closeRow.tap()
        wait(0.8)
        shot("b-9-after-row-close")

        if closeAll.exists {
            closeAll.tap()
        } else {
            let lastClose = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Close ' AND label != 'Close All'")).firstMatch
            if lastClose.exists { lastClose.tap() }
        }
        wait(0.8)
        XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 4), "Close All did not return to Overview")
        XCTAssertFalse(tabsBtn.exists, "Tab switcher button remained visible with 0 open tabs")
        shot("b-10-after-close-all")
    }
}
