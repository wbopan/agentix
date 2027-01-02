import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Single-column trace and optional step inspector

struct TraceJump: Identifiable {
    enum Destination {
        case live
        case slot(Range<Double>, near: Double, errorsOnly: Bool)
    }
    let id = UUID()
    let destination: Destination

    init(_ destination: Destination) {
        self.destination = destination
    }
}

struct TraceExplorerView: View {
    @Environment(AppModel.self) private var model
    @Environment(TraceDetailIndex.self) private var traceIndex
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let id: String
    let splitMode: Bool
    var jump: TraceJump?
    var openFile: ((String) -> Void)?

    @Binding var filter: TraceFilter
    @Binding var showControls: Bool
    @State private var query = ""
    @State private var searching = false
    @FocusState private var searchFocused: Bool
    @State private var expandedRuns: Set<String> = []

    private var filtering: Bool { filter != .all || !query.isEmpty }

    private func resetFilters() {
        query = ""
        filter = .all
        searching = false
    }

    @State private var selectedItemID: String? = nil
    @State private var activeTurnID: String? = nil
    @State private var autoFollowLive = true
    @State private var loadingOlder = false
    @State private var didInitialScroll = false
    @State private var lastAutoScrolledBottomID: String? = nil
    @State private var liveFollowTask: Task<Void, Never>? = nil
    private enum ScrollTarget: Equatable {
        case live, earlier, step(String), turn(String)
    }
    @State private var pendingScroll: ScrollTarget?
    @State private var earlierSlot: TraceJump?

    private var detail: SessionDetail? { model.details[id] }
    private var working: Bool { detail?.state.working ?? false }
    let layout: TraceLayoutResult

    private var refreshedLayout: TraceLayoutResult {
        let raw = detail?.items ?? []
        let items = traceIndex.applying(to: raw, session: id, generation: model.serverGeneration)
        return TraceLayout.build(from: items, working: working)
    }

    private func showsThinkingFrontier(for turn: TraceTurn) -> Bool {
        guard turn.isRunning else { return false }
        return !turn.steps.contains { $0.kind == "tool" && $0.tool?.running == true && !StepText.waits($0) }
    }

    private func matches(_ item: Item) -> Bool {
        traceIndex.matches(item, filter: filter, query: query, session: id, generation: model.serverGeneration)
    }

    var body: some View {
        let built = layout
        let visibleItems = filtering ? built.visibleItems.filter { matches($0) } : built.visibleItems
        let pendingItems = filtering ? built.pendingItems.filter { matches($0) } : built.pendingItems
        let matchIDs = Set(visibleItems.map(\.id))
        let turns = filtering ? built.turns.filter { turn in turn.steps.contains { matchIDs.contains($0.id) } } : built.turns
        let traceItems = built.traceItems
        let turnsByItem = built.turnsByItem
        let hasOlder = detail?.hasOlder == true
        let entryDescriptors: [TraceRowLayout.EntryDescriptor] = built.entries.compactMap { entry in
            switch entry {
            case .event(let ev):
                return filtering ? nil : .event(id: ev.id)
            case .turn(let turn):
                let steps = turn.steps.map(\.id).filter { matchIDs.contains($0) }
                if steps.isEmpty { return nil }
                return .turn(
                    id: turn.id,
                    stepIDs: steps,
                    showThinkingFrontier: !filtering && showsThinkingFrontier(for: turn)
                )
            }
        }
        let descriptors: [TraceRowLayout.EntryDescriptor] = entryDescriptors
            + (pendingItems.isEmpty ? [] : [.pending(itemIDs: pendingItems.map(\.id))])
        let readOnly: Set<String> = filtering ? [] : Set(visibleItems.filter(TraceFilter.isExploration).map(\.id))
        let flatRows = TraceRowLayout.flatten(descriptors, hasLeadingHeader: hasOlder,
                                              readOnlyIDs: readOnly, expandedRuns: expandedRuns)
        let bottomRowID = TraceRowLayout.bottomTargetID(in: flatRows)

        let selectedItem = selectedItemID.flatMap { selected in
            matchIDs.contains(selected) || pendingItems.contains(where: { $0.id == selected })
                ? built.itemsByID[selected] : nil
        }
        let currentTurnIndex: Int = {
            guard !turns.isEmpty else { return 0 }
            if let tid = activeTurnID, let idx = turns.firstIndex(where: { $0.id == tid }) {
                return idx
            }
            if let sel = selectedItem, let t = turnsByItem[sel.id], let idx = turns.firstIndex(where: { $0.id == t.id }) {
                return idx
            }
            return turns.count - 1
        }()

        explorerContent(
            errors: showControls ? built.errorCount : 0,
            flatRows: flatRows,
            bottomRowID: bottomRowID,
            hasOlder: hasOlder,
            turns: turns,
            pendingItems: pendingItems,
            turnsByItem: turnsByItem,
            turnsByID: built.turnsByID,
            eventsByID: built.eventsByID,
            itemsByID: built.itemsByID,
            selectedItem: selectedItem,
            currentTurnIndex: currentTurnIndex
        )
        .background {
            Group {
                if !showControls {
                    Button("Find in Steps") {
                        showControls = true
                        searching = true
                    }
                    .keyboardShortcut("f", modifiers: .command)
                }
                Button("Previous Turn") {
                    jumpToTurn(turns: turns, index: currentTurnIndex - 1)
                }
                .keyboardShortcut("[", modifiers: .command)

                Button("Next Turn") {
                    jumpToTurn(turns: turns, index: currentTurnIndex + 1)
                }
                .keyboardShortcut("]", modifiers: .command)
            }
            .hidden()
        }
        .onChange(of: showControls) { _, visible in
            if !visible {
                query = ""
                searching = false
                if filter != .errors { filter = .all }
            }
        }
        .onChange(of: filter) { _, _ in
            if pendingScroll == nil { changeFilter() }
        }
        .onChange(of: id) { _, _ in
            resetFilters()
            expandedRuns.removeAll()
            didInitialScroll = false
            lastAutoScrolledBottomID = nil
            liveFollowTask?.cancel()
            liveFollowTask = nil
            selectedItemID = nil
            activeTurnID = nil
            autoFollowLive = true
            pendingScroll = nil
            earlierSlot = nil
        }
        .onChange(of: traceItems.last?.id) { _, newLast in
            guard !filtering, working, autoFollowLive, newLast != nil else { return }
            activeTurnID = turns.last?.id
        }
        .onChange(of: jump?.id) { _, _ in
            if !splitMode { selectedItemID = nil }
            if let jump { navigate(jump, built: built) }
            else { earlierSlot = nil }
        }
    }

    private func navigate(_ jump: TraceJump, built: TraceLayoutResult) {
        earlierSlot = nil
        liveFollowTask?.cancel()
        let target: String
        switch jump.destination {
        case .live:
            resetFilters()
            autoFollowLive = true
            activeTurnID = built.turns.last?.id
            selectedItemID = nil
            pendingScroll = .live
            return
        case .slot(let range, let timestamp, let errorsOnly):
            guard let item = TraceActivity.target(in: built.visibleItems, range: range, near: timestamp,
                                                   errorsOnly: errorsOnly) else {
                if detail?.hasOlder == true, let earliest = built.visibleItems.compactMap(\.ts).min(),
                   range.lowerBound < earliest {
                    earlierSlot = jump
                    autoFollowLive = false
                    pendingScroll = .earlier
                }
                return
            }
            target = item.id
        }
        resetFilters()
        autoFollowLive = false
        selectedItemID = target
        activeTurnID = built.turnsByItem[target]?.id
        pendingScroll = .step(target)
    }

    private func changeFilter() {
        selectedItemID = nil
        activeTurnID = nil
        earlierSlot = nil
        liveFollowTask?.cancel()
    }

    @ViewBuilder
    private func explorerContent(
        errors: Int,
        flatRows: [TraceFlatRow],
        bottomRowID: String?,
        hasOlder: Bool,
        turns: [TraceTurn],
        pendingItems: [Item],
        turnsByItem: [String: TraceTurn],
        turnsByID: [String: TraceTurn],
        eventsByID: [String: Item],
        itemsByID: [String: Item],
        selectedItem: Item?,
        currentTurnIndex: Int
    ) -> some View {
        let stepList = VStack(spacing: 0) {
            if showControls {
                turnPagerBar(turns: turns, currentIndex: currentTurnIndex)
                TraceFilterBar(
                    filter: $filter,
                    query: Binding(get: { query }, set: { changeFilter(); query = $0 }),
                    searching: $searching, focused: $searchFocused, errors: errors
                )
                Divider()
            }
            turnsScrollView(
                flatRows: flatRows,
                bottomRowID: bottomRowID,
                hasOlder: hasOlder,
                pendingItems: pendingItems,
                turnsByID: turnsByID,
                eventsByID: eventsByID,
                itemsByID: itemsByID,
                activeSelectionID: splitMode ? selectedItem?.id : selectedItemID
            )
        }
        if splitMode {
            GeometryReader { geometry in
                let width = geometry.size.width
                HStack(spacing: 0) {
                    stepList.frame(maxWidth: .infinity, maxHeight: .infinity)
                    if let active = selectedItem {
                        TraceItemReader(
                            item: active, turn: turnsByItem[active.id], sessionID: id,
                            embedded: true, openFile: openFile,
                            close: { selectedItemID = nil }
                        )
                        .id(active.id)
                        .frame(width: min(width * 0.54, max(340, width * 0.42)))
                        .overlay(alignment: .leading) { Divider() }
                        .transition(.edgeSlide(.trailing, reduceMotion: reduceMotion))
                    }
                }
                .animation(reduceMotion ? nil : Motion.standard, value: selectedItem != nil)
                .clipped()
            }
        } else {
            stepList
        }
    }

    private func jumpToTurn(turns: [TraceTurn], index: Int) {
        guard !turns.isEmpty else { return }
        let clamped = max(0, min(turns.count - 1, index))
        let target = turns[clamped]
        autoFollowLive = (clamped == turns.count - 1)
        activeTurnID = target.id
        earlierSlot = nil
        pendingScroll = .turn(target.id)
        selectedItemID = nil
    }

    private func turnPagerBar(turns: [TraceTurn], currentIndex: Int) -> some View {
        let total = turns.count
        let canPrev = currentIndex > 0
        let canNext = currentIndex < total - 1

        return HStack(spacing: 6) {
            Button {
                jumpToTurn(turns: turns, index: currentIndex - 1)
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 28, height: 28)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(!canPrev)
            .opacity(canPrev ? 1 : 0.28)
            .accessibilityLabel("Previous Turn")

            Spacer(minLength: 4)

            if total > 0 {
                Menu {
                    ForEach(Array(turns.enumerated().reversed()), id: \.element.id) { idx, turn in
                        Button {
                            jumpToTurn(turns: turns, index: idx)
                        } label: {
                            let who = turnOriginLabel(turn)
                            let when = turn.startTs.map(clockHM) ?? ""
                            let preview = turnMenuPreview(turn)
                            let title = [
                                "#\(turn.number)",
                                who,
                                when,
                                "(\(turn.steps.count))",
                                preview,
                            ].filter { !$0.isEmpty }.joined(separator: "  ")
                            if idx == currentIndex {
                                Label(title, systemImage: "checkmark")
                            } else {
                                Text(title)
                            }
                        }
                    }
                } label: {
                    Text("Turn \(currentIndex + 1) / \(total)")
                        .font(.ui(size: 12, weight: .semibold))
                        .foregroundStyle(Color.primary)
                        .monospacedDigit()
                        .contentTransition(reduceMotion ? .identity : .numericText())
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .hitArea(.rect)
                }
                .agentDetailQuietMenu()
                .accessibilityLabel("Turn \(currentIndex + 1) of \(total)")
                .accessibilityHint("Jump to a turn")
            } else {
                Text("No turns")
                    .font(.ui(size: 12))
                    .foregroundStyle(Color(.tertiaryLabel))
            }

            Spacer(minLength: 4)

            Button {
                jumpToTurn(turns: turns, index: currentIndex + 1)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 28, height: 28)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(!canNext)
            .opacity(canNext ? 1 : 0.28)
            .accessibilityLabel("Next Turn")
        }
        .padding(.horizontal, 10)
        .frame(height: ui(39))
        .background(Color.paper)
    }

    private func turnsScrollView(
        flatRows: [TraceFlatRow],
        bottomRowID: String?,
        hasOlder: Bool,
        pendingItems: [Item],
        turnsByID: [String: TraceTurn],
        eventsByID: [String: Item],
        itemsByID: [String: Item],
        activeSelectionID: String?
    ) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if hasOlder {
                        loadEarlierRow
                            .id("trace-load-earlier")
                    }

                    if flatRows.isEmpty {
                        ContentUnavailableView(filtering ? "No Matching Steps" : "No Steps Yet", systemImage: filtering ? "magnifyingglass" : "list.bullet.indent")
                            .padding(.top, 48)
                    } else {
                        ForEach(flatRows) { row in
                            flatRowView(
                                row: row,
                                pendingItems: pendingItems,
                                turnsByID: turnsByID,
                                eventsByID: eventsByID,
                                itemsByID: itemsByID,
                                activeSelectionID: activeSelectionID
                            )
                            .id(row.id)
                        }
                    }
                }
                .frame(maxWidth: 800)
                .padding(.horizontal, splitMode ? 24 : 14)
                .frame(maxWidth: .infinity)
            }
            .contentMargins(.vertical, 12, for: .scrollContent)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .background(Color.paper)
            .task(id: "\(id)|\(bottomRowID ?? "")") {
                guard !didInitialScroll, let target = bottomRowID else { return }
                didInitialScroll = true
                lastAutoScrolledBottomID = target
                proxy.scrollTo(target, anchor: .bottom)
                await Task.yield()
                guard !Task.isCancelled else { return }
                proxy.scrollTo(target, anchor: .bottom)
            }
            .onChange(of: bottomRowID) { _, newBottom in
                guard didInitialScroll, let newBottom, newBottom != lastAutoScrolledBottomID else { return }
                lastAutoScrolledBottomID = newBottom
                guard !filtering, working, autoFollowLive else { return }
                liveFollowTask?.cancel()
                liveFollowTask = Task { @MainActor in
                    await Task.yield()
                    guard !Task.isCancelled, working, autoFollowLive else { return }
                    withAnimation(reduceMotion ? nil : Motion.quick) {
                        proxy.scrollTo(newBottom, anchor: .bottom)
                    }
                }
            }
            .onDisappear {
                liveFollowTask?.cancel()
                liveFollowTask = nil
            }
            .onChange(of: pendingScroll) { _, request in
                guard let request else { return }
                pendingScroll = nil
                let target: String
                let anchor: UnitPoint
                switch request {
                case .earlier:
                    target = "trace-load-earlier"
                    anchor = .top
                case .live:
                    guard let bottomRowID else { return }
                    target = bottomRowID
                    anchor = .bottom
                case .turn(let id):
                    target = TraceRowLayout.turnHeaderTargetID(for: id)
                    anchor = .top
                case .step(let id):
                    target = TraceRowLayout.targetID(for: id, in: flatRows)
                    anchor = .center
                }
                withAnimation(reduceMotion ? nil : Motion.quick) { proxy.scrollTo(target, anchor: anchor) }
            }
        }
    }

    @ViewBuilder
    private func flatRowView(
        row: TraceFlatRow,
        pendingItems: [Item],
        turnsByID: [String: TraceTurn],
        eventsByID: [String: Item],
        itemsByID: [String: Item],
        activeSelectionID: String?
    ) -> some View {
        switch row.kind {
        case .event(let eventID):
            if let ev = eventsByID[eventID] {
                eventDivider(ev)
                    .padding(.top, row.hasTopGap ? 14 : 0)
            }
        case .turnHeader(let turnID):
            if let turn = turnsByID[turnID] {
                turnHeaderRow(turn: turn)
                    .padding(.top, row.hasTopGap ? 24 : 8)
                    .padding(.bottom, 8)
            }
        case .step(let turnID, let itemID, _):
            if let turn = turnsByID[turnID], let item = itemsByID[itemID] {
                let isSelected = item.id == activeSelectionID
                let content = stepRow(item, turn: turn, isSelected: isSelected)
                Group {
                    if splitMode {
                        Button {
                            selectedItemID = item.id
                            activeTurnID = turn.id
                            autoFollowLive = false
                            pendingScroll = .step(item.id)
                        } label: {
                            content
                        }
                        .buttonStyle(.plain)
                    } else {
                        NavigationLink(value: item) {
                            content
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                    }
                }
                .padding(.vertical, 4)
            }
        case .exploration(_, let ids, let expanded, _):
            if let first = ids.first {
                let selected = !expanded && activeSelectionID.map(ids.contains) == true
                Button {
                    autoFollowLive = false
                    if expanded { expandedRuns.remove(first) }
                    else { expandedRuns.insert(first) }
                } label: {
                    HStack(spacing: 9) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .frame(width: 18)
                        Text("\(ids.count) reads and searches")
                        if splitMode, let detail = itemsByID[first]?.tool?.detail {
                            Text(verbatim: literalPreview(detail))
                                .font(.system(size: 11.5, design: .monospaced))
                                .lineLimit(1).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if let start = itemsByID[first]?.ts, let last = ids.last,
                           let end = itemsByID[last]?.ts, end > start {
                            Text(StepText.duration(end - start)).monospacedDigit()
                        }
                    }
                    .font(.ui(size: 12, weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .frame(height: splitMode ? 39 : 42)
                    .padding(.horizontal, 10)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .background(selected ? Color.pillFill : Color.clear)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .padding(.vertical, 4)
            }
        case .thinkingFrontier:
            thinkingFrontierRow
        case .pendingHeader:
            pendingHeaderRow(items: pendingItems)
                .padding(.top, row.hasTopGap ? 14 : 0)
                .padding(.bottom, 5)
        case .pendingItem(let itemID, _):
            if let item = itemsByID[itemID] {
                let isSelected = splitMode && item.id == activeSelectionID
                let content = pendingRow(item, isSelected: isSelected)
                Group {
                    if splitMode {
                        Button {
                            selectedItemID = item.id
                            autoFollowLive = false
                        } label: {
                            content
                        }
                        .buttonStyle(.plain)
                    } else {
                        NavigationLink(value: item) {
                            content
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.vertical, 4)
            }
        }
    }

    private var loadEarlierRow: some View {
        HStack {
            Spacer()
            Button {
                guard !loadingOlder else { return }
                loadingOlder = true
                Task {
                    await model.loadOlder(id)
                    loadingOlder = false
                    if let earlierSlot {
                        navigate(earlierSlot, built: refreshedLayout)
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    if loadingOlder { NativeSpinner(size: 11) }
                    Text(loadingOlder ? "Loading earlier turns…" : earlierSlot == nil ? "Load earlier turns" : "Load earlier turns for this time")
                        .font(.ui(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.ink2)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.paper, in: Capsule())
                .overlay(Capsule().strokeBorder(Color.cardHairline, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
            .disabled(loadingOlder)
            Spacer()
        }
    }

    private func eventDivider(_ item: Item) -> some View {
        let label: String = switch item.event {
        case "compacted": "Context compacted".localized
        case "recycled": "Context recycled".localized
        case "moved": item.body.isEmpty ? "Session moved".localized : item.body
        default: item.body.isEmpty ? "Event".localized : item.body
        }
        return HStack(spacing: 8) {
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)
            HStack(spacing: 6) {
                Text(label)
                if let ts = item.ts, ts > 0 {
                    Text(clockHM(ts))
                }
            }
            .font(.ui(size: 10.5))
            .monospacedDigit()
            .foregroundStyle(Color.ink2)
            .fixedSize()
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 2)
    }

    private func turnHeaderRow(turn: TraceTurn) -> some View {
        let count = turn.steps.filter(TraceFilter.isError).count
        return VStack(spacing: 9) {
            HStack(spacing: 7) {
                Text("TURN \(turn.number)").fontWeight(.semibold)
                if !turn.isUserTriggered { Text(turnOriginLabel(turn)).lineLimit(1) }
                Spacer(minLength: 4)
                if let ts = turn.startTs { Text(clockHM(ts)) }
                if !turn.isRunning, let seconds = turn.durationSeconds {
                    Text(StepText.duration(seconds))
                }
                if count > 0 {
                    Text(count == 1 ? "1 error" : "\(count) errors").foregroundStyle(Color.red)
                } else if let last = turn.steps.last, TraceWireProperties.displayName(for: last) == "no_reply_needed" {
                    Text("Silent")
                }
            }
            .font(.ui(size: 12))
            .monospacedDigit()
            .foregroundStyle(Color.ink2)
            Divider()
        }
    }

    private func pendingHeaderRow(items: [Item]) -> some View {
        let allFailed = items.allSatisfy { $0.local == "failed" }
        let headerLabel = allFailed ? "NOT SENT" : "QUEUED"
        let countLabel = "\(items.count) \(items.count == 1 ? "message" : "messages")"

        return HStack(spacing: 8) {
            Text(headerLabel)
                .font(.ui(size: 10.5, weight: .semibold))
                .foregroundStyle(allFailed ? Color.red : Color(.tertiaryLabel))
                .lineLimit(1)

            Spacer(minLength: 6)

            Text(countLabel)
                .font(.ui(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(Color(.tertiaryLabel))
                .lineLimit(1)
        }
        .padding(.horizontal, 6)
    }

    private func pendingRow(_ item: Item, isSelected: Bool) -> some View {
        let failed = item.local == "failed"
        let badge = failed ? "Not sent".localized : "Queued".localized
        let isUserLike = item.kind == "user" || !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let preview: String = {
            if isUserLike {
                let raw = (item.cite?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? item.body
                return plainPreview(raw)
            }
            let who = literalPreview(item.sender.map { "@\($0)" } ?? (item.source == "timer" ? "Scheduled".localized : "Wake".localized), maxChars: 48)
            let body = boundedInboxPreview(item.body)
            return [who, body].filter { !$0.isEmpty }.joined(separator: " ")
        }()
        let rowHeight: CGFloat = splitMode ? 39 : 42
        let rowFill: Color = isSelected
            ? Color.pillFill
            : (failed ? Color.red.opacity(0.09) : (isUserLike ? Color(platform: PlatformColor.userBubbleBg).opacity(0.55) : Color.bubble.opacity(0.45)))
        let rowStroke: Color = isSelected
            ? (failed ? Color.red.opacity(0.45) : (isUserLike ? Color.accentColor.opacity(0.45) : Color.line.opacity(0.7)))
            : Color.clear

        return HStack(spacing: 9) {
            Sym(failed ? "error" : "schedule", size: 16)
                .foregroundStyle(failed ? Color.red : Color.ink2)
                .frame(width: 18, height: 18)

            Text(badge)
                .font(.ui(size: 10.5, weight: .medium))
                .foregroundStyle(failed ? Color.red : Color.ink2)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(failed ? Color.red.opacity(0.12) : Color.bubble, in: .capsule)
                .fixedSize()

            model.agentText(preview, size: 12.5)
                .agentSpans()
                .font(.ui(size: 12.5, weight: .medium))
                .foregroundStyle(isUserLike ? Color(platform: PlatformColor.userBubbleInk) : Color.primary)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            if let ts = item.ts, ts > 0 {
                Text(clockHM(ts))
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
                    .fixedSize()
            }

            if !splitMode {
                Image(systemName: "chevron.right")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
        .padding(.horizontal, 10)
        .frame(height: rowHeight)
        .background(rowFill, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(rowStroke, lineWidth: isSelected ? 0.8 : 0)
        )
        .contentShape(.rect)
    }

    private func stepRow(_ item: Item, turn: TraceTurn, isSelected: Bool) -> some View {
        let role = stepVisualRole(item, turnRunning: turn.isRunning)
        let parts = stepRowParts(item, role: role, running: role == .live)
        return Group {
            switch role {
            case .user, .reply, .thought, .peer:
                TraceProseRow(item: item, session: id, user: role == .user,
                              peer: role == .peer, fallback: parts.detail)
            case .error:
                TraceToolPreview(item: item, session: id, selected: isSelected)
            case .live, .tool:
                if role == .tool, TraceFilter.category(item) == .edits {
                    TraceToolPreview(item: item, session: id, selected: isSelected)
                } else {
                    HStack(spacing: 8) {
                        stepRowIcon(item, role: role).frame(width: 18)
                        Text(verbatim: parts.act)
                            .font(.ui(size: 12.5, weight: .medium)).lineLimit(1)
                        if !parts.detail.isEmpty {
                            Text(verbatim: parts.detail)
                                .font(.system(size: 11.5, design: .monospaced))
                                .lineLimit(1).truncationMode(.middle)
                        }
                        Spacer(minLength: 0)
                        stepRowMeta(item, role: role)
                    }
                    .foregroundStyle(Color.ink2)
                    .padding(.horizontal, 6)
                    .frame(minHeight: splitMode ? 30 : 42)
                }
            }
        }
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay {
            if isSelected {
                RoundedRectangle(cornerRadius: Corner.tile)
                    .strokeBorder(Color.accentColor.opacity(0.55), lineWidth: 1)
            }
        }
        .contentShape(.rect)
    }

    private var thinkingFrontierRow: some View {
        HStack(spacing: 9) {
            NativeSpinner(size: 11)
                .frame(width: 18, height: 18)
            Text("Thinking…")
                .font(.ui(size: 12.5, weight: .medium))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 10)
        .frame(height: splitMode ? 39 : 42)
        .background(Color.accentColor.opacity(0.08), in: .rect(cornerRadius: Corner.row))
        .padding(.top, 3)
    }

    @ViewBuilder
    private func stepRowIcon(_ item: Item, role: StepVisualRole) -> some View {
        switch role {
        case .live:
            NativeSpinner(size: 11)
        case .user:
            Sym("person", size: 17).foregroundStyle(Color.accentColor)
        case .peer:
            Sym(item.source == "timer" ? "schedule" : "south_west", size: 17).foregroundStyle(Color.indigo)
        case .reply:
            Sym("chat_bubble", size: 17).foregroundStyle(Color.ink2)
        case .thought:
            Sym("lightbulb", size: 17).foregroundStyle(Color(.tertiaryLabel))
        case .error:
            Sym("error", size: 17).foregroundStyle(Color.red)
        case .tool:
            ToolIcon(name: StepText.icon(item), size: 17)
                .foregroundStyle(Color.ink2)
        }
    }

    @ViewBuilder
    private func stepRowMeta(_ item: Item, role: StepVisualRole) -> some View {
        if role == .live {
            TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
                let sec = item.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
                Text(sec.map(StepText.duration) ?? "Live".localized)
                    .font(.ui(size: 11, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
                    .fixedSize()
            }
        } else if let s = item.tool?.secs, s >= 0 {
            Text(StepText.duration(s))
                .font(.ui(size: 11))
                .monospacedDigit()
                .foregroundStyle(role == .error ? Color.red : Color.ink2)
                .fixedSize()
        } else if let ts = item.ts, ts > 0 {
            Text(clockHM(ts))
                .font(.ui(size: 11))
                .monospacedDigit()
                .foregroundStyle(Color.ink2)
                .fixedSize()
        }
    }

    private enum StepVisualRole {
        case user, peer, reply, thought, tool, error, live
    }

    private func stepVisualRole(_ item: Item, turnRunning: Bool) -> StepVisualRole {
        switch item.kind {
        case "user": return .user
        case "inbox", "wake":
            let hasCite = !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            return hasCite ? .user : .peer
        case "agent", "commentary": return .reply
        case "thought": return .thought
        case "error": return .error
        case "tool":
            guard let t = item.tool else { return .tool }
            if turnRunning && t.running && !StepText.waits(item) { return .live }
            if TraceFilter.isError(item) { return .error }
            let nm = (t.name ?? "").lowercased()
            if nm.contains("send_message") || nm == "user_message" { return .reply }
            return .tool
        default:
            return .tool
        }
    }

    private func stepRowParts(_ item: Item, role: StepVisualRole, running: Bool) -> (act: String, detail: String, detailMono: Bool) {
        switch role {
        case .user:
            let raw = (item.cite?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? item.body
            return ("", plainPreview(raw), false)
        case .peer:
            let who = literalPreview(item.sender.map { "@\($0)" } ?? (item.source == "timer" ? "Scheduled".localized : "Wake".localized), maxChars: 48)
            return (who, boundedInboxPreview(item.body), false)
        case .reply:
            let txt = item.userMessageText ?? item.body
            return ("", plainPreview(txt.isEmpty ? StepText.line(item, running: false) : txt), false)
        case .thought:
            let trimmed = item.body.drop(while: \.isWhitespace)
            let head = trimmed.index(trimmed.startIndex, offsetBy: 480, limitedBy: trimmed.endIndex)
                .map { trimmed[..<$0] } ?? trimmed
            let firstLine = head.split(maxSplits: 1, whereSeparator: \.isNewline).first.map(String.init) ?? ""
            return ("Thought", plainPreview(firstLine.replacingOccurrences(of: "**", with: "")), false)
        case .error:
            let failure = TraceWireProperties.failureDetail(for: item)
            if let exit = failure.exit, exit != 0 {
                return ("Exit \(exit)", literalPreview(failure.message), false)
            }
            return ("Error", plainPreview(failure.message), false)
        case .tool, .live:
            let t = item.tool
            let actArr = t?.act
            let act: String
            let detail: String
            if let pair = actArr, pair.count == 2 {
                act = literalPreview(pair[running ? 0 : 1], maxChars: 64)
                detail = literalPreview(t?.detail ?? "")
            } else {
                let line = StepText.inspectorLine(item, running: running)
                if let sp = line.firstIndex(of: " ") {
                    act = literalPreview(String(line[..<sp]), maxChars: 64)
                    detail = literalPreview(String(line[line.index(after: sp)...]))
                } else {
                    act = literalPreview(line, maxChars: 64)
                    detail = literalPreview(t?.detail ?? "")
                }
            }
            let isMono = act.hasPrefix("Run on ") || act.hasPrefix("Ran on ") || act.hasPrefix("Running on ")
            return (act, detail, isMono)
        }
    }

    private func turnOriginLabel(_ turn: TraceTurn) -> String {
        if turn.isUserTriggered { return "You" }
        if let sender = turn.opener?.sender, !sender.isEmpty { return "@\(sender)" }
        if turn.opener?.source == "timer" { return "Timer".localized }
        return ""
    }

    private func turnMenuPreview(_ turn: TraceTurn) -> String {
        guard let first = turn.steps.first else { return "" }
        let role = stepVisualRole(first, turnRunning: turn.isRunning)
        let parts = stepRowParts(first, role: role, running: role == .live)
        let combined = [parts.act, parts.detail].filter { !$0.isEmpty }.joined(separator: " ")
        return String(combined.prefix(42))
    }
}
