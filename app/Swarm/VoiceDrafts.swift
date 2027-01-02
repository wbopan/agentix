import AgentixCore
import Foundation

/// Every voice recording is written to disk while it is captured (16 kHz mono Int16 PCM) and stays there
/// until its text is in a composer. When the live stream loses it (the network drops, Volcengine gives up,
/// a call interrupts the mic), when its chat closes or the app quits mid-recording, or when a long one is
/// cancelled, the device transcribes the file again and the text
/// comes back into the composer of the chat it was recorded in. Files live in Application Support/voice-drafts
/// as `<id>.pcm` plus `<id>.json`; anything older than a week is dropped at launch.
@MainActor
final class VoiceDrafts {
    private(set) static var shared = VoiceDrafts()

    static func resetForServerSwitch() {
        shared.api = nil
        shared = VoiceDrafts()
    }
    static let changed = Notification.Name("AgentixVoiceDraftsChanged")

    /// A cancelled recording shorter than this is thrown away; a longer one is kept, in case the tap was a slip.
    static let keepCancelledSeconds: Double = 15

    struct Draft: Codable {
        var id: String
        /// The conversation it was recorded in. Older drafts may have an empty id.
        var chat: String
        var created: Date
        // A later preference change must never send a local recording or its context to the cloud.
        var cloud: Bool?
        var context: Bool?
        var language: String?
        /// Cancelled on purpose: shown with a button to transcribe, not transcribed on its own.
        var kept = false
        var failed = false
        var text: String?
        var audioPath: String?
    }

    struct Result {
        var text: String
        var audioPath: String?
    }

    enum State: String {
        case transcribing, failed, kept
    }

    var api: (@MainActor () -> API?)?

    private let dir: URL
    private var drafts: [String: Draft] = [:]
    private var handles: [String: FileHandle] = [:]
    /// Recordings a voice controller is still capturing or finishing; they are its to deliver.
    private var owned: Set<String> = []
    private var transcribing: Set<String> = []
    /// Final text sent to a composer and not yet acknowledged; sent again if no ack comes in time.
    private var handedOver: [String: Date] = [:]

    private init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        dir = base.appendingPathComponent(API.localKey("voice-drafts"), isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let cutoff = Date().addingTimeInterval(-7 * 86_400)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        for name in names where name.hasSuffix(".json") {
            let id = String(name.dropLast(5))
            guard let data = try? Data(contentsOf: metaURL(id)),
                  let draft = try? JSONDecoder().decode(Draft.self, from: data),
                  draft.created > cutoff, bytes(id) > 0 || draft.text != nil else {
                deleteFiles(id)
                continue
            }
            drafts[id] = draft
        }
        if !drafts.isEmpty {
            Telemetry.log("voice_drafts_restored", ["count": drafts.count])
        }
    }

    // MARK: Capture

    func begin(chat: String, cloud: Bool, context: Bool, language: String) -> String {
        let id = UUID().uuidString.lowercased()
        let draft = Draft(id: id, chat: chat, created: Date(), cloud: cloud, context: context, language: language)
        drafts[id] = draft
        owned.insert(id)
        FileManager.default.createFile(atPath: pcmURL(id).path, contents: nil)
        handles[id] = try? FileHandle(forWritingTo: pcmURL(id))
        save(draft)
        return id
    }

    func append(_ id: String, _ pcm: Data) {
        guard !pcm.isEmpty, let handle = handles[id] else { return }
        try? handle.write(contentsOf: pcm)
    }

    /// The microphone is off; the file is complete.
    func endCapture(_ id: String) {
        guard let handle = handles.removeValue(forKey: id) else { return }
        try? handle.synchronize()
        try? handle.close()
    }

    func seconds(_ id: String) -> Double {
        Double(bytes(id)) / 32_000
    }

    func pcm(_ id: String) -> Data? {
        try? Data(contentsOf: pcmURL(id), options: .mappedIfSafe)
    }

    // MARK: Hand-offs from the voice controller

    /// The controller stops looking after it (its chat closed, the app is quitting, a failure): transcribe
    /// it in the background so the text is ready when the chat opens again.
    func release(_ id: String) {
        endCapture(id)
        owned.remove(id)
        guard drafts[id] != nil else { return }
        if seconds(id) < 1 {
            remove(id)
            return
        }
        notify()
        Task { await self.transcribe(id) }
    }

    /// The controller gave up on it after a failed transcription; it stays, marked failed.
    func disown(_ id: String) {
        endCapture(id)
        owned.remove(id)
        notify()
    }

    /// Cancel tapped: short recordings go, long ones stay until transcribed or discarded.
    func cancelled(_ id: String) {
        endCapture(id)
        owned.remove(id)
        guard var draft = drafts[id] else { return }
        let threshold = Prefs.voiceKeepCancelledSecondsValue
        if threshold <= 0 || seconds(id) < threshold {
            remove(id)
            return
        }
        draft.kept = true
        drafts[id] = draft
        save(draft)
        notify()
    }

    /// Final text given to a composer. The files stay until it acknowledges (`delivered`).
    func handOver(_ id: String, result: Result) {
        owned.remove(id)
        guard var draft = drafts[id] else { return }
        draft.text = result.text
        draft.audioPath = result.audioPath
        draft.kept = false
        draft.failed = false
        drafts[id] = draft
        save(draft)
        handedOver[id] = Date()
    }

    func delivered(_ id: String) {
        handedOver.removeValue(forKey: id)
        remove(id)
    }

    func remove(_ id: String) {
        endCapture(id)
        owned.remove(id)
        handedOver.removeValue(forKey: id)
        let existed = drafts.removeValue(forKey: id) != nil
        deleteFiles(id)
        if existed { notify() }
    }

    // MARK: What a composer shows

    /// Recordings of this chat whose text is ready to go into its composer.
    func readyToInsert(chat: String) -> [Draft] {
        let now = Date()
        return sortedDrafts(chat: chat).filter { d in
            guard d.text != nil, !owned.contains(d.id) else { return false }
            if let at = handedOver[d.id], now.timeIntervalSince(at) < 10 { return false }
            return true
        }
    }

    /// Recordings of this chat without text yet, with their state for the composer's row.
    func pending(chat: String) -> [(draft: Draft, seconds: Double, state: State)] {
        sortedDrafts(chat: chat).compactMap { d in
            guard d.text == nil, !owned.contains(d.id) else { return nil }
            let state: State = transcribing.contains(d.id) ? .transcribing : (d.failed ? .failed : (d.kept ? .kept : .transcribing))
            return (d, seconds(d.id), state)
        }
    }

    /// Start transcribing this chat's recordings that were left behind (not the cancelled or failed ones,
    /// which wait for a tap).
    func resume(chat: String) {
        for d in sortedDrafts(chat: chat) where d.text == nil && !d.kept && !d.failed
            && !owned.contains(d.id) && !transcribing.contains(d.id) {
            Task { await self.transcribe(d.id) }
        }
    }

    // MARK: Transcription from the file

    /// Transcribes the whole file and, with Send Audio as Attachment on, hands
    /// the recording to the runner. Stores the text on the draft; nil when it failed (the draft is marked failed).
    @discardableResult
    func transcribe(_ id: String) async -> Result? {
        guard var draft = drafts[id], !transcribing.contains(id) else { return nil }
        if let text = draft.text { return Result(text: text, audioPath: draft.audioPath) }
        guard let pcm = pcm(id), !pcm.isEmpty else {
            markFailed(id)
            return nil
        }
        transcribing.insert(id)
        draft.failed = false
        draft.kept = false
        drafts[id] = draft
        notify()
        let started = Date()
        defer {
            transcribing.remove(id)
            notify()
        }
        let api = api?()
        do {
            let text: String
            var directory: String?
            if draft.cloud == true && VoiceProvider.cloud {
                let config = try await DirectASRConfig.fetch(api: api, sessionId: draft.chat,
                                                             allowContext: draft.context == true)
                directory = config.recordingDir
                text = try await VolcStream.transcribe(pcm, config: config).trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                text = try await AppleDictation.transcribe(pcm, language: draft.language ?? VoiceProvider.language)
                if UserDefaults.standard.bool(forKey: Prefs.sendAudioAttachment) {
                    directory = try? await api?.voiceRecordingDirectory()
                }
            }
            Telemetry.log("voice_transcribe_file", ms: Date().timeIntervalSince(started) * 1000,
                          ["seconds": Double(pcm.count) / 32_000, "chars": text.count])
            guard drafts[id] != nil else { return nil }
            if text.isEmpty {
                // Nothing was said: nothing to keep.
                remove(id)
                return nil
            }
            let result = Result(text: text, audioPath: draft.chat == "__inline-ephemeral__" ? nil : Self.attach(api: api, pcm: pcm, directory: directory))
            guard var current = drafts[id] else { return nil }
            current.text = result.text
            current.audioPath = result.audioPath
            current.failed = false
            drafts[id] = current
            save(current)
            return result
        } catch {
            Telemetry.log("voice_transcribe_file_failed", ["seconds": Double(pcm.count) / 32_000,
                                                           "error": String(String(describing: error).prefix(160))])
            markFailed(id)
            return nil
        }
    }

    /// Settings > General > Send Audio as Attachment: the path the recording will have on the runner (a WAV in
    /// the config's `recordingDir`), while it uploads in the background so the text need not wait. Nil when off.
    static func attach(api: API?, pcm: Data, directory: String?) -> String? {
        guard UserDefaults.standard.bool(forKey: Prefs.sendAudioAttachment), let api, let dir = directory else { return nil }
        let attachment = VoiceAttachment(directory: dir)
        Task.detached {
            for attempt in 0..<3 {
                if (try? await api.asrSaveRecording(name: attachment.name, pcm: pcm)) != nil { return }
                try? await Task.sleep(for: .seconds(1 + attempt))
            }
            Telemetry.log("voice_recording_upload_failed", ["seconds": Double(pcm.count) / 32_000])
        }
        return attachment.path
    }

    // MARK: Files

    private func markFailed(_ id: String) {
        guard var draft = drafts[id] else { return }
        draft.failed = true
        drafts[id] = draft
        save(draft)
        notify()
    }

    private func sortedDrafts(chat: String) -> [Draft] {
        drafts.values.filter { $0.chat == chat }.sorted { $0.created < $1.created }
    }

    private func notify() {
        NotificationCenter.default.post(name: Self.changed, object: nil)
    }

    private func save(_ draft: Draft) {
        guard let data = try? JSONEncoder().encode(draft) else { return }
        try? data.write(to: metaURL(draft.id), options: .atomic)
    }

    private func deleteFiles(_ id: String) {
        try? FileManager.default.removeItem(at: pcmURL(id))
        try? FileManager.default.removeItem(at: metaURL(id))
    }

    private func bytes(_ id: String) -> Int {
        ((try? FileManager.default.attributesOfItem(atPath: pcmURL(id).path))?[.size] as? NSNumber)?.intValue ?? 0
    }

    private func pcmURL(_ id: String) -> URL { dir.appendingPathComponent(id + ".pcm") }
    private func metaURL(_ id: String) -> URL { dir.appendingPathComponent(id + ".json") }
}
