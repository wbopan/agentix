import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Native full-screen / sheet image viewer opened when tapping any image in the WebView transcript or composer.
struct MediaPreviewSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav: Nav?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let urls: [String]
    var onCaptureRegion: ((Attachment) -> Void)? = nil
    var onAnnotateRegion: ((DraftAnnotation, Attachment) -> Bool)? = nil
    @State private var index: Int
    @State private var images: [Int: PlatformImage] = [:]
    @State private var failed = Set<Int>()
    @State private var copied = false
    @State private var capturingRegion = false
    @State private var liveDragRect: CGRect?
    @State private var pendingBox: (rect: CGRect, containerSize: CGSize)?
    @State private var pinnedByIndex: [Int: [PinnedRegionMark]] = [:]
    @State private var viewportVersion = 0
    @State private var viewportTracker = ImageViewportTracker()

    private var canAnnotate: Bool {
        onAnnotateRegion != nil || onCaptureRegion != nil
    }

    init(
        urls: [String],
        initialIndex: Int = 0,
        onCaptureRegion: ((Attachment) -> Void)? = nil,
        onAnnotateRegion: ((DraftAnnotation, Attachment) -> Bool)? = nil
    ) {
        self.urls = urls
        self.onCaptureRegion = onCaptureRegion
        self.onAnnotateRegion = onAnnotateRegion
        let clamped = urls.isEmpty ? 0 : min(max(0, initialIndex), urls.count - 1)
        _index = State(initialValue: clamped)
    }

    private var currentImage: PlatformImage? { images[index] }

    private var currentTitle: String {
        guard urls.indices.contains(index) else { return "Image".localized }
        if urls.count > 1 { return "\(index + 1) / \(urls.count)" }
        return suggestedFilename(at: index)
    }

    private func suggestedFilename(at i: Int) -> String {
        guard urls.indices.contains(i) else { return "Image".localized }
        let raw = urls[i]
        let draftName: String? = if raw.hasPrefix("swarm://draft/") {
            ChatMediaCache.shared.draft(String(raw.dropFirst("swarm://draft/".count)))?.name
        } else {
            nil
        }
        return PreviewFilename.suggested(from: raw, draftName: draftName)
    }

    /// iPhone and iPad slide to the next picture; the Mac shows it at once, like Quick Look.
    private func page(by step: Int) {
        guard urls.indices.contains(index + step) else { return }
#if os(macOS)
        index += step
#else
        withAnimation(Motion.standard) { index += step }
#endif
    }

    private var showsNavArrows: Bool {
#if os(macOS)
        true
#else
        (Idiom.current == .pad)
#endif
    }

    private var arrowSize: CGFloat {
#if os(macOS)
        36
#else
        44
#endif
    }

    var body: some View {
        ZStack {
            Color.paper.ignoresSafeArea()
            if urls.isEmpty {
                ContentUnavailableView("Couldn't load image", systemImage: "photo")
            } else {
#if os(macOS)
                if urls.indices.contains(index) {
                    let url = urls[index]
                    ZStack {
                        if let img = images[index] {
                            ZoomableImageView(
                                image: img,
                                viewport: viewportTracker,
                                onDirectBox: canAnnotate ? { phase in
                                    handleDirectBox(phase)
                                } : nil
                            )
                            if let pins = pinnedByIndex[index], !pins.isEmpty {
                                PinnedRegionsOverlay(
                                    pins: pins,
                                    viewportVersion: viewportVersion,
                                    resolveRect: { pin, _ in
                                        viewportTracker.mapNormalizedImageToViewRect?(pin.normalizedRect)
                                    }
                                )
                            }
                        } else if failed.contains(index) {
                            ContentUnavailableView("Couldn't load image", systemImage: "photo")
                        } else {
                            ProgressView()
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(
                        MacMediaSwipeHost(
                            canPrevious: !capturingRegion && pendingBox == nil && index > 0,
                            canNext: !capturingRegion && pendingBox == nil && index + 1 < urls.count,
                            onPrevious: {
                                page(by: -1)
                            },
                            onNext: {
                                page(by: 1)
                            }
                        )
                    )
                    .task(id: url) { await load(index: index, url: url) }
                }
#else
                TabView(selection: $index) {
                    ForEach(Array(urls.enumerated()), id: \.offset) { i, url in
                        ZStack {
                            if let img = images[i] {
                                ZoomableImageView(
                                    image: img,
                                    viewport: i == index ? viewportTracker : nil,
                                    title: suggestedFilename(at: i),
                                    onCopy: { copy(img) },
                                    onSelectRegion: canAnnotate ? {
                                        withAnimation(Motion.quick) { capturingRegion = true }
                                    } : nil
                                )
                                if let pins = pinnedByIndex[i], !pins.isEmpty {
                                    PinnedRegionsOverlay(
                                        pins: pins,
                                        viewportVersion: viewportVersion,
                                        resolveRect: i == index ? { pin, _ in
                                            viewportTracker.mapNormalizedImageToViewRect?(pin.normalizedRect)
                                        } : nil
                                    )
                                }
                            } else if failed.contains(i) {
                                ContentUnavailableView("Couldn't load image", systemImage: "photo")
                            } else {
                                ProgressView()
                            }
                        }
                        .tag(i)
                        .task(id: url) { await load(index: i, url: url) }
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: urls.count > 1 ? .automatic : .never))
                .background(
                    IOSMediaTrackpadSwipeHost(
                        canPrevious: !capturingRegion && pendingBox == nil && index > 0,
                        canNext: !capturingRegion && pendingBox == nil && index + 1 < urls.count,
                        onPrevious: {
                            page(by: -1)
                        },
                        onNext: {
                            page(by: 1)
                        }
                    )
                )
#endif
            }

            if let live = liveDragRect {
                SpotlightBoxLayer(rect: live)
                    .allowsHitTesting(false)
            }

            if let pending = pendingBox, let img = currentImage {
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
                        surface: .modalSheet,
                        onCommit: { note in
                            commitRegion(pending.rect, in: pending.containerSize, image: img, note: note)
                        },
                        onCancel: {
                            withAnimation(Motion.quick) { pendingBox = nil }
                        }
                    )
                }
                .transition(.spatialPop(scale: 0.95, anchor: .top, reduceMotion: reduceMotion))
            }

            if capturingRegion, let img = currentImage {
                RegionCaptureOverlay(
                    handlesEscape: false,
                    surface: .modalSheet,
                    onCommitNote: { viewRect, size, note in
                        commitRegion(viewRect, in: size, image: img, note: note)
                    },
                    onCancel: {
                        withAnimation(Motion.quick) { capturingRegion = false }
                    }
                )
                .transition(.opacity)
            }

            if !capturingRegion, pendingBox == nil, showsNavArrows, urls.count > 1 {
                HStack {
                    if index > 0 {
                        navArrow("chevron.left") { page(by: -1) }
                            .accessibilityLabel("Previous image")
                            .transition(.spatialPop(scale: 0.78, anchor: .leading, reduceMotion: reduceMotion))
                    }
                    Spacer()
                    if index + 1 < urls.count {
                        navArrow("chevron.right") { page(by: 1) }
                            .accessibilityLabel("Next image")
                            .transition(.spatialPop(scale: 0.78, anchor: .trailing, reduceMotion: reduceMotion))
                    }
                }
                .padding(.horizontal, 16)
                .animatedSwap(index, animation: Motion.quick)
            }
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            ModalInspectorHeader {
                Group {
#if os(iOS)
                    Text(currentTitle)
                        .contentTransition(reduceMotion ? .identity : .numericText())
                        .animatedSwap(index, animation: Motion.standard)
#else
                    Text(currentTitle)
#endif
                }
                .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
            } trailing: {
                HStack(spacing: 8) {
                    if let img = currentImage {
                        ModalGlassCluster {
                            Button { copy(img) } label: {
                                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                                    .foregroundStyle(copied ? Color.green : Color.primary)
                                    .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                                    .frame(width: ModalMetrics.buttonSize - 4, height: ModalMetrics.buttonSize - 4)
                                    .hitArea(.circle)
                                    .animatedSwap(copied, animation: Motion.standard)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Copy image")

                            ModalGlassClusterDivider()

                            ShareLink(item: Image(platformImage: img), preview: SharePreview(currentTitle, image: Image(platformImage: img))) {
                                Image(systemName: "square.and.arrow.up")
                                    .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                                    .foregroundStyle(Color.primary)
                                    .frame(width: ModalMetrics.buttonSize - 4, height: ModalMetrics.buttonSize - 4)
                                    .hitArea(.circle)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Share image")

                            if canAnnotate {
                                ModalGlassClusterDivider()

                                Button {
                                    withAnimation(Motion.quick) {
                                        pendingBox = nil
                                        capturingRegion.toggle()
                                    }
                                } label: {
                                    Image(systemName: capturingRegion ? "xmark" : "viewfinder")
                                        .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                                        .foregroundStyle(capturingRegion ? Color.accentColor : Color.primary)
                                        .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                                        .frame(width: ModalMetrics.buttonSize - 4, height: ModalMetrics.buttonSize - 4)
                                        .hitArea(.circle)
                                }
                                .buttonStyle(.plain)
                                .help(capturingRegion ? "Cancel Selection" : "Select Region")
                                .accessibilityLabel(capturingRegion ? "Cancel Selection" : "Select Region")
                            }
                        }
                    }

                    ModalGlassCloseButton(bindCancelShortcut: false) { dismiss() }
                }
            }
        }
        .onAppear {
            nav?.keys.previewViewport = viewportTracker
            nav?.keys.previewCapturingRegion = capturingRegion
            viewportTracker.onViewportTransform = {
                viewportVersion &+= 1
            }
        }
        .onDisappear {
            if nav?.keys.previewViewport === viewportTracker {
                nav?.keys.previewViewport = nil
            }
            nav?.keys.previewCapturingRegion = false
        }
        .onReceive(NotificationCenter.default.publisher(for: .agentixComposerAnnotationsChanged)) { _ in
            for key in Array(pinnedByIndex.keys) {
                let next = PinnedRegionMark.prune(pinnedByIndex[key] ?? [])
                if next.isEmpty { pinnedByIndex.removeValue(forKey: key) }
                else { pinnedByIndex[key] = next }
            }
        }
        .onChange(of: capturingRegion) { _, capturing in
            nav?.keys.previewCapturingRegion = capturing
        }
        .onChange(of: index) { _, next in
            capturingRegion = false
            liveDragRect = nil
            pendingBox = nil
            if images[next] == nil {
                viewportTracker.mapViewRectToNormalizedImage = nil
                viewportTracker.mapNormalizedImageToViewRect = nil
                viewportTracker.zoomIn = nil
                viewportTracker.zoomOut = nil
                viewportTracker.resetZoom = nil
            }
        }
        .background {
            Group {
                Button(capturingRegion || pendingBox != nil ? "Cancel Selection" : "Done") {
                    if pendingBox != nil {
                        withAnimation(Motion.quick) { pendingBox = nil }
                    } else if capturingRegion {
                        withAnimation(Motion.quick) { capturingRegion = false }
                    } else {
                        dismiss()
                    }
                }
                .keyboardShortcut(.cancelAction)
                if !capturingRegion && pendingBox == nil {
                    if let img = currentImage {
                        Button("Copy Image") { copy(img) }
                            .keyboardShortcut("c", modifiers: .command)
                    }
                    Button("Previous") { page(by: -1) }
                        .keyboardShortcut(.leftArrow, modifiers: [])
                    Button("Next") { page(by: 1) }
                        .keyboardShortcut(.rightArrow, modifiers: [])
                }
            }
            .hidden()
        }
    }

    private func navArrow(_ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: showsNavArrows && arrowSize > 36 ? 17 : 15, weight: .semibold))
                .foregroundStyle(.primary)
                .frame(width: arrowSize, height: arrowSize)
                .glassControl(.circle)
        }
        .buttonStyle(.plain)
#if os(iOS)
        .contentShape(.circle)
        .padHoverHighlight()
#endif
    }

    private func copy(_ image: PlatformImage) {
        Pasteboard.copy(image)
        Haptics.copied()
        withAnimation(reduceMotion ? nil : Motion.standard) { copied = true }
        Task {
            try? await Task.sleep(for: .milliseconds(1200))
            withAnimation(reduceMotion ? nil : Motion.standard) { copied = false }
        }
    }

    private func handleDirectBox(_ phase: DirectBoxPhase) {
        switch phase {
        case .changed(let rect, _):
            pendingBox = nil
            liveDragRect = rect
        case .ended(let rect, let size):
            liveDragRect = nil
            withAnimation(Motion.quick) {
                pendingBox = (rect, size)
            }
        case .cancelled:
            liveDragRect = nil
        }
    }

    private func commitRegion(_ viewRect: CGRect, in containerSize: CGSize, image: PlatformImage, note: String) {
        withAnimation(Motion.quick) {
            capturingRegion = false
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
                filename: suggestedFilename(at: index)
              ) else { return }

        let filename = suggestedFilename(at: index)
        if let onAnnotateRegion {
            let ann = AnnotationCodec.makeRegion(
                source: .init(kind: "image", label: filename),
                rect: .init(normalized),
                attachmentID: "",
                attachmentName: attachment.name,
                note: note
            )
            if onAnnotateRegion(ann, attachment) {
                var list = pinnedByIndex[index] ?? []
                list.append(PinnedRegionMark(annotationID: ann.id, index: list.count + 1, normalizedRect: normalized))
                pinnedByIndex[index] = list
            }
        } else {
            onCaptureRegion?(attachment)
            dismiss()
        }
    }

    private func load(index i: Int, url: String) async {
        guard images[i] == nil else { return }
        let fullURL = MediaURLPolicy.strippingThumbQuery(from: url)

        if let apiPath = MediaURLPolicy.apiPath(from: fullURL), MediaURLPolicy.shouldRevalidateAPIPath(apiPath) {
            if let mem = ChatMediaCache.shared.cachedRemote(for: apiPath) {
                let decoded = await Task.detached(priority: .userInitiated) {
                    PlatformImage.decoded(mem.data)
                }.value
                guard !Task.isCancelled else { return }
                if let decoded { images[i] = decoded }
            } else if let disk = await ChatMediaCache.shared.cachedFileData(for: apiPath) {
                guard !Task.isCancelled else { return }
                let decoded = await Task.detached(priority: .userInitiated) {
                    PlatformImage.decoded(disk.data)
                }.value
                guard !Task.isCancelled else { return }
                if let decoded {
                    images[i] = decoded
                } else {
                    await ChatMediaCache.shared.removeCachedFile(for: apiPath)
                }
            }

            do {
                let result = try await ChatMediaCache.shared.fetchValidatedFile(apiPath: apiPath, api: model.api, timeout: 120)
                guard !Task.isCancelled else { return }
                switch result {
                case .notModified(let entry), .unchanged(let entry):
                    if images[i] == nil {
                        if let bytes = await Task.detached(priority: .userInitiated, operation: { try? Data(contentsOf: entry.fileURL) }).value,
                           let decoded = await Task.detached(priority: .userInitiated, operation: { PlatformImage.decoded(bytes) }).value {
                            guard !Task.isCancelled else { return }
                            images[i] = decoded
                        } else {
                            failed.insert(i)
                        }
                    }
                case .updated(let entry, let data, _):
                    let decoded = await Task.detached(priority: .userInitiated) {
                        PlatformImage.decoded(data)
                    }.value
                    guard !Task.isCancelled else { return }
                    if let decoded {
                        images[i] = decoded
                    } else {
                        if entry != nil { await ChatMediaCache.shared.removeCachedFile(for: apiPath) }
                        if images[i] == nil { failed.insert(i) }
                    }
                }
            } catch {
                guard !Task.isCancelled, !isCancellation(error) else { return }
                if images[i] == nil { failed.insert(i) }
            }
            return
        }

        guard let data = await ChatMediaCache.shared.loadImageData(for: fullURL, api: model.api) else {
            failed.insert(i)
            return
        }
        let decoded = await Task.detached(priority: .userInitiated) {
            PlatformImage.decoded(data)
        }.value
        if let decoded {
            images[i] = decoded
        } else {
            failed.insert(i)
        }
    }
}

/// Presents `MediaPreviewSheet` with a native thumbnail zoom transition on iPhone and iPad
/// (`.navigationTransition(.zoom)` from the tapped rect) while preserving the Mac modal sheet.
struct MediaPreviewPresentation: ViewModifier {
    @Binding var request: PreviewRequest?
    let nav: Nav
    let model: AppModel
    let onAnnotateRegion: (PreviewRequest, DraftAnnotation, Attachment) -> Bool

#if os(iOS)
    @Namespace private var zoomNamespace
    @State private var lastAnchorRect: CGRect = .zero
    private static let zoomID = "media-preview-source"

    private var activeRect: CGRect? {
        if let rect = request?.sourceRect, rect.width > 4, rect.height > 4 {
            return rect
        }
        return lastAnchorRect.width > 4 && lastAnchorRect.height > 4 ? lastAnchorRect : nil
    }
#endif

    func body(content: Content) -> some View {
#if os(macOS)
        content
            .sheet(item: $request) { req in
                MediaPreviewSheet(
                    urls: req.urls,
                    initialIndex: req.index,
                    onAnnotateRegion: { ann, att in
                        onAnnotateRegion(req, ann, att)
                    }
                )
                .modifier(PreviewShortcut(nav: nav))
                .environment(model)
                .sheetSize()
            }
#else
        let rect = activeRect ?? CGRect(x: 0, y: 0, width: 1, height: 1)
        content
            .overlay(alignment: .topLeading) {
                Color.clear
                    .frame(width: rect.width, height: rect.height)
                    .offset(x: rect.minX, y: rect.minY)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .matchedTransitionSource(id: Self.zoomID, in: zoomNamespace) { source in
                        source.clipShape(.rect(cornerRadius: Corner.block))
                    }
            }
            .onChange(of: request?.id) { _, _ in
                if let r = request?.sourceRect, r.width > 4, r.height > 4 {
                    lastAnchorRect = r
                }
            }
            .fullScreenCover(item: $request) { req in
                let preview = MediaPreviewSheet(
                    urls: req.urls,
                    initialIndex: req.index,
                    onAnnotateRegion: { ann, att in
                        onAnnotateRegion(req, ann, att)
                    }
                )
                .modifier(PreviewShortcut(nav: nav))
                .environment(model)

                if let r = req.sourceRect, r.width > 4, r.height > 4 {
                    preview.navigationTransition(.zoom(sourceID: Self.zoomID, in: zoomNamespace))
                } else {
                    preview
                }
            }
#endif
    }
}

#if os(iOS)
/// `UIScrollView`-backed zoomable image with pinch-to-zoom, double-tap zoom, native drag-out,
/// and long-press context menu (Copy Image / Select Region).
struct ZoomableImageView: UIViewRepresentable {
    let image: UIImage
    var viewport: ImageViewportTracker? = nil
    var title: String = "Image".localized
    var onCopy: (() -> Void)? = nil
    var onSelectRegion: (() -> Void)? = nil

    func makeUIView(context: Context) -> UIScrollView {
        let scroll = UIScrollView()
        scroll.delegate = context.coordinator
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 4
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.bouncesZoom = true
        scroll.backgroundColor = .clear

        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        imageView.isUserInteractionEnabled = true
        imageView.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(imageView)

        NSLayoutConstraint.activate([
            imageView.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            imageView.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
            imageView.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
            imageView.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
            imageView.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor),
        ])

        context.coordinator.scrollView = scroll
        context.coordinator.imageView = imageView
        context.coordinator.image = image
        context.coordinator.title = title
        context.coordinator.onCopy = onCopy
        context.coordinator.onSelectRegion = onSelectRegion
        context.coordinator.onViewportTransform = { [weak viewport] in
            viewport?.onViewportTransform?()
        }
        bindViewport(scroll: scroll, imageView: imageView)

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTap(_:)))
        tap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(tap)

        let drag = UIDragInteraction(delegate: context.coordinator)
        drag.isEnabled = true
        imageView.addInteraction(drag)
        imageView.addInteraction(UIContextMenuInteraction(delegate: context.coordinator))

        return scroll
    }

    func updateUIView(_ uiView: UIScrollView, context: Context) {
        if context.coordinator.imageView?.image !== image {
            context.coordinator.imageView?.image = image
            uiView.setZoomScale(1, animated: false)
        }
        context.coordinator.scrollView = uiView
        context.coordinator.image = image
        context.coordinator.title = title
        context.coordinator.onCopy = onCopy
        context.coordinator.onSelectRegion = onSelectRegion
        context.coordinator.onViewportTransform = { [weak viewport] in
            viewport?.onViewportTransform?()
        }
        if let imageView = context.coordinator.imageView {
            bindViewport(scroll: uiView, imageView: imageView)
        }
    }

    private func bindViewport(scroll: UIScrollView, imageView: UIImageView) {
        viewport?.mapViewRectToNormalizedImage = { [weak scroll, weak imageView, image] viewRect in
            guard let scroll, let imageView else { return nil }
            return PreviewImageMath.normalizedRectInZoomedViewport(
                selectionInViewport: viewRect,
                contentOffset: scroll.bounds.origin,
                zoomScale: scroll.zoomScale,
                imageViewUnscaledSize: imageView.bounds.size,
                imageSize: image.size
            )
        }
        viewport?.mapNormalizedImageToViewRect = { [weak scroll, weak imageView, image] normalized in
            guard let scroll, let imageView else { return nil }
            let fitted = PreviewImageMath.aspectFitRect(imageSize: image.size, in: imageView.bounds.size)
            guard fitted.width > 0, fitted.height > 0 else { return nil }
            let inImageView = CGRect(
                x: fitted.minX + normalized.minX * fitted.width,
                y: fitted.minY + normalized.minY * fitted.height,
                width: normalized.width * fitted.width,
                height: normalized.height * fitted.height
            )
            let inContent = imageView.convert(inImageView, to: scroll)
            return CGRect(
                x: inContent.minX - scroll.bounds.origin.x,
                y: inContent.minY - scroll.bounds.origin.y,
                width: inContent.width,
                height: inContent.height
            )
        }
        viewport?.zoomIn = { [weak scroll] in
            guard let scroll else { return }
            let next = min(scroll.maximumZoomScale, max(scroll.minimumZoomScale, scroll.zoomScale * 1.35))
            if abs(next - scroll.zoomScale) > 0.01 {
                scroll.setZoomScale(next, animated: true)
                Haptics.selection()
            } else {
                Haptics.detent()
            }
        }
        viewport?.zoomOut = { [weak scroll] in
            guard let scroll else { return }
            let next = max(scroll.minimumZoomScale, scroll.zoomScale / 1.35)
            if abs(next - scroll.zoomScale) > 0.01 {
                scroll.setZoomScale(next, animated: true)
                if next <= 1.02 { Haptics.detent() } else { Haptics.selection() }
            } else {
                Haptics.detent()
            }
        }
        viewport?.resetZoom = { [weak scroll] in
            guard let scroll else { return }
            if scroll.zoomScale > 1.02 {
                scroll.setZoomScale(1, animated: true)
            }
            Haptics.detent()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor
    final class Coordinator: NSObject, UIScrollViewDelegate, UIDragInteractionDelegate, UIContextMenuInteractionDelegate {
        weak var scrollView: UIScrollView?
        weak var imageView: UIImageView?
        var image: UIImage?
        var title: String = "Image".localized
        var onCopy: (() -> Void)?
        var onSelectRegion: (() -> Void)?
        var onViewportTransform: (() -> Void)?
        private var beganZoomed = false

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            imageView
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            onViewportTransform?()
        }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            onViewportTransform?()
        }

        func scrollViewWillBeginZooming(_ scrollView: UIScrollView, with view: UIView?) {
            beganZoomed = scrollView.zoomScale > 1.05
        }

        func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
            if beganZoomed && scale <= 1.02 {
                Haptics.detent()
            }
            beganZoomed = false
        }

        @objc func doubleTap(_ recognizer: UITapGestureRecognizer) {
            guard let scroll = recognizer.view as? UIScrollView else { return }
            if scroll.zoomScale > 1.05 {
                Haptics.detent()
                scroll.setZoomScale(1, animated: true)
            } else {
                let point = recognizer.location(in: imageView)
                let targetScale: CGFloat = 2.5
                let w = scroll.bounds.width / targetScale
                let h = scroll.bounds.height / targetScale
                let rect = CGRect(x: point.x - w / 2, y: point.y - h / 2, width: w, height: h)
                scroll.zoom(to: rect, animated: true)
            }
        }

        private func fittedImagePreview() -> UITargetedPreview? {
            guard let imageView, imageView.window != nil, let image else { return nil }
            let bounds = imageView.bounds
            guard bounds.width > 0, bounds.height > 0, image.size.width > 0, image.size.height > 0 else {
                return nil
            }
            let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
            let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
            var rect = CGRect(
                x: bounds.midX - size.width / 2,
                y: bounds.midY - size.height / 2,
                width: size.width,
                height: size.height
            )
            if let scrollView {
                let visible = scrollView.convert(scrollView.bounds, to: imageView)
                let clipped = rect.intersection(visible)
                if !clipped.isNull, clipped.width > 10, clipped.height > 10 {
                    rect = clipped
                }
            }
            let params = UIPreviewParameters()
            params.backgroundColor = .clear
            params.visiblePath = UIBezierPath(roundedRect: rect, cornerRadius: Corner.row)
            return UITargetedPreview(view: imageView, parameters: params)
        }

        func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: any UIDragSession) -> [UIDragItem] {
            guard let image, (scrollView?.zoomScale ?? 1) <= 1.05 else { return [] }
            let provider = NSItemProvider(object: image)
            provider.suggestedName = PreviewFilename.sanitize(title)
            let item = UIDragItem(itemProvider: provider)
            item.localObject = image
            return [item]
        }

        func dragInteraction(_ interaction: UIDragInteraction, previewForLifting item: UIDragItem, session: any UIDragSession) -> UITargetedDragPreview? {
            guard let targeted = fittedImagePreview() else { return nil }
            return UITargetedDragPreview(view: targeted.view, parameters: targeted.parameters)
        }

        func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction,
            previewForHighlightingMenuWithConfiguration configuration: UIContextMenuConfiguration
        ) -> UITargetedPreview? {
            fittedImagePreview()
        }

        func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction,
            configurationForMenuAtLocation location: CGPoint
        ) -> UIContextMenuConfiguration? {
            guard let image else { return nil }
            return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
                var actions: [UIAction] = [
                    UIAction(title: "Copy Image".localized, image: UIImage(systemName: "doc.on.doc")) { _ in
                        if let onCopy = self?.onCopy {
                            onCopy()
                        } else {
                            Pasteboard.copy(image)
                            Haptics.copied()
                        }
                    },
                ]
                if let onSelectRegion = self?.onSelectRegion {
                    actions.append(UIAction(title: "Select Region".localized, image: UIImage(systemName: "viewfinder")) { _ in
                        onSelectRegion()
                    })
                }
                return UIMenu(children: actions)
            }
        }
    }
}
#endif
