// Run synchronously against the unsigned Debug app (see app/README.md).
import AgentixCore
import Foundation
@testable import Swarm

@main @MainActor
struct SidebarUnreadTest {
    static func main() {
        // The CLI shares preferences between runs. Start with distinct values so both edits switch servers.
        let defaults = UserDefaults.standard
        let previous = defaults.dictionaryRepresentation()
        defer {
            for key in ["base", "alternateBase", "useAlternateBase", "token", "hubScope", "mainMachine"] {
                defaults.set(previous[key], forKey: key)
            }
        }
        HubEndpoints(primary: "http://127.0.0.1:8", alternate: "").save(to: defaults, fallback: API.defaultEndpoints)
        defaults.set("initial", forKey: "token")
        let model = AppModel()
        model.deadBase = "http://127.0.0.1:9"
        let host = SessionSummary(id: "host", title: "Host", working: false,
                                  waitingOnYou: false, pin: "toplevel", updated: 1, preview: "")
        var child = SessionState(id: "child", title: "Child", working: true,
                                 waitingOnYou: false, pin: host.id, updated: 2,
                                 unreadAt: 2, readAt: 1, preview: "First update")
        model.sessions = [host, child.summary]
        model.loadedOnce = true
        func event(_ seq: Int) {
            model.applyBatch([ServerEvent(type: "state", seq: seq, session: child.id, state: child)])
        }
        func check(_ expected: Bool, _ stage: String) {
            let row = model.pinnedChildren(of: host.id).first!
            guard model.isUnread(row) == expected, model.hasUnread(child.id) == expected,
                  model.notifiableUnreadCount == (expected ? 1 : 0),
                  NotificationManager.shared.lastBadgeCount == model.notifiableUnreadCount else {
                print("FAIL \(stage): sidebar=\(model.isUnread(row)) tracked=\(model.hasUnread(child.id)) count=\(model.notifiableUnreadCount)")
                exit(1)
            }
        }

        event(1)
        child.unreadAt = 3
        child.preview = "Quiet interim update"
        event(2)
        check(true, "interim reply")
        let staleList = model.sessions
        model.retainVisible(child.id)
        model.markRead(child.id)
        model.releaseVisible(child.id)
        check(false, "switch away")

        // The read acknowledgement beats the list request started before we opened the chat.
        let read = model.sessions.last!.readAt!
        child.readAt = read
        event(3)
        model.sessions = staleList.map(model.applyingOptimisticRead)
        check(false, "late list after read acknowledgement")
        model.markRead(child.id)
        check(false, "revisit")
        child.readAt = 1
        event(4)
        check(false, "stale state")
        guard read == 3 else {
            print("FAIL local device clock advanced the read marker past the last reply")
            exit(1)
        }
        child.readAt = read
        child.unreadAt = read + 1
        child.preview = "New reply"
        event(5)
        check(true, "new reply after switch")
        model.sessions = staleList.map(model.applyingOptimisticRead)
        check(true, "late list after newer reply")
        func peer(_ seq: Int, unread: Double, read: Double) {
            let peer = PeerAgent(name: "child", session: child.id, state: "working",
                                 unreadAt: unread, readAt: read)
            model.applyBatch([ServerEvent(type: "peers", seq: seq, session: host.id, peers: [peer])])
        }
        peer(6, unread: 4, read: 5)
        check(false, "read on another device")
        peer(7, unread: 6, read: 5)
        check(true, "peer-only reply")

        model.setWebReadSupport(true)
        model.markReadOnDisplay(child.id)
        check(true, "display alone with viewport receipts")
        child.readAt = 6
        child.unreadAt = 6
        child.manualUnread = true
        event(8)
        check(true, "explicit unread mark")
        model.markRead(child.id)
        check(true, "passive read does not clear a manual mark")
        model.observeManualUnread(child.id, false, seq: 7)
        check(true, "late list predating manual mark")
        child.manualUnread = false
        event(9)
        check(false, "manual mark cleared on another device")
        model.toggleUnread(child.id)
        check(true, "optimistic manual mark")
        model.observeManualUnread(child.id, false, seq: 10)
        check(true, "in-flight marker survives a pending list")
        model.markRead(child.id, force: true)
        check(false, "explicit read")
        precondition(model.readStates[child.id]?.readAt == 6)
        child.manualUnread = nil

        // Both settings restart the connection. Reuse the same ID with an older history.
        model.configureHub(model.endpoints, token: "test-only")
        model.pauseForBackground()
        precondition(model.sessions.isEmpty && model.readStates.count == 0)
        precondition(!model.loadedOnce && NotificationManager.shared.lastBadgeCount == 0)
        model.sessions = [host, child.summary]
        model.loadedOnce = true
        child.unreadAt = 2
        child.readAt = 3
        event(1)
        check(false, "token switch")
        model.configureHub(HubEndpoints(primary: "http://127.0.0.1:9", alternate: ""), token: model.token)
        model.pauseForBackground()
        precondition(model.sessions.isEmpty && model.readStates.count == 0)
        precondition(!model.loadedOnce && NotificationManager.shared.lastBadgeCount == 0)
        model.sessions = [host, child.summary]
        model.loadedOnce = true
        child.readAt = 1
        event(1)
        check(true, "Hub switch")
        print("Sidebar unread regression passed")
    }
}
