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

@Test("A mixed SSE burst applies the read before a later alert, and the reverse order revokes it")
func mixedNotificationBatch() async throws {
    let queue = EventBatchQueue<ServerEvent>()
    let read = ServerEvent(type: "state", seq: 1, session: "a")
    let unread = ServerEvent(type: "state", seq: 2, session: "a")
    let alert = ServerEvent(type: "local_notification", session: "a", id: "new")
    for item in [read, unread, alert] { queue.push(item) }
    let events = try await queue.next()
    let batch = try #require(events)
    var ledger = LocalAlertLedger()
    var ticket: String?
    let changed = batch.applyInOrder { event in
        ticket = ledger.reserve(session: "a", step: event.id, request: nil)
    } update: { event in
        if event.seq == 1 { ledger.clear(["a"]) }
    }
    let id = try #require(ticket)
    #expect(changed)
    #expect(ledger.isPending(id))
    let metadata = [ServerEvent(type: "notification_mode"), alert, ServerEvent(type: "caught_up")]
    let replayChanged = metadata.applyInOrder(notification: { _ in }, update: { _ in Issue.record("Unexpected update") })
    #expect(!replayChanged)
    let next = ServerEvent(type: "local_notification", session: "a", id: "next")
    _ = [next, read].applyInOrder { event in
        ticket = ledger.reserve(session: "a", step: event.id, request: nil)
    } update: { _ in ledger.clear(["a"]) }
    let nextID = try #require(ticket)
    #expect(!ledger.isPending(nextID))
}
