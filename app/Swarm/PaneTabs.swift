import AgentixCore
import SwiftUI
import WebKit

// Persisted web pages per conversation scope (`Nav.tabs` + `Nav.webTabs`) with an LRU pool
// (`Nav.livePages`) keeping up to 4 `WebPage` instances alive across Overview <-> Webpage transitions.
//
// A localhost address is a server on the main machine (or the tab's `node`): it opens through
// the Hub's ports site, which keeps the machine, port and sign-in in cookies, so such a tab gets
// a cookie store of its own and `url` keeps showing the localhost address; inside any such page the
// Hub turns other localhost addresses into `/__port/<port>/…` on the same site
// (`a port-proxy service`). A `file://` address (an HTML, PDF or SVG file) opens the same
// way but through swarmd's `/__fs/open` instead, which reads it from the runner on the machine that has
// the file (`node`, which swarmd names when the app asks for it). Both addresses are worked out in
// Packages/AgentixCore/Sources/AgentixCore/PageRoute.swift.

@Observable @MainActor
final class WebTab: Identifiable {
    let id: UUID
    var url: URL?
    var title: String
    /// The machine a localhost or `file://` address is on; nil is the main machine.
    let node: String?
    /// Active region-capture mode over this webpage (toggled from the top/bottom bar).
    var capturingRegion = false
    /// Current non-empty DOM text selection inside this webpage (synced by `agentixSelection`).
    var selectedText: PreviewTextSelection?
    /// True when the user has typed or started voice inside this tab's inline `Reply` capsule.
    var hasActiveInlineReply = false
    var isInlineReplyFocused = false
    /// Only auto-focus `InlineReplyAnchor` on a fresh selection, never when scrolling an existing
    /// selection back into view while the user is typing in the main chat composer.
    var shouldAutoFocusSelection = false
    @ObservationIgnored private var lastSeenSelectionKey: String?
    /// Live viewport scroll offset synced on scroll so pinned region marks move with webpage content.
    var liveScrollOrigin: CGPoint = .zero
    /// Monotonically incremented on navigation, reload, drop, or disappear to invalidate in-flight async captures.
    @ObservationIgnored var navigationRevision: Int = 0
    @ObservationIgnored private var made: WebPage?
    @ObservationIgnored private var selectionHandler: WebSelectionHandler?
    /// Bumped when the page is made again in another cookie store.
    private var version = 0
    /// The machine port the page shows, while it is a localhost page.
    @ObservationIgnored private(set) var remotePort: Int?
    @ObservationIgnored private var navigationBase: String?
    @ObservationIgnored private var madeRemote = false

    /// The page as it last looked on screen, shown over the web view while it comes back (a
    /// re-attached page repaints, a dropped or cold page loads) so switching chats never shows a
    /// white or half-loaded pane. Kept on disk so it also covers the first load after a relaunch.
    private(set) var shot: PlatformImage?
    @ObservationIgnored private var shotLoaded = false
    /// Where the page was scrolled when `shot` was taken, restored after a cold load.
    @ObservationIgnored var scrollY: Double = 0
    @ObservationIgnored private var lastCapturedURL: URL?
    @ObservationIgnored private var lastCapturedScrollY: Double = -1
    /// When the page last left the screen; a page away longer than `staleAfter` reloads behind
    /// its snapshot when it comes back.
    @ObservationIgnored var hiddenSince: Date?
    static let staleAfter: TimeInterval = 300

    private static let shotCache: NSCache<NSUUID, PlatformImage> = {
        let cache = NSCache<NSUUID, PlatformImage>()
        cache.countLimit = 24
        return cache
    }()

    init(id: UUID = UUID(), url: URL?, node: String? = nil, title: String = "", scrollY: Double = 0) {
        self.id = id
        self.url = url
        self.node = node
        self.title = title
        self.scrollY = scrollY
    }

    /// The decoded snapshot in memory (never performs synchronous disk I/O during SwiftUI body evaluation).
    var snapshot: PlatformImage? {
        shot ?? Self.shotCache.object(forKey: id as NSUUID)
    }

    /// Loads the persisted snapshot from disk off the main thread on first demand.
    func loadSnapshotIfNeeded() {
        guard !shotLoaded else { return }
        shotLoaded = true
        if let cached = Self.shotCache.object(forKey: id as NSUUID) {
            if shot == nil { shot = cached }
            return
        }
        let file = shotFile
        let tabID = id
        Task.detached(priority: .userInitiated) { [weak self] in
            guard let data = try? Data(contentsOf: file), let image = PlatformImage(data: data) else { return }
            await MainActor.run {
                Self.shotCache.setObject(image, forKey: tabID as NSUUID)
                guard let self, self.shot == nil else { return }
                self.shot = image
            }
        }
    }

    private static let shotDir: URL = {
        let dir = URL.cachesDirectory.appending(path: "PageShots", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()
    private var shotFile: URL { Self.shotDir.appending(path: "\(id.uuidString).jpg") }

    /// Takes the snapshot of the page as it is on screen now. Only call it while the page is in
    /// the window (a detached web view renders blank). When `force` is false, skips if URL and
    /// scroll position have not changed since the last capture.
    func capture(force: Bool = true) {
        guard let made, !made.isLoading, let webView = Self.backingWebView(of: made),
              webView.window != nil, webView.bounds.width > 40, webView.bounds.height > 40 else { return }
        let currentURL = made.url
        if !force {
            Task { [weak self] in
                let y = (try? await made.callJavaScript("return window.scrollY || 0", contentWorld: .defaultClient) as? Double) ?? self?.scrollY ?? 0
                guard let self else { return }
                self.scrollY = y
                if currentURL == self.lastCapturedURL, abs(y - self.lastCapturedScrollY) < 1, self.shot != nil {
                    return
                }
                self.takeSnapshotNow(made: made, currentURL: currentURL, scrollY: y)
            }
            return
        }
        takeSnapshotNow(made: made, currentURL: currentURL, scrollY: scrollY)
        Task { [weak self] in
            if let y = try? await made.callJavaScript("return window.scrollY || 0", contentWorld: .defaultClient) as? Double {
                self?.scrollY = y
                self?.lastCapturedScrollY = y
            }
        }
    }

    private func takeSnapshotNow(made: WebPage, currentURL: URL?, scrollY: Double) {
        guard !made.isLoading, let webView = Self.backingWebView(of: made),
              webView.window != nil, webView.bounds.width > 40, webView.bounds.height > 40 else { return }
        let config = WKSnapshotConfiguration()
        config.afterScreenUpdates = false
        webView.takeSnapshot(with: config) { [weak self] image, _ in
            guard let self, let image else { return }
            self.shot = image
            self.shotLoaded = true
            self.lastCapturedURL = currentURL
            self.lastCapturedScrollY = scrollY
            Self.shotCache.setObject(image, forKey: self.id as NSUUID)
            let file = self.shotFile
#if os(macOS)
            if let cg = image.cgImage {
                Task.detached(priority: .utility) {
                    if let data = PlatformImage.jpegData(of: cg, compressionQuality: 0.75) { try? data.write(to: file, options: .atomic) }
                }
            }
#else
            Task.detached(priority: .utility) {
                if let data = image.jpegData(compressionQuality: 0.75) { try? data.write(to: file, options: .atomic) }
            }
#endif
        }
    }

    /// Removes the snapshot file when the tab is closed.
    func forgetSnapshot() {
        shot = nil
        shotLoaded = false
        lastCapturedURL = nil
        lastCapturedScrollY = -1
        Self.shotCache.removeObject(forKey: id as NSUUID)
        try? FileManager.default.removeItem(at: shotFile)
    }

    /// Whether the page has painted since it was put on screen: two animation frames run only
    /// while WebKit is rendering it. Gives up after `limit`.
    func painted(limit: Duration = .milliseconds(1500)) async {
        guard let made else { return }
        let done = Flag()
        Task {
            _ = try? await made.callJavaScript(
                "await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return 1",
                contentWorld: .defaultClient
            )
            done.set = true
        }
        let clock = ContinuousClock()
        let end = clock.now + limit
        while !done.set, clock.now < end, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(30))
        }
    }

    @MainActor private final class Flag { var set = false }

    var page: WebPage {
        _ = version
        if let made { return made }
        madeRemote = Self.remote(url, node: node) != nil
        let page = makePage(remote: madeRemote)
        if let url { page.load(URLRequest(url: loadURL(url))) }
        made = page
        return page
    }

    /// Goes to an address typed or picked for this tab.
    func open(_ url: URL) {
        self.url = url
        navigationRevision &+= 1
        capturingRegion = false
        resetSelectionState()
        let remote = Self.remote(url, node: node) != nil
        if let made, madeRemote == remote, !remote || navigationBase == API.configuredBase {
            made.load(URLRequest(url: loadURL(url)))
            return
        }
        made = nil
        version += 1
    }

    private func makePage(remote: Bool) -> WebPage {
        var config = WebPage.Configuration()
        if remote {
            config.websiteDataStore = WKWebsiteDataStore(forIdentifier: id)
#if os(macOS)
            let platform = "mac"
#else
            let platform = "ios"
#endif
            let script = WKUserScript(
                source: """
                (function(){
                  function apply(){
                    var r = document.documentElement;
                    if (!r) return;
                    r.dataset.agentix = "1";
                    r.dataset.platform = "\(platform)";
                  }
                  apply();
                  if (!document.documentElement) document.addEventListener("DOMContentLoaded", apply, { once: true });
                })();
                """,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            config.userContentController.addUserScript(script)
        }
        let handler = WebSelectionHandler { [weak self] next, scrollOrigin, offscreen, outside in
            guard let self else { return }
            if let scrollOrigin, self.liveScrollOrigin != scrollOrigin {
                self.liveScrollOrigin = scrollOrigin
            }
            if let next {
                let key = "\(next.before)|\(next.text)|\(next.after)"
                if key != self.lastSeenSelectionKey {
                    self.lastSeenSelectionKey = key
                    self.shouldAutoFocusSelection = true
                }
                if self.selectedText != next {
                    withAnimation(Motion.quick) { self.selectedText = next }
                }
            } else if outside {
                self.clearSelection()
            } else if self.hasActiveInlineReply || self.isInlineReplyFocused {
                // Keep the mounted inline Reply box intact while the user is focused, typing, or
                // recording (including iOS WKWebView focus transfer or off-screen scroll).
                return
            } else {
                self.shouldAutoFocusSelection = false
                if !offscreen {
                    self.lastSeenSelectionKey = nil
                    self.hasActiveInlineReply = false
                    self.isInlineReplyFocused = false
                }
                if self.selectedText != nil {
                    withAnimation(Motion.quick) { self.selectedText = nil }
                }
            }
        }
        selectionHandler = handler
        config.userContentController.add(handler, contentWorld: .defaultClient, name: "agentixSelection")
        config.userContentController.addUserScript(WKUserScript(
            source: Self.selectionObserverScript,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true,
            in: .defaultClient
        ))
        let page = WebPage(configuration: config)
        if remote { Self.enableSystemAppearance(on: page) }
        _ = page.customUserAgent
        if let webView = Self.backingWebView(of: page) {
            BugReport.watch(webView, name: "web")
        }
        return page
    }

    private static let selectionObserverScript = #"""
    (function(){
      if (window.__agentixSelInstalled) return;
      window.__agentixSelInstalled = true;
      var timer = null;
      var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, TEXTAREA: 1, SELECT: 1, OPTION: 1 };
      function hasVisibleBox(el) {
        if (!el || !el.getClientRects) return false;
        var rects = el.getClientRects();
        for (var i = 0; i < rects.length; i++) {
          if (rects[i].width >= 1 && rects[i].height >= 1) return true;
        }
        return false;
      }
      function isClippedZero(el, st) {
        if (st.fontSize === "0px") return true;
        if (st.clip && /^rect\(0px,\s*0px,\s*0px,\s*0px\)$/.test(st.clip)) return true;
        if (st.clipPath && /^inset\((50|100)%\)/.test(st.clipPath)) return true;
        var clips = st.overflow === "hidden" || st.overflow === "clip" || st.overflowX === "hidden" || st.overflowY === "hidden";
        if (clips) {
          var box = el.getBoundingClientRect();
          if (!box || box.width < 1 || box.height < 1) return true;
        }
        return false;
      }
      function isVisibleElement(el, stopAt) {
        var cur = el;
        while (cur && cur.nodeType === 1) {
          if (SKIP_TAGS[cur.tagName] || cur.hidden) return false;
          if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
          var st = window.getComputedStyle(cur);
          if (!st || st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || st.opacity === "0") return false;
          if (isClippedZero(cur, st) || !hasVisibleBox(cur)) return false;
          if (cur === stopAt) break;
          cur = cur.parentElement;
        }
        return hasVisibleBox(el);
      }
      function textNodeVisible(node, block) {
        var parent = node.parentElement;
        if (!parent || !isVisibleElement(parent, block)) return false;
        if (!node.nodeValue || !node.nodeValue.trim()) return true;
        var nr = document.createRange();
        nr.selectNodeContents(node);
        return hasVisibleBox(nr);
      }
      function visibleContext(block, range) {
        var before = "", after = "";
        var walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        var node;
        while ((node = walker.nextNode())) {
          var val = node.nodeValue;
          if (!val) continue;
          if (!textNodeVisible(node, block)) continue;
          var cStart = range.comparePoint(node, 0);
          var cEnd = range.comparePoint(node, val.length);
          if (cEnd < 0 || (cStart < 0 && cEnd === 0 && node !== range.startContainer)) {
            before += val;
            if (before.length > 160) before = before.slice(-160);
          } else if (cStart > 0 || (cStart === 0 && cEnd > 0 && node !== range.endContainer)) {
            after += val;
            if (after.length >= 96) break;
          } else {
            if (node === range.startContainer && range.startOffset > 0) {
              before += val.slice(0, range.startOffset);
            }
            if (node === range.endContainer && range.endOffset < val.length) {
              after += val.slice(range.endOffset);
              if (after.length >= 96) break;
            }
          }
        }
        return { before: before.slice(-72), after: after.slice(0, 72) };
      }
      var lastRange = null;
      var highlightSheet = null;
      var highlightRequested = false;
      var hasNotifiedSelection = false;
      var tapStart = null;
      var isPointerSelecting = false;
      var dragStartX = 0, dragStartY = 0;
      var dblTimer = null;
      function cancelDblTimer() {
        if (dblTimer) { clearTimeout(dblTimer); dblTimer = null; }
      }
      function ensureHighlightStyle() {
        var css = "::highlight(agentix-selection-reply){background-color:rgba(0,122,255,0.28);}"
          + "@media(prefers-color-scheme:dark){::highlight(agentix-selection-reply){background-color:rgba(10,132,255,0.44);}}"
          + "html.__agentix_sel_blur ::selection{background-color:transparent;}";
        try {
          if (document.adoptedStyleSheets && typeof CSSStyleSheet === "function") {
            if (!highlightSheet) {
              highlightSheet = new CSSStyleSheet();
              highlightSheet.replaceSync(css);
            }
            if (document.adoptedStyleSheets.indexOf(highlightSheet) === -1) {
              document.adoptedStyleSheets = document.adoptedStyleSheets.concat([highlightSheet]);
            }
            return;
          }
        } catch (_) {}
        if (document.getElementById("__agentix_sel_hl")) return;
        var st = document.createElement("style");
        st.id = "__agentix_sel_hl";
        st.textContent = css;
        (document.head || document.documentElement).appendChild(st);
      }
      function applyPersistentHighlight(active) {
        try {
          if (!window.CSS || !CSS.highlights || typeof Highlight === "undefined") return;
          if (active && lastRange && !lastRange.collapsed && lastRange.commonAncestorContainer && lastRange.commonAncestorContainer.isConnected) {
            ensureHighlightStyle();
            CSS.highlights.set("agentix-selection-reply", new Highlight(lastRange.cloneRange()));
            document.documentElement.classList.add("__agentix_sel_blur");
          } else {
            CSS.highlights.delete("agentix-selection-reply");
            document.documentElement.classList.remove("__agentix_sel_blur");
          }
        } catch (_) {}
      }
      window.__agentixSetSelectionHighlight = function(active) {
        highlightRequested = Boolean(active);
        if (highlightRequested) {
          if (!lastRange || lastRange.collapsed || !lastRange.commonAncestorContainer || !lastRange.commonAncestorContainer.isConnected) {
            var s = window.getSelection();
            if (s && !s.isCollapsed && s.rangeCount > 0) lastRange = s.getRangeAt(0).cloneRange();
          }
          applyPersistentHighlight(true);
        } else {
          applyPersistentHighlight(false);
        }
      };
      window.__agentixClearSelectionHighlight = function() {
        highlightRequested = false;
        hasNotifiedSelection = false;
        lastRange = null;
        applyPersistentHighlight(false);
      };
      function emit(){
        if (isPointerSelecting) return;
        var mh = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.agentixSelection;
        if (!mh) return;
        var sx = window.scrollX || 0, sy = window.scrollY || 0;
        var vw = window.innerWidth || 0, vh = window.innerHeight || 0;
        try {
          var sel = window.getSelection();
          if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
            if (highlightRequested && lastRange && !lastRange.collapsed && lastRange.commonAncestorContainer && lastRange.commonAncestorContainer.isConnected) {
              applyPersistentHighlight(true);
              return;
            }
            highlightRequested = false;
            lastRange = null;
            applyPersistentHighlight(false);
            mh.postMessage({ text: "", before: "", after: "", offscreen: false, scrollX: sx, scrollY: sy });
            return;
          }
          var text = String(sel.toString() || "").trim();
          if (!text) {
            highlightRequested = false;
            lastRange = null;
            applyPersistentHighlight(false);
            mh.postMessage({ text: "", before: "", after: "", offscreen: false, scrollX: sx, scrollY: sy });
            return;
          }
          var before = "", after = "";
          var rect = null;
          var anyVisible = false;
          try {
            var range = sel.getRangeAt(0);
            lastRange = range.cloneRange();
            var rects = range.getClientRects();
            var minLeft = Infinity, minTop = Infinity, maxRight = -Infinity, maxBottom = -Infinity;
            for (var ri = 0; ri < rects.length; ri++) {
              var rr = rects[ri];
              if (rr.width < 1 || rr.height < 4) continue;
              if (rr.bottom > 0 && rr.top < vh && rr.right > 0 && rr.left < vw) {
                anyVisible = true;
                if (rr.left < minLeft) minLeft = rr.left;
                if (rr.top < minTop) minTop = rr.top;
                if (rr.right > maxRight) maxRight = rr.right;
                if (rr.bottom > maxBottom) maxBottom = rr.bottom;
              }
            }
            if (anyVisible) {
              rect = { x: minLeft, y: minTop, w: Math.max(1, maxRight - minLeft), h: Math.max(1, maxBottom - minTop) };
            }
            if (!anyVisible) {
              var br = range.getBoundingClientRect();
              if ((br.width >= 1 || br.height >= 1) && br.bottom > 0 && br.top < vh && br.right > 0 && br.left < vw) {
                anyVisible = true;
                rect = { x: br.left, y: br.top, w: br.width, h: br.height };
              }
            }
            if (!anyVisible) {
              if (!highlightRequested) applyPersistentHighlight(false);
              mh.postMessage({ text: "", before: "", after: "", offscreen: true, scrollX: sx, scrollY: sy });
              return;
            }
            if (highlightRequested && !document.hasFocus()) applyPersistentHighlight(true);
            var node = range.commonAncestorContainer;
            var el = node && node.nodeType === 1 ? node : (node && node.parentElement);
            var block = (el && el.closest && el.closest("p,li,td,th,blockquote,pre,h1,h2,h3,h4,h5,h6,article,section,div")) || el;
            if (block && isVisibleElement(block, block)) {
              var ctx = visibleContext(block, range);
              before = ctx.before;
              after = ctx.after;
            }
          } catch (_) {
            before = "";
            after = "";
          }
          hasNotifiedSelection = true;
          mh.postMessage({ text: text.slice(0, 4000), before: before, after: after, rect: rect, offscreen: false, scrollX: sx, scrollY: sy });
        } catch (_) {}
      }
      function dismissOutside() {
        if (!highlightRequested && !lastRange && !hasNotifiedSelection) return;
        highlightRequested = false;
        hasNotifiedSelection = false;
        lastRange = null;
        applyPersistentHighlight(false);
        var mh = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.agentixSelection;
        if (mh) {
          mh.postMessage({ text: "", before: "", after: "", offscreen: false, outside: true, scrollX: window.scrollX || 0, scrollY: window.scrollY || 0 });
        }
      }
      document.addEventListener("touchstart", function(e){
        if (e.touches && e.touches.length === 1 && (highlightRequested || lastRange || hasNotifiedSelection)) {
          var t = e.touches[0];
          tapStart = { x: t.clientX, y: t.clientY, t: Date.now() };
        } else {
          tapStart = null;
        }
      }, { capture: true, passive: true });
      document.addEventListener("touchmove", function(e){
        if (!tapStart) return;
        if (!e.touches || e.touches.length !== 1) { tapStart = null; return; }
        var t = e.touches[0];
        if (Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y) >= 10) tapStart = null;
      }, { capture: true, passive: true });
      document.addEventListener("touchcancel", function(){ tapStart = null; }, { capture: true, passive: true });
      document.addEventListener("touchend", function(e){
        var s = tapStart;
        tapStart = null;
        if (!s || (Date.now() - s.t) >= 500) return;
        var t = e.changedTouches && e.changedTouches[0];
        if (t && Math.hypot(t.clientX - s.x, t.clientY - s.y) >= 10) return;
        dismissOutside();
      }, { capture: true, passive: true });
      document.addEventListener("mousedown", function(e){
        cancelDblTimer();
        dismissOutside();
        if (e.button === 0) {
          isPointerSelecting = true;
          dragStartX = e.clientX;
          dragStartY = e.clientY;
        }
      }, true);
      window.addEventListener("mouseup", function(e){
        if (!isPointerSelecting) return;
        isPointerSelecting = false;
        if (timer) { clearTimeout(timer); timer = null; }
        var inPlace = Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) <= 3;
        if (inPlace && e.detail === 2) {
          cancelDblTimer();
          dblTimer = setTimeout(function(){ dblTimer = null; emit(); }, 200);
        } else {
          emit();
        }
      }, true);
      document.addEventListener("dragend", function(){
        if (!isPointerSelecting) return;
        isPointerSelecting = false;
        emit();
      }, true);
      document.addEventListener("selectionchange", function(){
        if (isPointerSelecting || dblTimer) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(emit, 120);
      });
      window.addEventListener("focus", function(){
        highlightRequested = false;
        applyPersistentHighlight(false);
      });
      window.addEventListener("scroll", function(){
        if (isPointerSelecting) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(emit, 40);
      }, { passive: true });
      emit();
    })();
    """#

    /// Silently matches the best overlapping DOM element inside a normalized `[0, 1]` viewport box
    /// using `elementsFromPoint` grid sampling (fast on arbitrary DOM sizes) with a strict 400 ms
    /// timeout so a busy or non-DOM page never stalls region screenshot delivery.
    func probeDOMHint(in normalizedRect: CGRect) async -> String? {
        guard let made else { return nil }
        let js = #"""
        (function(nx, ny, nw, nh) {
          var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
          var bl = nx * vw, bt = ny * vh, br = (nx + nw) * vw, bb = (ny + nh) * vh;
          var bw = Math.max(1, br - bl), bh = Math.max(1, bb - bt);
          var bArea = bw * bh;
          var seen = typeof Set === "function" ? new Set() : null;
          var candidates = [];
          function addEl(el) {
            if (!el || el.nodeType !== 1 || el === document.body || el === document.documentElement) return;
            if (seen) {
              if (seen.has(el)) return;
              seen.add(el);
            }
            candidates.push(el);
          }
          if (typeof document.elementsFromPoint === "function") {
            var fracs = [0.15, 0.5, 0.85];
            for (var yi = 0; yi < fracs.length; yi++) {
              for (var xi = 0; xi < fracs.length; xi++) {
                var px = Math.min(vw - 1, Math.max(0, bl + bw * fracs[xi]));
                var py = Math.min(vh - 1, Math.max(0, bt + bh * fracs[yi]));
                var stack = document.elementsFromPoint(px, py) || [];
                for (var si = 0; si < stack.length && si < 8; si++) {
                  addEl(stack[si]);
                }
              }
            }
          }
          var best = null, bestScore = 0.12;
          for (var i = 0; i < candidates.length; i++) {
            var el = candidates[i];
            var r = el.getBoundingClientRect();
            if (r.width < 4 || r.height < 4 || r.right < bl || r.left > br || r.bottom < bt || r.top > bb) continue;
            var ix = Math.max(0, Math.min(br, r.right) - Math.max(bl, r.left));
            var iy = Math.max(0, Math.min(bb, r.bottom) - Math.max(bt, r.top));
            var inter = ix * iy;
            var union = bArea + r.width * r.height - inter;
            var iou = union > 0 ? inter / union : 0;
            if (iou > bestScore) { bestScore = iou; best = el; }
          }
          if (!best) return "";
          function cssPart(e) {
            var tag = (e.tagName || "div").toLowerCase();
            if (e.id && /^[A-Za-z_][\w-]*$/.test(e.id)) return tag + "#" + e.id;
            var cls = typeof e.className === "string"
              ? e.className.trim().split(/\s+/).filter(function(c){ return /^[A-Za-z_][\w-]*$/.test(c); }).slice(0, 2)
              : [];
            var out = tag + (cls.length ? "." + cls.join(".") : "");
            if (e.parentElement) {
              var sibs = Array.from(e.parentElement.children).filter(function(c){ return c.tagName === e.tagName; });
              if (sibs.length > 1) out += ":nth-of-type(" + (sibs.indexOf(e) + 1) + ")";
            }
            return out;
          }
          var selector = cssPart(best);
          if (best.parentElement && best.parentElement !== document.body && !best.id) {
            selector = cssPart(best.parentElement) + " > " + selector;
          }
          var txt = (best.getAttribute("aria-label") || best.getAttribute("alt") || best.innerText || "").replace(/\s+/g, " ").trim().slice(0, 48);
          return txt ? (selector + ' "' + txt + '"') : selector;
        })(nx, ny, nw, nh);
        """#
        let nx = Double(normalizedRect.minX)
        let ny = Double(normalizedRect.minY)
        let nw = Double(normalizedRect.width)
        let nh = Double(normalizedRect.height)
        return await withCheckedContinuation { cont in
            var resumed = false
            let finish: @MainActor (String?) -> Void = { value in
                guard !resumed else { return }
                resumed = true
                cont.resume(returning: value)
            }
            let jsTask = Task { @MainActor in
                let raw = try? await made.callJavaScript(
                    "return " + js,
                    arguments: ["nx": nx, "ny": ny, "nw": nw, "nh": nh],
                    contentWorld: .defaultClient
                ) as? String
                let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                finish(trimmed.isEmpty ? nil : trimmed)
            }
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(400))
                jsTask.cancel()
                finish(nil)
            }
        }
    }

    /// Identity of the currently live `WebPage`, used to discard stale async captures if the page is dropped or recreated.
    func currentPageObjectID() -> ObjectIdentifier? {
        made.map(ObjectIdentifier.init)
    }

    /// Source string attached to quotes and region captures from this tab (file path for `file://`, URL otherwise).
    var sourceLabel: String? {
        guard let url else { return nil }
        return url.isFileURL ? url.path : url.absoluteString
    }

    func setPersistentHighlight(_ active: Bool) {
        guard let made else { return }
        let js = active
            ? "window.__agentixSetSelectionHighlight?.(true)"
            : "window.__agentixSetSelectionHighlight?.(false)"
        Task {
            _ = try? await made.callJavaScript(js, contentWorld: .defaultClient)
        }
    }

    func resetSelectionState() {
        selectedText = nil
        hasActiveInlineReply = false
        isInlineReplyFocused = false
        shouldAutoFocusSelection = false
        lastSeenSelectionKey = nil
    }

    func clearSelection() {
        resetSelectionState()
        guard let made else { return }
        Task {
            _ = try? await made.callJavaScript(
                "window.__agentixClearSelectionHighlight?.(); window.getSelection()?.removeAllRanges();",
                contentWorld: .defaultClient
            )
        }
    }

    /// Captures the visible webpage viewport and crops a single expanded spotlight image around `normalizedRect`.
    func captureRegion(_ normalizedRect: CGRect) async -> Attachment? {
        guard let made, let webView = Self.backingWebView(of: made),
              webView.window != nil, webView.bounds.width > 4, webView.bounds.height > 4 else { return nil }
        let config = WKSnapshotConfiguration()
        config.afterScreenUpdates = false
        let image: PlatformImage? = await withCheckedContinuation { cont in
            webView.takeSnapshot(with: config) { img, _ in
                cont.resume(returning: img)
            }
        }
        guard let image, let cg = PreviewSpotlightRenderer.uprightCGImage(from: image) else { return nil }
        let filename = url?.isFileURL == true ? (url?.lastPathComponent ?? "page.jpg") : (url?.host() ?? "page")
        return PreviewSpotlightRenderer.render(source: cg, normalizedSelection: normalizedRect, filename: filename)
    }

    /// Enables `-apple-visual-effect: -apple-system-glass-material` on `WebPage`'s underlying
    /// `WKWebView` for trusted local (`ports.example.test`) pages only.
    private static func enableSystemAppearance(on page: WebPage) {
        _ = page.customUserAgent
        guard let webView = backingWebView(of: page) else { return }
        ChatWebHost.enableSystemAppearance(webView.configuration.preferences)
    }

    private static func backingWebView(of page: WebPage) -> WKWebView? {
        for child in Mirror(reflecting: page).children {
            if let wv = child.value as? WKWebView { return wv }
            let mirror = Mirror(reflecting: child.value)
            if mirror.displayStyle == .optional, let wv = mirror.children.first?.value as? WKWebView {
                return wv
            }
        }
        return nil
    }

    /// What the page loads for `url` (`PageRoute`): a localhost address through the ports site, a
    /// `file://` page through swarmd.
    private func loadURL(_ url: URL) -> URL {
        let base = API.configuredBase
        navigationBase = base
        return destination(url, base: base, forNavigation: true)
    }

    private func destination(_ url: URL, base: String, forNavigation: Bool = false) -> URL {
        guard let remote = Self.remote(url, node: node) else {
            if forNavigation { remotePort = nil }
            return url
        }
        // A `file://` page has no port of its own; only a localhost page shows one in its address.
        if forNavigation { remotePort = url.isFileURL ? nil : remote.port }
        return PageRoute.load(url, machine: remote.node, port: remote.port, token: remote.token, base: base)
    }

    /// The address to show for what the page has loaded: a ports-site page as its localhost address, a
    /// swarmd file as its `file://` address, and nil while a redirect from either is in flight.
    func shown(_ loaded: URL, from page: WebPage? = nil) -> URL? {
        if let page, page !== made { return nil }
        return PageRoute.shown(loaded, port: remotePort, base: navigationBase ?? API.configuredBase)
    }

    /// Where the system browser opens this tab: a localhost page through the ports site, a `file://`
    /// page through swarmd.
    var browserURL: URL? { url.map { destination($0, base: API.configuredBase) } }

    /// The host machine and sign-in for a localhost or `file://` address: `node` when the tab knows its
    /// machine, else the main machine from `/v1/meta`. The port is a localhost page's own; a `file://`
    /// page is read by the machine's runner, on its port.
    static func remote(_ url: URL?, node: String? = nil) -> (node: String, port: Int, token: String)? {
        guard let url else { return nil }
        let file = url.isFileURL
        guard file || (["http", "https"].contains(url.scheme ?? "")
              && ["localhost", "127.0.0.1", "::1", "0.0.0.0"].contains(url.host() ?? "")) else { return nil }
        let token = API.configuredToken
        guard !token.isEmpty else { return nil }
        guard let node = node ?? API.mainMachine else { return nil }
        return (node, file ? PageRoute.runnerPort : url.port ?? (url.scheme == "https" ? 443 : 80), token)
    }

    var isLive: Bool { made != nil }
    func drop() {
        navigationRevision &+= 1
        capturingRegion = false
        resetSelectionState()
        made = nil
    }
    /// Starts loading the page off screen, so its chat opens on a page that is already there.
    func warm() { _ = page }

    /// What the tab is called: a localhost or file page carries its machine's short name first ("gce / Channels"),
    /// since the same localhost address is a different server on each machine.
    var name: String {
        guard let machine = machineName else { return pageName }
        return "\(machine) / \(pageName)"
    }

    /// The short name of the machine a localhost or file page is on, nil for any other page.
    var machineName: String? {
        guard Self.remote(url, node: node) != nil, let machine = node ?? API.mainMachine else { return nil }
        return Self.shortMachine(machine)
    }

    /// A machine's short name, as localhost/file tabs show it: the part before the first hyphen, skipping a Mac
    /// model prefix ("cloud-vm" is gce, "work-laptop" is acme, "mac-mini" stays).
    static func shortMachine(_ machine: String) -> String {
        let parts = machine.split(separator: "-").map(String.init)
        guard parts.count > 1 else { return machine }
        if isMacModel(parts[0]) { return parts[1] }
        return parts[0]
    }

    private static func isMacModel(_ part: String) -> Bool {
        part.wholeMatch(of: /(?i)(macbook(pro|air)?|imac|macmini|macstudio|mbp)[0-9a-z]*/) != nil
    }

    private var pageName: String {
        if !title.isEmpty { return title }
        if let url, url.isFileURL { return url.lastPathComponent }
        if let host = url?.host() {
            if let port = url?.port { return "\(host):\(port)" }
            return host
        }
        return "New Page"
    }

    /// What the address field shows: the address without its scheme.
    var address: String {
        guard let url else { return "" }
        if url.isFileURL { return url.path }
        var s = url.absoluteString
        for prefix in ["https://", "http://"] where s.hasPrefix(prefix) { s = String(s.dropFirst(prefix.count)) }
        if url.path() == "/", url.query() == nil, s.hasSuffix("/") { s.removeLast() }
        return s
    }

    /// What was typed into the address field, as an address: a host gets a scheme (plain http for
    /// localhost and bare IPs), anything else is a web search.
    static func address(_ typed: String) -> URL? {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if let url = URL(string: text), let scheme = url.scheme, ["http", "https"].contains(scheme), url.host() != nil { return url }
        if let url = URL(string: text), url.isFileURL { return url }
        if text.hasPrefix("/") { return URL(fileURLWithPath: text) }
        let host = text.split(separator: "/").first.map(String.init) ?? text
        let local = host.hasPrefix("localhost") || host.hasPrefix("127.") || host.first?.isNumber == true
        if !text.contains(" "), local || host.contains(".") {
            return URL(string: (local ? "http://" : "https://") + text)
        }
        var search = URLComponents(string: "https://www.google.com/search")!
        search.queryItems = [URLQueryItem(name: "q", value: text)]
        return search.url
    }
}

private struct SavedTabs: Codable {
    var tabs: [String: [Nav.Pane]]
    var web: [String: SavedWeb]
}

private struct SavedWeb: Codable {
    var url: URL?
    var node: String?
    var title: String
    var scrollY: Double?
}

extension Nav {
    /// At most this many web pages stay loaded; the rest reload (behind their snapshot) when
    /// picked again. Each chat keeps its own pages, so the pool spans several chats.
#if os(macOS)
    static let livePages = 10
#else
    static let livePages = 6
#endif

    static func loadTabs() -> (tabs: [String: [Pane]], web: [UUID: WebTab]) {
        guard let data = UserDefaults.standard.data(forKey: API.localKey("paneTabs")),
              let saved = try? JSONDecoder().decode(SavedTabs.self, from: data) else { return ([:], [:]) }
        var web: [UUID: WebTab] = [:]
        for (key, value) in saved.web {
            guard let id = UUID(uuidString: key) else { continue }
            web[id] = WebTab(id: id, url: value.url, node: value.node, title: value.title, scrollY: value.scrollY ?? 0)
        }
        let tabs = saved.tabs.mapValues { list in
            list.filter {
                if case .web(let id) = $0 { return web[id] != nil }
                return false
            }
        }
        return (tabs, web)
    }

    func saveTabs() {
        guard serverScope == API.serverScope else { return }
        let saved = SavedTabs(
            tabs: tabs.filter { !$0.value.isEmpty },
            web: Dictionary(uniqueKeysWithValues: webTabs.map { ($0.key.uuidString, SavedWeb(url: $0.value.url, node: $0.value.node, title: $0.value.title, scrollY: $0.value.scrollY > 0 ? $0.value.scrollY : nil)) })
        )
        if let data = try? JSONEncoder().encode(saved) { UserDefaults.standard.set(data, forKey: API.localKey("paneTabs")) }
    }

    /// Stored pane entries for a conversation/swarm scope.
    func tabs(in scope: String) -> [Pane] { tabs[scope] ?? [] }

    /// Open webpages in order for a conversation/swarm scope.
    func webTabs(in scope: String) -> [WebTab] {
        tabs(in: scope).compactMap { entry in
            if case .web(let id) = entry { return webTabs[id] }
            return nil
        }
    }

    /// Finds an existing web tab in `scope` matching `url` + `node` by canonical key (or an
    /// existing blank `url == nil` tab when `url == nil`), skipping `excluding`.
    func existingWebTabID(for url: URL?, node: String?, in scope: String, excluding: UUID? = nil) -> UUID? {
        let mainMachine = API.mainMachine
        let targetKey = PaneTab.canonicalWebKey(url: url, node: node, mainMachine: mainMachine)
        var seen: Set<UUID> = []
        var candidates: [UUID] = []
        for tab in openPaneTabs(in: scope) {
            if case .web(let id) = tab, id != excluding, seen.insert(id).inserted {
                candidates.append(id)
            }
        }
        for entry in tabs(in: scope) {
            if case .web(let id) = entry, id != excluding, seen.insert(id).inserted {
                candidates.append(id)
            }
        }
        for id in candidates {
            guard let existing = webTabs[id] else { continue }
            if let targetKey {
                if PaneTab.canonicalWebKey(url: existing.url, node: existing.node, mainMachine: mainMachine) == targetKey {
                    return id
                }
            } else if existing.url == nil {
                return id
            }
        }
        return nil
    }

    /// Navigates `tab` to `url`, or switches directly to an existing tab in `scope` when that
    /// canonical URL is already open (closing `tab` if it was a fresh blank placeholder).
    func navigateWebTab(_ tab: WebTab, to url: URL, in scope: String?) {
        if let scope, !scope.isEmpty,
           let existingID = existingWebTabID(for: url, node: tab.node, in: scope, excluding: tab.id) {
            let wasBlank = tab.url == nil
            if wasBlank {
                var strip = paneTabStrips[scope] ?? PaneTabStrip()
                _ = strip.close(.web(tab.id), active: nil, mainMachine: API.mainMachine)
                paneTabStrips[scope] = strip.isEmpty ? nil : strip
                savePaneTabStrips()
                removeWebTabBacking(tab.id, in: scope)
                prunePaneHistory(matching: .web(tab.id), in: scope)
                if !split {
                    phoneDrawer.mapPagesInPlace { $0 == .web(tab.id) ? nil : $0 }
                }
            }
            recordPaneTab(.web(existingID), in: scope)
            show(existingID)
            return
        }
        tab.open(url)
        saveTabs()
    }

    /// Opens a link: an outside web address in the system browser (`LinkRoute`), the user's own sites and
    /// machines in the built-in viewer: the right pane beside any conversation on iPad and Mac, the
    /// right drawer on iPhone, and the system browser only when no conversation scope exists.
    func openWeb(_ url: URL?, in scope: String?, node: String? = nil) {
        if let url, !LinkRoute.opensInApp(url) {
            PlatformApp.open(url)
            return
        }
        // A localhost or file:// address is on the machine of the conversation it was linked from.
        if node == nil, WebTab.remote(url) != nil, let scope, API.machine(of: scope) == nil {
            Task {
                let machine = await API.configured.resolveMachine(of: scope)
                self.openWeb(url, in: scope, node: machine ?? API.mainMachine ?? "")
            }
            return
        }
        let node = (node ?? (WebTab.remote(url) != nil ? API.machine(of: scope) : nil)).flatMap { $0.isEmpty ? nil : $0 }
        if scope == nil {
            if let url = WebTab(url: url, node: node).browserURL { PlatformApp.open(url) }
            return
        }
        if let scope, let existingID = existingWebTabID(for: url, node: node, in: scope) {
            if !tabs(in: scope).contains(.web(existingID)) {
                tabs[scope, default: []].append(.web(existingID))
                saveTabs()
            }
            recordPaneTab(.web(existingID), in: scope)
            show(existingID)
            if url == nil {
                keys.focusWebAddress &+= 1
            }
            return
        }
        let tab = WebTab(url: url, node: node)
        webTabs[tab.id] = tab
        if let scope {
            tabs[scope, default: []].append(.web(tab.id))
            recordPaneTab(.web(tab.id), in: scope)
        }
        saveTabs()
        show(tab.id)
    }

    /// Brings a web tab forward: in the right pane on iPad/Mac, or in the right drawer on iPhone.
    func show(_ id: UUID) {
        touch(id)
        if split {
            pane = .web(id)
            setShowPane(true, animated: false)
        } else {
            phoneOpen(.web(id))
        }
    }

    /// Whether the iPhone full-screen cover (a remote desktop) is showing.
    var hasPhoneCover: Bool { desktopCover != nil }

    /// Dismisses the iPhone full-screen desktop.
    func dismissPhoneCover(in scope: String?) {
        desktopCover = nil
    }

    /// Removes the backing `WebTab` entry and cookie store without changing navigation (called by `closePaneTab`).
    func removeWebTabBacking(_ id: UUID, in scope: String) {
        var list = tabs(in: scope)
        if let i = list.firstIndex(of: .web(id)) {
            list.remove(at: i)
            tabs[scope] = list
        }
        dropTab(.web(id))
    }

    /// Closes a webpage entry in `scope` and returns to the neighbor tab or Overview when active.
    func closeTab(_ tab: Pane, in scope: String) {
        if case .web(let id) = tab {
            if paneTabStrips[scope]?.contains(.web(id), mainMachine: API.mainMachine) == true {
                closePaneTab(.web(id), in: scope)
                return
            }
        }
        var list = tabs(in: scope)
        if let i = list.firstIndex(of: tab) {
            list.remove(at: i)
            tabs[scope] = list
        }
        if !split, phoneStack.contains(tab) {
            // iPhone: the drawer slides off first and the deleted tab is cleared once off screen.
            if phoneStack.last == tab {
                phoneBack { [weak self] in
                    guard let self else { return }
                    if self.pane == tab { self.resetPhonePane() }
                    self.dropTab(tab)
                }
                return
            }
            phoneStack.removeAll { $0 == tab }
        } else if pane == tab {
            closeContent()
        }
        dropTab(tab)
    }

    private func dropTab(_ tab: Pane) {
        if case .web(let id) = tab {
            webTabs[id]?.forgetSnapshot()
            webTabs[id] = nil
            livePages.removeAll { $0 == id }
            // A localhost tab's own cookie store goes with it, once its page is gone.
            Task {
                try? await Task.sleep(for: .seconds(2))
                try? await WKWebsiteDataStore.remove(forIdentifier: id)
            }
        } else if case .desktop(let node) = tab, desktopCover == node {
            desktopCover = nil
        }
        saveTabs()
    }

    /// Keeps the most recently shown pages loaded and lets the oldest off-screen page go.
    func touch(_ id: UUID) {
        livePages.removeAll { $0 == id }
        livePages.append(id)
        while livePages.count > Self.livePages {
            guard let evictIdx = livePages.firstIndex(where: { old in
                old != id && pane != .web(old) && !phoneStack.contains(.web(old))
            }) else { break }
            let old = livePages.remove(at: evictIdx)
            webTabs[old]?.drop()
        }
    }
}

// MARK: - Embedded WebView

/// The web page itself, keeping its tab's title and address up to date.
///
/// Coming back to a page (another chat, the Overview, a relaunch) shows its last snapshot at once
/// and lifts it only when the web view has painted: a page that stayed loaded repaints in a frame
/// or two, a dropped or cold page loads (and scrolls back) under the snapshot, and a page away
/// longer than `WebTab.staleAfter` reloads under it, so the pane is never white or visibly old.
struct PageView: View {
    @Environment(Nav.self) private var nav
    let tab: WebTab
    @State private var covered = true
    @State private var captureTask: Task<Void, Never>?
    @State private var optionHeld = false
    @State private var regionInteracting = false
    @State private var pinnedRegions: [PinnedRegionMark] = []

    private var regionOverlayActive: Bool {
        tab.capturingRegion || optionHeld || regionInteracting
    }

    var body: some View {
        let page = tab.page
        ZStack {
            PinnedWebView(page: page, backForward: nav.split)
                .overlay(alignment: .top) {
                    if covered, let shot = tab.snapshot {
                        GeometryReader { geo in
                            Image(platformImage: shot)
                                .resizable()
                                .scaledToFill()
                                .frame(width: geo.size.width, height: geo.size.height, alignment: .top)
                                .clipped()
                        }
                        .allowsHitTesting(false)
                        .transition(.opacity)
                    }
                }
                .overlay {
                    if !pinnedRegions.isEmpty {
                        let liveScroll = tab.liveScrollOrigin
                        PinnedRegionsOverlay(
                            pins: pinnedRegions,
                            resolveRect: { pin, size in
                                let dx = (pin.scrollOrigin?.x ?? liveScroll.x) - liveScroll.x
                                let dy = (pin.scrollOrigin?.y ?? liveScroll.y) - liveScroll.y
                                return CGRect(
                                    x: pin.normalizedRect.minX * size.width + dx,
                                    y: pin.normalizedRect.minY * size.height + dy,
                                    width: pin.normalizedRect.width * size.width,
                                    height: pin.normalizedRect.height * size.height
                                )
                            }
                        )
                    }
                }
                .overlay {
                    if regionOverlayActive {
                        RegionCaptureOverlay(
                            onInteractionChanged: { active in
                                regionInteracting = active
                            },
                            onCommitNote: { viewRect, size, note in
                                regionInteracting = false
                                captureRegion(viewRect, in: size, note: note)
                            },
                            onCancel: {
                                withAnimation(Motion.quick) {
                                    tab.capturingRegion = false
                                    optionHeld = false
                                    regionInteracting = false
                                }
                            }
                        )
                        .transition(.opacity)
                    }
                }

            if !regionOverlayActive, let sel = tab.selectedText {
                InlineReplyAnchor(
                    selection: sel,
                    autoFocus: tab.shouldAutoFocusSelection,
                    onInputActivityChanged: { hasInput, voiceActive in
                        tab.hasActiveInlineReply = hasInput || voiceActive
                    },
                    onFocusChanged: { focused in
                        tab.isInlineReplyFocused = focused
                    },
                    onHighlightChanged: { active in
                        tab.setPersistentHighlight(active)
                    },
                    onCopy: {
                        Pasteboard.string = sel.text
                        Haptics.copied()
                    },
                    onCommit: { note in
                        annotateSelection(sel, note: note)
                    },
                    onDismiss: {
                        tab.clearSelection()
                    }
                )
            }
        }
#if os(macOS)
        .background(OptionKeyMonitorView { held in
            if tab.url != nil, held != optionHeld {
                withAnimation(Motion.quick) { optionHeld = held }
            }
        })
#endif
            .onChange(of: page.title, initial: true) { _, title in
                guard !title.isEmpty, title != tab.title else { return }
                tab.title = title
                nav.saveTabs()
            }
            .onChange(of: page.url, initial: true) { _, loaded in
                guard let loaded, let url = tab.shown(loaded, from: page), url != tab.url else { return }
                tab.url = url
                tab.navigationRevision &+= 1
                captureTask?.cancel()
                captureTask = nil
                tab.resetSelectionState()
                tab.capturingRegion = false
                pinnedRegions = []
                nav.saveTabs()
            }
            .onChange(of: page.isLoading) { _, loading in
                if loading {
                    tab.navigationRevision &+= 1
                    captureTask?.cancel()
                    captureTask = nil
                    tab.resetSelectionState()
                    tab.capturingRegion = false
                    pinnedRegions = []
                } else if !covered {
                    // A finished navigation is what the page looks like now.
                    Task {
                        try? await Task.sleep(for: .milliseconds(600))
                        tab.capture(force: true)
                    }
                }
            }
            .onAppear { tab.loadSnapshotIfNeeded() }
            .onReceive(NotificationCenter.default.publisher(for: .agentixComposerAnnotationsChanged)) { _ in
                pinnedRegions = PinnedRegionMark.prune(pinnedRegions)
            }
            .task(id: tab.id) { await reveal(page) }
            .onChange(of: nav.pane) { _, next in
                if next != .web(tab.id), tab.capturingRegion {
                    tab.capturingRegion = false
                    optionHeld = false
                }
            }
            .onChange(of: nav.showPane) { _, shown in
                if nav.split, !shown, tab.capturingRegion {
                    tab.capturingRegion = false
                    optionHeld = false
                }
            }
            .onChange(of: nav.drawer) { _, next in
                if !nav.split, next != .swarm, tab.capturingRegion {
                    tab.capturingRegion = false
                    optionHeld = false
                }
            }
            .onDisappear {
                tab.navigationRevision &+= 1
                captureTask?.cancel()
                captureTask = nil
                tab.capturingRegion = false
                optionHeld = false
                regionInteracting = false
                tab.clearSelection()
                pinnedRegions = []
                tab.capture(force: true)
                tab.hiddenSince = .now
            }
    }

    @discardableResult
    private func annotateSelection(_ sel: PreviewTextSelection, note: String) -> Bool {
        let label = tab.address.isEmpty ? (tab.title.isEmpty ? "Webpage".localized : tab.title) : tab.address
        let src = DraftAnnotation.Source(kind: "web", label: label, location: tab.sourceLabel)
        guard let ann = AnnotationCodec.makeText(
            excerpt: sel.text,
            note: note,
            source: src,
            before: sel.before,
            after: sel.after
        ) else { return false }
        guard nav.deliverPreviewAnnotation(ann) else { return false }
        tab.clearSelection()
        return true
    }

    private func captureRegion(_ viewRect: CGRect, in containerSize: CGSize, note: String) {
        withAnimation(Motion.quick) {
            tab.capturingRegion = false
            optionHeld = false
        }
        guard containerSize.width > 0, containerSize.height > 0 else { return }
        let normalized = CGRect(
            x: viewRect.minX / containerSize.width,
            y: viewRect.minY / containerSize.height,
            width: viewRect.width / containerSize.width,
            height: viewRect.height / containerSize.height
        )
        let label = tab.address.isEmpty ? (tab.title.isEmpty ? "Webpage".localized : tab.title) : tab.address
        let location = tab.sourceLabel
        let expectedDraftID = nav.previewTargetDraftID()
        let expectedTabID = tab.id
        let expectedRevision = tab.navigationRevision
        let expectedPageID = tab.currentPageObjectID()
        let capturedScrollOrigin = tab.liveScrollOrigin
        guard let expectedDraftID else { return }

        captureTask?.cancel()
        captureTask = Task {
            async let shotTask = tab.captureRegion(normalized)
            async let domTask = tab.probeDOMHint(in: normalized)
            guard let attachment = await shotTask else { return }
            let domHint = await domTask
            guard !Task.isCancelled,
                  tab.id == expectedTabID,
                  tab.navigationRevision == expectedRevision,
                  tab.currentPageObjectID() == expectedPageID else { return }
            let ann = AnnotationCodec.makeRegion(
                source: .init(kind: "web", label: label, location: location),
                rect: .init(normalized),
                attachmentID: "",
                attachmentName: attachment.name,
                note: note,
                domHint: domHint
            )
            if nav.deliverPreviewAnnotation(ann, attachment: attachment, expectedDraftID: expectedDraftID) {
                pinnedRegions.append(PinnedRegionMark(
                    annotationID: ann.id,
                    index: pinnedRegions.count + 1,
                    normalizedRect: normalized,
                    scrollOrigin: capturedScrollOrigin
                ))
            }
        }
    }

    private func reveal(_ page: WebPage) async {
        tab.loadSnapshotIfNeeded()
        let cold = page.isLoading
        if !cold, let since = tab.hiddenSince, Date.now.timeIntervalSince(since) > WebTab.staleAfter, tab.url != nil {
            page.reload()
        }
        tab.hiddenSince = nil
        let clock = ContinuousClock()
        let end = clock.now + .seconds(10)
        // Wait for a load to have started and finished (a reload flips isLoading a moment later).
        try? await Task.sleep(for: .milliseconds(60))
        while page.isLoading, clock.now < end, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(50))
        }
        if cold, tab.scrollY > 0 {
            _ = try? await page.callJavaScript("window.scrollTo(0, y)", arguments: ["y": tab.scrollY], contentWorld: .defaultClient)
        }
        await tab.painted()
        guard !Task.isCancelled else { return }
        withAnimation(Motion.arrive) { covered = false }
        // Keep the snapshot current while the page is on screen (skipping unchanged views).
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(20))
            if !Task.isCancelled { tab.capture(force: false) }
        }
    }
}

#if os(macOS)
/// SwiftUI's `WebView`, starting below `MacChatHeaderBar`'s top safe area so sticky external page
/// headers stay clickable, with the system top scroll-edge effect hidden to avoid stacking a second
/// effect under its gradient.
private struct PinnedWebView: View {
    let page: WebPage
    let backForward: Bool

    var body: some View {
        WebView(page)
            .writingToolsBehavior(.disabled)
            .writingToolsAffordanceVisibility(.hidden)
            .webViewBackForwardNavigationGestures(backForward ? .enabled : .disabled)
            .scrollEdgeEffectHidden(true, for: .top)
    }
}
#else
/// Hosts SwiftUI's `WebView` inside a child `UIHostingController` whose container safe area is
/// stripped (`safeAreaRegions =.keyboard`). Without this, `WebView` expands upward across the
/// window's top safe area when `.padding(.top, effectiveBarHeight)` lands on
/// `window.safeAreaInsets.top`, burying sticky page headers under `PaneSafariBar`.
private struct PinnedWebView: UIViewControllerRepresentable {
    let page: WebPage
    let backForward: Bool

    final class Coordinator {
        weak var page: WebPage?
        var backForward = false
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private var root: AnyView {
        // iPhone: a swipe from the left edge goes back to the drawer page under this one; the
        // page's own history is on the bottom bar.
        AnyView(
            WebView(page)
                .writingToolsBehavior(.disabled)
                .writingToolsAffordanceVisibility(.hidden)
                .webViewBackForwardNavigationGestures(backForward ? .enabled : .disabled)
        )
    }

    func makeUIViewController(context: Context) -> UIHostingController<AnyView> {
        context.coordinator.page = page
        context.coordinator.backForward = backForward
        let hc = UIHostingController(rootView: root)
        hc.safeAreaRegions = .keyboard
        hc.view.backgroundColor = .clear
        hc.view.clipsToBounds = true
        return hc
    }

    func updateUIViewController(_ hc: UIHostingController<AnyView>, context: Context) {
        guard context.coordinator.page !== page || context.coordinator.backForward != backForward else { return }
        context.coordinator.page = page
        context.coordinator.backForward = backForward
        hc.rootView = root
    }
}
#endif

// MARK: - iPhone: Desktop Cover Host & the drawer's web page

/// Hosts a remote desktop full screen on iPhone (web pages, artifacts, files and the reel are
/// pages in the right drawer, see `MembersView`).
struct PhoneCoverHost: View {
    @Environment(Nav.self) private var nav
    let scopeID: String?

    var body: some View {
        if let node = nav.desktopCover {
            DesktopCover(node: node, scopeID: scopeID)
        } else {
            Color.paper.onAppear { nav.dismissPhoneCover(in: scopeID) }
        }
    }
}

/// iPhone: a web page in the right drawer, under the single-row Safari glass capsule top bar
/// (`[ < ]  [ SafariAddressCapsule ]  [ ••• | N ]`), with back, forward, region select, share,
/// and new page along the bottom.
struct PhoneWebPage: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(Nav.self) private var nav
    let tab: WebTab
    var scopeID: String? = nil

    @State private var editingAddress = false

    var body: some View {
        let page = tab.page
        VStack(spacing: 0) {
            GlassEffectContainer(spacing: 8) {
                HStack(spacing: 8) {
                    Button {
                        nav.phoneBack()
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                            .foregroundStyle(.primary)
                            .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                            .glassControl(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Back")

                    SafariAddressCapsule(
                        tab: tab,
                        scopeID: scopeID,
                        compact: true,
                        onClose: {
                            if let scopeID { nav.closePaneTab(.web(tab.id), in: scopeID) }
                        },
                        onEditingChange: { isEditing in
                            if editingAddress != isEditing {
                                editingAddress = isEditing
                            }
                        }
                    )

                    if !editingAddress {
                        Menu {
                            if let url = tab.url {
                                Button {
                                    if let open = tab.browserURL { PlatformApp.open(open) }
                                } label: {
                                    Label("Open in Browser", systemImage: "arrow.up.right.square")
                                }
                                Button {
                                    Pasteboard.copy(url)
                                } label: {
                                    Label("Copy Link", systemImage: "link")
                                }
                                if url.isFileURL, ["html", "htm", "svg"].contains(url.pathExtension.lowercased()) {
                                    Button {
                                        nav.openFile(FileRef(path: url.path, machine: tab.node, forceSource: true), in: scopeID)
                                    } label: {
                                        Label("View Source", systemImage: "chevron.left.forwardslash.chevron.right")
                                    }
                                }
                                Divider()
                            }
                            Button {
                                nav.openWeb(nil, in: scopeID)
                            } label: {
                                Label("New Web Page", systemImage: "plus")
                            }
                            if let scopeID {
                                Button(role: .destructive) {
                                    nav.closePaneTab(.web(tab.id), in: scopeID)
                                } label: {
                                    Label("Close Webpage", systemImage: "xmark")
                                }
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                                .foregroundStyle(.primary)
                                .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                                .glassControl(.circle)
                        }
                        .modifier(QuietMenu())
                        .accessibilityLabel("Page Actions")
                        .transition(.spatialPop(scale: 0.82, reduceMotion: reduceMotion))
                    }
                }
            }
            .animation(reduceMotion ? nil : Motion.quick, value: editingAddress)
            .padding(.horizontal, MembersView.topBarHorizontalPad)
            .padding(.top, MembersView.topBarTopPad)
            .padding(.bottom, MembersView.topBarBottomPad)
            .frame(height: MembersView.topBarHeight)
            .background(Color.paper.ignoresSafeArea(.container, edges: .top))

            PageView(tab: tab)
                .overlay {
                    if tab.url == nil {
                        Color.paper.allowsHitTesting(false)
                    }
                }
                .id(tab.id)
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            bottomBar(page)
        }
        .background(Color.paper)
    }

    private func bottomBar(_ page: WebPage) -> some View {
        HStack(spacing: 12) {
            barButton("chevron.backward", "Previous Page") {
                if let item = page.backForwardList.backList.last { page.load(item) }
            }
            .disabled(page.backForwardList.backList.isEmpty)
            barButton("chevron.forward", "Next Page") {
                if let item = page.backForwardList.forwardList.first { page.load(item) }
            }
            .disabled(page.backForwardList.forwardList.isEmpty)
            Spacer()
            if tab.url != nil {
                Button {
                    withAnimation(Motion.quick) { tab.capturingRegion.toggle() }
                } label: {
                    Image(systemName: tab.capturingRegion ? "xmark" : "viewfinder")
                        .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                        .foregroundStyle(tab.capturingRegion ? Color.accentColor : Color.primary)
                        .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                        .glassControl(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.capturingRegion ? "Cancel Selection" : "Select Region")
            }
            if let url = tab.url {
                ShareLink(item: url) { barIcon("square.and.arrow.up") }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Share")
            }
            Spacer()
            barButton("plus", "New Web Page") { nav.openWeb(nil, in: scopeID) }
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 2)
        .background(Color.paper.ignoresSafeArea(.container, edges: .bottom))
    }

    private func barButton(_ symbol: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { barIcon(symbol) }
            .buttonStyle(.plain)
            .accessibilityLabel(label.localized)
    }

    private func barIcon(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
            .foregroundStyle(.primary)
            .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
            .glassControl(.circle)
    }
}

/// Breaks the `WKUserContentController` -> handler retain cycle for webpage text selection tracking.
@MainActor
private final class WebSelectionHandler: NSObject, WKScriptMessageHandler {
    private let onUpdate: (PreviewTextSelection?, CGPoint?, Bool, Bool) -> Void

    init(onUpdate: @escaping (PreviewTextSelection?, CGPoint?, Bool, Bool) -> Void) {
        self.onUpdate = onUpdate
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any] else { return }
        let scrollOrigin: CGPoint? = if let sx = body["scrollX"] as? Double, let sy = body["scrollY"] as? Double {
            CGPoint(x: sx, y: sy)
        } else {
            nil
        }
        let offscreen = (body["offscreen"] as? Bool) ?? false
        let outside = (body["outside"] as? Bool) ?? false
        let rawText = ((body["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawText.isEmpty else {
            onUpdate(nil, scrollOrigin, offscreen, outside)
            return
        }
        let text = String(rawText.prefix(ComposerQuote.maxLength))
        let maxCtx = PreviewQuote.contextRadius * 2
        let before = String(((body["before"] as? String) ?? "").suffix(maxCtx))
        let after = String(((body["after"] as? String) ?? "").prefix(maxCtx))
        var anchorRect: CGRect?
        if let r = body["rect"] as? [String: Any],
           let x = r["x"] as? Double, let y = r["y"] as? Double,
           let w = r["w"] as? Double, let h = r["h"] as? Double {
            anchorRect = CGRect(x: x, y: y, width: w, height: h)
        }
        onUpdate(PreviewTextSelection(text: text, before: before, after: after, anchorRect: anchorRect), scrollOrigin, false, false)
    }
}
