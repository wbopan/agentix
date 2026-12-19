// The runner's WebSocket link to the Agentix hub (/exec/<machine>).
// Port of runner/link.py using `ws` + `@agentix/protocol`, calling Store and Router directly in-process
// (eliminating the loopback 127.0.0.1 HTTP hop and 1s/2s HTTP polling).

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { join, sep } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { createDeflateRaw, constants as zlibConstants, type DeflateRaw } from "node:zlib";
import WebSocket from "ws";
import { type HubMessage, type RunnerMessage } from "@agentix/protocol";
import { type Router } from "../api/router";
import { hubAddress, machineName, runnerKey } from "../env/identity";
import { shuttingDown } from "../env/lifecycle";
import { log, sleep } from "../env/log";
import { expandHome, HOME, STATE } from "../env/paths";
import { type RunnerEvent } from "../events";
import { BusyError } from "../store/errors";
import { type Store } from "../store/index";
import { servicesConnected, servicesDisconnected, servicesHalt, startServices } from "../sync/services";
import { nudge as nudgeShared } from "../sync/shared";
import { r2State } from "../sync/state";
import * as messaging from "../transcript/messaging";
import { type Item } from "../transcript/shape";
import { sessionInfo } from "../usage/info";
import { runUplink } from "./uplink";

const BOOTSTRAP_PATH = "/opt/agentix/bootstrap.py";
const STEP_LIMIT = 200_000;
const SSE_BATCH_MS = 500;
const KEEPALIVE_RE = /^(?:(?::|retry:)[^\n]*\n)+\n/gm;
const KEEP_HEADERS = new Set([
  "content-type",
  "cache-control",
  "content-disposition",
  "etag",
  "last-modified",
  "accept-ranges",
  "content-range",
  "content-length",
  "location",
]);

const FALLBACK_ENGINES: Record<string, { models: string[]; default: string; family: string }> = {
  antigravity: { models: ["gemini-4-neon-high", "gemini-4-neon-low"], default: "gemini-4-neon-high", family: "antigravity" },
  "claude-code": { models: ["default", "opus", "sonnet", "haiku"], default: "default", family: "claude-code" },
  codex: { models: ["gpt-6.3-astra@high", "gpt-6.2-sol@high", "gpt-6.1-terra@high", "gpt-6-luna@high"], default: "gpt-6.3-astra@high", family: "codex" },
};

class HaltedError extends Error {}

class RecycleBusyError extends BusyError {
  constructor(
    message: string,
    readonly working: boolean,
    readonly held: boolean,
  ) {
    super(message);
  }
}

interface TurnState {
  sessionId: string | null;
  recycleFrom: string | null;
  fromWatch: boolean;
  adopted: boolean;
  cancelled: boolean;
}

interface PendingTunnelReq {
  head: Extract<HubMessage, { type: "http" }>;
  chunks: Buffer[];
  left: number;
}

export function stepText(item: Item): string {
  if (item.kind === "commentary") return "";
  if (item.kind !== "tool") return String(item.text || "");
  const tool = item.tool || {};
  if (tool.name === "user_message") {
    const text = messaging.userMessageText(item);
    if (text) return text;
  }
  return (["name", "summary", "detail"] as const)
    .map((k) => (tool[k] ? String(tool[k]) : ""))
    .filter(Boolean)
    .join("\n");
}

function proxyFor(host: string): { host: string; port: number } | null {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (!raw) return null;
  const noProxy = (process.env.no_proxy || process.env.NO_PROXY || "").split(",");
  for (const item of noProxy) {
    const entry = item.trim().replace(/^\.+/, "");
    if (entry && (host === entry || host.endsWith("." + entry))) return null;
  }
  try {
    const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
    return { host: u.hostname, port: Number(u.port) || 8080 };
  } catch {
    return null;
  }
}

function connectViaProxy(proxy: { host: string; port: number }, targetHost: string, targetPort: number, secure: boolean): Promise<import("node:stream").Duplex> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(proxy.port, proxy.host);
    const timer = setTimeout(() => {
      sock.destroy(new Error("proxy CONNECT timed out"));
    }, 20_000);
    let head = Buffer.alloc(0);
    const onErr = (e: Error) => {
      clearTimeout(timer);
      reject(e);
    };
    sock.once("error", onErr);
    sock.once("connect", () => {
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx < 0) return;
      sock.off("data", onData);
      sock.off("error", onErr);
      clearTimeout(timer);
      const statusLine = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      if (!(`${statusLine} `).includes(" 200 ")) {
        sock.destroy();
        reject(new Error(`proxy refused: ${statusLine}`));
        return;
      }
      if (secure) {
        const tlsSock = tlsConnect({ socket: sock, servername: targetHost });
        tlsSock.once("error", reject);
        tlsSock.once("secureConnect", () => {
          tlsSock.off("error", reject);
          resolve(tlsSock);
        });
      } else {
        resolve(sock);
      }
    };
    sock.on("data", onData);
  });
}

function wsUrl(httpBase: string): string {
  return httpBase.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
}

function bootstrapScript(): string {
  const repoScript = join(HOME, "projects", "infra", "apps", "swarm", "runtime", "bootstrap.py");
  if (existsSync(repoScript)) return repoScript;
  return BOOTSTRAP_PATH;
}

export interface LinkOptions {
  machine?: string;
  key?: string;
  hubUrl?: string;
  instance?: string;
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
  private carrying = new Map<number, AbortController>();
  private offered: Record<string, any> = {};

  private haltedFlag = false;
  private handingOff = false;
  private swarmdRecycle = false;
  private titlesSeen = new Map<string, string>();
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

  halt(): void {
    this.haltedFlag = true;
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

  engines(): Record<string, any> {
    const unified = this.store.allEnginesMeta();
    const found: Record<string, any> = {};
    const hasAgy = existsSync(join(HOME, ".local", "bin", "agy"));
    const hasClaude = existsSync(join(HOME, ".local", "bin", "claude"));
    const hasCodex =
      existsSync(join(HOME, ".local", "share", "agentix", "codex-acp", "node_modules", ".bin", "codex-acp")) ||
      existsSync(join(HOME, ".local", "bin", "codex"));

    const extra = (eng: Record<string, any>) => {
      const ex: Record<string, unknown> = {};
      for (const k of ["family", "account_id", "email", "name"]) {
        if (eng[k]) ex[k === "name" ? "label" : k] = eng[k];
      }
      return ex;
    };

    for (const eng of unified) {
      const eid = String(eng.id || "");
      if (!eid) continue;
      let fam = String(eng.family || "").trim().toLowerCase();
      if (!fam) {
        fam = eid.startsWith("claude") ? "claude-code" : eid.startsWith("codex") ? "codex" : "antigravity";
      }
      const modelsRaw = Array.isArray(eng.models) ? eng.models : [];
      const listed = modelsRaw.map((m: any) => String(m.id || "")).filter(Boolean);
      if (listed.length) {
        found[eid] = { models: listed, default: eng.model || listed[0], ...extra(eng) };
      } else if (fam === "antigravity" && hasAgy) {
        found[eid] = { ...FALLBACK_ENGINES.antigravity, ...extra(eng) };
      } else if (fam === "claude-code" && hasClaude) {
        found[eid] = { ...FALLBACK_ENGINES["claude-code"], ...extra(eng) };
      } else if (fam === "codex" && hasCodex) {
        found[eid] = { ...FALLBACK_ENGINES.codex, ...extra(eng) };
      }
    }
    return found;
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
      if (ev.type === "state" || ev.type === "sessions" || ev.type === "reset") {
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
      const titles = (board.titles || {}) as Record<string, string>;
      for (const [sid, title] of Object.entries(titles)) {
        if (this.titlesSeen.get(sid) !== title) {
          this.titlesSeen.set(sid, title);
          this.sendMessage({ type: "title", session_id: sid, title });
        }
      }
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
        if (this.ws && this.ws.readyState === WebSocket.OPEN && !this.halted) {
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
    while (!this.halted) {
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
      } catch (e: any) {
        if (this.halted) break;
        if (String(e?.message || e).includes("409")) needCatchUp = true;
        log("hub unreachable:", String(e?.message || e));
        if (this.enableServices) servicesDisconnected();
      } finally {
        this.swarmdRecycle = false;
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
      if (this.halted) break;
      await sleep(3000);
    }
  }

  private async dial(url: string): Promise<WebSocket> {
    const u = new URL(url);
    const secure = u.protocol === "wss:";
    const port = Number(u.port) || (secure ? 443 : 80);
    const proxy = proxyFor(u.hostname);
    const headers = {
      Authorization: `Bearer ${this.key}`,
      "User-Agent": "agentix-runner",
    };

    let wsOpts: WebSocket.ClientOptions = { headers, handshakeTimeout: 20_000, maxPayload: 64 * 1024 * 1024 };
    if (proxy) {
      const sock = await connectViaProxy(proxy, u.hostname, port, secure);
      wsOpts = { ...wsOpts, createConnection: () => sock } as any;
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, wsOpts);
      const onErr = (err: Error) => {
        ws.removeAllListeners();
        reject(err);
      };
      ws.once("error", onErr);
      ws.once("unexpected-response", (_req, res) => {
        ws.removeAllListeners();
        try { ws.terminate(); } catch { /* ignore */ }
        reject(new Error(`hub refused: HTTP ${res.statusCode}`));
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
        } catch (e: any) {
          finish(`send ping failed: ${e?.message || e}`);
        }
      }, 20_000);
      this.pingTimer.unref?.();

      ws.on("message", (data: WebSocket.RawData) => {
        resetPongTimeout();
        if (this.halted) return;
        const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8");
        if (text === "pong") return;
        let msg: HubMessage;
        try {
          msg = JSON.parse(text) as HubMessage;
        } catch (e) {
          log("invalid hub message", e);
          return;
        }
        this.handleHubMessage(msg);
      });

      ws.once("close", (code, reason) => finish(`closed (${code} ${reason.toString("utf8")})`));
      ws.once("error", (err) => finish(`error: ${err.message}`));
    });
  }

  // ---- Hub → Runner message dispatch ------------------------------------------------------

  private handleHubMessage(m: HubMessage): void {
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
        this.store.boardDirectory(m as any);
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
        if (!this.handingOff) {
          this.handingOff = true;
          void this.runHandoff();
        }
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

  private async carryTunnel(m: Extract<HubMessage, { type: "http" }>, body: Buffer): Promise<void> {
    if (this.halted) return;
    const ac = new AbortController();
    this.carrying.set(m.id, ac);

    let isUserRecycle = false;
    if (m.method === "POST" && m.path === "/v1/sessions" && body.length) {
      try {
        const parsed = JSON.parse(body.toString("utf8"));
        isUserRecycle = Boolean(parsed && typeof parsed === "object" && parsed.recycle_from);
      } catch { /* ignore */ }
    }

    const headers: Record<string, string | undefined> = {};
    if (body.length) headers["content-type"] = m.content_type || "application/json";
    if (m.range) headers.range = String(m.range);

    const useDeflate = Boolean(m.z);
    let deflate: DeflateRaw | null = null;
    const sendCompressed = async (chunk: Buffer, syncFlush: boolean) => {
      if (!chunk.length || ac.signal.aborted || this.halted) return;
      if (!useDeflate) {
        this.sendMessage({ type: "http_body", id: m.id, data: chunk.toString("base64") });
        return;
      }
      if (!deflate) deflate = createDeflateRaw({ level: 6 });
      const out = await deflateChunk(deflate, chunk, syncFlush);
      if (out.length && !ac.signal.aborted && !this.halted) {
        this.sendMessage({ type: "http_body", id: m.id, data: out.toString("base64"), z: 1 });
      }
    };

    try {
      const res = await this.router.handle({
        method: m.method,
        url: m.path,
        headers,
        body,
        signal: ac.signal,
      });
      if (ac.signal.aborted || this.halted) return;

      const filteredHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (KEEP_HEADERS.has(k.toLowerCase())) filteredHeaders[k] = v;
      }
      this.sendMessage({
        type: "http_head",
        id: m.id,
        status: res.status,
        headers: filteredHeaders,
        ...(useDeflate ? { z: 1 } : {}),
      });

      const isSse = Object.entries(res.headers).some(
        ([k, v]) => k.toLowerCase() === "content-type" && v.startsWith("text/event-stream"),
      );

      let recycleRespBody: Buffer | null = null;
      if (Buffer.isBuffer(res.body)) {
        if (isUserRecycle && res.status === 200) recycleRespBody = res.body;
        const CHUNK = 256 * 1024;
        for (let off = 0; off < res.body.length && !ac.signal.aborted && !this.halted; off += CHUNK) {
          await sendCompressed(res.body.subarray(off, Math.min(res.body.length, off + CHUNK)), false);
        }
      } else if (isSse) {
        await this.pourSse(res.body, ac.signal, (data) => sendCompressed(data, true));
      } else {
        for await (const chunk of res.body) {
          if (ac.signal.aborted || this.halted) break;
          await sendCompressed(chunk, false);
        }
      }

      if (deflate && !ac.signal.aborted && !this.halted) {
        const tail = await deflateFinish(deflate);
        if (tail.length && !ac.signal.aborted && !this.halted) {
          this.sendMessage({ type: "http_body", id: m.id, data: tail.toString("base64"), z: 1 });
        }
      }

      if (!ac.signal.aborted && !this.halted) {
        this.sendMessage({ type: "http_end", id: m.id });
        // Immediately adopt a hub-initiated user-recycle session right AFTER queuing http_end (WS FIFO).
        if (recycleRespBody) {
          try {
            const made = JSON.parse(recycleRespBody.toString("utf8"));
            const newSid = made?.session?.id;
            if (typeof newSid === "string" && newSid) this.ensureOwnTurn(newSid, null, false);
          } catch { /* ignore */ }
        }
      }
    } catch (e: any) {
      if (!ac.signal.aborted && !this.halted) {
        this.sendMessage({ type: "http_end", id: m.id, error: `runner: ${e?.message || e}` });
      }
    } finally {
      const d = deflate as DeflateRaw | null;
      if (d) { try { d.destroy(); } catch { /* ignore */ } }
      this.carrying.delete(m.id);
    }
  }

  private async pourSse(
    stream: AsyncIterable<Buffer>,
    signal: AbortSignal,
    send: (data: Buffer) => Promise<void>,
  ): Promise<void> {
    let pending: Buffer[] = [];
    let timer: NodeJS.Timeout | null = null;
    let flushing: Promise<void> = Promise.resolve();

    const flush = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!pending.length) return;
      const merged = Buffer.concat(pending).toString("utf8").replace(KEEPALIVE_RE, "");
      pending = [];
      if (merged && !signal.aborted && !this.halted) {
        flushing = flushing.then(() => send(Buffer.from(merged, "utf8")));
      }
    };

    try {
      for await (const chunk of stream) {
        if (signal.aborted || this.halted) break;
        if (!chunk.length) continue;
        pending.push(chunk);
        if (!timer) {
          timer = setTimeout(flush, SSE_BATCH_MS);
          timer.unref?.();
        }
      }
    } finally {
      flush();
      await flushing;
    }
  }

  // ---- Whose ------------------------------------------------------------------------------

  private handleWhose(m: Extract<HubMessage, { type: "whose" }>): void {
    if (this.halted) return;
    let answer: Record<string, any> = {};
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
    const payload: Record<string, any> = { type: "whose_answer", id: m.id };
    for (const [k, v] of Object.entries(answer)) if (v) payload[k] = v;
    this.sendMessage(payload as RunnerMessage);
  }

  // ---- Turn following (event-driven, zero HTTP polling) -----------------------------------

  private async follow(
    sid: string,
    seen: Map<string, string>,
    emit: (msg: Record<string, unknown>) => void,
    opts: { users?: boolean; skipUser?: string | null } = {},
  ): Promise<[string, string | null]> {
    const kinds = new Set(["agent", "tool", "error", ...(opts.users ? ["user"] : [])]);
    const errors = new Map<string, string>();
    const started = performance.now() / 1000;
    let rested = 0;
    let restStart: number | null = null;
    let said: [string, string] | null = null;
    let skipUser = opts.skipUser ?? null;
    let page: Record<string, any> = { items: [], working: false };

    while (rested < 3) {
      if (this.halted) throw new HaltedError();
      await this.waitSessionEvent(sid, 1000);
      if (this.halted) throw new HaltedError();
      const s = this.store.get(sid);
      s.readDb();
      page = s.page(40, null)[0];
      const items: Item[] = Array.isArray(page.items) ? page.items : [];
      let emittedThisPass = false;
      for (const item of items) {
        const text = stepText(item);
        if (!seen.has(item.id) && said && said[0] === item.kind && said[1] === text) {
          seen.set(item.id, text);
        }
        if (kinds.has(item.kind) && text) {
          if (!rested && (item.live || item.kind === "error")) continue;
          if (seen.get(item.id) !== text) {
            if (item.kind === "user" && skipUser !== null && text.trim() === skipUser) {
              skipUser = null;
              seen.set(item.id, text);
              continue;
            }
            const tool = item.kind === "tool" ? (item.tool?.name ?? null) : null;
            const role = item.kind === "user" ? "user" : tool ? "tool" : "assistant";
            const step: Record<string, unknown> = {
              type: "step",
              role,
              tool,
              text: text.slice(0, STEP_LIMIT),
              key: `h-${sid}:${item.id}`,
            };
            if (role === "user" && item.message_id) step.message_id = item.message_id;
            emit(step);
            emittedThisPass = true;
            said = [item.kind, text];
            if (item.kind === "error") errors.set(item.id, text);
            seen.set(item.id, text);
          }
        } else {
          seen.set(item.id, text);
        }
      }
      const nowMono = performance.now() / 1000;
      if (!page.working && nowMono - started > 5) {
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
        const used = (info.context as any)?.used;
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
      let said = -1;
      let replied = -1;
      let lastOpener = -1;
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (it.kind === "user") said = i;
        if (it.kind === "user" || it.kind === "inbox" || it.kind === "wake") lastOpener = i;
        if (
          !it.live &&
          (it.kind === "agent" ||
            it.kind === "error" ||
            messaging.isUserMessageItem(it) ||
            messaging.isNoReplyItem(it))
        ) {
          replied = i;
        }
      }
      const terminalAfterUser =
        said >= 0 && items.slice(said + 1).some((it) => !it.live && messaging.isTerminalMessagingItem(it));
      const hasActiveUserTurn = said >= 0 && lastOpener === said && !terminalAfterUser;
      const effectiveAdopted = adopted || (fromWatch && !hasActiveUserTurn);
      emit({ type: "own_turn", ...(effectiveAdopted ? { adopted: true } : {}) });
      sentOwnTurn = true;
      const start = said > replied ? said : items.length;
      const seen = new Map<string, string>();
      for (const it of items.slice(0, start)) seen.set(it.id, stepText(it));
      [stop, error] = await this.follow(sid, seen, emit, { users: true });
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

  private resolveTurnCwd(rawPath: string, repo?: string): string {
    const rawCwd = expandHome(rawPath || "");
    const worktreesPrefix = join(HOME, "worktrees") + sep;
    const isWorktreeTarget = Boolean(repo) || rawCwd.startsWith(worktreesPrefix);
    if (isWorktreeTarget) return rawCwd;
    if (this.instance && !existsSync(rawCwd)) {
      const ws = join(HOME, "workspace");
      mkdirSync(ws, { recursive: true });
      return ws;
    }
    mkdirSync(rawCwd, { recursive: true });
    try { return realpathSync(rawCwd); } catch { return rawCwd; }
  }

  private postEngineFor(eng: string): string | null {
    if (eng === "claude-code") return "claude";
    if (
      eng === "claude" ||
      eng === "codex" ||
      eng.startsWith("claude-") ||
      eng.startsWith("codex-") ||
      eng.startsWith("antigravity-")
    ) {
      return eng;
    }
    return null;
  }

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
          const cwd = this.resolveTurnCwd(m.cwd, m.repo);
          given = true;
          const made = await this.store.newSession({
            text: sendText,
            cwd,
            model: m.model,
            agent: m.agent,
            engine: this.postEngineFor(m.engine || ""),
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
        for (const it of (page.items || []) as Item[]) seen.set(it.id, stepText(it));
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
        const cwd = this.resolveTurnCwd(m.cwd, m.repo);
        given = true;
        const made = await this.store.newSession({
          text: sendText,
          cwd,
          model: m.model,
          agent: m.agent,
          engine: this.postEngineFor(m.engine || ""),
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
      [stop, error] = await this.follow(sid!, seen, emit, { users: true, skipUser });
      if (turn.cancelled) {
        stop = "cancelled";
        error = null;
      }
    } catch (e: any) {
      if (e instanceof HaltedError || this.halted) return;
      stop = "error";
      error = e?.message || String(e);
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

  private async runHandoff(): Promise<void> {
    log("handing off: waiting for", this.turns.size + this.own.size, "turns");
    const deadline = performance.now() + 14 * 60_000;
    while ((this.turns.size || this.own.size) && performance.now() < deadline) {
      await sleep(2000);
    }
    this.store.pools.detachAll();
    try { this.store.savePending(); } catch { /* ignore */ }
    try { this.store.telemetry.close(); } catch { /* ignore */ }
    if (this.enableServices) await servicesHalt(true);
    if (this.enableR2) {
      await r2State.runBeforeExit();
      await r2State.flush(Math.max(10_000, deadline - performance.now() + 30_000));
    }
    this.sendMessage({ type: "handed_off" });
    await sleep(5000);
    log("handed off: exiting");
    process.exit(0);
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
        const version = this.reconcileVersion;
        const python = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
        const script = bootstrapScript();
        await new Promise<void>((resolve) => {
          const proc = spawn(python, [script, "--refresh"], { stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          let err = "";
          proc.stdout.on("data", (d) => { out += d; });
          proc.stderr.on("data", (d) => { err += d; });
          const timer = setTimeout(() => { proc.kill("SIGKILL"); }, 900_000);
          proc.on("close", (code) => {
            clearTimeout(timer);
            const lines = (out || err).trim().split("\n").filter(Boolean);
            const last = lines[lines.length - 1] || "ok";
            if (code) log(`environment reconcile v${version} failed (${code}):`, last);
            else log(`environment reconcile v${version}:`, last);
            resolve();
          });
          proc.on("error", (e) => {
            clearTimeout(timer);
            log(`environment reconcile v${version} failed:`, e);
            resolve();
          });
        });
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

function deflateChunk(d: DeflateRaw, data: Buffer, syncFlush: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const onData = (c: Buffer) => out.push(c);
    const onErr = (e: Error) => {
      d.off("data", onData);
      reject(e);
    };
    d.on("data", onData);
    d.once("error", onErr);
    d.write(data, () => {
      if (syncFlush) {
        d.flush(zlibConstants.Z_SYNC_FLUSH, () => {
          d.off("data", onData);
          d.off("error", onErr);
          resolve(Buffer.concat(out));
        });
      } else {
        d.off("data", onData);
        d.off("error", onErr);
        resolve(Buffer.concat(out));
      }
    });
  });
}

function deflateFinish(d: DeflateRaw): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    d.on("data", (c: Buffer) => out.push(c));
    d.once("error", reject);
    d.once("end", () => resolve(Buffer.concat(out)));
    d.end();
  });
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
