import CoreGraphics
import Foundation

// Hold to talk: which target a held finger points at (Swarm/VoiceZone.swift, DESIGN.md "Composer copy and voice").
nonisolated(unsafe) var failed = 0
func check(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \(msg)\n", stderr)
        failed += 1
    }
}

let panel = CGRect(x: 16, y: 700, width: 370, height: 112)
let mid = panel.midX

// First touch: left of centre (past the bias) stops, near the centre sends, outside cancels.
check(VoiceZone.resolve(CGPoint(x: 60, y: 760), panel: panel, previous: nil) == .stop, "left half starts on Stop")
check(VoiceZone.resolve(CGPoint(x: mid - 20, y: 760), panel: panel, previous: nil) == .send, "near the centre starts on Send")
check(VoiceZone.resolve(CGPoint(x: 340, y: 760), panel: panel, previous: nil) == .send, "right half starts on Send")
check(VoiceZone.resolve(CGPoint(x: 200, y: 650), panel: panel, previous: nil) == .cancel, "above the panel starts on Cancel")

// Hysteresis across the split: a few points past the middle do not flip.
check(VoiceZone.resolve(CGPoint(x: mid - 10, y: 760), panel: panel, previous: .send) == .send, "Send holds within 14 pt")
check(VoiceZone.resolve(CGPoint(x: mid - 15, y: 760), panel: panel, previous: .send) == .stop, "Send flips past 14 pt")
check(VoiceZone.resolve(CGPoint(x: mid + 10, y: 760), panel: panel, previous: .stop) == .stop, "Stop holds within 14 pt")
check(VoiceZone.resolve(CGPoint(x: mid + 15, y: 760), panel: panel, previous: .stop) == .send, "Stop flips past 14 pt")

// Leaving above or to the sides cancels; the bottom edge never does.
check(VoiceZone.resolve(CGPoint(x: 300, y: panel.minY - 23), panel: panel, previous: .send) == .cancel, "above cancels")
check(VoiceZone.resolve(CGPoint(x: panel.minX - 27, y: 760), panel: panel, previous: .stop) == .cancel, "left side cancels")
check(VoiceZone.resolve(CGPoint(x: panel.maxX + 27, y: 760), panel: panel, previous: .send) == .cancel, "right side cancels")
check(VoiceZone.resolve(CGPoint(x: 300, y: panel.maxY + 80), panel: panel, previous: .send) == .send, "below the panel never cancels")

// Coming back from Cancel needs the hysteresis margin inside the out box.
check(VoiceZone.resolve(CGPoint(x: 300, y: panel.minY - 15), panel: panel, previous: .cancel) == .cancel, "Cancel holds near the edge")
check(VoiceZone.resolve(CGPoint(x: 300, y: panel.minY + 10), panel: panel, previous: .cancel) == .send, "back inside on the right sends")
check(VoiceZone.resolve(CGPoint(x: 60, y: panel.minY + 10), panel: panel, previous: .cancel) == .stop, "back inside on the left stops")

if failed > 0 {
    fputs("voice zone tests: \(failed) failed\n", stderr)
    exit(1)
}
print("voice zone tests: ok")
