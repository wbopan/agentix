import AgentixCore
import Foundation

/// Where and how the device streams voice to Volcengine itself (Seed ASR 2.0), with no runner in between.
/// The runner hands it over at GET /v1/asr/direct: the endpoint, the key, the first request (this
/// conversation's hotwords and dialog context) and where it keeps recordings. The last answer is kept, so a
/// recording starts on the key at once and works while the runner is unreachable. This is the only way voice
/// is transcribed: without a key there is no voice input.
struct DirectASRConfig: Sendable {
    var url: URL
    var resourceId: String
    var apiKey: String
    /// The first request, as JSON.
    var start: Data
    var recordingDir: String?

    private static let cacheKey = "voiceDirectConfig"

    init?(json: Data) {
        guard let obj = try? JSONSerialization.jsonObject(with: json) as? [String: Any],
              let url = (obj["url"] as? String).flatMap(URL.init(string:)),
              let key = obj["api_key"] as? String, !key.isEmpty,
              let start = obj["start"], JSONSerialization.isValidJSONObject(start),
              let startData = try? JSONSerialization.data(withJSONObject: start) else { return nil }
        self.url = url
        self.resourceId = obj["resource_id"] as? String ?? "volc.seedasr.sauc.duration"
        self.apiKey = key
        self.start = startData
        self.recordingDir = obj["recording_dir"] as? String
    }

    static var cached: DirectASRConfig? {
        UserDefaults.standard.data(forKey: cacheKey).flatMap(DirectASRConfig.init(json:))
    }

    /// This conversation's config from the runner; kept for the next recording. Throws the runner's error
    /// (503 when it has no Volcengine key) or the network's.
    static func fetch(api: API, sessionId: String?) async throws -> DirectASRConfig {
        let data = try await api.asrDirect(sessionId: sessionId)
        guard let config = DirectASRConfig(json: data) else { throw VolcStream.Failure("the runner's voice config is not valid") }
        UserDefaults.standard.set(data, forKey: cacheKey)
        return config
    }

    /// The runner's config for this conversation, else the last one kept.
    static func current(api: API?, sessionId: String?) async -> DirectASRConfig? {
        if let api, let fresh = try? await fetch(api: api, sessionId: sessionId) { return fresh }
        return cached
    }
}

/// One recording streamed to Volcengine over a WebSocket (SAUC v3 binary frames, sent uncompressed: a 4-byte
/// header, a 4-byte big-endian size, the body). Audio sent before `begin` waits until the first request is out.
final class VolcStream: @unchecked Sendable {
    enum Event: Sendable {
        case partial(text: String, utterances: [API.ASRUtterance])
        case final(text: String)
        case error(String)
    }

    struct Failure: LocalizedError {
        var message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    let events: AsyncStream<Event>
    private let continuation: AsyncStream<Event>.Continuation
    private let task: URLSessionWebSocketTask
    private let lock = NSLock()
    private var begun = false
    private var queued: [Data] = []
    private var closed = false

    private static let session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    init(config: DirectASRConfig) {
        var request = URLRequest(url: config.url, timeoutInterval: 10)
        request.setValue(config.apiKey, forHTTPHeaderField: "X-Api-Key")
        request.setValue(config.resourceId, forHTTPHeaderField: "X-Api-Resource-Id")
        request.setValue(UUID().uuidString, forHTTPHeaderField: "X-Api-Connect-Id")
        (events, continuation) = AsyncStream.makeStream(of: Event.self)
        task = Self.session.webSocketTask(with: request)
        task.maximumMessageSize = 4 << 20
        task.resume()
        receive()
    }

    /// Sends the first request, then whatever audio came before it.
    func begin(start: Data) {
        lock.lock()
        guard !begun, !closed else { lock.unlock(); return }
        begun = true
        let backlog = queued
        queued.removeAll()
        lock.unlock()
        write(Self.frame(type: 0b0001, flags: 0, json: true, body: start))
        for frame in backlog { write(frame) }
    }

    /// 200 ms of 16 kHz mono Int16 PCM; `last` ends the recording and asks for the final.
    func send(_ pcm: Data, last: Bool = false) {
        let frame = Self.frame(type: 0b0010, flags: last ? 0b0010 : 0, json: false, body: pcm)
        lock.lock()
        if closed { lock.unlock(); return }
        if !begun {
            queued.append(frame)
            lock.unlock()
            return
        }
        lock.unlock()
        write(frame)
    }

    func close() {
        lock.lock()
        let was = closed
        closed = true
        lock.unlock()
        guard !was else { return }
        task.cancel(with: .normalClosure, reason: nil)
        continuation.finish()
    }

    private func write(_ frame: Data) {
        task.send(.data(frame)) { [weak self] error in
            if let error { self?.fail("send: \(error.localizedDescription)") }
        }
    }

    private func fail(_ message: String) {
        lock.lock()
        let was = closed
        closed = true
        lock.unlock()
        guard !was else { return }
        continuation.yield(.error(message))
        continuation.finish()
        task.cancel(with: .goingAway, reason: nil)
    }

    private func receive() {
        task.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .failure(let error):
                self.fail(error.localizedDescription)
            case .success(let message):
                guard case .data(let data) = message else { return self.receive() }
                switch Self.parse(data) {
                case .partial(let text, let utterances):
                    self.continuation.yield(.partial(text: text, utterances: utterances))
                    self.receive()
                case .final(let text):
                    self.continuation.yield(.final(text: text))
                    self.close()
                case .error(let message):
                    self.fail(message)
                case nil:
                    self.receive()
                }
            }
        }
    }

    // MARK: Frames

    static func frame(type: UInt8, flags: UInt8, json: Bool, body: Data) -> Data {
        var out = Data([0x11, (type << 4) | flags, json ? 0x10 : 0x00, 0x00])
        var size = UInt32(body.count).bigEndian
        out.append(Data(bytes: &size, count: 4))
        out.append(body)
        return out
    }

    /// A server frame: a result (partial, or the final when it is the last), an error, or nil for anything else.
    static func parse(_ data: Data) -> Event? {
        let b = [UInt8](data)
        guard b.count >= 4 else { return nil }
        func u32(_ at: Int) -> UInt32? {
            guard b.count >= at + 4 else { return nil }
            return UInt32(b[at]) << 24 | UInt32(b[at + 1]) << 16 | UInt32(b[at + 2]) << 8 | UInt32(b[at + 3])
        }
        var pos = Int(b[0] & 0x0F) * 4
        let type = b[1] >> 4, flags = b[1] & 0x0F
        if type == 0b1111 {
            let code = u32(pos) ?? 0
            var message = "upstream ASR error"
            if let size = u32(pos + 4) {
                let end = min(b.count, pos + 8 + Int(size))
                if end > pos + 8 { message = String(decoding: b[(pos + 8)..<end], as: UTF8.self) }
            }
            return .error("\(code) \(message)")
        }
        guard type == 0b1001 else { return nil }
        var last = flags & 0b0010 != 0
        if flags & 0b0001 != 0 {
            guard let seq = u32(pos) else { return nil }
            if Int32(bitPattern: seq) < 0 { last = true }
            pos += 4
        }
        guard let size = u32(pos), b[2] & 0x0F == 0 else { return nil }
        let end = min(b.count, pos + 4 + Int(size))
        let payload = end > pos + 4 ? Data(b[(pos + 4)..<end]) : Data()
        let body = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] ?? [:]
        if body["is_last_package"] as? Bool == true { last = true }
        let result = body["result"] as? [String: Any] ?? [:]
        let text = result["text"] as? String ?? ""
        if last { return .final(text: text) }
        let utterances = (result["utterances"] as? [[String: Any]] ?? []).map {
            API.ASRUtterance(text: $0["text"] as? String ?? "", definite: $0["definite"] as? Bool)
        }
        guard !text.isEmpty || !utterances.isEmpty else { return nil }
        return .partial(text: text, utterances: utterances)
    }
}

// MARK: A whole recording

extension VolcStream {
    /// About this long a piece; each piece of a recording is its own stream.
    static let pieceSeconds = 8.0
    /// Pieces transcribed at once.
    static let parallelPieces = 10

    /// A recording from the file (16 kHz mono Int16 PCM), for when the live stream broke or the recording was
    /// left behind. One Volcengine stream works through audio at about real time however fast it is fed, and
    /// a burst with no pacing comes back cut short (on the runner, 242 of 470 characters). So the recording
    /// is cut at its quietest moments into pieces of about `pieceSeconds`, `parallelPieces` streams run at once,
    /// each fed at four times real time, and the texts are joined.
    static func transcribe(_ pcm: Data, config: DirectASRConfig) async throws -> String {
        let pieces = splitOnSilence(pcm)
        var texts = [String](repeating: "", count: pieces.count)
        try await withThrowingTaskGroup(of: (Int, String).self) { group in
            var next = 0
            while next < min(parallelPieces, pieces.count) {
                let i = next
                group.addTask { (i, try await transcribePiece(pieces[i], config: config)) }
                next += 1
            }
            while let (i, text) = try await group.next() {
                texts[i] = text
                if next < pieces.count {
                    let j = next
                    group.addTask { (j, try await transcribePiece(pieces[j], config: config)) }
                    next += 1
                }
            }
        }
        return joinTexts(texts)
    }

    private static func transcribePiece(_ pcm: Data, config: DirectASRConfig) async throws -> String {
        let stream = VolcStream(config: config)
        stream.begin(start: config.start)
        let chunk = 6400  // 200 ms, the packet size of a live recording
        let feeder = Task {
            var off = 0
            repeat {
                let end = min(pcm.count, off + chunk)
                stream.send(pcm.subdata(in: (pcm.startIndex + off)..<(pcm.startIndex + end)), last: end >= pcm.count)
                off = end
                if off < pcm.count { try await Task.sleep(for: .milliseconds(50)) }
            } while off < pcm.count
        }
        // A stream that never answers is closed; its events then end without a final.
        let watchdog = Task {
            try await Task.sleep(for: .seconds(30 + Double(pcm.count) / 32_000))
            stream.close()
        }
        defer {
            feeder.cancel()
            watchdog.cancel()
            stream.close()
        }
        for await event in stream.events {
            switch event {
            case .final(let text): return text
            case .error(let message): throw Failure(message)
            case .partial: continue
            }
        }
        throw Failure("no final from Volcengine")
    }

    /// Cuts 16 kHz mono Int16 PCM into pieces of about `seconds`, each cut at the quietest 100 ms within a
    /// quarter of a piece of the target, so a word is rarely split.
    static func splitOnSilence(_ pcm: Data, seconds: Double = pieceSeconds) -> [Data] {
        let samples: [Int16] = pcm.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
        let seg = Int(seconds * 16_000), win = 1_600
        guard samples.count > seg * 3 / 2 else { return samples.isEmpty ? [] : [pcm] }
        func bytes(_ from: Int, _ to: Int) -> Data { pcm.subdata(in: (pcm.startIndex + from * 2)..<(pcm.startIndex + to * 2)) }
        var pieces: [Data] = []
        var start = 0
        while samples.count - start > seg * 3 / 2 {
            let target = start + seg
            var best = target, bestEnergy = Int.max
            // Nearest the target first, so on a tie (steady noise) the piece keeps its length.
            let positions = stride(from: target - seg / 4, to: target + seg / 4, by: win).sorted { abs($0 - target) < abs($1 - target) }
            for pos in positions {
                var energy = 0
                for k in stride(from: pos, to: min(pos + win, samples.count), by: 4) { energy += abs(Int(samples[k])) }
                if energy < bestEnergy { best = pos; bestEnergy = energy }
            }
            pieces.append(bytes(start, best))
            start = best
        }
        pieces.append(bytes(start, samples.count))
        return pieces
    }

    /// Joins recognized pieces: nothing between Chinese, one space between Latin words.
    static func joinTexts(_ texts: [String]) -> String {
        func wide(_ c: Unicode.Scalar) -> Bool {
            (0x3000...0x303F).contains(c.value) || (0x4E00...0x9FFF).contains(c.value) || (0xFF00...0xFFEF).contains(c.value)
        }
        var out = ""
        for text in texts where !text.isEmpty {
            if let last = out.unicodeScalars.last, let first = text.unicodeScalars.first,
               !wide(first), !wide(last), !CharacterSet.whitespacesAndNewlines.contains(last) {
                out += " "
            }
            out += text
        }
        return out
    }
}
