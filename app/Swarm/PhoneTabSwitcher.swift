import AgentixCore
import SwiftUI

// Proposal B · iPhone single-row Safari-style numbered tab switcher (`[ op | N ]`) +
// floating Liquid Glass dropdown list.
// - Zero tabs open -> trailing slot renders the page's single 44pt Liquid Glass circle (`+`, quick
//   action, reload, `•••`, or `⊞`) with zero tab chrome.
// - 1+ tabs open -> trailing slot groups the page's primary action with the Safari rounded-square
//   tab count glyph `[N]` inside one 88×44pt Liquid Glass capsule (two full 44×44pt HIG slots),
//   keeping every page's native center control intact (Overview centered title, FileCapsule,
//   ArtifactCapsuleMenu, in-place SafariAddressCapsule, Member header) on a single 50pt row.

/// Safari-style rounded square badge (`[4]`) with optional orange asking dot.
struct PhoneTabCountBadge: View {
    let count: Int
    let active: Bool
    var asking: Bool = false

    private var label: String {
        PaneTabStrip.badgeText(for: count)
    }

    private var fontSize: CGFloat {
        count >= 100 ? 8 : (count >= 10 ? 9.5 : 11)
    }

    var body: some View {
        ZStack {
            // Native SF Symbol square shares the exact Liquid Glass glyph pipeline as `+` and `<`,
            // avoiding iOS 27 Shape stroke-compositing drops inside `.glassControl(.capsule)`.
            Image(systemName: "square")
                .font(.system(size: 19.5, weight: .semibold))
                .foregroundStyle(active ? Color.accentColor : Color.primary)

            Text(label)
                .font(.system(size: fontSize, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(active ? Color.accentColor : Color.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.65)
                .padding(.horizontal, 1.5)
                .frame(width: 18, height: 18)
        }
        .frame(width: 21, height: 21)
        .overlay(alignment: .topTrailing) {
            if asking {
                Circle()
                    .fill(Color.orange)
                    .frame(width: 7.5, height: 7.5)
                    .overlay(Circle().stroke(Color.paper, lineWidth: 1.5))
                    .offset(x: 4, y: -4)
                    .transition(.scale(scale: 0.4).combined(with: .opacity))
            }
        }
        .animatedSwap(asking, animation: Motion.pop)
    }
}

/// Computes whether the Safari `[N]` switcher button should display an orange asking indicator.
@MainActor
enum PhoneTabStatus {
    static func hasBackgroundAsking(
        scopeID: String,
        shown: Nav.Pane,
        tabs: [PaneTab],
        model: AppModel
    ) -> Bool {
        guard !scopeID.isEmpty else { return false }
        let shownMemberID: String?
        if case .member(let id) = shown { shownMemberID = id } else { shownMemberID = nil }
        for tab in tabs {
            if case .member(let sid) = tab, sid != shownMemberID, model.agentState(sid) == .asking {
                return true
            }
        }
        if shown != .members {
            return model.peers(for: scopeID).contains { peer in
                guard let conv = peer.session, conv != shownMemberID else { return false }
                return model.agentState(peer) == .asking
            }
        }
        return false
    }
}

/// Shared layout metrics for the iPhone single-row Safari tab switcher (Proposal B).
/// Each half of the paired trailing capsule keeps a full 44×44pt Apple HIG touch target
/// (88pt total, matching iPad `PaneSafariBar.trailingInlineControls`).
@MainActor
enum PhoneTabMetrics {
    static let pairedSlotWidth: CGFloat = PaneSafariBar.circleSize
    static let pairedWidth: CGFloat = PaneSafariBar.circleSize * 2
}

/// Trailing Liquid Glass control on every iPhone right-drawer page:
/// - 0 open tabs -> single 44×44pt circular glass control (`primary(44)`).
/// - 1+ open tabs -> single 88×44pt paired glass capsule `[ primary(44) | [N](44) ]`.
struct PhoneTrailingGlassCluster<Primary: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let scopeID: String
    let shown: Nav.Pane
    @ViewBuilder let primary: (CGFloat) -> Primary

    var body: some View {
        let tabs = scopeID.isEmpty ? [] : nav.openPaneTabs(in: scopeID)
        if tabs.isEmpty {
            primary(PaneSafariBar.circleSize)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle)
        } else {
            let isOpen = nav.isPhoneTabSwitcherVisible(in: scopeID)
            let asking = PhoneTabStatus.hasBackgroundAsking(
                scopeID: scopeID,
                shown: shown,
                tabs: tabs,
                model: model
            )
            HStack(spacing: 0) {
                primary(PhoneTabMetrics.pairedSlotWidth)
                    .frame(width: PhoneTabMetrics.pairedSlotWidth, height: PaneSafariBar.circleSize)
                    .hitArea(.rect)

                Button {
                    dismissKeyboard()
                    withAnimation(reduceMotion ? nil : Motion.surface) {
                        nav.phoneTabSwitcherOpen.toggle()
                    }
                } label: {
                    PhoneTabCountBadge(count: tabs.count, active: isOpen, asking: asking)
                        .frame(width: PhoneTabMetrics.pairedSlotWidth, height: PaneSafariBar.circleSize)
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tabs.count == 1 ? "1 Open Tab" : "\(tabs.count) Open Tabs")
                .accessibilityAddTraits(isOpen ? .isSelected : [])
            }
            .overlay {
                Rectangle()
                    .fill(Color.tabDivider)
                    .frame(width: 0.5, height: 18)
                    .allowsHitTesting(false)
            }
            .frame(width: PhoneTabMetrics.pairedWidth, height: PaneSafariBar.circleSize)
            .glassControl(.capsule)
        }
    }
}

/// Separate icon helper for dropdown rows (keeps `AgentIcon` outside the row's rounded background container).
private struct PhoneTabDropdownGlyph: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let tab: PaneTab

    var body: some View {
        switch tab {
        case .member(let sid):
            AgentIcon(look: model.look(of: sid), size: 28, state: model.agentState(sid) ?? .idle)
                .frame(width: 30, height: 30)
        case .web(let id):
            let isHTTPS = nav.webTabs[id]?.url?.scheme?.lowercased() == "https"
            tile(symbol: isHTTPS ? "lock.fill" : "globe", size: isHTTPS ? 13 : 14.5, tint: Color.ink2)
        case .file(let ref):
            tile(symbol: ref.symbolName, size: 14, tint: Color.accentColor)
        case .artifact(let sid, let relPath):
            let symbol = model.artifacts(for: sid).first(where: { $0.relPath == relPath })?.symbolName
                ?? FileRef(path: relPath).symbolName
            tile(symbol: symbol, size: 14, tint: Color.accentColor)
        case .desktop:
            tile(symbol: "desktopcomputer", size: 14, tint: Color.primary)
        }
    }

    private func tile(symbol: String, size: CGFloat, tint: Color) -> some View {
        Image(systemName: symbol)
            .font(.system(size: size, weight: .medium))
            .foregroundStyle(tint)
            .frame(width: 30, height: 30)
            .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
    }
}

/// Floating Liquid Glass tab switcher popover hosted once at the top of `MembersView`, anchored
/// below the trailing `[N]` button so switching pages never unmounts the menu mid-dismissal.
struct PhoneTabSwitcherDropdown: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let scopeID: String
    let focusID: String
    let shown: Nav.Pane
    let containerSize: CGSize

    @State private var measuredListHeight: CGFloat = 0
    @State private var openedAt: Double = Date().timeIntervalSince1970

    private var tabs: [PaneTab] { nav.openPaneTabs(in: scopeID) }
    private var activeTabID: String? { nav.activePaneTab(in: scopeID)?.id }
    private var isOverviewActive: Bool { shown == .members }

    private var cardWidth: CGFloat {
        min(300, max(240, containerSize.width - MembersView.topBarHorizontalPad * 2))
    }

    private var maxListHeight: CGFloat {
        min(340, max(160, containerSize.height * 0.46))
    }

    private var overviewSubtitle: String? {
        let overview = model.resolvedOverview(for: focusID)
        let activeCount = OverviewGrouping.partitionTracks(overview.tracks, now: openedAt).active.count
        let deliverableCount = OverviewGrouping.mergedDeliverables(
            overview: overview,
            localArtifacts: model.artifacts(for: focusID),
            sessionID: focusID
        ).count
        var parts: [String] = []
        if activeCount > 0 {
            parts.append(activeCount == 1 ? "1 active" : "\(activeCount) active")
        }
        if deliverableCount > 0 {
            parts.append(deliverableCount == 1 ? "1 deliverable" : "\(deliverableCount) deliverables")
        }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.popoverScrim
                .ignoresSafeArea()
                .contentShape(.rect)
                .onTapGesture { dismiss() }
                .accessibilityElement()
                .accessibilityLabel("Dismiss Tab Switcher")
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { dismiss() }
                .transition(.opacity)

            card
                .frame(width: cardWidth)
                .padding(.top, MembersView.topBarHeight + 6)
                .padding(.trailing, MembersView.topBarHorizontalPad)
                .accessibilityAction(.escape) { dismiss() }
                .transition(reduceMotion ? .opacity : .scale(scale: 0.92, anchor: .topTrailing).combined(with: .opacity))
        }
        .accessibilityAction(.escape) { dismiss() }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
    }

    private var card: some View {
        VStack(spacing: 0) {
            VStack(spacing: 4) {
                overviewRow

                if !tabs.isEmpty {
                    HStack {
                        Text("Open Tabs")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(Color.ink2)
                        Spacer(minLength: 0)
                        Text("\(tabs.count)")
                            .font(.system(size: 11.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.ink2)
                    }
                    .padding(.horizontal, 8)
                    .padding(.top, 8)
                    .padding(.bottom, 2)

                    let estimatedHeight = CGFloat(tabs.count) * 52 + CGFloat(max(0, tabs.count - 1)) * 3
                    let targetHeight = min(measuredListHeight > 0 ? measuredListHeight : estimatedHeight, maxListHeight)
                    ScrollView(.vertical, showsIndicators: measuredListHeight > maxListHeight) {
                        VStack(spacing: 3) {
                            ForEach(tabs) { tab in
                                tabRow(tab)
                            }
                        }
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                            if abs(height - measuredListHeight) > 0.5 {
                                measuredListHeight = height
                            }
                        }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(height: targetHeight)
                }
            }
            .padding(10)

            Rectangle()
                .fill(Color.cardHairline)
                .frame(height: 0.5)

            footer
        }
        .background(Color.popoverSurface, in: .rect(cornerRadius: Corner.card))
        .glassPanel(.rect(cornerRadius: Corner.card))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.card, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                .allowsHitTesting(false)
        )
        .shadow(color: .black.opacity(0.18), radius: 24, y: 10)
        .animation(reduceMotion ? nil : Motion.standard, value: tabs.map(\.id))
    }

    private var overviewRow: some View {
        Button {
            dismiss()
            nav.pane = .members
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "rectangle.stack")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(isOverviewActive ? Color.accentColor : Color.primary)
                    .frame(width: 30, height: 30)
                    .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))

                VStack(alignment: .leading, spacing: 1.5) {
                    Text("Overview")
                        .font(.system(size: 15, weight: isOverviewActive ? .semibold : .medium))
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                    if let sub = overviewSubtitle {
                        Text(sub)
                            .font(.system(size: 12))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isOverviewActive {
                    Image(systemName: "checkmark")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .background(isOverviewActive ? Color.accentSoft : Color.clear, in: .rect(cornerRadius: Corner.tile))
            .hitArea(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Overview")
        .accessibilityAddTraits(isOverviewActive ? .isSelected : [])
    }

    private func tabRow(_ tab: PaneTab) -> some View {
        let isActive = activeTabID == tab.id
        let title = PaneTabLabel.title(for: tab, scopeID: scopeID, model: model, nav: nav)
        let meta = tabSubtitle(tab)

        return HStack(spacing: 0) {
            Button {
                dismiss()
                nav.selectPaneTab(tab, in: scopeID)
            } label: {
                HStack(spacing: 10) {
                    PhoneTabDropdownGlyph(tab: tab)

                    VStack(alignment: .leading, spacing: 1.5) {
                        Text(title)
                            .font(.system(size: 14.5, weight: isActive ? .semibold : .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        if let sub = meta.text, !sub.isEmpty {
                            HStack(spacing: 5) {
                                if meta.dotOrange {
                                    Circle()
                                        .fill(Color.orange)
                                        .frame(width: 6, height: 6)
                                }
                                Text(sub)
                                    .font(.system(size: 12))
                                    .foregroundStyle(meta.dotOrange ? Color.orange : Color.ink2)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if isActive {
                        Image(systemName: "checkmark")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(Color.accentColor)
                    }
                }
                .padding(.leading, 8)
                .padding(.vertical, 7)
                .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityAddTraits(isActive ? .isSelected : [])

            Button {
                Haptics.selection()
                withAnimation(reduceMotion ? nil : Motion.standard) {
                    nav.closePaneTab(tab, in: scopeID)
                    if nav.openPaneTabs(in: scopeID).isEmpty {
                        nav.phoneTabSwitcherOpen = false
                    }
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 24, height: 24)
                    .background(Color.tabCloseFill, in: Circle())
                    .frame(width: 44, height: 44)
                    .hitArea(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close \(title)")
        }
        .background(isActive ? Color.accentSoft : Color.clear, in: .rect(cornerRadius: Corner.tile))
    }

    private var footer: some View {
        HStack(spacing: 8) {
            Button {
                dismiss()
                nav.openWeb(nil, in: scopeID)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "plus")
                        .font(.system(size: 13.5, weight: .semibold))
                    Text("New Web Page")
                        .font(.system(size: 14, weight: .semibold))
                }
                .foregroundStyle(Color.accentColor)
                .padding(.horizontal, 8)
                .frame(minHeight: 44)
                .hitArea(.rect)
            }
            .buttonStyle(.plain)

            Spacer(minLength: 8)

            if tabs.count >= 2 {
                Button {
                    Haptics.interrupt()
                    withAnimation(reduceMotion ? nil : Motion.standard) {
                        nav.closeAllPaneTabs(in: scopeID)
                        nav.phoneTabSwitcherOpen = false
                    }
                } label: {
                    Text("Close All")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Color.ink2)
                        .padding(.horizontal, 8)
                        .frame(minHeight: 44)
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 2)
    }

    private func tabSubtitle(_ tab: PaneTab) -> (text: String?, dotOrange: Bool) {
        switch tab {
        case .member(let sid):
            switch model.agentState(sid) {
            case .asking:
                return ("Waiting for input", true)
            case .working, .speaking:
                return ("Working", false)
            default:
                return ("Thread", false)
            }
        case .web(let id):
            guard let web = nav.webTabs[id] else { return ("Web Page", false) }
            if web.url == nil { return ("New Page", false) }
            let addr = web.address
            return (addr.isEmpty ? "Web Page" : addr, false)
        case .file(let ref):
            if ref.isArchive { return ("Archive", false) }
            if let lines = ref.lineLabel { return (lines, false) }
            let folder = ((ref.path as NSString).deletingLastPathComponent as NSString).lastPathComponent
            return (folder.isEmpty ? "File" : folder, false)
        case .artifact(let sid, let relPath):
            let needsReview = model.artifacts(for: sid).first(where: { $0.relPath == relPath })?.needsReview == true
            return (needsReview ? "Needs review" : "Artifact", needsReview)
        case .desktop:
            return ("Remote Desktop", false)
        }
    }

    private func dismiss() {
        withAnimation(reduceMotion ? nil : Motion.surface) {
            nav.phoneTabSwitcherOpen = false
        }
    }
}
