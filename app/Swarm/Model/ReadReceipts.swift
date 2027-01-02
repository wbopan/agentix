import Foundation

extension AppModel {
    // Wait for the first ready page before deciding how this bundled web view acknowledges
    // replies. Older clients have no viewport receipt and still read on foreground display.
    func setWebReadSupport(_ supported: Bool) {
        guard webReadSupport != supported else { return }
        webReadSupport = supported
        if !supported, NotificationManager.shared.isAppActive {
            for id in NotificationManager.shared.activelyVisibleSessionIDs {
                markReadOnDisplay(id)
            }
        }
    }

    func markReadOnDisplay(_ id: String) {
        guard webReadSupport == false else { return }
        markRead(id)
    }
}

/// One visit per WebKit host. Session notification time can be later than the item that
/// triggered it. Compare the receipt to the rendered tail and the captured model revision,
/// never to a device clock or directly to the notification time.
struct ReadVisit {
    private(set) var session: String?
    private(set) var boundary: Double?
    private var renderedUnread: Double?
    private var latestReply: Double?

    mutating func update(_ id: String, state: AppModel.ReadState?, latestReply: Double?, full: Bool) -> Double? {
        if session != id {
            self = ReadVisit()
            session = id
        }
        self.latestReply = latestReply
        guard let state, state.unreadAt > state.readAt else {
            renderedUnread = nil
            return nil
        }
        renderedUnread = state.unreadAt
        guard boundary == nil || full else { return nil }
        boundary = state.readAt
        return boundary
    }

    func accepts(session id: String, timestamp: Double, state: AppModel.ReadState?) -> Bool {
        guard session == id, timestamp.isFinite, let boundary, timestamp > boundary,
              let state, state.unreadAt == renderedUnread, state.unreadAt > state.readAt else { return false }
        return latestReply.map { timestamp >= $0 } ?? true
    }
}
