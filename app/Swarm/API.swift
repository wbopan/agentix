import AgentixCore
import Foundation
import os
#if os(macOS)
import AppKit
#else
import UIKit
#endif

enum APIError: LocalizedError {
    case status(Int, String)
    case badURL

    var errorDescription: String? {
        switch self {
        case .status(let code, let text): text.isEmpty ? "HTTP \(code)" : "HTTP \(code): \(text)"
        case .badURL: "Bad server address".localized
        }
    }
}

/// The Agentix hub, which carries the runner's API to the machine that runs it and answers from its own
/// copy of the conversations while that machine is off.
@MainActor
struct API {
    nonisolated static let defaultBase: String = {
        let configured = (Bundle.main.object(forInfoDictionaryKey: "SwarmDefaultBase") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return configured.isEmpty ? "http://127.0.0.1:41100" : configured
    }()
    /// The main machine name learned from `/v1/meta`, persisted so localhost/file previews know where to open.
    nonisolated static var mainMachine: String? {
        get { UserDefaults.standard.string(forKey: "mainMachine").flatMap { $0.isEmpty ? nil : $0 } }
        set {
            if let v = newValue, !v.isEmpty { UserDefaults.standard.set(v, forKey: "mainMachine") }
        }
    }
    /// The machine each conversation (or group) runs on, by id, from swarmd's `X-Agentix-Machine` on every answer
    /// about it: its localhost and `file://` links open on that machine.
    private static var machines: [String: String] = [:]
    static func machine(of id: String?) -> String? { id.flatMap { machines[$0] } }

    /// Remembers the machine named on an answer about one conversation (`/v1/sessions/<id>…`).
    private static func noteMachine(_ response: URLResponse, for url: URL?) {
        guard let machine = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Agentix-Machine"), !machine.isEmpty,
              let parts = url?.pathComponents, parts.count >= 4, parts[1] == "v1",
              parts[2] == "sessions" else { return }
        machines[parts[3]] = machine
    }

    nonisolated static var defaultToken: String {
        (Bundle.main.object(forInfoDictionaryKey: "SwarmDefaultToken") as? String) ?? ""
    }

    nonisolated static let defaultEndpoints = HubEndpoints(
        primary: defaultBase,
        alternate: Bundle.main.object(forInfoDictionaryKey: "SwarmAlternateBase") as? String ?? ""
    )

    nonisolated static var configuredEndpoints: HubEndpoints {
        .load(from: .standard, fallback: defaultEndpoints)
    }

    nonisolated static var configuredBase: String { configuredEndpoints.active }

    nonisolated static var configuredToken: String {
        let saved = UserDefaults.standard.string(forKey: "token")?.trimmingCharacters(in: .whitespacesAndNewlines)
        return saved ?? defaultToken
    }

    var base: String
    var token: String
    let route: HubEndpoints.Route
    let scope = API.serverScope

    static var configured: API {
        let endpoints = configuredEndpoints
        return API(base: endpoints.active, token: configuredToken, route: endpoints.route)
    }

    /// A local identifier keeps cached paths independent of both credentials and network route.
    // Detached telemetry producers need the identity at enqueue time, before hopping to the main actor.
    nonisolated private static let scopeStore = OSAllocatedUnfairLock(
        initialState: UserDefaults.standard.string(forKey: "hubScope") ?? ""
    )
    nonisolated static var serverScope: String { scopeStore.withLock { $0 } }

    static func localKey(_ key: String) -> String {
        serverScope.isEmpty ? key : "\(serverScope).\(key)"
    }

    static func switchServer() {
        scopeStore.withLock { $0 = UUID().uuidString }
        Telemetry.shared.resetForServerSwitch()
        UserDefaults.standard.set(serverScope, forKey: "hubScope")
        UserDefaults.standard.removeObject(forKey: "mainMachine")
        machines.removeAll()
    }

    /// Dedicated session for stateless background notification actions (Reply / Mark Read / Presence).
    nonisolated private static let backgroundSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 25
        config.timeoutIntervalForResource = 30
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    /// Dedicated session for REST calls (GET/POST), isolated from the long-lived SSE stream
    /// so SSE traffic never head-of-line blocks message sends or session loads on the same HTTP/2 connection.
    /// Rotated via `finishTasksAndInvalidate()` when `restHealth` detects a wedged HTTP/2 TCP pipe so new
    /// requests dial a fresh connection immediately without cancelling in-flight non-idempotent POSTs.
    /// No URL cache: every answer here is live state fetched again on the next look, and the default disk
    /// cache stored each one anyway (the Mac wrote 2.1 GB in 25 minutes into it, 2026-12-03).
    private static func makeRestSession() -> URLSession {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 300
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpMaximumConnectionsPerHost = 6
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }

    private static var restSession: URLSession = makeRestSession()
    private static var restHealth = RestConnectionHealth()

    /// Generation of the active REST `URLSession`, incremented on every rotation.
    static var currentRestSessionGeneration: Int { restHealth.generation }

    /// Notified on the main actor whenever `restSession` rotates to a fresh `URLSession`.
    static var onRestSessionRotated: (@MainActor (_ from: Int, _ to: Int) -> Void)?

    private static func currentRestSession() -> (session: URLSession, generation: Int) {
        (restSession, restHealth.generation)
    }

    private static func applyRestRotation(_ rotation: RestConnectionHealth.Rotation, notify: Bool = true) {
        let retired = restSession
        restSession = makeRestSession()
        retired.finishTasksAndInvalidate()
        Trace.log("rest_reset", ["from": rotation.from, "to": rotation.to, "reason": rotation.reason])
        Telemetry.log("rest_reset", ["from": rotation.from, "to": rotation.to, "reason": rotation.reason])
        if notify {
            onRestSessionRotated?(rotation.from, rotation.to)
        }
    }

    /// Forces a fresh REST `URLSession` (e.g. manual Retry or stream restart).
    static func resetRestSession(reason: String, notify: Bool = true) {
        let rotation = restHealth.forceRotate(at: Date().timeIntervalSince1970, reason: reason)
        applyRestRotation(rotation, notify: notify)
    }

    /// Rotates the REST `URLSession` if a visible load has been waiting `staleAfter` seconds with no
    /// recent response arriving on the shared HTTP/2 connection.
    @discardableResult
    static func rotateRestSessionIfStalled(since startedAt: TimeInterval, staleAfter: TimeInterval, reason: String) -> Bool {
        guard let rotation = restHealth.rotateIfStalled(
            since: startedAt,
            staleAfter: staleAfter,
            at: Date().timeIntervalSince1970,
            reason: reason
        ) else { return false }
        applyRestRotation(rotation)
        return true
    }

    /// Dedicated session for the long-lived `/v1/events` SSE stream.
    private static let sseSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 900
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    private nonisolated static func makeDecoder() -> JSONDecoder {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }

    /// Decodes JSON off the main actor when payloads are non-trivial, keeping scrolling and typing smooth.
    nonisolated static func decode<T: Decodable & Sendable>(_ type: T.Type, from data: Data) async throws -> T {
        if data.count >= 8192 {
            return try await Task.detached(priority: .userInitiated) {
                try makeDecoder().decode(type, from: data)
            }.value
        }
        return try makeDecoder().decode(type, from: data)
    }

    /// Every request to the runner (through swarmd) is built here: the app's own calls, and the stateless ones a
    /// notification action makes in the background with the saved address and token.
    nonisolated static func makeRequest(base: String, token: String, _ path: String, method: String = "GET",
                                        body: Data? = nil, timeout: TimeInterval) throws -> URLRequest {
        let trimmed = base.hasSuffix("/") ? String(base.dropLast()) : base
        guard let url = URL(string: trimmed + path) else { throw APIError.badURL }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    private func request(_ path: String, method: String = "GET", body: Data? = nil, timeout: TimeInterval = 60) throws -> URLRequest {
        try Self.makeRequest(base: base, token: token, path, method: method, body: body, timeout: timeout)
    }

    nonisolated private static func check(_ data: Data, _ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse else { return }
        guard (200..<300).contains(http.statusCode) else {
            var text = ""
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let e = obj["error"] as? String {
                text = e
            } else {
                text = String(decoding: data.prefix(200), as: UTF8.self)
            }
            throw APIError.status(http.statusCode, text)
        }
    }

    /// Every REST call, also into the bug report's ring (`Trace`).
    private func load(_ req: URLRequest, critical: Bool = false) async throws -> (Data, URLResponse) {
        let start = Date()
        guard scope == Self.serverScope else { throw CancellationError() }
        let startedAt = start.timeIntervalSince1970
        let (session, generation) = Self.currentRestSession()
        let method = req.httpMethod ?? "GET"
        let path = String((req.url.map { $0.path + ($0.query.map { "?" + $0 } ?? "") } ?? "").prefix(160))
        // A request still out after a second goes into the ring too: one in flight when a bug report is
        // taken would otherwise not show at all.
        let waiting = Task.detached {
            try await Task.sleep(for: .seconds(1))
            Trace.log("http_wait", ["method": method, "path": path])
        }
        defer { waiting.cancel() }
        let timing = NetworkTiming(req, route: route)
        do {
            let (data, response) = try await session.data(for: req, delegate: timing)
            guard scope == Self.serverScope else { throw CancellationError() }
            if let timing {
                Telemetry.log("network", ms: Date().timeIntervalSince(start) * 1000, timing.fields(response: response))
            }
            Self.restHealth.recordResponse(generation: generation, at: Date().timeIntervalSince1970)
            Self.noteMachine(response, for: req.url)
            Trace.log("http", ["method": method, "path": path, "status": (response as? HTTPURLResponse)?.statusCode ?? 0,
                               "ms": Date().timeIntervalSince(start) * 1000, "bytes": data.count])
            return (data, response)
        } catch {
            guard scope == Self.serverScope else { throw CancellationError() }
            if let timing {
                Telemetry.log("network", ms: Date().timeIntervalSince(start) * 1000, timing.fields(response: nil, error: error))
            }
            Trace.log("http", ["method": method, "path": path, "ms": Date().timeIntervalSince(start) * 1000,
                               "error": String(describing: error).prefix(200).description])
            if let urlError = error as? URLError,
               let rotation = Self.restHealth.recordFailure(
                   generation: generation,
                   code: urlError.code,
                   startedAt: startedAt,
                   at: Date().timeIntervalSince1970,
                   critical: critical
               ) {
                Self.applyRestRotation(rotation)
            }
            throw error
        }
    }

    func get<T: Decodable & Sendable>(_ path: String, as: T.Type = T.self, timeout: TimeInterval = 60, critical: Bool = false) async throws -> T {
        let (data, response) = try await load(request(path, timeout: timeout), critical: critical)
        try Self.check(data, response)
        do {
            return try await Self.decode(T.self, from: data)
        } catch let error as DecodingError {
            Self.reportDecode(error, path: path, data: data, response: response)
            throw error
        }
    }

    /// A body that would not decode: which request, which key and what came back, since
    /// "The data couldn't be read because it isn't in the correct format" alone says nothing.
    nonisolated static func reportDecode(_ error: DecodingError, path: String, data: Data, response: URLResponse) {
        var key = "", why = ""
        switch error {
        case .typeMismatch(_, let c), .valueNotFound(_, let c), .dataCorrupted(let c):
            key = c.codingPath.map { $0.intValue.map(String.init) ?? $0.stringValue }.joined(separator: ".")
            why = c.debugDescription
        case .keyNotFound(let k, let c):
            key = (c.codingPath + [k]).map { $0.intValue.map(String.init) ?? $0.stringValue }.joined(separator: ".")
            why = c.debugDescription
        @unknown default:
            why = String(describing: error)
        }
        let http = response as? HTTPURLResponse
        let row: [String: Any] = [
            "path": String(path.prefix(160)), "key": key, "why": String(why.prefix(300)),
            "status": http?.statusCode ?? 0, "type": http?.value(forHTTPHeaderField: "Content-Type") ?? "",
            "bytes": data.count, "head": String(decoding: data.prefix(200), as: UTF8.self),
        ]
        Telemetry.log("decode_error", row)
    }

    enum ConditionalDataResult: Sendable {
        case notModified(etag: String?)
        case data(Data, mime: String?, etag: String?)
    }

    func data(_ path: String, timeout: TimeInterval = 60) async throws -> Data {
        let (data, response) = try await load(request(path, timeout: timeout))
        try Self.check(data, response)
        return data
    }

    /// Fetches raw bytes with optional `If-None-Match` validation. Returns `.notModified` on HTTP 304,
    /// or `.data` with response `Content-Type` and `ETag` on HTTP 200 (also works cleanly when an older
    /// server ignores `If-None-Match` and replies with 200).
    func conditionalData(_ path: String, ifNoneMatch: String? = nil, timeout: TimeInterval = 60) async throws -> ConditionalDataResult {
        var req = try request(path, timeout: timeout)
        if let ifNoneMatch, !ifNoneMatch.isEmpty {
            req.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match")
        }
        let (data, response) = try await load(req)
        if let http = response as? HTTPURLResponse {
            let rawETag = http.value(forHTTPHeaderField: "ETag")?.trimmingCharacters(in: .whitespacesAndNewlines)
            let etag = (rawETag?.isEmpty == false) ? rawETag : nil
            if http.statusCode == 304 {
                return .notModified(etag: etag)
            }
            try Self.check(data, response)
            let rawMime = http.value(forHTTPHeaderField: "Content-Type")?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let mime = (rawMime?.isEmpty == false) ? rawMime : nil
            return .data(data, mime: mime, etag: etag)
        }
        try Self.check(data, response)
        return .data(data, mime: nil, etag: nil)
    }

    @discardableResult
    func post(_ path: String, _ body: [String: Any] = [:], timeout: TimeInterval = 60, headers: [String: String] = [:]) async throws -> Data {
        let payload = try JSONSerialization.data(withJSONObject: body)
        return try await postRaw(path, body: payload, timeout: timeout, headers: headers)
    }

    @discardableResult
    func postRaw(_ path: String, body: Data, timeout: TimeInterval = 60, headers: [String: String] = [:]) async throws -> Data {
        var req = try request(path, method: "POST", body: body, timeout: timeout)
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        let (data, response) = try await load(req)
        try Self.check(data, response)
        return data
    }

    @discardableResult
    func put(_ path: String, _ body: [String: Any], timeout: TimeInterval = 60) async throws -> Data {
        let payload = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await load(request(path, method: "PUT", body: payload, timeout: timeout))
        try Self.check(data, response)
        return data
    }

    @discardableResult
    func putEncodable<T: Encodable>(_ path: String, _ body: T, timeout: TimeInterval = 30) async throws -> Data {
        let payload = try JSONEncoder().encode(body)
        let (data, response) = try await load(request(path, method: "PUT", body: payload, timeout: timeout))
        try Self.check(data, response)
        return data
    }

    @discardableResult
    func delete(_ path: String, timeout: TimeInterval = 30) async throws -> Data {
        let (data, response) = try await load(request(path, method: "DELETE", timeout: timeout))
        try Self.check(data, response)
        return data
    }

    private static func encode(_ attachments: [Attachment]) -> [[String: String]] {
        attachments.map { ["name": $0.name, "mime": $0.mime, "data": $0.data.base64EncodedString()] }
    }

    // MARK: Calls

    func sessions(previous: SessionList?) async throws -> SessionList {
        let version = previous?.directoryVersion ?? "new"
        let known = version.count == 64 && version.allSatisfy(\.isHexDigit) ? version : "new"
        var list: SessionList = try await get("/v1/sessions?v=2&directory=\(known)", timeout: 30, critical: true)
        try list.resolveDirectory(from: previous)
        return list
    }

    func snapshot<T: Decodable & Sendable>(_ path: String, tag: String?, cached: T?, timeout: TimeInterval) async throws -> (T, String?) {
        switch try await conditionalData(path, ifNoneMatch: cached == nil ? nil : tag, timeout: timeout) {
        case .notModified(let newTag):
            guard let cached else { throw URLError(.badServerResponse) }
            return (cached, newTag ?? tag)
        case .data(let data, _, let newTag):
            return (try await Self.decode(T.self, from: data), newTag)
        }
    }

    func searchSessions(_ query: String, limit: Int = 20, bodiesOnly: Bool = false) async throws -> [SearchHit] {
        struct R: Decodable, Sendable { var hits: [SearchHit] }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?")
        let encoded = query.addingPercentEncoding(withAllowedCharacters: allowed) ?? query
        let scope = bodiesOnly ? "body" : "chat"
        return try await get("/v1/search?q=\(encoded)&limit=\(limit)&source=\(scope)", as: R.self, timeout: 15).hits
    }

    func detail(
        _ id: String,
        limit: Int? = 80,
        before: String? = nil,
        timeout: TimeInterval = DetailLoadPolicy.warmTimeout,
        critical: Bool = true
    ) async throws -> DetailResponse {
        var params: [String] = []
        if let limit { params.append("limit=\(limit)") }
        if let before, !before.isEmpty {
            let encoded = before.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? before
            params.append("before=\(encoded)")
        }
        let query = params.isEmpty ? "" : "?" + params.joined(separator: "&")
        return try await get("/v1/sessions/\(id)\(query)", timeout: timeout, critical: critical)
    }

    func peers(_ id: String) async throws -> [PeerAgent] {
        struct R: Decodable, Sendable { var peers: [PeerAgent] }
        return try await get("/v1/sessions/\(id)/peers", as: R.self, timeout: 30).peers
    }

    func overview(_ id: String, tag: String?, cached: SessionOverview?) async throws -> (SessionOverview, String?) {
        try await snapshot("/v1/sessions/\(id)/overview", tag: tag, cached: cached, timeout: 25)
    }

    func meta() async throws -> Meta { try await get("/v1/meta") }

    func item(_ session: String, _ id: String) async throws -> Item {
        struct R: Decodable, Sendable { var item: Item }
        return try await get("/v1/sessions/\(session)/items/\(id)", as: R.self).item
    }

    static var currentDeviceLabel: String {
        #if os(macOS)
        return "Mac"
        #else
        return (Idiom.current == .pad) ? "iPad" : "iPhone"
        #endif
    }

    struct SendResult: Decodable, Sendable {
        var item: Item?
        var recycledTo: String?
        var agent: String?
        var session: SessionSummary?
    }

    private struct MinimalSendResult: Decodable, Sendable {
        var recycledTo: String?
        var agent: String?
    }

    /// Returns the message as the runner holds it: queued behind the running turn, handed to the agent,
    /// or redirected into a freshly recycled conversation (`recycledTo`) after a long cold gap.
    /// `invert`: the other of steer and queue than the Message While Working setting (⌘⏎).
    func send(
        _ id: String,
        text: String,
        attachments: [Attachment],
        invert: Bool = false,
        clientMsgID: String? = nil
    ) async throws -> SendResult {
        var body: [String: Any] = ["text": text, "device": Self.currentDeviceLabel]
        if invert { body["invert"] = true }
        if !attachments.isEmpty { body["attachments"] = Self.encode(attachments) }
        if let clientMsgID, !clientMsgID.isEmpty { body["client_msg_id"] = clientMsgID }
        let data = try await post("/v1/sessions/\(id)/messages", body, timeout: 300, headers: ["X-Agentix-Recycle": "1"])
        do {
            return try await Self.decode(SendResult.self, from: data)
        } catch let error as DecodingError {
            Self.reportDecode(error, path: "POST /v1/sessions/\(id)/messages", data: data, response: URLResponse())
            if let fallback = try? await Self.decode(MinimalSendResult.self, from: data) {
                return SendResult(recycledTo: fallback.recycledTo, agent: fallback.agent)
            }
            return SendResult()
        } catch {
            return SendResult()
        }
    }

    /// Manually recycles an idle agent's conversation into a fresh lean session seeded with handoff context.
    func recycle(_ id: String, text: String? = nil, clientMsgID: String? = nil) async throws -> SendResult {
        var body: [String: Any] = ["device": Self.currentDeviceLabel]
        if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["text"] = text
        }
        if let clientMsgID, !clientMsgID.isEmpty { body["client_msg_id"] = clientMsgID }
        let data = try await post("/v1/sessions/\(id)/recycle", body, timeout: 300)
        do {
            return try await Self.decode(SendResult.self, from: data)
        } catch let error as DecodingError {
            Self.reportDecode(error, path: "POST /v1/sessions/\(id)/recycle", data: data, response: URLResponse())
            if let fallback = try? await Self.decode(MinimalSendResult.self, from: data) {
                return SendResult(recycledTo: fallback.recycledTo, agent: fallback.agent)
            }
            return SendResult()
        }
    }

    struct KillCleared: Decodable, Sendable {
        var subs: Int?
        var later: Int?
        var inbox: Int?
    }

    struct KillResponse: Decodable, Sendable {
        var ok: Bool?
        var cleared: KillCleared?
        var unpinned: Bool?
    }

    func cancel(_ id: String) async throws { try await post("/v1/sessions/\(id)/cancel") }

    @discardableResult
    func unarchive(_ id: String) async throws {
        _ = try await post("/v1/sessions/\(id)/archive", ["archived": false])
    }

    func kill(_ id: String, unpin: Bool = false) async throws -> KillResponse {
        let data = try await post("/v1/sessions/\(id)/kill", unpin ? ["unpin": true] : [:])
        return try await Self.decode(KillResponse.self, from: data)
    }

    func setModel(_ id: String, model: String) async throws {
        try await post("/v1/sessions/\(id)/model", ["model": model], timeout: 200)
    }

    private struct EngineSwitch: Decodable, Sendable { var moved: Bool? }

    /// Another account or engine for a conversation (swarmd's board for an agent). True when it moved to a new
    /// conversation (another engine family).
    func setEngine(_ id: String, engine: String, model: String) async throws -> Bool {
        let data = try await post("/v1/sessions/\(id)/engine", ["engine": engine, "model": model], timeout: 200)
        return (try? await Self.decode(EngineSwitch.self, from: data))?.moved ?? false
    }

    func organize(_ id: String, _ change: [String: Any]) async throws {
        try await post("/v1/sessions/\(id)/organize", change)
    }

    func pinByCreator(_ id: String) async throws -> SidebarFolds.Placement {
        let data = try await post("/v1/sessions/\(id)/organize", ["pin_default": true])
        return try await Self.decode(SidebarFolds.Placement.self, from: data)
    }

    func reorderPins(host: String, order: [String]) async throws {
        try await post("/v1/pins/reorder", ["host": host, "order": order])
    }

    func answer(_ requestID: String, payload: Data) async throws {
        try await postRaw("/v1/requests/\(requestID)", body: payload)
    }

    func markUnread(_ sessionID: String) async throws {
        try await post("/v1/sessions/\(sessionID)/unread", [:], timeout: 20)
    }

    func markRead(_ sessionID: String, deviceID: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let deviceID, !deviceID.isEmpty { body["device_id"] = deviceID }
        try await post("/v1/sessions/\(sessionID)/read", body, timeout: 20)
    }

    func updatePresence(deviceID: String, activeSession: String?, active: Bool) async throws {
        var body: [String: Any] = [
            "device_id": deviceID,
            "active": active,
        ]
        body["active_session"] = activeSession ?? NSNull()
        try await post("/v1/presence", body, timeout: 15)
    }

    func registerPushDevice(deviceID: String, token: String, platform: String, env: String) async throws {
        try await post("/v1/devices/push", [
            "device_id": deviceID,
            "token": token,
            "platform": platform,
            "env": env,
        ], timeout: 20)
    }

    func unregisterPushDevice(deviceID: String) async throws {
        let encoded = deviceID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceID
        try await delete("/v1/devices/push/\(encoded)", timeout: 20)
    }

    // MARK: Stateless background HTTP (for lock-screen / background notification actions)

    private static func postBackground(_ path: String, _ body: [String: Any], timeout: TimeInterval = 25) async throws {
        let payload = try JSONSerialization.data(withJSONObject: body)
        let req = try configured.request(path, method: "POST", body: payload, timeout: timeout)
        let (data, response) = try await backgroundSession.data(for: req)
        try check(data, response)
    }

    static func sendBackgroundMessage(
        _ sessionID: String,
        text: String,
        clientMsgID: String = UUID().uuidString.lowercased()
    ) async throws {
        let device = Self.currentDeviceLabel
        try await postBackground(
            "/v1/sessions/\(sessionID)/messages",
            ["text": text, "device": device, "client_msg_id": clientMsgID],
            timeout: 25
        )
    }

    static func markBackgroundRead(_ sessionID: String, deviceID: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let deviceID, !deviceID.isEmpty { body["device_id"] = deviceID }
        try await postBackground("/v1/sessions/\(sessionID)/read", body, timeout: 15)
    }

    static func updateBackgroundPresence(deviceID: String, activeSession: String?, active: Bool) async throws {
        var body: [String: Any] = [
            "device_id": deviceID,
            "active": active,
        ]
        body["active_session"] = activeSession ?? NSNull()
        try await postBackground("/v1/presence", body, timeout: 12)
    }

    static func registerBackgroundPushDevice(deviceID: String, token: String, platform: String, env: String) async throws {
        try await postBackground("/v1/devices/push", [
            "device_id": deviceID,
            "token": token,
            "platform": platform,
            "env": env,
        ], timeout: 20)
    }

    /// Submits a free-text notification reply to a pending `ask_question` / elicitation request.
    /// Fetches the current question schema when available to target the exact `other` / `key` field.
    static func answerBackgroundQuestion(
        _ requestID: String,
        sessionID: String?,
        text: String,
        answerKey: String? = nil
    ) async throws {
        let scope = serverScope
        var body: [String: Any]
        if let answerKey, !answerKey.isEmpty {
            body = ["answers": [answerKey: text]]
        } else if let sessionID, !sessionID.isEmpty,
                  let question = await fetchBackgroundQuestion(sessionID: sessionID),
                  question.id == requestID {
            body = buildQuestionPayload(question: question, text: text)
        } else {
            body = ["answers": ["q1_other": text, "q1": text]]
        }
        guard scope == serverScope else { throw CancellationError() }
        try Task.checkCancellation()
        try await postBackground("/v1/requests/\(requestID)", body, timeout: 20)
    }

    private static func fetchBackgroundQuestion(sessionID: String) async -> Question? {
        guard let req = try? configured.request(
            "/v1/sessions/\(sessionID)?slim=1&limit=1",
            method: "GET",
            timeout: 8
        ) else { return nil }
        guard let (data, response) = try? await backgroundSession.data(for: req),
              (try? check(data, response)) != nil,
              let decoded = try? makeDecoder().decode(DetailResponse.self, from: data) else {
            return nil
        }
        return decoded.detail.state.question
    }

    nonisolated private static func buildQuestionPayload(question: Question, text: String) -> [String: Any] {
        let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let qs = question.questions, let first = qs.first {
            if let matched = first.options.first(where: {
                ($0.id?.lowercased() == lower) || ($0.name?.lowercased() == lower)
            }), let value = matched.id ?? matched.name {
                let answerValue: Any = (first.multi == true) ? [value] : value
                return ["answers": [first.key: answerValue]]
            }
            if let other = first.other, !other.isEmpty {
                return ["answers": [other: text]]
            }
            return ["answers": [first.key: text]]
        }
        if !question.options.isEmpty {
            if let matched = question.options.first(where: {
                ($0.id?.lowercased() == lower) || ($0.name?.lowercased() == lower)
            }), let value = matched.id ?? matched.name {
                return ["option": value]
            }
            return ["option": text]
        }
        return ["answers": ["q1_other": text, "q1": text]]
    }

    func turn(_ id: String, step: Int) async throws -> TurnStats {
        try await get("/v1/sessions/\(id)/turn?step=\(step)", timeout: 90)
    }

    func info(_ id: String) async throws -> SessionInfo { try await get("/v1/sessions/\(id)/info", timeout: 200) }

    func usage() async throws -> Usage { try await get("/v1/usage") }

    func config() async throws -> AgyConfig { try await get("/v1/settings") }

    func setConfig(_ key: String, _ value: Any) async throws -> AgyConfig {
        let data = try await post("/v1/settings", [key: value])
        return try await Self.decode(AgyConfig.self, from: data)
    }

    func setSandbox(_ choice: String) async throws -> AgyConfig {
        let data = try await post("/v1/settings", ["sandbox": choice], timeout: 20)
        return try await Self.decode(AgyConfig.self, from: data)
    }

    func resetEgressGuard() async throws -> AgyConfig {
        let data = try await post("/v1/settings", ["resetEgressGuard": true], timeout: 20)
        return try await Self.decode(AgyConfig.self, from: data)
    }

    func policies() async throws -> SettingsPoliciesEnvelope {
        let raw = try await data("/v1/configs/policies", timeout: 15)
        return try JSONDecoder().decode(SettingsPoliciesEnvelope.self, from: raw)
    }

    func savePolicies(version: Int, body: SettingsPolicies) async throws -> SettingsPoliciesEnvelope {
        let payload = SettingsPoliciesUpdatePayload(version: version, body: body)
        let raw = try await putEncodable("/v1/configs/policies", payload, timeout: 20)
        return try JSONDecoder().decode(SettingsPoliciesEnvelope.self, from: raw)
    }

    func setPrefs(_ prefs: [String: Any]) async throws {
        try await post("/v1/prefs", prefs, timeout: 15)
    }

    /// Reads the deduplicated list of global & engine instruction rules from `/v1/instructions`.
    func instructionsList() async throws -> InstructionsListResponse {
        try await get("/v1/instructions", timeout: 20)
    }

    /// Reads one instruction rule's latest content from `/v1/instructions?target=<key>`.
    func instruction(target: String) async throws -> InstructionRuleItem {
        try await get(Self.instructionsPath(target: target), timeout: 20)
    }

    /// Saves updated text to an editable instruction rule via `POST /v1/instructions?target=<key>`.
    func saveInstruction(target: String, text: String) async throws -> InstructionRuleItem {
        let data = try await post(Self.instructionsPath(target: target), ["target": target, "text": text], timeout: 20)
        return try await Self.decode(InstructionRuleItem.self, from: data)
    }

    private static func instructionsPath(target: String) -> String {
        var comps = URLComponents()
        comps.path = "/v1/instructions"
        comps.queryItems = [URLQueryItem(name: "target", value: target)]
        return comps.string ?? "/v1/instructions"
    }

    private static func encodeRelPath(_ relPath: String) -> String {
        relPath
            .split(separator: "/", omittingEmptySubsequences: false)
            .map { String($0).addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0) }
            .joined(separator: "/")
    }

    func artifacts(_ sessionID: String) async throws -> [ArtifactSummary] {
        try await get("/v1/sessions/\(sessionID)/artifacts", as: ArtifactListResponse.self).artifacts
    }

    func artifact(_ sessionID: String, relPath: String) async throws -> ArtifactDetailResponse {
        let encoded = Self.encodeRelPath(relPath)
        return try await get("/v1/sessions/\(sessionID)/artifacts/\(encoded)", as: ArtifactDetailResponse.self)
    }

    /// The machine a conversation runs on: known from any answer about it, else asked of swarmd with the lightest
    /// read (a link tapped in a chat whose first page has not come yet, or opened at launch).
    func resolveMachine(of id: String?) async -> String? {
        guard let id, !id.isEmpty else { return nil }
        if let machine = Self.machine(of: id) { return machine }
        guard let req = try? request("/v1/sessions/\(id)?slim=1&limit=1", timeout: 15) else { return nil }
        _ = try? await load(req)
        return Self.machine(of: id)
    }

    /// The machine that has a linked file: swarmd asks each machine in turn and names the one that answered.
    func fileMachine(_ path: String) async -> String? {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=#?")
        let q = path.addingPercentEncoding(withAllowedCharacters: allowed) ?? path
        guard let req = try? request("/v1/file?path=\(q)", timeout: 20),
              let (_, response) = try? await load(req) else { return nil }
        return (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Agentix-Machine")
    }

    /// A file or directory on whichever machine has it (swarmd asks each, with local attachment fallback for `~/artifacts/`).
    func localFile(_ path: String, machine: String? = nil, offset: Int = 0, limit: Int? = nil, tail: Bool = false) async throws -> LocalFile {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=#?")
        let q = path.addingPercentEncoding(withAllowedCharacters: allowed) ?? path
        let on = machine.flatMap { $0.addingPercentEncoding(withAllowedCharacters: allowed) }.map { "&machine=\($0)" } ?? ""
        var extra = ""
        if offset > 0 { extra += "&offset=\(offset)" }
        if let limit, limit > 0 { extra += "&limit=\(limit)" }
        if tail { extra += "&tail=1" }
        return try await get("/v1/file?path=\(q)\(on)\(extra)", as: LocalFile.self)
    }

    /// Read-only listing or single-member extraction for `.zip` / `.tar` archives.
    func archiveInfo(_ path: String, machine: String? = nil, member: String? = nil) async throws -> ArchiveResponse {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=#?")
        let q = path.addingPercentEncoding(withAllowedCharacters: allowed) ?? path
        let on = machine.flatMap { $0.addingPercentEncoding(withAllowedCharacters: allowed) }.map { "&machine=\($0)" } ?? ""
        let mem = member.flatMap { $0.addingPercentEncoding(withAllowedCharacters: allowed) }.map { "&member=\($0)" } ?? ""
        return try await get("/v1/archive?path=\(q)\(on)\(mem)", as: ArchiveResponse.self)
    }

    /// Direct URL and auth headers for streaming `/v1/fs/...` resources (e.g. AVURLAsset with HTTP Range).
    func rawResourceRequest(_ rawPath: String) -> (url: URL, headers: [String: String])? {
        guard let req = try? request(rawPath), let url = req.url else { return nil }
        return (url, req.allHTTPHeaderFields ?? [:])
    }

    func artifactFeedback(_ sessionID: String, relPath: String, action: String, text: String? = nil) async throws -> ArtifactFeedbackResponse {
        let encoded = Self.encodeRelPath(relPath)
        var body: [String: Any] = ["action": action]
        if let text, !text.isEmpty { body["text"] = text }
        let data = try await post("/v1/sessions/\(sessionID)/artifacts/\(encoded)/feedback", body, timeout: 120)
        return try await Self.decode(ArtifactFeedbackResponse.self, from: data)
    }

    /// The live event stream on its own URLSession and background decoding task.
    /// Yields batches via `EventBatchQueue`: single live events arrive with zero delay while replay
    /// bursts coalesce into one batch per MainActor turn.
    func events(since: Int, boot: String, resume: Bool = false) -> EventBatchStream<ServerEvent> {
        let queue = EventBatchQueue<ServerEvent>()
        let req: URLRequest
        do {
            #if os(macOS)
            let local = "&notifications=mac"
            #else
            let local = ""
            #endif
            req = try request("/v1/events?since=\(since)&boot=\(boot)" + (resume ? "&resume=1" : "") + local, timeout: 45)
        } catch {
            queue.finish(throwing: error)
            return EventBatchStream(queue: queue)
        }
        let session = Self.sseSession
        let route = self.route
        let scope = self.scope
        let task = Task.detached(priority: .utility) { [weak queue] in
            let decoder = Self.makeDecoder()
            let start = Date()
            var last = start
            var maxGap = 0.0
            var events = 0
            var connected = false
            let timing = NetworkTiming(req, route: route)
            var received: URLResponse?
            func finish(_ how: String, _ error: Error?) {
                var data: [String: Any] = ["route": route.rawValue, "ended": how, "events": events, "connected": connected,
                                           "max_gap_ms": (maxGap * 1000).rounded()]
                data["code"] = (error as? URLError)?.code.rawValue
                data["status"] = (received as? HTTPURLResponse)?.statusCode
                if let timing {
                    Telemetry.log("network", scope: scope, ms: Date().timeIntervalSince(start) * 1000, timing.fields(response: received, error: error))
                }
                Telemetry.log("sse_end", scope: scope, ms: Date().timeIntervalSince(start) * 1000, data)
            }
            do {
                let (bytes, response) = try await session.bytes(for: req, delegate: timing)
                received = response
                if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                    throw APIError.status(http.statusCode, "")
                }
                let topic = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Agentix-APNs")
                queue?.push(ServerEvent(type: "notification_mode", id: topic))
                connected = true
                var connection = NetworkTiming.headers(response)
                connection["route"] = route.rawValue
                Telemetry.log("sse_connect", scope: scope, ms: Date().timeIntervalSince(start) * 1000, connection)
                last = Date()
                // A downgraded Hub still sends keepalives even without the replay marker.
                var awaitingReplay = resume
                var eventName: String?
                for try await line in bytes.lines {
                    guard let queue else {
                        finish("cancelled", nil)
                        return
                    }
                    let gap = Date().timeIntervalSince(last)
                    last = Date()
                    maxGap = max(maxGap, gap)
                    // the runner pings every 15 s: a longer silence means the link held the bytes back.
                    if gap > 25 { Telemetry.log("sse_stall", scope: scope, ms: gap * 1000, ["route": route.rawValue]) }
                    if awaitingReplay && (line == ": caught-up" || line == ": ping") {
                        awaitingReplay = false
                        queue.push(ServerEvent(type: "caught_up"))
                        continue
                    }
                    if line.isEmpty {
                        eventName = nil
                        continue
                    }
                    if line.hasPrefix("event:") {
                        eventName = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        continue
                    }
                    guard line.hasPrefix("data:") else { continue }
                    let json = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                    if var event = try? decoder.decode(ServerEvent.self, from: Data(json.utf8)) {
                        if event.type == nil || event.type?.isEmpty == true {
                            event.type = eventName
                        }
                        eventName = nil
                        events += 1
                        Trace.log("sse", ["type": event.type ?? "", "seq": event.seq ?? -1, "session": event.session ?? "",
                                          "upsert": event.upsert?.count ?? 0, "remove": event.remove?.count ?? 0,
                                          "working": event.state.map { $0.working } ?? NSNull(),
                                          "peers": event.peers?.map { "\($0.name):\($0.state)" } ?? []])
                        queue.push(event)
                    }
                }
                finish("closed", nil)
                queue?.finish()
            } catch {
                finish(error is CancellationError || Task.isCancelled ? "cancelled" : "error", error)
                queue?.finish(throwing: error)
            }
        }
        queue.setOnCancel { task.cancel() }
        return EventBatchStream(queue: queue)
    }

    // MARK: Voice (the device streams to Volcengine itself, see `VolcStream`)

    struct ASRUtterance: Decodable, Sendable {
        var text: String
        var definite: Bool?
    }

    private func rawRequest(_ path: String, method: String, body: Data? = nil, contentType: String? = nil, timeout: TimeInterval = 30) throws -> URLRequest {
        let trimmed = base.hasSuffix("/") ? String(base.dropLast()) : base
        guard let url = URL(string: trimmed + path) else { throw APIError.badURL }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            req.httpBody = body
            if let contentType {
                req.setValue(contentType, forHTTPHeaderField: "Content-Type")
            }
        }
        return req
    }

    /// What the device needs to stream to Volcengine itself (see `DirectASRConfig`), as the runner's JSON.
    func asrDirect(sessionId: String?, device: Bool, context: Bool) async throws -> Data {
        var query = URLComponents()
        query.queryItems = [
            URLQueryItem(name: "device", value: device ? "1" : "0"),
            URLQueryItem(name: "context", value: context ? "1" : "0"),
        ]
        if context, let sessionId { query.queryItems?.append(URLQueryItem(name: "session_id", value: sessionId)) }
        return try await data("/v1/asr/direct?" + (query.percentEncodedQuery ?? ""), timeout: 5)
    }

    func voiceRecordingDirectory() async throws -> String? {
        let data = try await asrDirect(sessionId: nil, device: true, context: false)
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any])?["recording_dir"] as? String
    }

    /// Send Audio as Attachment: the recording (16 kHz mono Int16 PCM) kept on the runner as `<name>.wav` in the
    /// `recording_dir` that `asrDirect` named.
    func asrSaveRecording(name: String, pcm: Data) async throws {
        let req = try rawRequest("/v1/asr/recordings/\(name)", method: "POST", body: pcm,
                                 contentType: "application/octet-stream", timeout: 30 + Double(pcm.count) / 32_000)
        let (session, _) = Self.currentRestSession()
        let (data, response) = try await session.data(for: req)
        try Self.check(data, response)
    }

    // MARK: Onboarding

    func onboardingStatus() async throws -> OnboardingStatusResponse {
        let req = try request("/v1/onboarding", timeout: 10)
        let (data, response) = try await load(req)
        try Self.check(data, response)
        return try await Self.decode(OnboardingStatusResponse.self, from: data)
    }

    func startOnboarding(_ payload: OnboardingStartRequest) async throws -> OnboardingStartResponse {
        let body = try JSONEncoder().encode(payload)
        let req = try request("/v1/onboarding/start", method: "POST", body: body, timeout: 30)
        let (data, response) = try await load(req, critical: true)
        try Self.check(data, response)
        return try await Self.decode(OnboardingStartResponse.self, from: data)
    }

    /// Probes an arbitrary candidate Hub address + token before committing it to UserDefaults.
    static func probeOnboarding(base: String, token: String) async throws -> OnboardingStatusResponse {
        let req = try makeRequest(base: base, token: token, "/v1/onboarding", method: "GET", body: nil, timeout: 8)
        let (session, _) = currentRestSession()
        let (data, response) = try await session.data(for: req)
        try check(data, response)
        return try await decode(OnboardingStatusResponse.self, from: data)
    }

    /// Lightweight unauthenticated `/health` check that works even inside the macOS App Sandbox.
    static func probeLocalHealth(base: String = "http://127.0.0.1:41100") async -> Bool {
        guard let req = try? makeRequest(base: base, token: "", "/health", method: "GET", body: nil, timeout: 2) else {
            return false
        }
        let (session, _) = currentRestSession()
        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode),
              let text = String(data: data, encoding: .utf8) else { return false }
        return text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("agentix")
    }
}

struct LocalHubCandidate: Equatable, Sendable {
    let base: String
    let token: String
}

#if os(macOS)
/// Detects a local single-host Agentix Hub started via `./agentix up` on this Mac.
enum LocalHubDetector {
    static func detect() -> LocalHubCandidate? {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let hubURL = home.appendingPathComponent(".config/agentix/hub")
        let tokenURL = home.appendingPathComponent(".agentix/hub/token")
        guard let rawBase = try? String(contentsOf: hubURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines),
              let rawToken = try? String(contentsOf: tokenURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !rawBase.isEmpty, !rawToken.isEmpty,
              HubEndpoints.valid(rawBase, alternate: false) else { return nil }
        return LocalHubCandidate(base: rawBase, token: rawToken)
    }
}
#endif
