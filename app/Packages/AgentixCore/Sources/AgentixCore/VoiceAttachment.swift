/// The upload and the prompt must agree on a path even when the transcript is sent first.
public struct VoiceAttachment: Sendable {
    public let name: String
    public let path: String

    public init(directory: String) {
        // A model copying a UUID into a file tool can drop a whole hyphenated group.
        // Use one decimal string with 9 quintillion possible names. Never parse it as a JS number.
        name = String(UInt64.random(in: 1_000_000_000_000_000_000...9_999_999_999_999_999_999))
        path = directory + "/" + name + ".wav"
    }

    public static func appendVoiceRecordings(_ text: String, _ paths: [String]) -> String {
        guard !paths.isEmpty else { return text }
        let block = "<voice-recording>\n" +
            "The message above is a voice transcript and may contain recognition errors. Original recording:\n" +
            paths.joined(separator: "\n") + "\n" +
            "If any part of the transcript is unclear or doesn't make sense, read the audio using the exact path above. Don't mention the audio or the transcript in your reply.\n" +
            "</voice-recording>"
        return text.isEmpty ? block : text + "\n\n" + block
    }
}
