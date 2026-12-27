// What the Channels page shows: the channels over the days in view, their posts, the agents' pin
// groups and looks, and the graph settings the user keeps (localStorage "channels.graph").
import type { ChannelsView } from "@agentix/protocol";
import type { Badge as BadgeApi } from "../shared/badge";
const Badge: typeof BadgeApi = window.Badge;
import { esc, pad } from "../shared/html";
import { call, get, post } from "../shared/page-bridge";

export interface Post {
  seq: number;
  ts: number;
  channel: string;
  sender: string;
  to?: string[];
  title?: string;
  text?: string;
  cite?: string;
}
export interface Channel { name: string; posts?: number; recent?: number; last: number; agents?: string[] }
export interface Link { a: string; b: string; n: number; last?: number; channels?: string[] }
export interface Active { name: string; posts: number; last?: number }
export interface AgentLook { name: string; color: string; shape?: string; hollow?: boolean; known: boolean; conversation?: string }

export const POSTS = 300;
export const RANGES = [
  { hours: 24, short: "24h", label: "Last 24 Hours" },
  { hours: 72, short: "3d", label: "Last 3 Days" },
  { hours: 168, short: "7d", label: "Last 7 Days" },
  { hours: 720, short: "30d", label: "Last 30 Days" },
];
const DEFAULT_HOURS = 72;
export const rangeOf = (h: number) => RANGES.find((r) => r.hours === h) || RANGES[1];

export const S = {
  platform: "ios",
  channel: null as string | null,
  channels: [] as Channel[],
  links: [] as Link[],
  active: [] as Active[],
  posts: [] as Post[],
  bySeq: new Map<number, Post>(),
  agents: new Map<string, { pin: string }>(),
  looks: new Map<string, AgentLook>(),
  looksVer: 0,
  anchor: null as number | null,
  now: 0,
  since: 0,
  // The posts panel: the row now current, the posts in view last synced (a key), and when the
  // diagram last moved the list.
  curEl: null as HTMLElement | null,
  focusKey: null as string | null,
  listSyncAt: 0,
  seqSettle: 0,
  litMsgs: null as number[] | null,
  // While the first load runs, or what it failed with.
  loading: true,
  error: "",
};

// ---- Settings ---------------------------------------------------------------------------------
export interface Config { level: "top" | "cross" | "all"; silent: boolean; person: boolean; repel: number; link: number; size: number; hours: number }
let savedC: Partial<Config> = {};
try { savedC = JSON.parse(localStorage.getItem("channels.graph") || "{}"); } catch (_) { /* defaults */ }
export const C: Config = Object.assign({ level: "all", silent: true, person: false, repel: 260, link: 46, size: 1, hours: DEFAULT_HOURS }, savedC);
if (!RANGES.some((r) => r.hours === C.hours)) C.hours = DEFAULT_HOURS;
export const saveC = () => localStorage.setItem("channels.graph", JSON.stringify(C));
export const personParam = () => (C.person ? "&person=1" : "");

// ---- Marks: names and marks come from the app, a batch at a time ------------------------------
export async function ensureLooks(ids: string[]) {
  const missing = [...new Set(ids)].filter((id) => id && !S.looks.has(id));
  if (!missing.length) return;
  try {
    const got = await call<Record<string, AgentLook>>({ op: "looks", ids: missing });
    for (const [id, l] of Object.entries(got || {})) S.looks.set(id, l);
  } catch (_) { /* drawn grey below */ }
  for (const id of missing) if (!S.looks.has(id)) S.looks.set(id, { name: id, color: "#45505E", known: false });
  S.looksVer += 1;
}
export const look = (id: string): AgentLook => S.looks.get(id) || { name: id, color: "#45505E", known: false };
const mentionsIn = (text: string) => [...String(text || "").matchAll(/(^|[^\w@./~-])@([a-z0-9][\w.-]*[a-z0-9]|[a-z0-9])/gi)].map((m) => m[2]);
export const idsOf = (posts: Post[]) => posts.flatMap((p) => [p.sender, ...(p.to || []), ...mentionsIn(`${p.title} ${p.text}`)]);
export const nameOf = (id: string) => look(id).name || id;
export const mark = (id: string, size: number, disc = false) => { const l = look(id); return Badge.svg({ shape: l.shape, color: l.color, hollow: l.hollow }, size, { badge: false, disc }); };
export const chip = (id: string, size = 14) => `<span class="member-ref"><span class="member-ref-icon">${mark(id, size)}</span><span class="member-ref-name">${esc(nameOf(id))}</span></span>`;
export const recips = (p: Post) => [...new Set((p.to || []).filter((t) => t && t !== p.sender))];
// The ids the page asks the app to name: the graph's agents and links, and the posts' (when new).
export const graphIds = () => [...S.active.map((a) => a.name), ...S.links.flatMap((l) => [l.a, l.b])];

// ---- Folding ----------------------------------------------------------------------------------
// In the flat agent model, agents have at most one-level pin grouping (`pin` = "none" | "toplevel"
// | "<host>"). Nested pinned agents that only talk within their host's group can optionally fold
// into their pin host (`top` / `cross`), or every agent can be drawn flat (`all`).
let FOLD = new Map<string, string>();
export const windowPosts = () => (S.since > 0 ? S.posts.filter((p) => p.ts >= S.since) : S.posts);
export const fold = (id: string) => FOLD.get(id) || id;
export const snd = (p: Post) => fold(p.sender);
export const rcv = (p: Post) => { const s = snd(p); return [...new Set(recips(p).map(fold))].filter((t) => t !== s); };
export function computeFold() {
  const hostOf = (id: string) => {
    const pin = S.agents.get(id)?.pin || "none";
    return pin && pin !== "none" && pin !== "toplevel" && pin !== id ? pin : null;
  };
  const root = (id: string) => hostOf(id) || id;
  const partners = new Map<string, Set<string>>();
  const meet = (a: string, b: string) => {
    if (!a || !b || a === b) return;
    (partners.get(a) || partners.set(a, new Set()).get(a)!).add(b);
    (partners.get(b) || partners.set(b, new Set()).get(b)!).add(a);
  };
  for (const l of S.links) meet(l.a, l.b);
  for (const p of windowPosts()) for (const t of recips(p)) meet(p.sender, t);
  const ids = new Set([
    ...partners.keys(),
    ...S.active.map((a) => a.name),
    ...S.channels.flatMap((c) => c.agents || []),
    ...S.posts.flatMap((p) => [p.sender, ...recips(p)]),
  ]);
  const shown = (id: string) => !hostOf(id) || C.level === "all" || (C.level === "cross" && [...(partners.get(id) || [])].some((o) => root(o) !== root(id)));
  FOLD = new Map();
  for (const id of ids) {
    if (shown(id)) continue;
    const up = hostOf(id);
    if (up) FOLD.set(id, up);
  }
}

// ---- Channel list -----------------------------------------------------------------------------
// Channels by size (the user, 16:16) over the days shown: the most posts in them first. A channel
// quiet all that time is not listed (16:34: an old busy channel ranked third with nothing new).
export const recentOf = (c: Channel) => c.recent ?? 0;
const bySize = (list: Channel[] | undefined) => (list || []).filter((c) => c.name && recentOf(c) > 0).sort((a, b) => recentOf(b) - recentOf(a) || b.last - a.last || a.name.localeCompare(b.name));

// ---- Data -------------------------------------------------------------------------------------
// The channels for the days in view; false when the range or Show Me changed while it loaded.
export async function loadChannels(): Promise<boolean> {
  const hours = C.hours;
  const person = C.person;
  const d = await get<ChannelsView>(`/api/channels?hours=${hours}${person ? "&person=1" : ""}`);
  if (hours !== C.hours || person !== C.person) return false;
  S.now = Number(d.now) || 0;
  S.since = S.now > 0 ? S.now - hours * 3600000 : 0;
  S.channels = bySize(d.channels);
  S.links = d.links || [];
  S.active = d.active || [];
  // A channel that is gone falls back to all of them, never to whichever channel happens to be first.
  if (S.channel && !S.channels.some((c) => c.name === S.channel)) S.channel = null;
  announce();
  return true;
}
export async function loadAll() {
  // Pin host grouping for optional folding (`computeFold`).
  S.agents = new Map(((await get<{ name: string; pin?: string }[]>("/api/agents")) || []).map((a) => [a.name, { pin: a.pin || "none" }]));
  await loadChannels();
  await loadPosts();
  await ensureLooks([...graphIds(), ...idsOf(S.posts)]);
}
export async function loadPosts() {
  S.posts = (await get<Post[]>(`/api/posts?channel=${encodeURIComponent(S.channel || "")}&limit=${POSTS}${personParam()}`)) || [];
}
// The native channel menu (iPhone) gets the list and the pick ("" is All Channels).
export const announce = () => post({ op: "channels", selected: S.channel || "", list: S.channels.map((c) => ({ name: c.name, posts: recentOf(c), last: c.last })) });
export const indexPosts = () => { S.bySeq = new Map(S.posts.map((p) => [p.seq, p])); };

// ---- Time -------------------------------------------------------------------------------------
export const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
export function dayLabel(d: Date) {
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const n = Math.round((day(new Date()) - day(d)) / 86400000);
  if (n === 0) return "Today";
  if (n === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
