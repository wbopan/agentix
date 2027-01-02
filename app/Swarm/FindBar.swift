import PDFKit
import SwiftUI
import WebKit

@MainActor @Observable
final class DocumentFind {
    @ObservationIgnored private weak var host: ChatWebHost?
    @ObservationIgnored private weak var pdf: PDFSearch?
    private(set) var visible = false
    private(set) var focus = 0
    private(set) var count = ""
    private(set) var earlier = false
    private(set) var topClearance: CGFloat = 0
    @ObservationIgnored private var measuredHeight: Double = 0
    var reservedHeight: Double { visible ? measuredHeight : 0 }
    private var revision = 0
    private var usedWebKit = false
    var query = "" {
        didSet { if visible, query != oldValue { run("find") } }
    }

    init(host: ChatWebHost) { self.host = host }
    init(pdf: PDFSearch) { self.pdf = pdf }

    // The transcript extends under the title bar. UIKit includes that bar
    // in the web view's safe area. AppKit passes the full inset explicitly.
    func syncClearance() {
        guard visible, let host else { return }
        var top = CGFloat(host.headerInset)
#if os(iOS)
        top += host.webView.safeAreaInsets.top
#endif
        if abs(top - topClearance) > 0.5 { topClearance = max(0, top) }
    }

    // A short document cannot scroll its first line out from under the bar.
    // Give WebKit the measured height, including any Search Earlier control.
    func reserve(_ height: CGFloat) {
        guard visible else { return }
        let next = Double(height.rounded(.up)) + 8
        guard next != measuredHeight else { return }
        measuredHeight = next
        host?.updateEffectiveTopInset()
    }

    func show(selection: Bool = false) {
        let switchingFromFile = !visible && host?.contentKey?.hasPrefix("file:") == true
        visible = true
        host?.updateEffectiveTopInset()
        focus += 1
        if selection { run("getSelectionForFind") }
        else if switchingFromFile { run("takeFileFind") }
    }

    func close() {
        guard visible else { return }
        visible = false
        host?.updateEffectiveTopInset()
        query = ""
        count = ""
        earlier = false
        revision += 1
        pdf?.clear()
        host?.webView.evaluateJavaScript("window.ChatFind?.findClear?.(); void 0", completionHandler: nil)
        if usedWebKit {
            host?.webView.find("", configuration: WKFindConfiguration(), completionHandler: { _ in })
            usedWebKit = false
        }
    }

    func update(_ result: [String: Any]) {
        guard visible, !query.isEmpty, let total = result["total"] as? Int else { return }
        report(index: result["index"] as? Int ?? 0, total: total, hasEarlier: result["hasOlder"] as? Bool == true)
    }

    func report(index: Int, total: Int, hasEarlier: Bool = false) {
        guard visible, !query.isEmpty else { return }
        earlier = hasEarlier
        count = total == 0 ? "0" : "\(index)/\(total)" + (earlier ? "+" : "")
    }

    func step(_ delta: Int) { run("findStep", delta: delta) }

    func run(_ method: String, delta: Int = 0) {
        if let pdf {
            switch method {
            case "find":
                count = query.isEmpty ? "" : "…"
                pdf.search(query)
            case "getSelectionForFind":
                if let text = pdf.view?.currentSelection?.string, !text.isEmpty {
                    query = text
                    focus += 1
                }
            case "findStep", "findJump": pdf.move(by: delta)
            default: break
            }
            return
        }
        guard let web = host?.webView else { return }
        revision += 1
        let current = revision
        let term = query
        if term.isEmpty { count = ""; earlier = false }
        web.callAsyncJavaScript("""
            const api = window.ChatFind;
            if (method === 'getSelectionForFind' || method === 'takeFileFind') {
                // Keep an existing file query when the keyboard opens the native bar.
                const input = document.getElementById('fv-find-input');
                const value = method === 'getSelectionForFind'
                    ? api?.getSelectionForFind?.() ?? String(window.getSelection() || '')
                    : input?.value ?? '';
                if (input) window.SwarmChat?.fileCommand?.({ command: 'closeFind' });
                return value;
            }
            if (method === 'findJump' && !api?.findJump) {
                // WKWebView.find selects its result. Running it again would advance.
                // Reveal the existing range even in a scrollable file or code block.
                const selection = window.getSelection();
                if (!query || !selection?.rangeCount ||
                    String(selection).toLocaleLowerCase() !== query.toLocaleLowerCase()) return {};
                const range = selection.getRangeAt(0);
                for (let node = range.startContainer.parentElement; node; node = node.parentElement) {
                    if (node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth) continue;
                    const hit = range.getBoundingClientRect(), box = node.getBoundingClientRect();
                    if (hit.top < box.top || hit.bottom > box.bottom)
                        node.scrollTop += hit.top - box.top - node.clientHeight / 2;
                    if (hit.left < box.left || hit.right > box.right)
                        node.scrollLeft += hit.left - box.left - node.clientWidth / 2;
                }
                return {};
            }
            if (typeof api?.[method] !== 'function') return null;
            return (await api[method](method === 'find' ? query : delta)) ?? {};
            """, arguments: ["method": method, "query": term, "delta": delta],
            in: nil, in: .page) { [weak self, weak web] response in
            guard let self, let web, visible, current == revision else { return }
            let result = try? response.get()
            if let selection = result as? String {
                if !selection.isEmpty { query = selection; focus += 1 }
            } else if let fields = result as? [String: Any] {
                update(fields)
            } else if method == "find" || method == "findStep" {
                // Legacy chat bundles and standalone file viewers still support native WebKit find.
                let config = WKFindConfiguration()
                config.backwards = delta < 0
                config.wraps = true
                config.caseSensitive = false
                usedWebKit = true
                web.find(term, configuration: config) { [weak self] match in
                    guard let self, current == revision else { return }
                    count = term.isEmpty || match.matchFound ? "" : "0"
                }
            }
        }
    }
}

extension Nav {
    var activeFinder: DocumentFind? {
        guard active != nil, page == nil else { return nil }
        if isRightPaneFocused {
            switch pane {
            case .member:
                guard let host = loadedPaneHost, !host.isHidden else { return nil }
                return host.finder
            case .file(let file) where file.isPDF:
                guard let pdf = keys.pdfFind, pdf.file == file else { return nil }
                return pdf.finder
            case .file(let file) where file.isImage || file.isMedia || file.isQuickLook:
                return nil
            case .file, .artifact:
                guard let host = loadedArtifactHost?.inner, !host.isHidden else { return nil }
                return host.finder
            default: return nil
            }
        }
        return rootHost.isHidden ? nil : rootHost.finder
    }
}

struct FindOverlay: ViewModifier {
    let host: ChatWebHost
    let identity: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func body(content: Content) -> some View {
        content
            .overlay(alignment: .topTrailing) {
                if host.finder.visible {
                    FindBar(find: host.finder)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                            host.finder.reserve(height)
                        }
                        .padding(.horizontal, 12)
                        .padding(.top, host.finder.topClearance + 8)
                        .transition(.opacity)
                }
            }
            .animation(reduceMotion ? nil : Motion.surface, value: host.finder.visible)
            .onChange(of: identity) { _, _ in host.finder.close() }
            .onDisappear { host.finder.close() }
    }
}

struct PDFSearchBar: ViewModifier {
    let finder: DocumentFind
    let topInset: CGFloat

    func body(content: Content) -> some View {
        VStack(alignment: .trailing, spacing: 0) {
            if finder.visible {
                FindBar(find: finder)
                    .padding(.horizontal, 12)
                    .padding(.top, topInset + 8)
                    .padding(.bottom, 8)
            }
            content
        }
    }
}

struct FindBar: View {
    @Bindable var find: DocumentFind
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(Color.ink2)
#if os(macOS)
                MacPaletteField(placeholder: "Find", query: $find.query, focusToken: find.focus,
                                selectAllToken: find.focus, caretToEndToken: 0, isActive: { find.visible },
                                submit: { find.step(1) }, move: find.step, tab: { false },
                                back: { if $0 { find.close() } }, findMode: true)
#else
                TextField("Find", text: $find.query)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($focused)
                    .onChange(of: find.focus, initial: true) { _, _ in focused = true }
                    .onSubmit { find.step(1); focused = true }
                    .onKeyPress(.escape) { find.close(); return .handled }
#endif
                Text(find.count).font(.caption.monospacedDigit()).foregroundStyle(Color.ink2).fixedSize()
                control("Previous", "chevron.up") { find.step(-1) }
                control("Next", "chevron.down") { find.step(1) }
                control("Close Find", "xmark") { find.close() }
            }
            if find.earlier {
                Button {
                    find.run("searchEarlier")
                } label: {
                    Text("Search Earlier")
                        .font(.callout)
                        .padding(.horizontal, 6)
                        .frame(minHeight: controlSize)
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.accentColor)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 6)
        .padding(.vertical, 6)
        .frame(maxWidth: 360)
        .glassPanel(.rect(cornerRadius: Corner.block))
    }

    private var controlSize: CGFloat {
#if os(macOS)
        30
#else
        44
#endif
    }

    private func control(_ title: String, _ icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.callout)
                .frame(width: controlSize, height: controlSize).hitArea(.circle)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title.localized)
        .help(title.localized)
    }
}
