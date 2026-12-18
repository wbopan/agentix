// Unit tests for BoardID.copyable, what every Copy ID entry copies. Run by scripts/agent-state-check.js,
// which compiles this with Swarm/BoardID.swift.
import Foundation

var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

check(BoardID.copyable("workspace") == "@workspace", "a bare id gets one @")
check(BoardID.copyable("@workspace") == "@workspace", "an id that already has @ is not doubled")
check(BoardID.copyable("@@workspace") == "@workspace", "repeated @ collapse to one")
check(BoardID.copyable(" copy-at-id\n") == "@copy-at-id", "surrounding whitespace is dropped")
check(BoardID.copyable("") == nil, "empty id copies nothing")
check(BoardID.copyable("@") == nil, "a lone @ copies nothing")

if failures > 0 { print("board id: \(failures) FAILED"); exit(1) }
print("board id: PASSED")
