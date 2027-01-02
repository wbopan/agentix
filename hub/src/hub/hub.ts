import type { MemoryWatcher } from "../memory-watcher";
import type { EventFeed } from "../feed";
import type { AttachmentStore } from "../disk-bucket";
import { type LocalEngine, HubMessage, type BoardMessage, PoliciesConfig, policyDefaults } from "@agentix/protocol";
import { Artifacts } from "../artifacts";
import { BADGE_COLORS } from "../badges";
import { reservationID } from "../board/home";
import { installSearch, syncSearch } from "../board/search-index";
import { Board, Refusal, type Row } from "../board";
import { GITHUB_PATH, githubWebhook } from "../github";
import { ArchivedSessions } from "../archive";
import { AppState } from "../appstate";
import { Pusher, type PushPost } from "../push";
import { EventLog } from "../events";
import { Configs, type ConfigFile } from "../configs";
import { uniqueName } from "../text";
import { Telemetry } from "../telemetry";
import { type UsagePayload } from "../usage";
import { json, type ClientSendInFlight, type Whose } from "./base";
import * as mcp from "./mcp";
import * as routes from "./routes";

export interface HubStorage {
  sql: Board["sql"];
  transactionSync<T>(run: () => T): T;
  deleteAlarm(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

export class Hub {
  local?: LocalEngine;
  memoryWatcher?: MemoryWatcher;

  readonly feeds = new Set<EventFeed>();

  dispatch(engine: LocalEngine, message: object): void {
    const parsed = HubMessage.parse(message);
    engine.dispatch(parsed);
    if (parsed.type === "names" || (parsed.type === "config" && parsed.name === "policies")) {
      this.memoryWatcher?.reconcile();
    }
  }

  board: Board;
  readonly archive: ArchivedSessions;
  appStateStore?: AppState;

  get apnsTopic(): string | undefined {
    return this.env.APNS?.trim() ? this.env.APNS_TOPIC?.trim() : undefined;
  }

  pusherStore?: Pusher;

  /** The devices and the notifications sent to them (src/push.ts). */
  get pusher(): Pusher {
    return (this.pusherStore ??= new Pusher(this.storage.sql, this.env.APNS, (kind, data) => {
      this.trace(kind, data);
      console.log(kind, JSON.stringify(data));
    }, this.env.APNS_TOPIC, this.env.pushPost));
  }

  telemetryStore?: Telemetry;

  /** The app's telemetry (src/telemetry.ts). */
  get telemetry(): Telemetry {
    return (this.telemetryStore ??= new Telemetry(this.storage.sql));
  }

  configsStore?: Configs;

  /** The named configuration files (src/configs.ts). */
  get configs(): Configs {
    return (this.configsStore ??= new Configs(this.storage.sql));
  }

  /** Emits a Hub-originated event into the unified stream and pushes it to all open app feeds. */
  broadcastEvent(event: Record<string, unknown>): void {
    this.publish(this.events.emit(event));
  }

  publish(text: string, localNotification = false): void {
    for (const feed of this.feeds) {
      if (localNotification && !feed.localNotifications) continue;
      try { feed.send(text); } catch { /* the client disconnected */ }
    }
  }

  /** Notify the local engine and open app pages of a config change. */
  configChanged(file: ConfigFile): void {
    if (file.name === "policies") {
      const previous = this.board.policies;
      this.board.policies = { ...policyDefaults, ...PoliciesConfig.parse(file.body) };
      if (previous.notifyChildren !== this.board.policies.notifyChildren) this.board.names();
    }
    if (this.local) this.dispatch(this.local, {
      type: "config", name: file.name, version: file.version, body: file.name === "policies" ? file.body : undefined,
    });
    this.broadcastEvent({ type: "config", name: file.name, version: file.version, by: file.by });
  }

  eventsStore?: EventLog;

  /** Local changes, numbered here for the app (src/events.ts). */
  get events(): EventLog {
    return (this.eventsStore ??= new EventLog(this.storage.sql));
  }

  /** The app's shared settings (src/appstate.ts). */
  get appState(): AppState {
    return (this.appStateStore ??= new AppState(this.storage.sql));
  }

  artifactsStore?: Artifacts;

  /** Offline Overview artifacts from disk and approval state in SQLite (src/artifacts.ts). */
  get artifacts(): Artifacts {
    return (this.artifactsStore ??= new Artifacts(this.storage.sql, this.env.STATE));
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

  constructor(readonly storage: HubStorage, readonly env: { GITHUB_WEBHOOK_SECRET?: string; APNS?: string; pushPost?: PushPost; STATE?: AttachmentStore; APNS_TOPIC?: string; EXPLICIT_MESSAGING?: string } = {}) {
    this.board = new Board(storage.sql, {
      transaction: storage.transactionSync.bind(storage),
      syncSearch: () => syncSearch(this.board, this.local),
      githubEnabled: !!env.GITHUB_WEBHOOK_SECRET,
      connected: (machine) => !!this.live(machine),
      homeAgent: () => this.appState.homeAgent(),
      defaultMachine: () => this.appState.defaultMachine(),
      repos: () => this.environmentRepos(),
      send: (machine, message) => {
        const engine = this.live(machine);
        if (!engine) return false;
        try {
          this.dispatch(engine, message);
          return true;
        } catch {
          return false;
        }
      },
      alarm: (at) => {
        storage.getAlarm().then((set) => (set === null || at < set ? storage.setAlarm(at) : undefined));
      },
      onDecisionChanged: id => this.broadcastEvent({ type: "decision", id }),
      onPinsChanged: () => {
        this.memoryWatcher?.reconcile(); // Reopening a thread may leave its directory entry unchanged.
        this.broadcastEvent({ type: "pins" });
      },
    }, Date.now);
    this.archive = new ArchivedSessions(storage.sql);
    const setupSearch = () => installSearch(this.board);
    if (this.board.link.transaction) this.board.link.transaction(setupSearch);
    else setupSearch();
    const saved = PoliciesConfig.safeParse(this.configs.get("policies")?.body);
    if (saved.success) this.board.policies = { ...policyDefaults, ...saved.data };
  }

  live(machine: string | undefined): LocalEngine | undefined {
    return machine === this.local?.machine ? this.local : undefined;
  }

  /** Short in-memory trace included in app bug reports. */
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

  /** Posts written for later whose time has come. */
  async alarm(): Promise<void> {
    const next = this.board.due();
    if (next !== null) await this.storage.setAlarm(next);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === GITHUB_PATH) return githubWebhook(this, request);
    mcp.ensureMcpSessions(this.storage.sql);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (parts[0] === "mcp" && parts.length === 1) return await mcp.plugin(this, request);
      if (parts[0] === "api") return await routes.api(this, request, parts.slice(1), url);
      if (parts[0] === "v1") return await routes.v1(this, request, parts.slice(1), url);
    } catch (error) {
      if (error instanceof Refusal) return json({ error: error.message }, error.status);
      throw error;
    }
    return json({ error: "not found" }, 404);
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

  /** Bind the home slot to the local engine once it is ready. */
  ensureHome(): void {
    const name = this.appState.homeAgent();
    const current = name ? this.board.agent(name) : undefined;
    if (current && (current.session_id !== reservationID(current.name) || current.working ||
        this.userRecycleInFlight.has(current.session_id))) return;
    if (!this.local) return;
    const { machine } = this.local;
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
      return this.board.machineOf(sid) !== undefined || this.archive.owner(sid) !== undefined ||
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
