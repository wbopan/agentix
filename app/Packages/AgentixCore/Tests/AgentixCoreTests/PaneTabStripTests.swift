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

    func testOpenDeduplicatesMemberSessionsFilesAndArtifacts() {
        var strip = PaneTabStrip()
        strip.open(.member("sess-a"))
        strip.open(.member("sess-b"))
        strip.open(.member("sess-a"))
        XCTAssertEqual(strip.tabs, [.member("sess-a"), .member("sess-b")])

        // Same file with redundant path segments and implicit vs explicit mainMachine collapses to 1 tab.
        strip.open(.file(FileRef(path: "/repo//src/./App.swift", lineStart: 5, machine: nil)), mainMachine: "hub-box")
        strip.open(.file(FileRef(path: "/repo/src/App.swift", lineStart: 20, machine: "hub-box")), mainMachine: "hub-box")
        // Same path on a different machine stays distinct.
        strip.open(.file(FileRef(path: "/repo/src/App.swift", machine: "laptop")), mainMachine: "hub-box")
        // Artifact with leading ./, /./, and intermediate . / .. collapses to existing artifact tab.
        strip.open(.artifact(sessionID: "sess-a", relPath: "./plan.md"))
        strip.open(.artifact(sessionID: "sess-a", relPath: "/./plan.md"))
        strip.open(.artifact(sessionID: "sess-a", relPath: "notes/./sub/../plan.md"))
        strip.open(.artifact(sessionID: "sess-a", relPath: "notes/plan.md"))

        XCTAssertEqual(strip.count, 6)
        if case .file(let updated) = strip.tabs[2] {
            XCTAssertEqual(updated.lineStart, 20)
        } else {
            XCTFail("Expected canonicalized file tab at index 2")
        }
    }

    func testLexicalPathNormalizationAvoidsLocalSymlinks() {
        XCTAssertEqual(PaneTab.normalizedFilePath("/tmp//a/../demo.html"), "/tmp/demo.html")
        XCTAssertEqual(PaneTab.normalizedFilePath("/var/log/app/"), "/var/log/app")
        XCTAssertEqual(PaneTab.normalizedFilePath("/"), "/")
        XCTAssertEqual(PaneTab.normalizedArtifactPath("/./plan.md"), "plan.md")
        XCTAssertEqual(PaneTab.normalizedArtifactPath("notes/./dir/../spec.md"), "notes/spec.md")
    }

    func testCanonicalWebKeyNormalizesEquivalentURLsAndMachines() {
        let a = PaneTab.canonicalWebKey(url: URL(string: "HTTPS://Example.COM:443"), node: nil, mainMachine: "hub-box")
        let b = PaneTab.canonicalWebKey(url: URL(string: "https://example.com/"), node: "laptop", mainMachine: "hub-box")
        XCTAssertEqual(a, b)

        let q1 = PaneTab.canonicalWebKey(url: URL(string: "https://example.com/app?tab=1#sec"), node: nil, mainMachine: "hub-box")
        let q2 = PaneTab.canonicalWebKey(url: URL(string: "https://example.com/app?tab=2#sec"), node: nil, mainMachine: "hub-box")
        XCTAssertNotEqual(q1, q2)

        let local1 = PaneTab.canonicalWebKey(url: URL(string: "http://127.0.0.1:8080"), node: nil, mainMachine: "hub-box")
        let local2 = PaneTab.canonicalWebKey(url: URL(string: "http://localhost:8080/"), node: "hub-box", mainMachine: "hub-box")
        let localIPv6 = PaneTab.canonicalWebKey(url: URL(string: "http://[::1]:8080/"), node: nil, mainMachine: "hub-box")
        let localZero = PaneTab.canonicalWebKey(url: URL(string: "http://0.0.0.0:8080"), node: nil, mainMachine: "hub-box")
        let localOther = PaneTab.canonicalWebKey(url: URL(string: "http://localhost:8080/"), node: "laptop", mainMachine: "hub-box")
        XCTAssertEqual(local1, local2)
        XCTAssertEqual(local1, localIPv6)
        XCTAssertEqual(local1, localZero)
        XCTAssertNotEqual(local1, localOther)

        let file1 = PaneTab.canonicalWebKey(url: URL(fileURLWithPath: "/tmp//a/../demo.html"), node: nil, mainMachine: "hub-box")
        let file2 = PaneTab.canonicalWebKey(url: URL(fileURLWithPath: "/tmp/demo.html"), node: "hub-box", mainMachine: "hub-box")
        let fileOther = PaneTab.canonicalWebKey(url: URL(fileURLWithPath: "/tmp/demo.html"), node: "laptop", mainMachine: "hub-box")
        let fileQueryA = PaneTab.canonicalWebKey(url: URL(string: "file:///tmp/demo.html?a=1#h"), node: nil, mainMachine: "hub-box")
        let fileQueryB = PaneTab.canonicalWebKey(url: URL(string: "file:///tmp/demo.html?a=2#h"), node: nil, mainMachine: "hub-box")
        XCTAssertEqual(file1, file2)
        XCTAssertNotEqual(file1, fileOther)
        XCTAssertNotEqual(fileQueryA, fileQueryB)

        XCTAssertNil(PaneTab.canonicalWebKey(url: nil, node: nil, mainMachine: "hub-box"))
    }

    func testCanonicalizeSupportsDistinctArtifactSessionResolution() {
        var strip = PaneTabStrip(tabs: [
            .member("retired-worker"),
            .member("live-worker"),
            .artifact(sessionID: "retired-worker", relPath: "./notes/spec.md"),
        ])

        let changed = strip.canonicalize(
            resolveSession: { $0 == "retired-worker" ? "live-worker" : $0 },
            resolveArtifactSession: { $0 },
            excluding: "main-scope",
            mainMachine: "hub-box"
        )

        XCTAssertTrue(changed)
        XCTAssertEqual(strip.tabs, [
            .member("live-worker"),
            .artifact(sessionID: "retired-worker", relPath: "notes/spec.md"),
        ])
    }

    func testCanonicalizeCollapsesRetiredMembersDuplicateWebsAndBlankTabs() {
        let web1 = UUID()
        let web2 = UUID()
        let blank1 = UUID()
        let blank2 = UUID()
        let urls: [UUID: URL?] = [
            web1: URL(string: "https://example.test"),
            web2: URL(string: "https://EXAMPLE.TEST/"),
            blank1: nil,
            blank2: nil,
        ]
        var strip = PaneTabStrip(tabs: [
            .member("retired-worker"),
            .member("live-worker"),
            .member("main-scope"),
            .web(web1),
            .web(web2),
            .web(blank1),
            .web(blank2),
            .artifact(sessionID: "retired-worker", relPath: "./notes/spec.md"),
            .artifact(sessionID: "live-worker", relPath: "notes/spec.md"),
        ])

        let changed = strip.canonicalize(
            resolveSession: { id in id == "retired-worker" ? "live-worker" : id },
            excluding: "main-scope",
            mainMachine: "hub-box",
            webKey: { id in
                guard let url = urls[id] ?? nil else { return nil }
                return PaneTab.canonicalWebKey(url: url, node: nil, mainMachine: "hub-box")
            }
        )

        XCTAssertTrue(changed)
        XCTAssertEqual(strip.tabs, [
            .member("live-worker"),
            .web(web1),
            .web(blank1),
            .artifact(sessionID: "live-worker", relPath: "notes/spec.md"),
        ])
    }

    func testBrainArtifactExtractionMatchesOnlyEligibleGeminiBrainFiles() {
        let art = PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity/brain/sess-1/./plan.md")
        XCTAssertEqual(art?.sessionID, "sess-1")
        XCTAssertEqual(art?.relPath, "plan.md")

        let nested = PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity-cli/brain/sess-2/docs/fig.png")
        XCTAssertEqual(nested?.sessionID, "sess-2")
        XCTAssertEqual(nested?.relPath, "docs/fig.png")

        // Rejected: forceSource, line anchors, ordinary repo /brain/ paths, scratch, hidden, unsupported ext.
        XCTAssertNil(PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity/brain/sess-1/plan.md", forceSource: true))
        XCTAssertNil(PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity/brain/sess-1/plan.md", hasLineAnchor: true))
        XCTAssertNil(PaneTab.brainArtifact(from: "/repo/src/brain/planner/main.swift"))
        XCTAssertNil(PaneTab.brainArtifact(from: "/repo/src/brain/planner/notes.md"))
        XCTAssertNil(PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity/brain/sess-1/scratch/tmp.md"))
        XCTAssertNil(PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity/brain/sess-1/.system_generated/log.txt"))
        XCTAssertNil(PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity/brain/sess-1/helper.swift"))
        XCTAssertNil(PaneTab.brainArtifact(from: "/home/ada/.gemini/antigravity/brain/sess-1/../../etc/passwd.md"))
    }
}
