import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Compiled into the app and into the notification service extension (NotificationService/), which
// draws the sender's badge on a pushed message. Nothing here may reach app-only types.

/// The badges of agents and conversations: bare jewel-colored vector glyphs with a subtle
/// translucent interior tint that say what the agent does (no face, no opaque pastel disc).
/// The glyph stays still; working shows as a spinning rim arc (`AgentIcon`) while slightly
/// tightening glyph scale so every glyph clears the arc. `Web/badge-data.js` holds the glyphs,
/// palette and naming rules, built by `scripts/badge_tables.js` (a `window.BADGE_DATA = {...};`
/// line, read here as JSON); `Web/badge.js` draws the same tables in the page.
enum Badge {
    struct Glyph {
        let label: String
        /// The glyph's body in the palette's mid tone, and its line art in the ink, on a 24 grid.
        let fill: Path, stroke: Path
    }

    /// One palette color: the disc (`tint`), the glyph's body (`fill`) and its lines (`ink`).
    /// A look stores the ink.
    struct Swatch: Sendable {
        let name: String, tint: String, fill: String, ink: String
    }

    /// The glyph nobody picked: no rule matched.
    static let fallback = "asterisk"

    private struct Tables {
        var glyphs: [String: Glyph] = [:]
        var groups: [(name: String, glyphs: [String])] = []
        var palette: [Swatch] = []
        var rules: [(NSRegularExpression, String, Double)] = []
    }

    /// Loaded on first use; the file is about 31 KB.
    private static let tables: Tables = {
        var t = Tables()
        // The app keeps the file in Web/; the notification extension carries it at its bundle's top.
        guard let url = Bundle.main.url(forResource: "badge-data", withExtension: "js", subdirectory: "Web")
                ?? Bundle.main.url(forResource: "badge-data", withExtension: "js"),
              let text = try? String(contentsOf: url, encoding: .utf8),
              let open = text.firstIndex(of: "{"), let close = text.lastIndex(of: "}"),
              let doc = try? JSONSerialization.jsonObject(with: Data(text[open...close].utf8)) as? [String: Any]
        else { return t }
        for case let p as [String: String] in doc["palette"] as? [Any] ?? [] {
            if let n = p["name"], let tint = p["tint"], let fill = p["fill"], let ink = p["ink"] {
                t.palette.append(Swatch(name: n, tint: tint, fill: fill, ink: ink))
            }
        }
        for (name, raw) in doc["glyphs"] as? [String: [String: Any]] ?? [:] {
            t.glyphs[name] = Glyph(label: raw["label"] as? String ?? name,
                                   fill: path(raw["fill"] as? String ?? ""), stroke: path(raw["stroke"] as? String ?? ""))
        }
        // JSON objects lose their order; the groups keep the page's order: dev, research, team, life.
        let groups = doc["groups"] as? [String: [String]] ?? [:]
        for name in ["dev", "research", "team", "life"] {
            if let g = groups[name] { t.groups.append((name, g.filter { t.glyphs[$0] != nil })) }
        }
        for case let r as [Any] in doc["rules"] as? [Any] ?? [] {
            guard r.count == 3, let src = r[0] as? String, let glyph = r[1] as? String,
                  let re = try? NSRegularExpression(pattern: src, options: [.caseInsensitive]) else { continue }
            t.rules.append((re, glyph, (r[2] as? NSNumber)?.doubleValue ?? 1))
        }
        return t
    }()

    static var groups: [(name: String, glyphs: [String])] { tables.groups }
    static var palette: [Swatch] { tables.palette }
    static func glyph(_ name: String) -> Glyph? { tables.glyphs[name] }
    static func valid(_ shape: String?) -> String? { shape.flatMap { tables.glyphs[$0] != nil ? $0 : nil } }

    /// The glyph an agent's id (and name and brief, where known) points to, the same rules the hub
    /// uses when it first dresses an agent: hits in the id or name count 2x and in the brief 1.2x
    /// (each capped at 2 per rule), times the rule's weight; the highest score wins, ties go to the
    /// earlier rule.
    static func auto(_ id: String, name: String = "", brief: String = "") -> String {
        let strong = "\(id) \(name)"
        let count = { (re: NSRegularExpression, s: String) in
            min(2.0, Double(re.numberOfMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length))))
        }
        var best = fallback, score = 0.0
        for (re, glyph, w) in tables.rules {
            let n = w * (2 * count(re, strong) + 1.2 * count(re, brief))
            if n > score { score = n; best = glyph }
        }
        return best
    }

    /// A stable small hash of a name or id, the same on every device and in the page.
    static func hash(_ key: String) -> Int {
        Int(key.unicodeScalars.reduce(UInt32(7)) { ($0 &* 31) &+ $1.value })
    }

    /// The automatic color of an id: any but slate, which is kept for unknown ids.
    static func autoInk(_ key: String) -> String {
        let auto = palette.dropLast()
        guard !auto.isEmpty else { return "#45505E" }
        return auto[auto.startIndex + hash(key) % auto.count].ink
    }

    static let unknownInk = "#45505E"

    /// The swatch of a stored color: the one whose ink it is, else the nearest in hue (colors picked
    /// before the badges, or a hex an agent set by hand), gray ones slate.
    static func swatch(_ hex: String) -> Swatch {
        let up = hex.uppercased()
        if let s = palette.first(where: { $0.ink == up }) { return s }
        let slate = palette.last ?? Swatch(name: "slate", tint: "#E3E6EB", fill: "#B6BEC9", ink: "#45505E")
        let (h, sat) = hueSat(hex)
        guard sat >= 0.18 else { return slate }
        return palette.dropLast().min { a, b in
            hueGap(hueSat(a.ink).h, h) < hueGap(hueSat(b.ink).h, h)
        } ?? slate
    }

    private static func hueGap(_ a: Double, _ b: Double) -> Double { let d = abs(a - b); return min(d, 360 - d) }
    private static func hueSat(_ hex: String) -> (h: Double, s: Double) {
        let c = rgb(hex), mx = max(c.0, c.1, c.2), mn = min(c.0, c.1, c.2), d = mx - mn
        guard d > 0 else { return (0, 0) }
        var h: Double
        if mx == c.0 { h = (c.1 - c.2) / d } else if mx == c.1 { h = (c.2 - c.0) / d + 2 } else { h = (c.0 - c.1) / d + 4 }
        h = (h * 60 + 360).truncatingRemainder(dividingBy: 360)
        return (h, d / mx)
    }

    static func rgb(_ hex: String) -> (Double, Double, Double) {
        let v = UInt32(hex.dropFirst(hex.hasPrefix("#") ? 1 : 0), radix: 16) ?? 0x45505E
        return (Double((v >> 16) & 0xFF) / 255, Double((v >> 8) & 0xFF) / 255, Double(v & 0xFF) / 255)
    }

    private static func mix(_ a: String, _ b: String, _ t: Double) -> Color {
        let x = rgb(a), y = rgb(b)
        return Color(red: x.0 + (y.0 - x.0) * t, green: x.1 + (y.1 - x.1) * t, blue: x.2 + (y.2 - x.2) * t)
    }

    /// Vibrant Xcode-calibrated jewel tones paired with each stored swatch ink.
    /// Storage keeps the original swatch `ink` hexes unchanged; rendering uses these crisp strokes
    /// with a soft translucent interior fill and no opaque pastel disc.
    private static let jewelColors: [String: (light: String, dark: String)] = [
        "rose":   ("#D92B50", "#FF6482"),
        "peach":  ("#D45B12", "#FF8C34"),
        "amber":  ("#B87A00", "#FFC300"),
        "olive":  ("#5B8514", "#9CD130"),
        "green":  ("#1D8A38", "#31EB5F"),
        "teal":   ("#0D7F9C", "#30BBE3"),
        "sky":    ("#007AFF", "#42ADFF"),
        "indigo": ("#4C42C9", "#978DFF"),
        "violet": ("#7F3FBF", "#C88BFF"),
        "slate":  ("#5A6370", "#9AA4B0"),
    ]

    /// A swatch's rendering colors: `tint` (soft backdrop used by push notification circular avatars),
    /// `fill` (subtle translucent interior tint), and `ink` (crisp jewel stroke).
    static func colors(_ hex: String, dark: Bool) -> (tint: Color, fill: Color, ink: Color) {
        let s = swatch(hex)
        let pair = jewelColors[s.name] ?? (s.ink, s.fill)
        let jewel = Color(hex: dark ? pair.dark : pair.light)
        let tint = dark ? mix(s.ink, "#1C1C1E", 0.55) : Color(hex: s.tint)
        return (tint, jewel.opacity(dark ? 0.22 : 0.16), jewel)
    }

    /// The badge in a box `side` points square at the context's origin. Draws a bare jewel-colored
    /// vector glyph directly on the host surface (no opaque pastel disc) so icons stay sharp and
    /// low-noise across compact lists, headers, and inline mentions.
    /// `hollow` (a subagent): a dashed ring and the bare line art, no interior fill.
    /// `monochrome`: pure white glyph and translucent fill for high contrast over accent selection pills.
    /// `working`: tightens glyph scale (`0.68` / `0.72`) so all 63 glyphs clear the spinning `BadgeRing`.
    static func draw(_ g: inout GraphicsContext, look: Look, side: CGFloat, dark: Bool, monochrome: Bool = false, working: Bool = false) {
        let c = colors(look.hex, dark: dark)
        let strokeColor = monochrome ? Color.white : c.ink
        let fillColor = monochrome ? Color.white.opacity(0.22) : c.fill
        let small = side <= 20
        let gs: CGFloat = look.hollow
            ? (small ? 0.80 : 0.74)
            : (working ? (small ? 0.68 : 0.72) : (small ? 0.88 : 0.84))
        let baseStroke: CGFloat = working ? (small ? 1.7 : 1.55) : (small ? 1.85 : side <= 26 ? 1.7 : 1.55)
        let sw: CGFloat = baseStroke / gs
        var l = g
        l.scaleBy(x: side / 24, y: side / 24)
        if look.hollow {
            l.stroke(Path(ellipseIn: CGRect(x: 0.7, y: 0.7, width: 22.6, height: 22.6)),
                     with: .color(strokeColor.opacity(0.55)),
                     style: StrokeStyle(lineWidth: 1.1, dash: [2.2, 1.6]))
        }
        guard let glyph = glyph(look.shape) ?? glyph(fallback) else { return }
        l.translateBy(x: 12, y: 12)
        l.scaleBy(x: gs, y: gs)
        l.translateBy(x: -12, y: -12)
        if !look.hollow { l.fill(glyph.fill, with: .color(fillColor)) }
        l.stroke(glyph.stroke, with: .color(strokeColor), style: StrokeStyle(lineWidth: sw, lineCap: .round, lineJoin: .round))
    }

    /// An SVG path of absolute M, L, C and Z (all the generator writes).
    private static func path(_ d: String) -> Path {
        var p = Path()
        var nums: [CGFloat] = [], cmd: Character = " "
        func flush() {
            switch cmd {
            case "M": if nums.count >= 2 { p.move(to: CGPoint(x: nums[0], y: nums[1]))
                for i in stride(from: 2, to: nums.count - 1, by: 2) { p.addLine(to: CGPoint(x: nums[i], y: nums[i + 1])) } }
            case "L": for i in stride(from: 0, to: nums.count - 1, by: 2) { p.addLine(to: CGPoint(x: nums[i], y: nums[i + 1])) }
            case "C": for i in stride(from: 0, to: nums.count - 5, by: 6) {
                p.addCurve(to: CGPoint(x: nums[i + 4], y: nums[i + 5]), control1: CGPoint(x: nums[i], y: nums[i + 1]),
                           control2: CGPoint(x: nums[i + 2], y: nums[i + 3])) }
            case "Z": p.closeSubpath()
            default: break
            }
            nums.removeAll(keepingCapacity: true)
        }
        var token = ""
        func number() { if let v = Double(token) { nums.append(CGFloat(v)) }; token = "" }
        for ch in d {
            if "MLCZ".contains(ch) { number(); flush(); cmd = ch }
            else if ch == " " || ch == "," { number() }
            else if ch == "-" && !token.isEmpty && token.last != "e" { number(); token = "-" }
            else { token.append(ch) }
        }
        number(); flush()
        return p
    }
}

/// An agent's or a conversation's badge: a glyph (`shape`, a name from `Badge`) in a palette color
/// (`hex`, its ink). Each part is picked by hand (stored by the runner and swarmd) or automatically.
struct Look: Equatable, Sendable {
    var shape: String = Badge.fallback
    var hex: String
    /// A subagent: its parent's badge as a dashed ring around the bare line art.
    var hollow = false
    var color: Color { Color(hex: Badge.swatch(hex).ink) }
}

extension Color {
    init(hex: String) {
        let c = Badge.rgb(hex)
        self.init(red: c.0, green: c.1, blue: c.2)
    }
}

extension Look {
    /// A badge as an image `size` points square: an @id inside a line of text, and the sender's
    /// picture on a notification.
#if os(macOS)
    @MainActor
    func image(size: CGFloat, scale: CGFloat, dark: Bool = false) -> NSImage? {
        renderer(size: size, scale: scale, dark: dark).nsImage
    }

    @MainActor
    func cgImage(size: CGFloat, scale: CGFloat, dark: Bool = false) -> CGImage? {
        renderer(size: size, scale: scale, dark: dark).cgImage
    }
#else
    @MainActor
    func image(size: CGFloat, scale: CGFloat, dark: Bool = false) -> UIImage? {
        renderer(size: size, scale: scale, dark: dark).uiImage
    }
#endif

    @MainActor
    private func renderer(size: CGFloat, scale: CGFloat, dark: Bool) -> ImageRenderer<some View> {
        let look = self
        let view = Canvas { g, box in Badge.draw(&g, look: look, side: box.width, dark: dark) }
            .frame(width: size, height: size)
        let renderer = ImageRenderer(content: view)
        renderer.scale = scale
        return renderer
    }

    /// The color nobody picked, from an agent's id or a plain conversation's id.
    static func autoColor(_ key: String) -> String { Badge.autoInk(key) }

    /// The badge of a pushed message's sender, from the fields the runner sends (`MessageSender`):
    /// the same picks as the app's `Looks`. An agent's `key` is its id, everything else's its conversation.
    static func sender(key: String, member: Bool, shape: String?, color: String?) -> Look {
        Look(shape: Badge.valid(shape) ?? (member ? Badge.auto(key) : Badge.fallback), hex: color ?? autoColor(key))
    }
}
