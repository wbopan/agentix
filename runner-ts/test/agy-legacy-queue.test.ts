import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { SendTurn } from "@agentix/protocol";
import { EngineProcess } from "../src/acp/engine";
import { buildRouter } from "../src/api/routes";
import { agySocket, AGY_DEFAULT } from "../src/engines/agy";
import { socketRoot } from "../src/env/paths";
import { Link } from "../src/link/index";
import { PluginStats } from "../src/plugins/pluginstats";
import { Store } from "../src/store/index";
import { ANSWERED_AFTER } from "../src/transcript/session";
import { AgentUse } from "../src/usage/agentuse";
import { dist, node, setup, wait } from "./cli-fixture";

function uint(n: number): number[] {
  return n < 128 ? [n] : [128 | (n & 127), ...uint(Math.floor(n / 128))];
}
function field(k: number, bytes: number[]) {
  return [...uint(8 * k + 2), ...uint(bytes.length), ...bytes];
}
function tsField(d: Date): number[] {
  return [8, ...uint(Math.floor(d.getTime() / 1000)), 16, ...uint(d.getMilliseconds() * 1e6)];
}
function plannerDone(d: Date, text = "done"): Buffer {
  const end = tsField(d);
  return Buffer.from([...field(5, [...field(1, end), ...field(8, end)]), ...field(20, field(1, [...Buffer.from(text)]))]);
}
function bgStep(d: Date): Buffer {
  return Buffer.from(field(5, [...field(1, tsField(d)), ...field(4, field(2, [...Buffer.from("run_command")]))]));
}

function userStep(d: Date, text: string): Buffer {
  return Buffer.from([...field(5, field(1, tsField(d))), ...field(19, field(2, [...Buffer.from(text)]))]);
}

it.each(["reconcile", "queued-first", "protect-bg", "protect-running", "protect-uncommitted", "protect-null-summary"])("reconciles legacy adopted AGY prompts under busy sibling (%s)", async mode => {
  const f = setup();
  const sockPath = join(socketRoot(f.state), "acp", basename(agySocket(f.home, AGY_DEFAULT)));
  const legacy = resolve(__dirname, "fixtures/legacy-host.mjs");
  const fake = resolve(__dirname, "fixtures/fake-acp.mjs");
  const env = { HOME: f.home, PATH: process.env.PATH, AGENTIX_SANDBOX: "direct", FAKE_LOG: f.log, FAKE_RECORD_DONE: "1", FAKE_SLOW_MS: "11800", LEGACY_AGYHOST: join(dist, "agyhost.mjs") };
  const old = new EngineProcess({
    kind: "agy", cwd: f.home, home: f.home, stateDir: f.state, account: AGY_DEFAULT, socketPath: sockPath,
    spawnHost: () => ({ argv: [node, legacy, f.home, sockPath, node, fake], cwd: f.home, env }),
  }, { notify() {}, request: async () => ({}), promptDone() {}, exited() {} });
  old.start();
  const { sessionId: targetId } = await old.call<{ sessionId: string }>("session/new", {});
  const { sessionId: siblingId } = await old.call<{ sessionId: string }>("session/new", {});
  const hostPid = old.hostPid!;
  onTestFinished(() => { old.detach(); try { process.kill(hostPid); } catch { /* exited */ } });

  const dir = join(f.home, ".gemini/antigravity-cli");
  mkdirSync(join(dir, "conversations"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ queuedMessages: "send-immediately" }));
  writeFileSync(join(f.state, "agy.json"), JSON.stringify({
    [targetId]: { cwd: f.home, created: Date.now() / 1000 },
    [siblingId]: { cwd: f.home, created: Date.now() / 1000 },
  }));

  const targetDb = new DatabaseSync(join(dir, "conversations", targetId + ".db"));
  onTestFinished(() => targetDb.close());
  targetDb.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");

  const siblingDb = new DatabaseSync(join(dir, "conversations", siblingId + ".db"));
  onTestFinished(() => siblingDb.close());
  siblingDb.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  siblingDb.exec("INSERT INTO steps VALUES (0,14,3,X'9a010412026869')");

  const indexDb = new DatabaseSync(join(dir, "conversation_summaries.db"));
  onTestFinished(() => indexDb.close());
  indexDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, agent_name TEXT,
    parent_conversation_id TEXT, step_count INTEGER, app_data_dir TEXT, raw_summary BLOB,
    status TEXT, not_fully_idle INTEGER
  )`);
  const upsertSummary = indexDb.prepare(`INSERT OR REPLACE INTO conversation_summaries
    (conversation_id, title, workspace_uris, agent_name, parent_conversation_id, step_count, app_data_dir, raw_summary, status, not_fully_idle)
    VALUES (?, '', ?, '', '', ?, 'antigravity-cli', X'', ?, ?)`);

  // Start inherited prompt on target, then detach so the runner adopts legacy-host.mjs with active_prompts[targetId].
  const inherited = old.call("session/prompt", { sessionId: targetId, prompt: [{ text: "PARKED" }] }).catch(String);
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  await vi.waitFor(() => expect(calls().some(c => c.method === "session/prompt" && c.params.sessionId === targetId)).toBe(true), wait);
  old.detach();
  await inherited;

  // Target has a parked background task and a completed reply after started so immediateAgyMessage allows busy2.
  const parkedAt = new Date();
  targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(0, 14, 3, Buffer.from([0x9a, 1, 4, 0x12, 2, 0x68, 0x69]));
  targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(1, 132, 1, bgStep(parkedAt));
  targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(2, 15, 3, plannerDone(parkedAt));
  upsertSummary.run(targetId, JSON.stringify(["file://" + f.home]), 3, "CASCADE_RUN_STATUS_IDLE", 0);
  upsertSummary.run(siblingId, JSON.stringify(["file://" + f.home]), 1, "CASCADE_RUN_STATUS_IDLE", 0);
  await delay(ANSWERED_AFTER * 1000);

  const { post, base } = await f.runner();
  // Confirm the runner adopted the still-running PARKED prompt on legacy-host.mjs.
  expect(calls().filter(c => c.method === "finished" && c.params.sessionId === targetId)).toHaveLength(0);
  expect((await (await fetch(`${base}/v1/sessions/${targetId}`)).json())).toMatchObject({
    session: { working: false, background: true },
  });
  // Hold the shared legacy host connection busy with an open sibling prompt so whenIdle() cannot fire.
  expect((await post(`/v1/sessions/${siblingId}/messages`, { text: "AGY_HOLD sibling" })).status, f.output()).toBe(202);
  await vi.waitFor(() => expect(calls().some(c => c.method === "session/prompt" && c.params.sessionId === siblingId)).toBe(true), wait);

  // Send immediate busy2 (2s) on target while PARKED (~11.8s) is still open: PARKED finishes first,
  // legacy-host.mjs suppresses prompt_done, then busy2 finishes while sibling keeps the connection busy.
  expect((await post(`/v1/sessions/${targetId}/messages`, { text: "busy2" })).status, f.output()).toBe(202);
  await vi.waitFor(() => expect(calls().filter(c => c.method === "finished" && c.params.sessionId === targetId)).toHaveLength(2), { timeout: 10_000 });

  // Update target SQLite to reflect completion of busy2 (or remaining work in protect-* modes).
  const doneAt = new Date();
  if (mode !== "protect-bg") targetDb.prepare("UPDATE steps SET status=3 WHERE idx=1").run();
  let stepCount = 3;
  if (mode !== "protect-uncommitted") {
    targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(stepCount++, 14, 3, userStep(doneAt, "busy2"));
  }
  targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(stepCount++, 15, 3, plannerDone(doneAt, "finished"));
  upsertSummary.run(
    targetId, JSON.stringify(["file://" + f.home]),
    mode === "protect-null-summary" ? null : stepCount,
    mode === "protect-running" ? "CASCADE_RUN_STATUS_RUNNING" : "CASCADE_RUN_STATUS_IDLE",
    mode === "protect-null-summary" ? null : (mode === "protect-running" ? 1 : 0),
  );

  // In queued-first mode, send immediately before the grace period with invert:true so the message enters
  // s.queue first and must be drained by pumpLoop/drainIdleQueues once the grace window elapses.
  if (mode !== "queued-first") await delay(5500);
  const res = await post(`/v1/sessions/${targetId}/messages`, { text: "after-idle", invert: true });
  expect(res.status, f.output()).toBe(202);
  if (mode === "queued-first") {
    await delay(900);
    expect(calls().filter(c => c.method === "session/prompt" && c.params.sessionId === targetId)).toHaveLength(2);
    expect(readFileSync(join(f.state, "pending.json"), "utf8")).toContain("_queue");
  }

  if (!mode.startsWith("protect")) {
    await vi.waitFor(() => {
      const targetPrompts = calls().filter(c => c.method === "session/prompt" && c.params.sessionId === targetId);
      expect(targetPrompts.map(c => c.params.prompt[0].text.split("\n")[0]), f.output()).toEqual(["PARKED", "busy2", "after-idle"]);
    }, { timeout: 15_000 });
    await vi.waitFor(() => expect(readFileSync(join(f.state, "pending.json"), "utf8")).not.toContain("_queue"), wait);
    // Sibling must remain undisturbed on the same legacy host.
    expect(calls().filter(c => c.method === "finished" && c.params.sessionId === siblingId)).toHaveLength(0);
  } else {
    // For protect-uncommitted, wait past the 30s s.pending prune window to prove minUserSteps still holds.
    await delay(mode === "protect-uncommitted" ? 31_000 : 3000);
    const targetPrompts = calls().filter(c => c.method === "session/prompt" && c.params.sessionId === targetId);
    expect(targetPrompts).toHaveLength(2);
    expect(readFileSync(join(f.state, "pending.json"), "utf8")).toContain("_queue");
    if (mode === "protect-uncommitted") {
      // Send a second immediate prompt after busy2 was pruned from s.pending while still uncommitted.
      // It must reserve a distinct user step so committing only busy2 still keeps after-idle queued.
      expect((await post(`/v1/sessions/${targetId}/messages`, { text: "second-immediate" })).status, f.output()).toBe(202);
      await vi.waitFor(() => expect(calls().filter(c => c.method === "finished" && c.params.sessionId === targetId)).toHaveLength(3), { timeout: 10_000 });
      const commitBusy2At = new Date();
      targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(stepCount++, 14, 3, userStep(commitBusy2At, "busy2"));
      targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(stepCount++, 15, 3, plannerDone(commitBusy2At, "busy2-done"));
      upsertSummary.run(targetId, JSON.stringify(["file://" + f.home]), stepCount, "CASCADE_RUN_STATUS_IDLE", 0);
      await delay(7500);
      const afterBusy2 = calls().filter(c => c.method === "session/prompt" && c.params.sessionId === targetId);
      expect(afterBusy2.map(c => c.params.prompt[0].text.split("\n")[0]), f.output()).toEqual(["PARKED", "busy2", "second-immediate"]);
      expect(readFileSync(join(f.state, "pending.json"), "utf8")).toContain("_queue");

      // Once second-immediate's user step is also committed and idle, after-idle must drain.
      const commitSecondAt = new Date();
      targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(stepCount++, 14, 3, userStep(commitSecondAt, "second-immediate"));
      targetDb.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(stepCount++, 15, 3, plannerDone(commitSecondAt, "second-done"));
      upsertSummary.run(targetId, JSON.stringify(["file://" + f.home]), stepCount, "CASCADE_RUN_STATUS_IDLE", 0);
      await vi.waitFor(() => {
        const drained = calls().filter(c => c.method === "session/prompt" && c.params.sessionId === targetId);
        expect(drained.map(c => c.params.prompt[0].text.split("\n")[0]), f.output()).toEqual(["PARKED", "busy2", "second-immediate", "after-idle"]);
      }, { timeout: 15_000 });
      await vi.waitFor(() => expect(readFileSync(join(f.state, "pending.json"), "utf8")).not.toContain("_queue"), wait);
    }
  }
}, 90_000);

it("Link.follow() does not emit premature turn_end while messages remain queued", async () => {
  const f = setup();
  const agyDir = join(f.home, ".gemini/antigravity-cli");
  mkdirSync(agyDir, { recursive: true });
  const store = new Store({ stateDir: f.state, agyDir, readOnly: false });
  onTestFinished(() => store.telemetry.close());
  const ps = new PluginStats({ state: f.state, convDirs: [agyDir], enabled: () => ({}) });
  const au = new AgentUse(join(f.state, "usage.db"), [agyDir]);
  const router = buildRouter({ store, pluginStats: ps, agentUse: au, startedAt: Date.now() / 1000, machineName: "m-q", readOnly: false });

  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>(r => wss.once("listening", () => r()));
  onTestFinished(() => wss.close());
  const port = (wss.address() as { port: number }).port;

  const received: Array<Record<string, unknown>> = [];
  wss.on("connection", ws => {
    ws.on("message", data => {
      const s = data.toString("utf8");
      if (s === "ping") { ws.send("pong"); return; }
      received.push(JSON.parse(s));
    });
  });

  const link = new Link(store, router, {
    machine: "m-q", key: "k-q", hubUrl: `http://127.0.0.1:${port}`,
    stateDir: f.state, enableServices: false, enableR2: false, enableMirror: false,
  });
  const runP = link.run();
  onTestFinished(async () => { link.halt(); await runP.catch(() => undefined); });
  await vi.waitFor(() => expect(received.some(m => m.type === "hello")).toBe(true), wait);

  const sid = "00000000-0000-4000-8000-000000000777";
  store.claude[sid] = { cwd: f.home, created: Date.now() / 1000, account: "claude-code" };
  const s = store.get(sid);
  const queuedItem = { id: "live1", kind: "user", text: "queued board post", ts: Date.now() / 1000, queued: true };
  store.send = () => {
    s.queue.push(queuedItem);
    return queuedItem;
  };

  const client = [...wss.clients][0];
  client.send(JSON.stringify({
    type: "send", agent: "queued-agent", turn: 1, by: "board", model: "",
    session_id: sid, engine: "claude-code", cwd: f.home, text: "queued board post",
  } satisfies SendTurn));

  // Even past the 5s + 3s quiet window, page.working is false but s.queue is non-empty:
  // Link.follow() must NOT report a false end_turn!
  await delay(8500);
  expect(received.some(m => m.type === "turn_end" && m.turn === 1)).toBe(false);

  // Once the queue drains, Link.follow() finishes cleanly after the 3s quiet rest.
  s.queue.length = 0;
  store.wake();
  await vi.waitFor(() => expect(received.some(m => m.type === "turn_end" && m.turn === 1)).toBe(true), { timeout: 6000 });
}, 25_000);

it.each(["node", "legacy"])("sends immediate AGY message without Queued badge during an active adopted turn (%s)", async hostKind => {
  const f = setup();
  const sockPath = join(socketRoot(f.state), "acp", basename(agySocket(f.home, AGY_DEFAULT)));
  const legacy = resolve(__dirname, "fixtures/legacy-host.mjs");
  const fake = resolve(__dirname, "fixtures/fake-acp.mjs");
  const env = { HOME: f.home, PATH: process.env.PATH, AGENTIX_SANDBOX: "direct", FAKE_LOG: f.log, FAKE_RECORD_DONE: "1", LEGACY_AGYHOST: join(dist, "agyhost.mjs") };
  let sessionId: string;
  if (hostKind === "legacy") {
    const old = new EngineProcess({
      kind: "agy", cwd: f.home, home: f.home, stateDir: f.state, account: AGY_DEFAULT, socketPath: sockPath,
      spawnHost: () => ({ argv: [node, legacy, f.home, sockPath, node, fake], cwd: f.home, env }),
    }, { notify() {}, request: async () => ({}), promptDone() {}, exited() {} });
    old.start();
    sessionId = (await old.call<{ sessionId: string }>("session/new", {})).sessionId;
    const hostPid = old.hostPid!;
    onTestFinished(() => { old.detach(); try { process.kill(hostPid); } catch { /* exited */ } });
    const pending = old.call("session/prompt", { sessionId, prompt: [{ text: "AGY_HOLD active" }] }).catch(String);
    await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("AGY_HOLD active"), wait);
    old.detach();
    await pending;
    writeFileSync(join(f.state, "agy.json"), JSON.stringify({ [sessionId]: { cwd: f.home, created: Date.now() / 1000 } }));
  } else {
    const { e, sessionId: sid } = await f.engine({}, "agy");
    sessionId = sid;
    const pending = e.call("session/prompt", { sessionId, prompt: [{ text: "AGY_HOLD active" }] }).catch(String);
    await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("AGY_HOLD active"), wait);
    e.detach();
    await pending;
  }

  const dir = join(f.home, ".gemini/antigravity-cli");
  mkdirSync(join(dir, "conversations"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ queuedMessages: "send-immediately" }));
  const db = new DatabaseSync(join(dir, "conversations", sessionId + ".db"));
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  db.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(0, 14, 3, userStep(new Date(), "AGY_HOLD active"));
  db.prepare("INSERT INTO steps VALUES (?,?,?,?)").run(1, 132, 1, bgStep(new Date()));

  const { post, base } = await f.runner();
  expect((await (await fetch(`${base}/v1/sessions/${sessionId}`)).json())).toMatchObject({
    session: { working: true, background: false },
  });

  // Directly send an immediate message while the adopted turn is actively running.
  const res = await post(`/v1/sessions/${sessionId}/messages`, { text: "steer-now" });
  expect(res.status, f.output()).toBe(202);
  const body = await res.json() as { item?: { queued?: boolean; behind?: boolean } };
  expect(body.item?.queued).not.toBe(true);
  expect(body.item?.behind).toBe(true);

  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  await vi.waitFor(() => {
    const prompts = calls().filter(c => c.method === "session/prompt" && c.params.sessionId === sessionId);
    expect(prompts.map(c => c.params.prompt[0].text.split("\n")[0]), f.output()).toEqual(["AGY_HOLD active", "steer-now"]);
  }, wait);
  expect(readFileSync(join(f.state, "pending.json"), "utf8")).not.toContain('"queued":true');

  // Explicitly queued messages (invert: true) must still wait behind the active turn.
  const qRes = await post(`/v1/sessions/${sessionId}/messages`, { text: "wait-for-turn", invert: true });
  expect(qRes.status, f.output()).toBe(202);
  expect(await qRes.json()).toMatchObject({ item: { queued: true } });
  await delay(500);
  expect(calls().filter(c => c.method === "session/prompt" && c.params.sessionId === sessionId)).toHaveLength(2);
}, 30_000);

it("reports local task and subagent wakes once over the runner socket", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine({}, "agy");
  e.detach();
  const dir = join(f.home, ".gemini/antigravity-cli/conversations");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, sessionId + ".db"));
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const insert = db.prepare("INSERT INTO steps VALUES (?,?,3,?)");
  insert.run(0, 14, userStep(new Date(), "Start"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>(resolve => server.once("listening", resolve));
  onTestFinished(() => server.close());
  const frames: Record<string, unknown>[] = [];
  server.on("connection", ws => ws.on("message", raw => {
    if (String(raw) === "ping") return ws.send("pong");
    const frame = JSON.parse(String(raw));
    frames.push(frame);
    if (frame.type === "hello") ws.send(JSON.stringify({
      type: "send", agent: "worker", turn: 1, session_id: sessionId, engine: "antigravity",
      model: "", cwd: f.home, by: "board", text: "AGY_HOLD active",
    } satisfies SendTurn));
  }));
  await f.runner("http://127.0.0.1:" + (server.address() as { port: number }).port);
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8"), f.output()).toContain("AGY_HOLD active"), wait);
  const note = (title: string) => Buffer.from(field(114, field(2, field(1, [...Buffer.from(title)]))));
  insert.run(1, 14, userStep(new Date(), "[System check] Continue"));
  insert.run(2, 15, plannerDone(new Date()));
  insert.run(3, 101, note("Background command finished"));
  insert.run(4, 101, note("Message from helper (child)"));
  const wakes = () => frames.filter(m => m.role === "wake");
  await vi.waitFor(() => expect(wakes().map(m => m.key), f.output()).toEqual([`h-${sessionId}:s3`, `h-${sessionId}:s4`]), wait);
  insert.run(5, 14, userStep(new Date(), "Continue"));
  await vi.waitFor(() => expect(frames.some(m => m.key === `h-${sessionId}:s5`)).toBe(true), wait);
  expect(wakes()).toHaveLength(2);
});

it.each([false, true])("reports a pending local wake immediately on adoption (error: %s)", async withError => {
  const f = setup();
  const { e, sessionId } = await f.engine({}, "agy");
  const pending = e.call("session/prompt", { sessionId, prompt: [{ text: "AGY_HOLD active" }] }).catch(String);
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("AGY_HOLD active"), wait);
  e.detach();
  await pending;
  writeFileSync(join(f.state, "board.json"), JSON.stringify({ agents: { [sessionId]: "worker" } }));
  const dir = join(f.home, ".gemini/antigravity-cli/conversations");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, sessionId + ".db"));
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const insert = db.prepare("INSERT INTO steps VALUES (?,?,3,?)");
  insert.run(0, 14, userStep(new Date(), "Start"));
  insert.run(1, 15, plannerDone(new Date()));
  insert.run(2, 101, Buffer.from(field(114, field(2, field(1, [...Buffer.from("Message from helper (child)")])))));
  if (withError) insert.run(3, 17, Buffer.from(field(24, field(3, field(2, [...Buffer.from("Retry")])))));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>(resolve => server.once("listening", resolve));
  onTestFinished(() => server.close());
  const wakes: string[] = [];
  let opened = 0;
  server.on("connection", ws => ws.on("message", raw => {
    if (String(raw) === "ping") return ws.send("pong");
    const frame = JSON.parse(String(raw));
    if (frame.type === "own_turn" && frame.session_id === sessionId) opened = performance.now();
    if (frame.role === "wake") wakes.push(frame.key);
  }));
  await f.runner("http://127.0.0.1:" + (server.address() as { port: number }).port);
  await vi.waitFor(() => expect(opened, f.output()).toBeGreaterThan(0), wait);
  await vi.waitFor(() => expect(wakes, f.output()).toEqual([`h-${sessionId}:s2`]), { timeout: 500 });
  await delay(1100);
  expect(wakes).toHaveLength(1);
});
