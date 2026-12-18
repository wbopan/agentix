// Unit tests for PageRoute: a `file://` page opens through swarmd's /__fs/open, a localhost page
// opens directly or through an optional ports proxy, and both show their own address back.
// Run by scripts/agent-state-check.js with Swarm/PageRoute.swift.
import Foundation

var failures = 0
let base = "https://agentix.example.test"
let portsHost = "ports.example.test"
let portsPath = "/__ports/open"
let token = "app-token-xyz"

func fail(_ why: String, line: Int) {
    failures += 1
    print("FAIL line \(line): \(why)")
}

func check(_ what: String, _ got: String?, _ want: String?, line: Int = #line) {
    if got != want { fail("\(what)\n  got  \(got ?? "nil")\n  want \(want ?? "nil")", line: line) }
}

func opened(_ address: String, machine: String = "cloud", port: Int = PageRoute.runnerPort,
            site base: String = base, proxy: String? = portsHost)
    -> (site: String, path: String, query: [String: String])? {
    guard let url = URL(string: address) else { return nil }
    let out = PageRoute.load(url, machine: machine, port: port, token: token, base: base,
                             portsHost: proxy, portsOpenPath: portsPath)
    guard let c = URLComponents(url: out, resolvingAgainstBaseURL: false), let scheme = c.scheme, let host = c.host else { return nil }
    var query: [String: String] = [:]
    for item in c.queryItems ?? [] { query[item.name] = item.value ?? "" }
    let hostPort = c.port.map { "\(host):\($0)" } ?? host
    return ("\(scheme)://\(hostPort)", c.path, query)
}

func shown(_ address: String, port: Int?, proxy: String? = portsHost) -> String? {
    guard let url = URL(string: address) else { return nil }
    return PageRoute.shown(url, port: port, base: base, portsHost: proxy, portsOpenPath: portsPath)?.absoluteString
}

// --- A file:// page goes to swarmd, never through the ports site ---

if let page = opened("file:///home/ada/artifacts/memory-polish/wiki-ui-mockups.html") {
    check("a file:// HTML page opens on swarmd", page.site, "https://agentix.example.test")
    check("through /__fs/open", page.path, "/__fs/open")
    check("naming the machine", page.query["machine"], "cloud")
    check("with the file's absolute path", page.query["path"], "/home/ada/artifacts/memory-polish/wiki-ui-mockups.html")
    check("and the app's token", page.query["token"], token)
} else { fail("a file:// page produced no address", line: #line) }

if let page = opened("file:///Users/ada/artifacts/release/notes.pdf", machine: "mac-mini") {
    check("a PDF on a Mac names that machine", page.query["machine"], "mac-mini")
    check("with its Mac path", page.query["path"], "/Users/ada/artifacts/release/notes.pdf")
} else { fail("a PDF produced no address", line: #line) }

if let page = opened("file:///home/ada/artifacts/a%20b/c+d.svg") {
    check("a space and a plus in a file name survive", page.query["path"], "/home/ada/artifacts/a b/c+d.svg")
} else { fail("an SVG produced no address", line: #line) }

if let url = URL(string: "file:///home/ada/artifacts/x/p.html") {
    let got = PageRoute.load(url, machine: "cloud", port: PageRoute.runnerPort, token: token, base: base,
                             portsHost: portsHost, portsOpenPath: portsPath).absoluteString
    if got.contains("ports.example.test") || got.contains("/v1/fs") {
        fail("a file:// page still goes through the ports site: \(got)", line: #line)
    }
}

if let page = opened("file:///home/ada/artifacts/x/p.html", site: "https://staging.example.test/") {
    check("a custom base keeps its host", page.site, "https://staging.example.test")
    check("and still uses /__fs/open", page.path, "/__fs/open")
} else { fail("a custom base produced no address", line: #line) }

// --- A localhost page opens directly when no ports proxy is configured, or through the proxy when configured ---

if let page = opened("http://localhost:5173/app?x=1", machine: "worker", port: 5173, proxy: nil) {
    check("without a ports proxy, localhost loads directly", page.site, "http://localhost:5173")
    check("preserving path", page.path, "/app")
    check("preserving query", page.query["x"], "1")
} else { fail("direct localhost produced no address", line: #line) }

if let page = opened("http://localhost:5173/app?x=1", machine: "worker", port: 5173) {
    check("with a ports proxy, localhost opens on the proxy", page.site, "https://ports.example.test")
    check("through the configured open path", page.path, portsPath)
    check("naming the machine", page.query["node"], "worker")
    check("and its port", page.query["port"], "5173")
    check("with the page's path and query", page.query["path"], "/app?x=1")
    check("and the app's token", page.query["token"], token)
} else { fail("a localhost page produced no address", line: #line) }

if let page = opened("http://127.0.0.1:8080", machine: "devbox", port: 8080) {
    check("a bare localhost address keeps its root path", page.query["path"], "/")
    check("on the ports site", page.site, "https://ports.example.test")
} else { fail("a bare localhost address produced no address", line: #line) }

// --- What the address field shows back ---

check(
    "a swarmd file shows its file:// address, not the internal one",
    shown("https://agentix.example.test/__fs/cloud/home/ada/artifacts/memory-polish/wiki-ui-mockups.html", port: nil),
    "file:///home/ada/artifacts/memory-polish/wiki-ui-mockups.html"
)
check(
    "a relative file of the page shows its own file:// address",
    shown("https://agentix.example.test/__fs/cloud/home/ada/artifacts/memory-polish/img/a.png", port: nil),
    "file:///home/ada/artifacts/memory-polish/img/a.png"
)
check(
    "an encoded space in the address comes back as the file's real path",
    shown("https://agentix.example.test/__fs/mac-mini/Users/ada/artifacts/a%20b/c.html", port: nil),
    "file:///Users/ada/artifacts/a%20b/c.html"
)
check(
    "a page under a folder grant shows its file:// address, not the grant",
    shown("https://agentix.example.test/__fs/c/mabc12.4.AbC-_0123456789abcdefghijklmnopqrstuvwxyzABCDEF/cloud/home/ada/artifacts/demo/img/a.png", port: nil),
    "file:///home/ada/artifacts/demo/img/a.png"
)
check(
    "a machine called c on the cookie route still shows its path",
    shown("https://agentix.example.test/__fs/c/home/ada/artifacts/demo/a.html", port: nil),
    "file:///home/ada/artifacts/demo/a.html"
)
check("the /__fs/open redirect shows nothing while it is in flight", shown("https://agentix.example.test/__fs/open?machine=cloud", port: nil), nil)
check("a page on swarmd that is not a file shows itself", shown("https://agentix.example.test/v1/meta", port: nil), "https://agentix.example.test/v1/meta")
check("a bare /__fs/<machine> with no path shows itself", shown("https://agentix.example.test/__fs/cloud", port: nil), "https://agentix.example.test/__fs/cloud")
check("a localhost page still shows its localhost address", shown("https://ports.example.test/app/x", port: 5173), "http://localhost:5173/app/x")
check("another port of the same machine still shows that port", shown("https://ports.example.test/__port/9000/api", port: 5173), "http://localhost:9000/api")
check("the ports-site redirect shows nothing while it is in flight", shown("https://ports.example.test/__ports/open?node=cloud", port: 5173), nil)
check("any other web page shows itself", shown("https://github.com/example/repo", port: nil), "https://github.com/example/repo")

// The address the tab keeps never carries the token.
for address in [
    "https://agentix.example.test/__fs/cloud/home/ada/artifacts/x/p.html",
    "https://ports.example.test/app/x",
] {
    if let got = shown(address, port: 5173), got.contains(token) {
        fail("the shown address carries the token: \(got)", line: #line)
    }
}

if failures > 0 {
    print("page route tests: \(failures) FAILED")
    exit(1)
}
print("page route tests: PASSED")
