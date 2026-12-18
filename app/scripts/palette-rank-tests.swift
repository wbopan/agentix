// Unit tests for PaletteRank, the command center's order (flat agent model).
// Run by scripts/agent-state-check.js, compiled with Swarm/PaletteRank.swift and Swarm/Fuzzy.swift.
import Foundation

var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

let now = 1_800_000_000.0
let day = 86_400.0

typealias R = PaletteRank
func cmd(_ title: String, _ zh: [String] = [], _ rel: R.Relation = .command, uses: Int = 0) -> R.Item {
    R.Item(texts: [title] + zh, relation: rel, uses: uses)
}
func agent(_ name: String, _ rel: R.Relation, uses: Int = 0) -> R.Item {
    R.Item(texts: [name], relation: rel, uses: uses)
}
func order(_ items: [R.Item], _ query: String) -> [String] {
    R.rank(items, query: query).map { items[$0].texts[0] }
}

// Relations: what a row is to the place.
let onX = R.Place(target: "x", pinned: ["p", "x"], peers: ["x", "peer-a", "peer-b"])
check(R.relation(command: "archive", at: onX) == .action, "archive acts on the agent")
check(R.relation(command: "pinUnder", at: onX) == .action, "pinUnder acts on the agent")
check(R.relation(command: "settings", at: onX) == .command, "settings is a plain command")
check(R.relation(command: "newTab", at: onX) == .command, "page commands are plain without a page")
var onPage = onX
onPage.pageOnScreen = true
check(R.relation(command: "closeTab", at: onPage) == .action, "page commands rise while a page is on screen")
check(R.relation(command: "archive", at: R.Place()) == .command, "no target on Home: no actions")
check(R.relation(agent: "x", at: onX) == .target, "the target itself, even when pinned")
check(R.relation(agent: "p", at: onX) == .pinned, "pinned agent")
check(R.relation(agent: "peer-a", at: onX) == .peer, "interacted peer")
check(R.relation(agent: "q", at: onX) == .other, "other agent")

// On agent X, typing "ar": Archive comes before agent Aria-bot.
let onAgent = [agent("Aria-bot", .other), cmd("Archive", ["终止"], .action), cmd("Change Avatar", [], .action)]
check(order(onAgent, "ar").first == "Archive", "ar: Archive first, got \(order(onAgent, "ar"))")
let onAgent2 = [agent("Aria-bot", .pinned, uses: 4), cmd("Archive", [], .action)]
check(order(onAgent2, "ar").first == "Archive", "ar: Archive beats a pinned, lightly used agent")

// Pinned beats peer beats other at equal match.
let agents = [agent("worker-c", .other), agent("worker-b", .peer), agent("worker-a", .pinned)]
check(order(agents, "work") == ["worker-a", "worker-b", "worker-c"], "pinned > peer > other, got \(order(agents, "work"))")
check(order(agents, "") == ["worker-a", "worker-b", "worker-c"], "same order with nothing typed")

// Frequent beats rare at equal match and relation.
let used = [agent("deploy-rare", .other), agent("deploy-often", .other, uses: R.usePoints([now - 60, now - 3600], now: now))]
check(order(used, "dep").first == "deploy-often", "frequent first, got \(order(used, "dep"))")
// Use lifts one step, not two.
let lift = [agent("api-peer", .peer), agent("api-other", .other, uses: 15)]
check(order(lift, "api").first == "api-other", "much use lifts an other agent over an unused peer")
let noTwo = [agent("api-pinned", .pinned), agent("api-other", .other, uses: 15)]
check(order(noTwo, "api").first == "api-pinned", "use never lifts two steps")

// Match points: exact name beats a word-start action; a name prefix beats a loose action.
let exact = [cmd("Show Overview", [], .action), agent("ov", .other)]
check(order(exact, "ov").first == "ov", "exact name first, got \(order(exact, "ov"))")
let word = [cmd("Rename", [], .action), agent("rn-bot", .other)]
check(order(word, "rn").first == "rn-bot", "word start beats a loose action match, got \(order(word, "rn"))")

// Pinyin: initials and full syllables count as word starts.
check(Fuzzy.tight("zz", "终止") == .exact, "initials spell the whole name")
check(Fuzzy.tight("zhongzhi", "终止") == .exact, "full pinyin spells the whole name")
check(Fuzzy.tight("zhi", "终止") == .word, "a later character starts a word")
check(Fuzzy.tight("arc", "Archive") == .prefix, "prefix")
check(Fuzzy.tight("bot", "Aria-bot") == .word, "after a hyphen")
let zh = [agent("Kiki-zz", .other), cmd("Archive", ["终止"], .action)]
check(order(zh, "zz").first == "Archive", "终止 by its initials, exact")

// A pinned agent used a lot can pass an action (one step).
let heavy = [cmd("Archive", [], .action), agent("Aria-bot", .pinned, uses: 15)]
check(order(heavy, "ar").first == "Aria-bot", "use lifts one step")

// Equal rows keep their given order, whatever is typed.
let ties = [agent("alpha one", .other), agent("alpha two", .other), agent("alpha three", .other)]
for q in ["", "a", "al", "alp", "alpha"] {
    check(order(ties, q) == ["alpha one", "alpha two", "alpha three"], "stable on '\(q)': \(order(ties, q))")
}

// Use points.
check(R.usePoints([], now: now) == 0, "unused")
check(R.usePoints([now - 100], now: now) == 4, "today")
check(R.usePoints([now - 3 * day], now: now) == 2, "this week")
check(R.usePoints([now - 20 * day], now: now) == 1, "this month")
check(R.usePoints([now - 40 * day], now: now) == 0, "older")
check(R.usePoints(Array(repeating: now - 100, count: 10), now: now) == 15, "capped")

// The composer's @ menu: interacted peers > pinned > other.
func mention(_ label: String, _ id: String, brief: String = "", isPeer: Bool = false, pinned: Bool = false,
             uses: Int = 0) -> R.Item {
    R.Item(texts: [label, id], extra: brief.isEmpty ? [] : [brief],
           relation: R.mentionRelation(isPeer: isPeer, pinned: pinned), uses: uses)
}
func morder(_ items: [R.Item], _ q: String) -> [String] {
    R.rank(items, query: q, mentions: true).map { items[$0].texts[0] }
}
check(R.mentionRelation(isPeer: true, pinned: true) == .peer, "peer wins over pinned for @")
let board = [mention("滑动引用", "swipe-quote", brief: "左滑一行加引用"),
             mention("Infra", "kenil", brief: "管理和开发 infra", pinned: true),
             mention("命令面板排序", "cmdk-rank", isPeer: true)]
check(morder(board, "") == ["命令面板排序", "Infra", "滑动引用"], "empty @: peer, pinned, other: \(morder(board, ""))")
check(morder(board, "hd").first == "滑动引用", "@ by pinyin initials across agents: \(morder(board, "hd"))")
check(morder(board, "swipe").first == "滑动引用", "@ by id")
check(morder(board, "kenil").first == "Infra", "@ by id, exact")
check(morder(board, "管理").first == "Infra", "@ by brief title word")
let briefLoose = [mention("Alpha", "alpha", brief: "a long line about reviewing things")]
check(morder(briefLoose, "rvw").isEmpty, "a loose match in a brief title does not count")
let mpeers = [mention("work-c", "c"), mention("work-b", "b", pinned: true), mention("work-a", "a", isPeer: true)]
check(morder(mpeers, "work") == ["work-a", "work-b", "work-c"], "@ order at equal match: \(morder(mpeers, "work"))")

// All @ menus protect explicit names and ids even against a heavily used, busy worker.
var busy = mention("Search Helper", "search-helper", isPeer: true, uses: 15)
busy.priority = .init(own: true, active: true, now: now)
var recent = mention("Search News", "news")
recent.priority = .init(lastWork: now - 60, now: now)
let search = [mention("History", "search"), recent, busy]
check(morder(search, "") == ["Search Helper", "Search News", "History"], "work before fallback")
check(morder(search, "sea").first == "Search Helper", "same prefix favors busy worker")
check(morder(search, "SEARCH").first == "History", "literal id beats active prefix")
check(morder([busy, mention("Search", "old")], "Search").first == "Search", "literal display name")
check(R.rank([mention("Search Helper", "second"), busy], query: "Search Helper", mentions: true) == [1, 0], "duplicate labels use priority")
check(R.rank([busy, busy], query: "", mentions: true) == [0, 1], "equal worker ranks are stable")

// Non-matching rows drop out.
check(order(onAgent, "zzz").isEmpty, "no match")

if failures > 0 { print("palette rank tests: \(failures) FAILED"); exit(1) }
print("palette rank tests: PASSED")
