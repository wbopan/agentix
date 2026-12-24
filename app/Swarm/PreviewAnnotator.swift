import AgentixCore
import CoreGraphics
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Shared preview annotation primitives for Web, Image, and PDF previews:
// 1. Text selection -> floating Liquid Glass Quote button -> immediate composer quote injection.
// 2. Box region capture -> single expanded spotlight-dimmed image -> immediate composer attachment.

struct PreviewTextSelection: Equatable, Sendable {
    var text: String
    var before: String = ""
    var after: String = ""
    var page: Int? = nil
}

/// Bridges `ZoomableImageView` (macOS NSScrollView / iOS UIScrollView) to `RegionCaptureOverlay`
/// so dragged container rectangles map accurately into full-resolution image coordinates even while zoomed.
@MainActor
final class ImageViewportTracker {
    var mapViewRectToNormalizedImage: ((CGRect) -> CGRect?)?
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
        let stem = base.isEmpty ? "region" : String(base.prefix(40))
        return "snip-\(stem).jpg"
    }
}

// MARK: - Drag-to-Select Region Overlay

/// Interactive region-capture overlay mounted over Web, Image, or PDF previews.
/// Drag to draw a selection box (live spotlight cutout) and release to capture; tap or press Esc to cancel.
struct RegionCaptureOverlay: View {
    var handlesEscape: Bool = true
    let onCapture: (_ viewRect: CGRect, _ containerSize: CGSize) -> Void
    let onCancel: () -> Void

    @State private var startPoint: CGPoint?
    @State private var currentPoint: CGPoint?

    private var selectionRect: CGRect? {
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
                if let rect = selectionRect {
                    SpotlightCutoutShape(cutout: rect, cornerRadius: Corner.mark)
                        .fill(Color.black.opacity(0.32), style: FillStyle(eoFill: true))
                        .allowsHitTesting(false)

                    RoundedRectangle(cornerRadius: Corner.mark, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.85), lineWidth: 3)
                        .frame(width: rect.width, height: rect.height)
                        .position(x: rect.midX, y: rect.midY)
                        .allowsHitTesting(false)

                    RoundedRectangle(cornerRadius: Corner.mark, style: .continuous)
                        .strokeBorder(Color.red, lineWidth: 2)
                        .frame(width: rect.width, height: rect.height)
                        .position(x: rect.midX, y: rect.midY)
                        .allowsHitTesting(false)
                } else {
                    Color.black.opacity(0.16)
                        .allowsHitTesting(false)
                }

#if os(macOS)
                CrosshairCursorView()
#else
                RegionCaptureTouchHost(
                    onDragChanged: { start, current in
                        startPoint = clamp(start, in: size)
                        currentPoint = clamp(current, in: size)
                    },
                    onDragEnded: { start, end in
                        finishDrag(from: start, to: end, in: size)
                    },
                    onTapCancel: {
                        startPoint = nil
                        currentPoint = nil
                        onCancel()
                    }
                )
#endif
            }
            .frame(width: size.width, height: size.height)
#if os(macOS)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .local)
                    .onChanged { value in
                        if startPoint == nil {
                            startPoint = clamp(value.startLocation, in: size)
                        }
                        currentPoint = clamp(value.location, in: size)
                    }
                    .onEnded { value in
                        let start = startPoint ?? clamp(value.startLocation, in: size)
                        finishDrag(from: start, to: value.location, in: size)
                    }
            )
#endif
        }
        .background {
            if handlesEscape {
                Button("Cancel Selection") { onCancel() }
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
        if rect.width >= 12, rect.height >= 12 {
            onCapture(rect, size)
        } else {
            onCancel()
        }
    }

    private func clamp(_ p: CGPoint, in size: CGSize) -> CGPoint {
        CGPoint(
            x: min(max(0, p.x), size.width),
            y: min(max(0, p.y), size.height)
        )
    }
}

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

// MARK: - Floating Quote Pill (Text Selection)

/// Floating Liquid Glass action pill shown above the bottom edge whenever text is selected in a Web or PDF preview.
struct SelectionQuotePill: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "arrowshape.turn.up.left")
                    .font(.system(size: ui(13), weight: .semibold))
                Text("Quote")
                    .font(.ui(size: 14, weight: .semibold))
            }
            .foregroundStyle(.primary)
            .padding(.horizontal, 16)
            .frame(height: ui(38))
            .glassControl(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Quote selection")
        .transition(.opacity.combined(with: .scale(scale: 0.92)))
    }
}

// MARK: - Direct Composer Delivery

extension Nav {
    /// Returns the draft identity of the currently targeted preview composer so async captures can verify
    /// that the user did not switch conversations before the capture finished.
    func previewTargetDraftID() -> UUID? {
        previewTargetComposer()?.composer.draftID
    }

    /// Injects a formatted preview text quote directly into the owning conversation's composer.
    func deliverPreviewQuote(_ quote: String) {
        guard let target = previewTargetComposer() else { return }
        let draftID = target.composer.draftID
        let inserted = target.composer.insertQuote(quote, focus: false, unique: false)
        guard inserted else { return }
        revealPreviewTargetComposer(route: target.route, composer: target.composer, draftID: draftID)
    }

    /// Attaches a captured spotlight region image (plus optional source reference) directly into the owning conversation's composer.
    /// Drops the capture if `expectedDraftID` no longer matches the active draft, and preserves any existing quote when attachment slots are full.
    func deliverPreviewRegion(attachment: Attachment, sourceQuote: String?, expectedDraftID: UUID? = nil) {
        guard let target = previewTargetComposer() else { return }
        let draftID = target.composer.draftID
        if let expectedDraftID, draftID != expectedDraftID { return }
        let added = target.composer.addFiles([attachment])
        guard added > 0 else {
            revealPreviewTargetComposer(route: target.route, composer: target.composer, draftID: draftID, focusAfter: false)
            return
        }
        if let sourceQuote, !sourceQuote.isEmpty {
            _ = target.composer.insertQuote(sourceQuote, focus: false, unique: false)
        }
        revealPreviewTargetComposer(route: target.route, composer: target.composer, draftID: draftID)
    }

    private func previewTargetComposer() -> (composer: ComposerView, route: PreviewTargetRoute)? {
        let drawerMembersBelowTop: [String] = phoneDrawer.pages.dropLast().compactMap { page in
            if case .member(let id) = page { return id }
            return nil
        }
        let fallbackMemberID: String? = {
            if case .member(let id)? = agentPane { return id }
            return nil
        }()
        let route = PreviewTargetRoute.resolve(
            split: split,
            drawerMemberIDsBelowTop: drawerMembersBelowTop,
            fallbackAgentMemberID: fallbackMemberID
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

    private func revealPreviewTargetComposer(
        route: PreviewTargetRoute,
        composer: ComposerView,
        draftID: UUID,
        focusAfter: Bool = true
    ) {
        let focusIfStillActive: @MainActor () -> Void = { [weak composer] in
            guard focusAfter, let composer, composer.draftID == draftID else { return }
            composer.focus()
        }
        if !split {
            switch route {
            case .member(let memberID):
                if case .member(let underID) = phoneDrawer.pageUnderTop, underID == memberID {
                    phoneBack { focusIfStillActive() }
                } else {
                    dismissKeyboard()
                    pane = .member(memberID)
                    DispatchQueue.main.asyncAfter(deadline: .now() + Motion.arriveTime) { focusIfStillActive() }
                }
            case .main:
                slideClosed()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.34) { focusIfStillActive() }
            }
        } else if paneCoversMain, showPane {
            setShowPane(false, animated: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.34) { focusIfStillActive() }
        } else {
            focusIfStillActive()
        }
    }
}
