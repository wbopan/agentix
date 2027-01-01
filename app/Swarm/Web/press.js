// Native-like press feedback for every web control, assigned by selector.
//
//   liquid  glass buttons: grow, light up under the finger, lean and stretch toward a drag, spring back
//           (SwiftUI's interactive glass). Release beyond 70 pt cancels, like a UIControl.
//   row     rows and cards: a grey fill while held that fades out on release (a list cell).
//   dim     small icon buttons and links: the control fades while held (a plain UIButton).
//
// Rows and dims inside the scrolling transcript wait a moment before lighting up, as a scroll view
// delays content touches, so a scroll never flashes them. Springs run only while a control is held
// or settling.
(() => {
  "use strict";

  const LIQUID = [
    ".embed-expand-btn",
  ].join(",");
  const ROW = [
    ".checklist", ".artifact-card", ".question-opt", ".question-btn", ".icard-btn",
    ".icard-radio", ".uic-btn", ".uic-chip", ".uic-check-row", ".uic-item.is-action",
    ".widget-confirm-btn", ".att-output-row", ".qr-chip", ".earlier-btn",
    ".live-card", ".pop-item", ".bpanel-row[data-open-board-msg]", ".msg-context-menu [role=menuitem]",
  ].join(",");
  const DIM = [
    ".md-tools button", ".md-copy-btn", ".md-carousel-btn", ".md-carousel-dot",
    ".msg-hover-btn", ".sel-pill-btn",
    ".pending-edit", ".pending-retry", ".pending-discard", ".conn-pill button", ".empty-retry",
    ".user-media-tile", ".pending-media-tile", ".member-ref", ".md a", ".board-who[role=link]", "[data-open-member]",
  ].join(",");

  // UIControl keeps tracking a touch this far outside its bounds before it counts as outside.
  const CANCEL_MARGIN = 70;
  // UIScrollView's delaysContentTouches waits about this long before highlighting.
  const SCROLL_DELAY = 90;

  const isInteractive = (el) => {
    if (!el || !el.isConnected || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && cs.pointerEvents !== "none";
  };
  const find = (target) => {
    if (!target || !target.closest) return null;
    const el = target.closest(`${LIQUID},${ROW},${DIM}`);
    if (!isInteractive(el)) return null;
    if (el.classList.contains("live-card") && !el.dataset.openReasoning) return null;
    const kind = el.matches(LIQUID) ? "liquid" : el.matches(ROW) ? "row" : "dim";
    return { el, kind };
  };
  const inFixedChrome = (el) => !!el.closest("#composer-dock, .pop-menu, .selection-reply, .msg-context-menu");

  // ---------- row and dim: a class while held ----------

  let held = null; // { el, timer, pointer, lit }

  function light(h) {
    h.lit = true;
    h.el.removeAttribute("data-press-fade");
    h.el.setAttribute("data-pressing", h.kind);
  }
  function unlight(el) {
    if (!el.hasAttribute("data-pressing")) return;
    el.setAttribute("data-press-fade", "");
    el.removeAttribute("data-pressing");
    setTimeout(() => { if (!el.hasAttribute("data-pressing")) el.removeAttribute("data-press-fade"); }, 320);
  }
  function releaseHeld(flash) {
    const h = held;
    if (!h) return;
    held = null;
    clearTimeout(h.timer);
    // A quick tap that ended before the delay still flashes, as a cell does.
    if (flash && !h.lit) { light(h); setTimeout(() => unlight(h.el), 90); return; }
    unlight(h.el);
  }

  // ---------- liquid: springs ----------

  // Damped spring: response is the period in seconds, damping the ratio (1 = no overshoot).
  class Spring {
    constructor(value) { this.value = value; this.target = value; this.velocity = 0; this.set(0.3, 0.8); }
    set(response, damping) {
      this.k = Math.pow((2 * Math.PI) / response, 2);
      this.c = (4 * Math.PI * damping) / response;
    }
    step(dt) {
      this.velocity += (-this.k * (this.value - this.target) - this.c * this.velocity) * dt;
      this.value += this.velocity * dt;
    }
    get settled() { return Math.abs(this.value - this.target) < 1e-3 && Math.abs(this.velocity) < 1e-2; }
    snap() { this.value = this.target; this.velocity = 0; }
  }

  const springs = new Map();
  let frame = 0;
  let last = 0;

  function liquidFor(el, kind) {
    let s = springs.get(el);
    if (s) { s.kind = kind; return s; }
    const glow = document.createElement("span");
    glow.className = "press-glow";
    glow.setAttribute("aria-hidden", "true");
    s = {
      el, kind, glow, scale: new Spring(1), sx: new Spring(0), tx: new Spring(0), ty: new Spring(0), light: new Spring(0),
      pointer: null, inside: false, rect: null, moved: false, x: 0, y: 0,
    };
    springs.set(el, s);
    return s;
  }

  function paint(s) {
    const sc = s.scale.value;
    const sx = sc * (1 + s.sx.value);
    const sy = sc * (1 - s.sx.value * 0.6);
    // Individual transform properties compose with any transform the control already has.
    s.el.style.translate = `${s.tx.value.toFixed(2)}px ${s.ty.value.toFixed(2)}px`;
    s.el.style.scale = `${sx.toFixed(4)} ${sy.toFixed(4)}`;
    s.glow.style.opacity = Math.max(0, Math.min(1, s.light.value)).toFixed(3);
  }

  // Springs run on the clock, not the frame count: on a busy main thread (100 ms frames while a reply
  // streams on the Mac) a press still springs back in its own time instead of in slow motion. Steps
  // of at most 4 ms keep the stiffest spring stable; a stall longer than 0.25 s is not caught up.
  function tick(now) {
    const dt = Math.min(0.25, Math.max(0, now - last) / 1000);
    const steps = Math.max(1, Math.ceil(dt / 0.004));
    last = now;
    for (const s of springs.values()) {
      const all = [s.scale, s.sx, s.tx, s.ty, s.light];
      for (let i = 0; i < steps; i++) all.forEach((sp) => sp.step(dt / steps));
      if (s.pointer === null && all.every((sp) => sp.settled)) {
        all.forEach((sp) => sp.snap());
        s.el.style.translate = "";
        s.el.style.scale = "";
        s.el.style.willChange = "";
        s.glow.remove();
        springs.delete(s.el);
        continue;
      }
      paint(s);
    }
    frame = springs.size ? requestAnimationFrame(tick) : 0;
  }
  // The clock starts at the press, not at the first frame, which comes 100 ms or more later on a busy page.
  const run = () => { if (!frame) { last = performance.now(); frame = requestAnimationFrame(tick); } };

  // About 10 pt larger on a 44 pt button, as the toolbar's glass buttons grow; less on wide pills.
  const growFor = (r) => Math.min(0.24, 18 / Math.max(r.width, r.height, 1));

  function follow(s, x, y) {
    const r = s.rect;
    const dx = x - (r.left + r.width / 2);
    const dy = y - (r.top + r.height / 2);
    if (s.kind === "liquid") {
      const lean = (d, half) => Math.tanh(d / (half + 40)) * 8;
      s.tx.set(0.22, 0.8); s.ty.set(0.22, 0.8); s.sx.set(0.25, 0.7);
      s.tx.target = lean(dx, r.width / 2);
      s.ty.target = lean(dy, r.height / 2);
      s.sx.target = Math.tanh((Math.abs(dx) - Math.abs(dy)) / 110) * 0.09;
    }
    s.glow.style.setProperty("--px", `${(x - r.left) / (r.width || 1) * 100}%`);
    s.glow.style.setProperty("--py", `${(y - r.top) / (r.height || 1) * 100}%`);
  }
  function engage(s, x, y) {
    s.inside = true;
    s.scale.set(0.3, 0.68); s.scale.target = 1 + growFor(s.rect);
    s.light.set(0.16, 1); s.light.target = 1;
    follow(s, x, y);
  }
  function settle(s) {
    s.inside = false;
    for (const sp of [s.scale, s.sx, s.tx, s.ty]) { sp.set(0.45, 0.5); sp.target = sp === s.scale ? 1 : 0; }
    s.light.set(0.35, 1); s.light.target = 0;
  }

  const within = (r, x, y, m) => x >= r.left - m && x <= r.right + m && y >= r.top - m && y <= r.bottom + m;

  // ---------- events ----------

  let suppressClick = null;

  function releaseCapture(el, pointerId) {
    if (!el || pointerId === null || pointerId === undefined) return;
    try {
      if (!el.hasPointerCapture || el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
    } catch (_) {}
  }

  // Let go of every control still held by a pointer other than `keep`. WebKit does not always finish
  // a touch that its own text interaction takes over (caret placement, loupe, selection): neither
  // pointerup nor pointercancel arrives, and a control stayed lit. Any later touch, the end of all
  // touches, or focus leaving the page releases such a stale press.
  function releaseStale(keep) {
    if (held && held.pointer !== keep) releaseHeld(false);
    let changed = false;
    for (const s of springs.values()) {
      if (s.pointer === null || s.pointer === keep) continue;
      const pid = s.pointer;
      s.pointer = null;
      releaseCapture(s.el, pid);
      settle(s);
      changed = true;
    }
    if (changed) run();
  }

  document.addEventListener("pointerdown", (e) => {
    releaseStale(e.pointerId);
    if (e.button > 0) return;
    const hit = find(e.target);
    if (!hit) return;
    const { el, kind } = hit;
    if (kind === "liquid") {
      const s = liquidFor(el, kind);
      s.pointer = e.pointerId;
      s.moved = false;
      s.x = e.clientX;
      s.y = e.clientY;
      el.style.translate = "";
      el.style.scale = "";
      s.rect = el.getBoundingClientRect();
      if (getComputedStyle(el).position === "static") el.style.position = "relative";
      el.style.willChange = "translate, scale";
      if (!s.glow.isConnected) el.appendChild(s.glow);
      // Do not call el.setPointerCapture(e.pointerId): document-level capture listeners already
      // track drags across the viewport, and on iPadOS trackpad (indirect mouse pointerId 1)
      // WebKit can leave capture stuck on a button that hides itself on click, hijacking all later
      // clicks on the page.
      engage(s, e.clientX, e.clientY);
      run();
      return;
    }
    releaseHeld(false);
    const h = { el, kind, pointer: e.pointerId, lit: false, x: e.clientX, y: e.clientY, rect: el.getBoundingClientRect(), timer: 0 };
    held = h;
    if (e.pointerType === "mouse" || inFixedChrome(el)) light(h);
    else h.timer = setTimeout(() => { if (held === h) light(h); }, SCROLL_DELAY);
  }, true);

  document.addEventListener("pointermove", (e) => {
    if (e.isTrusted && e.pointerType === "mouse" && e.buttons === 0) {
      end(e, true);
      return;
    }
    if (held && held.pointer === e.pointerId) {
      // A finger that drifts is a scroll in the making; the scroll itself sends pointercancel.
      if (Math.hypot(e.clientX - held.x, e.clientY - held.y) > 10 && !held.lit) releaseHeld(false);
      else if (held.lit && !within(held.rect, e.clientX, e.clientY, CANCEL_MARGIN)) releaseHeld(false);
    }
    for (const s of springs.values()) {
      if (s.pointer !== e.pointerId) continue;
      s.moved = true;
      const inside = within(s.rect, e.clientX, e.clientY, CANCEL_MARGIN);
      if (inside && !s.inside) engage(s, e.clientX, e.clientY);
      else if (!inside && s.inside) settle(s);
      else if (inside) follow(s, e.clientX, e.clientY);
      run();
    }
  }, true);

  function end(e, cancelled) {
    if (held && held.pointer === e.pointerId) releaseHeld(!cancelled);
    for (const s of springs.values()) {
      if (s.pointer !== e.pointerId) continue;
      const pid = s.pointer;
      s.pointer = null;
      releaseCapture(s.el, pid);
      const hit = !cancelled && within(s.rect, e.clientX, e.clientY, CANCEL_MARGIN);
      if (!hit) {
        suppressClick = s.el;
        setTimeout(() => { if (suppressClick === s.el) suppressClick = null; }, 400);
      }
      else if (s.moved) {
        // touchUpInside after a wander: WebKit only clicks on a still tap, so click when it does not.
        const el = s.el;
        let clicked = false;
        // A host can consume the native click before it reaches the button.
        // Observe it at the window so the fallback never dispatches it twice.
        const mark = (event) => { if (el.contains(event.target)) clicked = true; };
        window.addEventListener("click", mark, true);
        setTimeout(() => { window.removeEventListener("click", mark, true); if (!clicked && isInteractive(el)) el.click(); }, 60);
      }
      settle(s);
      run();
    }
  }
  document.addEventListener("pointerup", (e) => end(e, false), true);
  document.addEventListener("pointercancel", (e) => end(e, true), true);
  // Touch events still arrive in some cases where pointer events were dropped. Wait a beat so a
  // pointerup that is on its way still ends its control normally (a liquid button's click).
  const touchesDone = (e) => { if (e.touches.length === 0) setTimeout(() => releaseStale(null), 50); };
  document.addEventListener("touchend", touchesDone, true);
  document.addEventListener("touchcancel", touchesDone, true);
  window.addEventListener("blur", () => releaseStale(null));
  document.addEventListener("visibilitychange", () => releaseStale(null));

  document.addEventListener("click", (e) => {
    if (suppressClick && suppressClick.contains(e.target)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    suppressClick = null;
  }, true);

  window.SwarmPress = {
    cancelAll: () => releaseStale(null),
  };
})();
