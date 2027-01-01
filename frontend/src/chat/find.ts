import type { ReconcilerController } from "./reconciler";
import type { ScrollController } from "./scroll";
import type { AppState, ChatBlock } from "./types";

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
  post: (msg: Record<string, unknown>) => void, onNavigate: () => void) {
  let query = "";
  let results: Match[] = [];
  let index = -1;
  let earlier: { before: string } | { pending: Set<HTMLElement>; reads: AbortController } | undefined;
  let frame = 0;
  let pulse: Animation | undefined;
  // Cards can load, fold or revise independently of a transcript update.
  // Observe only searchable cards, and only while a query is active.
  const cards = new MutationObserver(refresh);
  function cancelSeek() {
    if (earlier && "reads" in earlier) earlier.reads.abort();
    earlier = undefined;
  }
  // Only follow the page explicitly requested by Search earlier. Its first
  // render may contain placeholders, even after the last page has arrived.
  function earlierHit(blocks: ChatBlock[]) {
    if (!earlier) return false;
    if ("before" in earlier) {
      const { before } = earlier;
      const end = blocks.findIndex(b => b.id === before);
      if (end === 0 && state.hasOlder) return false;
      const pending = new Set<HTMLElement>();
      for (let i = 0; i < end; i++) {
        const el = transcript.blockNodes.get(blocks[i].id)?.el;
        if (el) pending.add(el);
      }
      const reads = new AbortController();
      earlier = { pending, reads };
      if (!results.length) {
        for (const el of pending) {
          el.querySelector(".decision-stack[data-read-pending]")?.dispatchEvent(
            new CustomEvent("findDecision", { detail: reads.signal }));
        }
      }
    }
    const { pending } = earlier;
    const hit = results.length > 0 && pending.has(results[0].block);
    for (const el of pending) {
      if (!el.isConnected || !el.querySelector("[data-read-pending]") || el.querySelector('[role="alert"]')) pending.delete(el);
    }
    if (results.length || !pending.size) cancelSeek();
    return hit;
  }
  function report() {
    const status = { index: index + 1, total: results.length, hasOlder: state.hasOlder };
    post({ action: "findResult", sessionId: state.sessionId, ...status });
    return status;
  }
  function jump(el: HTMLElement, rect = el.getBoundingClientRect()) {
    // A jump can be clamped to the current bottom while a card is loading.
    // The reader still chose this destination over the initial unread marker.
    cancelSeek();
    onNavigate();
    const top = scroll.getSafeTop();
    const height = Math.max(0, scroll.readableBottom() - top);
    scroll.jumpTo(scrollY + rect.top - top - Math.max(12, (height - rect.height) / 2), el);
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
      const detail = el.closest(".failure-body, .widget-confirm-text");
      if (detail) {
        const r = active.range.getBoundingClientRect(), box = detail.getBoundingClientRect();
        if (r.top < box.top || r.bottom > box.bottom) detail.scrollTop += r.top - box.top - 8;
      }
      jump(el, active.range.getBoundingClientRect());
    }
    return report();
  }
  function scan(move: boolean) {
    cancelAnimationFrame(frame);
    frame = 0;
    cards.disconnect();
    const old = results[index];
    results = [];
    if (move || !query) cancelSeek();
    CSS.highlights?.delete("chat-find");
    if (query) {
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      const blocks = transcript.getLastBlocks();
      for (const b of blocks) {
        const el = transcript.blockNodes.get(b.id)?.el;
        if (!el?.isConnected || b.type === "live") continue;
        matches(el, pattern, results);
        if (b.type === "card" || b.type === "widget") {
          cards.observe(el, { subtree: true, childList: true, characterData: true, attributeFilter: ["hidden", "aria-hidden", "data-read-pending"] });
        }
      }
      if (earlierHit(blocks)) move = true;
      if (typeof Highlight === "function" && CSS.highlights) {
        // WebKit checks the existing set on every add(). Batch the common case
        // while keeping the constructor call below browser argument limits.
        const batch = 32768;
        const all = new Highlight(...results.slice(0, batch).map(m => m.range));
        for (let i = batch; i < results.length; i++) all.add(results[i].range);
        CSS.highlights.set("chat-find", all);
      }
    }
    index = -1;
    if (!move && old) {
      // Inserting a sibling in a stack shifts text offsets within the block.
      index = results.findIndex(m => m.range.startContainer === old.range.startContainer && m.range.startOffset === old.range.startOffset);
      if (index < 0) index = results.findIndex(m => m.block === old.block && m.offset === old.offset);
    }
    if (index < 0 && results.length) index = 0;
    return move;
  }
  // A key press can arrive before the observer or the next animation frame.
  // Rebuild the ranges before stepping, then report only the final selection.
  function flushChanges() {
    return (frame || cards.takeRecords().length) ? scan(false) : false;
  }
  const api = {
    find(text: string) { query = text; return show(scan(true)); },
    findStep(delta: number) {
      flushChanges();
      if (results.length) index = (index + (delta < 0 ? -1 : 1) + results.length) % results.length;
      return show(true);
    },
    findJump() { flushChanges(); return show(true); },
    findClear() { query = ""; return show(scan(false)); },
    getSelectionForFind() { return window.getSelection()?.toString() || ""; },
    searchEarlier() {
      const move = flushChanges();
      const before = transcript.getLastBlocks()[0]?.id;
      if (query && !results.length && state.hasOlder && before) {
        cancelSeek();
        earlier = { before };
      }
      if (state.hasOlder && !transcript.isFillingOlder()) transcript.resetOlderPaging();
      return show(move);
    },
  };
  function refresh() {
    if (!query || frame) return;
    frame = requestAnimationFrame(() => { frame = 0; if (query) show(scan(false)); });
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
    jump(el);
    pulse?.cancel();
    if (highlight && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      pulse = el.animate([{ backgroundColor: "color-mix(in srgb, var(--accent) 14%, transparent)" },
        { backgroundColor: "transparent" }], { duration: 1250, easing: "ease-out" });
    }
    return true;
  }
  return { api, refresh, clear, cancelSeek, scrollToItem };
}
