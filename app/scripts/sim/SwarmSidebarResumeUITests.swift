import Foundation
import XCTest

/// iPad: the sidebar stays open after the app goes to the background and comes back.
@MainActor
final class SwarmSidebarResumeUITests: XCTestCase {
    func testSidebarSurvivesBackground() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        func shot(_ name: String) throws {
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: dir.appendingPathComponent("ipad-\(name).png"), options: .atomic)
        }
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", ""]
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            let tag = orientation == .portrait ? "portrait" : "landscape"
            XCUIDevice.shared.orientation = orientation
            app.launch()
            let row = app.sidebarRow("Fast Pipeline Swarm")
            if !(row.waitForExistence(timeout: 15) && row.isHittable) {
                for name in ["Show Sidebar", "Toggle Sidebar"] where app.buttons[name].firstMatch.exists {
                    app.buttons[name].firstMatch.tap(); break
                }
            }
            XCTAssertTrue(row.waitForExistence(timeout: 8), "\(tag): sidebar not shown at start")
            row.tap()
            RunLoop.current.run(until: Date().addingTimeInterval(2))
            if !row.isHittable {
                for name in ["Show Sidebar", "Toggle Sidebar"] where app.buttons[name].firstMatch.exists {
                    app.buttons[name].firstMatch.tap(); break
                }
                RunLoop.current.run(until: Date().addingTimeInterval(1))
            }
            // The fold only happened with the right pane open: it leaves the split view less width.
            let showPane = app.buttons["Show Right Pane"].firstMatch
            if showPane.waitForExistence(timeout: 3) {
                showPane.tap()
                RunLoop.current.run(until: Date().addingTimeInterval(1.5))
            }
            try shot("20-\(tag)-before")
            let before = row.isHittable
            for round in 1...4 {
                XCUIDevice.shared.press(.home)
                RunLoop.current.run(until: Date().addingTimeInterval(3))
                if round == 4 {
                    // Resize the scene while it is in the background, as iPadOS does for its
                    // app-switcher snapshots, then turn back.
                    XCUIDevice.shared.orientation = orientation == .portrait ? .landscapeLeft : .portrait
                    RunLoop.current.run(until: Date().addingTimeInterval(2))
                    XCUIDevice.shared.orientation = orientation
                    RunLoop.current.run(until: Date().addingTimeInterval(2))
                }
                app.activate()
                // Right away, before any later correction could put a folded sidebar back.
                try shot("21-\(tag)-early-\(round)")
                XCTAssertEqual(row.exists && row.isHittable, before, "\(tag) round \(round): sidebar folded on return")
                RunLoop.current.run(until: Date().addingTimeInterval(2.5))
                try shot("21-\(tag)-after-\(round)")
                XCTAssertEqual(row.exists && row.isHittable, before, "\(tag) round \(round): sidebar changed after coming back")
            }
            app.terminate()
        }
    }
}
