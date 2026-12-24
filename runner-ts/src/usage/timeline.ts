// 48-hour / 72-hour cost, activity, wake, context, call-dot timelines and per-call performance summaries.
// Extracted from usage/info.ts to keep modules cohesive and under 1,000 LOC.

import { type Item } from "../transcript/shape";
import { Cost } from "./cost";

const WAKE_PRIORITY: Record<string, number> = { user: 4, timer: 3, peer: 2, system: 1 };

export interface CallRecord {
  at?: number;
  model?: unknown;
  input?: number;
  cached?: number;
  cache_read?: number;
  output?: number;
  thinking?: number;
  ttft?: number | null;
  streaming?: number | null;
  _fallback?: string;
  _raw_in?: number;
  _cw5?: number;
  _cw1h?: number;
  _fast?: boolean;
  _ctx?: number | null;
  [k: string]: unknown;
}

const pct = (arr: number[], q: number) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] : null);
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function dedupEventTimestamps(timestamps: number[], startTs: number, endTs: number, minGap = 60): number[] {
  const valid = timestamps.filter((t) => Number.isFinite(t) && t >= startTs && t <= endTs).sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of valid) {
    if (!out.length || t - out[out.length - 1] >= minGap) out.push(round1(t));
  }
  return out;
}

export function coalesceIntervals(intervals: Array<[number, number]>, startTs: number, endTs: number): [Array<[number, number]>, number] {
  const raw: Array<[number, number]> = [];
  for (const pair of intervals) {
    if (!pair || pair.length < 2) continue;
    const [s, e] = [Number(pair[0]), Number(pair[1])];
    if (e < startTs || s > endTs) continue;
    raw.push([Math.max(startTs, s), Math.min(endTs, e)]);
  }
  raw.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of raw) {
    if (merged.length && s - merged[merged.length - 1][1] <= 90) {
      if (e > merged[merged.length - 1][1]) merged[merged.length - 1][1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  const workSec = merged.reduce((sum, [s, e]) => sum + Math.max(1, e - s), 0);
  return [merged.map(([s, e]) => [round1(s), round1(e)]), round1(workSec)];
}

function wakeKindOf(item: Item, agentId?: string | null): string | null {
  const k = item.kind;
  if (k === "user") return "user";
  if (k === "wake") return item.source === "timer" ? "timer" : "system";
  if (k === "inbox") {
    if (typeof item.cite === "string" && item.cite.trim()) return "user";
    const sender = String(item.sender || "").trim();
    if (item.source === "wake" || (agentId && sender === agentId)) return "timer";
    if (["", "agentix", "system", "swarmd"].includes(sender)) return "system";
    return "peer";
  }
  return null;
}

export function coalesceWakes(wakes: Array<{ ts: number; kind: string } | [number, string]>, startTs: number, endTs: number, gap = 90, limit = 240) {
  const raw: Array<[number, string]> = [];
  for (const w of wakes) {
    const ts = Array.isArray(w) ? Number(w[0]) : Number(w.ts);
    const kind = Array.isArray(w) ? w[1] : w.kind;
    if (Number.isFinite(ts) && kind in WAKE_PRIORITY && ts >= startTs && ts <= endTs) raw.push([ts, kind]);
  }
  raw.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, string]> = [];
  for (const [ft, kind] of raw) {
    if (merged.length && ft - merged[merged.length - 1][0] <= gap) {
      if (WAKE_PRIORITY[kind] > WAKE_PRIORITY[merged[merged.length - 1][1]]) merged[merged.length - 1][1] = kind;
    } else {
      merged.push([ft, kind]);
    }
  }
  const trimmed = merged.length > limit ? merged.slice(-limit) : merged;
  return trimmed.map(([t, k]) => ({ ts: round1(t), kind: k }));
}

export function contextSeries(callRecords: CallRecord[], startTs: number, endTs: number, maxPoints = 120): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (const rec of callRecords) {
    const at = rec.at;
    if (typeof at !== "number" || at < startTs || at > endTs) continue;
    const ctx =
      rec._ctx !== undefined && rec._ctx !== null
        ? Number(rec._ctx) || 0
        : (Number(rec.input) || 0) + (Number(rec.cached ?? rec.cache_read) || 0);
    if (ctx > 0) pts.push([at, ctx]);
  }
  if (!pts.length) return [];
  pts.sort((a, b) => a[0] - b[0]);
  if (pts.length <= maxPoints) return pts.map(([t, c]) => [round1(t), c]);
  const minDt = Math.max(1, endTs - startTs) / maxPoints;
  const peak = Math.max(...pts.map((p) => p[1]));
  const minDc = Math.max(20_000, Math.trunc(peak * 0.04));
  const out: Array<[number, number]> = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const [t, c] = pts[i];
    const [pt, pc] = out[out.length - 1];
    const [, nc] = pts[i + 1];
    const dropBefore = pc - c >= Math.max(30_000, Math.trunc(pc * 0.15));
    const dropAfter = c - nc >= Math.max(30_000, Math.trunc(c * 0.15));
    if (dropBefore || dropAfter || t - pt >= minDt || Math.abs(c - pc) >= minDc) out.push([t, c]);
  }
  out.push(pts[pts.length - 1]);
  return out.map(([t, c]) => [round1(t), c]);
}

function classifyCallDot(item: Item): string | null {
  const k = item.kind;
  if (k === "user" || k === "inbox" || k === "wake") {
    const cite = typeof item.cite === "string" ? item.cite.trim() : "";
    return k === "user" || cite ? "user" : "wake";
  }
  if (k === "agent" || k === "commentary") return "message";
  if (k === "thought") return "thought";
  if (k === "error") return "error";
  if (k === "tool") {
    const t = item.tool ?? {};
    if (t.status === "failed") return "error";
    const nm = String(t.name || "").toLowerCase();
    const ic = String(t.icon || "").toLowerCase();
    if (nm.includes("send_message") || nm === "user_message") return "message";
    if (["post", "read_board", "agentix", "spawn", "agents", "conversation", "no_reply", "subscribe"].some((tok) => nm.includes(tok))) return "board";
    if (ic === "terminal" || ic === "command" || ["command", "exec", "bash", "shell", "terminal"].some((tok) => nm.includes(tok))) return "shell";
    return "file";
  }
  return null;
}

function buildCallDots(items: Item[], startTs: number, endTs: number, binSec = 60, limit = 720) {
  const bins = new Map<string, [number, string, number]>();
  for (const it of items) {
    const ts = it.ts;
    if (typeof ts !== "number" || ts < startTs || ts > endTs) continue;
    const cat = classifyCallDot(it);
    if (!cat) continue;
    const slot = Math.floor(ts / binSec);
    const key = `${slot}:${cat}`;
    const prev = bins.get(key);
    if (prev) prev[2]++;
    else bins.set(key, [ts, cat, 1]);
  }
  let rows = [...bins.values()].sort((a, b) => a[0] - b[0]);
  if (rows.length > limit) {
    const priority = rows.filter((r) => r[1] !== "thought");
    const thoughts = rows.filter((r) => r[1] === "thought");
    rows = priority.length >= limit ? priority.slice(-limit) : [...priority, ...thoughts.slice(-(limit - priority.length))].sort((a, b) => a[0] - b[0]);
  }
  return rows.map(([ts, cat, n]) => ({ ts: round1(ts), cat, n }));
}

export const timeline72hStart = (endTs: number) => Math.floor(endTs / 3600) * 3600 - 71 * 3600;

export function cost48h(callRecords: CallRecord[], startTs: number, endTs: number, defaultFallback = "gemini-4-neon") {
  const span = Math.max(1, endTs - startTs);
  const bucketSec = span / 24;
  const buckets = new Array<number>(24).fill(0);
  const tokens = { input: 0, cached: 0, output: 0, thinking: 0 };
  const cost = new Cost(defaultFallback);
  for (const rec of callRecords) {
    const at = rec.at;
    if (typeof at !== "number" || at < startTs || at > endTs) continue;
    const fb = rec._fallback || defaultFallback;
    const prevFb = cost.fallback;
    cost.fallback = fb;
    const rawIn = Number(rec._raw_in ?? rec.input ?? 0) || 0;
    const cw5 = Number(rec._cw5) || 0;
    const cw1h = Number(rec._cw1h) || 0;
    const cRead = Number(rec.cached ?? rec.cache_read ?? 0) || 0;
    const cOut = Number(rec.output) || 0;
    const cThink = Number(rec.thinking) || 0;
    const before = cost.totalRaw();
    cost.add(rec.model, { input: rawIn, cacheWrite: cw5, cacheWrite1h: cw1h, cacheRead: cRead, output: cOut, fast: Boolean(rec._fast) });
    cost.fallback = prevFb;
    const delta = cost.totalRaw() - before;
    if (delta > 0) {
      const idx = Math.min(23, Math.max(0, Math.floor((at - startTs) / bucketSec)));
      buckets[idx] += delta;
    }
    tokens.input += Number(rec.input) || 0;
    tokens.cached += cRead;
    tokens.output += cOut;
    tokens.thinking += cThink;
  }
  const res = cost.result() ?? { total: 0, estimated: false, models: [], groups: [] };
  const denom = tokens.input + tokens.cached;
  return {
    start: round1(startTs),
    end: round1(endTs),
    total: res.total,
    estimated: res.estimated,
    calls: cost.calls,
    cacheHit: denom > 0 ? round4(tokens.cached / denom) : null,
    tokens,
    models: res.models,
    groups: res.groups,
    buckets: buckets.map(round6),
  };
}

export function activity48h(
  items: Item[],
  opts: { nowTs?: number; compactions?: number[]; agentId?: string | null; startTs?: number } = {},
) {
  const endTs = opts.nowTs ?? Date.now() / 1000;
  const startTs = opts.startTs ?? endTs - 48 * 3600;
  const raw: Array<[number, number]> = [];
  const rawWakes: Array<[number, string]> = [];
  let curStart: number | null = null;
  let curEnd: number | null = null;
  let curExtra = 0;

  const flush = () => {
    if (curStart === null) return;
    const t0 = curStart;
    const t1 = curEnd ?? t0;
    let estEnd = Math.max(t1, t0 + Math.max(8, Math.min(curExtra, 180)));
    if (estEnd - t0 > 600) estEnd = t0 + 180;
    if (estEnd >= startTs && t0 <= endTs) raw.push([Math.max(startTs, t0), Math.min(endTs, estEnd)]);
    curStart = curEnd = null;
    curExtra = 0;
  };

  for (const it of items) {
    const k = it.kind;
    const ts = typeof it.ts === "number" ? it.ts : 0;
    if (k === "user" || k === "inbox" || k === "wake") {
      flush();
      if (ts) {
        curStart = curEnd = ts;
        const wk = wakeKindOf(it, opts.agentId);
        if (wk) rawWakes.push([ts, wk]);
      }
      continue;
    }
    if (ts) {
      if (curStart === null) curStart = curEnd = ts;
      else {
        if (ts < curStart) curStart = ts;
        if (ts > (curEnd ?? ts)) curEnd = ts;
      }
    }
    if (k === "tool" && typeof it.tool?.secs === "number" && it.tool.secs > 0) curExtra += it.tool.secs;
  }
  flush();

  const [intervals, workSec] = coalesceIntervals(raw, startTs, endTs);
  return {
    start: round1(startTs),
    end: round1(endTs),
    workingSeconds: workSec,
    intervals,
    compactions: dedupEventTimestamps(opts.compactions ?? [], startTs, endTs),
    wakes: coalesceWakes(rawWakes, startTs, endTs),
  };
}

export interface ActivityWindow {
  end?: number;
  intervals?: Array<[number, number]>;
  compactions?: number[];
  wakes?: Array<{ ts: number; kind: string } | [number, string]>;
  callDots?: Array<{ ts: number; cat: string; n: number }>;
}

export function timeline72h(
  callRecords: CallRecord[],
  act72: ActivityWindow,
  nowTs?: number,
  defaultFallback = "gemini-4-neon",
  items?: Item[] | null,
) {
  const endTs = nowTs ?? Number(act72.end || Date.now() / 1000);
  const bucketStart = timeline72hStart(endTs);
  const fineStart = Math.floor(endTs / 900) * 900 - 287 * 900;
  const spend5mStart = Math.floor(endTs / 300) * 300 - 71 * 300;
  const spend1mStart = Math.floor(endTs / 60) * 60 - 59 * 60;
  const last24Start = endTs - 24 * 3600;
  const hourlySpend = new Array<number>(72).fill(0);
  const hourlyCalls = new Array<number>(72).fill(0);
  const spend15m = new Array<number>(288).fill(0);
  const calls15m = new Array<number>(288).fill(0);
  const spend5m = new Array<number>(72).fill(0);
  const calls5m = new Array<number>(72).fill(0);
  const spend1m = new Array<number>(60).fill(0);
  const calls1m = new Array<number>(60).fill(0);
  const cost72 = new Cost(defaultFallback);
  const cost24 = new Cost(defaultFallback);
  let in24 = 0, cached24 = 0;

  for (const rec of callRecords) {
    const at = rec.at;
    if (typeof at !== "number" || at < Math.min(bucketStart, fineStart) || at > endTs) continue;
    const fb = rec._fallback || defaultFallback;
    const rawIn = Number(rec._raw_in ?? rec.input ?? 0) || 0;
    const cw5 = Number(rec._cw5) || 0;
    const cw1h = Number(rec._cw1h) || 0;
    const cRead = Number(rec.cached ?? rec.cache_read ?? 0) || 0;
    const cOut = Number(rec.output) || 0;
    const isFast = Boolean(rec._fast);

    let delta = 0;
    if (at >= bucketStart) {
      const prevFb = cost72.fallback;
      cost72.fallback = fb;
      const before = cost72.totalRaw();
      cost72.add(rec.model, { input: rawIn, cacheWrite: cw5, cacheWrite1h: cw1h, cacheRead: cRead, output: cOut, fast: isFast });
      cost72.fallback = prevFb;
      delta = cost72.totalRaw() - before;
      const idx = Math.min(71, Math.max(0, Math.floor((at - bucketStart) / 3600)));
      if (delta > 0) hourlySpend[idx] += delta;
      hourlyCalls[idx]++;
    } else {
      const unit = new Cost(fb);
      unit.add(rec.model, { input: rawIn, cacheWrite: cw5, cacheWrite1h: cw1h, cacheRead: cRead, output: cOut, fast: isFast });
      delta = unit.totalRaw();
    }

    if (at >= fineStart) {
      const idx15 = Math.min(287, Math.max(0, Math.floor((at - fineStart) / 900)));
      if (delta > 0) spend15m[idx15] += delta;
      calls15m[idx15]++;
    }
    if (at >= spend5mStart) {
      const idx5 = Math.min(71, Math.max(0, Math.floor((at - spend5mStart) / 300)));
      if (delta > 0) spend5m[idx5] += delta;
      calls5m[idx5]++;
    }
    if (at >= spend1mStart) {
      const idx1 = Math.min(59, Math.max(0, Math.floor((at - spend1mStart) / 60)));
      if (delta > 0) spend1m[idx1] += delta;
      calls1m[idx1]++;
    }
    if (at >= last24Start) {
      const prevFb = cost24.fallback;
      cost24.fallback = fb;
      cost24.add(rec.model, { input: rawIn, cacheWrite: cw5, cacheWrite1h: cw1h, cacheRead: cRead, output: cOut, fast: isFast });
      cost24.fallback = prevFb;
      in24 += Number(rec.input) || 0;
      cached24 += cRead;
    }
  }

  const res72 = cost72.result() ?? { total: 0, estimated: false };
  const res24 = cost24.result() ?? { total: 0, estimated: false };
  const denom24 = in24 + cached24;
  const [intervals72, work72] = coalesceIntervals(act72.intervals ?? [], bucketStart, endTs);
  const [, work24] = coalesceIntervals(intervals72, last24Start, endTs);
  const dots = items ? buildCallDots(items, Math.min(bucketStart, fineStart), endTs) : act72.callDots ?? [];

  return {
    start: round1(bucketStart),
    end: round1(endTs),
    bucketSeconds: 3600,
    hourlySpend: hourlySpend.map(round6),
    hourlyCalls,
    fineStart: round1(fineStart),
    fineBucketSeconds: 900,
    spend15m: spend15m.map(round6),
    calls15m,
    spend5mStart: round1(spend5mStart),
    spend5m: spend5m.map(round6),
    calls5m,
    spend1mStart: round1(spend1mStart),
    spend1m: spend1m.map(round6),
    calls1m,
    callDots: dots,
    spend24h: res24.total,
    spend72h: res72.total,
    estimated: Boolean(res72.estimated || res24.estimated),
    cacheHit24h: denom24 > 0 ? round4(cached24 / denom24) : null,
    workingSeconds24h: work24,
    workingSeconds72h: work72,
    intervals: intervals72,
    compactions: dedupEventTimestamps(act72.compactions ?? [], bucketStart, endTs),
    wakes: coalesceWakes(act72.wakes ?? [], bucketStart, endTs, 90, 360),
    contextSeries: contextSeries(callRecords, bucketStart, endTs, 240),
  };
}

export function perfSummary(callRecords: CallRecord[]) {
  if (!callRecords.length) return null;
  const ttfts = callRecords.map((c) => c.ttft).filter((x): x is number => typeof x === "number" && x > 0).sort((a, b) => a - b);
  const decs = callRecords.filter((c) => typeof c.streaming === "number" && c.streaming >= 1 && c.output);
  const decRates = decs.map((c) => Math.round((c.output || 0) / (c.streaming as number))).sort((a, b) => a - b);
  const pfs = callRecords.filter((c) => typeof c.ttft === "number" && c.ttft > 0 && c.input);
  const n = callRecords.length;
  return {
    sampleCalls: n,
    ttftP50: ttfts.length ? round2(pct(ttfts, 0.5)!) : null,
    ttftAvg: ttfts.length ? round2(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
    ttftP95: ttfts.length ? round2(pct(ttfts, 0.95)!) : null,
    decode: decs.length ? Math.round(decs.reduce((s, c) => s + (c.output || 0), 0) / decs.reduce((s, c) => s + (c.streaming as number), 0)) : null,
    decodeP50: pct(decRates, 0.5),
    prefill: pfs.length ? Math.round(pfs.reduce((s, c) => s + (c.input || 0), 0) / pfs.reduce((s, c) => s + (c.ttft as number), 0)) : null,
    avgInput: Math.round(callRecords.reduce((s, c) => s + (c.input || 0) + (c.cached || 0), 0) / n),
    avgNew: Math.round(callRecords.reduce((s, c) => s + (c.input || 0), 0) / n),
    avgOutput: Math.round(callRecords.reduce((s, c) => s + (c.output || 0), 0) / n),
  };
}
