import Foundation
import XCTest

/// With real touches: in the iPhone drawer's worker chat, flicking up loads the earlier
/// pages by themselves (the Earlier messages button is never tapped), and at the very top the first
/// message sits below the drawer's top bar. The mock serves old-probe's 242 items in pages of 80, and
/// a page before the first takes 1.5 s, so the waiting spinner shows. Screenshots go to SIM_SHOT_DIR.
@MainActor
final class EarlierAutoloadUITests: XCTestCase {
    func testEarlierAutoload() throws {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? "iphone"
        func capture(_ name: String) {
            try? XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-earlier-\(name).png"), options: .atomic)
        }
        func settle(_ s: Double) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "",
                               "-open", "coord-demo-1", "-push", "worker-demo-3"]
        app.launch()

        let back = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Back'")).firstMatch
        let newest = app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Baseline captured'")).firstMatch
        XCTAssertTrue(newest.waitForExistence(timeout: 60), "old-probe did not open in the drawer")
        XCTAssertTrue(back.waitForExistence(timeout: 5), "the drawer's back button is missing")
        settle(2)
        capture("01-bottom")

        // Flick up again and again, never touching the button, until the conversation's first message is in.
        let first = app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Probe 1:'")).firstMatch
        let olderButton = app.webViews.buttons["Earlier messages"].firstMatch
        var flicks = 0
        var buttonSeen = 0
        while !first.exists && flicks < 90 {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
            start.press(forDuration: 0.02, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
            flicks += 1
            settle(0.6)
            if olderButton.exists && olderButton.isHittable { buttonSeen += 1 }
            if flicks % 4 == 0 { capture(String(format: "02-flick-%02d", flicks)) }
        }
        print("earlier-autoload flicks:", flicks, "button seen:", buttonSeen)
        XCTAssertTrue(first.exists, "the first message never loaded after \(flicks) flicks")

        // Up to the very top: the first message clears the bar.
        for _ in 0..<12 {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
            start.press(forDuration: 0.02, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
            settle(0.6)
            if first.frame.minY > back.frame.minY { break }
        }
        settle(1.5)
        capture("03-top")
        print("earlier-autoload top: first message y", first.frame.minY, "bar bottom", back.frame.maxY)
        XCTAssertGreaterThanOrEqual(first.frame.minY, back.frame.maxY,
                                    "the first message sits under the drawer's top bar")
    }
}
