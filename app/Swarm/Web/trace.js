// The page's flight recorder for bug reports: dense events (keys, clicks, focus, scroll, size and
// layout of the composer, messages to and from Swift, errors) kept in a ring in memory only, the last
// minute at most. Nothing is sent on its own: a bug report (BugReport.swift) reads the last seconds
// with SwarmTrace.dump(seconds). Loaded first in index.html and pages.html.
"use strict";

(function () {
  const CAP = 3000;
  const ring = new Array(CAP);
  let next = 0;

  function log(kind, data) {
    ring[next] = [Date.now(), kind, data];
    next = (next + 1) % CAP;
  }

  function describe(el) {
    if (!el || !el.tagName) return el === document ? "document" : el === window ? "window" : "";
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    if (cls) s += "." + cls;
    return s;
  }

  const round = (n) => Math.round(n * 10) / 10;
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return [round(r.left), round(r.top), round(r.width), round(r.height)];
  };

  // Safe area as CSS sees it.
  let safeProbe = null;
  function safeArea() {
    if (!document.body) return null;
    if (!safeProbe) {
      safeProbe = document.createElement("div");
      safeProbe.setAttribute("aria-hidden", "true");
      safeProbe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
      document.body.appendChild(safeProbe);
    }
    const cs = getComputedStyle(safeProbe);
    return [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map((v) => parseFloat(v) || 0);
  }

  function layout() {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const vv = window.visualViewport;
    const se = document.scrollingElement || root;
    return {
      inner: [innerWidth, innerHeight],
      vp: [cs.getPropertyValue("--vp-w").trim(), cs.getPropertyValue("--vp-h").trim()],
      vv: vv ? [round(vv.width), round(vv.height), round(vv.offsetTop)] : null,
      dock: rect(document.getElementById("composer-dock")),
      dockVar: cs.getPropertyValue("--dock-height").trim(),
      safe: safeArea(),
      scroll: [round(se.scrollTop), se.scrollHeight, se.clientHeight],
      wide: se.scrollWidth > se.clientWidth + 1 ? se.scrollWidth : undefined,
    };
  }

  // Key geometry: the scroll position, the visual viewport, the layout variables the pages set on <html> and the
  // fixed boxes. Read at most once a frame while anything moves (scroll, viewport scroll or resize, a size change, a
  // message from Swift) and once a second otherwise, and logged only when it changed. So a report shows how the
  // layout got where it was, frame by frame, not only how it looks once the report is taken.
  const VARS = ["--vp-w", "--vp-h", "--vv-top", "--dock-height", "--composer-mask-height", "--kb-offset"];
  const BOXES = ["composer-dock", "composer-mask", "pending-tray", "conn-pill", "app", "list", "detail"];
  let geomQueued = false, lastGeom = "";
  function geom() {
    const root = document.documentElement;
    const se = document.scrollingElement || root;
    const vv = window.visualViewport;
    const g = { y: round(se.scrollTop), max: se.scrollHeight - se.clientHeight };
    if (vv) g.vv = [round(vv.width), round(vv.height), round(vv.offsetTop), round(vv.pageTop)];
    const vars = {};
    for (const name of VARS) {
      const v = root.style.getPropertyValue(name);
      if (v) vars[name.slice(2)] = v.trim();
    }
    g.vars = vars;
    const boxes = {};
    for (const id of BOXES) {
      const el = document.getElementById(id);
      if (el && !el.hidden) boxes[id] = rect(el);
    }
    g.boxes = boxes;
    return g;
  }
  function sampleGeom(why) {
    if (geomQueued || document.hidden) return;
    geomQueued = true;
    requestAnimationFrame(() => {
      geomQueued = false;
      const g = geom();
      const sig = JSON.stringify(g);
      if (sig === lastGeom) return;
      lastGeom = sig;
      g.why = why;
      log("geom", g);
    });
  }
  setInterval(() => sampleGeom("tick"), 1000);

  // Input ---------------------------------------------------------------------------------------
  let lastInput = 0;
  const input = () => { lastInput = performance.now(); };
  document.addEventListener("keydown", (e) => {
    input();
    const mods = (e.metaKey ? "⌘" : "") + (e.ctrlKey ? "⌃" : "") + (e.altKey ? "⌥" : "") + (e.shiftKey ? "⇧" : "");
    // Named keys only; typed characters are recorded as "char".
    log("key", { key: e.key && e.key.length > 1 ? e.key : "char", mods: mods || undefined, ime: e.isComposing || undefined,
                 target: describe(e.target) });
  }, true);
  document.addEventListener("compositionstart", () => log("ime", { phase: "start" }), true);
  document.addEventListener("compositionend", () => log("ime", { phase: "end" }), true);
  document.addEventListener("pointerdown", (e) => {
    input();
    log("pointer", { type: e.pointerType, x: Math.round(e.clientX), y: Math.round(e.clientY), target: describe(e.target) });
  }, true);
  document.addEventListener("click", (e) => {
    log("click", { x: Math.round(e.clientX), y: Math.round(e.clientY), target: describe(e.target),
                   prevented: e.defaultPrevented || undefined });
  }, true);
  // Wheel and trackpad scrolls, summed per 100 ms (momentum included): which way, how far, how many events.
  let wheel = null;
  document.addEventListener("wheel", (e) => {
    input();
    sampleGeom("wheel");
    if (!wheel) {
      wheel = { dx: 0, dy: 0, n: 0 };
      setTimeout(() => { log("wheel", { dx: round(wheel.dx), dy: round(wheel.dy), n: wheel.n }); wheel = null; }, 100);
    }
    wheel.dx += e.deltaX;
    wheel.dy += e.deltaY;
    wheel.n += 1;
  }, { capture: true, passive: true });
  document.addEventListener("touchstart", input, { capture: true, passive: true });
  document.addEventListener("focusin", (e) => log("focus", { in: describe(e.target) }), true);
  document.addEventListener("focusout", (e) => log("focus", { out: describe(e.target) }), true);

  // The spacer under the transcript (app.js `setFloor`) is room the page holds and gives back on
  // purpose: the height it gives back is not the conversation getting shorter, and the scroll of it
  // easing away is not a jump. The page says both as state, never as a window of milliseconds: a
  // busy Mac delivers a scroll event or a ResizeObserver entry up to 200 ms after what caused it.
  let giving = false;
  let easing = false;
  let spacerHeight = () => 0;
  let rootH = 0, contentH = 0; // the page's height, and the conversation's without the spacer

  // Scroll: sampled at most every 100 ms, and a jump nobody asked for --------------------------------
  let lastY = null, scrollQueued = false;
  function onScroll() {
    sampleGeom("scroll");
    if (scrollQueued) return;
    scrollQueued = true;
    setTimeout(() => {
      scrollQueued = false;
      const se = document.scrollingElement || document.documentElement;
      const y = se.scrollTop, h = se.scrollHeight;
      const quiet = performance.now() - lastInput > 400 && !easing;
      const data = { y: round(y), h, vh: se.clientHeight };
      if (lastY !== null && quiet && Math.abs(y - lastY) > 40) {
        data.from = round(lastY);
        log("scroll_jump", data);
      } else {
        log("scroll", data);
      }
      lastY = y;
    }, 100);
  }
  window.addEventListener("scroll", onScroll, { passive: true, capture: true });

  // Size and layout: the window, the visual viewport, the page's height, the composer ----------------
  function sized(why) { log("layout", Object.assign({ why }, layout())); sampleGeom(why); }
  window.addEventListener("resize", () => sized("resize"));
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", () => sized("visual"));
    window.visualViewport.addEventListener("scroll", () => sampleGeom("visual_scroll"));
  }
  document.addEventListener("visibilitychange", () => log("visibility", { hidden: document.hidden }));

  function observe() {
    if (!window.ResizeObserver) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target, r = entry.contentRect;
        sampleGeom("size");
        if (el.id === "composer-dock") {
          log("dock", { rect: rect(el), hidden: el.hidden || undefined });
        } else {
          const h = Math.round(r.height);
          // What the conversation itself takes, without the spacer (read now, not from a flag that
          // later work in the same frame may already have reset before this entry arrives).
          const content = h - Math.round(spacerHeight());
          if (h !== rootH) {
            // The page getting shorter is one of the rules (DESIGN.md "The conversation never gets
            // shorter while a turn runs"); the spacer handing back room it was holding is the page
            // keeping that rule, and reads as `page_eased`.
            const spacerOnly = content >= contentH;
            const kind = h >= rootH ? "page_height" : giving || spacerOnly ? "page_eased" : "page_shrink";
            log(kind, { from: rootH, to: h, el: describe(el) });
            rootH = h;
          }
          contentH = content;
        }
      }
    });
    const root = document.getElementById("root") || document.getElementById("app") || document.body;
    if (root) ro.observe(root);
    const dock = document.getElementById("composer-dock");
    if (dock) ro.observe(dock);
  }

  // Errors ----------------------------------------------------------------------------------------
  window.addEventListener("error", (e) => {
    log("js_error", { message: String(e.message).slice(0, 300), at: (e.filename || "").split("/").pop() + ":" + e.lineno + ":" + e.colno,
                      stack: e.error && e.error.stack ? String(e.error.stack).slice(0, 800) : undefined });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    log("js_rejection", { message: String(r && r.message || r).slice(0, 300), stack: r && r.stack ? String(r.stack).slice(0, 800) : undefined });
  });

  for (const level of ["warn", "error"]) {
    const orig = console[level];
    console[level] = function () {
      log("console_" + level, { message: Array.from(arguments).map((a) => (a && a.stack) || String(a)).join(" ").slice(0, 500) });
      return orig.apply(console, arguments);
    };
  }

  // Every fetch the page makes: what, how long, the result.
  if (window.fetch) {
    const fetch0 = window.fetch.bind(window);
    window.fetch = function (resource, init) {
      const url = String((resource && resource.url) || resource).replace(/^[a-z]+:\/\/[^/]*/, "").slice(0, 160);
      const method = (init && init.method) || "GET";
      const start = performance.now();
      return fetch0(resource, init).then((r) => {
        log("fetch", { method, url, status: r.status, ms: round(performance.now() - start) });
        return r;
      }, (err) => {
        log("fetch", { method, url, error: String(err && err.message || err).slice(0, 200), ms: round(performance.now() - start) });
        throw err;
      });
    };
  }

  // Messages to and from Swift ------------------------------------------------------------------------
  function wrapReceive() {
    const chat = window.SwarmChat;
    if (!chat || chat.__traced) return;
    const receive = chat.receive;
    chat.receive = function (msg) {
      const start = performance.now();
      try {
        return receive.apply(this, arguments);
      } finally {
        sampleGeom("recv");
        const type = msg && msg.type;
        if (type !== "voice" || (msg.kind !== "level")) {
          log("recv", { type, session: msg && msg.sessionId, upsert: msg && (msg.upsert || msg.items || []).length || undefined,
                        ms: round(performance.now() - start) });
        }
      }
    };
    chat.__traced = true;
  }
  for (const name of ["swarm", "page"]) {
    const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers[name];
    if (!h || h.__traced) continue;
    try {
      const post = h.postMessage.bind(h);
      h.postMessage = function (m) {
        const action = m && (m.action || m.type);
        if (action !== "telemetry" && action !== "perf" && action !== "motionProbe") log("post", { action });
        return post(m);
      };
      h.__traced = true;
    } catch (_) { /* a host object that cannot be wrapped: Swift traces what it receives */ }
  }

  function ready() {
    wrapReceive();
    observe();
    sized("load");
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready, { once: true });
  else ready();
  window.addEventListener("load", wrapReceive);

  window.SwarmTrace = {
    log,
    geom,
    /** The spacer under the transcript: handing room back, and easing away (app.js `setFloor`). */
    spacer(isGiving, isEasing, height) {
      giving = Boolean(isGiving);
      easing = Boolean(isEasing);
      if (typeof height === "function" && height !== spacerHeight) {
        spacerHeight = height;
        contentH = rootH - Math.round(spacerHeight());
      }
    },
    /** The entries of the last `seconds`, oldest first, and the page as it is now, as JSON. */
    dump(seconds) {
      const from = Date.now() - seconds * 1000;
      const events = [];
      for (let i = 0; i < CAP; i++) {
        const e = ring[(next + i) % CAP];
        if (e && e[0] >= from) events.push(Object.assign({ t: e[0] / 1000, kind: e[1] }, e[2]));
      }
      const st = window.SwarmChat && window.SwarmChat.getState ? window.SwarmChat.getState() : {};
      return JSON.stringify({
        url: location.pathname.split("/").pop() + location.hash,
        now: Object.assign(layout(), { geom: geom() }),
        state: { screen: st.screen, items: st.itemCount, working: st.working, session: st.sessionId },
        active: describe(document.activeElement),
        nodes: document.getElementsByTagName("*").length,
        heap_mb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : undefined,
        events,
      });
    },
  };
})();
