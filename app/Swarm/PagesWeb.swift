import AgentixCore
import SwiftUI
import WebKit

// The Wiki, Environment and Channels pages: a native header (title, segmented control, toolbar buttons,
// the channel menu) over a web page (`Web/pages.html`, `Web/channels.html`) that draws everything else. The page reads the runner through `api`
// messages this host answers with the app's own API client.

@Observable @MainActor
final class PageWebHost {
    let webView: WKWebView
    /// The title of the detail the page pushed (narrow windows), nil on the list.
    var detailTitle: String?
    @ObservationIgnored var api: (() -> API)?
    @ObservationIgnored var onTab: ((String) -> Void)?
    /// A message of the page's own (Channels: `channels`, `open`).
    @ObservationIgnored var onMessage: (([String: Any]) -> Void)?
    /// Agents' names and marks for a page that draws them (`AppModel.agentRef`; a page never makes a mark).
    @ObservationIgnored var onLooks: (([String]) async -> [String: Any])?
    /// More of the page's launch options (Channels: the channel it opens on).
    @ObservationIgnored var launchExtra: [String: String] = [:]
    /// How far the native toolbar reaches over the page, for a page that runs up under it.
    @ObservationIgnored private var top: CGFloat = 0
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var queue: [String] = []
    @ObservationIgnored private let page: String
    @ObservationIgnored private var tab: String
    @ObservationIgnored private var theme = "light"
    @ObservationIgnored private let handler = PageMessageProxy()

    init(page: String, tab: String = "tools", file: String = "pages.html") {
        self.page = page
        self.tab = tab
        let config = WKWebViewConfiguration()
        config.userContentController.add(handler, name: "page")
        webView = WKWebView(frame: .zero, configuration: config)
        BugReport.watch(webView, name: page)
        webView.semanticContentAttribute = .forceLeftToRight
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.semanticContentAttribute = .forceLeftToRight
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.showsVerticalScrollIndicator = false
        webView.scrollView.showsHorizontalScrollIndicator = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.automaticallyAdjustsScrollIndicatorInsets = false
        // Hidden until the page has painted, then it fades in (DESIGN.md "Page transitions").
        webView.alpha = 0
#if DEBUG
        webView.isInspectable = true
#endif
        handler.host = self
        if let dir = Bundle.main.url(forResource: "Web", withExtension: nil) {
            webView.loadFileURL(dir.appendingPathComponent(file), allowingReadAccessTo: dir)
        }
    }

    func setTheme(_ value: String) {
        guard value != theme else { return }
        theme = value
        run("Page.setTheme(\(Self.literal(value)))")
    }

    func setTab(_ value: String) {
        guard value != tab else { return }
        tab = value
        run("Page.setTab(\(Self.literal(value)))")
    }

    func command(_ name: String) { run("Page.command(\(Self.literal(name)))") }

    func select(_ name: String) { run("Page.select(\(Self.literal(name)))") }

    func setTop(_ value: CGFloat) {
        guard value != top else { return }
        top = value
        run("Page.setTop(\(Double(value)))")
    }

#if targetEnvironment(macCatalyst)
    /// The trackpad's pinch, which Catalyst keeps from the page: passed on as `Page.pinch(phase, scale,
    /// x, y)` (the Channels graph zooms with it, the user 2026-12-03).
    func passPinch() {
        let pinch = UIPinchGestureRecognizer(target: pinchTarget, action: #selector(PinchTarget.pinched(_:)))
        pinch.delegate = pinchTarget
        pinchTarget.host = self
        webView.addGestureRecognizer(pinch)
    }
    @ObservationIgnored private let pinchTarget = PinchTarget()

    fileprivate func pinched(_ g: UIPinchGestureRecognizer) {
        let phase: String
        switch g.state {
        case .began: phase = "began"
        case .changed: phase = "changed"
        default: phase = "ended"
        }
        let at = g.location(in: webView)
        run("Page.pinch(\(Self.literal(phase)), \(Double(g.scale)), \(Double(at.x)), \(Double(at.y)))")
    }
#endif

    func tearDown() {
        api = nil
        onTab = nil
        onMessage = nil
        onLooks = nil
        handler.host = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "page")
        webView.stopLoading()
    }

    private func run(_ js: String) {
        guard ready else { queue.append(js); return }
        webView.evaluateJavaScript(js)
    }

    private static func literal(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        return String(decoding: data, as: UTF8.self).dropFirst().dropLast().description
    }

    fileprivate func receive(_ body: [String: Any]) {
        switch body["op"] as? String {
        case "ready":
            let d = UserDefaults.standard
            var launch: [String: String] = [:]
            if let v = d.string(forKey: "memoryFile") { launch["file"] = v }
            if let v = d.string(forKey: "memoryDays") { launch["days"] = v }
            if let v = d.string(forKey: "plugin") { launch["plugin"] = v }
            launch.merge(launchExtra) { _, new in new }
            let opts: [String: Any] = ["page": page, "tab": tab, "theme": theme, "platform": isMac ? "mac" : "ios", "launch": launch, "top": Double(top)]
            let json = (try? JSONSerialization.data(withJSONObject: opts)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            ready = true
            webView.evaluateJavaScript("Page.init(\(json))")
            queue.forEach { webView.evaluateJavaScript($0) }
            queue.removeAll()
            let show: () -> Void = { [weak self] in
                guard let self, self.webView.alpha < 1 else { return }
                PageTransition.arrive(self.webView)
            }
            webView.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
                                        arguments: [:], in: nil, in: .page) { _ in show() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: show)
        case "api":
            guard let id = body["id"] as? Int, let path = body["path"] as? String else { return }
            request(id: id, method: body["method"] as? String ?? "GET", path: path, body: body["body"] as? [String: Any])
        case "detail":
            detailTitle = body["title"] as? String
        case "tab":
            if let t = body["tab"] as? String { tab = t; onTab?(t) }
        case "copy":
            if let t = body["text"] as? String { UIPasteboard.general.string = t }
        case "looks":
            guard let id = body["id"] as? Int else { return }
            let ids = body["ids"] as? [String] ?? []
            Task {
                let answer = await onLooks?(ids) ?? [:]
                let text = (try? JSONSerialization.data(withJSONObject: answer)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
                reply(id, 200, text)
            }
        default:
            onMessage?(body)
        }
    }

    private func request(id: Int, method: String, path: String, body: [String: Any]?) {
        guard let api = api?() else { reply(id, 503, "{\"error\":\"Not connected\"}"); return }
        Task {
            do {
                let text: String
                switch method {
                case "DELETE":
                    text = String(decoding: try await api.delete(path), as: UTF8.self)
                case "PUT":
                    text = String(decoding: try await api.put(path, body ?? [:]), as: UTF8.self)
                case "POST":
                    let data = try await api.post(path, body ?? [:], timeout: path.hasSuffix("/check") ? 120 : 60)
                    text = String(decoding: data, as: UTF8.self)
                default:
                    let data = try await api.data(path)
                    if body?["as"] as? String == "dataURL" {
                        let url = "data:image/png;base64," + data.base64EncodedString()
                        text = String(decoding: try JSONSerialization.data(withJSONObject: [url]), as: UTF8.self)
                            .dropFirst().dropLast().description
                    } else {
                        text = String(decoding: data, as: UTF8.self)
                    }
                }
                reply(id, 200, text)
            } catch APIError.status(let code, let message) {
                reply(id, code, Self.errorJSON(message))
            } catch {
                reply(id, 599, Self.errorJSON(error.localizedDescription))
            }
        }
    }

    private static func errorJSON(_ message: String) -> String {
        (try? JSONSerialization.data(withJSONObject: ["error": message])).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    }

    private func reply(_ id: Int, _ status: Int, _ text: String) {
        webView.callAsyncJavaScript("Page.reply(id, status, text)", arguments: ["id": id, "status": status, "text": text],
                                    in: nil, in: .page, completionHandler: nil)
    }
}

/// Holds the host weakly: the content controller keeps its message handlers alive.
#if targetEnvironment(macCatalyst)
private final class PinchTarget: NSObject, UIGestureRecognizerDelegate {
    weak var host: PageWebHost?
    @objc func pinched(_ g: UIPinchGestureRecognizer) { MainActor.assumeIsolated { host?.pinched(g) } }
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
#endif

private final class PageMessageProxy: NSObject, WKScriptMessageHandler {
    weak var host: PageWebHost?

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        MainActor.assumeIsolated { host?.receive(body) }
    }
}

struct PageWebView: UIViewRepresentable {
    let host: PageWebHost

    func makeUIView(context: Context) -> WKWebView { host.webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// What the pages' web content paints under the header, so the bar and the page meet without a seam.
extension Color {
    static let pageList = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 0.118, alpha: 1) : .white })
    static let pageGroup = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .black : UIColor(red: 0.949, green: 0.949, blue: 0.969, alpha: 1) })
    /// The Environment page's canvas under its tiles and lists (`--t-canvas` in pages.css).
    static let toolsCanvas = Color(uiColor: UIColor {
        let dark = $0.userInterfaceStyle == .dark
        if isMac { return dark ? UIColor(red: 0.118, green: 0.118, blue: 0.118, alpha: 1) : UIColor(red: 0.961, green: 0.961, blue: 0.969, alpha: 1) }
        return dark ? .black : UIColor(red: 0.949, green: 0.949, blue: 0.969, alpha: 1)
    })
}

/// A page's title, and on iPhone the button that brings out the chat list, or Back from a detail.
struct PageChrome: ViewModifier {
    @Environment(Nav.self) private var nav
    let title: String
    var back: (() -> Void)?

    func body(content: Content) -> some View {
        content
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden(back != nil)
            .toolbar {
                if let back {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(action: back) { RoundIcon(symbol: "chevron.left") }
                            .buttonBorderShape(.circle)
                            .accessibilityLabel("Back")
                    }
                } else if nav.hasDrawer {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { nav.toggle() } label: { RoundIcon(glyph: .chats) }
                            .buttonBorderShape(.circle)
                            .accessibilityLabel("Chats")
                    }
                }
            }
    }
}

/// Wiki (the page was called Memory until 2026-12-04): a day strip of what was added and changed, the
/// memory files as a tree, and the content of what is picked, each entry with the day it was added.
/// The three instruction files (Agentix ~/AGENTS.md, Gemini ~/.gemini/AGENTS.md, Claude
/// ~/.claude/CLAUDE.md) are items in the tree under Changes.
struct MemoryView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var host: PageWebHost?

    var body: some View {
        let compact = sizeClass == .compact
        let pushed = host?.detailTitle != nil
        Group {
            if let host {
                PageWebView(host: host)
            } else {
                Color.clear
            }
        }
            .background(compact ? Color.pageGroup : Color.pageList)
            .modifier(PageChrome(title: host?.detailTitle ?? "Wiki", back: pushed ? { host?.command("back") } : nil))
            .toolbar {
                if !pushed {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Button("Search Wiki", systemImage: "magnifyingglass") { host?.command("search") }
                        Button("New File", systemImage: "plus") { host?.command("new") }
                    }
                }
            }
            .onAppear {
                let h = host ?? PageWebHost(page: "memory", tab: "")
                host = h
                h.api = { [model] in model.api }
                h.setTheme(colorScheme == .dark ? "dark" : "light")
            }
            .onDisappear {
                host?.tearDown()
                host = nil
            }
            .onChange(of: colorScheme) { _, c in host?.setTheme(c == .dark ? "dark" : "light") }
    }
}

/// Runtime: how the agents' machines are doing, one section per concern. Usage: the accounts' quota and each agent's share of the metered cost. Plugins: one
/// table by calls with the week's calls, failures and checks. Processes: memory, load and disk, and what holds the
/// memory by kind. Settings: swarmd's `environment` config with the repositories and plugin switches, which change
/// rarely and so sit last.
struct EnvironmentView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var sizeClass
    @AppStorage("environmentTab") private var tab = "usage"
    @State private var host: PageWebHost?

    private var sections: some View {
        Picker("Section", selection: $tab) {
            Text("Usage").tag("usage")
            Text("Plugins").tag("plugins")
            Text("Processes").tag("processes")
            Text("Settings").tag("settings")
        }
        .pickerStyle(.segmented)
    }

#if targetEnvironment(macCatalyst)
    /// Mac Catalyst drops `.principal` toolbar items inside `NavigationSplitView`'s detail column,
    /// so place the segmented control centred in the titlebar row (like `ChatHeader`) and route
    /// clicks in the titlebar band through `MacTitlebarHitRouter`.
    private var macHeader: some View {
        sections
            .fixedSize()
            .macTitlebarInteractive()
            .frame(height: ChatHeader.height)
            .padding(.horizontal, ChatHeader.sideInset)
            .padding(.top, -ChatHeader.lift)
            .frame(maxWidth: .infinity)
    }
#endif

    var body: some View {
        let pushed = host?.detailTitle != nil
        // The phone keeps its title and puts the sections under it, as Settings-style pages do; wider
        // windows carry them in the title bar.
        let compact = sizeClass == .compact
        Group {
            if let host {
                // The tiles and lists scroll on under the home indicator, as a native list does.
                PageWebView(host: host).ignoresSafeArea(.container, edges: .bottom)
            } else {
                Color.clear
            }
        }
            .safeAreaInset(edge: .top, spacing: 0) {
                if compact && !pushed {
                    sections.padding(.horizontal, 16).padding(.bottom, 10)
                }
            }
#if targetEnvironment(macCatalyst)
            .overlay(alignment: .top) {
                if !compact && !pushed {
                    macHeader
                }
            }
#endif
            .background(Color.toolsCanvas)
            .modifier(PageChrome(title: host?.detailTitle ?? "Runtime", back: pushed ? { host?.command("back") } : nil))
#if targetEnvironment(macCatalyst)
            .toolbar(removing: (!compact && !pushed) ? .title : nil)
#endif
            .toolbar {
                if !pushed {
#if !targetEnvironment(macCatalyst)
                    if !compact {
                        ToolbarItem(placement: .principal) { sections.fixedSize() }
                    }
#endif
                    ToolbarItemGroup(placement: .primaryAction) {
                        if tab == "plugins" {
                            Button("Search Plugins", systemImage: "magnifyingglass") { host?.command("search") }
                            Button("Run All Checks", systemImage: "arrow.clockwise") { host?.command("checkAll") }
                        } else if tab == "settings" {
                            Button("Add Repository", systemImage: "plus") { host?.command("new") }
                        } else {
                            Button("Refresh", systemImage: "arrow.clockwise") { host?.command("refresh") }
                        }
                    }
                }
            }
            .onAppear {
                if let v = UserDefaults.standard.string(forKey: "envTab") { tab = v }
                if tab == "repos" { tab = "settings" }  // Repositories moved into Settings
                let h = host ?? PageWebHost(page: "plugins", tab: tab)
                host = h
                h.api = { [model] in model.api }
                h.setTheme(colorScheme == .dark ? "dark" : "light")
            }
            .onDisappear {
                host?.tearDown()
                host = nil
            }
            .onChange(of: tab) { _, t in host?.setTab(t) }
            .onChange(of: colorScheme) { _, c in host?.setTheme(c == .dark ? "dark" : "light") }
    }
}

/// A channel as the Channels page lists it for the menu.
struct ChannelRow: Hashable {
    var name: String
    var posts: Int
    var last: Date
}

/// Channels: every agent as one force-directed graph and the picked channel's posts as a timeline
/// (`Web/channels.html`). The channel is picked from a native menu, All Channels ("") first; wide
/// windows run the page up under the toolbar, so its graph card reaches the top (DESIGN.md "Dividers").
/// Mac Catalyst drops toolbar items here, so on the Mac the menu is the header capsule laid over the
/// titlebar, as a chat's header is (build 386 had no way to change the channel on the Mac).
struct ChannelsView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var sizeClass
    @AppStorage("channel") private var channel = ""
    @State private var host: PageWebHost?
    @State private var channels: [ChannelRow] = []


    private var title: String { channel.isEmpty ? "All Channels" : "# " + channel }

    @ViewBuilder private var menuItems: some View {
        Picker("Channel", selection: pick) {
            Text("All Channels").tag("")
        }
        .pickerStyle(.inline)
        // The page's list: the channels with posts in the days it shows, the busiest first.
        Picker("Channel", selection: pick) {
            ForEach(channels, id: \.name) { Text("# " + $0.name).tag($0.name) }
        }
        .pickerStyle(.inline)
    }

    private var menu: some View {
        Menu {
            menuItems
        } label: {
            HStack(spacing: 4) {
                Text(title).font(.headline).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
        }
        .accessibilityLabel("Channel")
    }

    private var pick: Binding<String> {
        Binding(get: { channel }, set: { name in
            channel = name
            host?.select(name)
        })
    }

    var body: some View {
        let wide = sizeClass != .compact
        GeometryReader { geo in
            Group {
                if let host {
                    PageWebView(host: host)
                } else {
                    Color.clear
                }
            }
            .background(Color.paper)
            .ignoresSafeArea(.container, edges: wide ? .top : [])
            .onChange(of: host != nil, initial: true) { _, _ in host?.setTop(wide ? geo.safeAreaInsets.top : 0) }
            .onChange(of: geo.safeAreaInsets.top) { _, t in host?.setTop(wide ? t : 0) }
            .onChange(of: wide) { _, w in host?.setTop(w ? geo.safeAreaInsets.top : 0) }
        }
        .background(Color.paper)
        .modifier(PageChrome(title: "Channels"))
        .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
        .toolbar {
            // Wide windows pick the channel from the page's own list (top left); the iPhone has no
            // room for it and picks from this menu. Mac Catalyst drops `.principal` items.
#if !targetEnvironment(macCatalyst)
            if !wide { ToolbarItem(placement: .principal) { menu } }
#endif
        }
        .onAppear {
            let h = host ?? PageWebHost(page: "channels", file: "channels.html")
            // No band under the toolbar: the card runs up under it (DESIGN.md "Dividers").
            h.webView.scrollView.topEdgeEffect.isHidden = true
#if targetEnvironment(macCatalyst)
            h.passPinch()
#endif
            host = h
            h.api = { [model] in model.api }
            if !channel.isEmpty { h.launchExtra = ["channel": channel] }
            h.onLooks = { [model] ids in
                await Mentions.refresh(model)
                var out: [String: Any] = [:]
                for id in ids {
                    let ref = model.agentRef(id)
                    var row: [String: Any] = ["name": ref.name, "shape": ref.look.shape,
                                              "color": ref.look.hex, "known": ref.known]
                    if ref.look.hollow { row["hollow"] = true }
                    if let c = ref.conversation { row["conversation"] = c }
                    out[id] = row
                }
                return out
            }
            h.onMessage = { [nav] body in
                switch body["op"] as? String {
                case "channels":
                    let list = (body["list"] as? [[String: Any]] ?? []).compactMap { c -> ChannelRow? in
                        guard let name = c["name"] as? String else { return nil }
                        let last = (c["last"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) } ?? .distantPast
                        return ChannelRow(name: name, posts: c["posts"] as? Int ?? 0, last: last)
                    }
                    if list != channels { channels = list }
                    if let s = body["selected"] as? String, s != channel { channel = s }
                case "open":
                    if let c = body["conversation"] as? String { nav.open(c) }
                default:
                    break
                }
            }
            h.setTheme(colorScheme == .dark ? "dark" : "light")
        }
        .onDisappear {
            host?.tearDown()
            host = nil
        }
        .onChange(of: colorScheme) { _, c in host?.setTheme(c == .dark ? "dark" : "light") }
    }
}
