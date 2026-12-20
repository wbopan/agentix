import Foundation
import XCTest

/// Checks for a jumping page after switching to a long chat and finishing voice input.
/// Checks that neither the page scroll position (`scroll offset` / `page y=`) nor the composer dock
/// jumps away from the bottom when voice dictation finishes and focuses the composer.
@MainActor
final class VoiceDropUITests: XCTestCase {
    private let logPath = "/tmp/swarm-motion-probe.log"
    private func wait(_ s: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(s)) }

    private func note(_ line: String) {
        let data = Data("\(String(format: "%.3f", CACurrentMediaTime())) STEP \(line)\n".utf8)
        if let h = FileHandle(forWritingAtPath: logPath) { h.seekToEndOfFile(); h.write(data); try? h.close() }
        else { FileManager.default.createFile(atPath: logPath, contents: data) }
    }

    func testVoiceDropAfterSwitch() throws {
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

        func dictateStop(_ label: String, tapPreview: Bool = false) {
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
            let stopBtn = app.buttons["Stop recording"].firstMatch
            XCTAssertTrue(stopBtn.waitForExistence(timeout: 8), "recording did not start")
            wait(1.5)
            note("begin \(label)")
            if tapPreview {
                // Tap the voice preview field above the voice bar so editAfter=true focuses the composer.
                app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: stopBtn.frame.midX, dy: stopBtn.frame.minY - 36)).tap()
            } else {
                stopBtn.tap()
            }
            wait(2.0)
            note("end \(label)")
        }

        // Switch from Home -> Fast Pipeline Swarm -> Long Transcript, then dictate twice.
        open("Fast Pipeline Swarm"); wait(1.5)
        open("Long Transcript"); wait(2.0)
        dictateStop("voice-first", tapPreview: !isPad)
        dictateStop("voice-second", tapPreview: !isPad)

        // Switch away and back to Long Transcript, dictate again.
        open("Release Checklist"); wait(1.5)
        open("Long Transcript"); wait(2.0)
        dictateStop("voice-after-reswitch", tapPreview: !isPad)

        if let dir = env["SIM_SHOT_DIR"], !dir.isEmpty {
            let url = URL(fileURLWithPath: dir).appendingPathComponent("voice-drop-final.png")
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url)
        }

        let data = try Data(contentsOf: URL(fileURLWithPath: logPath))
        let log = String(decoding: data.dropFirst(offset), as: UTF8.self)
        var step: String?
        var scrollYs: [String: [Int]] = [:]
        var nativeYs: [String: [Int]] = [:]
        var dockTops: [String: [Int]] = [:]
        for raw in log.split(separator: "\n") {
            let line = String(raw)
            if let r = line.range(of: "STEP begin ") { step = String(line[r.upperBound...]); continue }
            if line.contains("STEP end ") { step = nil; continue }
            guard let s = step else { continue }
            if line.contains(" page raf=") {
                if let r = line.range(of: " y=") {
                    let y = Int(line[r.upperBound...].prefix { $0.isNumber || $0 == "-" }) ?? 0
                    scrollYs[s, default: []].append(y)
                }
                if let r = line.range(of: " dock=") {
                    let top = Int(line[r.upperBound...].prefix { $0.isNumber || $0 == "-" }) ?? 0
                    dockTops[s, default: []].append(top)
                }
            }
            if line.contains(" scroll offset={"), let r = line.range(of: " scroll offset={") {
                let rest = line[r.upperBound...]
                if let comma = rest.firstIndex(of: ",") {
                    let yPart = rest[rest.index(after: comma)...].trimmingCharacters(in: .whitespaces)
                    let yStr = yPart.prefix { $0.isNumber || $0 == "-" || $0 == "." }
                    if let yd = Double(yStr) { nativeYs[s, default: []].append(Int(yd.rounded())) }
                }
            }
        }
        func maxDrop(_ values: [Int]) -> Int {
            var peak = Int.min
            var worst = 0
            for v in values {
                if v > peak { peak = v }
                else { worst = max(worst, peak - v) }
            }
            return worst
        }
        for s in ["voice-first", "voice-second", "voice-after-reswitch"] {
            let ys = scrollYs[s] ?? []
            let nys = nativeYs[s] ?? []
            let tops = dockTops[s] ?? []
            XCTAssertFalse(ys.isEmpty && nys.isEmpty, "Missing scroll samples for \(s)")
            if let hi = ys.max(), hi > 1000 {
                let lo = ys.min() ?? hi
                XCTAssertGreaterThan(lo, 500, "\(s): page scrollY dropped near top (\(lo) vs \(hi)): \(ys)")
                XCTAssertLessThanOrEqual(maxDrop(ys), 40, "\(s): page scrollY jumped up by \(maxDrop(ys))px: \(ys)")
            }
            if let hiN = nys.max(), hiN > 1000 {
                let loN = nys.min() ?? hiN
                XCTAssertGreaterThan(loN, 500, "\(s): native scroll offset dropped near top (\(loN) vs \(hiN)): \(nys)")
                XCTAssertLessThanOrEqual(maxDrop(nys), 40, "\(s): native scroll offset jumped up by \(maxDrop(nys))px: \(nys)")
            }
            if let rest = tops.last {
                // On iPhone opening the keyboard shrinks bottom padding from home indicator (21pt) to 6pt (-15pt).
                let above = tops.filter { $0 < rest - 20 }
                XCTAssertTrue(above.isEmpty, "\(s): composer dock showed above settled \(rest): \(tops)")
            }
        }
    }
}
