// Unit tests for StreamWatermarks and EventBatchQueue. Run by
// scripts/agent-state-check.js, which compiles this with Swarm/StreamSync.swift.
import Foundation

nonisolated(unsafe) var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

// 1. Detail & list watermarks block stale replayed SSE events after fresher HTTP snapshots.
var wm = StreamWatermarks()
wm.recordList(seq: 81_450)
wm.recordDetail("chat-a", seq: 81_450)

check(!wm.shouldApplyToList(seq: 79_494), "stale list/state event older than listSeq is rejected")
check(!wm.shouldApplyToList(seq: 81_450), "event equal to listSeq is already reflected in snapshot")
check(wm.shouldApplyToList(seq: 81_451), "event newer than listSeq applies")
check(wm.shouldApplyToList(seq: nil), "unnumbered relayed event applies to list")

check(!wm.acceptDetail("chat-a", seq: 79_494), "stale detail event (working: true replay) is rejected")
check(!wm.acceptDetail("chat-a", seq: 81_196), "later stale replay event is still rejected")
check(!wm.acceptDetail("chat-a", seq: 81_450), "event equal to detail snapshot seq is rejected")
check(wm.detailSeq["chat-a"] == 81_450, "rejected events never move watermark")

check(wm.acceptDetail("chat-a", seq: 81_455), "newer event applies to loaded detail")
check(wm.detailSeq["chat-a"] == 81_455, "accepted event advances detail watermark")
check(!wm.acceptDetail("chat-a", seq: 81_454), "older event after advance is rejected")
check(wm.acceptDetail("chat-a", seq: nil), "relayed event with nil seq applies")
check(wm.detailSeq["chat-a"] == 81_455, "nil seq does not clobber numeric watermark")

// Independent session without a detail watermark accepts events; evictDetail clears only that id.
check(wm.shouldApplyToDetail("chat-b", seq: 100), "untracked detail accepts events")
wm.evictDetail("chat-a")
check(wm.detailSeq["chat-a"] == nil, "evictDetail removes session watermark")
check(wm.shouldApplyToDetail("chat-a", seq: 100), "evicted detail accepts fresh load/events")

// 2. Resume gap cap prevents rewinding seq across huge background gaps.
check(
    StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 81_200, loaded: true, currentBoot: "hub-1", currentSeq: 81_450),
    "small gap within maxResumeGap resumes"
)
check(
    StreamWatermarks.canResume(
        heldBoot: "hub-1",
        heldSeq: 81_450 - StreamWatermarks.maxResumeGap,
        loaded: true,
        currentBoot: "hub-1",
        currentSeq: 81_450
    ),
    "exact maxResumeGap boundary resumes"
)
check(
    !StreamWatermarks.canResume(
        heldBoot: "hub-1",
        heldSeq: 81_450 - StreamWatermarks.maxResumeGap - 1,
        loaded: true,
        currentBoot: "hub-1",
        currentSeq: 81_450
    ),
    "gap exceeding maxResumeGap does not rewind"
)
check(
    !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 77_797, loaded: true, currentBoot: "hub-1", currentSeq: 81_485),
    "3688-event gap skips replay and refreshes over HTTP"
)
check(
    !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 100, loaded: true, currentBoot: "hub-2", currentSeq: 105),
    "different boot cannot resume"
)
check(
    !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 100, loaded: false, currentBoot: "hub-1", currentSeq: 105),
    "unloaded app cannot resume"
)
check(
    !StreamWatermarks.canResume(heldBoot: "hub-1", heldSeq: 200, loaded: true, currentBoot: "hub-1", currentSeq: 150),
    "regressed server seq cannot resume"
)

// 3. Reset handling distinguishes historical replayed resets, monotonic hub resets, and new boots.
check(
    wm.shouldHandleReset(eventBoot: "hub-1", currentBoot: "hub-1", seq: 79_127) == .ignore,
    "historical replayed reset older than listSeq under same boot is ignored"
)
check(
    wm.shouldHandleReset(eventBoot: "hub-1", currentBoot: "hub-1", seq: 81_450) == .reloadKeepingWatermarks,
    "hub reset at listSeq under same boot reloads off-screen caches without wiping monotonic watermarks"
)
check(
    wm.shouldHandleReset(eventBoot: "hub-1", currentBoot: "hub-1", seq: 81_500) == .reloadKeepingWatermarks,
    "live same-boot reset past listSeq reloads while keeping monotonic watermarks"
)
check(
    wm.shouldHandleReset(eventBoot: "hub-2", currentBoot: "hub-1", seq: 5) == .reloadAndResetWatermarks,
    "different boot resets watermarks and reloads"
)
check(
    wm.shouldHandleReset(eventBoot: nil, currentBoot: "hub-1", seq: 5) == .reloadAndResetWatermarks,
    "bootless runner reset resets watermarks and reloads"
)

wm.recordDetail("chat-x", seq: 90_000)
wm.reset()
check(wm.listSeq == nil && wm.detailSeq.isEmpty, "reset clears all watermarks")

// 3b. A reconnect fetches the on-screen chats beside the list (app-connect-speed): the stream starts where it
// stopped when that resumes, otherwise a little before the list's number so a snapshot taken just before the list
// loses nothing; a chat whose snapshot is still older than that start is fetched again.
let hubList = 1_000_000_716_635
check(StreamWatermarks.reconnectStart(heldSeq: hubList - 40, listSeq: hubList, resumed: true, loaded: true) == hubList - 40,
      "a resumed reconnect replays from where the stream stopped")
check(StreamWatermarks.reconnectStart(heldSeq: hubList - 5000, listSeq: hubList, resumed: false, loaded: true)
      == hubList - StreamWatermarks.reconnectReplay, "a long absence starts the stream a little before the list")
check(StreamWatermarks.reconnectStart(heldSeq: 0, listSeq: hubList, resumed: false, loaded: false) == hubList,
      "the first load starts at the list")
check(StreamWatermarks.reconnectReplay < StreamWatermarks.maxResumeGap, "the replay before the list fits what swarmd replays")
var shownWm = StreamWatermarks()
shownWm.recordDetail("seen", seq: hubList - 30)
shownWm.recordDetail("old", seq: hubList - 400)
let start = StreamWatermarks.reconnectStart(heldSeq: hubList - 5000, listSeq: hubList, resumed: false, loaded: true)
check(!shownWm.detailBehind("seen", streamFrom: start), "a snapshot inside the replay is not fetched again")
check(shownWm.detailBehind("old", streamFrom: start), "a snapshot older than the replay is fetched again")
check(shownWm.detailBehind("never", streamFrom: start), "a chat without a snapshot is fetched again")
// The replayed events the snapshots already have are dropped by the watermarks.
shownWm.recordList(seq: hubList)
check(!shownWm.shouldApplyToList(seq: start + 1), "replayed list events older than the list are dropped")
check(!shownWm.acceptDetail("seen", seq: hubList - 31), "replayed items the snapshot has are dropped")
check(shownWm.acceptDetail("seen", seq: hubList - 29), "replayed items after the snapshot apply")

// 4. EventBatchQueue coalesces bursts while delivering live single events immediately.
struct TestError: Error, Equatable {}

let sema = DispatchSemaphore(value: 0)
Task.detached {
    // Burst coalescing: 5 events pushed before consumer polls arrive in one batch.
    let q1 = EventBatchQueue<Int>()
    for i in 10...14 { q1.push(i) }
    q1.finish()
    let b1 = try? await q1.next()
    check(b1 == [10, 11, 12, 13, 14], "burst drains in a single batch")
    let b2 = try? await q1.next()
    check(b2 == nil, "stream ends cleanly after draining final batch")

    // Live single event wakes a waiting consumer immediately.
    let q2 = EventBatchQueue<Int>()
    let reader = Task { try await q2.next() }
    try? await Task.sleep(for: .milliseconds(20))
    q2.push(42)
    let live = try? await reader.value
    check(live == [42], "single live event delivered immediately to waiting consumer")
    q2.finish()

    // Error after buffered items still delivers the buffered items first, then throws.
    let q3 = EventBatchQueue<Int>()
    q3.push(1)
    q3.push(2)
    q3.finish(throwing: TestError())
    let beforeErr = try? await q3.next()
    check(beforeErr == [1, 2], "buffered items delivered before terminal error")
    var threw = false
    do { _ = try await q3.next() } catch is TestError { threw = true } catch {}
    check(threw, "terminal error thrown after buffered items")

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
    check(cancelled, "cancelling consumer wakes waiter with CancellationError")
    q4.cancel()
    let count = lock.withLock { cancelCalls }
    check(count == 1, "onCancel fires exactly once")

    sema.signal()
}
sema.wait()

if failures > 0 { print("stream sync: \(failures) FAILED"); exit(1) }
print("stream sync: PASSED")
