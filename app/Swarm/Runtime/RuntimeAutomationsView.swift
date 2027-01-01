import AgentixCore
import SwiftUI

/// One scoped snapshot for each surface. A failed refresh never discards an existing list.
@Observable @MainActor
final class AutomationStore {
    private struct Routines: Decodable, Sendable { let routines: [AutomationTrigger] }
    private struct Hooks: Decodable, Sendable { let webhooks: [AutomationTrigger] }
    private(set) var items: [AutomationTrigger] = []
    private(set) var fetched: Date?
    private(set) var failure: String?
    private(set) var busy = false
    private(set) var session: String?
    private var generation: Int?
    private var request = 0
    private var changing = false

    func visible(in model: AppModel) -> [AutomationTrigger] {
        guard generation == model.serverGeneration else { return [] }
        return items.filter { trigger in
            let owner = model.sessionID(forAgentName: trigger.agent)
            guard let sid = session ?? owner, session == nil || owner == nil || owner == sid else { return false }
            return !model.archivedSessions.contains(sid)
        }
    }

    func schedule(for overview: SessionOverview, in model: AppModel) -> [OverviewScheduleEntry] {
        OverviewGrouping.mergedSchedule(
            overview: overview, currentAgent: model.boardIDs[overview.session],
            triggers: visible(in: model), archivedSessions: model.archivedSessions
        )
    }

    func load(_ model: AppModel, session: String? = nil,
              change: (AutomationTrigger, AutomationTrigger.Action)? = nil) async {
        guard !Task.isCancelled else { return }
        let gen = model.serverGeneration
        let api = model.api
        if self.session != session || generation != gen {
            guard change == nil else { return }
            items = []
            self.session = session
            generation = gen
            fetched = nil
            failure = nil
        } else if changing || (busy && change != nil) {
            // A tab change may cancel an in-flight GET. Its replacement must be allowed
            // to load. Only a mutation needs exclusive access through the follow-up read.
            return
        }
        request += 1
        let ticket = request
        busy = true
        changing = change != nil
        defer {
            if ticket == request {
                busy = false
                changing = false
            }
        }
        var suffix = ""
        if let session {
            var query = URLComponents()
            query.queryItems = [URLQueryItem(name: "session", value: session)]
            suffix = "?" + (query.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
        }

        do {
            if let (trigger, action) = change {
                guard failure == nil, visible(in: model).contains(trigger),
                      let path = trigger.path(for: action, now: .now) else { return }
                try await api.post(path)
                guard gen == model.serverGeneration, ticket == request, !Task.isCancelled else { return }
            }
            async let routines: Routines = api.get("/v1/routines" + suffix)
            async let hooks: Hooks = api.get("/v1/webhooks" + suffix)
            let fresh = try await routines.routines + hooks.webhooks
            guard gen == model.serverGeneration, ticket == request, !Task.isCancelled else { return }
            items = fresh
            fetched = .now
            failure = nil
        } catch {
            guard gen == model.serverGeneration, ticket == request, !Task.isCancelled else { return }
            failure = change == nil ? "Couldn’t refresh automations" : "Change unconfirmed. Refresh before trying again."
        }
    }
}

struct AutomationRefreshStatus: View {
    @Environment(AppModel.self) private var model
    let store: AutomationStore
    var body: some View {
        if let failure = store.failure {
            HStack {
                VStack(alignment: .leading) {
                    Text(failure)
                    if let date = store.fetched {
                        Text("Showing data from \(date.formatted(date: .abbreviated, time: .shortened))")
                    }
                }
                Spacer()
                Button("Refresh") { Task { await store.load(model, session: store.session) } }
                    .disabled(store.busy)
            }
            .font(.caption)
            .foregroundStyle(Color.ink2)
        } else if store.fetched == nil {
            RuntimeLoadingState()
        }
    }
}

/// Counts and the list share the same snapshot, scope and archive rules.
struct RuntimeAutomationCounts: View {
    @Environment(AppModel.self) private var model
    let store: AutomationStore
    let open: () -> Void

    var body: some View {
        if store.failure != nil {
            AutomationRefreshStatus(store: store)
        } else if store.fetched != nil, model.loadedOnce || store.items.isEmpty || !model.boardIDs.isEmpty {
            let items = store.visible(in: model)
            Button(action: open) {
                HStack {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 16) { counts(items) }
                        VStack(alignment: .leading, spacing: 4) { counts(items) }
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .font(.subheadline)
            .foregroundStyle(Color.ink2)
            .padding(.horizontal, 4)
            .accessibilityHint("Show automations")
        }
    }

    @ViewBuilder
    private func counts(_ items: [AutomationTrigger]) -> some View {
        let routines = items.filter { $0.routine && !$0.ended(at: .now) }
        let hooks = items.filter { !$0.routine }
        let enabled = routines.filter(\.enabled).count
        // A one-off schedule is disabled as soon as it fires, before its result arrives.
        let pending = routines.filter { !$0.enabled && $0.pending }.count
        let paused = routines.count - enabled - pending
        let active = hooks.filter(\.enabled).count
        let suffix = pending > 0 ? ", \(pending) pending" : ""
        Text("Routines  \(enabled) active, \(paused) paused\(suffix)")
        Text("Webhooks  \(active) active, \(hooks.count - active) paused")
    }
}

struct AutomationRow: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let trigger: AutomationTrigger
    let store: AutomationStore
    var showOwner = true
    var onOpenOwner: ((String) -> Void)?
    var onChange: (() -> Void)?
    @State private var expanded = false

    private var title: String {
        if let title = trigger.title, !title.isEmpty { return title }
        if let text = trigger.text, !text.isEmpty { return text }
        return (trigger.routine ? "Routine " : "Webhook ") + String(trigger.id.prefix(10))
    }
    private var cadence: String? {
        if let cron = trigger.cron { return RoutineScheduleFormat.cadence(cron, zone: trigger.timezone) }
        if let at = trigger.at { return "Once, " + stamp(at) }
        return nil
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            if showOwner, let sid = model.sessionID(forAgentName: trigger.agent) {
                Button {
                    guard !nav.isIgnoringDrawerTap else { return }
                    openOwner(sid)
                } label: {
                    AgentIcon(look: model.look(of: sid), size: 26, state: model.agentState(sid) ?? .idle)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(trigger.agent)")
            } else {
                Image(systemName: trigger.routine ? "calendar" : "link")
                    .font(.system(size: ui(12), weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 26, height: 26)
                    .background(Color.paper, in: .rect(cornerRadius: Corner.row))
            }
            VStack(alignment: .leading, spacing: 4) {
                if showOwner {
                    Button {
                        guard !nav.isIgnoringDrawerTap, let sid = model.sessionID(forAgentName: trigger.agent) else { return }
                        openOwner(sid)
                    } label: {
                        Text(model.sessionID(forAgentName: trigger.agent).flatMap { model.summary($0)?.title } ?? trigger.agent)
                            .font(.ui(size: 12, weight: .medium)).foregroundStyle(Color.ink2).lineLimit(1)
                    }
                    .buttonStyle(.plain)
                }
                Button {
                    guard !nav.isIgnoringDrawerTap else { return }
                    expanded.toggle()
                } label: {
                    model.agentText(title, size: 13).agentSpans()
                        .font(.ui(size: 13, weight: .medium))
                        .lineLimit(expanded ? nil : 2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.primary)
                .accessibilityHint(expanded ? "Hide details" : "Show details")
                if let cadence { Text(cadence) }
                if trigger.pending { Text("Pending").fontWeight(.medium) }
                if trigger.tripped {
                    Text("Paused after \(trigger.consecutiveFailures ?? 0) failures").foregroundStyle(Color.red)
                } else if trigger.ended(at: .now) {
                    Text("Ended")
                } else if !trigger.enabled && !trigger.pending {
                    Text("Paused").foregroundStyle(Color.orange)
                } else if let next = trigger.nextRunAt, trigger.enabled {
                    Text("Next \(stamp(next))")
                } else if !trigger.routine {
                    Text("Active")
                }
                if let status = trigger.lastStatus, !trigger.pending {
                    let label = RoutineScheduleFormat.outcome(status)
                    let time = trigger.routine ? trigger.lastRunAt : trigger.lastReceivedAt
                    Text(time.map { "\(label), \(stamp($0))" } ?? label)
                        .foregroundStyle(status == "ok" ? Color.ink2 : Color.orange)
                } else if !trigger.routine {
                    Text(trigger.lastReceivedAt.map { "Received " + stamp($0) } ?? "No events yet")
                }
                if expanded {
                    if let text = trigger.text, !text.isEmpty, text != title {
                        model.agentText(text, size: 12.5).agentSpans()
                            .textSelection(.enabled)
                    }
                    if let count = trigger.windowCount, let start = trigger.windowStart, start > 0 {
                        Text("Events since \(stamp(start)): \(count)")
                    }
                    Text(verbatim: [trigger.id, trigger.cron, trigger.timezone, trigger.lastStatus, trigger.lastEventId]
                        .compactMap { $0 }.joined(separator: "\n"))
                        .font(.system(size: 11, design: .monospaced))
                        .textSelection(.enabled)
                }
            }
            .font(.ui(size: 11.5))
            .foregroundStyle(Color.ink2)
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 4) {
                if trigger.tripped && !trigger.ended(at: .now) {
                    Button("Resume") { perform(.resume) }
                        .frame(minHeight: Idiom.isMac ? 28 : 44)
                }
                Menu {
                    if trigger.routine {
                        Button("Run Now", systemImage: "play") { perform(.run) }
                            .disabled(!trigger.canRun)
                    }
                    if !trigger.tripped {
                        Button(trigger.enabled ? "Pause" : "Resume") { perform(trigger.enabled ? .pause : .resume) }
                            .disabled(trigger.path(for: trigger.enabled ? .pause : .resume, now: .now) == nil)
                    }
                    Button("Copy ID") { Pasteboard.string = trigger.id; Haptics.copied() }
                } label: {
                    Image(systemName: "ellipsis")
                        .frame(width: Idiom.isMac ? 28 : 44, height: Idiom.isMac ? 28 : 44)
                        .hitArea(.circle)
                }
                .agentDetailQuietMenu()
                .accessibilityLabel("Automation actions")
            }
            .buttonStyle(.borderless)
            .font(.ui(size: 12))
            .disabled(store.busy || store.failure != nil)
        }
        .padding(11)
    }

    private func openOwner(_ sid: String) {
        if let onOpenOwner { onOpenOwner(sid) } else { nav.open(sid) }
    }

    private func perform(_ action: AutomationTrigger.Action) {
        guard !nav.isIgnoringDrawerTap else { return }
        let generation = model.serverGeneration
        Task {
            guard generation == model.serverGeneration else { return }
            await store.load(model, session: store.session, change: (trigger, action))
            if generation == model.serverGeneration { onChange?() }
        }
    }

    private func stamp(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}

struct RuntimeAutomationsView: View {
    @Environment(AppModel.self) private var model
    let store: AutomationStore

    var body: some View {
        let items = store.visible(in: model)
        AutomationRefreshStatus(store: store)
        if items.isEmpty, store.fetched != nil, store.failure == nil {
            if !store.items.isEmpty && !model.loadedOnce && model.boardIDs.isEmpty {
                RuntimeEmptyState(title: "Waiting for the agent list")
            } else {
                RuntimeEmptyState(title: "No Automations")
            }
        }
        group("Routines", items.filter(\.routine))
        group("Webhooks", items.filter { !$0.routine })
    }

    @ViewBuilder
    private func group(_ title: String, _ items: [AutomationTrigger]) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Color.ink2)
                LazyVStack(spacing: 0) {
                    ForEach(items) { item in
                        if item.id != items.first?.id { RuntimeHairline() }
                        AutomationRow(trigger: item, store: store)
                    }
                }
                .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
            }
        }
    }
}
