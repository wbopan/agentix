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

/// Floating Liquid Glass inline note input anchored at the top-left edge of a drawn region box.
struct FloatingRegionNoteBar: View {
    let anchorRect: CGRect
    let containerSize: CGSize
    var topLimit: CGFloat = 8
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
        let minTop = max(8, topLimit)
        let left = min(max(pad, anchorRect.minX), max(pad, containerSize.width - barWidth - pad))
        let aboveY = anchorRect.minY - barHeight - 8
        let belowY = anchorRect.maxY + 8
        let top: CGFloat
        if aboveY >= minTop {
            top = aboveY
        } else if belowY + barHeight <= containerSize.height - 8 {
            top = belowY
        } else {
            top = max(minTop, min(containerSize.height - barHeight - 8, aboveY))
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

// MARK: - Unified Native Liquid Glass Selection Annotator (Option 1: Left Gutter + Top-Left Fallback)

/// Live selection anchor reported by WebKit (`Chat`, `FileViewer`, `Artifact`) for rendering the
/// floating Liquid Glass annotator natively above `WKWebView`.
struct WebSelectionAnchor: Equatable {
    let text: String
    let rect: CGRect
    let firstLineHeight: CGFloat
    let gutterEdgeX: CGFloat
    let preferLeftGutter: Bool
    let topLimit: CGFloat
    let bottomLimit: CGFloat
    let source: DraftAnnotation.Source
    let preserveWhitespace: Bool
    let isTouch: Bool
    let sessionId: String?
}

/// Observable per-host bridge state connecting JS selection coordinates to the native Liquid Glass
/// annotator overlay without causing `ChatView` or `ArtifactPaneView` to re-evaluate.
@Observable @MainActor
final class SelectionAnchorModel {
    var current: WebSelectionAnchor?
    var selectionGeneration = 0
    var isEditing = false
    var isHovered = false
    var keyboardInset: CGFloat = 0
    var seedKeySeq = 0
    var dismissSeq = 0

    @ObservationIgnored private var pendingSeedBuffer = ""
    @ObservationIgnored var onPresenceChanged: ((Bool) -> Void)?
    @ObservationIgnored var onHitRectChanged: ((CGRect?) -> Void)?
    @ObservationIgnored var onCopy: ((String) -> Void)?
    @ObservationIgnored var onCommit: ((WebSelectionAnchor, String) -> Bool)?
    @ObservationIgnored var onClearSelection: (() -> Void)?

    func applyBridgeMessage(_ body: [String: Any]) {
        let visible = (body["visible"] as? Bool) ?? false
        if !visible {
            let scrolling = (body["scrolling"] as? Bool) ?? false
            let reason = body["reason"] as? String
            if scrolling && isEditing { return }
            if reason == "blur" && (isEditing || isHovered) { return }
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
        let firstLineHeight = CGFloat((body["firstLineHeight"] as? NSNumber)?.doubleValue ?? h)
        let gutterEdgeX = CGFloat((body["gutterEdgeX"] as? NSNumber)?.doubleValue ?? x)
        let preferLeftGutter = (body["preferLeftGutter"] as? Bool) ?? false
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
            firstLineHeight: max(12, firstLineHeight),
            gutterEdgeX: gutterEdgeX,
            preferLeftGutter: preferLeftGutter,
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
        isEditing = true
        pendingSeedBuffer += key
        seedKeySeq &+= 1
    }

    func consumeSeedBuffer() -> String {
        let chunk = pendingSeedBuffer
        pendingSeedBuffer = ""
        return chunk
    }

    func handleWindowResignedKey() {
        guard current != nil else { return }
        if !isEditing {
            dismissSeq &+= 1
            clear()
        }
    }

    func clear() {
        let hadCurrent = (current != nil)
        current = nil
        isEditing = false
        isHovered = false
        pendingSeedBuffer = ""
        onHitRectChanged?(nil)
        if hadCurrent {
            onPresenceChanged?(false)
        }
    }
}

/// Overlay hosted directly over `WKWebView` (`Chat`, `FileViewer`, `Artifact`) rendering the shared
/// native Liquid Glass selection annotator.
struct WebSelectionAnnotatorOverlay: View {
    let anchor: SelectionAnchorModel
    var fixedContainerSize: CGSize? = nil

    var body: some View {
        if let sel = anchor.current {
            FloatingTextOrbAnchor(
                selectionText: sel.text,
                selectionKey: "\(anchor.selectionGeneration)",
                anchorRect: sel.rect,
                firstLineHeight: sel.firstLineHeight,
                gutterEdgeX: sel.gutterEdgeX,
                preferLeftGutter: sel.preferLeftGutter,
                topLimit: sel.topLimit,
                bottomLimit: sel.bottomLimit,
                keyboardInset: anchor.keyboardInset,
                isTouch: sel.isTouch,
                fixedContainerSize: fixedContainerSize,
                seedKeySeq: anchor.seedKeySeq,
                consumeSeedBuffer: { anchor.consumeSeedBuffer() },
                dismissSeq: anchor.dismissSeq,
                onHoverChanged: { anchor.isHovered = $0 },
                onEditingChanged: { anchor.isEditing = $0 },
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
        }
    }
}

/// Unified native macOS/iOS 27 Liquid Glass selection annotator (Option 1):
/// - Resting: quiet 30pt (36pt touch) monochrome Liquid Glass orb anchored in the left gutter on
///   wide pointer layouts (zero text overlap) or top-left edge on narrow panes/touch.
/// - Expanded: sleek 32pt (38pt touch) Liquid Glass capsule with restrained monochrome iconography
///   matching Apple's native writing/Siri floating craft (no loud accent fills). The pencil trigger
///   stays pinned to the resting orb's edge (trailing in left-gutter mode, leading in top-left mode)
///   so hovering and clicking never shifts a submit button under the pointer.
struct FloatingTextOrbAnchor: View {
    let selectionText: String
    var selectionKey: String = ""
    let anchorRect: CGRect?
    var firstLineHeight: CGFloat? = nil
    var gutterEdgeX: CGFloat? = nil
    var preferLeftGutter: Bool = false
    var topLimit: CGFloat = 8
    var bottomLimit: CGFloat? = nil
    var keyboardInset: CGFloat = 0
    var isTouch: Bool = false
    var fixedContainerSize: CGSize? = nil
    var seedKeySeq: Int = 0
    var consumeSeedBuffer: (() -> String)? = nil
    var dismissSeq: Int = 0
    var onHoverChanged: ((Bool) -> Void)? = nil
    var onEditingChanged: ((Bool) -> Void)? = nil
    var onHitRectChanged: ((CGRect) -> Void)? = nil
    let onCopy: () -> Void
    let onCommit: (String) -> Bool
    var onDismiss: (() -> Void)? = nil

    init(
        selection: PreviewTextSelection,
        topLimit: CGFloat = 8,
        onCopy: @escaping () -> Void,
        onCommit: @escaping (String) -> Void,
        onDismiss: (() -> Void)? = nil
    ) {
        self.selectionText = selection.text
        self.selectionKey = "\(selection.page ?? 0)|\(selection.before)|\(selection.text)|\(selection.after)"
        self.anchorRect = selection.anchorRect
        self.firstLineHeight = nil
        self.gutterEdgeX = selection.anchorRect?.minX
        // Webpages and multi-column PDFs lack bubble margin metadata; keep top-left placement
        // so mid-line or right-column selections never overlap text/columns to the left.
        self.preferLeftGutter = false
        self.topLimit = topLimit
        self.bottomLimit = nil
        self.keyboardInset = 0
#if os(iOS)
        self.isTouch = true
#else
        self.isTouch = false
#endif
        self.fixedContainerSize = nil
        self.seedKeySeq = 0
        self.consumeSeedBuffer = nil
        self.dismissSeq = 0
        self.onHoverChanged = nil
        self.onEditingChanged = nil
        self.onHitRectChanged = nil
        self.onCopy = onCopy
        self.onCommit = { note in
            onCommit(note)
            return true
        }
        self.onDismiss = onDismiss
    }

    init(
        selectionText: String,
        selectionKey: String = "",
        anchorRect: CGRect?,
        firstLineHeight: CGFloat? = nil,
        gutterEdgeX: CGFloat? = nil,
        preferLeftGutter: Bool = false,
        topLimit: CGFloat = 8,
        bottomLimit: CGFloat? = nil,
        keyboardInset: CGFloat = 0,
        isTouch: Bool = false,
        fixedContainerSize: CGSize? = nil,
        seedKeySeq: Int = 0,
        consumeSeedBuffer: (() -> String)? = nil,
        dismissSeq: Int = 0,
        onHoverChanged: ((Bool) -> Void)? = nil,
        onEditingChanged: ((Bool) -> Void)? = nil,
        onHitRectChanged: ((CGRect) -> Void)? = nil,
        onCopy: @escaping () -> Void,
        onCommit: @escaping (String) -> Bool,
        onDismiss: (() -> Void)? = nil
    ) {
        self.selectionText = selectionText
        self.selectionKey = selectionKey
        self.anchorRect = anchorRect
        self.firstLineHeight = firstLineHeight
        self.gutterEdgeX = gutterEdgeX
        self.preferLeftGutter = preferLeftGutter
        self.topLimit = topLimit
        self.bottomLimit = bottomLimit
        self.keyboardInset = keyboardInset
        self.isTouch = isTouch
        self.fixedContainerSize = fixedContainerSize
        self.seedKeySeq = seedKeySeq
        self.consumeSeedBuffer = consumeSeedBuffer
        self.dismissSeq = dismissSeq
        self.onHoverChanged = onHoverChanged
        self.onEditingChanged = onEditingChanged
        self.onHitRectChanged = onHitRectChanged
        self.onCopy = onCopy
        self.onCommit = onCommit
        self.onDismiss = onDismiss
    }

    @State private var expanded = false
    @State private var locked = false
    @State private var hovering = false
    @State private var note = ""
    @State private var copied = false
    @State private var collapseTask: Task<Void, Never>?
    @State private var copiedTask: Task<Void, Never>?
    @FocusState private var focused: Bool

    private var hasNote: Bool {
        !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        Group {
            if let fixedContainerSize {
                pillContent(in: fixedContainerSize, positionedWithOffset: true)
            } else {
                GeometryReader { geo in
                    pillContent(in: geo.size, positionedWithOffset: false)
                }
            }
        }
        .transition(.opacity.combined(with: .scale(scale: 0.94)))
    }

    @ViewBuilder
    private func pillContent(in containerSize: CGSize, positionedWithOffset: Bool) -> some View {
        let kbBottomLimit = keyboardInset > 1
            ? max(topLimit + 44, containerSize.height - keyboardInset - SelectionOrbLayout.edgePadding)
            : containerSize.height - SelectionOrbLayout.edgePadding
        let effectiveBottom = bottomLimit.map { min($0, kbBottomLimit) } ?? kbBottomLimit
        let placement = SelectionOrbLayout.place(
            containerSize: containerSize,
            selectionRect: anchorRect,
            firstLineHeight: firstLineHeight,
            gutterEdgeX: gutterEdgeX,
            topLimit: topLimit,
            bottomLimit: effectiveBottom,
            expanded: expanded,
            hasNoteText: hasNote,
            isTouch: isTouch,
            preferLeftGutter: preferLeftGutter && !isTouch
        )
        let curW = placement.size.width
        let curH = placement.size.height
        let hitRect = CGRect(origin: placement.origin, size: placement.size)
        let trailingTrigger = placement.alignsTrailing

        let pencilButton = Button {
            collapseTask?.cancel()
            onEditingChanged?(true)
            withAnimation(Motion.surface) {
                expanded = true
                locked = true
            }
            DispatchQueue.main.async { focused = true }
        } label: {
            Image(systemName: "pencil")
                .font(.system(size: expanded ? ui(12.5) : ui(13), weight: expanded ? .regular : .medium))
                .foregroundStyle(expanded ? Color.secondary : Color.primary.opacity(0.84))
                .frame(width: expanded ? ui(24) : curW, height: curH)
                .padding(.leading, expanded && !trailingTrigger ? 5 : 0)
                .padding(.trailing, expanded && trailingTrigger ? 4 : 0)
                .hitArea(.circle)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Annotate selection")

        let capsule = HStack(spacing: expanded ? 4 : 0) {
            if !trailingTrigger {
                pencilButton
            }

            if expanded {
                TextField("Add note…", text: $note)
                    .textFieldStyle(.plain)
                    .focusEffectDisabled()
                    .font(.ui(size: 13))
                    .foregroundStyle(.primary)
                    .focused($focused)
                    .submitLabel(.done)
                    .onSubmit { commit() }
                    .padding(.leading, trailingTrigger ? 10 : 0)

                Group {
                    if !hasNote {
                        Button {
                            triggerCopy()
                        } label: {
                            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                .font(.system(size: ui(11.5), weight: .medium))
                                .foregroundStyle(copied ? Color.green : Color.secondary)
                                .frame(width: isTouch ? 28 : 22, height: isTouch ? 28 : 22)
                                .hitArea(.circle)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Copy selection")
                        .transition(.opacity)

                        Button {
                            commit()
                        } label: {
                            Image(systemName: "return")
                                .font(.system(size: ui(11), weight: .medium))
                                .foregroundStyle(Color.secondary.opacity(0.85))
                                .frame(width: isTouch ? 28 : 22, height: isTouch ? 28 : 22)
                                .hitArea(.circle)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Add annotation")
                        .transition(.opacity)
                    } else {
                        Button {
                            commit()
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: ui(11), weight: .semibold))
                                .foregroundStyle(Color.paper)
                                .frame(width: isTouch ? 26 : 22, height: isTouch ? 26 : 22)
                                .background(Color.primary, in: .circle)
                                .hitArea(.circle)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Add annotation")
                        .transition(.scale(scale: 0.84).combined(with: .opacity))
                    }
                }
                .animation(Motion.quick, value: hasNote)
            }

            if trailingTrigger {
                pencilButton
            }
        }
        .padding(.trailing, expanded && !trailingTrigger ? 5 : 0)
        .frame(width: curW, height: curH, alignment: trailingTrigger ? .trailing : .leading)
        .glassControl(.capsule)
#if os(macOS)
        .onHover { over in
            collapseTask?.cancel()
            hovering = over
            onHoverChanged?(over)
            if over {
                withAnimation(Motion.surface) { expanded = true }
            } else if !locked && !focused && !hasNote {
                collapseTask = Task {
                    try? await Task.sleep(for: .milliseconds(220))
                    guard !Task.isCancelled else { return }
                    if !locked && !focused && !hasNote {
                        withAnimation(Motion.surface) { expanded = false }
                    }
                }
            }
        }
#endif
        .onAppear {
            onHitRectChanged?(hitRect)
            drainSeedBufferIfNeeded()
        }
        .onChange(of: hitRect) { _, nextRect in
            onHitRectChanged?(nextRect)
        }
        .onChange(of: focused) { _, isFocused in
            if isFocused {
                locked = true
                onEditingChanged?(true)
            } else if !hasNote {
                locked = false
                onEditingChanged?(false)
                if !hovering {
                    withAnimation(Motion.surface) { expanded = false }
                }
            }
        }
        .onChange(of: hasNote) { _, nonEmpty in
            if nonEmpty {
                locked = true
                onEditingChanged?(true)
            }
        }
        .onChange(of: selectionText) { _, _ in
            resetLocalState()
        }
        .onChange(of: selectionKey) { _, _ in
            resetLocalState()
        }
        .onChange(of: seedKeySeq) { _, _ in
            drainSeedBufferIfNeeded()
        }
        .onChange(of: dismissSeq) { _, _ in
            resetLocalState()
        }
        .background {
            if locked || focused {
                Button("Dismiss Annotation") {
                    resetLocalState()
                    onDismiss?()
                }
                .keyboardShortcut(.cancelAction)
                .hidden()
            }
        }

        if positionedWithOffset {
            capsule
                .offset(x: placement.origin.x, y: placement.origin.y)
                .animation(Motion.surface, value: expanded)
                .animation(Motion.quick, value: keyboardInset)
        } else {
            capsule
                .position(x: placement.origin.x + curW / 2, y: placement.origin.y + curH / 2)
                .animation(Motion.surface, value: expanded)
                .animation(Motion.quick, value: keyboardInset)
        }
    }

    private func drainSeedBufferIfNeeded() {
        guard let chunk = consumeSeedBuffer?(), !chunk.isEmpty else { return }
        collapseTask?.cancel()
        onEditingChanged?(true)
        withAnimation(Motion.surface) {
            expanded = true
            locked = true
        }
        note += chunk
        DispatchQueue.main.async { focused = true }
    }

    private func triggerCopy() {
        onCopy()
        copiedTask?.cancel()
        withAnimation(Motion.quick) { copied = true }
        copiedTask = Task {
            try? await Task.sleep(for: .milliseconds(900))
            guard !Task.isCancelled else { return }
            withAnimation(Motion.quick) { copied = false }
        }
    }

    private func resetLocalState() {
        collapseTask?.cancel()
        copiedTask?.cancel()
        note = ""
        copied = false
        locked = false
        focused = false
        onEditingChanged?(false)
        withAnimation(Motion.surface) { expanded = false }
    }

    private func commit() {
        let trimmed = note
        if onCommit(trimmed) {
            resetLocalState()
        }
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
