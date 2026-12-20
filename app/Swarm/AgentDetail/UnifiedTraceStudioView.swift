import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Mac & Wide iPad Unified Trace Studio (Proposal A)

struct UnifiedTraceStudioView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss

    let id: String
    let look: Look
    let state: AgentState
    let dismissAndRun: (@escaping @MainActor () -> Void) -> Void

    @State private var info: SessionInfo?
    @State private var window: TimelineWindow = .h24
    @State private var granularity: SpendGranularity = .m15
    @State private var selectedSlotIdx: Int? = nil
    @State private var timelineExpanded = true
    @State private var showTriggersPopover = false
    @State private var copiedID = false
    @State private var recycling = false
    @State private var jumpToTimestamp: Double? = nil

    private var facts: AgentFacts { AgentFacts(id: id, model: model) }
    private var liveItems: [Item] { model.details[id]?.items ?? [] }
    private var working: Bool { model.details[id]?.state.working ?? false }

    private var activeRunningTool: Item? {
        guard working else { return nil }
        return liveItems.last(where: { $0.kind == "tool" && $0.tool?.running == true && !StepText.waits($0) })
    }

    init(
        id: String,
        look: Look,
        state: AgentState,
        dismissAndRun: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.look = look
        self.state = state
        self.dismissAndRun = dismissAndRun
        _info = State(initialValue: AgentCardInfoCache.get(id))
    }

    var body: some View {
        VStack(spacing: 0) {
            studioHeader
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            if timelineExpanded {
                TrajectoryTimelineView(
                    info: info,
                    liveItems: liveItems,
                    compactMode: false,
                    window: $window,
                    granularity: $granularity,
                    selectedSlotIdx: $selectedSlotIdx,
                    onSelectSlotTimestamp: { ts in jumpToTimestamp = ts }
                )
                .padding(.horizontal, ui(18))
                .padding(.vertical, 10)
                .background(Color(.secondarySystemBackground).opacity(0.65))
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
            }

            TraceExplorerView(
                id: id,
                splitMode: true,
                externalScrollTargetTs: jumpToTimestamp
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Color.paper)
        .task(id: "\(id)|\(state.isBusy)") {
            await loadInfo(id: id, isBusy: state.isBusy, model: model) { fresh in
                withAnimation(Motion.slow) { info = fresh }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .openConversationFromDetail)) { note in
            if let conv = note.object as? String {
                nav.openInMain(conv)
            }
        }
    }

    private var studioHeader: some View {
        let agent = facts
        let canEdit = !agent.isSubagent
        let costLine = formattedCostHeadline(info)
        let hitLine = formattedCacheHit(info)
        let modelLabel = formattedModelName(info: info, fallback: model.summary(id)?.model)
        let ctxText: String? = info?.context.flatMap { c in
            guard c.max > 0 else { return nil }
            let pct = Int((Double(c.used) / Double(c.max) * 100).rounded())
            return "Ctx \(compact(c.used)) / \(compact(c.max)) (\(pct)%)"
        }
        let bgCount = model.details[id]?.state.backgroundTasks?.count ?? 0
        let wakeCount = info?.triggers?.scheduledWakes.count ?? 0
        let subCount = info?.triggers?.subscriptions.count ?? 0
        let triggerCount = bgCount + wakeCount + subCount
        let triggersTitle: String = {
            if triggerCount == 0 { return "Triggers" }
            var parts: [String] = []
            if wakeCount > 0 { parts.append("\(wakeCount) check-in") }
            if bgCount > 0 { parts.append("\(bgCount) bg") }
            if parts.isEmpty && subCount > 0 { parts.append("\(subCount) sub") }
            return "Triggers (\(parts.joined(separator: ", ")))"
        }()

        return HStack(spacing: ui(12)) {
            HStack(spacing: ui(10)) {
                Button {
                    guard canEdit else { return }
                    let target = agent.pickerTarget
                    dismissAndRun { nav.keys.picking = target }
                } label: {
                    AgentIcon(look: look, size: ui(34), state: state).hitArea(.circle)
                }
                .buttonStyle(.plain)
                .disabled(!canEdit)

                VStack(alignment: .leading, spacing: 1.5) {
                    HStack(spacing: 8) {
                        Button {
                            guard canEdit else { return }
                            let targetID = id
                            dismissAndRun { nav.keys.renaming = targetID }
                        } label: {
                            Text(agent.name)
                                .font(.ui(size: 14.5, weight: .semibold))
                                .foregroundStyle(Color.primary)
                                .lineLimit(1)
                        }
                        .buttonStyle(.plain)
                        .disabled(!canEdit)

                        if working {
                            liveHeaderBadge
                        }
                    }

                    HStack(spacing: 8) {
                        if let boardID = agent.boardID(model) {
                            Text("@\(boardID)")
                        }
                        if let modelLabel { Text(modelLabel) }
                        if let ctxText { Text(ctxText).monospacedDigit() }
                    }
                    .font(.ui(size: 11.5))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .trailing, spacing: 1) {
                Text(costLine.amount)
                    .font(.ui(size: 15, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
                HStack(spacing: 6) {
                    Text(costLine.window)
                    if let hitLine { Text(hitLine) }
                }
                .font(.ui(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(Color(.tertiaryLabel))
            }
            .fixedSize()

            Rectangle()
                .fill(Color.cardHairline)
                .frame(width: 0.5, height: 24)

            HStack(spacing: ui(6)) {
                Button {
                    withAnimation(Motion.quick) { timelineExpanded.toggle() }
                } label: {
                    Image(systemName: timelineExpanded ? "chart.bar.xaxis" : "chart.bar")
                        .font(.system(size: ui(11.5), weight: .medium))
                        .foregroundStyle(timelineExpanded ? Color.primary : Color.ink2)
                        .frame(width: ui(28), height: ui(28))
                        .background(Color.pillFill, in: Circle())
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(timelineExpanded ? "Hide Timeline" : "Show Timeline")

                Button { showTriggersPopover.toggle() } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "bell")
                            .font(.system(size: ui(11), weight: .medium))
                            .foregroundStyle(triggerCount > 0 ? Color.primary : Color.ink2)
                        Text(triggersTitle)
                            .font(.ui(size: 11.5, weight: .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, ui(10))
                    .frame(height: ui(28))
                }
                .buttonStyle(CardCapsuleButtonStyle())
                .popover(isPresented: $showTriggersPopover, arrowEdge: .top) {
                    ScrollView {
                        ContextAndTriggersPanel(id: id, info: info, dismissAndRun: dismissAndRun)
                            .padding(18)
                    }
                    .frame(width: ui(380), height: ui(440))
                    .background(Color.paper)
                    .environment(model)
                }

                AgentActionDock(
                    id: id,
                    state: state,
                    compact: false,
                    copiedID: $copiedID,
                    recycling: $recycling,
                    dismissAndRun: dismissAndRun
                )

                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: ui(11.5), weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: ui(28), height: ui(28))
                        .background(Color.pillFill, in: Circle())
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
            }
        }
        .padding(.horizontal, ui(18))
        .frame(height: ui(56))
    }

    private var liveHeaderBadge: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
            let running = activeRunningTool
            let label = running.map { StepText.line($0, running: true) } ?? "Working"
            let sec = running?.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
            HStack(spacing: 5) {
                NativeSpinner(size: 10.5)
                Text(label)
                    .font(.ui(size: 11, weight: .semibold))
                    .foregroundStyle(Color.green)
                    .lineLimit(1)
                if let sec {
                    Text(StepText.duration(sec))
                        .font(.ui(size: 11, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.green)
                }
            }
            .padding(.horizontal, 8.5)
            .padding(.vertical, 3)
            .background(Color.green.opacity(0.12), in: Capsule())
            .frame(maxWidth: ui(260), alignment: .leading)
        }
    }
}

