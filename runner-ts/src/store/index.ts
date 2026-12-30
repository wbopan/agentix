// Central single-threaded Store holding sessions, board state, engine pools, notifications, artifacts, and persistence.
// Port of runner/runner.py Store, minus Python threading locks and sync/async splits.

import { policies } from "../policies";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type EngineProcess } from "../acp/engine";
import { agyPoolKey, EnginePools } from "../acp/pool";
import { claudeFind, claudeGateway } from "../engines/claude";
import { ClaudeSession, ClaudeSubagent } from "../engines/claude-session";
import { CODEX_DEFAULT_MODEL, codexCuratedModels } from "../engines/codex";
import { findCodexSubagentParent } from "../engines/codex-rollout";
import { CodexSession, CodexSubagent } from "../engines/codex-session";
import { splitModel } from "../engines/common";
import { writeJsonAtomic } from "../env/fsx";
import { shuttingDown } from "../env/lifecycle";
import { log, now as nowSec, sleep } from "../env/log";
import { AGY_CLI, STATE } from "../env/paths";
import { Events } from "../events";
import { getAppPrefs } from "../plugins/settings";
import { housekeeping as sandboxHousekeeping, type Backend } from "../sandbox/index";
import { type StateStoreBridge } from "../sync/state";
import { Telemetry } from "../telemetry";
import { Session, type AcpHostView, type SessionHostBridge } from "../transcript/session";
import { type Item } from "../transcript/shape";
import { validSid, withinDir } from "../transcript/text";
import { ArtifactsManager } from "./artifacts";
import { checkAgyInputStall, reconcileLegacyAdoptedPrompt } from "./agy-recovery";
import { applyBoardDirectory, checkRecycleSourceFor, computeBoardState, resolveWhose } from "./board";
import {
  boardCwd,
  checkBoardCwd,
  claudeSessionOf,
  cleanupUploads,
  emitStoreList,
  emitStoreSubagents,
  ensureHistory,
  listedSessions,
  prepareDirectory,
  readAnnotation,
  restoreSessionPending,
  stagePending,
  runCatalog,
  saveStorePending,
  subagentRole,
  UPLOADS_MAX_AGE_SEC,
} from "./catalog";

export { boardCwd, claudeSessionOf, cleanupUploads, readAnnotation, subagentRole, UPLOADS_MAX_AGE_SEC };
import { inSlices, readFiles } from "./history";
import { BusyError, NotFoundError } from "./errors";
import {
  acpBusyOthersFor,
  acpOtherInTurnFor,
  adoptedPromptSinceFor,
  agyAccountOfSession,
  collectSandboxBusyDirs,
  handleAcpExit,
  handleAdoptedPromptDone,
  isAgyHostStale,
  isReleasable,
  markAgyHostStaleFor,
  recordAgyHostFor,
  releaseIdleSessions,
  resolveAcpFolder,
  setAgyAccountFor,
} from "./hosts";
import { NotificationManager } from "./notifications";
import {
  buildAgyEnginesMeta, buildClaudeEnginesMeta, buildCodexEnginesMeta, buildOrgBlob,
  claudeDefaultForAccount, claudeModelsForAccount, loadStoreCaches, restoreStoreOrg,
  saveStoreBoardSessions, saveStoreOrg, type AgySessionRec, type ClaudeSessionRec,
  type CodexSessionRec, type EngineMetaEntry, type OrgSessionRec,
} from "./persist";

export type { AgySessionRec, ClaudeSessionRec, CodexSessionRec, OrgSessionRec };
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

export const MODELS_CACHE = join(STATE, "models.json");
export const CLAUDE_MODELS_CACHE = join(STATE, "claude-models.json");
export const CODEX_MODELS_CACHE = join(STATE, "codex-models.json");
export const ORGANIZE_PATH = join(STATE, "organize.json");
export const BOARD_SESSIONS_PATH = join(STATE, "board.json");
export const AGY_SESSIONS_PATH = join(STATE, "agy.json");
export const CLAUDE_SESSIONS_PATH = join(STATE, "claude.json");
export const CODEX_SESSIONS_PATH = join(STATE, "codex.json");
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

export interface StoreOptions {
  agyDir?: string;
  stateDir?: string;
  artifactsDir?: string;
  events?: Events;
  telemetry?: Telemetry;
  sandboxBackend?: Backend;
  readOnly?: boolean;
  onHostReplaced?: (engine: EngineProcess) => void;
}

const EMPTY_ACTIVE_PROMPTS = new Map<string, number>();

export class Store {
  readonly agyDir: string;
  readonly stateDir: string;
  readonly events: Events;
  readonly telemetry: Telemetry;
  sandboxBackend: Backend;
  readonly readOnly: boolean;

  readonly sessions = new Map<string, Session>();
  readonly children = new Map<string, string[]>();
  readonly requests = new Map<string, PendingRequest>();

  models: Item[] | null = null;
  defaultModel: string | null = null;
  claudeModels: Item[] | null = null;
  private learnedClaude: string | null = null;
  get claudeDefault() { return policies.claudeDefaultModel ?? this.learnedClaude; }
  set claudeDefault(value: string | null) { this.learnedClaude = value; }
  codexModels: Item[] = codexCuratedModels();
  private learnedCodex = CODEX_DEFAULT_MODEL;
  get codexDefault() { return policies.codexDefaultModel ?? this.learnedCodex; }
  set codexDefault(value: string) { this.learnedCodex = value; }

  liveSeq = 0;
  booting = true;
  scanned = false;
  directoryReady = Promise.resolve(true);
  private scannedResolvers: Array<() => void> = [];
  private pumpRunning = false;
  private wakeResolver: (() => void) | null = null;
  private releaseTimer: NodeJS.Timeout | null = null;

  readonly pendingRestore = new Map<string, Item[]>();
  pendingSaved: string | null = null;
  private listSent: Map<string, string> | null = null;
  readonly subagentSnapsSent = new Map<string, string>();
  readonly summaryCache = new Map<string, { stamp: string; rows: Array<Record<string, unknown>> }>();
  readonly annCache = new Map<string, { stamp: string; note: Record<string, string> }>();

  org: { sessions: Record<string, OrgSessionRec> } = { sessions: {} };
  board = new Map<string, string>();
  boardNames = new Map<string, string>();
  boardLabels = new Map<string, string>();
  boardWakes = new Map<string, number>();
  boardWakeTitles = new Map<string, string>();
  boardNotify = new Map<string, boolean>();
  boardExplicit = new Set<string>();
  boardExplicitOrigin = new Set<string>();
  boardExplicitDefault = false;
  boardSavePending = false;
  lookSavePending = false;

  readonly notices = new Map<string, NoticeEntry>();
  agy: Record<string, AgySessionRec> = {};
  claude: Record<string, ClaudeSessionRec> = {};
  codex: Record<string, CodexSessionRec> = {};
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
    this.telemetry = opts.telemetry ?? new Telemetry(opts.readOnly ? ":memory:" : join(this.stateDir, "telemetry.db"));
    this.sandboxBackend = opts.sandboxBackend ?? "direct";
    this.readOnly = opts.readOnly ?? false;

    this._bridge = this.buildSessionBridge();
    this.loadCaches();

    const self = this;
    this.notifications = new NotificationManager(
      {
        now: () => self.now(),
        get sessions() { return self.sessions; },
        get boardNames() { return self.boardNames; },
        get boardNotify() { return self.boardNotify; },
        emitList: (quiet) => self.emitList(quiet),
        recordTelemetry: (kind, data) => self.telemetry.record(kind, data),
      },
      this.stateDir,
    );

    this.artifacts = new ArtifactsManager(
      {
        now: () => self.now(),
        get agyDir() { return self.agyDir; },
        get sessions() { return self.sessions; },
        get boardNames() { return self.boardNames; },
        hasRequest: (rid) => self.requests.has(rid),
        getSession: (sid) => self.get(sid),
        dropQuestion: (s, ans) => dropQuestion(self, s, ans ?? null),
        send: (s, text) => sendMessage(self, s, { text }),
        emit: (type, data) => self.events.emit(type, data),
      },
      this.stateDir,
      opts.artifactsDir,
    );

    this.pools = new EnginePools(
      {
        notify: (_engine, method, params) => onAcpNotify(this, method, params),
        request: (engine, method, params) => onAcpRequest(this, method, params, engine.kind),
        exited: (acp) => this.onAcpExit(acp),
        replaced: (acp) => opts.onHostReplaced?.(acp),
        promptDone: (_engine, sid, err) => this.onAdoptedPromptDone(sid, err as Record<string, unknown> | string | null | undefined),
        telemetry: (kind, data) => this.telemetry.record(kind, data),
      },
      {
        folderForSession: (sid, cwd) => this.acpFolder(sid, cwd),
        agyAccountOf: (sid) => this.agyAccountOf(sid),
        isSessionActive: (sid) => {
          if (this.pendingRestore.has(sid)) return true;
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

  stateFile(name: string): string {
    return join(this.stateDir, name);
  }

  resetListSent(): void {
    this.listSent = null;
  }

  private loadCaches(): void { loadStoreCaches(this); }

  private saveCatalog(file: string, models: Item[] | null, model: string | null): void {
    try { writeJsonAtomic(this.stateFile(file), { models, model }); }
    catch (e) { log("Could not save model catalog", file, e); }
  }

  saveModelsCache(): void { this.saveCatalog("models.json", this.models, this.defaultModel); }
  saveClaudeModelsCache(): void { this.saveCatalog("claude-models.json", this.claudeModels, this.learnedClaude); }
  saveCodexModelsCache(): void { this.saveCatalog("codex-models.json", this.codexModels, this.learnedCodex); }

  saveAgySessions(): void {
    try {
      writeJsonAtomic(this.stateFile("agy.json"), this.agy);
    } catch (e) { log("saveAgySessions failed", e); }
  }

  saveClaudeSessions(): void {
    try {
      writeJsonAtomic(this.stateFile("claude.json"), this.claude);
    } catch (e) { log("saveClaudeSessions failed", e); }
  }

  saveCodexSessions(): void {
    try {
      writeJsonAtomic(this.stateFile("codex.json"), this.codex);
    } catch (e) { log("saveCodexSessions failed", e); }
  }

  saveBoardSessions(): void { saveStoreBoardSessions(this); }
  saveOrg(): void { saveStoreOrg(this); }
  orgBlob(): Buffer { return buildOrgBlob(this); }
  restoreOrg(org: unknown): void { restoreStoreOrg(this, org); }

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
          const raw = acp.activePrompts;
          if (!raw) return EMPTY_ACTIVE_PROMPTS;
          let m: Map<string, number> | null = null;
          for (const k in raw) {
            if (!m) m = new Map<string, number>();
            m.set(k, raw[k]);
          }
          return m ?? EMPTY_ACTIVE_PROMPTS;
        },
      };
      this.hostViews.set(acp, view);
    }
    return view;
  }

  hostAcpSync(s: Session): EngineProcess | null {
    if (s.source === "claude") return this.pools.claudeByAccount.get(s.account || "claude-code") ?? null;
    if (s.source === "codex") return this.pools.codexByAccount.get(s.account || "codex") ?? null;
    return this.pools.agyPinned.get(s.id) ?? (this.pools.agyByKey.size ? this.pools.agyByKey.get(this.acpKey(s.id)) ?? null : null);
  }

  adoptedPromptSince(sid: string): number | null { return adoptedPromptSinceFor(this, sid); }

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
      claudeIds: { has: id => Object.hasOwn(self.claude, id) },
      get models() { return self.models; },
      get defaultModel() { return self.defaultModel; },
      get claudeModels() { return self.claudeModels; },
      get claudeDefault() { return self.claudeDefault; },
      claudeModelsFor: (account) => claudeModelsForAccount(self, account),
      claudeGatewayWindow: account => claudeGateway(claudeFind(account, { state: self.stateDir }))?.context,
      claudeDefaultFor: (account) => claudeDefaultForAccount(self, account),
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
      adoptedPromptSince: (sid) => self.adoptedPromptSince(sid),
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
    if (this.pumpRunning && !this.scanned) throw new BusyError("Session directory is still loading");
    const s = this.catalogSession(sid, source);
    ensureHistory(this, s);
    return s;
  }

  // Metadata discovery must not load transcripts or consume pending records.
  catalogSession(sid: string, source?: string | null): Session {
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
    if (!runCatalog(this)) throw new BusyError("Conversation summaries are locked");
  }

  listed(): Item[] { return listedSessions(this); }

  emitList(quiet = false): void {
    if (this.booting && this.pumpRunning && !quiet) return;
    this.listSent = emitStoreList(this, this.listSent, quiet);
  }

  // ---- Pump loop --------------------------------------------------------------------------

  startPump(): void {
    if (this.pumpRunning) return;
    if (!this.scanned) {
      stagePending(this);
      this.directoryReady = Promise.resolve(false);
    }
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
        if (doScan && (!boot || !this.scanned)) {
          const complete = runCatalog(this);
          // After boot we can keep polling the last complete catalog.
          if (boot && !complete) {
            await this.waitWake(PUMP_IDLE_INTERVAL_MS);
            continue;
          }
          if (boot) {
            this.scanned = true;
            for (const fn of this.scannedResolvers.splice(0)) fn();
          }
          lastScan = t;
        }
        if (doPoll) {
          if (boot) {
            this.directoryReady = prepareDirectory(this);
            const ready = await this.directoryReady;
            if (shuttingDown() || !this.pumpRunning) return;
            if (!this.readOnly) drainIdleQueues(this);
            if (!ready) {
              await this.waitWake(PUMP_IDLE_INTERVAL_MS);
              continue;
            }
          }
          await readFiles(this, boot);
          if (doScan) await this.artifacts.maybeScanAll(t, boot);
        }
        if (shuttingDown()) return;
        if (!this.readOnly) {
          this.savePending();
          drainIdleQueues(this);
        }
        if (doPoll) {
          await inSlices(this.sessions, ([sid, s]) => {
            if (!this.readOnly) {
              reconcileLegacyAdoptedPrompt(this, s);
              checkAgyInputStall(this, s);
            }
            if (s.busy || s.dirty || s.tail.length) this.artifacts.scanSession(sid);
          });
        }
        if (shuttingDown()) return;
        const [jobs, listChanged] = this.readOnly ? [[], false] : this.notifications.process(boot, t);
        await inSlices([...this.sessions.values()], s => {
          if (this.sessions.get(s.id) !== s) return;
          let needPeriodic = false;
          if (doScan && s.snapshot.size) {
            const bg = s.backgroundTasks;
            const bgKey = bg.length ? bg.map((b) => `${b.id}:${b.title}`).join("|") : "";
            needPeriodic =
              s.busy !== s.lastWorking ||
              s.pose !== s.lastPose ||
              bgKey !== s.lastBgKey;
          }
          if (s.dirty || s.tail.length || s.pending.length || needPeriodic) {
            s.flush(boot && !s.snapshotReady);
          }
          if (s.tail.length || s.dirty) hasActiveTail = true;
        });
        if (shuttingDown()) return;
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
        if (!this.readOnly && jobs.length) this.notifications.dispatchApns(jobs);
        if (!this.readOnly && (boot || t - lastCleanup >= 3600)) {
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

  bumpLiveSeq(n: number): void {
    this.liveSeq = Math.max(this.liveSeq, n);
  }

  savePending(): boolean { return saveStorePending(this); }
  restorePending(): void {
    stagePending(this);
    for (const s of this.sessions.values()) restoreSessionPending(this, s);
  }

  // ---- Antigravity account & host staleness tracking --------------------------------------

  agyAccountOf(sid: string | null | undefined): string { return agyAccountOfSession(this, sid); }
  acpKey(sid: string, cwd?: string | null): string { return agyPoolKey(this.acpFolder(sid, cwd), this.agyAccountOf(sid)); }
  setAgyAccount(sid: string, account?: string | null): string { return setAgyAccountFor(this, sid, account); }
  markAgyHostStale(sid: string, hostPid?: number | null): void { markAgyHostStaleFor(this, sid, hostPid); }
  recordAgyHost(sid: string, acp: EngineProcess): void { recordAgyHostFor(this, sid, acp); }
  agyHostIsStale(sid: string, acp: EngineProcess | null | undefined): boolean { return isAgyHostStale(this, sid, acp); }
  acpBusyOthers(sid: string, acp: EngineProcess): Set<string> { return acpBusyOthersFor(this, sid, acp); }
  acpOtherInTurn(sid: string, acp: EngineProcess): boolean { return acpOtherInTurnFor(this, sid, acp); }
  acpFolder(sid: string | null | undefined, cwd?: string | null): string { return resolveAcpFolder(this, sid, cwd); }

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

  boardState(): Promise<Record<string, unknown>> { return computeBoardState(this); }
  checkRecycleSource(oldSid?: string | null): { working: boolean; held: boolean } | null { return checkRecycleSourceFor(this, oldSid); }
  whose(conversationId?: string | null, toolUseId?: string | null, nonce?: string | null): Record<string, unknown> {
    return resolveWhose(this, conversationId, toolUseId, nonce);
  }
  boardDirectory(body: Record<string, unknown>): void { applyBoardDirectory(this, body); }

  // ---- Engine host access, idle release & exit handling -----------------------------------

  async acpOf(s: Session): Promise<EngineProcess> {
    if (s.source === "claude") return this.pools.getClaude(s.account);
    if (s.source === "codex") return this.pools.getCodex(s.account);
    checkBoardCwd(this, s);
    return this.pools.agyForSession(s.id);
  }

  hasAdoptedPrompt(s: Session): boolean {
    return this.hostAcpSync(s)?.activePrompts[s.id] !== undefined;
  }

  inTurn(s: Session): boolean {
    return Boolean(s.turn || s.inflight || s.queue.length || s.running || s.compacting);
  }

  releasable(s: Session, t: number): boolean { return isReleasable(this, s, t); }
  releaseIdle(): Promise<number> { return releaseIdleSessions(this); }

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

  sandboxBusyDirs(): string[] { return collectSandboxBusyDirs(this); }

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

  onAdoptedPromptDone(sid: string, error?: Record<string, unknown> | string | null): void { handleAdoptedPromptDone(this, sid, error); }
  onAcpExit(acp: EngineProcess): void { handleAcpExit(this, acp); }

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

  organize(s: Session, body: Record<string, unknown>): boolean {
    const mine = (this.org.sessions[s.id] ??= {});
    for (const key of ["title", "shape", "color"] as const) {
      if (key in body) {
        let val = body[key];
        if (typeof val === "string") val = val.trim();
        if (val == null || val === "") delete mine[key];
        else mine[key] = String(val);
      }
    }
    this.saveOrg();
    s.dirty = true;
    this.emitList();
    return false;
  }

  emitSubagents(quiet = false): void { emitStoreSubagents(this, quiet); }

  // ---- Engines meta -----------------------------------------------------------------------

  claudeEnginesMeta(): EngineMetaEntry[] { return buildClaudeEnginesMeta(this); }
  agyEnginesMeta(): EngineMetaEntry[] { return buildAgyEnginesMeta(this); }
  codexEnginesMeta(): EngineMetaEntry[] { return buildCodexEnginesMeta(this); }
  allEnginesMeta(): EngineMetaEntry[] {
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
  ): Promise<Record<string, unknown>> {
    return importConversation(this, sid, blob, opts);
  }

  // ---- R2State bridge ---------------------------------------------------------------------

  stateBridge(): StateStoreBridge {
    const self = this;
    return {
      get: (sid) => {
        try { return self.get(sid); } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },
      exportConversation: (s) => self.exportConversation(s as Session),
      importConversation: (sid, blob, opts) => self.importConversation(sid, blob, { restore: opts.restore }),
      orgBlob: () => self.orgBlob(),
      restoreOrg: (org) => self.restoreOrg(org),
    };
  }
}
