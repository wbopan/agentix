import Foundation

/// Priority order for macOS `⌘W` (`File > Close`) across modal sheets/popovers, Command Center,
/// right-pane subpages, and closable windows.
public enum MacCloseAction: Equatable, Sendable {
    case dismissModal
    case dismissPalette
    case closeSubpage
    case closeWindow
}

/// Priority order for iOS/iPadOS `⌘W` (`File > Close`) across presented modals/sheets,
/// Command Center, right-pane subpages, and an open split/overlay right pane.
public enum IOSCloseAction: Equatable, Sendable {
    case dismissModal
    case dismissPalette
    case closeSubpage
    case closePane
}

/// Which chat composer an unmodified unfocused Return / numpad Enter keyDown should submit.
public enum UnfocusedEnterTarget: Equatable, Sendable {
    case main
    case pane
}

/// Classification of the active window's AppKit first responder for unfocused Return handling.
public enum UnfocusedEnterResponder: Equatable, Sendable {
    /// Window itself, nil, or non-editing chrome / read-only container (e.g. NSHostingView, PDFView).
    case passive
    /// Native text input, field editor, editing control, default button, or IME-composing view.
    case textOrControl
    /// Any `WKWebView` (chat/file/artifact `SwarmWebView` handles Enter in JS after checking
    /// `pageOwnsKey()`, while external Web tabs keep Return for page inputs and buttons).
    case webView
    /// Focused view inside the right pane when a Remote Desktop tab is displayed.
    case remoteDesktop
}

/// Pure step/clamp rules for app-wide `Prefs.textScale` (`⌘+` / `⌘-` / `⌘0` and Settings slider).
public enum TextScalePolicy {
    public static let defaultScale: Double = 1.0
    public static let scales: [Double] = [0.85, 0.92, 1.0, 1.08, 1.16, 1.25, 1.35]

    public static func nearestIndex(for current: Double, in scales: [Double] = scales) -> Int {
        guard !scales.isEmpty else { return 0 }
        let normalized = current > 0 ? current : defaultScale
        return scales.enumerated().min { abs($0.element - normalized) < abs($1.element - normalized) }?.offset ?? 0
    }

    public static func step(from current: Double, delta: Int, in scales: [Double] = scales) -> (scale: Double, changed: Bool) {
        guard !scales.isEmpty else { return (defaultScale, false) }
        let currentIdx = nearestIndex(for: current, in: scales)
        let targetIdx = max(0, min(scales.count - 1, currentIdx + delta))
        let target = scales[targetIdx]
        let normalized = current > 0 ? current : defaultScale
        return (target, abs(target - normalized) > 0.001)
    }

    public static func reset(from current: Double) -> (scale: Double, changed: Bool) {
        let normalized = current > 0 ? current : defaultScale
        return (defaultScale, abs(normalized - defaultScale) > 0.001)
    }
}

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

    /// Resolves any session alias (live session ID, recycled ID in `replacements`, retired board
    /// session ID in `boardRetired`, or bare board agent name) to its canonical live session ID so
    /// tabs and navigation never treat aliases of the same conversation as distinct entries.
    public static func canonicalSessionID(
        _ id: String,
        replacements: [String: String],
        boardIDs: [String: String] = [:],
        boardRetired: [String: String] = [:],
        boardSessions: [String: String] = [:]
    ) -> String {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let current = resolvedSession(trimmed, replacements: replacements)

        func liveSession(forAgent agentName: String) -> String? {
            if let labeled = boardSessions[agentName], !labeled.isEmpty {
                let resolved = resolvedSession(labeled, replacements: replacements)
                if boardIDs[resolved] == agentName || !boardIDs.values.contains(agentName) {
                    return resolved
                }
            }
            let matches = boardIDs
                .filter { $0.value == agentName && !$0.key.isEmpty }
                .map(\.key)
                .sorted()
            if let first = matches.first {
                return resolvedSession(first, replacements: replacements)
            }
            if let labeled = boardSessions[agentName], !labeled.isEmpty {
                return resolvedSession(labeled, replacements: replacements)
            }
            return nil
        }

        if boardIDs[current] == nil {
            if let retiredAgent = boardRetired[current], !retiredAgent.isEmpty,
               let live = liveSession(forAgent: retiredAgent) {
                return live
            }
            if let live = liveSession(forAgent: current) {
                return live
            }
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

    /// Decides what macOS `⌘W` (`File > Close`) closes first: an attached modal sheet or popover,
    /// the Command Center overlay, an open right-pane subpage, or the active closable window.
    public static func closeAction(
        hasModal: Bool,
        hasPalette: Bool,
        hasSubpage: Bool,
        hasClosableWindow: Bool
    ) -> MacCloseAction? {
        if hasModal { return .dismissModal }
        if hasPalette { return .dismissPalette }
        if hasSubpage { return .closeSubpage }
        if hasClosableWindow { return .closeWindow }
        return nil
    }

    /// Decides what iOS/iPadOS `⌘W` (`File > Close`) closes first: a presented sheet/modal,
    /// the Command Center overlay, an active right-pane subpage (or archive member), or an open right pane.
    public static func iosCloseAction(
        hasModal: Bool,
        hasPalette: Bool,
        hasSubpage: Bool,
        hasOpenPane: Bool
    ) -> IOSCloseAction? {
        if hasModal { return .dismissModal }
        if hasPalette { return .dismissPalette }
        if hasSubpage { return .closeSubpage }
        if hasOpenPane { return .closePane }
        return nil
    }

    /// Returns whether the current run-loop state permits unfocused Return-to-send on macOS.
    /// AppKit dispatches `NSEvent.addLocalMonitorForEvents` from `NSApplication.sendEvent(_:)`
    /// after `nextEventMatchingMask` has exited `CFRunLoopRunInMode`, so `RunLoop.current.currentMode`
    /// is `nil` during normal key delivery and `.default` during `WKScriptMessageHandler` IPC.
    /// Non-default modes (`.eventTracking`, `.modalPanel`) and active `NSMenu` tracking are blocked.
    public static func allowsUnfocusedEnterRunLoop(
        mode: RunLoop.Mode?,
        isMenuTracking: Bool
    ) -> Bool {
        guard !isMenuTracking else { return false }
        guard let mode else { return true }
        return mode == .default
    }

    /// Decides whether an unmodified Return / numpad Enter press while unfocused should submit
    /// the main or right-pane composer, enforcing all modal/input/visibility safety boundaries.
    public static func unfocusedEnterTarget(
        hasActiveChat: Bool,
        hasPage: Bool,
        isWindowKey: Bool,
        hasModalOrSheet: Bool,
        hasPalette: Bool,
        hasOverlay: Bool,
        hasInlineReply: Bool,
        isVoiceRecording: Bool,
        inDefaultRunLoopMode: Bool,
        responder: UnfocusedEnterResponder,
        isPaneActive: Bool,
        paneVisible: Bool,
        paneCoversMain: Bool,
        hasPaneMember: Bool,
        mainCanSend: Bool,
        paneCanSend: Bool
    ) -> UnfocusedEnterTarget? {
        guard hasActiveChat, !hasPage else { return nil }
        guard isWindowKey,
              !hasModalOrSheet,
              !hasPalette,
              !hasOverlay,
              !hasInlineReply,
              !isVoiceRecording,
              inDefaultRunLoopMode,
              responder == .passive else { return nil }

        if isPaneActive || (paneVisible && paneCoversMain && hasPaneMember) {
            return (paneVisible && hasPaneMember && paneCanSend) ? .pane : nil
        }
        if paneVisible && paneCoversMain {
            return nil
        }
        return mainCanSend ? .main : nil
    }
}
