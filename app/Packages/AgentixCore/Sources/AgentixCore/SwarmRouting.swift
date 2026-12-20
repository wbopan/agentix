import Foundation

/// Pure rules for right-pane persistence, focus routing, and Command Center navigation.
/// In the flat agent architecture every board agent is a peer: there are no coordinator/worker
/// ownership trees or top-level vs worker sidebar filters.
public enum SwarmRouting {
    /// Whether the pane keeps showing agent `id` (`Pane.member`) when the chat's layout is
    /// re-validated. Any agent can be opened in any chat's pane; the page only falls back to the
    /// Overview once the chat list has loaded and the conversation is known nowhere (deleted).
    public static func keepsMemberPane(
        _ id: String,
        listLoaded: Bool,
        isKnown: @autoclosure () -> Bool
    ) -> Bool {
        !listLoaded || isKnown()
    }

    /// Follows a chain of recycled session replacements (`old -> new -> ...`) with cycle protection.
    public static func resolvedSession(_ id: String, replacements: [String: String]) -> String {
        guard !replacements.isEmpty else { return id }
        var current = id
        var seen: Set<String> = [current]
        while let next = replacements[current], !next.isEmpty, seen.insert(next).inserted {
            current = next
        }
        return current
    }

    /// Whether keyboard shortcuts target the right-hand member pane rather than the main column.
    /// Live keyboard focus (`firstResponder`) always wins over the last-interacted `paneFocused`
    /// fallback, so returning to the main column never keeps routing shortcuts (e.g. ⌘D) to the
    /// right pane.
    public static func isPaneActive(
        hasPaneMember: Bool,
        split: Bool,
        drawerIsSwarm: Bool,
        showPane: Bool,
        rootFirstResponder: Bool,
        paneFirstResponder: Bool,
        paneFocused: Bool
    ) -> Bool {
        guard hasPaneMember else { return false }
        if !split { return drawerIsSwarm }
        guard showPane else { return false }
        if rootFirstResponder { return false }
        if paneFirstResponder { return true }
        return paneFocused
    }

    /// Maps a macOS keyDown event (`NSEvent` modifierFlags, charactersIgnoringModifiers,
    /// keyCode) to a Command Center list step (+1 for ⌃N, -1 for ⌃P, nil otherwise).
    /// Pure helper so unit tests cover Control-only filtering, ASCII/control-char/IME keyCode
    /// matching, and rejecting Shift/Option/Command combinations.
    public static func paletteControlMove(modifierFlags: UInt64, charactersIgnoringModifiers: String?, keyCode: UInt16) -> Int? {
        // Shift (1<<17) | Control (1<<18) | Option (1<<19) | Command (1<<20) = 0x1E0000.
        guard (modifierFlags & 0x1E0000) == 0x040000 else { return nil }
        let ch = (charactersIgnoringModifiers ?? "").lowercased()
        if ch == "n" || ch == "\u{0E}" { return 1 }
        if ch == "p" || ch == "\u{10}" { return -1 }
        // Non-Latin IME layouts may deliver empty or non-ASCII charactersIgnoringModifiers:
        // fall back to ANSI keyCodes (45 = N, 35 = P).
        if ch.isEmpty || !ch.allSatisfy(\.isASCII) {
            if keyCode == 45 { return 1 }
            if keyCode == 35 { return -1 }
        }
        return nil
    }
}
