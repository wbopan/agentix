import AgentixCore
import Foundation
import Testing

struct HubEndpointsTests {
    let primary = "https://hub.example.test"
    let alternate = "https://direct.example.test"

    @Test func persistedSelectionAndRemoval() throws {
        let name = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let bundled = HubEndpoints(primary: primary, alternate: alternate)
        func load() -> HubEndpoints { .load(from: defaults, fallback: bundled) }
        defaults.set("  ", forKey: "base")
        #expect(load() == bundled)
        defaults.set("https://custom.example.test", forKey: "base")
        #expect(load().alternate.isEmpty)
        let selected = HubEndpoints(primary: primary, alternate: "  \(alternate)  ", route: .alternate)
        selected.save(to: defaults, fallback: bundled)
        #expect(load().active == alternate)
        #expect(defaults.string(forKey: "base") == primary)
        let cleared = HubEndpoints(primary: primary, alternate: "", route: .alternate)
        cleared.save(to: defaults, fallback: bundled)
        #expect(load().route == .primary)
        #expect(load().alternate.isEmpty)
        bundled.save(to: defaults, fallback: bundled)
        #expect(load() == bundled)
        defaults.set(true, forKey: "useAlternateBase")
        defaults.set("https://", forKey: "alternateBase")
        #expect(load().active == primary)
    }

    @Test func validation() {
        for value in ["", "not a URL", "https://", "https://bad host", "file:///tmp",
                      "https://a@b.test", "https://a.test?x=1", "https://a.test#x",
                      "https://a.test:70000", "http://a.test"] {
            let pair = HubEndpoints(primary: primary, alternate: value, route: .alternate)
            #expect(pair.active == primary)
            #expect(pair.route == .primary)
        }
        #expect(HubEndpoints.valid("http://192.168.1.1:8080", alternate: false))
        #expect(HubEndpoints.valid("http://127.0.0.1:41100", alternate: true))
        #expect(HubEndpoints.valid("http://[::1]:41100", alternate: true))
        #expect(HubEndpoints.valid("https://direct.example.test:8443/hub/", alternate: true))
    }
}
