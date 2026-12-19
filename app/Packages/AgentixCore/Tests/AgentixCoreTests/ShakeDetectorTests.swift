// Unit tests for ShakeDetector: only a deliberate back-and-forth shake opens a bug report, never a
// phone slipped into a pocket, a knock, walking or a gentle wobble.
import Foundation
import Testing
@testable import AgentixCore

private let rate = 30.0  // ShakeMonitor's sample rate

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
private func shake(amp: Double, hz: Double, start: Double) -> (Double) -> (Double, Double, Double) {
    { t in (amp * sin(2 * .pi * hz * (t - start)), 0, 0) }
}

private func armed(at t: Double = 0) -> ShakeDetector {
    var d = ShakeDetector()
    d.arm(at: t)
    return d
}

@Suite("Shake detector")
@MainActor
struct ShakeDetectorTests {
    @Test("A deliberate shake: 2.5–3 g back and forth at 3 Hz, three swings inside 0.6 s.")
    func aDeliberateShake253G() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 0.7, shake(amp: 2.8, hz: 3, start: 5))
        #expect(fired.count == 1, "a deliberate 2.8 g shake fires once: \(fired)")
        #expect((fired.first ?? 99) < 5.7, "it fires within 0.7 s: \(fired)")
    }

    @Test("A 2.5 g shake at 4 Hz fires")
    func shakeAt4Hz() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 0.8, shake(amp: 2.5, hz: 4, start: 5))
        #expect(fired.count == 1, "a 2.5 g shake at 4 Hz fires: \(fired)")
    }

    @Test("Diagonal, not along an axis.")
    func diagonalNotAlongAnAxis() {
        // Diagonal, not along an axis.
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 0.8) { t in
            let a = 2.6 * sin(2 * .pi * 3 * (t - 5))
            return (a * 0.6, a * 0.8, 0)
        }
        #expect(fired.count == 1, "a diagonal shake fires: \(fired)")
    }

    @Test("A single 3 g knock (dropping the phone into a pocket, onto a table), with its ringing.")
    func aSingle3GKnockDroppingThe() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 1.5) { t in
            let dt = t - 5.2
            guard dt >= 0, dt < 0.2 else { return (0.05, 0, 0) }
            return (0, 0, 3.2 * exp(-dt * 25) * cos(2 * .pi * 25 * dt))
        }
        #expect(fired.isEmpty, "a single 3 g knock never fires: \(fired)")
    }

    @Test("Two knocks the same way (sitting down, a step on stairs).")
    func twoKnocksTheSameWaySittingDown() {
        // Two knocks the same way (sitting down, a step on stairs).
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 1.5) { t in
            for k in [5.2, 5.5] where t >= k && t < k + 0.05 { return (0, 0, 3.0) }
            return (0, 0, 0)
        }
        #expect(fired.isEmpty, "knocks in one direction never fire: \(fired)")
    }

    @Test("Walking and running in a pocket: strong impacts one way, the fall back at most 1 g.")
    func walkingAndRunningInAPocketStrong() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 6) { t in
            let phase = (t - 5).truncatingRemainder(dividingBy: 0.37) / 0.37
            let z = phase < 0.15 ? 2.8 : -0.9
            return (0.3 * sin(2 * .pi * 1.35 * t), 0, z)
        }
        #expect(fired.isEmpty, "running with the phone in a pocket never fires: \(fired)")
    }

    @Test("Walking sway never fires")
    func walkingSwayNeverFires() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 6, shake(amp: 0.6, hz: 1.8, start: 5))
        #expect(fired.isEmpty, "walking sway never fires: \(fired)")
    }

    @Test("A slow or gentle wobble.")
    func aSlowOrGentleWobble() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 3, shake(amp: 1.5, hz: 3, start: 5))
        #expect(fired.isEmpty, "a 1.5 g wobble never fires: \(fired)")
    }

    @Test("A slow 2.6 g sway (swings 0.8 s apart) never fires")
    func slowSwayNeverFires() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 4, shake(amp: 2.6, hz: 0.6, start: 5))
        #expect(fired.isEmpty, "a slow 2.6 g sway (swings 0.8 s apart) never fires: \(fired)")
    }

    @Test("One swing there and back is not a shake: three swings are needed.")
    func oneSwingThereAndBackIsNot() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 1) { t in
            let dt = t - 5
            return dt < 1.0 / 3 ? (2.8 * sin(2 * .pi * 3 * dt), 0, 0) : (0, 0, 0)
        }
        #expect(fired.isEmpty, "one swing out and back never fires: \(fired)")
    }

    @Test("Cooldown: a long hard shake opens one report, not two.")
    func cooldownALongHardShakeOpensOne() {
        var d = armed()
        let fired = feed(&d, from: 5, seconds: 1.8, shake(amp: 3, hz: 3.5, start: 5))
        #expect(fired.count == 1, "a 1.8 s shake fires once: \(fired)")
        let later = feed(&d, from: 8, seconds: 0.8, shake(amp: 3, hz: 3.5, start: 8))
        #expect(later.count == 1, "a new shake after the cooldown fires again: \(later)")
    }

    @Test("Just back in the foreground (or the sheet just closed): nothing counts for 1 s.")
    func justBackInTheForegroundOrThe() {
        var d = armed(at: 10)
        let early = feed(&d, from: 10, seconds: 0.8, shake(amp: 3, hz: 3.5, start: 10))
        #expect(early.isEmpty, "a shake within 1 s of becoming active never fires: \(early)")
        let after = feed(&d, from: 11.2, seconds: 0.8, shake(amp: 3, hz: 3.5, start: 11.2))
        #expect(after.count == 1, "the same shake after 1 s fires: \(after)")
    }

    @Test("Swings straddling the settle time do not add up: the first half fell inside it.")
    func swingsStraddlingTheSettleTimeDoNot() {
        // Swings straddling the settle time do not add up: the first half fell inside it.
        var d = armed(at: 10)
        let fired = feed(&d, from: 10.7, seconds: 0.45, shake(amp: 3, hz: 3.5, start: 10.7))
        #expect(fired.isEmpty, "swings that began inside the settle time never fire: \(fired)")
    }

    @Test("Not armed (in the background, or the sheet is open): nothing fires.")
    func notArmedInTheBackgroundOrThe() {
        var d = ShakeDetector()
        let fired = feed(&d, from: 5, seconds: 1, shake(amp: 3, hz: 3.5, start: 5))
        #expect(fired.isEmpty, "an unarmed detector never fires: \(fired)")
        var e = armed()
        e.disarm()
        #expect(feed(&e, from: 5, seconds: 1, shake(amp: 3, hz: 3.5, start: 5)).isEmpty, "a disarmed detector never fires")
    }
}
