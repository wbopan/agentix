import Foundation
import Testing
@testable import AgentixCore

@Test("Board read titles survive decoding alongside legacy posts without titles")
func boardReadTitles() throws {
    let json = #"""
    {"name":"read_board","posts":[
        {"seq":3,"agent":"lead","title":"Plan","text":"","done":false},
        {"seq":4,"agent":"worker","text":"Details","done":false}
    ]}
    """#
    let tool = try JSONDecoder().decode(ToolInfo.self, from: Data(json.utf8))
    #expect(tool.posts == [
        BoardReadPost(seq: 3, agent: "lead", title: "Plan", text: "", done: false),
        BoardReadPost(seq: 4, agent: "worker", text: "Details", done: false)
    ])
}
