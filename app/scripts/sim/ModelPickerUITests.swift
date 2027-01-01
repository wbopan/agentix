import Foundation
import XCTest

/// The model picker (design C, 2026-12-13): the chip beside + opens one native panel. Engines are
/// segments, the account row shows quota (mock_swarmd's Claude Code 2 is out of its 5 hours), and in
/// a chat another engine family offers a handoff instead of switching in place.
@MainActor
final class ModelPickerUITests: XCTestCase {
    private func shot(_ name: String) {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        let prefix = env["SIM_PREFIX"] ?? "sim"
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
        try? screenshot.pngRepresentation
            .write(to: dir.appendingPathComponent("\(prefix)-picker-\(name).png"))
    }

    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock", "-noNotifyPrompt", "YES"] + extra
        app.launch()
        return app
    }

    private func button(_ app: XCUIApplication, containing text: String) -> XCUIElement {
        app.buttons.containing(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// Taps the chip until the panel is up (the composer's own focus can swallow the first tap on a cold launch).
    private func openPicker(_ app: XCUIApplication) -> Bool {
        let chip = app.buttons["Model and effort"].firstMatch
        guard chip.waitForExistence(timeout: 25) else { return false }
        for _ in 0..<3 {
            chip.tap()
            if app.segmentedControls.buttons["Claude"].waitForExistence(timeout: 4) { return true }
        }
        return false
    }

    private func close(_ app: XCUIApplication) {
        // A portrait phone's status bar can extend below 6% of the display.
        // Tap the dimmed strip beside the panel, inside the app's hit region.
        let engine = app.segmentedControls.buttons["Claude"].firstMatch
        XCTAssertTrue(engine.isHittable)
        XCTAssertGreaterThan(engine.frame.minX, 5)
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: 5, dy: engine.frame.midY)).tap()
        XCTAssertTrue(app.segmentedControls.buttons["Claude"].waitForNonExistence(timeout: 5))
    }

    private func confirmHandoff(_ app: XCUIApplication, title: String, model: String) {
        let handoff = button(app, containing: title)
        XCTAssertTrue(handoff.waitForExistence(timeout: 5))
        handoff.tap()
        XCTAssertTrue(handoff.waitForNonExistence(timeout: 5))
        // The popover closes before the request completes. The chip reflects the applied model.
        let chip = app.buttons.matching(NSPredicate(
            format: "label == %@ AND value BEGINSWITH %@", "Model and effort", model
        )).firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: 10), "The handoff did not apply \(model)")
    }

    func testEverything() throws {
        continueAfterFailure = false
        let app = launch()
        sleep(7)
        shot("0-home")
        XCTAssertTrue(openPicker(app), "the chip did not open the picker")
        shot("1-open")
        let engine = app.segmentedControls.buttons["Claude"].firstMatch
        XCTAssertTrue(app.segmentedControls.buttons["Antigravity"].isSelected)
        engine.tap()
        XCTAssertTrue(button(app, containing: "Opus 5.5").waitForExistence(timeout: 5), "no Claude models")
        // The quota switch is only available on an applied account.
        confirmHandoff(app, title: "Handoff to Claude Code", model: "Opus 5.5")
        XCTAssertTrue(openPicker(app))
        XCTAssertTrue(engine.isSelected)
        let initial = engine.frame
        let header = app.buttons["picker-account"]
        XCTAssertTrue(header.waitForExistence(timeout: 3))
        header.tap()
        let out = button(app, containing: "5h limit reached")
        XCTAssertTrue(out.waitForExistence(timeout: 5), "the account out of its 5 hours shows no status")
        shot("2-claude-accounts")
        XCTAssertEqual(engine.frame, initial, "account list moved the engine selector")
        // The account list uses the same space as the models. Effort remains reachable.
        let high = app.segmentedControls.buttons["High"].firstMatch
        if !high.isHittable {
            let start = out.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -260)))
        }
        XCTAssertTrue(high.waitForExistence(timeout: 3) && high.isHittable, "effort cut off with the account list open")
        shot("2b-claude-accounts-effort")

        out.tap()
        let swap = button(app, containing: "Switch to ")
        XCTAssertTrue(swap.waitForExistence(timeout: 5), "no banner offering another account")
        XCTAssertEqual(engine.frame, initial, "quota warning resized the picker")
        shot("3-banner")
        swap.tap()
        XCTAssertTrue(swap.waitForNonExistence(timeout: 5), "the banner stayed after switching account")

        app.segmentedControls.buttons["Codex"].tap()
        XCTAssertTrue(button(app, containing: "GPT-6.3 Astra").waitForExistence(timeout: 5), "no Codex models")
        XCTAssertEqual(engine.frame, initial, "switching to Codex changed the panel geometry")
        shot("4-codex")
        XCTAssertTrue(button(app, containing: "Handoff to Codex").waitForExistence(timeout: 5))
        close(app)
        XCTAssertTrue(openPicker(app))
        XCTAssertTrue(engine.isSelected, "dismissing the picker changed the applied engine")
        app.segmentedControls.buttons["Codex"].tap()
        confirmHandoff(app, title: "Handoff to Codex", model: "GPT-6.3 Astra")
        shot("5-home-codex")

        // The pick sticks: the panel opens on Codex again.
        XCTAssertTrue(openPicker(app))
        XCTAssertTrue(app.segmentedControls.buttons["Codex"].isSelected, "the Everything pick did not stick")
        close(app)
    }

    /// Kimi runs Claude Code on another model (its own family): it sits with the Claude accounts, Auto never picks it,
    /// and choosing it shows its own model instead of Claude's.
    func testGatewayAccount() throws {
        continueAfterFailure = true
        let app = launch()
        sleep(7)
        XCTAssertTrue(openPicker(app), "the chip did not open the picker")
        app.segmentedControls.buttons["Claude"].tap()
        let header = app.buttons["picker-account"]
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        XCTAssertFalse(header.label.contains("Kimi"), "Auto picked the gateway account")
        header.tap()
        let kimi = button(app, containing: "Kimi K3.1 Pro")
        XCTAssertTrue(kimi.waitForExistence(timeout: 5), "the gateway account is missing from the Claude accounts")
        shot("6-gateway-accounts")
        kimi.tap()
        XCTAssertTrue(app.segmentedControls.buttons["High"].firstMatch.waitForExistence(timeout: 5), "no effort for Kimi")
        XCTAssertFalse(button(app, containing: "Opus 5.5").exists, "Claude's models stayed on the gateway account")
        shot("7-gateway-models")
        close(app)
    }

    func testChatHandoff() throws {
        continueAfterFailure = true
        let app = launch(["-open", "chat-demo-1"])
        sleep(7)
        XCTAssertTrue(openPicker(app), "the chip did not open the picker in a chat")
        XCTAssertTrue(app.segmentedControls.buttons["Antigravity"].isSelected, "the chat's engine is not selected")
        let initial = app.segmentedControls.buttons["Claude"].frame
        shot("6-chat")

        app.segmentedControls.buttons["Claude"].tap()
        let handoff = button(app, containing: "Handoff to Claude Code")
        XCTAssertTrue(handoff.waitForExistence(timeout: 5), "another engine in a chat offers no handoff")
        XCTAssertEqual(app.segmentedControls.buttons["Claude"].frame, initial, "handoff moved the selector")
        shot("7-chat-handoff")

        // Back to its own engine: nothing pending, no handoff.
        app.segmentedControls.buttons["Antigravity"].tap()
        XCTAssertFalse(handoff.waitForExistence(timeout: 2), "handoff still offered on the chat's own engine")
        close(app)
    }
}
