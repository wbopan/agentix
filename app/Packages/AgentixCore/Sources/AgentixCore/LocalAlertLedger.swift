import Foundation

/// Reserve before awaiting authorization. A read on any device revokes pending
/// alerts immediately, even when the system is still showing the permission dialog.
public struct LocalAlertLedger {
    private var pending: [String: String] = [:]
    private var recent: [String] = []

    public init() {}

    public mutating func reserve(session: String, step: String?, request: String?) -> String? {
        let event = request.map { "request:" + $0 } ?? step.map { "step:" + $0 } ?? UUID().uuidString
        let id = "local:\(session.utf8.count):\(session):\(event)"
        guard pending[id] == nil, !recent.contains(id) else { return nil }
        pending[id] = session
        recent.append(id)
        if recent.count > 512 { recent.removeFirst() }
        return id
    }

    public func isPending(_ id: String) -> Bool { pending[id] != nil }

    public mutating func finish(_ id: String) { pending[id] = nil }

    public mutating func clear(_ sessions: Set<String>) {
        pending = pending.filter { !sessions.contains($0.value) }
    }
}
