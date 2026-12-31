import Foundation

/// Where a web pane loads its address from, and what address it shows back for what loaded:
///
/// - A `file://` page (an HTML, PDF or SVG file an agent linked) opens through swarmd
///   (`<base>/__fs/open`), which reads it from that machine's runner.
/// - `http://localhost:<port>` opens directly by default; when a deployment configures an optional
///   port-proxy host (`AgentixPortsHost` / `AgentixPortsOpenPath` in Info.plist), localhost links
///   route through that proxy so remote machines' dev servers work from any device.
///
/// Both carry the machine in the address they redirect to, so the page's relative files (`./app.js`,
/// `img/a.png`) land back on the same machine by themselves.
public enum PageRoute {
    public static let portsHost: String? = {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "AgentixPortsHost") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? nil : raw
    }()
    public static let portsOpenPath: String = {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "AgentixPortsOpenPath") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "/__ports/open" : raw
    }()
    /// The runner's port on a machine, which serves its files at `/v1/fs/<absolute path>`.
    public static let runnerPort = 41120

    /// What the page loads for `url`: a `file://` page from swarmd, or a localhost page (via proxy if configured).
    public static func load(_ url: URL, machine: String, port: Int, token: String, base: String,
                     portsHost: String? = PageRoute.portsHost,
                     portsOpenPath: String = PageRoute.portsOpenPath) -> URL {
        if url.isFileURL { return filePage(url, machine: machine, token: token, base: base) ?? url }
        return portPage(url, machine: machine, port: port, token: token,
                        portsHost: portsHost, portsOpenPath: portsOpenPath) ?? url
    }

    /// The address to show for what the page has loaded: a swarmd file as its `file://` address, a
    /// ports-site page as its localhost address, and nil while a redirect from either is in flight.
    public static func shown(_ loaded: URL, port: Int?, base: String,
                      portsHost: String? = PageRoute.portsHost,
                      portsOpenPath: String = PageRoute.portsOpenPath) -> URL? {
        var fileRoute = loaded.path(percentEncoded: false)
        // Even a late redirect from a previous route must never become a saved tab address.
        if fileRoute.hasSuffix("/__fs/open"), loaded.query() != nil { return nil }
        if let origin = URL(string: base), loaded.host() == origin.host() {
            var prefix = origin.path(percentEncoded: false)
            if prefix.hasSuffix("/") { prefix.removeLast() }
            if !prefix.isEmpty, fileRoute.hasPrefix(prefix + "/__fs/") { fileRoute.removeFirst(prefix.count) }
            // `/__fs/open` is the redirect that sets the cookie; nothing to show while it is in flight.
            if fileRoute == "/__fs/open" { return nil }
            // `/__fs/<machine>/<absolute path>`: the machine is already in the tab, so only the path shows.
            if let file = filePath(in: fileRoute) { return URL(fileURLWithPath: file) }
            return loaded
        }
        guard let portsHost, !portsHost.isEmpty, loaded.host() == portsHost else { return loaded }
        guard var port, loaded.path() != portsOpenPath else { return nil }
        var path = loaded.path(percentEncoded: true)
        if let other = otherPort(in: path) {
            port = other.port
            path = other.path
        }
        var c = URLComponents(url: loaded, resolvingAgainstBaseURL: false)
        c?.scheme = "http"
        c?.host = "localhost"
        c?.port = port
        c?.percentEncodedPath = path
        return c?.url
    }

    /// The absolute path in `/__fs/<machine>/<absolute path>` or `/__fs/c/<grant>/<machine>/<absolute path>`
    /// (the grant to read the page's folder that `/__fs/open` puts in the address), nil for any other path.
    private static func filePath(in path: String) -> String? {
        guard path.hasPrefix("/__fs/") else { return nil }
        var rest = path.dropFirst("/__fs/".count)
        if rest.hasPrefix("c/") {
            let after = rest.dropFirst(2)
            if let slash = after.firstIndex(of: "/"), after[after.startIndex..<slash].split(separator: ".").count == 3 {
                rest = after[after.index(after: slash)...]
            }
        }
        guard let slash = rest.firstIndex(of: "/"), !rest[rest.startIndex..<slash].isEmpty else { return nil }
        let file = String(rest[slash...])
        return file.count > 1 ? file : nil
    }

    /// The port and path in `/__port/<port>/<path>`, which the ports site uses for another port of the
    /// same machine, nil for any other path.
    private static func otherPort(in path: String) -> (port: Int, path: String)? {
        guard path.hasPrefix("/__port/") else { return nil }
        let rest = path.dropFirst("/__port/".count)
        let slash = rest.firstIndex(of: "/")
        let digits = String(rest[rest.startIndex..<(slash ?? rest.endIndex)])
        guard digits.count <= 5, !digits.isEmpty, digits.allSatisfy(\.isNumber), let port = Int(digits) else { return nil }
        return (port, slash.map { String(rest[$0...]) } ?? "/")
    }

    /// `<base>/__fs/open?machine=&path=&token=`: swarmd checks the token, sets a cookie for `/__fs/` and
    /// redirects to `/__fs/<machine><path>`, so the token does not stay in the address the page keeps.
    private static func filePage(_ url: URL, machine: String, token: String, base: String) -> URL? {
        guard var c = URLComponents(string: base) else { return nil }
        var path = url.path(percentEncoded: false)
        if path.isEmpty { path = "/" }
        if let q = url.query(percentEncoded: false) { path += "?" + q }
        var root = c.path
        if root.hasSuffix("/") { root.removeLast() }
        c.path = root + "/__fs/open"
        c.percentEncodedQueryItems = [
            URLQueryItem(name: "machine", value: escaped(machine)),
            URLQueryItem(name: "path", value: escaped(path)),
            URLQueryItem(name: "token", value: escaped(token)),
        ]
        return c.url
    }

    private static func portPage(_ url: URL, machine: String, port: Int, token: String,
                                 portsHost: String?, portsOpenPath: String) -> URL? {
        guard let portsHost, !portsHost.isEmpty else { return nil }
        var c = URLComponents()
        c.scheme = "https"
        c.host = portsHost
        c.path = portsOpenPath
        var path = url.path(percentEncoded: true)
        if path.isEmpty { path = "/" }
        if let q = url.query(percentEncoded: true) { path += "?" + q }
        c.queryItems = [
            URLQueryItem(name: "node", value: machine),
            URLQueryItem(name: "port", value: String(port)),
            URLQueryItem(name: "path", value: path),
            URLQueryItem(name: "token", value: token),
        ]
        return c.url
    }

    /// Everything but the unreserved characters, so a `+` or a `?` in a file name survives the round trip
    /// (`URLComponents.queryItems` leaves `+` as it is, and a server reads that as a space).
    private static func escaped(_ text: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return text.addingPercentEncoding(withAllowedCharacters: allowed) ?? text
    }
}
