import XCTest

@MainActor
final class DrawerSelectionUITests: XCTestCase {
    func testSelectAfterExpandingPinnedChats() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone)
        continueAfterFailure = false
        let app = XCUIApplication()
        let base = ProcessInfo.processInfo.environment["SIM_BASE_URL"] ?? "http://127.0.0.1:41182"
        XCTAssertEqual(URL(string: base)?.host, "127.0.0.1")
        app.launchArguments = ["-base", base, "-token", "mock", "-noNotifyPrompt", "YES",
                               "-hubScope", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))

        let host = "Fast Pipeline Swarm"
        let child = "ui-builder"
        func openDrawer() {
            app.buttons["Chats"].firstMatch.tap()
            XCTAssertTrue(app.sidebarRow(host).waitForExistence(timeout: 5))
        }
        func select(_ title: String) {
            let row = app.sidebarRow(title)
            XCTAssertTrue(row.waitForExistence(timeout: 5), "Sidebar row \(title) did not appear")
            row.tap()
            let bar = app.navigationBars[title]
            XCTAssertTrue(bar.waitForExistence(timeout: 5),
                          "Selecting \(title) did not switch the main chat")
            // The new chat can be accessible while it is still displaced by the drawer.
            XCTAssertTrue(bar.wait(for: \.frame.minX, toEqual: app.frame.minX, timeout: 3),
                          "Selecting \(title) left the chat offscreen at \(bar.frame)")
        }

        for i in 0..<6 {
            openDrawer()
            let fold = app.buttons["Fold pinned chats"].firstMatch
            if fold.waitForExistence(timeout: 2) { fold.tap() }
            let expand = app.buttons["Expand pinned chats"].firstMatch
            XCTAssertTrue(expand.waitForExistence(timeout: 3))
            expand.tap()
            select(i.isMultiple(of: 2) ? host : child)
            openDrawer()
            select("Everything")
        }
    }
}
