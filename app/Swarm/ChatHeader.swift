import AgentixCore
import SwiftUI

/// Observes a single conversation's avatar look and state inside its own leaf `body` so parent
/// views (`ChatView`, `MembersView`, `PaneSafariBar`) never subscribe to `AppModel.agentStatesVersion`.
private struct ConversationHeaderAvatar: View {
    @Environment(AppModel.self) private var model
    let conversationID: String
    let size: CGFloat

    var body: some View {
        if !conversationID.hasPrefix("new-") {
            AgentIcon(look: model.look(of: conversationID), size: size, state: model.agentState(conversationID))
        }
    }
}

/// Single circular Liquid Glass `…` (`AgentMenu`) button for the trailing edge of Mac and
/// wide iPad main chat headers (matching `PaneSidebarToggle`'s circular platter; tapping the
/// chat title opens Agent Detail).
struct ChatHeaderMoreButton: View {
    let sessionID: String
    var size: CGFloat = PaneSafariBar.circleSize

    private var iconSize: CGFloat {
#if os(macOS)
        14
#else
        16
#endif
    }

    var body: some View {
        Menu {
            AgentMenu(id: sessionID, inChat: true)
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: iconSize, weight: .semibold))
                .foregroundStyle(Color.primary)
                .frame(width: size, height: size)
                .glassControl(.circle)
        }
        .modifier(QuietMenu())
        .contentShape(.circle)
        .padHoverHighlight()
        .help("More Actions")
        .accessibilityLabel("More Actions")
    }
}

/// A conversation's header: the agent's avatar beside a plain title label in the toolbar row (used
/// as the main chat title on iPhone/iPad/Mac and for worker titles in the right pane and iPhone
/// drawer). `glassCapsule: true` frames it in a Liquid Glass capsule, the style of the main chat
/// title and the right pane's worker title. A long press or secondary click opens the
/// chat menu in the pane and drawer, where there is no separate More Actions button.
struct ChatHeader: View {
    let title: String
    var conversationID: String? = nil
    var avatarSize: CGFloat? = nil

#if os(macOS)
    static let height: CGFloat = 32
    static let nameSize: CGFloat = 13
    static let defaultAvatarSize: CGFloat = 20
#else
    static let height: CGFloat = 44
    static let nameSize: CGFloat = 15
    static let defaultAvatarSize: CGFloat = 22
#endif

    /// The pane's worker titles pass their bar's sizes; the chat's header uses the defaults.
    var height: CGFloat = Self.height
    var fontSize: CGFloat? = nil
    /// Frames the title in the Liquid Glass capsule of its neighbors in the bar.
    var glassCapsule = false
    var longPressMenu = true
#if os(macOS)
    /// The pointer is over the capsule, which then fills light gray: white would not show on the
    /// white header bar.
    @State private var hovering = false
#endif
    var onTap: (() -> Void)? = nil

    var body: some View {
        let _ = Perf.count("body.ChatHeader")
        let size = fontSize ?? Self.nameSize
        let markSize = avatarSize ?? Self.defaultAvatarSize
        let content = HStack(spacing: markSize >= 22 ? 8 : 6) {
            if let conversationID {
                ConversationHeaderAvatar(conversationID: conversationID, size: markSize)
            }
            Text(title)
                .font(.system(size: size, weight: .semibold))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.horizontal, glassCapsule ? 14 : 6)
        .frame(height: height)

        if let onTap {
            let label = Group {
                if glassCapsule {
#if os(macOS)
                    content
                        .glassControl(.capsule, tint: hovering ? Color(.tertiarySystemFill) : nil)
                        .onHover { hovering = $0 }
                        .animation(Motion.quick, value: hovering)
#else
                    content.glassControl(.capsule)
#endif
                } else {
                    content.hitArea(.rect)
                }
            }
            Group {
                if longPressMenu, let conversationID, !conversationID.hasPrefix("new-") {
#if os(iOS)
                    // Give one control both gestures. A separate context menu can
                    // dismiss during a long press in the iPad pane's glass bar.
                    Menu {
                        AgentMenu(id: conversationID, inChat: true)
                    } label: {
                        label
                    } primaryAction: {
                        onTap()
                    }
                    .modifier(QuietMenu())
#else
                    Button(action: onTap) { label }
                        .contextMenu { AgentMenu(id: conversationID, inChat: true) }
#endif
                } else {
                    Button(action: onTap) { label }
                }
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isHeader)
            .accessibilityLabel(title)
            .accessibilityHint("Open agent details")
        } else {
            content
                .allowsHitTesting(false)
                .accessibilityAddTraits(.isHeader)
                .accessibilityLabel(title)
        }
    }
}

#if os(macOS)
/// The backdrop of the main chat's and the right pane's (`SwarmPane`) header row on Mac: the page color
/// fading out downwards with no edge line, so scrolled content dissolves under the controls. It ends
/// where content starts at rest. Non-interactive so `TitlebarBackground` owns window dragging and
/// double-click zoom, while interactive controls live in native toolbar items.
struct MacChatHeaderBar: View {
    let height: CGFloat

    static let titleSize: CGFloat = 15
    static let avatarSize: CGFloat = 22
    /// Room between the header row and the first line of content (`ChatView.headerRoom`).
    static let contentRoom: CGFloat = 6

    var body: some View {
        let _ = Perf.count("body.MacChatHeaderBar")
        if height > 0 {
            LinearGradient(stops: [
                .init(color: .paper, location: 0),
                // Nearly solid through the row's middle: text passing beside the title must not read.
                .init(color: .paper, location: 0.42),
                .init(color: .paper.opacity(0.95), location: 0.55),
                .init(color: .paper.opacity(0.66), location: 0.74),
                .init(color: .paper.opacity(0.25), location: 0.9),
                .init(color: .paper.opacity(0), location: 1),
            ], startPoint: .top, endPoint: .bottom)
            .frame(height: height + Self.contentRoom)
            .frame(maxWidth: .infinity)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }
}

/// Places the main chat's title in the middle of its column. The toolbar item starts at the column's
/// leading controls, so the title is inset from there; the item is only as wide as that needs.
struct CenteredChatTitleLayout: Layout {
    /// The column's middle and the room for the title, both from the item's leading edge.
    let center: CGFloat
    let available: CGFloat
    static let maxTitleWidth: CGFloat = 520

    private func place(_ title: LayoutSubview) -> (x: CGFloat, size: CGSize) {
        let limit = min(available, Self.maxTitleWidth)
        let ideal = title.sizeThatFits(.unspecified)
        let size = ideal.width <= limit ? ideal : title.sizeThatFits(ProposedViewSize(width: limit, height: nil))
        return (ChatTitlePlacement.leading(titleWidth: size.width, center: center, available: available), size)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let title = subviews.first else { return .zero }
        let (x, size) = place(title)
        return CGSize(width: x + size.width, height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let title = subviews.first else { return }
        let (x, size) = place(title)
        title.place(at: CGPoint(x: bounds.minX + x, y: bounds.midY), anchor: .leading, proposal: ProposedViewSize(size))
    }
}
#endif

/// The soft top edge behind floating iOS headers (iPhone right drawer and subpages). On iOS the
/// material fades out downwards under a paper wash that fades faster, so text passing under the
/// header softens instead of running into the title. Laid out with its bottom where the effect
/// ends, reaching up to the window's top edge. (macOS columns use `MacChatHeaderBar` instead.)
struct TopEdgeBlur: View {
    /// How far below the top of the safe area the effect reaches.
    let depth: CGFloat
    var paper: Color = .paper

    var body: some View {
        Color.clear
            .frame(height: depth)
            .frame(maxWidth: .infinity)
            .background(alignment: .bottom) {
                ZStack {
#if os(iOS)
                    Rectangle().fill(.ultraThinMaterial) // design-lint: allow (top-edge blur, not a control)
                        .mask(LinearGradient(stops: [
                            .init(color: .black, location: 0),
                            .init(color: .black, location: 0.45),
                            .init(color: .clear, location: 1),
                        ], startPoint: .top, endPoint: .bottom))
#endif
                    LinearGradient(stops: [
                        .init(color: paper.opacity(0.88), location: 0),
                        .init(color: paper.opacity(0.55), location: 0.55),
                        .init(color: paper.opacity(0), location: 1),
                    ], startPoint: .top, endPoint: .bottom)
                }
                .ignoresSafeArea(.container, edges: .top)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}
