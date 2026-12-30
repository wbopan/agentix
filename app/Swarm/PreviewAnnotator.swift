import AgentixCore
import CoreGraphics
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Shared preview annotation primitives for Web, Image, and PDF previews:
// 1. Text selection -> floating Liquid Glass `Reply` capsule directly above selection (immediately typable, mic + submit).
// 2. Box region capture -> spotlight-dimmed crop + matching `Reply` capsule -> persistent numbered pin + composer shelf.

struct PreviewTextSelection: Equatable, Sendable {
    var text: String
    var before: String = ""
    var after: String = ""
    var page: Int? = nil
    /// Selection's first-line bounding rectangle in the preview container's top-left coordinate space.
    var anchorRect: CGRect? = nil
}

/// Persistent numbered region pin drawn over an open Image, HTML, or PDF preview after committing a box.
struct PinnedRegionMark: Identifiable, Equatable, Sendable {
    let id = UUID()
    let annotationID: String
    var index: Int
    /// Normalized `[0, 1]` box in image/page/viewport coordinates (interpreted by the surface's resolver).
    let normalizedRect: CGRect
    /// Optional page-local coordinates (for PDF) or capture scroll offset (for Web).
    var pageIndex: Int? = nil
    var pageRect: CGRect? = nil
    var scrollOrigin: CGPoint? = nil

    /// Removes pins whose backing annotation was removed or sent, and renumbers the remaining pins 1…N.
    @MainActor
    static func prune(_ pins: [PinnedRegionMark]) -> [PinnedRegionMark] {
        let kept = pins.filter { ChatMediaCache.shared.isAnnotationActive($0.annotationID) }
        return kept.enumerated().map { idx, pin in
            var copy = pin
            copy.index = idx + 1
            return copy
        }
    }
}

enum DirectBoxPhase: Sendable {
    case changed(CGRect, CGSize)
    case ended(CGRect, CGSize)
    case cancelled
}

/// Bridges `ZoomableImageView` (macOS NSScrollView / iOS UIScrollView) to `RegionCaptureOverlay`
/// so dragged container rectangles map accurately into full-resolution image coordinates even while zoomed.
@MainActor
final class ImageViewportTracker {
    var mapViewRectToNormalizedImage: ((CGRect) -> CGRect?)?
    var mapNormalizedImageToViewRect: ((CGRect) -> CGRect?)?
    var onViewportTransform: (() -> Void)?
    var zoomIn: (() -> Void)?
    var zoomOut: (() -> Void)?
    var resetZoom: (() -> Void)?
}

/// Renders a single expanded spotlight context image around a normalized `[0, 1]` selection rectangle.
enum PreviewSpotlightRenderer {
    static func render(source: CGImage, normalizedSelection: CGRect, filename: String) -> Attachment? {
        let imgW = CGFloat(source.width)
        let imgH = CGFloat(source.height)
        guard imgW >= PreviewSpotlight.minSelectionPixels,
              imgH >= PreviewSpotlight.minSelectionPixels else { return nil }

        let selPx = CGRect(
            x: normalizedSelection.minX * imgW,
            y: normalizedSelection.minY * imgH,
            width: normalizedSelection.width * imgW,
            height: normalizedSelection.height * imgH
        )
        guard let layout = PreviewSpotlight.compute(selection: selPx, imageSize: CGSize(width: imgW, height: imgH)),
              let cropped = source.cropping(to: layout.cropRect) else { return nil }

        let longEdge = CGFloat(max(cropped.width, cropped.height))
        let scale = longEdge > ImagePrep.maxLongEdge ? (ImagePrep.maxLongEdge / longEdge) : 1
        let outW = max(1, Int((CGFloat(cropped.width) * scale).rounded()))
        let outH = max(1, Int((CGFloat(cropped.height) * scale).rounded()))

        guard let ctx = CGContext(
            data: nil,
            width: outW,
            height: outH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }

        ctx.interpolationQuality = .high
        ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: outW, height: outH))

        // Convert top-left highlight coordinates into CGContext's bottom-left coordinate space.
        let hl = CGRect(
            x: layout.highlightRect.minX * scale,
            y: CGFloat(outH) - layout.highlightRect.maxY * scale,
            width: layout.highlightRect.width * scale,
            height: layout.highlightRect.height * scale
        )
        let cornerR = min(6, min(hl.width, hl.height) * 0.15)
        let hlPath = CGPath(roundedRect: hl, cornerWidth: cornerR, cornerHeight: cornerR, transform: nil)

        // Subtle dim outside the selection box while keeping the selected region at full brightness.
        ctx.saveGState()
        let dimPath = CGMutablePath()
        dimPath.addRect(CGRect(x: 0, y: 0, width: outW, height: outH))
        dimPath.addPath(hlPath)
        ctx.addPath(dimPath)
        ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 0.30))
        ctx.fillPath(using: .evenOdd)
        ctx.restoreGState()

        // Crisp high-contrast border (white outer halo + vivid red frame) visible on light and dark content.
        let lineW = max(2, min(4, CGFloat(max(outW, outH)) * 0.0032))
        ctx.saveGState()
        ctx.addPath(hlPath)
        ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.85))
        ctx.setLineWidth(lineW + 2)
        ctx.strokePath()
        ctx.addPath(hlPath)
        ctx.setStrokeColor(CGColor(red: 1, green: 0.231, blue: 0.188, alpha: 1))
        ctx.setLineWidth(lineW)
        ctx.strokePath()
        ctx.restoreGState()

        guard let outImage = ctx.makeImage(),
              let jpeg = encodeJPEG(outImage) else { return nil }
        let safeName = sanitizedFilename(filename)
        return ImagePrep.normalize(data: jpeg, name: safeName, mime: "image/jpeg")
    }

    /// Returns an upright `CGImage` suitable for top-left pixel cropping on both macOS and iOS.
    @MainActor
    static func uprightCGImage(from image: PlatformImage) -> CGImage? {
#if os(macOS)
        if let cg = image.cgImage { return cg }
        let size = image.size
        guard size.width > 0, size.height > 0 else { return nil }
        let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int(size.width.rounded()),
            pixelsHigh: Int(size.height.rounded()),
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        )
        guard let rep else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        image.draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        return rep.cgImage
#else
        if image.imageOrientation == .up, let cg = image.cgImage {
            return cg
        }
        let format = UIGraphicsImageRendererFormat()
        format.scale = image.scale
        format.opaque = false
        let rendered = UIGraphicsImageRenderer(size: image.size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: image.size))
        }
        return rendered.cgImage
#endif
    }

    private static func encodeJPEG(_ cgImage: CGImage) -> Data? {
#if os(macOS)
        PlatformImage.jpegData(of: cgImage, compressionQuality: 0.85)
#else
        UIImage(cgImage: cgImage).jpegData(compressionQuality: 0.85)
#endif
    }

    private static func sanitizedFilename(_ raw: String) -> String {
        let base = ((raw as NSString).deletingPathExtension)
            .replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-._"))
        let stem = base.isEmpty ? "region" : String(base.prefix(34))
        let tag = String(UUID().uuidString.prefix(4).lowercased())
        return "snip-\(stem)-\(tag).jpg"
    }
}

// MARK: - Drag-to-Select Region Overlay

/// Interactive region-capture overlay mounted over Web, Image, or PDF previews.
/// Drag to draw a selection box (live spotlight cutout) and release to open the floating Liquid Glass
/// note input right at the box's top-left edge (or deliver immediately if `onCommitNote` is nil).
struct RegionCaptureOverlay: View {
    @Environment(Nav.self) private var envNav: Nav?
    var handlesEscape: Bool = true
    var surface: InlineReplyVoiceHandle.Surface = .pane
    /// Top inset reserved for an overlapping translucent macOS header bar (`MacChatHeaderBar`).
    var topInset: CGFloat = 0
    var onInteractionChanged: ((Bool) -> Void)? = nil
    var onCommitNote: ((_ viewRect: CGRect, _ containerSize: CGSize, _ note: String) -> Void)? = nil
    var onCapture: ((_ viewRect: CGRect, _ containerSize: CGSize) -> Void)? = nil
    let onCancel: () -> Void

    @State private var startPoint: CGPoint?
    @State private var currentPoint: CGPoint?
    @State private var pendingRect: CGRect?
    @State private var pendingSize: CGSize = .zero
    @State private var registeredInlineReply = false

    private var activeRect: CGRect? {
        if let pendingRect { return pendingRect }
        guard let a = startPoint, let b = currentPoint else { return nil }
        let rect = CGRect(
            x: min(a.x, b.x),
            y: min(a.y, b.y),
            width: abs(b.x - a.x),
            height: abs(b.y - a.y)
        )
        return (rect.width >= 4 || rect.height >= 4) ? rect : nil
    }

    var body: some View {
        GeometryReader { geo in
            let size = geo.size
            ZStack {
                if let rect = activeRect {
                    SpotlightBoxLayer(rect: rect)
                        .allowsHitTesting(false)
                } else {
                    Color.black.opacity(0.14)
                        .allowsHitTesting(false)
                }

                if pendingRect == nil {
#if os(macOS)
                    CrosshairCursorView()
#else
                    RegionCaptureTouchHost(
                        onDragChanged: { start, current in
                            if startPoint == nil { onInteractionChanged?(true) }
                            startPoint = clamp(start, in: size)
                            currentPoint = clamp(current, in: size)
                        },
                        onDragEnded: { start, end in
                            finishDrag(from: start, to: end, in: size)
                        },
                        onTapCancel: {
                            startPoint = nil
                            currentPoint = nil
                            onInteractionChanged?(false)
                            onCancel()
                        }
                    )
#endif
                } else {
                    // Tapping outside the pending spotlight box cancels it cleanly.
                    Color.hitFill
                        .contentShape(Rectangle())
                        .onTapGesture {
                            pendingRect = nil
                            onInteractionChanged?(false)
                            onCancel()
                        }
                }

                if let rect = pendingRect, let onCommitNote {
                    FloatingRegionNoteBar(
                        anchorRect: rect,
                        containerSize: size,
                        topLimit: topInset + 8,
                        surface: surface,
                        onCommit: { note in
                            let committedRect = rect
                            let committedSize = pendingSize
                            pendingRect = nil
                            onInteractionChanged?(false)
                            onCommitNote(committedRect, committedSize, note)
                        },
                        onCancel: {
                            pendingRect = nil
                            onInteractionChanged?(false)
                            onCancel()
                        }
                    )
                }
            }
            .frame(width: size.width, height: size.height)
#if os(macOS)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .local)
                    .onChanged { value in
                        guard pendingRect == nil else { return }
                        if startPoint == nil {
                            startPoint = clamp(value.startLocation, in: size)
                            onInteractionChanged?(true)
                        }
                        currentPoint = clamp(value.location, in: size)
                    }
                    .onEnded { value in
                        guard pendingRect == nil else { return }
                        let start = startPoint ?? clamp(value.startLocation, in: size)
                        finishDrag(from: start, to: value.location, in: size)
                    }
            )
#endif
        }
        .background {
            if handlesEscape {
                Button("Cancel Selection") {
                    pendingRect = nil
                    onInteractionChanged?(false)
                    onCancel()
                }
                .keyboardShortcut(.cancelAction)
                .hidden()
            }
        }
        .onAppear {
            if !registeredInlineReply, let envNav {
                registeredInlineReply = true
                envNav.keys.inlineReplyOpenCount += 1
            }
        }
        .onDisappear {
            if registeredInlineReply, let envNav {
                registeredInlineReply = false
                envNav.keys.inlineReplyOpenCount = max(0, envNav.keys.inlineReplyOpenCount - 1)
            }
        }
    }

    private func finishDrag(from rawStart: CGPoint, to rawEnd: CGPoint, in size: CGSize) {
        let start = clamp(rawStart, in: size)
        let end = clamp(rawEnd, in: size)
        let rect = CGRect(
            x: min(start.x, end.x),
            y: min(start.y, end.y),
            width: abs(end.x - start.x),
            height: abs(end.y - start.y)
        )
        startPoint = nil
        currentPoint = nil
        guard rect.width >= 12, rect.height >= 12 else {
            onInteractionChanged?(false)
            onCancel()
            return
        }
        if onCommitNote != nil {
            pendingRect = rect
            pendingSize = size
            onInteractionChanged?(true)
        } else {
            onInteractionChanged?(false)
            onCapture?(rect, size)
        }
    }

    private func clamp(_ p: CGPoint, in size: CGSize) -> CGPoint {
        let minY = min(max(0, topInset), size.height)
        return CGPoint(
            x: min(max(0, p.x), size.width),
            y: min(max(minY, p.y), size.height)
        )
    }
}

/// Reusable spotlight cutout + red selection border drawn during live region drags and pending note entry.
struct SpotlightBoxLayer: View {
    let rect: CGRect

    var body: some View {
        ZStack {
            SpotlightCutoutShape(cutout: rect, cornerRadius: Corner.mark)
                .fill(Color.black.opacity(0.28), style: FillStyle(eoFill: true))
            RoundedRectangle(cornerRadius: Corner.mark, style: .continuous)
                .strokeBorder(Color.white.opacity(0.88), lineWidth: 3)
                .frame(width: rect.width, height: rect.height)
                .position(x: rect.midX, y: rect.midY)
            RoundedRectangle(cornerRadius: Corner.mark, style: .continuous)
                .strokeBorder(Color.red, lineWidth: 2)
                .frame(width: rect.width, height: rect.height)
                .position(x: rect.midX, y: rect.midY)
        }
    }
}

/// Renders persistent numbered red pins for committed region annotations while a preview stays open.
struct PinnedRegionsOverlay: View {
    let pins: [PinnedRegionMark]
    var viewportVersion: Int = 0
    var resolveRect: ((PinnedRegionMark, CGSize) -> CGRect?)? = nil

    var body: some View {
        let _ = viewportVersion
        GeometryReader { geo in
            let size = geo.size
            let viewport = CGRect(origin: .zero, size: size)
            ZStack {
                ForEach(pins) { pin in
                    if let r = resolvedRect(for: pin, in: size),
                       r.width >= 4, r.height >= 4,
                       r.intersects(viewport) {
                        ZStack(alignment: .topLeading) {
                            RoundedRectangle(cornerRadius: Corner.mark, style: .continuous)
                                .fill(Color.red.opacity(0.08))
                                .overlay(
                                    RoundedRectangle(cornerRadius: Corner.mark, style: .continuous)
                                        .strokeBorder(Color.white.opacity(0.85), lineWidth: 2.5)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: Corner.mark, style: .continuous)
                                        .strokeBorder(Color.red, lineWidth: 1.5)
                                )
                                .frame(width: max(8, r.width), height: max(8, r.height))

                            Text("\(pin.index)")
                                .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                                .foregroundStyle(.white)
                                .frame(width: 20, height: 20)
                                .background(Color.red, in: .circle)
                                .overlay(Circle().strokeBorder(Color.white, lineWidth: 1.5))
                                .offset(x: -9, y: -9)
                        }
                        .position(x: r.midX, y: r.midY)
                    }
                }
            }
            .clipped()
        }
        .allowsHitTesting(false)
    }

    private func resolvedRect(for pin: PinnedRegionMark, in size: CGSize) -> CGRect? {
        if let resolveRect { return resolveRect(pin, size) }
        return CGRect(
            x: pin.normalizedRect.minX * size.width,
            y: pin.normalizedRect.minY * size.height,
            width: pin.normalizedRect.width * size.width,
            height: pin.normalizedRect.height * size.height
        )
    }
}

/// Floating Liquid Glass `Reply` capsule anchored directly above a drawn region box,
/// matching the Claude Duet inline text-selection Reply capsule (immediately typable, mic + submit).
struct FloatingRegionNoteBar: View {
    @Environment(AppModel.self) private var model: AppModel?
    @Environment(Nav.self) private var nav: Nav?

    let anchorRect: CGRect
    let containerSize: CGSize
    var topLimit: CGFloat = 8
    var surface: InlineReplyVoiceHandle.Surface = .pane
    var apiProvider: (() -> API?)? = nil
    var sessionIDProvider: (() -> String?)? = nil
    let onCommit: (String) -> Void
    let onCancel: () -> Void

    @State private var note = ""
    @State private var voice = InlineVoiceSession()
    @State private var isInputFocused = false
    @State private var focusToken = UUID().uuidString
    @State private var registeredInlineReply = false
    @State private var voiceHandle: InlineReplyVoiceHandle?
    @State private var measuredHeight: CGFloat = 0
    @State private var observedKeyboardInset: CGFloat = 0

    private var isTouch: Bool {
#if os(iOS)
        !HardwareKeyboard.isConnected
#else
        false
#endif
    }

    var body: some View {
        let effectiveBottom = observedKeyboardInset > 1
            ? max(topLimit + InlineReplyLayout.touchHeight, containerSize.height - observedKeyboardInset - InlineReplyLayout.edgePadding)
            : containerSize.height - InlineReplyLayout.edgePadding
        let maxBarHeight = InlineReplyLayout.resolvedMaxHeight(
            containerHeight: containerSize.height,
            topLimit: topLimit,
            bottomLimit: effectiveBottom,
            isTouch: isTouch
        )
        let placement = InlineReplyLayout.place(
            containerSize: containerSize,
            selectionRect: anchorRect,
            topLimit: topLimit,
            bottomLimit: effectiveBottom,
            isTouch: isTouch,
            height: measuredHeight > 0 ? measuredHeight : nil
        )
        ZStack {
            IOSInlineKeyboardOverlapProbe(overlap: $observedKeyboardInset)
                .frame(width: containerSize.width, height: containerSize.height)
                .allowsHitTesting(false)
            InlineReplyBar(
                text: $note,
                selectionText: "",
                focusToken: focusToken,
                autoFocus: true,
                isTouch: isTouch,
                maxHeight: maxBarHeight,
                voice: voice,
                onCopySelection: {},
                onSubmit: { commit(note) },
                onCancel: {
                    voice.cancel()
                    onCancel()
                },
                onFocusChanged: { focused in
                    isInputFocused = focused
                },
                onHeightChanged: { nextHeight in
                    if abs(measuredHeight - nextHeight) > 0.5 {
                        measuredHeight = nextHeight
                    }
                }
            )
            .frame(width: placement.size.width, height: placement.size.height)
            .position(
                x: placement.origin.x + placement.size.width / 2,
                y: placement.origin.y + placement.size.height / 2
            )
            .animation(Motion.quick, value: observedKeyboardInset)
        }
        .frame(width: containerSize.width, height: containerSize.height)
        .transition(.opacity.combined(with: .scale(scale: 0.94)))
        .onAppear {
            if !registeredInlineReply, let nav {
                registeredInlineReply = true
                nav.keys.inlineReplyOpenCount += 1
            }
            wireVoice()
            registerVoiceHandle()
        }
        .onDisappear {
            if registeredInlineReply, let nav {
                registeredInlineReply = false
                nav.keys.inlineReplyOpenCount = max(0, nav.keys.inlineReplyOpenCount - 1)
            }
            if let handle = voiceHandle {
                nav?.unregisterInlineReply(handle.id)
                voiceHandle = nil
            }
            voice.cancel()
            nav?.syncVoiceRecordingState()
        }
    }

    private func wireVoice() {
        voice.apiProvider = apiProvider ?? { [weak model] in model?.api }
        voice.sessionIDProvider = sessionIDProvider ?? { [weak nav] in nav?.active }
        voice.onWillStart = { [weak nav] in
            nav?.suspendAllComposerVoice()
        }
        voice.onPhaseChanged = { [weak nav] _ in
            nav?.syncVoiceRecordingState()
        }
        voice.onTextUpdate = { next in note = next }
        voice.onCommitFinal = { finalNote in commit(finalNote) }
    }

    private func registerVoiceHandle() {
        guard let nav else { return }
        let handle = voiceHandle ?? InlineReplyVoiceHandle(
            surface: surface,
            isFocused: { isInputFocused },
            isRecording: { voice.phase == .recording },
            isActive: { voice.isActive },
            toggleVoice: { voice.toggle(currentText: note) },
            startVoice: { voice.start(currentText: note) },
            stopVoice: { commitOnFinal in voice.stop(commitOnFinal: commitOnFinal) },
            cancelVoice: { voice.cancel() }
        )
        handle.surface = surface
        handle.isFocused = { isInputFocused }
        handle.isRecording = { voice.phase == .recording }
        handle.isActive = { voice.isActive }
        handle.toggleVoice = { voice.toggle(currentText: note) }
        handle.startVoice = { voice.start(currentText: note) }
        handle.stopVoice = { commitOnFinal in voice.stop(commitOnFinal: commitOnFinal) }
        handle.cancelVoice = { voice.cancel() }
        voiceHandle = handle
        nav.registerInlineReply(handle)
    }

    private func commit(_ value: String) {
        onCommit(value)
    }
}

#if os(macOS)
/// Tracks the Option (`⌥`) modifier key inside a visible macOS preview pane so holding `⌥`
/// enables instant image-style region box dragging over HTML/Webpages and PDFs without mode switching.
struct OptionKeyMonitorView: NSViewRepresentable {
    var topInset: CGFloat = 0
    let onChange: (Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(topInset: topInset, onChange: onChange) }
    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        context.coordinator.start(for: view)
        return view
    }
    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.topInset = topInset
        context.coordinator.onChange = onChange
    }
    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.stop()
    }

    @MainActor
    final class Coordinator {
        var topInset: CGFloat
        var onChange: (Bool) -> Void
        private nonisolated(unsafe) var monitor: Any?
        private nonisolated(unsafe) var resignAppObserver: NSObjectProtocol?
        private nonisolated(unsafe) var resignKeyObserver: NSObjectProtocol?
        private weak var hostView: NSView?
        private var lastOption = false

        init(topInset: CGFloat, onChange: @escaping (Bool) -> Void) {
            self.topInset = topInset
            self.onChange = onChange
        }

        func start(for view: NSView) {
            hostView = view
            monitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
                MainActor.assumeIsolated {
                    guard let self, let hv = self.hostView, let win = hv.window else { return }
                    let rawOpt = event.modifierFlags.contains(.option)
                    let active: Bool
                    if rawOpt {
                        let pointerInHost = hv.convert(win.mouseLocationOutsideOfEventStream, from: nil)
                        let topY = hv.isFlipped ? pointerInHost.y : (hv.bounds.height - pointerInHost.y)
                        active = win.isKeyWindow && hv.bounds.contains(pointerInHost) && topY >= self.topInset
                    } else {
                        active = false
                    }
                    if active != self.lastOption {
                        self.lastOption = active
                        self.onChange(active)
                    }
                }
                return event
            }
            resignAppObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didResignActiveNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.clearOption() }
            }
            resignKeyObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didResignKeyNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.clearOption() }
            }
        }

        private func clearOption() {
            guard lastOption else { return }
            lastOption = false
            onChange(false)
        }

        func stop() {
            if let monitor {
                NSEvent.removeMonitor(monitor)
                self.monitor = nil
            }
            if let resignAppObserver {
                NotificationCenter.default.removeObserver(resignAppObserver)
                self.resignAppObserver = nil
            }
            if let resignKeyObserver {
                NotificationCenter.default.removeObserver(resignKeyObserver)
                self.resignKeyObserver = nil
            }
        }

        deinit {
            if let monitor { NSEvent.removeMonitor(monitor) }
            if let resignAppObserver { NotificationCenter.default.removeObserver(resignAppObserver) }
            if let resignKeyObserver { NotificationCenter.default.removeObserver(resignKeyObserver) }
        }
    }
}
#endif

private struct SpotlightCutoutShape: Shape {
    let cutout: CGRect
    let cornerRadius: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.addRect(rect)
        path.addRoundedRect(in: cutout, cornerSize: CGSize(width: cornerRadius, height: cornerRadius), style: .continuous)
        return path
    }
}

#if os(macOS)
private struct CrosshairCursorView: NSViewRepresentable {
    func makeNSView(context: Context) -> CursorView { CursorView() }
    func updateNSView(_ nsView: CursorView, context: Context) {}

    final class CursorView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func resetCursorRects() {
            addCursorRect(bounds, cursor: .crosshair)
        }
    }
}
#else
/// Concrete `UIView` hit target for `RegionCaptureOverlay` so `DrawerPanGesture` yields only when
/// a touch actually lands on a visible, interactive region-capture surface (never stuck globally when hidden).
final class RegionCaptureUIView: UIView {
    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = true
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }
}

private struct RegionCaptureTouchHost: UIViewRepresentable {
    let onDragChanged: (CGPoint, CGPoint) -> Void
    let onDragEnded: (CGPoint, CGPoint) -> Void
    let onTapCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onDragChanged: onDragChanged, onDragEnded: onDragEnded, onTapCancel: onTapCancel)
    }

    func makeUIView(context: Context) -> RegionCaptureUIView {
        let view = RegionCaptureUIView()
        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePan(_:)))
        pan.minimumNumberOfTouches = 1
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        view.addGestureRecognizer(pan)

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleTap(_:)))
        tap.numberOfTapsRequired = 1
        tap.require(toFail: pan)
        view.addGestureRecognizer(tap)
        return view
    }

    func updateUIView(_ uiView: RegionCaptureUIView, context: Context) {
        context.coordinator.onDragChanged = onDragChanged
        context.coordinator.onDragEnded = onDragEnded
        context.coordinator.onTapCancel = onTapCancel
    }

    @MainActor
    final class Coordinator: NSObject {
        var onDragChanged: (CGPoint, CGPoint) -> Void
        var onDragEnded: (CGPoint, CGPoint) -> Void
        var onTapCancel: () -> Void
        private var startPoint: CGPoint?

        init(
            onDragChanged: @escaping (CGPoint, CGPoint) -> Void,
            onDragEnded: @escaping (CGPoint, CGPoint) -> Void,
            onTapCancel: @escaping () -> Void
        ) {
            self.onDragChanged = onDragChanged
            self.onDragEnded = onDragEnded
            self.onTapCancel = onTapCancel
        }

        @objc func handlePan(_ pan: UIPanGestureRecognizer) {
            guard let view = pan.view else { return }
            let loc = pan.location(in: view)
            switch pan.state {
            case .began:
                startPoint = loc
                onDragChanged(loc, loc)
            case .changed:
                let start = startPoint ?? loc
                onDragChanged(start, loc)
            case .ended:
                let start = startPoint ?? loc
                startPoint = nil
                onDragEnded(start, loc)
            case .cancelled, .failed:
                startPoint = nil
                onTapCancel()
            default:
                break
            }
        }

        @objc func handleTap(_ tap: UITapGestureRecognizer) {
            guard tap.state == .ended else { return }
            onTapCancel()
        }
    }
}
#endif

// MARK: - Unified Native Liquid Glass Inline Reply Capsule (Claude Duet style)

/// Live selection anchor reported by WebKit (`Chat`, `FileViewer`, `Artifact`) for rendering the
/// floating Liquid Glass `Reply` capsule natively above `WKWebView`.
struct WebSelectionAnchor: Equatable {
    let text: String
    let rect: CGRect
    let topLimit: CGFloat
    let bottomLimit: CGFloat
    let source: DraftAnnotation.Source
    let preserveWhitespace: Bool
    let isTouch: Bool
    let sessionId: String?
}

/// Observable per-host bridge state connecting JS selection coordinates to the native Liquid Glass
/// inline `Reply` capsule without causing `ChatView` or `ArtifactPaneView` to re-evaluate.
@Observable @MainActor
final class SelectionAnchorModel {
    var current: WebSelectionAnchor?
    var selectionGeneration = 0
    var hasUserInput = false
    var isVoiceActive = false
    var keyboardInset: CGFloat = 0
    var seedKeySeq = 0
    var dismissSeq = 0

    @ObservationIgnored private var pendingSeedBuffer = ""
    @ObservationIgnored private var sentHighlight = false
    @ObservationIgnored private var isInputFocused = false
    @ObservationIgnored private var lastFocusTransferUptime: TimeInterval = 0
    @ObservationIgnored var apiProvider: (() -> API?)?
    @ObservationIgnored var sessionIDProvider: (() -> String?)?
    @ObservationIgnored var onWillStartVoice: (() -> Void)?
    @ObservationIgnored var onVoiceRecordingChanged: ((Bool) -> Void)?
    @ObservationIgnored var voiceSurface: InlineReplyVoiceHandle.Surface = .mainChat
    @ObservationIgnored private(set) var activeVoiceHandle: InlineReplyVoiceHandle?
    @ObservationIgnored var onPresenceChanged: ((Bool) -> Void)?
    @ObservationIgnored var onHitRectChanged: ((CGRect?) -> Void)?
    @ObservationIgnored var onHighlightChanged: ((Bool) -> Void)?
    @ObservationIgnored var onCopy: ((String) -> Void)?
    @ObservationIgnored var onCommit: ((WebSelectionAnchor, String) -> Bool)?
    @ObservationIgnored var onClearSelection: (() -> Void)?

    func markFocusTransfer() {
        lastFocusTransferUptime = ProcessInfo.processInfo.systemUptime
        isInputFocused = true
        setHighlight(true)
    }

    func setInputFocused(_ focused: Bool) {
        isInputFocused = focused
    }

    func applyBridgeMessage(_ body: [String: Any]) {
        let visible = (body["visible"] as? Bool) ?? false
        if !visible {
            let scrolling = (body["scrolling"] as? Bool) ?? false
            let reason = body["reason"] as? String
            // Auto-focusing or tapping the native Reply capsule blurs WKWebView immediately;
            // never let that blur or a passive mid-transfer selection clear kill the active capsule,
            // while always honoring explicit outside clicks/taps (`reason == "outside"`).
            let elapsed = lastFocusTransferUptime > 0
                ? (ProcessInfo.processInfo.systemUptime - lastFocusTransferUptime)
                : nil
            if current != nil, InlineReplyLayout.shouldIgnoreDismiss(
                scrolling: scrolling,
                reason: reason,
                hasUserInput: hasUserInput,
                isVoiceActive: isVoiceActive,
                isInputFocused: isInputFocused,
                elapsedSinceFocusTransfer: elapsed
            ) {
                return
            }
            clear()
            return
        }
        guard let text = body["text"] as? String, !text.isEmpty,
              let r = body["rect"] as? [String: Any],
              let x = (r["x"] as? NSNumber)?.doubleValue,
              let y = (r["y"] as? NSNumber)?.doubleValue,
              let w = (r["w"] as? NSNumber)?.doubleValue,
              let h = (r["h"] as? NSNumber)?.doubleValue else {
            clear()
            return
        }
        let topLimit = CGFloat((body["topLimit"] as? NSNumber)?.doubleValue ?? 8)
        let bottomLimit = CGFloat((body["bottomLimit"] as? NSNumber)?.doubleValue ?? 10_000)
        let kind = (body["sourceKind"] as? String) ?? "chat"
        let label = (body["sourceLabel"] as? String) ?? (kind == "chat" ? "Chat" : "Selection")
        let location = body["sourceLocation"] as? String
        let lines = body["sourceLines"] as? String
        let preserveWS = (body["preserveWhitespace"] as? Bool) ?? true
        let pointerType = (body["pointerType"] as? String) ?? "mouse"
        let sessionId = body["sessionId"] as? String
        let next = WebSelectionAnchor(
            text: text,
            rect: CGRect(x: x, y: y, width: max(1, w), height: max(1, h)),
            topLimit: topLimit,
            bottomLimit: bottomLimit,
            source: DraftAnnotation.Source(kind: kind, label: label, location: location, lines: lines),
            preserveWhitespace: preserveWS,
            isTouch: pointerType == "touch",
            sessionId: sessionId
        )
        let prev = current
        let isNewSelection = prev == nil || prev?.text != next.text || prev?.source != next.source
        if prev != next {
            current = next
        }
        if isNewSelection {
            selectionGeneration &+= 1
            pendingSeedBuffer = ""
            hasUserInput = false
        }
        if prev == nil {
            onPresenceChanged?(true)
        }
    }

    func handleKey(_ key: String) {
        guard current != nil else { return }
        if key == "Escape" {
            dismissSeq &+= 1
            clear()
            return
        }
        hasUserInput = true
        pendingSeedBuffer += key
        seedKeySeq &+= 1
    }

    func consumeSeedBuffer() -> String {
        let chunk = pendingSeedBuffer
        pendingSeedBuffer = ""
        return chunk
    }

    func setHighlight(_ active: Bool) {
        guard active != sentHighlight else { return }
        sentHighlight = active
        onHighlightChanged?(active)
    }

    func handleWindowResignedKey() {
        guard current != nil else { return }
        if !hasUserInput && !isVoiceActive {
            dismissSeq &+= 1
            clear()
            onClearSelection?()
        }
    }

    func registerVoiceHandle(_ handle: InlineReplyVoiceHandle) {
        handle.surface = voiceSurface
        activeVoiceHandle = handle
        onVoiceRecordingChanged?(handle.isRecording())
    }

    func unregisterVoiceHandle(_ id: UUID) {
        guard activeVoiceHandle?.id == id else { return }
        activeVoiceHandle = nil
        onVoiceRecordingChanged?(false)
    }

    func clear() {
        let hadCurrent = (current != nil)
        let hadVoice = isVoiceActive
        current = nil
        hasUserInput = false
        isVoiceActive = false
        isInputFocused = false
        lastFocusTransferUptime = 0
        activeVoiceHandle = nil
        pendingSeedBuffer = ""
        onHitRectChanged?(nil)
        if hadVoice {
            onVoiceRecordingChanged?(false)
        }
        if hadCurrent || sentHighlight {
            sentHighlight = false
            onHighlightChanged?(false)
        }
        if hadCurrent {
            onPresenceChanged?(false)
        }
    }
}

/// Overlay hosted directly over `WKWebView` (`Chat`, `FileViewer`, `Artifact`) rendering the shared
/// native Liquid Glass inline `Reply` capsule.
struct WebSelectionAnnotatorOverlay: View {
    let anchor: SelectionAnchorModel
    var fixedContainerSize: CGSize? = nil

    var body: some View {
        if let sel = anchor.current {
            InlineReplyAnchor(
                selectionText: sel.text,
                selectionKey: "\(anchor.selectionGeneration)",
                anchorRect: sel.rect,
                topLimit: sel.topLimit,
                bottomLimit: sel.bottomLimit,
                keyboardInset: anchor.keyboardInset,
                isTouch: sel.isTouch,
                fixedContainerSize: fixedContainerSize,
                seedKeySeq: anchor.seedKeySeq,
                consumeSeedBuffer: { anchor.consumeSeedBuffer() },
                dismissSeq: anchor.dismissSeq,
                apiProvider: anchor.apiProvider,
                sessionIDProvider: anchor.sessionIDProvider,
                onWillStartVoice: anchor.onWillStartVoice,
                surface: anchor.voiceSurface,
                onRegisterVoiceHandle: { handle in
                    anchor.registerVoiceHandle(handle)
                },
                onUnregisterVoiceHandle: { id in
                    anchor.unregisterVoiceHandle(id)
                },
                onVoiceRecordingChanged: { recording in
                    anchor.onVoiceRecordingChanged?(recording)
                },
                onInputActivityChanged: { hasInput, voiceActive in
                    anchor.hasUserInput = hasInput
                    anchor.isVoiceActive = voiceActive
                },
                onWillFocus: {
                    anchor.markFocusTransfer()
                },
                onFocusChanged: { focused in
                    anchor.setInputFocused(focused)
                },
                onHighlightChanged: { active in
                    anchor.setHighlight(active)
                },
                onHitRectChanged: { anchor.onHitRectChanged?($0) },
                onCopy: { anchor.onCopy?(sel.text) },
                onCommit: { note in
                    let committed = anchor.onCommit?(sel, note) ?? false
                    if committed {
                        anchor.clear()
                        anchor.onClearSelection?()
                    }
                    return committed
                },
                onDismiss: {
                    anchor.clear()
                    anchor.onClearSelection?()
                }
            )
            .ignoresSafeArea()
        }
    }
}

/// Unified native macOS/iOS 27 Liquid Glass inline `Reply` capsule anchored directly above any
/// selected text across Chat, FileViewer, Artifact, Web, and PDF surfaces (Claude Duet style).
/// Appears immediately ready for typing with monochrome voice-input and submit controls.
struct InlineReplyAnchor: View {
    @Environment(AppModel.self) private var envModel: AppModel?
    @Environment(Nav.self) private var envNav: Nav?

    let selectionText: String
    var selectionKey: String = ""
    let anchorRect: CGRect?
    var topLimit: CGFloat = 8
    var bottomLimit: CGFloat? = nil
    var keyboardInset: CGFloat = 0
    var isTouch: Bool = false
    var autoFocus: Bool = true
    var fixedContainerSize: CGSize? = nil
    var seedKeySeq: Int = 0
    var consumeSeedBuffer: (() -> String)? = nil
    var dismissSeq: Int = 0
    var apiProvider: (() -> API?)? = nil
    var sessionIDProvider: (() -> String?)? = nil
    var onWillStartVoice: (() -> Void)? = nil
    var surface: InlineReplyVoiceHandle.Surface = .pane
    var onRegisterVoiceHandle: ((InlineReplyVoiceHandle) -> Void)? = nil
    var onUnregisterVoiceHandle: ((UUID) -> Void)? = nil
    var onVoiceRecordingChanged: ((Bool) -> Void)? = nil
    var onInputActivityChanged: ((_ hasInput: Bool, _ voiceActive: Bool) -> Void)? = nil
    var onWillFocus: (() -> Void)? = nil
    var onFocusChanged: ((Bool) -> Void)? = nil
    var onHighlightChanged: ((Bool) -> Void)? = nil
    var onHitRectChanged: ((CGRect) -> Void)? = nil
    let onCopy: () -> Void
    let onCommit: (String) -> Bool
    var onDismiss: (() -> Void)? = nil

    init(
        selection: PreviewTextSelection,
        topLimit: CGFloat = 8,
        autoFocus: Bool = true,
        onInputActivityChanged: ((_ hasInput: Bool, _ voiceActive: Bool) -> Void)? = nil,
        onFocusChanged: ((Bool) -> Void)? = nil,
        onHighlightChanged: ((Bool) -> Void)? = nil,
        onCopy: @escaping () -> Void,
        onCommit: @escaping (String) -> Bool,
        onDismiss: (() -> Void)? = nil
    ) {
        self.selectionText = selection.text
        self.selectionKey = "\(selection.page ?? 0)|\(selection.before)|\(selection.text)|\(selection.after)"
        self.anchorRect = selection.anchorRect
        self.topLimit = topLimit
        self.bottomLimit = nil
        self.keyboardInset = 0
#if os(iOS)
        self.isTouch = !HardwareKeyboard.isConnected
#else
        self.isTouch = false
#endif
        self.autoFocus = autoFocus
        self.fixedContainerSize = nil
        self.seedKeySeq = 0
        self.consumeSeedBuffer = nil
        self.dismissSeq = 0
        self.apiProvider = nil
        self.sessionIDProvider = nil
        self.onWillStartVoice = nil
        self.surface = .pane
        self.onRegisterVoiceHandle = nil
        self.onUnregisterVoiceHandle = nil
        self.onVoiceRecordingChanged = nil
        self.onInputActivityChanged = onInputActivityChanged
        self.onWillFocus = nil
        self.onFocusChanged = onFocusChanged
        self.onHighlightChanged = onHighlightChanged
        self.onHitRectChanged = nil
        self.onCopy = onCopy
        self.onCommit = onCommit
        self.onDismiss = onDismiss
    }

    init(
        selectionText: String,
        selectionKey: String = "",
        anchorRect: CGRect?,
        topLimit: CGFloat = 8,
        bottomLimit: CGFloat? = nil,
        keyboardInset: CGFloat = 0,
        isTouch: Bool = false,
        autoFocus: Bool = true,
        fixedContainerSize: CGSize? = nil,
        seedKeySeq: Int = 0,
        consumeSeedBuffer: (() -> String)? = nil,
        dismissSeq: Int = 0,
        apiProvider: (() -> API?)? = nil,
        sessionIDProvider: (() -> String?)? = nil,
        onWillStartVoice: (() -> Void)? = nil,
        surface: InlineReplyVoiceHandle.Surface = .pane,
        onRegisterVoiceHandle: ((InlineReplyVoiceHandle) -> Void)? = nil,
        onUnregisterVoiceHandle: ((UUID) -> Void)? = nil,
        onVoiceRecordingChanged: ((Bool) -> Void)? = nil,
        onInputActivityChanged: ((_ hasInput: Bool, _ voiceActive: Bool) -> Void)? = nil,
        onWillFocus: (() -> Void)? = nil,
        onFocusChanged: ((Bool) -> Void)? = nil,
        onHighlightChanged: ((Bool) -> Void)? = nil,
        onHitRectChanged: ((CGRect) -> Void)? = nil,
        onCopy: @escaping () -> Void,
        onCommit: @escaping (String) -> Bool,
        onDismiss: (() -> Void)? = nil
    ) {
        self.selectionText = selectionText
        self.selectionKey = selectionKey
        self.anchorRect = anchorRect
        self.topLimit = topLimit
        self.bottomLimit = bottomLimit
        self.keyboardInset = keyboardInset
        self.isTouch = isTouch
        self.autoFocus = autoFocus
        self.fixedContainerSize = fixedContainerSize
        self.seedKeySeq = seedKeySeq
        self.consumeSeedBuffer = consumeSeedBuffer
        self.dismissSeq = dismissSeq
        self.apiProvider = apiProvider
        self.sessionIDProvider = sessionIDProvider
        self.onWillStartVoice = onWillStartVoice
        self.surface = surface
        self.onRegisterVoiceHandle = onRegisterVoiceHandle
        self.onUnregisterVoiceHandle = onUnregisterVoiceHandle
        self.onVoiceRecordingChanged = onVoiceRecordingChanged
        self.onInputActivityChanged = onInputActivityChanged
        self.onWillFocus = onWillFocus
        self.onFocusChanged = onFocusChanged
        self.onHighlightChanged = onHighlightChanged
        self.onHitRectChanged = onHitRectChanged
        self.onCopy = onCopy
        self.onCommit = onCommit
        self.onDismiss = onDismiss
    }

    @State private var note = ""
    @State private var voice = InlineVoiceSession()
    @State private var isInputFocused = false
    @State private var registeredInlineReply = false
    @State private var voiceHandle: InlineReplyVoiceHandle?
    @State private var measuredHeight: CGFloat = 0
    @State private var observedKeyboardInset: CGFloat = 0

    private var hasNote: Bool {
        !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var highlightActive: Bool {
        isInputFocused || voice.isActive || hasNote
    }

    private var shouldAutoFocus: Bool {
        guard autoFocus else { return false }
#if os(macOS)
        return true
#else
        return HardwareKeyboard.isConnected || !isTouch
#endif
    }

    var body: some View {
        Group {
            if let fixedContainerSize {
                capsuleContent(in: fixedContainerSize, positionedWithOffset: true)
            } else {
                GeometryReader { geo in
                    capsuleContent(in: geo.size, positionedWithOffset: false)
                }
            }
        }
        .transition(.opacity.combined(with: .scale(scale: 0.94)))
        .onAppear {
            if !registeredInlineReply, let envNav {
                registeredInlineReply = true
                envNav.keys.inlineReplyOpenCount += 1
            }
            registerVoiceHandle()
        }
        .onDisappear {
            if registeredInlineReply, let envNav {
                registeredInlineReply = false
                envNav.keys.inlineReplyOpenCount = max(0, envNav.keys.inlineReplyOpenCount - 1)
            }
            unregisterVoiceHandle()
            isInputFocused = false
            voice.cancel()
            envNav?.syncVoiceRecordingState()
            onFocusChanged?(false)
            onHighlightChanged?(false)
            onInputActivityChanged?(false, false)
        }
    }

    @ViewBuilder
    private func capsuleContent(in containerSize: CGSize, positionedWithOffset: Bool) -> some View {
        let activeKeyboardInset = max(keyboardInset, observedKeyboardInset)
        let kbBottomLimit = activeKeyboardInset > 1
            ? max(topLimit + 48, containerSize.height - activeKeyboardInset - InlineReplyLayout.edgePadding)
            : containerSize.height - InlineReplyLayout.edgePadding
        let effectiveBottom = bottomLimit.map { min($0, kbBottomLimit) } ?? kbBottomLimit
        let maxBarHeight = InlineReplyLayout.resolvedMaxHeight(
            containerHeight: containerSize.height,
            topLimit: topLimit,
            bottomLimit: effectiveBottom,
            isTouch: isTouch
        )
        let placement = InlineReplyLayout.place(
            containerSize: containerSize,
            selectionRect: anchorRect,
            topLimit: topLimit,
            bottomLimit: effectiveBottom,
            isTouch: isTouch,
            height: measuredHeight > 0 ? measuredHeight : nil
        )
        let hitRect = CGRect(origin: placement.origin, size: placement.size)
        let effectiveFocusToken = selectionKey.isEmpty ? selectionText : selectionKey

        let capsule = InlineReplyBar(
            text: $note,
            selectionText: selectionText,
            focusToken: effectiveFocusToken,
            autoFocus: shouldAutoFocus,
            isTouch: isTouch,
            maxHeight: maxBarHeight,
            voice: voice,
            onCopySelection: { onCopy() },
            onSubmit: { commit(note) },
            onCancel: {
                resetLocalState()
                onDismiss?()
            },
            onWillFocus: {
                onWillFocus?()
                onHighlightChanged?(true)
            },
            onFocusChanged: { focused in
                isInputFocused = focused
                onFocusChanged?(focused)
                if !focused && !voice.isActive && !hasNote {
                    onHighlightChanged?(false)
                }
            },
            onHeightChanged: { nextHeight in
                if abs(measuredHeight - nextHeight) > 0.5 {
                    measuredHeight = nextHeight
                }
            }
        )
        .frame(width: placement.size.width, height: placement.size.height)
        .onAppear {
            wireVoice()
            registerVoiceHandle()
            onHitRectChanged?(hitRect)
            if highlightActive { onHighlightChanged?(true) }
            drainSeedBufferIfNeeded()
        }
        .onChange(of: hitRect) { _, nextRect in
            onHitRectChanged?(nextRect)
        }
        .onChange(of: highlightActive) { _, active in
            onHighlightChanged?(active)
        }
        .onChange(of: hasNote) { _, nonEmpty in
            onInputActivityChanged?(nonEmpty, voice.isActive)
        }
        .onChange(of: voice.phase) { _, _ in
            onInputActivityChanged?(hasNote, voice.isActive)
        }
        .onChange(of: selectionText) { _, _ in
            clearDraftForNewSelection()
        }
        .onChange(of: selectionKey) { _, _ in
            clearDraftForNewSelection()
        }
        .onChange(of: seedKeySeq) { _, _ in
            drainSeedBufferIfNeeded()
        }
        .onChange(of: dismissSeq) { _, _ in
            resetLocalState()
        }

        if positionedWithOffset {
            ZStack(alignment: .topLeading) {
                IOSInlineKeyboardOverlapProbe(overlap: $observedKeyboardInset)
                    .frame(width: containerSize.width, height: containerSize.height)
                    .allowsHitTesting(false)
                capsule
                    .offset(x: placement.origin.x, y: placement.origin.y)
                    .animation(Motion.quick, value: activeKeyboardInset)
            }
            .frame(width: containerSize.width, height: containerSize.height, alignment: .topLeading)
        } else {
            ZStack {
                IOSInlineKeyboardOverlapProbe(overlap: $observedKeyboardInset)
                    .frame(width: containerSize.width, height: containerSize.height)
                    .allowsHitTesting(false)
                capsule
                    .position(
                        x: placement.origin.x + placement.size.width / 2,
                        y: placement.origin.y + placement.size.height / 2
                    )
                    .animation(Motion.quick, value: activeKeyboardInset)
            }
            .frame(width: containerSize.width, height: containerSize.height)
        }
    }

    private func wireVoice() {
        voice.apiProvider = apiProvider ?? { [weak envModel] in envModel?.api }
        voice.sessionIDProvider = sessionIDProvider ?? { [weak envNav] in envNav?.active }
        voice.onWillStart = onWillStartVoice ?? { [weak envNav] in
            envNav?.suspendAllComposerVoice()
        }
        voice.onPhaseChanged = { [weak envNav] phase in
            if voiceHandle != nil {
                onVoiceRecordingChanged?(phase == .recording)
            }
            envNav?.syncVoiceRecordingState()
        }
        voice.onTextUpdate = { next in
            note = next
        }
        voice.onCommitFinal = { finalNote in
            commit(finalNote)
        }
    }

    private func registerVoiceHandle() {
        let handle = voiceHandle ?? InlineReplyVoiceHandle(
            surface: surface,
            isFocused: { isInputFocused },
            isRecording: { voice.phase == .recording },
            isActive: { voice.isActive },
            toggleVoice: { voice.toggle(currentText: note) },
            startVoice: { voice.start(currentText: note) },
            stopVoice: { commitOnFinal in voice.stop(commitOnFinal: commitOnFinal) },
            cancelVoice: { voice.cancel() }
        )
        handle.surface = surface
        handle.isFocused = { isInputFocused }
        handle.isRecording = { voice.phase == .recording }
        handle.isActive = { voice.isActive }
        handle.toggleVoice = { voice.toggle(currentText: note) }
        handle.startVoice = { voice.start(currentText: note) }
        handle.stopVoice = { commitOnFinal in voice.stop(commitOnFinal: commitOnFinal) }
        handle.cancelVoice = { voice.cancel() }
        voiceHandle = handle
        if let onRegisterVoiceHandle {
            onRegisterVoiceHandle(handle)
        } else {
            envNav?.registerInlineReply(handle)
        }
    }

    private func unregisterVoiceHandle() {
        guard let handle = voiceHandle else { return }
        voiceHandle = nil
        if let onUnregisterVoiceHandle {
            onUnregisterVoiceHandle(handle.id)
        } else {
            envNav?.unregisterInlineReply(handle.id)
        }
    }

    private func drainSeedBufferIfNeeded() {
        guard let chunk = consumeSeedBuffer?(), !chunk.isEmpty else { return }
        note += chunk
        onInputActivityChanged?(true, voice.isActive)
    }

    private func clearDraftForNewSelection() {
        voice.cancel()
        note = ""
        measuredHeight = 0
        onInputActivityChanged?(false, false)
    }

    private func resetLocalState() {
        isInputFocused = false
        clearDraftForNewSelection()
        onFocusChanged?(false)
        onHighlightChanged?(false)
    }

    private func commit(_ text: String) {
        if onCommit(text) {
            resetLocalState()
        }
    }
}

#if os(iOS)
/// Zero-footprint UIKit probe measuring docked soft-keyboard overlap in the enclosing preview
/// container's own coordinate space so PDF, Web, Image, and MediaPreviewSheet Reply boxes always
/// stay clear of the software keyboard without needing a `HostContainerView`.
private struct IOSInlineKeyboardOverlapProbe: UIViewRepresentable {
    @Binding var overlap: CGFloat

    func makeCoordinator() -> Coordinator { Coordinator(overlap: $overlap) }

    func makeUIView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        context.coordinator.attach(to: view)
        return view
    }

    func updateUIView(_ uiView: ProbeView, context: Context) {
        context.coordinator.overlap = $overlap
        context.coordinator.attach(to: uiView)
    }

    static func dismantleUIView(_ uiView: ProbeView, coordinator: Coordinator) {
        coordinator.detach()
    }

    final class ProbeView: UIView {
        var onLayout: (() -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            onLayout?()
        }
        override func layoutSubviews() {
            super.layoutSubviews()
            onLayout?()
        }
    }

    @MainActor
    final class Coordinator {
        var overlap: Binding<CGFloat>
        private weak var view: ProbeView?
        private var lastEndFrame: CGRect = .zero
        private nonisolated(unsafe) var observers: [NSObjectProtocol] = []

        init(overlap: Binding<CGFloat>) {
            self.overlap = overlap
        }

        deinit {
            for obs in observers { NotificationCenter.default.removeObserver(obs) }
        }

        func attach(to view: ProbeView) {
            let changed = self.view !== view
            self.view = view
            view.onLayout = { [weak self] in self?.recompute(async: true) }
            guard changed || observers.isEmpty else { return }
            for obs in observers { NotificationCenter.default.removeObserver(obs) }
            let nc = NotificationCenter.default
            let names: [Notification.Name] = [
                UIResponder.keyboardWillShowNotification,
                UIResponder.keyboardWillChangeFrameNotification,
                UIResponder.keyboardWillHideNotification,
            ]
            observers = names.map { name in
                nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                    let hiding = (name == UIResponder.keyboardWillHideNotification)
                    let frame = hiding ? .zero : ((note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero)
                    MainActor.assumeIsolated {
                        self?.lastEndFrame = frame
                        self?.recompute(async: false)
                    }
                }
            }
        }

        func detach() {
            for obs in observers { NotificationCenter.default.removeObserver(obs) }
            observers.removeAll()
            view?.onLayout = nil
            view = nil
        }

        private func recompute(async: Bool) {
            guard let view, view.window != nil, view.bounds.height > 1 else { return }
            let next = lastEndFrame.isEmpty ? 0 : ChatWebHost.dockedKeyboardOverlap(endFrame: lastEndFrame, in: view)
            guard abs(overlap.wrappedValue - next) > 0.5 else { return }
            if async {
                DispatchQueue.main.async { [weak self] in
                    guard let self, let view = self.view, view.window != nil, view.bounds.height > 1 else { return }
                    let current = self.lastEndFrame.isEmpty
                        ? 0
                        : ChatWebHost.dockedKeyboardOverlap(endFrame: self.lastEndFrame, in: view)
                    if abs(self.overlap.wrappedValue - current) > 0.5 {
                        self.overlap.wrappedValue = current
                    }
                }
            } else {
                overlap.wrappedValue = next
            }
        }
    }
}
#else
private struct IOSInlineKeyboardOverlapProbe: View {
    @Binding var overlap: CGFloat
    var body: some View { EmptyView() }
}
#endif

// MARK: - Direct Composer Delivery

extension Nav {
    /// Returns the draft identity of the currently targeted preview composer so async captures can verify
    /// that the user did not switch conversations before the capture finished.
    func previewTargetDraftID() -> UUID? {
        previewTargetComposer()?.composer.draftID
    }

    /// Appends a unified text or region annotation directly onto the owning conversation's composer shelf.
    /// Keeps the preview open so the user can continuously accumulate multiple annotations across surfaces.
    @discardableResult
    func deliverPreviewAnnotation(
        _ annotation: DraftAnnotation,
        attachment: Attachment? = nil,
        expectedDraftID: UUID? = nil
    ) -> Bool {
        guard let target = previewTargetComposer() else { return false }
        let draftID = target.composer.draftID
        if let expectedDraftID, draftID != expectedDraftID { return false }
        let added = target.composer.addAnnotation(annotation, attachment: attachment, focus: false, unique: false)
        guard added else { return false }
        Haptics.success()
        return true
    }

    /// Legacy text-quote delivery routed through the unified annotation shelf.
    func deliverPreviewQuote(_ quote: String) {
        guard let ann = AnnotationCodec.makeText(excerpt: quote, note: "", source: .chat) else { return }
        _ = deliverPreviewAnnotation(ann)
    }

    /// Legacy region delivery routed through the unified annotation shelf.
    func deliverPreviewRegion(attachment: Attachment, sourceQuote: String?, expectedDraftID: UUID? = nil) {
        let label = sourceQuote ?? attachment.name
        let ann = AnnotationCodec.makeRegion(
            source: .init(kind: "image", label: label),
            rect: .init(x: 0, y: 0, w: 1, h: 1),
            attachmentID: "",
            attachmentName: attachment.name
        )
        _ = deliverPreviewAnnotation(ann, attachment: attachment, expectedDraftID: expectedDraftID)
    }

    private func previewTargetComposer() -> (composer: ComposerView, route: PreviewTargetRoute)? {
        let drawerMembersBelowTop: [String] = phoneDrawer.pages.dropLast().compactMap { page in
            if case .member(let id) = page { return id }
            return nil
        }
        let route = PreviewTargetRoute.resolve(
            split: split,
            drawerMemberIDsBelowTop: drawerMembersBelowTop
        )
        switch route {
        case .member(let memberID):
            // Strictly target the enclosing member conversation; never fall back to main chat if read-only or unloaded.
            guard let paneComposer = loadedPaneHost?.composer,
                  paneComposer.config.sessionId == memberID,
                  paneComposer.config.screen == .chat,
                  !paneComposer.config.readOnly else { return nil }
            return (paneComposer, .member(memberID))
        case .main:
            guard let rootComposer = rootHost.composer,
                  rootComposer.config.screen == .chat,
                  !rootComposer.config.readOnly else { return nil }
            return (rootComposer, .main)
        }
    }
}
