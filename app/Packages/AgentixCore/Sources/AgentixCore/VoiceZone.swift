import CoreGraphics
import Foundation

/// Hold to talk on the composer (DESIGN.md "Composer copy and voice"): which of the three targets a
/// finger held on the panel points at. Left half stops (the text stays), right half sends, outside
/// the panel above or to the sides cancels; the panel's bottom edge never cancels. Kept free of UIKit
/// so `scripts/voice-zone-tests.swift` runs it under `swiftc`.
public enum VoiceZone: String, Sendable {
    case stop, send, cancel

    /// How long a press waits before it records, and how far it may wander first.
    public static let holdDuration: TimeInterval = 0.28
    public static let allowableMovement: CGFloat = 12
    public static let outTopPad: CGFloat = 22
    public static let outSidePad: CGFloat = 26
    public static let hysteresis: CGFloat = 14
    /// A press near the centre starts on Send.
    public static let centerBias: CGFloat = 26

    public static func resolve(_ p: CGPoint, panel r: CGRect, previous: VoiceZone?) -> VoiceZone {
        let split = r.midX
        let outTop = r.minY - outTopPad, outLeft = r.minX - outSidePad, outRight = r.maxX + outSidePad
        let outside = p.y < outTop || p.x < outLeft || p.x > outRight
        guard let previous else {
            if outside { return .cancel }
            return p.x < split - centerBias ? .stop : .send
        }
        switch previous {
        case .cancel:
            let back = p.y >= outTop + hysteresis && p.x >= outLeft + hysteresis && p.x <= outRight - hysteresis
            return back ? (p.x >= split ? .send : .stop) : .cancel
        case .send:
            return outside ? .cancel : (p.x < split - hysteresis ? .stop : .send)
        case .stop:
            return outside ? .cancel : (p.x >= split + hysteresis ? .send : .stop)
        }
    }
}
