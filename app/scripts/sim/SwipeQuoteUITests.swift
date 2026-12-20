import Foundation
import XCTest

/// Swipe to quote with real touches in the web view: a short drag left quotes nothing, a long one
/// adds the block to the composer once, a table that can still scroll keeps the swipe, a vertical
/// swipe scrolls. Screenshots go to SIM_SHOT_DIR.
@MainActor
final class SwipeQuoteUITests: XCTestCase {
    func testSwipeQuote() throws {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? (UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")
        func capture(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-swipe-\(name).png"), options: .atomic)
        }
        func settle(_ s: Double = 0.8) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-open", "coord-demo-1"]
        app.launch()

        // A side pane can hold a second web view (a pane restored on iPad); use the one on screen.
        let para = app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Pipeline caching is live'")).firstMatch
        XCTAssertTrue(para.waitForExistence(timeout: 45), "the reply did not render")
        let web = app.webViews.allElementsBoundByIndex.first { $0.isHittable } ?? app.webViews.firstMatch
        let keyboardBefore = app.keyboards.firstMatch.exists
        for _ in 0..<4 where para.frame.minY < 220 {
            web.swipeDown()
            settle(1)
        }
        try capture("01-chat")
        print("swipe-quote keyboard before:", keyboardBefore)
        let composer = app.textViews["composer-input"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 5), "composer missing")
        func draft() -> String { (composer.value as? String) ?? "" }
        func count(_ s: String, in t: String) -> Int { t.components(separatedBy: s).count - 1 }
        func dragLeft(_ el: XCUIElement, by dx: CGFloat) {
            let f = el.frame
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let start = origin.withOffset(CGVector(dx: min(f.midX, f.maxX - 30), dy: f.midY))
            let end = origin.withOffset(CGVector(dx: min(f.midX, f.maxX - 30) - dx, dy: f.midY + 2))
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.05)
            settle()
        }

        let before = draft()
        dragLeft(para, by: 35)
        XCTAssertEqual(draft(), before, "a short drag must not quote")

        dragLeft(para, by: 120)
        try capture("02-quoted")
        let once = draft()
        XCTAssertEqual(count("> Pipeline caching is live", in: once), 1, "a long drag quotes the paragraph: \(once)")
        XCTAssertEqual(app.keyboards.firstMatch.exists, keyboardBefore, "a swipe must not raise the keyboard")

        dragLeft(para, by: 120)
        XCTAssertEqual(count("> Pipeline caching is live", in: draft()), 1, "the same block is not quoted twice: \(draft())")

        // A wide table on the phone scrolls sideways: the swipe scrolls it and quotes nothing.
        // (The mock chat opens with the keyboard up, so the table is dragged into the strip above it.)
        let cell = web.staticTexts["Local build (--both)"].firstMatch
        if cell.waitForExistence(timeout: 3) {
            let origin = app.coordinate(withNormalizedOffset: .zero)
            for _ in 0..<6 where cell.frame.midY > 420 || cell.frame.midY < 200 {
                let dy = min(250, max(-250, 320 - cell.frame.midY))
                origin.withOffset(CGVector(dx: 60, dy: 340)).press(forDuration: 0.05,
                    thenDragTo: origin.withOffset(CGVector(dx: 60, dy: 340 + dy)), withVelocity: .slow, thenHoldForDuration: 0.3)
                settle(1)
            }
        }
        print("swipe-quote table cell:", cell.frame)
        if cell.exists, cell.isHittable, cell.frame.midY < 440 {
            let pre = draft()
            dragLeft(cell, by: 120)
            try capture("03-table")
            XCTAssertEqual(draft(), pre, "a table that can still scroll keeps the swipe: \(draft())")
        }

        // A vertical swipe scrolls and quotes nothing.
        let pre = draft()
        let y0 = para.frame.minY
        web.swipeUp()
        settle(1.2)
        let y1 = para.frame.minY
        web.swipeDown()
        settle(1.2)
        XCTAssertEqual(draft(), pre, "a vertical swipe quotes nothing")
        XCTAssertTrue(y1 != y0 || para.frame.minY != y1, "a vertical swipe still scrolls (\(y0) \(y1) \(para.frame.minY))")
        try capture("04-final")
        print("swipe-quote draft:", draft())

        // The edge strips (Space.edgeSwipe, 56 pt) belong to the drawers: 44 pt in, outside the old
        // 32 pt strip, a swipe right opens Chats and a swipe left opens the right pane, and neither
        // quotes the paragraph it starts on.
        let edgeDraft = draft()
        let width = app.frame.width
        let origin = app.coordinate(withNormalizedOffset: .zero)
        func drag(from x0: CGFloat, to x1: CGFloat) {
            // In the transcript under the top bar, clear of the composer, its tray and the keyboard
            // (the web view's accessibility frames lag its scrolling, so a text's frame is no guide).
            let y = app.frame.height * 0.22
            origin.withOffset(CGVector(dx: x0, dy: y)).press(forDuration: 0.05,
                thenDragTo: origin.withOffset(CGVector(dx: x1, dy: y)), withVelocity: .fast, thenHoldForDuration: 0)
            settle(1.2)
        }
        let restX = para.frame.minX
        drag(from: 44, to: width * 0.8)
        try capture("05-left-edge")
        XCTAssertGreaterThan(para.frame.minX, restX + 150, "a swipe 44 pt from the left edge opens Chats")
        drag(from: width * 0.9, to: width * 0.1)
        settle(0.5)
        XCTAssertEqual(para.frame.minX, restX, accuracy: 2, "Chats closes again")

        drag(from: width - 44, to: width * 0.2)
        try capture("06-right-edge")
        let back = app.buttons["Back to Chat"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 3) && back.isHittable, "a swipe 44 pt from the right edge opens the right pane")
        XCTAssertEqual(draft(), edgeDraft, "an edge swipe quotes nothing: \(draft())")
        if back.isHittable { back.tap() }
        settle(1.2)
        XCTAssertTrue(app.buttons["Show Right Pane"].firstMatch.waitForExistence(timeout: 4), "the right pane closes again")
    }
}
