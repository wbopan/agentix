import Foundation

var failed = 0
@MainActor
func check(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \(msg)\n", stderr)
        failed += 1
    }
}

func node(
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

// 1. Overlay window level stays above the app window (0) and below UITextEffectsWindow (~10).
do {
    let normal = BugReportPresentationPolicy.overlayWindowLevel(above: 0)
    check(normal == 1, "overlay above normal window should be level 1, got \(normal)")
    let negative = BugReportPresentationPolicy.overlayWindowLevel(above: -5)
    check(negative == 1, "overlay above negative window level should floor at 1, got \(negative)")
    let elevated = BugReportPresentationPolicy.overlayWindowLevel(above: 2)
    check(elevated == 3, "overlay above level 2 should be 3, got \(elevated)")
    let capped = BugReportPresentationPolicy.overlayWindowLevel(above: 10)
    check(capped == BugReportPresentationPolicy.maxOverlayWindowLevel, "overlay level must stay below keyboard/effects windows, got \(capped)")
}

// 2. WebView blank-page fill policy never paints occluded background webviews over an active modal.
do {
    check(BugReportPresentationPolicy.shouldCaptureWebView(inTopPresentedSubtree: false, hasActiveModal: false),
          "root webviews are eligible when no modal is open")
    check(!BugReportPresentationPolicy.shouldCaptureWebView(inTopPresentedSubtree: false, hasActiveModal: true),
          "background chat webview behind InfoView/SettingsView must not be pasted over the sheet")
    check(BugReportPresentationPolicy.shouldCaptureWebView(inTopPresentedSubtree: true, hasActiveModal: true),
          "webview inside topmost modal (e.g. PhoneCoverHost -> FileViewer) remains eligible")
}

// 3. Presenter-chain resolution covers root, single sheet, nested modals, transitions, and transient overlays.
do {
    check(BugReportPresenterResolver.resolve(chain: []) == .unavailable,
          "empty controller chain is unavailable")

    // Plain root view (or MacSettingsWindow root).
    check(BugReportPresenterResolver.resolve(chain: [node(0)]) == .presentOn(nodeID: 0),
          "single root controller should present directly")

    // Single modal sheet (InfoView, SettingsView, StepSheet).
    check(BugReportPresenterResolver.resolve(chain: [node(0), node(1)]) == .presentOn(nodeID: 1),
          "active sheet should become the presenter")

    // Nested modals (e.g. PhoneCoverHost -> FileViewer -> MediaPreviewSheet).
    check(BugReportPresenterResolver.resolve(chain: [node(0), node(1), node(2)]) == .presentOn(nodeID: 2),
          "deepest modal in stack should become the presenter")

    // Outermost controller currently animating in or out -> wait for transition.
    check(BugReportPresenterResolver.resolve(chain: [node(0), node(1, presenting: true)]) == .waitForTransition(nodeID: 1),
          "presenting modal must wait for transition")
    check(BugReportPresenterResolver.resolve(chain: [node(0), node(1, dismissing: true)]) == .waitForTransition(nodeID: 1),
          "dismissing modal must wait for transition")

    // Ancestor transitioning with child on top -> wait for outermost transitioning node.
    check(BugReportPresenterResolver.resolve(chain: [node(0, dismissing: true), node(1)]) == .waitForTransition(nodeID: 0),
          "transitioning ancestor must wait for transition")

    // Transient overlay (UIAlertController / ShareSheet / IconPicker popover) over root.
    check(
        BugReportPresenterResolver.resolve(chain: [node(0), node(1, transient: true)])
            == .dismissTransientThenPresent(transientID: 1, hostID: 0),
        "transient overlay over root should dismiss transient then present on root"
    )

    // Transient overlay over an active sheet (e.g. InfoView -> alert/popover).
    check(
        BugReportPresenterResolver.resolve(chain: [node(0), node(1), node(2, transient: true)])
            == .dismissTransientThenPresent(transientID: 2, hostID: 1),
        "transient overlay over InfoView should dismiss transient then present on InfoView"
    )

    // Nested transient overlays clear from the earliest transient child above host.
    check(
        BugReportPresenterResolver.resolve(chain: [node(0), node(1), node(2, transient: true), node(3, transient: true)])
            == .dismissTransientThenPresent(transientID: 2, hostID: 1),
        "stacked transient overlays should dismiss from the first transient child above host"
    )

    // Detached tail falls back to nearest attached non-transient ancestor.
    check(
        BugReportPresenterResolver.resolve(chain: [node(0), node(1, inWindow: false)]) == .presentOn(nodeID: 0),
        "detached tail should fall back to nearest attached ancestor"
    )
    check(
        BugReportPresenterResolver.resolve(chain: [node(0, inWindow: false)]) == .unavailable,
        "detached root with no attached controller is unavailable"
    )
}

// 4. Lifecycle state machine: normal present -> dismiss -> idle, debounce, and ShakeMonitor sync.
do {
    var state = BugReportPresentationState()
    let d1 = UUID()
    let d2 = UUID()

    check(!state.isActive && !state.isShakePaused, "initial state must be idle with shake unpaused")
    check(state.begin(draftID: d1), "begin succeeds from idle")
    check(state.isActive && state.isShakePaused && state.currentDraftID == d1, "presenting pauses shake")
    check(!state.begin(draftID: d2), "rapid duplicate trigger while presenting must be debounced")

    check(state.markPresented(draftID: d1) == .settled, "markPresented settles into presented")
    check(state.phase == .presented(draftID: d1), "phase is presented")
    check(!state.begin(draftID: d2), "trigger while already presented must be debounced")

    // Programmatic close (Cancel / Send / external bugDraft = nil).
    check(state.requestDismiss(draftID: d1) == .dismissUIKit, "dismiss from presented triggers UIKit dismiss")
    check(state.phase == .dismissing(draftID: d1), "phase is dismissing")
    check(state.isActive && state.isShakePaused, "shake stays paused during dismiss animation")
    check(!state.begin(draftID: d2), "trigger during dismiss animation must be debounced")
    check(state.requestDismiss(draftID: d1) == .noop, "duplicate dismiss while dismissing is a no-op")

    check(!state.finishDismiss(draftID: d2), "stale/unknown draftID cannot finish active dismiss")
    check(state.finishDismiss(draftID: d1), "matching draftID finishes dismiss")
    check(state.phase == .idle && !state.isActive && !state.isShakePaused, "idle after dismiss resumes shake")
    check(!state.finishDismiss(draftID: d1), "second finishDismiss (e.g. viewDidDisappear after delegate) is idempotent")
}

// 5. Interactive swipe-down dismiss & stale-callback protection across sequential reports.
do {
    var state = BugReportPresentationState()
    let d1 = UUID()
    let d2 = UUID()

    check(state.begin(draftID: d1), "start d1")
    check(state.markPresented(draftID: d1) == .settled, "present d1")
    // User swipes down: UIAdaptivePresentationControllerDelegate calls finishDismiss directly.
    check(state.finishDismiss(draftID: d1), "swipe-down completes directly from presented")
    check(!state.isActive && !state.isShakePaused, "shake resumed immediately after swipe-down")

    // Next report opens right away; delayed viewDidDisappear from d1 must NOT close d2.
    check(state.begin(draftID: d2), "start d2")
    check(state.markPresented(draftID: d2) == .settled, "present d2")
    check(!state.finishDismiss(draftID: d1), "late callback from d1 must be ignored while d2 is active")
    check(state.phase == .presented(draftID: d2), "d2 remains presented")
}

// 6. Dismiss requested mid-present animation waits for present completion then dismisses immediately.
do {
    var state = BugReportPresentationState()
    let d1 = UUID()

    check(state.begin(draftID: d1), "start d1")
    check(state.requestDismiss(draftID: nil) == .waitForPresentCompletion,
          "external bugDraft = nil mid-present should queue pendingDismiss")
    check(state.markPresented(draftID: d1) == .dismissNow,
          "once UIKit finishes presenting, state must instruct immediate dismissal")
    check(state.phase == .dismissing(draftID: d1), "phase moves directly to dismissing")
    check(state.finishDismiss(draftID: d1), "finishDismiss returns to idle")
    check(!state.isActive && !state.isShakePaused, "idle after deferred dismiss")
}

// 7. Transition retries are bounded so a stuck transition never locks bugDraft or ShakeMonitor.
do {
    var state = BugReportPresentationState()
    let d1 = UUID()

    check(state.begin(draftID: d1), "start d1")
    for attempt in 1...BugReportPresentationPolicy.maxTransitionRetries {
        check(state.deferForTransition(draftID: d1) == .retry(attempt: attempt),
              "retry \(attempt) should stay in waitingForTransition")
        check(state.phase == .waitingForTransition(draftID: d1, attempt: attempt),
              "phase records attempt \(attempt)")
    }
    check(state.deferForTransition(draftID: d1) == .abort,
          "exceeding maxTransitionRetries must abort cleanly")
    check(state.phase == .idle && !state.isShakePaused,
          "aborting restores idle and unpauses shake")
}

// 8. Cancelling while waitingForTransition immediately resets without waiting for UIKit.
do {
    var state = BugReportPresentationState()
    let d1 = UUID()

    check(state.begin(draftID: d1), "start d1")
    check(state.deferForTransition(draftID: d1) == .retry(attempt: 1), "enter waitingForTransition")
    check(state.requestDismiss(draftID: nil) == .cancelImmediately,
          "dismiss during waitingForTransition cancels immediately")
    check(state.phase == .idle && !state.isShakePaused, "idle after immediate cancel")
}

// 9. Presentation failure (no scene / dropped present) clears cleanly and unpauses ShakeMonitor.
do {
    var state = BugReportPresentationState()
    let d1 = UUID()
    let d2 = UUID()

    check(state.begin(draftID: d1), "start d1")
    check(!state.failPresentation(draftID: d2), "wrong draftID cannot fail active presentation")
    check(state.failPresentation(draftID: d1), "matching draftID fails cleanly")
    check(state.phase == .idle && !state.isActive && !state.isShakePaused, "idle after failure")
    check(state.begin(draftID: d2), "subsequent report can open right away after a failure")
}

if failed > 0 {
    fputs("bug report presentation tests: \(failed) FAILED\n", stderr)
    exit(1)
}
print("bug report presentation tests: PASSED")
