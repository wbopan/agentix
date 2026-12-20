import AgentixCore
import Foundation
import Network
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Everything the app shows, kept current from swarmd and the runner's event stream.
@MainActor
@Observable
final class AppModel {
    /// Visible error for a failed optimistic sidebar/session action (rolled back locally).
    struct ActionError: Equatable, Sendable {
        let title: String
        let message: String
    }

    /// The settings sheet on iPhone and iPad (the Mac opens its Settings window instead).
    var showSettings = false
    /// The bug report being written (`BugReport`), shown as a sheet over the window.
    var bugDraft: BugDraft?
    /// Shown as an alert when an optimistic sidebar or session mutation fails and rolls back.
    var actionError: ActionError?
    /// Local optimistic read watermarks so unread dots vanish instantly before the `/read` round-trip.
    private var optimisticReadAt: [String: Double] = [:]
    @ObservationIgnored private var lastReadPostedAt: [String: Date] = [:]
    /// Pending and recently committed optimistic mutations with version stamps to block stale-snapshot snapback.
    @ObservationIgnored var optimistic = OptimisticStore()
    /// Latest server-confirmed pinned list before optimistic projection, used as the rollback baseline.
    @ObservationIgnored var serverSessions: [SessionSummary] = []

    // MARK: Flat 2-level Pin Tree (single source of truth from swarmd)

    /// All pinned sessions (`pin == "toplevel"` and `pin == "<host_agent_name>"`).
    var sessions: [SessionSummary] = [] {
        didSet { indexSessions(was: oldValue) }
    }
    /// Top-level pinned sessions in manual `pin_order` order.
    private(set) var topLevelPins: [SessionSummary] = []
    /// Children pinned under each top-level host session id, in manual `pin_order` order.
    private(set) var childrenByHostID: [String: [SessionSummary]] = [:]
    /// Child session id -> host session id, for O(1) parent lookup.
    private(set) var hostByChildID: [String: String] = [:]

    /// The chat list's rows by id, observed per row (`Keyed`): `summary(_:)` is read by every chat
    /// view, header and pane, and none of them should wake when another chat's row changes.
    let listed = Keyed<SessionSummary>()
    /// What `summary(_:)` answers, by id: kept apart from `details` so that a view showing a chat's
    /// title or icon is not woken by every item streamed into its transcript.
    private let summaries = Keyed<SessionSummary>()

    func refreshSummary(_ id: String) {
        let row = listed.peek(id)
        guard var s = details.peek(id)?.state.summary else {
            summaries[id] = row
            return
        }
        if let t = row?.title, !t.isEmpty { s.title = t }
        if let row {
            s.pin = row.pin
            s.pinOrder = row.pinOrder
            s.pinFolded = row.pinFolded
            s.hasSubs = row.hasSubs
        }
        summaries[id] = s
    }

    /// Resolves a board agent name (used in `pin == "<host_agent_name>"`) to its session id.
    func sessionID(forAgentName name: String) -> String? {
        if let sid = boardIDs.first(where: { $0.value == name })?.key { return sid }
        if let sid = boardLabels[name]?.session { return sid }
        if listed.peek(name) != nil { return name }
        return nil
    }

    /// Resolves a host session id to the string accepted by `pin` and `POST /v1/pins/reorder` (`host`).
    func hostKey(for sessionID: String) -> String {
        boardIDs[sessionID] ?? sessionID
    }

    /// Children pinned under `hostID` in manual `pin_order` order.
    func pinnedChildren(of hostID: String) -> [SessionSummary] {
        childrenByHostID[hostID] ?? []
    }

    func hostSessionID(of childID: String) -> String? {
        hostByChildID[childID]
    }

    func isPinned(_ id: String) -> Bool {
        if let s = listed[id] { return s.isPinned }
        if let s = details[id]?.state { return (s.pin ?? "none") != "none" }
        return false
    }

    func isPinnedTopLevel(_ id: String) -> Bool {
        if let s = listed[id] { return s.isPinnedTopLevel }
        if let s = details[id]?.state { return s.pin == "toplevel" }
        return false
    }

    func isFolded(_ hostID: String) -> Bool {
        listed[hostID]?.isFolded == true
    }

    /// Pin state string (`"none"`, `"toplevel"`, or `"<host_agent_name>"`).
    func pinState(of id: String) -> String {
        if let s = listed[id] { return s.pinValue }
        if let p = details[id]?.state.pin, !p.isEmpty { return p }
        return "none"
    }

    private func pinSort(_ a: SessionSummary, _ b: SessionSummary) -> Bool {
        let oa = a.pinOrder ?? 0
        let ob = b.pinOrder ?? 0
        if oa != ob { return oa < ob }
        let na = boardIDs[a.id] ?? a.id
        let nb = boardIDs[b.id] ?? b.id
        if na != nb { return na < nb }
        return a.id < b.id
    }

    /// Rebuilds the 2-level pin tree and per-row `listed` cache, writing only when changed.
    private func indexSessions(was: [SessionSummary]) {
        let now = Set(sessions.map(\.id))
        for old in was where !now.contains(old.id) { listed[old.id] = nil }
        for s in sessions { listed[s.id] = s }

        let tops = sessions.filter(\.isPinnedTopLevel).sorted(by: pinSort)
        let topIDs = Set(tops.map(\.id))

        var nameToTopID: [String: String] = [:]
        for t in tops {
            if let agentName = boardIDs[t.id], !agentName.isEmpty { nameToTopID[agentName] = t.id }
            nameToTopID[t.id] = t.id
        }
        for (name, bl) in boardLabels {
            if let sid = bl.session, topIDs.contains(sid), nameToTopID[name] == nil {
                nameToTopID[name] = sid
            }
        }

        var kids: [String: [SessionSummary]] = [:]
        var hostMap: [String: String] = [:]
        for s in sessions {
            guard let hostName = s.pinHostName, let hostID = nameToTopID[hostName], hostID != s.id else { continue }
            kids[hostID, default: []].append(s)
            hostMap[s.id] = hostID
        }
        for hostID in kids.keys {
            kids[hostID]?.sort(by: pinSort)
        }

        if topLevelPins != tops { topLevelPins = tops }
        if childrenByHostID != kids { childrenByHostID = kids }
        if hostByChildID != hostMap { hostByChildID = hostMap }
    }

    /// Board id of each conversation that is an agent on the board, by conversation id: what agents
    /// address it by, so what Copy ID copies.
    var boardIDs: [String: String] = [:] {
        didSet {
            if boardIDs != oldValue {
                indexSessions(was: sessions)
            }
        }
    }
    /// Every board agent's display name and conversation by board id (`Mentions`), for `agentRef`.
    var boardLabels: [String: BoardLabel] = [:] {
        didSet {
            if boardLabels != oldValue {
                indexSessions(was: sessions)
            }
        }
    }
    /// The board id of each conversation an agent left behind (a move to another engine or machine), by that
    /// retired conversation's id: what an older `conversation://<id>` in a message still points at.
    var boardRetired: [String: String] = [:]

    func isInTurn(_ id: String) -> Bool {
        if details[id]?.state.working == true { return true }
        if let st = agentState(id), st == .working || st == .speaking { return true }
        return listed[id]?.working == true
    }

    // MARK: Marks

    /// The mark each conversation last showed, kept on the device so an agent draws the same mark at launch.
    @ObservationIgnored private var savedLooks: [String: [String]] =
        UserDefaults.standard.dictionary(forKey: "agentBadges") as? [String: [String]] ?? [:]

    /// An agent's mark by its conversation id. Every native view and every page that draws an agent
    /// gets the mark here (or from `looks(of:)` for peers) and nowhere else, so one agent has
    /// one mark everywhere. What nobody picked by hand is drawn from the agent's board id alone
    /// (`Looks`), so it holds through restarts and engine changes; a chat that is no agent draws
    /// from its conversation id.
    func look(of id: String) -> Look {
        if Self.isPendingNew(id) { return Look(hex: Badge.unknownInk) }
        if let s = summary(id) {
            if s.isSubagent, let parentID = details.peek(id)?.state.swarm {
                var l = look(of: parentID)
                l.hollow = true
                return l
            }
            return Looks.session(s, agent: boardIDs[id] ?? boardRetired[id])
        }
        if let p = peer(for: id) {
            let parentLook = p.parentConversation.flatMap { $0 != id ? look(of: $0) : nil }
            return Looks.peer(p, parentLook: parentLook)
        }
        if let saved = savedLooks[id], saved.count == 2 { return Look(shape: saved[0], hex: saved[1]) }
        if let agent = boardIDs[id] ?? boardRetired[id] { return Look(shape: Badge.auto(agent), hex: Look.autoColor(agent)) }
        return Look(hex: Look.autoColor(id))
    }

    func hasSavedLook(_ id: String) -> Bool { savedLooks[id]?.count == 2 }

    /// Every peer's mark in a session's peer list, by peer name.
    func looks(of peers: [PeerAgent], parentID: String? = nil) -> [String: Look] {
        let parentLook = parentID.map { look(of: $0) }
        return Looks.peers(peers, parentLook: parentLook)
    }

    // MARK: Agent references

    /// The one resolver from an @id, a board id, a conversation id or a display name to the agent,
    /// for every native surface that shows an agent named in text (previews, tool rows, subtitles).
    /// Pass `byLabel: false` when resolving `@id` mentions so a coincidental display name cannot
    /// hijack an unrelated agent.
    nonisolated static let configuredUserID: String = {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "AgentixUserID") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return raw.isEmpty ? "user" : raw
    }()

    nonisolated static let configuredUserName: String = {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "AgentixUserName") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "User" : raw
    }()

    nonisolated static let configuredLang: String = {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "AgentixLang") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return raw == "zh" ? "zh" : "en"
    }()

    func agentRef(_ token: String, byLabel: Bool = true) -> AgentRef {
        let id = token.hasPrefix("@") ? String(token.dropFirst()) : token
        let lowered = id.lowercased()
        if lowered == Self.configuredUserID || lowered == "user" {
            return AgentRef(id: Self.configuredUserID, name: Self.configuredUserName, conversation: nil,
                            look: Look(shape: "people", hex: "#215B8B"), known: true)
        }
        var conv: String?
        var board = id
        if let name = boardIDs[id] { conv = id; board = name }
        else if let c = boardIDs.first(where: { $0.value == id })?.key { conv = c }
        else if let name = boardRetired[id] { board = name }
        else if byLabel, let a = boardLabels.first(where: { $0.value.label == id }) { board = a.key; conv = a.value.session }
        if conv == nil, let s = boardLabels[board]?.session { conv = s }
        let label = conv.flatMap { peer(for: $0)?.label } ?? boardLabels[board]?.label
            ?? conv.flatMap { summary($0) }.map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 }
        guard let conv else {
            if let label { return AgentRef(id: board, name: label, conversation: nil, look: Look(hex: Badge.unknownInk), known: true) }
            return AgentRef(id: id, name: id, conversation: nil, look: Look(hex: Badge.unknownInk), known: false)
        }
        return AgentRef(id: board, name: label ?? board, conversation: conv, look: look(of: conv), known: true)
    }

    /// An @id, bare or alone in backticks (agents write `@id`); the backticks go with it.
    private static let agentIDPattern = try! NSRegularExpression(
        pattern: #"(?<![A-Za-z0-9_@./&#-])(`?)@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)\1"#)

    /// `text` split around the @ids of agents the app knows (`all`: every @id, as where the text is
    /// known to name agents, a board tool's target).
    func agentRuns(_ text: String, all: Bool = false) -> [(text: String, agent: AgentRef?)] {
        let ns = text as NSString
        var out: [(String, AgentRef?)] = []
        var last = 0
        for m in Self.agentIDPattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let ref = agentRef(ns.substring(with: m.range(at: 2)), byLabel: false)
            guard ref.known || all else { continue }
            if m.range.location > last { out.append((ns.substring(with: NSRange(location: last, length: m.range.location - last)), nil)) }
            out.append(("", ref))
            last = m.range.location + m.range.length
        }
        if last < ns.length { out.append((ns.substring(from: last), nil)) }
        return out
    }

    /// `text` with every agent's @id as its name, for a surface that only takes a string.
    func agentNames(_ text: String, all: Bool = false) -> String {
        agentRuns(text, all: all).map { $0.agent?.name ?? $0.text }.joined()
    }

    func setBoardLabels(_ rows: [String: BoardLabel]) {
        if boardLabels != rows { boardLabels = rows }
    }

    func setBoardRetired(_ rows: [String: String]) {
        if boardRetired != rows { boardRetired = rows }
    }

    func rememberLooks(for peers: [PeerAgent], parentID: String) {
        guard !peers.isEmpty else { return }
        let looks = looks(of: peers, parentID: parentID)
        var changed = false
        for p in peers where !p.isSubagent {
            guard let conv = p.session, let look = looks[p.name] else { continue }
            let saved = [look.shape, look.hex]
            if savedLooks[conv] != saved { savedLooks[conv] = saved; changed = true }
        }
        if changed { UserDefaults.standard.set(savedLooks, forKey: "agentBadges") }
    }

    // MARK: Unread & Badge (strictly notifiable = pinned && not under folded host)

    /// RFC 1.2 notification eligibility:
    /// - `pin == "toplevel"` is always notifiable (folding hides children, never mutes the host), OR
    /// - `pin == "<host>"` where host is `toplevel` and `host.pin_folded == false`.
    /// Unpinned (`none`) and children under a folded host never notify and never count toward badge.
    func isNotifiable(_ s: SessionSummary) -> Bool {
        if s.isPinnedTopLevel { return true }
        guard let hostID = hostByChildID[s.id], let host = listed.peek(hostID) else { return false }
        return host.isPinnedTopLevel && !host.isFolded
    }

    func isUnread(_ s: SessionSummary) -> Bool {
        guard isNotifiable(s) else { return false }
        return (s.unreadAt ?? 0) > max(s.readAt ?? 0, optimisticReadAt[s.id] ?? 0)
    }

    var notifiableUnreadCount: Int {
        sessions.reduce(0) { $0 + (isUnread($1) ? 1 : 0) }
    }

    func syncBadge(force: Bool = false) {
        guard loadedOnce else { return }
        NotificationManager.shared.updateBadge(notifiableUnreadCount, force: force)
    }

    func markRead(_ id: String, force: Bool = false) {
        guard !id.isEmpty, !Self.isPendingNew(id) else { return }
        let idx = sessions.firstIndex(where: { $0.id == id })
        let existing = idx.map { sessions[$0] } ?? details[id]?.state.summary
        let wasUnread = existing.map { ( $0.unreadAt ?? 0 ) > max($0.readAt ?? 0, optimisticReadAt[id] ?? 0) } ?? false
        guard force || wasUnread else { return }

        let now = Date().timeIntervalSince1970
        let markTime = max(now, existing?.unreadAt ?? 0, existing?.effectiveSortAt ?? 0)
        optimisticReadAt[id] = max(optimisticReadAt[id] ?? 0, markTime)

        if let idx {
            sessions[idx].readAt = max(sessions[idx].readAt ?? 0, markTime)
        }
        if let detail = details[id] {
            details[id]?.state.readAt = max(detail.state.readAt ?? 0, markTime)
        }

        syncBadge(force: true)
        NotificationManager.shared.clearDelivered(sessionID: id)

        let lastPosted = lastReadPostedAt[id] ?? .distantPast
        if force || wasUnread || Date().timeIntervalSince(lastPosted) >= 1.0 {
            lastReadPostedAt[id] = Date()
            let deviceID = NotificationManager.deviceID
            let api = self.api
            Task {
                try? await api.markRead(id, deviceID: deviceID)
            }
        }
    }

    func applyingOptimisticRead(_ s: SessionSummary) -> SessionSummary {
        var copy = s
        if let local = optimisticReadAt[s.id] {
            if let serverRead = copy.readAt, serverRead >= local {
                optimisticReadAt.removeValue(forKey: s.id)
            } else {
                copy.readAt = max(copy.readAt ?? 0, local)
            }
        }
        return copy
    }

    // MARK: Per-conversation Keyed stores

    /// Every loaded chat, by id. A view observes the chats it reads, not the others (`Keyed`).
    let details = Keyed<SessionDetail>()
    /// Interacted agents + running built-in subagents per conversation (`GET /v1/sessions/<id>/peers`).
    let peersBySession = Keyed<[PeerAgent]>()
    /// Incremented whenever `load(id, force: true)` replaces an already-loaded session detail so
    /// `ChatView` reconciles via a non-animated full snapshot instead of a mass animated patch.
    var detailSnapshotVersion: [String: Int] = [:]

    /// What every conversation's own runner last said it is doing: the single source of each agent's mark.
    @ObservationIgnored var agentStates = AgentStates()
    var agentStatesVersion = 0

    func report(_ s: SessionSummary, seq: Int?) {
        if optimistic.isArchived(s.id, now: Date().timeIntervalSince1970) { return }
        let wasWorking = agentStates.reports[s.id]?.working == true
        if agentStates.report(s, seq: seq) {
            agentStatesVersion += 1
            if wasWorking && !s.working {
                // A peer may finish without posting a message. Refresh its last work once, off the stream path.
                Mentions.invalidate()
                for id in visibleSessionIDs where peersBySession.peek(id)?.contains(where: { $0.session == s.id }) == true {
                    Task { await self.loadPeers(id) }
                }
            }
        }
    }

    var artifactsBySession: [String: [ArtifactSummary]] = [:]
    /// What each conversation's agent reports with the board's `progress` tool.
    var progressBySession: [String: WorkProgress] = [:]
    /// Notices the engine reported beside each conversation's working avatar (per-chat `Keyed`).
    let liveSummaries = Keyed<LiveSummary>()
    var meta: Meta?
    var connected = false { didSet { if connected != oldValue { updateConnectionTrouble() } } }
    var reconnecting = false { didSet { if reconnecting != oldValue { updateConnectionTrouble() } } }
    var lastError: String?
    var loadedOnce = false
    /// True once the link has stayed down for `troubleDelay` seconds straight.
    private(set) var connectionTrouble = false
    @ObservationIgnored private var troubleTask: Task<Void, Never>?
    private static let troubleDelay: Duration = .seconds(3)
    private var linkDown: Bool { reconnecting || !connected }

    func updateConnectionTrouble() {
        guard linkDown else {
            troubleTask?.cancel()
            troubleTask = nil
            if connectionTrouble { connectionTrouble = false }
            return
        }
        guard !connectionTrouble, troubleTask == nil else { return }
        troubleTask = Task { [weak self] in
            try? await Task.sleep(for: Self.troubleDelay)
            guard let self, !Task.isCancelled else { return }
            self.troubleTask = nil
            if self.linkDown { self.connectionTrouble = true }
        }
    }

    /// Unsent composer text keyed by session id (empty string for Home).
    var drafts: [String: String] = [:]
    /// Bumped whenever a failed background notification reply injects a draft.
    var draftRevision = 0
    /// Currently visible conversation ids (main column + right pane); ref-counted across transitions.
    @ObservationIgnored var visibleCounts: [String: Int] = [:]
    var visibleSessionIDs: Set<String> { Set(visibleCounts.keys) }

    func retainVisible(_ id: String) {
        visibleCounts[id, default: 0] += 1
        touchDetail(id)
        if NotificationManager.shared.isAppActive {
            markRead(id)
        }
    }

    func releaseVisible(_ id: String) {
        guard let n = visibleCounts[id] else { return }
        if n <= 1 { visibleCounts.removeValue(forKey: id) } else { visibleCounts[id] = n - 1 }
    }

    /// Pulls any unsent text saved by a failed lock-screen / background notification Reply into `drafts`.
    func consumePendingNotificationDrafts() {
        let d = UserDefaults.standard
        guard let saved = d.dictionary(forKey: NotificationConstants.pendingDraftsKey) as? [String: String],
              !saved.isEmpty else { return }
        var changed = false
        for (sid, text) in saved where !text.isEmpty {
            let current = drafts[sid]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if current.isEmpty {
                drafts[sid] = text
            } else if current != text {
                drafts[sid] = current + "\n" + text
            }
            changed = true
        }
        d.removeObject(forKey: NotificationConstants.pendingDraftsKey)
        if changed { draftRevision += 1 }
    }

    /// A model picked in the new-conversation composer, for the next conversation only.
    var newModel: String?
    static func isClaudeMode(_ mode: String) -> Bool {
        mode == "claude" || mode.hasPrefix("claude-")
    }
    static func isCodexMode(_ mode: String) -> Bool {
        mode == "codex" || mode.hasPrefix("codex-")
    }
    static func isAgyAccountMode(_ mode: String) -> Bool {
        mode == "antigravity" || mode.hasPrefix("antigravity-")
    }

    var newMode: String {
        didSet {
            UserDefaults.standard.set(newMode, forKey: "newMode")
            if newMode != oldValue { newModel = nil }
        }
    }
    private var newEngine: EngineAccount? {
        if let eng = meta?.resolvedClaudeEngines.first(where: { $0.id == newMode }) {
            return eng
        }
        if let eng = meta?.resolvedCodexEngines.first(where: { $0.id == newMode }) {
            return eng
        }
        return meta?.resolvedAgyEngines.first(where: { $0.id == newMode })
    }
    var newModels: [ModelInfo] {
        if let eng = newEngine { return eng.models }
        if Self.isClaudeMode(newMode) { return meta?.resolvedClaudeEngines.first?.models ?? [] }
        if Self.isCodexMode(newMode) { return meta?.resolvedCodexEngines.first?.models ?? [] }
        return meta?.models ?? []
    }
    var newDefaultModel: String? {
        if let eng = newEngine { return eng.model }
        if Self.isClaudeMode(newMode) { return meta?.resolvedClaudeEngines.first?.model }
        if Self.isCodexMode(newMode) { return meta?.resolvedCodexEngines.first?.model }
        return meta?.model
    }

    // MARK: Stored state for extensions (picker, connection, stream, sends)

    /// New chats take the account with the most left (Auto) unless the user pinned one in the picker.
    var newAuto: Bool = UserDefaults.standard.object(forKey: "newAuto") as? Bool ?? true {
        didSet { UserDefaults.standard.set(newAuto, forKey: "newAuto") }
    }
    /// Every account's plan as `/v1/usage` last said, for the picker and its chip.
    var pickerUsage: Usage?
    @ObservationIgnored var pickerUsageAt: Date?
    @ObservationIgnored var recyclingSessions = Set<String>()
    @ObservationIgnored var sharedPrefs: [String: PrefValue] = [:]
    @ObservationIgnored var sharedPrefsSynced = false
    @ObservationIgnored var resetReload: Task<Void, Never>?

    var base: String {
        didSet {
            UserDefaults.standard.set(base, forKey: "base")
            restart()
            NotificationManager.shared.syncPushRegistrationIfNeeded()
        }
    }
    var token: String {
        didSet {
            UserDefaults.standard.set(token, forKey: "token")
            restart()
            NotificationManager.shared.syncPushRegistrationIfNeeded()
        }
    }

    var boot = ""
    var seq = 0
    var loop: Task<Void, Never>?
    var loading: [String: Task<Void, Never>] = [:]
    var loadGeneration: [String: Int] = [:]
    var loadingOlder = Set<String>()
    var loadingPeers = Set<String>()
    /// Sessions invalidated by a reset or a stream gap. Keep the cache visible while fetching.
    var stale = Set<String>()
    @ObservationIgnored var watermarks = StreamWatermarks()
    @ObservationIgnored var pendingSSEDuringLoad: [String: [(seq: Int?, upsert: [Item], remove: [String])]] = [:]
    @ObservationIgnored var pendingStateDuringLoad: [String: (seq: Int?, state: SessionState)] = [:]
    @ObservationIgnored var pendingProgressDuringLoad: [String: (seq: Int?, progress: WorkProgress?)] = [:]
    @ObservationIgnored var itemsSinceState = Set<String>()
    @ObservationIgnored var detailAccessOrder: [String] = []
    @ObservationIgnored let maxCachedDetails = 150
    var warmCount: Int { Cellular.now ? 15 : 40 }
    @ObservationIgnored let warmStaleCount = 12
    @ObservationIgnored private nonisolated(unsafe) var memoryWarningObserver: NSObjectProtocol?
    @ObservationIgnored private nonisolated(unsafe) var prefsObserver: NSObjectProtocol?
    struct PendingSend {
        let key: String
        let sessionID: String
        let seq: Int
        let text: String
        let attachments: [Attachment]
        let invert: Bool
        let draftKeys: [String]
    }
    var localSeq = 0
    var unsentPayloads: [String: PendingSend] = [:]
    @ObservationIgnored var sendGuard = SendQueueGuard()
    @ObservationIgnored var sendSleepTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored var sessionSendTail: [String: Task<Void, Never>] = [:]
    @ObservationIgnored var awaitingReply: [String: Date] = [:]
    @ObservationIgnored var removedItems = Set<String>()
    var failed: [String: String] = [:]

    var api: API {
        #if DEBUG
        if let deadBase { return API(base: deadBase, token: token) }
        #endif
        return API(base: base, token: token)
    }
    #if DEBUG
    @ObservationIgnored var deadBase: String?
    #endif

    init() {
        _ = Cellular.now
        Task.detached(priority: .background) { ChatMediaCache.trimDisk() }
        let d = UserDefaults.standard
        base = API.configuredBase
        token = API.configuredToken
        let savedMode = d.string(forKey: "newMode") ?? "chat"
        newMode = (Self.isClaudeMode(savedMode) || Self.isCodexMode(savedMode) || Self.isAgyAccountMode(savedMode)) ? savedMode : "chat"
        Looks.sessionLook = { [weak self] id in self.flatMap { m in m.summary(id).map { Looks.session($0, agent: m.boardIDs[id] ?? m.boardRetired[id]) } } }
        details.onChange = { [weak self] id in self?.refreshSummary(id) }
        listed.onChange = { [weak self] id in self?.refreshSummary(id) }
        prefsObserver = NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.pushSharedPrefs() }
        }
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: PlatformApp.didReceiveMemoryWarning, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleMemoryWarning() }
        }
    }

    deinit {
        if let prefsObserver { NotificationCenter.default.removeObserver(prefsObserver) }
        if let memoryWarningObserver {
            NotificationCenter.default.removeObserver(memoryWarningObserver)
        }
    }

    private func handleMemoryWarning() {
        MarkdownText.clearCaches()
        evictDetails(keepLimit: 4)
    }

    func touchDetail(_ id: String) {
        detailAccessOrder.removeAll { $0 == id }
        detailAccessOrder.append(id)
    }

    func evictDetails(keepLimit: Int? = nil) {
        let limit = keepLimit ?? maxCachedDetails
        guard details.count > limit else { return }
        let protected = visibleSessionIDs.union(unsentPayloads.values.map(\.sessionID))
        var kept: [String] = []
        var remaining = details.count
        for id in detailAccessOrder {
            if remaining > limit, !protected.contains(id), details.peek(id) != nil {
                details[id] = nil
                watermarks.evictDetail(id)
                itemsSinceState.remove(id)
                stale.remove(id)
                remaining -= 1
            } else {
                kept.append(id)
            }
        }
        detailAccessOrder = kept
    }

    // MARK: Lookups

    /// Looks up a loaded `PeerAgent` row by session id across cached peer lists.
    func peer(for id: String, in scopeID: String? = nil) -> PeerAgent? {
        if let scopeID, let hit = peersBySession.peek(scopeID)?.first(where: { $0.session == id || $0.id == id }) {
            return hit
        }
        for (_, list) in peersBySession.all {
            if let hit = list.first(where: { $0.session == id || $0.id == id }) {
                return hit
            }
        }
        return nil
    }

    /// What a conversation's agent is doing, for its mark. Single source of truth (`AgentStates`).
    func agentState(_ id: String) -> AgentState? {
        _ = agentStatesVersion
        let p = peer(for: id)
        return agentStates.state(id, peer: p.map { ($0.state, $0.pose) })
    }

    /// Board-wide @ results include unpinned agents outside the loaded peer lists.
    func agentState(_ agent: BoardAgent) -> AgentState? {
        _ = agentStatesVersion
        let fallback = agent.state.map { ($0, nil as String?) }
        return agentStates.state(agent.session ?? agent.name, peer: fallback)
    }

    /// A peer's state: the same as `agentState` of its conversation.
    func agentState(_ p: PeerAgent) -> AgentState {
        _ = agentStatesVersion
        return agentStates.state(p.id, peer: (p.state, p.pose)) ?? AgentState(peer: p.state, pose: p.pose)
    }

    /// What the app calls an agent by its board id.
    func agentLabel(_ agent: String) -> String {
        let id = agent.hasPrefix("@") ? String(agent.dropFirst()) : agent
        return agentRef(id).name
    }

    func summary(_ id: String) -> SessionSummary? {
        summaries[id]
    }

    func canonicalModelID(_ raw: String?, in models: [ModelInfo]) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        let pool = models.isEmpty ? (meta?.models ?? []) : models
        if let exact = pool.first(where: { $0.id.caseInsensitiveCompare(trimmed) == .orderedSame }) {
            return exact.id
        }
        if let byLabel = pool.first(where: {
            $0.label.caseInsensitiveCompare(trimmed) == .orderedSame
                || ($0.name?.caseInsensitiveCompare(trimmed) == .orderedSame)
        }) {
            return byLabel.id
        }
        return trimmed
    }

    func modelName(_ id: String?) -> String? {
        let pool = (meta?.models ?? [])
            + (meta?.resolvedClaudeEngines.flatMap(\.models) ?? [])
            + (meta?.resolvedCodexEngines.flatMap(\.models) ?? [])
        guard let canonical = canonicalModelID(id, in: pool) else { return nil }
        return pool.first(where: { $0.id == canonical })?.label ?? prettyModel(canonical)
    }

    // MARK: New conversation without waiting

    struct PendingNew {
        var text: String
        var attachments: [Attachment]
        var model: String?
        var mode: String
        var key: String
        var draftKeys: [String]
        var task: Task<Void, Never>?
    }
    @ObservationIgnored var pendingNew: [String: PendingNew] = [:]
    /// Recently adopted board ids from `POST /v1/sessions`, kept briefly so a stale in-flight
    /// `GET /v1/sessions` cannot erase the id before the next list snapshot catches up.
    @ObservationIgnored var recentCreatedBoardIDs: [String: (agent: String, at: Double)] = [:]
    var createdNew: [String: String] = [:]

    nonisolated static func isPendingNew(_ id: String) -> Bool { id.hasPrefix("new-") }

    func startNew(text: String, attachments: [Attachment]) -> String {
        NotificationManager.shared.recordInteraction()
        let pid = "new-\(UUID().uuidString)"
        let (mine, _, draftKeys) = localMessage(text, attachments)
        let now = Date().timeIntervalSince1970
        let mode = resolvedNewMode
        let optSource = Self.isClaudeMode(mode) ? "claude" : (Self.isCodexMode(mode) ? "codex" : "cli")
        let state = SessionState(id: pid, title: "", cwd: nil,
                                 source: optSource, working: true,
                                 waitingOnYou: false, pin: "toplevel", updated: now, readAt: now,
                                 preview: text, model: newModel, shape: nil, color: nil,
                                 models: nil, question: nil, canSend: true, offline: nil)
        details[pid] = SessionDetail(state: state, items: [mine])
        pendingNew[pid] = PendingNew(text: text, attachments: attachments, model: newModel,
                                     mode: mode, key: mine.id, draftKeys: draftKeys)
        newModel = nil
        runCreate(pid)
        return pid
    }

    func runCreate(_ pid: String) {
        guard let p = pendingNew[pid], let detail = details[pid],
              var mine = detail.items.first(where: { $0.id == p.key }) else { return }
        mine.local = "sending"
        details[pid]?.apply(upsert: [mine], remove: [])
        details[pid]?.state.working = true
        let task = Task { [weak self] in
            guard let self else { return }
            let started = Date()
            do {
                let created = try await self.api.create(text: p.text, model: p.model, mode: p.mode,
                                                        attachments: p.attachments)
                try Task.checkCancellation()
                var s = created.session
                Telemetry.log("create", session: s.id, ms: Date().timeIntervalSince(started) * 1000,
                              ["attachments": p.attachments.count])
                let now = Date().timeIntervalSince1970
                if s.sortAt == nil { s.sortAt = now }
                s.readAt = max(s.readAt ?? 0, s.sortAt ?? now)
                if s.pin == nil || s.pin == "none" { s.pin = "toplevel" }
                if s.pinOrder == nil || s.pinOrder == 0 {
                    s.pinOrder = (self.topLevelPins.map { $0.pinOrder ?? 0 }.max() ?? 0) + 1000
                }
                if let agent = created.agent, !agent.isEmpty {
                    self.recentCreatedBoardIDs[s.id] = (agent: agent, at: now)
                    if self.boardIDs[s.id] != agent {
                        self.boardIDs[s.id] = agent
                    }
                }
                if !self.serverSessions.contains(where: { $0.id == s.id }) {
                    self.serverSessions.append(s)
                }
                if !self.sessions.contains(where: { $0.id == s.id }) {
                    self.sessions.append(s)
                }
                self.syncBadge()
                await self.load(s.id, force: true)
                if let pendingDraft = self.drafts.removeValue(forKey: pid), !pendingDraft.isEmpty,
                   (self.drafts[s.id] ?? "").isEmpty {
                    self.drafts[s.id] = pendingDraft
                }
                self.pendingNew[pid] = nil
                self.createdNew[pid] = s.id
                try? await Task.sleep(for: .seconds(2))
                self.details[pid] = nil
                ChatMediaCache.shared.removeDrafts(p.draftKeys)
            } catch {
                guard self.pendingNew[pid] != nil else { return }
                mine.local = "failed"
                self.details[pid]?.apply(upsert: [mine], remove: [])
                self.details[pid]?.state.working = false
                if !(error is CancellationError), (error as? URLError)?.code != .cancelled {
                    self.lastError = error.localizedDescription
                }
                Telemetry.log("create_error", ms: Date().timeIntervalSince(started) * 1000,
                              ["error": error.localizedDescription])
            }
        }
        pendingNew[pid]?.task = task
    }

    func organize(_ id: String, _ change: [String: Any]) async {
        if let pin = change["pin"] as? String {
            await setPin(id, to: pin)
            return
        }
        if let folded = change["pin_folded"] as? Bool {
            await setFolded(id, folded: folded)
            return
        }
        let titlePatch: FieldPatch<String> = {
            if let t = change["title"] as? String, !t.isEmpty { return .set(t) }
            return .unchanged
        }()
        let shapePatch: FieldPatch<String?> = change.keys.contains("shape") ? .set(change["shape"] as? String) : .unchanged
        let colorPatch: FieldPatch<String?> = change.keys.contains("color") ? .set(change["color"] as? String) : .unchanged

        let prevSessions = sessions
        let prevDetailState = details.peek(id)?.state
        var prevPeers: [String: [PeerAgent]] = [:]
        for (sid, list) in peersBySession.all where list.contains(where: { $0.session == id || $0.id == id }) {
            prevPeers[sid] = list
        }

        let token = optimistic.begin(.organize(id: id, title: titlePatch, shape: shapePatch, color: colorPatch))
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            if case .set(let t) = titlePatch { sessions[i].title = t }
            if case .set(let s) = shapePatch { sessions[i].shape = s }
            if case .set(let c) = colorPatch { sessions[i].color = c }
        }
        if details.peek(id) != nil {
            if case .set(let t) = titlePatch { details[id]?.state.title = t }
            if case .set(let s) = shapePatch { details[id]?.state.shape = s }
            if case .set(let c) = colorPatch { details[id]?.state.color = c }
        }
        if titlePatch != .unchanged || shapePatch != .unchanged || colorPatch != .unchanged {
            for (sid, list) in prevPeers {
                var copy = list
                for idx in copy.indices where copy[idx].session == id || copy[idx].id == id {
                    if case .set(let t) = titlePatch { copy[idx].displayName = t }
                    if case .set(let s) = shapePatch { copy[idx].shape = s }
                    if case .set(let c) = colorPatch { copy[idx].color = c }
                }
                peersBySession[sid] = copy
            }
        }
        do {
            try await api.organize(id, change)
            optimistic.commit(token, now: Date().timeIntervalSince1970)
        } catch {
            optimistic.fail(token)
            let now = Date().timeIntervalSince1970
            rollbackList(fallback: prevSessions, now: now)
            restoreDetailState(id, previous: prevDetailState, now: now)
            for (sid, list) in prevPeers {
                let projected = optimistic.applyToPeers(list, now: now)
                if peersBySession.peek(sid) != projected { peersBySession[sid] = projected }
            }
            let title = titlePatch != .unchanged ? "Rename Failed" : "Avatar Update Failed"
            reportActionError(title: title, error: error)
        }
    }
}
