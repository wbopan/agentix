import XCTest

/// End-to-end simulator verification of press-and-hold voice input:
/// synthesizes real direct-touch long presses on the composer (`composer-input` and bottom bar),
/// verifies stationary 280 ms activation without dragging, left-snap stop (keeping text),
/// drag-up outside cancel, and right-snap send.
@MainActor
final class VoiceHoldUITests: XCTestCase {
    func testHoldVoiceDirectTouch() throws {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? "iphone"
        func capture(_ name: String) {
            let screenshot = XCUIScreen.main.screenshot()
            let attachment = XCTAttachment(screenshot: screenshot)
            attachment.name = name
            attachment.lifetime = .keepAlways
            self.add(attachment)
            try? screenshot.pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-hold-\(name).png"), options: .atomic)
        }
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

        let app = XCUIApplication()
        let base = env["SIM_HOLD_BASE_URL"] ?? env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180"
        // The hold fixture is an independent Hub, even when it reuses the same chat ID.
        app.launchArguments = ["-base", base, "-token", "mock", "-hubScope", UUID().uuidString,
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES",
                               "-open", "coord-demo-1", "-motionProbe", "YES"]
        app.launch()

        let voiceBtn = app.buttons["Voice input"].firstMatch
        let stop = app.buttons["Stop"].firstMatch
        let plus = app.buttons["Add photos or files"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 25) && stop.isHittable, "working composer did not load")
        XCTAssertFalse(voiceBtn.exists)
        capture("working-empty")
        wait(1.2)

        // The native composer shows before the page has loaded; the progress comes with the transcript.
        let progress = app.buttons["Progress 1/4"].firstMatch
        XCTAssertTrue(progress.waitForExistence(timeout: 30) && progress.isHittable, "working chat did not open")

        // Ensure mic permission alert is granted once via a quick tap + cancel if needed.
        plus.tap()
        let menuVoice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(menuVoice.waitForExistence(timeout: 5) && menuVoice.isHittable)
        menuVoice.tap()
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            .alerts["kTCCServiceMicrophone-alert"].buttons["kTCCServiceMicrophone-allow-button"].firstMatch
        if allow.waitForExistence(timeout: 2) { allow.tap() }
        let cancelTapBtn = app.buttons["Cancel voice input"].firstMatch
        XCTAssertTrue(cancelTapBtn.waitForExistence(timeout: 6))
        cancelTapBtn.tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 5) && stop.isHittable)
        XCTAssertFalse(voiceBtn.exists)
        wait(1.0)

        let actionFrame = stop.frame
        XCTAssertTrue(plus.isHittable && stop.isHittable)
        // On iPad the chat column can be offset from the centre of the window.
        let midX = (plus.frame.minX + stop.frame.maxX) / 2
        let inputCenter = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: midX, dy: actionFrame.minY - 28))
        // Left side (Stop zone)
        let stopZone = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: plus.frame.midX, dy: actionFrame.midY))
        // Above composer (Cancel zone) — high enough to clear even a multi-line expanded composer.
        let cancelZone = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: midX, dy: actionFrame.minY - 300))

        // 1. Stationary press on empty composer-input -> drag left to Stop & keep text.
        //    The transcript replaces Stop with Send in the same slot.
        //    press(forDuration: 0.9, thenDragTo:) holds completely still for 0.9s before dragging,
        //    proving 280 ms activation works WITHOUT finger movement.
        let sendBtn = app.buttons["Send"].firstMatch
        XCTAssertFalse(sendBtn.exists, "Send button must not show on empty working chat before hold-voice")

        let start = CACurrentMediaTime()
        inputCenter.press(forDuration: 0.9, thenDragTo: stopZone)
        let events = try String(contentsOfFile: "/tmp/swarm-motion-probe.log", encoding: .utf8).split(separator: "\n")
        func firstTime(_ suffix: String) throws -> Double {
            try XCTUnwrap(events.lazy.filter { $0.hasSuffix(suffix) }
                .compactMap { Double($0.prefix { $0 != " " }) }.first { $0 >= start }, "Missing \(suffix)")
        }
        let delay = try firstTime("hold recording") - firstTime("hold down")
        print("Stationary activation after \(delay)s")
        XCTAssertGreaterThanOrEqual(delay, 0.25, "Short taps must not start recording")
        XCTAssertLessThan(delay, 0.6, "Recording must begin while stationary, before the drag")
        wait(2.5)
        capture("after-left-stop")
        XCTAssertTrue(sendBtn.waitForExistence(timeout: 8) && sendBtn.isEnabled, "left-snap stop must activate hold-voice and keep transcript in composer")
        XCTAssertFalse(voiceBtn.exists || stop.exists, "Send must be the only trailing action")
        XCTAssertEqual(sendBtn.frame.size, actionFrame.size)
        XCTAssertEqual(sendBtn.frame.midX, actionFrame.midX)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "touch-only left-snap stop must not raise soft keyboard")

        // A model-chip hold must append a transcript without opening the picker.
        let chip = app.buttons["Model and effort"].firstMatch
        XCTAssertTrue(chip.isHittable)
        let field = app.textViews["composer-input"].firstMatch
        let before = field.value as? String
        chip.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 1.0, thenDragTo: stopZone)
        XCTAssertTrue(sendBtn.waitForExistence(timeout: 8))
        XCTAssertFalse(app.segmentedControls.buttons["Claude"].exists)
        XCTAssertNotNil(before)
        XCTAssertNotEqual(field.value as? String, before)
        capture("after-model-hold")

        // 2. Stationary press on unfocused draft -> drag up outside composer to Cancel.
        let sFrame = sendBtn.frame
        let draftCenter = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: midX, dy: sFrame.minY - 28))
        draftCenter.press(forDuration: 0.9, thenDragTo: cancelZone)
        wait(1.5)
        capture("after-up-cancel")
        XCTAssertTrue(sendBtn.waitForExistence(timeout: 8) && sendBtn.isEnabled, "up-drag cancel must preserve the prior draft from step 1")

        // 3. Stationary press on right side of unfocused draft -> release in place to Send.
        let rightZone = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: sFrame.minX - 28, dy: sFrame.minY - 28))
        rightZone.press(forDuration: 1.0)
        wait(2.5)
        capture("after-right-send")
        let backToStop = stop.waitForExistence(timeout: 8) && stop.isHittable
        capture("after-right-send-settled")
        XCTAssertTrue(backToStop, "the running chat must return to Stop after sending")
        XCTAssertFalse(voiceBtn.exists)
        XCTAssertFalse(sendBtn.exists, "right-snap send must submit draft and clear composer")
    }
}
