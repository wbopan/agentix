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

    @Test("Unfocused Return-to-send routing and safety boundaries")
    func unfocusedEnterTargetPolicy() {
        func eval(
            hasActiveChat: Bool = true,
            hasPage: Bool = false,
            isWindowKey: Bool = true,
            hasModalOrSheet: Bool = false,
            hasPalette: Bool = false,
            hasOverlay: Bool = false,
            hasInlineReply: Bool = false,
            isVoiceRecording: Bool = false,
            inDefaultRunLoopMode: Bool = true,
            responder: UnfocusedEnterResponder = .passive,
            isPaneActive: Bool = false,
            paneVisible: Bool = false,
            paneCoversMain: Bool = false,
            hasPaneMember: Bool = false,
            mainCanSend: Bool = true,
            paneCanSend: Bool = false
        ) -> UnfocusedEnterTarget? {
            SwarmRouting.unfocusedEnterTarget(
                hasActiveChat: hasActiveChat,
                hasPage: hasPage,
                isWindowKey: isWindowKey,
                hasModalOrSheet: hasModalOrSheet,
                hasPalette: hasPalette,
                hasOverlay: hasOverlay,
                hasInlineReply: hasInlineReply,
                isVoiceRecording: isVoiceRecording,
                inDefaultRunLoopMode: inDefaultRunLoopMode,
                responder: responder,
                isPaneActive: isPaneActive,
                paneVisible: paneVisible,
                paneCoversMain: paneCoversMain,
                hasPaneMember: hasPaneMember,
                mainCanSend: mainCanSend,
                paneCanSend: paneCanSend
            )
        }

        // Core positive cases.
        #expect(eval() == .main, "passive responder with sendable main draft sends main chat")
        #expect(eval(paneVisible: true, mainCanSend: true) == .main,
                "split right pane (Overview/File/Web) beside visible main chat sends main chat")
        #expect(eval(isPaneActive: true, paneVisible: true, hasPaneMember: true, mainCanSend: true, paneCanSend: true) == .pane,
                "active right-pane member chat with draft sends pane chat")
        #expect(eval(paneVisible: true, paneCoversMain: true, hasPaneMember: true, mainCanSend: true, paneCanSend: true) == .pane,
                "narrow full-width member pane sends pane chat even if paneFocused flag lagged")

        // Empty / inactive draft guards.
        #expect(eval(mainCanSend: false, paneCanSend: false) == nil, "empty composer does nothing")
        #expect(eval(isPaneActive: true, paneVisible: true, hasPaneMember: true, mainCanSend: true, paneCanSend: false) == nil,
                "active empty member pane never silently sends dimmed main chat")
        #expect(eval(isPaneActive: false, paneVisible: true, hasPaneMember: true, mainCanSend: false, paneCanSend: true) == nil,
                "active empty main chat never silently sends dimmed member pane")
        #expect(eval(paneVisible: true, paneCoversMain: true, hasPaneMember: false, mainCanSend: true) == nil,
                "full-width non-member overlay pane never silently sends covered main composer")
        #expect(eval(paneVisible: true, paneCoversMain: true, hasPaneMember: true, mainCanSend: true, paneCanSend: false) == nil,
                "full-width empty member overlay pane never silently sends covered main composer")
        #expect(eval(paneVisible: false, paneCoversMain: true, hasPaneMember: true, mainCanSend: true, paneCanSend: true) == .main,
                "closed narrow overlay pane routes to visible main composer, never off-screen pane")
        #expect(eval(isPaneActive: true, paneVisible: false, hasPaneMember: true, mainCanSend: false, paneCanSend: true) == nil,
                "hidden member pane never sends")

        // Safety boundaries: screen, modals, overlays, inline replies, voice, tracking loops, responders.
        #expect(eval(hasActiveChat: false) == nil, "no active chat")
        #expect(eval(hasPage: true) == nil, "Wiki/Runtime/Channels page blocks unfocused send")
        #expect(eval(isWindowKey: false) == nil, "non-key window never sends")
        #expect(eval(hasModalOrSheet: true) == nil, "modal sheet, alert, or popover blocks send")
        #expect(eval(hasPalette: true) == nil, "Command Center owns Return")
        #expect(eval(hasOverlay: true) == nil, "overlay sheet/prompt blocks send")
        #expect(eval(hasInlineReply: true) == nil, "active inline Reply / selection anchor / region overlay owns Return")
        #expect(eval(isVoiceRecording: true) == nil, "voice recording owns Return")
        #expect(eval(inDefaultRunLoopMode: false) == nil, "menu tracking / modal panel run loop blocks send")
        #expect(eval(responder: .textOrControl) == nil, "native text field, IME, or editing control owns Return")
        #expect(eval(responder: .webView) == nil, "WKWebView handles Return via JS pageOwnsKey or web page")
        #expect(eval(responder: .remoteDesktop) == nil, "Remote Desktop view owns Return")
    }

    @Test("Voice shortcut target routing: foreground inline Reply wins; occluded background Reply never hijacks")
    func voiceShortcutTargetPolicy() {
        func eval(
            hasModalInlineReply: Bool = false,
            hasMainInlineReply: Bool = false,
            hasPaneInlineReply: Bool = false,
            hasActiveChat: Bool = true,
            hasPage: Bool = false,
            isWindowKey: Bool = true,
            hasModalOrSheet: Bool = false,
            hasPopover: Bool = false,
            hasPalette: Bool = false,
            hasOverlay: Bool = false,
            inDefaultRunLoopMode: Bool = true,
            isPaneActive: Bool = false,
            paneVisible: Bool = false,
            paneCoversMain: Bool = false,
            hasPaneMember: Bool = false,
            mainCanVoice: Bool = true,
            paneCanVoice: Bool = true
        ) -> VoiceShortcutTarget? {
            SwarmRouting.voiceShortcutTarget(
                hasModalInlineReply: hasModalInlineReply,
                hasMainInlineReply: hasMainInlineReply,
                hasPaneInlineReply: hasPaneInlineReply,
                hasActiveChat: hasActiveChat,
                hasPage: hasPage,
                isWindowKey: isWindowKey,
                hasModalOrSheet: hasModalOrSheet,
                hasPopover: hasPopover,
                hasPalette: hasPalette,
                hasOverlay: hasOverlay,
                inDefaultRunLoopMode: inDefaultRunLoopMode,
                isPaneActive: isPaneActive,
                paneVisible: paneVisible,
                paneCoversMain: paneCoversMain,
                hasPaneMember: hasPaneMember,
                mainCanVoice: mainCanVoice,
                paneCanVoice: paneCanVoice
            )
        }

        // Foreground inline Reply capsule priority.
        #expect(eval(hasMainInlineReply: true) == .inlineReply,
                "visible main inline Reply capsule takes priority over main composer")
        #expect(eval(hasPaneInlineReply: true, isPaneActive: true, paneVisible: true, hasPaneMember: true) == .inlineReply,
                "visible right-pane inline Reply capsule takes priority over active right-pane composer")
        #expect(eval(hasModalInlineReply: true, hasModalOrSheet: true, mainCanVoice: false, paneCanVoice: false) == .inlineReply,
                "inline Reply capsule inside MediaPreviewSheet receives voice shortcuts")

        // Occluded background Reply capsules must NEVER hijack modals, popovers, hidden panes, or full-width overlays.
        #expect(eval(hasMainInlineReply: true, hasModalOrSheet: true) == nil,
                "background main Reply capsule must not hijack AgentCardSheet / ReasoningView / MediaPreviewSheet without modal Reply")
        #expect(eval(hasPaneInlineReply: true, hasModalOrSheet: true, paneVisible: true) == nil,
                "background right-pane Reply capsule must not hijack an open modal sheet")
        #expect(eval(hasMainInlineReply: true, hasPopover: true) == nil,
                "open popover (e.g. ModelPicker) blocks background main Reply capsule")
        #expect(eval(hasModalInlineReply: true, hasModalOrSheet: true, hasPopover: true) == nil,
                "open popover over sheet blocks modal Reply capsule")
        #expect(eval(hasMainInlineReply: true, paneVisible: true, paneCoversMain: true, hasPaneMember: true) == .paneComposer,
                "full-width right member pane hides main chat so occluded main Reply never hijacks pane composer")
        #expect(eval(hasMainInlineReply: true, paneVisible: true, paneCoversMain: true, hasPaneMember: false) == nil,
                "full-width non-member overlay pane blocks occluded main Reply and main composer")
        #expect(eval(hasPaneInlineReply: true, paneVisible: false, mainCanVoice: true) == .mainComposer,
                "hidden right-pane Reply capsule falls back to visible main composer")
        #expect(eval(hasMainInlineReply: true, hasPage: true) == nil,
                "full-window page (Wiki/Runtime/Channels) blocks hidden main Reply capsule")

        // Palette, overlays, non-key window, or menu tracking still block inline Reply voice.
        #expect(eval(hasMainInlineReply: true, isWindowKey: false) == nil)
        #expect(eval(hasMainInlineReply: true, hasPalette: true) == nil)
        #expect(eval(hasMainInlineReply: true, hasOverlay: true) == nil)
        #expect(eval(hasMainInlineReply: true, inDefaultRunLoopMode: false) == nil)

        // When no Reply capsule is visible, routes back to main or active right-pane composer.
        #expect(eval() == .mainComposer)
        #expect(eval(isPaneActive: true, paneVisible: true, hasPaneMember: true) == .paneComposer)
        #expect(eval(paneVisible: true, paneCoversMain: true, hasPaneMember: true) == .paneComposer)
        #expect(eval(paneVisible: true, paneCoversMain: true, hasPaneMember: false) == nil,
                "full-width non-member overlay pane never starts voice on covered main composer")
        #expect(eval(hasModalOrSheet: true) == nil, "modal sheet without inline Reply blocks composer voice")
        #expect(eval(hasPage: true) == nil, "Wiki/Runtime/Channels page blocks composer voice")
        #expect(eval(mainCanVoice: false) == nil, "read-only or hidden main composer cannot start voice")

        // Run-loop / NSMenu guard must allow nil (NSApplication.sendEvent local monitor) and .default,
        // while blocking open NSMenu tracking and non-default modal/tracking run-loop modes.
        #expect(SwarmRouting.allowsVoiceShortcutRunLoop(mode: nil, isMenuTracking: false))
        #expect(SwarmRouting.allowsVoiceShortcutRunLoop(mode: .default, isMenuTracking: false))
        #expect(!SwarmRouting.allowsVoiceShortcutRunLoop(mode: nil, isMenuTracking: true))
        #expect(!SwarmRouting.allowsVoiceShortcutRunLoop(mode: .default, isMenuTracking: true))
        #expect(!SwarmRouting.allowsVoiceShortcutRunLoop(mode: RunLoop.Mode(rawValue: "NSEventTrackingRunLoopMode"), isMenuTracking: false))
        #expect(!SwarmRouting.allowsVoiceShortcutRunLoop(mode: RunLoop.Mode(rawValue: "NSModalPanelRunLoopMode"), isMenuTracking: false))
    }

    @Test("Hold-Spacebar voice state machine: threshold, short-tap replay, IME/blocked guards, and interrupts")
    func spaceHoldVoiceMachineTransitions() {
        var machine = SpaceHoldVoiceMachine()

        // Blocked responder (non-empty field, IME composition, control, external web tab) is never consumed.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .blocked, target: .mainComposer
        ) == .ignore)
        #expect(machine.phase == .idle)

        // Repeat Space keyDown when idle (e.g. after IME candidate commit) never arms hold-to-dictate.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: true, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .emptyInlineReply, target: .inlineReply
        ) == .ignore)
        #expect(machine.phase == .idle)

        // Modified Space (⌘Space, ⌃Space, ⇧Space, ⌥Space) is ignored.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: true, voiceAlreadyActive: false,
            responder: .passive, target: .mainComposer
        ) == .ignore)

        // Already recording (e.g. via ⌘D): Space does not start or stop it.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: true,
            responder: .passive, target: .mainComposer
        ) == .ignore)
        #expect(machine.handleSpaceKeyUp() == .ignore)

        // Short tap inside empty Reply capsule replays a single space and never starts voice.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .emptyInlineReply, target: .inlineReply
        ) == .consumeAndArm(target: .inlineReply, delay: SpaceHoldVoiceMachine.holdDuration))
        #expect(machine.handleSpaceKeyDown(
            isRepeat: true, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .emptyInlineReply, target: .inlineReply
        ) == .consumeRepeat, "fast key repeat during pending window is swallowed")
        #expect(machine.handleSpaceKeyUp() == .cancelTimerAndReplay(.insertSpace))
        #expect(machine.phase == .idle)

        // Hold past threshold inside empty Reply capsule starts voice and stops on release.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .emptyInlineReply, target: .inlineReply
        ) == .consumeAndArm(target: .inlineReply, delay: SpaceHoldVoiceMachine.holdDuration))
        #expect(machine.handleHoldTimerFired() == .inlineReply)
        #expect(machine.phase == .recording(target: .inlineReply))
        #expect(machine.handleSpaceKeyDown(
            isRepeat: true, hasEditingModifiers: false, voiceAlreadyActive: true,
            responder: .emptyInlineReply, target: .inlineReply
        ) == .consumeRepeat, "key repeat while recording is swallowed")
        #expect(machine.handleSpaceKeyUp() == .stopVoice(.inlineReply))
        #expect(machine.phase == .idle)

        // Fast typing rollover (another key pressed while Space pending in empty composer) replays space.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .emptyComposer, target: .mainComposer
        ) == .consumeAndArm(target: .mainComposer, delay: SpaceHoldVoiceMachine.holdDuration))
        #expect(machine.handleInterrupt(allowSpaceReplay: true, stopRecordingOnInterrupt: false) == .cancelTimerAndReplay(.insertSpace))
        #expect(machine.phase == .idle)

        // Passive SwarmWebView short tap replays scroll when no Reply capsule is open, but does not scroll when Reply is open.
        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .passiveSwarmWebView, target: .mainComposer
        ) == .consumeAndArm(target: .mainComposer, delay: SpaceHoldVoiceMachine.holdDuration))
        #expect(machine.handleSpaceKeyUp() == .cancelTimerAndReplay(.scrollWebView))

        #expect(machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .passiveSwarmWebView, target: .inlineReply
        ) == .consumeAndArm(target: .inlineReply, delay: SpaceHoldVoiceMachine.holdDuration))
        #expect(machine.handleSpaceKeyUp() == .cancelTimerAndReplay(.none))

        // Escape / window resign while recording cleanly cancels or stops and disarms subsequent keyUp.
        _ = machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .passive, target: .mainComposer
        )
        #expect(machine.handleHoldTimerFired() == .mainComposer)
        #expect(machine.handleInterrupt(allowSpaceReplay: false, stopRecordingOnInterrupt: true) == .stopVoice(.mainComposer))
        #expect(machine.phase == .idle)
        #expect(machine.handleSpaceKeyUp() == .ignore, "keyUp after interrupt does not double-stop")

        // External voice end (e.g. clicking stop button while Space still held) resets phase to idle.
        _ = machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .passive, target: .paneComposer
        )
        #expect(machine.handleHoldTimerFired() == .paneComposer)
        machine.handleExternalVoiceEnded()
        #expect(machine.phase == .idle)
        #expect(machine.handleSpaceKeyUp() == .ignore)

        // Cancelling a pending hold when context changes before threshold leaves machine idle with no replay.
        _ = machine.handleSpaceKeyDown(
            isRepeat: false, hasEditingModifiers: false, voiceAlreadyActive: false,
            responder: .emptyInlineReply, target: .inlineReply
        )
        machine.cancelPending()
        #expect(machine.phase == .idle)
        #expect(machine.handleHoldTimerFired() == nil)
        #expect(machine.handleSpaceKeyUp() == .ignore)
    }

    @Test("macOS unfocused Return run-loop mode guard allows nil (NSApplication.sendEvent) and .default while blocking menus and modal/tracking loops")
    func unfocusedEnterRunLoopModeGuard() {
        #expect(SwarmRouting.allowsUnfocusedEnterRunLoop(mode: nil, isMenuTracking: false),
                "NSEvent.addLocalMonitorForEvents runs inside NSApplication.sendEvent with currentMode == nil")
        #expect(SwarmRouting.allowsUnfocusedEnterRunLoop(mode: .default, isMenuTracking: false),
                "WKScriptMessageHandler IPC runs inside RunLoop.Mode.default")
        #expect(!SwarmRouting.allowsUnfocusedEnterRunLoop(mode: nil, isMenuTracking: true),
                "open NSMenu tracking blocks unfocused Return even when currentMode is nil")
        #expect(!SwarmRouting.allowsUnfocusedEnterRunLoop(mode: .default, isMenuTracking: true),
                "open NSMenu tracking blocks unfocused Return in default mode")
        #expect(!SwarmRouting.allowsUnfocusedEnterRunLoop(mode: RunLoop.Mode(rawValue: "NSEventTrackingRunLoopMode"), isMenuTracking: false),
                "event tracking run-loop mode blocks unfocused Return")
        #expect(!SwarmRouting.allowsUnfocusedEnterRunLoop(mode: RunLoop.Mode(rawValue: "NSModalPanelRunLoopMode"), isMenuTracking: false),
                "modal panel run-loop mode blocks unfocused Return")
    }

    @Test("macOS Command Center focus acquisition and Escape routing rules")
    func commandCenterFocusAndEscapeRules() {
        #expect(SwarmRouting.paletteFocusAction(
            isActive: true, hasWindow: true, hasAttachedSheet: false, isMenuTracking: false, isAlreadyFirstResponder: false
        ) == .focus, "unfocused field in an active unblocked window claims first responder immediately")
        #expect(SwarmRouting.paletteFocusAction(
            isActive: false, hasWindow: true, hasAttachedSheet: false, isMenuTracking: false, isAlreadyFirstResponder: false
        ) == .skip, "dismissing or superseded palette never re-claims focus during transition")
        #expect(SwarmRouting.paletteFocusAction(
            isActive: true, hasWindow: true, hasAttachedSheet: false, isMenuTracking: true, isAlreadyFirstResponder: false
        ) == .deferUntilMenuEnds, "menu-bar invocation defers until NSMenu tracking ends")
        #expect(SwarmRouting.paletteFocusAction(
            isActive: true, hasWindow: true, hasAttachedSheet: false, isMenuTracking: false, isAlreadyFirstResponder: true
        ) == .skip, "already focused field skips redundant makeFirstResponder")
        #expect(SwarmRouting.paletteFocusAction(
            isActive: true, hasWindow: false, hasAttachedSheet: false, isMenuTracking: false, isAlreadyFirstResponder: false
        ) == .skip, "detached view waits for viewDidMoveToWindow")
        #expect(SwarmRouting.paletteFocusAction(
            isActive: true, hasWindow: true, hasAttachedSheet: true, isMenuTracking: false, isAlreadyFirstResponder: false
        ) == .skip, "attached sheet blocks background palette from stealing focus")

        let shift: UInt64 = 0x020000
        let ctrl: UInt64 = 0x040000
        let opt: UInt64 = 0x080000
        let cmd: UInt64 = 0x100000
        #expect(SwarmRouting.paletteEscapeMatches(modifierFlags: 0, keyCode: 53),
                "bare Escape matches")
        #expect(!SwarmRouting.paletteEscapeMatches(modifierFlags: cmd, keyCode: 53),
                "Cmd+Escape does not match")
        #expect(!SwarmRouting.paletteEscapeMatches(modifierFlags: opt, keyCode: 53),
                "Option+Escape does not match")
        #expect(!SwarmRouting.paletteEscapeMatches(modifierFlags: ctrl, keyCode: 53),
                "Control+Escape does not match")
        #expect(!SwarmRouting.paletteEscapeMatches(modifierFlags: shift, keyCode: 53),
                "Shift+Escape does not match")
        #expect(!SwarmRouting.paletteEscapeMatches(modifierFlags: 0, keyCode: 36),
                "Return does not match Escape")
    }
}
