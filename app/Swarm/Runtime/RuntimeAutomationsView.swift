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

    func visible(in model: AppModel) -> [AutomationTrigger] {
        guard generation == model.serverGeneration else { return [] }
        return items.filter { trigger in
            guard let sid = session ?? model.sessionID(forAgentName: trigger.agent) else { return false }
            return !model.archivedSessions.contains(sid)
        }
    }

    func load(_ model: AppModel, session: String? = nil,
              change: (AutomationTrigger, AutomationTrigger.Action)? = nil) async {
        let gen = model.serverGeneration
        let api = model.api
        if self.session != session || generation != gen {
            guard change == nil else { return }
            items = []
            self.session = session
            generation = gen
            fetched = nil
            failure = nil
        } else if busy { return }
        request += 1
        let ticket = request
        busy = true
        defer { if ticket == request { busy = false } }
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
        } else if store.busy && store.fetched == nil {
            RuntimeLoadingState()
        }
    }
}

struct AutomationRow: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let trigger: AutomationTrigger
    let store: AutomationStore
    var showOwner = true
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
                    nav.open(sid)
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
                        nav.open(sid)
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

            HStack(spacing: 2) {
                if trigger.routine {
                    Button { perform(.run) } label: {
                        Image(systemName: "play").frame(width: 28, height: 30).hitArea(.circle)
                    }
                    .disabled(!trigger.canRun)
                    .help("Run Now")
                    .accessibilityLabel("Run Now")
                }
                if trigger.tripped && !trigger.ended(at: .now) {
                    Button("Resume") { perform(.resume) }
                } else {
                    Menu {
                        Button(trigger.enabled ? "Pause" : "Resume") { perform(trigger.enabled ? .pause : .resume) }
                            .disabled(trigger.path(for: trigger.enabled ? .pause : .resume, now: .now) == nil)
                        Button("Copy ID") { Pasteboard.string = trigger.id; Haptics.copied() }
                    } label: {
                        Image(systemName: "ellipsis").frame(width: 28, height: 30).hitArea(.circle)
                    }
                    .agentDetailQuietMenu()
                    .accessibilityLabel("Automation actions")
                }
            }
            .buttonStyle(.borderless)
            .font(.ui(size: 12))
            .disabled(store.busy || store.failure != nil)
        }
        .padding(11)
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
        if items.isEmpty, store.fetched != nil {
            RuntimeEmptyState(title: "No Automations")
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
