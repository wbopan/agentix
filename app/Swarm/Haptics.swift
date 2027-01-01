import AgentixCore
import Foundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Centralized, restrained cross-platform haptics (DESIGN.md).
///
/// Ordinary navigation taps (opening a chat, tapping toolbar navigation buttons, opening menus)
/// and sending messages stay silent. Tactile feedback is reserved for physical threshold gestures,
/// snaps/resets, turn stop/voice state shifts, explicit confirmations (copy, capture),
/// destructive actions, and error states.
///
/// - iOS / iPadOS: reuses warmed UIKit Taptic Engine generators tuned for a soft, pillowy feel
///   (`UIImpactFeedbackGenerator(style: .soft)` with calibrated intensities and
///   `UISelectionFeedbackGenerator`), keeping everyday high-frequency gestures gentle while
///   reserving firmer cues for destructive/interrupt and warning/error states.
/// - macOS: bridges physical alignment/threshold detents to `NSHapticFeedbackManager` (`.alignment`)
///   while leaving button/notification haptics silent to match macOS Force Touch conventions.
@MainActor
enum Haptics {
#if os(iOS)
    private enum SoftIntensity {
        static let subtle: CGFloat = 0.45
        static let threshold: CGFloat = 0.50
        static let voiceStart: CGFloat = 0.55
        static let confirm: CGFloat = 0.60
        static let interrupt: CGFloat = 0.80
    }

    private static let softImpact = UIImpactFeedbackGenerator(style: .soft)
    private static let selectionGenerator = UISelectionFeedbackGenerator()
    private static let notificationGenerator = UINotificationFeedbackGenerator()

    private static var isEnabled: Bool {
        Prefs.bool(Prefs.hapticsEnabled, default: SettingsDefaults.hapticsEnabled)
    }
#endif

    static let arrivalPreference = "chatArrivalHaptics"
#if os(iOS)
    private static var lastArrival: TimeInterval?
#endif

    /// Only live transitions in a foreground conversation can trigger this optional cue.
    static func arrival(in session: String) {
#if os(iOS)
        guard isEnabled, UserDefaults.standard.bool(forKey: arrivalPreference),
              !UIAccessibility.isReduceMotionEnabled,
              NotificationManager.shared.isSessionActivelyVisible(session) else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if let lastArrival, now - lastArrival < 2.5 { return }
        lastArrival = now
        softImpact.impactOccurred(intensity: 0.35)
#endif
    }

    /// Pre-warms Taptic Engine generators at the beginning of a continuous touch gesture
    /// (voice hold, drawer drag, sidebar pin drag) so threshold detents fire without latency.
    static func prepareGesture() {
#if os(iOS)
        guard isEnabled else { return }
        softImpact.prepare()
        selectionGenerator.prepare()
#endif
    }

    /// Physical gesture crossing its commit threshold (swipe-to-quote, drawer/peel snap,
    /// trackpad swipe navigation).
    static func threshold() {
#if os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
#else
        guard isEnabled else { return }
        softImpact.impactOccurred(intensity: SoftIntensity.threshold)
#endif
    }

    /// Physical snap, reset, or boundary stop (split divider double-tap reset or min/max clamp,
    /// image zoom settling back to 1x).
    static func detent() {
#if os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
#else
        guard isEnabled else { return }
        selectionGenerator.selectionChanged()
#endif
    }

    /// Interrupting a running turn, destructive confirmation (Archive, danger card button,
    /// confirmed failed-message discard), or deliberate shake triggering Bug Report.
    static func interrupt() {
#if os(iOS)
        guard isEnabled else { return }
        softImpact.impactOccurred(intensity: SoftIntensity.interrupt)
#endif
    }

    /// Voice dictation starting (both press-and-hold activation and hands-free tap).
    static func voiceStart() {
#if os(iOS)
        guard isEnabled else { return }
        softImpact.impactOccurred(intensity: SoftIntensity.voiceStart)
        selectionGenerator.prepare()
        softImpact.prepare()
#endif
    }

    /// Press-and-hold voice gesture snapping between Stop and Send zones.
    static func voiceSnap() {
#if os(iOS)
        guard isEnabled else { return }
        selectionGenerator.selectionChanged()
#endif
    }

    /// Voice dictation stopping into the draft editor (sending stays silent).
    static func voiceStop() {
#if os(iOS)
        guard isEnabled else { return }
        softImpact.impactOccurred(intensity: SoftIntensity.subtle)
#endif
    }

    /// Voice dictation cancelling or entering the outside cancel zone.
    static func voiceCancel() {
#if os(iOS)
        guard isEnabled else { return }
        softImpact.impactOccurred(intensity: SoftIntensity.subtle)
#endif
    }

    /// Discrete selection or toggle step (model/effort/filter switch, radio choice, sidebar fold,
    /// pin drag moving over a new slot/host).
    static func selection() {
#if os(iOS)
        guard isEnabled else { return }
        selectionGenerator.selectionChanged()
#endif
    }

    /// Subtle confirmation for copy actions, quote injection, or committing a pin reorder drop.
    static func copied() {
#if os(iOS)
        guard isEnabled else { return }
        softImpact.impactOccurred(intensity: SoftIntensity.subtle)
#endif
    }

    /// Explicit task completion (inline annotation or spotlight region capture attached,
    /// bug report submitted, unarchive restored).
    static func success() {
#if os(iOS)
        guard isEnabled else { return }
        softImpact.impactOccurred(intensity: SoftIntensity.confirm)
#endif
    }

    /// Caution state before a destructive second tap (arming failed-message Delete).
    static func warning() {
#if os(iOS)
        guard isEnabled else { return }
        notificationGenerator.notificationOccurred(.warning)
#endif
    }

    /// User-visible failure (composer error, stop failure, archive error, bug report upload failure).
    static func error() {
#if os(iOS)
        guard isEnabled else { return }
        notificationGenerator.notificationOccurred(.error)
#endif
    }

    /// Dispatches a haptic request posted from an in-app WebView (`{ action: "haptic", style }`).
    static func trigger(webStyle: String?) {
        switch webStyle {
        case "medium", "interrupt": interrupt()
        case "selection": selection()
        case "copied": copied()
        case "success": success()
        case "warning": warning()
        case "error": error()
        case "detent": detent()
        case "light", "soft", "threshold", nil: threshold()
        default: break
        }
    }
}
