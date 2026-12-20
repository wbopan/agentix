#if os(macOS)
import AppKit
import SwiftUI

/// A zoomable image: pinch or ⌘-scroll to zoom, double-click to zoom in on a point or back out.
struct ZoomableImageView: NSViewRepresentable {
    let image: NSImage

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
        return scroll
    }

    func updateNSView(_ scroll: ZoomScrollView, context: Context) {
        guard let imageView = scroll.documentView as? NSImageView else { return }
        if imageView.image !== image {
            imageView.image = image
            scroll.magnification = 1
        }
    }

    final class ZoomScrollView: NSScrollView {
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
    }
}
#endif
