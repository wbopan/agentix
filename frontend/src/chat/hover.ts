// Per-block hover action bar positioning and built-in hover timestamp placement on desktop (Mac/Web).
// Shares block-unit resolution and text extraction with swipe-to-quote so mouse hover Reply/Copy
// and touch/trackpad swipe-to-quote always target the exact same Markdown unit.
import { plainText, trimSelectionText } from "./selection";

export const BLOCK_UNIT_SELECTOR =
  ".md-code, .md-mermaid, .md-math, .katex-display, tr, li, h1, h2, h3, h4, h5, h6, p, .md-alert, blockquote";

const UNIT_QUERY_SELECTOR =
  ".md-code, .md-mermaid, .md-math, tbody tr, thead tr, li, h1, h2, h3, h4, h5, h6, p, .md-alert, blockquote";

const BAR_GAP = 10;
const RAIL_GAP = 4;
const EDGE_MARGIN = 12;
const RAIL_MIN_RIGHT_ROOM = 30;
const AGENT_BAR_DEFAULT_W = 94;
const USER_BAR_DEFAULT_W = 64;
const BAR_DEFAULT_H = 34;
const RAIL_DEFAULT_W = 26;
const RAIL_DEFAULT_H = 72;
const SEAM_TS_H = 18;
const TALL_UNIT_THRESHOLD = 96;
const AIM_SETTLE_MS = 160;

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface AdjacentBox {
  outer: DOMRect;
  content: Box;
}

function rectsOverlap(a: Box, b: Box, pad = 0): boolean {
  return (
    a.right + pad > b.left &&
    a.left - pad < b.right &&
    a.bottom + pad > b.top &&
    a.top - pad < b.bottom
  );
}

function inViewport(box: Box, safeTop: number): boolean {
  return (
    box.left >= 4 &&
    box.right <= window.innerWidth - 4 &&
    box.top >= safeTop &&
    box.bottom <= window.innerHeight - 4
  );
}

function normalizeUnit(unit: HTMLElement, body: HTMLElement): HTMLElement {
  if (unit.classList.contains("katex-display")) {
    const math = unit.closest<HTMLElement>(".md-math");
    if (math && body.contains(math)) return math;
  }
  if (unit.tagName === "P") {
    const parent = unit.parentElement;
    if (parent && body.contains(parent)) {
      if (parent.tagName === "LI") {
        // Only promote a loose single-paragraph <li><p>...</p></li> to its <li>; when markdown-it
        // renders a multi-paragraph list item, the first paragraph is bare text and only later
        // paragraphs are wrapped in <p>, so any sibling text/element means this <p> is its own unit.
        const hasOtherContent = Array.from(parent.childNodes).some((n) => {
          if (n === unit) return false;
          if (n.nodeType === Node.TEXT_NODE) return Boolean(n.textContent?.trim());
          if (n.nodeType === Node.ELEMENT_NODE) {
            const tag = (n as Element).tagName;
            return tag !== "UL" && tag !== "OL";
          }
          return false;
        });
        if (!hasOtherContent) return parent;
      } else if (parent.tagName === "BLOCKQUOTE" && parent.children.length === 1) {
        return parent;
      }
    }
  }
  return unit;
}

function collectCandidateUnits(body: HTMLElement): HTMLElement[] {
  const raw = Array.from(body.querySelectorAll<HTMLElement>(UNIT_QUERY_SELECTOR));
  const seen = new Set<HTMLElement>();
  const out: HTMLElement[] = [];
  for (const el of raw) {
    if (el === body || !body.contains(el)) continue;
    // Skip nested blocks inside code/mermaid/math/table cells so each compound unit is atomic.
    const parentCompound = el.parentElement?.closest<HTMLElement>(".md-code, .md-mermaid, .md-math, td, th");
    if (parentCompound && body.contains(parentCompound)) continue;
    const norm = normalizeUnit(el, body);
    if (seen.has(norm)) continue;
    // Skip a blockquote wrapper if it has multiple inner paragraphs that are individually selectable.
    if (norm.tagName === "BLOCKQUOTE" && norm.querySelectorAll(":scope > p").length > 1) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function countAgentUnits(body: HTMLElement): number {
  return collectCandidateUnits(body).length;
}

export function resolveAgentUnit(
  target: EventTarget | null,
  body: HTMLElement,
  clientY?: number,
): HTMLElement | null {
  const el: HTMLElement | null = target instanceof HTMLElement
    ? target
    : (target instanceof Node ? target.parentElement : null);

  if (el && el !== body && body.contains(el)) {
    const direct = el.closest<HTMLElement>(BLOCK_UNIT_SELECTOR);
    if (direct && direct !== body && body.contains(direct)) {
      return normalizeUnit(direct, body);
    }
  }

  if (typeof clientY === "number") {
    const candidates = collectCandidateUnits(body);
    // Pass 1: strictly prefer any unit whose vertical bounds contain clientY (picking the
    // smallest height so nested items like inner <li> win over outer containers).
    let containing: HTMLElement | null = null;
    let containingH = Infinity;
    let nearest: HTMLElement | null = null;
    let nearestDist = Infinity;
    for (const cand of candidates) {
      const r = cand.getBoundingClientRect();
      if (r.height <= 0) continue;
      if (clientY >= r.top && clientY <= r.bottom) {
        if (r.height < containingH) {
          containing = cand;
          containingH = r.height;
        }
      } else if (!containing) {
        const dist = clientY < r.top ? r.top - clientY : clientY - r.bottom;
        if (dist < nearestDist && dist <= 28) {
          nearest = cand;
          nearestDist = dist;
        }
      }
    }
    return containing || nearest;
  }

  return null;
}

export function extractUnitText(unit: HTMLElement): string {
  if (unit.classList.contains("md-code")) {
    const code = (unit.querySelector("pre code")?.textContent || "").replace(/\n+$/, "");
    const lang = (unit.querySelector(".md-code-lang")?.textContent || "").trim();
    return code ? "```" + (lang && lang !== "code" ? lang : "") + "\n" + code + "\n```" : "";
  }
  if (unit.classList.contains("md-mermaid")) {
    const src = unit.dataset.mermaidSrc || "";
    return src ? "```mermaid\n" + src.trim() + "\n```" : "";
  }
  if (unit.tagName === "TR") {
    const table = unit.closest("table");
    const heads = unit.parentElement && unit.parentElement.tagName === "TBODY"
      ? [...(table?.querySelectorAll("thead th") || [])].map((th) => trimSelectionText(plainText(th.cloneNode(true))))
      : [];
    return [...unit.children].map((cell, i) => {
      const value = trimSelectionText(plainText(cell.cloneNode(true))).replace(/\s*\n\s*/g, " ");
      return heads[i] ? `${heads[i]}: ${value}` : value;
    }).filter(Boolean).join("\n");
  }
  const clone = unit.cloneNode(true) as HTMLElement;
  if (unit.tagName === "LI") clone.querySelectorAll("ul, ol").forEach((n) => n.remove());
  clone.querySelectorAll(".md-code-head, .md-tools, .md-carousel-nav, .embed-expand-btn").forEach((n) => n.remove());
  return trimSelectionText(plainText(clone));
}

/** Measure the tight vertical bounds of actual content (text/blocks) inside a bubble container
 *  so seam-corridor placement never touches glyphs even when consecutive bubbles are clustered. */
function getBubbleContentRect(container: HTMLElement, fallback: DOMRect): Box {
  const scope = container.classList.contains("user-bubble")
    ? (container.querySelector<HTMLElement>(":scope > .user-card") || container)
    : container;
  let top = Infinity;
  let bottom = -Infinity;
  let left = Infinity;
  let right = -Infinity;

  for (const child of Array.from(scope.children) as HTMLElement[]) {
    if (child.hidden || child.classList.contains("msg-hover-bar") || child.classList.contains("msg-hover-ts") || child.classList.contains("user-tail") || child.classList.contains("user-more")) {
      continue;
    }
    const r = child.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if (r.top < top) top = r.top;
    if (r.bottom > bottom) bottom = r.bottom;
    if (r.left < left) left = r.left;
    if (r.right > right) right = r.right;
  }

  if (top === Infinity || bottom === -Infinity) {
    return { left: fallback.left, right: fallback.right, top: fallback.top, bottom: fallback.bottom };
  }
  return { left, right, top, bottom };
}

function getAdjacentSiblingBox(bubble: HTMLElement, dir: "prev" | "next"): AdjacentBox | null {
  const pair = bubble.closest<HTMLElement>(".user-reply-pair, .user-reply-trailing");
  if (pair) {
    const pairSib = (dir === "next" ? pair.nextElementSibling : pair.previousElementSibling) as HTMLElement | null;
    if (pairSib) {
      const r = pairSib.getBoundingClientRect();
      if (r.height > 0) return { outer: r, content: getBubbleContentRect(pairSib, r) };
    }
  }
  const slot = bubble.closest<HTMLElement>("[data-block-id]");
  if (!slot) return null;
  for (
    let sib = (dir === "next" ? slot.nextElementSibling : slot.previousElementSibling) as HTMLElement | null;
    sib;
    sib = (dir === "next" ? sib.nextElementSibling : sib.previousElementSibling) as HTMLElement | null
  ) {
    if (sib.hidden || sib.classList.contains("leaving") || sib.classList.contains("meta-host")) continue;
    const inner = sib.querySelector<HTMLElement>(".agent-body, .user-bubble, .icard, .question-card, .bpanel, .att-output-row, .att-media-group") || sib;
    const r = inner.getBoundingClientRect();
    if (r.height <= 0) continue;
    return { outer: r, content: getBubbleContentRect(inner, r) };
  }
  return null;
}

function clearTimestampPlacement(tsEl: HTMLElement, bubble: HTMLElement): void {
  delete tsEl.dataset.tsOutside;
  delete tsEl.dataset.tsAlign;
  delete tsEl.dataset.tsPos;
  delete tsEl.dataset.tsHidden;
  bubble.style.removeProperty("--hover-ts-top");
}

/** Measure whether the bottom-right corner inside `.agent-body` has enough clear trailing room
 *  for `.msg-hover-ts` without touching the last visible line of text or edge-to-edge bands. */
function needsOutsideTimestamp(bubble: HTMLElement, body: HTMLElement, tsEl: HTMLElement): { outside: boolean; alignLeft: boolean; tsW: number; tsH: number } {
  const bRect = bubble.getBoundingClientRect();
  const tsW = tsEl.offsetWidth || 78;
  const tsH = tsEl.offsetHeight || 22;
  const alignLeft = bRect.width < tsW + 8;

  if (bRect.width < tsW + 48 || bRect.height < tsH + 22) {
    return { outside: true, alignLeft, tsW, tsH };
  }

  const lastChild = body.lastElementChild as HTMLElement | null;
  if (
    lastChild &&
    (lastChild.matches(".md-code, .md-table-wrap, .md-mermaid, .md-carousel, .md-math, .agent-embed, hr") ||
      Boolean(lastChild.querySelector("img, .md-img-frame")))
  ) {
    return { outside: true, alignLeft, tsW, tsH };
  }

  // Walk backwards from the end of `body` to find the last non-whitespace text node.
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let lastText: Text | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.data.trim()) lastText = node;
  }
  if (!lastText) return { outside: true, alignLeft, tsW, tsH };

  const data = lastText.data;
  let end = data.length;
  while (end > 0 && /\s/.test(data[end - 1])) end -= 1;
  if (end <= 0) return { outside: true, alignLeft, tsW, tsH };

  try {
    const range = document.createRange();
    range.setStart(lastText, Math.max(0, end - 1));
    range.setEnd(lastText, end);
    const rects = range.getClientRects();
    const lastRect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
    if (lastRect.width > 0 || lastRect.height > 0) {
      const collidesY = lastRect.bottom > bRect.bottom - tsH - 10;
      const collidesX = lastRect.right > bRect.right - tsW - 18;
      if (collidesY && collidesX) {
        return { outside: true, alignLeft, tsW, tsH };
      }
    }
  } catch {
    return { outside: true, alignLeft, tsW, tsH };
  }
  return { outside: false, alignLeft: false, tsW, tsH };
}

export interface HoverControllerDeps {
  root: HTMLElement;
  getPlatform: () => string;
  getScreen: () => string;
  getSafeTop?: () => number;
}

export interface HoverController {
  getActiveUnit: (bubble: HTMLElement) => HTMLElement | null;
  refresh: () => void;
  clear: () => void;
}

export function createHoverController(deps: HoverControllerDeps): HoverController {
  const { root } = deps;
  const activeUnitByBubble = new WeakMap<HTMLElement, HTMLElement>();
  let highlightedUnit: HTMLElement | null = null;
  let currentBubble: HTMLElement | null = null;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let hasPointer = false;
  let aimAnchor: { x: number; y: number; bubble: HTMLElement; unit: HTMLElement } | null = null;
  let aimTimer: number | null = null;

  function clearAim(): void {
    if (aimTimer !== null) {
      window.clearTimeout(aimTimer);
      aimTimer = null;
    }
    aimAnchor = null;
  }

  function clearHighlight(): void {
    if (highlightedUnit) {
      highlightedUnit.classList.remove("hover-unit-active");
      highlightedUnit = null;
    }
  }

  function clear(): void {
    clearAim();
    clearHighlight();
    currentBubble = null;
  }

  function safeViewportTop(): number {
    return (deps.getSafeTop ? deps.getSafeTop() : 0) + 4;
  }

  function computeTallBarTop(targetRect: DOMRect, bRect: DOMRect, barH: number): number {
    const safeTop = (deps.getSafeTop ? deps.getSafeTop() : 0) + 12;
    const visTop = Math.max(targetRect.top + 4, safeTop);
    const visMax = Math.max(visTop, Math.min(targetRect.bottom, window.innerHeight - 60) - barH);
    const desired = Math.min(visMax, visTop);
    return desired - bRect.top;
  }

  function clampBarTopToViewport(barTop: number, bRect: DOMRect, barH: number): number {
    const minVp = safeViewportTop() - bRect.top;
    const maxVp = Math.max(minVp, window.innerHeight - 8 - barH - bRect.top);
    return Math.min(maxVp, Math.max(minVp, barTop));
  }

  function positionAgentBubble(bubble: HTMLElement, unit: HTMLElement | null, isMultiUnit: boolean): void {
    const bar = bubble.querySelector<HTMLElement>(":scope > .msg-hover-bar");
    const body = bubble.querySelector<HTMLElement>(":scope > .agent-body");
    const tsEl = bubble.querySelector<HTMLElement>(":scope > .msg-hover-ts");
    const bRect = bubble.getBoundingClientRect();
    if (bRect.width <= 0 || bRect.height <= 0) return;

    const rightRoom = window.innerWidth - bRect.right;
    const safeTop = safeViewportTop();
    let barW = AGENT_BAR_DEFAULT_W;
    let barH = BAR_DEFAULT_H;
    let useRail = false;
    let tucked = false;
    let barTop = 6;
    let barBox: Box | null = null;

    if (bar) {
      // Cache horizontal pill width whenever the bar is in horizontal mode so layout decisions
      // never oscillate when switching to or from the compact vertical right-gutter rail.
      const isCurrentlyRail = bar.classList.contains("is-rail");
      const horizW = isCurrentlyRail
        ? (Number(bubble.dataset.hoverHorizW) || AGENT_BAR_DEFAULT_W)
        : (bar.offsetWidth || AGENT_BAR_DEFAULT_W);
      if (!isCurrentlyRail && horizW > 0) bubble.dataset.hoverHorizW = String(Math.round(horizW));

      const needsNarrow = rightRoom < horizW + BAR_GAP + EDGE_MARGIN;
      useRail = needsNarrow && rightRoom >= RAIL_MIN_RIGHT_ROOM;
      tucked = needsNarrow && !useRail;

      bar.classList.toggle("is-rail", useRail);
      bar.classList.toggle("is-tucked", tucked);

      // Read post-layout dimensions after toggling rail/tucked so vertical rail height is exact.
      barW = bar.offsetWidth || (useRail ? RAIL_DEFAULT_W : AGENT_BAR_DEFAULT_W);
      barH = bar.offsetHeight || (useRail ? RAIL_DEFAULT_H : BAR_DEFAULT_H);
      bubble.style.setProperty("--hover-bar-w", `${Math.round(barW)}px`);

      const targetRect = unit ? unit.getBoundingClientRect() : bRect;
      const relTop = targetRect.top - bRect.top;
      const relH = targetRect.height;

      if (relH > TALL_UNIT_THRESHOLD) {
        barTop = computeTallBarTop(targetRect, bRect, barH);
      } else if (tucked) {
        barTop = -barH - 4;
      } else if (!isMultiUnit && bRect.height <= 52) {
        barTop = (bRect.height - barH) / 2;
      } else {
        barTop = relTop + (relH - barH) / 2;
      }

      if (!useRail && !tucked) {
        const minTop = Math.min(0, (bRect.height - barH) / 2);
        const maxTop = Math.max(minTop, bRect.height - barH);
        barTop = Math.min(maxTop, Math.max(minTop, barTop));
      }
      barTop = Math.round(clampBarTopToViewport(barTop, bRect, barH));
      bubble.style.setProperty("--hover-bar-top", `${barTop}px`);

      const barLeft = useRail
        ? bRect.right + RAIL_GAP
        : tucked
          ? bRect.left + Math.max(0, bRect.width - barW - 8)
          : bRect.right + BAR_GAP;
      barBox = {
        left: barLeft,
        right: barLeft + barW,
        top: bRect.top + barTop,
        bottom: bRect.top + barTop + barH,
      };
    }

    if (tsEl && body) {
      clearTimestampPlacement(tsEl, bubble);
      const { outside, alignLeft, tsW, tsH } = needsOutsideTimestamp(bubble, body, tsEl);
      const overlapsBar = (box: Box, pad = 2) => Boolean(barBox && rectsOverlap(box, barBox, pad));

      // 1. Inside bottom-right corner when text leaves clean trailing room and bar does not touch it.
      if (!outside) {
        const insideBox: Box = {
          left: bRect.right - 8 - tsW,
          right: bRect.right - 8,
          top: bRect.bottom - 7 - tsH,
          bottom: bRect.bottom - 7,
        };
        if (!overlapsBar(insideBox, 2)) return;
      }

      const prevSib = getAdjacentSiblingBox(bubble, "prev");
      const nextSib = getAdjacentSiblingBox(bubble, "next");
      const selfContent = getBubbleContentRect(body, bRect);
      const tsLeft = alignLeft ? bRect.left + 2 : bRect.right - 4 - tsW;
      const tsRight = tsLeft + tsW;

      // 2. Right corridor outside the bubble on wide panes.
      if (!useRail && !tucked && rightRoom >= tsW + BAR_GAP + EDGE_MARGIN) {
        const rightBox: Box = {
          left: bRect.right + BAR_GAP,
          right: bRect.right + BAR_GAP + tsW,
          top: bRect.bottom - 7 - tsH,
          bottom: bRect.bottom - 7,
        };
        if (inViewport(rightBox, safeTop) && !overlapsBar(rightBox, 4)) {
          tsEl.dataset.tsPos = "right";
          return;
        }
        const afterBarBox: Box = {
          left: bRect.right + barW + BAR_GAP + 8,
          right: bRect.right + barW + BAR_GAP + 8 + tsW,
          top: bRect.top + barTop + 6,
          bottom: bRect.top + barTop + 6 + tsH,
        };
        if (inViewport(afterBarBox, safeTop) && !overlapsBar(afterBarBox, 2)) {
          tsEl.dataset.tsPos = "after-bar";
          return;
        }
        const rightAboveBox: Box = {
          left: bRect.right + BAR_GAP,
          right: bRect.right + BAR_GAP + tsW,
          top: bRect.top + barTop - tsH - 4,
          bottom: bRect.top + barTop - 4,
        };
        if (
          inViewport(rightAboveBox, safeTop) &&
          !overlapsBar(rightAboveBox, 2) &&
          (!prevSib || !rectsOverlap(rightAboveBox, prevSib.outer, 2))
        ) {
          tsEl.dataset.tsPos = "right-above-bar";
          return;
        }
      }

      // 3. Outside below when clear of the next sibling, bar, and viewport bottom.
      const belowBox: Box = {
        left: tsLeft,
        right: tsRight,
        top: bRect.bottom + 4,
        bottom: bRect.bottom + 4 + tsH,
      };
      if (
        inViewport(belowBox, safeTop) &&
        !overlapsBar(belowBox, 2) &&
        (!nextSib || !rectsOverlap(belowBox, nextSib.outer, 2))
      ) {
        tsEl.dataset.tsOutside = "1";
        if (alignLeft) tsEl.dataset.tsAlign = "left";
        return;
      }

      // 4. Outside above when clear of the previous sibling, bar, and viewport top.
      const aboveBox: Box = {
        left: tsLeft,
        right: tsRight,
        top: bRect.top - 4 - tsH,
        bottom: bRect.top - 4,
      };
      if (
        inViewport(aboveBox, safeTop) &&
        !overlapsBar(aboveBox, 2) &&
        (!prevSib || !rectsOverlap(aboveBox, prevSib.outer, 2))
      ) {
        tsEl.dataset.tsPos = "above";
        if (alignLeft) tsEl.dataset.tsAlign = "left";
        return;
      }

      // 5. Compact 18 px pill centered in the text-free padding seam between clustered bubbles.
      const trySeam = (gapTop: number, gapBottom: number): boolean => {
        if (gapBottom - gapTop < SEAM_TS_H + 4) return false;
        const centerY = (gapTop + gapBottom) / 2;
        const seamTop = Math.round(centerY - SEAM_TS_H / 2);
        const seamBox: Box = {
          left: tsLeft,
          right: tsRight,
          top: seamTop,
          bottom: seamTop + SEAM_TS_H,
        };
        if (!inViewport(seamBox, safeTop) || overlapsBar(seamBox, 2)) return false;
        tsEl.dataset.tsPos = "seam";
        if (alignLeft) tsEl.dataset.tsAlign = "left";
        bubble.style.setProperty("--hover-ts-top", `${Math.round(seamTop - bRect.top)}px`);
        return true;
      };

      if (nextSib && trySeam(selfContent.bottom, nextSib.content.top)) return;
      if (prevSib && trySeam(prevSib.content.bottom, selfContent.top)) return;

      // 6. All four sides and both seams are blocked (e.g. stacked edge-to-edge bands in a very
      // narrow pane): hide the timestamp rather than overlapping text, controls, or viewport edges.
      tsEl.dataset.tsHidden = "1";
    }
  }

  function positionUserBubble(bubble: HTMLElement): void {
    const bar = bubble.querySelector<HTMLElement>(":scope > .msg-hover-bar");
    const tsEl = bubble.querySelector<HTMLElement>(":scope > .msg-hover-ts");
    const card = bubble.querySelector<HTMLElement>(":scope > .user-card") || bubble;
    const bRect = bubble.getBoundingClientRect();
    const cRect = card.getBoundingClientRect();
    if (bRect.width <= 0 || cRect.height <= 0) return;

    const leftRoom = bRect.left;
    const safeTop = safeViewportTop();
    let barW = USER_BAR_DEFAULT_W;
    let barH = BAR_DEFAULT_H;
    let tucked = false;
    let barTop = 6;
    let barBox: Box | null = null;

    if (bar) {
      barW = bar.offsetWidth || USER_BAR_DEFAULT_W;
      barH = bar.offsetHeight || BAR_DEFAULT_H;
      tucked = leftRoom < barW + BAR_GAP + EDGE_MARGIN;
      bar.classList.toggle("is-tucked", tucked);
      bubble.style.setProperty("--hover-bar-w", `${Math.round(barW)}px`);

      if (cRect.height > TALL_UNIT_THRESHOLD) {
        barTop = computeTallBarTop(cRect, bRect, barH);
      } else if (tucked) {
        barTop = -barH - 4;
      } else {
        const cardOffset = cRect.top - bRect.top;
        barTop = cardOffset + (cRect.height - barH) / 2;
      }
      barTop = Math.round(clampBarTopToViewport(barTop, bRect, barH));
      bubble.style.setProperty("--hover-bar-top", `${barTop}px`);

      const barLeft = tucked ? bRect.right - 4 - barW : bRect.left - BAR_GAP - barW;
      barBox = {
        left: barLeft,
        right: barLeft + barW,
        top: bRect.top + barTop,
        bottom: bRect.top + barTop + barH,
      };
    }

    if (tsEl) {
      clearTimestampPlacement(tsEl, bubble);
      const tsW = tsEl.offsetWidth || 78;
      const tsH = tsEl.offsetHeight || 22;
      const tsRight = bRect.right - 4;
      const tsLeft = tsRight - tsW;
      const prevSib = getAdjacentSiblingBox(bubble, "prev");
      const nextSib = getAdjacentSiblingBox(bubble, "next");
      const selfContent = getBubbleContentRect(bubble, bRect);
      const overlapsBar = (box: Box, pad = 2) => Boolean(barBox && rectsOverlap(box, barBox, pad));

      const belowBox: Box = {
        left: tsLeft,
        right: tsRight,
        top: bRect.bottom + 4,
        bottom: bRect.bottom + 4 + tsH,
      };
      if (
        inViewport(belowBox, safeTop) &&
        !overlapsBar(belowBox, 2) &&
        (!nextSib || !rectsOverlap(belowBox, nextSib.outer, 2))
      ) {
        tsEl.dataset.tsOutside = "1";
        return;
      }

      if (!tucked) {
        const beforeBarBox: Box = {
          left: bRect.left - barW - BAR_GAP - 8 - tsW,
          right: bRect.left - barW - BAR_GAP - 8,
          top: bRect.top + barTop + 6,
          bottom: bRect.top + barTop + 6 + tsH,
        };
        if (inViewport(beforeBarBox, safeTop) && !overlapsBar(beforeBarBox, 2)) {
          tsEl.dataset.tsPos = "before-bar";
          return;
        }
        const leftBox: Box = {
          left: bRect.left - BAR_GAP - tsW,
          right: bRect.left - BAR_GAP,
          top: bRect.bottom - 7 - tsH,
          bottom: bRect.bottom - 7,
        };
        if (inViewport(leftBox, safeTop) && !overlapsBar(leftBox, 4)) {
          tsEl.dataset.tsPos = "left";
          return;
        }
      }

      const aboveBox: Box = {
        left: tsLeft,
        right: tsRight,
        top: bRect.top - 4 - tsH,
        bottom: bRect.top - 4,
      };
      if (
        inViewport(aboveBox, safeTop) &&
        !overlapsBar(aboveBox, 2) &&
        (!prevSib || !rectsOverlap(aboveBox, prevSib.outer, 2))
      ) {
        tsEl.dataset.tsPos = "above";
        return;
      }

      const trySeam = (gapTop: number, gapBottom: number): boolean => {
        if (gapBottom - gapTop < SEAM_TS_H + 4) return false;
        const centerY = (gapTop + gapBottom) / 2;
        const seamTop = Math.round(centerY - SEAM_TS_H / 2);
        const seamBox: Box = {
          left: tsLeft,
          right: tsRight,
          top: seamTop,
          bottom: seamTop + SEAM_TS_H,
        };
        if (!inViewport(seamBox, safeTop) || overlapsBar(seamBox, 2)) return false;
        tsEl.dataset.tsPos = "seam";
        bubble.style.setProperty("--hover-ts-top", `${Math.round(seamTop - bRect.top)}px`);
        return true;
      };

      if (nextSib && trySeam(selfContent.bottom, nextSib.content.top)) return;
      if (prevSib && trySeam(prevSib.content.bottom, selfContent.top)) return;
      tsEl.dataset.tsHidden = "1";
    }
  }

  // Keep hit geometry current across reflow and wheel tails, but reveal it
  // only after intentional pointer travel. Synthetic touch hover never opts in.
  let lock: { x: number; y: number; radius: number } | undefined;
  const html = document.documentElement;
  function suppress(radius: number, x = lastPointerX, y = lastPointerY) {
    lock = { x, y, radius };
    html.classList.add("hover-suspended");
    clearAim();
  }
  function isPointerChat(): boolean {
    return (deps.getPlatform() === "mac" || html.dataset.platform === "mac" || html.dataset.pointerHover === "1") &&
      deps.getScreen() === "chat";
  }

  function applyAgentUnit(agentBubble: HTMLElement, body: HTMLElement, unit: HTMLElement | null): void {
    const isMultiUnit = countAgentUnits(body) > 1;
    if (unit) {
      activeUnitByBubble.set(agentBubble, unit);
    } else {
      activeUnitByBubble.delete(agentBubble);
    }
    if (isMultiUnit && unit) {
      if (highlightedUnit !== unit) {
        clearHighlight();
        highlightedUnit = unit;
        highlightedUnit.classList.add("hover-unit-active");
      }
    } else {
      clearHighlight();
    }
    positionAgentBubble(agentBubble, unit, isMultiUnit);
  }

  function syncFromPointer(): void {
    if (!isPointerChat()) {
      if (highlightedUnit && !highlightedUnit.isConnected) clearHighlight();
      return;
    }
    const docEl = document.documentElement;
    if (docEl.classList.contains("is-selecting") || docEl.classList.contains("has-selection")) {
      clearAim();
      clearHighlight();
      return;
    }
    if (!hasPointer) {
      if (!currentBubble || !currentBubble.isConnected) {
        if (highlightedUnit && !highlightedUnit.isConnected) clearHighlight();
        return;
      }
      if (currentBubble.classList.contains("agent-bubble")) {
        const body = currentBubble.querySelector<HTMLElement>(":scope > .agent-body");
        if (!body) return;
        const unit = activeUnitByBubble.get(currentBubble) || null;
        applyAgentUnit(currentBubble, body, unit && unit.isConnected && body.contains(unit) ? unit : null);
      } else if (currentBubble.classList.contains("user-bubble")) {
        positionUserBubble(currentBubble);
      }
      return;
    }

    const hit = document.elementFromPoint(lastPointerX, lastPointerY) as HTMLElement | null;
    if (!hit) {
      if (currentBubble) clear();
      return;
    }
    const onBar = hit.closest<HTMLElement>(".msg-hover-bar");
    if (onBar) {
      const owner = onBar.closest<HTMLElement>(".agent-bubble, .user-bubble");
      if (owner && owner.classList.contains("agent-bubble")) {
        currentBubble = owner;
        const body = owner.querySelector<HTMLElement>(":scope > .agent-body");
        if (!body) return;
        let unit = activeUnitByBubble.get(owner) || null;
        if (!unit || !unit.isConnected || !body.contains(unit)) {
          unit = resolveAgentUnit(null, body, lastPointerY);
        }
        applyAgentUnit(owner, body, unit);
      } else if (owner && owner.classList.contains("user-bubble")) {
        clearHighlight();
        currentBubble = owner;
        positionUserBubble(owner);
      }
      return;
    }

    const agentBubble = hit.closest<HTMLElement>(".transcript-blocks .agent-bubble");
    if (agentBubble) {
      clearAim();
      currentBubble = agentBubble;
      const body = agentBubble.querySelector<HTMLElement>(":scope > .agent-body");
      if (!body) return;
      const unit = resolveAgentUnit(hit, body, lastPointerY);
      applyAgentUnit(agentBubble, body, unit);
      if (unit) aimAnchor = { x: lastPointerX, y: lastPointerY, bubble: agentBubble, unit };
      return;
    }

    const userBubble = hit.closest<HTMLElement>(".transcript-blocks .user-bubble");
    if (userBubble) {
      clearAim();
      clearHighlight();
      currentBubble = userBubble;
      positionUserBubble(userBubble);
      return;
    }

    if (currentBubble) clear();
  }

  function isAimingAtBar(
    x: number,
    y: number,
    prevX: number,
    agentBubble: HTMLElement,
    lockedUnit: HTMLElement,
  ): boolean {
    if (!aimAnchor || aimAnchor.bubble !== agentBubble || aimAnchor.unit !== lockedUnit) return false;
    if (x <= prevX || x <= aimAnchor.x) return false;
    const bar = agentBubble.querySelector<HTMLElement>(":scope > .msg-hover-bar");
    if (!bar) return false;
    const barRect = bar.getBoundingClientRect();
    if (barRect.width <= 0 || barRect.height <= 0) return false;
    if (barRect.left <= aimAnchor.x || x > barRect.left + 4) return false;
    const t = Math.min(1, (x - aimAnchor.x) / Math.max(1, barRect.left - aimAnchor.x));
    const minY = aimAnchor.y + (barRect.top - 6 - aimAnchor.y) * t;
    const maxY = aimAnchor.y + (barRect.bottom + 6 - aimAnchor.y) * t;
    return y >= minY && y <= maxY;
  }

  function refresh(): void {
    if (!lock) syncFromPointer();
  }

  function handlePointerMove(e: PointerEvent): void {
    if (e.pointerType === "touch" || deps.getScreen() !== "chat") return;
    if (lock && Math.hypot(e.clientX - lock.x, e.clientY - lock.y) < lock.radius) return;
    lock = undefined;
    html.classList.remove("hover-suspended");
    if (e.pointerType === "mouse" && html.dataset.platform === "ios") html.dataset.pointerHover = "1";
    const prevX = lastPointerX;
    const hadPrev = hasPointer;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    hasPointer = true;
    if (!isPointerChat()) return;
    const docEl = document.documentElement;
    if (docEl.classList.contains("is-selecting") || docEl.classList.contains("has-selection")) {
      clearAim();
      clearHighlight();
      return;
    }

    const target = e.target as HTMLElement | null;
    if (!target) return;

    // Moving onto the floating bar itself keeps the locked bubble and unit completely stable.
    const onBar = target.closest<HTMLElement>(".msg-hover-bar");
    if (onBar) {
      if (aimTimer !== null) {
        window.clearTimeout(aimTimer);
        aimTimer = null;
      }
      const owner = onBar.closest<HTMLElement>(".agent-bubble, .user-bubble");
      if (owner && owner.classList.contains("agent-bubble")) {
        currentBubble = owner;
        const lockedUnit = activeUnitByBubble.get(owner) || null;
        if (lockedUnit && lockedUnit.isConnected && highlightedUnit !== lockedUnit) {
          const body = owner.querySelector<HTMLElement>(":scope > .agent-body");
          if (body && countAgentUnits(body) > 1) {
            clearHighlight();
            highlightedUnit = lockedUnit;
            highlightedUnit.classList.add("hover-unit-active");
          }
        }
      }
      return;
    }

    const agentBubble = target.closest<HTMLElement>(".transcript-blocks .agent-bubble");
    if (agentBubble) {
      const sameBubble = currentBubble === agentBubble;
      currentBubble = agentBubble;
      const body = agentBubble.querySelector<HTMLElement>(":scope > .agent-body");
      if (!body) return;
      const unit = resolveAgentUnit(target, body, e.clientY);
      const lockedUnit = sameBubble ? (activeUnitByBubble.get(agentBubble) || null) : null;

      // Preserve the active unit during a straight-line rightward sweep toward the right-side bar
      // (including diagonal sweeps to top/bottom buttons on a compact vertical rail or tight list),
      // settling onto the hovered sibling after AIM_SETTLE_MS if the pointer stops over it instead.
      if (
        hadPrev &&
        lockedUnit &&
        lockedUnit.isConnected &&
        body.contains(lockedUnit) &&
        unit !== lockedUnit &&
        isAimingAtBar(e.clientX, e.clientY, prevX, agentBubble, lockedUnit)
      ) {
        if (aimTimer !== null) window.clearTimeout(aimTimer);
        aimTimer = window.setTimeout(() => {
          aimTimer = null;
          aimAnchor = null;
          syncFromPointer();
        }, AIM_SETTLE_MS);
        return;
      }

      if (aimTimer !== null) {
        window.clearTimeout(aimTimer);
        aimTimer = null;
      }
      applyAgentUnit(agentBubble, body, unit);
      aimAnchor = unit ? { x: e.clientX, y: e.clientY, bubble: agentBubble, unit } : null;
      return;
    }

    const userBubble = target.closest<HTMLElement>(".transcript-blocks .user-bubble");
    if (userBubble) {
      clearAim();
      clearHighlight();
      currentBubble = userBubble;
      positionUserBubble(userBubble);
      return;
    }

    if (currentBubble) {
      clearAim();
      clearHighlight();
      currentBubble = null;
    }
  }

  root.addEventListener("pointermove", handlePointerMove, { passive: true });
  root.addEventListener("pointerleave", () => {
    hasPointer = false;
    clear();
  }, { passive: true });
  window.addEventListener("blur", () => {
    hasPointer = false;
    clear();
  });
  root.addEventListener("focusin", (e) => {
    if (!isPointerChat()) return;
    const t = e.target as HTMLElement | null;
    // Reposition only for keyboard focus (`:focus-visible`), never for mouse pointerdown focus
    // which could move the button before pointerup/click fires.
    if (!t || !t.matches(":focus-visible")) return;
    const bar = t.closest<HTMLElement>(".msg-hover-bar");
    if (!bar) return;
    const agentBubble = bar.closest<HTMLElement>(".agent-bubble");
    if (agentBubble) {
      const body = agentBubble.querySelector<HTMLElement>(":scope > .agent-body");
      const unit = activeUnitByBubble.get(agentBubble) || null;
      positionAgentBubble(agentBubble, unit && unit.isConnected ? unit : null, Boolean(body && countAgentUnits(body) > 1));
      return;
    }
    const userBubble = bar.closest<HTMLElement>(".user-bubble");
    if (userBubble) positionUserBubble(userBubble);
  });
  root.addEventListener("pointerdown", e => {
    if (e.pointerType !== "touch") return;
    delete html.dataset.pointerHover;
    hasPointer = false;
    clear();
    suppress(2, e.clientX, e.clientY);
  }, true);
  root.addEventListener("contextmenu", e => suppress(6, e.clientX, e.clientY), true);
  document.addEventListener("toggle", e => {
    if (e.target instanceof HTMLDialogElement && e.target.open) suppress(2);
  }, true);
  // Keep the logical Reply/Copy target current after a wheel gesture, without
  // measuring passing bubbles during momentum or showing the bar at rest.
  let wheelEnd = 0;
  window.addEventListener("scroll", () => {
    if (!hasPointer) return;
    if (!lock) suppress(2);
    clearTimeout(wheelEnd);
    wheelEnd = window.setTimeout(() => {
      if (hasPointer && lock?.radius === 2) syncFromPointer();
    }, 44);
  }, { passive: true });
  window.addEventListener("resize", () => {
    refresh();
  }, { passive: true });

  return {
    getActiveUnit: (bubble: HTMLElement) => {
      const u = activeUnitByBubble.get(bubble);
      return u && u.isConnected ? u : null;
    },
    refresh,
    clear,
  };
}
