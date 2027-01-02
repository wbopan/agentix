import AgentixCore
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#endif

// The Wiki and Channels pages: a native header (title, toolbar buttons, channel menu) over a
// rendering-focused web surface (`Web/pages.html` for Wiki Markdown editing and `Web/channels.html`
// for the interactive SVG sequence diagram and graph). Pure control panels (Runtime) live in native
// SwiftUI (`Swarm/Runtime/`).

private final class QuietPageWebView: WKWebView {
#if os(macOS)
    @objc var allowsWritingToolsAffordance: Bool { false }
    var onWindowActiveChange: ((Bool) -> Void)?
    private nonisolated(unsafe) var windowActiveObservers: [NSObjectProtocol] = []

    deinit {
        for observer in windowActiveObservers { NotificationCenter.default.removeObserver(observer) }
    }

    func clearWindowActiveObservers() {
        for observer in windowActiveObservers { NotificationCenter.default.removeObserver(observer) }
        windowActiveObservers.removeAll()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        clearWindowActiveObservers()
        guard let window else { return }
        let center = NotificationCenter.default
        let winNames: [Notification.Name] = [
            NSWindow.didBecomeMainNotification,
            NSWindow.didResignMainNotification,
            NSWindow.didBecomeKeyNotification,
            NSWindow.didResignKeyNotification,
        ]
        let appNames: [Notification.Name] = [
            NSApplication.didBecomeActiveNotification,
            NSApplication.didResignActiveNotification,
        ]
        windowActiveObservers = winNames.map { name in
            center.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.syncWindowActive() }
            }
        } + appNames.map { name in
            center.addObserver(forName: name, object: NSApp, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.syncWindowActive() }
            }
        }
        syncWindowActive()
    }

    private func syncWindowActive() {
        guard let window else { return }
        let active = NSApp.isActive && (window.isMainWindow || window.isKeyWindow)
        onWindowActiveChange?(active)
    }
#endif
}

@Observable @MainActor
final class PageWebHost {
    let webView: WKWebView
    /// The title of the detail the page pushed (narrow windows), nil on the list.
    var detailTitle: String?
    @ObservationIgnored var api: (() -> API)?
    /// A message of the page's own (Channels: `channels`, `open`).
    @ObservationIgnored var onMessage: (([String: Any]) -> Void)?
    /// Agents' names and marks for a page that draws them (`AppModel.agentRef`; a page never makes a mark).
    @ObservationIgnored var onLooks: (([String]) async -> [String: Any])?
    /// More of the page's launch options (Channels: the channel it opens on).
    @ObservationIgnored var launchExtra: [String: String] = [:]
    /// How far the native toolbar reaches over the page, for a page that runs up under it.
    @ObservationIgnored private var top: CGFloat = 0
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var postIDs = ChannelPostIDs()
    @ObservationIgnored private var queue: [String] = []
    @ObservationIgnored private let page: String
    @ObservationIgnored private var tab: String
    @ObservationIgnored private var theme = "light"
    @ObservationIgnored private var windowActive = true
    @ObservationIgnored private let handler = PageMessageProxy()

    init(page: String, tab: String = "", file: String = "pages.html") {
        self.page = page
        self.tab = tab
        let config = WKWebViewConfiguration()
        config.writingToolsBehavior = .none
        ChatWebHost.enableSystemAppearance(config.preferences)
        config.userContentController.add(handler, name: "page")
        let quiet = QuietPageWebView(frame: .zero, configuration: config)
        webView = quiet
        BugReport.watch(webView, name: page)
#if os(macOS)
        webView.wantsLayer = true
        quiet.onWindowActiveChange = { [weak self] active in
            self?.setWindowActive(active)
        }
#else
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
        IOSWebScrollProbeRegistry.install(on: webView, handlerName: "page", keyField: "op")
#endif
#if os(iOS)
        // Hidden until the page has painted, then it fades in (DESIGN.md "Page transitions").
        // On macOS, setting WKWebView.alphaValue = 0 triggers AppKit's occlusion tracker and
        // suspends requestAnimationFrame for >1.2 s, so macOS keeps alphaValue at 1.
        webView.alpha = 0
#endif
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

    func setWindowActive(_ active: Bool) {
        guard active != windowActive else { return }
        windowActive = active
        run("Page.setWindowActive && Page.setWindowActive(\(active ? "true" : "false"))")
    }

    func command(_ name: String) { run("Page.command(\(Self.literal(name)))") }

    func select(_ name: String) {
        run("document.getElementById('timeline')?.agentixPostReveal?.abort(); Page.select(\(Self.literal(name)))")
    }

    func setTop(_ value: CGFloat) {
        guard value != top else { return }
        top = value
        run("Page.setTop(\(Double(value)))")
    }

#if os(macOS)
    /// The trackpad's pinch, passed on as `Page.pinch(phase, scale, x, y)` (the Channels graph zooms
    /// with it, the user 2026-12-03). The point is in the page's coordinates (top left origin).
    func passPinch() {
        let pinch = NSMagnificationGestureRecognizer(target: pinchTarget, action: #selector(PinchTarget.pinched(_:)))
        pinchTarget.host = self
        webView.addGestureRecognizer(pinch)
    }
    @ObservationIgnored private let pinchTarget = PinchTarget()

    fileprivate func pinched(_ g: NSMagnificationGestureRecognizer) {
        let phase: String
        switch g.state {
        case .began: phase = "began"
        case .changed: phase = "changed"
        default: phase = "ended"
        }
        var at = g.location(in: webView)
        if !webView.isFlipped { at.y = webView.bounds.height - at.y }
        run("Page.pinch(\(Self.literal(phase)), \(Double(1 + g.magnification)), \(Double(at.x)), \(Double(at.y)))")
    }
#endif

    func tearDown() {
        api = nil
        onMessage = nil
        onLooks = nil
        handler.host = nil
#if os(macOS)
        if let quiet = webView as? QuietPageWebView {
            quiet.onWindowActiveChange = nil
            quiet.clearWindowActiveObservers()
        }
#endif
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "page")
        webView.stopLoading()
    }

    /// The editor vetoes a close for empty, conflicting or unsaved drafts.
    func flushPendingSaves() async -> Bool {
        guard ready else { return true }
        return await withCheckedContinuation { done in
            webView.callAsyncJavaScript(
                "return (await window.Page.flushPendingSaves()).ok === true",
                arguments: [:], in: nil, in: .page
            ) { result in
                done.resume(returning: (try? result.get()) as? Bool == true)
            }
        }
    }

    private func run(_ js: String) {
        guard ready else { queue.append(js); return }
        webView.evaluateJavaScript(js)
    }

    private static func literal(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        return String(decoding: data, as: UTF8.self).dropFirst().dropLast().description
    }

    private func startPage() {
        let d = UserDefaults.standard
        var launch: [String: String] = [:]
        if let v = d.string(forKey: "memoryFile") { launch["file"] = v }
        if let v = d.string(forKey: "memoryDays") { launch["days"] = v }
        launch.merge(launchExtra) { _, new in new }
        let opts: [String: Any] = ["page": page, "tab": tab, "theme": theme, "platform": isMac ? "mac" : "ios", "lang": AppLanguage.current, "windowActive": windowActive, "launch": launch, "top": Double(top)]
        let json = (try? JSONSerialization.data(withJSONObject: opts)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        webView.evaluateJavaScript("Page.init(\(json))")
    }

    func openWikiFile(_ path: String) async -> Bool {
        // Reuse the page's launch contract on a warm link. A conflicting editor
        // must be left intact until its owner has resolved the pending changes.
        if ready, !(await flushPendingSaves()) { return false }
        guard !Task.isCancelled else { return false }
        launchExtra["file"] = path
        if ready { startPage() }
        return true
    }

    /// Use the timeline's own scrolling and selection so the diagram stays in
    /// sync. Scrolling to the top requests older pages. A different selection
    /// cancels this task and navigating away tears down the page.
    func revealPost(_ number: Int, in channel: String) async -> Bool {
        let deadline = ContinuousClock.now + .seconds(8)
        let request = UUID().uuidString
        while !Task.isCancelled, ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, ready, postIDs.channel == channel, !postIDs.rows.isEmpty else { continue }
            let seq = postIDs.rows[number]
            if seq == nil, let first = postIDs.rows.keys.min(), first <= number { return false }
            let result: String = await withCheckedContinuation { done in
                webView.callAsyncJavaScript("""
                    const timeline = document.getElementById('timeline');
                    const posts = document.getElementById('posts');
                    if (!timeline || !posts || posts.style.opacity || !timeline.clientHeight) return '';
                    if (timeline.agentixPostReveal?.id !== request) {
                        timeline.agentixPostReveal?.abort();
                        const move = timeline.agentixPostReveal = new AbortController();
                        move.id = request;
                        for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown', 'focusin']) {
                            document.addEventListener(name, () => move.abort(), { capture: true, signal: move.signal });
                        }
                    }
                    const move = timeline.agentixPostReveal;
                    if (move.signal.aborted) return 'cancelled';
                    if (!seq) {
                        // Initial rendering can still be following the newest post.
                        if (timeline.scrollTop > 0) timeline.scrollTop = 0;
                        return '';
                    }
                    const row = posts.querySelector('article.post[data-seq="' + seq + '"]');
                    if (!row) return '';
                    // WebKit replaces estimated post heights even after a few seconds.
                    // Keep the post aligned until input, allowing free scrolling past it.
                    const height = timeline.clientHeight;
                    row.style.contentVisibility = 'visible';
                    const fraction = row.offsetTop / Math.max(1, timeline.scrollHeight);
                    // Follow the reading line used by channels/sync.ts.
                    const margin = 20 + (height - 60) * fraction - row.offsetHeight / 2;
                    row.style.scrollMarginTop = Math.max(0, Math.min(height - row.offsetHeight, margin)) + 'px';
                    row.style.scrollSnapAlign = 'start';
                    timeline.style.scrollSnapType = 'y mandatory';
                    move.signal.onabort = () => {
                        timeline.style.removeProperty('scroll-snap-type');
                        row.style.removeProperty('scroll-snap-align');
                        row.style.removeProperty('scroll-margin-top');
                        row.style.removeProperty('content-visibility');
                        move.signal.onabort = null;
                    };
                    const align = () => row.scrollIntoView({ block: 'start', behavior: 'instant' });
                    align();
                    await new Promise(resolve => setTimeout(resolve, 320));
                    if (move.signal.aborted) return 'cancelled';
                    if (!row.isConnected) {
                        move.abort();
                        delete timeline.agentixPostReveal;
                        return '';
                    }
                    // The page can still follow the newest post for its first frames.
                    align();
                    row.click();
                    timeline.style.scrollSnapType = 'y proximity';
                    return 'found';
                    """, arguments: ["seq": seq.map(String.init) ?? "", "request": request], in: nil, in: .page) { response in
                    done.resume(returning: (try? response.get()) as? String ?? "")
                }
            }
            if result == "found" || result == "cancelled" { return true }
        }
        return false
    }

    fileprivate func receive(_ body: [String: Any]) {
        switch body["op"] as? String {
        case "ready":
            ready = true
            startPage()
            queue.forEach { webView.evaluateJavaScript($0) }
            queue.removeAll()
#if os(iOS)
            let show: () -> Void = { [weak self] in
                guard let self, self.webView.alpha < 1 else { return }
                PageTransition.arrive(self.webView)
            }
            webView.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
                                        arguments: [:], in: nil, in: .page) { _ in show() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: show)
#endif
        case "api":
            guard let id = body["id"] as? Int, let path = body["path"] as? String else { return }
            request(id: id, method: body["method"] as? String ?? "GET", path: path, body: body["body"] as? [String: Any])
        case "detail":
            detailTitle = body["title"] as? String
        case "tab":
            if let t = body["tab"] as? String { tab = t }
        case "copy":
            if let t = body["text"] as? String {
                Pasteboard.string = t
                Haptics.copied()
            }
        case "hscrollProbe":
#if os(iOS)
            IOSWebScrollProbeRegistry.update(from: body, for: webView)
#endif
        case "looks":
            guard let id = body["id"] as? Int else { return }
            let ids = body["ids"] as? [String] ?? []
            Task {
                let answer = await onLooks?(ids) ?? [:]
                let text = (try? JSONSerialization.data(withJSONObject: answer)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
                reply(id, 200, text)
            }
        case "channels":
            postIDs.select(body["selected"] as? String ?? "")
            onMessage?(body)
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
                    if page == "channels", path.hasPrefix("/api/posts?"), !postIDs.channel.isEmpty,
                       let rows = try? await API.decode([ChannelPostIDs.Row].self, from: data) {
                        postIDs.include(rows)
                    }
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
#if os(macOS)
@MainActor
private final class PinchTarget: NSObject {
    weak var host: PageWebHost?
    @objc func pinched(_ g: NSMagnificationGestureRecognizer) { host?.pinched(g) }
}
#endif

private final class PageMessageProxy: NSObject, WKScriptMessageHandler {
    weak var host: PageWebHost?

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        MainActor.assumeIsolated { host?.receive(body) }
    }
}

#if os(macOS)
struct PageWebView: NSViewRepresentable {
    let host: PageWebHost

    func makeNSView(context: Context) -> WKWebView { host.webView }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
#else
struct PageWebView: UIViewRepresentable {
    let host: PageWebHost

    func makeUIView(context: Context) -> WKWebView { host.webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
#endif

/// What the pages' web content paints under the header, so the bar and the page meet without a seam.
extension Color {
    static let pageList = Color(platform: .dynamic(light: .white, dark: PlatformColor(white: 0.118, alpha: 1)))
    static let pageGroup = Color(platform: .dynamic(light: PlatformColor(red: 0.949, green: 0.949, blue: 0.969, alpha: 1), dark: .black))
    /// The Environment page's canvas under its tiles and lists (`--t-canvas` in pages.css).
#if os(macOS)
    static let toolsCanvas = Color(platform: .dynamic(light: PlatformColor(red: 0.961, green: 0.961, blue: 0.969, alpha: 1),
                                                      dark: PlatformColor(red: 0.118, green: 0.118, blue: 0.118, alpha: 1)))
#else
    static let toolsCanvas = Color(platform: .dynamic(light: PlatformColor(red: 0.949, green: 0.949, blue: 0.969, alpha: 1), dark: .black))
#endif
}

/// A page's title, and on iPhone the button that brings out the chat list, or Back from a detail.
struct PageChrome: ViewModifier {
    @Environment(Nav.self) private var nav
    let title: String
    var back: (() -> Void)?

    func body(content: Content) -> some View {
        content
            .navigationTitle(title)
            .inlineNavigationTitle()
            .navigationBarBackButtonHidden(back != nil)
            .toolbar {
                if let back {
                    ToolbarItem(placement: .barLeading) {
                        Button(action: back) { RoundIcon(symbol: "chevron.left") }
                            .buttonBorderShape(.circle)
                            .accessibilityLabel("Back")
                    }
                } else if nav.hasDrawer {
                    ToolbarItem(placement: .barLeading) {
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
    @Environment(Nav.self) private var nav
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var host: PageWebHost?
#if os(macOS)
    @State private var hostedWindow: NSWindow?
#endif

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
            .modifier(PageChrome(title: host?.detailTitle ?? "Wiki".localized, back: pushed ? { host?.command("back") } : nil))
            .toolbar {
                if !pushed {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Button("Search Wiki", systemImage: "magnifyingglass") { host?.command("search") }
                        Button("New File", systemImage: "plus") { host?.command("new") }
                    }
                }
            }
#if os(macOS)
            .macWindow { window in
                hostedWindow = window
                if let host {
                    MacWindows.setCloseGuard(for: window) { [weak host] in
                        guard let host else { return true }
                        return await host.flushPendingSaves()
                    }
                }
            }
#endif
            .onAppear {
                let h = host ?? PageWebHost(page: "memory", tab: "")
                nav.keys.wikiHost = h
                if case .wikiFile(let file) = nav.keys.pageLink {
                    h.launchExtra["file"] = file
                    nav.keys.pageLink = nil
                }
                host = h
                h.api = { [model] in model.api }
                h.setTheme(colorScheme == .dark ? "dark" : "light")
#if os(macOS)
                if let window = hostedWindow {
                    MacWindows.setCloseGuard(for: window) { [weak h] in
                        guard let h else { return true }
                        return await h.flushPendingSaves()
                    }
                }
#endif
            }
            .task(id: nav.keys.pageLink) {
                guard let host, case .wikiFile(let path) = nav.keys.pageLink else { return }
                let opened = await host.openWikiFile(path)
                guard !Task.isCancelled, nav.keys.pageLink == .wikiFile(path) else { return }
                nav.keys.pageLink = nil
                if !opened { nav.keys.feedback.show("Resolve the unsaved Wiki edit before opening another file.") }
            }
            .onDisappear {
                if nav.keys.wikiHost === host { nav.keys.wikiHost = nil }
#if os(macOS)
                if let window = hostedWindow {
                    MacWindows.clearCloseGuard(for: window)
                }
#endif
                host?.tearDown()
                host = nil
            }
            .onChange(of: colorScheme) { _, c in host?.setTheme(c == .dark ? "dark" : "light") }
    }
}

/// Board links use the number within a channel. The timeline indexes the same
/// posts by their global sequence. Retain only that mapping for the active feed,
/// including pages fetched by scrolling, without another network request.
struct ChannelPostIDs {
    struct Row: Decodable, Sendable {
        let channel: String
        let seq: Int
        let n: Int?
    }

    private(set) var channel = ""
    private(set) var rows: [Int: Int] = [:]

    mutating func select(_ name: String) {
        guard channel != name else { return }
        channel = name
        rows.removeAll()
    }

    mutating func include(_ page: [Row]) {
        for row in page where row.channel == channel {
            rows[row.n ?? row.seq] = row.seq
        }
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
struct ChannelsView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var sizeClass
    @AppStorage("channel") private var lastChannel = ""
    @State private var channel = ""
    @State private var host: PageWebHost?
    @State private var channels: [ChannelRow] = []
    @State private var requestedPost: Int?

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
            requestedPost = nil
            channel = name
            lastChannel = name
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
        .modifier(PageChrome(title: "Channels".localized))
        .navigationBarBackgroundHidden()
        .toolbar {
            // Wide windows pick the channel from the page's own list (top left); the iPhone has no
            // room for it and picks from this menu.
            if !wide { ToolbarItem(placement: .principal) { menu } }
        }
        .onAppear {
            let h = host ?? PageWebHost(page: "channels", file: "channels.html")
            // No band under the toolbar: the card runs up under it (DESIGN.md "Dividers").
#if os(iOS)
            h.webView.scrollView.topEdgeEffect.isHidden = true
#endif
#if os(macOS)
            h.passPinch()
#endif
            host = h
            h.api = { [model] in model.api }
            if case .channel(let name, let post) = nav.keys.pageLink {
                channel = name
                requestedPost = post
                nav.keys.pageLink = nil
            } else {
                channel = lastChannel
            }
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
                    if let selection = body["selected"] as? String, selection != channel {
                        if !channel.isEmpty && selection.isEmpty && !list.contains(where: { $0.name == channel }) {
                            nav.keys.feedback.show("Channel unavailable in this time range")
                        } else {
                            lastChannel = selection
                        }
                        requestedPost = nil
                        channel = selection
                    }
                case "open":
                    if let c = body["conversation"] as? String { nav.open(c) }
                default:
                    break
                }
            }
            h.setTheme(colorScheme == .dark ? "dark" : "light")
        }
        .onChange(of: nav.keys.pageLink) { _, link in
            guard let host, case .channel(let name, let post) = link else { return }
            channel = name
            host.select(name)
            requestedPost = post
            nav.keys.pageLink = nil
        }
        .task(id: requestedPost.map { "\(channel)#\($0)" }) {
            guard let host, let requestedPost else { return }
            let reached = await host.revealPost(requestedPost, in: channel)
            guard !Task.isCancelled, self.requestedPost == requestedPost else { return }
            self.requestedPost = nil
            if !reached { nav.keys.feedback.show("Post unavailable in this channel") }
        }
        .onDisappear {
            host?.tearDown()
            host = nil
        }
        .onChange(of: colorScheme) { _, c in host?.setTheme(c == .dark ? "dark" : "light") }
    }
}
