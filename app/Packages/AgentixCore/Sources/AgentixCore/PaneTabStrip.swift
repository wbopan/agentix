import Foundation

/// One open companion tab in the right pane (Tab 1 · single-row inline tabs).
/// Overview itself is pinned outside the scrollable strip and is not a closable `PaneTab`.
public enum PaneTab: Hashable, Codable, Sendable, Identifiable {
    case member(String)
    case web(UUID)
    case file(FileRef)
    case artifact(sessionID: String, relPath: String)
    case desktop(String)

    /// Stable canonical key so opening the same file at a different line range or path spelling reuses the tab.
    public var id: String {
        canonicalID(mainMachine: nil)
    }

    /// Canonical key that also folds `nil`, `""`, and `mainMachine` together for files so local
    /// paths with implicit vs explicit main-machine names never create duplicate tabs.
    public func canonicalID(mainMachine: String? = nil) -> String {
        switch self {
        case .member(let sessionID):
            return "member:\(sessionID.trimmingCharacters(in: .whitespacesAndNewlines))"
        case .web(let uuid):
            return "web:\(uuid.uuidString)"
        case .file(let ref):
            let machine = Self.canonicalMachine(ref.machine, mainMachine: mainMachine)
            let path = Self.normalizedFilePath(ref.path)
            return "file:\(machine):\(path):\(ref.forceSource)"
        case .artifact(let sessionID, let relPath):
            let sid = sessionID.trimmingCharacters(in: .whitespacesAndNewlines)
            return "artifact:\(sid):\(Self.normalizedArtifactPath(relPath))"
        case .desktop(let node):
            return "desktop:\(node.trimmingCharacters(in: .whitespacesAndNewlines))"
        }
    }

    /// Standardizes file paths (resolving `.` / `..`, collapsing `//`, stripping non-root trailing `/`).
    public static func normalizedFilePath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let standardized: String
        if trimmed.hasPrefix("/") {
            standardized = URL(fileURLWithPath: trimmed).standardizedFileURL.path
        } else {
            standardized = trimmed.replacingOccurrences(of: "/+", with: "/", options: .regularExpression)
        }
        if standardized.count > 1, standardized.hasSuffix("/") {
            return String(standardized.dropLast())
        }
        return standardized
    }

    /// Normalizes artifact relative paths (trimming whitespace, leading `./` or `/`, and duplicate `/`).
    public static func normalizedArtifactPath(_ raw: String) -> String {
        var out = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while out.hasPrefix("./") { out = String(out.dropFirst(2)) }
        while out.hasPrefix("/") { out = String(out.dropFirst()) }
        out = out.replacingOccurrences(of: "/+", with: "/", options: .regularExpression)
        if out.count > 1, out.hasSuffix("/") {
            out = String(out.dropLast())
        }
        return out
    }

    /// Extracts `(sessionID, relPath)` from a `.../brain/<sessionID>/<relPath>` file link unless
    /// `forceSource` explicitly asks for raw source view.
    public static func brainArtifact(from path: String, forceSource: Bool = false) -> (sessionID: String, relPath: String)? {
        guard !forceSource, let range = path.range(of: "/brain/") else { return nil }
        let tail = String(path[range.upperBound...])
        let parts = tail.split(separator: "/", maxSplits: 1).map(String.init)
        guard parts.count == 2, !parts[0].isEmpty else { return nil }
        let relPath = normalizedArtifactPath(parts[1])
        guard !relPath.isEmpty else { return nil }
        return (parts[0], relPath)
    }

    /// Treats `nil`, empty string, and `mainMachine` as the same default machine identifier.
    public static func canonicalMachine(_ machine: String?, mainMachine: String? = nil) -> String {
        let trimmed = machine?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty { return "" }
        if let main = mainMachine?.trimmingCharacters(in: .whitespacesAndNewlines),
           !main.isEmpty, trimmed == main {
            return ""
        }
        return trimmed
    }

    /// Canonical deduplication key for web tabs (returns `nil` for blank `url == nil` tabs).
    /// Normalizes scheme/host casing, default ports (`80`/`443`), empty path (`""` -> `"/"`),
    /// loopback aliases (`127.0.0.1`/`::1`/`0.0.0.0` -> `localhost`), `file://` path standardization,
    /// and default machine equivalence for localhost/`file://` URLs.
    public static func canonicalWebKey(url: URL?, node: String?, mainMachine: String? = nil) -> String? {
        guard let url else { return nil }
        if url.isFileURL {
            let machine = canonicalMachine(node, mainMachine: mainMachine)
            return "file[\(machine)]:\(normalizedFilePath(url.path))"
        }
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let rawScheme = comps.scheme?.lowercased() else {
            return url.absoluteString
        }
        comps.scheme = rawScheme
        if rawScheme == "http" || rawScheme == "https" {
            var host = (comps.host ?? "").lowercased()
            let isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"].contains(host)
            if isLoopback { host = "localhost" }
            comps.host = host
            if (rawScheme == "http" && comps.port == 80) || (rawScheme == "https" && comps.port == 443) {
                comps.port = nil
            }
            if comps.percentEncodedPath.isEmpty {
                comps.percentEncodedPath = "/"
            }
            let normalizedURL = comps.string ?? url.absoluteString
            if isLoopback {
                let machine = canonicalMachine(node, mainMachine: mainMachine)
                return "local[\(machine)]:\(normalizedURL)"
            }
            return normalizedURL
        }
        return comps.string ?? url.absoluteString
    }

    public var symbolName: String {
        switch self {
        case .member: "bubble.left.and.bubble.right"
        case .web: "globe"
        case .file(let ref): ref.symbolName
        case .artifact(_, let relPath):
            FileRef(path: relPath).symbolName
        case .desktop: "desktopcomputer"
        }
    }
}

/// Ordered per-conversation collection of open companion tabs in the right pane.
/// When empty, the UI hides all tab chrome so Overview stays minimal.
public struct PaneTabStrip: Equatable, Codable, Sendable {
    public var tabs: [PaneTab]

    public var isEmpty: Bool { tabs.isEmpty }
    public var count: Int { tabs.count }

    public init(tabs: [PaneTab] = []) {
        self.tabs = tabs
    }

    /// Whether `tab` already exists in the strip under its canonical key.
    public func contains(_ tab: PaneTab, mainMachine: String? = nil) -> Bool {
        let key = tab.canonicalID(mainMachine: mainMachine)
        return tabs.contains { $0.canonicalID(mainMachine: mainMachine) == key }
    }

    /// Appends `tab` or updates an existing tab with the same canonical key in place,
    /// collapsing any stray duplicate slots so every tab stays strictly unique.
    public mutating func open(_ tab: PaneTab, mainMachine: String? = nil) {
        let key = tab.canonicalID(mainMachine: mainMachine)
        if let idx = tabs.firstIndex(where: { $0.canonicalID(mainMachine: mainMachine) == key }) {
            tabs[idx] = tab
            var i = idx + 1
            while i < tabs.count {
                if tabs[i].canonicalID(mainMachine: mainMachine) == key {
                    tabs.remove(at: i)
                } else {
                    i += 1
                }
            }
        } else {
            tabs.append(tab)
        }
    }

    /// Removes `tab`. If `active` matched `tab`, returns the next tab to select (or `nil` for Overview).
    /// When `tab` is not present in `tabs` (e.g. a legacy restored pane without strip metadata),
    /// returns `nil` if `active` was that tab so callers fall back to Overview instead of re-adding it.
    @discardableResult
    public mutating func close(_ tab: PaneTab, active: PaneTab?, mainMachine: String? = nil) -> PaneTab? {
        let targetKey = tab.canonicalID(mainMachine: mainMachine)
        let activeKey = active?.canonicalID(mainMachine: mainMachine)
        guard let idx = tabs.firstIndex(where: { $0.canonicalID(mainMachine: mainMachine) == targetKey }) else {
            return activeKey == targetKey ? nil : active
        }
        tabs.removeAll { $0.canonicalID(mainMachine: mainMachine) == targetKey }
        guard activeKey == targetKey else {
            return active
        }
        if tabs.isEmpty { return nil }
        let nextIdx = min(idx, tabs.count - 1)
        return tabs[nextIdx]
    }

    /// Keeps only `tab` (if present).
    public mutating func closeOthers(keeping tab: PaneTab, mainMachine: String? = nil) {
        let targetKey = tab.canonicalID(mainMachine: mainMachine)
        var kept = false
        tabs = tabs.filter { entry in
            guard entry.canonicalID(mainMachine: mainMachine) == targetKey, !kept else { return false }
            kept = true
            return true
        }
    }

    /// Removes all open companion tabs.
    public mutating func closeAll() {
        tabs.removeAll()
    }

    /// Returns a copy with duplicate canonical entries removed (preserving first-seen order).
    public func deduplicated(mainMachine: String? = nil) -> PaneTabStrip {
        var copy = self
        _ = copy.canonicalize(resolveSession: { $0 }, mainMachine: mainMachine)
        return copy
    }

    /// Compact Safari-style tab badge label for the iPhone single-row tab switcher button.
    public static func badgeText(for count: Int) -> String {
        guard count > 0 else { return "" }
        return count > 99 ? "99+" : "\(count)"
    }

    /// Rewrites member/artifact session IDs through `resolveSession`, drops self-tabs matching
    /// `excluding`, and deduplicates all tab types (including optional canonical web URL keys and
    /// duplicate blank web tabs). Returns `true` when `tabs` changed.
    @discardableResult
    public mutating func canonicalize(
        resolveSession: (String) -> String,
        excluding currentSession: String? = nil,
        mainMachine: String? = nil,
        webKey: ((UUID) -> String?)? = nil
    ) -> Bool {
        let resolvedCurrent = currentSession.map(resolveSession)
        var seenKeys = Set<String>()
        var seenWebKeys = Set<String>()
        var seenBlankWeb = false
        var next: [PaneTab] = []
        next.reserveCapacity(tabs.count)
        for tab in tabs {
            let mapped: PaneTab
            switch tab {
            case .member(let sid):
                let resolved = resolveSession(sid)
                if resolved.isEmpty || resolved == resolvedCurrent { continue }
                mapped = .member(resolved)
            case .artifact(let sid, let relPath):
                let resolved = resolveSession(sid)
                let normPath = PaneTab.normalizedArtifactPath(relPath)
                if resolved.isEmpty || normPath.isEmpty { continue }
                mapped = .artifact(sessionID: resolved, relPath: normPath)
            case .web(let id):
                if let webKey {
                    if let key = webKey(id) {
                        guard seenWebKeys.insert(key).inserted else { continue }
                    } else {
                        guard !seenBlankWeb else { continue }
                        seenBlankWeb = true
                    }
                }
                mapped = tab
            default:
                mapped = tab
            }
            if seenKeys.insert(mapped.canonicalID(mainMachine: mainMachine)).inserted {
                next.append(mapped)
            }
        }
        guard next != tabs else { return false }
        tabs = next
        return true
    }

    /// Updates member session IDs in place after session recycles, dropping duplicates or self.
    public mutating func rewriteMembers(_ replacements: [String: String], excluding currentSession: String? = nil) {
        guard !replacements.isEmpty || currentSession != nil else { return }
        _ = canonicalize(
            resolveSession: { SwarmRouting.resolvedSession($0, replacements: replacements) },
            excluding: currentSession
        )
    }
}
