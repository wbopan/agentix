import AgentixCore
import ObjectiveC.runtime
import SwiftUI
import UIKit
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
        .modifier(GlassSurfaceModifier(darkSurface: darkSurface))
        .macBarAction(active: titlebarInteractive, help: isOpen ? "Hide Right Pane" : "Show Right Pane") {
            nav.togglePane()
        }
        .macTitlebarInteractive(active: titlebarInteractive)
        .help(isOpen ? "Hide Right Pane" : "Show Right Pane")
        .accessibilityLabel(isOpen ? "Hide Right Pane" : "Show Right Pane")
    }
}

/// Quiet circular glass `+` menu on Overview for opening a blank webpage or Remote Desktop session on demand.
struct PaneOverviewAddMenu: View {
    @Environment(Nav.self) private var nav
    let scopeID: String
    var titlebarInteractive = true

    var body: some View {
        Menu {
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
        } label: {
            Image(systemName: "plus")
                .font(.system(size: PaneSafariBar.iconSize, weight: .medium))
                .foregroundStyle(Color.primary)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle)
        }
        .modifier(QuietMenu())
        .macTitlebarInteractive(active: titlebarInteractive)
        .help("Add")
        .accessibilityLabel("Add")
    }
}

struct PaneSafariBar: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let shown: Nav.Pane
    var column: PaneColumn = .single
    let desktopSession: DesktopSession
    var fileController: FileViewerController? = nil
    let onArtifactReload: () -> Void
    var onFileReload: () -> Void = {}
    var topPadOverride: CGFloat? = nil
    var isFullWidthOverlay: Bool = false
    var leadingClearance: CGFloat = 0
    var titlebarInteractive: Bool = true


    /// `BarGlyph`'s square inside the bar's circle: the same share of it as the iPhone toolbar's
    /// 22 in 44.
    static var glyphSize: CGFloat { circleSize / 2 }

#if targetEnvironment(macCatalyst)
    static let circleSize: CGFloat = 32
    static let topPad: CGFloat = 10
    static let bottomPad: CGFloat = 10
    static var horizontalPad: CGFloat { 12 }
    static let iconSize: CGFloat = 14.5
    static let labelSize: CGFloat = 13
#else
    static let circleSize: CGFloat = 44
    static let topPad: CGFloat = 8
    static let bottomPad: CGFloat = 6
    static var horizontalPad: CGFloat {
        UIDevice.current.userInterfaceIdiom == .pad ? 16 : 12
    }
    static let iconSize: CGFloat = 18.5
    static let labelSize: CGFloat = 15
#endif

    static var barHeight: CGFloat { barHeight(topPad: topPad) }
    static func barHeight(topPad: CGFloat) -> CGFloat {
#if targetEnvironment(macCatalyst)
        circleSize + topPad * 2
#else
        circleSize + topPad + bottomPad
#endif
    }

    private var effectiveTopPad: CGFloat { topPadOverride ?? Self.topPad }
    private var effectiveBottomPad: CGFloat {
#if targetEnvironment(macCatalyst)
        effectiveTopPad
#else
        Self.bottomPad
#endif
    }
    private var effectiveBarHeight: CGFloat { Self.barHeight(topPad: effectiveTopPad) }

    private var isSubpage: Bool { shown != .members }
    private var isDesktop: Bool {
        if case .desktop = shown { return true }
        return false
    }
    /// Content stacked over the worker or Board it was opened from (no room for three columns):
    /// the back button returns to that agent and names it.
    private var stackedAgent: Nav.Pane? {
        guard column == .single, !shown.isAgent, let agent = nav.agentPane, agent != .members else { return nil }
        return agent
    }

    /// Orange on the ⊞ button while the pane shows a subpage and another peer of the conversation
    /// waits on a question. The peer shown here asking needs no pointer elsewhere.
    private var askingDot: Color? {
        guard isSubpage else { return nil }
        var shownIDs: Set<String> = []
        for pane in [shown, nav.agentPane].compactMap({ $0 }) {
            if case .member(let id) = pane { shownIDs.insert(id) }
        }
        let asking = model.peers(for: scopeID).contains { p in
            guard let conv = p.session, !shownIDs.contains(conv) else { return false }
            return model.agentState(p) == .asking
        }
        return asking ? .orange : nil
    }

    var body: some View {
        let _ = Perf.count("body.PaneSafariBar")
        HStack(spacing: 8) {
            leadingSlot
            centerSlot
                .frame(maxWidth: .infinity)
            if !isSubpage && isFullWidthOverlay {
                PaneOverviewAddMenu(scopeID: scopeID, titlebarInteractive: titlebarInteractive)
            }
            if case .file = shown, let fileController {
                FileQuickActionButton(
                    controller: fileController,
                    size: Self.circleSize,
                    iconSize: Self.iconSize,
                    titlebarInteractive: titlebarInteractive
                )
            }
            if column != .agent {
                PaneSidebarToggle(darkSurface: isDesktop, statusColor: askingDot, titlebarInteractive: titlebarInteractive)
            }
        }
        .padding(.leading, Self.horizontalPad + leadingClearance)
        .padding(.trailing, Self.horizontalPad)
        .padding(.top, effectiveTopPad)
        .padding(.bottom, effectiveBottomPad)
        .frame(height: effectiveBarHeight)
    }

    @ViewBuilder
    private var leadingSlot: some View {
        if column == .content {
            Button {
                dismissKeyboard()
                nav.closeContent()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: Self.iconSize - 1, weight: .semibold))
                    .foregroundStyle(isDesktop ? Color.white : Color.primary)
                    .frame(width: Self.circleSize, height: Self.circleSize)
                    .glassControl(.circle, tint: isDesktop ? Color.darkGlassTint : nil)
            }
            .buttonStyle(.plain)
            .modifier(GlassSurfaceModifier(darkSurface: isDesktop))
            .macBarAction(active: titlebarInteractive, help: "Close") {
                dismissKeyboard()
                nav.closeContent()
            }
            .macTitlebarInteractive(active: titlebarInteractive)
            .help("Close")
            .accessibilityLabel("Close")
        } else if let agent = stackedAgent {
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
            .macBarAction(active: titlebarInteractive) {
                dismissKeyboard()
                nav.pane = agent
            }
            .macTitlebarInteractive(active: titlebarInteractive)
            .accessibilityLabel("Back to \(agentName(agent))")
        } else if isSubpage {
            Button {
                dismissKeyboard()
                if column == .agent { nav.agentPane = .members } else { nav.pane = .members }
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: Self.iconSize, weight: .semibold))
                    .foregroundStyle(isDesktop ? Color.white : Color.primary)
                    .frame(width: Self.circleSize, height: Self.circleSize)
                    .glassControl(.circle, tint: isDesktop ? Color.darkGlassTint : nil)
            }
            .buttonStyle(.plain)
            .modifier(GlassSurfaceModifier(darkSurface: isDesktop))
            .macBarAction(active: titlebarInteractive, help: "Overview") {
                dismissKeyboard()
                if column == .agent { nav.agentPane = .members } else { nav.pane = .members }
            }
            .macTitlebarInteractive(active: titlebarInteractive)
            .help("Overview")
            .accessibilityLabel("Back to Overview")
        } else if isFullWidthOverlay {
            Button {
                nav.togglePane()
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: Self.iconSize, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .frame(width: Self.circleSize, height: Self.circleSize)
                    .glassControl(.circle)
            }
            .buttonStyle(.plain)
            .macBarAction(active: titlebarInteractive, help: "Back to Chat") {
                nav.togglePane()
            }
            .macTitlebarInteractive(active: titlebarInteractive)
            .help("Back to Chat")
            .accessibilityLabel("Back to Chat")
        } else {
            PaneOverviewAddMenu(scopeID: scopeID, titlebarInteractive: titlebarInteractive)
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
                SafariAddressCapsule(tab: tab, scopeID: scopeID, compact: false)
                    .macTitlebarInteractive(active: titlebarInteractive)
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
            .macTitlebarInteractive(active: titlebarInteractive)

        case .artifact(let relPath):
            ArtifactCapsuleMenu(
                sessionID: nav.artifactSessionID ?? nav.active ?? scopeID,
                relPath: relPath,
                height: Self.circleSize,
                fontSize: Self.labelSize,
                onSelect: { next in nav.pane = .artifact(next) },
                onReload: onArtifactReload
            )
            .macTitlebarInteractive(active: titlebarInteractive)

        case .file(let ref):
            FileCapsule(ref: ref, height: Self.circleSize, fontSize: Self.labelSize,
                        controller: fileController, onReload: onFileReload)
                .macTitlebarInteractive(active: titlebarInteractive)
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
        return ChatHeader(title: name, height: Self.circleSize, fontSize: Self.labelSize)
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
    var onClose: (() -> Void)? = nil

    @State private var editing = false
    @State private var draft = ""
    @FocusState private var focused: Bool

#if targetEnvironment(macCatalyst)
    private let height: CGFloat = 32
    private let fontSize: CGFloat = 12.5
    private let miniButtonSize: CGFloat = 24
    private let miniIconSize: CGFloat = 13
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
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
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
                if !compact {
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
                .macBarAction(active: !editing) { beginEditing() }
                .accessibilityLabel("Address, \(tab.name)")

                HStack(spacing: 0) {
                    miniButton(
                        page.isLoading ? "xmark" : "arrow.clockwise",
                        label: page.isLoading ? "Stop" : "Reload",
                        enabled: tab.url != nil
                    ) {
                        if page.isLoading { page.stopLoading() } else { page.reload() }
                    }
                    if !compact {
                        Menu {
                            if let url = tab.url {
                                Button {
                                    if let open = tab.browserURL { UIApplication.shared.open(open) }
                                } label: {
                                    Label("Open in Browser", systemImage: "arrow.up.right.square")
                                }
                                Button {
                                    UIPasteboard.general.url = url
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
        tab.open(url)
        nav.saveTabs()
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
        .disabled(!enabled)
        .macBarAction(active: enabled, help: label, action: action)
        .help(label)
        .accessibilityLabel(label)
    }
}

// MARK: - Mac Catalyst Titlebar Hit-Test Pass-Through & Native Bar Controls

extension View {
    /// Marks a control inside the right pane's top bar as interactive within the Mac Catalyst
    /// window titlebar band (`0..52pt`) so AppKit's `NSTitlebarContainerView` lets clicks, hovers,
    /// context menus, and text focus pass straight through to UIKit/SwiftUI while empty bar space
    /// keeps native window dragging and double-click zoom.
    @ViewBuilder
    func macTitlebarInteractive(active: Bool = true) -> some View {
#if targetEnvironment(macCatalyst)
        background {
            MacTitlebarHitAnchor(active: active)
        }
#else
        self
#endif
    }

    /// Mounts a native UIKit `UIControl` hit overlay above SwiftUI's `HostingView` on Mac Catalyst
    /// so every pixel of a top-bar button (over `WKWebView`, `ScrollView`, `WebView`, or Remote
    /// Desktop) responds on the first click instead of falling through SwiftUI's display-list
    /// hit-tester to the content underneath. No-op on iOS and iPadOS.
    @ViewBuilder
    func macBarAction(
        active: Bool = true,
        help: String? = nil,
        allowSecondaryPassthrough: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
#if targetEnvironment(macCatalyst)
        background {
            MacBarHitOverlay(
                active: active,
                help: help,
                allowSecondaryPassthrough: allowSecondaryPassthrough,
                action: action
            )
        }
#else
        self
#endif
    }
}

#if targetEnvironment(macCatalyst)
private struct MacBarHitOverlay: UIViewRepresentable {
    let active: Bool
    let help: String?
    let allowSecondaryPassthrough: Bool
    let action: () -> Void

    func makeUIView(context: Context) -> MacBarHitAnchorView {
        let anchor = MacBarHitAnchorView()
        anchor.onLayout = { [weak coordinator = context.coordinator, weak anchor] in
            guard let coordinator, let anchor else { return }
            coordinator.sync(from: anchor)
        }
        context.coordinator.configure(
            active: active,
            help: help,
            allowSecondaryPassthrough: allowSecondaryPassthrough,
            action: action
        )
        return anchor
    }

    func updateUIView(_ uiView: MacBarHitAnchorView, context: Context) {
        context.coordinator.configure(
            active: active,
            help: help,
            allowSecondaryPassthrough: allowSecondaryPassthrough,
            action: action
        )
        context.coordinator.sync(from: uiView)
        DispatchQueue.main.async { [weak coordinator = context.coordinator, weak uiView] in
            guard let coordinator, let uiView else { return }
            coordinator.sync(from: uiView)
        }
    }

    static func dismantleUIView(_ uiView: MacBarHitAnchorView, coordinator: Coordinator) {
        uiView.onLayout = nil
        coordinator.teardown()
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor
    final class Coordinator: NSObject {
        let control = MacBarHitControl()
        weak var anchor: MacBarHitAnchorView?
        private var isActive = true
        private var tornDown = false

        override init() {
            super.init()
            MacBarHitRegistry.shared.register(self)
        }

        func configure(
            active: Bool,
            help: String?,
            allowSecondaryPassthrough: Bool,
            action: @escaping () -> Void
        ) {
            isActive = active
            control.onAction = action
            control.allowSecondaryPassthrough = allowSecondaryPassthrough
            control.setToolTip(help)
        }

        func sync(from anchor: MacBarHitAnchorView) {
            self.anchor = anchor
            syncCurrent()
        }

        func syncCurrent() {
            guard !tornDown, isActive, let anchor, let window = anchor.window,
                  anchor.bounds.width > 0, anchor.bounds.height > 0,
                  MacTitlebarHitRegistry.isVisibleHierarchy(anchor, upTo: window) else {
                control.isHidden = true
                if tornDown { control.removeFromSuperview() }
                return
            }
            if let parent = Self.overlayParent(for: anchor) {
                if control.superview !== parent {
                    control.removeFromSuperview()
                    parent.addSubview(control)
                } else if let controlIdx = parent.subviews.firstIndex(where: { $0 === control }),
                          let hostIdx = parent.subviews.lastIndex(where: { String(describing: type(of: $0)).contains("HostingView") }),
                          controlIdx < hostIdx {
                    parent.bringSubviewToFront(control)
                }
                let rect = anchor.convert(anchor.bounds, to: parent)
                if rect.width > 0, rect.height > 0, rect.intersects(parent.bounds) {
                    if control.frame != rect { control.frame = rect }
                    control.isHidden = false
                } else {
                    control.isHidden = true
                }
            } else {
                // Fallback when HostingView sits directly on UIWindow: stay inside anchor so it
                // never floats above presented sheets.
                anchor.isUserInteractionEnabled = true
                if control.superview !== anchor {
                    control.removeFromSuperview()
                    anchor.addSubview(control)
                }
                if control.frame != anchor.bounds { control.frame = anchor.bounds }
                control.isHidden = false
            }
        }

        func teardown() {
            tornDown = true
            MacBarHitRegistry.shared.unregister(self)
            control.onAction = nil
            control.removeFromSuperview()
        }

        /// Container immediately above SwiftUI's `HostingView` (e.g. `UIViewControllerWrapperView`),
        /// never `UIWindow`, so hit-testing bypasses SwiftUI while staying below presented sheets.
        private static func overlayParent(for anchor: UIView) -> UIView? {
            var cur: UIView? = anchor.superview
            var passedHosting = false
            while let v = cur {
                let name = String(describing: type(of: v))
                if name.contains("HostingView") {
                    passedHosting = true
                    cur = v.superview
                    continue
                }
                if passedHosting {
                    return (v is UIWindow) ? nil : v
                }
                cur = v.superview
            }
            return nil
        }
    }
}

private final class MacBarHitAnchorView: UIView {
    var onLayout: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        onLayout?()
        if window != nil {
            DispatchQueue.main.async { [weak self] in
                self?.onLayout?()
            }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }
}

final class MacBarHitControl: UIControl {
    var onAction: (() -> Void)?
    var allowSecondaryPassthrough = false
    private let highlightLayer = CALayer()
    private var currentToolTip: String?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = true
        isOpaque = false
        isAccessibilityElement = false
        // Guaranteed non-zero 8-bit alpha (1/255 = 0.004) so Catalyst / CoreAnimation hit-testing
        // never treats the control as transparent click-through over an underlying WKWebView.
        backgroundColor = UIColor(white: 0.5, alpha: 0.004)
        highlightLayer.backgroundColor = UIColor.label.withAlphaComponent(0.08).cgColor
        highlightLayer.opacity = 0
        layer.addSublayer(highlightLayer)
        addTarget(self, action: #selector(handleTouchUpInside), for: .touchUpInside)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var isHighlighted: Bool {
        didSet {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            highlightLayer.opacity = isHighlighted ? 1 : 0
            CATransaction.commit()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let r = min(bounds.width, bounds.height) / 2
        layer.cornerRadius = r
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        highlightLayer.frame = bounds
        highlightLayer.cornerRadius = r
        CATransaction.commit()
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        guard bounds.contains(point) else { return false }
        let r = min(bounds.width, bounds.height) / 2
        return UIBezierPath(roundedRect: bounds, cornerRadius: r).contains(point)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        if allowSecondaryPassthrough {
            if let event, event.buttonMask.contains(.secondary) { return nil }
            if let app = MacApp.shared,
               let curEvent = app.value(forKey: "currentEvent") as? NSObject,
               let type = (curEvent.value(forKey: "type") as? NSNumber)?.intValue,
               type == 3 || type == 4 { // rightMouseDown / rightMouseUp
                return nil
            }
        }
        return super.hitTest(point, with: event)
    }

    func setToolTip(_ text: String?) {
        guard text != currentToolTip else { return }
        currentToolTip = text
        toolTip = (text?.isEmpty == false) ? text : nil
    }

    @objc private func handleTouchUpInside() {
        onAction?()
    }
}

@MainActor
private final class MacBarHitRegistry {
    static let shared = MacBarHitRegistry()

    private struct WeakCoordinator {
        weak var coordinator: MacBarHitOverlay.Coordinator?
    }

    private var entries: [ObjectIdentifier: WeakCoordinator] = [:]

    func register(_ coordinator: MacBarHitOverlay.Coordinator) {
        entries[ObjectIdentifier(coordinator)] = WeakCoordinator(coordinator: coordinator)
    }

    func unregister(_ coordinator: MacBarHitOverlay.Coordinator) {
        entries.removeValue(forKey: ObjectIdentifier(coordinator))
    }

    func syncFrames(in window: UIWindow) {
        var stale: [ObjectIdentifier] = []
        for (id, box) in entries {
            guard let coordinator = box.coordinator else {
                stale.append(id)
                continue
            }
            if coordinator.anchor?.window === window || coordinator.anchor?.window == nil {
                coordinator.syncCurrent()
            }
        }
        for id in stale { entries.removeValue(forKey: id) }
    }
}

private struct MacTitlebarHitAnchor: UIViewRepresentable {
    let active: Bool

    func makeUIView(context: Context) -> MacTitlebarHitAnchorView {
        let view = MacTitlebarHitAnchorView()
        view.isHitActive = active
        return view
    }

    func updateUIView(_ uiView: MacTitlebarHitAnchorView, context: Context) {
        uiView.isHitActive = active
    }

    static func dismantleUIView(_ uiView: MacTitlebarHitAnchorView, coordinator: ()) {
        uiView.isHitActive = false
        MacTitlebarHitRegistry.shared.unregister(uiView)
    }
}

final class MacTitlebarHitAnchorView: UIView {
    var isHitActive = true

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            MacTitlebarHitRouter.install()
            MacTitlebarHitRegistry.shared.register(self)
        } else {
            MacTitlebarHitRegistry.shared.unregister(self)
        }
    }

    deinit {
        let id = ObjectIdentifier(self)
        Task { @MainActor in
            MacTitlebarHitRegistry.shared.unregister(id: id)
        }
    }
}

@MainActor
final class MacTitlebarHitRegistry {
    static let shared = MacTitlebarHitRegistry()

    private struct WeakBox {
        weak var view: MacTitlebarHitAnchorView?
    }

    private var entries: [ObjectIdentifier: WeakBox] = [:]

    func register(_ view: MacTitlebarHitAnchorView) {
        entries[ObjectIdentifier(view)] = WeakBox(view: view)
    }

    func unregister(_ view: MacTitlebarHitAnchorView) {
        entries.removeValue(forKey: ObjectIdentifier(view))
    }

    func unregister(id: ObjectIdentifier) {
        entries.removeValue(forKey: id)
    }

    /// True when a registered bar control is drawn at `point` (in `window`'s coordinates).
    func covers(_ point: CGPoint, in window: UIWindow) -> Bool {
        for box in entries.values {
            guard let view = box.view,
                  view.isHitActive,
                  view.window === window,
                  view.bounds.width > 0,
                  view.bounds.height > 0,
                  Self.isVisibleHierarchy(view, upTo: window) else { continue }
            if view.convert(view.bounds, to: window).contains(point) {
                return true
            }
        }
        return false
    }

    func contains(windowPoint: CGPoint, windowSize: CGSize, nsIsKey: Bool) -> Bool {
        guard !entries.isEmpty else { return false }

        var matchingWindows: [UIWindow] = []
        var stale: [ObjectIdentifier] = []
        for (id, box) in entries {
            guard let view = box.view else {
                stale.append(id)
                continue
            }
            guard view.isHitActive, let win = view.window,
                  !win.isHidden, win.alpha > 0.01,
                  abs(win.bounds.width - windowSize.width) < 2,
                  abs(win.bounds.height - windowSize.height) < 2 else { continue }
            if !matchingWindows.contains(where: { $0 === win }) {
                matchingWindows.append(win)
            }
        }
        for id in stale { entries.removeValue(forKey: id) }
        guard !matchingWindows.isEmpty else { return false }

        let targetWindow: UIWindow? = {
            if matchingWindows.count == 1 { return matchingWindows[0] }
            if let keyMatch = matchingWindows.first(where: { $0.isKeyWindow == nsIsKey }) {
                return keyMatch
            }
            return matchingWindows.first
        }()
        guard let targetWindow else { return false }

        for box in entries.values {
            guard let view = box.view,
                  view.isHitActive,
                  view.window === targetWindow,
                  view.bounds.width > 0,
                  view.bounds.height > 0,
                  Self.isVisibleHierarchy(view, upTo: targetWindow) else { continue }
            let rectInWindow = view.convert(view.bounds, to: targetWindow)
            if rectInWindow.insetBy(dx: -2, dy: -2).contains(windowPoint) {
                return true
            }
        }
        return false
    }

    static func isVisibleHierarchy(_ view: UIView, upTo root: UIView) -> Bool {
        var cur: UIView? = view
        while let v = cur {
            if v.isHidden || v.alpha <= 0.01 { return false }
            if v === root { break }
            cur = v.superview
        }
        return true
    }
}

/// Routes mouse hit-tests in Mac Catalyst's `NSTitlebarContainerView` (`0..52pt`) through to
/// `UINSSceneContainerView` whenever the pointer targets a registered right-pane top-bar control,
/// suppresses AppKit's titlebar double-click window zoom over those controls, and ensures UIKit
/// hit-testing lands on bar `UIControl`s (native `MacBarHitControl` overlays and `Menu` buttons)
/// instead of underlying `WKWebView` / `ScrollView` content.
enum MacTitlebarHitRouter {
    private typealias HitTestIMP = @convention(c) (AnyObject, Selector, CGPoint) -> AnyObject?
    private typealias HitTestCtxIMP = @convention(c) (AnyObject, Selector, AnyObject?) -> AnyObject?
    private typealias DoubleClickGestureIMP = @convention(c) (AnyObject, Selector, AnyObject?) -> Void
    private typealias ShouldZoomIMP = @convention(c) (AnyObject, Selector, CGPoint) -> ObjCBool
    private typealias LocationInViewIMP = @convention(c) (AnyObject, Selector, AnyObject?) -> CGPoint
    private typealias UIWindowHitTestIMP = @convention(c) (UIWindow, Selector, CGPoint, UIEvent?) -> UIView?

    private nonisolated(unsafe) static var installed = false
    private nonisolated(unsafe) static var originalHitTest: HitTestIMP?
    private nonisolated(unsafe) static var originalHitTestForContext: HitTestCtxIMP?
    private nonisolated(unsafe) static var originalDoubleClickGesture: DoubleClickGestureIMP?
    private nonisolated(unsafe) static var originalShouldZoom: ShouldZoomIMP?
    private nonisolated(unsafe) static var originalUIWindowHitTest: UIWindowHitTestIMP?
    private nonisolated(unsafe) static var probingWindowHit = false

    private static let selSuperview = NSSelectorFromString("superview")
    private static let selBounds = NSSelectorFromString("bounds")
    private static let selIsFlipped = NSSelectorFromString("isFlipped")
    private static let selWindow = NSSelectorFromString("window")
    private static let selIsKeyWindow = NSSelectorFromString("isKeyWindow")
    private static let selPoint = NSSelectorFromString("point")
    private static let selLocationInView = NSSelectorFromString("locationInView:")
    private static let selContentView = NSSelectorFromString("contentView")

    private static func isInteractiveBarPoint(inThemeFrame themeFrame: NSObject, point: CGPoint) -> Bool {
        guard Thread.isMainThread,
              themeFrame.responds(to: selBounds),
              let boundsVal = themeFrame.value(forKey: "bounds") as? NSValue else {
            return false
        }
        let tfBounds = boundsVal.cgRectValue
        let flipped = themeFrame.responds(to: selIsFlipped)
            ? ((themeFrame.value(forKey: "isFlipped") as? Bool) ?? false)
            : false
        let uiPoint = CGPoint(x: point.x, y: flipped ? point.y : (tfBounds.height - point.y))
        let nsWindow = themeFrame.responds(to: selWindow)
            ? (themeFrame.value(forKey: "window") as? NSObject)
            : nil
        let nsIsKey = (nsWindow?.responds(to: selIsKeyWindow) == true)
            ? ((nsWindow?.value(forKey: "isKeyWindow") as? Bool) ?? false)
            : false
        return MainActor.assumeIsolated {
            MacTitlebarHitRegistry.shared.contains(
                windowPoint: uiPoint,
                windowSize: tfBounds.size,
                nsIsKey: nsIsKey
            )
        }
    }

    private static func shouldPassThrough(container: NSObject, original: AnyObject, pointInSuperview point: CGPoint) -> Bool {
        guard Thread.isMainThread,
              let targetCls: AnyClass = NSClassFromString("NSTitlebarContainerView"),
              container.isKind(of: targetCls) else {
            return false
        }
        // Never intercept clicks on native AppKit controls (traffic lights, sidebar toggle,
        // compose button, NavigationStack back button, or any subview inside an NSControl).
        if let nsControlClass: AnyClass = NSClassFromString("NSControl") {
            var cur: NSObject? = original as? NSObject
            while let v = cur, v !== container {
                if v.isKind(of: nsControlClass) {
                    return false
                }
                guard v.responds(to: selSuperview) else { break }
                cur = v.value(forKey: "superview") as? NSObject
            }
        }
        guard container.responds(to: selSuperview),
              let themeFrame = container.value(forKey: "superview") as? NSObject else {
            return false
        }
        return isInteractiveBarPoint(inThemeFrame: themeFrame, point: point)
    }

    @MainActor
    static func install() {
        guard !installed else { return }
        guard let cls: AnyClass = NSClassFromString("NSTitlebarContainerView") else { return }

        // 1. Legacy AppKit hitTest: (used by hover/cursor/direct queries).
        let sel = NSSelectorFromString("hitTest:")
        if let method = class_getInstanceMethod(cls, sel) {
            originalHitTest = unsafeBitCast(method_getImplementation(method), to: HitTestIMP.self)
            let replacement: HitTestIMP = { obj, sel, point in
                guard let original = MacTitlebarHitRouter.originalHitTest?(obj, sel, point) else {
                    return nil
                }
                if let container = obj as? NSObject,
                   MacTitlebarHitRouter.shouldPassThrough(container: container, original: original, pointInSuperview: point) {
                    return nil
                }
                return original
            }
            let imp = unsafeBitCast(replacement, to: IMP.self)
            if !class_addMethod(cls, sel, imp, method_getTypeEncoding(method)) {
                method_setImplementation(method, imp)
            }
        }

        // 2. macOS 27 AppKit hitTestForContext: (used by NSWindow.sendEvent: for real mouse clicks).
        let ctxSel = NSSelectorFromString("hitTestForContext:")
        if let ctxMethod = class_getInstanceMethod(cls, ctxSel) {
            originalHitTestForContext = unsafeBitCast(method_getImplementation(ctxMethod), to: HitTestCtxIMP.self)
            let ctxReplacement: HitTestCtxIMP = { obj, sel, ctx in
                guard let original = MacTitlebarHitRouter.originalHitTestForContext?(obj, sel, ctx) else {
                    return nil
                }
                if let container = obj as? NSObject,
                   let ctxObj = ctx as? NSObject,
                   ctxObj.responds(to: MacTitlebarHitRouter.selPoint),
                   let ptVal = ctxObj.value(forKey: "point") as? NSValue {
                    let point = ptVal.cgPointValue
                    if MacTitlebarHitRouter.shouldPassThrough(container: container, original: original, pointInSuperview: point) {
                        return nil
                    }
                }
                return original
            }
            let ctxIMP = unsafeBitCast(ctxReplacement, to: IMP.self)
            if !class_addMethod(cls, ctxSel, ctxIMP, method_getTypeEncoding(ctxMethod)) {
                method_setImplementation(ctxMethod, ctxIMP)
            }
        }

        // 3. Prevent NSWindow.sendEvent: from routing titlebar-band clicks that pass through to
        // UINSInputView straight to NSThemeFrame.mouseDown: (window drag). Empty titlebar space
        // still hits NSTitlebarView (mouseDownCanMoveWindow == true), so window dragging and
        // double-click zoom remain intact.
        if let inputCls: AnyClass = NSClassFromString("UINSInputView"),
           let canMoveMethod = class_getInstanceMethod(inputCls, NSSelectorFromString("mouseDownCanMoveWindow")) {
            let canMoveSel = NSSelectorFromString("mouseDownCanMoveWindow")
            typealias CanMoveIMP = @convention(c) (AnyObject, Selector) -> ObjCBool
            let noMove: CanMoveIMP = { _, _ in ObjCBool(false) }
            let noMoveIMP = unsafeBitCast(noMove, to: IMP.self)
            if !class_addMethod(inputCls, canMoveSel, noMoveIMP, method_getTypeEncoding(canMoveMethod)) {
                method_setImplementation(canMoveMethod, noMoveIMP)
            }
        }

        // 4. Prevent rapid clicks on registered bar controls from triggering AppKit's titlebar
        // double-click window zoom, while keeping double-click zoom on empty titlebar space.
        if let themeCls: AnyClass = NSClassFromString("NSThemeFrame") {
            let dblSel = NSSelectorFromString("handleDoubleTapOrClickGesture:")
            if let dblMethod = class_getInstanceMethod(themeCls, dblSel) {
                originalDoubleClickGesture = unsafeBitCast(method_getImplementation(dblMethod), to: DoubleClickGestureIMP.self)
                let dblReplacement: DoubleClickGestureIMP = { obj, sel, gesture in
                    if let themeFrame = obj as? NSObject,
                       let gestureObj = gesture as? NSObject,
                       gestureObj.responds(to: MacTitlebarHitRouter.selLocationInView) {
                        let locFn = unsafeBitCast(
                            gestureObj.method(for: MacTitlebarHitRouter.selLocationInView),
                            to: LocationInViewIMP.self
                        )
                        let pt = locFn(gestureObj, MacTitlebarHitRouter.selLocationInView, themeFrame)
                        if MacTitlebarHitRouter.isInteractiveBarPoint(inThemeFrame: themeFrame, point: pt) {
                            return
                        }
                    }
                    MacTitlebarHitRouter.originalDoubleClickGesture?(obj, sel, gesture)
                }
                let dblIMP = unsafeBitCast(dblReplacement, to: IMP.self)
                if !class_addMethod(themeCls, dblSel, dblIMP, method_getTypeEncoding(dblMethod)) {
                    method_setImplementation(dblMethod, dblIMP)
                }
            }
        }

        if let winCls: AnyClass = NSClassFromString("NSWindow") {
            let zoomSel = NSSelectorFromString("_shouldZoomInDragRegionAtLocation:")
            if let zoomMethod = class_getInstanceMethod(winCls, zoomSel) {
                originalShouldZoom = unsafeBitCast(method_getImplementation(zoomMethod), to: ShouldZoomIMP.self)
                let zoomReplacement: ShouldZoomIMP = { obj, sel, point in
                    if let nsWin = obj as? NSObject,
                       nsWin.responds(to: MacTitlebarHitRouter.selContentView),
                       let content = nsWin.value(forKey: "contentView") as? NSObject,
                       content.responds(to: MacTitlebarHitRouter.selSuperview),
                       let themeFrame = content.value(forKey: "superview") as? NSObject,
                       MacTitlebarHitRouter.isInteractiveBarPoint(inThemeFrame: themeFrame, point: point) {
                        return ObjCBool(false)
                    }
                    return MacTitlebarHitRouter.originalShouldZoom?(obj, sel, point) ?? ObjCBool(false)
                }
                let zoomIMP = unsafeBitCast(zoomReplacement, to: IMP.self)
                if !class_addMethod(winCls, zoomSel, zoomIMP, method_getTypeEncoding(zoomMethod)) {
                    method_setImplementation(zoomMethod, zoomIMP)
                }
            }
        }

        // 5. Keep native `MacBarHitControl` frames synced before hit-testing the titlebar band,
        // and when SwiftUI's real-event hit-tester drops a click on a bar `Menu` (`ViewBasedUIButton`)
        // to an underlying `WKWebView` / `ScrollView`, redirect to the `UIControl` found by plain
        // UIKit hit-testing (`event == nil`).
        let uiHitSel = #selector(UIView.hitTest(_:with:))
        if let uiHitMethod = class_getInstanceMethod(UIWindow.self, uiHitSel) {
            originalUIWindowHitTest = unsafeBitCast(method_getImplementation(uiHitMethod), to: UIWindowHitTestIMP.self)
            let uiHitReplacement: UIWindowHitTestIMP = { win, sel, point, event in
                if Thread.isMainThread, !MacTitlebarHitRouter.probingWindowHit, point.y < 80 {
                    MainActor.assumeIsolated {
                        MacBarHitRegistry.shared.syncFrames(in: win)
                    }
                }
                let result = MacTitlebarHitRouter.originalUIWindowHitTest?(win, sel, point, event)
                if Thread.isMainThread,
                   event != nil,
                   !MacTitlebarHitRouter.probingWindowHit,
                   !(result is UIControl) {
                    let covers = MainActor.assumeIsolated {
                        MacTitlebarHitRegistry.shared.covers(point, in: win)
                    }
                    if covers {
                        MacTitlebarHitRouter.probingWindowHit = true
                        defer { MacTitlebarHitRouter.probingWindowHit = false }
                        if let probe = MacTitlebarHitRouter.originalUIWindowHitTest?(win, sel, point, nil),
                           probe is UIControl,
                           probe !== result {
                            return probe
                        }
                    }
                }
                return result
            }
            let uiHitIMP = unsafeBitCast(uiHitReplacement, to: IMP.self)
            if !class_addMethod(UIWindow.self, uiHitSel, uiHitIMP, method_getTypeEncoding(uiHitMethod)) {
                method_setImplementation(uiHitMethod, uiHitIMP)
            }
        }

        installed = true
    }
}
#endif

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
