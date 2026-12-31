// The Hub Durable Object: one SQLite database, the runners' WebSockets, the MCP endpoint and the app's API. Its
// routes and helpers live beside it: routes.ts (/v1, /api, /sync), sessions.ts (conversations), fileserve.ts (files
// and artifacts), machines.ts (asking every runner), mcp.ts (the agentix MCP endpoint), relay.ts (HTTP over a socket).

import { type LocalEngine, HubMessage, type BoardMessage, PoliciesConfig, policyDefaults, RunnerMessage, issueText } from "@agentix/protocol";
import { Artifacts } from "../artifacts";
import { BADGE_COLORS } from "../badges";
import { reservationID } from "../board/home";
import { installSearch, syncSearch } from "../board/search-index";
import { Board, Refusal, type Row } from "../board";
import { exportPage, PAUSED } from "../export";
import { GITHUB_PATH, githubWebhook } from "../github";
import { Mirror } from "../mirror";
import { Shared } from "../shared";
import { AppState } from "../appstate";
import { Pusher, type PushPost } from "../push";
import { EventLog } from "../events";
import { Configs, type ConfigFile } from "../configs";
import { say, setPersonFrom, uniqueName } from "../text";
import { Telemetry } from "../telemetry";
import { type UsagePayload } from "../usage";
import { FEED, json, WS_OPEN, type ClientSendInFlight, type RunnerState, type Whose } from "./base";
import * as machines from "./machines";
import * as mcp from "./mcp";
import * as relay from "./relay";
import * as routes from "./routes";

/** A runner pings every 20 s; one silent for longer than this is gone, even if its socket never said so. */
const SILENT_MS = 70_000;


/** How long an instance handing off may take before the usual one takes the machine anyway. */
const HANDOFF_MS = 15 * 60_000;

export type Target = LocalEngine | WebSocket;

export class Hub implements DurableObject {
  local?: LocalEngine;

  machine(target: Target): string {
    return "machine" in target ? target.machine : this.ctx.getTags(target)[0];
  }

  alwaysOn(target: Target): boolean {
    return "machine" in target || Boolean(this.state(target).always_on);
  }

  dispatch(target: Target, message: object): void {
    if ("dispatch" in target) target.dispatch(HubMessage.parse(message));
    else target.send(JSON.stringify(message));
  }

  board: Board;
  private mirrorStore?: Mirror;
  get mirror(): Mirror {
    const storage = this.ctx.storage;
    return (this.mirrorStore ??= new Mirror(storage.sql, storage.transactionSync?.bind(storage)));
  }
  shared!: Shared;
  appStateStore?: AppState;

  pusherStore?: Pusher;

  /** The devices and the notifications sent to them (src/push.ts). */
  get pusher(): Pusher {
    return (this.pusherStore ??= new Pusher(this.ctx.storage.sql, this.env.APNS, (kind, data) => {
      this.trace(kind, data);
      console.log(kind, JSON.stringify(data));
    }, this.env.APNS_TOPIC, this.env.pushPost));
  }

  telemetryStore?: Telemetry;

  /** The app's telemetry (src/telemetry.ts). */
  get telemetry(): Telemetry {
    return (this.telemetryStore ??= new Telemetry(this.ctx.storage.sql));
  }

  configsStore?: Configs;

  /** The named configuration files (src/configs.ts). */
  get configs(): Configs {
    return (this.configsStore ??= new Configs(this.ctx.storage.sql));
  }

  /** Emits a Hub-originated event into the unified stream and pushes it to all open app feeds. */
  broadcastEvent(event: Record<string, unknown>): void {
    this.publish(this.events.emit(event));
  }

  publish(text: string): void {
    for (const feed of this.ctx.getWebSockets(FEED)) {
      try { feed.send(JSON.stringify({ e: text })); } catch { /* the Worker left */ }
    }
  }

  /** A config file changed: the runners re-read it, the app's open pages are told. */
  configChanged(file: ConfigFile): void {
    if (file.name === "policies") {
      const previous = this.board.policies;
      this.board.policies = { ...policyDefaults, ...PoliciesConfig.parse(file.body) };
      if (previous.notifyChildren !== this.board.policies.notifyChildren) this.board.names();
    }
    for (const ws of this.runners()) {
      try { this.dispatch(ws, { type: "config", name: file.name, version: file.version, body: file.name === "policies" ? file.body : undefined }); } catch { /* gone */ }
    }
    this.broadcastEvent({ type: "config", name: file.name, version: file.version, by: file.by });
  }

  eventsStore?: EventLog;
  /** Each machine's stream of changes as it arrives, decoded (a character may be split between two pieces). */
  decoders = new Map<string, TextDecoder>();

  /** Every machine's changes, numbered here for the app (src/events.ts). */
  get events(): EventLog {
    return (this.eventsStore ??= new EventLog(this.ctx.storage.sql));
  }

  /** The app's shared settings (src/appstate.ts). */
  get appState(): AppState {
    return (this.appStateStore ??= new AppState(this.ctx.storage.sql));
  }

  artifactsStore?: Artifacts;

  /** Offline Overview artifacts from R2 and approval state in DO SQLite (src/artifacts.ts). */
  get artifacts(): Artifacts {
    return (this.artifactsStore ??= new Artifacts(this.ctx.storage.sql, this.env.STATE));
  }

  private environmentRepos(): string[] {
    const body = this.configs.get("environment")?.body;
    const list = Array.isArray(body?.repos) ? body.repos : [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const rawName = typeof rec.name === "string" && rec.name.trim()
        ? rec.name.trim()
        : typeof rec.url === "string"
          ? (rec.url.replace(/\/+$/, "").split("/").pop() ?? "").replace(/\.git$/, "")
          : "";
      if (!rawName || rawName.toLowerCase() === "none" || seen.has(rawName)) continue;
      seen.add(rawName);
      out.push(rawName);
    }
    return out;
  }

  constructor(readonly ctx: DurableObjectState, readonly env: { GITHUB_WEBHOOK_SECRET?: string; HUB_KEY?: string; APNS?: string; pushPost?: PushPost; CLOUD?: DurableObjectNamespace; STATE?: R2Bucket; PERSON?: string; APNS_TOPIC?: string; EXPLICIT_MESSAGING?: string } = {}) {
    // PERSON is "<id>/<name>/<pronoun>/<lang>", the person the board works for (src/text.ts).
    setPersonFrom(env.PERSON);
    // The first normal activation after an export-only deployment resumes overdue work.
    if (ctx.storage.kv?.get(PAUSED)) {
      ctx.blockConcurrencyWhile(async () => {
        await ctx.storage.setAlarm(Date.now());
        ctx.storage.kv.delete(PAUSED);
      });
    }
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.board = new Board(ctx.storage.sql, {
      transaction: ctx.storage.transactionSync?.bind(ctx.storage),
      syncSearch: () => syncSearch(this.board, this.local),
      githubEnabled: !!env.GITHUB_WEBHOOK_SECRET,
      connected: (machine) => this.taking(machine).length > 0,
      homeAgent: () => this.appState.homeAgent(),
      defaultMachine: () => this.appState.defaultMachine(),
      repos: () => this.environmentRepos(),
      send: (machine, message) => {
        const sockets = this.taking(machine);
        if (!sockets.length) return false;
        try {
          this.dispatch(sockets[sockets.length - 1], message);
          return true;
        } catch {
          return false;
        }
      },
      alarm: (at) => {
        ctx.storage.getAlarm().then((set) => (set === null || at < set ? ctx.storage.setAlarm(at) : undefined));
      },
      onDecisionChanged: id => this.broadcastEvent({ type: "decision", id }),
      onPinsChanged: () => {
        this.broadcastEvent({ type: "pins" });
      },
    }, Date.now);
    void this.mirror;
    const setupSearch = () => installSearch(this.board);
    if (this.board.link.transaction) this.board.link.transaction(setupSearch);
    else setupSearch();
    const saved = PoliciesConfig.safeParse(this.configs.get("policies")?.body);
    if (saved.success) this.board.policies = { ...policyDefaults, ...saved.data };
  }

  /** True when a WebSocket is still open (accepts test mocks that omit readyState). */
  private isOpen(ws: WebSocket): boolean {
    return ws.readyState === undefined || ws.readyState === WS_OPEN;
  }

  /** True once a runner socket is open AND has completed `hello` + `follow` (legacy sockets without `ready` stay ready). */
  private isReady(ws: WebSocket): boolean {
    return this.isOpen(ws) && this.state(ws).ready !== false;
  }

  /** The runners' sockets; the app's feeds (tag FEED) and pre-hello half-open sockets are excluded. */
  runners(): Target[] {
    if (this.local) return [this.local];
    return this.ctx.getWebSockets().filter((ws) => this.ctx.getTags(ws)[0] !== FEED && this.isReady(ws));
  }

  /** A machine's runner socket, unless it is closing/closed, still pre-hello, or has gone silent: closing/silent sockets are ended here. */
  live(machine: string | undefined, timedOutSocket?: WebSocket): Target | undefined {
    if (this.local) return machine === this.local.machine ? this.local : undefined;
    if (!machine) return undefined;
    const sockets = this.ctx.getWebSockets(machine);
    for (let i = sockets.length - 1; i >= 0; i--) {
      const ws = sockets[i];
      if (!this.isOpen(ws)) {
        this.ended(ws);
        continue;
      }
      const state = this.state(ws);
      if (state.ready === false) continue;
      const last = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? state.helloAt;
      if (last !== undefined && Date.now() - last > SILENT_MS) {
        this.trace("runner_silent", { machine, ms: Date.now() - last });
        try { ws.close(1011, "silent"); } catch { /* gone */ }
        this.webSocketClose(ws);
        continue;
      }
      if (ws === timedOutSocket && last !== undefined) this.checkSilence(machine, ws, last + SILENT_MS + 1);
      return ws;
    }
    return undefined;
  }

  private silentChecks = new WeakMap<WebSocket, ReturnType<typeof setTimeout>>();

  /** Recheck once after a read timeout, even if the last ping arrived during the read. Concurrent
   *  timeouts share one deadline per socket. A fresh ping makes live() leave the socket alone. */
  private checkSilence(machine: string, ws: WebSocket, deadline: number): void {
    clearTimeout(this.silentChecks.get(ws));
    const timer = setTimeout(() => {
      this.silentChecks.delete(ws);
      // Node timers can fire slightly before the wall-clock deadline.
      if (Date.now() < deadline) this.checkSilence(machine, ws, deadline);
      else this.live(machine);
    }, Math.max(1, deadline - Date.now()));
    timer.unref?.();
    this.silentChecks.set(ws, timer);
  }

  /** A machine to answer what any machine can (a folder listing, a file nobody named): a connected server that
   *  stays on (its runner's hello says `always_on`), else any connected machine. */
  mainSocket(): Target | undefined {
    if (this.local) return this.local;
    const names = [...new Set([...this.mirror.machines(), ...this.runners().map((ws) => this.machine(ws))])];
    const sockets = names.map((name) => this.live(name)).filter((ws): ws is Target => !!ws);
    const alwaysOn = (ws: Target) => this.alwaysOn(ws);
    return sockets.find(alwaysOn) ?? sockets[0];
  }

  /** Prefer the default machine (including its on-demand fallback), then a machine hosting
   *  top-level agents, then the least busy runner. */
  newSocket(): Target | undefined {
    if (this.local) return this.local;
    const fixed = this.runners().find((ws) => this.state(ws).default && !this.state(ws).handoff && this.live(this.machine(ws)) === ws);
    if (fixed) return fixed;
    const def = this.live(this.appState.defaultMachine());
    if (def && !this.state(def).handoff) return def;
    for (const name of this.board.topMachines()) {
      const ws = this.ctx.getWebSockets(name).length ? this.live(name) : undefined;
      if (ws) return ws;
    }
    const busy = this.board.busy();
    const sockets = [...new Set(this.runners().map((ws) => this.machine(ws)))].sort()
      .map((name) => this.live(name)).filter((ws): ws is Target => !!ws);
    const load = (ws: Target) => busy[this.machine(ws)] ?? 0;
    return sockets.reduce<Target | undefined>((best, ws) => (!best || load(ws) < load(best) ? ws : best), undefined);
  }

  /** The last minutes of what this object saw (requests carried to the runners, runners and the app's streams coming
   *  and going), in memory only: a bug report from the app (`POST /v1/reports`) takes the seconds around it. */
  recent: Record<string, unknown>[] = [];
  usageCache?: { at: number; payload: UsagePayload };
  usageInFlight?: Promise<Response>;
  boardLiveCache = new Map<string, { at: number; data: Row }>();
  boardLiveAt = 0;
  boardLiveGen = 0;
  boardLiveInFlight?: Promise<[string, Row][]>;

  trace(kind: string, data: Record<string, unknown> = {}): void {
    this.recent.push({ t: Date.now() / 1000, kind, ...data });
    if (this.recent.length > 2000) this.recent.splice(0, this.recent.length - 1500);
  }

  /** A runner frame the protocol does not accept: kept in the trace and logged, so a runner that never gets past its
   *  hello is visible in the host's log. */
  private refuse(kind: string, data: Record<string, unknown>): void {
    this.trace(kind, data);
    console.warn(kind, JSON.stringify(data));
  }

  /** Posts written for later whose time has come. */
  async alarm(): Promise<void> {
    // Clear any legacy fallback timer from earlier deployments; never auto-start a Cloudflare Container.
    if (this.appState.fallbackAt() !== undefined) this.appState.setFallbackAt(undefined);
    const next = this.board.due();
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** A runner socket's attachment. */
  private state(ws: Target): RunnerState {
    if ("machine" in ws) return { ready: true, always_on: true, default: true };
    return (ws.deserializeAttachment?.() as RunnerState | null) ?? {};
  }

  /** A machine's sockets that take new work: ready (post-hello), open, and not handing off. */
  private taking(machine: string): Target[] {
    if (this.local) return machine === this.local.machine ? [this.local] : [];
    return this.ctx.getWebSockets(machine).filter((ws) => this.isReady(ws) && !this.state(ws).handoff);
  }

  private readonly instance = crypto.randomUUID();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === GITHUB_PATH) return githubWebhook(this, request);
    if (url.pathname === "/api/admin/export") {
      return exportPage(request, this.env.HUB_KEY, this.ctx.storage.sql, this.instance);
    }
    this.shared ??= new Shared(this.ctx.storage.sql);
    mcp.ensureMcpSessions(this.ctx.storage.sql);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (parts[0] === "exec" && parts.length === 2 && parts[1]) {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "websocket upgrade required" }, 400);
        return this.accept(parts[1], url.searchParams.get("on_demand") === "1");
      }
      if (parts[0] === "mcp" && parts.length === 1) return await mcp.plugin(this, request);
      if (parts[0] === "api") return await routes.api(this, request, parts.slice(1), url);
      if (parts[0] === "sync") return await routes.sync(this, request, parts.slice(1), url);
      if (parts[0] === "v1") return await routes.v1(this, request, parts.slice(1), url);
    } catch (error) {
      if (error instanceof Refusal) return json({ error: error.message }, 400);
      throw error;
    }
    return json({ error: "not found" }, 404);
  }

  // Runners --------------------------------------------------------------------------------------

  private accept(machine: string, onDemand = false): Response {
    this.trace("runner_connect", { machine, replaced: this.ctx.getWebSockets(machine).length, on_demand: onDemand });
    // One instance of a machine runs turns at a time. The one started on demand gives way to the usual one: it is
    // asked to hand off (finish its turns, save its state) and the usual one, refused meanwhile, gets in on a later try.
    const running = this.live(machine);
    if (this.local || (running && "machine" in running)) return new Response(null, { status: 404 });
    if (running && !this.state(running).handoff) {
      const was = this.state(running);
      if (onDemand && !was.on_demand) return new Response("the machine is running elsewhere\n", { status: 409 });
      if (!onDemand && was.on_demand) {
        let asked = false;
        try {
          running.serializeAttachment({ ...was, handoff: Date.now() } satisfies RunnerState);
          running.send(JSON.stringify({ type: "handoff" }));
          asked = true;
        } catch {
          this.webSocketClose(running);
        }
        if (asked) {
          this.trace("handoff_asked", { machine });
          return new Response("handing off, try again\n", { status: 409 });
        }
      }
    } else if (running && !onDemand && Date.now() - this.state(running).handoff! < HANDOFF_MS) {
      // Still handing off: asked again, in case the first ask was lost.
      try { running.send(JSON.stringify({ type: "handoff" })); } catch { /* gone */ }
      return new Response("handing off, try again\n", { status: 409 });
    }
    // A runner that restarts connects again before its old socket is seen to close, and `webSocketClose` does not
    // come for a socket closed from here whose other end is already gone. So what the old socket was answering is
    // ended here, or the app waited 45 s on it (2026-11-30, about ten restarts an hour that day).
    for (const old of this.ctx.getWebSockets(machine)) {
      this.ended(old);
      try { old.close(1000, "replaced"); } catch { /* already closed */ }
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [machine]);
    // Do not treat the newly accepted socket as routable (`live`/`taking`) until the runner sends `hello`
    // and `follow(ws)` starts its event stream, avoiding tunneling app requests into a half-open socket.
    try {
      pair[1].serializeAttachment({ ready: false, on_demand: onDemand } satisfies RunnerState);
    } catch { /* test mocks without serializeAttachment */ }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    const [machine] = this.ctx.getTags(ws);
    if (machine === FEED) return;
    if (typeof data !== "string") return relay.binaryBody(this, ws, data);
    let message: RunnerMessage;
    try {
      const parsed = RunnerMessage.safeParse(JSON.parse(data));
      if (!parsed.success) return this.refuse("runner_message_refused", { machine, error: issueText(parsed.error), data: data.slice(0, 200) });
      message = parsed.data;
    } catch {
      return this.refuse("runner_message_unreadable", { machine, data: data.slice(0, 200) });
    }
    if (message.type === "http_head" || message.type === "http_body" || message.type === "http_end") relay.tunneled(this, ws, message);
    else if (message.type === "whose_answer") mcp.answered(this, machine, message);
    else {
      if (message.type === "handed_off") {
        // The instance started on demand saved its state and leaves; the usual one gets in on its next try.
        this.trace("handed_off", { machine });
        try { ws.close(1000, "handed off"); } catch { /* gone */ }
        this.webSocketClose(ws);
        return;
      }
      if (message.type === "hello") {
        this.trace("runner_hello", { machine, busy: (message.busy ?? []).length, always_on: Boolean(message.always_on), default: Boolean(message.default), on_demand: Boolean(message.on_demand) });
        this.usageCache = undefined;
        ws.serializeAttachment({ ready: false, always_on: Boolean(message.always_on), default: Boolean(message.default), on_demand: Boolean(message.on_demand) } satisfies RunnerState);
        if (message.default) this.appState.setDefaultMachine(machine);
        if (this.appState.fallbackAt() !== undefined) this.appState.setFallbackAt(undefined);
        // A machine that was away while shared settings changed takes them again.
        this.ctx.waitUntil(machines.giveShared(this, ws));
        // Its changes are followed again from where they stopped, then mark the socket ready for routing.
        const policies = this.configs.get("policies");
        if (policies) ws.send(JSON.stringify({ type: "config", name: "policies", version: policies.version, body: policies.body }));
        relay.follow(this, ws);
        ws.serializeAttachment({ ...this.state(ws), ready: true, helloAt: Date.now() } satisfies RunnerState);
        // An idle runner can resume from the same cursor without sending any state changes.
        // Invalidate cached mirror details only once it can answer the clients' reloads.
        if (this.events.takeOfflineReads(machine)) this.broadcastEvent({ type: "reset", boot: this.events.boot() });
      }
      this.receive(machine, message);
    }
  }

  receive(machine: string, message: BoardMessage): void {
    this.board.receive(machine, message);
    if (message.type === "turn_end" || message.type === "own_turn" || message.type === "own_end" || message.type === "session") {
      this.boardLiveGen += 1;
      this.boardLiveInFlight = undefined;
      this.boardLiveAt = 0;
    }
    if (message.type === "hello" || message.type === "engines") this.ensureHome();
  }

  /** Standalone runners do not declare a cloud default. Route the unused slot like a new session. */
  ensureHome(): void {
    const name = this.appState.homeAgent();
    const current = name ? this.board.agent(name) : undefined;
    if (current && (current.session_id !== reservationID(current.name) || current.working ||
        this.userRecycleInFlight.has(current.session_id))) return;
    const socket = this.newSocket();
    if (!socket) return;
    const machine = this.machine(socket);
    const engines = this.board.machines()[machine]?.engines ?? {};
    const engine = Object.keys(engines)[0];
    if (current) {
      if (engine && (!engines[current.engine] || current.machine !== machine)) {
        this.board.sql.exec("UPDATE agents SET machine = ?, engine = ?, model = ? WHERE name = ?",
          machine, engine, engines[engine].default, current.name);
        this.broadcastEvent({ type: "list" });
      }
      return;
    }
    // The name doubles as a chat channel, and the placeholder id is a real routing key.
    const free = uniqueName(name || "everything", candidate => {
      const sid = reservationID(candidate);
      return this.board.machineOf(sid) !== undefined || this.mirror.owner(sid) !== undefined ||
        // Workers SQLite rejects a six-way compound SELECT. Check each namespace independently.
        !!this.board.one(`SELECT 1 FROM (SELECT ? AS candidate) WHERE
          EXISTS (SELECT 1 FROM agents WHERE name = candidate OR channel = candidate)
          OR EXISTS (SELECT 1 FROM posts WHERE channel = candidate)
          OR EXISTS (SELECT 1 FROM subscriptions WHERE channel = candidate)
          OR EXISTS (SELECT 1 FROM seen WHERE channel = candidate)
          OR EXISTS (SELECT 1 FROM later WHERE channel = candidate)`, candidate);
    });
    const a = this.board.create(free, { machine, path: "~/workspace" },
      { engine: engine ?? "", model: engines[engine]?.default ?? "" }, null);
    this.appState.setHomeAgent(a.name);
    this.board.sql.exec("UPDATE agents SET display_name = ?, look = ?, session_id = ? WHERE name = ?",
      "Everything", JSON.stringify({ shape: "sparkle", color: BADGE_COLORS.indigo }), reservationID(a.name), a.name);
    this.board.setPin(a.name, "toplevel");
  }

  webSocketClose(ws: WebSocket): void {
    try { ws.close(); } catch { /* already closed */ }
    if (this.ctx.getTags(ws)[0] === FEED) return this.trace("feed_close", { feeds: this.ctx.getWebSockets(FEED).length });
    this.trace("runner_close", { machine: this.ctx.getTags(ws)[0] });
    this.ended(ws);
  }

  /** What the machine on `ws` was still answering ends here, so the app asks again on the next connection. */
  private ended(ws: WebSocket): void {
    clearTimeout(this.silentChecks.get(ws));
    this.silentChecks.delete(ws);
    for (const [id, tunnel] of this.tunnels) {
      if (tunnel.socket !== ws) continue;
      this.tunnels.delete(id);
      relay.fail(this, tunnel, say("机器离线", "machine offline"), 503);
    }
  }

  webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws);
  }

  // The requests carried to runners (relay.ts), and what other modules keep between requests ---------------------

  tunnels = new Map<number, { socket: WebSocket; answered: boolean; head: (response: Response, z?: boolean) => void; body: ReadableStreamDefaultController<Uint8Array> | null }>();
  /** Starts somewhere new each time this object starts (it hibernates now): a runner still finishing an answer from
   *  before sends its last pieces under the old number, and with numbers from 0 again they ended or filled a new
   *  request's answer (a cut 200 the app could not read, 2026-12-02). */
  tunnelId = Date.now() * 1000 + Math.floor(Math.random() * 1000);

  /** Which machine answered for a conversation last time: a new one is not on the board or copied here yet. */
  found = new Map<string, string>();
  /** In-flight user-message recycles keyed by old session_id so concurrent messages wait and follow to newSid. */
  userRecycleInFlight = new Map<string, Promise<{ newSid: string; agent: string } | null>>();
  /** In-flight idempotent client sends keyed by `client_msg_id` so concurrent retries await the first attempt. */
  clientSendInFlight = new Map<string, ClientSendInFlight>();
  /** Last timestamp (ms) expired `client_sends` rows were pruned. */
  lastClientSendPrune = 0;

  asks = new Map<number, (answer: Whose | null) => void>();
  askId = 0;

}
