// Shared JSONL transcript base for ClaudeSession and CodexSession, plus claudeTool() normalizer.
// Merges the duplicated _step, _close_tools, _publish, _public, and full_item machinery of runner/runner.py.

import { closeSync, openSync, readSync, type Stats } from "node:fs";
import { crc32 } from "node:zlib";
import { toolIO } from "../transcript/tool-io";
import * as tools from "../text/tools";
import { slimDigest } from "../transcript/agy-loader";
import { BOARD_POST_MAX, boardArgs, boardCall, boardResult, TOOL_USE_ERROR } from "../transcript/board";
import { Session, type SessionHostBridge } from "../transcript/session";
import { DONE, retriedErrors, sortedIdx, type Item } from "../transcript/shape";
import { clipText, serializeBoundedJson } from "../transcript/text";
import { DETAIL_FULL, DETAIL_SHORT, STEP_STATUS } from "./agy-steps";

const CLAUDE_AS_AGY: Record<string, string> = {
  AskUserQuestion: "ask_question",
  TodoWrite: "update_steps",
  update_plan: "update_steps",
};

const CLAUDE_TODO_STATUS: Record<string, string> = {
  pending: "pending",
  in_progress: "in_progress",
  completed: "done",
};

export function claudeResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object" && (c as Record<string, unknown>).type === "text"))
      .map((c) => String(c.text || ""))
      .join("\n");
  }
  return "";
}

export const codexCellYielded = (output: unknown): boolean =>
  typeof output === "string" && /^Script running (?:with cell ID|in background)\b/.test(output);

export function claudeTool(
  rawName: string,
  rawArgs: unknown,
  status: number | null,
  result: unknown = null,
  useResult: unknown = null,
  full: boolean | "board" = false,
): Item {
  let name = rawName;
  const limit = full || name === "AskUserQuestion" ? DETAIL_FULL : DETAIL_SHORT;
  let args: Record<string, unknown> = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, unknown>) } : {};
  let board = boardCall(name, args);
  let given = args;
  if (board) {
    const ba = boardArgs(name, args);
    if (ba) given = ba[1];
    name = board[1];
    args = board[2];
  }
  // A yielded cell can still send later, while a wait is open. Its source is not a receipt.
  const yielded = name === "exec" && codexCellYielded(result);
  const codexMsg = name === "exec" && !board && !yielded ? tools.extractCodexMessaging(args) : null;
  if (codexMsg) {
    board = boardCall(`mcp__agentix__${codexMsg[0]}`, codexMsg[1]);
    if (board) {
      given = codexMsg[1];
      name = board[1];
      args = board[2];
    }
  }
  const plan = name === "exec" && status === 3 && !yielded ? tools.extractCodexPlan(args) : null;
  if (plan) {
    name = "update_plan";
    args = plan;
  }
  const shown = CLAUDE_AS_AGY[name] ?? name;
  const tool: Item = {
    name: shown,
    status: status !== null ? STEP_STATUS[status] ?? "running" : "running",
    verb: "",
    summary: "",
  };
  if (["Write", "Edit", "write_file", "edit_file"].includes(name) || ["write_file", "edit_file"].includes(shown)) {
    const fpath = args.file_path || args.Path || args.path;
    if (typeof fpath === "string" && fpath.trim()) tool.path = fpath.trim();
  }
  const out = result !== null && result !== undefined ? claudeResultText(result) : "";
  if (board) {
    if (name === "post_message") {
      tool.post = clipText(String(args.text || ""), Math.max(limit, BOARD_POST_MAX));
      if (Array.isArray(args.to) && args.to.length) tool.to = [...args.to];
      if (args.at) tool.at = String(args.at);
    }
    if (args.action === "add") {
      tool.member = String(args.name || "");
      tool.post = clipText(String(args.brief || ""), Math.max(limit, BOARD_POST_MAX));
    }
    boardResult(board[0], tool, args, out, Math.max(limit, BOARD_POST_MAX));
  }
  if (["Bash", "exec", "exec_command", "shell_command", "shell", "container_exec"].includes(name)) {
    let c: unknown = "";
    if (name === "exec") {
      const [cmd, execKind] = tools.extractCodexExec(args);
      c = execKind === "mcp" || execKind === "tool_search" || !cmd ? args.input || args.code || args.script || cmd || "" : cmd;
    } else {
      c = args.cmd || args.command || "";
      if (Array.isArray(c)) c = c.map(String).join(" ");
    }
    tool.command = clipText(String(c), limit);
    tool.cwd = String(args.workdir || "");
    tool.output = clipText(out, limit);
    if (full && Object.keys(given).length) tool.args = serializeBoundedJson(given, limit);
  } else {
    tool.output = clipText(out, limit);
    if (Object.keys(given).length) tool.args = serializeBoundedJson(given, limit);
  }

  if (full === "board") tool.io = toolIO(given, tool.command, out, useResult);

  if (name === "AskUserQuestion") {
    const answers = useResult && typeof useResult === "object" ? (useResult as Record<string, unknown>).answers : null;
    if (answers && typeof answers === "object") {
      const ansMap = answers as Record<string, unknown>;
      const qs = Array.isArray(args.questions) ? args.questions : [];
      tool.output = qs
        .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
        .map((q, i) => `A${i + 1}: ${ansMap[String(q.question ?? "")] ?? ""}`)
        .join("\n");
    }
  }
  if (name === "TodoWrite") {
    const steps = (Array.isArray(args.todos) ? args.todos : [])
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
      .map((t) => ({
        title: String(t.content || t.activeForm || "").split(/\s+/).filter(Boolean).join(" "),
        status: CLAUDE_TODO_STATUS[String(t.status || "")] ?? "pending",
      }))
      .filter((x) => x.title);
    if (steps.length) {
      tool.steps = steps;
      args = { steps };
    }
  }
  if (name === "update_plan") {
    const steps = (Array.isArray(args.plan) ? args.plan : [])
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
      .map((t) => ({
        title: String(t.step || "").split(/\s+/).filter(Boolean).join(" "),
        status: CLAUDE_TODO_STATUS[String(t.status || "")] ?? "pending",
      }))
      .filter((x) => x.title);
    if (steps.length) {
      tool.steps = steps;
      args = { steps };
    }
  }

  try {
    const r = tools.row(name in CLAUDE_AS_AGY ? shown : name, "", "", args, "", out);
    if (tool.posts) r.detail = tools.boardDetail(tool.posts);
    const refused = tool.status === "failed" ? TOOL_USE_ERROR.exec(out) : null;
    if (refused) {
      const why = refused[1];
      r.detail = why.startsWith("No such tool") ? "no such tool" : clipText(why.split(/\s+/).filter(Boolean).join(" "), 80);
    }
    tool.icon = r.icon;
    tool.act = r.act;
    tool.detail = r.detail;
    tool.doing = tools.sentence(r);
    tool.done = tools.sentence(r);
    tool.summary = r.detail;
  } catch {
    tool.icon = "build";
  }
  return tool;
}

export interface ToolLoc {
  callId: string;
  rawCallId?: string;
  callType?: string;
  callName?: string;
  callAt: number;
  callCrc?: number;
  resultAt?: number;
  resultCrc?: number;
}

export interface JsonlLineHit {
  rec: Record<string, unknown>;
  crc: number;
}

export function readJsonlLineFromBufferWithCrc(buf: Buffer, offset: number): JsonlLineHit | null {
  if (offset < 0 || offset >= buf.length) return null;
  const nl = buf.indexOf(0x0a, offset);
  const end = nl >= 0 ? nl : buf.length;
  const slice = buf.subarray(offset, end);
  const raw = slice.toString("utf8").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { rec: parsed as Record<string, unknown>, crc: crc32(slice) >>> 0 };
  } catch {
    return null;
  }
}

export function readJsonlLineFromBuffer(buf: Buffer, offset: number): Record<string, unknown> | null {
  return readJsonlLineFromBufferWithCrc(buf, offset)?.rec ?? null;
}

export function readJsonlLineAtWithCrc(path: string, offset: number): JsonlLineHit | null {
  if (!path || offset < 0) return null;
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const chunks: Buffer[] = [];
    let pos = offset;
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const nl = buf.subarray(0, n).indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(buf.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
      pos += n;
    }
    const slice = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const raw = slice.toString("utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { rec: parsed as Record<string, unknown>, crc: crc32(slice) >>> 0 };
  } catch {
    return null;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

export function readJsonlLineAt(path: string, offset: number): Record<string, unknown> | null {
  return readJsonlLineAtWithCrc(path, offset)?.rec ?? null;
}

const FINGERPRINT_BYTES = 4096;

function readSliceCrc(fd: number, start: number, len: number): number | null {
  if (len <= 0) return 0;
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, start + got);
    if (n <= 0) return null;
    got += n;
  }
  return crc32(buf) >>> 0;
}

function readPrefixCrc(fd: number, length: number): number | null {
  let acc = 0;
  let pos = 0;
  const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, length)));
  while (pos < length) {
    const want = Math.min(buf.length, length - pos);
    const n = readSync(fd, buf, 0, want, pos);
    if (n <= 0) return null;
    acc = crc32(buf.subarray(0, n), acc) >>> 0;
    pos += n;
  }
  return acc;
}

export abstract class JsonlSession extends Session {
  sidechain = false;
  protected filePath: string | null = null;
  protected offset = 0;
  protected fileDev = 0;
  protected fileIno = 0;
  protected fileCrc = 0;
  protected headLen = 0;
  protected headCrc = 0;
  protected tailStart = 0;
  protected tailLen = 0;
  protected tailCrc = 0;
  protected idx = 0;
  protected openTools = new Map<string, number>();
  protected toolLocs = new Map<number, ToolLoc>();
  protected titleFromFile: string | null = null;

  /** The title actually present in the JSONL transcript file (null when untitled). */
  get rawTitle(): string | null { return this.titleFromFile; }

  constructor(sid: string, source: "claude" | "codex", bridge: SessionHostBridge) {
    super(sid, source, bridge);
  }

  protected resetBase(): void {
    this.steps.clear();
    this.stepTimes.clear();
    this.waveStepBase = -1;
    this.offset = 0;
    this.fileDev = 0;
    this.fileIno = 0;
    this.fileCrc = 0;
    this.headLen = 0;
    this.headCrc = 0;
    this.tailStart = 0;
    this.tailLen = 0;
    this.tailCrc = 0;
    this.idx = 0;
    this.openTools.clear();
    this.toolLocs.clear();
    this.dbItems = [];
    this.stepsVer++;
    this.dbSlimSnap.clear();
  }

  protected sameFile(st: Stats): boolean {
    return this.fileIno !== 0 && st.dev === this.fileDev && st.ino === this.fileIno;
  }

  /** Drop stale offset entry and force the next readDb() to rebuild the index from offset 0. */
  protected invalidateStaleTool(stepIdx: number): void {
    this.toolLocs.delete(stepIdx);
    this.fileIno = 0;
    this.dbStamp = null;
  }

  /** Detect atomic replacement (new inode), truncation, or in-place rewrite before reusing cached byte offsets. */
  protected needsReset(fd: number, st: Stats): boolean {
    if (this.offset === 0) return false;
    if (st.size < this.offset || !this.sameFile(st)) return true;
    if (st.size === this.offset) {
      return readPrefixCrc(fd, this.offset) !== this.fileCrc;
    }
    if (this.headLen > 0 && readSliceCrc(fd, 0, this.headLen) !== this.headCrc) return true;
    if (this.tailLen > 0 && readSliceCrc(fd, this.tailStart, this.tailLen) !== this.tailCrc) return true;
    return false;
  }

  protected recordReadFingerprint(fd: number, st: Stats, data: Buffer, baseOffset: number, consumed: number): void {
    this.fileDev = st.dev;
    this.fileIno = st.ino;
    if (consumed > 0) {
      this.fileCrc = crc32(data.subarray(0, consumed), this.fileCrc) >>> 0;
    }
    const newOffset = baseOffset + consumed;
    if (baseOffset < FINGERPRINT_BYTES && newOffset > 0) {
      const hl = Math.min(FINGERPRINT_BYTES, newOffset);
      if (baseOffset === 0 && consumed >= hl) {
        this.headLen = hl;
        this.headCrc = crc32(data.subarray(0, hl)) >>> 0;
      } else {
        const hc = readSliceCrc(fd, 0, hl);
        if (hc !== null) { this.headLen = hl; this.headCrc = hc; }
      }
    }
    if (newOffset > 0) {
      const tl = Math.min(FINGERPRINT_BYTES, newOffset);
      const ts = newOffset - tl;
      if (ts >= baseOffset && consumed >= tl) {
        this.tailStart = ts;
        this.tailLen = tl;
        this.tailCrc = crc32(data.subarray(ts - baseOffset, consumed)) >>> 0;
      } else {
        const tc = readSliceCrc(fd, ts, tl);
        if (tc !== null) { this.tailStart = ts; this.tailLen = tl; this.tailCrc = tc; }
      }
    }
  }

  protected publicItem(it: Item): Item {
    const keys = Object.keys(it);
    if (!keys.some((k) => k.startsWith("_"))) return it;
    const out: Item = {};
    for (const k of keys) if (!k.startsWith("_")) out[k] = it[k];
    return out;
  }

  protected addStep(kind: number, status: number, items: Item[], ts: number): number {
    this.idx++;
    const idx = this.idx;
    for (const it of items) {
      if (it.ts === undefined) it.ts = ts;
      if (it.ord === undefined) it.ord = idx * 4;
    }
    this.steps.set(idx, { kind, status, size: items.length, items });
    this.stepsVer++;
    this.stepTimes.set(idx, ts);
    return idx;
  }

  protected closeTools(status = 6): void {
    for (const [tid, stepIdx] of [...this.openTools.entries()]) {
      const step = this.steps.get(stepIdx);
      if (step && !DONE.has(step.status)) {
        if (!step.items[0]._nested) step.items[0].tool.status = STEP_STATUS[status];
        delete step.items[0]._use;
        this.steps.set(stepIdx, { ...step, status });
        this.stepsVer++;
      }
      this.openTools.delete(tid);
    }
  }

  protected publish(changed: Set<number>, mtimeSec: number): void {
    if (this.titleFromFile) this.meta.title = this.titleFromFile;
    if (changed.size) this.updated = Math.max(this.updated, mtimeSec);
    const order = sortedIdx(this.steps);
    const retried = retriedErrors(this.steps);
    this.retriedSteps = retried;
    const rawItems: Item[] = [];
    for (const idx of order) {
      if (retried.has(idx)) continue;
      const step = this.steps.get(idx)!;
      // Keep the primary tool at index zero for detail lookups, but publish sibling items in chat order.
      if (step.kind === 132 && step.items.length > 1) rawItems.push(...step.items.toSorted((a, b) => a.ord - b.ord));
      else rawItems.push(...step.items);
    }
    const fresh = new Set<string>();
    for (const idx of changed) {
      for (const it of this.steps.get(idx)?.items ?? []) fresh.add(it.id);
    }
    const nextSnap = new Map<string, string>();
    const pubItems: Item[] = [];
    for (const raw of rawItems) {
      const pub = this.publicItem(raw);
      pubItems.push(pub);
      const prev = fresh.has(pub.id) ? undefined : this.dbSlimSnap.get(pub.id);
      nextSnap.set(pub.id, prev ?? slimDigest(pub));
    }
    this.dbSlimSnap = nextSnap;
    this.dbItems = pubItems;

    let plannerDone = -1;
    let userSteps = 0;
    for (const idx of order) {
      const s = this.steps.get(idx)!;
      if (s.kind === 15 && DONE.has(s.status)) plannerDone = idx;
      if (s.kind === 14) userSteps++;
    }
    this.plannerDone = plannerDone;
    this.openPlanner.clear();
    this.userSteps = userSteps;

    const toolName = (idx: number) => {
      const its = this.steps.get(idx)?.items;
      return its?.length && its[0].kind === "tool" ? String(its[0].tool?.name || "") || null : null;
    };
    const lastIdx = order.length ? order[order.length - 1] : null;
    this.lastStep = lastIdx !== null ? [this.steps.get(lastIdx)!.kind, this.steps.get(lastIdx)!.status, toolName(lastIdx)] : null;
    this.running = order.slice(-12).some((idx) => {
      const s = this.steps.get(idx)!;
      return s.kind === 132 && !DONE.has(s.status);
    });
  }

  protected override wantTtft(): void { /* only agy tracks DB TTFT */ }

  override fullItem(itemId: string, detail: true | "board" = true): Item | null {
    const m = /^s(\d+)/.exec(itemId || "");
    if (!m) return null;
    const step = this.steps.get(Number(m[1]));
    if (!step?.items.length) return null;
    const it = step.items[0];
    const use = it._use;
    if (!use) return this.publicItem(it);
    return {
      ...this.publicItem(it),
      tool: claudeTool(use.name, use.input, step.status, use.result, use.use_result, detail),
    };
  }
}
