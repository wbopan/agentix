import CoreGraphics
import Foundation

/// Real-signal status of a delegated track in Overview (never fabricates "completed").
public enum OverviewTrackStatus: String, Codable, Hashable, Sendable {
    case needsInput = "needs_input"
    case working = "working"
    case ready = "ready"
    case idle = "idle"
    case failed
    case archived

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "idle"
        self = Self(rawValue: raw) ?? .idle
    }

    public var sortPriority: Int {
        switch self {
        case .needsInput, .failed: 0
        case .ready: 1
        case .working: 2
        case .idle: 3
        case .archived: 4
        }
    }

    public var label: String {
        switch self {
        case .needsInput: "Needs input"
        case .working: "Working"
        case .ready: "Ready"
        case .idle: "Idle"
        case .failed: "Failed"
        case .archived: "Archived"
        }
    }
}

public enum OverviewStatusReason: String, Codable, Hashable, Sendable {
    case question
    case card
    case approval
    case unread
    case working

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        if let v = Self(rawValue: raw) { self = v } else { throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown reason")) }
    }
}

public enum OverviewTrackRelation: String, Codable, Hashable, Sendable {
    case subagent
    case spawned
    case pinned
    case parent
    case collaborator

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "spawned"
        self = Self(rawValue: raw) ?? .spawned
    }
}

public enum OverviewDeliverableKind: String, Codable, Hashable, Sendable {
    case image
    case html
    case markdown
    case pdf
    case code
    case file
    case link

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "file"
        self = Self(rawValue: raw) ?? .file
    }
}

public enum OverviewWaitKind: String, Codable, Hashable, Sendable {
    case schedule
    case ci
    case other

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = Self(rawValue: raw) ?? .other
    }
}

public struct OverviewDeliverable: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var kind: OverviewDeliverableKind
    public var path: String?
    public var relPath: String?
    public var url: String?
    public var machine: String?
    public var session: String?
    public var ownerName: String?
    public var ownerLabel: String?
    public var summary: String?
    public var mtime: Double?
    public var size: Int?
    public var needsReview: Bool?
    public var badge: String?

    public var isImage: Bool { kind == .image }
    public var isLink: Bool { kind == .link }
    public var isHTML: Bool { kind == .html }

    /// Validated external `http`/`https` URL with a non-empty host, or `nil` for relative hub
    /// paths (`/v1/fs/...`, `/v1/sessions/.../brain/...`) and non-web schemes.
    public var externalWebURL: URL? {
        guard let raw = url?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let parsed = URL(string: raw),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = parsed.host,
              !host.isEmpty else {
            return nil
        }
        return parsed
    }

    public var opensAsFile: Bool {
        guard kind != .link, let path, !path.isEmpty else { return false }
        if relPath != nil, let url, url.contains("/brain/") || url.contains("/artifacts/") {
            return false
        }
        return true
    }

    /// API path for fetching raw image bytes as a thumbnail preview.
    public var thumbnailAPIPath: String? {
        guard isImage else { return nil }
        if let url, url.hasPrefix("/v1/") {
            if let mtime, mtime > 0 {
                let sep = url.contains("?") ? "&" : "?"
                return "\(url)\(sep)v=\(Int(mtime))"
            }
            return url
        }
        if let path, path.hasPrefix("/") {
            return FileRef(path: path, machine: machine).rawPath
        }
        return nil
    }

    public var symbolName: String {
        switch kind {
        case .image: "photo"
        case .html: "chevron.left.forwardslash.chevron.right"
        case .markdown: "doc.richtext"
        case .pdf: "doc.text.image"
        case .code: "chevron.left.forwardslash.chevron.right"
        case .link:
            if name.hasPrefix("PR #") { "arrow.triangle.pull" }
            else { "link" }
        case .file: "doc"
        }
    }

    public init(
        id: String,
        name: String,
        kind: OverviewDeliverableKind,
        path: String? = nil,
        relPath: String? = nil,
        url: String? = nil,
        machine: String? = nil,
        session: String? = nil,
        ownerName: String? = nil,
        ownerLabel: String? = nil,
        summary: String? = nil,
        mtime: Double? = nil,
        size: Int? = nil,
        needsReview: Bool? = nil,
        badge: String? = nil
    ) {
        self.id = id
        self.name = name
        self.kind = kind
        self.path = path
        self.relPath = relPath
        self.url = url
        self.machine = machine
        self.session = session
        self.ownerName = ownerName
        self.ownerLabel = ownerLabel
        self.summary = summary
        self.mtime = mtime
        self.size = size
        self.needsReview = needsReview
        self.badge = badge
    }
}

public struct OverviewTrack: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var displayName: String
    public var briefTitle: String
    public var session: String?
    public var shape: String?
    public var color: String?
    public var relation: OverviewTrackRelation
    public var state: String
    public var pose: String
    public var archivedAt: Double?
    public var status: OverviewTrackStatus
    public var statusReason: OverviewStatusReason?
    public var summary: String
    public var created: Double?
    public var lastTs: Double
    public var lastWork: Double?
    public var unread: Bool
    public var nextWake: Double?
    public var nextWakeTitle: String?
    public var workingDetail: String?
    public var waitingDetail: String?
    public var waitKind: OverviewWaitKind?
    public var subagent: Bool
    public var since: Double?
    public var artifacts: [OverviewDeliverable]

    public var id: String { session ?? name }
    public var label: String {
        let d = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        return d.isEmpty ? name : d
    }
    /// Stable milestone timestamp anchored on `lastTs` (real posts/messages/creation), falling
    /// back to `lastWork` only when `lastTs` is absent so silent internal steps never cause jitter.
    public var stableTs: Double { lastTs > 0 ? lastTs : (lastWork ?? 0) }
    public var effectiveTs: Double { stableTs }
    /// Immutable creation timestamp used to lock row order inside every Overview section
    /// (falls back to `stableTs` only when talking to an older Hub that omits `created`).
    public var sortCreatedTs: Double {
        if let created, created > 0 { return created }
        return stableTs
    }
    public var inputLabel: String {
        switch statusReason {
        case .question: "Question"
        case .card: "Decision"
        case .approval: "Review"
        default: "Needs input"
        }
    }

    public var hasScheduledWatch: Bool { (nextWake ?? 0) > 0 }
    public var hasActiveWait: Bool { hasScheduledWatch || waitKind != nil }

    /// Primary 1-line description of what this thread owns (`briefTitle`), falling back to
    /// `summary` only when no brief title is set.
    public var missionText: String {
        let brief = briefTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !brief.isEmpty { return brief }
        return summary.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Secondary live status / latest milestone line when distinct from `missionText`.
    public var statusDetailText: String {
        let brief = briefTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let sum = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sum.isEmpty else { return "" }
        if brief.isEmpty || sum == brief { return "" }
        return sum
    }

    /// A wake can inherit the thread title. Use the next available description
    /// instead of repeating that title unless it is the only one we have.
    private func subtitle(_ candidates: String?...) -> String {
        let title = label
        var fallback = ""
        for case let candidate? in candidates {
            let text = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            if text != title { return text }
            fallback = text
        }
        return fallback
    }

    /// Single-line subtitle for `Needs Attention` rows (`summary` first, fallback `briefTitle`).
    public var needsAttentionSubtitle: String {
        subtitle(summary, briefTitle)
    }

    /// Single-line subtitle for actively executing `Working` rows (`workingDetail`, then
    /// `waitingDetail` during SSE wake transitions before `/overview` reloads, then `briefTitle`).
    public var workingSubtitle: String {
        subtitle(workingDetail, waitingDetail, briefTitle, summary)
    }

    /// Single-line subtitle for idle trigger-waiting rows (`waitingDetail`, then `nextWakeTitle`,
    /// then `briefTitle`, then `summary`).
    public var waitingSubtitle: String {
        subtitle(waitingDetail, nextWakeTitle, briefTitle, summary)
    }

    /// Converts to a `PeerAgent` so existing `AppModel.agentState(_:)` and `AppModel.looks(of:)` work uniformly.
    public var asPeerAgent: PeerAgent {
        PeerAgent(
            name: name,
            displayName: displayName,
            briefTitle: briefTitle,
            session: session,
            state: state,
            pose: pose,
            shape: shape,
            color: color,
            lastTs: lastTs,
            spawnedBy: nil,
            lastWork: lastWork,
            direct: true,
            subagent: subagent,
            since: since,
            activity: summary.isEmpty ? nil : summary
        )
    }

    public init(
        name: String,
        displayName: String,
        briefTitle: String = "",
        session: String? = nil,
        shape: String? = nil,
        color: String? = nil,
        relation: OverviewTrackRelation = .spawned,
        state: String = "idle",
        pose: String = "idle",
        archivedAt: Double? = nil,
        status: OverviewTrackStatus = .idle,
        statusReason: OverviewStatusReason? = nil,
        summary: String = "",
        created: Double? = nil,
        lastTs: Double = 0,
        lastWork: Double? = nil,
        unread: Bool = false,
        nextWake: Double? = nil,
        nextWakeTitle: String? = nil,
        workingDetail: String? = nil,
        waitingDetail: String? = nil,
        waitKind: OverviewWaitKind? = nil,
        subagent: Bool = false,
        since: Double? = nil,
        artifacts: [OverviewDeliverable] = []
    ) {
        self.name = name
        self.displayName = displayName
        self.briefTitle = briefTitle
        self.session = session
        self.shape = shape
        self.color = color
        self.relation = relation
        self.state = state
        self.pose = pose
        self.archivedAt = archivedAt
        self.status = status
        self.statusReason = statusReason
        self.summary = summary
        self.created = created
        self.lastTs = lastTs
        self.lastWork = lastWork
        self.unread = unread
        self.nextWake = nextWake
        self.nextWakeTitle = nextWakeTitle
        self.workingDetail = workingDetail
        self.waitingDetail = waitingDetail
        self.waitKind = waitKind
        self.subagent = subagent
        self.since = since
        self.artifacts = artifacts
    }
}

public struct OverviewScheduled: Codable, Identifiable, Hashable, Sendable {
    public var id: Int
    public var at: Double
    public var channel: String
    public var title: String
    public var sender: String
    public var agent: String
    public var agentLabel: String
    public var agentSession: String?
    public var agentShape: String?
    public var agentColor: String?
    public var selfWake: Bool

    public var routineId: String?
    public var webhookId: String?
    public var cron: String?
    public var timezone: String?
    public var paused: Bool?
    public var consecutiveFailures: Int?
    public var lastStatus: String?
    public var automationID: String? { routineId ?? webhookId }

    /// Unique per-row SwiftUI identity when one scheduled `later` post targets multiple agents.
    public var rowKey: String { automationID ?? "\(id):\(agent)" }

    public init(
        id: Int,
        at: Double,
        channel: String,
        title: String,
        sender: String,
        agent: String,
        agentLabel: String,
        agentSession: String? = nil,
        agentShape: String? = nil,
        agentColor: String? = nil,
        selfWake: Bool = true
    ) {
        self.id = id
        self.at = at
        self.channel = channel
        self.title = title
        self.sender = sender
        self.agent = agent
        self.agentLabel = agentLabel
        self.agentSession = agentSession
        self.agentShape = agentShape
        self.agentColor = agentColor
        self.selfWake = selfWake
    }
}

public struct OverviewWorkspace: Codable, Hashable, Sendable {
    public var repo: String?
    public var branch: String?
    public var cwd: String?
    public var machine: String?
    public var files: [OverviewDeliverable]

    public var isEmpty: Bool {
        (repo?.isEmpty ?? true) && (branch?.isEmpty ?? true) && files.isEmpty
    }

    public init(
        repo: String? = nil,
        branch: String? = nil,
        cwd: String? = nil,
        machine: String? = nil,
        files: [OverviewDeliverable] = []
    ) {
        self.repo = repo
        self.branch = branch
        self.cwd = cwd
        self.machine = machine
        self.files = files
    }
}

public struct SessionOverview: Codable, Hashable, Sendable {
    public var session: String
    public var agent: String?
    public var isCoordinator: Bool
    public var workspace: OverviewWorkspace
    public var tracks: [OverviewTrack]
    public var connected: [OverviewTrack]
    public var deliverables: [OverviewDeliverable]
    public var references: [OverviewDeliverable]
    public var scheduled: [OverviewScheduled]

    public init(
        session: String,
        agent: String? = nil,
        isCoordinator: Bool = false,
        workspace: OverviewWorkspace = OverviewWorkspace(),
        tracks: [OverviewTrack] = [],
        connected: [OverviewTrack] = [],
        deliverables: [OverviewDeliverable] = [],
        references: [OverviewDeliverable] = [],
        scheduled: [OverviewScheduled] = []
    ) {
        self.session = session
        self.agent = agent
        self.isCoordinator = isCoordinator
        self.workspace = workspace
        self.tracks = tracks
        self.connected = connected
        self.deliverables = deliverables
        self.references = references
        self.scheduled = scheduled
    }
}

public enum OverviewFilter: String, CaseIterable, Hashable, Sendable {
    case all
    case files
    case scheduled

    public var title: String {
        switch self {
        case .all: "Threads"
        case .files: "Files"
        case .scheduled: "Scheduled"
        }
    }
}

/// Deterministic four-section Overview grouping (Proposal A).
public struct OverviewTrackSections: Equatable, Sendable {
    public var needsAttention: [OverviewTrack]
    public var working: [OverviewTrack]
    public var idle: [OverviewTrack]
    public var archived: [OverviewTrack]

    public var isEmpty: Bool {
        needsAttention.isEmpty && working.isEmpty && idle.isEmpty && archived.isEmpty
    }

    public init(
        needsAttention: [OverviewTrack] = [],
        working: [OverviewTrack] = [],
        idle: [OverviewTrack] = [],
        archived: [OverviewTrack] = []
    ) {
        self.needsAttention = needsAttention
        self.working = working
        self.idle = idle
        self.archived = archived
    }
}

/// Pure grouping, deduplication, and fallback rules for Proposal A Overview.
public enum OverviewGrouping {
    /// Default non-live status signal expiry (24h); overridden live by Hub `policies.overviewExpiryHours`.
    public static let staleSignalWindow: TimeInterval = 24 * 3600

    /// Converts Hub `policies.overviewExpiryHours` (clamped to valid schema range 1..720h) to seconds.
    public static func staleSignalWindow(expiryHours: Int) -> TimeInterval {
        TimeInterval(max(1, min(720, expiryHours))) * 3600
    }
    /// Deliverables older than 7 days settle into collapsible `Older Artifacts` inside the Files tab.
    public static let recentDeliverableWindow: TimeInterval = 7 * 86_400
    /// Only the view truncates Idle. Age and overflow never imply archive.
    public static let collapsedIdleCount = 8

    public static func partitionTrackSections(
        _ tracks: [OverviewTrack],
        now: Double,
        staleSignalWindow: TimeInterval = OverviewGrouping.staleSignalWindow
    ) -> OverviewTrackSections {
        var attention: [OverviewTrack] = []
        var working: [OverviewTrack] = []
        var idle: [OverviewTrack] = []
        var archived: [OverviewTrack] = []

        func isStale(_ track: OverviewTrack) -> Bool {
            track.stableTs > 0 && (now - track.stableTs) > staleSignalWindow
        }

        func placeAsIdle(_ track: OverviewTrack, expired: Bool = false) {
            var normalized = track
            if expired {
                normalized.status = .idle
                normalized.statusReason = nil
                normalized.unread = false
            }
            if normalized.hasActiveWait {
                working.append(normalized)
                return
            }
            idle.append(normalized)
        }

        for var t in tracks {
            if (t.archivedAt ?? 0) > 0 {
                t.status = .archived
                t.statusReason = nil
                t.unread = false
                t.nextWake = nil
                t.workingDetail = nil
                t.waitingDetail = nil
                t.waitKind = nil
                archived.append(t)
                continue
            }
            switch t.status {
            case .archived:
                placeAsIdle(t, expired: true)
            case .failed:
                attention.append(t)
            case .needsInput:
                if t.statusReason == .question || !isStale(t) {
                    attention.append(t)
                } else {
                    placeAsIdle(t, expired: true)
                }
            case .ready:
                if !isStale(t) {
                    attention.append(t)
                } else {
                    placeAsIdle(t, expired: true)
                }
            case .working:
                working.append(t)
            case .idle:
                placeAsIdle(t)
            }
        }

        let byCreatedDesc: (OverviewTrack, OverviewTrack) -> Bool = { a, b in
            if a.sortCreatedTs != b.sortCreatedTs { return a.sortCreatedTs > b.sortCreatedTs }
            return a.name < b.name
        }
        let byStableTsDesc: (OverviewTrack, OverviewTrack) -> Bool = { a, b in
            if a.stableTs != b.stableTs { return a.stableTs > b.stableTs }
            return a.name < b.name
        }

        attention.sort(by: byStableTsDesc)
        working.sort(by: byCreatedDesc)
        idle.sort(by: byStableTsDesc)

        archived.sort(by: byStableTsDesc)
        return OverviewTrackSections(needsAttention: attention, working: working, idle: idle, archived: archived)
    }

    /// Convenience summary split preserving compatibility for callers needing active vs earlier counts.
    public static func partitionTracks(
        _ tracks: [OverviewTrack],
        now: Double,
        staleSignalWindow: TimeInterval = OverviewGrouping.staleSignalWindow
    ) -> (active: [OverviewTrack], earlier: [OverviewTrack]) {
        let sections = partitionTrackSections(tracks, now: now, staleSignalWindow: staleSignalWindow)
        return (
            active: sections.needsAttention + sections.working + sections.idle,
            earlier: sections.archived
        )
    }

    /// Splits deliverables into recent (`<= 7d` or pending review) and collapsible `Older Artifacts`.
    public static func partitionDeliverables(
        _ items: [OverviewDeliverable],
        now: Double
    ) -> (recent: [OverviewDeliverable], older: [OverviewDeliverable]) {
        var recent: [OverviewDeliverable] = []
        var older: [OverviewDeliverable] = []
        for item in items {
            if item.needsReview == true {
                recent.append(item)
            } else if let mtime = item.mtime, mtime > 0, (now - mtime) > recentDeliverableWindow {
                older.append(item)
            } else {
                recent.append(item)
            }
        }
        return (recent: recent, older: older)
    }

    /// Older overview snapshots contain only one-off watches. When the automation lists
    /// are available the picker must use the same scoped rows as the Scheduled tab.
    public static func availableFilters(
        for overview: SessionOverview, schedule: [OverviewScheduleEntry]? = nil
    ) -> [OverviewFilter] {
        if !(schedule?.isEmpty ?? overview.scheduled.isEmpty) { return [.all, .files, .scheduled] }
        return overview.isCoordinator ? [.all, .files] : []
    }

    /// Board-wide lists add paused routines and webhooks to an owner's scheduled work.
    /// Keep the server's summary when that list is unavailable, but never show both copies.
    public static func mergedSchedule(
        overview: SessionOverview,
        currentAgent: String?,
        triggers: [AutomationTrigger],
        archivedSessions: Set<String>
    ) -> [OverviewScheduleEntry] {
        let current = overview.agent ?? currentAgent
        var archived = Set(overview.tracks.filter { track in
            track.status == .archived || (track.archivedAt ?? 0) > 0 || track.session.map(archivedSessions.contains) == true
        }.map(\.name))
        if let current, archivedSessions.contains(overview.session) { archived.insert(current) }
        for watch in overview.scheduled where watch.agentSession.map(archivedSessions.contains) == true {
            archived.insert(watch.agent)
        }
        let watches = overview.scheduled.filter {
            !archived.contains($0.agent)
        }
        var owners = Set(overview.tracks.map(\.name) + watches.map(\.agent))
        if let current { owners.insert(current) }
        let owned = triggers.filter { owners.contains($0.agent) && !archived.contains($0.agent) }
        let known = Set(owned.map(\.id))
        let remaining = watches.filter { $0.automationID.map(known.contains) != true }
        return remaining.map(OverviewScheduleEntry.watch) + owned.map(OverviewScheduleEntry.automation)
    }

    /// Merges server-aggregated deliverables with locally loaded `ArtifactSummary` items using
    /// merge semantics so `needsReview`, `relPath`, `summary`, `size`, and `/brain/` URLs are
    /// preserved across duplicate entries.
    public static func mergedDeliverables(
        overview: SessionOverview,
        localArtifacts: [ArtifactSummary],
        sessionID: String,
        mainMachine: String? = nil
    ) -> [OverviewDeliverable] {
        var out: [OverviewDeliverable] = []
        var indexByKey: [String: Int] = [:]
        var indexByRel: [String: Int] = [:]

        func isBrainURL(_ url: String?) -> Bool {
            guard let url else { return false }
            return url.contains("/brain/") || url.contains("/artifacts/")
        }

        func merge(_ incoming: OverviewDeliverable, into idx: Int) {
            var cur = out[idx]
            if incoming.needsReview == true { cur.needsReview = true }
            if (incoming.mtime ?? 0) > (cur.mtime ?? 0) { cur.mtime = incoming.mtime }
            if cur.relPath == nil, let rel = incoming.relPath, !rel.isEmpty { cur.relPath = rel }
            if cur.summary == nil || cur.summary?.isEmpty == true, let sum = incoming.summary, !sum.isEmpty {
                cur.summary = sum
            }
            if cur.size == nil, let sz = incoming.size { cur.size = sz }
            if cur.path == nil, let p = incoming.path {
                cur.path = p
            } else if cur.path?.hasPrefix("~/") == true, let p = incoming.path, p.hasPrefix("/") {
                cur.path = p
            }
            if isBrainURL(incoming.url) && !isBrainURL(cur.url) {
                cur.url = incoming.url
            } else if cur.url == nil, let u = incoming.url {
                cur.url = u
            }
            out[idx] = cur
        }

        func upsert(_ item: OverviewDeliverable) {
            let key = dedupKey(item, mainMachine: mainMachine)
            let relKey = canonicalRelKey(item)
            if let existingIdx = indexByKey[key] ?? (relKey.flatMap { indexByRel[$0] }) {
                merge(item, into: existingIdx)
                indexByKey[key] = existingIdx
                if let mergedRel = canonicalRelKey(out[existingIdx]) {
                    indexByRel[mergedRel] = existingIdx
                }
                return
            }
            let idx = out.count
            out.append(item)
            indexByKey[key] = idx
            if let relKey { indexByRel[relKey] = idx }
        }

        for item in overview.deliverables {
            upsert(item)
        }
        for art in localArtifacts where art.userFacing ?? true {
            let kind = kindFromArtifact(art)
            let item = OverviewDeliverable(
                id: "local:\(sessionID):\(art.relPath)",
                name: art.name,
                kind: kind,
                path: art.path,
                relPath: art.relPath,
                url: art.versionedURL ?? art.url,
                machine: art.machine,
                session: sessionID,
                summary: art.summary,
                mtime: art.mtime,
                size: art.size,
                needsReview: art.needsReview
            )
            upsert(item)
        }
        out.sort {
            if ($0.mtime ?? 0) != ($1.mtime ?? 0) { return ($0.mtime ?? 0) > ($1.mtime ?? 0) }
            if $0.name != $1.name { return $0.name < $1.name }
            return $0.id < $1.id
        }
        return out
    }

    /// Graceful fallback when connected to a Hub that does not serve `/v1/sessions/:id/overview` yet.
    public static func fallbackOverview(
        sessionID: String,
        selfBoardID: String?,
        peers: [PeerAgent],
        artifacts: [ArtifactSummary],
        cwd: String?,
        liveState: (PeerAgent) -> AgentState
    ) -> SessionOverview {
        var owned: [OverviewTrack] = []
        var connected: [OverviewTrack] = []
        for p in peers {
            if p.session == sessionID { continue }
            if let selfBoardID, !selfBoardID.isEmpty, p.name == selfBoardID, !p.isSubagent { continue }
            if p.isSubagent, let parent = p.parentConversation, parent != sessionID { continue }
            let st = liveState(p)
            let status: OverviewTrackStatus = switch st {
            case .asking: .needsInput
            case .working, .speaking: .working
            case .idle: .idle
            }
            let statusReason: OverviewStatusReason? = switch status {
            case .needsInput: .question
            case .working: .working
            case .ready, .idle, .failed, .archived: nil
            }
            let isOwn = p.isSubagent || (selfBoardID != nil && p.spawnedBy == selfBoardID)
            let track = OverviewTrack(
                name: p.name,
                displayName: p.label,
                briefTitle: p.briefTitle ?? "",
                session: p.session,
                shape: p.shape,
                color: p.color,
                relation: p.isSubagent ? .subagent : (isOwn ? .spawned : .collaborator),
                state: p.state,
                pose: p.pose ?? "idle",
                status: status,
                statusReason: statusReason,
                summary: p.activity ?? p.subtitle ?? "",
                created: p.isSubagent ? p.since : nil,
                lastTs: p.effectiveTs,
                lastWork: p.lastWork,
                unread: false,
                subagent: p.isSubagent,
                since: p.since
            )
            if isOwn {
                owned.append(track)
            } else if connected.count < 5 {
                connected.append(track)
            }
        }
        let delivs: [OverviewDeliverable] = artifacts
            .filter { $0.userFacing ?? true }
            .map { art in
                OverviewDeliverable(
                    id: "art:\(sessionID):\(art.relPath)",
                    name: art.name,
                    kind: kindFromArtifact(art),
                    path: art.path,
                    relPath: art.relPath,
                    url: art.versionedURL ?? art.url,
                    machine: art.machine,
                    session: sessionID,
                    summary: art.summary,
                    mtime: art.mtime,
                    size: art.size,
                    needsReview: art.needsReview
                )
            }
        return SessionOverview(
            session: sessionID,
            agent: selfBoardID,
            isCoordinator: !owned.isEmpty,
            workspace: OverviewWorkspace(cwd: cwd, files: []),
            tracks: owned,
            connected: owned.isEmpty ? connected : [],
            deliverables: delivs,
            references: [],
            scheduled: []
        )
    }

    private static func canonicalArtifactKey(_ rawPath: String) -> String? {
        var cleaned = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        if cleaned.lowercased().hasPrefix("file://") {
            cleaned = String(cleaned.dropFirst(7))
        }
        if let hash = cleaned.firstIndex(of: "#") { cleaned = String(cleaned[..<hash]) }
        if let query = cleaned.firstIndex(of: "?") { cleaned = String(cleaned[..<query]) }

        if cleaned.hasPrefix("~/artifacts/") {
            let rest = String(cleaned.dropFirst("~/artifacts/".count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return rest.isEmpty ? nil : "artifact:\(rest)"
        }
        for prefix in ["/home/", "/Users/"] where cleaned.hasPrefix(prefix) {
            let afterPrefix = cleaned.dropFirst(prefix.count)
            if let slash = afterPrefix.firstIndex(of: "/") {
                let tail = String(afterPrefix[slash...])
                if tail.hasPrefix("/artifacts/") {
                    let rest = String(tail.dropFirst("/artifacts/".count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                    return rest.isEmpty ? nil : "artifact:\(rest)"
                }
            }
        }
        return nil
    }

    private static func canonicalRelKey(_ item: OverviewDeliverable) -> String? {
        guard let session = item.session, !session.isEmpty,
              let rel = item.relPath?.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
              !rel.isEmpty else { return nil }
        return "rel:\(session):\(rel)"
    }

    private static func normalizedMachine(_ machine: String?, mainMachine: String?) -> String {
        guard let m = machine?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty else { return "" }
        if let mainMachine, !mainMachine.isEmpty, m == mainMachine { return "" }
        return m
    }

    private static func dedupKey(_ item: OverviewDeliverable, mainMachine: String? = nil) -> String {
        if item.kind == .link, let url = item.url, !url.isEmpty { return "link:\(url)" }
        let mach = normalizedMachine(item.machine, mainMachine: mainMachine)
        if let path = item.path, !path.isEmpty {
            if let canon = canonicalArtifactKey(path) { return "\(canon):\(mach)" }
            return "path:\(mach):\(path)"
        }
        if let relKey = canonicalRelKey(item) { return relKey }
        if let url = item.url, !url.isEmpty { return "url:\(url)" }
        return "id:\(item.id)"
    }

    private static func kindFromArtifact(_ art: ArtifactSummary) -> OverviewDeliverableKind {
        switch art.kind {
        case "image": return .image
        case "html": return .html
        case "markdown": return .markdown
        default:
            let ext = (art.name as NSString).pathExtension.lowercased()
            if ext == "pdf" { return .pdf }
            if ["png", "jpg", "jpeg", "webp", "gif", "avif", "heic"].contains(ext) { return .image }
            if ["html", "htm", "svg"].contains(ext) { return .html }
            if ["md", "markdown", "mdx"].contains(ext) { return .markdown }
            return .file
        }
    }
}

/// Coordinates coalesced `/overview` refreshes and prevents stale `workingDetail` subtitles from
/// leaking across SSE working/idle transitions while a delayed HTTP fetch is still in flight.
public struct OverviewRefreshState: Sendable {
    public private(set) var snapshotStartedAt: [String: Double] = [:]
    public private(set) var lastIdleAt: [String: Double] = [:]
    public private(set) var lastWakeAt: [String: Double] = [:]
    public private(set) var inFlight: Set<String> = []
    public private(set) var pendingRerun: Set<String> = []
    public private(set) var failedRefreshes: Set<String> = []

    public init() {}

    /// Returns `true` when the caller should start a fetch, or `false` if one is already in flight
    /// (in which case a single trailing re-fetch is queued).
    public mutating func beginFetch(_ parentID: String) -> Bool {
        if inFlight.contains(parentID) {
            pendingRerun.insert(parentID)
            return false
        }
        inFlight.insert(parentID)
        pendingRerun.remove(parentID)
        return true
    }

    /// Completes an in-flight fetch started at `startedAt`. Returns `true` if another trigger
    /// arrived while the request was in flight and the caller should immediately run one follow-up fetch.
    public mutating func finishFetch(_ parentID: String, startedAt: Double, succeeded: Bool) -> Bool {
        inFlight.remove(parentID)
        if succeeded {
            snapshotStartedAt[parentID] = max(snapshotStartedAt[parentID] ?? 0, startedAt)
            failedRefreshes.remove(parentID)
        } else {
            failedRefreshes.insert(parentID)
        }
        return pendingRerun.remove(parentID) != nil
    }

    /// Records a live SSE working/idle transition for a track session.
    public mutating func noteTransition(sessionID: String, wasWorking: Bool, isWorking: Bool, at now: Double) {
        if wasWorking && !isWorking {
            lastIdleAt[sessionID] = max(lastIdleAt[sessionID] ?? 0, now)
        } else if !wasWorking && isWorking {
            lastWakeAt[sessionID] = max(lastWakeAt[sessionID] ?? 0, now)
        }
    }

    /// Returns `true` when `track.workingDetail` in `parentID`'s cached Overview snapshot predates
    /// a newer SSE turn transition on `track.session` and must be suppressed until `/overview` reloads.
    public func shouldClearWorkingDetail(parentID: String, track: OverviewTrack) -> Bool {
        guard let sid = track.session, let snapAt = snapshotStartedAt[parentID] else { return false }
        let lastTransition = max(lastIdleAt[sid] ?? 0, lastWakeAt[sid] ?? 0)
        return lastTransition > snapAt
    }

    public mutating func reset() {
        snapshotStartedAt.removeAll()
        lastIdleAt.removeAll()
        lastWakeAt.removeAll()
        inFlight.removeAll()
        pendingRerun.removeAll()
        failedRefreshes.removeAll()
    }
}

/// Pure responsive layout for macOS Overview's native Liquid Glass toolbar segmented control.
/// Hosts the filter Picker at its natural intrinsic size (`.fixedSize()`, never `.frame(width:)`)
/// inside a standalone `ToolbarItem` without `.sharedBackgroundVisibility(.hidden)` so AppKit's
/// `NSToolbarPlatterView` wraps `NSSegmentedControl` 1:1 with concentric inner/outer capsule radii.
/// In split mode, two fixed toolbar spacers (16 pt) separate the platter from the split divider
/// while `trailingWidth` absorbs the remaining right-pane width minus the live-measured AppKit
/// right-side toolbar overhead (8 pt on macOS 27.4+, 16 pt on macOS 27.0 where hidden-background
/// `NSToolbarItemViewer`s carry 4 pt horizontal margins on each side).
public enum OverviewToolbarLayout {
    public struct Plan: Equatable, Sendable {
        /// True when the segmented control fits in the macOS window toolbar; false falls back to content area.
        public let showInToolbar: Bool
        /// True when segment labels include item counts (`Files 34`, `Scheduled 3`); false uses titles only.
        public let showCounts: Bool
        /// Width budgeted for the Picker's glass platter (`0` when `showInToolbar == false`; never forced via `.frame(width:)`).
        public let pickerWidth: CGFloat
        /// Space remaining for the trailing `[ + | ⊞ ]` ToolbarItem so the Picker stays anchored cleanly inside the right pane.
        public let trailingWidth: CGFloat
        /// Width of the empty ToolbarItem before the Picker. It takes the space left of the centered
        /// Picker, so the main chat's controls stay on their side of the split divider.
        public let leadingWidth: CGFloat

        // AppKit rounds each toolbar viewer up to a whole point. Assign the spare
        // pixel to the picker's trailing edge instead of rounding both viewers up.
        public var pickerTrailingInset: CGFloat { ceil(pickerWidth) - pickerWidth }
        public var trailingItemWidth: CGFloat { trailingWidth - pickerTrailingInset }

        public init(showInToolbar: Bool, showCounts: Bool, pickerWidth: CGFloat, trailingWidth: CGFloat, leadingWidth: CGFloat = 0) {
            self.showInToolbar = showInToolbar
            self.showCounts = showCounts
            self.pickerWidth = pickerWidth
            self.trailingWidth = trailingWidth
            self.leadingWidth = leadingWidth
        }
    }

    /// Smallest split mode margin from the right pane's left edge (split divider) to the Picker's
    /// outer Liquid Glass platter, matching Overview's 16 pt horizontal content margin.
    public static let splitLeadingInset: CGFloat = 16
    /// Margin AppKit adds on each side of the Picker's platter inside its toolbar item viewer.
    public static let pickerViewerMargin: CGFloat = 4
    /// Base right-side AppKit overhead on macOS 27.4+: Picker viewer trailing margin (4 pt) +
    /// window trailing toolbar inset (4 pt). On macOS 27.0, hidden-background `NSToolbarItemViewer`s
    /// add 4 pt on each side (+8 pt total -> 16 pt).
    public static let baseRightOverhead: CGFloat = 8
    /// Conservative initial right-side overhead before live window-coordinate measurement settles,
    /// matching macOS 27.0 (16 pt) so the first frame never crosses the split divider on any OS build.
    public static let defaultRightOverhead: CGFloat = 16
    public static let minRightOverhead: CGFloat = 4
    public static let maxRightOverhead: CGFloat = 32
    /// Full-width overlay leading overhead before hidden-item extra margins: `<` Back-to-Chat item
    /// (12 pt leading + 36 pt circle + 4 pt trailing = 52 pt) + Picker left viewer margin (4 pt).
    public static let overlayLeadingBase: CGFloat = 56
    /// Minimum trailing ToolbarItem width: `[ + | ⊞ ]` cluster (~72.5 pt) + 12 pt trailing pad + 3.5 pt breathing room.
    public static let minTrailingWidth: CGFloat = 88

    public static func label(for filter: OverviewFilter, filesCount: Int, scheduledCount: Int, showCounts: Bool) -> String {
        guard showCounts else { return filter.title }
        switch filter {
        case .all:
            return filter.title
        case .files:
            return filesCount > 0 ? "\(filter.title) \(filesCount)" : filter.title
        case .scheduled:
            return scheduledCount > 0 ? "\(filter.title) \(scheduledCount)" : filter.title
        }
    }

    public static func labelsKey(
        filters: [OverviewFilter],
        filesCount: Int,
        scheduledCount: Int,
        showCounts: Bool
    ) -> String {
        filters
            .map { label(for: $0, filesCount: filesCount, scheduledCount: scheduledCount, showCounts: showCounts) }
            .joined(separator: "\u{1F}")
    }

    /// Estimates the intrinsic width of a macOS 27 toolbar `NSSegmentedControl` (`fillEqually`, 36 pt)
    /// before live geometry measurement is available. Conservatively `>=` every calibrated measurement
    /// so cold-start frames never place a Picker that immediately bounces back to the content area:
    /// - 2 tabs (`Threads`, `Files` / `Files 34`): 144 pt measured (150–162 pt estimated)
    /// - 2 tabs (`Threads`, `Files 128`): 153 pt measured (176 pt estimated)
    /// - 3 tabs title-only (`Threads`, `Files`, `Scheduled`): 262.5 pt measured (264 pt estimated)
    /// - 3 tabs with counts (`Threads`, `Files 34`, `Scheduled 3`): 297 pt measured (303 pt estimated; 2-digit: 315 pt / 321 pt)
    public static func requiredPickerWidth(
        filters: [OverviewFilter],
        filesCount: Int,
        scheduledCount: Int,
        showCounts: Bool
    ) -> CGFloat {
        guard !filters.isEmpty else { return 0 }
        let maxChars = filters.map {
            label(for: $0, filesCount: filesCount, scheduledCount: scheduledCount, showCounts: showCounts).count
        }.max() ?? 0
        let perSegment = max(72, ceil(CGFloat(maxChars) * 6.5 + 29))
        return perSegment * CGFloat(filters.count)
    }

    private static func validatedMeasuredPickerWidth(
        _ measured: CGFloat?,
        estimated: CGFloat,
        segmentCount: Int
    ) -> CGFloat? {
        guard let measured, measured.isFinite, segmentCount > 0 else { return nil }
        let minPlausible = CGFloat(segmentCount) * 60
        let maxPlausible = max(minPlausible, estimated * 1.35)
        guard measured >= minPlausible, measured <= maxPlausible else { return nil }
        return measured
    }

    /// Computes live AppKit right-side toolbar overhead `(windowWidth - pickerMaxX) - trailingWidth`
    /// quantized to 0.5 pt and clamped to valid bounds, returning `nil` for transient/invalid frames.
    public static func measuredRightOverhead(
        windowWidth: CGFloat,
        pickerMaxX: CGFloat,
        trailingWidth: CGFloat,
        previous: CGFloat? = nil
    ) -> CGFloat? {
        guard windowWidth.isFinite, pickerMaxX.isFinite, trailingWidth.isFinite,
              windowWidth > 0, pickerMaxX > 0, trailingWidth > 0 else {
            return nil
        }
        let raw = (windowWidth - pickerMaxX) - trailingWidth
        guard raw >= minRightOverhead - 2, raw <= maxRightOverhead + 2 else {
            return nil
        }
        // AppKit snaps the two items independently. Feeding a rounding difference back
        // into the trailing item can alternate the picker origin by a point indefinitely.
        if let previous, abs(raw - previous) <= 1 { return previous }
        let clamped = min(maxRightOverhead, max(minRightOverhead, raw))
        return (clamped * 2).rounded() / 2
    }

    /// Resolves responsive toolbar placement for macOS Overview. The Picker is centered in the pane
    /// and moves left only when the trailing controls need the room.
    /// - Parameter paneWidth: In split mode, the right pane's full width (`barWidth`); in full-width
    ///   overlay mode, the available overlay toolbar span (`toolbarWidth`, already excluding leading
    ///   traffic lights and sidebar toggle).
    /// - Parameter centerSpan: The width whose middle the Picker sits on, measured from the window's
    ///   trailing edge: the whole pane. Defaults to `paneWidth`.
    public static func resolve(
        paneWidth: CGFloat,
        centerSpan: CGFloat? = nil,
        isFullWidthOverlay: Bool,
        filters: [OverviewFilter],
        filesCount: Int,
        scheduledCount: Int,
        measuredWithCountsWidth: CGFloat? = nil,
        measuredTitleOnlyWidth: CGFloat? = nil,
        rightOverhead: CGFloat = defaultRightOverhead
    ) -> Plan {
        guard !filters.isEmpty, paneWidth.isFinite, paneWidth > 0 else {
            return Plan(showInToolbar: false, showCounts: true, pickerWidth: 0, trailingWidth: 0)
        }
        // Pane ratios produce fractional points. Reserve a whole-point span so the
        // proposed toolbar width does not straddle AppKit's rounding boundary.
        let paneWidth = floor(paneWidth)
        let effectiveRightOverhead = min(maxRightOverhead, max(minRightOverhead, rightOverhead))
        let hiddenItemExtra = max(0, effectiveRightOverhead - baseRightOverhead)
        let reservedWidth: CGFloat
        if isFullWidthOverlay {
            // Overlay span aligns `<` with `PaneSafariBar` (which ends 4 pt from window trailing edge):
            // `<` viewer (52 + hiddenItemExtra) + Picker left/right margins (4 + 4)
            // + leading and trailing viewer margins (hiddenItemExtra each) = 60 + 3 * hiddenItemExtra.
            reservedWidth = overlayLeadingBase + 4 + 3 * hiddenItemExtra
        } else {
            // Split mode spans the right pane from split divider to window trailing edge:
            // splitLeadingInset (16) + centering room + Picker + Trailing + rightOverhead == paneWidth.
            reservedWidth = splitLeadingInset + effectiveRightOverhead
        }

        let maxPickerWidth = paneWidth - reservedWidth - minTrailingWidth
        guard maxPickerWidth > 0 else {
            return Plan(showInToolbar: false, showCounts: true, pickerWidth: 0, trailingWidth: 0)
        }

        let center = floor(centerSpan ?? paneWidth) / 2
        func placed(showCounts: Bool, pickerWidth: CGFloat) -> Plan {
            let room = paneWidth - reservedWidth - pickerWidth
            // Center the viewer AppKit rounds up to a whole point, and keep the trailing item whole
            // too, so a half-point Picker width never reaches AppKit's rounding boundary.
            let viewer = ceil(pickerWidth)
            let centered = floor(center - viewer / 2 - effectiveRightOverhead)
            let trailing = min(room, max(minTrailingWidth, centered) + viewer - pickerWidth)
            let base = isFullWidthOverlay ? 0 : splitLeadingInset - pickerViewerMargin - hiddenItemExtra
            return Plan(
                showInToolbar: true, showCounts: showCounts, pickerWidth: pickerWidth,
                trailingWidth: trailing, leadingWidth: max(0, base + room - trailing)
            )
        }

        let estimatedWithCounts = requiredPickerWidth(
            filters: filters,
            filesCount: filesCount,
            scheduledCount: scheduledCount,
            showCounts: true
        )
        let withCountsWidth = validatedMeasuredPickerWidth(
            measuredWithCountsWidth,
            estimated: estimatedWithCounts,
            segmentCount: filters.count
        ) ?? estimatedWithCounts
        if withCountsWidth <= maxPickerWidth {
            return placed(showCounts: true, pickerWidth: withCountsWidth)
        }

        let estimatedTitleOnly = requiredPickerWidth(
            filters: filters,
            filesCount: filesCount,
            scheduledCount: scheduledCount,
            showCounts: false
        )
        let withCountsKey = labelsKey(
            filters: filters,
            filesCount: filesCount,
            scheduledCount: scheduledCount,
            showCounts: true
        )
        let titleOnlyKey = labelsKey(
            filters: filters,
            filesCount: filesCount,
            scheduledCount: scheduledCount,
            showCounts: false
        )
        let validatedTitleOnly = validatedMeasuredPickerWidth(
            measuredTitleOnlyWidth,
            estimated: estimatedTitleOnly,
            segmentCount: filters.count
        )
        // Guard against a stale with-counts measurement leaking into the title-only cache and
        // locking out the title-only toolbar tier when labels actually shortened by dropping counts.
        let titleOnlyWidth: CGFloat = {
            if let measured = validatedTitleOnly,
               (withCountsKey == titleOnlyKey || measured < withCountsWidth) {
                return measured
            }
            return estimatedTitleOnly
        }()
        if titleOnlyWidth <= maxPickerWidth {
            return placed(showCounts: false, pickerWidth: titleOnlyWidth)
        }

        return Plan(showInToolbar: false, showCounts: true, pickerWidth: 0, trailingWidth: 0)
    }
}

public enum OverviewScheduleEntry: Identifiable, Sendable {
    case watch(OverviewScheduled)
    case automation(AutomationTrigger)

    public enum Section: String, CaseIterable, Sendable {
        case paused = "Paused", earlier = "Earlier", today = "Today", tomorrow = "Tomorrow"
        case later = "Later", routines = "Routines", webhooks = "Webhooks", ended = "Ended"
    }

    public var id: String {
        switch self {
        case .watch(let watch): watch.rowKey
        case .automation(let item): item.id
        }
    }

    public var time: Double {
        switch self {
        case .watch(let watch): watch.at
        case .automation(let item): (item.nextRunAt ?? 0) / 1000
        }
    }

    public func section(now: Date, calendar: Calendar = .current) -> Section {
        switch self {
        case .watch(let watch):
            if watch.webhookId != nil { return .webhooks }
            if watch.paused == true { return .paused }
        case .automation(let item):
            if !item.routine { return .webhooks }
            if item.ended(at: now) { return .ended }
            if !item.enabled && !item.pending { return .paused }
        }
        guard time > 0 else { return .routines }
        let date = Date(timeIntervalSince1970: time)
        if calendar.isDate(date, inSameDayAs: now) { return .today }
        if date < now { return .earlier }
        if let next = calendar.date(byAdding: .day, value: 1, to: now),
           calendar.isDate(date, inSameDayAs: next) { return .tomorrow }
        return .later
    }
}
