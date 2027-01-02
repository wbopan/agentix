import Testing
@testable import AgentixCore

@Test("Clear invalidates an alert waiting for permission without silencing the next message")
func localAlertClearDuringAuthorization() throws {
    var ledger = LocalAlertLedger()
    let firstID = ledger.reserve(session: "a", step: "1", request: nil)
    let first = try #require(firstID)
    let otherID = ledger.reserve(session: "b", step: "1", request: nil)
    let other = try #require(otherID)
    let duplicate = ledger.reserve(session: "a", step: "1", request: nil)
    #expect(duplicate == nil)
    ledger.clear(["a"])
    let nextID = ledger.reserve(session: "a", step: "2", request: nil)
    let next = try #require(nextID)
    #expect(!ledger.isPending(first))
    #expect(ledger.isPending(other))
    #expect(ledger.isPending(next))
    let replay = ledger.reserve(session: "a", step: "1", request: nil)
    #expect(replay == nil)
}

@Test("Repeated question alerts use the request identity after delivery")
func localAlertRequestIdentity() throws {
    var ledger = LocalAlertLedger()
    let questionID = ledger.reserve(session: "a", step: nil, request: "1")
    let question = try #require(questionID)
    ledger.finish(question)
    let duplicate = ledger.reserve(session: "a", step: nil, request: "1")
    #expect(duplicate == nil)
    let step = ledger.reserve(session: "a", step: "1", request: nil)
    #expect(step != nil)
}
