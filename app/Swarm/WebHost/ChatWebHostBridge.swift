import AgentixCore
import Foundation
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - WebKit delegate bridge (breaks WKUserContentController retain cycle)

@MainActor
final class Bridge: NSObject, WKURLSchemeHandler, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    weak var host: ChatWebHost?

#if os(iOS)
    func webView(_ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
                 completionHandler: @escaping @MainActor (UIContextMenuConfiguration?) -> Void) {
        guard let url = elementInfo.linkURL, let host else {
            completionHandler(nil)
            return
        }
        completionHandler(host.linkMenu(for: url))
    }
#endif
    private var loading = Set<ObjectIdentifier>()

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        switch url.host {
        case "app":
            let rawPath = url.path(percentEncoded: true)
            if rawPath.hasPrefix("/__api/") {
                var apiPath = String(rawPath.dropFirst("/__api".count))
                if let query = url.query(percentEncoded: true), !query.isEmpty { apiPath += "?" + query }
                serveAPI(apiPath, url: url, task: task)
                return
            }
            guard let (data, mime) = host?.localAppResource(for: url) else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                return
            }
            Self.reply(task, url: url, status: 200, mime: mime, data: data)

        case "draft":
            let id = String(url.path.dropFirst(url.path.hasPrefix("/") ? 1 : 0))
            guard !id.isEmpty, let draft = ChatMediaCache.shared.draft(id) else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                return
            }
            Self.reply(task, url: url, status: 200, mime: draft.mime, data: draft.data,
                       cacheControl: "private, max-age=3600")

        case "media":
            let key = String(url.path.dropFirst(url.path.hasPrefix("/") ? 1 : 0))
            if let hit = ChatMediaCache.shared.keyed(key) {
                Self.reply(task, url: url, status: 200, mime: hit.mime, data: hit.data,
                           cacheControl: "private, max-age=86400, immutable")
                return
            }
            let src = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "src" })?.value ?? ""
            guard !key.isEmpty, src.hasPrefix("/v1/"), let api = host?.apiProvider?() else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                return
            }
            let token = ObjectIdentifier(task as AnyObject)
            loading.insert(token)
            Task { @MainActor [weak self] in
                let fetched = await ChatMediaCache.shared.fetchRemote(apiPath: src, api: api)
                if let fetched { ChatMediaCache.shared.storeKeyed(fetched.data, mime: fetched.mime, key: key) }
                guard let self, self.loading.remove(token) != nil else { return }
                if let fetched {
                    Self.reply(task, url: url, status: 200, mime: fetched.mime, data: fetched.data,
                               cacheControl: "private, max-age=86400, immutable")
                } else {
                    Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
                }
            }

        case "api":
            var apiPath = url.path(percentEncoded: true)
            if let query = url.query(percentEncoded: true), !query.isEmpty { apiPath += "?" + query }
            serveAPI(apiPath, url: url, task: task)

        default:
            task.didFailWithError(URLError(.unsupportedURL))
        }
    }

    private func serveAPI(_ apiPath: String, url: URL, task: any WKURLSchemeTask) {
        if task.request.httpMethod?.uppercased() == "OPTIONS" {
            Self.reply(task, url: url, status: 204, mime: "text/plain; charset=utf-8", data: Data())
            return
        }
        if apiPath.hasPrefix("/v1/decisions/"), let api = host?.apiProvider?() {
            let key = ObjectIdentifier(task as AnyObject)
            loading.insert(key)
            Task { @MainActor [weak self] in
                let data = try? await api.data(apiPath, timeout: 12)
                guard let self, self.loading.remove(key) != nil else { return }
                Self.reply(task, url: url, status: data == nil ? 503 : 200,
                           mime: "application/json", data: data ?? Data(), cacheControl: "no-store")
            }
            return
        }
        if apiPath.hasPrefix("/v1/agent-labels") {
            serveMentions(url: url, task: task)
            return
        }
        let cacheControl = (apiPath.contains("/brain/") || apiPath.contains("/frames/") || apiPath.hasPrefix("/v1/fs/"))
            ? "private, max-age=3600"
            : "private, max-age=86400, immutable"
        if let hit = ChatMediaCache.shared.cachedRemote(for: apiPath) {
            Self.reply(task, url: url, status: 200, mime: hit.mime, data: hit.data,
                       cacheControl: cacheControl)
            return
        }
        fetchAPI(apiPath, url: url, cacheControl: cacheControl, task: task)
    }

    private func fetchAPI(_ apiPath: String, url: URL, cacheControl: String, task: any WKURLSchemeTask) {
        let key = ObjectIdentifier(task as AnyObject)
        loading.insert(key)
        guard let api = host?.apiProvider?() else {
            _ = loading.remove(key)
            Self.reply(task, url: url, status: 503, mime: "text/plain; charset=utf-8", data: Data("Unavailable".utf8))
            return
        }
        Task { @MainActor [weak self] in
            let fetched = await ChatMediaCache.shared.fetchRemote(apiPath: apiPath, api: api)
            guard let self, self.loading.remove(key) != nil else { return }
            if let fetched {
                Self.reply(task, url: url, status: 200, mime: fetched.mime, data: fetched.data,
                           cacheControl: cacheControl)
            } else {
                Self.reply(task, url: url, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
            }
        }
    }

    private func serveMentions(url: URL, task: any WKURLSchemeTask) {
        let key = ObjectIdentifier(task as AnyObject)
        guard let provider = host?.mentionProvider else {
            Self.reply(task, url: url, status: 503, mime: "text/plain; charset=utf-8", data: Data("Unavailable".utf8))
            return
        }
        loading.insert(key)
        Task { @MainActor [weak self] in
            let data = await provider()
            guard let self, self.loading.remove(key) != nil else { return }
            Self.reply(task, url: url, status: 200, mime: "application/json; charset=utf-8", data: data, cacheControl: "no-store")
        }
    }

    private static func reply(_ task: any WKURLSchemeTask, url: URL, status: Int, mime: String, data: Data,
                              cacheControl: String? = nil) {
        var headers: [String: String] = [
            "Content-Type": mime,
            "Content-Length": "\(data.count)",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, OPTIONS",
        ]
        if let cacheControl { headers["Cache-Control"] = cacheControl }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        _ = loading.remove(ObjectIdentifier(task as AnyObject))
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if !message.frameInfo.isMainFrame, let action = body["action"] as? String,
           ["decisionAnswer", "localRequest", "retryConnection", "switchRoute", "openSettings", "findResult", "markReadReached", "editPending"].contains(action) { return }
        host?.handleJSMessage(body)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        host?.didFinishNavigation()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        host?.handleProcessTerminated()
    }

    /// Only allow our main-frame `swarm://app/index.html` load (including `?mode=artifact`),
    /// allow sandboxed subframe loads (`about:srcdoc` / `about:blank` / `data:` for `<agent-embed>`),
    /// and hand `http(s)://` links to `Nav.openWeb` (built-in viewer or system browser, `LinkRoute`).
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        if action.targetFrame?.isMainFrame == false {
            if url.scheme == "about" || url.scheme == "data" {
                decisionHandler(.allow)
                return
            }
            if url.scheme == "swarm", (url.host == "api" || url.host == "app"), action.navigationType != .linkActivated {
                decisionHandler(.allow)
                return
            }
            if url.scheme == "http" || url.scheme == "https", action.navigationType == .linkActivated {
                if action.modifierFlags.contains(.command) || host?.onAction == nil {
                    PlatformApp.open(url)
                } else {
                    host?.onAction?(.openLink(url: url))
                }
            }
            decisionHandler(.cancel)
            return
        }
        if url.scheme == "agentix", action.navigationType == .linkActivated {
            host?.onAction?(.openLink(url: url))
            decisionHandler(.cancel)
            return
        }
        if url.scheme == "swarm" {
            let allowed = action.targetFrame?.isMainFrame == true
                && action.navigationType != .linkActivated
                && url.host == "app"
                && url.path == "/index.html"
            decisionHandler(allowed ? .allow : .cancel)
            return
        }
        if (url.scheme == "mailto" || url.scheme == "tel"), action.navigationType == .linkActivated {
            PlatformApp.open(url)
            decisionHandler(.cancel)
            return
        }
        if url.scheme == "http" || url.scheme == "https" {
            // A link goes to `Nav.openWeb`, which picks the viewer or the browser; ⌘-click, the browser.
            if action.modifierFlags.contains(.command) || host?.onAction == nil {
                PlatformApp.open(url)
            } else {
                host?.onAction?(.openLink(url: url))
            }
        }
        decisionHandler(.cancel)
    }
}


// MARK: - ArtifactWebHost

/// Reusable WebKit host loading `swarm://app/index.html?mode=artifact` for Markdown artifacts
/// (Mermaid, Carousel, Alerts, tables) and standalone HTML Generative UI with live theme sync.
@MainActor
final class ArtifactWebHost {
    let inner: ChatWebHost

    init() {
        inner = ChatWebHost(initialURL: "swarm://app/index.html?mode=artifact", mode: "artifact")
    }

    var webView: SwarmWebView { inner.webView }

    var apiProvider: (() -> API)? {
        get { inner.apiProvider }
        set { inner.apiProvider = newValue }
    }

    var onAction: ((WebAction) -> Void)? {
        get { inner.onAction }
        set { inner.onAction = newValue }
    }

    var onAnnotateText: ((DraftAnnotation) -> Bool)? {
        get { inner.onAnnotateText }
        set { inner.onAnnotateText = newValue }
    }

    func setInsets(top: Double, bottom: Double) {
        inner.topInset = top
        inner.bottomInset = bottom
    }

    func setTheme(_ theme: String) {
        inner.setTheme(theme)
    }

    func setArtifact(sessionId: String, artifact: ArtifactSummary, content: String?, theme: String) {
        inner.setArtifact(sessionId: sessionId, artifact: artifact, content: content, theme: theme)
    }

    func setFile(_ payload: [String: Any], swapKey: String, theme: String) {
        inner.setFile(payload, swapKey: swapKey, theme: theme)
    }

    func fileCommand(_ command: String, extra: [String: Any] = [:]) {
        inner.fileCommand(command, extra: extra)
    }
}

struct ArtifactWebView: View {
    let host: ArtifactWebHost

    var body: some View {
        ChatWebView(host: host.inner)
    }
}

