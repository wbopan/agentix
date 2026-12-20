import XCTest

@MainActor
extension XCUIApplication {
    func sidebarRow(_ title: String) -> XCUIElement {
        cells.containing(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
    }

    func openCoordinator() {
        if UIDevice.current.userInterfaceIdiom != .pad {
            let chats = buttons["Chats"].firstMatch
            XCTAssertTrue(chats.waitForExistence(timeout: 10))
            chats.tap()
        }
        let row = sidebarRow("Fast Pipeline Swarm")
        XCTAssertTrue(row.waitForExistence(timeout: 10) && row.isHittable)
        row.tap()
    }
}

@MainActor
final class SwarmSmokeUITests: XCTestCase {
    private func capture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testSmokeFlow() {
        continueAfterFailure = false
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = pad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        let base = ProcessInfo.processInfo.environment["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"
        app.launchArguments = ["-base", base, "-token", "mock", "-noNotifyPrompt", "YES"]
        app.launch()
        XCTAssertTrue(app.navigationBars.staticTexts["Everything"].firstMatch.waitForExistence(timeout: 25))
        XCTAssertTrue(app.textViews["composer-input"].firstMatch.waitForExistence(timeout: 10))
        capture("everything")
        app.openCoordinator()
        let link = app.webViews.links["Pipeline Dashboard"].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 15))
        capture("coordinator")
        if !pad { app.buttons["Show Right Pane"].firstMatch.tap() }
        let peer = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ui-builder'")).firstMatch
        XCTAssertTrue(peer.waitForExistence(timeout: 10))
        capture("overview")
        peer.tap()
        let report = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS 'zero clipping'")).firstMatch
        XCTAssertTrue(report.waitForExistence(timeout: 15))
        capture("worker")
        if !pad {
            app.buttons["Back to Overview"].firstMatch.tap()
            app.buttons["Back to Chat"].firstMatch.tap()
        }
        for _ in 0..<4 where !link.isHittable { app.webViews.firstMatch.swipeDown() }
        XCTAssertTrue(link.isHittable)
        link.tap()
        let dashboard = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Local Warm Build'")).firstMatch
        XCTAssertTrue(dashboard.waitForExistence(timeout: 30))
        capture("dashboard")
    }
}
