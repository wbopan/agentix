// The local engine dispatches board turns and reports transcript changes to the Hub.

import { applyPolicies } from "../policies";
import { existsSync } from "node:fs";
import { type EngineInfo, type HubMessage, type RunnerMessage } from "@agentix/protocol";
import { shuttingDown } from "../env/lifecycle";
import { log } from "../env/log";
import { STATE } from "../env/paths";
import { type RunnerEvent } from "../events";
import { BusyError } from "../store/errors";
import { type Store } from "../store/index";
import { servicesConnected, startServices } from "../sync/services";
import { type Item } from "../transcript/shape";
import { sessionInfo } from "../usage/info";
import {
  BOOTSTRAP_PATH,
  identify,
  buildOfferedEngines,
  HaltedError,
  postEngineFor,
  RecycleBusyError,
  resolveTurnCwd,
  runBootstrapRefresh,
  isFinishedClose,
  isLocalWake,
  localWakeFrame,
  ownTurnState,
  stepFrame,
  stepVersion,
  stepText,
  type TurnState,
} from "./env-ops";
import { Progress } from "./progress";
import { BoardTitles } from "./titles";

export { stepText };

export interface LinkOptions {
  enableServices?: boolean;
  stateDir?: string;
}

export class Link {
  private readonly enableServices: boolean;
  private readonly stateDir: string;

  readonly turns = new Map<string, TurnState>();
  readonly own = new Map<string, TurnState>();
  private lastEnded = new Map<string, number>();
  private offered: Record<string, EngineInfo> = {};

  private haltedFlag = false;
  private swarmdRecycle = false;
  private progress = new Map<string, Progress>();
  private titles = new BoardTitles();
  private modelsSeen = new Map<string, string>();
  private heldSeen = new Set<string>();

  private followWaiters = new Map<string, Set<() => void>>();
  private unsubEvents: (() => void) | null = null;
  private boardCheckScheduled = false;
  private reconcileRunning = false;
  private reconcilePending = false;
  private reconcileVersion: number | null = null;

  constructor(
    private readonly store: Store,
    opts: LinkOptions = {},
  ) {
    this.enableServices = opts.enableServices ?? true;
    this.stateDir = opts.stateDir ?? STATE;
  }

  get halted(): boolean {
    return this.haltedFlag || shuttingDown();
  }

  halt(): void {
    this.haltedFlag = true;
    for (const tracker of this.progress.values()) tracker.close();
    if (this.unsubEvents) {
      this.unsubEvents();
      this.unsubEvents = null;
    }
    for (const set of this.followWaiters.values()) for (const fn of set) fn();
    this.followWaiters.clear();
  }

  private localReceive?: (message: RunnerMessage) => void;

  async prepareLocal(receive: (message: RunnerMessage) => void) {
    this.localReceive = receive;
    const hello = await this.buildHello();
    this.heldSeen = new Set(hello.held ?? []);
    return hello;
  }

  activateLocal(): void {
    if (this.enableServices) {
      startServices();
      servicesConnected();
    }
    this.startEventWatch();
    void this.syncBoardState();
  }

  sendMessage(msg: RunnerMessage): void {
    if (this.halted) return;
    this.localReceive?.(msg);
  }

  readySlots?: Set<string>;

  engines(): Record<string, EngineInfo> {
    return buildOfferedEngines(this.store.allEnginesMeta().filter(e => !this.readySlots || this.readySlots.has(e.id)));
  }

  refreshEngines(): void {
    const engines = this.engines();
    if (JSON.stringify(engines) === JSON.stringify(this.offered)) return;
    this.sendMessage({ type: "engines", engines });
    this.offered = engines;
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

  ensureOwnTurn(sid: string, pollTs: number | null = null, fromWatch = false): void {
    if (this.halted || !sid) return;
    if (pollTs !== null && (this.lastEnded.get(sid) || 0) >= pollTs) return;
    for (const t of this.turns.values()) if (t.sessionId === sid) return;
    if (this.own.has(sid)) return;
    this.own.set(sid, { sessionId: sid, recycleFrom: null, fromWatch, adopted: false, cancelled: false });
    void this.runOwnTurn(sid);
  }

  handleHubMessage(m: HubMessage): void {
    if (m.type === "progress") return this.progress.get(m.session)?.event(m.event);
    switch (m.type) {
      case "config":
        if (m.name === "environment") this.reconcileEnvironment(m.version);
        if (m.name === "policies" && applyPolicies(m.body)) this.refreshEngines();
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
      case "whose":
        this.sendMessage(identify(this.store, this.turns, m));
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
      const { hasActiveUserTurn, start, pendingWake } = ownTurnState(s, items);
      const effectiveAdopted = adopted || (fromWatch && !hasActiveUserTurn);
      emit({ type: "own_turn", ...(effectiveAdopted ? { adopted: true } : {}) });
      sentOwnTurn = true;
      const seen = new Map<string, string>();
      for (const it of items.slice(0, start)) seen.set(it.id, stepVersion(it));
      // Report a pending callback before follow waits. An error or interim text
      // after the callback does not close it.
      if (pendingWake) {
        emit(localWakeFrame(sid, pendingWake));
        seen.set(pendingWake.id, stepVersion(pendingWake));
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
          const cwd = resolveTurnCwd(m.cwd, m.repo);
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
        const cwd = resolveTurnCwd(m.cwd, m.repo);
        given = true;
        const made = await this.store.newSession({
          cancelled: () => turn.cancelled,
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
