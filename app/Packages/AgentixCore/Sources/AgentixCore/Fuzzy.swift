import Foundation

/// Fuzzy matching for the command center and the chat list's search: a query matches when its
/// letters appear in order in the text (VS Code's way). A Chinese character also matches its pinyin,
/// typed in full, by any prefix (its initial), or as its 小鹤双拼 key pair, with z/zh, c/ch, s/sh and
/// an/ang, en/eng, in/ing treated as the same. Spaces split the query into words
/// that must all match.
public enum Fuzzy {
    /// The score of the best match, higher is better, or nil when the text does not match.
    public static func score(_ query: String, _ text: String) -> Int? {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return 0 }
        let units = self.units(text)
        var total = 0
        for word in words {
            guard let s = best(Array(word), units) else { return nil }
            total += s
        }
        return total
    }

    /// The best of several texts (a title and its aliases).
    public static func score(_ query: String, _ texts: [String]) -> Int? {
        texts.compactMap { score(query, $0) }.max()
    }

    /// How tightly the query sits in the text, beyond matching at all.
    public enum Tight: Int, Comparable {
        /// Every word of the query runs on from the start of a word of the text ("bot" in Arxiv-bot,
        /// "dang" in 归档).
        case word = 1
        /// The same, and the first word runs on from the text's start ("arc" in Archive, "gd" in 归档好).
        case prefix = 2
        /// The query spells the whole text (letters, or each character's pinyin or its initial).
        case exact = 3

        public static func < (a: Tight, b: Tight) -> Bool { a.rawValue < b.rawValue }
    }

    /// `.exact`, `.prefix`, `.word`, or nil when the query only matches loosely (or not at all).
    public static func tight(_ query: String, _ text: String) -> Tight? {
        let q = query.lowercased()
        let units = self.units(text)
        if run(Array(q.filter { !$0.isWhitespace }), units, from: 0, toEnd: true) { return .exact }
        let words = q.split(whereSeparator: \.isWhitespace).map(Array.init)
        guard let first = words.first else { return nil }
        for w in words.dropFirst() {
            guard units.indices.contains(where: { units[$0].start && run(w, units, from: $0, toEnd: false) }) else { return nil }
        }
        if run(first, units, from: 0, toEnd: false) { return .prefix }
        return units.indices.contains(where: { units[$0].start && run(first, units, from: $0, toEnd: false) }) ? .word : nil
    }

    /// The best of several texts.
    public static func tight(_ query: String, _ texts: [String]) -> Tight? {
        texts.compactMap { tight(query, $0) }.max()
    }

    /// Whether `q` is typed by the units from `start` on without a gap: a unit takes its letter, or
    /// a prefix of one of its spellings. With `toEnd` it must use up the text (spaces skipped).
    private static func run(_ q: [Character], _ units: [Unit], from start: Int, toEnd: Bool) -> Bool {
        let n = q.count, m = units.count
        guard n > 0, start < m else { return false }
        var memo = [Bool?](repeating: nil, count: (n + 1) * (m + 1))
        func f(_ j: Int, _ i: Int) -> Bool {
            if j == n { return !toEnd || units[i...].allSatisfy { $0.char.isWhitespace } }
            if i == m { return false }
            let key = j * (m + 1) + i
            if let v = memo[key] { return v }
            let u = units[i]
            var ok = false
            if toEnd, u.char.isWhitespace { ok = f(j, i + 1) }
            if !ok, u.char == q[j] { ok = f(j + 1, i + 1) }
            if !ok {
                spells: for spell in u.spells {
                    var k = 0
                    while k < spell.count, j + k < n, spell[k] == q[j + k] {
                        k += 1
                        if f(j + k, i + 1) { ok = true; break spells }
                    }
                }
            }
            memo[key] = ok
            return ok
        }
        return f(0, start)
    }

    // MARK: Matching

    /// One character of the text: itself, the spellings a Chinese character also answers to, and
    /// whether a word starts there.
    public struct Unit {
        public let char: Character
        public let spells: [[Character]]
        public let start: Bool

        public init(char: Character, spells: [[Character]], start: Bool) {
            self.char = char
            self.spells = spells
            self.start = start
        }
    }

    private static func best(_ q: [Character], _ units: [Unit]) -> Int? {
        let n = q.count, m = units.count
        guard n > 0, m > 0 else { return nil }
        let none = Int.min / 4
        // memo[(i * (n + 1) + j) * 2 + prev]: the best score for q[j...] from units[i...].
        var memo = [Int?](repeating: nil, count: (m + 1) * (n + 1) * 2)

        func f(_ i: Int, _ j: Int, _ prev: Bool) -> Int {
            if j == n { return 0 }
            if i == m { return none }
            let key = (i * (n + 1) + j) * 2 + (prev ? 1 : 0)
            if let v = memo[key] { return v }
            let u = units[i]
            // A gap after the match has started costs a little, so tight matches win.
            var result = f(i + 1, j, false) - (j > 0 ? 1 : 0)
            let bonus = (u.start ? 3 : 0) + (prev ? 3 : 0) + (i == 0 ? 2 : 0)
            if u.char == q[j] {
                let rest = f(i + 1, j + 1, true)
                if rest > none { result = max(result, rest + 2 + bonus) }
            }
            for spell in u.spells {
                var k = 0
                while k < spell.count, j + k < n, spell[k] == q[j + k] {
                    k += 1
                    let rest = f(i + 1, j + k, true)
                    if rest > none { result = max(result, rest + k + 1 + bonus) }
                }
            }
            memo[key] = result
            return result
        }

        let s = f(0, 0, false)
        return s > none ? s : nil
    }

    // MARK: Units

    nonisolated(unsafe) private static var unitCache: [String: [Unit]] = [:]
    private static let lock = NSLock()

    public static func units(_ text: String) -> [Unit] {
        lock.lock()
        if let cached = unitCache[text] { lock.unlock(); return cached }
        lock.unlock()
        var out: [Unit] = []
        var last: Character?
        for ch in text {
            let lower = Character(ch.lowercased())
            let spells = isHan(ch) ? spellings(ch) : []
            let start: Bool
            if let last {
                if !spells.isEmpty { start = true }
                else if ch.isLetter || ch.isNumber {
                    start = !(last.isLetter || last.isNumber) || isHan(last)
                        || (ch.isUppercase && last.isLowercase) || (ch.isNumber != last.isNumber)
                } else { start = false }
            } else {
                start = true
            }
            out.append(Unit(char: lower, spells: spells, start: start))
            last = ch
        }
        lock.lock()
        if unitCache.count > 4000 { unitCache.removeAll() }
        unitCache[text] = out
        lock.unlock()
        return out
    }

    private static func isHan(_ ch: Character) -> Bool {
        guard let v = ch.unicodeScalars.first?.value else { return false }
        return (0x4E00...0x9FFF).contains(v) || (0x3400...0x4DBF).contains(v) || (0xF900...0xFAFF).contains(v)
    }

    // MARK: Pinyin

    nonisolated(unsafe) private static var spellCache: [Character: [[Character]]] = [:]

    /// Every way to type a character: its pinyin and fuzzy variants, and their 小鹤双拼 codes.
    public static func spellings(_ ch: Character) -> [[Character]] {
        lock.lock()
        if let cached = spellCache[ch] { lock.unlock(); return cached }
        lock.unlock()
        var set = Set<String>()
        for py in [pinyin(ch)].compactMap({ $0 }) + (polyphones[ch] ?? []) {
            for v in variants(py) {
                set.insert(v)
                if let code = xiaohe(v) { set.insert(code) }
            }
        }
        let out = set.sorted().map(Array.init)
        lock.lock()
        spellCache[ch] = out
        lock.unlock()
        return out
    }

    /// Other readings of common characters the system reads one way only (重 comes back as zhong).
    private static let polyphones: [Character: [String]] = [
        "重": ["chong"], "行": ["hang"], "长": ["zhang"], "会": ["kuai"], "了": ["liao"], "都": ["dou"],
        "还": ["huan"], "得": ["dei"], "地": ["de"], "调": ["tiao", "diao"], "乐": ["yue", "le"], "传": ["zhuan"],
        "系": ["ji"], "单": ["shan"], "藏": ["zang"], "差": ["chai", "ci"], "角": ["jue"], "便": ["pian"],
        "朝": ["chao"], "曾": ["zeng"], "种": ["chong"], "解": ["xie"], "参": ["shen", "cen"], "降": ["xiang"],
        "率": ["shuai"], "省": ["xing"], "卡": ["qia"], "弹": ["tan"], "模": ["mu"], "合": ["ge"], "给": ["ji"],
        "没": ["mo"], "处": ["chu"], "转": ["zhuan"], "空": ["kong"], "数": ["shuo"], "区": ["ou"], "着": ["zhuo", "zhao"],
        "和": ["huo", "hu"], "为": ["wei"], "应": ["ying"], "相": ["xiang"], "看": ["kan"], "量": ["liang"],
        "觉": ["jiao"], "大": ["dai"], "说": ["shui"], "似": ["shi"], "露": ["lou"], "供": ["gong"], "背": ["bei"],
    ]

    /// Toneless pinyin with ü written as v ("lv", "nve").
    public static func pinyin(_ ch: Character) -> String? {
        guard let s = String(ch).applyingTransform(.mandarinToLatin, reverse: false) else { return nil }
        // Scalar by scalar: ǚ decomposes to u, U+0308, U+030C, and a string search for "ü" does not
        // see inside that cluster.
        var plain = ""
        for scalar in s.decomposedStringWithCanonicalMapping.unicodeScalars {
            if scalar.value == 0x308, plain.last == "u" {
                plain.removeLast()
                plain.append("v")
            } else if scalar.properties.generalCategory != .nonspacingMark {
                plain.unicodeScalars.append(scalar)
            }
        }
        plain = plain.lowercased()
        guard !plain.isEmpty, plain.allSatisfy({ $0.isASCII && $0.isLetter }) else { return nil }
        return plain
    }

    /// The syllable with z/zh, c/ch, s/sh and an/ang, en/eng, in/ing swapped every way.
    public static func variants(_ py: String) -> [String] {
        var initials = [py]
        if py.hasPrefix("zh") || py.hasPrefix("ch") || py.hasPrefix("sh") {
            initials.append(String(py.prefix(1)) + py.dropFirst(2))
        } else if let f = py.first, "zcs".contains(f) {
            initials.append(String(f) + "h" + py.dropFirst())
        }
        var out: [String] = []
        for s in initials {
            out.append(s)
            if s.hasSuffix("ang") || s.hasSuffix("eng") || s.hasSuffix("ing") {
                out.append(String(s.dropLast()))
            } else if s.hasSuffix("an") || s.hasSuffix("en") || s.hasSuffix("in") {
                out.append(s + "g")
            }
        }
        return out
    }

    private static let finals: [String: Character] = [
        "iu": "q", "ei": "w", "e": "e", "uan": "r", "ue": "t", "ve": "t", "un": "y", "u": "u", "i": "i",
        "uo": "o", "o": "o", "ie": "p", "a": "a", "ong": "s", "iong": "s", "ai": "d", "en": "f", "eng": "g",
        "ang": "h", "an": "j", "uai": "k", "ing": "k", "iang": "l", "uang": "l", "ou": "z", "ia": "x",
        "ua": "x", "ao": "c", "ui": "v", "v": "v", "in": "b", "iao": "n", "ian": "m",
    ]

    /// The 小鹤双拼 key pair for a syllable.
    public static func xiaohe(_ py: String) -> String? {
        let initial: String
        let key: Character
        if py.hasPrefix("zh") { initial = "zh"; key = "v" }
        else if py.hasPrefix("ch") { initial = "ch"; key = "i" }
        else if py.hasPrefix("sh") { initial = "sh"; key = "u" }
        else if let f = py.first, "bpmfdtnlgkhjqxrzcsyw".contains(f) { initial = String(f); key = f }
        else {
            // No initial: a, e, o double; two letters as they are; ang and eng take the final's key.
            switch py.count {
            case 1: return py + py
            case 2: return py
            default: return finals[py].map { String(py.first!) + String($0) }
            }
        }
        guard let fk = finals[String(py.dropFirst(initial.count))] else { return nil }
        return String(key) + String(fk)
    }
}
