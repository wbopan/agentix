// Codex CLI rollout session & subagent reader (port of runner/runner.py CodexSession & CodexSubagent).

import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { crc32 } from "node:zlib";
import { extractCodexPlan } from "../text/tools";
import { boardInput } from "../transcript/board";
import { extractSentAtMessageId } from "../transcript/messaging";
import { LIVE_STREAM_ORD, type SessionHostBridge } from "../transcript/session";
import { isCompactCommand, STEP_TYPE_CHECKPOINT, stripNoReplyLines, type Item, type StreamState } from "../transcript/shape";
import { clipText, stripCliHints, stripHiddenBlocks } from "../transcript/text";
import { codexAccount, codexHomeOf } from "./codex";
import { codexSubagentsStamp, findCodexRollout, findCodexSubagents, findCodexSubagentsStatus, isoSeconds, readRolloutBytes } from "./codex-rollout";
import { claudeTool, codexCellYielded, JsonlSession, readJsonlLineAtWithCrc, readJsonlLineFromBufferWithCrc, type JsonlLineHit } from "./jsonl-session";

const CODEX_HIDDEN_USER = /^\s*(?:<INSTRUCTIONS>|<environment_context>|<permissions instructions>|<collaboration_mode>|<turn_aborted>|# AGENTS\.md instructions\b)/;
const SUB_TERMINAL = new Set(["completed", "failed", "errored", "interrupted", "cancelled", "canceled", "shutdown", "not_found"]);
const SUB_IDLE = 15 * 60;

function codexParseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* ignore */ }
    return raw.trim() ? { input: raw } : {};
  }
  return {};
}

function codexResult(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function codexExtractOutput(raw: unknown, data = codexResult(raw)): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    if (data && typeof data === "object" && "output" in data) return String(data.output || "");
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw
      .map((b) => (b && typeof b === "object" ? String((b as Item).text || (b as Item).output || "") : typeof b === "string" ? b : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof raw === "object") {
    const d = raw as Record<string, unknown>;
    return String(d.output || d.text || JSON.stringify(d));
  }
  return String(raw);
}

interface CodexAgentRec {
  name: string;
  tool: string | null;
  step: number | null;
  since: number;
  live: boolean;
  path: string | null;
  steps: number;
  doing: string;
  mtime: number;
}

export class CodexSession extends JsonlSession {
  private livePlans = new WeakMap<StreamState, { planId?: string; item: Item }>();
  private yieldedStep?: number;
  private hasUserEvent = false;
  private nextTurnStart: boolean | null = null;
  private agents = new Map<string, CodexAgentRec>();
  private subStamps = new Map<string, string>();
  private subCounts = new Map<string, [number, number]>();
  private subDbStamp = "";
  private missingScanAt = 0;

  constructor(sid: string, bridge: SessionHostBridge, cwd: string | null = null, account?: string | null, model?: string | null) {
    super(sid, "codex", bridge);
    this.cwd = cwd;
    this.account = account || "codex";
    if (model) this.model = model;
  }

  override get answered(): boolean {
    if (this.nextTurnStart !== null && (this.turn || this.adoptedPromptSince() !== null)) return false;
    return super.answered;
  }

  // ACP provides evaluated steps even when the JS cell reads them from variables or storage.
  // Keep this overlay scoped to its prompt. Rollout-backed items own history and mirror sync.
  notePlan(update: Item): void {
    if (!this.stream) return;
    const entries = update.sessionUpdate === "plan" ? update.entries : update.plan?.entries;
    if (!Array.isArray(entries) && update.sessionUpdate !== "plan_removed") return;
    const planId = update.plan?.planId ?? update.planId;
    const current = this.livePlans.get(this.stream);
    if (!entries?.length && planId && current?.planId !== planId) return;
    const plan = Array.isArray(entries) ? entries.map(e => ({ step: e?.content, status: e?.status })) : [];
    const tool = claudeTool("update_plan", { plan }, 3);
    const item = { id: "codex-live-plan", ord: LIVE_STREAM_ORD - 1, kind: "tool", tool, text: "", ts: this.now(), live: true };
    if (tool.steps?.length) this.livePlans.set(this.stream, { planId, item });
    else this.livePlans.delete(this.stream);
    this.dirty = true;
    this.bridge.wake();
  }

  livePlanItem(): Item | null {
    return (this.stream && this.livePlans.get(this.stream)?.item) || null;
  }

  override chatItems(): Item[] {
    const items = super.chatItems();
    const plan = this.stream && this.livePlans.get(this.stream);
    if (plan) {
      const next = items.findIndex(it => it.ord >= LIVE_STREAM_ORD);
      items.splice(next < 0 ? items.length : next, 0, plan.item);
    }
    return items;
  }

  private codexHome(): string {
    return codexHomeOf(codexAccount(this.account));
  }

  private resolveDbPath(throttleMissing: boolean): string {
    if (this.filePath && existsSync(this.filePath)) return this.filePath;
    const nowMs = Date.now();
    const active = this.turn || this.loaded || this.pending.length > 0;
    if (!throttleMissing || active || nowMs - this.missingScanAt >= 10_000) {
      this.missingScanAt = nowMs;
      const found = findCodexRollout(this.id, this.codexHome());
      if (found) {
        this.filePath = found;
        return found;
      }
    }
    return this.filePath || "";
  }

  override get dbPath(): string {
    return this.resolveDbPath(false);
  }

  override peekDbPath(): string {
    return this.filePath || "";
  }

  private reset(): void {
    this.resetBase();
    this.yieldedStep = undefined;
    this.agents.clear();
    this.subStamps.clear();
    this.subDbStamp = "";
    this.hasUserEvent = false;
    this.nextTurnStart = null;
  }

  protected override addStep(kind: number, status: number, items: Item[], ts: number): number {
    if (kind === 14 && this.nextTurnStart !== null) {
      for (const it of items) {
        it.turn_start = this.nextTurnStart;
        this.nextTurnStart = false;
      }
    }
    return super.addStep(kind, status, items, ts);
  }

  // Keep the normal reader's user-event precedence across the entire prefix
  // without advancing the live session or processing tool output.
  createCatalogPreview(): (row: Record<string, unknown>) => Item | undefined {
    const probe = new CodexSession(this.id, this.bridge, this.cwd, this.account);
    return row => {
      const payload = row.payload as { type?: string; role?: string } | null;
      const event = row.type === "event_msg" && payload?.type === "user_message";
      const message = row.type === "response_item" && payload?.type === "message" &&
        (payload.role === "user" || payload.role === "assistant");
      if (!event && !message) return;
      probe.applyRecord(row, isoSeconds(row.timestamp), -1, 0, new Set());
      return probe.steps.values().next().value?.items[0];
    };
  }

  // Code mode records evaluated MCP arguments and the actual receipt separately from the
  // outer exec output. The latter can be empty, contain unrelated ids, or fail after a send.
  private nestedMessage(event: Item, ts: number, changed: Set<number>): void {
    if (event?.type !== "McpToolCall" || event.server !== "agentix" ||
        !["send_message", "update_message", "no_reply_needed"].includes(event.tool) ||
        (event.id && this.openTools.has(event.id))) return;
    // A background cell can finish between its yield and the next wait. Only accept code-mode
    // ids in that gap so an unrelated top-level MCP record cannot be attached to the cell.
    const idx = [...this.openTools.values()].reverse().find(i =>
      ["exec", "wait"].includes(this.steps.get(i)?.items[0]?._use?.name))
      ?? (String(event.id).startsWith("exec-") ? this.yieldedStep : undefined);
    if (idx === undefined) return;
    const step = this.steps.get(idx)!;
    if (event.id && step.items.some(it => it._nested === event.id)) return;
    const out = codexExtractOutput(event.result?.content ?? event.error?.message);
    const ok = event.status === "completed" && event.result && !event.result.isError && !event.result.is_error;
    const tool = claudeTool(`mcp__agentix__${event.tool}`, codexParseArgs(event.arguments), ok ? 3 : 7, out);
    if (event.tool === "send_message" && !tool.msg?.ids.length) tool.status = "failed";
    const first = step.items[0];
    if (!first._nested && first.tool.msg) {
      first.tool = tool;
      first._nested = event.id || true;
    } else {
      // Keep every nested call before the next step.
      const n = step.items.length;
      step.items.push({ id: `${first.id}m${n}`, kind: "tool", text: "", tool, ts,
        ord: first.ord + 1 + n / (n + 1), _nested: event.id || true });
    }
    step.size++;
    this.stepsVer++;
    changed.add(idx);
  }

  private applyRecord(rec: Record<string, unknown>, ts: number, at: number, lineCrc: number, changed: Set<number>): void {
    const typ = rec.type;
    const payload = (rec.payload && typeof rec.payload === "object" ? rec.payload : {}) as Record<string, unknown>;
    if (typ === "session_meta") {
      if (typeof payload.cwd === "string" && payload.cwd && !this.cwd) this.cwd = payload.cwd;
      return;
    }
    if (typ === "turn_context") {
      if (typeof payload.cwd === "string" && payload.cwd) this.cwd = payload.cwd;
      return;
    }
    if (typ === "event_msg") {
      const ev = payload.type;
      if (ev === "task_started" || ev === "task_complete" || ev === "turn_aborted") this.yieldedStep = undefined;
      if (ev === "item_completed") {
        this.nestedMessage(payload.item as Item, ts, changed);
      } else if (ev === "task_started") {
        this.nextTurnStart = true;
      } else if (ev === "user_message") {
        this.hasUserEvent = true;
        const rawMsg = String(payload.message || "");
        const messageId = extractSentAtMessageId(rawMsg);
        const text = stripHiddenBlocks(rawMsg).trim();
        if (text && !CODEX_HIDDEN_USER.test(text) && !isCompactCommand(text)) {
          this.closeTools();
          const item: Item = { id: `s${this.idx + 1}`, kind: "user", text };
          if (messageId) item.message_id = messageId;
          changed.add(this.addStep(14, 3, boardInput(item, this.id), ts));
        }
      } else if (ev === "agent_reasoning") {
        const text = String(payload.text || "").trim();
        if (text) changed.add(this.addStep(15, 3, [{ id: `s${this.idx + 1}t`, kind: "thought", text }], ts));
      } else if (ev === "context_compacted") {
        changed.add(
          this.addStep(
            STEP_TYPE_CHECKPOINT,
            3,
            [{ id: `s${this.idx + 1}c`, kind: "event", event: "compacted", text: "Context compacted", meta: { trigger: "auto" } }],
            ts,
          ),
        );
      } else if (ev === "turn_aborted") {
        this.nextTurnStart = null;
        this.closeTools(6);
      } else if (ev === "task_complete") {
        this.nextTurnStart = null;
        const errObj = payload.error;
        if (errObj) {
          this.closeTools(5);
          const errMsg = typeof errObj === "object" ? String((errObj as { message?: unknown }).message || "").trim() : String(errObj).trim();
          if (errMsg) changed.add(this.addStep(17, 5, [{ id: `s${this.idx + 1}e`, kind: "error", text: errMsg }], ts));
        }
      }
      return;
    }
    if (typ !== "response_item") return;

    const rtype = payload.type;
    if (rtype === "message") {
      const role = payload.role;
      const content = Array.isArray(payload.content) ? payload.content : [];
      const texts = content
        .filter((c): c is { type?: unknown; text?: unknown } => Boolean(c && typeof c === "object" && ["input_text", "output_text", "text"].includes(String((c as { type?: unknown }).type)) && (c as { text?: unknown }).text))
        .map((c) => String(c.text));
      const joined = texts.join("\n").trim();
      if (role === "assistant") {
        const text = stripNoReplyLines(stripCliHints(joined));
        if (text) {
          const nextIdx = this.idx + 1;
          const item: Item = { id: `s${nextIdx}a`, ord: nextIdx * 4 + 1, kind: "agent", text };
          if (payload.phase === "commentary" || payload.phase === "final_answer") item.phase = payload.phase;
          changed.add(this.addStep(15, 3, [item], ts));
        }
      } else if (role === "user" && !this.hasUserEvent) {
        const messageId = extractSentAtMessageId(joined);
        const clean = stripHiddenBlocks(joined).trim();
        if (clean && !CODEX_HIDDEN_USER.test(clean) && !isCompactCommand(clean)) {
          this.closeTools();
          const item: Item = { id: `s${this.idx + 1}`, kind: "user", text: clean };
          if (messageId) item.message_id = messageId;
          changed.add(this.addStep(14, 3, boardInput(item, this.id), ts));
        }
      }
    } else if (rtype === "reasoning") {
      const text = (Array.isArray(payload.summary) ? payload.summary : [])
        .filter((s): s is { text?: unknown } => Boolean(s && typeof s === "object" && (s as { text?: unknown }).text))
        .map((s) => String(s.text).trim())
        .filter(Boolean)
        .join("\n");
      if (text) changed.add(this.addStep(15, 3, [{ id: `s${this.idx + 1}t`, kind: "thought", text }], ts));
    } else if (rtype === "function_call" || rtype === "custom_tool_call") {
      const name = String(payload.name || "tool");
      const rawArgs = rtype === "function_call" ? payload.arguments : payload.input;
      const args = codexParseArgs(rawArgs);
      const rawCallId = String(payload.call_id || "");
      const cid = rawCallId || `c${this.idx + 1}`;
      const use = { name, input: args };
      const item: Item = { id: `s${this.idx + 1}`, kind: "tool", text: "", tool: claudeTool(name, args, null), _use: use };
      const stepIdx = this.addStep(132, 1, [item], ts);
      this.openTools.set(cid, stepIdx);
      if (at >= 0) {
        this.toolLocs.set(stepIdx, { callId: cid, rawCallId, callType: String(rtype), callName: name, callAt: at, callCrc: lineCrc });
      }
      changed.add(stepIdx);
    } else if (rtype === "function_call_output" || rtype === "custom_tool_call_output") {
      const cid = String(payload.call_id || "");
      const stepIdx = this.openTools.get(cid);
      this.openTools.delete(cid);
      if (stepIdx === undefined || !this.steps.has(stepIdx)) return;
      const step = this.steps.get(stepIdx)!;
      const rawOut = payload.output;
      const data = codexResult(rawOut);
      const outText = codexExtractOutput(rawOut, data);
      let isErr = Boolean(payload.is_error || payload.isError);
      const checkErrObj = (o: unknown) => {
        if (!o || typeof o !== "object") return false;
        const d = o as Record<string, unknown>;
        const md = d.metadata && typeof d.metadata === "object" ? (d.metadata as { exit_code?: unknown }) : null;
        const ec = md?.exit_code;
        return d.isError === true || d.is_error === true || d.success === false || (typeof ec === "number" && ec !== 0) || Boolean(d.error);
      };
      if (checkErrObj(data)) isErr = true;
      if (!isErr && outText.includes("<tool_use_error>")) isErr = true;
      const use = step.items[0]._use;
      if (use.name === "wait" || use.name === "exec") {
        if (codexCellYielded(outText)) this.yieldedStep = stepIdx;
        else if (use.name === "wait") this.yieldedStep = undefined;
      }
      if (use.name === "exec" && /^Script failed\b/.test(outText)) isErr = true;
      const status = isErr ? 7 : 3;
      delete step.items[0]._use;
      if (!step.items[0]._nested) step.items[0].tool = claudeTool(use.name, use.input, status, outText);
      // A combined cell gets a separate checklist before its reply. Keep the original
      // step id for the receipt and only infer a plan once the script has succeeded.
      const first = step.items[0];
      if (use.name === "exec" && first.tool.msg && !isErr && !codexCellYielded(outText)) {
        const plan = extractCodexPlan(use.input);
        if (plan) step.items.push({ id: `${first.id}p`, kind: "tool", text: "", ts: first.ts,
          ord: first.ord - 1, tool: claudeTool("update_plan", plan, 3) });
      }
      const loc = this.toolLocs.get(stepIdx);
      if (loc) { loc.resultAt = at; loc.resultCrc = lineCrc; }
      this.steps.set(stepIdx, { kind: step.kind, status, size: step.size + 1, items: step.items });
      this.stepsVer++;
      changed.add(stepIdx);
      this.noteSubagentToolResult(cid, stepIdx, use.name, use.input, outText, ts);
    } else if (rtype === "web_search_call") {
      const action = payload.action && typeof payload.action === "object" ? (payload.action as { query?: unknown }) : null;
      const q = String(action?.query || "");
      const args = q ? { query: q } : {};
      const status = payload.status === "completed" ? 3 : 1;
      const item: Item = {
        id: `s${this.idx + 1}`,
        kind: "tool",
        text: "",
        tool: claudeTool("web_search", args, status),
      };
      const stepIdx = this.addStep(132, status, [item], ts);
      if (at >= 0) {
        this.toolLocs.set(stepIdx, { callId: "", rawCallId: "", callType: "web_search_call", callName: "web_search", callAt: at, callCrc: lineCrc });
      }
      changed.add(stepIdx);
    }
  }

  private registerSubagent(
    tid: string,
    opts: { name?: string | null; toolCid?: string | null; stepIdx?: number | null; since?: number | null; live?: boolean },
  ): void {
    const clean = String(tid || "").trim();
    if (!clean || clean === this.id) return;
    const old = this.agents.get(clean);
    this.agents.set(clean, {
      name: (opts.name ? String(opts.name).trim().slice(0, 60) : null) || old?.name || "Subagent",
      tool: opts.toolCid ?? old?.tool ?? null,
      step: opts.stepIdx !== undefined && opts.stepIdx !== null ? opts.stepIdx : old?.step ?? null,
      since: old?.since || opts.since || this.now(),
      live: opts.live ?? true,
      path: old?.path ?? null,
      steps: old?.steps ?? 0,
      doing: old?.doing ?? "",
      mtime: old?.mtime ?? 0,
    });
  }

  private noteSubagentToolResult(cid: string, stepIdx: number, name: string, args: Record<string, unknown>, outText: string, ts: number): void {
    const base = name.startsWith("collaboration.") ? name.slice("collaboration.".length) : name;
    let parsed: Record<string, unknown> | null = null;
    if (outText.trimStart().startsWith("{")) {
      try { parsed = JSON.parse(outText) as Record<string, unknown>; } catch { parsed = null; }
    }
    if (base === "spawn_agent" || base === "spawnAgent") {
      const taskPath = String(args?.task_name || "").trim();
      let msg = String(args?.message || args?.prompt || "").trim();
      if (msg.startsWith("gAAAAA")) msg = "";
      const label = taskPath.split("/").pop() || String(args?.role || args?.description || msg);
      const tids: string[] = [];
      if (parsed) {
        for (const k of ["agent_id", "thread_id", "session_id", "id"]) {
          const v = parsed[k];
          if (typeof v === "string" && v.trim()) tids.push(v.trim());
        }
        if (Array.isArray(parsed.receiver_thread_ids)) {
          for (const x of parsed.receiver_thread_ids) if (x) tids.push(String(x).trim());
        }
        if (!tids.length && typeof parsed.task_name === "string" && parsed.task_name.trim()) {
          const wantPath = parsed.task_name.trim();
          for (const sub of findCodexSubagents(this.id, this.codexHome())) {
            if (sub.agent_path === wantPath || sub.name === wantPath.split("/").pop()) {
              this.registerSubagent(sub.id, { name: sub.name || label, toolCid: cid, stepIdx, since: ts || sub.created_at, live: true });
              if (sub.rollout_path) this.agents.get(sub.id)!.path = sub.rollout_path;
              return;
            }
          }
        }
      }
      for (const tid of tids) this.registerSubagent(tid, { name: label, toolCid: cid, stepIdx, since: ts, live: true });
    } else if (base === "close_agent" || base === "interrupt_agent") {
      const tid = String(args?.id || args?.agent_id || args?.thread_id || "").trim();
      if (tid && this.agents.has(tid)) this.agents.get(tid)!.live = false;
    } else if (base === "wait_agent" && parsed && parsed.status && typeof parsed.status === "object") {
      for (const [tid, stVal] of Object.entries(parsed.status as Record<string, unknown>)) {
        const rec = this.agents.get(tid);
        if (!rec) continue;
        const stObj = stVal && typeof stVal === "object" ? (stVal as Record<string, unknown>) : null;
        const stStr = (stObj ? String(stObj.status || "") : String(stVal || "")).trim().toLowerCase();
        if (!stStr || SUB_TERMINAL.has(stStr) || (stObj && ("completed" in stObj || "errored" in stObj || "shutdown" in stObj))) {
          rec.live = false;
        }
      }
    }
  }

  noteSubagentUpdate(update: Record<string, unknown>): boolean {
    const inp = (update.rawInput && typeof update.rawInput === "object" ? update.rawInput : update.input && typeof update.input === "object" ? update.input : null) as Record<string, unknown> | null;
    if (!inp) return false;
    let changed = false;
    if (typeof inp.agentThreadId === "string") {
      const tid = inp.agentThreadId.trim();
      const apath = String(inp.agentPath || "");
      const label = apath ? apath.split("/").pop() || "Subagent" : "Subagent";
      const kind = String(inp.activityKind || "").trim().toLowerCase();
      this.registerSubagent(tid, { name: label, since: this.now(), live: kind !== "completed" && kind !== "interrupted" });
      changed = true;
    }
    const rids = Array.isArray(inp.receiverThreadIds) ? inp.receiverThreadIds.map(String).filter(Boolean) : [];
    const states = inp.agentsStates && typeof inp.agentsStates === "object" ? (inp.agentsStates as Record<string, { status?: unknown }>) : {};
    const prompt = String(inp.prompt || "");
    for (const tid of new Set([...rids, ...Object.keys(states)])) {
      const stStr = String(states[tid]?.status || "").trim().toLowerCase();
      this.registerSubagent(tid, { name: prompt ? prompt.slice(0, 60) : null, since: this.now(), live: stStr ? !SUB_TERMINAL.has(stStr) : true });
      changed = true;
    }
    return changed;
  }

  override get hasSubagents(): boolean {
    return this.agents.size > 0;
  }

  private codexSubTail(path: string): [number, string | null, boolean] {
    let size: number;
    try { size = statSync(path).size; } catch { return [0, null, false]; }
    let count = 0;
    let tailText = "";
    try {
      const fd = openSync(path, "r");
      try {
        const seen = this.subCounts.get(path);
        const startRead = seen && seen[0] <= size ? seen[0] : 0;
        const delta = Buffer.allocUnsafe(size - startRead);
        const n = delta.length ? readSync(fd, delta, 0, delta.length, startRead) : 0;
        const chunk = delta.subarray(0, n).toString("utf8");
        const added = (chunk.match(/"function_call"/g)?.length ?? 0) + (chunk.match(/"custom_tool_call"/g)?.length ?? 0);
        count = (startRead ? seen![1] : 0) + added;
        this.subCounts.set(path, [size, count]);
        const tailStart = Math.max(0, size - 65536);
        const tailBuf = Buffer.allocUnsafe(size - tailStart);
        const tn = tailBuf.length ? readSync(fd, tailBuf, 0, tailBuf.length, tailStart) : 0;
        tailText = tailBuf.subarray(0, tn).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch { return [0, null, false]; }

    let latest: string | null = null;
    let done: boolean | null = null;
    const lines = tailText.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(lines[i]) as Record<string, unknown>; } catch { continue; }
      const typ = rec.type;
      const pl = (rec.payload && typeof rec.payload === "object" ? rec.payload : {}) as Record<string, unknown>;
      if (done === null && typ === "event_msg") {
        if (pl.type === "task_complete" || pl.type === "turn_aborted") done = true;
        else if (pl.type === "task_started") done = false;
      }
      if (latest === null) {
        if (typ === "response_item") {
          if (pl.type === "function_call" || pl.type === "custom_tool_call") {
            const t = claudeTool(String(pl.name || "tool"), codexParseArgs(pl.type === "function_call" ? pl.arguments : pl.input), null);
            latest = clipText(String(t.doing || t.summary || t.name), 160);
          } else if (pl.type === "message" && pl.role === "assistant") {
            for (const c of [...(Array.isArray(pl.content) ? pl.content : [])].reverse()) {
              if (c && typeof c === "object" && c.text) {
                const line = String(c.text).trim().split("\n")[0].split(/\s+/).filter(Boolean).join(" ");
                if (line) { latest = clipText(line, 160); break; }
              }
            }
          } else if (pl.type === "reasoning") {
            for (const sItem of [...(Array.isArray(pl.summary) ? pl.summary : [])].reverse()) {
              if (sItem && typeof sItem === "object" && sItem.text) {
                const line = String(sItem.text).trim().split("\n")[0].split(/\s+/).filter(Boolean).join(" ");
                if (line) { latest = clipText(line, 160); break; }
              }
            }
          }
        } else if (typ === "event_msg" && pl.type === "agent_reasoning" && pl.text) {
          latest = clipText(String(pl.text).trim().split("\n")[0].split(/\s+/).filter(Boolean).join(" "), 160);
        }
      }
      if (latest !== null && done !== null) break;
    }
    return [count, latest, Boolean(done)];
  }

  private pollSubagents(): Set<number> {
    const changed = new Set<number>();
    if (!this.sidechain) {
      const dbStamp = codexSubagentsStamp(this.codexHome());
      if (dbStamp !== this.subDbStamp) {
        const { items, ok } = findCodexSubagentsStatus(this.id, this.codexHome());
        for (const sub of items) {
          if (!this.agents.has(sub.id)) {
            this.registerSubagent(sub.id, { name: sub.name, since: sub.created_at, live: true });
            if (sub.rollout_path) this.agents.get(sub.id)!.path = sub.rollout_path;
          }
        }
        if (ok) this.subDbStamp = dbStamp;
      }
    }
    if (!this.agents.size) return changed;
    const cutoff = this.bgCutoff();
    const tNow = this.now();
    for (const [tid, info] of this.agents) {
      if (!info.live) continue;
      if (cutoff && info.since <= cutoff) { info.live = false; continue; }
      let rp = info.path;
      if (!rp || !existsSync(rp)) {
        rp = findCodexRollout(tid, this.codexHome());
        if (rp) info.path = rp;
      }
      if (!rp) continue;
      let st;
      try { st = statSync(rp); } catch { continue; }
      const mtime = st.mtimeMs / 1000;
      if (!this.turn && tNow - mtime > SUB_IDLE) { info.live = false; continue; }
      const stamp = `${st.mtimeMs}:${st.size}`;
      if (this.subStamps.get(tid) === stamp) continue;
      this.subStamps.set(tid, stamp);
      const [count, latest, done] = this.codexSubTail(rp);
      info.steps = count;
      info.doing = latest || "";
      info.mtime = mtime;
      if (done) info.live = false;
      if (info.step !== null && this.steps.has(info.step)) {
        const tool = this.steps.get(info.step)!.items[0]?.tool;
        if (tool) {
          const sub = { steps: count, doing: latest || "", at: mtime };
          if (JSON.stringify(tool.sub) !== JSON.stringify(sub)) {
            tool.sub = sub;
            if (latest) { tool.detail = tool.summary = latest; tool.doing = `Subagent: ${latest}`; }
            changed.add(info.step);
          }
        }
      }
    }
    return changed;
  }

  override liveSubagents(): Item[] {
    if (!this.agents.size) return [];
    let hasLive = false;
    for (const info of this.agents.values()) if (info.live) { hasLive = true; break; }
    if (!hasLive) return [];
    if (this.hostDeadForBg()) return [];
    const cutoff = this.bgCutoff();
    const tNow = this.now();
    const out: Item[] = [];
    for (const [tid, info] of this.agents) {
      if (!info.live) continue;
      if (cutoff && info.since <= cutoff) continue;
      const mtime = info.mtime || info.since;
      if (!this.turn && mtime && tNow - mtime > SUB_IDLE) continue;
      out.push({ id: tid, name: info.name || "Subagent", conversation: tid, doing: info.doing || "", steps: info.steps || 0, since: info.since });
    }
    return out;
  }

  override get backgroundTasks(): Item[] {
    if (!this.agents.size) return [];
    let hasLive = false;
    for (const info of this.agents.values()) if (info.live) { hasLive = true; break; }
    if (!hasLive) return [];
    if (this.hostDeadForBg()) return [];
    return this.liveSubagents().map((sub) => ({
      id: sub.id,
      kind: "subagent",
      title: sub.name,
      since: sub.since,
      conversation: sub.conversation,
      doing: sub.doing || null,
      steps: sub.steps || 0,
    }));
  }

  override get recycleHeld(): boolean {
    if (this.question) return true;
    let hasLive = false;
    for (const info of this.agents.values()) if (info.live) { hasLive = true; break; }
    if (!hasLive) return false;
    if (this.hostDeadForBg()) return false;
    const cutoff = this.bgCutoff();
    for (const info of this.agents.values()) {
      if (info.live && !(cutoff && info.since <= cutoff)) return true;
    }
    return false;
  }

  override readDb(background = false): boolean {
    const path = this.resolveDbPath(background);
    if (!path) return false;
    let st;
    try { st = statSync(path); } catch { return false; }
    const stampKey = `${st.mtimeMs}:${st.size}`;
    let changed: Set<number>;
    if (this.sameFile(st) && stampKey === this.dbStamp) {
      changed = this.pollSubagents();
      if (!changed.size) return false;
    } else {
      changed = new Set<number>();
      let data: Buffer;
      let end: number;
      let baseOffset = 0;
      const isZst = path.endsWith(".zst");
      if (isZst) {
        this.reset();
        data = readRolloutBytes(path);
        end = data.length;
        this.offset = end;
        this.fileDev = st.dev;
        this.fileIno = st.ino;
      } else {
        try {
          const fd = openSync(path, "r");
          try {
            st = fstatSync(fd);
            if (this.needsReset(fd, st)) this.reset();
            baseOffset = this.offset;
            const toRead = Math.max(0, st.size - this.offset);
            data = Buffer.allocUnsafe(toRead);
            const n = toRead ? readSync(fd, data, 0, toRead, this.offset) : 0;
            data = data.subarray(0, n);
            const lastNl = data.lastIndexOf(0x0a);
            end = lastNl >= 0 ? lastNl + 1 : 0;
            this.recordReadFingerprint(fd, st, data, baseOffset, end);
            this.offset += end;
          } finally {
            closeSync(fd);
          }
        } catch { return false; }
      }
      let pos = 0;
      while (pos < end) {
        const nl = data.indexOf(0x0a, pos);
        const lineEnd = nl >= 0 && nl < end ? nl : end;
        const at = baseOffset + pos;
        const lineBuf = data.subarray(pos, lineEnd);
        const raw = lineBuf.toString("utf8");
        pos = lineEnd + 1;
        if (!raw.trim()) continue;
        let rec: Record<string, unknown>;
        try { rec = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
        const ts = isoSeconds(rec.timestamp);
        this.applyRecord(rec, ts, at, crc32(lineBuf) >>> 0, changed);
        if (ts) this.updated = Math.max(this.updated, ts);
      }
      this.dbStamp = `${st.mtimeMs}:${st.size}`;
      for (const c of this.pollSubagents()) changed.add(c);
      if (!changed.size && this.dbItems.length) return false;
    }
    this.publish(changed, st.mtimeMs / 1000);
    return true;
  }

  override fullItem(itemId: string, detail: true | "board" = true): Item | null {
    const m = /^s(\d+)/.exec(itemId || "");
    if (!m) return null;
    const stepIdx = Number(m[1]);
    const step = this.steps.get(stepIdx);
    if (!step?.items.length) return null;
    const it = step.items.find(item => item.id === itemId) ?? step.items[0];
    if (it._nested || it !== step.items[0]) return this.publicItem(it);
    if (it._use) return super.fullItem(itemId, detail);
    const loc = this.toolLocs.get(stepIdx);
    if (!loc || loc.callAt < 0) return this.publicItem(it);
    const path = this.dbPath;
    if (!path) return this.publicItem(it);
    try {
      const st = statSync(path);
      if (this.fileIno !== 0 && (!this.sameFile(st) || (!path.endsWith(".zst") && st.size < this.offset))) {
        return this.publicItem(it);
      }
    } catch {
      return this.publicItem(it);
    }

    let callHit: JsonlLineHit | null = null;
    let resHit: JsonlLineHit | null = null;
    if (path.endsWith(".zst")) {
      const raw = readRolloutBytes(path);
      callHit = readJsonlLineFromBufferWithCrc(raw, loc.callAt);
      if (loc.resultAt !== undefined && loc.resultAt >= 0) {
        resHit = readJsonlLineFromBufferWithCrc(raw, loc.resultAt);
      }
    } else {
      callHit = readJsonlLineAtWithCrc(path, loc.callAt);
      if (loc.resultAt !== undefined && loc.resultAt >= 0) {
        resHit = readJsonlLineAtWithCrc(path, loc.resultAt);
      }
    }

    if (!callHit || (loc.callCrc !== undefined && callHit.crc !== loc.callCrc)) {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    const callRec = callHit.rec;
    if (callRec.type !== "response_item" || !callRec.payload || typeof callRec.payload !== "object") {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    const callPayload = callRec.payload as Record<string, unknown>;
    if (loc.callType && callPayload.type !== loc.callType) {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    if (callPayload.type === "web_search_call") {
      const action = callPayload.action && typeof callPayload.action === "object" ? (callPayload.action as { query?: unknown }) : null;
      const q = String(action?.query || "");
      return { ...this.publicItem(it), tool: claudeTool("web_search", q ? { query: q } : {}, step.status, null, null, detail) };
    }
    if (callPayload.type !== "function_call" && callPayload.type !== "custom_tool_call") {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    const expectedCallId = loc.rawCallId ?? loc.callId;
    if (String(callPayload.call_id || "") !== expectedCallId) {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    const name = String(callPayload.name || "tool");
    if (loc.callName && name !== loc.callName) {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }

    let resPayload: Record<string, unknown> | null = null;
    if (loc.resultAt !== undefined) {
      if (!resHit || (loc.resultCrc !== undefined && resHit.crc !== loc.resultCrc)) {
        this.invalidateStaleTool(stepIdx);
        return this.publicItem(it);
      }
      const resRec = resHit.rec;
      if (resRec.type !== "response_item" || !resRec.payload || typeof resRec.payload !== "object") {
        this.invalidateStaleTool(stepIdx);
        return this.publicItem(it);
      }
      const rp = resRec.payload as Record<string, unknown>;
      if (
        (rp.type !== "function_call_output" && rp.type !== "custom_tool_call_output") ||
        String(rp.call_id || "") !== expectedCallId
      ) {
        this.invalidateStaleTool(stepIdx);
        return this.publicItem(it);
      }
      resPayload = rp;
    }

    const rawArgs = callPayload.type === "function_call" ? callPayload.arguments : callPayload.input;
    const args = codexParseArgs(rawArgs);
    const data = codexResult(resPayload?.output);
    const outText = resPayload ? codexExtractOutput(resPayload.output, data) : null;
    return { ...this.publicItem(it), tool: claudeTool(name, args, step.status, outText, detail === "board" ? data : null, detail) };
  }
}

export class CodexSubagent extends CodexSession {
  constructor(
    sid: string,
    parentId: string,
    bridge: SessionHostBridge,
    opts: { cwd?: string | null; account?: string | null; name?: string | null; rolloutPath?: string | null } = {},
  ) {
    super(sid, bridge, opts.cwd ?? null, opts.account ?? null);
    this.sidechain = true;
    if (opts.rolloutPath) this.filePath = opts.rolloutPath;
    this.meta = { parent: parentId, title: opts.name || "Subagent" };
  }
}
