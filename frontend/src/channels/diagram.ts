// The sequence diagram: time running left to right, one lane per agent, each post an arrow from its
// sender's lane to its addressees'. Drawn by hand into one SVG (no React): it is thousands of pixels
// wide and repaints on every scroll step, so only the window in view is drawn and nothing in it
// animates (DESIGN.md "Channels page", Performance).
import { esc } from "../shared/html";
import { clock, dayLabel, indexPosts, look, mark, nameOf, rcv, S, snd, type Post } from "./data";
import { els } from "./dom";
import { G } from "./graph";

const AXIS_H = 22, LEFT = 16, STEP = 22;
// The names column and the rows shown: narrower and fewer in the iPhone's short strip.
export let LABEL_W = 150;
let ROWS = 7;
export const DIAGRAM = { LEFT };

interface Tick { x: number; text: string; day: boolean }
// One lane per agent, and an agent never changes lane (the user, 16:15). What changes is the order
// of the lanes: it follows the time window in view, the agents who posted and were written to most
// in that window on top, so about seven rows show who is talking right there; the rest are a
// vertical scroll away. Scrolling sideways reorders the lanes with a short slide.
export const Q = {
  x: new Map<number, number>(),
  agents: [] as string[],
  order: [] as string[],
  y: new Map<string, number>(),
  width: 0,
  height: 0,
  laneH: 26,
  span: new Map<string, number>(),
  ticks: [] as Tick[],
  gaps: [] as number[],
  worldEl: null as SVGGElement | null,
  axisEl: null as SVGGElement | null,
  msgsEl: null as SVGGElement | null,
  litEl: null as SVGGElement | null,
  lineEls: new Map<string, SVGLineElement>(),
  labelEls: new Map<string, HTMLDivElement>(),
  litLines: new Set<string>(),
  anim: null as { from: Map<string, number>; to: Map<string, number>; t0: number } | null,
  animFrame: 0,
  drawnX: null as [number, number] | null,
};
const rowY = (r: number) => AXIS_H + 4 + r * Q.laneH + Q.laneH / 2;

function layoutSeq() {
  const { seqScroll } = els;
  const small = window.innerWidth < 700;
  LABEL_W = small ? 112 : 150; ROWS = small ? 5 : 7;
  document.documentElement.style.setProperty("--label-w", `${LABEL_W}px`);
  Q.laneH = Math.max(18, Math.floor((seqScroll.clientHeight - AXIS_H - 8) / ROWS));
  // Posts sit one step apart; a pause of more than 20 minutes or a new day opens a wider gap.
  Q.x = new Map(); Q.ticks = []; Q.gaps = [];
  const room = seqScroll.clientWidth - LEFT - LABEL_W - 40;
  const step = Math.max(STEP, Math.min(96, room / Math.max(1, S.posts.length + 2)));
  let x = LEFT + 18, prev: Post | null = null, lastLabel = -Infinity, lastText = "";
  for (const p of S.posts) {
    const d = new Date(p.ts);
    let label: { day?: boolean } | null = null;
    if (prev) {
      const pd = new Date(prev.ts);
      if (d.toDateString() !== pd.toDateString()) { x += step + 34; label = { day: true }; }
      else if (p.ts - prev.ts > 20 * 60000) { Q.gaps.push(x + (step + 18) / 2); x += step + 18; label = {}; }
      else x += step;
    } else label = { day: true };
    if (!label && x - lastLabel > 96) label = {};
    const text = label && (label.day ? `${dayLabel(d)} ${clock(d)}` : clock(d));
    if (label && text && text !== lastText && (label.day || x - lastLabel > 44)) {
      lastText = text;
      Q.ticks.push({ x, text, day: !!label.day });
      lastLabel = x + (label.day ? 60 : 0);
    }
    Q.x.set(p.seq, x);
    prev = p;
  }
  Q.width = Math.max(x + LABEL_W + 16, seqScroll.clientWidth);
  // Every agent in the posts, and where its lane starts: at its first post.
  Q.span = new Map();
  for (const p of S.posts) for (const id of [snd(p), ...rcv(p)]) if (id && !Q.span.has(id)) Q.span.set(id, Q.x.get(p.seq)!);
  const keep = Q.order.filter((id) => Q.span.has(id));
  Q.agents = [...keep, ...[...Q.span.keys()].filter((id) => !keep.includes(id))];
  Q.height = seqScroll.clientHeight;
}

// Posts are in x order: the first index at or after x, by halving.
export function postAt(x: number) {
  let lo = 0, hi = S.posts.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (Q.x.get(S.posts[m].seq)! < x) lo = m + 1; else hi = m; }
  return lo;
}
function* postsIn(x0: number, x1: number) { for (let i = postAt(x0); i < S.posts.length && Q.x.get(S.posts[i].seq)! <= x1; i++) yield S.posts[i]; }
// The order for the window in view: a post scores its sender 1 and each addressee .5; ties keep
// the order they had, so lanes only move when the activity really differs.
function rankWindow() {
  const { seqScroll } = els;
  const x0 = seqScroll.scrollLeft, x1 = x0 + seqScroll.clientWidth - LABEL_W;
  const score = new Map<string, number>();
  for (const p of postsIn(x0, x1)) {
    score.set(snd(p), (score.get(snd(p)) || 0) + 1);
    for (const r of rcv(p)) score.set(r, (score.get(r) || 0) + 0.5);
  }
  const prevIdx = new Map(Q.agents.map((id, i) => [id, i]));
  return Q.agents.slice().sort((a, b) => (score.get(b) || 0) - (score.get(a) || 0) || prevIdx.get(a)! - prevIdx.get(b)!);
}

export const msgHTML = (p: Post | undefined) => {
  if (!p) return "";
  const x = Q.x.get(p.seq), ys = Q.y.get(snd(p)), c = esc(look(snd(p)).color);
  if (x == null || ys == null) return "";
  const rs = rcv(p).filter((r) => Q.y.has(r));
  let g = "";
  if (rs.length) {
    const all = [ys, ...rs.map((r) => Q.y.get(r)!)];
    g += `<line x1="${x}" x2="${x}" y1="${Math.min(...all).toFixed(1)}" y2="${Math.max(...all).toFixed(1)}" stroke="${c}" stroke-width="2" stroke-linecap="round"/>`;
    for (const r of rs) {
      const yr = Q.y.get(r)!, dir = yr > ys ? 1 : -1;
      g += `<path d="M${x - 4.5} ${(yr - dir * 7).toFixed(1)}L${x} ${yr.toFixed(1)}L${x + 4.5} ${(yr - dir * 7).toFixed(1)}Z" fill="${c}"/>`;
    }
    g += `<circle cx="${x}" cy="${ys.toFixed(1)}" r="4" fill="${c}"/>`;
  } else g += `<circle cx="${x}" cy="${ys.toFixed(1)}" r="4" fill="var(--card-bg)" stroke="${c}" stroke-width="2"/>`;
  const tip = `${nameOf(p.sender)}${rs.length ? " → " + rs.map(nameOf).join(", ") : ""}${p.title ? ": " + p.title : ""}`;
  return `<g class="msg" data-seq="${p.seq}"><rect class="hit" x="${x - 9}" y="${AXIS_H}" width="18" height="${Q.height - AXIS_H}"/>${g}<title>${esc(tip)}</title></g>`;
};

export function renderSeq() {
  const { seqScroll, seqCanvas, seqSvg, seqBand, seqHead, lanesEl } = els;
  indexPosts();
  layoutSeq();
  seqCanvas.style.width = `${Q.width}px`;
  seqCanvas.style.height = `${Q.height}px`;
  // The drawing is only as wide as the view (it stays put while the canvas under it scrolls, and its
  // content slides the other way): a diagram tens of thousands of pixels wide made WebKit repaint
  // all of it on every change.
  seqSvg.setAttribute("width", String(seqScroll.clientWidth));
  seqSvg.setAttribute("height", String(Q.height));
  let h = `<g id="world"><g id="axis"></g><g id="alines">`;
  for (const id of Q.agents) h += `<line class="aline" data-id="${esc(id)}" x1="0" x2="0" y1="0" y2="0" stroke="${esc(look(id).color)}"><title>${esc(nameOf(id))}</title></line>`;
  h += `</g><g id="msgs"></g><g id="litmsgs"></g></g>`;
  seqSvg.innerHTML = h;
  Q.worldEl = seqSvg.querySelector("#world"); Q.axisEl = seqSvg.querySelector("#axis");
  Q.msgsEl = seqSvg.querySelector("#msgs"); Q.litEl = seqSvg.querySelector("#litmsgs");
  Q.lineEls = new Map([...seqSvg.querySelectorAll<SVGLineElement>(".aline")].map((el) => [el.dataset.id!, el]));
  Q.litLines = new Set();
  seqBand.style.height = `${Q.height}px`; seqHead.style.height = `${Q.height - AXIS_H + 6}px`;
  seqHead.style.opacity = "0";
  S.focusKey = null;
  lanesEl.innerHTML = "";
  Q.labelEls = new Map();
  for (const id of Q.agents) {
    const el = document.createElement("div");
    el.className = "lane";
    el.dataset.id = id;
    el.innerHTML = `${mark(id, Math.min(16, Q.laneH - 4))}<span>${esc(nameOf(id))}</span>`; // design-lint: allow (a lane label: mark and name at the diagram's right edge, not a span)
    lanesEl.appendChild(el);
    Q.labelEls.set(id, el);
  }
  Q.order = rankWindow();
  Q.y = new Map(Q.order.map((id, r) => [id, rowY(r)]));
  Q.anim = null; Q.drawnX = null; S.litMsgs = null;
  placeLanes(true);
}

// Lanes at their current y: the lines, the names and the arrows in and near the window in view
// (only those are drawn, so a slide redraws a few dozen shapes, not hundreds).
function placeLanes(full: boolean) {
  const { seqScroll } = els;
  Q.worldEl!.setAttribute("transform", `translate(${-seqScroll.scrollLeft} 0)`);
  for (const [id, el] of Q.labelEls) el.style.transform = `translateY(${(Q.y.get(id)! - 12).toFixed(1)}px)`;
  const w = seqScroll.clientWidth, x0 = seqScroll.scrollLeft - w, x1 = seqScroll.scrollLeft + 2 * w;
  if (!full && !Q.anim && Q.drawnX && seqScroll.scrollLeft - w / 2 > Q.drawnX[0] && seqScroll.scrollLeft + 1.5 * w < Q.drawnX[1]) return;
  Q.drawnX = [x0, x1];
  for (const [id, el] of Q.lineEls) {
    const y = Q.y.get(id)!.toFixed(1), a = Math.max(x0, Q.span.get(id)! - 6), b = Math.max(a, Math.min(x1, Q.width));
    el.setAttribute("y1", y); el.setAttribute("y2", y); el.setAttribute("x1", String(a)); el.setAttribute("x2", String(b));
  }
  let ax = "";
  for (const g of Q.gaps) if (g >= x0 && g <= x1) ax += `<line class="gap" x1="${g}" x2="${g}" y1="${AXIS_H - 4}" y2="${Q.height}"/>`;
  for (const t of Q.ticks) if (t.x >= x0 - 120 && t.x <= x1) ax += `<text class="tick${t.day ? " day" : ""}" x="${t.x - 3}" y="14">${esc(t.text)}</text>`;
  Q.axisEl!.innerHTML = ax;
  let h = "";
  for (const p of postsIn(x0, x1)) h += msgHTML(p);
  Q.msgsEl!.innerHTML = h;
  if (S.litMsgs) Q.litEl!.innerHTML = S.litMsgs.map((s) => msgHTML(S.bySeq.get(s))).join("");
}

// Scrolling sideways: rank the window; if the order changed, slide every lane to its new row.
export function syncLabels() {
  const { seqScroll, lanesEl } = els;
  lanesEl.style.transform = `translateY(${-seqScroll.scrollTop}px)`;
  const order = rankWindow();
  if (order.join("\u0000") === Q.order.join("\u0000")) { if (!Q.anim) placeLanes(false); return; }
  Q.order = order;
  Q.anim = { from: new Map(Q.y), to: new Map(order.map((id, r) => [id, rowY(r)])), t0: performance.now() };
  if (!Q.animFrame) Q.animFrame = requestAnimationFrame(slide);
}
function slide() {
  Q.animFrame = 0;
  const a = Q.anim;
  if (!a) return;
  const t = Math.min(1, (performance.now() - a.t0) / 260), e = 1 - Math.pow(1 - t, 3);
  for (const [id, y] of a.to) { const y0 = a.from.get(id) ?? y; Q.y.set(id, y0 + (y - y0) * e); }
  if (t >= 1) Q.anim = null;
  placeLanes(true);
  if (Q.anim) Q.animFrame = requestAnimationFrame(slide);
  else applyLaneFocus();
}
export function applyLaneFocus() {
  const lit = G.lit;
  for (const l of els.lanesEl.children as HTMLCollectionOf<HTMLElement>) l.classList.toggle("dim", lit.size > 0 && !lit.has(l.dataset.id!));
  // Only the lines whose state changes are touched.
  for (const id of Q.litLines) if (!lit.has(id)) Q.lineEls.get(id)?.classList.remove("lit");
  for (const id of lit) if (!Q.litLines.has(id)) Q.lineEls.get(id)?.classList.add("lit");
  Q.litLines = new Set(lit);
}

// The lanes do not scroll up or down (the user, 16:20): the busiest rows of the window are the ones
// shown, the rest are cut off below. A vertical swipe or wheel turn moves the diagram sideways;
// trackpad sideways swipes scroll it natively.
export function attachDiagram(onPick: (seq: number) => void) {
  const { seqScroll, seqSvg } = els;
  seqScroll.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      seqScroll.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    }
  }, { passive: false });
  seqSvg.addEventListener("click", (e) => {
    const g = (e.target as Element).closest<SVGGElement>(".msg");
    if (g) onPick(Number(g.dataset.seq));
  });
}
