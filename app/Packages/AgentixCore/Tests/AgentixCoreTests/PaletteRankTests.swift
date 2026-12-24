// Unit tests for PaletteRank, the command center's order (flat agent model).
import Foundation
import Testing
@testable import AgentixCore

private typealias R = PaletteRank

private func cmd(_ title: String, _ zh: [String] = [], _ rel: R.Relation = .command, uses: Int = 0) -> R.Item {
    R.Item(texts: [title] + zh, relation: rel, uses: uses)
}

private func agent(_ name: String, _ rel: R.Relation, uses: Int = 0) -> R.Item {
    R.Item(texts: [name], relation: rel, uses: uses)
}

private func order(_ items: [R.Item], _ query: String) -> [String] {
    R.rank(items, query: query).map { items[$0].texts[0] }
}

// The composer's @ menu: interacted peers > pinned > other.
private func mention(_ label: String, _ id: String, brief: String = "", isPeer: Bool = false, pinned: Bool = false,
             uses: Int = 0) -> R.Item {
    R.Item(texts: [label, id], extra: brief.isEmpty ? [] : [brief],
           relation: R.mentionRelation(isPeer: isPeer, pinned: pinned), uses: uses)
}

private func morder(_ items: [R.Item], _ q: String) -> [String] {
    R.rank(items, query: q, mentions: true).map { items[$0].texts[0] }
}

@Suite("Palette rank")
@MainActor
struct PaletteRankTests {
    @Test("Command center order: relations, use, match quality")
    func commandCenterOrder() {
        let now = 1_800_000_000.0
        let day = 86_400.0

        // Relations: what a row is to the place.
        let onX = R.Place(target: "x", pinned: ["p", "x"], peers: ["x", "peer-a", "peer-b"])
        #expect(R.relation(command: "archive", at: onX) == .action, "archive acts on the agent")
        #expect(R.relation(command: "pinUnder", at: onX) == .action, "pinUnder acts on the agent")
        #expect(R.relation(command: "settings", at: onX) == .command, "settings is a plain command")
        #expect(R.relation(command: "newTab", at: onX) == .command, "page commands are plain without a page")
        var onPage = onX
        onPage.pageOnScreen = true
        #expect(R.relation(command: "closeTab", at: onPage) == .action, "page commands rise while a page is on screen")
        #expect(R.relation(command: "archive", at: R.Place()) == .command, "no target on Home: no actions")
        #expect(R.relation(agent: "x", at: onX) == .target, "the target itself, even when pinned")
        #expect(R.relation(agent: "p", at: onX) == .pinned, "pinned agent")
        #expect(R.relation(agent: "peer-a", at: onX) == .peer, "interacted peer")
        #expect(R.relation(agent: "q", at: onX) == .other, "other agent")

        // On agent X, typing "ar": Archive comes before agent Aria-bot.
        let onAgent = [agent("Aria-bot", .other), cmd("Archive", ["终止"], .action), cmd("Change Avatar", [], .action)]
        #expect(order(onAgent, "ar").first == "Archive", "ar: Archive first, got \(order(onAgent, "ar"))")
        let onAgent2 = [agent("Aria-bot", .pinned, uses: 4), cmd("Archive", [], .action)]
        #expect(order(onAgent2, "ar").first == "Archive", "ar: Archive beats a pinned, lightly used agent")

        // Pinned beats peer beats other at equal match.
        let agents = [agent("worker-c", .other), agent("worker-b", .peer), agent("worker-a", .pinned)]
        #expect(order(agents, "work") == ["worker-a", "worker-b", "worker-c"], "pinned > peer > other, got \(order(agents, "work"))")
        #expect(order(agents, "") == ["worker-a", "worker-b", "worker-c"], "same order with nothing typed")

        // Frequent beats rare at equal match and relation.
        let used = [agent("deploy-rare", .other), agent("deploy-often", .other, uses: R.usePoints([now - 60, now - 3600], now: now))]
        #expect(order(used, "dep").first == "deploy-often", "frequent first, got \(order(used, "dep"))")

        // Use lifts one step, not two.
        let lift = [agent("api-peer", .peer), agent("api-other", .other, uses: 15)]
        #expect(order(lift, "api").first == "api-other", "much use lifts an other agent over an unused peer")
        let noTwo = [agent("api-pinned", .pinned), agent("api-other", .other, uses: 15)]
        #expect(order(noTwo, "api").first == "api-pinned", "use never lifts two steps")

        // Match points: exact name beats a word-start action; a name prefix beats a loose action.
        let exact = [cmd("Show Overview", [], .action), agent("ov", .other)]
        #expect(order(exact, "ov").first == "ov", "exact name first, got \(order(exact, "ov"))")
        let word = [cmd("Rename", [], .action), agent("rn-bot", .other)]
        #expect(order(word, "rn").first == "rn-bot", "word start beats a loose action match, got \(order(word, "rn"))")

        // Pinyin: initials and full syllables count as word starts.
        #expect(Fuzzy.tight("zz", "终止") == .exact, "initials spell the whole name")
        #expect(Fuzzy.tight("zhongzhi", "终止") == .exact, "full pinyin spells the whole name")
        #expect(Fuzzy.tight("zhi", "终止") == .word, "a later character starts a word")
        #expect(Fuzzy.tight("arc", "Archive") == .prefix, "prefix")
        #expect(Fuzzy.tight("bot", "Aria-bot") == .word, "after a hyphen")
        let zh = [agent("Kiki-zz", .other), cmd("Archive", ["终止"], .action)]
        #expect(order(zh, "zz").first == "Archive", "终止 by its initials, exact")

        // A pinned agent used a lot can pass an action (one step).
        let heavy = [cmd("Archive", [], .action), agent("Aria-bot", .pinned, uses: 15)]
        #expect(order(heavy, "ar").first == "Aria-bot", "use lifts one step")

        // Equal rows keep their given order, whatever is typed.
        let ties = [agent("alpha one", .other), agent("alpha two", .other), agent("alpha three", .other)]
        for q in ["", "a", "al", "alp", "alpha"] {
            #expect(order(ties, q) == ["alpha one", "alpha two", "alpha three"], "stable on '\(q)': \(order(ties, q))")
        }

        // Use points.
        #expect(R.usePoints([], now: now) == 0, "unused")
        #expect(R.usePoints([now - 100], now: now) == 4, "today")
        #expect(R.usePoints([now - 3 * day], now: now) == 2, "this week")
        #expect(R.usePoints([now - 20 * day], now: now) == 1, "this month")
        #expect(R.usePoints([now - 40 * day], now: now) == 0, "older")
        #expect(R.usePoints(Array(repeating: now - 100, count: 10), now: now) == 15, "capped")
        #expect(R.mentionRelation(isPeer: true, pinned: true) == .peer, "peer wins over pinned for @")
        let board = [mention("滑动引用", "swipe-quote", brief: "左滑一行加引用"),
                     mention("Infra", "kenil", brief: "管理和开发 infra", pinned: true),
                     mention("命令面板排序", "cmdk-rank", isPeer: true)]
        #expect(morder(board, "") == ["命令面板排序", "Infra", "滑动引用"], "empty @: peer, pinned, other: \(morder(board, ""))")
        #expect(morder(board, "hd").first == "滑动引用", "@ by pinyin initials across agents: \(morder(board, "hd"))")
        #expect(morder(board, "swipe").first == "滑动引用", "@ by id")
        #expect(morder(board, "kenil").first == "Infra", "@ by id, exact")
        #expect(morder(board, "管理").first == "Infra", "@ by brief title word")
        let briefLoose = [mention("Alpha", "alpha", brief: "a long line about reviewing things")]
        #expect(morder(briefLoose, "rvw").isEmpty, "a loose match in a brief title does not count")
        let mpeers = [mention("work-c", "c"), mention("work-b", "b", pinned: true), mention("work-a", "a", isPeer: true)]
        #expect(morder(mpeers, "work") == ["work-a", "work-b", "work-c"], "@ order at equal match: \(morder(mpeers, "work"))")

        // All @ menus protect explicit names and ids even against a heavily used, busy worker.
        var busy = mention("Search Helper", "search-helper", isPeer: true, uses: 15)
        busy.priority = .init(own: true, active: true, now: now)
        var recent = mention("Search News", "news")
        recent.priority = .init(lastWork: now - 60, now: now)
        let search = [mention("History", "search"), recent, busy]
        #expect(morder(search, "") == ["Search Helper", "Search News", "History"], "work before fallback")
        #expect(morder(search, "sea").first == "Search Helper", "same prefix favors busy worker")
        #expect(morder(search, "SEARCH").first == "History", "literal id beats active prefix")
        #expect(morder([busy, mention("Search", "old")], "Search").first == "Search", "literal display name")
        #expect(R.rank([mention("Search Helper", "second"), busy], query: "Search Helper", mentions: true) == [1, 0], "duplicate labels use priority")
        #expect(R.rank([busy, busy], query: "", mentions: true) == [0, 1], "equal worker ranks are stable")

        // Non-matching rows drop out.
        #expect(order(onAgent, "zzz").isEmpty, "no match")
    }

    @Test("Mention quality precedes activity and brief matches")
    func mentionQuality() {
        var busy = mention("Notes", "notes", brief: "Project maintenance", isPeer: true, uses: 15)
        busy.priority = .init(own: true, active: true, now: 100)
        let board = [busy, mention("Map", "map"), mention("项目", "project"), mention("P", "p"),
                     mention("My Project", "my-project"), mention("Helpers", "helpers", brief: "平台维护")]
        #expect(morder(board, "P") == ["P", "项目", "My Project", "Map", "Helpers"])
        #expect(morder(board, "Ｐ") == morder(board, "p"))
        #expect(morder(board, "PRO") == ["项目", "My Project", "Notes"])
        #expect(morder(board, "roj") == ["项目", "My Project", "Notes"])
        #expect(morder(board, "pjt") == ["项目", "My Project"])
        #expect(morder(board, "平台") == ["Helpers"])
        #expect(morder(board, "目") == ["项目"])
        #expect(morder(board, "xm") == ["项目"])
        #expect(morder(board, "xyz").isEmpty)
    }
}
