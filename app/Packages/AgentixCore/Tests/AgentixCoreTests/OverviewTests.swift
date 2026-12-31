import XCTest
@testable import AgentixCore

final class OverviewTests: XCTestCase {
    func testPartitionTrackSectionsLocksWorkingByCreatedAndOthersByLastEvent() {
        let now: Double = 1_000_000
        let tracks: [OverviewTrack] = [
            // Idle (>24h): long-lived thread created 10d ago that finished 25h ago lands at row 1
            // ahead of a newer-created thread that finished 32h ago.
            OverviewTrack(name: "t-old-longlived", displayName: "Long-Lived", status: .idle, created: now - 10 * 86_400, lastTs: now - 25 * 3600),
            OverviewTrack(name: "t-old-short", displayName: "Short Earlier", status: .idle, created: now - 35 * 3600, lastTs: now - 32 * 3600),
            // Working (live + scheduled watches): locked strictly by created desc, not live-vs-watch or nextWake.
            OverviewTrack(name: "t-watch-late", displayName: "Monitor Late", status: .idle, created: now - 1000, lastTs: now - 600, nextWake: now + 7200),
            OverviewTrack(name: "t-watch-soon", displayName: "Monitor Soon", status: .idle, created: now - 3000, lastTs: now - 120, nextWake: now + 1800),
            OverviewTrack(name: "t-watch-busy", displayName: "Busy Monitor", status: .working, created: now - 2000, lastTs: now - 10, nextWake: now + 3600),
            // Needs Attention (needsInput + ready): sorted by latest real event (stableTs) desc.
            OverviewTrack(name: "t-ready-older-event", displayName: "Ready Older Event", status: .ready, created: now - 1200, lastTs: now - 3600, unread: true),
            OverviewTrack(name: "t-ask-newer-event", displayName: "Asking Newer Event", status: .needsInput, statusReason: .question, created: now - 5000, lastTs: now - 60),
            // Idle (<=24h): sorted by latest real event (stableTs) desc, with name asc tie-breaker.
            OverviewTrack(name: "t-done-b", displayName: "Done B", status: .idle, created: now - 1500, lastTs: now - 900),
            OverviewTrack(name: "t-done-a", displayName: "Done A", status: .idle, created: now - 4000, lastTs: now - 900),
            OverviewTrack(name: "t-done-latest", displayName: "Done Latest", status: .idle, created: now - 6000, lastTs: now - 100),
        ]

        let sections = OverviewGrouping.partitionTrackSections(tracks, now: now)
        XCTAssertEqual(sections.needsAttention.map(\.name), ["t-ask-newer-event", "t-ready-older-event"])
        XCTAssertEqual(sections.working.map(\.name), ["t-watch-late", "t-watch-busy", "t-watch-soon"])
        XCTAssertEqual(sections.idle.map(\.name), ["t-done-latest", "t-done-a", "t-done-b", "t-old-longlived", "t-old-short"])
        XCTAssertTrue(sections.archived.isEmpty)
    }

    func testPartitionTrackSectionsExpiresStaleSignalsAndStabilizesOrderAgainstLastWork() {
        let now: Double = 1_000_000
        let sixDays: Double = 6 * 86_400
        let stale26h: Double = 26 * 3600
        let tracks: [OverviewTrack] = [
            OverviewTrack(name: "t-live-question", displayName: "Live Ask", status: .needsInput, statusReason: .question, created: now - sixDays, lastTs: now - sixDays),
            OverviewTrack(name: "t-stale-unread", displayName: "Stale Unread", status: .ready, statusReason: .unread, created: now - sixDays, lastTs: now - sixDays, unread: true),
            OverviewTrack(name: "t-stale-card", displayName: "Stale Card", status: .needsInput, statusReason: .card, created: now - stale26h, lastTs: now - stale26h),
            OverviewTrack(name: "t-stale-approval", displayName: "Stale Approval", status: .needsInput, statusReason: .approval, created: now - stale26h, lastTs: now - stale26h),
            OverviewTrack(name: "t-fresh-card", displayName: "Fresh Card", status: .needsInput, statusReason: .card, created: now - 12 * 3600, lastTs: now - 12 * 3600),
            // t-older-done has a newer silent `lastWork` than t-newer-done, but older `lastTs`, so it must stay behind t-newer-done.
            OverviewTrack(name: "t-older-done", displayName: "Older Done", status: .idle, created: now - 1800, lastTs: now - 1800, lastWork: now - 5),
            OverviewTrack(name: "t-newer-done", displayName: "Newer Done", status: .idle, created: now - 7200, lastTs: now - 300, lastWork: now - 300),
        ]

        let sections = OverviewGrouping.partitionTrackSections(tracks, now: now)
        XCTAssertEqual(sections.needsAttention.map(\.name), ["t-fresh-card", "t-live-question"])
        XCTAssertEqual(sections.working, [])
        XCTAssertEqual(sections.idle.map(\.name), ["t-newer-done", "t-older-done", "t-stale-approval", "t-stale-card", "t-stale-unread"])
        XCTAssertTrue(sections.archived.isEmpty)
        XCTAssertTrue(sections.idle.allSatisfy { $0.status == .idle && $0.statusReason == nil && !$0.unread })
    }

    func testOnlyExplicitArchiveHidesTracksAndOverridesSignals() {
        var tracks = (0..<12).map { OverviewTrack(name: "w\($0)", displayName: "", lastTs: Double($0)) }
        tracks.append(OverviewTrack(name: "closed", displayName: "", archivedAt: 100, status: .needsInput,
                                    statusReason: .question, unread: true, nextWake: 200000))
        tracks.append(OverviewTrack(name: "error", displayName: "", status: .failed))
        let sections = OverviewGrouping.partitionTrackSections(tracks, now: 100000)
        XCTAssertEqual(sections.idle.count, 12)
        XCTAssertEqual(OverviewGrouping.collapsedIdleCount, 8)
        XCTAssertEqual(sections.archived.map(\.name), ["closed"])
        XCTAssertEqual(sections.archived.first?.unread, false)
        XCTAssertNil(sections.archived.first?.statusReason)
        XCTAssertEqual(sections.needsAttention.map(\.name), ["error"])
    }

    func testMissionAndStatusDetailAvoidDuplicateLines() {
        let withBoth = OverviewTrack(name: "a", displayName: "A", briefTitle: "Audit eval scores", summary: "Waiting on GPU budget")
        XCTAssertEqual(withBoth.missionText, "Audit eval scores")
        XCTAssertEqual(withBoth.statusDetailText, "Waiting on GPU budget")

        let duplicate = OverviewTrack(name: "b", displayName: "B", briefTitle: "Audit eval scores", summary: "Audit eval scores")
        XCTAssertEqual(duplicate.missionText, "Audit eval scores")
        XCTAssertEqual(duplicate.statusDetailText, "")

        let summaryOnly = OverviewTrack(name: "c", displayName: "C", briefTitle: "", summary: "Legacy summary")
        XCTAssertEqual(summaryOnly.missionText, "Legacy summary")
        XCTAssertEqual(summaryOnly.statusDetailText, "")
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
              "created": 1699990000,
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
        XCTAssertEqual(decoded.tracks[0].created, 1_699_990_000)
        XCTAssertEqual(decoded.tracks[0].sortCreatedTs, 1_699_990_000)
        XCTAssertEqual(decoded.tracks[0].label, "Worker One")
    }

    func testMergedDeliverablesDeduplicatesTildeVsExpandedArtifactPathsAndPartitionsRecency() {
        let now: Double = 10_000_000
        let ov = SessionOverview(
            session: "sess-1",
            deliverables: [
                OverviewDeliverable(
                    id: "art:sess-1:chart.png",
                    name: "chart.png",
                    kind: .image,
                    path: "~/artifacts/proj/chart.png",
                    relPath: "chart.png",
                    machine: "cloud",
                    session: "sess-1",
                    mtime: now - 10 * 86_400
                ),
                OverviewDeliverable(
                    id: "art:sess-1:fresh.md",
                    name: "fresh.md",
                    kind: .markdown,
                    path: "~/artifacts/proj/fresh.md",
                    relPath: "fresh.md",
                    machine: "cloud",
                    session: "sess-1",
                    mtime: now - 3600
                ),
            ]
        )
        let local = [
            ArtifactSummary(
                id: "chart.png",
                name: "chart.png",
                relPath: "chart.png",
                kind: "image",
                summary: "Domain breakdown",
                mtime: now - 10 * 86_400,
                size: 4096,
                requestFeedback: true,
                url: "/v1/sessions/sess-1/brain/chart.png",
                path: "/home/ada/artifacts/proj/chart.png",
                machine: nil
            ),
        ]
        let merged = OverviewGrouping.mergedDeliverables(overview: ov, localArtifacts: local, sessionID: "sess-1", mainMachine: "cloud")
        XCTAssertEqual(merged.count, 2)
        let chart = merged.first(where: { $0.name == "chart.png" })
        // Merge semantics preserve local needsReview, summary, size, and /brain/ URL instead of dropping them.
        XCTAssertEqual(chart?.needsReview, true)
        XCTAssertEqual(chart?.summary, "Domain breakdown")
        XCTAssertEqual(chart?.size, 4096)
        XCTAssertEqual(chart?.url, "/v1/sessions/sess-1/brain/chart.png?v=9136000")

        // Pending-review artifact stays in recent even when >7d old; non-review >7d settles into older.
        let partsWithReview = OverviewGrouping.partitionDeliverables(merged, now: now)
        XCTAssertEqual(Set(partsWithReview.recent.map { $0.name }), Set(["fresh.md", "chart.png"]))
        let olderOnly = OverviewGrouping.partitionDeliverables([
            OverviewDeliverable(id: "old", name: "old.png", kind: .image, mtime: now - 10 * 86_400),
            OverviewDeliverable(id: "new", name: "new.md", kind: .markdown, mtime: now - 3600),
        ], now: now)
        XCTAssertEqual(olderOnly.recent.map(\.name), ["new.md"])
        XCTAssertEqual(olderOnly.older.map(\.name), ["old.png"])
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

    func testSingleLineSubtitleHelpersAndCIWaitGrouping() throws {
        let now: Double = 2_000_000
        let ciTrack = OverviewTrack(
            name: "ci-worker",
            displayName: "CI Worker",
            briefTitle: "Implement #159",
            status: .idle,
            created: now - 500,
            lastTs: now - 60,
            waitingDetail: "CI agentix #159 (2 left)",
            waitKind: .ci
        )
        XCTAssertTrue(ciTrack.hasActiveWait)
        XCTAssertFalse(ciTrack.hasScheduledWatch)
        XCTAssertEqual(ciTrack.waitingSubtitle, "CI agentix #159 (2 left)")

        let sections = OverviewGrouping.partitionTrackSections([ciTrack], now: now)
        XCTAssertEqual(sections.working.map(\.name), ["ci-worker"])
        XCTAssertEqual(sections.idle, [])

        // Working subtitle prefers workingDetail, bridges via waitingDetail during SSE wake transition, then briefTitle.
        let liveWithStep = OverviewTrack(
            name: "live",
            displayName: "Live",
            briefTitle: "Initial mission",
            status: .working,
            summary: "Old summary",
            workingDetail: "Verify PR #159 tests",
            waitingDetail: "Check CI"
        )
        XCTAssertEqual(liveWithStep.workingSubtitle, "Verify PR #159 tests")

        let sseJustWoke = OverviewTrack(
            name: "woke",
            displayName: "Woke",
            briefTitle: "Initial mission",
            status: .working,
            summary: "Old summary",
            waitingDetail: "Check nightly build"
        )
        XCTAssertEqual(sseJustWoke.workingSubtitle, "Check nightly build")

        // plain(_:) preserves Python dunder / double-underscore identifiers while still stripping prose bold.
        XCTAssertEqual(plain("Fix __init__.py and foo__bar"), "Fix __init__.py and foo__bar")
        XCTAssertEqual(plain("__Important check__ on **PR #12**"), "Important check on PR #12")

        // OverviewRefreshState clears stale workingDetail across SSE transitions and queues a single
        // trailing re-fetch when a second transition arrives while a delayed HTTP fetch is in flight.
        var refresh = OverviewRefreshState()
        let cachedTrack = OverviewTrack(
            name: "worker",
            displayName: "Worker",
            briefTitle: "Mission brief",
            session: "sess-w",
            status: .working,
            workingDetail: "Old step A"
        )
        XCTAssertTrue(refresh.beginFetch("sess-lead"))
        XCTAssertFalse(refresh.finishFetch("sess-lead", startedAt: 100, succeeded: true))
        XCTAssertFalse(refresh.shouldClearWorkingDetail(parentID: "sess-lead", track: cachedTrack))

        // Transition 1: worker goes idle at t=105 -> HTTP #1 starts at t=105 and is delayed in flight.
        refresh.noteTransition(sessionID: "sess-w", wasWorking: true, isWorking: false, at: 105)
        XCTAssertTrue(refresh.beginFetch("sess-lead"))
        XCTAssertTrue(refresh.shouldClearWorkingDetail(parentID: "sess-lead", track: cachedTrack))

        // Transition 2: while HTTP #1 is still in flight, worker starts a new turn at t=106.
        refresh.noteTransition(sessionID: "sess-w", wasWorking: false, isWorking: true, at: 106)
        XCTAssertFalse(refresh.beginFetch("sess-lead")) // coalesced into pendingRerun

        // Delayed HTTP #1 (started at 105) finishes: triggers trailing rerun AND still clears stale workingDetail.
        XCTAssertTrue(refresh.finishFetch("sess-lead", startedAt: 105, succeeded: true))
        XCTAssertTrue(refresh.shouldClearWorkingDetail(parentID: "sess-lead", track: cachedTrack))

        // Follow-up HTTP #2 starts at t=107 and lands with fresh state -> workingDetail is now fresh.
        XCTAssertTrue(refresh.beginFetch("sess-lead"))
        XCTAssertFalse(refresh.finishFetch("sess-lead", startedAt: 107, succeeded: true))
        XCTAssertFalse(refresh.shouldClearWorkingDetail(parentID: "sess-lead", track: cachedTrack))

        let legacyWaiting = OverviewTrack(
            name: "sched",
            displayName: "Sched",
            briefTitle: "Old brief",
            status: .idle,
            nextWake: now + 600,
            nextWakeTitle: "Nightly check"
        )
        XCTAssertEqual(legacyWaiting.waitingSubtitle, "Nightly check")

        let attn = OverviewTrack(name: "attn", displayName: "Attn", briefTitle: "Task brief", summary: "Pick an option")
        XCTAssertEqual(attn.needsAttentionSubtitle, "Pick an option")
        let attnFallback = OverviewTrack(name: "attn2", displayName: "Attn2", briefTitle: "Task brief", summary: "")
        XCTAssertEqual(attnFallback.needsAttentionSubtitle, "Task brief")

        // Forward-compatible decoding for unknown wait_kind values.
        let json = """
        {
          "name": "future",
          "display_name": "Future",
          "brief_title": "Mission",
          "session": "s-future",
          "shape": null,
          "color": null,
          "relation": "spawned",
          "state": "idle",
          "pose": "idle",
          "status": "idle",
          "status_reason": null,
          "summary": "",
          "created": 1999900,
          "last_ts": 1999950,
          "last_work": null,
          "unread": false,
          "next_wake": null,
          "next_wake_title": null,
          "working_detail": null,
          "waiting_detail": "Waiting on external webhook",
          "wait_kind": "webhook",
          "subagent": false,
          "artifacts": []
        }
        """
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let decoded = try decoder.decode(OverviewTrack.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.waitKind, .other)
        XCTAssertTrue(decoded.hasActiveWait)
        XCTAssertEqual(decoded.waitingSubtitle, "Waiting on external webhook")
    }

    func testOverviewToolbarDoesNotFeedPixelRoundingBackIntoLayout() throws {
        // Window-space samples from a 477.25 pt split with Files 9 and Scheduled 1.
        // The trailing viewer rounded by half a point, moving the picker a full point.
        var overhead: CGFloat?
        for (pickerX, trailing) in [(659.0, 162.0), (658.0, 162.5), (659.0, 162.0)] {
            let margin = try XCTUnwrap(OverviewToolbarLayout.measuredRightOverhead(
                windowWidth: 1120, pickerMaxX: pickerX + 291, trailingWidth: trailing, previous: overhead
            ))
            overhead = margin
            XCTAssertEqual(margin, 8)
            for (files, scheduled, width) in [(9, 1, 291.0), (10, 1, 291.0), (99, 10, 315.0)] {
                let plan = OverviewToolbarLayout.resolve(
                    paneWidth: 477.25, isFullWidthOverlay: false, filters: [.all, .files, .scheduled],
                    filesCount: files, scheduledCount: scheduled, measuredWithCountsWidth: width,
                    rightOverhead: margin
                )
                XCTAssertTrue(plan.showCounts)
                // At this width the trailing controls keep their minimum room, which is a little more
                // than centering would leave, so the Picker's trailing edge holds still.
                XCTAssertEqual(1120 - margin - plan.trailingWidth, 1024)
            }
        }
        // A real change to toolbar margins must still be applied.
        XCTAssertEqual(OverviewToolbarLayout.measuredRightOverhead(
            windowWidth: 1120, pickerMaxX: 942, trailingWidth: 162, previous: overhead
        ), 16)
    }

    /// Window-space distance from the split divider to the Picker: the empty leading item, which an OS with
    /// wider hidden-item margins draws that much wider, and the Picker's own viewer margin.
    private func splitLeading(_ plan: OverviewToolbarLayout.Plan, rightOverhead: CGFloat) -> CGFloat {
        plan.leadingWidth + OverviewToolbarLayout.pickerViewerMargin + rightOverhead - OverviewToolbarLayout.baseRightOverhead
    }

    func testOverviewToolbarCentersThePickerInThePane() {
        let tabs: [OverviewFilter] = [.all, .files, .scheduled]
        func plan(_ pane: CGFloat, width: CGFloat, overhead: CGFloat) -> OverviewToolbarLayout.Plan {
            OverviewToolbarLayout.resolve(
                paneWidth: pane, isFullWidthOverlay: false, filters: tabs, filesCount: 9, scheduledCount: 1,
                measuredWithCountsWidth: width, rightOverhead: overhead
            )
        }
        for overhead in [OverviewToolbarLayout.baseRightOverhead, OverviewToolbarLayout.defaultRightOverhead] {
            for pane in stride(from: CGFloat(510), through: 900, by: 0.25) {
                for width in [CGFloat(291), 297.5] {
                    let p = plan(pane, width: width, overhead: overhead)
                    let midX = splitLeading(p, rightOverhead: overhead) + p.pickerWidth / 2
                    XCTAssertEqual(midX, floor(pane) / 2, accuracy: 1)
                    XCTAssertEqual(p.trailingItemWidth, floor(p.trailingItemWidth))
                    XCTAssertEqual(p.leadingWidth, floor(p.leadingWidth))
                }
            }
            // Too narrow to center: the trailing controls keep their room and the Picker moves left,
            // never past Overview's 16 pt content margin.
            let narrow = plan(420, width: 291, overhead: overhead)
            XCTAssertEqual(narrow.trailingWidth, OverviewToolbarLayout.minTrailingWidth)
            let leading = splitLeading(narrow, rightOverhead: overhead)
            XCTAssertGreaterThanOrEqual(leading, OverviewToolbarLayout.splitLeadingInset)
            XCTAssertLessThan(leading + narrow.pickerWidth / 2, 210)
        }
        // A pane over the whole window centers in the window, not in what the window buttons leave.
        let overlay = OverviewToolbarLayout.resolve(
            paneWidth: 760, centerSpan: 900, isFullWidthOverlay: true, filters: tabs, filesCount: 9, scheduledCount: 1,
            measuredWithCountsWidth: 291, rightOverhead: OverviewToolbarLayout.baseRightOverhead
        )
        XCTAssertEqual(OverviewToolbarLayout.baseRightOverhead + overlay.trailingWidth + 291 / 2, 450, accuracy: 1)
    }

    func testOverviewToolbarRoundsTheTwoViewersTogether() {
        // A cold start with Scheduled 9 reports 8.5 pt despite an 8 pt system margin.
        let margin = OverviewToolbarLayout.measuredRightOverhead(
            windowWidth: 1120, pickerMaxX: 957, trailingWidth: 154.5, previous: 8
        )
        XCTAssertEqual(margin, 8)
        for (count, width) in [(9, 298.5), (10, 315.0), (99, 322.5), (100, 339.0)] {
            let plan = OverviewToolbarLayout.resolve(
                paneWidth: 477.25, isFullWidthOverlay: false, filters: [.all, .files, .scheduled],
                filesCount: 9, scheduledCount: count, measuredWithCountsWidth: width, rightOverhead: 8
            )
            XCTAssertTrue(plan.showCounts)
            XCTAssertEqual(plan.pickerWidth, width)
            // AppKit reserves whole points independently for each viewer. The platter
            // must also fill its viewer to avoid a half-point leading gap.
            let platter = width + plan.pickerTrailingInset
            XCTAssertEqual(platter, ceil(width))
            XCTAssertEqual(1120 - 8 - ceil(plan.trailingItemWidth), 1024)
            // The leading item fills exactly what is left of the 477 pt pane.
            XCTAssertEqual(1120 - 477 + splitLeading(plan, rightOverhead: 8) + platter, 1024)
        }
    }

    func testOverviewToolbarLayoutResponsiveTiersAndWidthInvariants() {
        let threeTabs: [OverviewFilter] = [.all, .files, .scheduled]
        let twoTabs: [OverviewFilter] = [.all, .files]

        // Empty filters never claim the toolbar.
        let empty = OverviewToolbarLayout.resolve(
            paneWidth: 460,
            isFullWidthOverlay: false,
            filters: [],
            filesCount: 0,
            scheduledCount: 0
        )
        XCTAssertFalse(empty.showInToolbar)

        // Standard split pane (420 pt): 3 tabs with counts fit on both macOS 27.4 (8 pt right overhead)
        // and macOS 27.0 (16 pt right overhead), preserving 16 pt leading clearance right of the split divider.
        for rightOverhead in [OverviewToolbarLayout.baseRightOverhead, OverviewToolbarLayout.defaultRightOverhead] {
            let wide = OverviewToolbarLayout.resolve(
                paneWidth: 420,
                isFullWidthOverlay: false,
                filters: threeTabs,
                filesCount: 34,
                scheduledCount: 3,
                measuredWithCountsWidth: 297,
                measuredTitleOnlyWidth: 262.5,
                rightOverhead: rightOverhead
            )
            XCTAssertTrue(wide.showInToolbar)
            XCTAssertTrue(wide.showCounts)
            XCTAssertEqual(wide.pickerWidth, 297, accuracy: 0.001)
            XCTAssertGreaterThanOrEqual(wide.trailingWidth, OverviewToolbarLayout.minTrailingWidth)
            XCTAssertEqual(
                splitLeading(wide, rightOverhead: rightOverhead) + wide.pickerWidth + wide.trailingWidth + rightOverhead,
                420,
                accuracy: 0.001
            )
            XCTAssertEqual(OverviewToolbarLayout.label(for: .files, filesCount: 34, scheduledCount: 3, showCounts: wide.showCounts), "Files 34")
            XCTAssertEqual(OverviewToolbarLayout.label(for: .scheduled, filesCount: 34, scheduledCount: 3, showCounts: wide.showCounts), "Scheduled 3")
        }

        // Medium split pane (380 pt on macOS 27.4): 3 tabs drop counts to stay in toolbar without clipping.
        let medium = OverviewToolbarLayout.resolve(
            paneWidth: 380,
            isFullWidthOverlay: false,
            filters: threeTabs,
            filesCount: 34,
            scheduledCount: 3,
            measuredWithCountsWidth: 297,
            measuredTitleOnlyWidth: 262.5,
            rightOverhead: OverviewToolbarLayout.baseRightOverhead
        )
        XCTAssertTrue(medium.showInToolbar)
        XCTAssertFalse(medium.showCounts)
        XCTAssertEqual(medium.pickerWidth, 262.5, accuracy: 0.001)
        XCTAssertGreaterThanOrEqual(medium.trailingWidth, OverviewToolbarLayout.minTrailingWidth)
        XCTAssertEqual(
            splitLeading(medium, rightOverhead: OverviewToolbarLayout.baseRightOverhead) + medium.pickerWidth + medium.trailingWidth + OverviewToolbarLayout.baseRightOverhead,
            380,
            accuracy: 0.001
        )
        XCTAssertEqual(OverviewToolbarLayout.label(for: .files, filesCount: 34, scheduledCount: 3, showCounts: medium.showCounts), "Files")

        // Minimum split pane (300 pt):
        // 3 tabs fall back cleanly to content area; 2 tabs with counts still fit in toolbar on both OS builds.
        let narrowThree = OverviewToolbarLayout.resolve(
            paneWidth: 300,
            isFullWidthOverlay: false,
            filters: threeTabs,
            filesCount: 34,
            scheduledCount: 3,
            measuredWithCountsWidth: 297,
            measuredTitleOnlyWidth: 262.5,
            rightOverhead: OverviewToolbarLayout.baseRightOverhead
        )
        XCTAssertFalse(narrowThree.showInToolbar)

        for rightOverhead in [OverviewToolbarLayout.baseRightOverhead, OverviewToolbarLayout.defaultRightOverhead] {
            let narrowTwo = OverviewToolbarLayout.resolve(
                paneWidth: 300,
                isFullWidthOverlay: false,
                filters: twoTabs,
                filesCount: 34,
                scheduledCount: 0,
                measuredWithCountsWidth: 144,
                rightOverhead: rightOverhead
            )
            XCTAssertTrue(narrowTwo.showInToolbar)
            XCTAssertTrue(narrowTwo.showCounts)
            XCTAssertGreaterThanOrEqual(narrowTwo.trailingWidth, OverviewToolbarLayout.minTrailingWidth)
            XCTAssertEqual(
                splitLeading(narrowTwo, rightOverhead: rightOverhead) + narrowTwo.pickerWidth + narrowTwo.trailingWidth + rightOverhead,
                300,
                accuracy: 0.001
            )
        }

        // Full-width overlay accounts for `<` Back-to-Chat item and OS hidden-item viewer margins cleanly.
        let overlay274 = OverviewToolbarLayout.resolve(
            paneWidth: 544,
            isFullWidthOverlay: true,
            filters: threeTabs,
            filesCount: 34,
            scheduledCount: 3,
            measuredWithCountsWidth: 297,
            rightOverhead: OverviewToolbarLayout.baseRightOverhead
        )
        XCTAssertTrue(overlay274.showInToolbar)
        XCTAssertTrue(overlay274.showCounts)
        XCTAssertEqual(
            OverviewToolbarLayout.overlayLeadingBase + 4 + overlay274.leadingWidth + overlay274.pickerWidth + overlay274.trailingWidth,
            544,
            accuracy: 0.001
        )

        let overlay270 = OverviewToolbarLayout.resolve(
            paneWidth: 544,
            isFullWidthOverlay: true,
            filters: threeTabs,
            filesCount: 34,
            scheduledCount: 3,
            measuredWithCountsWidth: 297,
            rightOverhead: OverviewToolbarLayout.defaultRightOverhead
        )
        XCTAssertTrue(overlay270.showInToolbar)
        XCTAssertTrue(overlay270.showCounts)
        // Each of the three hidden-background items (`<`, the leading room, the trailing controls) is 8 pt wider.
        XCTAssertEqual(
            overlay270.leadingWidth + overlay270.trailingWidth,
            overlay274.leadingWidth + overlay274.trailingWidth - 24,
            accuracy: 0.001
        )

        // Live right-overhead measurement handles both macOS 27.4 (8 pt) and macOS 27.0 (16 pt)
        // and rejects transient out-of-range frames.
        XCTAssertEqual(
            OverviewToolbarLayout.measuredRightOverhead(windowWidth: 1000, pickerMaxX: 813, trailingWidth: 179),
            8.0
        )
        XCTAssertEqual(
            OverviewToolbarLayout.measuredRightOverhead(windowWidth: 1000, pickerMaxX: 813, trailingWidth: 171),
            16.0
        )
        XCTAssertNil(OverviewToolbarLayout.measuredRightOverhead(windowWidth: 1000, pickerMaxX: 200, trailingWidth: 179))
        XCTAssertNil(OverviewToolbarLayout.measuredRightOverhead(windowWidth: 0, pickerMaxX: 813, trailingWidth: 179))

        // Cold-start heuristics (before live measurement) conservatively overestimate all calibrated
        // macOS 27 AppKit widths so first frames never bounce back to the content area.
        XCTAssertGreaterThanOrEqual(
            OverviewToolbarLayout.requiredPickerWidth(filters: twoTabs, filesCount: 34, scheduledCount: 0, showCounts: true),
            144
        )
        XCTAssertGreaterThanOrEqual(
            OverviewToolbarLayout.requiredPickerWidth(filters: twoTabs, filesCount: 128, scheduledCount: 0, showCounts: true),
            153
        )
        XCTAssertGreaterThanOrEqual(
            OverviewToolbarLayout.requiredPickerWidth(filters: threeTabs, filesCount: 34, scheduledCount: 3, showCounts: false),
            262.5
        )
        XCTAssertGreaterThanOrEqual(
            OverviewToolbarLayout.requiredPickerWidth(filters: threeTabs, filesCount: 34, scheduledCount: 3, showCounts: true),
            297
        )
        XCTAssertGreaterThanOrEqual(
            OverviewToolbarLayout.requiredPickerWidth(filters: threeTabs, filesCount: 34, scheduledCount: 12, showCounts: true),
            315
        )

        let coldStartMedium = OverviewToolbarLayout.resolve(
            paneWidth: 380,
            isFullWidthOverlay: false,
            filters: threeTabs,
            filesCount: 34,
            scheduledCount: 3,
            rightOverhead: OverviewToolbarLayout.baseRightOverhead
        )
        XCTAssertTrue(coldStartMedium.showInToolbar)
        XCTAssertFalse(coldStartMedium.showCounts)
        XCTAssertGreaterThanOrEqual(coldStartMedium.pickerWidth, 262.5)
        XCTAssertGreaterThanOrEqual(coldStartMedium.trailingWidth, OverviewToolbarLayout.minTrailingWidth)

        // Stale/poisoned cache guards:
        // 1. A stale with-counts width (297 pt) leaking into title-only cache must fall back to heuristic
        //    instead of locking out the title-only toolbar tier.
        let poisonedTitleOnly = OverviewToolbarLayout.resolve(
            paneWidth: 380,
            isFullWidthOverlay: false,
            filters: threeTabs,
            filesCount: 34,
            scheduledCount: 3,
            measuredWithCountsWidth: 297,
            measuredTitleOnlyWidth: 297,
            rightOverhead: OverviewToolbarLayout.baseRightOverhead
        )
        XCTAssertTrue(poisonedTitleOnly.showInToolbar)
        XCTAssertFalse(poisonedTitleOnly.showCounts)
        XCTAssertLessThan(poisonedTitleOnly.pickerWidth, 297)

        // 2. An implausibly small 2-tab width (144 pt) leaking into a 3-tab cache must be rejected.
        let poisonedSmallThreeTab = OverviewToolbarLayout.resolve(
            paneWidth: 420,
            isFullWidthOverlay: false,
            filters: threeTabs,
            filesCount: 34,
            scheduledCount: 3,
            measuredWithCountsWidth: 144,
            rightOverhead: OverviewToolbarLayout.baseRightOverhead
        )
        XCTAssertTrue(poisonedSmallThreeTab.showInToolbar)
        XCTAssertGreaterThanOrEqual(poisonedSmallThreeTab.pickerWidth, 297)
    }

    func testCustomOverviewExpiryHoursControlsStaleSignalPartitioning() {
        let now: Double = 3_000_000
        let sixteenHoursAgo = now - (16 * 3600)
        let thirtySixHoursAgo = now - (36 * 3600)
        let tracks = [
            OverviewTrack(
                name: "reply-16h",
                displayName: "Reply 16h",
                status: .ready,
                statusReason: .unread,
                lastTs: sixteenHoursAgo,
                unread: true
            ),
            OverviewTrack(
                name: "reply-36h",
                displayName: "Reply 36h",
                status: .ready,
                statusReason: .unread,
                lastTs: thirtySixHoursAgo,
                unread: true
            ),
        ]

        // 12h expiry drops both 16h and 36h signals to Idle.
        let strict = OverviewGrouping.partitionTrackSections(
            tracks,
            now: now,
            staleSignalWindow: OverviewGrouping.staleSignalWindow(expiryHours: 12)
        )
        XCTAssertEqual(strict.needsAttention, [])
        XCTAssertEqual(Set(strict.idle.map(\.name)), ["reply-16h", "reply-36h"])

        // 48h expiry keeps both 16h and 36h signals in Needs Attention.
        let relaxed = OverviewGrouping.partitionTrackSections(
            tracks,
            now: now,
            staleSignalWindow: OverviewGrouping.staleSignalWindow(expiryHours: 48)
        )
        XCTAssertEqual(Set(relaxed.needsAttention.map(\.name)), ["reply-16h", "reply-36h"])
        XCTAssertEqual(relaxed.idle, [])
    }
}
