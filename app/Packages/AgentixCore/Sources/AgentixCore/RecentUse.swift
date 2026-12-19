import Foundation

/// What the user used lately, kept on the device: conversations he opened (by conversation id, from
/// `Nav.open` and `Nav.openBeside`) and commands he ran from the command center (`cmd:<id>`). The
/// Overview's Agents list (`AgentOrder`) and the command center (`PaletteRank`) both read it.
public enum RecentUse {
    public static let window: Double = 30 * 86_400
    /// Uses kept per id; more add nothing to `PaletteRank.usePoints`.
    public static let kept = 16
    /// UserDefaults key; the name predates commands being counted here too.
    private static let key = "agentOpens"

    /// Notes one use. Uses within a minute of the last one count once.
    public static func note(_ id: String, now: Double = Date().timeIntervalSince1970) {
        guard !id.isEmpty else { return }
        var all = stored()
        var times = (all[id] ?? []).filter { now - $0 < window }
        if let last = times.last, now - last < 60 { return }
        times.append(now)
        all[id] = Array(times.suffix(kept))
        all = all.filter { $0.value.contains { now - $0 < window } }
        UserDefaults.standard.set(all, forKey: key)
    }

    /// The times of every id's uses in the last 30 days.
    public static func all(now: Double = Date().timeIntervalSince1970) -> [String: [Double]] {
        stored().mapValues { $0.filter { now - $0 < window } }.filter { !$0.value.isEmpty }
    }

    /// Uses per id within `within` seconds.
    public static func counts(within: Double, now: Double = Date().timeIntervalSince1970) -> [String: Int] {
        stored().mapValues { $0.filter { now - $0 < within }.count }.filter { $0.value > 0 }
    }

    private static func stored() -> [String: [Double]] {
        UserDefaults.standard.dictionary(forKey: key) as? [String: [Double]] ?? [:]
    }
}
