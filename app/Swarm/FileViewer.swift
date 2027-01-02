import AgentixCore
import AVFoundation
import AVKit
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
import QuickLookUI
#else
import QuickLook
import UIKit
#endif

// Unified file viewer opened from `file:///…#L14-L18` links (right pane on iPad/Mac, drawer page
// on iPhone):
// - Markdown, Code, CSV/TSV, JSON/JSONL, Diff, Directories, Archives -> shared `ArtifactWebHost`
//   (`index.html?mode=artifact`, `setFile` / `fileCommand`), reusing SwarmMarkdown + KaTeX + Mermaid.
// - Images -> native `ZoomableImageView` with copy/share.
// - Audio & Video -> native `AVPlayerViewController` streaming via `/v1/fs` with HTTP Range support.
// - Office / iWork / RTF / EPUB -> native Quick Look, embedded (`QLPreviewController` on iOS,
//   `QLPreviewView` on the Mac).
// - Other binaries -> metadata card + system Share.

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
    var copyableImage: PlatformImage? = nil
    var shareLoading: Bool = false
    var capturingRegion: Bool = false
    var pdfFinder: DocumentFind?

    @ObservationIgnored var onCommand: ((String) -> Void)?
    @ObservationIgnored var onShare: (() -> Void)?
    @ObservationIgnored var onReload: (() -> Void)?
    @ObservationIgnored var onBackToArchive: (() -> Void)?
    @ObservationIgnored var makeDragProvider: (() -> NSItemProvider?)?

    func reset(for ref: FileRef) {
        if ref.isImage { viewKind = "image" }
        else if ref.isPDF { viewKind = "pdf" }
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
        capturingRegion = false
        pdfFinder = nil
        onCommand = nil
        onShare = nil
        onReload = nil
        onBackToArchive = nil
        makeDragProvider = nil
    }

    func clearCallbacks() {
        capturingRegion = false
        pdfFinder = nil
        onCommand = nil
        onShare = nil
        onReload = nil
        onBackToArchive = nil
        makeDragProvider = nil
    }

    var supportsRegionCapture: Bool {
        viewKind == "image" || viewKind == "pdf"
    }

    var supportsSearch: Bool {
        pdfFinder != nil || ["markdown", "csv", "json", "jsonl", "diff", "code", "directory", "archive"].contains(viewKind)
    }

    var showsWrapToggle: Bool {
        mode == "source" || viewKind == "code"
    }

    var showsOutline: Bool {
        viewKind == "markdown" && headingCount >= 2
    }

    var quickActionSymbol: String {
        if supportsRegionCapture {
            return capturingRegion ? "xmark" : "viewfinder"
        }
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
        if supportsRegionCapture {
            return capturingRegion ? "Cancel Selection" : "Select Region"
        }
        if canToggleMode {
            return mode == "source" ? "Preview" : "View Source"
        }
        if supportsSearch { return "Find in File" }
        return "Share"
    }

    var quickActionActive: Bool {
        (canToggleMode && mode == "source") || (supportsRegionCapture && capturingRegion)
    }

    func triggerQuickAction() {
        if supportsRegionCapture {
            withAnimation(Motion.quick) { capturingRegion.toggle() }
        } else if canToggleMode {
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
    var overlayTopInset: CGFloat = 0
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
    /// Matches `documentBody.task(id:)` so changing only `#L` line anchors preserves bound callbacks.
    private var fileIdentityKey: String { "\(ref.path)|\(ref.machine ?? "")|\(ref.forceSource)" }

    var body: some View {
        Group {
            if ref.isImage {
                FileImageView(ref: ref, topPadding: topPadding, reloadTrigger: reloadTrigger, controller: controller, onShareURL: presentShare)
            } else if ref.isPDF {
                FilePDFView(
                    ref: ref,
                    topPadding: topPadding,
                    overlayTopInset: overlayTopInset,
                    reloadTrigger: reloadTrigger,
                    controller: controller,
                    onShareURL: presentShare
                )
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
        .onChange(of: fileIdentityKey, initial: true) { _, _ in
            controller?.reset(for: ref)
            activeMember = nil
            nav.activeFileBack = nil
            nav.activeFileBackTitle = nil
            nav.activeFileCapturingRegion = false
        }
        .onChange(of: controller?.capturingRegion ?? false, initial: true) { _, capturing in
            nav.activeFileCapturingRegion = capturing
        }
        .onDisappear {
            nav.activeFileCapturingRegion = false
            nav.activeFileBack = nil
            nav.activeFileBackTitle = nil
            controller?.clearCallbacks()
        }
        .modifier(MediaPreviewPresentation(
            request: $previewImages,
            nav: nav,
            model: model,
            onAnnotateRegion: { req, ann, att in
                guard let draftID = req.draftID else { return false }
                return nav.deliverPreviewAnnotation(ann, attachment: att, expectedDraftID: draftID)
            }
        ))
#if os(macOS)
        .background(SharePicker(item: shareSheetBinding))
#else
        .sheet(item: shareSheetBinding) { item in
            ActivityShareSheet(url: item.url)
        }
#endif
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
                .modifier(FindOverlay(host: host.inner, identity: fileIdentityKey))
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
            activeMember = nil
            nav.activeFileBack = nil
            nav.activeFileBackTitle = nil
        }
        .onChange(of: colorScheme) { _, _ in host.setTheme(themeName) }
        .onChange(of: topPadding) { _, _ in applyHostInsets() }
        .onChange(of: minTopClearance) { _, _ in applyHostInsets() }
        .onChange(of: nav.split) { _, _ in applyHostInsets() }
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
        let dragRef = ref
        let appModel = model
        let asyncFileDrag: () -> NSItemProvider? = { [weak controller] in
            if controller?.isDir == true { return nil }
            return FileDragProvider.asyncProvider(name: dragRef.name, fallbackType: .data) {
                try? await appModel.api.data(dragRef.rawPath, timeout: 120)
            }
        }
        controller.makeDragProvider = asyncFileDrag
        controller.onBackToArchive = {
            activeMember = nil
            controller.activeMember = nil
            controller.makeDragProvider = asyncFileDrag
            nav.activeFileBack = nil
            nav.activeFileBackTitle = nil
            Task { await loadArchiveListing() }
        }
        if activeMember != nil {
            nav.activeFileBack = { [weak controller] in
                guard let controller, controller.activeMember != nil else { return false }
                controller.onBackToArchive?()
                return true
            }
            nav.activeFileBackTitle = ref.name
        } else {
            nav.activeFileBack = nil
            nav.activeFileBackTitle = nil
        }
    }

    private func applyHostInsets() {
#if os(macOS)
        host.inner.suppressTopFade = true
#else
        host.inner.suppressTopFade = nav.split
        host.inner.topEdgeEffectMode = nav.split ? .hard : .hidden
#endif
        host.inner.minTopClearance = Double(minTopClearance)
        host.setInsets(top: minTopClearance > 0 ? 0 : Double(topPadding), bottom: 28)
    }

    private func bindHost() {
        host.apiProvider = { [model] in model.api }
        host.onAnnotateText = { [nav] annotation in
            nav.deliverPreviewAnnotation(annotation)
        }
        host.onAction = { action in
            switch action {
            case .openSession(let sid), .openMember(let sid):
                nav.open(sid)
            case .previewImage(let urls, let index, let sourceRect):
                previewImages = PreviewRequest(urls: urls, index: index, draftID: nav.previewTargetDraftID(), sourceRect: sourceRect)
            case .openLink(let url):
                nav.openWeb(url, in: scopeID.isEmpty ? nav.active : scopeID)
            case .openArtifact(let sid, let targetPath, _):
                nav.openArtifact(targetPath, in: sid?.isEmpty == false ? sid! : (nav.active ?? scopeID))
            case .openFileLink(let path, let lineStart, let lineEnd, _):
                nav.openFile(FileRef(path: path, lineStart: lineStart, lineEnd: lineEnd, machine: ref.machine), in: scopeID.isEmpty ? nav.active : scopeID)
            case .copyText(let text):
                Pasteboard.string = text
            case .annotateText(let annotation):
                _ = nav.deliverPreviewAnnotation(annotation)
            case .unfocusedEnter:
                _ = nav.handleUnfocusedEnter(model: model, from: host.inner.webView)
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
            let memberName = (member as NSString).lastPathComponent
            if res.truncated != true, let text = res.text, let data = text.data(using: .utf8), !data.isEmpty {
                controller?.makeDragProvider = {
                    FileDragProvider.provider(forData: data, name: memberName, fallbackType: .plainText)
                }
            } else {
                controller?.makeDragProvider = nil
            }
            nav.activeFileBack = { [weak controller] in
                guard let controller, controller.activeMember != nil else { return false }
                controller.onBackToArchive?()
                return true
            }
            nav.activeFileBackTitle = ref.name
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
        if file.isDir == true {
            controller?.makeDragProvider = nil
        } else if !file.truncated, let data = file.text.data(using: .utf8), !data.isEmpty {
            let fileName = file.name.isEmpty ? ref.name : file.name
            controller?.makeDragProvider = {
                FileDragProvider.provider(forData: data, name: fileName, fallbackType: .plainText)
            }
        } else {
            let dragRef = ref
            let appModel = model
            controller?.makeDragProvider = {
                FileDragProvider.asyncProvider(name: dragRef.name, fallbackType: .data) {
                    try? await appModel.api.data(dragRef.rawPath, timeout: 120)
                }
            }
        }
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

#if os(macOS)
/// The Mac's share menu for a file, shown from the view it is attached to when `item` is set.
private struct SharePicker: NSViewRepresentable {
    @Binding var item: ShareURLItem?

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        guard let url = item?.url else { return }
        DispatchQueue.main.async {
            item = nil
            NSSharingServicePicker(items: [url]).show(relativeTo: view.bounds, of: view, preferredEdge: .minY)
        }
    }
}
#else
private struct ActivityShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
#endif

// MARK: - Image View

/// An image file, fitted to the pane on the paper background; pinch, double-tap or trackpad to zoom.
private struct FileImageView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let ref: FileRef
    var topPadding: CGFloat
    var reloadTrigger: Int
    var controller: FileViewerController?
    var onShareURL: (URL) -> Void

    @State private var image: PlatformImage?
    @State private var rawBox = RawFileBox()
    @State private var loadedIdentity = ""
    @State private var error: String?
    @State private var retryCount = 0
    @State private var viewportTracker = ImageViewportTracker()
    @State private var viewportVersion = 0
    @State private var liveDragRect: CGRect?
    @State private var pendingBox: (rect: CGRect, containerSize: CGSize)?
    @State private var pinnedRegions: [PinnedRegionMark] = []

    private var capturingRegion: Bool {
        controller?.capturingRegion == true
    }

    var body: some View {
        ZStack {
            Color.paper
            if let image {
                ZStack {
                    zoomableImage(image)
                    if !pinnedRegions.isEmpty {
                        PinnedRegionsOverlay(
                            pins: pinnedRegions,
                            viewportVersion: viewportVersion,
                            resolveRect: { pin, _ in
                                viewportTracker.mapNormalizedImageToViewRect?(pin.normalizedRect)
                            }
                        )
                    }
                    if let live = liveDragRect {
                        SpotlightBoxLayer(rect: live)
                            .allowsHitTesting(false)
                    }
                    if let pending = pendingBox {
                        ZStack {
                            SpotlightBoxLayer(rect: pending.rect)
                                .allowsHitTesting(false)
                            Color.hitFill
                                .contentShape(Rectangle())
                                .onTapGesture {
                                    withAnimation(Motion.quick) { pendingBox = nil }
                                }
                            FloatingRegionNoteBar(
                                anchorRect: pending.rect,
                                containerSize: pending.containerSize,
                                onCommit: { note in
                                    commitRegion(pending.rect, in: pending.containerSize, image: image, note: note)
                                },
                                onCancel: {
                                    withAnimation(Motion.quick) { pendingBox = nil }
                                }
                            )
                        }
                        .transition(.spatialPop(scale: 0.95, anchor: .top, reduceMotion: reduceMotion))
                    }
                    if capturingRegion {
                        RegionCaptureOverlay(
                            onCommitNote: { viewRect, size, note in
                                commitRegion(viewRect, in: size, image: image, note: note)
                            },
                            onCancel: {
                                withAnimation(Motion.quick) { controller?.capturingRegion = false }
                            }
                        )
                        .transition(.opacity)
                    }
                }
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
                    Button("Retry") { retryCount += 1 }
                        .buttonStyle(.bordered)
                }
                .padding(32)
            } else {
                WaitSpinner()
            }
        }
        .animation(Motion.arrive, value: image == nil)
        .onAppear {
            wireController()
            viewportTracker.onViewportTransform = { viewportVersion &+= 1 }
        }
        .onReceive(NotificationCenter.default.publisher(for: .agentixComposerAnnotationsChanged)) { _ in
            pinnedRegions = PinnedRegionMark.prune(pinnedRegions)
        }
        .onChange(of: nav.pane) { _, next in
            if next != .file(ref), controller?.capturingRegion == true {
                controller?.capturingRegion = false
            }
        }
        .onChange(of: nav.showPane) { _, shown in
            if nav.split, !shown, controller?.capturingRegion == true {
                controller?.capturingRegion = false
            }
        }
        .onChange(of: nav.drawer) { _, next in
            if !nav.split, next != .swarm, controller?.capturingRegion == true {
                controller?.capturingRegion = false
            }
        }
        .onDisappear {
            controller?.capturingRegion = false
            controller?.onShare = nil
            rawBox.clear()
            loadedIdentity = ""
        }
        .task(id: "\(ref.path)|\(ref.machine ?? "")|\(reloadTrigger)|\(retryCount)") {
            let identity = "\(ref.path)|\(ref.machine ?? "")"
            if loadedIdentity != identity {
                loadedIdentity = identity
                image = nil
                rawBox.clear()
                liveDragRect = nil
                pendingBox = nil
                pinnedRegions = []
                controller?.copyableImage = nil
                controller?.capturingRegion = false
            }
            await load()
        }
    }

    private func zoomableImage(_ image: PlatformImage) -> some View {
#if os(iOS)
        ZoomableImageView(
            image: image,
            viewport: viewportTracker,
            title: PreviewFilename.sanitize(ref.name),
            onCopy: {
                Pasteboard.copy(image)
                Haptics.copied()
            },
            onSelectRegion: {
                withAnimation(Motion.quick) { controller?.capturingRegion = true }
            }
        )
#else
        ZoomableImageView(
            image: image,
            viewport: viewportTracker,
            onDirectBox: { phase in
                switch phase {
                case .changed(let rect, _):
                    pendingBox = nil
                    liveDragRect = rect
                case .ended(let rect, let size):
                    liveDragRect = nil
                    withAnimation(Motion.quick) { pendingBox = (rect, size) }
                case .cancelled:
                    liveDragRect = nil
                }
            }
        )
#endif
    }

    private func commitRegion(_ viewRect: CGRect, in containerSize: CGSize, image: PlatformImage, note: String) {
        withAnimation(Motion.quick) {
            controller?.capturingRegion = false
            pendingBox = nil
            liveDragRect = nil
        }
        let normalized: CGRect?
        if let mapper = viewportTracker.mapViewRectToNormalizedImage {
            normalized = mapper(viewRect)
        } else {
            normalized = PreviewImageMath.normalizedRectInImage(
                selectionInImageView: viewRect,
                imageViewSize: containerSize,
                imageSize: image.pixelSize
            )
        }
        guard let normalized,
              let cg = PreviewSpotlightRenderer.uprightCGImage(from: image),
              let attachment = PreviewSpotlightRenderer.render(
                source: cg,
                normalizedSelection: normalized,
                filename: ref.name
              ) else { return }
        let ann = AnnotationCodec.makeRegion(
            source: .init(kind: "image", label: ref.name, location: ref.path),
            rect: .init(normalized),
            attachmentID: "",
            attachmentName: attachment.name,
            note: note
        )
        if nav.deliverPreviewAnnotation(ann, attachment: attachment) {
            pinnedRegions.append(PinnedRegionMark(annotationID: ann.id, index: pinnedRegions.count + 1, normalizedRect: normalized))
        }
    }

    private func wireController() {
        controller?.viewKind = "image"
        controller?.canToggleMode = false
        let name = ref.name
        let share = onShareURL
        controller?.onShare = { [weak rawBox] in
            if let url = try? rawBox?.prepareTempCopy(name: name) {
                share(url)
            }
        }
        controller?.makeDragProvider = { [weak rawBox] in
            if let url = try? rawBox?.prepareTempCopy(name: name) {
                return FileDragProvider.provider(forLocalURL: url, name: name, fallbackType: .image)
            }
            guard let data = rawBox?.data else { return nil }
            return FileDragProvider.provider(forData: data, name: name, fallbackType: .image)
        }
    }

    private func load() async {
        error = nil
        wireController()
        let apiPath = ref.rawPath

        // Phase 1: show immediately from memory or persistent disk cache.
        if image == nil {
            if let mem = ChatMediaCache.shared.cachedRemote(for: apiPath) {
                let decoded = await Task.detached(priority: .userInitiated) {
                    PlatformImage.decoded(mem.data)
                }.value
                guard !Task.isCancelled else { return }
                if let decoded {
                    rawBox.data = mem.data
                    image = decoded
                    controller?.copyableImage = decoded
                }
            } else if let disk = await ChatMediaCache.shared.cachedFileData(for: apiPath) {
                guard !Task.isCancelled else { return }
                let decoded = await Task.detached(priority: .userInitiated) {
                    PlatformImage.decoded(disk.data)
                }.value
                guard !Task.isCancelled else { return }
                if let decoded {
                    rawBox.fileURL = disk.entry.fileURL
                    rawBox.data = nil
                    image = decoded
                    controller?.copyableImage = decoded
                } else {
                    await ChatMediaCache.shared.removeCachedFile(for: apiPath)
                }
            }
        }

        // Phase 2: conditional ETag revalidation (304 reuses local cache; 200 updates only if changed).
        do {
            let result = try await ChatMediaCache.shared.fetchValidatedFile(apiPath: apiPath, api: model.api, timeout: 120)
            guard !Task.isCancelled else { return }
            switch result {
            case .notModified(let entry), .unchanged(let entry):
                rawBox.fileURL = entry.fileURL
                rawBox.data = nil
                if image == nil {
                    guard let bytes = await Task.detached(priority: .userInitiated, operation: { try? Data(contentsOf: entry.fileURL) }).value,
                          let decoded = await Task.detached(priority: .userInitiated, operation: { PlatformImage.decoded(bytes) }).value else {
                        await ChatMediaCache.shared.removeCachedFile(for: apiPath)
                        throw CocoaError(.fileReadCorruptFile)
                    }
                    guard !Task.isCancelled else { return }
                    image = decoded
                    controller?.copyableImage = decoded
                }
            case .updated(let entry, let data, _):
                let decoded = await Task.detached(priority: .userInitiated) {
                    PlatformImage.decoded(data)
                }.value
                guard !Task.isCancelled else { return }
                guard let decoded else {
                    if entry != nil { await ChatMediaCache.shared.removeCachedFile(for: apiPath) }
                    if image == nil { throw CocoaError(.fileReadCorruptFile) }
                    return
                }
                rawBox.fileURL = entry?.fileURL
                rawBox.data = entry == nil ? data : nil
                image = decoded
                controller?.copyableImage = decoded
            }
        } catch {
            guard !Task.isCancelled, !isCancellation(error) else { return }
            if image == nil { self.error = error.localizedDescription }
        }
    }
}

/// Weak-referenceable container for raw downloaded file bytes or a cached file URL so
/// `FileViewerController.onShare` never strongly retains SwiftUI view state, decoded images,
/// or `PDFDocument` instances.
@MainActor
final class RawFileBox {
    var data: Data?
    var fileURL: URL?

    func clear() {
        data = nil
        fileURL = nil
    }

    func prepareTempCopy(name: String) throws -> URL? {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("files", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let safeName = name.isEmpty ? "file" : name
        let dest = dir.appendingPathComponent(safeName)
        if let fileURL, FileManager.default.fileExists(atPath: fileURL.path) {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: fileURL, to: dest)
            return dest
        }
        if let data {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try data.write(to: dest, options: .atomic)
            return dest
        }
        return nil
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
        let dragRef = ref
        let appModel = model
        controller?.makeDragProvider = {
            FileDragProvider.asyncProvider(name: dragRef.name, fallbackType: .audiovisualContent) {
                try? await appModel.api.data(dragRef.rawPath, timeout: 240)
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
            controller?.makeDragProvider = {
                FileDragProvider.provider(forLocalURL: url, name: dragRef.name, fallbackType: .audiovisualContent)
            }
            player = AVPlayer(url: url)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

#if os(macOS)
private struct AVPlayerHostView: NSViewRepresentable {
    let player: AVPlayer

    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.player = player
        view.allowsPictureInPicturePlayback = true
        return view
    }

    func updateNSView(_ view: AVPlayerView, context: Context) {
        if view.player !== player { view.player = player }
    }
}
#else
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

#endif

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

    var body: some View {
        ZStack {
            Color.paper
            if let localURL {
                QuickLookHostView(url: localURL)
                    .padding(.top, topPadding)
                    .ignoresSafeArea(.container, edges: .bottom)
                    .transition(.arrive)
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
        let dragName = ref.name
        let share = onShareURL
        controller?.onShare = nil
        controller?.makeDragProvider = nil
        do {
            let data = try await model.api.data(ref.rawPath, timeout: 180)
            fileSize = data.count
            let url = try writeTempFile(name: ref.name, data: data)
            localURL = url
            controller?.onShare = { share(url) }
            controller?.makeDragProvider = {
                FileDragProvider.provider(forLocalURL: url, name: dragName, fallbackType: .data)
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}

#if os(macOS)
private struct QuickLookHostView: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> QLPreviewView {
        let view = QLPreviewView(frame: .zero, style: .normal) ?? QLPreviewView()
        view.previewItem = url as NSURL
        return view
    }

    func updateNSView(_ view: QLPreviewView, context: Context) {
        if (view.previewItem as? NSURL) as URL? != url { view.previewItem = url as NSURL }
    }
}
#else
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

#endif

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
                .onDrag {
                    FileDragProvider.provider(forLocalURL: local, name: ref.name, fallbackType: .data)
                }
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
        let dragName = ref.name
        do {
            let data = try await model.api.data(ref.rawPath, timeout: 300)
            let url = try writeTempFile(name: ref.name, data: data)
            local = url
            controller?.makeDragProvider = {
                FileDragProvider.provider(forLocalURL: url, name: dragName, fallbackType: .data)
            }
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
    var fillWidth: Bool = false
    var onReload: () -> Void = {}
    var onClose: (() -> Void)? = nil

    private var displayTitle: String {
        if let member = controller?.activeMember, !member.isEmpty {
            return (member as NSString).lastPathComponent
        }
        return ref.name
    }

    private var displaySymbol: String {
        if let member = controller?.activeMember, !member.isEmpty {
            return FileRef(path: member).symbolName
        }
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
                        if let pdf = controller.pdfFinder { pdf.show() }
                        else { controller.onCommand?("find") }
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
                Pasteboard.string = ref.reference
            } label: {
                Label("Copy Path", systemImage: "doc.on.doc")
            }

            if let text = controller?.copyableText, !text.isEmpty {
                Button {
                    Pasteboard.string = text
                } label: {
                    Label("Copy Content", systemImage: "doc.on.clipboard")
                }
            } else if let image = controller?.copyableImage {
                Button {
                    Pasteboard.copy(image)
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

            if let onClose {
                Divider()
                Button(role: .destructive, action: onClose) {
                    Label("Close Tab", systemImage: "xmark")
                }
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
                    .frame(maxWidth: fillWidth ? .infinity : nil, alignment: .leading)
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
            .frame(maxWidth: fillWidth ? .infinity : nil)
            .frame(height: height)
            .glassControl(.capsule)
        }
        .modifier(QuietMenu())
        .menuOrder(.fixed)
        .onDrag {
            controller?.makeDragProvider?() ?? NSItemProvider(object: ref.reference as NSString)
        }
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
        .help(controller.quickActionLabel)
        .accessibilityLabel(controller.quickActionLabel)
    }
}

/// iPhone: the file as a page in the right drawer, with back on the left, `FileCapsule` filling the
/// center, and the single-row trailing glass cluster pairing the quick action with Safari `[N]`.
struct PhoneFilePage: View {
    @Environment(Nav.self) private var nav
    let ref: FileRef
    let scopeID: String?
    let windowTopInset: CGFloat

    @State private var reloadTrigger = 0
    @State private var controller = FileViewerController()

    var body: some View {
        let isNativeMedia = ref.isImage || ref.isPDF || ref.isMedia || ref.isQuickLook
        let effectiveScope = scopeID ?? ""
        let inArchiveMember = controller.activeMember != nil && controller.onBackToArchive != nil
        ZStack(alignment: .top) {
            FileViewerView(
                ref: ref,
                scopeID: effectiveScope,
                topPadding: isNativeMedia ? (MembersView.topBarHeight + 4) : (MembersView.topBarHeight + 6),
                minTopClearance: isNativeMedia ? 0 : (windowTopInset + MembersView.topBarHeight + 6),
                reloadTrigger: reloadTrigger,
                controller: controller
            )
            .ignoresSafeArea(.container, edges: isNativeMedia ? [.bottom] : [.top, .bottom])

            TopEdgeBlur(depth: MembersView.topBarBlurDepth)

            GlassEffectContainer(spacing: 8) {
                HStack(spacing: 8) {
                    Button {
                        if inArchiveMember {
                            controller.onBackToArchive?()
                        } else {
                            nav.phoneBack()
                        }
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                            .foregroundStyle(.primary)
                            .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                            .glassControl(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(inArchiveMember ? "Back to Archive" : "Back")

                    FileCapsule(
                        ref: ref,
                        height: PaneSafariBar.circleSize,
                        fontSize: 15,
                        controller: controller,
                        fillWidth: true,
                        onReload: { reloadTrigger += 1 },
                        onClose: nil
                    )

                    Button {
                        controller.triggerQuickAction()
                    } label: {
                        Group {
                            if controller.shareLoading {
                                NativeSpinner(size: PaneSafariBar.iconSize)
                            } else {
                                Image(systemName: controller.quickActionSymbol)
                                    .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                                    .foregroundStyle(controller.quickActionActive ? Color.accentColor : Color.primary)
                            }
                        }
                        .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                        .glassControl(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(controller.quickActionLabel)
                }
            }
            .padding(.horizontal, MembersView.topBarHorizontalPad)
            .padding(.top, MembersView.topBarTopPad)
            .padding(.bottom, MembersView.topBarBottomPad)
            .frame(height: MembersView.topBarHeight)
        }
        .background(Color.paper)
    }
}

// MARK: - Cross-App File Drag-Out Provider

/// Creates `NSItemProvider` file representations with sanitized filenames for dragging local bytes,
/// downloaded temp files, or on-demand remote files out of Agentix into other apps.
enum FileDragProvider {
    private static let exportRoot = FileManager.default.temporaryDirectory
        .appendingPathComponent("drag-export", isDirectory: true)

    /// Removes drag export directories older than 1 hour so temp storage stays bounded.
    static func pruneStaleExports(in root: URL = exportRoot, maxAge: TimeInterval = 3600) {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        let cutoff = Date().addingTimeInterval(-maxAge)
        for item in items {
            let modified = (try? item.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if modified < cutoff {
                try? fm.removeItem(at: item)
            }
        }
    }

    static func utType(forFilename name: String, fallback: UTType = .data) -> UTType {
        let ext = (name as NSString).pathExtension
        if !ext.isEmpty, let matched = UTType(filenameExtension: ext) { return matched }
        return fallback
    }

    private static func filenameWithSniffedExtension(baseName: String, data: Data) -> String {
        guard (baseName as NSString).pathExtension.isEmpty,
              let mime = ImagePrep.sniffMIME(data) else { return baseName }
        switch mime {
        case "image/jpeg": return baseName + ".jpg"
        case "image/png": return baseName + ".png"
        case "image/gif": return baseName + ".gif"
        case "image/webp": return baseName + ".webp"
        default: return baseName
        }
    }

    static func provider(forData data: Data, name: String, fallbackType: UTType = .data) -> NSItemProvider {
        let safeName = filenameWithSniffedExtension(baseName: PreviewFilename.sanitize(name), data: data)
        let type = utType(forFilename: safeName, fallback: fallbackType)
        let item = NSItemProvider()
        item.suggestedName = safeName
        item.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all) { completion in
            do {
                pruneStaleExports()
                let dir = exportRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let url = dir.appendingPathComponent(safeName)
                try data.write(to: url, options: .atomic)
                completion(url, false, nil)
            } catch {
                completion(nil, false, error)
            }
            return nil
        }
        return item
    }

    static func provider(forLocalURL url: URL, name: String, fallbackType: UTType = .data) -> NSItemProvider {
        let safeName = PreviewFilename.sanitize(name)
        let type = utType(forFilename: safeName, fallback: fallbackType)
        let item = NSItemProvider()
        item.suggestedName = safeName
        item.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all) { completion in
            completion(url, false, nil)
            return nil
        }
        return item
    }

    static func asyncProvider(
        name: String,
        fallbackType: UTType = .data,
        loadData: @escaping @MainActor () async -> Data?
    ) -> NSItemProvider {
        let safeName = PreviewFilename.sanitize(name)
        let type = utType(forFilename: safeName, fallback: fallbackType)
        let item = NSItemProvider()
        item.suggestedName = safeName
        item.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all) { completion in
            let progress = Progress(totalUnitCount: 1)
            let task = Task {
                guard let data = await loadData(), !Task.isCancelled else {
                    completion(nil, false, CocoaError(.fileReadUnknown))
                    return
                }
                do {
                    pruneStaleExports()
                    let finalName = filenameWithSniffedExtension(baseName: safeName, data: data)
                    let dir = exportRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
                    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    let url = dir.appendingPathComponent(finalName)
                    try data.write(to: url, options: .atomic)
                    progress.completedUnitCount = 1
                    completion(url, false, nil)
                } catch {
                    completion(nil, false, error)
                }
            }
            progress.cancellationHandler = { task.cancel() }
            return progress
        }
        return item
    }
}
