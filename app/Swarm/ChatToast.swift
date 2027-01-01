import SwiftUI

/// Owned by a window. An archive undo or an open palette pauses delivery.
@MainActor @Observable
final class ToastCenter {
    struct Notice: Identifiable {
        let id = UUID()
        let text: String
        let label: String?
        let action: (() -> Void)?
    }

    private var queue: [Notice] = []
    var first: Notice? { queue.first }

    func show(_ text: String, label: String? = nil, action: (() -> Void)? = nil) {
        if action == nil, queue.contains(where: { $0.text == text && $0.action == nil }) { return }
        queue.append(Notice(text: text, label: label, action: action))
    }

    func dismiss(_ id: UUID) {
        if first?.id == id { queue.removeFirst() }
    }
}

struct ChatToast: View {
    let center: ToastCenter
    let notice: ToastCenter.Notice

    var body: some View {
        FeedbackPill(title: notice.text, icon: "info.circle", actionTitle: notice.label, action: {
            center.dismiss(notice.id)
            notice.action?()
        }, onDismiss: { center.dismiss(notice.id) })
        .task(id: notice.id) {
            try? await Task.sleep(for: .seconds(notice.action == nil ? 3 : 6))
            if !Task.isCancelled { center.dismiss(notice.id) }
        }
    }
}
