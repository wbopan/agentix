// Run against an unsigned Debug build. Only the microphone and remote transcription are omitted.
// Dispatch mouse events through AppKit: hitTest alone can report the overlay even when SwiftUI
// passes the actual click through to the web view.
import AppKit
import SwiftUI
@testable import Swarm

@main @MainActor
struct InlineReplyTest {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let frame = NSRect(x: 0, y: 0, width: 800, height: 600)
        let window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.setFrameOrigin(NSPoint(x: -24000, y: -24000))
        let host = ChatWebHost(initialURL: "about:blank")
        let root = NSHostingView(rootView: ChatWebView(host: host).ignoresSafeArea())
        root.frame = frame
        window.contentView = root
        let composer = host.composer!
        composer.configure(ComposerConfig(screen: .chat), draft: nil)
        window.orderBack(nil)
        let anchor = host.selectionAnchor
        var webClicks = 0
        host.webView.onInteraction = { webClicks += 1 }

        func settle() {
            RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        }

        func click(_ x: CGFloat, y: CGFloat = 18) {
            // The selection starts at (100, 244), placing the 300 x 36 bar at (100, 200).
            let point = NSPoint(x: 100 + x, y: frame.height - 200 - y)
            func event(_ type: NSEvent.EventType) -> NSEvent {
                NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                                  timestamp: ProcessInfo.processInfo.systemUptime,
                                  windowNumber: window.windowNumber, context: nil,
                                  eventNumber: 1, clickCount: 1, pressure: 1)!
            }
            app.postEvent(event(.leftMouseUp), atStart: true)
            app.sendEvent(event(.leftMouseDown))
            if let up = app.nextEvent(matching: .leftMouseUp, until: nil, inMode: .default, dequeue: true) {
                app.sendEvent(up)
            }
            settle()
        }

        settle()
        for sendWhileRecording in [false, true] {
            anchor.applyBridgeMessage(["visible": true, "text": "excerpt",
                                       "rect": ["x": 100, "y": 244, "w": 120, "h": 20]])
            settle()
            let voice = anchor.activeVoiceHandle!.voice
            voice.phase = .recording
            voice.handleEvent(["kind": "partial", "text": String(repeating: "dictation ", count: 20)])
            settle()
            webClicks = 0
            click(8) // empty leading edge of the capsule
            precondition(webClicks == 0, "Reply background click reached WebKit")
            // Stop at the edge facing Send, or Send just beyond the painted arrow circle.
            click(sendWhileRecording ? 298 : 266)
            precondition(webClicks == 0, "Reply click reached WebKit")
            precondition(voice.phase == .finalizing && voice.finishMode == (sendWhileRecording ? "send" : "stop"))
            precondition(anchor.current != nil && composer.state.annotations.isEmpty)
            click(282) // disabled while waiting for the final transcript
            precondition(webClicks == 0 && anchor.current != nil && composer.state.annotations.isEmpty)
            voice.handleEvent(["kind": "final", "text": "final note"])
            settle()
            if !sendWhileRecording {
                precondition(anchor.current != nil && anchor.hasUserInput && composer.state.annotations.isEmpty)
                click(298)
            }
            precondition(webClicks == 0 && anchor.current == nil)
            precondition(composer.state.annotations.map(\.note) == ["final note"])
            composer.clearDraft()
            settle()
        }
        click(340)
        precondition(webClicks > 0, "Web click did not reach WebKit")
        print("Passed Stop, Send after Stop, and Send while recording")
    }
}
