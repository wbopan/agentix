// Unit tests for ShakeDetector: only a deliberate back-and-forth shake opens a bug report, never a
// phone slipped into a pocket, a knock, walking or a gentle wobble.
// Run by scripts/agent-state-check.js, compiled with Swarm/ShakeDetector.swift.
import Foundation

nonisolated(unsafe) var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

let rate = 30.0  // ShakeMonitor's sample rate

/// Feeds `seconds` of samples from `accel(t)` (g, gravity removed) starting at `from`; returns when it fired.
@discardableResult
func feed(_ d: inout ShakeDetector, from: Double, seconds: Double, _ accel: (Double) -> (Double, Double, Double)) -> [Double] {
    var fired: [Double] = []
    let n = Int(seconds * rate)
    for i in 0..<n {
        let t = from + Double(i) / rate
        let (x, y, z) = accel(t)
        if d.add(t: t, x: x, y: y, z: z) { fired.append(t) }
    }
    return fired
}

/// A side-to-side shake along x: `amp` g at `hz` swings a second.
func shake(amp: Double, hz: Double, start: Double) -> (Double) -> (Double, Double, Double) {
    { t in (amp * sin(2 * .pi * hz * (t - start)), 0, 0) }
}

func armed(at t: Double = 0) -> ShakeDetector {
    var d = ShakeDetector()
    d.arm(at: t)
    return d
}

// A deliberate shake: 2.5–3 g back and forth at 3 Hz, three swings inside 0.6 s.
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 0.7, shake(amp: 2.8, hz: 3, start: 5))
    check(fired.count == 1, "a deliberate 2.8 g shake fires once: \(fired)")
    check((fired.first ?? 99) < 5.7, "it fires within 0.7 s: \(fired)")
}
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 0.8, shake(amp: 2.5, hz: 4, start: 5))
    check(fired.count == 1, "a 2.5 g shake at 4 Hz fires: \(fired)")
}
do {
    // Diagonal, not along an axis.
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 0.8) { t in
        let a = 2.6 * sin(2 * .pi * 3 * (t - 5))
        return (a * 0.6, a * 0.8, 0)
    }
    check(fired.count == 1, "a diagonal shake fires: \(fired)")
}

// A single 3 g knock (dropping the phone into a pocket, onto a table), with its ringing.
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 1.5) { t in
        let dt = t - 5.2
        guard dt >= 0, dt < 0.2 else { return (0.05, 0, 0) }
        return (0, 0, 3.2 * exp(-dt * 25) * cos(2 * .pi * 25 * dt))
    }
    check(fired.isEmpty, "a single 3 g knock never fires: \(fired)")
}
do {
    // Two knocks the same way (sitting down, a step on stairs).
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 1.5) { t in
        for k in [5.2, 5.5] where t >= k && t < k + 0.05 { return (0, 0, 3.0) }
        return (0, 0, 0)
    }
    check(fired.isEmpty, "knocks in one direction never fire: \(fired)")
}

// Walking and running in a pocket: strong impacts one way, the fall back at most 1 g.
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 6) { t in
        let phase = (t - 5).truncatingRemainder(dividingBy: 0.37) / 0.37
        let z = phase < 0.15 ? 2.8 : -0.9
        return (0.3 * sin(2 * .pi * 1.35 * t), 0, z)
    }
    check(fired.isEmpty, "running with the phone in a pocket never fires: \(fired)")
}
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 6, shake(amp: 0.6, hz: 1.8, start: 5))
    check(fired.isEmpty, "walking sway never fires: \(fired)")
}

// A slow or gentle wobble.
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 3, shake(amp: 1.5, hz: 3, start: 5))
    check(fired.isEmpty, "a 1.5 g wobble never fires: \(fired)")
}
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 4, shake(amp: 2.6, hz: 0.6, start: 5))
    check(fired.isEmpty, "a slow 2.6 g sway (swings 0.8 s apart) never fires: \(fired)")
}

// One swing there and back is not a shake: three swings are needed.
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 1) { t in
        let dt = t - 5
        return dt < 1.0 / 3 ? (2.8 * sin(2 * .pi * 3 * dt), 0, 0) : (0, 0, 0)
    }
    check(fired.isEmpty, "one swing out and back never fires: \(fired)")
}

// Cooldown: a long hard shake opens one report, not two.
do {
    var d = armed()
    let fired = feed(&d, from: 5, seconds: 1.8, shake(amp: 3, hz: 3.5, start: 5))
    check(fired.count == 1, "a 1.8 s shake fires once: \(fired)")
    let later = feed(&d, from: 8, seconds: 0.8, shake(amp: 3, hz: 3.5, start: 8))
    check(later.count == 1, "a new shake after the cooldown fires again: \(later)")
}

// Just back in the foreground (or the sheet just closed): nothing counts for 1 s.
do {
    var d = armed(at: 10)
    let early = feed(&d, from: 10, seconds: 0.8, shake(amp: 3, hz: 3.5, start: 10))
    check(early.isEmpty, "a shake within 1 s of becoming active never fires: \(early)")
    let after = feed(&d, from: 11.2, seconds: 0.8, shake(amp: 3, hz: 3.5, start: 11.2))
    check(after.count == 1, "the same shake after 1 s fires: \(after)")
}
do {
    // Swings straddling the settle time do not add up: the first half fell inside it.
    var d = armed(at: 10)
    let fired = feed(&d, from: 10.7, seconds: 0.45, shake(amp: 3, hz: 3.5, start: 10.7))
    check(fired.isEmpty, "swings that began inside the settle time never fire: \(fired)")
}

// Not armed (in the background, or the sheet is open): nothing fires.
do {
    var d = ShakeDetector()
    let fired = feed(&d, from: 5, seconds: 1, shake(amp: 3, hz: 3.5, start: 5))
    check(fired.isEmpty, "an unarmed detector never fires: \(fired)")
    var e = armed()
    e.disarm()
    check(feed(&e, from: 5, seconds: 1, shake(amp: 3, hz: 3.5, start: 5)).isEmpty, "a disarmed detector never fires")
}

print(failures == 0 ? "shake detector tests: ok" : "shake detector tests: \(failures) failed")
exit(failures == 0 ? 0 : 1)
