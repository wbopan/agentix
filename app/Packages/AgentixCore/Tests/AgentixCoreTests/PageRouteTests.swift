// PageRoute: a `file://` page opens through swarmd's /__fs/open, a localhost page opens directly or
// through an optional ports proxy, and both show their own address back.
import Foundation
import Testing
@testable import AgentixCore

private let base = "https://agentix.example.test"
private let portsHost = "ports.example.test"
private let portsPath = "/__ports/open"
private let token = "app-token-xyz"

private struct Opened {
    var site: String
    var path: String
    var query: [String: String]
}

private func opened(_ address: String, machine: String = "cloud", port: Int = PageRoute.runnerPort,
                    site base: String = base, proxy: String? = portsHost) throws -> Opened {
    let url = try #require(URL(string: address))
    let out = PageRoute.load(url, machine: machine, port: port, token: token, base: base,
                             portsHost: proxy, portsOpenPath: portsPath)
    let c = try #require(URLComponents(url: out, resolvingAgainstBaseURL: false), "no address for \(address)")
    let scheme = try #require(c.scheme), host = try #require(c.host)
    var query: [String: String] = [:]
    for item in c.queryItems ?? [] { query[item.name] = item.value ?? "" }
    let hostPort = c.port.map { "\(host):\($0)" } ?? host
    return Opened(site: "\(scheme)://\(hostPort)", path: c.path, query: query)
}

private func shown(_ address: String, port: Int?, proxy: String? = portsHost) -> String? {
    guard let url = URL(string: address) else { return nil }
    return PageRoute.shown(url, port: port, base: base, portsHost: proxy, portsOpenPath: portsPath)?.absoluteString
}

@Suite("Page route")
struct PageRouteTests {
    @Test func prefixedFileAndLateRedirect() throws {
        let original = base + "/hub/"
        let logical = URL(fileURLWithPath: "/demo/page.html")
        let redirect = PageRoute.load(logical, machine: "cloud", port: 0, token: token, base: original)
        #expect(PageRoute.shown(redirect, port: nil, base: original) == nil)
        #expect(PageRoute.shown(redirect, port: nil, base: "https://other.example.test") == nil)
        let loaded = try #require(URL(string: original + "__fs/cloud/demo/page.html"))
        #expect(PageRoute.shown(loaded, port: nil, base: original) == logical)
    }

    @Test("A file:// page goes to swarmd's /__fs/open, never through the ports site")
    func filePageOpensOnSwarmd() throws {
        let page = try opened("file:///home/ada/artifacts/memory-polish/wiki-ui-mockups.html")
        #expect(page.site == "https://agentix.example.test")
        #expect(page.path == "/__fs/open")
        #expect(page.query["machine"] == "cloud")
        #expect(page.query["path"] == "/home/ada/artifacts/memory-polish/wiki-ui-mockups.html")
        #expect(page.query["token"] == token)

        let url = try #require(URL(string: "file:///home/ada/artifacts/x/p.html"))
        let got = PageRoute.load(url, machine: "cloud", port: PageRoute.runnerPort, token: token, base: base,
                                 portsHost: portsHost, portsOpenPath: portsPath).absoluteString
        #expect(!got.contains("ports.example.test") && !got.contains("/v1/fs"), "a file:// page still goes through the ports site: \(got)")
    }

    @Test("A file on another machine names that machine and keeps its path")
    func fileOnAnotherMachine() throws {
        let page = try opened("file:///Users/ada/artifacts/release/notes.pdf", machine: "mac-mini")
        #expect(page.query["machine"] == "mac-mini")
        #expect(page.query["path"] == "/Users/ada/artifacts/release/notes.pdf")
    }

    @Test("A space and a plus in a file name survive")
    func escapedFileName() throws {
        let page = try opened("file:///home/ada/artifacts/a%20b/c+d.svg")
        #expect(page.query["path"] == "/home/ada/artifacts/a b/c+d.svg")
    }

    @Test("A custom base keeps its host and still uses /__fs/open")
    func customBase() throws {
        let page = try opened("file:///home/ada/artifacts/x/p.html", site: "https://staging.example.test/")
        #expect(page.site == "https://staging.example.test")
        #expect(page.path == "/__fs/open")
    }

    @Test("Without a ports proxy, localhost loads directly, preserving path and query")
    func localhostDirect() throws {
        let page = try opened("http://localhost:5173/app?x=1", machine: "worker", port: 5173, proxy: nil)
        #expect(page.site == "http://localhost:5173")
        #expect(page.path == "/app")
        #expect(page.query["x"] == "1")
    }

    @Test("With a ports proxy, localhost opens on the proxy naming the machine, port, path and token")
    func localhostThroughProxy() throws {
        let page = try opened("http://localhost:5173/app?x=1", machine: "worker", port: 5173)
        #expect(page.site == "https://ports.example.test")
        #expect(page.path == portsPath)
        #expect(page.query["node"] == "worker")
        #expect(page.query["port"] == "5173")
        #expect(page.query["path"] == "/app?x=1")
        #expect(page.query["token"] == token)

        let bare = try opened("http://127.0.0.1:8080", machine: "devbox", port: 8080)
        #expect(bare.query["path"] == "/", "a bare localhost address keeps its root path")
        #expect(bare.site == "https://ports.example.test")
    }

    @Test("A swarmd file shows its file:// address, not the internal one")
    func shownFileAddress() {
        #expect(shown("https://agentix.example.test/__fs/cloud/home/ada/artifacts/memory-polish/wiki-ui-mockups.html", port: nil)
                == "file:///home/ada/artifacts/memory-polish/wiki-ui-mockups.html")
        #expect(shown("https://agentix.example.test/__fs/cloud/home/ada/artifacts/memory-polish/img/a.png", port: nil)
                == "file:///home/ada/artifacts/memory-polish/img/a.png", "a relative file of the page")
        #expect(shown("https://agentix.example.test/__fs/mac-mini/Users/ada/artifacts/a%20b/c.html", port: nil)
                == "file:///Users/ada/artifacts/a%20b/c.html", "an encoded space comes back as the file's real path")
        #expect(shown("https://agentix.example.test/__fs/c/mabc12.4.AbC-_0123456789abcdefghijklmnopqrstuvwxyzABCDEF/cloud/home/ada/artifacts/demo/img/a.png", port: nil)
                == "file:///home/ada/artifacts/demo/img/a.png", "a page under a folder grant shows its file:// address, not the grant")
        #expect(shown("https://agentix.example.test/__fs/c/home/ada/artifacts/demo/a.html", port: nil)
                == "file:///home/ada/artifacts/demo/a.html", "a machine called c on the cookie route still shows its path")
    }

    @Test("Other addresses show themselves, and redirects in flight show nothing")
    func shownOtherAddresses() {
        #expect(shown("https://agentix.example.test/__fs/open?machine=cloud", port: nil) == nil)
        #expect(shown("https://agentix.example.test/v1/meta", port: nil) == "https://agentix.example.test/v1/meta")
        #expect(shown("https://agentix.example.test/__fs/cloud", port: nil) == "https://agentix.example.test/__fs/cloud")
        #expect(shown("https://ports.example.test/app/x", port: 5173) == "http://localhost:5173/app/x")
        #expect(shown("https://ports.example.test/__port/9000/api", port: 5173) == "http://localhost:9000/api")
        #expect(shown("https://ports.example.test/__ports/open?node=cloud", port: 5173) == nil)
        #expect(shown("https://github.com/example/repo", port: nil) == "https://github.com/example/repo")
    }

    @Test("The address the tab keeps never carries the token", arguments: [
        "https://agentix.example.test/__fs/cloud/home/ada/artifacts/x/p.html",
        "https://ports.example.test/app/x",
    ])
    func shownAddressHasNoToken(_ address: String) {
        let got = shown(address, port: 5173)
        #expect(got.map { !$0.contains(token) } ?? true, "the shown address carries the token: \(got ?? "nil")")
    }
}
