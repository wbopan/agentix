import AgentixCore
import Foundation
import Observation
import SwiftUI

/// Runtime readings and shared environment settings.
@MainActor @Observable
final class RuntimeStore {
    @ObservationIgnored private var latestRead: [String: UUID] = [:]

    // Usage
    var usage: RuntimeUsageSnapshot?
    var usageFetched: Date?
    var agentsFetched: [Int: Date] = [:]
    var pluginsFetched: Date?
    var processesFetched: Date?
    var checksTotal = 0
    var checksDone = 0
    var onlyActivePlugins = false
    var usageError: String?
    var usageDays = 1
    var agentUsage: [Int: [RuntimeAgentUsage]] = [:]
    var agentUsageErrors: [Int: String] = [:]
    var showAllAgents = false

    // Plugins
    var plugins: [RuntimePlugin]?
    var pluginsError: String?
    var pluginDetails: [String: RuntimePluginDetail] = [:]
    var pluginDetailsFetched: [String: Date] = [:]
    var pluginDetailErrors: [String: String] = [:]
    // Retain local checks only while a snapshot that might predate them is in flight.
    @ObservationIgnored private var checksDuringListRead: [String: [RuntimePluginCheck]]?
    @ObservationIgnored private var checksDuringDetailRead: [String: [RuntimePluginCheck]] = [:]
    var checkingPlugins = Set<String>()
    var selectedPlugin: String?
    var pluginSearchActive = false
    var pluginQuery = ""
    var pluginIcons: [String: PlatformImage] = [:]
    @ObservationIgnored private var iconTried = Set<String>()

    // Processes
    var processes: RuntimeProcessesResponse?
    var processesError: String?
    var selectedMachine: String?
    var expandedProcessKinds = Set<String>()

    // Settings (environment config)
    var envConfig: RuntimeEnvConfig?
    var envError: String?
    var envStatus: RuntimeEnvStatus?
    var editingRepos = false
    var addingRepo = false
    var editingSecrets = false
    @ObservationIgnored private var envSaveTail: Task<Void, Never>?

    // Transient feedback
    var toastMessage: String?
    @ObservationIgnored private var toastTask: Task<Void, Never>?

    func resetTransientUI() {
        editingRepos = false
        addingRepo = false
        editingSecrets = false
        pluginSearchActive = false
        pluginQuery = ""
    }

    func showToast(_ message: String) {
        toastTask?.cancel()
        toastMessage = message
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3.5))
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }

    /// Pull-to-refresh, explicit retries and tab loads can overlap. Only the latest
    /// read can publish data or an error for a path, including its reporting period.
    private func snapshot<T: Decodable & Sendable>(_ path: String, api: API) async throws -> T {
        try Task.checkCancellation()
        let request = UUID()
        latestRead[path] = request
        let result: Result<T, Error>
        do {
            result = .success(try await api.get(path, timeout: 30))
        } catch {
            result = .failure(error)
        }
        guard latestRead[path] == request else { throw CancellationError() }
        latestRead[path] = nil
        try Task.checkCancellation()
        return try result.get()
    }

    // MARK: - Usage

    func loadUsage(api: API) async {
        let days = usageDays
        async let accounts: Void = fetchUsageAccounts(api: api)
        async let agents: Void = fetchAgentUsage(days: days, api: api)
        _ = await (accounts, agents)
    }

    private static func isCancellation(_ error: Error) -> Bool {
        Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    private func fetchUsageAccounts(api: API) async {
        do {
            let u: RuntimeUsageSnapshot = try await snapshot("/v1/usage", api: api)
            usageFetched = .now
            usage = u
            usageError = nil
        } catch {
            guard !Self.isCancellation(error) else { return }
            usageError = "Couldn’t refresh accounts".localized
        }
    }

    private func fetchAgentUsage(days: Int, api: API) async {
        do {
            let r: RuntimeAgentUsageResponse = try await snapshot("/v1/usage/agents?days=\(days)", api: api)
            agentsFetched[days] = .now
            agentUsage[days] = r.agents
            agentUsageErrors[days] = nil
        } catch {
            guard !Self.isCancellation(error) else { return }
            agentUsageErrors[days] = "Couldn’t refresh agent usage".localized
        }
    }

    // MARK: - Plugins

    func plugin(named name: String) -> RuntimePlugin? {
        let lower = name.lowercased()
        return plugins?.first {
            $0.name == name || $0.server == name || $0.iconKey == lower
        }
    }

    var orderedPlugins: [RuntimePlugin] {
        guard let plugins else { return [] }
        let q = pluginQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = plugins.filter { p in
            if onlyActivePlugins && (p.calls ?? 0) == 0 { return false }
            guard !q.isEmpty else { return true }
            let skills = (p.skills ?? []).map(\.name).joined(separator: " ")
            return "\(p.display) \(p.name) \(skills)".lowercased().contains(q)
        }
        let enabledServers = filtered.filter { $0.enabled && $0.isServer }.sorted { ($0.calls ?? 0) > ($1.calls ?? 0) }
        let enabledLocal = filtered.filter { $0.enabled && !$0.isServer }
        let disabled = filtered.filter { !$0.enabled }
        return enabledServers + enabledLocal + disabled
    }

    private func refreshedPlugin(_ plugin: RuntimePlugin, replacing previous: RuntimePlugin?) -> RuntimePlugin {
        var row = plugin
        if let previous {
            row.mergeChecks(previous.check, history: previous.recent)
        }
        if var detail = pluginDetails[row.name] {
            row.synchronizeChecks(with: &detail)
            pluginDetails[row.name] = detail
        }
        return row
    }

    func loadPlugins(api: API) async {
        guard !Task.isCancelled else { return }
        let path = "/v1/plugins/overview"
        do {
            checksDuringListRead = [:]
            defer {
                if latestRead[path] == nil { checksDuringListRead = nil }
            }
            let r: RuntimePluginsOverviewResponse = try await snapshot(path, api: api)
            pluginsFetched = .now
            let previous = Dictionary((plugins ?? []).map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
            plugins = r.plugins.map { plugin in
                var row = plugin
                for result in checksDuringListRead?[row.name] ?? [] { row.record(result) }
                return refreshedPlugin(row, replacing: previous[row.name])
            }
            pluginsError = nil
            applyEnvPluginStates()
        } catch {
            guard !Self.isCancellation(error) else { return }
            pluginsError = "Couldn’t refresh plugins".localized
        }
        if let selected = selectedPlugin, !Task.isCancelled {
            await loadPluginDetail(selected, api: api)
        }
    }

    func loadPluginDetail(_ name: String, api: API) async {
        guard !Task.isCancelled else { return }
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        let path = "/v1/plugins/\(encoded)?days=7"
        checksDuringDetailRead[name] = []
        defer {
            if latestRead[path] == nil { checksDuringDetailRead[name] = nil }
        }
        do {
            var d: RuntimePluginDetail = try await snapshot(path, api: api)
            // A check can finish after the runner assembled the GET but before it arrived.
            // Reapply only newer probes, keeping the response's tools and prior history.
            for result in checksDuringDetailRead[name] ?? [] { d.record(result) }
            if let previous = pluginDetails[name], previous.check?.replacesHistory(of: d.check) == true {
                d.check = previous.check
                d.checks = previous.checks
            }
            if let i = plugins?.firstIndex(where: { $0.name == name }) {
                plugins?[i].synchronizeChecks(with: &d)
            }
            pluginDetails[name] = d
            pluginDetailsFetched[name] = .now
            pluginDetailErrors[name] = nil
        } catch {
            guard !Self.isCancellation(error) else { return }
            pluginDetailErrors[name] = "Couldn’t refresh plugin details".localized
        }
    }

    @discardableResult
    func runCheck(_ name: String, api: API) async -> Bool? {
        guard !Task.isCancelled, !checkingPlugins.contains(name) else { return nil }
        checkingPlugins.insert(name)
        defer { checkingPlugins.remove(name) }
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        do {
            let data = try await api.post("/v1/plugins/\(encoded)/check", [:], timeout: 120)
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            let resp = try decoder.decode(RuntimePluginCheckResponse.self, from: data)
            guard !Task.isCancelled else { return nil }
            if let ck = resp.check {
                if let idx = plugins?.firstIndex(where: { $0.name == name }) {
                    plugins?[idx].record(ck)
                }
                pluginDetails[name]?.record(ck)
                checksDuringListRead?[name, default: []].append(ck)
                checksDuringDetailRead[name]?.append(ck)
                return ck.ok
            }
        } catch {
            guard !Self.isCancellation(error) else { return nil }
        }
        if checksTotal == 0 { showToast("Couldn’t get a check result".localized) }
        return nil
    }

    func runAllChecks(api: API) async {
        guard checksTotal == 0, checkingPlugins.isEmpty else { return }
        let targets = (plugins ?? []).filter { $0.enabled && $0.isServer && $0.isCheckable }.map(\.name)
        guard !targets.isEmpty else { showToast("No servers to check".localized); return }
        checksTotal = targets.count
        checksDone = 0
        defer { checksTotal = 0; checksDone = 0 }
        var healthy = 0, failed = 0
        await withTaskGroup(of: Bool?.self) { group in
            for name in targets {
                group.addTask { [weak self] in await self?.runCheck(name, api: api) }
            }
            for await result in group {
                checksDone += 1
                if result == true { healthy += 1 }
                if result == false { failed += 1 }
            }
        }
        guard !Task.isCancelled else { return }
        let missing = targets.count - healthy - failed
        var parts = ["\(healthy) healthy"]
        if failed > 0 { parts.append("\(failed) failed") }
        if missing > 0 { parts.append("\(missing) unavailable") }
        showToast(parts.joined(separator: ", "))
    }

    func setPluginEnabled(_ name: String, on: Bool, api: API) async {
        guard let initialIdx = plugins?.firstIndex(where: { $0.name == name }) else { return }
        plugins?[initialIdx].enabled = on
        pluginDetails[name]?.enabled = on

        if envConfig?.hasEnvPlugin(name) == true {
            let ok = await saveEnv(api: api) { body in
                guard case .array(let list) = body["plugins"] else { return }
                let updated: [JSONValue] = list.map { entry in
                    if case .object(var o) = entry, o["name"]?.stringValue == name {
                        o["enabled"] = .bool(on)
                        return .object(o)
                    }
                    return entry
                }
                body["plugins"] = .array(updated)
            }
            if !ok {
                if let currentIdx = plugins?.firstIndex(where: { $0.name == name }) {
                    plugins?[currentIdx].enabled = !on
                }
                pluginDetails[name]?.enabled = !on
            }
            return
        }

        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        do {
            let data = try await api.post("/v1/plugins/\(encoded)", ["enabled": on], timeout: 30)
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            if let resp = try? decoder.decode(RuntimePluginToggleResponse.self, from: data),
               let updated = resp.plugin {
                if let currentIdx = plugins?.firstIndex(where: { $0.name == name }), let current = plugins?[currentIdx] {
                    plugins?[currentIdx] = refreshedPlugin(updated, replacing: current)
                }
                pluginDetails[name]?.enabled = updated.enabled
            }
        } catch {
            if let currentIdx = plugins?.firstIndex(where: { $0.name == name }) {
                plugins?[currentIdx].enabled = !on
            }
            pluginDetails[name]?.enabled = !on
            showToast(error.localizedDescription)
        }
    }

    func loadPluginIcon(name: String, iconKey: String, hasRemoteIcon: Bool, api: API) {
        guard pluginIcons[name] == nil else { return }

        // Try bundled plugin icon under Swarm/Web/plugins/<key>.png first (no network round-trip).
        if let webRoot = Bundle.main.url(forResource: "Web", withExtension: nil) {
            let bundled = webRoot.appendingPathComponent("plugins/\(iconKey).png")
            if let data = try? Data(contentsOf: bundled), let img = PlatformImage.decoded(data) {
                pluginIcons[name] = img
                iconTried.insert(name)
                return
            }
        }
        guard hasRemoteIcon, !iconTried.contains(name) else { return }
        iconTried.insert(name)
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        Task { [weak self] in
            guard let data = try? await api.data("/v1/plugins/\(encoded)/icon", timeout: 15),
                  let img = PlatformImage.decoded(data)
            else { return }
            self?.pluginIcons[name] = img
        }
    }

    // MARK: - Processes

    func loadProcesses(api: API) async {
        do {
            let r: RuntimeProcessesResponse = try await snapshot("/v1/processes", api: api)
            processesFetched = .now
            processes = r
            processesError = nil
            if selectedMachine == nil || !r.machines.contains(where: { $0.machine == selectedMachine }) {
                selectedMachine = r.machines.first?.machine
            }
        } catch {
            guard !Self.isCancellation(error) else { return }
            processesError = "Couldn’t refresh processes".localized
        }
    }

    // MARK: - Environment (Settings)

    private func applyEnvPluginStates() {
        guard let env = envConfig, var list = plugins else { return }
        var changed = false
        for i in list.indices {
            if let enabled = env.envPluginEnabled(list[i].name), list[i].enabled != enabled {
                list[i].enabled = enabled
                changed = true
            }
        }
        if changed { plugins = list }
    }

    func loadEnv(api: API) async {
        do {
            let data = try await api.data("/v1/configs/environment", timeout: 30)
            envConfig = try RuntimeEnvConfig(from: data)
            envError = nil
        } catch APIError.status(404, _) {
            envConfig = .empty
            envError = nil
        } catch {
            guard !Self.isCancellation(error) else { return }
            if envConfig == nil { envError = error.localizedDescription }
        }

        if let statusData = try? await api.data("/v1/configs/environment/status", timeout: 20) {
            let statusMap = RuntimeEnvStatus.decodeMap(from: statusData)
            let named = envConfig?.field("machine") ?? ""
            if !named.isEmpty, let matched = statusMap[named] {
                envStatus = RuntimeEnvStatus(machine: named, status: matched)
            } else if let newest = statusMap.max(by: { ($0.value.reportedAt ?? 0) < ($1.value.reportedAt ?? 0) }) {
                envStatus = RuntimeEnvStatus(machine: newest.key, status: newest.value)
            } else {
                envStatus = nil
            }
        }
        applyEnvPluginStates()
    }

    /// Serializes writes to `/v1/configs/environment` so rapid edits/toggles apply sequentially on
    /// top of the latest committed version instead of colliding with HTTP 409.
    @discardableResult
    func saveEnv(api: API, mutate: @escaping @MainActor @Sendable (inout [String: JSONValue]) -> Void) async -> Bool {
        let prev = envSaveTail
        let op = Task<Bool, Never> { @MainActor [weak self] in
            if let prev { await prev.value }
            guard let self, let before = self.envConfig else { return false }
            var next = before
            mutate(&next.body)
            self.envConfig = next

            let payload: [String: Any] = [
                "version": before.version,
                "body": JSONValue.object(next.body).anyObject,
            ]
            do {
                let data = try await api.put("/v1/configs/environment", payload, timeout: 30)
                if let updated = try? RuntimeEnvConfig(from: data), updated.version > 0 {
                    self.envConfig = updated
                }
                self.applyEnvPluginStates()
                return true
            } catch {
                self.envConfig = before
                self.showToast(error.localizedDescription)
                await self.loadEnv(api: api)
                return false
            }
        }
        envSaveTail = Task { _ = await op.value }
        return await op.value
    }

    func addRepo(_ raw: String, api: API) async {
        guard let repo = RuntimeFormat.repoFromInput(raw) else { return }
        if envConfig?.repos.contains(where: { $0.name == repo.name }) == true {
            showToast("\(repo.name) is already listed")
            return
        }
        addingRepo = false
        await saveEnv(api: api) { body in
            var list: [JSONValue]
            if case .array(let existing) = body["repos"] { list = existing } else { list = [] }
            list.append(.object(["name": .string(repo.name), "url": .string(repo.url)]))
            body["repos"] = .array(list)
        }
    }

    func removeRepo(named name: String, api: API) async {
        await saveEnv(api: api) { body in
            guard case .array(let list) = body["repos"] else { return }
            let kept = list.filter { entry in
                guard case .object(let o) = entry else { return true }
                let entryName = o["name"]?.stringValue ?? ""
                let resolved = entryName.isEmpty ? RuntimeFormat.repoName(url: o["url"]?.stringValue ?? "") : entryName
                return resolved != name
            }
            body["repos"] = .array(kept)
        }
    }

    func setField(_ key: String, value: String, api: API) async {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard envConfig?.field(key) != trimmed else { return }
        await saveEnv(api: api) { body in
            var temp = RuntimeEnvConfig(version: 0, updated: nil, by: nil, body: body)
            temp.setField(key, value: trimmed)
            body = temp.body
        }
    }

    func addSecret(item: String, api: API) async {
        let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        await saveEnv(api: api) { body in
            var list: [JSONValue]
            if case .array(let existing) = body["secrets"] { list = existing } else { list = [] }
            list.append(.object(["item": .string(trimmed), "env": .bool(true)]))
            body["secrets"] = .array(list)
        }
    }

    func removeSecret(at index: Int, api: API) async {
        await saveEnv(api: api) { body in
            guard case .array(let list) = body["secrets"], list.indices.contains(index) else { return }
            var next = list
            next.remove(at: index)
            body["secrets"] = .array(next)
        }
    }
}
