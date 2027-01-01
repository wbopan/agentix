import AgentixCore
import Foundation

/// The scope is an opaque local identifier. A primary/alternate route change leaves it intact.
/// Only text and recovery flags live here. Attachment bytes and audio use their own caches.
@MainActor
final class DraftStore {
    private let file: URL
    private let editors = NSHashTable<ChatWebHost>.weakObjects()
    func register(_ editor: ChatWebHost) {
        guard editor.draftStore !== self else { return }
        // A window can outlive its Hub. The old store must stop updating
        // the editor even when the new Hub reuses a session ID.
        editor.draftStore?.editors.remove(editor)
        editors.add(editor)
        editor.draftStore = self
    }

    // Keep the recording until its text (or an unconfirmed send) is on disk.
    // A protected or full volume must not cause the same recording to be
    // inserted repeatedly while another window is showing the conversation.
    private(set) var insertedRecordings = Set<String>()

    func acceptRecording(_ id: String) {
        insertedRecordings.insert(id)
        flush()
    }

    private func releaseRecordings() {
        guard !insertedRecordings.isEmpty else { return }
        let recorded = insertedRecordings
        insertedRecordings.removeAll()
        for id in recorded { VoiceDrafts.shared.delivered(id) }
    }

    func flushEditors() {
        for editor in editors.allObjects { editor.flushDraft() }
        flush()
    }

    struct Interrupted: Codable, Equatable, Identifiable {
        let id: String
        var session: String
        let text: String
        let hasAttachments: Bool
    }

    private struct Snapshot: Codable {
        let values: [String: String]
        let awaiting: [Interrupted]
        let fileSessions: Set<String>?
    }

    private var values: [String: String] = [:]
    private var awaiting: [Interrupted] = []
    private var fileSessions = Set<String>()
    // In-flight sends only become reviewable after a restart. The live app already
    // owns their retry state and must not offer a second path to send them.
    private let interrupted = Keyed<[Interrupted]>()
    private var pending: Task<Void, Never>?
    private var dirty = false
    private var unreadable = false
    private var reportedFailure = false
    private let cues = Keyed<Bool>()
    var onFailure: (() -> Void)? {
        didSet { if unreadable { reportFailure() } }
    }

    init(file: URL = URL.applicationSupportDirectory
        .appending(path: Bundle.main.bundleIdentifier ?? "Agentix", directoryHint: .isDirectory)
        .appending(path: API.localKey("text-drafts.json"))) {
        self.file = file
        do {
            let data = try Data(contentsOf: file)
            let snapshot = try JSONDecoder().decode(Snapshot.self, from: data)
            values = snapshot.values
            awaiting = snapshot.awaiting
            fileSessions = snapshot.fileSessions ?? []
            for session in fileSessions { cues[session] = true }
            for entry in awaiting {
                interrupted[entry.session] = (interrupted.peek(entry.session) ?? []) + [entry]
            }
            for (key, value) in values where !value.isEmpty { cues[key] = true }
        } catch CocoaError.fileReadNoSuchFile {
            // First launch in this scope.
        } catch {
            // Preserve the original file when protected data is unavailable or decoding failed.
            unreadable = true
        }
    }

    var isEmpty: Bool { values.isEmpty && awaiting.isEmpty && fileSessions.isEmpty }
    func hasDraft(_ session: String) -> Bool {
        cues[session] == true || !recoverable(session).isEmpty
    }
    // Remember the presence of attachments, never their names, paths or contents.
    // The in-memory file list survives chat and window changes but not a relaunch.
    func consumeMissingFiles(_ session: String) -> Bool {
        guard fileSessions.contains(session), ChatMediaCache.shared.pendingFileIDs.peek(session) == nil else { return false }
        setFilePresence(false, in: session)
        flush()
        return true
    }

    private func setFilePresence(_ present: Bool, in session: String) {
        guard present != fileSessions.contains(session) else { return }
        if present { fileSessions.insert(session) } else { fileSessions.remove(session) }
        cues[session] = present || values[session] != nil
        dirty = true
    }

    func recoverable(_ session: String) -> [Interrupted] { interrupted[session] ?? [] }

    /// Atomically hand off typed text to an unconfirmed send before emptying the editor.
    /// Neither file bytes nor an instruction to retry are written to disk.
    func beginSend(_ session: String, text: String, hasAttachments: Bool, from sender: ChatWebHost? = nil) -> String {
        let id = UUID().uuidString.lowercased()
        retainSend(id, session: session, text: text, hasAttachments: hasAttachments)
        if hasAttachments { setFilePresence(false, in: session) }
        // Use the last value seen by this editor. Sending can trim text,
        // expand mentions or occur before the final keystroke was synced.
        if let sender, sender.syncedDraft != (values[session] ?? "") {
            sender.syncedDraft = ""
        } else {
            publish("", for: session, from: sender)
        }
        flush()
        return id
    }

    func retainSend(_ id: String, session: String, text: String, hasAttachments: Bool) {
        guard !text.isEmpty || hasAttachments, !awaiting.contains(where: { $0.id == id }) else { return }
        awaiting.append(Interrupted(id: id, session: session, text: text, hasAttachments: hasAttachments))
        dirty = true
    }

    func resolve(_ id: String) {
        guard let index = awaiting.firstIndex(where: { $0.id == id }) else { return }
        let session = awaiting.remove(at: index).session
        if var entries = interrupted.peek(session) {
            entries.removeAll { $0.id == id }
            interrupted[session] = entries.isEmpty ? nil : entries
        }
        dirty = true
        flush()
    }

    subscript(_ session: String) -> String? {
        get { values[session] }
        set {
            let text = newValue.flatMap { $0.isEmpty ? nil : $0 }
            guard !session.isEmpty, values[session] != text else { return }
            values[session] = text
            cues[session] = text != nil || fileSessions.contains(session)
            dirty = true
            pending?.cancel()
            if text == nil {
                flush()
            } else {
                pending = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(300))
                    if !Task.isCancelled { self?.flush() }
                }
            }
        }
    }

    /// Mirror text to other windows showing this draft. A second editor may already have
    /// uncommitted typing or an active dictation. It retains ownership of those changes.
    func publish(_ draft: String, for session: String, from sender: ChatWebHost? = nil) {
        guard !session.isEmpty else { return }
        sender?.syncedDraft = draft
        let previous = values[session] ?? ""
        guard draft != previous else { return }
        self[session] = draft
        for editor in editors.allObjects where editor !== sender {
            editor.applySharedDraft(draft, replacing: previous, for: session)
        }
    }

    /// A failed notification reply belongs to one conversation. If its windows
    /// disagree or an input method owns the text, save a separate review copy
    /// instead of replacing live input or duplicating the previous draft.
    func restoreReply(_ text: String, in session: String) {
        let targets = editors.allObjects.filter { $0.composer?.config.sessionId == session }
        for editor in targets { editor.flushDraft() }
        let previous = values[session] ?? ""
        guard !text.isEmpty, previous != text, !previous.hasSuffix("\n" + text) else { return }
        guard targets.allSatisfy({ $0.composer?.canReplaceSharedDraft(previous) == true }) else {
            let copies = recoverable(session)
            guard !copies.contains(where: { !$0.hasAttachments && $0.text == text }) else { return }
            let entry = Interrupted(id: UUID().uuidString, session: session, text: text, hasAttachments: false)
            awaiting.append(entry)
            interrupted[session] = copies + [entry]
            dirty = true
            return
        }
        publish(previous.isEmpty ? text : previous + "\n" + text, for: session)
    }

    /// File-only edits may not change the text at all. Forward those edits to other
    /// views of this draft without storing file data or replacing a divergent list.
    func publishFiles(_ files: [PendingFile], replacing previous: [String], for session: String, from sender: ChatWebHost) {
        if files.isEmpty != previous.isEmpty {
            setFilePresence(!files.isEmpty, in: session)
            flush()
        }
        for editor in editors.allObjects where editor !== sender && editor.draftStore === self {
            guard let composer = editor.composer, composer.config.screen == .chat,
                  composer.config.sessionId == session, !composer.config.readOnly else { continue }
            composer.appendAttachments(files, replacing: previous)
        }
    }

    func migrate(from old: String, to new: String) {
        guard old != new, !new.isEmpty else { return }
        for editor in editors.allObjects where editor.composer?.config.sessionId == old { editor.flushDraft() }
        if fileSessions.contains(old) {
            setFilePresence(false, in: old)
            setFilePresence(true, in: new)
        }
        for index in awaiting.indices where awaiting[index].session == old {
            awaiting[index].session = new
            dirty = true
        }
        if let entries = interrupted.peek(old) {
            interrupted[old] = nil
            interrupted[new] = (interrupted.peek(new) ?? []) + entries.map {
                var copy = $0
                copy.session = new
                return copy
            }
        }
        guard let prior = values[old] else { flush(); return }
        if let current = values[new], current != prior {
            self[new] = current + "\n" + prior
        } else {
            self[new] = prior
        }
        self[old] = nil
    }

    @discardableResult
    func flush() -> Bool {
        pending?.cancel()
        pending = nil
        guard !unreadable else { return false }
        guard dirty else {
            releaseRecordings()
            return true
        }
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(),
                                                    withIntermediateDirectories: true)
            let snapshot = Snapshot(values: values, awaiting: awaiting, fileSessions: fileSessions.isEmpty ? nil : fileSessions)
            let data = try JSONEncoder().encode(snapshot)
#if os(iOS)
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
#else
            try data.write(to: file, options: .atomic)
#endif
            dirty = false
            reportedFailure = false
            releaseRecordings()
            return true
        } catch {
            reportFailure()
            return false
        }
    }

    private func reportFailure() {
        guard !reportedFailure, let onFailure else { return }
        reportedFailure = true
        onFailure()
    }
}
