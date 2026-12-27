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

/// Shared live-updating context ring arc drawn inside both the iPhone title capsule and the
/// Mac/iPad `ChatHeaderActionsCluster` button, backed by `loadInfo` (retry + 30s busy polling)
/// and `AgentCardInfoCache.didUpdate` without subscribing `ChatView.body` to telemetry refreshes.
struct HeaderContextRingGlyph: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let sessionID: String
    var size: CGFloat = 16
    var lineWidth: CGFloat = 2.0

    @State private var info: SessionInfo?

    private var isWorking: Bool { model.agentState(sessionID)?.isBusy == true }
    private var used: Int { info?.context?.used ?? 0 }
    private var maxCtx: Int { info?.context?.max ?? 0 }
    private var fraction: Double {
        TimelineTrackGeometry.contextUtilizationFraction(used: used, max: maxCtx)
    }
    private var nearLimit: Bool {
        TimelineTrackGeometry.isNearContextLimit(used: used, max: maxCtx, hasDeclaredLimit: maxCtx > 0)
    }
    private var accessibilitySummary: String {
        Self.summaryText(used: used, maxCtx: maxCtx) ?? ""
    }

    static func summaryText(used: Int, maxCtx: Int) -> String? {
        if let pct = TimelineTrackGeometry.contextPercent(used: used, max: maxCtx) {
            return "Context \(pct)% (\(compact(used)) / \(compact(maxCtx)))"
        }
        if used > 0 { return "Context \(compact(used)) used" }
        return nil
    }

    static func drawRing(
        fraction: Double,
        nearLimit: Bool,
        dark: Bool,
        size: CGFloat,
        lineWidth: CGFloat
    ) -> some View {
        let visualTrim = fraction > 0 ? max(0.06, fraction) : 0
        let trackColor = Color.primary.opacity(dark ? 0.20 : 0.14)
        let fillColor = nearLimit ? Color.orange : Color.primary.opacity(dark ? 0.88 : 0.82)
        return ZStack {
            Circle()
                .stroke(trackColor, lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: visualTrim)
                .stroke(fillColor, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .opacity(visualTrim > 0 ? 1 : 0)
        }
        .frame(width: size, height: size)
    }

    var body: some View {
        let visualTrim = fraction > 0 ? max(0.06, fraction) : 0
        Self.drawRing(
            fraction: fraction,
            nearLimit: nearLimit,
            dark: colorScheme == .dark,
            size: size,
            lineWidth: lineWidth
        )
        .accessibilityValue(accessibilitySummary)
        .animation(reduceMotion ? nil : Motion.quick, value: visualTrim)
        .onChange(of: sessionID, initial: true) { _, next in
            info = next.hasPrefix("new-") ? nil : AgentCardInfoCache.get(next)
        }
        .onReceive(NotificationCenter.default.publisher(for: AgentCardInfoCache.didUpdate)) { note in
            guard (note.object as? String) == sessionID,
                  let cached = AgentCardInfoCache.get(sessionID) else { return }
            info = cached
        }
        .task(id: "\(sessionID)|\(isWorking)|\(model.connected)") {
            guard !sessionID.hasPrefix("new-") else { return }
            if let cached = AgentCardInfoCache.get(sessionID) { info = cached }
            await loadInfo(id: sessionID, isBusy: isWorking, model: model) { fresh in
                info = fresh
            }
        }
    }
}

/// Leaf button wrapping the live context ring inside `ChatHeaderActionsCluster` so tooltip and
/// VoiceOver expose the current context percentage without invalidating parent toolbars.
private struct HeaderContextRingActionButton: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let sessionID: String
    let ringSize: CGFloat
    let slotWidth: CGFloat
    let height: CGFloat
    let onOpenDetail: () -> Void

    @State private var info: SessionInfo?

    private var isWorking: Bool { model.agentState(sessionID)?.isBusy == true }
    private var used: Int { info?.context?.used ?? 0 }
    private var maxCtx: Int { info?.context?.max ?? 0 }
    private var fraction: Double {
        TimelineTrackGeometry.contextUtilizationFraction(used: used, max: maxCtx)
    }
    private var nearLimit: Bool {
        TimelineTrackGeometry.isNearContextLimit(used: used, max: maxCtx, hasDeclaredLimit: maxCtx > 0)
    }
    private var summary: String? {
        HeaderContextRingGlyph.summaryText(used: used, maxCtx: maxCtx)
    }

    var body: some View {
        let visualTrim = fraction > 0 ? max(0.06, fraction) : 0
        Button(action: onOpenDetail) {
            HeaderContextRingGlyph.drawRing(
                fraction: fraction,
                nearLimit: nearLimit,
                dark: colorScheme == .dark,
                size: ringSize,
                lineWidth: 2.0
            )
            .animation(reduceMotion ? nil : Motion.quick, value: visualTrim)
            .frame(width: slotWidth, height: height)
            .hitArea(.rect)
        }
        .buttonStyle(.plain)
        .contentShape(.rect)
        .padHoverHighlight()
        .help(summary ?? "Agent Details & Context")
        .accessibilityLabel("Agent Details & Context")
        .accessibilityValue(summary ?? "")
        .onChange(of: sessionID, initial: true) { _, next in
            info = next.hasPrefix("new-") ? nil : AgentCardInfoCache.get(next)
        }
        .onReceive(NotificationCenter.default.publisher(for: AgentCardInfoCache.didUpdate)) { note in
            guard (note.object as? String) == sessionID,
                  let cached = AgentCardInfoCache.get(sessionID) else { return }
            info = cached
        }
        .task(id: "\(sessionID)|\(isWorking)|\(model.connected)") {
            guard !sessionID.hasPrefix("new-") else { return }
            if let cached = AgentCardInfoCache.get(sessionID) { info = cached }
            await loadInfo(id: sessionID, isBusy: isWorking, model: model) { fresh in
                info = fresh
            }
        }
    }
}

/// Grouped Liquid Glass header capsule for Mac and wide iPad conversations:
/// `[ ContextRing (opens Agent Detail) | More Menu (AgentMenu) ]`.
struct ChatHeaderActionsCluster: View {
    let sessionID: String
    var height: CGFloat = PaneSafariBar.circleSize
    let onOpenDetail: () -> Void

    private var slotWidth: CGFloat {
#if os(macOS)
        height - 2
#else
        height
#endif
    }

    private var ringSize: CGFloat {
#if os(macOS)
        16
#else
        18
#endif
    }

    private var moreIconSize: CGFloat {
#if os(macOS)
        14
#else
        16
#endif
    }

    var body: some View {
        HStack(spacing: 0) {
            HeaderContextRingActionButton(
                sessionID: sessionID,
                ringSize: ringSize,
                slotWidth: slotWidth,
                height: height,
                onOpenDetail: onOpenDetail
            )

            Rectangle()
                .fill(Color.cardHairline)
                .frame(width: 0.5, height: height * 0.42)

            Menu {
                AgentMenu(id: sessionID)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: moreIconSize, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .frame(width: slotWidth, height: height)
                    .hitArea(.rect)
            }
            .modifier(QuietMenu())
            .contentShape(.rect)
            .padHoverHighlight()
            .help("More Actions")
            .accessibilityLabel("More Actions")
        }
        .padding(.horizontal, 2)
        .frame(height: height)
        .glassControl(.capsule)
    }
}

/// A conversation's header: the agent's avatar beside a plain title label in the toolbar row (used
/// as the main chat title on iPhone/iPad/Mac and for worker titles in the right pane and iPhone
/// drawer). On iPhone, setting `phoneGlassCapsule: true` wraps the centered title in a light
/// floating Liquid Glass capsule with an inline context progress ring and long-press `AgentMenu`,
/// keeping the narrow 3-item navigation bar uncrowded.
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
    /// Floating iPhone title capsule with compact inline context ring and long-press `AgentMenu`.
    var phoneGlassCapsule = false
    var onTap: (() -> Void)? = nil

    var body: some View {
        let _ = Perf.count("body.ChatHeader")
        let size = fontSize ?? Self.nameSize
        let markSize = avatarSize ?? Self.defaultAvatarSize
        let showRing = phoneGlassCapsule && conversationID.map { !$0.hasPrefix("new-") } == true
        let content = HStack(spacing: markSize >= 22 ? 8 : 6) {
            if let conversationID {
                ConversationHeaderAvatar(conversationID: conversationID, size: markSize)
            }
            Text(title)
                .font(.system(size: size, weight: .semibold))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .truncationMode(.tail)
            if showRing, let conversationID {
                HeaderContextRingGlyph(sessionID: conversationID, size: 14, lineWidth: 1.8)
            }
        }
        .padding(.horizontal, phoneGlassCapsule ? 14 : 6)
        .frame(height: height)

        if let onTap {
            let button = Button(action: onTap) {
                Group {
                    if phoneGlassCapsule {
                        content
                            .glassControl(.capsule)
                    } else {
                        content
                            .hitArea(.rect)
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isHeader)
            .accessibilityLabel(title)
            .accessibilityHint("Open agent details")

            if phoneGlassCapsule, let conversationID, !conversationID.hasPrefix("new-") {
#if os(iOS)
                button
                    .contentShape(.contextMenuPreview, Capsule())
                    .contextMenu { AgentMenu(id: conversationID) }
#else
                button.contextMenu { AgentMenu(id: conversationID) }
#endif
            } else {
                button
            }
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
