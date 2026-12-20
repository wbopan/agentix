import Foundation
import XCTest

/// The composer dock must reach its place at the foot of the screen after everything that moves the
/// shared web view or the keyboard (its bottom corners cut off at the home
/// indicator's safe area). After each step the screenshot is read: the panel's lower edge must sit
/// `--rest-inset` above the screen's bottom, not at the safe area.
@MainActor
final class DockClipUITests: XCTestCase {
    private func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

    private func note(_ line: String) {
        let data = Data("STEP \(line)\n".utf8)
        let path = "/tmp/swarm-motion-probe.log"
        if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(data); try? h.close() }
        else { FileManager.default.createFile(atPath: path, contents: data) }
    }

    /// Points from the screen's bottom to the panel's lower edge, read up a column through the
    /// panel's middle: the first row that differs from the paper below it.
    private func panelGap(_ shot: XCUIScreenshot) -> CGFloat? {
        guard let cg = shot.image.cgImage else { return nil }
        let w = cg.width, h = cg.height
        let scale = CGFloat(h) / shot.image.size.height
        var px = [UInt8](repeating: 0, count: w * h * 4)
        guard let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        // Memory row 0 is the image's top.
        func rgb(_ x: Int, _ y: Int) -> (Int, Int, Int) {
            let i = (y * w + x) * 4
            return (Int(px[i]), Int(px[i + 1]), Int(px[i + 2]))
        }
        let x = w * 3 / 8
        let paper = rgb(x, h - 2)
        for y in stride(from: h - 2, to: h - Int(120 * scale), by: -1) {
            let p = rgb(x, y)
            if abs(p.0 - paper.0) + abs(p.1 - paper.1) + abs(p.2 - paper.2) > 12 {
                return CGFloat(h - 1 - y) / scale
            }
        }
        return nil
    }

    func testDockStaysWhole() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let offset = (try? Data(contentsOf: URL(fileURLWithPath: "/tmp/swarm-motion-probe.log")).count) ?? 0
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", "dark", "-paneTabs", "", "-noNotifyPrompt", "YES",
                               "-motionProbe", "YES"]
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(1.5)

        var gaps: [String] = []
        var expected: CGFloat?
        func check(_ name: String) {
            wait(1.2)
            let shot = XCUIScreen.main.screenshot()
            try? shot.pngRepresentation.write(to: dir.appendingPathComponent("iphone-dock-\(name).png"), options: .atomic)
            let gap = panelGap(shot)
            note("\(name) gap=\(gap.map { String(format: "%.1f", $0) } ?? "nil")")
            gaps.append("\(name)=\(gap.map { String(format: "%.0f", $0) } ?? "nil")")
            guard let gap else { XCTFail("\(name): no panel found at the bottom"); return }
            if let expected {
                XCTAssertEqual(gap, expected, accuracy: 3, "\(name): the panel's lower edge moved (cut off?)")
            } else {
                expected = gap
            }
        }
        func field() -> XCUICoordinate {
            let plus = app.buttons["Add photos or files"].firstMatch
            return app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: plus.frame.maxX + 120, dy: plus.frame.minY - 28))
        }
        func keyboardUp() {
            field().tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard did not come up")
            wait(1)
        }
        func keyboardDown() {
            guard app.keyboards.firstMatch.exists else { return }
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5)).tap()
            wait(1)
        }
        func openChat(_ title: String) {
            let chats = app.buttons["Chats"].firstMatch
            XCTAssertTrue(chats.waitForExistence(timeout: 10))
            chats.tap()
            wait(1)
            guard let row = app.cells.matching(NSPredicate(format: "label BEGINSWITH %@", title)).allElementsBoundByIndex
                .first(where: { $0.isHittable }) else { XCTFail("no row \(title)"); return }
            row.tap()
            wait(2.5)
            keyboardDown()
        }

        keyboardDown()
        check("00-home")
        openChat("Fast Pipeline Swarm")
        check("01-chat")
        keyboardUp(); keyboardDown()
        check("02-keyboard-cycle")
        keyboardUp()
        app.typeText("hello\n")
        wait(1)
        keyboardDown()
        check("03-send")
        // Background and back with the keyboard down.
        XCUIDevice.shared.press(.home); wait(2); app.activate(); wait(1.5)
        check("04-background")
        // Background with the keyboard up, back, then down.
        keyboardUp()
        XCUIDevice.shared.press(.home); wait(2); app.activate(); wait(1.5)
        keyboardDown()
        check("05-background-keyboard")
        // Lock with the keyboard up, unlock, then down.
        keyboardUp()
        // XCUITest has no public lock action. Run this probe with Simulator's Device menu.
        print("Lock the simulator now, then unlock it.")
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 30))
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        wait(1.5)
        keyboardDown()
        check("06-lock-keyboard")
        // Switch chats from the drawer with the keyboard up.
        keyboardUp()
        openChat("Release Checklist")
        check("07-switch-keyboard")

        // The probe logs the web view's frame against the window whenever it changes: a web view
        // that ends short of the window's foot by less than any keyboard is the cut-off composer.
        let data = try Data(contentsOf: URL(fileURLWithPath: "/tmp/swarm-motion-probe.log"))
        let log = String(decoding: data.dropFirst(offset), as: UTF8.self)
        let numbers = { (text: Substring) in text.split(whereSeparator: { !"0123456789.-".contains($0) }).compactMap { Double($0) } }
        let cut = log.split(separator: "\n").filter { line in
            guard let wv = line.range(of: " geom wv="), let win = line.range(of: " win="), let safe = line.range(of: " safe=") else { return false }
            let v = numbers(line[wv.upperBound..<win.lowerBound]), w = numbers(line[win.upperBound..<safe.lowerBound])
            guard v.count == 4, w.count == 4, v[2] >= w[2] - 1 else { return false }
            let short = (w[1] + w[3]) - (v[1] + v[3])
            return short > 0.5 && short < 120
        }
        XCTAssertTrue(cut.isEmpty, "the web view ended above the screen's foot:\n\(cut.prefix(5).joined(separator: "\n"))")
        note("gaps \(gaps.joined(separator: " "))")
        print("DOCKGAPS \(gaps.joined(separator: " "))")
    }
}
