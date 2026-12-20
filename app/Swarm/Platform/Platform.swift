import SwiftUI
#if os(macOS)
import AppKit

typealias PlatformColor = NSColor
typealias PlatformImage = NSImage
typealias PlatformFont = NSFont
typealias PlatformView = NSView
#else
import UIKit

typealias PlatformColor = UIColor
typealias PlatformImage = UIImage
typealias PlatformFont = UIFont
typealias PlatformView = UIView
#endif

/// The kind of device the app runs on. The Mac is the native macOS app, never an iPad layout.
enum Idiom {
    case phone, pad, mac

    static var current: Idiom {
#if os(macOS)
        .mac
#else
        UIDevice.current.userInterfaceIdiom == .pad ? .pad : .phone
#endif
    }

    static var isMac: Bool { current == .mac }
    static var isPhone: Bool { current == .phone }
}

/// The general pasteboard, as plain text.
@MainActor
enum Pasteboard {
    static var string: String? {
        get {
#if os(macOS)
            NSPasteboard.general.string(forType: .string)
#else
            UIPasteboard.general.string
#endif
        }
        set {
#if os(macOS)
            NSPasteboard.general.clearContents()
            if let newValue { NSPasteboard.general.setString(newValue, forType: .string) }
#else
            UIPasteboard.general.string = newValue
#endif
        }
    }

    static func copy(_ text: String) { string = text }

    /// Copies a link (as a URL and as its text).
    static func copy(_ url: URL) {
#if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([url as NSURL, url.absoluteString as NSString])
#else
        UIPasteboard.general.url = url
#endif
    }

    /// Copies an image (screenshots, previews).
    static func copy(_ image: PlatformImage) {
#if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([image])
#else
        UIPasteboard.general.image = image
#endif
    }

    static var hasImage: Bool {
#if os(macOS)
        NSPasteboard.general.canReadObject(forClasses: [NSImage.self], options: nil)
#else
        UIPasteboard.general.hasImages
#endif
    }

    static var image: PlatformImage? {
#if os(macOS)
        NSPasteboard.general.readObjects(forClasses: [NSImage.self], options: nil)?.first as? NSImage
#else
        UIPasteboard.general.image
#endif
    }
}

@MainActor
enum PlatformApp {
    /// Opens a link in the default browser (or the app that owns its scheme).
    static func open(_ url: URL) {
#if os(macOS)
        NSWorkspace.shared.open(url)
#else
        UIApplication.shared.open(url)
#endif
    }

    static var reduceMotion: Bool {
#if os(macOS)
        NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
#else
        UIAccessibility.isReduceMotionEnabled
#endif
    }

    static var isActive: Bool {
#if os(macOS)
        NSApp?.isActive ?? false
#else
        UIApplication.shared.applicationState == .active
#endif
    }

    static let didBecomeActive: Notification.Name = {
#if os(macOS)
        NSApplication.didBecomeActiveNotification
#else
        UIApplication.didBecomeActiveNotification
#endif
    }()

    static let willResignActive: Notification.Name = {
#if os(macOS)
        NSApplication.willResignActiveNotification
#else
        UIApplication.willResignActiveNotification
#endif
    }()

    /// iOS: the app went to the background. The Mac app has no background state; hiding it is the
    /// closest thing.
    static let didEnterBackground: Notification.Name = {
#if os(macOS)
        NSApplication.didHideNotification
#else
        UIApplication.didEnterBackgroundNotification
#endif
    }()

    /// Memory is short: drop caches. The Mac posts it from the system's memory pressure events.
    static let didReceiveMemoryWarning: Notification.Name = {
#if os(macOS)
        MacMemoryPressure.start()
        return MacMemoryPressure.warning
#else
        return UIApplication.didReceiveMemoryWarningNotification
#endif
    }()

    static func registerForRemoteNotifications() {
#if os(macOS)
        NSApplication.shared.registerForRemoteNotifications()
#else
        UIApplication.shared.registerForRemoteNotifications()
#endif
    }

    /// Ends editing everywhere: the keyboard goes away on iOS, the field loses focus on the Mac.
    static func resignFirstResponder() {
#if os(macOS)
        NSApp?.keyWindow?.makeFirstResponder(nil)
#else
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
#endif
    }
}

extension PlatformColor {
    /// A colour that follows the appearance it is drawn in (light or dark).
    static func dynamic(light: PlatformColor, dark: PlatformColor) -> PlatformColor {
#if os(macOS)
        NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
        }
#else
        UIColor { $0.userInterfaceStyle == .dark ? dark : light }
#endif
    }

    convenience init(rgb: UInt32, alpha: CGFloat = 1) {
        self.init(red: CGFloat((rgb >> 16) & 0xFF) / 255,
                  green: CGFloat((rgb >> 8) & 0xFF) / 255,
                  blue: CGFloat(rgb & 0xFF) / 255,
                  alpha: alpha)
    }
}

extension Color {
    init(platform color: PlatformColor) {
#if os(macOS)
        self.init(nsColor: color)
#else
        self.init(uiColor: color)
#endif
    }
}

extension Image {
    init(platformImage image: PlatformImage) {
#if os(macOS)
        self.init(nsImage: image)
#else
        self.init(uiImage: image)
#endif
    }
}

extension PlatformImage {
    /// An SF Symbol by name.
    static func symbol(_ name: String) -> PlatformImage? {
#if os(macOS)
        NSImage(systemSymbolName: name, accessibilityDescription: nil)
#else
        UIImage(systemName: name)
#endif
    }

    /// An image from file bytes, decoded ahead of drawing where the platform can.
    nonisolated static func decoded(_ data: Data) -> PlatformImage? {
#if os(macOS)
        NSImage(data: data)
#else
        UIImage(data: data)?.preparingForDisplay()
#endif
    }

    /// Pixel size (points times scale).
    var pixelSize: CGSize {
#if os(macOS)
        if let rep = representations.first, rep.pixelsWide > 0 {
            return CGSize(width: rep.pixelsWide, height: rep.pixelsHigh)
        }
        return size
#else
        CGSize(width: size.width * scale, height: size.height * scale)
#endif
    }

#if os(macOS)
    var cgImage: CGImage? { cgImage(forProposedRect: nil, context: nil, hints: nil) }

    nonisolated static func jpegData(of cgImage: CGImage, compressionQuality: CGFloat) -> Data? {
        NSBitmapImageRep(cgImage: cgImage).representation(using: .jpeg, properties: [.compressionFactor: compressionQuality])
    }

    func pngData() -> Data? {
        guard let cgImage else { return nil }
        return NSBitmapImageRep(cgImage: cgImage).representation(using: .png, properties: [:])
    }

    func jpegData(compressionQuality: CGFloat) -> Data? {
        guard let cgImage else { return nil }
        return Self.jpegData(of: cgImage, compressionQuality: compressionQuality)
    }
#endif
}

/// Navigation bar modifiers that only exist on iOS; the Mac window has a toolbar instead.
extension View {
    /// An inline (small) navigation title on iOS; the Mac title is always inline.
    func inlineNavigationTitle() -> some View {
#if os(macOS)
        self
#else
        navigationBarTitleDisplayMode(.inline)
#endif
    }

    /// Hides the navigation bar on iOS; nothing to hide in a Mac stack.
    func navigationBarHiddenOnPhone() -> some View {
#if os(macOS)
        self
#else
        toolbar(.hidden, for: .navigationBar)
#endif
    }

    /// No bar fill behind the navigation bar's items (iOS).
    func navigationBarBackgroundHidden() -> some View {
#if os(macOS)
        self
#else
        toolbarBackgroundVisibility(.hidden, for: .navigationBar)
#endif
    }

    /// The pointer highlight on iPad; the Mac shows hover state itself.
    func padHoverHighlight() -> some View {
#if os(macOS)
        self
#else
        hoverEffect(.highlight)
#endif
    }
}

#if os(macOS)
extension NSView {
    /// The view's opacity under its UIKit name, for the hosts shared with iOS (web views, covers).
    var alpha: CGFloat {
        get { alphaValue }
        set { alphaValue = newValue }
    }
}

/// The iOS semantic colour names, so shared views write `Color(.secondaryLabel)` on both platforms.
extension NSColor {
    static var label: NSColor { .labelColor }
    static var secondaryLabel: NSColor { .secondaryLabelColor }
    static var tertiaryLabel: NSColor { .tertiaryLabelColor }
    static var quaternaryLabel: NSColor { .quaternaryLabelColor }
    static var separator: NSColor { .separatorColor }
    static var tintColor: NSColor { .controlAccentColor }
    /// The page behind a conversation: white in light mode, the text background in dark mode.
    static var systemBackground: NSColor { .textBackgroundColor }
    static let secondarySystemBackground = NSColor.dynamic(light: NSColor(rgb: 0xF2F2F7), dark: NSColor(rgb: 0x2C2C2E))
    static let systemFill = NSColor.dynamic(light: NSColor(rgb: 0x787880, alpha: 0.2), dark: NSColor(rgb: 0x787880, alpha: 0.36))
    static let tertiarySystemFill = NSColor.dynamic(light: NSColor(rgb: 0x767680, alpha: 0.12), dark: NSColor(rgb: 0x767680, alpha: 0.24))
    /// iOS's fourth gray (charts' quiet bars).
    static let systemGray4 = NSColor.dynamic(light: NSColor(rgb: 0xD1D1D6), dark: NSColor(rgb: 0x3A3A3C))
    static let quaternarySystemFill = NSColor.dynamic(light: NSColor(rgb: 0x747480, alpha: 0.08), dark: NSColor(rgb: 0x767680, alpha: 0.18))
}
#endif

#if os(macOS)
/// The Mac window is always the regular-width layout (split view, right pane), so shared views read
/// the same size class as on iPad.
enum UserInterfaceSizeClass: Hashable, Sendable {
    case compact, regular
}

extension EnvironmentValues {
    var horizontalSizeClass: UserInterfaceSizeClass? { .regular }
}
#endif

extension View {
    /// A full-screen cover on iPhone; the Mac and iPad layouts never present one.
    @ViewBuilder
    func phoneFullScreenCover<Cover: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Cover) -> some View {
#if os(macOS)
        self
#else
        fullScreenCover(isPresented: isPresented, content: content)
#endif
    }
}

#if os(macOS)
/// Turns the system's memory pressure warnings into a notification, as iOS sends one.
@MainActor
private enum MacMemoryPressure {
    static let warning = Notification.Name("AgentixMemoryWarning")
    private static var source: DispatchSourceMemoryPressure?

    static func start() {
        guard source == nil else { return }
        let source = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .main)
        source.setEventHandler { NotificationCenter.default.post(name: warning, object: nil) }
        source.resume()
        self.source = source
    }
}
#endif

extension ToolbarItemPlacement {
    /// The bar's leading end: the navigation bar on iOS, the window toolbar's navigation area on the Mac.
    static var barLeading: ToolbarItemPlacement {
#if os(macOS)
        .navigation
#else
        .topBarLeading
#endif
    }

    /// The bar's trailing end.
    static var barTrailing: ToolbarItemPlacement {
#if os(macOS)
        .primaryAction
#else
        .topBarTrailing
#endif
    }
}

extension View {
    /// A field for names, ids and addresses: no automatic capital letter on iOS (the Mac has none).
    func noAutocapitalization() -> some View {
#if os(macOS)
        self
#else
        textInputAutocapitalization(.never)
#endif
    }

    /// The URL keyboard on iOS.
    func urlKeyboard() -> some View {
#if os(macOS)
        self
#else
        keyboardType(.URL)
#endif
    }
}
