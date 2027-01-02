import Foundation

/// Microphone readiness and recognizer readiness are independent. A hold can
/// end while the cloud handshake is still pending.
public struct VoiceStartup {
    public private(set) var microphoneReady = false
    private var buffered: [Data] = []
    private var tail: Data?

    public init() {}

    public mutating func started() { microphoneReady = true }

    public mutating func buffer(_ chunk: Data) { buffered.append(chunk) }

    public mutating func finish(_ chunk: Data) { tail = chunk }

    public mutating func flush(_ send: (Data, Bool) -> Void) {
        for chunk in buffered { send(chunk, false) }
        if let tail { send(tail, true) }
        buffered.removeAll()
        tail = nil
    }
}
