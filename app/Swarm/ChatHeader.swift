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

/// A conversation's header: the agent's avatar beside a plain title label in the toolbar row (used
/// as the main chat title on iPhone/iPad/Mac and for worker titles in the right pane and iPhone
/// drawer). No glass capsule or chevron; tapping opens Agent Detail when `onTap` is provided, while
/// empty titlebar space on Mac still drags and double-click-zooms the window.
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
        .padding(.horizontal, 6)
        .frame(height: height)

        if let onTap {
            Button(action: onTap) {
                content
                    .hitArea(.rect)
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
/// Native macOS standard column titlebar backdrop shared by the main chat column and the right
/// pane (`SwarmPane`): edge-to-edge in-window translucent glass (`MacHeaderGlass`) and a crisp
/// 0.5 pt bottom hairline so both columns stay pixel-aligned. Non-interactive so `TitlebarBackground`
/// owns window dragging and double-click zoom, while interactive controls live in native toolbar items.
struct MacChatHeaderBar: View {
    let height: CGFloat

    static let titleSize: CGFloat = 15
    static let avatarSize: CGFloat = 22

    var body: some View {
        let _ = Perf.count("body.MacChatHeaderBar")
        if height > 0 {
            VStack(spacing: 0) {
                MacHeaderGlass()
                    .frame(height: height)
                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(height: 0.5)
            }
            .frame(maxWidth: .infinity)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }
}
#endif

/// The soft top edge behind the floating headers. On iOS the material fades
/// out downwards, under a paper wash that fades faster, so text passing under the header
/// softens instead of running into the title. Laid out with its bottom where the effect ends;
/// it reaches up to the window's top edge. Mac panes use only the paper wash so the material
/// does not tint the area below the native toolbar.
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
