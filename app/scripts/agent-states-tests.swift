// Unit tests for AgentStates, the one source of every agent's mark (flat model, no.stopped/AskingWorkers).
// Run by scripts/agent-state-check.js, compiled with Swarm/AgentStates.swift and Swarm/Models.swift.
import Foundation

var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

func summary(_ id: String, working: Bool, pose: String? = nil, waiting: Bool = false) -> SessionSummary {
    SessionSummary(id: id, title: id, working: working, pose: pose, waitingOnYou: waiting,
                   updated: 0, preview: "")
}

// The agent's own report wins over a peer snapshot, which can lag slightly.
var s = AgentStates()
s.report(summary("w", working: true))
check(s.state("w", peer: ("waiting", nil)) == .working, "own report beats a stale peer row")
s.report(summary("w", working: false))
check(s.state("w", peer: ("working", nil)) == .idle, "a finished agent is idle even if its peer row says working")

// Stopped / killed map to idle (no separate stopped state in the flat model).
check(AgentState(peer: "stopped", pose: nil) == .idle, "stopped maps to idle")
check(AgentState(peer: "killed", pose: nil) == .idle, "killed maps to idle")

// Nothing reported yet: peer snapshot, else nil.
check(s.state("x", peer: ("working", "speaking")) == .speaking, "peer row before any report")
check(s.state("x", peer: ("waiting", "working")) == .idle, "waiting peer row with legacy working pose reads as idle")
check(s.state("x", peer: ("waiting", "watching")) == .idle, "legacy watching peer row reads as idle")
check(s.state("z") == nil, "unknown")

// Poses.
s.report(summary("p", working: true, pose: "speaking"))
check(s.state("p") == .speaking, "speaking")
s.report(summary("p", working: false, pose: "working"))
check(s.state("p") == .idle, "idle session with legacy working pose reads as idle")
s.report(summary("p", working: false, pose: "parked"))
check(s.state("p") == .idle, "legacy parked reads as idle")
s.report(summary("p", working: false, pose: "watching"))
check(s.state("p") == .idle, "legacy watching reads as idle")
s.report(summary("p", working: false, waiting: true))
check(s.state("p", peer: ("waiting", nil)) == .asking, "asking from its own report")

// An HTTP snapshot older than an event already applied is left out; a restart resets positions.
var q = AgentStates()
q.report(summary("a", working: true), seq: 10)
check(!q.report(summary("a", working: false), seq: 9), "older snapshot ignored")
check(q.state("a") == .working, "still working after older snapshot")
check(q.report(summary("a", working: false)), "relayed event (no seq) applies")
check(q.state("a") == .idle, "relayed event applied")
q.restartStream()
check(q.report(summary("a", working: true), seq: 1), "after restart a low seq applies")

// The page sees the same state through `wire`, and reading it back gives the same state.
for st in [AgentState.speaking, .working, .asking, .idle] {
    check(AgentState(peer: st.wire.state, pose: st.wire.pose) == st, "wire round trip \(st)")
}

// A thin state update must use the matching catalog, including older per-family responses.
let legacy = EngineAccount(id: "claude", name: "Claude", models: [ModelInfo(id: "legacy")])
let unified = EngineAccount(id: "codex", name: "Codex", models: [ModelInfo(id: "unified")])
let meta = Meta(models: [ModelInfo(id: "base")], engines: [unified], claudeEngines: [legacy])
check(meta.fallbackModels(for: "codex") == unified.models, "unified Codex catalog")
check(meta.fallbackModels(for: "claude") == legacy.models, "legacy Claude catalog")
check(meta.fallbackModels(for: "cli") == meta.models, "default catalog")
check(Meta(models: meta.models).fallbackModels(for: "codex") == nil, "no cross-family fallback")

if failures > 0 { print("agent states: \(failures) FAILED"); exit(1) }
print("agent states: PASSED")
