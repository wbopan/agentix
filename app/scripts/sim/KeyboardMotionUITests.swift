import Foundation
import XCTest

/// iPhone with a software keyboard. Compare the screen recording with the page
/// positions here. A correct position after layout cannot catch mid-animation occlusion.
@MainActor
final class KeyboardMotionUITests: XCTestCase {
    func testKeyboardMotion() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        let dir = URL(fileURLWithPath: env["SIM_SHOT_DIR"] ?? NSTemporaryDirectory())
        let app = XCUIApplication()
        app.launchArguments = ["-base", env["SIM_BASE_URL"] ?? "http://127.0.0.1:41180", "-token", "mock",
                               "-appearance", env["SIM_APPEARANCE"] ?? "dark", "-paneTabs", "",
                               "-noNotifyPrompt", "YES", "-open", "chat-long-1", "-motionProbe", "YES"]
        let started = CACurrentMediaTime()
        app.launch()
        let voice = app.buttons["Voice input"].firstMatch
        let kb = app.keyboards.firstMatch
        XCTAssertTrue(voice.waitForExistence(timeout: 25))
        func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }
        func probe() throws -> [Substring] {
            let log = try String(contentsOfFile: "/tmp/swarm-motion-probe.log", encoding: .utf8)
            return log.split(separator: "\n").filter { (Double($0.prefix(while: { $0 != " " })) ?? 0) >= started }
        }
        var readingY: Int?
        func shot(_ name: String) throws {
            wait(1)
            try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(name).png"))
            guard name == "reading" || ["bottom", "again", "history"].contains(where: { name.hasPrefix($0) }) else { return }
            let sample = try XCTUnwrap(probe().last { $0.contains(" page raf=") })
            let y = try XCTUnwrap(sample.split(separator: " ").first { $0.hasPrefix("y=") })
            let pair = y.dropFirst(2).split(separator: "/")
            XCTAssertEqual(pair.count, 2)
            let offset = try XCTUnwrap(pair.first.flatMap { Int($0) })
            let end = try XCTUnwrap(pair.last.flatMap { Int($0) })
            XCTAssertGreaterThan(end, 0)
            if name == "reading" {
                XCTAssertLessThan(offset, end)
                readingY = offset
            }
            XCTAssertEqual(offset, readingY ?? end, accuracy: 1, name)
        }
        func cycle(_ name: String) throws {
            XCTAssertFalse(kb.exists)
            let rest = voice.frame
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: rest.minX - 120, dy: rest.minY - 28)).tap()
            XCTAssertTrue(kb.waitForExistence(timeout: 5))
            try shot(name + "-up")
            XCTAssertLessThan(voice.frame.maxY, kb.frame.minY)
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.35)).tap()
            XCTAssertTrue(kb.waitForNonExistence(timeout: 5))
            try shot(name + "-down")
            XCTAssertEqual(voice.frame.midY, rest.midY, accuracy: 1)
        }
        // The composer is native and exists at once; the page behind it is ready later.
        let readyBy = Date().addingTimeInterval(40)
        while try !probe().contains(where: { $0.contains(" ready ") }), Date() < readyBy { wait(0.5) }
        XCTAssertTrue(try probe().contains { $0.contains(" ready ") }, "the page never got ready")
        wait(2)
        if kb.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.35)).tap()
            XCTAssertTrue(kb.waitForNonExistence(timeout: 5))
        }
        try shot("start")
        let cyclesStart = CACurrentMediaTime()
        try cycle("bottom")
        try cycle("again")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)).press(forDuration: 0.1,
            thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.73)))
        wait(2)
        try shot("reading")
        try cycle("history")
        // An interactive swipe down: the composer rides the keyboard under the finger, frame by frame
        // (its model position moves with the drag, not only in the animation after the finger lifts).
        do {
            let rest = voice.frame
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: rest.minX - 120, dy: rest.minY - 28)).tap()
            XCTAssertTrue(kb.waitForExistence(timeout: 5))
            wait(1)
            let swipeStart = CACurrentMediaTime()
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            from.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)),
                       withVelocity: 300, thenHoldForDuration: 0.3)
            wait(1.5)
            if kb.exists {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.35)).tap()
                XCTAssertTrue(kb.waitForNonExistence(timeout: 5))
            }
            try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("swipe-down.png"))
            XCTAssertEqual(voice.frame.midY, rest.midY, accuracy: 1, "the composer did not come back to rest after a swipe down")
            let dragged = Set(try probe().filter { (Double($0.prefix(while: { $0 != " " })) ?? 0) >= swipeStart }
                .compactMap { line -> Int? in
                    guard line.contains(" keyboard composer foot "),
                          let model = line.split(separator: " ").first(where: { $0.hasPrefix("model=") }),
                          let v = Double(model.dropFirst(6)), v > 10, v < 290 else { return nil }
                    return Int(v)
                })
            XCTAssertGreaterThanOrEqual(dragged.count, 3, "the composer did not follow the keyboard under the finger")
        }
        // The composer rides the keyboard: in every frame the probe saw (taps, the history, the swipe), its foot is where the keyboard's
        // top is drawn, never under it and never ahead of it.
        let feet = try probe().filter { (Double($0.prefix(while: { $0 != " " })) ?? 0) >= cyclesStart }.compactMap { line -> (Double, Double)? in
            guard line.contains(" keyboard composer foot ") else { return nil }
            let words = line.split(separator: " ")
            guard let foot = words.firstIndex(of: "foot").flatMap({ Double(words[$0 + 1]) }),
                  let kb = words.first(where: { $0.hasPrefix("kb=") }).flatMap({ Double($0.dropFirst(3)) }) else { return nil }
            return (foot, kb)
        }
        XCTAssertGreaterThan(feet.count, 20, "no intermediate composer frames")
        let off = feet.filter { $0.0 < $0.1 - 3 || $0.0 > $0.1 + 40 }
        XCTAssertTrue(off.isEmpty, "the composer left the keyboard (foot, keyboard) in \(off.count) of \(feet.count) frames: \(off.prefix(6))")
        for name in ["short", "home"] {
            app.terminate()
            let index = try XCTUnwrap(app.launchArguments.firstIndex(of: "-open"))
            if name == "short" {
                app.launchArguments[index + 1] = "chat-demo-2"
            } else {
                app.launchArguments.removeSubrange(index...index + 1)
            }
            app.launch()
            XCTAssertTrue(voice.waitForExistence(timeout: 25))
            wait(2)
            if kb.exists {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.35)).tap()
                XCTAssertTrue(kb.waitForNonExistence(timeout: 5))
            }
            try shot(name + "-rest")
            try cycle(name)
        }
        let lines = try probe()
        XCTAssertTrue(lines.contains { $0.contains(" page raf=") })
        try lines.joined(separator: "\n").write(to: dir.appendingPathComponent("motion.log"), atomically: true, encoding: .utf8)
    }
}
