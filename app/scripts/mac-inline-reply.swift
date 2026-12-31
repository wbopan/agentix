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

        func settle(_ duration: TimeInterval = 0.2) {
            RunLoop.main.run(until: Date().addingTimeInterval(duration))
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
        var hitRect = CGRect.zero
        let forwardHitRect = anchor.onHitRectChanged
        anchor.onHitRectChanged = { rect in
            hitRect = rect ?? .zero
            forwardHitRect?(rect)
        }
        func openReply() {
            anchor.applyBridgeMessage(["visible": true, "text": "excerpt",
                                       "rect": ["x": 100, "y": 244, "w": 120, "h": 20]])
            settle()
            precondition(hitRect == CGRect(x: 100, y: 200, width: 300, height: 36))
        }
        func key(_ code: UInt16, _ characters: String, modifiers: NSEvent.ModifierFlags = []) {
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers,
                                        timestamp: ProcessInfo.processInfo.systemUptime,
                                        windowNumber: window.windowNumber, context: nil,
                                        characters: characters, charactersIgnoringModifiers: characters,
                                        isARepeat: false, keyCode: code)!
            window.sendEvent(event)
            settle(0.5)
        }

        openReply()
        let field = window.firstResponder as! InlineReplyNSTextView
        let scroll = field.enclosingScrollView!
        let bottom = scroll.convert(scroll.bounds, to: nil).minY
        let line = String(repeating: "wrap ", count: 12)
        field.insertText(line, replacementRange: field.selectedRange())
        for _ in 0..<25 {
            settle(0.02)
            precondition(abs(scroll.convert(scroll.bounds, to: nil).minY - bottom) <= 1)
            precondition(abs(hitRect.maxY - 236) < 0.5)
        }
        precondition(hitRect.height > 36 && hitRect.height < 116, "Typing did not grow Reply: \(hitRect)")
        precondition(abs(scroll.frame.height - hitRect.height) <= 1)
        webClicks = 0
        click(282, y: -6)
        precondition(webClicks == 0 && anchor.current != nil)
        let wrappedHeight = hitRect.height
        key(36, "\r", modifiers: .shift)
        precondition(hitRect.height > wrappedHeight && hitRect.maxY == 236)
        precondition(field.string == line + "\n" && composer.state.annotations.isEmpty)
        field.insertText("next", replacementRange: field.selectedRange())
        key(36, "\r")
        precondition(anchor.current == nil && composer.state.annotations.map(\.note) == [line + "\nnext"])
        composer.clearDraft()
        settle()
        openReply()
        key(53, "\u{1b}")
        precondition(anchor.current == nil && composer.state.annotations.isEmpty)
        for sendWhileRecording in [false, true] {
            openReply()
            let voice = anchor.activeVoiceHandle!.voice
            voice.phase = .recording
            webClicks = 0
            click(8)
            precondition(webClicks == 0 && hitRect.height == 36)
            voice.handleEvent(["kind": "partial", "text": String(repeating: "dictation ", count: 20)])
            settle(0.5)
            precondition(hitRect.height == 116 && hitRect.maxY == 236)
            let transcript = window.firstResponder as! InlineReplyNSTextView
            precondition(transcript.visibleRect.minY > 0)
            precondition(transcript.visibleRect.width >= transcript.bounds.width - 1)
            click(280, y: -44)
            click(8) // empty leading edge of the capsule
            precondition(webClicks == 0, "Reply background click reached WebKit")
            // Stop at the edge facing Send, or Send just beyond the painted arrow circle.
            click(sendWhileRecording ? 298 : 266)
            precondition(webClicks == 0, "Reply click reached WebKit")
            precondition(voice.phase == .finalizing && voice.finishMode == (sendWhileRecording ? "send" : "stop"))
            precondition(anchor.current != nil && composer.state.annotations.isEmpty)
            click(280, y: -44)
            click(282) // disabled while waiting for the final transcript
            precondition(webClicks == 0 && anchor.current != nil && composer.state.annotations.isEmpty)
            voice.handleEvent(["kind": "final", "text": "final note"])
            settle(0.5)
            if !sendWhileRecording {
                precondition(hitRect.height == 36 && hitRect.maxY == 236)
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
        print("Passed wrapping, bottom anchoring, keyboard controls, scrolling, Stop, Send after Stop, and Send while recording")
    }
}
