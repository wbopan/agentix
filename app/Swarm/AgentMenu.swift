import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Shared by the chat header, sidebar and Overview. SwiftUI presents these sections
/// in the system menu. Only the header can search its mounted transcript.
///
/// The sheets and prompts the items open live once at the window's root (`KeyboardHost`), so a
/// menu can sit anywhere, even in a row that moves or disappears while its sheet is open.
struct AgentMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let id: String
    var inChat = false
    var pinRow: PinSurface?

    struct Action {
        let title: String
        let icon: String
        var destructive = false
        let perform: @MainActor () -> Void
    }

    struct Sections {
        var navigation: [Action] = []
        var pins: [Action] = []
        var reorder: Action?
        var identity: [Action] = []
        var copy: [Action] = []
        var lifecycle: [Action] = []
    }

    var body: some View {
        let entries = Self.items(id: id, model: model, nav: nav, inChat: inChat)
        if !entries.navigation.isEmpty {
            Section { buttons(entries.navigation) }
        }
        Section {
            buttons(entries.pins)
            if let pinRow, pinRow.canMove, !entries.pins.isEmpty {
                Menu((entries.reorder?.title ?? "Move Pin").localized, systemImage: "arrow.up.arrow.down") {
                    if let reorder = entries.reorder {
                        Button("Reorder by Dragging", systemImage: reorder.icon, action: reorder.perform)
                    }
                    pinRow.moveButtons
                }
            } else if let reorder = entries.reorder {
                buttons([reorder])
            }
            buttons(entries.identity)
            if entries.copy.count > 1 {
                Menu("Copy", systemImage: "doc.on.doc") { buttons(entries.copy) }
            } else {
                buttons(entries.copy)
            }
        }
        if !entries.lifecycle.isEmpty {
            Section { buttons(entries.lifecycle) }
        }
    }

    private func buttons(_ entries: [Action]) -> some View {
        ForEach(Array(entries.enumerated()), id: \.offset) { _, action in
            Button(role: action.destructive ? .destructive : nil, action: action.perform) {
                Label(action.title.localized, systemImage: action.icon)
            }
        }
        .labelStyle(.titleAndIcon)
    }

    @MainActor
    static func items(id: String, model: AppModel, nav: Nav, inChat: Bool = false) -> Sections {
        let agent = AgentFacts(id: id, model: model)
        var out = Sections()
        if agent.isSubagent {
            // A built-in subagent lives inside its parent's tool call: read-only, never pinned or killed.
            if let parent = agent.parentConversation {
                let parentTitle = model.summary(parent).map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Parent"
                out.identity.append(Action(title: "Open \(parentTitle)", icon: "arrow.up.left") { nav.open(parent) })
            }
            if let copied = agent.copyableBoardID(model) {
                out.copy.append(Action(title: "Copy ID", icon: "doc.on.doc") {
                    Pasteboard.string = copied
                    Haptics.copied()
                })
            }
            return out
        }

        let isArchived = model.archivedSessions.contains(id)
        if let open = nav.keys.openWindow {
            out.navigation.append(Action(title: "Open in New Window", icon: "macwindow.badge.plus") {
                open(WindowLaunch(session: id))
            })
        }
        if !isArchived {
            let unread = model.hasUnread(id)
            out.navigation.append(Action(title: unread ? "Mark as Read" : "Mark as Unread",
                                         icon: unread ? "envelope.open" : "envelope.badge") {
                model.toggleUnread(id)
            })
        }
        if !model.drafts.recoverable(id).isEmpty {
            out.navigation.append(Action(title: "Review Unconfirmed Messages…", icon: "envelope.badge") {
                nav.keys.draftReview = DraftReview(session: id)
            })
        }
        let inPane = nav.isRightPaneVisible && nav.paneMember == id
        let mainVisible = nav.page == nil && nav.active == id
            && !(nav.isRightPaneVisible && (!nav.split || nav.paneCoversMain))
        if inChat && (mainVisible || inPane) {
            out.navigation.append(Action(title: "Find in Chat", icon: "magnifyingglass") {
                if !inPane && nav.showThreads { nav.showThreads = false }
                nav.keys.paneFocused = inPane
                (inPane ? nav.loadedPaneHost : nav.rootHost)?.finder.show()
            })
        }
        if id != model.homeSessionID {
            let pinState = agent.pinState
            let pinned = !isArchived && agent.pinned
            out.pins.append(Action(title: pinned ? "Unpin" : "Pin", icon: pinned ? "pin.slash" : "pin") {
                if !pinned { nav.keys.invalidateArchiveUndo(sessionID: id) }
                Task { await model.togglePin(id, pinned: pinned) }
            })
            if pinned, pinState != "toplevel" {
                out.pins.append(Action(title: "Move to Top Level", icon: "arrow.up.left") {
                    Task { await model.setPin(id, to: "toplevel") }
                })
            }

#if os(iOS)
            if !isArchived, pinState != "none", model.topLevelPins.count >= 2 || model.topLevelPins.contains(where: {
                !$0.isFolded && !model.pinnedChildren(of: $0.id).isEmpty
            }) {
                if nav.keys.reorderingSidebar {
                    out.pins.append(Action(title: "Done Reordering", icon: "checkmark") {
                        nav.keys.reorderingSidebar = false
                    })
                } else {
                    out.reorder = Action(title: "Reorder", icon: "arrow.up.arrow.down") {
                        nav.keys.reorderingSidebar = true
                        if !nav.split, nav.drawer != .threads {
                            withAnimation(Nav.slide) { nav.drawer = .threads }
                        } else if nav.split, nav.keys.columns == .detailOnly {
                            nav.keys.columns = .all
                        }
                    }
                }
            }
#endif
        }
        out.identity.append(Action(title: "Rename", icon: "pencil") { nav.keys.renaming = id })
        out.identity.append(Action(title: "Change Avatar", icon: "paintpalette") { nav.keys.picking = agent.pickerTarget })
        let link = agent.boardID(model).map(DeepLink.agent) ?? .chat(id, message: nil)
        if let url = link.url {
            out.copy.append(Action(title: "Copy Link", icon: "link") {
                Pasteboard.string = url.absoluteString
                Haptics.copied()
                nav.keys.feedback.show("Link copied")
            })
        }
        if let copied = agent.copyableBoardID(model) {
            out.copy.append(Action(title: "Copy ID", icon: "doc.on.doc") {
                Pasteboard.string = copied
                Haptics.copied()
            })
        }
        if agent.boardID(model) != nil && !isArchived {
            out.lifecycle.append(Action(title: Cmd.recycle.title, icon: Cmd.recycle.symbol) {
                Task { await model.recycle(id) }
            })
        }
        if isArchived {
            out.lifecycle.append(Action(title: "Unarchive", icon: "arrow.up.bin") {
                nav.unarchive(id, model: model)
            })
        } else if id != model.homeSessionID {
            out.lifecycle.append(Action(title: Cmd.archive.title, icon: Cmd.archive.symbol, destructive: true) {
                nav.archive(id, model: model)
            })
        }
        return out
    }
}

/// What the menu and its sheets need to know about one agent, from whatever the app has loaded.
@MainActor
struct AgentFacts {
    let id: String
    let summary: SessionSummary?
    let peer: PeerAgent?
    let pinState: String
    let look: Look
    /// Board-known label or id fallback when an unpinned/archived session has no cached summary or peer row.
    let boardFallbackName: String?
    /// For a built-in subagent, the conversation whose tool call started it.
    let parentConversation: String?

    init(id: String, model: AppModel) {
        self.id = id
        summary = model.summary(id)
        peer = model.peer(for: id)
        pinState = model.pinState(of: id)
        look = model.look(of: id)
        let boardID = model.boardIDs[id]
        let boardLabel = boardID.flatMap { model.boardLabels[$0]?.label }
            ?? model.boardLabels.values.first(where: { $0.session == id })?.label
        boardFallbackName = (boardLabel?.isEmpty == false ? boardLabel : nil)
            ?? (boardID?.isEmpty == false ? boardID : nil)
        parentConversation = peer?.parentConversation ?? model.details.peek(id)?.state.swarm
    }

    /// Started inside another agent's tool call (agy's invoke_subagent / Claude Agent).
    var isSubagent: Bool { summary?.isSubagent == true || peer?.isSubagent == true }

    /// Its id on the board, what agents address it by, what Copy ID copies.
    @MainActor func boardID(_ model: AppModel) -> String? {
        if !isSubagent, let name = peer?.name, !name.isEmpty { return name }
        return model.boardIDs[id]
    }
    /// What Copy ID puts on the pasteboard: the board id as a mention (`@workspace`, `BoardID`).
    @MainActor func copyableBoardID(_ model: AppModel) -> String? {
        boardID(model).flatMap(BoardID.copyable)
    }

    var name: String {
        if let title = summary?.title, !title.isEmpty { return plain(title) }
        if let peer { return peer.label }
        if let boardFallbackName, !boardFallbackName.isEmpty { return plain(boardFallbackName) }
        return "Agent"
    }

    var pinned: Bool { pinState != "none" }

    var pickerTarget: IconPickerTarget {
        IconPickerTarget(id: id, name: name, look: look,
                         custom: [peer?.shape ?? summary?.shape, peer?.color ?? summary?.color].contains { $0 != nil })
    }
}

