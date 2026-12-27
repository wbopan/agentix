// Unit tests for AgentStates, the one source of every agent's mark (flat model, no.stopped/AskingWorkers).
import Foundation
import Testing
@testable import AgentixCore

private func summary(_ id: String, working: Bool, pose: String? = nil, waiting: Bool = false) -> SessionSummary {
    SessionSummary(id: id, title: id, working: working, pose: pose, waitingOnYou: waiting,
                   updated: 0, preview: "")
}

@Suite("Agent states")
@MainActor
struct AgentStatesTests {
    @Test("The agent's own report wins over a peer snapshot, which can lag slightly.")
    func theAgentSOwnReportWinsOver() {
        var s = AgentStates()
        s.report(summary("w", working: true))
        #expect(s.state("w", peer: ("waiting", nil)) == .working, "own report beats a stale peer row")
        s.report(summary("w", working: false))
        #expect(s.state("w", peer: ("working", nil)) == .idle, "a finished agent is idle even if its peer row says working")

        // Stopped / killed map to idle (no separate stopped state in the flat model).
        #expect(AgentState(peer: "stopped", pose: nil) == .idle, "stopped maps to idle")
        #expect(AgentState(peer: "killed", pose: nil) == .idle, "killed maps to idle")

        // Nothing reported yet: peer snapshot, else nil.
        #expect(s.state("x", peer: ("working", "speaking")) == .speaking, "peer row before any report")
        #expect(s.state("x", peer: ("waiting", "working")) == .idle, "waiting peer row reads as idle even with legacy working pose")
        #expect(s.state("x", peer: ("waiting", "watching")) == .idle, "legacy watching peer row reads as idle")
        #expect(s.state("z") == nil, "unknown")

        // Poses.
        s.report(summary("p", working: true, pose: "speaking"))
        #expect(s.state("p") == .speaking, "speaking")
        s.report(summary("p", working: false, pose: "working"))
        #expect(s.state("p") == .idle, "idle session with legacy working pose reads as idle")
        s.report(summary("p", working: false, pose: "parked"))
        #expect(s.state("p") == .idle, "legacy parked reads as idle")
        s.report(summary("p", working: false, pose: "watching"))
        #expect(s.state("p") == .idle, "legacy watching reads as idle")
        s.report(summary("p", working: false, waiting: true))
        #expect(s.state("p", peer: ("waiting", nil)) == .asking, "asking from its own report")
    }

    @Test("An HTTP snapshot older than an event already applied is left out; a restart resets positions.")
    func anHttpSnapshotOlderThanAnEvent() {
        var q = AgentStates()
        q.report(summary("a", working: true), seq: 10)
        #expect(q.report(summary("a", working: false), seq: 9) == false, "older snapshot ignored")
        #expect(q.state("a") == .working, "still working after older snapshot")
        #expect(q.report(summary("a", working: false)) == true, "relayed event (no seq) applies")
        #expect(q.state("a") == .idle, "relayed event applied")
        q.restartStream()
        #expect(q.report(summary("a", working: true), seq: 1) == true, "after restart a low seq applies")
    }

    @Test("The page sees the same state through `wire`, and reading it back gives the same state.")
    func thePageSeesTheSameStateThrough() {
        for st in [AgentState.speaking, .working, .asking, .idle] {
            #expect(AgentState(peer: st.wire.state, pose: st.wire.pose) == st, "wire round trip \(st)")
        }
    }

    @Test("A thin state update must use the matching catalog, including older per-family responses.")
    func aThinStateUpdateMustUseThe() {
        let legacy = EngineAccount(id: "claude", name: "Claude", models: [ModelInfo(id: "legacy")])
        let unified = EngineAccount(id: "codex", name: "Codex", models: [ModelInfo(id: "unified")])
        let meta = Meta(models: [ModelInfo(id: "base")], engines: [unified], claudeEngines: [legacy])
        #expect(meta.fallbackModels(for: "codex") == unified.models, "unified Codex catalog")
        #expect(meta.fallbackModels(for: "claude") == legacy.models, "legacy Claude catalog")
        #expect(meta.fallbackModels(for: "cli") == meta.models, "default catalog")
        #expect(Meta(models: meta.models).fallbackModels(for: "codex") == nil, "no cross-family fallback")
    }

    @Test("Fallback models match a Claude gateway account before defaulting to the first Claude slot.")
    func fallbackModelsMatchGatewayAccount() {
        let std = EngineAccount(id: "claude-code", family: "claude-code", name: "Claude Code",
                                models: [ModelInfo(id: "opus@xhigh", name: "Opus 5.5 (Xhigh)")])
        let gw = EngineAccount(id: "claude-acme", family: "claude-acme", name: "Acme Model",
                               models: [ModelInfo(id: "opus@xhigh", name: "Acme Model (Xhigh)")])
        let meta = Meta(models: [ModelInfo(id: "base")], engines: [std, gw])
        #expect(meta.fallbackModels(for: "claude", account: "claude-acme") == gw.models, "gateway account models")
        #expect(meta.fallbackModels(for: "claude", account: "claude-code") == std.models, "standard account models")
        #expect(meta.fallbackModels(for: "claude", account: nil) == std.models, "nil account defaults to first Claude slot")
        #expect(meta.fallbackModels(for: "claude", account: "claude-missing") == std.models, "unknown account defaults safely")

        let state = SessionState(id: "s1", title: "Worker", source: "claude", working: false,
                                 waitingOnYou: false, updated: 0, preview: "", model: "opus@xhigh",
                                 account: "claude-acme")
        #expect(state.summary.account == "claude-acme", "summary preserves account slot")
    }

    @Test("PeerAgent decodes optional unread_at and read_at timestamps for unpinned peer badges.")
    func peerAgentDecodesUnreadTimestamps() throws {
        let json = """
        {"name":"worker-a","display_name":"Worker A","brief_title":"","session":"sess-a","state":"idle","pose":"idle","last_ts":100,"unread_at":250,"read_at":120}
        """
        let dec = JSONDecoder()
        dec.keyDecodingStrategy = .convertFromSnakeCase
        let peer = try dec.decode(PeerAgent.self, from: Data(json.utf8))
        #expect(peer.session == "sess-a")
        #expect(peer.unreadAt == 250)
        #expect(peer.readAt == 120)
    }
}
