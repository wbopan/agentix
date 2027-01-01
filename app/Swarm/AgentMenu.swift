import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// One agent's menu, the same wherever an agent shows: the live avatar in a conversation
/// (tap via `NativeMenu`), a row in the chat list, the Overview's scan card
/// and interacted-agent rows. All board agents are flat peers and get the same items.
///
/// The sheets and prompts the items open live once at the window's root (`KeyboardHost`), so a
/// menu can sit anywhere, even in a row that moves or disappears while its sheet is open.
struct AgentMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let id: String

    struct Action {
        let title: String
        let icon: String
        var destructive = false
        let perform: @MainActor () -> Void
    }

    // The Mac drops a menu item's icon unless the label style asks for it.
    var body: some View {
        let entries = Self.items(id: id, model: model, nav: nav)
        ForEach(Array(entries.enumerated()), id: \.offset) { _, action in
            Button(role: action.destructive ? .destructive : nil, action: action.perform) {
                Label(action.title, systemImage: action.icon)
            }
        }
        .labelStyle(.titleAndIcon)
    }

    /// Single source of truth for both SwiftUI `AgentMenu` and UIKit `NativeMenu` presentation.
    @MainActor
    static func items(id: String, model: AppModel, nav: Nav) -> [Action] {
        let agent = AgentFacts(id: id, model: model)
        if agent.isSubagent {
            // A built-in subagent lives inside its parent's tool call: read-only, never pinned or killed.
            var out: [Action] = []
            if let parent = agent.parentConversation {
                let parentTitle = model.summary(parent).map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Parent"
                out.append(Action(title: "Open \(parentTitle)", icon: "arrow.up.left") { nav.open(parent) })
            }
            if let copied = agent.copyableBoardID(model) {
                out.append(Action(title: "Copy ID", icon: "doc.on.doc") {
                    Pasteboard.string = copied
                    Haptics.copied()
                })
            }
            return out
        }

        var out: [Action] = [
            Action(title: "Rename", icon: "pencil") { nav.keys.renaming = id },
        ]

        if !model.drafts.recoverable(id).isEmpty {
            out.append(Action(title: "Review Unconfirmed Messages…", icon: "envelope.badge") {
                nav.keys.draftReview = DraftReview(session: id)
            })
        }
        let inPane = nav.isRightPaneVisible && nav.paneMember == id
        let mainVisible = nav.page == nil && nav.active == id
            && !(nav.isRightPaneVisible && (!nav.split || nav.paneCoversMain))
        if mainVisible || inPane {
            out.append(Action(title: "Find in Chat", icon: "magnifyingglass") {
                if !inPane && nav.showThreads { nav.showThreads = false }
                nav.keys.paneFocused = inPane
                (inPane ? nav.loadedPaneHost : nav.rootHost)?.finder.show()
            })
        }
        if let open = nav.keys.openWindow {
            out.append(Action(title: "Open in New Window", icon: "macwindow.badge.plus") {
                open(WindowLaunch(session: id))
            })
        }
        let link = agent.boardID(model).map(DeepLink.agent) ?? .chat(id, message: nil)
        if let url = link.url {
            out.append(Action(title: "Copy Link", icon: "link") {
                Pasteboard.string = url.absoluteString
                Haptics.copied()
                nav.keys.feedback.show("Link copied")
            })
        }
        let isArchived = model.archivedSessions.contains(id)
        if !isArchived {
            let unread = model.hasUnread(id)
            out.append(Action(title: unread ? "Mark as Read" : "Mark as Unread",
                              icon: unread ? "envelope.open" : "envelope.badge") {
                model.toggleUnread(id)
            })
        }
        if id != model.homeSessionID {
            let pinState = agent.pinState
            if !isArchived, pinState != "none" && pinState != "toplevel" {
                out.append(Action(title: "Move to Top Level", icon: "arrow.up.left") {
                    Task { await model.setPin(id, to: "toplevel") }
                })
            }
            let pinned = !isArchived && agent.pinned
            out.append(Action(title: pinned ? "Unpin" : "Pin", icon: pinned ? "pin.slash" : "pin") {
                if !pinned { nav.keys.invalidateArchiveUndo(sessionID: id) }
                Task { await model.togglePin(id, pinned: pinned) }
            })

#if os(iOS)
            if !isArchived, pinState != "none", model.topLevelPins.count >= 2 || model.topLevelPins.contains(where: {
                !$0.isFolded && !model.pinnedChildren(of: $0.id).isEmpty
            }) {
                if nav.keys.reorderingSidebar {
                    out.append(Action(title: "Done Reordering", icon: "checkmark") {
                        nav.keys.reorderingSidebar = false
                    })
                } else {
                    out.append(Action(title: "Reorder", icon: "arrow.up.arrow.down") {
                        nav.keys.reorderingSidebar = true
                        if !nav.split, nav.drawer != .threads {
                            withAnimation(Nav.slide) { nav.drawer = .threads }
                        } else if nav.split, nav.keys.columns == .detailOnly {
                            nav.keys.columns = .all
                        }
                    })
                }
            }
#endif
        }
        out.append(Action(title: "Change Avatar", icon: "paintpalette") { nav.keys.picking = agent.pickerTarget })
        if let copied = agent.copyableBoardID(model) {
            out.append(Action(title: "Copy ID", icon: "doc.on.doc") {
                Pasteboard.string = copied
                Haptics.copied()
            })
        }
        if agent.boardID(model) != nil && !isArchived {
            out.append(Action(title: Cmd.recycle.title, icon: Cmd.recycle.symbol) {
                Task { await model.recycle(id) }
            })
        }
        if isArchived {
            out.append(Action(title: "Unarchive", icon: "arrow.up.bin") {
                nav.unarchive(id, model: model)
            })
        } else if id != model.homeSessionID {
            out.append(Action(title: Cmd.archive.title, icon: Cmd.archive.symbol, destructive: true) {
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

