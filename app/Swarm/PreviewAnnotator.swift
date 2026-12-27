import AgentixCore
import CoreGraphics
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Shared preview annotation primitives for Web, Image, and PDF previews:
// 1. Text selection -> floating Liquid Glass V2-B orb (top-left edge, hover expands rightward) -> composer annotation shelf.
// 2. Box region capture -> spotlight-dimmed crop + inline note -> persistent numbered pin + composer annotation shelf.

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
    var handlesEscape: Bool = true
    var onInteractionChanged: ((Bool) -> Void)? = nil
    var onCommitNote: ((_ viewRect: CGRect, _ containerSize: CGSize, _ note: String) -> Void)? = nil
    var onCapture: ((_ viewRect: CGRect, _ containerSize: CGSize) -> Void)? = nil
    let onCancel: () -> Void

    @State private var startPoint: CGPoint?
    @State private var currentPoint: CGPoint?
    @State private var pendingRect: CGRect?
    @State private var pendingSize: CGSize = .zero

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
        CGPoint(
            x: min(max(0, p.x), size.width),
            y: min(max(0, p.y), size.height)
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

/// Floating Liquid Glass inline note input anchored at the top-left edge of a drawn region box.
struct FloatingRegionNoteBar: View {
    let anchorRect: CGRect
    let containerSize: CGSize
    let onCommit: (String) -> Void
    let onCancel: () -> Void

    @State private var note = ""
    @FocusState private var focused: Bool

    private var barWidth: CGFloat {
        min(264, max(180, containerSize.width - 24))
    }

    private var barHeight: CGFloat { 36 }

    private var barCenter: CGPoint {
        let pad: CGFloat = 12
        let left = min(max(pad, anchorRect.minX), max(pad, containerSize.width - barWidth - pad))
        let aboveY = anchorRect.minY - barHeight - 8
        let belowY = anchorRect.maxY + 8
        let top: CGFloat
        if aboveY >= 8 {
            top = aboveY
        } else if belowY + barHeight <= containerSize.height - 8 {
            top = belowY
        } else {
            top = max(8, min(containerSize.height - barHeight - 8, aboveY))
        }
        return CGPoint(x: left + barWidth / 2, y: top + barHeight / 2)
    }

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "viewfinder")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(Color.red)
                .frame(width: 26, height: 26)

            TextField("Add note…", text: $note)
                .textFieldStyle(.plain)
                .focusEffectDisabled()
                .font(.ui(size: 13))
                .foregroundStyle(.primary)
                .focused($focused)
                .submitLabel(.done)
                .onSubmit { onCommit(note) }

            Button {
                onCancel()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 24, height: 24)
                    .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Cancel")

            Button {
                onCommit(note)
            } label: {
                Image(systemName: "return")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 26, height: 26)
                    .background(Color.accentColor, in: .circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Add annotation")
        }
        .padding(.leading, 6)
        .padding(.trailing, 5)
        .frame(width: barWidth, height: barHeight)
        .glassControl(.capsule)
        .position(barCenter)
        .transition(.opacity.combined(with: .scale(scale: 0.94)))
        .onAppear {
            DispatchQueue.main.async { focused = true }
        }
    }
}

#if os(macOS)
/// Tracks the Option (`⌥`) modifier key inside a visible macOS preview pane so holding `⌥`
/// enables instant image-style region box dragging over HTML/Webpages and PDFs without mode switching.
struct OptionKeyMonitorView: NSViewRepresentable {
    let onChange: (Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onChange: onChange) }
    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        context.coordinator.start(for: view)
        return view
    }
    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.onChange = onChange
    }
    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.stop()
    }

    @MainActor
    final class Coordinator {
        var onChange: (Bool) -> Void
        private nonisolated(unsafe) var monitor: Any?
        private nonisolated(unsafe) var resignAppObserver: NSObjectProtocol?
        private nonisolated(unsafe) var resignKeyObserver: NSObjectProtocol?
        private weak var hostView: NSView?
        private var lastOption = false

        init(onChange: @escaping (Bool) -> Void) { self.onChange = onChange }

        func start(for view: NSView) {
            hostView = view
            monitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
                MainActor.assumeIsolated {
                    guard let self, let hv = self.hostView, let win = hv.window else { return }
                    let rawOpt = event.modifierFlags.contains(.option)
                    let active: Bool
                    if rawOpt {
                        let pointerInHost = hv.convert(win.mouseLocationOutsideOfEventStream, from: nil)
                        active = win.isKeyWindow && hv.bounds.contains(pointerInHost)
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

// MARK: - V2-B Liquid Glass Top-Left Hover-Expand Orb (Native Web & PDF Text Selection)

/// Floating 34pt circular Liquid Glass orb anchored at the top-left edge of a native Web/PDF text
/// selection; hovering (Mac) or tapping (iOS/iPadOS) expands it smoothly rightward into an inline
/// note input that commits directly to the composer's annotation shelf.
struct FloatingTextOrbAnchor: View {
    let selection: PreviewTextSelection
    let onCopy: () -> Void
    let onCommit: (String) -> Void

    @State private var expanded = false
    @State private var locked = false
    @State private var note = ""
    @State private var collapseTask: Task<Void, Never>?
    @FocusState private var focused: Bool

    private let orbSize: CGFloat = ui(34)

    var body: some View {
        GeometryReader { geo in
            let size = geo.size
            let expandedW = min(268, max(188, size.width - 24))
            let curW = expanded ? expandedW : orbSize
            let curH = expanded ? ui(36) : orbSize
            let pos = anchorOrigin(in: size, width: curW, height: curH)

            HStack(spacing: 4) {
                Button {
                    collapseTask?.cancel()
                    withAnimation(Motion.standard) {
                        expanded = true
                        locked = true
                    }
                    DispatchQueue.main.async { focused = true }
                } label: {
                    Image(systemName: "pencil")
                        .font(.system(size: ui(14), weight: .semibold))
                        .foregroundStyle(expanded ? Color.accentColor : Color.primary)
                        .frame(width: expanded ? ui(30) : orbSize, height: curH)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Annotate selection")

                if expanded {
                    TextField("Add note…", text: $note)
                        .textFieldStyle(.plain)
                        .focusEffectDisabled()
                        .font(.ui(size: 13))
                        .foregroundStyle(.primary)
                        .focused($focused)
                        .submitLabel(.done)
                        .onSubmit { commit() }

                    Button {
                        onCopy()
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: ui(12), weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 26, height: 26)
                            .hitArea(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Copy selection")

                    Button {
                        commit()
                    } label: {
                        Image(systemName: "return")
                            .font(.system(size: ui(11), weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 26, height: 26)
                            .background(Color.accentColor, in: .circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Add annotation")
                }
            }
            .padding(.trailing, expanded ? 5 : 0)
            .frame(width: curW, height: curH, alignment: .leading)
            .glassControl(.capsule)
            .position(x: pos.x + curW / 2, y: pos.y + curH / 2)
            .animation(Motion.standard, value: expanded)
#if os(macOS)
            .onHover { over in
                collapseTask?.cancel()
                if over {
                    withAnimation(Motion.standard) { expanded = true }
                } else if !locked && !focused && note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    collapseTask = Task {
                        try? await Task.sleep(for: .milliseconds(220))
                        guard !Task.isCancelled else { return }
                        if !locked && !focused && note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            withAnimation(Motion.standard) { expanded = false }
                        }
                    }
                }
            }
#endif
            .onChange(of: focused) { _, isFocused in
                if isFocused { locked = true }
            }
            .onChange(of: selection.text) { _, _ in
                collapseTask?.cancel()
                expanded = false
                locked = false
                note = ""
                focused = false
            }
            .background {
                if expanded || focused {
                    Button("Dismiss Annotation") {
                        collapseTask?.cancel()
                        note = ""
                        locked = false
                        focused = false
                        withAnimation(Motion.standard) { expanded = false }
                    }
                    .keyboardShortcut(.cancelAction)
                    .hidden()
                }
            }
        }
        .transition(.opacity.combined(with: .scale(scale: 0.92)))
    }

    private func commit() {
        let trimmed = note
        note = ""
        expanded = false
        locked = false
        focused = false
        onCommit(trimmed)
    }

    private func anchorOrigin(in size: CGSize, width: CGFloat, height: CGFloat) -> CGPoint {
        let pad: CGFloat = 12
        guard let rect = selection.anchorRect, rect.width > 0 || rect.height > 0 else {
            return CGPoint(
                x: max(pad, (size.width - width) / 2),
                y: max(pad, size.height - height - 20)
            )
        }
        let left = min(max(pad, rect.minX), max(pad, size.width - width - pad))
        let aboveY = rect.minY - height - 6
        let belowY = rect.maxY + 6
        let top: CGFloat
        if aboveY >= 8 {
            top = aboveY
        } else if belowY + height <= size.height - 12 {
            top = belowY
        } else {
            top = max(8, min(size.height - height - 12, aboveY))
        }
        return CGPoint(x: left, y: top)
    }
}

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
