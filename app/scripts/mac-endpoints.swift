// Link against the unsigned Debug app and run with a disposable local Hub (app/README.md).
import AppKit
import SwiftUI
import WebKit
@testable import AgentixCore
@testable import Swarm

@main @MainActor
struct HubEndpointTest {
    static func main() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let primary = "http://127.0.0.1:\(CommandLine.arguments[1])"
        let alternate = "http://localhost:\(CommandLine.arguments[1])"
        let token = try String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let defaults = UserDefaults.standard
        let keys = ["base", "alternateBase", "useAlternateBase", "token", "hubScope", "mainMachine"]
        let previous = defaults.dictionaryRepresentation()
        defer {
            for key in keys { defaults.set(previous[key], forKey: key) }
        }
        HubEndpoints(primary: primary, alternate: alternate).save(to: defaults, fallback: API.defaultEndpoints)
        defaults.set(token, forKey: "token")
        let model = AppModel()
        model.start()
        defer { model.pauseForBackground() }

        func waitForStream(_ route: String, previous: String? = nil, count: Int = 1) async throws {
            for _ in 0..<400 {
                let events = Trace.recent(60)
                let connected = events.filter { $0["kind"] as? String == "sse_connect" && $0["route"] as? String == route }
                let retired = previous == nil || events.contains {
                    $0["kind"] as? String == "sse_end" && $0["route"] as? String == previous
                }
                if connected.count >= count && retired && model.loadedOnce { return }
                try await Task.sleep(for: .milliseconds(50))
            }
            fatalError("Missing SSE transition to \(route), error: \(model.lastError ?? "none")")
        }

        try await waitForStream("primary")
        let state = SessionState(id: "chat", title: "Chat", working: false, waitingOnYou: false,
                                 updated: 1, readAt: 1, preview: "Hello")
        let detail = SessionDetail(state: state, items: [Item(id: "a", ord: 1, kind: "agent", text: "Hello")])
        model.details[state.id] = detail
        model.drafts[state.id] = "Draft"
        let mediaPath = "/v1/fs/demo/example.txt"
        ChatMediaCache.shared.storeRemote(Data("sample".utf8), mime: "text/plain", for: mediaPath, persistToDisk: false)
        let tab = WebTab(url: URL(fileURLWithPath: "/demo/page.html"), node: "cloud")
        let redirect = tab.browserURL!
        model.retainVisible(state.id, allowMarkRead: false)
        let generation = model.serverGeneration
        for route in [HubEndpoints.Route.alternate, .primary] {
            let previous = model.endpoints.route
            let pool = API.currentRestSessionGeneration
            let boot = model.boot
            let seq = model.seq
            let next = HubEndpoints(primary: primary, alternate: alternate, route: route)
            model.configureHub(next, token: model.token)
            precondition(API.currentRestSessionGeneration == pool + 1)
            precondition(model.serverGeneration == generation && model.boot == boot && model.seq == seq)
            precondition(model.api.base == next.active && API.configuredBase == next.active)
            precondition(API.configured.route == route && tab.shown(redirect) == nil)
            precondition(model.drafts[state.id] == "Draft" && ChatMediaCache.shared.cachedRemote(for: mediaPath) != nil)
            precondition(model.api.token == token && API.configuredToken == token)
            _ = try await model.api.sessions(previous: nil)
            try await waitForStream(route.rawValue, previous: previous.rawValue, count: route == .primary ? 2 : 1)
            precondition(model.visibleSessionIDs.contains(state.id) && model.details[state.id] == detail)
            precondition(Trace.recent(60).contains {
                $0["kind"] as? String == "network" && $0["endpoint"] as? String == "list"
                    && $0["route"] as? String == route.rawValue && $0["status"] as? Int == 200
            })
        }
        print("Hub endpoint round trip passed")

        // Exercise the same action that the connection menu and the transcript call.
        model.switchRoute()
        try await waitForStream("alternate", previous: "primary", count: 2)
        precondition(model.endpoints.route == .alternate && model.serverGeneration == generation)
        precondition(model.drafts[state.id] == "Draft" && model.details[state.id] == detail)
        model.switchRoute()
        try await waitForStream("primary", previous: "alternate", count: 3)
        precondition(model.endpoints.route == .primary && model.api.token == token)
        print("Connection menu route switch passed")

        // The ephemeral Hub has no such conversation. A failed marker must roll back
        // without advancing either of the timestamp-based watermarks.
        let initialRead = model.readStates.peek(state.id)
        model.toggleUnread(state.id)
        precondition(model.hasUnread(state.id))
        for _ in 0..<200 {
            if !model.hasUnread(state.id) { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        precondition(!model.hasUnread(state.id) && model.actionError != nil)
        precondition(model.readStates.peek(state.id) == initialRead)
        model.actionError = nil
        print("Rejected manual mark rollback passed")

        // The disposable Hub has no runner. Hold a real send in backoff, then change credentials.
        let file = Attachment(name: "sample.txt", mime: "text/plain", data: Data("demo".utf8))
        let sending = Task { await model.send(state.id, text: "test", attachments: [file]) }
        for _ in 0..<200 {
            if !model.sendSleepTasks.isEmpty { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        precondition(!model.sendSleepTasks.isEmpty)
        let retired = model.api
        model.configureHub(model.endpoints, token: "different")
        await sending.value
        precondition(model.serverGeneration == generation + 1 && retired.scope != API.serverScope)
        precondition(model.details.count == 0 && model.drafts.isEmpty && model.sessions.isEmpty)
        precondition(model.visibleSessionIDs.isEmpty)
        precondition(model.unsentPayloads.isEmpty && model.sendGuard.inFlight.isEmpty && model.sendSleepTasks.isEmpty)
        precondition(ChatMediaCache.shared.cachedRemote(for: mediaPath) == nil)
        precondition(Trace.recent(60).filter {
            $0["kind"] as? String == "http" && $0["path"] as? String == "/v1/sessions/chat/messages"
        }.count == 1)
        print("Hub identity isolation passed")

        // A send rejected by the disposable Hub must be recoverable, even after
        // removing it and typing something else. Undo cannot implicitly retry it.
        model.details[state.id] = detail
        let message = model.drafts.beginSend(state.id, text: "unsent", hasAttachments: true)
        await model.send(state.id, text: "unsent", attachments: [file], clientMsgID: message)
        precondition(model.lastError == "Check your Hub credentials in Settings.",
                     "An authentication failure should name the recovery action")
        guard let key = model.unsentPayloads.first(where: { $0.value.clientMsgID == message })?.key else {
            fatalError("The rejected message did not reach the pending tray")
        }
        let feedback = ToastCenter()
        let manager = UndoManager()
        manager.groupsByEvent = false
        manager.beginUndoGrouping()
        model.discardFailed(key, in: state.id, feedback: feedback, undo: manager)
        manager.endUndoGrouping()
        precondition(feedback.first?.label == "Undo" && manager.canUndo && model.unsentPayloads[key] == nil)
        model.drafts[state.id] = "New text"
        manager.undo()
        precondition(feedback.first == nil && model.drafts[state.id] == "New text")
        precondition(model.unsentPayloads[key]?.clientMsgID == message)
        precondition(model.unsentPayloads[key]?.attachments.first?.data == file.data)
        precondition(model.sendGuard.unsent[key]?.retryable == false && model.sendGuard.inFlight.isEmpty)
        precondition(model.details[state.id]?.items.contains { $0.id == key && $0.local == "failed" } == true)
        model.discard(key)
        print("Rejected send, native undo and draft preservation passed")

        let endpoints = model.endpoints
        model.configureHub(endpoints, token: token)
        let settings = SettingsData()
        await settings.loadOnce(model)
        precondition(settings.policiesBackendAvailable)
        let version = settings.policiesVersion
        let stallLog = CommandLine.arguments[3]
        func requests() throws -> [String] {
            try String(contentsOfFile: stallLog, encoding: .utf8).components(separatedBy: "\n")
        }
        let port = try requests()[0]
        let stalled = HubEndpoints(primary: primary, alternate: "http://127.0.0.1:\(port)", route: .alternate)
        model.configureHub(stalled, token: token)
        model.sessions = [state.summary]
        let edit = Task { await model.setModel(state.id, model: "pending") }
        let reply = Task { try await API.answerBackgroundQuestion("sample", sessionID: state.id, text: "answer") }
        for _ in 0..<100 {
            let seen = try requests()
            if seen.contains("GET /v1/sessions/chat"), seen.contains("POST /v1/sessions/chat/model") { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        let seen = try requests()
        precondition(seen.contains("GET /v1/sessions/chat") && seen.contains("POST /v1/sessions/chat/model"))
        precondition(model.sessions.first?.model == "pending")
        settings.savePolicy(model) { $0.recycleIdleMinutes = 91 }
        Telemetry.shared.add([["kind": "scope_test", "session": "old-buffer"]])
        Telemetry.log("scope_test", session: "old-task")
        model.configureHub(endpoints, token: "invalid")
        await edit.value
        precondition(model.sessions.isEmpty && model.actionError == nil)
        do {
            try await reply.value
            fatalError("A notification reply survived a credential change")
        } catch is CancellationError {}
        await settings.loadOnce(model)
        precondition(!settings.policiesBackendAvailable && settings.policiesVersion == 0)
        model.configureHub(endpoints, token: token)
        await settings.loadOnce(model)
        precondition(settings.policiesBackendAvailable && settings.policiesVersion == version)

        Telemetry.shared.add([["kind": "scope_test", "session": "current"]])
        model.configureHub(HubEndpoints(primary: primary, alternate: alternate, route: .alternate), token: token)
        var sessions: [String] = []
        for _ in 0..<100 {
            Telemetry.shared.flush()
            try await Task.sleep(for: .milliseconds(25))
            let bytes = try await model.api.data("/v1/telemetry?kind=scope_test")
            let response = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
            let events = response?["events"] as? [[String: Any]]
            sessions = events?.compactMap { $0["session"] as? String } ?? []
            if sessions.contains("current") { break }
        }
        precondition(sessions == ["current"])
        print("Hub action, settings, notification and telemetry isolation passed")

        let hits = try await model.api.searchSessions("Question 159", bodiesOnly: true)
        precondition(hits.count == 1 && hits.first?.id == "paged" && hits.first?.sourceId == "item-159")
        print("Hub message search returned the matching transcript item")

        let paged = try await model.api.detail("paged")
        precondition(paged.detail.items.count == 80 && paged.detail.hasOlder)
        precondition(paged.detail.state.offline == true && paged.detail.state.machine == "local")
        print("The offline snapshot retained its machine without a live connection")
        model.details["paged"] = paged.detail
        // Scroll and link navigation can reach the same cursor at once.
        // Both must see the complete page on return, regardless of execution order.
        let readers = (1...2).map { _ in
            Task { @MainActor in
                await model.loadOlder("paged")
                precondition(model.details["paged"]?.items.count == 160)
                precondition(model.details["paged"]?.oldestId == "item-1")
                precondition(model.details["paged"]?.hasOlder == false)
            }
        }
        for reader in readers { await reader.value }
        print("Concurrent lookups shared the earlier page on the local Hub")
        try await channelLinks(model)
    }

    static func channelLinks(_ model: AppModel) async throws {
        let nav = Nav()
        nav.appModel = model
        nav.split = true
        func open(_ target: String) {
            let link = DeepLink(URL(string: "agentix://channels/" + target)!)!
            nav.follow(link, model: model, settings: EnvironmentValues().settingsOpener)
            precondition(nav.page == .channels)
        }
        open("current#315")
        let frame = NSRect(x: -24000, y: -24000, width: 820, height: 600)
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let root = NSHostingView(rootView: ChannelsView().environment(nav).environment(model))
        root.frame = NSRect(origin: .zero, size: frame.size)
        window.contentView = root
        window.setFrameOrigin(frame.origin)
        window.orderBack(nil)
        defer { window.close() }
        func webView(in view: NSView) -> WKWebView? {
            if let web = view as? WKWebView { return web }
            for child in view.subviews {
                if let web = webView(in: child) { return web }
            }
            return nil
        }
        // A hit can briefly appear in the viewport and then move away as the surrounding
        // posts take their real height. Check the diagram's selection and the settled row.
        func check(_ text: String, seq: Int) async throws {
            let js = """
                (() => {
                    const tl = document.getElementById('timeline')?.getBoundingClientRect();
                    const row = document.querySelector('article.post.cur[data-seq="\(seq)"]');
                    if (!tl || !row || !row.innerText.includes('\(text)')) return false;
                    const box = row.getBoundingClientRect();
                    return box.top >= tl.top - 1 && box.bottom <= tl.bottom + 1;
                })()
                """
            var since: ContinuousClock.Instant?
            let deadline = ContinuousClock.now + .seconds(15)
            while ContinuousClock.now < deadline {
                if let web = webView(in: root), try await web.evaluateJavaScript(js) as? Bool == true {
                    if let since, ContinuousClock.now - since >= .seconds(3) { return }
                    if since == nil { since = .now }
                } else {
                    since = nil
                }
                try await Task.sleep(for: .milliseconds(100))
            }
            let position = try await webView(in: root)?.evaluateJavaScript("""
                JSON.stringify({
                    posts: document.querySelectorAll('article.post').length,
                    selected: document.querySelector('.post.cur')?.dataset.seq,
                    bounds: document.getElementById('timeline')?.getBoundingClientRect(),
                    target: document.querySelector('article.post[data-seq="\(seq)"]')?.getBoundingClientRect()
                })
                """)
            fatalError("Channel link did not settle on \(text) (sequence \(seq)): \(position ?? "no web view")")
        }
        try await check("current entry 315", seq: 629)
        open("other#25")
        try await check("other entry 25", seq: 50)
        open("other#345")
        try await check("other entry 345", seq: 690)
        let released = try await webView(in: root)?.evaluateJavaScript("""
            (() => {
                const timeline = document.getElementById('timeline');
                const row = timeline.querySelector('.post.cur');
                if (!row || !row.style.scrollSnapAlign) return false;
                document.getElementById('gset').focus();
                return !timeline.style.scrollSnapType && !row.style.scrollSnapAlign && !row.style.scrollMarginTop;
            })()
            """)
        precondition(released as? Bool == true, "User focus did not release post alignment")
        print("Cold, paged and same-channel post links passed")
    }
}
