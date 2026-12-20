import Foundation
import XCTest

/// Sidebar rows show only the chat title, and opening a chat
/// with a hardware keyboard puts the cursor in the composer so typing works without a tap.
@MainActor
final class SwarmSidebarFocusUITests: XCTestCase {
    func testSidebarTitleAndComposerFocus() throws {
        continueAfterFailure = false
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
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", ""]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 60))
        if !isPad {
            let chats = app.buttons["Chats"].firstMatch
            XCTAssertTrue(chats.waitForExistence(timeout: 10))
            chats.tap()
        }
        let row = app.sidebarRow("Fast Pipeline Swarm")
        XCTAssertTrue(row.waitForExistence(timeout: 12))
        let coordinatorLine = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Started ui-builder'")).firstMatch
        XCTAssertFalse(coordinatorLine.exists, "the sidebar should only show the chat title")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Verifying iPhone and iPad click flows'")).firstMatch.exists,
                       "sidebar must not show the worker's step")
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
        try shot("10-sidebar")

        row.tap()
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        try shot("11-opened")
        // typeText fails unless something has keyboard focus: with the simulator's hardware keyboard
        // the composer should already have it, without any tap.
        app.typeText("typed without a tap")
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        let composer = app.textViews["composer-input"].firstMatch
        XCTAssertEqual(composer.value as? String, "typed without a tap", "typed text should land in the composer")
        try shot("12-typed")

        // Selecting Everything in the sidebar focuses its own composer.
        if !isPad {
            let chats = app.buttons["Chats"].firstMatch
            XCTAssertTrue(chats.waitForExistence(timeout: 5))
            chats.tap()
        }
        let home = app.sidebarRow("Everything")
        XCTAssertTrue(home.waitForExistence(timeout: 8))
        home.tap()
        XCTAssertTrue(app.navigationBars.staticTexts["Everything"].firstMatch.waitForExistence(timeout: 5))
        app.typeText("home focus")
        XCTAssertEqual(composer.value as? String, "home focus", "typing should land in the Everything composer")
        try shot("13-everything")
    }

    /// With a hardware keyboard the cursor is in the composer without a tap: at launch on Everything,
    /// and after the command center closes.
    func testComposerKeyboardFocus() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? (UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")
        func shot(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-\(name).png"), options: .atomic)
        }
        func wait(_ s: Double) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", ""]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 60))
        let composer = app.textViews["composer-input"].firstMatch
        func composerHas(_ text: String) -> Bool {
            composer.waitForExistence(timeout: 4) && ((composer.value as? String) ?? "").contains(text)
        }
        wait(2)

        // Launch lands on Everything with the cursor in its composer.
        app.typeText("at launch")
        wait(0.6)
        XCTAssertTrue(composerHas("at launch"), "typing at launch should land in the composer")
        try shot("20-launch")

        // The command center closes (⌘P again): the cursor is back in the composer.
        app.typeKey("p", modifierFlags: .command)
        wait(1)
        app.typeKey("p", modifierFlags: .command)
        wait(1)
        app.typeText(" palette")
        wait(0.6)
        XCTAssertTrue(composerHas("at launch palette"), "after the command center closes, typing goes to the composer")
        try shot("21-palette-closed")
    }
}
