// One engine process under its host, as the runner sees it: connect to the host (starting it when there is none),
// take over its handshake or run `initialize`, relay calls, and connect again when the engine dies, until stopped.
// Letting go (runner exit, or a newer runner took the host) never fails a call: it ends with AcpDetached and the
// engine keeps running its turns for the next runner.

import { spawn, ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { agyHome } from "../engines/agy";
import { claudeAccount, claudeFind, claudeGateway } from "../engines/claude";
import { CODEX_SHARED, codexAccount } from "../engines/codex";
import { shuttingDown } from "../env/lifecycle";
import { log, now, sleep } from "../env/log";
import { memoryUpdates, trackWikiRead } from "../home/wiki-updates";
import { HOME, STATE } from "../env/paths";
import {
  formatSessionContext,
  hasWiki,
  pinSessionResident,
  residentFiles,
  sessionContext,
  type ResidentFiles,
} from "../home/wiki";
import { AcpDetached, AcpError, dial, type Delivery, HostHello, RpcConnection } from "./rpc";

export type EngineKind = "agy" | "claude" | "codex";

/** How to start one engine and what to check about a running one; supplied per engine family. */
export interface EngineSpec {
  kind: EngineKind;
  cwd: string;
  /** Engine id of the account (antigravity, claude-code-2, codex ...). */
  account: string;
  socketPath: string;
  /** Optional overrides for Wiki/snapshot lookup (defaults to HOME / STATE). */
  home?: string;
  stateDir?: string;
  /** argv of the host process, env and cwd to start it with. */
  spawnHost(): { argv: string[]; env: NodeJS.ProcessEnv; cwd: string };
  /** After `initialize` on a freshly started engine (agy signs in and waits for its startup). */
  afterInitialize?(engine: EngineProcess): Promise<"ok" | "restart">;
}

export interface EngineListener {
  notify(engine: EngineProcess, method: string, params: Record<string, unknown>): void;
  request(engine: EngineProcess, method: string, params: Record<string, unknown>): Promise<unknown>;
  /** A prompt a previous runner sent finished while nobody was connected. */
  promptDone(engine: EngineProcess, sessionId: string, error?: unknown): void;
  /** The engine died and is being started again (not on hand-off). */
  exited(engine: EngineProcess): void;
  /** Another client took over this engine host socket while this runner was not shutting down. */
  replaced?(engine: EngineProcess): void;
  telemetry?(kind: string, data: Record<string, unknown>): void;
}

/** Hosts started by this runner when another runner might be starting one too share an exclusive spawn: two agy
 * processes opening agy's databases at once race each other. Only agy needs it. */
let agySpawnChain: Promise<unknown> = Promise.resolve();
function serialize<T>(kind: EngineKind, fn: () => Promise<T>): Promise<T> {
  if (kind !== "agy") return fn();
  const run = agySpawnChain.then(fn, fn);
  agySpawnChain = run.catch(() => undefined);
  return run;
}

export class Gate {
  private p: Promise<void> | null = null;
  private open_: (() => void) | null = null;
  isOpen = false;
  constructor() { this.reset(); }
  reset() {
    // Keep the existing unresolved promise if already closed so waiters are never orphaned.
    if (!this.isOpen && this.p) return;
    this.isOpen = false;
    this.p = new Promise((r) => { this.open_ = r; });
  }
  open() {
    this.isOpen = true;
    const fn = this.open_;
    this.open_ = null;
    fn?.();
  }
  wait(ms: number): Promise<boolean> {
    if (this.isOpen) return Promise.resolve(true);
    const p = this.p!;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const t = setTimeout(() => {
        if (!settled) { settled = true; resolve(this.isOpen); }
      }, ms);
      t.unref?.();
      void p.then(() => {
        if (!settled) { settled = true; clearTimeout(t); resolve(true); }
      });
    });
  }
}

export interface LegacyPromptCheck {
  startedAt: number;
  doneAt: number | null;
  minUserSteps: number;
}

export class EngineProcess {
  readonly kind: EngineKind;
  readonly cwd: string;
  readonly account: string;
  stopped = false;
  private detaching = false;
  private replaced = false;
  used = now();
  pid: number | null = null;
  hostPid: number | null = null;
  private hostProc: ChildProcess | null = null;
  private conn: RpcConnection | null = null;
  /** Conversation id -> load result, for ones the engine had loaded before we connected (taken once). */
  adopted: Record<string, Record<string, unknown>> = {};
  /** Conversation id -> start time of prompts a previous runner sent that are still running. */
  activePrompts: Record<string, number> = {};
  /** Legacy hosts (without inherited_prompt_done): sessionId -> local prompt completion metadata. */
  legacyPromptChecks = new Map<string, LegacyPromptCheck>();
  readonly ready = new Gate();
  startupFailure?: { at: number; message: string };
  generation = 0;
  caps: Record<string, unknown> = {};
  /** Whether agy can append to the system prompt (`_meta.antigravity.systemPrompt.append`). */
  agyAppend: unknown = undefined;
  binary: [number, number] | null = null;
  hello: HostHello | null = null;
  started = 0;
  touchedSessions = new Set<string>();
  staleSessions = new Set<string>();
  wasAdopted = false;
  knowsTouched = false;
  offlineStarts = 0;
  startedOffline = false;
  commands: unknown[] | null = null;
  sessionCommands: Record<string, unknown[]> = {};
  private runLoop: Promise<void> | null = null;
  private refreshing: RpcConnection | null = null;
  private reachedReady = false;

  // Readiness can be cleared before exit during a socket refresh or an auth
  // restart. An idle stop and the run loop can both report the same exit.
  consumeReadyExit(): boolean {
    const ready = this.reachedReady;
    this.reachedReady = false;
    return ready;
  }

  constructor(readonly spec: EngineSpec, private readonly listener: EngineListener, opts: { adopted?: boolean; draining?: boolean } = {}) {
    this.kind = spec.kind;
    this.cwd = spec.cwd;
    this.account = spec.account;
    this.draining = !!opts.draining;
  }
  draining: boolean;

  get socketPath() { return this.spec.socketPath; }
  get wasReplaced() { return this.replaced; }

  /** The engine is someone else's now, or about to be: never restart it, never report its calls as failed. */
  handingOff(): boolean { return this.detaching || this.replaced || shuttingDown(); }

  alive(): boolean { return !!this.pid && pidAlive(this.pid); }
  private hostAlive(): boolean {
    if (this.hostProc && this.hostProc.pid === this.hostPid) return this.hostProc.exitCode === null && this.hostProc.signalCode === null;
    return !!this.hostPid && pidAlive(this.hostPid);
  }

  start(): void { if (!this.runLoop) this.runLoop = this.run(); }

  /** Stop the engine; the run loop starts it again from the binary now on disk. */
  restart(): void {
    if (this.handingOff()) return;
    if (this.hostPid) { try { process.kill(this.hostPid, "SIGTERM"); } catch { /* gone */ } }
  }

  /** Stop the engine for good (an idle folder's process). */
  stop(): void { this.stopped = true; this.restart(); }

  /** Let go without ending the engine or its turns (runner exit). */
  detach(): void {
    this.detaching = true;
    this.stopped = true;
    this.ready.reset();
    const c = this.conn;
    this.conn = null;
    c?.failAll({ detached: true });
    c?.close();
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      const started = now();
      let connected = false, connectFailed = false;
      try {
        const prior = this.refreshing ? { host: this.hostPid, pid: this.pid, sessions: Object.keys(this.activePrompts) } : null;
        this.refreshing = null;
        const conn = await this.connect(prior !== null);
        this.startupFailure = undefined;
        connected = true;
        if (prior && prior.host === this.hostPid && prior.pid === this.pid && this.hello?.active_prompts) {
          for (const sid of prior.sessions) {
            if (!(sid in this.hello.active_prompts)) this.listener.promptDone(this, sid);
          }
        }
        await conn.closed;
        if (this.refreshing === conn && !this.handingOff() && !this.stopped) continue;
        if (!this.handingOff()) {
          log(`${this.kind} acp exited`, this.cwd);
          this.listener.telemetry?.("agy_exit", { uptime: Math.round(now() - started), generation: this.generation });
        }
      } catch (e) {
        connectFailed = true;
        if (!this.handingOff()) {
          this.startupFailure = { at: Date.now(), message: e instanceof Error ? e.message : String(e) };
          log(`${this.kind} acp failed`, e);
          this.listener.telemetry?.("agy_exit", { error: String((e as Error)?.stack ?? e).slice(-500) });
        }
      }
      this.ready.reset();
      const handing = this.handingOff();
      const c = this.conn;
      this.conn = null;
      if (!handing) {
        this.activePrompts = {};
        this.legacyPromptChecks.clear();
      }
      c?.failAll(handing ? { detached: true } : { error: { message: "agy restarted" } });
      c?.close();
      if (handing) {
        if (this.replaced) log(`${this.kind} acp handed off to newer runner`, this.cwd);
        // pid and hostPid stay: the engine is alive, and a conversation of it must not read as one whose host died.
        this.stopped = true;
        return;
      }
      if (connectFailed && this.hostAlive()) {
        // Startup or handshake failed while the host lives: end it so a wedged host is not left next to the retry.
        this.restart();
        for (let i = 0; i < 50 && this.hostAlive(); i++) await sleep(200);
      } else if (connected && this.hostAlive() && this.alive()) {
        log(`${this.kind} acp socket closed while host still alive, leaving host running`, this.cwd, "pid", this.pid);
        if (!this.stopped) await sleep(3000);
        continue;
      }
      this.pid = this.hostPid = null;
      this.hostProc = null;
      this.startedOffline = false;
      this.adopted = {};
      this.listener.exited(this);
      if (!this.stopped) await sleep(3000);
    }
  }

  private connect(refreshing: boolean): Promise<RpcConnection> {
    return serialize(this.kind, async () => {
      if (this.handingOff() || this.stopped) throw new AcpDetached("detaching");
      const t0 = now();
      const path = this.spec.socketPath;
      let sock = await dial(path);
      const spawned = sock === null;
      if (spawned) {
        mkdirSync(dirname(path), { recursive: true });
        const { argv, env, cwd } = this.spec.spawnHost();
        const proc = spawn(argv[0], argv.slice(1), { cwd, env, stdio: "ignore", detached: true });
        proc.on("error", () => { /* reported as "did not start" */ });
        proc.unref();
        this.hostProc = proc;
        this.hostPid = proc.pid ?? null;
        for (let i = 0; i < 100 && !sock; i++) {
          if (this.handingOff() || this.stopped) throw new AcpDetached("detaching");
          await sleep(100);
          sock = await dial(path);
        }
        if (!sock) throw new AcpError("agyhost did not start in " + this.cwd);
      }
      const conn = new RpcConnection(sock!, {
        hello: hello => {
          // A completion can follow hello in the very same socket read.
          this.hello = hello;
          this.activePrompts = Object.fromEntries(Object.entries(hello.active_prompts || {}).filter(([k]) => k).map(([k, v]) => [k, Number(v) || now()]));
          this.legacyPromptChecks.clear();
        },
        notify: (method, params) => this.onNotify(method, params),
        request: (method, params) => this.listener.request(this, method, params),
        hostEvent: (ev) => this.onHostEvent(ev),
      });
      let hello: HostHello;
      try { hello = await conn.waitHello(); } catch (e) { conn.close(); throw e; }
      if (this.handingOff() || this.stopped) { conn.close(); throw new AcpDetached("detaching"); }
      this.conn = conn;
      // A same-process refresh changes no loaded sessions or engine generation.
      if (refreshing && !spawned && hello.host === this.hostPid && hello.pid === this.pid) {
        this.ready.open();
        return conn;
      }
      this.pid = hello.pid;
      this.hostPid = hello.host ?? null;
      this.binary = Array.isArray(hello.binary) ? hello.binary : null;
      this.started = spawned ? now() : Number(hello.started) || now();
      this.generation += 1;
      let init = hello.init ?? null;
      if (init !== null && !spawned) {
        this.wasAdopted = true;
        this.knowsTouched = Array.isArray(hello.touched);
        this.adopted = { ...(hello.sessions || {}) };
        for (const sid of Object.keys(this.adopted)) this.touchedSessions.add(sid);
        for (const sid of hello.touched || []) this.touchedSessions.add(sid);
        log(`${this.kind} acp taken over in`, this.cwd, "pid", this.pid, "conversations", Object.keys(this.adopted).length,
          "active", Object.keys(this.activePrompts).length);
        this.listener.telemetry?.("agy_adopt", { generation: this.generation, sessions: Object.keys(this.adopted).length, active: Object.keys(this.activePrompts).length });
      } else {
        this.touchedSessions.clear();
        this.staleSessions.clear();
        init = (await this.call("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false }, terminal: false,
            // Without this agy's ask_question falls back to asking in chat and the tool hangs.
            elicitation: { form: {} },
          },
        }, { ready: false })) || {};
        if (this.spec.afterInitialize && (await this.spec.afterInitialize(this)) === "restart") {
          this.restart();
          return conn;
        }
      }
      const capabilities = ((init as Record<string, unknown> | null)?.agentCapabilities as Record<string, unknown> | undefined) || {};
      this.caps = (capabilities.promptCapabilities as Record<string, unknown> | undefined) || {};
      const metaAgy = (capabilities._meta as Record<string, Record<string, Record<string, unknown>>> | undefined)?.antigravity;
      this.agyAppend = metaAgy?.systemPrompt?.append;
      log(this.kind, "acp ready in", this.cwd, "generation", this.generation);
      this.listener.telemetry?.("agy_ready", { ms: (now() - t0) * 1000, generation: this.generation });
      this.reachedReady = true;
      this.ready.open();
      return conn;
    });
  }

  forgetSteering(id: string): void {
    if (!id || !this.hello?.steering_receipts) return;
    delete this.hello.steering_receipts[id];
    try { this.conn?.send({ agyhost_forget: id }); } catch { /* retained until host exit */ }
  }

  private onHostEvent(ev: Record<string, unknown>): void {
    if (ev.agyhost_event === "replaced") {
      const unexpected = !this.replaced && !this.detaching && !shuttingDown();
      this.replaced = true;
      this.stopped = true;
      if (unexpected) this.listener.replaced?.(this);
      return;
    }
    if (this.handingOff()) return;
    if (ev.agyhost_event === "steering_done" && this.hello?.steering_receipts &&
        typeof ev.delivery === "string" && (ev.outcome === "injected" || ev.outcome === "promptRequired")) {
      this.hello.steering_receipts[ev.delivery] = ev.outcome;
    }
    if (ev.agyhost_event === "prompt_done" && typeof ev.sessionId === "string" && ev.sessionId) {
      delete this.activePrompts[ev.sessionId];
      this.legacyPromptChecks.delete(ev.sessionId);
      this.listener.promptDone(this, ev.sessionId, ev.error);
    }
  }

  /** Record expected user step progress for a local prompt that overlapped an inherited legacy prompt. */
  recordLegacyPromptUserSteps(sid: string, startedAt: number, minUserSteps: number): void {
    if (!(sid in this.activePrompts) || this.hello?.inherited_prompt_done) return;
    const prev = this.legacyPromptChecks.get(sid);
    this.legacyPromptChecks.set(sid, {
      startedAt: Math.max(prev?.startedAt ?? 0, startedAt),
      doneAt: prev?.doneAt ?? null,
      minUserSteps: Math.max(prev?.minUserSteps ?? 0, minUserSteps),
    });
  }

  /** Clear a stale legacy activePrompts entry once AGY's own state confirms the session is idle. */
  clearLegacyActivePrompt(sid: string): boolean {
    if (!(sid in this.activePrompts) || !this.legacyPromptChecks.has(sid) || this.hello?.inherited_prompt_done) return false;
    delete this.activePrompts[sid];
    this.legacyPromptChecks.delete(sid);
    return true;
  }

  private onNotify(method: string, params: Record<string, unknown>): void {
    if (this.handingOff()) return;
    const u = (params?.update as Record<string, unknown> | undefined) || {};
    if (typeof params.sessionId === "string" && (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update")) {
      try { trackWikiRead(params.sessionId, u); } catch (e) { log("Wiki read tracking unavailable", e); }
    }
    if (u.sessionUpdate === "available_commands_update") {
      const cmds = Array.isArray(u.availableCommands) ? u.availableCommands : [];
      if (typeof params.sessionId === "string" && params.sessionId) this.sessionCommands[params.sessionId] = cmds;
    }
    try { this.listener.notify(this, method, params); } catch (e) { log("acp message failed", e); }
  }

  /** True when an adopted/running host does not match the current sandbox mode or account config. */
  wrongAccount(expectedSandbox = "direct"): boolean {
    if (!this.ready.isOpen || !this.hello) return false;
    if ((this.hello.sandbox || "direct") !== expectedSandbox) return true;
    if (this.kind === "claude") {
      return (this.hello.account_dir || "") !== (claudeAccount(this.account).auth.dir || "");
    }
    if (this.kind === "codex") {
      const acc = codexAccount(this.account);
      const wantHome = acc?.auth.dir || CODEX_SHARED;
      return (Boolean(this.hello.codex_home) && this.hello.codex_home !== wantHome) || !this.hello.codex_mcp_override;
    }
    return Boolean(this.hello.home) && this.hello.home !== agyHome(this.account);
  }

  /** The load result of a conversation the engine had loaded when we connected (once). */
  async takeAdopted(sid: string): Promise<Record<string, unknown> | undefined> {
    if (this.handingOff()) throw new AcpDetached("the runner is letting go of agy");
    await this.ready.wait(120_000);
    if (this.handingOff()) throw new AcpDetached("the runner is letting go of agy");
    const r = this.adopted[sid];
    delete this.adopted[sid];
    return r;
  }

  private async whenReady(method: string): Promise<RpcConnection> {
    if (this.handingOff()) throw new AcpDetached(`${method} handed to the next runner`);
    if (!(await this.ready.wait(120_000))) {
      if (this.handingOff()) throw new AcpDetached(`${method} handed to the next runner`);
      throw new AcpError("agy is not ready");
    }
    return this.liveConn(method);
  }

  private liveConn(method: string): RpcConnection {
    const c = this.conn;
    if (!c || c.isClosed) {
      if (this.handingOff()) throw new AcpDetached(`${method} handed to the next runner`);
      throw new AcpError("agy is not running");
    }
    return c;
  }

  async notify(method: string, params: unknown): Promise<void> {
    const c = await this.whenReady(method);
    c.send({ jsonrpc: "2.0", method, params });
  }

  async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, opts: { timeoutMs?: number; ready?: boolean; delivery?: Delivery } = {}): Promise<T> {
    const c = opts.ready === false ? this.liveConn(method) : await this.whenReady(method);
    let newWikiFiles: ResidentFiles | null = null;
    let callParams = params;
    const wikiHome = this.spec.home ?? HOME;
    const wikiState = this.spec.stateDir ?? STATE;
    if ((method === "session/new" || method === "session/load" || method === "session/resume") && (this.kind === "agy" || this.kind === "claude")) {
      // Gateway hosts already load their own unfiltered Wiki via gateway_home.
      const gateway = this.kind === "claude" && Boolean(claudeGateway(claudeFind(this.account)));
      let context: Record<string, unknown> = {};
      if (!gateway) {
        if (method === "session/new") {
          if (hasWiki(wikiHome)) {
            newWikiFiles = residentFiles(wikiHome, this.kind);
            context = formatSessionContext(this.kind, newWikiFiles);
          }
        } else {
          // Freeze resident Wiki across session/load and session/resume so mid-session Wiki
          // updates do not mutate systemPrompt and invalidate the prompt cache prefix.
          context = sessionContext(wikiHome, this.kind, typeof params?.sessionId === "string" ? params.sessionId : null, wikiState);
        }
      }
      if (Object.keys(context).length > 0 && this.kind === "agy" && !this.agyAppend) {
        throw new Error("Antigravity ACP does not support appending Wiki context");
      }
      callParams = { ...params, ...context };
    }
    const t0 = now();
    const sid = callParams?.sessionId;
    // Board wakes and direct messages converge here, after the pinned
    // system context has been loaded. Never change a slash command.
    // Host receipt precedes engine acceptance. A rejected prompt may be replayed after resume.
    let acknowledge: (() => void) | undefined;
    if (method === "session/prompt" && typeof sid === "string" && Array.isArray(params.prompt) &&
        !params.prompt.some(block => block?.type === "text" && String(block.text).trimStart().startsWith("/"))) {
      try {
        const update = memoryUpdates(wikiHome, wikiState, this.kind, sid);
        if (update) {
          callParams = { ...params, prompt: [...params.prompt, { type: "text", text: "\n\n"+update.text }] };
          acknowledge = () => {
            try { update.accepted(); } catch (e) { log("Wiki cursor unavailable", e); }
            acknowledge = undefined;
          };
        }
      } catch (e) { log("Wiki changes unavailable", e); }
    }
    const msg = await c.request(method, callParams, opts.timeoutMs ?? 600_000, opts.delivery);
    if (msg.detached || this.handingOff()) throw new AcpDetached(`${method} handed to the next runner`);
    if (msg.closed) throw new AcpError("agy restarted");
    if (msg.sendError) {
      this.listener.telemetry?.("acp_error", { session: sid, ms: (now() - t0) * 1000, method, error: msg.sendError.slice(0, 500) });
      throw new AcpError(`agy send failed: ${msg.sendError}`);
    }
    if (msg.timedOut) {
      this.listener.telemetry?.("acp_error", { session: sid, ms: (now() - t0) * 1000, method, error: "timed out" });
      throw new AcpError(`${method} timed out`);
    }
    // An immediate AGY message can finish while inherited prompts still run.
    // Only the host's prompt_done confirms completion of that older generation.
    if (method === "session/prompt" && typeof sid === "string" && sid) {
      if (this.kind !== "agy") delete this.activePrompts[sid];
      else if (sid in this.activePrompts && !this.hello?.inherited_prompt_done) {
        // Legacy hosts omit prompt_done when the local prompt finishes last.
        // Record the local completion so SQLite idle verification can clear a
        // stale barrier if sibling sessions keep whenIdle() from firing.
        const prev = this.legacyPromptChecks.get(sid);
        this.legacyPromptChecks.set(sid, {
          startedAt: Math.max(prev?.startedAt ?? 0, t0),
          doneAt: now(),
          minUserSteps: prev?.minUserSteps ?? 0,
        });
        c.whenIdle(() => {
          if (c !== this.conn || this.stopped || this.handingOff() || !Object.keys(this.activePrompts).length) return;
          this.ready.reset();
          this.refreshing = c;
          c.close();
        });
      }
    }
    const ms = (now() - t0) * 1000;
    if (msg.error) {
      const error = msg.error.message || JSON.stringify(msg.error);
      this.listener.telemetry?.("acp_error", { session: sid, ms, method, error: String(error).slice(0, 500) });
      throw new AcpError(error);
    }
    if (ms > 3000 && method !== "session/prompt") this.listener.telemetry?.("acp_slow", { session: sid, ms, method });
    acknowledge?.();
    const result = msg.result;
    if (method === "session/new" && newWikiFiles !== null && result && typeof result === "object") {
      const newSid = (result as Record<string, unknown>).sessionId;
      if (typeof newSid === "string" && newSid) {
        try {
          pinSessionResident(wikiState, newSid, this.kind, newWikiFiles);
        } catch (e) {
          log("wiki snapshot pin failed", newSid, e);
        }
      }
    }
    return result as T;
  }
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}
