import Foundation

/// One conversation as swarmd / the runner lists it.
public struct SessionSummary: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var isHome: Bool? = nil
    public var title: String
    public var cwd: String? = nil
    public var source: String? = nil
    /// The engine slot (account) the conversation runs on: `claude-code-2`, `claude-gateway`, `antigravity`, `codex`.
    public var account: String? = nil
    public var working: Bool
    /// What the avatar shows: speaking, working or idle (`Session.pose` in the runner).
    public var pose: String? = nil
    public var waitingOnYou: Bool
    /// Flat pin state: `"none"`, `"toplevel"`, or `"<host_agent_name>"` (1-level nesting max).
    public var pin: String? = nil
    /// Manual sibling order within the pin level (`pin_order ASC, name ASC`).
    public var pinOrder: Double? = nil
    /// Server-synced fold state (meaningful only when `pin == "toplevel"`).
    public var pinFolded: Bool? = nil
    /// Hub eligibility when the stored host has no visible sidebar row.
    public var pinHostNotifiable: Bool? = nil
    /// Whether this agent holds active channel subscriptions.
    public var hasSubs: Bool? = nil
    /// Earliest upcoming scheduled wake-up (unix seconds), if any.
    public var nextWake: Double? = nil
    public var updated: Double
    public var sortAt: Double? = nil
    public var unreadAt: Double? = nil
    public var readAt: Double? = nil
    public var manualUnread: Bool? = nil
    public var preview: String
    public var model: String? = nil
    /// Subagents it started that are at work now.
    public var subagents: Int? = nil
    /// The badge picked by hand (glyph and color); nil means the app picks (`Looks`).
    public var shape: String? = nil
    public var color: String? = nil
    /// Started inside another agent's tool call (agy's invoke_subagent / Claude Agent): read-only, never pinned.
    public var subagent: Bool? = nil

    public var isSubagent: Bool { subagent == true }
    public var pinValue: String { pin.flatMap { $0.isEmpty ? nil : $0 } ?? "none" }
    public var isPinned: Bool { pinValue != "none" }
    public var isPinnedTopLevel: Bool { pinValue == "toplevel" }
    /// Host agent board name when pinned under a top-level host, nil otherwise.
    public var pinHostName: String? {
        let p = pinValue
        return (p == "none" || p == "toplevel") ? nil : p
    }
    public var isFolded: Bool { pinFolded == true }

    /// Stable sort/display timestamp; `updated` before the runner has one.
    public var effectiveSortAt: Double {
        if let sortAt, sortAt > 0 { return sortAt }
        return updated
    }

    public var serverUnread: Bool { manualUnread == true || (unreadAt ?? 0) > (readAt ?? 0) }

    public var folderName: String? {
        guard let cwd, !cwd.isEmpty else { return nil }
        return (cwd as NSString).lastPathComponent
    }

    public init(
        id: String,
        title: String,
        cwd: String? = nil,
        source: String? = nil,
        working: Bool,
        pose: String? = nil,
        waitingOnYou: Bool,
        pin: String? = nil,
        pinOrder: Double? = nil,
        pinFolded: Bool? = nil,
        hasSubs: Bool? = nil,
        nextWake: Double? = nil,
        updated: Double,
        sortAt: Double? = nil,
        unreadAt: Double? = nil,
        readAt: Double? = nil,
        manualUnread: Bool? = nil,
        preview: String,
        model: String? = nil,
        subagents: Int? = nil,
        shape: String? = nil,
        color: String? = nil,
        subagent: Bool? = nil,
        account: String? = nil
    ) {
        self.id = id
        self.title = title
        self.cwd = cwd
        self.source = source
        self.account = account
        self.working = working
        self.pose = pose
        self.waitingOnYou = waitingOnYou
        self.pin = pin
        self.pinOrder = pinOrder
        self.pinFolded = pinFolded
        self.hasSubs = hasSubs
        self.nextWake = nextWake
        self.updated = updated
        self.sortAt = sortAt
        self.unreadAt = unreadAt
        self.readAt = readAt
        self.manualUnread = manualUnread
        self.preview = preview
        self.model = model
        self.subagents = subagents
        self.shape = shape
        self.color = color
        self.subagent = subagent
    }
}

/// One full-text message match returned by `GET /v1/search`.
public struct SearchHit: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var snippet: String
    public var ts: Double
    public var source: String?
    public var sourceId: String?

    private enum CodingKeys: String, CodingKey { case id, title, snippet, ts, source, sourceId }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        title = try fields.decode(String.self, forKey: .title)
        snippet = try fields.decode(String.self, forKey: .snippet)
        ts = try fields.decode(Double.self, forKey: .ts)
        source = try fields.decodeIfPresent(String.self, forKey: .source)
        if let number = try? fields.decode(Int.self, forKey: .sourceId) {
            sourceId = String(number)
        } else {
            sourceId = try fields.decodeIfPresent(String.self, forKey: .sourceId)
        }
    }

    public init(id: String, title: String, snippet: String, ts: Double) {
        self.id = id
        self.title = title
        self.snippet = snippet
        self.ts = ts
    }
}

public struct ToolArtifact: Codable, Hashable, Sendable {
    public var name: String?
    public var relPath: String?
    public var kind: String?
    public var summary: String?
    public var userFacing: Bool?
    public var requestFeedback: Bool?
    public var url: String?

    public init(
        name: String? = nil,
        relPath: String? = nil,
        kind: String? = nil,
        summary: String? = nil,
        userFacing: Bool? = nil,
        requestFeedback: Bool? = nil,
        url: String? = nil
    ) {
        self.name = name
        self.relPath = relPath
        self.kind = kind
        self.summary = summary
        self.userFacing = userFacing
        self.requestFeedback = requestFeedback
        self.url = url
    }
}

/// Lossless Codable JSON container for structured tool payloads (`tool.msg`, cards, card_design).
public enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let i = try? c.decode(Int64.self) { self = .int(i) }
        else if let d = try? c.decode(Double.self) { self = .double(d) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else if let o = try? c.decode([String: JSONValue].self) { self = .object(o) }
        else { self = .null }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .int(let i): try c.encode(i)
        case .double(let d): try c.encode(d)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    public var anyObject: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .int(let i): return i
        case .double(let d): return d
        case .string(let s): return s
        case .array(let a): return a.map(\.anyObject)
        case .object(let o): return o.mapValues(\.anyObject)
        }
    }
}

public struct ToolInfo: Codable, Hashable, Sendable {
    public var name: String?
    public var status: String?
    public var verb: String?
    public var icon: String?
    public var summary: String?
    /// The step as a phrase while it runs and once it is done, written by the runner.
    public var doing: String?
    public var done: String?
    /// The row's action while running and once done ("Reading chat", "Read chat") and its key detail
    /// ("家庭群, last 40 messages"), written by the runner (runner/tools.py).
    public var act: [String]?
    public var detail: String?
    public var command: String?
    public var cwd: String?
    public var output: String?
    public var exit: Int?
    public var args: String?
    public var post: String?
    /// The posts a read_board step returned, as the runner split them.
    public var posts: [BoardReadPost]?
    public var member: String?
    /// Seconds from start to end, once the step finished.
    public var secs: Double?
    /// Present on write_file / edit_file steps carrying ArtifactMetadata.
    public var artifact: ToolArtifact?
    /// Structured explicit-messaging payload (`user_message`, `update_message`, `no_reply_needed`).
    public var msg: JSONValue?

    public var running: Bool { status == "running" }

    public init(
        name: String? = nil,
        status: String? = nil,
        verb: String? = nil,
        icon: String? = nil,
        summary: String? = nil,
        doing: String? = nil,
        done: String? = nil,
        act: [String]? = nil,
        detail: String? = nil,
        command: String? = nil,
        cwd: String? = nil,
        output: String? = nil,
        exit: Int? = nil,
        args: String? = nil,
        post: String? = nil,
        posts: [BoardReadPost]? = nil,
        member: String? = nil,
        secs: Double? = nil,
        artifact: ToolArtifact? = nil,
        msg: JSONValue? = nil
    ) {
        self.name = name
        self.status = status
        self.verb = verb
        self.icon = icon
        self.summary = summary
        self.doing = doing
        self.done = done
        self.act = act
        self.detail = detail
        self.command = command
        self.cwd = cwd
        self.output = output
        self.exit = exit
        self.args = args
        self.post = post
        self.posts = posts
        self.member = member
        self.secs = secs
        self.artifact = artifact
        self.msg = msg
    }
}

/// One post a read_board step returned.
public struct BoardReadPost: Codable, Hashable, Sendable {
    public var seq: Int?
    public var agent: String?
    public var title: String?
    public var text: String?
    public var done: Bool?

    public init(seq: Int? = nil, agent: String? = nil, title: String? = nil, text: String? = nil, done: Bool? = nil) {
        self.seq = seq
        self.agent = agent
        self.title = title
        self.text = text
        self.done = done
    }
}

/// An image or media attachment on a transcript item.
public struct MediaItem: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var mime: String
    public var url: String
    public var thumbUrl: String?
    /// The picture's size as shown and a hash of its bytes (`ChatMediaCache` keeps it on disk under it),
    /// from the runner; the transcript sizes the picture's box from them before it loads.
    public var w: Int? = nil
    public var h: Int? = nil
    public var key: String? = nil

    public var isImage: Bool { mime.hasPrefix("image/") }

    public init(
        id: String,
        name: String,
        mime: String,
        url: String,
        thumbUrl: String? = nil,
        w: Int? = nil,
        h: Int? = nil,
        key: String? = nil
    ) {
        self.id = id
        self.name = name
        self.mime = mime
        self.url = url
        self.thumbUrl = thumbUrl
        self.w = w
        self.h = h
        self.key = key
    }
}

/// One entry of a transcript: a message, a thought, a tool step, a note.
public struct Item: Codable, Identifiable, Hashable, Sendable {
    public var messageId: String?
    public var id: String
    public var ord: Double
    public var kind: String
    public var text: String?
    public var ts: Double?
    public var live: Bool?
    public var queued: Bool?
    /// Codex task boundary on a user or inbox item. False for steers and additional posts.
    public var turnStart: Bool?
    public var sender: String?
    /// On an inbox item: a subagent's report back to this agent (drawn as its hollow clone).
    public var subagent: Bool?
    /// On an inbox item: the post's number and channel (channel nil for the agent's own) and its title.
    public var seq: Int?
    public var channel: String?
    public var title: String?
    /// What started a turn that the user did not: on an inbox item "wake" (a post the agent wrote for later to itself);
    /// on a "wake" item "timer" or "task" (its own schedule fired, a background job of its own reported).
    public var source: String?
    /// On an inbox item: legacy first-turn brief flag (historical transcripts).
    public var brief: Bool?
    /// On an inbox item: the user's quoted words forwarded by another agent; renders as a user bubble.
    public var cite: String?
    /// Optional source post reference when `cite` expanded a recorded post.
    public var citeRef: String?
    public var attachments: [String]?
    public var media: [MediaItem]?
    public var tool: ToolInfo?
    /// Set by the app on a message the runner has not confirmed: "sending" or "failed".
    public var local: String?
    /// On your message: agy's time to first token, in seconds, for the first model call after it.
    public var ttft: Double?
    /// On your message, from agy's times: the runner taking it until agy recorded it, and from then until
    /// agy made the model call.
    public var pendingSecs: Double?
    public var prepSecs: Double?
    /// On your message the runner holds for a running turn: agy takes it only at its next step (behind),
    /// Claude Code or Codex took it in but read it after the model call in flight (held). The page shows
    /// it waiting behind that step, not as stuck.
    public var behind: Bool?
    public var held: Bool?
    /// On an event item (`kind == "event"`): subtype ("compacted", "recycled", "moved", "card_action") and metadata.
    public var event: String? = nil
    public var meta: JSONValue? = nil

    public var body: String { text ?? "" }

    /// What the send card reads off your message (trackSend in app.js). A field the runner dropped is
    /// left out, so the page sees it cleared.
    public var sendPhaseFields: [String: Any] {
        var out: [String: Any] = [:]
        if let v = ttft { out["ttft"] = v }
        if let v = pendingSecs { out["pendingSecs"] = v }
        if let v = prepSecs { out["prepSecs"] = v }
        if behind == true { out["behind"] = true }
        if held == true { out["held"] = true }
        return out
    }
    public var isStep: Bool { kind == "tool" || kind == "thought" }

    /// Plain readable text for explicit `user_message` tool items (mirrors `runner/messaging.py:user_message_text`).
    public var userMessageText: String? {
        guard kind == "tool", let t = tool, t.name == "user_message", t.status == "done",
              case .object(let msg) = t.msg else { return nil }
        if case .array(let bubbles) = msg["bubbles"] {
            let parts = bubbles.compactMap { v -> String? in
                guard case .string(let s) = v else { return nil }
                let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : trimmed
            }
            if !parts.isEmpty { return parts.joined(separator: "\n\n") }
        }
        if case .object(let card) = msg["card"], case .array(let blocks) = card["blocks"] {
            for block in blocks {
                guard case .object(let b) = block,
                      case .string(let btype) = b["type"],
                      btype == "header" || btype == "section",
                      case .string(let raw) = b["text"] else { continue }
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
        }
        return ""
    }

    public init(
        id: String,
        ord: Double,
        kind: String,
        text: String? = nil,
        ts: Double? = nil,
        live: Bool? = nil,
        queued: Bool? = nil,
        turnStart: Bool? = nil,
        sender: String? = nil,
        subagent: Bool? = nil,
        seq: Int? = nil,
        channel: String? = nil,
        title: String? = nil,
        source: String? = nil,
        brief: Bool? = nil,
        cite: String? = nil,
        citeRef: String? = nil,
        attachments: [String]? = nil,
        media: [MediaItem]? = nil,
        tool: ToolInfo? = nil,
        local: String? = nil,
        ttft: Double? = nil,
        pendingSecs: Double? = nil,
        prepSecs: Double? = nil,
        behind: Bool? = nil,
        held: Bool? = nil,
        event: String? = nil,
        meta: JSONValue? = nil
    ) {
        self.id = id
        self.ord = ord
        self.kind = kind
        self.text = text
        self.ts = ts
        self.live = live
        self.queued = queued
        self.turnStart = turnStart
        self.sender = sender
        self.subagent = subagent
        self.seq = seq
        self.channel = channel
        self.title = title
        self.source = source
        self.brief = brief
        self.cite = cite
        self.citeRef = citeRef
        self.attachments = attachments
        self.media = media
        self.tool = tool
        self.local = local
        self.ttft = ttft
        self.pendingSecs = pendingSecs
        self.prepSecs = prepSecs
        self.behind = behind
        self.held = held
        self.event = event
        self.meta = meta
    }
}

public struct QuestionOption: Codable, Hashable, Sendable {
    public var id: String?
    public var name: String?
    public var recommended: Bool?

    public init(id: String? = nil, name: String? = nil, recommended: Bool? = nil) {
        self.id = id
        self.name = name
        self.recommended = recommended
    }
}

/// One question of a form the agent is waiting on (agy's ask_question can ask several at once).
public struct QuestionItem: Codable, Hashable, Sendable {
    public var key: String
    public var title: String
    public var multi: Bool?
    public var options: [QuestionOption]
    /// The field for a free-form answer, when the question takes one.
    public var other: String?

    public init(key: String, title: String, multi: Bool? = nil, options: [QuestionOption], other: String? = nil) {
        self.key = key
        self.title = title
        self.multi = multi
        self.options = options
        self.other = other
    }
}

public struct Question: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var options: [QuestionOption]
    public var questions: [QuestionItem]?

    public init(id: String, title: String, options: [QuestionOption], questions: [QuestionItem]? = nil) {
        self.id = id
        self.title = title
        self.options = options
        self.questions = questions
    }
}

public struct ModelInfo: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String?
    public var label: String { name ?? prettyModel(id) }

    public init(id: String, name: String? = nil) {
        self.id = id
        self.name = name
    }
}

/// An agent that interacted with a conversation (or a built-in running subagent),
/// returned by `GET /v1/sessions/<id>/peers`.
public struct PeerAgent: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var displayName: String? = nil
    public var briefTitle: String? = nil
    public var session: String? = nil
    public var state: String
    public var pose: String? = nil
    public var shape: String? = nil
    public var color: String? = nil
    public var lastTs: Double? = nil
    public var spawnedBy: String? = nil
    public var lastWork: Double? = nil
    public var direct: Bool? = nil
    public var subagent: Bool? = nil
    /// For a built-in subagent: its parent conversation id, step count, start time, and current activity.
    public var parent: String? = nil
    public var parentConversation: String? = nil
    public var steps: Int? = nil
    public var since: Double? = nil
    public var activity: String? = nil
    public var unreadAt: Double? = nil
    public var readAt: Double? = nil
    public var manualUnread: Bool? = nil

    public var id: String { session ?? name }
    public var isSubagent: Bool { subagent == true }
    /// What the app calls this agent everywhere (never its raw id when a display name or brief exists).
    public var label: String { [displayName, brief].compactMap { $0 }.first { !$0.isEmpty } ?? name }
    public var brief: String? { briefTitle.flatMap { $0.isEmpty ? nil : $0 } }
    /// The line under the name: the brief title, unless it already is the name.
    public var subtitle: String? { brief == label ? nil : brief }
    /// Activity timestamp for ordering and relative-time display.
    public var effectiveTs: Double {
        if let lastTs, lastTs > 0 { return lastTs }
        return since ?? 0
    }

    public init(
        name: String,
        displayName: String? = nil,
        briefTitle: String? = nil,
        session: String? = nil,
        state: String,
        pose: String? = nil,
        shape: String? = nil,
        color: String? = nil,
        lastTs: Double? = nil,
        spawnedBy: String? = nil,
        lastWork: Double? = nil,
        direct: Bool? = nil,
        subagent: Bool? = nil,
        parent: String? = nil,
        parentConversation: String? = nil,
        steps: Int? = nil,
        since: Double? = nil,
        activity: String? = nil,
        unreadAt: Double? = nil,
        readAt: Double? = nil,
        manualUnread: Bool? = nil
    ) {
        self.name = name
        self.displayName = displayName
        self.briefTitle = briefTitle
        self.session = session
        self.state = state
        self.pose = pose
        self.shape = shape
        self.color = color
        self.lastTs = lastTs
        self.spawnedBy = spawnedBy
        self.lastWork = lastWork
        self.direct = direct
        self.subagent = subagent
        self.parent = parent
        self.parentConversation = parentConversation
        self.steps = steps
        self.since = since
        self.activity = activity
        self.unreadAt = unreadAt
        self.readAt = readAt
        self.manualUnread = manualUnread
    }
}

/// What an agent reports of its own work with the board's `progress` tool: groups of steps.
/// A conversation's progress: its engine's latest checklist (agy's update_steps, Claude Code's TodoWrite,
/// Codex's update_plan), read by the runner from the transcript.
public struct WorkProgress: Codable, Hashable, Sendable {
    public struct Step: Codable, Identifiable, Hashable, Sendable {
        public var id: String
        public var title: String
        /// "pending", "working", "completed" or "cancelled".
        public var status: String

        public init(id: String, title: String, status: String) {
            self.id = id
            self.title = title
            self.status = status
        }
    }

    public struct Group: Codable, Hashable, Sendable {
        public var steps: [Step]

        public init(steps: [Step]) {
            self.steps = steps
        }
    }

    public var updated: Double?
    public var groups: [Group]

    public var isEmpty: Bool { groups.allSatisfy { $0.steps.isEmpty } }

    /// The same shape as JSON values, for the web transcript.
    public var json: Any {
        (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(self))) ?? NSNull()
    }

    public init(updated: Double? = nil, groups: [Group]) {
        self.updated = updated
        self.groups = groups
    }
}

/// Notices beside the working avatar that the engine itself reported (Codex's retry backoff; runner `Store.notices`).
public struct LiveSummary: Codable, Hashable, Sendable {
    public struct Entry: Codable, Hashable, Sendable {
        public var seq: Int
        public var ts: Double
        public var text: String

        public init(seq: Int, ts: Double, text: String) {
            self.seq = seq
            self.ts = ts
            self.text = text
        }
    }

    public var turnId: String
    public var entries: [Entry]

    public var json: Any {
        (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(self))) ?? NSNull()
    }

    public init(turnId: String, entries: [Entry]) {
        self.turnId = turnId
        self.entries = entries
    }
}

public struct ArtifactSummary: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var relPath: String
    public var kind: String
    public var summary: String?
    public var updatedAt: String?
    public var mtime: Double?
    public var size: Int?
    public var userFacing: Bool?
    public var requestFeedback: Bool?
    public var approved: Bool?
    public var approvedAt: Double?
    public var url: String?
    /// Absolute filesystem path for non-`~/artifacts/` workspace/repo outputs (opens in `FileViewer`).
    public var path: String? = nil
    /// Machine holding `path`, if known.
    public var machine: String? = nil

    private enum CodingKeys: String, CodingKey {
        case id, name, relPath, kind, summary, updatedAt, mtime, size
        case userFacing, requestFeedback, approved, approvedAt, url, path, machine
    }

    public init(id: String, name: String, relPath: String, kind: String, summary: String? = nil,
         updatedAt: String? = nil, mtime: Double? = nil, size: Int? = nil,
         userFacing: Bool? = nil, requestFeedback: Bool? = nil, approved: Bool? = nil,
         approvedAt: Double? = nil, url: String? = nil, path: String? = nil, machine: String? = nil) {
        self.id = id
        self.name = name
        self.relPath = relPath
        self.kind = kind
        self.summary = summary
        self.updatedAt = updatedAt
        self.mtime = mtime
        self.size = size
        self.userFacing = userFacing
        self.requestFeedback = requestFeedback
        self.approved = approved
        self.approvedAt = approvedAt
        self.url = url
        self.path = path
        self.machine = machine
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = try c.decodeIfPresent(String.self, forKey: .path)
        machine = try c.decodeIfPresent(String.self, forKey: .machine)
        relPath = try c.decodeIfPresent(String.self, forKey: .relPath)
            ?? (try c.decodeIfPresent(String.self, forKey: .id))
            ?? path
            ?? (try c.decode(String.self, forKey: .name))
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? relPath
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? (relPath as NSString).lastPathComponent
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "file"
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        if let s = try? c.decodeIfPresent(String.self, forKey: .updatedAt) {
            updatedAt = s
        } else if let n = try? c.decodeIfPresent(Double.self, forKey: .updatedAt) {
            updatedAt = String(Int(n))
        } else {
            updatedAt = nil
        }
        mtime = try? c.decodeIfPresent(Double.self, forKey: .mtime)
        size = try? c.decodeIfPresent(Int.self, forKey: .size)
        userFacing = try? c.decodeIfPresent(Bool.self, forKey: .userFacing)
        requestFeedback = try? c.decodeIfPresent(Bool.self, forKey: .requestFeedback)
        approved = try? c.decodeIfPresent(Bool.self, forKey: .approved)
        if let n = try? c.decodeIfPresent(Double.self, forKey: .approvedAt) {
            approvedAt = n
        } else {
            approvedAt = nil
        }
        url = try c.decodeIfPresent(String.self, forKey: .url)
    }

    /// True when this output points to a local workspace/repo file outside `~/artifacts/` and should
    /// open directly in `FileViewer` rather than `ArtifactPaneView`.
    public var opensAsFile: Bool {
        guard let path, !path.isEmpty else { return false }
        if let url, url.contains("/artifacts/") { return false }
        return true
    }

    public var needsReview: Bool { (requestFeedback ?? false) && !(approved ?? false) }

    public var symbolName: String {
        switch kind {
        case "html": "chevron.left.forwardslash.chevron.right"
        case "image": "photo"
        case "markdown": "doc.text"
        default: "doc"
        }
    }

    /// Cache-busted API path for `swarm://api/...` so edits never serve stale bytes.
    public var versionedURL: String? {
        guard let url, !url.isEmpty else { return nil }
        if let mtime, mtime > 0 {
            let sep = url.contains("?") ? "&" : "?"
            return "\(url)\(sep)v=\(Int(mtime))"
        }
        return url
    }
}

public struct ArtifactListResponse: Decodable, Sendable {
    public var boot: String?
    public var seq: Int?
    public var session: String?
    public var artifacts: [ArtifactSummary]

    public init(boot: String? = nil, seq: Int? = nil, session: String? = nil, artifacts: [ArtifactSummary]) {
        self.boot = boot
        self.seq = seq
        self.session = session
        self.artifacts = artifacts
    }
}

public struct ArtifactDetailResponse: Decodable, Sendable {
    public var artifact: ArtifactSummary
    public var content: String?
    public var mime: String?

    public init(artifact: ArtifactSummary, content: String? = nil, mime: String? = nil) {
        self.artifact = artifact
        self.content = content
        self.mime = mime
    }
}

public struct ArtifactFeedbackResponse: Decodable, Sendable {
    public var ok: Bool?
    public var mode: String?
    public var artifact: ArtifactSummary?
    public var item: Item?

    public init(ok: Bool? = nil, mode: String? = nil, artifact: ArtifactSummary? = nil, item: Item? = nil) {
        self.ok = ok
        self.mode = mode
        self.artifact = artifact
        self.item = item
    }
}

/// One task a conversation is waiting on in the background (subagent, background command, workflow).
public struct BackgroundTask: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var kind: String?
    public var title: String
    public var since: Double? = nil
    public var stepId: String? = nil
    public var conversation: String? = nil

    public init(
        id: String,
        kind: String? = nil,
        title: String,
        since: Double? = nil,
        stepId: String? = nil,
        conversation: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.since = since
        self.stepId = stepId
        self.conversation = conversation
    }
}

/// What changes about a conversation besides its transcript.
public struct SessionState: Codable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var cwd: String? = nil
    public var source: String? = nil
    /// For a built-in subagent, the parent conversation id.
    public var swarm: String? = nil
    public var working: Bool
    public var pose: String? = nil
    public var waitingOnYou: Bool
    public var pin: String? = nil
    public var pinOrder: Double? = nil
    public var pinFolded: Bool? = nil
    public var hasSubs: Bool? = nil
    public var updated: Double
    public var sortAt: Double? = nil
    public var unreadAt: Double? = nil
    public var readAt: Double? = nil
    public var manualUnread: Bool? = nil
    public var preview: String
    public var model: String? = nil
    public var subagents: Int? = nil
    public var shape: String? = nil
    public var color: String? = nil
    public var models: [ModelInfo]? = nil
    /// The engine slot (account) the conversation runs on: `claude-code-2`, `antigravity`, `codex`.
    public var account: String? = nil
    public var question: Question? = nil
    public var canSend: Bool? = nil
    /// Set by the hub when it answers from its own copy because the conversation's machine is off.
    public var offline: Bool? = nil
    /// Offline snapshots can identify their machine even without a live response header.
    public var machine: String? = nil
    public var subagent: Bool? = nil
    /// Earliest upcoming scheduled wake-up (unix seconds), from board post(at) or agy schedule.
    public var nextWake: Double? = nil
    /// Intent title of the earliest scheduled board wake-up, if any.
    public var nextWakeTitle: String? = nil
    /// Background subagents, commands, or workflows this conversation is waiting on.
    public var backgroundTasks: [BackgroundTask]? = nil

    public var isSubagent: Bool { subagent == true }

    public var summary: SessionSummary {
        SessionSummary(id: id, title: title, cwd: cwd, source: source, working: working,
                       pose: pose, waitingOnYou: waitingOnYou, pin: pin, pinOrder: pinOrder, pinFolded: pinFolded,
                       hasSubs: hasSubs, nextWake: nextWake, updated: updated,
                       sortAt: sortAt, unreadAt: unreadAt, readAt: readAt, manualUnread: manualUnread,
                       preview: preview, model: model, subagents: subagents, shape: shape, color: color,
                       subagent: subagent, account: account)
    }

    public init(
        id: String,
        title: String,
        cwd: String? = nil,
        source: String? = nil,
        swarm: String? = nil,
        working: Bool,
        pose: String? = nil,
        waitingOnYou: Bool,
        pin: String? = nil,
        pinOrder: Double? = nil,
        pinFolded: Bool? = nil,
        hasSubs: Bool? = nil,
        updated: Double,
        sortAt: Double? = nil,
        unreadAt: Double? = nil,
        readAt: Double? = nil,
        manualUnread: Bool? = nil,
        preview: String,
        model: String? = nil,
        subagents: Int? = nil,
        shape: String? = nil,
        color: String? = nil,
        models: [ModelInfo]? = nil,
        account: String? = nil,
        question: Question? = nil,
        canSend: Bool? = nil,
        offline: Bool? = nil,
        subagent: Bool? = nil,
        nextWake: Double? = nil,
        nextWakeTitle: String? = nil,
        backgroundTasks: [BackgroundTask]? = nil
    ) {
        self.id = id
        self.title = title
        self.cwd = cwd
        self.source = source
        self.swarm = swarm
        self.working = working
        self.pose = pose
        self.waitingOnYou = waitingOnYou
        self.pin = pin
        self.pinOrder = pinOrder
        self.pinFolded = pinFolded
        self.hasSubs = hasSubs
        self.updated = updated
        self.sortAt = sortAt
        self.unreadAt = unreadAt
        self.readAt = readAt
        self.manualUnread = manualUnread
        self.preview = preview
        self.model = model
        self.subagents = subagents
        self.shape = shape
        self.color = color
        self.models = models
        self.account = account
        self.question = question
        self.canSend = canSend
        self.offline = offline
        self.subagent = subagent
        self.nextWake = nextWake
        self.nextWakeTitle = nextWakeTitle
        self.backgroundTasks = backgroundTasks
    }
}

/// A conversation with its transcript, as GET /v1/sessions/<id> returns it.
public struct SessionDetail: Sendable, Equatable {
    public var state: SessionState
    public var items: [Item]
    public var artifacts: [ArtifactSummary] = []
    public var progress: WorkProgress? = nil
    public var liveSummary: LiveSummary? = nil
    /// Server-side pagination state (false when talking to an older runner that returns all items).
    public var hasOlder: Bool = false
    public var oldestId: String?

    /// State can survive a gap in the item stream. Check the actual reply, since an
    /// unrelated tool delta cannot account for a new preview, and unread can lag idle.
    public func missingUpdate(_ next: SessionState, receivedItems: Bool, progress: WorkProgress?) -> Bool {
        let ended = state.working && !next.working
        let unread = (next.unreadAt ?? 0) > (state.unreadAt ?? 0)
        let changed = next.preview != state.preview
        if receivedItems || ended || unread || changed {
            if let checklist = items.last(where: {
                $0.kind == "tool" && $0.live != true &&
                    ($0.tool?.name == "update_steps" || $0.tool?.name == "TodoWrite" || $0.tool?.name == "update_plan")
            }), let ts = checklist.ts, ts > (progress?.updated ?? 0) { return true }
        }
        guard changed || ((ended || unread) && !receivedItems) else { return false }
        guard let last = items.last(where: {
            $0.local == nil && ($0.kind == "user" || $0.kind == "agent" ||
                ($0.kind == "inbox" && $0.cite?.isEmpty == false) ||
                $0.userMessageText != nil)
        }) else { return true }
        let isAgentReply = last.kind == "agent" || last.userMessageText != nil
        if !changed && !isAgentReply { return true }
        let text = last.userMessageText ?? (last.kind == "inbox" ? last.cite : last.text) ?? ""
        if text.isEmpty && (last.media?.isEmpty == false || last.attachments?.isEmpty == false) {
            return !receivedItems
        }
        // Match the runner's whitespace folding and 140-code-point short preview.
        let flat = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        let scalars = flat.unicodeScalars
        let preview = scalars.count > 140 ? String(scalars.prefix(139)) + "…" : flat
        return preview != next.preview
    }

    public mutating func apply(upsert: [Item], remove: [String]) {
        if !remove.isEmpty {
            let gone = Set(remove)
            items.removeAll { gone.contains($0.id) }
        }
        var resort = false
        for item in upsert {
            if let i = items.lastIndex(where: { $0.id == item.id }) {
                items[i] = item
            } else {
                if let last = items.last, last.ord > item.ord { resort = true }
                items.append(item)
            }
        }
        if resort { items.sort { $0.ord < $1.ord } }
        dropEchoes()
        dropStaleLiveErrors()
    }

    /// A runner's transient turn error (`kind == "error"`, `live == true`) has an `ord` past all saved
    /// items (2.1e9+): if the conversation moves to another machine or the runner restarts without
    /// sending a `remove` for its old `live*` id, it stays pinned below every later reply. Drop any
    /// live error once a newer turn, reply, or newer error has arrived.
    public mutating func dropStaleLiveErrors() {
        let liveErrors = items.filter { $0.kind == "error" && $0.live == true }
        guard !liveErrors.isEmpty else { return }
        var gone = Set<String>()
        for err in liveErrors {
            let errTs = err.ts
            let superseded = items.contains { other in
                guard other.id != err.id else { return false }
                if other.kind == "error" && other.live == true {
                    if let t = other.ts, let et = errTs {
                        return t > et || (t == et && other.ord > err.ord)
                    }
                    return other.ord > err.ord
                }
                guard let et = errTs, let t = other.ts else { return false }
                switch other.kind {
                case "agent", "thought", "tool":
                    return t > et
                case "user", "inbox", "wake":
                    guard other.queued != true && other.local != "failed" else { return false }
                    if other.live == true || other.local != nil {
                        return t > et
                    }
                    // Saved messages from the failed turn itself can carry a timestamp right around
                    // the error, so require a small margin before treating them as a newer turn.
                    return t > et + 1
                case "error":
                    return t > et + 1
                default:
                    return false
                }
            }
            if superseded {
                gone.insert(err.id)
            }
        }
        if !gone.isEmpty { items.removeAll { gone.contains($0.id) } }
    }

    /// A message of yours shows first as the app's copy (`local`) or the runner's (`live`), each with
    /// its own id; once the saved copy is in the transcript, the earlier copy goes, whichever event
    /// brought what. A missed remove used to leave both on screen. Each saved message stands in for at most one earlier copy with the same text and
    /// number of images, sent no more than a minute before it.
    public mutating func dropEchoes() {
        func key(_ it: Item) -> String {
            "\((it.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines))#\(it.media?.count ?? it.attachments?.count ?? 0)"
        }
        let early = items.filter { $0.kind == "user" && $0.queued != true && ($0.local != nil || $0.live == true) }
        guard !early.isEmpty else { return }
        var saved = items.filter { $0.kind == "user" && $0.local == nil && $0.live != true && $0.ts != nil && !$0.id.hasPrefix("sh~") }
        guard !saved.isEmpty else { return }
        var gone = Set<String>()
        for it in early {
            let k = key(it), sent = it.ts ?? 0
            if let i = saved.lastIndex(where: { key($0) == k && ($0.ts ?? 0) >= sent - 60 }) {
                gone.insert(it.id)
                saved.remove(at: i)
            }
        }
        if !gone.isEmpty { items.removeAll { gone.contains($0.id) } }
    }

    /// Ensures a user message that triggered a session recycle is never lost during the old -> new
    /// handoff if `GET /v1/sessions/<newID>` landed before the runner flushed the new user item.
    public mutating func carryRecycledSend(serverItem: Item?, localItem: Item?) {
        guard let candidate = serverItem ?? localItem else { return }
        func key(_ it: Item) -> String {
            "\((it.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines))#\(it.media?.count ?? it.attachments?.count ?? 0)"
        }
        let wantKey = key(candidate)
        let alreadyPresent = items.contains { it in
            guard !it.id.hasPrefix("sh~"), it.kind == "user" else { return false }
            if it.id == candidate.id { return true }
            if let serverItem, it.id == serverItem.id { return true }
            return key(it) == wantKey
        }
        if !alreadyPresent {
            apply(upsert: [candidate], remove: [])
        }
    }

    /// Synthesizes a continuous recycled detail from the retired predecessor when `load(newID)` fails
    /// immediately after a recycle, so the transcript never blanks or swallows the newly sent message.
    public static func recycledFallback(
        from oldDetail: SessionDetail,
        oldID: String,
        newID: String,
        summary: SessionSummary?,
        serverItem: Item?,
        localItem: Item?,
        now: Double
    ) -> SessionDetail {
        let stride = 10_000_000_000.0
        let maxOrd = 9_000_000_000.0
        var mapped: [Item] = []
        for var it in oldDetail.items {
            if it.local != nil || it.live == true { continue }
            if it.id.hasPrefix("sh~") {
                it.ord -= stride
                mapped.append(it)
            } else {
                let clamped = max(0, min(it.ord.isFinite ? it.ord : 0, maxOrd))
                it.id = "sh~\(oldID)~\(it.id)"
                it.ord = -stride + clamped
                mapped.append(it)
            }
        }
        if !(oldID.hasPrefix("home-") && summary?.isHome == true) {
            let boundary = Item(
                id: "sh~\(oldID)~ev:boundary",
                ord: -500_000_000,
                kind: "event",
                text: "Context recycled",
                ts: now,
                event: "recycled",
                meta: .object(["trigger": .string("auto")])
            )
            mapped.append(boundary)
        }

        var nextState = oldDetail.state
        nextState.id = newID
        nextState.working = summary?.working ?? true
        nextState.question = nil
        if let title = summary?.title, !title.isEmpty { nextState.title = title }
        if let pin = summary?.pin { nextState.pin = pin }
        if let pinOrder = summary?.pinOrder { nextState.pinOrder = pinOrder }
        if let pinFolded = summary?.pinFolded { nextState.pinFolded = pinFolded }
        if let shape = summary?.shape { nextState.shape = shape }
        if let color = summary?.color { nextState.color = color }
        if let updated = summary?.updated { nextState.updated = updated }
        if let sortAt = summary?.sortAt { nextState.sortAt = sortAt }
        if let manual = summary?.manualUnread { nextState.manualUnread = manual }
        if let readAt = summary?.readAt { nextState.readAt = readAt }

        var detail = SessionDetail(
            state: nextState,
            items: mapped,
            artifacts: oldDetail.artifacts,
            progress: nil,
            liveSummary: nil,
            hasOlder: oldDetail.hasOlder,
            oldestId: oldDetail.oldestId
        )
        detail.carryRecycledSend(serverItem: serverItem, localItem: localItem)
        return detail
    }

    /// Prepends an older page fetched via `?before=<oldest_id>`, deduplicating by id and keeping chronological order.
    public mutating func prepend(_ older: [Item], hasOlder: Bool, oldestId: String?) {
        if !older.isEmpty {
            let existing = Set(items.map(\.id))
            let fresh = older.filter { !existing.contains($0.id) }
            if !fresh.isEmpty {
                items = (fresh + items).sorted { $0.ord < $1.ord }
            }
        }
        self.hasOlder = hasOlder
        self.oldestId = oldestId ?? items.first(where: { $0.local == nil })?.id ?? items.first?.id
    }

    public init(
        state: SessionState,
        items: [Item],
        artifacts: [ArtifactSummary] = [],
        progress: WorkProgress? = nil,
        liveSummary: LiveSummary? = nil,
        hasOlder: Bool = false,
        oldestId: String? = nil
    ) {
        self.state = state
        self.items = items
        self.artifacts = artifacts
        self.progress = progress
        self.liveSummary = liveSummary
        self.hasOlder = hasOlder
        self.oldestId = oldestId
    }
}

/// One account of an engine (a Claude Code login slot, an Antigravity Google account) and its models.
public struct EngineAccount: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var family: String?
    public var accountId: String?
    public var name: String
    public var email: String?
    public var models: [ModelInfo]
    public var model: String?

    public enum CodingKeys: String, CodingKey {
        case id, family
        case accountId = "account_id"
        case name, email, models, model
    }

    public var isClaude: Bool {
        if let f = family?.lowercased() { return f == "claude-code" || f == "claude" || f.hasPrefix("claude-") }
        return id == "claude" || id.hasPrefix("claude-")
    }

    /// A Claude Code account on another provider's model through the gateway (Kimi, GLM): its own family, no plan.
    public var isGateway: Bool {
        guard let f = family?.lowercased() else { return false }
        return f.hasPrefix("claude-") && f != "claude-code"
    }

    public var isAntigravity: Bool {
        if let f = family?.lowercased() { return f == "antigravity" || f == "agy" }
        return id == "antigravity" || id.hasPrefix("antigravity-")
    }

    public var isCodex: Bool {
        if let f = family?.lowercased() { return f == "codex" || f == "openai" }
        return id == "codex" || id.hasPrefix("codex-")
    }

    public init(
        id: String,
        family: String? = nil,
        accountId: String? = nil,
        name: String,
        email: String? = nil,
        models: [ModelInfo],
        model: String? = nil
    ) {
        self.id = id
        self.family = family
        self.accountId = accountId
        self.name = name
        self.email = email
        self.models = models
        self.model = model
    }
}

public typealias ClaudeEngine = EngineAccount

public struct Meta: Codable, Sendable {
    public var models: [ModelInfo]
    public var model: String?
    /// Curated Claude Code model catalog (with `@effort` suffixes) served by the runner.
    public var claudeModels: [ModelInfo]?
    /// Curated Codex model catalog (with `@effort` suffixes) served by the runner.
    public var codexModels: [ModelInfo]?
    /// Unified list of every configured engine-account across all engine families.
    public var engines: [EngineAccount]?
    /// Every Claude Code account the runner serves (one per login slot).
    public var claudeEngines: [EngineAccount]?
    /// Every Antigravity account the runner serves (one per Google login).
    public var agyEngines: [EngineAccount]?
    /// Every Codex (ChatGPT subscription) account the runner serves.
    public var codexEngines: [EngineAccount]?
    /// The main machine's name.
    public var machine: String?
    /// Whether "Message While Working" steers by default (false = queue; defaults true).
    public var steering: Bool?

    // A session can omit its catalog in a state update. Match its account first, then stay within its engine family.
    public func fallbackModels(for source: String?, account: String? = nil) -> [ModelInfo]? {
        if let account, !account.isEmpty {
            let pool: [EngineAccount]
            switch source {
            case "codex": pool = resolvedCodexEngines
            case "claude": pool = resolvedClaudeEngines
            case "cli": pool = resolvedAgyEngines
            default: pool = resolvedAgyEngines + resolvedClaudeEngines + resolvedCodexEngines
            }
            if let hit = pool.first(where: { $0.id == account }), !hit.models.isEmpty {
                return hit.models
            }
        }
        switch source {
        case "codex": return resolvedCodexEngines.first?.models
        case "claude": return resolvedClaudeEngines.first?.models
        default: return models
        }
    }

    public var resolvedAgyEngines: [EngineAccount] {
        if let unified = engines, !unified.isEmpty {
            let list = unified.filter(\.isAntigravity)
            if !list.isEmpty { return list }
        }
        return agyEngines ?? []
    }

    public var resolvedClaudeEngines: [EngineAccount] {
        if let unified = engines, !unified.isEmpty {
            let list = unified.filter(\.isClaude)
            if !list.isEmpty { return list }
        }
        return claudeEngines ?? []
    }

    public var resolvedCodexEngines: [EngineAccount] {
        if let unified = engines, !unified.isEmpty {
            let list = unified.filter(\.isCodex)
            if !list.isEmpty { return list }
        }
        return codexEngines ?? []
    }

    /// Deduplicated Claude Code model list (prefers `/v1/meta.claudeModels`, falls back to engine accounts).
    public var resolvedClaudeModelCatalog: [ModelInfo] {
        let raw: [ModelInfo]
        if let claudeModels, !claudeModels.isEmpty {
            raw = claudeModels
        } else {
            let official = resolvedClaudeEngines.filter { !$0.isGateway }.flatMap(\.models)
            raw = official.isEmpty ? resolvedClaudeEngines.flatMap(\.models) : official
        }
        var seen = Set<String>()
        return raw.filter { seen.insert($0.id).inserted }
    }

    /// Deduplicated Codex model list (prefers `/v1/meta.codexModels`, falls back to engine accounts).
    public var resolvedCodexModelCatalog: [ModelInfo] {
        let raw = (codexModels?.isEmpty == false) ? (codexModels ?? []) : resolvedCodexEngines.flatMap(\.models)
        var seen = Set<String>()
        return raw.filter { seen.insert($0.id).inserted }
    }

    public init(
        models: [ModelInfo],
        model: String? = nil,
        engines: [EngineAccount]? = nil,
        claudeEngines: [EngineAccount]? = nil,
        agyEngines: [EngineAccount]? = nil,
        codexEngines: [EngineAccount]? = nil,
        machine: String? = nil,
        steering: Bool? = nil
    ) {
        self.models = models
        self.model = model
        self.engines = engines
        self.claudeEngines = claudeEngines
        self.agyEngines = agyEngines
        self.codexEngines = codexEngines
        self.machine = machine
        self.steering = steering
    }
}

public struct SessionList: Codable, Sendable {
    public var directoryVersion: String?

    // Only a complete, unprojected pair is eligible. Reusing the optimistic UI here
    // would make a failed archive survive the next refresh.
    public mutating func resolveDirectory(from previous: SessionList?) throws {
        guard let directoryVersion else { return } // Legacy Hub.
        if agents == nil, archivedSessions == nil, previous?.directoryVersion == directoryVersion {
            agents = previous?.agents
            archivedSessions = previous?.archivedSessions
        }
        guard agents != nil, archivedSessions != nil else { throw URLError(.cannotParseResponse) }
    }

    public var archivedSessions: [String]?
    public var homeAgent: String?
    public var homeSessionID: String? {
        sessions.first { $0.isHome == true || (homeAgent != nil && agents?[$0.id] == homeAgent) }?.id
    }
    public var boot: String
    public var seq: Int
    /// All pinned sessions (both `toplevel` and 1-level children), returned by `GET /v1/sessions?v=2`.
    public var sessions: [SessionSummary]
    /// Board id by conversation id, for conversations that are board agents (added by swarmd).
    public var agents: [String: String]?
    /// The app's shared settings (Settings > General and Display) as swarmd keeps them; only keys someone set.
    public var prefs: [String: PrefValue]?

    public enum CodingKeys: String, CodingKey { case boot, seq, sessions, agents, appPrefs, homeAgent, archivedSessions, directoryVersion }

    /// Only the rows are required: an extra the app cannot read is dropped, so one odd field never takes the list down.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        boot = (try? c.decode(String.self, forKey: .boot)) ?? ""
        seq = (try? c.decode(Int.self, forKey: .seq)) ?? 0
        homeAgent = try? c.decodeIfPresent(String.self, forKey: .homeAgent)
        sessions = try c.decode(Lossy<SessionSummary>.self, forKey: .sessions).items
        directoryVersion = try c.decodeIfPresent(String.self, forKey: .directoryVersion)
        archivedSessions = try? c.decodeIfPresent([String].self, forKey: .archivedSessions)
        agents = try? c.decodeIfPresent([String: String].self, forKey: .agents)
        prefs = (try? c.decodeIfPresent(LossyDict<PrefValue>.self, forKey: .appPrefs))?.items
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(boot, forKey: .boot)
        try c.encode(seq, forKey: .seq)
        try c.encodeIfPresent(homeAgent, forKey: .homeAgent)
        try c.encode(sessions, forKey: .sessions)
        try c.encodeIfPresent(directoryVersion, forKey: .directoryVersion)
        try c.encodeIfPresent(archivedSessions, forKey: .archivedSessions)
        try c.encodeIfPresent(agents, forKey: .agents)
        try c.encodeIfPresent(prefs, forKey: .appPrefs)
    }
}

/// An array whose unreadable elements are skipped instead of failing the whole array.
public struct Lossy<T: Decodable>: Decodable {
    public var items: [T]
    public init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        var out: [T] = []
        while !c.isAtEnd {
            if let item = try? c.decode(T.self) { out.append(item) }
            else { _ = try? c.decode(Skip.self) }
        }
        items = out
    }
    private struct Skip: Decodable {}
}

/// A dictionary whose unreadable values are skipped instead of failing the whole dictionary.
public struct LossyDict<T: Decodable>: Decodable {
    public var items: [String: T]
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        var out: [String: T] = [:]
        for key in c.allKeys { if let v = try? c.decode(T.self, forKey: key) { out[key.stringValue] = v } }
        items = out
    }
    private struct AnyKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }
}

/// One shared setting's value: a switch, a number (text size) or a word (appearance).
public enum PrefValue: Codable, Equatable, Sendable {
    case bool(Bool), number(Double), string(String)

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else { self = .string(try c.decode(String.self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        }
    }

    public var any: Any {
        switch self {
        case .bool(let b): b
        case .number(let n): n
        case .string(let s): s
        }
    }
}

public struct DetailResponse: Decodable, Sendable {
    public var boot: String
    public var seq: Int
    public var detail: SessionDetail
    public var peers: [PeerAgent]?

    private enum Keys: String, CodingKey { case boot, seq, session, hasOlder, oldestId, peers }
    private struct Extra: Decodable {
        var items: [Item]
        var artifacts: [ArtifactSummary]?
        var progress: WorkProgress?
        var liveSummary: LiveSummary?
        var peers: [PeerAgent]?
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        boot = try c.decode(String.self, forKey: .boot)
        seq = try c.decode(Int.self, forKey: .seq)
        let state = try c.decode(SessionState.self, forKey: .session)
        let extra = try c.decode(Extra.self, forKey: .session)
        let sorted = extra.items.sorted { $0.ord < $1.ord }
        let topHasOlder = try c.decodeIfPresent(Bool.self, forKey: .hasOlder)
        let topOldestId = try c.decodeIfPresent(String.self, forKey: .oldestId)
        detail = SessionDetail(
            state: state,
            items: sorted,
            artifacts: extra.artifacts ?? [],
            progress: extra.progress,
            liveSummary: extra.liveSummary,
            hasOlder: topHasOlder ?? false,
            oldestId: topOldestId ?? sorted.first?.id
        )
        peers = (try? c.decodeIfPresent([PeerAgent].self, forKey: .peers)) ?? extra.peers
    }
}

/// One message of the /v1/events stream.
public struct ServerEvent: Decodable, Sendable {
    public var notification: String?
    public var type: String?
    public var seq: Int?
    public var boot: String?
    public var session: String?
    public var upsert: [Item]?
    public var remove: [String]?
    public var state: SessionState?
    public var id: String?
    public var title: String?
    public var peers: [PeerAgent]?
    public var artifacts: [ArtifactSummary]?
    public var progress: WorkProgress?
    public var liveSummary: LiveSummary?

    public init(
        type: String? = nil,
        seq: Int? = nil,
        boot: String? = nil,
        session: String? = nil,
        upsert: [Item]? = nil,
        remove: [String]? = nil,
        state: SessionState? = nil,
        id: String? = nil,
        title: String? = nil,
        peers: [PeerAgent]? = nil,
        artifacts: [ArtifactSummary]? = nil,
        progress: WorkProgress? = nil,
        liveSummary: LiveSummary? = nil
    ) {
        self.type = type
        self.seq = seq
        self.boot = boot
        self.session = session
        self.upsert = upsert
        self.remove = remove
        self.state = state
        self.id = id
        self.title = title
        self.peers = peers
        self.artifacts = artifacts
        self.progress = progress
        self.liveSummary = liveSummary
    }
}

/// A photo or file waiting in the composer.
public struct Attachment: Identifiable, Hashable, Sendable {
    public let id = UUID()
    public var name: String
    public var mime: String
    public var data: Data

    public var isImage: Bool { mime.hasPrefix("image/") }

    public init(name: String, mime: String, data: Data) {
        self.name = name
        self.mime = mime
        self.data = data
    }
}

/// gemini-3.8-flash-low reads as Gemini 3.8 Flash (Low).
public func prettyModel(_ id: String) -> String {
    var parts = id.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }
    if let last = parts.last, ["Low", "Medium", "High", "Xhigh", "Minimal"].contains(last), parts.count > 1 {
        parts.removeLast()
        return parts.joined(separator: " ") + " (\(last == "Xhigh" ? "XHigh" : last))"
    }
    return parts.joined(separator: " ")
}

/// agy lists one model per effort ("Gemini 4 Neon (High)"); the app shows a model and its effort as two choices.
public struct ModelFamily: Hashable {
    public struct Variant: Hashable {
        public var effort: String?
        public var value: String

        public init(effort: String? = nil, value: String) {
            self.effort = effort
            self.value = value
        }
    }

    public static let efforts = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
    public static func effortLabel(_ key: String?) -> String {
        switch key {
        case "xhigh": "Extra"
        case let k?: k.prefix(1).uppercased() + k.dropFirst()
        case nil: ""
        }
    }

    public var name: String
    public var variants: [Variant]

    /// Families in the given order, variants low to high. `label` is agy's display name for the id.
    public static func group(_ models: [(value: String, label: String)]) -> [ModelFamily] {
        var out: [ModelFamily] = []
        for m in models {
            var name = m.label
            var effort: String?
            if let r = m.label.range(of: #"\s*\((Minimal|Low|Medium|High|XHigh|Max|Ultra|Persistent)\)$"#, options: [.regularExpression, .caseInsensitive]) {
                effort = m.label[r].trimmingCharacters(in: CharacterSet(charactersIn: " ()")).lowercased()
                name = String(m.label[..<r.lowerBound])
            }
            if let i = out.firstIndex(where: { $0.name == name }) {
                out[i].variants.append(Variant(effort: effort, value: m.value))
            } else {
                out.append(ModelFamily(name: name, variants: [Variant(effort: effort, value: m.value)]))
            }
        }
        for i in out.indices {
            out[i].variants.sort { (efforts.firstIndex(of: $0.effort ?? "") ?? -1) < (efforts.firstIndex(of: $1.effort ?? "") ?? -1) }
        }
        return out
    }

    /// The variant closest to an effort (ties go to the higher effort).
    public func closest(to effort: String?) -> Variant {
        guard let want = efforts(effort) else { return variants.last! }
        return variants.min { a, b in
            let da = abs((Self.efforts.firstIndex(of: a.effort ?? "") ?? want) - want)
            let db = abs((Self.efforts.firstIndex(of: b.effort ?? "") ?? want) - want)
            return da != db ? da < db : (Self.efforts.firstIndex(of: a.effort ?? "") ?? 0) > (Self.efforts.firstIndex(of: b.effort ?? "") ?? 0)
        }!
    }

    private func efforts(_ effort: String?) -> Int? { effort.flatMap { Self.efforts.firstIndex(of: $0) } }

    public init(name: String, variants: [Variant]) {
        self.name = name
        self.variants = variants
    }
}

/// now, 5m, 3h, 2d: how long ago, as short as the list needs.
public func ago(_ ts: Double) -> String {
    guard ts > 0 else { return "" }
    let s = Date().timeIntervalSince1970 - ts
    if s < 60 { return "now" }
    if s < 3600 { return "\(Int(s / 60))m" }
    if s < 86400 { return "\(Int(s / 3600))h" }
    return "\(Int(s / 86400))d"
}

/// A line of markdown as plain text, for previews.
public func plain(_ text: String) -> String {
    var s = text.replacingOccurrences(of: "\n", with: " ")
    s = s.replacingOccurrences(of: "`", with: "")
    s = s.replacingOccurrences(of: #"\*\*(?=\S)(.+?)(?<=\S)\*\*"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"(?<!\w)__(?=\S)([^_\n]*[\s\p{Han}][^_\n]*)(?<=\S)__(?!\w)"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"\[([^\]]*)\]\([^)]*\)?"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"(^|\s)(#{1,6}|[-*])\s"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
    return s.trimmingCharacters(in: .whitespaces)
}

private func boundedPreviewPrefix(_ text: String, maxChars: Int) -> String {
    guard let cut = text.index(text.startIndex, offsetBy: maxChars, limitedBy: text.endIndex),
          cut < text.endIndex else {
        return text
    }
    let prefix = String(text[..<cut])
    if let space = prefix.lastIndex(where: \.isWhitespace),
       prefix.distance(from: prefix.startIndex, to: space) >= maxChars / 2 {
        return String(prefix[..<space]).trimmingCharacters(in: .whitespaces)
    }
    return prefix.trimmingCharacters(in: .whitespaces)
}

/// Bounded single-line literal preview for tool rows (file paths, globs, shell commands).
/// Collapses whitespace and newlines into single spaces and caps length without stripping
/// Markdown characters like `__`, `**`, or `` ` `` (so `Read __init__.py` and `Glob **/*.swift`
/// stay verbatim).
public func literalPreview(_ text: String, maxChars: Int = 240) -> String {
    guard maxChars > 0 else { return "" }
    let trimmed = text.drop(while: \.isWhitespace)
    guard !trimmed.isEmpty else { return "" }
    let rawLimit = maxChars * 2
    let slice: Substring
    if let cut = trimmed.index(trimmed.startIndex, offsetBy: rawLimit, limitedBy: trimmed.endIndex) {
        slice = trimmed[..<cut]
    } else {
        slice = trimmed
    }
    var out = ""
    out.reserveCapacity(min(rawLimit, maxChars + 8))
    var inSpace = false
    for ch in slice {
        if ch.isWhitespace || ch.isNewline {
            if !inSpace && !out.isEmpty {
                out.append(" ")
                inSpace = true
            }
        } else {
            out.append(ch)
            inSpace = false
        }
    }
    let singleLine = out.trimmingCharacters(in: .whitespaces)
    return boundedPreviewPrefix(singleLine, maxChars: maxChars)
}

/// Bounded single-line plain-text preview. Skips leading whitespace and slices large payloads
/// before running Markdown regex stripping so 50 KB recycled seeds never stall the main thread
/// or feed hundreds of mentions into a `.lineLimit(1)` row.
public func plainPreview(_ text: String, maxChars: Int = 240) -> String {
    guard maxChars > 0 else { return "" }
    let trimmed = text.drop(while: \.isWhitespace)
    guard !trimmed.isEmpty else { return "" }
    let rawLimit = maxChars * 2
    let head: String
    if let cut = trimmed.index(trimmed.startIndex, offsetBy: rawLimit, limitedBy: trimmed.endIndex) {
        head = String(trimmed[..<cut])
    } else {
        head = String(trimmed)
    }
    let normalized = head.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    let cleaned = plain(normalized)
    return boundedPreviewPrefix(cleaned, maxChars: maxChars)
}

/// "07:49"
public func clock(_ ts: Double) -> String {
    let c = Calendar.current.dateComponents([.hour, .minute], from: Date(timeIntervalSince1970: ts))
    return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
}

/// Remaining quota for one group of models, as agy's /usage panel reports it.
/// One plan limit: how much is left and when it refills. `key` marks the ones that actually run out.
public struct UsageLimit: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var remaining: Double
    public var reset: Double?
    public var key: Bool
    /// agy reports a window that does not apply to the plan (it never runs out).
    public var disabled: Bool? = nil

    public init(id: String, title: String, remaining: Double, reset: Double? = nil, key: Bool, disabled: Bool? = nil) {
        self.id = id
        self.title = title
        self.remaining = remaining
        self.reset = reset
        self.key = key
        self.disabled = disabled
    }
}

/// One account's limits (Claude Code, Antigravity), key limits first.
public struct UsageAccount: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var plan: String?
    public var limits: [UsageLimit]
    public var note: String?
    public var error: String?
    /// The engine slot the account serves (`claude-code-2`): how the model picker finds its quota.
    public var slot: String? = nil
    public var email: String? = nil
    public var kind: String? = nil
    public var accountId: String? = nil
    /// A sleeping machine's last snapshot, kept up to 24 h.
    public var stale: Bool? = nil
    /// One row per real account, the same key the hub merges accounts by (`accountKey` in swarmd's
    /// src/usage.ts): two machines can each have a "Claude 1", and the hub keeps a sleeping machine's
    /// account next to a live one of the same name. Keyed by name alone, SwiftUI drew the first of two
    /// "Codex" accounts twice.
    public var id: String {
        func low(_ s: String?) -> String? {
            let t = (s ?? "").trimmingCharacters(in: .whitespaces).lowercased()
            return t.isEmpty ? nil : t
        }
        let who = low(email) ?? low(accountId)
        if let kind, kind == "antigravity" || kind == "codex" { return "\(kind):\(who ?? low(name) ?? "")" }
        if let who { return "claude:\(who)" }
        if let note = low(note), note.contains("@") { return "claude:\(note)" }
        return "other:\(low(name) ?? "")"
    }

    public init(
        name: String,
        plan: String? = nil,
        limits: [UsageLimit],
        note: String? = nil,
        error: String? = nil,
        slot: String? = nil,
        email: String? = nil,
        kind: String? = nil,
        accountId: String? = nil,
        stale: Bool? = nil
    ) {
        self.name = name
        self.plan = plan
        self.limits = limits
        self.note = note
        self.error = error
        self.slot = slot
        self.email = email
        self.kind = kind
        self.accountId = accountId
        self.stale = stale
    }
}

public struct Usage: Codable, Hashable, Sendable {
    public var accounts: [UsageAccount]

    public init(accounts: [UsageAccount]) {
        self.accounts = accounts
    }
}

/// One key of agy's settings.json the app can change: a switch, or a choice when `options` is set.
public struct AgySetting: Codable, Identifiable, Hashable, Sendable {
    public struct Option: Codable, Hashable, Sendable {
        public var value: String
        public var label: String

        public init(value: String, label: String) {
            self.value = value
            self.label = label
        }
    }

    public var key: String
    public var label: String
    public var options: [Option]?
    public var on: Bool
    public var choice: String
    public var id: String { key }

    public enum CodingKeys: String, CodingKey { case key, label, options, value }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        label = try c.decode(String.self, forKey: .label)
        options = try c.decodeIfPresent([Option].self, forKey: .options)
        on = (try? c.decode(Bool.self, forKey: .value)) ?? false
        choice = (try? c.decode(String.self, forKey: .value)) ?? ""
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(key, forKey: .key)
        try c.encode(label, forKey: .label)
        try c.encodeIfPresent(options, forKey: .options)
        if options == nil { try c.encode(on, forKey: .value) } else { try c.encode(choice, forKey: .value) }
    }
}

public struct RuntimeSandboxInfo: Codable, Equatable, Sendable {
    public var configured: String
    public var effective: String
    public var available: [String]

    public init(configured: String, effective: String, available: [String]) {
        self.configured = configured
        self.effective = effective
        self.available = available
    }

    /// Ordered selectable choices (`auto` + available concrete backends, plus configured if custom).
    public var selectableChoices: [String] {
        var out: [String] = ["auto"]
        for item in available where !item.isEmpty && !out.contains(item) {
            out.append(item)
        }
        if !configured.isEmpty && !out.contains(configured) {
            out.append(configured)
        }
        return out
    }
}

public struct RuntimeEgressGuardInfo: Codable, Equatable, Sendable {
    public var available: Bool
    public var locked: Bool?

    public init(available: Bool, locked: Bool? = nil) {
        self.available = available
        self.locked = locked
    }
}

public struct RuntimeServiceStatus: Codable, Equatable, Identifiable, Sendable {
    public var id: String { name }
    public var name: String
    public var running: Bool

    public init(name: String, running: Bool) {
        self.name = name
        self.running = running
    }
}

public struct RuntimeDriveStatus: Codable, Equatable, Sendable {
    public var mounted: Bool

    public init(mounted: Bool) {
        self.mounted = mounted
    }
}

public struct RuntimeClaudeGatewayInfo: Codable, Equatable, Identifiable, Sendable {
    public var id: String { slot }
    public var slot: String
    public var model: String?
    public var context: Int?

    public init(slot: String, model: String? = nil, context: Int? = nil) {
        self.slot = slot
        self.model = model
        self.context = context
    }
}

public struct RuntimeSettingsInfo: Codable, Equatable, Sendable {
    public var claudeVersion: String?
    public var codexVersion: String?
    public var gatewayPlugins: [String]?
    public var claudeGateways: [RuntimeClaudeGatewayInfo]?
    public var sandbox: RuntimeSandboxInfo?
    public var egressGuard: RuntimeEgressGuardInfo?
    public var services: [RuntimeServiceStatus]?
    public var drive: RuntimeDriveStatus?

    private enum CodingKeys: String, CodingKey {
        case claudeVersion, codexVersion, gatewayPlugins, claudeGateways, sandbox
        case egressGuard
        case egressGuardSnake = "egress_guard"
        case services, drive
    }

    public init(
        claudeVersion: String? = nil,
        codexVersion: String? = nil,
        gatewayPlugins: [String]? = nil,
        claudeGateways: [RuntimeClaudeGatewayInfo]? = nil,
        sandbox: RuntimeSandboxInfo? = nil,
        egressGuard: RuntimeEgressGuardInfo? = nil,
        services: [RuntimeServiceStatus]? = nil,
        drive: RuntimeDriveStatus? = nil
    ) {
        self.claudeVersion = claudeVersion
        self.codexVersion = codexVersion
        self.gatewayPlugins = gatewayPlugins
        self.claudeGateways = claudeGateways
        self.sandbox = sandbox
        self.egressGuard = egressGuard
        self.services = services
        self.drive = drive
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        claudeVersion = try c.decodeIfPresent(String.self, forKey: .claudeVersion)
        codexVersion = try c.decodeIfPresent(String.self, forKey: .codexVersion)
        gatewayPlugins = try c.decodeIfPresent([String].self, forKey: .gatewayPlugins)
        claudeGateways = try c.decodeIfPresent([RuntimeClaudeGatewayInfo].self, forKey: .claudeGateways)
        sandbox = try c.decodeIfPresent(RuntimeSandboxInfo.self, forKey: .sandbox)
        // Works with both default JSONDecoder ("egress_guard") and API.makeDecoder (.convertFromSnakeCase -> "egressGuard").
        egressGuard = try c.decodeIfPresent(RuntimeEgressGuardInfo.self, forKey: .egressGuard)
            ?? c.decodeIfPresent(RuntimeEgressGuardInfo.self, forKey: .egressGuardSnake)
        services = try c.decodeIfPresent([RuntimeServiceStatus].self, forKey: .services)
        drive = try c.decodeIfPresent(RuntimeDriveStatus.self, forKey: .drive)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(claudeVersion, forKey: .claudeVersion)
        try c.encodeIfPresent(codexVersion, forKey: .codexVersion)
        try c.encodeIfPresent(gatewayPlugins, forKey: .gatewayPlugins)
        try c.encodeIfPresent(claudeGateways, forKey: .claudeGateways)
        try c.encodeIfPresent(sandbox, forKey: .sandbox)
        try c.encodeIfPresent(egressGuard, forKey: .egressGuardSnake)
        try c.encodeIfPresent(services, forKey: .services)
        try c.encodeIfPresent(drive, forKey: .drive)
    }
}

public struct AgyConfig: Codable, Sendable {
    public var version: String
    public var trusted: [String]
    public var settings: [AgySetting]
    public var runtime: RuntimeSettingsInfo?

    public init(version: String, trusted: [String], settings: [AgySetting], runtime: RuntimeSettingsInfo? = nil) {
        self.version = version
        self.trusted = trusted
        self.settings = settings
        self.runtime = runtime
    }
}

/// "3h 14m", "6d 6h": how long until a moment.
public func until(_ ts: Double) -> String {
    let s = Int(ts - Date().timeIntervalSince1970)
    if s <= 0 { return "now" }
    if s < 3600 { return "\(max(1, s / 60))m" }
    if s < 86400 { return "\(s / 3600)h \((s % 3600) / 60)m" }
    return "\(s / 86400)d \((s % 86400) / 3600)h"
}

/// One turn's latency and model calls, from agy's records (the Reasoning sheet's stats).
public struct TurnStats: Codable, Sendable {
    public struct Phases: Codable, Sendable {
        public var pending: Double?
        public var preparing: Double?
        public var firstToken: Double?
        public var working: Double?

        public init(
            pending: Double? = nil,
            preparing: Double? = nil,
            firstToken: Double? = nil,
            working: Double? = nil
        ) {
            self.pending = pending
            self.preparing = preparing
            self.firstToken = firstToken
            self.working = working
        }
    }

    public struct Call: Codable, Sendable, Identifiable {
        public var step: Int
        public var model: String?
        public var ttft: Double?
        public var streaming: Double?
        public var input: Int
        public var cached: Int
        public var output: Int
        public var thinking: Int
        public var prefill: Int?
        public var decode: Int?
        public var id: Int { step }

        public init(
            step: Int,
            model: String? = nil,
            ttft: Double? = nil,
            streaming: Double? = nil,
            input: Int,
            cached: Int,
            output: Int,
            thinking: Int,
            prefill: Int? = nil,
            decode: Int? = nil
        ) {
            self.step = step
            self.model = model
            self.ttft = ttft
            self.streaming = streaming
            self.input = input
            self.cached = cached
            self.output = output
            self.thinking = thinking
            self.prefill = prefill
            self.decode = decode
        }
    }

    public var step: Int
    public var phases: Phases
    public var calls: [Call]

    public init(step: Int, phases: Phases, calls: [Call]) {
        self.step = step
        self.phases = phases
        self.calls = calls
    }
}

/// What a conversation holds and has cost, for the info sheet.
public struct SessionInfo: Codable, Sendable {
    public struct Tokens: Codable, Sendable {
        public var input: Int
        public var cached: Int
        public var output: Int
        public var thinking: Int

        public init(input: Int, cached: Int, output: Int, thinking: Int) {
            self.input = input
            self.cached = cached
            self.output = output
            self.thinking = thinking
        }
    }

    public struct Group: Codable, Hashable, Sendable {
        public var key: String?
        public var name: String
        public var tokens: Int

        public init(key: String? = nil, name: String, tokens: Int) {
            self.key = key
            self.name = name
            self.tokens = tokens
        }
    }

    public struct Context: Codable, Sendable {
        public var used: Int
        public var max: Int
        public var groups: [Group]

        public init(used: Int, max: Int, groups: [Group]) {
            self.used = used
            self.max = max
            self.groups = groups
        }
    }

    /// What the conversation's tokens would have cost on the metered API at the vendors' list
    /// prices, in USD, priced call by call so a session that changed model adds up right. Both
    /// engines run on subscriptions (Claude Max, Google AI Ultra), so it is never a bill.
    /// `estimated` means at least one call ran on a model the runner has no price for.
    public struct Cost: Codable, Sendable {
        public struct Model: Codable, Hashable, Sendable {
            public var name: String
            public var amount: Double
            public var estimated: Bool

            public init(name: String, amount: Double, estimated: Bool) {
                self.name = name
                self.amount = amount
                self.estimated = estimated
            }
        }

        public struct Group: Codable, Hashable, Sendable {
            public var key: String
            public var name: String
            public var amount: Double

            public init(key: String, name: String, amount: Double) {
                self.key = key
                self.name = name
                self.amount = amount
            }
        }

        public var total: Double
        public var estimated: Bool
        public var models: [Model]
        public var groups: [Group]

        public init(total: Double, estimated: Bool, models: [Model], groups: [Group]) {
            self.total = total
            self.estimated = estimated
            self.models = models
            self.groups = groups
        }
    }

    /// Metered API-equivalent cost over the rolling 48-hour window (`cost_48h` in runner.py),
    /// merged across any same-agent retired sessions within the last 48 hours so recycling does
    /// not zero out the card's 48h spend.
    public struct Cost48h: Codable, Sendable {
        public var start: Double
        public var end: Double
        public var total: Double
        public var estimated: Bool
        public var calls: Int
        public var cacheHit: Double?
        public var tokens: Tokens?
        public var models: [Cost.Model]
        public var groups: [Cost.Group]
        /// 24 × 2-hour USD spend buckets across `[start, end]`, oldest first.
        public var buckets: [Double]

        public init(
            start: Double,
            end: Double,
            total: Double,
            estimated: Bool,
            calls: Int,
            cacheHit: Double? = nil,
            tokens: Tokens? = nil,
            models: [Cost.Model],
            groups: [Cost.Group],
            buckets: [Double]
        ) {
            self.start = start
            self.end = end
            self.total = total
            self.estimated = estimated
            self.calls = calls
            self.cacheHit = cacheHit
            self.tokens = tokens
            self.models = models
            self.groups = groups
            self.buckets = buckets
        }
    }

    /// Where the agent's working time went (the time between your messages left out).
    public struct Time: Codable, Sendable {
        public struct Group: Codable, Hashable, Sendable {
            public var key: String
            public var name: String
            public var seconds: Double

            public init(key: String, name: String, seconds: Double) {
                self.key = key
                self.name = name
                self.seconds = seconds
            }
        }

        public var total: Double
        public var runs: Int
        public var groups: [Group]

        public init(total: Double, runs: Int, groups: [Group]) {
            self.total = total
            self.runs = runs
            self.groups = groups
        }
    }

    /// Binary working vs idle intervals over the past 48 hours (`activity_48h` in runner.py).
    public struct Activity48h: Codable, Hashable, Sendable {
        public struct Wake: Codable, Hashable, Sendable {
            public var ts: Double
            /// `"user"`, `"peer"`, `"timer"`, or `"system"`.
            public var kind: String

            public init(ts: Double, kind: String) {
                self.ts = ts
                self.kind = kind
            }
        }

        public var start: Double
        public var end: Double
        public var workingSeconds: Double
        /// Each element is `[startUnix, endUnix]`.
        public var intervals: [[Double]]
        /// Context compaction timestamps (Unix seconds) within `[start, end]`.
        public var compactions: [Double]?
        /// Idle cold-session recycle timestamps (Unix seconds) within `[start, end]`.
        public var recycles: [Double]?
        /// Turn-starting wake events within `[start, end]`.
        public var wakes: [Wake]?
        /// Downsampled `[tsUnix, contextTokens]` points across `[start, end]`.
        public var contextSeries: [[Double]]?

        public init(
            start: Double,
            end: Double,
            workingSeconds: Double,
            intervals: [[Double]],
            compactions: [Double]? = nil,
            recycles: [Double]? = nil,
            wakes: [Wake]? = nil,
            contextSeries: [[Double]]? = nil
        ) {
            self.start = start
            self.end = end
            self.workingSeconds = workingSeconds
            self.intervals = intervals
            self.compactions = compactions
            self.recycles = recycles
            self.wakes = wakes
            self.contextSeries = contextSeries
        }
    }

    /// Synchronized 72-hour scrollable telemetry (`timeline_72h` in runner.py):
    /// clock-hour + 15-minute + 5-minute API-equivalent USD spend buckets, categorized call dots,
    /// context curve, activity intervals, wakes, compactions, and hub-injected recycles.
    public struct Timeline72h: Codable, Hashable, Sendable {
        public struct CallDot: Codable, Hashable, Sendable {
            public var ts: Double
            public var cat: String
            public var n: Int

            public init(ts: Double, cat: String, n: Int) {
                self.ts = ts
                self.cat = cat
                self.n = n
            }
        }

        public var start: Double
        public var end: Double
        public var bucketSeconds: Double
        /// 72 clock-hour-aligned USD spend buckets across `[start, end]`, oldest first.
        public var hourlySpend: [Double]
        /// 72 clock-hour-aligned model call counts across `[start, end]`, oldest first.
        public var hourlyCalls: [Int]?
        /// 15-minute aligned start timestamp (288 buckets across 72h).
        public var fineStart: Double?
        public var fineBucketSeconds: Double?
        /// 288 15-minute USD spend buckets across 72h, oldest first.
        public var spend15m: [Double]?
        /// 288 15-minute call counts across 72h, oldest first.
        public var calls15m: [Int]?
        /// 5-minute aligned start timestamp (72 buckets across last 6h).
        public var spend5mStart: Double?
        /// 72 5-minute USD spend buckets across last 6h, oldest first.
        public var spend5m: [Double]?
        /// 72 5-minute call counts across last 6h, oldest first.
        public var calls5m: [Int]?
        /// 1-minute aligned start timestamp (60 buckets across last 1h).
        public var spend1mStart: Double?
        /// 60 1-minute USD spend buckets across last 1h, oldest first.
        public var spend1m: [Double]?
        /// 60 1-minute call counts across last 1h, oldest first.
        public var calls1m: [Int]?
        /// Minute-binned categorized call dots (`user`, `wake`, `message`, `shell`, `file`, `board`, `thought`, `error`).
        public var callDots: [CallDot]?
        public var spend24h: Double
        public var spend72h: Double
        public var estimated: Bool
        public var cacheHit24h: Double?
        public var workingSeconds24h: Double
        public var workingSeconds72h: Double
        public var intervals: [[Double]]
        public var compactions: [Double]?
        public var recycles: [Double]?
        public var wakes: [Activity48h.Wake]?
        public var contextSeries: [[Double]]?

        public init(
            start: Double,
            end: Double,
            bucketSeconds: Double,
            hourlySpend: [Double],
            hourlyCalls: [Int]? = nil,
            fineStart: Double? = nil,
            fineBucketSeconds: Double? = nil,
            spend15m: [Double]? = nil,
            calls15m: [Int]? = nil,
            spend5mStart: Double? = nil,
            spend5m: [Double]? = nil,
            calls5m: [Int]? = nil,
            spend1mStart: Double? = nil,
            spend1m: [Double]? = nil,
            calls1m: [Int]? = nil,
            callDots: [CallDot]? = nil,
            spend24h: Double,
            spend72h: Double,
            estimated: Bool,
            cacheHit24h: Double? = nil,
            workingSeconds24h: Double,
            workingSeconds72h: Double,
            intervals: [[Double]],
            compactions: [Double]? = nil,
            recycles: [Double]? = nil,
            wakes: [Activity48h.Wake]? = nil,
            contextSeries: [[Double]]? = nil
        ) {
            self.start = start
            self.end = end
            self.bucketSeconds = bucketSeconds
            self.hourlySpend = hourlySpend
            self.hourlyCalls = hourlyCalls
            self.fineStart = fineStart
            self.fineBucketSeconds = fineBucketSeconds
            self.spend15m = spend15m
            self.calls15m = calls15m
            self.spend5mStart = spend5mStart
            self.spend5m = spend5m
            self.calls5m = calls5m
            self.spend1mStart = spend1mStart
            self.spend1m = spend1m
            self.calls1m = calls1m
            self.callDots = callDots
            self.spend24h = spend24h
            self.spend72h = spend72h
            self.estimated = estimated
            self.cacheHit24h = cacheHit24h
            self.workingSeconds24h = workingSeconds24h
            self.workingSeconds72h = workingSeconds72h
            self.intervals = intervals
            self.compactions = compactions
            self.recycles = recycles
            self.wakes = wakes
            self.contextSeries = contextSeries
        }
    }

    /// Forward-looking triggers that will wake this agent (`board.triggersFor` in hub).
    public struct Triggers: Codable, Hashable, Sendable {
        public struct ScheduledWake: Codable, Identifiable, Hashable, Sendable {
            public var id: Int
            public var at: Double
            public var channel: String
            public var title: String
            public var sender: String
            public var selfWake: Bool

            public init(id: Int, at: Double, channel: String, title: String, sender: String, selfWake: Bool) {
                self.id = id
                self.at = at
                self.channel = channel
                self.title = title
                self.sender = sender
                self.selfWake = selfWake
            }
        }

        public struct Subscription: Codable, Hashable, Sendable {
            public var channel: String
            public var sender: String
            public var once: Bool
            public var created: Double

            public init(channel: String, sender: String, once: Bool, created: Double) {
                self.channel = channel
                self.sender = sender
                self.once = once
                self.created = created
            }
        }

        public var activeTriggers: Int?
        public var scheduledWakes: [ScheduledWake]
        public var subscriptions: [Subscription]

        public init(scheduledWakes: [ScheduledWake], subscriptions: [Subscription]) {
            self.scheduledWakes = scheduledWakes
            self.subscriptions = subscriptions
        }
    }

    /// Latency and throughput summary across model calls (`perf_summary` in runner.py).
    public struct Perf: Codable, Hashable, Sendable {
        public var sampleCalls: Int
        public var ttftP50: Double?
        public var ttftAvg: Double?
        public var ttftP95: Double?
        public var decode: Int?
        public var decodeP50: Int?
        public var prefill: Int?
        public var avgInput: Int?
        public var avgNew: Int?
        public var avgOutput: Int?

        public init(
            sampleCalls: Int,
            ttftP50: Double? = nil,
            ttftAvg: Double? = nil,
            ttftP95: Double? = nil,
            decode: Int? = nil,
            decodeP50: Int? = nil,
            prefill: Int? = nil,
            avgInput: Int? = nil,
            avgNew: Int? = nil,
            avgOutput: Int? = nil
        ) {
            self.sampleCalls = sampleCalls
            self.ttftP50 = ttftP50
            self.ttftAvg = ttftAvg
            self.ttftP95 = ttftP95
            self.decode = decode
            self.decodeP50 = decodeP50
            self.prefill = prefill
            self.avgInput = avgInput
            self.avgNew = avgNew
            self.avgOutput = avgOutput
        }
    }

    public var id: String
    public var title: String? = nil
    public var cwd: String?
    public var source: String?
    public var model: String?
    public var modelName: String?
    public var created: Double?
    public var updated: Double?
    public var messages: Int
    public var steps: Int
    public var calls: Int?
    public var tokens: Tokens?
    public var context: Context?
    public var time: Time?
    public var cost: Cost?
    public var cost48h: Cost48h?
    public var activity48h: Activity48h?
    public var timeline72h: Timeline72h?
    public var triggers: Triggers?
    public var perf: Perf?

    public init(
        id: String,
        title: String? = nil,
        cwd: String? = nil,
        source: String? = nil,
        model: String? = nil,
        modelName: String? = nil,
        created: Double? = nil,
        updated: Double? = nil,
        messages: Int,
        steps: Int,
        calls: Int? = nil,
        tokens: Tokens? = nil,
        context: Context? = nil,
        time: Time? = nil,
        cost: Cost? = nil,
        cost48h: Cost48h? = nil,
        activity48h: Activity48h? = nil,
        timeline72h: Timeline72h? = nil,
        triggers: Triggers? = nil,
        perf: Perf? = nil
    ) {
        self.id = id
        self.title = title
        self.cwd = cwd
        self.source = source
        self.model = model
        self.modelName = modelName
        self.created = created
        self.updated = updated
        self.messages = messages
        self.steps = steps
        self.calls = calls
        self.tokens = tokens
        self.context = context
        self.time = time
        self.cost = cost
        self.cost48h = cost48h
        self.activity48h = activity48h
        self.timeline72h = timeline72h
        self.triggers = triggers
        self.perf = perf
    }
}

/// "8.2K", "160K", "5.4M", "85M": a token count in at most three digits.
public func compact(_ n: Int) -> String {
    func short(_ v: Double, _ unit: String) -> String {
        v < 9.95 ? String(format: "%.1f%@", v, unit) : String(format: "%.0f%@", v, unit)
    }
    if n < 1000 { return "\(n)" }
    if n < 999_500 { return short(Double(n) / 1000, "K") }
    return short(Double(n) / 1_000_000, "M")
}

/// "$12", "$1.24", "$0.42", "$0.042", "<$0.001": a sum in dollars in three digits at most, never a
/// flat "$0.00" for a session that did cost something. `estimated` prices it with a leading tilde.
public func money(_ amount: Double, estimated: Bool = false) -> String {
    let tilde = estimated ? "~" : ""
    if amount <= 0 { return "\(tilde)$0" }
    if amount < 0.001 { return "<$0.001" }
    let digits = amount >= 10 ? 0 : amount >= 0.1 ? 2 : 3
    return tilde + "$" + String(format: "%.\(digits)f", amount)
}

/// "Nov 21, 09:20"
public func stamp(_ ts: Double) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "MMM d, HH:mm"
    return f.string(from: Date(timeIntervalSince1970: ts))
}


extension Lossy: Sendable where T: Sendable {}
