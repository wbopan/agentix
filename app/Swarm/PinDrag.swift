import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension PinSurface {
    var canMove: Bool {
        tree.adjacentMove(id, by: -1) != nil || tree.adjacentMove(id, by: 1) != nil
    }

    @MainActor @ViewBuilder var moveButtons: some View {
        if let up = tree.adjacentMove(id, by: -1) {
            Button("Move Up", systemImage: "arrow.up") { commit(up) }
        }
        if let down = tree.adjacentMove(id, by: 1) {
            Button("Move Down", systemImage: "arrow.down") { commit(down) }
        }
    }
}

extension SidebarFolds.Tree {
    private func siblings(_ host: String?) -> [String] {
        host.map { children[$0] ?? [] } ?? top
    }

    func adjacentMove(_ source: String, by delta: Int) -> SidebarFolds.Drop? {
        guard let row = rows.first(where: { $0.id == source }) else { return nil }
        var order = siblings(row.parent)
        guard let index = order.firstIndex(of: source), order.indices.contains(index + delta) else { return nil }
        let neighbor = order[index + delta]
        order.swapAt(index, index + delta)
        return .init(source: source, hostID: row.parent, order: order,
                     marker: delta < 0 ? .before(neighbor) : .after(neighbor))
    }

    /// A single inverse drop can restore an exact sibling order or move a leaf back
    /// to its former parent. Demoting a group promotes its children on the Hub, so
    /// that multi-row operation has no safe single-drop inverse.
    func inverse(_ drop: SidebarFolds.Drop, after next: Self) -> SidebarFolds.Drop? {
        guard let row = rows.first(where: { $0.id == drop.source }),
              next.siblings(drop.hostID) == drop.order else { return nil }
        let original = siblings(row.parent)
        if row.parent != drop.hostID {
            guard children[drop.source]?.isEmpty != false,
                  next.siblings(row.parent) == original.filter({ $0 != drop.source }) else { return nil }
        }
        return .init(source: row.id, hostID: row.parent, order: original, marker: .highlight(row.id))
    }
}

extension AppModel {
    func pinTree(rows: [SidebarFolds.TreeRow] = []) -> SidebarFolds.Tree {
        .init(rows: rows, top: topLevelPins.map(\.id), children: childrenByHostID.mapValues { $0.map(\.id) })
    }
}

extension Nav {
    func commitPinMove(_ drop: SidebarFolds.Drop, in tree: SidebarFolds.Tree, model: AppModel) {
        let generation = model.serverGeneration
        Task { @MainActor [weak self, weak model] in
            guard let model, generation == model.serverGeneration, await model.movePin(drop, in: tree),
                  generation == model.serverGeneration, let self else { return }
            let after = model.pinTree()
            guard let undo = tree.inverse(drop, after: after) else { return }
            keys.feedback.offerUndo("Pin moved", name: "Move Pin", manager: keys.undo) { [weak self, weak model] in
                guard let model, generation == model.serverGeneration else { return }
                guard after == model.pinTree() else {
                    self?.keys.feedback.show("Pins changed. Couldn’t undo the move.")
                    return
                }
                Task { @MainActor in
                    guard generation == model.serverGeneration else { return }
                    await model.movePin(undo, in: after)
                }
            }
        }
    }
}

#if os(iOS)
/// The list owns the session, so recycling the source cell while autoscrolling can't
/// lose cancellation. Only this sidebar's own UIKit drag can produce a pin mutation.
@MainActor @Observable
final class PinDrag: NSObject, UIDragInteractionDelegate, UIDropInteractionDelegate {
    private(set) var preview: SidebarFolds.Drop?
    private(set) var expanded = Set<String>()
    fileprivate let anchors = NSMapTable<UIView, PinAnchor>.weakToWeakObjects()

    private func anchor(for interaction: any UIInteraction) -> PinAnchor? {
        guard let view = interaction.view else { return nil }
        return anchors.object(forKey: view)
    }

    @ObservationIgnored private var hover: Task<Void, Never>?
    private var source: String?
    private var startX: CGFloat = 0
    @ObservationIgnored private weak var target: PinAnchor?
    @ObservationIgnored private weak var active: (any UIDragSession)?

    func reset() {
        hover?.cancel()
        hover = nil
        target = nil
        active = nil
        source = nil
        preview = nil
        expanded.removeAll()
    }

    func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: any UIDragSession) -> [UIDragItem] {
        guard active == nil, let anchor = anchor(for: interaction),
              let window = anchor.window, let id = anchor.row?.id else { return [] }
        active = session
        source = id
        startX = session.location(in: window).x
        Haptics.prepareGesture()
        Haptics.selection()
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: "dev.agentix.pin", visibility: .ownProcess) { completion in
            completion(Data(), nil)
            return nil
        }
        return [UIDragItem(itemProvider: provider)]
    }

    func dragInteraction(_ interaction: UIDragInteraction, sessionIsRestrictedToDraggingApplication session: any UIDragSession) -> Bool {
        true
    }

    func dragInteraction(_ interaction: UIDragInteraction, session: any UIDragSession, didEndWith operation: UIDropOperation) {
        if active === session { reset() }
    }

    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: any UIDropSession) -> Bool {
        active != nil && session.localDragSession === active && session.items.count == 1
    }

    private func resolve(_ anchor: PinAnchor, session: any UIDropSession) -> SidebarFolds.Drop? {
        guard let source, let window = anchor.window, let row = anchor.row,
              session.localDragSession === active, anchor.bounds.height > 0 else { return nil }
        let point = session.location(in: anchor)
        guard anchor.bounds.insetBy(dx: 0, dy: -1).contains(point) else { return nil }
        return row.tree.drop(source: source, over: row.id,
                             fraction: min(1, max(0, point.y / anchor.bounds.height)),
                             dx: session.location(in: window).x - startX)
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: any UIDropSession) -> UIDropProposal {
        guard let anchor = anchor(for: interaction) else { return UIDropProposal(operation: .cancel) }
        let drop = resolve(anchor, session: session)
        if target !== anchor || preview != drop {
            if drop != nil, drop != preview {
                Haptics.selection()
            }
            target = anchor
            preview = drop
            hover?.cancel()
            if case .highlight(let id) = drop?.marker, anchor.row?.folded == true {
                hover = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(600))
                    guard !Task.isCancelled else { return }
                    self?.expanded.insert(id)
                }
            }
        }
        return UIDropProposal(operation: drop == nil ? .cancel : .move)
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: any UIDropSession) {
        guard let anchor = anchor(for: interaction), target === anchor else { return }
        hover?.cancel()
        target = nil
        preview = nil
    }

    func dropInteraction(_ interaction: UIDropInteraction, performDrop session: any UIDropSession) {
        defer { reset() }
        guard let anchor = anchor(for: interaction), target === anchor,
              let drop = preview, resolve(anchor, session: session) == drop else { return }
        Haptics.copied()
        anchor.row?.commit(drop)
    }
}

/// Attach to the containing List cell, leaving its buttons, context menu and scrolling intact.
final class PinAnchor: UIView {
    var row: PinSurface?
    private var lift: UIDragInteraction?
    private var destination: UIDropInteraction?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        attach()
    }

    func attach() {
        var view = superview
        while let current = view, !(current is UICollectionViewCell) { view = current.superview }
        let cell = window == nil ? nil : (view as? UICollectionViewCell)?.contentView
        if lift?.view === cell { return }
        if let old = lift?.view, row?.drag.anchors.object(forKey: old) === self {
            row?.drag.anchors.removeObject(forKey: old)
        }
        if let lift { lift.view?.removeInteraction(lift) }
        if let destination { destination.view?.removeInteraction(destination) }
        guard let cell, let row else { return }
        let drag = UIDragInteraction(delegate: row.drag)
        row.drag.anchors.setObject(self, forKey: cell)
        drag.isEnabled = true
        cell.addInteraction(drag)
        lift = drag
        let drop = UIDropInteraction(delegate: row.drag)
        cell.addInteraction(drop)
        destination = drop
    }
}

struct PinSurface: UIViewRepresentable {
    let id: String
    let tree: SidebarFolds.Tree
    let folded: Bool
    let drag: PinDrag
    let commit: (SidebarFolds.Drop) -> Void

    func makeUIView(context: Context) -> PinAnchor {
        let anchor = PinAnchor()
        anchor.isUserInteractionEnabled = false
        return anchor
    }

    func updateUIView(_ anchor: PinAnchor, context: Context) {
        anchor.row = self
        anchor.attach()
    }
}
#endif
