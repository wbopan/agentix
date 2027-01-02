import CryptoKit
import Foundation

/// Canonical URL and cacheability rules shared by `ChatMediaCache`, `FilePDFView`, `FileImageView`,
/// and `MediaPreviewSheet`.
public enum MediaURLPolicy {
    /// Normalizes a hub API path into a stable cache key (leading `/`, no `#fragment`, query parameters
    /// sorted canonically so `?machine=cloud&thumb=1` and `?thumb=1&machine=cloud` share one entry).
    public static func normalizeAPIPath(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "/" }
        let prefixed = trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
        let withoutFragment = prefixed.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? prefixed
        guard let qIndex = withoutFragment.firstIndex(of: "?") else {
            return withoutFragment
        }
        let basePath = String(withoutFragment[..<qIndex])
        let query = String(withoutFragment[withoutFragment.index(after: qIndex)...])
        guard !query.isEmpty else { return basePath }

        let pairs = query
            .split(separator: "&", omittingEmptySubsequences: true)
            .map { part -> (name: String, raw: String) in
                let raw = String(part)
                if let eq = raw.firstIndex(of: "=") {
                    return (String(raw[..<eq]), raw)
                }
                return (raw, raw)
            }
            .sorted { lhs, rhs in
                if lhs.name != rhs.name { return lhs.name < rhs.name }
                return lhs.raw < rhs.raw
            }
        guard !pairs.isEmpty else { return basePath }
        return basePath + "?" + pairs.map(\.raw).joined(separator: "&")
    }

    /// Removes the `thumb` query parameter from `/v1/fs/...` URLs (whether bare `/v1/fs/...`,
    /// `swarm://api/v1/fs/...`, `swarm://app/__api/v1/fs/...`, or `http(s)://.../v1/fs/...`) so
    /// full-screen image viewers always request the full-resolution image.
    public static func strippingThumbQuery(from urlString: String) -> String {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.contains("thumb=") || trimmed.contains("?thumb") || trimmed.contains("&thumb") else {
            return trimmed
        }
        guard let qIndex = trimmed.firstIndex(of: "?") else { return trimmed }
        let beforeQuery = String(trimmed[..<qIndex])
        let lowerBefore = beforeQuery.lowercased()
        guard lowerBefore.contains("/v1/fs/") else { return trimmed }

        let afterQuery = String(trimmed[trimmed.index(after: qIndex)...])
        let queryPart: String
        let fragmentPart: String
        if let hashIndex = afterQuery.firstIndex(of: "#") {
            queryPart = String(afterQuery[..<hashIndex])
            fragmentPart = String(afterQuery[hashIndex...])
        } else {
            queryPart = afterQuery
            fragmentPart = ""
        }

        let kept = queryPart
            .split(separator: "&", omittingEmptySubsequences: true)
            .filter { part in
                let name = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
                return name.lowercased() != "thumb"
            }
            .map(String.init)

        if kept.isEmpty {
            return beforeQuery + fragmentPart
        }
        return beforeQuery + "?" + kept.joined(separator: "&") + fragmentPart
    }

    /// Extracts the normalized `/v1/...` API path from a WebView media URL (`swarm://api/...`,
    /// `swarm://app/__api/...`, or bare `/v1/...`), or `nil` for other schemes (`swarm://draft/`, `data:`, etc.).
    public static func apiPath(from urlString: String) -> String? {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("swarm://api/") {
            return normalizeAPIPath("/" + String(trimmed.dropFirst("swarm://api/".count)))
        }
        if trimmed.hasPrefix("swarm://app/__api/") {
            return normalizeAPIPath("/" + String(trimmed.dropFirst("swarm://app/__api/".count)))
        }
        if trimmed.hasPrefix("/v1/") {
            return normalizeAPIPath(trimmed)
        }
        return nil
    }

    /// Whether a normalized hub API path represents file/media bytes that should persist to
    /// `Caches/remote-media/`. Session attachments under `/media/` are already persisted by content hash
    /// in `Caches/chat-media/` via `storeKeyed`, so they are excluded to avoid duplicate disk writes.
    public static func isDiskCacheableAPIPath(_ apiPath: String) -> Bool {
        let normalized = normalizeAPIPath(apiPath)
        let pathOnly = normalized.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? normalized
        if pathOnly.hasPrefix("/v1/fs/") { return true }
        if pathOnly.hasPrefix("/v1/sessions/") {
            if pathOnly.contains("/brain/") || pathOnly.contains("/frames/") {
                return true
            }
        }
        return false
    }

    /// Whether a disk-cached API path represents a mutable file that must revalidate with `If-None-Match`
    /// (`/v1/fs/...` and `/v1/sessions/.../brain/...`). Immutable session frames skip revalidation.
    public static func shouldRevalidateAPIPath(_ apiPath: String) -> Bool {
        let normalized = normalizeAPIPath(apiPath)
        let pathOnly = normalized.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? normalized
        if pathOnly.hasPrefix("/v1/fs/") { return true }
        if pathOnly.hasPrefix("/v1/sessions/"), pathOnly.contains("/brain/") { return true }
        return false
    }

    /// Picks a safe lowercase file extension for storing cached bytes on disk (preferring the response MIME
    /// type so PDFs always get `.pdf` for `PDFDocument(url:)` and JPEG thumbnails of PNGs get `.jpg`).
    public static func fileExtension(forMIME mime: String?, apiPath: String) -> String {
        if let rawMime = mime {
            let clean = rawMime.split(separator: ";", maxSplits: 1).first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            switch clean {
            case "application/pdf": return "pdf"
            case "image/png": return "png"
            case "image/jpeg", "image/jpg": return "jpg"
            case "image/webp": return "webp"
            case "image/gif": return "gif"
            case "image/heic": return "heic"
            case "image/heif": return "heif"
            case "image/svg+xml": return "svg"
            case "image/bmp": return "bmp"
            case "image/tiff": return "tiff"
            case "image/avif": return "avif"
            default: break
            }
        }
        let pathOnly = apiPath.split(separator: "?", maxSplits: 1).first.map(String.init) ?? apiPath
        let decoded = pathOnly.removingPercentEncoding ?? pathOnly
        let ext = (decoded as NSString).pathExtension.lowercased()
        if !ext.isEmpty, ext.count <= 8, ext.allSatisfy({ ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") }) {
            return ext
        }
        return "bin"
    }

    /// SHA-256 hex digest of bytes (used for ETag-free change detection and deterministic disk filenames).
    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

/// Coalesces concurrent async operations by key while propagating task cancellation:
/// each caller cancels immediately with `CancellationError` without disturbing sibling waiters,
/// and the underlying operation is cancelled as soon as its last active waiter cancels.
@MainActor
public final class CancellableInFlightMap<Key: Hashable & Sendable, Value: Sendable> {
    @MainActor
    private final class Entry {
        var waiters: [UUID: CheckedContinuation<Value, Error>] = [:]
        var task: Task<Void, Never>?
        var result: Result<Value, Error>?
    }

    private var entries: [Key: Entry] = [:]

    public init() {}

    public func run(
        for key: Key,
        operation: @escaping @Sendable @MainActor () async throws -> Value
    ) async throws -> Value {
        try Task.checkCancellation()

        let entry: Entry
        if let existing = entries[key] {
            entry = existing
        } else {
            let created = Entry()
            entries[key] = created
            created.task = Task { @MainActor [weak self, weak created] in
                do {
                    try Task.checkCancellation()
                    let value = try await operation()
                    guard let created else { return }
                    self?.complete(key: key, entry: created, result: .success(value))
                } catch {
                    guard let created else { return }
                    self?.complete(key: key, entry: created, result: .failure(error))
                }
            }
            entry = created
        }

        let waiterID = UUID()
        do {
            let value = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Value, Error>) in
                    if Task.isCancelled {
                        continuation.resume(throwing: CancellationError())
                        self.pruneIfEmpty(key: key, entry: entry)
                        return
                    }
                    if let finished = entry.result {
                        continuation.resume(with: finished)
                        return
                    }
                    entry.waiters[waiterID] = continuation
                }
            } onCancel: {
                Task { @MainActor [weak self, weak entry] in
                    guard let self, let entry else { return }
                    self.cancelWaiter(waiterID, key: key, entry: entry)
                }
            }
            try Task.checkCancellation()
            return value
        } catch {
            if Task.isCancelled {
                throw CancellationError()
            }
            throw error
        }
    }

    func waiterCount(for key: Key) -> Int {
        entries[key]?.waiters.count ?? 0
    }

    private func complete(key: Key, entry: Entry, result: Result<Value, Error>) {
        guard entry.result == nil else { return }
        entry.result = result
        if entries[key] === entry {
            entries[key] = nil
        }
        let pending = entry.waiters
        entry.waiters.removeAll()
        for (_, cont) in pending {
            cont.resume(with: result)
        }
    }

    private func cancelWaiter(_ id: UUID, key: Key, entry: Entry) {
        if let cont = entry.waiters.removeValue(forKey: id) {
            cont.resume(throwing: CancellationError())
        }
        pruneIfEmpty(key: key, entry: entry)
    }

    private func pruneIfEmpty(key: Key, entry: Entry) {
        guard entry.result == nil, entry.waiters.isEmpty else { return }
        if entries[key] === entry {
            entries[key] = nil
        }
        entry.task?.cancel()
    }
}

/// Metadata for a single persisted remote file or media item.
public struct RemoteMediaEntry: Sendable, Equatable {
    public let key: String
    public let fileURL: URL
    public let mime: String
    public let etag: String?
    public let contentHash: String
    public let size: Int
    public let storedAt: TimeInterval
    public let validatedAt: TimeInterval

    public init(
        key: String,
        fileURL: URL,
        mime: String,
        etag: String?,
        contentHash: String,
        size: Int,
        storedAt: TimeInterval,
        validatedAt: TimeInterval
    ) {
        self.key = key
        self.fileURL = fileURL
        self.mime = mime
        self.etag = etag
        self.contentHash = contentHash
        self.size = size
        self.storedAt = storedAt
        self.validatedAt = validatedAt
    }
}

/// Thread-safe persistent disk cache for remote `/v1/fs/...` and session media responses.
/// Stores each cached entry as `<digest>.<ext>` alongside `<digest>.meta.json` containing its
/// canonical key, MIME type, server `ETag`, SHA-256 content hash, and validation timestamp.
public final class RemoteMediaDiskStore: @unchecked Sendable {
    private struct Metadata: Codable {
        var key: String
        var fileName: String
        var mime: String
        var etag: String?
        var contentHash: String
        var size: Int
        var storedAt: TimeInterval
        var validatedAt: TimeInterval
    }

    public let directory: URL
    public let maxBytes: Int
    public let maxEntryBytes: Int
    private let lock = NSLock()
    private var storesSinceTrim = 0
    private var lastTrimAt: TimeInterval = 0

    public init(
        directory: URL,
        maxBytes: Int = 300 * 1024 * 1024,
        maxEntryBytes: Int = 64 * 1024 * 1024
    ) {
        self.directory = directory
        self.maxBytes = maxBytes
        self.maxEntryBytes = maxEntryBytes
    }

    private func digest(for normalizedKey: String) -> String {
        let full = MediaURLPolicy.sha256Hex(Data(normalizedKey.utf8))
        return String(full.prefix(32))
    }

    private func metaURL(for digest: String) -> URL {
        directory.appendingPathComponent("\(digest).meta.json")
    }

    private func ensureDirectoryLocked() {
        let fm = FileManager.default
        if !fm.fileExists(atPath: directory.path) {
            try? fm.createDirectory(at: directory, withIntermediateDirectories: true)
        }
    }

    private func ensureDirectoryExists() {
        lock.lock()
        ensureDirectoryLocked()
        lock.unlock()
    }

    private func readMetaLocked(at url: URL) -> Metadata? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Metadata.self, from: data)
    }

    private func writeMetaLocked(_ meta: Metadata, to url: URL) -> Bool {
        guard let encoded = try? JSONEncoder().encode(meta) else { return false }
        do {
            try encoded.write(to: url, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    /// Returns the cached disk entry if both metadata and payload exist intact on disk.
    /// Pass `touchAt` to refresh the payload's LRU mtime without rewriting metadata.
    public func entry(for apiPath: String, touchAt: TimeInterval? = nil) -> RemoteMediaEntry? {
        let key = MediaURLPolicy.normalizeAPIPath(apiPath)
        let id = digest(for: key)
        let mURL = metaURL(for: id)

        lock.lock()
        defer { lock.unlock() }

        guard let meta = readMetaLocked(at: mURL), meta.key == key else { return nil }
        let payloadURL = directory.appendingPathComponent(meta.fileName)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: payloadURL.path),
              let fileSize = (attrs[.size] as? NSNumber)?.intValue,
              fileSize > 0, fileSize == meta.size else {
            return nil
        }
        if let touchAt {
            let prevMtime = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
            if touchAt - prevMtime >= 60 {
                try? FileManager.default.setAttributes(
                    [.modificationDate: Date(timeIntervalSince1970: touchAt)],
                    ofItemAtPath: payloadURL.path
                )
            }
        }
        return RemoteMediaEntry(
            key: meta.key,
            fileURL: payloadURL,
            mime: meta.mime,
            etag: meta.etag,
            contentHash: meta.contentHash,
            size: meta.size,
            storedAt: meta.storedAt,
            validatedAt: meta.validatedAt
        )
    }

    /// Looks up the entry and reads its payload bytes outside the metadata lock.
    public func readData(for apiPath: String, touchAt: TimeInterval? = nil) -> (entry: RemoteMediaEntry, data: Data)? {
        guard let entry = entry(for: apiPath, touchAt: touchAt) else { return nil }
        guard let data = try? Data(contentsOf: entry.fileURL), data.count == entry.size else {
            return nil
        }
        return (entry, data)
    }

    /// Persists bytes and metadata atomically, writing the temp payload file outside the lock so
    /// large writes never block concurrent lookups for other keys. If `data` is empty or exceeds
    /// `maxEntryBytes`, any prior cached entry for `apiPath` is evicted before returning `nil`.
    @discardableResult
    public func store(
        data: Data,
        mime: String,
        etag: String?,
        for apiPath: String,
        contentHash: String? = nil,
        now: TimeInterval = Date().timeIntervalSince1970
    ) -> RemoteMediaEntry? {
        guard !data.isEmpty, data.count <= maxEntryBytes else {
            remove(for: apiPath)
            return nil
        }
        let key = MediaURLPolicy.normalizeAPIPath(apiPath)
        let id = digest(for: key)
        let ext = MediaURLPolicy.fileExtension(forMIME: mime, apiPath: key)
        let fileName = "\(id).\(ext)"
        let payloadURL = directory.appendingPathComponent(fileName)
        let mURL = metaURL(for: id)
        let hash = contentHash ?? MediaURLPolicy.sha256Hex(data)
        let cleanETag = etag?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedETag = (cleanETag?.isEmpty == false) ? cleanETag : nil

        ensureDirectoryExists()
        let tempURL = directory.appendingPathComponent(".\(id).\(UUID().uuidString).tmp")
        do {
            try data.write(to: tempURL, options: [])
            try? FileManager.default.setAttributes(
                [.modificationDate: Date(timeIntervalSince1970: now)],
                ofItemAtPath: tempURL.path
            )
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            return nil
        }

        lock.lock()
        defer { lock.unlock() }

        ensureDirectoryLocked()
        let fm = FileManager.default
        let previous = readMetaLocked(at: mURL)

        do {
            if fm.fileExists(atPath: payloadURL.path) {
                _ = try fm.replaceItemAt(payloadURL, withItemAt: tempURL)
            } else {
                try fm.moveItem(at: tempURL, to: payloadURL)
            }
            try? fm.setAttributes(
                [.modificationDate: Date(timeIntervalSince1970: now)],
                ofItemAtPath: payloadURL.path
            )
        } catch {
            try? fm.removeItem(at: tempURL)
            return nil
        }

        let meta = Metadata(
            key: key,
            fileName: fileName,
            mime: mime,
            etag: normalizedETag,
            contentHash: hash,
            size: data.count,
            storedAt: now,
            validatedAt: now
        )
        guard writeMetaLocked(meta, to: mURL) else {
            try? fm.removeItem(at: payloadURL)
            return nil
        }

        if let prevName = previous?.fileName, prevName != fileName {
            try? fm.removeItem(at: directory.appendingPathComponent(prevName))
        }
        storesSinceTrim += 1

        return RemoteMediaEntry(
            key: meta.key,
            fileURL: payloadURL,
            mime: meta.mime,
            etag: meta.etag,
            contentHash: meta.contentHash,
            size: meta.size,
            storedAt: meta.storedAt,
            validatedAt: meta.validatedAt
        )
    }

    /// Returns `true` periodically during long-running sessions so callers can run `trim()` in the background.
    public func consumeOpportunisticTrim(now: TimeInterval = Date().timeIntervalSince1970) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if storesSinceTrim >= 32 || (storesSinceTrim >= 4 && now - lastTrimAt >= 600) {
            storesSinceTrim = 0
            lastTrimAt = now
            return true
        }
        return false
    }

    /// Marks an existing disk entry as freshly validated (e.g. after HTTP 304 or identical-hash 200),
    /// refreshing its `validatedAt` timestamp and optional `ETag` without rewriting the payload file.
    @discardableResult
    public func markValidated(
        for apiPath: String,
        etag: String? = nil,
        mime: String? = nil,
        now: TimeInterval = Date().timeIntervalSince1970
    ) -> RemoteMediaEntry? {
        let key = MediaURLPolicy.normalizeAPIPath(apiPath)
        let id = digest(for: key)
        let mURL = metaURL(for: id)

        lock.lock()
        defer { lock.unlock() }

        guard var meta = readMetaLocked(at: mURL), meta.key == key else { return nil }
        let payloadURL = directory.appendingPathComponent(meta.fileName)
        guard FileManager.default.fileExists(atPath: payloadURL.path) else { return nil }

        if let clean = etag?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty {
            meta.etag = clean
        }
        if let mime, !mime.isEmpty {
            meta.mime = mime
        }
        meta.validatedAt = now
        guard writeMetaLocked(meta, to: mURL) else { return nil }
        try? FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSince1970: now)],
            ofItemAtPath: payloadURL.path
        )

        return RemoteMediaEntry(
            key: meta.key,
            fileURL: payloadURL,
            mime: meta.mime,
            etag: meta.etag,
            contentHash: meta.contentHash,
            size: meta.size,
            storedAt: meta.storedAt,
            validatedAt: meta.validatedAt
        )
    }

    /// Removes both the metadata and payload file for the given API path.
    public func remove(for apiPath: String) {
        let key = MediaURLPolicy.normalizeAPIPath(apiPath)
        let id = digest(for: key)
        let mURL = metaURL(for: id)

        lock.lock()
        defer { lock.unlock() }

        let fm = FileManager.default
        if let meta = readMetaLocked(at: mURL) {
            try? fm.removeItem(at: directory.appendingPathComponent(meta.fileName))
        }
        try? fm.removeItem(at: mURL)
    }

    /// Sweeps orphaned files and evicts least-recently-used entries until total disk usage is at most
    /// 75% of `maxBytes`. Skips in-flight hidden `.tmp` files written concurrently outside the lock.
    public func trim(now: TimeInterval = Date().timeIntervalSince1970) {
        lock.lock()
        defer { lock.unlock() }

        storesSinceTrim = 0
        lastTrimAt = now

        let fm = FileManager.default
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey, .isRegularFileKey]
        guard let urls = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }

        var filesByName: [String: (url: URL, size: Int, mtime: TimeInterval)] = [:]
        var metaFiles: [URL] = []
        for url in urls {
            let vals = try? url.resourceValues(forKeys: Set(keys))
            guard vals?.isRegularFile == true else { continue }
            let name = url.lastPathComponent
            let mtime = vals?.contentModificationDate?.timeIntervalSince1970 ?? 0
            if name.hasPrefix("."), name.hasSuffix(".tmp") {
                if now - mtime > 3600 {
                    try? fm.removeItem(at: url)
                }
                continue
            }
            if name.hasSuffix(".meta.json") {
                metaFiles.append(url)
            } else {
                filesByName[name] = (
                    url: url,
                    size: vals?.fileSize ?? 0,
                    mtime: mtime
                )
            }
        }

        struct LiveEntry {
            let metaURL: URL
            let payloadURL: URL
            let size: Int
            let lastUsed: TimeInterval
        }

        var referencedPayloads = Set<String>()
        var liveEntries: [LiveEntry] = []

        for mURL in metaFiles {
            guard let meta = readMetaLocked(at: mURL),
                  let payload = filesByName[meta.fileName] else {
                try? fm.removeItem(at: mURL)
                continue
            }
            referencedPayloads.insert(meta.fileName)
            liveEntries.append(LiveEntry(
                metaURL: mURL,
                payloadURL: payload.url,
                size: payload.size,
                lastUsed: max(meta.validatedAt, payload.mtime)
            ))
        }

        // Remove orphaned payload files with no matching metadata.
        for (name, info) in filesByName where !referencedPayloads.contains(name) {
            try? fm.removeItem(at: info.url)
        }

        var total = liveEntries.reduce(0) { $0 + $1.size }
        guard total > maxBytes else { return }

        let target = maxBytes * 3 / 4
        liveEntries.sort { $0.lastUsed < $1.lastUsed }
        for entry in liveEntries where total > target {
            try? fm.removeItem(at: entry.payloadURL)
            try? fm.removeItem(at: entry.metaURL)
            total -= entry.size
        }
    }
}
