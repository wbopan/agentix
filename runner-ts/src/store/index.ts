// Central single-threaded Store holding sessions, board state, engine pools, notifications, artifacts, and persistence.
// Port of runner/runner.py Store, minus Python threading locks and sync/async splits.

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import { type EngineProcess } from "../acp/engine";
import { agyPoolKey, EnginePools } from "../acp/pool";
import { AcpError } from "../acp/rpc";
import { AGY_DEFAULT, agyAccounts, agyFind } from "../engines/agy";
import { Msg } from "../engines/agy-proto";
import {
  CLAUDE_PROJECTS,
  claudeAccounts,
  claudeFamily,
  claudeGateway,
  gatewayModels,
} from "../engines/claude";
import { ClaudeSession, ClaudeSubagent } from "../engines/claude-session";
import {
  CODEX_DEFAULT_MODEL,
  codexAccounts,
  codexCuratedModels,
} from "../engines/codex";
import { findCodexSubagentParent } from "../engines/codex-rollout";
import { CodexSession, CodexSubagent } from "../engines/codex-session";
import { modelId, splitModel } from "../engines/common";
import { withDb } from "../engines/sqlite";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { shuttingDown } from "../env/lifecycle";
import { log, now as nowSec, sleep } from "../env/log";
import {
  AGY_CLI,
  DEFAULT_WORKSPACE,
  expandHome,
  HOME,
  STATE,
  UPLOADS,
} from "../env/paths";
import { Events } from "../events";
import { getAppPrefs } from "../plugins/settings";
import { DEPS_IDLE, housekeeping as sandboxHousekeeping, type Backend } from "../sandbox/index";
import { r2State, type StateStoreBridge } from "../sync/state";
import { Telemetry } from "../telemetry";
import { Session, type AcpHostView, type SessionHostBridge } from "../transcript/session";
import { type Item } from "../transcript/shape";
import { validSid, withinDir } from "../transcript/text";
import { ArtifactsManager } from "./artifacts";
import { NotFoundError } from "./errors";
import { NotificationManager } from "./notifications";
import {
  exportConversation,
  importConversation,
  switchAgyAccount,
  switchClaudeAccount,
  switchCodexAccount,
} from "./transfer";
import {
  answerQuestion,
  askQuestion,
  cancelSession,
  drainIdleQueues,
  dropQuestion,
  ensureLoaded,
  newSession,
  onAcpNotify,
  onAcpRequest,
  sendMessage,
  setModel,
  type NewSessionOpts,
  type SendOptions,
} from "./turns";

export const PUMP_FAST_INTERVAL_MS = 100;
export const PUMP_IDLE_INTERVAL_MS = 500;
export const PUMP_POLL_INTERVAL_SEC = 1.0;
export const PUMP_SCAN_INTERVAL_SEC = 3.0;
export const RELEASE_IDLE_SEC = 15 * 60;
export const UPLOADS_MAX_AGE_SEC = 7 * 86400;

export const MODELS_CACHE = join(STATE, "models.json");
export const CLAUDE_MODELS_CACHE = join(STATE, "claude-models.json");
export const CODEX_MODELS_CACHE = join(STATE, "codex-models.json");
export const ORGANIZE_PATH = join(STATE, "organize.json");
export const BOARD_SESSIONS_PATH = join(STATE, "board.json");
export const AGY_SESSIONS_PATH = join(STATE, "agy-sessions.json");
export const CLAUDE_SESSIONS_PATH = join(STATE, "claude-sessions.json");
export const CODEX_SESSIONS_PATH = join(STATE, "codex-sessions.json");
export const PENDING_PATH = join(STATE, "pending.json");

export interface PendingRequest {
  session: string;
  answer?: Record<string, unknown> | null;
  resolve: (answer: Record<string, unknown> | null) => void;
}

export interface NoticeEntry {
  seq: number;
  ts: number;
  text: string;
}

function fileStamp(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function subagentRole(raw: unknown): string | null {
  return new Msg(raw).msg(17, 8).str(2) || null;
}

export function readAnnotation(path: string): Record<string, string> {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return {}; }
  const out: Record<string, string> = {};
  const m = /(?<![a-z_])title:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  if (m) {
    try { out.title = JSON.parse(`"${m[1]}"`); } catch { out.title = m[1]; }
  }
  return out;
}

export function boardCwd(cwd: string | null | undefined): string {
  const c = cwd || HOME;
  if (c === HOME || c.startsWith(HOME + "/")) return "~" + c.slice(HOME.length);
  return c;
}

export function cleanupUploads(root: string = UPLOADS, maxAgeSec: number = UPLOADS_MAX_AGE_SEC): number {
  const cutoff = Date.now() - maxAgeSec * 1000;
  let removed = 0;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = join(root, entry.name);
    try {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        let empty = true;
        for (const sub of readdirSync(full, { withFileTypes: true })) {
          const sp = join(full, sub.name);
          try {
            if (sub.isFile() && !sub.isSymbolicLink() && statSync(sp).mtimeMs < cutoff) {
              unlinkSync(sp);
              removed += 1;
            } else {
              empty = false;
            }
          } catch { empty = false; }
        }
        if (empty) {
          try { rmdirSync(full); } catch { /* not empty */ }
        }
      } else if (entry.isFile() && !entry.isSymbolicLink() && statSync(full).mtimeMs < cutoff) {
        unlinkSync(full);
        removed += 1;
      }
    } catch { /* skip */ }
  }
  return removed;
}

export function claudeSessionOf(toolUseId: string, projectsDir: string = CLAUDE_PROJECTS): string | null {
  const needle = Buffer.from(toolUseId, "utf8");
  const cutoff = Date.now() - 900_000;
  const files: Array<[number, string]> = [];
  let dirs;
  try { dirs = readdirSync(projectsDir, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const sub = join(projectsDir, d.name);
    let entries;
    try { entries = readdirSync(sub, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      const p = join(sub, e.name);
      try {
        const mtime = statSync(p).mtimeMs;
        if (mtime >= cutoff) files.push([mtime, p]);
      } catch { /* skip */ }
    }
  }
  files.sort((a, b) => b[0] - a[0]);
  for (const [, p] of files) {
    let fd: number | null = null;
    try {
      const size = statSync(p).size;
      const start = Math.max(0, size - (1 << 20));
      const len = size - start;
      fd = openSync(p, "r");
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, len, start);
      if (buf.subarray(0, n).includes(needle)) {
        return basename(p, ".jsonl");
      }
    } catch { /* skip */ }
    finally {
      if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    }
  }
  return null;
}

export interface StoreOptions {
  agyDir?: string;
  stateDir?: string;
  artifactsDir?: string;
  events?: Events;
  telemetry?: Telemetry;
  sandboxBackend?: Backend;
  readOnly?: boolean;
  onRegisterBoard?: (sid: string, cwd: string, engine: string) => void;
}

export class Store {
  readonly agyDir: string;
  readonly stateDir: string;
  readonly events: Events;
  readonly telemetry: Telemetry;
  sandboxBackend: Backend;
  readonly readOnly: boolean;
  onRegisterBoard?: (sid: string, cwd: string, engine: string) => void;

  readonly sessions = new Map<string, Session>();
  readonly children = new Map<string, string[]>();
  readonly requests = new Map<string, PendingRequest>();

  models: Item[] | null = null;
  defaultModel: string | null = null;
  claudeModels: Item[] | null = null;
  claudeDefault: string | null = null;
  codexModels: Item[] = codexCuratedModels();
  codexDefault: string = CODEX_DEFAULT_MODEL;

  liveSeq = 0;
  booting = true;
  scanned = false;
  private scannedResolvers: Array<() => void> = [];
  private pumpRunning = false;
  private wakeResolver: (() => void) | null = null;
  private releaseTimer: NodeJS.Timeout | null = null;

  private pendingSaved: string | null = null;
  private listSent: string | null = null;
  private subagentSnapsSent = new Map<string, string>();
  private summaryCache = new Map<string, { stamp: string; rows: Array<Record<string, any>> }>();
  private annCache = new Map<string, { stamp: string; note: Record<string, string> }>();

  org: { sessions: Record<string, Record<string, any>> } = { sessions: {} };
  board = new Map<string, string>();
  boardNames = new Map<string, string>();
  boardLabels = new Map<string, string>();
  boardWakes = new Map<string, number>();
  boardWakeTitles = new Map<string, string>();
  boardNotify = new Map<string, boolean>();
  boardExplicit = new Set<string>();
  boardExplicitOrigin = new Set<string>();
  boardExplicitDefault = false;
  private boardSavePending = false;
  private lookSavePending = false;

  readonly notices = new Map<string, NoticeEntry>();
  agy: Record<string, Record<string, any>> = {};
  claude: Record<string, Record<string, any>> = {};
  codex: Record<string, Record<string, any>> = {};
  codexNonces = new Map<string, string>();

  readonly pools: EnginePools;
  readonly notifications: NotificationManager;
  readonly artifacts: ArtifactsManager;

  private _bridge: SessionHostBridge;
  private hostViews = new WeakMap<EngineProcess, AcpHostView>();

  constructor(opts: StoreOptions = {}) {
    this.agyDir = opts.agyDir ?? AGY_CLI;
    this.stateDir = opts.stateDir ?? STATE;
    this.events = opts.events ?? new Events();
    this.telemetry = opts.telemetry ?? new Telemetry(join(this.stateDir, "telemetry.db"));
    this.sandboxBackend = opts.sandboxBackend ?? "direct";
    this.readOnly = opts.readOnly ?? false;
    this.onRegisterBoard = opts.onRegisterBoard;

    this._bridge = this.buildSessionBridge();
    this.loadCaches();

    this.notifications = new NotificationManager(
      {
        now: () => this.now(),
        sessions: this.sessions,
        boardNames: this.boardNames,
        boardNotify: this.boardNotify,
        emitList: (quiet) => this.emitList(quiet),
        recordTelemetry: (kind, data) => this.telemetry.record(kind, data),
      },
      this.stateDir,
    );

    this.artifacts = new ArtifactsManager(
      {
        now: () => this.now(),
        agyDir: this.agyDir,
        sessions: this.sessions,
        boardNames: this.boardNames,
        hasRequest: (rid) => this.requests.has(rid),
        getSession: (sid) => this.get(sid),
        dropQuestion: (s, ans) => dropQuestion(this, s, ans ?? null),
        send: (s, text) => sendMessage(this, s, { text }),
        emit: (type, data) => this.events.emit(type, data),
      },
      this.stateDir,
      opts.artifactsDir,
    );

    this.pools = new EnginePools(
      {
        notify: (_engine, method, params) => onAcpNotify(this, method, params),
        request: (_engine, method, params) => onAcpRequest(this, method, params),
        exited: (acp) => this.onAcpExit(acp),
        promptDone: (_engine, sid, err) => this.onAdoptedPromptDone(sid, err as Record<string, unknown> | string | null | undefined),
        telemetry: (kind, data) => this.telemetry.record(kind, data),
      },
      {
        folderForSession: (sid, cwd) => this.acpFolder(sid, cwd),
        agyAccountOf: (sid) => this.agyAccountOf(sid),
        isSessionActive: (sid) => {
          const s = this.sessions.get(sid);
          return !!s && (this.inTurn(s) || s.working || s.pending.length > 0 || !!s.question || s.loading || s.backgroundTasks.length > 0 || s.subagentsLive > 0);
        },
        onSessionUnpinned: (sid) => {
          const s = this.sessions.get(sid);
          if (s) s.loaded = false;
        },
        onHostRotated: (_key, _keepSids) => {
          /* sessions stay pinned to old host until idle */
        },
        onHostIdleStopped: (_key, host) => this.onAcpExit(host),
        folderIdle: (key, seconds) => this.folderIdle(key, seconds),
        folderQuiet: (key) => this.folderQuiet(key),
        claudeIdle: (seconds, account) => this.claudeIdle(seconds, account),
        codexIdle: (seconds, account) => this.codexIdle(seconds, account),
        idleFor: (seconds) => this.idleFor(seconds),
        telemetry: (kind, data) => this.telemetry.record(kind, data),
      },
      { sandbox: this.sandboxBackend },
    );
  }

  now(): number {
    return nowSec();
  }

  nextLiveSeq(): number {
    this.liveSeq += 1;
    return this.liveSeq;
  }

  private stateFile(name: string): string {
    return join(this.stateDir, name);
  }

  private loadCaches(): void {
    const mc = readJson<any>(this.stateFile("models.json"), null);
    if (mc && typeof mc === "object") {
      if (Array.isArray(mc.models)) this.models = mc.models;
      if (typeof mc.model === "string") this.defaultModel = mc.model;
    }

    const org = readJson<any>(this.stateFile("organize.json"), null);
    if (org && typeof org === "object" && org.sessions && typeof org.sessions === "object") {
      this.org = { sessions: { ...org.sessions } };
    }

    const saved = readJson<any>(this.stateFile("board.json"), null);
    if (saved && typeof saved === "object") {
      for (const [k, v] of Object.entries(saved.agents || {})) {
        if (typeof v === "string" && !v.includes("://")) this.board.set(k, v);
      }
      for (const [k, v] of Object.entries(saved.names || {})) {
        if (typeof v === "string") this.boardNames.set(k, v);
      }
      for (const [k, v] of Object.entries(saved.labels || {})) {
        if (typeof v === "string") this.boardLabels.set(k, v);
      }
      for (const [k, v] of Object.entries(saved.wakes || {})) {
        if (typeof v === "number") this.boardWakes.set(k, v);
      }
      for (const [k, v] of Object.entries(saved.wake_titles || {})) {
        if (typeof v === "string") this.boardWakeTitles.set(k, v);
      }
      for (const [k, v] of Object.entries(saved.notify || {})) {
        this.boardNotify.set(k, Boolean(v));
      }
      for (const sid of saved.explicit || []) {
        if (typeof sid === "string" && sid) this.boardExplicit.add(sid);
      }
      for (const sid of saved.explicit_origin || []) {
        if (typeof sid === "string" && sid) this.boardExplicitOrigin.add(sid);
      }
      this.boardExplicitDefault = Boolean(saved.explicit_default);
    }

    const agyLoaded = readJson<any>(this.stateFile("agy-sessions.json"), null);
    if (agyLoaded && typeof agyLoaded === "object" && !Array.isArray(agyLoaded)) {
      for (const entry of Object.values<any>(agyLoaded)) {
        if (entry && typeof entry === "object") {
          const lh = entry.last_host;
          const sh = entry.stale_hosts;
          if (lh && Array.isArray(sh) && sh.includes(lh)) {
            const cleaned = sh.filter((p: unknown) => p !== lh);
            if (cleaned.length) entry.stale_hosts = cleaned;
            else delete entry.stale_hosts;
          }
        }
      }
      this.agy = agyLoaded;
    }

    const claudeLoaded = readJson<any>(this.stateFile("claude-sessions.json"), null);
    if (claudeLoaded && typeof claudeLoaded === "object" && !Array.isArray(claudeLoaded)) {
      this.claude = claudeLoaded;
    }
    const cmc = readJson<any>(this.stateFile("claude-models.json"), null);
    if (cmc && typeof cmc === "object") {
      if (Array.isArray(cmc.models)) this.claudeModels = cmc.models;
      if (typeof cmc.model === "string") this.claudeDefault = cmc.model;
    }

    const codexLoaded = readJson<any>(this.stateFile("codex-sessions.json"), null);
    if (codexLoaded && typeof codexLoaded === "object" && !Array.isArray(codexLoaded)) {
      this.codex = codexLoaded;
      for (const [sid, entry] of Object.entries<any>(this.codex)) {
        if (entry && typeof entry === "object" && entry.nonce) {
          this.codexNonces.set(String(entry.nonce), sid);
        }
      }
    }
    const xmc = readJson<any>(this.stateFile("codex-models.json"), null);
    if (xmc && typeof xmc === "object") {
      if (Array.isArray(xmc.models) && xmc.models.length) this.codexModels = xmc.models;
      if (typeof xmc.model === "string" && xmc.model) this.codexDefault = xmc.model;
    }
  }

  saveModelsCache(): void {
    try {
      writeJsonAtomic(this.stateFile("models.json"), { models: this.models, model: this.defaultModel });
    } catch (e) { log("saveModelsCache failed", e); }
  }

  saveClaudeModelsCache(): void {
    try {
      writeJsonAtomic(this.stateFile("claude-models.json"), { models: this.claudeModels, model: this.claudeDefault });
    } catch (e) { log("saveClaudeModelsCache failed", e); }
  }

  saveCodexModelsCache(): void {
    try {
      writeJsonAtomic(this.stateFile("codex-models.json"), { models: this.codexModels, model: this.codexDefault });
    } catch (e) { log("saveCodexModelsCache failed", e); }
  }

  saveAgySessions(): void {
    try {
      writeJsonAtomic(this.stateFile("agy-sessions.json"), this.agy);
    } catch (e) { log("saveAgySessions failed", e); }
  }

  saveClaudeSessions(): void {
    try {
      writeJsonAtomic(this.stateFile("claude-sessions.json"), this.claude);
    } catch (e) { log("saveClaudeSessions failed", e); }
  }

  saveCodexSessions(): void {
    try {
      writeJsonAtomic(this.stateFile("codex-sessions.json"), this.codex);
    } catch (e) { log("saveCodexSessions failed", e); }
  }

  saveBoardSessions(): void {
    try {
      writeJsonAtomic(this.stateFile("board.json"), {
        agents: Object.fromEntries(this.board),
        names: Object.fromEntries(this.boardNames),
        labels: Object.fromEntries(this.boardLabels),
        wakes: Object.fromEntries(this.boardWakes),
        wake_titles: Object.fromEntries(this.boardWakeTitles),
        notify: Object.fromEntries(this.boardNotify),
        explicit: [...this.boardExplicit].sort(),
        explicit_origin: [...this.boardExplicitOrigin].sort(),
        explicit_default: this.boardExplicitDefault,
      });
      this.boardSavePending = false;
    } catch (e: any) {
      if (e?.code !== "ENOSPC") throw e;
      this.boardSavePending = true;
      log("board cache save failed", e);
    }
  }

  saveOrg(): void {
    const cleaned: Record<string, Record<string, any>> = {};
    for (const [k, v] of Object.entries(this.org.sessions)) {
      if (v && Object.keys(v).length) cleaned[k] = v;
    }
    this.org.sessions = cleaned;
    writeJsonAtomic(this.stateFile("organize.json"), this.org, 1);
    r2State.saveOrg(this.orgBlob());
  }

  orgBlob(): Buffer {
    const sortedSessions: Record<string, Record<string, any>> = {};
    for (const k of Object.keys(this.org.sessions).sort()) {
      const inner: Record<string, any> = {};
      const src = this.org.sessions[k] || {};
      for (const ik of Object.keys(src).sort()) inner[ik] = src[ik];
      sortedSessions[k] = inner;
    }
    return Buffer.from(JSON.stringify({ sessions: sortedSessions }), "utf8");
  }

  restoreOrg(org: unknown): void {
    if (!org || typeof org !== "object" || Array.isArray(org)) return;
    const sessions = (org as Record<string, unknown>).sessions;
    if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) return;
    this.org = { sessions: { ...(sessions as Record<string, Record<string, any>>) } };
    writeJsonAtomic(this.stateFile("organize.json"), this.org, 1);
    for (const s of this.sessions.values()) s.dirty = true;
    this.listSent = null;
    this.emitList();
  }

  wake(): void {
    const fn = this.wakeResolver;
    this.wakeResolver = null;
    if (fn) fn();
  }

  private waitWake(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.wakeResolver === finish) this.wakeResolver = null;
        resolve();
      };
      const timer = setTimeout(finish, Math.max(10, ms));
      timer.unref?.();
      this.wakeResolver = finish;
    });
  }

  async waitScanned(timeoutMs = 2000): Promise<void> {
    if (this.scanned || !this.pumpRunning) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.scannedResolvers.push(finish);
    });
  }

  sessionBridge(): SessionHostBridge {
    return this._bridge;
  }

  hostView(acp: EngineProcess | null | undefined): AcpHostView | null {
    if (!acp) return null;
    let view = this.hostViews.get(acp);
    if (!view) {
      view = {
        alive: () => acp.alive(),
        get started() { return acp.started; },
        get stopped() { return acp.stopped; },
        get generation() { return acp.generation; },
        get activePrompts() {
          const m = new Map<string, number>();
          for (const [k, v] of Object.entries(acp.activePrompts || {})) m.set(k, v);
          return m;
        },
      };
      this.hostViews.set(acp, view);
    }
    return view;
  }

  hostAcpSync(s: Session): EngineProcess | null {
    if (s.source === "claude") return this.pools.claudeByAccount.get(s.account || "claude-code") ?? null;
    if (s.source === "codex") return this.pools.codexByAccount.get(s.account || "codex") ?? null;
    return this.pools.agyPinned.get(s.id) ?? this.pools.agyByKey.get(this.acpKey(s.id)) ?? null;
  }

  private buildSessionBridge(): SessionHostBridge {
    const self = this;
    return {
      now: () => self.now(),
      get agyDir() { return self.agyDir; },
      get sessions() { return self.sessions; },
      get children() { return self.children; },
      get board() { return self.board; },
      get boardWakes() { return self.boardWakes; },
      get boardWakeTitles() { return self.boardWakeTitles; },
      get boardExplicit() { return self.boardExplicit; },
      get boardExplicitOrigin() { return self.boardExplicitOrigin; },
      get claudeIds() { return new Set(Object.keys(self.claude)); },
      get models() { return self.models; },
      get defaultModel() { return self.defaultModel; },
      get claudeModels() { return self.claudeModels; },
      get claudeDefault() { return self.claudeDefault; },
      get codexModels() { return self.codexModels; },
      get codexDefault() { return self.codexDefault; },
      nextLiveSeq: () => self.nextLiveSeq(),
      orgSession: (sid) => self.org.sessions[sid] || {},
      setOrgModel: (sid, model) => {
        if (!self.org.sessions[sid]) self.org.sessions[sid] = {};
        self.org.sessions[sid].model = model;
      },
      acpKey: (sid) => self.acpKey(sid),
      agyAccountOf: (sid) => self.agyAccountOf(sid),
      hostAcpFor: (s) => self.hostView(self.hostAcpSync(s)),
      sessionNotifyFields: (sid, updated) => self.notifications.notifyFields(sid, updated),
      sessionArtifacts: (sid, refresh) => self.artifacts.sessionArtifacts(sid, refresh),
      noticeSnapshot: (sid) => self.noticeSnapshot(sid),
      emit: (event, payload) => { self.events.emit(event, payload); },
      recordTelemetry: (kind, data) => self.telemetry.record(kind, data),
      wake: () => self.wake(),
    };
  }

  // ---- Notices ----------------------------------------------------------------------------

  setNotice(sid: string, text: string | null): boolean {
    const clean = String(text || "").trim();
    if (!clean) return this.clearNotice(sid);
    const prev = this.notices.get(sid);
    if (prev && prev.text === clean) return false;
    const seq = this.nextLiveSeq();
    const entry: NoticeEntry = { seq, ts: this.now(), text: clean };
    this.notices.set(sid, entry);
    this.events.emit("live_summary", { session: sid, live_summary: entry });
    return true;
  }

  clearNotice(sid: string): boolean {
    if (!this.notices.has(sid)) return false;
    this.notices.delete(sid);
    this.events.emit("live_summary", { session: sid, live_summary: null });
    return true;
  }

  idleFor(seconds: number): boolean {
    const t = this.now();
    for (const s of this.sessions.values()) {
      if (s.working || s.pending.length || s.question || s.backgroundTasks.length || s.subagentsLive || t - (s.updated || 0) < seconds) {
        return false;
      }
    }
    return true;
  }

  noticeSnapshot(sid: string): NoticeEntry | null {
    const entry = this.notices.get(sid);
    return entry ? { ...entry } : null;
  }

  // ---- Session lookup & catalog -----------------------------------------------------------

  get(sid: string, source?: string | null): Session {
    if (!validSid(sid)) throw new NotFoundError(sid);
    let s = this.sessions.get(sid);
    if (!s && sid in this.claude) {
      const info = this.claude[sid] || {};
      s = new ClaudeSession(sid, this._bridge, info.cwd ?? null, info.account ?? null, info.model ?? null);
      this.sessions.set(sid, s);
    }
    if (!s && sid in this.codex) {
      const info = this.codex[sid] || {};
      s = new CodexSession(sid, this._bridge, info.cwd ?? null, info.account ?? null, info.model ?? null);
      this.sessions.set(sid, s);
    }
    if (!s && sid.includes("~")) {
      const parentId = sid.split("~", 1)[0];
      if (parentId in this.claude) {
        const parent = this.get(parentId) as ClaudeSession;
        s = new ClaudeSubagent(sid, parent);
        this.sessions.set(sid, s);
      }
    }
    if (!s && (source == null || source === "codex")) {
      const subMeta = findCodexSubagentParent(sid);
      if (subMeta) {
        const pid = subMeta.parent_id;
        const pInfo = this.codex[pid] || {};
        const pSess = this.sessions.get(pid);
        s = new CodexSubagent(sid, pid, this._bridge, {
          cwd: pSess ? pSess.cwd : (pInfo.cwd ?? null),
          account: pSess ? pSess.account : (pInfo.account ?? null),
          name: subMeta.name ?? null,
          rolloutPath: subMeta.rollout_path ?? null,
        });
        this.sessions.set(sid, s);
      }
    }
    if (!s) {
      const convDir = join(this.agyDir, "conversations");
      const safe = withinDir(convDir, join(convDir, `${sid}.db`));
      if (source === "cli" || (safe && existsSync(safe))) {
        s = new Session(sid, "cli", this._bridge);
        this.sessions.set(sid, s);
      } else {
        throw new NotFoundError(sid);
      }
    }
    return s;
  }

  catalog(): void {
    const found = new Map<string, string>();
    const convDir = join(this.agyDir, "conversations");
    try {
      for (const name of readdirSync(convDir)) {
        if (name.endsWith(".db")) found.set(name.slice(0, -3), "cli");
      }
    } catch { /* no agy dir */ }

    const info = new Map<string, Record<string, any>>();
    const sumPath = join(this.agyDir, "conversation_summaries.db");
    const stamp = `${fileStamp(sumPath) ?? ""}|${fileStamp(`${sumPath}-wal`) ?? ""}`;
    if (!fileStamp(sumPath)) {
      this.summaryCache.delete(sumPath);
    } else {
      let rows: Array<Record<string, any>> | null = null;
      const cached = this.summaryCache.get(sumPath);
      if (cached && cached.stamp === stamp) {
        rows = cached.rows;
      } else {
        try {
          rows = withDb(sumPath, (db) => {
            const raw = db
              .prepare(
                "select conversation_id, title, workspace_uris, agent_name, parent_conversation_id, step_count, app_data_dir, raw_summary from conversation_summaries",
              )
              .all() as Array<Record<string, any>>;
            return raw.map((r) => ({
              sid: String(r.conversation_id || ""),
              title: r.title ?? null,
              uris: r.workspace_uris ?? null,
              agent: r.agent_name ?? null,
              parent: r.parent_conversation_id ?? null,
              steps: r.step_count ?? null,
              role: subagentRole(r.raw_summary),
            }));
          });
          this.summaryCache.set(sumPath, { stamp, rows });
        } catch (e) {
          log("summaries unreadable", e);
        }
      }
      if (rows) {
        for (const r of rows) {
          let cwd: string | null = null;
          try {
            const parsed = JSON.parse(String(r.uris || "[]"));
            const uri = Array.isArray(parsed) ? parsed[0] : null;
            if (typeof uri === "string" && uri.startsWith("file://")) cwd = uri.slice("file://".length);
          } catch { /* ignore */ }
          info.set(r.sid, {
            title: r.title,
            cwd,
            agent: r.agent,
            role: r.role,
            parent: r.parent,
            steps: r.steps,
          });
        }
      }
    }

    const notes = new Map<string, Record<string, string>>();
    const liveAnn = new Set<string>();
    for (const sid of found.keys()) {
      const annPath = join(this.agyDir, "annotations", `${sid}.pbtxt`);
      liveAnn.add(annPath);
      const astamp = fileStamp(annPath);
      if (!astamp) {
        this.annCache.delete(annPath);
        continue;
      }
      const cached = this.annCache.get(annPath);
      let note: Record<string, string>;
      if (cached && cached.stamp === astamp) {
        note = cached.note;
      } else {
        note = readAnnotation(annPath);
        this.annCache.set(annPath, { stamp: astamp, note });
      }
      if (Object.keys(note).length) notes.set(sid, note);
    }
    for (const p of [...this.annCache.keys()]) {
      if (!liveAnn.has(p)) this.annCache.delete(p);
    }

    const children = new Map<string, string[]>();
    for (const sid of Object.keys(this.claude)) {
      const s = this.get(sid) as ClaudeSession;
      const meta: Record<string, any> = {};
      if (s.title) meta.title = s.title;
      if (s.cwd) meta.cwd = s.cwd;
      if (JSON.stringify(meta) !== JSON.stringify(s.meta)) {
        s.meta = meta;
        s.dirty = true;
      }
      found.set(sid, "claude");
    }
    for (const sid of Object.keys(this.codex)) {
      const s = this.get(sid) as CodexSession;
      const meta: Record<string, any> = {};
      if (s.title) meta.title = s.title;
      if (s.cwd) meta.cwd = s.cwd;
      if (JSON.stringify(meta) !== JSON.stringify(s.meta)) {
        s.meta = meta;
        s.dirty = true;
      }
      found.set(sid, "codex");
    }
    for (const [sid, source] of found) {
      if (source === "claude" || source === "codex") continue;
      const s = this.get(sid, source);
      const meta: Record<string, any> = { ...(info.get(sid) || {}) };
      const note = notes.get(sid);
      if (note) {
        for (const [k, v] of Object.entries(note)) if (v) meta[k] = v;
      }
      if (JSON.stringify(meta) !== JSON.stringify(s.meta)) {
        s.meta = meta;
        s.dirty = true;
      }
      if (meta.parent) {
        const list = children.get(meta.parent) || [];
        list.push(sid);
        children.set(meta.parent, list);
      }
    }
    for (const [sid, s] of [...this.sessions.entries()]) {
      if (
        !found.has(sid) &&
        s.dbStamp != null &&
        !s.turn &&
        s.pending.length === 0 &&
        s.source !== "claude" &&
        s.source !== "codex"
      ) {
        this.sessions.delete(sid);
        this.notifications.clearPending(sid);
      }
    }
    this.children.clear();
    for (const [k, v] of children) this.children.set(k, v);
  }

  listed(): Item[] {
    const out: Item[] = [];
    for (const s of this.sessions.values()) {
      if (s.subagentOf || !(s.dbItems.length || s.pending.length || s.turn)) continue;
      out.push(s.summary());
    }
    out.sort((a, b) => {
      const ka = Number(a.sort_at || a.updated || 0);
      const kb = Number(b.sort_at || b.updated || 0);
      if (ka !== kb) return kb - ka;
      return String(a.id).localeCompare(String(b.id));
    });
    return out;
  }

  emitList(quiet = false): void {
    const rows = this.listed();
    const snap = JSON.stringify(rows);
    if (snap === this.listSent) return;
    this.listSent = snap;
    if (!quiet) this.events.emit("sessions", { sessions: rows });
  }

  readFiles(boot = false): void {
    const sessions = [...this.sessions.values()];
    if (boot) {
      const mtime = (s: Session) => {
        try { return statSync(s.dbPath).mtimeMs; } catch { return 0; }
      };
      sessions.sort((a, b) => mtime(b) - mtime(a));
    }
    for (const s of sessions) {
      try {
        if (s.readDb()) s.dirty = true;
      } catch (e) {
        log("read failed", s.id, e);
      }
    }
  }

  // ---- Pump loop --------------------------------------------------------------------------

  startPump(): void {
    if (this.pumpRunning) return;
    this.pumpRunning = true;
    void this.pumpLoop();
  }

  startReleaseLoop(): void {
    if (this.releaseTimer) return;
    this.releaseTimer = setInterval(() => {
      if (shuttingDown()) return;
      void this.releaseIdle().catch((e) => log("release failed", e));
    }, 60_000);
    this.releaseTimer.unref?.();
  }

  stopTimers(): void {
    this.pumpRunning = false;
    this.wake();
    if (this.releaseTimer) {
      clearInterval(this.releaseTimer);
      this.releaseTimer = null;
    }
  }

  private async pumpLoop(): Promise<void> {
    let lastPoll = 0;
    let lastScan = 0;
    let lastCleanup = 0;
    let lastTelemetry = 0;
    while (this.pumpRunning && !shuttingDown()) {
      const boot = this.booting;
      let hasActiveTail = false;
      const t = performance.now() / 1000;
      try {
        const doScan = boot || t - lastScan >= PUMP_SCAN_INTERVAL_SEC;
        const doPoll = boot || doScan || t - lastPoll >= PUMP_POLL_INTERVAL_SEC;
        if (doScan) {
          this.catalog();
          this.artifacts.scanAll();
          if (boot) {
            this.scanned = true;
            const resolvers = this.scannedResolvers.splice(0);
            for (const fn of resolvers) fn();
          }
          lastScan = t;
        }
        if (doPoll) {
          this.readFiles(boot);
        }
        if (shuttingDown()) return;
        if (boot) this.restorePending();
        this.savePending();
        drainIdleQueues(this);
        if (doPoll) {
          for (const [sid, s] of this.sessions) {
            if (s.busy || s.dirty || s.tail.length) {
              this.artifacts.scanSession(sid);
            }
          }
        }
        if (shuttingDown()) return;
        const [jobs, listChanged] = this.notifications.process(boot, t);
        for (const s of [...this.sessions.values()]) {
          let needPeriodic = false;
          if (doScan && s.snapshot.size) {
            const bgKey = s.backgroundTasks.map((b) => `${b.id}:${b.title}`).join("|");
            needPeriodic =
              s.busy !== s.lastWorking ||
              s.pose !== s.lastPose ||
              bgKey !== s.lastBgKey;
          }
          if (s.dirty || s.tail.length || s.pending.length || needPeriodic) {
            s.flush(boot && !s.snapshotReady);
          }
          if (s.tail.length || s.dirty) hasActiveTail = true;
        }
        if (doPoll || listChanged) this.emitList(boot);
        if (doPoll) {
          this.emitSubagents(boot);
          this.artifacts.emitArtifacts(boot);
          lastPoll = t;
        }
        if (boot) {
          this.booting = false;
          this.events.emit("reset", { boot: this.events.boot });
        }
        if (jobs.length) this.notifications.dispatchApns(jobs);
        if (boot || t - lastCleanup >= 3600) {
          cleanupUploads();
          if (this.sandboxBackend !== "direct") {
            void sandboxHousekeeping(this.sandboxBackend, () => this.sandboxBusyDirs()).catch((e) =>
              log("sandbox housekeeping failed", e),
            );
          }
          lastCleanup = t;
        }
        if (t - lastTelemetry >= 5) {
          this.telemetry.flush();
          lastTelemetry = t;
        }
      } catch (e) {
        log("pump failed", e);
      }

      const nextDueMs = this.notifications.nextWaitMs();
      if (hasActiveTail) {
        await sleep(PUMP_FAST_INTERVAL_MS);
      } else if (nextDueMs !== null) {
        await this.waitWake(Math.max(20, Math.min(PUMP_IDLE_INTERVAL_MS, nextDueMs)));
      } else {
        await this.waitWake(PUMP_IDLE_INTERVAL_MS);
      }
    }
  }

  // ---- Pending message persistence --------------------------------------------------------

  savePending(): void {
    const out: Record<string, Item[]> = {};
    for (const s of this.sessions.values()) {
      const inQ = new Set<Item>(s.queue);
      const keep: Item[] = [];
      for (const p of s.pending) {
        if (p.kind !== "user") continue;
        const d: Item = {};
        for (const [k, v] of Object.entries(p)) if (k !== "restored") d[k] = v;
        if (inQ.has(p)) d._queue = s.sent.get(p.id);
        keep.push(d);
      }
      if (keep.length) out[s.id] = keep;
    }
    const blob = JSON.stringify(out);
    if (blob === this.pendingSaved) return;
    try {
      writeJsonAtomic(this.stateFile("pending.json"), out);
      this.pendingSaved = blob;
    } catch (e) {
      log("pending save failed", e);
    }
  }

  restorePending(): void {
    const data = readJson<Record<string, Item[]>>(this.stateFile("pending.json"), {});
    if (!data || typeof data !== "object") return;
    for (const [sid, items] of Object.entries(data)) {
      const s = this.sessions.get(sid);
      if (!s || !Array.isArray(items)) continue;
      for (const raw of items) {
        const d: Item = { ...raw };
        const hasQueue = "_queue" in d;
        const prompt = hasQueue ? d._queue : false;
        delete d._queue;
        if (prompt === false && s.pendingCommitted(d)) continue;
        if (s.pending.some((p) => p.id === d.id)) continue;
        if (prompt === null || prompt === undefined) continue;
        d.restored = true;
        if (prompt !== false) {
          s.sent.set(d.id, prompt);
          s.queue.push(d);
        }
        s.pending.push(d);
        const num = Number.parseInt(String(d.id || "").slice(4), 10);
        if (Number.isFinite(num)) this.liveSeq = Math.max(this.liveSeq, num);
        s.dirty = true;
      }
    }
  }

  // ---- Antigravity account & host staleness tracking --------------------------------------

  agyAccountOf(sid: string | null | undefined): string {
    if (!sid) return AGY_DEFAULT;
    const entry = this.agy[sid] || {};
    if (this.board.has(sid) || "account" in entry) {
      return entry.account || AGY_DEFAULT;
    }
    let s = this.sessions.get(sid);
    const seen = new Set<string>();
    while (s && !seen.has(s.id)) {
      seen.add(s.id);
      const pid = s.meta.parent;
      const parent = pid && pid !== s.id ? this.sessions.get(pid) : undefined;
      if (!parent) break;
      s = parent;
      if (this.board.has(s.id) || "account" in (this.agy[s.id] || {})) break;
    }
    const top = s ? s.id : sid;
    return (this.agy[top] || {}).account || AGY_DEFAULT;
  }

  acpKey(sid: string, cwd?: string | null): string {
    return agyPoolKey(this.acpFolder(sid, cwd), this.agyAccountOf(sid));
  }

  setAgyAccount(sid: string, account?: string | null): string {
    const hit = agyFind(account);
    let aid: string;
    if (!hit) {
      if (account) throw new AcpError(`Antigravity account ${account} is not configured on this machine`);
      aid = AGY_DEFAULT;
    } else {
      aid = hit.slot;
    }
    const entry = { ...(this.agy[sid] || {}) };
    const s = this.sessions.get(sid);
    const isNonBoardChild = !this.board.has(sid) && Boolean(s?.meta.parent);
    if (aid === AGY_DEFAULT && !isNonBoardChild) {
      if (!("account" in entry)) return aid;
      delete entry.account;
      if (Object.keys(entry).length) this.agy[sid] = entry;
      else delete this.agy[sid];
    } else {
      if (entry.account === aid) return aid;
      entry.account = aid;
      this.agy[sid] = entry;
    }
    this.saveAgySessions();
    return aid;
  }

  markAgyHostStale(sid: string, hostPid?: number | null): void {
    if (!sid || !hostPid) return;
    const entry = { ...(this.agy[sid] || {}) };
    let changed = false;
    if (entry.last_host === hostPid) {
      delete entry.last_host;
      changed = true;
    }
    const stale: number[] = Array.isArray(entry.stale_hosts) ? [...entry.stale_hosts] : [];
    if (!stale.includes(hostPid)) {
      stale.push(hostPid);
      entry.stale_hosts = stale.slice(-16);
      changed = true;
    }
    if (changed) {
      this.agy[sid] = entry;
      this.saveAgySessions();
    }
    for (const a of this.pools.agyProcs()) {
      if (a.hostPid === hostPid) a.staleSessions.add(sid);
    }
  }

  recordAgyHost(sid: string, acp: EngineProcess): void {
    const hostPid = acp.hostPid;
    if (!sid || !hostPid) return;
    const entry = { ...(this.agy[sid] || {}) };
    const prevPid: number | undefined = entry.last_host;
    let changed = prevPid !== hostPid;
    let stale: number[] = Array.isArray(entry.stale_hosts) ? [...entry.stale_hosts] : [];
    if (prevPid && prevPid !== hostPid && !stale.includes(prevPid)) {
      stale.push(prevPid);
      stale = stale.slice(-16);
      changed = true;
    }
    if (stale.includes(hostPid)) {
      stale = stale.filter((p) => p !== hostPid);
      changed = true;
    }
    if (changed) {
      entry.last_host = hostPid;
      if (stale.length) entry.stale_hosts = stale;
      else delete entry.stale_hosts;
      this.agy[sid] = entry;
      this.saveAgySessions();
    }
    acp.touchedSessions.add(sid);
    acp.staleSessions.delete(sid);
    if (prevPid && prevPid !== hostPid) {
      for (const a of this.pools.agyProcs()) {
        if (a.hostPid === prevPid) a.staleSessions.add(sid);
      }
    }
  }

  agyHostIsStale(sid: string, acp: EngineProcess | null | undefined): boolean {
    if (!sid || !acp) return false;
    const hostPid = acp.hostPid;
    if (acp.staleSessions.has(sid)) return true;
    const touched = acp.touchedSessions.has(sid) || sid in acp.adopted;
    const entry = this.agy[sid] || {};
    const lastHost = entry.last_host;
    const staleHosts: number[] = Array.isArray(entry.stale_hosts) ? entry.stale_hosts : [];
    if (hostPid && staleHosts.includes(hostPid) && lastHost !== hostPid) return true;
    if (lastHost && hostPid && lastHost !== hostPid) {
      if (touched) return true;
      const dbPath = join(this.agyDir, "conversations", `${sid}.db`);
      if (acp.wasAdopted && !acp.knowsTouched && acp.started && existsSync(dbPath)) {
        try {
          if (statSync(dbPath).mtimeMs / 1000 > acp.started) return true;
        } catch { /* ignore */ }
      }
    }
    return false;
  }

  acpBusyOthers(sid: string, acp: EngineProcess): Set<string> {
    const k = agyPoolKey(acp.cwd, acp.account);
    const pooled = this.pools.agyProcs().includes(acp);
    const busy = new Set<string>();
    for (const s of this.sessions.values()) {
      if (s.id === sid || s.source !== "cli") continue;
      if (pooled ? this.hostAcpSync(s) !== acp : this.acpKey(s.id) !== k) continue;
      if (
        this.inTurn(s) ||
        s.working ||
        s.pending.length > 0 ||
        s.question ||
        s.loading ||
        s.backgroundTasks.length > 0 ||
        s.subagentsLive > 0
      ) {
        busy.add(s.id);
      }
    }
    for (const otherSid of Object.keys(acp.activePrompts || {})) {
      if (otherSid && otherSid !== sid) busy.add(otherSid);
    }
    return busy;
  }

  acpOtherInTurn(sid: string, acp: EngineProcess): boolean {
    const k = agyPoolKey(acp.cwd, acp.account);
    const pooled = this.pools.agyProcs().includes(acp);
    for (const s of this.sessions.values()) {
      if (s.id === sid || s.source !== "cli" || !this.inTurn(s)) continue;
      if (pooled ? this.hostAcpSync(s) === acp : this.acpKey(s.id) === k) return true;
    }
    for (const otherSid of Object.keys(acp.activePrompts || {})) {
      if (otherSid && otherSid !== sid) return true;
    }
    return false;
  }

  acpFolder(sid: string | null | undefined, cwd?: string | null): string {
    const start = sid ? this.sessions.get(sid) : undefined;
    if (!start) {
      const f = cwd || HOME;
      return existsSync(expandHome(f)) ? f : DEFAULT_WORKSPACE;
    }
    let cur: Session = start;
    const ownCwd = cur.cwd || cur.meta.cwd;
    let folder: string;
    if (ownCwd && this.board.has(cur.id)) {
      folder = ownCwd;
    } else {
      const seen = new Set<string>();
      while (!seen.has(cur.id)) {
        seen.add(cur.id);
        const pid: string | undefined = cur.meta.parent;
        const parent: Session | undefined = pid && pid !== cur.id ? this.sessions.get(pid) : undefined;
        if (!parent) break;
        cur = parent;
        if ((cur.cwd || cur.meta.cwd) && this.board.has(cur.id)) break;
      }
      folder = cur.cwd || cur.meta.cwd || cwd || HOME;
    }
    try {
      return statSync(expandHome(folder)).isDirectory() ? folder : DEFAULT_WORKSPACE;
    } catch {
      return DEFAULT_WORKSPACE;
    }
  }

  // ---- Board metadata & explicit messaging ------------------------------------------------

  markBoard(sid: string, name?: string | null): void {
    if (name && this.board.get(sid) !== name) {
      this.board.set(sid, name);
      this.saveBoardSessions();
    }
  }

  markExplicit(sid: string, origin = true): void {
    if (!sid) return;
    let changed = false;
    if (!this.boardExplicit.has(sid)) {
      this.boardExplicit.add(sid);
      changed = true;
    }
    if (origin && !this.boardExplicitOrigin.has(sid)) {
      this.boardExplicitOrigin.add(sid);
      changed = true;
    }
    if (changed) this.saveBoardSessions();
  }

  usesExplicitMessaging(sid?: string | null): boolean {
    if (process.env.AGENTIX_EXPLICIT_MESSAGING === "1") return true;
    if (getAppPrefs().explicit_messaging === true) return true;
    if (sid != null) {
      if (this.boardExplicit.has(sid)) return true;
      for (const v of this.boardNames.values()) {
        if (v === sid) return false;
      }
      return this.boardExplicitDefault;
    }
    return this.boardExplicitDefault;
  }

  async boardState(): Promise<Record<string, unknown>> {
    await this.waitScanned(2000);
    const hosts = [...this.pools.agyProcs(), ...this.pools.claudeByAccount.values()];
    for (const a of hosts) {
      if (a.wasAdopted && !a.stopped && !a.ready.isOpen) {
        await a.ready.wait(2000);
      }
    }
    const adoptedActive = new Set<string>();
    for (const a of hosts) {
      if (a.alive()) {
        for (const sid of Object.keys(a.activePrompts || {})) adoptedActive.add(sid);
      }
    }
    const boardList: Array<[string, Session | undefined]> = [...this.board.keys()].map((sid) => [
      sid,
      this.sessions.get(sid),
    ]);
    const asking: string[] = [];
    const poses: Record<string, string> = {};
    const subagents: Record<string, Item[]> = {};
    for (const [sid, s] of this.sessions) {
      if (s.question) asking.push(sid);
      const p = s.pose;
      if (p) poses[sid] = p;
      const parentSid = s.subagentOf;
      if (parentSid && parentSid !== s.id && (s.busy || s.question)) {
        const tool = [...s.dbItems].reverse().find((i) => i.kind === "tool");
        const t = tool?.tool || {};
        const doing = t.doing || `${t.verb || t.name || ""} ${t.summary || ""}`.trim();
        const since = s.dbItems.find((i) => i.ts)?.ts ?? null;
        const steps = s.dbItems.filter((i) => i.kind === "tool").length;
        (subagents[parentSid] ??= []).push({
          id: s.id,
          title: s.title || "Subagent",
          working: Boolean(s.busy),
          pose: s.pose || (s.busy ? "working" : "idle"),
          updated: Number(s.updated || 0),
          since,
          steps,
          activity: doing || null,
          parent_conversation: parentSid,
        });
      }
      if ((s instanceof ClaudeSession || s instanceof CodexSession) && s.hasSubagents) {
        for (const live of s.liveSubagents()) {
          const subId = live.conversation || live.name || "";
          if (!subId) continue;
          (subagents[s.id] ??= []).push({
            id: subId,
            title: live.name || "Subagent",
            working: true,
            pose: "working",
            updated: Number(live.since || s.updated || 0),
            since: live.since ?? null,
            steps: live.steps ?? null,
            activity: live.doing || null,
            parent_conversation: s.id,
          });
        }
      }
    }
    const working: string[] = [];
    const titles: Record<string, string> = {};
    const models: Record<string, string> = {};
    const held: string[] = [];
    for (const [sid, s] of boardList) {
      if ((s && s.busy && !s.compacting) || (!s && adoptedActive.has(sid))) working.push(sid);
      if (s && s.recycleHeld) held.push(sid);
      const title = s ? s.mine.title || s.meta.title : null;
      if (title) titles[sid] = title;
      if (s && (s.source === "claude" || s.source === "cli" || s.source === "codex") && s.model && !s.loading) {
        models[sid] = s.model;
      }
    }
    return { working, titles, models, asking, held, poses, subagents };
  }

  checkRecycleSource(oldSid?: string | null): { working: boolean; held: boolean } | null {
    if (!oldSid) return null;
    const hosts = [...this.pools.agyProcs(), ...this.pools.claudeByAccount.values()];
    const adoptedActive = new Set<string>();
    for (const a of hosts) {
      if (a.alive()) {
        for (const sid of Object.keys(a.activePrompts || {})) adoptedActive.add(sid);
      }
    }
    const s = this.sessions.get(oldSid);
    const working = Boolean(
      (s && (s.busy || s.working || s.pending.length > 0 || this.inTurn(s))) || adoptedActive.has(oldSid),
    );
    const held = Boolean(s && s.recycleHeld);
    if (working || held) return { working, held };
    return null;
  }

  whose(conversationId?: string | null, toolUseId?: string | null, nonce?: string | null): Record<string, unknown> {
    let sid: string | null = null;
    if (nonce) sid = this.codexNonces.get(String(nonce)) ?? null;
    if (!sid && validSid(conversationId)) sid = conversationId!;
    if (!sid && toolUseId) sid = claudeSessionOf(toolUseId);
    const s = sid ? this.sessions.get(sid) : undefined;
    let agent: string | null = sid ? this.board.get(sid) || null : null;
    if (agent && (agent.includes("://") || (this.boardNames.get(agent) ?? sid) !== sid)) {
      agent = null;
    }
    if (!s && sid && (toolUseId || nonce || sid in this.codex)) {
      if (sid in this.codex) {
        const aid = this.codex[sid]?.account || "codex";
        return { session_id: sid, engine: aid, agent };
      }
      const aid = this.claude[sid]?.account || "claude-code";
      return { session_id: sid, engine: aid, agent };
    }
    if (!s || !sid) return {};
    const eng =
      s.source === "claude"
        ? s.account || "claude-code"
        : s.source === "codex"
          ? s.account || "codex"
          : this.agyAccountOf(sid);
    return {
      session_id: sid,
      cwd: boardCwd(s.effectiveCwd || s.cwd),
      engine: eng,
      model: s.model || "",
      agent,
    };
  }

  boardDirectory(body: Record<string, any>): void {
    const agents: Record<string, any> = body.agents && typeof body.agents === "object" ? body.agents : {};
    const names = new Map<string, string>();
    const labels = new Map<string, string>();
    const wakes = new Map<string, number>();
    const wakeTitles = new Map<string, string>();
    const notify = new Map<string, boolean>();
    const explicitSids = new Set<string>();
    const explicitDefault =
      "explicit_messaging_default" in body ? Boolean(body.explicit_messaging_default) : this.boardExplicitDefault;

    for (const [name, a] of Object.entries(agents)) {
      if (!a || typeof a !== "object") continue;
      if (a.session) {
        const sid = String(a.session);
        names.set(name, sid);
        if (typeof a.wake === "number") wakes.set(sid, a.wake);
        if (typeof a.wake_title === "string" && a.wake_title.trim()) wakeTitles.set(sid, a.wake_title.trim());
        if ("notify" in a) notify.set(sid, Boolean(a.notify));
        if (a.explicit_messaging) explicitSids.add(sid);
      }
      if (a.label) labels.set(name, String(a.label));
    }

    const activeSids = new Set(names.values());
    const mergedExplicit = new Set<string>();
    for (const sid of this.boardExplicit) if (!activeSids.has(sid)) mergedExplicit.add(sid);
    for (const sid of explicitSids) mergedExplicit.add(sid);
    const mergedExplicitOrigin = new Set<string>();
    for (const sid of this.boardExplicitOrigin) {
      if (!activeSids.has(sid) || explicitSids.has(sid)) mergedExplicitOrigin.add(sid);
    }

    const mapEq = <T>(a: Map<string, T>, b: Map<string, T>) =>
      a.size === b.size && [...a.entries()].every(([k, v]) => b.get(k) === v);
    const setEq = (a: Set<string>, b: Set<string>) =>
      a.size === b.size && [...a].every((v) => b.has(v));

    if (
      !this.boardSavePending &&
      !this.lookSavePending &&
      mapEq(names, this.boardNames) &&
      mapEq(labels, this.boardLabels) &&
      mapEq(wakes, this.boardWakes) &&
      mapEq(wakeTitles, this.boardWakeTitles) &&
      mapEq(notify, this.boardNotify) &&
      setEq(mergedExplicit, this.boardExplicit) &&
      setEq(mergedExplicitOrigin, this.boardExplicitOrigin) &&
      explicitDefault === this.boardExplicitDefault
    ) {
      return;
    }

    const changedWakes = new Set<string>();
    for (const sid of new Set([...this.boardWakes.keys(), ...wakes.keys(), ...this.boardWakeTitles.keys(), ...wakeTitles.keys()])) {
      if (this.boardWakes.get(sid) !== wakes.get(sid) || this.boardWakeTitles.get(sid) !== wakeTitles.get(sid)) {
        changedWakes.add(sid);
      }
    }
    const changedExplicit = new Set<string>();
    for (const sid of new Set([...mergedExplicit, ...this.boardExplicit])) {
      if (mergedExplicit.has(sid) !== this.boardExplicit.has(sid)) changedExplicit.add(sid);
    }
    for (const sid of new Set([...mergedExplicitOrigin, ...this.boardExplicitOrigin])) {
      if (mergedExplicitOrigin.has(sid) !== this.boardExplicitOrigin.has(sid)) changedExplicit.add(sid);
    }

    this.carryLooks(names);
    this.boardNames = names;
    this.boardLabels = labels;
    this.boardWakes = wakes;
    this.boardWakeTitles = wakeTitles;
    this.boardNotify = notify;
    this.boardExplicit = mergedExplicit;
    this.boardExplicitOrigin = mergedExplicitOrigin;
    this.boardExplicitDefault = explicitDefault;
    this.saveBoardSessions();

    let listDirty = false;
    for (const sid of new Set([...changedWakes, ...changedExplicit])) {
      const s = this.sessions.get(sid);
      if (s) {
        s.dirty = true;
        listDirty = true;
      }
    }
    if (listDirty) this.emitList();
    if (changedWakes.size || changedExplicit.size) this.wake();
  }

  private carryLooks(names: Map<string, string>): void {
    const orgs = this.org.sessions;
    let changed = false;
    for (const [name, nextSid] of names) {
      const oldSid = this.boardNames.get(name);
      if (!oldSid || oldSid === nextSid) continue;
      const oldOrg = orgs[oldSid] || {};
      const mine = (orgs[nextSid] ??= {});
      for (const k of ["shape", "color"] as const) {
        if (oldOrg[k] && !mine[k]) {
          mine[k] = oldOrg[k];
          changed = true;
          const s = this.sessions.get(nextSid);
          if (s) s.dirty = true;
        }
      }
    }
    if (changed || this.lookSavePending) {
      try {
        this.saveOrg();
        this.lookSavePending = false;
      } catch (e: any) {
        if (e?.code !== "ENOSPC") throw e;
        this.lookSavePending = true;
        log("carried look save failed", e);
      }
    }
    if (changed) this.emitList();
  }

  // ---- Engine host access, idle release & exit handling -----------------------------------

  async acpOf(s: Session): Promise<EngineProcess> {
    if (s.source === "claude") return this.pools.getClaude(s.account);
    if (s.source === "codex") return this.pools.getCodex(s.account);
    return this.pools.agyForSession(s.id);
  }

  inTurn(s: Session): boolean {
    return Boolean(s.turn || s.inflight || s.queue.length || s.running || s.compacting);
  }

  releasable(s: Session, t: number): boolean {
    if ((s.source !== "cli" && s.source !== "claude" && s.source !== "codex") || s.releasing || s.loading) {
      return false;
    }
    if (this.inTurn(s) || s.working || s.pending.length > 0 || s.question) return false;
    if (t - (s.updated || 0) < RELEASE_IDLE_SEC || t - (s.used || 0) < RELEASE_IDLE_SEC) return false;
    if (s.backgroundTasks.length > 0 || s.subagentsLive > 0) return false;
    return true;
  }

  async releaseIdle(): Promise<number> {
    const t = this.now();
    let closed = 0;
    for (const s of [...this.sessions.values()]) {
      if (s.source !== "cli" && s.source !== "claude" && s.source !== "codex") continue;
      const acp = this.hostAcpSync(s);
      if (!acp || acp.stopped || !acp.ready.isOpen) continue;
      const adopted = s.id in acp.adopted;
      if (!(s.loaded || adopted) || !this.releasable(s, t)) continue;
      s.releasing = true;
      try {
        await acp.call("session/close", { sessionId: s.id }, { timeoutMs: 20_000 });
        delete acp.adopted[s.id];
        s.loaded = false;
        closed += 1;
      } catch (e) {
        log("session/close failed", s.id, e);
      } finally {
        s.releasing = false;
      }
    }
    if (closed) {
      log("released", closed, "idle conversations");
      this.telemetry.record("acp_release", { conversations: closed });
    }
    return closed;
  }

  claudeIdle(seconds: number, account?: string | null): boolean {
    const t = this.now();
    for (const s of this.sessions.values()) {
      if (s.source !== "claude") continue;
      if (account && (s.account || "claude-code") !== account) continue;
      if (s.working || s.pending.length || s.question || s.backgroundTasks.length || s.subagentsLive || t - (s.updated || 0) < seconds) {
        return false;
      }
    }
    return true;
  }

  codexIdle(seconds: number, account?: string | null): boolean {
    const t = this.now();
    for (const s of this.sessions.values()) {
      if (s.source !== "codex") continue;
      if (account && (s.account || "codex") !== account) continue;
      if (s.working || s.pending.length || s.question || s.backgroundTasks.length || s.subagentsLive || t - (s.updated || 0) < seconds) {
        return false;
      }
    }
    return true;
  }

  sandboxBusyDirs(): string[] {
    const t = this.now();
    const out: string[] = [];
    for (const s of this.sessions.values()) {
      try {
        const cwd = s.effectiveCwd;
        const active =
          s.busy ||
          s.working ||
          s.pending.length > 0 ||
          !!s.question ||
          s.queue.length > 0 ||
          s.backgroundTasks.length > 0 ||
          s.subagentsLive > 0 ||
          this.inTurn(s) ||
          t - (s.updated || 0) < DEPS_IDLE;
        if (cwd && active) out.push(cwd);
      } catch {
        if (s.cwd) out.push(s.cwd);
      }
    }
    return out;
  }

  folderIdle(key: string, seconds: number): boolean {
    const t = this.now();
    for (const s of this.sessions.values()) {
      if (s.source !== "cli" || this.acpKey(s.id) !== key) continue;
      if (s.working || s.pending.length || s.question || s.backgroundTasks.length || s.subagentsLive || t - (s.updated || 0) < seconds) {
        return false;
      }
    }
    return true;
  }

  folderQuiet(key: string): boolean {
    const t = this.now();
    for (const s of this.sessions.values()) {
      if (s.source !== "cli" || this.acpKey(s.id) !== key) continue;
      if (this.inTurn(s) || s.working || s.pending.length || s.question || s.loading || s.releasing) return false;
      if (t - (s.used || 0) < 60 || s.backgroundTasks.length || s.subagentsLive) return false;
    }
    return true;
  }

  onAdoptedPromptDone(sid: string, error?: Record<string, unknown> | string | null): void {
    const s = this.sessions.get(sid);
    if (s) {
      if (error && !(s.stoppedAt > s.lastSend)) {
        const msg = typeof error === "object" && error ? String((error as any).message || "") : String(error);
        if (msg && msg.trim().toLowerCase() !== "cancelled") {
          const seq = this.nextLiveSeq();
          s.pending.push({
            id: `live${seq}`,
            ord: 2_100_000_000 + seq,
            kind: "error",
            text: msg,
            ts: this.now(),
            live: true,
            base: s.userSteps,
            planner_base: s.plannerDone,
          });
        }
      }
      s.dirty = true;
    }
    this.wake();
    if (this.pools.agyPinned.has(sid)) this.pools.drainAgy();
  }

  onAcpExit(acp: EngineProcess): void {
    const k = agyPoolKey(acp.cwd, acp.account);
    const acpView = this.hostView(acp);
    const mine = new Set<string>();
    if (acp.kind === "claude") {
      const aid = acp.account || "claude-code";
      const cur = this.pools.claudeByAccount.get(aid);
      if (cur && cur !== acp) {
        for (const [sid, s] of this.sessions) if (s.source === "claude" && s.loadedHost === acpView) mine.add(sid);
      } else {
        for (const [sid, s] of this.sessions) {
          if (s.source === "claude" && (s.account || "claude-code") === aid) mine.add(sid);
        }
      }
    } else if (acp.kind === "codex") {
      const aid = acp.account || "codex";
      const cur = this.pools.codexByAccount.get(aid);
      if (cur && cur !== acp) {
        for (const [sid, s] of this.sessions) if (s.source === "codex" && s.loadedHost === acpView) mine.add(sid);
      } else {
        for (const [sid, s] of this.sessions) {
          if (s.source === "codex" && (s.account || "codex") === aid) mine.add(sid);
        }
      }
    } else if (acp.draining) {
      for (const sid of this.pools.unpinAgyHost(acp)) mine.add(sid);
      for (const [sid, s] of this.sessions) if (s.source === "cli" && s.loadedHost === acpView) mine.add(sid);
    } else {
      const cur = this.pools.agyByKey.get(k);
      if (cur && cur !== acp) {
        for (const sid of this.pools.unpinAgyHost(acp)) mine.add(sid);
        for (const [sid, s] of this.sessions) if (s.source === "cli" && s.loadedHost === acpView) mine.add(sid);
      } else {
        for (const [sid, s] of this.sessions) {
          if (s.source === "cli" && this.acpKey(sid) === k && !this.pools.agyPinned.has(sid)) mine.add(sid);
        }
      }
    }

    for (const [rid, slot] of [...this.requests.entries()]) {
      if (mine.has(slot.session)) {
        slot.answer = null;
        slot.resolve(null);
        this.requests.delete(rid);
      }
    }
    for (const sid of mine) {
      const s = this.sessions.get(sid);
      if (!s) continue;
      s.loaded = false;
      s.loadedAt = 0;
      s.replayUntil = 0;
      s.replayConfirmed = false;
      s.turn = false;
      s.running = false;
      s.question = null;
      s.bgClearedAt = Math.max(s.bgClearedAt, this.now());
      if (s instanceof ClaudeSession) s.clearRuntimeState();
      s.dirty = true;
    }
    this.events.emit("reset", { boot: this.events.boot, ...(this.models ? { models: this.models } : {}) });
  }

  // ---- Model memory helpers ---------------------------------------------------------------

  wantedClaudeModel(s: Session): string | null {
    for (const raw of [s.pendingModel, s.model, this.claude[s.id]?.model, s.mine.model]) {
      if (raw && splitModel(raw)[0] !== "default") return raw;
    }
    return null;
  }

  rememberClaudeModel(s: Session, model?: string | null): void {
    if (s.source !== "claude" || !model || splitModel(model)[0] === "default") return;
    const entry = this.claude[s.id];
    if (!entry || entry.model === model) return;
    this.claude[s.id] = { ...entry, model };
    this.saveClaudeSessions();
  }

  wantedCodexModel(s: Session): string {
    for (const raw of [s.pendingModel, s.model, this.codex[s.id]?.model, s.mine.model, this.codexDefault]) {
      if (raw) return raw;
    }
    return CODEX_DEFAULT_MODEL;
  }

  rememberCodexModel(s: Session, model?: string | null): void {
    if (s.source !== "codex" || !model) return;
    const entry = this.codex[s.id];
    if (!entry || entry.model === model) return;
    this.codex[s.id] = { ...entry, model };
    this.saveCodexSessions();
  }

  onBoard(s: Session, engine: string): void {
    if (!this.onRegisterBoard) return;
    const cwd = boardCwd(s.effectiveCwd || s.cwd);
    try {
      this.onRegisterBoard(s.id, cwd, engine);
    } catch (e) {
      log("onBoard failed", s.id, e);
    }
  }

  recordInitialTitle(sid: string, title?: string | null): void {
    const clean = String(title || "").trim();
    if (!clean) return;
    const mine = (this.org.sessions[sid] ??= {});
    if (!mine.title) {
      mine.title = clean;
      this.saveOrg();
    }
  }

  recordError(s: Session, text: string): void {
    const seq = this.nextLiveSeq();
    s.pending.push({
      id: `live${seq}`,
      ord: 2_100_000_000 + seq,
      kind: "error",
      text,
      ts: this.now(),
      live: true,
      base: s.userSteps,
      planner_base: s.plannerDone,
    });
    s.dirty = true;
    this.wake();
  }

  // ---- Organize & subagent notifications --------------------------------------------------

  organize(s: Session, body: Record<string, any>): boolean {
    const mine = (this.org.sessions[s.id] ??= {});
    for (const key of ["title", "shape", "color"] as const) {
      if (key in body) {
        let val = body[key];
        if (typeof val === "string") val = val.trim();
        if (val == null || val === "") delete mine[key];
        else mine[key] = val;
      }
    }
    this.saveOrg();
    s.dirty = true;
    this.emitList();
    return false;
  }

  emitSubagents(quiet = false): void {
    const cur = new Map<string, string>();
    for (const [parent, kids] of this.children) {
      const active = kids
        .map((cid) => this.sessions.get(cid))
        .filter((cs): cs is Session => !!cs && (cs.busy || !!cs.question))
        .map((cs) => [cs.id, cs.busy, !!cs.question, cs.pose])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      if (active.length) cur.set(parent, JSON.stringify(active));
    }
    for (const [sid, s] of this.sessions) {
      if ((s instanceof ClaudeSession || s instanceof CodexSession) && s.hasSubagents) {
        const live = s.liveSubagents();
        if (live.length) {
          const snap = live
            .map((x) => [x.conversation || x.name || "", x.doing || "", x.steps || 0])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
          cur.set(sid, (cur.get(sid) || "") + JSON.stringify(snap));
        }
      }
    }
    for (const sid of new Set([...this.subagentSnapsSent.keys(), ...cur.keys()])) {
      if (this.subagentSnapsSent.get(sid) !== cur.get(sid)) {
        if (cur.has(sid)) this.subagentSnapsSent.set(sid, cur.get(sid)!);
        else this.subagentSnapsSent.delete(sid);
        const s = this.sessions.get(sid);
        if (s) s.sendState(quiet);
      }
    }
  }

  // ---- Engines meta -----------------------------------------------------------------------

  claudeEnginesMeta(): Array<Record<string, unknown>> {
    const models = this.claudeModels || [];
    const def = this.claudeDefault;
    return claudeAccounts().map((a) => {
      const gw = claudeGateway(a);
      return {
        id: a.slot,
        family: claudeFamily(a),
        account_id: a.id || "",
        name: a.ui_name || a.label,
        email: a.email || "",
        models: gw ? gatewayModels(a) : models,
        model: gw ? modelId("opus", "high") : def,
      };
    });
  }

  agyEnginesMeta(): Array<Record<string, unknown>> {
    const models = this.models || [];
    const def = this.defaultModel;
    return agyAccounts().map((a) => ({
      id: a.slot,
      family: "antigravity",
      account_id: a.id || "",
      name: a.ui_name || a.label,
      email: a.email || "",
      models,
      model: def,
    }));
  }

  codexEnginesMeta(): Array<Record<string, unknown>> {
    const models = this.codexModels?.length ? this.codexModels : codexCuratedModels();
    const def = this.codexDefault || CODEX_DEFAULT_MODEL;
    return codexAccounts().map((a) => ({
      id: a.slot,
      family: "codex",
      account_id: a.id || "",
      name: a.ui_name || a.label,
      email: a.email || "",
      models,
      model: def,
    }));
  }

  allEnginesMeta(): Array<Record<string, unknown>> {
    return [...this.agyEnginesMeta(), ...this.claudeEnginesMeta(), ...this.codexEnginesMeta()];
  }

  // ---- Facade delegations to turns.ts & transfer.ts ---------------------------------------

  ensureLoaded(s: Session): Promise<void> {
    return ensureLoaded(this, s);
  }

  newSession(opts: NewSessionOpts): Promise<Session> {
    return newSession(this, opts);
  }

  send(s: Session, opts: SendOptions): Item | null {
    return sendMessage(this, s, opts);
  }

  cancel(s: Session): Promise<void> {
    return cancelSession(this, s);
  }

  setModel(s: Session, model?: string | null, engine?: string | null, lazy = false): Promise<void> {
    return setModel(this, s, model, engine, lazy);
  }

  ask(sid: string, question: Item): Promise<Record<string, unknown> | null> {
    return askQuestion(this, sid, question);
  }

  answer(rid: string, body: Record<string, unknown>): void {
    answerQuestion(this, rid, body);
  }

  dropQuestion(s: Session, answer: Record<string, unknown> | null = null): boolean {
    return dropQuestion(this, s, answer);
  }

  switchAgyAccount(s: Session, engine: string): Promise<boolean> {
    return switchAgyAccount(this, s, engine);
  }

  switchClaudeAccount(s: Session, engine: string): Promise<boolean> {
    return switchClaudeAccount(this, s, engine);
  }

  switchCodexAccount(s: Session, engine: string): Promise<boolean> {
    return switchCodexAccount(this, s, engine);
  }

  exportConversation(s: Session): Promise<Buffer> {
    return exportConversation(this, s);
  }

  importConversation(
    sid: string,
    blob: Buffer,
    opts?: { cwd?: string | null; engine?: string | null; agent?: string | null; restore?: boolean },
  ): Promise<Record<string, any>> {
    return importConversation(this, sid, blob, opts);
  }

  // ---- R2State bridge ---------------------------------------------------------------------

  stateBridge(): StateStoreBridge {
    const self = this;
    return {
      get: (sid) => self.get(sid),
      exportConversation: (s) => self.exportConversation(s as Session),
      importConversation: (sid, blob, opts) => self.importConversation(sid, blob, { restore: opts.restore }),
      orgBlob: () => self.orgBlob(),
      restoreOrg: (org) => self.restoreOrg(org),
    };
  }
}
