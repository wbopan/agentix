import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { clock } from "../src/env/log";
import { listen, setup, wait } from "./cli-fixture";

const failure = "agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts";
function uint(n: number): number[] {
  return n < 128 ? [n] : [128 | (n & 127), ...uint(Math.floor(n / 128))];
}
function field(k: number, bytes: number[]) {
  return [...uint(8 * k + 2), ...uint(bytes.length), ...bytes];
}
function metadata(d: Date) {
  return field(5, field(1, [8, ...uint(Math.floor(d.getTime() / 1000)), 16, ...uint(d.getMilliseconds() * 1e6)]));
}

const recover = ["local", "adopted", "no-queue", "burst", "locked", "child-idle-lock"];
const protect = ["thinking", "tool", "other-session", "new-input", "child", "child-active-lock", "child-status", "resumed",
  "late-update", "early-update", "handoff-node", "gap-node"];

it.each([...recover, ...protect])("recovers only confirmed AGY input stalls (%s)", async mode => {
  const f = setup();
  const { e, sessionId } = await f.engine({}, "agy");
  e.detach();
  const dir = join(f.home, ".gemini/antigravity-cli");
  for (const part of ["conversations", "log"]) mkdirSync(join(dir, part), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ queuedMessages: "send-immediately" }));
  const db = new DatabaseSync(join(dir, "conversations", sessionId + ".db"));
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const add = db.prepare("INSERT INTO steps VALUES (?,?,?,?)");
  const calls = (method: string) => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(c => c.method === method);
  let child: DatabaseSync | undefined;
  if (mode.startsWith("child")) {
    const index = new DatabaseSync(join(dir, "conversation_summaries.db"));
    index.exec("CREATE TABLE conversation_summaries (conversation_id,title,workspace_uris,agent_name,parent_conversation_id,step_count,app_data_dir,raw_summary)");
    index.prepare("INSERT INTO conversation_summaries (conversation_id,parent_conversation_id) VALUES (?,?)").run("child", sessionId);
    if (mode === "child-status") {
      index.exec("ALTER TABLE conversation_summaries ADD COLUMN status TEXT");
      index.exec("ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER");
      index.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=1");
    }
    index.close();
    child = new DatabaseSync(join(dir, "conversations/child.db"));
    onTestFinished(() => child?.close());
    child.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
    child.prepare("INSERT INTO steps VALUES (0,15,?,?)").run(mode === "child" ? 1 : 3, Buffer.from(metadata(new Date())));
  }
  let r = await f.runner();
  const url = "/v1/sessions/" + sessionId;
  const state = async () => (await (await fetch(r.base + url)).json() as { session: { working: boolean } }).session;
  const send = async (text: string, invert = false, origin: { by?: string; message_id?: string } = {}) => {
    const res = await r.post(url + "/messages", { text, invert, ...origin });
    expect(res.status, f.output()).toBe(202);
    return (await res.json() as { item: { queued?: boolean } }).item;
  };
  await send("AGY_HOLD first");
  await vi.waitFor(() => expect(calls("session/prompt"), f.output()).toHaveLength(1), wait);
  const commitFirst = () => add.run(0, 14, 3, Buffer.from([...metadata(new Date()), ...field(19, field(2, [...Buffer.from("first")]))]));
  if (mode !== "burst") {
    commitFirst();
    await vi.waitFor(() => expect(readFileSync(join(f.state, "pending.json"), "utf8")).not.toContain("AGY_HOLD first"), wait);
  }
  if (mode === "adopted") {
    expect(await send("AGY_HOLD second", false, { by: "board" })).toMatchObject({ by: "board" });
    expect(await send("AGY_HOLD third", false, { message_id: "test#123" })).toMatchObject({
      message_id: "test#123", behind: true, turn_start: false,
    });
  } else {
    const activity = /update|handoff|gap/.test(mode);
    await send(activity ? "AGY_HOLD update" : "AGY_HOLD second");
  }
  const missing = mode === "adopted" ? 2 : 1;
  await vi.waitFor(() => expect(calls("finished")).toHaveLength(missing), wait);
  if (mode !== "no-queue") expect((await send("queued", true)).queued).toBe(true);
  if (mode === "tool") add.run(1, 132, 1, Buffer.from(field(5, field(4, field(2, [...Buffer.from("run_command")])))));
  if (mode === "burst") commitFirst();
  if (mode === "early-update") await delay(2200);
  if (child && mode.endsWith("-lock")) {
    expect(await state()).toMatchObject({ background_tasks: [] });
    if (mode === "child-active-lock") {
      child.prepare("INSERT INTO steps VALUES (1,132,1,?)").run(Buffer.from([
        ...metadata(new Date()), ...field(5, field(4, field(2, [...Buffer.from("run_command")]))),
      ]));
    }
    child.exec("BEGIN EXCLUSIVE");
  }
  const d = new Date();
  add.run(2, 15, mode === "thinking" ? 1 : 7, Buffer.from(metadata(d)));
  if (mode !== "thinking") add.run(3, 17, 3, Buffer.from([...metadata(d), ...field(24, field(3, field(2, [...Buffer.from(failure)])))]));
  const stamp = [d.getMonth() + 1, d.getDate()].map(x => String(x).padStart(2, "0")).join("");
  const sid = mode === "other-session" ? "unrelated" : sessionId;
  writeFileSync(join(dir, "log/acp-server-20260101_010101-2.log"),
    `I${stamp} ${clock(d)}.${String(d.getMilliseconds()).padStart(3, "0")}000  123 prompt.go:386] Session ${sid}: IDLE while ${missing} of the turn's ${missing + 1} user inputs are still to arrive; waiting for the turn's run\n`);
  if (child && mode.endsWith("-lock")) {
    await delay(8000);
    expect(calls("session/cancel")).toHaveLength(0);
    expect(calls("session/prompt")).toHaveLength(2);
    child.exec("COMMIT");
  }
  if (mode === "locked") {
    await delay(3400);
    db.exec("BEGIN EXCLUSIVE");
    await delay(5000);
    db.exec("COMMIT");
  }
  if (mode === "adopted" || /handoff|gap/.test(mode)) {
    if (mode.startsWith("handoff")) {
      await vi.waitFor(() => expect(calls("tool-progress")).toHaveLength(1), wait);
      await delay(250);
    }
    r.child.kill("SIGUSR1");
    await vi.waitFor(() => expect(r.child.exitCode).toBe(0), wait);
    if (mode.startsWith("gap")) {
      expect(calls("tool-progress")).toHaveLength(0);
      await vi.waitFor(() => expect(calls("tool-progress")).toHaveLength(1), wait);
    }
    r = await f.runner();
  }
  if (mode === "new-input") {
    await delay(200);
    await send("AGY_HOLD fresh");
    await vi.waitFor(() => expect(calls("finished")).toHaveLength(2), wait);
  }
  if (mode === "resumed") {
    await delay(2800);
    add.run(4, 15, 1, Buffer.from(metadata(new Date())));
  }
  if (protect.includes(mode)) {
    await delay(8000);
    const current = await state();
    expect(current.working).toBe(true);
    if (mode.endsWith("-update")) expect(calls("tool-progress")).toHaveLength(1);
    if (mode === "child" || mode === "child-active-lock") expect(current).toMatchObject({ background_tasks: [{ kind: "subagent" }] });
    expect(calls("session/cancel")).toHaveLength(0);
    expect(calls("session/prompt")).toHaveLength(mode === "new-input" ? 3 : 2);
    return;
  }
  await vi.waitFor(() => expect(calls("session/cancel").map(c => c.params.sessionId), f.output()).toEqual([sessionId]), { timeout: 12000 });
  if (mode === "no-queue") {
    await vi.waitFor(async () => expect((await state()).working).toBe(false), wait);
    expect(calls("session/prompt")).toHaveLength(2);
    expect(JSON.stringify(await (await fetch(r.base + url)).json())).toContain("Output retries exhausted");
    return;
  }
  await vi.waitFor(() => expect(calls("finished")).toHaveLength(missing + 2), wait);
  expect(calls("session/prompt").map(c => c.params.prompt[0].text.split("\n")[0])).toEqual([
    "AGY_HOLD first", "AGY_HOLD second", ...(missing === 2 ? ["AGY_HOLD third"] : []), "queued",
  ]);
  await vi.waitFor(async () => expect((await state()).working).toBe(false), wait);
});

async function retryFixture(delayMs: number) {
  const f = setup();
  const { e, sessionId } = await f.engine({ FAKE_SLOW_MS: String(delayMs) }, "agy");
  e.detach();
  const dir = join(f.home, ".gemini/antigravity-cli");
  mkdirSync(join(dir, "conversations"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ queuedMessages: "send-immediately" }));
  const db = new DatabaseSync(join(dir, "conversations", sessionId + ".db"));
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const add = db.prepare("INSERT INTO steps VALUES (?,?,?,?)");
  const fail = () => add.run(2, 17, 3, Buffer.from([
    ...metadata(new Date()), ...field(24, field(3, field(2, [...Buffer.from(failure)]))),
  ]));
  return { f, sessionId, add, fail, db };
}

it.each(["compact", "background"])("reports the board turn boundary before maintenance (%s)", async mode => {
  const { f, sessionId, add, db } = await retryFixture(600);
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  db.prepare("INSERT INTO gen_metadata VALUES (0,?)").run(Buffer.from(field(1, field(4, [16, ...uint(510_000)]))));
  const srv = createServer((_, res) => res.end('{"files":{}}'));
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const ends: unknown[] = [];
  const log = () => readFileSync(f.log, "utf8");
  let compactAtEnd = false;
  ws.on("connection", peer => peer.on("message", data => {
    if (String(data) === "ping") return peer.send("pong");
    const frame = JSON.parse(String(data));
    if (frame.type === "hello") peer.send(JSON.stringify({
      type: "send", agent: "test", turn: 1, engine: "antigravity", cwd: f.home,
      model: "", by: "board", text: "PARKED", session_id: sessionId,
    }));
    if (frame.type === "turn_end") {
      compactAtEnd = log().includes("/compact");
      ends.push(frame);
    }
  }));
  await f.runner("http://127.0.0.1:" + await listen(srv));
  await vi.waitFor(() => expect(log(), f.output()).toContain("PARKED"), wait);
  const d = new Date();
  add.run(0, 14, 3, Buffer.from([...metadata(d), ...field(19, field(2, [...Buffer.from("PARKED")]))]));
  if (mode === "background") add.run(1, 132, 1, Buffer.from(field(5, [
    ...field(1, [8, ...uint(Math.floor(d.getTime() / 1000))]), ...field(4, field(2, [...Buffer.from("run_command")])),
  ])));
  add.run(2, 15, 3, Buffer.from([...metadata(d), ...field(20, field(1, [...Buffer.from("done")]))]));
  await vi.waitFor(() => expect(ends, f.output()).toHaveLength(1), { timeout: 16000 });
  if (mode === "background") expect(ends[0]).toMatchObject({ stop: "end_turn", background_active: true });
  expect(compactAtEnd).toBe(false);
  if (mode === "compact") await vi.waitFor(() => expect(log(), f.output()).toContain("/compact"), wait);
});

it("keeps a board turn open between failed AGY attempts and reports the final error", async () => {
  const { f, sessionId, add, fail } = await retryFixture(12000);
  const srv = createServer((_, res) => res.end('{"files":{}}'));
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const ends: unknown[] = [];
  ws.on("connection", peer => peer.on("message", data => {
    if (String(data) === "ping") return peer.send("pong");
    const frame = JSON.parse(String(data));
    if (frame.type === "hello") peer.send(JSON.stringify({
      type: "send", agent: "test", turn: 1, engine: "antigravity", cwd: f.home,
      model: "", by: "board", text: "PARKED", session_id: sessionId,
    }));
    if (frame.type === "turn_end") ends.push(frame);
  }));
  const { base } = await f.runner("http://127.0.0.1:" + await listen(srv));
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8"), f.output()).toContain("PARKED"), wait);
  // The failed attempt has been quiet long enough for the answered heuristic.
  // AGY won't write the next attempt until it finishes generating.
  const past = Math.floor(Date.now() / 1000) - 15;
  add.run(0, 14, 3, Buffer.from([...metadata(new Date((past - 1) * 1000)), ...field(19, field(2, [...Buffer.from("PARKED")]))]));
  add.run(1, 15, 7, Buffer.from(field(5, field(8, [8, ...uint(past)]))));
  await delay(8500); // pass the board's initial wait and quiet window
  expect(ends).toEqual([]);
  expect(await (await fetch(base + "/v1/sessions/" + sessionId)).json()).toMatchObject({ session: { working: true } });
  fail();
  await vi.waitFor(() => expect(ends).toMatchObject([{ turn: 1, stop: "error", error: failure }]), { timeout: 12000 });
});

it.each(["failure", "background"])("delivers an immediate input once after a handoff during an AGY retry (%s)", async mode => {
  const first = mode === "failure" ? "PARKED" : "AGY_HOLD first";
  const follow = mode === "failure" ? "follow-up" : "AGY_HOLD follow-up";
  const { f, sessionId, add, fail } = await retryFixture(5000);
  const url = "/v1/sessions/" + sessionId;
  const r = await f.runner();
  expect((await r.post(url + "/messages", { text: first, by: "board" })).status).toBe(202);
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(c => ["session/prompt", "session/cancel", "finished"].includes(c.method))
    .map(c => c.params.prompt?.[0].text.split("\n")[0] ?? c.method);
  await vi.waitFor(() => expect(calls()).toEqual([first]), wait);
  add.run(0, 14, 3, Buffer.from([...metadata(new Date()), ...field(19, field(2, [...Buffer.from(first)]))]));
  add.run(1, 15, 7, Buffer.from(metadata(new Date())));
  const second = await r.post(url + "/messages", { text: follow, message_id: "test#456" });
  expect(await second.json()).toMatchObject({ item: { queued: true } });
  r.child.kill("SIGUSR1");
  await vi.waitFor(() => expect(r.child.exitCode).toBe(0), wait);
  const next = await f.runner();
  expect(calls()).toEqual([first]);
  if (mode === "background") {
    // A successful retry can leave the inherited RPC open for background work.
    // Only the immediate input should resume before the RPC returns.
    expect((await next.post(url + "/messages", { text: "queued", invert: true })).status).toBe(202);
    const past = Math.floor(Date.now() / 1000) - 15;
    add.run(2, 15, 3, Buffer.from(field(5, field(8, [8, ...uint(past)]))));
    await vi.waitFor(() => expect(calls()).toEqual([first, follow, "finished"]), wait);
    const pending = JSON.parse(readFileSync(join(f.state, "pending.json"), "utf8"));
    expect(pending[sessionId]).toContainEqual(expect.objectContaining({ text: "queued", queued: true }));
    return;
  }
  fail();
  await vi.waitFor(() => expect(calls()).toEqual([first, "finished", follow, "finished"]), { timeout: 9000 });
  await vi.waitFor(async () => expect(await (await fetch(next.base + url)).json()).toMatchObject({ session: { working: false } }), wait);
});
