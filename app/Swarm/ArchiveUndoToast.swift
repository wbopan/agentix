import SwiftUI

/// Brief floating Liquid Glass pill shown right after archiving an agent so the user can Undo
/// with one tap or `⌘Z`.
struct ArchiveUndoToast: View {
    let title: String
    let onUndo: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        FeedbackPill(title: "Archived \(title)", icon: "archivebox", actionTitle: "Undo",
                     action: onUndo, onDismiss: onDismiss, titleLines: 1)
    }
}

struct FeedbackPill: View {
    let title: String
    let icon: String
    let actionTitle: String?
    let action: () -> Void
    let onDismiss: () -> Void
    var titleLines: Int? = nil

    private var target: CGFloat { isMac ? 22 : 44 }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: ui(13), weight: .medium))
                .foregroundStyle(Color.ink2)
                .fixedSize()
            Text(title.localized)
                .font(.ui(size: 13.5, weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(titleLines)
                .fixedSize(horizontal: false, vertical: true)
            if let actionTitle {
                Button(action: action) {
                    Text(actionTitle.localized)
                        .font(.ui(size: 13.5, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 4)
                        .frame(minWidth: target, minHeight: target)
                        .hitArea(.capsule)
                }
                .buttonStyle(.plain)
                .fixedSize()
                .layoutPriority(1)
            }
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: ui(10.5), weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: target, height: target)
                    .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .fixedSize()
            .layoutPriority(1)
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, 14)
        .padding(.trailing, isMac ? 8 : 2)
        .padding(.vertical, isMac ? 8 : 3)
        .glassPanel(Capsule())
        .shadow(color: .black.opacity(0.14), radius: 14, y: 6)
        .padding(.horizontal, 16)
    }
}

/// Compact floating Liquid Glass pill shown at the top of an opened archived conversation so the
/// user can restore or re-pin it without having to send a message first.
struct ArchivedSessionBanner: View {
    let canPin: Bool
    let onUnarchive: () -> Void
    let onPin: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "archivebox")
                    .font(.system(size: ui(12.5), weight: .medium))
                    .foregroundStyle(Color.ink2)
                Text("Archived")
                    .font(.ui(size: 13, weight: .medium))
                    .foregroundStyle(Color.ink2)
            }
            .fixedSize()
            Button("Unarchive", action: onUnarchive)
                .buttonStyle(.plain)
                .font(.ui(size: 13, weight: .semibold))
                .foregroundStyle(Color.accentColor)
                .padding(.horizontal, 4)
                .padding(.vertical, 2)
                .fixedSize()
                .layoutPriority(1)
                .hitArea(.capsule)
            if canPin {
                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(width: 0.5, height: 14)
                Button("Pin", action: onPin)
                    .buttonStyle(.plain)
                    .font(.ui(size: 13, weight: .medium))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 2)
                    .fixedSize()
                    .layoutPriority(1)
                    .hitArea(.capsule)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .glassPanel(Capsule())
        .shadow(color: .black.opacity(0.1), radius: 12, y: 4)
        .padding(.horizontal, 16)
    }
}
