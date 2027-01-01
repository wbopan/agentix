import type { ReconcilerController } from "./reconciler";
import type { ScrollController } from "./scroll";
import type { AppState } from "./types";

type Match = { block: HTMLElement; range: Range; offset: number };

// Search consecutive text nodes as one run (including syntax tokens and emphasis),
// but never match across unrelated list items, table cells or messages.
function matches(block: HTMLElement, pattern: RegExp, out: Match[]) {
  const runs: Text[][] = [];
  let last: Element | null = null;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!(node instanceof Element) || node.matches("br, hr, img")) return NodeFilter.FILTER_ACCEPT;
      if (node.matches('[hidden], [aria-hidden=true], svg, script, style, textarea, .msg-hover-bar, .msg-hover-ts, .user-more, .md-code-head, .md-tools, .time-sep, .katex-mathml, .leaving')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!(node instanceof Text)) { last = null; continue; }
    if (!node.length) continue;
    const el = node.parentElement!;
    const group = el.closest("p, li, pre, h1, h2, h3, h4, h5, h6, th, td, summary, button, div") || el;
    if (last !== group) runs.push([]);
    runs[runs.length - 1].push(node);
    last = group;
  }
  let base = 0;
  for (const nodes of runs) {
    const text = nodes.map(n => n.data).join("");
    // Never ask WebKit for geometry per match. A common character can occur
    // thousands of times even in the first page of a transcript.
    const parent = nodes[0].parentElement!;
    if (parent.checkVisibility?.() === false && getComputedStyle(parent).display !== "contents") continue;
    let at = 0, start = 0;
    for (const result of text.matchAll(pattern)) {
      const i = result.index!;
      const end = i + result[0].length;
      while (start + nodes[at].length <= i) start += nodes[at++].length;
      const range = new Range();
      range.setStart(nodes[at], i - start);
      while (start + nodes[at].length < end) start += nodes[at++].length;
      range.setEnd(nodes[at], end - start);
      out.push({ block, range, offset: base + i });
    }
    base += text.length;
  }
}

export function createChatFind(state: AppState, transcript: ReconcilerController, scroll: ScrollController,
  post: (msg: Record<string, unknown>) => void) {
  let query = "";
  let results: Match[] = [];
  let index = -1;
  let seekBefore: string | undefined;
  let frame = 0;
  let pulse: Animation | undefined;
  function report() {
    const status = { index: index + 1, total: results.length, hasOlder: state.hasOlder };
    post({ action: "findResult", sessionId: state.sessionId, ...status });
    return status;
  }
  function jump(rect: DOMRect) {
    const top = scroll.getSafeTop();
    const height = Math.max(0, innerHeight - scroll.dockState.covers - top);
    scroll.jumpTo(scrollY + rect.top - top - Math.max(12, (height - rect.height) / 2));
  }
  function show(move: boolean) {
    const active = results[index];
    if (typeof Highlight === "function" && CSS.highlights) {
      CSS.highlights.delete("chat-find-active");
      if (active) CSS.highlights.set("chat-find-active", new Highlight(active.range));
    }
    if (active && move) {
      const el = active.range.startContainer.parentElement!;
      el.closest(".user-quote-fold.clamp:not(.open)")?.querySelector<HTMLElement>(".user-quote-toggle")?.click();
      if (el.closest(".user-text")) el.closest(".user-bubble.clamp:not(.open)")?.querySelector<HTMLButtonElement>("[data-user-more]")?.click();
      const code = el.closest<HTMLElement>(".md-code");
      code?.querySelector<HTMLElement>('[data-code-fold][aria-expanded="false"]')?.click();
      const table = el.closest(".md-table-wrap");
      if (table) {
        const r = active.range.getBoundingClientRect(), box = table.getBoundingClientRect();
        if (r.left < box.left || r.right > box.right) table.scrollLeft += r.left - box.left - 16;
      }
      const detail = el.closest(".failure-body");
      if (detail) {
        const r = active.range.getBoundingClientRect(), box = detail.getBoundingClientRect();
        if (r.top < box.top || r.bottom > box.bottom) detail.scrollTop += r.top - box.top - 8;
      }
      jump(active.range.getBoundingClientRect());
    }
    return report();
  }
  function scan(move: boolean) {
    const old = results[index];
    results = [];
    if (move || !query) seekBefore = undefined;
    CSS.highlights?.delete("chat-find");
    if (query) {
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      const blocks = transcript.getLastBlocks();
      for (const b of blocks) {
        // Only an explicit search for an earlier page may jump to its first
        // hit. Appends and ordinary scroll-back should keep the reader still.
        if (b.id === seekBefore && results.length) move = true;
        const el = transcript.blockNodes.get(b.id)?.el;
        if (el?.isConnected && b.type !== "live") matches(el, pattern, results);
      }
      if (!state.hasOlder || blocks[0]?.id !== seekBefore) seekBefore = undefined;
      if (typeof Highlight === "function" && CSS.highlights) {
        // WebKit checks the existing set on every add(). Batch the common case
        // while keeping the constructor call below browser argument limits.
        const batch = 32768;
        const all = new Highlight(...results.slice(0, batch).map(m => m.range));
        for (let i = batch; i < results.length; i++) all.add(results[i].range);
        CSS.highlights.set("chat-find", all);
      }
    }
    index = !move && old ? results.findIndex(m => m.block === old.block && m.offset === old.offset) : -1;
    if (index < 0 && results.length) index = 0;
    return show(move);
  }
  const api = {
    find(text: string) { query = text; return scan(true); },
    findStep(delta: number) {
      if (results.length) index = (index + (delta < 0 ? -1 : 1) + results.length) % results.length;
      return show(true);
    },
    findJump() { return show(true); },
    findClear() { query = ""; return scan(false); },
    getSelectionForFind() { return window.getSelection()?.toString() || ""; },
    searchEarlier() {
      if (query && !results.length && state.hasOlder) seekBefore = transcript.getLastBlocks()[0]?.id;
      if (state.hasOlder && !transcript.isFillingOlder()) transcript.resetOlderPaging();
      return report();
    },
  };
  function refresh() {
    if (!query || frame) return;
    frame = requestAnimationFrame(() => { frame = 0; if (query) scan(false); });
  }
  function clear() {
    pulse?.cancel();
    if (query) api.findClear();
  }
  function scrollToItem(id: string, highlight = true) {
    if (!id || state.screen !== "chat") return false;
    const blocks = transcript.getLastBlocks();
    const block = blocks.find(b => b.id === id || b.msgId === id || b.item?.msgId === id)
      ?? blocks.find(b => b.item?.message_id === id || b.item?.messageId === id)
      ?? blocks.find(b => b.type !== "ref-source" && (b.headId === id || b.item?.id === id))
      ?? blocks.find(b => b.items?.some(it => it.id === id || it.messageId === id || it.message_id === id));
    const el = block && transcript.blockNodes.get(block.id)?.el;
    if (!el?.isConnected || !el.offsetHeight) return false;
    jump(el.getBoundingClientRect());
    pulse?.cancel();
    if (highlight && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      pulse = el.animate([{ backgroundColor: "color-mix(in srgb, var(--accent) 14%, transparent)" },
        { backgroundColor: "transparent" }], { duration: 1250, easing: "ease-out" });
    }
    return true;
  }
  return { api, refresh, clear, scrollToItem };
}
