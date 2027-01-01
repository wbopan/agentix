import AgentixCore
import SwiftUI

/// Compute the bell and the next wake from the same sources on every device.
@MainActor
struct AgentDetailSignals {
    let badgeCount: Int
    let hasPausedFailures: Bool
    let nextWake: Double?

    init(id: String, model: AppModel, info: SessionInfo?, automations: AutomationStore) {
        let state = model.details[id]?.state
        let rows = automations.visible(in: model)
        let triggers = info?.triggers
        let scheduled = triggers?.scheduledWakes ?? []
        let configured = automations.fetched == nil ? triggers?.activeTriggers ?? 0 : rows.filter(\.badgeVisible).count
        hasPausedFailures = rows.contains(where: \.tripped)
        let archived = model.archivedSessions.contains(id)
        let background = state?.backgroundTasks?.count ?? 0
        let listeners = triggers?.subscriptions.count ?? 0
        badgeCount = archived ? 0 : background + scheduled.count + listeners + configured

        let now = Date.now.timeIntervalSince1970
        var times = scheduled.map(\.at)
        times += rows.filter(\.enabled).compactMap { $0.nextRunAt.map { $0 / 1000 } }
        if triggers == nil, let next = state?.nextWake ?? model.summary(id)?.nextWake {
            times.append(next)
        }
        nextWake = archived ? nil : times.filter { $0 > now }.min()
    }
}

extension AgentFacts {
    func canRecycle(in model: AppModel) -> Bool {
        guard !isSubagent, boardID(model) != nil, !model.archivedSessions.contains(id),
              !model.recyclingSessions.contains(id), let state = model.details[id]?.state else { return false }
        let activity = model.agentState(id) ?? peer.map { model.agentState($0) } ?? .idle
        return activity == .idle && !state.working && state.question == nil && !state.waitingOnYou
            && state.offline != true && state.canSend != false && (state.backgroundTasks ?? []).isEmpty
    }

    /// An overlay may be dismissed several frames before its action can run.
    static func recycleIfIdle(_ id: String, model: AppModel, generation: Int) async {
        guard model.serverGeneration == generation, AgentFacts(id: id, model: model).canRecycle(in: model) else { return }
        await model.recycle(id)
    }
}

struct TraceStatusStrip: View {
    @Environment(AppModel.self) private var model
    let id: String
    let state: AgentState
    let nextWake: Double?
    let jump: (Item?) -> Void
    let openQuestion: () -> Void
    @State private var confirming = false
    @State private var stopping = false
    @State private var stopFailed = false
    @State private var stopTurn: StopTarget?

    private struct StopTarget: Equatable {
        let id: String
        let opener: String
        let generation: Int
    }

    private func target(_ opener: Item?) -> StopTarget? {
        guard let state = model.details[id]?.state, state.working, !state.waitingOnYou, state.question == nil,
              !model.archivedSessions.contains(id), state.canSend != false, state.offline != true,
              let opener else { return nil }
        return StopTarget(id: id, opener: opener.id, generation: model.serverGeneration)
    }

    var body: some View {
        let detail = model.details[id]
        let items = detail?.items ?? []
        let working = detail?.state.working == true
        let last = working ? nil : TraceLayout.latestStep(in: items)
        let active = TraceLayout.activeRunningItem(in: items, working: working, isWaitingTool: StepText.waits)
        let turn = TraceLayout.latestTurnOpener(in: items)
        let key = target(turn)
        VStack(spacing: 0) {
            if state == .asking || detail?.state.waitingOnYou == true || detail?.state.question != nil {
                Button(action: openQuestion) {
                    HStack {
                        Image(systemName: "questionmark.circle").foregroundStyle(Color.orange)
                        Text("Waiting for your answer")
                        Spacer()
                        Text("Open chat").foregroundStyle(Color.accentColor)
                    }
                    .contentShape(.rect)
                }
            } else if working {
                HStack(spacing: 8) {
                    Button { jump(active) } label: {
                        HStack(spacing: 6) {
                            NativeSpinner(size: 11)
                            Text(phase(active)).lineLimit(1)
                            if let ts = active?.ts ?? turn?.ts, ts > 0 {
                                TimelineView(.periodic(from: .now, by: 1)) { context in
                                    Text(StepText.duration(max(0.1, context.date.timeIntervalSince1970 - ts)))
                                        .monospacedDigit()
                                        .foregroundStyle(Color.ink2)
                                }
                                .fixedSize()
                            }
                        }
                    }
                    Spacer(minLength: 4)
                    if let key {
                        Button(stopping ? "Stopping…" : stopFailed ? "Retry stop" : "Stop") {
                            stopTurn = key
                            confirming = true
                        }
                        .foregroundStyle(stopFailed ? Color.red : Color.ink2)
                        .disabled(stopping)
                        .confirmationDialog("Stop this turn?", isPresented: $confirming, titleVisibility: .visible) {
                            Button("Stop", role: .destructive) { stop() }
                        }
                    }
                }
            } else if let last, TraceFilter.isError(last), last.local == nil {
                Button { jump(last) } label: {
                    HStack {
                        Image(systemName: "exclamationmark.circle").foregroundStyle(Color.red)
                        Text(last.kind == "error" ? "Turn failed" : "Last tool failed")
                        if let code = TraceWireProperties.failureDetail(for: last).exit, code != 0 {
                            Text("Exit \(code)").foregroundStyle(Color.ink2)
                        }
                        Spacer()
                        Text("Jump to error").foregroundStyle(Color.accentColor)
                    }
                    .contentShape(.rect)
                }
            } else if let nextWake, nextWake > Date.now.timeIntervalSince1970 {
                Label("Next wake \(Date(timeIntervalSince1970: nextWake).formatted(date: .abbreviated, time: .shortened))",
                      systemImage: "clock")
                    .foregroundStyle(Color.ink2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .font(.ui(size: 12, weight: .medium))
        .lineLimit(1)
        .buttonStyle(.plain)
        .padding(.horizontal, ui(18))
        .padding(.bottom, 6)
        .onChange(of: key) { _, _ in
            confirming = false
            stopTurn = nil
            stopping = false
            stopFailed = false
        }
    }

    private func phase(_ active: Item?) -> String {
        guard let active else { return "Working" }
        switch active.kind {
        case "thought": return "Thinking"
        case "agent", "commentary": return "Responding"
        default: return StepText.inspectorLine(active, running: true)
        }
    }

    private func stop() {
        guard let pending = stopTurn else { return }
        stopping = true
        Haptics.interrupt()
        Task {
            guard let items = model.details[id]?.items,
                  target(TraceLayout.latestTurnOpener(in: items)) == pending else { stopping = false; return }
            let sent = await model.cancel(id)
            guard model.serverGeneration == pending.generation, pending == stopTurn else { return }
            if !sent { stopping = false; stopFailed = true; Haptics.error() }
        }
    }
}
