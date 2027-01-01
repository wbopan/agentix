import Testing
@testable import AgentixCore

struct NavigationMenuTests {
    @Test func preservesForwardHistory() {
        var history = NavigationHistory<String>()
        for entry in ["one", "two", "three", "four"] { history.visit(entry) }
        #expect(history.select(at: 1, matching: "two"))
        #expect(history.previous == "one")
        #expect(history.goForward() == "three")
        history.visit("five")
        #expect(!history.select(at: 3, matching: "four"))
        #expect(!history.select(at: -1, matching: "one"))
        #expect(history.current == "five")
    }

    @Test func settingsAliases() {
        for (query, pane) in [("theme", SettingsPane.display), ("endpoint", .network),
                              ("dnd", .notifications), ("hotkeys", .voice), ("build", .mechanismsMap)] {
            #expect(SettingsCatalog.search(query).first?.pane == pane)
        }
    }
}
