// Top-level runner orchestrator: lock, HTTP server, engine pools, Store, Link, background timers, and SIGUSR1/SIGTERM handover.
// Port of runner/runner.py main() + _begin_shutdown().

import { type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { type Server } from "node:http";
import { join } from "node:path";
import { json } from "./api/http";
import { buildRouter } from "./api/routes";
import { type Router } from "./api/router";
import { listen, type ApiHandler } from "./api/server";
import { type EngineProcess } from "./acp/engine";
import { agyBinary } from "./engines/agy";
import { claudeAccounts, claudeGateway } from "./engines/claude";
import { codexAccounts } from "./engines/codex";
import { machineName } from "./env/identity";
import { beginShutdown, shuttingDown } from "./env/lifecycle";
import { acquireRunnerLock, adoptRunnerLock } from "./env/lock";
import { log, now as nowSec, sleep, STARTED } from "./env/log";
import { AGY_CLI, HOME, PORT, STATE } from "./env/paths";
import { installEnvProxyFetch } from "./env/proxy";
import { clearOrphanedNudges } from "./link/progress";
import { Link, startLink } from "./link/index";
import { loadOverlay } from "./overlay";
import { PluginStats } from "./plugins/pluginstats";
import { pluginsEnabled, settleQueuedMessages } from "./plugins/settings";
import { sandboxBackend, type Backend } from "./sandbox/index";
import { Store } from "./store/index";
import { servicesHalt } from "./sync/services";
import { start as startShared } from "./sync/shared";
import { r2State } from "./sync/state";
import { AgentUse } from "./usage/agentuse";
import { startOauthKeepalive, warmAgyUsage } from "./usage/probes";

export interface RunnerInstance {
  readonly port: number;
  readonly store: Store;
  readonly router: Router;
  readonly server: Server;
  readonly pluginStats: PluginStats;
  readonly agentUse: AgentUse;
  readonly link: Link | null;
  shutdown(reason: string, full: boolean): Promise<void>;
}

export interface StartRunnerOptions {
  port?: number;
  stateDir?: string;
  agyDir?: string;
  readOnly?: boolean;
  skipLock?: boolean;
  runnerLockFd?: number;
  disableLink?: boolean;
  disableShared?: boolean;
  disableR2?: boolean;
  disableBackground?: boolean;
  hubUrl?: string;
  machine?: string;
  runnerKey?: string;
  sandbox?: Backend;
  onHostReplaced?: (engine: EngineProcess) => void;
}

async function bindHttpWithRetry(handle: ApiHandler, port: number, timeoutMs = 3000): Promise<Server> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      return await listen(handle, port, "127.0.0.1");
    } catch (e) {
      if (performance.now() >= deadline) throw e;
      await sleep(200);
    }
  }
}

export async function startRunner(opts: StartRunnerOptions = {}): Promise<RunnerInstance> {
  const stateDir = opts.stateDir ?? STATE;
  if (opts.runnerLockFd !== undefined) adoptRunnerLock(stateDir, opts.runnerLockFd);
  installEnvProxyFetch();
  await loadOverlay();
  const port = opts.port ?? PORT;
  const agyDir = opts.agyDir ?? AGY_CLI;
  const readOnly = opts.readOnly ?? Boolean(process.env.RUNNER_NO_AGY);
  const machine = opts.machine ?? machineName();

  if (!readOnly) mkdirSync(stateDir, { recursive: true });

  let lockProc: ChildProcess | null = null;
  if (!readOnly && !opts.skipLock) {
    if (opts.runnerLockFd === undefined) {
      lockProc = await acquireRunnerLock(stateDir);
      if (!lockProc) throw new Error(`another runner holds the runner lock for ${stateDir}`);
    }
    clearOrphanedNudges(stateDir);
  }

  const backend: Backend = readOnly ? "direct" : (opts.sandbox ?? sandboxBackend());
  let handleHostReplaced: ((engine: EngineProcess) => void) | null = null;
  const store = new Store({
    agyDir,
    stateDir,
    sandboxBackend: backend,
    readOnly,
    onHostReplaced: (engine) => handleHostReplaced?.(engine),
  });

  const pluginStats = new PluginStats({
    state: stateDir,
    readOnly,
    convDirs: [agyDir],
    enabled: () => pluginsEnabled(),
  });

  const agentUse = new AgentUse(join(stateDir, "usage.db"), [agyDir], undefined, undefined, undefined, readOnly);

  const router = buildRouter({
    store,
    pluginStats,
    agentUse,
    startedAt: STARTED,
    machineName: machine,
    readOnly,
  });

  let server: Server | undefined;
  let accepting = false;
  try {
    // Claim the port before displacing any host client. Serve only after adoption.
    server = await bindHttpWithRetry(async req => {
      if (!accepting) return json(503, { error: "Runner is starting" });
      if (readOnly && req.method !== "GET") return json(403, { error: "Runner is read-only" });
      return router.handle(req);
    }, port);
    if (!readOnly && !opts.disableBackground) await store.pools.start();
  } catch (e) {
    server?.close();
    store.pools.detachAll();
    try { lockProc?.kill(); } catch { /* ignore */ }
    throw e;
  }

  let stopKeepalive: (() => void) | null = null;
  let link: Link | null = null;
  let sharedStop: (() => void) | null = null;

  if (!readOnly) {
    log("sandbox:", backend);
    settleQueuedMessages();
    if (!opts.disableBackground) {
      if (agyBinary()) {
        try { store.pools.getAgy(HOME); } catch (e) { log("agy warm failed", e); }
        warmAgyUsage();
      }
      store.startReleaseLoop();
      store.pools.startUpdater();
    }
  }

  store.startPump();
  accepting = true;
  if (!readOnly && !opts.disableBackground) {
    pluginStats.start();
    agentUse.start();
  }

  if (!readOnly) {
    if (existsSync(join(HOME, ".config", "agentix", "runner.key")) || Boolean(opts.runnerKey)) {
      store.notifications.pushViaSwarmd = true;
      if (opts.hubUrl) store.notifications.pushHub = opts.hubUrl;
      if (opts.runnerKey) store.notifications.pushKey = opts.runnerKey;
      if (opts.machine) store.notifications.pushMachine = opts.machine;
    }
    if (!opts.disableR2) {
      r2State.beforeExit.push(async () => {
        for (const acc of claudeAccounts()) {
          if (!claudeGateway(acc) && !acc.auth.token_file && acc.auth.dir && existsSync(acc.auth.dir)) {
            try { await r2State.saveFolder(acc.auth.dir); } catch (e) { log("claude oauth save failed", acc.id, e); }
          }
        }
        for (const acc of codexAccounts()) {
          if (acc.auth.kind === "codex-oauth-dir" && acc.auth.dir && existsSync(acc.auth.dir)) {
            try { await r2State.saveFolder(acc.auth.dir, ["auth.json"]); } catch (e) { log("codex oauth save failed", acc.id, e); }
          }
        }
      });
      r2State.start(store.stateBridge());
    }
    if (!opts.disableLink) {
      link = startLink(store, router, {
        onHandoff: () => exitAfter(shutdown("handoff", true)),
        machine: opts.machine,
        key: opts.runnerKey,
        hubUrl: opts.hubUrl,
        stateDir,
        enableServices: !opts.disableBackground,
        enableR2: !opts.disableR2,
        enableMirror: !opts.disableBackground,
      });
    }
    if (!opts.disableShared) {
      const sharedAc = new AbortController();
      const sh = startShared({ signal: sharedAc.signal });
      if (sh) sharedStop = () => sharedAc.abort();
    }
    if (!opts.disableBackground) {
      stopKeepalive = startOauthKeepalive();
    }
  }

  const stop = async (reason: string, full: boolean): Promise<void> => {
    accepting = false;
    const handoff = reason === "handoff" ? link : null;
    const timeout = handoff ? await handoff.drainTurns() : 90_000;
    log(`${reason}: detaching engine hosts${full ? " and flushing state" : " (in-place restart)"}`);
    beginShutdown();
    store.events.close();
    store.stopTimers();
    pluginStats.stop();
    agentUse.stop();
    if (stopKeepalive) stopKeepalive();
    if (sharedStop) sharedStop();
    link?.halt(Boolean(handoff));

    await new Promise<void>((resolve) => {
      server!.close(() => resolve());
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    });

    store.pools.detachAll();
    const pendingSaved = readOnly || store.savePending();
    try { store.telemetry.close(); } catch { /* ignore */ }

    if (full) {
      await servicesHalt(true);
    }

    if (!readOnly && r2State.enabled && !opts.disableR2) {
      if (full) {
        await r2State.runBeforeExit();
        if (!await r2State.flush(timeout)) throw new Error("State flush failed");
      } else {
        await r2State.abortWaits();
        if (!r2State.markInPlaceRestart()) throw new Error("In-place restart requires a fresh state restore");
      }
    }
    if (!pendingSaved) throw new Error("Pending message save failed");
    await handoff?.acknowledgeHandoff();
  };

  let stopping: Promise<void> | undefined;
  const shutdown = (reason: string, full: boolean) => stopping ??= stop(reason, full).finally(() => {
    try { lockProc?.kill(); } catch { /* ignore */ }
  });

  handleHostReplaced = (engine) => {
    if (opts.onHostReplaced) {
      opts.onHostReplaced(engine);
      return;
    }
    if (readOnly || shuttingDown()) return;
    log(`${engine.kind} acp host replaced unexpectedly (${engine.cwd}); shutting down in-place`);
    exitAfter(shutdown("replaced", false));
  };
  const displaced = store.pools.allHosts().find((h) => h.wasReplaced);
  if (displaced) handleHostReplaced(displaced);

  return { port, store, router, server, pluginStats, agentUse, link, shutdown };
}

function exitAfter(shutdown: Promise<void>): void {
  void shutdown.then(() => process.exit(0), error => {
    log("shutdown failed", error);
    process.exit(1);
  });
}

export async function runRunner(): Promise<void> {
  log("runner starting on", PORT, "at", Math.trunc(nowSec()));
  let inst: RunnerInstance;
  try {
    inst = await startRunner();
  } catch (e: unknown) {
    log("runner startup failed:", e instanceof Error ? e.message : e);
    process.exit(1);
  }

  const onSig = (reason: string, full: boolean) => {
    exitAfter(inst.shutdown(reason, full));
  };
  process.on("SIGTERM", () => onSig("SIGTERM", true));
  process.on("SIGINT", () => onSig("SIGINT", true));
  process.on("SIGUSR1", () => onSig("SIGUSR1", false));

  // Keep process alive until shutdown completes.
  await new Promise<void>(() => {
    /* exited via signal handler */
  });
}

export { shuttingDown, existsSync };
