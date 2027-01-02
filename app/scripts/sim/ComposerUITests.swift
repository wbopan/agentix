import Foundation
import XCTest

@MainActor
extension XCUIApplication {
    /// Resolve the first-use prompt before timing a recording. Otherwise
    /// XCTest can accept it only when it tries to tap Stop.
    func allowMicrophoneIfRequested() {
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let prompt = system.alerts.matching(NSPredicate(
            format: "identifier == %@ OR (label CONTAINS %@ AND label CONTAINS[c] %@)",
            "kTCCServiceMicrophone-alert", "Agentix", "microphone"
        )).firstMatch
        guard prompt.waitForExistence(timeout: 2) else { return }
        let allow = prompt.buttons.matching(NSPredicate(
            format: "identifier == %@ OR label == %@", "kTCCServiceMicrophone-allow-button", "Allow"
        )).firstMatch
        XCTAssertTrue(allow.waitForExistence(timeout: 2) && allow.isHittable)
        allow.tap()
        XCTAssertTrue(prompt.waitForNonExistence(timeout: 5))
    }
}

/// The composer in Everything, driven by real taps: the iPhone panel opens above the
/// keyboard, the toolbar opens the model picker, a pick keeps the keyboard up, and
/// losing focus settles the panel back. Screenshots go to SIM_SHOT_DIR; `/tmp/composer-rec-start` and
/// `/tmp/composer-rec-end` mark the stretch a host loop may record with `simctl io recordVideo`.
@MainActor
final class ComposerUITests: XCTestCase {
    /// A long draft scrolls independently of the transcript. Keep the keyboard up
    /// and bring the insertion point back into view on the next keystroke.
    func testLongDraftScroll() throws {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let prefix = env["SIM_PREFIX"] ?? "iphone"
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light",
                               "-noNotifyPrompt", "YES", "-open", "coord-demo-1", "-motionProbe", "YES"]
        app.launch()
        let field = app.textViews["composer-input"].firstMatch
        // Wait for the conversation to take over from the launch screen before focusing.
        let progress = app.buttons["Progress 1/4"].firstMatch
        XCTAssertTrue(progress.waitForExistence(timeout: 30) && progress.isHittable)
        XCTAssertTrue(field.waitForExistence(timeout: 25))
        field.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 8))
        let start = CACurrentMediaTime()
        let draft = (1...18).map { "Line \($0)" }.joined(separator: "\n")
        field.typeText(draft)
        func offset(_ name: String) throws -> Double {
            RunLoop.current.run(until: Date().addingTimeInterval(0.6))
            let screenshot = XCUIScreen.main.screenshot()
            let shot = XCTAttachment(screenshot: screenshot)
            shot.name = name
            shot.lifetime = .keepAlways
            add(shot)
            try screenshot.pngRepresentation.write(to: dir.appendingPathComponent("\(prefix)-draft-\(name).png"), options: .atomic)
            XCTAssertTrue(keyboard.exists)
            let log = try String(contentsOfFile: "/tmp/swarm-motion-probe.log", encoding: .utf8)
            let values = log.split(separator: "\n").compactMap { line -> Double? in
                let parts = line.split(separator: " ")
                guard parts.count == 4, parts[1] == "draft", parts[2] == "offset",
                      let time = Double(parts[0]), time >= start else { return nil }
                return Double(parts[3])
            }
            let y = try XCTUnwrap(values.last, "Draft never scrolled")
            print("Draft \(name) y=\(y)")
            return y
        }
        let bottom = try offset("typed")
        XCTAssertGreaterThan(bottom, 0)
        let height = field.frame.height
        field.swipeDown()
        let top = try offset("earlier")
        XCTAssertLessThan(top, bottom - 20)
        field.swipeUp()
        XCTAssertGreaterThan(try offset("later"), top + 20)
        field.swipeDown()
        XCTAssertLessThan(try offset("earlier again"), bottom - 20)
        app.typeText("x")
        XCTAssertEqual(try offset("caret"), bottom, accuracy: 2)
        XCTAssertEqual(field.frame.height, height, accuracy: 1)
        XCTAssertEqual(field.value as? String, draft + "x")
    }

    func testComposer() throws {
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        let prefix = env["SIM_PREFIX"] ?? (isPad ? "ipad" : "iphone")
        func capture(_ name: String) throws {
            let screenshot = XCUIScreen.main.screenshot()
            let attachment = XCTAttachment(screenshot: screenshot)
            attachment.name = name
            attachment.lifetime = .keepAlways
            self.add(attachment)
            try screenshot.pngRepresentation
                .write(to: dir.appendingPathComponent("\(prefix)-composer-\(name).png"), options: .atomic)
        }
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        func mark(_ name: String) { FileManager.default.createFile(atPath: "/tmp/composer-rec-\(name)", contents: Data()) }

        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? (isPad ? "dark" : "light"), "-paneTabs", "", "-noNotifyPrompt", "YES"]
        app.launch()

        let web = app.webViews.firstMatch
        XCTAssertTrue(web.waitForExistence(timeout: 20), "no web view")
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(1.5)
        // Everything can autofocus on launch. Measure the resting width only after the
        // keyboard has gone away and the dock has settled. Stay clear of active chats.
        let keyboard = app.keyboards.firstMatch
        func dismissKeyboard() {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.42)).tap()
            XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5), "the keyboard did not dismiss")
            wait(1.0)
        }
        if !isPad && keyboard.exists { dismissKeyboard() }
        try capture("01-start")

        let plus = app.buttons["Add photos or files"].firstMatch
        XCTAssertTrue(plus.waitForExistence(timeout: 10) && plus.isHittable, "the + button did not load")
        let restWidth = voice.frame.maxX - plus.frame.minX
        if !isPad {
            mark("start")
            wait(0.6)
            // The field is above the toolbar, with a 4 pt gap and a 24 pt half-height.
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: voice.frame.minX - 120, dy: voice.frame.minY - 28)).tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard did not come up")
            wait(1.2)
            let kbWidth = voice.frame.maxX - plus.frame.minX
            XCTAssertGreaterThan(kbWidth, restWidth + 10, "composer must widen horizontally when the soft keyboard appears")
            // 10 pt to the glass, 8 pt inside the glass.
            XCTAssertEqual(plus.frame.minX - web.frame.minX, 18, accuracy: 1)
            XCTAssertEqual(web.frame.maxX - voice.frame.maxX, 18, accuracy: 1)
            let title = app.navigationBars.staticTexts["Everything"].firstMatch
            let chats = app.buttons["Chats"].firstMatch
            XCTAssertTrue(title.exists && chats.isHittable)
            XCTAssertFalse(title.frame.intersects(chats.frame), "Everything title overlaps the drawer button")
            try capture("02-panel")
        }

        // Both the in-panel chip and the Model item in + reach ModelPickerPanel.
        let chip = app.buttons["Model and effort"].firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: 5) && chip.isHittable)
        XCTAssertGreaterThanOrEqual(chip.frame.minX, plus.frame.maxX)
        XCTAssertEqual(chip.frame.midY, plus.frame.midY, accuracy: 1)
        plus.tap()
        // UIMenu combines the title and current model subtitle into one accessibility
        // label. Match the complete title without matching the "Model and effort" chip.
        let modelItem = app.buttons.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", "Model", "Model, ")).firstMatch
        XCTAssertTrue(modelItem.waitForExistence(timeout: 5) && modelItem.isHittable, "the + menu did not show Model")
        wait(0.5)
        try capture("03-plus-menu")
        modelItem.tap()
        let engines = app.segmentedControls.buttons["Claude"].firstMatch
        XCTAssertTrue(engines.waitForExistence(timeout: 5), "Model did not open the engine selector")
        engines.tap()
        let sonnet = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Sonnet 5.5")).firstMatch
        XCTAssertTrue(sonnet.waitForExistence(timeout: 5) && sonnet.isHittable)
        wait(0.5)
        try capture("04-model-menu")
        sonnet.tap()
        let medium = app.segmentedControls.buttons["Medium"].firstMatch
        XCTAssertTrue(medium.waitForExistence(timeout: 5) && medium.isHittable, "the picker has no effort section")
        medium.tap()
        XCTAssertTrue(medium.isSelected, "the effort change did not stick")
        // The fixed panel can reach above 16% of the screen. Tap outside its left edge.
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: 5, dy: engines.frame.midY)).tap()
        XCTAssertTrue(engines.waitForNonExistence(timeout: 5), "the picker remained presented")
        wait(1.0)
        if !isPad { XCTAssertTrue(app.keyboards.firstMatch.exists, "picking a model put the keyboard down") }
        try capture("05-model-picked")

        if isPad {
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: voice.frame.minX - 200, dy: voice.frame.minY - 28)).tap()
            wait(0.8)
        }
        let voiceFrame = voice.frame
        let sample = "Compare the two runs and tell me which one to keep"
        app.typeText(sample)
        wait(0.6)
        XCTAssertTrue(app.buttons["Send"].firstMatch.waitForExistence(timeout: 5), "typing must reveal the Send button")
        XCTAssertFalse(voice.exists, "waveform still occupies the toolbar while editing")
        XCTAssertEqual(app.buttons["Send"].firstMatch.frame.size, voiceFrame.size)
        try capture("06-typed")

        if !isPad {
            // A tap on the page takes focus from the field: the keyboard goes down and the panel settles at the bottom.
            dismissKeyboard()
            let send = app.buttons["Send"].firstMatch
            XCTAssertEqual(send.frame.maxX - plus.frame.minX, restWidth, accuracy: 1)
            try capture("07-rest")
            mark("end")
            wait(0.5)
        }

        // Leaving the app now persists the draft. Exercise the opposite transition
        // before the next launch, without sending anything to the test server.
        let input = app.textViews["composer-input"].firstMatch
        guard input.value as? String == sample else {
            XCTFail("Unexpected text in the composer after editing")
            return
        }
        input.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        app.typeKey("a", modifierFlags: .command)
        app.typeText(XCUIKeyboardKey.delete.rawValue)
        XCTAssertTrue(voice.waitForExistence(timeout: 5), "clearing the draft must restore voice input")
        XCTAssertFalse(app.buttons["Send"].exists)
        XCTAssertEqual(input.value as? String ?? "", "")
        app.terminate()
        app.launch()
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "a cleared draft reappeared after relaunch")
        XCTAssertFalse(app.buttons["Send"].exists)
    }

    func testProgressOverlay() throws {
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? (isPad ? "dark" : "light"), "-paneTabs", "",
                               "-noNotifyPrompt", "YES", "-open", "coord-demo-1"]
        app.launch()
        let progress = app.buttons["Progress 1/4"].firstMatch
        let stop = app.buttons["Stop"].firstMatch
        let step = app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Verify device click flows'")).firstMatch
        XCTAssertTrue(progress.waitForExistence(timeout: 25) && progress.isHittable)
        XCTAssertTrue(stop.waitForExistence(timeout: 5) && stop.isHittable)
        XCTAssertFalse(app.buttons["Voice input"].exists)
        XCTAssertFalse(step.exists, "progress opened automatically")
        let origin = stop.frame
        XCTAssertEqual(progress.frame.midY, origin.midY, accuracy: 1)
        XCTAssertLessThanOrEqual(progress.frame.maxX, origin.minX)
        progress.tap()
        XCTAssertTrue(step.waitForExistence(timeout: 5) && step.isHittable)
        XCTAssertLessThan(step.frame.maxY, progress.frame.minY)
        XCTAssertEqual(stop.frame, origin, "opening progress moved the composer")
        let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        if let dir = env["SIM_SHOT_DIR"] {
            try XCUIScreen.main.screenshot().pngRepresentation.write(to:
                URL(fileURLWithPath: dir).appendingPathComponent("composer-progress.png"))
        }
        capture.name = "Composer progress"
        capture.lifetime = .keepAlways
        add(capture)
        progress.tap()
        XCTAssertTrue(step.waitForNonExistence(timeout: 5))
        XCTAssertEqual(stop.frame, origin, "closing progress moved the composer")
        progress.tap()
        XCTAssertTrue(step.waitForExistence(timeout: 5) && step.isHittable)
        let next = app.webViews.staticTexts["Check iPad layout"].firstMatch
        XCTAssertTrue(next.exists && next.isHittable, "the next checklist row is missing")
        XCTAssertGreaterThan(step.frame.width, progress.frame.width * 2)
        let link = app.webViews.links["ui-builder"].firstMatch
        XCTAssertTrue(link.isHittable)
        link.tap()
        let report = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS 'zero clipping'")).firstMatch
        XCTAssertTrue(report.waitForExistence(timeout: 12), "the assigned row did not open the worker conversation")
    }

    func testOverviewProgress() throws {
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "",
                               "-noNotifyPrompt", "YES", "-open", "coord-demo-1"]
        app.launch()
        XCTAssertTrue(app.buttons["Progress 1/4"].firstMatch.waitForExistence(timeout: 25))
        if UIDevice.current.userInterfaceIdiom != .pad {
            let pane = app.buttons["Show Right Pane"].firstMatch
            XCTAssertTrue(pane.waitForExistence(timeout: 8))
            pane.tap()
        }
        let title = app.staticTexts["Verify device click flows with @ui-builder"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        let assigned = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ui-builder'")).firstMatch
        XCTAssertTrue(assigned.waitForExistence(timeout: 10) && assigned.isHittable)
        XCTAssertTrue(app.staticTexts["Check iPad layout"].firstMatch.exists)
        XCTAssertTrue(app.staticTexts["Record baseline.md"].firstMatch.exists)
        if let dir = env["SIM_SHOT_DIR"] {
            try XCUIScreen.main.screenshot().pngRepresentation.write(to:
                URL(fileURLWithPath: dir).appendingPathComponent("overview-progress.png"))
        }
        assigned.tap()
        let report = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS 'zero clipping'")).firstMatch
        XCTAssertTrue(report.waitForExistence(timeout: 12), "the Overview row did not open the worker conversation")
    }

    /// The caret must not ride with the transcript while it scrolls under a focused composer: the
    /// run is recorded (`/tmp/composer-rec-start` to `-end`) and read frame by frame.
    func testCaretWhileScrolling() throws {
        let env = ProcessInfo.processInfo.environment
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        func mark(_ name: String) { FileManager.default.createFile(atPath: "/tmp/composer-rec-\(name)", contents: Data()) }
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES"]
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(1.5)
        app.openCoordinator()
        wait(3)
        let plus = app.buttons["Add photos or files"].firstMatch
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: plus.frame.maxX + 120, dy: plus.frame.minY - 28)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard did not come up")
        app.typeText("caret")
        wait(1.0)
        mark("start")
        wait(0.6)
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.22))
        let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.38))
        from.press(forDuration: 0.1, thenDragTo: to, withVelocity: 120, thenHoldForDuration: 0.8)
        wait(0.8)
        to.press(forDuration: 0.1, thenDragTo: from, withVelocity: 120, thenHoldForDuration: 0.8)
        wait(0.8)
        // A fling: the transcript keeps moving after the finger lifts.
        let mid = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        mid.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)), withVelocity: .fast, thenHoldForDuration: 0)
        wait(1.2)
        mid.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)), withVelocity: .fast, thenHoldForDuration: 0)
        wait(1.2)
        mark("end")
        wait(0.5)
    }

    /// Voice input must leave the composer where it was: the run is recorded (`/tmp/composer-rec-start`
    /// to `-end`) across "stop and send" in a chat and in Everything.
    func testVoiceEnd() throws {
        let env = ProcessInfo.processInfo.environment
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        func capture(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = name
            shot.lifetime = .keepAlways
            add(shot)
        }
        func mark(_ name: String) { FileManager.default.createFile(atPath: "/tmp/composer-rec-\(name)", contents: Data()) }
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "",
                               "-noNotifyPrompt", "YES", "-hubScope", UUID().uuidString]
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(1.5)
        func dictate(_ finish: String) {
            if voice.exists {
                voice.tap()
            } else {
                app.buttons["Add photos or files"].firstMatch.tap()
                let item = app.buttons["Voice input"].firstMatch
                XCTAssertTrue(item.waitForExistence(timeout: 5) && item.isHittable)
                item.tap()
            }
            app.allowMicrophoneIfRequested()
            let button = app.buttons[finish].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 8), "recording did not start")
            wait(2.5)
            button.tap()
            wait(4)
        }
        mark("start")
        wait(0.6)
        dictate("Stop recording")
        capture("voice-stopped")
        let transcript = app.textViews["composer-input"].firstMatch.value as? String
        XCTAssertTrue(transcript?.contains("Please compare the two builds") == true,
                      "Stopping must keep a transcript from the captured audio")
        XCTAssertFalse(app.keyboards.firstMatch.exists, "the stop button raised the keyboard")
        // With a draft, hands-free dictation is in the + menu.
        app.buttons["Add photos or files"].firstMatch.tap()
        let item = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 5) && item.isHittable)
        item.tap()
        let stop = app.buttons["Stop recording"].firstMatch
        let cancel = app.buttons["Cancel voice input"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 8) && cancel.isHittable, "recording did not start")
        wait(2.0)
        // Recording dismisses the keyboard. Measure the live preview above the wave
        // instead of reusing a point from the previously focused draft.
        let field = CGVector(dx: (cancel.frame.maxX + stop.frame.minX) / 2, dy: stop.frame.midY - 50)
        app.coordinate(withNormalizedOffset: .zero).withOffset(field).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 6), "a tap on the field did not go on to edit")
        wait(1.5)
        capture("voice-editing")
        // Opening a chat while the keyboard is still up: the page must not ride the keyboard's animation.
        app.openCoordinator()
        XCTAssertTrue(app.buttons["Progress 1/4"].firstMatch.waitForExistence(timeout: 10), "the chat did not open")
        wait(3)
        dictate("Stop and send")
        capture("voice-sent")
        wait(2)
        dictate("Stop recording")
        mark("end")
        wait(0.5)
    }

    /// Focusing the composer in a chat: the transcript must rise with the keyboard in one move, never
    /// jump first. Recorded (`/tmp/composer-rec-start` to `-end`) and read frame by frame.
    func testFocusInChat() throws {
        let env = ProcessInfo.processInfo.environment
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        func mark(_ name: String) { FileManager.default.createFile(atPath: "/tmp/composer-rec-\(name)", contents: Data()) }
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES"]
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(1.5)
        app.openCoordinator()
        wait(3)
        if app.keyboards.firstMatch.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
            wait(2)
        }
        let plus = app.buttons["Add photos or files"].firstMatch
        let field = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: plus.frame.maxX + 120, dy: plus.frame.minY - 28))
        mark("start")
        wait(0.8)
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard did not come up")
        wait(1.5)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        wait(1.5)
        mark("end")
        wait(0.5)
        // The Chats drawer: the chat becomes a card with the screen's corners.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.09, dy: 0.097)).tap()
        wait(1.5)
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = "iphone-drawer-card"
        attachment.lifetime = .keepAlways
        add(attachment)
        try screenshot.pngRepresentation.write(to: dir.appendingPathComponent("iphone-drawer-card.png"), options: .atomic)
    }
}
