import Intents
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The agent a pushed message is from, as the runner puts it in the payload's `sender`:
/// `{id, name, key, member, shape, color}`. The notification service
/// extension turns it into a communication notification, so the system shows the agent's mark and
/// name as the sender, the way Messages shows a person.
struct MessageSender: Equatable, Sendable {
    /// The agent's conversation id.
    let id: String
    let name: String
    /// The conversation the notification belongs to (its thread): the agent's own, or for a worker
    /// its coordinator's.
    let conversation: String
    let look: Look

    static func parse(_ userInfo: [AnyHashable: Any]) -> MessageSender? {
        guard let raw = userInfo["sender"] as? [String: Any] else { return nil }
        func str(_ key: String) -> String? {
            let v = (raw[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            return v?.isEmpty == false ? v : nil
        }
        guard let id = str("id"), let name = str("name") else { return nil }
        let thread = (userInfo["session_id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
        return MessageSender(id: id, name: name, conversation: thread,
                             look: Look.sender(key: str("key") ?? id, member: raw["member"] as? Bool ?? false,
                                               shape: str("shape"), color: str("color")))
    }

    /// The sender's picture: the badge filling the square, which the system crops round.
#if os(macOS)
    @MainActor
    func avatar(side: CGFloat = 120) -> NSImage? {
        let scale: CGFloat = 3
        let px = Int(side * scale)
        guard px > 0,
              let ctx = CGContext(
                  data: nil,
                  width: px,
                  height: px,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: CGColorSpaceCreateDeviceRGB(),
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              )
        else { return nil }
        let full = CGRect(x: 0, y: 0, width: px, height: px)
        ctx.setFillColor(NSColor(Badge.colors(look.hex, dark: false).tint).cgColor)
        ctx.fill(full)
        if let mark = look.cgImage(size: side, scale: scale, dark: false) {
            ctx.draw(mark, in: full)
        }
        guard let cg = ctx.makeImage() else { return nil }
        return NSImage(cgImage: cg, size: CGSize(width: side, height: side))
    }
#else
    @MainActor
    func avatar(side: CGFloat = 120) -> UIImage? {
        let mark = look.image(size: side, scale: 3, dark: false)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 3
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { ctx in
            UIColor(Badge.colors(look.hex, dark: false).tint).setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: side, height: side))
            mark?.draw(in: CGRect(x: 0, y: 0, width: side, height: side))
        }
    }
#endif

    /// The incoming message as Messages-style intent: the agent is the sender, the user the recipient,
    /// and the thread its conversation.
    func intent(body: String, image: INImage?) -> INSendMessageIntent {
        let person = INPerson(personHandle: INPersonHandle(value: id, type: .unknown), nameComponents: nil,
                              displayName: name, image: image, contactIdentifier: nil, customIdentifier: id)
        let me = INPerson(personHandle: INPersonHandle(value: "me", type: .unknown), nameComponents: nil,
                          displayName: nil, image: nil, contactIdentifier: nil, customIdentifier: "me", isMe: true)
        let intent = INSendMessageIntent(recipients: [me], outgoingMessageType: .outgoingMessageText, content: body,
                                         speakableGroupName: nil, conversationIdentifier: conversation,
                                         serviceName: nil, sender: person, attachments: nil)
#if os(iOS)
        if let image { intent.setImage(image, forParameterNamed: \.sender) }
#endif
        return intent
    }
}
