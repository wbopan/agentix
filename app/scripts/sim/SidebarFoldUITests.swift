import Foundation
import XCTest

/// What folds in the pure-pin chat list: no Pinned/Recent/Archived sections; a top-level host with
/// pinned children folds them all from its row's trailing chevron without opening the chat, and
/// folded hosts show only the chevron (no floating child rows). Each toggle touches
/// `/tmp/sidebar-fold-mark-<step>` so a recording of the run can be cut at it.
@MainActor
final class SidebarFoldUITests: XCTestCase {
    func testFoldWorkers() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? (UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")
        let appearance = env["SIM_APPEARANCE"] ?? "dark"
        func shot(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-\(appearance)-\(name).png"), options: .atomic)
        }
        func mark(_ step: String) {
            FileManager.default.createFile(atPath: "/tmp/sidebar-fold-mark-\(step)", contents: Data())
        }
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
                               "-appearance", appearance, "-paneTabs", ""]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))
        if !isPad {
            let chats = app.buttons["Chats"].firstMatch
            if chats.waitForExistence(timeout: 5) { chats.tap() }
        }
        let settle = { RunLoop.current.run(until: Date().addingTimeInterval(1.5)) }
        settle()
        func row(_ name: String) -> XCUIElement {
            app.sidebarRow(name)
        }

        // Pure pin list: no Pinned, Recent, or Archived section headers.
        XCTAssertFalse(app.buttons["Pinned"].exists, "Pinned header should not exist")
        XCTAssertFalse(app.buttons["Recent"].exists, "Recent header should not exist")
        XCTAssertFalse(app.buttons["Archived"].exists, "Archived header should not exist")

        // Start open whatever an earlier run left.
        if app.buttons["Expand pinned chats"].firstMatch.exists {
            app.buttons["Expand pinned chats"].firstMatch.tap(); settle()
        }
        let child = row("ui-builder")
        XCTAssertTrue(child.waitForExistence(timeout: 10), "the pinned child shows while open")
        try shot("1-open")

        let fold = app.buttons["Fold pinned chats"].firstMatch
        XCTAssertTrue(fold.waitForExistence(timeout: 5), "no fold chevron on the host row")
        mark("fold")
        fold.tap()
        settle()
        XCTAssertFalse(child.exists, "the pinned child still shows after folding")
        let expand = app.buttons["Expand pinned chats"].firstMatch
        XCTAssertTrue(expand.exists, "the chevron did not flip")
        // Folding only folds: the drawer is still up, no chat opened over it.
        XCTAssertTrue(row("Release Checklist").exists, "folding opened the chat")
        try shot("2-folded")

        mark("unfold")
        expand.tap()
        settle()
        XCTAssertTrue(child.waitForExistence(timeout: 3), "the pinned child did not come back")
        XCTAssertTrue(app.buttons["Fold pinned chats"].firstMatch.exists, "the chevron did not come back")
        try shot("4-reopened")
        mark("done")
    }
}
