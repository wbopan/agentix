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

    /// Pure lexical path normalization (resolving `.` / `..`, collapsing `//`, stripping non-root
    /// trailing `/`) without touching the local filesystem or resolving client-side symlinks.
    public static func normalizedFilePath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let isAbsolute = trimmed.hasPrefix("/")
        var stack: [Substring] = []
        for part in trimmed.split(separator: "/", omittingEmptySubsequences: true) {
            if part == "." { continue }
            if part == ".." {
                if let last = stack.last, last != ".." {
                    stack.removeLast()
                } else if !isAbsolute {
                    stack.append("..")
                }
            } else {
                stack.append(part)
            }
        }
        let joined = stack.joined(separator: "/")
        if isAbsolute { return "/" + joined }
        return joined.isEmpty ? "." : joined
    }

    /// Pure lexical normalization for artifact relative paths (trimming whitespace, collapsing
    /// leading `./` or `/`, and resolving intermediate `.` / `..` segments).
    public static func normalizedArtifactPath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var stack: [Substring] = []
        for part in trimmed.split(separator: "/", omittingEmptySubsequences: true) {
            if part == "." { continue }
            if part == ".." {
                if !stack.isEmpty { stack.removeLast() }
            } else {
                stack.append(part)
            }
        }
        return stack.joined(separator: "/")
    }

    /// Extensions served by `runner-ts`'s `resolveBrainFile` (`BRAIN_ALLOWED_EXT`).
    private static let brainAllowedExtensions: Set<String> = [
        "md", "txt", "csv", "html", "png", "jpg", "jpeg", "webp", "gif", "svg", "pdf", "json",
    ]
    private static let brainExcludedSegments: Set<String> = [
        ".git", "node_modules", "scratch", ".system_generated",
    ]

    /// Extracts `(sessionID, relPath)` strictly from Antigravity `/.gemini/.../brain/<sid>/<relPath>`
    /// paths eligible for the artifacts endpoint, returning `nil` for ordinary repo `/brain/` paths,
    /// line-anchored file links, `forceSource`, hidden/scratch segments, or unsupported extensions.
    public static func brainArtifact(
        from path: String,
        forceSource: Bool = false,
        hasLineAnchor: Bool = false
    ) -> (sessionID: String, relPath: String)? {
        guard !forceSource, !hasLineAnchor else { return nil }
        let normalized = normalizedFilePath(path)
        guard let geminiRange = normalized.range(of: "/.gemini/"),
              let brainRange = normalized.range(of: "/brain/", range: geminiRange.upperBound..<normalized.endIndex) else {
            return nil
        }
        let tail = String(normalized[brainRange.upperBound...])
        let parts = tail.split(separator: "/", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return nil }
        let sid = parts[0]
        guard !sid.isEmpty, sid != ".", sid != "..",
              sid.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_" || $0 == "." }) else {
            return nil
        }
        let rawRelSegments = parts[1].split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard !rawRelSegments.isEmpty else { return nil }
        for seg in rawRelSegments {
            if seg == "." || seg == ".." || seg.hasPrefix(".") || brainExcludedSegments.contains(seg) {
                return nil
            }
        }
        let relPath = rawRelSegments.joined(separator: "/")
        let ext = (relPath as NSString).pathExtension.lowercased()
        guard !ext.isEmpty, brainAllowedExtensions.contains(ext) else { return nil }
        return (sid, relPath)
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
    /// loopback aliases (`127.0.0.1`/`::1`/`0.0.0.0` -> `localhost`), `file://` path standardization
    /// (preserving query and fragment), and default machine equivalence for localhost/`file://` URLs.
    public static func canonicalWebKey(url: URL?, node: String?, mainMachine: String? = nil) -> String? {
        guard let url else { return nil }
        if url.isFileURL {
            let machine = canonicalMachine(node, mainMachine: mainMachine)
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: true)
            var suffix = ""
            if let q = comps?.percentEncodedQuery, !q.isEmpty { suffix += "?\(q)" }
            if let f = comps?.percentEncodedFragment, !f.isEmpty { suffix += "#\(f)" }
            return "file[\(machine)]:\(normalizedFilePath(url.path))\(suffix)"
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

    /// Rewrites member session IDs through `resolveSession` (and artifact session IDs through
    /// `resolveArtifactSession ?? resolveSession`), drops self-tabs matching `excluding`, and
    /// deduplicates all tab types (including optional canonical web URL keys and duplicate blank
    /// web tabs). Returns `true` when `tabs` changed.
    @discardableResult
    public mutating func canonicalize(
        resolveSession: (String) -> String,
        resolveArtifactSession: ((String) -> String)? = nil,
        excluding currentSession: String? = nil,
        mainMachine: String? = nil,
        webKey: ((UUID) -> String?)? = nil
    ) -> Bool {
        let resolveArtifact = resolveArtifactSession ?? resolveSession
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
                let resolved = resolveArtifact(sid)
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
