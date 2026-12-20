// Unit tests for PhoneDrawerStack and recycled session resolution.
// Covers the iPhone stuck-Back loop when a member session recycles in the right drawer,
// plus buried-stack recycles, over-chat preservation, deduplication, and multi-hop chains.
import Foundation
import Testing
@testable import AgentixCore

@Suite("Phone drawer stack & recycle")
struct PhoneDrawerStackTests {
    private enum TestPane: Hashable {
        case overview
        case member(String)
        case artifact(String)
        case web(String)
    }

    @Test("Pre-fix bug shape: pushing recycled ID onto open drawer traps Back in a loop")
    func pushingRecycledIDTrapsBackLoop() {
        // Reproduces the exact pre-fix failure mode: if followRecycledMember writes pane without
        // replacing in place, sync() appends the new ID on top of the old ID.
        var stack = PhoneDrawerStack<TestPane>()
        let pushedOld = stack.sync(to: .member("old"), isOverview: false, drawerOpen: true)
        #expect(pushedOld)
        #expect(stack.pages == [.member("old")])

        // Buggy path: syncing to .member("new") while drawer is open appends instead of replacing.
        let pushedNew = stack.sync(to: .member("new"), isOverview: false, drawerOpen: true)
        #expect(pushedNew)
        #expect(stack.pages == [.member("old"), .member("new")])
        #expect(stack.pageUnderTop == .member("old"),
                "Back pops back to the retired session, which immediately re-triggers recycle")
    }

    @Test("In-place recycle from Overview keeps single-item stack and pops cleanly to Overview")
    func recycleFromOverviewPopsToOverview() {
        var stack = PhoneDrawerStack<TestPane>()
        let pushed = stack.sync(to: .member("session-old"), isOverview: false, drawerOpen: true)
        #expect(pushed)
        #expect(!stack.overChat)
        #expect(stack.popsInDrawer)

        let changed = stack.mapPagesInPlace { page in
            page == .member("session-old") ? .member("session-new") : page
        }
        #expect(changed)
        #expect(stack.pages == [.member("session-new")])
        #expect(!stack.overChat)
        #expect(stack.popsInDrawer)
        #expect(stack.pageUnderTop == nil, "popping returns directly to Overview")

        // Pop to Overview.
        let popped = stack.sync(to: .overview, isOverview: true, drawerOpen: true)
        #expect(!popped)
        #expect(stack.pages.isEmpty)
        #expect(!stack.popsInDrawer)
    }

    @Test("In-place recycle of member opened from main chat preserves overChat so Back returns to chat")
    func recycleOverChatReturnsToChat() {
        var stack = PhoneDrawerStack<TestPane>()
        // Opened while drawer was closed (link tapped in main chat).
        let pushed = stack.sync(to: .member("old"), isOverview: false, drawerOpen: false)
        #expect(!pushed)
        #expect(stack.pages == [.member("old")])
        #expect(stack.overChat)
        #expect(!stack.popsInDrawer)

        let changed = stack.mapPagesInPlace { page in
            page == .member("old") ? .member("new") : page
        }
        #expect(changed)
        #expect(stack.pages == [.member("new")])
        #expect(stack.overChat, "must stay overChat so Back closes drawer to main chat")
        #expect(!stack.popsInDrawer)
    }

    @Test("In-place recycle of buried member under artifact updates stack before Back pop")
    func recycleBuriedMemberUnderArtifact() {
        var stack = PhoneDrawerStack<TestPane>()
        _ = stack.sync(to: .member("old"), isOverview: false, drawerOpen: true)
        _ = stack.sync(to: .artifact("report.md"), isOverview: false, drawerOpen: true)
        #expect(stack.pages == [.member("old"), .artifact("report.md")])

        let changed = stack.mapPagesInPlace { page in
            page == .member("old") ? .member("new") : page
        }
        #expect(changed)
        #expect(stack.pages == [.member("new"), .artifact("report.md")])
        #expect(stack.pageUnderTop == .member("new"),
                "popping the artifact reveals the recycled session directly without flashing oldID")

        // Pop artifact -> lands on recycled member -> next pop lands on Overview.
        let popped = stack.sync(to: .member("new"), isOverview: false, drawerOpen: true)
        #expect(!popped)
        #expect(stack.pages == [.member("new")])
        #expect(stack.pageUnderTop == nil)
    }

    @Test("In-place recycle deduplicates keeping topmost occurrence")
    func recycleDeduplicatesKeepingTop() {
        var stack = PhoneDrawerStack<TestPane>(
            pages: [.member("new"), .artifact("notes.md"), .member("old")],
            overChat: false
        )
        let changed = stack.mapPagesInPlace { page in
            page == .member("old") ? .member("new") : page
        }
        #expect(changed)
        #expect(stack.pages == [.artifact("notes.md"), .member("new")],
                "top stays .member(new) and earlier duplicate is collapsed")

        var adjacent = PhoneDrawerStack<TestPane>(
            pages: [.member("old"), .member("new")],
            overChat: true
        )
        let adjChanged = adjacent.mapPagesInPlace { $0 == .member("old") ? .member("new") : $0 }
        #expect(adjChanged)
        #expect(adjacent.pages == [.member("new")])
        #expect(adjacent.overChat)
    }

    @Test("Removing a page that collides with main chat resets overChat when stack empties")
    func removingCollidingPageResetsWhenEmpty() {
        var stack = PhoneDrawerStack<TestPane>(pages: [.member("main-old")], overChat: true)
        let changed = stack.mapPagesInPlace { $0 == .member("main-old") ? nil : $0 }
        #expect(changed)
        #expect(stack.pages.isEmpty)
        #expect(!stack.overChat)
    }

    @Test("replaceTop swaps top page without duplicating or dropping predecessors")
    func replaceTopDeduplicatesCleanly() {
        var stack = PhoneDrawerStack<TestPane>(pages: [.artifact("a"), .artifact("b")], overChat: false)
        stack.replaceTop(with: .artifact("b"))
        #expect(stack.pages == [.artifact("a"), .artifact("b")], "no-op preserves predecessor")

        stack.replaceTop(with: .artifact("c"))
        #expect(stack.pages == [.artifact("a"), .artifact("c")])

        stack.replaceTop(with: .artifact("a"))
        #expect(stack.pages == [.artifact("a")], "earlier duplicate collapsed while keeping top")
    }

    @Test("resolvedSession follows multi-hop recycle chains and guards against cycles")
    func resolvedSessionChainsAndCycles() {
        let map = ["s1": "s2", "s2": "s3", "loopA": "loopB", "loopB": "loopA", "blank": ""]
        #expect(SwarmRouting.resolvedSession("s1", replacements: map) == "s3")
        #expect(SwarmRouting.resolvedSession("s2", replacements: map) == "s3")
        #expect(SwarmRouting.resolvedSession("s3", replacements: map) == "s3")
        #expect(SwarmRouting.resolvedSession("unknown", replacements: map) == "unknown")
        #expect(SwarmRouting.resolvedSession("blank", replacements: map) == "blank")
        #expect(SwarmRouting.resolvedSession("loopA", replacements: map) == "loopB",
                "terminates safely instead of looping forever")
    }
}
