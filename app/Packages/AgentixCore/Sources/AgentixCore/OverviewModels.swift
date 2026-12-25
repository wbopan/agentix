import Foundation

/// Real-signal status of a delegated track in Overview (never fabricates "completed").
public enum OverviewTrackStatus: String, Codable, Hashable, Sendable {
    case needsInput = "needs_input"
    case working = "working"
    case ready = "ready"
    case idle = "idle"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "idle"
        self = Self(rawValue: raw) ?? .idle
    }

    public var sortPriority: Int {
        switch self {
        case .needsInput: 0
        case .working: 1
        case .ready: 2
        case .idle: 3
        }
    }

    public var label: String {
        switch self {
        case .needsInput: "Needs input"
        case .working: "Working"
        case .ready: "Ready"
        case .idle: "Idle"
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
    public var status: OverviewTrackStatus
    public var statusReason: OverviewStatusReason?
    public var summary: String
    public var lastTs: Double
    public var lastWork: Double?
    public var unread: Bool
    public var nextWake: Double?
    public var nextWakeTitle: String?
    public var subagent: Bool
    public var since: Double?
    public var artifacts: [OverviewDeliverable]

    public var id: String { session ?? name }
    public var label: String {
        let d = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        return d.isEmpty ? name : d
    }
    public var effectiveTs: Double { max(lastTs, lastWork ?? 0) }
    public var hasScheduledWatch: Bool { (nextWake ?? 0) > 0 }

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
        status: OverviewTrackStatus = .idle,
        statusReason: OverviewStatusReason? = nil,
        summary: String = "",
        lastTs: Double = 0,
        lastWork: Double? = nil,
        unread: Bool = false,
        nextWake: Double? = nil,
        nextWakeTitle: String? = nil,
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
        self.status = status
        self.statusReason = statusReason
        self.summary = summary
        self.lastTs = lastTs
        self.lastWork = lastWork
        self.unread = unread
        self.nextWake = nextWake
        self.nextWakeTitle = nextWakeTitle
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

    /// Unique per-row SwiftUI identity when one scheduled `later` post targets multiple agents.
    public var rowKey: String { "\(id):\(agent)" }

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
        case .all: "All"
        case .files: "Files"
        case .scheduled: "Scheduled"
        }
    }
}

/// Pure grouping, filtering, and fallback rules for Proposal A Overview.
public enum OverviewGrouping {
    /// Quiet idle tracks older than 6 hours naturally settle into collapsible `Earlier`.
    public static let activeIdleWindow: TimeInterval = 6 * 3600
    /// Non-live status signals (unanswered cards, pending approvals, unread replies) expire after 24h
    /// so stale items from days ago never pin above fresh work.
    public static let staleSignalWindow: TimeInterval = 24 * 3600
    /// Cap recent-idle tracks surfaced in Active so active lists stay scannable.
    public static let maxRecentIdleInActive = 4

    /// Splits owned tracks into `active` and `earlier`:
    /// - Tier 1 (`liveActive`): live blocking questions (`needsInput/.question`, never expires),
    ///   fresh `<24h` interactive cards/approvals (`needsInput`), and currently `working` tracks.
    /// - Tier 2 (`recentActive`): fresh `<24h` `ready` (unread) tracks + up to `maxRecentIdleInActive`
    ///   recent `idle` tracks (`<= 6h`), merged and sorted purely chronologically (`effectiveTs` desc)
    ///   so an older unread never jumps above work that just finished minutes ago.
    /// - `earlier`: older quiet tracks and expired (`>24h`) historical signals. Idle monitors with a
    ///   future scheduled wake stay in `Scheduled` and only float into `active` when working, ready,
    ///   or needing input.
    public static func partitionTracks(
        _ tracks: [OverviewTrack],
        now: Double
    ) -> (active: [OverviewTrack], earlier: [OverviewTrack]) {
        var liveActive: [OverviewTrack] = []
        var freshReady: [OverviewTrack] = []
        var recentIdle: [OverviewTrack] = []
        var earlier: [OverviewTrack] = []

        func isStale(_ track: OverviewTrack) -> Bool {
            track.effectiveTs > 0 && (now - track.effectiveTs) > staleSignalWindow
        }

        func placeAsIdle(_ track: OverviewTrack, expired: Bool = false) {
            if track.hasScheduledWatch {
                // Long-running scheduled monitors live in Scheduled while idle.
                return
            }
            var normalized = track
            if expired {
                normalized.status = .idle
                normalized.statusReason = nil
                normalized.unread = false
            }
            if normalized.effectiveTs > 0 && now - normalized.effectiveTs <= activeIdleWindow {
                recentIdle.append(normalized)
            } else {
                earlier.append(normalized)
            }
        }

        for t in tracks {
            switch t.status {
            case .needsInput:
                if t.statusReason == .question || !isStale(t) {
                    liveActive.append(t)
                } else {
                    placeAsIdle(t, expired: true)
                }
            case .working:
                liveActive.append(t)
            case .ready:
                if !isStale(t) {
                    freshReady.append(t)
                } else {
                    placeAsIdle(t, expired: true)
                }
            case .idle:
                placeAsIdle(t)
            }
        }

        liveActive.sort { a, b in
            if a.status.sortPriority != b.status.sortPriority {
                return a.status.sortPriority < b.status.sortPriority
            }
            if a.effectiveTs != b.effectiveTs { return a.effectiveTs > b.effectiveTs }
            return a.name < b.name
        }
        recentIdle.sort { $0.effectiveTs != $1.effectiveTs ? $0.effectiveTs > $1.effectiveTs : $0.name < $1.name }

        let keptRecentIdle = Array(recentIdle.prefix(maxRecentIdleInActive))
        let overflowIdle = Array(recentIdle.dropFirst(maxRecentIdleInActive))

        var recentActive = freshReady + keptRecentIdle
        recentActive.sort { $0.effectiveTs != $1.effectiveTs ? $0.effectiveTs > $1.effectiveTs : $0.name < $1.name }

        earlier.append(contentsOf: overflowIdle)
        earlier.sort { $0.effectiveTs != $1.effectiveTs ? $0.effectiveTs > $1.effectiveTs : $0.name < $1.name }

        return (active: liveActive + recentActive, earlier: earlier)
    }

    /// Top filter strip is omitted for standalone workers (no owned tracks and no scheduled watches).
    public static func availableFilters(for overview: SessionOverview) -> [OverviewFilter] {
        guard overview.isCoordinator || !overview.scheduled.isEmpty else { return [] }
        var out: [OverviewFilter] = [.all, .files]
        if !overview.scheduled.isEmpty {
            out.append(.scheduled)
        }
        return out
    }

    /// Merges server-aggregated deliverables with locally loaded `ArtifactSummary` items (deduplicated).
    public static func mergedDeliverables(
        overview: SessionOverview,
        localArtifacts: [ArtifactSummary],
        sessionID: String
    ) -> [OverviewDeliverable] {
        var out = overview.deliverables
        var seen = Set<String>()
        for item in out {
            seen.insert(dedupKey(item))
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
            let key = dedupKey(item)
            if seen.insert(key).inserted {
                out.append(item)
            }
        }
        out.sort { ($0.mtime ?? 0) != ($1.mtime ?? 0) ? ($0.mtime ?? 0) > ($1.mtime ?? 0) : $0.name < $1.name }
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
            case .ready, .idle: nil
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

    private static func dedupKey(_ item: OverviewDeliverable) -> String {
        if let path = item.path, !path.isEmpty { return "path:\(item.machine ?? ""):\(path)" }
        if let rel = item.relPath, !rel.isEmpty { return "rel:\(item.session ?? ""):\(rel)" }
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
