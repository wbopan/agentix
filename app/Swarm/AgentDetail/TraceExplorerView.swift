import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Grouped Inset Turn Cards & Turn Pager

struct TraceExplorerView: View {
    @Environment(AppModel.self) private var model

    let id: String
    let splitMode: Bool
    var externalScrollTargetTs: Double? = nil
    var liveJumpNonce: Int = 0

    @State private var selectedItemID: String? = nil
    @State private var activeTurnID: String? = nil
    @State private var autoFollowLive = true
    @State private var loadingOlder = false
    @State private var didInitialScroll = false
    @State private var pendingTurnScrollID: String? = nil
    @State private var pendingTurnScrollAnchor: UnitPoint = .top

    private var detail: SessionDetail? { model.details[id] }
    private var working: Bool { detail?.state.working ?? false }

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

    private func buildEntries(from items: [Item]) -> (entries: [TraceEntry], turns: [TraceTurn], visibleItems: [Item], turnsByItem: [String: TraceTurn]) {
        var out: [TraceEntry] = []
        var turns: [TraceTurn] = []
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
            let turnID = curOpener?.id ?? allInTurn.first?.id ?? "turn-\(turnNumber)"
            let times = allInTurn.compactMap(\.ts).filter { $0 > 0 }
            let turn = TraceTurn(
                id: turnID,
                number: turnNumber,
                opener: curOpener,
                steps: allInTurn,
                allSteps: allInTurn,
                startTs: times.min(),
                endTs: times.max(),
                isLatest: isLatest,
                isRunning: isLatest && working
            )
            out.append(.turn(turn))
            turns.append(turn)
            visibleFlat.append(contentsOf: allInTurn)
            for it in allInTurn { turnLookup[it.id] = turn }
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
        return (out, turns, visibleFlat, turnLookup)
    }

    var body: some View {
        let items = orderedItems
        let built = buildEntries(from: items)
        let entries = built.entries
        let turns = built.turns
        let visibleItems = built.visibleItems
        let turnsByItem = built.turnsByItem

        let selectedItem: Item? = visibleItems.first(where: { $0.id == selectedItemID })
            ?? activeRunningItem
            ?? visibleItems.last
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
        let currentTurn: TraceTurn? = turns.indices.contains(currentTurnIndex) ? turns[currentTurnIndex] : nil

        explorerContent(
            items: items,
            entries: entries,
            turns: turns,
            turnsByItem: turnsByItem,
            selectedItem: selectedItem,
            currentTurnIndex: currentTurnIndex,
            currentTurn: currentTurn
        )
        .background {
            Group {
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
        .onChange(of: items.last?.id) { _, newLast in
            guard working, autoFollowLive, let newLast else { return }
            if splitMode { selectedItemID = newLast }
            activeTurnID = turns.last?.id
        }
        .onChange(of: liveJumpNonce) { _, _ in
            autoFollowLive = true
            if let lastTurn = turns.last {
                activeTurnID = lastTurn.id
            }
            pendingTurnScrollAnchor = .bottom
            pendingTurnScrollID = "trace-bottom"
            if let live = activeRunningItem ?? visibleItems.last {
                selectedItemID = live.id
            }
        }
    }

    @ViewBuilder
    private func explorerContent(
        items: [Item],
        entries: [TraceEntry],
        turns: [TraceTurn],
        turnsByItem: [String: TraceTurn],
        selectedItem: Item?,
        currentTurnIndex: Int,
        currentTurn: TraceTurn?
    ) -> some View {
        if splitMode {
            HStack(spacing: 0) {
                VStack(spacing: 0) {
                    turnPagerBar(turns: turns, currentIndex: currentTurnIndex)
                    Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                    turnsScrollView(
                        entries: entries,
                        turns: turns,
                        currentTurn: currentTurn,
                        activeSelectionID: selectedItem?.id,
                        lastID: items.last?.id
                    )
                }
                .frame(minWidth: ui(410), idealWidth: ui(468), maxWidth: ui(540), maxHeight: .infinity)

                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(width: 0.5)

                Group {
                    if let active = selectedItem {
                        TraceItemReader(
                            item: active,
                            turn: turnsByItem[active.id],
                            sessionID: id,
                            embedded: true
                        )
                    } else {
                        ContentUnavailableView("No Steps Yet", systemImage: "list.bullet.indent")
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .animatedSwap(selectedItem?.id, animation: Motion.quick)
            }
        } else {
            VStack(spacing: 0) {
                turnPagerBar(turns: turns, currentIndex: currentTurnIndex)
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                turnsScrollView(
                    entries: entries,
                    turns: turns,
                    currentTurn: currentTurn,
                    activeSelectionID: selectedItem?.id,
                    lastID: items.last?.id
                )
            }
        }
    }

    private func jumpToTurn(turns: [TraceTurn], index: Int) {
        guard !turns.isEmpty else { return }
        let clamped = max(0, min(turns.count - 1, index))
        let target = turns[clamped]
        autoFollowLive = (clamped == turns.count - 1)
        activeTurnID = target.id
        pendingTurnScrollAnchor = .top
        pendingTurnScrollID = "turn-\(target.id)"
        if splitMode, let pick = target.steps.last {
            selectedItemID = pick.id
        }
    }

    private func turnPagerBar(turns: [TraceTurn], currentIndex: Int) -> some View {
        let total = turns.count
        let current = turns.indices.contains(currentIndex) ? turns[currentIndex] : nil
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

            if total > 0, let current {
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
                    HStack(spacing: 6) {
                        Text("Turn \(currentIndex + 1) / \(total)")
                            .font(.ui(size: 12, weight: .semibold))
                            .foregroundStyle(Color.primary)
                        if let ts = current.startTs {
                            Text(clockHM(ts))
                                .font(.ui(size: 11.5))
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                        Text("\(current.steps.count) \(current.steps.count == 1 ? "step" : "steps")")
                            .font(.ui(size: 11.5))
                            .foregroundStyle(Color(.tertiaryLabel))
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                    .monospacedDigit()
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .contentShape(.rect)
                }
                .agentDetailQuietMenu()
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
        entries: [TraceEntry],
        turns: [TraceTurn],
        currentTurn: TraceTurn?,
        activeSelectionID: String?,
        lastID: String?
    ) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if detail?.hasOlder == true {
                        loadEarlierRow
                    }

                    if entries.isEmpty {
                        ContentUnavailableView("No Steps Yet", systemImage: "list.bullet.indent")
                            .padding(.top, 48)
                    } else {
                        ForEach(entries) { entry in
                            switch entry {
                            case .event(let ev):
                                eventDivider(ev)
                                    .id(entry.id)
                            case .turn(let turn):
                                turnCard(
                                    turn: turn,
                                    isCurrent: currentTurn?.id == turn.id,
                                    activeSelectionID: activeSelectionID
                                )
                                .id("turn-\(turn.id)")
                            }
                        }
                    }

                    Color.clear.frame(height: 6).id("trace-bottom")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .background(Color(.secondarySystemBackground).opacity(0.65))
            .task(id: turns.last?.id) {
                guard !didInitialScroll, let lastTurn = turns.last else { return }
                didInitialScroll = true
                // Materialize the final turn card via its direct LazyVStack ID first,
                // then settle onto the bottom sentinel once its rows have been measured.
                proxy.scrollTo("turn-\(lastTurn.id)", anchor: .bottom)
                await Task.yield()
                guard !Task.isCancelled else { return }
                proxy.scrollTo("trace-bottom", anchor: .bottom)
            }
            .onChange(of: pendingTurnScrollID) { _, scrollTarget in
                guard let scrollTarget else { return }
                let anchor = pendingTurnScrollAnchor
                withAnimation(Motion.quick) {
                    proxy.scrollTo(scrollTarget, anchor: anchor)
                }
                pendingTurnScrollID = nil
            }
            .onChange(of: lastID) { _, newLast in
                guard working, autoFollowLive, newLast != nil else { return }
                withAnimation(Motion.quick) {
                    proxy.scrollTo("trace-bottom", anchor: .bottom)
                }
            }
            .onChange(of: externalScrollTargetTs) { _, targetTs in
                guard let targetTs else { return }
                let datedTurns = turns.filter { $0.startTs != nil }
                let match = datedTurns.first(where: { turn in
                    let s = turn.startTs ?? 0
                    let e = turn.endTs ?? s
                    return targetTs >= s && targetTs <= e
                }) ?? datedTurns.min(by: { a, b in
                    let as0 = a.startTs ?? 0, ae0 = a.endTs ?? as0
                    let bs0 = b.startTs ?? 0, be0 = b.endTs ?? bs0
                    let da = targetTs < as0 ? (as0 - targetTs) : (targetTs > ae0 ? (targetTs - ae0) : 0)
                    let db = targetTs < bs0 ? (bs0 - targetTs) : (targetTs > be0 ? (targetTs - be0) : 0)
                    return da < db
                })
                if let match {
                    autoFollowLive = false
                    activeTurnID = match.id
                    if splitMode, let step = match.steps.min(by: { abs(($0.ts ?? 0) - targetTs) < abs(($1.ts ?? 0) - targetTs) }) {
                        selectedItemID = step.id
                    }
                    withAnimation(Motion.quick) {
                        proxy.scrollTo("turn-\(match.id)", anchor: .top)
                    }
                }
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
                    await MainActor.run { loadingOlder = false }
                }
            } label: {
                HStack(spacing: 6) {
                    if loadingOlder { NativeSpinner(size: 11) }
                    Text(loadingOlder ? "Loading earlier turns…" : "Load earlier turns")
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
        case "compacted": "Context compacted"
        case "recycled": "Context recycled"
        case "moved": item.body.isEmpty ? "Session moved" : item.body
        default: item.body.isEmpty ? "Event" : item.body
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
            .foregroundStyle(Color(.tertiaryLabel))
            .fixedSize()
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 2)
    }

    private func turnCard(turn: TraceTurn, isCurrent: Bool, activeSelectionID: String?) -> some View {
        let origin = turnOriginLabel(turn)
        let hasLiveTool = turn.steps.contains { $0.kind == "tool" && $0.tool?.running == true && !StepText.waits($0) }
        let showThinkingFrontier = turn.isRunning && !hasLiveTool

        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Text("TURN \(turn.number)")
                    if !origin.isEmpty {
                        Text(origin)
                    }
                }
                .font(.ui(size: 10.5, weight: .semibold))
                .foregroundStyle(Color(.tertiaryLabel))
                .lineLimit(1)

                Spacer(minLength: 6)

                HStack(spacing: 6) {
                    Text("\(turn.steps.count) \(turn.steps.count == 1 ? "step" : "steps")")
                    if let ts = turn.startTs {
                        Text(clockHM(ts))
                    }
                }
                .font(.ui(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(Color(.tertiaryLabel))
                .lineLimit(1)
            }
            .padding(.horizontal, 6)

            VStack(alignment: .leading, spacing: 2) {
                ForEach(turn.steps) { item in
                    let isSelected = splitMode && item.id == activeSelectionID
                    let row = stepRow(item, turn: turn, isSelected: isSelected)
                        .id("row-\(item.id)")

                    if splitMode {
                        Button {
                            selectedItemID = item.id
                            activeTurnID = turn.id
                            autoFollowLive = turn.isLatest && (item.id == turn.steps.last?.id)
                        } label: {
                            row
                        }
                        .buttonStyle(.plain)
                    } else {
                        NavigationLink(value: item) {
                            row
                        }
                        .buttonStyle(.plain)
                    }
                }

                if showThinkingFrontier {
                    thinkingFrontierRow
                }
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 6)
            .background(Color.paper, in: .rect(cornerRadius: Corner.block))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                    .strokeBorder(isCurrent ? Color.line.opacity(0.65) : Color.cardHairline, lineWidth: 0.5)
            )
        }
    }

    private func stepRow(_ item: Item, turn: TraceTurn, isSelected: Bool) -> some View {
        let role = stepVisualRole(item, turnRunning: turn.isRunning)
        let isAnchor = role == .user || role == .peer || role == .reply || role == .live
        let isMid = !isAnchor && turn.steps.count > 1
        let isRunning = role == .live
        let parts = stepRowParts(item, role: role, running: isRunning)
        let rowHeight: CGFloat = splitMode ? 39 : 42

        let rowFill: Color = {
            if isSelected { return Color.pillFill }
            switch role {
            case .user: return Color(platform: PlatformColor.userBubbleBg).opacity(0.78)
            case .reply: return Color.bubble.opacity(0.8)
            case .peer: return Color.bubble.opacity(0.45)
            case .live: return Color.green.opacity(0.10)
            case .error: return Color.red.opacity(0.09)
            case .tool, .thought: return Color.clear
            }
        }()

        let rowStroke: Color = {
            if isSelected {
                if role == .user { return Color.accentColor.opacity(0.45) }
                if role == .live { return Color.green.opacity(0.45) }
                return Color.line.opacity(0.7)
            }
            return Color.clear
        }()

        let rowCorner: CGFloat = (role == .user || role == .reply) ? Corner.tile : Corner.row

        return HStack(spacing: 9) {
            stepRowIcon(item, role: role)
                .frame(width: 18, height: 18)

            HStack(spacing: 6) {
                if !parts.act.isEmpty {
                    model.agentText(parts.act, size: 12.5)
                        .font(.ui(size: 12.5, weight: role == .thought ? .regular : .medium))
                        .foregroundStyle(role == .error ? Color.red : (role == .thought ? Color.ink2 : Color.primary))
                        .agentSpans()
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                if !parts.detail.isEmpty {
                    if parts.detailMono {
                        Text(parts.detail)
                            .font(.system(size: 11.4, design: .monospaced))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else {
                        let detailColor: Color = role == .user
                            ? Color(platform: PlatformColor.userBubbleInk)
                            : (role == .reply ? Color.primary : (role == .thought ? Color(.tertiaryLabel) : Color.ink2))
                        model.agentText(parts.detail, size: 12.5)
                            .agentSpans()
                            .font(.ui(size: 12.5, weight: role == .user ? .medium : .regular))
                            .italic(role == .thought)
                            .foregroundStyle(detailColor)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            stepRowMeta(item, role: role)

            if !splitMode {
                Image(systemName: "chevron.right")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
        .padding(.horizontal, 10)
        .frame(height: rowHeight)
        .background(rowFill, in: .rect(cornerRadius: rowCorner))
        .overlay(
            RoundedRectangle(cornerRadius: rowCorner, style: .continuous)
                .strokeBorder(rowStroke, lineWidth: isSelected ? 0.8 : 0)
        )
        .padding(.leading, isMid ? 14 : 0)
        .overlay(alignment: .leading) {
            if isMid {
                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(width: 1)
                    .padding(.leading, 13)
                    .padding(.vertical, -2)
            }
        }
        .padding(.bottom, (role == .user || role == .peer) ? 3 : 0)
        .padding(.top, (role == .reply || role == .live) ? 3 : 0)
        .contentShape(.rect)
    }

    private var thinkingFrontierRow: some View {
        HStack(spacing: 9) {
            NativeSpinner(size: 11)
                .frame(width: 18, height: 18)
            Text("Thinking…")
                .font(.ui(size: 12.5, weight: .medium))
                .foregroundStyle(Color.green)
                .lineLimit(1)
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 10)
        .frame(height: splitMode ? 39 : 42)
        .background(Color.green.opacity(0.10), in: .rect(cornerRadius: Corner.row))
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
                Text(sec.map(StepText.duration) ?? "Live")
                    .font(.ui(size: 11, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.green)
                    .fixedSize()
            }
        } else if let s = item.tool?.secs, s >= 0 {
            Text(StepText.duration(s))
                .font(.ui(size: 11))
                .monospacedDigit()
                .foregroundStyle(role == .error ? Color.red : Color(.tertiaryLabel))
                .fixedSize()
        } else if let ts = item.ts, ts > 0 {
            Text(clockHM(ts))
                .font(.ui(size: 11))
                .monospacedDigit()
                .foregroundStyle(Color(.tertiaryLabel))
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
            if t.status == "failed" { return .error }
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
            let who = literalPreview(item.sender.map { "@\($0)" } ?? (item.source == "timer" ? "Scheduled" : "Wake"), maxChars: 48)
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
            let msg = item.body.isEmpty ? (item.tool?.output ?? "Run failed") : item.body
            return ("Error", plainPreview(msg), false)
        case .tool, .live:
            let t = item.tool
            let actArr = t?.act
            let act: String
            let detail: String
            if let pair = actArr, pair.count == 2 {
                act = literalPreview(pair[running ? 0 : 1], maxChars: 64)
                detail = literalPreview(t?.detail ?? "")
            } else {
                let line = StepText.line(item, running: running)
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
        if turn.opener?.source == "timer" { return "Timer" }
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
