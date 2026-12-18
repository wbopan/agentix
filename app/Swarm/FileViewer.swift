import AVFoundation
import AVKit
import QuickLook
import SwiftUI
import UIKit

// Unified file viewer opened from `file:///…#L14-L18` links (right pane on iPad/Mac, drawer page
// on iPhone):
// - Markdown, Code, CSV/TSV, JSON/JSONL, Diff, Directories, Archives -> shared `ArtifactWebHost`
//   (`index.html?mode=artifact`, `setFile` / `fileCommand`), reusing SwarmMarkdown + KaTeX + Mermaid.
// - Images -> native `ZoomableImageView` with copy/share.
// - Audio & Video -> native `AVPlayerViewController` streaming via `/v1/fs` with HTTP Range support.
// - Office / iWork / RTF / EPUB -> native `QLPreviewController` (embedded on iOS/iPadOS, modal sheet on Mac).
// - Other binaries -> metadata card + system Share.

struct FileRef: Hashable, Codable, Sendable {
    var path: String
    var lineStart: Int?
    var lineEnd: Int?
    /// The machine the file is on (the linking agent's, or named in a `machine:/path` link); nil lets swarmd look.
    var machine: String? = nil
    /// When true, opens HTML/SVG/PDF as syntax-highlighted source instead of a WebTab page.
    var forceSource: Bool = false

    var name: String {
        let trimmed = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
        let base = (trimmed as NSString).lastPathComponent
        return base.isEmpty ? trimmed : base
    }

    var ext: String { (name as NSString).pathExtension.lowercased() }

    /// HTML, PDF and SVG open as a web page (through `/__fs/open`) unless line anchors or `forceSource` ask for source.
    var isPage: Bool {
        !forceSource && lines == nil && path.hasPrefix("/") && ["html", "htm", "pdf", "svg"].contains(ext)
    }

    /// A picture UIImage decodes, shown fitted to the pane.
    var isImage: Bool {
        ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "avif"].contains(ext)
    }

    /// Audio or video played natively with AVKit.
    var isMedia: Bool {
        ["mp4", "mov", "m4v", "webm", "mp3", "m4a", "wav", "aac", "flac"].contains(ext)
    }

    /// Office / iWork / rich documents previewed natively with QuickLook.
    var isQuickLook: Bool {
        ["docx", "xlsx", "pptx", "doc", "xls", "ppt", "pages", "numbers", "key", "rtf", "epub", "usdz"].contains(ext)
    }

    /// Compressed archives inspected read-only via `/v1/archive`.
    var isArchive: Bool {
        let low = name.lowercased()
        return low.hasSuffix(".zip") || low.hasSuffix(".tar") || low.hasSuffix(".tar.gz")
            || low.hasSuffix(".tgz") || low.hasSuffix(".tar.bz2") || low.hasSuffix(".tbz2")
            || low.hasSuffix(".tar.xz") || low.hasSuffix(".txz")
    }

    /// Best SF Symbol for the file capsule based on extension.
    var symbolName: String {
        if path.hasSuffix("/") { return "folder" }
        if isImage { return "photo" }
        if isMedia { return ["mp3", "m4a", "wav", "aac", "flac"].contains(ext) ? "waveform" : "play.rectangle" }
        if isQuickLook { return "doc.richtext" }
        if isArchive { return "doc.zipper" }
        switch ext {
        case "md", "markdown", "mdx": return "doc.richtext"
        case "csv", "tsv": return "tablecells"
        case "json", "jsonc", "jsonl", "ndjson": return "curlybraces"
        case "diff", "patch": return "plus.forwardslash.minus"
        case "html", "htm", "svg": return "chevron.left.forwardslash.chevron.right"
        default: return "doc.text"
        }
    }

    /// The runner path serving the file's bytes as they are.
    var rawPath: String {
        "/v1/fs" + (path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path)
            + (machine.flatMap { $0.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) }.map { "?machine=\($0)" } ?? "")
    }

    /// `machine:/abs/path` (a link that names its machine, as the web layer passes it) split into machine and path.
    static func split(_ raw: String) -> (machine: String?, path: String) {
        if let m = raw.wholeMatch(of: /([A-Za-z0-9][\w.-]*):(\/.*)/) { return (String(m.1), String(m.2)) }
        return (nil, raw)
    }

    /// The linked lines as a range, start and end in order; nil when the link names none.
    var lines: ClosedRange<Int>? {
        guard let s = lineStart, s > 0 else { return nil }
        let e = max(s, lineEnd ?? s)
        return s...e
    }

    var lineLabel: String? {
        guard let lines else { return nil }
        return lines.count == 1 ? "L\(lines.lowerBound)" : "L\(lines.lowerBound)-\(lines.upperBound)"
    }

    /// `path:14-18`, the form editors and agents understand.
    var reference: String {
        guard let lines else { return path }
        return lines.count == 1 ? "\(path):\(lines.lowerBound)" : "\(path):\(lines.lowerBound)-\(lines.upperBound)"
    }

    enum CodingKeys: String, CodingKey {
        case path, lineStart, lineEnd, machine, forceSource
    }

    init(path: String, lineStart: Int? = nil, lineEnd: Int? = nil, machine: String? = nil, forceSource: Bool = false) {
        self.path = path
        self.lineStart = lineStart
        self.lineEnd = lineEnd
        self.machine = machine
        self.forceSource = forceSource
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = try c.decode(String.self, forKey: .path)
        lineStart = try c.decodeIfPresent(Int.self, forKey: .lineStart)
        lineEnd = try c.decodeIfPresent(Int.self, forKey: .lineEnd)
        machine = try c.decodeIfPresent(String.self, forKey: .machine)
        forceSource = try c.decodeIfPresent(Bool.self, forKey: .forceSource) ?? false
    }
}

struct FileEntry: Decodable, Sendable, Hashable {
    let name: String
    let path: String
    let isDir: Bool
    let size: Int
    let modified: String?
    let mime: String?

    enum CodingKeys: String, CodingKey {
        case name, path, size, modified, mime
        case isDir = "is_dir"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        path = try c.decode(String.self, forKey: .path)
        isDir = try c.decodeIfPresent(Bool.self, forKey: .isDir) ?? false
        size = try c.decodeIfPresent(Int.self, forKey: .size) ?? 0
        modified = try c.decodeIfPresent(String.self, forKey: .modified)
        mime = try c.decodeIfPresent(String.self, forKey: .mime)
    }

    func toDict() -> [String: Any] {
        var d: [String: Any] = ["name": name, "path": path, "is_dir": isDir, "size": size]
        if let modified { d["modified"] = modified }
        if let mime { d["mime"] = mime }
        return d
    }
}

struct LocalFile: Decodable, Sendable {
    let path: String
    let name: String
    let size: Int
    let truncated: Bool
    let text: String
    var binary: Bool? = nil
    var isDir: Bool? = nil
    var archive: Bool? = nil
    var entries: [FileEntry]? = nil
    var entriesTruncated: Bool? = nil
    var offset: Int? = nil
    var nextOffset: Int? = nil
    var hasPrev: Bool? = nil
    var hasMore: Bool? = nil
    var lineStart: Int? = nil
    var source: String? = nil
    var modified: String? = nil
    var mime: String? = nil

    enum CodingKeys: String, CodingKey {
        case path, name, size, truncated, text, binary, archive, entries, offset, source, modified, mime
        case isDir = "is_dir"
        case entriesTruncated = "entries_truncated"
        case nextOffset = "next_offset"
        case hasPrev = "has_prev"
        case hasMore = "has_more"
        case lineStart = "line_start"
    }
}

struct ArchiveResponse: Decodable, Sendable {
    let path: String
    let name: String
    let size: Int
    var archive: Bool? = nil
    var archivePath: String? = nil
    var member: String? = nil
    var mime: String? = nil
    var binary: Bool? = nil
    var truncated: Bool? = nil
    var text: String? = nil
    var entries: [FileEntry]? = nil
    var entriesTruncated: Bool? = nil

    enum CodingKeys: String, CodingKey {
        case path, name, size, archive, member, mime, binary, truncated, text, entries
        case archivePath = "archive_path"
        case entriesTruncated = "entries_truncated"
    }
}

// MARK: - Shared File Viewer State (connects FileViewerView <-> FileCapsule & Quick Action Button)

@Observable @MainActor
final class FileViewerController {
    var viewKind: String = "code"
    var mode: String = "preview"
    var canToggleMode: Bool = false
    var wrap: Bool = true
    var headingCount: Int = 0
    var sourceTag: String = ""
    var isDir: Bool = false
    var activeMember: String? = nil
    var copyableText: String? = nil
    var copyableImage: UIImage? = nil
    var shareLoading: Bool = false

    @ObservationIgnored var onCommand: ((String) -> Void)?
    @ObservationIgnored var onShare: (() -> Void)?
    @ObservationIgnored var onReload: (() -> Void)?
    @ObservationIgnored var onBackToArchive: (() -> Void)?

    func reset(for ref: FileRef) {
        if ref.isImage { viewKind = "image" }
        else if ref.isMedia { viewKind = "media" }
        else if ref.isQuickLook { viewKind = "quicklook" }
        else if ref.isArchive { viewKind = "archive" }
        else { viewKind = "code" }
        mode = ref.lines != nil || ref.forceSource ? "source" : "preview"
        canToggleMode = false
        headingCount = 0
        sourceTag = ""
        isDir = false
        activeMember = nil
        copyableText = nil
        copyableImage = nil
    }

    var supportsSearch: Bool {
        ["markdown", "csv", "json", "jsonl", "diff", "code", "directory", "archive"].contains(viewKind)
    }

    var showsWrapToggle: Bool {
        mode == "source" || viewKind == "code"
    }

    var showsOutline: Bool {
        viewKind == "markdown" && headingCount >= 2
    }

    var quickActionSymbol: String {
        if canToggleMode {
            if mode == "source" {
                switch viewKind {
                case "csv": return "tablecells"
                case "json", "jsonl": return "list.bullet.indent"
                case "diff": return "plus.forwardslash.minus"
                default: return "doc.richtext"
                }
            }
            return "chevron.left.forwardslash.chevron.right"
        }
        if supportsSearch { return "magnifyingglass" }
        return "square.and.arrow.up"
    }

    var quickActionLabel: String {
        if canToggleMode {
            return mode == "source" ? "Preview" : "View Source"
        }
        if supportsSearch { return "Find in File" }
        return "Share"
    }

    var quickActionActive: Bool {
        canToggleMode && mode == "source"
    }

    func triggerQuickAction() {
        if canToggleMode {
            onCommand?("toggleMode")
        } else if supportsSearch {
            onCommand?("find")
        } else {
            onShare?()
        }
    }
}

// MARK: - Main File Viewer

struct FileViewerView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.colorScheme) private var colorScheme

    let ref: FileRef
    var scopeID: String = ""
    var topPadding: CGFloat = 0
    var minTopClearance: CGFloat = 0
    var reloadTrigger: Int = 0
    var controller: FileViewerController? = nil

    @State private var hostOwnerID = UUID()
    @State private var loadedFile: LocalFile?
    @State private var loadedArchive: ArchiveResponse?
    @State private var activeMember: String?
    @State private var binarySize: Int?
    @State private var loadError: String?
    @State private var isLoading = false
    @State private var previewImages: PreviewRequest?
    @State private var shareItemURL: URL?

    private var host: ArtifactWebHost { nav.artifactHost }
    private var themeName: String { colorScheme == .dark ? "dark" : "light" }

    var body: some View {
        Group {
            if ref.isImage {
                FileImageView(ref: ref, topPadding: topPadding, reloadTrigger: reloadTrigger, controller: controller, onShareURL: presentShare)
            } else if ref.isMedia {
                FileMediaView(ref: ref, topPadding: topPadding, reloadTrigger: reloadTrigger, controller: controller, onShareURL: presentShare)
            } else if ref.isQuickLook {
                FileQuickLookView(ref: ref, topPadding: topPadding, reloadTrigger: reloadTrigger, controller: controller, onShareURL: presentShare)
            } else if let binarySize {
                FileBinaryView(ref: ref, size: binarySize, topPadding: topPadding, controller: controller)
            } else {
                documentBody
            }
        }
        .sheet(item: $previewImages) { req in
            MediaPreviewSheet(urls: req.urls, initialIndex: req.index)
                .environment(model)
                .sheetSize()
        }
        .sheet(item: shareSheetBinding) { item in
            ActivityShareSheet(url: item.url)
        }
    }

    private var shareSheetBinding: Binding<ShareURLItem?> {
        Binding(
            get: { shareItemURL.map(ShareURLItem.init) },
            set: { if $0 == nil { shareItemURL = nil } }
        )
    }

    private var documentBody: some View {
        ZStack(alignment: .bottom) {
            ArtifactWebView(host: host)
                .background(Color.paper)
                .overlay {
                    if isLoading && loadedFile == nil && loadedArchive == nil {
                        WaitSpinner()
                    } else if let loadError, loadedFile == nil && loadedArchive == nil {
                        VStack(spacing: 12) {
                            ContentUnavailableView("Couldn't open file", systemImage: "doc.text", description: Text(loadError))
                            Button("Retry") { Task { await load(force: true) } }
                                .buttonStyle(.glass)
                        }
                        .padding(24)
                        .padding(.top, topPadding)
                    }
                }

            LinearGradient(
                colors: [Color.paper.opacity(0), Color.paper.opacity(0.92), Color.paper],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: 32)
            .allowsHitTesting(false)
            .ignoresSafeArea(.container, edges: .bottom)
        }
        .background(Color.paper)
        .onAppear {
            host.inner.claimOwner(hostOwnerID)
            bindHost()
            applyHostInsets()
            host.setTheme(themeName)
            nav.syncPaneHostVisibility()
            wireController()
        }
        .onDisappear {
            nav.loadedArtifactHost?.inner.releaseOwner(hostOwnerID, hide: true)
        }
        .onChange(of: colorScheme) { _, _ in host.setTheme(themeName) }
        .onChange(of: topPadding) { _, _ in applyHostInsets() }
        .onChange(of: minTopClearance) { _, _ in applyHostInsets() }
        .onChange(of: ref.lines) { _, range in
            guard let range, loadedFile != nil else { return }
            host.fileCommand("jumpLines", extra: ["lineStart": range.lowerBound, "lineEnd": range.upperBound])
        }
        .task(id: "\(ref.path)|\(ref.machine ?? "")|\(ref.forceSource)|\(reloadTrigger)") {
            controller?.reset(for: ref)
            activeMember = nil
            await load(force: reloadTrigger > 0)
        }
    }

    private func wireController() {
        guard let controller else { return }
        controller.onCommand = { [weak host] cmd in
            host?.fileCommand(cmd)
        }
        controller.onShare = {
            Task { await prepareAndShare() }
        }
        controller.onBackToArchive = {
            activeMember = nil
            controller.activeMember = nil
            Task { await loadArchiveListing() }
        }
    }

    private func applyHostInsets() {
        host.inner.minTopClearance = Double(minTopClearance)
        host.setInsets(top: minTopClearance > 0 ? 0 : Double(topPadding), bottom: 28)
    }

    private func bindHost() {
        host.apiProvider = { [model] in model.api }
        host.onAction = { action in
            switch action {
            case .previewImage(let urls, let index):
                previewImages = PreviewRequest(urls: urls, index: index)
            case .openLink(let url):
                nav.openWeb(url, in: scopeID.isEmpty ? nav.active : scopeID)
            case .openArtifact(let sid, let targetPath, _):
                nav.openArtifact(targetPath, in: sid?.isEmpty == false ? sid! : (nav.active ?? scopeID))
            case .openFileLink(let path, let lineStart, let lineEnd, _):
                nav.openFile(FileRef(path: path, lineStart: lineStart, lineEnd: lineEnd, machine: ref.machine), in: scopeID.isEmpty ? nav.active : scopeID)
            case .copyText(let text):
                UIPasteboard.general.string = text
            case .fileState(let viewKind, let mode, let canToggle, let wrap, let headings, let source):
                controller?.viewKind = viewKind
                controller?.mode = mode
                controller?.canToggleMode = canToggle
                controller?.wrap = wrap
                controller?.headingCount = headings
                controller?.sourceTag = source
            case .loadFileChunk(let kind, let offset, let nextOffset):
                Task { await loadChunk(kind: kind, offset: offset, nextOffset: nextOffset) }
            case .openArchiveMember(let archivePath, let member):
                Task { await loadArchiveMember(archivePath: archivePath, member: member) }
            default:
                break
            }
        }
    }

    private func load(force: Bool) async {
        if isLoading && !force { return }
        isLoading = true
        loadError = nil
        binarySize = nil
        bindHost()
        wireController()

        if ref.isArchive {
            await loadArchiveListing()
            isLoading = false
            return
        }

        do {
            let file = try await model.api.localFile(ref.path, machine: ref.machine)
            if file.archive == true {
                await loadArchiveListing()
                isLoading = false
                return
            }
            if file.binary == true {
                binarySize = file.size
                loadedFile = nil
                controller?.viewKind = "binary"
                controller?.canToggleMode = false
                isLoading = false
                return
            }
            loadedFile = file
            loadedArchive = nil
            controller?.isDir = file.isDir == true
            controller?.copyableText = file.isDir == true ? nil : file.text
            pushFileToHost(file)
        } catch {
            loadError = error.localizedDescription
            loadedFile = nil
        }
        isLoading = false
    }

    private func loadChunk(kind: String, offset: Int, nextOffset: Int) async {
        let step = 2 * 1024 * 1024
        var reqOffset = 0
        var reqTail = false
        switch kind {
        case "prev": reqOffset = max(0, offset - step)
        case "start": reqOffset = 0
        case "next": reqOffset = nextOffset
        case "tail": reqTail = true
        default: reqOffset = nextOffset
        }
        isLoading = true
        do {
            let file = try await model.api.localFile(ref.path, machine: ref.machine, offset: reqOffset, tail: reqTail)
            loadedFile = file
            controller?.copyableText = file.text
            pushFileToHost(file, swapSuffix: "chunk:\(reqOffset):\(reqTail)")
        } catch {
            loadError = error.localizedDescription
        }
        isLoading = false
    }

    private func loadArchiveListing() async {
        do {
            let res = try await model.api.archiveInfo(ref.path, machine: ref.machine)
            loadedArchive = res
            loadedFile = nil
            controller?.viewKind = "archive"
            controller?.activeMember = nil
            controller?.copyableText = nil
            var payload: [String: Any] = [
                "path": res.path,
                "name": res.name,
                "size": res.size,
                "archive": true,
                "entries": (res.entries ?? []).map { $0.toDict() },
                "entriesTruncated": res.entriesTruncated == true,
            ]
            if let machine = ref.machine { payload["machine"] = machine }
            applyHostInsets()
            host.setFile(payload, swapKey: "\(res.path)#archive", theme: themeName)
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func loadArchiveMember(archivePath: String, member: String) async {
        isLoading = true
        do {
            let res = try await model.api.archiveInfo(archivePath, machine: ref.machine, member: member)
            if res.binary == true {
                binarySize = res.size
                isLoading = false
                return
            }
            activeMember = member
            controller?.activeMember = member
            controller?.copyableText = res.text
            var payload: [String: Any] = [
                "path": res.path,
                "name": res.name,
                "size": res.size,
                "text": res.text ?? "",
                "archive": true,
                "member": member,
                "truncated": res.truncated == true,
            ]
            if let machine = ref.machine { payload["machine"] = machine }
            applyHostInsets()
            host.setFile(payload, swapKey: "\(archivePath)!\(member)", theme: themeName)
        } catch {
            loadError = error.localizedDescription
        }
        isLoading = false
    }

    private func pushFileToHost(_ file: LocalFile, swapSuffix: String = "") {
        var payload: [String: Any] = [
            "path": file.path,
            "name": file.name,
            "size": file.size,
            "text": file.text,
            "truncated": file.truncated,
            "isDir": file.isDir == true,
            "hasPrev": file.hasPrev == true,
            "hasMore": file.hasMore == true,
            "offset": file.offset ?? 0,
            "nextOffset": file.nextOffset ?? file.size,
        ]
        if let lineStart = file.lineStart { payload["lineStartOffset"] = lineStart }
        if let source = file.source { payload["source"] = source }
        if let machine = ref.machine { payload["machine"] = machine }
        if let entries = file.entries {
            payload["entries"] = entries.map { $0.toDict() }
            payload["entriesTruncated"] = file.entriesTruncated == true
        }
        if let lines = ref.lines {
            payload["lineStart"] = lines.lowerBound
            payload["lineEnd"] = lines.upperBound
        }
        if ref.forceSource { payload["preferSource"] = true }
        applyHostInsets()
        host.setFile(payload, swapKey: "\(file.path)|\(swapSuffix)|\(ref.forceSource)", theme: themeName)
    }

    private func prepareAndShare() async {
        controller?.shareLoading = true
        defer { controller?.shareLoading = false }
        do {
            let url: URL
            if let text = loadedFile?.text, loadedFile?.truncated == false, loadedFile?.isDir != true {
                url = try writeTempFile(name: ref.name, data: Data(text.utf8))
            } else {
                let data = try await model.api.data(ref.rawPath, timeout: 180)
                url = try writeTempFile(name: ref.name, data: data)
            }
            presentShare(url)
        } catch {
            // Silently ignore canceled/failed share preparation.
        }
    }

    private func presentShare(_ url: URL) {
        shareItemURL = url
    }
}

private func writeTempFile(name: String, data: Data) throws -> URL {
    let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("files", isDirectory: true)
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let safeName = name.isEmpty ? "file" : name
    let url = dir.appendingPathComponent(safeName)
    try data.write(to: url, options: .atomic)
    return url
}

private struct ShareURLItem: Identifiable {
    let id = UUID()
    let url: URL
}

private struct ActivityShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

// MARK: - Image View

/// An image file, fitted to the pane on the paper background; pinch, double-tap or trackpad to zoom.
private struct FileImageView: View {
    @Environment(AppModel.self) private var model
    let ref: FileRef
    var topPadding: CGFloat
    var reloadTrigger: Int
    var controller: FileViewerController?
    var onShareURL: (URL) -> Void

    @State private var image: UIImage?
    @State private var rawData: Data?
    @State private var error: String?

    var body: some View {
        ZStack {
            Color.paper
            if let image {
                ZoomableImageView(image: image)
                    .padding(.top, topPadding)
                    .transition(.arrive)
            } else if let error {
                VStack(spacing: 10) {
                    Text("Couldn't open image")
                        .font(.headline)
                    Text(error)
                        .font(.subheadline)
                        .foregroundStyle(Color.ink2)
                        .multilineTextAlignment(.center)
                    Button("Retry") { Task { await load() } }
                        .buttonStyle(.bordered)
                }
                .padding(32)
            } else {
                WaitSpinner()
            }
        }
        .animation(Motion.arrive, value: image == nil)
        .onAppear { wireController() }
        .task(id: ref.path) { image = nil; rawData = nil; await load() }
        .onChange(of: reloadTrigger) { _, _ in Task { await load() } }
    }

    private func wireController() {
        controller?.viewKind = "image"
        controller?.canToggleMode = false
        controller?.onShare = {
            if let rawData, let url = try? writeTempFile(name: ref.name, data: rawData) {
                onShareURL(url)
            }
        }
    }

    private func load() async {
        error = nil
        wireController()
        do {
            let data = try await model.api.data(ref.rawPath, timeout: 120)
            let decoded = await Task.detached(priority: .userInitiated) {
                UIImage(data: data)?.preparingForDisplay()
            }.value
            guard let decoded else { throw CocoaError(.fileReadCorruptFile) }
            rawData = data
            image = decoded
            controller?.copyableImage = decoded
        } catch {
            if image == nil { self.error = error.localizedDescription }
        }
    }
}

// MARK: - Native Audio / Video Player (AVKit)

private struct FileMediaView: View {
    @Environment(AppModel.self) private var model
    let ref: FileRef
    var topPadding: CGFloat
    var reloadTrigger: Int
    var controller: FileViewerController?
    var onShareURL: (URL) -> Void

    @State private var player: AVPlayer?
    @State private var localURL: URL?
    @State private var error: String?

    var body: some View {
        ZStack {
            Color.paper
            if let player {
                AVPlayerHostView(player: player)
                    .padding(.top, topPadding)
                    .ignoresSafeArea(.container, edges: .bottom)
                    .transition(.arrive)
            } else if let error {
                VStack(spacing: 12) {
                    ContentUnavailableView("Couldn't play media", systemImage: ref.symbolName, description: Text(error))
                    Button("Retry") { Task { await load() } }
                        .buttonStyle(.glass)
                }
                .padding(32)
            } else {
                WaitSpinner()
            }
        }
        .animation(Motion.arrive, value: player == nil)
        .onDisappear { player?.pause() }
        .task(id: "\(ref.path)|\(reloadTrigger)") { await load() }
    }

    private func load() async {
        player?.pause()
        player = nil
        error = nil
        controller?.viewKind = "media"
        controller?.canToggleMode = false
        controller?.onShare = {
            Task {
                if let localURL {
                    onShareURL(localURL)
                } else if let data = try? await model.api.data(ref.rawPath, timeout: 240),
                          let url = try? writeTempFile(name: ref.name, data: data) {
                    localURL = url
                    onShareURL(url)
                }
            }
        }

        // Prefer direct HTTP Range streaming with Authorization header; fall back to local cache if unavailable.
        if let req = model.api.rawResourceRequest(ref.rawPath) {
            let asset = AVURLAsset(url: req.url, options: ["AVURLAssetHTTPHeaderFieldsKey": req.headers])
            if (try? await asset.load(.isPlayable)) == true {
                let item = AVPlayerItem(asset: asset)
                player = AVPlayer(playerItem: item)
                return
            }
        }
        do {
            let data = try await model.api.data(ref.rawPath, timeout: 240)
            let url = try writeTempFile(name: ref.name, data: data)
            localURL = url
            player = AVPlayer(url: url)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct AVPlayerHostView: UIViewControllerRepresentable {
    let player: AVPlayer

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let vc = AVPlayerViewController()
        vc.player = player
        vc.allowsPictureInPicturePlayback = true
        return vc
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {
        if uiViewController.player !== player {
            uiViewController.player = player
        }
    }
}

// MARK: - Native QuickLook Preview (Office / iWork / RTF / EPUB)

private struct FileQuickLookView: View {
    @Environment(AppModel.self) private var model
    let ref: FileRef
    var topPadding: CGFloat
    var reloadTrigger: Int
    var controller: FileViewerController?
    var onShareURL: (URL) -> Void

    @State private var localURL: URL?
    @State private var fileSize: Int = 0
    @State private var error: String?
    @State private var showModalPreview = false

    var body: some View {
        ZStack {
            Color.paper
            if let localURL {
#if targetEnvironment(macCatalyst)
                VStack(spacing: 14) {
                    Image(systemName: ref.symbolName)
                        .font(.system(size: 40, weight: .light))
                        .foregroundStyle(Color.accentColor)
                    Text(ref.name)
                        .font(.headline)
                        .multilineTextAlignment(.center)
                    if fileSize > 0 {
                        Text(ByteCountFormatter.string(fromByteCount: Int64(fileSize), countStyle: .file))
                            .font(.subheadline)
                            .foregroundStyle(Color.ink2)
                    }
                    HStack(spacing: 10) {
                        Button {
                            showModalPreview = true
                        } label: {
                            Label("Quick Look", systemImage: "eye")
                        }
                        .buttonStyle(.borderedProminent)

                        ShareLink(item: localURL) {
                            Label("Share", systemImage: "square.and.arrow.up")
                        }
                        .buttonStyle(.bordered)
                    }
                }
                .padding(32)
                .padding(.top, topPadding)
                .sheet(isPresented: $showModalPreview) {
                    QuickLookHostView(url: localURL)
                        .sheetSize()
                }
#else
                QuickLookHostView(url: localURL)
                    .padding(.top, topPadding)
                    .ignoresSafeArea(.container, edges: .bottom)
                    .transition(.arrive)
#endif
            } else if let error {
                VStack(spacing: 12) {
                    ContentUnavailableView("Couldn't preview file", systemImage: ref.symbolName, description: Text(error))
                    Button("Retry") { Task { await load() } }
                        .buttonStyle(.glass)
                }
                .padding(32)
            } else {
                WaitSpinner()
            }
        }
        .animation(Motion.arrive, value: localURL == nil)
        .task(id: "\(ref.path)|\(reloadTrigger)") { await load() }
    }

    private func load() async {
        localURL = nil
        error = nil
        controller?.viewKind = "quicklook"
        controller?.canToggleMode = false
        controller?.onShare = {
            if let localURL { onShareURL(localURL) }
        }
        do {
            let data = try await model.api.data(ref.rawPath, timeout: 180)
            fileSize = data.count
            localURL = try writeTempFile(name: ref.name, data: data)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct QuickLookHostView: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: QLPreviewController, context: Context) {
        if context.coordinator.url != url {
            context.coordinator.url = url
            uiViewController.reloadData()
        }
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            url as NSURL
        }
    }
}

// MARK: - Binary Fallback View

/// A binary file the app can't preview directly: its name and size, and the file itself to share
/// or open in another app once fetched.
private struct FileBinaryView: View {
    @Environment(AppModel.self) private var model
    let ref: FileRef
    let size: Int
    var topPadding: CGFloat
    var controller: FileViewerController? = nil

    @State private var local: URL?
    @State private var error: String?

    private static let shareMax = 200 * 1024 * 1024

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: ref.symbolName)
                .font(.system(size: 36, weight: .light))
                .foregroundStyle(Color.ink2)
            Text(ref.name)
                .font(.headline)
                .multilineTextAlignment(.center)
            Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                .font(.subheadline)
                .foregroundStyle(Color.ink2)
            Text("No preview")
                .font(.subheadline)
                .foregroundStyle(Color.ink2)
            if let local {
                ShareLink(item: local) {
                    Label("Share", systemImage: "square.and.arrow.up")
                }
                .buttonStyle(.bordered)
            } else if let error {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
            } else if size <= Self.shareMax {
                WaitSpinner()
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.top, topPadding)
        .background(Color.paper)
        .task(id: ref.path) { await fetch() }
    }

    private func fetch() async {
        guard size <= Self.shareMax else { return }
        do {
            let data = try await model.api.data(ref.rawPath, timeout: 300)
            local = try writeTempFile(name: ref.name, data: data)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

// MARK: - Top Bar Chrome (FileCapsule & Single Quick Action Button)

/// The title capsule above a file: icon, name, optional line anchor, and a system menu with
/// Find, Outline, Wrap Lines, Copy Path, Copy Content/Image, Share, and Reload.
struct FileCapsule: View {
    let ref: FileRef
    var height: CGFloat = PaneSafariBar.circleSize
    var fontSize: CGFloat = 13
    var controller: FileViewerController? = nil
    var onReload: () -> Void = {}

    private var displayTitle: String {
        if let member = controller?.activeMember, !member.isEmpty {
            return (member as NSString).lastPathComponent
        }
        return ref.name
    }

    private var displaySymbol: String {
        if controller?.isDir == true { return "folder" }
        return ref.symbolName
    }

    var body: some View {
        Menu {
            if let controller {
                if controller.activeMember != nil {
                    Button {
                        controller.onBackToArchive?()
                    } label: {
                        Label("Back to Archive", systemImage: "chevron.left")
                    }
                    Divider()
                }
                if controller.supportsSearch {
                    Button {
                        controller.onCommand?("find")
                    } label: {
                        Label("Find in File", systemImage: "magnifyingglass")
                    }
                }
                if controller.showsOutline {
                    Button {
                        controller.onCommand?("toc")
                    } label: {
                        Label("Outline", systemImage: "list.bullet.indent")
                    }
                }
                if controller.showsWrapToggle {
                    Button {
                        controller.onCommand?("toggleWrap")
                    } label: {
                        Label("Wrap Lines", systemImage: controller.wrap ? "checkmark" : "text.alignleft")
                    }
                }
                if controller.supportsSearch || controller.showsOutline || controller.showsWrapToggle {
                    Divider()
                }
            }

            Button {
                UIPasteboard.general.string = ref.reference
            } label: {
                Label("Copy Path", systemImage: "doc.on.doc")
            }

            if let text = controller?.copyableText, !text.isEmpty {
                Button {
                    UIPasteboard.general.string = text
                } label: {
                    Label("Copy Content", systemImage: "doc.on.clipboard")
                }
            } else if let image = controller?.copyableImage {
                Button {
                    UIPasteboard.general.image = image
                } label: {
                    Label("Copy Image", systemImage: "photo.on.rectangle")
                }
            }

            if let onShare = controller?.onShare, controller?.isDir != true {
                Button(action: onShare) {
                    Label("Share", systemImage: "square.and.arrow.up")
                }
            }

            Divider()

            Button(action: onReload) {
                Label("Reload", systemImage: "arrow.clockwise")
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: displaySymbol)
                    .font(.system(size: fontSize - 0.5, weight: .medium))
                    .foregroundStyle(Color.accentColor)
                Text(displayTitle)
                    .font(.system(size: fontSize, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let label = ref.lineLabel {
                    Text(label)
                        .font(.system(size: fontSize - 2, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.accentSoft, in: .capsule)
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: fontSize - 2.5, weight: .semibold))
                    .foregroundStyle(Color.ink2)
            }
            .padding(.leading, 13)
            .padding(.trailing, 11)
            .frame(height: height)
            .glassControl(.capsule)
        }
        .modifier(QuietMenu())
        .menuOrder(.fixed)
        .accessibilityLabel(displayTitle)
    }
}

/// Single high-frequency round glass action button beside `FileCapsule`:
/// toggles Preview <-> Source for dual-view files, opens Find for code/diff/folders, or Shares media.
struct FileQuickActionButton: View {
    let controller: FileViewerController
    var size: CGFloat = PaneSafariBar.circleSize
    var iconSize: CGFloat = PaneSafariBar.iconSize
    var titlebarInteractive: Bool = false

    var body: some View {
        Button {
            controller.triggerQuickAction()
        } label: {
            Group {
                if controller.shareLoading {
                    NativeSpinner(size: iconSize)
                } else {
                    Image(systemName: controller.quickActionSymbol)
                        .font(.system(size: iconSize, weight: .semibold))
                        .foregroundStyle(controller.quickActionActive ? Color.accentColor : Color.primary)
                }
            }
            .frame(width: size, height: size)
            .glassControl(.circle)
        }
        .buttonStyle(.plain)
        .macBarAction(active: titlebarInteractive, help: controller.quickActionLabel) {
            controller.triggerQuickAction()
        }
        .macTitlebarInteractive(active: titlebarInteractive)
        .help(controller.quickActionLabel)
        .accessibilityLabel(controller.quickActionLabel)
    }
}

/// iPhone: the file as a page in the right drawer, with back on the left, `FileCapsule` centered,
/// and the single high-frequency `FileQuickActionButton` on the right.
struct PhoneFilePage: View {
    @Environment(Nav.self) private var nav
    let ref: FileRef
    let scopeID: String?
    let windowTopInset: CGFloat

    @State private var reloadTrigger = 0
    @State private var controller = FileViewerController()

    var body: some View {
        let isNativeMedia = ref.isImage || ref.isMedia || ref.isQuickLook
        ZStack(alignment: .top) {
            FileViewerView(
                ref: ref,
                scopeID: scopeID ?? "",
                topPadding: isNativeMedia ? (MembersView.topBarHeight + 4) : (MembersView.topBarHeight + 6),
                minTopClearance: isNativeMedia ? 0 : (windowTopInset + MembersView.topBarHeight + 6),
                reloadTrigger: reloadTrigger,
                controller: controller
            )
            .ignoresSafeArea(.container, edges: isNativeMedia ? [.bottom] : [.top, .bottom])

            TopEdgeBlur(depth: MembersView.topBarBlurDepth)

            HStack(spacing: 8) {
                Button {
                    nav.phoneBack()
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                        .foregroundStyle(.primary)
                        .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                        .glassControl(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Back")

                Spacer(minLength: 0)

                FileCapsule(
                    ref: ref,
                    height: PaneSafariBar.circleSize,
                    fontSize: 15,
                    controller: controller,
                    onReload: { reloadTrigger += 1 }
                )

                Spacer(minLength: 0)

                FileQuickActionButton(
                    controller: controller,
                    size: PaneSafariBar.circleSize,
                    iconSize: PaneSafariBar.iconSize
                )
            }
            .padding(.horizontal, MembersView.topBarHorizontalPad)
            .padding(.top, MembersView.topBarTopPad)
            .padding(.bottom, MembersView.topBarBottomPad)
        }
        .background(Color.paper)
    }
}
