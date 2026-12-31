import Testing
@testable import AgentixCore

@Suite("Agent selection")
struct AgentDestinationTests {
    private func route(
        pin: String? = nil, archived: Bool = false, current: String? = "a",
        previous: String? = nil, home: String? = "home", split: Bool
    ) -> SwarmRouting.AgentDestination {
        let row = pin.map {
            SessionSummary(id: "b", title: "B", working: false, waitingOnYou: false,
                           pin: $0, updated: 1, preview: "")
        }
        return SwarmRouting.agentDestination(
            target: "b", sidebarRow: row, archived: archived, current: current,
            previous: previous, home: home, split: split
        )
    }

    @Test("Top-level and nested pins always select their own page", arguments: [true, false])
    func pinned(split: Bool) {
        for pin in ["toplevel", "host"] {
            #expect(route(pin: pin, split: split) == .main)
            #expect(route(pin: pin, current: nil, previous: "a", split: split) == .main)
            #expect(route(pin: pin, current: "b", split: split) == .main)
        }
        #expect(route(home: "b", split: split) == .main)
    }

    @Test("Overview and chat links keep the active page, even with a stale archived pin",
          arguments: [true, false])
    func beside(split: Bool) {
        let expected: SwarmRouting.AgentDestination = split ? .pane(main: "a") : .drawer(main: "a")
        #expect(route(split: split) == expected)
        #expect(route(pin: "none", split: split) == expected)
        #expect(route(archived: true, split: split) == expected)
        #expect(route(pin: "host", archived: true, split: split) == expected)
        #expect(route(pin: "toplevel", archived: true, split: split) == expected)
        #expect(route(current: "b", split: split) == .main)
    }

    @Test("Pages restore a chat before opening a peer", arguments: [true, false])
    func page(split: Bool) {
        let prior: SwarmRouting.AgentDestination = split ? .pane(main: "a") : .drawer(main: "a")
        let home: SwarmRouting.AgentDestination = split ? .pane(main: "home") : .drawer(main: "home")
        #expect(route(current: nil, previous: "a", split: split) == prior)
        #expect(route(archived: true, current: nil, split: split) == home)
        #expect(route(current: nil, home: nil, split: split) == .main)
    }
}
