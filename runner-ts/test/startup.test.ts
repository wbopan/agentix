import { linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { dist, listen, port, setup, wait } from "./cli-fixture";

function history({ home, state }: ReturnType<typeof setup>) {
  const projects = join(home, ".claude/projects", home.replace(/[^A-Za-z0-9]/g, "-"));
  const agy = join(home, ".gemini/antigravity-cli/conversations");
  const codex = join(home, ".codex/sessions");
  for (const dir of [projects, agy, codex]) mkdirSync(dir, { recursive: true });
  const ids = Array.from({ length: 800 }, (_, i) => "chat-" + i);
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
