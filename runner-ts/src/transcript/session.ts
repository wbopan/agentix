// Engine-neutral Session base class (and Antigravity SQLite DB reader).
// Single-threaded port of runner/runner.py Session: drops the load_db/apply_db lock split and applies PR #26
// (idle sessions with background tasks stay pose="idle").

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Msg } from "../engines/agy-proto";
import { QUIET_TOOLS, stepItems } from "../engines/agy-steps";
import { agyGeneratorMetadata, agyTrajectorySteps, withDb, withDbInfo } from "../engines/sqlite";
import { log } from "../env/log";
import { AGY_CLI } from "../env/paths";
import { boardInput } from "./board";
import * as messaging from "./messaging";
import {
  commentaryIds,
  DONE,
  dropMidTurnNoReply,
  explicitCutoffIndex,
  isNoReply,
  resolveModelId,
  retriedErrors,
  selectPageItems,
  silentTurnSteps,
  sortedIdx,
  stripNoReplyLines,
  taskWakeSteps,
  type Item,
  type Step,
  type Steps,
  type StreamState,
} from "./shape";
import { toolBgTitle } from "./shell";
import { checklistProgress, itemFallbackLabel, short, slimItem, sniffMime, stripCliHints, withinDir } from "./text";

export const LIVE_STREAM_ORD = 2_000_000_000;
export const ANSWERED_AFTER = 10;
export const STREAM_QUIET = 6;
export const LIVE_FLUSH_INTERVAL_MS = 125;

export interface AcpHostView {
  alive(): boolean;
  readonly started: number;
  readonly stopped: boolean;
  readonly generation: number;
  readonly activePrompts: Map<string, number>;
}

export interface SessionHostBridge {
  now(): number;
  readonly agyDir: string;
  readonly sessions: Map<string, Session>;
  readonly children: Map<string, string[]>;
  readonly board: Map<string, string>;
  readonly boardWakes: Map<string, number>;
  readonly boardWakeTitles: Map<string, string>;
  readonly boardExplicit: Set<string>;
  readonly boardExplicitOrigin: Set<string>;
  readonly claudeIds: Set<string>;
  readonly models: Item[] | null;
  readonly defaultModel: string | null;
  readonly claudeModels: Item[] | null;
  readonly claudeDefault: string | null;
  readonly codexModels: Item[] | null;
  readonly codexDefault: string | null;
  nextLiveSeq(): number;
  orgSession(sid: string): Record<string, any>;
  setOrgModel(sid: string, model: string): void;
  acpKey(sid: string): string;
  agyAccountOf(sid: string): string;
  hostAcpFor(session: Session): AcpHostView | null;
  sessionNotifyFields(sid: string, updated: number): [number, number | null, number | null];
  sessionArtifacts(sid: string, refresh: boolean): Item[];
  noticeSnapshot(sid: string): unknown;
  emit(event: string, payload: Record<string, unknown>): void;
  recordTelemetry(kind: string, data: Record<string, unknown>): void;
  wake(): void;
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableJson).join(",") + "]";
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableJson((v as Record<string, unknown>)[k])).join(",") + "}";
}

function parseSeconds(text: unknown): number {
  const n = Number.parseFloat(String(text || "0").replace(/s$/, ""));
  return Number.isFinite(n) ? n : 0;
}

function stampOf(text: unknown): number | null {
  if (typeof text !== "string" || !text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export class Session {
  readonly id: string;
  source: string;
  readonly bridge: SessionHostBridge;

  meta: Record<string, any> = {};
  cwd: string | null = null;
  account = "antigravity";
  steps: Steps = new Map();
  stepTimes = new Map<number, number>();
  retriedSteps = new Set<number>();
  dbItems: Item[] = [];
  protected stepsVer = 0;
  private stepsCache: { items: Item[]; steps: Steps; size: number; ver: number; val: [Set<number>, number[], number, number[]] } | null = null;
  private foldedTranscript: { items: Item[]; key: string; ids: Set<string> } | null = null;
  private savedMidsCache: { items: Item[]; mids: Set<string> } | null = null;

  dbStamp: unknown = null;
  updated = 0;
  protected plannerFinishedAt: number | null = null;
  plannerDone = -1;
  openPlanner = new Set<string>();
  dbSlimSnap = new Map<string, string>();
  tailGroup = 0;
  userSteps = 0;

  ttft = new Map<number, Record<string, unknown>>();
  ttftAsked = new Set<number>();
  lastSend = 0;
  stoppedAt = 0;
  lastStart: { at: number; secs: number; kind: string } | null = null;
  seenUserStep = 0;
  prevTurn = false;
  turnDroppedAt = 0;
  lastStep: [number, number, string | null] | null = null;
  running = false;
  bgClearedAt = 0;

  tail: Item[] = [];
  tailOpen = false;
  waveStepBase = -1;
  pending: Item[] = [];
  sent = new Map<string, Item>();

  loadedIn: string | null = null;
  loadedHost: AcpHostView | null = null;
  releasing = false;
  used = 0;
  loadedGen = 0;
  loading = false;
  pendingModel: string | null = null;

  compacting = false;
  compactSteps = new Set<number>();
  compactScheduled = false;
  compactLastAt = 0;
  compactCooldownUntil = 0;
  compactLastUserSteps = -1;
  compactLastPlannerDone = -1;

  loadedAt = 0;
  replayUntil = 0;
  replayConfirmed = false;
  turn = false;
  inflight = 0;
  stream: StreamState | null = null;
  queue: Item[] = [];
  models: Item[] | null = null;
  private _model: string | null = null;
  question: Item | null = null;

  snapshot = new Map<string, string>();
  snapshotReady = false;
  lastLiveFlush = 0;
  stateSent: [string, string] | null = null;
  modelsSent: string | null = null;
  modelsObjSent: Item[] | null = null;
  lastWorking = false;
  lastPose = "idle";
  lastBgKey = "";
  progressSent: unknown = null;
  dirty = true;

  constructor(sid: string, source: string, bridge: SessionHostBridge) {
    this.id = sid;
    this.source = source;
    this.bridge = bridge;
  }

  protected now(): number {
    return this.bridge.now();
  }

  get mine(): Record<string, any> {
    return this.bridge.orgSession(this.id);
  }

  get model(): string | null {
    return this._model;
  }

  set model(value: string | null) {
    this._model = value;
    if (value && this.mine.model !== value) {
      this.bridge.setOrgModel(this.id, value);
    }
  }

  get dbPath(): string {
    return join(this.bridge.agyDir || AGY_CLI, "conversations", `${this.id}.db`);
  }

  // ---- Reading Antigravity SQLite DB -----------------------------------------------------------------------------

  readDb(): boolean {
    const path = this.dbPath;
    const stamp: Array<[number, number] | null> = [];
    let changed = 0;
    for (const p of [path, `${path}-wal`]) {
      try {
        const st = statSync(p);
        stamp.push([st.mtimeMs / 1000, st.size]);
        if (st.size) changed = Math.max(changed, st.mtimeMs / 1000);
      } catch {
        stamp.push(null);
      }
    }
    const stampKey = JSON.stringify(stamp);
    if (stampKey === this.dbStamp) return false;

    if (stamp[0] === null) {
      const had = this.dbStamp !== null && (this.dbItems.length > 0 || this.steps.size > 0);
      this.dbStamp = stampKey;
      if (!had) return false;
      this.steps.clear();
      this.stepTimes.clear();
      this.retriedSteps.clear();
      this.waveStepBase = -1;
      this.dbItems = [];
      this.stepsVer++;
      this.dbSlimSnap.clear();
      this.lastStep = null;
      this.plannerFinishedAt = null;
      this.running = false;
      this.dirty = true;
      return true;
    }

    let heads: Array<{ idx: number; step_type: number; status: number; sz: number }>;
    const rows = new Map<number, Uint8Array>();
    let usedImmutable = false;
    try {
      const [res, imm] = withDbInfo(path, (db) => {
        const hs = db
          .prepare("SELECT idx, step_type, status, length(step_payload) AS sz FROM steps ORDER BY idx")
          .all() as Array<{ idx: number; step_type: number; status: number; sz: number }>;
        const want = hs
          .filter((h) => {
            const prev = this.steps.get(h.idx);
            return !prev || prev.kind !== h.step_type || prev.status !== h.status || prev.size !== (h.sz || 0);
          })
          .map((h) => h.idx);
        const fetched = new Map<number, Uint8Array>();
        for (let i = 0; i < want.length; i += 200) {
          const part = want.slice(i, i + 200);
          const q = `SELECT idx, step_payload FROM steps WHERE idx IN (${part.map(() => "?").join(",")})`;
          for (const r of db.prepare(q).all(...part) as Array<{ idx: number; step_payload?: Uint8Array }>) {
            fetched.set(r.idx, r.step_payload ?? new Uint8Array(0));
          }
        }
        return { hs, fetched };
      });
      heads = res.hs;
      for (const [k, v] of res.fetched) rows.set(k, v);
      usedImmutable = imm;
    } catch {
      return false;
    }

    const hadSteps = this.steps.size > 0;
    if (usedImmutable && hadSteps) {
      const headIds = new Set(heads.map((h) => h.idx));
      for (const idx of this.steps.keys()) if (!headIds.has(idx)) return false;
      for (const h of heads) {
        const prev = this.steps.get(h.idx);
        if (prev && ((DONE.has(prev.status) && !DONE.has(h.status)) || (h.sz || 0) < prev.size)) return false;
      }
    }

    const firstRead = this.dbStamp === null;
    let plannerFinishedAt: number | null = null;
    if (heads.length) {
      const lastH = heads[heads.length - 1];
      if (lastH.step_type === 15 && DONE.has(lastH.status) && !rows.has(lastH.idx) && lastH.idx === this.plannerDone) {
        plannerFinishedAt = this.plannerFinishedAt;
      }
    }

    for (const h of heads) {
      const payload = rows.get(h.idx);
      if (payload === undefined) continue;
      if (h.step_type === 17 && !this.steps.has(h.idx) && !firstRead) {
        const txt = Buffer.from(payload).toString("latin1");
        const ascii = (txt.match(/[\x20-\x7e]{12,}/g) ?? []).slice(0, 3).join(" ").slice(0, 300);
        this.bridge.recordTelemetry("run_error", {
          session: this.id,
          step: h.idx,
          interrupted: txt.includes("stream was interrupted"),
          text: ascii,
        });
      }
      const m = new Msg(payload);
      this.stepTimes.set(h.idx, Math.max(m.int(5, 1, 1), m.int(5, 8, 1)));
      if (h.idx === heads[heads.length - 1].idx && h.step_type === 15 && DONE.has(h.status)) {
        const end = m.msg(5, 8);
        plannerFinishedAt = end.int(1) ? end.int(1) + end.int(2) / 1e9 : changed;
      }
      let items: Item[] = [];
      try { items = stepItems(h.idx, h.step_type, h.status, m, false, this.id); } catch { items = []; }
      this.steps.set(h.idx, { kind: h.step_type, status: h.status, size: h.sz || 0, items });
    }

    const prevCount = this.steps.size;
    if (!usedImmutable) {
      const headIds = new Set(heads.map((h) => h.idx));
      for (const idx of [...this.steps.keys()]) {
        if (!headIds.has(idx)) {
          this.steps.delete(idx);
          this.stepTimes.delete(idx);
        }
      }
    }

    const order = sortedIdx(this.steps);
    const retried = retriedErrors(this.steps);
    const taskWakes = taskWakeSteps(this.steps);
    const dbItems: Item[] = [];
    for (const idx of order) {
      if (retried.has(idx)) continue;
      const step = this.steps.get(idx)!;
      for (const it of step.items) {
        if (taskWakes.has(idx)) {
          const wake: Item = { id: it.id, kind: "wake", text: "", source: "task" };
          if ("ts" in it) wake.ts = it.ts;
          if ("ord" in it) wake.ord = it.ord;
          dbItems.push(wake);
        } else if ("_task_wake" in it) {
          const { _task_wake: _, ...rest } = it;
          dbItems.push(rest);
        } else {
          dbItems.push(it);
        }
      }
    }

    const fresh = new Set<string>();
    for (const idx of rows.keys()) {
      for (const it of this.steps.get(idx)?.items ?? []) fresh.add(it.id);
    }
    for (const idx of taskWakes) {
      for (const it of this.steps.get(idx)?.items ?? []) fresh.add(it.id);
    }
    for (const it of dbItems) {
      const other = it.sender ? this.bridge.sessions.get(it.sender) : undefined;
      if (other) {
        it.sender = other.title;
        fresh.add(it.id);
      }
    }

    const nextSnap = new Map<string, string>();
    for (const it of dbItems) {
      const prev = fresh.has(it.id) ? undefined : this.dbSlimSnap.get(it.id);
      nextSnap.set(it.id, prev ?? stableJson(slimItem(it)));
    }

    const keepStamp = Boolean(usedImmutable && hadSteps && stamp[1] && stamp[1][1]);
    if (!keepStamp) this.dbStamp = stampKey;
    if (rows.size > 0 || this.steps.size !== prevCount || !this.steps.size) {
      this.updated = usedImmutable ? Math.max(this.updated, changed) : changed;
    }
    this.plannerFinishedAt = plannerFinishedAt;
    this.retriedSteps = retried;
    this.dbItems = dbItems;
    this.stepsVer++;
    this.dbSlimSnap = nextSnap;

    for (const [idx, out] of this.ttft) {
      for (const it of this.steps.get(idx)?.items ?? []) {
        let mutated = false;
        for (const [k, v] of Object.entries(out)) {
          if (it[k] !== v) { it[k] = v; mutated = true; }
        }
        if (mutated) this.dbSlimSnap.set(it.id, stableJson(slimItem(it)));
      }
    }

    this.plannerDone = heads.reduce((max, h) => (h.step_type === 15 && DONE.has(h.status) ? Math.max(max, h.idx) : max), -1);
    this.openPlanner = new Set(heads.filter((h) => h.step_type === 15 && !DONE.has(h.status)).map((h) => `s${h.idx}`));
    this.userSteps = heads.filter((h) => h.step_type === 14).length;
    const toolName = (idx: number) => {
      const its = this.steps.get(idx)?.items;
      return its?.length && its[0].kind === "tool" ? String(its[0].tool?.name || "") || null : null;
    };
    this.lastStep = heads.length ? [heads[heads.length - 1].step_type, heads[heads.length - 1].status, toolName(heads[heads.length - 1].idx)] : null;
    this.running = heads.slice(-12).some((h) => !DONE.has(h.status) && !QUIET_TOOLS.has(toolName(h.idx) || ""));
    this.wantTtft(heads);
    this.dirty = true;
    return true;
  }

  protected wantTtft(heads: Array<{ idx: number; step_type: number; status: number }>): void {
    let user: number | null = null;
    for (let i = heads.length - 1; i >= 0; i--) {
      if (heads[i].step_type === 14) { user = heads[i].idx; break; }
    }
    if (user === null || this.ttft.has(user) || this.ttftAsked.has(user)) return;
    if (!this.loaded || this.now() - (this.stepTimes.get(user) || 0) > 600) return;
    const reply = heads.find((h) => h.idx > user! && h.step_type === 15);
    if (!reply || !DONE.has(reply.status)) return;
    this.ttftAsked.add(user);
    queueMicrotask(() => this.fetchTtft(user!, reply.idx));
  }

  private fetchTtft(user: number, reply: number): void {
    try {
      const calls = agyGeneratorMetadata(this.dbPath);
      const steps = agyTrajectorySteps(this.dbPath);
      const call = calls.find((c) => c.stepIndices.includes(reply));
      const ttftRaw = call?.chatModel?.timeToFirstToken;
      if (!ttftRaw) return;
      const created = (i: number) => stampOf(steps[i]?.metadata?.createdAt);
      const out: Record<string, unknown> = { ttft: Math.round(parseSeconds(ttftRaw) * 1000) / 1000 };
      const took = created(user);
      const asked = created(reply);
      if (took && took - this.lastSend > 0 && took - this.lastSend < 3600) {
        out.pendingSecs = Math.round((took - this.lastSend) * 1000) / 1000;
      }
      if (took && asked && asked >= took) out.prepSecs = Math.round((asked - took) * 1000) / 1000;
      const st = this.lastStart;
      if (st && st.at >= this.lastSend - 1 && (!took || st.at <= took)) {
        out.startSecs = st.secs;
        out.startKind = st.kind;
      }
      this.bridge.recordTelemetry("ttft", {
        session: this.id,
        step: reply,
        ms: Number(out.ttft) * 1000,
        pending: out.pendingSecs,
        prep: out.prepSecs,
      });
      this.ttft.set(user, out);
      for (const it of this.steps.get(user)?.items ?? []) {
        Object.assign(it, out);
        this.dbSlimSnap.set(it.id, stableJson(slimItem(it)));
      }
      this.dirty = true;
      this.bridge.wake();
    } catch (e) {
      log("ttft failed", this.id, e);
    }
  }

  fullItem(itemId: string): Item | null {
    const m = /^s(\d+)/.exec(itemId || "");
    if (!m) return null;
    try {
      const row = withDb(
        this.dbPath,
        (db) => db.prepare("SELECT idx, step_type, status, step_payload FROM steps WHERE idx = ?").get(Number(m[1])) as
          | { idx: number; step_type: number; status: number; step_payload?: Uint8Array }
          | undefined,
      );
      if (!row) return null;
      const it = stepItems(row.idx, row.step_type, row.status, row.step_payload ?? new Uint8Array(0), true, this.id).find(
        (x) => x.id === itemId,
      );
      if (!it) return null;
      if ("_task_wake" in it) {
        const { _task_wake: _, ...rest } = it;
        return rest;
      }
      return it;
    } catch {
      return null;
    }
  }

  mediaBytes(stepIdx: number, mediaIdx: number, thumb = false): [Buffer, string] {
    let row: { step_payload?: Uint8Array } | undefined;
    try {
      row = withDb(
        this.dbPath,
        (db) => db.prepare("SELECT step_payload FROM steps WHERE idx = ? AND step_type = 14").get(stepIdx) as { step_payload?: Uint8Array } | undefined,
      );
    } catch {
      row = undefined;
    }
    if (!row) throw new Error("step not found");
    const medias = new Msg(row.step_payload ?? new Uint8Array(0)).msg(19).msgs(9);
    if (mediaIdx < 0 || mediaIdx >= medias.length) throw new Error("media not found");
    const mm = medias[mediaIdx];
    const declaredMime = mm.str(1).trim();
    const rawThumb = mm.raw(6);
    const thumbBytes = rawThumb instanceof Uint8Array ? Buffer.from(rawThumb) : Buffer.alloc(0);
    const rawInline = mm.raw(2);
    const inlineBytes = rawInline instanceof Uint8Array ? Buffer.from(rawInline) : Buffer.alloc(0);
    const diskPath = mm.str(5).trim();
    if (thumb && thumbBytes.length) return [thumbBytes, sniffMime(thumbBytes, declaredMime || "application/octet-stream")];
    if (diskPath) {
      const allowedRoot = join(this.bridge.agyDir || AGY_CLI, "brain", this.id, ".user_uploaded");
      const safe = withinDir(allowedRoot, diskPath);
      if (safe && existsSync(safe)) {
        try {
          const data = readFileSync(safe);
          return [data, declaredMime || sniffMime(data)];
        } catch { /* fall through */ }
      }
    }
    if (inlineBytes.length) return [inlineBytes, declaredMime || sniffMime(inlineBytes)];
    if (thumbBytes.length) return [thumbBytes, sniffMime(thumbBytes, declaredMime || "application/octet-stream")];
    throw new Error("media not found");
  }

  // ---- Transcript assembly ---------------------------------------------------------------------------------------

  private nonPlannerMax(): number {
    let max = -1;
    for (const [idx, step] of this.steps) {
      if (step.kind !== 15 && !this.retriedSteps.has(idx) && idx > max) max = idx;
    }
    return max;
  }

  protected waveFloor(): number {
    return Math.max(this.waveStepBase, this.nonPlannerMax());
  }

  private committedByKindAfter(floor: number): Map<string, string[]> {
    const byKind = new Map<string, string[]>();
    for (const [idx, step] of this.steps) {
      if (idx <= floor || step.kind !== 15 || !DONE.has(step.status) || this.retriedSteps.has(idx)) continue;
      if (this.openPlanner.has(`s${idx}`)) continue;
      for (const it of step.items) {
        if (it.kind === "agent" || it.kind === "thought") {
          const txt = String(it.text || "").trim();
          if (txt) {
            const arr = byKind.get(it.kind) ?? [];
            arr.push(txt);
            byKind.set(it.kind, arr);
          }
        }
      }
    }
    return byKind;
  }

  private static tailNormText(t: Item, final = false): string {
    let txt = String(t.text || "");
    if (t.kind === "agent") txt = stripNoReplyLines(stripCliHints(txt), !final);
    return txt.trim();
  }

  private static tailCovered(t: Item, committedByKind: Map<string, string[]>, final = false): boolean {
    const committed = committedByKind.get(t.kind);
    if (!committed?.length) return false;
    const norm = Session.tailNormText(t, final);
    if (!norm) return final;
    if (committed.some((c) => c.includes(norm) || (c.length >= 40 && norm.includes(c)))) return true;
    if (committed.length > 1 || norm.includes("\n")) {
      const normCompact = norm.replace(/\s+/g, "");
      const joinedCompact = committed.join("").replace(/\s+/g, "");
      if (normCompact === joinedCompact || (normCompact.length >= 16 && joinedCompact.includes(normCompact))) return true;
    }
    return false;
  }

  items(): Item[] {
    let isClosed = (_t: Item) => true;
    let isCovered = (_t: Item, _final = false) => false;

    if (this.tail.length) {
      const nonPlanner = this.nonPlannerMax();
      const curFloor = Math.max(this.waveStepBase, nonPlanner);
      let lastUser = -1;
      let lastTool = -1;
      for (const [idx, step] of this.steps) {
        if (this.retriedSteps.has(idx)) continue;
        if (step.kind === 14 && idx > lastUser) lastUser = idx;
        if (step.kind === 132 && idx > lastTool) lastTool = idx;
      }
      const committedCache = new Map<number, Map<string, string[]>>();
      const committedAfter = (floor: number) => {
        let hit = committedCache.get(floor);
        if (!hit) { hit = this.committedByKindAfter(floor); committedCache.set(floor, hit); }
        return hit;
      };
      isClosed = (t) => !this.turn || !this.tailOpen || t.group !== this.tailGroup;
      isCovered = (t, final = false) => {
        const tFloor = t.wave_floor ?? curFloor;
        if (Session.tailCovered(t, committedAfter(tFloor), final)) return true;
        if (final && !this.tailOpen && t.base > lastUser && lastTool > t.base) {
          if (Session.tailCovered(t, committedAfter(Math.max(lastUser, t.base - 1)), true)) return true;
        }
        return false;
      };
      const tNow = this.now();
      this.tail = this.tail.filter(
        (t) => this.plannerDone <= t.base && (this.turn || tNow - t.ts < 8) && !(isClosed(t) && isCovered(t, true)),
      );
    }

    const inQ = new Set(this.queue);
    const keepPending = (p: Item): boolean => {
      if (p.queued || inQ.has(p)) return true;
      if (p.kind === "error") {
        if (this.userSteps > p.base) return false;
        if (p.planner_base !== undefined && p.planner_base !== null && this.plannerDone > p.planner_base) return false;
        return true;
      }
      return !this.pendingCommitted(p) && (this.turn || this.now() - p.ts < 30 || (Boolean(p.restored) && this.working));
    };
    this.pending = this.pending.filter(keepPending);

    let out =
      this.tail.length && this.openPlanner.size
        ? this.dbItems.filter((it) => (it.kind !== "thought" && it.kind !== "agent") || !this.openPlanner.has(String(it.id).slice(0, -1)))
        : [...this.dbItems];

    const strip = new Set(["base", "planner_base", "wave_floor", "group", "steer", "restored"]);
    const clean = (obj: Item) => {
      const r: Item = {};
      for (const [k, v] of Object.entries(obj)) if (!strip.has(k)) r[k] = v;
      return r;
    };
    for (const p of this.pending) out.push(...boardInput(clean(p), this.id));
    for (const t of this.tail) {
      if (isCovered(t, isClosed(t))) continue;
      const item = clean(t);
      if (t.kind === "agent") item.text = stripNoReplyLines(stripCliHints(String(t.text || "")), true);
      out.push(item);
    }
    return dropMidTurnNoReply(out);
  }

  // ---- Turn & working state --------------------------------------------------------------------------------------

  protected hostAcp(): AcpHostView | null {
    return this.bridge.hostAcpFor(this);
  }

  protected adoptedPromptSince(acp?: AcpHostView | null, hasAcp = false): number | null {
    if (!["cli", "claude", "codex"].includes(this.source)) return null;
    const host = hasAcp ? acp : this.hostAcp();
    if (!host?.alive()) return null;
    const val = host.activePrompts?.get(this.id);
    return typeof val === "number" ? val : null;
  }

  protected bgCutoff(acp?: AcpHostView | null, hasAcp = false): number {
    let cutoff = this.bgClearedAt;
    const host = hasAcp ? acp : this.hostAcp();
    if (host?.alive() && host.started) cutoff = Math.max(cutoff, host.started - 5.0);
    return cutoff;
  }

  protected hostDeadForBg(acp?: AcpHostView | null, hasAcp = false): boolean {
    const host = hasAcp ? acp : this.hostAcp();
    if (host !== null && host !== undefined && !host.alive()) return true;
    if ((this.bridge.claudeIds.has(this.id) || this.bridge.board.has(this.id)) && !host?.alive()) return true;
    return false;
  }

  private lastStepIsTerminalMessaging(): boolean {
    if (!this.lastStep || this.lastStep[0] !== 132 || !DONE.has(this.lastStep[1])) return false;
    if (!this.steps.size) return false;
    let foundTerminal = false;
    for (const idx of sortedIdx(this.steps).reverse()) {
      const step = this.steps.get(idx)!;
      if (step.kind !== 132) break;
      if (!DONE.has(step.status)) return false;
      if (step.items.some((it) => messaging.isTerminalMessagingItem(it))) foundTerminal = true;
    }
    return foundTerminal;
  }

  get working(): boolean {
    if (this.turn) return true;
    const acp = ["cli", "claude", "codex"].includes(this.source) ? this.hostAcp() : null;
    if (this.adoptedPromptSince(acp, true) !== null) return true;
    if (["cli", "claude", "codex"].includes(this.source)) {
      if (this.hostDeadForBg(acp, true)) return false;
      const cutoff = this.bgCutoff(acp, true);
      if (cutoff && this.updated <= cutoff) return false;
    }
    if (this.running && this.now() - this.updated < 2 * 3600) return true;
    if (
      this.lastStep &&
      [14, 101, 132].includes(this.lastStep[0]) &&
      this.lastStep[1] === 3 &&
      !QUIET_TOOLS.has(this.lastStep[2] || "") &&
      !this.lastStepIsTerminalMessaging() &&
      this.now() - this.updated < 90
    ) {
      return !(this.stoppedAt > this.lastSend);
    }
    return false;
  }

  private savedMessageIds(): Set<string> {
    if (this.savedMidsCache && this.savedMidsCache.items === this.dbItems) return this.savedMidsCache.mids;
    const mids = new Set<string>();
    for (const it of this.dbItems) if (it.message_id) mids.add(String(it.message_id));
    this.savedMidsCache = { items: this.dbItems, mids };
    return mids;
  }

  pendingCommitted(p: Item): boolean {
    if (this.userSteps > (p.base ?? -1)) return true;
    const mid = p.message_id;
    return Boolean(mid && this.savedMessageIds().has(String(mid)));
  }

  private hasUnqueuedUser(): boolean {
    const inQ = new Set(this.queue);
    return this.pending.some((p) => p.kind === "user" && !p.queued && !inQ.has(p) && !this.pendingCommitted(p));
  }

  get waiting(): boolean {
    const ps = this.adoptedPromptSince();
    if (ps !== null && ps > (this.updated || 0)) return false;
    return Boolean(this.lastStep && QUIET_TOOLS.has(this.lastStep[2] || "") && !this.streaming && !this.hasUnqueuedUser());
  }

  protected get quietPlanner(): boolean {
    if (this.lastStepIsTerminalMessaging() && this.source === "claude") {
      return this.now() - (this.plannerFinishedAt ?? this.updated) >= ANSWERED_AFTER;
    }
    return Boolean(
      this.lastStep &&
        this.lastStep[0] === 15 &&
        DONE.has(this.lastStep[1]) &&
        this.now() - (this.plannerFinishedAt ?? this.updated) >= ANSWERED_AFTER,
    );
  }

  get answered(): boolean {
    const ps = this.adoptedPromptSince();
    if (ps !== null && ps > (this.updated || 0)) return false;
    return this.quietPlanner && !this.streaming && !this.hasUnqueuedUser();
  }

  get streaming(): boolean {
    return Boolean(this.tailOpen && this.tail.length && this.now() - this.tail[this.tail.length - 1].ts < STREAM_QUIET);
  }

  get busy(): boolean {
    return !this.compacting && this.working && !this.waiting && !this.answered;
  }

  get nextWake(): number | null {
    const t = this.now();
    const bw = this.bridge.boardWakes.get(this.id);
    return typeof bw === "number" && bw > t ? bw : null;
  }

  get nextWakeTitle(): string | null {
    const t = this.now();
    const bw = this.bridge.boardWakes.get(this.id);
    if (typeof bw !== "number" || bw <= t) return null;
    const title = this.bridge.boardWakeTitles.get(this.id);
    return title ? title.trim() || null : null;
  }

  private static readonly AGY_BG_TOOLS = new Set(["run_command", "run_workflow", "invoke_subagent"]);

  protected stepsMeta(): [Set<number>, number[], number, number[]] {
    const c = this.stepsCache;
    if (c && c.items === this.dbItems && c.steps === this.steps && c.size === this.steps.size && c.ver === this.stepsVer) {
      return c.val;
    }
    const silent = silentTurnSteps(this.steps);
    const descIdx = sortedIdx(this.steps).reverse();
    let maxUser = 0;
    for (const idx of descIdx) {
      const s = this.steps.get(idx)!;
      if (s.kind === 14 && s.items.some((it) => it.kind === "user")) { maxUser = idx; break; }
    }
    const openBg: number[] = [];
    for (let i = descIdx.length - 1; i >= 0; i--) {
      const idx = descIdx[i];
      const s = this.steps.get(idx)!;
      if (s.kind === 132 && !DONE.has(s.status) && s.items.length && s.items[0].kind === "tool") {
        if (Session.AGY_BG_TOOLS.has(String(s.items[0].tool?.name || ""))) openBg.push(idx);
      }
    }
    const val: [Set<number>, number[], number, number[]] = [silent, descIdx, maxUser, openBg];
    this.stepsCache = { items: this.dbItems, steps: this.steps, size: this.steps.size, ver: this.stepsVer, val };
    return val;
  }

  get backgroundTasks(): Item[] {
    const acp = this.hostAcp();
    if (this.hostDeadForBg(acp, true)) return [];
    const cutoff = this.bgCutoff(acp, true);
    const out: Item[] = [];
    let hasChildSubagent = false;
    for (const child of this.bridge.children.get(this.id) ?? []) {
      const cs = this.bridge.sessions.get(child);
      if (cs && (cs.busy || cs.question)) {
        hasChildSubagent = true;
        const label = String(cs.meta.role || cs.title || "Subagent").trim().slice(0, 60);
        out.push({ id: child, kind: "subagent", title: label, since: cs.updated, conversation: child });
      }
    }
    if (this.steps.size && this.now() - this.updated < 2 * 3600) {
      for (const idx of this.stepsMeta()[3]) {
        const s = this.steps.get(idx)!;
        if (s.kind !== 132 || DONE.has(s.status) || !s.items.length || s.items[0].kind !== "tool") continue;
        const tool = s.items[0].tool ?? {};
        const name = String(tool.name || "");
        if (name === "invoke_subagent" && hasChildSubagent) continue;
        const stepTs = this.stepTimes.get(idx) || s.items[0].ts || 0;
        if (cutoff && stepTs <= cutoff) continue;
        out.push({
          id: s.items[0].id,
          kind: name === "invoke_subagent" ? "subagent" : "task",
          title: toolBgTitle(tool),
          since: stepTs,
          step_id: s.items[0].id,
        });
      }
    }
    return out;
  }

  get recycleHeld(): boolean {
    if (this.question) return true;
    const acp = this.hostAcp();
    if (this.hostDeadForBg(acp, true)) return false;
    for (const child of this.bridge.children.get(this.id) ?? []) {
      const cs = this.bridge.sessions.get(child);
      if (cs && (cs.busy || cs.question)) return true;
    }
    if (this.steps.size) {
      const cutoff = this.bgCutoff(acp, true);
      for (const idx of this.stepsMeta()[3]) {
        const s = this.steps.get(idx)!;
        if (s.kind !== 132 || DONE.has(s.status) || !s.items.length || s.items[0].kind !== "tool") continue;
        const stepTs = this.stepTimes.get(idx) || s.items[0].ts || 0;
        if (cutoff && stepTs <= cutoff) continue;
        return true;
      }
    }
    return false;
  }

  /** PR #26: Idle sessions with running background tasks or subagents stay idle (no working animation). */
  get pose(): "speaking" | "working" | "idle" {
    if (this.busy) {
      return this.streaming && this.tail[this.tail.length - 1]?.kind === "agent" ? "speaking" : "working";
    }
    return "idle";
  }

  get hasSubagents(): boolean {
    return false;
  }

  liveSubagents(): Item[] {
    return [];
  }

  get subagentsLive(): number {
    let n = 0;
    for (const child of this.bridge.children.get(this.id) ?? []) {
      const cs = this.bridge.sessions.get(child);
      if (cs && (cs.busy || cs.question)) n++;
    }
    if (this.hasSubagents) n += this.liveSubagents().length;
    return n;
  }

  get title(): string {
    let t = this.mine.title || this.meta.title || this.meta.role || this.meta.agent;
    if (!t) {
      const first = this.dbItems.find((i) => i.kind === "user" || i.kind === "inbox") ?? this.pending[0];
      t = first ? short(first.text || itemFallbackLabel(first), 40) : "";
      t = t || "New conversation";
    }
    return String(t);
  }

  get loaded(): boolean {
    if (this.loadedIn === null) return false;
    if (this.source === "claude") {
      if (this.loadedIn !== (this.account || "claude-code")) return false;
    } else if (this.source === "codex") {
      if (this.loadedIn !== (this.account || "codex")) return false;
    } else if (this.loadedIn !== this.bridge.acpKey(this.id)) {
      return false;
    }
    if (this.loadedHost) {
      if (this.loadedHost.stopped || this.hostAcp() !== this.loadedHost) return false;
      if (this.loadedGen && this.loadedHost.generation !== this.loadedGen) return false;
    }
    return true;
  }

  set loaded(value: boolean) {
    if (!value) {
      this.loadedIn = null;
      this.loadedHost = null;
      this.loadedGen = 0;
    } else if (this.source === "claude") {
      this.loadedIn = this.account || "claude-code";
    } else if (this.source === "codex") {
      this.loadedIn = this.account || "codex";
    } else {
      this.loadedIn = this.bridge.acpKey(this.id);
    }
  }

  bindLoadedHost(acp: AcpHostView | null): void {
    if (acp && this.hostAcp() === acp) {
      this.loadedHost = acp;
      this.loadedGen = acp.generation;
    } else {
      this.loadedHost = null;
      this.loadedGen = 0;
    }
  }

  get subagentOf(): string | null {
    return this.meta.parent || null;
  }

  get effectiveCwd(): string | null {
    const cwd = this.cwd || this.meta.cwd;
    if (cwd) return cwd;
    const parentId = this.meta.parent;
    if (parentId && parentId !== this.id) {
      const parent = this.bridge.sessions.get(parentId);
      if (parent) return parent.cwd || parent.meta.cwd || null;
    }
    return null;
  }

  get effectiveModel(): string | null {
    const def =
      this.source === "claude"
        ? this.bridge.claudeDefault
        : this.source === "codex"
          ? this.bridge.codexDefault
          : this.source === "cli"
            ? this.bridge.defaultModel
            : null;
    return resolveModelId(this.model || this.mine.model || def, this.models ?? []);
  }

  // ---- Wire projections (summary, state, chat_items, page, flush) ------------------------------------------------

  private awaitingReply(): boolean {
    if (this.plannerFinishedAt !== null && this.quietPlanner) return false;
    if (!this.turn) {
      const adopted = this.adoptedPromptSince();
      if (adopted === null && !this.running) return false;
      if (adopted !== null && adopted > this.updated) return false;
    }
    return (
      this.busy &&
      !this.pending.some((p) => p.kind === "user" && !p.behind && !p.queued && !this.pendingCommitted(p))
    );
  }

  protected commentary(): Set<string> {
    const active = this.awaitingReply();
    const sessionFlag = this.bridge.boardExplicit.has(this.id);
    const originFlag = this.bridge.boardExplicitOrigin.has(this.id);
    const key = `${active}:${active && Boolean(this.inflight)}:${sessionFlag}:${originFlag}`;
    if (!this.foldedTranscript || this.foldedTranscript.items !== this.dbItems || this.foldedTranscript.key !== key) {
      this.foldedTranscript = {
        items: this.dbItems,
        key,
        ids: commentaryIds(this.dbItems, { active, inFlight: active && Boolean(this.inflight), explicit: sessionFlag, explicitOrigin: originFlag }),
      };
    }
    return this.foldedTranscript.ids;
  }

  summary(): Record<string, unknown> {
    const [silent, descIdx] = this.stepsMeta();
    const folded = this.commentary();
    const isPreviewItem = (i: Item) =>
      i.kind === "user" ||
      (i.kind === "inbox" && typeof i.cite === "string" && i.cite.trim().length > 0) ||
      messaging.isUserMessageItem(i) ||
      (i.kind === "agent" && !folded.has(i.id) && !isNoReply(i.text));

    let last: Item | undefined;
    for (const idx of descIdx) {
      if (silent.has(idx)) continue;
      const items = this.steps.get(idx)!.items;
      for (let j = items.length - 1; j >= 0; j--) {
        if (isPreviewItem(items[j])) { last = items[j]; break; }
      }
      if (last) break;
    }
    if (!last) {
      for (let j = this.dbItems.length - 1; j >= 0; j--) {
        if (isPreviewItem(this.dbItems[j])) { last = this.dbItems[j]; break; }
      }
    }
    if (!last) {
      for (let j = this.pending.length - 1; j >= 0; j--) {
        if (this.pending[j].kind === "user") { last = this.pending[j]; break; }
      }
    }

    const [sortAt, unreadAt, readAt] = this.bridge.sessionNotifyFields(this.id, this.updated);
    const previewSrc = last
      ? messaging.isUserMessageItem(last)
        ? messaging.userMessageText(last)
        : last.kind === "inbox" && last.cite
          ? last.cite
          : last.text
      : null;

    return {
      id: this.id,
      title: this.title,
      cwd: this.effectiveCwd,
      source: this.source,
      swarm: this.subagentOf,
      subagent: Boolean(this.subagentOf),
      working: this.busy,
      background: this.backgroundTasks.length > 0 && !this.busy,
      pose: this.pose,
      subagents: this.subagentsLive,
      waiting_on_you: Boolean(this.question),
      updated: this.updated,
      sort_at: sortAt,
      unread_at: unreadAt,
      read_at: readAt,
      preview: last ? short(previewSrc || itemFallbackLabel(last), 140) : "",
      model: this.effectiveModel,
      engine: this.source === "claude" ? "claude" : this.source === "codex" ? "codex" : "agy",
      shape: this.mine.shape ?? null,
      color: this.mine.color ?? null,
    };
  }

  state(summary?: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = summary ? { ...summary } : this.summary();
    out.models =
      this.models ||
      (this.source === "cli"
        ? this.bridge.models
        : this.source === "claude"
          ? this.bridge.claudeModels
          : this.source === "codex"
            ? this.bridge.codexModels
            : null);
    out.question = this.question;
    out.can_send = ["cli", "claude", "codex"].includes(this.source) && !this.subagentOf;
    out.next_wake = this.nextWake;
    out.next_wake_title = this.nextWakeTitle;
    out.background_tasks = this.backgroundTasks;
    if (this.source === "claude") out.account = this.account || "claude-code";
    else if (this.source === "codex") out.account = this.account || "codex";
    else if (this.source === "cli") out.account = this.bridge.agyAccountOf(this.id);
    return out;
  }

  chatItems(): Item[] {
    const items = this.items();
    const sessionFlag = this.bridge.boardExplicit.has(this.id);
    const originFlag = this.bridge.boardExplicitOrigin.has(this.id);
    const cutoff = explicitCutoffIndex(items, sessionFlag, originFlag);
    const folded = this.commentary();
    const out: Item[] = [];
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      if (it.kind === "agent") {
        const isNetNotice = typeof it.text === "string" && (it.text.includes("connection dropped") || it.text.includes("rate limit"));
        if (cutoff !== null && idx >= cutoff && !isNetNotice) continue;
        if (folded.has(it.id) || it.live) {
          out.push({ ...it, kind: "commentary" });
          continue;
        }
      }
      out.push(it);
    }
    return out;
  }

  page(limit: number | null = null, before?: string | null): [Record<string, unknown>, boolean, string | null] {
    const out = this.state();
    const allItems = this.chatItems().sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
    let window: Item[];
    if (before) {
      const pos = allItems.findIndex((it) => it.id === before);
      if (pos >= 0) {
        window = allItems.slice(0, pos);
      } else {
        const cutoff = Number(before);
        window = Number.isFinite(cutoff) ? allItems.filter((it) => (it.ord ?? 0) < cutoff) : [];
      }
    } else {
      window = allItems;
    }
    const [selected, hasOlder] = selectPageItems(window, limit);
    const oldestId = selected.length ? String(selected[0].id) : null;
    out.items = selected.map((it) => slimItem(it));
    out.artifacts = this.bridge.sessionArtifacts(this.id, true);
    out.progress = checklistProgress(allItems);
    out.live_summary = this.bridge.noticeSnapshot(this.id);
    return [out, hasOlder, oldestId];
  }

  detail(limit: number | null = null, before?: string | null): Record<string, unknown> {
    return this.page(limit, before)[0];
  }

  flush(quiet = false): void {
    this.flushItems(quiet);
    this.sendState(quiet, undefined, true);
  }

  flushItems(quiet: boolean): void {
    const items = this.chatItems();
    const v2Snap = new Map<string, string>();
    for (const it of items) {
      const iid = String(it.id);
      if (!it.live && this.dbSlimSnap.has(iid)) {
        const cached = this.dbSlimSnap.get(iid)!;
        v2Snap.set(iid, it.kind === "commentary" ? `c:${cached}` : cached);
      } else {
        v2Snap.set(iid, stableJson(slimItem(it)));
      }
    }
    const changed = items.filter((it) => this.snapshot.get(it.id) !== v2Snap.get(it.id));
    const remove = [...this.snapshot.keys()].filter((id) => !v2Snap.has(id));
    if (remove.length || !this.snapshot.size || changed.some((it) => it.kind === "tool")) {
      const progress = checklistProgress(items);
      if (stableJson(progress) !== stableJson(this.progressSent)) {
        this.progressSent = progress;
        if (!quiet) this.bridge.emit("progress", { session: this.id, progress });
      }
    }

    let deferLive = false;
    if (changed.length && !remove.length && !quiet && this.turn) {
      const liveOnly = changed.every(
        (it) => it.live && ["agent", "thought", "commentary"].includes(it.kind) && this.snapshot.has(it.id),
      );
      if (liveOnly && Date.now() - this.lastLiveFlush < LIVE_FLUSH_INTERVAL_MS) deferLive = true;
    }

    if (!deferLive) {
      if ((changed.length || remove.length) && !quiet) {
        const slimUpsert = changed.map((it) => slimItem(it));
        if (changed.some((it) => it.live && ["agent", "thought", "commentary"].includes(it.kind))) {
          this.lastLiveFlush = Date.now();
        }
        this.bridge.emit("items", { session: this.id, upsert: slimUpsert, remove });
      }
      this.snapshot = v2Snap;
      this.snapshotReady = true;
    }
    this.dirty = deferLive;
  }

  sendState(quiet = false, summary?: Record<string, unknown>, itemsFlushed = false): void {
    const state = this.state(summary);
    const curWorking = Boolean(state.working);
    if (!itemsFlushed && this.lastWorking && !curWorking) this.flushItems(quiet);
    const bgTasks = Array.isArray(state.background_tasks) ? (state.background_tasks as Item[]) : [];
    this.lastWorking = curWorking;
    this.lastPose = String(state.pose || "idle");
    this.lastBgKey = bgTasks.map((t) => `${t.id}:${t.title}`).join("|");

    const modelsVal = state.models as Item[] | null;
    const modelsKey =
      this.modelsSent !== null && modelsVal === this.modelsObjSent ? this.modelsSent : stableJson(modelsVal);
    const { models: _m, ...body } = state;
    const bodyKey = stableJson(body);
    if (!this.stateSent || this.stateSent[0] !== modelsKey || this.stateSent[1] !== bodyKey) {
      const prevModels = this.modelsSent;
      this.stateSent = [modelsKey, bodyKey];
      this.modelsSent = modelsKey;
      this.modelsObjSent = modelsVal;
      if (!quiet) {
        const modelsChanged =
          (prevModels !== null && modelsKey !== prevModels) ||
          (prevModels === null && this.models !== null && this.models !== this.bridge.models);
        const payload = modelsVal === null || modelsChanged ? state : body;
        this.bridge.emit("state", { session: this.id, state: payload });
      }
    }
  }

  chunk(kind: "agent" | "thought", text: string): void {
    if (this.pending.some((p) => p.kind === "error")) {
      this.pending = this.pending.filter((p) => p.kind !== "error");
    }
    let wake = !this.tailOpen || !this.tail.length;
    if (wake) {
      this.readDb();
      this.tailGroup = this.bridge.nextLiveSeq();
      this.tailOpen = true;
    }
    const last = this.tail.length ? this.tail[this.tail.length - 1] : null;
    if (last && last.kind === kind && last.group === this.tailGroup) {
      last.text += text;
      last.ts = this.now();
    } else {
      const seq = this.bridge.nextLiveSeq();
      this.tail.push({
        id: `live${seq}`,
        ord: LIVE_STREAM_ORD + seq,
        kind,
        text,
        ts: this.now(),
        live: true,
        group: this.tailGroup,
        base: this.plannerDone,
        wave_floor: this.waveFloor(),
      });
      if (this.tail.length > 4) this.tail = this.tail.slice(-4);
      wake = true;
    }
    this.dirty = true;
    if (wake) this.bridge.wake();
  }
}
