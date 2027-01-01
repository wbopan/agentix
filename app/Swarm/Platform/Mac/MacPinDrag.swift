#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Dragging a pinned row in the sidebar onto another: before it, after it, or into it as a child
/// (`SidebarFolds.Tree.drop`). Only a drag that started on one of this sidebar's rows counts.
@MainActor @Observable
final class PinDrag {
    private(set) var preview: SidebarFolds.Drop?
    private(set) var expanded = Set<String>()
    @ObservationIgnored private var hover: Task<Void, Never>?
    @ObservationIgnored fileprivate var source: String?
    /// Where the pointer was across the rows when the drag started (the rows share one x range).
    @ObservationIgnored fileprivate var startX: CGFloat?
    @ObservationIgnored private var target: String?
    @ObservationIgnored private nonisolated(unsafe) var resignObserver: NSObjectProtocol?
    @ObservationIgnored private nonisolated(unsafe) var mouseMonitor: Any?

    deinit {
        if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
        if let mouseMonitor { NSEvent.removeMonitor(mouseMonitor) }
    }

    func reset() {
        hover?.cancel()
        hover = nil
        if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
        resignObserver = nil
        if let mouseMonitor { NSEvent.removeMonitor(mouseMonitor) }
        mouseMonitor = nil
        target = nil
        source = nil
        startX = nil
        preview = nil
        expanded.removeAll()
    }

    fileprivate func begin(_ id: String) {
        reset()
        source = id
        resignObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didResignActiveNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.reset() }
        }
        mouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .keyDown]) { [weak self] event in
            MainActor.assumeIsolated {
                if event.type == .leftMouseDown || event.isEscape { self?.reset() }
            }
            return event
        }
    }

    fileprivate func resolve(_ surface: PinSurface, at point: CGPoint, height: CGFloat) -> SidebarFolds.Drop? {
        guard let source, height > 0, point.y >= -1, point.y <= height + 1 else { return nil }
        if startX == nil { startX = point.x }
        return surface.tree.drop(source: source, over: surface.id,
                                 fraction: min(1, max(0, point.y / height)),
                                 dx: point.x - (startX ?? point.x))
    }

    fileprivate func update(_ surface: PinSurface, at point: CGPoint, height: CGFloat) -> SidebarFolds.Drop? {
        let drop = resolve(surface, at: point, height: height)
        if target != surface.id || preview != drop {
            target = surface.id
            preview = drop
            hover?.cancel()
            if case .highlight(let id) = drop?.marker, surface.folded {
                hover = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(600))
                    guard !Task.isCancelled else { return }
                    self?.expanded.insert(id)
                }
            }
        }
        return drop
    }

    fileprivate func exit(_ surface: PinSurface) {
        guard target == surface.id else { return }
        hover?.cancel()
        target = nil
        preview = nil
    }

    fileprivate func perform(_ surface: PinSurface, at point: CGPoint, height: CGFloat) -> Bool {
        defer { reset() }
        guard target == surface.id, let drop = preview, resolve(surface, at: point, height: height) == drop else { return false }
        surface.commit(drop)
        return true
    }
}

/// A pinned row's part in a drag: what it is, where it sits, and what to do with a drop.
struct PinSurface {
    let id: String
    let tree: SidebarFolds.Tree
    let folded: Bool
    let drag: PinDrag
    let commit: (SidebarFolds.Drop) -> Void
}

/// A SwiftUI List without a selection binding uses an NSOutlineView that eats
/// arrow keys before row-level onKeyPress handlers. Own only this list's keys.
struct MacPinKeys: NSViewRepresentable {
    let nav: Nav
    let model: AppModel
    let tree: SidebarFolds.Tree
    let open: (String) -> Void
    let reader: ScrollViewProxy

    func makeNSView(context: Context) -> Anchor { Anchor() }
    func updateNSView(_ view: Anchor, context: Context) { view.handle = handle }

    final class Anchor: NSView {
        let keys = MacKeyMonitor()
        var handle: ((NSEvent) -> Bool)?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            keys.stop()
            guard let window else { return }
            keys.window = window
            keys.start { [weak self, weak window] event in
                guard (123...126).contains(event.keyCode), let self,
                      let list = window?.firstResponder as? NSTableView, list.editedRow < 0,
                      !isHiddenOrHasHiddenAncestor, !MacKeyMonitor.isMenuTracking else { return false }
                let area = list.convert(list.visibleRect, to: self)
                guard bounds.contains(CGPoint(x: area.midX, y: area.midY)) else { return false }
                return handle?(event) == true
            }
        }
    }

    private func handle(_ event: NSEvent) -> Bool {
        guard nav.keys.palette == nil else { return false }
        let flags = event.modifierFlags.intersection([.command, .shift, .control, .option])
        let rows = tree.rows
        let current = nav.current
        let highlighted = current.flatMap { id in
            rows.contains(where: { $0.id == id }) ? id : model.hostSessionID(of: id) ?? id
        }
        let vertical = event.keyCode == 125 || event.keyCode == 126
        let delta = event.keyCode == 125 ? 1 : -1
        if flags == .option, vertical, let current, current == highlighted,
           let move = tree.adjacentMove(current, by: delta) {
            if !event.isARepeat { nav.commitPinMove(move, in: tree, model: model) }
            return true
        }
        guard flags.isEmpty else { return false }
        if vertical {
            let ids = [model.homeSessionID].compactMap { $0 } + rows.map(\.id)
            let index = highlighted.flatMap { ids.firstIndex(of: $0) }.map { $0 + delta }
                ?? (delta > 0 ? ids.startIndex : ids.count - 1)
            guard ids.indices.contains(index) else { return true }
            visit(ids[index])
            return true
        }
        guard let highlighted, let row = rows.first(where: { $0.id == highlighted }) else { return false }
        let left = event.keyCode == 123
        if left, let parent = row.parent {
            visit(parent)
        } else if let first = tree.children[highlighted]?.first {
            if model.isFolded(highlighted) != left {
                if !event.isARepeat { Task { await model.setFolded(highlighted, folded: left) } }
            } else if !left {
                visit(first)
            }
        }
        return true
    }

    private func visit(_ id: String) {
        guard id != nav.current else { return }
        nav.keys.sidebarKeyTarget = id
        open(id)
        reader.scrollTo(id)
    }
}

/// Makes a row draggable and a drop target for other pinned rows.
struct MacPinDragTarget: ViewModifier {
    let surface: PinSurface
    let enabled: Bool
    @State private var height: CGFloat = 0

    func body(content: Content) -> some View {
        if enabled {
            content
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                .onDrag {
                    surface.drag.begin(surface.id)
                    return NSItemProvider(object: surface.id as NSString)
                }
                .onDrop(of: [.plainText], delegate: Delegate(surface: surface, height: height))
        } else {
            content
        }
    }

    private struct Delegate: DropDelegate {
        let surface: PinSurface
        let height: CGFloat

        func validateDrop(info: DropInfo) -> Bool { surface.drag.source != nil }

        func dropUpdated(info: DropInfo) -> DropProposal? {
            let drop = surface.drag.update(surface, at: info.location, height: height)
            return DropProposal(operation: drop == nil ? .cancel : .move)
        }

        func dropExited(info: DropInfo) { surface.drag.exit(surface) }

        func performDrop(info: DropInfo) -> Bool {
            surface.drag.perform(surface, at: info.location, height: height)
        }
    }
}
#endif
