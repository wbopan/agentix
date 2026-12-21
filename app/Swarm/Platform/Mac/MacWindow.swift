#if os(macOS)
import AppKit
import SwiftUI

/// The app's windows on the Mac: chat windows keep their own frame, never merge into tabs, and
/// the `-macWindow` launch argument sizes them for screenshots.
@MainActor
enum MacWindows {
    private static let frameName = "AgentixChatWindow"
    private static var tracked = NSHashTable<NSWindow>.weakObjects()
    private static var hasAdoptedAnyChatWindow = false
    private static var sizedForScreenshots = false

    /// Chat windows that are open now, frontmost first.
    static var chatWindows: [NSWindow] {
        NSApp.orderedWindows.filter { tracked.contains($0) }
    }

    /// Stable process-local identifier for a window used to track per-window session focus.
    static func windowID(for window: NSWindow) -> String {
        String(UInt(bitPattern: ObjectIdentifier(window)))
    }

    /// Visible, non-miniaturized chat window IDs ordered front-to-back (key window first, then main,
    /// then remaining visible chat windows). Excludes `closing` during `willCloseNotification`.
    static func visibleChatWindowIDs(excluding closing: NSWindow? = nil) -> [String] {
        var ordered: [NSWindow] = []
        var seen: Set<String> = []
        func appendIfVisible(_ w: NSWindow?) {
            guard let w, w !== closing, w.isVisible, !w.isMiniaturized else { return }
            let id = windowID(for: w)
            if seen.insert(id).inserted { ordered.append(w) }
        }
        if hasAdoptedAnyChatWindow {
            let trackedSet = Set(chatWindows.map { ObjectIdentifier($0) })
            if let key = NSApp?.keyWindow, trackedSet.contains(ObjectIdentifier(key)) { appendIfVisible(key) }
            if let main = NSApp?.mainWindow, trackedSet.contains(ObjectIdentifier(main)) { appendIfVisible(main) }
            for w in chatWindows { appendIfVisible(w) }
        } else {
            // Before the first chat window is adopted during launch, fall back to AppKit's live windows.
            appendIfVisible(NSApp?.keyWindow)
            appendIfVisible(NSApp?.mainWindow)
        }
        return ordered.map { windowID(for: $0) }
    }

    /// True while at least one chat window is on screen (not closed or miniaturized).
    static func hasVisibleChatWindow(excluding closing: NSWindow? = nil) -> Bool {
        !visibleChatWindowIDs(excluding: closing).isEmpty
    }

    /// Before the first window shows.
    static func configureApp() {
        // Windows stay windows: no automatic tab bar merging chat and Settings.
        NSWindow.allowsAutomaticWindowTabbing = false
        // "Show scroll bars: Automatically" turns every scroller into an always-visible legacy one
        // as soon as macOS sees any pointing device besides the trackpad (a Bluetooth keyboard
        // with a mouse interface is enough). Agentix keeps overlay scrollers that only show while
        // scrolling; an explicit system choice ("Always") still wins over this registered default.
        UserDefaults.standard.register(defaults: ["AppleShowScrollBars": "WhenScrolling"])
    }

    /// A chat window appeared. The first one takes the saved frame and saves it from then on (AppKit
    /// keeps it on a connected screen); later ones open at their default place.
    static func adopt(_ window: NSWindow) {
        guard !tracked.contains(window) else { return }
        hasAdoptedAnyChatWindow = true
        tracked.add(window)
        window.tabbingMode = .disallowed
        if UserDefaults.standard.string(forKey: "macWindow") == nil, window.setFrameAutosaveName(frameName) {
            window.setFrameUsingName(frameName)
        }
        applyWindowSizeArgument(window)
        NotificationManager.shared.syncMacActivityState()
    }

    /// Self-check screenshots: `-macWindow 1440x900` sizes the chat window once at launch, since a
    /// dev build otherwise restores a small saved frame and nothing unattended may resize it.
    /// `-macWindow 1700x940,1100x800` resizes again three seconds later, to check a layout
    /// survives the window shrinking under it.
    private static func applyWindowSizeArgument(_ window: NSWindow) {
        guard !sizedForScreenshots, let arg = UserDefaults.standard.string(forKey: "macWindow") else { return }
        let sizes = arg.split(separator: ",").map { $0.split(separator: "x").compactMap { Double($0) } }
        guard !sizes.isEmpty, sizes.allSatisfy({ $0.count == 2 }) else { return }
        sizedForScreenshots = true
        for (i, size) in sizes.enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5 + 3 * Double(i)) { [weak window] in
                guard let window else { return }
                let origin = window.screen?.visibleFrame.origin ?? .zero
                window.setFrame(NSRect(x: origin.x + 40, y: origin.y + 40, width: size[0], height: size[1]), display: true)
            }
        }
    }
}

/// Reports the window a SwiftUI view is in once it has one (and again if it moves to another).
struct WindowReader: NSViewRepresentable {
    let onWindow: @MainActor (NSWindow) -> Void

    func makeNSView(context: Context) -> ReaderView {
        let view = ReaderView()
        view.onWindow = onWindow
        return view
    }

    func updateNSView(_ view: ReaderView, context: Context) {
        view.onWindow = onWindow
    }

    final class ReaderView: NSView {
        var onWindow: (@MainActor (NSWindow) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window { onWindow?(window) }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

extension View {
    /// Marks the window this view is in as a chat window (`MacWindows.adopt`).
    func macChatWindow() -> some View {
        background(WindowReader { MacWindows.adopt($0) }.frame(width: 0, height: 0))
    }

    /// Runs `body` with the window this view is in, once it is in one.
    func macWindow(_ body: @escaping @MainActor (NSWindow) -> Void) -> some View {
        background(WindowReader(onWindow: body).frame(width: 0, height: 0))
    }
}
#endif
