import { createHmac, randomBytes } from "node:crypto";
import { request } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { start } from "../src/node";

const secret = randomBytes(32).toString("hex");
const repo = "Example/Project";
const sha = "a".repeat(40);
const target = { repo, sha };
const dir = () => mkdtempSync(join(tmpdir(), "github-ci-"));
const seed = `INSERT INTO agents(name, token, channel, machine, session_id, cwd, engine, model, delivered, created)
  VALUES ('worker', 'worker', 'worker', 'machine', 'session', '~', 'test', 'model', 0, 0)`;
const watch = (args: object) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Agentix-Session": "session" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "watch_ci", arguments: args } }),
});
function signed(event: string, body: string) {
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return { method: "POST", body, headers: { "X-GitHub-Event": event, "X-Hub-Signature-256": "sha256=" + signature } };
}
function delivery(event = "workflow_run", id = 11, conclusion = "success", extra = {}, repository = repo) {
  return signed(event, JSON.stringify({
    action: "completed", repository: { full_name: repository.toLowerCase() },
    [event]: { id, conclusion, name: "untrusted 🐙", head_sha: sha, pull_requests: [{ number: 7 }], status: "completed", ...extra },
  }, null, 2));
}

let host: ReturnType<typeof start> | undefined;
let data: string | undefined;
async function listen(key = secret) {
  vi.stubEnv("GITHUB_WEBHOOK_SECRET", key);
  vi.stubEnv("PLUGIN_KEY", "plugin");
  data ??= dir();
  host = start({ data, host: "127.0.0.1", port: 0, token: "board" });
  await once(host.server, "listening");
  const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  const board = host.hub.board;
  if (!board.agent("worker")) board.sql.exec(seed);
  const register = async (args: object) => {
    const response = await fetch(base + "/mcp/plugin", watch(args));
    expect(response.status).toBe(200);
    return (await response.json() as { result: { isError: boolean } }).result;
  };
  const hook = (init: RequestInit) => fetch(base + "/hooks/github", init).then(r => r.status);
  return { base, board, register, hook };
}
afterEach(async () => {
  vi.unstubAllEnvs();
  if (host) await host.close();
  if (data) rmSync(data, { recursive: true, force: true });
  data = undefined;
  host = undefined;
});

it("bounds slow uploads and rejects an excessive declared length before reading", async () => {
  const { base } = await listen();
  async function partial(length: number, deadline: number) {
    const req = request(base + "/hooks/github", {
      method: "POST", headers: { ...delivery().headers, "Content-Length": length },
    });
    const response = once(req, "response", { signal: AbortSignal.timeout(deadline) });
    req.write("{");
    try {
      const [res] = await response;
      res.resume();
      return res.statusCode;
    } finally { req.destroy(); }
  }
  expect(await partial(500, 13_000)).toBe(408);
  expect(await partial(2 ** 21 + 1, 2000)).toBe(413);
}, 18000);

it("handles aborted requests without logging a server failure", async () => {
  const { base, hook } = await listen();
  const errors = vi.spyOn(console, "error");
  const req = request(base + "/hooks/github", { method: "POST", headers: delivery().headers });
  req.on("error", () => {});
  const received = new Promise<void>(resolve => host!.server.once("request", r => r.once("data", () => resolve())));
  try {
    req.write("{");
    await received;
    req.destroy();
    expect(await hook(signed("ping", "{}"))).toBe(204);
    expect(errors.mock.calls.filter(c => c[0] === "request failed")).toEqual([]);
  } finally { errors.mockRestore(); }
});

it("receipts alone never schedule a board alarm or restore one on startup", async () => {
  const { board, register, hook } = await listen();
  await register(target);
  expect(await hook(delivery())).toBe(204);
  expect(board.all("SELECT * FROM ci_receipts")).toHaveLength(1);
  expect(board.due()).toBeNull();
  await host!.hub.ctx.storage.deleteAlarm();
  await host!.close();
  await listen();
  expect(await host!.hub.ctx.storage.getAlarm()).toBeNull();
});

it("fails closed without a secret", async () => {
  const { hook, register } = await listen("");
  expect(await hook(delivery())).toBe(404);
  expect((await register(target)).isError).toBe(true);
});

it("authenticates exact bytes, bounds input and ignores unrelated events", async () => {
  const { board, register, hook, base } = await listen();
  for (const args of [{ repo }, { repo, sha: "short" }, { ...target, ids: [] }, { ...target, pr: -1 }])
    expect((await register(args)).isError).toBe(true);
  expect((await register({ ...target, pr: 7 })).isError).toBe(false);
  const valid = delivery();
  expect(await hook({})).toBe(405);
  expect(await hook({ ...valid, headers: { Authorization: "Bearer board" } })).toBe(401);
  expect(await hook({ ...valid, body: valid.body + " " })).toBe(401);
  expect(await hook(signed("ping", "{}"))).toBe(204);
  expect(await hook(signed("workflow_run", "{"))).toBe(400);
  expect(await hook({ ...valid, body: "x".repeat(2 ** 21 + 1) })).toBe(413);
  const chunked = request(new URL("/hooks/github", base), { method: "POST", headers: valid.headers });
  const response = once(chunked, "response");
  chunked.write(Buffer.alloc(2 ** 21));
  chunked.end("x");
  const [res] = await response;
  res.resume();
  expect(res.statusCode).toBe(413);
  for (const other of [
    delivery("check_run"), delivery("workflow_run", 11, "failure", {}, "example/other"),
    delivery("workflow_run", 11, "success", { status: "in_progress" }),
    delivery("workflow_run", 11, "success", { head_sha: "b".repeat(40) }),
    delivery("workflow_run", 11, "success", { pull_requests: [] }),
  ]) expect(await hook(other)).toBe(204);
  expect(board.all("SELECT * FROM inbox")).toHaveLength(0);
  expect(await hook(valid)).toBe(204);
  expect(board.all("SELECT * FROM inbox")).toHaveLength(1);
});

it.each([false, true])("aggregates across restarts and delivers once over the runner socket (cold=%s)", async cold => {
  const first = await listen();
  expect((await first.register({ ...target, ids: [11, 12] })).isError).toBe(false);
  expect(await first.hook(delivery())).toBe(204);
  expect(first.board.all("SELECT pending FROM ci_watches")).toEqual([{ pending: "[12]" }]);
  expect(first.board.all("SELECT * FROM inbox")).toHaveLength(0);
  await host!.close();
  const { board, base, register, hook } = await listen();
  expect(await hook(delivery("workflow_run", 13, "failure"))).toBe(204);
  expect((await register({ ...target, ids: [12, 11] })).isError).toBe(false);
  const last = delivery("workflow_run", 12);
  expect(await Promise.all([hook(last), hook(last)])).toEqual([204, 204]);
  expect(board.all("SELECT * FROM inbox")).toHaveLength(1);
  expect(board.all("SELECT * FROM ci_watches")).toHaveLength(0);
  expect(board.all("SELECT * FROM posts")).toHaveLength(0);
  expect((await register(target)).isError).toBe(false);
  expect(await hook(last)).toBe(204);
  expect(board.all("SELECT * FROM ci_watches")).toHaveLength(1);
  if (cold) board.sql.exec("UPDATE agents SET context_used=200000, last_idle_at=? WHERE name='worker'", Date.now() - 3600_000);
  const socket = new WebSocket(base.replace("http", "ws") + "/exec/machine", { headers: { Authorization: "Bearer board" } });
  const frames: { recycle_from?: string; agent: string; by: string; text: string }[] = [];
  try {
    await once(socket, "open");
    socket.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "send") frames.push(frame);
    });
    socket.send(JSON.stringify({ type: "hello", recycle: 2, engines: {}, busy: [] }));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]).toMatchObject({ agent: "worker", by: "board", text: expect.stringContaining("workflow_run 12: success") });
    expect(frames[0].recycle_from).toBe(cold ? "session" : undefined);
    if (cold) expect(frames[0].text).toContain("example/project " + sha);
    expect(frames[0].text).not.toContain("untrusted");
    expect(board.agent("worker")?.turn_source).toBe("self");
  } finally { socket.close(); }
});

it("delivers user input, CI and private timers in separate turns after reconnect", async () => {
  const { board, base, register, hook } = await listen();
  expect((await register(target)).isError).toBe(false);
  expect(await hook(delivery())).toBe(204);
  board.post("worker", "log", "Start", "ready", []);
  const scheduled = board.call(board.agent("worker")!, "post", {
    channel: "log", to: ["worker"], title: "Reminder", text: "timer note",
    private: true, at: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(scheduled.isError, scheduled.text).toBe(false);
  board.sql.exec("UPDATE later SET at=0 WHERE sender='worker'");
  board.due();
  board.say("worker", "direct");
  const socket = new WebSocket(base.replace("http", "ws") + "/exec/machine", { headers: { Authorization: "Bearer board" } });
  const frames: { by: string | null; text: string; message_id?: string; turn: number }[] = [];
  try {
    await once(socket, "open");
    socket.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "send") frames.push(frame);
    });
    socket.send(JSON.stringify({ type: "hello", recycle: 2, engines: {}, busy: [] }));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]).toMatchObject({ by: null, text: "direct", message_id: "worker#1" });
    for (const [index, expected] of ["workflow_run 11: success", "timer note"].entries()) {
      board.call(board.agent("worker")!, "no_reply_needed", { reason: "nothing_to_add" });
      socket.send(JSON.stringify({ type: "turn_end", agent: "worker", turn: frames[index].turn, stop: "end_turn" }));
      await vi.waitFor(() => expect(frames).toHaveLength(index + 2));
      expect(frames[index + 1]).toMatchObject({ by: "board", text: expect.stringContaining(expected) });
      expect(frames[index + 1].message_id).toBeUndefined();
    }
    expect(board.all("SELECT * FROM inbox")).toHaveLength(0);
  } finally { socket.close(); }
});

it("fails fast, filters by PR, cancels, expires and clears watches on kill", async () => {
  const { board, register, hook } = await listen();
  const pr = { repo, pr: 7, event: "check_run" };
  expect((await register({ ...pr, failure_only: true })).isError).toBe(false);
  expect(await hook(delivery("check_run"))).toBe(204);
  expect(board.all("SELECT * FROM inbox")).toHaveLength(0);
  expect(await hook(delivery("check_run", 12, "timed_out"))).toBe(204);
  expect(board.all("SELECT * FROM inbox")).toHaveLength(1);
  await register({ ...target, ids: [1, 2] });
  expect(await hook(delivery("workflow_run", 2, "failure"))).toBe(204);
  expect(board.all("SELECT * FROM inbox")).toHaveLength(2);
  expect(board.all("SELECT * FROM ci_watches")).toHaveLength(0);
  await register(pr);
  expect(board.call(board.agent("worker")!, "agents", {}).text).toContain("watching CI");
  expect(await register({ ...target, remove: true })).toMatchObject({ content: [{ text: "No matching CI watch." }] });
  await register({ ...pr, remove: true });
  expect(board.all("SELECT * FROM ci_watches")).toHaveLength(0);
  await register(target);
  board.kill(board.agent("worker")!);
  expect(board.all("SELECT * FROM ci_watches")).toHaveLength(0);
  await register(pr);
  vi.spyOn(board, "now").mockReturnValue(Date.now() + 86_400_001);
  expect(board.due()).toBeNull();
  expect(board.all("SELECT * FROM ci_watches")).toHaveLength(0);
  expect(board.all("SELECT * FROM ci_receipts")).toHaveLength(0);
});

it("rejects invalid requests and acknowledges non-completions without a Durable Object binding", async () => {
  const script = buildSync({ entryPoints: ["src/index.ts"], external: ["cloudflare:workers"], bundle: true, format: "esm", write: false }).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, script, compatibilityDate: "2026-01-01",
    bindings: { GITHUB_WEBHOOK_SECRET: secret },
  }));
  try {
    const url = "https://hub.test/hooks/github";
    expect((await mf.dispatchFetch(url, { method: "POST" })).status).toBe(401);
    const valid = delivery();
    expect((await mf.dispatchFetch(url, { ...valid, body: valid.body + " " })).status).toBe(401);
    expect((await mf.dispatchFetch(url, signed("ping", "{}"))).status).toBe(204);
    const pending = delivery("check_run", 1, "success", { status: "in_progress" });
    expect((await mf.dispatchFetch(url, pending)).status).toBe(204);
  } finally { await mf.dispose(); }
}, 15000);

it("uses the Worker entry point and SQLite Durable Object for check suites", async () => {
  const script = buildSync({ entryPoints: ["src/index.ts"], external: ["cloudflare:workers"], bundle: true, format: "esm", write: false }).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, script, compatibilityDate: "2026-01-01",
    bindings: { GITHUB_WEBHOOK_SECRET: secret, PLUGIN_KEY: "plugin", HUB_KEY: "board" },
    durableObjects: { HUB: { className: "Hub", useSQLite: true } },
  }));
  try {
    const base = "https://hub.test";
    const url = base + "/hooks/github";
    expect((await mf.dispatchFetch(url, { method: "POST" })).status).toBe(401);
    const init = await mf.dispatchFetch(base + "/mcp/plugin", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    const session = init.headers.get("Mcp-Session-Id")!;
    const call = watch({ ...target, event: "check_suite" });
    const res = await mf.dispatchFetch(base + "/mcp/plugin", { ...call, headers: { "Mcp-Session-Id": session } });
    expect(await res.json()).toMatchObject({ result: { isError: false } });
    expect((await mf.dispatchFetch(url, delivery("check_suite"))).status).toBe(204);
    const snapshot = await mf.dispatchFetch(base + "/api/admin/export", { headers: { Authorization: "Bearer board" } });
    expect(await snapshot.json()).toMatchObject({ counts: { ci_watches: 0, ci_receipts: 1, inbox: 1 } });
  } finally { await mf.dispose(); }
}, 15000);
