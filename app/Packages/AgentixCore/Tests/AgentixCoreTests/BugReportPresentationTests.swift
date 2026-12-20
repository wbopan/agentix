import CoreGraphics
import Foundation
import Testing
@testable import AgentixCore

private func node(
    _ id: Int,
    presenting: Bool = false,
    dismissing: Bool = false,
    transient: Bool = false,
    inWindow: Bool = true
) -> PresentedControllerNode {
    PresentedControllerNode(
        id: id,
        isBeingPresented: presenting,
        isBeingDismissed: dismissing,
        isTransientOverlay: transient,
        hasViewInWindow: inWindow
    )
}

@Suite("Bug report presentation")
@MainActor
struct BugReportPresentationTests {
    @Test("Overlay window level stays above the app window (0) and below UITextEffectsWindow (~10).")
    func overlayWindowLevelStaysAboveTheApp() {
        let normal = BugReportPresentationPolicy.overlayWindowLevel(above: 0)
        #expect(normal == 1, "overlay above normal window should be level 1, got \(normal)")
        let negative = BugReportPresentationPolicy.overlayWindowLevel(above: -5)
        #expect(negative == 1, "overlay above negative window level should floor at 1, got \(negative)")
        let elevated = BugReportPresentationPolicy.overlayWindowLevel(above: 2)
        #expect(elevated == 3, "overlay above level 2 should be 3, got \(elevated)")
        let capped = BugReportPresentationPolicy.overlayWindowLevel(above: 10)
        #expect(capped == BugReportPresentationPolicy.maxOverlayWindowLevel, "overlay level must stay below keyboard/effects windows, got \(capped)")
    }

    @Test("WebView blank-page fill policy never paints occluded background webviews over an active modal.")
    func webviewBlankPageFillPolicyNeverPaints() {
        #expect(BugReportPresentationPolicy.shouldCaptureWebView(inTopPresentedSubtree: false, hasActiveModal: false),
              "root webviews are eligible when no modal is open")
        #expect(!BugReportPresentationPolicy.shouldCaptureWebView(inTopPresentedSubtree: false, hasActiveModal: true),
              "background chat webview behind InfoView/SettingsView must not be pasted over the sheet")
        #expect(BugReportPresentationPolicy.shouldCaptureWebView(inTopPresentedSubtree: true, hasActiveModal: true),
              "webview inside topmost modal (e.g. PhoneCoverHost -> FileViewer) remains eligible")
    }

    @Test("Presenter-chain resolution covers root, single sheet, nested modals, transitions, and transient overlays.")
    func presenterChainResolutionCoversRootSingleSheet() {
        #expect(BugReportPresenterResolver.resolve(chain: []) == .unavailable,
              "empty controller chain is unavailable")

        // Plain root view (or MacSettingsWindow root).
        #expect(BugReportPresenterResolver.resolve(chain: [node(0)]) == .presentOn(nodeID: 0),
              "single root controller should present directly")

        // Single modal sheet (InfoView, SettingsView, StepSheet).
        #expect(BugReportPresenterResolver.resolve(chain: [node(0), node(1)]) == .presentOn(nodeID: 1),
              "active sheet should become the presenter")

        // Nested modals (e.g. PhoneCoverHost -> FileViewer -> MediaPreviewSheet).
        #expect(BugReportPresenterResolver.resolve(chain: [node(0), node(1), node(2)]) == .presentOn(nodeID: 2),
              "deepest modal in stack should become the presenter")

        // Outermost controller currently animating in or out -> wait for transition.
        #expect(BugReportPresenterResolver.resolve(chain: [node(0), node(1, presenting: true)]) == .waitForTransition(nodeID: 1),
              "presenting modal must wait for transition")
        #expect(BugReportPresenterResolver.resolve(chain: [node(0), node(1, dismissing: true)]) == .waitForTransition(nodeID: 1),
              "dismissing modal must wait for transition")

        // Ancestor transitioning with child on top -> wait for outermost transitioning node.
        #expect(BugReportPresenterResolver.resolve(chain: [node(0, dismissing: true), node(1)]) == .waitForTransition(nodeID: 0),
              "transitioning ancestor must wait for transition")

        // Transient overlay (UIAlertController / ShareSheet / IconPicker popover) over root.
        #expect(
            BugReportPresenterResolver.resolve(chain: [node(0), node(1, transient: true)])
                == .dismissTransientThenPresent(transientID: 1, hostID: 0),
            "transient overlay over root should dismiss transient then present on root"
        )

        // Transient overlay over an active sheet (e.g. InfoView -> alert/popover).
        #expect(
            BugReportPresenterResolver.resolve(chain: [node(0), node(1), node(2, transient: true)])
                == .dismissTransientThenPresent(transientID: 2, hostID: 1),
            "transient overlay over InfoView should dismiss transient then present on InfoView"
        )

        // Nested transient overlays clear from the earliest transient child above host.
        #expect(
            BugReportPresenterResolver.resolve(chain: [node(0), node(1), node(2, transient: true), node(3, transient: true)])
                == .dismissTransientThenPresent(transientID: 2, hostID: 1),
            "stacked transient overlays should dismiss from the first transient child above host"
        )

        // Detached tail falls back to nearest attached non-transient ancestor.
        #expect(
            BugReportPresenterResolver.resolve(chain: [node(0), node(1, inWindow: false)]) == .presentOn(nodeID: 0),
            "detached tail should fall back to nearest attached ancestor"
        )
        #expect(
            BugReportPresenterResolver.resolve(chain: [node(0, inWindow: false)]) == .unavailable,
            "detached root with no attached controller is unavailable"
        )
    }

    @Test("Lifecycle state machine: normal present -> dismiss -> idle, debounce, and ShakeMonitor sync.")
    func lifecycleStateMachineNormalPresentDismissIdle() {
        var state = BugReportPresentationState()
        let d1 = UUID()
        let d2 = UUID()

        #expect(!state.isActive && !state.isShakePaused, "initial state must be idle with shake unpaused")
        #expect(state.begin(draftID: d1) == true, "begin succeeds from idle")
        #expect(state.isActive && state.isShakePaused && state.currentDraftID == d1, "presenting pauses shake")
        #expect(state.begin(draftID: d2) == false, "rapid duplicate trigger while presenting must be debounced")

        #expect(state.markPresented(draftID: d1) == .settled, "markPresented settles into presented")
        #expect(state.phase == .presented(draftID: d1), "phase is presented")
        #expect(state.begin(draftID: d2) == false, "trigger while already presented must be debounced")

        // Programmatic close (Cancel / Send / external bugDraft = nil).
        #expect(state.requestDismiss(draftID: d1) == .dismissUIKit, "dismiss from presented triggers UIKit dismiss")
        #expect(state.phase == .dismissing(draftID: d1), "phase is dismissing")
        #expect(state.isActive && state.isShakePaused, "shake stays paused during dismiss animation")
        #expect(state.begin(draftID: d2) == false, "trigger during dismiss animation must be debounced")
        #expect(state.requestDismiss(draftID: d1) == .noop, "duplicate dismiss while dismissing is a no-op")

        #expect(state.finishDismiss(draftID: d2) == false, "stale/unknown draftID cannot finish active dismiss")
        #expect(state.finishDismiss(draftID: d1) == true, "matching draftID finishes dismiss")
        #expect(state.phase == .idle && !state.isActive && !state.isShakePaused, "idle after dismiss resumes shake")
        #expect(state.finishDismiss(draftID: d1) == false, "second finishDismiss (e.g. viewDidDisappear after delegate) is idempotent")
    }

    @Test("Interactive swipe-down dismiss & stale-callback protection across sequential reports.")
    func interactiveSwipeDownDismissStaleCallbackProtection() {
        var state = BugReportPresentationState()
        let d1 = UUID()
        let d2 = UUID()

        #expect(state.begin(draftID: d1) == true, "start d1")
        #expect(state.markPresented(draftID: d1) == .settled, "present d1")
        // User swipes down: UIAdaptivePresentationControllerDelegate calls finishDismiss directly.
        #expect(state.finishDismiss(draftID: d1) == true, "swipe-down completes directly from presented")
        #expect(!state.isActive && !state.isShakePaused, "shake resumed immediately after swipe-down")

        // Next report opens right away; delayed viewDidDisappear from d1 must NOT close d2.
        #expect(state.begin(draftID: d2) == true, "start d2")
        #expect(state.markPresented(draftID: d2) == .settled, "present d2")
        #expect(state.finishDismiss(draftID: d1) == false, "late callback from d1 must be ignored while d2 is active")
        #expect(state.phase == .presented(draftID: d2), "d2 remains presented")
    }

    @Test("Dismiss requested mid-present animation waits for present completion then dismisses immediately.")
    func dismissRequestedMidPresentAnimationWaitsFor() {
        var state = BugReportPresentationState()
        let d1 = UUID()

        #expect(state.begin(draftID: d1) == true, "start d1")
        #expect(state.requestDismiss(draftID: nil) == .waitForPresentCompletion,
              "external bugDraft = nil mid-present should queue pendingDismiss")
        #expect(state.markPresented(draftID: d1) == .dismissNow,
              "once UIKit finishes presenting, state must instruct immediate dismissal")
        #expect(state.phase == .dismissing(draftID: d1), "phase moves directly to dismissing")
        #expect(state.finishDismiss(draftID: d1) == true, "finishDismiss returns to idle")
        #expect(!state.isActive && !state.isShakePaused, "idle after deferred dismiss")
    }

    @Test("Transition retries are bounded so a stuck transition never locks bugDraft or ShakeMonitor.")
    func transitionRetriesAreBoundedSoAStuck() {
        var state = BugReportPresentationState()
        let d1 = UUID()

        #expect(state.begin(draftID: d1) == true, "start d1")
        for attempt in 1...BugReportPresentationPolicy.maxTransitionRetries {
            #expect(state.deferForTransition(draftID: d1) == .retry(attempt: attempt),
                  "retry \(attempt) should stay in waitingForTransition")
            #expect(state.phase == .waitingForTransition(draftID: d1, attempt: attempt),
                  "phase records attempt \(attempt)")
        }
        #expect(state.deferForTransition(draftID: d1) == .abort,
              "exceeding maxTransitionRetries must abort cleanly")
        #expect(state.phase == .idle && !state.isShakePaused,
              "aborting restores idle and unpauses shake")
    }

    @Test("Cancelling while waitingForTransition immediately resets without waiting for UIKit.")
    func cancellingWhileWaitingfortransitionImmediatelyResetsWithoutWaiting() {
        var state = BugReportPresentationState()
        let d1 = UUID()

        #expect(state.begin(draftID: d1) == true, "start d1")
        #expect(state.deferForTransition(draftID: d1) == .retry(attempt: 1), "enter waitingForTransition")
        #expect(state.requestDismiss(draftID: nil) == .cancelImmediately,
              "dismiss during waitingForTransition cancels immediately")
        #expect(state.phase == .idle && !state.isShakePaused, "idle after immediate cancel")
    }

    @Test("Presentation failure (no scene / dropped present) clears cleanly and unpauses ShakeMonitor.")
    func presentationFailureNoSceneDroppedPresentClears() {
        var state = BugReportPresentationState()
        let d1 = UUID()
        let d2 = UUID()

        #expect(state.begin(draftID: d1) == true, "start d1")
        #expect(state.failPresentation(draftID: d2) == false, "wrong draftID cannot fail active presentation")
        #expect(state.failPresentation(draftID: d1) == true, "matching draftID fails cleanly")
        #expect(state.phase == .idle && !state.isActive && !state.isShakePaused, "idle after failure")
        #expect(state.begin(draftID: d2) == true, "subsequent report can open right away after a failure")
    }

    @MainActor
    @Test("Eager screenshot compositing scales overlays cleanly and stays safe to encode off MainActor.")
    func eagerScreenshotCompositingIsOffMainActorSafe() async throws {
        func solidImage(width: Int, height: Int, r: CGFloat, g: CGFloat, b: CGFloat) -> CGImage {
            let ctx = CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )!
            ctx.setFillColor(red: r, green: g, blue: b, alpha: 1)
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
            return ctx.makeImage()!
        }

        // 2x Retina base (200x100 px for 100x50 pt) with an overlay on the right half (50..100 pt).
        let base = solidImage(width: 200, height: 100, r: 0, g: 0, b: 1)
        let overlay = solidImage(width: 100, height: 100, r: 1, g: 0, b: 0)
        let composited = try #require(
            BugReportScreenshotCompositor.composite(
                base: base,
                pointSize: CGSize(width: 100, height: 50),
                overlays: [(rect: CGRect(x: 50, y: 0, width: 50, height: 50), image: overlay)]
            )
        )
        #expect(composited.width == 200)
        #expect(composited.height == 100)

        // Read back pixels on a detached background task (mirroring BugReport.send off-main-thread JPEG encoding).
        let (leftPixel, rightPixel) = await Task.detached(priority: .userInitiated) {
            var buf = [UInt8](repeating: 0, count: 200 * 100 * 4)
            buf.withUnsafeMutableBytes { raw in
                let ctx = CGContext(
                    data: raw.baseAddress,
                    width: 200,
                    height: 100,
                    bitsPerComponent: 8,
                    bytesPerRow: 200 * 4,
                    space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                )!
                ctx.draw(composited, in: CGRect(x: 0, y: 0, width: 200, height: 100))
            }
            let leftIdx = (50 * 200 + 25) * 4
            let rightIdx = (50 * 200 + 150) * 4
            return (
                [buf[leftIdx], buf[leftIdx + 1], buf[leftIdx + 2]],
                [buf[rightIdx], buf[rightIdx + 1], buf[rightIdx + 2]]
            )
        }.value

        #expect(leftPixel[2] > 240 && leftPixel[0] < 15, "left half preserves blue base")
        #expect(rightPixel[0] > 240 && rightPixel[2] < 15, "right half shows red overlay")
    }
}
