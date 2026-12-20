import Foundation
import XCTest

/// Long press on a chat link shows the system link menu; a conversation:// link opens its worker.
@MainActor
final class SwarmLinkMenuUITests: XCTestCase {
    func testLinkMenu() throws {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? (UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")
        func capture(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-\(name).png"), options: .atomic)
        }
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-open", "coord-demo-1"]
        app.launch()

        let link = app.webViews.links["Pipeline Dashboard"].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 20), "Dashboard link missing")
        let worker = app.webViews.links["table-fixer"].firstMatch
        XCTAssertTrue(worker.waitForExistence(timeout: 5), "conversation:// link did not render as the worker")
        try capture("link-01-chat")

        // The chat opens with the keyboard up and the link under the header: bring it to mid-screen.
        let web = app.webViews.firstMatch
        for _ in 0..<4 where link.frame.minY < 200 {
            web.swipeDown()
            RunLoop.current.run(until: Date().addingTimeInterval(1))
        }
        try capture("link-01b-visible")
        link.press(forDuration: 1.2)
        let copy = app.buttons["Copy Link"].firstMatch
        let found = copy.waitForExistence(timeout: 5)
        try capture("link-02-menu")
        XCTAssertTrue(found, "Link menu did not show Copy Link")
        XCTAssertTrue(app.buttons["Open in Browser"].firstMatch.exists, "Link menu lacks Open in Browser")
        copy.tap()
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        print("link-menu pasteboard:", UIPasteboard.general.string ?? "nil")

        worker.tap()
        RunLoop.current.run(until: Date().addingTimeInterval(2.5))
        try capture("link-03-worker")
    }
}
