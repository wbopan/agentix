// LinkRoute: outside web links open in the system browser, configured hub/self-hosted domains and
// local machines in the built-in viewer.
import Foundation
import Testing
@testable import AgentixCore

private func opensInApp(_ link: String, hubHost: String? = "agentix.example.test",
                        domains: [String] = ["example.test"]) throws -> Bool {
    let url = try #require(URL(string: link), "bad URL \(link)")
    return LinkRoute.opensInApp(url, hubHost: hubHost, inAppDomains: domains)
}

@Suite("Link route")
struct LinkRouteTests {
    @Test("Configured domains, any subdomain, and the app's own links open in the viewer", arguments: [
        "https://example.test",
        "https://ports.example.test/__ports/open?node=a",
        "https://agentix.example.test/v1/meta",
        "HTTPS://Infra.Example.Test/x",
        "https://example.test./",
        "file:///Users/ada/report.html",
    ])
    func configuredDomainsOpenInApp(_ link: String) throws {
        #expect(try opensInApp(link))
    }

    @Test("The configured hub host alone counts when inAppDomains is empty")
    func hubHostAlone() throws {
        #expect(try opensInApp("https://hub.custom.org/v1/meta", hubHost: "hub.custom.org", domains: []))
        #expect(try !opensInApp("https://other.custom.org/", hubHost: "hub.custom.org", domains: []))
    }

    @Test("An empty saved base falls back to defaultBase instead of masking it")
    func configuredHubHost() {
        #expect(LinkRoute.configuredHubHost(saved: "", defaultBase: "https://hub.example.test") == "hub.example.test")
        #expect(LinkRoute.configuredHubHost(saved: "   ", defaultBase: "https://hub.example.test.") == "hub.example.test",
                "whitespace saved base should fall back to defaultBase")
        #expect(LinkRoute.configuredHubHost(saved: "https://custom.example.test/v1", defaultBase: "https://hub.example.test") == "custom.example.test",
                "non-empty saved base should override defaultBase")
    }

    @Test("Local addresses and Tailscale machines open in the viewer", arguments: [
        "http://localhost:3000/",
        "http://127.0.0.1:8080",
        "http://0.0.0.0:5173",
        "http://[::1]:3000/",
        "http://192.168.1.20/",
        "http://10.0.0.5:9000",
        "http://studio.local:8000",
        "http://100.64.0.1:41120/",
        "http://workstation:3000/",
        "https://workstation.tail1234.ts.net/",
        "http://[fd7a:115c:a1e0::1]:80/",
    ])
    func localAddressesOpenInApp(_ link: String) throws {
        #expect(try opensInApp(link))
    }

    @Test("Everything else goes to the browser", arguments: [
        "https://github.com/example/repo/pull/1",
        "https://www.google.com/search?q=x",
        "https://notexample.test/",
        "https://example.test.evil.com/",
        "http://100.200.1.1/",
        "http://172.32.0.1/",
        "https://8.8.8.8/",
    ])
    func otherLinksOpenInBrowser(_ link: String) throws {
        #expect(try !opensInApp(link))
    }
}
