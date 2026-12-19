import AgentixCore
import Foundation

/// One conversation as swarmd / the runner lists it.
struct SessionSummary: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var title: String
    var cwd: String? = nil
    var source: String? = nil
    var working: Bool
    /// What the avatar shows: speaking, working or idle (`Session.pose` in the runner).
    var pose: String? = nil
    var waitingOnYou: Bool
    /// Flat pin state: `"none"`, `"toplevel"`, or `"<host_agent_name>"` (1-level nesting max).
    var pin: String? = nil
    /// Manual sibling order within the pin level (`pin_order ASC, name ASC`).
    var pinOrder: Double? = nil
    /// Server-synced fold state (meaningful only when `pin == "toplevel"`).
    var pinFolded: Bool? = nil
    /// Whether this agent holds active channel subscriptions.
    var hasSubs: Bool? = nil
    /// Earliest upcoming scheduled wake-up (unix seconds), if any.
    var nextWake: Double? = nil
    var updated: Double
    var sortAt: Double? = nil
    var unreadAt: Double? = nil
    var readAt: Double? = nil
    var preview: String
    var model: String? = nil
    /// Subagents it started that are at work now.
    var subagents: Int? = nil
    /// The badge picked by hand (glyph and color); nil means the app picks (`Looks`).
    var shape: String? = nil
    var color: String? = nil
    /// Started inside another agent's tool call (agy's invoke_subagent / Claude Agent): read-only, never pinned.
    var subagent: Bool? = nil

    var isSubagent: Bool { subagent == true }
    var pinValue: String { pin.flatMap { $0.isEmpty ? nil : $0 } ?? "none" }
    var isPinned: Bool { pinValue != "none" }
    var isPinnedTopLevel: Bool { pinValue == "toplevel" }
    /// Host agent board name when pinned under a top-level host, nil otherwise.
    var pinHostName: String? {
        let p = pinValue
        return (p == "none" || p == "toplevel") ? nil : p
    }
    var isFolded: Bool { pinFolded == true }

    /// Stable sort/display timestamp; `updated` before the runner has one.
    var effectiveSortAt: Double {
        if let sortAt, sortAt > 0 { return sortAt }
        return updated
    }

    var serverUnread: Bool { (unreadAt ?? 0) > (readAt ?? 0) }

    var folderName: String? {
        guard let cwd, !cwd.isEmpty else { return nil }
        return (cwd as NSString).lastPathComponent
    }
}

/// One full-text message match returned by `GET /v1/search`.
struct SearchHit: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var title: String
    var snippet: String
    var ts: Double
}

struct ToolArtifact: Codable, Hashable, Sendable {
    var name: String?
    var relPath: String?
    var kind: String?
    var summary: String?
    var userFacing: Bool?
    var requestFeedback: Bool?
    var url: String?
}

/// Lossless Codable JSON container for structured tool payloads (`tool.msg`, cards, card_design).
enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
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

    func encode(to encoder: Encoder) throws {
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

    var anyObject: Any {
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

struct ToolInfo: Codable, Hashable, Sendable {
    var name: String?
    var status: String?
    var verb: String?
    var icon: String?
    var summary: String?
    /// The step as a phrase while it runs and once it is done, written by the runner.
    var doing: String?
    var done: String?
    /// The row's action while running and once done ("Reading chat", "Read chat") and its key detail
    /// ("家庭群, last 40 messages"), written by the runner (runner/tools.py).
    var act: [String]?
    var detail: String?
    var command: String?
    var cwd: String?
    var output: String?
    var exit: Int?
    var args: String?
    var post: String?
    /// The posts a read_board step returned, as the runner split them.
    var posts: [BoardReadPost]?
    var member: String?
    /// Seconds from start to end, once the step finished.
    var secs: Double?
    /// Present on write_file / edit_file steps carrying ArtifactMetadata.
    var artifact: ToolArtifact?
    /// Structured explicit-messaging payload (`user_message`, `update_message`, `no_reply_needed`).
    var msg: JSONValue?

    var running: Bool { status == "running" }
}

/// One post a read_board step returned.
struct BoardReadPost: Codable, Hashable, Sendable {
    var seq: Int?
    var agent: String?
    var text: String?
    var done: Bool?
}

/// An image or media attachment on a transcript item.
struct MediaItem: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var mime: String
    var url: String
    var thumbUrl: String?
    /// The picture's size as shown and a hash of its bytes (`ChatMediaCache` keeps it on disk under it),
    /// from the runner; the transcript sizes the picture's box from them before it loads.
    var w: Int? = nil
    var h: Int? = nil
    var key: String? = nil

    var isImage: Bool { mime.hasPrefix("image/") }
}

/// One entry of a transcript: a message, a thought, a tool step, a note.
struct Item: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var ord: Double
    var kind: String
    var text: String?
    var ts: Double?
    var live: Bool?
    var queued: Bool?
    /// Codex task boundary on a user or inbox item. False for steers and additional posts.
    var turnStart: Bool?
    var sender: String?
    /// On an inbox item: a subagent's report back to this agent (drawn as its hollow clone).
    var subagent: Bool?
    /// On an inbox item: the post's number and channel (channel nil for the agent's own) and its title.
    var seq: Int?
    var channel: String?
    var title: String?
    /// What started a turn that the user did not: on an inbox item "wake" (a post the agent wrote for later to itself);
    /// on a "wake" item "timer" or "task" (its own schedule fired, a background job of its own reported).
    var source: String?
    /// On an inbox item: legacy first-turn brief flag (historical transcripts).
    var brief: Bool?
    /// On an inbox item: the user's quoted words forwarded by another agent; renders as a user bubble.
    var cite: String?
    /// Optional source post reference when `cite` expanded a recorded post.
    var citeRef: String?
    var attachments: [String]?
    var media: [MediaItem]?
    var tool: ToolInfo?
    /// Set by the app on a message the runner has not confirmed: "sending" or "failed".
    var local: String?
    /// On your message: agy's time to first token, in seconds, for the first model call after it.
    var ttft: Double?
    /// On your message, from agy's times: the runner taking it until agy recorded it, and from then until
    /// agy made the model call.
    var pendingSecs: Double?
    var prepSecs: Double?
    /// On your message the runner holds for a running turn: agy takes it only at its next step (behind),
    /// Claude Code or Codex took it in but read it after the model call in flight (held). The page shows
    /// it waiting behind that step, not as stuck.
    var behind: Bool?
    var held: Bool?
    /// On an event item (`kind == "event"`): subtype ("compacted", "recycled", "moved", "card_action") and metadata.
    var event: String? = nil
    var meta: JSONValue? = nil

    var body: String { text ?? "" }

    /// What the send card reads off your message (trackSend in app.js). A field the runner dropped is
    /// left out, so the page sees it cleared.
    var sendPhaseFields: [String: Any] {
        var out: [String: Any] = [:]
        if let v = ttft { out["ttft"] = v }
        if let v = pendingSecs { out["pendingSecs"] = v }
        if let v = prepSecs { out["prepSecs"] = v }
        if behind == true { out["behind"] = true }
        if held == true { out["held"] = true }
        return out
    }
    var isStep: Bool { kind == "tool" || kind == "thought" }

    /// Plain readable text for explicit `user_message` tool items (mirrors `runner/messaging.py:user_message_text`).
    var userMessageText: String? {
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
}

struct QuestionOption: Codable, Hashable, Sendable {
    var id: String?
    var name: String?
    var recommended: Bool?
}

/// One question of a form the agent is waiting on (agy's ask_question can ask several at once).
struct QuestionItem: Codable, Hashable, Sendable {
    var key: String
    var title: String
    var multi: Bool?
    var options: [QuestionOption]
    /// The field for a free-form answer, when the question takes one.
    var other: String?
}

struct Question: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var title: String
    var options: [QuestionOption]
    var questions: [QuestionItem]?
}

struct ModelInfo: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var name: String?
    var label: String { name ?? prettyModel(id) }
}

/// An agent that interacted with a conversation (or a built-in running subagent),
/// returned by `GET /v1/sessions/<id>/peers`.
struct PeerAgent: Codable, Identifiable, Hashable, Sendable {
    var name: String
    var displayName: String? = nil
    var briefTitle: String? = nil
    var session: String? = nil
    var state: String
    var pose: String? = nil
    var shape: String? = nil
    var color: String? = nil
    var lastTs: Double? = nil
    var spawnedBy: String? = nil
    var lastWork: Double? = nil
    var direct: Bool? = nil
    var subagent: Bool? = nil
    /// For a built-in subagent: its parent conversation id, step count, start time, and current activity.
    var parent: String? = nil
    var parentConversation: String? = nil
    var steps: Int? = nil
    var since: Double? = nil
    var activity: String? = nil

    var id: String { session ?? name }
    var isSubagent: Bool { subagent == true }
    /// What the app calls this agent everywhere (never its raw id when a display name or brief exists).
    var label: String { [displayName, brief].compactMap { $0 }.first { !$0.isEmpty } ?? name }
    var brief: String? { briefTitle.flatMap { $0.isEmpty ? nil : $0 } }
    /// The line under the name: the brief title, unless it already is the name.
    var subtitle: String? { brief == label ? nil : brief }
    /// Activity timestamp for ordering and relative-time display.
    var effectiveTs: Double {
        if let lastTs, lastTs > 0 { return lastTs }
        return since ?? 0
    }
}

/// What an agent reports of its own work with the board's `progress` tool: groups of steps.
/// A conversation's progress: its engine's latest checklist (agy's update_steps, Claude Code's TodoWrite,
/// Codex's update_plan), read by the runner from the transcript.
struct WorkProgress: Codable, Hashable, Sendable {
    struct Step: Codable, Identifiable, Hashable, Sendable {
        var id: String
        var title: String
        /// "pending", "working", "completed" or "cancelled".
        var status: String
    }

    struct Group: Codable, Hashable, Sendable {
        var steps: [Step]
    }

    var updated: Double?
    var groups: [Group]

    var isEmpty: Bool { groups.allSatisfy { $0.steps.isEmpty } }

    /// The same shape as JSON values, for the web transcript.
    var json: Any {
        (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(self))) ?? NSNull()
    }
}

/// Notices beside the working avatar that the engine itself reported (Codex's retry backoff; runner `Store.notices`).
struct LiveSummary: Codable, Hashable, Sendable {
    struct Entry: Codable, Hashable, Sendable {
        var seq: Int
        var ts: Double
        var text: String
    }

    var turnId: String
    var entries: [Entry]

    var json: Any {
        (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(self))) ?? NSNull()
    }
}

struct ArtifactSummary: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var relPath: String
    var kind: String
    var summary: String?
    var updatedAt: String?
    var mtime: Double?
    var size: Int?
    var userFacing: Bool?
    var requestFeedback: Bool?
    var approved: Bool?
    var approvedAt: Double?
    var url: String?
    /// Absolute filesystem path for non-`~/artifacts/` workspace/repo outputs (opens in `FileViewer`).
    var path: String? = nil
    /// Machine holding `path`, if known.
    var machine: String? = nil

    private enum CodingKeys: String, CodingKey {
        case id, name, relPath, kind, summary, updatedAt, mtime, size
        case userFacing, requestFeedback, approved, approvedAt, url, path, machine
    }

    init(id: String, name: String, relPath: String, kind: String, summary: String? = nil,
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

    init(from decoder: Decoder) throws {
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
    var opensAsFile: Bool {
        guard let path, !path.isEmpty else { return false }
        if let url, url.contains("/artifacts/") { return false }
        return true
    }

    var needsReview: Bool { (requestFeedback ?? false) && !(approved ?? false) }

    var symbolName: String {
        switch kind {
        case "html": "chevron.left.forwardslash.chevron.right"
        case "image": "photo"
        case "markdown": "doc.text"
        default: "doc"
        }
    }

    /// Cache-busted API path for `swarm://api/...` so edits never serve stale bytes.
    var versionedURL: String? {
        guard let url, !url.isEmpty else { return nil }
        if let mtime, mtime > 0 {
            let sep = url.contains("?") ? "&" : "?"
            return "\(url)\(sep)v=\(Int(mtime))"
        }
        return url
    }
}

struct ArtifactListResponse: Decodable, Sendable {
    var boot: String?
    var seq: Int?
    var session: String?
    var artifacts: [ArtifactSummary]
}

struct ArtifactDetailResponse: Decodable, Sendable {
    var artifact: ArtifactSummary
    var content: String?
    var mime: String?
}

struct ArtifactFeedbackResponse: Decodable, Sendable {
    var ok: Bool?
    var mode: String?
    var artifact: ArtifactSummary?
    var item: Item?
}

/// One task a conversation is waiting on in the background (subagent, background command, workflow).
struct BackgroundTask: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var kind: String?
    var title: String
    var since: Double? = nil
    var stepId: String? = nil
    var conversation: String? = nil
}

/// What changes about a conversation besides its transcript.
struct SessionState: Codable, Hashable, Sendable {
    var id: String
    var title: String
    var cwd: String? = nil
    var source: String? = nil
    /// For a built-in subagent, the parent conversation id.
    var swarm: String? = nil
    var working: Bool
    var pose: String? = nil
    var waitingOnYou: Bool
    var pin: String? = nil
    var pinOrder: Double? = nil
    var pinFolded: Bool? = nil
    var hasSubs: Bool? = nil
    var updated: Double
    var sortAt: Double? = nil
    var unreadAt: Double? = nil
    var readAt: Double? = nil
    var preview: String
    var model: String? = nil
    var subagents: Int? = nil
    var shape: String? = nil
    var color: String? = nil
    var models: [ModelInfo]? = nil
    /// The engine slot (account) the conversation runs on: `claude-code-2`, `antigravity`, `codex`.
    var account: String? = nil
    var question: Question? = nil
    var canSend: Bool? = nil
    /// Set by the hub when it answers from its own copy because the conversation's machine is off.
    var offline: Bool? = nil
    var subagent: Bool? = nil
    /// Earliest upcoming scheduled wake-up (unix seconds), from board post(at) or agy schedule.
    var nextWake: Double? = nil
    /// Intent title of the earliest scheduled board wake-up, if any.
    var nextWakeTitle: String? = nil
    /// Background subagents, commands, or workflows this conversation is waiting on.
    var backgroundTasks: [BackgroundTask]? = nil

    var isSubagent: Bool { subagent == true }

    var summary: SessionSummary {
        SessionSummary(id: id, title: title, cwd: cwd, source: source, working: working,
                       pose: pose, waitingOnYou: waitingOnYou, pin: pin, pinOrder: pinOrder, pinFolded: pinFolded,
                       hasSubs: hasSubs, nextWake: nextWake, updated: updated,
                       sortAt: sortAt, unreadAt: unreadAt, readAt: readAt,
                       preview: preview, model: model, subagents: subagents, shape: shape, color: color,
                       subagent: subagent)
    }
}

/// A conversation with its transcript, as GET /v1/sessions/<id> returns it.
struct SessionDetail: Sendable, Equatable {
    var state: SessionState
    var items: [Item]
    var artifacts: [ArtifactSummary] = []
    var progress: WorkProgress? = nil
    var liveSummary: LiveSummary? = nil
    /// Server-side pagination state (false when talking to an older runner that returns all items).
    var hasOlder: Bool = false
    var oldestId: String?

    /// State can survive a gap in the item stream. Check the actual reply, since an
    /// unrelated tool delta cannot account for a new preview, and unread can lag idle.
    func missingUpdate(_ next: SessionState, receivedItems: Bool, progress: WorkProgress?) -> Bool {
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

    mutating func apply(upsert: [Item], remove: [String]) {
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
    mutating func dropStaleLiveErrors() {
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
    mutating func dropEchoes() {
        func key(_ it: Item) -> String {
            "\((it.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines))#\(it.media?.count ?? it.attachments?.count ?? 0)"
        }
        let early = items.filter { $0.kind == "user" && $0.queued != true && ($0.local != nil || $0.live == true) }
        guard !early.isEmpty else { return }
        var saved = items.filter { $0.kind == "user" && $0.local == nil && $0.live != true && $0.ts != nil }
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

    /// Prepends an older page fetched via `?before=<oldest_id>`, deduplicating by id and keeping chronological order.
    mutating func prepend(_ older: [Item], hasOlder: Bool, oldestId: String?) {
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
}

/// One account of an engine (a Claude Code login slot, an Antigravity Google account) and its models.
struct EngineAccount: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var family: String?
    var accountId: String?
    var name: String
    var email: String?
    var models: [ModelInfo]
    var model: String?

    enum CodingKeys: String, CodingKey {
        case id, family
        case accountId = "account_id"
        case name, email, models, model
    }

    var isClaude: Bool {
        if let f = family?.lowercased() { return f == "claude-code" || f == "claude" || f.hasPrefix("claude-") }
        return id == "claude" || id.hasPrefix("claude-")
    }

    /// A Claude Code account on another provider's model through the gateway (Kimi, GLM): its own family, no plan.
    var isGateway: Bool {
        guard let f = family?.lowercased() else { return false }
        return f.hasPrefix("claude-") && f != "claude-code"
    }

    var isAntigravity: Bool {
        if let f = family?.lowercased() { return f == "antigravity" || f == "agy" }
        return id == "antigravity" || id.hasPrefix("antigravity-")
    }

    var isCodex: Bool {
        if let f = family?.lowercased() { return f == "codex" || f == "openai" }
        return id == "codex" || id.hasPrefix("codex-")
    }
}

typealias ClaudeEngine = EngineAccount

struct Meta: Codable, Sendable {
    var models: [ModelInfo]
    var model: String?
    /// Unified list of every configured engine-account across all engine families.
    var engines: [EngineAccount]?
    /// Every Claude Code account the runner serves (one per login slot).
    var claudeEngines: [EngineAccount]?
    /// Every Antigravity account the runner serves (one per Google login).
    var agyEngines: [EngineAccount]?
    /// Every Codex (ChatGPT subscription) account the runner serves.
    var codexEngines: [EngineAccount]?
    /// The main machine's name.
    var machine: String?
    /// Whether "Message While Working" steers by default (false = queue; defaults true).
    var steering: Bool?

    // A session can omit its catalog in a state update. Stay within its engine family.
    func fallbackModels(for source: String?) -> [ModelInfo]? {
        switch source {
        case "codex": resolvedCodexEngines.first?.models
        case "claude": resolvedClaudeEngines.first?.models
        default: models
        }
    }

    var resolvedAgyEngines: [EngineAccount] {
        if let unified = engines, !unified.isEmpty {
            let list = unified.filter(\.isAntigravity)
            if !list.isEmpty { return list }
        }
        return agyEngines ?? []
    }

    var resolvedClaudeEngines: [EngineAccount] {
        if let unified = engines, !unified.isEmpty {
            let list = unified.filter(\.isClaude)
            if !list.isEmpty { return list }
        }
        return claudeEngines ?? []
    }

    var resolvedCodexEngines: [EngineAccount] {
        if let unified = engines, !unified.isEmpty {
            let list = unified.filter(\.isCodex)
            if !list.isEmpty { return list }
        }
        return codexEngines ?? []
    }
}

struct SessionList: Codable, Sendable {
    var boot: String
    var seq: Int
    /// All pinned sessions (both `toplevel` and 1-level children), returned by `GET /v1/sessions?v=2`.
    var sessions: [SessionSummary]
    /// Board id by conversation id, for conversations that are board agents (added by swarmd).
    var agents: [String: String]?
    /// The app's shared settings (Settings > General and Display) as swarmd keeps them; only keys someone set.
    var prefs: [String: PrefValue]?

    enum CodingKeys: String, CodingKey { case boot, seq, sessions, agents, appPrefs }

    /// Only the rows are required: an extra the app cannot read is dropped, so one odd field never takes the list down.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        boot = (try? c.decode(String.self, forKey: .boot)) ?? ""
        seq = (try? c.decode(Int.self, forKey: .seq)) ?? 0
        sessions = try c.decode(Lossy<SessionSummary>.self, forKey: .sessions).items
        agents = try? c.decodeIfPresent([String: String].self, forKey: .agents)
        prefs = (try? c.decodeIfPresent(LossyDict<PrefValue>.self, forKey: .appPrefs))?.items
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(boot, forKey: .boot)
        try c.encode(seq, forKey: .seq)
        try c.encode(sessions, forKey: .sessions)
        try c.encodeIfPresent(agents, forKey: .agents)
        try c.encodeIfPresent(prefs, forKey: .appPrefs)
    }
}

/// An array whose unreadable elements are skipped instead of failing the whole array.
struct Lossy<T: Decodable>: Decodable {
    var items: [T]
    init(from decoder: Decoder) throws {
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
struct LossyDict<T: Decodable>: Decodable {
    var items: [String: T]
    init(from decoder: Decoder) throws {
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
enum PrefValue: Codable, Equatable, Sendable {
    case bool(Bool), number(Double), string(String)

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else { self = .string(try c.decode(String.self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        }
    }

    var any: Any {
        switch self {
        case .bool(let b): b
        case .number(let n): n
        case .string(let s): s
        }
    }
}

struct DetailResponse: Decodable, Sendable {
    var boot: String
    var seq: Int
    var detail: SessionDetail
    var peers: [PeerAgent]?

    private enum Keys: String, CodingKey { case boot, seq, session, hasOlder, oldestId, peers }
    private struct Extra: Decodable {
        var items: [Item]
        var artifacts: [ArtifactSummary]?
        var progress: WorkProgress?
        var liveSummary: LiveSummary?
        var peers: [PeerAgent]?
    }

    init(from decoder: Decoder) throws {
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
struct ServerEvent: Decodable, Sendable {
    var type: String?
    var seq: Int?
    var boot: String?
    var session: String?
    var upsert: [Item]?
    var remove: [String]?
    var state: SessionState?
    var id: String?
    var title: String?
    var peers: [PeerAgent]?
    var artifacts: [ArtifactSummary]?
    var progress: WorkProgress?
    var liveSummary: LiveSummary?
}

/// A photo or file waiting in the composer.
struct Attachment: Identifiable, Hashable, Sendable {
    let id = UUID()
    var name: String
    var mime: String
    var data: Data

    var isImage: Bool { mime.hasPrefix("image/") }
}

/// gemini-3.8-flash-low reads as Gemini 3.8 Flash (Low).
func prettyModel(_ id: String) -> String {
    var parts = id.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }
    if let last = parts.last, ["Low", "Medium", "High", "Xhigh", "Minimal"].contains(last), parts.count > 1 {
        parts.removeLast()
        return parts.joined(separator: " ") + " (\(last == "Xhigh" ? "XHigh" : last))"
    }
    return parts.joined(separator: " ")
}

/// agy lists one model per effort ("Gemini 4 Neon (High)"); the app shows a model and its effort as two choices.
struct ModelFamily: Hashable {
    struct Variant: Hashable {
        var effort: String?
        var value: String
    }

    static let efforts = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
    static func effortLabel(_ key: String?) -> String {
        switch key {
        case "xhigh": "Extra"
        case let k?: k.prefix(1).uppercased() + k.dropFirst()
        case nil: ""
        }
    }

    var name: String
    var variants: [Variant]

    /// Families in the given order, variants low to high. `label` is agy's display name for the id.
    static func group(_ models: [(value: String, label: String)]) -> [ModelFamily] {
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
    func closest(to effort: String?) -> Variant {
        guard let want = efforts(effort) else { return variants.last! }
        return variants.min { a, b in
            let da = abs((Self.efforts.firstIndex(of: a.effort ?? "") ?? want) - want)
            let db = abs((Self.efforts.firstIndex(of: b.effort ?? "") ?? want) - want)
            return da != db ? da < db : (Self.efforts.firstIndex(of: a.effort ?? "") ?? 0) > (Self.efforts.firstIndex(of: b.effort ?? "") ?? 0)
        }!
    }

    private func efforts(_ effort: String?) -> Int? { effort.flatMap { Self.efforts.firstIndex(of: $0) } }
}

/// now, 5m, 3h, 2d: how long ago, as short as the list needs.
func ago(_ ts: Double) -> String {
    guard ts > 0 else { return "" }
    let s = Date().timeIntervalSince1970 - ts
    if s < 60 { return "now" }
    if s < 3600 { return "\(Int(s / 60))m" }
    if s < 86400 { return "\(Int(s / 3600))h" }
    return "\(Int(s / 86400))d"
}

/// A line of markdown as plain text, for previews.
func plain(_ text: String) -> String {
    var s = text.replacingOccurrences(of: "\n", with: " ")
    for mark in ["**", "`", "__"] { s = s.replacingOccurrences(of: mark, with: "") }
    s = s.replacingOccurrences(of: #"\[([^\]]*)\]\([^)]*\)?"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"(^|\s)(#{1,6}|[-*])\s"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
    return s.trimmingCharacters(in: .whitespaces)
}

/// "07:49"
func clock(_ ts: Double) -> String {
    let c = Calendar.current.dateComponents([.hour, .minute], from: Date(timeIntervalSince1970: ts))
    return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
}

/// Remaining quota for one group of models, as agy's /usage panel reports it.
/// One plan limit: how much is left and when it refills. `key` marks the ones that actually run out.
struct UsageLimit: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var title: String
    var remaining: Double
    var reset: Double?
    var key: Bool
    /// agy reports a window that does not apply to the plan (it never runs out).
    var disabled: Bool? = nil
}

/// One account's limits (Claude Code, Antigravity), key limits first.
struct UsageAccount: Codable, Identifiable, Hashable, Sendable {
    var name: String
    var plan: String?
    var limits: [UsageLimit]
    var note: String?
    var error: String?
    /// The engine slot the account serves (`claude-code-2`): how the model picker finds its quota.
    var slot: String? = nil
    var email: String? = nil
    var kind: String? = nil
    var accountId: String? = nil
    /// One row per real account, the same key the hub merges accounts by (`accountKey` in swarmd's
    /// src/usage.ts): two machines can each have a "Claude 1", and the hub keeps a sleeping machine's
    /// account next to a live one of the same name. Keyed by name alone, SwiftUI drew the first of two
    /// "Codex" accounts twice.
    var id: String {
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
}

struct Usage: Codable, Hashable, Sendable {
    var accounts: [UsageAccount]
}

/// One key of agy's settings.json the app can change: a switch, or a choice when `options` is set.
struct AgySetting: Codable, Identifiable, Hashable, Sendable {
    struct Option: Codable, Hashable, Sendable {
        var value: String
        var label: String
    }

    var key: String
    var label: String
    var options: [Option]?
    var on: Bool
    var choice: String
    var id: String { key }

    enum CodingKeys: String, CodingKey { case key, label, options, value }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        label = try c.decode(String.self, forKey: .label)
        options = try c.decodeIfPresent([Option].self, forKey: .options)
        on = (try? c.decode(Bool.self, forKey: .value)) ?? false
        choice = (try? c.decode(String.self, forKey: .value)) ?? ""
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(key, forKey: .key)
        try c.encode(label, forKey: .label)
        try c.encodeIfPresent(options, forKey: .options)
        if options == nil { try c.encode(on, forKey: .value) } else { try c.encode(choice, forKey: .value) }
    }
}

struct AgyConfig: Codable, Sendable {
    var version: String
    var trusted: [String]
    var settings: [AgySetting]
}

/// "3h 14m", "6d 6h": how long until a moment.
func until(_ ts: Double) -> String {
    let s = Int(ts - Date().timeIntervalSince1970)
    if s <= 0 { return "now" }
    if s < 3600 { return "\(max(1, s / 60))m" }
    if s < 86400 { return "\(s / 3600)h \((s % 3600) / 60)m" }
    return "\(s / 86400)d \((s % 86400) / 3600)h"
}

/// One turn's latency and model calls, from agy's records (the Reasoning sheet's stats).
struct TurnStats: Codable, Sendable {
    struct Phases: Codable, Sendable {
        var pending: Double?
        var preparing: Double?
        var firstToken: Double?
        var working: Double?
    }

    struct Call: Codable, Sendable, Identifiable {
        var step: Int
        var model: String?
        var ttft: Double?
        var streaming: Double?
        var input: Int
        var cached: Int
        var output: Int
        var thinking: Int
        var prefill: Int?
        var decode: Int?
        var id: Int { step }
    }

    var step: Int
    var phases: Phases
    var calls: [Call]
}

/// What a conversation holds and has cost, for the info sheet.
struct SessionInfo: Codable, Sendable {
    struct Tokens: Codable, Sendable {
        var input: Int
        var cached: Int
        var output: Int
        var thinking: Int
    }

    struct Group: Codable, Hashable, Sendable {
        var key: String?
        var name: String
        var tokens: Int
    }

    struct Context: Codable, Sendable {
        var used: Int
        var max: Int
        var groups: [Group]
    }

    /// What the conversation's tokens would have cost on the metered API at the vendors' list
    /// prices, in USD, priced call by call so a session that changed model adds up right. Both
    /// engines run on subscriptions (Claude Max, Google AI Ultra), so it is never a bill.
    /// `estimated` means at least one call ran on a model the runner has no price for.
    struct Cost: Codable, Sendable {
        struct Model: Codable, Hashable, Sendable {
            var name: String
            var amount: Double
            var estimated: Bool
        }

        struct Group: Codable, Hashable, Sendable {
            var key: String
            var name: String
            var amount: Double
        }

        var total: Double
        var estimated: Bool
        var models: [Model]
        var groups: [Group]
    }

    /// Metered API-equivalent cost over the rolling 48-hour window (`cost_48h` in runner.py),
    /// merged across any same-agent retired sessions within the last 48 hours so recycling does
    /// not zero out the card's 48h spend.
    struct Cost48h: Codable, Sendable {
        var start: Double
        var end: Double
        var total: Double
        var estimated: Bool
        var calls: Int
        var cacheHit: Double?
        var tokens: Tokens?
        var models: [Cost.Model]
        var groups: [Cost.Group]
        /// 24 × 2-hour USD spend buckets across `[start, end]`, oldest first.
        var buckets: [Double]
    }

    /// Where the agent's working time went (the time between your messages left out).
    struct Time: Codable, Sendable {
        struct Group: Codable, Hashable, Sendable {
            var key: String
            var name: String
            var seconds: Double
        }

        var total: Double
        var runs: Int
        var groups: [Group]
    }

    /// Binary working vs idle intervals over the past 48 hours (`activity_48h` in runner.py).
    struct Activity48h: Codable, Hashable, Sendable {
        struct Wake: Codable, Hashable, Sendable {
            var ts: Double
            /// `"user"`, `"peer"`, `"timer"`, or `"system"`.
            var kind: String
        }

        var start: Double
        var end: Double
        var workingSeconds: Double
        /// Each element is `[startUnix, endUnix]`.
        var intervals: [[Double]]
        /// Context compaction timestamps (Unix seconds) within `[start, end]`.
        var compactions: [Double]?
        /// Idle cold-session recycle timestamps (Unix seconds) within `[start, end]`.
        var recycles: [Double]?
        /// Turn-starting wake events within `[start, end]`.
        var wakes: [Wake]?
        /// Downsampled `[tsUnix, contextTokens]` points across `[start, end]`.
        var contextSeries: [[Double]]?
    }

    /// Synchronized 72-hour scrollable telemetry (`timeline_72h` in runner.py):
    /// clock-hour + 15-minute + 5-minute API-equivalent USD spend buckets, categorized call dots,
    /// context curve, activity intervals, wakes, compactions, and hub-injected recycles.
    struct Timeline72h: Codable, Hashable, Sendable {
        struct CallDot: Codable, Hashable, Sendable {
            var ts: Double
            var cat: String
            var n: Int
        }

        var start: Double
        var end: Double
        var bucketSeconds: Double
        /// 72 clock-hour-aligned USD spend buckets across `[start, end]`, oldest first.
        var hourlySpend: [Double]
        /// 72 clock-hour-aligned model call counts across `[start, end]`, oldest first.
        var hourlyCalls: [Int]?
        /// 15-minute aligned start timestamp (288 buckets across 72h).
        var fineStart: Double?
        var fineBucketSeconds: Double?
        /// 288 15-minute USD spend buckets across 72h, oldest first.
        var spend15m: [Double]?
        /// 288 15-minute call counts across 72h, oldest first.
        var calls15m: [Int]?
        /// 5-minute aligned start timestamp (72 buckets across last 6h).
        var spend5mStart: Double?
        /// 72 5-minute USD spend buckets across last 6h, oldest first.
        var spend5m: [Double]?
        /// 72 5-minute call counts across last 6h, oldest first.
        var calls5m: [Int]?
        /// Minute-binned categorized call dots (`user`, `wake`, `message`, `shell`, `file`, `board`, `thought`, `error`).
        var callDots: [CallDot]?
        var spend24h: Double
        var spend72h: Double
        var estimated: Bool
        var cacheHit24h: Double?
        var workingSeconds24h: Double
        var workingSeconds72h: Double
        var intervals: [[Double]]
        var compactions: [Double]?
        var recycles: [Double]?
        var wakes: [Activity48h.Wake]?
        var contextSeries: [[Double]]?
    }

    /// Forward-looking triggers that will wake this agent (`board.triggersFor` in hub).
    struct Triggers: Codable, Hashable, Sendable {
        struct ScheduledWake: Codable, Identifiable, Hashable, Sendable {
            var id: Int
            var at: Double
            var channel: String
            var title: String
            var sender: String
            var selfWake: Bool
        }

        struct Subscription: Codable, Hashable, Sendable {
            var channel: String
            var sender: String
            var once: Bool
            var created: Double
        }

        var scheduledWakes: [ScheduledWake]
        var subscriptions: [Subscription]
    }

    /// Latency and throughput summary across model calls (`perf_summary` in runner.py).
    struct Perf: Codable, Hashable, Sendable {
        var sampleCalls: Int
        var ttftP50: Double?
        var ttftAvg: Double?
        var ttftP95: Double?
        var decode: Int?
        var decodeP50: Int?
        var prefill: Int?
        var avgInput: Int?
        var avgNew: Int?
        var avgOutput: Int?
    }

    var id: String
    var title: String? = nil
    var cwd: String?
    var source: String?
    var model: String?
    var modelName: String?
    var created: Double?
    var updated: Double?
    var messages: Int
    var steps: Int
    var calls: Int?
    var tokens: Tokens?
    var context: Context?
    var time: Time?
    var cost: Cost?
    var cost48h: Cost48h?
    var activity48h: Activity48h?
    var timeline72h: Timeline72h?
    var triggers: Triggers?
    var perf: Perf?
}

/// "8.2K", "160K", "5.4M", "85M": a token count in at most three digits.
func compact(_ n: Int) -> String {
    func short(_ v: Double, _ unit: String) -> String {
        v < 9.95 ? String(format: "%.1f%@", v, unit) : String(format: "%.0f%@", v, unit)
    }
    if n < 1000 { return "\(n)" }
    if n < 999_500 { return short(Double(n) / 1000, "K") }
    return short(Double(n) / 1_000_000, "M")
}

/// "$12", "$1.24", "$0.42", "$0.042", "<$0.001": a sum in dollars in three digits at most, never a
/// flat "$0.00" for a session that did cost something. `estimated` prices it with a leading tilde.
func money(_ amount: Double, estimated: Bool = false) -> String {
    let tilde = estimated ? "~" : ""
    if amount <= 0 { return "\(tilde)$0" }
    if amount < 0.001 { return "<$0.001" }
    let digits = amount >= 10 ? 0 : amount >= 0.1 ? 2 : 3
    return tilde + "$" + String(format: "%.\(digits)f", amount)
}

/// "Nov 21, 09:20"
func stamp(_ ts: Double) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "MMM d, HH:mm"
    return f.string(from: Date(timeIntervalSince1970: ts))
}


extension Lossy: Sendable where T: Sendable {}
