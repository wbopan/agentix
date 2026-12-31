// Per-block hover action bar positioning and built-in hover timestamp placement on desktop (Mac/Web).
// Shares block-unit resolution and text extraction with swipe-to-quote so mouse hover Reply/Copy
// and touch/trackpad swipe-to-quote always target the exact same Markdown unit.
import { plainText, trimSelectionText } from "./selection";

export const BLOCK_UNIT_SELECTOR =
  ".md-code, .md-mermaid, .md-math, .katex-display, tr, li, h1, h2, h3, h4, h5, h6, p, .md-alert, blockquote";

const UNIT_QUERY_SELECTOR =
  ".md-code, .md-mermaid, .md-math, tbody tr, thead tr, li, h1, h2, h3, h4, h5, h6, p, .md-alert, blockquote";

const BAR_GAP = 10;
const EDGE_MARGIN = 12;
const AGENT_BAR_DEFAULT_W = 94;
const USER_BAR_DEFAULT_W = 64;
const BAR_DEFAULT_H = 34;
const TALL_UNIT_THRESHOLD = 96;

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
  clone.querySelectorAll(".md-code-head, .md-carousel-nav, .embed-expand-btn").forEach((n) => n.remove());
  return trimSelectionText(plainText(clone));
}

/** Check whether the next visible sibling bubble/card sits inside the 2D footprint of an
 *  outside-below timestamp (e.g. 4 px clustered bubbles on the same side), while allowing open
 *  white space beneath a staggered bubble on the opposite side. */
function hasTightNextSibling(bubble: HTMLElement, tsLeft: number, tsRight: number, gapNeeded: number): boolean {
  const bRect = bubble.getBoundingClientRect();
  const overlaps2D = (nr: DOMRect) =>
    nr.height > 0 &&
    nr.top - bRect.bottom < gapNeeded &&
    Math.min(tsRight, nr.right) > Math.max(tsLeft, nr.left);

  const pair = bubble.closest<HTMLElement>(".user-reply-pair, .user-reply-trailing");
  if (pair && pair.nextElementSibling) {
    const nr = pair.nextElementSibling.getBoundingClientRect();
    if (overlaps2D(nr)) return true;
  }
  const slot = bubble.closest<HTMLElement>("[data-block-id]");
  if (!slot) return false;
  for (let sib = slot.nextElementSibling as HTMLElement | null; sib; sib = sib.nextElementSibling as HTMLElement | null) {
    if (sib.hidden || sib.classList.contains("leaving") || sib.classList.contains("meta-host")) continue;
    const inner = sib.querySelector<HTMLElement>(".agent-body, .user-bubble, .icard, .question-card, .bpanel, .att-output-row, .att-media-group") || sib;
    const sr = inner.getBoundingClientRect();
    if (sr.height <= 0) continue;
    return overlaps2D(sr);
  }
  return false;
}

function clearTimestampPlacement(tsEl: HTMLElement): void {
  delete tsEl.dataset.tsOutside;
  delete tsEl.dataset.tsAlign;
  delete tsEl.dataset.tsPos;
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

  function clearHighlight(): void {
    if (highlightedUnit) {
      highlightedUnit.classList.remove("hover-unit-active");
      highlightedUnit = null;
    }
  }

  function clear(): void {
    clearHighlight();
    currentBubble = null;
  }

  function positionAgentBubble(bubble: HTMLElement, unit: HTMLElement | null, isMultiUnit: boolean): void {
    const bar = bubble.querySelector<HTMLElement>(":scope > .msg-hover-bar");
    const body = bubble.querySelector<HTMLElement>(":scope > .agent-body");
    const tsEl = bubble.querySelector<HTMLElement>(":scope > .msg-hover-ts");
    const bRect = bubble.getBoundingClientRect();
    if (bRect.width <= 0 || bRect.height <= 0) return;

    const rightRoom = window.innerWidth - bRect.right;
    let barW = AGENT_BAR_DEFAULT_W;
    let barH = BAR_DEFAULT_H;
    let tucked = false;
    let inlineTucked = false;
    let barTop = 6;

    if (bar) {
      barW = bar.offsetWidth || AGENT_BAR_DEFAULT_W;
      barH = bar.offsetHeight || BAR_DEFAULT_H;
      tucked = rightRoom < barW + BAR_GAP + EDGE_MARGIN;
      inlineTucked = tucked && isMultiUnit;
      bar.classList.toggle("is-tucked", tucked);
      bar.classList.toggle("is-inline", inlineTucked);
      bubble.style.setProperty("--hover-bar-w", `${Math.round(barW)}px`);

      const targetRect = unit ? unit.getBoundingClientRect() : bRect;
      const relTop = targetRect.top - bRect.top;
      const relH = targetRect.height;

      if (tucked && !isMultiUnit) {
        barTop = -18;
      } else if (!isMultiUnit && bRect.height <= 52) {
        barTop = (bRect.height - barH) / 2;
      } else if (relH <= TALL_UNIT_THRESHOLD) {
        barTop = relTop + (relH - barH) / 2;
      } else {
        // Tall unit (e.g. long code block): anchor near the top of the unit's visible viewport
        // slice so the action bar stays on screen even when the unit's top has scrolled above view.
        const safeTop = (deps.getSafeTop ? deps.getSafeTop() : 0) + 12;
        const visTop = Math.max(targetRect.top + 4, safeTop);
        const visMax = Math.max(visTop, Math.min(targetRect.bottom, window.innerHeight - 60) - barH);
        const desired = Math.min(visMax, Math.max(targetRect.top + 4, visTop));
        barTop = desired - bRect.top;
      }

      if (!tucked || inlineTucked) {
        const minTop = Math.min(0, (bRect.height - barH) / 2);
        const maxTop = Math.max(minTop, bRect.height - barH);
        barTop = Math.min(maxTop, Math.max(minTop, barTop));
      }
      barTop = Math.round(barTop);
      bubble.style.setProperty("--hover-bar-top", `${barTop}px`);
    }

    if (tsEl && body) {
      clearTimestampPlacement(tsEl);
      const { outside, alignLeft, tsW, tsH } = needsOutsideTimestamp(bubble, body, tsEl);
      const inlineBarCoversBottomRight = inlineTucked && barTop + barH > bRect.height - tsH - 12;
      if (!outside && !inlineBarCoversBottomRight) return;

      const tsLeft = alignLeft ? bRect.left + 2 : bRect.right - 4 - tsW;
      const tsRight = tsLeft + tsW;
      const belowBlocked = hasTightNextSibling(bubble, tsLeft, tsRight, tsH + 8);
      if (!tucked && rightRoom >= tsW + BAR_GAP + EDGE_MARGIN) {
        const tsBottomTop = bRect.height - 7 - tsH;
        const barCollidesBottom = barTop + barH + 4 > tsBottomTop && barTop - 4 < bRect.height - 7;
        if (!barCollidesBottom) {
          tsEl.dataset.tsPos = "right";
          return;
        }
        if (rightRoom >= barW + tsW + BAR_GAP + 8 + EDGE_MARGIN) {
          tsEl.dataset.tsPos = "after-bar";
          return;
        }
        if (barTop >= tsH + 6) {
          tsEl.dataset.tsPos = "right-above-bar";
          return;
        }
      }

      if (!belowBlocked) {
        tsEl.dataset.tsOutside = "1";
        if (alignLeft) tsEl.dataset.tsAlign = "left";
      } else {
        tsEl.dataset.tsPos = "above";
      }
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
    let barW = USER_BAR_DEFAULT_W;
    let barH = BAR_DEFAULT_H;
    let tucked = false;
    let barTop = 6;

    if (bar) {
      barW = bar.offsetWidth || USER_BAR_DEFAULT_W;
      barH = bar.offsetHeight || BAR_DEFAULT_H;
      tucked = leftRoom < barW + BAR_GAP + EDGE_MARGIN;
      bar.classList.toggle("is-tucked", tucked);
      bubble.style.setProperty("--hover-bar-w", `${Math.round(barW)}px`);

      if (tucked) {
        barTop = -18;
      } else {
        const cardOffset = cRect.top - bRect.top;
        barTop = cRect.height <= TALL_UNIT_THRESHOLD
          ? cardOffset + (cRect.height - barH) / 2
          : cardOffset + 6;
      }
      barTop = Math.round(barTop);
      bubble.style.setProperty("--hover-bar-top", `${barTop}px`);
    }

    if (tsEl) {
      clearTimestampPlacement(tsEl);
      const tsW = tsEl.offsetWidth || 78;
      const tsH = tsEl.offsetHeight || 22;
      const tsRight = bRect.right - 4;
      const tsLeft = tsRight - tsW;
      const belowBlocked = hasTightNextSibling(bubble, tsLeft, tsRight, tsH + 8);
      if (!belowBlocked) {
        tsEl.dataset.tsOutside = "1";
      } else if (!tucked && leftRoom >= barW + tsW + BAR_GAP + 8 + EDGE_MARGIN) {
        tsEl.dataset.tsPos = "before-bar";
      } else if (!tucked && leftRoom >= tsW + BAR_GAP + EDGE_MARGIN) {
        tsEl.dataset.tsPos = "left";
      } else {
        tsEl.dataset.tsPos = "above";
      }
    }
  }

  function isMacChat(): boolean {
    return (deps.getPlatform() === "mac" || document.documentElement.dataset.platform === "mac") &&
      deps.getScreen() === "chat";
  }

  function refresh(): void {
    if (!currentBubble || !currentBubble.isConnected || !isMacChat()) {
      if (highlightedUnit && !highlightedUnit.isConnected) clearHighlight();
      return;
    }
    const docEl = document.documentElement;
    if (docEl.classList.contains("is-selecting") || docEl.classList.contains("has-selection")) {
      clearHighlight();
      return;
    }
    if (currentBubble.classList.contains("agent-bubble")) {
      const body = currentBubble.querySelector<HTMLElement>(":scope > .agent-body");
      if (!body) return;
      const isMultiUnit = countAgentUnits(body) > 1;
      let unit = activeUnitByBubble.get(currentBubble) || null;
      if (!unit || !unit.isConnected || !body.contains(unit)) {
        const hit = hasPointer ? document.elementFromPoint(lastPointerX, lastPointerY) : null;
        unit = resolveAgentUnit(hit && body.contains(hit) ? hit : null, body, hasPointer ? lastPointerY : undefined);
        if (unit) activeUnitByBubble.set(currentBubble, unit);
        else activeUnitByBubble.delete(currentBubble);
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
      positionAgentBubble(currentBubble, unit, isMultiUnit);
    } else if (currentBubble.classList.contains("user-bubble")) {
      positionUserBubble(currentBubble);
    }
  }

  function handlePointerMove(e: PointerEvent): void {
    if (e.pointerType === "touch") return;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    hasPointer = true;
    if (!isMacChat()) return;
    const docEl = document.documentElement;
    if (docEl.classList.contains("is-selecting") || docEl.classList.contains("has-selection")) {
      clearHighlight();
      return;
    }

    const target = e.target as HTMLElement | null;
    if (!target) return;

    // Moving onto the floating bar itself keeps the locked bubble and unit completely stable.
    const onBar = target.closest<HTMLElement>(".msg-hover-bar");
    if (onBar) {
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
      currentBubble = agentBubble;
      const body = agentBubble.querySelector<HTMLElement>(":scope > .agent-body");
      if (!body) return;
      const unitCount = countAgentUnits(body);
      const isMultiUnit = unitCount > 1;
      const unit = resolveAgentUnit(target, body, e.clientY);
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
      return;
    }

    const userBubble = target.closest<HTMLElement>(".transcript-blocks .user-bubble");
    if (userBubble) {
      clearHighlight();
      currentBubble = userBubble;
      positionUserBubble(userBubble);
      return;
    }

    if (currentBubble) {
      clearHighlight();
      currentBubble = null;
    }
  }

  root.addEventListener("pointermove", handlePointerMove, { passive: true });
  root.addEventListener("pointerleave", () => clear(), { passive: true });
  root.addEventListener("focusin", (e) => {
    if (!isMacChat()) return;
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
  window.addEventListener("scroll", () => {
    if (!currentBubble || !currentBubble.isConnected) {
      if (highlightedUnit && !highlightedUnit.isConnected) clearHighlight();
      return;
    }
    refresh();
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
