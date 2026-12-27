// Swipe-to-quote gesture controller for touch and trackpad horizontal wheel swipes.
import { motionMs } from "./motion";
import { plainText, trimSelectionText } from "./selection";

interface SwipeHit {
  el: HTMLElement;
  kind: string;
}

interface SwipeState {
  hit: SwipeHit;
  text: string;
  x0: number;
  y0: number;
  touch: boolean;
  engaged: boolean;
  armed: boolean;
  scroller: boolean;
  targets: HTMLElement[];
  rect: DOMRect | null;
  wheelX: number;
}

export interface SwipeControllerDeps {
  sym: (name: string, size?: number) => string;
  postToSwift: (msg: Record<string, unknown>) => void;
  getScreen: () => string;
  isReadOnly: () => boolean;
  extractMessageText: (msgEl: Element | null) => string;
  hideSelectionPill: () => void;
  insertQuote: (text: string, opts?: { focus?: boolean; unique?: boolean }) => void;
}

const SWIPE_QUOTE_AT = 60;
const SWIPE_WHEEL_OVER = 24;

export function createSwipeController(deps: SwipeControllerDeps) {
  const { sym, postToSwift } = deps;
  const swipeEdge = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--edge-swipe")) || 56;
  const swipeMark = document.createElement("div");
  swipeMark.className = "swipe-mark";
  swipeMark.innerHTML = sym("reply", 18);
  swipeMark.hidden = true;
  document.body.append(swipeMark);

  function swipeBlockAt(target: EventTarget | null): SwipeHit | null {
    const el: HTMLElement | null = target instanceof HTMLElement
      ? target
      : (target instanceof Node ? target.parentElement : null);
    if (!el || deps.getScreen() !== "chat" || deps.isReadOnly()) return null;
    if (el.closest("a, button, input, textarea, [contenteditable], .member-ref, [data-open-member], .user-quote-toggle, details > summary")) return null;
    const bubble = el.closest<HTMLElement>(".block-user .user-bubble, .inbox-card");
    if (bubble) return { el: bubble, kind: bubble.classList.contains("user-bubble") ? "user" : "inbox" };
    const body = el.closest(".agent-body");
    if (!body || el === body || !body.contains(el)) return null;
    const unit = el.closest<HTMLElement>(".md-code, .md-mermaid, .md-math, .katex-display, tr, li, h1, h2, h3, h4, h5, h6, p, .md-alert, blockquote");
    if (!unit || unit === body || !body.contains(unit)) return null;
    if (unit.classList.contains("katex-display")) {
      const math = unit.closest<HTMLElement>(".md-math");
      return { el: math && body.contains(math) ? math : unit, kind: "block" };
    }
    return { el: unit, kind: unit.tagName === "TR" ? "row" : "block" };
  }

  function swipeQuoteText(hit: SwipeHit): string {
    const el = hit.el;
    if (hit.kind === "user" || hit.kind === "inbox") return deps.extractMessageText(el.closest(".block-user") || el);
    if (el.classList.contains("md-code")) {
      const code = (el.querySelector("pre code")?.textContent || "").replace(/\n+$/, "");
      const lang = (el.querySelector(".md-code-lang")?.textContent || "").trim();
      return code ? "```" + (lang && lang !== "code" ? lang : "") + "\n" + code + "\n```" : "";
    }
    if (el.classList.contains("md-mermaid")) {
      const src = el.dataset.mermaidSrc || "";
      return src ? "```mermaid\n" + src.trim() + "\n```" : "";
    }
    if (hit.kind === "row") {
      const table = el.closest("table");
      const heads = el.parentElement && el.parentElement.tagName === "TBODY"
        ? [...(table?.querySelectorAll("thead th") || [])].map((th) => trimSelectionText(plainText(th.cloneNode(true))))
        : [];
      return [...el.children].map((cell, i) => {
        const value = trimSelectionText(plainText(cell.cloneNode(true))).replace(/\s*\n\s*/g, " ");
        return heads[i] ? `${heads[i]}: ${value}` : value;
      }).filter(Boolean).join("\n");
    }
    const clone = el.cloneNode(true) as HTMLElement;
    if (el.tagName === "LI") clone.querySelectorAll("ul, ol").forEach((n) => n.remove());
    clone.querySelectorAll(".md-code-head, .md-carousel-nav, .embed-expand-btn").forEach((n) => n.remove());
    return trimSelectionText(plainText(clone));
  }

  const swipeTargets = (hit: SwipeHit): HTMLElement[] =>
    hit.kind === "row" ? (Array.from(hit.el.children) as HTMLElement[]) : [hit.el];

  function swipeScrollerWants(target: HTMLElement | null): boolean {
    if (!target) return false;
    const stop = target.closest?.(".agent-body, .block-user, .inbox-card");
    for (let el: HTMLElement | null = target; el && el !== stop; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible" &&
          el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
    }
    return false;
  }

  let swipe: SwipeState | null = null;
  let wheelQuiet = 0;
  let fingersDown = false;
  let wheelCoasting = false;

  function swipeMove(dx: number) {
    if (!swipe) return;
    const pull = Math.max(0, -dx);
    const over = pull - SWIPE_QUOTE_AT;
    const shown = over <= 0 ? pull : SWIPE_QUOTE_AT + (swipe.touch ? over * 0.3 : SWIPE_WHEEL_OVER * (1 - Math.exp(-over / SWIPE_WHEEL_OVER)));
    for (const t of swipe.targets) t.style.transform = shown ? `translateX(${-shown}px)` : "";
    const armed = pull >= SWIPE_QUOTE_AT;
    if (armed !== swipe.armed) {
      swipe.armed = armed;
      if (armed) postToSwift({ action: "haptic", style: "light" });
    }
    const r = swipe.rect;
    if (!r) return;
    const p = Math.min(1, shown / SWIPE_QUOTE_AT);
    swipeMark.hidden = false;
    swipeMark.style.left = `${Math.round(r.right - 14 - Math.min(shown, SWIPE_QUOTE_AT) / 2)}px`;
    swipeMark.style.top = `${Math.round(Math.max(r.top, Math.min(r.bottom, r.top + r.height / 2)) - 14)}px`;
    swipeMark.style.opacity = String(p);
    swipeMark.style.transform = `scale(${0.6 + 0.4 * p})`;
    swipeMark.classList.toggle("armed", armed);
  }

  function swipeEnd(commit: boolean) {
    const s = swipe;
    swipe = null;
    if (!s) return;
    if (s.engaged) window.SwarmTrace?.log?.("swipe", { end: s.touch ? "touch" : fingersDown ? "fingers down" : "wheel", armed: s.armed, quote: Boolean(commit && s.armed) });
    if (s.engaged) {
      for (const t of s.targets) {
        t.classList.add("swipe-back");
        t.style.transform = "";
        const done = () => { t.classList.remove("swipe-back"); t.removeEventListener("transitionend", done); };
        t.addEventListener("transitionend", done);
        setTimeout(done, motionMs(400)); // design-lint: allow (fallback for a transition that never ends, past --t-slow)
      }
      swipeMark.classList.add("swipe-back");
      swipeMark.style.opacity = "0";
      swipeMark.style.transform = "scale(0.6)";
      setTimeout(() => { if (!swipe) { swipeMark.hidden = true; swipeMark.classList.remove("swipe-back", "armed"); } }, motionMs(300)); // design-lint: allow (hides the mark after its --t-slow fade)
    }
    if (commit && s.armed) {
      deps.insertQuote(s.text, { focus: !s.touch, unique: true });
    }
  }

  function swipeBegin(target: EventTarget | null, x: number, y: number, touch: boolean) {
    if (swipe) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    const hit = swipeBlockAt(target);
    if (!hit) return;
    // An in-place promotion can reuse the element before the finger lifts.
    const text = swipeQuoteText(hit);
    if (!text) return;
    const tEl = target as HTMLElement | null;
    swipe = {
      hit, text, x0: x, y0: y, touch, engaged: false, armed: false,
      scroller: swipeScrollerWants(tEl?.closest ? tEl : tEl?.parentElement || null),
      targets: swipeTargets(hit), rect: null, wheelX: 0,
    };
  }

  function swipeDecide(dx: number, dy: number): boolean {
    if (!swipe || swipe.engaged) return Boolean(swipe && swipe.engaged);
    const ax = Math.abs(dx), ay = Math.abs(dy);
    if (ay > 10 && ay >= ax) { swipe = null; return false; }
    if (ax < 10) return false;
    const sel = window.getSelection();
    if (dx > 0 || ax < ay * 1.5 || swipe.scroller || (sel && !sel.isCollapsed && sel.toString().trim())) { swipe = null; return false; }
    swipe.engaged = true;
    swipe.rect = swipe.hit.el.getBoundingClientRect();
    deps.hideSelectionPill();
    return true;
  }

  document.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) { swipeEnd(false); return; }
    const t = e.touches[0];
    const edge = swipeEdge();
    if (t.clientX < edge || t.clientX > window.innerWidth - edge) return;
    swipeBegin(e.target, t.clientX, t.clientY, true);
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!swipe || !swipe.touch) return;
    if (e.touches.length !== 1) { swipeEnd(false); return; }
    const t = e.touches[0];
    const dx = t.clientX - swipe.x0, dy = t.clientY - swipe.y0;
    if (!swipeDecide(dx, dy)) return;
    if (e.cancelable) e.preventDefault();
    swipeMove(dx);
  }, { passive: false });
  document.addEventListener("touchend", () => { if (swipe && swipe.touch) swipeEnd(true); }, { passive: true });
  document.addEventListener("touchcancel", () => { if (swipe && swipe.touch) swipeEnd(false); }, { passive: true });
  let swipeSwallowClick = -1e9;
  document.addEventListener("touchend", () => { if (swipe && swipe.engaged) swipeSwallowClick = performance.now(); }, { capture: true, passive: true });
  document.addEventListener("click", (e) => {
    if (performance.now() - swipeSwallowClick < 400) { e.preventDefault(); e.stopPropagation(); } // design-lint: allow (a tap's click follows its touchend within this)
  }, true);

  function quietThen(fn: () => void) {
    clearTimeout(wheelQuiet);
    wheelQuiet = window.setTimeout(fn, 140); // design-lint: allow (a wheel gesture without phases has no end event; quiet this long ends it)
  }

  function trackpad(state: string) {
    window.SwarmTrace?.log?.("trackpad", { state, swipe: swipe && !swipe.touch ? Math.round(-swipe.wheelX) : undefined });
    fingersDown = state === "down";
    if (state === "down") { clearTimeout(wheelQuiet); wheelCoasting = false; return; }
    if (state === "cancel") {
      clearTimeout(wheelQuiet);
      wheelCoasting = false;
      if (swipe && !swipe.touch) swipeEnd(false);
      return;
    }
    if (swipe && !swipe.touch) swipeEnd(true);
    wheelCoasting = state === "lift";
    if (wheelCoasting) quietThen(() => { wheelCoasting = false; });
  }

  window.addEventListener("wheel", (e) => {
    if (e.ctrlKey) return;
    const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.5;
    if (wheelCoasting) {
      if (horizontal && e.cancelable) e.preventDefault();
      quietThen(() => { wheelCoasting = false; });
      return;
    }
    let cur: SwipeState | null = swipe;
    if (!cur) {
      if (!horizontal || e.deltaX <= 0) return;
      swipeBegin(e.target, 0, 0, false);
      cur = swipe;
      if (!cur) return;
      cur.wheelX = 0;
      if (!swipeDecide(-11, 0)) return;
    } else if (cur.touch) return;
    if (e.cancelable) e.preventDefault();
    cur.wheelX = Math.max(-(SWIPE_QUOTE_AT + 4 * SWIPE_WHEEL_OVER), Math.min(0, cur.wheelX - e.deltaX));
    swipeMove(cur.wheelX);
    if (fingersDown) clearTimeout(wheelQuiet);
    else quietThen(() => swipeEnd(true));
  }, { passive: false });

  function reset() {
    if (swipe) {
      if (!swipe.touch) clearTimeout(wheelQuiet);
      swipeEnd(false);
    }
  }

  return { reset, trackpad };
}
