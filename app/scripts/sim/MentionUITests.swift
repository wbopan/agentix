import Foundation
import XCTest

/// The composer's @ menu in Everything against mock_swarmd's board: an agent of another
/// group found by its prefix and by its id, picked into the draft as its name.
@MainActor
final class MentionUITests: XCTestCase {
    func testMention() throws {
        let app = XCUIApplication()
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        func capture(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("mention-\(name).png"), options: .atomic)
        }
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        func row(_ text: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
        }

        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", "light", "-paneTabs", "", "-noNotifyPrompt", "YES"]
        app.launch()
        let field = app.textViews["composer-input"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 25), "the composer did not load")
        field.tap()
        wait(0.8)
        field.typeText("@sw")
        wait(1.5)
        try capture("01-prefix")
        XCTAssertTrue(row("Swipe Quote").exists, "@sw finds Swipe Quote by its prefix")
        XCTAssertFalse(row("README").exists, "no files in the @ menu")
        row("Swipe Quote").tap()
        wait(0.8)
        field.typeText("@project-lead")
        wait(1.5)
        try capture("02-id")
        XCTAssertTrue(row("Project maintenance").exists, "@project-lead finds Project by its id")
        try capture("03-draft")
    }
}
