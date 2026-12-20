import AgentixCore
import Darwin
import Foundation
import MetricKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Records why the app died and sends it on the next launch as a telemetry event (kind `crash`).
///
/// Three things are kept in Library/Caches/crash: the backtrace written by a signal handler
/// (`backtrace.txt`, frames as `Swarm + offset`, symbolicated against the build's dSYM), the
/// process's stderr (`stderr.txt`, where the Swift runtime prints "Fatal error: …" before it
/// traps), and the last telemetry events before the crash (`trail.jsonl`). MetricKit's crash
/// diagnostics, which iOS hands over on a later launch, go out as `crash_metrickit`.
enum CrashReport {
    private static let dir: URL = {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let d = base.appendingPathComponent("crash", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }()
    private static var backtraceURL: URL { dir.appendingPathComponent("backtrace.txt") }
    private static var stderrURL: URL { dir.appendingPathComponent("stderr.txt") }
    private static var trailURL: URL { dir.appendingPathComponent("trail.jsonl") }
    private static var oldTrailURL: URL { dir.appendingPathComponent("trail-old.jsonl") }

    @MainActor private static var trail: FileHandle?
    @MainActor private static var trailLines = 0
    @MainActor private static let metrics = MetricsSubscriber()

    /// Call once at launch, before anything else can crash.
    @MainActor
    static func start() {
        savePrevious()
        installSignalHandlers()
#if !targetEnvironment(simulator)
        // Keep stderr in a file so a Swift runtime error message survives the crash.
        freopen(stderrURL.path, "w", stderr)
        setvbuf(stderr, nil, _IONBF, 0)
#endif
        FileManager.default.createFile(atPath: trailURL.path, contents: nil)
        trail = try? FileHandle(forWritingTo: trailURL)
        trailLines = 0
        try? FileManager.default.removeItem(at: oldTrailURL)
        MXMetricManager.shared.add(metrics)
    }

    /// Sends the reports of earlier crashes straight away (not with the batched telemetry, which a
    /// crash soon after launch would lose again) and deletes each one once the runner has it.
    @MainActor
    static func sendPending(_ api: API) {
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        for url in files where url.lastPathComponent.hasPrefix("pending-") {
            Task {
                guard let body = try? Data(contentsOf: url) else { return }
                if (try? await api.postRaw("/v1/telemetry", body: body, timeout: 30)) != nil {
                    try? FileManager.default.removeItem(at: url)
                }
            }
        }
    }

    /// Appends telemetry events to the on-disk trail, so the last ones before a crash are kept.
    @MainActor
    static func record(_ events: [[String: Any]]) {
        guard var trail else { return }
        if trailLines > 300 {
            try? trail.close()
            try? FileManager.default.removeItem(at: oldTrailURL)
            try? FileManager.default.moveItem(at: trailURL, to: oldTrailURL)
            FileManager.default.createFile(atPath: trailURL.path, contents: nil)
            guard let fresh = try? FileHandle(forWritingTo: trailURL) else { Self.trail = nil; return }
            trail = fresh
            Self.trail = fresh
            trailLines = 0
        }
        for e in events {
            guard let data = try? JSONSerialization.data(withJSONObject: e) else { continue }
            trail.write(data)
            trail.write(Data("\n".utf8))
            trailLines += 1
        }
    }

    /// Turns what the last run left behind, if it ended in a crash, into a telemetry batch on disk.
    @MainActor
    private static func savePrevious() {
        let fm = FileManager.default
        defer { try? fm.removeItem(at: backtraceURL) }
        guard let bt = try? String(contentsOf: backtraceURL, encoding: .utf8), !bt.isEmpty else { return }
        let modified = (try? fm.attributesOfItem(atPath: backtraceURL.path)[.modificationDate] as? Date) ?? Date()
        var event: [String: Any] = ["kind": "crash", "t": modified.timeIntervalSince1970,
                                    "backtrace": String(bt.prefix(24_000))]
        if let err = try? String(contentsOf: stderrURL, encoding: .utf8), !err.isEmpty {
            event["stderr"] = String(err.suffix(6_000))
        }
        let old = (try? String(contentsOf: oldTrailURL, encoding: .utf8)) ?? ""
        let cur = (try? String(contentsOf: trailURL, encoding: .utf8)) ?? ""
        event["trail"] = (old + cur).split(separator: "\n").suffix(100).joined(separator: "\n")
        let build = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
        let batch: [String: Any] = ["device": Telemetry.device, "build": build, "events": [event]]
        guard let data = try? JSONSerialization.data(withJSONObject: batch) else { return }
        try? data.write(to: dir.appendingPathComponent("pending-\(Int(modified.timeIntervalSince1970)).json"))
    }

    // MARK: Signal handler

    nonisolated(unsafe) private static var fd: Int32 = -1
    nonisolated(unsafe) private static var frames = UnsafeMutablePointer<UnsafeMutableRawPointer?>.allocate(capacity: 256)
    nonisolated(unsafe) private static var header = [UInt8](repeating: 0, count: 64)

    private static func installSignalHandlers() {
        for (i, b) in "signal ".utf8.enumerated() { header[i] = b }
        fd = open(backtraceURL.path, O_WRONLY | O_CREAT | O_TRUNC, 0o644)
        for sig in [SIGTRAP, SIGABRT, SIGSEGV, SIGBUS, SIGILL, SIGFPE] {
            signal(sig, crashSignalHandler)
        }
    }

    /// Only async-signal-safe calls: write the signal number and the raw frames, then die as before.
    fileprivate static func handle(_ sig: Int32) {
        if fd >= 0 {
            var n = 7  // "signal " is already in place
            if sig >= 10 { header[n] = UInt8(48 + sig / 10); n += 1 }
            header[n] = UInt8(48 + sig % 10); n += 1
            header[n] = 10; n += 1
            header.withUnsafeBufferPointer { _ = write(fd, $0.baseAddress, n) }
            let count = backtrace(frames, 256)
            backtrace_symbols_fd(frames, count, fd)
            close(fd)
            fd = -1
        }
        signal(sig, SIG_DFL)
        raise(sig)
    }
}

private func crashSignalHandler(_ sig: Int32) {
    CrashReport.handle(sig)
}

/// MetricKit delivers crash diagnostics (with symbol-free call stacks) on a later launch.
private final class MetricsSubscriber: NSObject, MXMetricManagerSubscriber {
    nonisolated func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for p in payloads {
            for c in p.crashDiagnostics ?? [] {
                let json = String(decoding: c.jsonRepresentation(), as: UTF8.self)
                Telemetry.log("crash_metrickit", ["json": String(json.prefix(60_000))])
            }
        }
    }
}
