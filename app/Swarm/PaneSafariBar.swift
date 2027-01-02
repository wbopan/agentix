import AgentixCore
import ObjectiveC.runtime
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import WebKit

// Single-row floating Safari-style top bar for the right pane (iPad and Mac), plus shared
// adaptive capsules reused by iPhone's PhoneWebPage and DesktopCover.
//
// Leading `<` (subpages only, symmetric spacer on Overview) -> Center context capsule ->
// Trailing right-sidebar toggle (pinned at exact coordinates matching SplitDetail's closed toggle).

/// Adaptive variant that inherits colorScheme when `darkSurface == false` (so Light/Dark mode works
/// normally) and forces `.dark` only over Remote Desktop's pure-black canvas.
private struct GlassSurfaceModifier: ViewModifier {
    let darkSurface: Bool

    func body(content: Content) -> some View {
        if darkSurface {
            content.environment(\.colorScheme, .dark)
        } else {
            content
        }
    }
}

/// Circular glass toggle for showing/hiding the right pane. Mounted in `SplitDetail` when the pane
/// is closed and in `PaneSafariBar` when open, at identical top/trailing insets so it never jumps.
struct PaneSidebarToggle: View {
    @Environment(Nav.self) private var nav
    var darkSurface = false
    var statusColor: Color? = nil
    var titlebarInteractive = true

    private var isOpen: Bool {
        nav.split ? nav.showPane : (nav.drawer == .swarm)
    }

    var body: some View {
        Button { nav.togglePane() } label: {
            BarGlyph(kind: .pane, size: PaneSafariBar.glyphSize)
                .foregroundStyle(darkSurface ? Color.white : Color.primary)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle, tint: darkSurface ? Color.darkGlassTint : nil)
                .overlay(alignment: .topTrailing) {
                    if let statusColor {
                        Circle()
                            .fill(statusColor)
                            .frame(width: 8, height: 8)
                            .overlay(Circle().stroke(Color.paper, lineWidth: 1.5))
                            .offset(x: -1, y: 1)
                            .transition(.scale(scale: 0.4).combined(with: .opacity))
                    }
                }
                .animatedSwap(statusColor, animation: Motion.pop)
        }
        .buttonStyle(.plain)
        .contentShape(.circle)
        .padHoverHighlight()
        .modifier(GlassSurfaceModifier(darkSurface: darkSurface))
        .help(isOpen ? "Hide Right Pane" : "Show Right Pane")
        .accessibilityLabel(isOpen ? "Hide Right Pane" : "Show Right Pane")
    }
}

/// Quiet circular glass `+` menu on Overview for opening a blank webpage or Remote Desktop session on demand.
struct PaneOverviewAddMenu: View {
    @Environment(Nav.self) private var nav
    let scopeID: String
    var titlebarInteractive = true

    @MainActor @ViewBuilder
    static func menuContent(nav: Nav, scopeID: String) -> some View {
        Button {
            nav.openWeb(nil, in: scopeID)
        } label: {
            Label("New Web Page", systemImage: "globe")
        }
        if !nav.machines.isEmpty {
            Menu {
                ForEach(nav.machines) { machine in
                    Button {
                        nav.openDesktop(machine.id, in: scopeID)
                    } label: {
                        Label(
                            machine.name,
                            systemImage: machine.isLocal ? "laptopcomputer" : "desktopcomputer"
                        )
                    }
                }
            } label: {
                Label("Remote Desktop", systemImage: "desktopcomputer")
            }
        }
    }

    var body: some View {
        Menu {
            Self.menuContent(nav: nav, scopeID: scopeID)
        } label: {
            Image(systemName: "plus")
                .font(.system(size: PaneSafariBar.iconSize, weight: .medium))
                .foregroundStyle(Color.primary)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle)
        }
        .modifier(QuietMenu())
        .contentShape(.circle)
        .padHoverHighlight()
        .help("Add")
        .accessibilityLabel("Add")
    }
}

/// Grouped `[ + | Right Pane ]` Liquid Glass capsule for Overview's trailing header controls.
struct PaneOverviewTrailingCluster: View {
    @Environment(Nav.self) private var nav
    let scopeID: String

    private var slotWidth: CGFloat {
#if os(macOS)
        PaneSafariBar.circleSize - 2
#else
        PaneSafariBar.circleSize
#endif
    }

    var body: some View {
        HStack(spacing: 0) {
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
            .contentShape(.rect)
            .padHoverHighlight()
            .help("Add")
            .accessibilityLabel("Add")

            Rectangle()
                .fill(Color.cardHairline)
                .frame(width: 0.5, height: PaneSafariBar.circleSize * 0.42)

            Button { nav.togglePane() } label: {
                BarGlyph(kind: .pane, size: PaneSafariBar.glyphSize)
                    .foregroundStyle(Color.primary)
                    .frame(width: slotWidth, height: PaneSafariBar.circleSize)
                    .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .contentShape(.rect)
            .padHoverHighlight()
            .help("Hide Right Pane")
            .accessibilityLabel("Hide Right Pane")
        }
        .padding(.horizontal, 2)
        .frame(height: PaneSafariBar.circleSize)
        .glassControl(.capsule)
    }
}

/// Leading `<` Back-to-Chat glass circle shown when Overview covers the full window width (`over`).
struct PaneOverviewOverlayBackButton: View {
    @Environment(Nav.self) private var nav

    var body: some View {
        Button {
            nav.togglePane()
        } label: {
            Image(systemName: "chevron.left")
                .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                .foregroundStyle(Color.primary)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle)
        }
        .buttonStyle(.plain)
        .help("Back to Chat")
        .accessibilityLabel("Back to Chat")
    }
}

struct PaneSafariBar: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let shown: Nav.Pane
    let desktopSession: DesktopSession
    var fileController: FileViewerController? = nil
    let onArtifactReload: () -> Void
    var onFileReload: () -> Void = {}
    var onOpenAgentDetail: ((String) -> Void)? = nil
    let availableWidth: CGFloat
    var topPadOverride: CGFloat? = nil
    var bottomPadOverride: CGFloat? = nil
    var isFullWidthOverlay: Bool = false
    var titlebarInteractive: Bool = true


    /// `BarGlyph`'s square inside the bar's circle: the same share of it as the iPhone toolbar's
    /// 22 in 44.
    static var glyphSize: CGFloat { circleSize / 2 }

#if os(macOS)
    // Matches macOS 26/27 native NSToolbarPlatterView (36pt controls centered with 8pt top/bottom
    // margins inside the 52pt titlebar/toolbar, aligning 1:1 with the left sidebar toggle and Safari).
    static let circleSize: CGFloat = 36
    static let topPad: CGFloat = 8
    static let bottomPad: CGFloat = 8
    static var horizontalPad: CGFloat { 12 }
    static let iconSize: CGFloat = 15.5
    static let labelSize: CGFloat = 13.5
    static let workerAvatarSize: CGFloat = 18
#else
    static let circleSize: CGFloat = 44
    static let topPad: CGFloat = 8
    static let bottomPad: CGFloat = 6
    static var horizontalPad: CGFloat {
        (Idiom.current == .pad) ? 16 : 12
    }
    static let iconSize: CGFloat = 18.5
    static let labelSize: CGFloat = 15
    static let workerAvatarSize: CGFloat = 20
#endif

    static var barHeight: CGFloat { barHeight(topPad: topPad, bottomPad: bottomPad) }
    static func barHeight(topPad: CGFloat, bottomPad: CGFloat = bottomPad) -> CGFloat {
#if os(macOS)
        circleSize + topPad * 2
#else
        circleSize + topPad + bottomPad
#endif
    }

    private var effectiveTopPad: CGFloat { topPadOverride ?? Self.topPad }
    private var effectiveBottomPad: CGFloat {
#if os(macOS)
        effectiveTopPad
#else
        bottomPadOverride ?? Self.bottomPad
#endif
    }
    private var effectiveBarHeight: CGFloat { Self.barHeight(topPad: effectiveTopPad, bottomPad: effectiveBottomPad) }

    private var isSubpage: Bool { shown != .members }
    private var isDesktop: Bool {
        if case .desktop = shown { return true }
        return false
    }
    private var isWeb: Bool {
        if case .web = shown { return true }
        return false
    }
    /// Content stacked over the peer it was opened from:
    /// the back button returns to that agent and names it.
    private var stackedAgent: Nav.Pane? {
        guard !shown.isAgent, let agent = nav.agentPane, agent != .members else { return nil }
        return agent
    }

    /// Orange on the ⊞ button while the pane shows a subpage and another peer of the conversation
    /// waits on a question. The peer shown here asking needs no pointer elsewhere.
    private var askingDot: Color? {
        guard isSubpage else { return nil }
        let shownID: String?
        if case .member(let id) = shown { shownID = id } else { shownID = nil }
        let asking = model.peers(for: scopeID).contains { p in
            guard let conv = p.session, conv != shownID else { return false }
            return model.agentState(p) == .asking
        }
        return asking ? .orange : nil
    }

    var body: some View {
        let _ = Perf.count("body.PaneSafariBar")
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                if !isSubpage && !isFullWidthOverlay {
                    PaneTitle(text: "Overview")
                        .padding(.leading, 4)
                    Spacer(minLength: 8)
                    overviewTrailingCluster
                } else {
                    leadingSlot
                        .contextMenu {
                            if nav.split {
                                ForEach(nav.paneHistoryChoices(in: scopeID), id: \.index) { choice in
                                    Button(choice.title) {
                                        dismissKeyboard()
                                        nav.selectPaneHistory(in: scopeID, index: choice.index, entry: choice.pane)
                                    }
                                }
                            }
                            if let open = nav.keys.openWindow, let target = nav.detachablePane {
                                Button("Open in New Window") { open(target) }
                            }
                        }
                    centerSlot
                        .frame(maxWidth: .infinity)
                    if !isSubpage && isFullWidthOverlay {
                        overviewTrailingCluster
                    } else if case .member(let id) = shown {
                        memberTrailingCluster(id: id)
                    } else {
                        if case .file = shown, let fileController {
                            FileQuickActionButton(
                                controller: fileController,
                                size: Self.circleSize,
                                iconSize: Self.iconSize,
                                titlebarInteractive: titlebarInteractive
                            )
                        } else if case .web(let id) = shown, let tab = nav.webTabs[id], tab.url != nil {
                            Button {
                                withAnimation(Motion.quick) { tab.capturingRegion.toggle() }
                            } label: {
                                Image(systemName: tab.capturingRegion ? "xmark" : "viewfinder")
                                    .font(.system(size: Self.iconSize, weight: .semibold))
                                    .foregroundStyle(tab.capturingRegion ? Color.accentColor : Color.primary)
                                    .frame(width: Self.circleSize, height: Self.circleSize)
                                    .glassControl(.circle)
                            }
                            .buttonStyle(.plain)
                            .help(tab.capturingRegion ? "Cancel Selection" : "Select Region")
                            .accessibilityLabel(tab.capturingRegion ? "Cancel Selection" : "Select Region")
                        }
                        PaneSidebarToggle(darkSurface: isDesktop, statusColor: askingDot, titlebarInteractive: titlebarInteractive)
                    }
                }
            }
        }
        .padding(.horizontal, Self.horizontalPad)
        .padding(.top, effectiveTopPad)
        .padding(.bottom, effectiveBottomPad)
        .frame(height: effectiveBarHeight)
#if os(iOS)
        .overlay(alignment: .bottom) {
            if !isDesktop {
                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(height: 0.5)
                    .allowsHitTesting(false)
            }
        }
#endif
    }

    private var clusterSlotWidth: CGFloat {
#if os(macOS)
        Self.circleSize - 2
#else
        Self.circleSize
#endif
    }

    /// Grouped `[ + | Right Pane ]` Liquid Glass capsule for Overview's trailing header controls.
    private var overviewTrailingCluster: some View {
        PaneOverviewTrailingCluster(scopeID: scopeID)
    }

    /// Grouped `[ Open in Main | Right Pane ]` Liquid Glass capsule for a peer chat in the right pane.
    private func memberTrailingCluster(id: String) -> some View {
        HStack(spacing: 0) {
            Button {
                dismissKeyboard()
                nav.openInMain(id)
            } label: {
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                    .font(.system(size: Self.iconSize - 1.5, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .frame(width: clusterSlotWidth, height: Self.circleSize)
                    .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .contentShape(.rect)
            .padHoverHighlight()
            .help("Open in Main")
            .accessibilityLabel("Open in Main")
            .contextMenu {
                if let open = nav.keys.openWindow {
                    Button("Open in New Window") { open(WindowLaunch(session: id)) }
                }
            }

            Rectangle()
                .fill(Color.cardHairline)
                .frame(width: 0.5, height: Self.circleSize * 0.42)

            Button { nav.togglePane() } label: {
                BarGlyph(kind: .pane, size: Self.glyphSize)
                    .foregroundStyle(Color.primary)
                    .frame(width: clusterSlotWidth, height: Self.circleSize)
                    .overlay(alignment: .topTrailing) {
                        if let askingDot {
                            Circle()
                                .fill(askingDot)
                                .frame(width: 8, height: 8)
                                .overlay(Circle().stroke(Color.paper, lineWidth: 1.5))
                                .offset(x: -4, y: 5)
                                .transition(.scale(scale: 0.4).combined(with: .opacity))
                        }
                    }
                    .animatedSwap(askingDot, animation: Motion.pop)
                    .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .contentShape(.rect)
            .padHoverHighlight()
            .help("Hide Right Pane")
            .accessibilityLabel("Hide Right Pane")
        }
        .padding(.horizontal, 2)
        .frame(height: Self.circleSize)
        .glassControl(.capsule)
    }

    @ViewBuilder
    private var leadingSlot: some View {
        // Web pages always keep a compact circular `<` so `SafariBarLayout.addressTitleWidth`
        // preserves full address-bar legibility at narrow Mac (380pt) and iPad (380–440pt) widths.
        if !isWeb, let agent = stackedAgent, availableWidth >= 480 {
            Button {
                dismissKeyboard()
                nav.pane = agent
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: Self.iconSize - 1, weight: .semibold))
                    Text(agentName(agent))
                        .font(.system(size: Self.labelSize, weight: .semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(isDesktop ? Color.white : Color.primary)
                .padding(.leading, 10)
                .padding(.trailing, 12)
                .frame(height: Self.circleSize)
                .fixedSize()
                .glassControl(.capsule, tint: isDesktop ? Color.darkGlassTint : nil)
            }
            .buttonStyle(.plain)
            .modifier(GlassSurfaceModifier(darkSurface: isDesktop))
            .help("Back to \(agentName(agent))")
            .accessibilityLabel("Back to \(agentName(agent))")
        } else if !isWeb, isSubpage, stackedAgent == nil, availableWidth >= 380 {
            Button {
                dismissKeyboard()
                nav.pane = .members
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: Self.iconSize - 1, weight: .semibold))
                    Text("Overview")
                        .font(.system(size: Self.labelSize, weight: .semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(isDesktop ? Color.white : Color.primary)
                .padding(.leading, 10)
                .padding(.trailing, 12)
                .frame(height: Self.circleSize)
                .fixedSize()
                .glassControl(.capsule, tint: isDesktop ? Color.darkGlassTint : nil)
            }
            .buttonStyle(.plain)
            .modifier(GlassSurfaceModifier(darkSurface: isDesktop))
            .help("Back to Overview")
            .accessibilityLabel("Back to Overview")
        } else if isSubpage {
            Button {
                dismissKeyboard()
                nav.pane = stackedAgent ?? .members
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: Self.iconSize, weight: .semibold))
                    .foregroundStyle(isDesktop ? Color.white : Color.primary)
                    .frame(width: Self.circleSize, height: Self.circleSize)
                    .glassControl(.circle, tint: isDesktop ? Color.darkGlassTint : nil)
            }
            .buttonStyle(.plain)
            .modifier(GlassSurfaceModifier(darkSurface: isDesktop))
            .help("Back to \(stackedAgent.map(agentName) ?? "Overview")")
            .accessibilityLabel("Back to \(stackedAgent.map(agentName) ?? "Overview")")
        } else if isFullWidthOverlay {
            PaneOverviewOverlayBackButton()
        }
    }

    @ViewBuilder
    private var centerSlot: some View {
        switch shown {
        case .members:
            PaneTitle(text: "Overview")

        case .member(let id):
            workerTitle(conversationID: id)

        case .web(let id):
            if let tab = nav.webTabs[id] {
                let controls = SafariBarLayout.controls(availableWidth: availableWidth, isMac: Idiom.isMac)
                SafariAddressCapsule(
                    tab: tab,
                    scopeID: scopeID,
                    historyInMenu: availableWidth < SafariBarLayout.historyThreshold(isMac: Idiom.isMac),
                    reloadInMenu: controls.reloadInMenu
                )
            } else {
                PaneTitle(text: "Overview")
            }

        case .desktop(let node):
            DesktopDeviceCapsuleMenu(
                node: node,
                session: desktopSession,
                height: Self.circleSize,
                fontSize: Self.labelSize,
                onDisconnect: {
                    desktopSession.disconnect()
                    nav.closeDesktop(node, in: scopeID)
                }
            )

        case .artifact(let relPath, let ownerSID):
            let artSID = ownerSID ?? nav.artifactSessionID ?? nav.active ?? scopeID
            ArtifactCapsuleMenu(
                sessionID: artSID,
                relPath: relPath,
                height: Self.circleSize,
                fontSize: Self.labelSize,
                onSelect: { next in
                    nav.openArtifact(next, in: artSID)
                },
                onReload: onArtifactReload
            )

        case .file(let ref):
            FileCapsule(ref: ref, height: Self.circleSize, fontSize: Self.labelSize,
                        controller: fileController, onReload: onFileReload)
        }
    }

    private func agentName(_ agent: Nav.Pane) -> String {
        guard case .member(let id) = agent else { return "Overview" }
        let name = model.peer(for: id, in: scopeID)?.label
            ?? model.summary(id).map { plain($0.title) }
            ?? "Agent"
        return name.count > 16 ? name.prefix(15) + "…" : name
    }

    private func workerTitle(conversationID id: String) -> some View {
        let peer = model.peer(for: id, in: scopeID)
        let summary = model.summary(id)
        let name = peer?.label ?? summary.map { plain($0.title) } ?? "Agent"
        return ChatHeader(
            title: name,
            conversationID: id,
            avatarSize: Self.workerAvatarSize,
            height: Self.circleSize,
            fontSize: Self.labelSize,
            glassCapsule: true,
            onTap: onOpenAgentDetail.map { open in { open(id) } }
        )
    }
}

// MARK: - Safari Smart Address Capsule

/// Safari-style capsule showing centered globe/lock + page title/host (with back/forward/reload/menu
/// and a 2 pt loading bar) that switches in-place to an editable URL TextField when tapped.
struct SafariAddressCapsule: View {
    @Environment(Nav.self) private var nav
    let tab: WebTab
    let scopeID: String?
    /// Compact mode (iPhone PhoneWebPage) omits inline back/forward/more since iPhone's bottom bar carries them.
    var compact = false
    /// Preserve the address field and page menu in a narrow Mac/iPad toolbar.
    var historyInMenu = false
    /// Also fold Reload/Stop into the page menu on ultra-narrow iPad panes (`< 360 pt`).
    var reloadInMenu = false
    var onClose: (() -> Void)? = nil
    var onEditingChange: ((Bool) -> Void)? = nil

    @State private var editing = false
    @State private var draft = ""
    @FocusState private var focused: Bool

#if os(macOS)
    private let height: CGFloat = PaneSafariBar.circleSize
    private let fontSize: CGFloat = 13
    private let miniButtonSize: CGFloat = 26
    private let miniIconSize: CGFloat = 13.5
#else
    private let height: CGFloat = 44
    private let fontSize: CGFloat = 15
    private let miniButtonSize: CGFloat = 32
    private let miniIconSize: CGFloat = 16
#endif

    private var isHTTPS: Bool { tab.url?.scheme?.lowercased() == "https" }

    var body: some View {
        let page = tab.page
        let canBack = !page.backForwardList.backList.isEmpty
        let canForward = !page.backForwardList.forwardList.isEmpty

        HStack(spacing: 2) {
            if editing {
                TextField("Search or enter website name", text: $draft)
                    .textFieldStyle(.plain)
                    .font(.system(size: fontSize))
                    .foregroundStyle(.primary)
                    .urlKeyboard()
                    .noAutocapitalization()
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .focused($focused)
                    .padding(.leading, 8)
                    .onSubmit { commit() }
                    .onKeyPress(.escape) {
                        cancelEditing()
                        return .handled
                    }
                if !draft.isEmpty {
                    miniButton("xmark.circle.fill", label: "Clear Address", enabled: true) {
                        draft = ""
                    }
                } else {
                    miniButton("xmark", label: "Cancel", enabled: true) {
                        cancelEditing()
                    }
                }
            } else {
                if !compact && !historyInMenu {
                    HStack(spacing: 0) {
                        miniButton("chevron.left", label: "Back", enabled: canBack) {
                            if let item = page.backForwardList.backList.last { page.load(item) }
                        }
                        miniButton("chevron.right", label: "Forward", enabled: canForward) {
                            if let item = page.backForwardList.forwardList.first { page.load(item) }
                        }
                    }
                }
                Button { beginEditing() } label: {
                    HStack(spacing: 5) {
                        Image(systemName: isHTTPS ? "lock.fill" : "globe")
                            .font(.system(size: fontSize - 1, weight: .medium))
                            .foregroundStyle(Color.ink2)
                        Text(tab.url == nil ? "Search or enter website name" : tab.name)
                            .font(.system(size: fontSize, weight: .medium))
                            .foregroundStyle(tab.url == nil ? Color.ink2 : Color.primary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, 4)
                    .hitArea(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Address, \(tab.name)")

                HStack(spacing: 0) {
                    if !reloadInMenu || compact {
                        miniButton(
                            page.isLoading ? "xmark" : "arrow.clockwise",
                            label: page.isLoading ? "Stop" : "Reload",
                            enabled: tab.url != nil
                        ) {
                            if page.isLoading { page.stopLoading() } else { page.reload() }
                        }
                    }
                    if !compact {
                        Menu {
                            if historyInMenu {
                                Button("Back", systemImage: "chevron.left") {
                                    if let item = page.backForwardList.backList.last { page.load(item) }
                                }
                                .disabled(!canBack)
                                Button("Forward", systemImage: "chevron.right") {
                                    if let item = page.backForwardList.forwardList.first { page.load(item) }
                                }
                                .disabled(!canForward)
                                if reloadInMenu, tab.url != nil {
                                    Button(page.isLoading ? "Stop" : "Reload", systemImage: page.isLoading ? "xmark" : "arrow.clockwise") {
                                        if page.isLoading { page.stopLoading() } else { page.reload() }
                                    }
                                }
                                Divider()
                            }
                            if let url = tab.url {
                                Button {
                                    if let open = tab.browserURL { PlatformApp.open(open) }
                                } label: {
                                    Label("Open in Browser", systemImage: "arrow.up.right.square")
                                }
                                Button {
                                    Pasteboard.copy(url)
                                } label: {
                                    Label("Copy Link", systemImage: "link")
                                }
                                if url.isFileURL, ["html", "htm", "svg"].contains(url.pathExtension.lowercased()) {
                                    Button {
                                        nav.openFile(FileRef(path: url.path, machine: tab.node, forceSource: true), in: scopeID)
                                    } label: {
                                        Label("View Source", systemImage: "chevron.left.forwardslash.chevron.right")
                                    }
                                }
                                Divider()
                            }
                            Button(role: .destructive) {
                                if let onClose {
                                    onClose()
                                } else if let scopeID {
                                    nav.closeTab(.web(tab.id), in: scopeID)
                                }
                            } label: {
                                Label("Close Webpage", systemImage: "xmark")
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(.system(size: miniIconSize, weight: .medium))
                                .foregroundStyle(Color.ink2)
                                .frame(width: miniButtonSize, height: miniButtonSize)
                                .hitArea(.circle)
                        }
                        .modifier(QuietMenu())
                        .help("Page Actions")
                        .accessibilityLabel("Page Actions")
                    }
                }
            }
        }
        .padding(.horizontal, 6)
        .frame(maxWidth: .infinity)
        .frame(height: height)
        .glassControl(.capsule)
        .overlay {
            if editing {
                Capsule()
                    .strokeBorder(Color.accentColor, lineWidth: 1.5)
                    .allowsHitTesting(false)
            }
        }
        .overlay(alignment: .bottom) {
            if !editing, tab.url != nil, page.isLoading {
                GeometryReader { geo in
                    Capsule()
                        .fill(Color.accentColor)
                        .frame(width: max(12, geo.size.width * max(0.08, page.estimatedProgress)), height: 2)
                }
                .frame(height: 2)
                .padding(.horizontal, 12)
                .allowsHitTesting(false)
            }
        }
        .onChange(of: tab.id) { _, _ in
            draft = tab.address
            if tab.url == nil {
                editing = true
                focused = true
            } else {
                editing = false
                focused = false
            }
        }
        .onChange(of: tab.url, initial: true) { _, _ in
            if !editing { draft = tab.address }
        }
        .onChange(of: focused) { _, isFocused in
            if !isFocused, editing {
                editing = false
                draft = tab.address
            }
        }
        .onAppear {
            draft = tab.address
            if tab.url == nil {
                editing = true
                focused = true
            }
        }
        .onChange(of: editing, initial: true) { _, isEditing in
            onEditingChange?(isEditing)
        }
        .onChange(of: nav.keys.focusWebAddress) { _, _ in
            if editing {
                focused = true
            } else {
                beginEditing()
            }
        }
    }

    private func beginEditing() {
        draft = tab.address
        editing = true
        focused = true
    }

    private func cancelEditing() {
        editing = false
        focused = false
        draft = tab.address
    }

    private func commit() {
        guard let url = WebTab.address(draft) else {
            cancelEditing()
            return
        }
        nav.navigateWebTab(tab, to: url, in: scopeID)
        editing = false
        focused = false
    }

    private func miniButton(_ symbol: String, label: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: miniIconSize, weight: .medium))
                .foregroundStyle(enabled ? Color.ink2 : Color(.quaternaryLabel))
                .frame(width: miniButtonSize, height: miniButtonSize)
                .hitArea(.circle)
        }
        .buttonStyle(.plain)
        .contentShape(.circle)
        .padHoverHighlight()
        .disabled(!enabled)
        .help(label.localized)
        .accessibilityLabel(label.localized)
    }
}


/// The title of a pane page that has no menu (Overview): plain text in the bar's row.
struct PaneTitle: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: PaneSafariBar.labelSize + 0.5, weight: .semibold))
            .foregroundStyle(.primary)
            .lineLimit(1)
    }
}
