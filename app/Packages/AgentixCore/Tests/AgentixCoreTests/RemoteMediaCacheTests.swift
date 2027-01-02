@testable import AgentixCore
import Foundation
import Testing

struct RemoteMediaCacheTests {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("agentix-remote-media-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @Test func normalizeAPIPathCanonicalizesQueryAndFragment() {
        let a = MediaURLPolicy.normalizeAPIPath("v1/fs/home/ada/plot.png?thumb=1&machine=cloud#page=2")
        let b = MediaURLPolicy.normalizeAPIPath("/v1/fs/home/ada/plot.png?machine=cloud&thumb=1")
        #expect(a == "/v1/fs/home/ada/plot.png?machine=cloud&thumb=1")
        #expect(a == b)
        #expect(MediaURLPolicy.normalizeAPIPath("/v1/fs/home/ada/a%20b.pdf?machine=mac") == "/v1/fs/home/ada/a%20b.pdf?machine=mac")
    }

    @Test func strippingThumbQueryRemovesThumbOnlyOnFsURLs() {
        #expect(
            MediaURLPolicy.strippingThumbQuery(from: "swarm://api/v1/fs/home/ada/a.png?machine=cloud&thumb=1")
                == "swarm://api/v1/fs/home/ada/a.png?machine=cloud"
        )
        #expect(
            MediaURLPolicy.strippingThumbQuery(from: "swarm://api/v1/fs/home/ada/a.png?thumb=1")
                == "swarm://api/v1/fs/home/ada/a.png"
        )
        #expect(
            MediaURLPolicy.strippingThumbQuery(from: "/v1/fs/home/ada/a.png?thumb=1&machine=cloud#top")
                == "/v1/fs/home/ada/a.png?machine=cloud#top"
        )
        #expect(
            MediaURLPolicy.strippingThumbQuery(from: "https://hub.test/v1/fs/home/ada/a.png?thumb=1")
                == "https://hub.test/v1/fs/home/ada/a.png"
        )
        // Non-/v1/fs URLs remain untouched.
        let mediaURL = "swarm://media/abc123?src=%2Fv1%2Fsessions%2Fs1%2Fmedia%2F0%2F0%3Fthumb%3D1"
        #expect(MediaURLPolicy.strippingThumbQuery(from: mediaURL) == mediaURL)
    }

    @Test func diskCacheableAndRevalidationFiltersSeparateMutableAndImmutablePaths() {
        #expect(MediaURLPolicy.isDiskCacheableAPIPath("/v1/fs/home/ada/paper.pdf?machine=cloud"))
        #expect(MediaURLPolicy.isDiskCacheableAPIPath("/v1/fs/home/ada/fig.png?machine=cloud&thumb=1"))
        #expect(MediaURLPolicy.isDiskCacheableAPIPath("/v1/sessions/s1/brain/arch.png"))
        #expect(MediaURLPolicy.isDiskCacheableAPIPath("/v1/sessions/s1/frames/1.jpg"))
        // Session attachments under /media/ are persisted in chat-media by content hash (avoid duplicate writes).
        #expect(!MediaURLPolicy.isDiskCacheableAPIPath("/v1/sessions/s1/media/0/0?thumb=1"))
        #expect(!MediaURLPolicy.isDiskCacheableAPIPath("/v1/agent-labels"))
        #expect(!MediaURLPolicy.isDiskCacheableAPIPath("/v1/meta"))
        #expect(!MediaURLPolicy.isDiskCacheableAPIPath("/v1/sessions?v=2"))

        // Mutable endpoints (/v1/fs/ and /brain/) require If-None-Match revalidation; /frames/ does not.
        #expect(MediaURLPolicy.shouldRevalidateAPIPath("/v1/fs/home/ada/fig.png?machine=cloud"))
        #expect(MediaURLPolicy.shouldRevalidateAPIPath("/v1/sessions/s1/brain/arch.png"))
        #expect(!MediaURLPolicy.shouldRevalidateAPIPath("/v1/sessions/s1/frames/1.jpg"))
        #expect(!MediaURLPolicy.shouldRevalidateAPIPath("/v1/sessions/s1/media/0/0"))
    }

    @Test func diskStorePersistsByMachineAndPathWithETagAcrossInstances() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store1 = RemoteMediaDiskStore(directory: dir)
        let pdfBytes = Data("%PDF-1.7 mock content".utf8)
        let otherMachineBytes = Data("%PDF-1.7 different machine".utf8)

        let stored1 = store1.store(
            data: pdfBytes,
            mime: "application/pdf",
            etag: "\"abc-1\"",
            for: "/v1/fs/home/ada/paper.pdf?machine=cloud",
            now: 1000
        )
        let stored2 = store1.store(
            data: otherMachineBytes,
            mime: "application/pdf",
            etag: "\"def-2\"",
            for: "/v1/fs/home/ada/paper.pdf?machine=mac",
            now: 1001
        )

        #expect(stored1 != nil)
        #expect(stored2 != nil)
        #expect(stored1?.fileURL.pathExtension == "pdf")
        #expect(stored1?.fileURL != stored2?.fileURL)

        // Simulate app relaunch with a fresh store pointing to the same directory.
        let store2 = RemoteMediaDiskStore(directory: dir)
        let hitCloud = store2.readData(for: "/v1/fs/home/ada/paper.pdf?machine=cloud")
        let hitMac = store2.readData(for: "/v1/fs/home/ada/paper.pdf?machine=mac")

        #expect(hitCloud?.data == pdfBytes)
        #expect(hitCloud?.entry.etag == "\"abc-1\"")
        #expect(hitCloud?.entry.mime == "application/pdf")
        #expect(hitMac?.data == otherMachineBytes)
        #expect(hitMac?.entry.etag == "\"def-2\"")
    }

    @Test func markValidatedUpdatesTimestampAndETagWithoutTouchingPayload() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = RemoteMediaDiskStore(directory: dir)
        let path = "/v1/fs/home/ada/fig.png?machine=cloud&thumb=1"
        let bytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4])
        let initial = store.store(data: bytes, mime: "image/png", etag: "\"v1\"", for: path, now: 100)
        #expect(initial?.validatedAt == 100)

        let updated = store.markValidated(for: "/v1/fs/home/ada/fig.png?thumb=1&machine=cloud", etag: "\"v1-refreshed\"", now: 500)
        #expect(updated?.validatedAt == 500)
        #expect(updated?.etag == "\"v1-refreshed\"")
        #expect(store.readData(for: path)?.data == bytes)
    }

    @Test func mimeChangeReplacesExtensionAndCleansOldPayload() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = RemoteMediaDiskStore(directory: dir)
        let path = "/v1/fs/home/ada/fig.png?machine=cloud&thumb=1"
        let png = Data(repeating: 0x11, count: 64)
        let jpg = Data(repeating: 0x22, count: 32)

        let first = try #require(store.store(data: png, mime: "image/png", etag: "\"e1\"", for: path, now: 10))
        #expect(first.fileURL.pathExtension == "png")

        let second = try #require(store.store(data: jpg, mime: "image/jpeg", etag: "\"e2\"", for: path, now: 20))
        #expect(second.fileURL.pathExtension == "jpg")
        #expect(!FileManager.default.fileExists(atPath: first.fileURL.path))
        #expect(store.readData(for: path)?.data == jpg)
        #expect(store.readData(for: path)?.entry.mime == "image/jpeg")
    }

    @Test func trimEvictsOldestEntriesAndOrphansWhilePreservingTouchedAndActiveTempFiles() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        // Budget 220 -> trim target 165 (75%). Total 240 exceeds 220; evicting one 80-byte entry leaves 160 <= 165.
        let store = RemoteMediaDiskStore(directory: dir, maxBytes: 220, maxEntryBytes: 150)
        let p1 = "/v1/fs/a.png"
        let p2 = "/v1/fs/b.png"
        let p3 = "/v1/fs/c.png"
        _ = store.store(data: Data(repeating: 1, count: 80), mime: "image/png", etag: "\"1\"", for: p1, now: 100)
        _ = store.store(data: Data(repeating: 2, count: 80), mime: "image/png", etag: "\"2\"", for: p2, now: 200)
        _ = store.store(data: Data(repeating: 3, count: 80), mime: "image/png", etag: "\"3\"", for: p3, now: 300)

        // Refresh p1 via markValidated and touch p2 via an offline read so p3 (300) becomes least-recently-used.
        _ = store.markValidated(for: p1, now: 400)
        let touched = store.entry(for: p2, touchAt: 500)
        #expect(touched != nil)

        // Plant an orphan payload file and an active hidden .tmp file.
        let orphan = dir.appendingPathComponent("deadbeef.bin")
        try Data(repeating: 9, count: 50).write(to: orphan)
        let activeTmp = dir.appendingPathComponent(".inflight.tmp")
        try Data(repeating: 7, count: 16).write(to: activeTmp)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 550)], ofItemAtPath: activeTmp.path)

        store.trim(now: 600)

        #expect(!FileManager.default.fileExists(atPath: orphan.path))
        #expect(FileManager.default.fileExists(atPath: activeTmp.path))
        #expect(store.entry(for: p3) == nil)
        #expect(store.entry(for: p1) != nil)
        #expect(store.entry(for: p2) != nil)
    }

    @Test func oversizeOrEmptyOverwriteEvictsPriorDiskEntry() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = RemoteMediaDiskStore(directory: dir, maxBytes: 1024, maxEntryBytes: 100)
        let path = "/v1/fs/growing.pdf"

        let saved = try #require(store.store(data: Data(repeating: 0xBB, count: 50), mime: "application/pdf", etag: "\"v1\"", for: path))
        #expect(FileManager.default.fileExists(atPath: saved.fileURL.path))

        // Growing past maxEntryBytes must evict the stale v1 entry rather than keeping it on disk.
        let oversized = store.store(data: Data(repeating: 0xAA, count: 101), mime: "application/pdf", etag: "\"v2\"", for: path)
        #expect(oversized == nil)
        #expect(store.entry(for: path) == nil)
        #expect(!FileManager.default.fileExists(atPath: saved.fileURL.path))

        // Storing a fresh entry then overwriting with 0 bytes also evicts cleanly.
        let saved2 = try #require(store.store(data: Data(repeating: 0xCC, count: 40), mime: "application/pdf", etag: "\"v3\"", for: path))
        #expect(store.entry(for: path) != nil)
        let empty = store.store(data: Data(), mime: "application/pdf", etag: "\"v4\"", for: path)
        #expect(empty == nil)
        #expect(store.entry(for: path) == nil)
        #expect(!FileManager.default.fileExists(atPath: saved2.fileURL.path))
    }

    @MainActor
    private final class AsyncGate {
        private var signaled = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func signal() {
            guard !signaled else { return }
            signaled = true
            let pending = waiters
            waiters.removeAll()
            for waiter in pending {
                waiter.resume()
            }
        }

        func wait() async {
            if signaled { return }
            await withCheckedContinuation { continuation in
                if signaled {
                    continuation.resume()
                    return
                }
                waiters.append(continuation)
            }
        }
    }

    @MainActor
    private final class CancellableGate {
        private var released = false
        private var waiters: [UUID: CheckedContinuation<Void, Error>] = [:]

        func release() {
            guard !released else { return }
            released = true
            let pending = waiters
            waiters.removeAll()
            for (_, waiter) in pending {
                waiter.resume()
            }
        }

        func wait() async throws {
            try Task.checkCancellation()
            if released { return }
            let id = UUID()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    if Task.isCancelled {
                        continuation.resume(throwing: CancellationError())
                        return
                    }
                    if released {
                        continuation.resume()
                        return
                    }
                    waiters[id] = continuation
                }
            } onCancel: {
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let waiter = self.waiters.removeValue(forKey: id) {
                        waiter.resume(throwing: CancellationError())
                    }
                }
            }
            try Task.checkCancellation()
        }
    }

    @MainActor
    private func waitUntil(_ condition: @MainActor () -> Bool) async {
        for _ in 0..<64 {
            if condition() { return }
            await Task.yield()
        }
        for _ in 0..<400 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("Timed out waiting for expected state")
    }

    @Test @MainActor func cancellableInFlightMapCancelsUnderlyingTaskOnlyWhenLastWaiterCancels() async throws {
        @MainActor final class Probe {
            var starts = 0
            var cancelled = 0
        }

        let map = CancellableInFlightMap<String, String>()
        let singleProbe = Probe()
        let singleStarted = AsyncGate()
        let singleCancelled = AsyncGate()
        let singleHold = CancellableGate()

        // Case 1: single waiter cancels -> underlying operation is cancelled immediately.
        let singleTask = Task { @MainActor in
            try await map.run(for: "single") {
                singleProbe.starts += 1
                singleStarted.signal()
                do {
                    try await singleHold.wait()
                    return "late"
                } catch {
                    singleProbe.cancelled += 1
                    singleCancelled.signal()
                    throw error
                }
            }
        }
        await singleStarted.wait()
        await waitUntil { map.waiterCount(for: "single") == 1 }
        singleTask.cancel()
        let singleOutcome = await singleTask.result
        if case .failure(let err) = singleOutcome {
            #expect(err is CancellationError)
        } else {
            Issue.record("Expected single waiter cancellation to throw CancellationError")
        }
        await singleCancelled.wait()
        #expect(singleProbe.starts == 1)
        #expect(singleProbe.cancelled == 1)

        // Case 2: two waiters share one request -> cancelling waiter A rejects A without cancelling B.
        let sharedProbe = Probe()
        let sharedStarted = AsyncGate()
        let sharedRelease = CancellableGate()
        let waiterA = Task { @MainActor in
            try await map.run(for: "shared") {
                sharedProbe.starts += 1
                sharedStarted.signal()
                try await sharedRelease.wait()
                return "ok"
            }
        }
        let waiterB = Task { @MainActor in
            try await map.run(for: "shared") {
                sharedProbe.starts += 1
                sharedStarted.signal()
                try await sharedRelease.wait()
                return "ok"
            }
        }
        await sharedStarted.wait()
        await waitUntil { map.waiterCount(for: "shared") == 2 }
        waiterA.cancel()

        let resA = await waiterA.result
        if case .failure(let err) = resA {
            #expect(err is CancellationError)
        } else {
            Issue.record("Expected waiterA to fail with CancellationError")
        }
        #expect(map.waiterCount(for: "shared") == 1)

        sharedRelease.release()
        let valB = try await waiterB.value
        #expect(valB == "ok")
        #expect(sharedProbe.starts == 1)

        // Case 3: when ALL concurrent waiters cancel, the underlying operation is cancelled.
        let bothProbe = Probe()
        let bothStarted = AsyncGate()
        let bothCancelled = AsyncGate()
        let bothHold = CancellableGate()
        let bothA = Task { @MainActor in
            try await map.run(for: "both") {
                bothProbe.starts += 1
                bothStarted.signal()
                do {
                    try await bothHold.wait()
                    return "late"
                } catch {
                    bothProbe.cancelled += 1
                    bothCancelled.signal()
                    throw error
                }
            }
        }
        let bothB = Task { @MainActor in
            try await map.run(for: "both") {
                bothProbe.starts += 1
                bothStarted.signal()
                do {
                    try await bothHold.wait()
                    return "late"
                } catch {
                    bothProbe.cancelled += 1
                    bothCancelled.signal()
                    throw error
                }
            }
        }
        await bothStarted.wait()
        await waitUntil { map.waiterCount(for: "both") == 2 }
        bothA.cancel()
        let resBothA = await bothA.result
        if case .failure(let err) = resBothA {
            #expect(err is CancellationError)
        } else {
            Issue.record("Expected bothA to fail with CancellationError")
        }
        await Task.yield()
        #expect(map.waiterCount(for: "both") == 1)
        #expect(bothProbe.cancelled == 0)

        bothB.cancel()
        let resBothB = await bothB.result
        if case .failure(let err) = resBothB {
            #expect(err is CancellationError)
        } else {
            Issue.record("Expected bothB to fail with CancellationError")
        }
        await bothCancelled.wait()
        #expect(bothProbe.starts == 1)
        #expect(bothProbe.cancelled == 1)
    }

    @Test @MainActor func cancellableInFlightMapHonorsCancellationRacingWithCompletion() async throws {
        let map = CancellableInFlightMap<String, String>()
        let started = AsyncGate()
        let release = CancellableGate()

        let waiterA = Task { @MainActor in
            try await map.run(for: "race") {
                started.signal()
                try await release.wait()
                return "ok"
            }
        }
        let waiterB = Task { @MainActor in
            try await map.run(for: "race") {
                started.signal()
                try await release.wait()
                return "ok"
            }
        }
        await started.wait()
        await waitUntil { map.waiterCount(for: "race") == 2 }

        // Queue completion on MainActor ahead of onCancel's Task { @MainActor }, then cancel waiterA
        // before yielding. A cancelled waiter must still fail with CancellationError while waiterB succeeds.
        release.release()
        waiterA.cancel()

        let resA = await waiterA.result
        if case .failure(let err) = resA {
            #expect(err is CancellationError)
        } else {
            Issue.record("Expected waiterA cancelled during completion handoff to fail with CancellationError")
        }

        let valB = try await waiterB.value
        #expect(valB == "ok")

        // Also verify failure handoff: cancelled waiter receives CancellationError while active sibling
        // still observes the original operation error.
        struct SampleError: Error, Equatable {}
        let failStarted = AsyncGate()
        let failRelease = CancellableGate()
        let failA = Task { @MainActor in
            try await map.run(for: "race-fail") {
                failStarted.signal()
                try await failRelease.wait()
                throw SampleError()
            }
        }
        let failB = Task { @MainActor in
            try await map.run(for: "race-fail") {
                failStarted.signal()
                try await failRelease.wait()
                throw SampleError()
            }
        }
        await failStarted.wait()
        await waitUntil { map.waiterCount(for: "race-fail") == 2 }

        failRelease.release()
        failA.cancel()

        let failResA = await failA.result
        if case .failure(let err) = failResA {
            #expect(err is CancellationError)
        } else {
            Issue.record("Expected failA cancelled during failure handoff to fail with CancellationError")
        }

        let failResB = await failB.result
        if case .failure(let err) = failResB {
            #expect(err as? SampleError == SampleError())
        } else {
            Issue.record("Expected failB to receive SampleError")
        }
    }
}
