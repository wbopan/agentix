// Claude Code conversation session & subagent reader (port of runner/runner.py ClaudeSession & ClaudeSubagent).

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { readJson } from "../env/fsx";
import { HOME } from "../env/paths";
import { boardInput } from "../transcript/board";
import { extractSentAtMessageId } from "../transcript/messaging";
import { type SessionHostBridge } from "../transcript/session";
import { isCompactCommand, STEP_TYPE_CHECKPOINT, stripNoReplyLines, type Item } from "../transcript/shape";
import { commandBgTitle } from "../transcript/shell";
import { clipText, imageMeta, LEADING_HANDOFF, mimeExt, sniffMime, stripCliHints, stripHiddenBlocks } from "../transcript/text";
import { claudeProjectDir } from "./claude";
import { isoSeconds } from "./codex-rollout";
import { splitModel } from "./common";
import { claudeResultText, claudeTool, JsonlSession, readJsonlLineAtWithCrc } from "./jsonl-session";

const CLAUDE_PROJECTS = join(HOME, ".claude", "projects");
const CLAUDE_HIDDEN_USER = /^\s*<(command-name|command-message|local-command-stdout|local-command-caveat|system-reminder|bash-input|bash-stdout|task-notification)>/;
const CLAUDE_ATTACHMENT_TEXT = /^Attachment .+ saved to \/\S+/;
const CLAUDE_SENT_AT_END = /<sent-at>[^<]*<\/sent-at>(?:\s*<agentix-reminder>[\s\S]*?<\/agentix-reminder>)?\s*$/;
const CLAUDE_SENT_AT_BOUNDARY = /<sent-at>[^<]*<\/sent-at>(?:\s*<agentix-reminder>[\s\S]*?<\/agentix-reminder>)?/g;
const AGENTIX_LOAD = /mcp__(?:plugin_[\w-]*_|claude_ai_)?agentix__/;
const SUB_TOOL_USE = /"type": ?"tool_use"/g;
const BG_TERMINAL = new Set(["completed", "failed", "killed", "stopped", "canceled", "cancelled", "error"]);
const BG_BASH_RE = /^Command (?:running in background with ID:|did not complete within its [^\n]*moved to the background \(ID:)\s*([A-Za-z0-9_-]+)/;
const BG_MON_RE = /^Monitor[^\n]*?\b(?:ID|task[_ ]?id):\s*([A-Za-z0-9_-]+)/i;
const SUB_IDLE = 15 * 60;

type VisibleBlock = ["text", string] | ["image", number, string, Record<string, unknown>];

function hasRunnerSentAt(text: string): boolean {
  if (!text || !text.includes("<sent-at>")) return false;
  const body = text.includes("<agentix-handoff>") ? text.replace(LEADING_HANDOFF, "") : text;
  return CLAUDE_SENT_AT_END.test(body);
}

export function splitClaudeUserGroups(
  visibleBlocks: VisibleBlock[],
  merged = false,
): Array<[string[], Array<[number, string, Record<string, unknown>]>]> {
  const sentAtBlocks = visibleBlocks.filter((b) => b[0] === "text" && hasRunnerSentAt(b[1])).length;
  if (!merged && sentAtBlocks < 2) {
    const texts = visibleBlocks.filter((b): b is ["text", string] => b[0] === "text").map((b) => b[1]);
    const media = visibleBlocks
      .filter((b): b is ["image", number, string, Record<string, unknown>] => b[0] === "image")
      .map((b): [number, string, Record<string, unknown>] => [b[1], b[2], b[3]]);
    return texts.length || media.length ? [[texts, media]] : [];
  }

  const groups: Array<[string[], Array<[number, string, Record<string, unknown>]>]> = [];
  let curTexts: string[] = [];
  let curMedia: Array<[number, string, Record<string, unknown>]> = [];
  for (const blk of visibleBlocks) {
    if (blk[0] === "text") {
      const t = blk[1];
      const isAttachment = !hasRunnerSentAt(t) && CLAUDE_ATTACHMENT_TEXT.test(t);
      const startsNew = merged ? !isAttachment : hasRunnerSentAt(t);
      if (startsNew && (curTexts.length || curMedia.length)) {
        groups.push([curTexts, curMedia]);
        curTexts = [];
        curMedia = [];
      }
      curTexts.push(t);
    } else {
      curMedia.push([blk[1], blk[2], blk[3]]);
    }
  }
  if (curTexts.length || curMedia.length) groups.push([curTexts, curMedia]);

  if (merged && groups.length === 1 && groups[0][0].length === 1 && !groups[0][1].length) {
    const txt = groups[0][0][0];
    if (txt.includes("<sent-at>")) {
      let prefixEnd = 0;
      if (txt.includes("<agentix-handoff>")) {
        const hm = LEADING_HANDOFF.exec(txt);
        if (hm) prefixEnd = hm[0].length;
      }
      const matches = [...txt.slice(prefixEnd).matchAll(CLAUDE_SENT_AT_BOUNDARY)];
      if (matches.length >= 2) {
        const parts: string[] = [];
        let pos = 0;
        for (const mo of matches) {
          const end = prefixEnd + (mo.index ?? 0) + mo[0].length;
          const chunk = txt.slice(pos, end).trim();
          if (chunk) parts.push(chunk);
          pos = end;
        }
        const tail = txt.slice(pos).trim();
        if (tail) parts.push(tail);
        if (parts.length >= 2) return parts.map((p) => [[p], []]);
      }
    }
  }
  return groups;
}

interface AgentRec {
  name: string;
  tool: string;
  since: number;
  bg: boolean;
  live: boolean;
  reported: number;
}

const SUB_COUNTS_MAX = 500;
const subCountsCache = new Map<string, [number, number, string | null]>();
function setSubCountsCache(key: string, value: [number, number, string | null]): void {
  if (subCountsCache.has(key)) subCountsCache.delete(key);
  subCountsCache.set(key, value);
  while (subCountsCache.size > SUB_COUNTS_MAX) {
    const oldest = subCountsCache.keys().next().value;
    if (oldest === undefined) break;
    subCountsCache.delete(oldest);
  }
}

export class ClaudeSession extends JsonlSession {
  protected lines = new Map<number, number>();
  protected mediaIndices = new Map<number, number[]>();
  private subStamp: string | null = null;
  private subStampRaw: Array<[string, number, number]> = [];
  private agentFilesCache: { stamp: string | null; metas: Map<string, Record<string, unknown>>; mtimes: Map<string, number> } | null = null;
  protected agents = new Map<string, AgentRec>();
  private bgTasks = new Map<string, Item>();
  private bgChanged = false;
  private missingScanAt = 0;

  constructor(sid: string, bridge: SessionHostBridge, cwd: string | null = null, account?: string | null, model?: string | null) {
    super(sid, "claude", bridge);
    this.cwd = cwd;
    this.account = account || "claude-code";
    if (model && splitModel(model)[0] !== "default") this.model = model;
  }

  protected resolveDbPath(throttleMissing: boolean): string {
    if (this.filePath && existsSync(this.filePath)) return this.filePath;
    let p = join(claudeProjectDir(this.cwd || HOME), `${this.id}.jsonl`);
    if (!existsSync(p)) {
      const nowMs = Date.now();
      const active = this.turn || this.loaded || this.pending.length > 0;
      if (!throttleMissing || active || nowMs - this.missingScanAt >= 10_000) {
        this.missingScanAt = nowMs;
        try {
          for (const d of readdirSync(CLAUDE_PROJECTS)) {
            const cand = join(CLAUDE_PROJECTS, d, `${this.id}.jsonl`);
            if (existsSync(cand)) { p = cand; break; }
          }
        } catch { /* ignore */ }
      }
    }
    this.filePath = p;
    return p;
  }

  override get dbPath(): string {
    return this.resolveDbPath(false);
  }

  override peekDbPath(): string {
    return this.filePath || join(claudeProjectDir(this.cwd || HOME), `${this.id}.jsonl`);
  }

  clearRuntimeState(): void {
    this.bgTasks.clear();
    for (const a of this.agents.values()) a.live = false;
  }

  private reset(): void {
    this.resetBase();
    this.lines.clear();
    this.mediaIndices.clear();
    this.agents.clear();
    this.bgTasks.clear();
    this.bgChanged = false;
    this.bgClearedAt = 0;
    this.agentFilesCache = null;
  }

  protected static userBlocks(m: Record<string, unknown>): Item[] {
    let content: unknown;
    if (m.type === "attachment") {
      const a = m.attachment && typeof m.attachment === "object" ? (m.attachment as Record<string, unknown>) : null;
      const origin = a?.origin && typeof a.origin === "object" ? (a.origin as { kind?: unknown }) : null;
      if (
        !(
          a &&
          a.type === "queued_command" &&
          a.humanTurn === true &&
          a.commandMode === "prompt" &&
          origin?.kind === "human"
        )
      ) {
        return [];
      }
      content = a.prompt;
    } else {
      const msg = m.message && typeof m.message === "object" ? (m.message as { content?: unknown }) : null;
      content = msg?.content;
    }
    if (typeof content === "string") return [{ type: "text", text: content }];
    return Array.isArray(content) ? (content as Item[]) : [];
  }

  // Parse into a disposable session so discovery cannot advance the live cursor.
  createCatalogPreview(): (row: Record<string, unknown>) => Item | undefined {
    const probe = new ClaudeSession(this.id, this.bridge, this.cwd, this.account);
    return row => {
      if (row.isSidechain) return;
      if (row.type === "assistant") probe.assistantLine(row, isoSeconds(row.timestamp), -1, 0, new Set());
      else if (row.type === "user" || row.type === "attachment") probe.userLine(row, isoSeconds(row.timestamp), 0, 0, new Set());
      else return;
      return probe.steps.values().next().value?.items[0];
    };
  }

  protected userLine(m: Record<string, unknown>, ts: number, at: number, lineCrc: number, changed: Set<number>): void {
    const blocks = ClaudeSession.userBlocks(m);
    if (!blocks.length) return;
    const steer = m.type === "attachment";
    const merged = Boolean(m.mergedSendUuids);
    const texts: string[] = [];
    const visibleBlocks: VisibleBlock[] = [];
    let imgIdx = 0;

    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "tool_result") {
        const stepIdx = this.openTools.get(b.tool_use_id);
        this.openTools.delete(b.tool_use_id);
        if (stepIdx === undefined) continue;
        const step = this.steps.get(stepIdx);
        if (!step) continue;
        const status = b.is_error ? 7 : 3;
        const use = step.items[0]._use;
        delete step.items[0]._use;
        if (use.name === "Agent" || use.name === "Task") {
          this.agentResult(b.tool_use_id, use, b.content, ts);
        } else {
          this.bgResult(use, b.content, m.toolUseResult, stepIdx, ts, Boolean(b.is_error));
        }
        step.items[0].tool = claudeTool(use.name, use.input, status, b.content, m.toolUseResult);
        const loc = this.toolLocs.get(stepIdx);
        if (loc) { loc.resultAt = at; loc.resultCrc = lineCrc; }
        this.steps.set(stepIdx, { kind: step.kind, status, size: step.size + 1, items: step.items });
        this.stepsVer++;
        changed.add(stepIdx);
      } else if (b.type === "text") {
        const t = String(b.text || "");
        texts.push(t);
        if (!CLAUDE_HIDDEN_USER.test(t)) visibleBlocks.push(["text", t]);
      } else if (b.type === "image") {
        const src = b.source ?? {};
        let meta: Record<string, unknown> = {};
        try { meta = imageMeta(Buffer.from(String(src.data || ""), "base64")); } catch { meta = {}; }
        visibleBlocks.push(["image", imgIdx, String(src.media_type || "image/png"), meta]);
        imgIdx++;
      }
    }

    if (m.isMeta || m.isCompactSummary || m.isVisibleInTranscriptOnly) return;
    const reports = texts.filter((t) => t.trimStart().startsWith("<task-notification>"));
    const subFlags = reports.map((t) => this.agentReport(t, ts, changed));
    reports.forEach((t, i) => {
      if (!subFlags[i] && this.bgReport(t)) this.bgChanged = true;
    });
    const originObj = m.origin && typeof m.origin === "object" ? (m.origin as { kind?: unknown }) : null;
    if (reports.length && !subFlags.some(Boolean) && originObj?.kind === "task-notification") {
      this.closeTools();
      const sIdx = this.addStep(14, 3, [{ id: `s${this.idx + 1}`, kind: "wake", text: "", source: "task" }], ts);
      this.lines.set(sIdx, at);
      changed.add(sIdx);
    }

    let emitted = 0;
    for (const [gTexts, gMedia] of splitClaudeUserGroups(visibleBlocks, merged)) {
      const rawText = gTexts.join("\n").trim();
      const messageId = extractSentAtMessageId(rawText);
      const text = stripHiddenBlocks(rawText);
      if (text.startsWith("[Request interrupted by user")) continue;
      if (!text && !gMedia.length) continue;
      if (!gMedia.length && isCompactCommand(text)) continue;
      if (!steer && emitted === 0) this.closeTools();
      const nextIdx = this.idx + 1;
      const item: Item = { id: `s${nextIdx}`, kind: "user", text };
      if (messageId) item.message_id = messageId;
      if (steer || emitted > 0) item.turn_start = false;
      if (gMedia.length) {
        const base = `/v1/sessions/${encodeURIComponent(this.id)}/media/s${nextIdx}`;
        item.media = gMedia.map(([, mt, meta], i) => ({
          id: `s${nextIdx}-${i}`,
          name: `image-${i + 1}.${mimeExt(mt)}`,
          mime: mt,
          url: `${base}/${i}`,
          thumbUrl: `${base}/${i}`,
          ...meta,
        }));
        item.attachments = item.media.map((x: Item) => x.name);
        this.mediaIndices.set(nextIdx, gMedia.map(([imgI]) => imgI));
      }
      const sIdx = this.addStep(14, 3, boardInput(item, this.id), ts);
      this.lines.set(sIdx, at);
      changed.add(sIdx);
      emitted++;
    }
  }

  private assistantLine(m: Record<string, unknown>, ts: number, at: number, lineCrc: number, changed: Set<number>): void {
    const msg = (m.message && typeof m.message === "object" ? m.message : {}) as { content?: unknown; stop_reason?: unknown };
    const content = Array.isArray(msg.content) ? msg.content : [];
    if (m.isApiErrorMessage) {
      const text = claudeResultText(content) || "Error";
      changed.add(this.addStep(17, 3, [{ id: `s${this.idx + 1}`, kind: "error", text }], ts));
      return;
    }
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      const nextIdx = this.idx + 1;
      if (b.type === "thinking" && String(b.thinking || "").trim()) {
        changed.add(this.addStep(15, 3, [{ id: `s${nextIdx}t`, kind: "thought", text: String(b.thinking).trim() }], ts));
      } else if (b.type === "text" && String(b.text || "").trim()) {
        const text = stripNoReplyLines(stripCliHints(String(b.text)));
        if (text) {
          const item: Item = { id: `s${nextIdx}a`, ord: nextIdx * 4 + 1, kind: "agent", text };
          const reason = msg.stop_reason;
          if (reason === "tool_use" || reason === "end_turn") {
            item.phase = reason === "tool_use" ? "commentary" : "final_answer";
          }
          changed.add(this.addStep(15, 3, [item], ts));
        }
      } else if (b.type === "tool_use") {
        const use = { name: String(b.name || "tool"), input: b.input ?? {} };
        if (use.name === "ToolSearch" && AGENTIX_LOAD.test(String(use.input?.query || ""))) continue;
        const item: Item = { id: `s${nextIdx}`, kind: "tool", text: "", tool: claudeTool(use.name, use.input, null), _use: use };
        const stepIdx = this.addStep(132, 1, [item], ts);
        const callId = String(b.id);
        this.openTools.set(callId, stepIdx);
        if (at >= 0) this.toolLocs.set(stepIdx, { callId, callName: use.name, callAt: at, callCrc: lineCrc });
        changed.add(stepIdx);
      }
    }
  }

  override readDb(background = false): boolean {
    const path = this.resolveDbPath(background);
    let st;
    try { st = statSync(path); } catch { return false; }
    const stampKey = `${st.mtimeMs}:${st.size}`;
    const [subKey, subRows] = this.subFilesStamp();
    if (this.sameFile(st) && stampKey === this.dbStamp) {
      if (subKey === this.subStamp) return false;
      const changed = this.pollSubagents(subKey, subRows);
      if (changed.size) this.publish(changed, st.mtimeMs / 1000);
      return changed.size > 0;
    }
    const changed = new Set<number>();
    let data: Buffer;
    let baseOffset = 0;
    let end = 0;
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
      } finally {
        closeSync(fd);
      }
    } catch { return false; }

    let pos = 0;
    while (pos < end) {
      const nl = data.indexOf(0x0a, pos);
      const lineEnd = nl >= 0 && nl < end ? nl : end;
      const at = baseOffset + pos;
      const lineBuf = data.subarray(pos, lineEnd);
      const raw = lineBuf.toString("utf8");
      pos = lineEnd + 1;
      if (!raw.trim()) continue;
      let m: Record<string, unknown>;
      try { m = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
      const t = m.type;
      if (t === "ai-title" || t === "custom-title") {
        const title = (typeof m.customTitle === "string" && m.customTitle) || (typeof m.aiTitle === "string" && m.aiTitle) || "";
        this.titleFromFile = title || this.titleFromFile;
        continue;
      }
      if (m.isSidechain && !this.sidechain) continue;
      const ts = isoSeconds(m.timestamp);
      const lineCrc = crc32(lineBuf) >>> 0;
      if (t === "user" || t === "attachment") this.userLine(m, ts, at, lineCrc, changed);
      else if (t === "assistant") this.assistantLine(m, ts, at, lineCrc, changed);
      else if (t === "system" && m.subtype === "compact_boundary") {
        const nextIdx = this.idx + 1;
        const cm = (m.compactMetadata && typeof m.compactMetadata === "object" ? m.compactMetadata : {}) as { trigger?: unknown; preTokens?: unknown };
        const meta: Record<string, unknown> = {};
        if (cm.trigger === "auto" || cm.trigger === "manual") meta.trigger = cm.trigger;
        if (typeof cm.preTokens === "number" && cm.preTokens > 0) meta.pre_tokens = cm.preTokens;
        const ev: Item = { id: `s${nextIdx}c`, kind: "event", event: "compacted", text: "Context compacted" };
        if (Object.keys(meta).length) ev.meta = meta;
        changed.add(this.addStep(STEP_TYPE_CHECKPOINT, 3, [ev], ts));
      }
      if (ts) this.updated = Math.max(this.updated, ts);
    }

    this.offset += end;
    this.dbStamp = `${st.mtimeMs}:${st.size}`;
    const [nextSubKey, nextSubRows] = this.subFilesStamp();
    for (const c of this.pollSubagents(nextSubKey, nextSubRows)) changed.add(c);
    const bgCh = this.bgChanged;
    this.bgChanged = false;
    if (!changed.size && !bgCh && this.dbItems.length) return false;
    this.publish(changed, st.mtimeMs / 1000);
    if (bgCh) this.dirty = true;
    return true;
  }

  // ---- Subagents & background Bash/Monitor tasks -----------------------------------------------------------------

  subDir(): string {
    return join(dirname(this.dbPath), this.id, "subagents");
  }

  private runningAgents(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [tid, idx] of this.openTools) {
      const name = this.steps.get(idx)?.items[0]?._use?.name;
      if (name === "Agent" || name === "Task") out.set(tid, idx);
    }
    return out;
  }

  private watchedBackground(): Map<string, AgentRec> {
    const t = this.now();
    const out = new Map<string, AgentRec>();
    for (const [aid, a] of this.agents) {
      if (a.live && (!a.reported || t - a.reported < SUB_IDLE)) out.set(aid, a);
    }
    return out;
  }

  private subFilesStamp(): [string | null, Array<[string, number, number]>] {
    if (!this.runningAgents().size && !this.watchedBackground().size) return [null, []];
    const dir = this.subDir();
    try {
      const rows: Array<[string, number, number]> = readdirSync(dir)
        .sort()
        .map((name) => {
          const st = statSync(join(dir, name));
          return [name, st.mtimeMs / 1000, st.size];
        });
      return [JSON.stringify(rows), rows];
    } catch {
      return [null, []];
    }
  }

  private agentFiles(): { metas: Map<string, Record<string, unknown>>; mtimes: Map<string, number> } {
    if (this.agentFilesCache && this.agentFilesCache.stamp === this.subStamp) return this.agentFilesCache;
    const dir = this.subDir();
    const metas = new Map<string, Record<string, unknown>>();
    const mtimes = new Map<string, number>();
    for (const [name, mtime] of this.subStampRaw) {
      if (name.endsWith(".meta.json")) {
        const aid = name.slice("agent-".length, -".meta.json".length);
        const data = readJson<Record<string, unknown> | null>(join(dir, name), null);
        if (data) metas.set(aid, data);
      } else if (name.endsWith(".jsonl")) {
        mtimes.set(name.slice("agent-".length, -".jsonl".length), mtime);
      }
    }
    this.agentFilesCache = { stamp: this.subStamp, metas, mtimes };
    return this.agentFilesCache;
  }

  private pollSubagents(stampKey: string | null, rows: Array<[string, number, number]>): Set<number> {
    this.subStamp = stampKey;
    this.subStampRaw = rows;
    const running = this.runningAgents();
    if (!running.size || !stampKey) return new Set();
    const { metas, mtimes } = this.agentFiles();
    const dir = this.subDir();
    const changed = new Set<number>();

    for (const [tid, stepIdx] of running) {
      let top: string | null = null;
      for (const [aid, m] of metas) if (m.toolUseId === tid) { top = aid; break; }
      if (!top) continue;
      const under = new Set<string>([top]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [aid, m] of metas) {
          if (!under.has(aid) && typeof m.parentAgentId === "string" && under.has(m.parentAgentId)) { under.add(aid); grew = true; }
        }
      }
      const files = [...under].filter((a) => mtimes.has(a));
      if (!files.length) continue;
      const newest = files.reduce((a, b) => (mtimes.get(a)! >= mtimes.get(b)! ? a : b));
      let count = 0;
      let latest: string | null = null;
      for (const a of files) {
        const [n, last] = this.subTail(join(dir, `agent-${a}.jsonl`), a === newest);
        count += n;
        if (a === newest) latest = last;
      }
      const tool = this.steps.get(stepIdx)!.items[0].tool;
      const sub = { steps: count, doing: latest || "", at: mtimes.get(newest) };
      if (JSON.stringify(tool.sub) === JSON.stringify(sub)) continue;
      tool.sub = sub;
      if (latest) tool.detail = tool.summary = latest;
      tool.act = ["Run subagent", "Run subagent"];
      if (latest) tool.doing = `Subagent: ${latest}`;
      changed.add(stepIdx);
    }
    return changed;
  }

  private subTail(path: string, want: boolean): [number, string | null] {
    let size: number;
    try { size = statSync(path).size; } catch { return [0, null]; }
    const seen = subCountsCache.get(path);
    if (seen && seen[0] === size && (!want || seen[2] !== null)) return [seen[1], want ? seen[2] || null : null];
    let count = 0;
    let tailBuf: Buffer;
    try {
      const fd = openSync(path, "r");
      try {
        if (seen && seen[0] <= size) {
          const delta = Buffer.allocUnsafe(size - seen[0]);
          const n = delta.length ? readSync(fd, delta, 0, delta.length, seen[0]) : 0;
          count = seen[1] + (delta.subarray(0, n).toString("utf8").match(SUB_TOOL_USE)?.length ?? 0);
        } else {
          const all = readFileSync(path, "utf8");
          count = all.match(SUB_TOOL_USE)?.length ?? 0;
        }
        if (!want) {
          setSubCountsCache(path, [size, count, seen && seen[0] === size ? seen[2] : null]);
          return [count, null];
        }
        const start = Math.max(0, size - 65536);
        tailBuf = Buffer.allocUnsafe(size - start);
        const n = tailBuf.length ? readSync(fd, tailBuf, 0, tailBuf.length, start) : 0;
        tailBuf = tailBuf.subarray(0, n);
      } finally {
        closeSync(fd);
      }
    } catch { return [0, null]; }

    let lastLine = "";
    const lines = tailBuf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let m: { type?: unknown; message?: { content?: unknown } };
      try { m = JSON.parse(lines[i]) as typeof m; } catch { continue; }
      if (m.type !== "assistant") continue;
      const content = Array.isArray(m.message?.content) ? m.message.content : [];
      for (let j = content.length - 1; j >= 0; j--) {
        const b = content[j];
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_use") {
          const t = claudeTool(String(b.name || "tool"), b.input ?? {}, null);
          lastLine = clipText(String(t.doing || t.summary || t.name), 160);
          setSubCountsCache(path, [size, count, lastLine]);
          return [count, lastLine];
        }
        if (b.type === "thinking" || b.type === "text") {
          const firstLine = String(b.thinking || b.text || "").trim().split("\n")[0] || "";
          const text = firstLine.split(/\s+/).filter(Boolean).join(" ");
          if (text) {
            lastLine = clipText(text, 160);
            setSubCountsCache(path, [size, count, lastLine]);
            return [count, lastLine];
          }
        }
      }
    }
    setSubCountsCache(path, [size, count, lastLine]);
    return [count, lastLine || null];
  }

  private agentResult(tid: string, use: Record<string, unknown>, content: unknown, ts: number): void {
    const text = Array.isArray(content) ? claudeResultText(content) : String(content || "");
    const m = /agentId: ?([\w-]+)/.exec(text);
    if (!m) return;
    const args = (use.input && typeof use.input === "object" ? use.input : {}) as Record<string, unknown>;
    const name = String(args.description || args.subagent_type || "Subagent").trim().slice(0, 60);
    const bg = text.includes("Async agent launched");
    const old = this.agents.get(m[1]);
    this.agents.set(m[1], { name: old?.name || name, tool: tid, since: old?.since || ts, bg, live: bg, reported: 0 });
  }

  private agentReport(text: string, ts: number, changed: Set<number>): boolean {
    const aid = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]?.trim() || "";
    const a = this.agents.get(aid);
    if (!a) return false;
    a.reported = ts || this.now();
    const status = /<status>([^<]+)<\/status>/.exec(text)?.[1]?.trim() || "";
    let body = /<result>([\s\S]*?)(?:<\/result>|$)/.exec(text)?.[1]?.trim() || "";
    if (!body) body = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim() || status;
    changed.add(
      this.addStep(
        101,
        3,
        [{ id: `s${this.idx + 1}`, kind: "inbox", text: body, sender: a.name, subagent: true, conversation: `${this.id}~${aid}` }],
        ts,
      ),
    );
    return true;
  }

  private bgResult(use: Record<string, unknown>, content: unknown, useResult: unknown, stepIdx: number, ts: number, isError: boolean): void {
    const name = String(use.name || "");
    const args = (use.input && typeof use.input === "object" ? use.input : {}) as Record<string, unknown>;
    if (["TaskStop", "KillShell", "KillBash"].includes(name)) {
      const tid = String(args.task_id || args.shell_id || args.id || "").trim();
      if (tid && this.bgTasks.delete(tid)) this.bgChanged = true;
      return;
    }
    if (isError || (name !== "Bash" && name !== "Monitor")) return;
    let tid: string | null = null;
    if (useResult && typeof useResult === "object") {
      const ur = useResult as Record<string, unknown>;
      const rawTid = ur.backgroundTaskId || (name === "Monitor" ? ur.taskId : null);
      tid = rawTid ? String(rawTid) : null;
    }
    if (!tid) {
      const text = (Array.isArray(content) ? claudeResultText(content) : String(content || "")).trimStart();
      const m = (name === "Monitor" ? BG_MON_RE : BG_BASH_RE).exec(text);
      if (m) tid = m[1];
    }
    if (!tid) return;
    const desc = String(args.description || "").split(/\s+/).filter(Boolean).join(" ").trim();
    const title = desc ? clipText(desc, 60) : commandBgTitle(args.command);
    this.bgTasks.set(String(tid), { id: String(tid), kind: "task", title, since: ts || this.now(), step_id: `s${stepIdx}` });
    this.bgChanged = true;
  }

  private bgReport(text: string): boolean {
    const tid = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]?.trim() || "";
    if (!tid || !this.bgTasks.has(tid)) return false;
    const status = (/<status>([^<]+)<\/status>/.exec(text)?.[1] || "").trim().toLowerCase();
    if (!status || BG_TERMINAL.has(status)) {
      this.bgTasks.delete(tid);
      return true;
    }
    return false;
  }

  override get hasSubagents(): boolean {
    return !this.sidechain && (this.agents.size > 0 || this.runningAgents().size > 0);
  }

  private liveBackground(mtimes?: Map<string, number>): Map<string, AgentRec> {
    const watched = this.watchedBackground();
    if (!watched.size) return new Map();
    const mt = mtimes ?? this.agentFiles().mtimes;
    const t = this.now();
    const out = new Map<string, AgentRec>();
    for (const [aid, a] of watched) {
      const mtime = mt.get(aid) ?? 0;
      if (t - Math.max(mtime, a.since || 0) > SUB_IDLE) a.live = false;
      else if (!a.reported || mtime > a.reported + 1) out.set(aid, a);
    }
    return out;
  }

  override liveSubagents(): Item[] {
    if (!this.hasSubagents) return [];
    const running = this.runningAgents();
    const watched = this.watchedBackground();
    if (!running.size && !watched.size) return [];
    const { metas, mtimes } = this.agentFiles();
    const byTool = new Map<string, string>();
    for (const [aid, m] of metas) if (m.toolUseId) byTool.set(String(m.toolUseId), aid);
    const out: Item[] = [];
    for (const [tid, stepIdx] of running) {
      const item = this.steps.get(stepIdx)!.items[0];
      const args = item._use?.input ?? {};
      const sub = item.tool?.sub ?? {};
      const name = String(args.description || args.subagent_type || "Subagent").trim().slice(0, 60);
      const aid = byTool.get(tid);
      out.push({
        id: tid,
        name,
        conversation: aid ? `${this.id}~${aid}` : null,
        doing: sub.doing || "",
        steps: sub.steps || 0,
        since: this.stepTimes.get(stepIdx) || item.ts,
      });
    }
    for (const [aid, a] of this.liveBackground(mtimes)) {
      const [n, last] = this.subTail(join(this.subDir(), `agent-${aid}.jsonl`), true);
      out.push({ id: aid, name: a.name, conversation: `${this.id}~${aid}`, doing: last || "", steps: n, since: a.since });
    }
    return out;
  }

  override get backgroundTasks(): Item[] {
    if (!this.bgTasks.size && (this.sidechain || (!this.hasSubagents) || (!this.runningAgents().size && !this.watchedBackground().size))) {
      return [];
    }
    if (this.hostDeadForBg()) return [];
    const cutoff = this.bgCutoff();
    const out: Item[] = [];
    if (!this.sidechain) {
      for (const sub of this.liveSubagents()) {
        if (cutoff && (sub.since || 0) <= cutoff) continue;
        out.push({ id: sub.id, kind: "subagent", title: sub.name, since: sub.since, conversation: sub.conversation });
      }
    }
    const t = this.now();
    for (const [tid, task] of [...this.bgTasks.entries()]) {
      const since = Number(task.since || 0);
      if ((cutoff && since <= cutoff) || t - since > 24 * 3600) {
        this.bgTasks.delete(tid);
        continue;
      }
      if (t - since > 2 * 3600) continue;
      out.push({ ...task });
    }
    return out;
  }

  override get recycleHeld(): boolean {
    if (this.question) return true;
    let hasLiveAgent = false;
    if (!this.sidechain) {
      if (this.runningAgents().size) hasLiveAgent = true;
      else for (const a of this.agents.values()) if (a.live && !a.reported) { hasLiveAgent = true; break; }
    }
    if (!hasLiveAgent && !this.bgTasks.size) return false;
    if (this.hostDeadForBg()) return false;
    const cutoff = this.bgCutoff();
    if (!this.sidechain) {
      if (this.runningAgents().size) return true;
      for (const a of this.agents.values()) {
        if (a.live && !a.reported && !(cutoff && (a.since || 0) <= cutoff)) return true;
      }
    }
    const t = this.now();
    for (const [tid, task] of [...this.bgTasks.entries()]) {
      const since = Number(task.since || 0);
      if ((cutoff && since <= cutoff) || t - since > 24 * 3600) {
        this.bgTasks.delete(tid);
        continue;
      }
      return true;
    }
    return false;
  }

  override fullItem(itemId: string, detail: true | "board" = true): Item | null {
    const m = /^s(\d+)/.exec(itemId || "");
    if (!m) return null;
    const stepIdx = Number(m[1]);
    const step = this.steps.get(stepIdx);
    if (!step?.items.length) return null;
    const it = step.items[0];
    if (it._use) return super.fullItem(itemId, detail);
    const loc = this.toolLocs.get(stepIdx);
    if (!loc) return this.publicItem(it);
    const path = this.dbPath;
    try {
      const st = statSync(path);
      if (this.fileIno !== 0 && (!this.sameFile(st) || st.size < this.offset)) return this.publicItem(it);
    } catch {
      return this.publicItem(it);
    }
    const callHit = readJsonlLineAtWithCrc(path, loc.callAt);
    if (!callHit || (loc.callCrc !== undefined && callHit.crc !== loc.callCrc)) {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    const callRec = callHit.rec;
    if (callRec.type !== "assistant") {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    const msg = callRec.message && typeof callRec.message === "object" ? (callRec.message as { content?: unknown }) : null;
    const content = Array.isArray(msg?.content) ? (msg!.content as Item[]) : [];
    const callBlock = content.find(
      (b) => b && typeof b === "object" && b.type === "tool_use" && String(b.id) === loc.callId && (!loc.callName || String(b.name || "tool") === loc.callName),
    );
    if (!callBlock) {
      this.invalidateStaleTool(stepIdx);
      return this.publicItem(it);
    }
    let result: unknown = null;
    let useResult: unknown = null;
    if (loc.resultAt !== undefined) {
      const resHit = readJsonlLineAtWithCrc(path, loc.resultAt);
      if (!resHit || (loc.resultCrc !== undefined && resHit.crc !== loc.resultCrc)) {
        this.invalidateStaleTool(stepIdx);
        return this.publicItem(it);
      }
      const resRec = resHit.rec;
      const resBlock = ClaudeSession.userBlocks(resRec).find(
        (b) => b && typeof b === "object" && b.type === "tool_result" && String(b.tool_use_id) === loc.callId,
      );
      if (!resBlock) {
        this.invalidateStaleTool(stepIdx);
        return this.publicItem(it);
      }
      result = resBlock.content;
      useResult = resRec.toolUseResult ?? null;
    }
    return {
      ...this.publicItem(it),
      tool: claudeTool(String(callBlock.name || "tool"), callBlock.input ?? {}, step.status, result, useResult, detail),
    };
  }

  override mediaBytes(stepIdx: number, mediaIdx: number): [Buffer, string] {
    const at = this.lines.get(stepIdx);
    if (at === undefined) throw new Error("step not found");
    const fd = openSync(this.dbPath, "r");
    let line = "";
    try {
      const chunks: Buffer[] = [];
      let pos = at;
      const buf = Buffer.allocUnsafe(65536);
      while (true) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) break;
        const nl = buf.subarray(0, n).indexOf(0x0a);
        if (nl >= 0) { chunks.push(Buffer.from(buf.subarray(0, nl))); break; }
        chunks.push(Buffer.from(buf.subarray(0, n)));
        pos += n;
      }
      line = Buffer.concat(chunks).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const m = JSON.parse(line);
    const images = ClaudeSession.userBlocks(m).filter((b) => b && typeof b === "object" && b.type === "image");
    const indices = this.mediaIndices.get(stepIdx);
    const actual = indices ? indices[mediaIdx] : mediaIdx;
    if (actual === undefined || actual < 0 || actual >= images.length) throw new Error("media not found");
    const src = images[actual].source ?? {};
    const data = Buffer.from(String(src.data || ""), "base64");
    return [data, String(src.media_type || sniffMime(data))];
  }

  getAgentRec(agentId: string): AgentRec | undefined {
    return this.agents.get(agentId);
  }
}

export class ClaudeSubagent extends ClaudeSession {
  readonly parent: ClaudeSession;
  readonly agentId: string;

  constructor(sid: string, parent: ClaudeSession) {
    super(sid, parent.bridge, parent.cwd);
    this.sidechain = true;
    this.parent = parent;
    this.agentId = sid.split("~", 2)[1] || "";
    this.meta = { parent: parent.id, title: this.subagentName() };
  }

  private subagentName(): string {
    const a = this.parent.getAgentRec(this.agentId);
    if (a) return a.name;
    const meta = readJson<Record<string, unknown> | null>(join(this.parent.subDir(), `agent-${this.agentId}.meta.json`), null);
    if (meta) return String(meta.description || meta.agentType || "Subagent").slice(0, 60);
    return "Subagent";
  }

  override get dbPath(): string {
    return join(this.parent.subDir(), `agent-${this.agentId}.jsonl`);
  }

  protected override resolveDbPath(): string {
    return this.dbPath;
  }

  override peekDbPath(): string {
    return this.dbPath;
  }

  override subDir(): string {
    return dirname(this.dbPath);
  }

  protected override userLine(m: Record<string, unknown>, ts: number, at: number, lineCrc: number, changed: Set<number>): void {
    const first = !this.steps.size;
    super.userLine(m, ts, at, lineCrc, changed);
    if (first && this.steps.size) {
      const minIdx = Math.min(...this.steps.keys());
      for (const it of this.steps.get(minIdx)!.items) {
        if (it.kind === "user") {
          it.kind = "inbox";
          it.sender = this.bridge.board.get(this.parent.id) || this.parent.title || "Claude";
          delete it.media;
          delete it.attachments;
        }
      }
    }
  }

  protected override publish(changed: Set<number>, mtimeSec: number): void {
    super.publish(changed, mtimeSec);
    this.meta.title = this.subagentName();
  }
}
