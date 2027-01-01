import AgentixCore
import SwiftUI

/// Pure manual-ordered 2-level pin tree sidebar (RFC flat-agent-model):
/// Everything, fixed pages (Wiki / Environment / Channels), followed directly by top-level pinned chats
/// and their 1-level indented pinned children. No Pinned/Section/Recent/Archived headers.
/// Same-level drag-to-reorder calls `POST /v1/pins/reorder`; cross-level drops set pin and order together.
/// Folding is synced server-side via `pin_folded`; a folded host hides its children completely.
struct ThreadsView: View {
    @Environment(AppModel.self) private var model
    let open: (String) -> Void
    /// A column that is always visible (iPad, Mac): the system's sidebar look and selection.
    var sidebar = false
    @State private var drag = PinDrag()
    @State private var query = ""
    @State private var searchPresented = false
    @State private var scope: SearchScope = .all
    private enum SearchScope: Hashable { case all, messages, archived }
    @State private var contentHits: [SearchHit] = []
    @State private var contentSearching = false
    @State private var searchFailed = false
    @State private var searchAttempt = 0

    private struct SearchRequest: Hashable {
        let term: String
        let scope: SearchScope
        let attempt: Int
    }
    /// Every board agent, pinned or not, so a search finds one by its name or task title.
    @State private var boardAgents: [BoardAgent] = []
    @Environment(Nav.self) private var nav
    private var selection: String? { nav.current }
    @FocusState private var searching: Bool
#if os(iOS)
    @State private var editMode: EditMode = .inactive
    private var isReordering: Bool { editMode.isEditing }
#else
    private var isReordering: Bool { false }
#endif

    private var searchingNow: Bool {
        !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || scope == .archived
    }

    private func matchesQuery(_ s: SessionSummary) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return true }
        return Fuzzy.score(q, plain(s.title)) != nil
            || s.preview.localizedCaseInsensitiveContains(q)
            || (s.cwd ?? "").localizedCaseInsensitiveContains(q)
            || (model.boardIDs[s.id].map { Fuzzy.score(q, $0) != nil } ?? false)
    }

    private struct RenderedRow: Identifiable, Equatable {
        let treeRow: SidebarFolds.TreeRow
        let session: SessionSummary
        let children: [SessionSummary]
        let expanded: Bool

        var id: String { treeRow.id }
    }

    /// Temporary hover expansion is local to the drag, including on cancellation.
    private var renderedRows: [RenderedRow] {
        var out: [RenderedRow] = []
        let searching = searchingNow
        if searching && scope != .all { return [] }
        for host in model.topLevelPins {
            let kids = model.pinnedChildren(of: host.id)
            if searching {
                let hostMatches = matchesQuery(host)
                let matchingKids = kids.filter(matchesQuery)
                guard hostMatches || !matchingKids.isEmpty else { continue }
                out.append(RenderedRow(treeRow: .top(host.id), session: host, children: kids, expanded: true))
                for child in matchingKids {
                    out.append(RenderedRow(treeRow: .child(id: child.id, hostID: host.id), session: child, children: [], expanded: true))
                }
            } else {
                let expanded = drag.expanded.contains(host.id) || SidebarFolds.isExpanded(folded: host.isFolded, searching: false)
                out.append(RenderedRow(treeRow: .top(host.id), session: host, children: kids, expanded: expanded))
                let shownIDs = Set(SidebarFolds.shownChildren(kids.map(\.id), expanded: expanded))
                for child in kids where shownIDs.contains(child.id) {
                    out.append(RenderedRow(treeRow: .child(id: child.id, hostID: host.id), session: child, children: [], expanded: true))
                }
            }
        }
        return out
    }

    var body: some View {
        let _ = Perf.count("body.ThreadsView")
        let rows = renderedRows
        chatList(rows: rows)
            .onAppear {
                if sidebar { nav.keys.sidebarVisible = true }
                syncReorderingOnAppear(canReorder: !searchingNow && rows.count >= 2)
            }
            .onDisappear {
                if sidebar { nav.keys.sidebarVisible = false }
                exitReordering(animated: false)
            }
#if os(macOS)
            .searchable(text: $query, isPresented: $searchPresented, placement: .sidebar)
#else
            .searchable(text: $query, isPresented: $searchPresented)
#endif
            .searchFocused($searching)
            .searchScopes($scope, activation: .onSearchPresentation) {
                Text("All").tag(SearchScope.all)
                Text("Messages").tag(SearchScope.messages)
                Text("Archived").tag(SearchScope.archived)
            }
            .onChange(of: searchPresented) { _, presented in
                if !presented { scope = .all }
            }
            .task(id: SearchRequest(term: query, scope: scope, attempt: searchAttempt)) {
                contentHits = []
                searchFailed = false
                let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
                guard scope != .archived, trimmed.count >= (scope == .messages ? 1 : 2) else {
                    contentSearching = false
                    return
                }
                contentSearching = true
                defer { if !Task.isCancelled { contentSearching = false } }
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
                do {
                    let hits = try await model.api.searchSessions(trimmed, limit: 20, bodiesOnly: scope == .messages)
                    if !Task.isCancelled { contentHits = hits }
                } catch {
                    if !Task.isCancelled { searchFailed = true }
                }
            }
            .onChange(of: nav.keys.searchFocus) { _, _ in searching = true }
            .onChange(of: searchingNow) { _, isSearching in
                guard isSearching else { return }
                exitReordering(animated: true)
                boardAgents = Mentions.cachedAgents
                Task {
                    await Mentions.refresh(model)
                    boardAgents = Mentions.cachedAgents
                }
            }
            .onChange(of: nav.drawer) { _, drawer in
                if !sidebar, drawer != .threads { exitReordering(animated: false) }
            }
            .onChange(of: rows.count) { _, count in
                if count < 2 { exitReordering(animated: true) }
            }
            .navigationTitle("Chats")
            .inlineNavigationTitle()
            .refreshable { try? await model.refreshList() }
            .modifier(ReorderBarChrome(canReorder: !searchingNow && rows.count >= 2, isEditing: isReordering, toggle: toggleReordering))
            .modifier(FootChrome(sidebar: sidebar))
            .onChange(of: nav.keys.reorderingSidebar) { _, want in
                syncReorderingFromNav(want, canReorder: !searchingNow && rows.count >= 2)
            }
    }

    private func toggleReordering() {
#if os(iOS)
        withAnimation(Motion.standard) {
            let next = !editMode.isEditing
            editMode = next ? .active : .inactive
            nav.keys.reorderingSidebar = next
        }
#endif
    }

    private func exitReordering(animated: Bool) {
        drag.reset()
#if os(iOS)
        guard editMode.isEditing || nav.keys.reorderingSidebar else { return }
        if animated {
            withAnimation(Motion.standard) {
                editMode = .inactive
                nav.keys.reorderingSidebar = false
            }
        } else {
            editMode = .inactive
            nav.keys.reorderingSidebar = false
        }
#endif
    }

    private func syncReorderingOnAppear(canReorder: Bool) {
#if os(iOS)
        guard nav.keys.reorderingSidebar else { return }
        if canReorder {
            editMode = .active
        } else {
            nav.keys.reorderingSidebar = false
        }
#endif
    }

    private func syncReorderingFromNav(_ want: Bool, canReorder: Bool) {
#if os(iOS)
        if want && !canReorder {
            nav.keys.reorderingSidebar = false
            if editMode.isEditing {
                withAnimation(Motion.standard) { editMode = .inactive }
            }
            return
        }
        guard editMode.isEditing != want else { return }
        withAnimation(Motion.standard) {
            editMode = want ? .active : .inactive
        }
#endif
    }

    private struct ListAnimationSignature: Equatable {
        let folded: [String]
        let rows: [String]
        let agents: [String]
        let remote: [String]
        let searching: Bool
    }

    private enum OverlayState: Equatable {
        case none, loading, empty, disconnected, searching, noResults
    }

    private var foldStateSignature: [String] {
        model.topLevelPins.filter(\.isFolded).map(\.id)
    }

    @ViewBuilder
    private func chatList(rows: [RenderedRow]) -> some View {
        let localIDs = Set(rows.map(\.id) + [model.homeSessionID].compactMap { $0 })
        let nameHits = searchingNow && scope != .messages ? agentHits(excluding: localIDs) : []
        let shownIDs = localIDs.union(nameHits.map(\.id))
        let remoteHits = searchingNow && scope != .archived ? contentHits.filter {
            scope == .messages || ($0.sourceId != nil && $0.source != "title") || !shownIDs.contains($0.id)
        } : []
        let hostOfSelection = selection.flatMap { model.hostSessionID(of: $0) }
        let editing = isReordering
        let listSig = ListAnimationSignature(
            folded: foldStateSignature,
            rows: rows.map(\.id),
            agents: nameHits.map(\.id),
            remote: remoteHits.map(\.id),
            searching: searchingNow
        )
        let overlayState: OverlayState = {
            if !model.loadedOnce, model.lastError == nil { return .loading }
            if model.loadedOnce, model.sessions.isEmpty, !searchingNow { return .empty }
            if model.lastError != nil, !model.connected, model.sessions.isEmpty { return .disconnected }
            if searchingNow, !searchFailed, rows.isEmpty, nameHits.isEmpty, remoteHits.isEmpty {
                return contentSearching ? .searching : .noResults
            }
            return .none
        }()
        listView(rows: rows, agentHits: nameHits, remoteHits: remoteHits, hostOfSelection: hostOfSelection, editing: editing)
            .modifier(ListLook(sidebar: sidebar))
            .animatedList(listSig)
            .environment(\.defaultMinListRowHeight, 0)
            .environment(\.defaultMinListHeaderHeight, 0)
            .overlay {
                Group {
                    switch overlayState {
                    case .loading, .searching:
                        WaitSpinner()
                            .transition(.opacity)
                    case .empty:
                        ContentUnavailableView("No pinned chats", systemImage: "pin")
                            .transition(.arrive)
                    case .disconnected:
                        ContentUnavailableView("Not connected", systemImage: "network.slash", description: Text(model.lastError ?? ""))
                            .transition(.arrive)
                    case .noResults:
                        if scope == .archived && query.trimmingCharacters(in: .whitespaces).isEmpty {
                            ContentUnavailableView("No archived chats", systemImage: "archivebox")
                                .transition(.arrive)
                        } else {
                            ContentUnavailableView.search(text: query)
                                .transition(.arrive)
                        }
                    case .none:
                        EmptyView()
                    }
                }
                .animatedSwap(overlayState)
            }
    }

    /// Board agents outside the pinned list whose name or task title matches, best match first.
    /// Typing `"archived"` / `"已归档"` (optionally followed by a filter term) surfaces archived
    /// agents sorted by most recently archived while keeping regular matches available.
    private func agentHits(excluding shown: Set<String>) -> [SearchHit] {
        let q = query.trimmingCharacters(in: .whitespaces)
        var seen = shown
        let parsed = ArchiveUndo.parseArchivedSearch(scope == .archived ? "archived " + q : q)
        var out: [SearchHit] = []
        if parsed.isArchivedQuery {
            let bySession = Dictionary(boardAgents.compactMap { a in a.session.map { ($0, a) } },
                                       uniquingKeysWith: { a, _ in a })
            let archivedIDs: Set<String> = model.loadedOnce
                ? model.archivedSessions
                : Set(boardAgents.compactMap { a -> String? in
                    guard let conv = a.session, a.isArchived || model.archivedSessions.contains(conv) else { return nil }
                    return conv
                }).union(model.archivedSessions)
            let entries: [ArchiveUndo.Entry] = archivedIDs.compactMap { conv in
                guard !seen.contains(conv) else { return nil }
                let board = bySession[conv]
                let label = board?.label ?? AgentFacts(id: conv, model: model).name
                if !parsed.filterTerm.isEmpty {
                    let fields = [label, board?.name ?? "", plain(board?.briefTitle ?? "")]
                    guard Fuzzy.score(parsed.filterTerm, fields) != nil else { return nil }
                }
                let archivedAt = max(board?.archivedAt ?? 0, model.localArchivedAt[conv] ?? 0)
                return ArchiveUndo.Entry(
                    id: conv,
                    label: label,
                    archivedAt: archivedAt,
                    lastWork: board?.lastWork ?? 0
                )
            }
            for entry in ArchiveUndo.sortEntries(entries).prefix(20) {
                guard seen.insert(entry.id).inserted else { continue }
                let board = bySession[entry.id]
                let archivedSeconds = entry.archivedAt > 1e11 ? entry.archivedAt / 1000 : entry.archivedAt
                let ts = archivedSeconds > 0 ? archivedSeconds : entry.lastWork
                out.append(SearchHit(
                    id: entry.id,
                    title: entry.label,
                    snippet: plain(board?.briefTitle ?? ""),
                    ts: ts
                ))
            }
            if scope == .archived || !parsed.filterTerm.isEmpty {
                return out
            }
        }
        let scored: [(Int, SearchHit)] = boardAgents.compactMap { a in
            guard let conv = a.session, seen.insert(conv).inserted,
                  let score = Fuzzy.score(q, [a.label, a.name, plain(a.briefTitle)]) else { return nil }
            return (score, SearchHit(id: conv, title: a.label, snippet: plain(a.briefTitle), ts: a.lastWork ?? 0))
        }
        out.append(contentsOf: scored.sorted { $0.0 != $1.0 ? $0.0 > $1.0 : $0.1.ts > $1.1.ts }.prefix(8).map(\.1))
        return out
    }

    @ViewBuilder
    private func listView(
        rows: [RenderedRow],
        agentHits: [SearchHit],
        remoteHits: [SearchHit],
        hostOfSelection: String?,
        editing: Bool
    ) -> some View {
        let tree = model.pinTree(rows: rows.map(\.treeRow))
        let core = List {
            Section {
                if let home = model.homeSession {
                    SidebarRow(session: home, selected: selection == home.id, sidebar: sidebar,
                               reordering: false, open: {
                        guard !editing, !nav.isIgnoringDrawerTap else { return }
                        open(home.id)
                    }, fold: nil) { AgentMenu(id: home.id) }
#if os(macOS)
                    .id(home.id)
#endif
                    .modifier(RowChrome(sidebar: sidebar))
                    .deleteDisabled(true)
                    .moveDisabled(true)
                }
                ForEach(Page.allCases, id: \.self) { page in
                    PageRow(page: page, selected: nav.page == page, reordering: editing) {
                        guard !editing, !nav.isIgnoringDrawerTap else { return }
                        nav.openPage(page)
                    }
                    .modifier(RowChrome(
                        sidebar: sidebar,
                        extraBottom: (!sidebar && !rows.isEmpty && page == Page.allCases.last) ? RowMetrics.phoneSectionGap : 0
                    ))
                    .deleteDisabled(true)
                    .moveDisabled(true)
                }
            }

            if !rows.isEmpty {
                Section {
                    ForEach(rows) { entry in
                        Group {
                            switch entry.treeRow {
                            case .top:
                                let shownIDs = SidebarFolds.shownChildren(entry.children.map(\.id), expanded: entry.expanded)
                                let selected = SidebarFolds.selectsParent(
                                    entry.session.id,
                                    selection: selection,
                                    hostOfSelection: hostOfSelection,
                                    shownChildren: shownIDs
                                )
                                SidebarRow(
                                    session: entry.session,
                                    selected: selected,
                                    sidebar: sidebar,
                                    reordering: editing,
                                    open: {
                                        guard !editing, !nav.isIgnoringDrawerTap else { return }
                                        open(entry.session.id)
                                    },
                                    fold: (editing || entry.children.isEmpty) ? nil : RowFold(expanded: entry.expanded) {
                                        guard !editing, !nav.isIgnoringDrawerTap else { return }
                                        Haptics.selection()
                                        withAnimation(Motion.standard) {
                                            Task { await model.toggleFold(entry.session.id) }
                                        }
                                    }
                                ) { AgentMenu(id: entry.session.id) }

                            case .child:
                                PinnedChildRow(
                                    session: entry.session,
                                    selected: selection == entry.session.id,
                                    reordering: editing
                                ) {
                                    guard !editing, !nav.isIgnoringDrawerTap else { return }
                                    open(entry.session.id)
                                }
                            }
                        }
                        .modifier(PinRowChrome(surface: PinSurface(
                            id: entry.id, tree: tree, folded: !entry.expanded, drag: drag,
                            commit: { drop in
                                guard !searchingNow else { return }
                                nav.commitPinMove(drop, in: tree, model: model)
                            }
                        ), searching: searchingNow, editing: editing))
                        .modifier(RowChrome(sidebar: sidebar))
                        .swipeActions(edge: .trailing) {
                            if !editing && !entry.session.isSubagent {
                                let unread = model.hasUnread(entry.id)
                                Button { model.toggleUnread(entry.id) } label: {
                                    Label(unread ? "Mark as Read" : "Mark as Unread",
                                          systemImage: unread ? "envelope.open" : "envelope.badge")
                                }
                                .tint(Color.accentColor)
                            }
                        }
                        .swipeActions(edge: .leading, allowsFullSwipe: true) {
                            if !editing && !entry.session.isSubagent {
                                Button {
                                    nav.archive(entry.id, model: model)
                                } label: {
                                    Label(Cmd.archive.title, systemImage: Cmd.archive.symbol)
                                }
                                .tint(.orange)
                            }
                        }
                        .deleteDisabled(true)
                    }
                }
            }

            if !agentHits.isEmpty {
                Section {
                    ForEach(agentHits) { hit in
                        SearchHitRow(hit: hit, query: query, selected: hit.id == selection) {
                            guard !nav.isIgnoringDrawerTap else { return }
                            open(hit.id)
                        }
                        .modifier(RowChrome(sidebar: sidebar))
                        .contextMenu { AgentMenu(id: hit.id) }
                        .deleteDisabled(true)
                    }
                } header: {
                    SectionHeader(title: scope == .archived ? "Archived" : "Agents", sidebar: sidebar)
                }
            }

            if searchingNow && (searchFailed || !remoteHits.isEmpty) {
                Section {
                    if searchFailed {
                        Button {
                            searchAttempt += 1
                        } label: {
                            Label("Retry Message Search", systemImage: "arrow.clockwise")
                        }
                        .modifier(RowChrome(sidebar: sidebar))
                    }
                    ForEach(remoteHits) { hit in
                        SearchHitRow(hit: hit, query: query, selected: hit.id == selection) {
                            guard !nav.isIgnoringDrawerTap else { return }
                            nav.prepareDestination(hit.id) { [open, query] nav in
                                open(hit.id)
                                if hit.source != "title" {
                                    nav.keys.messageTarget = nav.target(from: hit.id, message: hit.sourceId, query: query)
                                }
                            }
                        }
                        .modifier(RowChrome(sidebar: sidebar))
                        .contextMenu { AgentMenu(id: hit.id) }
                        .deleteDisabled(true)
                    }
                } header: {
                    SectionHeader(title: "Messages", sidebar: sidebar)
                }
            }
        }
#if os(iOS)
        core
            .environment(\.editMode, $editMode)
            .onChange(of: editMode) { _, mode in
                if !mode.isEditing { drag.reset() }
                if nav.keys.reorderingSidebar != mode.isEditing {
                    nav.keys.reorderingSidebar = mode.isEditing
                }
            }
#else
        ScrollViewReader { reader in
            core.background {
                if sidebar, !searchingNow, !searching {
                    MacPinKeys(nav: nav, model: model, tree: tree, open: open, reader: reader)
                }
            }
        }
#endif
    }

}

private struct PinRowChrome: ViewModifier {
    @Environment(AppModel.self) private var model
    let surface: PinSurface
    let searching: Bool
    let editing: Bool

    func body(content: Content) -> some View {
        HStack(spacing: 0) {
            content
#if os(iOS)
            if editing {
                Image(systemName: "line.3.horizontal")
                    .font(.system(size: RowMetrics.reorderGripSize, weight: .medium))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .frame(width: RowMetrics.reorderGripWidth)
                    .accessibilityHidden(true)
            }
#endif
        }
        .contextMenu {
            if !editing { AgentMenu(id: surface.id) }
            if !editing, !searching, surface.tree.adjacentMove(surface.id, by: -1) != nil
                || surface.tree.adjacentMove(surface.id, by: 1) != nil {
                Menu("Move Pin", systemImage: "arrow.up.arrow.down") { moveButtons }
            }
        }
        .accessibilityActions { if !searching { moveButtons } }
#if os(macOS)
        .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow]) { key in
            guard !searching else { return .ignored }
            if key.modifiers == .option && (key.key == .upArrow || key.key == .downArrow),
               let drop = surface.tree.adjacentMove(surface.id, by: key.key == .upArrow ? -1 : 1) {
                surface.commit(drop)
                return .handled
            }
            guard key.modifiers.isEmpty, key.key == .leftArrow || key.key == .rightArrow,
                  surface.tree.children[surface.id]?.isEmpty == false,
                  surface.folded == (key.key == .rightArrow) else { return .ignored }
            Task { await model.setFolded(surface.id, folded: key.key == .leftArrow) }
            return .handled
        }
        .modifier(MacPinDragTarget(surface: surface, enabled: !searching))
#else
        .background {
            if editing && !searching { surface }
        }
#endif
        .overlay {
            if let drop = surface.drag.preview {
                switch drop.marker {
                case .highlight(let id) where id == surface.id:
                    let shape = RoundedRectangle(cornerRadius: RowMetrics.radius, style: .continuous)
                    shape.fill(Color.accentColor.opacity(0.16))
                        .overlay { shape.strokeBorder(Color.accentColor, lineWidth: 2) }
                        .allowsHitTesting(false)
                case .before(let id) where id == surface.id:
                    line(drop).frame(maxHeight: .infinity, alignment: .top)
                case .after(let id) where id == surface.id:
                    line(drop).frame(maxHeight: .infinity, alignment: .bottom)
                default: EmptyView()
                }
            }
        }
    }

    @ViewBuilder private var moveButtons: some View {
        if let up = surface.tree.adjacentMove(surface.id, by: -1) {
            Button("Move Up", systemImage: "arrow.up") { surface.commit(up) }
        }
        if let down = surface.tree.adjacentMove(surface.id, by: 1) {
            Button("Move Down", systemImage: "arrow.down") { surface.commit(down) }
        }
    }

    private func line(_ drop: SidebarFolds.Drop) -> some View {
        Capsule().fill(Color.accentColor)
            .frame(height: 2)
            .allowsHitTesting(false)
            .padding(.leading, drop.hostID == nil ? RowMetrics.lead : RowMetrics.childLead)
    }
}

/// Top-right reorder toggle on iOS / iPadOS (`arrow.up.arrow.down` -> `Done`); the Mac drags rows directly.
private struct ReorderBarChrome: ViewModifier {
    let canReorder: Bool
    let isEditing: Bool
    let toggle: () -> Void

    func body(content: Content) -> some View {
#if os(macOS)
        content
#else
        content.toolbar {
            if isEditing || canReorder {
                ToolbarItem(placement: .barTrailing) {
                    if isEditing {
                        Button("Done", action: toggle)
                            .fontWeight(.semibold)
                    } else {
                        Button(action: toggle) {
                            Image(systemName: "arrow.up.arrow.down")
                        }
                        .accessibilityLabel("Reorder")
                    }
                }
            }
        }
#endif
    }
}

/// Where the foot goes. The iPhone drawer uses the system's bottom bar, with the search field
/// between the buttons (where the system already put it), as in Mail and Notes. The iPad and Mac
/// sidebar keep the search field at the top, which a system bottom bar takes away on the iPad, so
/// they float `SidebarFoot` over the list fading out behind it.
private struct FootChrome: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.settingsOpener) private var openWindow
    let sidebar: Bool

    func body(content: Content) -> some View {
#if os(macOS)
        fadingFoot(content)
#else
        if sidebar {
            fadingFoot(content)
                .ignoresSafeArea(.keyboard, edges: .bottom)
        } else {
            content.toolbar {
                ToolbarItem(placement: .bottomBar) {
                    Button {
                        guard !nav.isIgnoringDrawerTap else { return }
                        model.openSettings(openWindow)
                    } label: { RoundIcon(symbol: "gearshape") }
                        .buttonBorderShape(.circle)
                        .accessibilityLabel("Settings")
                }
                ToolbarItem(placement: .bottomBar) {
                    AttentionJump()
                    ConnectionMenu()
                }
                ToolbarSpacer(.flexible, placement: .bottomBar)
                DefaultToolbarItem(kind: .search, placement: .bottomBar)
            }
        }
#endif
    }

    @State private var footTop: CGFloat?

    private func fadingFoot(_ content: Content) -> some View {
        content
            .scrollEdgeEffectHidden(true, for: .bottom)
            .mask {
                GeometryReader { g in
                    let top = (footTop ?? .greatestFiniteMagnitude) - g.frame(in: .global).minY
                    Self.fade(height: g.size.height, top: top)
                }
                .ignoresSafeArea()
            }
            .safeAreaBar(edge: .bottom) {
                SidebarFoot()
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { footTop = $0 }
            }
    }

    private static func fade(height: CGFloat, top: CGFloat) -> LinearGradient {
        let h = max(height, 1)
        let start = min(max((top - PaneSafariBar.circleSize) / h, 0), 1)
        let end = min(max((top + PaneSafariBar.circleSize) / h, start), 1)
        let at = { (f: CGFloat) in start + (end - start) * f }
        return LinearGradient(stops: [
            .init(color: .black, location: start),
            .init(color: .black.opacity(0.84), location: at(0.25)),
            .init(color: .black.opacity(0.5), location: at(0.55)),
            .init(color: .black.opacity(0.16), location: at(0.82)),
            .init(color: .clear, location: end),
        ], startPoint: .top, endPoint: .bottom)
    }
}

private struct AttentionJump: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    var body: some View {
        let waiting = nav.nextAttention(model, waiting: true)
        let unread = nav.nextAttention(model, waiting: false)
        if let id = waiting ?? unread {
            let title = waiting == nil ? "Next Unread" : "Next Waiting for You"
            Button {
                guard !nav.isIgnoringDrawerTap else { return }
                if let waiting { nav.openWaiting(waiting) }
                else { nav.open(id) }
            } label: {
                Image(systemName: waiting == nil ? "envelope.badge" : "questionmark.bubble")
                    .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                    .glassControl(.circle)
            }
            .buttonStyle(.plain)
            .help(title)
            .accessibilityLabel(title)
        }
    }
}

private struct SidebarFoot: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.settingsOpener) private var openWindow

    var body: some View {
        HStack {
            button("gearshape", label: "Settings") { model.openSettings(openWindow) }
            AttentionJump()
            ConnectionMenu()
            Spacer(minLength: 0)
        }
        .padding(.horizontal, PaneSafariBar.horizontalPad)
        .padding(.bottom, RowMetrics.footBottomPad)
    }

    private func button(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button {
            guard !nav.isIgnoringDrawerTap else { return }
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: PaneSafariBar.iconSize, weight: .medium))
                .foregroundStyle(.primary)
                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                .glassControl(.circle)
        }
        .buttonStyle(.plain)
        .padHoverHighlight()
        .accessibilityLabel(label)
    }
}

/// A pinned child chat, indented 1 level under its top-level host: picking it opens it in the main column.
private struct PinnedChildRow: View {
    @Environment(AppModel.self) private var model
    let session: SessionSummary
    let selected: Bool
    var reordering = false
    let open: () -> Void
    @State private var hovering = false

    private var showingMore: Bool { !reordering && hovering }

    private var trailingClearance: CGFloat {
        showingMore ? RowMetrics.workerActionButtonSize + RowMetrics.actionTrail : RowMetrics.trailing
    }

    var body: some View {
        let _ = Perf.count("body.PinnedChildRow")
        let look = model.look(of: session.id)
        let name = plain(session.title).isEmpty ? "Agent" : plain(session.title)
        let unread = (!selected || model.manualUnread[session.id] == true) && model.isUnread(session)
        let state = model.agentState(session.id)
        let rowLabel = HStack(spacing: 0) {
            AgentIcon(look: look, size: RowMetrics.workerIcon,
                      state: state,
                      unread: unread)
            Text(name)
                .font(.system(size: RowMetrics.childTitleFont, weight: unread ? .semibold : .regular))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
                .padding(.leading, RowMetrics.gap)
            Spacer(minLength: 6)
            if !selected && !showingMore && !reordering && model.drafts.hasDraft(session.id) {
                Image(systemName: "pencil.line")
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                    .accessibilityLabel("Unsent draft")
            }
        }
        .padding(.leading, RowMetrics.childLead)
        .padding(.trailing, trailingClearance)
        .frame(minHeight: RowMetrics.workerHeight)
        .hitArea(.rect)

        ZStack(alignment: .trailing) {
            if reordering {
                rowLabel
            } else {
                Button(action: open) { rowLabel }
#if os(macOS)
                    .buttonStyle(.plain)
#else
                    .buttonStyle(.borderless)
#endif
            }

            if !reordering {
                Menu { AgentMenu(id: session.id) } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: RowMetrics.actionIconSize, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: RowMetrics.workerActionButtonSize, height: RowMetrics.workerActionButtonSize)
                        .hitArea(.rect)
                }
#if os(macOS)
                .modifier(QuietMenu())
#else
                .menuStyle(.button)
                .buttonStyle(.borderless)
                .menuIndicator(.hidden)
                .padHoverHighlight()
#endif
                .opacity(hovering ? 1 : 0)
                .allowsHitTesting(hovering)
                .accessibilityLabel("More")
                .padding(.trailing, RowMetrics.actionTrail)
            }
        }
        .modifier(RowSelectionBackground(selected: selected, hovering: !reordering && hovering))
        .onHover { hovering = $0 }
        .onChange(of: selected ? (session.unreadAt ?? session.effectiveSortAt) : nil, initial: true) { _, _ in
            if selected, NotificationManager.shared.isSessionActivelyVisible(session.id) {
                model.markReadOnDisplay(session.id)
            }
        }
        .accessibilityLabel(state == .asking ? "\(name), waiting on you" : unread ? "\(name), unread" : name)
    }
}

/// The drawer on iPhone paints its own background; a sidebar column keeps the system material.
private struct ListLook: ViewModifier {
    let sidebar: Bool

    func body(content: Content) -> some View {
        if sidebar {
#if os(macOS)
            content.listStyle(.sidebar)
#else
            content.listStyle(.sidebar).listSectionSpacing(RowMetrics.sectionGap)
#endif
        } else {
            content.listStyle(.plain).scrollContentBackground(.hidden).background(Color.paper)
        }
    }
}

/// Every chat row's list chrome: no system background or separator, platform-tuned insets.
private struct RowChrome: ViewModifier {
    let sidebar: Bool
    var extraBottom: CGFloat = 0

    func body(content: Content) -> some View {
        let side = sidebar ? RowMetrics.sidebarRowSide : RowMetrics.phoneRowSide
        content
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(
                top: RowMetrics.rowVerticalInset,
                leading: side,
                bottom: RowMetrics.rowVerticalInset + extraBottom,
                trailing: side
            ))
            .listRowSeparator(.hidden)
    }
}

/// Wiki, Environment or Channels at the top of the chat list: a symbol where a chat has its avatar, and the name.
private struct PageRow: View {
    let page: Page
    let selected: Bool
    var reordering = false
    let open: () -> Void
    @State private var hovering = false

    var body: some View {
        let rowLabel = HStack(spacing: 0) {
            Image(systemName: page.symbol)
                .font(.system(size: RowMetrics.pageSymbolSize, weight: RowMetrics.pageSymbolWeight))
                .foregroundStyle(selected ? Color.primary : Color.ink2)
                .frame(width: RowMetrics.icon, height: RowMetrics.icon)
                .padding(.leading, RowMetrics.lead)
            Text(page.title)
                .font(.system(size: RowMetrics.titleFont))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
                .padding(.leading, RowMetrics.gap)
            Spacer(minLength: 6)
        }
        .padding(.trailing, RowMetrics.trailing)
        .frame(minHeight: RowMetrics.height)
        .hitArea(.rect)

        Group {
            if reordering {
                rowLabel
            } else {
                Button(action: open) { rowLabel }
#if os(macOS)
                    .buttonStyle(.plain)
#else
                    .buttonStyle(.borderless)
#endif
            }
        }
        .modifier(RowSelectionBackground(selected: selected, hovering: !reordering && hovering))
        .onHover { hovering = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Platform-tuned sidebar spacing and typography:
/// - macOS aligns with native AppKit Source List / macOS Liquid Glass sidebars (Mail, Notes, Finder).
/// - iOS / iPadOS aligns with native touch-friendly sidebars and drawers (>= 44 pt hit targets).
enum RowMetrics {
#if os(macOS)
    static let icon: CGFloat = 20
    static let workerIcon: CGFloat = 18
    static let pageSymbolSize: CGFloat = 14
    static let pageSymbolWeight: Font.Weight = .medium
    static let height: CGFloat = 30
    static let workerHeight: CGFloat = 28
    static let rowVerticalInset: CGFloat = 1
    static let sidebarRowSide: CGFloat = -2
    static let phoneRowSide: CGFloat = 0
    static let lead: CGFloat = 8
    static let gap: CGFloat = 8
    static let trailing: CGFloat = 8
    static let titleFont: CGFloat = 13
    static let childTitleFont: CGFloat = 13
    static let sectionHeaderFont: CGFloat = 11
    static let sectionHeaderTop: CGFloat = 10
    static let sectionHeaderBottom: CGFloat = 3
    static let sectionHeaderSideLeading: CGFloat = -2
    static let sectionHeaderSideTrailing: CGFloat = -6
    static let sectionHeaderPhoneLeading: CGFloat = 0
    static let sectionHeaderPhoneTrailing: CGFloat = 8
    static let phoneSectionGap: CGFloat = 0
    static let searchTitleFont: CGFloat = 13
    static let searchSnippetFont: CGFloat = 12
    static let searchMetaFont: CGFloat = 11
    static let searchVerticalPad: CGFloat = 5
    static let searchIconTopPad: CGFloat = 1
    static let foldWidth: CGFloat = 24
    static let foldChevronInset: CGFloat = 8
    static let foldChevronSize: CGFloat = 10.5
    static let actionButtonSize: CGFloat = 24
    static let workerActionButtonSize: CGFloat = 22
    static let actionIconSize: CGFloat = 12.5
    static let actionTrail: CGFloat = 4
    static let footBottomPad: CGFloat = 12
    static let radius: CGFloat = Corner.row
#else
    static let icon: CGFloat = 28
    static let workerIcon: CGFloat = 24
    static let pageSymbolSize: CGFloat = 19
    static let pageSymbolWeight: Font.Weight = .regular
    static let height: CGFloat = 46
    static let workerHeight: CGFloat = 44
    static let rowVerticalInset: CGFloat = 1.5
    static let sidebarRowSide: CGFloat = 0
    static let phoneRowSide: CGFloat = 12
    static let lead: CGFloat = 10
    static let gap: CGFloat = 12
    static let trailing: CGFloat = 10
    static let titleFont: CGFloat = 17
    static let childTitleFont: CGFloat = 16
    static let sectionHeaderFont: CGFloat = 13
    static let sectionHeaderTop: CGFloat = 10
    static let sectionHeaderBottom: CGFloat = 4
    static let sectionHeaderSideLeading: CGFloat = -4
    static let sectionHeaderSideTrailing: CGFloat = 0
    static let sectionHeaderPhoneLeading: CGFloat = 6
    static let sectionHeaderPhoneTrailing: CGFloat = 12
    static let sectionGap: CGFloat = 16
    static let phoneSectionGap: CGFloat = 14
    static let searchTitleFont: CGFloat = 16
    static let searchSnippetFont: CGFloat = 13
    static let searchMetaFont: CGFloat = 12
    static let searchVerticalPad: CGFloat = 6
    static let searchIconTopPad: CGFloat = 2
    static let foldWidth: CGFloat = 44
    static let foldChevronInset: CGFloat = 14
    static let foldChevronSize: CGFloat = 13
    static let actionButtonSize: CGFloat = 34
    static let workerActionButtonSize: CGFloat = 32
    static let actionIconSize: CGFloat = 14
    static let actionTrail: CGFloat = 4
    static let reorderGripWidth: CGFloat = 36
    static let reorderGripSize: CGFloat = 16
    static let footBottomPad: CGFloat = 10
    static let radius: CGFloat = Corner.tile
#endif
    static var childLead: CGFloat { lead + icon }

    static func fill(selected: Bool, hovering: Bool, activeWindow: Bool = true) -> Color {
        if selected {
            return activeWindow ? Color(.systemFill) : Color(.tertiarySystemFill)
        }
        return hovering ? Color(.quaternarySystemFill) : .clear
    }
}

/// Standard neutral gray rounded-rectangle selection on macOS Source List (softening when the
/// window is inactive) and rounded touch row highlight on iOS / iPadOS.
private struct RowSelectionBackground: ViewModifier {
#if os(macOS)
    @Environment(\.controlActiveState) private var controlActiveState
#endif
    let selected: Bool
    let hovering: Bool

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: RowMetrics.radius, style: .continuous)
#if os(macOS)
        let active = controlActiveState != .inactive
        content.background(RowMetrics.fill(selected: selected, hovering: hovering, activeWindow: active), in: shape)
#else
        content.background(RowMetrics.fill(selected: selected, hovering: hovering), in: shape)
#endif
    }
}

/// The fold chevron at a host row's end: pointing right while folded, down while open.
private struct FoldChevron: View {
    let expanded: Bool
    var size: CGFloat = RowMetrics.foldChevronSize

    var body: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(Color.ink2)
            .rotationEffect(.degrees(expanded ? 90 : 0))
            .animation(Motion.standard, value: expanded)
    }

    static func shows(expanded: Bool, hovering: Bool, selected: Bool = false) -> Bool {
#if os(macOS)
        hovering || selected || !expanded
#else
        true
#endif
    }
}

/// A host row's fold: whether its pinned children show, and the toggle action.
struct RowFold {
    let expanded: Bool
    let toggle: () -> Void
}

/// The end of a host row with pinned children: plain fold chevron only (RFC Section 7: folded hosts
/// never replace the chevron with a child avatar).
private struct FoldControl: View {
    let fold: RowFold
    let hovering: Bool
    var selected = false

    var body: some View {
        Button(action: fold.toggle) {
            FoldChevron(expanded: fold.expanded, size: RowMetrics.foldChevronSize)
                .opacity(FoldChevron.shows(expanded: fold.expanded, hovering: hovering, selected: selected) ? 1 : 0)
                .padding(.trailing, RowMetrics.foldChevronInset)
                .frame(width: RowMetrics.foldWidth, height: RowMetrics.height, alignment: .trailing)
                .hitArea(.rect)
        }
#if os(macOS)
        .buttonStyle(.plain)
#else
        .buttonStyle(.borderless)
        .padHoverHighlight()
#endif
        .accessibilityLabel(fold.expanded ? "Fold pinned chats" : "Expand pinned chats")
    }
}

/// Plain title header for search results (`Agents`, `Messages`).
private struct SectionHeader: View {
    let title: String
    let sidebar: Bool

    var body: some View {
        HStack(spacing: 6) {
            Text(title)
                .font(.system(size: RowMetrics.sectionHeaderFont, weight: .semibold))
                .foregroundStyle(Color.ink2)
                .lineLimit(1)
            Spacer(minLength: 4)
        }
        .textCase(nil)
        .padding(.leading, sidebar ? RowMetrics.sectionHeaderSideLeading : RowMetrics.sectionHeaderPhoneLeading)
        .padding(.trailing, sidebar ? RowMetrics.sectionHeaderSideTrailing : RowMetrics.sectionHeaderPhoneTrailing)
        .padding(.top, RowMetrics.sectionHeaderTop)
        .padding(.bottom, RowMetrics.sectionHeaderBottom)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A top-level pinned chat in the sidebar (Mac, iPad) and drawer (iPhone).
struct SidebarRow<Items: View>: View {
    @Environment(AppModel.self) private var model
    let session: SessionSummary
    let selected: Bool
    var sidebar = true
    var reordering = false
    let open: () -> Void
    var fold: RowFold? = nil
    @ViewBuilder let items: () -> Items
    @State private var hovering = false

    private var unread: Bool { (!selected || model.manualUnread[session.id] == true) && model.isUnread(session) }
    private var showingMore: Bool { !reordering && hovering }

    private var trailingClearance: CGFloat {
        let foldWidth = fold == nil ? 0 : RowMetrics.foldWidth
        if showingMore {
            return RowMetrics.actionButtonSize + (fold == nil ? RowMetrics.actionTrail : foldWidth)
        }
        return fold == nil ? RowMetrics.trailing : foldWidth
    }

    var body: some View {
        let _ = Perf.count("body.SidebarRow")
        let rowLabel = HStack(spacing: 0) {
            AgentIcon(look: model.look(of: session.id), size: RowMetrics.icon,
                      state: model.agentState(session.id),
                      unread: unread)
                .padding(.leading, RowMetrics.lead)
            Text(plain(session.title))
                .font(.system(size: RowMetrics.titleFont, weight: unread ? .semibold : .regular))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
                .padding(.leading, RowMetrics.gap)
            Spacer(minLength: 6)
            if !selected && !showingMore && !reordering && model.drafts.hasDraft(session.id) {
                Image(systemName: "pencil.line")
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                    .accessibilityLabel("Unsent draft")
            }
        }
        .padding(.trailing, trailingClearance)
        .frame(minHeight: RowMetrics.height)
        .hitArea(.rect)

        ZStack(alignment: .trailing) {
            if reordering {
                rowLabel
            } else {
                Button(action: open) { rowLabel }
                    .accessibilityValue(model.agentState(session.id) == .asking ? "Waiting on you" : unread ? "Unread" : "")
#if os(macOS)
                    .buttonStyle(.plain)
#else
                    .buttonStyle(.borderless)
#endif
            }

            if !reordering {
                HStack(spacing: 0) {
                    Menu { items() } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: RowMetrics.actionIconSize, weight: .semibold))
                            .foregroundStyle(Color.ink2)
                            .frame(width: RowMetrics.actionButtonSize, height: RowMetrics.actionButtonSize)
                            .hitArea(.rect)
                    }
#if os(macOS)
                    .modifier(QuietMenu())
#else
                    .menuStyle(.button)
                    .buttonStyle(.borderless)
                    .menuIndicator(.hidden)
                    .padHoverHighlight()
#endif
                    .opacity(hovering ? 1 : 0)
                    .allowsHitTesting(hovering)
                    .accessibilityLabel("More")
                    .padding(.trailing, fold == nil ? RowMetrics.actionTrail : 0)

                    if let fold {
                        FoldControl(fold: fold, hovering: hovering, selected: selected)
                    }
                }
            }
        }
        .modifier(RowSelectionBackground(selected: selected, hovering: !reordering && hovering))
        .onHover { hovering = $0 }
        .onChange(of: selected ? (session.unreadAt ?? session.effectiveSortAt) : nil, initial: true) { _, _ in
            if selected, NotificationManager.shared.isSessionActivelyVisible(session.id) {
                model.markReadOnDisplay(session.id)
            }
        }
    }
}

enum SearchSnippet {
    static func highlight(_ snippet: String, query: String, size: CGFloat) -> AttributedString {
        let clean = plain(snippet)
        var attr = AttributedString(clean)
        let terms = query.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
            .filter { !$0.isEmpty }
        for term in terms {
            var cursor = clean.startIndex
            while cursor < clean.endIndex,
                  let r = clean.range(of: term, options: [.caseInsensitive, .diacriticInsensitive], range: cursor..<clean.endIndex) {
                guard r.upperBound > cursor else { break }
                if let lo = AttributedString.Index(r.lowerBound, within: attr),
                   let hi = AttributedString.Index(r.upperBound, within: attr) {
                    attr[lo..<hi].foregroundColor = Color.accentColor
                    attr[lo..<hi].font = .system(size: size, weight: .semibold)
                }
                cursor = r.upperBound
            }
        }
        return attr
    }
}

/// A full-text match returned by `/v1/search`, shown under Messages below instant local pin matches.
private struct SearchHitRow: View {
    @Environment(AppModel.self) private var model
    let hit: SearchHit
    let query: String
    let selected: Bool
    let open: () -> Void
    @State private var hovering = false

    var body: some View {
        let isArchived = model.archivedSessions.contains(hit.id)
        Button(action: open) {
            HStack(alignment: .top, spacing: 0) {
                AgentIcon(look: model.look(of: hit.id), size: RowMetrics.icon,
                          state: isArchived ? .idle : model.agentState(hit.id),
                          unread: false)
                    .padding(.leading, RowMetrics.lead)
                    .padding(.top, RowMetrics.searchIconTopPad)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(plain(hit.title))
                            .font(.system(size: RowMetrics.searchTitleFont, weight: .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                        if isArchived {
                            Text("Archived")
                                .font(.system(size: RowMetrics.searchMetaFont, weight: .medium))
                                .foregroundStyle(Color.ink2)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Color.pillFill, in: Capsule())
                        }
                        Spacer(minLength: 4)
                        if hit.ts > 0 {
                            Text(ago(hit.ts))
                                .font(.system(size: RowMetrics.searchMetaFont))
                                .foregroundStyle(Color.ink2)
                                .monospacedDigit()
                                .lineLimit(1)
                        }
                    }
                    if !hit.snippet.isEmpty {
                        Text(SearchSnippet.highlight(hit.snippet, query: query, size: RowMetrics.searchSnippetFont))
                            .font(.system(size: RowMetrics.searchSnippetFont))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(2)
                    }
                }
                .padding(.leading, RowMetrics.gap)
                .padding(.trailing, RowMetrics.trailing)
            }
            .padding(.vertical, RowMetrics.searchVerticalPad)
            .frame(minHeight: RowMetrics.height)
            .hitArea(.rect)
        }
#if os(macOS)
        .buttonStyle(.plain)
#else
        .buttonStyle(.borderless)
#endif
        .modifier(RowSelectionBackground(selected: selected, hovering: hovering))
        .onHover { hovering = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
