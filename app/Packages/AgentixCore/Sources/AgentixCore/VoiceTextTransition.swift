import Foundation

/// A UTF-16 character range aligned to Swift `Character` (grapheme cluster) boundaries.
public struct VoiceTextRange: Equatable, Sendable {
    public var location: Int
    public var length: Int

    public init(location: Int, length: Int) {
        self.location = max(0, location)
        self.length = max(0, length)
    }

    public var end: Int { location + length }
    public var isEmpty: Bool { length <= 0 }
}

/// Grapheme-aligned UTF-16 diff between two snapshots of a text field during voice dictation.
///
/// The unchanged prefix `[0, prefixLength)` and unchanged suffix `[newLength - suffixLength, newLength)`
/// are preserved without flickering; only `insertedRange` (new or revised characters) fades in, and
/// pure removals (`removedRange` with empty `insertedRange`) can fade out cleanly.
public struct VoiceTextDiff: Equatable, Sendable {
    public let prefixLength: Int
    public let suffixLength: Int
    public let insertedRange: VoiceTextRange
    public let removedRange: VoiceTextRange
    public let oldLength: Int
    public let newLength: Int

    public var hasChanges: Bool {
        !insertedRange.isEmpty || !removedRange.isEmpty
    }

    public var isPureRemoval: Bool {
        insertedRange.isEmpty && !removedRange.isEmpty
    }
}

/// Pure helpers for streaming voice-dictation text transitions.
public enum VoiceTextTransition {
    /// Computes a grapheme-cluster-aligned UTF-16 diff between `oldText` and `newText`.
    /// Never splits surrogate pairs, emoji, or combining character sequences.
    public static func diff(from oldText: String, to newText: String) -> VoiceTextDiff {
        let oldUTF16 = oldText.utf16.count
        let newUTF16 = newText.utf16.count
        if oldText.utf16.elementsEqual(newText.utf16) {
            return VoiceTextDiff(
                prefixLength: oldUTF16,
                suffixLength: 0,
                insertedRange: VoiceTextRange(location: oldUTF16, length: 0),
                removedRange: VoiceTextRange(location: oldUTF16, length: 0),
                oldLength: oldUTF16,
                newLength: newUTF16
            )
        }

        let oldChars = Array(oldText)
        let newChars = Array(newText)
        let minCount = min(oldChars.count, newChars.count)

        var prefixChars = 0
        var prefixUTF16 = 0
        while prefixChars < minCount,
              oldChars[prefixChars].utf16.elementsEqual(newChars[prefixChars].utf16) {
            prefixUTF16 += oldChars[prefixChars].utf16.count
            prefixChars += 1
        }

        let remainingMax = min(oldChars.count - prefixChars, newChars.count - prefixChars)
        var suffixChars = 0
        var suffixUTF16 = 0
        while suffixChars < remainingMax,
              oldChars[oldChars.count - 1 - suffixChars].utf16.elementsEqual(newChars[newChars.count - 1 - suffixChars].utf16) {
            suffixUTF16 += oldChars[oldChars.count - 1 - suffixChars].utf16.count
            suffixChars += 1
        }

        let insertedLen = max(0, newUTF16 - prefixUTF16 - suffixUTF16)
        let removedLen = max(0, oldUTF16 - prefixUTF16 - suffixUTF16)
        return VoiceTextDiff(
            prefixLength: prefixUTF16,
            suffixLength: suffixUTF16,
            insertedRange: VoiceTextRange(location: prefixUTF16, length: insertedLen),
            removedRange: VoiceTextRange(location: prefixUTF16, length: removedLen),
            oldLength: oldUTF16,
            newLength: newUTF16
        )
    }

    /// Cubic ease-out curve (`1 - (1 - t)^3`), clamped to `[0, 1]`.
    public static func easeOut(_ progress: Double) -> Double {
        let t = max(0, min(1, progress))
        let inv = 1 - t
        return 1 - inv * inv * inv
    }

    /// Splits a newly inserted substring into up to `maxChunks` grapheme-aligned UTF-16 subranges
    /// so longer voice bursts glide in softly left-to-right without creating per-character overhead.
    public static func waveSubranges(
        in text: String,
        insertedRange: VoiceTextRange,
        minGraphemesForWave: Int = 4,
        maxChunks: Int = 4
    ) -> [VoiceTextRange] {
        guard !insertedRange.isEmpty else { return [] }
        let utf16 = text.utf16
        guard insertedRange.end <= utf16.count,
              let startIdx = utf16.index(utf16.startIndex, offsetBy: insertedRange.location, limitedBy: utf16.endIndex),
              let endIdx = utf16.index(startIdx, offsetBy: insertedRange.length, limitedBy: utf16.endIndex) else {
            return [insertedRange]
        }
        let slice = text[startIdx..<endIdx]
        let chars = Array(slice)
        guard chars.count >= minGraphemesForWave, maxChunks > 1 else {
            return [insertedRange]
        }

        let chunkCount = min(maxChunks, chars.count)
        let baseSize = chars.count / chunkCount
        let remainder = chars.count % chunkCount
        var result: [VoiceTextRange] = []
        result.reserveCapacity(chunkCount)
        var charOffset = 0
        var utf16Offset = insertedRange.location
        for i in 0..<chunkCount {
            let count = baseSize + (i < remainder ? 1 : 0)
            var len = 0
            for j in 0..<count {
                len += chars[charOffset + j].utf16.count
            }
            if len > 0 {
                result.append(VoiceTextRange(location: utf16Offset, length: len))
            }
            charOffset += count
            utf16Offset += len
        }
        return result.isEmpty ? [insertedRange] : result
    }
}

/// Visibility rules for the quiet `"Listening…"` voice placeholder shown in an empty text field
/// between dictation start and the first recognized words.
public enum VoiceListeningPlaceholder {
    public static func shouldShow(
        voiceActive: Bool,
        displayedText: String,
        hasMarkedText: Bool = false
    ) -> Bool {
        voiceActive && displayedText.isEmpty && !hasMarkedText
    }
}

/// Tracks active per-range fade-in spans across streaming ASR partial updates and finalization.
///
/// Design invariants:
/// - Unchanged prefix and suffix characters keep their existing `startedAt` progress (settled text
///   stays at alpha `1.0` and never flickers when new words arrive).
/// - Newly arrived or revised characters fade smoothly from `0 -> 1` over `fadeInDuration` using
///   cubic ease-out (with a tiny capped wave spread for multi-character bursts).
/// - Pure removals return the removed range so callers can render a restrained fade-out ghost
///   without blocking live editing, caret placement, or height layout.
public struct VoiceTextFadeTimeline: Sendable {
    public struct Span: Equatable, Sendable {
        public var range: VoiceTextRange
        public var startedAt: TimeInterval

        public init(range: VoiceTextRange, startedAt: TimeInterval) {
            self.range = range
            self.startedAt = startedAt
        }
    }

    public struct ActiveAlphaSpan: Equatable, Sendable {
        public let range: VoiceTextRange
        public let alpha: Double

        public init(range: VoiceTextRange, alpha: Double) {
            self.range = range
            self.alpha = alpha
        }
    }

    public let fadeInDuration: TimeInterval
    public let maxWaveSpread: TimeInterval
    public private(set) var currentText: String = ""
    public private(set) var spans: [Span] = []

    public init(
        fadeInDuration: TimeInterval = 0.20,
        maxWaveSpread: TimeInterval = 0.06
    ) {
        self.fadeInDuration = max(0.01, fadeInDuration)
        self.maxWaveSpread = max(0, maxWaveSpread)
    }

    public var isAnimating: Bool { !spans.isEmpty }

    /// Seeds the timeline with already-visible settled text (no fade animation).
    public mutating func reset(settledText: String = "") {
        currentText = settledText
        spans.removeAll()
    }

    /// Immediately finishes all in-flight spans while preserving `currentText`.
    public mutating func finishImmediately() {
        spans.removeAll()
    }

    /// Transitions from `currentText` to `nextText` at timestamp `now`.
    /// When `animate` is `false` (e.g., Reduce Motion), settles immediately with zero active spans.
    @discardableResult
    public mutating func transition(
        to nextText: String,
        at now: TimeInterval,
        animate: Bool
    ) -> VoiceTextDiff {
        let diff = VoiceTextTransition.diff(from: currentText, to: nextText)
        currentText = nextText
        guard animate else {
            spans.removeAll()
            return diff
        }
        guard diff.hasChanges else {
            pruneSettled(at: now)
            return diff
        }

        let oldSuffixStart = diff.oldLength - diff.suffixLength
        let delta = diff.newLength - diff.oldLength

        var preserved: [Span] = []
        preserved.reserveCapacity(spans.count + 4)
        for span in spans {
            if now - span.startedAt >= fadeInDuration - 1e-6 { continue }
            // Keep portion strictly inside the unchanged prefix.
            let leftStart = span.range.location
            let leftEnd = min(span.range.end, diff.prefixLength)
            if leftEnd > leftStart {
                preserved.append(Span(
                    range: VoiceTextRange(location: leftStart, length: leftEnd - leftStart),
                    startedAt: span.startedAt
                ))
            }
            // Keep and shift portion strictly inside the unchanged suffix.
            let rightStart = max(span.range.location, oldSuffixStart)
            let rightEnd = span.range.end
            if rightEnd > rightStart {
                let shiftedStart = rightStart + delta
                if shiftedStart >= 0, shiftedStart + (rightEnd - rightStart) <= diff.newLength {
                    preserved.append(Span(
                        range: VoiceTextRange(location: shiftedStart, length: rightEnd - rightStart),
                        startedAt: span.startedAt
                    ))
                }
            }
        }

        if !diff.insertedRange.isEmpty {
            let chunks = VoiceTextTransition.waveSubranges(in: nextText, insertedRange: diff.insertedRange)
            let count = chunks.count
            let step = count > 1 ? maxWaveSpread / Double(count - 1) : 0
            for (idx, chunk) in chunks.enumerated() {
                preserved.append(Span(range: chunk, startedAt: now + Double(idx) * step))
            }
        }

        spans = preserved
        return diff
    }

    /// Non-mutating snapshot of active non-opaque alpha spans at `now` (used to seed removal ghosts
    /// at their live opacity when mid-fade text is cancelled).
    public func currentAlphas(at now: TimeInterval) -> [ActiveAlphaSpan] {
        guard !spans.isEmpty else { return [] }
        let maxLen = currentText.utf16.count
        var active: [ActiveAlphaSpan] = []
        active.reserveCapacity(spans.count)
        for span in spans {
            let clampedStart = max(0, min(span.range.location, maxLen))
            let clampedEnd = max(clampedStart, min(span.range.end, maxLen))
            guard clampedEnd > clampedStart else { continue }
            let elapsed = now - span.startedAt
            if elapsed >= fadeInDuration - 1e-6 { continue }
            let alpha = elapsed <= 0 ? 0.0 : VoiceTextTransition.easeOut(elapsed / fadeInDuration)
            active.append(ActiveAlphaSpan(
                range: VoiceTextRange(location: clampedStart, length: clampedEnd - clampedStart),
                alpha: alpha
            ))
        }
        return active
    }

    /// Evaluates active non-opaque alpha spans at timestamp `now`, pruning any spans that have
    /// reached full opacity (`1.0`). Returns an empty array once all text has settled.
    public mutating func evaluate(at now: TimeInterval) -> [ActiveAlphaSpan] {
        guard !spans.isEmpty else { return [] }
        let maxLen = currentText.utf16.count
        var remaining: [Span] = []
        var active: [ActiveAlphaSpan] = []
        remaining.reserveCapacity(spans.count)
        active.reserveCapacity(spans.count)

        for span in spans {
            let clampedStart = max(0, min(span.range.location, maxLen))
            let clampedEnd = max(clampedStart, min(span.range.end, maxLen))
            guard clampedEnd > clampedStart else { continue }
            let elapsed = now - span.startedAt
            if elapsed >= fadeInDuration - 1e-6 { continue }
            let clampedRange = VoiceTextRange(location: clampedStart, length: clampedEnd - clampedStart)
            remaining.append(Span(range: clampedRange, startedAt: span.startedAt))
            let alpha = elapsed <= 0 ? 0.0 : VoiceTextTransition.easeOut(elapsed / fadeInDuration)
            active.append(ActiveAlphaSpan(range: clampedRange, alpha: alpha))
        }

        spans = remaining
        return active
    }

    private mutating func pruneSettled(at now: TimeInterval) {
        spans.removeAll { now - $0.startedAt >= fadeInDuration - 1e-6 }
    }
}
