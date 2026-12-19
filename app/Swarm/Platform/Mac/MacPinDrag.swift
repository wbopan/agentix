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
