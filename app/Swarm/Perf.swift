import AgentixCore
import Foundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// A measuring probe for performance work, compiled into Debug builds only and switched on with the
/// launch argument `-perf YES`. It counts named things (view bodies, events, messages to the page),
/// adds up named times, and watches the main run loop: how long it was busy, and each stretch that
/// ran past a frame. Every 10 s it appends one JSON line to `Documents/perf.jsonl` and logs it
/// (`PERF {...}`). In a Release build every call is an empty inline function.
///
/// Read it with `xcrun simctl get_app_container <device> com.example.agentix data`, then
/// `Documents/perf.jsonl`. docs/notes/swarm.md ("Performance pass") has the scenarios.
@MainActor
enum Perf {
#if DEBUG
    static let on = UserDefaults.standard.bool(forKey: "perf")
    private static var counts: [String: Int] = [:]
    private static var millis: [String: Double] = [:]
    private static var busy = 0.0
    private static var wokeAt = 0.0
    private static var stretches: [Double] = []
    private static var windowStart = CACurrentMediaTime()
    private static var started = false

    static func count(_ name: String, _ n: Int = 1) {
        guard on else { return }
        counts[name, default: 0] += n
    }

    static func time<T>(_ name: String, _ work: () throws -> T) rethrows -> T {
        guard on else { return try work() }
        let t = CACurrentMediaTime()
        defer {
            counts[name, default: 0] += 1
            millis[name, default: 0] += (CACurrentMediaTime() - t) * 1000
        }
        return try work()
    }

    /// Adds `ms` to a named time measured by the caller.
    static func add(_ name: String, _ ms: Double) {
        guard on else { return }
        counts[name, default: 0] += 1
        millis[name, default: 0] += ms
    }

    private static var begun: [String: Double] = [:]

    /// A time that spans calls: `begin` when it starts, `end` when it is over (a chat switch, from the
    /// tap to the page saying the new chat is painted).
    static func begin(_ name: String) {
        guard on else { return }
        begun[name] = CACurrentMediaTime()
    }

    static func end(_ name: String) {
        guard on, let t = begun.removeValue(forKey: name) else { return }
        let ms = (CACurrentMediaTime() - t) * 1000
        counts[name, default: 0] += 1
        millis[name, default: 0] += ms
        millis[name + "_max"] = max(millis[name + "_max"] ?? 0, ms)
    }

    /// Numbers the page measured itself (`perf.js`), merged under `web.`.
    static func merge(web: [String: Any]) {
        guard on else { return }
        for (key, value) in web {
            guard let number = (value as? NSNumber)?.doubleValue else { continue }
            if key.hasSuffix("_ms") { millis["web." + key.dropLast(3), default: 0] += number }
            else if key.hasSuffix("_max") { millis["web." + key] = max(millis["web." + key] ?? 0, number) }
            else { counts["web." + key, default: 0] += Int(number) }
        }
    }

    static func start() {
        guard on, !started else { return }
        started = true
        // Busy is the time between the run loop waking and going back to sleep.
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.allActivities.rawValue, true, 0) { _, activity in
            MainActor.assumeIsolated {
                let now = CACurrentMediaTime()
                if activity == .afterWaiting || activity == .entry {
                    wokeAt = now
                } else if activity == .beforeWaiting || activity == .exit, wokeAt > 0 {
                    let ms = (now - wokeAt) * 1000
                    busy += ms
                    if ms > 16.7 { stretches.append(ms) }
                    wokeAt = 0
                }
            }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { _ in
            MainActor.assumeIsolated { dump() }
        }
    }

    private static func dump() {
        let now = CACurrentMediaTime()
        let window = now - windowStart
        // A timer that fires twice in a row after a stall leaves no window to divide by (a NaN
        // share made JSONSerialization throw); its numbers go into the next line.
        guard window >= 1 else { return }
        windowStart = now
        var line: [String: Any] = [
            "t": Date().timeIntervalSince1970,
            "window_s": (window * 10).rounded() / 10,
            "main_busy_ms": busy.rounded(),
            "main_busy_pct": (busy / (window * 1000) * 1000).rounded() / 10,
            "over_16ms": stretches.count,
            "over_50ms": stretches.filter { $0 > 50 }.count,
            "over_100ms": stretches.filter { $0 > 100 }.count,
            "worst_ms": (stretches.max() ?? 0).rounded(),
            "counts": counts,
            "ms": millis.mapValues { ($0 * 10).rounded() / 10 },
        ]
        if let mark { line["mark"] = mark }
        busy = 0
        stretches.removeAll()
        counts.removeAll()
        millis.removeAll()
        guard let data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else { return }
        NSLog("PERF %@", text)
        let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("perf.jsonl")
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(Data((text + "\n").utf8))
            try? handle.close()
        } else {
            try? Data((text + "\n").utf8).write(to: url)
        }
    }

    /// A label for the lines that follow (the scenario being run).
    static var mark: String?
#else
    static let on = false
    @inline(__always) static func count(_ name: String, _ n: Int = 1) {}
    @inline(__always) static func time<T>(_ name: String, _ work: () throws -> T) rethrows -> T { try work() }
    @inline(__always) static func add(_ name: String, _ ms: Double) {}
    @inline(__always) static func begin(_ name: String) {}
    @inline(__always) static func end(_ name: String) {}
    @inline(__always) static func merge(web: [String: Any]) {}
    @inline(__always) static func start() {}
#endif
}
