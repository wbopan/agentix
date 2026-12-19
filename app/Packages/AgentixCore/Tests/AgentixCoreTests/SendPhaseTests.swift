// What the send card reads off your message gets from the runner through Swift to the page
// a message waiting behind the running step and timed it out at 90 s.
// As API.makeDecoder.
import Foundation
import Testing
@testable import AgentixCore

private let decoder: JSONDecoder = { let d = JSONDecoder(); d.keyDecodingStrategy = .convertFromSnakeCase; return d }()

private func event(_ json: String) -> ServerEvent { try! decoder.decode(ServerEvent.self, from: Data(json.utf8)) }

private func fields(_ d: SessionDetail, _ id: String) -> [String: Any] {
    d.items.first { $0.id == id }.map(\.sendPhaseFields) ?? ["missing": true]
}

@Suite("Send phase")
@MainActor
struct SendPhaseTests {
    @Test("Behind, held and send times reach the page")
    func sendPhaseFieldsReachThePage() {
        let state = SessionState(id: "c", title: "", cwd: nil, source: "claude", swarm: nil, working: true,
                                 waitingOnYou: false, updated: 0, preview: "", model: nil,
                                 shape: nil, color: nil, models: nil, question: nil, canSend: true, offline: nil)
        var d = SessionDetail(state: state, items: [])

        // The send's receipt: handed into the running turn, behind its step.
        d.apply(upsert: event(#"{"type":"items","upsert":[{"id":"live9","ord":2050000009,"kind":"user","text":"x","ts":1,"live":true,"behind":true,"turn_start":false}]}"#).upsert!, remove: [])
        var f = fields(d, "live9")
        #expect(f["behind"] as? Bool == true && f["held"] == nil, "behind reaches the page: \(f)")

        // Claude Code took it in: no longer behind, held until the model reads it.
        d.apply(upsert: event(#"{"type":"items","upsert":[{"id":"live9","ord":2000000009,"kind":"user","text":"x","ts":1,"live":true,"held":true,"turn_start":false}]}"#).upsert!, remove: [])
        f = fields(d, "live9")
        #expect(f["held"] as? Bool == true && f["behind"] == nil, "held replaces behind: \(f)")

        // Its own turn started: both gone.
        d.apply(upsert: event(#"{"type":"items","upsert":[{"id":"live9","ord":2050000009,"kind":"user","text":"x","ts":1,"live":true}]}"#).upsert!, remove: [])
        f = fields(d, "live9")
        #expect(f["held"] == nil && f["behind"] == nil, "a cleared flag is cleared on the page too: \(f)")

        // A page load (GET /v1/sessions/<id>) decodes the same item, and the times still come through.
        let item = try! decoder.decode(Item.self, from: Data(#"{"id":"live9","ord":1,"kind":"user","live":true,"held":true,"ttft":2.5,"pending_secs":1,"prep_secs":0.5}"#.utf8))
        f = item.sendPhaseFields
        #expect(f["held"] as? Bool == true && f["ttft"] as? Double == 2.5 && f["pendingSecs"] as? Double == 1 && f["prepSecs"] as? Double == 0.5,
              "a loaded item keeps held and the send times: \(f)")
        #expect(JSONSerialization.isValidJSONObject(f), "the fields go to the page as JSON")
    }
}
