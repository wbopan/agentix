// Top-level runner orchestrator: lock, HTTP server, engine pools, Store, Link, background timers, and SIGUSR1/SIGTERM handover.
// Port of runner/runner.py main() + _begin_shutdown().

import { type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { type Server } from "node:http";
import { join } from "node:path";
import { buildRouter } from "./api/routes";
import { type Router } from "./api/router";
import { listen } from "./api/server";
import { agyBinary } from "./engines/agy";
import { claudeAccounts, claudeGateway } from "./engines/claude";
import { codexAccounts } from "./engines/codex";
import { machineName } from "./env/identity";
import { beginShutdown, shuttingDown } from "./env/lifecycle";
import { acquireRunnerLock } from "./env/lock";
import { log, now as nowSec, sleep, STARTED } from "./env/log";
import { AGY_CLI, HOME, PORT, STATE } from "./env/paths";
import { installEnvProxyFetch } from "./env/proxy";
import { Link, startLink } from "./link/index";
import { loadOverlay } from "./overlay";
import { PluginStats } from "./plugins/pluginstats";
import { pluginsEnabled, settleQueuedMessages } from "./plugins/settings";
import { sandboxBackend, type Backend } from "./sandbox/index";
import { Store } from "./store/index";
import { servicesHalt } from "./sync/services";
import { hubRequest, start as startShared } from "./sync/shared";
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
  disableLink?: boolean;
  disableShared?: boolean;
  disableR2?: boolean;
  disableBackground?: boolean;
  hubUrl?: string;
  machine?: string;
  runnerKey?: string;
  sandbox?: Backend;
}

async function bindHttpWithRetry(router: Router, port: number, timeoutMs = 3000): Promise<Server> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      return await listen((req) => router.handle(req), port, "127.0.0.1");
    } catch (e) {
      if (performance.now() >= deadline) throw e;
      await sleep(200);
    }
  }
}

export async function startRunner(opts: StartRunnerOptions = {}): Promise<RunnerInstance> {
  installEnvProxyFetch();
  await loadOverlay();
  const port = opts.port ?? PORT;
  const stateDir = opts.stateDir ?? STATE;
  const agyDir = opts.agyDir ?? AGY_CLI;
  const readOnly = opts.readOnly ?? Boolean(process.env.RUNNER_NO_AGY);
  const machine = opts.machine ?? machineName();

  mkdirSync(stateDir, { recursive: true });

  let lockProc: ChildProcess | null = null;
  if (!readOnly && !opts.skipLock) {
    lockProc = await acquireRunnerLock(port, 3, stateDir);
    if (!lockProc) {
      throw new Error(`another runner holds the runner lock for port ${port}`);
    }
  }

  const backend: Backend = readOnly ? "direct" : (opts.sandbox ?? sandboxBackend());
  const store = new Store({
    agyDir,
    stateDir,
    sandboxBackend: backend,
    readOnly,
    onRegisterBoard: (sid, cwd, engine) => {
      if (!machine) return;
      void hubRequest("/board/register", {
        method: "POST",
        body: JSON.stringify({ machine, session_id: sid, cwd, engine }),
        headers: { "Content-Type": "application/json" },
        timeoutMs: 10_000,
      }).catch((e) => log("board register failed", sid, e));
    },
  });

  const pluginStats = new PluginStats({
    state: stateDir,
    convDirs: [agyDir],
    enabled: () => pluginsEnabled(),
  });

  const agentUse = new AgentUse(join(stateDir, "usage.db"), [agyDir]);

  const router = buildRouter({
    store,
    pluginStats,
    agentUse,
    startedAt: STARTED,
    machineName: machine,
    readOnly,
  });

  let server: Server;
  try {
    server = await bindHttpWithRetry(router, port);
  } catch (e) {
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
      await store.pools.start();
      if (agyBinary()) {
        try { store.pools.getAgy(HOME); } catch (e) { log("agy warm failed", e); }
        warmAgyUsage();
      }
      store.startReleaseLoop();
      store.pools.startUpdater();
    }
  }

  store.startPump();
  if (!opts.disableBackground) {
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

  let shutting = false;
  const shutdown = async (reason: string, full: boolean): Promise<void> => {
    if (shutting) return;
    shutting = true;
    log(`${reason}: detaching engine hosts${full ? " and flushing state" : " (in-place restart)"}`);
    beginShutdown();
    store.events.close();
    store.stopTimers();
    pluginStats.stop();
    agentUse.stop();
    if (stopKeepalive) stopKeepalive();
    if (sharedStop) sharedStop();
    if (link) link.halt();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    });

    store.pools.detachAll();
    try { store.savePending(); } catch { /* ignore */ }
    try { store.telemetry.close(); } catch { /* ignore */ }

    if (full) {
      await servicesHalt(true);
    }

    if (r2State.enabled && !opts.disableR2) {
      if (full) {
        await r2State.runBeforeExit();
        await r2State.flush(90_000);
      } else {
        r2State.abortWaits();
        r2State.markInPlaceRestart();
      }
    }
    try { lockProc?.kill(); } catch { /* ignore */ }
  };

  return { port, store, router, server, pluginStats, agentUse, link, shutdown };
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
    void inst.shutdown(reason, full).finally(() => process.exit(0));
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
