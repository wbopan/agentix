import { SYSTEM } from "../src/board/base";
import { CI_PREFIX } from "../src/board/ci";
import { boardSnapshot } from "../src/board/recycle";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attach } from "../src/hub/local";
import { TestEngine } from "./local-engine";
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
  const engine = new TestEngine("local");
  attach(host.hub, engine);
  const wakes = engine.turns;
  await vi.waitFor(() => expect(host.hub.board.link.connected("local")).toBe(true));
  return {
    engine, wakes,
    async wake(index: number) {
      await vi.waitFor(() => expect(wakes[index]?.session_id).toBe(session), { timeout: 2500 });
      return wakes[index];
    },
    async end(turn: number, undelivered = false) {
      engine.receive({ type: "turn_end", agent, turn, stop: "error", undelivered, error: "Runner is handing off" });
      await vi.waitFor(() => {
        const current = host.hub.board.agent(agent)!;
        expect(!current.working || current.turn > turn).toBe(true);
      });
    },
  };
}

function addPeer(name: string, parent?: string) {
  const b = host.hub.board;
  b.create(name, { machine: "local", path: "." }, { engine: "codex", model: "default" }, name);
  b.sql.exec("UPDATE agents SET session_id=?,spawned_by=? WHERE name=?", name, parent ?? "", name);
}

it("ignores a replayed end frame both while idle and during a new direct turn", async () => {
  const b = host.hub.board;
  addPeer("parent");
  addPeer("sender");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const { engine, wake } = await runner();
  b.post("sender", agent, "Review", "Check the patch", [agent]);
  const failure = { type: "turn_end" as const, agent, turn: (await wake(0)).turn, stop: "error", error: "Failed once" };
  engine.receive({ ...failure, turn: failure.turn - 1 });
  expect(b.agent(agent)).toMatchObject({ working: 1, turn: failure.turn });
  engine.receive(failure);
  const recipients = () => b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=?", SYSTEM);
  expect(recipients()).toEqual([{ name: "sender" }]);
  const finished = b.agent(agent);
  engine.receive(failure);
  engine.receive({ ...failure, agent: null, session_id: session });
  expect(recipients()).toEqual([{ name: "sender" }]);
  expect(b.agent(agent)).toEqual(finished);
  engine.receive({ type: "own_turn", session_id: session });
  const direct = b.agent(agent);
  expect(direct).toMatchObject({ working: 2, turn: failure.turn });
  engine.receive({ ...failure, stop: "cancelled" });
  engine.receive(failure);
  expect(b.agent(agent)).toEqual(direct);
  expect(recipients()).toEqual([{ name: "sender" }]);
  engine.receive({ type: "own_end", session_id: session, stop: "error", error: "Direct input failed" });
  expect(recipients()).toEqual([{ name: "sender" }, { name: "parent" }]);
});

it("does not forward the failure of a system report up another level", async () => {
  const b = host.hub.board;
  addPeer("parent");
  addPeer("sender", "parent");
  const { engine, wake } = await runner();
  b.post("sender", agent, "Review", "Check the patch", [agent]);
  engine.receive({ type: "turn_end", agent, turn: (await wake(0)).turn, stop: "error", error: "Build failed" });
  const sender = b.agent("sender")!;
  expect(sender.working).toBe(1);
  engine.receive({ type: "turn_end", agent: "sender", turn: sender.turn, stop: "error", error: "Report failed" });
  expect(b.agent("sender")!.last_error).toContain("Report failed");
  expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=?", SYSTEM)).toEqual([{ name: "sender" }]);
  expect(b.agent("parent")!.working).toBe(0);
});

it("preserves a real requester when its post arrives with a system notice", async () => {
  const b = host.hub.board;
  addPeer("parent");
  addPeer("sender");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  b.post(SYSTEM, agent, "Notice", "Previous failure", [agent], false, undefined, "direct");
  b.post("sender", agent, "Review", "New request", [agent]);
  const { wake, end } = await runner();
  const first = await wake(0);
  expect(first.text).toContain("Previous failure");
  expect(first.text).toContain("New request");
  await end(first.turn);
  expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=? ORDER BY seq", SYSTEM))
    .toEqual([{ name: agent }, { name: "sender" }]);
});

it.each([
  { restart: false, notice: false, request: false },
  { restart: true, notice: false, request: false },
  { restart: false, notice: true, request: false },
  { restart: true, notice: true, request: true },
])("routes a failed self-wake mixed with a subscription only to direct requesters %j", async scenario => {
  const b = host.hub.board;
  for (const name of ["parent", "source", "requester"]) addPeer(name);
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  b.post("source", agent, "Start", "Earlier post", []);
  expect(b.call(b.agent(agent)!, "subscribe", { channel: agent, from: "source" }).isError).toBe(false);
  b.post(agent, agent, "Timer", "Self reminder", [agent], true);
  b.post("source", agent, "Update", "Subscribed activity", []);
  if (scenario.notice) b.post(SYSTEM, agent, "Notice", "Previous failure", [agent], false, undefined, "direct");
  if (scenario.request) b.post("requester", agent, "Review", "Please review", [agent]);
  const { engine, wake, end } = await runner();
  let turn = await wake(0);
  expect(turn.text).toContain("Self reminder");
  expect(turn.text).toContain("Subscribed activity");
  if (scenario.notice) expect(turn.text).toContain("Previous failure");
  if (scenario.request) expect(turn.text).toContain("Please review");
  if (scenario.restart) {
    engine.receive({ type: "turn_end", agent, turn: turn.turn, stop: "error", error: "agy restarted" });
    turn = await wake(1);
    expect(turn.by).toBe("runner");
  }
  await end(turn.turn);
  expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=? AND name!=?", SYSTEM, agent))
    .toEqual(scenario.request ? [{ name: "requester" }] : []);
});

async function deliverInput(kind: string) {
  const b = host.hub.board;
  if (kind === "webhook") {
    const hook = await (await request("/v1/webhooks", "POST", { agent })).json() as { id: string; token: string };
    expect((await request("/v1/hooks/" + hook.id, "POST", "build", hook.token)).status).toBe(202);
  } else if (kind === "scheduled post") {
    b.post(agent, agent, "Timer", "Check back", [agent], true);
  } else if (kind === "system") {
    b.post(SYSTEM, agent, "Notice", "Previous failure", [agent], false, undefined, "direct");
  } else {
    b.sql.exec("INSERT INTO inbox(agent,text,ts,private_wake) VALUES(?,?,?,?)",
      agent, kind === "CI" ? CI_PREFIX + "build" : "Check back", b.now(), Number(kind !== "CI"));
    b.pump(agent);
  }
}

async function replyCheck(kind: string) {
  const b = host.hub.board;
  addPeer("parent");
  addPeer("requester");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const peer = await runner();
  if (kind === "peer") b.post("requester", agent, "Review", "Review changes", [agent]);
  else await deliverInput(kind);
  const first = await peer.wake(0);
  peer.engine.receive({ type: "turn_end", agent, turn: first.turn, stop: "end_turn" });
  const check = await peer.wake(1);
  expect(check.text).toContain("[System check]");
  expect(b.agent(agent)).toMatchObject({ taken: null, turn_nudge_count: 1 });
  return { ...peer, check };
}

it.each(["peer", "webhook", "private reminder", "CI", "system", "scheduled post"])(
  "keeps the failure destination of a %s when a reply check is refused", async kind => {
    const b = host.hub.board;
    const { check, end } = await replyCheck(kind);
    await end(check.turn, true);
    const to = kind === "peer" ? "requester" : kind === "system" || kind === "scheduled post" ? "" : "parent";
    expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=? AND name!=?", SYSTEM, agent))
      .toEqual(to ? [{ name: to }] : []);
    expect(b.all("SELECT * FROM inbox")).toEqual([]);
    if (kind === "webhook") expect(b.one("SELECT last_status FROM webhooks")?.last_status).toBe("ok");
  });

it.each(["error", "end_turn"])("keeps the reply reminder limit and requester across a restart ending in %s", async stop => {
  const b = host.hub.board;
  const { engine, wake, wakes, check, end } = await replyCheck("peer");
  engine.receive({ type: "turn_end", agent, turn: check.turn, stop: "error", error: "agy restarted" });
  const resume = await wake(2);
  await end(resume.turn, true);
  b.sql.exec("UPDATE agents SET retry_at=1 WHERE name=?", agent);
  b.due();
  const retry = await wake(3);
  expect(retry).toMatchObject({ by: "runner", text: resume.text });
  engine.receive({ type: "turn_end", agent, turn: retry.turn, stop });
  expect(wakes.filter(w => w.agent === agent)).toHaveLength(4);
  expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=?", SYSTEM))
    .toEqual(stop === "error" ? [{ name: "requester" }] : []);
  expect(b.agent(agent)).toMatchObject({ working: 0, turn_nudge_count: 1, turn_outcome: stop === "error" ? "failed" : "not_given" });
});

it.each(["private reminder", "CI", "webhook"])("still reports a failed %s to the spawner", async kind => {
  const b = host.hub.board;
  addPeer("parent");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const { wake, end } = await runner();
  await deliverInput(kind);
  await end((await wake(0)).turn);
  expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=?", SYSTEM)).toEqual([{ name: "parent" }]);
});

it.each(["private reminder", "CI", "webhook", "scheduled post", "system"])(
  "preserves the failure destination of a %s after an engine restart", async kind => {
    const b = host.hub.board;
    addPeer("parent");
    b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
    const { engine, wake, end } = await runner();
    await deliverInput(kind);
    const first = await wake(0);
    engine.receive({ type: "turn_end", agent, turn: first.turn, stop: "error", error: "agy restarted" });
    const resumed = await wake(1);
    expect(resumed.by).toBe("runner");
    await end(resumed.turn);
    const shouldReport = kind !== "scheduled post" && kind !== "system";
    expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=? AND name='parent'", SYSTEM))
      .toEqual(shouldReport ? [{ name: "parent" }] : []);
  });

it.each([["stop", 2], ["limit", 3], ["disabled", 1]] as const)("keeps a webhook's terminal status after a direct reply following %s", async (action, restarts) => {
  const b = host.hub.board;
  addPeer("parent");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  b.policies.autoResumeMax = action === "disabled" ? 0 : 2;
  const { engine, wake, wakes } = await runner();
  await deliverInput("webhook");
  for (let i = 0; i < restarts; ++i) {
    const turn = await wake(i);
    if (i > 0) expect(turn.by).toBe("runner");
    if (action === "stop" && i === 1) {
      expect((await request("/api/agents/" + agent + "/stop", "POST", {})).status).toBe(200);
    }
    engine.receive({ type: "turn_end", agent, turn: turn.turn, stop: "error", error: "agy restarted" });
  }
  const status = action === "stop" ? "cancelled" : "interrupted";
  const result = () => b.one("SELECT last_status FROM webhooks")?.last_status;
  expect(result()).toBe(status);
  expect(b.agent(agent)).toMatchObject({ working: 0, taken: null, turn_outcome: action === "stop" ? "stopped" : "failed" });
  expect(wakes.filter(w => w.agent === agent)).toHaveLength(restarts);
  engine.receive({ type: "own_turn", session_id: session });
  expect(b.call(b.agent(agent)!, "send_message", { text: "Reply", last_message: true, notify: false }).isError).toBe(false);
  engine.receive({ type: "own_end", session_id: session, stop: "end_turn" });
  expect(result()).toBe(status);
  expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=?", SYSTEM))
    .toEqual(action === "stop" ? [] : [{ name: "parent" }]);
});

it.each(["retry", "delete", "direct turn", "reconnect", "replace session"])("keeps a rejected restart notice separate from a consumed webhook on %s", async action => {
  const b = host.hub.board;
  addPeer("parent");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  let peer = await runner();
  const { engine, wakes, wake, end } = peer;
  const hook = await (await request("/v1/webhooks", "POST", { agent })).json() as { id: string; token: string };
  expect((await request("/v1/hooks/" + hook.id, "POST", "already consumed", hook.token)).status).toBe(202);
  const first = await wake(0);
  expect(first.text).toContain("already consumed");
  engine.receive({ type: "turn_end", agent, turn: first.turn, stop: "error", error: "agy restarted" });
  const resumed = await wake(1);
  expect(resumed.text).not.toContain("already consumed");
  await end(resumed.turn, true);
  expect(b.agent(agent)!.retry_at).toBeGreaterThan(0);
  if (action === "delete") expect((await request("/v1/webhooks/" + hook.id, "DELETE")).status).toBe(200);
  if (action === "replace session") engine.receive({ type: "session", agent, session_id: "next", recycled_from: session });
  if (action === "direct turn") {
    engine.receive({ type: "own_turn", session_id: session });
    expect(b.call(b.agent(agent)!, "send_message", { text: "Reply", last_message: true, notify: false }).isError).toBe(false);
    engine.receive({ type: "own_end", session_id: session, stop: "end_turn" });
    expect(b.one("SELECT last_status FROM webhooks")?.last_status).toBeNull();
  } else {
    b.sql.exec("UPDATE agents SET retry_at=1 WHERE name=?", agent);
    if (action === "reconnect") {
      await host.close();
      host = start({ data, host: "127.0.0.1", port: 0, token: "management" });
      await once(host.server, "listening");
      peer = await runner();
    } else b.due();
  }
  if (action === "delete" || action === "replace session") {
    if (action === "replace session") expect(b.one("SELECT last_status FROM webhooks")?.last_status).toBe("cancelled");
    expect(b.all("SELECT * FROM inbox")).toEqual([]);
    expect(wakes).toHaveLength(2);
    expect(b.agent(agent)).toMatchObject({ retries: 0, working: 0 });
    return;
  }
  const retry = await peer.wake(action === "reconnect" ? 0 : 2);
  expect(retry).toMatchObject({ text: resumed.text, by: "runner", session_id: session });
  await peer.end(retry.turn);
  const current = host.hub.board;
  expect(current.one("SELECT last_status FROM webhooks")?.last_status).toBe("error");
  expect(current.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=?", SYSTEM)).toEqual([{ name: "parent" }]);
  expect(current.all("SELECT * FROM inbox")).toEqual([]);
});

it.each(["user", "peer"])("keeps the original %s request separate when retrying a restart notice", async kind => {
  const b = host.hub.board;
  addPeer("parent");
  addPeer("sender");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const { engine, wake, end } = await runner();
  if (kind === "user") b.say(agent, "Original input");
  else b.post("sender", agent, "Task", "Original input", [agent]);
  const first = await wake(0);
  engine.receive({ type: "turn_end", agent, turn: first.turn, stop: "error", error: "agy restarted" });
  const interrupted = await wake(1);
  await end(interrupted.turn, true);
  b.say(agent, "New input");
  b.sql.exec("UPDATE agents SET retry_at=1 WHERE name=?", agent);
  b.due();
  const retry = await wake(2);
  expect(retry.text).toBe(interrupted.text);
  expect(retry.text).not.toContain("Original input");
  expect(retry.text).not.toContain("New input");
  expect(b.agent(agent)).toMatchObject({
    turn_source: kind === "user" ? "person" : "board",
    turn_message_id: kind === "user" ? agent + "#1" : "",
  });
  await end(retry.turn);
  expect(b.all("SELECT name FROM posts JOIN mentions USING(seq) WHERE sender=?", SYSTEM))
    .toEqual([{ name: kind === "user" ? "parent" : "sender" }]);
  expect((await wake(4)).text).toBe("New input");
  expect(engine.turns.map(turn => turn.session_id))
    .toEqual([session, session, session, kind === "user" ? "parent" : "sender", session]);
  expect(b.agent(agent)).toMatchObject({ turn_source: "person", turn_message_id: agent + "#2" });
});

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
  expect(first.text).toContain(kind === "event" ? "[Webhook event]" : "[Routine alert]");
  expect(first.text).not.toContain("scheduled wake-up");
  await peer.end(first.turn, true);
  const waiting = b.agent(agent);
  await peer.end(first.turn, true);
  expect(b.agent(agent)).toEqual(waiting);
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

it("clears a board reminder before the local engine has a transcript", async () => {
  const engine = new TestEngine("local");
  attach(host.hub, engine);
  const b = host.hub.board;
  b.sql.exec("UPDATE agents SET pin='toplevel' WHERE name=?", agent);
  const mark = () => request("/v1/sessions/existing/unread", "POST");
  const read = () => request("/v1/sessions/existing/read", "POST");
  expect((await mark()).status).toBe(200);
  engine.hasTranscript = () => true;
  expect((await read()).status).toBe(404);
  expect(b.one("SELECT session FROM manual_unread")?.session).toBe(session);
  engine.hasTranscript = () => false;
  expect((await read()).status).toBe(200);
  expect(await (await request("/v1/sessions")).json()).toMatchObject({
    sessions: [{ is_home: true, manual_unread: false }, { id: session, manual_unread: false }],
  });
  expect(b.all("SELECT * FROM manual_unread")).toEqual([]);
  expect((await request("/v1/sessions/unknown/read", "POST")).status).toBe(404);
});

it.each(["runner", "hub"])("carries a manual unread mark to the replacement session on %s recycle", async source => {
  const b = host.hub.board;
  b.sql.exec("UPDATE agents SET pin='toplevel' WHERE name=?", agent);
  expect((await request("/v1/sessions/existing/unread", "POST")).status).toBe(200);
  const marker = b.one("SELECT marked_at FROM manual_unread WHERE session=?", session);
  if (source === "runner") b.receive("local", { type: "session", agent, session_id: "next", recycled_from: session });
  else b.commitUserRecycle(agent, session, "next", "Resume");
  expect(await (await request("/v1/sessions")).json()).toMatchObject({
    sessions: [expect.objectContaining({ id: "next", manual_unread: true })],
  });
  expect(b.all("SELECT session, marked_at FROM manual_unread")).toEqual([{ session: "next", ...marker }]);
});

it("merges routine deadlines with posts in the session list and overview and removes paused entries", async () => {
  const b = host.hub.board;
  b.sql.exec("UPDATE agents SET pin='toplevel' WHERE name=?", agent);
  const r = await call("routines", { action: "create", at: Date.now() + 120000, text: "Private instructions" });
  const at = Math.round(r.at / 1000);
  expect(b.upcomingWakes().get(agent)?.at).toBe(at);
  const overview = async () => (await request("/v1/sessions/existing/overview")).json();
  expect(await overview()).toMatchObject({ scheduled: [{ routine_id: r.id, at, paused: false, consecutive_failures: 0 }] });
  expect(JSON.stringify(await overview())).not.toContain("Private instructions");
  expect(await (await request("/v1/sessions")).json()).toMatchObject({ sessions: [expect.objectContaining({ next_wake: at })] });
  const earlier = Date.now() + 60000;
  b.sql.exec("INSERT INTO later(sender,channel,title,text,recipients,at) VALUES(?,?,?,?,?,?)",
    agent, agent, "Soon", "Check", JSON.stringify([agent]), earlier);
  expect(b.upcomingWakes().get(agent)?.title).toBe("Soon");
  expect(await overview()).toMatchObject({ scheduled: [{ title: "Soon" }, { routine_id: r.id }] });
  await call("routines", { action: "pause", id: r.id });
  expect(await overview()).toMatchObject({ scheduled: [{ title: "Soon" }] });
  b.sql.exec("UPDATE later SET title='',private_wake=1");
  expect(b.upcomingWakes().get(agent)?.text).toBe("");
});

it("round-trips labels, relative deadlines and timezone and runs a one-off override", async () => {
  const before = Date.now();
  const r = await call("routines", { action: "create", title: "Queue", text: "Normal", delay_minutes: 12 });
  expect(r.title).toBe("Queue");
  expect(r.at).toBeGreaterThanOrEqual(before + 720000);
  expect(r.at).toBeLessThanOrEqual(Date.now() + 720000);
  expect(r.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(r.next_run_local).toContain(r.timezone);
  const peer = await runner();
  const status = await call("routines", { action: "run", id: r.id, text: "Once" });
  expect(status).toMatchObject({ text: "Normal", at: r.at });
  const { text } = await peer.wake(0);
  expect(text).toContain("Routine wake");
  expect(text).toContain("Once");
  expect(text).not.toContain("Normal");
  const hook = await call("webhooks", { action: "create", title: "Builds" });
  expect(hook.title).toBe("Builds");
  expect((await request("/v1/routines", "POST", { agent, text: "x", delay_minutes: 1, cron: "0 1 * * *" })).status).toBe(400);
});

it("reports a scheduled self-post independently of the next wake in an MCP channel listing", async () => {
  const b = host.hub.board;
  addPeer("peer");
  b.post(agent, agent, "Start", "Ready", []);
  const listing = async (title: string, selfWake: boolean) => {
    const res = await request("/mcp/management", "POST", {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "agents", arguments: { channel: agent }, _meta: { "agentix/session_id": session } },
    });
    const { result } = await res.json() as { result: { content: { text: string }[] } };
    expect(result).toMatchObject({
      isError: false,
      content: [{ text: expect.stringContaining("UTC+8 (" + title + ")") }],
      _meta: { "agentix/agents": { [agent]: { status: "idle", self_wake: selfWake } } },
    });
    for (const text of [result.content[0].text, b.call(b.agent(agent)!, "agents", {}).text]) {
      expect(text).toContain("UTC+8 (" + title + ")");
      expect(text.match(/wakes itself at /g) ?? []).toHaveLength(Number(selfWake));
      expect(text.includes("UTC+8 (Dream)")).toBe(selfWake);
      expect(text).not.toContain("Private note");
      if (selfWake) expect(text.indexOf("UTC+8 (" + title + ")")).toBeLessThan(text.indexOf("wakes itself at"));
    }
  };
  await call("routines", { action: "create", title: "Review", text: "Private note", delay_minutes: 10 });
  await listing("Review", false);
  const post = { channel: agent, to: [agent], text: "Check", title: "Dream", replace_key: "dream",
    at: new Date(Date.now() + 3600_000).toISOString() };
  expect(b.call(b.agent(agent)!, "post", { ...post, private: true }).isError).toBe(false);
  await listing("Review", true);
  expect(b.call(b.agent("peer")!, "post", { ...post, title: "Earlier", at: new Date(Date.now() + 180_000).toISOString() }).isError).toBe(false);
  await listing("Earlier", true);
  expect(b.call(b.agent(agent)!, "cancel_scheduled", { replace_key: "dream" }).isError).toBe(false);
  await listing("Earlier", false);
});

it.each(["@" + agent, "Daily reviewer", session])("recognizes scheduled posts addressed by %s until delivery", async ref => {
  const b = host.hub.board;
  addPeer("peer");
  b.sql.exec("UPDATE agents SET display_name='Daily reviewer', pin='toplevel' WHERE name=?", agent);
  const me = b.agent(agent)!;
  b.post(agent, agent, "Start", "Ready", []);
  const at = new Date(Date.now() + 3600_000).toISOString();
  const post = { channel: agent, to: [ref], at, title: "Review", text: "Check" };
  expect(b.call(b.agent("peer")!, "post", { ...post, to: [ref, "DAILY REVIEWER"], title: "Peer timer" }).isError).toBe(false);
  expect(boardSnapshot(b, me)).toContain("Peer timer");
  expect(b.call(me, "post", post).isError).toBe(false);
  expect(b.triggersFor(session).scheduledWakes).toMatchObject([
    { title: "Peer timer", selfWake: false }, { title: "Review", selfWake: true },
  ]);
  expect(await (await request("/v1/sessions/existing/overview")).json()).toMatchObject({ scheduled: [
    { title: "Peer timer", self_wake: false }, { title: "Review", self_wake: true },
  ] });
  const listing = () => b.call(me, "agents", { channel: agent });
  expect(listing()._meta?.["agentix/agents"]).toMatchObject({ [agent]: { self_wake: true } });
  expect(listing().text.match(/wakes itself at /g)).toHaveLength(1);
  b.sql.exec("UPDATE later SET at=?", Date.now() - 1);
  b.due();
  expect(b.all("SELECT p.title, m.name FROM mentions m JOIN posts p ON m.seq=p.seq WHERE p.title IN ('Peer timer','Review') ORDER BY p.seq"))
    .toEqual([{ title: "Peer timer", name: agent }, { title: "Review", name: agent }]);
  expect(listing()._meta?.["agentix/agents"]).toMatchObject({ [agent]: { self_wake: false } });
  expect(listing().text).not.toContain("wakes itself at");
});

it("labels the board time for a routine running in another time zone", async () => {
  const b = host.hub.board;
  addPeer("parent");
  b.post(agent, agent, "Start", "Ready", []);
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const routine = await call("routines", {
    action: "create", title: "Check", text: "Queue", cron: "15 8 * * *", timezone: "America/New_York",
  });
  expect(routine.next_run_local).toContain("08:15:00 America/New_York");
  const time = new Date(routine.next_run_at + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ") + " UTC+8";
  const parent = b.agent("parent")!;
  const listing = () => b.call(parent, "agents", {}).text;
  expect(listing()).toContain("routine at " + time + " (Check)");
  expect(listing()).not.toContain("wakes itself at");
  expect(b.call(b.agent(agent)!, "post", { channel: agent, to: [agent], title: "Self", text: "Review",
    at: new Date(routine.next_run_at).toISOString() }).isError).toBe(false);
  expect(listing()).toContain("routine at " + time + " (Check)");
  expect(listing()).toContain("wakes itself at " + time + " (Self)");
  expect(boardSnapshot(b, parent)).toContain("[wake " + time + "]");
});

it("projects a worker's routine and queues a private pause alert to its active spawner", async () => {
  const b = host.hub.board;
  b.create("parent", { machine: "local", path: "." }, { engine: "codex", model: "default" }, "parent");
  b.sql.exec("UPDATE agents SET session_id='lead' WHERE name='parent'");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const r = await call("routines", { action: "create", title: "Queue", text: "Private", cron: "15 8 * * *" });
  const hook = await call("webhooks", { action: "create", title: "Build" });
  const snapshot = boardSnapshot(b, b.agent(agent)!);
  expect(snapshot).toContain(hook.id);
  expect(snapshot).toContain(r.id);
  expect(snapshot).not.toContain(b.one("SELECT token FROM webhooks")!.token);
  expect(snapshot).not.toContain("Private");
  expect(await (await request("/v1/sessions/lead/overview")).json()).toMatchObject({
    tracks: [{ wait_kind: "schedule", next_wake_title: "Queue", next_wake: Math.round(r.next_run_at / 1000) }],
    scheduled: [{ routine_id: r.id, agent_session: session, cron: r.cron }],
  });
  for (let n = 0; n < 4; n++) await call("routines", { action: "run", id: r.id });
  expect(b.all("SELECT agent,private_wake FROM inbox ORDER BY id")).toEqual([
    { agent, private_wake: 1 }, { agent: "parent", private_wake: 1 },
  ]);
  expect(b.upcomingWakes().has(agent)).toBe(false);
  await call("routines", { action: "resume", id: r.id });
  expect(b.all("SELECT * FROM inbox")).toEqual([]);
});

it("escalates a failing routine once without copying private errors into the channel", async () => {
  const b = host.hub.board;
  b.create("parent", { machine: "local", path: "." }, { engine: "codex", model: "default" }, "parent");
  b.sql.exec("UPDATE agents SET session_id='lead' WHERE name='parent'");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const r = await call("routines", { action: "create", text: "Private", cron: "15 8 * * *" });
  const peer = await runner();
  for (let i = 0; i < 3; ++i) {
    await call("routines", { action: "run", id: r.id });
    await peer.end((await peer.wake(i)).turn);
  }
  expect(peer.wakes.filter(w => w.agent === "parent")).toEqual([
    expect.objectContaining({ text: expect.stringContaining("paused after 3 consecutive failures") }),
  ]);
  expect(b.all("SELECT * FROM posts WHERE text LIKE '%Runner is handing off%'")).toEqual([]);
});

it("keeps drafts pending across unrelated replies until receipt or expiry", async () => {
  const b = host.hub.board;
  b.create("parent", { machine: "local", path: "." }, { engine: "codex", model: "default" }, "parent");
  b.sql.exec("UPDATE agents SET session_id='parent-chat' WHERE name='parent'");
  b.sql.exec("UPDATE agents SET spawned_by='parent' WHERE name=?", agent);
  const me = b.agent(agent)!;
  const widget = { type: "draft", channel: "Email", recipient: "Team", body: "Draft" };
  const create = () => b.call(me, "post_widget", { text: "Please review", widget }).text.match(/msg_\d+/)![0];
  const track = async () => (await (await request("/v1/sessions/parent-chat/overview")).json() as { tracks: object[] }).tracks[0];
  const id = create();
  b.reserveUserChat(session, "Unrelated input");
  expect(await track()).toMatchObject({ status: "needs_input", status_reason: "card" });
  expect(boardSnapshot(b, me)).toContain(id);
  expect((await request("/v1/drafts", "POST", { id, action: "cancel" })).status).toBe(200);
  expect(await track()).toMatchObject({ status: "idle" });
  expect(boardSnapshot(b, me)).not.toContain(id);
  const old = create();
  b.sql.exec("UPDATE user_messages SET created_at=1 WHERE id=?", old);
  expect(await track()).toMatchObject({ status: "idle" });
  const latest = create();
  expect((await request("/v1/drafts", "POST", { id: latest, action: "send", body: "Edited" })).status).toBe(200);
  expect(await track()).not.toMatchObject({ status: "needs_input" });
});
