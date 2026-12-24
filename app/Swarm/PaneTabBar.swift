import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Tab 1 · Single-row minimal inline tab strip for the right pane.
// - Zero tabs open -> this strip is not mounted at all (pure Overview top bar).
// - Mac & iPad: pinned Overview icon outside the horizontal ScrollView + sleek inline tab pills
//   directly inside the single-row top bar.
// - iPhone: compact horizontal capsule strip below the top bar when tabs are open.

struct PaneInlineTabStrip: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let shown: Nav.Pane
    let tabs: [PaneTab]
    var fileController: FileViewerController? = nil
    var onArtifactReload: () -> Void = {}
    var onFileReload: () -> Void = {}

    private var isOverviewActive: Bool { shown == .members }
    private var activeTabID: String? { nav.activePaneTab(in: scopeID)?.id }

    var body: some View {
        HStack(spacing: 6) {
            overviewButton

            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(tabs) { tab in
                            let active = activeTabID == tab.id
                            PaneTabPill(
                                tab: tab,
                                scopeID: scopeID,
                                title: tabTitle(tab),
                                isActive: active,
                                compact: false,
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
                                onFileReload: active ? onFileReload : nil
                            )
                            .id(tab.id)
                        }
                    }
                    .padding(.vertical, 1)
                }
                .onChange(of: activeTabID) { _, next in
                    guard let next else { return }
                    withAnimation(Motion.quick) {
                        proxy.scrollTo(next, anchor: .center)
                    }
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var overviewButton: some View {
        Button {
            dismissKeyboard()
            nav.pane = .members
        } label: {
            Image(systemName: "rectangle.stack")
                .font(.system(size: PaneSafariBar.iconSize - 1, weight: isOverviewActive ? .semibold : .medium))
                .foregroundStyle(isOverviewActive ? Color.primary : Color.ink2)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .background(
                    isOverviewActive ? Color.pillFill : Color.clear,
                    in: RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                        .strokeBorder(isOverviewActive ? Color.cardHairline : Color.clear, lineWidth: 0.75)
                )
                .hitArea(.rect)
        }
        .buttonStyle(.plain)
        .help("Overview")
        .accessibilityLabel("Overview")
    }

    private func tabTitle(_ tab: PaneTab) -> String {
        PaneTabLabel.title(for: tab, scopeID: scopeID, model: model, nav: nav)
    }
}

/// iPhone compact horizontal capsule strip rendered beneath the top bar only when open tabs exist.
struct PhonePaneTabStrip: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let scopeID: String
    let shown: Nav.Pane

    static let height: CGFloat = 38

    private var tabs: [PaneTab] { nav.openPaneTabs(in: scopeID) }
    private var isOverviewActive: Bool { shown == .members }
    private var activeTabID: String? { nav.activePaneTab(in: scopeID)?.id }

    var body: some View {
        if !tabs.isEmpty {
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        Button {
                            dismissKeyboard()
                            nav.pane = .members
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "rectangle.stack")
                                    .font(.system(size: 12, weight: isOverviewActive ? .semibold : .medium))
                                Text("Overview")
                                    .font(.system(size: 13, weight: isOverviewActive ? .semibold : .medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(isOverviewActive ? Color.primary : Color.ink2)
                            .padding(.horizontal, 10)
                            .frame(height: 28)
                            .background(
                                isOverviewActive ? Color.pillFill : Color.clear,
                                in: RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                                    .strokeBorder(isOverviewActive ? Color.cardHairline : Color.clear, lineWidth: 0.75)
                            )
                            .hitArea(.rect)
                        }
                        .buttonStyle(.plain)
                        .id("overview")

                        ForEach(tabs) { tab in
                            let active = activeTabID == tab.id
                            PaneTabPill(
                                tab: tab,
                                scopeID: scopeID,
                                title: PaneTabLabel.title(for: tab, scopeID: scopeID, model: model, nav: nav),
                                isActive: active,
                                compact: true,
                                onSelect: { nav.selectPaneTab(tab, in: scopeID) },
                                onClose: {
                                    withAnimation(Motion.quick) {
                                        nav.closePaneTab(tab, in: scopeID)
                                    }
                                }
                            )
                            .id(tab.id)
                        }
                    }
                    .padding(.horizontal, MembersView.topBarHorizontalPad)
                }
                .onChange(of: activeTabID) { _, next in
                    withAnimation(Motion.quick) {
                        proxy.scrollTo(next ?? "overview", anchor: .center)
                    }
                }
            }
            .frame(height: Self.height)
        }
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
    let tab: PaneTab
    let active: Bool

    var body: some View {
        switch tab {
        case .member(let id):
            AgentIcon(look: model.look(of: id), size: 15, state: model.agentState(id) ?? .idle)
        default:
            Image(systemName: tab.symbolName)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(active ? Color.primary : Color.ink2)
        }
    }
}

private struct PaneTabPill: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let tab: PaneTab
    let scopeID: String
    let title: String
    let isActive: Bool
    let compact: Bool
    var fileController: FileViewerController? = nil
    let onSelect: () -> Void
    let onClose: () -> Void
    var onCloseOthers: (() -> Void)? = nil
    var onArtifactReload: (() -> Void)? = nil
    var onFileReload: (() -> Void)? = nil

    @State private var hovering = false

    private var pillHeight: CGFloat {
#if os(macOS)
        compact ? 28 : PaneSafariBar.circleSize - 2
#else
        compact ? 28 : 34
#endif
    }

    private var showClose: Bool {
#if os(macOS)
        isActive || hovering
#else
        true
#endif
    }

    var body: some View {
        HStack(spacing: 5) {
            Button(action: onSelect) {
                HStack(spacing: 5) {
                    PaneTabGlyph(tab: tab, active: isActive)
                    Text(title)
                        .font(.system(size: compact ? 13 : PaneSafariBar.labelSize - 0.5, weight: isActive ? .semibold : .medium))
                        .foregroundStyle(isActive ? Color.primary : Color.ink2)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: compact ? 132 : 148, alignment: .leading)
                }
                .hitArea(.rect)
            }
            .buttonStyle(.plain)

            if showClose {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 18, height: 18)
                        .background(
                            hovering ? Color.primary.opacity(0.08) : Color.clear,
                            in: Circle()
                        )
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .help("Close Tab")
                .accessibilityLabel("Close \(title)")
            }
        }
        .padding(.leading, 9)
        .padding(.trailing, showClose ? 5 : 9)
        .frame(height: pillHeight)
        .background(
            isActive ? Color.pillFill : (hovering ? Color.primary.opacity(0.035) : Color.clear),
            in: RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                .strokeBorder(isActive ? Color.cardHairline : Color.clear, lineWidth: 0.75)
        )
        .onHover { hovering = $0 }
        .contextMenu {
            tabContextMenu
        }
    }

    @ViewBuilder
    private var tabContextMenu: some View {
        switch tab {
        case .file(let ref):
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
        case .member, .desktop:
            EmptyView()
        }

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

/// Compact overflow menu (`⋯`) for file actions (Find, Outline, Wrap, Copy, Share, Reload) when the
/// inline tab strip replaces the centered `FileCapsule` in the single-row top bar.
struct FileOverflowMenuButton: View {
    let ref: FileRef
    let controller: FileViewerController
    let onReload: () -> Void

    var body: some View {
        Menu {
            if controller.activeMember != nil {
                Button { controller.onBackToArchive?() } label: {
                    Label("Back to Archive", systemImage: "chevron.left")
                }
                Divider()
            }
            if controller.supportsSearch {
                Button { controller.onCommand?("find") } label: {
                    Label("Find in File", systemImage: "magnifyingglass")
                }
            }
            if controller.showsOutline {
                Button { controller.onCommand?("toc") } label: {
                    Label("Outline", systemImage: "list.bullet.indent")
                }
            }
            if controller.showsWrapToggle {
                Button { controller.onCommand?("toggleWrap") } label: {
                    Label("Wrap Lines", systemImage: controller.wrap ? "checkmark" : "text.alignleft")
                }
            }
            if controller.supportsSearch || controller.showsOutline || controller.showsWrapToggle {
                Divider()
            }
            Button { Pasteboard.string = ref.reference } label: {
                Label("Copy Path", systemImage: "doc.on.doc")
            }
            if let text = controller.copyableText, !text.isEmpty {
                Button { Pasteboard.string = text } label: {
                    Label("Copy Content", systemImage: "doc.on.clipboard")
                }
            } else if let image = controller.copyableImage {
                Button { Pasteboard.copy(image) } label: {
                    Label("Copy Image", systemImage: "photo.on.rectangle")
                }
            }
            if let onShare = controller.onShare, !controller.isDir {
                Button(action: onShare) {
                    Label("Share", systemImage: "square.and.arrow.up")
                }
            }
            Divider()
            Button(action: onReload) {
                Label("Reload", systemImage: "arrow.clockwise")
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: PaneSafariBar.iconSize - 1, weight: .semibold))
                .foregroundStyle(Color.primary)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle)
        }
        .modifier(QuietMenu())
        .help("File Actions")
        .accessibilityLabel("File Actions")
    }
}
