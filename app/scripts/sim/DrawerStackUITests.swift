import Foundation
import XCTest

/// iPhone right drawer as a push stack: Overview → page slides in; Back or a left-edge swipe pops
/// to the Overview; a swipe on the Overview goes back to the chat. Web pages pop the same way.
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

    func testDrawerStack() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES", "-paneTabs", ""]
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

        // Worker: pushed, then popped with a left-edge swipe.
        let allAgents = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Agents '")).firstMatch
        if allAgents.waitForExistence(timeout: 3) { allAgents.tap(); wait(1) }
        // The Overview's ui-builder row: the chat list (off screen, still in the tree) and the map come first.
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
        XCTAssertTrue(back.exists, "worker page not pushed")
        wait(5)
        try? app.debugDescription.write(to: dir.appendingPathComponent("worker-tree.txt"), atomically: true, encoding: .utf8)
        shot("2-worker")
        back.tap()
        wait(1.5)
        agent.tap()
        wait(4)
        try? app.debugDescription.write(to: dir.appendingPathComponent("worker-tree-again.txt"), atomically: true, encoding: .utf8)
        shot("2b-worker-again")
        swipeFromLeftEdge(app)
        XCTAssertTrue(app.buttons["Back to Chat"].firstMatch.waitForExistence(timeout: 4), "edge swipe did not pop to the Overview")
        XCTAssertTrue(app.buttons["Hide Right Pane"].firstMatch.exists, "edge swipe closed the drawer instead of popping")
        shot("3-popped")

        // Worker again, popped with Back.
        agent.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        wait(0.8)
        back.tap()
        wait(1)
        XCTAssertTrue(app.buttons["Back to Chat"].firstMatch.waitForExistence(timeout: 4), "Back did not pop to the Overview")

        // Web page from the + menu: pushed, then popped from the left edge.
        let add = app.buttons["Add"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        add.tap()
        let newPage = app.buttons["New Web Page"].firstMatch
        XCTAssertTrue(newPage.waitForExistence(timeout: 4))
        newPage.tap()
        XCTAssertTrue(app.buttons["Previous Page"].firstMatch.waitForExistence(timeout: 5), "web page not pushed in the drawer")
        wait(1)
        shot("4-web")
        swipeFromLeftEdge(app)
        XCTAssertTrue(app.buttons["Back to Chat"].firstMatch.waitForExistence(timeout: 4), "edge swipe on the web page did not pop")
        shot("5-web-popped")

        // Overview: swipe back to the chat.
        swipeFromLeftEdge(app)
        XCTAssertTrue(show.waitForExistence(timeout: 4), "swipe on the Overview did not return to the chat")
        shot("6-chat")

        // A worker link in the chat: its page slides in over the chat; Back returns to the chat.
        let link = app.webViews.links["table-fixer"].firstMatch
        if link.waitForExistence(timeout: 4) {
            link.tap()
            wait(5)
            try? app.debugDescription.write(to: dir.appendingPathComponent("worker-tree-2.txt"), atomically: true, encoding: .utf8)
            shot("7-worker-over-chat")
            let backToChat = app.buttons["Back to Chat"].firstMatch
            XCTAssertTrue(backToChat.waitForExistence(timeout: 4), "worker opened from the chat has no Back to Chat")
            backToChat.tap()
            XCTAssertTrue(show.waitForExistence(timeout: 4), "Back on a page opened from the chat did not return to the chat")
        }
    }
}
