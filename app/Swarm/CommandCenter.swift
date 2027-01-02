import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// ⌘K searches message bodies. ⌘P mixes commands, agents and matching messages.
/// In that list, ">" keeps to commands, "@" to agents. Commands act on the agent shown
/// at the left of the field: the conversation the keyboard was in, or an agent picked with ⇥. A
/// command that needs more (a name, a model, a section) carries on in the same field.
struct CommandCenter: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.settingsOpener) private var openWindow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let request: PaletteRequest
    /// The step a key opened it in (⇧⌘R): Esc there closes it instead of going back.
    let step: CommandStep?

    @State private var query: String
    @State private var messagesOnly: Bool
    /// Moves when the field gets a mode prefix (">", "@") that the caret must stay after.
    @State private var prefixSignal: Int
    /// Bumped whenever the search field must take (or re-take) keyboard focus.
    @State private var focusToken = 1
    /// Bumped when an `.input` step pre-fills editable text (e.g. Rename) that starts selected.
    @State private var selectAllToken: Int
    /// Bumped when programmatic text (mode prefix or popped query) should place the caret at end.
    @State private var caretToEndToken: Int
    @State private var picked = 0
    @State private var searchFailed = false
    @State private var searchAttempt = 0

    private struct BodySearch: Equatable {
        var term: String
        var attempt: Int
    }
    @State private var matches: [SearchHit] = []
    @State private var matchedQuery = ""
#if os(macOS)
    @State private var paletteKeys = MacKeyMonitor()
    @State private var escapeSignal = 0
    @State private var windowSignal = 0
#endif
    @State private var moveStep = 0
    @State private var moveSignal = 0
    @State private var target: String?
    @State private var stack: [CommandStep]
    @State private var queries: [String] = []
    @FocusState private var focused: Bool
    /// Recent use, read once when it opens so rows keep their places while he types.
    @State private var usage = RecentUse.all()
    @State private var boardAgents = Mentions.cachedAgents
    @State private var boardLoads = Mentions.loads
    /// The agent rows, built when it opens, when the board list arrives and when ⇥ points it at
    /// another agent; a key only ranks them (: building about 1,000 rows on every key
    /// held the Mac's main thread for a second).
    @State private var index = AgentIndex()
    private let now = Date().timeIntervalSince1970

    init(request: PaletteRequest, step: CommandStep?) {
        self.request = request
        _messagesOnly = State(initialValue: request.messagesOnly)
        self.step = step
        _stack = State(initialValue: step.map { [$0] } ?? [])
        if case .input(_, _, let initial, _)? = step {
            _query = State(initialValue: initial)
            _prefixSignal = State(initialValue: 0)
            _selectAllToken = State(initialValue: initial.isEmpty ? 0 : 1)
            _caretToEndToken = State(initialValue: 0)
        } else {
            let initial = step == nil ? request.prefix : ""
            _query = State(initialValue: initial)
            _prefixSignal = State(initialValue: initial.isEmpty ? 0 : 1)
            _selectAllToken = State(initialValue: 0)
            _caretToEndToken = State(initialValue: initial.isEmpty ? 0 : 1)
        }
    }

    private struct Row: Identifiable {
        enum Kind {
            case agent
            case command(AppCommand)
            case choice(Choice)
        }
        let id: String
        let kind: Kind
        let title: String
        /// More texts the query may match (a command's Chinese names).
        var aliases: [String] = []
        var relation: PaletteRank.Relation = .command
        var detail: String?
        var symbol: String?
        /// Its mark, drawn by the row so only rows on screen read what agents do now.
        var mark: Mark?
        var checked = false
        var archived = false
        var keys: String?
        var message: String?
        var matchedAt: Double?
    }

    private enum Mark {
        case fixed(Look?, AgentState?)
        /// A conversation's mark and state, as the chat list draws it.
        case conversation(String)
        /// A peer of the open chat, in its peer mark.
        case peer(PeerAgent, Look)
    }

    private struct AgentIndex {
        var place = PaletteRank.Place(target: nil)
        var archived: Set<String> = []
        var rows: [Row] = []
        /// `rows` as `PaletteRank` items, for the mixed list and for "@".
        var items: [PaletteRank.Item] = []
        var mentions: [PaletteRank.Item] = []
    }

    private var context: CommandContext {
        CommandContext(nav: nav, model: model, openWindow: openWindow, target: target)
    }

    private var baseDepth: Int { step == nil ? 0 : 1 }

    // MARK: Rows

    private var bodyQuery: String {
        guard stack.isEmpty, messagesOnly || !(query.hasPrefix(">") || query.hasPrefix("@")) else { return "" }
        return query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func searchRow(_ hit: SearchHit) -> Row {
        Row(id: hit.id, kind: .agent, title: hit.title, detail: hit.snippet,
            mark: .conversation(hit.id), archived: index.archived.contains(hit.id),
            message: hit.source == "title" ? nil : hit.sourceId,
            matchedAt: hit.source == "title" ? nil : hit.ts)
    }

    private var rows: [Row] {
        // A similarly named chat or command must never steal Return from a
        // message match, even while the request is still in flight.
        if messagesOnly {
            guard !bodyQuery.isEmpty, matchedQuery == bodyQuery else { return [] }
            return matches.filter { $0.source != "title" }.map(searchRow)
        }
        if let top = stack.last {
            guard case .pick(_, let choices) = top else { return [] }
            let all = choices.map { c in
                Row(id: c.id, kind: .choice(c), title: c.title, detail: c.detail, symbol: c.symbol,
                    mark: c.look == nil && c.state == nil ? nil : .fixed(c.look, c.state), checked: c.checked)
            }
            return PaletteRank.rank(all.map { item($0, uses: 0) }, query: query).map { all[$0] }
        }
        let mode = query.first.flatMap { ">@".contains($0) ? $0 : nil }
        let term = String(query.dropFirst(mode == nil ? 0 : 1)).trimmingCharacters(in: .whitespaces)
        let agents = index.rows
        if mode == "@" {
            return PaletteRank.rank(index.mentions, query: term, mentions: true).map { agents[$0] }
        }
        var commands = commandRows(index.place)
        // With nothing typed, only commands he used lately; every agent.
        if term.isEmpty { commands = commands.filter { usage[$0.id] != nil } }
        var items = commands.map { item($0, uses: PaletteRank.usePoints(usage[$0.id] ?? [], now: now)) }
        if mode != ">" { items += index.items }
        var result = PaletteRank.rank(items, query: term).map { $0 < commands.count ? commands[$0] : agents[$0 - commands.count] }
        guard !bodyQuery.isEmpty, matchedQuery == bodyQuery else { return result }
        var positions = Dictionary(result.indices.map { (result[$0].id, $0) }, uniquingKeysWith: { a, _ in a })
        for hit in matches {
            if let i = positions[hit.id] {
                result[i].detail = hit.snippet
                result[i].message = hit.source == "title" ? nil : hit.sourceId
                result[i].matchedAt = hit.source == "title" ? nil : hit.ts
            } else {
                positions[hit.id] = result.count
                result.append(searchRow(hit))
            }
        }
        return result
    }

    private func item(_ row: Row, uses: Int) -> PaletteRank.Item {
        PaletteRank.Item(texts: [row.title] + row.aliases, relation: row.relation, uses: uses)
    }

    /// Builds `index`: every agent row and its ranking items, from what the app knows now.
    private func buildIndex() {
        Perf.time("palette.index") {
            let place = self.place
            let rows = agentRows(place)
            let ranking = Mentions.Ranking(session: target, model: model, now: now, usage: usage)
            let bySession = Dictionary(boardAgents.compactMap { a in a.session.map { ($0, a) } },
                                       uniquingKeysWith: { a, _ in a })
            let mentions = rows.map { row in
                let board = bySession[row.id]
                let name = board?.name ?? model.boardIDs[row.id] ?? row.aliases.first ?? row.title
                var texts = [row.title] + row.aliases
                if !texts.contains(name) { texts.append(name) }
                if let label = board?.label, !texts.contains(label) { texts.append(label) }
                return ranking.item(name: name, session: row.id, texts: texts, board: board)
            }
            index = AgentIndex(place: place, archived: model.archivedSessions, rows: rows,
                               items: rows.map { item($0, uses: PaletteRank.usePoints(usage[$0.id] ?? [], now: now)) },
                               mentions: mentions)
        }
    }

    /// Where it was opened: the agent at the left of the field, its interacted peers, the chat
    /// list's pins, and whether a page is on screen in the pane.
    private var place: PaletteRank.Place {
        var place = PaletteRank.Place(target: target)
        place.pinned = Set(model.sessions.filter(\.isPinned).map(\.id))
        if let target {
            place.peers = Set(model.peers(for: target).compactMap { $0.isSubagent ? nil : $0.session })
        }
        let paneOnScreen = (nav.split ? nav.showPane : nav.drawer == .swarm) && nav.current != nil && nav.page == nil
        switch nav.pane {
        case .web, .desktop: place.pageOnScreen = paneOnScreen
        default: break
        }
        return place
    }

    private func commandRows(_ place: PaletteRank.Place) -> [Row] {
        let ctx = context
        return Cmd.all.filter { $0.listed && $0.needs(ctx) }.map { c in
            Row(id: "cmd:" + c.id, kind: .command(c), title: c.title(ctx), aliases: c.zh,
                relation: PaletteRank.relation(command: c.id, at: place), symbol: c.symbol, keys: c.glyphs)
        }
    }

    private func agentRows(_ place: PaletteRank.Place) -> [Row] {
        var out: [Row] = []
        var seen = Set<String>()
        if let id = nav.active {
            let peers = model.peers(for: id)
            let looks = model.looks(of: peers, parentID: id)
            for p in peers {
                guard let conv = p.session, !p.isSubagent, seen.insert(conv).inserted else { continue }
                let isArchived = model.archivedSessions.contains(conv)
                var aliases = p.name == p.label ? [] : [p.name]
                if isArchived { aliases += ["Archived", "已归档"] }
                out.append(Row(id: conv, kind: .agent, title: p.label,
                               aliases: aliases,
                               relation: PaletteRank.relation(agent: conv, at: place), detail: p.subtitle.map(plain),
                               mark: .peer(p, looks[p.name] ?? model.look(of: conv)), archived: isArchived))
            }
        }
        let byID = Dictionary(model.sessions.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        for id in nav.order(model, skipFolded: false) where seen.insert(id).inserted {
            if let s = byID[id] {
                let boardID = model.boardIDs[id]
                let title = plain(s.title)
                out.append(Row(id: id, kind: .agent, title: title,
                               aliases: boardID.map { $0 == title ? [] : [$0] } ?? [],
                               relation: PaletteRank.relation(agent: id, at: place), detail: s.folderName,
                               mark: .conversation(id)))
            } else {
                let agent = AgentFacts(id: id, model: model)
                out.append(Row(id: id, kind: .agent, title: agent.name,
                               relation: PaletteRank.relation(agent: id, at: place), mark: .fixed(agent.look, nil)))
            }
        }
        for s in model.sessions where seen.insert(s.id).inserted {
            let boardID = model.boardIDs[s.id]
            let title = plain(s.title)
            out.append(Row(id: s.id, kind: .agent, title: title,
                           aliases: boardID.map { $0 == title ? [] : [$0] } ?? [],
                           relation: PaletteRank.relation(agent: s.id, at: place), detail: s.folderName,
                           mark: .conversation(s.id)))
        }
        // Include any unpinned or archived board agent from `/api/agents` so `⌘P` / `⌘O` can jump to every agent.
        for a in boardAgents {
            guard let conv = a.session, seen.insert(conv).inserted else { continue }
            let isArchived = model.loadedOnce ? model.archivedSessions.contains(conv) : (a.isArchived || model.archivedSessions.contains(conv))
            var aliases = a.name == a.label ? [] : [a.name]
            if isArchived { aliases += ["Archived", "已归档"] }
            out.append(Row(id: conv, kind: .agent, title: a.label,
                           aliases: aliases,
                           relation: PaletteRank.relation(agent: conv, at: place),
                           detail: a.briefTitle.isEmpty ? nil : plain(a.briefTitle),
                           mark: .conversation(conv), archived: isArchived))
        }
        return out
    }

    // MARK: View

    var body: some View {
        let rows = Perf.time("palette.rows") { rows }
        GeometryReader { geo in
            ZStack(alignment: .top) {
                Color.black.opacity(0.12)
                    .ignoresSafeArea()
                    .onTapGesture { close() }
                card(rows, maxList: min(440, geo.size.height * 0.62))
                    .frame(width: min(640, geo.size.width - 24))
                    .padding(.top, nav.split ? min(80, geo.size.height * 0.1) : 8)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .onAppear {
            // A new target rebuilds the rows in `onChange(of: target)`.
            if nav.focusedSessionID == target { buildIndex() } else { target = nav.focusedSessionID }
            Task {
                await Mentions.refresh(model)
                guard Mentions.loads != boardLoads else { return }
                boardLoads = Mentions.loads
                boardAgents = Mentions.cachedAgents
                buildIndex()
                if case .pick(Cmd.archivedAgentsTitle, _)? = stack.last {
                    stack[stack.count - 1] = .pick(
                        Cmd.archivedAgentsTitle,
                        Cmd.archivedAgentChoices(model: model, nav: nav)
                    )
                }
            }
            if let q = nav.keys.paletteQuery {
                query += q
                nav.keys.paletteQuery = nil
                caretToEndToken &+= 1
            }
            if case .pick(_, let choices)? = stack.last { picked = choices.firstIndex(where: \.checked) ?? 0 }
#if !os(macOS)
            focused = true
#endif
#if DEBUG
            typeForPerf()
#endif
#if os(macOS)
            let requestID = request.id
            paletteKeys.startPalette(
                isActive: { [weak nav] in nav?.keys.palette?.id == requestID },
                onMove: { delta in
                    moveStep = delta
                    moveSignal &+= 1
                },
                onNewWindow: { windowSignal &+= 1 },
                onEscape: {
                    escapeSignal &+= 1
                }
            )
#endif
        }
#if os(macOS)
        .macWindow { paletteKeys.window = $0 }
        .onDisappear { paletteKeys.stop() }
        .onChange(of: nav.keys.palette?.id) { _, activeID in
            if activeID != request.id { paletteKeys.stop() }
        }
        .onChange(of: windowSignal) { _, _ in
            guard rows.indices.contains(picked), let open = nav.keys.openWindow else { return }
            let row = rows[picked]
            switch row.kind {
            case .agent:
                close()
                open(WindowLaunch(session: row.id, message: row.message, searchQuery: bodyQuery))
            case .command(let cmd):
                guard let page = Page(rawValue: cmd.id) else { return }
                close()
                open(WindowLaunch(page: page))
            default: break
            }
        }
        .onChange(of: moveSignal) { _, _ in
            if moveStep != 0 { move(moveStep, rows) }
        }
        .onChange(of: escapeSignal) { _, _ in
            back(closing: true)
        }
#endif
        .task(id: BodySearch(term: bodyQuery, attempt: searchAttempt)) {
            let term = bodyQuery
            matchedQuery = ""
            searchFailed = false
            guard !term.isEmpty else { return }
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            let hits = try? await model.api.searchSessions(term, bodiesOnly: true)
            guard !Task.isCancelled, term == bodyQuery else { return }
            searchFailed = hits == nil
            matches = hits ?? []
            matchedQuery = term
        }
        .onChange(of: target) { _, _ in buildIndex() }
        .onChange(of: query) { _, next in
            if case .pick? = stack.last, next.isEmpty { return }
            picked = 0
        }
    }

    private var failedQuery: Bool {
        searchFailed && !bodyQuery.isEmpty && matchedQuery == bodyQuery
    }

    private var retrySearch: some View {
        HStack {
            Text("Couldn’t search messages").foregroundStyle(Color.ink2)
            Button("Retry") {
                searchAttempt &+= 1
                focusToken &+= 1
#if !os(macOS)
                focused = true
#endif
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Retry Message Search")
        }
        .font(.caption)
    }

    private func card(_ rows: [Row], maxList: CGFloat) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                lead
                let requestID = request.id
                PaletteField(placeholder: placeholder, query: $query, focused: $focused,
                             prefixSignal: prefixSignal, focusToken: focusToken,
                             selectAllToken: selectAllToken, caretToEndToken: caretToEndToken,
                             isActive: { [weak nav] in nav?.keys.palette?.id == requestID },
                             atTop: stack.isEmpty,
                             submit: { submit(rows) }, move: { move($0, rows) },
                             tab: { retarget(rows) }, back: back(closing:))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            if !rows.isEmpty {
                Divider()
                list(rows)
                    .frame(height: min(CGFloat(rows.count) * 40 + 12, maxList))
                if failedQuery { retrySearch.padding(.bottom, 8) }
#if os(macOS)
                if stack.isEmpty && !failedQuery {
                    Text(footerHint(rows)).font(.caption).foregroundStyle(Color.ink2).padding(.bottom, 8)
                }
#endif
            } else if !isInput, !query.isEmpty {
                Divider()
                if failedQuery {
                    retrySearch.padding(.vertical, 14)
                } else {
                    Text(matchedQuery != bodyQuery ? "Searching…" : "No Results")
                        .font(.ui(size: 14))
                        .foregroundStyle(Color.ink2)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                }
            }
        }
        .glassPanel(.rect(cornerRadius: Corner.card))
        .shadow(color: .black.opacity(0.18), radius: 24, y: 10)
        .animation(reduceMotion ? nil : Motion.standard, value: rows.count)
        .background {
#if !os(macOS)
            // Esc closes it wherever the focus is (macOS handles Esc in MacKeyMonitor.startPalette
            // so IME marked text cancels first and Esc never leaks to underlying views).
            Button("Close") { back(closing: true) }.keyboardShortcut(.cancelAction).hidden()
#endif
#if os(iOS)
            // ⌃N and ⌃P move through every Command Center list on iPadOS/iOS external keyboards.
            if !rows.isEmpty {
                Button("Next") { move(1, rows) }.keyboardShortcut("n", modifiers: .control).hidden()
                Button("Previous") { move(-1, rows) }.keyboardShortcut("p", modifiers: .control).hidden()
            }
#endif
        }
    }

    /// The agent commands act on, or the step's title.
    @ViewBuilder
    private var lead: some View {
        if let top = stack.last {
            Text(title(top))
                .font(.ui(size: 14, weight: .medium))
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Color.primary.opacity(0.07), in: Capsule())
                .fixedSize()
        } else if messagesOnly {
            Image(systemName: "magnifyingglass").foregroundStyle(Color.ink2)
        } else if let target, query.first != "@" {
            let agent = AgentFacts(id: target, model: model)
            AgentSpan(look: agent.look, name: agent.name, size: 14, height: 26)
                .frame(maxWidth: 180, alignment: .leading)
            .fixedSize(horizontal: true, vertical: false)
        }
    }

#if os(macOS)
    private func footerHint(_ rows: [Row]) -> String {
        if !bodyQuery.isEmpty && matchedQuery != bodyQuery { return "Searching messages…".localized }
        if rows.indices.contains(picked) {
            switch rows[picked].kind {
            case .agent: return "⌘↩ Open in New Window     ⇥ Actions"
            case .command(let command) where Page(rawValue: command.id) != nil: return "⌘↩ Open in New Window"
            default: break
            }
        }
        return "↩ Run Command"
    }
#endif

    private func list(_ rows: [Row]) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                        let button = Button { picked = i; submit(rows) } label: { RowView(row: row, selected: i == picked, term: bodyQuery) }
                            .buttonStyle(.plain)
                            .id(row.id)
                        if case .command(let command) = row.kind, command.id == Cmd.archive.id {
                            button.help(row.title == Cmd.archive.title ? Cmd.archiveHint : Cmd.unarchiveHint)
                        } else {
                            button
                        }
                    }
                }
                .padding(6)
            }
            .scrollIndicators(.automatic)
            .onChange(of: picked) { _, p in if p < rows.count { proxy.scrollTo(rows[p].id) } }
        }
    }

    /// One row. Its own view, so what an agent does now (its mark's state) wakes this row only, and
    /// only while it is on screen.
    private struct RowView: View {
        @Environment(AppModel.self) private var model
        let row: Row
        let selected: Bool
        let term: String

        var body: some View {
            HStack(spacing: 10) {
                Group {
                    switch row.mark {
                    case .fixed(let look?, let state)?:
                        AgentIcon(look: look, size: 18, state: state)
                    case .conversation(let id)?:
                        AgentIcon(look: model.look(of: id), size: 18, state: row.archived ? .idle : model.agentState(id))
                    case .peer(let p, let look)?:
                        AgentIcon(look: look, size: 18, state: row.archived ? .idle : model.agentState(p))
                    default:
                        if let symbol = row.symbol {
                            Image(systemName: symbol).font(.system(size: 14)).foregroundStyle(Color.ink2)
                        } else {
                            Color.clear
                        }
                    }
                }
                .frame(width: 22, height: 22)
                Text(row.title).font(.ui(size: 15)).lineLimit(1)
                if let detail = row.detail {
                    if row.matchedAt != nil {
                        Text(SearchSnippet.highlight(detail, query: term, size: 13))
                            .font(.ui(size: 13)).foregroundStyle(Color.ink2).lineLimit(1)
                    } else {
                        model.agentText(detail, size: 13).font(.ui(size: 13)).foregroundStyle(Color.ink2).lineLimit(1).agentSpans()
                    }
                }
                Spacer(minLength: 8)
                if let timestamp = row.matchedAt {
                    HStack(spacing: 4) {
                        Image(systemName: "text.bubble")
                            .accessibilityLabel("Matching Message")
                        if timestamp > 0 { Text(ago(timestamp)).monospacedDigit() }
                    }
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                    .fixedSize()
                }
                if row.archived {
                    Text("Archived")
                        .font(.ui(size: 11, weight: .medium))
                        .foregroundStyle(Color.ink2)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.pillFill, in: Capsule())
                }
                if row.checked {
                    Image(systemName: "checkmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(Color.accentColor)
                }
                if let keys = row.keys {
                    Text(keys).font(.ui(size: 13).monospacedDigit()).foregroundStyle(Color.ink2)
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 40)
            .background(selected ? Color.accentColor.opacity(0.18) : .clear, in: .rect(cornerRadius: Corner.row))
            .hitArea(.rect)
        }
    }

    private var isInput: Bool {
        if case .input? = stack.last { return true }
        return false
    }

    private var placeholder: String {
        switch stack.last {
        case .input(_, let placeholder, _, _)?: placeholder
        case .pick?: "Search".localized
        case nil: messagesOnly ? "Search Messages".localized : "Agents and Commands".localized
        }
    }

    private func title(_ step: CommandStep) -> String {
        switch step {
        case .pick(let title, _), .input(let title, _, _, _): title.localized
        }
    }

    // MARK: Actions

    private func move(_ by: Int, _ rows: [Row]) {
        guard !rows.isEmpty else { return }
        picked = (picked + by + rows.count) % rows.count
    }

    private func submit(_ rows: [Row]) {
        if case .input(_, _, _, let commit)? = stack.last {
            close()
            commit(query)
            return
        }
        guard picked < rows.count else { return }
        let row = rows[picked]
        switch row.kind {
        case .agent:
            close()
            nav.prepareDestination(row.id) { [bodyQuery] nav in
                nav.open(row.id)
                nav.keys.messageTarget = nav.target(from: row.id, message: row.message, query: bodyQuery)
            }
        case .command(let command):
            RecentUse.note(row.id)
            let ctx = context
            // Off screen first: a command may open a sheet or move the focus.
            if let next = command.run(ctx) { push(next) } else { close() }
        case .choice(let choice):
            if let next = choice.run() { push(next) } else { close() }
        }
    }

    private func push(_ next: CommandStep) {
        queries.append(query)
        stack.append(next)
        switch next {
        case .input(_, _, let initial, _):
            query = initial
            if initial.isEmpty { caretToEndToken &+= 1 } else { selectAllToken &+= 1 }
        case .pick(_, let choices):
            query = ""
            picked = choices.firstIndex(where: \.checked) ?? 0
            caretToEndToken &+= 1
        }
        focusToken &+= 1
#if !os(macOS)
        focused = true
#endif
    }

    /// Esc and ⌫ in an empty field: back out of a step; at the top Esc closes and ⌫ points the
    /// commands back at the conversation the keyboard was in.
    private func back(closing: Bool) {
        if stack.count > baseDepth {
            stack.removeLast()
            query = queries.popLast() ?? request.prefix
            picked = 0
            focusToken &+= 1
            caretToEndToken &+= 1
#if !os(macOS)
            focused = true
#endif
        } else if closing {
            close()
        } else if target != nav.focusedSessionID {
            target = nav.focusedSessionID
            focusToken &+= 1
#if !os(macOS)
            focused = true
#endif
        }
    }

    /// ⇥ on an agent: commands now act on it.
    private func retarget(_ rows: [Row]) -> Bool {
        guard stack.isEmpty, picked < rows.count, case .agent = rows[picked].kind else { return false }
        target = rows[picked].id
        messagesOnly = false
        query = ">"
        prefixSignal += 1
        focusToken &+= 1
        caretToEndToken &+= 1
#if !os(macOS)
        focused = true
#endif
        return true
    }

    private func close() {
#if os(macOS)
        paletteKeys.stop()
#endif
        guard nav.keys.palette?.id == request.id else { return }
        nav.keys.palette = nil
        nav.keys.paletteStep = nil
    }

#if DEBUG
    /// Performance runs (`-perf YES -palette all -paletteTyping "infra review"`): 12 s after it opens,
    /// types the text one key at a time, 120 ms apart, then erases it, twice; `palette.key` is each
    /// key's time to the redraw.
    private func typeForPerf() {
        guard Perf.on, let text = UserDefaults.standard.string(forKey: "paletteTyping"), !text.isEmpty else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(12))
            Perf.mark = "palette typing"
            // A key's time: from the change to the next turn of the main queue, after the redraw.
            @MainActor func key(_ change: () -> Void) async {
                Perf.begin("palette.key")
                change()
                DispatchQueue.main.async { MainActor.assumeIsolated { Perf.end("palette.key") } }
                try? await Task.sleep(for: .milliseconds(120))
            }
            for _ in 0..<2 {
                for ch in text { await key { query.append(ch) } }
                while !query.isEmpty { await key { _ = query.removeLast() } }
            }
            Perf.mark = "palette idle"
        }
    }
#endif
}

/// The command center's field. The caret's place (`selection`) lives here on iOS/iPadOS so the
/// caret moving on every key and in IME composition redraws the field and not the list. On macOS
/// this wraps a dedicated AppKit `NSTextView` (`MacPaletteTextField`) so `⌘P` / menu invocation /
/// sub-step transitions always claim `NSWindow.firstResponder` deterministically across `WKWebView`,
/// `MacComposerTextView`, sidebar `NSOutlineView`, and Liquid Glass `.overlay` transitions.
private struct PaletteField: View {
    let placeholder: String
    @Binding var query: String
    var focused: FocusState<Bool>.Binding
    let prefixSignal: Int
    let focusToken: Int
    let selectAllToken: Int
    let caretToEndToken: Int
    let isActive: () -> Bool
    /// No step is open: the field holds the agents and commands query.
    let atTop: Bool
    let submit: () -> Void
    let move: (Int) -> Void
    let tab: () -> Bool
    let back: (_ closing: Bool) -> Void

#if os(iOS)
    @State private var selection: TextSelection?
    @State private var keepPrefixCaret = false
#endif

    var body: some View {
#if os(iOS)
        TextField(placeholder, text: $query, selection: $selection)
            .font(.ui(size: 18))
            .textFieldStyle(.plain)
            .autocorrectionDisabled()
            .noAutocapitalization()
            .focused(focused)
            .onSubmit { submit() }
            .onKeyPress(.downArrow) { move(1); return .handled }
            .onKeyPress(.upArrow) { move(-1); return .handled }
            .onKeyPress(.tab) { tab() ? .handled : .ignored }
            .onKeyPress(.escape) { back(true); return .handled }
            .onKeyPress(.delete) {
                guard query.isEmpty else { return .ignored }
                back(false)
                return .handled
            }
            .onAppear { if prefixSignal > 0 { keepPrefix() } }
            .onChange(of: prefixSignal) { _, _ in keepPrefix() }
            .onChange(of: focused.wrappedValue) { _, isFocused in
                if isFocused, keepPrefixCaret { collapseCaretToEndSoon() }
            }
            .onChange(of: selection) { _, next in
                guard keepPrefixCaret, atTop, query == ">" || query == "@",
                      let next, !next.isInsertion else { return }
                keepPrefixCaret = false
                selection = TextSelection(insertionPoint: query.endIndex)
            }
            .onChange(of: query) { _, next in
                if keepPrefixCaret, next != ">" && next != "@" { keepPrefixCaret = false }
            }
#else
        MacPaletteField(
            placeholder: placeholder,
            query: $query,
            focusToken: focusToken,
            selectAllToken: selectAllToken,
            caretToEndToken: caretToEndToken,
            isActive: isActive,
            submit: submit,
            move: move,
            tab: tab,
            back: back
        )
#endif
    }

#if os(iOS)
    private func keepPrefix() {
        keepPrefixCaret = true
        collapseCaretToEndSoon()
    }

    /// Places the caret after a mode prefix (`>` / `@`) so initial auto-select never swallows it.
    private func collapseCaretToEndSoon() {
        selection = TextSelection(insertionPoint: query.endIndex)
        DispatchQueue.main.async {
            guard keepPrefixCaret, atTop, query == ">" || query == "@" else { return }
            selection = TextSelection(insertionPoint: query.endIndex)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            keepPrefixCaret = false
        }
    }
#endif
}

#if os(macOS)
struct MacPaletteField: View {
    let placeholder: String
    @Binding var query: String
    let focusToken: Int
    let selectAllToken: Int
    let caretToEndToken: Int
    let isActive: () -> Bool
    let submit: () -> Void
    let move: (Int) -> Void
    let tab: () -> Bool
    let back: (_ closing: Bool) -> Void

    var findMode = false
    @State private var hasMarkedText = false

    private static let fieldHeight: CGFloat = 26

    var body: some View {
        let showPlaceholder = ComposerPlaceholderVisibility.shouldShow(
            text: query,
            hasMarkedText: hasMarkedText,
            voiceActive: false
        )
        ZStack(alignment: .leading) {
            Text(placeholder)
                .font(.ui(size: 18))
                .foregroundStyle(Color(.tertiaryLabel))
                .lineLimit(1)
                .opacity(showPlaceholder ? 1 : 0)
                .transaction { $0.animation = nil }
                .allowsHitTesting(false)
            MacPaletteTextField(
                placeholder: placeholder,
                query: $query,
                focusToken: focusToken,
                selectAllToken: selectAllToken,
                caretToEndToken: caretToEndToken,
                isActive: isActive,
                fieldHeight: Self.fieldHeight,
                findMode: findMode,
                onSubmit: submit,
                onMove: move,
                onTab: tab,
                onBack: back,
                onMarkedTextChanged: { marked in
                    if hasMarkedText != marked { hasMarkedText = marked }
                }
            )
            .frame(height: Self.fieldHeight)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct MacPaletteTextField: NSViewRepresentable {
    let placeholder: String
    @Binding var query: String
    let focusToken: Int
    let selectAllToken: Int
    let caretToEndToken: Int
    let isActive: () -> Bool
    let fieldHeight: CGFloat
    let findMode: Bool
    let onSubmit: () -> Void
    let onMove: (Int) -> Void
    let onTab: () -> Bool
    let onBack: (_ closing: Bool) -> Void
    let onMarkedTextChanged: (Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeNSView(context: Context) -> MacPaletteScrollView {
        let scroll = MacPaletteScrollView(frame: NSRect(x: 0, y: 0, width: 320, height: fieldHeight))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder

        let tv = MacPaletteTextView(frame: NSRect(x: 0, y: 0, width: 320, height: fieldHeight))
        tv.delegate = context.coordinator
        tv.isRichText = false
        tv.importsGraphics = false
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticSpellingCorrectionEnabled = false
        tv.isContinuousSpellCheckingEnabled = false
        tv.isAutomaticTextReplacementEnabled = false
        tv.writingToolsBehavior = .none
        tv.allowsUndo = true
        tv.drawsBackground = false
        tv.isEditable = true
        tv.isSelectable = true
        tv.isHorizontallyResizable = true
        tv.isVerticallyResizable = false
        tv.minSize = NSSize(width: 320, height: fieldHeight)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: fieldHeight)
        tv.textContainer?.widthTracksTextView = false
        tv.textContainer?.heightTracksTextView = false
        tv.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: fieldHeight)
        tv.textContainer?.lineFragmentPadding = 0
        tv.textContainer?.maximumNumberOfLines = 1
        _ = tv.layoutManager
        tv.findMode = findMode
        tv.setAccessibilityIdentifier(findMode ? "find-input" : "command-center-input")
        tv.applySingleLineStyle(fontSize: ui(18), fieldHeight: fieldHeight)

        scroll.documentView = tv
        sync(tv, with: context.coordinator, initial: true)
        return scroll
    }

    func updateNSView(_ scroll: MacPaletteScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = scroll.documentView as? MacPaletteTextView else { return }
        sync(tv, with: context.coordinator, initial: false)
    }

    private func sync(_ tv: MacPaletteTextView, with coordinator: Coordinator, initial: Bool) {
        if tv.accessibilityLabel() != placeholder {
            tv.setAccessibilityLabel(placeholder)
            tv.setAccessibilityPlaceholderValue(placeholder)
        }
        tv.isActiveProvider = { [weak coordinator] in coordinator?.parent.isActive() ?? false }
        tv.onSubmit = { [weak coordinator] in coordinator?.parent.onSubmit() }
        tv.onMove = { [weak coordinator] delta in coordinator?.parent.onMove(delta) }
        tv.onTab = { [weak coordinator] in coordinator?.parent.onTab() ?? false }
        tv.onBack = { [weak coordinator] closing in coordinator?.parent.onBack(closing) }
        tv.onMarkedTextChanged = { [weak coordinator] marked in coordinator?.parent.onMarkedTextChanged(marked) }
        tv.onTextSynced = { [weak coordinator] next in
            guard let coordinator, coordinator.parent.query != next else { return }
            coordinator.parent.query = next
        }

        guard isActive() else {
            tv.deactivate()
            return
        }

        let wantSelectAll = tv.consumeSelectAllToken(selectAllToken)
        let wantCaretToEnd = tv.consumeCaretToEndToken(caretToEndToken)
        let explicitStepUpdate = initial || wantSelectAll || wantCaretToEnd
        if explicitStepUpdate {
            if tv.string != query || tv.hasMarkedText() || initial {
                tv.setProgrammaticText(query, selectAll: wantSelectAll)
            } else {
                tv.applyTargetRange(selectAll: wantSelectAll)
            }
        } else if !tv.hasMarkedText(), tv.string != query {
            tv.setProgrammaticText(query, selectAll: false)
        }
        tv.requestFocus(token: focusToken)
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: MacPaletteTextField
        private let textUndoManager = UndoManager()

        init(parent: MacPaletteTextField) { self.parent = parent }

        func undoManager(for view: NSTextView) -> UndoManager? {
            textUndoManager
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? MacPaletteTextView else { return }
            if tv.isApplyingProgrammaticText {
                tv.syncMarkedTextState()
                return
            }
            if parent.query != tv.string {
                parent.query = tv.string
            }
            tv.syncMarkedTextState()
        }

        func textDidEndEditing(_ notification: Notification) {
            if let tv = notification.object as? MacPaletteTextView {
                tv.syncMarkedTextState()
            } else {
                parent.onMarkedTextChanged(false)
            }
        }
    }
}

@MainActor
private final class MacPaletteScrollView: NSScrollView {
    override func layout() {
        super.layout()
        guard let tv = documentView as? NSTextView else { return }
        let width = max(contentSize.width, 1)
        let height = max(contentSize.height, 1)
        if abs(tv.minSize.width - width) > 0.5 || abs(tv.minSize.height - height) > 0.5 {
            tv.minSize = NSSize(width: width, height: height)
        }
        if tv.frame.width < width || abs(tv.frame.height - height) > 0.5 {
            tv.setFrameSize(NSSize(width: max(tv.frame.width, width), height: height))
        }
    }
}

@MainActor
private final class MacPaletteTextView: NSTextView {
    @objc var allowsWritingToolsAffordance: Bool { false }

    var isActiveProvider: (() -> Bool)?
    var findMode = false
    var onSubmit: (() -> Void)?
    var onMove: ((Int) -> Void)?
    var onTab: (() -> Bool)?
    var onBack: ((Bool) -> Void)?
    var onMarkedTextChanged: ((Bool) -> Void)?
    var onTextSynced: ((String) -> Void)?

    private(set) var isApplyingProgrammaticText = false
    private var lastRequestedFocusToken = 0
    private var pendingFocusToken: Int?
    private var focusRetriesRemaining = 0
    private var focusWorkItem: DispatchWorkItem?
    private var verifyWorkItem: DispatchWorkItem?
    private var lastSelectAllToken = 0
    private var lastCaretToEndToken = 0
    private var pendingSelectAll = false
    private var hadMarkedText = false
    private var imeUpdateDepth = 0
    private var isUnmounting = false
    private nonisolated(unsafe) var menuEndObserver: NSObjectProtocol?
    private nonisolated(unsafe) var windowKeyObserver: NSObjectProtocol?

    private var isPaletteActive: Bool { isActiveProvider?() ?? false }

    deinit {
        if let menuEndObserver { NotificationCenter.default.removeObserver(menuEndObserver) }
        if let windowKeyObserver { NotificationCenter.default.removeObserver(windowKeyObserver) }
    }

    func applySingleLineStyle(fontSize: CGFloat, fieldHeight: CGFloat) {
        let font = NSFont.systemFont(ofSize: fontSize)
        self.font = font
        self.textColor = .labelColor
        self.insertionPointColor = .labelColor
        let lineHeight = ceil(font.ascender - font.descender + font.leading)
        let insetY = max(0, ((fieldHeight - lineHeight) / 2).rounded(.down))
        textContainerInset = NSSize(width: 0, height: insetY)
        typingAttributes = [.font: font, .foregroundColor: NSColor.labelColor]
    }

    func consumeSelectAllToken(_ token: Int) -> Bool {
        guard token != lastSelectAllToken else { return false }
        lastSelectAllToken = token
        pendingSelectAll = true
        return true
    }

    func consumeCaretToEndToken(_ token: Int) -> Bool {
        guard token != lastCaretToEndToken else { return false }
        lastCaretToEndToken = token
        pendingSelectAll = false
        return true
    }

    func setProgrammaticText(_ value: String, selectAll: Bool) {
        let wasMarked = hadMarkedText || hasMarkedText()
        isApplyingProgrammaticText = true
        imeUpdateDepth += 1
        if hasMarkedText() {
            inputContext?.discardMarkedText()
            if hasMarkedText() {
                unmarkText()
            }
        }
        string = value
        undoManager?.removeAllActions()
        hadMarkedText = false
        imeUpdateDepth -= 1
        isApplyingProgrammaticText = false
        if wasMarked {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.onMarkedTextChanged?(self.hasMarkedText())
            }
        }
        applyTargetRange(selectAll: selectAll)
    }

    func applyTargetRange(selectAll: Bool) {
        pendingSelectAll = selectAll
        let len = (string as NSString).length
        let target = selectAll ? NSRange(location: 0, length: len) : NSRange(location: len, length: 0)
        setSelectedRange(target)
        scrollRangeToVisible(target)
    }

    func requestFocus(token: Int) {
        guard isPaletteActive else {
            deactivate()
            return
        }
        guard token != lastRequestedFocusToken else { return }
        lastRequestedFocusToken = token
        pendingFocusToken = token
        focusRetriesRemaining = 5
        attemptFocus()
    }

    func deactivate() {
        cancelScheduledFocus()
        pendingFocusToken = nil
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow == nil {
            isUnmounting = true
            deactivate()
            removeObservers()
            if let win = window, win.firstResponder === self {
                // Release cleanly to the window so AppKit never jumps focus into an unrelated field
                // (such as sidebar Search) as Command Center unmounts.
                win.makeFirstResponder(nil)
            }
        }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { isUnmounting = false }
        installObservers()
        if pendingFocusToken != nil {
            attemptFocus()
        }
    }

    private func installObservers() {
        removeObservers()
        guard let window else { return }
        _ = MacKeyMonitor.isMenuTracking
        let center = NotificationCenter.default
        menuEndObserver = center.addObserver(
            forName: NSMenu.didEndTrackingNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.pendingFocusToken != nil else { return }
                guard self.isPaletteActive else {
                    self.deactivate()
                    return
                }
                self.scheduleRetry(delay: 0)
            }
        }
        windowKeyObserver = center.addObserver(
            forName: NSWindow.didBecomeKeyNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.pendingFocusToken != nil else { return }
                guard self.isPaletteActive else {
                    self.deactivate()
                    return
                }
                self.attemptFocus()
            }
        }
    }

    private func removeObservers() {
        let center = NotificationCenter.default
        if let menuEndObserver {
            center.removeObserver(menuEndObserver)
            self.menuEndObserver = nil
        }
        if let windowKeyObserver {
            center.removeObserver(windowKeyObserver)
            self.windowKeyObserver = nil
        }
    }

    private func cancelScheduledFocus() {
        focusWorkItem?.cancel()
        focusWorkItem = nil
        verifyWorkItem?.cancel()
        verifyWorkItem = nil
    }

    private func attemptFocus() {
        guard let token = pendingFocusToken else { return }
        guard isPaletteActive else {
            deactivate()
            return
        }
        let win = window
        let action = SwarmRouting.paletteFocusAction(
            isActive: isPaletteActive,
            hasWindow: win != nil,
            hasAttachedSheet: win?.attachedSheet != nil,
            isMenuTracking: MacKeyMonitor.isMenuTracking,
            isAlreadyFirstResponder: win?.firstResponder === self
        )
        switch action {
        case .skip:
            if let win, win.firstResponder === self {
                applyTargetRange(selectAll: pendingSelectAll)
                schedulePostFocusVerify(token: token)
            } else if win?.attachedSheet != nil {
                pendingFocusToken = nil
            }
        case .deferUntilMenuEnds:
            // `menuEndObserver` (`NSMenu.didEndTrackingNotification`) triggers retry on menu exit.
            break
        case .focus:
            guard let win else { return }
            let ok = win.makeFirstResponder(self)
            if ok && win.firstResponder === self {
                applyTargetRange(selectAll: pendingSelectAll)
                schedulePostFocusVerify(token: token)
            } else if focusRetriesRemaining > 0 {
                focusRetriesRemaining -= 1
                scheduleRetry(delay: 0.03)
            } else {
                pendingFocusToken = nil
            }
        }
    }

    private func scheduleRetry(delay: TimeInterval) {
        focusWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.focusWorkItem = nil
                self.attemptFocus()
            }
        }
        focusWorkItem = item
        if delay <= 0 {
            DispatchQueue.main.async(execute: item)
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
        }
    }

    /// Re-verifies first responder on the next run-loop turn and once after the overlay transition
    /// begins so late SwiftUI layout / NSMenu teardown / WKWebView resignation cannot drop focus.
    private func schedulePostFocusVerify(token: Int) {
        verifyWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.pendingFocusToken == token, let win = self.window else { return }
                self.verifyWorkItem = nil
                guard self.isPaletteActive else {
                    self.deactivate()
                    return
                }
                if win.firstResponder === self {
                    let followUp = DispatchWorkItem { [weak self] in
                        MainActor.assumeIsolated {
                            guard let self, self.pendingFocusToken == token, let win = self.window else { return }
                            self.verifyWorkItem = nil
                            guard self.isPaletteActive else {
                                self.deactivate()
                                return
                            }
                            let action = SwarmRouting.paletteFocusAction(
                                isActive: true,
                                hasWindow: true,
                                hasAttachedSheet: win.attachedSheet != nil,
                                isMenuTracking: MacKeyMonitor.isMenuTracking,
                                isAlreadyFirstResponder: win.firstResponder === self
                            )
                            switch action {
                            case .focus:
                                _ = win.makeFirstResponder(self)
                                self.applyTargetRange(selectAll: self.pendingSelectAll)
                                self.pendingFocusToken = nil
                            case .deferUntilMenuEnds:
                                // Leave `pendingFocusToken` armed for `menuEndObserver`.
                                break
                            case .skip:
                                self.pendingFocusToken = nil
                            }
                        }
                    }
                    self.verifyWorkItem = followUp
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: followUp)
                } else {
                    self.attemptFocus()
                }
            }
        }
        verifyWorkItem = item
        DispatchQueue.main.async(execute: item)
    }

    func syncMarkedTextState() {
        guard imeUpdateDepth == 0, !isApplyingProgrammaticText, !isUnmounting else { return }
        let marked = hasMarkedText()
        let leftComposition = hadMarkedText && !marked
        hadMarkedText = marked
        onMarkedTextChanged?(marked)
        if leftComposition {
            onTextSynced?(string)
        }
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        imeUpdateDepth += 1
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { syncMarkedTextState() }
    }

    override func unmarkText() {
        imeUpdateDepth += 1
        super.unmarkText()
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { syncMarkedTextState() }
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        imeUpdateDepth += 1
        super.insertText(string, replacementRange: replacementRange)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { syncMarkedTextState() }
    }

    override func doCommand(by commandSelector: Selector) {
        imeUpdateDepth += 1
        super.doCommand(by: commandSelector)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { syncMarkedTextState() }
    }

    override func resignFirstResponder() -> Bool {
        imeUpdateDepth += 1
        let ok = super.resignFirstResponder()
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { syncMarkedTextState() }
        return ok
    }

    override func paste(_ sender: Any?) {
        guard let raw = NSPasteboard.general.string(forType: .string) else { return }
        let singleLine = raw
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\u{2028}", with: " ")
            .replacingOccurrences(of: "\u{2029}", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
        insertText(singleLine, replacementRange: selectedRange())
    }

    override func pasteAsPlainText(_ sender: Any?) {
        paste(sender)
    }

    private var hasUnmodifiedCurrentEvent: Bool {
        let mods = NSApp.currentEvent?.modifierFlags.intersection([.shift, .option, .control, .command]) ?? []
        return mods.isEmpty
    }

    override func keyDown(with event: NSEvent) {
        if findMode, !hasMarkedText(), event.isReturn,
           event.modifierFlags.intersection([.command, .control, .option, .shift]) == .shift {
            onMove?(-1)
            return
        }
        super.keyDown(with: event)
    }

    override func insertNewline(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.insertNewline(sender)
            return
        }
        guard hasUnmodifiedCurrentEvent else { return }
        onSubmit?()
    }

    override func insertNewlineIgnoringFieldEditor(_ sender: Any?) {
        guard hasMarkedText() else { return }
        super.insertNewlineIgnoringFieldEditor(sender)
    }

    override func insertLineBreak(_ sender: Any?) {
        guard hasMarkedText() else { return }
        super.insertLineBreak(sender)
    }

    override func moveDown(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.moveDown(sender)
            return
        }
        guard hasUnmodifiedCurrentEvent else { return }
        onMove?(1)
    }

    override func moveUp(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.moveUp(sender)
            return
        }
        guard hasUnmodifiedCurrentEvent else { return }
        onMove?(-1)
    }

    override func insertTab(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.insertTab(sender)
            return
        }
        _ = onTab?()
    }

    override func insertTabIgnoringFieldEditor(_ sender: Any?) {
        guard hasMarkedText() else { return }
        super.insertTabIgnoringFieldEditor(sender)
    }

    override func insertBacktab(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.insertBacktab(sender)
            return
        }
    }

    override func cancelOperation(_ sender: Any?) {
        if hasMarkedText() {
            // NSTextView does not implement cancelOperation: on every system. Cancel just
            // the composition, leaving both the committed query and the panel intact.
            imeUpdateDepth += 1
            inputContext?.discardMarkedText()
            if hasMarkedText() { insertText("", replacementRange: markedRange()) }
            imeUpdateDepth -= 1
            syncMarkedTextState()
            return
        }
        onBack?(true)
    }

    override func deleteBackward(_ sender: Any?) {
        guard !hasMarkedText() else {
            super.deleteBackward(sender)
            return
        }
        if string.isEmpty, hasUnmodifiedCurrentEvent {
            onBack?(false)
            return
        }
        super.deleteBackward(sender)
    }
}

/// Catches ⌃N, ⌃P, and unmodified Escape while CommandCenter is open: ⌃N/⌃P would otherwise be
/// consumed by the text view's standard bindings (`moveDown:` / `moveUp:`), and handling Escape
/// here (after `MacKeyMonitor.start` skips active IME `hasMarkedText()`, and only while this
/// palette instance is active and no `NSMenu` is tracking) guarantees Esc always steps back or
/// dismisses without leaking to underlying views, breaking IME cancellation, or hijacking a newly
/// switched palette during cross-fade transitions.
@MainActor
private extension MacKeyMonitor {
    func startPalette(
        isActive: @escaping @MainActor () -> Bool,
        onMove: @escaping (Int) -> Void,
        onNewWindow: @escaping () -> Void,
        onEscape: @escaping () -> Void
    ) {
        _ = MacKeyMonitor.isMenuTracking
        start { event in
            guard isActive(), !MacKeyMonitor.isMenuTracking else { return false }
            if event.isReturn, event.modifierFlags.intersection([.command, .control, .shift, .option]) == .command {
                if !event.isARepeat { onNewWindow() }
                return true
            }
            if let delta = SwarmRouting.paletteControlMove(
                modifierFlags: UInt64(event.modifierFlags.rawValue),
                charactersIgnoringModifiers: event.charactersIgnoringModifiers,
                keyCode: event.keyCode
            ) {
                onMove(delta)
                return true
            }
            if SwarmRouting.paletteEscapeMatches(
                modifierFlags: UInt64(event.modifierFlags.rawValue),
                keyCode: event.keyCode
            ) {
                onEscape()
                return true
            }
            return false
        }
    }
}
#endif
