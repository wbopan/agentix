#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The page's menus (the composer's + and model menus, a message's menu) drawn by the system: a
/// `UIMenu` on iOS, an `NSMenu` on the Mac. The page sends the rows and where its button or the
/// pointer is; a pick goes back as `menuPick`.
///
/// A menu needs a native control to hang from, and a button laid over the page's + would have to
/// follow the keyboard and the composer's height. Instead a clear button is put at the rect for this
/// one menu only and taken away when the menu closes, so nothing has to track the page.
@MainActor
enum NativeMenu {
    struct Row {
        let id: Any?
        let title: String
        let subtitle: String?
        let icon: String?
        let checked: Bool
        var destructive = false
        /// A submenu, or with `inline` a section of this menu (the model picker: engine, then effort and model).
        var children: [Row] = []
        var inline = false
    }

    static func rows(_ body: [String: Any]) -> [Row] { parse(body["items"]) }

    private static func parse(_ raw: Any?) -> [Row] {
        ((raw as? [[String: Any]]) ?? []).compactMap { d in
            let children = parse(d["children"])
            let title = (d["title"] as? String) ?? ""
            let id = d["id"] ?? d["index"]
            if children.isEmpty, title.isEmpty || id == nil { return nil }
            return Row(id: id, title: title, subtitle: d["subtitle"] as? String, icon: d["icon"] as? String,
                       checked: (d["checked"] as? Bool) ?? false, children: children,
                       inline: (d["inline"] as? Bool) ?? false)
        }
    }

#if os(macOS)
    static func present(in view: NSView, rect: CGRect, title: String?, rows: [Row], pick: @escaping (Row) -> Void) {
        guard !rows.isEmpty else { return }
        let menu = NSMenu(title: title ?? "")
        let target = MenuTarget(pick: pick)
        fill(menu, rows: rows, target: target)
        // The rect is in the page's coordinates (top left origin): hang the menu under it.
        let y = view.isFlipped ? rect.maxY : view.bounds.height - rect.maxY
        withExtendedLifetime(target) {
            _ = menu.popUp(positioning: nil, at: CGPoint(x: rect.minX, y: y), in: view)
        }
    }

    private static func fill(_ menu: NSMenu, rows: [Row], target: MenuTarget) {
        for row in rows {
            if !row.children.isEmpty, row.inline {
                if menu.numberOfItems > 0 { menu.addItem(.separator()) }
                if !row.title.isEmpty { menu.addItem(.sectionHeader(title: row.title)) }
                fill(menu, rows: row.children, target: target)
                continue
            }
            let item = NSMenuItem(title: row.title, action: nil, keyEquivalent: "")
            item.subtitle = row.subtitle
            item.image = row.icon.flatMap { NSImage(systemSymbolName: $0, accessibilityDescription: nil) }
            if !row.children.isEmpty {
                let sub = NSMenu(title: row.title)
                fill(sub, rows: row.children, target: target)
                item.submenu = sub
            } else {
                item.state = row.checked ? .on : .off
                item.target = target
                item.action = #selector(MenuTarget.picked(_:))
                item.representedObject = RowBox(row)
            }
            menu.addItem(item)
        }
    }

    private final class RowBox: NSObject {
        let row: Row
        init(_ row: Row) { self.row = row }
    }

    private final class MenuTarget: NSObject {
        let pick: (Row) -> Void
        init(pick: @escaping (Row) -> Void) { self.pick = pick }
        @objc func picked(_ item: NSMenuItem) {
            if let box = item.representedObject as? RowBox { pick(box.row) }
        }
    }
#else
    private static func elements(_ rows: [Row], pick: @escaping (Row) -> Void) -> [UIMenuElement] {
        rows.map { row in
            let image = row.icon.flatMap { UIImage(systemName: $0) }
            if !row.children.isEmpty {
                let menu = UIMenu(title: row.title, subtitle: row.subtitle, image: image,
                                  options: row.inline ? .displayInline : [], children: elements(row.children, pick: pick))
                return menu
            }
            let action = UIAction(title: row.title, subtitle: row.subtitle, image: image,
                                  attributes: row.destructive ? .destructive : []) { _ in pick(row) }
            action.state = row.checked ? .on : .off
            return action
        }
    }

    static func present(in view: UIView, rect: CGRect, title: String?, rows: [Row], pick: @escaping (Row) -> Void) {
        guard !rows.isEmpty else { return }
        view.subviews.compactMap { $0 as? Anchor }.forEach { $0.removeFromSuperview() }
        let anchor = Anchor(frame: rect)
        anchor.menu = UIMenu(title: title ?? "", children: elements(rows, pick: pick))
        anchor.showsMenuAsPrimaryAction = true
        // Rows keep the page's order even when the menu opens upwards from the composer.
        anchor.preferredMenuElementOrder = .fixed
        view.addSubview(anchor)
        anchor.performPrimaryAction()
    }

    /// The clear button the menu hangs from; it leaves once the menu has closed.
    private final class Anchor: UIButton {
        override func contextMenuInteraction(_ interaction: UIContextMenuInteraction,
                                             willEndFor configuration: UIContextMenuConfiguration,
                                             animator: (any UIContextMenuInteractionAnimating)?) {
            super.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
            guard let animator else { return removeFromSuperview() }
            animator.addCompletion { [weak self] in self?.removeFromSuperview() }
        }
    }
#endif
}
