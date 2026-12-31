import Foundation

/// Two routes to one Hub. Only the primary identifies the server for local state.
public struct HubEndpoints: Equatable, Sendable {
    public enum Route: String, Sendable { case primary, alternate }

    public let primary: String
    public let alternate: String
    public let route: Route
    public var active: String { route == .alternate ? alternate : primary }

    public init(primary: String, alternate: String, route: Route = .primary) {
        self.primary = primary.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = alternate.trimmingCharacters(in: .whitespacesAndNewlines)
        self.alternate = Self.valid(candidate, alternate: true) ? candidate : ""
        self.route = self.alternate.isEmpty ? .primary : route
    }

    public static func valid(_ address: String, alternate: Bool) -> Bool {
        let raw = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: raw, encodingInvalidCharacters: false),
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, (1...65535).contains(url.port ?? 443) else { return false }
        switch url.scheme?.lowercased() {
        case "https": return true
        case "http": return !alternate || ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host.lowercased())
        default: return false
        }
    }

    public static func load(from defaults: UserDefaults, fallback: Self) -> Self {
        let saved = defaults.string(forKey: "base")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let primary = saved.isEmpty ? fallback.primary : saved
        // Never offer a bundled alternate to a user who configured a different server.
        let bundled = primary == fallback.primary ? fallback.alternate : ""
        let alternate = defaults.string(forKey: "alternateBase") ?? bundled
        return Self(primary: primary, alternate: alternate,
                    route: defaults.bool(forKey: "useAlternateBase") ? .alternate : .primary)
    }

    public func save(to defaults: UserDefaults, fallback: Self) {
        defaults.set(primary, forKey: "base")
        let bundled = primary == fallback.primary ? fallback.alternate : ""
        // An explicitly cleared field overrides a nonempty build default.
        if alternate == bundled { defaults.removeObject(forKey: "alternateBase") }
        else { defaults.set(alternate, forKey: "alternateBase") }
        defaults.set(route == .alternate, forKey: "useAlternateBase")
    }
}
