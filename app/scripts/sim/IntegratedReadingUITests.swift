import Foundation
import XCTest

/// Exercises chat search with a renderer that reports match counts.
@MainActor
final class IntegratedReadingUITests: XCTestCase {
    func testFindInMemberFromTitle() {
        continueAfterFailure = false
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = pad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        let base = ProcessInfo.processInfo.environment["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"
        XCTAssertEqual(URL(string: base)?.host, "127.0.0.1")
        app.launchArguments = ["-base", base, "-token", "mock", "-noNotifyPrompt", "YES",
                               "-hubScope", UUID().uuidString, "-paneTabs", "", "-open", "coord-demo-1"]
        app.launch()
        let link = app.webViews.links["table-fixer"].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 30))
        XCTAssertTrue(app.webViews.staticTexts.matching(
            NSPredicate(format: "label CONTAINS 'Pipeline caching'")).firstMatch.exists)
        link.tap()
        let reply = app.webViews.staticTexts.matching(
            NSPredicate(format: "label CONTAINS 'Verified compact table'")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 25))
        let title = app.buttons["table-fixer"].firstMatch
        XCTAssertTrue(title.wait(for: \.isHittable, toEqual: true, timeout: 6))
        title.press(forDuration: 0.8)
        let find = app.buttons["Find in Chat"].firstMatch
        XCTAssertTrue(find.waitForExistence(timeout: 5))
        find.tap()
        let field = app.textFields["Find"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 6))
        XCTAssertGreaterThan(field.frame.minY, title.frame.maxY)
        // Only the primary transcript contains "caching". Only the member has "viewport".
        let term = "viewport"
        field.typeText(term)
        XCTAssertTrue(app.staticTexts["1/1"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(reply.isHittable)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Find in member chat"
        shot.lifetime = .keepAlways
        add(shot)
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: term.count) + "caching")
        XCTAssertEqual(field.value as? String, "caching")
        XCTAssertTrue(app.staticTexts["0"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Close Find"].firstMatch.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertTrue(title.isHittable)
        title.tap()
        let close = app.buttons["Close"].firstMatch
        let context = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Context '")).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 6) && close.isHittable)
        XCTAssertTrue(context.waitForExistence(timeout: 6) && context.isHittable)
        XCTAssertFalse(find.exists)
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 5))
        XCTAssertTrue(reply.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    func testFindEarlierAndLinkToOldReply() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        let chat = ["-open", "chat-long-1"]
        let base = ProcessInfo.processInfo.environment["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"
        XCTAssertEqual(URL(string: base)?.host, "127.0.0.1")
        app.launchArguments = ["-base", base, "-token", "mock",
                               "-noNotifyPrompt", "YES", "-hubScope", UUID().uuidString] + chat
        app.launch()
        func message(_ snippet: String) -> XCUIElement {
            app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", snippet)).firstMatch
        }
        func shot(_ label: String) {
            let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            capture.name = label
            capture.lifetime = .keepAlways
            add(capture)
        }
        let latest = message("Reply 44: verified")
        XCTAssertTrue(latest.waitForExistence(timeout: 30))
        let earlier = message("Reply 1: verified")
        XCTAssertFalse(earlier.exists, "The test needs an earlier page")
        func find() {
            let menu = app.buttons["More Actions"].firstMatch
            if menu.exists && menu.isHittable { menu.tap() }
            else {
                app.navigationBars["Long Transcript"].buttons["Long Transcript"].firstMatch.press(forDuration: 0.8)
            }
            let button = app.buttons["Find in Chat"].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            button.tap()
        }
        find()
        let field = app.textFields["Find"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 6))
        field.typeText("zzzz")
        XCTAssertTrue(app.staticTexts["0"].firstMatch.waitForExistence(timeout: 5))
        let button = app.buttons["Search Earlier"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 5) && button.isHittable)
        shot("Before older page")
        button.tap()
        XCTAssertTrue(earlier.waitForExistence(timeout: 15))
        XCTAssertTrue(button.waitForNonExistence(timeout: 8))
        XCTAssertEqual(field.value as? String, "zzzz")
        XCTAssertTrue(app.staticTexts["0"].firstMatch.exists)
        shot("Rechecked after page prepend")
        let close = app.buttons["Close Find"].firstMatch
        close.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        find()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText("Reply 1:")
        XCTAssertTrue(app.staticTexts["1/1"].firstMatch.waitForExistence(timeout: 6))
        XCTAssertTrue(earlier.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertFalse(latest.isHittable)
        shot("Landed on earlier message")
        app.terminate()
        app.launchArguments.removeLast(chat.count)
        app.open(try XCTUnwrap(URL(string: "agentix://chat/chat-long-1?msg=lg-a-0")))
        XCTAssertTrue(earlier.waitForExistence(timeout: 38))
        XCTAssertTrue(earlier.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertFalse(latest.isHittable)
        shot("Cold message target")
    }
}
