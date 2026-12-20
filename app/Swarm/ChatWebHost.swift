import AgentixCore
import Foundation
#if os(iOS)
import GameController
import UIKit.UIGestureRecognizerSubclass
#endif
import ObjectiveC.runtime
import PhotosUI
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import UniformTypeIdentifiers
import WebKit
import CryptoKit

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
    @MainActor static func files(_ urls: [URL]) async -> [Attachment] {
        var out: [Attachment] = []
        for url in urls.prefix(maxAttachments) {
            let scoped = url.startAccessingSecurityScopedResource()
            let data = try? Data(contentsOf: url)
            if scoped { url.stopAccessingSecurityScopedResource() }
            guard let data else { continue }
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                ?? sniffMIME(data) ?? "application/octet-stream"
            if let att = await normalizeAsync(data: data, name: url.lastPathComponent, mime: mime) {
                out.append(att)
            }
        }
        return out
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

/// Shared 64 MB memory cache for `swarm://api/...` and staged `swarm://draft/...` attachments.
/// Used by `ChatWebHost` (`WKURLSchemeHandler`), `AppModel.send`, and `MediaPreviewSheet`.
@MainActor
final class ChatMediaCache {
    static let shared = ChatMediaCache()

    struct CachedBytes {
        let data: Data
        let mime: String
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
    private let maxDraftBytes = 32 * 1024 * 1024
    private var inFlight: [String: Task<CachedBytes?, Never>] = [:]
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

    func storeRemote(_ data: Data, mime: String, for apiPath: String) {
        let key = Self.normalizeAPIPath(apiPath)
        bytesCache.setObject(Box(data: data, mime: mime), forKey: key as NSString, cost: data.count)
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

    /// Keeps the disk cache under `diskMax`, oldest files out first; run once per launch.
    nonisolated static func trimDisk() {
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

    func fetchRemote(apiPath: String, api: API) async -> CachedBytes? {
        let key = Self.normalizeAPIPath(apiPath)
        if let hit = cachedRemote(for: key) { return hit }
        if let running = inFlight[key] { return await running.value }

        let task = Task<CachedBytes?, Never> {
            defer { inFlight[key] = nil }
            guard let data = try? await api.data(key) else { return nil }
            let mime = ImagePrep.sniffMIME(data) ?? Self.mimeFromPath(key)
            storeRemote(data, mime: mime, for: key)
            return CachedBytes(data: data, mime: mime)
        }
        inFlight[key] = task
        return await task.value
    }

    /// Loads image data for any URL scheme surfaced by the WebView (`swarm://api/...`, `swarm://draft/...`, `data:...`, `/v1/...`).
    func loadImageData(for urlString: String, api: API) async -> Data? {
        if urlString.hasPrefix("swarm://draft/") {
            let id = String(urlString.dropFirst("swarm://draft/".count))
            return draft(id)?.data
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
        if urlString.hasPrefix("data:"), let comma = urlString.firstIndex(of: ",") {
            let payload = String(urlString[urlString.index(after: comma)...])
            return Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
        }
        return nil
    }

    static func normalizeAPIPath(_ path: String) -> String {
        path.hasPrefix("/") ? path : "/" + path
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

// MARK: - JS -> Swift actions

struct IncomingAttachment: Sendable {
    var id: String?
    var name: String
    var mime: String
    var dataBase64: String?

    @MainActor
    func resolve() -> Attachment? {
        if let id, let staged = ChatMediaCache.shared.draft(id) {
            return staged
        }
        guard var b64 = dataBase64, !b64.isEmpty else { return nil }
        if let comma = b64.firstIndex(of: ","), b64.hasPrefix("data:") {
            b64 = String(b64[b64.index(after: comma)...])
        }
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else { return nil }
        return Attachment(name: name.isEmpty ? "image.jpg" : name, mime: mime.isEmpty ? "application/octet-stream" : mime, data: data)
    }
}

/// One engine on Home's model picker: its models and the one chosen for it.
struct HomeEngine {
    var mode: String
    var name: String
    var models: [ModelInfo]
    var model: String?
}

enum WebAction: Sendable {
    case send(text: String, mode: String, attachments: [IncomingAttachment])
    case createSession(mode: String, model: String?, text: String, attachments: [IncomingAttachment])
    case stop
    case retry(itemId: String)
    case discard(itemId: String)
    case loadOlder
    case setModel(model: String)
    case setMode(mode: String)
    case openSession(sessionId: String)
    case answer(questionId: String, payload: String)
    case openStep(itemId: String)
    case openReasoning(fromId: String)
    case openBoardMessage(BoardMessage)
    case openMember(sessionId: String)
    case openLink(url: URL)
    case openArtifact(sessionId: String?, relPath: String, url: String?)
    case openSwarmPane(target: String?, seq: Int?, channel: String?, focus: String?)
    case openFileLink(path: String, lineStart: Int?, lineEnd: Int?, href: String?)
    case fileState(viewKind: String, mode: String, canToggleMode: Bool, wrap: Bool, headingCount: Int, source: String)
    case loadFileChunk(kind: String, offset: Int, nextOffset: Int)
    case openArchiveMember(archivePath: String, member: String)
    case pickPhotos
    case pickFiles
    case previewImage(urls: [String], index: Int)
    case draftChanged(sessionId: String, text: String)
    case copyText(text: String)
    case showMarkdown(text: String)
    case retryLoad
    case openAgentMenu(sessionId: String?, rect: CGRect, tab: String? = nil)
    /// The model picker (ModelPicker.swift) at the chip above the composer or at +.
    case openModelPicker(rect: CGRect)
}

// MARK: - WKWebView subclass (transparent + Liquid Glass + clean iOS keyboard)

final class SwarmWebView: WKWebView {
    /// True when the user has a non-empty text selection inside a chat message (synced from JS).
    var canReplySelection = false
    /// Invoked when the user picks "Reply" from the native iOS edit menu or macOS context menu.
    var onReplySelection: (() -> Void)?
    /// The selected agent turn's own actions (Copy Message, View Markdown, steps), synced from JS with
    /// the selection and added to the same menu; a pick goes back to the page by id.
    var selectionActions: [(id: String, title: String, icon: String)] = []
    var onSelectionAction: ((String) -> Void)?
    /// The native composer laid over this page (`HostContainerView` adopts it with the page); nil
    /// for pages without one (an artifact).
    var composer: ComposerView?

#if os(iOS)
    /// The keyboard of the native composer is none of the page's business. WebKit otherwise takes it
    /// for its own (the keyboard comes from another process, so it counts as one WebKit must avoid)
    /// and shrinks and scrolls the page's visual viewport under it: the fixed boxes and the page's
    /// end moved by the keyboard's height a second time. A field of the page itself (a question's
    /// answer) still gets WebKit's own keyboard handling.
    @objc(_shouldUpdateKeyboardWithInfo:)
    private func swarmShouldUpdateKeyboard(withInfo info: NSDictionary?) -> Bool {
        guard pageOwnsKeyboard else { return false }
        return Self.webKitShouldUpdateKeyboard(self, info)
    }

    /// WebKit takes the keyboard's frame once it settled without asking `_shouldUpdateKeyboardWithInfo:`;
    /// it gets the keyboard as down unless its own field has it.
    @objc(_keyboardDidChangeFrame:)
    private func swarmKeyboardDidChangeFrame(_ note: NSNotification) {
        guard let original = Self.webKitKeyboardDidChangeFrame else { return }
        if pageOwnsKeyboard { return original(self, note) }
        var info = note.userInfo ?? [:]
        let screen = window?.windowScene?.screen.bounds ?? bounds
        info[UIResponder.keyboardFrameEndUserInfoKey] = NSValue(cgRect: CGRect(x: 0, y: screen.maxY, width: screen.width, height: 0))
        original(self, NSNotification(name: note.name, object: note.object, userInfo: info))
    }

    private var pageOwnsKeyboard: Bool { scrollView.subviews.contains(where: { $0.isFirstResponder }) }

    private static let webKitShouldUpdateKeyboard: (WKWebView, NSDictionary?) -> Bool = {
        let sel = NSSelectorFromString("_shouldUpdateKeyboardWithInfo:")
        guard let method = class_getInstanceMethod(WKWebView.self, sel) else { return { _, _ in true } }
        typealias Imp = @convention(c) (AnyObject, Selector, NSDictionary?) -> Bool
        let imp = unsafeBitCast(method_getImplementation(method), to: Imp.self)
        return { imp($0, sel, $1) }
    }()

    private static let webKitKeyboardDidChangeFrame: ((WKWebView, NSNotification) -> Void)? = {
        let sel = NSSelectorFromString("_keyboardDidChangeFrame:")
        guard let method = class_getInstanceMethod(WKWebView.self, sel) else { return nil }
        typealias Imp = @convention(c) (AnyObject, Selector, NSNotification) -> Void
        let imp = unsafeBitCast(method_getImplementation(method), to: Imp.self)
        return { imp($0, sel, $1) }
    }()
#endif
    /// The container that shows this web view; see `HostContainerView`.
    weak var owner: HostContainerView?
    /// Invoked when this web view gains first responder or user interaction, for active-pane routing.
    var onInteraction: (() -> Void)?
    /// Invoked when `HostContainerView` attaches this web view to a window (used to lazily reload after WebContent termination).
    var onAttachToWindow: (() -> Void)?
    /// Invoked whenever `HostContainerView` adopts or resizes this web view to a valid non-zero size.
    var onBoundsChange: ((CGSize) -> Void)?
    /// Invoked when `HostContainerView` attaches to a window or its safe area changes.
    var onLayoutChange: (() -> Void)?

#if os(iOS)
    /// The bottom safe area the page sees (`env(safe-area-inset-bottom)`) is the window's, as far as
    /// this view reaches down to it. SwiftUI hands the views under a root that ignores the keyboard
    /// a bottom safe area of 0 while any keyboard is up, an external keyboard's shortcut bar included,
    /// so on the iPad the composer lost its 20 pt above the home indicator whenever it had focus and
    /// got it back on blur: it sank on focus and rose on blur.
    override var safeAreaInsets: UIEdgeInsets {
        var insets = super.safeAreaInsets
        guard let window else { return insets }
        let gap = window.bounds.maxY - convert(bounds, to: window).maxY
        insets.bottom = max(insets.bottom, window.safeAreaInsets.bottom - max(0, gap))
        return insets
    }
#endif

#if os(macOS)
    /// WebKit keeps first responder on its own subviews, so check whether the window's first
    /// responder is in this page or in the composer laid over it.
    var containsFirstResponder: Bool {
        guard let responder = window?.firstResponder as? NSView else { return false }
        return responder.isDescendant(of: self) || composer.map { responder.isDescendant(of: $0) } == true
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onInteraction?() }
        return ok
    }

    /// A click anywhere on the page (the transcript, not only the composer) picks this page for
    /// shortcuts, and ends editing in the composer as a click outside a text field does.
    override func mouseDown(with event: NSEvent) {
        onInteraction?()
        if composer?.isEditing == true { composer?.blur() }
        super.mouseDown(with: event)
    }

    private var trackpadFingers = "rest"

    /// Forwards trackpad finger/momentum phases to `window.SwarmChat?.trackpad` before WebKit sees
    /// the wheel event so swipe-to-quote follows fingers and ignores momentum coasting.
    private func forwardTrackpadPhase(_ event: NSEvent) {
        let state: String
        if !event.phase.intersection([.began, .stationary, .changed]).isEmpty {
            state = "down"
        } else if !event.phase.intersection([.ended, .cancelled]).isEmpty
            || !event.momentumPhase.intersection([.began, .stationary, .changed]).isEmpty {
            state = "lift"
        } else if !event.momentumPhase.intersection([.ended, .cancelled]).isEmpty {
            state = "rest"
        } else {
            return
        }
        guard state != trackpadFingers else { return }
        trackpadFingers = state
        evaluateJavaScript("window.SwarmChat?.trackpad?.('\(state)')", completionHandler: nil)
    }

    override func scrollWheel(with event: NSEvent) {
        onInteraction?()
        forwardTrackpadPhase(event)
        super.scrollWheel(with: event)
    }

    /// The page's right-click menu gets Reply for a selection, and the selected turn's own actions.
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        guard canReplySelection else { return }
        var items: [NSMenuItem] = [MenuAction.item("Reply", symbol: "arrowshape.turn.up.left") { [weak self] in
            self?.onReplySelection?()
        }]
        for action in selectionActions {
            items.append(MenuAction.item(action.title, symbol: action.icon) { [weak self] in
                self?.onSelectionAction?(action.id)
            })
        }
        menu.insertItem(.separator(), at: 0)
        for item in items.reversed() { menu.insertItem(item, at: 0) }
    }
#else
    /// WebKit keeps first responder on its inner content view, so check the whole subtree, and the
    /// composer laid over the page.
    var containsFirstResponder: Bool {
        func walk(_ v: UIView) -> Bool { v.isFirstResponder || v.subviews.contains(where: walk) }
        return walk(self) || composer.map(walk) == true
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onInteraction?() }
        return ok
    }

    /// A click or touch anywhere on the page (the transcript, not only the composer) picks this page for shortcuts.
    /// WebKit leaves first responder where it was on such a click, so it cannot tell which page was picked.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        if hit != nil, let type = event?.type, type == .touches || type == .scroll { onInteraction?() }
        return hit
    }

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        let reply = UICommand(
            title: "Reply",
            image: UIImage(systemName: "arrowshape.turn.up.left"),
            action: #selector(replySelection(_:))
        )
        let menu = UIMenu(
            title: "",
            image: nil,
            identifier: UIMenu.Identifier("dev.agentix.reply"),
            options: .displayInline,
            children: [reply]
        )
        builder.insertSibling(menu, beforeMenu: .standardEdit)
        guard canReplySelection, !selectionActions.isEmpty else { return }
        let turn = UIMenu(
            title: "",
            image: nil,
            identifier: UIMenu.Identifier("dev.agentix.turn"),
            options: .displayInline,
            children: selectionActions.map {
                UICommand(title: $0.title, image: UIImage(systemName: $0.icon),
                          action: #selector(selectionAction(_:)), propertyList: $0.id)
            }
        )
        builder.insertSibling(turn, afterMenu: .standardEdit)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(replySelection(_:)) {
            return canReplySelection
        }
        if action == #selector(selectionAction(_:)) {
            return canReplySelection && !selectionActions.isEmpty
        }
        return super.canPerformAction(action, withSender: sender)
    }

    @objc private func replySelection(_ sender: Any?) {
        onReplySelection?()
    }

    @objc private func selectionAction(_ sender: Any?) {
        guard let id = (sender as? UICommand)?.propertyList as? String else { return }
        onSelectionAction?(id)
    }
#endif

#if os(iOS)
    override var inputAccessoryView: UIView? { nil }

    /// Removes WebKit's web-form toolbar (< > Done) from the inner `WKContentView` without using private selectors.
    func suppressFormAccessoryBar() {
        guard let contentView = scrollView.subviews.first(where: {
            String(describing: type(of: $0)).hasPrefix("WKContent")
        }) else { return }

        guard let originalClass = object_getClass(contentView) else { return }
        let originalName = String(cString: class_getName(originalClass))
        let suffix = "_SwarmNoAccessory"
        if originalName.hasSuffix(suffix) { return }

        let targetName = originalName + suffix
        let targetClass: AnyClass
        if let existing = objc_getClass(targetName) as? AnyClass {
            targetClass = existing
        } else {
            guard let allocated = objc_allocateClassPair(originalClass, targetName, 0) else { return }
            let block: @convention(block) (AnyObject) -> AnyObject? = { _ in nil }
            let imp = imp_implementationWithBlock(block)
            class_addMethod(allocated, #selector(getter: UIResponder.inputAccessoryView), imp, "@@:")
            objc_registerClassPair(allocated)
            targetClass = allocated
        }
        object_setClass(contentView, targetClass)
    }
#endif
}

// MARK: - ChatWebHost

/// Owns one transparent `WKWebView` serving `Swarm/Web/` at `swarm://app/` and authenticated
/// media at `swarm://api/` + `swarm://draft/`. Kept alive on `Nav.rootHost` for instant root chat
/// switches, while pushed worker conversations get their own isolated instance.
@MainActor
final class ChatWebHost {
    let webView: SwarmWebView
    var apiProvider: (() -> API)?
    /// Every agent's name and mark for the page's chips (`Mentions.labels`).
    var mentionProvider: (() async -> Data)?
    var onAction: ((WebAction) -> Void)?
    /// Set only after the transcript is laid out, never for the delayed spinner.
    private(set) var presentedSession: String?
    var onTranscriptReady: (() -> Void)?
    /// Called when the WebContent process recovers after a termination and reaches `ready`.
    var onReloadReady: (() -> Void)?
    /// Called on user interaction inside this host so multi-pane shortcuts route to the active pane.
    var onInteraction: (() -> Void)? {
        didSet { webView.onInteraction = onInteraction }
    }
    /// Called whenever this host enters or leaves active voice recording (for window-level Return shortcut).
    var onVoiceRecordingChanged: ((Bool) -> Void)?
    private(set) var isVoiceRecording = false

    private let bridge = Bridge()
    private let initialURL: URL
    private let hostMode: String?
    private var ready = false
    var isReady: Bool { ready }
    private var needsFullResync = false
    private var needsReloadOnAttach = false
    private var isHidden = false
    private var activeOwnerID: UUID?
    private var hasUserScriptIcons = false
    private var sentIcons = false
    private var lastVoiceDraftsSignature: String?
    private var latestBootstrap: [String: Any]?
    private var queuedMessages: [[String: Any]] = []
    private var currentTheme: String?
    private var currentVoiceSessionID: String?
    private var voiceController: VoiceInputController?

    // Coalesced patch queue (24 ms throttle window)
    private var pendingPatchSession: String?
    private var pendingPatchFields: [String: Any] = [:]
    private var pendingUpsertOrder: [String] = []
    private var pendingUpsertByID: [String: [String: Any]] = [:]
    private var pendingRemove = Set<String>()
    private var patchTask: Task<Void, Never>?

    /// Transcript display options, set in Settings > Display and shared by every web view.
    static let displayDefaults: [String: Any] = ["showEvents": false, "hideThinking": true, "hideRevive": false,
                                                  "showAgentMessages": false, "textScale": 1.0]
    private static var display: [String: Double] {
        let d = UserDefaults.standard
        return ["showEvents": d.bool(forKey: "showEvents") ? 1 : 0, "hideThinking": d.bool(forKey: "hideThinking") ? 1 : 0,
                "hideRevive": d.bool(forKey: "hideRevive") ? 1 : 0,
                "showAgentMessages": d.bool(forKey: "showAgentMessages") ? 1 : 0,
                "textScale": d.double(forKey: "textScale")]
    }
    private var sentDisplay: [String: Double] = [:]
    private nonisolated(unsafe) var defaultsObserver: NSObjectProtocol?
    private nonisolated(unsafe) var iconObserver: NSObjectProtocol?
    private nonisolated(unsafe) var voiceDraftsObserver: NSObjectProtocol?
    private var scrollOffsetObservation: NSKeyValueObservation?
    private var contentSizeObservation: NSKeyValueObservation?
    /// The native composer over the page (none on an artifact page).
    let composer: ComposerView?
    private var composerConfig = ComposerConfig()
    /// Home's engine and model, for New Chat.
    private var homeMode = "chat"
    private var homeModel: String?
    /// What the page was last told the composer covers (`--dock-height`).
    private var sentCovers: [CGFloat] = []
    /// The latest keyboard move; its `settled` message is sent only if no later move started.
    private var keyboardSettleMark = 0
    /// Room the transcript's scroll view lends a pinned chat while the keyboard comes up, until the
    /// page's own padding has grown by as much (see `keyboardMoved`).
    private var lentInset: (amount: CGFloat, until: CGFloat)?
    private var scrollIndicatorRestoreTask: Task<Void, Never>?
    private var scrollIndicatorPolicy = ScrollIndicatorPolicy()
#if os(iOS)
    private nonisolated(unsafe) var keyboardObservers: [NSObjectProtocol] = []
    private nonisolated(unsafe) var hwKeyboardObservers: [NSObjectProtocol] = []
    private var lastKeyboardEndFrame: CGRect = .zero
    private var lastHardwareKeyboard = HardwareKeyboard.isConnected
#endif

    init(initialURL: String = "swarm://app/index.html", mode: String? = nil) {
        self.initialURL = URL(string: initialURL) ?? URL(string: "swarm://app/index.html")!
        self.hostMode = mode
        composer = mode == nil ? ComposerView() : nil
        UserDefaults.standard.register(defaults: Self.displayDefaults)
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(bridge, forURLScheme: "swarm")
        config.userContentController.add(bridge, name: "swarm")
        if let script = IconIndex.shared.webScript {
            config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart,
                                                                    forMainFrameOnly: true))
            hasUserScriptIcons = true
            sentIcons = true
        }
        Self.enableSystemAppearance(config.preferences)
        if MotionProbe.enabled {
            config.userContentController.addUserScript(WKUserScript(source: MotionProbe.pageScript, injectionTime: .atDocumentEnd,
                                                                    forMainFrameOnly: true))
            config.userContentController.addUserScript(WKUserScript(source: MotionProbe.errorScript, injectionTime: .atDocumentStart,
                                                                    forMainFrameOnly: true))
        }

#if os(macOS)
        // The page leaves its background clear for the native paper behind it on iOS; a Mac web view
        // draws its own, so the page paints the paper itself. When a macOS window is occluded
        // (behind another app, inactive Space, or display asleep), WebKit suspends
        // requestAnimationFrame and CSS transitions, which leaves #root.arriving at opacity 0 until
        // foregrounded; release .arriving after a short fallback whenever document.hidden is true.
        let macBootstrapJS = """
        document.documentElement.style.background = 'var(--paper)';
        (() => {
          const root = document.getElementById('root');
          if (!root) return;
          let timer = 0;
          const release = () => {
            clearTimeout(timer);
            if (!document.hidden || !root.classList.contains('arriving')) return;
            timer = setTimeout(() => {
              if (!document.hidden || !root.classList.contains('arriving')) return;
              root.style.transition = 'none';
              root.classList.remove('arriving');
              window.scrollTo(0, document.documentElement.scrollHeight);
              void root.offsetHeight;
              root.style.transition = '';
              const sid = window.SwarmChat?.getState?.()?.sessionId;
              if (sid) window.webkit?.messageHandlers?.swarm?.postMessage({ action: 'arrived', sessionId: sid, loading: false });
            }, 120);
          };
          new MutationObserver(release).observe(root, { attributes: true, attributeFilter: ['class'] });
          document.addEventListener('visibilitychange', release);
          release();
        })();
        """
        config.userContentController.addUserScript(WKUserScript(
            source: macBootstrapJS,
            injectionTime: .atDocumentEnd, forMainFrameOnly: true))
#endif
        webView = SwarmWebView(frame: .zero, configuration: config)
        BugReport.watch(webView, name: mode ?? "chat")
#if os(macOS)
        // Links get the system menu on right click; the page asks for its own menus.
        webView.wantsLayer = true
        webView.allowsLinkPreview = false
        webView.underPageBackgroundColor = .clear
#else
        // Pin LTR semantics explicitly so UIKit never lays out scroll indicators on the left edge.
        webView.semanticContentAttribute = .forceLeftToRight
        // Links get the system menu on long press (iOS) and right click (Mac); `Bridge` builds it
        // without a page preview.
        webView.allowsLinkPreview = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.underPageBackgroundColor = .clear

        let scroll = webView.scrollView
        scroll.semanticContentAttribute = .forceLeftToRight
        scroll.backgroundColor = .clear
        scroll.keyboardDismissMode = .interactive
        // The page lays out its own safe areas with env(safe-area-inset-*). Automatic adjustment added them a
        // second time as scroll insets, so even an empty page scrolled and the fixed composer rode up with it.
        // Disable automatic scroll-indicator inset adjustments too so off-screen drawer slides never push
        // `_UIScrollViewScrollIndicator` inward toward the left edge.
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.automaticallyAdjustsScrollIndicatorInsets = false
        scroll.verticalScrollIndicatorInsets = .zero
        scroll.bouncesHorizontally = false
        scroll.alwaysBounceHorizontal = false
        scroll.showsHorizontalScrollIndicator = false
        // Kept hidden until ready, adopted at non-zero bounds, and settled after any page swap (`ScrollIndicatorPolicy`).
        scroll.showsVerticalScrollIndicator = false
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 1
        scroll.bouncesZoom = false
        // The headers draw their own soft edge (`TopEdgeBlur`); the system's is a hard seam on the
        // Mac and iPad and would stack on ours on iPhone.
        scroll.topEdgeEffect.isHidden = true

        scrollOffsetObservation = scroll.observe(\.contentOffset) { [weak self] scroll, _ in
            MainActor.assumeIsolated {
                guard let self, scroll.isTracking || scroll.isDragging else { return }
                self.handleUserScrollInteraction()
            }
        }
        contentSizeObservation = scroll.observe(\.contentSize) { [weak self] scroll, _ in
            MainActor.assumeIsolated { self?.returnLentInset(scroll) }
        }
#endif
        webView.composer = composer
#if os(iOS)
        webView.suppressFormAccessoryBar()
#endif

        webView.navigationDelegate = bridge
        webView.uiDelegate = bridge
        webView.onReplySelection = { [weak self] in
            self?.sendCommand("replySelection")
        }
        webView.onSelectionAction = { [weak self] id in
            self?.sendCommand("menuPick", payload: ["menu": "selection", "id": id])
        }
        webView.onAttachToWindow = { [weak self] in
            self?.reloadIfNeededOnAttach()
        }
        webView.onBoundsChange = { [weak self] size in
            self?.handleWebViewBoundsChange(size)
        }
#if os(iOS)
        composer?.lockedScroll = webView.scrollView
#endif
        composer?.apiProvider = { [weak self] in self?.apiProvider?() }
        composer?.onEvent = { [weak self] event in self?.handleComposer(event) }
        bridge.host = self
        iconObserver = NotificationCenter.default.addObserver(
            forName: IconIndex.didLoadNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.injectIconNamesIfReady() }
        }
        voiceDraftsObserver = NotificationCenter.default.addObserver(
            forName: VoiceDrafts.changed, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.pushVoiceDrafts() }
        }
        webView.load(URLRequest(url: self.initialURL))
        webView.onLayoutChange = { [weak self] in
            self?.handleLayoutChange()
        }
#if os(iOS)
        // The keyboard moves the composer and the end of a pinned chat with it, in its own animation.
        let center = NotificationCenter.default
        let kbNames: [Notification.Name] = [
            UIResponder.keyboardWillShowNotification,
            UIResponder.keyboardWillHideNotification,
            UIResponder.keyboardWillChangeFrameNotification,
        ]
        keyboardObservers = kbNames.map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let endFrame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero
                let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
                let curveRaw = (note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
                MainActor.assumeIsolated {
                    self?.handleKeyboardNotification(name: name, endFrame: endFrame, duration: duration, curveRaw: curveRaw)
                }
            }
        }
        scroll.panGestureRecognizer.addTarget(self, action: #selector(transcriptPanned(_:)))
        let hwNames: [Notification.Name] = [
            .GCKeyboardDidConnect,
            .GCKeyboardDidDisconnect,
        ]
        hwKeyboardObservers = hwNames.map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.syncHardwareKeyboard(force: true)
                }
            }
        }
#endif
    }

    deinit {
        patchTask?.cancel()
        scrollIndicatorRestoreTask?.cancel()
        if let defaultsObserver { NotificationCenter.default.removeObserver(defaultsObserver) }
        if let iconObserver { NotificationCenter.default.removeObserver(iconObserver) }
        if let voiceDraftsObserver { NotificationCenter.default.removeObserver(voiceDraftsObserver) }
#if os(iOS)
        for observer in keyboardObservers { NotificationCenter.default.removeObserver(observer) }
        for observer in hwKeyboardObservers { NotificationCenter.default.removeObserver(observer) }
#endif
    }

    /// Tears down message handlers, observers, and closures when a host is explicitly discarded.
    func tearDown() {
        patchTask?.cancel()
        patchTask = nil
        scrollIndicatorRestoreTask?.cancel()
        scrollIndicatorRestoreTask = nil
        if let defaultsObserver { NotificationCenter.default.removeObserver(defaultsObserver); self.defaultsObserver = nil }
        if let iconObserver { NotificationCenter.default.removeObserver(iconObserver); self.iconObserver = nil }
        if let voiceDraftsObserver { NotificationCenter.default.removeObserver(voiceDraftsObserver); self.voiceDraftsObserver = nil }
        scrollOffsetObservation?.invalidate()
        scrollOffsetObservation = nil
        contentSizeObservation?.invalidate()
        contentSizeObservation = nil
#if os(iOS)
        for observer in keyboardObservers { NotificationCenter.default.removeObserver(observer) }
        keyboardObservers.removeAll()
        for observer in hwKeyboardObservers { NotificationCenter.default.removeObserver(observer) }
        hwKeyboardObservers.removeAll()
#endif
        activeOwnerID = nil
        onAction = nil
        apiProvider = nil
        mentionProvider = nil
        onReloadReady = nil
        onInteraction = nil
        onVoiceRecordingChanged = nil
        setVoiceRecording(false)
        composer?.onEvent = nil
        bridge.host = nil
        webView.onAttachToWindow = nil
        webView.onBoundsChange = nil
        webView.onReplySelection = nil
        webView.onSelectionAction = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "swarm")
        webView.stopLoading()
    }

    func claimOwner(_ id: UUID) {
        activeOwnerID = id
    }

    func releaseOwner(_ id: UUID, hide: Bool = true) {
        guard activeOwnerID == id else { return }
        activeOwnerID = nil
        onAction = nil
        apiProvider = nil
        mentionProvider = nil
        onReloadReady = nil
        if hide { setHidden(true) }
    }

    func setHidden(_ hidden: Bool) {
        guard isHidden != hidden else { return }
        isHidden = hidden
        if !hidden { reloadIfNeededOnAttach() }
        guard ready else { return }
        deliver(["type": "setHidden", "hidden": hidden])
    }

    private func reloadIfNeededOnAttach() {
        guard needsReloadOnAttach, webView.window != nil else { return }
        needsReloadOnAttach = false
        webView.load(URLRequest(url: self.initialURL))
    }

    // MARK: Swift -> JS messages

    func setSession(sessionId: String, title: String, state: String, working: Bool,
                    loading: Bool, placeholder: String,
                    question: Question?, error: String?, readOnly: Bool, readOnlyText: String, isWorker: Bool,
                    model: String?, models: [ModelInfo], engine: String = "", chip: ModelChip? = nil,
                    items: [Item], peers: [PeerAgent], peerStates: [String: AgentState], peerLookFor: (PeerAgent) -> Look, artifacts: [ArtifactSummary] = [], progress: WorkProgress? = nil, liveSummary: LiveSummary? = nil,
                    hasOlder: Bool, refreshing: Bool = false, connection: String = "", draft: String,
                    look: [String: Any] = [:], agentLook: Look? = nil, nextWake: Double? = nil, nextWakeTitle: String? = nil, backgroundTasks: [BackgroundTask] = [],
                    promotedFrom: String? = nil) {
        clearPendingPatch()
        let prevSession = latestBootstrap?["sessionId"] as? String
        let isPromoted = promotedFrom != nil && prevSession == promotedFrom
        let swapping: Bool
        if isPromoted {
            // Promoting a pending `new-*` conversation to its real session id keeps the live
            // transcript and composer intact in place without a full-page swap flash.
            contentKey = "session:" + sessionId
            presentedSession = sessionId
            swapping = false
        } else {
            swapping = swap(to: "session:" + sessionId)
        }
        if !isPromoted && prevSession != sessionId {
            webView.canReplySelection = false
            suspendVoiceInput()
        }
        currentVoiceSessionID = sessionId
        if isPromoted { composer?.promote(to: sessionId) }
        let next = ComposerConfig(screen: .chat, sessionId: sessionId, readOnly: readOnly, readOnlyText: readOnlyText,
                                  working: working, chip: chip, hasModels: !models.isEmpty)
        configureComposer(next, draft: isPromoted || composerConfig.sessionId == sessionId ? nil : draft)
        composer?.setMembers(peers.map { ($0.label, $0.name, $0.session) })
        composer?.agentLook = agentLook
        defer { pushVoiceDrafts() }
        var payload: [String: Any] = [
            "type": "setSession",
            "sessionId": sessionId,
            "title": title,
            "state": state,
            "working": working,
            "loading": loading,
            "placeholder": placeholder,
            "question": question.map(Self.serializeQuestion) ?? NSNull(),
            "error": error ?? NSNull(),
            "readOnly": readOnly,
            "readOnlyText": readOnlyText,
            "isWorker": isWorker,
            "model": model ?? "",
            "models": models.map { ["id": $0.id, "name": $0.label] },
            "engine": engine,
            "chip": chip?.json ?? NSNull(),
            "items": items.map(Self.serializeItem),
            "members": Self.serializePeers(peers, lookFor: peerLookFor) { peerStates[$0.id] ?? .idle },
            "artifacts": Self.serializeArtifacts(artifacts),
            "progress": progress?.json ?? NSNull(),
            "liveSummary": liveSummary?.json ?? NSNull(),
            "hasOlder": hasOlder,
            "refreshing": refreshing,
            "connection": connection,
            "draft": draft,
            "look": look,
            "nextWake": nextWake ?? NSNull(),
            "nextWakeTitle": nextWakeTitle ?? NSNull(),
            "backgroundTasks": Self.serializeBackgroundTasks(backgroundTasks),
        ]
        if isPromoted, let promotedFrom {
            payload["promotedFrom"] = promotedFrom
        }
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    // MARK: Page transition (DESIGN.md "Page transitions")

    /// What the page shows as a whole: a chat, Home, a board, an artifact. When it changes, the old
    /// content fades out and the new fades in (`PageTransition`).
    private var contentKey: String?
    private var swapMark = 0
    private var swapPending = false
    /// A still picture of the old content, over the web view until the page has taken the new one.
    private var swapCover: PlatformView?
    /// A chat shown from nothing waits for its transcript (`arrived`), so it fades in whole.
    private var swapAwaitsArrived = false

    /// Call before the payload for `key` goes to the page. True when it replaces what the page shows.
    ///
    /// The page handles a payload a frame or more after the tap, and a chat then stays hidden until
    /// it sits at its end (`arrive` in app.js), so the web view cannot show the change itself:
    /// - On screen, a still picture of it (without the composer, which stays live) covers it from the frame of the
    ///   tap. The picture starts to fade once the page has painted the new content (a chat: its transcript still hidden, which
    ///   then fades in by itself).
    /// - Not on screen (a view just mounted, a cold start), it is hidden instead, and fades in whole
    ///   once painted: what it last showed is never seen.
    private func swap(to key: String) -> Bool {
        guard key != contentKey else { return false }
        contentKey = key
        presentedSession = nil
        swapMark += 1
        swapPending = true
        scrollIndicatorPolicy.beginSwap()
        syncVerticalScrollIndicator()
        if swapCover == nil {
            if ready, webView.alpha == 1, let cover = PageTransition.cover(webView, bottom: 0) {
                swapCover = cover
            } else {
#if os(iOS)
                webView.layer.removeAllAnimations()
                webView.alpha = 0
#endif
            }
        }
        swapAwaitsArrived = swapCover == nil && key.hasPrefix("session:")
        if MotionProbe.enabled { MotionProbe.log("swap \(key) cover=\(swapCover != nil) ready=\(ready) window=\(webView.window != nil)") }
        return true
    }

    /// Call once the payload is with the page: ends the swap when the page has painted it (two
    /// frames after it handled it), or after a limit for a page that does not answer.
    private func armSwap() {
        guard swapPending else { return }
        let mark = swapMark
        if MotionProbe.enabled { MotionProbe.log("swap arm \(contentKey ?? "") awaits=\(swapAwaitsArrived)") }
        let done: () -> Void = { [weak self] in
            guard let self, self.swapMark == mark else { return }
            self.endSwap()
        }
        if !swapAwaitsArrived {
            webView.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
                                        arguments: [:], in: nil, in: .page) { _ in done() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + (swapCover == nil ? 1.2 : 0.3), execute: done)
    }

    private func endSwap() {
        guard swapPending else { return }
        swapPending = false
        swapMark += 1
        scrollIndicatorPolicy.endSwap(now: CACurrentMediaTime())
        syncVerticalScrollIndicator()
        if MotionProbe.enabled { MotionProbe.log("swap end \(contentKey ?? "") cover=\(swapCover != nil) alpha=\(webView.alpha)") }
        if let cover = swapCover {
            swapCover = nil
            PageTransition.leave(cover)
        }
        if webView.alpha < 1 { PageTransition.arrive(webView) }
    }

    private func handleWebViewBoundsChange(_ size: CGSize) {
        scrollIndicatorPolicy.updateBounds(size, now: CACurrentMediaTime())
        syncVerticalScrollIndicator()
    }

    private func handleUserScrollInteraction() {
        if scrollIndicatorPolicy.userBeganDragging(now: CACurrentMediaTime()) {
            syncVerticalScrollIndicator()
        }
    }

    private func syncVerticalScrollIndicator() {
        let now = CACurrentMediaTime()
        let show = scrollIndicatorPolicy.shouldShowVerticalIndicator(at: now)
        applyVerticalScrollIndicatorVisibility(show)
        if show {
            scrollIndicatorRestoreTask?.cancel()
            scrollIndicatorRestoreTask = nil
        } else if let delay = scrollIndicatorPolicy.pendingRestoreDelay(at: now) {
            scheduleVerticalScrollIndicatorRestore(after: delay)
        } else {
            scrollIndicatorRestoreTask?.cancel()
            scrollIndicatorRestoreTask = nil
        }
    }

    private func applyVerticalScrollIndicatorVisibility(_ show: Bool) {
#if os(iOS)
        let scroll = webView.scrollView
        if scroll.semanticContentAttribute != .forceLeftToRight {
            scroll.semanticContentAttribute = .forceLeftToRight
        }
        if scroll.automaticallyAdjustsScrollIndicatorInsets {
            scroll.automaticallyAdjustsScrollIndicatorInsets = false
        }
        guard scroll.showsVerticalScrollIndicator != show || (show && scroll.verticalScrollIndicatorInsets != .zero) else { return }
        UIView.performWithoutAnimation {
            if scroll.verticalScrollIndicatorInsets != .zero {
                scroll.verticalScrollIndicatorInsets = .zero
            }
            scroll.showsVerticalScrollIndicator = show
        }
#endif
    }

    private func scheduleVerticalScrollIndicatorRestore(after delay: Double) {
        scrollIndicatorRestoreTask?.cancel()
        let ms = max(10, Int((delay * 1000).rounded(.up)))
        scrollIndicatorRestoreTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(ms))
            guard !Task.isCancelled, let self else { return }
            self.scrollIndicatorRestoreTask = nil
            self.syncVerticalScrollIndicator()
        }
    }

    func setArtifact(sessionId: String, artifact: ArtifactSummary, content: String?, theme: String? = nil) {
        clearPendingPatch()
        if let theme { currentTheme = theme }
        let kind: String = switch artifact.kind {
        case "markdown", "html", "image": artifact.kind
        default: "text"
        }
        var payload: [String: Any] = [
            "type": "setArtifact",
            "sessionId": sessionId,
            "relPath": artifact.relPath,
            "name": artifact.name,
            "kind": kind,
        ]
        if let content { payload["content"] = content }
        if let rawURL = artifact.versionedURL ?? artifact.url {
            payload["url"] = Self.rewriteMediaURL(rawURL)
        }
        if let updatedAt = artifact.updatedAt { payload["updatedAt"] = updatedAt }
        if let theme = theme ?? currentTheme { payload["theme"] = theme }
        let swapping = swap(to: "artifact:\(sessionId):\(artifact.relPath)")
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    func setFile(_ filePayload: [String: Any], swapKey: String, theme: String? = nil) {
        clearPendingPatch()
        if let theme { currentTheme = theme }
        var payload = filePayload
        payload["type"] = "setFile"
        if let theme = theme ?? currentTheme { payload["theme"] = theme }
        let swapping = swap(to: "file:\(swapKey)")
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    func fileCommand(_ command: String, extra: [String: Any] = [:]) {
        var payload = extra
        payload["type"] = "fileCommand"
        payload["command"] = command
        if ready { deliver(payload) }
    }

    func setTheme(_ theme: String) {
        guard currentTheme != theme else { return }
        currentTheme = theme
        sendOrQueue(["type": "setTheme", "theme": theme])
    }

    func setHome(mode: String,
                 model: String?, models: [ModelInfo], engines: [HomeEngine] = [], chip: ModelChip? = nil,
                 active: [SessionSummary], sending: Bool, error: String?, draft: String = "") {
        clearPendingPatch()
        webView.canReplySelection = false
        if (latestBootstrap?["type"] as? String) != "setHome" {
            suspendVoiceInput()
        }
        currentVoiceSessionID = nil
        homeMode = mode
        homeModel = model
        configureComposer(ComposerConfig(screen: .home, sending: sending, chip: chip, hasModels: !models.isEmpty, error: error),
                          draft: composerConfig.screen == .home ? nil : draft)
        defer { pushVoiceDrafts() }
        let payload: [String: Any] = [
            "type": "setHome",
            "mode": mode,
            "model": model ?? "",
            "models": models.map { ["id": $0.id, "name": $0.label] },
            "chip": chip?.json ?? NSNull(),
            "engines": engines.map { e in
                [
                    "mode": e.mode,
                    "name": e.name,
                    "models": e.models.map { ["id": $0.id, "name": $0.label] },
                    "model": e.model ?? "",
                ] as [String: Any]
            },
            "active": active.map { s in
                [
                    "id": s.id,
                    "title": plain(s.title),
                    "preview": plain(s.preview),
                    "working": s.working,
                    "waitingOnYou": s.waitingOnYou,
                    "updated": s.updated,
                ] as [String: Any]
            },
            "sending": sending,
            "error": error ?? NSNull(),
            "draft": draft,
        ]
        let swapping = swap(to: "home")
        latestBootstrap = payload
        if ready {
            deliver(payload)
            if swapping { armSwap() }
        }
    }

    func enqueuePatch(sessionId: String, fields: [String: Any] = [:], upsert: [Item] = [], remove: [String] = []) {
        patchComposer(sessionId: sessionId, fields: fields)
        guard ready else { return }
        if pendingPatchSession != nil, pendingPatchSession != sessionId {
            clearPendingPatch()
        }
        pendingPatchSession = sessionId
        for (k, v) in fields { pendingPatchFields[k] = v }

        for id in remove {
            pendingRemove.insert(id)
            if pendingUpsertByID.removeValue(forKey: id) != nil {
                pendingUpsertOrder.removeAll { $0 == id }
            }
        }
        for item in upsert {
            pendingRemove.remove(item.id)
            if pendingUpsertByID[item.id] == nil {
                pendingUpsertOrder.append(item.id)
            }
            pendingUpsertByID[item.id] = Self.serializeItem(item)
        }

        if upsert.contains(where: { $0.local == "sending" }) {
            patchTask?.cancel()
            flushPatch()
            return
        }

        guard patchTask == nil else { return }
        patchTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(24))
            guard !Task.isCancelled else { return }
            self?.flushPatch()
        }
    }

    /// Saves picked attachments as draft media and adds them to the composer.
    func stage(_ attachments: [Attachment]) {
        appendAttachments(attachments.map { (ChatMediaCache.shared.saveDraft($0), $0) })
    }

    func appendAttachments(_ attachments: [(id: String, attachment: Attachment)]) {
        composer?.appendAttachments(attachments)
    }

    // MARK: Composer

    private func configureComposer(_ next: ComposerConfig, draft: String?) {
        guard let composer else { return }
        composerConfig = next
        composer.configure(next, draft: draft)
        webView.owner?.composerChanged()
        syncComposerCovers(animated: nil)
    }

    /// A chat's own changes reach the composer at once, whatever the page's 24 ms batching.
    private func patchComposer(sessionId: String, fields: [String: Any]) {
        guard composer != nil, composerConfig.screen == .chat, composerConfig.sessionId == sessionId else { return }
        var next = composerConfig
        if let working = fields["working"] as? Bool { next.working = working }
        if let readOnly = fields["readOnly"] as? Bool { next.readOnly = readOnly }
        if let text = fields["readOnlyText"] as? String { next.readOnlyText = text }
        if let models = fields["models"] as? [Any] { next.hasModels = !models.isEmpty }
        if fields.keys.contains("chip") {
            next.chip = (fields["chip"] as? [String: Any]).flatMap { d in
                guard let title = d["title"] as? String else { return nil }
                return ModelChip(title: title, effort: d["effort"] as? String ?? "", symbol: d["symbol"] as? String ?? "",
                                 warn: d["warn"] as? Bool ?? false)
            }
        }
        if let members = fields["members"] as? [[String: Any]] {
            composer?.setMembers(members.map { (($0["label"] as? String) ?? "", ($0["name"] as? String) ?? "", $0["conversation"] as? String) })
        }
        if next != composerConfig { configureComposer(next, draft: nil) }
    }

    private func handleComposer(_ event: ComposerEvent) {
        switch event {
        case .send(let text, let mode, let attachments):
            onInteraction?()
            onAction?(.send(text: text, mode: mode, attachments: attachments))
            // The page holds the room of the emptied draft until the sent message comes back.
            sendOrQueue(["type": "composerSent"])
        case .createSession(let text, let attachments):
            onInteraction?()
            onAction?(.createSession(mode: homeMode, model: homeModel, text: text, attachments: attachments))
        case .stop:
            onInteraction?()
            // Through the page, which shows Stopping on the button and the reasoning card at once.
            sendOrQueue(["type": "command", "name": "stop"])
        case .continueTurn:
            onInteraction?()
            sendOrQueue(["type": "command", "name": "continueTurn"])
        case .toggleProgress:
            onInteraction?()
            sendOrQueue(["type": "command", "name": "toggleProgress"])
        case .scrollToBottom:
            onInteraction?()
            sendOrQueue(["type": "command", "name": "scrollToBottom"])
        case .draftChanged(let text):
            onAction?(.draftChanged(sessionId: composerConfig.screen == .home ? "" : composerConfig.sessionId ?? "", text: text))
        case .pickPhotos:
            onInteraction?()
            onAction?(.pickPhotos)
        case .pickFiles:
            onInteraction?()
            onAction?(.pickFiles)
        case .modelPicker(let rect):
            onInteraction?()
            guard let composer else { return }
            onAction?(.openModelPicker(rect: composer.convert(rect, to: webView)))
        case .previewImages(let urls, let index):
            onAction?(.previewImage(urls: urls, index: index))
        case .voiceStart:
            onInteraction?()
            setVoiceRecording(true)
            sendOrQueue(["type": "command", "name": "dismissProgress"])
            ensureVoiceController().start(sessionId: currentVoiceSessionID)
        case .voiceEnd(let mode):
            setVoiceRecording(false)
            switch mode {
            case "send": voiceController?.finish(mode: .send)
            case "stop": voiceController?.finish(mode: .stop)
            default: voiceController?.cancel()
            }
        case .voiceCancel:
            setVoiceRecording(false)
            voiceController?.cancel()
        case .voiceDraft(let id, let op):
            if op == "discard" {
                VoiceDrafts.shared.remove(id)
            } else {
                Task { await VoiceDrafts.shared.transcribe(id) }
            }
        case .voiceDelivered(let id):
            VoiceDrafts.shared.delivered(id)
        case .mentioned(let name, let session):
            Mentions.picked(name, session: session)
        case .layout(let animated):
            webView.owner?.composerChanged(animated: animated)
            syncComposerCovers(animated: animated ? (Motion.springDuration, 7) : nil)
        case .interaction:
            onInteraction?()
        }
    }

    /// Tells the page how much of its foot the composer covers (`--dock-height`) and how wide its
    /// side margin is now, so the transcript, the queued messages and the progress card keep clear.
    /// `settled`: the keyboard's move is over and a pinned chat's offset is where it rides to. The page
    /// waits for this rather than for the duration on its own clock: its frames can come hundreds of
    /// milliseconds apart, and its follower then moved the chat before the app had.
    private func syncComposerCovers(animated: (duration: Double, curve: UInt)?, settled: Bool = false, keyboardMoving: Bool = false) {
        guard let owner = webView.owner, owner.hostWebView === webView else { return }
        let half: (CGFloat) -> CGFloat = { ($0 * 2).rounded() / 2 }
        let frame = composer?.panelFrame ?? .zero
        let panel: [CGFloat] = [half(frame.minX), half(frame.width), half(frame.height)]
        let keyboard = half(owner.keyboardCovers)
        let next = [half(owner.composerCovers), keyboard] + panel
        guard next != sentCovers || keyboardMoving || settled else { return }
        sentCovers = next
        var msg: [String: Any] = ["type": "dock", "height": next[0], "keyboard": keyboard, "panel": panel]
        if let animated { msg["duration"] = animated.duration }
        if keyboardMoving { msg["keyboardMoving"] = true }
        if settled { msg["settled"] = true }
        sendOrQueue(msg)
    }

#if os(iOS)
    /// The keyboard came up or went down: the end of a pinned chat rides with the composer in the
    /// keyboard's own animation. Going up, the scroll view lends the room the page's padding has not
    /// grown by yet, so the offset is never cut short; it gives it back once the page caught up.
    private func keyboardMoved(from before: CGFloat, to after: CGFloat, duration: Double, curveRaw: UInt) {
        let delta = after - before
        guard abs(delta) > 0.5 else { return }
        let scroll = webView.scrollView
        let maxY = scroll.contentSize.height + scroll.contentInset.bottom - scroll.bounds.height
        let y = scroll.contentOffset.y
        var target = y
        if delta > 0 {
            // A reader in the history stays put; a chat at its end rises with the composer.
            guard maxY > 1, y >= maxY - 2, !scroll.isDragging else { return }
            let lend = (lentInset?.amount ?? 0) + delta
            lentInset = (lend, (lentInset?.until ?? scroll.contentSize.height - 1) + delta)
            scroll.contentInset.bottom += delta
            target = y + delta
        } else {
            // Going down, whatever would be past the shorter page's end comes down with it.
            target = min(y, max(0, maxY + delta))
            if let lent = lentInset {
                lentInset = nil
                scroll.contentInset.bottom = max(0, scroll.contentInset.bottom - lent.amount)
            }
            guard target < y - 0.5 else { return }
        }
        let move = { scroll.contentOffset = CGPoint(x: scroll.contentOffset.x, y: target) }
        if duration > 0.01, webView.window != nil {
            UIView.animate(withDuration: duration, delay: 0, // design-lint: allow (the keyboard's own timing)
                           options: UIView.AnimationOptions(rawValue: curveRaw << 16).union([.beginFromCurrentState, .allowUserInteraction]),
                           animations: move)
        } else {
            move()
        }
        if MotionProbe.enabled { MotionProbe.log("keyboard transcript \(y) -> \(target) lent=\(lentInset?.amount ?? 0)") }
    }

    /// The page's padding grew by what the scroll view lent: give it back. The offset stays valid.
    private func returnLentInset(_ scroll: UIScrollView) {
        guard let lent = lentInset, scroll.contentSize.height >= lent.until else { return }
        lentInset = nil
        scroll.contentInset.bottom = max(0, scroll.contentInset.bottom - lent.amount)
    }

    // MARK: Link menu

    /// The menu a link in the page gets on long press or right click: open it as a tap would, open it
    /// in the system browser, copy it, share it.
    func linkMenu(for url: URL) -> UIContextMenuConfiguration {
        let scheme = url.scheme?.lowercased() ?? ""
        var items: [UIMenuElement] = []
        switch scheme {
        case "http", "https":
            // An outside link already opens in the browser, so it has no second "Open in Browser".
            items = [
                UIAction(title: "Open", image: UIImage(systemName: "safari")) { [weak self] _ in
                    guard let self else { return }
                    if let onAction { onAction(.openLink(url: url)) } else { PlatformApp.open(url) }
                },
            ]
            if LinkRoute.opensInApp(url) {
                items.append(UIAction(title: "Open in Browser", image: UIImage(systemName: "arrow.up.right.square")) { _ in
                    PlatformApp.open(url)
                })
            }
            items += [
                UIAction(title: "Copy Link", image: UIImage(systemName: "link")) { _ in
                    Pasteboard.copy(url)
                },
                UIAction(title: "Share…", image: UIImage(systemName: "square.and.arrow.up")) { [weak self] _ in
                    self?.share(url)
                },
            ]
        case "mailto":
            let address = String(url.absoluteString.dropFirst("mailto:".count)).components(separatedBy: "?")[0]
            items = [
                UIAction(title: "New Mail", image: UIImage(systemName: "envelope")) { _ in PlatformApp.open(url) },
                UIAction(title: "Copy Address", image: UIImage(systemName: "doc.on.doc")) { _ in
                    Pasteboard.string = address.removingPercentEncoding ?? address
                },
            ]
        default:
            // file://, sidecar:// and the like: the page knows how to open them, so open means a tap.
            let copy = scheme == "file"
                ? UIAction(title: "Copy Path", image: UIImage(systemName: "doc.on.doc")) { _ in
                    Pasteboard.string = url.path(percentEncoded: false)
                }
                : UIAction(title: "Copy Link", image: UIImage(systemName: "link")) { _ in
                    Pasteboard.string = url.absoluteString
                }
            items = [
                UIAction(title: "Open", image: UIImage(systemName: "arrow.up.forward.app")) { [weak self] _ in
                    self?.clickLink(url)
                },
                copy,
            ]
        }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(title: "", children: items)
        }
    }

    private func clickLink(_ url: URL) {
        webView.callAsyncJavaScript(
            """
            for (const a of document.querySelectorAll("a[href]")) {
              if (a.href === href || a.getAttribute("href") === href) { a.click(); break; }
            }
            """,
            arguments: ["href": url.absoluteString],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    private func share(_ url: URL) {
        guard var top = webView.window?.rootViewController else { return }
        while let next = top.presentedViewController { top = next }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = webView
            pop.sourceRect = CGRect(x: webView.bounds.midX, y: webView.bounds.midY, width: 1, height: 1)
        }
        top.present(sheet, animated: true)
    }
#endif

    func sendCommand(_ name: String, payload: Any? = nil) {
        if let composer {
            // The composer's own commands never go through the page.
            switch name {
            case "focus":
                onInteraction?()
                composer.focus(quiet: true)
                return
            case "openMenu":
                if (payload as? String) == "model" { handleComposer(.modelPicker(composer.panelFrame)) }
                return
            case "toggleVoice": composer.toggleVoice(); return
            case "voiceEnter": _ = composer.handleVoiceEnter(); return
            case "voiceCancel": _ = composer.handleVoiceEscape(); return
            case "submitSteer": composer.submit("steer"); return
            case "clearDraft": composer.clearDraft(); return
            case "submitQueue":
                // A question's free-form field in the page takes ⌘⏎ first (app.js hands it back otherwise).
                if composer.isEditing { composer.submit("queue"); return }
            default: break
            }
        }
        var msg: [String: Any] = ["type": "command", "name": name]
        if let payload { msg["payload"] = payload }
        sendOrQueue(msg)
    }

    /// Room under the toolbar for the native header laid over the page (`ChatHeader`); kept so a
    /// reloaded page gets it again.
    var topInset: Double = 0 {
        didSet { if topInset != oldValue { updateEffectiveTopInset() } }
    }
    /// Minimum total top clearance (`webView.safeAreaInsets.top + inset.top`) for panes that ignore
    /// the split column's navigation-bar safe area on iPadOS.
    var minTopClearance: Double = 0 {
        didSet { if minTopClearance != oldValue { updateEffectiveTopInset() } }
    }
    var bottomInset: Double = 0 {
        didSet { if bottomInset != oldValue { sendInset(top: effectiveTopInset, bottom: bottomInset) } }
    }

    private var lastSentTopInset: Double = 0

    private var effectiveTopInset: Double {
        guard minTopClearance > 0 else { return topInset }
        let safeTop = Double(webView.safeAreaInsets.top)
        return max(topInset, max(0, minTopClearance - safeTop))
    }

    private func updateEffectiveTopInset(force: Bool = false) {
        let next = effectiveTopInset
        guard force || abs(next - lastSentTopInset) > 0.5 else { return }
        lastSentTopInset = next
        sendInset(top: next, bottom: bottomInset)
    }

    func sendInset(top: Double? = nil, bottom: Double? = nil) {
        var msg: [String: Any] = ["type": "inset"]
        if let top { msg["top"] = top }
        if let bottom { msg["bottom"] = bottom }
        sendOrQueue(msg)
    }

    // MARK: Internal delivery & lifecycle

    private func sendOrQueue(_ msg: [String: Any]) {
        if ready {
            deliver(msg)
        } else {
            queuedMessages.append(msg)
        }
    }

    private func clearPendingPatch() {
        patchTask?.cancel()
        patchTask = nil
        pendingPatchSession = nil
        pendingPatchFields.removeAll()
        pendingUpsertOrder.removeAll()
        pendingUpsertByID.removeAll()
        pendingRemove.removeAll()
    }

    private func flushPatch() {
        patchTask = nil
        guard let sessionId = pendingPatchSession else { return }
        var msg = pendingPatchFields
        msg["type"] = "patch"
        msg["sessionId"] = sessionId
        if !pendingUpsertOrder.isEmpty {
            msg["upsert"] = pendingUpsertOrder.compactMap { pendingUpsertByID[$0] }
        }
        if !pendingRemove.isEmpty {
            msg["remove"] = Array(pendingRemove)
        }
        pendingPatchSession = nil
        pendingPatchFields.removeAll()
        pendingUpsertOrder.removeAll()
        pendingUpsertByID.removeAll()
        pendingRemove.removeAll()
        deliver(msg)
    }

    private func deliver(_ payload: [String: Any]) {
        let type = payload["type"] as? String ?? ""
        Perf.count("deliver." + type)
        do {
            Trace.log("to_web", ["type": type, "page": hostMode ?? "chat",
                                 "session": payload["sessionId"] as? String ?? "",
                                 "upsert": (payload["upsert"] as? [Any])?.count ?? (payload["items"] as? [Any])?.count ?? 0])
        }
        webView.callAsyncJavaScript(
            "window.SwarmChat?.receive(msg)",
            arguments: ["msg": payload],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    private func injectIconNamesIfReady() {
        guard let script = IconIndex.shared.webScript else { return }
        if !hasUserScriptIcons {
            webView.configuration.userContentController.addUserScript(
                WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            )
            hasUserScriptIcons = true
        }
        guard ready, !sentIcons else { return }
        sentIcons = true
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func setVoiceRecording(_ recording: Bool) {
        guard isVoiceRecording != recording else { return }
        isVoiceRecording = recording
        onVoiceRecordingChanged?(recording)
    }

    /// The chat is going away: the recording is kept and transcribed for when it comes back.
    func suspendVoiceInput() {
        setVoiceRecording(false)
        voiceController?.suspend()
    }

    /// Recordings of the shown chat that outlived their composer (`VoiceDrafts`): finished ones go into
    /// the draft, the rest show as a row above the composer while they are transcribed or wait for a retry.
    private func pushVoiceDrafts() {
        guard let composer else { return }
        let chat = currentVoiceSessionID ?? ""
        let store = VoiceDrafts.shared
        if voiceController?.isActive != true {
            for d in store.readyToInsert(chat: chat) {
                guard let text = d.text else { continue }
                store.handOver(d.id, result: .init(text: text, audioPath: d.audioPath))
                var event: [String: Any] = ["type": "voice", "kind": "final", "text": text, "mode": "stop", "draftId": d.id]
                if let path = d.audioPath { event["audioPath"] = path }
                composer.handleVoiceEvent(event)
            }
        }
        let pending = store.pending(chat: chat)
        let signature = chat + "/" + pending.map { "\($0.draft.id):\(Int($0.seconds.rounded())):\($0.state.rawValue)" }.joined(separator: ",")
        if signature != lastVoiceDraftsSignature {
            lastVoiceDraftsSignature = signature
            let items: [[String: Any]] = pending.map {
                ["id": $0.draft.id, "seconds": Int($0.seconds.rounded()), "state": $0.state.rawValue]
            }
            composer.handleVoiceEvent(["type": "voice", "kind": "drafts", "items": items])
        }
        if !pending.isEmpty {
            store.resume(chat: chat)
        }
    }

    private func ensureVoiceController() -> VoiceInputController {
        if let existing = voiceController { return existing }
        let ctrl = VoiceInputController(
            apiProvider: { [weak self] in self?.apiProvider?() },
            deliver: { [weak self] msg in
                if let kind = msg["kind"] as? String, kind != "level" {
                    Trace.log("voice", ["kind": kind, "chars": (msg["text"] as? String)?.count ?? 0,
                                        "message": msg["message"] as? String ?? ""])
                    if kind == "final" || kind == "cancelled" || kind == "error" || kind == "finalizing" {
                        self?.setVoiceRecording(false)
                    }
                }
                self?.composer?.handleVoiceEvent(msg)
            }
        )
        voiceController = ctrl
        return ctrl
    }

    fileprivate func handleProcessTerminated() {
        ready = false
        sentIcons = hasUserScriptIcons
        lastVoiceDraftsSignature = nil
        needsFullResync = true
        clearPendingPatch()
        queuedMessages.removeAll()
        webView.canReplySelection = false
        sentCovers = []
        scrollIndicatorPolicy.markProcessTerminated()
        syncVerticalScrollIndicator()
        Telemetry.log("web_process_terminated")
        if webView.window != nil {
            needsReloadOnAttach = false
            webView.load(URLRequest(url: self.initialURL))
        } else {
            needsReloadOnAttach = true
        }
    }

    fileprivate func handleReady() {
        ready = true
        if MotionProbe.enabled { MotionProbe.log("ready \(hostMode ?? "chat") pending=\(swapPending)") }
        if !sentIcons {
            injectIconNamesIfReady()
        }
        sentDisplay = Self.display
#if os(macOS)
        var initMsg: [String: Any] = [
            "type": "init",
            "platform": "mac",
            "hardwareKeyboard": true,
            "display": sentDisplay,
        ]
#else
        lastHardwareKeyboard = HardwareKeyboard.isConnected
        var initMsg: [String: Any] = [
            "type": "init",
            "platform": "ios",
            "hardwareKeyboard": lastHardwareKeyboard,
            "display": sentDisplay,
            "phone": Idiom.isPhone,
            "screenRadius": Double(Corner.screen),
        ]
#endif
        initMsg["lang"] = AppModel.configuredLang
        if let hostMode { initMsg["mode"] = hostMode }
        if let currentTheme { initMsg["theme"] = currentTheme }
        if Perf.on { initMsg["perf"] = true }
        deliver(initMsg)
        sentCovers = []
        syncComposerCovers(animated: nil)
        if isHidden {
            deliver(["type": "setHidden", "hidden": true])
        }
#if DEBUG
        // Simulator screenshots of states that need a tap: `-webEval '<js>'` runs once the page is up.
        if let js = UserDefaults.standard.string(forKey: "webEval"), !js.isEmpty {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
                self?.webView.evaluateJavaScript(js, completionHandler: nil)
            }
        }
#endif
        let top = effectiveTopInset
        lastSentTopInset = top
        if top != 0 || bottomInset != 0 {
            var insetMsg: [String: Any] = ["type": "inset"]
            if top != 0 { insetMsg["top"] = top }
            if bottomInset != 0 { insetMsg["bottom"] = bottomInset }
            deliver(insetMsg)
        }
        defaultsObserver = defaultsObserver ?? NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.syncDisplay() }
        }
        if needsFullResync {
            needsFullResync = false
            if let onReloadReady {
                onReloadReady()
            } else if let latestBootstrap {
                deliver(latestBootstrap)
            }
        } else if let latestBootstrap {
            deliver(latestBootstrap)
        }
        armSwap()
        scrollIndicatorPolicy.markReady(now: CACurrentMediaTime())
        syncVerticalScrollIndicator()
        if !queuedMessages.isEmpty {
            let pending = queuedMessages
            queuedMessages.removeAll()
            for msg in pending {
                if (msg["type"] as? String) == "command", (msg["name"] as? String) == "focus" {
                    webView.becomeFirstResponder()
                }
                deliver(msg)
            }
        }
        lastVoiceDraftsSignature = nil
        pushVoiceDrafts()
    }

    private func syncDisplay() {
        let d = Self.display
        guard ready, d != sentDisplay else { return }
        sentDisplay = d
        deliver(["type": "display", "display": d])
    }

#if os(iOS)
    private func syncHardwareKeyboard(force: Bool = false) {
        let connected = HardwareKeyboard.isConnected
        guard force || connected != lastHardwareKeyboard else { return }
        lastHardwareKeyboard = connected
        guard ready else { return }
        deliver(["type": "hardwareKeyboard", "connected": connected])
    }

    /// How far a docked software keyboard (or a hardware keyboard's shortcut bar) reaches over
    /// `view`'s foot; 0 for a floating or split iPad keyboard, which the composer does not ride.
    static func dockedKeyboardOverlap(endFrame: CGRect, in view: UIView) -> CGFloat {
        guard endFrame.height > 1, let window = view.window else { return 0 }
        let kb = window.convert(endFrame, from: nil)
        guard kb.maxY >= window.bounds.maxY - 20, kb.width >= window.bounds.width * 0.6 else { return 0 }
        let bottom = view.convert(view.bounds, to: window).maxY
        return max(0, bottom - kb.minY)
    }

    // MARK: Interactive keyboard dismissal

    /// A drag on the transcript pulls a docked keyboard down under the finger (`.interactive`), and
    /// UIKit posts nothing until the finger lifts. For that stretch the composer follows the keyboard's
    /// placeholder view frame by frame; the notification on release animates the rest.
    private var keyboardTrack: CADisplayLink?
    private var keyboardTrackEnds: CFTimeInterval = .infinity
    private weak var keyboardPlaceholder: UIView?

    @objc private func transcriptPanned(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            guard let owner = webView.owner, owner.hostWebView === webView, owner.keyboardOverlap > 1,
                  keyboardTrack == nil else { return }
            keyboardTrackEnds = .infinity
            let link = CADisplayLink(target: self, selector: #selector(trackKeyboard))
            link.add(to: .main, forMode: .common)
            keyboardTrack = link
        case .changed:
            // UIKit moved the keyboard for this touch in the scroll view's own handler, just before.
            if keyboardTrack != nil { trackKeyboard() }
        case .ended, .cancelled, .failed:
            // The keyboard settles on its own if UIKit has no notification for it (it sprang back).
            if keyboardTrack != nil { keyboardTrackEnds = CACurrentMediaTime() + 0.8 }
        default:
            break
        }
    }

    private func stopKeyboardTrack() {
        keyboardTrack?.invalidate()
        keyboardTrack = nil
    }

    @objc private func trackKeyboard() {
        guard CACurrentMediaTime() < keyboardTrackEnds, let owner = webView.owner, owner.hostWebView === webView,
              let window = owner.window, let top = keyboardTop(in: window) else { return stopKeyboardTrack() }
        let overlap = max(0, owner.convert(owner.bounds, to: window).maxY - top)
        guard abs(overlap - owner.keyboardOverlap) > 0.5 else { return }
        owner.keyboardChanged(overlap: overlap, duration: 0, curveRaw: 7)
        syncComposerCovers(animated: nil)
    }

    /// The top of the keyboard as drawn this frame, from the placeholder this process keeps for the
    /// keyboard of another process (in the text effects window).
    private func keyboardTop(in window: UIWindow) -> CGFloat? {
        if keyboardPlaceholder?.window == nil {
            keyboardPlaceholder = nil
            let windows = window.windowScene?.windows ?? []
            search: for w in windows where w !== window {
                var stack: [UIView] = [w]
                while let v = stack.popLast() {
                    if String(describing: type(of: v)).contains("KeyboardPlaceholder") { keyboardPlaceholder = v; break search }
                    if stack.count < 400 { stack.append(contentsOf: v.subviews) }
                }
            }
        }
        guard let view = keyboardPlaceholder, let host = view.window, let parent = view.superview else { return nil }
        let shown = view.layer.presentation()?.frame ?? view.frame
        guard shown.height > 1 else { return nil }
        return window.convert(host.convert(parent.convert(shown, to: host), to: nil), from: nil).minY
    }

    private func handleKeyboardNotification(name: Notification.Name, endFrame: CGRect, duration: Double, curveRaw: UInt) {
        stopKeyboardTrack()
        let hiding = name == UIResponder.keyboardWillHideNotification
        lastKeyboardEndFrame = hiding ? .zero : endFrame
        guard let owner = webView.owner, owner.hostWebView === webView, owner.window != nil else { return }
        let overlap = hiding ? 0 : Self.dockedKeyboardOverlap(endFrame: endFrame, in: owner)
        // A full keyboard on screen means typing is on it; a connected keyboard's shortcut bar means not.
        if MotionProbe.enabled {
            MotionProbe.log("kb \(name.rawValue.replacingOccurrences(of: "UIKeyboard", with: "")) end=\(NSCoder.string(for: endFrame)) overlap=\(overlap)")
        }
        guard abs(overlap - owner.keyboardOverlap) > 0.5 else { return }
        let before = owner.composerCovers
        owner.keyboardChanged(overlap: overlap, duration: duration, curveRaw: curveRaw)
        keyboardMoved(from: before, to: owner.composerCovers, duration: duration, curveRaw: curveRaw)
        syncComposerCovers(animated: (duration, curveRaw), keyboardMoving: true)
        keyboardSettleMark &+= 1
        let mark = keyboardSettleMark
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, duration)) { [weak self] in
            guard let self, self.keyboardSettleMark == mark else { return }
            self.syncComposerCovers(animated: nil, settled: true)
        }
    }
#endif

    private func handleLayoutChange() {
        guard webView.window != nil else { return }
        if minTopClearance > 0 {
            updateEffectiveTopInset()
        }
#if os(iOS)
        // While a drag pulls the keyboard down, its place is the one tracked, not the last notification's.
        if keyboardTrack == nil, let owner = webView.owner, owner.hostWebView === webView {
            let overlap = lastKeyboardEndFrame.isEmpty ? 0 : Self.dockedKeyboardOverlap(endFrame: lastKeyboardEndFrame, in: owner)
            if abs(overlap - owner.keyboardOverlap) > 0.5 { owner.keyboardChanged(overlap: overlap, duration: 0, curveRaw: 7) }
        }
#endif
        syncComposerCovers(animated: nil)
    }

    fileprivate func didFinishNavigation() {
#if os(iOS)
        webView.suppressFormAccessoryBar()
#endif
    }

    fileprivate func handleJSMessage(_ body: [String: Any]) {
        guard let action = body["action"] as? String else { return }
        if action != "telemetry", action != "perf", action != "motionProbe" {
            Trace.log("from_web", ["action": action, "page": hostMode ?? "chat"])
        }
        switch action {
        case "ready":
            handleReady()
        case "arrived":
            guard let id = body["sessionId"] as? String, contentKey == "session:" + id else { return }
            endSwap()
            if body["loading"] as? Bool != true {
                presentedSession = id
                onTranscriptReady?()
                Perf.end("switch")
            }
        case "send":
            onInteraction?()
            let text = (body["text"] as? String) ?? ""
            let mode = (body["mode"] as? String) ?? "steer"
            let rawAtts = (body["attachments"] as? [[String: Any]]) ?? []
            onAction?(.send(text: text, mode: mode, attachments: Self.parseAttachments(rawAtts)))
        case "createSession":
            onInteraction?()
            let mode = (body["mode"] as? String) ?? "chat"
            let model = body["model"] as? String
            let text = (body["text"] as? String) ?? ""
            let rawAtts = (body["attachments"] as? [[String: Any]]) ?? []
            onAction?(.createSession(mode: mode, model: model, text: text, attachments: Self.parseAttachments(rawAtts)))
        case "stop":
            onInteraction?()
            onAction?(.stop)
        case "retry":
            onInteraction?()
            if let id = body["itemId"] as? String { onAction?(.retry(itemId: id)) }
        case "discard":
            onInteraction?()
            if let id = body["itemId"] as? String { onAction?(.discard(itemId: id)) }
        case "loadOlder":
            guard let id = body["sessionId"] as? String, contentKey == "session:" + id else { return }
            onAction?(.loadOlder)
        case "setModel":
            onInteraction?()
            if let m = body["model"] as? String { onAction?(.setModel(model: m)) }
        case "setMode":
            if let m = body["mode"] as? String { onAction?(.setMode(mode: m)) }
        case "openSession":
            if let sid = body["sessionId"] as? String { onAction?(.openSession(sessionId: sid)) }
        case "answer":
            onInteraction?()
            if let qid = body["questionId"] as? String, let payload = body["payload"] as? String {
                onAction?(.answer(questionId: qid, payload: payload))
            }
        case "openStep":
            onInteraction?()
            if let id = body["itemId"] as? String { onAction?(.openStep(itemId: id)) }
        case "openReasoning":
            onInteraction?()
            if let id = body["fromId"] as? String { onAction?(.openReasoning(fromId: id)) }
        case "openBoardMessage":
            onInteraction?()
            if let m = (body["message"] as? [String: Any]).flatMap(BoardMessage.init) { onAction?(.openBoardMessage(m)) }
        case "openMember":
            if let sid = body["sessionId"] as? String { onAction?(.openMember(sessionId: sid)) }
        case "openArtifact":
            onInteraction?()
            if let relPath = (body["relPath"] as? String) ?? (body["path"] as? String), !relPath.isEmpty {
                let sid = body["sessionId"] as? String
                let url = body["url"] as? String
                onAction?(.openArtifact(sessionId: sid, relPath: relPath, url: url))
            }
        case "openSwarmPane":
            onInteraction?()
            let target = body["target"] as? String
            let seq = body["seq"] as? Int
            let channel = body["channel"] as? String
            let focus = body["focus"] as? String
            onAction?(.openSwarmPane(target: target, seq: seq, channel: channel, focus: focus))
        case "openFileLink":
            onInteraction?()
            if let path = body["path"] as? String, !path.isEmpty {
                let lineStart = body["lineStart"] as? Int
                let lineEnd = body["lineEnd"] as? Int
                let href = body["href"] as? String
                onAction?(.openFileLink(path: path, lineStart: lineStart, lineEnd: lineEnd, href: href))
            }
        case "fileState":
            let viewKind = (body["viewKind"] as? String) ?? "code"
            let mode = (body["mode"] as? String) ?? "source"
            let canToggle = (body["canToggleMode"] as? Bool) ?? false
            let wrap = (body["wrap"] as? Bool) ?? true
            let headings = (body["headingCount"] as? Int) ?? 0
            let source = (body["source"] as? String) ?? ""
            onAction?(.fileState(viewKind: viewKind, mode: mode, canToggleMode: canToggle, wrap: wrap, headingCount: headings, source: source))
        case "loadFileChunk":
            let kind = (body["kind"] as? String) ?? "next"
            let offset = (body["offset"] as? Int) ?? 0
            let nextOffset = (body["nextOffset"] as? Int) ?? 0
            onAction?(.loadFileChunk(kind: kind, offset: offset, nextOffset: nextOffset))
        case "openArchiveMember":
            if let archivePath = body["archivePath"] as? String, !archivePath.isEmpty,
               let member = body["member"] as? String, !member.isEmpty {
                onAction?(.openArchiveMember(archivePath: archivePath, member: member))
            }
        case "pickPhotos":
            onInteraction?()
            onAction?(.pickPhotos)
        case "pickFiles":
            onInteraction?()
            onAction?(.pickFiles)
        case "previewImage":
            let urls = (body["urls"] as? [String]) ?? []
            let idx = (body["index"] as? Int) ?? 0
            if !urls.isEmpty { onAction?(.previewImage(urls: urls, index: idx)) }
        case "copyText":
            onInteraction?()
            if let text = body["text"] as? String { onAction?(.copyText(text: text)) }
        case "haptic":
#if os(iOS)
            // Swipe to quote crossing its threshold (app.js swipeMove).
            quoteHaptic.impactOccurred()
#endif
        case "showMarkdown":
            onInteraction?()
            if let text = body["text"] as? String { onAction?(.showMarkdown(text: text)) }
        case "retryLoad":
            onInteraction?()
            onAction?(.retryLoad)
        case "motionProbe":
            MotionProbe.log("page \(body["line"] as? String ?? "")")
        case "telemetry":
            if let events = body["events"] as? [[String: Any]] { Telemetry.shared.add(events) }
        case "perf":
            if let stats = body["stats"] as? [String: Any] { Perf.merge(web: stats) }
        case "selectionState":
            let canReply = (body["canReply"] as? Bool) ?? false
            webView.canReplySelection = canReply
            webView.selectionActions = ((body["actions"] as? [[String: Any]]) ?? []).compactMap {
                guard let id = $0["id"] as? String, let title = $0["title"] as? String else { return nil }
                return (id, title, ($0["icon"] as? String) ?? "")
            }
            if canReply { onInteraction?() }
        case "composerState":
            composer?.setPageState(Self.composerPageState(body))
        case "composerQuote":
            if let text = body["text"] as? String {
                composer?.insertQuote(text, focus: (body["focus"] as? Bool) ?? true, unique: (body["unique"] as? Bool) ?? false)
            }
        case "composerFiles":
            // Files dropped on the transcript (the page's drop ring); a drop on the panel is the composer's own.
            let files = ((body["files"] as? [[String: Any]]) ?? []).compactMap { d -> (Data, String, String)? in
                guard let b64 = d["data"] as? String, let data = Data(base64Encoded: b64) else { return nil }
                return (data, (d["name"] as? String) ?? "file", (d["mime"] as? String) ?? "application/octet-stream")
            }
            guard !files.isEmpty else { break }
            onInteraction?()
            Task { @MainActor [weak self] in
                var out: [Attachment] = []
                for (data, name, mime) in files.prefix(ImagePrep.maxAttachments) {
                    if let att = await ImagePrep.normalizeAsync(data: data, name: name, mime: mime) { out.append(att) }
                }
                self?.composer?.addFiles(out)
            }
        case "composerKey":
            // A key pressed while the page has the keyboard focus (the transcript was clicked).
            switch body["key"] as? String {
            case "enter": _ = composer?.handleUnfocusedEnter()
            case "escape": _ = composer?.handleEscape()
            case "queue": composer?.submit("queue")
            default: break
            }
        case "menu":
            onInteraction?()
            guard let rect = Self.rect(body), let menu = body["menu"] as? String else { break }
            NativeMenu.present(in: webView, rect: rect, title: body["title"] as? String, rows: NativeMenu.rows(body)) { [weak self] row in
                var payload: [String: Any] = ["menu": menu]
                if let index = row.id as? NSNumber { payload["index"] = index } else { payload["id"] = row.id ?? "" }
                self?.sendCommand("menuPick", payload: payload)
            }
        case "agentMenu":
            onInteraction?()
            guard let rect = Self.rect(body) else { break }
            onAction?(.openAgentMenu(sessionId: body["sessionId"] as? String, rect: rect, tab: body["tab"] as? String))
        default:
            break
        }
    }

#if os(iOS)
    private lazy var quoteHaptic = UIImpactFeedbackGenerator(style: .light) // design-lint: allow (swipe to quote, DESIGN.md)
#endif

    /// The chat as the page sees it, for the composer (`composerState` from app.js).
    static func composerPageState(_ body: [String: Any]) -> ComposerPageState {
        var state = ComposerPageState()
        state.canContinue = (body["canContinue"] as? Bool) ?? false
        state.stopping = (body["stopping"] as? Bool) ?? false
        state.history = (body["history"] as? [String]) ?? []
        state.homeActive = (body["homeActive"] as? Bool) ?? false
        state.below = body["below"] as? String
        if let p = body["progress"] as? [String: Any] {
            state.progress = .init(count: (p["count"] as? String) ?? "", expanded: (p["expanded"] as? Bool) ?? false,
                                   wide: (p["wide"] as? Bool) ?? false)
        }
        return state
    }

    private static func parseAttachments(_ raw: [[String: Any]]) -> [IncomingAttachment] {
        raw.map { d in
            IncomingAttachment(
                id: d["id"] as? String,
                name: (d["name"] as? String) ?? "image.jpg",
                mime: (d["mime"] as? String) ?? "application/octet-stream",
                dataBase64: (d["dataBase64"] as? String) ?? (d["data"] as? String)
            )
        }
    }

    // MARK: Serialization

    static func rewriteMediaURL(_ raw: String) -> String {
        if raw.hasPrefix("swarm://") || raw.hasPrefix("data:") { return raw }
        if raw.hasPrefix("/") { return "swarm://api" + raw }
        return "swarm://api/" + raw
    }

    static func serializeQuestion(_ q: Question) -> [String: Any] {
        func option(_ o: QuestionOption) -> [String: Any] {
            ["id": o.id ?? "", "name": o.name ?? "Option", "recommended": o.recommended ?? false]
        }
        return [
            "id": q.id,
            "title": q.title,
            "options": q.options.map(option),
            "questions": (q.questions ?? []).map { item -> [String: Any] in
                ["key": item.key, "title": item.title, "multi": item.multi ?? false,
                 "options": item.options.map(option), "other": item.other ?? NSNull()]
            },
        ]
    }

    /// Placeholder look for a newly created chat before `POST /v1/sessions` returns the adopted agent id.
    static var pendingLook: [String: Any] { ["pending": true] }

    /// The conversation's own avatar for the live area, with its state and pose in the members' terms
    /// (`badge.js` stateOf).
    static func serializeLook(_ look: Look, state: AgentState?) -> [String: Any] {
        let wire = (state ?? .idle).wire
        return ["shape": look.shape, "color": look.hex, "state": wire.state, "pose": wire.pose]
    }

    /// Interacted peers for a page. Their state comes from `states` (`AppModel.agentState`) and
    /// their marks come from `lookFor` (`AppModel.looks(of:)`) so page marks match native ones.
    static func serializePeers(_ peers: [PeerAgent], lookFor: (PeerAgent) -> Look, states: (PeerAgent) -> AgentState) -> [[String: Any]] {
        peers.map { serializePeer($0, look: lookFor($0), state: states($0)) }
    }

    static func serializePeer(_ p: PeerAgent, look: Look, state: AgentState) -> [String: Any] {
        var out: [String: Any] = [
            "id": p.id,
            "name": p.name,
            "label": p.label,
            "state": state.wire.state,
            "pose": state.wire.pose,
            "shape": look.shape,
            "color": look.hex,
        ]
        if p.isSubagent {
            out["kind"] = "subagent"
            if let parent = p.parent { out["parent"] = parent }
        }
        if look.hollow { out["hollow"] = true }
        if let brief = p.subtitle { out["brief"] = brief }
        if let conv = p.session { out["conversation"] = conv }
        if let activity = p.activity { out["activity"] = activity }
        if p.effectiveTs > 0 { out["updated"] = p.effectiveTs }
        return out
    }

    static func serializeArtifacts(_ artifacts: [ArtifactSummary]) -> [[String: Any]] {
        artifacts.map { a in
            var out: [String: Any] = [
                "id": a.id,
                "name": a.name,
                "relPath": a.relPath,
                "kind": a.kind,
                "userFacing": a.userFacing ?? true,
                "requestFeedback": a.requestFeedback ?? false,
                "approved": a.approved ?? false,
            ]
            if let s = a.summary { out["summary"] = s }
            if let u = a.updatedAt { out["updatedAt"] = u }
            if let m = a.mtime { out["mtime"] = m }
            if let url = a.versionedURL ?? a.url { out["url"] = Self.rewriteMediaURL(url) }
            return out
        }
    }

    static func serializeBackgroundTasks(_ tasks: [BackgroundTask]) -> [[String: Any]] {
        tasks.map { t in
            var out: [String: Any] = ["id": t.id, "title": t.title]
            if let k = t.kind { out["kind"] = k }
            if let s = t.since { out["since"] = s }
            if let sid = t.stepId { out["stepId"] = sid }
            if let c = t.conversation { out["conversation"] = c }
            return out
        }
    }

    static func serializeItem(_ item: Item) -> [String: Any] {
        let role: String
        switch item.kind {
        case "user": role = "user"
        case "agent", "commentary": role = "assistant"
        case "tool", "thought": role = "tool"
        default: role = "system"
        }

        let status: String
        if item.local == "failed" {
            status = "failed"
        } else if item.queued == true {
            status = "queued"
        } else if let local = item.local {
            status = local
        } else if let ts = item.tool?.status, !ts.isEmpty {
            status = ts
        } else if item.live == true {
            status = "sent"
        } else {
            status = "done"
        }

        let bodyText: String
        switch item.kind {
        case "inbox": bodyText = StepText.inbox(item.body)
        case "note": bodyText = StepText.note(item.body)
        default: bodyText = item.body
        }

        var out: [String: Any] = [
            "id": item.id,
            "ord": item.ord,
            "kind": item.kind,
            "role": role,
            "text": bodyText,
            "live": item.live ?? false,
            "queued": item.queued ?? false,
            "status": status,
        ]
        if let ts = item.ts { out["ts"] = ts }
        if let start = item.turnStart { out["turnStart"] = start }
        if let local = item.local { out["local"] = local }
        out.merge(item.sendPhaseFields) { _, new in new }
        if let sender = item.sender { out["sender"] = sender }
        if item.subagent == true { out["subagent"] = true }
        if let v = item.seq { out["seq"] = v }
        if let v = item.channel { out["channel"] = v }
        if let v = item.source { out["source"] = v }
        if item.brief == true { out["brief"] = true }
        if let v = item.cite, !v.isEmpty { out["cite"] = v }
        if let v = item.citeRef, !v.isEmpty { out["citeRef"] = v }
        if item.kind == "inbox", let v = item.title { out["postTitle"] = v }
        if let v = item.event, !v.isEmpty { out["event"] = v }
        if let v = item.meta { out["meta"] = v.anyObject }

        if item.isStep {
            out["title"] = StepText.line(item)
            out["detail"] = StepText.summary(item)
            out["icon"] = StepText.icon(item)
            out["waits"] = StepText.waits(item)
        }
        if let t = item.tool {
            if let m = t.member, !m.isEmpty { out["member"] = m }
            var toolDict: [String: Any] = ["running": t.running]
            if let v = t.name { toolDict["name"] = v }
            if let v = t.status { toolDict["status"] = v }
            if let v = t.verb { toolDict["verb"] = v }
            if let v = t.icon { toolDict["icon"] = v }
            if let v = t.summary { toolDict["summary"] = v }
            if let v = t.doing { toolDict["doing"] = v }
            if let v = t.done { toolDict["done"] = v }
            if let v = t.act { toolDict["act"] = v }
            if let v = t.detail { toolDict["detail"] = v }
            if let v = t.secs { toolDict["secs"] = v }
            if let v = t.member { toolDict["member"] = v }
            if let v = t.post { toolDict["post"] = v }
            // An answered ask_question renders its questions and answers in the transcript card.
            if t.name == "ask_question" {
                if let v = t.args { toolDict["args"] = v }
                if let v = t.output { toolDict["output"] = v }
            }
            if let posts = t.posts {
                toolDict["posts"] = posts.map { p -> [String: Any] in
                    var d: [String: Any] = ["text": p.text ?? "", "done": p.done ?? false]
                    if let v = p.seq { d["seq"] = v }
                    if let v = p.agent { d["agent"] = v }
                    return d
                }
            }
            if let art = t.artifact {
                var artDict: [String: Any] = [:]
                if let v = art.name { artDict["name"] = v }
                if let v = art.relPath { artDict["relPath"] = v }
                if let v = art.kind { artDict["kind"] = v }
                if let v = art.summary { artDict["summary"] = v }
                if let v = art.userFacing { artDict["userFacing"] = v }
                if let v = art.requestFeedback { artDict["requestFeedback"] = v }
                if let v = art.url { artDict["url"] = Self.rewriteMediaURL(v) }
                toolDict["artifact"] = artDict
            }
            if let msg = t.msg {
                toolDict["msg"] = msg.anyObject
            }
            out["tool"] = toolDict
        }
        if let atts = item.attachments, !atts.isEmpty {
            out["attachments"] = atts
        }
        if let media = item.media, !media.isEmpty {
            out["media"] = media.map { m -> [String: Any] in
                var md: [String: Any] = [
                    "id": m.id,
                    "name": m.name,
                    "mime": m.mime,
                    "url": Self.rewriteMediaURL(m.url),
                ]
                if let thumb = m.thumbUrl {
                    md["thumbUrl"] = Self.rewriteMediaURL(thumb)
                }
                // A known picture loads from the app's own cache by its hash, the server only once.
                if let key = m.key, !key.isEmpty, m.isImage, !m.url.hasPrefix("swarm://") {
                    let src = m.thumbUrl ?? m.url
                    var allowed = CharacterSet.urlQueryAllowed
                    allowed.remove(charactersIn: "&+=?#/")
                    md["thumbUrl"] = "swarm://media/\(key)?src=" + (src.addingPercentEncoding(withAllowedCharacters: allowed) ?? src)
                }
                if let w = m.w, let h = m.h, w > 0, h > 0 {
                    md["w"] = w
                    md["h"] = h
                }
                return md
            }
        }
        return out
    }

    /// A rect the page sends ({x, y, w, h} in page points), for anchoring a native menu.
    private static func rect(_ body: [String: Any]) -> CGRect? {
        guard let r = body["rect"] as? [String: Any],
              let x = (r["x"] as? NSNumber)?.doubleValue, let y = (r["y"] as? NSNumber)?.doubleValue,
              let w = (r["w"] as? NSNumber)?.doubleValue, let h = (r["h"] as? NSNumber)?.doubleValue,
              w > 0, h > 0 else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
    }

    // MARK: Private WebKit Liquid Glass switch (same as the remote host WebHost)

    /// Enables `-apple-visual-effect: -apple-system-glass-material` inside WKWebView.
    private static func enableSystemAppearance(_ preferences: WKPreferences) {
        let selector = NSSelectorFromString("_setUseSystemAppearance:")
        guard preferences.responds(to: selector) else { return }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(preferences.method(for: selector), to: Setter.self)(preferences, selector, true)
    }

    // MARK: Local bundle resource serving

    fileprivate static var webRoot: URL? {
        Bundle.main.url(forResource: "Web", withExtension: nil)
    }

    fileprivate func localAppResource(for url: URL) -> (Data, String)? {
        guard let root = Self.webRoot?.standardizedFileURL else { return nil }
        let relative = url.path.isEmpty || url.path == "/" ? "/index.html" : url.path
        let file = root.appendingPathComponent(relative).standardizedFileURL
        guard file.path.hasPrefix(root.path + "/") || file.path == root.path,
              let data = try? Data(contentsOf: file) else { return nil }
        return (data, ChatMediaCache.mimeFromPath(file.path))
    }
}

// MARK: - WebKit delegate bridge (breaks WKUserContentController retain cycle)

@MainActor
private final class Bridge: NSObject, WKURLSchemeHandler, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    weak var host: ChatWebHost?

#if os(iOS)
    func webView(_ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
                 completionHandler: @escaping @MainActor (UIContextMenuConfiguration?) -> Void) {
        guard let url = elementInfo.linkURL, let host else {
            completionHandler(nil)
            return
        }
        completionHandler(host.linkMenu(for: url))
    }
#endif
    private var loading = Set<ObjectIdentifier>()

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        switch url.host {
        case "app":
            let rawPath = url.path(percentEncoded: true)
            if rawPath.hasPrefix("/__api/") {
                var apiPath = String(rawPath.dropFirst("/__api".count))
                if let query = url.query(percentEncoded: true), !query.isEmpty { apiPath += "?" + query }
                serveAPI(apiPath, url: url, task: task)
                return
            }
            guard let (data, mime) = host?.localAppResource(for: url) else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                return
            }
            Self.reply(task, url: url, status: 200, mime: mime, data: data)

        case "draft":
            let id = String(url.path.dropFirst(url.path.hasPrefix("/") ? 1 : 0))
            guard !id.isEmpty, let draft = ChatMediaCache.shared.draft(id) else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                return
            }
            Self.reply(task, url: url, status: 200, mime: draft.mime, data: draft.data,
                       cacheControl: "private, max-age=3600")

        case "media":
            let key = String(url.path.dropFirst(url.path.hasPrefix("/") ? 1 : 0))
            if let hit = ChatMediaCache.shared.keyed(key) {
                Self.reply(task, url: url, status: 200, mime: hit.mime, data: hit.data,
                           cacheControl: "private, max-age=86400, immutable")
                return
            }
            let src = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "src" })?.value ?? ""
            guard !key.isEmpty, src.hasPrefix("/v1/"), let api = host?.apiProvider?() else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                return
            }
            let token = ObjectIdentifier(task as AnyObject)
            loading.insert(token)
            Task { @MainActor [weak self] in
                let fetched = await ChatMediaCache.shared.fetchRemote(apiPath: src, api: api)
                if let fetched { ChatMediaCache.shared.storeKeyed(fetched.data, mime: fetched.mime, key: key) }
                guard let self, self.loading.remove(token) != nil else { return }
                if let fetched {
                    Self.reply(task, url: url, status: 200, mime: fetched.mime, data: fetched.data,
                               cacheControl: "private, max-age=86400, immutable")
                } else {
                    Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                }
            }

        case "api":
            var apiPath = url.path(percentEncoded: true)
            if let query = url.query(percentEncoded: true), !query.isEmpty { apiPath += "?" + query }
            serveAPI(apiPath, url: url, task: task)

        default:
            task.didFailWithError(URLError(.unsupportedURL))
        }
    }

    private func serveAPI(_ apiPath: String, url: URL, task: any WKURLSchemeTask) {
        if task.request.httpMethod?.uppercased() == "OPTIONS" {
            Self.reply(task, url: url, status: 204, mime: "text/plain; charset=utf-8", data: Data())
            return
        }
        if apiPath.hasPrefix("/v1/agent-labels") {
            serveMentions(url: url, task: task)
            return
        }
        let cacheControl = (apiPath.contains("/brain/") || apiPath.contains("/frames/"))
            ? "private, max-age=3600"
            : "private, max-age=86400, immutable"
        if let hit = ChatMediaCache.shared.cachedRemote(for: apiPath) {
            Self.reply(task, url: url, status: 200, mime: hit.mime, data: hit.data,
                       cacheControl: cacheControl)
            return
        }
        fetchAPI(apiPath, url: url, cacheControl: cacheControl, task: task)
    }

    private func fetchAPI(_ apiPath: String, url: URL, cacheControl: String, task: any WKURLSchemeTask) {
        let key = ObjectIdentifier(task as AnyObject)
        loading.insert(key)
        guard let api = host?.apiProvider?() else {
            _ = loading.remove(key)
            Self.reply(task, url: url, status: 503, mime: "text/plain; charset=utf-8", data: Data("Unavailable".utf8))
            return
        }
        Task { @MainActor [weak self] in
            let fetched = await ChatMediaCache.shared.fetchRemote(apiPath: apiPath, api: api)
            guard let self, self.loading.remove(key) != nil else { return }
            if let fetched {
                Self.reply(task, url: url, status: 200, mime: fetched.mime, data: fetched.data,
                           cacheControl: cacheControl)
            } else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
            }
        }
    }

    private func serveMentions(url: URL, task: any WKURLSchemeTask) {
        let key = ObjectIdentifier(task as AnyObject)
        guard let provider = host?.mentionProvider else {
            Self.reply(task, url: url, status: 503, mime: "text/plain; charset=utf-8", data: Data("Unavailable".utf8))
            return
        }
        loading.insert(key)
        Task { @MainActor [weak self] in
            let data = await provider()
            guard let self, self.loading.remove(key) != nil else { return }
            Self.reply(task, url: url, status: 200, mime: "application/json; charset=utf-8", data: data, cacheControl: "no-store")
        }
    }

    private static func reply(_ task: any WKURLSchemeTask, url: URL, status: Int, mime: String, data: Data,
                              cacheControl: String? = nil) {
        var headers: [String: String] = [
            "Content-Type": mime,
            "Content-Length": "\(data.count)",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, OPTIONS",
        ]
        if let cacheControl { headers["Cache-Control"] = cacheControl }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        _ = loading.remove(ObjectIdentifier(task as AnyObject))
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        host?.handleJSMessage(body)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        host?.didFinishNavigation()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        host?.handleProcessTerminated()
    }

    /// Only allow our main-frame `swarm://app/index.html` load (including `?mode=artifact`),
    /// allow sandboxed subframe loads (`about:srcdoc` / `about:blank` / `data:` for `<agent-embed>`),
    /// and hand `http(s)://` links to `Nav.openWeb` (built-in viewer or system browser, `LinkRoute`).
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        if action.targetFrame?.isMainFrame == false {
            if url.scheme == "about" || url.scheme == "data" {
                decisionHandler(.allow)
                return
            }
            if url.scheme == "swarm", (url.host == "api" || url.host == "app"), action.navigationType != .linkActivated {
                decisionHandler(.allow)
                return
            }
            if url.scheme == "http" || url.scheme == "https", action.navigationType == .linkActivated {
                if action.modifierFlags.contains(.command) || host?.onAction == nil {
                    PlatformApp.open(url)
                } else {
                    host?.onAction?(.openLink(url: url))
                }
            }
            decisionHandler(.cancel)
            return
        }
        if url.scheme == "swarm" {
            let allowed = action.targetFrame?.isMainFrame == true
                && action.navigationType != .linkActivated
                && url.host == "app"
                && url.path == "/index.html"
            decisionHandler(allowed ? .allow : .cancel)
            return
        }
        if url.scheme == "http" || url.scheme == "https" {
            // A link goes to `Nav.openWeb`, which picks the viewer or the browser; ⌘-click, the browser.
            if action.modifierFlags.contains(.command) || host?.onAction == nil {
                PlatformApp.open(url)
            } else {
                host?.onAction?(.openLink(url: url))
            }
        }
        decisionHandler(.cancel)
    }
}

// MARK: - ArtifactWebHost

/// Reusable WebKit host loading `swarm://app/index.html?mode=artifact` for Markdown artifacts
/// (Mermaid, Carousel, Alerts, tables) and standalone HTML Generative UI with live theme sync.
@MainActor
final class ArtifactWebHost {
    let inner: ChatWebHost

    init() {
        inner = ChatWebHost(initialURL: "swarm://app/index.html?mode=artifact", mode: "artifact")
    }

    var webView: SwarmWebView { inner.webView }

    var apiProvider: (() -> API)? {
        get { inner.apiProvider }
        set { inner.apiProvider = newValue }
    }

    var onAction: ((WebAction) -> Void)? {
        get { inner.onAction }
        set { inner.onAction = newValue }
    }

    func setInsets(top: Double, bottom: Double) {
        inner.topInset = top
        inner.bottomInset = bottom
    }

    func setTheme(_ theme: String) {
        inner.setTheme(theme)
    }

    func setArtifact(sessionId: String, artifact: ArtifactSummary, content: String?, theme: String) {
        inner.setArtifact(sessionId: sessionId, artifact: artifact, content: content, theme: theme)
    }

    func setFile(_ payload: [String: Any], swapKey: String, theme: String) {
        inner.setFile(payload, swapKey: swapKey, theme: theme)
    }

    func fileCommand(_ command: String, extra: [String: Any] = [:]) {
        inner.fileCommand(command, extra: extra)
    }
}

struct ArtifactWebView: View {
    let host: ArtifactWebHost

    var body: some View {
        ChatWebView(host: host.inner)
    }
}

// MARK: - SwiftUI host wrapper

/// Per-mount container view that adopts a shared `WKWebView` and its native composer. Two containers
/// can be on screen with the same web view at once (Home and a chat cross-fading in the root of the
/// detail stack, both on `nav.rootHost`). Only the last one SwiftUI created or updated owns it
/// (`webView.owner`); the other leaves it alone. Build 48 let both re-adopt it from `layoutSubviews`,
/// and each move re-laid out the other: the main thread spun forever and iOS killed the app whenever
/// a chat was opened from Home.
///
/// The web view always fills the container: the keyboard never resizes the page. The composer is a
/// UIKit view over it, held above the keyboard in the keyboard's own animation (`keyboardChanged`),
/// and the page only hears how much of its foot the composer covers (`ChatWebHost.composerCovers`).
#if os(iOS)
/// Ends editing in the composer when the page is tapped, as a tap outside a web field did. Watched at
/// `UIWindow.sendEvent` (`Trace.input`), outside WebKit's gesture recognizers, which keep a recognizer
/// on the web view from seeing a tap; the page still gets the tap (links, folds, buttons).
@MainActor
enum TranscriptTap {
    private static var start: (point: CGPoint, time: TimeInterval)?

    static func handle(_ event: UIEvent, in window: UIWindow) {
        guard event.type == .touches, let touches = event.allTouches, touches.count == 1,
              let touch = touches.first, touch.type == .direct else { start = nil; return }
        switch touch.phase {
        case .began:
            start = (touch.location(in: window), touch.timestamp)
        case .ended:
            defer { start = nil }
            guard let start, touch.timestamp - start.time < 0.5 else { return }
            let p = touch.location(in: window)
            guard hypot(p.x - start.point.x, p.y - start.point.y) < 10 else { return }
            // The page, or its container while the page is still faded out before its first paint.
            var view = touch.view
            var composer: ComposerView?
            while let v = view {
                if v is ComposerView { return }
                if let web = v as? SwarmWebView { composer = web.composer; break }
                if let host = v as? HostContainerView { composer = host.hostWebView?.composer; break }
                view = v.superview
            }
            guard let composer, composer.isEditing else { return }
            if MotionProbe.enabled { MotionProbe.log("transcript tap") }
            composer.blur()
        case .cancelled:
            start = nil
        default:
            break
        }
    }
}
#endif

#if os(iOS)
final class HostContainerView: UIView {
    weak var hostWebView: SwarmWebView?
    private weak var composer: ComposerView?
    private var composerConstraints: [NSLayoutConstraint] = []
    private var composerHeight: NSLayoutConstraint?
    private var composerBottom: NSLayoutConstraint?
    /// The docked software keyboard's overlap with this container's foot (0 when it is down).
    private(set) var keyboardOverlap: CGFloat = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// SwiftUI made or updated this container: it owns the web view from now on.
    func claim(_ webView: SwarmWebView) {
        hostWebView = webView
        webView.owner = self
        adopt()
    }

    /// Lets go of the web view; a container still showing it takes it back on its next layout.
    func release() {
        if hostWebView?.owner === self { hostWebView?.owner = nil }
        hostWebView = nil
    }

    private func adopt(notifyIfChanged: Bool = false) {
        guard window != nil, let webView = hostWebView else { return }
        if webView.owner == nil { webView.owner = self }
        guard webView.owner === self else { return }
        var target = bounds
        target.size.height += footGap
        // Skip zero-width/zero-height transient mounts (e.g. `didMoveToWindow` before
        // `layoutSubviews`) so WebKit/UIKit never lays out `_UIScrollViewScrollIndicator` at x = 0
        //.
        guard ScrollIndicatorPolicy.canAdoptFrame(target) else { return }
        var adopted = false
        let frameChanged = webView.frame != target
        if webView.superview !== self || frameChanged {
            Trace.log("web_frame", ["from": webView.frame, "to": target, "adopt": webView.superview !== self,
                                    "safe": safeAreaInsets, "animating": UIView.inheritedAnimationDuration > 0])
        }
        // Layout often runs inside someone else's animation (a navigation push, the keyboard, a
        // SwiftUI transaction). The page must not ride it from its last container's frame.
        UIView.performWithoutAnimation {
            if webView.superview !== self {
                // Leaving the window hierarchy resigns first responder, and the composer is often
                // focused just before SwiftUI moves the shared page into the screen that asked for it
                // (New Chat: Home's `onAppear` focuses, then Home's container takes the page). Keep it.
                let hadFocus = webView.composer?.isEditing == true
                webView.removeFromSuperview()
                webView.translatesAutoresizingMaskIntoConstraints = true
                webView.autoresizingMask = []
                webView.frame = target
                insertSubview(webView, at: 0)
                adoptComposer(webView.composer)
                // The page went to another screen (a chat switch, New Chat): the cursor stays in
                // the composer but the software keyboard goes down, as WebKit's focus did.
                if hadFocus { webView.composer?.focus(quiet: true) }
                adopted = true
                MotionProbe.shared.watch(webView)
            } else if frameChanged {
                webView.frame = target
            }
            if adopted || frameChanged, webView.scrollView.verticalScrollIndicatorInsets != .zero {
                webView.scrollView.verticalScrollIndicatorInsets = .zero
            }
        }
        webView.onAttachToWindow?()
        if adopted || frameChanged {
            webView.onBoundsChange?(target.size)
        }
        if adopted || notifyIfChanged {
            webView.onLayoutChange?()
        }
    }

    private func adoptComposer(_ next: ComposerView?) {
        NSLayoutConstraint.deactivate(composerConstraints)
        composerConstraints = []
        composer = next
        guard let next else { return }
        // The composer moves between containers with its page (Home, then a chat). Its height
        // constraint involves only the composer, so leaving the last container does not remove it:
        // two heights fought and the composer kept the old one, its panel cut off at the foot.
        NSLayoutConstraint.deactivate(next.hostConstraints)
        next.removeFromSuperview()
        next.translatesAutoresizingMaskIntoConstraints = false
        addSubview(next)
        let height = next.heightAnchor.constraint(equalToConstant: composerTargetHeight)
        let bottom = next.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -max(0, keyboardOverlap))
        composerConstraints = [
            next.leadingAnchor.constraint(equalTo: leadingAnchor),
            next.trailingAnchor.constraint(equalTo: trailingAnchor),
            bottom,
            height,
        ]
        composerHeight = height
        composerBottom = bottom
        next.hostConstraints = composerConstraints
        NSLayoutConstraint.activate(composerConstraints)
        MotionProbe.shared.keyboardDock = next
        next.keyboardUp = keyboardOverlap > 1
        layoutIfNeeded()
    }

    private var composerTargetHeight: CGFloat {
        guard let composer, !composer.isHidden else { return 0 }
        return composer.contentHeight + composer.bottomPadding(safeBottom: window?.safeAreaInsets.bottom ?? safeAreaInsets.bottom)
    }

    /// How much of the page's foot the composer covers, with the keyboard under it: what the page keeps
    /// its transcript clear of. Worked out from the keyboard's frame rather than read off the composer,
    /// whose place moves inside the keyboard's own animation.
    var composerCovers: CGFloat {
        guard let composer, !composer.isHidden else { return 0 }
        return composerTargetHeight + keyboardCovers
    }

    /// How much of the page's foot the docked keyboard covers.
    var keyboardCovers: CGFloat { keyboardOverlap > 1 ? keyboardOverlap + footGap : 0 }

    /// On iPhone SwiftUI takes the home indicator's strip off this container while a keyboard is up
    /// (874 to 840 pt, at once, as the keyboard starts to rise). The page keeps reaching the window's
    /// foot: a web view 34 pt shorter cut its pinned end short of the bottom, so the chat no longer
    /// counted as pinned and stayed behind the rising composer.
    private var footGap: CGFloat {
        guard Idiom.isPhone, let window else { return 0 }
        let gap = window.bounds.maxY - convert(bounds, to: window).maxY
        return gap > 0.5 && gap <= window.safeAreaInsets.bottom + 0.5 ? gap : 0
    }

    private var keyboardAnimationSeq = 0
    private var keyboardAnimating = false

    /// The composer's height changed (a line more, a recording, an error). Interactive draft growth/shrink
    /// eases smoothly with a spring; session switches and keyboard transitions stay immediate or use the keyboard curve.
    func composerChanged(animated: Bool = false) {
        let h = composerTargetHeight
        guard let composerHeight, abs(composerHeight.constant - h) > 0.25 else { return }
        if animated, !keyboardAnimating, window != nil, !UIAccessibility.isReduceMotionEnabled {
            composerHeight.constant = h
            Motion.springAnimate(duration: 0.28, damping: 0.88) {
                self.layoutIfNeeded()
            }
            return
        }
        UIView.performWithoutAnimation {
            composerHeight.constant = h
            layoutIfNeeded()
        }
    }

    /// The keyboard is coming up, going down or changing height: the composer rides on top of it in
    /// the keyboard's own animation. (`keyboardLayoutGuide` reports no keyboard in this app's
    /// windows, so the keyboard's frame comes from its notifications.)
    func keyboardChanged(overlap: CGFloat, duration: Double, curveRaw: UInt) {
        keyboardOverlap = overlap
        guard let composer else { return }
        let apply = {
            composer.keyboardUp = overlap > 1
            self.composerBottom?.constant = -max(0, overlap)
            self.composerHeight?.constant = self.composerTargetHeight
            self.layoutIfNeeded()
        }
        if duration > 0.01, window != nil {
            keyboardAnimationSeq &+= 1
            let seq = keyboardAnimationSeq
            keyboardAnimating = true
            UIView.animate(withDuration: duration, delay: 0, // design-lint: allow (the keyboard's own timing)
                           options: UIView.AnimationOptions(rawValue: curveRaw << 16).union([.beginFromCurrentState, .allowUserInteraction]),
                           animations: apply) { _ in
                if self.keyboardAnimationSeq == seq { self.keyboardAnimating = false }
            }
        } else {
            UIView.performWithoutAnimation(apply)
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        adopt(notifyIfChanged: true)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        adopt(notifyIfChanged: false)
        // The composer's height follows its content in every pass, whoever changed it.
        if let composerHeight, abs(composerHeight.constant - composerTargetHeight) > 0.25 {
            composerHeight.constant = composerTargetHeight
        }
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        composerChanged()
        adopt(notifyIfChanged: true)
    }
}

struct ChatWebView: UIViewRepresentable {
    let host: ChatWebHost

    func makeUIView(context: Context) -> HostContainerView {
        let container = HostContainerView()
        container.claim(host.webView)
        return container
    }

    func updateUIView(_ uiView: HostContainerView, context: Context) {
        if uiView.hostWebView !== host.webView || host.webView.owner == nil { uiView.claim(host.webView) }
    }

    static func dismantleUIView(_ uiView: HostContainerView, coordinator: ()) {
        // Never remove `host.webView` if a newer container has already adopted it.
        uiView.release()
    }
}
#endif
