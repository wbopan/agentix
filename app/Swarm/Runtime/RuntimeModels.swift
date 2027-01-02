import AgentixCore
import Foundation
import SwiftUI

// MARK: - Usage (/v1/usage/agents)

struct RuntimeUsageSnapshot: Decodable, Sendable {
    struct Account: Decodable, Identifiable, Sendable {
        let account: UsageAccount
        let updated: Double?
        var id: String { account.id }

        /// A weekly key can have a real five-hour companion. Omit disabled windows and
        /// non-key placeholders without a reset or usage, while retaining model-specific limits.
        var windows: [UsageLimit] {
            account.limits.filter {
                $0.disabled != true && ($0.key || ($0.reset ?? 0) > 0 || $0.remaining < 1)
            }.sorted { lhs, rhs in
                if lhs.key != rhs.key { return lhs.key }
                return lhs.remaining < rhs.remaining
            }
        }

        private enum CodingKeys: String, CodingKey { case updated }
        init(from decoder: Decoder) throws {
            account = try UsageAccount(from: decoder)
            let c = try decoder.container(keyedBy: CodingKeys.self)
            updated = try c.decodeIfPresent(Double.self, forKey: .updated)
        }
    }
    let accounts: [Account]
}

struct RuntimeAgentUsageResponse: Decodable, Sendable {
    var agents: [RuntimeAgentUsage]
}

struct RuntimeAgentUsage: Decodable, Identifiable, Sendable {
    var id: String
    var name: String?
    var engine: String?
    var cost: Double
    var calls: Int?
    var plugins: [RuntimeAgentPluginCall]

    var displayName: String {
        if let name, !name.isEmpty { return name }
        return id
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, engine, cost, calls, plugins
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        engine = try c.decodeIfPresent(String.self, forKey: .engine)
        cost = try c.decodeIfPresent(Double.self, forKey: .cost) ?? 0
        calls = try c.decodeIfPresent(Int.self, forKey: .calls)
        if let raw = try? c.decodeIfPresent([JSONValue].self, forKey: .plugins) {
            plugins = raw.compactMap { entry in
                guard case .array(let pair) = entry, let first = pair.first, case .string(let pname) = first else { return nil }
                let count: Int
                if pair.count > 1, case .int(let n) = pair[1] { count = Int(n) }
                else if pair.count > 1, case .double(let d) = pair[1] { count = Int(d) }
                else { count = 0 }
                return RuntimeAgentPluginCall(name: pname, count: count)
            }
        } else {
            plugins = []
        }
    }
}

struct RuntimeAgentPluginCall: Identifiable, Hashable, Sendable {
    var id: String { name }
    var name: String
    var count: Int
}

// MARK: - Plugins (/v1/plugins/overview, /v1/plugins/<name>?days=7)

struct RuntimePluginsOverviewResponse: Decodable, Sendable {
    var plugins: [RuntimePlugin]
}

struct RuntimePluginSkill: Decodable, Identifiable, Hashable, Sendable {
    var id: String { name }
    var name: String
    var description: String?
}

struct RuntimePluginCheck: Decodable, Hashable, Sendable {
    var ts: Double?
    var ok: Bool
    var secs: Double?
    var tool: String?
    var text: String?
    var error: String?
    // A check POST reports one result. Remember which part of its history
    // came from the last full snapshot, even across multiple local retries.
    private var snapshotBeforeAppend: Double?
    private var confirmedThrough: Double { snapshotBeforeAppend ?? ts ?? 0 }

    private enum CodingKeys: String, CodingKey {
        case ts, ok, secs, tool, text, error
    }

    /// The Hub uses the check timestamp to reconcile responses from different machines.
    /// A repeated response for the same probe must not add another tick.
    func isNewer(than other: Self?) -> Bool {
        guard let other else { return true }
        return (ts ?? 0) > (other.ts ?? 0)
    }

    func appended(to previous: Self?) -> Self {
        var result = self
        result.snapshotBeforeAppend = previous?.confirmedThrough ?? 0
        return result
    }

    /// Two reads can include the same local retry but different prior
    /// checks from other clients. Prefer the more recent server history.
    func replacesHistory(of other: Self?) -> Bool {
        guard let other, let ts, ts == other.ts else { return isNewer(than: other) }
        return confirmedThrough > other.confirmedThrough
    }

    func sharesHistory(with other: Self?) -> Bool {
        guard let other, let ts else { return false }
        return ts == other.ts && confirmedThrough == other.confirmedThrough
    }
}

struct RuntimePlugin: Decodable, Identifiable, Hashable, Sendable {
    var id: String { name }
    var name: String
    var display: String
    var version: String?
    var enabled: Bool
    var server: String?
    var checkable: Bool?
    var icon: Bool?
    var calls: Int?
    var fails: Int?
    var daily: [Int]?
    var recent: [Bool?]?
    var check: RuntimePluginCheck?
    var skills: [RuntimePluginSkill]?
    var clis: [String]?
    var hooks: [String]?

    private enum CodingKeys: String, CodingKey {
        case name, display, version, enabled, server, checkable, icon, calls, fails, daily, recent, check, skills, clis, hooks
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        display = (try? c.decode(String.self, forKey: .display)) ?? name
        version = try c.decodeIfPresent(String.self, forKey: .version)
        enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? true
        server = try c.decodeIfPresent(String.self, forKey: .server)
        checkable = try c.decodeIfPresent(Bool.self, forKey: .checkable)
        if let b = try? c.decodeIfPresent(Bool.self, forKey: .icon) {
            icon = b
        } else if let s = try? c.decodeIfPresent(String.self, forKey: .icon) {
            icon = !s.isEmpty
        } else {
            icon = nil
        }
        calls = try? c.decodeIfPresent(Int.self, forKey: .calls)
        fails = try? c.decodeIfPresent(Int.self, forKey: .fails)
        daily = try? c.decodeIfPresent([Int].self, forKey: .daily)
        recent = try? c.decodeIfPresent([Bool?].self, forKey: .recent)
        check = try? c.decodeIfPresent(RuntimePluginCheck.self, forKey: .check)
        skills = try? c.decodeIfPresent([RuntimePluginSkill].self, forKey: .skills)
        clis = try? c.decodeIfPresent([String].self, forKey: .clis)
        hooks = try? c.decodeIfPresent([String].self, forKey: .hooks)
    }

    var isServer: Bool { server?.isEmpty == false }
    var isCheckable: Bool { checkable ?? isServer }

    mutating func record(_ result: RuntimePluginCheck) {
        guard result.isNewer(than: check) else { return }
        check = result.appended(to: check)
        recent = (recent ?? []) + [result.ok]
    }

    mutating func mergeChecks(_ latest: RuntimePluginCheck?, history: [Bool?]?) {
        guard let latest else { return }
        if let check, latest.ts == check.ts, history == nil { return }
        if latest.replacesHistory(of: check) {
            check = latest
            recent = history
        } else if latest.sharesHistory(with: check), let history {
            // Both endpoints report the same rolling day, oldest first. With
            // an unchanged last probe, expired checks drop from the front.
            if let recent {
                guard history.count < recent.count, recent.suffix(history.count).elementsEqual(history) else { return }
            }
            recent = history
        }
    }

    mutating func synchronizeChecks(with detail: inout RuntimePluginDetail) {
        if let check, check.replacesHistory(of: detail.check) {
            if check.isNewer(than: detail.check) { detail.checks?.append(check) }
            detail.check = check
            // A list refresh may include several probes since the last detail
            // read. Use its complete strip until the full records arrive.
            if let recent, detail.checks?.map({ $0?.ok }) != recent { detail.checks = nil }
            return
        }
        mergeChecks(detail.check, history: detail.checks?.map { $0?.ok })
        guard check?.sharesHistory(with: detail.check) == true, let checks = detail.checks,
              let recent, recent.count < checks.count else { return }
        let window = checks.suffix(recent.count)
        if window.map({ $0?.ok }) == recent { detail.checks = Array(window) }
    }

    var iconKey: String {
        if let server, !server.isEmpty,
           server.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil {
            return server.lowercased()
        }
        return name.lowercased()
    }
}

struct RuntimePluginTool: Decodable, Identifiable, Hashable, Sendable {
    var id: String { name }
    var name: String
    var calls: Int
    var fails: Int
    var p50: Double?
    var p95: Double?
    var tokens: Double?
    var last: Double?

    private enum CodingKeys: String, CodingKey {
        case name, calls, fails, p50, p95, tokens, last
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        calls = (try? c.decode(Int.self, forKey: .calls)) ?? 0
        fails = (try? c.decode(Int.self, forKey: .fails)) ?? 0
        p50 = try c.decodeIfPresent(Double.self, forKey: .p50)
        p95 = try c.decodeIfPresent(Double.self, forKey: .p95)
        tokens = try c.decodeIfPresent(Double.self, forKey: .tokens)
        last = try c.decodeIfPresent(Double.self, forKey: .last)
    }
}

struct RuntimePluginDetail: Decodable, Sendable {
    var enabled: Bool?
    var check: RuntimePluginCheck?
    var checks: [RuntimePluginCheck?]?
    var tools: [RuntimePluginTool]?

    mutating func record(_ result: RuntimePluginCheck) {
        guard result.isNewer(than: check) else { return }
        checks?.append(result)
        check = result.appended(to: check)
    }
}

struct RuntimePluginCheckResponse: Decodable, Sendable {
    var check: RuntimePluginCheck?
}

struct RuntimePluginToggleResponse: Decodable, Sendable {
    var plugin: RuntimePlugin?
}

// MARK: - Processes (/v1/processes)

struct RuntimeProcessesResponse: Decodable, Sendable {
    var machines: [RuntimeMachineProcesses]
}

struct RuntimeMemoryInfo: Decodable, Hashable, Sendable {
    var total: Double?
    var available: Double?
    var swapTotal: Double?
    var swapFree: Double?
}

struct RuntimeDiskInfo: Decodable, Hashable, Sendable {
    var total: Double
    var used: Double
}

struct RuntimeProcessItem: Decodable, Identifiable, Hashable, Sendable {
    var id: String { "\(name)#\(detail ?? "")#\(count)#\(Int(rss))" }
    var name: String
    var detail: String?
    var count: Int
    var rss: Double
    var cpu: Double?
    var age: Double?

    private enum CodingKeys: String, CodingKey { case name, detail, count, rss, cpu, age }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        count = (try? c.decode(Int.self, forKey: .count)) ?? 1
        rss = (try? c.decode(Double.self, forKey: .rss)) ?? 0
        cpu = try c.decodeIfPresent(Double.self, forKey: .cpu)
        age = try c.decodeIfPresent(Double.self, forKey: .age)
    }
}

struct RuntimeProcessGroup: Decodable, Identifiable, Hashable, Sendable {
    var id: String { kind }
    var kind: String
    var count: Int
    var rss: Double
    var cpu: Double?
    var items: [RuntimeProcessItem]

    private enum CodingKeys: String, CodingKey { case kind, count, rss, cpu, items }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(String.self, forKey: .kind)
        count = (try? c.decode(Int.self, forKey: .count)) ?? 0
        rss = (try? c.decode(Double.self, forKey: .rss)) ?? 0
        cpu = try c.decodeIfPresent(Double.self, forKey: .cpu)
        items = (try? c.decode([RuntimeProcessItem].self, forKey: .items)) ?? []
    }
}

struct RuntimeMachineProcesses: Decodable, Identifiable, Hashable, Sendable {
    var id: String { machine }
    var machine: String
    var at: Double?
    var cpus: Int?
    var load: [Double]?
    var memory: RuntimeMemoryInfo?
    var disk: RuntimeDiskInfo?
    var groups: [RuntimeProcessGroup]?
}

// MARK: - Environment config (/v1/configs/environment & /status)

/// Lossless container for `GET/PUT /v1/configs/environment` so editing one field preserves all other keys.
struct RuntimeEnvConfig: Sendable {
    var version: Int
    var updated: Double?
    var by: String?
    var body: [String: JSONValue]

    static let empty = RuntimeEnvConfig(version: 0, updated: nil, by: nil, body: [:])

    init(version: Int, updated: Double?, by: String?, body: [String: JSONValue]) {
        self.version = version
        self.updated = updated
        self.by = by
        self.body = body
    }

    init(from data: Data) throws {
        let root = try JSONDecoder().decode(JSONValue.self, from: data)
        guard case .object(let obj) = root else {
            self = .empty
            return
        }
        let version: Int
        if case .int(let n) = obj["version"] { version = Int(n) }
        else if case .double(let d) = obj["version"] { version = Int(d) }
        else { version = 0 }

        let updated: Double?
        if case .double(let d) = obj["updated"] { updated = d }
        else if case .int(let n) = obj["updated"] { updated = Double(n) }
        else { updated = nil }

        let by: String?
        if case .string(let s) = obj["by"] { by = s } else { by = nil }

        let body: [String: JSONValue]
        if case .object(let b) = obj["body"] { body = b } else { body = [:] }

        self.init(version: version, updated: updated, by: by, body: body)
    }

    var repos: [RuntimeRepoEntry] {
        guard case .array(let list) = body["repos"] else { return [] }
        return list.compactMap { entry in
            guard case .object(let o) = entry else { return nil }
            let url = o["url"]?.stringValue ?? ""
            let rawName = o["name"]?.stringValue ?? ""
            let name = rawName.isEmpty ? RuntimeFormat.repoName(url: url) : rawName
            guard !name.isEmpty else { return nil }
            return RuntimeRepoEntry(name: name, url: url, branch: o["branch"]?.stringValue)
        }
    }

    var accounts: [RuntimeEnvAccount] {
        guard case .array(let list) = body["accounts"] else { return [] }
        return list.enumerated().compactMap { idx, entry in
            guard case .object(let o) = entry else { return nil }
            let engine = o["engine"]?.stringValue ?? ""
            let slot = o["slot"]?.stringValue ?? o["id"]?.stringValue ?? "acct-\(idx)"
            let label = o["ui_name"]?.stringValue ?? o["name"]?.stringValue ?? o["label"]?.stringValue ?? slot
            let email = o["email"]?.stringValue
            var item = o["item"]?.stringValue
            if item == nil, case .object(let auth) = o["auth"] {
                item = auth["op_item"]?.stringValue
            }
            return RuntimeEnvAccount(index: idx, engine: engine, slot: slot, label: label, email: email, item: item)
        }
    }

    var secrets: [RuntimeEnvSecret] {
        guard case .array(let list) = body["secrets"] else { return [] }
        return list.enumerated().compactMap { idx, entry in
            guard case .object(let o) = entry, let item = o["item"]?.stringValue, !item.isEmpty else { return nil }
            let file = o["file"]?.stringValue
            let envName = o["env"]?.stringValue
            let envBool: Bool
            if case .bool(let b) = o["env"] { envBool = b } else { envBool = false }
            return RuntimeEnvSecret(index: idx, item: item, file: file, envName: envName, envAll: envBool)
        }
    }

    var egressOutbounds: [String] {
        guard case .object(let eg) = body["egress"], case .array(let list) = eg["outbounds"] else { return [] }
        return list.compactMap(\.stringValue)
    }

    var services: [RuntimeEnvService] {
        if case .array(let list) = body["services"] {
            return list.enumerated().compactMap { idx, entry in
                if case .string(let name) = entry, !name.isEmpty {
                    return RuntimeEnvService(id: "\(idx):\(name)", name: name, enabled: true, command: nil)
                }
                guard case .object(let o) = entry else { return nil }
                let name = o["name"]?.stringValue ?? o["id"]?.stringValue ?? ""
                guard !name.isEmpty else { return nil }
                let enabled: Bool
                if case .bool(let b) = o["enabled"] { enabled = b } else { enabled = true }
                return RuntimeEnvService(id: "\(idx):\(name)", name: name, enabled: enabled, command: o["command"]?.stringValue)
            }
        }
        if case .object(let map) = body["services"] {
            return map.keys.sorted().compactMap { name in
                guard !name.isEmpty else { return nil }
                if case .bool(let b) = map[name] {
                    return RuntimeEnvService(id: name, name: name, enabled: b, command: nil)
                }
                if case .object(let o) = map[name] {
                    let enabled: Bool
                    if case .bool(let b) = o["enabled"] { enabled = b } else { enabled = true }
                    return RuntimeEnvService(id: name, name: name, enabled: enabled, command: o["command"]?.stringValue)
                }
                return RuntimeEnvService(id: name, name: name, enabled: true, command: nil)
            }
        }
        return []
    }

    var driveInfo: RuntimeEnvDrive? {
        guard case .object(let d) = body["drive"] else { return nil }
        let enabled: Bool
        if case .bool(let b) = d["enabled"] { enabled = b } else { enabled = true }
        let remote = d["remote"]?.stringValue ?? d["name"]?.stringValue ?? "Cloud Drive".localized
        let mount = d["mount"]?.stringValue ?? d["path"]?.stringValue ?? "~/drive"
        return RuntimeEnvDrive(enabled: enabled, remote: remote, mount: mount)
    }

    var runtimeKeys: [String] {
        var keys = ["claude_code", "agy", "codex", "node"]
        if case .object(let rt) = body["runtime"] {
            for k in rt.keys.sorted() where !keys.contains(k) { keys.append(k) }
        }
        return keys
    }

    func envPluginEnabled(_ name: String) -> Bool? {
        guard version > 0, case .array(let list) = body["plugins"] else { return nil }
        for entry in list {
            guard case .object(let o) = entry, o["name"]?.stringValue == name else { continue }
            if case .bool(let b) = o["enabled"] { return b }
            return true
        }
        return nil
    }

    func hasEnvPlugin(_ name: String) -> Bool {
        guard version > 0, case .array(let list) = body["plugins"] else { return false }
        return list.contains { entry in
            if case .object(let o) = entry { return o["name"]?.stringValue == name }
            return false
        }
    }

    func field(_ key: String) -> String {
        let parts = key.split(separator: ".", maxSplits: 1).map(String.init)
        guard let first = parts.first else { return "" }
        if parts.count == 1 { return body[first]?.scalarStringValue ?? "" }
        guard case .object(let sub) = body[first] else { return "" }
        return sub[parts[1]]?.scalarStringValue ?? ""
    }

    mutating func setField(_ key: String, value: String) {
        let parts = key.split(separator: ".", maxSplits: 1).map(String.init)
        guard let first = parts.first else { return }
        if parts.count == 1 {
            if value.isEmpty { body.removeValue(forKey: first) } else { body[first] = .string(value) }
            return
        }
        var sub: [String: JSONValue]
        if case .object(let existing) = body[first] { sub = existing } else { sub = [:] }
        if value.isEmpty { sub.removeValue(forKey: parts[1]) } else { sub[parts[1]] = .string(value) }
        body[first] = .object(sub)
    }
}

struct RuntimeRepoEntry: Identifiable, Hashable, Sendable {
    var id: String { name }
    var name: String
    var url: String
    var branch: String?
}

struct RuntimeEnvAccount: Identifiable, Hashable, Sendable {
    var id: String { "\(index):\(slot)" }
    var index: Int
    var engine: String
    var slot: String
    var label: String
    var email: String?
    var item: String?

    var statusKey: String {
        let kind = (engine == "antigravity" || engine == "agy") ? "agy"
            : (engine == "codex" || engine == "openai") ? "codex" : "claude"
        return "\(kind):\(slot)"
    }
}

struct RuntimeEnvSecret: Identifiable, Hashable, Sendable {
    var id: String { "\(index):\(item)" }
    var index: Int
    var item: String
    var file: String?
    var envName: String?
    var envAll: Bool

    var targetLabel: String {
        if let file, !file.isEmpty { return file }
        if let envName, !envName.isEmpty { return envName }
        return envAll ? "Environment variables".localized : ""
    }

    var isMonospacedTarget: Bool {
        (file?.isEmpty == false) || (envName?.isEmpty == false)
    }

    var statusKey: String {
        if let envName, !envName.isEmpty { return envName }
        if let file, !file.isEmpty { return file }
        return item
    }
}

struct RuntimeEnvService: Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var enabled: Bool
    var command: String?
}

struct RuntimeEnvDrive: Hashable, Sendable {
    var enabled: Bool
    var remote: String
    var mount: String
}

struct RuntimeRepoStatus: Decodable, Hashable, Sendable {
    var state: String?
    var progress: Double?
    var error: String?
    var branch: String?
    var head: String?
    var worktreeCount: Int

    private enum CodingKeys: String, CodingKey {
        case state, progress, error, branch, head, worktrees
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try? c.decodeIfPresent(String.self, forKey: .state)
        progress = try? c.decodeIfPresent(Double.self, forKey: .progress)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
        branch = try? c.decodeIfPresent(String.self, forKey: .branch)
        head = try? c.decodeIfPresent(String.self, forKey: .head)
        if let list = try? c.decodeIfPresent([JSONValue].self, forKey: .worktrees) {
            worktreeCount = list.count
        } else {
            worktreeCount = 0
        }
    }
}

struct RuntimeSecretStatus: Decodable, Hashable, Sendable {
    var state: String?
    var error: String?
}

struct RuntimeEgressStatus: Decodable, Hashable, Sendable {
    var active: Bool?
    var ms: Double?
}

struct RuntimeMachineEnvStatus: Decodable, Hashable, Sendable {
    var appliedVersion: Int?
    var reportedAt: Double?
    var repos: [String: RuntimeRepoStatus]?
    var secrets: [String: RuntimeSecretStatus]?
    var egress: [String: RuntimeEgressStatus]?
}

struct RuntimeEnvStatus: Hashable, Sendable {
    var machine: String
    var status: RuntimeMachineEnvStatus

    /// Decodes `/v1/configs/environment/status` per machine so one malformed stale machine entry
    /// never drops the remaining machines' status.
    static func decodeMap(from data: Data) -> [String: RuntimeMachineEnvStatus] {
        guard let root = try? JSONDecoder().decode(JSONValue.self, from: data),
              case .object(let map) = root else { return [:] }
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        var out: [String: RuntimeMachineEnvStatus] = [:]
        for (machine, value) in map {
            guard case .object = value,
                  let encoded = try? encoder.encode(value),
                  let parsed = try? decoder.decode(RuntimeMachineEnvStatus.self, from: encoded) else { continue }
            out[machine] = parsed
        }
        return out
    }
}

extension JSONValue {
    var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    /// Formats any scalar (`string`, `int`, `double`, `bool`) for display in Settings fields.
    var scalarStringValue: String? {
        switch self {
        case .string(let s): return s
        case .int(let n): return String(n)
        case .double(let d):
            if let exact = Int64(exactly: d) { return String(exact) }
            return String(d)
        case .bool(let b): return b ? "true" : "false"
        default: return nil
        }
    }
}

// MARK: - Formatting & Domain Helpers

enum RuntimeFormat {
    static func share(_ fraction: Double) -> String {
        let clamped = max(0, min(1, fraction))
        if clamped > 0 && clamped < 0.005 { return "<1%" }
        return "\(Int((clamped * 100).rounded()))%"
    }

    static func gb(_ bytes: Double) -> String {
        let gib = Double(1 << 30)
        let mib = Double(1 << 20)
        if bytes >= 100 * gib { return "\(Int((bytes / gib).rounded())) GB" }
        if bytes >= gib { return String(format: "%.1f GB", bytes / gib) }
        return "\(max(0, Int((bytes / mib).rounded()))) MB"
    }

    static func ago(_ seconds: Double) -> String {
        if seconds < 3600 { return "\(max(1, Int((seconds / 60).rounded()))) min" }
        if seconds < 86400 { return "\(Int((seconds / 3600).rounded())) h" }
        return "\(Int((seconds / 86400).rounded())) d"
    }

    static func secs(_ s: Double?) -> String {
        guard let s else { return "" }
        if s < 1 { return "\(Int((s * 1000).rounded())) ms" }
        if s < 10 { return String(format: "%.1fs", s) }
        return "\(Int(s.rounded()))s"
    }

    static func kfmt(_ n: Double?) -> String {
        guard let n, n > 0 else { return "0" }
        if n >= 1_000_000 { return String(format: "%.1fM", n / 1_000_000) }
        if n >= 1_000 { return String(format: "%.1fk", n / 1_000) }
        return "\(Int(n.rounded()))"
    }

    static func resetWords(_ ts: Double?) -> String {
        guard let ts, ts > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ts)
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "HH:mm"
        let hm = f.string(from: date)
        if Calendar.current.isDateInToday(date) { return "Resets today \(hm)" }
        let wd = DateFormatter()
        wd.locale = Locale(identifier: "en_US_POSIX")
        wd.dateFormat = "EEE"
        return "Resets \(wd.string(from: date)) \(hm)"
    }

    static func shortDate(_ ts: Double) -> String {
        let date = Date(timeIntervalSince1970: ts)
        let f = DateFormatter()
        f.dateStyle = .medium
        f.timeStyle = .short
        return f.string(from: date)
    }

    static func commonPrefix(_ names: [String]) -> String {
        guard names.count >= 2, var prefix = names.first else { return "" }
        for n in names {
            while !n.hasPrefix(prefix) { prefix.removeLast() }
        }
        guard let idx = prefix.lastIndex(of: "_"), idx > prefix.startIndex else { return "" }
        return String(prefix[...idx])
    }

    static func checkFailure(_ error: String?) -> String {
        let lower = error?.lowercased() ?? ""
        if lower.contains("expired") && (lower.contains("auth") || lower.contains("token")) { return "Auth expired" }
        if lower.contains("unauthorized") || lower.contains("forbidden") { return "Access denied" }
        if lower.contains("timed out") || lower.contains("timeout") { return "Timed out" }
        if lower.contains("unreachable") || lower.contains("connection refused") { return "Unreachable" }
        return "Check failed"
    }

    /// Align the time marker with the remaining quota shown by the bar.
    static func pace(_ limit: UsageLimit, at time: Double) -> Double? {
        guard time > 0, let reset = limit.reset, reset > time else { return nil }
        let duration: Double
        switch limit.title.components(separatedBy: ", ").last {
        case "5 Hours": duration = 5 * 3600
        case "Week": duration = 7 * 24 * 3600
        default: return nil
        }
        let fraction = (reset - time) / duration
        return fraction <= 1 ? fraction : nil
    }

    static func errorShort(_ raw: String?) -> String {
        let text = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "Failed" }
        let first = text.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? text
        return first.count > 72 ? String(first.prefix(71)) + "…" : first
    }

    static func cloneError(_ raw: String?) -> String {
        let lines = (raw ?? "").split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        if let said = lines.first(where: { $0.hasPrefix("remote: ") })
            ?? lines.first(where: { $0.hasPrefix("fatal: ") || $0.hasPrefix("error: ") }) {
            let stripped = said.replacingOccurrences(of: "^(remote|fatal|error): ", with: "", options: .regularExpression)
            return stripped.hasSuffix(".") ? String(stripped.dropLast()) : stripped
        }
        return errorShort(raw)
    }

    static func secretError(_ raw: String?) -> String {
        let t = raw ?? ""
        if t.range(of: "could not find|isn't an item|not found|no item", options: [.regularExpression, .caseInsensitive]) != nil {
            return "Not in 1Password".localized
        }
        if t.range(of: "unauthori|forbidden|token", options: [.regularExpression, .caseInsensitive]) != nil
            && t.range(of: "service account|auth", options: [.regularExpression, .caseInsensitive]) != nil {
            return "1Password refused"
        }
        let last = t.components(separatedBy: ": ").last?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !last.isEmpty else { return "Failed" }
        return errorShort(last.prefix(1).uppercased() + last.dropFirst())
    }

    static func repoName(url: String) -> String {
        let trimmed = url.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let last = trimmed.split(separator: "/").last.map(String.init) ?? ""
        return last.hasSuffix(".git") ? String(last.dropLast(4)) : last
    }

    static func repoFromInput(_ input: String) -> RuntimeRepoEntry? {
        var t = input.trimmingCharacters(in: .whitespacesAndNewlines)
        while t.hasSuffix("/") { t.removeLast() }
        guard !t.isEmpty else { return nil }
        if t.hasPrefix("git@"), let colon = t.firstIndex(of: ":") {
            let host = t[t.index(t.startIndex, offsetBy: 4)..<colon]
            let path = t[t.index(after: colon)...]
            t = "https://\(host)/\(path)"
        } else if t.range(of: "^[\\w.-]+/[\\w.-]+$", options: .regularExpression) != nil {
            t = "https://github.com/\(t)"
        } else if t.range(of: "^[a-z]+://", options: [.regularExpression, .caseInsensitive]) == nil {
            t = "https://\(t)"
        }
        let cleanURL = t.hasSuffix(".git") ? String(t.dropLast(4)) : t
        let name = repoName(url: cleanURL)
        guard !name.isEmpty else { return nil }
        return RuntimeRepoEntry(name: name, url: cleanURL, branch: nil)
    }

    static func engineDisplay(_ engine: String?) -> (label: String, color: Color) {
        let lower = (engine ?? "").lowercased()
        if lower.hasPrefix("claude") { return ("Claude", .engineClaude) }
        if lower.hasPrefix("codex") || lower == "openai" { return ("Codex", .engineCodex) }
        if lower.hasPrefix("antigravity") || lower.hasPrefix("agy") { return ("Antigravity", .engineAntigravity) }
        let label = (engine?.isEmpty == false) ? engine! : "Other"
        return (label, Color(.tertiaryLabel))
    }

    static func procKindDisplay(_ kind: String) -> (label: String, color: Color) {
        switch kind {
        case "runner": return ("Agentix runner".localized, Color(.secondaryLabel))
        case "antigravity": return ("Antigravity", .engineAntigravity)
        case "claude": return ("Claude Code", .engineClaude)
        case "codex": return ("Codex", .engineCodex)
        case "mcp": return ("Plugin servers".localized, .purple)
        case "task": return ("Agent commands".localized, .orange)
        case "service": return ("Services".localized, .indigo)
        case "drive": return ("Drive".localized, .runtimeDrive)
        case "other": return ("Other", Color(.tertiaryLabel))
        default: return (kind, Color(.tertiaryLabel))
        }
    }

    static func runtimeToolLabel(_ key: String) -> String {
        switch key {
        case "claude_code": return "Claude Code"
        case "agy": return "Antigravity"
        case "codex": return "Codex"
        case "node": return "Node"
        default: return key
        }
    }
}
