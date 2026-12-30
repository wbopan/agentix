import Foundation
import Testing
@testable import AgentixCore

@Suite("Archive undo & discovery")
struct ArchiveUndoTests {
    @Test("Unpinned agent resolves to unarchiveOnly.")
    func unpinnedAgentUnarchivesOnly() {
        let snap = ArchiveUndoSnapshot(id: "s1", title: "Worker", previousPin: "none")
        #expect(!snap.wasPinned)
        let plan = ArchiveUndo.resolve(snap, topLevelPinKeys: ["lead"], currentTopLevelIDs: ["s-lead"])
        #expect(plan == .unarchiveOnly)
    }

    @Test("Top-level pinned host restores slot, fold state, and only still-top-level promoted children.")
    func topLevelHostRestoresSlotAndSurvivingChildren() {
        let c1 = ArchiveUndoSnapshot.PromotedChildState(id: "c1", previousOrder: 1000)
        let c2 = ArchiveUndoSnapshot.PromotedChildState(id: "c2", previousOrder: 2000)
        let snap = ArchiveUndoSnapshot(
            id: "host",
            title: "Lead",
            previousPin: "toplevel",
            previousPinOrder: 3000,
            previousPinFolded: true,
            promotedChildren: [c1, c2],
            wasOpenInMain: true
        )
        #expect(snap.wasPinned)
        // c2 was unpinned or re-nested elsewhere in the meantime, only c1 remains top-level.
        let plan = ArchiveUndo.resolve(snap, topLevelPinKeys: ["other"], currentTopLevelIDs: ["other", "c1"])
        #expect(plan == .restorePin(target: "toplevel", order: 3000, folded: true, reattachChildren: [c1]))
    }

    @Test("Pinned child restores under its host when host is still a top-level pin.")
    func childRestoresUnderExistingHost() {
        let snap = ArchiveUndoSnapshot(
            id: "child",
            title: "Worker",
            previousPin: "lead",
            previousPinOrder: 2000,
            previousPinFolded: false
        )
        let plan = ArchiveUndo.resolve(snap, topLevelPinKeys: ["lead", "s-lead"], currentTopLevelIDs: ["s-lead"])
        #expect(plan == .restorePin(target: "lead", order: 2000, folded: false, reattachChildren: []))
    }

    @Test("Pinned child falls back to top-level tail when its former host is gone.")
    func childFallsBackToTopLevelWhenHostMissing() {
        let snap = ArchiveUndoSnapshot(
            id: "child",
            title: "Worker",
            previousPin: "archived-lead",
            previousPinOrder: 2000
        )
        let plan = ArchiveUndo.resolve(snap, topLevelPinKeys: ["other"], currentTopLevelIDs: ["s-other"])
        #expect(plan == .restorePin(target: "toplevel", order: nil, folded: false, reattachChildren: []))
    }

    @Test("Fallback to toplevel triggers only for 400/404 host errors, never transient 5xx or network failures.")
    func fallbackOnlyOnHostMissingStatus() {
        #expect(ArchiveUndo.shouldFallbackToTopLevel(statusCode: 400))
        #expect(ArchiveUndo.shouldFallbackToTopLevel(statusCode: 404))
        #expect(!ArchiveUndo.shouldFallbackToTopLevel(statusCode: 500))
        #expect(!ArchiveUndo.shouldFallbackToTopLevel(statusCode: 503))
        #expect(!ArchiveUndo.shouldFallbackToTopLevel(statusCode: nil))
    }

    @Test("Archived keyword parsing avoids hijacking short English prefixes and preserves trailing filters.")
    func archivedKeywordParsing() {
        let exact = ArchiveUndo.parseArchivedSearch("archived")
        #expect(exact.isArchivedQuery && exact.filterTerm == "")

        let prefix4 = ArchiveUndo.parseArchivedSearch("arch")
        #expect(prefix4.isArchivedQuery && prefix4.filterTerm == "")

        let unarchive = ArchiveUndo.parseArchivedSearch("unarchive")
        #expect(unarchive.isArchivedQuery && unarchive.filterTerm == "")

        let withFilter = ArchiveUndo.parseArchivedSearch("archive lead")
        #expect(withFilter.isArchivedQuery && withFilter.filterTerm == "lead")

        let zh = ArchiveUndo.parseArchivedSearch("已归档 评审")
        #expect(zh.isArchivedQuery && zh.filterTerm == "评审")

        let zhShort = ArchiveUndo.parseArchivedSearch("归档")
        #expect(zhShort.isArchivedQuery && zhShort.filterTerm == "")

        // Short English prefixes and ordinary words must NOT be hijacked as archived queries.
        for normal in ["a", "ar", "arc", "un", "una", "unit-tests", "artifact", "architecture", "lead", ""] {
            #expect(!ArchiveUndo.matchesArchivedKeyword(normal), "must not match '\(normal)'")
        }
    }

    @Test("Archived entries sort by archivedAt desc, then lastWork desc, then label asc.")
    func archivedEntrySorting() {
        let entries = [
            ArchiveUndo.Entry(id: "s1", label: "Beta", archivedAt: 100, lastWork: 50),
            ArchiveUndo.Entry(id: "s2", label: "Alpha", archivedAt: 200, lastWork: 10),
            ArchiveUndo.Entry(id: "s3", label: "Alpha", archivedAt: 100, lastWork: 80),
            ArchiveUndo.Entry(id: "s4", label: "Gamma", archivedAt: 0, lastWork: 90),
            ArchiveUndo.Entry(id: "s5", label: "Delta", archivedAt: 0, lastWork: 90),
        ]
        let sorted = ArchiveUndo.sortEntries(entries)
        #expect(sorted.map(\.id) == ["s2", "s3", "s1", "s5", "s4"])
    }

    @MainActor
    @Test("Multi-step synchronous UndoManager + ArchiveUndoGate restores B then A cleanly without loop.")
    func multiStepUndoRedoOrderWithFoundationUndoManager() {
        final class Target {}
        let target = Target()
        let manager = UndoManager()
        manager.groupsByEvent = false
        var gate = ArchiveUndoGate()
        var log: [String] = []

        func registerUndo(token: UUID, id: String) {
            manager.beginUndoGrouping()
            manager.registerUndo(withTarget: target) { _ in
                guard gate.consumeUndo(token: token, allowRedo: true) else { return }
                registerRedo(token: token, id: id)
                log.append("undo:\(id)")
            }
            manager.endUndoGrouping()
        }

        func registerRedo(token: UUID, id: String) {
            manager.registerUndo(withTarget: target) { _ in
                guard gate.consumeRedo(token: token) else { return }
                registerUndo(token: token, id: id)
                log.append("redo:\(id)")
            }
        }

        let tA = gate.recordArchive(sessionID: "A")
        registerUndo(token: tA, id: "A")
        let tB = gate.recordArchive(sessionID: "B")
        registerUndo(token: tB, id: "B")

        manager.undo()
        manager.undo()
        #expect(log == ["undo:B", "undo:A"])
        #expect(manager.canRedo)

        manager.redo()
        #expect(log == ["undo:B", "undo:A", "redo:A"])

        // Invalidating A makes a subsequent undo a clean no-op.
        gate.invalidate(sessionID: "A")
        manager.undo()
        #expect(log == ["undo:B", "undo:A", "redo:A"])
    }

    @Test("Toast Undo consumes token without pushing to Undo stack, and invalidation blocks stale Cmd+Z.")
    func toastUndoAndInvalidationPreventStaleUndo() {
        var gate = ArchiveUndoGate()
        let tA = gate.recordArchive(sessionID: "A")
        // Toast Undo consumes with allowRedo: false.
        let consumedFirst = gate.consumeUndo(token: tA, allowRedo: false)
        #expect(consumedFirst)
        // Subsequent Cmd+Z with the same token is a no-op.
        let consumedSecond = gate.consumeUndo(token: tA, allowRedo: true)
        let redone = gate.consumeRedo(token: tA)
        #expect(!consumedSecond)
        #expect(!redone)
        #expect(gate.isEmpty)

        // Expiry / dismiss invalidates token.
        let tB = gate.recordArchive(sessionID: "B")
        gate.invalidate(token: tB)
        let consumedExpired = gate.consumeUndo(token: tB, allowRedo: true)
        #expect(!consumedExpired)
        #expect(gate.isEmpty)

        // Server switch clears everything.
        _ = gate.recordArchive(sessionID: "C")
        let tD = gate.recordArchive(sessionID: "D")
        gate.invalidateAll()
        let consumedAfterReset = gate.consumeUndo(token: tD, allowRedo: true)
        #expect(!consumedAfterReset)
        #expect(gate.isEmpty)
    }
}
