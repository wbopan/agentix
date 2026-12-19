import Foundation

/// What a conversation or an agent is doing, shown as a mark on its icon.
public enum AgentState: Hashable { case speaking, working, asking, idle }

extension AgentState {
    /// From a peer row's `state` and `pose` (`GET /v1/sessions/<id>/peers`).
    public init(peer state: String, pose: String? = nil) {
        switch state {
        case "working": self = pose == "speaking" ? .speaking : .working
        case "asking": self = .asking
        default: self = .idle
        }
    }

    /// Speaking or working during an active turn; nil when resting/idle (including idle sessions
    /// that still have running background tasks or subagents).
    public static func live(pose: String?, working: Bool) -> AgentState? {
        guard working else { return nil }
        return pose == "speaking" ? .speaking : .working
    }

    /// The state and pose in the wire terms that web views read (`badge.js` stateOf).
    /// Every peer and look sent to a page goes through this.
    public var wire: (state: String, pose: String) {
        switch self {
        case .speaking: ("working", "speaking")
        case .working: ("working", "")
        case .asking: ("asking", "")
        case .idle: ("waiting", "")
        }
    }

    /// Short label for an agent row.
    public var label: String {
        switch self {
        case .speaking, .working: "Working"
        case .asking: "Asking"
        case .idle: "Idle"
        }
    }

    public var isBusy: Bool { self == .working || self == .speaking }
}

/// The single source of truth for an agent's state across the list and chat chips.
///
/// A conversation's own runner reports its state in every `state` event, in the session list and in
/// its detail; that report is the truth and is kept here for every conversation. Peer rows from
/// `/peers` only fill in agents that have not reported yet. Every view, native or web, asks
/// `AppModel.agentState`, which asks this.
public struct AgentStates: Equatable {
    public struct Report: Hashable {
        public var working: Bool
        public var pose: String?
        public var asking: Bool

        public init(working: Bool, pose: String? = nil, asking: Bool) {
            self.working = working
            self.pose = pose
            self.asking = asking
        }
    }

    public private(set) var reports: [String: Report] = [:]
    /// The stream position of each report, where known: a snapshot fetched over HTTP (the list, a
    /// detail) that is older than an event already applied is left out.
    private var seqs: [String: Int] = [:]

    /// Records what conversation `id` says about itself. `seq` is the main machine's stream position
    /// it was true at (nil for events relayed from other machines, which count as newest).
    /// Returns whether anything changed.
    @discardableResult
    public mutating func report(_ id: String, working: Bool, pose: String?, asking: Bool, seq: Int? = nil) -> Bool {
        if let seq {
            if let last = seqs[id], seq < last { return false }
            seqs[id] = seq
        }
        let r = Report(working: working, pose: pose?.isEmpty == true ? nil : pose, asking: asking)
        guard reports[id] != r else { return false }
        reports[id] = r
        return true
    }

    /// The runner restarted: its stream starts over, so earlier positions mean nothing.
    public mutating func restartStream() { seqs.removeAll() }

    @discardableResult
    public mutating func report(_ s: SessionSummary, seq: Int? = nil) -> Bool {
        report(s.id, working: s.working, pose: s.pose, asking: s.waitingOnYou, seq: seq)
    }

    /// The state of conversation `id`. `peer` is its row from `/peers`, if loaded.
    public func state(_ id: String, peer: (state: String, pose: String?)? = nil) -> AgentState? {
        if let r = reports[id] {
            if r.asking { return .asking }
            return AgentState.live(pose: r.pose, working: r.working) ?? .idle
        }
        if let peer { return AgentState(peer: peer.state, pose: peer.pose) }
        return nil
    }

    public init() {}
}
