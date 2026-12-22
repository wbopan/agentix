import Foundation
import Testing
@testable import AgentixCore

@Suite("Composer field height")
struct ComposerFieldHeightTests {
    @Test("macOS multiline heights stay continuous across 1-8+ lines with no 140pt voice collapse")
    func macMultilineParity() {
        let minH = 36.0
        let line = 23.0
        let maxLines = 8
        let inset = ComposerFieldHeight.verticalInset(minHeight: minH, lineHeight: line)
        #expect(inset == 6.5)

        // Empty draft stays at single-line min height.
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: 0, isEmpty: true, minHeight: minH, lineHeight: line, maxLines: maxLines) == 36.0)
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: 150, isEmpty: true, minHeight: minH, lineHeight: line, maxLines: maxLines) == 36.0)

        // 1..8 lines grow monotonically without collapsing at 140pt (6 lines = 151pt, 8 lines = 197pt).
        for lines in 1...8 {
            let content = Double(lines) * line + 2 * inset
            let expected = max(minH, content)
            let clamped = ComposerFieldHeight.clamped(
                measuredContentHeight: content,
                isEmpty: false,
                minHeight: minH,
                lineHeight: line,
                maxLines: maxLines
            )
            #expect(clamped == expected, "expected \(lines) lines to measure \(expected)pt, got \(clamped)")
        }
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: 6 * line + 2 * inset, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines) == 151.0)
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: 8 * line + 2 * inset, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines) == 197.0)

        // Beyond 8 lines clamps cleanly at 197pt.
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: 12 * line + 2 * inset, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines) == 197.0)
    }

    @Test("iOS 7-8 line drafts keep full maxLines cap instead of collapsing to 6 lines during voice")
    func iosMultilineParityAndCeil() {
        let minH = 48.0
        let line = 26.0
        let maxLines = 8
        let inset = ComposerFieldHeight.verticalInset(minHeight: minH, lineHeight: line)
        #expect(inset == 11.0)

        let sevenLines = 7 * line + 2 * inset // 204pt
        let eightLines = 8 * line + 2 * inset // 230pt
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: sevenLines, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines) == 204.0)
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: eightLines, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines) == 230.0)
        #expect(ComposerFieldHeight.clamped(measuredContentHeight: 10 * line + 2 * inset, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines) == 230.0)

        // Fractional Retina contentSize and ceiled sizeThatFits resolve to the exact same integer point.
        let fractional = ComposerFieldHeight.clamped(measuredContentHeight: 151.333, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines)
        let ceiled = ComposerFieldHeight.clamped(measuredContentHeight: 152.0, isEmpty: false, minHeight: minH, lineHeight: line, maxLines: maxLines)
        #expect(fractional == ceiled)
    }

    @Test("Degenerate widths never wrap text at 0pt; falls back to known field width")
    func usableTextContainerWidthGuards() {
        #expect(ComposerFieldHeight.usableTextContainerWidth(viewWidth: 744, knownFieldWidth: 744, horizontalInset: 16) == 712)
        #expect(ComposerFieldHeight.usableTextContainerWidth(viewWidth: 0, knownFieldWidth: 744, horizontalInset: 16) == 712)
        #expect(ComposerFieldHeight.usableTextContainerWidth(viewWidth: 32, knownFieldWidth: 744, horizontalInset: 16) == 712)
        #expect(ComposerFieldHeight.usableTextContainerWidth(viewWidth: 0, knownFieldWidth: 0, horizontalInset: 16) == nil)
        #expect(ComposerFieldHeight.usableTextContainerWidth(viewWidth: .nan, knownFieldWidth: 32, horizontalInset: 16) == nil)
    }
}
