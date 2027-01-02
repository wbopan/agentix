import AgentixCore
import SwiftUI

/// Each explicit window request has a distinct value, even for the same destination.
struct WindowLaunch: Codable, Hashable {
    let nonce: UUID
    let scope: String
    let session: String?
    let message: String?
    let searchQuery: String?
    let page: String?
    let pane: Nav.Pane?

    init(session: String? = nil, message: String? = nil, searchQuery: String? = nil,
         page: Page? = nil, pane: Nav.Pane? = nil) {
        nonce = UUID()
        scope = API.serverScope
        self.session = session
        self.message = message
        self.searchQuery = message == nil ? nil : searchQuery
        self.page = page?.rawValue
        self.pane = pane
    }
}

struct MessageTarget: Equatable {
    let session: String
    let item: String
    var query: String? = nil
    var predecessor: String? = nil
    let request = UUID()

    // The Hub namespaces stitched items so a newer message with the same
    // local ID cannot intercept a link into an earlier conversation.
    var lookupID: String {
        guard let predecessor, !item.hasPrefix("sh~") else { return item }
        return "sh~" + predecessor + "~" + item
    }

    func matches(_ candidate: Item, in channel: String) -> Bool {
        if candidate.id == lookupID { return true }
        if let predecessor, !candidate.id.hasPrefix("sh~" + predecessor + "~") { return false }
        if candidate.messageId == item { return true }
        if let seq = candidate.seq, item == "\(candidate.channel ?? channel)#\(seq)" { return true }
        if case .object(let message)? = candidate.tool?.msg {
            if message["head_id"] == .string(item) || message["headId"] == .string(item) { return true }
            if case .array(let ids) = message["ids"] { return ids.contains(.string(item)) }
        }
        return false
    }
}

extension Nav {
    var needsDefaultHome: Bool { current == nil && page == nil && keys.pendingLink == nil }

    /// The initial list and an external link can arrive in either order. Choosing
    /// the default column is passive, even if the user marked Home unread.
    func restoreDefaultHome(_ model: AppModel, replacing previous: String? = nil) {
        guard let home = model.homeSessionID, page == nil, current == nil || current == previous else { return }
        if let previous, current == previous,
           SwarmRouting.resolvedSession(previous, replacements: model.createdNew) == home {
            followRecycledCurrent(from: previous, to: home)
        } else if keys.pendingLink == nil {
            keys.pageLink = nil
            keys.messageTarget = nil
            openInMain(home)
        }
    }

    /// The pinned list can arrive before the directory of retired sessions.
    /// Share the in-flight directory request for unknown IDs. A newer navigation
    /// or a change of Hub always supersedes the pending destination.
    func prepareDestination(_ id: String? = nil, _ visit: @escaping @MainActor (Nav) -> Void) {
        keys.pendingLink = nil
        guard let model = appModel else { return visit(self) }
        let unknown = id.map { model.listed.peek($0) == nil && model.boardIDs[$0] == nil && resolvedSessionID($0) == $0 } ?? false
        let wiki = page == .memory ? keys.wikiHost : nil
        guard unknown || wiki != nil else { return visit(self) }
        let request = UUID()
        keys.pendingLink = request
        let generation = model.serverGeneration
        Task { [weak self] in
            if unknown { await Mentions.refresh(model) }
            guard let self, keys.pendingLink == request else { return }
            defer { if keys.pendingLink == request { keys.pendingLink = nil } }
            guard appModel === model, generation == model.serverGeneration else { return }
            // The editor owns its drafts. Check them immediately before replacing
            // the page, including when a link arrives during an unsaved edit.
            if let wiki {
                let saved = await wiki.flushPendingSaves()
                guard keys.pendingLink == request, page == .memory, keys.wikiHost === wiki,
                      generation == model.serverGeneration else { return }
                guard saved else {
                    keys.feedback.show("Resolve the unsaved Wiki edit before leaving.")
                    return
                }
            }
            visit(self)
        }
    }

    func target(from id: String, message: String?, query: String? = nil) -> MessageTarget? {
        guard let message else { return nil }
        let target = resolvedSessionID(id)
        let retired = target != id && appModel?.boardRetired[id] != nil
        return MessageTarget(session: target, item: message, query: query, predecessor: retired ? id : nil)
    }

    func follow(_ link: DeepLink, model: AppModel, settings: SettingsOpener) {
        keys.pendingLink = nil
        switch link {
        case .chat(let session, let message):
            prepareDestination(session) { nav in
                nav.open(session)
                nav.keys.messageTarget = nav.target(from: session, message: message)
            }
        case .agent(let name):
            prepareDestination(name) { nav in
                guard let session = model.sessionID(forAgentName: name) else {
                    nav.keys.feedback.show("Agent unavailable")
                    return
                }
                nav.open(session)
            }
        case .wiki, .wikiFile:
            openPage(.memory)
            if case .wikiFile = link { keys.pageLink = link }
        case .channels, .channel:
            prepareDestination { nav in
                nav.openPage(.channels)
                if case .channel = link { nav.keys.pageLink = link }
            }
        case .settings(let pane):
            model.requestedSettingsPane = pane.flatMap(SettingsPane.resolve(rawValue:))
            model.openSettings(settings)
        }
    }

    var detachablePane: WindowLaunch? {
        guard isRightPaneVisible, let active else { return nil }
        switch pane {
        case .member(let session): return WindowLaunch(session: session)
        case .file, .artifact: return WindowLaunch(session: active, pane: pane)
        default: return nil
        }
    }
}

struct WindowRoutes: ViewModifier {
    let launch: WindowLaunch?
    let nav: Nav
    @Environment(AppModel.self) private var model
    @Environment(\.openWindow) private var openWindow
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.settingsOpener) private var settings
    @State private var pending: DeepLink?
    @State private var launched = false

    func body(content: Content) -> some View {
        content
            .onAppear {
                nav.appModel = model
#if os(macOS)
                nav.keys.openWindow = { [openWindow] target in openWindow(id: MacWindows.mainWindowID, value: target) }
#else
                if Idiom.current == .pad && UIApplication.shared.supportsMultipleScenes {
                    nav.keys.openWindow = { [openWindow] target in openWindow(id: "main", value: target) }
                }
#endif
            }
#if os(iOS)
            .onChange(of: scenePhase, initial: true) { _, phase in
                NotificationManager.shared.setSceneActive(nav.sceneID, active: phase == .active)
            }
#endif
            .onOpenURL { url in
                guard let link = DeepLink(url, endpoints: model.endpoints) else { return }
                pending = link
                route()
            }
            .onChange(of: model.loadedOnce, initial: true) { _, _ in route() }
    }

    private func route() {
        nav.appModel = model
        if let pending {
            if case .settings = pending {
                // Network settings must remain reachable even when the Hub is down.
            } else if !model.loadedOnce { return }
            launched = true
            self.pending = nil
            nav.follow(pending, model: model, settings: settings)
            return
        }
        guard model.loadedOnce, !launched, let launch, launch.scope == API.serverScope else { return }
        launched = true
        launch.apply(to: nav, model: model)
    }
}

extension WindowLaunch {
    @MainActor
    func apply(to nav: Nav, model: AppModel) {
        // A blank window has no explicit destination. Detail already restores
        // Home when idle. A second selection here can cancel a link that is
        // still resolving a retired session as the first list arrives.
        if let page = page.flatMap(Page.init(rawValue:)) {
            nav.openPage(page)
        } else if let session {
            nav.prepareDestination(session) { nav in
                let target = nav.resolvedSessionID(session)
                if model.manualUnread.peek(target) == true { model.markRead(target, force: true) }
                nav.openInMain(target)
                nav.keys.messageTarget = nav.target(from: session, message: message, query: searchQuery)
                if let pane {
                    switch pane {
                    case .file(let ref): nav.openFile(ref, in: target)
                    case .artifact(let path, let owner): nav.openArtifact(path, in: owner ?? target)
                    default: break
                    }
                }
            }
        }
    }
}
