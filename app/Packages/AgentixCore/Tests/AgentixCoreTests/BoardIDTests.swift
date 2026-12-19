// BoardID.copyable: what every Copy ID entry copies.
import Foundation
import Testing
@testable import AgentixCore

@Suite("Board ID")
@MainActor
struct BoardIDTests {
    @Test("Copy ID copies the board id as one mention, never @@")
    func copyableBoardID() {
        #expect(BoardID.copyable("workspace") == "@workspace", "a bare id gets one @")
        #expect(BoardID.copyable("@workspace") == "@workspace", "an id that already has @ is not doubled")
        #expect(BoardID.copyable("@@workspace") == "@workspace", "repeated @ collapse to one")
        #expect(BoardID.copyable(" copy-at-id\n") == "@copy-at-id", "surrounding whitespace is dropped")
        #expect(BoardID.copyable("") == nil, "empty id copies nothing")
        #expect(BoardID.copyable("@") == nil, "a lone @ copies nothing")
    }
}
