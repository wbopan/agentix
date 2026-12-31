// Unit tests for StreamWatermarks and EventBatchQueue. Run by
// 1. Detail & list watermarks block stale replayed SSE events after fresher HTTP snapshots.
import Foundation
import Testing
@testable import AgentixCore

// 4. EventBatchQueue coalesces bursts while delivering live single events immediately.
private struct TestError: Error, Equatable {}

@Suite("Stream sync")
@MainActor
struct StreamSyncTests {
    @Test("Independent session without a detail watermark accepts events; evictDetail clears only that id.")
    func independentSessionWithoutADetailWatermarkAccepts() {
        var wm = StreamWatermarks()
        wm.recordList(seq: 81_450)
        wm.recordDetail("chat-a", seq: 81_450)
        #expect(!wm.shouldApplyToList(seq: 79_494), "stale list/state event older than listSeq is rejected")
        #expect(!wm.shouldApplyToList(seq: 81_450), "event equal to listSeq is already reflected in snapshot")
        #expect(wm.shouldApplyToList(seq: 81_451), "event newer than listSeq applies")
        #expect(wm.shouldApplyToList(seq: nil), "unnumbered relayed event applies to list")
        #expect(wm.acceptDetail("chat-a", seq: 79_494) == false, "stale detail event (working: true replay) is rejected")
        #expect(wm.acceptDetail("chat-a", seq: 81_196) == false, "later stale replay event is still rejected")
        #expect(wm.acceptDetail("chat-a", seq: 81_450) == false, "event equal to detail snapshot seq is rejected")
        #expect(wm.detailSeq["chat-a"] == 81_450, "rejected events never move watermark")
        #expect(wm.acceptDetail("chat-a", seq: 81_455) == true, "newer event applies to loaded detail")
        #expect(wm.detailSeq["chat-a"] == 81_455, "accepted event advances detail watermark")
        #expect(wm.acceptDetail("chat-a", seq: 81_454) == false, "older event after advance is rejected")
        #expect(wm.acceptDetail("chat-a", seq: nil) == true, "relayed event with nil seq applies")
        #expect(wm.detailSeq["chat-a"] == 81_455, "nil seq does not clobber numeric watermark")

        // Independent session without a detail watermark accepts events; evictDetail clears only that id.
        #expect(wm.shouldApplyToDetail("chat-b", seq: 100), "untracked detail accepts events")
        wm.evictDetail("chat-a")
        #expect(wm.detailSeq["chat-a"] == nil, "evictDetail removes session watermark")
        #expect(wm.shouldApplyToDetail("chat-a", seq: 100), "evicted detail accepts fresh load/events")

        // 2. Resume gap cap prevents rewinding seq across huge background gaps.
        #expect(
            StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 81_200, loaded: true, currentBoot: "hub-1", currentSeq: 81_450),
            "small gap within maxResumeGap resumes"
        )
        #expect(
            StreamWatermarks.canResume(
                heldBoot: "hub-1",
                heldSeq: 81_450 - StreamWatermarks.maxResumeGap,
                loaded: true,
                currentBoot: "hub-1",
                currentSeq: 81_450
            ),
            "exact maxResumeGap boundary resumes"
        )
        #expect(
            !StreamWatermarks.canResume(
                heldBoot: "hub-1",
                heldSeq: 81_450 - StreamWatermarks.maxResumeGap - 1,
                loaded: true,
                currentBoot: "hub-1",
                currentSeq: 81_450
            ),
            "gap exceeding maxResumeGap does not rewind"
        )
        #expect(
            !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 77_797, loaded: true, currentBoot: "hub-1", currentSeq: 81_485),
            "3688-event gap skips replay and refreshes over HTTP"
        )
        #expect(
            !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 100, loaded: true, currentBoot: "hub-2", currentSeq: 105),
            "different boot cannot resume"
        )
        #expect(
            !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 100, loaded: false, currentBoot: "hub-1", currentSeq: 105),
            "unloaded app cannot resume"
        )
        #expect(
            !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 200, loaded: true, currentBoot: "hub-1", currentSeq: 150),
            "regressed server seq cannot resume"
        )

        // 3. Reset handling distinguishes historical replayed resets, monotonic hub resets, and new boots.
        #expect(
            wm.shouldHandleReset(eventBoot: "hub-1", currentBoot: "hub-1", seq: 79_127) == .ignore,
            "historical replayed reset older than listSeq under same boot is ignored"
        )
        #expect(
            wm.shouldHandleReset(eventBoot: "hub-1", currentBoot: "hub-1", seq: 81_450) == .reloadKeepingWatermarks,
            "hub reset at listSeq under same boot reloads off-screen caches without wiping monotonic watermarks"
        )
        #expect(
            wm.shouldHandleReset(eventBoot: "hub-1", currentBoot: "hub-1", seq: 81_500) == .reloadKeepingWatermarks,
            "live same-boot reset past listSeq reloads while keeping monotonic watermarks"
        )
        #expect(
            wm.shouldHandleReset(eventBoot: "hub-2", currentBoot: "hub-1", seq: 5) == .reloadAndResetWatermarks,
            "different boot resets watermarks and reloads"
        )
        #expect(
            wm.shouldHandleReset(eventBoot: nil, currentBoot: "hub-1", seq: 5) == .reloadAndResetWatermarks,
            "bootless runner reset resets watermarks and reloads"
        )
        wm.recordDetail("chat-x", seq: 90_000)
        wm.reset()
        #expect(wm.listSeq == nil && wm.detailSeq.isEmpty, "reset clears all watermarks")
    }

    @Test("A reconnect fetches the on-screen chats beside the list: the stream starts a little before it")
    func reconnectStart() {
        let hubList = 1_000_000_716_635
        #expect(StreamWatermarks.reconnectStart(heldSeq: hubList - 40, listSeq: hubList, resumed: true, loaded: true) == hubList - 40,
              "a resumed reconnect replays from where the stream stopped")
        #expect(StreamWatermarks.reconnectStart(heldSeq: hubList - 5000, listSeq: hubList, resumed: false, loaded: true)
              == hubList - StreamWatermarks.reconnectReplay, "a long absence starts the stream a little before the list")
        #expect(StreamWatermarks.reconnectStart(heldSeq: 0, listSeq: hubList, resumed: false, loaded: false) == hubList,
              "the first load starts at the list")
        #expect(StreamWatermarks.reconnectReplay < StreamWatermarks.maxResumeGap, "the replay before the list fits what swarmd replays")
        var shownWm = StreamWatermarks()
        shownWm.recordDetail("seen", seq: hubList - 30)
        shownWm.recordDetail("old", seq: hubList - 400)
        let start = StreamWatermarks.reconnectStart(heldSeq: hubList - 5000, listSeq: hubList, resumed: false, loaded: true)
        #expect(!shownWm.detailBehind("seen", streamFrom: start), "a snapshot inside the replay is not fetched again")
        #expect(shownWm.detailBehind("old", streamFrom: start), "a snapshot older than the replay is fetched again")
        #expect(shownWm.detailBehind("never", streamFrom: start), "a chat without a snapshot is fetched again")

        // The replayed events the snapshots already have are dropped by the watermarks.
        shownWm.recordList(seq: hubList)
        #expect(!shownWm.shouldApplyToList(seq: start + 1), "replayed list events older than the list are dropped")
        #expect(shownWm.acceptDetail("seen", seq: hubList - 31) == false, "replayed items the snapshot has are dropped")
        #expect(shownWm.acceptDetail("seen", seq: hubList - 29) == true, "replayed items after the snapshot apply")
    }

    @Test("EventBatchQueue: bursts coalesce, a live event wakes the reader, errors and cancellation end it")
    func eventBatchQueue() async {
        // Burst coalescing: 5 events pushed before consumer polls arrive in one batch.
        let q1 = EventBatchQueue<Int>()
        for i in 10...14 { q1.push(i) }
        q1.finish()
        let b1 = try? await q1.next()
        #expect(b1 == [10, 11, 12, 13, 14], "burst drains in a single batch")
        let b2 = try? await q1.next()
        #expect(b2 == nil, "stream ends cleanly after draining final batch")

        // Live single event wakes a waiting consumer immediately.
        let q2 = EventBatchQueue<Int>()
        let reader = Task { try await q2.next() }
        try? await Task.sleep(for: .milliseconds(20))
        q2.push(42)
        let live = try? await reader.value
        #expect(live == [42], "single live event delivered immediately to waiting consumer")
        q2.finish()

        // Error after buffered items still delivers the buffered items first, then throws.
        let q3 = EventBatchQueue<Int>()
        q3.push(1)
        q3.push(2)
        q3.finish(throwing: TestError())
        let beforeErr = try? await q3.next()
        #expect(beforeErr == [1, 2], "buffered items delivered before terminal error")
        var threw = false
        do { _ = try await q3.next() } catch is TestError { threw = true } catch {}
        #expect(threw, "terminal error thrown after buffered items")

        // Cancellation wakes waiting consumer with CancellationError and fires onCancel once.
        let q4 = EventBatchQueue<Int>()
        let lock = NSLock()
        nonisolated(unsafe) var cancelCalls = 0
        q4.setOnCancel {
            lock.withLock { cancelCalls += 1 }
        }
        let waiting = Task { () -> Bool in
            do {
                _ = try await q4.next()
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }
        try? await Task.sleep(for: .milliseconds(20))
        waiting.cancel()
        let cancelled = await waiting.value
        #expect(cancelled, "cancelling consumer wakes waiter with CancellationError")
        q4.cancel()
        let count = lock.withLock { cancelCalls }
        #expect(count == 1, "onCancel fires exactly once")
    }
}

@Suite("Mobile snapshots")
struct MobileSnapshotTests {
    @Test func restoreBehindRequestResetsButConcurrentListDoesNot() {
        let wm = StreamWatermarks(listSeq: 250, detailSeq: ["chat": 220])
        #expect(wm.shouldHandleReset(eventBoot: "a", currentBoot: "a", seq: 100, requestedSince: 220) == .reloadAndResetWatermarks)
        #expect(wm.shouldHandleReset(eventBoot: "a", currentBoot: "a", seq: 240, requestedSince: 220) == .ignore)
        #expect(wm.shouldHandleReset(eventBoot: "a", currentBoot: "a", seq: 250, requestedSince: 220) == .reloadKeepingWatermarks)
    }

    @Test func delayedReplayResetInvalidatesDetailsEvenAfterSidebarFallback() {
        let wm = StreamWatermarks(listSeq: 302, detailSeq: ["hidden": 1])
        #expect(wm.shouldHandleReset(eventBoot: "a", currentBoot: "a", seq: 301,
                                     requestedSince: 1, replaying: true) == .reloadKeepingWatermarks)
        #expect(wm.shouldHandleReset(eventBoot: "a", currentBoot: "a", seq: 301,
                                     requestedSince: 310, replaying: true) == .reloadAndResetWatermarks)
    }

    @Test func directoryIsBoundToTheRequestSnapshot() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        func list(_ fields: String) throws -> SessionList {
            try decoder.decode(SessionList.self, from: Data("{\"sessions\":[],\(fields)}".utf8))
        }
        let full = try list(#""directory_version":"a","agents":{"one":"agent"},"archived_sessions":["one"]"#)
        var delta = try list(#""directory_version":"a","seq":123"#)
        #expect(throws: URLError.self) { try delta.resolveDirectory(from: nil) }
        try delta.resolveDirectory(from: full)
        #expect(delta.seq == 123)
        #expect(delta.agents == ["one": "agent"])
        #expect(delta.archivedSessions == ["one"])
        var mismatch = try list(#""directory_version":"b""#)
        #expect(throws: URLError.self) { try mismatch.resolveDirectory(from: full) }
        var partial = try list(#""directory_version":"a","agents":{}"#)
        #expect(throws: URLError.self) { try partial.resolveDirectory(from: full) }
        var legacy = try list(#""agents":{}"#)
        try legacy.resolveDirectory(from: full)
        #expect(legacy.directoryVersion == nil && legacy.agents == [:])
    }

    @Test func pageDepth() {
        #expect(DetailLoadPolicy.pageLimit(cached: false, unread: false, waiting: false) == 20)
        #expect(DetailLoadPolicy.pageLimit(cached: false, unread: true, waiting: false) == 80)
        #expect(DetailLoadPolicy.pageLimit(cached: false, unread: false, waiting: true) == 80)
        #expect(DetailLoadPolicy.pageLimit(cached: true, unread: false, waiting: false) == 80)
    }
}
