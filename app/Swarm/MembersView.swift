import AgentixCore
import SwiftUI

/// Identity for in-place content crossfades inside the iPhone tabbed right drawer.
private struct PhonePaneFace: Equatable {
    let scope: String
    let shown: Nav.Pane
}

/// iPhone full-width right drawer: Overview plus opened companion tabs on one single 50pt Liquid
/// Glass top bar via the Safari-style numbered tab switcher (`PhoneTrailingGlassCluster` +
/// `PhoneTabSwitcherDropdown`). Opening or switching tabs swaps cleanly in place with a subtle
/// content crossfade (`fadeSwap`), while a horizontal edge swipe always slides the whole right
/// drawer off in one step back to the main chat (preserving the active tab for the next swipe in).
struct MembersView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let current: String
    let open: (String) -> Void

    static let topBarHorizontalPad: CGFloat = 16
    static let topBarTopPad: CGFloat = 0
    static let topBarBottomPad: CGFloat = 6
    static var topBarHeight: CGFloat { PaneSafariBar.circleSize + topBarTopPad + topBarBottomPad }
    static var topBarBlurDepth: CGFloat { topBarHeight + 22 }

    @State private var windowTopInset: CGFloat = WindowTopSafeAreaObserver.initialTopInset
    @State private var agentCard: AgentCardTarget?
    @State private var pendingAgentCardAction: (@MainActor () -> Void)?

    var body: some View {
        let _ = Perf.count("body.MembersView")
        // Read `@Observable` switcher & tab state unconditionally outside `GeometryReader`
        // without short-circuiting `&&` so SwiftUI always tracks toggles reliably.
        let _ = nav.phoneTabSwitcherOpen
        let _ = nav.openPaneTabs(in: scopeID)
        let switcherOpen = nav.isPhoneTabSwitcherVisible(in: scopeID)
        let shown = nav.pane
        GeometryReader { geo in
            let width = geo.size.width
            ZStack(alignment: .top) {
                layer(shown)
                    .frame(width: width, height: geo.size.height)
                    .background(Color.paper.ignoresSafeArea())
                    .allowsHitTesting(!switcherOpen)
                    .accessibilityHidden(switcherOpen)
                    .fadeSwap(
                        PhonePaneFace(scope: scopeID, shown: shown),
                        top: windowTopInset + Self.topBarHeight,
                        enabled: nav.drawer == .swarm
                    )

                if switcherOpen {
                    PhoneTabSwitcherDropdown(
                        scopeID: scopeID,
                        focusID: current.isEmpty ? scopeID : current,
                        shown: shown,
                        containerSize: geo.size
                    )
                    .zIndex(20)
                }
            }
            .animation(reduceMotion ? nil : Motion.surface, value: switcherOpen)
            .frame(width: width, height: geo.size.height, alignment: .top)
            .clipShape(HorizontalBoundsClip())
        }
        .background(Color.paper.ignoresSafeArea())
        .background {
            WindowTopSafeAreaObserver { top in
                if abs(top - windowTopInset) > 0.5 { windowTopInset = top }
            }
        }
        .onChange(of: nav.pane, initial: true) { _, next in
            if case .web(let id) = next { nav.touch(id) }
        }
        .onChange(of: nav.drawer) { _, next in
            if next != .swarm, nav.phoneTabSwitcherOpen {
                nav.phoneTabSwitcherOpen = false
            }
        }
        .onChange(of: scopeID) { oldScope, newScope in
            if SwarmRouting.resolvedSession(oldScope, replacements: model.createdNew) == newScope {
                return
            }
            nav.phoneTabSwitcherOpen = false
            if nav.pane != .members { nav.resetPhonePane(afterSlide: true) }
        }
        .onDisappear {
            if nav.phoneTabSwitcherOpen {
                nav.phoneTabSwitcherOpen = false
            }
        }
        .sheet(item: $agentCard, onDismiss: {
            if let action = pendingAgentCardAction {
                pendingAgentCardAction = nil
                action()
            }
        }) { target in
            AgentCardSheet(id: target.id, initialTab: target.initialTab) { action in
                pendingAgentCardAction = action
            }
            .modifier(PreviewShortcut(nav: nav))
            .environment(model)
            .environment(nav)
        }
    }

    @ViewBuilder
    private func layer(_ page: Nav.Pane) -> some View {
        switch page {
        case .members:
            PaneOverviewView(
                scopeID: scopeID,
                current: current,
                topPadding: Self.topBarHeight + 4,
                onOpenPeer: open
            )
            .overlay(alignment: .top) {
                topBar(overview: true, shown: .members) { PaneTitle(text: "Overview") }
            }
            .overlay(alignment: .bottom) { bottomHomeIndicatorFade }
        case .member(let id):
            PhoneMemberPane(
                conversation: id,
                windowTopInset: windowTopInset
            )
            .overlay(alignment: .top) {
                topBar(shown: .member(id)) { workerTitle(conversationID: id) }
            }
        case .web(let id):
            if let tab = nav.webTabs[id] {
                PhoneWebPage(tab: tab, scopeID: scopeID)
            } else {
                Color.paper
            }
        case .artifact(let relPath, let ownerSID):
            PhoneArtifactPage(
                sessionID: ownerSID ?? nav.artifactSessionID ?? scopeID,
                relPath: relPath,
                scopeID: scopeID,
                windowTopInset: windowTopInset
            )
        case .file(let ref):
            PhoneFilePage(ref: ref, scopeID: scopeID, windowTopInset: windowTopInset)
        case .desktop:
            Color.paper
        }
    }

    /// What Back on a page reveals: the page under it, the Overview, or the chat.
    private var backLabel: String {
        guard nav.phonePopsInDrawer else { return "Back to Chat" }
        return nav.phoneStack.count >= 2 ? "Back" : "Back to Overview"
    }

    private func topBar<Center: View>(overview isOverview: Bool = false, shown: Nav.Pane = .members, @ViewBuilder center: () -> Center) -> some View {
        ZStack(alignment: .top) {
            TopEdgeBlur(depth: Self.topBarBlurDepth)

            ZStack {
                GlassEffectContainer(spacing: 8) {
                    HStack(spacing: 8) {
                        Button {
                            if isOverview { nav.close() } else { nav.phoneBack() }
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                                .foregroundStyle(.primary)
                                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                                .glassControl(.circle)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(isOverview ? "Back to Chat" : backLabel)

                        Spacer(minLength: 0)

                        PhoneTrailingGlassCluster(scopeID: scopeID, shown: shown) { slotWidth in
                            if isOverview {
                                Menu {
                                    PaneOverviewAddMenu.menuContent(nav: nav, scopeID: scopeID)
                                } label: {
                                    Image(systemName: "plus")
                                        .font(.system(size: PaneSafariBar.iconSize, weight: .medium))
                                        .foregroundStyle(Color.primary)
                                        .frame(width: slotWidth, height: PaneSafariBar.circleSize)
                                        .hitArea(.rect)
                                }
                                .modifier(QuietMenu())
                                .accessibilityLabel("Add")
                            } else {
                                Button {
                                    nav.close()
                                } label: {
                                    BarGlyph(kind: .pane, size: PaneSafariBar.glyphSize)
                                        .foregroundStyle(Color.primary)
                                        .frame(width: slotWidth, height: PaneSafariBar.circleSize)
                                        .hitArea(.rect)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Hide Right Pane")
                            }
                        }
                    }
                }

                // Symmetric horizontal clearance matching the 88pt paired trailing capsule so
                // Overview stays strictly centered with zero horizontal shift between 0 and N tabs.
                center()
                    .padding(.horizontal, PhoneTabMetrics.pairedWidth + 8)
            }
            .padding(.horizontal, Self.topBarHorizontalPad)
            .padding(.top, Self.topBarTopPad)
            .padding(.bottom, Self.topBarBottomPad)
            .frame(height: Self.topBarHeight)
        }
    }

    private func workerTitle(conversationID id: String) -> some View {
        let peer = model.peer(for: id, in: scopeID)
        let name = peer?.label ?? model.summary(id).map { plain($0.title) } ?? "Agent"
        return ChatHeader(
            title: name,
            conversationID: id,
            avatarSize: 20,
            height: PaneSafariBar.circleSize,
            fontSize: 15,
            onTap: {
                PlatformApp.resignFirstResponder()
                pendingAgentCardAction = nil
                agentCard = AgentCardTarget(id: id, initialTab: .status)
            }
        )
    }

    private var bottomHomeIndicatorFade: some View {
        LinearGradient(
            colors: [Color.paper.opacity(0), Color.paper.opacity(0.9), Color.paper],
            startPoint: .top,
            endPoint: .bottom
        )
        .frame(height: 34)
        .allowsHitTesting(false)
        .ignoresSafeArea(.container, edges: .bottom)
    }
}

/// Clips only horizontally to `[rect.minX, rect.maxX]` so horizontal transitions never leak
/// sideways while subpages and `TopEdgeBlur` extending into the top/bottom safe areas are never
/// hard-sliced at the status bar or home indicator edge.
private struct HorizontalBoundsClip: Shape {
    func path(in rect: CGRect) -> Path {
        Path(rect.insetBy(dx: 0, dy: -10_000))
    }
}

/// Compact iPhone in-place worker conversation hosted on `nav.paneHost` (strictly isolated from
/// `nav.rootHost`) scrolling cleanly underneath `MembersView.topBar`.
///
/// The chat ignores the top safe area, so its web view starts at the screen's top edge while the
/// top bar sits below the status bar. The web view's own `env(safe-area-inset-top)` can report 0
/// there (measured on build 425), so a fixed `topBarHeight + 6` left the first 62 pt of the
/// transcript, the Earlier messages button with it, under the bar. The clearance is
/// the whole distance from the screen's top to below the bar; `ChatWebHost` subtracts whatever safe
/// area the web view does report, as on the iPad.
private struct PhoneMemberPane: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let conversation: String
    let windowTopInset: CGFloat

    private func applyInsets() {
        nav.paneHost.minTopClearance = Double(windowTopInset + MembersView.topBarHeight + 6)
        nav.paneHost.topInset = 0
    }

    var body: some View {
        ChatView(
            sessionID: conversation,
            sharedHost: nav.paneHost,
            inPane: true
        )
        .onAppear { applyInsets() }
        .onChange(of: conversation) { _, _ in applyInsets() }
        .onChange(of: windowTopInset) { _, _ in applyInsets() }
    }
}
