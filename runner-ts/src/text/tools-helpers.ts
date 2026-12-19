// Python-compatible text & formatting helpers shared by text/tools.ts and overlay row formatters.

import { clip, num, quote, squash } from "./phrases";

export const ACT_MAX = 40;
/** The app ellipsizes to the width it has; this only bounds the payload. */
export const DETAIL_MAX = 200;
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** The action twice: [while running, once done]. Both are the same plain form. */
export type Act = [string, string];
export type Row = { icon: string; act: Act; detail: string };
export type Hit = [icon: string, act: Act, detail: string];
export type Args = Record<string, unknown>;

// ---- Python semantics ---------------------------------------------------------------------------------------------

export const isDict = (v: unknown): v is Args => v !== null && typeof v === "object" && !Array.isArray(v);
export const hasOwn = (o: object | undefined, k: string) => !!o && Object.prototype.hasOwnProperty.call(o, k);

/** Python truthiness: None, False, 0, "", [] and {} are false. */
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

/** Python's `a or b or c`. */
export function or(...vs: unknown[]): unknown {
  for (let i = 0; i < vs.length - 1; i++) if (truthy(vs[i])) return vs[i];
  return vs[vs.length - 1];
}

/** `v in (None, "", [], {})`: what J() and s() leave out (0 and False stay). */
export const nothing = (v: unknown) =>
  v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length) || (isDict(v) && !Object.keys(v).length);

function reprStr(s: string): string {
  const qc = s.includes("'") && !s.includes('"') ? '"' : "'";
  const body = s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return qc + (qc === "'" ? body.replace(/'/g, "\\'") : body) + qc;
}
function pyRepr(v: unknown): string {
  if (typeof v === "string") return reprStr(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (isDict(v)) return `{${Object.entries(v).map(([k, x]) => `${reprStr(k)}: ${pyRepr(x)}`).join(", ")}}`;
  return pyStr(v);
}

/** Python's `str(v)` for JSON values. */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return String(v);
  return pyRepr(v);
}

/** `str(v or "")`. */
export const str0 = (v: unknown) => pyStr(or(v, ""));

/** Length in code points, as Python's len(). */
export function cpLen(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** The first `n` code points, as Python's s[:n]. */
export function cpHead(s: string, n: number): string {
  if (n <= 0) return "";
  let i = 0;
  for (let c = 0; i < s.length && c < n; c++) i += (s.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
  return s.slice(0, i);
}

/** Python's s.split(sep, max): at most `max` splits, the rest stays in the last part. */
export function splitMax(s: string, sep: string, max: number): string[] {
  const out: string[] = [];
  let start = 0;
  while (out.length < max) {
    const k = s.indexOf(sep, start);
    if (k < 0) break;
    out.push(s.slice(start, k));
    start = k + sep.length;
  }
  out.push(s.slice(start));
  return out;
}
export const countOf = (s: string, sep: string) => s.split(sep).length - 1;

/** What a Python `for x in v` walks: a list's items, a string's characters, a dict's keys. */
export const pyIter = (v: unknown): unknown[] =>
  Array.isArray(v) ? v : typeof v === "string" ? Array.from(v) : isDict(v) ? Object.keys(v) : [];

// ---- helpers ------------------------------------------------------------------------------------------------------

export function cap(t: string): string {
  const first = cpHead(t, 1);
  return first.toUpperCase() + t.slice(first.length);
}

/** ("read", "chat") -> ["Read chat", "Read chat"]: the plain form, twice (see the module doc). */
export function A(verb: string, rest: unknown = ""): Act {
  const t = cap([verb, rest].filter(truthy).map(pyStr).join(" "));
  return [t, t];
}

export const same = (t: string): Act => [t, t];

/** The non-empty parts, joined with commas. */
export const J = (...parts: unknown[]) => parts.filter((p) => !nothing(p)).map(pyStr).join(", ");

export const q = (v: unknown, n = 40) => (v === null || v === undefined || v === "" ? "" : quote(pyStr(v), n));

/** A short scalar as text ("" for nothing, lists joined). */
export function s(v: unknown, n = 40): string {
  if (nothing(v)) return "";
  if (Array.isArray(v)) v = v.filter((x) => x !== null && x !== undefined && x !== "").map(pyStr).join(", ");
  return clip(pyStr(v), n);
}

/** "2026-11-25" or an ISO time -> "Nov 25"; words like "today" stay as written. */
export function day(v: unknown): string {
  const t = str0(v).trim();
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2}))?/.exec(t);
  if (!m) return t;
  const mo = parseInt(m[2], 10);
  // Python indexes MONTHS[mo - 1]: month 00 wraps to Dec, 13 and up raise.
  if (mo > 12) throw new RangeError(`no month ${m[2]}`);
  let out = `${MONTHS[(mo + 11) % 12]} ${parseInt(m[3], 10)}`;
  const hm = `${m[4]}:${m[5]}`;
  if (m[4] && hm !== "00:00" && hm !== "23:59") out += ` ${hm}`;
  return out;
}

/** A date range for a row ("Nov 25 – Nov 28", "from Nov 25", "last 7d", "until Dec 1"). */
export function dateSpan(start: unknown, end: unknown = null): string {
  const a = day(start), b = day(end);
  if (a && b) return a === b ? a : `${a} – ${b}`;
  // A relative start ("7d", "2h") is a window back from now.
  if (a) return /^\p{Nd}+[mhdw]$/u.test(a) ? "last " + a : "from " + a;
  if (b) return "until " + b;
  return "";
}

export function last(n: unknown, what: string): string {
  const k = num(n);
  return k ? `last ${k} ${what}` : "";
}

export function count(v: unknown, what: string): string {
  const n = Array.isArray(v) ? v.length : num(v);
  if (!n) return "";
  return `${n} ${what}${n === 1 ? "" : "s"}`;
}

export function host(url: unknown): string {
  let u = str0(url).replace(/^[a-z]+:\/\//, "");
  u = u.split("?")[0].split("#")[0].replace(/\/+$/, "");
  return cpLen(u) <= 48 ? u : u.split("/")[0];
}

export function fname(path: unknown): string {
  const p = str0(path).replace(/\/+$/, "");
  return p.slice(p.lastIndexOf("/") + 1);
}

/** A command line on one row. */
export const cmd = (text: unknown, n = 60) => clip(squash(str0(text)), n);

export const at = (node: unknown) => (truthy(node) ? " on " + pyStr(node) : "");

const AGENT_ID = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/;

/** A board member as "@id"; display names with spaces or CJK stay plain text. */
export function member(name: unknown): string {
  const n = str0(name).trim();
  if (!n) return "";
  const raw = n.startsWith("@") ? n.slice(1) : n;
  return AGENT_ID.test(raw) ? "@" + raw : n;
}

/** What an overlay's row formatter gets besides the arguments: the helpers the built-in rows are made of. */
export const rowHelpers = { A, same, cap, J, q, s, day, span: dateSpan, last, count, host, fname, cmd, at, member, clip, quote };
export type RowHelpers = typeof rowHelpers;
