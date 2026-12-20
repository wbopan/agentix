import Foundation
import XCTest

/// iPad, with or without an external keyboard: the composer must sit in the same place
/// focused and unfocused, inside the window, and the sidebar's bottom bar must stay at the foot of the
/// window while the composer has focus. The composer is native, so its controls' frames are measured
/// directly.
@MainActor
final class DockFocusUITests: XCTestCase {
    private func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

    func testDockFocus() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "dark", "-paneTabs", "", "-noNotifyPrompt", "YES"]
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(2)
        let settings = app.buttons["Settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        let plus = app.buttons["Add photos or files"].firstMatch
        let field = app.textViews["composer-input"].firstMatch
        let windowH = app.windows.firstMatch.frame.height

        func blur() {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.3)).tap()
            wait(1.5)
        }
        func focus() {
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: plus.frame.maxX + 120, dy: plus.frame.minY - 28)).tap()
            wait(2)
        }
        func shot(_ name: String) {
            let a = XCTAttachment(screenshot: app.screenshot()); a.name = name; a.lifetime = .keepAlways; add(a)
        }

        for (round, place) in ["home", "chat"].enumerated() {
            if round == 1 {
                let row = app.cells.matching(NSPredicate(format: "label BEGINSWITH %@", "Fast Pipeline Swarm"))
                    .allElementsBoundByIndex.first(where: { $0.isHittable })
                XCTAssertNotNil(row, "no chat row"); row?.tap(); wait(2.5)
            }
            blur()
            let footBlur = settings.frame.maxY
            let still = plus.frame
            XCTAssertTrue(plus.isHittable, "\(place): the composer is not on screen: \(still)")
            XCTAssertLessThanOrEqual(still.maxY, windowH, "\(place): composer below the window: \(still)")
            shot("\(place)-blur")
            focus()
            app.typeText("x")
            XCTAssertTrue((field.value as? String)?.hasSuffix("x") == true, "\(place): the tap did not focus the composer")
            let footFocus = settings.frame.maxY
            let focused = plus.frame
            shot("\(place)-focus")
            // Without an external keyboard a software keyboard comes up and the composer rides above it.
            let kb = app.keyboards.firstMatch
            if kb.exists && kb.frame.height > 160 {
                XCTAssertLessThanOrEqual(focused.maxY, kb.frame.minY, "\(place) software keyboard: composer under the keyboard: \(focused) vs \(kb.frame)")
                blur()
                continue
            }
            XCTAssertLessThanOrEqual(focused.maxY, windowH, "\(place) focused: composer below the window: \(focused)")
            XCTAssertLessThanOrEqual(abs(focused.maxY - still.maxY), 1,
                                     "\(place): composer moved on focus (\(still.maxY) -> \(focused.maxY))")
            if footBlur > 0 {
                XCTAssertLessThanOrEqual(abs(footFocus - footBlur), 1, "\(place): sidebar bottom bar moved on focus (\(footBlur) -> \(footFocus))")
            }
            blur()
        }
    }
}
