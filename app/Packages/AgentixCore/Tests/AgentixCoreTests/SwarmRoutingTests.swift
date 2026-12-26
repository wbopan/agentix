// Unit tests for SwarmRouting (flat architecture: pane persistence, focus routing, ⌃N/⌃P keyDown).
// 1. Any agent opened in the right pane stays open while known or before the session list loads.
import Foundation
import Testing
@testable import AgentixCore

@Suite("Swarm routing")
@MainActor
struct SwarmRoutingTests {
    @Test("Swarm ownership and main-column vs pane routing")
    func ownershipAndRouting() {
        #expect(SwarmRouting.keepsMemberPane("conv-any", listLoaded: true, isKnown: true),
              "known peer stays in the pane")
        #expect(SwarmRouting.keepsMemberPane("conv-pending", listLoaded: false, isKnown: false),
              "restored peer page waits for the chat list before falling back")
        #expect(!SwarmRouting.keepsMemberPane("conv-deleted", listLoaded: true, isKnown: false),
              "a conversation known nowhere falls back to the Overview")
    }

    @Test("Shortcut routing between main column and right member pane: live firstResponder always beats a stale…")
    func shortcutRoutingBetweenMainColumnAndRight() {
        #expect(!SwarmRouting.isPaneActive(
            hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: true,
            rootFirstResponder: true, paneFirstResponder: false, paneFocused: true
        ), "main composer first responder beats stale paneFocused=true")
        #expect(SwarmRouting.isPaneActive(
            hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: true,
            rootFirstResponder: false, paneFirstResponder: true, paneFocused: false
        ), "pane composer first responder routes to right pane even if paneFocused=false")
        #expect(SwarmRouting.isPaneActive(
            hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: true,
            rootFirstResponder: false, paneFirstResponder: false, paneFocused: true
        ), "falls back to paneFocused when neither web view is first responder")
        #expect(!SwarmRouting.isPaneActive(
            hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: false,
            rootFirstResponder: false, paneFirstResponder: true, paneFocused: true
        ), "hidden right pane never receives shortcuts")
        #expect(!SwarmRouting.isPaneActive(
            hasPaneMember: false, split: true, drawerIsSwarm: false, showPane: true,
            rootFirstResponder: false, paneFirstResponder: true, paneFocused: true
        ), "Overview pane without a peer chat never routes as active member pane")
        #expect(SwarmRouting.isPaneActive(
            hasPaneMember: true, split: false, drawerIsSwarm: true, showPane: false,
            rootFirstResponder: true, paneFirstResponder: false, paneFocused: false
        ), "compact iPhone right drawer active routes to peer")
    }

    @Test("Command Center ⌃N / ⌃P keyDown matching on Mac Catalyst.")
    func commandCenterNPKeydownMatchingOn() {
        let ctrl: UInt64 = 0x040000
        let shift: UInt64 = 0x020000
        let opt: UInt64 = 0x080000
        let cmd: UInt64 = 0x100000
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "n", keyCode: 45) == 1,
              "⌃N moves down")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "p", keyCode: 35) == -1,
              "⌃P moves up")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "\u{0E}", keyCode: 45) == 1,
              "control-char 0x0E moves down")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "\u{10}", keyCode: 35) == -1,
              "control-char 0x10 moves up")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "п", keyCode: 45) == 1,
              "non-ASCII layout falls back to ANSI N keyCode")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "", keyCode: 35) == -1,
              "empty characters falls back to ANSI P keyCode")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "b", keyCode: 45) == nil,
              "Dvorak ASCII 'b' on ANSI N keyCode does not misfire")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl | cmd, charactersIgnoringModifiers: "n", keyCode: 45) == nil,
              "⌃⌘N ignored")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl | shift, charactersIgnoringModifiers: "N", keyCode: 45) == nil,
              "⌃⇧N ignored")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: ctrl | opt, charactersIgnoringModifiers: "p", keyCode: 35) == nil,
              "⌃⌥P ignored")
        #expect(SwarmRouting.paletteControlMove(modifierFlags: 0, charactersIgnoringModifiers: "n", keyCode: 45) == nil,
              "plain 'n' ignored")
    }

    @Test("macOS ⌘W layered close priority: modal sheet/popover -> Command Center -> subpage -> window")
    func macCloseActionPriority() {
        #expect(SwarmRouting.closeAction(hasModal: true, hasPalette: true, hasSubpage: true, hasClosableWindow: true) == .dismissModal,
              "attached modal sheet or popover always closes before background palette, subpage, or window")
        #expect(SwarmRouting.closeAction(hasModal: true, hasPalette: false, hasSubpage: false, hasClosableWindow: false) == .dismissModal,
              "non-closable SwiftUI sheet window still dismisses via modal path")
        #expect(SwarmRouting.closeAction(hasModal: false, hasPalette: true, hasSubpage: true, hasClosableWindow: true) == .dismissPalette,
              "Command Center dismisses before underlying subpage or window")
        #expect(SwarmRouting.closeAction(hasModal: false, hasPalette: false, hasSubpage: true, hasClosableWindow: true) == .closeSubpage,
              "open right-pane subpage closes before the main chat window")
        #expect(SwarmRouting.closeAction(hasModal: false, hasPalette: false, hasSubpage: false, hasClosableWindow: true) == .closeWindow,
              "active chat window without subpage, or Settings window, closes cleanly")
        #expect(SwarmRouting.closeAction(hasModal: false, hasPalette: false, hasSubpage: false, hasClosableWindow: false) == nil,
              "no target returns nil")
    }

    @Test("canonicalSessionID resolves recycled chains, retired board sessions, and bare board agent names")
    func canonicalSessionIDResolution() {
        let replacements = ["s-old": "s-mid", "s-mid": "s-live"]
        let boardIDs = ["s-live": "worker-a", "s-other": "worker-b"]
        let boardRetired = ["s-ancient": "worker-a", "s-gone": "archived-agent"]
        let boardSessions = ["worker-a": "s-live", "worker-c": "s-c-live"]

        #expect(
            SwarmRouting.canonicalSessionID(
                "s-old",
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            ) == "s-live",
            "follows createdNew replacement chains"
        )
        #expect(
            SwarmRouting.canonicalSessionID(
                "s-ancient",
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            ) == "s-live",
            "maps retired board session ID across relaunches to the agent's live session"
        )
        #expect(
            SwarmRouting.canonicalSessionID(
                "worker-a",
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            ) == "s-live",
            "maps bare board agent name to its live session ID"
        )
        #expect(
            SwarmRouting.canonicalSessionID(
                "worker-c",
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            ) == "s-c-live",
            "falls back to boardSessions when boardIDs does not yet list the agent"
        )
        #expect(
            SwarmRouting.canonicalSessionID(
                "s-gone",
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            ) == "s-gone",
            "keeps retired ID unchanged when no live replacement exists"
        )
        #expect(
            SwarmRouting.canonicalSessionID(
                "  plain-conv  ",
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            ) == "plain-conv",
            "trims whitespace and preserves unrelated session IDs"
        )
        #expect(
            SwarmRouting.canonicalSessionID(
                "   ",
                replacements: replacements,
                boardIDs: boardIDs,
                boardRetired: boardRetired,
                boardSessions: boardSessions
            ) == "",
            "returns empty string for blank session IDs"
        )

        // 2-cycle and 3-cycle replacement maps must terminate deterministically without flipping back.
        let cycle2 = ["a": "b", "b": "a"]
        #expect(SwarmRouting.canonicalSessionID("a", replacements: cycle2) == "b")
        let cycle3 = ["x": "y", "y": "z", "z": "x"]
        #expect(SwarmRouting.canonicalSessionID("x", replacements: cycle3) == "z")

        // Multi-hop: replacements -> boardRetired -> live boardID -> live replacement.
        #expect(
            SwarmRouting.canonicalSessionID(
                "hop-0",
                replacements: ["hop-0": "hop-retired", "hop-live": "hop-newest"],
                boardIDs: ["hop-live": "agent-hop"],
                boardRetired: ["hop-retired": "agent-hop"],
                boardSessions: ["agent-hop": "stale-unlisted"]
            ) == "hop-newest",
            "follows replacements -> boardRetired -> boardIDs (over stale boardSessions) -> replacements"
        )
    }
}
