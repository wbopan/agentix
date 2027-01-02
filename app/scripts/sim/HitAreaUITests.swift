import Foundation
import XCTest

/// Taps custom glass buttons on their visible edge (not on the glyph or text) and checks that each
/// one still responds. Guards against hit areas that shrink to the label.
@MainActor
final class HitAreaUITests: XCTestCase {
    private func wait(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    /// Taps a point inside the element's frame, away from its centered glyph.
    private func tapEdge(_ el: XCUIElement, dx: CGFloat = 0.14, dy: CGFloat = 0.5) {
        el.coordinate(withNormalizedOffset: CGVector(dx: dx, dy: dy)).tap()
    }

    private func shot(_ name: String) {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        let prefix = env["SIM_PREFIX"] ?? "sim"
        try? XCUIScreen.main.screenshot().pngRepresentation
            .write(to: dir.appendingPathComponent("\(prefix)-hit-\(name).png"))
    }

    func testPhoneOverviewBackButtonCorner() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        let base = ProcessInfo.processInfo.environment["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"
        app.launchArguments = [
            "-base", base, "-token", "mock", "-noNotifyPrompt", "YES",
            "-open", "coord-demo-1", "-members", "YES",
        ]
        app.launch()
        let back = app.buttons["Back to Chat"].firstMatch
        let show = app.buttons["Show Right Pane"].firstMatch
        XCTAssertTrue(back.wait(for: \.isHittable, toEqual: true, timeout: 20))
        let frame = back.frame

        // This is inside the 44 pt target, outside the circular glass.
        tapEdge(back, dx: 0.10, dy: 0.10)
        XCTAssertTrue(show.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(back.wait(for: \.isHittable, toEqual: false, timeout: 5))
        XCTAssertTrue(app.textViews["composer-input"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 5))
        show.tap()
        XCTAssertTrue(back.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(back.wait(for: \.frame, toEqual: frame, timeout: 5))
    }

    func testEdgeTaps() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait

        let app = XCUIApplication()
        app.launchArguments = [
            "-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180",
            "-token", "mock", "-noNotifyPrompt", "YES",
            "-paneTabs", "",
        ]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))

        if !isPad {
            let chats = app.buttons["Chats"].firstMatch
            XCTAssertTrue(chats.waitForExistence(timeout: 10))
            tapEdge(chats)
        }
        let row = app.sidebarRow("Fast Pipeline Swarm")
        if !row.waitForExistence(timeout: 10), isPad {
            for name in ["Toggle Sidebar", "Show Sidebar"] where app.buttons[name].firstMatch.exists {
                app.buttons[name].firstMatch.tap()
                break
            }
        }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "swarm row missing (sidebar did not open)")
        row.tap()
        wait(3)

        // Open the right pane if it is closed (iPhone, or a collapsed iPad pane).
        let show = app.buttons["Show Right Pane"].firstMatch
        let hide = app.buttons["Hide Right Pane"].firstMatch
        let closeOverview = isPad ? hide : app.buttons["Back to Chat"].firstMatch
        if !closeOverview.waitForExistence(timeout: 4), show.exists {
            tapEdge(show)
            XCTAssertTrue(closeOverview.waitForExistence(timeout: 5), "Show Right Pane: edge tap did nothing")
        }
        wait(1)
        shot("1-pane")

        // + menu: edge tap must open the menu.
        let add = app.buttons["Add"].firstMatch
        if add.waitForExistence(timeout: 5) {
            tapEdge(add)
            let item = app.buttons["New Web Page"].firstMatch
            XCTAssertTrue(item.waitForExistence(timeout: 4), "Add: edge tap did not open the menu")
            shot("2-add-menu")
            if item.exists {
                // Dismiss the menu without choosing.
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)).tap()
                wait(1)
            }
        } else {
            XCTFail("Add button not found")
        }

        // Agent row: tap the blank space right of the name.
        let agent = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ui-builder' OR label BEGINSWITH 'table-fixer'")).firstMatch
        if agent.exists {
            tapEdge(agent, dx: 0.7, dy: 0.5)
            let back = app.buttons["Back to Overview"].firstMatch
            XCTAssertTrue(back.waitForExistence(timeout: 5), "Agent row: tap on blank space did nothing")
            shot("3-worker")

            if !isPad {
                // Paired trailing capsule `[ Hide Right Pane | 1 Open Tab ]`: edge-tap the outer
                // right edge of the `[1]` half to open the floating tab switcher dropdown.
                let switcher = app.buttons["1 Open Tab"].firstMatch
                XCTAssertTrue(switcher.waitForExistence(timeout: 5), "1 Open Tab button missing on paired capsule")
                tapEdge(switcher, dx: 0.86, dy: 0.5)
                let newWeb = app.buttons["New Web Page"].firstMatch
                XCTAssertTrue(newWeb.waitForExistence(timeout: 4), "1 Open Tab: outer edge tap did not open switcher dropdown")
                let overviewRow = app.buttons["Overview"].firstMatch
                XCTAssertTrue(overviewRow.waitForExistence(timeout: 4), "Overview row missing inside switcher dropdown")
                overviewRow.tap()
                XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 5),
                              "Overview row in dropdown did not switch back to Overview")

                // Paired Overview trailing capsule `[ + | 1 ]`: edge-tap the outer left edge of `+`.
                if add.waitForExistence(timeout: 4) {
                    tapEdge(add, dx: 0.14, dy: 0.5)
                    XCTAssertTrue(newWeb.waitForExistence(timeout: 4), "Paired Add: outer edge tap did not open Add menu")
                    app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)).tap()
                    wait(1)
                }
            } else if back.exists {
                tapEdge(back)
                XCTAssertTrue(app.staticTexts["Overview"].firstMatch.waitForExistence(timeout: 5),
                              "Back to Overview: edge tap did nothing")
            }
        }

        // Pane toggle / Back to Chat: edge tap must close the pane.
        if closeOverview.exists {
            tapEdge(closeOverview)
            XCTAssertTrue(show.waitForExistence(timeout: 5), "Close Overview: edge tap did nothing")
            shot("4-closed")
        }
    }
}
