// The runner's WebSocket link to the Agentix hub (/exec/<machine>).
// Port of runner/link.py using `ws` + `@agentix/protocol`, calling Store and Router directly in-process
// (eliminating the loopback 127.0.0.1 HTTP hop and 1s/2s HTTP polling).

import { existsSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { type EngineInfo, HubMessage, issueText, type RunnerMessage } from "@agentix/protocol";
import { type Router } from "../api/router";
import { hubAddress, machineName, runnerKey } from "../env/identity";
import { shuttingDown } from "../env/lifecycle";
import { log, sleep } from "../env/log";
import { HOME, STATE } from "../env/paths";
import { type RunnerEvent } from "../events";
import { BusyError } from "../store/errors";
import { type Store } from "../store/index";
import { servicesConnected, servicesDisconnected, startServices } from "../sync/services";
import { nudge as nudgeShared } from "../sync/shared";
import { r2State } from "../sync/state";
import * as messaging from "../transcript/messaging";
import { type Item } from "../transcript/shape";
import { sessionInfo } from "../usage/info";
import {
  BOOTSTRAP_PATH,
  buildOfferedEngines,
  HaltedError,
  postEngineFor,
  RecycleBusyError,
  resolveTurnCwd,
  runBootstrapRefresh,
  isLocalWake,
  stepFrame,
  stepVersion,
  stepText,
  wsUrl,
  type PendingTunnelReq,
  type TurnState,
} from "./env-ops";
import { connectViaProxy, proxyForUrl } from "../env/proxy";
import { runTunnelRequest, TunnelWindow } from "./tunnel";
import { Progress } from "./progress";
import { BoardTitles } from "./titles";
import { acknowledgeHandoff } from "./handoff";
import { runUplink } from "./uplink";

export { stepText };

const isFinishedClose = (item: Item) => !item.live && messaging.isTerminalMessagingItem(item);
const localWakeFrame = (sid: string, item: Item) =>
  ({ type: "step", role: "wake", key: `h-${sid}:${item.id}`, text: "Local wake" });

export interface LinkOptions {
  machine?: string;
  key?: string;
  hubUrl?: string;
  instance?: string;
  onHandoff?: () => void;
  enableServices?: boolean;
  enableR2?: boolean;
  enableMirror?: boolean;
  stateDir?: string;
}

export class Link {
  readonly machine: string;
  readonly key: string;
  readonly hubHttpUrl: string;
  readonly hubWsUrl: string;
  readonly instance: string;
  private readonly enableServices: boolean;
  private readonly enableR2: boolean;
  private readonly enableMirror: boolean;
  private readonly stateDir: string;

  private ws: WebSocket | null = null;
  private backlog: string[] = [];
  readonly turns = new Map<string, TurnState>();
  readonly own = new Map<string, TurnState>();
  private lastEnded = new Map<string, number>();
  private pendingReqs = new Map<number, PendingTunnelReq>();
  private tunnelWindow = new TunnelWindow();
  private carrying = new Map<number, AbortController>();
  private offered: Record<string, EngineInfo> = {};

  private haltedFlag = false;
  private handingOff = false;
  private readonly onHandoff?: () => void;
  private swarmdRecycle = false;
  private progress = new Map<string, Progress>();
  private titles = new BoardTitles();
  private modelsSeen = new Map<string, string>();
  private heldSeen = new Set<string>();

  private followWaiters = new Map<string, Set<() => void>>();
  private unsubEvents: (() => void) | null = null;
  private boardCheckScheduled = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private mirrorTimer: NodeJS.Timeout | null = null;

  private reconcileRunning = false;
  private reconcilePending = false;
  private reconcileVersion: number | null = null;

  constructor(
    private readonly store: Store,
    private readonly router: Router,
    opts: LinkOptions = {},
  ) {
    this.onHandoff = opts.onHandoff;
    this.machine = opts.machine ?? machineName();
    this.key = opts.key ?? runnerKey();
    this.hubHttpUrl = (opts.hubUrl ?? hubAddress()).replace(/\/+$/, "");
    this.hubWsUrl = wsUrl(this.hubHttpUrl);
    this.instance = opts.instance ?? (process.env.AGENTIX_INSTANCE || "");
    this.enableServices = opts.enableServices ?? true;
    this.enableR2 = opts.enableR2 ?? true;
    this.enableMirror = opts.enableMirror ?? true;
    this.stateDir = opts.stateDir ?? STATE;
  }

  get halted(): boolean {
    return this.haltedFlag || shuttingDown();
  }

  halt(keepSocket = false): void {
    this.haltedFlag = true;
    for (const tracker of this.progress.values()) tracker.close();
    this.backlog = [];
    for (const ac of this.carrying.values()) ac.abort();
    this.carrying.clear();
    this.pendingReqs.clear();
    if (this.unsubEvents) {
      this.unsubEvents();
      this.unsubEvents = null;
    }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
    if (this.mirrorTimer) { clearInterval(this.mirrorTimer); this.mirrorTimer = null; }
    for (const set of this.followWaiters.values()) for (const fn of set) fn();
    this.followWaiters.clear();
    if (keepSocket) return;
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      try { sock.terminate(); } catch { /* ignore */ }
    }
  }

  sendMessage(msg: RunnerMessage): void {
    if (this.halted) return;
    const raw = JSON.stringify(msg);
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.backlog.length === 0) {
      try {
        this.ws.send(raw);
        return;
      } catch {
        /* fall through to backlog */
      }
    }
    this.backlog.push(raw);
    this.flushBacklog();
  }

  private flushBacklog(): void {
    if (this.halted || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    while (this.backlog.length) {
      if (this.halted || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const raw = this.backlog[0];
      try {
        this.ws.send(raw);
        this.backlog.shift();
      } catch {
        break;
      }
    }
  }

  // ---- Engines & Hello --------------------------------------------------------------------

  engines(): Record<string, EngineInfo> {
    return buildOfferedEngines(this.store.allEnginesMeta());
  }

  private async adoptWorking(): Promise<string[] | null> {
    try {
      const board = await this.store.boardState();
      const ours = new Set([...this.turns.values()].map((t) => t.sessionId).filter(Boolean));
      const working = Array.isArray(board.working) ? (board.working as string[]) : [];
      for (const sid of working) {
        if (!ours.has(sid) && !this.own.has(sid)) {
          this.own.set(sid, { sessionId: sid, recycleFrom: null, fromWatch: false, adopted: true, cancelled: false });
          void this.runOwnTurn(sid);
        }
      }
      const held = board.held;
      return Array.isArray(held) ? [...held].map(String).sort() : null;
    } catch {
      return null;
    }
  }

  async buildHello(): Promise<Extract<RunnerMessage, { type: "hello" }>> {
    this.offered = this.engines();
    const held = await this.adoptWorking();
    const msg: Extract<RunnerMessage, { type: "hello" }> = {
      type: "hello",
      home: "~",
      engines: this.offered,
      busy: [...this.turns.keys()].sort(),
      own: [...this.own.keys()].sort(),
      always_on: process.platform === "linux",
      default: this.instance === "default",
      on_demand: this.instance === "on_demand",
      progress: 1,
      messaging: 2,
      recycle: 2,
      message_id: 2,
      ...(held !== null ? { held } : {}),
    };
    return msg;
  }

  // ---- Event-driven board watch (replaces 1s/2s loopback HTTP polling) --------------------

  private startEventWatch(): void {
    if (this.unsubEvents) return;
    this.unsubEvents = this.store.events.on((ev: RunnerEvent) => {
      if (this.halted) return;
      const sid = typeof ev.session === "string" ? ev.session : null;
      if (sid) this.notifyFollower(sid);
      if (ev.type === "reset") {
        for (const set of this.followWaiters.values()) for (const fn of set) fn();
      }
      if (ev.type === "state" || ev.type === "list" || ev.type === "reset") {
        this.scheduleBoardCheck();
      }
    });
  }

  private notifyFollower(sid: string): void {
    const waiters = this.followWaiters.get(sid);
    if (!waiters) return;
    for (const fn of [...waiters]) fn();
  }

  private waitSessionEvent(sid: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const set = this.followWaiters.get(sid);
        if (set) {
          set.delete(finish);
          if (!set.size) this.followWaiters.delete(sid);
        }
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      let set = this.followWaiters.get(sid);
      if (!set) {
        set = new Set();
        this.followWaiters.set(sid, set);
      }
      set.add(finish);
    });
  }

  private scheduleBoardCheck(): void {
    if (this.boardCheckScheduled || this.halted) return;
    this.boardCheckScheduled = true;
    queueMicrotask(() => {
      this.boardCheckScheduled = false;
      void this.syncBoardState();
    });
  }

  private async syncBoardState(): Promise<void> {
    if (this.halted) return;
    try {
      const pollTs = performance.now() / 1000;
      const board = await this.store.boardState();
      if (this.halted) return;
      this.titles.sync((board.titles || {}) as Record<string, string>, msg => this.sendMessage(msg));
      const models = (board.models || {}) as Record<string, string>;
      for (const [sid, model] of Object.entries(models)) {
        if (this.modelsSeen.has(sid) && this.modelsSeen.get(sid) !== model) {
          this.sendMessage({ type: "model", session_id: sid, model });
        }
        this.modelsSeen.set(sid, model);
      }
      if (this.swarmdRecycle) {
        const curHeld = new Set<string>(Array.isArray(board.held) ? (board.held as string[]) : []);
        for (const sid of curHeld) {
          if (!this.heldSeen.has(sid)) this.sendMessage({ type: "session_held", session_id: sid, held: true });
        }
        for (const sid of this.heldSeen) {
          if (!curHeld.has(sid)) this.sendMessage({ type: "session_held", session_id: sid, held: false });
        }
        this.heldSeen = curHeld;
      }
      const working = Array.isArray(board.working) ? (board.working as string[]) : [];
      for (const sid of working) {
        this.ensureOwnTurn(sid, pollTs, true);
      }
    } catch { /* transient */ }
  }

  private ensureOwnTurn(sid: string, pollTs: number | null = null, fromWatch = false): void {
    if (this.halted || !sid) return;
    if (pollTs !== null && (this.lastEnded.get(sid) || 0) >= pollTs) return;
    for (const t of this.turns.values()) if (t.sessionId === sid) return;
    if (this.own.has(sid)) return;
    this.own.set(sid, { sessionId: sid, recycleFrom: null, fromWatch, adopted: false, cancelled: false });
    void this.runOwnTurn(sid);
  }

  // ---- Main WebSocket lifecycle -----------------------------------------------------------

  async run(): Promise<void> {
    if (this.enableR2) {
      const [inPlace, pendingSaves] = r2State.consumeInPlaceRestart();
      if (inPlace) r2State.skipRestoreInPlace(pendingSaves);
      else await r2State.restore();
    }
    if (this.enableServices) startServices();
    this.startEventWatch();

    if (this.enableMirror) {
      this.mirrorTimer = setInterval(() => {
        if (!this.store.booting && this.ws && this.ws.readyState === WebSocket.OPEN && !this.halted) {
          void runUplink(this.store, this.machine, {
            stateDir: this.stateDir,
            hubUrl: this.hubHttpUrl,
            token: this.key,
          })
            .then((r) => log("uplink:", JSON.stringify(r)))
            .catch((e) => log("uplink failed:", e));
        }
      }, 600_000);
      this.mirrorTimer.unref?.();
    }

    let needCatchUp = false;
    while (!this.halted && !this.handingOff) {
      try {
        const helloMsg = await this.buildHello();
        if (this.halted) break;
        const url = `${this.hubWsUrl}/exec/${encodeURIComponent(this.machine)}${this.instance === "on_demand" ? "?on_demand=1" : ""}`;
        const ws = await this.dial(url);
        if (this.halted) {
          try { ws.terminate(); } catch { /* ignore */ }
          break;
        }
        this.ws = ws;
        this.tunnelWindow = new TunnelWindow();
        this.heldSeen = new Set(helloMsg.held ?? []);
        ws.send(JSON.stringify(helloMsg));
        log("connected to", this.hubWsUrl);
        if (this.enableServices) servicesConnected();
        if (needCatchUp && this.enableR2) {
          needCatchUp = false;
          void r2State.catchUp().catch((e) => log("r2 catchUp failed", e));
        }
        this.flushBacklog();
        void this.syncBoardState();
        const reason = await this.driveSocket(ws);
        if (this.halted) break;
        log("connection to hub lost:", reason);
        if (this.enableServices) servicesDisconnected();
        needCatchUp = true;
      } catch (e: unknown) {
        if (this.halted) break;
        const emsg = e instanceof Error ? e.message : String(e);
        if (emsg.includes("409")) needCatchUp = true;
        log("hub unreachable:", emsg);
        if (this.enableServices) servicesDisconnected();
      } finally {
        this.swarmdRecycle = false;
        this.titles = new BoardTitles();
        this.heldSeen.clear();
        if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
        if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
        if (this.ws) {
          try { this.ws.terminate(); } catch { /* ignore */ }
          this.ws = null;
        }
        for (const ac of this.carrying.values()) ac.abort();
        this.carrying.clear();
        this.pendingReqs.clear();
        this.backlog = this.backlog.filter((t) => !t.startsWith('{"type":"http_'));
      }
      if (this.halted || this.handingOff) break;
      await sleep(3000);
    }
  }

  private async dial(url: string): Promise<WebSocket> {
    const u = new URL(url);
    const proxy = proxyForUrl(u);
    const headers = {
      Authorization: `Bearer ${this.key}`,
      "User-Agent": "agentix-runner",
    };

    // HTTP bodies already use raw deflate. Per-frame compression serializes
    // control messages and tunnel replies behind every pending zlib callback.
    let wsOpts: WebSocket.ClientOptions = {
      headers, handshakeTimeout: 20_000, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false,
    };
    if (proxy) {
      const sock = await connectViaProxy(proxy, u);
      wsOpts = { ...wsOpts, createConnection: () => sock };
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, wsOpts);
      const onErr = (err: Error) => reject(err);
      ws.on("error", onErr);
      ws.once("close", () => ws.off("error", onErr));
      ws.once("unexpected-response", (_req, res) => {
        reject(new Error(`hub refused: HTTP ${res.statusCode}`));
        // terminate() emits an asynchronous error while the handshake is pending.
        res.resume();
        ws.terminate();
      });
      ws.once("open", () => {
        ws.off("error", onErr);
        resolve(ws);
      });
    });
  }

  private driveSocket(ws: WebSocket): Promise<string> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (reason: string) => {
        if (settled) return;
        settled = true;
        if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
        if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
        for (const tracker of this.progress.values()) tracker.close();
        resolve(reason);
      };

      const resetPongTimeout = () => {
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = setTimeout(() => {
          try { ws.terminate(); } catch { /* ignore */ }
          finish("pong timeout (60s)");
        }, 60_000);
        this.pongTimer.unref?.();
      };
      resetPongTimeout();

      this.pingTimer = setInterval(() => {
        if (this.halted || ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send("ping");
          const cur = this.engines();
          if (JSON.stringify(cur) !== JSON.stringify(this.offered)) {
            this.offered = cur;
            ws.send(JSON.stringify({ type: "engines", engines: cur }));
          }
        } catch (e: unknown) {
          finish(`send ping failed: ${e instanceof Error ? e.message : e}`);
        }
      }, 20_000);
      this.pingTimer.unref?.();

      ws.on("message", (data: WebSocket.RawData) => {
        resetPongTimeout();
        if (this.halted) return;
        const bytes = Array.isArray(data) ? Buffer.concat(data) : data;
        const text = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : Buffer.from(bytes).toString("utf8");
        if (text === "pong") return;
        let raw: unknown;
        try { raw = JSON.parse(text); }
        catch { log("invalid hub JSON"); return; }
        const msg = HubMessage.safeParse(raw);
        if (!msg.success) { log("invalid hub message", issueText(msg.error)); return; }
        this.handleHubMessage(msg.data);
      });

      ws.once("close", (code, reason) => finish(`closed (${code} ${reason.toString("utf8")})`));
      ws.once("error", (err) => finish(`error: ${err.message}`));
    });
  }

  // ---- Hub → Runner message dispatch ------------------------------------------------------

  private handleHubMessage(m: HubMessage): void {
    if (m.type === "http_ack") return this.tunnelWindow.ack();
    if (m.type === "progress") return this.progress.get(m.session)?.event(m.event);
    if (this.handingOff && m.type !== "cancel" && m.type !== "http_abort") {
      if (m.type === "send") this.sendMessage({ type: "turn_end", agent: m.agent, turn: m.turn,
        stop: "error", error: "Runner is handing off", undelivered: true });
      if (m.type === "http") {
        this.sendMessage({ type: "http_head", id: m.id, status: 503, headers: {} });
        this.sendMessage({ type: "http_end", id: m.id });
      }
      return;
    }
    switch (m.type) {
      case "http": {
        const entry: PendingTunnelReq = { head: m, chunks: [], left: m.chunks || 0 };
        if (entry.left <= 0) {
          void this.carryTunnel(m, Buffer.alloc(0));
        } else {
          this.pendingReqs.set(m.id, entry);
        }
        return;
      }
      case "http_data": {
        const req = this.pendingReqs.get(m.id);
        if (!req) return;
        req.chunks.push(Buffer.from(m.data, "base64"));
        req.left -= 1;
        if (req.left <= 0) {
          this.pendingReqs.delete(m.id);
          void this.carryTunnel(req.head, Buffer.concat(req.chunks));
        }
        return;
      }
      case "http_abort": {
        this.pendingReqs.delete(m.id);
        const ac = this.carrying.get(m.id);
        if (ac) ac.abort();
        return;
      }
      case "shared":
        nudgeShared();
        return;
      case "config":
        if (m.name === "environment") this.reconcileEnvironment(m.version);
        return;
      case "names":
        this.swarmdRecycle = Boolean(m.caps?.recycle);
        this.titles.directory(m);
        this.store.boardDirectory(m);
        void this.syncBoardState();
        return;
      case "organize": {
        const body: Record<string, unknown> = {};
        if (m.title !== undefined) body.title = m.title;
        if (m.shape !== undefined) body.shape = m.shape;
        if (m.color !== undefined) body.color = m.color;
        if (Object.keys(body).length) {
          try {
            this.store.organize(this.store.get(m.session), body);
          } catch { /* retired session */ }
        }
        return;
      }
      case "error":
        if (m.session && m.text) {
          try {
            this.store.recordError(this.store.get(m.session), m.text);
          } catch { /* retired session */ }
        }
        return;
      case "set_engine":
        if (m.session_id) {
          void (async () => {
            try {
              await this.store.setModel(this.store.get(m.session_id), m.model, m.engine, true);
            } catch (e) {
              log("set_engine failed", m.session_id, e);
            }
          })();
        }
        return;
      case "handoff":
        this.handingOff = true;
        this.onHandoff?.();
        return;
      case "whose":
        this.handleWhose(m);
        return;
      case "send": {
        const turn: TurnState = {
          sessionId: m.session_id ?? null,
          recycleFrom: m.recycle_from ?? null,
          fromWatch: false,
          adopted: false,
          cancelled: false,
        };
        this.turns.set(m.agent, turn);
        void this.runBoardTurn(m, turn);
        return;
      }
      case "cancel": {
        const reqSid = m.session_id ?? null;
        let turn: TurnState | undefined = this.turns.get(m.agent);
        if (turn && reqSid && turn.sessionId !== reqSid && turn.recycleFrom !== reqSid) turn = undefined;
        if (!turn && reqSid && this.own.has(reqSid)) turn = this.own.get(reqSid);
        if (turn) {
          turn.cancelled = true;
          if (turn.sessionId) {
            this.progress.get(turn.sessionId)?.close();
            try {
              void this.store.cancel(this.store.get(turn.sessionId)).catch((e) => log("cancel failed", turn!.sessionId, e));
            } catch { /* ignore */ }
          }
        }
        return;
      }
    }
  }

  // ---- In-process HTTP Tunnel (zero loopback!) --------------------------------------------

  private carryTunnel(m: Extract<HubMessage, { type: "http" }>, body: Buffer): Promise<void> {
    if (!this.ws) return Promise.resolve();
    return runTunnelRequest(
      {
        socket: this.ws,
        window: this.tunnelWindow,
        router: this.router,
        carrying: this.carrying,
        isHalted: () => this.halted,
        sendMessage: (msg) => this.sendMessage(msg),
        adoptRecycledSession: (sid) => this.ensureOwnTurn(sid, null, false),
      },
      m,
      body,
    );
  }

  // ---- Whose ------------------------------------------------------------------------------

  private handleWhose(m: Extract<HubMessage, { type: "whose" }>): void {
    if (this.halted) return;
    let answer: Record<string, unknown> = {};
    try {
      answer = this.store.whose(m.conversation_id ?? null, m.tool_use_id ?? null, m.nonce ?? null);
      const sid = answer.session_id ? String(answer.session_id) : null;
      if (!answer.agent && sid) {
        for (const [name, t] of this.turns) {
          if (t.sessionId === sid) {
            answer.agent = name;
            break;
          }
        }
      }
      if (!answer.cwd && !answer.agent) answer = {};
    } catch (e) {
      log("whose failed", e);
    }
    const payload: Record<string, unknown> = { type: "whose_answer", id: m.id };
    for (const [k, v] of Object.entries(answer)) if (v) payload[k] = v;
    this.sendMessage(payload as RunnerMessage);
  }

  private async follow(sid: string, seen: Map<string, string>, emit: (msg: Record<string, unknown>) => void,
    skipUser: string | null = null, person = false): Promise<[string, string | null]> {
    const tracker = new Progress(this.store, this.store.get(sid), this.stateDir, person);
    this.progress.set(sid, tracker);
    try { return await this.followSteps(sid, seen, emit, skipUser, tracker); }
    finally { tracker.close(); this.progress.delete(sid); }
  }

  private async followSteps(sid: string, seen: Map<string, string>, emit: (msg: Record<string, unknown>) => void,
    skipUser: string | null, tracker: Progress): Promise<[string, string | null]> {
    const kinds = new Set(["agent", "tool", "error", "user"]);
    const errors = new Map<string, string>();
    const started = performance.now() / 1000;
    let rested = 0;
    let restStart: number | null = null;
    let said: [string, string] | null = null;
    let page: Record<string, unknown> = { items: [], working: false };

    while (rested < 3) {
      if (this.halted) throw new HaltedError();
      await this.waitSessionEvent(sid, 1000);
      if (this.halted) throw new HaltedError();
      const s = this.store.get(sid);
      s.readDb();
      tracker.tick();
      page = s.page(40, null)[0];
      const items: Item[] = Array.isArray(page.items) ? page.items : [];
      let emittedThisPass = false;
      for (const [index, item] of items.entries()) {
        const text = stepText(item);
        const version = stepVersion(item, text);
        // Send the boundary once, without forwarding private callback contents.
        if (!seen.has(item.id) && !item.live && isLocalWake(s, item) &&
            !items.slice(index + 1).some(isFinishedClose)) {
          emit(localWakeFrame(sid, item));
          emittedThisPass = true;
        }
        if (item.kind !== "tool" && !seen.has(item.id) && said && said[0] === item.kind && said[1] === text) {
          seen.set(item.id, version);
        }
        if (kinds.has(item.kind) && text) {
          if (!rested && (item.live || item.kind === "error")) continue;
          if (seen.get(item.id) !== version) {
            if (item.kind === "user" && skipUser !== null && text.trim() === skipUser) {
              skipUser = null;
              seen.set(item.id, version);
              continue;
            }
            emit(stepFrame(s, item, text));
            emittedThisPass = true;
            said = [item.kind, text];
            if (item.kind === "error") errors.set(item.id, text);
            seen.set(item.id, version);
          }
        } else {
          seen.set(item.id, version);
        }
      }
      const nowMono = performance.now() / 1000;
      const pendingWork = Boolean(page.working) || s.queue.length > 0 || s.loading;
      if (!pendingWork && nowMono - started > 5) {
        if (restStart === null || emittedThisPass) {
          restStart = nowMono;
          rested = 1;
        } else {
          // Require 3 consecutive quiet seconds (matching Python's 3x 1s sleep loop), not 3 rapid event wakes.
          rested = 1 + Math.floor(nowMono - restStart);
        }
      } else {
        restStart = null;
        rested = 0;
      }
    }

    const items: Item[] = Array.isArray(page.items) ? page.items : [];
    const left = items.filter((it) => errors.has(it.id)).map((it) => errors.get(it.id)!);
    return left.length ? ["error", left[left.length - 1]] : ["end_turn", null];
  }

  private reportContextAsync(sid: string | null): void {
    if (!sid || this.halted || !this.swarmdRecycle) return;
    queueMicrotask(() => {
      if (this.halted || !this.swarmdRecycle) return;
      try {
        const info = sessionInfo(this.store.get(sid));
        const used = (info.context as { used?: unknown } | undefined)?.used;
        if (typeof used === "number" && used >= 0 && !this.halted && this.swarmdRecycle) {
          this.sendMessage({ type: "session_context", session_id: sid, context_used: Math.trunc(used) });
        }
      } catch { /* ignore */ }
    });
  }

  // ---- Own turns (user typed in app) ------------------------------------------------------

  private async runOwnTurn(sid: string): Promise<void> {
    if (this.halted) return;
    const turn = this.own.get(sid);
    const fromWatch = Boolean(turn?.fromWatch);
    const adopted = Boolean(turn?.adopted);
    const emit = (msg: Record<string, unknown>) => {
      if (!this.halted) this.sendMessage({ ...msg, session_id: sid } as RunnerMessage);
    };
    let stop = "end_turn";
    let error: string | null = null;
    let sentOwnTurn = false;
    try {
      const s = this.store.get(sid);
      s.readDb();
      const page = s.page(40, null)[0];
      if (fromWatch && !page.working) {
        if (!turn || this.own.get(sid) === turn) this.own.delete(sid);
        return;
      }
      if (adopted && !page.working) {
        if (this.halted) return;
        if (!turn || this.own.get(sid) === turn) this.own.delete(sid);
        this.lastEnded.set(sid, performance.now() / 1000);
        this.sendMessage({ type: "own_end", session_id: sid, stop: "end_turn", error: null });
        return;
      }
      const items: Item[] = Array.isArray(page.items) ? page.items : [];
      const said = items.findLastIndex(it => it.kind === "user");
      const replied = items.findLastIndex(it => !it.live && (it.kind === "agent" || it.kind === "error"
        || messaging.isUserMessageItem(it) || messaging.isNoReplyItem(it)));
      const lastOpener = items.findLastIndex(it => it.kind === "user" || it.kind === "inbox" || isLocalWake(s, it));
      const opener = items[lastOpener];
      const open = lastOpener >= 0 && !items.slice(lastOpener + 1).some(isFinishedClose);
      const hasActiveUserTurn = open && lastOpener === said;
      const effectiveAdopted = adopted || (fromWatch && !hasActiveUserTurn);
      emit({ type: "own_turn", ...(effectiveAdopted ? { adopted: true } : {}) });
      sentOwnTurn = true;
      const start = said > replied ? said : items.length;
      const seen = new Map<string, string>();
      for (const it of items.slice(0, start)) seen.set(it.id, stepVersion(it));
      // Report a pending callback before follow waits. An error or interim text
      // after the callback does not close it.
      if (open && !opener.live && isLocalWake(s, opener)) {
        emit(localWakeFrame(sid, opener));
        seen.set(opener.id, stepVersion(opener));
      }
      [stop, error] = await this.follow(sid, seen, emit);
      if (turn?.cancelled) {
        stop = "cancelled";
        error = null;
      }
    } catch (e) {
      if (e instanceof HaltedError || this.halted) return;
      log("own turn failed", sid, e);
      if (!sentOwnTurn) {
        if (!turn || this.own.get(sid) === turn) this.own.delete(sid);
        return;
      }
    }
    if (this.halted) return;
    if (this.enableR2) r2State.save(sid);
    if (!turn || this.own.get(sid) === turn) this.own.delete(sid);
    this.lastEnded.set(sid, performance.now() / 1000);
    this.sendMessage({ type: "own_end", session_id: sid, stop, error });
    this.reportContextAsync(sid);
  }

  // ---- Board turns (hub `send`) -----------------------------------------------------------

  private async runBoardTurn(m: Extract<HubMessage, { type: "send" }>, turn: TurnState): Promise<void> {
    if (this.halted) return;
    const emit = (msg: Record<string, unknown>) => {
      if (!this.halted) this.sendMessage({ ...msg, agent: m.agent } as RunnerMessage);
    };
    let stop = "end_turn";
    let error: string | null = null;
    let given = false;
    let undelivered = false;
    let handed = false;
    try {
      let sid = m.session_id ?? null;
      const seen = new Map<string, string>();
      let recycleFrom = m.recycle_from ?? null;
      let sendText = m.text;

      if (!sid && recycleFrom) {
        if (this.own.has(recycleFrom)) {
          throw new RecycleBusyError("recycle_busy", true, false);
        }
        const blocked = this.store.checkRecycleSource(recycleFrom);
        if (blocked) {
          if (blocked.working) throw new RecycleBusyError("recycle_busy", true, blocked.held);
          if (this.swarmdRecycle) {
            this.sendMessage({ type: "session_held", session_id: recycleFrom, held: true });
          }
          sid = turn.sessionId = recycleFrom;
          sendText = m.fallback_text || sendText;
          recycleFrom = null;
        } else {
          const cwd = resolveTurnCwd(m.cwd, this.instance, m.repo);
          given = true;
          const made = await this.store.newSession({
            text: sendText,
            cwd,
            model: m.model,
            agent: m.agent,
            engine: postEngineFor(m.engine || ""),
            by: m.by ?? null,
            title: m.title ?? null,
            repo: m.repo ?? null,
            messageId: m.message_id ?? null,
          });
          handed = true;
          sid = turn.sessionId = made.id;
          emit({ type: "session", session_id: sid, recycled_from: recycleFrom });
        }
      }

      if (sid && !handed) {
        const s = this.store.get(sid);
        s.readDb();
        const page = s.page(40, null)[0];
        for (const it of (page.items || []) as Item[]) seen.set(it.id, stepVersion(it));
        const eng = m.engine || "";
        const isClaude = eng === "claude-code" || eng.startsWith("claude-");
        const isCodex = eng === "codex" || eng.startsWith("codex-");
        const isAgy = eng === "antigravity" || eng.startsWith("antigravity-");
        const def = isClaude ? "claude-code" : isCodex ? "codex" : "antigravity";
        const acctChanged = (isClaude || isCodex || isAgy) && (page.account || def) !== eng;
        if ((m.model && page.model !== m.model) || acctChanged) {
          await this.store.setModel(s, m.model, isClaude || isCodex || isAgy ? eng : null, false);
        }
        given = true;
        this.store.markBoard(s.id, m.agent);
        this.store.send(s, {
          text: sendText,
          by: m.by ?? null,
          messageId: m.message_id ?? null,
        });
        handed = true;
      } else if (!handed) {
        const cwd = resolveTurnCwd(m.cwd, this.instance, m.repo);
        given = true;
        const made = await this.store.newSession({
          text: sendText,
          cwd,
          model: m.model,
          agent: m.agent,
          engine: postEngineFor(m.engine || ""),
          by: m.by ?? null,
          title: m.title ?? null,
          repo: m.repo ?? null,
          messageId: m.message_id ?? null,
        });
        handed = true;
        sid = turn.sessionId = made.id;
        emit({ type: "session", session_id: sid });
      }

      const skipUser = m.by ? null : (sendText || "").trim();
      [stop, error] = await this.follow(sid!, seen, emit, skipUser, m.person_turn);
      if (turn.cancelled) {
        stop = "cancelled";
        error = null;
      }
    } catch (e: unknown) {
      if (e instanceof HaltedError || this.halted) return;
      stop = "error";
      error = e instanceof Error ? e.message : String(e);
      undelivered = e instanceof BusyError && !handed;
      given = given && !undelivered;
      log("turn failed", m.agent, e);
    }
    if (this.halted) return;
    log("turn", m.turn, "of", m.agent, stop, error || "", given || stop !== "error" ? "" : "(not given)");
    if (this.enableR2 && turn.sessionId) r2State.save(turn.sessionId);
    if (this.turns.get(m.agent) === turn) this.turns.delete(m.agent);
    if (turn.sessionId) this.lastEnded.set(turn.sessionId, performance.now() / 1000);
    this.sendMessage({
      type: "turn_end",
      agent: m.agent,
      turn: m.turn,
      stop,
      error,
      undelivered: stop === "error" && undelivered,
    });
    if (!(stop === "error" && undelivered)) this.reportContextAsync(turn.sessionId);
  }

  // ---- Handoff & environment reconciliation -----------------------------------------------

  async drainTurns(): Promise<number> {
    log("handing off: waiting for", this.turns.size + this.own.size, "turns");
    const deadline = performance.now() + 14 * 60_000;
    while ((this.turns.size || this.own.size) && performance.now() < deadline) {
      await sleep(2000);
    }
    return Math.max(10_000, deadline - performance.now() + 30_000);
  }

  acknowledgeHandoff(): Promise<void> {
    return acknowledgeHandoff(this.ws);
  }

  private reconcileEnvironment(version?: number): void {
    if (!existsSync(BOOTSTRAP_PATH)) return;
    this.reconcileVersion = version ?? null;
    if (this.reconcileRunning) {
      this.reconcilePending = true;
      return;
    }
    this.reconcileRunning = true;
    this.reconcilePending = false;
    void this.reconcileLoop();
  }

  private async reconcileLoop(): Promise<void> {
    try {
      for (;;) {
        await runBootstrapRefresh(this.reconcileVersion);
        if (this.reconcilePending) {
          this.reconcilePending = false;
          continue;
        }
        break;
      }
    } finally {
      this.reconcileRunning = false;
    }
  }
}

export function startLink(store: Store, router: Router, opts: LinkOptions = {}): Link | null {
  const name = opts.machine ?? machineName();
  const key = opts.key ?? runnerKey();
  if (!name || !key) {
    log("no key or machine name in ~/.config/agentix: not linked to hub");
    return null;
  }
  const link = new Link(store, router, { ...opts, machine: name, key });
  void link.run();
  return link;
}
