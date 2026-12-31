// Link against the unsigned Debug app and run with a disposable local Hub (app/README.md).
import Foundation
@testable import AgentixCore
@testable import Swarm

@main @MainActor
struct HubEndpointTest {
    static func main() async throws {
        let primary = "http://127.0.0.1:\(CommandLine.arguments[1])"
        let alternate = "http://localhost:\(CommandLine.arguments[1])"
        let token = try String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let defaults = UserDefaults.standard
        let keys = ["base", "alternateBase", "useAlternateBase", "token"]
        let previous = defaults.dictionaryRepresentation()
        defer {
            for key in keys { defaults.set(previous[key], forKey: key) }
        }
        HubEndpoints(primary: primary, alternate: alternate).save(to: defaults, fallback: API.defaultEndpoints)
        defaults.set(token, forKey: "token")
        let model = AppModel()
        model.start()
        defer { model.pauseForBackground() }

        func waitForStream(_ route: String, previous: String? = nil, count: Int = 1) async throws {
            for _ in 0..<200 {
                let events = Trace.recent(60)
                let connected = events.filter { $0["kind"] as? String == "sse_connect" && $0["route"] as? String == route }
                let retired = previous == nil || events.contains {
                    $0["kind"] as? String == "sse_end" && $0["route"] as? String == previous
                }
                if connected.count >= count && retired && model.loadedOnce { return }
                try await Task.sleep(for: .milliseconds(50))
            }
            fatalError("Missing SSE transition to \(route), error: \(model.lastError ?? "none")")
        }

        try await waitForStream("primary")
        let state = SessionState(id: "chat", title: "Chat", working: false, waitingOnYou: false,
                                 updated: 1, readAt: 1, preview: "Hello")
        let detail = SessionDetail(state: state, items: [Item(id: "a", ord: 1, kind: "agent", text: "Hello")])
        model.details[state.id] = detail
        model.retainVisible(state.id, allowMarkRead: false)
        let generation = model.serverGeneration
        for route in [HubEndpoints.Route.alternate, .primary] {
            let previous = model.endpoints.route
            let pool = API.currentRestSessionGeneration
            let boot = model.boot
            let seq = model.seq
            let next = HubEndpoints(primary: primary, alternate: alternate, route: route)
            model.configureHub(next, token: model.token)
            precondition(API.currentRestSessionGeneration == pool + 1)
            precondition(model.serverGeneration == generation && model.boot == boot && model.seq == seq)
            precondition(model.api.base == next.active && API.configuredBase == next.active)
            precondition(model.api.token == token && API.configuredToken == token)
            _ = try await model.api.sessions(previous: nil)
            try await waitForStream(route.rawValue, previous: previous.rawValue, count: route == .primary ? 2 : 1)
            precondition(model.visibleSessionIDs.contains(state.id) && model.details[state.id] == detail)
            precondition(Trace.recent(60).contains {
                $0["kind"] as? String == "network" && $0["endpoint"] as? String == "list"
                    && $0["route"] as? String == route.rawValue && $0["status"] as? Int == 200
            })
        }
        print("Hub endpoint round trip passed")
    }
}
