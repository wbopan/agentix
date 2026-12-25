#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI

/// A zoomable image: pinch or ⌘-scroll to zoom, double-click to zoom in on a point or back out,
/// and two-finger/three-finger horizontal trackpad swipe between sibling images when unzoomed.
struct ZoomableImageView: NSViewRepresentable {
    let image: NSImage
    var viewport: ImageViewportTracker? = nil
    var canSwipePrevious: Bool = false
    var canSwipeNext: Bool = false
    var onSwipePrevious: (@MainActor () -> Void)? = nil
    var onSwipeNext: (@MainActor () -> Void)? = nil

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
        syncSwipeCallbacks(scroll)
        bindViewport(scroll: scroll, imageView: imageView)
        return scroll
    }

    func updateNSView(_ scroll: ZoomScrollView, context: Context) {
        guard let imageView = scroll.documentView as? NSImageView else { return }
        if imageView.image !== image {
            imageView.image = image
            scroll.magnification = 1
        }
        syncSwipeCallbacks(scroll)
        bindViewport(scroll: scroll, imageView: imageView)
    }

    private func syncSwipeCallbacks(_ scroll: ZoomScrollView) {
        scroll.canSwipePrevious = canSwipePrevious
        scroll.canSwipeNext = canSwipeNext
        scroll.onSwipePrevious = onSwipePrevious
        scroll.onSwipeNext = onSwipeNext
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
    }

    final class ZoomScrollView: NSScrollView {
        var canSwipePrevious = false
        var canSwipeNext = false
        var onSwipePrevious: (@MainActor () -> Void)?
        var onSwipeNext: (@MainActor () -> Void)?
        private let swipeTracker = MacMediaSwipeTracker()

        override func layout() {
            super.layout()
            // At rest the image fills the view; zooming scales the whole document.
            if let doc = documentView, magnification <= 1.001, doc.frame.size != contentSize {
                doc.frame = CGRect(origin: .zero, size: contentSize)
            }
        }

        override func mouseDown(with event: NSEvent) {
            guard event.clickCount == 2, let doc = documentView else { return super.mouseDown(with: event) }
            if magnification > 1.05 {
                animator().magnification = 1
            } else {
                let point = doc.convert(event.locationInWindow, from: nil)
                animator().setMagnification(2.5, centeredAt: point)
            }
        }

        override func scrollWheel(with event: NSEvent) {
            if magnification <= 1.02, (canSwipePrevious || canSwipeNext),
               swipeTracker.handleScrollWheel(
                event,
                in: self,
                canPrevious: canSwipePrevious,
                canNext: canSwipeNext,
                onPrevious: { [weak self] in self?.onSwipePrevious?() },
                onNext: { [weak self] in self?.onSwipeNext?() }
               ) {
                return
            }
            super.scrollWheel(with: event)
        }

        override func swipe(with event: NSEvent) {
            if magnification <= 1.02, (canSwipePrevious || canSwipeNext),
               swipeTracker.handleThreeFingerSwipe(
                event,
                in: self,
                canPrevious: canSwipePrevious,
                canNext: canSwipeNext,
                onPrevious: { [weak self] in self?.onSwipePrevious?() },
                onNext: { [weak self] in self?.onSwipeNext?() }
               ) {
                return
            }
            super.swipe(with: event)
        }
    }
}
#endif
