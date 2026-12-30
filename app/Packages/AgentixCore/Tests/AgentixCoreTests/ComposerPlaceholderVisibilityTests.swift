import Testing
@testable import AgentixCore

@Suite("Composer placeholder visibility")
struct ComposerPlaceholderVisibilityTests {
    @Test("Hides placeholder immediately during IME pre-edit composition even when committed text is empty")
    func hidesDuringMarkedText() {
        #expect(ComposerPlaceholderVisibility.shouldShow(text: "", hasMarkedText: false))
        #expect(!ComposerPlaceholderVisibility.shouldShow(text: "", hasMarkedText: true))
    }

    @Test("Restores placeholder when IME composition is canceled or deleted back to empty")
    func restoresAfterCancelOrDelete() {
        // Start composition on empty field -> hidden
        #expect(!ComposerPlaceholderVisibility.shouldShow(text: "", hasMarkedText: true))
        // Cancel composition (Esc / setMarkedText("") / deleteBackward) -> restored
        #expect(ComposerPlaceholderVisibility.shouldShow(text: "", hasMarkedText: false))
        // Commit text -> stays hidden
        #expect(!ComposerPlaceholderVisibility.shouldShow(text: "你好", hasMarkedText: false))
        // Start new composition after committed text -> stays hidden
        #expect(!ComposerPlaceholderVisibility.shouldShow(text: "你好", hasMarkedText: true))
        // Clear all text -> restored
        #expect(ComposerPlaceholderVisibility.shouldShow(text: "", hasMarkedText: false))
    }

    @Test("Stays hidden for whitespace text or while voice input is active")
    func whitespaceAndVoice() {
        #expect(!ComposerPlaceholderVisibility.shouldShow(text: " ", hasMarkedText: false))
        #expect(!ComposerPlaceholderVisibility.shouldShow(text: "", hasMarkedText: false, voiceActive: true))
        #expect(!ComposerPlaceholderVisibility.shouldShow(text: "", hasMarkedText: true, voiceActive: true))
    }
}
