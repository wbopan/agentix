// Accurate visual line geometry and pill placement for transcript text selections.
//
// Walks only selected non-whitespace text slices so:
// 1. Collapsed boundary carets on (prevText, len) or (nextText, 0) never anchor on unselected
//    adjacent lines/list items (common in WebKit when dragging from a list bullet or triple-clicking).
// 2. Raw range.getClientRects() block container boxes (<li>, <p>, <ul>) never distort line bounds.

import { splitLeadingQuote } from "./format";

export interface LineRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface PillPlacementInput {
  lines: LineRect[];
  pillWidth: number;
  pillHeight: number;
  leftLimit: number;
  rightLimit: number;
  topLimit: number;
  bottomLimit: number;
  visibleBottom: number;
  gap: number;
  preferAbove?: boolean;
  /** Width reserved when hovering/expanding rightward (defaults to `pillWidth`). */
  expandedWidth?: number;
}

export const MESSAGE_BODY = ".agent-body, .icard-section-body, .icard-table-wrap, .user-text, .inbox-body .bpanel-line, .question-title, .question-answer:not(.empty), .block-failure-text";
export const DOCUMENT_BODY = ".fv-code, .fv-md-article, .fv-data-table td:not(.fv-row-idx), .fv-tree-card, .fv-jsonl-list, .fv-diff-table td.fv-d-code, .artifact-doc";
export const ANNOTATABLE_BODY = `${MESSAGE_BODY}, ${DOCUMENT_BODY}`;
export const INLINE_CHROME = ".sr-only, .md-code-head, .md-carousel-nav, .md-alert-title, .md-diff-sign, .task-box, .block-failure-count, .fv-ln, .fv-row-idx, .fv-path-strip, .fv-subbar, button";
export const RICH_SELECTION = ".katex, .member-ref, pre, " + INLINE_CHROME;
const NON_SELECTABLE_CHROME = INLINE_CHROME + ", .katex-mathml";

export function isRichSelection(range: Range): boolean {
  const anc = range.commonAncestorContainer;
  const el = anc.nodeType === 1 ? (anc as Element) : anc.parentElement;
  return Boolean(el && (el.closest(RICH_SELECTION) || el.querySelector(RICH_SELECTION)));
}

export function readRootSelection(sel: Selection, root: HTMLElement, isDocumentSurface: boolean) {
  const raw = sel.getRangeAt(0);
  if (!root.contains(raw.commonAncestorContainer)) return null;
  const selector = isDocumentSurface ? ANNOTATABLE_BODY : MESSAGE_BODY;
  const parts = messageRanges(raw, selector);
  if (!parts.length) return null;
  const range = parts[0].cloneRange();
  const last = parts[parts.length - 1];
  range.setEnd(last.endContainer, last.endOffset);
  const highlightRanges = collectHighlightRangesFromParts(parts);
  const native = parts[0] === raw && !isRichSelection(raw) && !isDocumentSurface;
  const isCode = Boolean(elementOf(range.commonAncestorContainer)?.closest("pre, .fv-code, .fv-code-surface"));
  const text = native ? trimSelectionText(sel.toString()) : parts.map((part) => {
    const el = elementOf(part.commonAncestorContainer);
    return trimSelectionText(
      selectedTextFromRange(part),
      Boolean(el?.closest("pre, .fv-code") || el?.querySelector("pre, .fv-code")),
    );
  }).filter(Boolean).join("\n");
  return { range, highlightRanges, text, native, isCode };
}

/** Splits selectable content ranges into text-node slices that strictly exclude non-selectable chrome
 *  (line numbers, code headers, timestamps, attribution rows, KaTeX MathML) so CSS Custom Highlights
 *  never bleed across UI chrome. */
export function collectHighlightRangesFromParts(parts: Range[]): Range[] {
  const out: Range[] = [];
  for (const part of parts) {
    if (part.collapsed) continue;
    const anc = part.commonAncestorContainer;
    if (anc.nodeType === 3) {
      const parent = anc.parentElement;
      if (parent && !parent.closest(NON_SELECTABLE_CHROME)) {
        out.push(part.cloneRange());
      }
      continue;
    }
    const walker = document.createTreeWalker(anc, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (!node.data.length) continue;
      if (!part.intersectsNode(node)) continue;
      const parent = node.parentElement;
      if (!parent || parent.closest(NON_SELECTABLE_CHROME)) continue;
      const start = node === part.startContainer ? part.startOffset : 0;
      const end = node === part.endContainer ? part.endOffset : node.data.length;
      if (end <= start) continue;
      const slice = document.createRange();
      slice.setStart(node, start);
      slice.setEnd(node, end);
      out.push(slice);
    }
  }
  return out;
}

// WebKit can end a paragraph selection at the start of the next selectable block.
// The DOM range then includes every intervening label, even with user-select: none.
export function insideBody(range: Range, body: Element): Range {
  const part = document.createRange();
  part.selectNodeContents(body);
  if (body.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
  if (body.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
  return part;
}

export function messageRanges(range: Range, selector: string = MESSAGE_BODY): Range[] {
  const ancestor = range.commonAncestorContainer;
  const el = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  if (!el) return [];
  if (el.closest(selector)) return [range];
  return Array.from(el.querySelectorAll(selector))
    .filter(body => range.intersectsNode(body))
    .map(body => insideBody(range, body))
    .filter(part => !part.collapsed && part.toString().trim());
}

const CULL_BLOCK_TAGS = new Set([
  "LI", "P", "DIV", "PRE", "BLOCKQUOTE", "TR", "TABLE", "UL", "OL",
  "H1", "H2", "H3", "H4", "H5", "H6", "SECTION", "ARTICLE",
]);

export function trimSelectionText(raw: unknown, preserveWhitespace = false): string {
  const lines = String(raw || "").replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && lines[0].trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  const text = lines.join("\n");
  return preserveWhitespace ? text : text.trim();
}

export function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

export function plainText(nodeOrFragment: Node, preserveWhitespace = false): string {
  const box = document.createElement("div");
  box.className = "md";
  box.style.cssText = "position:fixed;left:-10000px;top:0;width:600px;white-space:normal";
  if (preserveWhitespace) box.style.whiteSpace = "pre-wrap";
  box.append(nodeOrFragment);
  // Measuring line breaks must not activate a second copy of embedded media.
  box.querySelectorAll("iframe, img, audio, video").forEach(el => el.remove());
  // A diagram carries both source and SVG labels. Keep one complete source
  // block, but never extend a selection that ends partway through its code.
  for (const diagram of box.querySelectorAll<HTMLElement>(".md-mermaid[data-mermaid-src]")) {
    const code = diagram.querySelector(".md-mermaid-fallback");
    if (code && code.textContent === diagram.dataset.mermaidSrc) diagram.replaceWith(code);
  }
  window.SwarmMarkdown.mathToTex(box);
  for (const ref of box.querySelectorAll<HTMLElement>(".member-ref")) {
    const name = ref.querySelector<HTMLElement>(".member-ref-name");
    ref.replaceWith(document.createTextNode(name ? (name.textContent || "") : (ref.textContent || "")));
  }
  document.body.append(box);
  const text = box.innerText;
  box.remove();
  return text;
}

export function selectedTextFromRange(range: Range): string {
  const startEl = elementOf(range.startContainer);
  const endEl = elementOf(range.endContainer);
  const startKatex = startEl?.closest(".katex-display, .katex");
  const endKatex = endEl?.closest(".katex-display, .katex");
  const expanded = range.cloneRange();
  const startChrome = startEl?.closest(INLINE_CHROME);
  const endChrome = endEl?.closest(INLINE_CHROME);
  if (startChrome) expanded.setStartAfter(startChrome);
  else if (startKatex) expanded.setStartBefore(startKatex);
  if (endChrome) expanded.setEndBefore(endChrome);
  else if (endKatex) expanded.setEndAfter(endKatex);
  const fragment = expanded.cloneContents();
  fragment.querySelectorAll(INLINE_CHROME).forEach(el => el.remove());
  return plainText(fragment, Boolean(startEl?.closest(".user-text, pre, .fv-code")));
}

export function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

export function collectSelectionLines(
  range: Range,
  viewportHeight = window.innerHeight,
  bodySelector: string = ANNOTATABLE_BODY,
): LineRect[] {
  const rawRects: LineRect[] = [];
  const sub = document.createRange();
  const cullTop = -16;
  const cullBottom = viewportHeight + 16;

  const clipBounds = (el: Element | null): { left: number; right: number } | null => {
    const scroller = el?.closest<HTMLElement>("pre, .md-table-wrap, .icard-table-wrap, .md-math, .md-carousel-track, .fv-code-scroll, .fv-table-scroll");
    if (!scroller) return null;
    const sr = scroller.getBoundingClientRect();
    return sr.width > 0.5 ? { left: sr.left, right: sr.right } : null;
  };

  const pushTextNode = (node: Text) => {
    const parent = node.parentElement;
    if (!parent || !parent.closest(bodySelector) || parent.closest(NON_SELECTABLE_CHROME)) return;
    let s = node === range.startContainer ? range.startOffset : 0;
    let e = node === range.endContainer ? range.endOffset : node.length;
    if (e <= s) return;
    const data = node.data;
    while (s < e && /\s/.test(data[s])) s += 1;
    while (e > s && /\s/.test(data[e - 1])) e -= 1;
    if (e <= s) return;

    sub.setStart(node, s);
    sub.setEnd(node, e);
    const clip = clipBounds(parent);
    const folded = parent.closest(".user-bubble.clamp:not(.open) .user-text")?.getBoundingClientRect();
    for (const r of Array.from(sub.getClientRects())) {
      if (r.width <= 0.5 || r.height <= 4) continue;
      if (r.bottom <= 0 || r.top >= viewportHeight) continue;
      if (folded && r.top >= folded.bottom) continue;
      let left = r.left;
      let right = r.right;
      if (clip) {
        left = Math.max(left, clip.left);
        right = Math.min(right, clip.right);
        if (right - left <= 0.5) continue;
      }
      rawRects.push({ top: r.top, bottom: r.bottom, left, right });
    }
  };

  const anc = range.commonAncestorContainer;
  if (anc.nodeType === Node.TEXT_NODE) {
    pushTextNode(anc as Text);
  } else {
    const walker = document.createTreeWalker(anc, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node: Node): number {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element;
          if (el.matches(NON_SELECTABLE_CHROME)) return NodeFilter.FILTER_REJECT;
          if (CULL_BLOCK_TAGS.has(el.tagName)) {
            const r = el.getBoundingClientRect();
            if (r.bottom <= cullTop || r.top >= cullBottom) return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    if (range.startContainer.nodeType === Node.TEXT_NODE && anc.contains(range.startContainer)) {
      pushTextNode(range.startContainer as Text);
      walker.currentNode = range.startContainer;
    }
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const textNode = node as Text;
      try {
        if (range.comparePoint(textNode, textNode.length) < 0) continue;
        if (range.comparePoint(textNode, 0) > 0) break;
      } catch {
        continue;
      }
      pushTextNode(textNode);
    }
  }

  // Merge inline segments on the same visual line (inline <code>, bold, links, CJK, KaTeX).
  rawRects.sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: LineRect[] = [];
  for (const r of rawRects) {
    let matched: LineRect | null = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      const overlap = Math.min(line.bottom, r.bottom) - Math.max(line.top, r.top);
      const minH = Math.min(line.bottom - line.top, r.bottom - r.top);
      if (overlap >= minH * 0.45) {
        matched = line;
        break;
      }
      if (r.top > line.bottom + 4) break;
    }
    if (matched) {
      matched.top = Math.min(matched.top, r.top);
      matched.bottom = Math.max(matched.bottom, r.bottom);
      matched.left = Math.min(matched.left, r.left);
      matched.right = Math.max(matched.right, r.right);
    } else {
      lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
    }
  }

  return lines;
}

export function computeSelectionPillPosition(input: PillPlacementInput): { left: number; top: number } | null {
  const {
    lines, pillWidth, pillHeight, leftLimit, rightLimit, topLimit, bottomLimit,
    visibleBottom, gap,
  } = input;
  const visible = lines.filter((l) => l.bottom > 0 && l.top < visibleBottom);
  if (!visible.length) return null;

  const firstLine = visible[0];
  const lastLine = visible[visible.length - 1];

  // Claude Duet placement: anchor the full Reply capsule directly above the top-left edge
  // of the first visible selected line; fall back below only when pinned against top chrome.
  const aboveTop = firstLine.top - pillHeight - gap;
  const belowTop = lastLine.bottom + gap;
  let top: number;
  if (aboveTop >= topLimit) {
    top = aboveTop;
  } else if (belowTop + pillHeight <= bottomLimit) {
    top = belowTop;
  } else {
    top = aboveTop;
  }
  top = clampNum(top, topLimit, Math.max(topLimit, bottomLimit - pillHeight));

  const minLeft = visible.reduce((acc, l) => Math.min(acc, l.left), firstLine.left);
  const left = clampNum(minLeft, leftLimit, Math.max(leftLimit, rightLimit - pillWidth));

  return { left: Math.round(left), top: Math.round(top) };
}

export function extractMessageText(msgEl: Element | null): string {
  if (!msgEl) return "";
  if (msgEl.classList.contains("block-user")) {
    const bodyEls = Array.from(msgEl.querySelectorAll<HTMLElement>(".user-text"));
    if (bodyEls.length > 1) {
      return trimSelectionText(bodyEls.map((el) => el.innerText || el.textContent || "").filter(Boolean).join("\n\n"));
    }
    const bodyEl = bodyEls[0] || null;
    const text = bodyEl ? bodyEl.innerText || bodyEl.textContent || "" : "";
    const parsed = splitLeadingQuote(text);
    return trimSelectionText(parsed.body.trim() ? parsed.body : text);
  }
  if (msgEl.classList.contains("inbox-card")) {
    const bodyEl = msgEl.querySelector<HTMLElement>(".inbox-body");
    return bodyEl ? trimSelectionText(bodyEl.innerText || bodyEl.textContent || "") : "";
  }
  const clone = msgEl.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".md-code-head, .md-tools, .md-carousel-nav, button").forEach(n => n.remove());
  // Detached innerText joins adjacent paragraphs, list items and table cells.
  return trimSelectionText(plainText(clone));
}
