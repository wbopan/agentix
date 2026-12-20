#if os(macOS)
import AppKit

/// A menu item that runs a closure. The item keeps its action alive (`representedObject`), since a
/// menu item holds its target weakly.
@MainActor
final class MenuAction: NSObject {
    private let run: () -> Void

    private init(_ run: @escaping () -> Void) {
        self.run = run
    }

    static func item(_ title: String, symbol: String? = nil, run: @escaping () -> Void) -> NSMenuItem {
        let action = MenuAction(run)
        let item = NSMenuItem(title: title, action: #selector(fire), keyEquivalent: "")
        item.target = action
        item.representedObject = action
        item.image = symbol.flatMap { NSImage(systemSymbolName: $0, accessibilityDescription: nil) }
        return item
    }

    @objc private func fire() { run() }
}
#endif
