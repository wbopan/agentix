import Foundation
import XCTest

/// The composer must never show above its place when voice input ends or another chat opens with the
/// keyboard coming up. The app runs with `-motionProbe YES`, which logs the dock's
/// top on screen every frame it changes (`page … dock=`); the test marks each step in the same log and
/// fails when the dock showed more than 12 pt above where it settled.
@MainActor
final class ComposerStillUITests: XCTestCase {
    private let logPath = "/tmp/swarm-motion-probe.log"
    private func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

    private func note(_ line: String) {
        let data = Data("\(String(format: "%.3f", CACurrentMediaTime())) STEP \(line)\n".utf8)
        if let h = FileHandle(forWritingAtPath: logPath) { h.seekToEndOfFile(); h.write(data); try? h.close() }
        else { FileManager.default.createFile(atPath: logPath, contents: data) }
    }

    func testComposerStill() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        let offset = (try? Data(contentsOf: URL(fileURLWithPath: logPath)).count) ?? 0
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "light", "-paneTabs", "", "-noNotifyPrompt", "YES",
                               "-motionProbe", "YES"]
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25), "the composer did not load")
        wait(2)

        func keyboardDown() {
            guard app.keyboards.firstMatch.exists else { return }
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5)).tap()
            wait(1.2)
        }
        func keyboardUp() {
            let plus = app.buttons["Add photos or files"].firstMatch
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: plus.frame.maxX + 120, dy: plus.frame.minY - 28)).tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 5)
            wait(1.2)
        }
        func open(_ title: String) {
            if !isPad {
                let chats = app.buttons["Chats"].firstMatch
                XCTAssertTrue(chats.waitForExistence(timeout: 10))
                chats.tap()
                wait(1)
            }
            guard let row = app.cells.matching(NSPredicate(format: "label BEGINSWITH %@", title)).allElementsBoundByIndex
                .first(where: { $0.isHittable }) else { XCTFail("no row \(title)"); return }
            row.tap()
        }
        func dictate(_ finish: String) {
            if voice.exists {
                voice.tap()
            } else {
                app.buttons["Add photos or files"].firstMatch.tap()
                let item = app.buttons["Voice input"].firstMatch
                XCTAssertTrue(item.waitForExistence(timeout: 5) && item.isHittable)
                item.tap()
            }
            let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
            if allow.waitForExistence(timeout: 2) { allow.tap() }
            let button = app.buttons[finish].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 8), "recording did not start")
            wait(2.5)
            note("begin voice-\(finish)")
            button.tap()
        }

        keyboardDown()
        open("Fast Pipeline Swarm"); wait(1.5); keyboardDown(); wait(1)

        dictate("Stop recording"); wait(3); note("end"); keyboardDown()
        dictate("Stop and send"); wait(3); note("end"); keyboardDown()

        note("begin switch-1"); open("Release Checklist"); wait(3); note("end"); keyboardDown()
        note("begin switch-2"); open("Fast Pipeline Swarm"); wait(3); note("end"); keyboardDown()
        keyboardUp()
        note("begin switch-keyboard"); open("Release Checklist"); wait(3); note("end"); keyboardDown()

        // Every frame the dock's top moved inside a step, from the page's own probe.
        let data = try Data(contentsOf: URL(fileURLWithPath: logPath))
        let log = String(decoding: data.dropFirst(offset), as: UTF8.self)
        var step: String?
        var tops: [String: [Int]] = [:]
        for line in log.split(separator: "\n") {
            if let r = line.range(of: "STEP begin ") { step = String(line[r.upperBound...]); continue }
            if line.contains("STEP end") { step = nil; continue }
            guard let s = step else { continue }
            if line.contains(" page raf="), let r = line.range(of: " dock=") {
                let top = Int(line[r.upperBound...].prefix { $0.isNumber || $0 == "-" }) ?? 0
                tops[s, default: []].append(top)
            }
        }
        XCTAssertFalse(tops.isEmpty, "No dock samples recorded")
        for (s, list) in tops.sorted(by: { $0.key < $1.key }) {
            note("tops \(s) \(list)")
            // The dock may ride the keyboard down and settle; it must never jump back up on the way.
            // (The page is full size, so a step that starts with the keyboard up starts with the dock
            // at the keyboard; one that starts at rest must stay there.)
            var lowest = -100_000
            var jumps: [Int] = []
            for top in list {
                if top < lowest - 12 { jumps.append(top) }
                lowest = max(lowest, top)
            }
            XCTAssertTrue(jumps.isEmpty, "\(s): the composer jumped back up: \(list)")
        }
    }
}
