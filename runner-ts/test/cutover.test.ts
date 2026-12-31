import { execFileSync } from "node:child_process";
import { symlinkSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { seedWiki } from "../src/home/home";
import { R2State } from "../src/sync/state";
import { dist, listen, node, port, setup, wait } from "./cli-fixture";

it("survives connect-and-close probes during a turn", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine({ FAKE_SLOW_MS: "5000" });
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
  writeFileSync(join(f.state, "board.json"), JSON.stringify({ agents: { [sessionId]: "test-agent" } }));
  const { child, base } = await f.runner();
  const api = base + "/v1";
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
  expect(child.exitCode).toBeNull();
  expect((await fetch(base + "/v1/sessions")).ok).toBe(true);
});

it.each(["restored", "extra", "read-only"])("preserves an active turn and its queue (%s)", async mode => {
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

it("binds a late local session on an unchanged directory after restart", async () => {
  const f = setup();
  const sid = "11111111-2222-3333-4444-555555555555";
  const directory = { agents: { localpeer: { session: sid }, remote: { session: "elsewhere" } } };
  const replay = async (base: string) => {
    const res = await fetch(base + "/v1/board/names", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(directory),
    });
    expect(res.status, f.output()).toBe(200);
  };
  const persisted = () => JSON.parse(readFileSync(join(f.state, "board.json"), "utf8")).agents;
  const first = await f.runner();
  await replay(first.base);
  expect(persisted()).toEqual({});
  first.child.kill("SIGTERM");
  await vi.waitFor(() => expect(first.child.exitCode ?? first.child.signalCode).not.toBeNull(), wait);
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ [sid]: { cwd: f.home, created: Date.now() / 1000 } }));
  const { base } = await f.runner();
  expect((await fetch(base + "/v1/sessions/" + sid)).status).toBe(200);
  await replay(base);
  const whose = await fetch(base + "/v1/board/whose?conversation_id=" + sid);
  expect.soft(await whose.json()).toMatchObject({ session_id: sid, agent: "localpeer" });
  expect(persisted()).toEqual({ [sid]: "localpeer" });
});

it.each(["remote", "local"])("binds direct sessions once on first MCP use and delivers a spawned peer’s replies together (%s)", async mode => {
  const f = setup();
  const hub = join(f.home, "hub/dist/hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const url = "http://127.0.0.1:" + n;
  const args = [hub, "--port", String(n)];
  const ready = async () => vi.waitFor(async () => expect((await fetch(url + "/health")).ok).toBe(true), wait);
  if (mode === "remote") {
    f.launch(args, { AGENTIX_TOKEN: "tok" });
    await ready();
  }
  const wiki = join(f.home, "personal-wiki");
  if (mode === "local") {
    seedWiki(wiki, {});
    writeFileSync(join(wiki, "topics/guide.md"), "索引测试 reference");
  }
  // Keep the reviewer active through the parent’s own_end quiet window.
  const { e } = await f.engine({ FAKE_SLOW_MS: "9000" });
  e.detach();
  writeFileSync(join(f.state, "claude-models.json"), JSON.stringify({ models: [{ id: "m1", name: "Test" }], default: "m1" }));
  const local = async () => {
    mkdirSync(join(f.home, "runner-ts"));
    symlinkSync(dist, join(f.home, "runner-ts/dist"));
    writeFileSync(join(f.home, ".config/agentix/machine"), "m1");
    const localPort = await port();
    const child = f.launch([...args, "--local"], { AGENTIX_TOKEN: "tok", RUNNER_PORT: String(localPort) });
    await vi.waitFor(async () => {
      expect(child.exitCode, f.output()).toBeNull();
      expect((await fetch(url + "/health")).status).toBe(200);
    }, wait);
    const headers = { Authorization: "Bearer tok" };
    for (const path of ["/exec/m1", "/state/m1/", "/sync/manifest"]) {
      expect((await fetch(url + path, { headers })).status).toBe(404);
    }
    const meta = await fetch(url + "/v1/meta", { headers });
    expect(await meta.json()).toMatchObject({ machine: "m1" });
    const file = join(f.home, "sample.txt");
    writeFileSync(file, "abcde");
    const raw = url + "/v1/fs" + file;
    expect((await fetch(raw)).status).toBe(401);
    const part = await fetch(raw, { headers: { ...headers, Range: "bytes=1-3" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("X-Agentix-Machine")).toBe("m1");
    expect(await part.text()).toBe("bcd");
    const etag = part.headers.get("ETag");
    expect(etag).toBeTruthy();
    const cached = await fetch(raw, { headers: { ...headers, "If-None-Match": etag! } });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
    return { post: (path: string, body: unknown) => fetch("http://127.0.0.1:" + localPort + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }) };
  };
  const { post } = await (mode === "local" ? local() : f.runner(url));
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
  expect(await listAgents()).toMatchObject([home]);
  const follow = await post("/v1/sessions/" + sid + "/messages", { text: "second" });
  expect(follow.status, await follow.text()).toBe(202);
  expect(await listAgents()).toMatchObject([home]);
  const call = async (name = "agents", args: Record<string, unknown> = {}, session = sid) => {
    const response = await fetch(url + "/mcp/tok", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Agentix-Session": session },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(response.status).toBe(200);
    const payload = await response.json() as { result: { content: { text: string }[] } };
    expect(payload, f.output() + JSON.stringify(payload)).toMatchObject({ result: { isError: false } });
    return payload.result.content[0].text;
  };
  await call();
  const agents = await listAgents();
  expect(agents).toHaveLength(2);
  await call();
  expect(await listAgents()).toEqual(agents);
  expect(agents.filter(a => a.is_home)).toMatchObject([home]);
  const direct = agents.filter(a => !a.is_home);
  expect(direct, f.output()).toMatchObject([{ session_id: sid, machine: "m1", engine: "claude-code", model: "m1" }]);
  await vi.waitFor(() => expect(JSON.parse(readFileSync(join(f.state, "board.json"), "utf8")).agents[sid]).toBe(direct[0].name), wait);

  if (mode === "local") {
    for (const query of ["索", "索引", "索引测试", "REFERENCE"]) {
      expect(JSON.parse(await call("search_wiki", { query }))).toContainEqual(expect.objectContaining({ path: "topics/guide.md" }));
    }
    writeFileSync(join(wiki, "topics/guide.md"), "Updated reference");
    writeFileSync(join(wiki, "recent.md"), "Updated resident");
  }
  // Use the bound session over HTTP and observe prompts delivered to the engine host.
  const task = { name: "Reviewer", brief_title: "Review", brief: "SLOW review", repo: "none" };
  await call("spawn", { ...task, id: "reviewer", channel: "review" });
  expect(await call("subscribe")).toContain("review (from reviewer)");
  await call("no_reply_needed");
  const worker = async () => (await listAgents()).find(a => a.name === "reviewer")?.session_id;
  await vi.waitFor(async () => expect(await worker(), f.output()).toBeTruthy(), wait);
  const workerId = await worker();
  if (!workerId) throw new Error("missing worker session");
  // A closed session cannot keep calling agents to observe its own idle state.
  // Check the same status through the reviewer's live MCP session instead.
  const expectIdleParent = async () => expect(await call("agents", {}, workerId)).toContain(`@${direct[0].name}: idle`);
  await vi.waitFor(expectIdleParent, { timeout: 15_000 });
  const prompts = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(c => c.method === "session/prompt" && c.params.sessionId === sid)
    .map(c => JSON.stringify(c.params.prompt)).filter(text => text.includes("review-progress"));
  await call("send_message", { text: "review-progress" }, workerId);
  expect(prompts()).toEqual([]);
  await call("send_message", { text: "review-complete", last_message: true }, workerId);
  await call("post", { channel: "review", title: "Report", text: "review-report", to: [direct[0].name] }, workerId);
  await expectIdleParent();
  expect(prompts()).toEqual([]);
  await vi.waitFor(() => expect(f.output()).toContain("turn 1 of reviewer end_turn"), { timeout: 15_000 });
  await vi.waitFor(() => expect(prompts(), f.output()).toEqual([expect.stringMatching(/review-complete.*review-report/)]), wait);
  if (mode === "local") {
    expect(prompts()[0]).toMatch(/review-report.*<memory_updates>.*guide.md.*recent.md.*<\/memory_updates>/);
    expect(prompts()[0]).not.toContain("Updated resident");
  }
  await call("spawn", { ...task, id: "blind", channel: "blind", subscribe: false });
  expect(await call("subscribe")).not.toContain("blind");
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

it("recovers a lost host receipt after completion", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine();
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
  const next = await f.runner();
  await vi.waitFor(() => expect(readFileSync(join(f.state, "pending.json"), "utf8")).not.toContain("_queue"), wait);
  await delay(300);
  expect(next.child.exitCode, f.output()).toBeNull();
  expect(calls().filter(c => c.method === "session/prompt")).toHaveLength(1);
});

it("keeps an unconfirmed delivery on disk until the successor receives hello", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine();
  const host = e.hostPid!;
  e.detach();
  const path = join(f.state, "pending.json");
  const delivery = { host, id: "never-submitted" };
  writeFileSync(path, JSON.stringify({ [sessionId]: [{
    id: "live7", kind: "user", message_id: "test#224", text: "recover me", ts: Date.now() / 1000, base: 0,
    ord: 2e9, live: true, _queue: [{ type: "text", text: "recover me" }], _delivery: delivery,
  }] }));
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  process.kill(host, "SIGSTOP");
  try {
    const child = f.launch([join(dist, "runner.mjs")], { RUNNER_PORT: String(n) });
    await vi.waitFor(async () => {
      expect(child.exitCode, f.output()).toBeNull();
      expect((await fetch(base + "/v1/sessions")).status).toBe(503);
    }, wait);
    await delay(750);
    expect(JSON.parse(readFileSync(path, "utf8"))[sessionId][0]._delivery).toEqual(delivery);
  } finally {
    process.kill(host, "SIGCONT");
  }
  await vi.waitFor(async () => expect((await fetch(base + "/v1/sessions")).status).toBe(200), wait);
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
  ["early", "injected"],
  ["late", "injected"],
  ["late", "promptRequired"],
])("recovers steering across restart (%s %s result)", async (timing, outcome) => {
  const f = setup();
  const { e, sessionId } = await f.engine({ FAKE_SLOW_MS: "1600", FAKE_STEER_OUTCOME: outcome });
  const pid = e.pid!;
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const pending = e.call("session/prompt", { sessionId, prompt: [{ text: "SLOW" }] }).catch(String);
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("SLOW"), wait);
  e.detach();
  await pending;
  process.kill(pid, "SIGSTOP");
  let next;
  try {
    const first = await f.runner();
    const res = await first.post("/v1/sessions/" + sessionId + "/messages", { text: "once", message_id: "test#225" });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ item: { behind: true } });
    await delay(120);
    first.child.kill("SIGUSR1");
    await vi.waitFor(() => expect(first.child.exitCode, f.output()).toBe(0), wait);
    if (timing === "late") next = await f.runner();
  } finally {
    process.kill(pid, "SIGCONT");
  }
  await vi.waitFor(() => expect(calls().filter(c => c.method === "_session/steering")).toHaveLength(1), wait);
  next ??= await f.runner();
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

it.each(["machine", "list", "file", "legacy", "success"])("validates SIGUSR1 recovery before handoff (%s)", async mode => {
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
  const old = await f.runner(hub, { AGENTIX_STATE: "r2" });
  await vi.waitFor(() => {
    expect(frames, f.output()).toContain("hello");
    expect(requests).toContain("GET " + failed);
    if (mode === "success") expect(readFileSync(join(f.home, "artifacts/demo/x.txt"), "utf8")).toBe("content");
  }, wait);
  old.child.kill("SIGUSR1");
  await vi.waitFor(() => expect(old.child.exitCode, f.output()).toBe(mode === "success" ? 0 : 1), wait);
  const recorded = JSON.parse(readFileSync(marker, "utf8"));
  if (mode === "success") expect(recorded).toMatchObject({ machine_restored: true, artifacts_restored: true });
  else expect(recorded[mode === "machine" ? "machine_restored" : "artifacts_restored"]).toBe(false);
  if (mode === "legacy") {
    writeFileSync(marker, JSON.stringify({ ts: recorded.ts, pid: recorded.pid, pending_saves: ["pending-chat"] }));
  }
  const cut = requests.length;
  const next = await f.runner(hub, { AGENTIX_STATE: "r2" });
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

it.each(["org", "artifact", "retry", "signal"])("checks pending writes after in-place SIGUSR1 restart (%s)", async mode => {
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
  const { child, base } = await f.runner(hub, { AGENTIX_STATE: "r2" });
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
    await vi.waitFor(() => expect(f.output()).toContain("HTTP 503 putting org"), wait);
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

describe("legacy pending conversations", () => {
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
    const { child } = await f.runner(hub, { AGENTIX_STATE: "r2" });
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

describe("overlapping archives", () => {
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
    const run = async (restart = false) => {
      frames.length = 0;
      const { child } = await f.runner(hub, { AGENTIX_STATE: "r2" });
      await vi.waitFor(() => expect(frames, f.output()).toContain("hello"), wait);
      if (restart) child.kill("SIGUSR1");
      else for (const peer of ws.clients) peer.send('{"type":"handoff"}');
      await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
      return child.exitCode;
    };
    expect(await run(), f.output()).toBe(0);
    expect(writes).toEqual(["1"]);
    expect(gunzipSync(uploads[0]).includes(remote)).toBe(true);
    if (mode === "fast-race") {
      writeFileSync(marker, JSON.stringify({
        ts: Date.now() / 1000, machine_restored: true, artifacts_restored: true, pending_saves: ["chat"],
      }));
      writeFileSync(local, edited);
      expect.soft(await run()).toBe(1);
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
      expect(await run(true)).toBe(1);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ machine_restored: false, pending_saves: ["chat"] });
      offline = false;
    }
    const conflict = mode === "conflict";
    const keep = mode === "legacy" || mode === "restart";
    for (let i = 0; i < (conflict ? 2 : 1); i++) {
      const code = await run();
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
