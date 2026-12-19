import Foundation

/// Decides when the phone was shaken on purpose (a shake opens a bug report, DESIGN.md "Report a Bug").
/// UIKit's own `.motionShake` fired on a phone slipped into a pocket, so the app reads the
/// accelerometer itself (`ShakeMonitor`) and asks this for a deliberate back-and-forth shake:
/// at least `lobes` swings of `peak` g or more in alternating directions, each `minGap` to `maxGap` apart,
/// all inside `window` seconds.
///
/// Why this rules out pockets, walking and knocks: a knock is one swing (its ringing comes back within
/// `minGap` and is ignored); walking and running push hard one way only, since along gravity the phone can
/// fall back at most 1 g; a slow sway or a 1.5 g wobble never reaches `peak`.
///
/// It only listens while `arm(at:)` has been called and `settle` seconds have passed since: after the app
/// becomes active and after the bug report sheet closes. After a shake it is quiet for `cooldown` seconds.
/// Pure (times in seconds, accelerations in g with gravity removed) so `scripts/shake-detector-tests.swift`
/// runs it without a device.
public struct ShakeDetector {
    public static let peak = 2.0
    public static let lobes = 3
    public static let minGap = 0.1
    public static let maxGap = 0.4
    public static let window = 0.8
    public static let settle = 1.0
    public static let cooldown = 2.0

    /// One swing past `peak`: when it was strongest, and its direction (unit vector).
    public struct Lobe: Equatable {
        public var t: Double
        public var size: Double
        public var x: Double, y: Double, z: Double

        public init(t: Double, size: Double, x: Double, y: Double, z: Double) {
            self.t = t
            self.size = size
            self.x = x
            self.y = y
            self.z = z
        }
    }

    private var armedAt: Double?
    private var quietUntil = 0.0
    /// The swing being measured now (the samples are still past `peak`).
    private var current: Lobe?
    /// Swings so far that alternate direction, oldest first.
    public private(set) var swings: [Lobe] = []

    /// Starts listening: the app became active, or the sheet closed. Nothing counts for `settle` seconds.
    public mutating func arm(at t: Double) {
        armedAt = t
        reset()
    }

    /// Stops listening: the app left the foreground, or the sheet is open.
    public mutating func disarm() {
        armedAt = nil
        reset()
    }

    public var armed: Bool { armedAt != nil }

    private mutating func reset() {
        current = nil
        swings = []
    }

    /// One accelerometer sample. Returns true when it completes a deliberate shake.
    public mutating func add(t: Double, x: Double, y: Double, z: Double) -> Bool {
        guard let armedAt, t - armedAt >= Self.settle, t >= quietUntil else {
            reset()
            return false
        }
        let size = (x * x + y * y + z * z).squareRoot()
        if size >= Self.peak {
            let sample = Lobe(t: t, size: size, x: x / size, y: y / size, z: z / size)
            if let c = current, dot(c, sample) > 0 {
                if size > c.size { current = sample }
            } else {
                if let c = current { finish(c) }
                current = sample
            }
            return false
        }
        guard let c = current else {
            if let last = swings.last, t - last.t > Self.maxGap { swings = [] }
            return false
        }
        current = nil
        finish(c)
        if swings.count >= Self.lobes {
            reset()
            quietUntil = t + Self.cooldown
            return true
        }
        return false
    }

    /// Adds a finished swing to the sequence, or starts the sequence over with it.
    private mutating func finish(_ lobe: Lobe) {
        guard let last = swings.last else { swings = [lobe]; return }
        let gap = lobe.t - last.t
        // Ringing after a knock: too soon to be a hand's swing back. Ignored.
        if gap < Self.minGap { return }
        if gap > Self.maxGap || dot(last, lobe) > -0.5 {
            swings = [lobe]
            return
        }
        swings.append(lobe)
        while let first = swings.first, lobe.t - first.t > Self.window { swings.removeFirst() }
    }

    private func dot(_ a: Lobe, _ b: Lobe) -> Double { a.x * b.x + a.y * b.y + a.z * b.z }

    public init() {}
}
