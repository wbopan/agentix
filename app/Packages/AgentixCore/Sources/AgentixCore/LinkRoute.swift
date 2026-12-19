import Foundation

/// Where a tapped link opens. Every place with a link (messages, posts, progress outputs, the
/// Overview) goes through `Nav.openWeb`, which asks this: configured hub/self-hosted domains and
/// local/tailnet machines open in the built-in viewer, any other web address in the system browser.
public enum LinkRoute {
    public static func configuredHubHost(saved: String?, defaultBase: String?) -> String? {
        let s = saved?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let raw = s.isEmpty ? (defaultBase ?? "") : s
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let host = URL(string: trimmed)?.host(percentEncoded: false)?.lowercased(), !host.isEmpty else {
            return nil
        }
        return host.hasSuffix(".") ? String(host.dropLast()) : host
    }

    private static var configuredHubHost: String? {
        configuredHubHost(
            saved: UserDefaults.standard.string(forKey: "base"),
            defaultBase: Bundle.main.object(forInfoDictionaryKey: "SwarmDefaultBase") as? String
        )
    }

    private static var configuredDomains: [String] {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "AgentixInAppDomains") as? String) ?? ""
        return raw.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .map { $0.hasSuffix(".") ? String($0.dropLast()) : $0 }
            .filter { !$0.isEmpty }
    }

    /// Whether `url` opens in the built-in viewer. Anything that is not `http(s)` (a `file://` page,
    /// a runner file) is the app's own and stays in it.
    public static func opensInApp(_ url: URL, hubHost: String? = nil, inAppDomains: [String]? = nil) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return true }
        guard var host = url.host(percentEncoded: false)?.lowercased(), !host.isEmpty else { return false }
        if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        if host.hasSuffix(".") { host.removeLast() }
        if let hub = (hubHost ?? configuredHubHost)?.lowercased(), !hub.isEmpty, host == hub { return true }
        for domain in (inAppDomains ?? configuredDomains) {
            if host == domain || host.hasSuffix("." + domain) { return true }
        }
        if host == "localhost" || host.hasSuffix(".localhost") { return true }
        // A bare machine name (Tailscale MagicDNS, `http://workstation:3000`), `.local` or a tailnet name.
        if !host.contains(".") && !host.contains(":") { return true }
        if host.hasSuffix(".local") || host.hasSuffix(".ts.net") { return true }
        if let v4 = ipv4(host) { return localV4(v4) }
        if host.contains(":") { return localV6(host) }
        return false
    }

    private static func ipv4(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        let bytes = parts.compactMap { Int($0) }.filter { (0...255).contains($0) }
        return bytes.count == 4 ? bytes : nil
    }

    /// Loopback, this machine, private networks, and Tailscale's 100.64.0.0/10.
    private static func localV4(_ b: [Int]) -> Bool {
        switch b[0] {
        case 127, 10, 0: return true
        case 100: return (64...127).contains(b[1])
        case 172: return (16...31).contains(b[1])
        case 192: return b[1] == 168
        case 169: return b[1] == 254
        default: return false
        }
    }

    /// Loopback, unique local addresses (Tailscale's fd7a:115c:a1e0::/48 among them) and link-local.
    private static func localV6(_ host: String) -> Bool {
        if host == "::1" || host == "::" { return true }
        return host.hasPrefix("fc") || host.hasPrefix("fd") || host.hasPrefix("fe80:")
    }
}
