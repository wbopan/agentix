import XCTest
@testable import AgentixCore

final class OverviewTests: XCTestCase {
    func testPartitionTracksSeparatesSignalsRecentIdleEarlierAndScheduledMonitors() {
        let now: Double = 1_000_000
        let tracks: [OverviewTrack] = [
            OverviewTrack(name: "t-old", displayName: "Old", status: .idle, lastTs: now - 10 * 3600),
            OverviewTrack(name: "t-watch", displayName: "Monitor", status: .idle, lastTs: now - 120, nextWake: now + 3600),
            OverviewTrack(name: "t-watch-busy", displayName: "Busy Monitor", status: .working, lastTs: now - 10, nextWake: now + 3600),
            OverviewTrack(name: "t-ready-older", displayName: "Ready Track", status: .ready, lastTs: now - 3600, unread: true),
            OverviewTrack(name: "t-ask", displayName: "Asking Track", status: .needsInput, statusReason: .question, lastTs: now - 60),
            OverviewTrack(name: "t-recent-idle", displayName: "Recent Idle", status: .idle, lastTs: now - 600),
        ]

        let result = OverviewGrouping.partitionTracks(tracks, now: now)
        // Tier 1 (live ask + working) precedes Tier 2, where fresh ready and recent idle sort chronologically.
        XCTAssertEqual(result.active.map(\.name), ["t-ask", "t-watch-busy", "t-recent-idle", "t-ready-older"])
        // Idle scheduled monitors live in Scheduled, not in Active or Earlier.
        XCTAssertEqual(result.earlier.map(\.name), ["t-old"])
    }

    func testPartitionTracksExpiresStaleUnreadCardsAndApprovalsAfter24HoursButKeepsLiveQuestions() {
        let now: Double = 1_000_000
        let sixDays: Double = 6 * 86_400
        let stale26h: Double = 26 * 3600
        let tracks: [OverviewTrack] = [
            OverviewTrack(name: "t-live-question", displayName: "Live Ask", status: .needsInput, statusReason: .question, lastTs: now - sixDays),
            OverviewTrack(name: "t-stale-unread", displayName: "Stale Unread", status: .ready, statusReason: .unread, lastTs: now - sixDays, unread: true),
            OverviewTrack(name: "t-stale-card", displayName: "Stale Card", status: .needsInput, statusReason: .card, lastTs: now - stale26h),
            OverviewTrack(name: "t-stale-approval", displayName: "Stale Approval", status: .needsInput, statusReason: .approval, lastTs: now - stale26h),
            OverviewTrack(name: "t-fresh-card", displayName: "Fresh Card", status: .needsInput, statusReason: .card, lastTs: now - 12 * 3600),
            OverviewTrack(name: "t-recent-idle", displayName: "Recent Idle", status: .idle, lastTs: now - 300),
        ]

        let result = OverviewGrouping.partitionTracks(tracks, now: now)
        XCTAssertEqual(result.active.map(\.name), ["t-fresh-card", "t-live-question", "t-recent-idle"])
        XCTAssertEqual(result.earlier.map(\.name), ["t-stale-approval", "t-stale-card", "t-stale-unread"])
        // Demoted stale tracks are normalized to idle so Earlier never shows stale warning badges.
        XCTAssertTrue(result.earlier.allSatisfy { $0.status == .idle && $0.statusReason == nil && !$0.unread })
    }

    func testAvailableFiltersHidesStripForStandaloneWorker() {
        let worker = SessionOverview(session: "s1", isCoordinator: false)
        XCTAssertEqual(OverviewGrouping.availableFilters(for: worker), [])

        let coordNoSched = SessionOverview(session: "s2", isCoordinator: true)
        XCTAssertEqual(OverviewGrouping.availableFilters(for: coordNoSched), [.all, .files])

        let coordWithSched = SessionOverview(
            session: "s3",
            isCoordinator: true,
            scheduled: [
                OverviewScheduled(id: 1, at: 200_000, channel: "ch", title: "Watch", sender: "a", agent: "a", agentLabel: "A")
            ]
        )
        XCTAssertEqual(OverviewGrouping.availableFilters(for: coordWithSched), [.all, .files, .scheduled])
    }

    func testSessionOverviewDecodesSnakeCaseJSON() throws {
        let json = """
        {
          "session": "sess-1",
          "agent": "lead",
          "is_coordinator": true,
          "workspace": {
            "repo": "agentix",
            "branch": "lead",
            "cwd": "~/workspace",
            "machine": "cloud",
            "files": []
          },
          "tracks": [
            {
              "name": "worker-1",
              "display_name": "Worker One",
              "brief_title": "UI work",
              "session": "sess-w1",
              "shape": "circle",
              "color": "#112233",
              "relation": "spawned",
              "state": "idle",
              "pose": "idle",
              "status": "needs_input",
              "status_reason": "card",
              "summary": "Pick an option",
              "last_ts": 1700000000,
              "last_work": 1700000000,
              "unread": true,
              "next_wake": null,
              "next_wake_title": null,
              "subagent": false,
              "artifacts": []
            }
          ],
          "connected": [],
          "deliverables": [],
          "references": [],
          "scheduled": []
        }
        """
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let decoded = try decoder.decode(SessionOverview.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.isCoordinator)
        XCTAssertEqual(decoded.tracks.count, 1)
        XCTAssertEqual(decoded.tracks[0].status, .needsInput)
        XCTAssertEqual(decoded.tracks[0].statusReason, .card)
        XCTAssertEqual(decoded.tracks[0].label, "Worker One")
    }

    func testMergedDeliverablesPreservesSamePathAcrossMachines() {
        let ov = SessionOverview(
            session: "sess-1",
            deliverables: [
                OverviewDeliverable(id: "file:mac-a:/tmp/a.png", name: "a.png", kind: .image, path: "/tmp/a.png", machine: "mac-a", mtime: 200),
            ]
        )
        let local = [
            ArtifactSummary(id: "a.png", name: "a.png", relPath: "a.png", kind: "image", mtime: 100, path: "/tmp/a.png", machine: "mac-b"),
            ArtifactSummary(id: "a-dup.png", name: "a.png", relPath: "a-dup.png", kind: "image", mtime: 150, path: "/tmp/a.png", machine: "mac-a"),
        ]
        let merged = OverviewGrouping.mergedDeliverables(overview: ov, localArtifacts: local, sessionID: "sess-1")
        XCTAssertEqual(merged.count, 2)
        XCTAssertEqual(Set(merged.compactMap(\.machine)), Set(["mac-a", "mac-b"]))
    }

    func testScheduledRowKeyDisambiguatesMultiRecipientPost() {
        let s1 = OverviewScheduled(id: 1, at: 1000, channel: "ch", title: "Sync", sender: "lead", agent: "a0", agentLabel: "A0")
        let s2 = OverviewScheduled(id: 1, at: 1000, channel: "ch", title: "Sync", sender: "lead", agent: "a1", agentLabel: "A1")
        XCTAssertNotEqual(s1.rowKey, s2.rowKey)
        XCTAssertEqual(s1.rowKey, "1:a0")
        XCTAssertEqual(s2.rowKey, "1:a1")
    }

    func testFallbackOverviewMarksAskingPeerWithQuestionReason() {
        let now: Double = 1_000_000
        let peer = PeerAgent(
            name: "worker-1",
            displayName: "Worker 1",
            session: "sess-w1",
            state: "asking",
            lastTs: now - 48 * 3600,
            spawnedBy: "lead"
        )
        let ov = OverviewGrouping.fallbackOverview(
            sessionID: "sess-lead",
            selfBoardID: "lead",
            peers: [peer],
            artifacts: [],
            cwd: nil,
            liveState: { _ in .asking }
        )
        XCTAssertEqual(ov.tracks.first?.status, .needsInput)
        XCTAssertEqual(ov.tracks.first?.statusReason, .question)
        // Must survive 24h staleness expiry because statusReason is .question.
        let parts = OverviewGrouping.partitionTracks(ov.tracks, now: now)
        XCTAssertEqual(parts.active.map(\.name), ["worker-1"])
    }

    func testDeliverableExternalWebURLRejectsRelativeAndNonHTTP() {
        let relativeFS = OverviewDeliverable(id: "1", name: "a.png", kind: .image, path: "/tmp/a.png", url: "/v1/fs/raw?path=%2Ftmp%2Fa.png")
        XCTAssertNil(relativeFS.externalWebURL)

        let relativeBrain = OverviewDeliverable(id: "2", name: "demo.html", kind: .html, url: "/v1/sessions/s1/brain/demo.html")
        XCTAssertNil(relativeBrain.externalWebURL)

        let fileScheme = OverviewDeliverable(id: "3", name: "local", kind: .link, url: "file:///etc/passwd")
        XCTAssertNil(fileScheme.externalWebURL)

        let sshScheme = OverviewDeliverable(id: "4", name: "ssh", kind: .link, url: "ssh://host.example")
        XCTAssertNil(sshScheme.externalWebURL)

        let noHost = OverviewDeliverable(id: "5", name: "bad", kind: .link, url: "https:///just-path")
        XCTAssertNil(noHost.externalWebURL)

        let localhost = OverviewDeliverable(id: "6", name: "dev", kind: .link, url: "http://localhost:3000/dashboard")
        XCTAssertEqual(localhost.externalWebURL?.absoluteString, "http://localhost:3000/dashboard")

        let external = OverviewDeliverable(id: "7", name: "docs", kind: .link, url: "HTTPS://example.com/guide?a=1")
        XCTAssertEqual(external.externalWebURL?.absoluteString, "HTTPS://example.com/guide?a=1")
    }
}
