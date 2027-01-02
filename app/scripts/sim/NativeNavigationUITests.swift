import Foundation
import XCTest

/// Run against the same loopback services as the default simulator suite.
@MainActor
final class NativeNavigationUITests: XCTestCase {
    private let initialChat = ["-open", "chat-demo-1"]

    private func launch() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        let base = ProcessInfo.processInfo.environment["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"
        app.launchArguments = ["-base", base, "-token", "mock", "-noNotifyPrompt", "YES",
                               "-hubScope", UUID().uuidString] + initialChat
        app.launch()
        waitForMessage("All checks passed and ready to ship", in: app)
        return app
    }

    private func waitForMessage(_ text: String, in app: XCUIApplication) {
        let message = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 30), "Missing transcript text: \(text)")
    }

    func testDraftRecoveryAndExpansion() {
        let app = launch()
        let field = app.textViews["composer-input"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8))
        let draft = (1...14).map { "Line \($0)" }.joined(separator: "\n")
        field.typeText(draft)
        let add = app.buttons["Add photos or files"].firstMatch
        add.tap()
        let expand = app.buttons["Expand Composer"].firstMatch
        XCTAssertTrue(expand.waitForExistence(timeout: 5))
        let collapsed = field.frame.height
        expand.tap()
        XCTAssertTrue(expand.waitForNonExistence(timeout: 5))
        XCTAssertGreaterThan(field.frame.height, collapsed)
        XCTAssertEqual(field.value as? String, draft)
        let menu = app.buttons["More Actions"].firstMatch
        let title = app.navigationBars["Release Checklist"].firstMatch
        let keyboard = app.keyboards.firstMatch
        let hasMenu = menu.exists && menu.isHittable
        XCTAssertTrue(keyboard.exists && (hasMenu || title.exists))
        let headerBottom = hasMenu ? menu.frame.maxY : title.frame.maxY
        XCTAssertGreaterThan(field.frame.minY, headerBottom, "Expanded text is behind the title bar")
        XCTAssertLessThan(field.frame.maxY, keyboard.frame.minY, "Expanded text is behind the keyboard")
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Expanded draft with keyboard"
        screenshot.lifetime = .keepAlways
        self.add(screenshot)
        app.terminate()
        app.launch()
        waitForMessage("All checks passed and ready to ship", in: app)
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        XCTAssertEqual(field.value as? String, draft)
        XCTAssertTrue(app.buttons["Send"].firstMatch.isEnabled)
    }

    func testNavigationLinksAndFind() throws {
        let app = launch()
        let menu = app.buttons["More Actions"].firstMatch
        if menu.exists && menu.isHittable {
            menu.tap()
        } else {
            app.buttons["Release Checklist"].firstMatch.press(forDuration: 0.8)
        }
        let find = app.buttons["Find in Chat"].firstMatch
        XCTAssertTrue(find.waitForExistence(timeout: 5))
        find.tap()
        let search = app.textFields["Find"].firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        let title = app.navigationBars["Release Checklist"].firstMatch
        let bottom = menu.exists && menu.isHittable ? menu.frame.maxY : title.frame.maxY
        XCTAssertGreaterThan(search.frame.minY, bottom, "Find must stay below the system bars")
        search.typeText("missingfixtureword")
        XCTAssertTrue(app.staticTexts["0"].firstMatch.waitForExistence(timeout: 5))
        let first = app.webViews.staticTexts.matching(NSPredicate(
            format: "label CONTAINS %@", "Summarize release checklist")).firstMatch
        XCTAssertTrue(first.exists)
        XCTAssertGreaterThan(first.frame.minY, search.frame.maxY, "Find covered the first message")
        app.buttons["Close Find"].firstMatch.tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        // XCUIApplication.open launches with the current launch arguments. Only
        // the initial screen needs the delayed -open command used by screenshots.
        app.terminate()
        XCTAssertTrue(app.launchArguments.suffix(initialChat.count).elementsEqual(initialChat))
        app.launchArguments.removeLast(initialChat.count)
        app.open(try XCTUnwrap(URL(string: "agentix://chat/chat-demo-2?msg=c2-1")))
        waitForMessage("Wide Markdown tables stay scrollable", in: app)
        app.open(try XCTUnwrap(URL(string: "agentix://settings/voice")))
        let shortcuts = app.buttons["Keyboard Shortcuts…"].firstMatch
        XCTAssertTrue(shortcuts.waitForExistence(timeout: 12))
        shortcuts.tap()
        XCTAssertTrue(app.navigationBars["Keyboard Shortcuts"].firstMatch.waitForExistence(timeout: 5))
    }
}
