import Foundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Centralized, restrained cross-platform haptics (DESIGN.md).
///
/// Ordinary navigation taps (opening a chat, tapping toolbar navigation buttons, opening menus)
/// stay silent. Tactile feedback is reserved for physical threshold gestures, snaps/resets,
/// message send/stop/voice state shifts, explicit confirmations (copy, capture, card actions),
/// destructive actions, and error states.
///
/// - iOS / iPadOS: reuses warmed UIKit Taptic Engine generators for crisp zero-latency feedback.
/// - macOS: bridges physical alignment/threshold detents to `NSHapticFeedbackManager` (`.alignment`)
///   while leaving button/notification haptics silent to match macOS Force Touch conventions.
@MainActor
enum Haptics {
#if os(iOS)
    private static let lightImpact = UIImpactFeedbackGenerator(style: .light)
    private static let mediumImpact = UIImpactFeedbackGenerator(style: .medium)
    private static let selectionGenerator = UISelectionFeedbackGenerator()
    private static let notificationGenerator = UINotificationFeedbackGenerator()
#endif

    /// Pre-warms Taptic Engine generators at the beginning of a continuous touch gesture
    /// (voice hold, drawer drag, sidebar pin drag) so threshold detents fire without latency.
    static func prepareGesture() {
#if os(iOS)
        lightImpact.prepare()
        mediumImpact.prepare()
        selectionGenerator.prepare()
#endif
    }

    /// Physical gesture crossing its commit threshold (swipe-to-quote, drawer/peel snap,
    /// trackpad swipe navigation).
    static func threshold() {
#if os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
#else
        lightImpact.impactOccurred()
#endif
    }

    /// Physical snap, reset, or boundary stop (split divider double-tap reset or min/max clamp,
    /// image zoom settling back to 1x).
    static func detent() {
#if os(macOS)
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
#else
        selectionGenerator.selectionChanged()
#endif
    }

    /// Sending or queueing a message, tapping Continue, or submitting a card / quick reply.
    static func send() {
#if os(iOS)
        lightImpact.impactOccurred()
#endif
    }

    /// Interrupting a running turn, destructive confirmation (Archive, danger card button,
    /// confirmed failed-message discard), or deliberate shake triggering Bug Report.
    static func interrupt() {
#if os(iOS)
        mediumImpact.impactOccurred()
#endif
    }

    /// Voice dictation starting (both press-and-hold activation and hands-free tap).
    static func voiceStart() {
#if os(iOS)
        mediumImpact.impactOccurred()
        selectionGenerator.prepare()
        lightImpact.prepare()
#endif
    }

    /// Press-and-hold voice gesture snapping between Stop and Send zones.
    static func voiceSnap() {
#if os(iOS)
        selectionGenerator.selectionChanged()
#endif
    }

    /// Voice dictation cancelling or entering the outside cancel zone.
    static func voiceCancel() {
#if os(iOS)
        lightImpact.impactOccurred()
#endif
    }

    /// Discrete selection or toggle step (model/effort/filter switch, radio choice, sidebar fold,
    /// pin drag moving over a new slot/host).
    static func selection() {
#if os(iOS)
        selectionGenerator.selectionChanged()
#endif
    }

    /// Subtle confirmation for copy actions, quote injection, or committing a pin reorder drop.
    static func copied() {
#if os(iOS)
        lightImpact.impactOccurred()
#endif
    }

    /// Explicit task completion (spotlight region capture attached, bug report submitted).
    static func success() {
#if os(iOS)
        notificationGenerator.notificationOccurred(.success)
#endif
    }

    /// Caution state before a destructive second tap (arming failed-message Delete).
    static func warning() {
#if os(iOS)
        notificationGenerator.notificationOccurred(.warning)
#endif
    }

    /// User-visible failure (composer error, stop failure, archive error, bug report upload failure).
    static func error() {
#if os(iOS)
        notificationGenerator.notificationOccurred(.error)
#endif
    }

    /// Dispatches a haptic request posted from an in-app WebView (`{ action: "haptic", style }`).
    static func trigger(webStyle: String?) {
        switch webStyle {
        case "send": send()
        case "medium", "interrupt": interrupt()
        case "selection": selection()
        case "copied": copied()
        case "success": success()
        case "warning": warning()
        case "error": error()
        case "detent": detent()
        case "light", "threshold", nil: threshold()
        default: break
        }
    }
}
