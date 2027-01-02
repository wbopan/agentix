@preconcurrency import AVFoundation
import AgentixCore
import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - VoiceInputController

/// Coordinates microphone capture, local or cloud dictation, haptic feedback and the web view's
/// voice UI for one `ChatWebHost`.
///
/// The live stream is only for the preview and a fast final. Every chunk is also written to a
/// `VoiceDrafts` file, so nothing said is lost when the stream breaks: the recording goes on, and at
/// the end the device transcribes the whole file again. Leaving the chat, the app quitting or a failure hands
/// the file to `VoiceDrafts`, which brings the text back into that chat's composer.
@MainActor
final class VoiceInputController {
    enum FinishMode: String, Sendable {
        case send
        case stop
    }

    private enum Phase {
        case idle
        case recording
        case finalizing(FinishMode)
    }

    private let capture = VoiceAudioCapture()
    private let apiProvider: () -> API?
    private let deliver: ([String: Any]) -> Void
    private let drafts = VoiceDrafts.shared
    /// Ephemeral controllers (inline `Reply` capsules) never persist drafts into a chat's
    /// `VoiceDrafts` tray and never upload standalone WAV attachments.
    private let ephemeral: Bool
    private static weak var activeController: VoiceInputController?

    private var phase: Phase = .idle
    private var runToken: Int = 0
    private var draftID: String?
    /// The live stream failed (network, Volcengine, a stuck final); the file is the only copy now.
    private var streamBroken = false
    private var recovering = false
    private var chunks: Int = 0
    private var apple: AppleDictation?
    private var startup = VoiceStartup()
    private var directoryTask: Task<String?, Never>?
    private var latestPartialText: String = ""

    private var direct: VolcStream?
    private var chatId: String?
    /// For the timing row each recording logs (`voice_timing`).
    private var startedAt = Date()
    private var firstPartialAt: Date?
    private var stoppedAt: Date?
    private var route = "direct"

    private var createTask: Task<Void, Never>?
    private var streamTask: Task<Void, Never>?
    private var finishTimeoutTask: Task<Void, Never>?

    init(
        apiProvider: @escaping () -> API?,
        ephemeral: Bool = false,
        deliver: @escaping ([String: Any]) -> Void
    ) {
        self.apiProvider = apiProvider
        self.ephemeral = ephemeral
        self.deliver = deliver
    }

    var isActive: Bool {
        if case .idle = phase { return false }
        return true
    }

    var isRecording: Bool {
        if case .recording = phase { return true }
        return false
    }

    func start(sessionId: String?) {
        if let other = Self.activeController, other !== self, other.isActive {
            if other.ephemeral {
                other.cancel()
            } else {
                other.suspend()
            }
        }
        if isActive {
            if ephemeral {
                cancel()
            } else {
                suspend()
            }
        }
        Self.activeController = self
        runToken += 1
        let token = runToken
        resetState()
        phase = .recording
        startedAt = Date()
        chatId = sessionId
        let cloud = VoiceProvider.cloud
        let context = VoiceProvider.context
        let language = VoiceProvider.language
        route = cloud ? "direct" : "apple"
        deliver(["type": "voice", "kind": "preparing", "text": "Preparing microphone…"])
        createTask = Task { [weak self] in
            guard let self else { return }
            do {
                if !cloud {
                    let stream = try await AppleDictation.prepare(language: language) { [weak self] in
                        guard let self, runToken == token else { return }
                        deliver(["type": "voice", "kind": "preparing", "text": "Downloading dictation files…".localized])
                    } partial: { [weak self] text in
                        guard let self, runToken == token, !streamBroken else { return }
                        if firstPartialAt == nil { firstPartialAt = Date() }
                        latestPartialText = text
                        deliver(["type": "voice", "kind": "partial", "text": text])
                    }
                    guard runToken == token else { stream.close(); return }
                    apple = stream
                    deliver(["type": "voice", "kind": "preparing", "text": "Preparing microphone…"])
                }
                guard runToken == token else { return }
                let granted = await Self.requestMicrophonePermission()
                guard runToken == token, case .recording = phase else { return }
                guard granted else {
                    fail(token: token, message: "Microphone access denied".localized)
                    return
                }
                guard cloud == VoiceProvider.cloud, !cloud || context == VoiceProvider.context else {
                    fail(token: token, message: "Voice settings changed. Please start again.".localized)
                    return
                }
                draftID = drafts.begin(chat: ephemeral ? "__inline-ephemeral__" : (sessionId ?? ""),
                                       cloud: cloud, context: context, language: language)
                beginCaptureAndStream(token: token)
                if cloud {
                    let config = try await DirectASRConfig.fetch(api: apiProvider(), sessionId: sessionId, allowContext: context)
                    guard runToken == token, !streamBroken else { return }
                    let stream = VolcStream(config: config)
                    direct = stream
                    directoryTask = Task { config.recordingDir }
                    listenDirect(token: token, stream: stream)
                    stream.begin(start: config.start)
                    startup.flush { stream.send($0, last: $1) }
                } else if !ephemeral, UserDefaults.standard.bool(forKey: Prefs.sendAudioAttachment) {
                    let api = apiProvider()
                    directoryTask = Task { try? await api?.voiceRecordingDirectory() }
                }
            } catch {
                fail(token: token, message: String(localized: "Voice input unavailable: \(error.localizedDescription)"))
            }
        }
    }

    func finish(mode: FinishMode) {
        guard case .recording = phase else { return }
        guard startup.microphoneReady else {
            fail(token: runToken, message: "The microphone wasn’t ready. Wait for Listening before speaking.".localized)
            return
        }
        let token = runToken
        let tail = capture.stop()
        stoppedAt = Date()
        if let draftID {
            drafts.append(draftID, tail)
            drafts.endCapture(draftID)
        }
        phase = .finalizing(mode)
        deliver(["type": "voice", "kind": "finalizing", "mode": mode.rawValue])

        if streamBroken {
            recoverFromFile(token: token)
            return
        }
        // The live final normally comes within a second or two of the last audio. If it does not, the
        // stream is stuck: transcribe the file instead of sending whatever partial text there was.
        finishTimeoutTask?.cancel()
        finishTimeoutTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            guard let self, self.runToken == token, case .finalizing = self.phase else { return }
            self.breakStream(token: token, reason: "finish_timeout")
        }
        if let apple {
            streamTask = Task { [weak self] in
                do {
                    try apple.send(tail)
                    let text = try await apple.finish()
                    self?.completeFinal(token: token, text: text, mode: mode)
                } catch {
                    self?.breakStream(token: token, reason: "apple final")
                }
            }
        } else if let direct {
            direct.send(tail, last: true)
        } else {
            startup.finish(tail)
        }
    }

    /// Cancel tapped. A long recording is kept (shown under the composer) in case the tap was a slip.
    func cancel() {
        let wasActive = isActive
        let id = draftID
        stopEverything()
        if let id {
            if ephemeral { drafts.remove(id) }
            else { drafts.cancelled(id) }
        }
        if wasActive {
            deliver(["type": "voice", "kind": "cancelled"])
        }
    }

    /// The chat went away (navigation, another conversation, the web view reloading, a new recording):
    /// stop the mic and leave the recording to `VoiceDrafts`, which transcribes it for when the chat
    /// opens again. Nothing recorded is dropped.
    func suspend() {
        let wasActive = isActive
        let id = draftID
        stopEverything()
        if let id {
            if ephemeral {
                drafts.remove(id)
            } else {
                Telemetry.log("voice_suspended", ["seconds": drafts.seconds(id)])
                drafts.release(id)
            }
        }
        if wasActive {
            deliver(["type": "voice", "kind": "cancelled"])
        }
    }

    private static func requestMicrophonePermission() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return true
        case .denied, .restricted:
            return false
        case .notDetermined:
            return await AVCaptureDevice.requestAccess(for: .audio)
        @unknown default:
            return false
        }
    }

    private func beginCaptureAndStream(token: Int) {
        let preferredUID = VoiceInputDeviceManager.shared.selectedUID
        capture.start(
            preferredDeviceUID: preferredUID,
            onStarted: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.runToken == token, case .recording = self.phase else { return }
                    self.startup.started()
                    self.deliver(["type": "voice", "kind": "ready", "text": ""])
                }
            },
            onChunk: { [weak self] pcm in
                Task { @MainActor [weak self] in
                    self?.enqueueChunk(token: token, pcm: pcm)
                }
            },
            onLevel: { [weak self] level in
                Task { @MainActor [weak self] in
                    guard let self, self.runToken == token, case .recording = self.phase else { return }
                    self.deliver(["type": "voice", "kind": "level", "level": Double(level)])
                }
            },
            onInterrupted: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.runToken == token, case .recording = self.phase else { return }
                    // A call, Siri or another app took the microphone: end the recording here and
                    // put what was said into the draft, without sending it.
                    Telemetry.log("voice_interrupted", ["chunks": self.chunks])
                    self.finish(mode: .stop)
                }
            },
            onStartError: { [weak self] error in
                Task { @MainActor [weak self] in
                    self?.fail(token: token, message: error.localizedDescription)
                }
            }
        )
    }

    private func enqueueChunk(token: Int, pcm: Data) {
        guard runToken == token, case .recording = phase else { return }
        if let draftID { drafts.append(draftID, pcm) }
        guard !streamBroken else { return }
        chunks += 1
        if let direct { direct.send(pcm) }
        else if apple == nil { startup.buffer(pcm) }
        do { try apple?.send(pcm) }
        catch { breakStream(token: token, reason: "apple audio") }
    }

    /// The live stream is gone. While recording, the mic keeps going into the file; once finalizing,
    /// the file is transcribed in one piece.
    private func breakStream(token: Int, reason: String) {
        guard runToken == token, isActive else { return }
        if !streamBroken {
            streamBroken = true
            Telemetry.log("voice_stream_broken", [
                "reason": String(reason.prefix(160)),
                "chunks": chunks,
                "seconds": draftID.map { drafts.seconds($0) } ?? 0,
            ])
            direct?.close()
            direct = nil
            apple?.close()
            apple = nil
            createTask?.cancel()
            createTask = nil
            streamTask?.cancel()
            streamTask = nil
        }
        if case .finalizing = phase {
            recoverFromFile(token: token)
        }
    }

    private func recoverFromFile(token: Int) {
        guard runToken == token, case .finalizing(let mode) = phase, !recovering, let id = draftID else { return }
        recovering = true
        route = "file"
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        Task { @MainActor [weak self] in
            let result = await VoiceDrafts.shared.transcribe(id)
            guard let self, self.runToken == token else { return }
            if let result {
                self.deliverFinal(token: token, text: result.text, mode: mode, audioPath: result.audioPath)
            } else if VoiceDrafts.shared.seconds(id) == 0 {
                // Nothing was said (the draft is gone): same as an empty live final.
                self.deliverFinal(token: token, text: "", mode: mode)
            } else {
                self.fail(token: token, message: "Transcription failed. The recording is kept.".localized)
            }
        }
    }

    /// A live final. With Send Audio as Attachment on, the text lands at once with the path the WAV will
    /// have on the runner, and the audio follows (`VoiceDrafts.attach`).
    private func completeFinal(token: Int, text: String, mode: FinishMode) {
        guard runToken == token, !recovering else { return }
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        guard !ephemeral, !text.isEmpty, UserDefaults.standard.bool(forKey: Prefs.sendAudioAttachment),
              let id = draftID else {
            deliverFinal(token: token, text: text, mode: mode)
            return
        }
        Task { [weak self, directoryTask] in
            let directory = await directoryTask?.value
            guard let self, runToken == token, !recovering else { return }
            let path = drafts.pcm(id).flatMap { VoiceDrafts.attach(api: self.apiProvider(), pcm: $0, directory: directory) }
            deliverFinal(token: token, text: text, mode: mode, audioPath: path)
        }
    }

    private func deliverFinal(token: Int, text: String, mode: FinishMode, audioPath: String? = nil) {
        guard runToken == token else { return }
        logTiming(chars: text.count)
        let id = draftID
        runToken += 1
        stopEverything()

        var event: [String: Any] = [
            "type": "voice",
            "kind": "final",
            "text": text,
            "mode": mode.rawValue,
        ]
        if let audioPath {
            event["audioPath"] = audioPath
        } else if !ephemeral, !text.isEmpty, UserDefaults.standard.bool(forKey: Prefs.sendAudioAttachment) {
            event["mode"] = "stop"
            event["attachmentError"] = "Recording unavailable. Review the transcript before sending.".localized
        }
        if let id {
            if ephemeral || text.isEmpty {
                drafts.remove(id)
            } else {
                // The file goes once the composer says the text is in (`voiceDelivered`).
                drafts.handOver(id, result: .init(text: text, audioPath: audioPath))
                event["draftId"] = id
            }
        }
        deliver(event)
    }

    /// Nothing usable came of it: no microphone, no Volcengine key, or the file could not be transcribed. A
    /// recording with audio in it stays with `VoiceDrafts` (shown under the composer with a retry).
    private func fail(token: Int, message: String) {
        guard runToken == token else { return }
        Telemetry.log("voice_failed", [
            "message": String(message.prefix(160)),
            "chunks": chunks,
        ])
        let id = draftID
        let wasRecovering = recovering
        stopEverything()
        if let id {
            if ephemeral {
                drafts.remove(id)
            } else if wasRecovering {
                drafts.disown(id)  // transcribe already marked it failed: it waits for a retry
            } else {
                drafts.release(id)
            }
        }
        deliver([
            "type": "voice",
            "kind": "error",
            "message": message.isEmpty ? "Voice input failed" : message,
        ])
    }

    // MARK: Straight to Volcengine

    private func listenDirect(token: Int, stream: VolcStream) {
        streamTask?.cancel()
        streamTask = Task { @MainActor [weak self] in
            for await event in stream.events {
                guard let self, self.runToken == token, !self.streamBroken, self.direct === stream else { return }
                switch event {
                case .partial(let text, let utterances):
                    if self.firstPartialAt == nil { self.firstPartialAt = Date() }
                    self.latestPartialText = text
                    self.deliver([
                        "type": "voice",
                        "kind": "partial",
                        "text": text,
                        "utterances": utterances.map { ["text": $0.text, "definite": $0.definite ?? false] as [String: Any] },
                    ])
                case .final(let text):
                    guard case .finalizing(let mode) = self.phase else { return }
                    self.completeFinal(token: token, text: text.isEmpty ? self.latestPartialText : text, mode: mode)
                    return
                case .error(let message):
                    self.breakStream(token: token, reason: "direct: " + message)
                    return
                }
            }
            guard let self, self.runToken == token, !Task.isCancelled, self.direct === stream else { return }
            self.breakStream(token: token, reason: "direct ended")
        }
    }

    /// One row per recording: which way it went, and how long the first words and the text took.
    private func logTiming(chars: Int) {
        let now = Date()
        var row: [String: Any] = [
            "route": route,
            "chars": chars,
            "seconds": draftID.map { drafts.seconds($0) } ?? 0,
        ]
        if let firstPartialAt { row["first_partial_ms"] = Int(firstPartialAt.timeIntervalSince(startedAt) * 1000) }
        if let stoppedAt { row["stop_to_text_ms"] = Int(now.timeIntervalSince(stoppedAt) * 1000) }
        Telemetry.log("voice_timing", session: chatId, ms: now.timeIntervalSince(startedAt) * 1000, row)
    }

    /// Mic off, stream and timers cancelled, state back to idle. The draft file is left to the caller.
    private func stopEverything() {
        if Self.activeController === self { Self.activeController = nil }
        runToken += 1
        createTask?.cancel()
        createTask = nil
        streamTask?.cancel()
        streamTask = nil
        direct?.close()
        apple?.close()
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        _ = capture.stop()
        resetState()
    }

    private func resetState() {
        phase = .idle
        draftID = nil
        direct = nil
        directoryTask?.cancel()
        directoryTask = nil
        startup = VoiceStartup()
        chatId = nil
        firstPartialAt = nil
        stoppedAt = nil
        route = "direct"
        streamBroken = false
        recovering = false
        chunks = 0
        apple = nil
        latestPartialText = ""
    }
}
