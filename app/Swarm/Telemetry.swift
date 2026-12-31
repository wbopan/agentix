import Foundation
import os
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Timings and failures the app sees, sent to the runner's `POST /v1/telemetry` in batches and kept
/// there 15 days (`~/.local/share/agentix/telemetry.db` on the work Mac). Events that cannot be sent
/// wait in memory (at most 2000) and go with the next batch after exponential backoff.
@MainActor
final class Telemetry {
    static let shared = Telemetry()

    private var buffer: [[String: Any]] = []
    private var flushing = false
    private var backoffSeconds: Double = 0
    private var nextAllowedFlush: Date = .distantPast
    private var timer: Timer?
    var api: (@MainActor () -> API)?

    private let device = Telemetry.device

    /// True when the bundle identifier ends with `.beta` (for side-by-side beta builds).
    nonisolated static let isBeta = Bundle.main.bundleIdentifier?.hasSuffix(".beta") == true

    /// The `device` of telemetry and crash batches: the runner stores events as `<device>/<src>`,
    /// so Beta's are `iphone-beta/app`, the simulator's `sim-iphone/app`, and neither mixes with the phone's `iphone/app`.
    static var device: String {
#if os(macOS)
        let base = "mac"
#else
        let base = (Idiom.current == .pad) ? "ipad" : "iphone"
#endif
        let named = isBeta ? base + "-beta" : base
#if targetEnvironment(simulator)
        // Simulator runs (every agent's self-checks) stay out of the phone's numbers.
        return "sim-" + named
#else
        return named
#endif
    }
    private let build = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0

    private init() {
        timer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { _ in
            Task { @MainActor in Telemetry.shared.flush() }
        }
        HangWatch.start()
    }

    func resetForServerSwitch() {
        buffer.removeAll()
        flushing = false
        backoffSeconds = 0
        nextAllowedFlush = .distantPast
    }

    /// One event. `ms` is the duration or latency it measures, when it has one.
    nonisolated static func log(_ kind: String, scope: String = API.serverScope, session: String? = nil, ms: Double? = nil, _ data: [String: Any] = [:]) {
        var e = data
        e["t"] = Date().timeIntervalSince1970
        e["kind"] = kind
        if let session { e["session"] = session }
        if let ms { e["ms"] = (ms * 10).rounded() / 10 }
        let event = e as [String: Any]
        Trace.log(kind, event)
        let box = Box(event)
        Task { @MainActor in
            guard scope == API.serverScope else { return }
            Telemetry.shared.add([box.value])
        }
    }

    /// Events from the web view (already shaped, with `src: "web"`).
    func add(_ events: [[String: Any]]) {
        CrashReport.record(events)
        buffer.append(contentsOf: events)
        if buffer.count > 2000 { buffer.removeFirst(buffer.count - 2000) }
        if buffer.count >= 100, Date() >= nextAllowedFlush { flush() }
    }

    func flush() {
        guard !flushing, !buffer.isEmpty, Date() >= nextAllowedFlush, let api = api?() else { return }
        let batch = buffer
        buffer.removeAll()
        flushing = true
        let payloadBox = Box(["device": device, "build": build, "events": batch])
        Task {
            do {
                let encoded = try await Task.detached(priority: .utility) {
                    try JSONSerialization.data(withJSONObject: payloadBox.value)
                }.value
                try await api.postRaw("/v1/telemetry", body: encoded, timeout: 30)
                guard api.scope == API.serverScope else { return }
                backoffSeconds = 0
                nextAllowedFlush = .distantPast
            } catch {
                guard api.scope == API.serverScope else { return }
                // Keep them for the next try; newer events win when the buffer is full.
                buffer.insert(contentsOf: batch, at: 0)
                if buffer.count > 2000 { buffer.removeFirst(buffer.count - 2000) }
                backoffSeconds = backoffSeconds == 0 ? 15 : min(backoffSeconds * 2, 300)
                nextAllowedFlush = Date().addingTimeInterval(backoffSeconds)
            }
            flushing = false
        }
    }
}

/// Moves a non-Sendable dictionary across actor boundaries; it is never mutated after wrapping.
private struct Box: @unchecked Sendable {
    let value: [String: Any]
    init(_ value: [String: Any]) { self.value = value }
}

/// Notices when the main thread stops answering: while the app is active, a background thread asks
/// it to run a block every half second and records how late the answer came when that is over 250 ms.
enum HangWatch {
    private static let queue = DispatchQueue(label: "swarm.hangwatch", qos: .utility)
    private static let state = OSAllocatedUnfairLock(initialState: State())

    private struct State {
        var active = false
        var running = false
    }

    @MainActor
    static func start() {
        setActive(PlatformApp.isActive)
        NotificationCenter.default.addObserver(forName: PlatformApp.didBecomeActive, object: nil, queue: .main) { _ in
            setActive(true)
        }
        NotificationCenter.default.addObserver(forName: PlatformApp.willResignActive, object: nil, queue: .main) { _ in
            setActive(false)
        }
        NotificationCenter.default.addObserver(forName: PlatformApp.didEnterBackground, object: nil, queue: .main) { _ in
            setActive(false)
        }
    }

    private static func setActive(_ active: Bool) {
        let shouldStart = state.withLock { s -> Bool in
            s.active = active
            if active && !s.running {
                s.running = true
                return true
            }
            return false
        }
        if shouldStart {
            queue.asyncAfter(deadline: .now() + 0.5) { tick() }
        }
    }

    private static func tick() {
        let activeBefore = state.withLock { s -> Bool in
            if !s.active {
                s.running = false
                return false
            }
            return true
        }
        guard activeBefore else { return }

        let sent = DispatchTime.now()
        let answered = DispatchSemaphore(value: 0)
        DispatchQueue.main.async { answered.signal() }
        answered.wait()
        let ms = Double(DispatchTime.now().uptimeNanoseconds - sent.uptimeNanoseconds) / 1_000_000

        let activeAfter = state.withLock { s -> Bool in
            if !s.active {
                s.running = false
                return false
            }
            return true
        }
        // Over 20 s is the app coming back from suspension, not a hang (iOS kills a real one sooner).
        if activeAfter && ms > 250 && ms < 20_000 {
            Telemetry.log("hang", ms: ms)
        }
        if activeAfter {
            queue.asyncAfter(deadline: .now() + 0.5) { tick() }
        }
    }
}
