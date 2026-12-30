import Testing
@testable import AgentixCore

@Test("Voice prompts preserve the upload name as a single decimal string and keep earlier draft paths")
func voiceAttachmentPaths() {
    let directory = "/tmp/uploads/voice"
    let attachment = VoiceAttachment(directory: directory)
    #expect(attachment.name.count == 19)
    #expect(attachment.name.allSatisfy { $0.isASCII && $0.isNumber })
    let expected = directory + "/" + attachment.name + ".wav"
    let legacy = directory + "/12345678-1234-4567-89ab-123456789abc.wav"
    let prompt = VoiceAttachment.appendVoiceRecordings("check", [legacy, attachment.path])
    #expect(prompt.split(separator: "\n").filter { $0.hasSuffix(".wav") }.map(String.init) == [legacy, expected])
    #expect(VoiceAttachment.appendVoiceRecordings("check", []) == "check")
}
