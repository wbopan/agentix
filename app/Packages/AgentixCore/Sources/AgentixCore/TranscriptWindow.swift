import Foundation

/// Chooses the initial committed-item tail window sent to the chat web view so tool-heavy
/// conversations (where the newest 80 steps contain only one or two visible messages) open
/// already filled from cached items instead of triggering multiple post-open `loadOlder` jumps.
public enum TranscriptWindow {
    public static let defaultMinItems = 80
    public static let defaultMinVisible = 12
    public static let defaultMaxItems = 320

    public static func isTranscriptVisible(_ item: Item) -> Bool {
        switch item.kind {
        case "user", "agent", "error", "event":
            return true
        case "inbox":
            return !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        case "tool":
            guard let t = item.tool else { return false }
            if t.name == "user_message" || t.name == "ask_question" {
                return t.status == "done"
            }
            if t.artifact != nil {
                return t.status != "failed" && t.status != "canceled"
            }
            return false
        default:
            return false
        }
    }

    public static func initialTailCount(
        for committed: [Item],
        minItems: Int = defaultMinItems,
        minVisible: Int = defaultMinVisible,
        maxItems: Int = defaultMaxItems
    ) -> Int {
        let floor = max(1, minItems)
        let cap = max(floor, maxItems)
        guard committed.count > floor else { return floor }
        let limit = min(committed.count, cap)
        var visible = 0
        var count = 0
        for item in committed.reversed() {
            count += 1
            if isTranscriptVisible(item) { visible += 1 }
            if count >= floor && visible >= minVisible { return count }
            if count >= limit { return count }
        }
        return max(floor, count)
    }
}
