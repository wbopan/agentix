import Foundation
import Testing
@testable import AgentixCore

struct DeepLinkTests {
    @Test func roundTrip() throws {
        let links: [DeepLink] = [.agent("review"), .chat("s-1", message: "\u{6587}&\u{7ae0}#1?"),
                                 .wiki, .channels, .settings(nil), .settings("network")]
        for link in links {
            let url = try #require(link.url)
            #expect(DeepLink(url) == link)
        }
    }

    @Test func wikiFilesAndChannelPosts() throws {
        let links: [DeepLink] = [.wikiFile("notes/Meeting notes.md"), .wikiFile("topics/\u{8bb0}\u{5f55}.md"),
                                 .channel("design", post: nil), .channel("design", post: 23)]
        for link in links {
            let url = try #require(link.url)
            #expect(DeepLink(url) == link)
        }
        let endpoints = HubEndpoints(primary: "https://hub.test", alternate: "")
        let wiki = try #require(URL(string: "https://hub.test/#/wiki/topics/notes.md"))
        #expect(DeepLink(wiki, endpoints: endpoints) == .wikiFile("topics/notes.md"))
        let channel = try #require(URL(string: "agentix://channels/demo#24"))
        #expect(DeepLink(channel) == .channel("demo", post: 24))
        for raw in ["wiki//file.md", "wiki/topics/%2e%2e/file.md", "wiki/a%2Fb.md", "wiki/topics/file.md?create",
                    "wiki/file.md#1", "wiki/a%00.md", "wiki/.env", "channels/a/b", "channels/#1", "channels/a#0",
                    "wiki/.private/file.md", "wiki/topic%3Anote.md", "wiki/topic%22note.md", "channels/current!",
                    "channels/_hidden", "channels/abcdefghijklmnopqrstuvwxyz01234567890abcd", "channels/a#-1", "channels/a#1.2", "channels/a#abc", "channels/a?msg=1"] {
            let url = try #require(URL(string: "agentix://" + raw))
            #expect(DeepLink(url) == nil)
        }
    }

    @Test func originsAndPaths() throws {
        let endpoints = HubEndpoints(primary: "https://hub.test", alternate: "https://second.test/base")
        let valid = try #require(URL(string: "https://second.test/base/#/chat/abc"))
        #expect(DeepLink(valid, endpoints: endpoints) == .chat("abc", message: nil))
        for raw in ["https://hub.test.evil.test/#/chat/x", "https://hub.test:1234/#/chat/x",
                    "https://second.test/#/chat/x", "https://hub.test/#//chat/x",
                    "agentix://chat/", "agentix://chat/%2e%2e", "agentix://chat/a%2Fb",
                    "agentix://agent/a?msg=z", "agentix://chat/a?msg=x&msg=y",
                    "agentix://user@chat/x", "agentix://chat/x#unexpected"] {
            let url = try #require(URL(string: raw))
            #expect(DeepLink(url, endpoints: endpoints) == nil)
        }
    }

    @Test func numericSourceAndLegacyHit() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let data = Data(#"[{"id":"s","title":"A","snippet":"Hi","ts":1,"source_id":23},{"id":"t","title":"B","snippet":"Bye","ts":2}]"#.utf8)
        let hits = try decoder.decode([SearchHit].self, from: data)
        #expect(hits.map(\.sourceId) == ["23", nil])
    }

    @Test func messageHit() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let data = Data(#"{"id":"s","title":"Title","snippet":"Hi","ts":1,"source":"item","source_id":"i"}"#.utf8)
        let hit = try decoder.decode(SearchHit.self, from: data)
        #expect(hit.sourceId == "i")
    }
}
