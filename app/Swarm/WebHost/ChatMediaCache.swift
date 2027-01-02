import AgentixCore
import CryptoKit
import Foundation
import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import GameController
import UIKit
#else
import AppKit
#endif

/// Whether an external hardware keyboard is currently attached (always true on macOS).
@MainActor
enum HardwareKeyboard {
    static var isConnected: Bool {
#if os(macOS)
        true
#else
        GCKeyboard.coalesced != nil
#endif
    }

}

// MARK: - Image normalization (for native PhotosPicker & FileImporter)

enum ImagePrep {
    static let maxAttachments = 8
    static let maxFileBytes = 8_000_000
    static let maxLongEdge: CGFloat = 1600
    static let jpegQuality: CGFloat = 0.8
    private static let pngKeepLimit = 2_000_000

    /// Photos from the picker, normalized for sending, in the order they were picked.
    @MainActor static func photos(_ items: [PhotosPickerItem]) async -> [Attachment] {
        let selected = Array(items.prefix(maxAttachments))
        let names = selected.map { _ in ImageCounter.nextName(prefix: "photo", ext: "jpg") }
        let prepared: [(Int, Attachment)] = await withTaskGroup(of: (Int, Attachment)?.self) { group in
            for (idx, item) in selected.enumerated() {
                let name = names[idx]
                group.addTask {
                    guard let data = try? await item.loadTransferable(type: Data.self) else { return nil }
                    let mime = sniffMIME(data) ?? "image/jpeg"
                    guard let att = await normalizeAsync(data: data, name: name, mime: mime) else { return nil }
                    return (idx, att)
                }
            }
            var out: [(Int, Attachment)] = []
            for await result in group {
                if let result { out.append(result) }
            }
            return out
        }
        return prepared.sorted { $0.0 < $1.0 }.map(\.1)
    }

    /// Files from the importer, normalized for sending.
    static func fileBatch(_ urls: [URL]) async -> (files: [Attachment], reasons: Set<String>) {
        var out: [Attachment] = []
        var reasons = Set<String>()
        if urls.count > maxAttachments { reasons.insert("Up to \(maxAttachments) attachments per message") }
        for url in urls.prefix(maxAttachments) {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let meta = try? url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey])
            if meta?.isDirectory == true {
                reasons.insert("Folders can’t be attached".localized)
                continue
            }
            let type = UTType(filenameExtension: url.pathExtension)
            if type?.conforms(to: .image) != true, (meta?.fileSize ?? 0) > maxFileBytes {
                reasons.insert("File exceeds the 8 MB limit".localized)
                continue
            }
            guard meta?.isRegularFile != false, let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
                reasons.insert("Couldn’t read a file".localized)
                continue
            }
            let mime = type?.preferredMIMEType ?? sniffMIME(data) ?? "application/octet-stream"
            if let att = await normalizeAsync(data: data, name: url.lastPathComponent, mime: mime) {
                out.append(att)
            } else {
                reasons.insert("Couldn’t prepare a file".localized)
            }
        }
        return (out, reasons)
    }

    static func sniffMIME(_ data: Data) -> String? {
        guard data.count >= 12 else { return nil }
        let b = [UInt8](data.prefix(12))
        if b[0] == 0xFF, b[1] == 0xD8, b[2] == 0xFF { return "image/jpeg" }
        if b[0] == 0x89, b[1] == 0x50, b[2] == 0x4E, b[3] == 0x47 { return "image/png" }
        if b[0] == 0x47, b[1] == 0x49, b[2] == 0x46, b[3] == 0x38 { return "image/gif" }
        if b[0] == 0x52, b[1] == 0x49, b[2] == 0x46, b[3] == 0x46,
           b[8] == 0x57, b[9] == 0x45, b[10] == 0x42, b[11] == 0x50 { return "image/webp" }
        return nil
    }

#if os(macOS)
    static func normalize(data: Data, name: String, mime: String) -> Attachment? {
        let effectiveMIME = mime.hasPrefix("image/") ? mime : (sniffMIME(data) ?? mime)
        if effectiveMIME.hasPrefix("image/") {
            // Decoded, turned upright and scaled down in one pass (ImageIO).
            guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let pixelW = props[kCGImagePropertyPixelWidth] as? CGFloat,
                  let pixelH = props[kCGImagePropertyPixelHeight] as? CGFloat,
                  pixelW > 0, pixelH > 0 else { return nil }
            let longEdge = max(pixelW, pixelH)
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: min(longEdge, maxLongEdge),
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
            let rep = NSBitmapImageRep(cgImage: image)
            let keepAlpha = effectiveMIME == "image/png" && hasAlpha(image)
            if keepAlpha, let png = rep.representation(using: .png, properties: [:]), png.count <= pngKeepLimit {
                return Attachment(name: replaceExtension(name, with: "png"), mime: "image/png", data: png)
            }
            guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: jpegQuality]),
                  jpeg.count <= maxFileBytes else { return nil }
            return Attachment(name: replaceExtension(name, with: "jpg"), mime: "image/jpeg", data: jpeg)
        }
        guard data.count <= maxFileBytes else { return nil }
        return Attachment(name: name, mime: effectiveMIME, data: data)
    }
#else
    static func normalize(data: Data, name: String, mime: String) -> Attachment? {
        let effectiveMIME = mime.hasPrefix("image/") ? mime : (sniffMIME(data) ?? mime)
        if effectiveMIME.hasPrefix("image/") {
            guard let image = UIImage(data: data) else { return nil }
            let pixelW = image.size.width * image.scale
            let pixelH = image.size.height * image.scale
            guard pixelW > 0, pixelH > 0 else { return nil }

            let longEdge = max(pixelW, pixelH)
            let factor = longEdge > maxLongEdge ? (maxLongEdge / longEdge) : 1
            let target = CGSize(width: max(1, (pixelW * factor).rounded()), height: max(1, (pixelH * factor).rounded()))

            let keepAlpha = effectiveMIME == "image/png" && hasAlpha(image)
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = !keepAlpha
            let rendered = UIGraphicsImageRenderer(size: target, format: format).image { _ in
                image.draw(in: CGRect(origin: .zero, size: target))
            }

            if keepAlpha, let png = rendered.pngData(), png.count <= pngKeepLimit {
                return Attachment(name: replaceExtension(name, with: "png"), mime: "image/png", data: png)
            }
            guard let jpeg = rendered.jpegData(compressionQuality: jpegQuality), jpeg.count <= maxFileBytes else { return nil }
            return Attachment(name: replaceExtension(name, with: "jpg"), mime: "image/jpeg", data: jpeg)
        }
        guard data.count <= maxFileBytes else { return nil }
        return Attachment(name: name, mime: effectiveMIME, data: data)
    }
#endif

    static func normalizeAsync(data: Data, name: String, mime: String) async -> Attachment? {
        await Task.detached(priority: .userInitiated) {
            normalize(data: data, name: name, mime: mime)
        }.value
    }

#if os(macOS)
    private static func hasAlpha(_ image: CGImage) -> Bool {
        hasAlpha(image.alphaInfo)
    }
#else
    private static func hasAlpha(_ image: UIImage) -> Bool {
        image.cgImage.map { hasAlpha($0.alphaInfo) } ?? false
    }
#endif

    private static func hasAlpha(_ alpha: CGImageAlphaInfo) -> Bool {
        switch alpha {
        case .first, .last, .premultipliedFirst, .premultipliedLast, .alphaOnly: return true
        default: return false
        }
    }

    private static func replaceExtension(_ name: String, with ext: String) -> String {
        let base = (name as NSString).deletingPathExtension
        let stem = base.isEmpty ? "image" : base
        return "\(stem).\(ext)"
    }
}

@MainActor
enum ImageCounter {
    private static var next = 1
    static func nextName(prefix: String = "photo", ext: String = "jpg") -> String {
        defer { next += 1 }
        return "\(prefix)-\(next).\(ext)"
    }
}

// MARK: - Shared authenticated media & draft cache

/// Shared 64 MB memory cache and persistent disk cache for `swarm://api/...`, `/v1/fs/...` file previews,
/// and staged `swarm://draft/...` attachments. Used by `ChatWebHost` (`WKURLSchemeHandler`), `FilePDFView`,
/// `FileImageView`, `AppModel.send`, and `MediaPreviewSheet`.
extension Notification.Name {
    static let agentixComposerAnnotationsChanged = Notification.Name("agentixComposerAnnotationsChanged")
}

@MainActor
final class ChatMediaCache {
    private(set) static var shared = ChatMediaCache()

    static func resetForServerSwitch() {
        shared = ChatMediaCache()
    }

    private let scope = API.serverScope

    private func diskKey(_ path: String) -> String {
        scope.isEmpty ? path : "/\(scope)\(path)"
    }

    private struct RequestKey: Hashable, Sendable {
        let base: String
        let path: String
    }

    struct CachedBytes: Sendable {
        let data: Data
        let mime: String
    }

    enum ValidatedFileResult: Sendable {
        case notModified(entry: RemoteMediaEntry)
        case unchanged(entry: RemoteMediaEntry)
        case updated(entry: RemoteMediaEntry?, data: Data, mime: String)
    }

    private final class Box: NSObject {
        let data: Data
        let mime: String
        init(data: Data, mime: String) {
            self.data = data
            self.mime = mime
        }
    }

    private let bytesCache = NSCache<NSString, Box>()
    private var drafts: [String: Attachment] = [:]
    private var draftOrder: [String] = []
    private var draftBytes = 0
    /// Per-session structured draft annotations preserving local `attachmentID` links across chat switches.
    private var sessionDraftAnnotations: [String: [DraftAnnotation]] = [:]
    /// Keep references only. The existing media-cache budget still owns the bytes.
    let pendingFileIDs = Keyed<[String]>()
    /// Currently active annotation IDs per session so open previews prune removed/sent pins immediately.
    private var liveAnnotationIDsBySession: [String: Set<String>] = [:]
    private let maxDraftBytes = 32 * 1024 * 1024
    /// Cap single items stored in the 64 MB RAM cache so large PDFs stay on disk without evicting inline images.
    private let maxMemoryEntryBytes = 16 * 1024 * 1024
    /// Minimum age before a disk-cached mutable inline image triggers a gentle background ETag check.
    private let inlineRevalidateAge: TimeInterval = 30
    private var inFlight: [RequestKey: Task<CachedBytes?, Never>] = [:]
    private let inFlightValidated = CancellableInFlightMap<RequestKey, ValidatedFileResult>()
    private nonisolated(unsafe) var memoryWarningObserver: NSObjectProtocol?

    private init() {
        bytesCache.totalCostLimit = 64 * 1024 * 1024
        bytesCache.countLimit = 240
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: PlatformApp.didReceiveMemoryWarning, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleMemoryWarning() }
        }
    }

    deinit {
        if let memoryWarningObserver {
            NotificationCenter.default.removeObserver(memoryWarningObserver)
        }
    }

    private func handleMemoryWarning() {
        bytesCache.removeAllObjects()
        removeDrafts(withPrefix: "local-")
        trimDrafts(maxCount: 16, maxBytes: 4 * 1024 * 1024)
    }

    func storeRemote(_ data: Data, mime: String, for apiPath: String, etag: String? = nil, persistToDisk: Bool = true) {
        let key = Self.normalizeAPIPath(apiPath)
        if !data.isEmpty && data.count <= maxMemoryEntryBytes {
            bytesCache.setObject(Box(data: data, mime: mime), forKey: key as NSString, cost: data.count)
        } else {
            bytesCache.removeObject(forKey: key as NSString)
        }
        if persistToDisk && MediaURLPolicy.isDiskCacheableAPIPath(key) {
            let diskPath = diskKey(key)
            Task.detached(priority: .utility) {
                _ = Self.remoteDiskStore.store(data: data, mime: mime, etag: etag, for: diskPath)
                if Self.remoteDiskStore.consumeOpportunisticTrim() {
                    Self.remoteDiskStore.trim()
                }
            }
        }
    }

    /// Pictures in messages by the hash of their bytes (`MediaItem.key`), in memory and on disk, so a
    /// conversation opened again shows them at once. Your own pictures go in as you send them.
    nonisolated private static let diskDir: URL = {
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("chat-media", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()
    nonisolated private static let diskMax = 300 * 1024 * 1024

    /// Persistent disk cache for remote `/v1/fs/...` files (PDFs, images, thumbnails) and session media,
    /// keyed by canonical API path (`machine` + `path` + query) with server `ETag` and SHA-256 metadata.
    nonisolated private static let remoteDiskStore: RemoteMediaDiskStore = {
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("remote-media", isDirectory: true)
        return RemoteMediaDiskStore(directory: dir, maxBytes: 300 * 1024 * 1024, maxEntryBytes: 64 * 1024 * 1024)
    }()

    nonisolated static func key(of data: Data) -> String {
        SHA256.hash(data: data).prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    nonisolated private static func diskURL(_ key: String) -> URL? {
        guard key.count >= 8, key.allSatisfy({ $0.isHexDigit }) else { return nil }
        return diskDir.appendingPathComponent(key)
    }

    func keyed(_ key: String) -> CachedBytes? {
        if let box = bytesCache.object(forKey: "key:\(key)" as NSString) {
            return CachedBytes(data: box.data, mime: box.mime)
        }
        guard let file = Self.diskURL(key), let data = try? Data(contentsOf: file) else { return nil }
        let mime = ImagePrep.sniffMIME(data) ?? "image/heic"
        bytesCache.setObject(Box(data: data, mime: mime), forKey: "key:\(key)" as NSString, cost: data.count)
        return CachedBytes(data: data, mime: mime)
    }

    func storeKeyed(_ data: Data, mime: String, key: String) {
        guard let file = Self.diskURL(key) else { return }
        bytesCache.setObject(Box(data: data, mime: mime), forKey: "key:\(key)" as NSString, cost: data.count)
        Task.detached(priority: .utility) {
            if !FileManager.default.fileExists(atPath: file.path) { try? data.write(to: file, options: .atomic) }
        }
    }

    /// Keeps both disk caches under their budgets, oldest files out first; run once per launch.
    nonisolated static func trimDisk() {
        remoteDiskStore.trim()
        let fm = FileManager.default
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let files = try? fm.contentsOfDirectory(at: diskDir, includingPropertiesForKeys: keys) else { return }
        var entries = files.compactMap { url -> (URL, Date, Int)? in
            guard let v = try? url.resourceValues(forKeys: Set(keys)) else { return nil }
            return (url, v.contentModificationDate ?? .distantPast, v.fileSize ?? 0)
        }
        var total = entries.reduce(0) { $0 + $1.2 }
        guard total > diskMax else { return }
        entries.sort { $0.1 < $1.1 }
        for (url, _, size) in entries where total > diskMax * 3 / 4 {
            try? fm.removeItem(at: url)
            total -= size
        }
    }

    func cachedRemote(for apiPath: String) -> CachedBytes? {
        let key = Self.normalizeAPIPath(apiPath)
        guard let box = bytesCache.object(forKey: key as NSString) else { return nil }
        return CachedBytes(data: box.data, mime: box.mime)
    }

    @discardableResult
    func saveDraft(_ attachment: Attachment, key customKey: String? = nil) -> String {
        let id = customKey ?? attachment.id.uuidString
        if let old = drafts[id] {
            draftBytes -= old.data.count
        }
        drafts[id] = attachment
        draftBytes += attachment.data.count
        draftOrder.removeAll { $0 == id }
        draftOrder.append(id)
        trimDrafts(maxCount: 120, maxBytes: maxDraftBytes)
        return id
    }

    func removeDraft(_ id: String) {
        if let old = drafts.removeValue(forKey: id) {
            draftBytes = max(0, draftBytes - old.data.count)
        }
        draftOrder.removeAll { $0 == id }
    }

    func removeDrafts(_ ids: [String]) {
        for id in ids { removeDraft(id) }
    }

    func removeDrafts(withPrefix prefix: String) {
        let matched = draftOrder.filter { $0.hasPrefix(prefix) }
        removeDrafts(matched)
    }

    private func trimDrafts(maxCount: Int, maxBytes: Int) {
        while (draftOrder.count > maxCount || draftBytes > maxBytes) && draftOrder.count > 1 {
            let evict = draftOrder.removeFirst()
            if let old = drafts.removeValue(forKey: evict) {
                draftBytes = max(0, draftBytes - old.data.count)
            }
        }
    }

    func draft(_ id: String) -> Attachment? {
        drafts[id]
    }

    func saveDraftAnnotations(_ list: [DraftAnnotation], for sessionID: String) {
        guard !sessionID.isEmpty else { return }
        if list.isEmpty {
            sessionDraftAnnotations.removeValue(forKey: sessionID)
            liveAnnotationIDsBySession.removeValue(forKey: sessionID)
        } else {
            sessionDraftAnnotations[sessionID] = list
            liveAnnotationIDsBySession[sessionID] = Set(list.map(\.id))
        }
        NotificationCenter.default.post(name: .agentixComposerAnnotationsChanged, object: nil, userInfo: ["sessionID": sessionID])
    }

    func draftAnnotations(for sessionID: String) -> [DraftAnnotation]? {
        guard !sessionID.isEmpty else { return nil }
        return sessionDraftAnnotations[sessionID]
    }

    func migrateDraftAnnotations(from oldID: String, to newID: String) {
        guard !oldID.isEmpty, !newID.isEmpty, oldID != newID else { return }
        if let ids = pendingFileIDs.peek(oldID) {
            pendingFileIDs[newID] = (pendingFileIDs.peek(newID) ?? []) + ids
            pendingFileIDs[oldID] = nil
        }
        if let list = sessionDraftAnnotations.removeValue(forKey: oldID), !list.isEmpty {
            sessionDraftAnnotations[newID] = list
            liveAnnotationIDsBySession[newID] = Set(list.map(\.id))
        }
        liveAnnotationIDsBySession.removeValue(forKey: oldID)
        NotificationCenter.default.post(name: .agentixComposerAnnotationsChanged, object: nil, userInfo: ["sessionID": newID])
    }

    func isAnnotationActive(_ annotationID: String) -> Bool {
        liveAnnotationIDsBySession.values.contains { $0.contains(annotationID) }
    }

    /// Reads disk-cached metadata and file URL off the main actor (used by `FilePDFView` for zero-copy `PDFDocument(url:)`).
    func cachedFileEntry(for apiPath: String) async -> RemoteMediaEntry? {
        let key = Self.normalizeAPIPath(apiPath)
        let diskPath = diskKey(key)
        guard MediaURLPolicy.isDiskCacheableAPIPath(key) else { return nil }
        let now = Date().timeIntervalSince1970
        return await Task.detached(priority: .userInitiated) {
            Self.remoteDiskStore.entry(for: diskPath, touchAt: now)
        }.value
    }

    /// Reads disk-cached bytes off the main actor and warms the memory cache when small enough.
    func cachedFileData(for apiPath: String) async -> (entry: RemoteMediaEntry, data: Data)? {
        let key = Self.normalizeAPIPath(apiPath)
        let diskPath = diskKey(key)
        guard MediaURLPolicy.isDiskCacheableAPIPath(key) else { return nil }
        let now = Date().timeIntervalSince1970
        let hit = await Task.detached(priority: .userInitiated) {
            Self.remoteDiskStore.readData(for: diskPath, touchAt: now)
        }.value
        if let hit, hit.data.count <= maxMemoryEntryBytes {
            bytesCache.setObject(Box(data: hit.data, mime: hit.entry.mime), forKey: key as NSString, cost: hit.data.count)
        }
        return hit
    }

    /// Evicts a corrupt or stale cached entry from both memory and disk.
    func removeCachedFile(for apiPath: String) async {
        let key = Self.normalizeAPIPath(apiPath)
        let diskPath = diskKey(key)
        bytesCache.removeObject(forKey: key as NSString)
        await Task.detached(priority: .utility) {
            Self.remoteDiskStore.remove(for: diskPath)
        }.value
    }

    /// Fetches or revalidates a remote file using `If-None-Match` when an `ETag` is cached on disk.
    /// Handles both upgraded servers (HTTP 304) and older servers that ignore `If-None-Match` (HTTP 200)
    /// without flickering callers when the bytes are unchanged. Coalesces concurrent requests per key
    /// while propagating task cancellation as soon as the last active caller cancels.
    func fetchValidatedFile(apiPath: String, api: API, timeout: TimeInterval = 120) async throws -> ValidatedFileResult {
        let key = Self.normalizeAPIPath(apiPath)
        let diskPath = diskKey(key)
        let cacheable = MediaURLPolicy.isDiskCacheableAPIPath(key)
        let maxMem = maxMemoryEntryBytes

        guard api.scope == scope else { throw CancellationError() }
        return try await inFlightValidated.run(for: RequestKey(base: api.base, path: key)) { [self] in
            let existing: RemoteMediaEntry? = cacheable
                ? await Task.detached(priority: .userInitiated) { Self.remoteDiskStore.entry(for: diskPath) }.value
                : nil

            let response = try await api.conditionalData(key, ifNoneMatch: existing?.etag, timeout: timeout)
            switch response {
            case .notModified(let newETag):
                if existing != nil,
                   let refreshed = await Task.detached(priority: .utility, operation: {
                       Self.remoteDiskStore.markValidated(for: diskPath, etag: newETag)
                   }).value {
                    return .notModified(entry: refreshed)
                }
                // Defensive fallback if the cached file vanished mid-flight: re-fetch unconditionally.
                let fresh = try await api.conditionalData(key, ifNoneMatch: nil, timeout: timeout)
                guard case .data(let data, let headerMime, let freshETag) = fresh else {
                    throw APIError.status(304, "Missing cached file")
                }
                return await self.commitFetchedBytes(
                    data, headerMime: headerMime, etag: freshETag, key: key,
                    existing: nil, cacheable: cacheable, maxMem: maxMem
                )

            case .data(let data, let headerMime, let newETag):
                return await self.commitFetchedBytes(
                    data, headerMime: headerMime, etag: newETag, key: key,
                    existing: existing, cacheable: cacheable, maxMem: maxMem
                )
            }
        }
    }

    private func updateMemoryCache(_ data: Data, mime: String, for key: String, maxMem: Int) {
        if !data.isEmpty && data.count <= maxMem {
            bytesCache.setObject(Box(data: data, mime: mime), forKey: key as NSString, cost: data.count)
        } else {
            // Always evict any prior smaller version from RAM so memory and disk never diverge.
            bytesCache.removeObject(forKey: key as NSString)
        }
    }

    private func commitFetchedBytes(
        _ data: Data,
        headerMime: String?,
        etag: String?,
        key: String,
        existing: RemoteMediaEntry?,
        cacheable: Bool,
        maxMem: Int
    ) async -> ValidatedFileResult {
        let diskPath = diskKey(key)
        let headerMediaType = headerMime?
            .split(separator: ";", maxSplits: 1).first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let cleanedHeader = (headerMediaType == "application/octet-stream") ? nil : headerMime
        let mime = ImagePrep.sniffMIME(data) ?? cleanedHeader ?? Self.mimeFromPath(key)

        if let existing, cacheable {
            let sameETag = existing.etag != nil && etag != nil && existing.etag == etag && existing.size == data.count
            let isUnchanged: Bool
            let newHash: String?
            if sameETag {
                isUnchanged = true
                newHash = existing.contentHash
            } else {
                let computed = await Task.detached(priority: .userInitiated) {
                    MediaURLPolicy.sha256Hex(data)
                }.value
                isUnchanged = (computed == existing.contentHash && existing.size == data.count)
                newHash = computed
            }

            if isUnchanged {
                let refreshed = await Task.detached(priority: .utility) {
                    Self.remoteDiskStore.markValidated(for: diskPath, etag: etag, mime: mime)
                }.value ?? existing
                updateMemoryCache(data, mime: mime, for: key, maxMem: maxMem)
                return .unchanged(entry: refreshed)
            }

            let stored = await Task.detached(priority: .utility) {
                let saved = Self.remoteDiskStore.store(data: data, mime: mime, etag: etag, for: diskPath, contentHash: newHash)
                if saved != nil, Self.remoteDiskStore.consumeOpportunisticTrim() {
                    Self.remoteDiskStore.trim()
                }
                return saved
            }.value
            updateMemoryCache(data, mime: mime, for: key, maxMem: maxMem)
            return .updated(entry: stored, data: data, mime: mime)
        }

        let stored: RemoteMediaEntry? = cacheable
            ? await Task.detached(priority: .utility) {
                let saved = Self.remoteDiskStore.store(data: data, mime: mime, etag: etag, for: diskPath)
                if saved != nil, Self.remoteDiskStore.consumeOpportunisticTrim() {
                    Self.remoteDiskStore.trim()
                }
                return saved
            }.value
            : nil
        updateMemoryCache(data, mime: mime, for: key, maxMem: maxMem)
        return .updated(entry: stored, data: data, mime: mime)
    }

    func fetchRemote(apiPath: String, api: API) async -> CachedBytes? {
        let key = Self.normalizeAPIPath(apiPath)
        guard api.scope == scope else { return nil }
        if let hit = cachedRemote(for: key) { return hit }
        let request = RequestKey(base: api.base, path: key)
        if let running = inFlight[request] { return await running.value }

        let revalidateAge = inlineRevalidateAge
        let task = Task<CachedBytes?, Never> {
            defer { inFlight[request] = nil }
            if let diskHit = await cachedFileData(for: key) {
                let age = Date().timeIntervalSince1970 - diskHit.entry.validatedAt
                if MediaURLPolicy.shouldRevalidateAPIPath(key), age >= revalidateAge {
                    Task(priority: .utility) { [weak self] in
                        _ = try? await self?.fetchValidatedFile(apiPath: key, api: api, timeout: 60)
                    }
                }
                return CachedBytes(data: diskHit.data, mime: diskHit.entry.mime)
            }
            guard let result = try? await fetchValidatedFile(apiPath: key, api: api, timeout: 60) else {
                return nil
            }
            switch result {
            case .updated(_, let data, let mime):
                return CachedBytes(data: data, mime: mime)
            case .notModified(let entry), .unchanged(let entry):
                if let mem = cachedRemote(for: key) { return mem }
                if let diskHit = await cachedFileData(for: key) {
                    return CachedBytes(data: diskHit.data, mime: diskHit.entry.mime)
                }
                if let bytes = await Task.detached(priority: .userInitiated, operation: { try? Data(contentsOf: entry.fileURL) }).value {
                    return CachedBytes(data: bytes, mime: entry.mime)
                }
                return nil
            }
        }
        inFlight[request] = task
        return await task.value
    }

    /// Synchronous cache hit for any WebView image URL scheme (used by native UIKit drag-out).
    func cachedImageDataSync(for urlString: String) -> Data? {
        if urlString.hasPrefix("swarm://draft/") {
            let id = String(urlString.dropFirst("swarm://draft/".count))
            return draft(id)?.data
        }
        if urlString.hasPrefix("swarm://media/") {
            if let comps = URLComponents(string: urlString) {
                let key = String(comps.path.dropFirst(comps.path.hasPrefix("/") ? 1 : 0))
                if !key.isEmpty, let hit = keyed(key) { return hit.data }
                if let src = comps.queryItems?.first(where: { $0.name == "src" })?.value,
                   src.hasPrefix("/v1/"),
                   let hit = cachedRemote(for: src) {
                    return hit.data
                }
            }
            return nil
        }
        if urlString.hasPrefix("swarm://api/") {
            let path = "/" + String(urlString.dropFirst("swarm://api/".count))
            return cachedRemote(for: path)?.data
        }
        if urlString.hasPrefix("swarm://app/__api/") {
            let path = "/" + String(urlString.dropFirst("swarm://app/__api/".count))
            return cachedRemote(for: path)?.data
        }
        if urlString.hasPrefix("/v1/") {
            return cachedRemote(for: urlString)?.data
        }
        if urlString.hasPrefix("data:"), let comma = urlString.firstIndex(of: ",") {
            let payload = String(urlString[urlString.index(after: comma)...])
            return Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
        }
        return nil
    }

    /// Loads image data for any URL scheme surfaced by the WebView (`swarm://api/...`, `swarm://media/...`, `swarm://draft/...`, `data:...`, `/v1/...`).
    func loadImageData(for urlString: String, api: API) async -> Data? {
        if let hit = cachedImageDataSync(for: urlString) { return hit }
        if urlString.hasPrefix("swarm://media/") {
            if let comps = URLComponents(string: urlString),
               let src = comps.queryItems?.first(where: { $0.name == "src" })?.value,
               src.hasPrefix("/v1/") {
                let fetched = await fetchRemote(apiPath: src, api: api)
                let key = String(comps.path.dropFirst(comps.path.hasPrefix("/") ? 1 : 0))
                if let fetched, !key.isEmpty {
                    storeKeyed(fetched.data, mime: fetched.mime, key: key)
                }
                return fetched?.data
            }
            return nil
        }
        if urlString.hasPrefix("swarm://api/") {
            let path = "/" + String(urlString.dropFirst("swarm://api/".count))
            return await fetchRemote(apiPath: path, api: api)?.data
        }
        if urlString.hasPrefix("swarm://app/__api/") {
            let path = "/" + String(urlString.dropFirst("swarm://app/__api/".count))
            return await fetchRemote(apiPath: path, api: api)?.data
        }
        if urlString.hasPrefix("/v1/") {
            return await fetchRemote(apiPath: urlString, api: api)?.data
        }
        return nil
    }

    static func normalizeAPIPath(_ path: String) -> String {
        MediaURLPolicy.normalizeAPIPath(path)
    }

    static func mimeFromPath(_ path: String) -> String {
        let clean = path.split(separator: "?", maxSplits: 1).first.map(String.init) ?? path
        let ext = (clean as NSString).pathExtension.lowercased()
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "md", "markdown": return "text/markdown; charset=utf-8"
        case "txt": return "text/plain; charset=utf-8"
        case "pdf": return "application/pdf"
        case "css": return "text/css; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "heic": return "image/heic"
        case "woff2": return "font/woff2"
        default:
            return UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        }
    }
}

