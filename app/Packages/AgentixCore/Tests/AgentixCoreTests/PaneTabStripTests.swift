import XCTest
@testable import AgentixCore

final class PaneTabStripTests: XCTestCase {
    func testOpenDeduplicatesFileAcrossLineAnchors() {
        var strip = PaneTabStrip()
        let f1 = PaneTab.file(FileRef(path: "/repo/A.swift", lineStart: 10, machine: "cloud"))
        let f2 = PaneTab.file(FileRef(path: "/repo/A.swift", lineStart: 42, machine: "cloud"))
        let f3 = PaneTab.file(FileRef(path: "/repo/B.swift", machine: "cloud"))

        strip.open(f1)
        strip.open(f3)
        strip.open(f2)

        XCTAssertEqual(strip.count, 2)
        if case .file(let updated) = strip.tabs[0] {
            XCTAssertEqual(updated.lineStart, 42)
        } else {
            XCTFail("Expected first tab to stay file A.swift")
        }
    }

    func testCloseActiveSelectsNeighborOrOverview() {
        var strip = PaneTabStrip()
        let t1 = PaneTab.file(FileRef(path: "/a.png"))
        let t2 = PaneTab.file(FileRef(path: "/b.png"))
        let t3 = PaneTab.member("sess-1")
        strip.open(t1)
        strip.open(t2)
        strip.open(t3)

        // Closing inactive tab keeps active tab untouched.
        let keep = strip.close(t1, active: t2)
        XCTAssertEqual(keep, t2)
        XCTAssertEqual(strip.tabs, [t2, t3])

        // Closing active tab selects the remaining neighbor.
        let next = strip.close(t2, active: t2)
        XCTAssertEqual(next, t3)
        XCTAssertEqual(strip.tabs, [t3])

        // Closing last tab returns nil (Overview).
        let empty = strip.close(t3, active: t3)
        XCTAssertNil(empty)
        XCTAssertTrue(strip.isEmpty)
    }

    func testRewriteMembersFollowsRecyclesAndDropsCurrentSession() {
        var strip = PaneTabStrip()
        strip.open(.member("old-1"))
        strip.open(.artifact(sessionID: "old-1", relPath: "index.html"))
        strip.open(.member("old-2"))

        strip.rewriteMembers(["old-1": "new-1", "old-2": "current-main"], excluding: "current-main")
        XCTAssertEqual(strip.tabs, [
            .member("new-1"),
            .artifact(sessionID: "new-1", relPath: "index.html"),
        ])
    }

    func testCloseAbsentLegacyActiveTabReturnsNilInsteadOfReSelecting() {
        var strip = PaneTabStrip()
        let legacy = PaneTab.member("legacy-worker")
        let next = strip.close(legacy, active: legacy)
        XCTAssertNil(next)
        XCTAssertTrue(strip.isEmpty)
    }

    func testRewriteMembersPerScopeKeepsCurrentMainTabInOtherScope() {
        var otherScopeStrip = PaneTabStrip(tabs: [.member("old-main"), .member("worker-1")])
        otherScopeStrip.rewriteMembers(["old-main": "new-main"], excluding: "other-scope")
        XCTAssertEqual(otherScopeStrip.tabs, [.member("new-main"), .member("worker-1")])
    }

    func testCloseAllClearsEveryTab() {
        var strip = PaneTabStrip(tabs: [
            .file(FileRef(path: "/a.swift")),
            .member("worker-1"),
            .artifact(sessionID: "sess-1", relPath: "report.html"),
        ])
        strip.closeAll()
        XCTAssertTrue(strip.isEmpty)
        XCTAssertEqual(strip.count, 0)
    }

    func testBadgeTextFormatsCountsSafely() {
        XCTAssertEqual(PaneTabStrip.badgeText(for: 0), "")
        XCTAssertEqual(PaneTabStrip.badgeText(for: -3), "")
        XCTAssertEqual(PaneTabStrip.badgeText(for: 1), "1")
        XCTAssertEqual(PaneTabStrip.badgeText(for: 4), "4")
        XCTAssertEqual(PaneTabStrip.badgeText(for: 99), "99")
        XCTAssertEqual(PaneTabStrip.badgeText(for: 100), "99+")
        XCTAssertEqual(PaneTabStrip.badgeText(for: 250), "99+")
    }
}
