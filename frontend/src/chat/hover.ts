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
        const directPs = Array.from(parent.children).filter((c) => c.tagName === "P");
        if (directPs.length === 1) return parent;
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
    let best: HTMLElement | null = null;
    let bestDist = Infinity;
    for (const cand of candidates) {
      const r = cand.getBoundingClientRect();
      if (r.height <= 0) continue;
      if (clientY >= r.top - 4 && clientY <= r.bottom + 4) {
        // Prefer the most specific (smallest) unit containing clientY (e.g. inner <li> over outer <li>).
        const area = r.height;
        if (!best || area < best.getBoundingClientRect().height) {
          best = cand;
          bestDist = 0;
        }
      } else if (bestDist > 0) {
        const dist = clientY < r.top ? r.top - clientY : clientY - r.bottom;
        if (dist < bestDist && dist <= 28) {
          best = cand;
          bestDist = dist;
        }
      }
    }
    return best;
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

/** Measure whether the bottom-right corner inside `.agent-body` has enough clear trailing room
 *  for `.msg-hover-ts` without touching the last visible line of text or edge-to-edge bands. */
function needsOutsideTimestamp(bubble: HTMLElement, body: HTMLElement, tsEl: HTMLElement): { outside: boolean; alignLeft: boolean } {
  const bRect = bubble.getBoundingClientRect();
  const tsW = tsEl.offsetWidth || 78;
  const tsH = tsEl.offsetHeight || 22;
  const alignLeft = bRect.width < tsW + 8;

  if (bRect.width < tsW + 48 || bRect.height < tsH + 22) {
    return { outside: true, alignLeft };
  }

  const lastChild = body.lastElementChild as HTMLElement | null;
  if (
    lastChild &&
    (lastChild.matches(".md-code, .md-table-wrap, .md-mermaid, .md-carousel, .md-math, .agent-embed, hr") ||
      Boolean(lastChild.querySelector("img, .md-img-frame")))
  ) {
    return { outside: true, alignLeft };
  }

  // Walk backwards from the end of `body` to find the last non-whitespace text node.
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let lastText: Text | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.data.trim()) lastText = node;
  }
  if (!lastText) return { outside: true, alignLeft };

  const data = lastText.data;
  let end = data.length;
  while (end > 0 && /\s/.test(data[end - 1])) end -= 1;
  if (end <= 0) return { outside: true, alignLeft };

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
        return { outside: true, alignLeft };
      }
    }
  } catch {
    return { outside: true, alignLeft };
  }
  return { outside: false, alignLeft: false };
}

export interface HoverControllerDeps {
  root: HTMLElement;
  getPlatform: () => string;
  getScreen: () => string;
}

export interface HoverController {
  getActiveUnit: (bubble: HTMLElement) => HTMLElement | null;
  clear: () => void;
}

export function createHoverController(deps: HoverControllerDeps): HoverController {
  const { root } = deps;
  const activeUnitByBubble = new WeakMap<HTMLElement, HTMLElement>();
  let highlightedUnit: HTMLElement | null = null;
  let currentBubble: HTMLElement | null = null;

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

    if (tsEl && body) {
      const { outside, alignLeft } = needsOutsideTimestamp(bubble, body, tsEl);
      if (outside) tsEl.dataset.tsOutside = "1";
      else delete tsEl.dataset.tsOutside;
      if (outside && alignLeft) tsEl.dataset.tsAlign = "left";
      else delete tsEl.dataset.tsAlign;
    }

    if (!bar) return;
    const barW = bar.offsetWidth || AGENT_BAR_DEFAULT_W;
    const barH = bar.offsetHeight || BAR_DEFAULT_H;
    const rightRoom = window.innerWidth - bRect.right;
    const tucked = rightRoom < barW + BAR_GAP + EDGE_MARGIN;
    bar.classList.toggle("is-tucked", tucked);

    const targetRect = unit ? unit.getBoundingClientRect() : bRect;
    const relTop = targetRect.top - bRect.top;
    const relH = targetRect.height;

    let top: number;
    if (tucked) {
      // Narrow pane fallback: anchor just above the top-right edge of the hovered unit so text is never covered.
      top = isMultiUnit && relTop > barH ? relTop - barH - 6 : -18;
    } else if (!isMultiUnit && bRect.height <= 52) {
      top = (bRect.height - barH) / 2;
    } else if (relH <= TALL_UNIT_THRESHOLD) {
      top = relTop + (relH - barH) / 2;
    } else {
      top = relTop + 4;
    }

    if (!tucked) {
      const minTop = Math.min(0, (bRect.height - barH) / 2);
      const maxTop = Math.max(minTop, bRect.height - barH);
      top = Math.min(maxTop, Math.max(minTop, top));
    }
    bar.style.setProperty("--hover-bar-top", `${Math.round(top)}px`);
  }

  function positionUserBubble(bubble: HTMLElement): void {
    const bar = bubble.querySelector<HTMLElement>(":scope > .msg-hover-bar");
    const card = bubble.querySelector<HTMLElement>(":scope > .user-card") || bubble;
    const bRect = bubble.getBoundingClientRect();
    const cRect = card.getBoundingClientRect();
    if (bRect.width <= 0 || cRect.height <= 0) return;

    if (!bar) return;
    const barW = bar.offsetWidth || USER_BAR_DEFAULT_W;
    const barH = bar.offsetHeight || BAR_DEFAULT_H;
    const leftRoom = bRect.left;
    const tucked = leftRoom < barW + BAR_GAP + EDGE_MARGIN;
    bar.classList.toggle("is-tucked", tucked);

    let top: number;
    if (tucked) {
      top = -18;
    } else {
      const cardOffset = cRect.top - bRect.top;
      top = cRect.height <= TALL_UNIT_THRESHOLD
        ? cardOffset + (cRect.height - barH) / 2
        : cardOffset + 6;
    }
    bar.style.setProperty("--hover-bar-top", `${Math.round(top)}px`);
  }

  function isMacChat(): boolean {
    return (deps.getPlatform() === "mac" || document.documentElement.dataset.platform === "mac") &&
      deps.getScreen() === "chat";
  }

  function handlePointerMove(e: PointerEvent): void {
    if (e.pointerType === "touch") return;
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
    const bar = t?.closest<HTMLElement>(".msg-hover-bar");
    if (!bar) return;
    const agentBubble = bar.closest<HTMLElement>(".agent-bubble");
    if (agentBubble) {
      const body = agentBubble.querySelector<HTMLElement>(":scope > .agent-body");
      const unit = activeUnitByBubble.get(agentBubble) || null;
      positionAgentBubble(agentBubble, unit, Boolean(body && countAgentUnits(body) > 1));
      return;
    }
    const userBubble = bar.closest<HTMLElement>(".user-bubble");
    if (userBubble) positionUserBubble(userBubble);
  });
  window.addEventListener("scroll", () => {
    if (highlightedUnit && !highlightedUnit.isConnected) clearHighlight();
  }, { passive: true });
  window.addEventListener("resize", () => {
    if (!currentBubble || !currentBubble.isConnected || !isMacChat()) return;
    if (currentBubble.classList.contains("agent-bubble")) {
      const body = currentBubble.querySelector<HTMLElement>(":scope > .agent-body");
      const unit = activeUnitByBubble.get(currentBubble) || null;
      positionAgentBubble(currentBubble, unit && unit.isConnected ? unit : null, Boolean(body && countAgentUnits(body) > 1));
    } else if (currentBubble.classList.contains("user-bubble")) {
      positionUserBubble(currentBubble);
    }
  }, { passive: true });

  return {
    getActiveUnit: (bubble: HTMLElement) => {
      const u = activeUnitByBubble.get(bubble);
      return u && u.isConnected ? u : null;
    },
    clear,
  };
}
