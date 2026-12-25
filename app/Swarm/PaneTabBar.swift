import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Proposal 2 · Detached Overview glass circle + Safari Compact unified capsule track.
// - Zero tabs open -> this strip is not mounted at all (pure Overview top bar).
// - Mac & iPad: independent circular glass Overview button on the left + single continuous gray
//   capsule track holding opened companion tabs. Active tab pops into an elevated pure-white
//   capsule pill with inline page/file/artifact actions (and inline smart URL editing for web tabs).
//   Hairline vertical dividers appear only between adjacent inactive tabs; Mac hover swaps a tab's
//   leading icon to a clean circular close button.
// - iPhone: opaque Safari Compact capsule strip beneath the top bar when tabs are open.

/// Detached circular Liquid Glass Overview button placed to the left of the Safari Compact tab track.
struct PaneOverviewHomeButton: View {
    @Environment(Nav.self) private var nav
    let isActive: Bool

    var body: some View {
        Button {
            dismissKeyboard()
            nav.pane = .members
        } label: {
            Image(systemName: "rectangle.stack")
                .font(.system(size: PaneSafariBar.iconSize - 0.5, weight: isActive ? .semibold : .medium))
                .foregroundStyle(isActive ? Color.accentColor : Color.primary)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle)
                .overlay {
                    if isActive {
                        Circle()
                            .strokeBorder(Color.tabHomeActiveStroke, lineWidth: 1)
                            .allowsHitTesting(false)
                    }
                }
        }
        .buttonStyle(.plain)
        .help("Overview")
        .accessibilityLabel("Overview")
    }
}

/// Safari Compact unified gray capsule track holding all opened companion tabs (Overview stays
/// detached in `PaneOverviewHomeButton`, so when Overview is active every tab rests quietly in gray).
struct PaneInlineTabStrip: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let shown: Nav.Pane
    let tabs: [PaneTab]
    var fileController: FileViewerController? = nil
    var onArtifactReload: () -> Void = {}
    var onFileReload: () -> Void = {}

    @State private var editingWebTabID: UUID? = nil
    @State private var scrollPos = ScrollPosition(edge: .leading)

    private var activeTabID: String? { nav.activePaneTab(in: scopeID)?.id }

    private var trackHeight: CGFloat {
#if os(macOS)
        PaneSafariBar.circleSize
#else
        36
#endif
    }

    private var pillHeight: CGFloat { trackHeight - 4 }

    var body: some View {
        GeometryReader { geo in
            let innerWidth = max(0, geo.size.width - 4)
            let layout = Self.tabWidths(
                tabs: tabs,
                activeTabID: activeTabID,
                editingWebTabID: editingWebTabID,
                availableWidth: innerWidth
            )
            let scrollKey = "\(activeTabID ?? "")|\(editingWebTabID?.uuidString ?? "")|\(tabs.count)|\(Int(geo.size.width))"
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 0) {
                    ForEach(Array(tabs.enumerated()), id: \.element.id) { idx, tab in
                        let active = activeTabID == tab.id
                        let prevActive = idx > 0 && activeTabID == tabs[idx - 1].id
                        HStack(spacing: 0) {
                            if idx > 0 {
                                Rectangle()
                                    .fill(Color.tabDivider)
                                    .frame(width: 1, height: 14)
                                    .opacity(active || prevActive ? 0 : 1)
                                    .allowsHitTesting(false)
                            }
                            SafariCompactTabCell(
                                tab: tab,
                                scopeID: scopeID,
                                title: tabTitle(tab),
                                isActive: active,
                                compact: false,
                                pillHeight: pillHeight,
                                fileController: active ? fileController : nil,
                                onSelect: { nav.selectPaneTab(tab, in: scopeID) },
                                onClose: {
                                    withAnimation(Motion.quick) {
                                        nav.closePaneTab(tab, in: scopeID)
                                    }
                                },
                                onCloseOthers: tabs.count > 1 ? {
                                    withAnimation(Motion.quick) {
                                        nav.closeOtherPaneTabs(keeping: tab, in: scopeID)
                                    }
                                } : nil,
                                onArtifactReload: active ? onArtifactReload : nil,
                                onFileReload: active ? onFileReload : nil,
                                onWebEditingChanged: { webID, isEditing in
                                    if isEditing {
                                        editingWebTabID = webID
                                    } else if editingWebTabID == webID {
                                        editingWebTabID = nil
                                    }
                                }
                            )
                            .frame(width: layout.widths[idx])
                        }
                        .id(tab.id)
                    }
                }
                .scrollTargetLayout()
                .padding(2)
                .frame(minWidth: geo.size.width, minHeight: trackHeight, alignment: .leading)
            }
            .scrollPosition($scrollPos)
            .scrollDisabled(!layout.scrolls)
            .focusEffectDisabled()
            .clipShape(Capsule())
            .onChange(of: activeTabID) { _, next in
                if let editingID = editingWebTabID, next != PaneTab.web(editingID).id {
                    editingWebTabID = nil
                }
            }
            .task(id: scrollKey) {
                guard layout.scrolls else { return }
                let targetID: String? = editingWebTabID.map { PaneTab.web($0).id } ?? activeTabID
                guard let targetID else { return }
                let anchor: UnitPoint = (editingWebTabID != nil || targetID == tabs.last?.id) ? .trailing : .center
                scrollPos.scrollTo(id: targetID, anchor: anchor)
                await Task.yield()
                try? await Task.sleep(for: .milliseconds(30)) // design-lint: allow (wait for ScrollView contentSize layout pass)
                guard !Task.isCancelled else { return }
                scrollPos.scrollTo(id: targetID, anchor: anchor)
            }
            .frame(width: geo.size.width, height: trackHeight)
            .background(Color.tabTrackFill, in: Capsule())
            .overlay(
                Capsule()
                    .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                    .allowsHitTesting(false)
            )
        }
        .frame(height: trackHeight)
    }

    private func tabTitle(_ tab: PaneTab) -> String {
        PaneTabLabel.title(for: tab, scopeID: scopeID, model: model, nav: nav)
    }

    private struct TrackLayout {
        let widths: [CGFloat]
        let scrolls: Bool
    }

    private static func tabWidths(
        tabs: [PaneTab],
        activeTabID: String?,
        editingWebTabID: UUID?,
        availableWidth: CGFloat
    ) -> TrackLayout {
        guard !tabs.isEmpty else { return TrackLayout(widths: [], scrolls: false) }
        let separatorBudget = CGFloat(max(0, tabs.count - 1))
        let usable = max(0, availableWidth - separatorBudget)
        if tabs.count == 1 {
            return TrackLayout(widths: [usable], scrolls: false)
        }

#if os(macOS)
        let minInactive: CGFloat = 96
        let minActive: CGFloat = min(usable, 168)
        let minEditing: CGFloat = min(usable, max(210, usable * 0.65))
#else
        let minInactive: CGFloat = 108
        let minActive: CGFloat = min(usable, 176)
        let minEditing: CGFloat = min(usable, max(220, usable * 0.68))
#endif

        var mins: [CGFloat] = []
        var weights: [CGFloat] = []
        mins.reserveCapacity(tabs.count)
        weights.reserveCapacity(tabs.count)

        for tab in tabs {
            let isActive = tab.id == activeTabID
            let isEditing: Bool = {
                guard isActive, case .web(let webID) = tab else { return false }
                return editingWebTabID == webID
            }()
            if isEditing {
                mins.append(minEditing)
                weights.append(2.6)
            } else if isActive {
                mins.append(minActive)
                weights.append(1.5)
            } else {
                mins.append(minInactive)
                weights.append(1.0)
            }
        }

        let totalMin = mins.reduce(0, +)
        if totalMin > usable + 0.5 {
            return TrackLayout(widths: mins, scrolls: true)
        }

        // Distribute remaining width proportionally so 1-3 tabs fill the unified capsule edge-to-edge.
        let extra = usable - totalMin
        let totalWeight = weights.reduce(0, +)
        let widths = zip(mins, weights).map { minW, w in
            minW + extra * (w / max(1, totalWeight))
        }
        return TrackLayout(widths: widths, scrolls: false)
    }
}

/// iPhone Safari Compact horizontal capsule strip rendered on an opaque band beneath the top bar
/// only when open tabs exist (Overview pinned first inside the track, scrollable so titles stay legible).
struct PhonePaneTabStrip: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let shown: Nav.Pane

    static let height: CGFloat = 44

    @State private var phoneScrollPos = ScrollPosition(edge: .leading)

    private var tabs: [PaneTab] { nav.openPaneTabs(in: scopeID) }
    private var isOverviewActive: Bool { shown == .members }
    private var activeTabID: String? { nav.activePaneTab(in: scopeID)?.id }

    var body: some View {
        if !tabs.isEmpty {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 0) {
                        overviewCell
                            .id("overview")

                        ForEach(Array(tabs.enumerated()), id: \.element.id) { idx, tab in
                            let active = activeTabID == tab.id
                            let prevActive = idx == 0 ? isOverviewActive : (activeTabID == tabs[idx - 1].id)
                            HStack(spacing: 0) {
                                Rectangle()
                                    .fill(Color.tabDivider)
                                    .frame(width: 1, height: 14)
                                    .opacity(active || prevActive ? 0 : 1)
                                    .allowsHitTesting(false)

                                SafariCompactTabCell(
                                    tab: tab,
                                    scopeID: scopeID,
                                    title: PaneTabLabel.title(for: tab, scopeID: scopeID, model: model, nav: nav),
                                    isActive: active,
                                    compact: true,
                                    pillHeight: 28,
                                    onSelect: { nav.selectPaneTab(tab, in: scopeID) },
                                    onClose: {
                                        withAnimation(Motion.quick) {
                                            nav.closePaneTab(tab, in: scopeID)
                                        }
                                    }
                                )
                            }
                            .id(tab.id)
                        }
                    }
                    .scrollTargetLayout()
                    .padding(2)
                    .frame(minHeight: 32)
                    .animatedSwap(activeTabID ?? "overview", animation: Motion.quick)
                }
                .scrollPosition($phoneScrollPos)
                .clipShape(Capsule())
                .background(Color.tabTrackFill, in: Capsule())
                .overlay(
                    Capsule()
                        .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                        .allowsHitTesting(false)
                )
                .frame(height: 32)
                .padding(.horizontal, MembersView.topBarHorizontalPad)
                .padding(.top, 2)
                .padding(.bottom, 9)
                .task(id: "\(activeTabID ?? "overview")|\(tabs.count)") {
                    let target = activeTabID ?? "overview"
                    let anchor: UnitPoint = (target == tabs.last?.id) ? .trailing : .center
                    phoneScrollPos.scrollTo(id: target, anchor: anchor)
                    await Task.yield()
                    try? await Task.sleep(for: .milliseconds(30)) // design-lint: allow (wait for ScrollView contentSize layout pass)
                    guard !Task.isCancelled else { return }
                    phoneScrollPos.scrollTo(id: target, anchor: anchor)
                }

                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(height: 0.5)
            }
            .frame(height: Self.height)
            .background(Color.paper)
        }
    }

    private var overviewCell: some View {
        Button {
            dismissKeyboard()
            nav.pane = .members
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "rectangle.stack")
                    .font(.system(size: 12, weight: isOverviewActive ? .semibold : .medium))
                if isOverviewActive {
                    Text("Overview")
                        .font(.system(size: 12.5, weight: .semibold))
                        .lineLimit(1)
                }
            }
            .foregroundStyle(isOverviewActive ? Color.primary : Color.tabInactiveInk)
            .padding(.horizontal, isOverviewActive ? 12 : 10)
            .frame(height: 28)
            .background(isOverviewActive ? Color.tabActiveFill : Color.clear, in: Capsule())
            .overlay(
                Capsule()
                    .strokeBorder(isOverviewActive ? Color.tabActiveStroke : Color.clear, lineWidth: 0.5)
            )
            .shadow(color: isOverviewActive ? Color.tabActiveShadow : .clear, radius: 1.5, y: 0.75)
            .hitArea(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Overview")
    }
}

@MainActor
enum PaneTabLabel {
    static func title(for tab: PaneTab, scopeID: String, model: AppModel, nav: Nav) -> String {
        switch tab {
        case .member(let id):
            let peer = model.peer(for: id, in: scopeID)
            return peer?.label ?? model.summary(id).map { plain($0.title) } ?? "Agent"
        case .web(let id):
            return nav.webTabs[id]?.name ?? "Web Page"
        case .file(let ref):
            return ref.name
        case .artifact(let sid, let relPath):
            if let hit = model.artifacts(for: sid).first(where: { $0.relPath == relPath }) {
                return hit.name
            }
            return (relPath as NSString).lastPathComponent
        case .desktop(let node):
            return nav.machines.first(where: { $0.id == node })?.name ?? node
        }
    }
}

/// Separate icon helper for a tab pill (keeps `AgentIcon` outside the pill's outer background container).
private struct PaneTabGlyph: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let tab: PaneTab
    let active: Bool

    var body: some View {
        switch tab {
        case .member(let id):
            AgentIcon(look: model.look(of: id), size: 14, state: model.agentState(id) ?? .idle)
        case .web(let id):
            let isHTTPS = nav.webTabs[id]?.url?.scheme?.lowercased() == "https"
            Image(systemName: isHTTPS ? "lock.fill" : "globe")
                .font(.system(size: isHTTPS ? 10.5 : 12, weight: .medium))
                .foregroundStyle(active ? Color.ink2 : Color.tabInactiveInk)
        default:
            Image(systemName: tab.symbolName)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(active ? Color.primary : Color.tabInactiveInk)
        }
    }
}

/// One tab inside the Safari Compact capsule track. Active web tabs transform into an in-place
/// Safari smart address bar on tap or `⌘L` without adding a second row underneath.
private struct SafariCompactTabCell: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let tab: PaneTab
    let scopeID: String
    let title: String
    let isActive: Bool
    let compact: Bool
    let pillHeight: CGFloat
    var fileController: FileViewerController? = nil
    let onSelect: () -> Void
    let onClose: () -> Void
    var onCloseOthers: (() -> Void)? = nil
    var onArtifactReload: (() -> Void)? = nil
    var onFileReload: (() -> Void)? = nil
    var onWebEditingChanged: ((UUID, Bool) -> Void)? = nil

    @State private var hovering = false
    @State private var hoveringClose = false

    private var activeWebTab: WebTab? {
        guard isActive, !compact, case .web(let id) = tab else { return nil }
        return nav.webTabs[id]
    }

    var body: some View {
        Group {
            if let webTab = activeWebTab {
                SafariInlineWebTabPill(
                    webTab: webTab,
                    scopeID: scopeID,
                    pillHeight: pillHeight,
                    hovering: hovering,
                    hoveringClose: $hoveringClose,
                    onClose: onClose,
                    onCloseOthers: onCloseOthers,
                    onEditingChanged: { editing in
                        onWebEditingChanged?(webTab.id, editing)
                    }
                )
            } else {
                standardPill
            }
        }
        .onHover { over in
            hovering = over
            if !over { hoveringClose = false }
        }
        .contextMenu { tabContextMenu }
    }

    private var standardPill: some View {
        HStack(spacing: 5) {
            leadingSlot

            Text(title)
                .font(.system(size: compact ? 12.5 : PaneSafariBar.labelSize - 0.5, weight: isActive ? .semibold : .medium))
                .foregroundStyle(isActive ? Color.primary : Color.tabInactiveInk)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: compact ? 156 : .infinity, alignment: compact ? .leading : .center)
                .allowsHitTesting(false)

            trailingSlot
        }
        .padding(.leading, 9)
        .padding(.trailing, trailingPadding)
        .frame(height: pillHeight)
        .background {
            Button(action: onSelect) {
                Color.hitFill
                    .clipShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
        }
        .background(pillBackground, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(isActive ? Color.tabActiveStroke : Color.clear, lineWidth: 0.5)
                .allowsHitTesting(false)
        )
        .shadow(color: isActive ? Color.tabActiveShadow : .clear, radius: 1.5, y: 0.75)
    }

    private var pillBackground: Color {
        if isActive { return Color.tabActiveFill }
        if hovering { return Color.tabHoverFill }
        return Color.clear
    }

    private var trailingPadding: CGFloat {
#if os(macOS)
        return (isActive && hasInlineAction) ? 4 : 9
#else
        return isActive ? 4 : 9
#endif
    }

    private var hasInlineAction: Bool {
        switch tab {
        case .file, .artifact: return true
        default: return false
        }
    }

    @ViewBuilder
    private var leadingSlot: some View {
#if os(macOS)
        ZStack {
            if hovering {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 16, height: 16)
                        .background(hoveringClose ? Color.tabCloseHoverFill : Color.tabCloseFill, in: Circle())
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .onHover { hoveringClose = $0 }
                .help("Close Tab")
                .accessibilityLabel("Close \(title)")
            } else {
                PaneTabGlyph(tab: tab, active: isActive)
                    .allowsHitTesting(false)
            }
        }
        .frame(width: 16, height: 16)
#else
        PaneTabGlyph(tab: tab, active: isActive)
            .frame(width: 16, height: 16)
            .allowsHitTesting(false)
#endif
    }

    @ViewBuilder
    private var trailingSlot: some View {
        if isActive {
            if compact {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 20, height: 20)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close \(title)")
            } else {
                HStack(spacing: 1) {
                    inlineActiveMenu
#if os(iOS)
                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 22, height: 22)
                            .hitArea(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close \(title)")
#endif
                }
            }
        }
    }

    @ViewBuilder
    private var inlineActiveMenu: some View {
        switch tab {
        case .file(let ref):
            Menu {
                fileMenuItems(ref: ref)
            } label: {
                Image(systemName: "line.3.horizontal")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 22, height: 22)
                    .hitArea(.circle)
            }
            .modifier(QuietMenu())
            .help("File Actions")
            .accessibilityLabel("File Actions")

        case .artifact(let sid, let relPath):
            let allArtifacts = model.artifacts(for: sid)
            Menu {
                if !allArtifacts.isEmpty {
                    ForEach(allArtifacts) { art in
                        Button {
                            nav.recordPaneTab(.artifact(sessionID: sid, relPath: art.relPath), in: scopeID)
                            nav.pane = .artifact(art.relPath, sessionID: sid)
                        } label: {
                            if art.relPath == relPath {
                                Label(art.name, systemImage: "checkmark")
                            } else {
                                Text(art.name)
                            }
                        }
                    }
                    Divider()
                }
                Button {
                    let url = allArtifacts.first(where: { $0.relPath == relPath })?.url ?? relPath
                    Pasteboard.string = url
                } label: {
                    Label("Copy Link", systemImage: "link")
                }
                if let onArtifactReload {
                    Button(action: onArtifactReload) {
                        Label("Reload", systemImage: "arrow.clockwise")
                    }
                }
                Divider()
                Button(role: .destructive, action: onClose) {
                    Label("Close Tab", systemImage: "xmark")
                }
                if let onCloseOthers {
                    Button(action: onCloseOthers) {
                        Label("Close Other Tabs", systemImage: "xmark.square")
                    }
                }
            } label: {
                Image(systemName: "line.3.horizontal")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 22, height: 22)
                    .hitArea(.circle)
            }
            .modifier(QuietMenu())
            .help("Artifact Actions")
            .accessibilityLabel("Artifact Actions")

        default:
            EmptyView()
        }
    }

    @ViewBuilder
    private func fileMenuItems(ref: FileRef) -> some View {
        if let fileController {
            if fileController.activeMember != nil {
                Button { fileController.onBackToArchive?() } label: {
                    Label("Back to Archive", systemImage: "chevron.left")
                }
                Divider()
            }
            if fileController.supportsSearch {
                Button { fileController.onCommand?("find") } label: {
                    Label("Find in File", systemImage: "magnifyingglass")
                }
            }
            if fileController.showsOutline {
                Button { fileController.onCommand?("toc") } label: {
                    Label("Outline", systemImage: "list.bullet.indent")
                }
            }
            if fileController.showsWrapToggle {
                Button { fileController.onCommand?("toggleWrap") } label: {
                    Label("Wrap Lines", systemImage: fileController.wrap ? "checkmark" : "text.alignleft")
                }
            }
            if fileController.supportsSearch || fileController.showsOutline || fileController.showsWrapToggle {
                Divider()
            }
        }
        Button {
            Pasteboard.string = ref.reference
        } label: {
            Label("Copy Path", systemImage: "doc.on.doc")
        }
        if let text = fileController?.copyableText, !text.isEmpty {
            Button { Pasteboard.string = text } label: {
                Label("Copy Content", systemImage: "doc.on.clipboard")
            }
        } else if let image = fileController?.copyableImage {
            Button { Pasteboard.copy(image) } label: {
                Label("Copy Image", systemImage: "photo.on.rectangle")
            }
        }
        if let onShare = fileController?.onShare, fileController?.isDir != true {
            Button(action: onShare) {
                Label("Share", systemImage: "square.and.arrow.up")
            }
        }
        if let onFileReload {
            Button(action: onFileReload) {
                Label("Reload", systemImage: "arrow.clockwise")
            }
        }
        Divider()
        Button(role: .destructive, action: onClose) {
            Label("Close Tab", systemImage: "xmark")
        }
        if let onCloseOthers {
            Button(action: onCloseOthers) {
                Label("Close Other Tabs", systemImage: "xmark.square")
            }
        }
    }

    @ViewBuilder
    private var tabContextMenu: some View {
        switch tab {
        case .file(let ref):
            fileMenuItems(ref: ref)
        case .artifact(let sid, let relPath):
            Button {
                let url = model.artifacts(for: sid).first(where: { $0.relPath == relPath })?.url ?? relPath
                Pasteboard.string = url
            } label: {
                Label("Copy Link", systemImage: "link")
            }
            if let onArtifactReload {
                Button(action: onArtifactReload) {
                    Label("Reload", systemImage: "arrow.clockwise")
                }
            }
            Divider()
            Button(role: .destructive, action: onClose) {
                Label("Close Tab", systemImage: "xmark")
            }
            if let onCloseOthers {
                Button(action: onCloseOthers) {
                    Label("Close Other Tabs", systemImage: "xmark.square")
                }
            }
        case .web(let id):
            if let webTab = nav.webTabs[id], let url = webTab.url {
                Button {
                    if let open = webTab.browserURL { PlatformApp.open(open) }
                } label: {
                    Label("Open in Browser", systemImage: "arrow.up.right.square")
                }
                Button { Pasteboard.copy(url) } label: {
                    Label("Copy Link", systemImage: "link")
                }
                Divider()
            }
            Button(role: .destructive, action: onClose) {
                Label("Close Tab", systemImage: "xmark")
            }
            if let onCloseOthers {
                Button(action: onCloseOthers) {
                    Label("Close Other Tabs", systemImage: "xmark.square")
                }
            }
        case .member, .desktop:
            Button(role: .destructive, action: onClose) {
                Label("Close Tab", systemImage: "xmark")
            }
            if let onCloseOthers {
                Button(action: onCloseOthers) {
                    Label("Close Other Tabs", systemImage: "xmark.square")
                }
            }
        }
    }
}

/// Active Safari Compact web tab pill: displays domain + page menu (plus Stop while loading) at
/// rest and converts in-place to an editable URL input on tap, blank page creation, or `⇧⌘L`.
private struct SafariInlineWebTabPill: View {
    @Environment(Nav.self) private var nav
    let webTab: WebTab
    let scopeID: String
    let pillHeight: CGFloat
    let hovering: Bool
    @Binding var hoveringClose: Bool
    let onClose: () -> Void
    var onCloseOthers: (() -> Void)? = nil
    let onEditingChanged: (Bool) -> Void

    @State private var editing = false
    @State private var draft = ""
    @FocusState private var focused: Bool

    private var isHTTPS: Bool { webTab.url?.scheme?.lowercased() == "https" }

    var body: some View {
        let page = webTab.page
        let canBack = !page.backForwardList.backList.isEmpty
        let canForward = !page.backForwardList.forwardList.isEmpty

        HStack(spacing: 4) {
            if editing {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .padding(.leading, 2)

                TextField("Search or enter website name", text: $draft)
                    .textFieldStyle(.plain)
                    .focusEffectDisabled()
                    .font(.system(size: PaneSafariBar.labelSize - 0.5))
                    .foregroundStyle(.primary)
                    .urlKeyboard()
                    .noAutocapitalization()
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .focused($focused)
                    .onSubmit { commit() }
                    .onKeyPress(.escape) {
                        cancelEditing()
                        return .handled
                    }

                Button {
                    if draft.isEmpty { cancelEditing() } else { draft = "" }
                } label: {
                    Image(systemName: draft.isEmpty ? "xmark" : "xmark.circle.fill")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 20, height: 20)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(draft.isEmpty ? "Cancel" : "Clear Address")
            } else {
                leadingWebSlot

                Button { beginEditing() } label: {
                    Text(webTab.url == nil ? "Search or enter website name" : webTab.name)
                        .font(.system(size: PaneSafariBar.labelSize - 0.5, weight: .semibold))
                        .foregroundStyle(webTab.url == nil ? Color.ink2 : Color.primary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .frame(height: pillHeight)
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Address, \(webTab.name)")

                HStack(spacing: 1) {
                    if page.isLoading, webTab.url != nil {
                        Button {
                            page.stopLoading()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(Color.ink2)
                                .frame(width: 18, height: 18)
                                .hitArea(.circle)
                        }
                        .buttonStyle(.plain)
                        .help("Stop")
                        .accessibilityLabel("Stop")
                    }

                    Menu {
                        Button("Back", systemImage: "chevron.left") {
                            if let item = page.backForwardList.backList.last { page.load(item) }
                        }
                        .disabled(!canBack)
                        Button("Forward", systemImage: "chevron.right") {
                            if let item = page.backForwardList.forwardList.first { page.load(item) }
                        }
                        .disabled(!canForward)
                        if webTab.url != nil {
                            Button(page.isLoading ? "Stop" : "Reload", systemImage: page.isLoading ? "xmark" : "arrow.clockwise") {
                                if page.isLoading { page.stopLoading() } else { page.reload() }
                            }
                            Divider()
                        }
                        if let url = webTab.url {
                            Button {
                                if let open = webTab.browserURL { PlatformApp.open(open) }
                            } label: {
                                Label("Open in Browser", systemImage: "arrow.up.right.square")
                            }
                            Button { Pasteboard.copy(url) } label: {
                                Label("Copy Link", systemImage: "link")
                            }
                            if url.isFileURL, ["html", "htm", "svg"].contains(url.pathExtension.lowercased()) {
                                Button {
                                    nav.openFile(FileRef(path: url.path, machine: webTab.node, forceSource: true), in: scopeID)
                                } label: {
                                    Label("View Source", systemImage: "chevron.left.forwardslash.chevron.right")
                                }
                            }
                            Divider()
                        }
                        Button(role: .destructive, action: onClose) {
                            Label("Close Tab", systemImage: "xmark")
                        }
                        if let onCloseOthers {
                            Button(action: onCloseOthers) {
                                Label("Close Other Tabs", systemImage: "xmark.square")
                            }
                        }
                    } label: {
                        Image(systemName: "line.3.horizontal")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 22, height: 22)
                            .hitArea(.circle)
                    }
                    .modifier(QuietMenu())
                    .help("Page Actions")
                    .accessibilityLabel("Page Actions")

#if os(iOS)
                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(Color.ink2)
                            .frame(width: 20, height: 20)
                            .hitArea(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close \(webTab.name)")
#endif
                }
            }
        }
        .padding(.leading, 9)
        .padding(.trailing, 4)
        .frame(height: pillHeight)
        .background(Color.tabActiveFill, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(editing ? Color.accentColor : Color.tabActiveStroke, lineWidth: editing ? 1.5 : 0.5)
                .allowsHitTesting(false)
        )
        .overlay(alignment: .bottom) {
            if !editing, webTab.url != nil, page.isLoading {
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
        .shadow(color: Color.tabActiveShadow, radius: 1.5, y: 0.75)
        .onAppear {
            draft = webTab.address
            if webTab.url == nil {
                beginEditing()
            }
        }
        .onDisappear {
            if editing {
                editing = false
                onEditingChanged(false)
            }
        }
        .onChange(of: webTab.id) { _, _ in
            draft = webTab.address
            if webTab.url == nil {
                beginEditing()
            } else {
                cancelEditing()
            }
        }
        .onChange(of: webTab.url) { _, _ in
            if !editing { draft = webTab.address }
        }
        .onChange(of: focused) { _, isFocused in
            if !isFocused, editing {
                editing = false
                draft = webTab.address
                onEditingChanged(false)
            }
        }
        .onChange(of: nav.keys.focusWebAddress) { _, _ in
            if editing {
                focused = true
            } else {
                beginEditing()
            }
        }
    }

    @ViewBuilder
    private var leadingWebSlot: some View {
#if os(macOS)
        ZStack {
            if hovering {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 16, height: 16)
                        .background(hoveringClose ? Color.tabCloseHoverFill : Color.tabCloseFill, in: Circle())
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .onHover { hoveringClose = $0 }
                .help("Close Tab")
                .accessibilityLabel("Close \(webTab.name)")
            } else {
                Image(systemName: isHTTPS ? "lock.fill" : "globe")
                    .font(.system(size: isHTTPS ? 10.5 : 12, weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .allowsHitTesting(false)
            }
        }
        .frame(width: 16, height: 16)
#else
        Image(systemName: isHTTPS ? "lock.fill" : "globe")
            .font(.system(size: isHTTPS ? 10.5 : 12, weight: .medium))
            .foregroundStyle(Color.ink2)
            .frame(width: 16, height: 16)
            .allowsHitTesting(false)
#endif
    }

    private func beginEditing() {
        draft = webTab.address
        editing = true
        focused = true
        onEditingChanged(true)
    }

    private func cancelEditing() {
        editing = false
        focused = false
        draft = webTab.address
        onEditingChanged(false)
    }

    private func commit() {
        guard let url = WebTab.address(draft) else {
            cancelEditing()
            return
        }
        webTab.open(url)
        nav.saveTabs()
        editing = false
        focused = false
        onEditingChanged(false)
    }
}
