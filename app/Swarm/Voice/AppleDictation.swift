import AVFoundation
import Speech

/// Both the live microphone and saved drafts provide 16 kHz mono signed PCM.
@MainActor
final class AppleDictation {
    enum Failure: LocalizedError {
        case unsupported, assets, audio

        var errorDescription: String? {
            switch self {
            case .unsupported: "Dictation is unavailable for this language. Choose another in Voice & Input.".localized
            case .assets: "Couldn’t install dictation files. Check your connection and free storage, then retry.".localized
            case .audio: "Couldn’t prepare audio for dictation.".localized
            }
        }
    }

    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let analyzer: SpeechAnalyzer
    private let worker: Task<String, Error>
    private static let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                              channels: 1, interleaved: false)!

    static func prepare(language: String, downloading: () -> Void,
                        partial: @escaping @MainActor (String) -> Void) async throws -> AppleDictation {
        guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: language)) else {
            throw Failure.unsupported
        }
        let module = DictationTranscriber(locale: locale, preset: .progressiveLongDictation)
        do {
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                downloading()
                try await request.downloadAndInstall()
            }
            guard await AssetInventory.status(forModules: [module]) == .installed else { throw Failure.assets }
        } catch { throw Failure.assets }
        try Task.checkCancellation()
        let analyzer = SpeechAnalyzer(modules: [module])
        try await analyzer.prepareToAnalyze(in: format)
        return AppleDictation(module: module, analyzer: analyzer, partial: partial)
    }

    private init(module: DictationTranscriber, analyzer: SpeechAnalyzer,
                 partial: @escaping @MainActor (String) -> Void) {
        self.analyzer = analyzer
        let (sequence, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
        self.input = input
        worker = Task {
            let results = Task {
                var confirmed = ""
                for try await result in module.results {
                    let text = confirmed + String(result.text.characters)
                    if result.isFinal { confirmed = text }
                    partial(text)
                }
                return confirmed.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            do {
                if let end = try await analyzer.analyzeSequence(sequence) {
                    try await analyzer.finalizeAndFinish(through: end)
                } else {
                    await analyzer.cancelAndFinishNow()
                }
                return try await results.value
            } catch {
                results.cancel()
                await analyzer.cancelAndFinishNow()
                throw error
            }
        }
    }

    func send(_ pcm: Data) throws {
        guard !pcm.isEmpty else { return }
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard pcm.count.isMultiple(of: 2),
              let buffer = AVAudioPCMBuffer(pcmFormat: Self.format, frameCapacity: frames),
              let samples = buffer.int16ChannelData?[0] else { throw Failure.audio }
        buffer.frameLength = frames
        pcm.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples, count: pcm.count))
        input.yield(AnalyzerInput(buffer: buffer))
    }

    func finish() async throws -> String {
        input.finish()
        return try await worker.value
    }

    func close() {
        input.finish()
        worker.cancel()
        Task { [analyzer] in await analyzer.cancelAndFinishNow() }
    }

    static func transcribe(_ pcm: Data, language: String) async throws -> String {
        let stream = try await prepare(language: language, downloading: {}, partial: { _ in })
        defer { stream.close() }
        for offset in stride(from: 0, to: pcm.count, by: 6400) {
            try Task.checkCancellation()
            try stream.send(pcm.subdata(in: offset..<min(offset + 6400, pcm.count)))
        }
        return try await stream.finish()
    }
}
