import AgentixCore
import PhotosUI
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import UniformTypeIdentifiers

/// Where the app opens: native top bar plus the shared WebView hosting the new-conversation surface.
struct HomeView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let host: ChatWebHost
    let open: (String) -> Void

    @State private var error: String?
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var photos: [PhotosPickerItem] = []
    @State private var previewImages: PreviewRequest?
    @State private var hostOwnerID = UUID()

    private var active: [SessionSummary] {
        model.sessions.filter { s in
            let state = model.agentState(s.id)
            return state?.isBusy == true || state == .asking
        }.prefix(4).map { $0 }
    }

    private var syncToken: Int {
        var h = Hasher()
        h.combine(model.newMode)
        h.combine(model.newModel)
        h.combine(model.newAuto)
        h.combine(model.pickerUsage)
        h.combine(model.meta?.model)
        h.combine(model.meta?.models)
        h.combine(model.meta?.engines)
        h.combine(model.meta?.claudeEngines)
        h.combine(model.meta?.agyEngines)
        h.combine(model.meta?.codexEngines)
        h.combine(active)
        h.combine(error)
        h.combine(model.connected)
        h.combine(model.connectionTrouble)
        h.combine(model.lastError)
        return h.finalize()
    }

    var body: some View {
        let _ = Perf.count("body.HomeView")
        ChatWebView(host: host)
            .ignoresSafeArea(.container, edges: [.top, .bottom])
            .ignoresSafeArea(.keyboard, edges: .bottom)
            .background(Color.paper.ignoresSafeArea())
            .inlineNavigationTitle()
            .photosPicker(isPresented: $showPhotos, selection: $photos, maxSelectionCount: ImagePrep.maxAttachments, matching: .images)
            .onChange(of: photos) { _, items in
                guard !items.isEmpty else { return }
                photos = []
                Task { await stagePhotos(items) }
            }
            .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                if case .success(let urls) = result {
                    Task { await stageFiles(urls) }
                }
            }
            .sheet(item: $previewImages) { req in
                MediaPreviewSheet(urls: req.urls, initialIndex: req.index)
                    .environment(model)
                    .sheetSize()
            }
            .onChange(of: nav.keys.signal) { _, signal in
                guard let signal, nav.current == nil else { return }
                switch signal.value {
                case .focus: host.sendCommand("focus")
                case .attach: showFiles = true
                case .queue: host.sendCommand("submitSteer")
                case .voice: host.sendCommand("toggleVoice")
                default: break
                }
            }
            .onAppear {
                host.topInset = 0
                host.claimOwner(hostOwnerID)
                bindHost()
                pushHome()
                Task { await model.refreshPickerUsage() }
                nav.syncPaneHostVisibility()
                // New Chat, and Home itself wherever typing needs no on-screen keyboard (launch, the
                // last chat closed): the cursor waits in the composer, as when a chat opens.
                let keyboard = HardwareKeyboard.isConnected && UserDefaults.standard.string(forKey: "cycle") == nil
                if nav.keys.focusHome || keyboard || UserDefaults.standard.bool(forKey: "focus") {
                    nav.keys.focusHome = false
                    host.sendCommand("focus")
                }
                if let menu = UserDefaults.standard.string(forKey: "menu") {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { host.sendCommand("openMenu", payload: menu) }
                }
            }
            .onChange(of: syncToken) { _, _ in
                if nav.current == nil { pushHome() }
            }
            .onDisappear {
                host.suspendVoiceInput()
                host.releaseOwner(hostOwnerID, hide: false)
            }
            .toolbar {
                if nav.hasDrawer {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { nav.toggle() } label: { RoundIcon(glyph: .chats) }
                            .buttonBorderShape(.circle)
                            .accessibilityLabel("Chats")
                    }
                }
            }
    }

    private func bindHost() {
        host.apiProvider = { [model] in model.api }
        host.mentionProvider = Mentions.provider(model)
        host.composer?.agentRows = { [model] session, query in await Mentions.rows(session: session, query: query, model: model) }
        host.onAction = { action in
            handleWebAction(action)
        }
        host.onReloadReady = {
            if nav.current == nil { pushHome() }
        }
        host.onInteraction = { [nav] in
            nav.keys.paneFocused = false
        }
    }

    private func pushHome() {
        let shownError = error ?? (!model.connected && model.connectionTrouble ? model.lastError : nil)
        host.setHome(
            mode: model.newMode,
            model: model.newModel ?? model.newDefaultModel,
            models: model.newModels,
            engines: engines,
            chip: model.chip(model.homeSelection, models: model.newModels),
            active: active,
            sending: false,
            error: shownError,
            draft: model.drafts[""] ?? ""
        )
    }

    /// Every account of both engines, each with the model chosen for it. The first Antigravity account
    /// keeps the mode "chat", the name the composer has always used for it.
    private var engines: [HomeEngine] {
        let meta = model.meta
        let current = model.newMode
        var list: [HomeEngine] = []
        let agy = (meta?.resolvedAgyEngines ?? []).filter { !$0.models.isEmpty }
        if agy.isEmpty {
            list.append(HomeEngine(mode: "chat", name: "Antigravity", models: meta?.models ?? [],
                                   model: current == "chat" ? (model.newModel ?? meta?.model) : meta?.model))
        } else {
            for (i, eng) in agy.enumerated() {
                let mode = i == 0 ? "chat" : eng.id
                list.append(HomeEngine(mode: mode, name: eng.name, models: eng.models,
                                       model: current == mode ? (model.newModel ?? eng.model) : eng.model))
            }
        }
        for eng in (meta?.resolvedClaudeEngines ?? []) where !eng.models.isEmpty {
            list.append(HomeEngine(mode: eng.id, name: eng.name, models: eng.models,
                                   model: current == eng.id ? (model.newModel ?? eng.model) : eng.model))
        }
        for eng in (meta?.resolvedCodexEngines ?? []) where !eng.models.isEmpty {
            list.append(HomeEngine(mode: eng.id, name: eng.name, models: eng.models,
                                   model: current == eng.id ? (model.newModel ?? eng.model) : eng.model))
        }
        return list
    }

    private func handleWebAction(_ action: WebAction) {
        switch action {
        case .createSession(let mode, let modelChoice, let rawText, let incoming):
            model.newMode = mode
            if let m = modelChoice, !m.isEmpty { model.newModel = m }
            start(rawText: rawText, incoming: incoming)

        case .send(let rawText, _, let incoming):
            start(rawText: rawText, incoming: incoming)

        case .setModel(let m):
            if !m.isEmpty { model.newModel = m }

        case .setMode(let mode):
            model.newMode = mode

        case .openSession(let sid):
            if !sid.isEmpty { open(sid) }

        case .pickPhotos:
            showPhotos = true

        case .pickFiles:
            showFiles = true

        case .previewImage(let urls, let index):
            previewImages = PreviewRequest(urls: urls, index: index)

        case .draftChanged(_, let text):
            model.drafts[""] = text

        case .copyText(let text):
            Pasteboard.string = text

        case .openLink(let url):
            PlatformApp.open(url)

        case .openModelPicker(let rect):
            ModelPickerPresenter.present(from: host.webView, rect: rect, model: model, target: .home)

        default:
            break
        }
    }

    /// The new conversation opens at once with the message as "Sending"; the runner makes it in the
    /// background (`AppModel.startNew`).
    private func start(rawText: String, incoming: [IncomingAttachment]) {
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = incoming.compactMap { $0.resolve() }
        guard !text.isEmpty || !files.isEmpty else { return }
        error = nil
        let id = model.startNew(text: text, attachments: files)
        model.drafts[""] = ""
        host.sendCommand("clearDraft")
        open(id)
    }

    private func stagePhotos(_ items: [PhotosPickerItem]) async {
        let attachments = await ImagePrep.photos(items)
        guard nav.current == nil else { return }
        host.stage(attachments)
    }

    private func stageFiles(_ urls: [URL]) async {
        let attachments = await ImagePrep.files(urls)
        guard nav.current == nil else { return }
        host.stage(attachments)
    }
}
