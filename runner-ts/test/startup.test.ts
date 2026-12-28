import { appendFileSync, copyFileSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { dist, listen, port, setup, wait } from "./cli-fixture";

function history({ home, state }: ReturnType<typeof setup>, count = 800) {
  const projects = join(home, ".claude/projects", home.replace(/[^A-Za-z0-9]/g, "-"));
  const agy = join(home, ".gemini/antigravity-cli/conversations");
  const codex = join(home, ".codex/sessions");
  for (const dir of [projects, agy, codex]) mkdirSync(dir, { recursive: true });
  const ids = Array.from({ length: count }, (_, i) => "chat-" + i);
  writeFileSync(join(state, "claude.json"), JSON.stringify(Object.fromEntries([...ids, "empty"].map(id => [id, { cwd: home }]))));
  writeFileSync(join(projects, "empty.jsonl"), '{"type":"ai-title","aiTitle":"No messages"}\n');
  const lines = Array.from({ length: 90 }, (_, i) => [
    { type: "user", message: { content: "question " + i } },
    { type: "assistant", message: { id: "answer-" + i, content: [{ type: "text", text: "answer " + i + " " + "x".repeat(1024) }] } },
  ]).flat().map(row => JSON.stringify(row)).join("\n") + "\n";
  for (const id of ids) writeFileSync(join(projects, id + ".jsonl"), lines);
  writeFileSync(join(state, "codex.json"), JSON.stringify({ thread: { cwd: home } }));
  writeFileSync(join(codex, "rollout-thread.jsonl"), '{"type":"event_msg","payload":{"type":"user_message","message":"hello"}}\n');
  const db = new DatabaseSync(join(agy, "agy-0.db"));
  try {
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB); BEGIN");
    const insert = db.prepare("INSERT INTO steps VALUES (?,14,3,?)");
    const payload = Buffer.from([0x9a, 1, 4, 0x12, 2, 104, 105]);
    for (let i = 0; i < 1000; i++) insert.run(i, payload);
    db.exec("COMMIT");
  } finally { db.close(); }
  for (let i = 1; i < 32; i++) linkSync(join(agy, "agy-0.db"), join(agy, "agy-" + i + ".db"));
  return [...ids, "thread", ...Array.from({ length: 32 }, (_, i) => "agy-" + i)].sort();
}

it("keeps Hub requests responsive while syncing 835 titles over a compression-capable socket", async () => {
  const f = setup();
  const ids = history(f, 802);
  expect(ids).toHaveLength(835);
  writeFileSync(join(f.state, "board.json"), JSON.stringify({ agents: Object.fromEntries(ids.map(id => [id, id])) }));
  writeFileSync(join(f.state, "organize.json"), JSON.stringify({
    sessions: Object.fromEntries(ids.map(id => [id, { title: "Title " + id }])),
  }));
  const hub = join(f.home, "hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const url = "http://127.0.0.1:" + n;
  const data = join(f.home, "data");
  f.launch([hub, "--port", String(n), "--data", data], { AGENTIX_TOKEN: "tok" });
  await vi.waitFor(async () => expect((await fetch(url + "/health")).ok).toBe(true), wait);
  const db = new DatabaseSync(join(data, "hub.db"));
  onTestFinished(() => db.close());
  db.exec("BEGIN");
  const add = db.prepare(`INSERT INTO agents(name, token, channel, session_id, machine, cwd, engine, model, delivered, created, brief_title)
    VALUES (?, ?, ?, ?, 'm1', '~', 'claude-code', 'model', 0, 0, ?)`);
  for (const id of ids) add.run(id, id, id, id, id === "thread" ? "Original" : "");
  db.exec("COMMIT");

  // Relay actual frames in both directions. The Node host itself does not offer this extension.
  const proxy = createServer((_, res) => res.writeHead(404).end());
  const relay = new WebSocketServer({ server: proxy, perMessageDeflate: true });
  const frames: string[] = [];
  let extensions = "";
  let hello = 0;
  let ready!: () => void;
  const routed = new Promise<void>(resolve => { ready = resolve; });
  relay.on("connection", (runner, req) => {
    extensions = runner.extensions;
    const upstream = new WebSocket(url.replace("http:", "ws:") + req.url, { headers: { Authorization: "Bearer tok" } });
    const pending: (string | WebSocket.RawData)[] = [];
    runner.on("message", (raw, binary) => {
      const type = binary ? "http_body" : JSON.parse(String(raw)).type;
      const frame = binary ? raw : String(raw);
      if (type === "hello") hello = performance.now();
      frames.push(type);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(frame);
      else pending.push(frame);
    });
    upstream.on("open", () => { for (const msg of pending) upstream.send(msg); });
    upstream.on("message", raw => {
      runner.send(String(raw));
      if (JSON.parse(String(raw)).type === "http") ready();
    });
    runner.on("close", () => upstream.close());
  });
  onTestFinished(() => relay.close());
  const config = join(f.home, ".config/agentix");
  writeFileSync(join(config, "machine"), "m1");
  writeFileSync(join(config, "runner.key"), "tok");
  const local = await port();
  f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(local), AGENTIX_RUNNER_URL: "http://127.0.0.1:" + local,
    AGENTIX_SWARMD_HTTP: "http://127.0.0.1:" + await listen(proxy),
  });
  await routed;
  const afterHello = performance.now() - hello;
  const timings = await Promise.all(["meta", "processes"].map(async path => {
    const start = performance.now();
    const res = await fetch(url + "/v1/" + path, { headers: { Authorization: "Bearer tok" }, signal: AbortSignal.timeout(5000) });
    expect(res.status).toBe(200);
    const body = await res.json();
    if (path === "meta") expect(body).toMatchObject({ machine: "m1", models: expect.any(Array) });
    else expect(body).toMatchObject({ machines: [{ machine: "m1", groups: expect.any(Array) }] });
    return performance.now() - start;
  }));
  await vi.waitFor(() => expect(db.prepare("SELECT count(*) AS n FROM agents WHERE brief_title = 'Title ' || session_id").get()?.n).toBe(834), wait);
  expect(db.prepare("SELECT brief_title FROM agents WHERE session_id = 'thread'").get()?.brief_title).toBe("Original");
  console.log({ afterHello, timings, extensions, frames: frames.length });
  expect(frames).toContain("http_body");
  expect(extensions).toBe("");
  expect(frames.length).toBeLessThan(24);
  for (const ms of timings) expect(ms).toBeLessThan(1500);
});

async function expectStartupReset(base: string) {
  // The initial SSE reset follows a complete load. No earlier list event
  // should expose just the sessions that happened to finish first.
  const res = await fetch(base + "/v1/events?since=0", { signal: AbortSignal.timeout(15000) });
  const reader = res.body!.getReader();
  let stream = "";
  while (!stream.includes('"type":"reset"')) {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    stream += Buffer.from(chunk.value!).toString();
  }
  await reader.cancel();
  expect(stream.split('"type":"reset"')[0]).not.toContain('"type":"sessions"');
  expect(stream.split('"type":"reset"')[0]).not.toContain('"type":"list"');
}

it("streams row changes without sending the directory or reloading it on edits", async () => {
  const f = setup();
  history(f, 2);
  const { base, post } = await f.runner();
  await expectStartupReset(base);
  const snapshot = async () => (await (await fetch(base + "/v1/sessions")).json() as { seq: number }).seq;
  const start = await snapshot();
  expect((await post("/v1/sessions/chat-0/organize", { title: "Edited" })).status).toBe(200);
  await vi.waitFor(async () => expect(await snapshot()).toBeGreaterThan(start), wait);
  expect((await post("/v1/sessions/empty/error", { text: "Visible now" })).status).toBe(200);
  await vi.waitFor(async () => {
    const rows = (await (await fetch(base + "/v1/sessions")).json() as { sessions: { id: string }[] }).sessions;
    expect(rows.some(s => s.id === "empty")).toBe(true);
  }, wait);
  expect((await post("/v1/sessions/chat-1/organize", { title: "Last" })).status).toBe(200);
  const response = await fetch(base + "/v1/events?since=" + start, { signal: AbortSignal.timeout(5000) });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (!text.includes('"title":"Last"')) {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    text += chunk.value;
  }
  await reader.cancel();
  const events = text.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)));
  expect(events.map(e => e.type)).not.toContain("sessions");
  expect(events.filter(e => e.type === "list")).toEqual([{ type: "list", seq: expect.any(Number) }]);
  expect(events).toContainEqual(expect.objectContaining({ type: "state", session: "chat-0",
    state: expect.objectContaining({ title: "Edited" }) }));
});

it("disables interactive color detection in Antigravity command PTYs", async () => {
  const f = setup();
  mkdirSync(join(f.home, ".local/bin"), { recursive: true });
  writeFileSync(join(f.home, ".local/bin/agy"), '#!/bin/sh\nprintf "%s" "$NO_COLOR" > "$HOME/color"\n', { mode: 0o755 });
  const host = f.launch([join(dist, "agyhost.mjs"), f.home, join(f.home, "engine.sock")]);
  await vi.waitFor(() => expect(host.exitCode, f.output()).toBe(0), wait);
  expect(readFileSync(join(f.home, "color"), "utf8")).toBe("1");
});

it("does not invalidate healthy chats when an engine fails to start", async () => {
  const f = setup();
  mkdirSync(join(f.home, ".local/bin"), { recursive: true });
  writeFileSync(join(f.home, ".local/bin/agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const { base } = await f.runner();
  await expectStartupReset(base);
  await vi.waitFor(() => expect(f.output()).toContain("agy acp failed"), { timeout: 18000 });
  const snapshot = await (await fetch(base + "/v1/sessions")).json() as { seq: number };
  expect(snapshot.seq).toBe(1); // Only the startup reset.
});

it.each(["initialize", "authenticate"])("keeps the event cursor stable across failed %s retries", async method => {
  const f = setup();
  mkdirSync(join(f.home, ".local/bin"), { recursive: true });
  writeFileSync(join(f.home, ".local/bin/agy"), `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const req = JSON.parse(line);
  const reply = req.method === "${method}" ? { error: { code: -32000, message: "startup rejected" } } : { result: {} };
  console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...reply }));
});
`, { mode: 0o755 });
  const { base } = await f.runner();
  await expectStartupReset(base);
  await vi.waitFor(() => expect(f.output().match(/agy acp failed Error: startup rejected/g)?.length).toBeGreaterThanOrEqual(2),
    { timeout: 15000 });
  const snapshot = await (await fetch(base + "/v1/sessions")).json() as { seq: number };
  expect(snapshot.seq).toBe(1);
});

it.each([true, false])("serves metadata and the complete directory during history loading (readOnly=%s)", async readOnly => {
  const f = setup();
  const ids = history(f);
  const pending = join(f.state, "pending.json");
  const saved = { "chat-799": [{ id: "live1", kind: "user", ts: Date.now() / 1000, text: "pending edit", base: 90, ord: 2e9 }] };
  writeFileSync(pending, JSON.stringify(saved));
  const config = join(f.home, ".config/agentix");
  writeFileSync(join(config, "machine"), "test");
  writeFileSync(join(config, "runner.key"), "test-key");
  const requests: string[] = [];
  const server = createServer((req, res) => { requests.push(req.method + " " + req.url); res.end('{"items":[]}'); });
  const hub = "http://127.0.0.1:" + await listen(server);
  const ws = new WebSocketServer({ server });
  onTestFinished(() => { ws.close(); });
  let hello = 0;
  ws.on("connection", peer => peer.on("message", raw => {
    if (JSON.parse(String(raw)).type === "hello") hello = performance.now();
  }));
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const start = performance.now();
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, AGENTIX_SWARMD_HTTP: hub, RUNNER_NO_AGY: readOnly ? "1" : "",
  });
  await vi.waitFor(async () => {
    expect(child.exitCode, f.output()).toBeNull();
    expect((await fetch(base + "/v1/meta")).status).toBe(200);
  }, { timeout: 15000 });
  const meta = performance.now() - start;
  const sessions = async (suffix = "") => {
    const res = await fetch(base + "/v1/sessions" + suffix);
    expect(res.status).toBe(200);
    const data = await res.json() as { sessions: { id: string }[] };
    return data.sessions.map(s => s.id).sort();
  };
  expect(await sessions()).toEqual(ids);
  const directory = performance.now() - start;
  expect(await sessions("?all=1")).toEqual([...ids, "empty"].sort());
  for (const path of ["board", "plugins/overview", "processes"]) expect((await fetch(base + "/v1/" + path)).status).toBe(200);
  if (!readOnly) await vi.waitFor(() => expect(hello, f.output()).toBeGreaterThan(0), wait);
  console.log({ meta, directory, hello: hello && hello - start });
  expect(meta).toBeLessThan(2000);
  expect(directory).toBeLessThan(5000);
  if (readOnly) expect(hello).toBe(0);
  else expect(hello - start).toBeLessThan(2000);
  for (const [sid, count] of [["chat-798", 180], ["chat-799", 181], ["agy-31", 1000]] as const) {
    const res = await fetch(base + "/v1/sessions/" + sid);
    const detail = await res.json() as { session: { items: {text: string}[] } };
    expect(detail.session.items).toHaveLength(count);
    if (sid === "chat-799") expect(detail.session.items.at(-1)?.text).toBe("pending edit");
  }
  if (readOnly) {
    await expectStartupReset(base);
    expect(await sessions()).toEqual(ids);
  }
  child.kill(readOnly ? "SIGTERM" : "SIGUSR1");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
  expect(JSON.parse(readFileSync(pending, "utf8"))).toEqual(saved);
  expect(requests.filter(s => /DELETE|\/sync\/session/.test(s))).toEqual([]);
});

it("preserves unexamined queues and receipts when restarted during pending reconciliation", async () => {
  const f = setup();
  const ids = history(f);
  const path = join(f.state, "pending.json");
  const pending = Object.fromEntries(ids.map((sid, i) => [sid, [
    { id: "live" + i, kind: "user", base: 9000, ts: Date.now() / 1000, text: "accepted " + i },
  ]]));
  // A session file that has not arrived yet must not be discarded by an unrelated save.
  const delayed = [{ id: "live999", kind: "user", queued: true, text: "waiting",
    _queue: [{ type: "text", text: "waiting" }], _delivery: { host: 42, id: "delivery" } }];
  const saved = { ...pending, delayed };
  writeFileSync(path, JSON.stringify(saved));
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const start = performance.now();
  const child = f.launch([join(dist, "runner.mjs")], { RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base });
  await vi.waitFor(async () => {
    expect(child.exitCode, f.output()).toBeNull();
    expect((await fetch(base + "/v1/meta")).status).toBe(200);
  }, { timeout: 15000 });
  const meta = performance.now() - start;
  child.kill("SIGUSR1");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
  const disk = JSON.parse(readFileSync(path, "utf8"));
  expect.soft(meta).toBeLessThan(2000);
  expect(disk.delayed).toEqual(delayed);
  expect(disk).toEqual(saved);
});

it("checks a cold recycle source before creating a replacement over HTTP or WebSocket", async () => {
  const f = setup();
  const { e } = await f.engine();
  e.detach();
  const ids = history(f);
  const held = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"), "chat-797.jsonl");
  appendFileSync(held, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
    message: { content: [{ type: "tool_use", id: "sub", name: "Agent", input: {} }] } }) + "\n");
  const pending = Object.fromEntries(ids.filter(id => id !== "chat-797").map((sid, i) => [sid, [
    { id: "live" + i, kind: "user", base: 90, ts: Date.now() / 1000, text: "keep me", ord: 2e9 },
  ]]));
  const path = join(f.state, "pending.json");
  writeFileSync(path, JSON.stringify(pending));
  const config = join(f.home, ".config/agentix");
  writeFileSync(join(config, "machine"), "test");
  writeFileSync(join(config, "runner.key"), "test-key");
  const hub = createServer((_req, res) => { res.end('{}'); });
  const ws = new WebSocketServer({ server: hub });
  onTestFinished(() => { ws.close(); });
  const frames: unknown[] = [];
  ws.on("connection", peer => peer.on("message", raw => {
    const frame = JSON.parse(String(raw));
    frames.push(frame);
    if (frame.type === "hello") peer.send(JSON.stringify({
      type: "send", agent: "next", turn: 1, by: null, model: "", cwd: f.home, engine: "claude-code",
      text: "recycle", session_id: null, recycle_from: "chat-798",
    }));
  }));
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, AGENTIX_SWARMD_HTTP: "http://127.0.0.1:" + await listen(hub),
  });
  await vi.waitFor(async () => expect((await fetch(base + "/v1/meta")).status).toBe(200), wait);
  const recycle = (sid: string) => fetch(base + "/v1/sessions", {
    method: "POST", body: JSON.stringify({ engine: "claude-code", agent: "new", recycle_from: sid }),
  });
  const response = await recycle("chat-799");
  expect(response.status, f.output()).toBe(409);
  expect(await response.json()).toMatchObject({ error: "recycle_busy", working: true });
  const background = await recycle("chat-797");
  expect(background.status, f.output()).toBe(409);
  expect(await background.json()).toMatchObject({ error: "recycle_busy", held: true });
  await vi.waitFor(() => expect(frames, f.output()).toContainEqual(expect.objectContaining({
    type: "turn_end", turn: 1, stop: "error", error: "recycle_busy",
  })), wait);
  expect(readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line).method)
    .filter(method => method === "session/new")).toHaveLength(1); // Only the fixture's original host session.
  child.kill("SIGUSR1");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
  const disk = JSON.parse(readFileSync(path, "utf8"));
  for (const sid of ["chat-798", "chat-799"]) expect(disk[sid]).toEqual(pending[sid]);
});

it("keeps the last complete mirror on a locked source and retries after unlock", async () => {
  const f = setup();
  const config = join(f.home, ".config/agentix");
  writeFileSync(join(config, "machine"), "test");
  writeFileSync(join(config, "runner.key"), "tok");
  const hub = join(f.home, "hub.cjs");
  const data = join(f.home, "hub");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const url = "http://127.0.0.1:" + n;
  f.launch([hub, "--port", String(n), "--data", data], { AGENTIX_TOKEN: "tok" });
  await vi.waitFor(async () => expect((await fetch(url + "/health")).ok).toBe(true), wait);
  const dir = join(f.home, ".gemini/antigravity-cli/conversations");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "chat.db");
  const db = new DatabaseSync(file);
  const mirror = new DatabaseSync(join(data, "hub.db"), { readOnly: true });
  onTestFinished(() => { db.close(); mirror.close(); });
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const add = db.prepare("INSERT INTO steps VALUES (?,14,3,?)");
  const payload = Buffer.from([0x9a, 1, 4, 0x12, 2, 104, 105]);
  for (let i = 0; i < 60; i++) add.run(i, payload);
  const upload = async () => {
    const proc = f.launch([join(dist, "runner.mjs"), "uplink", "test"], {
      AGENTIX_SWARMD_HTTP: url, AGENTIX_RUNNER_URL: "http://127.0.0.1:0",
    });
    let stdout = "";
    proc.stdout.on("data", chunk => { stdout += chunk; });
    await vi.waitFor(() => expect(proc.exitCode, f.output()).toBe(0), { timeout: 8000 });
    return JSON.parse(stdout.split("done ")[1]);
  };
  const snapshot = () => ({
    version: mirror.prepare("SELECT version FROM mirror_versions WHERE session='chat'").get()?.version,
    stamp: mirror.prepare("SELECT stamp FROM sessions WHERE id='chat'").get()?.stamp,
    rows: mirror.prepare("SELECT body FROM items WHERE session='chat' ORDER BY ord").all(),
  });
  // A commit can reuse the same pages within one second.
  utimesSync(file, 1700000000, 1700000000.1);
  expect(await upload()).toMatchObject({ pushed: 1, items: 60, failed: 0 });
  const before = snapshot();
  expect(before.version).toBe(1);
  expect(before.rows).toHaveLength(60);
  add.run(60, payload);
  utimesSync(file, 1700000000, 1700000000.2);
  db.exec("BEGIN EXCLUSIVE");
  try {
    expect(await upload()).toMatchObject({ pushed: 0, failed: 1, skipped: 0 });
    expect(snapshot()).toEqual(before);
  } finally { db.exec("ROLLBACK"); }
  expect(await upload()).toMatchObject({ pushed: 1, failed: 0 });
  expect(snapshot().rows).toHaveLength(61);
  expect(snapshot().version).toBe(2);
  expect(await upload()).toMatchObject({ skipped: 1, failed: 0 });
  const latest = snapshot();
  db.exec("ALTER TABLE steps RENAME COLUMN step_payload TO data");
  expect(await upload()).toMatchObject({ pushed: 0, failed: 1, skipped: 0 });
  expect(snapshot()).toEqual(latest);
  db.exec("DELETE FROM steps");
  expect(await upload()).toMatchObject({ pushed: 0, failed: 1, skipped: 0 });
  expect(snapshot()).toEqual(latest);
});

it.each([true, false])("keeps the directory unavailable while a transcript is locked (readOnly=%s)", async readOnly => {
  const f = setup();
  const ids = history(f);
  const file = join(f.home, ".gemini/antigravity-cli/conversations/agy-0.db");
  // Give just one of the hard-linked fixture databases an independent lock.
  copyFileSync(file, file + ".copy");
  renameSync(file + ".copy", file);
  const db = new DatabaseSync(file);
  onTestFinished(() => { db.close(); });
  db.exec("BEGIN EXCLUSIVE");
  const path = join(f.state, "pending.json");
  const pending = { "agy-0": [{ id: "live91", kind: "user", text: "pending", base: 1000, ts: Date.now() / 1000,
    _queue: [{ type: "text", text: "pending" }], _delivery: { host: 123, id: "pending" } }] };
  if (!readOnly) writeFileSync(path, JSON.stringify(pending));
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const start = performance.now();
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, RUNNER_NO_AGY: readOnly ? "1" : "",
  });
  const meta = async () => expect((await fetch(base + "/v1/meta")).status).toBe(200);
  await vi.waitFor(meta, { timeout: 15000 });
  const first = fetch(base + "/v1/sessions");
  await new Promise(resolve => setTimeout(resolve, 400));
  await meta();
  expect.soft(performance.now() - start).toBeLessThan(2000);
  const blocked = await first;
  expect(blocked.status, f.output()).toBe(503);
  expect(blocked.headers.get("retry-after")).toBe("1");
  expect(await blocked.json()).not.toHaveProperty("sessions");
  expect((await fetch(base + "/v1/sessions?all=1")).status).toBe(503);
  expect((await fetch(base + "/v1/sessions/agy-0")).status).toBe(503);
  const other = await fetch(base + "/v1/sessions/agy-1");
  expect(other.status).toBe(200);
  expect((await other.json() as { session: { items: unknown[] } }).session.items).toHaveLength(1000);
  if (!readOnly) {
    child.kill("SIGUSR1");
    await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(pending);
    return;
  }
  db.exec("ROLLBACK");
  await vi.waitFor(async () => {
    const res = await fetch(base + "/v1/sessions");
    expect(res.status).toBe(200);
    const data = await res.json() as { sessions: { id: string }[] };
    expect(data.sessions.map(row => row.id).sort()).toEqual(ids);
  }, wait);
  const restored = await fetch(base + "/v1/sessions/agy-0");
  expect(restored.status).toBe(200);
  expect((await restored.json() as { session: { items: unknown[] } }).session.items).toHaveLength(1000);
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
});

it.each([false, true])("checks the migrated workspace on delivery (redirected=%s)", async redirected => {
  const f = setup();
  history(f, 0);
  const workspace = join(f.home, "workspace");
  if (redirected) symlinkSync(f.home, workspace);
  else mkdirSync(workspace);
  mkdirSync(join(f.home, ".local/bin"), { recursive: true });
  writeFileSync(join(f.home, ".local/bin/agy"), `#!/bin/sh
export FAKE_LOG="$HOME/calls"
pwd -P > "$HOME/host-$$"
exec node "${resolve(__dirname, "fixtures/fake-acp.mjs")}"
`, { mode: 0o755 });
  writeFileSync(join(f.state, "board.json"), JSON.stringify({ agents: { "agy-0": "reader" } }));
  const db = new DatabaseSync(join(f.home, ".gemini/antigravity-cli/conversation_summaries.db"));
  try {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id, title, workspace_uris, agent_name,
      parent_conversation_id, step_count, app_data_dir, raw_summary)`);
    db.prepare("INSERT INTO conversation_summaries(conversation_id, workspace_uris) VALUES (?, ?)")
      .run("agy-0", JSON.stringify(["file:///home/retired-" + process.pid + "/workspace"]));
  } finally { db.close(); }
  const { base, post } = await f.runner();
  await expectStartupReset(base);
  const response = await post("/v1/sessions/agy-0/messages", { text: "hello" });
  if (redirected) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("workspace") });
    return;
  }
  expect(response.status).toBe(202);
  await vi.waitFor(() => {
    const calls = readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls).toContainEqual(expect.objectContaining({ method: "session/load",
      params: expect.objectContaining({ sessionId: "agy-0", cwd: workspace }) }));
    expect(calls).toContainEqual(expect.objectContaining({ method: "session/prompt",
      params: expect.objectContaining({ sessionId: "agy-0" }) }));
    const prompt = calls.find(call => call.method === "session/prompt" && call.params.sessionId === "agy-0");
    expect(readFileSync(join(f.home, "host-" + prompt.pid), "utf8").trim()).toBe(workspace);
  }, { timeout: 20000 });
  renameSync(workspace, join(f.home, "previous"));
  symlinkSync(f.home, workspace);
  expect((await post("/v1/sessions/agy-0/messages", { text: "second" })).status).toBe(409);
});

it("resolves migrated board workspaces when reading the Antigravity catalog", async () => {
  const f = setup();
  history(f, 0);
  const workspace = join(f.home, "workspace");
  const tree = join(f.home, "worktrees/worker/project");
  mkdirSync(workspace);
  mkdirSync(tree, { recursive: true });
  symlinkSync(workspace, join(f.home, "worktrees/worker/alias"));
  const old = "/home/retired-" + process.pid;
  const paths = [old, old + "/workspace", old + "/worktrees/worker/project",
    old + "/worktrees/other/project", old + "/custom", old + "/workspace", f.home,
    old + "/worktrees/worker/..", old + "/worktrees/worker/alias", old + "/worktrees/worker/missing"];
  writeFileSync(join(f.state, "board.json"), JSON.stringify({
    agents: { "agy-0": "lead", "agy-1": "reader", "agy-2": "worker", "agy-3": "worker",
      "agy-4": "custom", "agy-6": "local", "agy-7": "worker", "agy-8": "worker", "agy-9": "worker" },
  }));
  const db = new DatabaseSync(join(f.home, ".gemini/antigravity-cli/conversation_summaries.db"));
  try {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id, title, workspace_uris, agent_name,
      parent_conversation_id, step_count, app_data_dir, raw_summary)`);
    const add = db.prepare("INSERT INTO conversation_summaries(conversation_id, workspace_uris) VALUES (?, ?)");
    paths.forEach((path, i) => add.run("agy-" + i, JSON.stringify(["file://" + path])));
  } finally { db.close(); }
  const { base, post } = await f.runner();
  const results = await Promise.all(paths.map(async (_, i) => {
    const r = await fetch(base + "/v1/sessions/agy-" + i + "?limit=1");
    expect(r.status).toBe(200);
    return (await r.json() as { session: { cwd: string } }).session.cwd;
  }));
  expect(results).toEqual([workspace, workspace, tree, ...paths.slice(3)]);
  for (const i of [3, 7, 8, 9]) {
    expect((await post("/v1/sessions/agy-" + i + "/messages", { text: "hello" })).status).toBe(409);
  }
});

it("waits for the AGY parent index before listing top-level conversations", async () => {
  const f = setup();
  const ids = history(f).filter(id => id !== "agy-1");
  const db = new DatabaseSync(join(f.home, ".gemini/antigravity-cli/conversation_summaries.db"));
  onTestFinished(() => { db.close(); });
  db.exec(`
    CREATE TABLE conversation_summaries(conversation_id, title, workspace_uris, agent_name,
      parent_conversation_id, step_count, app_data_dir, raw_summary);
    INSERT INTO conversation_summaries(conversation_id, parent_conversation_id) VALUES ('agy-1', 'agy-0');
    BEGIN EXCLUSIVE;
  `);
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const start = performance.now();
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, RUNNER_NO_AGY: "1",
  });
  await vi.waitFor(async () => expect((await fetch(base + "/v1/meta")).status).toBe(200), wait);
  expect.soft(performance.now() - start).toBeLessThan(2000);
  expect((await fetch(base + "/v1/sessions")).status).toBe(503);
  db.exec("ROLLBACK");
  await vi.waitFor(async () => {
    const response = await fetch(base + "/v1/sessions");
    expect(response.status).toBe(200);
    const data = await response.json() as { sessions: { id: string }[] };
    expect(data.sessions.map(row => row.id).sort()).toEqual(ids);
  }, wait);
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
});

const legacySchema = `
  CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, data BLOB, metadata BLOB);
  CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
`;

it.each(["legacy", "tableless"])("completes discovery with an empty %s AGY database", async kind => {
  const f = setup();
  const ids = history(f);
  const db = new DatabaseSync(join(f.home, ".gemini/antigravity-cli/conversations/new-chat.db"));
  try {
    db.exec(kind === "legacy" ? legacySchema : "VACUUM");
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  } finally { db.close(); }
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, RUNNER_NO_AGY: "1",
  });
  await vi.waitFor(async () => expect((await fetch(base + "/v1/meta")).status).toBe(200), wait);
  const list = async (suffix = "") => {
    const res = await fetch(base + "/v1/sessions" + suffix);
    expect(res.status, f.output()).toBe(200);
    const data = await res.json() as { sessions: { id: string }[] };
    return data.sessions.map(row => row.id).sort();
  };
  expect(await list()).toEqual(ids);
  expect(await list("?all=1")).toEqual([...ids, "empty", "new-chat"].sort());
  const detail = await fetch(base + "/v1/sessions/new-chat");
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({ session: { items: [] } });
  await expectStartupReset(base);
  expect(await list()).toEqual(ids);
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
});

it("does not mistake unreadable rows in the WAL for an empty conversation", async () => {
  const f = setup();
  const dir = join(f.home, ".gemini/antigravity-cli/conversations");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "recent.db"));
  onTestFinished(() => { db.close(); });
  db.exec("PRAGMA journal_mode=WAL;" + legacySchema + "PRAGMA wal_checkpoint(TRUNCATE)");
  db.prepare("INSERT INTO steps VALUES (1,14,3,?,NULL)").run(Buffer.from([0x9a, 1, 4, 0x12, 2, 104, 105]));
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, RUNNER_NO_AGY: "1",
  });
  await vi.waitFor(async () => expect((await fetch(base + "/v1/meta")).status).toBe(200), wait);
  expect((await fetch(base + "/v1/sessions")).status).toBe(503);
  expect((await fetch(base + "/v1/sessions/recent")).status).toBe(503);
  db.exec("ALTER TABLE steps RENAME COLUMN data TO step_payload");
  await vi.waitFor(async () => {
    const res = await fetch(base + "/v1/sessions");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sessions: [{ id: "recent" }] });
  }, wait);
  const res = await fetch(base + "/v1/sessions/recent");
  expect(await res.json()).toMatchObject({ session: { items: [{ text: "hi" }] } });
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
});

it.each(["event_msg", "response_item"])("finds %s messages after long JSONL headers before decoding the full history", async format => {
  const f = setup();
  const codex = join(f.home, ".codex/sessions");
  const claude = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"));
  for (const dir of [codex, claude]) mkdirSync(dir, { recursive: true });
  const ids = Array.from({ length: 93 }, (_, i) => "session-" + String(i).padStart(3, "0"));
  const threads = [...ids, "hidden"];
  writeFileSync(join(f.state, "codex.json"), JSON.stringify(Object.fromEntries(threads.map(id => [id, { cwd: f.home }]))));
  const rollout = (id: string) => join(codex, "rollout-" + id + ".jsonl");
  const record = (type: string, payload: object) => JSON.stringify({ type, payload }) + "\n";
  const header = record("session_meta", { base_instructions: { text: "x".repeat(90000) } });
  const tools = Array.from({ length: 600 }, (_, i) =>
    record("response_item", { type: "function_call", name: "exec_command", arguments: '{"cmd":"ls"}', call_id: String(i) }) +
    record("response_item", { type: "function_call_output", call_id: String(i), output: "x".repeat(6000) }) +
    record("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer " + i }] }),
  ).join("");
  const response = (text: string) => record("response_item", {
    type: "message", role: "user", content: [{ type: "input_text", text }],
  });
  const event = (message: string) => record("event_msg", { type: "user_message", message });
  const instructions = "<environment_context>hidden</environment_context>";
  const message = format === "event_msg" ? event("hello") : response("hello");
  writeFileSync(rollout(ids[0]), header + response(instructions) + message + tools);
  // Even a hidden user event disables the fallback message in the full reader.
  writeFileSync(rollout("hidden"), header + event(instructions) + response("duplicate"));
  for (const id of ids.slice(1)) linkSync(rollout(ids[0]), rollout(id));
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ split: { cwd: f.home }, incomplete: { cwd: f.home } }));
  const prefix = '{"type":"user","message":{"content":"';
  const line = prefix + "x".repeat(65535 - prefix.length) + '🙂"}}';
  writeFileSync(join(claude, "split.jsonl"), line + "\n");
  writeFileSync(join(claude, "incomplete.jsonl"), line);

  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const start = performance.now();
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, RUNNER_NO_AGY: "1",
  });
  await vi.waitFor(async () => expect((await fetch(base + "/v1/meta")).status).toBe(200), wait);
  const res = await fetch(base + "/v1/sessions", { signal: AbortSignal.timeout(10000) });
  expect(res.status, f.output()).toBe(200);
  const rows = await res.json() as { sessions: { id: string }[] };
  expect(rows.sessions.map(row => row.id).sort()).toEqual([...ids, "split"].sort());
  expect(performance.now() - start).toBeLessThan(2000);
  const detail = await fetch(base + "/v1/sessions/" + ids.at(-1));
  const { session } = await detail.json() as { session: { items: { text: string }[] } };
  expect(session.items).toHaveLength(1201);
  expect(session.items[0].text).toBe("hello");
  expect(session.items.at(-1)?.text).toBe("answer 599");
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
});

it("discovers histories with a hidden first prompt or no user event without leaking tool text into titles", async () => {
  const f = setup();
  const dir = join(f.home, ".gemini/antigravity-cli/conversations");
  const claude = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"));
  for (const path of [dir, claude]) mkdirSync(path, { recursive: true });
  const ids: string[] = [];
  const source = join(dir, "tools-0.db");
  const db = new DatabaseSync(source);
  try {
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB); BEGIN");
    const insert = db.prepare("INSERT INTO steps VALUES (?,?,3,?)");
    insert.run(0, 14, Buffer.from([0x9a, 1, 2, 0x12, 0]));
    const payload = Buffer.concat([Buffer.from([10, 128, 32]), Buffer.alloc(4096)]);
    for (let i = 1; i <= 1800; ++i) insert.run(i, 132, payload);
    db.exec("COMMIT");
  } finally { db.close(); }
  for (let i = 0; i < 29; i++) {
    if (i) linkSync(source, join(dir, "tools-" + i + ".db"));
    ids.push("tools-" + i);
  }
  const hidden = join(dir, "invisible.db");
  const empty = new DatabaseSync(hidden);
  empty.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  empty.exec("INSERT INTO steps VALUES (0,17,3,X''),(1,15,3,X'')");
  empty.close();
  const answer = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "answer" }] } });
  const chats = Array.from({ length: 100 }, (_, i) => "reply-" + i);
  writeFileSync(join(f.state, "claude.json"), JSON.stringify(Object.fromEntries(chats.map(id => [id, { cwd: f.home }]))));
  writeFileSync(join(claude, "reply-0.jsonl"), (answer + "\n").repeat(2000));
  for (const id of chats.slice(1)) linkSync(join(claude, "reply-0.jsonl"), join(claude, id + ".jsonl"));
  const n = await port();
  const base = "http://127.0.0.1:" + n;
  const start = performance.now();
  const child = f.launch([join(dist, "runner.mjs")], {
    RUNNER_PORT: String(n), AGENTIX_RUNNER_URL: base, RUNNER_NO_AGY: "1",
  });
  await vi.waitFor(async () => expect((await fetch(base + "/v1/meta")).status).toBe(200), wait);
  const res = await fetch(base + "/v1/sessions", { signal: AbortSignal.timeout(10000) });
  expect(res.status, f.output()).toBe(200);
  const data = await res.json() as { sessions: { id: string; title: string }[] };
  expect(data.sessions.map(row => row.id).sort()).toEqual([...ids, ...chats].sort());
  expect(new Set(data.sessions.map(row => row.title))).toEqual(new Set(["New conversation"]));
  expect(performance.now() - start).toBeLessThan(2000);
  child.kill("SIGTERM");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
});
