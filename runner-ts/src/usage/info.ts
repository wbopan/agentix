// Metered API-equivalent cost pricing, 72-hour synchronized telemetry timeline, 48-hour activity/cost,
// per-call latency/throughput summaries, context window breakdowns, and /v1/sessions/<id>/info.
// Port of runner/runner.py Cost, cost_48h, activity_48h, timeline_72h, claude_info, session_info, turn_stats.

import { readFileSync } from "node:fs";
import { QUIET_TOOLS } from "../engines/agy-steps";
import { CODEX_PRICE_NAMES, CODEX_PRICES, codexInfo } from "../engines/codex-rollout";
import { agyCallContextUsed, agyGeneratorMetadata, agyTrajectorySteps } from "../engines/sqlite";
import { type Session } from "../transcript/session";
import { STEP_TYPE_CHECKPOINT, type Item } from "../transcript/shape";

export const PRICES: Record<string, readonly [number, number, number, number, number]> = {
  "claude-opus-5-5": [4.0, 5.0, 8.0, 0.20, 20.0],
  "claude-opus-5": [5.0, 6.25, 10.0, 0.50, 25.0],
  "claude-sonnet-5-5": [2.0, 2.50, 4.0, 0.10, 10.0],
  "claude-haiku-5-5": [0.10, 0.125, 0.20, 0.01, 0.50],
  "claude-fable-5-2": [8.0, 10.0, 16.0, 0.20, 40.0],
  "gemini-4-neon": [3.0, 3.0, 3.0, 0.15, 15.0],
  "gemini-4-carbon": [4.0, 4.0, 4.0, 0.20, 20.0],
  "gemini-4-hydrogen": [1.5, 1.5, 1.5, 0.075, 7.5],
  "gemini-4-argon": [4.0, 4.0, 4.0, 0.20, 20.0],
  ...CODEX_PRICES,
};

const HAIKU_LONG: readonly [number, number, number, number, number] = [0.50, 0.625, 1.0, 0.05, 2.50];
const HAIKU_LONG_FROM = 100_000;
const FAST_FACTOR = 2.0;

const PRICE_ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
  "claude-sonnet": "claude-sonnet-5-5",
  "claude-opus": "claude-opus-5-5",
  "claude-haiku": "claude-haiku-5-5",
  "claude-fable": "claude-fable-5-2",
  "gemini-pro-orchestrator": "gemini-4-carbon",
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
  "gemini-pro-orchestrator-argon": "gemini-4-argon",
};

const PRICE_NAMES: Record<string, string> = {
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-opus-5": "Claude Opus 5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-haiku-5-5": "Claude Haiku 5.5",
  "claude-fable-5-2": "Claude Fable 5.2",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-4-argon": "Gemini 4 Argon",
  ...CODEX_PRICE_NAMES,
};

const COST_NAMES: Record<string, string> = {
  input: "New Input",
  cache_write: "Cache Write",
  cache_read: "Cache Read",
  output: "Output",
};

const CONTEXT_GROUPS: Record<string, string> = {
  TOKEN_TYPE_SYSTEM_PROMPT: "system",
  TOKEN_TYPE_TOOLS: "tools",
  TOKEN_TYPE_MCP_TOOLS: "tools",
  TOKEN_TYPE_SKILLS: "skills",
  TOKEN_TYPE_RULES: "rules",
};

const CONTEXT_NAMES: Record<string, string> = {
  system: "System Prompt",
  tools: "Tool Definitions",
  skills: "Skills",
  rules: "Rules",
  summary: "Summary",
  user: "Your Messages",
  thinking: "Thinking",
  replies: "Replies",
  results: "Tool Results",
  notices: "Notices",
  other: "Other",
};

const TIME_NAMES: Record<string, string> = {
  first_token: "First Token",
  thinking: "Thinking",
  output: "Writing",
  tools: "Tools",
  retries: "Retries",
  other: "Other",
};

const CONTEXT_MESSAGES: Record<string, string> = {
  USER_INPUT: "user",
  PLANNER_RESPONSE: "replies",
  GENERIC: "results",
  CHECKPOINT: "summary",
  SYSTEM_MESSAGE: "notices",
};

const WAKE_PRIORITY: Record<string, number> = { user: 4, timer: 3, peer: 2, system: 1 };
const IDLE_GAP = 300;

export function parseSeconds(text: unknown): number {
  const n = Number.parseFloat(String(text || "0").replace(/s$/, ""));
  return Number.isFinite(n) ? n : 0;
}

export function stampOf(text: unknown): number | null {
  if (typeof text !== "string" || !text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export function priceKey(model: unknown): string {
  let s = String(model || "").toLowerCase().replace(/\[1m\]/g, "");
  s = (s.split("/").pop() || "").split("@")[0];
  s = s.replace(/[^a-z0-9.]+/g, "-").replace(/\./g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  s = s.replace(/-(low|medium|high|xhigh|max)$/, "");
  return PRICE_ALIASES[s] ?? s;
}

export class Cost {
  fallback: string;
  byModel = new Map<string, { name: string; amount: number; estimated: boolean }>();
  byKind: Record<string, number> = { input: 0, cache_write: 0, cache_read: 0, output: 0 };
  estimated = false;
  calls = 0;

  constructor(fallback: string) {
    this.fallback = fallback;
  }

  add(
    model: unknown,
    opts: { input?: number; cacheWrite?: number; cacheWrite1h?: number; cacheRead?: number; output?: number; fast?: boolean } = {},
  ): void {
    const input = opts.input || 0;
    const cacheWrite = opts.cacheWrite || 0;
    const cacheWrite1h = opts.cacheWrite1h || 0;
    const cacheRead = opts.cacheRead || 0;
    const output = opts.output || 0;
    let key = priceKey(model);
    const known = key in PRICES;
    const name = known ? PRICE_NAMES[key] ?? key : String(model || "").trim() || "Unknown model";
    if (!known) {
      this.estimated = true;
      key = this.fallback;
    }
    let rates = PRICES[key];
    if (key === "claude-haiku-5-5" && input + cacheWrite + cacheWrite1h + cacheRead > HAIKU_LONG_FROM) {
      rates = HAIKU_LONG;
    }
    if (opts.fast) {
      rates = [rates[0] * FAST_FACTOR, rates[1] * FAST_FACTOR, rates[2] * FAST_FACTOR, rates[3] * FAST_FACTOR, rates[4] * FAST_FACTOR];
    }
    const [rIn, r5m, r1h, rRead, rOut] = rates;
    const parts = {
      input: input * rIn,
      cache_write: cacheWrite * r5m + cacheWrite1h * r1h,
      cache_read: cacheRead * rRead,
      output: output * rOut,
    };
    const spent = (parts.input + parts.cache_write + parts.cache_read + parts.output) / 1_000_000;
    if (spent <= 0) return;
    this.calls++;
    const row = this.byModel.get(name) ?? { name, amount: 0, estimated: !known };
    row.amount += spent;
    this.byModel.set(name, row);
    for (const [k, v] of Object.entries(parts)) this.byKind[k] += v / 1_000_000;
  }

  totalRaw(): number {
    let s = 0;
    for (const m of this.byModel.values()) s += m.amount;
    return s;
  }

  result(): Record<string, any> | null {
    if (!this.calls) return null;
    const models = [...this.byModel.values()].sort((a, b) => b.amount - a.amount);
    const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
    return {
      total: round6(models.reduce((s, m) => s + m.amount, 0)),
      estimated: this.estimated,
      models: models.filter((m) => m.amount > 0).map((m) => ({ name: m.name, amount: round6(m.amount), estimated: m.estimated })),
      groups: Object.keys(COST_NAMES)
        .filter((k) => this.byKind[k] > 0)
        .map((k) => ({ key: k, name: COST_NAMES[k], amount: round6(this.byKind[k]) })),
    };
  }
}

export function callUnitCost(
  model: unknown,
  fallback: string,
  opts: { inp?: number; cacheWrite?: number; cacheWrite1h?: number; cacheRead?: number; out?: number; fast?: boolean } = {},
): number {
  const c = new Cost(fallback);
  c.add(model, {
    input: opts.inp,
    cacheWrite: opts.cacheWrite,
    cacheWrite1h: opts.cacheWrite1h,
    cacheRead: opts.cacheRead,
    output: opts.out,
    fast: opts.fast,
  });
  const res = c.result();
  return res ? Math.round(res.total * 1e5) / 1e5 : 0;
}

const pct = (arr: number[], q: number) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] : null);
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function dedupEventTimestamps(timestamps: number[], startTs: number, endTs: number, minGap = 60): number[] {
  const valid = timestamps.filter((t) => Number.isFinite(t) && t >= startTs && t <= endTs).sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of valid) {
    if (!out.length || t - out[out.length - 1] >= minGap) out.push(round1(t));
  }
  return out;
}

function coalesceIntervals(intervals: Array<[number, number]>, startTs: number, endTs: number): [Array<[number, number]>, number] {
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

function coalesceWakes(wakes: Array<{ ts: number; kind: string } | [number, string]>, startTs: number, endTs: number, gap = 90, limit = 240) {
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

function contextSeries(callRecords: Array<Record<string, any>>, startTs: number, endTs: number, maxPoints = 120): Array<[number, number]> {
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

export function cost48h(callRecords: Array<Record<string, any>>, startTs: number, endTs: number, defaultFallback = "gemini-4-neon") {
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

export function timeline72h(
  callRecords: Array<Record<string, any>>,
  act72: Record<string, any>,
  nowTs?: number,
  defaultFallback = "gemini-4-neon",
  items?: Item[] | null,
) {
  const endTs = nowTs ?? Number(act72.end || Date.now() / 1000);
  const bucketStart = timeline72hStart(endTs);
  const fineStart = Math.floor(endTs / 900) * 900 - 287 * 900;
  const spend5mStart = Math.floor(endTs / 300) * 300 - 71 * 300;
  const last24Start = endTs - 24 * 3600;
  const hourlySpend = new Array<number>(72).fill(0);
  const hourlyCalls = new Array<number>(72).fill(0);
  const spend15m = new Array<number>(288).fill(0);
  const calls15m = new Array<number>(288).fill(0);
  const spend5m = new Array<number>(72).fill(0);
  const calls5m = new Array<number>(72).fill(0);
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

export function perfSummary(callRecords: Array<Record<string, any>>) {
  if (!callRecords.length) return null;
  const ttfts = callRecords.map((c) => c.ttft).filter((x): x is number => typeof x === "number" && x > 0).sort((a, b) => a - b);
  const decs = callRecords.filter((c) => typeof c.streaming === "number" && c.streaming >= 1 && c.output);
  const decRates = decs.map((c) => Math.round(c.output / c.streaming)).sort((a, b) => a - b);
  const pfs = callRecords.filter((c) => typeof c.ttft === "number" && c.ttft > 0 && c.input);
  const n = callRecords.length;
  return {
    sampleCalls: n,
    ttftP50: ttfts.length ? round2(pct(ttfts, 0.5)!) : null,
    ttftAvg: ttfts.length ? round2(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
    ttftP95: ttfts.length ? round2(pct(ttfts, 0.95)!) : null,
    decode: decs.length ? Math.round(decs.reduce((s, c) => s + c.output, 0) / decs.reduce((s, c) => s + c.streaming, 0)) : null,
    decodeP50: pct(decRates, 0.5),
    prefill: pfs.length ? Math.round(pfs.reduce((s, c) => s + c.input, 0) / pfs.reduce((s, c) => s + c.ttft, 0)) : null,
    avgInput: Math.round(callRecords.reduce((s, c) => s + (c.input || 0) + (c.cached || 0), 0) / n),
    avgNew: Math.round(callRecords.reduce((s, c) => s + (c.input || 0), 0) / n),
    avgOutput: Math.round(callRecords.reduce((s, c) => s + (c.output || 0), 0) / n),
  };
}

function claudeWaits(name: unknown): boolean {
  const s = String(name || "");
  return s.split("__").pop() === "wait" || s === "ScheduleWakeup";
}

function claudeContext(lines: Array<Record<string, any>>, used: number) {
  let start = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i].isCompactSummary) start = i;
  const chars: Record<string, number> = { summary: 0, user: 0, thinking: 0, replies: 0, results: 0 };
  let base: number | null = null;
  const size = (b: Record<string, any>): number => {
    const t = b.type;
    if (t === "image") return 5000;
    if (t === "text") return String(b.text || "").length;
    if (t === "thinking") return String(b.thinking || "").length;
    if (t === "tool_use") return String(b.name || "").length + JSON.stringify(b.input ?? {}).length;
    if (t === "tool_result") {
      if (typeof b.content === "string") return b.content.length;
      if (Array.isArray(b.content)) return b.content.filter((x) => x && typeof x === "object").reduce((s, x) => s + size(x), 0);
    }
    return 0;
  };
  for (const e of lines.slice(start)) {
    if (e.isSidechain || (e.type !== "user" && e.type !== "assistant")) continue;
    const msg = e.message ?? {};
    if (e.type === "assistant" && base === null && msg.usage) {
      const u = msg.usage;
      const first = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
      const sumChars = Object.values(chars).reduce((a, b) => a + b, 0);
      base = Math.max(0, first - Math.floor(sumChars / 3));
    }
    const content = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content || "") }];
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      const key =
        e.type === "user"
          ? e.isCompactSummary ? "summary" : b.type === "tool_result" ? "results" : "user"
          : b.type === "thinking" ? "thinking" : "replies";
      chars[key] += size(b);
    }
  }
  if (base === null || used <= 0) return [];
  base = Math.min(base, used);
  const rest = used - base;
  const total = Object.values(chars).reduce((a, b) => a + b, 0);
  const groups = [{ key: "system", name: "System and Tools", tokens: base }];
  for (const [k, n] of Object.entries(chars)) {
    if (n && total) groups.push({ key: k, name: CONTEXT_NAMES[k], tokens: Math.round((rest * n) / total) });
  }
  return groups.filter((g) => g.tokens > 0);
}

export function claudeInfo(path: string, model?: string | null): { info: Record<string, any>; calls: Array<Record<string, any>> } {
  let lines: Array<Record<string, any>>;
  try {
    lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return { info: {}, calls: [] };
  }
  const calls = new Map<string, { usage: Record<string, any>; model: string; start: number | null; first: number | null; last: number | null }>();
  const order: string[] = [];
  const waits = new Set<string>();
  let prev: number | null = null;
  let prevKind: string | null = null;
  let runs = 0;
  const parts: Record<string, number> = { first_token: 0, output: 0, tools: 0 };
  const compactions: number[] = [];

  for (const e of lines) {
    if (!e.isSidechain && (e.isCompactSummary || (e.type === "system" && e.subtype === "compact_boundary"))) {
      const cts = stampOf(e.timestamp);
      if (cts) compactions.push(cts);
    }
    if (e.isSidechain || (e.type !== "user" && e.type !== "assistant")) continue;
    const ts = stampOf(e.timestamp);
    const msg = e.message ?? {};
    if (e.type === "assistant") {
      const mid = msg.id;
      if (!mid || !msg.usage) continue;
      let c = calls.get(mid);
      if (!c) {
        c = { usage: msg.usage, model: msg.model, start: prev, first: ts, last: ts };
        calls.set(mid, c);
        order.push(mid);
      } else {
        c.usage = msg.usage;
        c.last = ts || c.last;
      }
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (b && typeof b === "object" && b.type === "tool_use" && claudeWaits(b.name)) waits.add(String(b.id));
      }
      prev = ts || prev;
      prevKind = "assistant";
    } else {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const results = content.filter((b: any) => b && typeof b === "object" && b.type === "tool_result");
      const isResult = results.length > 0;
      const waited = isResult && results.every((b: any) => waits.has(String(b.tool_use_id)));
      if (isResult && !waited && prevKind === "assistant" && ts && prev && ts - prev >= 0 && ts - prev < 1800) {
        parts.tools += ts - prev;
      }
      if (!isResult) runs++;
      prev = ts || prev;
      prevKind = "user";
    }
  }
  if (!calls.size) return { info: {}, calls: [] };

  const total = { input: 0, cached: 0, output: 0, thinking: 0 };
  const cost = new Cost("claude-opus-5-5");
  const callRecords: Array<Record<string, any>> = [];
  for (const mid of order) {
    const c = calls.get(mid)!;
    const u = c.usage;
    const rawInp = Number(u.input_tokens) || 0;
    const ccInp = Number(u.cache_creation_input_tokens) || 0;
    const crInp = Number(u.cache_read_input_tokens) || 0;
    const outTok = Number(u.output_tokens) || 0;
    total.input += rawInp + ccInp;
    total.cached += crInp;
    total.output += outTok;
    const wrote = u.cache_creation ?? {};
    const write1h = Number(wrote.ephemeral_1h_input_tokens) || 0;
    const write5m = Object.keys(wrote).length ? Number(wrote.ephemeral_5m_input_tokens) || 0 : ccInp;
    const isFast = u.speed === "fast";
    cost.add(c.model, { input: rawInp, cacheWrite: write5m, cacheWrite1h: write1h, cacheRead: crInp, output: outTok, fast: isFast });
    let ttft: number | null = null;
    if (c.start && c.first && c.first - c.start >= 0 && c.first - c.start < 1800) {
      ttft = c.first - c.start;
      parts.first_token += ttft;
    }
    let stream: number | null = null;
    if (c.first && c.last) {
      const sDur = Math.max(0, c.last - c.first);
      parts.output += sDur;
      if (sDur > 0) stream = sDur;
    }
    callRecords.push({
      at: c.start || c.first,
      model: c.model,
      ttft: ttft ? round2(ttft) : null,
      streaming: stream ? round2(stream) : null,
      input: rawInp + ccInp,
      cached: crInp,
      output: outTok,
      thinking: 0,
      prefill: ttft && rawInp + ccInp ? Math.round((rawInp + ccInp) / ttft) : null,
      decode: stream && stream >= 1 && outTok ? Math.round(outTok / stream) : null,
      cost: callUnitCost(c.model, "claude-opus-5-5", { inp: rawInp, cacheWrite: write5m, cacheWrite1h: write1h, cacheRead: crInp, out: outTok, fast: isFast }),
      _fallback: "claude-opus-5-5",
      _raw_in: rawInp,
      _cw5: write5m,
      _cw1h: write1h,
      _fast: isFast,
    });
  }
  const last = calls.get(order[order.length - 1])!.usage;
  const used = (Number(last.input_tokens) || 0) + (Number(last.cache_creation_input_tokens) || 0) + (Number(last.cache_read_input_tokens) || 0);
  const window = (model || "").includes("[1m]") || used > 200_000 ? 1_000_000 : 200_000;
  const spent = parts.first_token + parts.output + parts.tools;
  const result: Record<string, any> = {
    calls: order.length,
    tokens: total,
    model_name: calls.get(order[order.length - 1])!.model,
    cost: cost.result(),
    perf: perfSummary(callRecords),
    context: { used, max: window, groups: claudeContext(lines, used) },
    time: {
      total: spent,
      runs,
      groups: Object.entries(parts)
        .filter(([, v]) => v >= 0.05)
        .map(([k, v]) => ({ key: k, name: TIME_NAMES[k], seconds: round1(v) })),
    },
  };
  if (compactions.length) result._compactions = compactions;
  return { info: result, calls: callRecords };
}

function calibrateContextParts(parts: Record<string, number>, used: number): Record<string, number> {
  const rawTotal = Object.values(parts).reduce((a, b) => a + b, 0);
  if (!rawTotal || used <= 0 || rawTotal === used) return parts;
  if (rawTotal > used * 1.25) {
    const mediaKeys = (["results", "user"] as const).filter((k) => (parts[k] || 0) > 0);
    if (mediaKeys.length) {
      const dom = mediaKeys.reduce((a, b) => (parts[a] >= parts[b] ? a : b));
      const nonDom = rawTotal - parts[dom];
      if (parts[dom] > rawTotal * 0.5 && nonDom < used * 0.9) {
        const out = { ...parts, [dom]: used - nonDom };
        return Object.fromEntries(Object.entries(out).filter(([, v]) => v > 0));
      }
    }
  }
  const keys = Object.keys(parts);
  const exact: Record<string, number> = {};
  const floored: Record<string, number> = {};
  let sumFloor = 0;
  for (const k of keys) {
    exact[k] = (parts[k] * used) / rawTotal;
    floored[k] = Math.floor(exact[k]);
    sumFloor += floored[k];
  }
  const rem = used - sumFloor;
  keys.sort((a, b) => exact[b] - floored[b] - (exact[a] - floored[a]) || parts[b] - parts[a]);
  for (let i = 0; i < rem && i < keys.length; i++) floored[keys[i]]++;
  return Object.fromEntries(Object.entries(floored).filter(([, v]) => v > 0));
}

export function contextParts(calls: Array<Record<string, any>>) {
  if (!calls.length) return { used: 0, max: 0, groups: [] };
  const lastModel = calls[calls.length - 1].chatModel ?? {};
  const win = lastModel.chatStartMetadata?.contextWindowMetadata ?? {};
  const thought = new Map<number, number>();
  for (const c of calls) {
    const u = c.chatModel?.usage ?? {};
    if (c.stepIndices?.length) thought.set(Number(c.stepIndices[0]), Number(u.thinkingOutputTokens) || 0);
  }
  let parts: Record<string, number> = {};
  const add = (k: string, n: number) => { if (n > 0) parts[k] = (parts[k] || 0) + n; };
  for (const g of win.tokenBreakdown?.groups ?? []) {
    const n = Number(g.numTokens) || 0;
    if (g.type !== "TOKEN_TYPE_CHAT_MESSAGES") {
      add(CONTEXT_GROUPS[g.type] ?? "other", n);
      continue;
    }
    let childSum = 0;
    for (const m of g.children ?? []) {
      let k = Number(m.numTokens) || 0;
      childSum += k;
      const name = String(m.name || "");
      const idxSep = name.indexOf(": ");
      const indexStr = idxSep >= 0 ? name.slice(0, idxSep) : "";
      const kind = idxSep >= 0 ? name.slice(idxSep + 2) : "";
      const key = CONTEXT_MESSAGES[kind] ?? "other";
      if (key === "replies" && /^\d+$/.test(indexStr)) {
        const t = Math.min(k, thought.get(Number(indexStr)) || 0);
        add("thinking", t);
        k -= t;
      }
      add(key, k);
    }
    add("other", n - childSum);
  }
  const used = agyCallContextUsed(lastModel);
  parts = calibrateContextParts(parts, used);
  return {
    used,
    max: Number(win.maxContextTokens) || 0,
    groups: Object.entries(CONTEXT_NAMES)
      .filter(([k]) => k in parts)
      .map(([k, name]) => ({ key: k, name, tokens: parts[k] })),
  };
}

export function timeParts(steps: Array<Record<string, any>>) {
  const runs = new Map<string, Array<[number, number, boolean]>>();
  const tools: Array<[number, number]> = [];
  const parts: Record<string, number> = { first_token: 0, thinking: 0, output: 0, tools: 0, retries: 0, other: 0 };
  for (const st of steps) {
    const md = st.metadata ?? {};
    const created = stampOf(md.createdAt);
    const run = md.executionId;
    if (created === null || !run) continue;
    let done = stampOf(md.completedAt) ?? stampOf(md.finishedGeneratingAt) ?? created;
    const start = stampOf(md.startedAt);
    if (QUIET_TOOLS.has(String(md.toolCall?.name || ""))) done = Math.min(done, start ?? created);
    const kind = String(st.type || "");
    const arr = runs.get(run) ?? [];
    arr.push([created, Math.max(created, done), kind === "CORTEX_STEP_TYPE_ERROR_MESSAGE"]);
    runs.set(run, arr);
    if (kind === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
      const end = stampOf(md.finishedGeneratingAt) ?? done;
      const whole = Math.max(0, end - created);
      const visible = stampOf(md.viewableAt);
      const first = visible !== null ? Math.min(whole, Math.max(0, visible - created)) : 0;
      const think = st.plannerResponse?.thinkingDuration;
      const thinking = think ? Math.min(whole - first, Math.max(0, parseSeconds(think) - first)) : 0;
      parts.first_token += first;
      parts.thinking += thinking;
      parts.output += whole - first - thinking;
    } else if (md.source === "CORTEX_STEP_SOURCE_MODEL" && start !== null && done > start) {
      tools.push([start, done]);
    }
  }
  tools.sort((a, b) => a[0] - b[0]);
  let reach = 0;
  for (const [start, end] of tools) {
    parts.tools += Math.max(0, end - Math.max(start, reach));
    reach = Math.max(reach, end);
  }
  let worked = 0;
  for (const spans of runs.values()) {
    spans.sort((a, b) => a[0] - b[0]);
    let r = spans[0][0];
    for (const [start, end, isErr] of spans) {
      const gained = start - r < IDLE_GAP ? Math.max(0, end - r) : end - start;
      worked += gained;
      if (isErr) parts.retries += gained;
      r = Math.max(r, end);
    }
  }
  const sumParts = parts.first_token + parts.thinking + parts.output + parts.tools + parts.retries;
  parts.other = Math.max(0, worked - sumParts);
  return {
    total: Math.max(worked, sumParts + parts.other),
    runs: runs.size,
    groups: Object.entries(parts)
      .filter(([, v]) => v >= 0.05)
      .map(([k, v]) => ({ key: k, name: TIME_NAMES[k], seconds: round1(v) })),
  };
}

export function turnStats(s: Session, step: number) {
  const calls = agyGeneratorMetadata(s.dbPath);
  const steps = agyTrajectorySteps(s.dbPath);
  const kinds = steps.map((st) => String(st.type || ""));
  let user: number | null = null;
  for (let i = Math.min(step, steps.length - 1); i >= 0; i--) {
    if (kinds[i] === "CORTEX_STEP_TYPE_USER_INPUT") { user = i; break; }
  }
  if (user === null) throw new Error("turn not found");
  let end = steps.length;
  for (let i = user + 1; i < steps.length; i++) {
    if (kinds[i] === "CORTEX_STEP_TYPE_USER_INPUT") { end = i; break; }
  }
  const md = (i: number, key: string) => stampOf(steps[i]?.metadata?.[key]);
  const outCalls: Array<Record<string, any>> = [];
  for (const c of calls) {
    const idx = c.stepIndices;
    if (!idx.length || !(idx[0] > user && idx[0] < end)) continue;
    const m = c.chatModel;
    const u = m.usage ?? {};
    const ttft = parseSeconds(m.timeToFirstToken) || null;
    const stream = parseSeconds(m.streamingDuration) || null;
    const inp = Number(u.inputTokens) || 0;
    const cached = Number(u.cacheReadTokens) || 0;
    const out = Number(u.outputTokens) || 0;
    const thinking = Number(u.thinkingOutputTokens) || 0;
    outCalls.push({
      step: idx[0],
      at: md(idx[0], "createdAt"),
      model: m.modelDisplayName || m.responseModel,
      ttft,
      streaming: stream,
      input: inp,
      cached,
      output: out,
      thinking,
      prefill: ttft && inp ? Math.round(inp / ttft) : null,
      decode: stream && stream >= 1 && out ? Math.round(out / stream) : null,
    });
  }
  outCalls.sort((a, b) => a.step - b.step);
  const phases: Record<string, unknown> = {};
  const took = md(user, "createdAt");
  const cachedPhase = s.ttft.get(user);
  if (cachedPhase?.pendingSecs !== undefined) phases.pending = cachedPhase.pendingSecs;
  if (outCalls.length && took && outCalls[0].at && outCalls[0].at >= took) {
    phases.preparing = Math.round((outCalls[0].at - took) * 1000) / 1000;
  }
  if (outCalls.length && outCalls[0].ttft) {
    phases.firstToken = outCalls[0].ttft;
    const first = (outCalls[0].at || 0) + outCalls[0].ttft;
    let last = 0;
    for (let i = user; i < end; i++) last = Math.max(last, md(i, "completedAt") ?? md(i, "createdAt") ?? 0);
    if (outCalls[0].at && last > first) phases.working = Math.round((last - first) * 1000) / 1000;
  }
  return { step: user, phases, calls: outCalls };
}

function buildInfoAndCalls(s: Session, nowTs?: number, agentId?: string | null) {
  s.readDb();
  const items = [...s.dbItems];
  const resolvedAgentId = s.bridge.board.get(s.id) || agentId || null;
  const stepCompactions: number[] = [];
  for (const [idx, step] of s.steps) {
    if (step.kind === STEP_TYPE_CHECKPOINT) {
      const ts = s.stepTimes.get(idx) || step.items[0]?.ts;
      if (ts) stepCompactions.push(Number(ts));
    }
  }
  const out: Record<string, any> = {
    id: s.id,
    title: s.title,
    cwd: s.effectiveCwd,
    source: s.source,
    model: s.effectiveModel,
    updated: s.updated,
  };
  const times = items.map((i) => i.ts).filter((t): t is number => typeof t === "number" && t > 0);
  out.created = times.length ? Math.min(...times) : null;
  out.messages = items.filter((i) => i.kind === "user").length;
  out.steps = items.filter((i) => i.kind === "tool").length;
  const endTs = nowTs ?? Date.now() / 1000;
  const start72 = timeline72hStart(endTs);
  const act: Record<string, any> = activity48h(items, { nowTs: endTs, compactions: stepCompactions, agentId: resolvedAgentId });
  const act72: Record<string, any> = activity48h(items, { nowTs: endTs, compactions: stepCompactions, agentId: resolvedAgentId, startTs: start72 });
  out.activity48h = act;

  if (s.source === "claude") {
    const { info: cinfo, calls: cRecords } = claudeInfo(s.dbPath, s.effectiveModel);
    const cCompacts = cinfo._compactions as number[] | undefined;
    delete cinfo._compactions;
    if (cCompacts?.length) {
      act.compactions = dedupEventTimestamps([...stepCompactions, ...cCompacts], act.start, act.end);
      act72.compactions = dedupEventTimestamps([...stepCompactions, ...cCompacts], start72, endTs);
    }
    act.contextSeries = contextSeries(cRecords, act.start, act.end);
    Object.assign(out, cinfo);
    out.cost48h = cost48h(cRecords, act.start, act.end, "claude-opus-5-5");
    out.timeline72h = timeline72h(cRecords, act72, endTs, "claude-opus-5-5", items);
    return { out, items, calls: cRecords };
  }

  if (s.source === "codex") {
    const { info: xinfo, calls: xRecords } = codexInfo(s.dbPath, s.effectiveModel);
    if (xinfo) {
      const cost = new Cost("gpt-6-3-astra");
      for (const rec of xRecords) {
        const cInp = Number(rec.input) || 0;
        const cRead = Number(rec.cached ?? rec.cache_read) || 0;
        const cOut = Number(rec.output) || 0;
        cost.add(rec.model, { input: cInp, cacheRead: cRead, output: cOut });
        rec.cost = callUnitCost(rec.model, "gpt-6-3-astra", { inp: cInp, cacheRead: cRead, out: cOut });
        rec._fallback = "gpt-6-3-astra";
        rec._raw_in = cInp;
      }
      xinfo.cost = cost.result();
      xinfo.perf = perfSummary(xRecords);
      Object.assign(out, xinfo);
    }
    act.contextSeries = contextSeries(xRecords, act.start, act.end);
    out.cost48h = cost48h(xRecords, act.start, act.end, "gpt-6-3-astra");
    out.timeline72h = timeline72h(xRecords, act72, endTs, "gpt-6-3-astra", items);
    return { out, items, calls: xRecords };
  }

  const calls = agyGeneratorMetadata(s.dbPath);
  if (!calls.length) {
    act.contextSeries = [];
    out.cost48h = cost48h([], act.start, act.end, "gemini-4-neon");
    out.timeline72h = timeline72h([], act72, endTs, "gemini-4-neon", items);
    return { out, items, calls: [] };
  }
  const total = { input: 0, cached: 0, output: 0, thinking: 0 };
  let name: string | null = null;
  const cost = new Cost("gemini-4-neon");
  const callRecords: Array<Record<string, any>> = [];
  for (const c of calls) {
    const m = c.chatModel;
    const u = m.usage ?? {};
    const inp = Number(u.inputTokens) || 0;
    const cached = Number(u.cacheReadTokens) || 0;
    const outTokens = Number(u.outputTokens) || 0;
    const thinking = Number(u.thinkingOutputTokens) || 0;
    const reply = u.responseOutputTokens ? Number(u.responseOutputTokens) : Math.max(0, outTokens - thinking);
    total.input += inp;
    total.cached += cached;
    total.output += reply;
    total.thinking += thinking;
    const mname = m.modelDisplayName || m.responseModel;
    if (m.modelDisplayName) name = m.modelDisplayName;
    const billedOut = Math.max(outTokens, reply + thinking);
    cost.add(mname, { input: inp, cacheRead: cached, output: billedOut });
    const ttft = parseSeconds(m.timeToFirstToken) || null;
    const stream = parseSeconds(m.streamingDuration) || null;
    callRecords.push({
      step: c.stepIndices.length ? c.stepIndices[0] : null,
      model: mname,
      ttft: ttft ? round2(ttft) : null,
      streaming: stream ? round2(stream) : null,
      input: inp,
      cached,
      output: billedOut,
      thinking,
      prefill: ttft && inp ? Math.round(inp / ttft) : null,
      decode: stream && stream >= 1 && billedOut ? Math.round(billedOut / stream) : null,
      cost: callUnitCost(mname, "gemini-4-neon", { inp, cacheRead: cached, out: billedOut }),
      _fallback: "gemini-4-neon",
      _raw_in: inp,
      _ctx: agyCallContextUsed(m),
    });
  }
  Object.assign(out, {
    calls: calls.length,
    tokens: total,
    model_name: name,
    cost: cost.result(),
    context: contextParts(calls),
    perf: perfSummary(callRecords),
  });
  const steps = agyTrajectorySteps(s.dbPath);
  if (steps.length) {
    out.time = timeParts(steps);
    const trajCompacts = steps
      .filter((st) => st.type === "CORTEX_STEP_TYPE_CHECKPOINT")
      .map((st) => stampOf(st.metadata?.createdAt))
      .filter((t): t is number => t !== null);
    if (trajCompacts.length) {
      act.compactions = dedupEventTimestamps([...stepCompactions, ...trajCompacts], act.start, act.end);
      act72.compactions = dedupEventTimestamps([...stepCompactions, ...trajCompacts], start72, endTs);
    }
    for (const rec of callRecords) {
      const si = rec.step;
      if (typeof si === "number" && si >= 0 && si < steps.length) rec.at = stampOf(steps[si]?.metadata?.createdAt);
    }
  } else {
    for (const rec of callRecords) {
      const si = rec.step;
      if (typeof si === "number" && s.stepTimes.has(si)) rec.at = s.stepTimes.get(si);
    }
  }
  act.contextSeries = contextSeries(callRecords, act.start, act.end);
  out.cost48h = cost48h(callRecords, act.start, act.end, "gemini-4-neon");
  out.timeline72h = timeline72h(callRecords, act72, endTs, "gemini-4-neon", items);
  return { out, items, calls: callRecords };
}

export function sessionCalls(s: Session) {
  const { out, calls } = buildInfoAndCalls(s);
  const keep = ["at", "model", "input", "cached", "output", "thinking", "ttft", "streaming", "cost"] as const;
  return {
    session: s.id,
    source: s.source,
    model: out.model_name || out.model,
    calls: calls.map((c) => {
      const row: Record<string, unknown> = {};
      for (const k of keep) if (c[k] !== undefined && c[k] !== null) row[k] = c[k];
      return row;
    }),
  };
}

export function sessionInfo(s: Session, alsoIds?: string[] | null) {
  const nowTs = Date.now() / 1000;
  const { out, items: curItems, calls: allCalls } = buildInfoAndCalls(s, nowTs);
  if (!alsoIds?.length) return out;
  const currentAgentId = s.bridge.board.get(s.id) || null;
  const seen = new Set([s.id]);
  const act = out.activity48h;
  const t72 = out.timeline72h ?? {};
  const allIntervals = [...(act.intervals ?? [])];
  const allCompactions = [...(act.compactions ?? [])];
  const allWakes = [...(act.wakes ?? [])];
  const allIntervals72 = [...(t72.intervals ?? allIntervals)];
  const allCompactions72 = [...(t72.compactions ?? allCompactions)];
  const allWakes72 = [...(t72.wakes ?? allWakes)];
  const mergedCalls = [...allCalls];
  const mergedItems = [...curItems];
  let mergedAny = false;

  for (const prevId of alsoIds.slice(0, 12)) {
    if (!prevId || seen.has(prevId)) continue;
    seen.add(prevId);
    const prevS = s.bridge.sessions.get(prevId);
    if (!prevS) continue;
    try {
      const prev = buildInfoAndCalls(prevS, nowTs, currentAgentId);
      const pa = prev.out.activity48h ?? {};
      const pt = prev.out.timeline72h ?? {};
      allIntervals.push(...(pa.intervals ?? []));
      allCompactions.push(...(pa.compactions ?? []));
      allWakes.push(...(pa.wakes ?? []));
      allIntervals72.push(...(pt.intervals ?? pa.intervals ?? []));
      allCompactions72.push(...(pt.compactions ?? pa.compactions ?? []));
      allWakes72.push(...(pt.wakes ?? pa.wakes ?? []));
      mergedCalls.push(...prev.calls);
      mergedItems.push(...prev.items);
      mergedAny = true;
    } catch { /* skip broken retired session */ }
  }
  if (mergedAny) {
    const [intervals, workSec] = coalesceIntervals(allIntervals, act.start, act.end);
    act.intervals = intervals;
    act.workingSeconds = workSec;
    act.compactions = dedupEventTimestamps(allCompactions, act.start, act.end);
    act.wakes = coalesceWakes(allWakes, act.start, act.end);
    act.contextSeries = contextSeries(mergedCalls, act.start, act.end);
    const fb = s.source === "claude" ? "claude-opus-5-5" : s.source === "codex" ? "gpt-6-3-astra" : "gemini-4-neon";
    out.cost48h = cost48h(mergedCalls, act.start, act.end, fb);
    out.timeline72h = timeline72h(
      mergedCalls,
      { end: nowTs, intervals: allIntervals72, compactions: allCompactions72, wakes: allWakes72 },
      nowTs,
      fb,
      mergedItems,
    );
  }
  return out;
}
