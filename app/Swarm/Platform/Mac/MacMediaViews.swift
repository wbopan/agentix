#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI

/// A zoomable image: drag directly at 1× (or ⌥-drag while zoomed) to draw an annotation region box;
/// pinch or ⌘-scroll to zoom, double-click to zoom in on a point or back out.
struct ZoomableImageView: NSViewRepresentable {
    let image: NSImage
    var viewport: ImageViewportTracker? = nil
    var onDirectBox: ((DirectBoxPhase) -> Void)? = nil

    func makeNSView(context: Context) -> ZoomScrollView {
        let scroll = ZoomScrollView()
        scroll.allowsMagnification = true
        scroll.minMagnification = 1
        scroll.maxMagnification = 4
        scroll.hasVerticalScroller = false
        scroll.hasHorizontalScroller = false
        scroll.drawsBackground = false
        let imageView = NSImageView()
        imageView.imageScaling = .scaleProportionallyUpOrDown
        imageView.image = image
        scroll.documentView = imageView
        scroll.onDirectBox = onDirectBox
        scroll.onViewportTransform = { [weak viewport] in
            viewport?.onViewportTransform?()
        }
        bindViewport(scroll: scroll, imageView: imageView)
        return scroll
    }

    func updateNSView(_ scroll: ZoomScrollView, context: Context) {
        guard let imageView = scroll.documentView as? NSImageView else { return }
        if imageView.image !== image {
            imageView.image = image
            scroll.magnification = 1
        }
        scroll.onDirectBox = onDirectBox
        scroll.onViewportTransform = { [weak viewport] in
            viewport?.onViewportTransform?()
        }
        bindViewport(scroll: scroll, imageView: imageView)
    }

    private func bindViewport(scroll: ZoomScrollView, imageView: NSImageView) {
        viewport?.mapViewRectToNormalizedImage = { [weak scroll, weak imageView, image] viewRect in
            guard let scroll, let imageView else { return nil }
            let inScroll = CGRect(
                x: viewRect.minX,
                y: scroll.isFlipped ? viewRect.minY : (scroll.bounds.height - viewRect.maxY),
                width: viewRect.width,
                height: viewRect.height
            )
            let inDoc = scroll.convert(inScroll, to: imageView)
            let topLeftInDoc = CGRect(
                x: inDoc.minX,
                y: imageView.isFlipped ? inDoc.minY : (imageView.bounds.height - inDoc.maxY),
                width: inDoc.width,
                height: inDoc.height
            )
            return PreviewImageMath.normalizedRectInImage(
                selectionInImageView: topLeftInDoc,
                imageViewSize: imageView.bounds.size,
                imageSize: image.pixelSize
            )
        }
        viewport?.mapNormalizedImageToViewRect = { [weak scroll, weak imageView, image] normalized in
            guard let scroll, let imageView else { return nil }
            let fitted = PreviewImageMath.aspectFitRect(imageSize: image.pixelSize, in: imageView.bounds.size)
            guard fitted.width > 0, fitted.height > 0 else { return nil }
            let topLeftInDoc = CGRect(
                x: fitted.minX + normalized.minX * fitted.width,
                y: fitted.minY + normalized.minY * fitted.height,
                width: normalized.width * fitted.width,
                height: normalized.height * fitted.height
            )
            let inDoc = CGRect(
                x: topLeftInDoc.minX,
                y: imageView.isFlipped ? topLeftInDoc.minY : (imageView.bounds.height - topLeftInDoc.maxY),
                width: topLeftInDoc.width,
                height: topLeftInDoc.height
            )
            let inScroll = scroll.convert(inDoc, from: imageView)
            let topY = scroll.isFlipped ? inScroll.minY : (scroll.bounds.height - inScroll.maxY)
            return CGRect(x: inScroll.minX, y: topY, width: inScroll.width, height: inScroll.height)
        }
        viewport?.zoomIn = { [weak scroll] in
            guard let scroll else { return }
            let next = min(scroll.maxMagnification, max(scroll.minMagnification, scroll.magnification * 1.35))
            if abs(next - scroll.magnification) > 0.01 {
                scroll.animator().magnification = next
                scroll.scheduleViewportSync()
            } else {
                Haptics.detent()
            }
        }
        viewport?.zoomOut = { [weak scroll] in
            guard let scroll else { return }
            let next = max(scroll.minMagnification, scroll.magnification / 1.35)
            if abs(next - scroll.magnification) > 0.01 {
                scroll.animator().magnification = next
                scroll.scheduleViewportSync()
                if next <= 1.02 { Haptics.detent() }
            } else {
                Haptics.detent()
            }
        }
        viewport?.resetZoom = { [weak scroll] in
            guard let scroll else { return }
            if scroll.magnification > 1.02 {
                scroll.animator().magnification = 1
                scroll.scheduleViewportSync()
            }
            Haptics.detent()
        }
    }

    final class ZoomScrollView: NSScrollView {
        var onDirectBox: ((DirectBoxPhase) -> Void)?
        var onViewportTransform: (() -> Void)?
        private var dragStart: CGPoint?
        private var dragEngaged = false
        private nonisolated(unsafe) var liveScrollObs: NSObjectProtocol?
        private nonisolated(unsafe) var liveMagnifyObs: NSObjectProtocol?
        private nonisolated(unsafe) var boundsObs: NSObjectProtocol?

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            installObservers()
        }

        required init?(coder: NSCoder) {
            super.init(coder: coder)
            installObservers()
        }

        deinit {
            if let liveScrollObs { NotificationCenter.default.removeObserver(liveScrollObs) }
            if let liveMagnifyObs { NotificationCenter.default.removeObserver(liveMagnifyObs) }
            if let boundsObs { NotificationCenter.default.removeObserver(boundsObs) }
        }

        private func installObservers() {
            contentView.postsBoundsChangedNotifications = true
            boundsObs = NotificationCenter.default.addObserver(
                forName: NSView.boundsDidChangeNotification,
                object: contentView,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.notifyViewportChanged() }
            }
            liveScrollObs = NotificationCenter.default.addObserver(
                forName: NSScrollView.didLiveScrollNotification,
                object: self,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.notifyViewportChanged() }
            }
            liveMagnifyObs = NotificationCenter.default.addObserver(
                forName: NSScrollView.didEndLiveMagnifyNotification,
                object: self,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.notifyViewportChanged() }
            }
        }

        func scheduleViewportSync() {
            DispatchQueue.main.async { [weak self] in self?.notifyViewportChanged() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.notifyViewportChanged() }
        }

        private func notifyViewportChanged() {
            window?.invalidateCursorRects(for: self)
            onViewportTransform?()
        }

        override func magnify(with event: NSEvent) {
            super.magnify(with: event)
            notifyViewportChanged()
        }

        private var lastLayoutSize: CGSize = .zero

        override func layout() {
            super.layout()
            // At rest the image fills the view; zooming scales the whole document.
            if let doc = documentView, magnification <= 1.001, doc.frame.size != contentSize {
                doc.frame = CGRect(origin: .zero, size: contentSize)
            }
            if bounds.size != lastLayoutSize {
                lastLayoutSize = bounds.size
                DispatchQueue.main.async { [weak self] in
                    self?.onViewportTransform?()
                }
            }
        }

        override func resetCursorRects() {
            super.resetCursorRects()
            if onDirectBox != nil, magnification <= 1.02 {
                addCursorRect(bounds, cursor: .crosshair)
            }
        }

        private func topLeftPoint(from event: NSEvent) -> CGPoint {
            let p = convert(event.locationInWindow, from: nil)
            let y = isFlipped ? p.y : (bounds.height - p.y)
            return CGPoint(
                x: min(max(0, p.x), bounds.width),
                y: min(max(0, y), bounds.height)
            )
        }

        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2, let doc = documentView {
                dragStart = nil
                dragEngaged = false
                if magnification > 1.05 {
                    Haptics.detent()
                    animator().magnification = 1
                } else {
                    let point = doc.convert(event.locationInWindow, from: nil)
                    animator().setMagnification(2.5, centeredAt: point)
                }
                window?.invalidateCursorRects(for: self)
                scheduleViewportSync()
                return
            }
            if onDirectBox != nil, magnification <= 1.02 || event.modifierFlags.contains(.option) {
                dragStart = topLeftPoint(from: event)
                dragEngaged = false
                return
            }
            super.mouseDown(with: event)
        }

        override func mouseDragged(with event: NSEvent) {
            guard let start = dragStart else {
                super.mouseDragged(with: event)
                return
            }
            let cur = topLeftPoint(from: event)
            if !dragEngaged, hypot(cur.x - start.x, cur.y - start.y) >= 6 {
                dragEngaged = true
            }
            guard dragEngaged else { return }
            let rect = CGRect(
                x: min(start.x, cur.x),
                y: min(start.y, cur.y),
                width: abs(cur.x - start.x),
                height: abs(cur.y - start.y)
            )
            onDirectBox?(.changed(rect, bounds.size))
        }

        override func mouseUp(with event: NSEvent) {
            guard let start = dragStart else {
                super.mouseUp(with: event)
                return
            }
            dragStart = nil
            let wasEngaged = dragEngaged
            dragEngaged = false
            guard wasEngaged else { return }
            let cur = topLeftPoint(from: event)
            let rect = CGRect(
                x: min(start.x, cur.x),
                y: min(start.y, cur.y),
                width: abs(cur.x - start.x),
                height: abs(cur.y - start.y)
            )
            if rect.width >= 12, rect.height >= 12 {
                onDirectBox?(.ended(rect, bounds.size))
            } else {
                onDirectBox?(.cancelled)
            }
        }
    }
}
#endif
