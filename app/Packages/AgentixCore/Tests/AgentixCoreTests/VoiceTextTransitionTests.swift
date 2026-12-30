import Foundation
import Testing
@testable import AgentixCore

@Suite("Voice dictation text fade transitions")
struct VoiceTextTransitionTests {
    @Test("Pure append diffs only the newly added suffix")
    func pureAppendDiff() {
        let d1 = VoiceTextTransition.diff(from: "", to: "你好")
        #expect(d1.prefixLength == 0)
        #expect(d1.suffixLength == 0)
        #expect(d1.insertedRange == VoiceTextRange(location: 0, length: 2))
        #expect(d1.removedRange.isEmpty)
        #expect(!d1.isPureRemoval)

        let d2 = VoiceTextTransition.diff(from: "你好", to: "你好，帮我看一下")
        #expect(d2.prefixLength == 2)
        #expect(d2.suffixLength == 0)
        #expect(d2.insertedRange == VoiceTextRange(location: 2, length: 6))
        #expect(d2.removedRange.isEmpty)
    }

    @Test("Mid-draft insertion preserves both existing prefix and suffix")
    func midDraftInsertion() {
        let d = VoiceTextTransition.diff(from: "请检查一下", to: "请帮我检查一下")
        #expect(d.prefixLength == 1) // "请"
        #expect(d.suffixLength == 4) // "检查一下"
        #expect(d.insertedRange == VoiceTextRange(location: 1, length: 2)) // "帮我"
        #expect(d.removedRange.isEmpty)
    }

    @Test("Revision preserves shared prefix and suffix without re-fading stable text")
    func revisionDiff() {
        let d = VoiceTextTransition.diff(from: "今天天气真不错，", to: "今天天气真好，")
        #expect(d.prefixLength == 5) // "今天天气真"
        #expect(d.suffixLength == 1) // "，"
        #expect(d.insertedRange == VoiceTextRange(location: 5, length: 1)) // "好"
        #expect(d.removedRange == VoiceTextRange(location: 5, length: 2)) // "不错"
        #expect(!d.isPureRemoval)
    }

    @Test("Pure removal / cancel reports removedRange and isPureRemoval")
    func pureRemovalDiff() {
        let d = VoiceTextTransition.diff(from: "请帮我看一下", to: "请")
        #expect(d.prefixLength == 1)
        #expect(d.suffixLength == 0)
        #expect(d.insertedRange.isEmpty)
        #expect(d.removedRange == VoiceTextRange(location: 1, length: 5))
        #expect(d.isPureRemoval)
    }

    @Test("Grapheme cluster alignment never splits emoji surrogate pairs")
    func emojiSurrogateAlignment() {
        // Two emojis sharing the same high surrogate (\u{D83D}): 😀 (U+1F600) vs 😁 (U+1F601).
        // A raw UTF-16 code-unit diff would match the first surrogate and split the character!
        let d = VoiceTextTransition.diff(from: "Hi 😀!", to: "Hi 😁!")
        #expect(d.prefixLength == 3) // "Hi "
        #expect(d.suffixLength == 1) // "!"
        #expect(d.insertedRange == VoiceTextRange(location: 3, length: 2))
        #expect(d.removedRange == VoiceTextRange(location: 3, length: 2))
    }

    @Test("NFC and NFD mixtures keep UTF-16 bounds exact and never split surrogate pairs or ZWJ emoji")
    func nfcNfdAndZwjSafety() {
        // Counterexample 1: NFD "e\u{0301}" (UTF-16 len 2) vs NFC "\u{00E9}" (UTF-16 len 1) before emoji.
        let d1 = VoiceTextTransition.diff(from: "e\u{0301}x", to: "\u{00E9}😀")
        #expect(d1.prefixLength == 0)
        #expect(d1.suffixLength == 0)
        #expect(d1.insertedRange == VoiceTextRange(location: 0, length: 3))
        #expect(d1.removedRange == VoiceTextRange(location: 0, length: 3))
        #expect(d1.insertedRange.end <= d1.newLength)

        // Counterexample 2: Repeated NFD vs NFC never yields prefixLength > newLength.
        let d2 = VoiceTextTransition.diff(from: "e\u{0301}e\u{0301}x", to: "\u{00E9}\u{00E9}")
        #expect(d2.prefixLength == 0)
        #expect(d2.prefixLength <= d2.newLength)
        #expect(d2.insertedRange == VoiceTextRange(location: 0, length: 2))
        #expect(d2.removedRange == VoiceTextRange(location: 0, length: 5))

        // Canonical-equivalent whole strings with different UTF-16 lengths do not take the identical fast path.
        let d3 = VoiceTextTransition.diff(from: "e\u{0301}", to: "\u{00E9}")
        #expect(d3.prefixLength == 0)
        #expect(d3.oldLength == 2)
        #expect(d3.newLength == 1)
        #expect(d3.insertedRange == VoiceTextRange(location: 0, length: 1))
        #expect(d3.removedRange == VoiceTextRange(location: 0, length: 2))

        // Japanese dakuten NFD ("か\u{3099}") vs NFC ("が") preserves identical trailing suffix cleanly.
        let d4 = VoiceTextTransition.diff(from: "か\u{3099}です", to: "がです")
        #expect(d4.prefixLength == 0)
        #expect(d4.suffixLength == 2) // "です"
        #expect(d4.insertedRange == VoiceTextRange(location: 0, length: 1))
        #expect(d4.removedRange == VoiceTextRange(location: 0, length: 2))

        // ZWJ family emoji differs as a whole grapheme cluster without splitting intermediate code units.
        let family4 = "👨‍👩‍👧‍👦"
        let family3 = "👨‍👩‍👧"
        let d5 = VoiceTextTransition.diff(from: "A\(family4)B", to: "A\(family3)B")
        #expect(d5.prefixLength == 1)
        #expect(d5.suffixLength == 1)
        #expect(d5.insertedRange == VoiceTextRange(location: 1, length: family3.utf16.count))
        #expect(d5.removedRange == VoiceTextRange(location: 1, length: family4.utf16.count))
    }

    @Test("currentAlphas reports live in-flight opacity without mutating timeline spans")
    func currentAlphasSnapshot() {
        var timeline = VoiceTextFadeTimeline(fadeInDuration: 0.20, maxWaveSpread: 0.0)
        timeline.transition(to: "你好", at: 1.00, animate: true)
        let snap = timeline.currentAlphas(at: 1.10)
        #expect(snap.count == 1)
        #expect(snap[0].range == VoiceTextRange(location: 0, length: 2))
        #expect(abs(snap[0].alpha - 0.875) < 0.001)
        // Timeline spans remain untouched after non-mutating snapshot.
        #expect(timeline.spans.count == 1)
    }

    @Test("Streaming partials keep already-settled prefix solid and preserve in-flight progress")
    func streamingPartialsPreserveProgress() {
        var timeline = VoiceTextFadeTimeline(fadeInDuration: 0.20, maxWaveSpread: 0.06)
        timeline.reset(settledText: "前缀")

        // t=1.00: append "你好" -> only [2, 4) fades in; "前缀" has no span (stays alpha 1.0).
        timeline.transition(to: "前缀你好", at: 1.00, animate: true)
        let frame0 = timeline.evaluate(at: 1.00)
        #expect(frame0.count == 1)
        #expect(frame0[0].range == VoiceTextRange(location: 2, length: 2))
        #expect(frame0[0].alpha == 0.0)

        // t=1.10: append "世界" -> [2, 4) must keep startedAt=1.00 (alpha ~0.875), [4, 6) starts at 0.0.
        timeline.transition(to: "前缀你好世界", at: 1.10, animate: true)
        let frame1 = timeline.evaluate(at: 1.10)
        #expect(frame1.count == 2)
        #expect(frame1[0].range == VoiceTextRange(location: 2, length: 2))
        #expect(abs(frame1[0].alpha - 0.875) < 0.001)
        #expect(frame1[1].range == VoiceTextRange(location: 4, length: 2))
        #expect(frame1[1].alpha == 0.0)

        // t=1.20: [2, 4) has settled and is pruned; [4, 6) is halfway (alpha ~0.875).
        let frame2 = timeline.evaluate(at: 1.20)
        #expect(frame2.count == 1)
        #expect(frame2[0].range == VoiceTextRange(location: 4, length: 2))
        #expect(abs(frame2[0].alpha - 0.875) < 0.001)

        // t=1.31: everything settled -> empty active spans and isAnimating == false.
        let frame3 = timeline.evaluate(at: 1.31)
        #expect(frame3.isEmpty)
        #expect(!timeline.isAnimating)
    }

    @Test("Multi-character burst splits into bounded wave chunks that finish within duration + spread")
    func multiCharacterWaveSpread() {
        var timeline = VoiceTextFadeTimeline(fadeInDuration: 0.20, maxWaveSpread: 0.06)
        timeline.transition(to: "今天天气真的非常不错", at: 0.0, animate: true)
        #expect(timeline.spans.count == 4)

        // At t=0.03, earlier chunks have higher alpha than trailing chunks.
        let mid = timeline.evaluate(at: 0.03)
        #expect(mid.count == 4)
        #expect(mid[0].alpha > mid[3].alpha)
        #expect(mid[3].alpha == 0.0) // starts at t=0.06

        // By t=0.27 (> 0.20 + 0.06), all chunks have settled.
        #expect(timeline.evaluate(at: 0.27).isEmpty)
        #expect(!timeline.isAnimating)
    }

    @Test("Mid-draft suffix preserves in-flight span shifted by inserted delta")
    func midDraftSuffixShift() {
        var timeline = VoiceTextFadeTimeline(fadeInDuration: 0.20, maxWaveSpread: 0.0)
        timeline.reset(settledText: "A")
        timeline.transition(to: "A尾", at: 0.0, animate: true)
        // Insert "中" between "A" and "尾" at t=0.05.
        timeline.transition(to: "A中尾", at: 0.05, animate: true)
        let spans = timeline.evaluate(at: 0.05)
        // "尾" shifted from location 1 to 2 and kept its elapsed progress; "中" started at 0.0.
        let tail = spans.first { $0.range == VoiceTextRange(location: 2, length: 1) }
        let mid = spans.first { $0.range == VoiceTextRange(location: 1, length: 1) }
        #expect(tail != nil && tail!.alpha > 0.5)
        #expect(mid != nil && mid!.alpha == 0.0)
    }

    @Test("Reduce Motion (animate: false) settles immediately with no active spans")
    func reduceMotionSettlesImmediately() {
        var timeline = VoiceTextFadeTimeline(fadeInDuration: 0.20, maxWaveSpread: 0.06)
        timeline.transition(to: "你好", at: 0.0, animate: true)
        #expect(timeline.isAnimating)

        timeline.transition(to: "你好世界", at: 0.05, animate: false)
        #expect(!timeline.isAnimating)
        #expect(timeline.evaluate(at: 0.05).isEmpty)
        #expect(timeline.currentText == "你好世界")
    }

    @Test("Listening placeholder shows only while voice is active, empty, and not IME-composing")
    func listeningPlaceholderVisibility() {
        #expect(!VoiceListeningPlaceholder.shouldShow(voiceActive: false, displayedText: ""))
        #expect(VoiceListeningPlaceholder.shouldShow(voiceActive: true, displayedText: ""))
        #expect(!VoiceListeningPlaceholder.shouldShow(voiceActive: true, displayedText: "你好"))
        #expect(!VoiceListeningPlaceholder.shouldShow(voiceActive: true, displayedText: "", hasMarkedText: true))
    }
}
