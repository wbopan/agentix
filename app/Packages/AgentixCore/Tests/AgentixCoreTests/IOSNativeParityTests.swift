import AgentixCore
import Testing

@Suite("iOS/iPadOS native parity Phase 2 policies")
struct IOSNativeParityTests {
    @Test("Layered iOS ⌘W closes modal -> palette -> subpage -> open pane in strict priority")
    func iosLayeredClosePriority() {
        #expect(SwarmRouting.iosCloseAction(hasModal: true, hasPalette: true, hasSubpage: true, hasOpenPane: true) == .dismissModal)
        #expect(SwarmRouting.iosCloseAction(hasModal: false, hasPalette: true, hasSubpage: true, hasOpenPane: true) == .dismissPalette)
        #expect(SwarmRouting.iosCloseAction(hasModal: false, hasPalette: false, hasSubpage: true, hasOpenPane: true) == .closeSubpage)
        #expect(SwarmRouting.iosCloseAction(hasModal: false, hasPalette: false, hasSubpage: false, hasOpenPane: true) == .closePane)
        #expect(SwarmRouting.iosCloseAction(hasModal: false, hasPalette: false, hasSubpage: false, hasOpenPane: false) == nil)
    }

    @Test("TextScalePolicy steps up, down, clamps at ends, and resets to 1.0")
    func textScaleStepping() {
        let up1 = TextScalePolicy.step(from: 1.0, delta: 1)
        #expect(up1.scale == 1.08)
        #expect(up1.changed)

        let down1 = TextScalePolicy.step(from: 1.0, delta: -1)
        #expect(down1.scale == 0.92)
        #expect(down1.changed)

        let atMax = TextScalePolicy.step(from: 1.35, delta: 1)
        #expect(atMax.scale == 1.35)
        #expect(!atMax.changed)

        let atMin = TextScalePolicy.step(from: 0.85, delta: -1)
        #expect(atMin.scale == 0.85)
        #expect(!atMin.changed)

        let unsetUp = TextScalePolicy.step(from: 0, delta: 1)
        #expect(unsetUp.scale == 1.08)
        #expect(unsetUp.changed)

        let resetFromZoom = TextScalePolicy.reset(from: 1.25)
        #expect(resetFromZoom.scale == 1.0)
        #expect(resetFromZoom.changed)

        let resetAtDefault = TextScalePolicy.reset(from: 1.0)
        #expect(resetAtDefault.scale == 1.0)
        #expect(!resetAtDefault.changed)
    }

    @Test("IOSTrackpadSwipePolicy.classifyPan keeps both axes in the same unit")
    func trackpadPanAxisConsistentUnits() {
        // Horizontal two-finger swipe: 10pt X, 1.5pt Y with 333pt/s X, 50pt/s Y must classify as .back.
        #expect(IOSTrackpadSwipePolicy.classifyPan(
            translationX: 10, translationY: 1.5, velocityX: 333, velocityY: 50
        ) == .horizontal(.back))
        // Vertical two-finger scroll: 1.5pt X, 10pt Y with 50pt/s X, 333pt/s Y must classify as .vertical.
        #expect(IOSTrackpadSwipePolicy.classifyPan(
            translationX: 1.5, translationY: 10, velocityX: 50, velocityY: 333
        ) == .vertical)
        // Small translation falls back to both velocity axes consistently.
        #expect(IOSTrackpadSwipePolicy.classifyPan(
            translationX: -2, translationY: 0.5, velocityX: -220, velocityY: 30
        ) == .horizontal(.forward))
        #expect(IOSTrackpadSwipePolicy.classifyPan(
            translationX: 1, translationY: 2, velocityX: 40, velocityY: 240
        ) == .vertical)
    }

    @Test("IOSTrackpadSwipePolicy pan progress and commit rules respect direction and reverse cancellation")
    func trackpadPanCommitRules() {
        #expect(IOSTrackpadSwipePolicy.panProgress(translationX: 70, direction: .back, fullTravel: 140) == 0.5)
        #expect(IOSTrackpadSwipePolicy.panProgress(translationX: -70, direction: .forward, fullTravel: 140) == 0.5)
        #expect(IOSTrackpadSwipePolicy.panProgress(translationX: -30, direction: .back, fullTravel: 140) == 0)

        // Commit by travel distance
        #expect(IOSTrackpadSwipePolicy.shouldCommitPan(translationX: 72, velocityX: 10, direction: .back))
        #expect(IOSTrackpadSwipePolicy.shouldCommitPan(translationX: -72, velocityX: -10, direction: .forward))

        // Commit by flick velocity
        #expect(IOSTrackpadSwipePolicy.shouldCommitPan(translationX: 28, velocityX: 500, direction: .back))
        #expect(IOSTrackpadSwipePolicy.shouldCommitPan(translationX: -28, velocityX: -500, direction: .forward))

        // Reversing velocity cancels commit even past distance
        #expect(!IOSTrackpadSwipePolicy.shouldCommitPan(translationX: 80, velocityX: -200, direction: .back))
        #expect(!IOSTrackpadSwipePolicy.shouldCommitPan(translationX: -80, velocityX: 200, direction: .forward))

        // Short slow drag does not commit
        #expect(!IOSTrackpadSwipePolicy.shouldCommitPan(translationX: 30, velocityX: 120, direction: .back))
    }

    @Test("IOSTrackpadSwipePolicy pane edge back guards strip, bottom indicator, web history, and horizontal scroll")
    func paneEdgeBackGuards() {
        #expect(IOSTrackpadSwipePolicy.allowsPaneEdgeBack(
            startX: 20, startY: 200, containerHeight: 800,
            canGoBackPane: true, webHandlesOwnHistory: false, isExcludedSurface: false, horizontalProbe: .free
        ))
        // Outside leading strip
        #expect(!IOSTrackpadSwipePolicy.allowsPaneEdgeBack(
            startX: 60, startY: 200, containerHeight: 800,
            canGoBackPane: true, webHandlesOwnHistory: false, isExcludedSurface: false, horizontalProbe: .free
        ))
        // Inside bottom home-indicator exclusion zone
        #expect(!IOSTrackpadSwipePolicy.allowsPaneEdgeBack(
            startX: 20, startY: 790, containerHeight: 800,
            canGoBackPane: true, webHandlesOwnHistory: false, isExcludedSurface: false, horizontalProbe: .free
        ))
        // WebKit owns back history
        #expect(!IOSTrackpadSwipePolicy.allowsPaneEdgeBack(
            startX: 20, startY: 200, containerHeight: 800,
            canGoBackPane: true, webHandlesOwnHistory: true, isExcludedSurface: false, horizontalProbe: .free
        ))
        // Horizontal scroll container can still scroll left
        #expect(!IOSTrackpadSwipePolicy.allowsPaneEdgeBack(
            startX: 20, startY: 200, containerHeight: 800,
            canGoBackPane: true, webHandlesOwnHistory: false, isExcludedSurface: false,
            horizontalProbe: HorizontalScrollProbe(canScrollLeft: true, canScrollRight: false)
        ))
    }

    @Test("PDFZoomPolicy toggles double-tap smart zoom and emits single fit-width detent on pinch return")
    func pdfZoomPolicy() {
        let bounds = PDFZoomPolicy.scaleBounds(fitScale: 0.8)
        #expect(bounds.min == 0.8)
        #expect(bounds.max == 4.0)

        let zoomIn = PDFZoomPolicy.doubleTapTarget(currentScale: 0.8, fitScale: 0.8, maxScale: 4.0)
        #expect(!zoomIn.resetsToFit)
        #expect(abs(zoomIn.scale - 1.76) < 0.001)

        let reset = PDFZoomPolicy.doubleTapTarget(currentScale: 1.76, fitScale: 0.8, maxScale: 4.0)
        #expect(reset.resetsToFit)
        #expect(reset.scale == 0.8)

        let z1 = PDFZoomPolicy.pinchDetentTransition(currentScale: 1.4, fitScale: 0.8, wasZoomed: false)
        #expect(z1.wasZoomed)
        #expect(!z1.fireDetent)

        let z2 = PDFZoomPolicy.pinchDetentTransition(currentScale: 0.81, fitScale: 0.8, wasZoomed: z1.wasZoomed)
        #expect(!z2.wasZoomed)
        #expect(z2.fireDetent)

        // Repeated calls at fit scale do not re-fire
        let z3 = PDFZoomPolicy.pinchDetentTransition(currentScale: 0.8, fitScale: 0.8, wasZoomed: z2.wasZoomed)
        #expect(!z3.wasZoomed)
        #expect(!z3.fireDetent)

        // Wide poster PDFs with fitScale < 0.25 stay allowed to fit width
        let poster = PDFZoomPolicy.scaleBounds(fitScale: 0.12)
        #expect(abs(poster.min - 0.12) < 0.001)
        #expect(poster.max == 4.0)
    }

    @Test("PreviewFilename unwraps swarm://media hash URLs to preserve real filename extensions")
    func previewFilenameSwarmMedia() {
        #expect(PreviewFilename.suggested(
            from: "swarm://media/a1b2c3d4?src=%2Fv1%2Fmedia%2Fphoto.jpg",
            draftName: nil
        ) == "photo.jpg")
        #expect(PreviewFilename.suggested(
            from: "swarm://media/a1b2c3d4?src=%2Fv1%2Fmedia%2Fopaque",
            draftName: "chart.png"
        ) == "chart.png")
    }
}
