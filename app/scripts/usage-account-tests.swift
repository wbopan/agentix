// Unit tests for UsageAccount identity.
// Run by scripts/agent-state-check.js, which compiles this with Swarm/Models.swift.
import Foundation

nonisolated(unsafe) var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

// As the app decodes (API.makeDecoder): account_id arrives as accountId.
func decode(_ json: String) -> Usage? {
    let d = JSONDecoder()
    d.keyDecodingStrategy = .convertFromSnakeCase
    return try? d.decode(Usage.self, from: Data(json.utf8))
}

// The hub's answer at the time of the report: the codex slot's new login and the old login's snapshot.
let swapped = decode("""
{"accounts":[
 {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","email":"ada@example.com","plan":"ChatGPT Pro Lite","limits":[{"id":"weekly_all","title":"Week","remaining":0.55,"key":true}]},
 {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","email":"bob@example.com","plan":"ChatGPT Plus","stale":true,"limits":[{"id":"weekly_all","title":"Week","remaining":0.9,"key":true}]}
]}
""")
check(swapped?.accounts.count == 2, "decodes both accounts")
if let a = swapped?.accounts, a.count == 2 {
    check(a[0].id != a[1].id, "two logins of one slot get different ids (\(a[0].id))")
    check(a[0].id == "codex:ada@example.com", "id is the hub's account key (\(a[0].id))")
}

// One Google/OpenAI/Anthropic address used by three engines: three rows.
let oneEmail = decode("""
{"accounts":[
 {"name":"Claude 2","kind":"claude","slot":"claude-code-2","account_id":"claude:ada","email":"ada@example.com","limits":[]},
 {"name":"Antigravity 2","kind":"antigravity","slot":"antigravity-2","account_id":"agy:ada","email":"ada@example.com","limits":[]},
 {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","email":"ada@example.com","limits":[]},
 {"name":"Codex","kind":"codex","slot":"codex","account_id":"codex:chatgpt","limits":[]}
]}
""")
if let a = oneEmail?.accounts, a.count == 4 {
    check(Set(a.map(\.id)).count == 4, "same address in three engines, and a codex login without one: four ids \(a.map(\.id))")
    check(a[3].id == "codex:codex:chatgpt", "no email: the registry id, as the hub keys it (\(a[3].id))")
} else {
    check(false, "decodes the one-address accounts")
}

// Two machines, each with its own "Claude 1"; an older runner only puts the email in the note.
let sameName = decode("""
{"accounts":[
 {"name":"Claude 1","slot":"claude-code","email":"a@example.com","limits":[]},
 {"name":"Claude 1","slot":"claude-code","note":"c@example.com","limits":[]},
 {"name":"Claude 1","slot":"claude-code","email":"A@example.com","limits":[]}
]}
""")
if let a = sameName?.accounts, a.count == 3 {
    check(a[0].id != a[1].id, "same name, different accounts: different ids")
    check(a[0].id == a[2].id, "one account keeps one id whatever the email's case")
} else {
    check(false, "decodes the same-name accounts")
}

if failures > 0 { print("usage account tests: \(failures) failure(s)"); exit(1) }
print("usage account tests: ok")
