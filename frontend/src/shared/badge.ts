// Agents' and conversations' badges: bare jewel-colored vector glyphs with a subtle translucent
// interior tint, no face and no opaque pastel disc (except Channels graph nodes with `disc: true`).
// Same tables (`badge-data.js`, made by app/scripts/badge_tables.js) and drawing as `Badge` in
// Marks.swift. The glyph stays still; an agent at work has a short arc running round the rim while
// tightening glyph scale (`0.68` / `0.72`) so all 63 glyphs clear the arc, one waiting on the user
// an orange dot, and an unread reply a blue dot.
//
// Badges are HTML strings, because they also go inside rendered Markdown (an @id's chip). Each one's
// corner is updated in place across the page when its agent's state changes (setMembers).

export interface Look {
  shape?: string;
  color?: string;
  hollow?: boolean;
  // Whose badge it is: its conversation, else its board id, else its name.
  conversation?: string;
  id?: string;
  name?: string;
}

export interface Member extends Look {
  state?: string;
  pose?: string;
  unread?: boolean;
}

interface Swatch { name?: string; tint: string; fill: string; ink: string }
interface BadgeData {
  palette: Swatch[];
  glyphs: Record<string, { label?: string; fill: string; stroke: string }>;
  groups: Record<string, string[]>;
}

const data: BadgeData = {
  palette: window.BADGE_DATA?.palette || [],
  glyphs: window.BADGE_DATA?.glyphs || {},
  groups: window.BADGE_DATA?.groups || {},
};
const PAL = data.palette;
const FALLBACK = "asterisk";
const r2 = (v: number) => Math.round(v * 100) / 100;

const rgb = (hex: string): number[] => {
  const v = parseInt(String(hex || "").replace(/^#/, ""), 16);
  return Number.isFinite(v) ? [(v >> 16) & 255, (v >> 8) & 255, v & 255] : [69, 80, 94];
};
const mix = (a: string, b: string, t: number) => {
  const A = rgb(a), B = rgb(b);
  return "#" + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, "0")).join("");
};
function hueSat(hex: string): [number, number] {
  const [r, g, b] = rgb(hex).map((v) => v / 255), mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (!d) return [0, 0];
  const h = mx === r ? (g - b) / d : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, d / mx];
}
const hueGap = (a: number, b: number) => { const d = Math.abs(a - b); return Math.min(d, 360 - d); };

/** The swatch of a stored color: the one whose ink it is, else the nearest in hue (colors picked
 *  before the badges, or a hex set by hand), gray ones slate. The same as `Badge.swatch`. */
const swatches = new Map<string, Swatch>();
export function swatch(hex: string): Swatch {
  const up = String(hex || "").toUpperCase();
  let s = swatches.get(up);
  if (s) return s;
  const slate = PAL[PAL.length - 1] || { tint: "#E3E6EB", fill: "#B6BEC9", ink: "#45505E" };
  s = PAL.find((p) => p.ink === up);
  if (!s) {
    const [h, sat] = hueSat(up);
    s = sat < 0.18 ? slate : PAL.slice(0, -1).reduce<Swatch | null>((best, p) =>
      !best || hueGap(hueSat(p.ink)[0], h) < hueGap(hueSat(best.ink)[0], h) ? p : best, null) || slate;
  }
  swatches.set(up, s);
  return s;
}

const JEWEL: Record<string, [string, string]> = {
  rose:   ["#D92B50", "#FF6482"],
  peach:  ["#D45B12", "#FF8C34"],
  amber:  ["#B87A00", "#FFC300"],
  olive:  ["#5B8514", "#9CD130"],
  green:  ["#1D8A38", "#31EB5F"],
  teal:   ["#0D7F9C", "#30BBE3"],
  sky:    ["#007AFF", "#42ADFF"],
  indigo: ["#4C42C9", "#978DFF"],
  violet: ["#7F3FBF", "#C88BFF"],
  slate:  ["#5A6370", "#9AA4B0"],
};
const rgba = (hex: string, a: number) => {
  const [r, g, b] = rgb(hex);
  return `rgba(${r},${g},${b},${a})`;
};

/** A swatch's jewel rendering colors for both appearances (`light-dark`): crisp jewel stroke,
 *  subtle translucent interior fill, and legacy `tint` backdrop (used only for Channels graph nodes). */
function colors(hex: string) {
  const s = swatch(hex);
  const [light, dark] = (s.name && JEWEL[s.name]) || [s.ink, s.fill];
  const ld = (l: string, d: string) => `light-dark(${l},${d})`;
  return {
    tint: ld(s.tint, mix(s.ink, "#1C1C1E", 0.55)),
    fill: ld(rgba(light, 0.16), rgba(dark, 0.22)),
    ink: ld(light, dark),
  };
}

type State = "working" | "working-unread" | "asking" | "unread" | "still";

/** asking (orange dot) > working (rim arc, + blue dot if unread) > unread (blue dot) > still. */
function stateOf(member: Member): State {
  if (member.state === "asking") return "asking";
  if (member.state === "working") return member.unread ? "working-unread" : "working";
  if (member.unread) return "unread";
  return "still";
}

// What a badge's corner shows belongs to the agent itself: its conversation, else its board id.
// Two agents with the same glyph and color must never show each other's state. Only a badge with no
// identity (a design page) falls back to its look. A hollow badge (a subagent) carries no corner.
const keyOf = (look: Look) => `${look.shape}/${look.color}`;
const idOf = (look: Look) => look.conversation || look.id || look.name || "";
const stateKeyOf = (look: Look) => (look.hollow ? `${keyOf(look)}/h` : idOf(look) ? `@${idOf(look)}` : keyOf(look));
const live = new Map<string, State>();

function glyphMetrics(size: number, hollow: boolean, disc: boolean, working: boolean) {
  const small = size <= 20;
  const gs = hollow
    ? (small ? 0.80 : 0.74)
    : disc
      ? (small ? 0.82 : 0.74)
      : working
        ? (small ? 0.68 : 0.72)
        : (small ? 0.88 : 0.84);
  const baseStroke = working ? (small ? 1.7 : 1.55) : (small ? 1.85 : size <= 26 ? 1.7 : 1.55);
  return { gs, sw: r2(baseStroke / gs) };
}

/** The bare jewel glyph (or disc-backed graph node when `disc` is true), on a 24 grid. */
function body(look: Required<Pick<Look, "shape" | "color" | "hollow">>, size: number, disc: boolean, working: boolean): string {
  const c = colors(look.color);
  const g = data.glyphs[look.shape] || data.glyphs[FALLBACK];
  const { gs, sw } = glyphMetrics(size, look.hollow, disc, working);
  let out = look.hollow
    ? `<circle cx="12" cy="12" r="11.3" fill="none" style="stroke:${c.ink};stroke-opacity:0.55" stroke-width="1.1" stroke-dasharray="2.2 1.6"/>`
    : (disc ? `<circle class="badge-bg" cx="12" cy="12" r="12" style="fill:${c.tint}"/>` : "");
  if (!g) return out;
  out += `<g class="badge-glyph" transform="translate(12 12) scale(${gs}) translate(-12 -12)">` +
    (look.hollow ? "" : `<path d="${g.fill}" style="fill:${c.fill}"/>`) +
    `<path class="badge-stroke" d="${g.stroke}" fill="none" style="stroke:${c.ink}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</g>`;
  return out;
}

/** What the badge carries for its state: a short arc running round its rim while the agent works
 *  (one even turn every 2.4 s while it breathes between 12% and 40% of the rim, centred on the
 *  turning point, every 1.8 s; both on the wall clock so every copy of one agent moves in step), an
 *  orange dot while waiting on the user, and a blue dot when unread. */
const TURN_MS = 2400, BREATH_MS = 1800;
function corner(key: string, size: number, ink: string): string {
  const st = live.get(key);
  if (!st || st === "still") return "";
  let out = "";
  if (st === "working" || st === "working-unread") {
    const w = r2(Math.max(1.3, size * (size <= 20 ? 2.0 : 1.55) / 24));
    out += `<svg class="badge-ring" width="100%" height="100%" viewBox="0 0 ${size} ${size}" overflow="visible" aria-hidden="true" style="animation-delay:-${Date.now() % TURN_MS}ms">` +
      `<circle cx="${size / 2}" cy="${size / 2}" r="${r2(size / 2 - w / 2)}" fill="none" style="stroke:${ink};animation-delay:-${Date.now() % BREATH_MS}ms" stroke-width="${w}" stroke-linecap="round" pathLength="100"/></svg>`;
  }
  if (st === "asking" || st === "unread" || st === "working-unread") {
    const d = r2(Math.max(size <= 18 ? 6.5 : 8, size * 0.32));
    const cls = st === "asking" ? "badge-ask" : "badge-unread";
    out += `<i class="${cls}" style="width:${d}px;height:${d}px;right:-6%;top:-6%"></i>`;
  }
  return out;
}

const attr = (v: unknown) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** `look`: {shape, color, hollow} and whose badge it is (conversation, id or name, as the app sent
 *  the member). `opts.badge: false`: no corner. `opts.disc: true`: keep circular backdrop (graph nodes). */
export function svg(look: Look, size: number, opts?: { badge?: boolean; disc?: boolean }): string {
  const l = { shape: look.shape || FALLBACK, color: look.color || "#45505E", hollow: !!look.hollow };
  const sk = stateKeyOf({ ...look, ...l });
  const ink = colors(l.color).ink;
  const st = live.get(sk);
  const showCorner = !l.hollow && (!opts || opts.badge !== false);
  const working = showCorner && (st === "working" || st === "working-unread");
  const cornerHtml = showCorner
    ? `<span class="badge-corner" data-bb="${attr(sk)}" data-size="${size}" data-ink="${attr(ink)}">${corner(sk, size, ink)}</span>`
    : "";
  return `<span class="badge-mark" style="width:${size}px;height:${size}px">` +
    `<svg class="badge" width="${size}" height="${size}" viewBox="0 0 24 24" overflow="visible" aria-hidden="true" data-bk="${attr(keyOf(l))}"${l.hollow ? ' data-hollow="1"' : ""}${opts?.disc ? ' data-disc="1"' : ""}>${body(l, size, !!opts?.disc, working)}</svg>` +
    `${cornerHtml}</span>`;
}

/** Every member the page knows, as the app sends them ({conversation | id | name, shape, color,
 *  state, pose, unread}): what each one's corner shows. One whose agent left the list rests. */
const RANK: Record<State, number> = { still: 1, unread: 2, asking: 3, working: 4, "working-unread": 5 };
export function setMembers(members: Member[] | null | undefined) {
  const batch = new Map<string, State>();
  for (const m of members || []) {
    if (!m || !m.shape || m.hollow) continue;
    const sk = stateKeyOf(m), st = stateOf(m), prev = batch.get(sk);
    if (prev && RANK[st] <= RANK[prev]) continue;
    batch.set(sk, st);
  }
  for (const [sk, st] of live) if (!batch.has(sk) && st !== "still") batch.set(sk, "still");
  const changed = new Set<string>();
  for (const [sk, st] of batch) {
    if ((live.get(sk) || "still") !== st) changed.add(sk);
    live.set(sk, st);
  }
  if (!changed.size) return;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(".badge-corner[data-bb]"))) {
    const bb = el.dataset.bb!;
    if (!changed.has(bb)) continue;
    const size = +el.dataset.size!;
    el.innerHTML = corner(bb, size, el.dataset.ink!);
    const svgEl = el.parentElement?.querySelector("svg.badge");
    const glyphEl = svgEl?.querySelector(".badge-glyph");
    if (svgEl && glyphEl) {
      const st = live.get(bb);
      const working = st === "working" || st === "working-unread";
      const { gs, sw } = glyphMetrics(size, svgEl.hasAttribute("data-hollow"), svgEl.hasAttribute("data-disc"), working);
      glyphEl.setAttribute("transform", `translate(12 12) scale(${gs}) translate(-12 -12)`);
      glyphEl.querySelector(".badge-stroke")?.setAttribute("stroke-width", String(sw));
    }
  }
}

export function reset() { live.clear(); }

export const Badge = { svg, setMembers, reset, swatch, palette: PAL, groups: data.groups, glyphs: data.glyphs };
