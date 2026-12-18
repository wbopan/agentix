// Unit tests for LinkRoute: outside web links open in the system browser, configured hub/self-hosted
// domains and local machines in the built-in viewer. Run by scripts/agent-state-check.js with Swarm/LinkRoute.swift.
import Foundation

var failures = 0
func expect(_ link: String, inApp: Bool, hubHost: String? = "agentix.example.test",
            domains: [String] = ["example.test"], line: Int = #line) {
    guard let url = URL(string: link) else { failures += 1; print("FAIL line \(line): bad URL \(link)"); return }
    if LinkRoute.opensInApp(url, hubHost: hubHost, inAppDomains: domains) != inApp {
        failures += 1
        print("FAIL line \(line): \(link) should open \(inApp ? "in the viewer" : "in the browser")")
    }
}

// Configured domains, any subdomain.
expect("https://example.test", inApp: true)
expect("https://ports.example.test/__ports/open?node=a", inApp: true)
expect("https://agentix.example.test/v1/meta", inApp: true)
expect("HTTPS://Infra.Example.Test/x", inApp: true)
expect("https://example.test./", inApp: true)
// Configured hub host alone when inAppDomains is empty.
expect("https://hub.custom.org/v1/meta", inApp: true, hubHost: "hub.custom.org", domains: [])
expect("https://other.custom.org/", inApp: false, hubHost: "hub.custom.org", domains: [])
// Empty saved base in UserDefaults falls back to defaultBase instead of masking it.
if LinkRoute.configuredHubHost(saved: "", defaultBase: "https://hub.example.test") != "hub.example.test" {
    failures += 1; print("FAIL: empty saved base should fall back to defaultBase")
}
if LinkRoute.configuredHubHost(saved: "   ", defaultBase: "https://hub.example.test.") != "hub.example.test" {
    failures += 1; print("FAIL: whitespace saved base should fall back to defaultBase")
}
if LinkRoute.configuredHubHost(saved: "https://custom.example.test/v1", defaultBase: "https://hub.example.test") != "custom.example.test" {
    failures += 1; print("FAIL: non-empty saved base should override defaultBase")
}
// Local addresses.
expect("http://localhost:3000/", inApp: true)
expect("http://127.0.0.1:8080", inApp: true)
expect("http://0.0.0.0:5173", inApp: true)
expect("http://[::1]:3000/", inApp: true)
expect("http://192.168.1.20/", inApp: true)
expect("http://10.0.0.5:9000", inApp: true)
expect("http://studio.local:8000", inApp: true)
// Tailscale machines (RFC 6598 CGNAT range).
expect("http://100.64.0.1:41120/", inApp: true)
expect("http://workstation:3000/", inApp: true)
expect("https://workstation.tail1234.ts.net/", inApp: true)
expect("http://[fd7a:115c:a1e0::1]:80/", inApp: true)
// The app's own links stay in the app.
expect("file:///Users/ada/report.html", inApp: true)
// Everything else goes to the browser.
expect("https://github.com/example/repo/pull/1", inApp: false)
expect("https://www.google.com/search?q=x", inApp: false)
expect("https://notexample.test/", inApp: false)
expect("https://example.test.evil.com/", inApp: false)
expect("http://100.200.1.1/", inApp: false)
expect("http://172.32.0.1/", inApp: false)
expect("https://8.8.8.8/", inApp: false)

if failures > 0 { print("link route tests: \(failures) failed"); exit(1) }
print("link route tests: PASSED")
