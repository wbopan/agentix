import AgentixCore
import PDFKit
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Native PDFKit viewer for `.pdf` files with direct text-selection quoting and box-select spotlight capture.
struct FilePDFView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let ref: FileRef
    var topPadding: CGFloat
    /// Top inset occupied by the macOS header bar (`MacChatHeaderBar`) when `FilePDFView`
    /// ignores the top safe area, keeping selection orbs, region note bars, and Option-drag clear.
    var overlayTopInset: CGFloat = 0
    var reloadTrigger: Int
    var controller: FileViewerController?
    var onShareURL: (URL) -> Void

    @State private var document: PDFDocument?
    @State private var rawBox = RawFileBox()
    @State private var hasRawData = false
    @State private var loadedIdentity = ""
    @State private var error: String?
    @State private var retryCount = 0
    @State private var selection: PreviewTextSelection?
    @State private var inlineReplyHasInput = false
    @State private var inlineReplyFocused = false
    @State private var lastSeenSelectionKey: String?
    @State private var shouldAutoFocusSelection = false
    @State private var bridge = PDFViewBridge()
    @State private var optionHeld = false
    @State private var regionInteracting = false
    @State private var pinnedRegions: [PinnedRegionMark] = []
    @State private var viewportVersion = 0

    private var inlineReplyActive: Bool {
        inlineReplyHasInput || inlineReplyFocused
    }

    private var capturingRegion: Bool {
        controller?.capturingRegion == true || optionHeld || regionInteracting
    }

    var body: some View {
        ZStack {
            Color.paper
            if let document {
                // The find bar reserves its own row below the toolbar. Overlays
                // use the coordinates of the remaining PDF viewport.
                let overlayTopInset = bridge.search.finder.visible ? 0 : self.overlayTopInset
                ZStack {
                    PDFKitHostView(
                        document: document,
                        bridge: bridge,
                        capturingRegion: capturingRegion,
                        overlayTopInset: overlayTopInset,
                        onSelectionChanged: { next in
                            if let next {
                                let key = "\(next.page ?? 0)|\(next.before)|\(next.text)|\(next.after)"
                                if key != lastSeenSelectionKey {
                                    lastSeenSelectionKey = key
                                    shouldAutoFocusSelection = true
                                }
                                withAnimation(Motion.quick) { selection = next }
                            } else if inlineReplyActive {
                                // Keep the mounted inline Reply box intact while the user is focused,
                                // typing, or recording (including when iOS PDFView clears selection on
                                // resignFirstResponder or when scrolling the selection off-screen).
                                return
                            } else {
                                bridge.setPersistentHighlight(false)
                                shouldAutoFocusSelection = false
                                if !bridge.hasSelection {
                                    lastSeenSelectionKey = nil
                                    inlineReplyHasInput = false
                                    inlineReplyFocused = false
                                }
                                withAnimation(Motion.quick) { selection = nil }
                            }
                        },
                        onViewportChanged: {
                            viewportVersion &+= 1
                        },
                        onOutsideTap: {
                            guard selection != nil else { return }
                            inlineReplyHasInput = false
                            inlineReplyFocused = false
                            lastSeenSelectionKey = nil
                            shouldAutoFocusSelection = false
                            bridge.clearSelection()
                            withAnimation(Motion.quick) { selection = nil }
                        },
                        onQuoteMenu: {
                            _ = annotateCurrentSelection(note: "")
                        }
                    )
                    if !pinnedRegions.isEmpty {
                        PinnedRegionsOverlay(
                            pins: pinnedRegions,
                            viewportVersion: viewportVersion,
                            resolveRect: { pin, _ in
                                guard let idx = pin.pageIndex, let pRect = pin.pageRect else { return nil }
                                return bridge.viewRect(forPageIndex: idx, pageRect: pRect)
                            }
                        )
                    }
                    if capturingRegion {
                        RegionCaptureOverlay(
                            topInset: overlayTopInset,
                            onInteractionChanged: { active in
                                regionInteracting = active
                            },
                            onCommitNote: { viewRect, size, note in
                                regionInteracting = false
                                captureRegion(viewRect, in: size, note: note)
                            },
                            onCancel: {
                                withAnimation(Motion.quick) {
                                    controller?.capturingRegion = false
                                    optionHeld = false
                                    regionInteracting = false
                                }
                            }
                        )
                        .transition(.opacity)
                    }
                    if !capturingRegion, let sel = selection {
                        InlineReplyAnchor(
                            selection: sel,
                            topLimit: overlayTopInset + 8,
                            autoFocus: shouldAutoFocusSelection,
                            onInputActivityChanged: { hasInput, voiceActive in
                                inlineReplyHasInput = hasInput || voiceActive
                            },
                            onFocusChanged: { focused in
                                inlineReplyFocused = focused
                            },
                            onHighlightChanged: { active in
                                bridge.setPersistentHighlight(active)
                            },
                            onCopy: {
                                Pasteboard.string = sel.text
                                Haptics.copied()
                            },
                            onCommit: { note in
                                annotateCurrentSelection(note: note)
                            },
                            onDismiss: {
                                inlineReplyHasInput = false
                                inlineReplyFocused = false
                                lastSeenSelectionKey = nil
                                shouldAutoFocusSelection = false
                                bridge.clearSelection()
                                selection = nil
                            }
                        )
                    }
                }
                .modifier(PDFSearchBar(finder: bridge.search.finder, topInset: self.overlayTopInset))
                .padding(.top, topPadding)
#if os(macOS)
                .background(OptionKeyMonitorView(topInset: overlayTopInset) { held in
                    if held != optionHeld {
                        withAnimation(Motion.quick) { optionHeld = held }
                    }
                })
#endif
                .transition(.arrive)
            } else if let error {
                VStack(spacing: 12) {
                    ContentUnavailableView("Couldn't open PDF", systemImage: "doc.richtext", description: Text(error))
                    HStack(spacing: 10) {
                        Button("Retry") { retryCount += 1 }
                            .buttonStyle(.glass)
                        if hasRawData {
                            Button("Share") {
                                if let url = try? rawBox.prepareTempCopy(name: ref.name.isEmpty ? "document.pdf" : ref.name) {
                                    onShareURL(url)
                                }
                            }
                            .buttonStyle(.glass)
                        }
                    }
                }
                .padding(32)
            } else {
                WaitSpinner()
            }
        }
        .animation(Motion.arrive, value: document == nil)
        .onAppear { wireController() }
        .onChange(of: document) { _, document in
            let finder = bridge.search.finder
            if document == nil {
                detachSearch()
            } else {
                controller?.pdfFinder = finder
                nav.keys.pdfFind = (ref, finder)
                if finder.visible { finder.run("find") }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .agentixComposerAnnotationsChanged)) { _ in
            pinnedRegions = PinnedRegionMark.prune(pinnedRegions)
        }
        .onChange(of: nav.pane) { _, next in
            if next != .file(ref) {
                bridge.search.finder.close()
                if controller?.capturingRegion == true { controller?.capturingRegion = false }
            }
        }
        .onChange(of: nav.showPane) { _, shown in
            if nav.split, !shown {
                bridge.search.finder.close()
                if controller?.capturingRegion == true { controller?.capturingRegion = false }
            }
        }
        .onChange(of: nav.drawer) { _, next in
            if !nav.split, next != .swarm {
                bridge.search.finder.close()
                if controller?.capturingRegion == true { controller?.capturingRegion = false }
            }
        }
        .onDisappear {
            detachSearch()
            controller?.capturingRegion = false
            controller?.onShare = nil
            optionHeld = false
            regionInteracting = false
            pinnedRegions = []
            rawBox.clear()
            hasRawData = false
            document = nil
            loadedIdentity = ""
            inlineReplyHasInput = false
            inlineReplyFocused = false
            lastSeenSelectionKey = nil
            shouldAutoFocusSelection = false
            bridge.clearSelection()
            selection = nil
        }
        .task(id: "\(ref.path)|\(ref.machine ?? "")|\(reloadTrigger)|\(retryCount)") {
            let identity = "\(ref.path)|\(ref.machine ?? "")"
            if loadedIdentity != identity {
                loadedIdentity = identity
                detachSearch()
                document = nil
                rawBox.clear()
                hasRawData = false
                selection = nil
                inlineReplyHasInput = false
                inlineReplyFocused = false
                lastSeenSelectionKey = nil
                shouldAutoFocusSelection = false
                bridge.clearSelection()
                optionHeld = false
                regionInteracting = false
                pinnedRegions = []
                controller?.capturingRegion = false
            }
            await load()
        }
    }

    private func detachSearch() {
        let finder = bridge.search.finder
        finder.close()
        if controller?.pdfFinder === finder { controller?.pdfFinder = nil }
        if nav.keys.pdfFind?.finder === finder { nav.keys.pdfFind = nil }
    }

    private func wireController() {
        controller?.viewKind = "pdf"
        controller?.canToggleMode = false
        let name = ref.name.isEmpty ? "document.pdf" : ref.name
        let share = onShareURL
        controller?.onShare = { [weak rawBox] in
            if let url = try? rawBox?.prepareTempCopy(name: name) {
                share(url)
            }
        }
        controller?.makeDragProvider = { [weak rawBox] in
            if let url = try? rawBox?.prepareTempCopy(name: name) {
                return FileDragProvider.provider(forLocalURL: url, name: name, fallbackType: .pdf)
            }
            guard let data = rawBox?.data else { return nil }
            return FileDragProvider.provider(forData: data, name: name, fallbackType: .pdf)
        }
    }

    private nonisolated static func openPDFDocument(at url: URL) async -> PDFDocumentBox? {
        await Task.detached(priority: .userInitiated) {
            PDFDocument(url: url).map(PDFDocumentBox.init)
        }.value
    }

    private nonisolated static func openPDFDocument(data: Data) async -> PDFDocumentBox? {
        await Task.detached(priority: .userInitiated) {
            PDFDocument(data: data).map(PDFDocumentBox.init)
        }.value
    }

    private func load() async {
        error = nil
        wireController()
        let apiPath = ref.rawPath

        // Phase 1: open immediately from the persistent disk cache off @MainActor using PDFDocument(url:).
        if document == nil, let cached = await ChatMediaCache.shared.cachedFileEntry(for: apiPath) {
            guard !Task.isCancelled else { return }
            if let box = await Self.openPDFDocument(at: cached.fileURL) {
                guard !Task.isCancelled else { return }
                rawBox.fileURL = cached.fileURL
                rawBox.data = nil
                hasRawData = true
                document = box.document
            } else {
                await ChatMediaCache.shared.removeCachedFile(for: apiPath)
            }
        }

        // Phase 2: conditional ETag revalidation (304 reuses local cache; 200 updates only when changed).
        do {
            let result = try await ChatMediaCache.shared.fetchValidatedFile(apiPath: apiPath, api: model.api, timeout: 180)
            guard !Task.isCancelled else { return }
            switch result {
            case .notModified(let entry), .unchanged(let entry):
                rawBox.fileURL = entry.fileURL
                rawBox.data = nil
                hasRawData = true
                if document == nil {
                    if let box = await Self.openPDFDocument(at: entry.fileURL) {
                        guard !Task.isCancelled else { return }
                        document = box.document
                    } else {
                        await ChatMediaCache.shared.removeCachedFile(for: apiPath)
                        throw CocoaError(.fileReadCorruptFile)
                    }
                }
            case .updated(let entry, let data, _):
                let box: PDFDocumentBox?
                if let entry {
                    box = await Self.openPDFDocument(at: entry.fileURL)
                } else {
                    box = await Self.openPDFDocument(data: data)
                }
                guard !Task.isCancelled else { return }
                guard let box else {
                    if entry != nil {
                        await ChatMediaCache.shared.removeCachedFile(for: apiPath)
                        guard !Task.isCancelled else { return }
                    }
                    if document == nil {
                        rawBox.data = data
                        rawBox.fileURL = nil
                        hasRawData = true
                        throw CocoaError(.fileReadCorruptFile)
                    }
                    return
                }
                if document != nil {
                    inlineReplyHasInput = false
                    inlineReplyFocused = false
                    lastSeenSelectionKey = nil
                    shouldAutoFocusSelection = false
                    bridge.clearSelection()
                    selection = nil
                    pinnedRegions = []
                }
                rawBox.fileURL = entry?.fileURL
                rawBox.data = entry == nil ? data : nil
                hasRawData = true
                document = box.document
            }
        } catch {
            guard !Task.isCancelled, !isCancellation(error) else { return }
            if document == nil { self.error = error.localizedDescription }
        }
    }

    @discardableResult
    private func annotateCurrentSelection(note: String) -> Bool {
        guard let sel = selection else { return false }
        let label = sel.page.map { "\(ref.name) p.\($0)" } ?? ref.name
        let src = DraftAnnotation.Source(kind: "pdf", label: label, location: ref.path, page: sel.page)
        guard let ann = AnnotationCodec.makeText(
            excerpt: sel.text,
            note: note,
            source: src,
            before: sel.before,
            after: sel.after
        ) else { return false }
        guard nav.deliverPreviewAnnotation(ann) else { return false }
        inlineReplyHasInput = false
        inlineReplyFocused = false
        lastSeenSelectionKey = nil
        shouldAutoFocusSelection = false
        bridge.clearSelection()
        withAnimation(Motion.quick) { selection = nil }
        return true
    }

    private func captureRegion(_ viewRect: CGRect, in containerSize: CGSize, note: String) {
        withAnimation(Motion.quick) {
            controller?.capturingRegion = false
            optionHeld = false
        }
        guard containerSize.width > 0, containerSize.height > 0 else { return }
        let normalized = CGRect(
            x: viewRect.minX / containerSize.width,
            y: viewRect.minY / containerSize.height,
            width: viewRect.width / containerSize.width,
            height: viewRect.height / containerSize.height
        )
        guard let shot = bridge.captureVisibleImage() else { return }
        let page = bridge.pageNumber(atNormalized: CGPoint(x: normalized.midX, y: normalized.midY))
        let stem = (ref.name as NSString).deletingPathExtension
        let filename = page.map { "\(stem)-p\($0).jpg" } ?? "\(stem).jpg"
        guard let attachment = PreviewSpotlightRenderer.render(
            source: shot,
            normalizedSelection: normalized,
            filename: filename
        ) else { return }
        let label = page.map { "\(ref.name) p.\($0)" } ?? ref.name
        let ann = AnnotationCodec.makeRegion(
            source: .init(kind: "pdf", label: label, location: ref.path, page: page),
            rect: .init(normalized),
            attachmentID: "",
            attachmentName: attachment.name,
            note: note
        )
        if nav.deliverPreviewAnnotation(ann, attachment: attachment) {
            let pageAnchor = bridge.pageAnchor(forViewRect: viewRect, in: containerSize)
            pinnedRegions.append(PinnedRegionMark(
                annotationID: ann.id,
                index: pinnedRegions.count + 1,
                normalizedRect: normalized,
                pageIndex: pageAnchor?.pageIndex,
                pageRect: pageAnchor?.pageRect
            ))
        }
    }
}

/// Transfers a freshly initialized `PDFDocument` from a background task to `@MainActor`.
private struct PDFDocumentBox: @unchecked Sendable {
    let document: PDFDocument
}

// MARK: - PDFView Bridge & Host

@MainActor
private final class PDFViewBridge {
    let search = PDFSearch()
    weak var pdfView: AnnotatablePDFView? {
        didSet { search.view = pdfView }
    }

    var hasSelection: Bool {
        !(pdfView?.currentSelection?.string?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    func clearSelection() {
        search.replyHighlight = nil
        pdfView?.clearSelection()
    }

    func setPersistentHighlight(_ active: Bool) {
        guard let pdfView else { return }
        guard active, let current = pdfView.currentSelection,
              let copy = current.copy() as? PDFSelection else {
            search.replyHighlight = nil
            return
        }
#if os(macOS)
        copy.color = NSColor.controlAccentColor.withAlphaComponent(0.32)
#else
        copy.color = UIColor.systemBlue.withAlphaComponent(0.30)
#endif
        search.replyHighlight = copy
    }

    func captureVisibleImage() -> CGImage? {
        guard let pdfView, pdfView.bounds.width > 4, pdfView.bounds.height > 4 else { return nil }
#if os(macOS)
        guard let rep = pdfView.bitmapImageRepForCachingDisplay(in: pdfView.bounds) else { return nil }
        pdfView.cacheDisplay(in: pdfView.bounds, to: rep)
        return rep.cgImage
#else
        let renderer = UIGraphicsImageRenderer(bounds: pdfView.bounds)
        let image = renderer.image { _ in
            pdfView.drawHierarchy(in: pdfView.bounds, afterScreenUpdates: false)
        }
        return image.cgImage
#endif
    }

    func pageNumber(atNormalized point: CGPoint) -> Int? {
        guard let pdfView, let doc = pdfView.document else { return nil }
        let bounds = pdfView.bounds
        let x = point.x * bounds.width
#if os(macOS)
        let y = pdfView.isFlipped ? (point.y * bounds.height) : ((1 - point.y) * bounds.height)
#else
        let y = point.y * bounds.height
#endif
        if let page = pdfView.page(for: CGPoint(x: x, y: y), nearest: true) {
            return doc.index(for: page) + 1
        }
        if let current = pdfView.currentPage {
            return doc.index(for: current) + 1
        }
        return nil
    }

    func pageAnchor(forViewRect viewRect: CGRect, in containerSize: CGSize) -> (pageIndex: Int, pageRect: CGRect)? {
        guard let pdfView, let doc = pdfView.document,
              containerSize.width > 0, containerSize.height > 0 else { return nil }
        let sx = pdfView.bounds.width / containerSize.width
        let sy = pdfView.bounds.height / containerSize.height
        let topLeft = CGRect(
            x: viewRect.minX * sx,
            y: viewRect.minY * sy,
            width: viewRect.width * sx,
            height: viewRect.height * sy
        )
#if os(macOS)
        let pdfRect = CGRect(
            x: topLeft.minX,
            y: pdfView.isFlipped ? topLeft.minY : (pdfView.bounds.height - topLeft.maxY),
            width: topLeft.width,
            height: topLeft.height
        )
#else
        let pdfRect = topLeft
#endif
        let center = CGPoint(x: pdfRect.midX, y: pdfRect.midY)
        guard let page = pdfView.page(for: center, nearest: true) ?? pdfView.currentPage else { return nil }
        let pRect = pdfView.convert(pdfRect, to: page)
        return (doc.index(for: page), pRect)
    }

    func viewRect(forPageIndex pageIndex: Int, pageRect: CGRect) -> CGRect? {
        guard let pdfView, let doc = pdfView.document,
              let page = doc.page(at: pageIndex) else { return nil }
        let converted = pdfView.convert(pageRect, from: page)
#if os(macOS)
        let topY = pdfView.isFlipped ? converted.minY : (pdfView.bounds.height - converted.maxY)
        return CGRect(x: converted.minX, y: topY, width: converted.width, height: converted.height)
#else
        return converted
#endif
    }
}

/// Extracts selected text, 1-based page number, and surrounding page context from a `PDFView` selection.
@MainActor
private func extractPDFSelection(from pdfView: PDFView, topInset: CGFloat = 0) -> PreviewTextSelection? {
    guard let sel = pdfView.currentSelection,
          let raw = sel.string?.trimmingCharacters(in: .whitespacesAndNewlines),
          !raw.isEmpty else { return nil }

    let firstPage = sel.pages.first ?? pdfView.currentPage
    let pageNum: Int? = firstPage.flatMap { page in
        guard let doc = pdfView.document else { return nil }
        return doc.index(for: page) + 1
    }

    var before = ""
    var after = ""
    if let firstPage, let pageText = firstPage.string, !pageText.isEmpty {
        let nsPage = pageText as NSString
        let rangeCount = sel.numberOfTextRanges(on: firstPage)
        if rangeCount > 0 {
            let firstRange = sel.range(at: 0, on: firstPage)
            let lastRange = sel.range(at: rangeCount - 1, on: firstPage)
            let preStart = max(0, firstRange.location - 72)
            let preLen = max(0, firstRange.location - preStart)
            if preLen > 0, preStart + preLen <= nsPage.length {
                before = nsPage.substring(with: NSRange(location: preStart, length: preLen))
            }
            let postStart = min(nsPage.length, lastRange.location + lastRange.length)
            let postLen = min(72, max(0, nsPage.length - postStart))
            if postLen > 0 {
                after = nsPage.substring(with: NSRange(location: postStart, length: postLen))
            }
        }
    }

    var anchorRect: CGRect?
    if let firstPage {
        let visibleTop = max(0, topInset)
        let visibleBounds = CGRect(
            x: 0,
            y: visibleTop,
            width: pdfView.bounds.width,
            height: max(0, pdfView.bounds.height - visibleTop)
        )
        let lineSelections = sel.selectionsByLine()
        let candidates = lineSelections.isEmpty ? [sel] : lineSelections
        var unionRect: CGRect?
        for line in candidates {
            guard line.pages.contains(firstPage) else { continue }
            let pageRect = line.bounds(for: firstPage)
            guard pageRect.width > 0.5, pageRect.height > 0.5 else { continue }
            let converted = pdfView.convert(pageRect, from: firstPage)
#if os(macOS)
            let topY = pdfView.isFlipped ? converted.minY : (pdfView.bounds.height - converted.maxY)
            let rect = CGRect(x: converted.minX, y: topY, width: converted.width, height: converted.height)
#else
            let rect = converted
#endif
            guard rect.intersects(visibleBounds) else { continue }
            unionRect = unionRect.map { $0.union(rect) } ?? rect
        }
        guard let rect = unionRect else { return nil }
        anchorRect = rect
    }

    return PreviewTextSelection(text: raw, before: before, after: after, page: pageNum, anchorRect: anchorRect)
}

private final class AnnotatablePDFView: PDFView {
    var onQuoteMenu: (() -> Void)?
#if os(iOS)
    var onBoundsChange: (() -> Void)?
    private var lastBoundsSize: CGSize = .zero

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != lastBoundsSize {
            lastBoundsSize = bounds.size
            DispatchQueue.main.async { [weak self] in
                self?.onBoundsChange?()
            }
        }
    }
#endif

#if os(macOS)
    @objc var allowsWritingToolsAffordance: Bool { false }

    override func menu(for event: NSEvent) -> NSMenu? {
        let menu = super.menu(for: event) ?? NSMenu()
        guard let text = currentSelection?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else { return menu }
        let quote = MenuAction.item("Quote".localized, symbol: "arrowshape.turn.up.left") { [weak self] in
            self?.onQuoteMenu?()
        }
        menu.insertItem(.separator(), at: 0)
        menu.insertItem(quote, at: 0)
        return menu
    }
#else
    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        let quote = UICommand(
            title: "Quote".localized,
            image: UIImage(systemName: "arrowshape.turn.up.left"),
            action: #selector(handleQuoteCommand)
        )
        builder.insertSibling(UIMenu(options: .displayInline, children: [quote]), beforeMenu: .standardEdit)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(handleQuoteCommand) {
            return !(currentSelection?.string?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        }
        return super.canPerformAction(action, withSender: sender)
    }

    @objc private func handleQuoteCommand() {
        onQuoteMenu?()
    }
#endif
}

#if os(macOS)
private struct PDFKitHostView: NSViewRepresentable {
    let document: PDFDocument
    let bridge: PDFViewBridge
    let capturingRegion: Bool
    var overlayTopInset: CGFloat = 0
    let onSelectionChanged: (PreviewTextSelection?) -> Void
    let onViewportChanged: () -> Void
    var onOutsideTap: (() -> Void)? = nil
    let onQuoteMenu: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> AnnotatablePDFView {
        let view = AnnotatablePDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.displaysPageBreaks = true
        view.backgroundColor = .systemBackground
        view.document = document
        view.onQuoteMenu = onQuoteMenu
        bridge.pdfView = view
        context.coordinator.topInset = overlayTopInset
        context.coordinator.observe(view: view, onSelectionChanged: onSelectionChanged, onViewportChanged: onViewportChanged)
        return view
    }

    func updateNSView(_ view: AnnotatablePDFView, context: Context) {
        if view.document !== document {
            view.document = document
            view.autoScales = true
        }
        view.onQuoteMenu = onQuoteMenu
        bridge.pdfView = view
        let insetChanged = abs(context.coordinator.topInset - overlayTopInset) > 0.5
        context.coordinator.topInset = overlayTopInset
        context.coordinator.onSelectionChanged = onSelectionChanged
        context.coordinator.onViewportChanged = onViewportChanged
        if insetChanged, view.currentSelection != nil {
            onSelectionChanged(extractPDFSelection(from: view, topInset: overlayTopInset))
        }
    }

    @MainActor
    final class Coordinator {
        var topInset: CGFloat = 0
        var onSelectionChanged: ((PreviewTextSelection?) -> Void)?
        var onViewportChanged: (() -> Void)?
        private nonisolated(unsafe) var observers: [NSObjectProtocol] = []

        deinit {
            for obs in observers { NotificationCenter.default.removeObserver(obs) }
        }

        func observe(
            view: PDFView,
            onSelectionChanged: @escaping (PreviewTextSelection?) -> Void,
            onViewportChanged: @escaping () -> Void
        ) {
            self.onSelectionChanged = onSelectionChanged
            self.onViewportChanged = onViewportChanged
            let nc = NotificationCenter.default
            observers.append(nc.addObserver(
                forName: Notification.Name.PDFViewSelectionChanged,
                object: view,
                queue: .main
            ) { [weak self, weak view] _ in
                MainActor.assumeIsolated {
                    guard let self, let view else { return }
                    self.onSelectionChanged?(extractPDFSelection(from: view, topInset: self.topInset))
                }
            })
            let viewportNames: [Notification.Name] = [
                Notification.Name.PDFViewScaleChanged,
                Notification.Name.PDFViewVisiblePagesChanged,
                Notification.Name.PDFViewPageChanged,
            ]
            for name in viewportNames {
                observers.append(nc.addObserver(forName: name, object: view, queue: .main) { [weak self, weak view] _ in
                    MainActor.assumeIsolated {
                        guard let self, let view else { return }
                        self.onViewportChanged?()
                        if view.currentSelection != nil {
                            self.onSelectionChanged?(extractPDFSelection(from: view, topInset: self.topInset))
                        }
                    }
                })
            }
            if let clipView = view.documentView?.enclosingScrollView?.contentView {
                clipView.postsBoundsChangedNotifications = true
                observers.append(nc.addObserver(
                    forName: NSView.boundsDidChangeNotification,
                    object: clipView,
                    queue: .main
                ) { [weak self, weak view] _ in
                    MainActor.assumeIsolated {
                        guard let self, let view else { return }
                        self.onViewportChanged?()
                        if view.currentSelection != nil {
                            self.onSelectionChanged?(extractPDFSelection(from: view, topInset: self.topInset))
                        }
                    }
                })
            }
        }
    }
}
#else
private struct PDFKitHostView: UIViewRepresentable {
    let document: PDFDocument
    let bridge: PDFViewBridge
    let capturingRegion: Bool
    var overlayTopInset: CGFloat = 0
    let onSelectionChanged: (PreviewTextSelection?) -> Void
    let onViewportChanged: () -> Void
    var onOutsideTap: (() -> Void)? = nil
    let onQuoteMenu: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> AnnotatablePDFView {
        let view = AnnotatablePDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.displaysPageBreaks = true
        view.backgroundColor = .systemBackground
        view.document = document
        view.onQuoteMenu = onQuoteMenu
        bridge.pdfView = view
        context.coordinator.capturingRegion = capturingRegion
        context.coordinator.attach(
            to: view,
            onSelectionChanged: onSelectionChanged,
            onViewportChanged: onViewportChanged,
            onOutsideTap: onOutsideTap
        )
        return view
    }

    func updateUIView(_ view: AnnotatablePDFView, context: Context) {
        if view.document !== document {
            view.document = document
            view.autoScales = true
            context.coordinator.resetZoomTracking(for: view)
        }
        view.onQuoteMenu = onQuoteMenu
        bridge.pdfView = view
        context.coordinator.capturingRegion = capturingRegion
        context.coordinator.onSelectionChanged = onSelectionChanged
        context.coordinator.onViewportChanged = onViewportChanged
        context.coordinator.onOutsideTap = onOutsideTap
        context.coordinator.syncScaleBoundsIfNeeded(for: view)
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var capturingRegion = false
        var onSelectionChanged: ((PreviewTextSelection?) -> Void)?
        var onViewportChanged: (() -> Void)?
        var onOutsideTap: (() -> Void)?
        private weak var pdfView: AnnotatablePDFView?
        private weak var singleTap: UITapGestureRecognizer?
        private var wasZoomed = false
        private var lastFitScale: Double = 0
        private nonisolated(unsafe) var observers: [NSObjectProtocol] = []
        private nonisolated(unsafe) var scrollObs: NSKeyValueObservation?

        deinit {
            for obs in observers { NotificationCenter.default.removeObserver(obs) }
            scrollObs?.invalidate()
        }

        func attach(
            to view: AnnotatablePDFView,
            onSelectionChanged: @escaping (PreviewTextSelection?) -> Void,
            onViewportChanged: @escaping () -> Void,
            onOutsideTap: (() -> Void)?
        ) {
            self.pdfView = view
            self.onSelectionChanged = onSelectionChanged
            self.onViewportChanged = onViewportChanged
            self.onOutsideTap = onOutsideTap

            view.onBoundsChange = { [weak self, weak view] in
                guard let self, let view else { return }
                self.syncScaleBoundsIfNeeded(for: view)
                self.onViewportChanged?()
                if view.currentSelection != nil {
                    self.onSelectionChanged?(extractPDFSelection(from: view))
                }
            }

            let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap(_:)))
            singleTap.numberOfTapsRequired = 1
            singleTap.cancelsTouchesInView = false
            singleTap.delegate = self
            view.addGestureRecognizer(singleTap)
            self.singleTap = singleTap

            let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
            doubleTap.numberOfTapsRequired = 2
            doubleTap.delegate = self
            view.addGestureRecognizer(doubleTap)

            let nc = NotificationCenter.default
            observers.append(nc.addObserver(
                forName: Notification.Name.PDFViewSelectionChanged,
                object: view,
                queue: .main
            ) { [weak self, weak view] _ in
                MainActor.assumeIsolated {
                    guard let self, let view else { return }
                    self.onSelectionChanged?(extractPDFSelection(from: view))
                }
            })
            observers.append(nc.addObserver(
                forName: Notification.Name.PDFViewScaleChanged,
                object: view,
                queue: .main
            ) { [weak self, weak view] _ in
                MainActor.assumeIsolated {
                    guard let self, let view else { return }
                    self.handleScaleChanged(in: view)
                    self.onViewportChanged?()
                    if view.currentSelection != nil {
                        self.onSelectionChanged?(extractPDFSelection(from: view))
                    }
                }
            })
            observers.append(nc.addObserver(
                forName: Notification.Name.PDFViewVisiblePagesChanged,
                object: view,
                queue: .main
            ) { [weak self, weak view] _ in
                MainActor.assumeIsolated {
                    guard let self, let view else { return }
                    self.onViewportChanged?()
                    if view.currentSelection != nil {
                        self.onSelectionChanged?(extractPDFSelection(from: view))
                    }
                }
            })
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self, let view else { return }
                self.syncScaleBoundsIfNeeded(for: view)
                if let scroll = Self.firstScrollView(in: view) {
                    self.scrollObs = scroll.observe(\.contentOffset, options: [.new]) { [weak self, weak view] _, _ in
                        Task { @MainActor in
                            guard let self, let view else { return }
                            self.onViewportChanged?()
                            if view.currentSelection != nil {
                                self.onSelectionChanged?(extractPDFSelection(from: view))
                            }
                        }
                    }
                }
            }
        }

        private static func firstScrollView(in view: UIView) -> UIScrollView? {
            if let s = view as? UIScrollView { return s }
            for sub in view.subviews {
                if let s = firstScrollView(in: sub) { return s }
            }
            return nil
        }

        func resetZoomTracking(for view: PDFView) {
            wasZoomed = false
            lastFitScale = 0
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self, let view else { return }
                self.syncScaleBoundsIfNeeded(for: view)
            }
        }

        func syncScaleBoundsIfNeeded(for view: PDFView) {
            guard view.bounds.width > 10, view.bounds.height > 10 else { return }
            let wasAtFit = view.autoScales || (lastFitScale > 0 && Double(view.scaleFactor) <= lastFitScale * 1.03)
            let fit = Double(view.scaleFactorForSizeToFit)
            guard fit > 0.01 else { return }
            let bounds = PDFZoomPolicy.scaleBounds(fitScale: fit)
            let minScale = CGFloat(bounds.min)
            let maxScale = CGFloat(bounds.max)
            if abs(view.minScaleFactor - minScale) > 0.005 {
                view.minScaleFactor = minScale
            }
            if abs(view.maxScaleFactor - maxScale) > 0.01 {
                view.maxScaleFactor = maxScale
            }
            if wasAtFit && abs(Double(view.scaleFactor) - bounds.min) > 0.01 {
                view.scaleFactor = minScale
                view.autoScales = true
                wasZoomed = false
            }
            lastFitScale = bounds.min
        }

        private func handleScaleChanged(in view: PDFView) {
            syncScaleBoundsIfNeeded(for: view)
            let fit = Double(view.scaleFactorForSizeToFit)
            guard fit > 0.01 else { return }
            let step = PDFZoomPolicy.pinchDetentTransition(
                currentScale: Double(view.scaleFactor),
                fitScale: fit,
                wasZoomed: wasZoomed
            )
            wasZoomed = step.wasZoomed
            if step.fireDetent {
                Haptics.detent()
            }
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            gestureRecognizer === singleTap || otherGestureRecognizer === singleTap
        }

        @objc private func handleSingleTap(_ recognizer: UITapGestureRecognizer) {
            guard !capturingRegion, recognizer.state == .ended else { return }
            onOutsideTap?()
        }

        @objc private func handleDoubleTap(_ recognizer: UITapGestureRecognizer) {
            guard !capturingRegion, let view = pdfView else { return }
            if let text = view.currentSelection?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
               !text.isEmpty {
                return
            }
            syncScaleBoundsIfNeeded(for: view)
            let fit = Double(view.scaleFactorForSizeToFit)
            guard fit > 0.01 else { return }
            let decision = PDFZoomPolicy.doubleTapTarget(
                currentScale: Double(view.scaleFactor),
                fitScale: fit,
                maxScale: Double(view.maxScaleFactor)
            )
            let tapInView = recognizer.location(in: view)
            let targetPage = view.page(for: tapInView, nearest: true)
            let pagePoint = targetPage.map { view.convert(tapInView, to: $0) }

            if decision.resetsToFit {
                wasZoomed = false
                Haptics.detent()
                Motion.springAnimate(duration: 0.28, damping: 0.9, animations: {
                    view.scaleFactor = CGFloat(decision.scale)
                }, completion: { [weak view] _ in
                    guard let view else { return }
                    let currentFit = Double(view.scaleFactorForSizeToFit)
                    if currentFit > 0.01, Double(view.scaleFactor) <= currentFit * 1.05 {
                        view.autoScales = true
                    }
                })
            } else {
                wasZoomed = true
                let targetScale = CGFloat(decision.scale)
                view.autoScales = false
                let focusRect: CGRect? = {
                    guard let page = targetPage, let pt = pagePoint, targetScale > 0 else { return nil }
                    let pageBounds = page.bounds(for: view.displayBox)
                    let rotated = (page.rotation % 180) != 0
                    let rawW = (rotated ? view.bounds.height : view.bounds.width) / targetScale
                    let rawH = (rotated ? view.bounds.width : view.bounds.height) / targetScale
                    let w = min(pageBounds.width, max(20, rawW))
                    let h = min(pageBounds.height, max(20, rawH))
                    let x = min(max(pageBounds.minX, pt.x - w / 2), max(pageBounds.minX, pageBounds.maxX - w))
                    let y = min(max(pageBounds.minY, pt.y - h / 2), max(pageBounds.minY, pageBounds.maxY - h))
                    return CGRect(x: x, y: y, width: w, height: h)
                }()
                Motion.springAnimate(duration: 0.28, damping: 0.9) {
                    view.scaleFactor = targetScale
                    if let page = targetPage, let focusRect {
                        view.go(to: focusRect, on: page)
                    }
                }
            }
        }
    }
}
#endif
