import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Searchable, Filterable, Collapsible Turn Explorer (Features 1–5)

struct TraceExplorerView: View {
    @Environment(AppModel.self) private var model

    let id: String
    let splitMode: Bool
    var externalScrollTargetTs: Double? = nil

    @State private var searchText = ""
    @State private var activeFilters: Set<TraceCategory> = []
    @State private var collapsedTurnIDs: Set<String> = []
    @State private var autoFollowLive = true
    @State private var loadingOlder = false
    @State private var didInitialScroll = false
    @State private var selectedItemID: String? = nil
    @State private var matchIndex = 0
    @FocusState private var searchFocused: Bool

    private var detail: SessionDetail? { model.details[id] }
    private var working: Bool { detail?.state.working ?? false }
    private var progress: WorkProgress? { model.progress(for: id) }

    private var orderedItems: [Item] {
        let raw = detail?.items ?? []
        let sorted = raw.sorted { $0.ord < $1.ord }
        let committedIDs = Set(sorted.filter { $0.local == nil && $0.live != true }.map(\.id))
        return sorted.filter { item in
            if item.live == true && committedIDs.contains(item.id) { return false }
            return true
        }
    }

    private var activeRunningItem: Item? {
        guard working else { return nil }
        return orderedItems.last(where: { $0.kind == "tool" && $0.tool?.running == true && !StepText.waits($0) })
            ?? orderedItems.last(where: { $0.live == true })
    }

    private func categoryTotals(in items: [Item]) -> [TraceCategory: Int] {
        var counts: [TraceCategory: Int] = [:]
        for it in items where ["user", "inbox", "wake", "agent", "commentary", "thought", "tool", "error"].contains(it.kind) {
            let cat = TraceCategory.classify(it)
            let bucket: TraceCategory = (cat == .wake) ? .user : cat
            counts[bucket, default: 0] += 1
        }
        return counts
    }

    private func matchesFiltersAndSearch(_ item: Item, query: String) -> Bool {
        if !activeFilters.isEmpty {
            let cat = TraceCategory.classify(item)
            let bucket: TraceCategory = (cat == .wake) ? .user : cat
            if !activeFilters.contains(bucket) { return false }
        }
        if !query.isEmpty {
            return searchableHaystack(of: item).contains(query)
        }
        return true
    }

    private func buildEntries(from items: [Item], query: String) -> (entries: [TraceEntry], visibleItems: [Item], turnsByItem: [String: TraceTurn]) {
        var out: [TraceEntry] = []
        var visibleFlat: [Item] = []
        var turnLookup: [String: TraceTurn] = [:]
        var curOpener: Item? = nil
        var curSteps: [Item] = []
        var turnNumber = 0

        func flush(isLatest: Bool) {
            var allInTurn: [Item] = []
            if let op = curOpener { allInTurn.append(op) }
            allInTurn.append(contentsOf: curSteps)
            guard !allInTurn.isEmpty else {
                curOpener = nil
                curSteps = []
                return
            }
            turnNumber += 1
            let filtered = allInTurn.filter { matchesFiltersAndSearch($0, query: query) }
            if !filtered.isEmpty {
                let turnID = curOpener?.id ?? allInTurn.first?.id ?? "turn-\(turnNumber)"
                let times = allInTurn.compactMap(\.ts).filter { $0 > 0 }
                let turn = TraceTurn(
                    id: turnID,
                    number: turnNumber,
                    opener: curOpener,
                    steps: filtered,
                    allSteps: allInTurn,
                    startTs: times.min(),
                    endTs: times.max(),
                    isLatest: isLatest,
                    isRunning: isLatest && working
                )
                out.append(.turn(turn))
                visibleFlat.append(contentsOf: filtered)
                for it in filtered { turnLookup[it.id] = turn }
            }
            curOpener = nil
            curSteps = []
        }

        for item in items {
            if item.kind == "event" && ["compacted", "recycled", "moved"].contains(item.event ?? "") {
                flush(isLatest: false)
                out.append(.event(item))
                continue
            }
            if ["user", "inbox", "wake"].contains(item.kind) {
                if curOpener != nil || !curSteps.isEmpty { flush(isLatest: false) }
                curOpener = item
                continue
            }
            if ["tool", "thought", "agent", "commentary", "error"].contains(item.kind) {
                curSteps.append(item)
            }
        }
        flush(isLatest: true)
        return (out, visibleFlat, turnLookup)
    }

    var body: some View {
        let items = orderedItems
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let totals = categoryTotals(in: items)
        let totalCount = totals.values.reduce(0, +)
        let built = buildEntries(from: items, query: query)
        let entries = built.entries
        let visibleItems = built.visibleItems
        let turnsByItem = built.turnsByItem
        let allTurnIDs = entries.compactMap { entry -> String? in
            if case .turn(let t) = entry { return t.id }
            return nil
        }
        let allFolded = !allTurnIDs.isEmpty && allTurnIDs.allSatisfy { collapsedTurnIDs.contains($0) }
        let selectedItem: Item? = visibleItems.first(where: { $0.id == selectedItemID }) ?? visibleItems.last
        let selectedIdx: Int? = selectedItem.flatMap { sel in visibleItems.firstIndex(where: { $0.id == sel.id }) }

        VStack(spacing: 0) {
            toolbar(
                totalCount: totalCount,
                totals: totals,
                visibleItems: visibleItems,
                matchingTurnCount: allTurnIDs.count,
                allTurnIDs: allTurnIDs,
                allFolded: allFolded,
                query: query
            )
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            if splitMode {
                HStack(spacing: 0) {
                    turnsList(entries: entries, visibleItems: visibleItems, lastID: items.last?.id, query: query)
                        .frame(minWidth: ui(420), idealWidth: ui(540), maxWidth: ui(600), maxHeight: .infinity)

                    Rectangle()
                        .fill(Color.cardHairline)
                        .frame(width: 0.5)

                    Group {
                        if let active = selectedItem {
                            TraceItemReader(
                                item: active,
                                turn: turnsByItem[active.id],
                                sessionID: id,
                                searchQuery: query,
                                embedded: true,
                                activeRunningItem: activeRunningItem,
                                canPrev: (selectedIdx ?? 0) > 0,
                                canNext: (selectedIdx ?? visibleItems.count) < visibleItems.count - 1,
                                onPrev: {
                                    if let idx = selectedIdx, idx > 0 {
                                        selectedItemID = visibleItems[idx - 1].id
                                        autoFollowLive = false
                                    }
                                },
                                onNext: {
                                    if let idx = selectedIdx, idx < visibleItems.count - 1 {
                                        selectedItemID = visibleItems[idx + 1].id
                                    }
                                },
                                onJumpToLive: {
                                    autoFollowLive = true
                                    if let live = activeRunningItem ?? visibleItems.last {
                                        selectedItemID = live.id
                                    }
                                }
                            )
                        } else {
                            ContentUnavailableView(
                                query.isEmpty ? "No Steps Yet" : "No Matching Steps",
                                systemImage: query.isEmpty ? "list.bullet.indent" : "magnifyingglass"
                            )
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .animatedSwap(selectedItem?.id, animation: Motion.quick)
                }
            } else {
                turnsList(entries: entries, visibleItems: visibleItems, lastID: items.last?.id, query: query)
            }
        }
        .background {
            Button("Find") { searchFocused = true }
                .keyboardShortcut("f", modifiers: .command)
                .hidden()
        }
        .onChange(of: items.last?.id) { _, newLast in
            guard working, autoFollowLive, let newLast else { return }
            if splitMode { selectedItemID = newLast }
        }
    }

    private func toolbar(
        totalCount: Int,
        totals: [TraceCategory: Int],
        visibleItems: [Item],
        matchingTurnCount: Int,
        allTurnIDs: [String],
        allFolded: Bool,
        query: String
    ) -> some View {
        VStack(spacing: 7) {
            HStack(spacing: ui(8)) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: ui(11.5), weight: .medium))
                        .foregroundStyle(Color(.tertiaryLabel))
                    TextField("Search messages, tools, output", text: $searchText)
                        .font(.ui(size: 12))
                        .textFieldStyle(.plain)
                        .focused($searchFocused)
                        .onChange(of: searchText) { _, _ in matchIndex = 0 }

                    if !query.isEmpty {
                        Text("\(visibleItems.count) in \(matchingTurnCount)t")
                            .font(.ui(size: 10.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.accentColor)
                            .fixedSize()

                        if !visibleItems.isEmpty {
                            Button {
                                matchIndex = (matchIndex - 1 + visibleItems.count) % visibleItems.count
                                selectedItemID = visibleItems[matchIndex].id
                                autoFollowLive = false
                            } label: {
                                Image(systemName: "chevron.up")
                                    .font(.system(size: ui(9.5), weight: .semibold))
                                    .frame(width: 19, height: 19)
                                    .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            }
                            .buttonStyle(.plain)

                            Button {
                                matchIndex = (matchIndex + 1) % visibleItems.count
                                selectedItemID = visibleItems[matchIndex].id
                                autoFollowLive = false
                            } label: {
                                Image(systemName: "chevron.down")
                                    .font(.system(size: ui(9.5), weight: .semibold))
                                    .frame(width: 19, height: 19)
                                    .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            }
                            .buttonStyle(.plain)
                        }

                        Button { searchText = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: ui(12)))
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 9)
                .frame(height: ui(29))
                .frame(maxWidth: splitMode ? ui(276) : .infinity)
                .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                .overlay(RoundedRectangle(cornerRadius: Corner.row, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))

                if splitMode {
                    filterChipsStrip(totalCount: totalCount, totals: totals)
                }

                HStack(spacing: 6) {
                    Button {
                        withAnimation(Motion.quick) {
                            if allFolded {
                                collapsedTurnIDs.removeAll()
                            } else {
                                // Keep the latest running turn expanded when folding older turns
                                let toFold = allTurnIDs.dropLast(working ? 1 : 0)
                                collapsedTurnIDs = Set(toFold)
                            }
                        }
                    } label: {
                        Text(allFolded ? "Expand" : "Fold turns")
                            .font(.ui(size: 11, weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .padding(.horizontal, 9)
                            .frame(height: ui(26))
                            .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                            .hitArea(.rect)
                    }
                    .buttonStyle(.plain)

                    Button {
                        withAnimation(Motion.quick) {
                            autoFollowLive.toggle()
                            if autoFollowLive, let last = visibleItems.last {
                                selectedItemID = last.id
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(working && autoFollowLive ? Color.green : Color(.tertiaryLabel))
                                .frame(width: 6, height: 6)
                            Text("Live")
                                .font(.ui(size: 11, weight: .semibold))
                                .foregroundStyle(working && autoFollowLive ? Color.green : Color.ink2)
                        }
                        .padding(.horizontal, 9)
                        .frame(height: ui(26))
                        .background(
                            (working && autoFollowLive ? Color.green.opacity(0.12) : Color.pillFill),
                            in: .rect(cornerRadius: Corner.row)
                        )
                        .hitArea(.rect)
                    }
                    .buttonStyle(.plain)
                }
                .fixedSize()
            }

            if !splitMode {
                filterChipsStrip(totalCount: totalCount, totals: totals)
            }
        }
        .padding(.horizontal, ui(14))
        .padding(.vertical, 8)
    }

    private func filterChipsStrip(totalCount: Int, totals: [TraceCategory: Int]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                let isAll = activeFilters.isEmpty
                Button {
                    withAnimation(Motion.quick) { activeFilters.removeAll() }
                } label: {
                    HStack(spacing: 4) {
                        Text("All")
                        if totalCount > 0 {
                            Text("\(totalCount)").monospacedDigit().opacity(0.75)
                        }
                    }
                    .font(.ui(size: 11, weight: .medium))
                    .foregroundStyle(isAll ? Color.paper : Color.ink2)
                    .padding(.horizontal, 9)
                    .frame(height: ui(25))
                    .background(isAll ? Color.primary : Color.clear, in: Capsule())
                    .overlay(Capsule().strokeBorder(isAll ? Color.clear : Color.line.opacity(0.75), lineWidth: 0.75))
                    .hitArea(.capsule)
                }
                .buttonStyle(.plain)

                ForEach(TraceCategory.filterCases) { cat in
                    let count = totals[cat] ?? 0
                    let active = activeFilters.contains(cat)
                    if count > 0 || active {
                        Button {
                            withAnimation(Motion.quick) {
                                if active { activeFilters.remove(cat) } else { activeFilters.insert(cat) }
                            }
                        } label: {
                            HStack(spacing: 4.5) {
                                Circle().fill(cat.color).frame(width: 6, height: 6)
                                Text(cat.label)
                                Text("\(count)").monospacedDigit().opacity(0.72)
                            }
                            .font(.ui(size: 11, weight: .medium))
                            .foregroundStyle(active ? Color.primary : (cat == .error ? Color.red : Color.ink2))
                            .padding(.horizontal, 8.5)
                            .frame(height: ui(25))
                            .background(active ? Color.pillFill : Color.clear, in: Capsule())
                            .overlay(
                                Capsule().strokeBorder(
                                    active ? cat.color.opacity(0.65) : (cat == .error ? Color.red.opacity(0.35) : Color.line.opacity(0.75)),
                                    lineWidth: active ? 1.0 : 0.75
                                )
                            )
                            .hitArea(.capsule)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func turnsList(entries: [TraceEntry], visibleItems: [Item], lastID: String?, query: String) -> some View {
        Group {
            if entries.isEmpty {
                ContentUnavailableView(
                    query.isEmpty ? "No Steps Yet" : "No Matches",
                    systemImage: query.isEmpty ? "list.bullet.indent" : "magnifyingglass"
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 9) {
                            if detail?.hasOlder == true {
                                loadOlderRow
                            }
                            ForEach(entries) { entry in
                                switch entry {
                                case .event(let ev):
                                    boundaryDivider(ev)
                                case .turn(let turn):
                                    turnCard(turn, forceExpanded: !query.isEmpty)
                                        .id("turn-anchor-\(turn.id)")
                                }
                            }
                            Color.clear.frame(height: 1).id("steps-bottom-anchor")
                        }
                        .padding(.horizontal, ui(12))
                        .padding(.vertical, 10)
                    }
                    .onAppear {
                        if !didInitialScroll {
                            didInitialScroll = true
                            proxy.scrollTo("steps-bottom-anchor", anchor: .bottom)
                        }
                    }
                    .onChange(of: lastID) { _, _ in
                        guard working && autoFollowLive else { return }
                        withAnimation(Motion.quick) {
                            proxy.scrollTo("steps-bottom-anchor", anchor: .bottom)
                        }
                    }
                    .onChange(of: externalScrollTargetTs) { _, targetTs in
                        guard let targetTs else { return }
                        let turns: [TraceTurn] = entries.compactMap { if case .turn(let t) = $0 { return t } else { return nil } }
                        if let best = turns.min(by: { abs(($0.startTs ?? 0) - targetTs) < abs(($1.startTs ?? 0) - targetTs) }) {
                            autoFollowLive = false
                            collapsedTurnIDs.remove(best.id)
                            if let firstStep = best.steps.first { selectedItemID = firstStep.id }
                            withAnimation(Motion.standard) {
                                proxy.scrollTo("turn-anchor-\(best.id)", anchor: .top)
                            }
                        }
                    }
                }
            }
        }
    }

    private var loadOlderRow: some View {
        HStack {
            Spacer(minLength: 0)
            Button {
                guard !loadingOlder else { return }
                loadingOlder = true
                Task {
                    defer { loadingOlder = false }
                    await model.loadOlder(id)
                }
            } label: {
                HStack(spacing: 6) {
                    if loadingOlder {
                        NativeSpinner(size: 11.5)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.system(size: ui(10.5), weight: .semibold))
                    }
                    Text(loadingOlder ? "Loading earlier turns…" : "Load earlier turns")
                        .font(.ui(size: 11.5, weight: .medium))
                }
                .foregroundStyle(Color.ink2)
                .padding(.horizontal, 12)
                .frame(height: 27)
                .background(Color.pillFill, in: Capsule())
                .hitArea(.capsule)
            }
            .buttonStyle(.plain)
            .disabled(loadingOlder)
            Spacer(minLength: 0)
        }
    }

    private func boundaryDivider(_ item: Item) -> some View {
        let ev = item.event ?? ""
        let label: String = switch ev {
        case "compacted": "Context compacted"
        case "recycled": "Context recycled"
        case "moved": item.body.isEmpty ? "Session moved" : item.body
        default: item.body.isEmpty ? "Context updated" : item.body
        }
        let clock = item.ts.flatMap { $0 > 0 ? clockHM($0) : nil }
        let fullLabel = clock.map { "\(label) \($0)" } ?? label

        return HStack(spacing: 8) {
            Rectangle()
                .fill(LinearGradient(colors: [.clear, Color.line.opacity(0.65)], startPoint: .leading, endPoint: .trailing))
                .frame(height: 0.75)
            HStack(spacing: 4) {
                if ev == "compacted" {
                    DownTriangle().fill(Color.orange).frame(width: 6.5, height: 5.5)
                } else if ev == "recycled" {
                    Image(systemName: "arrow.2.circlepath")
                        .font(.system(size: ui(10.5), weight: .semibold))
                        .foregroundStyle(Color.teal)
                } else {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: ui(10.5), weight: .semibold))
                        .foregroundStyle(Color.indigo)
                }
                Text(fullLabel)
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
            }
            .fixedSize()
            Rectangle()
                .fill(LinearGradient(colors: [Color.line.opacity(0.65), .clear], startPoint: .leading, endPoint: .trailing))
                .frame(height: 0.75)
        }
        .padding(.vertical, 2)
    }

    private func turnCard(_ turn: TraceTurn, forceExpanded: Bool) -> some View {
        let isCollapsed = !forceExpanded && collapsedTurnIDs.contains(turn.id)
        let accentColor: Color = turn.isRunning ? Color.green : (turn.isUserTriggered ? Color.accentColor : Color.line)
        let openerPreview: String = {
            if let op = turn.opener {
                let raw = turn.isUserTriggered ? (op.cite?.isEmpty == false ? op.cite! : op.body) : StepText.inbox(op.body)
                let cleaned = plain(raw)
                if !cleaned.isEmpty { return cleaned }
            }
            return turn.steps.first.map { itemDisplayTitle($0, turnRunning: turn.isRunning).preview } ?? "Turn #\(turn.number)"
        }()

        let badgeText: String = {
            if turn.isUserTriggered { return "You" }
            if let sender = turn.opener?.sender, !sender.isEmpty { return "@\(sender)" }
            if turn.opener?.source == "timer" { return "Timer" }
            if turn.opener?.source == "task" { return "Task" }
            return "System"
        }()

        let foldSummary: String = {
            var parts = turn.categoryCounts.prefix(4).map { "\($0.count) \($0.cat.shortLabel.lowercased())" }
            if let dur = turn.durationSeconds { parts.append(StepText.duration(dur)) }
            return parts.joined(separator: ", ")
        }()

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(Motion.quick) {
                    if isCollapsed { collapsedTurnIDs.remove(turn.id) } else { collapsedTurnIDs.insert(turn.id) }
                }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                            .font(.system(size: ui(9.5), weight: .semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .frame(width: 10)

                        Text("#\(turn.number)")
                            .font(.ui(size: 11, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))

                        model.agentText(badgeText, size: 10.5)
                            .agentSpans()
                            .font(.ui(size: 10.5, weight: .semibold))
                            .foregroundStyle(turn.isUserTriggered ? Color.accentColor : (badgeText.hasPrefix("@") ? Color.indigo : Color.ink2))
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 1.5)
                            .background(
                                turn.isUserTriggered ? Color(platform: .userBubbleBg) : (badgeText.hasPrefix("@") ? Color.indigo.opacity(0.12) : Color.pillFill),
                                in: Capsule()
                            )
                            .fixedSize()

                        model.agentText(openerPreview, size: 12)
                            .font(.ui(size: 12, weight: .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                            .agentSpans()
                            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                        if turn.isRunning {
                            HStack(spacing: 4) {
                                Circle().fill(Color.green).frame(width: 5.5, height: 5.5)
                                Text("Live")
                                    .font(.ui(size: 10, weight: .semibold))
                                    .foregroundStyle(Color.green)
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.green.opacity(0.12), in: Capsule())
                        }

                        HStack(spacing: 2.5) {
                            ForEach(turn.dotFingerprint) { cat in
                                Circle().fill(cat.color).frame(width: 5, height: 5)
                            }
                        }

                        if let ts = turn.startTs {
                            Text(clockHM(ts))
                                .font(.ui(size: 10.5))
                                .monospacedDigit()
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                    }

                    if isCollapsed && !foldSummary.isEmpty {
                        Text(foldSummary)
                            .font(.ui(size: 10.5))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))
                            .lineLimit(1)
                            .padding(.leading, 18)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    turn.isUserTriggered
                        ? Color(platform: .userBubbleBg).opacity(0.45)
                        : Color(.secondarySystemBackground).opacity(0.8)
                )
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            if !isCollapsed {
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(turn.steps) { step in
                        stepRow(step, turn: turn)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 5)

                if turn.isLatest, let prog = progress {
                    let allSteps = prog.groups.flatMap(\.steps)
                    if !allSteps.isEmpty {
                        activeChecklistCard(allSteps)
                            .padding(.horizontal, 8)
                            .padding(.bottom, 8)
                    }
                }
            }
        }
        .background(Color.paper)
        .overlay(alignment: .leading) {
            Rectangle().fill(accentColor).frame(width: 3)
        }
        .clipShape(RoundedRectangle(cornerRadius: Corner.tile, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(turn.isRunning ? Color.green.opacity(0.42) : Color.cardHairline, lineWidth: turn.isRunning ? 1.0 : 0.75)
        )
    }

    @ViewBuilder
    private func stepRow(_ item: Item, turn: TraceTurn) -> some View {
        let cat = TraceCategory.classify(item)
        let isRunning = turn.isRunning && item.kind == "tool" && item.tool?.running == true && !StepText.waits(item)
        let isSelected = splitMode && selectedItemID == item.id
        let display = itemDisplayTitle(item, turnRunning: turn.isRunning)

        let rowContent = VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 7) {
                Group {
                    if isRunning {
                        NativeSpinner(size: 11)
                    } else {
                        Circle().fill(cat.color).frame(width: 7, height: 7)
                    }
                }
                .frame(width: 12)

                Text(display.kind)
                    .font(.ui(size: 10.5, weight: .semibold))
                    .foregroundStyle(cat == .error ? Color.red : Color.ink2)
                    .lineLimit(1)
                    .fixedSize()

                model.agentText(display.preview, size: 12)
                    .font(.ui(size: 12))
                    .foregroundStyle(cat == .error ? Color.red : Color.primary)
                    .lineLimit(1)
                    .agentSpans()
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                if isRunning {
                    TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
                        let sec = item.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) } ?? 0.5
                        Text(StepText.duration(sec))
                            .font(.ui(size: 10.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.green)
                    }
                    .fixedSize()
                } else if let s = item.tool?.secs, s >= 0.1 {
                    Text(StepText.duration(s))
                        .font(.ui(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(cat == .error ? Color.red : Color(.tertiaryLabel))
                        .fixedSize()
                } else if !splitMode {
                    Image(systemName: "chevron.right")
                        .font(.system(size: ui(9.5), weight: .semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }

            if isRunning {
                let tail = item.tool?.command ?? item.tool?.detail ?? item.tool?.output ?? ""
                if !tail.isEmpty {
                    Text(plain(tail))
                        .font(.system(size: ui(10.5), design: .monospaced))
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3.5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Corner.mark))
                        .padding(.leading, 19)
                }
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5.5)
        .background(
            isRunning
                ? Color.green.opacity(0.08)
                : (isSelected ? Color.pillFill : (cat == .user ? Color(platform: .userBubbleBg).opacity(0.35) : Color.clear)),
            in: .rect(cornerRadius: Corner.row)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                .strokeBorder(isSelected ? Color.line.opacity(0.85) : Color.clear, lineWidth: 0.75)
        )
        .contentShape(.rect)

        if splitMode {
            Button {
                selectedItemID = item.id
                autoFollowLive = false
            } label: { rowContent }
            .buttonStyle(.plain)
        } else {
            NavigationLink(value: item) { rowContent }
                .buttonStyle(.plain)
        }
    }

    private func activeChecklistCard(_ steps: [WorkProgress.Step]) -> some View {
        let active = steps.filter { $0.status != "cancelled" }
        let done = active.filter { $0.status == "completed" }.count
        let fraction: Double = active.isEmpty ? 0 : Double(done) / Double(active.count)
        let visible = steps.filter { $0.status == "working" || $0.status == "pending" }.prefix(3)

        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Current Checklist")
                    .font(.ui(size: 11, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Spacer(minLength: 6)
                Text("\(done) / \(active.count)")
                    .font(.ui(size: 11, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.green)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.line.opacity(0.45))
                    Capsule()
                        .fill(Color.green)
                        .frame(width: max(fraction > 0 ? 4 : 0, geo.size.width * fraction))
                }
            }
            .frame(height: 3.5)
            ForEach(Array(visible)) { step in
                HStack(spacing: 7) {
                    StepGlyph(step: step, size: 12.5).frame(width: 14)
                    Text(step.title)
                        .font(.ui(size: 11.5, weight: step.status == "working" ? .medium : .regular))
                        .foregroundStyle(step.status == "working" ? Color.primary : Color.ink2)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
    }
}

