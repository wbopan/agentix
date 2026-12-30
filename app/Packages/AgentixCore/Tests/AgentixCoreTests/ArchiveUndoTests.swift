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

    @Test("Archived keyword matching supports English and Chinese search terms without false positives.")
    func archivedKeywordMatching() {
        #expect(ArchiveUndo.matchesArchivedKeyword("arch"))
        #expect(ArchiveUndo.matchesArchivedKeyword("Archived"))
        #expect(ArchiveUndo.matchesArchivedKeyword("unarchive"))
        #expect(ArchiveUndo.matchesArchivedKeyword("归档"))
        #expect(ArchiveUndo.matchesArchivedKeyword("已归档"))
        #expect(!ArchiveUndo.matchesArchivedKeyword("a"))
        #expect(!ArchiveUndo.matchesArchivedKeyword(""))
        #expect(!ArchiveUndo.matchesArchivedKeyword("lead"))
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
}
