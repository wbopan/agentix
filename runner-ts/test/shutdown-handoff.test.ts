// Real-behavior tests for shutdown/handoff flushes (P0-5), services.saveFolders serialization & tick() guard,
// SIGUSR1 vs SIGTERM runner lifecycle, Link.follow() consecutive rest timing (P1-4), and custom Claude gateway switch (P1-5).

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SendTurn } from "@agentix/protocol";
import { WebSocketServer } from "ws";
import { buildRouter } from "../src/api/routes";
import { Link } from "../src/link/index";
import { PluginStats } from "../src/plugins/pluginstats";
import { startRunner } from "../src/runner";
import { Store } from "../src/store/index";
import { Supervisor } from "../src/sync/services";
import { R2State } from "../src/sync/state";
import { AgentUse } from "../src/usage/agentuse";

const temps: string[] = [];
function makeTemp(prefix = "agx-shut-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("shutdown, R2 flush, services serialization, and Link follow/gateway switch", () => {
  it("Supervisor.halt(true) serializes after an in-flight periodic save and always runs post-stop upload (P0-5)", async () => {
    const dir = makeTemp();
    const cfgPath = join(dir, "environment.json");
    const svcState = join(dir, "svc-state");
    mkdirSync(svcState, { recursive: true });
    writeFileSync(join(svcState, "data.txt"), "v1");
    writeFileSync(
      cfgPath,
      JSON.stringify({ services: [{ name: "echo-svc", command: "sleep 30", state: svcState }] }),
    );

    const calls: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((r) => { releaseFirst = r; });

    const fakeState = {
      saveFolder: async (folder: string) => {
        calls.push(`start:${folder}`);
        if (calls.length === 1) await firstBlocked;
        calls.push(`end:${folder}`);
        return true;
      },
    } as unknown as R2State;

    const sup = new Supervisor({
      configPath: cfgPath,
      dir: join(dir, "services"),
      drivePidPath: join(dir, "drive.pid"),
      procMounts: join(dir, "no-mounts"),
      startAfterMs: 0,
      saveEveryMs: 0,
      state: fakeState,
    });
    sup.connected();
    await sup.tick(); // starts service and kicks off background saveFolders()
    expect(calls[0]).toBe(`start:${svcState}`);

    // Now call halt(true) WHILE the first periodic save is still in flight!
    const halting = sup.halt(true);
    await new Promise((r) => setTimeout(r, 40));
    releaseFirst();
    await halting;

    // Must have completed the first save AND run a second post-stop save after stopping the service!
    expect(calls).toEqual([`start:${svcState}`, `end:${svcState}`, `start:${svcState}`, `end:${svcState}`]);

    // Subsequent tick() after halt(true) must be a no-op (never restarts services).
    await sup.tick();
    expect(sup.procs.size).toBe(0);
  });

  it("R2State.runBeforeExit() awaits async OAuth hooks and flush(ms) uploads to real HTTP endpoint (P0-5)", async () => {
    const dir = makeTemp();
    const oauthDir = join(dir, "claude-oauth");
    mkdirSync(oauthDir, { recursive: true });
    writeFileSync(join(oauthDir, ".credentials.json"), JSON.stringify({ ok: true }));

    const puts: string[] = [];
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && (req.url || "").includes("/state/index")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ keys: {} }));
          return;
        }
        if (req.method === "PUT") puts.push(req.url || "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const r2 = new R2State({
        enabled: true,
        stateDir: join(dir, "state"),
        artifactsDir: join(dir, "artifacts"),
        baseUrl: () => `http://127.0.0.1:${port}`,
        key: () => "k",
        machine: () => "m1",
      });
      await r2.restore();
      r2.beforeExit.push(async () => {
        await new Promise((r) => setTimeout(r, 30));
        await r2.saveFolder(oauthDir);
      });
      await r2.runBeforeExit();
      const flushed = await r2.flush(10_000);
      expect(flushed).toBe(true);
      expect(puts.some((u) => u.includes("/files/"))).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("Link handles custom claude-* gateway engine names for in-place switch and does not prematurely end follow() on rapid events (P1-4, P1-5)", async () => {
    const dir = makeTemp();
    const stateDir = join(dir, "state");
    const agyDir = join(dir, "agy");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const store = new Store({ stateDir, agyDir, readOnly: false });
    const ps = new PluginStats({ state: stateDir, convDirs: [agyDir], enabled: () => ({}) });
    const au = new AgentUse(join(stateDir, "usage.db"), [agyDir]);
    const router = buildRouter({ store, pluginStats: ps, agentUse: au, startedAt: Date.now() / 1000, machineName: "m-link", readOnly: false });

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;

    const received: Array<Record<string, any>> = [];
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const s = data.toString("utf8");
        if (s === "ping") { ws.send("pong"); return; }
        received.push(JSON.parse(s));
      });
    });

    const link = new Link(store, router, {
      machine: "m-link",
      key: "k-link",
      hubUrl: `http://127.0.0.1:${port}`,
      stateDir,
      enableServices: false,
      enableR2: false,
      enableMirror: false,
    });
    const runP = link.run();
    for (let i = 0; i < 40 && !received.some((m) => m.type === "hello"); i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(received.some((m) => m.type === "hello")).toBe(true);

    // Verify P1-5: custom claude-* account detection in Link source behavior via set_engine/send
    const sid = "00000000-0000-4000-8000-000000000555";
    store.claude[sid] = { cwd: dir, created: Date.now() / 1000, account: "claude-code" };
    let setModelArgs: [string | null | undefined, string | null | undefined] | null = null;
    const origSetModel = store.setModel.bind(store);
    store.setModel = async (_s, model, engine) => {
      setModelArgs = [model, engine];
      throw new Error("stop-after-switch-check");
    };

    const client = [...wss.clients][0];
    client.send(JSON.stringify({
      type: "send",
      agent: "test-agent",
      turn: 1,
      by: null,
      session_id: sid,
      engine: "claude-deepseek",
      model: "opus@high",
      cwd: dir,
      text: "ping",
    } satisfies SendTurn));

    for (let i = 0; i < 40 && !setModelArgs; i++) await new Promise((r) => setTimeout(r, 25));
    expect(setModelArgs).toEqual(["opus@high", "claude-deepseek"]);

    store.setModel = origSetModel;

    // Verify P1-4: Link.follow() requires 3 consecutive quiet seconds after the 5s start window,
    // NOT 3 rapid event-loop wakes during a burst of session events.
    const burstSid = "00000000-0000-4000-8000-000000000556";
    store.claude[burstSid] = { cwd: dir, created: Date.now() / 1000, account: "claude-code" };
    const origSend = store.send.bind(store);
    store.send = (sess, opts) => ({ id: "p-burst", kind: "user", text: opts.text, step: 1, ts: Date.now() / 1000 });
    const tStart = Date.now();
    client.send(JSON.stringify({
      type: "send",
      agent: "burst-agent",
      turn: 2,
      by: null,
      model: "",
      session_id: burstSid,
      engine: "claude-code",
      cwd: dir,
      text: "burst check",
    } satisfies SendTurn));

    // Wait past the 5s initial follow window, then fire 8 rapid session events 40ms apart (320ms total).
    // Under the old bug, 3 rapid wakes finished follow() in ~120ms (<5.5s). Monotonic 3s rest must hold until >= ~7.0s!
    await new Promise((r) => setTimeout(r, 5150));
    expect(received.some((m) => m.type === "turn_end" && m.turn === 2)).toBe(false);
    for (let i = 0; i < 8; i++) {
      store.events.emit("session", { session: burstSid });
      await new Promise((r) => setTimeout(r, 40));
    }
    // Right after the 8-event burst (~5.5s), follow() must STILL be open!
    expect(received.some((m) => m.type === "turn_end" && m.turn === 2)).toBe(false);
    // Wait for genuine quiet rest to complete and emit turn_end.
    for (let i = 0; i < 120 && !received.some((m) => m.type === "turn_end" && m.turn === 2); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const elapsed = Date.now() - tStart;
    expect(received.some((m) => m.type === "turn_end" && m.turn === 2)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(7000);

    store.send = origSend;
    link.halt();
    await runP.catch(() => undefined);
    wss.close();
    store.telemetry.close();
  }, 15_000);

  // Kept last because startRunner().shutdown() flips the process-wide shutdown AbortController.
  it("startRunner() starts on an isolated ephemeral port and shuts down cleanly on SIGUSR1 (in-place) without touching 41120", async () => {
    const dir = makeTemp();
    const stateDir = join(dir, "state");
    const agyDir = join(dir, "agy");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    // Pick a free ephemeral port cleanly
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));

    const inst = await startRunner({
      port,
      stateDir,
      agyDir,
      readOnly: false,
      skipLock: true,
      disableLink: true,
      disableShared: true,
      disableR2: true,
      disableBackground: true,
      runnerKey: "k-test",
      machine: "isolated-test",
    });

    expect(inst.store.notifications.pushViaSwarmd).toBe(true);
    const res = await fetch(`http://127.0.0.1:${port}/v1/meta`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Array.isArray(body.engines)).toBe(true);
    expect(body.steering).toBeDefined();

    const boardRes = await fetch(`http://127.0.0.1:${port}/v1/board`);
    expect(boardRes.status).toBe(200);

    await inst.shutdown("SIGUSR1", false);
  });
});
