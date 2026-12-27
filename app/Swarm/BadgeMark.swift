import AgentixCore
import SwiftUI

/// One badge, `size` points square (`Badge` in Marks.swift). It never moves; `AgentIcon` puts the
/// asking/unread dots at its corner.
struct BadgeMark: View {
    @Environment(\.colorScheme) private var colorScheme
    let look: Look
    let size: CGFloat
    var monochrome = false
    var working = false

    var body: some View {
        let _ = Perf.count("body.BadgeMark")
        let look = look, dark = colorScheme == .dark, mono = monochrome, work = working
        Canvas { g, box in Badge.draw(&g, look: look, side: box.width, dark: dark, monochrome: mono, working: work) }
            .frame(width: size, height: size)
    }
}

/// An agent's badge as an image, for a badge inside a line of native `Text` (an @id in a preview or
/// a tool row, `AppModel.agentText`). Cached per look, size, screen scale and appearance.
@MainActor
enum AgentMarkImage {
    private static var cache: [String: PlatformImage] = [:]

    static func image(_ look: Look, size: CGFloat, dark: Bool? = nil) -> PlatformImage {
#if os(macOS)
        let scale = NSScreen.main?.backingScaleFactor ?? 2
        let isDark = dark ?? (NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
#else
        let scale = UITraitCollection.current.displayScale > 0 ? UITraitCollection.current.displayScale : 2
        let isDark = dark ?? (UITraitCollection.current.userInterfaceStyle == .dark)
#endif
        let key = "\(look.shape)/\(look.hex)/\(look.hollow)/\(size)/\(scale)/\(isDark ? 1 : 0)"
        if let hit = cache[key] { return hit }
        let image = look.image(size: size, scale: scale, dark: isDark) ?? PlatformImage()
        if cache.count > 512 { cache.removeAll(keepingCapacity: true) }
        cache[key] = image
        return image
    }
}
