import AgentixCore
import CoreText
import Observation
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Material Symbols Rounded, bundled once as a font in `Web/fonts/` and drawn by name (its ligatures)
/// in SwiftUI and in the web view alike.
enum IconFont {
    static let name = "MaterialSymbolsRounded48pt-Regular"

    static func register() {
        guard let url = Bundle.main.url(forResource: "MaterialSymbolsRounded", withExtension: "ttf",
                                        subdirectory: "Web/fonts") else { return }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
    }
}

/// The icon font's names: `Web/icon-names.json`, every icon in the font. `Sym` and the page's `sym`
/// draw unknown names as `build`. Loaded off the main thread so cold launch never blocks the first frame.
@MainActor
@Observable
final class IconIndex {
    static let shared = IconIndex()
    static let didLoadNotification = Notification.Name("SwarmIconIndexDidLoad")

    /// Core UI icons known before `icon-names.json` finishes parsing, so toolbar glyphs never flash as `build`.
    private static let builtinIcons: Set<String> = [
        "menu", "info", "hive", "chat_bubble", "chevron_right", "chevron_left", "arrow_back",
        "open_in_new", "close", "search", "check", "content_copy", "image", "lightbulb", "build",
        "reply", "settings", "add", "edit", "delete", "push_pin", "archive", "folder", "more_horiz",
        "smart_toy", "psychology", "terminal", "code", "description", "bug_report", "tune",
        "forum", "group", "person", "schedule", "warning", "error", "refresh", "send", "stop", "mic",
        "attach_file", "photo_library", "visibility", "visibility_off",
        "unfold_more", "unfold_less", "keyboard_arrow_down", "keyboard_arrow_right", "arrow_upward",
        "language", "computer", "arrow_forward", "ios_share", "tabs",
        "lock", "keyboard", "touch_app", "aspect_ratio", "link_off", "open_in_full", "palette",
        "dock_to_left", "right_panel_open", "right_panel_close",
        "article", "compare", "play_arrow", "pause", "check_circle", "splitscreen", "auto_awesome",
        "skip_previous", "skip_next", "replay", "filter_list", "mic_off", "graphic_eq",
    ]

    private(set) var known: Set<String> = builtinIcons
    /// Pre-serialized `window.SWARM_ICONS = new Set([...]);` built on the background thread.
    @ObservationIgnored private(set) var webScript: String?

    private init() {
        let url = Bundle.main.url(forResource: "icon-names", withExtension: "json", subdirectory: "Web")
        Task.detached(priority: .userInitiated) {
            let data = url.flatMap { try? Data(contentsOf: $0) } ?? Data("[]".utf8)
            let names = (try? JSONSerialization.jsonObject(with: data) as? [String]) ?? []
            let script = "window.SWARM_ICONS = new Set(\(String(decoding: data, as: UTF8.self)));"
            await MainActor.run {
                if !names.isEmpty { IconIndex.shared.known = Set(names) }
                IconIndex.shared.webScript = script
                NotificationCenter.default.post(name: IconIndex.didLoadNotification, object: nil)
            }
        }
    }
}

@MainActor
enum Looks {
    /// A conversation: its hand picks, else drawn from a seed. A board agent's seed is its id, so it
    /// keeps its badge through restarts, a new engine or another parent; any other chat wears the
    /// plain glyph, its color from its conversation id.
    static func session(_ s: SessionSummary, agent: String? = nil) -> Look {
        Look(shape: Badge.valid(s.shape) ?? agent.map { Badge.auto($0) } ?? Badge.fallback,
             hex: s.color ?? Look.autoColor(agent ?? s.id))
    }

    /// Every peer's look, by name. Each part is the peer's pick (swarmd stores a glyph for every
    /// agent), else drawn from its name (its board id) and nothing else, so an agent looks the same
    /// everywhere across restarts. A subagent takes its parent's look, hollow.
    static func peers(_ all: [PeerAgent], parentLook: Look? = nil) -> [String: Look] {
        var out: [String: Look] = [:]
        for p in all where !p.isSubagent {
            out[p.name] = Look(shape: Badge.valid(p.shape) ?? Badge.auto(p.name), hex: p.color ?? Look.autoColor(p.name))
        }
        for p in all where p.isSubagent {
            let host = p.parentConversation.flatMap { sessionLook($0) } ?? parentLook
            var look = (p.parent.flatMap { out[$0] ?? last[$0] }) ?? host
                ?? Look(hex: Look.autoColor(p.parent ?? p.name))
            look.hollow = true
            out[p.name] = look
        }
        last.merge(out) { $1 }
        return out
    }

    /// One peer's look, for places that see one peer alone.
    static func peer(_ p: PeerAgent, parentLook: Look? = nil) -> Look { peers([p], parentLook: parentLook)[p.name]! }

    private static var last: [String: Look] = [:]

    /// A conversation's own look by id (the app model's summaries), for a lead's subagents.
    static var sessionLook: (String) -> Look? = { _ in nil }
}


#if os(macOS)
/// The Mac's own small spinner (`NSProgressIndicator`), scaled to `size`.
struct NativeSpinner: View {
    var size: CGFloat = 15

    var body: some View {
        ProgressView()
            .progressViewStyle(.circular)
            .controlSize(.small)
            .scaleEffect(size / 16)
            .frame(width: size, height: size)
            .allowsHitTesting(false)
    }
}
#else
/// Native Apple radial activity indicator (`UIActivityIndicatorView`) with adaptive `.secondaryLabel` color so it stays legible in both light and dark
/// appearances without inheriting white selection tints or shrinking into an unreadable mini dot.
@MainActor
final class SpinnerContainerView: UIView {
    let indicator = UIActivityIndicatorView(style: .medium)

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
        indicator.color = .secondaryLabel
        indicator.hidesWhenStopped = false
        indicator.startAnimating()
        addSubview(indicator)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        indicator.center = CGPoint(x: bounds.midX, y: bounds.midY)
    }
}

struct NativeSpinner: UIViewRepresentable {
    @Environment(\.colorScheme) private var colorScheme
    var size: CGFloat = 15

    /// Resolved by UIKit against the view's own traits, so the spokes follow light and dark even
    /// when SwiftUI does not update the view (rows that are reused or redrawn without a diff).
    private static let tint = UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.72) : UIColor(white: 0, alpha: 0.56)
    }

    func makeUIView(context: Context) -> SpinnerContainerView {
        let view = SpinnerContainerView()
        view.indicator.color = Self.tint
        updateUIView(view, context: context)
        return view
    }

    func updateUIView(_ uiView: SpinnerContainerView, context: Context) {
        // A `.colorScheme` set on the SwiftUI side (a dark pane, say) reaches the UIKit view too.
        uiView.overrideUserInterfaceStyle = colorScheme == .dark ? .dark : .light
        let scale = size / 20
        uiView.indicator.transform = CGAffineTransform(scaleX: scale, y: scale)
        if !uiView.indicator.isAnimating { uiView.indicator.startAnimating() }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: SpinnerContainerView, context: Context) -> CGSize? {
        CGSize(width: size, height: size)
    }
}
#endif

/// Every agent's and conversation's badge. The glyph itself never moves:
/// working (or speaking) has a short arc running round the rim (`BadgeRing`); waiting on the user an
/// orange dot; unread a blue dot.
struct AgentIcon: View {
    let look: Look
    var size: CGFloat = 24
    var state: AgentState? = nil
    /// Unread: a blue dot at the top right; a question waiting on you (orange) wins.
    var unread = false
    /// Pure white monochrome rendering over accent-colored sidebar selection pills on macOS.
    var monochrome = false

    var body: some View {
        let _ = Perf.count("body.AgentIcon")
        let isWorking = (state == .working || state == .speaking) && !look.hollow
        BadgeMark(look: look, size: size, monochrome: monochrome, working: isWorking)
            .overlay {
                if isWorking {
                    BadgeRing(hex: look.hex, size: size, monochrome: monochrome)
                }
            }
            .overlay(alignment: .topTrailing) {
                if state == .asking || unread {
                    Circle().fill(state == .asking ? Color.orange : (monochrome ? Color.white : Color.accentColor))
                        .frame(width: max(8, size * 0.32), height: max(8, size * 0.32))
                        .overlay(Circle().stroke(monochrome ? Color.accentColor : Color.paper, lineWidth: 2))
                        .offset(x: size * 0.06, y: -size * 0.06)
                }
            }
            .accessibilityHidden(true)
    }
}

/// A working badge: an arc in the badge's ink turning evenly round the rim (once every 2.4 s) while
/// it breathes between 12% and 40% of the rim, centred on the turning point (every 1.8 s). Both run
/// on the wall clock, so every copy of one agent (and the page's `.badge-ring`) moves in step.
/// Paused while the scene is not active.
struct BadgeRing: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    let hex: String
    let size: CGFloat
    var monochrome = false
    static let turn = 2.4
    static let breath = 1.8

    var body: some View {
        let width = max(1.3, size * (size <= 20 ? 2.0 : 1.55) / 24)
        let ink = monochrome ? Color.white : Badge.colors(hex, dark: colorScheme == .dark).ink
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: scenePhase != .active)) { ctx in
            let now = ctx.date.timeIntervalSince1970
            let spin = now.truncatingRemainder(dividingBy: Self.turn) / Self.turn
            let length = 0.12 + 0.28 * (0.5 - 0.5 * cos(2 * .pi * now.truncatingRemainder(dividingBy: Self.breath) / Self.breath))
            Circle()
                .inset(by: width / 2)
                .trim(from: 0, to: length)
                .stroke(ink, style: StrokeStyle(lineWidth: width, lineCap: .round))
                .rotationEffect(.degrees((spin - length / 2) * 360 - 90))
        }
        .frame(width: size, height: size)
        .allowsHitTesting(false)
    }
}

#if os(iOS)
/// The way back to the end of the chat: a circular Liquid Glass down-arrow button floating above
/// the composer's right end while the reader is away from the end, carrying a top-right status dot
/// when something waits below (orange for waiting on reply, blue for unread, green for working).
@MainActor
final class ComposerDownButton: UIControl {
    static let side: CGFloat = 36
    /// Expand touch hit area to 44×44 pt (HIG minimum) while keeping visual `bounds` at 36×36 pt
    /// so `CirclePointerDelegate` iPad pointer hover matches the circular glass platter.
    static let hitOutset: CGFloat = 4
    private static let dotSide: CGFloat = 9
    private let glassView: UIVisualEffectView
    private let icon = UIImageView()
    private let statusDot = UIView()
    private var shownBadge: String?

    override init(frame: CGRect) {
        let glass = UIGlassEffect(style: .regular)
        glass.isInteractive = true
        glassView = UIVisualEffectView(effect: glass)
        super.init(frame: frame)
        clipsToBounds = false
        glassView.cornerConfiguration = .capsule()
        glassView.clipsToBounds = true
        glassView.isUserInteractionEnabled = false
        addSubview(glassView)

        icon.image = UIImage(
            systemName: "arrow.down",
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
        )
        icon.tintColor = .label
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        glassView.contentView.addSubview(icon)

        statusDot.isUserInteractionEnabled = false
        statusDot.isHidden = true
        statusDot.layer.cornerRadius = Self.dotSide / 2
        statusDot.layer.borderWidth = 1.5
        statusDot.layer.borderColor = UIColor.systemBackground.cgColor
        addSubview(statusDot)

        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.statusDot.layer.borderColor = UIColor.systemBackground.cgColor
        }
        addInteraction(UIPointerInteraction(delegate: CirclePointerDelegate.shared))
        isAccessibilityElement = true
        accessibilityTraits = .button
        accessibilityLabel = "Back to bottom"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func show(_ badge: String) {
        if shownBadge == badge { return }
        shownBadge = badge
        switch badge {
        case "waiting":
            statusDot.backgroundColor = .systemOrange
            statusDot.isHidden = false
        case "unread":
            statusDot.backgroundColor = UIColor(named: "AccentColor") ?? .systemBlue
            statusDot.isHidden = false
        case "working":
            statusDot.backgroundColor = .systemGreen
            statusDot.isHidden = false
        default:
            statusDot.isHidden = true
        }
        accessibilityValue = ["working": "Working", "unread": "Unread messages", "waiting": "Waiting for reply"][badge] ?? ""
    }

    override var isHighlighted: Bool {
        didSet {
            guard isHighlighted != oldValue else { return }
            Motion.pressScale(glassView, pressed: isHighlighted, scale: 0.9, dimAlpha: 0.9)
        }
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        bounds.insetBy(dx: -Self.hitOutset, dy: -Self.hitOutset).contains(point)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        glassView.frame = bounds
        icon.frame = glassView.contentView.bounds
        let d = Self.dotSide
        statusDot.frame = CGRect(x: bounds.width - d + 1, y: -1, width: d, height: d)
    }
}
#endif
