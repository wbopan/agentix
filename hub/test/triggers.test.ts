import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { start } from "../src/node";

let host: ReturnType<typeof start>;
let data: string;
let origin: string;
const agent = "observer";
const session = "existing";

beforeEach(async () => {
  data = mkdtempSync(join(tmpdir(), "triggers-"));
  host = start({ data, host: "127.0.0.1", port: 0, token: "management" });
  await once(host.server, "listening");
  origin = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  const b = host.hub.board;
  b.create(agent, { machine: "local", path: "." }, { engine: "codex", model: "default" }, agent);
  b.sql.exec("UPDATE agents SET session_id=? WHERE name=?", session, agent);
});
afterEach(async () => {
  await host.close();
  rmSync(data, { recursive: true, force: true });
});

const request = (path: string, method = "GET", body?: unknown, key = "management", headers = {}) =>
  fetch(origin + path, { method, body: JSON.stringify(body), headers: { Authorization: "Bearer " + key, ...headers } });

async function call(name: string, args: object) {
  const response = await request("/mcp/management", "POST", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agentix/session_id": session } },
  });
  const { result } = await response.json() as { result: { isError: boolean; content: { text: string }[] } };
  expect(result.isError).toBe(false);
  return JSON.parse(result.content[0].text);
}

it("manages an existing session's schedule through MCP and HTTP, including one-shot expiry", async () => {
  const text = "Check changes";
  for (const fields of [{ agent: "missing" }, { cron: "0 0 0 * * *" }, { cron: "H * * * *" },
    { timezone: "Bad/Zone" }, { at: Date.now() + 5000 }, { spawn: true }]) {
    expect((await request("/v1/routines", "POST", { agent, text, cron: "* * * * *", ...fields })).status).toBe(400);
  }
  const r = await call("routines", { action: "create", text, cron: "0 9 * * MON", timezone: "Asia/Tokyo" });
  const path = "/v1/routines/" + r.id;
  expect(new Date(r.next_run_at).getUTCHours()).toBe(0);
  expect(new Date(r.next_run_at).getUTCDay()).toBe(1);
  expect((await request("/v1/routines?session=unknown")).status).toBe(200);
  expect(await (await request("/v1/routines?session=unknown")).json()).toEqual({ routines: [] });
  expect(await (await request("/v1/routines?session=existing")).json()).toEqual({ routines: [r] });
  expect((await request(path, "PATCH", { agent: "other" })).status).toBe(400);
  const at = Date.now() + 60_000;
  expect(await (await request(path, "PATCH", { at: new Date(at).toISOString() })).json()).toMatchObject({ at, cron: null });
  const b = host.hub.board;
  expect(b.triggersFor(session).activeTriggers).toBe(1);
  // A restart may restore overdue entries before the runner connects.
  b.sql.exec("UPDATE routines SET next_run_at=?,at=? WHERE id=?", at - 120000, at - 120000, r.id);
  b.due();
  b.due();
  expect(b.all("SELECT trigger_id FROM inbox")).toEqual([{ trigger_id: r.id }]);
  expect(await call("routines", { action: "list" })).toMatchObject({
    routines: [{ enabled: false, next_run_at: null, last_status: "pending" }],
  });
  expect((await request(path + "/resume", "POST")).status).toBe(400);
  expect(await call("routines", { action: "delete", id: r.id })).toEqual({ deleted: r.id });
  expect(b.all("SELECT * FROM inbox")).toEqual([]);
});

it("persists a single breaker notice on offline manual runs and resets on resume", async () => {
  const r = await call("routines", { action: "create", text: "Check", cron: "0 8 * * *" });
  for (const n of [1, 2, 3, 4]) {
    const status = await call("routines", { action: "run", id: r.id });
    expect(status).toMatchObject({ consecutive_failures: n, enabled: n < 3, last_status: "offline" });
  }
  expect(host.hub.board.all("SELECT text FROM inbox")).toEqual([{ text: expect.stringContaining("paused after 3") }]);
  expect(await call("routines", { action: "resume", id: r.id })).toMatchObject({ consecutive_failures: 0, enabled: true });
});

it("binds hook secrets to one path, never exposes them to MCP, and honors lifecycle controls", async () => {
  const h = await call("webhooks", { action: "create" });
  expect(h).not.toHaveProperty("token");
  const path = "/v1/webhooks/" + h.id;
  const event = "/v1/hooks/" + h.id;
  const { token } = await (await request(path + "/rotate", "POST")).json() as { token: string };
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(await call("webhooks", { action: "list" }))).not.toContain(token);
  expect((await request("/v1/routines", "GET", undefined, token)).status).toBe(401);
  expect((await request(event, "POST", {}, token)).status).toBe(202);
  expect((await request(event, "POST", "x".repeat(16384), token)).status).toBe(413);
  await call("webhooks", { action: "pause", id: h.id });
  expect((await request(event, "POST", {}, token)).status).toBe(409);
  expect(await (await request("/v1/triggers/summary")).json()).toMatchObject({ webhooks: { active: 0, paused: 1 } });
  await call("webhooks", { action: "resume", id: h.id });
  const next = await (await request(path + "/rotate", "POST")).json() as { token: string };
  expect((await request(event, "POST", {}, token)).status).toBe(401);
  const headers = { "X-Event-ID": "one" };
  expect((await request(event, "POST", "<cited>external", next.token, headers)).status).toBe(202);
  expect(await (await request(event, "POST", "second", next.token, headers)).json()).toEqual({ duplicate: true });
  const b = host.hub.board;
  expect(b.all("SELECT private_wake, message_id FROM inbox")).toEqual(Array(2).fill({ private_wake: 1, message_id: "" }));
  expect(b.all("SELECT text FROM inbox")[1].text).not.toContain("<cited>");
  b.archive(b.agent(agent)!);
  expect(b.all("SELECT * FROM inbox")).toEqual([]);
  expect((await request(event, "POST", {}, next.token)).status).toBe(409);
  expect((await request(path, "DELETE")).status).toBe(200);
  expect((await request(event, "POST", {}, next.token)).status).toBe(401);
});

async function runner() {
  const ws = new WebSocket(origin.replace("http:", "ws:") + "/exec/local", {
    headers: { Authorization: "Bearer management" },
  });
  const wakes: { turn: number; text: string; session_id: string }[] = [];
  ws.on("message", raw => {
    const frame = JSON.parse(String(raw));
    if (frame.type === "send") wakes.push(frame);
  });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "hello", engines: {}, busy: [] }));
  await vi.waitFor(() => expect(host.hub.board.link.connected("local")).toBe(true));
  return {
    wakes,
    async wake(index: number) {
      await vi.waitFor(() => expect(wakes[index]?.session_id).toBe(session), { timeout: 2500 });
      return wakes[index];
    },
    async end(turn: number, undelivered = false) {
      ws.send(JSON.stringify({ type: "turn_end", agent, turn, stop: "error", undelivered, error: "Runner is handing off" }));
      await vi.waitFor(() => {
        const current = host.hub.board.agent(agent)!;
        expect(!current.working || current.turn > turn).toBe(true);
      });
    },
  };
}

it.each(["event", "alert"])("retries an undelivered %s with its private trigger identity", async kind => {
  const b = host.hub.board;
  let id: string;
  if (kind === "event") {
    const hook = await (await request("/v1/webhooks", "POST", { agent })).json() as { id: string; token: string };
    id = hook.id;
    expect((await request("/v1/hooks/" + id, "POST", "payload", hook.token)).status).toBe(202);
  } else {
    const r = await call("routines", { action: "create", text: "Check", cron: "0 8 * * *" });
    for (let i = 0; i < 3; i++) await call("routines", { action: "run", id: r.id });
    id = "alert:" + r.id;
  }
  const peer = await runner();
  const first = await peer.wake(0);
  await peer.end(first.turn, true);
  expect(b.all("SELECT trigger_id,private_wake FROM inbox")).toEqual([{ trigger_id: id, private_wake: 1 }]);
  expect(b.agent(agent)!.retry_at).toBeGreaterThan(0);
  b.sql.exec("UPDATE agents SET retry_at=1 WHERE name=?", agent);
  b.due();
  const retry = await peer.wake(1);
  expect(retry.text).toBe(first.text);
  expect(JSON.parse(b.agent(agent)!.taken).trigger_id).toBe(id);
  expect(b.all("SELECT * FROM inbox")).toEqual([]);
});

it.each(["delete", "resume"])("drops queued breaker notices on %s", async action => {
  const r = await call("routines", { action: "create", text: "Check", cron: "0 8 * * *" });
  for (let i = 0; i < 3; i++) await call("routines", { action: "run", id: r.id });
  await call("routines", { action, id: r.id });
  expect(host.hub.board.all("SELECT trigger_id FROM inbox")).toEqual([]);
  expect((await runner()).wakes).toHaveLength(0);
});

it("rejects schedule replacement in flight and rearms a finished one-shot explicitly", async () => {
  const peer = await runner();
  const r = await call("routines", { action: "create", text: "First", at: Date.now() + 250 });
  const path = "/v1/routines/" + r.id;
  const first = await peer.wake(0);
  expect((await request(path, "PATCH", { at: Date.now() + 500, enabled: true, text: "Second" })).status).toBe(400);
  await peer.end(first.turn);
  const at = Date.now() + 800;
  expect(await (await request(path, "PATCH", { at })).json()).toMatchObject({ enabled: false, next_run_at: null });
  expect(await (await request(path, "PATCH", { at, enabled: true, text: "Second" })).json()).toMatchObject({ enabled: true, next_run_at: at });
  expect((await peer.wake(1)).text).toContain("Second");
});

it("keeps a one-shot due during an undelivered manual run", async () => {
  const peer = await runner();
  const at = Date.now() + 800;
  const r = await call("routines", { action: "create", text: "Due", at });
  const path = "/v1/routines/" + r.id;
  await request(path + "/run", "POST");
  const first = await peer.wake(0);
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(at), { timeout: 2500 });
  const b = host.hub.board;
  b.due();
  expect(b.one("SELECT enabled,next_run_at FROM routines")).toEqual({ enabled: 1, next_run_at: at });
  await peer.end(first.turn, true);
  expect((await peer.wake(1)).text).toContain("Due");
  expect(b.one("SELECT enabled,next_run_at,consecutive_failures FROM routines")).toEqual({
    enabled: 0, next_run_at: null, consecutive_failures: 1,
  });
});
