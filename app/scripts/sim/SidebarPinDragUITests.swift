import XCTest

/// Use a separate mock_swarmd per device.
@MainActor
final class SidebarPinDragUITests: XCTestCase {
    func testMove() async throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        let base = env["SIM_BASE_URL"] ?? "http://127.0.0.1:\(pad ? 41183 : 41182)"
        XCTAssertEqual(URL(string: base)?.host, "127.0.0.1")
        let appearance = env["SIM_APPEARANCE"] ?? (pad ? "dark" : "light")
        XCUIDevice.shared.orientation = pad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        // This fixture uses a separate Hub with the same session IDs as the composer
        // fixture. Preserve its scope across the relaunch at the end of this test.
        app.launchArguments = ["-base", base, "-token", "mock", "-appearance", appearance,
                               "-noNotifyPrompt", "YES", "-hubScope", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))
        if !pad { app.buttons["Chats"].firstMatch.tap() }
        let host = "Fast Pipeline Swarm"
        let source = "Release Checklist"
        func row(_ title: String) -> XCUIElement {
            app.cells.containing(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
        }
        func shot(_ label: String) throws {
            let screenshot = XCUIScreen.main.screenshot()
            let attachment = XCTAttachment(screenshot: screenshot)
            attachment.name = "sidebar-\(label)"
            attachment.lifetime = .keepAlways
            add(attachment)
            if let path = env["SIM_SHOT_DIR"], !path.isEmpty {
                let output = URL(fileURLWithPath: path, isDirectory: true)
                try screenshot.pngRepresentation.write(to: output.appendingPathComponent("sidebar-\(label).png"))
            }
        }
        func drag(_ from: String, _ to: String, y: CGFloat = 0.5, dx: CGFloat = 0) {
            let start = row(from).coordinate(withNormalizedOffset: CGVector(dx: 0.80, dy: 0.5))
            let end = row(to).coordinate(withNormalizedOffset: CGVector(dx: 0.80, dy: y))
                .withOffset(CGVector(dx: dx, dy: 0))
            start.press(forDuration: 0.8, thenDragTo: end, withVelocity: 160, thenHoldForDuration: 1)
        }
        let reorder = app.buttons["Reorder"].firstMatch
        XCTAssertTrue(reorder.waitForExistence(timeout: 10))
        XCTAssertTrue(row(source).waitForExistence(timeout: 5))
        app.buttons["Fold pinned chats"].firstMatch.tap()
        reorder.tap()
        try shot("folded")
        drag(source, host)
        try shot("nested")
        XCTAssertTrue(row("ui-builder").waitForExistence(timeout: 3))
        XCTAssertLessThan(row("ui-builder").frame.midY, row(source).frame.midY)
        app.buttons["Done"].firstMatch.tap()
        app.buttons["Fold pinned chats"].firstMatch.tap()
        XCTAssertTrue(row(source).waitForNonExistence(timeout: 4), "a folded host hides the dropped chat")
        app.buttons["Expand pinned chats"].firstMatch.tap()
        XCTAssertTrue(row(source).waitForExistence(timeout: 4))
        reorder.tap()
        drag(source, "ui-builder", y: 0.1)
        XCTAssertLessThan(row(source).frame.midY, row("ui-builder").frame.midY)
        try shot("sorted")
        drag(source, "ui-builder", dx: -60)
        app.buttons["Done"].firstMatch.tap()
        app.buttons["Fold pinned chats"].firstMatch.tap()
        XCTAssertTrue(row("ui-builder").waitForNonExistence(timeout: 4))
        XCTAssertTrue(row(source).exists, "outdented chat stays visible")
        try shot("promoted")
        reorder.tap()
        drag(source, "Wiki")
        XCTAssertLessThan(row(host).frame.midY, row(source).frame.midY)
        XCTAssertLessThan(row(source).frame.midY, row("Table Layout Notes").frame.midY)
        app.buttons["Done"].firstMatch.tap()
        row(source).press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["Unpin"].firstMatch.waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["Rename"].firstMatch.exists)
        XCTAssertTrue(app.buttons["Change Avatar"].firstMatch.exists)
        XCTAssertTrue(app.buttons["Copy Link"].firstMatch.exists)
        XCTAssertFalse(app.buttons["Find in Chat"].exists)
        XCTAssertFalse(app.buttons["Review Unconfirmed Messages…"].exists)
        XCTAssertFalse(app.buttons["Move Pin"].exists)
        XCTAssertFalse(app.buttons["Recycle Context"].exists)
        XCTAssertFalse(app.buttons["Pin Under…"].exists)
        XCTAssertFalse(app.buttons["Kill"].exists)
        try shot("menu")
        let alert = app.alerts.firstMatch
        app.buttons["Archive"].firstMatch.tap()
        XCTAssertTrue(row(source).waitForNonExistence(timeout: 5))
        XCTAssertFalse(alert.exists)

        // Keep a different conversation selected from the row we swipe.
        app.buttons["Expand pinned chats"].firstMatch.tap()
        row(host).tap()
        let progress = app.buttons["Progress 1/4"].firstMatch
        XCTAssertTrue(progress.waitForExistence(timeout: 10))
        let chatBar = app.navigationBars[host]
        let chatsButton = chatBar.buttons["Chats"].firstMatch
        if !pad {
            // The new composer can appear while the drawer is still sliding away.
            // Establish a fully closed reference before measuring the next open.
            XCTAssertTrue(chatBar.wait(for: \.frame.minX, toEqual: app.frame.minX, timeout: 5),
                          "selecting a chat did not close the drawer")
        }
        let closedBar = pad ? CGRect.zero : chatBar.frame
        if !pad { chatsButton.tap() }
        @MainActor func session(_ id: String) async throws -> [String: Any] {
            let url = try XCTUnwrap(URL(string: base + "/v1/sessions/" + id))
            let (data, _) = try await URLSession.shared.data(from: url)
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            return try XCTUnwrap(json["session"] as? [String: Any])
        }
        let removed = try await session("chat-demo-1")
        XCTAssertEqual(removed["pin"] as? String, "none")
        let initial = try await session("worker-demo-1")
        XCTAssertEqual(initial["working"] as? Bool, true)
        XCTAssertEqual(initial["pin"] as? String, "coordinator")
        XCTAssertTrue(row("ui-builder").waitForExistence(timeout: 5))
        func swipe(_ child: XCUIElement, to x: CGFloat) {
            let start = child.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5))
            let end = child.coordinate(withNormalizedOffset: CGVector(dx: x, dy: 0.5))
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: 380, thenHoldForDuration: 0.25)
        }
        swipe(row("ui-builder"), to: 0.38)
        let action = app.buttons["Archive"].firstMatch
        XCTAssertTrue(action.waitForExistence(timeout: 4))
        try shot("swipe")
        // Dismissing a short swipe must not run the action.
        row("ui-builder").tap()
        XCTAssertTrue(action.waitForNonExistence(timeout: 4))
        XCTAssertTrue(row("ui-builder").exists)
        let cancelled = try await session("worker-demo-1")
        XCTAssertEqual(cancelled["working"] as? Bool, true)
        XCTAssertEqual(cancelled["pin"] as? String, "coordinator")
        swipe(row("ui-builder"), to: 0.98)
        XCTAssertTrue(row("ui-builder").waitForNonExistence(timeout: 5))
        XCTAssertTrue(row(host).exists)
        let archived = try await session("worker-demo-1")
        XCTAssertEqual(archived["working"] as? Bool, false)
        XCTAssertEqual(archived["pin"] as? String, "none")
        let history = try XCTUnwrap(initial["items"] as? NSArray)
        XCTAssertGreaterThan(history.count, 0)
        XCTAssertEqual(archived["items"] as? NSArray, history)
        let untouched = try await session("coord-demo-1")
        XCTAssertEqual(untouched["working"] as? Bool, true)
        XCTAssertEqual(untouched["pin"] as? String, "toplevel")
        XCTAssertFalse(alert.exists)
        try shot("archived")

        swipe(row("Table Layout Notes"), to: 0.38)
        XCTAssertTrue(action.waitForExistence(timeout: 4))
        action.tap()
        XCTAssertTrue(row("Table Layout Notes").waitForNonExistence(timeout: 5))
        let table = try await session("chat-demo-2")
        XCTAssertEqual(table["pin"] as? String, "none")
        XCTAssertFalse(alert.exists)

        // The selected chat must stay open until we archive that exact chat.
        if !pad {
            // Check the mounted chat before tapping its selected row to close the drawer.
            XCTAssertTrue(chatBar.exists)
            XCTAssertTrue(progress.exists)
            XCTAssertGreaterThan(chatBar.frame.minX, closedBar.minX)
            row(host).tap()
            // SwiftUI keeps the transparent drawer's cells in the AX tree. Check the
            // actual chat position and hit targets on both sides of the screen.
            XCTAssertTrue(chatBar.wait(for: \.frame, toEqual: closedBar, timeout: 5))
            XCTAssertTrue(chatsButton.isHittable)
        }
        XCTAssertTrue(progress.waitForExistence(timeout: 5) && progress.isHittable)
        if pad {
            // A single Backspace cannot clear two characters without Select All.
            let input = app.textViews["composer-input"].firstMatch
            XCTAssertTrue(input.waitForExistence(timeout: 5) && input.isHittable)
            XCTAssertEqual(input.value as? String ?? "", "")
            input.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 6))
            app.typeKey("x", modifierFlags: [])
            XCTAssertEqual((input.value as? String)?.lowercased(), "x")
            app.typeKey("y", modifierFlags: [])
            XCTAssertEqual((input.value as? String)?.lowercased(), "xy")
            app.typeKey("a", modifierFlags: .command)
            // Send the editing key through the active keyboard. A separate
            // hardware Delete event can be dropped while the selection changes.
            app.typeText(XCUIKeyboardKey.delete.rawValue)
            XCTAssertTrue(input.exists)
            XCTAssertEqual(input.value as? String ?? "", "")
            app.typeKey("A", modifierFlags: [.command, .shift])
        } else {
            // The live capsule opens Steps. The agent menu is now on the
            // native title, outside the transcript and its scrolling content.
            let status = app.webViews.buttons["Inspect live steps"].firstMatch
            XCTAssertTrue(status.waitForExistence(timeout: 5) && status.isHittable)
            XCTAssertFalse(app.webViews.buttons["Progress and steps"].exists)
            status.tap()
            let close = app.buttons["Close"].firstMatch
            XCTAssertTrue(close.waitForExistence(timeout: 5) && close.isHittable)
            XCTAssertFalse(app.webViews.staticTexts["Verify device click flows"].firstMatch.exists)
            try shot("read-only-status")
            close.tap()
            XCTAssertTrue(close.waitForNonExistence(timeout: 5))
            XCTAssertEqual(progress.value as? String, "collapsed")
            let avatar = chatBar.buttons[host].firstMatch
            XCTAssertTrue(avatar.waitForExistence(timeout: 5) && avatar.isHittable)
            avatar.press(forDuration: 0.8)
            let menuAction = app.buttons["Archive"].firstMatch
            XCTAssertTrue(menuAction.waitForExistence(timeout: 5))
            XCTAssertEqual(menuAction.label, "Archive")
            XCTAssertTrue(app.buttons["Find in Chat"].firstMatch.exists)
            XCTAssertTrue(app.buttons["Recycle Context"].firstMatch.exists)
            XCTAssertTrue(app.buttons["Copy"].firstMatch.exists)
            XCTAssertFalse(app.buttons["Copy ID"].exists)
            try shot("avatar-menu")
            menuAction.tap()
        }
        let home = app.navigationBars.staticTexts["Everything"].firstMatch
        XCTAssertTrue(home.waitForExistence(timeout: 6), "Archived conversation still open after Archive")
        XCTAssertFalse(alert.exists)
        XCTAssertFalse(progress.exists)
        try shot("home")
        let stopped = try await session("coord-demo-1")
        XCTAssertEqual(stopped["working"] as? Bool, false)
        XCTAssertEqual(stopped["pin"] as? String, "none")
        XCTAssertEqual(stopped["items"] as? NSArray, untouched["items"] as? NSArray)

        app.terminate()
        app.launch()
        XCTAssertTrue(home.waitForExistence(timeout: 20))
        if !pad { app.buttons["Chats"].firstMatch.tap() }
        XCTAssertTrue(row("Long Transcript").waitForExistence(timeout: 5))
        for title in [host, source, "ui-builder", "Table Layout Notes"] {
            XCTAssertFalse(row(title).exists)
        }
        try shot("relaunch")
    }
}
