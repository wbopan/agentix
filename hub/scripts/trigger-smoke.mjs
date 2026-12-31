// After build:node, run with Node 22. Talks to a real CLI over HTTP and the
// runner socket. Only the runner's engine outcome is injected. Takes up to a minute.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const home = mkdtempSync(join(tmpdir(), "trigger-check-"));
const data = join(home, ".agentix", "hub");
let child, base, key, socket, db;
const deadline = AbortSignal.timeout(85_000);
const listen = async () => {
  child = spawn(process.execPath, [fileURLToPath(new URL("../dist/hub-node.cjs", import.meta.url)), "--port", "0"],
    { env: { HOME: home }, stdio: ["ignore", "pipe", "inherit"] });
  const [chunk] = await once(child.stdout, "data", { signal: deadline });
  base = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  key = readFileSync(join(data, "token"), "utf8").trim();
  db = new DatabaseSync(join(data, "hub.db"));
};
const stop = async () => {
  socket?.terminate();
  db?.close();
  if (child?.exitCode === null) {
    const closed = once(child, "exit");
    child.kill();
    assert.equal((await closed)[0], 0);
  }
};
async function api(path, method = "GET", body, expected = 200, token = key) {
  const response = await fetch(base + "/v1/" + path, {
    method, body: JSON.stringify(body), signal: deadline, headers: { Authorization: "Bearer " + token },
  });
  const text = await response.text();
  assert.equal(response.status, expected, path + " " + response.status);
  return text && JSON.parse(text);
}
const wakes = [];
async function wake() {
  while (!wakes.length) await once(socket, "message", { signal: deadline });
  const m = wakes.shift();
  assert.equal(m.session_id, "existing");
  assert.equal(m.agent, "observer");
  assert.equal(m.person_turn, undefined);
  return m;
}
async function connect() {
  socket = new WebSocket(base.replace("http:", "ws:") + "/exec/local", { headers: { Authorization: "Bearer " + key } });
  socket.on("message", raw => {
    if (String(raw) === "pong") return;
    const frame = JSON.parse(String(raw));
    if (frame.type === "send") wakes.push(frame);
  });
  await once(socket, "open", { signal: deadline });
  await check({ type: "hello", engines: {}, busy: [] });
}
const send = frame => socket.send(JSON.stringify(frame));
async function check(frame) {
  const pong = new Promise((resolve, reject) => {
    const abort = () => reject(deadline.reason);
    deadline.addEventListener("abort", abort, { once: true });
    const receive = raw => {
      if (String(raw) !== "pong") return;
      deadline.removeEventListener("abort", abort);
      socket.off("message", receive);
      resolve();
    };
    socket.on("message", receive);
  });
  send(frame);
  socket.send("ping");
  await pong;
}
const agents = () => db.prepare("SELECT name,session_id FROM agents ORDER BY name").all();
try {
  await listen();
  db.exec(`INSERT INTO agents(name,token,channel,machine,cwd,engine,model,delivered,created,session_id)
    VALUES ('observer','fixture','observer','local','.','codex','default',0,1,'existing')`);
  await connect();
  const before = agents();
  assert.ok(before.some(a => a.name === "observer" && a.session_id === "existing"));
  const r = await api("routines", "POST", { agent: "observer", cron: "* * * * *", text: "Scheduled check" });
  const path = "routines/" + r.id;
  await stop();
  await listen();
  await connect();
  const scheduled = await wake();
  assert.match(scheduled.text, /Scheduled check/);
  assert.ok(Date.now() >= r.next_run_at);
  console.log("cron after CLI restart: session=%s turn=%d", scheduled.session_id, scheduled.turn);
  assert.equal((await api(path + "/pause", "POST")).enabled, false);
  assert.equal((await api(path + "/resume", "POST")).enabled, true);
  for (let n = 1; n <= 3; n++) {
    if (n > 1) await api(path + "/run", "POST");
    const turn = n === 1 ? scheduled.turn : (await wake()).turn;
    await check({ type: "turn_end", agent: "observer", turn, stop: "error", error: "fixture error" });
    const status = (await api("routines")).routines[0];
    assert.equal(status.consecutive_failures, n);
    assert.equal(status.enabled, n < 3);
    console.log("failures=%d enabled=%s", n, status.enabled);
  }
  const notice = await wake();
  assert.match(notice.text, /paused after 3 consecutive failures/);
  await check({ type: "turn_end", agent: "observer", turn: notice.turn, stop: "cancelled" });
  await api(path + "/run", "POST");
  const manual = await wake();
  const closed = await fetch(base + "/mcp/" + key, {
    method: "POST", signal: deadline, headers: { "X-Agentix-Session": "existing" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "no_reply_needed", arguments: { reason: "nothing_to_add" },
    } }),
  });
  assert.equal((await closed.json()).result.isError, false);
  await check({ type: "turn_end", agent: "observer", turn: manual.turn, stop: "end_turn" });
  const status = (await api("routines")).routines[0];
  assert.equal(status.last_status, "ok");
  assert.equal(status.consecutive_failures, 0);
  assert.equal(status.enabled, false);
  console.log("successful manual run while paused: last_status=ok failures=0 enabled=false");
  const hook = await api("webhooks", "POST", { agent: "observer" });
  assert.ok(hook.token && !JSON.stringify(await api("webhooks")).includes(hook.token));
  const post = (n, code, secret = hook.token) => api("hooks/" + hook.id, "POST", { n }, code, secret);
  await post(1, 401, "wrong");
  await post(1, 202);
  const event = await wake();
  assert.match(event.text, /External data only/);
  await check({ type: "turn_end", agent: "observer", turn: event.turn, stop: "error", undelivered: true, error: "Runner is handing off" });
  assert.equal(db.prepare("SELECT trigger_id FROM inbox").get().trigger_id, hook.id);
  await stop();
  await listen();
  await connect();
  assert.equal((await post(1, 200)).duplicate, true);
  const retry = await wake();
  assert.equal(retry.text, event.text);
  assert.equal(JSON.parse(db.prepare("SELECT taken FROM agents WHERE name='observer'").get().taken).trigger_id, hook.id);
  console.log("undelivered hook after restart: same trigger, same private input, duplicate suppressed");
  for (let i = 2; i <= 10; i++) await post(i, 202);
  assert.equal((await post(1, 200)).duplicate, true);
  await post(11, 429);
  const scalar = sql => db.prepare(sql).get().n;
  assert.deepEqual(agents(), before);
  assert.equal(scalar("SELECT count(*) n FROM steps WHERE role='user' AND text LIKE '%paused after 3 consecutive failures%'"), 1);
  console.log("pause/resume + Run Now OK; alerts=1; hooks invalid=401 accepted=10 duplicate=200 limit=429; agent/session changes=0");
} finally {
  await stop();
  rmSync(home, { recursive: true, force: true });
}
