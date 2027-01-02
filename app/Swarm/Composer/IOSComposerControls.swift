#if os(iOS)
import AgentixCore
import SwiftUI
import UIKit

final class ComposerHoldGesture: UIGestureRecognizer {
    var onHold: ((State, CGPoint) -> Void)?
    private var deadline: Task<Void, Never>?
    private var origin = CGPoint.zero
    private var holding = false

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard deadline == nil, !holding, touches.count == 1, let touch = touches.first else {
            cancelHold()
            return
        }
        origin = touch.location(in: nil)
        deadline = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(VoiceZone.holdDuration)) } catch { return }
            guard let self, self.state == .possible, self.view?.window != nil else { return }
            self.state = .began
            guard self.state != .failed, self.state != .cancelled else { return }
            self.holding = true
            self.onHold?(.began, self.origin)
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let p = touches.first?.location(in: nil) else { return }
        if holding {
            state = .changed
            onHold?(.changed, p)
        } else if hypot(p.x - origin.x, p.y - origin.y) > VoiceZone.allowableMovement {
            cancelHold()
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        guard holding, let p = touches.first?.location(in: nil) else { cancelHold(); return }
        holding = false
        state = .ended
        onHold?(.ended, p)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { cancelHold() }

    private func cancelHold() {
        deadline?.cancel()
        state = holding ? .cancelled : .failed
    }

    override func reset() {
        deadline?.cancel()
        deadline = nil
        if holding { onHold?(.cancelled, origin) }
        holding = false
        super.reset()
    }
}

// MARK: - Toolbar pieces

/// Rounds the iPad trackpad pointer highlight to match circular UIKit controls whose visible circle
/// lives on a child layer rather than `self.layer`.
@MainActor
final class CirclePointerDelegate: NSObject, UIPointerInteractionDelegate {
    static let shared = CirclePointerDelegate()

    func pointerInteraction(
        _ interaction: UIPointerInteraction,
        styleFor region: UIPointerRegion
    ) -> UIPointerStyle? {
        guard let view = interaction.view,
              view.window != nil,
              view.bounds.width > 0,
              view.bounds.height > 0 else {
            return nil
        }
        let preview = UITargetedPreview(view: view)
        let side = min(view.bounds.width, view.bounds.height)
        let localSquare = CGRect(
            x: view.bounds.midX - side / 2,
            y: view.bounds.midY - side / 2,
            width: side,
            height: side
        )
        let rect = view.convert(localSquare, to: preview.target.container)
        return UIPointerStyle(
            effect: .highlight(preview),
            shape: .roundedRect(rect, radius: min(rect.width, rect.height) / 2)
        )
    }
}

/// The single action at the toolbar's right end: Send, Stop, the waveform, or a spinner.
@MainActor
final class ComposerActionButton: UIControl {
    enum Face: Equatable { case send, stop, voice, spinner(onAccent: Bool) }
    /// A glyph on a `.label` circle. Not `.systemBackground`: on the glass panel that resolved to the
    /// circle's own color, so Stop showed an empty circle in dark mode.
    static let onLabel = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }
    private let circle = UIView()
    private let icon = UIImageView()
    private var spinner: SpinnerContainerView?
    private(set) var face: Face?

    override init(frame: CGRect) {
        super.init(frame: frame)
        circle.isUserInteractionEnabled = false
        circle.layer.cornerCurve = .continuous
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        addSubview(circle)
        addSubview(icon)
        addInteraction(UIPointerInteraction(delegate: CirclePointerDelegate.shared))
        isAccessibilityElement = true
        accessibilityTraits = .button
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func show(_ next: Face, label: String, animated: Bool = true) {
        accessibilityLabel = label
        guard next != face else { return }
        let old = face
        face = next
        spinner?.removeFromSuperview()
        spinner = nil
        let targetBg: UIColor
        let targetImage: UIImage?
        let targetTint: UIColor
        switch next {
        case .send:
            targetBg = .tintColor
            targetImage = UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
            targetTint = .white
        case .stop:
            targetBg = .label
            targetImage = UIImage(systemName: "stop.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
            targetTint = Self.onLabel
        case .voice:
            targetBg = ComposerFill.control
            targetImage = UIImage(systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium))
            targetTint = .label
        case .spinner(let onAccent):
            targetBg = onAccent ? .tintColor : .label
            targetImage = nil
            targetTint = onAccent ? .white : Self.onLabel
            let s = SpinnerContainerView(frame: .zero)
            s.indicator.color = targetTint
            addSubview(s)
            spinner = s
        }
        icon.image = targetImage
        icon.tintColor = targetTint
        let shouldAnimate = animated && old != nil && !UIAccessibility.isReduceMotionEnabled
        if shouldAnimate {
            Motion.springAnimate(duration: 0.24, damping: 0.84) {
                self.circle.backgroundColor = targetBg
            }
            if case .spinner = next {} else {
                icon.alpha = 0
                icon.transform = CGAffineTransform(translationX: 0, y: 5).scaledBy(x: 0.65, y: 0.65)
                Motion.springAnimate(duration: 0.28, damping: 0.72) {
                    self.icon.alpha = 1
                    self.icon.transform = .identity
                }
            }
        } else {
            circle.backgroundColor = targetBg
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let b = ComposerMetrics.button
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        circle.bounds = CGRect(x: 0, y: 0, width: b, height: b)
        circle.center = center
        circle.layer.cornerRadius = b / 2
        icon.bounds = circle.bounds
        icon.center = center
        spinner?.frame = CGRect(x: center.x - b / 2, y: center.y - b / 2, width: b, height: b)
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(circle, pressed: isHighlighted, scale: 0.88, dimAlpha: 0.85)
            Motion.pressScale(icon, pressed: isHighlighted, scale: 0.88)
        }
    }
}

/// The progress and recent steps button: one fixed gray capsule (`ComposerMetrics.progress`) with the
/// checklist and the tally centred side by side, or the tally alone for double-digit totals. Laid out
/// by hand: a `UIButton.Configuration` squeezed into the fixed frame drew the "1" over the checklist
///.
final class ComposerRoundButton: UIControl {
    private let circle = UIView()
    private let icon = UIImageView()
    private var spinner: SpinnerContainerView?
    var fill: UIColor = ComposerFill.control { didSet { circle.backgroundColor = fill } }
    override var tintColor: UIColor! { didSet { icon.tintColor = tintColor } }
    var spinning = false {
        didSet {
            guard spinning != oldValue else { return }
            spinner?.removeFromSuperview()
            spinner = nil
            icon.isHidden = spinning
            if spinning {
                let s = SpinnerContainerView(frame: .zero)
                s.indicator.color = icon.tintColor ?? .label
                addSubview(s)
                spinner = s
                setNeedsLayout()
            }
        }
    }

    init(symbol: String, size: CGFloat, weight: UIImage.SymbolWeight = .semibold) {
        super.init(frame: .zero)
        circle.isUserInteractionEnabled = false
        circle.backgroundColor = fill
        icon.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: weight))
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        addSubview(circle)
        addSubview(icon)
        addInteraction(UIPointerInteraction(delegate: CirclePointerDelegate.shared))
        isAccessibilityElement = true
        accessibilityTraits = .button
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        circle.bounds = bounds
        circle.center = center
        circle.layer.cornerRadius = bounds.width / 2
        icon.bounds = bounds
        icon.center = center
        spinner?.frame = bounds
    }

    override var isEnabled: Bool {
        didSet { if !spinning { circle.alpha = isEnabled ? 1 : 0.38; icon.alpha = isEnabled ? 1 : 0.38 } }
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(circle, pressed: isHighlighted, scale: 0.88, dimAlpha: 0.85)
            Motion.pressScale(icon, pressed: isHighlighted, scale: 0.88)
        }
    }
}

/// The model chip beside +: engine logo, the model with its generation, its effort, a dot when the
/// plan ran out. The effort shortens, then goes, before the name gives way (DESIGN.md "Model chip").
@MainActor
final class ModelChipButton: UIControl {
    private let brand = UIImageView()
    private let title = UILabel()
    private let effort = UILabel()
    private let dot = UIView()

    var chip: ModelChip? {
        didSet {
            guard chip != oldValue else { return }
            isHidden = chip == nil
            guard let chip else { return }
            let name = chip.symbol == "asterisk" ? "brand-claude" : chip.symbol == "terminal" ? "brand-openai" : "brand-antigravity"
            brand.image = UIImage(named: name)?.withRenderingMode(.alwaysTemplate)
            title.text = Self.shortTitle(chip.title)
            dot.isHidden = !chip.warn
            accessibilityValue = chip.effort.isEmpty ? chip.title : chip.title + " " + chip.effort
            setNeedsLayout()
        }
    }

    static func shortTitle(_ raw: String) -> String {
        ComposerTextHelpers.shortModelTitle(raw)
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        brand.tintColor = .label
        brand.contentMode = .scaleAspectFit
        title.font = .systemFont(ofSize: ComposerMetrics.uiFont, weight: .medium)
        title.textColor = .label
        effort.font = .systemFont(ofSize: ComposerMetrics.uiFont)
        effort.textColor = .secondaryLabel
        dot.backgroundColor = .systemOrange
        dot.layer.cornerRadius = 3.5
        [brand, title, effort, dot].forEach { $0.isUserInteractionEnabled = false; addSubview($0) }
        addInteraction(UIPointerInteraction(delegate: nil))
        isAccessibilityElement = true
        accessibilityTraits = .button
        isHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let chip else { return }
        let pad: CGFloat = 5
        let gap: CGFloat = 4
        let b = ComposerMetrics.brand
        let available = bounds.width - 2 * pad
        title.font = .systemFont(ofSize: ComposerMetrics.uiFont, weight: .medium)
        let titleW = ceil(title.sizeThatFits(.zero).width)
        let dotW: CGFloat = chip.warn ? 7 + gap : 0
        var showBrand = true
        var effortText = chip.effort
        func effortWidth() -> CGFloat {
            effortText.isEmpty ? 0 : ceil((effortText as NSString).size(withAttributes: [.font: effort.font!]).width) + gap
        }
        var total = b + gap + titleW + effortWidth() + dotW
        if total > available, !effortText.isEmpty {
            effortText = ["Medium": "Med", "Persistent": "Persist"][effortText] ?? effortText
            total = b + gap + titleW + effortWidth() + dotW
        }
        if total > available { effortText = ""; total = b + gap + titleW + dotW }
        if total > available { showBrand = false; total = titleW + dotW }
        var tw = titleW
        if total > available {
            let scale = max(10 / ComposerMetrics.uiFont, (available - dotW) / max(1, titleW))
            title.font = .systemFont(ofSize: ComposerMetrics.uiFont * scale, weight: .medium)
            tw = max(0, available - dotW)
        }
        effort.text = effortText
        effort.isHidden = effortText.isEmpty
        brand.isHidden = !showBrand
        var x = pad
        let mid = bounds.height / 2
        if showBrand {
            brand.frame = CGRect(x: x, y: mid - b / 2, width: b, height: b)
            x += b + gap
        }
        title.frame = CGRect(x: x, y: 0, width: tw, height: bounds.height)
        x += tw
        if !effort.isHidden {
            let ew = effortWidth() - gap
            effort.frame = CGRect(x: x + gap, y: 0, width: ew, height: bounds.height)
            x += gap + ew
        }
        dot.frame = CGRect(x: x + gap, y: mid - 3.5, width: 7, height: 7)
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(self, pressed: isHighlighted, scale: 0.94, dimAlpha: 0.72)
        }
    }
}

/// The live level while recording: 24 bars, louder in the middle, rippling out from the centre.
@MainActor
final class VoiceWaveView: UIView {
    static let bars = 24
    private var levels = [CGFloat](repeating: 0.08, count: bars)
    private var barViews: [UIView] = []
    private static let weights: [CGFloat] = (0..<bars).map { i in
        let norm = (CGFloat(i) - CGFloat(bars - 1) / 2) / (CGFloat(bars - 1) / 2)
        return 0.42 + 0.58 * cos(norm * .pi * 0.48)
    }
    var tint: UIColor = .label { didSet { barViews.forEach { $0.backgroundColor = tint } } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        barViews = (0..<Self.bars).map { _ in
            let v = UIView()
            v.backgroundColor = tint
            v.isUserInteractionEnabled = false
            addSubview(v)
            return v
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func reset() {
        levels = [CGFloat](repeating: 0.06, count: Self.bars)
        setNeedsLayout()
    }

    func push(_ level: CGFloat) {
        let mid = Self.bars / 2
        var next = levels
        for i in 0..<(mid - 1) { next[i] = next[i + 1] }
        for i in stride(from: Self.bars - 1, to: mid, by: -1) { next[i] = next[i - 1] }
        let live = max(0.06, min(1, level))
        next[mid - 1] = live
        next[mid] = live
        levels = next
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let barW: CGFloat = 3
        let gap: CGFloat = 3
        let total = CGFloat(Self.bars) * barW + CGFloat(Self.bars - 1) * gap
        var x = (bounds.width - total) / 2
        let maxH = min(24, bounds.height - 8)
        for (i, v) in barViews.enumerated() {
            let weighted = max(0.14, min(1, 0.14 + levels[i] * 0.86 * Self.weights[i]))
            let h = max(3, maxH * weighted)
            v.frame = CGRect(x: x, y: (bounds.height - h) / 2, width: barW, height: h)
            v.layer.cornerRadius = barW / 2
            x += barW + gap
        }
    }
}

/// A recording kept on the device without text yet: transcribing, or waiting for a retry.
@MainActor
final class VoiceDraftRow: UIVisualEffectView {
    var onAction: ((String) -> Void)?
    private let stack = UIStackView()

    init(seconds: Int, state: String) {
        super.init(effect: UIGlassEffect(style: .regular))
        cornerConfiguration = .capsule()
        clipsToBounds = true
        stack.axis = .horizontal
        stack.alignment = .center
        stack.spacing = 8
        let icon = UIImageView(image: UIImage(systemName: "waveform"))
        icon.tintColor = .label
        let label = UILabel()
        label.font = .monospacedDigitSystemFont(ofSize: ComposerMetrics.subFont, weight: .regular)
        label.text = String(format: "Recording %d:%02d", seconds / 60, seconds % 60)
        stack.addArrangedSubview(icon)
        stack.addArrangedSubview(label)
        let busy = state == "transcribing"
        if busy || state == "failed" {
            let status = UILabel()
            status.font = .systemFont(ofSize: ComposerMetrics.subFont)
            status.textColor = .tertiaryLabel
            status.text = busy ? "Transcribing" : "Not transcribed"
            if busy {
                let spinner = SpinnerContainerView(frame: .zero)
                spinner.widthAnchor.constraint(equalToConstant: 20).isActive = true
                stack.addArrangedSubview(spinner)
            }
            stack.addArrangedSubview(status)
        }
        if !busy { stack.addArrangedSubview(button("arrow.clockwise", label: "Transcribe recording".localized, op: "transcribe")) }
        stack.addArrangedSubview(button("xmark", label: "Discard recording".localized, op: "discard"))
        contentView.addSubview(stack)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func button(_ symbol: String, label: String, op: String) -> UIButton {
        let b = UIButton(type: .system, primaryAction: UIAction { [weak self] _ in self?.onAction?(op) })
        b.setImage(UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)), for: .normal)
        b.tintColor = .secondaryLabel
        b.isPointerInteractionEnabled = true
        b.accessibilityLabel = label
        b.widthAnchor.constraint(equalToConstant: 34).isActive = true
        b.heightAnchor.constraint(equalToConstant: 34).isActive = true
        return b
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        let w = stack.systemLayoutSizeFitting(CGSize(width: 0, height: 40)).width
        return CGSize(width: min(size.width, w + 18), height: 40)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        stack.frame = CGRect(x: 14, y: 0, width: bounds.width - 18, height: bounds.height)
    }
}

/// The / and @ menu above the panel.
@MainActor
final class CompletionMenu: UIVisualEffectView {
    struct Item {
        enum Kind {
            case command(String)
            case agent(name: String, session: String?, look: Look)
        }
        var kind: Kind
        var title: String
        var detail: String
    }

    var onPick: ((Int) -> Void)?
    var onHover: ((Int) -> Void)?
    private let scroll = UIScrollView()
    private var rows: [UIControl] = []
    private var active = 0
    private static let rowHeight = CompletionLayout.rowHeight

    init() {
        super.init(effect: UIGlassEffect(style: .regular))
        cornerConfiguration = .corners(radius: .fixed(Corner.card))
        clipsToBounds = true
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        contentView.addSubview(scroll)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func set(items: [Item], active index: Int) {
        rows.forEach { $0.removeFromSuperview() }
        rows = items.enumerated().map { i, item in
            let row = UIControl()
            row.layer.cornerRadius = Corner.row
            row.layer.cornerCurve = .continuous
            row.isAccessibilityElement = true
            row.accessibilityLabel = item.detail.isEmpty ? item.title : item.title + ", " + item.detail
            row.accessibilityTraits = .button
            let icon = UIImageView()
            icon.contentMode = .center
            switch item.kind {
            case .command:
                icon.image = UIImage(systemName: "bolt", withConfiguration: UIImage.SymbolConfiguration(pointSize: 14))
                icon.tintColor = .secondaryLabel
            case .agent(_, _, let look):
                icon.image = AgentMarkImage.image(look, size: 20)
            }
            let title = UILabel()
            title.text = item.title
            title.font = .systemFont(ofSize: ComposerMetrics.uiFont, weight: .semibold)
            let detail = UILabel()
            detail.text = item.detail
            detail.font = .systemFont(ofSize: ComposerMetrics.subFont)
            detail.textColor = .secondaryLabel
            [icon, title, detail].forEach { $0.isUserInteractionEnabled = false; row.addSubview($0) }
            row.tag = i
            row.addTarget(self, action: #selector(tapped(_:)), for: .touchUpInside)
            row.addInteraction(UIPointerInteraction(delegate: nil))
            row.addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(hovered(_:))))
            scroll.addSubview(row)
            return row
        }
        setActive(index)
        setNeedsLayout()
    }

    func setActive(_ index: Int) {
        active = index
        for (i, row) in rows.enumerated() {
            row.accessibilityTraits = i == index ? [.button, .selected] : .button
            row.backgroundColor = i == index ? UIColor.tintColor.withAlphaComponent(0.14) : .clear
        }
        scrollToActive()
    }

    func scrollToActive() {
        guard rows.indices.contains(active) else { return }
        scroll.scrollRectToVisible(rows[active].frame, animated: false)
    }

    @objc private func tapped(_ sender: UIControl) { onPick?(sender.tag) }

    @objc private func hovered(_ g: UIHoverGestureRecognizer) {
        guard let row = g.view as? UIControl, g.state == .began || g.state == .changed, row.tag != active else { return }
        onHover?(row.tag)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds.insetBy(dx: CompletionLayout.inset, dy: CompletionLayout.inset)
        let w = scroll.bounds.width
        for (i, row) in rows.enumerated() {
            row.frame = CGRect(x: 0, y: CGFloat(i) * Self.rowHeight, width: w, height: Self.rowHeight)
            guard row.subviews.count == 3, let icon = row.subviews[0] as? UIImageView,
                  let title = row.subviews[1] as? UILabel, let detail = row.subviews[2] as? UILabel else { continue }
            icon.frame = CGRect(x: 10, y: 0, width: 20, height: Self.rowHeight)
            let tw = min(ceil(title.sizeThatFits(.zero).width), (w - 48) * 0.6)
            title.frame = CGRect(x: 38, y: 0, width: tw, height: Self.rowHeight)
            detail.frame = CGRect(x: 38 + tw + 8, y: 0, width: max(0, w - 38 - tw - 8 - 10), height: Self.rowHeight)
        }
        scroll.contentSize = CGSize(width: w, height: CGFloat(rows.count) * Self.rowHeight)
        scrollToActive()
    }
}

#endif
