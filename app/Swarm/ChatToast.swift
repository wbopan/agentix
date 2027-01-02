import SwiftUI

/// Owned by a window. An archive undo or an open palette pauses delivery.
@MainActor @Observable
final class ToastCenter {
    final class UndoTarget {
        weak var manager: UndoManager?
    }

    struct Notice: Identifiable {
        let id = UUID()
        let text: String
        let label: String?
        let action: (() -> Void)?
        var undo: UndoTarget?
        var navigation = false
    }

    private var queue: [Notice] = []
    var first: Notice? { queue.first }

    func show(_ text: String, label: String? = nil, navigation: Bool = false, action: (() -> Void)? = nil) {
        if action == nil, queue.contains(where: { $0.text == text && $0.action == nil }) { return }
        queue.append(Notice(text: text, label: label, action: action, navigation: navigation))
    }

    func dismissNavigation() {
        queue.removeAll(where: \.navigation)
    }

    // One target per change. Expiry must never clear the editor's typing history,
    // other windows' actions, or a separate archive action.
    func offerUndo(_ text: String, name: String, manager: UndoManager?, action: @escaping () -> Void) {
        let target = UndoTarget()
        target.manager = manager
        let notice = Notice(text: text, label: "Undo", action: action, undo: target)
        queue.append(notice)
        manager?.registerUndo(withTarget: target) { [weak self, id = notice.id] _ in
            MainActor.assumeIsolated { self?.perform(id) }
        }
        manager?.setActionName(name.localized)
    }

    func perform(_ id: UUID) {
        guard let index = queue.firstIndex(where: { $0.id == id }) else { return }
        let notice = queue.remove(at: index)
        unregister(notice)
        notice.action?()
    }

    private func unregister(_ notice: Notice) {
        guard let target = notice.undo, let manager = target.manager, !manager.isUndoing else { return }
        manager.removeAllActions(withTarget: target)
    }

    func dismiss(_ id: UUID) {
        if first?.id == id { unregister(queue.removeFirst()) }
    }

    func clear() {
        for notice in queue { unregister(notice) }
        queue.removeAll()
    }
}

struct ChatToast: View {
    let center: ToastCenter
    let notice: ToastCenter.Notice

    var body: some View {
        FeedbackPill(title: notice.text, icon: "info.circle", actionTitle: notice.label, action: {
            center.perform(notice.id)
        }, onDismiss: { center.dismiss(notice.id) })
        .task(id: notice.id) {
            try? await Task.sleep(for: .seconds(notice.action == nil ? 3 : 6))
            if !Task.isCancelled { center.dismiss(notice.id) }
        }
    }
}
