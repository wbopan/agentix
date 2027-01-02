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

extension AgentState {
    var traceLabel: String {
        switch self {
        case .working: "Working"
        case .speaking: "Responding"
        case .asking: "Waiting for you"
        case .idle: "Idle"
        }
    }
}

/// Keep the confirmation anchored to the menu's host after the menu dismisses.
@MainActor @Observable
final class TraceStop {
    struct Target: Equatable {
        let id: String
        let opener: String
        let generation: Int
    }

    var pending: Target?
    var stopping = false
    var failed = false

    func target(_ id: String, model: AppModel) -> Target? {
        guard let detail = model.details[id], detail.state.working, !detail.state.waitingOnYou,
              detail.state.question == nil, !model.archivedSessions.contains(id),
              detail.state.canSend != false, detail.state.offline != true,
              let opener = TraceLayout.latestTurnOpener(in: detail.items) else { return nil }
        return Target(id: id, opener: opener.id, generation: model.serverGeneration)
    }

    func stop(_ request: Target, model: AppModel) async {
        guard !stopping, target(request.id, model: model) == request else { return }
        stopping = true
        Haptics.interrupt()
        let sent = await model.cancel(request.id)
        guard target(request.id, model: model) == request else { return }
        stopping = sent
        failed = !sent
        if failed { Haptics.error() }
    }
}
