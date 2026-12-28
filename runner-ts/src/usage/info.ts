// Metered API-equivalent cost pricing, 72-hour synchronized telemetry timeline, 48-hour activity/cost,
// per-call latency/throughput summaries, context window breakdowns, and /v1/sessions/<id>/info.
// Port of runner/runner.py Cost, cost_48h, activity_48h, timeline_72h, claude_info, session_info, turn_stats.

import { readFileSync } from "node:fs";
import { QUIET_TOOLS } from "../engines/agy-steps";
import { claudeCompactTokens } from "../engines/claude";
import { codexInfo } from "../engines/codex-rollout";
import { agyCallContextUsed, agyGeneratorMetadata, agyTrajectorySteps } from "../engines/sqlite";
import { type Session } from "../transcript/session";
import { STEP_STATUS_CLEARED, STEP_STATUS_DONE, STEP_TYPE_CHECKPOINT, type Item } from "../transcript/shape";
import { Cost, PRICES, priceKey, unitCost } from "./cost";
import {
  activity48h,
  coalesceIntervals,
  coalesceWakes,
  contextSeries,
  cost48h,
  dedupEventTimestamps,
  perfSummary,
  timeline72h,
  timeline72hStart,
  type CallRecord,
} from "./timeline";

export { activity48h, Cost, cost48h, perfSummary, PRICES, priceKey, timeline72h, timeline72hStart };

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

export function callUnitCost(
  model: unknown,
  fallback: string,
  opts: { inp?: number; cacheWrite?: number; cacheWrite1h?: number; cacheRead?: number; out?: number; fast?: boolean } = {},
): number {
  return unitCost(model, fallback, {
    input: opts.inp,
    cacheWrite: opts.cacheWrite,
    cacheWrite1h: opts.cacheWrite1h,
    cacheRead: opts.cacheRead,
    output: opts.out,
    fast: opts.fast,
  });
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

function claudeWaits(name: unknown): boolean {
  const s = String(name || "");
  return s.split("__").pop() === "wait" || s === "ScheduleWakeup";
}

interface ClaudeContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: unknown;
  id?: string;
  tool_use_id?: string;
  content?: unknown;
}

interface ClaudeUsageObj {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  speed?: string;
  cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number };
}

interface ClaudeLine {
  type?: string;
  subtype?: string;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  timestamp?: unknown;
  message?: { id?: string; model?: string; usage?: ClaudeUsageObj; content?: string | ClaudeContentBlock[] };
}

function claudeContext(lines: ClaudeLine[], used: number) {
  let start = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i].isCompactSummary) start = i;
  const chars: Record<string, number> = { summary: 0, user: 0, thinking: 0, replies: 0, results: 0 };
  let base: number | null = null;
  const size = (b: ClaudeContentBlock): number => {
    const t = b.type;
    if (t === "image") return 5000;
    if (t === "text") return String(b.text || "").length;
    if (t === "thinking") return String(b.thinking || "").length;
    if (t === "tool_use") return String(b.name || "").length + JSON.stringify(b.input ?? {}).length;
    if (t === "tool_result") {
      if (typeof b.content === "string") return b.content.length;
      if (Array.isArray(b.content)) return b.content.filter((x): x is ClaudeContentBlock => Boolean(x && typeof x === "object")).reduce((s, x) => s + size(x), 0);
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

export function claudeInfo(path: string, model?: string | null, gatewayWindow?: number): { info: Record<string, unknown>; calls: Array<Record<string, unknown>> } {
  let lines: ClaudeLine[];
  try {
    lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as ClaudeLine);
  } catch {
    return { info: {}, calls: [] };
  }
  const calls = new Map<string, { usage: ClaudeUsageObj; model: string; start: number | null; first: number | null; last: number | null }>();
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
        c = { usage: msg.usage, model: msg.model || "", start: prev, first: ts, last: ts };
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
      const results = content.filter((b): b is ClaudeContentBlock => Boolean(b && typeof b === "object" && b.type === "tool_result"));
      const isResult = results.length > 0;
      const waited = isResult && results.every((b) => waits.has(String(b.tool_use_id)));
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
  const callRecords: Array<Record<string, unknown>> = [];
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
  // Claude Code reports the smaller of the provider window and --autocompact in /context.
  const window = gatewayWindow
    ? Math.min(gatewayWindow, claudeCompactTokens(gatewayWindow))
    : (model || "").includes("[1m]") || used > 200_000 ? 1_000_000 : 200_000;
  const spent = parts.first_token + parts.output + parts.tools;
  const result: Record<string, unknown> = {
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

interface AgyContextGroup { type?: string; numTokens?: number; children?: Array<{ name?: string; numTokens?: number }> }
interface AgyCallLike {
  stepIndices?: number[];
  chatModel?: {
    usage?: { thinkingOutputTokens?: number; [k: string]: unknown };
    chatStartMetadata?: { contextWindowMetadata?: { maxContextTokens?: number; tokenBreakdown?: { groups?: AgyContextGroup[] } } };
    [k: string]: unknown;
  };
}

export function contextParts(calls: AgyCallLike[]) {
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
      add(CONTEXT_GROUPS[String(g.type || "")] ?? "other", n);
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

export function timeParts(steps: Array<{ type?: string; metadata?: Record<string, unknown>; plannerResponse?: { thinkingDuration?: string } }>) {
  const runs = new Map<string, Array<[number, number, boolean]>>();
  const tools: Array<[number, number]> = [];
  const parts: Record<string, number> = { first_token: 0, thinking: 0, output: 0, tools: 0, retries: 0, other: 0 };
  for (const st of steps) {
    const md = st.metadata ?? {};
    const created = stampOf(md.createdAt);
    const run = typeof md.executionId === "string" ? md.executionId : "";
    if (created === null || !run) continue;
    let done = stampOf(md.completedAt) ?? stampOf(md.finishedGeneratingAt) ?? created;
    const start = stampOf(md.startedAt);
    const tc = md.toolCall && typeof md.toolCall === "object" ? (md.toolCall as { name?: unknown }) : null;
    if (QUIET_TOOLS.has(String(tc?.name || ""))) done = Math.min(done, start ?? created);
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
  const outCalls: Array<{ step: number; at: number | null; model: unknown; ttft: number | null; streaming: number | null; input: number; cached: number; output: number; thinking: number; prefill: number | null; decode: number | null }> = [];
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
    if (step.kind === STEP_TYPE_CHECKPOINT && (step.status === STEP_STATUS_DONE || step.status === STEP_STATUS_CLEARED)) {
      // Prefer the step item's createdAt timestamp over s.stepTimes (which stores max(createdAt, completedAt))
      // so checkpoints align with trajectory metadata and never double-count >60s compactions.
      const ts = step.items[0]?.ts || s.stepTimes.get(idx);
      if (ts) stepCompactions.push(Number(ts));
    }
  }
  const out: Record<string, unknown> = {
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
  const act: Record<string, unknown> = activity48h(items, { nowTs: endTs, compactions: stepCompactions, agentId: resolvedAgentId });
  const act72: Record<string, unknown> = activity48h(items, { nowTs: endTs, compactions: stepCompactions, agentId: resolvedAgentId, startTs: start72 });
  const actStart = Number(act.start) || 0;
  const actEnd = Number(act.end) || endTs;
  out.activity48h = act;

  if (s.source === "claude") {
    const { info: cinfo, calls: cRecords } = claudeInfo(s.dbPath, s.effectiveModel, s.bridge.claudeGatewayWindow?.(s.account));
    const cCompacts = cinfo._compactions as number[] | undefined;
    delete cinfo._compactions;
    if (cCompacts?.length) {
      act.compactions = dedupEventTimestamps([...stepCompactions, ...cCompacts], actStart, actEnd);
      act72.compactions = dedupEventTimestamps([...stepCompactions, ...cCompacts], start72, endTs);
    }
    act.contextSeries = contextSeries(cRecords, actStart, actEnd);
    Object.assign(out, cinfo);
    out.cost48h = cost48h(cRecords, actStart, actEnd, "claude-opus-5-5");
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
        const mName = typeof rec.model === "string" ? rec.model : null;
        cost.add(mName, { input: cInp, cacheRead: cRead, output: cOut });
        rec.cost = callUnitCost(mName, "gpt-6-3-astra", { inp: cInp, cacheRead: cRead, out: cOut });
        rec._fallback = "gpt-6-3-astra";
        rec._raw_in = cInp;
      }
      xinfo.cost = cost.result();
      xinfo.perf = perfSummary(xRecords);
      Object.assign(out, xinfo);
    }
    act.contextSeries = contextSeries(xRecords, actStart, actEnd);
    out.cost48h = cost48h(xRecords, actStart, actEnd, "gpt-6-3-astra");
    out.timeline72h = timeline72h(xRecords, act72, endTs, "gpt-6-3-astra", items);
    return { out, items, calls: xRecords };
  }

  const calls = agyGeneratorMetadata(s.dbPath);
  if (!calls.length) {
    act.contextSeries = [];
    out.cost48h = cost48h([], actStart, actEnd, "gemini-4-neon");
    out.timeline72h = timeline72h([], act72, endTs, "gemini-4-neon", items);
    return { out, items, calls: [] };
  }
  const total = { input: 0, cached: 0, output: 0, thinking: 0 };
  let name: string | null = null;
  const cost = new Cost("gemini-4-neon");
  const callRecords: Array<Record<string, unknown>> = [];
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
      .filter((st) => st.type === "CORTEX_STEP_TYPE_CHECKPOINT" && (st.status === undefined || st.status === STEP_STATUS_DONE || st.status === STEP_STATUS_CLEARED))
      .map((st) => stampOf(st.metadata?.createdAt))
      .filter((t): t is number => t !== null);
    if (trajCompacts.length) {
      act.compactions = dedupEventTimestamps(trajCompacts, actStart, actEnd);
      act72.compactions = dedupEventTimestamps(trajCompacts, start72, endTs);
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
  act.contextSeries = contextSeries(callRecords, actStart, actEnd);
  out.cost48h = cost48h(callRecords, actStart, actEnd, "gemini-4-neon");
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

interface ActivitySlice {
  start: number;
  end: number;
  intervals?: Array<[number, number]>;
  compactions?: number[];
  wakes?: Array<{ ts: number; kind: string } | [number, string]>;
  workingSeconds?: number;
  contextSeries?: unknown;
}

export function sessionInfo(s: Session, alsoIds?: string[] | null) {
  const nowTs = Date.now() / 1000;
  const { out, items: curItems, calls: allCalls } = buildInfoAndCalls(s, nowTs);
  if (!alsoIds?.length) return out;
  const currentAgentId = s.bridge.board.get(s.id) || null;
  const seen = new Set([s.id]);
  const act = out.activity48h as ActivitySlice;
  const t72 = (out.timeline72h ?? {}) as Partial<ActivitySlice>;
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
      const pa = (prev.out.activity48h ?? {}) as Partial<ActivitySlice>;
      const pt = (prev.out.timeline72h ?? {}) as Partial<ActivitySlice>;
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
