// Run synchronously against the unsigned Debug app (see app/README.md).
import AgentixCore
import Foundation
@testable import Swarm

@main @MainActor
struct SidebarUnreadTest {
    static func main() {
        let model = AppModel()
        model.deadBase = "http://127.0.0.1:9"
        let host = SessionSummary(id: "host", title: "Host", working: false,
                                  waitingOnYou: false, pin: "toplevel", updated: 1, preview: "")
        var child = SessionState(id: "child", title: "Child", working: true,
                                 waitingOnYou: false, pin: host.id, updated: 2,
                                 unreadAt: 2, readAt: 1, preview: "First update")
        model.sessions = [host, child.summary]
        func event(_ seq: Int) {
            model.applyBatch([ServerEvent(type: "state", seq: seq, session: child.id, state: child)])
        }
        func check(_ expected: Bool, _ stage: String) {
            let row = model.pinnedChildren(of: host.id).first!
            guard model.isUnread(row) == expected, model.hasUnread(child.id) == expected,
                  model.notifiableUnreadCount == (expected ? 1 : 0) else {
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
        child.readAt = read
        child.unreadAt = read + 1
        child.preview = "New reply"
        event(5)
        check(true, "new reply after switch")
        model.sessions = staleList.map(model.applyingOptimisticRead)
        check(true, "late list after newer reply")
        print("Sidebar unread regression passed")
    }
}
