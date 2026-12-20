import Foundation
import XCTest

/// The sidebar's grey selection follows every pick: a chat, another chat, a pinned worker, and
/// back to the coordinator. Screenshots show each step.
@MainActor
final class SwarmSidebarSelectionUITests: XCTestCase {
    func testSelectionFollowsPicks() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? (UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")
        func shot(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-\(name).png"), options: .atomic)
        }
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
                               "-appearance", env["SIM_APPEARANCE"] ?? "dark", "-paneTabs", ""]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))
        func showList() {
            guard !isPad else { return }
            let chats = app.buttons["Chats"].firstMatch
            if chats.waitForExistence(timeout: 5) { chats.tap() }
            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        }
        func pick(_ title: String, _ name: String) throws {
            let row = app.sidebarRow(title)
            XCTAssertTrue(row.waitForExistence(timeout: 10), "missing row \(title)")
            row.tap()
            RunLoop.current.run(until: Date().addingTimeInterval(2.5))
            showList()
            try shot(name)
        }
        showList()
        try pick("Release Checklist", "20-release")
        try pick("Table Layout Notes", "21-table")
        try pick("ui-builder", "22-pinned-worker")
        try pick("Fast Pipeline Swarm", "23-coordinator")
    }
}
