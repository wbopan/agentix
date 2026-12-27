// The graph of who wrote to whom: a force simulation, as in the app. Drawn by hand (no React):
// every frame of the simulation moves the marks and redraws the lines.
import { esc } from "../shared/html";
import { post } from "../shared/page-bridge";
import { C, fold, look, mark, nameOf, rcv, S, snd, windowPosts } from "./data";
import { els } from "./dom";

const SVGNS = "http://www.w3.org/2000/svg";

interface GNode {
  id: string; el: HTMLDivElement;
  x: number; y: number; vx: number; vy: number; fx: number | null; fy: number | null;
  r: number; size: number; posts: number; deg: number;
  sx?: number; sy?: number; nmHide: boolean; nmW: number; nmH: number;
}
interface GLink { a: string; b: string; n: number; key: string; inCh: boolean; el: SVGPathElement; state?: string | null; w?: number; sw?: string }
interface View { x: number; y: number; k: number }

export const G = {
  nodes: new Map<string, GNode>(),
  links: [] as GLink[],
  alpha: 0, target: 0,
  view: { x: 0, y: 0, k: 1 } as View,
  fitted: false, settled: false, touched: false, shape: "",
  frame: 0, nmFrame: 0,
  members: new Set<string>(),
  // The agents and links of the posts in view (sync.ts sets them).
  lit: new Set<string>(),
  litLinks: new Set<string>(),
  follow: null as { to: View; from: View; t0: number } | null,
  hover: null as string | null,
};
export const keyOf = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

export function buildGraph(refit = false) {
  const { nodesEl, linksEl } = els;
  const ch = S.channel ? S.channels.find((c) => c.name === S.channel) : null;
  const all = !S.channel;
  const weight = new Map<string, number>();
  for (const a of S.active) weight.set(fold(a.name), (weight.get(fold(a.name)) || 0) + a.posts);
  const pairs = new Map<string, { a: string; b: string; n: number; key: string; inCh: boolean }>();
  const addPair = (a: string, b: string, n: number, inCh: boolean) => {
    if (!a || !b || a === b) return;
    const k = keyOf(a, b);
    const p = pairs.get(k) || { a: a < b ? a : b, b: a < b ? b : a, n: 0, key: k, inCh: false };
    p.n += n; p.inCh = p.inCh || inCh;
    pairs.set(k, p);
  };
  const inWin = windowPosts();
  for (const l of S.links) addPair(fold(l.a), fold(l.b), l.n, all || (l.channels || []).includes(S.channel!));
  for (const p of inWin) for (const t of rcv(p)) addPair(snd(p), t, 0, true);
  for (const p of pairs.values()) if (p.n === 0) p.n = 1;
  const chAgents = ch ? [...new Set((ch.agents || []).map(fold))].filter((id) => weight.has(id)) : [];
  const ids = new Set([...weight.keys(), ...chAgents]);
  // Agents that only were written to (never posted in these days) show only when asked for.
  if (!C.silent) for (const [k, p] of pairs) if (!weight.has(p.a) || !weight.has(p.b)) pairs.delete(k);
  for (const p of pairs.values()) { ids.add(p.a); ids.add(p.b); }
  const postAgents = new Set<string>();
  for (const p of inWin) { postAgents.add(snd(p)); for (const t of rcv(p)) postAgents.add(t); }
  G.members = all ? new Set(ids) : new Set([...chAgents, ...postAgents].filter((id) => ids.has(id)));
  for (const [id, n] of G.nodes) if (!ids.has(id)) { n.el.remove(); G.nodes.delete(id); }
  let placed = 0;
  for (const id of ids) {
    const posts = weight.get(id) || 0;
    const size = Math.round(Math.max(18, Math.min(38, 16 + Math.sqrt(posts) * 3)) * (S.platform === "mac" ? 0.85 : 1) * C.size);
    let n = G.nodes.get(id);
    if (!n) {
      const nb = [...pairs.values()].find((p) => (p.a === id && G.nodes.has(p.b)) || (p.b === id && G.nodes.has(p.a)));
      const o = nb ? G.nodes.get(nb.a === id ? nb.b : nb.a) : null;
      const ang = (placed++ * 2.39996) % (Math.PI * 2), rad = o ? 30 : 40 + Math.sqrt(placed) * 30;
      const el = document.createElement("div");
      el.className = "node nm-hide";
      el.dataset.id = id;
      nodesEl.appendChild(el);
      n = { id, el, x: (o ? o.x : 0) + Math.cos(ang) * rad, y: (o ? o.y : 0) + Math.sin(ang) * rad, vx: 0, vy: 0, fx: null, fy: null, nmHide: true, r: 0, size: 0, posts: 0, deg: 0, nmW: 0, nmH: 0 };
      G.nodes.set(id, n);
    }
    if (n.size !== size) {
      n.size = size;
      n.el.innerHTML = `<span class="mk" style="--ring:${((6 * 224) / size).toFixed(1)}">${mark(id, size, true)}</span><span class="nm" style="top:${size / 2 + 2}px">${esc(nameOf(id))}</span>`; // design-lint: allow (a graph node: mark with its name below, not a span)
      n.nmW = 0;
    }
    n.r = size / 2; n.posts = posts; n.deg = 0;
  }
  const old = new Map(G.links.map((l) => [l.key, l]));
  G.links = [...pairs.values()].map((p) => {
    let l = old.get(p.key);
    if (!l) {
      l = { ...p, el: document.createElementNS(SVGNS, "path") };
      linksEl.appendChild(l.el);
    }
    old.delete(p.key);
    return Object.assign(l, { n: p.n, inCh: p.inCh });
  });
  for (const l of old.values()) l.el.remove();
  for (const l of G.links) { const p = G.nodes.get(l.a), o = G.nodes.get(l.b); if (p) p.deg++; if (o) o.deg++; }
  // Only a new agent or a new link wakes the simulation; a refresh with nothing new leaves it still.
  const shape = [...ids].sort().join() + "|" + G.links.length;
  if (shape !== G.shape) { G.shape = shape; G.alpha = Math.max(G.alpha, G.fitted ? 0.5 : 1); G.settled = false; }
  if (!G.fitted) { for (let i = 0; i < 260; i++) tick(); fit(); G.fitted = true; }
  else if (refit) { G.alpha = Math.max(G.alpha, 0.8); for (let i = 0; i < 120; i++) tick(); G.alpha = 0; G.settled = true; draw(); }
  style();
  run();
}

function tick() {
  const nodes = [...G.nodes.values()], a = G.alpha;
  for (let i = 0; i < nodes.length; i++) {
    const p = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const o = nodes[j];
      let dx = o.x - p.x, dy = o.y - p.y, d2 = dx * dx + dy * dy;
      if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
      if (d2 > 160000) continue;
      const f = (-C.repel * a) / d2;
      p.vx += dx * f; p.vy += dy * f; o.vx -= dx * f; o.vy -= dy * f;
    }
  }
  for (const l of G.links) {
    const p = G.nodes.get(l.a), o = G.nodes.get(l.b);
    if (!p || !o) continue;
    const dx = o.x - p.x, dy = o.y - p.y, d = Math.hypot(dx, dy) || 1;
    const rest = C.link + p.r + o.r, k = (0.05 + Math.min(0.1, Math.log(l.n + 1) * 0.03)) * a, f = ((d - rest) / d) * k;
    p.vx += dx * f; p.vy += dy * f; o.vx -= dx * f; o.vy -= dy * f;
  }
  for (const n of nodes) { const g = (G.members.has(n.id) ? 0.06 : 0.012) * a; n.vx -= n.x * g; n.vy -= n.y * g; }
  for (let i = 0; i < nodes.length; i++) {
    const p = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const o = nodes[j];
      const min = p.r + o.r + (G.members.has(p.id) || G.members.has(o.id) ? 18 : 6);
      const dx = o.x - p.x, dy = o.y - p.y, d = Math.hypot(dx, dy);
      if (d >= min || d === 0) continue;
      const push = ((min - d) / d) * 0.5;
      p.x -= dx * push; p.y -= dy * push; o.x += dx * push; o.y += dy * push;
    }
  }
  for (const n of nodes) {
    if (n.fx != null) { n.x = n.fx; n.y = n.fy!; n.vx = n.vy = 0; continue; }
    n.vx *= 0.6; n.vy *= 0.6; n.x += n.vx; n.y += n.vy;
  }
  G.alpha += (G.target - G.alpha) * 0.0228;
}
export function run() {
  if (G.frame) return;
  const step = () => {
    G.frame = 0;
    if (G.follow) followView();
    if (G.alpha < 0.01 && G.target === 0 && !G.follow) {
      draw();
      // Once the layout has settled, frame it, unless the graph was moved by hand.
      if (!G.touched && !G.settled) { G.settled = true; const b = bounds(focused() ? G.members : null); if (b) glideTo(viewFor(b, focused() ? 1.4 : 1.6)); }
      return;
    }
    if (G.alpha >= 0.01 || G.target) tick();
    draw();
    G.frame = requestAnimationFrame(step);
  };
  G.frame = requestAnimationFrame(step);
}
const ksOf = (k: number) => Math.max(0.7, Math.min(1.15, Math.sqrt(k)));
// Panning moves one layer (`gview`); only zoom and the simulation move marks and redraw lines.
function pan() { els.gview.style.transform = `translate(${G.view.x.toFixed(1)}px, ${G.view.y.toFixed(1)}px)`; nameSoon(); }
export function draw() {
  const { graphEl } = els;
  pan();
  const { k } = G.view, cx = graphEl.clientWidth / 2, cy = graphEl.clientHeight / 2, ks = ksOf(k);
  for (const n of G.nodes.values()) {
    n.sx = cx + n.x * k; n.sy = cy + n.y * k;
    n.el.style.transform = `translate(${n.sx.toFixed(1)}px, ${n.sy.toFixed(1)}px) scale(${ks.toFixed(3)})`;
  }
  nameSoon();
  for (const l of G.links) {
    const p = G.nodes.get(l.a), o = G.nodes.get(l.b);
    if (p && o) l.el.setAttribute("d", linkPath(p, o, l));
    const sw = ((l.w || 1.5) * ks).toFixed(2);
    if (l.sw !== sw) { l.sw = sw; l.el.style.strokeWidth = sw; }
  }
}
function linkPath(p: GNode, o: GNode, l: GLink) {
  const f = (v: number) => v.toFixed(1);
  const psx = p.sx!, psy = p.sy!, osx = o.sx!, osy = o.sy!;
  const dx = osx - psx, dy = osy - psy, ax = Math.abs(dx), ay = Math.abs(dy);
  const diag = Math.min(ax, ay), sx = Math.sign(dx), sy = Math.sign(dy);
  const straightFirst = (l.key.length + l.key.charCodeAt(0)) % 2 === 0;
  const r0 = ax > ay ? [sx * (ax - diag), 0] : [0, sy * (ay - diag)];
  const b = straightFirst ? [psx + r0[0], psy + r0[1]] : [psx + sx * diag, psy + sy * diag];
  const len1 = Math.hypot(b[0] - psx, b[1] - psy), len2 = Math.hypot(osx - b[0], osy - b[1]);
  const r = Math.min(14, len1 / 2, len2 / 2);
  if (r < 1) return `M${f(psx)} ${f(psy)}L${f(osx)} ${f(osy)}`;
  const u1 = [(b[0] - psx) / len1, (b[1] - psy) / len1], u2 = [(osx - b[0]) / len2, (osy - b[1]) / len2];
  return `M${f(psx)} ${f(psy)}L${f(b[0] - u1[0] * r)} ${f(b[1] - u1[1] * r)}Q${f(b[0])} ${f(b[1])} ${f(b[0] + u2[0] * r)} ${f(b[1] + u2[1] * r)}L${f(osx)} ${f(osy)}`;
}
export function style() {
  const anyLit = G.lit.size > 0;
  for (const n of G.nodes.values()) {
    const cls = (G.lit.has(n.id) ? "node in lit" : G.members.has(n.id) ? "node in" : "node out") + (n.nmHide ? " nm-hide" : "");
    if (n.el.className !== cls) n.el.className = cls;
  }
  nameSoon();
  // Only the lines whose state changed are touched, so a scroll step repaints a few, not all.
  for (const l of G.links) {
    const lit = G.litLinks.has(l.key), inCh = l.inCh && G.members.has(l.a) && G.members.has(l.b);
    const state = lit ? "lit" : inCh ? (anyLit ? "in-dim" : "in") : "out";
    if (l.state === state) continue;
    l.state = state;
    l.el.setAttribute("class", lit ? "lit" : inCh ? "in" : "out");
    const from = G.nodes.get(l.a), to = G.nodes.get(l.b);
    const c = look(from && to && (from.posts || 0) >= (to.posts || 0) ? l.a : l.b).color;
    l.el.style.stroke = lit || inCh ? c : "";
    l.w = lit ? 6 : inCh ? 4 : 1.5;
    l.sw = (l.w * ksOf(G.view.k)).toFixed(2);
    l.el.style.strokeWidth = l.sw;
    l.el.style.opacity = lit ? "1" : inCh ? (anyLit ? ".3" : ".85") : "";
    // Lit lines are drawn last, over the rest.
    if (lit) els.linksEl.appendChild(l.el);
  }
}
// A new theme draws every line's color again.
export function restyleLinks() { for (const l of G.links) l.state = null; style(); }

// ---- Graph names: capped per viewport, none on top of another (the user, #272 + build 450) ---------
// After the view moves, the names shown are picked among the channel's agents whose mark is in view:
// the one under the pointer or being dragged first, then the lit ones (the posts in view), then by
// posts and links. A name that would touch one already picked is left out, and so is one that would
// cover another mark unless its agent is lit; at most one name per
// NAME_AREA px² of graph shows (12 on an iPhone, 28 on a Mac or iPad), so zooming in brings out the
// names of the agents in view.
const NAMES_MIN = 12, NAMES_MAX = 28, NAME_AREA = 10000, NAME_GAP_X = 6, NAME_GAP_Y = 2;
const nameCap = (W: number, H: number) => Math.max(NAMES_MIN, Math.min(NAMES_MAX, Math.round((W * H) / NAME_AREA)));
function nameSoon() {
  if (G.nmFrame) return;
  G.nmFrame = requestAnimationFrame(() => { G.nmFrame = 0; pickNames(); });
}
interface Box { x0: number; x1: number; y0: number; y1: number }
function pickNames() {
  const { graphEl } = els;
  const W = graphEl.clientWidth, H = graphEl.clientHeight;
  if (!W || !H) return;
  const ks = ksOf(G.view.k), ox = G.view.x, oy = G.view.y;
  const held = drag && drag.node ? drag.node.id : G.hover;
  const rank = (n: GNode) => (n.id === held ? 2 : G.lit.has(n.id) ? 1 : 0);
  const cands: GNode[] = [], marks: (Box & { id: string })[] = [];
  for (const n of G.nodes.values()) {
    if (n.sx == null) continue;
    const x = n.sx + ox, y = n.sy! + oy, r = n.r * ks;
    if (x < -r || x > W + r || y < -r || y > H + r) continue;
    if (G.members.has(n.id)) { marks.push({ id: n.id, x0: x - r, x1: x + r, y0: y - r, y1: y + r }); if (x >= 0 && x <= W && y >= 0 && y <= H) cands.push(n); }
  }
  cands.sort((a, b) => rank(b) - rank(a) || b.posts - a.posts || b.deg - a.deg || (a.id < b.id ? -1 : 1));
  const cap = nameCap(W, H), boxes: Box[] = [], show = new Set<string>();
  for (const n of cands) {
    if (show.size >= cap && n.id !== held) break;
    if (!n.nmW) { const el = n.el.lastElementChild as HTMLElement; n.nmW = el.offsetWidth; n.nmH = el.offsetHeight; }
    const x = n.sx! + ox, y0 = n.sy! + oy + (n.size / 2 + 2) * ks, w = (n.nmW * ks) / 2;
    const b = { x0: x - w - NAME_GAP_X, x1: x + w + NAME_GAP_X, y0: y0 - NAME_GAP_Y, y1: y0 + n.nmH * ks + NAME_GAP_Y };
    const hit = (o: Box) => b.x0 < o.x1 && o.x0 < b.x1 && b.y0 < o.y1 && o.y0 < b.y1;
    if (n.id !== held && (boxes.some(hit) || (!rank(n) && marks.some((o) => o.id !== n.id && hit(o))))) continue;
    boxes.push(b); show.add(n.id);
  }
  for (const n of G.nodes.values()) {
    const hide = !show.has(n.id);
    if (n.nmHide === hide) continue;
    n.nmHide = hide;
    n.el.classList.toggle("nm-hide", hide);
  }
}

// ---- Graph view: fit, pan, zoom ----------------------------------------------------------------
function bounds(ids: Set<string> | null): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of G.nodes.values()) {
    if (ids && !ids.has(n.id)) continue;
    x0 = Math.min(x0, n.x - n.r); y0 = Math.min(y0, n.y - n.r); x1 = Math.max(x1, n.x + n.r); y1 = Math.max(y1, n.y + n.r + 14);
  }
  return x0 === Infinity ? null : { x0, y0, x1, y1 };
}
function viewFor(b: Box, cap: number): View {
  const w = els.graphEl.clientWidth, h = els.graphEl.clientHeight;
  const k = Math.max(0.2, Math.min(cap, (w - 48) / (b.x1 - b.x0 || 1), (h - 48) / (b.y1 - b.y0 || 1)));
  return { k, x: -((b.x0 + b.x1) / 2) * k, y: -((b.y0 + b.y1) / 2) * k };
}
const focused = () => !!S.channel && G.members.size > 1;
export function fit() { const b = bounds(focused() ? G.members : null); if (b) G.view = viewFor(b, focused() ? 1.4 : 1.6); draw(); }
function glideTo(to: View) { G.follow = { to, from: { ...G.view }, t0: performance.now() }; run(); }
export function focusChannel() {
  G.touched = false;
  const b = bounds(focused() ? G.members : null);
  if (b) glideTo(viewFor(b, focused() ? 1.4 : 1.6));
}
function followView() {
  const f = G.follow!, t = Math.min(1, (performance.now() - f.t0) / 300), e = 1 - Math.pow(1 - t, 3);
  G.view = { x: f.from.x + (f.to.x - f.from.x) * e, y: f.from.y + (f.to.y - f.from.y) * e, k: f.from.k + (f.to.k - f.from.k) * e };
  if (t >= 1) G.follow = null;
}
const KMIN = 0.15, KMAX = 4;
function zoomView(v: View, px: number, py: number, factor: number): View {
  const w = els.graphEl.clientWidth, h = els.graphEl.clientHeight;
  const k = Math.max(KMIN, Math.min(KMAX, v.k * factor));
  const cx = w / 2 + v.x, cy = h / 2 + v.y, gx = (px - cx) / v.k, gy = (py - cy) / v.k;
  return { k, x: px - w / 2 - gx * k, y: py - h / 2 - gy * k };
}
function zoomAt(px: number, py: number, factor: number) { G.view = zoomView(G.view, px, py, factor); G.follow = null; draw(); }

// The zoom buttons: out, fit (the channel again), in.
export function zoomButton(z: string) {
  const w = els.graphEl.clientWidth / 2, h = els.graphEl.clientHeight / 2;
  if (z === "fit") focusChannel();
  else glideTo(zoomView(G.view, w, h, z === "in" ? 1.5 : 1 / 1.5));
}

// The Mac's trackpad pinch, which Catalyst does not hand to the page: the app's own pinch
// recognizer sends its phase, the scale since it began, and where the fingers are (page points).
let gesture: { view: View; at: { x: number; y: number } } | null = null;
export function pinchFromApp(phase: string, scale: number, x: number, y: number) {
  const r = els.graphEl.getBoundingClientRect();
  G.touched = true;
  if (phase === "began") {
    const inside = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    gesture = inside ? { view: { ...G.view }, at: { x: x - r.left, y: y - r.top } } : null;
    return;
  }
  if (!gesture) return;
  if (phase === "changed" && isFinite(scale) && scale > 0) { G.view = zoomView(gesture.view, gesture.at.x, gesture.at.y, scale); G.follow = null; draw(); }
  else if (phase !== "changed") gesture = null;
}

// Pointer: a mark drags its agent (neighbours follow on springs), the background pans, two touches pinch.
interface Pointer { x: number; y: number; type: string }
let drag: { node: GNode | null; x: number; y: number; vx: number; vy: number; moved: boolean; nx?: number; ny?: number } | null = null;
let pinch: { d: number; k: number } | null = null;
const CONTROLS = "#zoom, #gset, #gcard, #grange";

export function attachGraph() {
  const { graphEl, nodesEl } = els;
  const pointers = new Map<number, Pointer>();
  const releaseGraphCapture = (id: number) => {
    try {
      if (!graphEl.hasPointerCapture || graphEl.hasPointerCapture(id)) graphEl.releasePointerCapture(id);
    } catch (_) { /* gone */ }
  };
  nodesEl.addEventListener("pointerover", (e) => { if (e.pointerType !== "mouse") return; const el = (e.target as Element).closest<HTMLElement>(".node"); const id = el ? el.dataset.id! : null; if (id !== G.hover) { G.hover = id; nameSoon(); } });
  nodesEl.addEventListener("pointerleave", () => { if (G.hover) { G.hover = null; nameSoon(); } });
  graphEl.addEventListener("pointerdown", (e) => {
    if ((e.target as Element).closest(CONTROLS)) return;
    // Skip mouse pointer capture: on iPadOS trackpad (indirect mouse pointerId 1), WebKit can leave
    // capture stuck across subsequent clicks; window listeners track mouse drags outside graphEl.
    if (e.pointerType !== "mouse") try { graphEl.setPointerCapture(e.pointerId); } catch (_) { /* no capture */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    G.follow = null;
    const touches = [...pointers.values()].filter((p) => p.type !== "mouse");
    if (touches.length === 2) {
      const [a, b] = touches;
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: G.view.k };
      if (drag && drag.node) { drag.node.fx = drag.node.fy = null; G.target = 0; }
      drag = null;
      return;
    }
    const el = (e.target as Element).closest<HTMLElement>(".node"), node = el ? G.nodes.get(el.dataset.id!) || null : null;
    drag = { node, x: e.clientX, y: e.clientY, vx: G.view.x, vy: G.view.y, moved: false };
    if (node) { node.fx = node.x; node.fy = node.y; drag.nx = node.x; drag.ny = node.y; } else graphEl.classList.add("panning");
  });
  window.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    if (e.isTrusted && e.pointerType === "mouse" && e.buttons === 0) { end(e, true); return; }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (pinch) {
      const touches = [...pointers.values()].filter((p) => p.type !== "mouse");
      if (touches.length >= 2) {
        const [a, b] = touches, r = graphEl.getBoundingClientRect();
        zoomAt((a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top, (pinch.k * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d) / G.view.k);
        return;
      }
    }
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (drag.node) {
      drag.node.fx = drag.nx! + dx / G.view.k; drag.node.fy = drag.ny! + dy / G.view.k;
      G.target = 0.3; G.alpha = Math.max(G.alpha, 0.3); run();
    } else { G.view.x = drag.vx + dx; G.view.y = drag.vy + dy; pan(); }
  });
  const end = (e: { pointerId: number }, cancelled: boolean) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    releaseGraphCapture(e.pointerId);
    if ([...pointers.values()].filter((p) => p.type !== "mouse").length < 2) pinch = null;
    graphEl.classList.remove("panning");
    if (!drag) return;
    if (drag.node) {
      drag.node.fx = drag.node.fy = null; G.target = 0; run();
      // A tap on a mark opens that agent's conversation.
      const c = !cancelled && !drag.moved && look(drag.node.id).conversation;
      if (c) post({ op: "open", conversation: c });
    }
    drag = null;
  };
  window.addEventListener("pointerup", (e) => end(e, false));
  window.addEventListener("pointercancel", (e) => end(e, true));
  graphEl.addEventListener("lostpointercapture", (e) => end(e, true));
  window.addEventListener("blur", () => {
    for (const id of [...pointers.keys()]) end({ pointerId: id }, true);
  });
  // Trackpad: two fingers pan, pinch zooms (Chrome and Firefox send it as ctrl + wheel, Safari as
  // gesture events). A mouse wheel (whole notches) and ⌘ + scroll zoom too.
  // Safari's pinch comes as gesture events (and sometimes ctrl + wheel as well): whichever arrives
  // drives the zoom, the other is ignored for a moment. The point under the pointer stays put.
  let gestureAt = 0, mouse: { x: number; y: number } | null = null;
  graphEl.addEventListener("mousemove", (e) => { const r = graphEl.getBoundingClientRect(); mouse = { x: e.clientX - r.left, y: e.clientY - r.top }; });
  const here = () => mouse || { x: graphEl.clientWidth / 2, y: graphEl.clientHeight / 2 };
  graphEl.addEventListener("wheel", (e) => {
    if ((e.target as Element).closest("#gcard")) return;
    e.preventDefault();
    const r = graphEl.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    mouse = { x: px, y: py };
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? graphEl.clientHeight : 1;
    const dx = e.deltaX * unit, dy = e.deltaY * unit;
    const we = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
    const notch = e.deltaMode !== 0 || (we.wheelDeltaY && we.wheelDeltaX === 0 && Math.abs(we.wheelDeltaY) % 120 === 0 && Math.abs(dy) >= 40);
    if (e.ctrlKey) { if (performance.now() - gestureAt > 150) zoomAt(px, py, Math.exp(-dy * 0.015)); }
    else if (e.metaKey || notch) zoomAt(px, py, Math.exp(-dy * 0.0025));
    else { G.view.x -= dx; G.view.y -= dy; G.follow = null; pan(); }
  }, { passive: false });
  type GestureEv = Event & { scale?: number };
  const gStart = (e: Event) => { e.preventDefault(); gesture = { view: { ...G.view }, at: here() }; };
  const gChange = (e: GestureEv) => {
    e.preventDefault();
    if (!gesture) gStart(e);
    if (typeof e.scale !== "number" || !isFinite(e.scale) || e.scale <= 0) return;
    gestureAt = performance.now();
    G.view = zoomView(gesture!.view, gesture!.at.x, gesture!.at.y, e.scale); G.follow = null; draw();
  };
  const gEnd = (e: Event) => { e.preventDefault(); gesture = null; };
  for (const t of [graphEl, document] as EventTarget[]) {
    const inGraph = (e: Event) => t === graphEl || graphEl.contains(e.target as Node | null);
    t.addEventListener("gesturestart", (e) => (inGraph(e) ? gStart(e) : e.preventDefault()));
    t.addEventListener("gesturechange", (e) => (inGraph(e) ? (e.stopPropagation(), gChange(e)) : e.preventDefault()));
    t.addEventListener("gestureend", (e) => (t === graphEl ? gEnd(e) : e.preventDefault()));
  }
  graphEl.addEventListener("dblclick", (e) => {
    if ((e.target as Element).closest(CONTROLS)) return;
    const r = graphEl.getBoundingClientRect();
    glideTo(zoomView(G.view, e.clientX - r.left, e.clientY - r.top, 1.8));
  });
  // A new size fits the graph again unless it was moved by hand (the app's first layout often comes
  // after the page drew: the graph had been fitted to a card of another size).
  for (const ev of ["pointerdown", "wheel", "gesturestart"]) graphEl.addEventListener(ev, (e) => {
    if (!(e.target as Element).closest(CONTROLS)) G.touched = true;
  }, { capture: true, passive: true });
  let lastGraphSize = "";
  new ResizeObserver(() => {
    const size = `${graphEl.clientWidth}x${graphEl.clientHeight}`;
    if (size === lastGraphSize) return;
    lastGraphSize = size;
    if (G.touched || !G.fitted) draw(); else fit();
  }).observe(graphEl);
}
