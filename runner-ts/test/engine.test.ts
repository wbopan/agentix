// The engine host and the runner's side of it, with real processes and sockets: a fake ACP engine under the TS host,
// and the same client against the Python runner's agyhost.py (either runner must adopt either host).
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { EngineListener, EngineProcess, EngineSpec, pidAlive } from "../src/acp/engine";

const FAKE = resolve(__dirname, "fixtures/fake-acp.mjs");
const PY_HOST = resolve(__dirname, "../../runner/agyhost.py");
const hosts: number[] = [];
afterEach(() => { for (const p of hosts.splice(0)) { try { process.kill(p, "SIGTERM"); } catch { /* gone */ } } });

function listener() {
  const events: { notes: [string, any][]; done: string[]; exits: number } = { notes: [], done: [], exits: 0 };
  const l: EngineListener = {
    notify: (_e, m, p) => events.notes.push([m, p]),
    request: async (_e, m) => (m === "session/request_permission" ? { outcome: { outcome: "selected", optionId: "allow" } } : {}),
    promptDone: (_e, sid) => events.done.push(sid),
    exited: () => { events.exits++; },
  };
  return { l, events };
}

function spec(host: "ts" | "py", socketPath: string, env: NodeJS.ProcessEnv = {}): EngineSpec {
  const dist = inject("dist" as never) as string;
  const argv = host === "ts" ? [process.execPath, join(dist, "agyhost.mjs")] : ["python3", PY_HOST];
  return {
    kind: "claude", cwd: tmpdir(), account: "claude-code", socketPath,
    home: dirname(socketPath), stateDir: join(dirname(socketPath), "state"),
    spawnHost: () => ({ argv: [...argv, tmpdir(), socketPath, process.execPath, FAKE], env: { ...process.env, ...env }, cwd: tmpdir() }),
  };
}

const sockPath = () => join(mkdtempSync(join(tmpdir(), "eh-")), "e.sock");

describe.each(["ts", "py"] as const)("engine under the %s host", (host) => {
  it("starts the host, initializes, prompts and streams updates", async () => {
    const { l, events } = listener();
    const e = new EngineProcess(spec(host, sockPath()), l);
    e.start();
    const s = await e.call("session/new", { cwd: tmpdir(), mcpServers: [] });
    hosts.push(e.hostPid!);
    expect(s.sessionId).toMatch(/^fake-/);
    expect(e.caps).toEqual({ image: true });
    const r = await e.call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(r.stopReason).toBe("end_turn");
    expect(events.notes.filter(([m]) => m === "session/update").length).toBe(3);
    e.detach();
  });

  it("answers the engine's own requests", async () => {
    const { l, events } = listener();
    const e = new EngineProcess(spec(host, sockPath()), l);
    e.start();
    const s = await e.call("session/new", {});
    hosts.push(e.hostPid!);
    await e.call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "ASK" }] });
    const first = events.notes[0][1].update.content.text;
    expect(first).toContain('"optionId":"allow"');
    e.detach();
  });

  it("hands a running prompt to the next runner and reports it done", async () => {
    const path = sockPath();
    const a = listener();
    const old = new EngineProcess(spec(host, path, { FAKE_STEP_MS: "100", FAKE_CHUNKS: "10" }), a.l);
    old.start();
    const s = await old.call("session/new", {});
    hosts.push(old.hostPid!);
    const enginePid = old.pid!;
    const running = old.call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] });
    await new Promise((r) => setTimeout(r, 150));
    old.detach();
    await expect(running).rejects.toThrow(/handed to the next runner/);
    const b = listener();
    const next = new EngineProcess(spec(host, path), b.l);
    next.start();
    await next.ready.wait(10_000);
    expect(next.pid).toBe(enginePid);
    expect(Object.keys(next.activePrompts)).toEqual([s.sessionId]);
    expect(Object.keys(next.adopted)).toEqual([s.sessionId]);
    for (let i = 0; i < 40 && !b.events.done.length; i++) await new Promise((r) => setTimeout(r, 100));
    expect(b.events.done).toEqual([s.sessionId]);
    expect(pidAlive(enginePid)).toBe(true);
    next.detach();
  });

  it("reports inherited completion even while the successor has its own prompt", async () => {
    const path = sockPath();
    const old = new EngineProcess(spec(host, path, { FAKE_SLOW_MS: "1000" }), listener().l);
    old.start();
    const { sessionId } = await old.call<{ sessionId: string }>("session/new", {});
    hosts.push(old.hostPid!);
    const inherited = old.call("session/prompt", { sessionId, prompt: [{ text: "SLOW" }] });
    await new Promise(r => setTimeout(r, 100));
    old.detach();
    await expect(inherited).rejects.toThrow(/handed to the next runner/);
    const { l, events } = listener();
    const next = new EngineProcess(spec(host, path), l);
    next.start();
    await next.ready.wait(10_000);
    expect(Object.keys(next.activePrompts)).toEqual([sessionId]);
    await next.call("session/prompt", { sessionId, prompt: [{ text: "busy2" }] });
    expect(events.done).toEqual([sessionId]);
    next.detach();
  });

  it("starts the engine again after it dies", async () => {
    const { l, events } = listener();
    const e = new EngineProcess(spec(host, sockPath()), l);
    e.start();
    await e.call("session/new", {});
    const first = e.pid!;
    process.kill(first, "SIGKILL");
    for (let i = 0; i < 100 && !(e.pid && e.pid !== first && e.ready.isOpen); i++) await new Promise((r) => setTimeout(r, 100));
    expect(events.exits).toBe(1);
    expect(e.pid).not.toBe(first);
    hosts.push(e.hostPid!);
    await e.call("session/new", {});
    e.detach();
  });
});

describe("mixed hosts", () => {
  it("a TS runner adopts a host the Python runner started, and the other way round", async () => {
    for (const [first, second] of [["py", "ts"], ["ts", "py"]] as const) {
      const path = sockPath();
      const a = new EngineProcess(spec(first, path), listener().l);
      a.start();
      const s = await a.call("session/new", {});
      hosts.push(a.hostPid!);
      a.detach();
      // The second spec would start its own host only if no host listened: it must find the first one.
      const b = new EngineProcess(spec(second, path), listener().l);
      b.start();
      await b.ready.wait(10_000);
      expect(b.pid).toBe(a.pid);
      expect(Object.keys(b.adopted)).toEqual([s.sessionId]);
      b.detach();
    }
  });
});

it("rechecks a legacy AGY host only after a sibling prompt finishes", async () => {
  const path = sockPath();
  const legacy = resolve(__dirname, "fixtures/legacy-host.py");
  const host: EngineSpec = {
    kind: "agy", cwd: tmpdir(), home: dirname(path), account: "antigravity", socketPath: path,
    stateDir: join(dirname(path), "state"),
    spawnHost: () => ({
      argv: ["python3", "-B", legacy, tmpdir(), path, process.execPath, FAKE],
      cwd: tmpdir(), env: { PATH: process.env.PATH, HOME: dirname(path), FAKE_SLOW_MS: "1000" },
    }),
  };
  const old = new EngineProcess(host, listener().l);
  old.start();
  const { sessionId } = await old.call<{ sessionId: string }>("session/new", {});
  hosts.push(old.hostPid!);
  const sibling = await old.call<{ sessionId: string }>("session/new", {});
  const inherited = old.call("session/prompt", { sessionId, prompt: [{ text: "SLOW" }] });
  await new Promise(r => setTimeout(r, 100));
  old.detach();
  await expect(inherited).rejects.toThrow(/handed to the next runner/);
  const { l, events } = listener();
  const next = new EngineProcess(host, l);
  next.start();
  await next.ready.wait(10_000);
  expect(next.hello?.inherited_prompt_done).toBeUndefined();
  expect(Object.keys(next.activePrompts)).toEqual([sessionId]);
  const generation = next.generation;
  const local = next.call("session/prompt", { sessionId, prompt: [{ text: "busy2" }] });
  await new Promise(r => setTimeout(r, 1300));
  const other = next.call("session/prompt", { sessionId: sibling.sessionId, prompt: [{ text: "SLOW" }] });
  await local;
  expect(events.done).toEqual([]);
  await expect(other).resolves.toMatchObject({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(events.done).toEqual([sessionId]));
  expect(next.hostPid).toBe(old.hostPid);
  expect(next.pid).toBe(old.pid);
  expect(next.activePrompts).toEqual({});
  expect(next.generation).toBe(generation);
  next.detach();
});
