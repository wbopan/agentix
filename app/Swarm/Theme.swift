import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// iOS system colors throughout; the only added colors are the badges' own (`Badge.palette`).
extension Color {
    static let paper = Color(.systemBackground)
    /// Invisible on any surface but drawn, so the Mac counts it as part of a control (see `hitArea`).
    static let hitFill = Color.paper.opacity(0.02)
    static let bubble = Color(.secondarySystemBackground)
    static let line = Color(.separator)
    static let ink2 = Color(.secondaryLabel)
    static let accentSoft = Color.accentColor.opacity(0.14)
    /// Borderless neutral capsule fill for the Agent Card action dock (calm neutral grays, matching `ComposerFill`).
    static let pillFill = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.048), dark: PlatformColor(white: 1, alpha: 0.085)))
    static let cardHairline = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.085), dark: PlatformColor(white: 1, alpha: 0.09)))
    /// Grouped list surface inside Overview (`Files`, `References`): subtle recessed well on macOS
    /// and Settings-style elevated card on iOS (`#1C1C1E` over OLED black / `#F2F2F7` on light).
#if os(macOS)
    static let overviewWell = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.028), dark: PlatformColor(white: 1, alpha: 0.032)))
#else
    static let overviewWell = Color(.secondarySystemBackground)
#endif
    /// Safari Compact right-pane tab bar tokens (translucent recessed well + native Liquid Glass active capsule).
    static let tabTrackFill = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.065), dark: PlatformColor(white: 1, alpha: 0.10)))
    static let tabInactiveInk = Color(platform: .dynamic(light: PlatformColor(rgb: 0x3A3A3C), dark: PlatformColor(rgb: 0xAEAEB2)))
    static let tabDivider = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.14), dark: PlatformColor(white: 1, alpha: 0.14)))
    static let tabHoverFill = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.045), dark: PlatformColor(white: 1, alpha: 0.06)))
    static let tabCloseFill = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.09), dark: PlatformColor(white: 1, alpha: 0.15)))
    static let tabCloseHoverFill = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.16), dark: PlatformColor(white: 1, alpha: 0.24)))
    static let tabHomeActiveStroke = Color.accentColor.opacity(0.32)
    /// Soft dim scrim and frosted high-legibility surface backing behind floating Liquid Glass popovers.
    static let popoverScrim = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.12), dark: PlatformColor(white: 0, alpha: 0.36)))
    static let popoverSurface = Color(platform: .dynamic(light: PlatformColor(white: 0.985, alpha: 0.94), dark: PlatformColor(rgb: 0x1E1E22).withAlphaComponent(0.94)))
    /// Elevated high-opacity floating surface, crisp hairline border, and two-layer shadow for the
    /// inline `Reply` capsule so dark/light transcript text underneath never bleeds through.
    static let replyCapsuleSurface = Color(platform: .dynamic(
        light: PlatformColor(white: 1.0, alpha: 0.97),
        dark: PlatformColor(rgb: 0x26262A).withAlphaComponent(0.96)
    ))
    static let replyCapsuleBorder = Color(platform: .dynamic(
        light: PlatformColor(white: 0, alpha: 0.14),
        dark: PlatformColor(white: 1, alpha: 0.16)
    ))
    static let replyCapsuleContactShadow = Color(platform: .dynamic(
        light: PlatformColor(white: 0, alpha: 0.09),
        dark: PlatformColor(white: 0, alpha: 0.38)
    ))
    static let replyCapsuleCastShadow = Color(platform: .dynamic(
        light: PlatformColor(white: 0, alpha: 0.18),
        dark: PlatformColor(white: 0, alpha: 0.54)
    ))
    /// Glass controls over a remote desktop or other dark content: a charcoal tint keeps them legible.
    static let darkGlassTint = Color(white: 0.14).opacity(0.65)

    /// Syntax colors for native code blocks, the same values as the page's `--tok-*` (Xcode's
    /// light and dark themes).
    static let tokKeyword = tok(light: 0x9B2393, dark: 0xFC5FA3)
    static let tokString = tok(light: 0xC41A16, dark: 0xFC6A5D)
    static let tokNumber = tok(light: 0x1C00CF, dark: 0xD0BF69)
    static let tokComment = tok(light: 0x5D6C79, dark: 0x7F8C98)
    static let tokFunction = tok(light: 0x326D74, dark: 0x67B7A4)
    static let tokType = tok(light: 0x0B4F79, dark: 0x5DD8FF)
    static let tokAdded = tok(light: 0x1A7F37, dark: 0x56D364)
    static let tokRemoved = tok(light: 0xCF222E, dark: 0xFF7B72)

    /// Engine and Runtime accents shared by native Runtime views (Usage, Processes, Settings).
    static let engineClaude = Color(platform: PlatformColor(rgb: 0xD97757))
    static let engineCodex = Color(platform: PlatformColor(rgb: 0x10A37F))
    static let engineAntigravity = Color.accentColor
    static let runtimeSecret = Color(platform: PlatformColor(rgb: 0xF5B400))
    static let runtimeRepo = Color(platform: .dynamic(light: PlatformColor(rgb: 0x3A3A3C), dark: PlatformColor(rgb: 0x48484A)))
    static let runtimeDrive = Color(platform: PlatformColor(rgb: 0x5AC8FA))

    private static func tok(light: Int, dark: Int) -> Color {
        Color(platform: .dynamic(light: PlatformColor(rgb: UInt32(light)), dark: PlatformColor(rgb: UInt32(dark))))
    }
}

extension PlatformColor {
    /// Soft mist-blue user bubble palette matching `--user-bg` / `--user-ink` in `Web/app.css`,
    /// reused natively by the send-flight handoff pill.
#if os(macOS)
    static let userBubbleBg = PlatformColor.dynamic(light: PlatformColor(rgb: 0xE5EFFB), dark: PlatformColor(rgb: 0x1F3654))
#else
    static let userBubbleBg = PlatformColor.dynamic(light: PlatformColor(rgb: 0xE5EFFB), dark: PlatformColor(rgb: 0x182D47))
#endif
    static let userBubbleInk = PlatformColor.dynamic(light: PlatformColor(rgb: 0x111827), dark: PlatformColor(rgb: 0xF2F6FC))
}

/// Design tokens, the native twin of `Web/tokens.css` (same names, same values: change both).
/// Never write a literal radius or animation in a view: `scripts/design-lint.js` fails on one.
/// The rules for using them are in DESIGN.md.
///
/// Corner radii, split by platform: iOS keeps generous touch radii (`card: 24`, `bubble: 22`),
/// while macOS uses tighter desktop geometry (`card: 18`, `bubble: 16`, `well: 8`). A shape inside
/// another, inset by d, takes the outer radius minus d so nested corners stay concentric.
enum Corner {
#if !os(macOS)
    /// Cards that span a column: sheets' cards, checklists, question cards (`--r-card`).
    static let card: CGFloat = 24
    /// Message bubbles and send-flight previews (`--r-bubble`).
    static let bubble: CGFloat = 22
    /// Blocks in a reply: code, tables, images (`--r-block`).
    static let block: CGFloat = 14
    /// Controls and thumbnails inside a card, 12 pt in from its edge (`--r-tile`).
    static let tile: CGFloat = 12
    /// List rows and small frames (`--r-row`).
    static let row: CGFloat = 10
    /// Grouped list containers in Overview (`Files`, `References`): Settings-style 22 pt card on iOS.
    static let well: CGFloat = 22
    /// Tiny marks and icons beside text (`--r-mark`).
    static let mark: CGFloat = 5
#else
    /// Cards that span a column: sheets' cards, Command Center, question cards (`--r-card`).
    static let card: CGFloat = 18
    /// Message bubbles and send-flight previews (`--r-bubble`).
    static let bubble: CGFloat = 16
    /// Blocks in a reply: code, tables, images (`--r-block`).
    static let block: CGFloat = 12
    /// Controls and thumbnails inside a card, 8 pt in from its edge (`--r-tile`).
    static let tile: CGFloat = 10
    /// List rows and small frames (`--r-row`).
    static let row: CGFloat = 8
    /// Recessed grouped wells in Overview (`Files`, `References`): crisp 8 pt desktop well on macOS.
    static let well: CGFloat = 8
    /// Tiny marks and icons beside text (`--r-mark`).
    static let mark: CGFloat = 5
#endif

    /// An app-style icon square of side `size` (plugin icons, Settings' colored squares).
    static func icon(_ size: CGFloat) -> CGFloat { size * 0.25 }

    /// The screen's own corner radius (0 on the Mac and when the system does not say), for shapes
    /// that sit in or slide off a screen corner.
    @MainActor static let screen: CGFloat = {
#if os(macOS)
        return 0
#else
        let key = ["_display", "Corner", "Radius"].joined()
        guard UIScreen.main.responds(to: NSSelectorFromString(key)) else { return 0 }
        return (UIScreen.main.value(forKey: key) as? CGFloat) ?? 0
#endif
    }()
}

/// Animation curves (`--t-quick`, `--t-standard`, `--t-slow` on the pages). Animate only a real
/// change of state or position. A large area whose content is replaced takes the page transition
/// (`leave`, `arrive`; DESIGN.md "Page transitions") and nothing else.
enum Motion {
    /// Page transition, out: the old content of an area fades away from the moment of the tap
    /// (`--t-leave`, ease-in).
    static let leave = Animation.easeIn(duration: 0.15)
    /// Page transition, in: the new content fades in once it is laid out and painted
    /// (`--t-arrive`, ease-out).
    static let arrive = Animation.easeOut(duration: 0.2)
    /// The same two for UIKit (`PageTransition`).
    static let leaveTime: TimeInterval = 0.15
    static let arriveTime: TimeInterval = 0.2
    /// `quick` for UIKit.
    static let quickTime: TimeInterval = 0.15
    /// How long a placeholder (a spinner) waits before it shows: content that comes sooner never
    /// has one (`--t-wait`).
    static let wait: TimeInterval = 1
    /// Small fades and toggles: a step opening, a tick appearing.
    static let quick = Animation.easeOut(duration: 0.15)
    /// A control or row changing state, a swipe settling.
    static let standard = Animation.snappy(duration: 0.2)
    /// Panes, drawers and figures that roll (counts, quotas).
    static let slow = Animation.snappy(duration: 0.3)
    /// A state mark popping when its state changes.
    static let pop = Animation.spring(response: 0.35, dampingFraction: 0.62)
    /// Tactile button and row press/release spring.
    static let press = Animation.spring(response: 0.22, dampingFraction: 0.72)
    /// Floating surfaces (Command Center, popovers, panels) entering, dismissing and easing height.
    static let surface = Animation.spring(response: surfaceResponse, dampingFraction: 1 - surfaceBounce)
    /// `surface` for UIKit (`UIView.animate(springDuration:bounce:)`): the same spring.
    static let surfaceResponse: TimeInterval = 0.32
    static let surfaceBounce: CGFloat = 0.16
    /// Attachment tile pop-in bounce on iOS (subtle spring) and calm digit-roll bounce.
    static let tileBounce: CGFloat = 0.22
    static let rollBounce: CGFloat = 0.08
    /// Edge toasts and banners: crisp and non-bouncing on Mac, gentle spring on iOS/iPadOS.
#if os(macOS)
    static let toast = standard
#else
    static let toast = surface
#endif
    /// Collapsible section reveals (content unfolds from under its header while chevron rotates).
    static let fold = standard
    /// How long `surface` takes to come to rest: the page plays the same spring over this time
    /// (`--ease-surface` in app.css).
    static let surfaceSettle: TimeInterval = 0.42
    /// Default AppKit duration for a floating view's frame (`animateFrame`).
    static let springDuration: TimeInterval = 0.28
}

#if os(macOS)
extension Motion {
    /// Smoothly eases an AppKit view's frame using the shared surface deceleration curve,
    /// respecting Reduce Motion.
    @MainActor
    static func animateFrame(
        _ view: NSView,
        to frame: NSRect,
        duration: TimeInterval = Motion.springDuration
    ) {
        if PlatformApp.reduceMotion || view.window == nil {
            view.frame = frame
            return
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = duration
            ctx.allowsImplicitAnimation = true
            ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
            view.animator().frame = frame
        }
    }
}
#endif

#if os(iOS)
extension Motion {
    /// UIKit spring helper that respects Reduce Motion.
    @MainActor
    static func springAnimate(
        duration: TimeInterval = 0.3,
        damping: CGFloat = 0.84,
        options: UIView.AnimationOptions = [.allowUserInteraction, .beginFromCurrentState],
        animations: @escaping () -> Void,
        completion: ((Bool) -> Void)? = nil
    ) {
        if UIAccessibility.isReduceMotionEnabled {
            animations()
            completion?(true)
            return
        }
        UIView.animate(
            withDuration: duration,
            delay: 0,
            usingSpringWithDamping: damping,
            initialSpringVelocity: 0,
            options: options,
            animations: animations,
            completion: completion
        )
    }

    /// Tactile spring scale feedback for native UIControl highlights.
    @MainActor
    static func pressScale(_ view: UIView, pressed: Bool, scale: CGFloat = 0.9, dimAlpha: CGFloat? = nil) {
        let targetTransform = pressed ? CGAffineTransform(scaleX: scale, y: scale) : .identity
        let targetAlpha = dimAlpha.map { pressed ? $0 : 1 }
        if UIAccessibility.isReduceMotionEnabled {
            view.transform = .identity
            if let targetAlpha { view.alpha = targetAlpha }
            return
        }
        UIView.animate(
            withDuration: pressed ? 0.16 : 0.3,
            delay: 0,
            usingSpringWithDamping: pressed ? 0.82 : 0.66,
            initialSpringVelocity: 0,
            options: [.allowUserInteraction, .beginFromCurrentState]
        ) {
            view.transform = targetTransform
            if let targetAlpha { view.alpha = targetAlpha }
        }
    }

    @MainActor private static var visibilitySeq: [ObjectIdentifier: Int] = [:]

    /// Smooth spring show/hide for floating UIKit controls instead of harsh `isHidden` snaps.
    /// Tracks a per-view sequence counter so rapid show -> hide -> show never leaves a view stuck hidden.
    @MainActor
    static func setVisible(
        _ view: UIView,
        visible: Bool,
        offsetY: CGFloat = 8,
        scale: CGFloat = 0.86,
        animated: Bool = true
    ) {
        let key = ObjectIdentifier(view)
        let seq = (visibilitySeq[key] ?? 0) &+ 1
        visibilitySeq[key] = seq
        let hiddenTransform = CGAffineTransform(translationX: 0, y: offsetY).scaledBy(x: scale, y: scale)

        if !animated || UIAccessibility.isReduceMotionEnabled {
            view.layer.removeAllAnimations()
            view.transform = .identity
            view.alpha = visible ? 1 : 0
            view.isHidden = !visible
            return
        }

        if visible {
            let wasHidden = view.isHidden || view.alpha < 0.05
            view.isHidden = false
            if wasHidden {
                view.alpha = 0
                view.transform = hiddenTransform
            }
            UIView.animate(
                withDuration: 0.3,
                delay: 0,
                usingSpringWithDamping: 0.78,
                initialSpringVelocity: 0,
                options: [.allowUserInteraction, .beginFromCurrentState]
            ) {
                view.alpha = 1
                view.transform = .identity
            }
        } else {
            guard !view.isHidden else { return }
            UIView.animate(
                withDuration: 0.18,
                delay: 0,
                options: [.curveEaseIn, .allowUserInteraction, .beginFromCurrentState]
            ) {
                view.alpha = 0
                view.transform = hiddenTransform
            } completion: { _ in
                guard visibilitySeq[key] == seq else { return }
                view.isHidden = true
                view.transform = .identity
                view.alpha = 1
            }
        }
    }
}
#endif

/// How a surface sliding over another shows it is on top (the iPhone chat card over the Chats
/// drawer, the right drawer over the chat; DESIGN.md "Drawer depth"). The card itself stays
/// paper, never dimmed: a hairline edge and a short shadow cast onto what lies under it carry the
/// depth, both scaled by how far the drawer is out.
enum Depth {
    /// The hairline along the sliding edge: a faint dark line in light mode, a faint light one in
    /// dark mode, where a shadow on black does not show.
    static let edge = Color(platform: .dynamic(light: PlatformColor(white: 0, alpha: 0.11), dark: PlatformColor(white: 1, alpha: 0.2)))
    static let edgeWidth: CGFloat = 0.5
    /// A tight shadow just outside the edge, and a softer one that falls a little further toward
    /// the surface underneath (`x` points to it).
    static let contact = Shadow(color: Color(white: 0, opacity: 0.06), radius: 1.5, x: 0)
    static let cast = Shadow(color: Color(white: 0, opacity: 0.08), radius: 9, x: 3)

    struct Shadow {
        let color: Color
        let radius: CGFloat
        let x: CGFloat
    }
}

extension View {
    /// The two `Depth` shadows at `progress` (0 none, 1 drawer fully out), cast toward `side`.
    /// Put it on a plain shape behind the content, never on the content itself, so a drag
    /// redraws one shape's shadow instead of rendering the whole page off screen each frame.
    func depthShadow(_ progress: CGFloat, toward side: HorizontalEdge) -> some View {
        let sign: CGFloat = side == .leading ? -1 : 1
        return shadow(color: Depth.contact.color.opacity(progress), radius: Depth.contact.radius)
            .shadow(color: Depth.cast.color.opacity(progress), radius: Depth.cast.radius, x: sign * Depth.cast.x)
    }
}

/// Spacing that has to line up across screens.
enum Space {
    /// Side margin of the conversation and the Overview on the phone, in line with the toolbar's
    /// round buttons (`--pad-x`).
    static let side: CGFloat = 16
    /// Width of the strip along each side of the screen where a horizontal swipe belongs to the
    /// drawers (Chats on the left, the right pane on the right) and nothing in the page takes it
    /// (`--edge-swipe`; swipe to quote yields it). the user found 32 too narrow (2026-12-01): a thumb
    /// aimed at the edge lands 20 to 45 pt in.
    static let edgeSwipe: CGFloat = 56
}

extension View {
    /// Liquid Glass surface for a custom control drawn as a circle or capsule (top-bar buttons,
    /// capsule menus). `tint` is an optional fill under the glass, such as the dark backing over
    /// Remote Desktop. Without a tint it still draws `hitFill`: on the Mac only drawn
    /// pixels take a click, so a clear label under glass answered on its glyph or text alone and
    /// `contentShape` did not help (build 83 dropped the old opaque fills and broke this).
    func glassControl<S: Shape>(_ shape: S, tint: Color? = nil) -> some View {
        background(tint ?? Color.hitFill, in: shape)
            .glassEffect(.regular.interactive(), in: shape)
            .contentShape(shape)
    }

    /// A floating glass panel that is not itself a control (the command center): Liquid Glass
    /// without the press feedback of `glassControl`.
    func glassPanel<S: Shape>(_ shape: S) -> some View {
        glassEffect(.regular, in: shape)
    }

    /// Elevated high-opacity floating capsule for inline `Reply` bars: places `.glassPanel` in a
    /// sibling backdrop layer beneath `replyCapsuleSurface` so foreground icons/buttons never suffer
    /// glass-vibrancy washout, blocking underlying prose bleed-through with a crisp hairline border
    /// and two-layer elevation shadow in both Light and Dark Mode.
    func replyCapsuleChrome() -> some View {
        replyCapsuleChrome(cornerRadius: nil, absorbTaps: false)
    }

    @ViewBuilder
    func replyCapsuleChrome(cornerRadius: CGFloat?, absorbTaps: Bool = false) -> some View {
        if let cornerRadius {
            let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            background {
                ZStack {
                    shape
                        .fill(Color.clear)
                        .glassPanel(shape)
                    shape
                        .fill(Color.replyCapsuleSurface)
                    shape
                        .strokeBorder(Color.replyCapsuleBorder, lineWidth: 0.75)
                    if absorbTaps {
                        Color.hitFill
                            .clipShape(shape)
                            .contentShape(shape)
                            .onTapGesture {}
                    }
                }
                .shadow(color: Color.replyCapsuleContactShadow, radius: 2.5, y: 1)
                .shadow(color: Color.replyCapsuleCastShadow, radius: 16, y: 6)
            }
            .contentShape(shape)
        } else {
            background {
                ZStack {
                    Capsule()
                        .fill(Color.clear)
                        .glassPanel(.capsule)
                    Capsule()
                        .fill(Color.replyCapsuleSurface)
                    Capsule()
                        .strokeBorder(Color.replyCapsuleBorder, lineWidth: 0.75)
                }
                .shadow(color: Color.replyCapsuleContactShadow, radius: 2.5, y: 1)
                .shadow(color: Color.replyCapsuleCastShadow, radius: 16, y: 6)
            }
            .contentShape(.capsule)
        }
    }

    /// The whole `shape` takes clicks and taps, also on the Mac where a clear area does not:
    /// `contentShape` plus a fill too faint to see. Use it instead of `contentShape` alone on a
    /// control whose label leaves gaps around its text or icon.
    func hitArea<S: Shape>(_ shape: S) -> some View {
        background(Color.hitFill, in: shape).contentShape(shape)
    }
}

/// A menu that looks like its label everywhere: on the Mac a menu is otherwise a bordered
/// pull-down button with an arrow.
struct QuietMenu: ViewModifier {
    func body(content: Content) -> some View {
        content.menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
    }
}

/// An icon from the bundled Material Symbols font (Web/fonts), by its Material name. Antigravity names
/// each tool step's icon this way, so the transcript shows the same glyphs. Unknown names draw `build`.
struct Sym: View {
    let name: String
    var size: CGFloat = 20

    init(_ name: String, size: CGFloat = 20) {
        self.name = name
        self.size = size
    }

    var body: some View {
        Text(Self.glyph(name))
            .font(.custom(IconFont.name, fixedSize: size))
            .lineLimit(1)
            .fixedSize()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }

    static func glyph(_ name: String) -> String {
        IconIndex.shared.known.contains(name) ? name : "build"
    }
}

/// A button icon in the top bar. Native SF Symbol `Image`: the system toolbar draws an image-only
/// button on a round Liquid Glass platter on iOS and at native toolbar metrics on the Mac.
struct RoundIcon: View {
    let symbol: String?
    let glyph: BarGlyph.Kind?

    init(symbol: String) {
        self.symbol = symbol
        self.glyph = nil
    }

    /// One of the two drawn bar glyphs (Chats, right pane) instead of an SF Symbol.
    init(glyph: BarGlyph.Kind) {
        self.symbol = nil
        self.glyph = glyph
    }

    var body: some View {
        // One frame for every glyph: the bar sizes its glass platter from the label, so every
        // button stays a circle of the same size.
        Group {
            if let glyph {
                BarGlyph(kind: glyph, size: BarGlyph.barSize)
            } else if let symbol {
                Image(systemName: symbol)
            }
        }
#if os(iOS)
        .frame(width: 24, height: 24)
#endif
    }
}

/// The two buttons that frame the top bar, drawn rather than taken from SF Symbols so they stay as
/// light and minimal (DESIGN.md "Bar glyphs"). Both use one line weight with round ends and fill a `size` square the same way:
/// - `chats` (opens the chat list): two left-aligned lines, the lower one shorter.
/// - `pane` (the right pane, Overview): four small dots in a square, the weight of an ellipsis.
/// They take the surrounding foreground style, as an SF Symbol would.
struct BarGlyph: View {
    enum Kind { case chats, pane }
    let kind: Kind
    var size: CGFloat = BarGlyph.barSize

    /// The glyph's square in the top bar (the toolbar's glass circle on iOS, Mac toolbar metrics).
    static let barSize: CGFloat = ui(22)

    var body: some View {
        Group {
            switch kind {
            case .chats:
                ChatsLines().stroke(style: StrokeStyle(lineWidth: size * 0.075, lineCap: .round))
            case .pane:
                // Stroked like the lines, not filled: the toolbar draws a filled shape in a
                // secondary grey, a stroke in the full foreground color.
                PaneDots().stroke(style: StrokeStyle(lineWidth: size * 0.15, lineCap: .round))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    /// Top line 0.76 of the square, the lower one 0.46, 0.38 apart, together centred.
    private struct ChatsLines: Shape {
        func path(in r: CGRect) -> Path {
            let s = min(r.width, r.height), x0 = r.midX - s * 0.38, gap = s * 0.19
            var p = Path()
            p.move(to: CGPoint(x: x0, y: r.midY - gap))
            p.addLine(to: CGPoint(x: x0 + s * 0.76, y: r.midY - gap))
            p.move(to: CGPoint(x: x0, y: r.midY + gap))
            p.addLine(to: CGPoint(x: x0 + s * 0.46, y: r.midY + gap))
            return p
        }
    }

    /// Dots (round caps of a line too short to see, 0.15 of the square across), their centres
    /// 0.34 apart.
    private struct PaneDots: Shape {
        func path(in r: CGRect) -> Path {
            let s = min(r.width, r.height), step = s * 0.34
            var p = Path()
            for dx: CGFloat in [-0.5, 0.5] {
                for dy: CGFloat in [-0.5, 0.5] {
                    let c = CGPoint(x: r.midX + dx * step, y: r.midY + dy * step)
                    p.move(to: CGPoint(x: c.x - 0.01, y: c.y))
                    p.addLine(to: CGPoint(x: c.x + 0.01, y: c.y))
                }
            }
            return p
        }
    }
}

#if os(macOS)
/// Sizes media and Quick Look preview sheets to ~90% of the presenting Mac window instead of
/// the narrow default sheet, while keeping a clean margin inside smaller windows.
struct LargeSheetSizing: PresentationSizing, Sendable {
    static func targetSize(for windowSize: CGSize) -> CGSize {
        let w = windowSize.width > 1 ? windowSize.width : 1280
        let h = windowSize.height > 1 ? windowSize.height : 840
        let maxW = max(520, w - 48)
        let maxH = max(420, h - 56)
        return CGSize(
            width: min(maxW, max(760, (w * 0.90).rounded())),
            height: min(maxH, max(600, (h * 0.90).rounded()))
        )
    }

    private static func hostWindowSize() -> CGSize {
        MainActor.assumeIsolated {
            func rootHost(_ win: NSWindow?) -> NSWindow? {
                var cur = win
                while let parent = cur?.sheetParent ?? cur?.parent {
                    cur = parent
                }
                return cur
            }
            let candidates: [NSWindow?] = [
                rootHost(NSApp.mainWindow),
                rootHost(NSApp.keyWindow),
                NSApp.windows.first(where: { $0.isVisible && $0.sheetParent == nil && $0.parent == nil && $0.canBecomeMain }),
            ]
            if let host = candidates.compactMap({ $0 }).first {
                return host.contentLayoutRect.size
            }
            return .zero
        }
    }

    func proposedSize(for root: PresentationSizingRoot, context: PresentationSizingContext) -> ProposedViewSize {
        let size = Self.targetSize(for: Self.hostWindowSize())
        return ProposedViewSize(width: size.width, height: size.height)
    }
}
#endif

extension View {
    /// A sheet's size for media and file previews: ~90% of the window on the Mac,
    /// page-sized on iPad, and standard sheet on iPhone.
    @ViewBuilder
    func sheetSize() -> some View {
#if os(macOS)
        presentationSizing(LargeSheetSizing())
#else
        if (Idiom.current == .pad) {
            presentationSizing(.page)
        } else {
            self
        }
#endif
    }
}

extension Font {
    /// The app's type, at the iPhone's sizes. On the Mac, scale gently by 0.9×
    /// so native sidebars, sheets and controls stay
    /// comfortable alongside the 15 pt Mac transcript while keeping native Apple fonts.
    static func ui(size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default) -> Font {
#if os(macOS)
        .system(size: (size * 0.9).rounded(), weight: weight, design: design)
#else
        .system(size: size, weight: weight, design: design)
#endif
    }
}

/// A size in the iPhone's points, scaled on the Mac like `Font.ui` (0.9×), for icons and controls
/// that sit beside text.
func ui(_ size: CGFloat) -> CGFloat {
#if os(macOS)
    (size * 0.9).rounded()
#else
    size
#endif
}


