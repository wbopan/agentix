// Time, numbers and the Wiki's days.

export const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
export const daysAgo = (d: Date) => Math.round((startOfDay(new Date()) - startOfDay(d)) / 86400000);
export const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const md = (d: Date) => `${MON[d.getMonth()]} ${d.getDate()}`;
export const toDate = (v: number | string) => (typeof v === "number" ? new Date(v * 1000) : new Date(v));
export function short(v: number | string | null | undefined) {   // "14:02", "Yesterday", "Nov 26"
  if (v == null) return "";
  const d = toDate(v), n = daysAgo(d);
  return n === 0 ? hm(d) : n === 1 ? "Yesterday" : md(d);
}
export const kfmt = (n: number | null | undefined) => (n == null ? "" : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(n));
export const secs = (s: number | null | undefined) => (s == null ? "" : s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`);
export const tokensOf = (bytes: number) => Math.round(bytes / 4);
export const utf8 = (s: string | null | undefined) => new TextEncoder().encode(s || "").length;
export const share = (x: number) => (x >= 0.995 ? "100%" : x > 0 && x < 0.01 ? "<1%" : `${Math.round(x * 100)}%`);

export function agoShort(tsSec: number | null | undefined) {
  if (!tsSec) return "Idle";
  const diff = Math.max(0, Math.round(Date.now() / 1000 - tsSec));
  if (diff < 60) return "Just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}
export function durShort(s: number | null | undefined) {
  if (s == null) return "";
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return r ? `${m}m ${r}s` : `${m}m`;
}
export function errorShort(e: string | null | undefined) {
  if (!e) return "Failed";
  const m = /HTTP (\d{3})/.exec(e) || /\b(\d{3})\b/.exec(e);
  if (m) return `HTTP ${m[1]}`;
  if (/timed? ?out/i.test(e)) return "Timed out";
  return e.length > 24 ? e.slice(0, 22) + "…" : e;
}

// ---- Days -------------------------------------------------------------------------------------
// The timeline counts Hong Kong days; an entry shows only the day it was added, never the hour.
const HK = 8 * 3600000;
export const WD = ["S", "M", "T", "W", "T", "F", "S"];
export const todayKey = () => new Date(Date.now() + HK).toISOString().slice(0, 10);
export const keyDate = (k: string) => new Date(k + "T12:00:00Z");
const addDays = (k: string, n: number) => new Date(keyDate(k).getTime() + n * 86400000).toISOString().slice(0, 10);
export function dayName(k: string) {
  const t = todayKey();
  if (k === t) return "Today";
  if (k === addDays(t, -1)) return "Yesterday";
  const d = keyDate(k);
  return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
export const rangeName = ([a, b]: [string, string]) => (a === b ? dayName(a) : `${dayName(a)} – ${dayName(b)}`);
