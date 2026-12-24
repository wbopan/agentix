// Accurate visual line geometry and pill placement for transcript text selections.
//
// Walks only selected non-whitespace text slices so:
// 1. Collapsed boundary carets on (prevText, len) or (nextText, 0) never anchor on unselected
//    adjacent lines/list items (common in WebKit when dragging from a list bullet or triple-clicking).
// 2. Raw range.getClientRects() block container boxes (<li>, <p>, <ul>) never distort line bounds.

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
}

export const MESSAGE_BODY = ".agent-body, .icard-section-body, .icard-table-wrap, .user-text, .inbox-body .bpanel-line, .question-title, .question-answer:not(.empty), .block-failure-text";
export const INLINE_CHROME = ".sr-only, .md-code-head, .md-carousel-nav, .md-alert-title, .md-diff-sign, .task-box, .block-failure-count, button";
const NON_SELECTABLE_CHROME = INLINE_CHROME + ", .katex-mathml";

// WebKit can end a paragraph selection at the start of the next selectable block.
// The DOM range then includes every intervening label, even with user-select: none.
export function insideBody(range: Range, body: Element): Range {
  const part = document.createRange();
  part.selectNodeContents(body);
  if (body.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
  if (body.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
  return part;
}

export function messageRanges(range: Range): Range[] {
  const ancestor = range.commonAncestorContainer;
  const el = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  if (!el) return [];
  if (el.closest(MESSAGE_BODY)) return [range];
  return Array.from(el.querySelectorAll(MESSAGE_BODY))
    .filter(body => range.intersectsNode(body))
    .map(body => insideBody(range, body))
    .filter(part => !part.collapsed && part.toString().trim());
}

const CULL_BLOCK_TAGS = new Set([
  "LI", "P", "DIV", "PRE", "BLOCKQUOTE", "TR", "TABLE", "UL", "OL",
  "H1", "H2", "H3", "H4", "H5", "H6", "SECTION", "ARTICLE",
]);

function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

export function collectSelectionLines(range: Range, viewportHeight = window.innerHeight): LineRect[] {
  const rawRects: LineRect[] = [];
  const sub = document.createRange();
  const cullTop = -16;
  const cullBottom = viewportHeight + 16;

  const clipBounds = (el: Element | null): { left: number; right: number } | null => {
    const scroller = el?.closest<HTMLElement>("pre, .md-table-wrap, .icard-table-wrap, .md-math, .md-carousel-track");
    if (!scroller) return null;
    const sr = scroller.getBoundingClientRect();
    return sr.width > 0.5 ? { left: sr.left, right: sr.right } : null;
  };

  const pushTextNode = (node: Text) => {
    const parent = node.parentElement;
    if (!parent || !parent.closest(MESSAGE_BODY) || parent.closest(NON_SELECTABLE_CHROME)) return;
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
    const folded = parent.closest(".block-user.clamp:not(.open) .user-text")?.getBoundingClientRect();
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
  const { lines, pillWidth, pillHeight, leftLimit, rightLimit, topLimit, bottomLimit, visibleBottom, gap, preferAbove } = input;
  const visible = lines.filter((l) => l.bottom > 0 && l.top < visibleBottom);
  if (!visible.length) return null;

  const firstLine = visible[0];
  const lastLine = visible[visible.length - 1];

  // Anchor below the last visible selected line by default; flip above the first visible line
  // when below would overflow the composer dock, or when caller indicates a short top-of-bubble
  // selection whose below placement would cover a tightly stacked next bubble while open room
  // exists directly above.
  const belowTop = lastLine.bottom + gap;
  const aboveTop = firstLine.top - pillHeight - gap;
  let placedBelow = true;
  let top: number;
  if (preferAbove && aboveTop >= topLimit) {
    top = aboveTop;
    placedBelow = false;
  } else if (belowTop + pillHeight <= bottomLimit) {
    top = belowTop;
  } else if (aboveTop >= topLimit) {
    top = aboveTop;
    placedBelow = false;
  } else {
    top = bottomLimit - pillHeight;
  }
  top = clampNum(top, topLimit, Math.max(topLimit, bottomLimit - pillHeight));

  const anchorLine = placedBelow ? lastLine : firstLine;
  const anchorW = Math.max(0, anchorLine.right - anchorLine.left);
  const desiredLeft = anchorW <= pillWidth
    ? anchorLine.left + anchorW / 2 - pillWidth / 2
    : anchorLine.right - pillWidth;
  const left = clampNum(desiredLeft, leftLimit, rightLimit - pillWidth);

  return { left: Math.round(left), top: Math.round(top) };
}
