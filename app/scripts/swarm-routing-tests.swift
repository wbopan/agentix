// Unit tests for SwarmRouting (flat architecture: pane persistence, focus routing, ⌃N/⌃P keyDown).
// Run by scripts/agent-state-check.js, compiled with Swarm/SwarmRouting.swift and Swarm/Models.swift.
import Foundation

var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

// 1. Any agent opened in the right pane stays open while known or before the session list loads.
do {
    check(SwarmRouting.keepsMemberPane("conv-any", listLoaded: true, isKnown: true),
          "known peer stays in the pane")
    check(SwarmRouting.keepsMemberPane("conv-pending", listLoaded: false, isKnown: false),
          "restored peer page waits for the chat list before falling back")
    check(!SwarmRouting.keepsMemberPane("conv-deleted", listLoaded: true, isKnown: false),
          "a conversation known nowhere falls back to the Overview")
}

// 2. Shortcut routing between main column and right member pane:
// live firstResponder always beats a stale `paneFocused` flag.
do {
    check(!SwarmRouting.isPaneActive(
        hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: true,
        rootFirstResponder: true, paneFirstResponder: false, paneFocused: true
    ), "main composer first responder beats stale paneFocused=true")
    check(SwarmRouting.isPaneActive(
        hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: true,
        rootFirstResponder: false, paneFirstResponder: true, paneFocused: false
    ), "pane composer first responder routes to right pane even if paneFocused=false")
    check(SwarmRouting.isPaneActive(
        hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: true,
        rootFirstResponder: false, paneFirstResponder: false, paneFocused: true
    ), "falls back to paneFocused when neither web view is first responder")
    check(!SwarmRouting.isPaneActive(
        hasPaneMember: true, split: true, drawerIsSwarm: false, showPane: false,
        rootFirstResponder: false, paneFirstResponder: true, paneFocused: true
    ), "hidden right pane never receives shortcuts")
    check(!SwarmRouting.isPaneActive(
        hasPaneMember: false, split: true, drawerIsSwarm: false, showPane: true,
        rootFirstResponder: false, paneFirstResponder: true, paneFocused: true
    ), "Overview pane without a peer chat never routes as active member pane")
    check(SwarmRouting.isPaneActive(
        hasPaneMember: true, split: false, drawerIsSwarm: true, showPane: false,
        rootFirstResponder: true, paneFirstResponder: false, paneFocused: false
    ), "compact iPhone right drawer active routes to peer")
}

// 3. Command Center ⌃N / ⌃P keyDown matching on Mac Catalyst.
do {
    let ctrl: UInt64 = 0x040000
    let shift: UInt64 = 0x020000
    let opt: UInt64 = 0x080000
    let cmd: UInt64 = 0x100000
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "n", keyCode: 45) == 1,
          "⌃N moves down")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "p", keyCode: 35) == -1,
          "⌃P moves up")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "\u{0E}", keyCode: 45) == 1,
          "control-char 0x0E moves down")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "\u{10}", keyCode: 35) == -1,
          "control-char 0x10 moves up")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "п", keyCode: 45) == 1,
          "non-ASCII layout falls back to ANSI N keyCode")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "", keyCode: 35) == -1,
          "empty characters falls back to ANSI P keyCode")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl, charactersIgnoringModifiers: "b", keyCode: 45) == nil,
          "Dvorak ASCII 'b' on ANSI N keyCode does not misfire")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl | cmd, charactersIgnoringModifiers: "n", keyCode: 45) == nil,
          "⌃⌘N ignored")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl | shift, charactersIgnoringModifiers: "N", keyCode: 45) == nil,
          "⌃⇧N ignored")
    check(SwarmRouting.paletteControlMove(modifierFlags: ctrl | opt, charactersIgnoringModifiers: "p", keyCode: 35) == nil,
          "⌃⌥P ignored")
    check(SwarmRouting.paletteControlMove(modifierFlags: 0, charactersIgnoringModifiers: "n", keyCode: 45) == nil,
          "plain 'n' ignored")
}

print(failures == 0 ? "swarm routing tests: ok" : "swarm routing tests: \(failures) failed")
exit(failures == 0 ? 0 : 1)
