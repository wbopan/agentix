import AgentixCore
import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - DisplayLink weak proxy

private final class VoiceFadeDisplayLinkProxy: NSObject {
    private let onTick: @MainActor () -> Void

    init(onTick: @escaping @MainActor () -> Void) {
        self.onTick = onTick
    }

    @objc func step(_ link: CADisplayLink) {
        let callback = onTick
        MainActor.assumeIsolated {
            callback()
        }
    }
}

#if os(macOS)

// MARK: - macOS NSTextView Voice Text Fade Controller

/// Drives smooth, restrained per-range fade-in and fade-out transitions for voice dictation inside
/// an AppKit `NSTextView` (`MacComposerTextView` and `InlineReplyNSTextView`).
///
/// Uses TextKit 1 `NSLayoutManager` temporary `.foregroundColor` attributes for fade-in so
/// `NSTextStorage`, `UndoManager`, caret selection, height measurement, and IME `markedRange` are
/// never mutated or disturbed. Pure removals (e.g. cancelling dictation or ASR retraction) render a
/// brief, non-interactive fade-out ghost over only the departing characters so preserved draft text
/// stays rock-solid.
@MainActor
final class MacVoiceTextFadeController {
    private weak var textView: NSTextView?
    private var timeline = VoiceTextFadeTimeline(fadeInDuration: Motion.arriveTime)
    private nonisolated(unsafe) var displayLink: CADisplayLink?
    private var hasAppliedTempAttributes = false
    private weak var activeGhost: NSView?
    private var ghostSeq = 0

    init(textView: NSTextView) {
        self.textView = textView
    }

    deinit {
        displayLink?.invalidate()
    }

    var isAnimating: Bool {
        timeline.isAnimating || hasAppliedTempAttributes || activeGhost != nil
    }

    /// Seeds the controller with already-visible settled text without animating.
    func reset(settledText: String = "") {
        stopDisplayLink()
        clearGhost()
        clearTemporaryAttributes()
        timeline.reset(settledText: settledText)
    }

    /// Immediately finishes any active fade (e.g. when the user begins typing or IME composition).
    func finishImmediately() {
        stopDisplayLink()
        clearGhost()
        clearTemporaryAttributes()
        timeline.finishImmediately()
    }

    /// Detaches the display link and clears any in-flight temporary attributes when the text view
    /// leaves its window (so a reused composer never retains translucent ink after re-attachment).
    func detachFromWindow() {
        finishImmediately()
    }

    /// Atomically applies a voice text update and drives fade-in on newly inserted/revised ranges
    /// or fade-out on pure removals.
    func transition(
        from previousText: String,
        to nextText: String,
        animated: Bool,
        singleLine: Bool = false,
        applyText: () -> Void
    ) {
        let canAnimate = animated && !PlatformApp.reduceMotion
            && Prefs.bool(Prefs.voiceTextFade, default: SettingsDefaults.voiceTextFade)
            && textView?.window != nil
        let previewDiff = VoiceTextTransition.diff(from: previousText, to: nextText)
        let now = CACurrentMediaTime()

        if canAnimate, previewDiff.isPureRemoval {
            let liveAlphas = timeline.currentText.utf16.elementsEqual(previousText.utf16)
                ? timeline.currentAlphas(at: now)
                : []
            spawnRemovalGhost(
                previousText: previousText,
                removedRange: previewDiff.removedRange,
                inFlightAlphas: liveAlphas,
                singleLine: singleLine
            )
        } else {
            clearGhost()
        }

        applyText()

        if !timeline.currentText.utf16.elementsEqual(previousText.utf16) {
            timeline.reset(settledText: previousText)
        }
        timeline.transition(to: nextText, at: now, animate: canAnimate)
        applyFrame(at: now)

        if timeline.isAnimating {
            startDisplayLink()
        } else {
            stopDisplayLink()
        }
    }

    // MARK: Frame loop & temporary attributes

    private func startDisplayLink() {
        guard displayLink == nil, let tv = textView, tv.window != nil else { return }
        let proxy = VoiceFadeDisplayLinkProxy { [weak self] in
            self?.tick()
        }
        let link = tv.displayLink(target: proxy, selector: #selector(VoiceFadeDisplayLinkProxy.step(_:)))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
    }

    private func tick() {
        guard let tv = textView, tv.window != nil else {
            finishImmediately()
            return
        }
        if tv.hasMarkedText() {
            finishImmediately()
            return
        }
        applyFrame(at: CACurrentMediaTime())
    }

    private func applyFrame(at now: TimeInterval) {
        guard let tv = textView, let lm = tv.layoutManager, let storage = tv.textStorage else {
            stopDisplayLink()
            timeline.finishImmediately()
            return
        }
        let totalLen = storage.length
        if hasAppliedTempAttributes, totalLen > 0 {
            lm.removeTemporaryAttribute(.foregroundColor, forCharacterRange: NSRange(location: 0, length: totalLen))
        }

        let active = timeline.evaluate(at: now)
        guard !active.isEmpty, totalLen > 0 else {
            hasAppliedTempAttributes = false
            stopDisplayLink()
            return
        }

        var resolvedInk = NSColor.labelColor
        tv.effectiveAppearance.performAsCurrentDrawingAppearance {
            resolvedInk = NSColor.labelColor.usingColorSpace(.sRGB) ?? NSColor.labelColor
        }

        for span in active {
            let start = max(0, min(span.range.location, totalLen))
            let end = max(start, min(span.range.end, totalLen))
            guard end > start else { continue }
            let color = resolvedInk.withAlphaComponent(CGFloat(span.alpha))
            lm.addTemporaryAttribute(.foregroundColor, value: color, forCharacterRange: NSRange(location: start, length: end - start))
        }
        hasAppliedTempAttributes = true
    }

    private func clearTemporaryAttributes() {
        guard hasAppliedTempAttributes,
              let tv = textView,
              let lm = tv.layoutManager,
              let storage = tv.textStorage else {
            hasAppliedTempAttributes = false
            return
        }
        let len = storage.length
        if len > 0 {
            lm.removeTemporaryAttribute(.foregroundColor, forCharacterRange: NSRange(location: 0, length: len))
        }
        hasAppliedTempAttributes = false
    }

    // MARK: Pure-removal fade-out ghost

    private func clearGhost() {
        ghostSeq &+= 1
        activeGhost?.removeFromSuperview()
        activeGhost = nil
    }

    private func spawnRemovalGhost(
        previousText: String,
        removedRange: VoiceTextRange,
        inFlightAlphas: [VoiceTextFadeTimeline.ActiveAlphaSpan],
        singleLine: Bool
    ) {
        clearGhost()
        guard let tv = textView,
              let scroll = tv.enclosingScrollView,
              let host = scroll.superview,
              !previousText.isEmpty,
              !removedRange.isEmpty,
              scroll.bounds.width > 1,
              scroll.bounds.height > 1 else { return }

        let totalUTF16 = (previousText as NSString).length
        let start = max(0, min(removedRange.location, totalUTF16))
        let end = max(start, min(removedRange.end, totalUTF16))
        guard end > start else { return }

        let ghostScroll = NonInteractiveGhostScrollView(frame: scroll.frame)
        ghostScroll.drawsBackground = false
        ghostScroll.hasVerticalScroller = false
        ghostScroll.hasHorizontalScroller = false
        ghostScroll.borderType = .noBorder
        ghostScroll.wantsLayer = true
        ghostScroll.alphaValue = scroll.alphaValue

        let ghostTV = NonInteractiveGhostTextView(frame: tv.frame)
        _ = ghostTV.layoutManager
        ghostTV.isEditable = false
        ghostTV.isSelectable = false
        ghostTV.drawsBackground = false
        ghostTV.isRichText = true
        ghostTV.textContainerInset = tv.textContainerInset
        ghostTV.textContainer?.lineFragmentPadding = tv.textContainer?.lineFragmentPadding ?? 0
        ghostTV.textContainer?.widthTracksTextView = tv.textContainer?.widthTracksTextView ?? !singleLine
        ghostTV.textContainer?.heightTracksTextView = tv.textContainer?.heightTracksTextView ?? false
        if let containerSize = tv.textContainer?.containerSize {
            ghostTV.textContainer?.containerSize = containerSize
        }
        if singleLine {
            ghostTV.textContainer?.maximumNumberOfLines = 1
        }

        let attr = NSMutableAttributedString(string: previousText)
        let fullRange = NSRange(location: 0, length: totalUTF16)
        if let storage = tv.textStorage, storage.length == totalUTF16 {
            storage.enumerateAttributes(in: fullRange, options: []) { attrs, range, _ in
                attr.addAttributes(attrs, range: range)
            }
        } else {
            attr.addAttributes(tv.typingAttributes, range: fullRange)
        }
        // Only the removed voice slice is visible in the ghost; preserved prefix/suffix stay clear
        // so live text underneath never double-renders.
        attr.addAttribute(.foregroundColor, value: NSColor.clear, range: fullRange)
        attr.addAttribute(.foregroundColor, value: NSColor.labelColor, range: NSRange(location: start, length: end - start))
        for span in inFlightAlphas {
            let s = max(start, min(span.range.location, end))
            let e = max(s, min(span.range.end, end))
            guard e > s else { continue }
            attr.addAttribute(
                .foregroundColor,
                value: NSColor.labelColor.withAlphaComponent(CGFloat(span.alpha)),
                range: NSRange(location: s, length: e - s)
            )
        }

        ghostTV.textStorage?.setAttributedString(attr)
        ghostScroll.documentView = ghostTV
        ghostScroll.contentView.setBoundsOrigin(scroll.contentView.bounds.origin)
        host.addSubview(ghostScroll, positioned: .above, relativeTo: scroll)

        activeGhost = ghostScroll
        ghostSeq &+= 1
        let seq = ghostSeq

        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = Motion.leaveTime
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            ghostScroll.animator().alphaValue = 0
        } completionHandler: { [weak self, weak ghostScroll] in
            Task { @MainActor in
                ghostScroll?.removeFromSuperview()
                guard let self, self.ghostSeq == seq else { return }
                self.activeGhost = nil
            }
        }
    }
}

private final class NonInteractiveGhostScrollView: NSScrollView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private final class NonInteractiveGhostTextView: NSTextView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

#else

// MARK: - iOS UITextView Voice Text Fade Controller

/// Drives smooth per-range fade-in and fade-out transitions for voice dictation on iOS/iPadOS
/// `UITextView` surfaces (`ComposerView.voicePreview` and `ComposerView.textView`).
///
/// Updates `.foregroundColor` directly on `textStorage` inside `disableUndoRegistration()` so
/// iOS TextKit 2 fragment views repaint reliably at 60/120fps without polluting `UndoManager`,
/// firing `textViewDidChange`, moving `selectedRange`, or interfering with IME `markedTextRange`.
/// Pure removals render a brief, non-interactive fade-out ghost over only the departing slice.
@MainActor
final class IOSVoiceTextFadeController {
    private weak var textView: UITextView?
    private var timeline = VoiceTextFadeTimeline(fadeInDuration: Motion.arriveTime)
    private nonisolated(unsafe) var displayLink: CADisplayLink?
    private var hasAppliedFade = false
    private weak var activeGhost: UIView?
    private var ghostSeq = 0

    init(textView: UITextView) {
        self.textView = textView
    }

    deinit {
        displayLink?.invalidate()
    }

    var isAnimating: Bool {
        timeline.isAnimating || hasAppliedFade || activeGhost != nil
    }

    var currentText: String {
        timeline.currentText
    }

    /// Seeds the controller with already-visible settled text without animating.
    func reset(settledText: String = "") {
        stopDisplayLink()
        clearGhost()
        clearFadeAttributes()
        timeline.reset(settledText: settledText)
    }

    /// Immediately finishes any active fade (e.g. when the user starts typing or IME composition).
    func finishImmediately() {
        stopDisplayLink()
        clearGhost()
        clearFadeAttributes()
        timeline.finishImmediately()
    }

    /// Transfers an in-flight timeline from another controller (e.g. iOS `voicePreview` -> `textView`
    /// when voice finishes in stop mode) and transitions smoothly to `nextText` without blinking.
    func handoff(
        from source: IOSVoiceTextFadeController,
        to nextText: String,
        animated: Bool,
        applyText: () -> Void
    ) {
        let transferred = source.timeline
        let previousText = transferred.currentText
        let canAnimate = animated && !PlatformApp.reduceMotion
            && Prefs.bool(Prefs.voiceTextFade, default: SettingsDefaults.voiceTextFade)
            && textView?.window != nil
        let previewDiff = VoiceTextTransition.diff(from: previousText, to: nextText)
        let now = CACurrentMediaTime()

        if canAnimate, previewDiff.isPureRemoval {
            spawnRemovalGhost(
                from: source.textView ?? textView,
                previousText: previousText,
                removedRange: previewDiff.removedRange,
                inFlightAlphas: transferred.currentAlphas(at: now)
            )
        } else {
            clearGhost()
        }

        source.reset(settledText: "")
        applyText()

        timeline = transferred
        timeline.transition(to: nextText, at: now, animate: canAnimate)
        applyFrame(at: now)

        if timeline.isAnimating {
            startDisplayLink()
        } else {
            stopDisplayLink()
        }
    }

    /// Atomically applies a voice text update and drives fade-in on newly inserted/revised ranges
    /// or fade-out on pure removals.
    func transition(
        from previousText: String,
        to nextText: String,
        animated: Bool,
        applyText: () -> Void
    ) {
        let canAnimate = animated && !PlatformApp.reduceMotion
            && Prefs.bool(Prefs.voiceTextFade, default: SettingsDefaults.voiceTextFade)
            && textView?.window != nil
        let previewDiff = VoiceTextTransition.diff(from: previousText, to: nextText)
        let now = CACurrentMediaTime()

        if canAnimate, previewDiff.isPureRemoval {
            let liveAlphas = timeline.currentText.utf16.elementsEqual(previousText.utf16)
                ? timeline.currentAlphas(at: now)
                : []
            spawnRemovalGhost(
                from: textView,
                previousText: previousText,
                removedRange: previewDiff.removedRange,
                inFlightAlphas: liveAlphas
            )
        } else {
            clearGhost()
        }

        applyText()

        if !timeline.currentText.utf16.elementsEqual(previousText.utf16) {
            timeline.reset(settledText: previousText)
        }
        timeline.transition(to: nextText, at: now, animate: canAnimate)
        applyFrame(at: now)

        if timeline.isAnimating {
            startDisplayLink()
        } else {
            stopDisplayLink()
        }
    }

    // MARK: Frame loop & rendering

    private func startDisplayLink() {
        guard displayLink == nil, textView?.window != nil else { return }
        let proxy = VoiceFadeDisplayLinkProxy { [weak self] in
            self?.tick()
        }
        let link = CADisplayLink(target: proxy, selector: #selector(VoiceFadeDisplayLinkProxy.step(_:)))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
    }

    private func tick() {
        guard let tv = textView, tv.window != nil else {
            finishImmediately()
            return
        }
        if tv.markedTextRange != nil {
            finishImmediately()
            return
        }
        applyFrame(at: CACurrentMediaTime())
    }

    private static func isValidSelection(_ range: NSRange, maxLength: Int) -> Bool {
        range.location != NSNotFound
            && range.location <= maxLength
            && range.length <= maxLength - range.location
    }

    private func restoreTypingInk(on tv: UITextView) {
        var typing = tv.typingAttributes
        typing[.foregroundColor] = UIColor.label
        tv.typingAttributes = typing
    }

    private func applyFrame(at now: TimeInterval) {
        guard let tv = textView else {
            stopDisplayLink()
            timeline.finishImmediately()
            return
        }
        let totalLen = tv.textStorage.length
        let active = timeline.evaluate(at: now)

        if totalLen > 0, (hasAppliedFade || !active.isEmpty) {
            let savedSelection = tv.selectedRange
            let undo = tv.undoManager
            undo?.disableUndoRegistration()
            let storage = tv.textStorage
            storage.beginEditing()
            storage.addAttribute(.foregroundColor, value: UIColor.label, range: NSRange(location: 0, length: totalLen))
            for span in active {
                let start = max(0, min(span.range.location, totalLen))
                let end = max(start, min(span.range.end, totalLen))
                guard end > start else { continue }
                storage.addAttribute(
                    .foregroundColor,
                    value: UIColor.label.withAlphaComponent(CGFloat(span.alpha)),
                    range: NSRange(location: start, length: end - start)
                )
            }
            storage.endEditing()
            undo?.enableUndoRegistration()
            if tv.selectedRange != savedSelection, Self.isValidSelection(savedSelection, maxLength: totalLen) {
                tv.selectedRange = savedSelection
            }
        }
        restoreTypingInk(on: tv)
        hasAppliedFade = !active.isEmpty

        if active.isEmpty {
            stopDisplayLink()
        }
    }

    private func clearFadeAttributes() {
        guard hasAppliedFade, let tv = textView else {
            if let tv = textView { restoreTypingInk(on: tv) }
            hasAppliedFade = false
            return
        }
        let totalLen = tv.textStorage.length
        if totalLen > 0 {
            let savedSelection = tv.selectedRange
            let undo = tv.undoManager
            undo?.disableUndoRegistration()
            tv.textStorage.beginEditing()
            tv.textStorage.addAttribute(.foregroundColor, value: UIColor.label, range: NSRange(location: 0, length: totalLen))
            tv.textStorage.endEditing()
            undo?.enableUndoRegistration()
            if tv.selectedRange != savedSelection, Self.isValidSelection(savedSelection, maxLength: totalLen) {
                tv.selectedRange = savedSelection
            }
        }
        restoreTypingInk(on: tv)
        hasAppliedFade = false
    }

    // MARK: Pure-removal fade-out ghost

    private func clearGhost() {
        ghostSeq &+= 1
        activeGhost?.removeFromSuperview()
        activeGhost = nil
    }

    private func spawnRemovalGhost(
        from sourceView: UITextView?,
        previousText: String,
        removedRange: VoiceTextRange,
        inFlightAlphas: [VoiceTextFadeTimeline.ActiveAlphaSpan]
    ) {
        clearGhost()
        guard let sourceView,
              let host = sourceView.superview,
              !previousText.isEmpty,
              !removedRange.isEmpty,
              sourceView.bounds.width > 1,
              sourceView.bounds.height > 1 else { return }

        let totalUTF16 = (previousText as NSString).length
        let start = max(0, min(removedRange.location, totalUTF16))
        let end = max(start, min(removedRange.end, totalUTF16))
        guard end > start else { return }

        let ghost = UITextView(frame: sourceView.frame)
        ghost.backgroundColor = .clear
        ghost.isEditable = false
        ghost.isSelectable = false
        // Keep scrolling enabled so scrolled multiline drafts honor contentOffset; touch input
        // stays disabled via isUserInteractionEnabled = false.
        ghost.isScrollEnabled = true
        ghost.isUserInteractionEnabled = false
        ghost.alpha = sourceView.alpha
        ghost.textContainer.lineFragmentPadding = sourceView.textContainer.lineFragmentPadding
        ghost.textContainerInset = sourceView.textContainerInset
        ghost.showsVerticalScrollIndicator = false
        ghost.showsHorizontalScrollIndicator = false

        let attr: NSMutableAttributedString
        if let existing = sourceView.attributedText, existing.length == totalUTF16 {
            attr = NSMutableAttributedString(attributedString: existing)
        } else {
            var attrs: [NSAttributedString.Key: Any] = [:]
            if let font = sourceView.font { attrs[.font] = font }
            attr = NSMutableAttributedString(string: previousText, attributes: attrs)
        }
        let fullRange = NSRange(location: 0, length: totalUTF16)
        attr.addAttribute(.foregroundColor, value: UIColor.clear, range: fullRange)
        attr.addAttribute(.foregroundColor, value: UIColor.label, range: NSRange(location: start, length: end - start))
        for span in inFlightAlphas {
            let s = max(start, min(span.range.location, end))
            let e = max(s, min(span.range.end, end))
            guard e > s else { continue }
            attr.addAttribute(
                .foregroundColor,
                value: UIColor.label.withAlphaComponent(CGFloat(span.alpha)),
                range: NSRange(location: s, length: e - s)
            )
        }

        ghost.attributedText = attr
        ghost.layoutIfNeeded()
        ghost.contentOffset = sourceView.contentOffset
        host.insertSubview(ghost, aboveSubview: sourceView)

        activeGhost = ghost
        ghostSeq &+= 1
        let seq = ghostSeq

        UIView.animate(
            withDuration: Motion.leaveTime,
            delay: 0,
            options: [.curveEaseIn, .beginFromCurrentState, .allowUserInteraction]
        ) {
            ghost.alpha = 0
        } completion: { [weak self, weak ghost] _ in
            ghost?.removeFromSuperview()
            guard let self, self.ghostSeq == seq else { return }
            self.activeGhost = nil
        }
    }
}

#endif
