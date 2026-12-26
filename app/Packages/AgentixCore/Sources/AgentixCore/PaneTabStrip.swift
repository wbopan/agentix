import Foundation

/// One open companion tab in the right pane (Tab 1 · single-row inline tabs).
/// Overview itself is pinned outside the scrollable strip and is not a closable `PaneTab`.
public enum PaneTab: Hashable, Codable, Sendable, Identifiable {
    case member(String)
    case web(UUID)
    case file(FileRef)
    case artifact(sessionID: String, relPath: String)
    case desktop(String)

    /// Stable canonical key so opening the same file at a different line range reuses the tab.
    public var id: String {
        switch self {
        case .member(let sessionID):
            return "member:\(sessionID)"
        case .web(let uuid):
            return "web:\(uuid.uuidString)"
        case .file(let ref):
            return "file:\(ref.machine ?? ""):\(ref.path):\(ref.forceSource)"
        case .artifact(let sessionID, let relPath):
            return "artifact:\(sessionID):\(relPath)"
        case .desktop(let node):
            return "desktop:\(node)"
        }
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

    /// Appends `tab` or updates an existing tab with the same canonical `id` in place.
    public mutating func open(_ tab: PaneTab) {
        if let idx = tabs.firstIndex(where: { $0.id == tab.id }) {
            tabs[idx] = tab
        } else {
            tabs.append(tab)
        }
    }

    /// Removes `tab`. If `active` matched `tab`, returns the next tab to select (or `nil` for Overview).
    /// When `tab` is not present in `tabs` (e.g. a legacy restored pane without strip metadata),
    /// returns `nil` if `active` was that tab so callers fall back to Overview instead of re-adding it.
    @discardableResult
    public mutating func close(_ tab: PaneTab, active: PaneTab?) -> PaneTab? {
        guard let idx = tabs.firstIndex(where: { $0.id == tab.id }) else {
            return active?.id == tab.id ? nil : active
        }
        tabs.remove(at: idx)
        guard active?.id == tab.id else {
            return active
        }
        if tabs.isEmpty { return nil }
        let nextIdx = min(idx, tabs.count - 1)
        return tabs[nextIdx]
    }

    /// Keeps only `tab` (if present).
    public mutating func closeOthers(keeping tab: PaneTab) {
        tabs = tabs.filter { $0.id == tab.id }
    }

    /// Removes all open companion tabs.
    public mutating func closeAll() {
        tabs.removeAll()
    }

    /// Compact Safari-style tab badge label for the iPhone single-row tab switcher button.
    public static func badgeText(for count: Int) -> String {
        guard count > 0 else { return "" }
        return count > 99 ? "99+" : "\(count)"
    }

    /// Updates member session IDs in place after session recycles, dropping duplicates or self.
    public mutating func rewriteMembers(_ replacements: [String: String], excluding currentSession: String? = nil) {
        guard !replacements.isEmpty || currentSession != nil else { return }
        var seen = Set<String>()
        var next: [PaneTab] = []
        for tab in tabs {
            let mapped: PaneTab
            switch tab {
            case .member(let sid):
                let resolved = SwarmRouting.resolvedSession(sid, replacements: replacements)
                if resolved == currentSession { continue }
                mapped = .member(resolved)
            case .artifact(let sid, let relPath):
                let resolved = SwarmRouting.resolvedSession(sid, replacements: replacements)
                mapped = .artifact(sessionID: resolved, relPath: relPath)
            default:
                mapped = tab
            }
            if seen.insert(mapped.id).inserted {
                next.append(mapped)
            }
        }
        tabs = next
    }
}
