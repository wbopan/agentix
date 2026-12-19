import AgentixCore
import SwiftUI

/// A conversation's header: one quiet plain label in the toolbar's row (the bar's principal item
/// on iPhone and iPad, laid over the titlebar on the Mac, and reused for worker titles in the
/// right pane). No glass capsule, chevron or menu — `AgentMenu` lives on the agent's avatar
/// (short tap on `.live-avatar`, sidebar rows, Overview cards). It hugs the name
/// and shrinks (the name truncating) to the width its parent offers; connection trouble shows as
/// a pill above the composer, never in here.
struct ChatHeader: View {
    let title: String

#if targetEnvironment(macCatalyst)
    static let height: CGFloat = 32
    /// From the top of the title row to the bottom of the toolbar (the top of the safe area).
    static let lift: CGFloat = 42
    static let sideInset: CGFloat = 64
    static let nameSize: CGFloat = 13
#else
    static let height: CGFloat = 44
    static let nameSize: CGFloat = 15
#endif

    /// The pane's worker titles pass their bar's sizes; the chat's header uses the defaults.
    var height: CGFloat = Self.height
    var fontSize: CGFloat? = nil

    var body: some View {
        let _ = Perf.count("body.ChatHeader")
        let size = fontSize ?? Self.nameSize
        Text(title)
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(.primary)
            .lineLimit(1)
            .truncationMode(.tail)
            .padding(.horizontal, 8)
            .frame(height: height)
            .allowsHitTesting(false)
            .accessibilityAddTraits(.isHeader)
            .accessibilityLabel(title)
    }
}

/// The soft top edge behind the floating headers (main column and right pane): blur that fades
/// out downwards, under a paper wash that fades faster, so text passing under the header
/// softens instead of running into the title. Laid out with its bottom where the effect ends;
/// it reaches up to the window's top edge.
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
                    Rectangle().fill(.ultraThinMaterial) // design-lint: allow (top-edge blur, not a control)
                        .mask(LinearGradient(stops: [
                            .init(color: .black, location: 0),
                            .init(color: .black, location: 0.45),
                            .init(color: .clear, location: 1),
                        ], startPoint: .top, endPoint: .bottom))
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
