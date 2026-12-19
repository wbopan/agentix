// Unit tests for UsageAccount identity.
// As the app decodes (API.makeDecoder): account_id arrives as accountId.
import Foundation
import Testing
@testable import AgentixCore

private func decode(_ json: String) -> Usage? {
    let d = JSONDecoder()
    d.keyDecodingStrategy = .convertFromSnakeCase
    return try? d.decode(Usage.self, from: Data(json.utf8))
}

@Suite("Usage account")
@MainActor
struct UsageAccountTests {
    @Test("The hub's answer at the time of the report: the codex slot's new login and the old login's snapshot.")
    func theHubSAnswerAtTheTime() {
        let swapped = decode("""
        {"accounts":[
         {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","email":"ada@example.com","plan":"ChatGPT Pro Lite","limits":[{"id":"weekly_all","title":"Week","remaining":0.55,"key":true}]},
         {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","email":"bob@example.com","plan":"ChatGPT Plus","stale":true,"limits":[{"id":"weekly_all","title":"Week","remaining":0.9,"key":true}]}
        ]}
        """)
        #expect(swapped?.accounts.count == 2, "decodes both accounts")
        if let a = swapped?.accounts, a.count == 2 {
            #expect(a[0].id != a[1].id, "two logins of one slot get different ids (\(a[0].id))")
            #expect(a[0].id == "codex:ada@example.com", "id is the hub's account key (\(a[0].id))")
        }
    }

    @Test("One Google/OpenAI/Anthropic address used by three engines: three rows.")
    func oneGoogleOpenaiAnthropicAddressUsedBy() {
        let oneEmail = decode("""
        {"accounts":[
         {"name":"Claude 2","kind":"claude","slot":"claude-code-2","account_id":"claude:ada","email":"ada@example.com","limits":[]},
         {"name":"Antigravity 2","kind":"antigravity","slot":"antigravity-2","account_id":"agy:ada","email":"ada@example.com","limits":[]},
         {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","email":"ada@example.com","limits":[]},
         {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","limits":[]}
        ]}
        """)
        if let a = oneEmail?.accounts, a.count == 4 {
            #expect(Set(a.map(\.id)).count == 4, "same address in three engines, and a codex login without one: four ids \(a.map(\.id))")
            #expect(a[3].id == "codex:codex:chatgpt", "no email: the registry id, as the hub keys it (\(a[3].id))")
        } else {
            #expect(false, "decodes the one-address accounts")
        }
    }

    @Test("Two machines, each with its own 'Claude 1'; an older runner only puts the email in the note.")
    func twoMachinesEachWithItsOwnClaude() {
        let sameName = decode("""
        {"accounts":[
         {"name":"Claude 1","slot":"claude-code","email":"a@example.com","limits":[]},
         {"name":"Claude 1","slot":"claude-code","note":"c@example.com","limits":[]},
         {"name":"Claude 1","slot":"claude-code","email":"A@example.com","limits":[]}
        ]}
        """)
        if let a = sameName?.accounts, a.count == 3 {
            #expect(a[0].id != a[1].id, "same name, different accounts: different ids")
            #expect(a[0].id == a[2].id, "one account keeps one id whatever the email's case")
        } else {
            #expect(false, "decodes the same-name accounts")
        }
    }
}
