import Foundation

/// Only describe schedules whose semantics can be preserved. In particular, a step that
/// doesn't divide its field resets at the next boundary rather than continuing uniformly.
public enum RoutineScheduleFormat {
    /// Keep the exact expression available to callers copying the schedule. The
    /// human-facing label must not imply a regular interval for irregular expressions.
    public static func displayCadence(_ cron: String, zone: String? = nil, local: TimeZone = .current) -> String {
        let suffix = zone.flatMap { value -> String? in
            guard !value.isEmpty else { return nil }
            guard let timeZone = TimeZone(identifier: value) else { return " " + value }
            guard timeZone != local else { return nil }
            // Use a year-round name for recurring schedules, even when the next run observes DST.
            let name = timeZone.localizedName(for: .generic, locale: Locale(identifier: "en_US"))
            return " " + (value.contains("/") ? name ?? value : value)
        } ?? ""
        return description(cron, suffix: suffix, fallback: "Custom schedule")
    }

    public static func cadence(_ cron: String, zone: String? = nil, local: TimeZone = .current) -> String {
        let suffix = zone.flatMap { value in
            value.isEmpty || TimeZone(identifier: value) == local ? nil : " " + value
        } ?? ""
        return description(cron, suffix: suffix, fallback: cron + suffix)
    }

    private static func description(_ cron: String, suffix: String, fallback: String) -> String {
        let parts = cron.split(whereSeparator: \.isWhitespace).map(String.init)
        guard parts.count == 5, parts[2] == "*", parts[3] == "*" else { return fallback }
        let minute = parts[0], hour = parts[1], day = parts[4].lowercased()
        func number(_ s: String, limit: Int) -> Int? {
            guard s.allSatisfy({ $0.isASCII && $0.isNumber }), let n = Int(s), n < limit else { return nil }
            return n
        }
        func interval(_ field: String, limit: Int) -> Int? {
            guard field.hasPrefix("*/"), let step = number(String(field.dropFirst(2)), limit: limit),
                  step > 0, limit.isMultiple(of: step) else { return nil }
            return step
        }
        if day == "*", hour == "*" {
            if minute == "*" { return "Every minute" + suffix }
            if let n = interval(minute, limit: 60) { return (n == 1 ? "Every minute" : "Every \(n) min") + suffix }
            if let m = number(minute, limit: 60) { return String(format: "Hourly at :%02d", m) + suffix }
        }
        guard let m = number(minute, limit: 60) else { return fallback }
        if day == "*", m == 0, let n = interval(hour, limit: 24) {
            return (n == 1 ? "Hourly" : "Every \(n) hours") + suffix
        }
        guard let h = number(hour, limit: 24) else { return fallback }
        let days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        let prefix: String
        switch day {
        case "*": prefix = "Daily"
        case "1-5", "mon-fri": prefix = "Weekdays"
        case "0,6", "6,0", "6,7", "sat,sun": prefix = "Weekends"
        default:
            if let index = number(day, limit: 8) { prefix = days[index % 7] }
            else if let name = days.first(where: { $0.lowercased() == day }) { prefix = name }
            else { return fallback }
        }
        return prefix + String(format: " at %02d:%02d", h, m) + suffix
    }

    public static func outcome(_ status: String) -> String {
        switch status {
        case "ok": "Completed"
        case "pending": "Pending"
        case "offline": "Machine offline"
        case "undelivered": "Not delivered"
        case "unavailable": "Agent unavailable"
        case "invalid schedule": "Invalid schedule"
        case "failed": "Failed"
        case "canceled", "cancelled": "Canceled"
        default: status
        }
    }
}

public struct AutomationTrigger: Decodable, Identifiable, Sendable, Equatable {
    public let id: String
    public let agent: String
    public let enabled: Bool
    public let title: String?
    public let text: String?
    public let cron: String?
    public let timezone: String?
    public let at: Double?
    public let lastStatus: String?
    public let nextRunAt: Double?
    public let lastRunAt: Double?
    public let lastReceivedAt: Double?
    public let lastEventId: String?
    public let windowCount: Int?
    public let windowStart: Double?
    public let consecutiveFailures: Int?

    private func label(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty, value != id else { return nil }
        if let cron {
            let fields = value.split(whereSeparator: \.isWhitespace)
            let schedule = cron.split(whereSeparator: \.isWhitespace)
            if fields == schedule { return nil }
            if let timezone, fields == schedule + [timezone[...]] { return nil }
        }
        return value
    }

    public var displayTitle: String {
        label(title) ?? label(text) ?? (routine ? "Routine" : "Webhook")
    }

    public var displayDetail: String? {
        guard let text = label(text), text != displayTitle else { return nil }
        return text
    }

    public var routine: Bool { id.hasPrefix("r_") }
    public var pending: Bool { lastStatus == "pending" }
    public var tripped: Bool { routine && !enabled && (consecutiveFailures ?? 0) >= 3 }
    public var canRun: Bool { routine && !pending }
    public var badgeVisible: Bool { enabled || tripped || pending }
    public func ended(at now: Date) -> Bool {
        guard routine && !enabled && !pending, let at else { return false }
        return at / 1000 <= now.timeIntervalSince1970
    }

    public enum Action: String, Sendable { case run, pause, resume }
    public func path(for action: Action, now: Date) -> String? {
        guard id.utf8.count > 2, (routine || id.hasPrefix("h_")), id.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }) else { return nil }
        switch action {
        case .run: guard canRun else { return nil }
        case .pause: guard enabled else { return nil }
        case .resume: guard !enabled, !ended(at: now), at.map({ $0 / 1000 > now.timeIntervalSince1970 }) ?? true else { return nil }
        }
        return "/v1/\(routine ? "routines" : "webhooks")/\(id)/\(action.rawValue)"
    }
}
