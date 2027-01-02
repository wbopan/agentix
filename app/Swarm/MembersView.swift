import AgentixCore
import SwiftUI

/// iPhone full-width right drawer: hierarchical Overview + `<` Back spatial push stack on one
/// single 50pt Liquid Glass top bar. Opening a subpage slides it in from the trailing edge while
/// the underneath page parallaxes left; tapping `<` or dragging from the leading edge slides it
/// back out with real edge depth.
struct MembersView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
    @State private var popDragOffset: CGFloat = 0
    @State private var isDraggingPop = false
    @State private var popDetentArmed = false
    @State private var popCommitSeq = 0

    private static let parallaxRatio: CGFloat = 0.28

    var body: some View {
        let _ = Perf.count("body.MembersView")
        let shown = nav.pane
        let isSubpage = shown != .members
        let canPopInDrawer = isSubpage && nav.phonePopsInDrawer
        let underPage: Nav.Pane? = canPopInDrawer ? (nav.phoneDrawer.pageUnderTop ?? .members) : nil
        let showLiveUnderSubpage: Bool = {
            guard let underPage, underPage != .members else { return false }
            return !underPage.sharesSingletonWebHost(with: shown)
        }()
        GeometryReader { geo in
            let width = geo.size.width
            let popProgress: CGFloat = width > 1 ? max(0, min(1, popDragOffset / width)) : 0
            let underShift: CGFloat = reduceMotion ? 0 : -width * Self.parallaxRatio * (1 - popProgress)
            let edgeStrength: CGFloat = isDraggingPop ? min(1, (1 - popProgress) * 3) : 1

            ZStack(alignment: .topLeading) {
                // Keep Overview mounted as the root layer whenever it sits in the stack so pushing
                // and popping subpages preserves Overview's scroll offset and parallaxes cleanly.
                if !nav.phoneStackOverChat || !isSubpage {
                    layer(.members)
                        .frame(width: width, height: geo.size.height)
                        .background(Color.paper.ignoresSafeArea())
                        .offset(x: isSubpage ? (underPage == .members ? underShift : (reduceMotion ? 0 : -width * Self.parallaxRatio)) : 0)
                        .opacity(!isSubpage || underPage == .members ? 1 : 0)
                        .allowsHitTesting(!isSubpage && !isDraggingPop)
                        .accessibilityHidden(isSubpage)
                }

                if showLiveUnderSubpage, let underPage {
                    layer(underPage)
                        .frame(width: width, height: geo.size.height)
                        .background(Color.paper.ignoresSafeArea())
                        .offset(x: underShift)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                } else if let underPage, underPage != .members,
                          let snapshot = nav.phoneUnderSnapshots[underPage] {
                    Image(platformImage: snapshot)
                        .resizable()
                        .scaledToFill()
                        .frame(width: width, height: geo.size.height)
                        .offset(x: underShift)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }

                if isSubpage {
                    layer(shown)
                        .frame(width: width, height: geo.size.height)
                        .background(Color.paper.ignoresSafeArea())
                        .overlay(alignment: .leading) {
                            if !reduceMotion {
                                Depth.edge.opacity(edgeStrength)
                                    .frame(width: Depth.edgeWidth)
                                    .offset(x: -Depth.edgeWidth)
                                    .allowsHitTesting(false)
                            }
                        }
                        .background {
                            if !reduceMotion {
                                Rectangle()
                                    .fill(Color.paper)
                                    .depthShadow(edgeStrength, toward: .leading)
                            }
                        }
                        .offset(x: max(0, popDragOffset))
                        .allowsHitTesting(!isDraggingPop)
                        .id(shown)
                        .transition(subpageTransition(width: width))
                        .zIndex(1)
                }
            }
            .frame(width: width, height: geo.size.height, alignment: .top)
            .clipShape(HorizontalBoundsClip())
            .drawerPan(
                DrawerPanGesture(
                    mode: .trailingOverlay(isOpen: true, canOpen: false, closeMaxX: Space.edgeSwipe),
                    enabled: nav.drawer == .swarm && canPopInDrawer,
                    onBegin: {
                        popCommitSeq &+= 1
                        nav.beginDrawerDrag()
                        isDraggingPop = true
                        popDetentArmed = false
                        Haptics.prepareGesture()
                        dismissKeyboard()
                    },
                    onChange: { tx in
                        let clamped = max(0, min(width, tx))
                        popDragOffset = clamped
                        let progress = DrawerDetentPolicy.directionalProgress(
                            translationX: clamped,
                            activeWidth: width,
                            expectsPositive: true
                        )
                        let step = DrawerDetentPolicy.step(progress: progress, wasArmed: popDetentArmed)
                        popDetentArmed = step.armed
                        if step.fireHaptic { Haptics.threshold() }
                    },
                    onEnd: { tx, vx in
                        nav.endDrawerDrag()
                        isDraggingPop = false
                        let wasArmed = popDetentArmed
                        popDetentArmed = false
                        let passed = tx > width * 0.22 || (tx > 24 && vx > 420)
                        let committed = passed && vx >= -100
                        if DrawerDetentPolicy.shouldFireOnCommit(committed: committed, wasArmed: wasArmed) {
                            Haptics.threshold()
                        }
                        if committed {
                            popCommitSeq &+= 1
                            let seq = popCommitSeq
                            let expectedPane = shown
                            let expectedScope = nav.active
                            if reduceMotion {
                                var quiet = Transaction()
                                quiet.disablesAnimations = true
                                withTransaction(quiet) {
                                    popDragOffset = 0
                                    nav.finishPhonePop(animated: false)
                                }
                            } else {
                                withAnimation(Nav.slide) {
                                    popDragOffset = width
                                } completion: {
                                    guard popCommitSeq == seq else { return }
                                    var quiet = Transaction()
                                    quiet.disablesAnimations = true
                                    withTransaction(quiet) {
                                        if nav.drawer == .swarm,
                                           nav.active == expectedScope,
                                           nav.pane == expectedPane,
                                           nav.phoneStack.last == expectedPane {
                                            nav.finishPhonePop(animated: false)
                                        }
                                        popDragOffset = 0
                                    }
                                }
                            }
                        } else {
                            withAnimation(reduceMotion ? nil : Nav.slide) {
                                popDragOffset = 0
                            }
                        }
                    },
                    onCancel: {
                        nav.endDrawerDrag()
                        isDraggingPop = false
                        popDetentArmed = false
                        withAnimation(reduceMotion ? nil : Nav.slide) {
                            popDragOffset = 0
                        }
                    }
                )
            )
        }
        .background(Color.paper.ignoresSafeArea())
        .background {
            WindowTopSafeAreaObserver { top in
                if abs(top - windowTopInset) > 0.5 { windowTopInset = top }
            }
        }
        .onChange(of: nav.pane, initial: true) { _, next in
            if case .web(let id) = next { nav.touch(id) }
            popCommitSeq &+= 1
            if !isDraggingPop && popDragOffset != 0 {
                var quiet = Transaction()
                quiet.disablesAnimations = true
                withTransaction(quiet) { popDragOffset = 0 }
            }
        }
        .onChange(of: nav.drawer) { _, drawer in
            if drawer != .swarm {
                popCommitSeq &+= 1
                isDraggingPop = false
                popDetentArmed = false
                var quiet = Transaction()
                quiet.disablesAnimations = true
                withTransaction(quiet) { popDragOffset = 0 }
            }
        }
        .onChange(of: scopeID) { oldScope, newScope in
            if SwarmRouting.resolvedSession(oldScope, replacements: model.createdNew) == newScope {
                return
            }
            popCommitSeq &+= 1
            isDraggingPop = false
            popDetentArmed = false
            var quiet = Transaction()
            quiet.disablesAnimations = true
            withTransaction(quiet) { popDragOffset = 0 }
            if nav.pane != .members { nav.resetPhonePane(afterSlide: true) }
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

    private func subpageTransition(width: CGFloat) -> AnyTransition {
        if reduceMotion { return .opacity }
        switch nav.phoneTransition {
        case .push:
            return .asymmetric(
                insertion: .move(edge: .trailing),
                removal: .offset(x: -width * Self.parallaxRatio)
            )
        case .pop:
            return .asymmetric(
                insertion: .offset(x: -width * Self.parallaxRatio),
                removal: .move(edge: .trailing)
            )
        case .none:
            return .identity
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

    /// What Back on a subpage reveals: the page under it or the Overview (never deadlocking on Chat).
    private var backLabel: String {
        nav.phoneStack.count >= 2 ? "Back" : "Back to Overview"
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
                                .accessibilityHidden(true)
                                .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                                .foregroundStyle(.primary)
                                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                                .glassControl(.circle)
                                .contentShape(.interaction, Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(isOverview ? "Back to Chat" : backLabel)

                        Spacer(minLength: 0)

                        if isOverview {
                            PaneOverviewAddMenu(scopeID: scopeID)
                        } else {
                            Button {
                                nav.close()
                            } label: {
                                BarGlyph(kind: .pane, size: PaneSafariBar.glyphSize)
                                    .foregroundStyle(Color.primary)
                                    .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                                    .glassControl(.circle)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Hide Right Pane")
                        }
                    }
                }

                // Symmetric horizontal clearance matching the leading/trailing 44pt glass circles.
                center()
                    .padding(.horizontal, PaneSafariBar.circleSize + 8)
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
