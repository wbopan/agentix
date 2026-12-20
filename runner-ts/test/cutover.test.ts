// Real CLI processes, isolated homes and ephemeral loopback ports. Only the ACP provider is a fixture.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as tcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { describe, expect, inject, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { EngineProcess } from "../src/acp/engine";
import { connectViaProxy } from "../src/link/tunnel";
import { R2State } from "../src/sync/state";
import { socketRoot } from "../src/env/paths";

const dist = inject("dist" as never) as string;
const node = process.execPath;
const wait = { timeout: 5000 };

async function listen(server: Server | ReturnType<typeof tcpServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  return (server.address() as { port: number }).port;
}

async function port() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const n = (server.address() as { port: number }).port;
  await new Promise<void>(r => server.close(() => r()));
  return n;
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), "ax-"));
  const state = join(home, ".local/share/agentix");
  const config = join(home, ".config/agentix");
  const log = join(home, "calls");
  for (const dir of [state, config]) mkdirSync(dir, { recursive: true });
  const socketPath = join(socketRoot(state), "claude-acp.sock");
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH, AGENTIX_SANDBOX: "direct", FAKE_LOG: log, FAKE_RECORD_DONE: "1" };
  let output = "";
  const launch = (args: string[], extra: NodeJS.ProcessEnv = {}, executable = node) => {
    const child = spawn(executable, args, { cwd: home, env: { ...env, ...extra } });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", d => { output += d; });
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    });
    return child;
  };
  async function runner(hub = "", extra: NodeJS.ProcessEnv = {}) {
    if (hub) {
      writeFileSync(join(config, "machine"), "m1");
      writeFileSync(join(config, "runner.key"), "tok");
    }
    const n = await port();
    const base = "http://127.0.0.1:" + n;
    const child = launch([join(dist, "runner.mjs")], { RUNNER_PORT: String(n), AGENTIX_SWARMD_HTTP: hub, ...extra });
    await vi.waitFor(async () => {
      expect(child.exitCode, output).toBeNull();
      expect((await fetch(base + "/v1/sessions")).status).toBe(200);
    }, wait);
    const post = (path: string, body: unknown) => fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { child, base, post };
  }
  async function pythonRunner(hub = "") {
    const n = await port();
    const env: NodeJS.ProcessEnv = { RUNNER_PORT: String(n) };
    if (hub) {
      writeFileSync(join(config, "machine"), "m1");
      writeFileSync(join(config, "runner.key"), "tok");
      env.AGENTIX_SWARMD_HTTP = hub;
      env.AGENTIX_STATE = "r2";
    }
    const child = launch(["-B", "-u", resolve(__dirname, "../../runner/runner.py")], env, "python3");
    const base = "http://127.0.0.1:" + n;
    await vi.waitFor(async () => {
      expect(child.exitCode, output).toBeNull();
      expect((await fetch(base + "/v1/sessions")).status).toBe(200);
    }, wait);
    return { child, base };
  }
  async function engine(py = true, extra: NodeJS.ProcessEnv = {}) {
    const argv = py ? ["python3", resolve(__dirname, "../../runner/agyhost.py")] : [node, join(dist, "agyhost.mjs")];
    const e = new EngineProcess({
      kind: "claude", cwd: home, home, stateDir: state, account: "claude-code", socketPath,
      spawnHost: () => ({ argv: [...argv, home, socketPath, node, resolve(__dirname, "fixtures/fake-acp.mjs")], cwd: home, env: { ...env, ...extra } }),
    }, { notify() {}, request: async () => ({}), promptDone() {}, exited() {} });
    e.start();
    const { sessionId } = await e.call<{ sessionId: string }>("session/new", {});
    const pid = e.hostPid!;
    onTestFinished(() => { e.detach(); try { process.kill(pid); } catch { /* exited */ } });
    writeFileSync(join(state, "claude.json"), JSON.stringify({ [sessionId]: { cwd: home, created: Date.now() / 1000 } }));
    return { e, sessionId };
  }
  return { home, state, socketPath, launch, runner, pythonRunner, engine, log, output: () => output };
}

it("survives Python connect-and-close probes during a turn", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine(false);
  const pending = e.call("session/prompt", { sessionId, prompt: [{ text: "SLOW" }] }).catch(String);
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("SLOW"));
  e.detach();
  await pending;
  execFileSync("python3", ["-c", `
import socket,sys,time
for _ in range(10):
    with socket.socket(socket.AF_UNIX) as s:
        s.connect(sys.argv[1])
    time.sleep(.01)
with socket.socket(socket.AF_UNIX) as s:
    s.settimeout(2)
    s.connect(sys.argv[1])
    hello = s.makefile().readline()
    assert sys.argv[2] in hello and '"active_prompts"' in hello
`, f.socketPath, sessionId]);
  const n = await port();
  writeFileSync(join(f.state, "board.json"), JSON.stringify({ agents: { [sessionId]: "test-agent" } }));
  const python = f.launch(["-B", "-u", resolve(__dirname, "../../runner/runner.py")], { RUNNER_PORT: String(n) }, "python3");
  const api = "http://127.0.0.1:" + n + "/v1";
  await vi.waitFor(async () => {
    const board = await (await fetch(api + "/board")).json() as { working: string[] };
    expect(board.working, f.output()).toContain(sessionId);
  }, wait);
  const cancelled = await fetch(api + "/sessions/" + sessionId + "/cancel", { method: "POST", body: "{}" });
  expect(cancelled.status).toBe(200);
  await vi.waitFor(() => {
    const calls = readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.find(c => c.method === "session/cancel")).toMatchObject({ pid: e.pid, params: { sessionId } });
    expect(calls.findIndex(c => c.method === "finished")).toBeGreaterThan(calls.findIndex(c => c.method === "session/cancel"));
  }, wait);
  expect(python.exitCode).toBeNull();
  expect((await fetch("http://127.0.0.1:" + n + "/v1/sessions")).ok).toBe(true);
});

it.each(["restored", "extra", "read-only"])("preserves an active Python turn and its queue (%s)", async mode => {
  const readOnly = mode === "read-only";
  const f = setup();
  const { e, sessionId } = await f.engine();
  const pending = e.call("session/prompt", { sessionId, prompt: [{ text: "SLOW" }] }).catch(String);
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("SLOW"));
  const path = join(f.state, "pending.json");
  const queued = JSON.stringify({ [sessionId]: [{ id: "live1", kind: "user", text: "second", queued: true,
    ts: Date.now() / 1000, ord: 2e9, live: true, _queue: [{ type: "text", text: "second" }] }] });
  writeFileSync(path, queued);
  if (!readOnly) e.detach();
  const { post, child } = await f.runner("", readOnly ? { RUNNER_NO_AGY: "1" } : {});
  if (readOnly) {
    expect((await post("/v1/sessions/" + sessionId + "/messages", { text: "new" })).status).toBe(403);
    expect(await pending).toMatchObject({ stopReason: "end_turn" });
    child.kill("SIGTERM");
    await vi.waitFor(() => expect(child.exitCode).toBe(0), wait);
    expect(readFileSync(path, "utf8")).toBe(queued);
    expect(readFileSync(f.log, "utf8")).not.toContain("second");
  } else {
    await vi.waitFor(() => expect(f.output()).toContain("active 1"), wait);
    const extra = mode === "extra" ? ["third", "fourth"] : [];
    if (mode === "extra") {
      expect((await post("/v1/sessions/" + sessionId + "/messages", { text: "steer" })).status).toBe(202);
      await vi.waitFor(() => {
        const calls = readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(calls.find(c => c.method === "_session/steering")).toMatchObject({ pid: e.pid, params: { sessionId } });
        expect(calls.some(c => c.method === "finished")).toBe(false);
      }, wait);
    }
    for (const text of extra) {
      const response = await post("/v1/sessions/" + sessionId + "/messages", { text, invert: true });
      expect(response.status).toBe(202);
      expect.soft(await response.json()).toMatchObject({ item: { queued: true } });
    }
    const expected = ["SLOW", "second", ...extra];
    await vi.waitFor(() => {
      const calls = readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line))
        .filter(c => c.method === "session/prompt" || c.method === "finished");
      expect(calls.map(c => c.params.sessionId)).toEqual(expected.flatMap(() => [sessionId, sessionId]));
      expect(calls.map(c => c.method === "finished" ? "finished" : JSON.stringify(c.params.prompt)))
        .toEqual(expected.flatMap(text => [expect.stringContaining(text), "finished"]));
    }, wait);
  }
});

it.each(["claude", "codex"])("reports a retired %s account on the session", async engine => {
  const f = setup();
  const account = engine + "-retired";
  writeFileSync(join(f.state, engine + ".json"), JSON.stringify({ chat: { account, cwd: f.home, created: Date.now() / 1000 } }));
  const { child, post, base } = await f.runner();
  expect((await post("/v1/sessions/chat/messages", { text: "hello" })).status).toBe(202);
  await vi.waitFor(async () => {
    expect(child.exitCode, f.output()).toBeNull();
    expect(await (await fetch(base + "/v1/sessions/chat")).text()).toContain(account + " is not configured");
  }, wait);
});

it("registers a direct session at the Node Hub before returning", async () => {
  const f = setup();
  const hub = join(f.home, "hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const url = "http://127.0.0.1:" + n;
  f.launch([hub, "--port", String(n)], { AGENTIX_TOKEN: "tok" });
  await vi.waitFor(async () => expect((await fetch(url + "/health")).ok).toBe(true), wait);
  const { e } = await f.engine();
  e.detach();
  const { post } = await f.runner(url);
  const listAgents = async () => {
    const res = await fetch(url + "/api/agents", { headers: { Authorization: "Bearer tok" } });
    expect(res.status).toBe(200);
    const agents = await res.json() as {
      name: string; session_id: string; machine: string; engine: string; model: string; is_home?: boolean;
    }[];
    return agents.map(({ name, session_id, machine, engine, model, is_home }) =>
      ({ name, session_id, machine, engine, model, is_home }));
  };
  const home = { name: "everything", session_id: "home-everything", machine: "m1", is_home: true };
  await vi.waitFor(async () => expect(await listAgents()).toMatchObject([home]), wait);
  const res = await post("/v1/sessions", { cwd: f.home, engine: "claude-code", model: "m1", text: "first" });
  const body = await res.text();
  expect(res.status, body + f.output()).toBe(200);
  const sid = JSON.parse(body).session.id;
  const agents = await listAgents();
  expect(agents).toHaveLength(2);
  expect(agents.filter(a => a.is_home)).toMatchObject([home]);
  const direct = agents.filter(a => !a.is_home);
  expect(direct, f.output()).toMatchObject([{ session_id: sid, machine: "m1", engine: "claude-code", model: "m1" }]);
  expect(JSON.parse(readFileSync(join(f.state, "board.json"), "utf8")).agents[sid]).toBe(direct[0].name);
});

it("backs off after 409 and 503 upgrades and sends hello on reconnect", async () => {
  const f = setup();
  const srv = createServer((_, res) => res.end("{}"));
  const ws = new WebSocketServer({ noServer: true });
  const attempts: number[] = [];
  let hello = false;
  srv.on("upgrade", (req, socket, head) => {
    attempts.push(Date.now());
    const status = [409, 503][attempts.length - 1];
    if (status) socket.end("HTTP/1.1 " + status + " Busy\r\nContent-Length: 0\r\n\r\n");
    else ws.handleUpgrade(req, socket, head, peer => {
      peer.on("message", data => { if (data.toString().includes('"hello"')) hello = true; });
    });
  });
  onTestFinished(() => { ws.close(); });
  const { child } = await f.runner("http://127.0.0.1:" + await listen(srv));
  await vi.waitFor(() => expect(hello, f.output()).toBe(true), { timeout: 10000 });
  expect(child.exitCode).toBeNull();
  expect(attempts[2] - attempts[0]).toBeGreaterThan(5000);
});

it.each([200, 503])("waits for the final PUT across repeated signals, HTTP %i", async status => {
  const f = setup();
  let uploading = false;
  const srv = createServer((req, res) => {
    req.resume();
    if (req.method === "PUT" && req.url?.endsWith("/test/x.txt")) {
      uploading = true;
      setTimeout(() => res.writeHead(status).end("{}"), 500);
    } else res.end('{"items":[],"keys":{}}');
  });
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const { child } = await f.runner("http://127.0.0.1:" + await listen(srv), { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => expect(f.output()).toContain("connected to ws"), wait);
  mkdirSync(join(f.home, "artifacts/test"), { recursive: true });
  writeFileSync(join(f.home, "artifacts/test/x.txt"), "payload");
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(uploading, f.output()).toBe(true), wait);
  child.kill("SIGINT");
  await delay(100);
  expect(child.exitCode, f.output()).toBeNull();
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(status === 200 ? 0 : 1), wait);
  if (status === 503) {
    expect(f.output()).toContain("HTTP 503 putting artifact test/x.txt");
    expect(f.output()).not.toContain("[object Object]");
  }
});

it.each(["eof", "tls"])("bounds a proxy handshake ending in %s", async mode => {
  const srv = tcpServer(sock => {
    sock.on("error", () => sock.destroy());
    sock.once("data", () => {
      if (mode === "eof") sock.end();
      else sock.write("HTTP/1.1 200 OK\r\n\r\n");
    });
  });
  const proxy = { host: "127.0.0.1", port: await listen(srv) };
  await expect(connectViaProxy(proxy, "hub.test", 443, true, 250)).rejects.toThrow(mode === "eof" ? /closed/ : /timed out/);
}, 2000);

it("does not acknowledge a failed WebSocket handoff", async () => {
  const f = setup();
  let failed = false;
  const srv = createServer((req, res) => {
    req.resume();
    if (req.method === "PUT") {
      failed = true;
      res.writeHead(503);
    }
    res.end('{"items":[]}');
  });
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const frames: string[] = [];
  ws.on("connection", peer => peer.on("message", data => frames.push(String(data))));
  const { child } = await f.runner("http://127.0.0.1:" + await listen(srv), { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => expect(frames.some(frame => frame.includes('"hello"'))).toBe(true), wait);
  mkdirSync(join(f.home, "artifacts/test"), { recursive: true });
  writeFileSync(join(f.home, "artifacts/test/x.txt"), "payload");
  for (const peer of ws.clients) peer.send(JSON.stringify({ type: "handoff" }));
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(1), wait);
  expect(failed).toBe(true);
  expect(frames.join("")).not.toContain("handed_off");
});

it("reports an expired flush deadline and allows a later successful drain", async () => {
  const f = setup();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const srv = createServer(async (req, res) => {
    req.resume();
    await blocked;
    res.end("{}");
  });
  const url = "http://127.0.0.1:" + await listen(srv);
  const artifactsDir = join(f.home, "artifacts");
  mkdirSync(join(artifactsDir, "test"), { recursive: true });
  writeFileSync(join(artifactsDir, "test/x.txt"), "payload");
  const state = new R2State({ enabled: true, stateDir: f.state, artifactsDir, baseUrl: () => url, key: () => "tok", machine: () => "m1" });
  state.syncArtifacts(null);
  try {
    expect(await state.flush(100)).toBe(false);
  } finally {
    release();
  }
  expect(await state.flush(5000)).toBe(true);
});

it.each(["resume", "prompt"])("delivers once across SIGUSR1 during %s", async phase => {
  const f = setup();
  const { e } = await f.engine();
  const host = e.hostPid!;
  const pid = e.pid;
  e.detach();
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ saved: { cwd: f.home, created: Date.now() / 1000 } }));
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const prompts = () => calls().filter(c => c.method === "session/prompt");
  const first = await f.runner();
  if (phase === "resume") process.kill(host, "SIGSTOP");
  try {
    const res = await first.post("/v1/sessions/saved/messages", { text: "SLOW accepted", message_id: "test#222" });
    expect(res.status).toBe(202);
    if (phase === "prompt") await vi.waitFor(() => expect(prompts()).toHaveLength(1), wait);
    else await vi.waitFor(() => {
      const [pending] = JSON.parse(readFileSync(join(f.state, "pending.json"), "utf8")).saved;
      expect(pending.starting).toBe("load");
      expect(pending._queue).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text" })]));
    }, wait);
    first.child.kill("SIGUSR1");
    await vi.waitFor(() => expect(first.child.exitCode, f.output()).toBe(0), wait);
    expect(prompts()).toHaveLength(phase === "resume" ? 0 : 1);
  } finally {
    if (phase === "resume") process.kill(host, "SIGCONT");
  }
  const next = await f.runner();
  await vi.waitFor(() => expect(prompts()).toHaveLength(1), wait);
  expect((await next.post("/v1/sessions/saved/messages", { text: "SLOW accepted", message_id: "test#222" })).status).toBe(202);
  await vi.waitFor(() => expect(calls().some(c => c.method === "finished")).toBe(true), wait);
  await delay(300);
  expect(next.child.exitCode, f.output()).toBeNull();
  expect(prompts()).toMatchObject([{ pid, params: { sessionId: "saved" } }]);
  expect(JSON.stringify(prompts()[0])).toContain("SLOW accepted");
});

it.each([
  ["node", "node"], ["python", "node"], ["node", "python"], ["python", "python"],
])("recovers a lost %s host receipt after completion with a %s successor", async (runtime, successor) => {
  const f = setup();
  const { e, sessionId } = await f.engine(runtime === "python");
  const host = e.hostPid!;
  e.detach();
  const first = await f.runner();
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  process.kill(host, "SIGSTOP");
  try {
    const res = await first.post("/v1/sessions/" + sessionId + "/messages", { text: "receipt", message_id: "test#223" });
    expect(res.status).toBe(202);
    await vi.waitFor(() => {
      const [pending] = JSON.parse(readFileSync(join(f.state, "pending.json"), "utf8"))[sessionId];
      expect(pending._delivery).toMatchObject({ host, id: expect.any(String) });
      expect(pending._queue).toBeDefined();
    }, wait);
    first.child.kill("SIGUSR1");
    await vi.waitFor(() => expect(first.child.exitCode, f.output()).toBe(0), wait);
    expect(calls().some(c => c.method === "session/prompt")).toBe(false);
  } finally {
    process.kill(host, "SIGCONT");
  }
  await vi.waitFor(() => expect(calls().some(c => c.method === "finished")).toBe(true), wait);
  const next = successor === "python" ? await f.pythonRunner() : await f.runner();
  await vi.waitFor(() => expect(readFileSync(join(f.state, "pending.json"), "utf8")).not.toContain("_queue"), wait);
  await delay(300);
  expect(next.child.exitCode, f.output()).toBeNull();
  expect(calls().filter(c => c.method === "session/prompt")).toHaveLength(1);
});

it("keeps an unconfirmed delivery on disk until the Python successor receives hello", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine(false);
  const host = e.hostPid!;
  e.detach();
  const path = join(f.state, "pending.json");
  const delivery = { host, id: "never-submitted" };
  writeFileSync(path, JSON.stringify({ [sessionId]: [{
    id: "live7", kind: "user", message_id: "test#224", text: "recover me", ts: Date.now() / 1000, base: 0,
    ord: 2e9, live: true, _queue: [{ type: "text", text: "recover me" }], _delivery: delivery,
  }] }));
  process.kill(host, "SIGSTOP");
  try {
    await f.pythonRunner();
    await delay(750);
    expect(JSON.parse(readFileSync(path, "utf8"))[sessionId][0]._delivery).toEqual(delivery);
  } finally {
    process.kill(host, "SIGCONT");
  }
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  await vi.waitFor(() => expect(calls().some(c => c.method === "finished")).toBe(true), wait);
  expect(calls().filter(c => c.method === "session/prompt")).toMatchObject([
    { pid: e.pid, params: { sessionId, prompt: [{ text: "recover me" }] } },
  ]);
});

it.each([200, 503])("seals ingress and finishes one handoff after HTTP %i state listing", async status => {
  const f = setup();
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home, created: Date.now() / 1000 } }));
  const puts: string[] = [];
  const srv = createServer((req, res) => {
    req.resume();
    if (req.method === "GET" && req.url === "/state/m1/") res.statusCode = status;
    if (req.method === "PUT") puts.push(req.url!);
    res.end('{"items":[]}');
  });
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const frames: string[] = [];
  ws.on("connection", peer => peer.on("message", data => {
    const type = JSON.parse(String(data)).type;
    frames.push(type);
    if (type === "handed_off") peer.close(1000);
  }));
  const { child, post } = await f.runner("http://127.0.0.1:" + await listen(srv), { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => expect(frames).toContain("hello"), wait);
  expect((await post("/v1/sessions/chat/organize", { title: "changed" })).status).toBe(200);
  expect(readFileSync(join(f.state, "organize.json"), "utf8")).toContain("changed");
  for (const peer of ws.clients) peer.send('{"type":"handoff"}');
  await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), { timeout: 8000 });
  expect.soft(frames.filter(t => t === "hello")).toHaveLength(1);
  expect.soft(frames.filter(t => t === "handed_off")).toHaveLength(status === 200 ? 1 : 0);
  if (status === 200) expect(puts).toContain("/state/m1/org");
  else expect(puts).toEqual([]);
  expect(child.exitCode, f.output()).toBe(status === 200 ? 0 : 1);
});

it("keeps guard usage JSON clean with an overlay and an isolated read-only runner", async () => {
  const f = setup();
  const overlay = join(f.home, "overlay.mjs");
  writeFileSync(overlay, "export default {}");
  writeFileSync(join(f.state, "agy-usage.json"), JSON.stringify({
    antigravity: { at: 123, groups: [], plan: "fixture" },
  }));
  const { base } = await f.runner("", { RUNNER_NO_AGY: "1" });
  const stdout = execFileSync(node, [join(dist, "runner.mjs"), "acct", "guard", "antigravity", "usage", "--json"], {
    env: { HOME: f.home, PATH: process.env.PATH, AGENTIX_RUNNER_URL: base, AGENTIX_RUNNER_OVERLAY: overlay },
    cwd: f.home, encoding: "utf8", stdio: "pipe", timeout: 5000,
  });
  expect(JSON.parse(stdout)).toMatchObject({ accounts: [{ source: "runner", plan: "fixture", stale: true }] });
});

it("only reads cached quotas and leaves inspection state unchanged", async () => {
  const f = setup();
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home, created: Date.now() / 1000 } }));
  writeFileSync(join(f.state, "claude-usage.json"), JSON.stringify({
    "claude-code": { at: 123, data: { kind: "claude", limits: [{ used: 27 }] } },
  }));
  const before = readdirSync(f.state);
  const { child, base } = await f.runner("", { RUNNER_NO_AGY: "1" });
  const usage = await (await fetch(base + "/v1/usage")).json() as { accounts: unknown[] };
  expect.soft(usage.accounts).toContainEqual(expect.objectContaining({ kind: "claude", stale: true, limits: [{ used: 27 }] }));
  for (const path of ["plugins/overview", "usage/agents"]) expect((await fetch(base + "/v1/" + path)).status).toBe(200);
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode).toBe(0), wait);
  expect(readdirSync(f.state)).toEqual(before);
});

it("refuses a message when its pending state cannot be saved", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine();
  e.detach();
  mkdirSync(join(f.state, "pending.json"));
  const { post, child } = await f.runner();
  const res = await post("/v1/sessions/" + sessionId + "/messages", { text: "cannot persist" });
  expect(res.status).toBe(503);
  expect(f.output()).toContain("pending save failed");
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(1), wait);
  expect(readFileSync(f.log, "utf8")).not.toContain("session/prompt");
});

it.each([
  ["node", "node", "early", "injected"], ["python", "node", "early", "injected"],
  ["node", "node", "late", "injected"], ["python", "node", "late", "promptRequired"],
  ["python", "python", "late", "injected"], ["node", "python", "late", "promptRequired"],
])("recovers steering on a %s host with a %s successor (%s %s result)", async (runtime, successor, timing, outcome) => {
  const f = setup();
  const { e, sessionId } = await f.engine(runtime === "python", { FAKE_SLOW_MS: "1600", FAKE_STEER_OUTCOME: outcome });
  const pid = e.pid!;
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const pending = e.call("session/prompt", { sessionId, prompt: [{ text: "SLOW" }] }).catch(String);
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("SLOW"), wait);
  e.detach();
  await pending;
  process.kill(pid, "SIGSTOP");
  const startNext = () => successor === "python" ? f.pythonRunner() : f.runner();
  let next;
  try {
    const first = await f.runner();
    const res = await first.post("/v1/sessions/" + sessionId + "/messages", { text: "once", message_id: "test#225" });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ item: { behind: true } });
    await delay(120);
    first.child.kill("SIGUSR1");
    await vi.waitFor(() => expect(first.child.exitCode, f.output()).toBe(0), wait);
    if (timing === "late") next = await startNext();
  } finally {
    process.kill(pid, "SIGCONT");
  }
  await vi.waitFor(() => expect(calls().filter(c => c.method === "_session/steering")).toHaveLength(1), wait);
  next ??= await startNext();
  const expected = outcome === "injected" ? 1 : 2;
  await vi.waitFor(() => expect(calls().filter(c => c.method === "finished").length).toBeGreaterThanOrEqual(expected), wait);
  await vi.waitFor(() => expect(readFileSync(join(f.state, "pending.json"), "utf8")).not.toContain("_queue"), wait);
  await delay(350);
  const sends = calls().filter(c => ["session/prompt", "_session/steering"].includes(c.method));
  expect(next.child.exitCode, f.output()).toBeNull();
  expect(sends.map(c => c.method)).toEqual(["session/prompt", "_session/steering", ...(expected === 2 ? ["session/prompt"] : [])]);
  for (const c of sends.slice(1)) {
    expect(c).toMatchObject({ pid, params: { sessionId } });
    expect(JSON.stringify(c.params.prompt)).toContain("once");
  }
});

it.each(["list", "file", "known", "delayed", "success"])("gates artifact deletion and handoff on restore (%s)", async mode => {
  const f = setup();
  const requests: string[] = [];
  const path = "/state/artifacts/demo/x.txt";
  if (["known", "delayed", "success"].includes(mode)) {
    writeFileSync(join(f.state, "r2-versions.json"), JSON.stringify({ "artifacts/demo/x.txt": { sha256: "old" } }));
  }
  const srv = createServer((req, res) => {
    req.resume();
    requests.push(req.method + " " + req.url);
    if (req.url === "/state/artifacts/") {
      if (mode === "list") res.writeHead(503);
      res.end('{"items":[{"key":"demo/x.txt"}]}');
    } else if (req.url === path && req.method === "GET") {
      if (mode !== "success") res.writeHead(503);
      if (mode === "delayed") setTimeout(() => res.end("restored"), 550);
      else res.end("restored");
    } else res.end('{"items":[]}');
  });
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const frames: string[] = [];
  ws.on("connection", peer => peer.on("message", data => frames.push(JSON.parse(String(data)).type)));
  const { child } = await f.runner("http://127.0.0.1:" + await listen(srv), { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => expect(frames).toContain("hello"), wait);
  await vi.waitFor(() => expect(requests).toContain("GET " + (mode === "list" ? "/state/artifacts/" : path)), wait);
  for (const peer of ws.clients) peer.send('{"type":"handoff"}');
  await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
  expect.soft(requests).not.toContain("DELETE " + path);
  expect.soft(frames.filter(t => t === "handed_off")).toHaveLength(mode === "success" ? 1 : 0);
  expect(child.exitCode, f.output()).toBe(mode === "success" ? 0 : 1);
  if (mode === "success") expect(readFileSync(join(f.home, "artifacts/demo/x.txt"), "utf8")).toBe("restored");
});

it.each(["machine", "list", "file", "legacy", "rollback", "success"])("validates Python SIGUSR1 recovery before handoff (%s)", async mode => {
  const f = setup();
  const marker = join(f.state, "in-place-restart.json");
  const machine = "/state/m1/";
  const list = "/state/artifacts/";
  const file = list + "demo/x.txt";
  const failed = mode === "machine" ? machine : mode === "list" ? list : file;
  writeFileSync(join(f.state, "r2-versions.json"), JSON.stringify({ "artifacts/demo/x.txt": { sha256: "old" } }));
  const requests: string[] = [];
  const srv = createServer((req, res) => {
    req.resume();
    requests.push(req.method + " " + req.url);
    if (req.method === "GET" && req.url === failed && mode !== "success") res.writeHead(503);
    if (req.url === file) res.end("content");
    else if (req.url === list) res.end('{"items":[{"key":"demo/x.txt"}]}');
    else res.end('{"items":[]}');
  });
  const hub = "http://127.0.0.1:" + await listen(srv);
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const frames: string[] = [];
  ws.on("connection", peer => peer.on("message", data => frames.push(JSON.parse(String(data)).type)));
  const old = await f.pythonRunner(hub);
  await vi.waitFor(() => {
    expect(frames, f.output()).toContain("hello");
    expect(requests).toContain("GET " + failed);
    if (mode === "success") expect(readFileSync(join(f.home, "artifacts/demo/x.txt"), "utf8")).toBe("content");
  }, wait);
  old.child.kill("SIGUSR1");
  await vi.waitFor(() => expect(old.child.exitCode, f.output()).toBe(0), wait);
  const recorded = JSON.parse(readFileSync(marker, "utf8"));
  if (mode === "success") expect(recorded).toMatchObject({ machine_restored: true, artifacts_restored: true });
  else expect(recorded[mode === "machine" ? "machine_restored" : "artifacts_restored"]).toBe(false);
  if (mode === "legacy" || mode === "rollback") {
    writeFileSync(marker, JSON.stringify({ ts: recorded.ts, pid: recorded.pid, pending_saves: ["pending-chat"] }));
  }
  const cut = requests.length;
  const next = mode === "rollback" ? await f.pythonRunner(hub) : await f.runner(hub, { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => expect(frames.filter(t => t === "hello"), f.output()).toHaveLength(2), wait);
  for (const peer of ws.clients) peer.send('{"type":"handoff"}');
  await vi.waitFor(() => expect(next.child.exitCode, f.output()).not.toBeNull(), { timeout: 8000 });
  const after = requests.slice(cut);
  expect.soft(requests).not.toContain("DELETE " + file);
  if (mode === "success") {
    expect(after).not.toContain("GET " + machine);
    expect(after).not.toContain("GET " + list);
  } else {
    expect.soft(after).toContain("GET " + failed);
    if (mode === "machine") expect.soft(after).not.toContain("PUT " + machine + "org");
  }
  expect.soft(frames.filter(t => t === "handed_off")).toHaveLength(mode === "success" ? 1 : 0);
  expect(next.child.exitCode, f.output()).toBe(mode === "success" ? 0 : 1);
});

it.each(["org", "artifact", "retry", "signal"])("checks pending writes on Python rollback (%s)", async mode => {
  const f = setup();
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home, created: Date.now() / 1000 } }));
  const org = "/state/m1/org";
  const file = "/state/artifacts/demo/new.txt";
  const puts: string[] = [];
  let failing = "";
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "PUT") {
        puts.push(req.url + " " + Buffer.concat(chunks).toString());
        if (req.url === failing) res.statusCode = 503;
      }
      res.end('{"items":[]}');
    });
  });
  const hub = "http://127.0.0.1:" + await listen(srv);
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const frames: string[] = [];
  ws.on("connection", peer => peer.on("message", data => {
    const type = JSON.parse(String(data)).type;
    frames.push(type);
    if (type === "handed_off") peer.close(1000);
  }));
  const old = await f.runner(hub, { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => {
    expect(frames).toContain("hello");
    expect(readFileSync(join(f.state, "r2-versions.json"), "utf8")).toContain('"org"');
  }, wait);
  old.child.kill("SIGUSR1");
  await vi.waitFor(() => expect(old.child.exitCode, f.output()).toBe(0), wait);
  const { child, base } = await f.pythonRunner(hub);
  await vi.waitFor(() => expect(frames.filter(t => t === "hello")).toHaveLength(2), wait);
  expect(f.output()).toContain("skipping blocking R2 restore");
  const rename = async (title: string) => {
    const res = await fetch(base + "/v1/sessions/chat/organize", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }),
    });
    expect(res.status, f.output()).toBe(200);
    await vi.waitFor(() => expect(puts.some(p => p.startsWith(org) && p.includes(title)), f.output()).toBe(true), wait);
  };
  failing = mode === "artifact" ? file : org;
  await rename("first-edit");
  if (mode === "artifact") {
    mkdirSync(join(f.home, "artifacts/demo"), { recursive: true });
    writeFileSync(join(f.home, "artifacts/demo/new.txt"), "upload");
  } else {
    await vi.waitFor(() => expect(f.output()).toContain("HTTP Error 503"), wait);
    if (mode === "retry") {
      failing = "";
      await rename("second-edit");
    }
  }
  if (mode === "signal") child.kill("SIGTERM");
  else for (const peer of ws.clients) peer.send('{"type":"handoff"}');
  await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), { timeout: 8000 });
  if (mode === "artifact") expect(puts).toContain(file + " upload");
  expect.soft(frames.filter(t => t === "hello")).toHaveLength(2);
  expect.soft(frames.filter(t => t === "handed_off")).toHaveLength(mode === "retry" ? 1 : 0);
  expect(child.exitCode, f.output()).toBe(mode === "retry" ? 0 : 1);
});

describe.each(["python", "node"])("legacy pending conversations on %s", successor => {
  it.each(["no-versions", "rejected", "empty"])("recovers after a cold restore (%s)", async mode => {
    const f = setup();
    const transcript = JSON.stringify({ type: "user", message: { role: "user", content: "local edit" } });
    if (mode !== "empty") {
      const dir = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "chat.jsonl"), transcript + "\n");
      writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home, created: Date.now() / 1000 } }));
    }
    if (mode === "rejected") writeFileSync(join(f.state, "r2-versions.json"), "{}");
    writeFileSync(join(f.state, "in-place-restart.json"), JSON.stringify({
      ts: Date.now() / 1000, pid: 1, pending_saves: ["chat"],
    }));
    const requests: string[] = [];
    const uploads: Buffer[] = [];
    const srv = createServer((req, res) => {
      requests.push(req.method + " " + req.url);
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        if (req.method === "PUT" && req.url === "/state/m1/conv/chat") {
          uploads.push(Buffer.concat(chunks));
          if (mode === "rejected") res.statusCode = 503;
        }
        res.end('{"items":[]}');
      });
    });
    const hub = "http://127.0.0.1:" + await listen(srv);
    const ws = new WebSocketServer({ server: srv });
    onTestFinished(() => { ws.close(); });
    const frames: string[] = [];
    ws.on("connection", peer => peer.on("message", data => {
      const type = JSON.parse(String(data)).type;
      frames.push(type);
    }));
    const { child } = successor === "python" ? await f.pythonRunner(hub) : await f.runner(hub, { AGENTIX_STATE: "r2" });
    await vi.waitFor(() => expect(frames).toContain("hello"), wait);
    for (const peer of ws.clients) peer.send('{"type":"handoff"}');
    await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
    expect(requests).toContain("GET /state/m1/");
    expect(uploads, mode + f.output()).toHaveLength(mode === "empty" ? 0 : 1);
    if (mode !== "empty") {
      expect(requests.indexOf("GET /state/m1/")).toBeLessThan(requests.indexOf("PUT /state/m1/conv/chat"));
      expect(gunzipSync(uploads[0]).includes(transcript)).toBe(true);
    }
    expect(frames.filter(t => t === "handed_off")).toHaveLength(mode === "rejected" ? 0 : 1);
    expect(child.exitCode, f.output()).toBe(mode === "rejected" ? 1 : 0);
  });
});

describe.each(["python", "node"])("overlapping archives on %s", successor => {
  it.each(["legacy", "restart", "conflict", "remote", "longer-remote", "fast-race"])("reconciles the transcript before import (%s)", async mode => {
    const f = setup();
    const dir = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"));
    const local = join(dir, "chat.jsonl");
    const catalog = join(f.state, "claude.json");
    const versions = join(f.state, "r2-versions.json");
    const marker = join(f.state, "in-place-restart.json");
    const line = (content: string) => JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
    const original = line("original");
    const remote = original + (["conflict", "longer-remote"].includes(mode) ? line("remote edit") : "");
    const edited = original + line("local edit");
    mkdirSync(dir, { recursive: true });
    writeFileSync(local, remote);
    writeFileSync(catalog, JSON.stringify({ chat: { cwd: f.home, created: Date.now() / 1000 } }));
    const mark = () => writeFileSync(marker, JSON.stringify({ ts: Date.now() / 1000, pending_saves: ["chat"] }));
    mark();
    const uploads: Buffer[] = [];
    const writes: string[] = [];
    const key = "/state/m1/conv/chat";
    let offline = false;
    let downloads = 0;
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        if (req.url === "/state/m1/") {
          if (offline) res.statusCode = 503;
          res.end(JSON.stringify({ items: uploads.length ? [{ key: "conv/chat", version: 1 }] : [] }));
        } else if (req.url === key && req.method === "GET") {
          downloads++;
          res.end(uploads[0]);
        } else {
          if (req.url === key && req.method === "PUT") {
            uploads.push(Buffer.concat(chunks));
            writes.push(String(req.headers["x-state-version"]));
            if (mode === "fast-race" && writes.length === 2) {
              res.writeHead(409).end('{"version":2}');
              return;
            }
          }
          res.end('{"items":[],"files":{}}');
        }
      });
    });
    const hub = "http://127.0.0.1:" + await listen(srv);
    const ws = new WebSocketServer({ server: srv });
    onTestFinished(() => { ws.close(); });
    const frames: string[] = [];
    ws.on("connection", peer => peer.on("message", data => frames.push(JSON.parse(String(data)).type)));
    const run = async (engine: string, restart = false) => {
      frames.length = 0;
      const { child } = engine === "python" ? await f.pythonRunner(hub) : await f.runner(hub, { AGENTIX_STATE: "r2" });
      await vi.waitFor(() => expect(frames, f.output()).toContain("hello"), wait);
      if (restart) child.kill("SIGUSR1");
      else for (const peer of ws.clients) peer.send('{"type":"handoff"}');
      await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
      return child.exitCode;
    };
    const other = successor === "python" ? "node" : "python";
    expect(await run(other), f.output()).toBe(0);
    expect(writes).toEqual(["1"]);
    expect(gunzipSync(uploads[0]).includes(remote)).toBe(true);
    if (mode === "fast-race") {
      writeFileSync(marker, JSON.stringify({
        ts: Date.now() / 1000, machine_restored: true, artifacts_restored: true, pending_saves: ["chat"],
      }));
      writeFileSync(local, edited);
      expect.soft(await run(successor)).toBe(1);
      expect.soft(frames).not.toContain("handed_off");
      expect.soft(readFileSync(local, "utf8")).toBe(edited);
      expect(writes).toEqual(["1", "2"]);
      return;
    }
    renameSync(versions, versions + ".seed");
    mark();
    if (mode === "remote") {
      renameSync(local, local + ".seed");
      renameSync(catalog, catalog + ".seed");
    } else writeFileSync(local, mode === "longer-remote" ? original : edited);
    if (mode === "restart") {
      offline = true;
      expect(await run(other, true)).toBe(other === "python" ? 0 : 1);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ machine_restored: false, pending_saves: ["chat"] });
      offline = false;
    }
    const conflict = mode === "conflict";
    const keep = mode === "legacy" || mode === "restart";
    for (const engine of conflict ? [successor, other] : [successor]) {
      const code = await run(engine);
      expect.soft(code, f.output()).toBe(conflict ? 1 : 0);
      expect.soft(frames.filter(t => t === "handed_off")).toHaveLength(conflict ? 0 : 1);
      expect.soft(readFileSync(local, "utf8")).toBe(keep || conflict ? edited : remote);
      expect.soft(writes).toEqual(keep ? ["1", "2"] : ["1"]);
      if (keep) expect(gunzipSync(uploads[1]).includes(edited)).toBe(true);
    }
    expect(downloads).toBe(conflict ? 2 : 1);
  });
});

it("carries legacy pending saves through a failed restore and another restart", async () => {
  const f = setup();
  const marker = join(f.state, "in-place-restart.json");
  writeFileSync(join(f.state, "r2-versions.json"), "{}");
  writeFileSync(marker, JSON.stringify({ ts: Date.now() / 1000, pid: 1, pending_saves: ["pending-chat"] }));
  const srv = createServer((req, res) => {
    req.resume();
    if (req.url === "/state/m1/") res.writeHead(503);
    res.end('{"items":[]}');
  });
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const { child } = await f.runner("http://127.0.0.1:" + await listen(srv), { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => expect(f.output()).toContain("connected to ws"), wait);
  child.kill("SIGUSR1");
  await vi.waitFor(() => expect(child.exitCode).not.toBeNull(), wait);
  expect.soft(child.exitCode).toBe(1);
  expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({
    machine_restored: false, pending_saves: ["pending-chat"],
  });
});
