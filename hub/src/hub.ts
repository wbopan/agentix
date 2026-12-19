// The Hub Durable Object: one SQLite database, the runners' WebSockets, the MCP endpoint and the app's API.

import { Board, ManualRecycleError, Refusal, parseManualRecycleCommand, type PeerAgent, type ReservedUserChat, type Row, type UserRecyclePlan } from "./board";
import { Mirror, isVisiblePageItem } from "./mirror";
import { Shared } from "./shared";
import { AppState } from "./appstate";
import { Pusher } from "./push";
import { EventLog } from "./events";
import { Configs, Conflict, type ConfigFile } from "./configs";
import { instructions, tools } from "./prompts";
import { channelOf, person, retried, say, setPersonFrom } from "./text";
import { Telemetry, limitOf, mergeEvents, mergeSummaries } from "./telemetry";
import { keepersFirst, mergeDetail, mergeOverview } from "./plugins";
import { mergeAgents, mergeUsage, USAGE_CACHE_MS, type UsagePayload } from "./usage";
import { Artifacts } from "./artifacts";
import { artifactDirPrefixes, artifactKeys, hardenFileHeaders, mimeOf } from "./fspage";


const json = (body: unknown, status = 200) => Response.json(body, { status });
/** The channels page asks to show the person's own posts with ?person=1. */
const showsPerson = (url: URL) => url.searchParams.get("person") === "1";

/** The tag of the sockets the Worker opens for the app's streams of changes (src/feed.ts). */
const FEED = "feed";
/** WebSocket.READY_STATE_OPEN / WebSocket.OPEN (1 in both Cloudflare Workers and Node). */
const WS_OPEN = 1;

/** A runner pings every 20 s; one silent for longer than this is gone, even if its socket never said so. */
const SILENT_MS = 70_000;

/** Prefix for stitched items from retired predecessor sessions.
 *  Starts with `"s"` so existing native clients still expand tool details via `/items/<id>`,
 *  while the non-digit `"h"` keeps turn-stat lookups from querying the new session's step numbers. */
const HIST_ITEM_PREFIX = "sh~";
/** Per-generation ord stride (1e10). Depth d >= 1 maps to [-d*1e10, -d*1e10 + 9e9], strictly below current session ord >= 0. */
const HIST_ORD_STRIDE = 10_000_000_000;
const HIST_ORD_MAX = HIST_ORD_STRIDE - 1_000_000_000;
const HIST_BOUNDARY_ORIG_ID = "ev:boundary";
const HIST_BOUNDARY_ORD_OFFSET = HIST_ORD_MAX + 500_000_000;
const DEFAULT_STITCH_LIMIT = 80;
const MAX_LINEAGE_HOPS = 6;
const MAX_LINEAGE_ATTEMPTS = 12;

function parseHistoryItemId(raw: string): { prevSid: string; origId: string } | null {
  if (!raw.startsWith(HIST_ITEM_PREFIX)) return null;
  const rest = raw.slice(HIST_ITEM_PREFIX.length);
  const sep = rest.indexOf("~");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return { prevSid: rest.slice(0, sep), origId: rest.slice(sep + 1) };
}

function mapHistoryItem(item: Row, prevSid: string, depth: number): Row {
  const rawOrd = typeof item.ord === "number" && Number.isFinite(item.ord) ? item.ord : 0;
  const clampedOrd = Math.max(0, Math.min(rawOrd, HIST_ORD_MAX));
  return {
    ...item,
    id: `${HIST_ITEM_PREFIX}${prevSid}~${String(item.id ?? "")}`,
    ord: -depth * HIST_ORD_STRIDE + clampedOrd,
  };
}

/** What a runner's socket carries across hibernation: whether the machine stays on, and the id of the runner request
 *  whose stream of changes this object follows (src/events.ts). */
interface RunnerState {
  /** False after WebSocket upgrade until `hello` + `follow(ws)` finish; undefined on legacy pre-deploy sockets. */
  ready?: boolean;
  always_on?: boolean;
  events?: number;
  /** The machine new conversations start on (the cloud runtime's hello says so; its name is its own config). */
  default?: boolean;
  /** Started by swarmd when the default machine was gone (a Cloudflare Container): it gives way to the usual one. */
  on_demand?: boolean;
  /** When it was asked to give way (ms): it finishes its turns, saves its state and leaves; nothing new goes to it. */
  handoff?: number;
}

/** How long an instance handing off may take before the usual one takes the machine anyway. */
const HANDOFF_MS = 15 * 60_000;

/** How long the default machine may be gone before swarmd starts it on demand. */
const FALLBACK_MS = 3 * 60_000;
/** Live `/v1/board` snapshot freshness, bounded wait for `/peers`, and max stale fallback age on timeout. */
const BOARD_LIVE_FRESH_MS = 1_500;
const BOARD_LIVE_WAIT_MS = 1_500;
const BOARD_LIVE_STALE_MAX_MS = 30_000;
/** A runner's message about a request it answers; `z` marks a deflated answer (on its head and each piece of body). */
type Tunneled = { type: string; id: number; status?: number; headers?: Record<string, string>; data?: string; error?: string; z?: number };

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export class Hub implements DurableObject {
  private board: Board;
  private mirror!: Mirror;
  private shared!: Shared;
  private appStateStore?: AppState;

  private pusherStore?: Pusher;

  /** The devices and the notifications sent to them (src/push.ts). */
  private get pusher(): Pusher {
    return (this.pusherStore ??= new Pusher(this.ctx.storage.sql as any, this.env.APNS, (kind, data) => {
      this.trace(kind, data);
      console.log(kind, JSON.stringify(data));
    }, this.env.APNS_TOPIC));
  }

  private telemetryStore?: Telemetry;

  /** The app's telemetry (src/telemetry.ts). */
  private get telemetry(): Telemetry {
    return (this.telemetryStore ??= new Telemetry(this.ctx.storage.sql as any));
  }

  private configsStore?: Configs;

  /** The named configuration files (src/configs.ts). */
  private get configs(): Configs {
    return (this.configsStore ??= new Configs(this.ctx.storage.sql as any));
  }

  /** Emits a Hub-originated event into the unified stream and pushes it to all open app feeds. */
  private broadcastEvent(event: Record<string, unknown>): void {
    const text = this.events.emit(event);
    for (const feed of this.ctx.getWebSockets(FEED)) {
      try { feed.send(JSON.stringify({ e: text })); } catch { /* the Worker left */ }
    }
  }

  /** A config file changed: the runners re-read it, the app's open pages are told. */
  private configChanged(file: ConfigFile): void {
    for (const ws of this.runners()) {
      try { ws.send(JSON.stringify({ type: "config", name: file.name, version: file.version })); } catch { /* gone */ }
    }
    this.broadcastEvent({ type: "config", name: file.name, version: file.version, by: file.by });
  }

  private eventsStore?: EventLog;
  /** Each machine's stream of changes as it arrives, decoded (a character may be split between two pieces). */
  private decoders = new Map<string, TextDecoder>();

  /** Every machine's changes, numbered here for the app (src/events.ts). */
  private get events(): EventLog {
    return (this.eventsStore ??= new EventLog(this.ctx.storage.sql as any));
  }

  /** The app's shared settings (src/appstate.ts). */
  private get appState(): AppState {
    return (this.appStateStore ??= new AppState(this.ctx.storage.sql as any));
  }

  private artifactsStore?: Artifacts;

  /** Offline Overview artifacts from R2 and approval state in DO SQLite (src/artifacts.ts). */
  private get artifacts(): Artifacts {
    return (this.artifactsStore ??= new Artifacts(this.ctx.storage.sql as any, this.env.STATE));
  }

  private artifactKeysFor(sid: string): string[] {
    const agent = this.board.bySession(sid);
    const raw = [agent?.name, sid].filter((k): k is string => typeof k === "string" && /^[A-Za-z0-9._-]+$/.test(k));
    return [...new Set(raw)];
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

  constructor(private ctx: DurableObjectState, private env: { APNS?: string; CLOUD?: DurableObjectNamespace; STATE?: R2Bucket; PERSON?: string; APNS_TOPIC?: string; EXPLICIT_MESSAGING?: string } = {}) {
    // PERSON is "<id>/<name>/<pronoun>/<lang>", the person the board works for (src/text.ts).
    setPersonFrom(env.PERSON);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.board = new Board(ctx.storage.sql as any, {
      connected: (machine) => this.taking(machine).length > 0,
      defaultMachine: () => this.appState.defaultMachine(),
      repos: () => this.environmentRepos(),
      send: (machine, message) => {
        const sockets = this.taking(machine);
        if (!sockets.length) return false;
        try {
          sockets[sockets.length - 1].send(JSON.stringify(message));
          return true;
        } catch {
          return false;
        }
      },
      alarm: (at) => {
        ctx.storage.getAlarm().then((set) => (set === null || at < set ? ctx.storage.setAlarm(at) : undefined));
      },
      onPinsChanged: () => {
        this.broadcastEvent({ type: "pins" });
      },
    }, Date.now, { explicitMessaging: env.EXPLICIT_MESSAGING === "1" });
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
  private runners(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => this.ctx.getTags(ws)[0] !== FEED && this.isReady(ws));
  }

  /** A machine's runner socket, unless it is closing/closed, still pre-hello, or has gone silent: closing/silent sockets are ended here. */
  private live(machine: string | undefined): WebSocket | undefined {
    if (!machine) return undefined;
    const sockets = this.ctx.getWebSockets(machine);
    for (let i = sockets.length - 1; i >= 0; i--) {
      const ws = sockets[i];
      if (!this.isOpen(ws)) {
        this.ended(ws);
        continue;
      }
      if (this.state(ws).ready === false) continue;
      const last = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      if (last && Date.now() - last.getTime() > SILENT_MS) {
        this.trace("runner_silent", { machine, ms: Date.now() - last.getTime() });
        try { ws.close(1011, "silent"); } catch { /* gone */ }
        this.webSocketClose(ws);
        continue;
      }
      return ws;
    }
    return undefined;
  }

  /** A machine to answer what any machine can (a folder listing, a file nobody named): a connected server that
   *  stays on (its runner's hello says `always_on`), else any connected machine. */
  private mainSocket(): WebSocket | undefined {
    const names = [...new Set([...this.mirror.machines(), ...this.runners().map((ws) => this.ctx.getTags(ws)[0])])];
    const sockets = names.map((name) => this.live(name)).filter((ws): ws is WebSocket => !!ws);
    const alwaysOn = (ws: WebSocket) => Boolean((ws.deserializeAttachment() as RunnerState | null)?.always_on);
    return sockets.find(alwaysOn) ?? sockets[0];
  }

  /** The machine a new conversation starts on: the default cloud machine while it is online (including its on-demand
   *  fallback), else the last machine a conversation started on, else the online one with the fewest agents working. */
  private newSocket(): WebSocket | undefined {
    const fixed = this.runners().find((ws) => this.state(ws).default && !this.state(ws).handoff && this.live(this.ctx.getTags(ws)[0]) === ws);
    if (fixed) return fixed;
    const def = this.live(this.appState.defaultMachine());
    if (def && !this.state(def).handoff) return def;
    const last = this.live(this.appState.lastMachine());
    if (last) return last;
    for (const name of this.board.topMachines()) {
      const ws = this.ctx.getWebSockets(name).length ? this.live(name) : undefined;
      if (ws) return ws;
    }
    const busy = this.board.busy();
    const sockets = [...new Set(this.runners().map((ws) => this.ctx.getTags(ws)[0]))].sort()
      .map((name) => this.live(name)).filter((ws): ws is WebSocket => !!ws);
    const load = (ws: WebSocket) => busy[this.ctx.getTags(ws)[0]] ?? 0;
    return sockets.reduce<WebSocket | undefined>((best, ws) => (!best || load(ws) < load(best) ? ws : best), undefined);
  }

  /** The last minutes of what this object saw (requests carried to the runners, runners and the app's streams coming
   *  and going), in memory only: a bug report from the app (`POST /v1/reports`) takes the seconds around it. */
  private recent: Record<string, unknown>[] = [];
  private usageCache?: { at: number; payload: UsagePayload };
  private usageInFlight?: Promise<Response>;
  private boardLiveCache = new Map<string, { at: number; data: any }>();
  private boardLiveAt = 0;
  private boardLiveInFlight?: Promise<[string, any][]>;

  private trace(kind: string, data: Record<string, unknown> = {}): void {
    this.recent.push({ t: Date.now() / 1000, kind, ...data });
    if (this.recent.length > 2000) this.recent.splice(0, this.recent.length - 1500);
  }

  /** Posts written for later whose time has come. */
  async alarm(): Promise<void> {
    let next = this.board.due();
    const fallback = this.appState.fallbackAt();
    if (fallback !== undefined) {
      if (Date.now() >= fallback) await this.fallback();
      else next = next === null ? fallback : Math.min(next, fallback);
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** The default machine has been gone for FALLBACK_MS: the same runtime starts as a Cloudflare Container (the
   *  CLOUD binding; it connects with `?on_demand=1` under the same name) and gives way when the usual one is back. */
  private async fallback(): Promise<void> {
    this.appState.setFallbackAt(undefined);
    const machine = this.appState.defaultMachine();
    if (!machine || this.live(machine)) return;
    if (!this.env.CLOUD) return this.trace("fallback_unavailable", { machine });
    this.trace("fallback_start", { machine });
    try {
      await (this.env.CLOUD.get(this.env.CLOUD.idFromName(machine)) as unknown as { start(): Promise<unknown> }).start();
    } catch (e) {
      this.trace("fallback_failed", { machine, error: String(e) });
    }
  }

  /** A runner socket's attachment. */
  private state(ws: WebSocket): RunnerState {
    return (ws.deserializeAttachment?.() as RunnerState | null) ?? {};
  }

  /** A machine's sockets that take new work: ready (post-hello), open, and not handing off. */
  private taking(machine: string): WebSocket[] {
    return this.ctx.getWebSockets(machine).filter((ws) => this.isReady(ws) && !this.state(ws).handoff);
  }

  async fetch(request: Request): Promise<Response> {
    this.mirror ??= new Mirror(this.ctx.storage.sql as any);
    this.shared ??= new Shared(this.ctx.storage.sql as any);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS mcp_sessions (id TEXT PRIMARY KEY, agent TEXT, client TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL)");
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (parts[0] === "exec" && parts.length === 2 && parts[1]) {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "websocket upgrade required" }, 400);
        return this.accept(parts[1], url.searchParams.get("on_demand") === "1");
      }
      if (parts[0] === "mcp" && parts.length === 1) return await this.plugin(request);
      if (parts[0] === "api") return await this.api(request, parts.slice(1), url);
      if (parts[0] === "sync") return await this.sync(request, parts.slice(1), url);
      if (parts[0] === "v1") return await this.v1(request, parts.slice(1), url);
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
    if (typeof data !== "string") return;
    const [machine] = this.ctx.getTags(ws);
    if (machine === FEED) return;
    const message = JSON.parse(data);
    if (typeof message.type === "string" && message.type.startsWith("http_")) this.tunneled(ws, message);
    else if (message.type === "whose_answer") this.answered(machine, message);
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
        // A machine that was away while shared settings changed takes them again.
        this.ctx.waitUntil(this.giveShared(ws));
        // Its changes are followed again from where they stopped, then mark the socket ready for routing.
        this.follow(ws);
        ws.serializeAttachment({ ...this.state(ws), ready: true } satisfies RunnerState);
      }
      this.board.receive(machine, message);
    }
  }

  webSocketClose(ws: WebSocket): void {
    try { ws.close(); } catch { /* already closed */ }
    if (this.ctx.getTags(ws)[0] === FEED) return this.trace("feed_close", { feeds: this.ctx.getWebSockets(FEED).length });
    this.trace("runner_close", { machine: this.ctx.getTags(ws)[0] });
    this.ended(ws);
    // The default machine left: if it is still gone in a few minutes, it is started on demand (alarm()).
    if (this.ctx.getTags(ws)[0] === this.appState.defaultMachine()) {
      const at = Date.now() + FALLBACK_MS;
      this.appState.setFallbackAt(at);
      this.ctx.waitUntil(this.ctx.storage.getAlarm().then((set) => (set === null || at < set ? this.ctx.storage.setAlarm(at) : undefined)));
    }
  }

  /** What the machine on `ws` was still answering ends here, so the app asks again on the next connection. */
  private ended(ws: WebSocket): void {
    for (const [id, tunnel] of this.tunnels) {
      if (tunnel.socket !== ws) continue;
      this.tunnels.delete(id);
      this.fail(tunnel, say("机器离线", "machine offline"), 503);
    }
  }

  webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws);
  }

  // The app's /v1 API: the runner's own, carried to the machine that runs it ---------------------------

  private tunnels = new Map<number, { socket: WebSocket; answered: boolean; head: (response: Response, z?: boolean) => void; body: ReadableStreamDefaultController<Uint8Array> | null }>();
  /** Starts somewhere new each time this object starts (it hibernates now): a runner still finishing an answer from
   *  before sends its last pieces under the old number, and with numbers from 0 again they ended or filled a new
   *  request's answer (a cut 200 the app could not read, 2026-12-02). */
  private tunnelId = Date.now() * 1000 + Math.floor(Math.random() * 1000);

  /** Builds the sidebar session list from Board's authoritative pin tree, enriched with live runner summaries and Mirror fallback. */
  private buildSessionList(runnerLists: any[], answered: string[], head: number): Row {
    const summaryById = new Map<string, Row>();
    for (const list of runnerLists) {
      if (!Array.isArray(list?.sessions)) continue;
      for (const row of list.sessions) {
        const id = typeof row?.id === "string" ? row.id : "";
        if (id && !summaryById.has(id)) summaryById.set(id, row);
      }
    }
    for (const [id, sum] of this.mirror.allSummaries(answered)) {
      if (!summaryById.has(id)) summaryById.set(id, sum);
    }

    const pinned = this.board.pinnedAgents();
    const subsSet = this.board.subscribedAgents();
    const wakesMap = this.board.upcomingWakes();
    const idsBySession = this.board.idsBySession();

    const flatSessions: Row[] = [];
    const byHost = new Map<string, Row[]>();
    const topMeta: Row[] = [];

    for (const a of pinned) {
      const sid = a.session_id ? String(a.session_id) : "";
      if (!sid) continue;
      const base = summaryById.get(sid) ?? {};
      let look: Row = {};
      try { look = JSON.parse(String(a.look || "{}")); } catch { /* empty */ }
      const pin = String(a.pin || "none");
      const pinOrder = Number(a.pin_order) || 0;
      const pinFolded = pin === "toplevel" ? Boolean(a.pin_folded) : false;
      const updated = Number(base.updated) || Math.round((Number(a.created) || 0) / 1000);
      const sortAt = Number(base.sort_at) || updated;
      const working = typeof base.working === "boolean" ? base.working : Boolean(a.working);
      const waitingOnYou = Boolean(base.waiting_on_you);
      const row: Row = {
        ...base,
        id: sid,
        title: String(base.title || a.display_name || a.name),
        cwd: base.cwd ?? a.cwd ?? "~/workspace",
        source: base.source ?? (String(a.engine || "").startsWith("claude") ? "claude" : String(a.engine || "").startsWith("codex") ? "codex" : "cli"),
        working,
        pose: base.pose ?? (working ? "working" : "idle"),
        waiting_on_you: waitingOnYou,
        updated,
        sort_at: sortAt,
        unread_at: Number(base.unread_at) || 0,
        read_at: Number(base.read_at) || 0,
        preview: String(base.preview ?? a.brief_title ?? ""),
        model: base.model ?? a.model ?? null,
        shape: base.shape ?? look.shape ?? null,
        color: base.color ?? look.color ?? null,
        pin,
        pin_order: pinOrder,
        pin_folded: pinFolded,
        has_subs: subsSet.has(String(a.name)),
        next_wake: wakesMap.get(String(a.name))?.at ?? base.next_wake ?? null,
      };
      flatSessions.push(row);
      if (pin === "toplevel") {
        topMeta.push({ agent: String(a.name), session: sid, pin_order: pinOrder, pin_folded: pinFolded, children: [] });
      } else if (pin !== "none") {
        const arr = byHost.get(pin) ?? [];
        arr.push({ agent: String(a.name), session: sid, pin_order: pinOrder });
        byHost.set(pin, arr);
      }
    }

    for (const t of topMeta) {
      t.children = byHost.get(t.agent) ?? [];
    }

    const pins = { toplevel: topMeta };
    const appPrefs = this.appState.prefs() ?? {};
    const boot = this.events.boot();
    return { boot, seq: head, sessions: flatSessions, pins, agents: idsBySession, appPrefs };
  }

  /** Fetches `/v1/board` across online runners with singleflight dedupe, short fresh cache, and
   *  last-known-good per-machine snapshot fallback so slow runners never clear live subagents. */
  private async liveBoard(waitMs = BOARD_LIVE_WAIT_MS): Promise<[string, any][]> {
    const runners = this.liveRunners();
    if (!runners.length) return [];
    const now = Date.now();
    const cachedSnapshot = (maxAgeMs: number): [string, any][] => {
      const refNow = Date.now();
      const out: [string, any][] = [];
      for (const [name] of runners) {
        const entry = this.boardLiveCache.get(name);
        if (entry && refNow - entry.at <= maxAgeMs) out.push([name, entry.data]);
      }
      return out;
    };
    if (this.boardLiveAt > 0 && now - this.boardLiveAt < BOARD_LIVE_FRESH_MS) {
      const fresh = cachedSnapshot(BOARD_LIVE_FRESH_MS);
      if (fresh.length === runners.length) return fresh;
    }
    if (!this.boardLiveInFlight) {
      const req = this.askAll("GET", "/v1/board")
        .then((answers) => {
          const doneAt = Date.now();
          for (const [name, data] of answers) {
            this.boardLiveCache.set(name, { at: doneAt, data });
          }
          if (answers.length > 0) this.boardLiveAt = doneAt;
          return answers;
        })
        .finally(() => {
          if (this.boardLiveInFlight === req) this.boardLiveInFlight = undefined;
        });
      this.boardLiveInFlight = req;
    }
    const TIMED_OUT = Symbol("board_live_timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), waitMs);
    });
    const res = await Promise.race([this.boardLiveInFlight, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (res === TIMED_OUT) {
      return cachedSnapshot(BOARD_LIVE_STALE_MAX_MS);
    }
    const byMachine = new Map<string, any>(res);
    const merged: [string, any][] = [];
    const mergedNow = Date.now();
    for (const [name] of runners) {
      if (byMachine.has(name)) {
        merged.push([name, byMachine.get(name)]);
      } else {
        const stale = this.boardLiveCache.get(name);
        if (stale && mergedNow - stale.at <= BOARD_LIVE_STALE_MAX_MS) {
          merged.push([name, stale.data]);
        }
      }
    }
    return merged;
  }

  /** Computes interacted peers for a session, enriched with live runner pose/asking/subagents. */
  private async sessionPeers(id: string): Promise<PeerAgent[]> {
    const peers = this.board.peersOf(id);
    const liveAnswers = await this.liveBoard();
    const askingSet = new Set<string>();
    const workingSet = new Set<string>();
    const poses = new Map<string, string>();
    const liveSubagents: PeerAgent[] = [];
    const seenSub = new Set<string>();

    for (const [, data] of liveAnswers) {
      for (const sid of Array.isArray(data?.asking) ? data.asking : []) askingSet.add(String(sid));
      for (const sid of Array.isArray(data?.working) ? data.working : []) workingSet.add(String(sid));
      if (data?.poses && typeof data.poses === "object") {
        for (const [sid, pose] of Object.entries(data.poses)) poses.set(String(sid), String(pose));
      }
      const subs = data?.subagents && typeof data.subagents === "object" ? data.subagents[id] : undefined;
      if (Array.isArray(subs)) {
        for (const sub of subs) {
          const subId = String(sub?.id ?? "");
          if (!subId || seenSub.has(subId)) continue;
          seenSub.add(subId);
          const working = Boolean(sub?.working);
          liveSubagents.push({
            name: subId,
            display_name: String(sub?.title || sub?.name || "Subagent"),
            brief_title: String(sub?.brief_title || ""),
            session: subId,
            state: askingSet.has(subId) ? "asking" : working ? "working" : "idle",
            pose: String(sub?.pose || (working ? "working" : "idle")),
            shape: null,
            color: null,
            last_ts: Math.round(Number(sub?.updated) || Date.now() / 1000),
            direct: true,
            subagent: true,
            ...(typeof sub?.since === "number" ? { since: sub.since } : {}),
            ...(typeof sub?.steps === "number" ? { steps: sub.steps } : {}),
            ...(typeof sub?.activity === "string" && sub.activity ? { activity: sub.activity } : {}),
            parent_conversation: String(sub?.parent_conversation || id),
          });
        }
      }
    }

    for (const p of peers) {
      if (!p.session) continue;
      if (askingSet.has(p.session)) {
        p.state = "asking";
        p.pose = "asking";
      } else if (workingSet.has(p.session)) {
        p.state = "working";
        p.pose = poses.get(p.session) ?? "working";
      } else if (poses.has(p.session)) {
        p.pose = poses.get(p.session)!;
      }
    }

    const merged = [...liveSubagents, ...peers];
    return this.board.orderPeers(merged, this.board.bySession(id)?.name ?? id).slice(0, 200);
  }

  private async v1(request: Request, parts: string[], url: URL): Promise<Response> {
    const copied = (): Response => {
      if (request.method === "GET" && parts.length === 1 && parts[0] === "sessions") {
        return json(this.buildSessionList([], [], this.events.head()));
      }
      if (request.method === "GET" && parts.length === 2 && parts[0] === "sessions") {
        const limit = url.searchParams.get("limit");
        const page = this.mirror.page(parts[1], limit ? Number(limit) : null, url.searchParams.get("before"));
        if (page) return json(page);
      }
      return json({ error: say("机器离线", "machine offline") }, 503);
    };
    if (request.method === "POST" && parts.length === 2 && parts[0] === "pins" && parts[1] === "reorder") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const res = this.board.reorderPins(body.host ?? "toplevel", body.order ?? []);
      return json({ ok: true, ...res });
    }
    if (parts[0] === "sessions" && parts[1] && (parts[2] === "artifacts" || parts[2] === "brain")) {
      return this.sessionArtifacts(request, parts[1], parts, url, copied);
    }
    if (request.method === "GET" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "peers") {
      const peers = await this.sessionPeers(parts[1]);
      return json({ peers });
    }
    // The model picker's other account or engine. A board agent changes through the board, which drives its turns
    // (an account switched only on the runner would be switched back by the next turn); a conversation that is no
    // agent switches account on its runner, which refuses another engine family.
    if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "engine") {
      const sid = parts[1];
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const engine = String(body.engine ?? "").trim(), model = String(body.model ?? "").trim();
      if (!engine || !model) return json({ error: "engine and model are required" }, 400);
      const a = this.board.bySession(sid);
      if (a) return json(this.board.setModel(String(a.name), `${engine}/${model}`));
      const fwd = new URL(url.toString());
      fwd.pathname = `/v1/sessions/${encodeURIComponent(sid)}/model`;
      fwd.search = "";
      const req = new Request(fwd.toString(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, engine }) });
      return this.one(req, sid, fwd, copied);
    }
    if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "recycle") {
      const sid = parts[1];
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const resolvedSid = this.board.bySession(sid)?.session_id ?? this.board.agent(sid)?.session_id;
      const inFlight = this.userRecycleInFlight.get(sid)
        ?? (resolvedSid && String(resolvedSid) !== sid ? this.userRecycleInFlight.get(String(resolvedSid)) : undefined);
      if (inFlight) {
        const settled = await inFlight;
        if (settled && settled.newSid !== sid) {
          return json({ ok: true, recycled_to: settled.newSid, agent: settled.agent, already_recycled: true }, 200);
        }
      }
      const retired = this.board.activeSessionForRetired(sid);
      if (retired) {
        return json({ ok: true, recycled_to: retired.sessionId, agent: retired.agent, already_recycled: true }, 200);
      }
      const followUp = typeof body.text === "string" ? body.text : "";
      let plan: UserRecyclePlan;
      try {
        plan = this.board.planManualRecycle(sid, { followUp, initiator: "user" });
      } catch (e) {
        if (e instanceof ManualRecycleError) return json({ error: e.message }, e.status);
        throw e;
      }
      const device = (typeof body.device === "string" ? body.device : request.headers.get("X-Agentix-Device") || "").trim();
      const res = await this.executeSessionRecycle(plan, { device, copied });
      if (res.kind === "ok") {
        return json({
          ok: true,
          recycled_to: res.newSid,
          agent: res.agent,
          session: res.session,
          ...(res.item ? { item: res.item } : {}),
        }, 200);
      }
      if (res.kind === "busy") {
        return json({ error: this.busyRecycleMessage(plan.agent, res.working) }, 409);
      }
      return res.response;
    }
    if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "kill") {
      const sid = parts[1];
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const a = this.board.bySession(sid) ?? this.board.agent(sid);
      const res = a ? this.board.kill(a) : { ok: true, cleared: { subs: 0, later: 0, inbox: 0 } };
      const unpin = body.unpin === true;
      if (unpin && a) {
        this.board.setPin(String(a.name), "none");
      }
      // Forward cancel to owning runner asynchronously so any non-board / in-flight turn stops
      // without blocking the HTTP response on runner cold-starts or multi-runner probing.
      const targetSid = a?.session_id ? String(a.session_id) : sid;
      const cancelUrl = new URL(url.toString());
      cancelUrl.pathname = `/v1/sessions/${encodeURIComponent(targetSid)}/cancel`;
      cancelUrl.search = "";
      const forwardCancel = this.forwardKillCancel(a, targetSid, cancelUrl);
      if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(forwardCancel);
      else void forwardCancel;
      return json(unpin ? { ...res, unpinned: true } : res);
    }
    if ((parts[0] === "sessions" || parts[0] === "requests") && parts[1]) {
      if (request.method === "GET" && parts[0] === "sessions" && parts.length === 2) {
        return this.sessionDetail(request, parts[1], url, copied);
      }
      if (request.method === "GET" && parts[0] === "sessions" && parts.length === 4 && parts[2] === "items") {
        const parsed = parseHistoryItemId(parts[3]);
        if (parsed) {
          return this.historySessionItem(parts[1], parsed.prevSid, parsed.origId, url);
        }
      }
      let forwardUrl = url;
      if (request.method === "GET" && parts[0] === "sessions" && parts.length === 3 && parts[2] === "info" && !url.searchParams.has("also")) {
        const owner = this.board.machineOf(parts[1]) ?? this.found.get(parts[1]) ?? this.mirror.owner(parts[1]);
        const retired72h = this.board.recentRetiredSessions(parts[1], Date.now() - 72 * 3600_000, 12);
        const sameMachine = retired72h
          .filter((r) => !owner || r.machine === owner)
          .map((r) => r.session);
        if (sameMachine.length) {
          forwardUrl = new URL(url.toString());
          forwardUrl.searchParams.set("also", sameMachine.join(","));
        }
      }
      const response = await this.one(request, parts[1], forwardUrl, copied);
      if (request.method === "GET" && parts[0] === "sessions" && parts.length === 3 && parts[2] === "info" && response.ok) {
        const info: any = await response.json().catch(() => null);
        if (info) {
          if (info.activity48h && typeof info.activity48h.start === "number" && typeof info.activity48h.end === "number") {
            const startSec = Number(info.activity48h.start);
            const endSec = Number(info.activity48h.end);
            info.activity48h.recycles = this.board
              .recycleTimestamps(parts[1], Math.floor(startSec * 1000))
              .filter((ts) => ts >= startSec && ts <= endSec + 5)
              .map((ts) => Math.min(ts, endSec));
          }
          if (info.timeline72h && typeof info.timeline72h.start === "number" && typeof info.timeline72h.end === "number") {
            const startSec = Number(info.timeline72h.start);
            const endSec = Number(info.timeline72h.end);
            info.timeline72h.recycles = this.board
              .recycleTimestamps(parts[1], Math.floor(startSec * 1000))
              .filter((ts) => ts >= startSec && ts <= endSec + 5)
              .map((ts) => Math.min(ts, endSec));
          }
          info.triggers = this.board.triggersFor(parts[1]);
          return json(info);
        }
      }
      return response;
    }
    if (request.method === "POST" && parts.length === 1 && parts[0] === "prefs") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const answer = this.appState.setPrefs(body);
      await this.toEveryMachine("/v1/prefs", answer);
      return json(answer);
    }
    if (parts.length === 1 && parts[0] === "control" && (request.method === "GET" || request.method === "POST")) {
      const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : undefined;
      return this.control(body);
    }
    // Telemetry, usage, bug reports and the Tools page's numbers need no main machine (2026-12-03, nomain-telemetry).
    if (parts[0] === "telemetry") return this.telemetryApi(request, parts, url);
    if (parts[0] === "plugins") return this.pluginsApi(request, parts, url);
    if (request.method === "GET" && parts.length === 1 && parts[0] === "usage") return this.usageApi(copied);
    if (request.method === "GET" && parts.length === 2 && parts[0] === "usage" && parts[1] === "agents") {
      const days = Math.min(14, Math.max(1, Number(url.searchParams.get("days")) || 7));
      const answers = await this.askAll("GET", `/v1/usage/agents?days=${days}`);
      return json({ days, agents: mergeAgents(answers.map(([, a]) => a.agents ?? [])) });
    }
    // Runtime > Processes: each online machine's own snapshot, named by the machine.
    if (request.method === "GET" && parts.length === 1 && parts[0] === "processes") {
      const answers = await this.askAll("GET", "/v1/processes");
      return json({ machines: answers.map(([machine, a]) => ({ ...a, machine })) });
    }
    if (request.method === "POST" && parts.length === 1 && parts[0] === "reports") return this.report(request, url, copied);
    if (request.method === "GET" && parts.length === 1 && parts[0] === "events") return this.feed(request, url);
    if (request.method === "GET" && parts.length === 1 && parts[0] === "search") {
      const q = (url.searchParams.get("q") || "").trim();
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 20));
      const hits = q ? this.mirror.search(q, limit) : [];
      return json({ hits });
    }
    if (parts[0] === "configs") return this.configsApi(request, parts, url);
    // Push device tokens live in swarmd (`push.ts`); runners hand pushes here via /sync/push.
    if (parts[0] === "devices" && parts[1] === "push") {
      if (request.method === "POST" && parts.length === 2) {
        this.pusher.register((await request.json().catch(() => ({}))) as Record<string, unknown>);
        return json({ ok: true });
      }
      if (request.method === "DELETE" && parts.length === 3) {
        this.pusher.forget(parts[2]);
        return json({ ok: true, removed: true });
      }
    }
    if (request.method === "GET" && parts.length === 2 && parts[0] === "complete" && parts[1] === "commands") {
      const sid = (url.searchParams.get("session") ?? "").trim();
      const owner = sid ? (this.board.machineOf(sid) ?? this.found.get(sid) ?? this.mirror.owner(sid)) : undefined;
      const targetSock = (owner ? this.live(owner) : undefined) ?? this.mainSocket();
      let commands: Array<Record<string, unknown>> = [];
      if (targetSock) {
        const r = await this.carry(targetSock, "GET", url.pathname + url.search, null, new Uint8Array(), copied);
        if (r.ok) {
          const d: any = await r.json().catch(() => null);
          if (Array.isArray(d?.commands)) commands = d.commands;
        } else if (!sid) {
          return r;
        } else {
          await r.body?.cancel();
        }
      } else if (!sid) {
        return copied();
      }
      if (sid && this.board.bySession(sid) && !commands.some((c) => String(c?.name ?? "").toLowerCase() === "recycle")) {
        commands = [
          {
            name: "recycle",
            description: say("回收上下文并开启精简新会话", "Recycle context into a fresh lean session"),
            hint: "",
          },
          ...commands,
        ];
      }
      return json({ commands });
    }
    // Anything not about one conversation (a new conversation, settings) goes to the main machine.
    const online = (machine: string) => this.live(machine);
    let socket = this.mainSocket();
    // `/v1/file`, `/v1/fs/...`, `/v1/archive` also fall back to R2 for `~/artifacts/` (and legacy `~/durable/`) paths when runners are offline.
    if (request.method === "GET" && (parts[0] === "file" || parts[0] === "fs" || parts[0] === "archive")) {
      return this.file(socket, request, url, copied);
    }
    if (!socket) return copied();
    if (request.method === "POST" && parts.length === 1 && parts[0] === "presence") {
      return this.everywhere(socket, request, url, copied);
    }
    // Which conversations have a notification still out, or cleared: each machine knows its own.
    if (request.method === "GET" && parts.length === 2 && parts[0] === "notifications" && parts[1] === "state") {
      return this.notificationState(url, copied);
    }
    let sent: Uint8Array = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
    if (request.method === "POST" && parts.length === 1 && parts[0] === "sessions") {
      // Every new conversation starts in the default cloud machine's ~/workspace, ignoring any cwd from older app builds.
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(new TextDecoder().decode(sent) || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
      } catch { /* fall through to runner validation */ }
      socket = this.newSocket() ?? socket;
      const rewritten = new TextEncoder().encode(JSON.stringify({ ...body, cwd: "~/workspace" }));
      const response = await this.carry(socket, "POST", url.pathname + url.search, request.headers.get("Content-Type") || "application/json", rewritten, copied);
      if (response.ok) {
        const machine = this.ctx.getTags(socket)[0];
        this.appState.setLastMachine(machine);
        // Manual App creation (no `agent` param): immediately adopt & pin at `toplevel` tail.
        if (!body.agent) {
          const made: any = await response.json().catch(() => null);
          const sid = typeof made?.session?.id === "string" ? made.session.id : "";
          if (sid) {
            this.found.set(sid, machine);
            const rawEng = typeof body.engine === "string"
              ? body.engine
              : (made.session.engine === "claude" ? "claude-code" : made.session.engine === "codex" ? "codex" : "antigravity");
            const adopted = this.board.adopt(machine, {
              session_id: sid,
              cwd: "~/workspace",
              engine: rawEng,
              model: typeof made.session.model === "string" ? made.session.model : "",
              pin: "toplevel",
            });
            const ag = this.board.agent(String(adopted.name));
            made.agent = String(adopted.name);
            made.session.pin = "toplevel";
            made.session.pin_order = Number(ag?.pin_order) || 0;
            made.session.pin_folded = false;
          }
          return json(made ?? {}, response.status);
        }
      }
      return response;
    }
    const carry = (to: WebSocket, path = url.pathname + url.search) => this.carry(to, request.method, path, request.headers.get("Content-Type"), sent, copied);
    if (request.method === "GET" && parts.length === 1 && parts[0] === "meta") {
      // Meta comes solely from the default cloud machine; no folder list is offered for new conversations.
      const target = this.newSocket() ?? socket;
      const answer = await carry(target);
      if (!answer.ok) return answer;
      const meta: any = await answer.json();
      meta.machine = this.ctx.getTags(target)[0];
      return json(meta);
    }
    if (request.method !== "GET" || parts.length !== 1 || parts[0] !== "sessions") return carry(socket);

    // The conversation list asks every online machine for all non-subagent summaries, then projects Board's pin tree.
    const main = this.ctx.getTags(socket)[0];
    const names = [main, ...new Set(this.runners().map((ws) => this.ctx.getTags(ws)[0]).filter((name) => name !== main && this.live(name)))];
    const head = this.events.head();
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000));
    const listPath = "/v1/sessions?all=1";
    const answers = await Promise.all(names.map((name, i) => (i === 0 ? carry(socket!, listPath) : Promise.race([carry(online(name)!, listPath), late]))));
    const lists: any[] = [];
    const answered: string[] = [];
    for (const [i, answer] of answers.entries()) {
      if (!answer?.ok) {
        await answer?.body?.cancel();
        continue;
      }
      lists.push(await answer.json());
      answered.push(names[i]);
    }
    return json(this.buildSessionList(lists, answered, head));
  }

  /** The app's stream of changes (`GET /v1/events?since=&boot=`), every machine's in this object's numbering. The
   *  Worker holds the app's request (src/feed.ts) and takes the stream over a WebSocket this object accepts as
   *  hibernatable, so nothing stays open in here: what was missed since `since` first, then each change as it comes. */
  /** The config files (src/configs.ts): `GET /v1/configs` lists them (`?export=1` with their bodies), `GET` and
   *  `PUT /v1/configs/<name>` ({body, version?}) read and write one, `/history` its earlier versions, and
   *  `POST /v1/configs/import` ({configs: {name: body}}) writes an export back. */
  private async configsApi(request: Request, parts: string[], url: URL): Promise<Response> {
    const name = parts[1];
    if (request.method === "GET" && !name) {
      return json(url.searchParams.get("export") ? { configs: this.configs.export() } : { configs: this.configs.list() });
    }
    if (request.method === "POST" && name === "import" && parts.length === 2) {
      const body: any = await request.json().catch(() => ({}));
      const changed = this.configs.import(body.configs, "app");
      for (const file of changed) this.configChanged(file);
      return json({ changed: changed.map(({ body: _, ...rest }) => rest) });
    }
    if (request.method === "GET" && name && parts.length === 2) {
      const file = this.configs.get(name);
      return file ? json({ ...file, status: this.configs.status(name) }) : json({ error: `no config named ${name}` }, 404);
    }
    if (request.method === "GET" && name && parts[2] === "history") return json({ history: this.configs.history(name) });
    if (request.method === "GET" && name && parts[2] === "status") return json(this.configs.status(name));
    if (request.method === "DELETE" && name && parts.length === 2) return json({ deleted: this.configs.delete(name) });
    if (request.method === "PUT" && name && parts.length === 2) {
      const body: any = await request.json().catch(() => ({}));
      const before = this.configs.get(name)?.version;
      try {
        const file = this.configs.put(name, body.body, "app", typeof body.version === "number" ? body.version : undefined);
        if (file.version !== before) this.configChanged(file);
        return json(file);
      } catch (e) {
        if (e instanceof Conflict) return json({ error: e.message, current: this.configs.get(name) }, 409);
        throw e;
      }
    }
    return json({ error: "not found" }, 404);
  }

  private feed(request: Request, url: URL): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "the stream of changes is served by the Worker" }, 400);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [FEED]);
    const since = Number(url.searchParams.get("since") ?? -1);
    const missed = this.events.since(Number.isFinite(since) ? since : -1, url.searchParams.get("boot") ?? "");
    pair[1].send(JSON.stringify({ h: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } }));
    const replay = missed ?? [this.events.reset()];
    for (let i = 0; i < replay.length; ) {
      let text = "";
      while (i < replay.length && text.length < 256 * 1024) text += replay[i++];
      pair[1].send(JSON.stringify({ e: text }));
    }
    this.trace("feed_open", { feeds: this.ctx.getWebSockets(FEED).length, since, missed: missed?.length ?? null });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** A request every connected machine gets (a device's push token, its presence); the main machine's answer is the
   *  answer, the others get 10 s. */
  private async everywhere(main: WebSocket, request: Request, url: URL, copied: () => Response): Promise<Response> {
    const sent = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
    const path = url.pathname + url.search;
    const type = request.headers.get("Content-Type");
    const mainName = this.ctx.getTags(main)[0];
    const others = [...new Set(this.runners().map((ws) => this.ctx.getTags(ws)[0]))]
      .filter((name) => name !== mainName).map((name) => this.live(name)).filter((ws): ws is WebSocket => !!ws);
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000));
    const [answer] = await Promise.all([
      this.carry(main, request.method, path, type, sent, copied),
      ...others.map((ws) => Promise.race([this.carry(ws, request.method, path, type, sent, copied).then((r) => r.body?.cancel()), late])),
    ]);
    return answer;
  }

  /** Every connected machine's `/v1/notifications/state`, as one: the ids put together, the unread counts added. */
  private async notificationState(url: URL, copied: () => Response): Promise<Response> {
    const sockets = [...new Set(this.runners().map((ws) => this.ctx.getTags(ws)[0]))].map((name) => this.live(name)).filter((ws): ws is WebSocket => !!ws);
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
    const answers = await Promise.all(sockets.map((ws) => Promise.race([
      this.carry(ws, "GET", url.pathname + url.search, null, new Uint8Array(), copied).then(async (r) => (r.ok ? ((await r.json()) as Record<string, any>) : null)).catch(() => null),
      late,
    ])));
    const merged: Record<string, any> = {};
    for (const answer of answers) {
      if (!answer) continue;
      for (const [key, value] of Object.entries(answer)) {
        if (Array.isArray(value)) merged[key] = [...new Set([...(merged[key] ?? []), ...value])];
        else if (typeof value === "number") merged[key] = (merged[key] ?? 0) + value;
        else if (!(key in merged)) merged[key] = value;
      }
    }
    return json(merged);
  }

  /** Each online runner, named: the machines that stay on (their hello said `always_on`) first, and among either kind
   *  the one with the most conversations first. A CodeLab container also says `always_on` but holds a few
   *  conversations and is suspended at times; the first bug report after 2026-12-03 landed on it. */
  private liveRunners(): [string, WebSocket][] {
    // The mirror lists the machines by how many conversations each has.
    const names = [...new Set([...this.mirror.machines(), ...this.runners().map((ws) => this.ctx.getTags(ws)[0])])];
    const live = names.map((name) => [name, this.live(name)] as [string, WebSocket | undefined]).filter((e): e is [string, WebSocket] => !!e[1]);
    return keepersFirst(live, ([, ws]) => Boolean((ws.deserializeAttachment() as RunnerState | null)?.always_on));
  }

  /** Every online runner's JSON answer to one request, in `liveRunners` order; one that fails or takes over 8 s is
   *  left out. */
  private async askAll(method: string, path: string, sent = new Uint8Array(), type: string | null = null): Promise<[string, any][]> {
    const offline = () => json({ error: say("机器离线", "machine offline") }, 503);
    const late = () => new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
    const answers = await Promise.all(this.liveRunners().map(([name, ws]) => Promise.race([
      this.carry(ws, method, path, type, sent, offline)
        .then(async (r) => (r.ok ? [name, await r.json()] as [string, any] : (await r.body?.cancel(), null))).catch(() => null),
      late(),
    ])));
    return answers.filter((a): a is [string, any] => !!a);
  }

  /** `POST /v1/telemetry` is stored here; the reads add every online machine's own events (src/telemetry.ts). */
  private async telemetryApi(request: Request, parts: string[], url: URL): Promise<Response> {
    if (request.method === "POST" && parts.length === 1) {
      return json({ stored: this.telemetry.add(await request.json().catch(() => ({}))) });
    }
    if (request.method === "GET" && parts.length === 1) {
      const answers = await this.askAll("GET", url.pathname + url.search);
      return json({ events: mergeEvents(this.telemetry.query(url.searchParams), answers.map(([m, a]) => [m, a.events ?? []]), limitOf(url.searchParams)) });
    }
    if (request.method === "GET" && parts.length === 2 && parts[1] === "summary") {
      const hours = Number(url.searchParams.get("hours")) || 24;
      const answers = await this.askAll("GET", `/v1/telemetry/summary?hours=${hours}`);
      return json({ hours, kinds: mergeSummaries(this.telemetry.summary(hours), answers.map(([m, a]) => [m, a.kinds ?? []])) });
    }
    return json({ error: "not found" }, 404);
  }

  /** Settings > Usage: ask every online runner, merge accounts (healthy OAuth over setup-token 429, keep asleep
   *  machines' last valid snapshot), and cache briefly so multiple devices share one read (src/usage.ts). */
  private async usageApi(copied: () => Response): Promise<Response> {
    const now = Date.now();
    if (this.usageCache && now - this.usageCache.at < USAGE_CACHE_MS) {
      return json(this.usageCache.payload);
    }
    if (this.usageInFlight) {
      return (await this.usageInFlight).clone();
    }
    const work = (async () => {
      const answers = await this.askAll("GET", "/v1/usage");
      const prev = this.appState.usageCache();
      const at = Date.now();
      const { payload, stored } = mergeUsage(answers, prev, at);
      if (!answers.length && !payload.accounts.length) return copied();
      this.appState.setUsageCache(stored);
      this.usageCache = { at, payload };
      return json(payload);
    })();
    this.usageInFlight = work;
    try {
      return (await work).clone();
    } finally {
      if (this.usageInFlight === work) this.usageInFlight = undefined;
    }
  }

  /** The Tools page: every machine's plugin numbers put together (src/plugins.ts). A check runs on the machine that
   *  stays on; a switch is flipped on every machine. */
  private async pluginsApi(request: Request, parts: string[], url: URL): Promise<Response> {
    const path = url.pathname + url.search;
    const none = () => json({ error: say("机器离线", "machine offline") }, 503);
    if (request.method === "GET" && parts.length === 2 && parts[1] === "overview") {
      return json({ plugins: mergeOverview((await this.askAll("GET", path)).map(([m, a]) => [m, a.plugins ?? []])) });
    }
    if (request.method === "GET" && parts.length === 3 && parts[2] === "icon") {
      let response: Response | undefined;
      for (const [, ws] of this.liveRunners()) {
        if (response) await response.body?.cancel();
        response = await this.carry(ws, "GET", path, null, new Uint8Array(), none);
        if (response.ok) return response;
      }
      return response ?? none();
    }
    if (request.method === "GET" && parts.length === 2) {
      const merged = mergeDetail(await this.askAll("GET", path));
      return merged ? json(merged) : json({ error: "not found" }, 404);
    }
    if (request.method === "POST" && parts.length === 3 && parts[2] === "check") {
      const keeper = this.liveRunners()[0];
      return keeper ? this.carry(keeper[1], "POST", path, request.headers.get("Content-Type"), new Uint8Array(await request.arrayBuffer()), none) : none();
    }
    if (request.method === "POST" && parts.length === 2) {
      const answers = await this.askAll("POST", path, new Uint8Array(await request.arrayBuffer()), request.headers.get("Content-Type"));
      const [row] = mergeOverview(answers.map(([m, a]) => [m, a.plugin ? [a.plugin] : []]));
      return row ? json({ plugin: row }) : none();
    }
    return json({ error: "not found" }, 404);
  }

  /** A bug report from the app: what this object saw in the same seconds is added, and a machine that stays on saves
   *  it all in its runner's reports folder (no longer the main machine: 2026-12-03); the board posts it in `app-bugs`
   *  to bug-watch with the path as `machine:path`. */
  private async report(request: Request, url: URL, copied: () => Response): Promise<Response> {
    const keeper = this.liveRunners()[0];
    if (!keeper) return copied();
    const [machine, socket] = keeper;
    const body: any = JSON.parse(new TextDecoder().decode(new Uint8Array(await request.arrayBuffer())) || "{}");
    const t = Number(body.t) || Date.now() / 1000;
    const device = String(body.device ?? "app").replace(/[^a-z0-9-]/gi, "").slice(0, 20) || "app";
    // Hong Kong time, as the reports are read.
    const stamp = new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    body.id = `${stamp}-${device}`;
    body.hub = {
      now: Date.now() / 1000,
      machines: [...new Set(this.runners().map((ws) => this.ctx.getTags(ws)[0]))],
      feeds: this.ctx.getWebSockets(FEED).length,
      tunnels: this.tunnels.size,
      events: this.recent.filter((e) => (e.t as number) >= t - 20 && (e.t as number) <= t + 3),
    };
    const response = await this.carry(socket, "POST", url.pathname, "application/json", new TextEncoder().encode(JSON.stringify(body)), copied);
    if (!response.ok) return response;
    const saved: any = await response.json();
    const note = String(body.note ?? "").trim();
    const ctx = body.context ?? {};
    const lines = [
      note ? note.split("\n").map((l: string) => `> ${l}`).join("\n") : "> (no note)",
      "",
      `${device}, build ${body.build}${ctx.chat ? `, chat ${ctx.chat}` : ""}`,
      `Report: ${machine}:${saved.path}/ (read timeline.txt first, then screenshot.jpg; report.json has everything)`,
    ];
    // Addressed to bug-watch so a report wakes it at once (a channel wait alone missed #43–#45).
    this.board.post("agentix", "app-bugs", `App bug: ${note.split("\n")[0].slice(0, 40) || say("没有备注", "no note")}`, lines.join("\n"), ["bug-watch"]);
    return json(saved);
  }

  /** A file an agent linked (`/v1/file?path=`, `/v1/fs/<path>`, `/v1/archive?path=`) is on the machine the agent
   *  runs on. The app names it (`?machine=`, from the conversation's `X-Agentix-Machine` or a `machine:/path` link)
   *  when it knows; that machine is asked first, then the main one, then each other online one, and the first that
   *  has it answers (`X-Agentix-Machine`). When all runners are offline or answer 404/503/5xx, `~/artifacts/` (and
   *  legacy `~/durable/`) paths fall back directly to the STATE R2 bucket so artifacts stay readable offline. */
  private async file(main: WebSocket | undefined, request: Request, url: URL, copied: () => Response): Promise<Response> {
    const named = url.searchParams.get("machine");
    url.searchParams.delete("machine");
    const range = request.headers.get("Range");
    const first = named ? this.live(named) : undefined;
    const sockets = [...(first ? [first] : []), ...(main ? [main] : []), ...this.runners().filter((ws) => ws !== main)];
    const seen = new Set<string>();
    let response: Response | undefined;
    for (const socket of sockets) {
      const machine = this.ctx.getTags(socket)[0];
      if (seen.has(machine)) continue;
      seen.add(machine);
      if (response) await response.body?.cancel();
      response = await this.carry(socket, "GET", url.pathname + url.search, null, new Uint8Array(), copied, range);
      if (response.status !== 404 && response.status !== 503 && response.status < 500) {
        const answer = withMachine(response, machine);
        if (url.pathname.startsWith("/v1/fs/") && answer.status >= 200 && answer.status < 300) {
          const headers = new Headers(answer.headers);
          hardenFileHeaders(headers, { htmlScripts: false, attachHtml: true, attachSvg: true });
          return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
        }
        return answer;
      }
    }
    if (this.env.STATE) {
      const fallback = await this.fileFromR2(url, range);
      if (fallback) {
        if (response) await response.body?.cancel();
        return fallback;
      }
    }
    return response ?? copied();
  }

  /** Offline R2 fallback for `/v1/fs/<~/artifacts/...>` and `/v1/file?path=<~/artifacts/...>` (plus legacy `~/durable/...`). */
  private async fileFromR2(url: URL, rangeHdr: string | null): Promise<Response | null> {
    const bucket = this.env.STATE;
    if (!bucket) return null;
    if (url.pathname.startsWith("/v1/fs/")) {
      let decoded: string;
      try { decoded = decodeURIComponent(url.pathname.slice("/v1/fs".length)); } catch { return null; }
      const keys = artifactKeys(decoded);
      if (!keys.length) return null;
      const rangeOpt = this.parseR2Range(rangeHdr);
      let obj: R2ObjectBody | null = null;
      for (const key of keys) {
        obj = await bucket.get(key, rangeOpt ? { range: rangeOpt } : undefined);
        if (obj) break;
      }
      if (!obj) return null;
      const type = obj.httpMetadata?.contentType || obj.customMetadata?.contentType || mimeOf(decoded);
      const headers = new Headers({
        "Content-Type": type,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Agentix-Source": "r2",
      });
      hardenFileHeaders(headers, { htmlScripts: false, attachHtml: true, attachSvg: true });
      if (rangeOpt && obj.range) {
        const r: any = obj.range;
        const start = typeof r.offset === "number" ? r.offset : Math.max(0, obj.size - (r.suffix ?? 0));
        const len = typeof r.length === "number" ? r.length : (obj.size - start);
        headers.set("Content-Range", `bytes ${start}-${Math.max(start, start + len - 1)}/${obj.size}`);
        headers.set("Content-Length", String(len));
        return new Response(obj.body, { status: 206, headers });
      }
      headers.set("Content-Length", String(obj.size));
      return new Response(obj.body, { status: 200, headers });
    }
    if (url.pathname === "/v1/file") {
      let raw = (url.searchParams.get("path") ?? "").trim();
      if (raw.toLowerCase().startsWith("file://")) {
        try { raw = decodeURIComponent(new URL(raw).pathname); } catch { return null; }
      }
      if (!raw) return null;
      const keys = artifactKeys(raw);
      if (keys.length) {
        let obj: R2ObjectBody | null = null;
        for (const key of keys) {
          obj = await bucket.get(key);
          if (obj) break;
        }
        if (obj) {
          const maxBytes = 2 * 1024 * 1024;
          const off = Math.max(0, Number(url.searchParams.get("offset") || 0) || 0);
          const limParam = Number(url.searchParams.get("limit") || 0);
          const lim = limParam > 0 ? Math.max(4096, Math.min(limParam, 4 * 1024 * 1024)) : maxBytes;
          const tail = ["1", "true", "yes"].includes((url.searchParams.get("tail") ?? "").toLowerCase());
          const all = new Uint8Array(await obj.arrayBuffer());
          const size = all.byteLength;
          const modified = (obj.uploaded ? obj.uploaded.toISOString() : new Date().toISOString()).replace(/\.\d{3}Z$/, "Z");
          const mime = obj.httpMetadata?.contentType || obj.customMetadata?.contentType || mimeOf(raw);
          const name = raw.split("/").pop() ?? raw;
          let isBin = false;
          for (let i = 0; i < Math.min(8192, size); i++) {
            if (all[i] === 0) { isBin = true; break; }
          }
          if (isBin) {
            return json({
              path: raw, name, size, modified, mime, is_dir: false, binary: true,
              truncated: false, text: "", offset: 0, next_offset: 0, has_prev: false, has_more: false, source: "r2",
            });
          }
          let start = tail ? Math.max(0, size - lim) : Math.min(off, size);
          let end = Math.min(size, start + lim);
          let slice = all.subarray(start, end);
          if (start > 0) {
            const nl = slice.indexOf(10);
            if (nl >= 0 && nl < slice.length - 1) { slice = slice.subarray(nl + 1); start += nl + 1; }
          }
          if (start + slice.length < size) {
            const lastNl = slice.lastIndexOf(10);
            if (lastNl > 0) slice = slice.subarray(0, lastNl + 1);
          }
          const nextOffset = Math.min(size, start + slice.length);
          let lineStart = 1;
          for (let i = 0; i < start; i++) if (all[i] === 10) lineStart++;
          return json({
            path: raw, name, size, modified, mime, is_dir: false, binary: false,
            truncated: start > 0 || nextOffset < size,
            text: new TextDecoder().decode(slice),
            offset: start, next_offset: nextOffset, has_prev: start > 0, has_more: nextOffset < size,
            line_start: lineStart, source: "r2",
          });
        }
      }
      // Directory listing fallback from R2 artifacts/ (and legacy durable/) prefixes.
      const prefixes = artifactDirPrefixes(raw);
      if (!prefixes.length) return null;
      const cleanRaw = raw.replace(/\/+$/, "");
      const dirsByName = new Map<string, { name: string; path: string; is_dir: boolean; size: number; modified: string; mime: string }>();
      const filesByName = new Map<string, { name: string; path: string; is_dir: boolean; size: number; modified: string; mime: string }>();
      let truncated = false;
      for (const prefix of prefixes) {
        const page = await bucket.list({ prefix, delimiter: "/", limit: 500, include: ["customMetadata", "httpMetadata"] } as R2ListOptions);
        if (page.truncated) truncated = true;
        for (const p of page.delimitedPrefixes ?? []) {
          const sub = p.slice(prefix.length).replace(/\/$/, "");
          if (sub && !dirsByName.has(sub)) {
            dirsByName.set(sub, {
              name: sub, path: `${cleanRaw}/${sub}`, is_dir: true, size: 0, modified: "", mime: "inode/directory",
            });
          }
        }
        for (const o of page.objects) {
          const rel = o.key.slice(prefix.length);
          if (!rel || rel.includes("/") || rel.endsWith(".metadata.json") || filesByName.has(rel)) continue;
          filesByName.set(rel, {
            name: rel,
            path: `${cleanRaw}/${rel}`,
            is_dir: false,
            size: o.size,
            modified: (o.uploaded ? o.uploaded.toISOString() : "").replace(/\.\d{3}Z$/, "Z"),
            mime: o.httpMetadata?.contentType || o.customMetadata?.contentType || mimeOf(rel),
          });
        }
      }
      const dirs = [...dirsByName.values()];
      const files = [...filesByName.values()];
      if (!dirs.length && !files.length) return null;
      dirs.sort((a, b) => a.name.localeCompare(b.name));
      files.sort((a, b) => a.name.localeCompare(b.name));
      return json({
        path: cleanRaw,
        name: cleanRaw.split("/").pop() || "artifacts",
        size: 0, modified: "", mime: "inode/directory",
        is_dir: true, binary: false, truncated: false, text: "",
        entries: [...dirs, ...files], entries_truncated: truncated, source: "r2",
      });
    }
    return null;
  }

  private parseR2Range(hdr: string | null): R2Range | undefined {
    if (!hdr || !hdr.startsWith("bytes=")) return undefined;
    const spec = hdr.slice(6).split(",")[0].trim();
    const dash = spec.indexOf("-");
    if (dash < 0) return undefined;
    const s = spec.slice(0, dash).trim();
    const e = spec.slice(dash + 1).trim();
    if (!s && e) {
      const suffix = Number(e);
      return Number.isFinite(suffix) && suffix > 0 ? { suffix } : undefined;
    }
    const start = Number(s);
    if (!Number.isFinite(start) || start < 0) return undefined;
    if (!e) return { offset: start };
    const end = Number(e);
    if (!Number.isFinite(end) || end < start) return undefined;
    return { offset: start, length: end - start + 1 };
  }

  /** Overview artifacts and controlled brain files: forwards to the owning runner when online, records approvals in
   *  Hub DO, and falls back directly to R2 artifacts/<key>/ (or legacy durable/<key>/) when the owning machine is offline or returns 404/503. */
  private async sessionArtifacts(request: Request, id: string, parts: string[], url: URL, copied: () => Response): Promise<Response> {
    // POST /v1/sessions/<id>/artifacts/<rel...>/feedback
    if (request.method === "POST" && parts[2] === "artifacts" && parts.length >= 5 && parts[parts.length - 1] === "feedback") {
      const rawBody = await request.arrayBuffer();
      let action = "";
      try { action = String((JSON.parse(new TextDecoder().decode(rawBody) || "{}") as any).action ?? "").trim().toLowerCase(); } catch { /* runner validates */ }
      const response = await this.one(new Request(request.url, { method: request.method, headers: request.headers, body: rawBody }), id, url, copied);
      if (response.ok && action === "proceed") {
        const text = await response.text();
        try {
          const res: any = JSON.parse(text);
          if (res?.ok) {
            const relPath = typeof res?.artifact?.relPath === "string" ? res.artifact.relPath : parts.slice(3, -1).join("/");
            this.artifacts.approve(id, relPath, Number(res?.artifact?.approvedAt) || undefined, Number(res?.artifact?.mtime) || 0);
          }
        } catch { /* pass through as-is */ }
        return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      return response;
    }

    if (request.method !== "GET") return this.one(request, id, url, copied);

    const owner = this.board.machineOf(id) ?? this.found.get(id) ?? this.mirror.owner(id);
    const ownerOffline = Boolean(owner && !this.live(owner));
    const keys = this.artifactKeysFor(id);

    // GET /v1/sessions/<id>/artifacts
    if (parts[2] === "artifacts" && parts.length === 3) {
      if (!ownerOffline) {
        const response = await this.one(request, id, url, copied);
        if (response.ok) {
          const data: any = await response.json().catch(() => null);
          if (data && Array.isArray(data.artifacts)) {
            if (!data.artifacts.length && this.env.STATE) {
              const r2Arts = await this.artifacts.listArtifacts(id, keys, this.mirror.sessionItems(id));
              if (r2Arts.length) {
                return json({ boot: this.events.boot(), seq: this.events.head(), session: id, artifacts: r2Arts });
              }
            }
            this.artifacts.mergeApprovals(id, data.artifacts);
            const artMachine = response.headers.get("X-Agentix-Machine");
            if (artMachine) {
              for (const art of data.artifacts) {
                if (art && typeof art === "object" && art.path && !art.machine) art.machine = artMachine;
              }
            }
            return new Response(JSON.stringify(data), { status: response.status, statusText: response.statusText, headers: response.headers });
          }
          return new Response(JSON.stringify(data ?? {}), { status: response.status, statusText: response.statusText, headers: response.headers });
        }
        if (response.status !== 404 && response.status !== 503 && response.status < 500) return response;
        await response.body?.cancel();
      }
      if (!this.env.STATE) return copied();
      return this.artifacts.listResponse(id, keys, this.events.boot(), this.events.head(), this.mirror.sessionItems(id));
    }

    // GET /v1/sessions/<id>/artifacts/<rel...>
    if (parts[2] === "artifacts" && parts.length >= 4) {
      const relParts = parts.slice(3);
      if (!ownerOffline) {
        const response = await this.one(request, id, url, copied);
        if (response.ok) {
          const data: any = await response.json().catch(() => null);
          if (data?.artifact) this.artifacts.mergeApproval(id, data.artifact);
          return new Response(JSON.stringify(data ?? {}), { status: response.status, statusText: response.statusText, headers: response.headers });
        }
        if (response.status !== 404 && response.status !== 503 && response.status < 500) return response;
        await response.body?.cancel();
      }
      if (!this.env.STATE) return copied();
      return this.artifacts.detailResponse(id, keys, relParts);
    }

    // GET /v1/sessions/<id>/brain/<rel...>
    if (parts[2] === "brain" && parts.length >= 4) {
      const relParts = parts.slice(3);
      if (!ownerOffline) {
        const response = await this.one(request, id, url, copied);
        if (response.status !== 404 && response.status !== 503 && response.status < 500) {
          if (response.status >= 200 && response.status < 300) {
            const headers = new Headers(response.headers);
            hardenFileHeaders(headers, { htmlScripts: true, attachHtml: false, attachSvg: true });
            return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
          }
          return response;
        }
        await response.body?.cancel();
      }
      if (!this.env.STATE) return copied();
      return this.artifacts.fileResponse(id, keys, relParts, request.headers.get("If-None-Match"));
    }

    return this.one(request, id, url, copied);
  }

  /** Which machine answered for a conversation last time: a new one is not on the board or copied here yet. */
  private found = new Map<string, string>();
  /** In-flight user-message recycles keyed by old session_id so concurrent messages wait and follow to newSid. */
  private userRecycleInFlight = new Map<string, Promise<{ newSid: string; agent: string } | null>>();

  /** Formats a user/peer-facing 409 error when a manual recycle is blocked by active work or local tasks. */
  private busyRecycleMessage(agent: string, working: boolean): string {
    return working
      ? say(
        "该 Agent 正在执行当前回合，请先停止或等待完成后再回收上下文",
        `${agent} is in a turn; stop it or wait for it to finish before recycling`,
      )
      : say(
        "该 Agent 有正在运行的后台任务、子代理或未回复提问，暂不能回收上下文",
        `${agent} has running background tasks, subagents, or a pending question`,
      );
  }

  /** Executes a planned session recycle atomically against the owning runner via `POST /v1/sessions(recycle_from)`.
   *  Shared by automatic cold-interval user recycles, manual `/recycle` slash commands, `POST /v1/sessions/<id>/recycle`,
   *  and MCP `update(agent, recycle=true)`. */
  private async executeSessionRecycle(
    plan: UserRecyclePlan,
    opts: { attachments?: unknown; device?: string; userText?: string; copied: () => Response },
  ): Promise<
    | { kind: "ok"; newSid: string; agent: string; session: any; item?: any }
    | { kind: "busy"; working: boolean; held: boolean }
    | { kind: "response"; response: Response }
  > {
    const recycleSock = this.live(plan.machine);
    if (!recycleSock) {
      return {
        kind: "response",
        response: json({ error: say("机器离线，暂无法回收上下文", `machine ${plan.machine} is offline`) }, 503),
      };
    }
    let resolveRecycle!: (res: { newSid: string; agent: string } | null) => void;
    const pendingPromise = new Promise<{ newSid: string; agent: string } | null>((resolve) => {
      resolveRecycle = resolve;
    });
    let settledResult: { newSid: string; agent: string } | null = null;
    let reservedChat: ReservedUserChat | null = null;
    this.userRecycleInFlight.set(plan.oldSid, pendingPromise);
    this.board.beginUserRecycle(plan.agent);
    try {
      if (!plan.by && opts.userText && this.board.machineSupportsMessageId(plan.machine)) {
        reservedChat = this.board.reserveUserChat(plan.oldSid, opts.userText);
      }
      const createBody: Record<string, unknown> = {
        text: plan.wrappedText,
        cwd: plan.cwd,
        engine: plan.postEngine,
        agent: plan.agent,
        recycle_from: plan.oldSid,
      };
      if (plan.model) createBody.model = plan.model;
      if (plan.displayName) createBody.title = plan.displayName;
      if (plan.repo) createBody.repo = plan.repo;
      if (plan.by) createBody.by = plan.by;
      if (opts.attachments) createBody.attachments = opts.attachments;
      if (opts.device) createBody.device = opts.device;
      if (reservedChat) createBody.message_id = reservedChat.ref;
      const recResp = await this.carry(
        recycleSock,
        "POST",
        "/v1/sessions",
        "application/json",
        new TextEncoder().encode(JSON.stringify(createBody)),
        opts.copied,
      );
      if (recResp.status === 409) {
        const errBody: any = await recResp.json().catch(() => null);
        if (errBody?.error === "recycle_busy") {
          if (errBody.held && !errBody.working) this.board.markLocalBusy(plan.agent, true);
          return { kind: "busy", working: Boolean(errBody.working), held: Boolean(errBody.held) };
        }
        return { kind: "response", response: json(errBody ?? { error: "conflict" }, 409) };
      }
      if (recResp.ok) {
        const made: any = await recResp.json().catch(() => null);
        const newSid = typeof made?.session?.id === "string" ? made.session.id : "";
        if (newSid && newSid !== plan.oldSid) {
          const updated = this.board.commitUserRecycle(plan.agent, plan.oldSid, newSid, plan.summary, plan.turnSource);
          this.board.commitUserChat(reservedChat);
          reservedChat = null;
          this.found.set(newSid, plan.machine);
          if (updated && made.session && typeof made.session === "object") {
            made.session.pin = updated.pin ?? "none";
            made.session.pin_order = Number(updated.pin_order) || 0;
            made.session.pin_folded = Boolean(updated.pin_folded);
            if (updated.display_name && !made.session.title) made.session.title = updated.display_name;
            try {
              const look = JSON.parse(String(updated.look || "{}"));
              if (look.color) made.session.color = look.color;
              if (look.shape) made.session.shape = look.shape;
            } catch { /* ignore malformed look */ }
          }
          settledResult = { newSid, agent: plan.agent };
          this.broadcastEvent({ type: "list" });
          return {
            kind: "ok",
            newSid,
            agent: plan.agent,
            session: made.session,
            ...(made.item ? { item: made.item } : {}),
          };
        }
        return { kind: "response", response: json(made ?? { ok: true }, recResp.status) };
      }
      return { kind: "response", response: recResp };
    } finally {
      if (reservedChat) this.board.rollbackUserChat(reservedChat);
      this.userRecycleInFlight.delete(plan.oldSid);
      this.board.endUserRecycle(plan.agent);
      resolveRecycle(settledResult);
    }
  }

  /** Fetches a single retired predecessor session page via `this.one()` (online runner or offline Mirror).
   *  Uses an isolated offline fallback so a missing predecessor NEVER falls back to the parent session's Mirror page. */
  private async fetchLineagePage(
    prevSid: string,
    baseUrl: URL,
    limit: number,
    before: string | null,
  ): Promise<Row | null> {
    const subUrl = new URL(baseUrl.toString());
    subUrl.pathname = `/v1/sessions/${encodeURIComponent(prevSid)}`;
    subUrl.search = "";
    // Never pass limit=1 to a predecessor: runner/mirror treat limit=1 as a raw 1-item tail probe instead of visible turns.
    subUrl.searchParams.set("limit", String(Math.max(2, limit)));
    if (before) subUrl.searchParams.set("before", before);
    const subReq = new Request(subUrl.toString(), { method: "GET" });
    const offline = () => json({ error: say("机器离线", "machine offline") }, 503);
    const res = await this.one(subReq, prevSid, subUrl, offline);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const page: any = await res.json().catch(() => null);
    return page?.session ? page : null;
  }

  /** Walks retired predecessor sessions backward from `startIdx`, namespacing item IDs (`sh~<prevSid>~<origId>`)
   *  and mapping `ord` into strictly-ordered negative bands so transcripts remain continuous across recycles.
   *  Deleted or unmirrored offline predecessors are skipped cleanly so a missing generation never breaks loading. */
  private async walkRetiredLineage(
    sid: string,
    lineage: { session: string; machine: string; at: number }[],
    startIdx: number,
    firstBefore: string | null,
    budget: number,
    baseUrl: URL,
  ): Promise<{ items: Row[]; hasOlder: boolean; baseSession: Row | null }> {
    let remaining = Math.max(1, budget);
    let stitched: Row[] = [];
    let hasOlder = false;
    let baseSession: Row | null = null;
    let nonEmptyHops = 0;
    let attempts = 0;

    for (let idx = startIdx; idx < lineage.length; idx += 1) {
      if (nonEmptyHops >= MAX_LINEAGE_HOPS || attempts >= MAX_LINEAGE_ATTEMPTS) {
        if (stitched.length > 0) hasOlder = true;
        break;
      }
      attempts += 1;
      const prev = lineage[idx];
      const before = idx === startIdx ? firstBefore : null;
      const prevPage = await this.fetchLineagePage(prev.session, baseUrl, remaining, before);
      if (!prevPage?.session) continue;
      if (!baseSession) baseSession = prevPage.session;
      const rawItems: Row[] = Array.isArray(prevPage.session.items) ? prevPage.session.items : [];
      const depth = idx + 1;
      const mapped: Row[] = [];
      let visibleAdded = 0;
      for (const it of rawItems) {
        if (!it || it.live === true) continue;
        const m = mapHistoryItem(it, prev.session, depth);
        mapped.push(m);
        if (isVisiblePageItem(m)) visibleAdded += 1;
      }
      if (mapped.length > 0) {
        // When stitching the tail end of a retired predecessor (`!before`), append a unified
        // `recycled` / `moved` boundary event strictly between `prev`'s items and the next generation.
        if (!before) {
          const bEv = this.board.retiredBoundaryEvent(sid, prev.session, prev.at);
          mapped.push({
            id: `${HIST_ITEM_PREFIX}${prev.session}~${HIST_BOUNDARY_ORIG_ID}`,
            ord: -depth * HIST_ORD_STRIDE + HIST_BOUNDARY_ORD_OFFSET,
            kind: "event",
            event: bEv.event,
            ts: bEv.ts,
            text: bEv.text,
            meta: bEv.meta,
          });
        }
        stitched = [...mapped, ...stitched];
        nonEmptyHops += 1;
      }
      remaining -= visibleAdded;
      if (prevPage.has_older) {
        if (stitched.length > 0) hasOlder = true;
        break;
      }
      if (remaining <= 0) {
        if (idx + 1 < lineage.length && stitched.length > 0) hasOlder = true;
        break;
      }
    }
    return { items: stitched, hasOlder, baseSession };
  }

  /** Serves `GET /v1/sessions/<sid>` with seamless cross-recycle transcript stitching and scroll-up pagination. */
  private async sessionDetail(request: Request, sid: string, url: URL, copied: () => Response): Promise<Response> {
    const rawLimit = url.searchParams.get("limit");
    const parsedLimit = rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : null;
    const limit = parsedLimit !== null && Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : null;
    const before = (url.searchParams.get("before") ?? "").trim();

    if (before) {
      const parsedBefore = parseHistoryItemId(before);
      if (parsedBefore) {
        const lineage = this.board.retiredLineage(sid);
        const startIdx = lineage.findIndex((r) => r.session === parsedBefore.prevSid);
        if (startIdx < 0) return json({ error: "not found" }, 404);
        const budget = limit !== null && limit > 0 ? limit : DEFAULT_STITCH_LIMIT;
        const origBefore = parsedBefore.origId === HIST_BOUNDARY_ORIG_ID ? null : parsedBefore.origId;
        const { items, hasOlder, baseSession } = await this.walkRetiredLineage(
          sid, lineage, startIdx, origBefore, budget, url,
        );
        const shell: Row = baseSession
          ? { ...baseSession, id: sid, items }
          : { id: sid, title: "", working: false, waiting_on_you: false, updated: 0, preview: "", items: [] };
        return json({
          boot: "hub",
          seq: 0,
          has_older: items.length > 0 ? hasOlder : false,
          oldest_id: items.length > 0 ? String(items[0].id) : null,
          session: shell,
        });
      }
    }

    const response = await this.one(request, sid, url, copied);
    if (!response.ok) return response;

    const machineHdr = response.headers.get("X-Agentix-Machine");
    const needsOfflineArtifacts = !machineHdr && Boolean(this.env.STATE);
    const lineage = limit === 1 ? [] : this.board.retiredLineage(sid);

    if (!needsOfflineArtifacts && lineage.length === 0) return response;

    const page: any = await response.json().catch(() => null);
    if (!page?.session) return json(page ?? {}, response.status);

    if (needsOfflineArtifacts) {
      const arts = await this.artifacts.listArtifacts(sid, this.artifactKeysFor(sid));
      if (arts.length) page.session.artifacts = arts;
    }

    if (lineage.length > 0 && !page.has_older && (limit === null || limit > 1)) {
      const curItems: Row[] = Array.isArray(page.session.items) ? page.session.items : [];
      let curVisible = 0;
      for (const it of curItems) {
        if (it && isVisiblePageItem(it)) curVisible += 1;
      }
      const target = limit !== null ? limit : DEFAULT_STITCH_LIMIT;
      const remaining = target - curVisible;
      if (remaining <= 0) {
        if (curItems.length > 0) {
          page.has_older = true;
          if (!page.oldest_id) page.oldest_id = String(curItems[0].id);
        }
      } else {
        const { items: prefix, hasOlder } = await this.walkRetiredLineage(
          sid, lineage, 0, null, remaining, url,
        );
        if (prefix.length > 0) {
          const combined = [...prefix, ...curItems];
          page.session.items = combined;
          page.has_older = hasOlder;
          page.oldest_id = String(combined[0].id);
        }
      }
    }

    const headers = new Headers(response.headers);
    headers.set("Content-Type", "application/json");
    headers.delete("Content-Length");
    return new Response(JSON.stringify(page), { status: response.status, statusText: response.statusText, headers });
  }

  /** Serves `GET /v1/sessions/<sid>/items/sh~<prevSid>~<origId>` by validating lineage membership and proxying to `<prevSid>`. */
  private async historySessionItem(
    sid: string,
    prevSid: string,
    origId: string,
    baseUrl: URL,
  ): Promise<Response> {
    if (origId === HIST_BOUNDARY_ORIG_ID) return json({ error: "not found" }, 404);
    const lineage = this.board.retiredLineage(sid);
    const idx = lineage.findIndex((r) => r.session === prevSid);
    if (idx < 0) return json({ error: "not found" }, 404);
    const subUrl = new URL(baseUrl.toString());
    subUrl.pathname = `/v1/sessions/${encodeURIComponent(prevSid)}/items/${encodeURIComponent(origId)}`;
    subUrl.search = "";
    const subReq = new Request(subUrl.toString(), { method: "GET" });
    const offline = () => json({ error: say("机器离线", "machine offline") }, 503);
    const res = await this.one(subReq, prevSid, subUrl, offline);
    if (!res.ok) return res;
    const data: any = await res.json().catch(() => null);
    if (!data?.item) return json(data ?? {}, res.status);
    const mapped = mapHistoryItem(data.item, prevSid, idx + 1);
    const headers = new Headers(res.headers);
    headers.set("Content-Type", "application/json");
    headers.delete("Content-Length");
    return new Response(JSON.stringify({ ...data, item: mapped }), { status: res.status, statusText: res.statusText, headers });
  }

  /** A request about one conversation, to the machine that has it. The board, the copies and the last answer say which
   *  one that is; when none knows (a conversation just started on another machine) or that machine says 404, the
   *  others are asked in turn. When no online machine has it (either all are offline or every online runner answers
   *  404), mirrored sessions fall back to Mirror (read-only transcript/item reads, plus local organize/read updates). */
  private async one(request: Request, id: string, url: URL, copied: () => Response): Promise<Response> {
    const hint = this.board.machineOf(id) ?? this.found.get(id) ?? this.mirror.owner(id);
    const order = [...new Set([hint, ...this.mirror.machines(), ...this.runners().map((ws) => this.ctx.getTags(ws)[0])])];
    const sockets = order.map((name) => this.live(name ?? undefined)).filter((ws): ws is WebSocket => !!ws);
    const sent = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const isSession = parts[0] === "v1" && parts[1] === "sessions" && parts[2] === id;

    let organizeChange: Row | undefined;
    let forwardSent: Uint8Array = sent;
    if (request.method === "POST" && isSession && parts.length === 4 && parts[3] === "organize") {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(sent) || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) organizeChange = parsed;
      } catch { /* fall through to runner validation */ }
      if (organizeChange) {
        const ensureAgent = (): Row => {
          const existing = this.board.bySession(id);
          if (existing) return existing;
          const owner = hint ?? this.appState.defaultMachine() ?? "external";
          const adopted = this.board.adopt(owner, { session_id: id });
          return this.board.agent(String(adopted.name))!;
        };
        let placement: Row | undefined;
        if ("pin" in organizeChange) {
          const target = organizeChange.pin;
          const isUnpin = target === null || target === undefined || String(target).trim().toLowerCase() === "none" || String(target).trim() === "";
          const ag = isUnpin ? this.board.bySession(id) : ensureAgent();
          if (ag) {
            const ord = typeof organizeChange.pin_order === "number" ? organizeChange.pin_order : undefined;
            this.board.setPin(String(ag.name), isUnpin ? "none" : target, ord);
          }
        } else if (organizeChange.pin_default === true) {
          const { pin, pin_order } = this.board.pinByCreator(ensureAgent());
          placement = { pin, pin_order };
        }
        if ("pin_folded" in organizeChange) {
          const ag = this.board.bySession(id);
          if (ag) this.board.setPinFolded(String(ag.name), Boolean(organizeChange.pin_folded));
        }

        const passthrough: Row = {};
        for (const k of ["title", "shape", "color"] as const) {
          if (k in organizeChange) passthrough[k] = organizeChange[k];
        }
        if (Object.keys(passthrough).length) {
          this.board.restyleConversation(id, passthrough);
          forwardSent = new TextEncoder().encode(JSON.stringify(passthrough));
          organizeChange = passthrough;
        } else {
          // Pin/fold/deprecated-only organize handled authoritatively in Hub DO.
          return json({ ok: true, ...placement });
        }
      }
    }
    let directUserMsgBody: Record<string, unknown> | null = null;
    let directUserText = "";
    if (request.method === "POST" && isSession && parts.length === 4 && parts[3] === "messages") {
      this.board.clearStopped(id);
      let msgBody: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(sent) || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) msgBody = parsed as Record<string, unknown>;
      } catch { /* fall through to runner validation */ }
      const rawText = typeof msgBody?.text === "string" ? msgBody.text : "";
      const hasAttachments = Array.isArray(msgBody?.attachments) && msgBody.attachments.length > 0;
      const manualCmd = msgBody && !msgBody.by ? parseManualRecycleCommand(rawText) : { matched: false as const };
      const redirectToActive = async (targetSid: string, targetAgent: string, overrideText?: string): Promise<Response> => {
        const redirUrl = new URL(url.toString());
        redirUrl.pathname = `/v1/sessions/${encodeURIComponent(targetSid)}/messages`;
        const redirHeaders = new Headers(request.headers);
        redirHeaders.delete("X-Agentix-Recycle");
        const redirBody = overrideText !== undefined && msgBody
          ? new TextEncoder().encode(JSON.stringify({ ...msgBody, text: overrideText }))
          : sent.slice();
        const redirReq = new Request(redirUrl.toString(), {
          method: "POST",
          headers: redirHeaders,
          body: redirBody,
        });
        const redirResp = await this.one(redirReq, targetSid, redirUrl, copied);
        if (!redirResp.ok) return redirResp;
        const payload: any = await redirResp.json().catch(() => null);
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          return json({ ...payload, recycled_to: targetSid, agent: targetAgent }, redirResp.status);
        }
        return json({ ok: true, recycled_to: targetSid, agent: targetAgent }, redirResp.status);
      };
      // P0-1: If a recycle for this session is already in flight, wait for it and route into the new session.
      let skipAutoRecycle = false;
      const inFlight = this.userRecycleInFlight.get(id);
      if (inFlight) {
        const settled = await inFlight;
        if (settled && settled.newSid !== id) {
          if (manualCmd.matched) {
            if (!manualCmd.followUp && !hasAttachments) {
              return json({ ok: true, recycled_to: settled.newSid, agent: settled.agent, already_recycled: true }, 200);
            }
            return redirectToActive(settled.newSid, settled.agent, manualCmd.followUp);
          }
          return redirectToActive(settled.newSid, settled.agent);
        }
        skipAutoRecycle = true;
      }
      // P0-1: Never deliver a user message into a retired session when its agent already moved to a newer session.
      const retiredActive = this.board.activeSessionForRetired(id);
      if (retiredActive) {
        if (manualCmd.matched) {
          if (!manualCmd.followUp && !hasAttachments) {
            return json({ ok: true, recycled_to: retiredActive.sessionId, agent: retiredActive.agent, already_recycled: true }, 200);
          }
          return redirectToActive(retiredActive.sessionId, retiredActive.agent, manualCmd.followUp);
        }
        return redirectToActive(retiredActive.sessionId, retiredActive.agent);
      }
      // P0-3: Only trigger direct-message recycle when the client declares support for `recycled_to`.
      const headerSupportsRecycle = request.headers.get("X-Agentix-Recycle") === "1" || msgBody?.supports_recycle === true;
      const device = (typeof msgBody?.device === "string" ? msgBody.device : request.headers.get("X-Agentix-Device") || "").trim();
      if (manualCmd.matched) {
        if (!headerSupportsRecycle) {
          return json({
            error: say(
              "当前客户端版本不支持 /recycle 切换新会话，请更新 App 后重试",
              "client version does not support /recycle session switch; please update the app",
            ),
          }, 400);
        }
        let plan: UserRecyclePlan;
        try {
          plan = this.board.planManualRecycle(id, { followUp: manualCmd.followUp, hasAttachments, initiator: "user" });
        } catch (e) {
          if (e instanceof ManualRecycleError) return json({ error: e.message }, e.status);
          throw e;
        }
        const res = await this.executeSessionRecycle(plan, {
          attachments: hasAttachments ? msgBody?.attachments : undefined,
          device,
          userText: manualCmd.followUp || undefined,
          copied,
        });
        if (res.kind === "ok") {
          return json({
            ok: true,
            recycled_to: res.newSid,
            agent: res.agent,
            session: res.session,
            ...(res.item ? { item: res.item } : {}),
          }, 200);
        }
        if (res.kind === "busy") {
          return json({ error: this.busyRecycleMessage(plan.agent, res.working) }, 409);
        }
        return res.response;
      }
      const clientSupportsAutoRecycle = !skipAutoRecycle && headerSupportsRecycle;
      if (clientSupportsAutoRecycle && msgBody && !msgBody.by) {
        const plan = this.board.planUserRecycle(id, rawText, hasAttachments);
        if (plan && this.live(plan.machine)) {
          const res = await this.executeSessionRecycle(plan, {
            attachments: hasAttachments ? msgBody.attachments : undefined,
            device,
            userText: rawText,
            copied,
          });
          if (res.kind === "ok") {
            return json({
              ok: true,
              recycled_to: res.newSid,
              agent: res.agent,
              session: res.session,
              ...(res.item ? { item: res.item } : {}),
            }, 200);
          }
          if (res.kind === "busy") {
            // Fall through cleanly to proxy the original POST /v1/sessions/<id>/messages.
          } else if (res.response.status === 400) {
            await res.response.body?.cancel();
            // Fall through to the existing session if session creation rejected input/cwd before starting.
          } else {
            return res.response;
          }
        }
      }
      if (msgBody && !msgBody.by && rawText.trim() && !rawText.trimStart().startsWith("/")) {
        directUserMsgBody = msgBody;
        directUserText = rawText;
      }
    }
    if (request.method === "POST" && isSession && parts.length === 4 && parts[3] === "cancel") {
      this.board.markStopped(id);
    }

    const mirrorFallback = (fallbackResponse?: Response): Response => {
      if (isSession && request.method === "GET" && parts.length === 3) {
        const limit = url.searchParams.get("limit");
        const page = this.mirror.page(id, limit ? Number(limit) : null, url.searchParams.get("before"));
        if (page) return json(page);
      }
      if (isSession && request.method === "GET" && parts.length === 5 && parts[3] === "items") {
        const item = this.mirror.item(id, parts[4]);
        if (item) return json({ item });
      }
      if (isSession && request.method === "POST" && parts.length === 4 && parts[3] === "organize" && this.mirror.owner(id)) {
        if (!organizeChange) return json({ error: "invalid json" }, 400);
        this.mirror.organize(id, organizeChange);
        this.broadcastEvent({ type: "list" });
        return json({ ok: true });
      }
      if (isSession && request.method === "POST" && parts.length === 4 && parts[3] === "read" && this.mirror.owner(id)) {
        const res = this.mirror.markRead(id);
        if (res) {
          if (res.changed) this.broadcastEvent({ type: "list" });
          return json({ ok: true, session_id: id, read_at: res.read_at });
        }
      }
      const owner = this.board.machineOf(id) ?? this.found.get(id) ?? this.mirror.owner(id);
      if (owner && owner !== "external" && !this.live(owner)) return copied();
      return fallbackResponse ?? copied();
    };

    // When a session's owning machine is known and currently offline (e.g. during a runner
    // hot-restart), skip probing unrelated online machines and fall back directly (Mirror for
    // reads/organize/read, or fast retryable 503 for writes; app-bugs#505).
    if (isSession && hint && hint !== "external" && !this.live(hint)) return mirrorFallback();
    if (!sockets.length) return mirrorFallback();

    let reservedChat: ReservedUserChat | null = null;
    if (directUserMsgBody && directUserText) {
      const targetMachine = this.board.machineOf(id) ?? hint;
      if (targetMachine && this.board.machineSupportsMessageId(targetMachine)) {
        reservedChat = this.board.reserveUserChat(id, directUserText);
        if (reservedChat) {
          forwardSent = new TextEncoder().encode(JSON.stringify({ ...directUserMsgBody, message_id: reservedChat.ref }));
        }
      }
    }

    let response: Response | undefined;
    try {
      for (const [i, socket] of sockets.entries()) {
        response = await this.carry(socket, request.method, url.pathname + url.search, request.headers.get("Content-Type"), forwardSent, copied);
        if (response.status !== 404) {
          if (reservedChat) {
            if (response.ok) this.board.commitUserChat(reservedChat);
            else this.board.rollbackUserChat(reservedChat);
            reservedChat = null;
          }
          const machine = this.ctx.getTags(socket)[0];
          this.found.set(id, machine);
          // A conversation's detail is a snapshot at the runner's number: the app keeps the changes the stream brought
          // while it loaded that are numbered after it, in this object's numbering.
          if (request.method === "GET" && response.ok && /^\/v1\/sessions\/[^/]+$/.test(url.pathname)) {
            const detail: any = await response.json();
            if (typeof detail.seq === "number") detail.seq = this.events.number(machine, detail.seq);
            if (typeof detail.boot === "string") detail.boot = this.events.boot();
            return withMachine(new Response(JSON.stringify(detail), { status: response.status, headers: response.headers }), machine);
          }
          return withMachine(response, machine);
        }
        // The last 404 stays readable if mirrorFallback returns it ("Body has already been used", 2026-12-02).
        if (i < sockets.length - 1) await response.body?.cancel();
      }
    } finally {
      if (reservedChat) this.board.rollbackUserChat(reservedChat);
    }
    const fallback = mirrorFallback(response);
    if (fallback !== response) await response?.body?.cancel();
    return fallback;
  }

  /** Best-effort background cancel forwarded to the owning runner after `/kill` has updated Board state. */
  private async forwardKillCancel(a: Row | undefined, targetSid: string, cancelUrl: URL): Promise<void> {
    const owner = (a?.machine ? String(a.machine) : undefined) ?? this.board.machineOf(targetSid) ?? this.found.get(targetSid) ?? this.mirror.owner(targetSid);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5000); });
    try {
      const response = owner
        ? (() => {
            const ws = this.live(owner);
            return ws ? Promise.race([this.carry(ws, "POST", cancelUrl.pathname, null, new Uint8Array(), () => json({ ok: true })), late]) : Promise.resolve(null);
          })()
        : Promise.race([
            this.one(new Request(cancelUrl.toString(), { method: "POST" }), targetSid, cancelUrl, () => json({ ok: true })),
            late,
          ]);
      const r = await response;
      await r?.body?.cancel();
    } catch {
      /* best-effort runner cancel */
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** One request made to a machine's runner; the answer streams back as it arrives. */
  private carry(socket: WebSocket, method: string, path: string, contentType: string | null, sent: Uint8Array, copied: () => Response, range: string | null = null): Promise<Response> {
    const id = ++this.tunnelId;
    const started = Date.now();
    const machine = this.ctx.getTags(socket)[0];
    const traced = !path.startsWith("/v1/telemetry");
    const size = 256 * 1024;
    const chunks = Math.ceil(sent.length / size);
    try {
      socket.send(JSON.stringify({ type: "http", id, method, path, content_type: contentType, chunks, z: 1, ...(range ? { range } : {}) }));
      for (let i = 0; i < chunks; i++) socket.send(JSON.stringify({ type: "http_data", id, data: toBase64(sent.subarray(i * size, (i + 1) * size)) }));
    } catch {
      this.webSocketClose(socket);
      return Promise.resolve(copied());
    }
    return new Promise<Response>((resolve) => {
      const tunnel = { socket, answered: false, head: (_: Response, _z?: boolean) => {}, body: null as ReadableStreamDefaultController<Uint8Array> | null };
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => { tunnel.body = controller; },
        cancel: () => {
          this.tunnels.delete(id);
          try { socket.send(JSON.stringify({ type: "http_abort", id })); } catch { /* the runner is gone too */ }
        },
      });
      // A connection that died without closing swallows the request. A read that gets no answer gives up on it
      // and lets the runner dial again; anything else may rightly take minutes (starting an engine).
      const silent = method !== "GET" ? undefined : setTimeout(() => {
        this.trace("no_answer", { machine, method, path: path.slice(0, 160) });
        this.tunnels.delete(id);
        resolve(copied());
        try { socket.close(1011, "no answer"); } catch { /* gone */ }
        this.webSocketClose(socket);
      }, 45_000);
      tunnel.head = (response, z) => {
        if (tunnel.answered) return;
        tunnel.answered = true;
        clearTimeout(silent);
        if (traced) this.trace("v1", { machine, method, path: path.slice(0, 160), status: response.status, ms: Date.now() - started });
        // A runner that was asked to (`z` on the request) sends the answer deflated: it is inflated here.
        const body = z ? stream.pipeThrough(new DecompressionStream("deflate-raw")) : stream;
        resolve(new Response(response.status === 204 || response.status === 304 ? null : body, response));
      };
      this.tunnels.set(id, tunnel);
    });
  }

  /** Follows a machine's stream of changes from where this object last stopped on it (src/events.ts). The runner
   *  sends it undeflated: one deflate stream would not outlive this object's hibernation between two changes. */
  private follow(ws: WebSocket): void {
    const machine = this.ctx.getTags(ws)[0];
    const state = (ws.deserializeAttachment() as RunnerState | null) ?? {};
    if (state.events !== undefined) try { ws.send(JSON.stringify({ type: "http_abort", id: state.events })); } catch { /* gone */ }
    this.events.ended(machine);
    this.decoders.delete(machine);
    const id = 1e9 + Math.floor(Math.random() * 2 ** 50);
    try {
      ws.send(JSON.stringify({ type: "http", id, method: "GET", path: this.events.path(machine), content_type: null, chunks: 0 }));
      ws.serializeAttachment({ ...state, events: id } satisfies RunnerState);
    } catch { /* gone */ }
  }

  /** A piece of a machine's stream of changes: numbered and passed to every app watching. */
  private followed(ws: WebSocket, m: Tunneled): void {
    const machine = this.ctx.getTags(ws)[0];
    if (m.type === "http_body") {
      let decoder = this.decoders.get(machine);
      if (!decoder) this.decoders.set(machine, (decoder = new TextDecoder()));
      const text = this.events.take(machine, decoder.decode(Uint8Array.from(atob(m.data!), (c) => c.charCodeAt(0)), { stream: true })).join("");
      if (!text) return;
      for (const feed of this.ctx.getWebSockets(FEED)) {
        try { feed.send(JSON.stringify({ e: text })); } catch { /* the Worker left */ }
      }
    } else if (m.type === "http_head" && m.status !== 200) {
      this.trace("follow_failed", { machine, status: m.status });
    } else if (m.type === "http_end") {
      // The runner ends its stream every 10 minutes; a failed one is asked again a little later.
      if (m.error) this.trace("follow_failed", { machine, error: m.error });
      setTimeout(() => {
        if (this.ctx.getWebSockets(machine).pop() === ws && (ws.deserializeAttachment() as RunnerState | null)?.events === m.id) this.follow(ws);
      }, m.error ? 5000 : 1000);
    }
  }

  private tunneled(ws: WebSocket, m: Tunneled): void {
    const tunnel = this.tunnels.get(m.id);
    if (!tunnel) {
      if ((ws.deserializeAttachment() as RunnerState | null)?.events === m.id) this.followed(ws, m);
      return;
    }
    if (m.type === "http_head") tunnel.head(new Response(null, { status: m.status, headers: m.headers }), !!m.z);
    else if (m.type === "http_body") tunnel.body?.enqueue(Uint8Array.from(atob(m.data!), (c) => c.charCodeAt(0)));
    else if (m.type === "http_end") {
      this.tunnels.delete(m.id);
      if (m.error) this.fail(tunnel, m.error, 502);
      else try { tunnel.body?.close(); } catch { /* the app already left */ }
    }
  }

  /** A request that cannot be answered in full. Before its status went out it gets an error status; after, its body
   *  is broken off as an error, never closed as if complete: a closed body ended a 200 halfway, and the app read the
   *  cut JSON as "isn't in the correct format" (96 chats a day failed to open, 2026-12-02, each time the runner's
   *  link dropped or a read failed mid-answer). */
  private fail(tunnel: { answered: boolean; head: (r: Response, z?: boolean) => void; body: ReadableStreamDefaultController<Uint8Array> | null }, error: string, status: number): void {
    if (!tunnel.answered) {
      tunnel.head(json({ error }, status));
      try { tunnel.body?.close(); } catch { /* the app already left */ }
    } else {
      try { tunnel.body?.error(new Error(error)); } catch { /* the app already left */ }
    }
  }

  // The uplink: a machine's own conversations, copied here ----------------------------------------

  private async sync(request: Request, parts: string[], url: URL): Promise<Response> {
    const machine = url.searchParams.get("machine") ?? "";
    if (request.method === "GET" && parts[0] === "manifest") return json({ stamps: this.mirror.manifest(machine), counts: this.mirror.counts(machine) });
    if (request.method === "GET" && parts[0] === "census") return json(this.mirror.census());
    if (request.method === "POST" && parts[0] === "session") return json(this.mirror.push(await request.json()));
    if (request.method === "POST" && parts[0] === "agent") return json(this.board.adopt(machine, (await request.json()) as any));
    if (request.method === "GET" && parts[0] === "shared") return json({ files: this.shared.manifest() });
    if (request.method === "POST" && parts[0] === "shared") {
      const body: any = await request.json();
      if (body.get) return json({ files: this.shared.get(body.get) });
      this.shared.put(body.put ?? {}, body.gone ?? []);
      // The other machines fetch what this one changed.
      for (const ws of this.runners()) {
        if (this.ctx.getTags(ws)[0] !== machine) {
          try { ws.send(JSON.stringify({ type: "shared" })); } catch { /* gone */ }
        }
      }
      return json({ ok: true });
    }
    if (request.method === "POST" && parts[0] === "push") {
      const pushBody = (await request.json()) as any;
      if (pushBody?.push_type === "alert" && pushBody?.session && !this.board.notifiableBySession(String(pushBody.session))) {
        const badge = this.pusher.badge(machine, pushBody.badge);
        this.trace("push_suppressed_unpinned", { machine, session: pushBody.session });
        return json({ sent: 0, devices: 0, suppressed: true, badge });
      }
      return json(await this.pusher.send(machine, pushBody));
    }
    if (request.method === "POST" && parts[0] === "configs" && parts[1] && parts[2] === "status") {
      this.configs.report(parts[1], machine, await request.json());
      this.broadcastEvent({ type: "config_status", name: parts[1], machine });
      return json({ ok: true });
    }
    if (request.method === "GET" && parts[0] === "configs" && parts[1]) return json(this.configs.get(parts[1]) ?? { error: `no config named ${parts[1]}` }, this.configs.get(parts[1]) ? 200 : 404);
    return json({ error: "not found" }, 404);
  }

  // MCP for the agentix plugin: one address for every conversation ---------------------------------
  //
  // Who calls is read from the call itself. Antigravity puts the conversation's id in every call's `_meta`; the
  // plugin's hooks put it there as `agentix/session_id`. Claude Code only names the tool call (`claudecode/toolUseId`),
  // which the machines look up in their Claude transcripts, where the call is written before it is made. A client that
  // says neither (claude.ai, ChatGPT) is known by its MCP session. A conversation the board does not know yet becomes a
  // top-level agent on its first call.

  private async plugin(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const message = (await request.json()) as { id?: unknown; method: string; params?: any };
    let session = request.headers.get("Mcp-Session-Id") ?? "";
    if (message.id === undefined || message.id === null) return new Response(null, { status: 202 });
    const meta: Record<string, unknown> = { ...(message.params?._meta ?? {}) };
    const hdrSession = request.headers.get("X-Agentix-Session")?.trim();
    if (hdrSession && !meta["agentix/session_id"]) meta["agentix/session_id"] = hdrSession;
    const hdrNonce = request.headers.get("X-Agentix-Nonce")?.trim();
    if (hdrNonce && !meta["agentix/nonce"]) meta["agentix/nonce"] = hdrNonce;
    const headers: Record<string, string> = {};
    if (message.method === "initialize") {
      session = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
      headers["Mcp-Session-Id"] = session;
      const info = message.params?.clientInfo ?? {};
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO mcp_sessions (id, agent, client, title, created) VALUES (?, NULL, ?, ?, ?)",
        session, String(info.name ?? ""), String(info.title ?? ""), Date.now());
    }
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers });
    const me = await this.caller(meta, session, message.method === "tools/call");
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "agentix", version: "2" },
          instructions: instructions(me ? (me as any) : null, this.board.explicitMessagingFor(me ? (me as any) : null)),
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: tools(this.board.explicitMessagingFor(me ? (me as any) : null)) });
      case "tools/call": {
        if (!me) {
          const conversation = String(meta["antigravity.google/conversation_id"] ?? meta["agentix/session_id"] ?? "");
          const text = conversation && this.board.isRetired(conversation)
            ? "This conversation was retired when its agent moved or recycled to a new one: it is no longer on the board. Stop here."
            : "The board could not tell who is calling: this client gives no conversation id and keeps no MCP session.";
          return reply({ content: [{ type: "text", text }], isError: true });
        }
        const callArgs = message.params?.arguments ?? {};
        const result = message.params?.name === "settings"
          ? await this.settings(callArgs)
          : message.params?.name === "configs"
            ? this.configsTool(String((me as any).name ?? "agent"), callArgs)
            : message.params?.name === "update" && (callArgs.recycle === true || callArgs.recycle === "true")
              ? await this.updateWithRecycle(me as Row, callArgs)
              : this.board.call(me, message.params?.name, callArgs);
        const payload: Record<string, unknown> = { content: [{ type: "text", text: result.text }], isError: result.isError };
        if ("_meta" in result && result._meta && !result.isError) payload._meta = result._meta;
        return reply(payload);
      }
    }
    return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } }, { headers });
  }

  /** Executes MCP `update(..., recycle=true)` through the unified atomic `executeSessionRecycle` path. */
  private async updateWithRecycle(me: Row, args: Row): Promise<{ text: string; isError: boolean }> {
    let prepared: { plan: UserRecyclePlan; companionChanges: string };
    try {
      prepared = this.board.prepareUpdateRecycle(me, args);
    } catch (e) {
      return { text: e instanceof Refusal ? e.message : (e as Error).message, isError: true };
    }
    const { plan, companionChanges } = prepared;
    const res = await this.executeSessionRecycle(plan, {
      copied: () => json({ error: say("机器离线，暂无法回收上下文", `machine ${plan.machine} is offline`) }, 503),
    });
    if (res.kind === "ok") {
      return {
        text: this.board.formatUpdateRecycleResult(me, plan.agent, plan.oldSid, res.newSid, companionChanges),
        isError: false,
      };
    }
    const suffix = companionChanges ? ` (note: companion updates already applied: ${companionChanges})` : "";
    if (res.kind === "busy") {
      return { text: `${this.busyRecycleMessage(plan.agent, res.working)}${suffix}`, isError: true };
    }
    const errBody: any = await res.response.json().catch(() => null);
    const errMsg = typeof errBody?.error === "string" && errBody.error.trim()
      ? errBody.error.trim()
      : `recycle failed (HTTP ${res.response.status})`;
    return { text: `${errMsg}${suffix}`, isError: true };
  }

  /** The `configs` tool: lists the files, reads one, or writes one whole. */
  private configsTool(agent: string, args: Record<string, unknown>): { text: string; isError: boolean } {
    try {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) {
        const files = this.configs.list();
        return { text: files.length ? files.map((f) => `- ${f.name}: version ${f.version}, ${new Date(f.updated).toISOString()} by ${f.by}`).join("\n") : "No config files yet.", isError: false };
      }
      if (args.body === undefined) {
        const file = this.configs.get(name);
        return file ? { text: `${name}, version ${file.version}:\n${JSON.stringify(file.body, null, 2)}`, isError: false } : { text: `There is no config named ${name}.`, isError: true };
      }
      const body = typeof args.body === "string" ? JSON.parse(args.body) : args.body;
      const before = this.configs.get(name)?.version;
      const file = this.configs.put(name, body, agent, typeof args.version === "number" ? args.version : undefined);
      if (file.version === before) return { text: `${name} is unchanged (version ${file.version}).`, isError: false };
      this.configChanged(file);
      return { text: `${name} is now version ${file.version}; the machines and ${person.name}'s app were told.`, isError: false };
    } catch (e) {
      return { text: e instanceof Refusal ? e.message : `could not write it: ${(e as Error).message}`, isError: true };
    }
  }

  /** A machine to read and write the settings that are files every machine shares (agy's settings, plugins,
   *  instructions, rules): any connected one, one that stays on first. The shared sync takes a change to the rest. */
  private settingsSocket(): WebSocket | undefined {
    const sockets = [...new Set(this.runners().map((ws) => this.ctx.getTags(ws)[0]))].map((name) => this.live(name)).filter((ws): ws is WebSocket => !!ws);
    return sockets.find((ws) => Boolean((ws.deserializeAttachment() as { always_on?: boolean } | null)?.always_on)) ?? sockets[0];
  }

  /** Writes one of the app's settings on every connected machine, which tells its open apps. */
  private async toEveryMachine(path: string, body: unknown): Promise<void> {
    const sent = new TextEncoder().encode(JSON.stringify(body));
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000));
    const sockets = [...new Set(this.runners().map((ws) => this.ctx.getTags(ws)[0]))].map((name) => this.live(name)).filter((ws): ws is WebSocket => !!ws);
    await Promise.all(sockets.map((ws) => Promise.race([
      this.carry(ws, "POST", path, "application/json", sent, () => json({ error: "no answer" }, 503)).then((r) => r.body?.cancel()).catch(() => undefined),
      late,
    ])));
  }

  /** `GET /v1/control`: every setting the app offers, in one list; `POST {key, value}` changes one and answers its
   *  row. The app's shared settings are answered here; the rest by one machine (`settingsSocket`). */
  private async control(body?: Record<string, unknown>): Promise<Response> {
    const key = typeof body?.key === "string" ? body.key.trim() : "";
    if (body && AppState.owns(key)) {
      try {
        const { row, path, body: sent } = this.appState.change(key, body.value);
        await this.toEveryMachine(path, sent);
        return json(row);
      } catch (error) {
        return json({ error: (error as Error).message }, 400);
      }
    }
    const socket = this.settingsSocket();
    const sent = body ? new TextEncoder().encode(JSON.stringify({ ...body, key })) : new Uint8Array();
    const offline = () => json({ error: "no machine is connected, so only the app's shared settings can be read or changed now" }, 503);
    if (!socket) return body ? offline() : json({ settings: this.appState.rows(), offline: true });
    const response = await this.carry(socket, body ? "POST" : "GET", "/v1/control", body ? "application/json" : null, sent, offline);
    if (body || !response.ok) return response;
    const theirs = (((await response.json().catch(() => ({}))) as Row).settings ?? []) as Row[];
    const agents = theirs.filter((r) => r.group === "Agents");
    return json({ settings: [...agents, ...this.appState.rows(), ...theirs.filter((r) => r.group !== "Agents")] });
  }

  /** The board's `settings` tool: `/v1/control`, put in words. */
  private async settings(args: Record<string, any>): Promise<{ text: string; isError: boolean }> {
    const key = typeof args.key === "string" ? args.key.trim() : "";
    const ask = async (body?: Record<string, unknown>) => {
      const response = await this.control(body);
      const answer: any = await response.json().catch(() => ({}));
      if (response.status === 404) throw new Error(`there is no setting ${key}; settings() lists them`);
      if (!response.ok) throw new Error(answer.error ?? `HTTP ${response.status}`);
      return answer;
    };
    try {
      if (args.value !== undefined && !key) return { text: "key is required to change a setting", isError: true };
      if (args.value !== undefined) {
        const row = await ask({ key, value: settingValue(key, args.value) });
        return { text: `Set ${key}.\n\n${settingLine(row, true)}`, isError: false };
      }
      const answer = await ask();
      const rows: any[] = answer.settings ?? [];
      const note = answer.offline ? "\n\nNo machine is connected: the agents' settings, plugins and instructions cannot be read now." : "";
      if (key) {
        const row = rows.find((r) => r.key === key);
        return row ? { text: settingLine(row, true), isError: false } : { text: `there is no setting ${key}; settings() lists them${note}`, isError: true };
      }
      const groups = [...new Set(rows.map((r) => r.group))];
      return { text: groups.map((g) => `## ${g}\n${rows.filter((r) => r.group === g).map((r) => settingLine(r, false)).join("\n")}`).join("\n\n") + note, isError: false };
    } catch (error) {
      return { text: (error as Error).message, isError: true };
    }
  }

  /** What the app shares, written on one machine (one that connected). */
  private async giveShared(ws: WebSocket): Promise<void> {
    const no = () => json({ error: "no answer" }, 503);
    const send = async (path: string, body: unknown) => {
      const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000));
      const response = await Promise.race([this.carry(ws, "POST", path, "application/json", new TextEncoder().encode(JSON.stringify(body)), no), late]);
      await response?.body?.cancel();
    };
    try {
      const prefs = this.appState.prefs();
      if (prefs) await send("/v1/prefs", prefs);
    } catch { /* it left again; the next hello brings it */ }
  }

  /** The agent making an MCP call to the plugin's address, made one when its conversation is new to the board. `act`:
   *  the call does something, so a client known only by its MCP session becomes an agent too. */
  private async caller(meta: Record<string, unknown>, session: string, act: boolean): Promise<Record<string, any> | undefined> {
    const sql = this.ctx.storage.sql;
    const bound = session ? sql.exec("SELECT agent, client, title FROM mcp_sessions WHERE id = ?", session).toArray()[0] : undefined;
    const bind = (a: Record<string, any> | undefined) => {
      if (a && session) sql.exec("UPDATE mcp_sessions SET agent = ? WHERE id = ?", a.name, session);
      return a;
    };
    // Only a call that does something puts a new conversation on the board; starting (the hooks' initialize) only
    // finds the agent a conversation already is, or one a runner is starting it for.
    const conversation = String(meta["antigravity.google/conversation_id"] ?? meta["agentix/session_id"] ?? "");
    if (conversation) {
      const known = this.board.bySession(conversation);
      if (known) return bind(known);
      // A retired conversation (its agent moved on) is nobody on the board: its calls are refused, never adopted.
      if (this.board.isRetired(conversation)) return undefined;
      return bind(await this.adoptConversation({ conversation_id: conversation }, act, conversation));
    }
    const nonce = String(meta["agentix/nonce"] ?? "");
    const held = bound?.agent ? this.board.agent(String(bound.agent)) : undefined;
    if (nonce) {
      if (held && held.machine !== "external") return held;
      const found = await retried(() => this.adoptConversation({ nonce }, act), held || !act ? [] : [200, 500, 1500]);
      if (found) return bind(found);
      const now = session ? sql.exec("SELECT agent FROM mcp_sessions WHERE id = ?", session).toArray()[0] : undefined;
      const peer = now?.agent ? this.board.agent(String(now.agent)) : undefined;
      if (peer && peer.machine !== "external") return peer;
    }
    const toolUse = String(meta["claudecode/toolUseId"] ?? "");
    // A session held by an outside agent is asked again while its calls name a tool call: a Claude Code worker's
    // first call can come before its runner has seen the new transcript, and that session used to stay an outside
    // agent for good, its progress and posts going to an offline stranger (2026-12-01).
    if (held && !(toolUse && held.machine === "external")) return held;
    if (toolUse) {
      // Claude Code writes a call to its transcript a moment after making it, so a conversation's first call is often
      // not there yet when the machines look; ask again before taking it for an outside client. Answering at once
      // made a stray agent (pogaf, sinob …) of nearly every Claude Code worker's first call, its post included
      // (2026-12-03).
      // Parallel tool calls reach the transcript one after another, the later ones 3 to 6 s after they were made
      // (cloud-cleanup's posts #21 and #27 went out as the strays bezud and supum, 2026-12-05): look for up to 10 s.
      const found = await retried(() => this.adoptConversation({ tool_use_id: toolUse }, act), held || !act ? [] : Hub.TOOL_USE_RETRY);
      if (found) return bind(found);
      // A call made alongside this one, in the same MCP session, may have found the conversation meanwhile: keep that
      // rather than binding the session to a new outside agent.
      const now = session ? sql.exec("SELECT agent FROM mcp_sessions WHERE id = ?", session).toArray()[0] : undefined;
      const peer = now?.agent ? this.board.agent(String(now.agent)) : undefined;
      if (peer && peer.machine !== "external") return peer;
    }
    if (held) return held;
    if (!act || !session) return undefined;
    // Nothing names a conversation: an outside client, an agent for as long as its MCP session lasts. It is shown by
    // the client's own name ("Work-Laptop CLI", "claude-ai"), not by its random id, which reads like an agent's
    // (fisif, 2026-12-03).
    const client = String(bound?.client || "external");
    const made = this.board.adopt("external", { engine: client, display_name: String(bound?.title || client) });
    return bind(this.board.agent(made.name));
  }

  /** Asks the machines whose conversation this is (by its id, or by a tool call in it) and puts it on the board, as
   *  the agent a runner started it for or (`create`) a new top-level agent. */
  private async adoptConversation(ask: { conversation_id?: string; tool_use_id?: string; nonce?: string }, create: boolean, fallback?: string): Promise<Record<string, any> | undefined> {
    const found = await this.whose(ask);
    const sid = found?.session_id ?? fallback;
    if (!sid) return undefined;
    const known = this.board.bySession(sid);
    if (known) return known;
    if (this.board.isRetired(sid)) return undefined;
    if (found?.agent && this.board.agent(found.agent)) {
      // A conversation the board started, whose id the runner has not reported yet: it becomes the agent's only if
      // the agent has no conversation yet and runs on the same engine.
      this.board.adopt(found.machine, { name: found.agent, session_id: sid, model: found.model, engine: found.engine });
      const a = this.board.agent(found.agent);
      return a?.session_id === sid ? a : undefined;
    }
    if (!create) return undefined;
    const machine = found?.machine ?? this.mirror.owner(sid) ?? "external";
    const made = this.board.adopt(machine, { session_id: sid, cwd: found?.cwd, engine: found?.engine, model: found?.model });
    return this.board.agent(made.name);
  }

  /** How long a Claude Code call that names only its tool call waits for the transcript to show it (ms between looks). */
  static TOOL_USE_RETRY = [500, 1500, 3000, 5000];

  private asks = new Map<number, (answer: any) => void>();
  private askId = 0;

  /** The first machine that knows the conversation answers; none within four seconds is no answer. */
  private whose(ask: { conversation_id?: string; tool_use_id?: string; nonce?: string }): Promise<{ machine: string; session_id: string; cwd?: string; engine?: string; model?: string; agent?: string } | undefined> {
    const sockets = this.runners();
    if (!sockets.length) return Promise.resolve(undefined);
    const id = ++this.askId;
    return new Promise((resolve) => {
      let left = sockets.length;
      const done = (answer: any) => {
        if (!this.asks.has(id)) return;
        if (answer?.session_id || --left <= 0) {
          this.asks.delete(id);
          clearTimeout(timer);
          resolve(answer?.session_id ? answer : undefined);
        }
      };
      const timer = setTimeout(() => { this.asks.delete(id); resolve(undefined); }, 4000);
      this.asks.set(id, done);
      for (const ws of sockets) {
        try { ws.send(JSON.stringify({ type: "whose", id, ...ask })); } catch { done(null); }
      }
    });
  }

  private answered(machine: string, m: { id: number; session_id?: string }): void {
    this.asks.get(m.id)?.(m.session_id ? { ...m, machine } : null);
  }

  // The app --------------------------------------------------------------------------------------

  private async api(request: Request, parts: string[], url: URL): Promise<Response> {
    const body: any = request.method === "POST" ? JSON.parse((await request.text()) || "{}") : null;
    const route = `${request.method} ${parts[0]}${parts.length > 1 ? "/*" : ""}${parts[2] ? `/${parts[2]}` : ""}`;
    const agent = () => this.board.agent(parts[1]) ?? (() => { throw new Refusal(`no agent named ${parts[1]}`); })();
    switch (route) {
      case "GET machines":
        return json(this.board.machines());
      case "GET agents":
        return json(this.board.list());
      case "POST agents":
        return json(this.board.start(body));
      case "GET agents/*":
        return json({ ...agent(), state: this.board.state(agent()) });
      case "POST agents/*/move":
        return json(this.board.adminMove(agent().name, body ?? {}));
      case "POST agents/*/cwd":
        return json(this.board.adminSetCwd(agent().name, String(body?.cwd ?? "")));
      case "POST agents/*/messages":
        this.board.say(agent().name, String(body.text));
        return json({ ok: true });
      case "POST agents/*/stop":
        this.board.stop(agent());
        return json({ ok: true });
      case "POST agents/*/kill":
        return json(this.board.kill(agent()));
      case "POST agents/*/call":
        return json(this.board.call(agent(), body.tool, body.args ?? {}));
      case "GET agents/*/steps":
        return json(this.board.conversation(agent().name, Number(url.searchParams.get("from") ?? 0)));
      case "GET posts":
        return json(this.board.feed(channelOf(url.searchParams.get("channel") ?? "") ?? "", Number(url.searchParams.get("since") ?? 0), Number(url.searchParams.get("limit") ?? 0), Number(url.searchParams.get("before") ?? 0), showsPerson(url)));
      case "GET channels":
        return json(this.board.channels(Math.min(24 * 30, Math.max(1, Number(url.searchParams.get("hours") ?? 24))), showsPerson(url)));
    }
    return json({ error: "not found" }, 404);
  }
}

/** One setting as the settings tool shows it; a long text is cut in the list and given whole when asked for by key. */
function settingLine(row: any, whole: boolean): string {
  let value = JSON.stringify(row.value ?? null);
  if (typeof row.value === "string" && !whole && row.value.length > 80) value = `${JSON.stringify(row.value.slice(0, 80).replace(/\s+/g, " "))}… (${row.value.length} characters; settings(key) gives it whole)`;
  const options = row.options ? `; one of ${row.options.map((o: unknown) => JSON.stringify(o)).join(", ")}` : typeof row.value === "boolean" ? "; true or false" : "";
  return `${row.key} = ${value}  (${row.label}${options})`;
}

/** A value as the model sent it: a string such as "true", "1.16" or ["Work"] is read as JSON, except for text settings. */
function settingValue(key: string, value: unknown): unknown {
  if (typeof value !== "string" || key.startsWith("instructions:") || key.startsWith("rule:") || key.startsWith("claude-rule:") || key.startsWith("codex-rule:")) return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** The answer with the machine that gave it in `X-Agentix-Machine`: the app opens a conversation's localhost and
 *  `file://` links on that machine. */
function withMachine(response: Response, machine: string): Response {
  if (response.status === 101 || (response as any).webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set("X-Agentix-Machine", machine);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
