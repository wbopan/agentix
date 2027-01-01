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
    let request = UUID()

    func matches(_ candidate: Item, in channel: String) -> Bool {
        if candidate.id == item || candidate.messageId == item { return true }
        if let seq = candidate.seq, item == "\(candidate.channel ?? channel)#\(seq)" { return true }
        if case .object(let message)? = candidate.tool?.msg {
            if message["head_id"] == .string(item) || message["headId"] == .string(item) { return true }
            if case .array(let ids) = message["ids"] { return ids.contains(.string(item)) }
        }
        return false
    }
}

extension Nav {
    func openResult(_ id: String, message: String?) {
        open(id)
        keys.messageTarget = message.map { MessageTarget(session: resolvedSessionID(id), item: $0) }
    }

    func follow(_ link: DeepLink, model: AppModel, settings: SettingsOpener) {
        switch link {
        case .chat(let session, let message):
            openResult(session, message: message)
        case .agent(let name):
            guard let session = model.sessionID(forAgentName: name) else {
                keys.feedback.show("Agent unavailable")
                return
            }
            open(session)
        case .wiki: openPage(.memory)
        case .channels: openPage(.channels)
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
        if let page = launch.page.flatMap(Page.init(rawValue:)) {
            nav.openPage(page)
        } else if let session = launch.session {
            let target = nav.resolvedSessionID(session)
            if model.manualUnread.peek(target) == true { model.markRead(target, force: true) }
            nav.openInMain(target)
            if let item = launch.message {
                nav.keys.messageTarget = MessageTarget(session: target, item: item, query: launch.searchQuery)
            }
            if let pane = launch.pane {
                switch pane {
                case .file(let ref): nav.openFile(ref, in: target)
                case .artifact(let path, let owner): nav.openArtifact(path, in: owner ?? target)
                default: break
                }
            }
        } else {
            nav.openEverything(model)
        }
    }
}
