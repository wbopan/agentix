import Foundation

/// Pure visibility rules for custom placeholder overlays over native text inputs
/// (`NSTextView`, `UITextView`, `UITextField`).
///
/// During IME composition (such as Chinese Pinyin or Japanese Kana), AppKit's `NSTextView`
/// inserts marked pre-edit text without posting `textDidChange`, and clears it via
/// `setMarkedText("")`, `unmarkText()`, or `doCommand(by:)` without always notifying delegates.
/// Gating placeholder visibility on both committed text and active marked-text state prevents
/// overlap while composing and restores the placeholder immediately when composition is canceled
/// or deleted.
public enum ComposerPlaceholderVisibility {
    /// Returns `true` when the placeholder overlay should be displayed.
    public static func shouldShow(
        text: String,
        hasMarkedText: Bool,
        voiceActive: Bool = false
    ) -> Bool {
        !voiceActive && text.isEmpty && !hasMarkedText
    }
}
