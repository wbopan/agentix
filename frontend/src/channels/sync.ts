// One current post across the panels, and what changes them: a channel picked, the days in view,
// the graph settings, older posts loaded at the start, newer ones every 20 seconds.
//
// Each scroller has a reading line that slides with its scroll position (top or left at the start,
// bottom or right at the end), so the first and last posts can both become current. The post on the
// line is current; moving one panel moves the other to put the same post on its line.
import { get } from "../shared/page-bridge";
import { setDocumentTheme, watchSystemThemeTransitions } from "../shared/theme-switch";
import {
  announce, C, computeFold, ensureLooks, graphIds, idsOf, loadChannels, loadPosts, personParam, POSTS, RANGES, rcv, S, saveC, snd, type Post,
} from "./data";
import { applyLaneFocus, attachDiagram, DIAGRAM, LABEL_W, msgHTML, postAt, Q, renderSeq, syncLabels } from "./diagram";
import { bump, els, motion } from "./dom";
import { buildGraph, draw, focusChannel, G, keyOf, restyleLinks, run, style } from "./graph";

const quiet = { seq: 0, list: 0 };
const frac = (pos: number, max: number) => (max > 0 ? Math.min(1, Math.max(0, pos / max)) : 0);
function seqLine() {
  const { seqScroll } = els;
  const m = seqScroll.scrollWidth - seqScroll.clientWidth;
  const span = seqScroll.clientWidth - DIAGRAM.LEFT - LABEL_W - 24;
  return seqScroll.scrollLeft + DIAGRAM.LEFT + 12 + span * frac(seqScroll.scrollLeft, m);
}
function listLine() {
  const { tlEl } = els;
  const m = tlEl.scrollHeight - tlEl.clientHeight;
  return tlEl.scrollTop + 20 + (tlEl.clientHeight - 60) * frac(tlEl.scrollTop, m);
}
function nearestBySeq(): Post | null {
  const line = seqLine();
  const i = postAt(line), a = S.posts[i - 1], b = S.posts[i];
  if (!a || !b) return a || b || null;
  return line - Q.x.get(a.seq)! <= Q.x.get(b.seq)! - line ? a : b;
}

// Where each post sits in the posts panel, measured once after layout: scrolling reads no layout.
interface Row { seq: number; el: HTMLElement; top: number; bottom: number }
const PG = { rows: [] as Row[], bySeq: new Map<number, Row>() };
function measurePosts() {
  PG.rows = [...els.postsEl.querySelectorAll<HTMLElement>(".post")].map((el) => ({ seq: Number(el.dataset.seq), el, top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight }));
  PG.bySeq = new Map(PG.rows.map((r) => [r.seq, r]));
}
// The first row whose top is at or below y.
function rowAt(y: number) {
  let lo = 0, hi = PG.rows.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (PG.rows[m].top < y) lo = m + 1; else hi = m; }
  return lo;
}
function nearestByList() {
  const line = listLine();
  const i = rowAt(line + 0.5) - 1;
  return i >= 0 ? PG.rows[i].seq : PG.rows.length ? PG.rows[0].seq : null;
}
// Scroll a panel so `target` (a coordinate in its content) lands on its reading line.
function seqTo(x: number) {
  const { seqScroll } = els;
  const m = seqScroll.scrollWidth - seqScroll.clientWidth, span = seqScroll.clientWidth - DIAGRAM.LEFT - LABEL_W - 24;
  if (m <= 0) return;
  const s = (x - DIAGRAM.LEFT - 12) / (1 + span / m);
  quiet.seq = performance.now() + 120;
  seqScroll.scrollLeft = Math.max(0, Math.min(m, s));
}
function listTo(y: number) {
  const { tlEl } = els;
  const m = tlEl.scrollHeight - tlEl.clientHeight, span = tlEl.clientHeight - 60;
  if (m <= 0) return;
  const s = (y - 20) / (1 + span / m);
  quiet.list = performance.now() + 120;
  tlEl.scrollTop = Math.max(0, Math.min(m, s));
}

type From = "seq" | "seq-click" | "list" | "list-click" | "init";
export function setAnchor(seq: number | null, from: From) {
  if (seq == null) return;
  const changed = seq !== S.anchor;
  S.anchor = seq;
  const g = PG.bySeq.get(seq), row = g && g.el;
  if (from === "seq" || from === "seq-click") {
    if (g) {
      // While the diagram is dragged the posts follow at most every 120 ms: each step brings new
      // posts into view that have to be laid out and painted, and every frame of that was too much
      // with thousands of posts loaded. When the diagram rests they settle on the post exactly.
      const now = performance.now();
      if (from === "seq-click" || now - (S.listSyncAt || 0) > 120) { S.listSyncAt = now; listTo(g.top); }
      clearTimeout(S.seqSettle);
      S.seqSettle = window.setTimeout(() => {
        if (S.anchor !== seq) return;
        const top = g.el.offsetTop;
        if (top !== g.top) measurePosts();
        listTo(top); syncFocus();
      }, 140);
    }
  }
  if (from === "list" || from === "list-click") seqTo(Q.x.get(seq)!);
  // The current row's marks (`cur`, a short `flash` when picked) are set here, not by React: they
  // follow every scroll step and the list never renders for them.
  if ((from === "seq-click" || from === "list-click") && row) {
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 60);
  }
  if (changed && S.curEl && S.curEl !== row) S.curEl.classList.remove("cur");
  if (row && row !== S.curEl) row.classList.add("cur");
  S.curEl = row || null;
  const hx = Q.x.get(seq);
  if (hx != null) { els.seqHead.style.transform = `translateX(${hx - 0.75}px)`; els.seqHead.style.opacity = ".8"; }
  syncFocus();
}

// The posts in the posts panel's view are "now": the diagram shades them, the graph lights them.
let focusFrame = 0;
function syncFocus() {
  if (focusFrame) return;
  focusFrame = requestAnimationFrame(() => {
    focusFrame = 0;
    const { tlEl, seqBand, seqSvg } = els;
    const top = tlEl.scrollTop, bottom = top + tlEl.clientHeight;
    const vis: number[] = [];
    for (let i = Math.max(0, rowAt(top) - 1); i < PG.rows.length; i++) {
      const r = PG.rows[i];
      if (r.bottom < top) continue;
      if (r.top > bottom) break;
      vis.push(r.seq);
    }
    const key = vis.join(",");
    if (key === S.focusKey) return;
    S.focusKey = key;
    const lit = new Set<string>(), links = new Set<string>();
    for (const s of vis) {
      const p = S.bySeq.get(s);
      if (!p) continue;
      lit.add(snd(p));
      for (const t of rcv(p)) { lit.add(t); links.add(keyOf(snd(p), t)); }
    }
    G.lit = lit; G.litLinks = links;
    style();
    // Diagram: the band under the posts in view, their arrows at full strength, other lanes dimmed.
    const xs = vis.map((s) => Q.x.get(s)).filter((x): x is number => x != null);
    if (xs.length) { const x0 = Math.min(...xs) - 10; seqBand.style.transform = `translateX(${x0}px)`; seqBand.style.width = `${Math.max(...xs) + 10 - x0}px`; }
    seqSvg.classList.toggle("focus", xs.length > 0);
    // The dimmed arrows are one group at lower opacity; the ones in view are copies drawn over it.
    S.litMsgs = vis;
    Q.litEl!.innerHTML = vis.map((s) => msgHTML(S.bySeq.get(s))).join("");
    applyLaneFocus();
  });
}
// The posts in view are worked out again (the list or the graph changed under them).
const refocus = () => { S.focusKey = null; syncFocus(); };

// ---- The posts list (React renders it: Posts in ui.tsx) -----------------------------------------
function renderPosts() {
  if (S.curEl) S.curEl.classList.remove("cur");
  S.curEl = null; S.focusKey = null;
  bump("posts");
  measurePosts();
}
// New posts at the end; a few of them fade in.
function appendPosts(more: Post[]) {
  const had = els.postsEl.querySelector(".post");
  bump("posts");
  if (had && more.length <= 5) {
    const m = motion();
    for (const p of more) {
      const node = els.postsEl.querySelector(`.post[data-seq="${p.seq}"]`);
      if (node && m) m.reveal(node, 0, { duration: 220 });
    }
  }
  S.focusKey = null;
  measurePosts();
}
export function pickPost(seq: number) { setAnchor(seq, "list-click"); }

// Older posts: scrolling either panel near its start loads the page before the oldest one held.
const OLDER = { busy: false, done: false };
async function loadOlder() {
  if (OLDER.busy || OLDER.done || !S.posts.length) return;
  OLDER.busy = true;
  const { tlEl, seqScroll } = els;
  const ch = S.channel, first = S.posts[0].seq;
  try {
    const older = (await get<Post[]>(`/api/posts?channel=${encodeURIComponent(ch || "")}&limit=${POSTS}&before=${first}${personParam()}`)) || [];
    if (ch !== S.channel || S.posts[0]?.seq !== first) return;
    const add = older.filter((p) => p.seq < first);
    if (!add.length) { OLDER.done = true; return; }
    await ensureLooks(idsOf(add));
    if (ch !== S.channel || S.posts[0]?.seq !== first) return;
    const oldX = Q.x.get(first)!, oldH = tlEl.scrollHeight, oldTop = tlEl.scrollTop, oldLeft = seqScroll.scrollLeft;
    S.posts = add.concat(S.posts);
    computeFold();
    renderSeq();
    buildGraph();
    // The new posts go before the old ones (a day heading the page ended on moves up with them).
    bump("posts");
    quiet.seq = quiet.list = performance.now() + 160;
    seqScroll.scrollLeft = oldLeft + (Q.x.get(first)! - oldX);
    tlEl.scrollTop = oldTop + (tlEl.scrollHeight - oldH);
    measurePosts();
    S.focusKey = null;
    setAnchor(S.anchor, "init");
  } catch (_) { /* try again on the next scroll */ } finally { OLDER.busy = false; }
}
const nearStart = () => {
  const { seqScroll, tlEl } = els;
  if (seqScroll.scrollLeft < seqScroll.clientWidth || tlEl.scrollTop < tlEl.clientHeight) loadOlder();
};

// The posts panel to its end. Posts coming into view take their real height, so the end moves:
// follow it for a few frames.
let endRun = 0;
function listToEnd() {
  const { tlEl } = els;
  const run = ++endRun;
  let frames = 0;
  const step = () => {
    if (run !== endRun) return;
    quiet.list = performance.now() + 120;
    tlEl.scrollTop = tlEl.scrollHeight;
    if (++frames < 30 && tlEl.scrollTop + tlEl.clientHeight < tlEl.scrollHeight - 2) requestAnimationFrame(step);
    else measurePosts();
  };
  step();
  requestAnimationFrame(step);
}
function renderAll(toEnd: boolean, refit = false) {
  const { seqScroll } = els;
  computeFold();
  renderSeq();
  buildGraph(refit);
  renderPosts();
  if (toEnd) {
    // Newest at the end of both: the diagram at its right edge, the posts at the bottom.
    quiet.seq = quiet.list = performance.now() + 120;
    seqScroll.scrollLeft = seqScroll.scrollWidth;
    seqScroll.scrollTop = 0;
    listToEnd();
    const last = S.posts[S.posts.length - 1];
    if (last) setAnchor(last.seq, "init");
  }
}

// ---- What the user changes ----------------------------------------------------------------------
// Each change of the days in view or of Show Me supersedes the one before.
let rangeReq = 0;

export async function select(name: string | null | undefined) {
  name = name || null;
  if (name === S.channel) return;
  const { postsEl } = els;
  S.channel = name;
  bump("channels");
  announce();
  postsEl.style.opacity = ".4";
  OLDER.done = false;
  try { await loadPosts(); await ensureLooks(idsOf(S.posts)); } catch (_) { S.posts = []; }
  if (S.channel !== name) return;
  postsEl.style.opacity = "";
  renderAll(true);
  motion()?.swap(postsEl);
  focusChannel();
}

export async function setHours(hours: number) {
  if (!RANGES.some((r) => r.hours === hours) || hours === C.hours) return;
  const prevCh = S.channel;
  C.hours = hours; saveC(); bump("settings");
  const req = ++rangeReq;
  try {
    const ok = await loadChannels();
    if (!ok || req !== rangeReq) return;
    const chChanged = S.channel !== prevCh;
    if (chChanged) {
      OLDER.done = false;
      await loadPosts();
      if (req !== rangeReq) return;
    }
    await ensureLooks([...graphIds(), ...(chChanged ? idsOf(S.posts) : [])]);
    if (req !== rangeReq) return;
    bump("channels");
    G.touched = false;
    if (chChanged) renderAll(true, true);
    else { computeFold(); renderSeq(); buildGraph(true); refocus(); }
    focusChannel();
  } catch (_) { /* keep current view */ }
}

export async function setPerson(on: boolean) {
  C.person = on; saveC(); bump("settings");
  const req = ++rangeReq;
  try {
    const ok = await loadChannels();
    if (!ok || req !== rangeReq) return;
    OLDER.done = false;
    await loadPosts();
    if (req !== rangeReq) return;
    await ensureLooks([...graphIds(), ...idsOf(S.posts)]);
    if (req !== rangeReq) return;
    bump("channels");
    G.touched = false;
    renderAll(true, true);
    focusChannel();
  } catch (_) { /* keep current view */ }
}

export function setLevel(level: typeof C.level) {
  if (level === C.level) return;
  C.level = level; saveC(); bump("settings");
  computeFold(); renderSeq(); buildGraph(); refocus();
}
export function setSilent(on: boolean) { C.silent = on; saveC(); bump("settings"); buildGraph(); refocus(); }
export function setForce(k: "repel" | "link" | "size", v: number) {
  C[k] = v; saveC(); bump("settings");
  if (k === "size") buildGraph();
  G.alpha = Math.max(G.alpha, 0.6); run();
}

export function applyTheme(t: string) { setDocumentTheme(t === "dark" ? "dark" : "light"); restyleLinks(); }
watchSystemThemeTransitions();

// Newer posts every 20 seconds; the panels stay where they are unless they were at the end.
async function refresh() {
  if (document.hidden) return;
  const { tlEl, seqScroll } = els;
  try {
    const prevCh = S.channel;
    const last = S.posts.length ? S.posts[S.posts.length - 1].seq : 0;
    const more = (await get<Post[]>(`/api/posts?channel=${encodeURIComponent(S.channel || "")}&since=${last}${personParam()}`)) || [];
    const ok = await loadChannels();
    if (!ok) return;
    if (S.channel !== prevCh) {
      OLDER.done = false;
      await loadPosts();
      await ensureLooks([...graphIds(), ...idsOf(S.posts)]);
      bump("channels");
      renderAll(true, true);
      focusChannel();
      return;
    }
    await ensureLooks([...graphIds(), ...idsOf(more)]);
    bump("channels");
    if (!more.length) { buildGraph(); return; }
    // Following the newest post (it is current) keeps following it; otherwise the panels stay put.
    const atEnd = S.anchor === last || tlEl.scrollTop + tlEl.clientHeight >= tlEl.scrollHeight - 24;
    const top = tlEl.scrollTop, left = seqScroll.scrollLeft;
    S.posts = S.posts.concat(more);
    computeFold(); renderSeq(); buildGraph(); appendPosts(more);
    if (atEnd) {
      quiet.seq = quiet.list = performance.now() + 120;
      seqScroll.scrollLeft = seqScroll.scrollWidth;
      listToEnd();
      setAnchor(S.posts[S.posts.length - 1].seq, "init");
    } else { quiet.seq = quiet.list = performance.now() + 120; tlEl.scrollTop = top; seqScroll.scrollLeft = left; setAnchor(S.anchor, "init"); }
  } catch (_) { /* next tick */ }
}

// The first load (Page.init): everything, then both panels at their newest post.
export async function start(loadAll: () => Promise<void>) {
  S.loading = true; S.error = ""; bump("posts");
  try { await loadAll(); } catch (e) { S.loading = false; S.error = (e as Error).message; bump("posts"); return; }
  S.loading = false;
  bump("channels");
  renderAll(true);
}

export function attachSync() {
  const { seqScroll, tlEl } = els;
  attachDiagram((seq) => setAnchor(seq, "seq-click"));
  seqScroll.addEventListener("scroll", () => {
    syncLabels();
    nearStart();
    if (performance.now() < quiet.seq) return;
    const p = nearestBySeq();
    if (p) setAnchor(p.seq, "seq");
  }, { passive: true });
  let remeasureT = 0;
  tlEl.addEventListener("scroll", () => {
    nearStart();
    // Posts scrolled into view take their real height; re-read the positions once scrolling rests.
    clearTimeout(remeasureT); remeasureT = window.setTimeout(() => {
      measurePosts(); S.focusKey = null;
      if (performance.now() >= quiet.list) setAnchor(nearestByList(), "list"); else syncFocus();
    }, 150);
    if (performance.now() < quiet.list) { syncFocus(); return; }
    setAnchor(nearestByList(), "list");
  }, { passive: true });
  // Any touch of the posts panel stops following its end.
  for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) tlEl.addEventListener(ev, () => { endRun++; }, { passive: true });
  setInterval(refresh, 20000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  let resizeT = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeT);
    resizeT = window.setTimeout(() => { renderSeq(); measurePosts(); draw(); setAnchor(S.anchor, "list"); }, 80);
  });
}
