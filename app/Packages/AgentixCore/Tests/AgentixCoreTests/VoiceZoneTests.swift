// Hold to talk: which target a held finger points at (DESIGN.md "Composer copy and voice").
import CoreGraphics
import Foundation
import Testing
@testable import AgentixCore

@Suite("Voice zone")
@MainActor
struct VoiceZoneTests {
    @Test("Hold to talk: the three targets of a held finger, with hysteresis")
    func holdToTalkTargets() {
        let panel = CGRect(x: 16, y: 700, width: 370, height: 112)
        let mid = panel.midX

        // First touch: left of centre (past the bias) stops, near the centre sends, outside cancels.
        #expect(VoiceZone.resolve(CGPoint(x: 60, y: 760), panel: panel, previous: nil) == .stop, "left half starts on Stop")
        #expect(VoiceZone.resolve(CGPoint(x: mid - 20, y: 760), panel: panel, previous: nil) == .send, "near the centre starts on Send")
        #expect(VoiceZone.resolve(CGPoint(x: 340, y: 760), panel: panel, previous: nil) == .send, "right half starts on Send")
        #expect(VoiceZone.resolve(CGPoint(x: 200, y: 650), panel: panel, previous: nil) == .cancel, "above the panel starts on Cancel")

        // Hysteresis across the split: a few points past the middle do not flip.
        #expect(VoiceZone.resolve(CGPoint(x: mid - 10, y: 760), panel: panel, previous: .send) == .send, "Send holds within 14 pt")
        #expect(VoiceZone.resolve(CGPoint(x: mid - 15, y: 760), panel: panel, previous: .send) == .stop, "Send flips past 14 pt")
        #expect(VoiceZone.resolve(CGPoint(x: mid + 10, y: 760), panel: panel, previous: .stop) == .stop, "Stop holds within 14 pt")
        #expect(VoiceZone.resolve(CGPoint(x: mid + 15, y: 760), panel: panel, previous: .stop) == .send, "Stop flips past 14 pt")

        // Leaving above or to the sides cancels; the bottom edge never does.
        #expect(VoiceZone.resolve(CGPoint(x: 300, y: panel.minY - 23), panel: panel, previous: .send) == .cancel, "above cancels")
        #expect(VoiceZone.resolve(CGPoint(x: panel.minX - 27, y: 760), panel: panel, previous: .stop) == .cancel, "left side cancels")
        #expect(VoiceZone.resolve(CGPoint(x: panel.maxX + 27, y: 760), panel: panel, previous: .send) == .cancel, "right side cancels")
        #expect(VoiceZone.resolve(CGPoint(x: 300, y: panel.maxY + 80), panel: panel, previous: .send) == .send, "below the panel never cancels")

        // Coming back from Cancel needs the hysteresis margin inside the out box.
        #expect(VoiceZone.resolve(CGPoint(x: 300, y: panel.minY - 15), panel: panel, previous: .cancel) == .cancel, "Cancel holds near the edge")
        #expect(VoiceZone.resolve(CGPoint(x: 300, y: panel.minY + 10), panel: panel, previous: .cancel) == .send, "back inside on the right sends")
        #expect(VoiceZone.resolve(CGPoint(x: 60, y: panel.minY + 10), panel: panel, previous: .cancel) == .stop, "back inside on the left stops")
    }
}
