#if os(macOS)
import AppKit
#else
import UIKit
#endif
import Intents
import UserNotifications

/// Turns an agent's pushed message into a communication notification: the agent's mark and name as
/// the sender (`MessageSender`). A push without a sender, or anything that fails, shows as it came.
final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    // Expiry can race the main actor while it donates the interaction.
    private let lock = NSLock()
    private var pending: (UNNotificationContent, (UNNotificationContent) -> Void)?

    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        lock.withLock { pending = (request.content, contentHandler) }
        guard let sender = MessageSender.parse(request.content.userInfo) else {
            finish(request.content)
            return
        }
        nonisolated(unsafe) let incoming = request.content
        Task { @MainActor in
            let body = incoming.body
#if os(macOS)
            let png = sender.avatar()?.cgImage(forProposedRect: nil, context: nil, hints: nil).flatMap {
                NSBitmapImageRep(cgImage: $0).representation(using: .png, properties: [:])
            }
#else
            let png = sender.avatar()?.pngData()
#endif
            let intent = sender.intent(body: body, image: png.map { INImage(imageData: $0) })
            let interaction = INInteraction(intent: intent, response: nil)
            interaction.direction = .incoming
            try? await interaction.donate()
            guard let base = incoming.mutableCopy() as? UNMutableNotificationContent else {
                self.finish(incoming)
                return
            }
            // The sender's name is the title now; clear subtitle before updating(from:) so the
            // communication-contextualized content is delivered unmutated per UserNotifications API.
            base.subtitle = ""
            guard let updated = try? base.updating(from: intent) else {
                self.finish(incoming)
                return
            }
            self.finish(updated)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        finish(nil)
    }

    private func finish(_ content: UNNotificationContent?) {
        let delivery = lock.withLock {
            defer { pending = nil }
            return pending
        }
        if let (original, handler) = delivery {
            handler(content ?? original)
        }
    }
}
