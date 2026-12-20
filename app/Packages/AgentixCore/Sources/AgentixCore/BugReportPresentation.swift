import CoreGraphics
import Foundation

/// Pure policy, presenter-chain resolution, and presentation lifecycle state machine for
/// `BugReportPresenter`.
///
/// Kept free of UIKit imports so `AgentixCoreTests` tests it directly under `swift test`.
public enum BugReportPresentationPolicy {
    /// Maximum retries waiting for an in-flight UIKit presentation/dismissal transition before
    /// aborting cleanly so `model.bugDraft` and `ShakeMonitor` can never hang.
    public static let maxTransitionRetries = 6

    /// Interval (seconds) between fallback retries when waiting on a UIKit transition.
    public static let transitionRetryDelay: Double = 0.2

    /// `UIWindow.Level.normal` raw value (`0`). `UITextEffectsWindow` starts around `10`,
    /// `.statusBar` is `1000`, and `.alert` is `2000`. Keeping the iOS/iPadOS overlay window at
    /// `normal + 1` (capped below `normal + 5`) floats the bug report sheet above the app window
    /// and every `.sheet` / `.fullScreenCover` / alert / picker while staying strictly below the
    /// system keyboard, IME candidate bar, and Cut/Copy/Paste edit menus.
    public static let normalWindowLevel: Double = 0
    public static let maxOverlayWindowLevel: Double = 5

    public static func overlayWindowLevel(above sourceWindowLevel: Double) -> Double {
        let base = max(normalWindowLevel, sourceWindowLevel)
        return min(base + 1, maxOverlayWindowLevel)
    }

    /// Whether `BugReport.fillBlankPages` may composite a `WKWebView` snapshot into the captured
    /// screenshot. When a modal (such as `InfoView` or `SettingsView`) is presented over the root
    /// window, only web views inside that topmost modal (e.g. `PhoneCoverHost` -> `FileViewer`)
    /// are eligible so an occluded background chat web view is never painted on top of the sheet.
    public static func shouldCaptureWebView(inTopPresentedSubtree: Bool, hasActiveModal: Bool) -> Bool {
        !hasActiveModal || inTopPresentedSubtree
    }
}

/// Snapshot of one controller along a `UIWindow.rootViewController -> presentedViewController` chain.
public struct PresentedControllerNode: Equatable, Sendable {
    public let id: Int
    public let isBeingPresented: Bool
    public let isBeingDismissed: Bool
    /// Controllers that cannot reliably host another sheet (e.g. `UIAlertController`,
    /// `UIActivityViewController`, `.popover`, or context menu containers).
    public let isTransientOverlay: Bool
    public let hasViewInWindow: Bool

    public var isTransitioning: Bool {
        isBeingPresented || isBeingDismissed
    }

    public init(
        id: Int,
        isBeingPresented: Bool,
        isBeingDismissed: Bool,
        isTransientOverlay: Bool,
        hasViewInWindow: Bool
    ) {
        self.id = id
        self.isBeingPresented = isBeingPresented
        self.isBeingDismissed = isBeingDismissed
        self.isTransientOverlay = isTransientOverlay
        self.hasViewInWindow = hasViewInWindow
    }
}

/// Resolution result for presenting `BugReportSheet` over a UIKit controller chain (Mac Catalyst).
public enum BugReportPresentationTarget: Equatable, Sendable {
    case unavailable
    case waitForTransition(nodeID: Int)
    case presentOn(nodeID: Int)
    /// Dismiss the outermost transient overlay subtree (`transientID`) from `hostID` (after the
    /// screenshot has already been captured) and present `BugReportSheet` on `hostID`.
    case dismissTransientThenPresent(transientID: Int, hostID: Int)
}

public enum BugReportPresenterResolver {
    public static func resolve(chain: [PresentedControllerNode]) -> BugReportPresentationTarget {
        guard !chain.isEmpty else { return .unavailable }

        // If any controller in the chain is currently presenting or dismissing, wait for the
        // outermost transition to settle so UIKit does not drop the presentation.
        if let transitioning = chain.last(where: \.isTransitioning) {
            return .waitForTransition(nodeID: transitioning.id)
        }

        // Walk from the outermost controller toward root.
        guard let last = chain.last else { return .unavailable }

        if !last.isTransientOverlay, last.hasViewInWindow {
            return .presentOn(nodeID: last.id)
        }

        // Find the nearest non-transient ancestor that is attached to a window.
        guard let hostIndex = chain.lastIndex(where: { !$0.isTransientOverlay && $0.hasViewInWindow }) else {
            return .unavailable
        }
        let host = chain[hostIndex]

        // If there is a transient overlay (alert, share sheet, popover) sitting above `host`,
        // dismiss the earliest child directly above `host` so UIKit clears the transient stack in
        // one step, then present on `host`.
        if hostIndex + 1 < chain.count {
            let firstAboveHost = chain[hostIndex + 1]
            if firstAboveHost.isTransientOverlay {
                return .dismissTransientThenPresent(transientID: firstAboveHost.id, hostID: host.id)
            }
        }

        return .presentOn(nodeID: host.id)
    }
}

public enum BugReportPresentationPhase: Equatable, Sendable {
    case idle
    case waitingForTransition(draftID: UUID, attempt: Int)
    case presenting(draftID: UUID)
    case presented(draftID: UUID)
    case dismissing(draftID: UUID)

    public var draftID: UUID? {
        switch self {
        case .idle:
            return nil
        case .waitingForTransition(let id, _),
             .presenting(let id),
             .presented(let id),
             .dismissing(let id):
            return id
        }
    }
}

/// Lifecycle state machine guarding against duplicate sheets, mid-transition races, stale dismiss
/// callbacks, and stuck `bugDraft` / `ShakeMonitor` state.
public struct BugReportPresentationState: Equatable, Sendable {
    public private(set) var phase: BugReportPresentationPhase = .idle
    public private(set) var pendingDismiss = false

    public var currentDraftID: UUID? { phase.draftID }
    public var isActive: Bool { phase != .idle }
    public var isShakePaused: Bool { phase != .idle }

    public enum TransitionDeferResult: Equatable, Sendable {
        case retry(attempt: Int)
        case abort
        case ignore
    }

    public enum PresentCompletionAction: Equatable, Sendable {
        case settled
        case dismissNow
        case ignore
    }

    public enum DismissRequestAction: Equatable, Sendable {
        case noop
        case cancelImmediately
        case waitForPresentCompletion
        case dismissUIKit
    }

    /// Starts a new presentation only when idle; debounces rapid double triggers or triggers
    /// arriving while a previous sheet is still animating out.
    public mutating func begin(draftID: UUID) -> Bool {
        guard phase == .idle else { return false }
        phase = .presenting(draftID: draftID)
        pendingDismiss = false
        return true
    }

    /// Records a retry wait when UIKit has an in-flight transition or transient overlay dismissal.
    public mutating func deferForTransition(
        draftID: UUID,
        maxRetries: Int = BugReportPresentationPolicy.maxTransitionRetries
    ) -> TransitionDeferResult {
        switch phase {
        case .presenting(let id) where id == draftID:
            guard maxRetries > 0 else {
                reset()
                return .abort
            }
            phase = .waitingForTransition(draftID: draftID, attempt: 1)
            return .retry(attempt: 1)
        case .waitingForTransition(let id, let attempt) where id == draftID:
            if attempt >= maxRetries {
                reset()
                return .abort
            }
            let next = attempt + 1
            phase = .waitingForTransition(draftID: draftID, attempt: next)
            return .retry(attempt: next)
        default:
            return .ignore
        }
    }

    /// Transitions from `.waitingForTransition` back into `.presenting` once UIKit begins presenting.
    public mutating func beginPresentingAfterWait(draftID: UUID) -> Bool {
        guard case .waitingForTransition(let id, _) = phase, id == draftID else { return false }
        phase = .presenting(draftID: draftID)
        return true
    }

    /// Called when UIKit finishes presenting the sheet. If dismissal was already requested mid-
    /// present, transitions directly into `.dismissing` and instructs the caller to dismiss now.
    public mutating func markPresented(draftID: UUID) -> PresentCompletionAction {
        switch phase {
        case .presenting(let id) where id == draftID,
             .waitingForTransition(let id, _) where id == draftID:
            if pendingDismiss {
                pendingDismiss = false
                phase = .dismissing(draftID: draftID)
                return .dismissNow
            }
            phase = .presented(draftID: draftID)
            return .settled
        default:
            return .ignore
        }
    }

    /// Requests programmatic dismissal (Cancel, Send, or external `model.bugDraft = nil`).
    /// Pass `nil` to dismiss whichever draft is currently active.
    public mutating func requestDismiss(draftID: UUID?) -> DismissRequestAction {
        guard let activeID = currentDraftID else { return .noop }
        if let draftID, draftID != activeID { return .noop }

        switch phase {
        case .idle:
            return .noop
        case .waitingForTransition:
            reset()
            return .cancelImmediately
        case .presenting:
            pendingDismiss = true
            return .waitForPresentCompletion
        case .presented(let id):
            phase = .dismissing(draftID: id)
            return .dismissUIKit
        case .dismissing:
            return .noop
        }
    }

    /// Completes dismissal (from `dismiss` completion, interactive swipe-down delegate, or
    /// `viewDidDisappear` safety net). Idempotent and ignores stale draft IDs.
    public mutating func finishDismiss(draftID: UUID) -> Bool {
        guard currentDraftID == draftID else { return false }
        reset()
        return true
    }

    /// Aborts a failed presentation (missing scene/presenter, dropped `present`, or retry timeout)
    /// so `model.bugDraft` and `ShakeMonitor` always return to a clean idle state.
    public mutating func failPresentation(draftID: UUID) -> Bool {
        guard currentDraftID == draftID else { return false }
        reset()
        return true
    }

    private mutating func reset() {
        phase = .idle
        pendingDismiss = false
    }

    public init(phase: BugReportPresentationPhase = .idle) {
        self.phase = phase
    }
}

/// Eagerly composites web-view overlay snapshots onto a captured window screenshot in a bitmap
/// `CGContext` so the resulting image never retains a lazy `@MainActor` drawing closure
/// (`NSImage(size:flipped:drawingHandler:)` crashes with `_swift_task_checkIsolatedSwift` when
/// rasterized or JPEG-encoded on a background thread under Swift 6).
public enum BugReportScreenshotCompositor {
    public static func composite(
        base: CGImage,
        pointSize: CGSize,
        overlays: [(rect: CGRect, image: CGImage)]
    ) -> CGImage? {
        let pixelWidth = base.width
        let pixelHeight = base.height
        guard pixelWidth > 0, pixelHeight > 0, pointSize.width > 0, pointSize.height > 0,
              let ctx = CGContext(
                  data: nil,
                  width: pixelWidth,
                  height: pixelHeight,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: CGColorSpaceCreateDeviceRGB(),
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              )
        else { return nil }
        let sx = CGFloat(pixelWidth) / pointSize.width
        let sy = CGFloat(pixelHeight) / pointSize.height
        ctx.draw(base, in: CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight))
        for overlay in overlays {
            let target = CGRect(
                x: overlay.rect.origin.x * sx,
                y: overlay.rect.origin.y * sy,
                width: overlay.rect.size.width * sx,
                height: overlay.rect.size.height * sy
            )
            ctx.draw(overlay.image, in: target)
        }
        return ctx.makeImage()
    }
}
