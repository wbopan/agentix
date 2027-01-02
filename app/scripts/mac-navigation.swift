// Link against the unsigned Debug app with scripts/mac-navigation.sh.
import AppKit
import CoreText
import PDFKit
import os
import SwiftUI
import WebKit
import AgentixCore
@testable import Swarm

@main @MainActor
struct NavigationCheck {
    static func main() async throws {
        let dir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let defaults = UserDefaults.standard
        defaults.set(UUID().uuidString, forKey: "hubScope")
        defaults.set("http://127.0.0.1:9", forKey: "base")
        defaults.set("test-only", forKey: "token")
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        MacWindows.configureApp()
        try drafts(dir)
        receipts()
        pinMoves()
        channelNumbers()
        defaultHome()
        agentMenus()
        try await occludedChats()
        try await windows(dir)
        try await documents()
        try await sidebar()
        try await pdf()
        try await wikiWindow()
    }

    static func defaultHome() {
        let model = AppModel()
        model.sessions = ["first", "second"].map {
            SessionSummary(id: $0, title: $0, working: false, waitingOnYou: false,
                           pin: "toplevel", updated: 1, preview: "")
        }
        model.boardIDs = ["first": "editor"]
        model.homeAgent = "editor"
        let initial = Nav()
        initial.appModel = model
        model.observeManualUnread("first", true, seq: 1)
        let pending = UUID()
        initial.keys.pendingLink = pending
        let blank = WindowLaunch()
        blank.apply(to: initial, model: model)
        precondition(initial.current == nil && initial.keys.pendingLink == pending,
                     "A blank window cancelled the pending link")
        initial.restoreDefaultHome(model)
        precondition(initial.current == nil && initial.keys.pendingLink == pending && !initial.needsDefaultHome,
                     "The first list overrode a pending link")
        initial.keys.pendingLink = nil
        precondition(initial.needsDefaultHome)
        initial.restoreDefaultHome(model)
        precondition(initial.current == "first" && model.hasUnread("first"), "Home consumed its manual mark")
        initial.open("second")
        initial.restoreDefaultHome(model)
        precondition(initial.current == "second" && model.hasUnread("first"))
        WindowLaunch(session: "second", message: "reply-1").apply(to: initial, model: model)
        let destination = initial.keys.messageTarget
        precondition(destination?.session == "second" && destination?.item == "reply-1",
                     "The explicit window launch did not select its message")
        blank.apply(to: initial, model: model)
        precondition(initial.current == "second" && initial.keys.messageTarget == destination,
                     "A late window launch replaced the selected message")
        initial.home()
        initial.restoreDefaultHome(model)
        precondition(initial.current == "first" && model.hasUnread("first"))
        print("Default Home preserves pending links and manual unread markers")
    }

    static func agentMenus() {
        let model = AppModel(), nav = Nav()
        model.boardIDs = ["child": "editor"]
        model.sessions = [
            SessionSummary(id: "child", title: "Notes", working: false, waitingOnYou: false,
                           pin: "parent", updated: 1, preview: "")
        ]
        nav.appModel = model
        nav.open("child")
        nav.keys.openWindow = { _ in }
        model.observeManualUnread("child", true, seq: 1)
        let row = AgentMenu.items(id: "child", model: model, nav: nav)
        precondition(row.navigation.map(\.title) == ["Open in New Window", "Mark as Read"])
        precondition(row.pins.map(\.title) == ["Unpin", "Move to Top Level"])
        precondition(row.identity.map(\.title) == ["Rename", "Change Avatar"])
        precondition(row.copy.map(\.title) == ["Copy Link", "Copy ID"])
        precondition(row.lifecycle.map(\.title) == [Cmd.recycle.title, Cmd.archive.title])
        precondition(row.lifecycle.map(\.destructive) == [false, true])
        let header = AgentMenu.items(id: "child", model: model, nav: nav, inChat: true)
        precondition(header.navigation.map(\.title) == row.navigation.map(\.title) + ["Find in Chat"])
        model.archivedSessions.insert("child")
        let archived = AgentMenu.items(id: "child", model: model, nav: nav)
        precondition(archived.navigation.map(\.title) == ["Open in New Window"])
        precondition(archived.lifecycle.map(\.title) == ["Unarchive"])
        print("Chat, child pin and archived menus keep context-specific actions in separate sections")
    }

    static func channelNumbers() {
        var ids = ChannelPostIDs()
        ids.select("current")
        ids.include([.init(channel: "current", seq: 629, n: 315), .init(channel: "current", seq: 315, n: 158)])
        precondition(ids.rows[315] == 629)
        ids.select("other")
        ids.include([.init(channel: "other", seq: 630, n: 315), .init(channel: "current", seq: 629, n: 315)])
        ids.select("other")
        ids.include([.init(channel: "other", seq: 50, n: 25)])
        precondition(ids.rows == [315: 630, 25: 50])
    }

    static func wikiWindow() async throws {
        let model = AppModel()
        let nav = Nav()
        let window = window(nav, model: model)
        let host = PageWebHost(page: "memory")
        defer {
            MacWindows.clearCloseGuard(for: window)
            host.tearDown()
            window.close()
        }
        host.webView.frame = window.contentView!.frame
        window.contentView = host.webView
        try await waitUntil("Wiki did not load") { !host.webView.isLoading && host.webView.url != nil }
        let ready = try await host.webView.evaluateJavaScript("typeof window.Page?.flushPendingSaves === 'function'")
        precondition(ready as? Bool == true, "Missing Wiki close check")
        let clean: Bool = await withCheckedContinuation { done in
            host.webView.callAsyncJavaScript("return (await Page.flushPendingSaves()).ok",
                                            arguments: [:], in: nil, in: .page) { result in
                done.resume(returning: (try? result.get()) as? Bool == true)
            }
        }
        precondition(clean, "Unexpected pending edits in a new Wiki window")
        let accepted = await host.flushPendingSaves()
        precondition(accepted, "Native close denied despite a clean Wiki editor")
        nav.openPage(.memory)
        nav.keys.wikiHost = host
        nav.follow(.channel("design", post: 23), model: model, settings: EnvironmentValues().settingsOpener)
        precondition(nav.keys.pendingLink != nil)
        nav.openPage(.environment)
        try await Task.sleep(for: .milliseconds(200))
        precondition(nav.page == .environment && nav.keys.pageLink == nil)
        nav.openPage(.memory)
        nav.follow(.channel("design", post: 23), model: model, settings: EnvironmentValues().settingsOpener)
        try await waitUntil("Clean Wiki editor blocked a channel link") { nav.page == .channels }
        precondition(nav.keys.pageLink == .channel("design", post: 23))
        nav.openPage(.memory)
        MacWindows.setCloseGuard(for: window) { [weak host] in
            guard let host else { return false }
            return await host.flushPendingSaves()
        }
        MacWindows.closeWindowSafely(window)
        try await waitUntil("Clean Wiki window stayed open") { !window.isVisible }
        print("Wiki save acknowledgement and guarded window close passed")
    }

    static func pdf() async throws {
        let model = AppModel()
        let nav = Nav()
        let window = window(nav, model: model)
        defer { window.close() }
        let file = FileRef(path: "/sample/report.pdf", machine: "local")
        let data = NSMutableData()
        var media = CGRect(x: 0, y: 0, width: 520, height: 680)
        let context = CGContext(consumer: CGDataConsumer(data: data)!, mediaBox: &media, nil)!
        for text in ["Page one: Navigator", "Page two: navigator"] {
            context.beginPDFPage(nil)
            let line = NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: 18)])
            context.textPosition = CGPoint(x: 60, y: 600)
            CTLineDraw(CTLineCreateWithAttributedString(line), context)
            context.endPDFPage()
        }
        context.closePDF()
        let cache = ChatMediaCache.shared
        cache.storeRemote(data as Data, mime: "application/pdf", for: file.rawPath)
        let deadline = ContinuousClock.now + .seconds(8)
        while await cache.cachedFileEntry(for: file.rawPath) == nil {
            precondition(ContinuousClock.now < deadline, "PDF did not reach the disk cache")
            try await Task.sleep(for: .milliseconds(25))
        }
        nav.openInMain("docs")
        nav.openFile(file, in: "docs")
        nav.keys.paneFocused = true
        let controls = FileViewerController()
        let root = NSHostingView(rootView: FileViewerView(ref: file, overlayTopInset: 44, controller: controls)
            .environment(model).environment(nav))
        root.frame = window.contentView!.frame
        window.contentView = root
        func viewer(_ view: NSView) -> PDFView? {
            if let pdf = view as? PDFView { return pdf }
            for child in view.subviews {
                if let pdf = viewer(child) { return pdf }
            }
            return nil
        }
        try await waitUntil("Native PDF did not mount") { viewer(root)?.document?.pageCount == 2 }
        let view = viewer(root)!
        let document = view.document!
        precondition(document.findString("Navigator", withOptions: .caseInsensitive).count == 2)
        let commands = CommandContext(nav: nav, model: model, openWindow: nil, target: "docs")
        precondition(controls.supportsSearch && Cmd.find.needs(commands), "Find unavailable in native PDF")
        _ = Cmd.find.run(commands)
        try await waitUntil("Missing PDF find field") { findField(in: root) != nil }
        let finder = nav.activeFinder!
        precondition(finder !== nav.rootHost.finder)
        finder.query = "page"
        finder.query = "not-in-this-file"
        try await waitUntil("A stale PDF search won") { finder.count == "0" }
        finder.query = "Navigator"
        try await waitUntil("PDFKit did not find both matches") { finder.count == "1/2" }
        func highlightedPage() -> PDFPage? { view.highlightedSelections?.last?.pages.first }
        precondition(highlightedPage() === document.page(at: 0))
        _ = Cmd.findNext.run(commands)
        precondition(finder.count == "2/2" && highlightedPage() === document.page(at: 1))
        _ = Cmd.findNext.run(commands)
        precondition(finder.count == "1/2" && highlightedPage() === document.page(at: 0))
        _ = Cmd.findPrevious.run(commands)
        precondition(finder.count == "2/2" && highlightedPage() === document.page(at: 1))
        precondition(view.currentSelection?.string?.isEmpty != false, "Find triggered a quote")
        finder.close()
        precondition(view.highlightedSelections?.isEmpty != false && !finder.visible)
        let quote = document.findString("Page two", withOptions: []).first!
        view.setCurrentSelection(quote, animate: false)
        _ = Cmd.findSelection.run(commands)
        try await waitUntil("PDF selection was not searchable") { finder.query == "Page two" && finder.count == "1/1" }
        precondition(view.currentSelection?.string == "Page two", "Find overwrote an active quote")
        finder.query = "Page"
        finder.close()
        try await Task.sleep(for: .milliseconds(300))
        precondition(finder.count.isEmpty && finder.query.isEmpty && !finder.visible)
        nav.openFile(FileRef(path: "/sample/image.png", machine: "local"), in: "docs")
        precondition(nav.activeFinder == nil)
        print("PDFKit search, cancellation, wrapping, selection isolation and file switching passed")
    }

    static func sidebar() async throws {
        let model = AppModel(), nav = Nav()
        model.sessions = [
            SessionSummary(id: "host", title: "Host", working: false, waitingOnYou: false,
                           pin: "toplevel", updated: 1, preview: ""),
            SessionSummary(id: "child", title: "Child", working: false, waitingOnYou: false,
                           pin: "host", updated: 2, preview: "")
        ]
        model.loadedOnce = true
        let panel = window(nav, model: model)
        defer { panel.close() }
        nav.open("host")
        let list = NSHostingView(rootView: ThreadsView(open: { nav.open($0) }, sidebar: true)
            .environment(model).environment(nav))
        list.frame = panel.contentView!.frame
        panel.contentView = list
        func table(_ view: NSView) -> NSTableView? {
            if let view = view as? NSTableView { return view }
            for subview in view.subviews {
                if let match = table(subview) { return match }
            }
            return nil
        }
        try await waitUntil("The native pin list did not mount") { (table(list)?.numberOfRows ?? 0) >= 5 }
        let tree = table(list)!
        precondition(panel.makeFirstResponder(tree) && panel.firstResponder === tree)
        func press(_ code: UInt16, _ arrow: Int) {
            let chars = String(UnicodeScalar(arrow)!)
            let key = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.numericPad, .function],
                timestamp: 0, windowNumber: panel.windowNumber, context: nil, characters: chars,
                charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code)!
            NSApp.sendEvent(key)
        }
        precondition(nav.current == "host")
        press(125, NSDownArrowFunctionKey)
        try await Task.sleep(for: .milliseconds(320))
        precondition(nav.current == "child", "Down did not visit the visible pinned child")
        precondition(panel.firstResponder === tree, "Moving down took focus out of the sidebar")
        press(126, NSUpArrowFunctionKey)
        try await Task.sleep(for: .milliseconds(320))
        precondition(nav.current == "host", "Up did not return to the parent pin")
        press(124, NSRightArrowFunctionKey)
        try await Task.sleep(for: .milliseconds(150))
        precondition(nav.current == "child", "Right did not enter the expanded group")
        press(123, NSLeftArrowFunctionKey)
        try await Task.sleep(for: .milliseconds(150))
        precondition(nav.current == "host", "Left did not return to the parent pin")
        let editor = NSTextView(frame: NSRect(x: 0, y: 0, width: 260, height: 50))
        editor.string = "One\nTwo"
        editor.setSelectedRange(NSRange(location: 0, length: 0))
        list.addSubview(editor)
        precondition(panel.makeFirstResponder(editor))
        // The app's local monitor sees all its windows. AppKit passes editing
        // commands on to the text system only once the host is the key window.
        panel.makeKey()
        precondition(panel.firstResponder === editor)
        press(125, NSDownArrowFunctionKey)
        try await Task.sleep(for: .milliseconds(150))
        precondition(nav.current == "host", "The list consumed an arrow from the editor")
        precondition(editor.selectedRange().location >= 4, "The editor did not receive the arrow")
        print("Focused sidebar arrows, parent and child traversal and editor isolation passed")
    }

    static func documents() async throws {
        let model = AppModel()
        let nav = Nav()
        let surface = window(nav, model: model)
        defer { surface.close() }
        let host = nav.artifactHost
        let file = FileRef(path: "/sample/notes.txt", machine: "local")
        nav.openInMain("docs")
        nav.openFile(file, in: "docs")
        nav.keys.paneFocused = true
        nav.syncPaneHostVisibility()
        precondition(nav.activeFinder === host.inner.finder && nav.detachablePane?.pane == nav.pane)
        let root = NSHostingView(rootView: ArtifactWebView(host: host)
            .modifier(FindOverlay(host: host.inner, identity: file.path)))
        root.frame = surface.contentView!.frame
        surface.contentView = root
        host.setInsets(top: 34, bottom: 12)
        let text = "Document filefixture\n" + String(repeating: "sample\n", count: 160) + "Second filefixture"
        host.setFile(["path": file.path, "name": "notes.txt", "text": text,
                      "truncated": false, "isDir": false], swapKey: file.path, theme: "light")
        try await verifyDocument("filefixture", in: host)
        let document = ArtifactSummary(id: "note", name: "Note", relPath: "note.md", kind: "markdown")
        nav.openArtifact(document.relPath, in: "docs")
        nav.syncPaneHostVisibility()
        precondition(nav.activeFinder === host.inner.finder && nav.detachablePane?.pane == nav.pane)
        host.setArtifact(sessionId: "docs", artifact: document, content: "# Report\n\nSample artifactfixture", theme: "light")
        try await verifyDocument("artifactfixture", in: host)
        nav.openFile(FileRef(path: "/sample/chart.png", machine: "local"), in: "docs")
        precondition(nav.activeFinder == nil)
        print("WebKit file and Markdown artifact Find, window targets and image exclusion passed")
    }

    static func verifyDocument(_ text: String, in host: ArtifactWebHost) async throws {
        try await waitUntil("Document renderer did not start") { host.inner.isReady }
        let deadline = ContinuousClock.now + .seconds(15)
        while true {
            let body = try await host.webView.evaluateJavaScript("document.body.innerText") as? String
            if body?.contains(text) == true { break }
            precondition(ContinuousClock.now < deadline, "Missing document content")
            try await Task.sleep(for: .milliseconds(50))
        }
        let find = host.inner.finder
        let file = host.inner.contentKey?.hasPrefix("file:") == true
        let hasFileField = "document.querySelector('#fv-find-input') !== null"
        if file {
            host.fileCommand("find")
            let opened = try await host.webView.evaluateJavaScript("""
                const field = document.getElementById('fv-find-input');
                if (field) field.value = 'filefixture';
                Boolean(field)
                """) as? Bool
            precondition(opened == true, "The file's original Find command was not dispatched")
        }
        find.show()
        if file {
            try await waitUntil("Existing file search was lost") { find.query == text }
            host.fileCommand("find")
            let duplicate = try await host.webView.evaluateJavaScript(hasFileField) as? Bool
            precondition(duplicate == false, "Two search fields are open in one document")
        }
        find.query = "unmatchedword"
        try await waitUntil("Incorrect match in document") { find.count == "0" }
        find.query = text
        try await waitUntil("Missing document match") { find.count != "0" }
        if file {
            func scrollPosition() async throws -> Int {
                let y = try await host.webView.evaluateJavaScript("""
                    Math.round(Math.max(...Array.from(document.querySelectorAll('*'), node => node.scrollTop)))
                    """)
                return y as! Int
            }
            let start = try await scrollPosition()
            find.run("findJump")
            try await Task.sleep(for: .milliseconds(400))
            let same = try await scrollPosition()
            precondition(same == start, "Jump to Match advanced to the other match")
            find.step(1)
            let deadline = ContinuousClock.now + .seconds(5)
            while abs(try await scrollPosition() - start) < 300 {
                precondition(ContinuousClock.now < deadline, "Find Next did not move")
                try await Task.sleep(for: .milliseconds(50))
            }
        }
        find.close()
        precondition(find.query.isEmpty && !find.visible && host.inner.effectiveTopInset == 34)
    }

    static func drafts(_ directory: URL) throws {
        let url = directory.appendingPathComponent("drafts.json")
        let drafts = DraftStore(file: url)
        drafts["one"] = "first"
        drafts["two"] = "second"
        drafts.migrate(from: "one", to: "two")
        precondition(drafts.flush())
        let restored = DraftStore(file: url)
        precondition(!restored.hasDraft("one") && restored["two"] == "second\nfirst")
        let first = restored.beginSend("two", text: "second\nfirst", hasAttachments: true)
        let second = restored.beginSend("two", text: "confirmed", hasAttachments: false)
        restored.resolve(second)
        precondition(restored.recoverable("two").isEmpty && restored["two"] == nil)
        restored["two"] = "newer input"
        precondition(restored.flush())
        let restarted = DraftStore(file: url)
        precondition(restarted["two"] == "newer input")
        precondition(restarted.recoverable("two").map(\.id) == [first])
        precondition(restarted.recoverable("two").first?.hasAttachments == true)
        restarted.resolve(first)
        restarted["two"] = nil
        precondition(DraftStore(file: url).isEmpty)
        let attachment = restarted.beginSend("one", text: "", hasAttachments: true)
        let fileOnly = DraftStore(file: url)
        precondition(fileOnly.recoverable("one").map(\.id) == [attachment])
        fileOnly.resolve(attachment)
        precondition(DraftStore(file: url).isEmpty)

        let broken = directory.appendingPathComponent("unreadable.json")
        let source = Data("incomplete".utf8)
        try source.write(to: broken, options: .withoutOverwriting)
        let damaged = DraftStore(file: broken)
        var failures = 0
        damaged.onFailure = { failures += 1 }
        damaged["one"] = "keep this"
        precondition(!damaged.flush() && failures == 1)
        let untouched = try Data(contentsOf: broken)
        precondition(source == untouched)
        print("Draft persistence, migration, interrupted sends and unreadable data passed")
    }

    static func receipts() {
        var visit = ReadVisit()
        let state = AppModel.ReadState(unreadAt: 10, readAt: 2)
        precondition(visit.update("one", state: state, latestReply: 8, full: true) == 2)
        precondition(!visit.accepts(session: "two", timestamp: 8, state: state))
        precondition(!visit.accepts(session: "one", timestamp: 7, state: state))
        precondition(visit.accepts(session: "one", timestamp: 8, state: state))
        precondition(!visit.accepts(session: "one", timestamp: 8, state: .init(unreadAt: 11, readAt: 2)))
        precondition(visit.update("two", state: nil, latestReply: nil, full: true) == nil)
        precondition(visit.update("two", state: state, latestReply: 8, full: false) == 2)
        precondition(visit.update("two", state: state, latestReply: 8, full: false) == nil)

        var scenes = SceneSessions()
        scenes.update("a", focus: "first", visible: ["first", "side"])
        scenes.update("b", focus: "second", visible: ["second"])
        scenes.activate("a", true)
        scenes.activate("b", true)
        precondition(scenes.visible == ["first", "side", "second"] && scenes.focused == "second")
        scenes.activate("a", false)
        scenes.update("a", focus: "background", visible: ["background"], interacted: true)
        precondition(scenes.visible == ["second"] && scenes.focused == "second")
        scenes.remove("b")
        precondition(scenes.visible.isEmpty && scenes.focused == nil)
        print("Read boundaries, stale receipts and foreground scene selection passed")
    }

    static func pinMoves() {
        let rows: [SidebarFolds.TreeRow] = [.top("a"), .child(id: "one", hostID: "a"),
                                          .child(id: "two", hostID: "a"), .top("b")]
        let original = SidebarFolds.Tree(rows: rows, top: ["a", "b"], children: ["a": ["one", "two"]])
        precondition(original.adjacentMove("one", by: -1) == nil && original.adjacentMove("two", by: 1) == nil)
        precondition(original.adjacentMove("home", by: 1) == nil)
        let reordered = original.adjacentMove("one", by: 1)!
        let after = SidebarFolds.Tree(rows: [], top: ["a", "b"], children: ["a": ["two", "one"]])
        precondition(reordered.order == after.children["a"])
        precondition(original.inverse(reordered, after: after)?.order == ["one", "two"])
        precondition(original.inverse(reordered, after: original) == nil)
        let moved = original.drop(source: "one", over: "b", fraction: 0.5, dx: 0)!
        let nested = SidebarFolds.Tree(rows: [], top: ["a", "b"], children: ["a": ["two"], "b": ["one"]])
        let undo = original.inverse(moved, after: nested)
        precondition(undo?.hostID == "a" && undo?.order == ["one", "two"])
        let cascade = original.drop(source: "a", over: "b", fraction: 0.5, dx: 0)!
        let promoted = SidebarFolds.Tree(rows: [], top: ["b", "one", "two"], children: ["b": ["a"]])
        precondition(original.inverse(cascade, after: promoted) == nil)
        print("Pin ordering, leaf moves, stale snapshots and group promotion passed")
    }

    // Keep the test windows outside every display even when AppKit constrains
    // a new window to the screen containing the previous one.
    final class OffscreenWindow: NSWindow {
        override func constrainFrameRect(_ rect: NSRect, to screen: NSScreen?) -> NSRect { rect }
    }

    static func occludedChats() async throws {
        let model = AppModel()
        let one = Nav(), two = Nav()
        let a = window(one, model: model), b = window(two, model: model)
        let manager = NotificationManager.shared
        defer {
            manager.syncMacActivityState(activeOverride: false)
            a.close()
            b.close()
        }
        try await waitUntil("Offscreen windows are still exposed") {
            a.isVisible && b.isVisible && !a.occlusionState.contains(.visible) && !b.occlusionState.contains(.visible)
        }
        for (window, chat) in [(a, "one"), (b, "two")] {
            manager.updateWindowState(windowID: MacWindows.windowID(for: window),
                                      focusedSession: chat, visibleSessions: [chat])
        }
        manager.syncMacActivityState(activeOverride: true)
        precondition(MacWindows.hasVisibleChatWindow(), "App reopen lost an ordered window")
        precondition(manager.activelyVisibleSessionIDs.isEmpty && !manager.isSessionActivelyVisible("one"))
        precondition(!manager.isWindowActive(MacWindows.windowID(for: b)))
        print("Occluded windows remained open without reading their conversations")
    }

    static func window(_ nav: Nav, model: AppModel) -> NSWindow {
        let frame = NSRect(x: -24000, y: -24000, width: 820, height: 600)
        let window = OffscreenWindow(contentRect: frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        nav.appModel = model
        nav.split = true
        MacWindows.bind(window: window, nav: nav, model: model)
        let root = NSHostingView(rootView: ChatWebView(host: nav.rootHost)
            .modifier(FindOverlay(host: nav.rootHost, identity: "second")))
        root.frame = NSRect(origin: .zero, size: frame.size)
        window.contentView = root
        window.setFrameOrigin(frame.origin)
        window.orderBack(nil)
        return window
    }

    static func selectionMenu(_ host: ChatWebHost) async throws {
        let web = host.webView
        let selected = try await web.evaluateJavaScript("""
            (() => {
                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                while (walker.nextNode()) {
                    const node = walker.currentNode;
                    const i = node.data.indexOf('Result: navigationfixture');
                    if (i < 0) continue;
                    const range = new Range();
                    range.setStart(node, i);
                    range.setEnd(node, i + 6);
                    const selection = getSelection();
                    selection.removeAllRanges();
                    selection.addRange(range);
                    node.parentElement.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, cancelable:true}));
                    return selection.toString();
                }
                return '';
            })()
            """)
        precondition(selected as? String == "Result")
        try await waitUntil("No selection actions from WebKit") { web.canReplySelection }
        let event = NSEvent.mouseEvent(with: .rightMouseDown, location: .zero, modifierFlags: [],
                                       timestamp: ProcessInfo.processInfo.systemUptime,
                                       windowNumber: web.window!.windowNumber, context: nil, eventNumber: 1,
                                       clickCount: 1, pressure: 1)!
        let menu = NSMenu()
        let copy = NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "")
        let lookup = NSMenuItem(title: "Look Up", action: nil, keyEquivalent: "")
        menu.addItem(copy)
        menu.addItem(lookup)
        web.willOpenMenu(menu, with: event)
        precondition(menu.items.suffix(2).elementsEqual([copy, lookup]))
        precondition(menu.items.filter { $0.title == "Reply" }.count == 1)
        menu.performActionForItem(at: menu.indexOfItem(withTitle: "Reply"))
        let editor = host.composer!
        try await waitUntil("Menu reply did not reach the editor") { editor.state.annotations.count == 1 }
        precondition(editor.state.annotations[0].excerpt == "Result")
        editor.clearDraft()
        print("Selected text reached the editor through the WebKit and AppKit Reply menu")
    }

    static func transcriptActions(_ host: ChatWebHost) async throws {
        let supportsLanding = try await host.webView.evaluateJavaScript(
            "typeof window.SwarmChat?.scrollToItem === 'function'")
        if supportsLanding as? Bool == true {
            let landing = try await host.webView.evaluateJavaScript("""
                window.SwarmChat.scrollToItem('answer', false) && !window.SwarmChat.scrollToItem('missing', false)
                """)
            precondition(landing as? Bool == true, "Exact message landing failed")
            print("Exact message landing and missing item detection passed")
        }

        let supportsActions = try await host.webView.evaluateJavaScript(
            "window.SwarmChat?.supportsConnectionActions === true")
        guard supportsActions as? Bool == true else { return }
        var actions: [String] = []
        host.onConnectionAction = { actions.append($0) }
        host.otherRouteTitle = "Alternate"
        defer {
            host.deliver(["type": "patch", "sessionId": "second", "connection": ""])
            host.onConnectionAction = nil
            host.otherRouteTitle = nil
        }
        func tapButtons(_ notice: String, count: Int) async throws {
            host.deliver(["type": "patch", "sessionId": "second", "connection": notice])
            let buttons = try await host.webView.evaluateJavaScript("""
                (() => {
                    const buttons = [...document.querySelectorAll('#conn-pill button')];
                    for (const button of buttons) button.click();
                    return buttons.length;
                })()
                """)
            precondition(buttons as? Int == count, "Unexpected number of connection actions")
        }
        try await tapButtons("Can’t reach Hub", count: 2)
        try await waitUntil("Connection route actions did not reach native code") {
            actions == ["retryConnection", "switchRoute"]
        }
        try await tapButtons("Sign In Required", count: 1)
        try await waitUntil("Sign-in action did not reach native code") { actions.last == "openSettings" }
        print("WebKit reconnect, alternate route and settings actions passed")
    }

    static func windows(_ directory: URL) async throws {
        let model = AppModel()
        let one = Nav(), two = Nav()
        let a = window(one, model: model), b = window(two, model: model)
        defer { a.close(); b.close() }
        precondition(MacWindows.nav(for: a) === one && MacWindows.nav(for: b) === two)
        precondition(MacWindows.swipeController(for: a) != nil &&
                     MacWindows.swipeController(for: a) !== MacWindows.swipeController(for: b))
        let context = CommandContext(nav: one, model: model, openWindow: nil, target: nil)
        _ = Cmd.searchMessages.run(context)
        precondition(one.keys.palette?.messagesOnly == true)
        _ = Cmd.commandCenter.run(context)
        precondition(one.keys.palette?.messagesOnly == false)
        _ = Cmd.commandCenter.run(context)
        precondition(one.keys.palette == nil)
        precondition(WindowLaunch(session: "first") != WindowLaunch(session: "first"))
        let search = WindowLaunch(session: "first", message: "answer", searchQuery: "navigationfixture")
        let restored = try JSONDecoder().decode(WindowLaunch.self, from: JSONEncoder().encode(search))
        precondition(restored.message == "answer" && restored.searchQuery == "navigationfixture")
        precondition(WindowLaunch(session: "first", searchQuery: "first").searchQuery == nil)
        model.sessions = ["first", "second"].map {
            SessionSummary(id: $0, title: $0, working: false, waitingOnYou: false,
                           pin: "toplevel", updated: 1, preview: "")
        }
        model.boardIDs = ["first": "editor"]
        model.setBoardRetired(["old": "editor"])
        let old = one.target(from: "old", message: "reply")!
        precondition(old.session == "first" && old.lookupID == "sh~old~reply")
        precondition(old.matches(Item(id: old.lookupID, ord: -1, kind: "agent"), in: "editor"))
        precondition(!old.matches(Item(id: "reply", ord: 1, kind: "agent"), in: "editor"))
        precondition(one.target(from: "first", message: "reply")?.lookupID == "reply")
        model.boardIDs = [:]
        model.setBoardRetired([:])
        one.keys.feedback.show("Saved")
        one.keys.feedback.show("Earlier messages", label: "Keep Searching", navigation: true) {
            fatalError("An old lookup survived navigation")
        }
        one.open("first")
        precondition(one.keys.feedback.first?.text == "Saved")
        one.keys.feedback.dismiss(one.keys.feedback.first!.id)
        precondition(one.keys.feedback.first == nil, "An older lookup is still queued")
        two.open("second")
        one.open("peer")
        precondition(one.current == "first" && one.paneMember == "peer" && two.current == "second")
        precondition(one.detachablePane?.session == "peer")
        one.paneCoversMain = true
        precondition(one.windowVisibleSessionIDs == ["peer"])
        one.paneCoversMain = false
        one.keys.paneFocused = true
        let rightHost = one.paneHost
        one.syncPaneHostVisibility()
        precondition(one.activeFinder === rightHost.finder)
        one.pane = .members
        precondition(one.activeFinder == nil)
        one.pane = .member("peer")
        one.keys.paneFocused = false
        precondition(one.activeFinder === one.rootHost.finder)
        let memberMenu = AgentMenu.items(id: "peer", model: model, nav: one, inChat: true)
        guard let find = memberMenu.navigation.first(where: { $0.title == "Find in Chat" }) else {
            preconditionFailure("The member menu cannot search its transcript")
        }
        find.perform()
        precondition(one.keys.paneFocused && rightHost.finder.visible && !one.rootHost.finder.visible)
        rightHost.finder.close()
        one.open("second")
        one.goBackMain()
        precondition(one.current == "first" && two.current == "second" && !two.canGoBackMain)
        one.goForwardMain()
        precondition(one.current == "second" && two.current == "second")
        let prior = one.mainHistory.entries.firstIndex(of: .chat("first"))!
        precondition(one.mainHistoryTitle(.chat("first")) == "first")
        one.selectMainHistory(index: prior, entry: .chat("peer"))
        precondition(one.current == "second", "A stale menu redirected the main chat")
        one.selectMainHistory(index: prior, entry: .chat("first"))
        precondition(one.current == "first" && two.current == "second" && one.canGoForwardMain)
        one.goForwardMain()
        precondition(one.current == "second" && !one.canGoForwardMain)
        model.agentStates.report("first", working: true, pose: nil, asking: true)
        _ = Cmd.nextWaiting.run(context)
        precondition(one.current == "first" && one.keys.waitingSession == "first")
        precondition(two.current == "second" && two.keys.waitingSession == nil)
        one.open("second")
        precondition(one.keys.waitingSession == nil)
        print("Two AppKit windows, pane routing, history and swipe ownership passed")

        let host = one.rootHost
        for chat in [host, two.rootHost] {
            model.drafts.register(chat)
            chat.setSession(sessionId: "second", title: "Second", state: "idle", working: false, loading: false,
                        placeholder: "Reply", question: nil, error: nil, readOnly: false, readOnlyText: "",
                        isWorker: false, model: nil, models: [],
                        items: [Item(id: "m", ord: 1, kind: "user", text: "navigationfixture", ts: 10),
                                Item(id: "answer", ord: 2, kind: "agent", text: "Result: navigationfixture", ts: 12)],
                        peers: [], peerStates: [:], peerLookFor: { _ in fatalError("Unexpected peer") },
                        hasOlder: false, draft: "")
        }
        let arrived = OSAllocatedUnfairLock(initialState: false)
        let before = withObservationTracking {
            host.presentedSession
        } onChange: {
            arrived.withLock { $0 = true }
        }
        precondition(before == nil)
        try await waitUntil("the real transcripts did not mount") {
            host.presentedSession == "second" && two.rootHost.presentedSession == "second"
        }
        precondition(arrived.withLock { $0 }, "Pending navigation missed the first WebKit transcript")
        print("Cold navigation received the transcript arrival event")
        precondition(one.activeFinder === host.finder)
        one.activeFinder?.show()
        try await waitUntil("native Find did not mount") { findField(in: a.contentView!) != nil }
        let field = findField(in: a.contentView!)!
        precondition(a.makeFirstResponder(field))
        field.setMarkedText("test", selectedRange: NSRange(location: 4, length: 0),
                            replacementRange: NSRange(location: NSNotFound, length: 0))
        precondition(field.hasMarkedText())
        field.cancelOperation(nil)
        precondition(host.finder.visible && !two.rootHost.finder.visible)
        precondition(!field.hasMarkedText() && field.string.isEmpty)
        field.cancelOperation(nil)
        precondition(!host.finder.visible)
        print("Isolated native Find field and input method cancellation passed")

        let restingInset = host.effectiveTopInset
        host.finder.show()
        try await waitUntil("Find covered the first line") { host.effectiveTopInset > restingInset }
        host.finder.query = "neverappearsinthisdocument"
        try await waitUntil("missing text not reported") { host.finder.count == "0" }
        host.finder.query = "navigationfixture"
        try await waitUntil("visible message not found") { host.finder.count != "0" }
        let modern = try await host.webView.evaluateJavaScript("typeof window.ChatFind?.find === 'function'")
        if modern as? Bool == true {
            try await waitUntil("expected two distinct matches") { host.finder.count == "1/2" }
            host.finder.step(1)
            try await waitUntil("next match failed") { host.finder.count == "2/2" }
            host.finder.step(1)
            try await waitUntil("next did not wrap") { host.finder.count == "1/2" }
            host.finder.step(-1)
            try await waitUntil("previous did not wrap") { host.finder.count == "2/2" }
            print("Transcript Find counts, stepping and wrapping passed")
        } else {
            precondition(host.finder.count.isEmpty)
            print("WebKit Find fallback passed")
        }
        host.finder.close()
        precondition(!host.finder.visible && host.finder.query.isEmpty)
        precondition(host.effectiveTopInset == restingInset)
        print("Bundled WebKit transcript, missing and present Find matches passed")
        try await selectionMenu(host)
        try await transcriptActions(host)

        let sibling = two.rootHost.composer!
        model.drafts.publish("first edit", for: "second", from: host)
        precondition(sibling.text == "first edit")
        sibling.configure(sibling.config, draft: "independent input")
        model.drafts.publish("second edit", for: "second", from: host)
        precondition(sibling.text == "independent input")
        sibling.configure(sibling.config, draft: "second edit")
        let send = model.drafts.beginSend("second", text: "second edit", hasAttachments: false, from: host)
        precondition(sibling.text.isEmpty)
        model.drafts.resolve(send)
        print("Cross-window draft updates, conflict protection and clearing on send passed")

        let pending = NotificationConstants.pendingDraftsKey
        func recover(_ text: String, in session: String) {
            UserDefaults.standard.set([session: text], forKey: pending)
            model.consumePendingNotificationDrafts()
            precondition(UserDefaults.standard.object(forKey: pending) == nil)
        }
        recover("Lock screen reply", in: "second")
        precondition(sibling.text == "Lock screen reply" && host.composer!.text == sibling.text)
        recover("Another answer", in: "second")
        precondition(sibling.text == "Lock screen reply\nAnother answer")
        sibling.configure(sibling.config, draft: "Window edit")
        recover("Reply to a different chat", in: "third")
        precondition(sibling.text == "Window edit" && model.drafts["third"] == "Reply to a different chat")
        recover("Separate copy", in: "second")
        recover("Separate copy", in: "second")
        let copies = model.drafts.recoverable("second")
        precondition(copies.map(\.text) == ["Separate copy"])
        let review = "Review Unconfirmed Messages…"
        precondition(AgentMenu.items(id: "second", model: model, nav: one).navigation.contains { $0.title == review })
        precondition(sibling.text == "Window edit" && host.composer!.text == "Lock screen reply\nAnother answer")
        model.drafts.resolve(copies[0].id)
        precondition(!AgentMenu.items(id: "second", model: model, nav: one).navigation.contains { $0.title == review })
        sibling.configure(sibling.config, draft: host.composer!.text)
        model.drafts.publish("", for: "second")
        precondition(sibling.text.isEmpty && host.composer!.text.isEmpty)
        print("Notification replies updated only matching drafts and preserved divergent input")

        // A file import temporarily prevents the first editor from accepting
        // shared text. Sending that file must not delete the other draft.
        let importURL = directory.appendingPathComponent("import.txt")
        try Data("sample".utf8).write(to: importURL, options: .withoutOverwriting)
        let other = "Editing during import"
        var fileSend: String?
        host.onAction = { [weak host] action in
            switch action {
            case .send(let text, _, let files):
                precondition(text.isEmpty && files.count == 1)
                fileSend = model.drafts.beginSend("second", text: text, hasAttachments: true, from: host)
            case .draftChanged(let session, let text):
                model.drafts.publish(text, for: session, from: host)
            default: break
            }
        }
        host.composer!.prepareFiles([importURL])
        precondition(host.composer!.attachmentLoads == 1)
        model.drafts.publish(other, for: "second")
        precondition(host.composer!.text.isEmpty && sibling.text == other)
        try await waitUntil("File import did not finish") { host.composer!.state.attachments.count == 1 }
        host.composer!.submit("steer")
        precondition(fileSend != nil && sibling.text == other && model.drafts["second"] == other)
        precondition(DraftStore()["second"] == other, "Sending an attachment erased the other editor's draft")
        model.drafts.resolve(fileSend!)
        model.drafts.publish("", for: "second")
        host.onAction = nil
        print("Concurrent import and send preserved the other window's text on disk and in its editor")

        let memo = Attachment(name: "memo.txt", mime: "text/plain", data: Data("shared memo".utf8))
        precondition(host.composer!.addFiles([memo]) == 1)
        precondition(model.drafts.hasDraft("second"))
        let relaunch = DraftStore()
        precondition(relaunch.hasDraft("second") && !relaunch.consumeMissingFiles("second"))
        precondition(sibling.state.attachments.first?.attachment.data == memo.data,
                     "The second window is missing a file in the same draft")
        precondition(sibling.addFiles([memo]) == 0 && sibling.state.attachments.count == 1)
        sibling.clearDraft()
        precondition(host.composer!.state.attachments.isEmpty, "Clearing left a stale file in the other window")
        precondition(!model.drafts.hasDraft("second") && !DraftStore().hasDraft("second"))
        precondition(relaunch.consumeMissingFiles("second"))
        precondition(!relaunch.hasDraft("second") && !relaunch.consumeMissingFiles("second"))
        print("Attachment-only drafting, cross-window clearing and a single relaunch warning passed")

        let recordings = VoiceDrafts.shared
        let recording = recordings.begin(chat: "second", cloud: false, context: false, language: "")
        recordings.endCapture(recording)
        recordings.handOver(recording, result: .init(text: "Voice note", audioPath: nil))
        let voiceFile = directory.appendingPathComponent("voice.json")
        let voiceStore = DraftStore(file: voiceFile)
        voiceStore.register(host)
        model.drafts.publish("previous account", for: "second", from: two.rootHost)
        precondition(host.composer?.text.isEmpty == true, "A previous draft store modified a reassigned editor")
        model.drafts.publish("", for: "second", from: two.rootHost)
        print("Draft store changes isolate reused editors")
        host.onAction = { [weak host] action in
            if case .draftChanged(let session, let text) = action {
                voiceStore.publish(text, for: session, from: host)
            }
        }
        host.composer?.handleVoiceEvent(["kind": "final", "text": "Voice note", "draftId": recording])
        precondition(DraftStore(file: voiceFile)["second"] == "Voice note")
        precondition(voiceStore.insertedRecordings.isEmpty)
        model.drafts.register(host)
        print("Dictated text is on disk immediately after the composer acknowledges it")

        // Check the native bridge's dispatch boundary without opening a microphone.
        let editor = host.composer!
        var requests: [(String, String)] = []
        host.onAction = { action in
            if case .send(let text, let mode, _) = action { requests.append((text, mode)) }
        }
        func queueWhileFinishing() {
            editor.clearDraft()
            editor.state.voicePhase = .recording
            editor.handleVoiceEvent(["kind": "finalizing", "mode": "stop"])
            host.sendCommand("submitQueue")
            precondition(editor.queuedDictationRevision == editor.draftRevision)
        }
        queueWhileFinishing()
        editor.handleVoiceEvent(["kind": "final", "mode": "stop", "text": "Final transcript"])
        precondition(requests.count == 1 && requests[0] == ("Final transcript", "queue"))
        queueWhileFinishing()
        editor.handleVoiceEvent(["kind": "final", "mode": "stop", "text": ""])
        precondition(requests.count == 1 && editor.queuedDictationRevision == nil)
        queueWhileFinishing()
        host.setHidden(true)
        host.setHidden(false)
        editor.handleVoiceEvent(["kind": "final", "mode": "stop", "text": "Keep as draft"])
        precondition(requests.count == 1 && editor.text == "Keep as draft")
        host.onAction = nil
        print("Explicit queue, empty transcription and hidden composer checks passed")

        let file = directory.appendingPathComponent("note.txt")
        try Data("hello".utf8).write(to: file, options: .withoutOverwriting)
        let batch = await ImagePrep.fileBatch([directory, file])
        precondition(batch.files.count == 1 && batch.reasons.contains("Folders can’t be attached"))
        let firstConfig = ComposerConfig(screen: .chat, sessionId: "first")
        let secondConfig = ComposerConfig(screen: .chat, sessionId: "second")
        let region = DraftAnnotation(kind: .region, source: .init(kind: "pdf", label: "Notes"),
                                     rect: .init(x: 0, y: 0, w: 0.5, h: 0.5),
                                     attachmentName: "region.jpg", note: "Keep this note")
        let previous = AnnotationCodec.compose(annotations: [region], body: "Draft")
        editor.configure(firstConfig, draft: previous)
        precondition(editor.state.annotations.first?.note == region.note)
        precondition(!editor.canSubmitAttachments(editor.state.annotations))
        editor.configure(firstConfig, draft: "editing")
        precondition(!editor.restoreSend(text: "other", files: batch.files))
        precondition(editor.text == "editing")
        editor.clearDraft()
        precondition(editor.restoreSend(text: "failed", files: batch.files))
        precondition(editor.text == "failed" && editor.state.attachments.count == 1)
        precondition(editor.addFiles(batch.files) == 0)
        editor.configure(secondConfig, draft: "")
        precondition(editor.state.attachments.isEmpty)
        editor.configure(firstConfig, draft: "failed")
        precondition(editor.state.attachments.count == 1)
        editor.clearDraft()
        editor.prepareFiles([file])
        precondition(!editor.canSubmitAttachments([]))
        editor.configure(secondConfig, draft: "")
        precondition(editor.canRestoreSend)
        MacWindows.closeWindowSafely(b)
        precondition(!b.isVisible && a.isVisible && MacWindows.nav(for: a) === one)
        print("Editor safety, attachment restoration, in-flight import guard and sibling window close passed")
    }

    static func findField(in view: NSView) -> NSTextView? {
        if let field = view as? NSTextView, field.accessibilityIdentifier() == "find-input" { return field }
        for child in view.subviews {
            if let field = findField(in: child) { return field }
        }
        return nil
    }

    static func waitUntil(_ failure: String, _ test: () -> Bool) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(15)
        while !test() {
            if clock.now >= deadline { fatalError(failure) }
            try await Task.sleep(for: .milliseconds(30))
        }
    }
}
