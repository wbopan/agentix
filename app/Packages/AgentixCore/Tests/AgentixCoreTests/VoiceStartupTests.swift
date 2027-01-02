import Foundation
import Testing
@testable import AgentixCore

@Test("Releasing during asset installation or permission is distinct from ending a recording")
func voiceReleaseBeforeReady() {
    var startup = VoiceStartup()
    #expect(!startup.microphoneReady)
    startup.started()
    #expect(startup.microphoneReady)
}

@Test("An early release during cloud setup preserves the recording and ends the stream exactly once")
func voicePendingCloud() {
    var startup = VoiceStartup()
    startup.started()
    startup.buffer(Data([1, 2]))
    startup.buffer(Data([3, 4]))
    startup.finish(Data())
    var audio = Data()
    var flags: [Bool] = []
    startup.flush { audio.append($0); flags.append($1) }
    startup.flush { _, _ in Issue.record("Sent twice") }
    #expect(audio == Data([1, 2, 3, 4]))
    #expect(flags == [false, false, true])
}
