import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildSync } from "esbuild";
import { expect, it, onTestFinished, vi } from "vitest";
import { dist, port, setup, wait } from "./cli-fixture";

it("searches current and archived history and reads the workspace without sync", async () => {
  const f = setup();
  const dir = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "chat.jsonl");
  writeFileSync(join(f.home, "notes.txt"), "hello");
  writeFileSync(join(f.home, ".env"), "private");
  const user = (content: string) => JSON.stringify({ type: "user", message: { content } }) + "\n";
  writeFileSync(file, user("first") + user("needle older") + user("needle newer") +
    JSON.stringify({ type: "assistant", message: { id: "m", content: [{
      type: "tool_use", id: "read", name: "Read", input: { file_path: join(f.home, "notes.txt") },
    }, {
      type: "tool_use", id: "private", name: "Read", input: { file_path: join(f.home, ".env") },
    }, {
      type: "tool_use", id: "write", name: "Write", input: { file_path: join(f.home, ".env") },
    }, {
      type: "tool_use", id: "edit", name: "Edit", input: { file_path: "/other/repo/outside.txt" },
    }] } }) + "\n");
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home }, missing: { cwd: f.home }, blank: { cwd: f.home } }));
  writeFileSync(join(dir, "blank.jsonl"), "");
  writeFileSync(join(f.home, ".config/agentix/machine"), "m1");
  mkdirSync(join(f.home, "runner-ts"));
  symlinkSync(dist, join(f.home, "runner-ts/dist"));
  const hub = join(f.home, "hub/dist/hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const data = join(f.home, "board");
  const child = f.launch([hub, "--local", "--port", String(n), "--data", data],
    { AGENTIX_TOKEN: "tok", RUNNER_PORT: String(await port()) });
  const get = async (path: string) => {
    const r = await fetch("http://127.0.0.1:" + n + "/v1/" + path, { headers: { Authorization: "Bearer tok" } });
    expect(r.status, f.output()).toBe(200);
    return r.json();
  };
  await vi.waitFor(async () => {
    expect(child.exitCode, f.output()).toBeNull();
    await get("sessions/chat");
  }, wait);
  expect(await get("search?q=needle")).toMatchObject({ hits: [{ id: "chat", snippet: "needle newer" }] });
  expect(await get("sessions/chat/overview")).toMatchObject({
    workspace: { machine: "m1", cwd: f.home, files: [{ name: "notes.txt" }] },
  });
  const db = new DatabaseSync(join(data, "hub.db"));
  onTestFinished(() => db.close());
  expect(db.prepare("SELECT count(*) AS n FROM items").get()?.n).toBe(0);
  db.exec(`INSERT INTO sessions(id,machine,summary,detail,archived,worker,sort,stamp) VALUES
    ('old','other','{"title":"Needle archive"}','{}',1,0,1,''),
    ('chat','m1','{"title":"Stale title"}','{}',0,0,2,'');
    INSERT INTO items VALUES ('chat','x',1,'{"kind":"user","text":"stale message"}')`);
  expect(await get("search?q=stale")).toEqual({ hits: [] });
  expect(await get("search?q=needle&limit=1")).toMatchObject({ hits: [{ id: "old" }] });
  expect(await get("search?q=needle")).toMatchObject({ hits: [{ id: "old" }, { id: "chat" }] });
  appendFileSync(file, user("fresh %_ update"));
  await vi.waitFor(async () => {
    expect(await get("search?q=update%20%25_")).toMatchObject({ hits: [{ id: "chat", snippet: "fresh %_ update" }] });
  }, { timeout: 8000 });
  expect(db.prepare("SELECT count(*) AS n FROM items").get()?.n).toBe(1);
  db.exec("UPDATE sessions SET machine = 'retired' WHERE id = 'chat'");
  expect(await get("sessions/chat")).toMatchObject({ session: { id: "chat", items: expect.arrayContaining([
    expect.objectContaining({ text: "needle newer" }),
  ]) } });
  db.exec("UPDATE sessions SET machine = 'm1', summary = 'invalid' WHERE id = 'chat'");
  expect(await get("sessions")).toHaveProperty("sessions");

  // Imported data is authoritative only while the local transcript is missing.
  const now = Math.floor(Date.now() / 1000);
  for (const id of ["missing", "blank", "other"]) {
    const summary = JSON.stringify({ id, title: id, updated: now, unread_at: now - 10 });
    db.prepare("INSERT INTO sessions(id,machine,summary,detail,archived,worker,sort,stamp) VALUES (?,'m1',?,?,0,0,?,'')")
      .run(id, summary, summary, now);
    db.prepare("INSERT INTO items VALUES (?,'a',1,?)").run(id, JSON.stringify({ kind: "user", text: "legacy" }));
  }
  for (const id of ["parent", "missing", "other", "chat"]) {
    db.prepare("INSERT INTO agents(name,session_id,channel,token,machine,cwd,engine,model,delivered,created,spawned_by) VALUES (?,?,?,?,'m1','','claude','test',0,?,?)")
      .run(id, id, id, id, now * 1000, id === "parent" ? null : "parent");
  }
  const artifacts = join(f.home, "artifacts/chat");
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, "draft.md"), "pending");
  writeFileSync(join(artifacts, "draft.md.metadata.json"), JSON.stringify({ userFacing: true, requestFeedback: true }));
  expect(await get("sessions/chat/overview")).toMatchObject({ deliverables: [expect.objectContaining({ needs_review: true })] });
  expect(await get("sessions/parent/overview")).toMatchObject({ tracks: expect.arrayContaining([
    expect.objectContaining({ name: "missing", unread: true, status: "ready" }),
    expect.objectContaining({ name: "other", unread: true, status: "ready" }),
    expect.objectContaining({ name: "chat", status: "needs_input", status_reason: "approval" }),
  ]) });
  db.prepare("INSERT INTO artifact_approvals VALUES ('chat','draft.md',?,0,'')").run(now);
  expect(await get("sessions/chat/overview")).toMatchObject({ deliverables: [expect.objectContaining({ needs_review: false })] });
  expect(await get("sessions/missing")).toMatchObject({ session: { can_send: false, items: [{ text: "legacy" }] } });
  const post = (path: string, body: object) => fetch("http://127.0.0.1:" + n + "/v1/sessions/" + path, {
    method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  db.exec("UPDATE agents SET stopped_at = 1 WHERE name = 'missing'");
  const write = await post("missing/messages", { text: "must not start a new turn" });
  expect(write.status).toBe(503);
  expect(db.prepare("SELECT stopped_at FROM agents WHERE name = 'missing'").get()?.stopped_at).toBe(1);
  expect(await get("sessions/blank")).toMatchObject({ session: { items: [] } });
  const hidden = await fetch("http://127.0.0.1:" + n + "/v1/sessions/blank/items/a", { headers: { Authorization: "Bearer tok" } });
  expect(hidden.status).toBe(404);
  const bucket = new DatabaseSync(join(data, "state/objects.db"));
  onTestFinished(() => bucket.close());
  const put = bucket.prepare("INSERT INTO objects VALUES (?,?,'{}',?)");
  put.run("artifacts/old/history.md", Date.now(), Buffer.from("review"));
  put.run("artifacts/old/history.md.metadata.json", Date.now(), Buffer.from('{"userFacing":true,"requestFeedback":true}'));
  mkdirSync(join(f.home, "artifacts/old"), { recursive: true });
  writeFileSync(join(f.home, "artifacts/old/unrelated.md"), "other");
  expect(await get("sessions/old/overview")).toMatchObject({
    deliverables: [expect.objectContaining({ name: "history.md", needs_review: true })],
  });
  for (let i = 2; i < 215; i++) {
    db.prepare("INSERT INTO items VALUES ('other',?,?,?)").run(String(i), i, JSON.stringify({ kind: "user", text: "legacy" }));
  }
  const matches = await get("search?q=legacy") as { hits: { id: string }[] };
  expect(matches.hits.map(h => h.id).sort()).toEqual(["missing", "other"]);
  expect(await get("search?q=legacy&limit=1.1")).toMatchObject({ hits: [expect.objectContaining({ id: expect.any(String) })] });
  db.exec(`INSERT INTO items VALUES ('other','before',0,'{"kind":"user","text":"deep match"}')`);
  expect(await get("search?q=deep")).toMatchObject({ hits: [{ id: "other", snippet: "deep match" }] });

  // An import must not hide a prior outcome or route a retired session to its read-only copy.
  db.prepare("INSERT INTO retired(session,machine,at,agent) VALUES ('prev','m1',?,'chat')").run(now * 1000);
  const body = { text: "/recycle", client_msg_id: "history-replay", supports_recycle: true };
  const first = await post("prev/messages", body);
  expect(first.status).toBe(200);
  const outcome = await first.json();
  expect(outcome).toMatchObject({ already_recycled: true, recycled_to: "chat" });
  db.exec("INSERT INTO sessions(id,machine,summary,detail,archived,worker,sort,stamp) VALUES ('prev','m1','{}','{}',1,0,1,'')");
  const replay = await post("prev/messages", body);
  expect.soft(replay.status).toBe(200);
  expect.soft(replay.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
  expect.soft(await replay.json()).toEqual(outcome);
  expect.soft((await post("prev/messages", { ...body, text: "/recycle changed" })).status).toBe(409);
  const fresh = await post("prev/messages", { ...body, client_msg_id: "fresh" });
  expect.soft(fresh.status).toBe(200);
  expect.soft(await fresh.json()).toEqual(outcome);
  expect.soft((await post("chat/read", { device_id: "test" })).status).toBe(200);
  expect((await get("sessions/chat") as { session: { read_at: number } }).session.read_at).toBeGreaterThan(0);

  db.exec(`UPDATE agents SET archived_at=1000,created=1000 WHERE name='other';
    UPDATE sessions SET summary='{"title":"Release","preview":"Earlier version","updated":1234}' WHERE id='other';
    INSERT INTO items VALUES ('other','archive',2,'{"kind":"user","text":"跨会话搜索 Release notes","ts":1234}');
    INSERT INTO posts(channel,n,sender,title,text,ts) VALUES ('ops',7,'other','Record','跨会话搜索 history',1234000);
    INSERT INTO steps(agent,step,text,role,ts) VALUES('chat',1,'before compaction','assistant',1200000)`);
  const call = async (args: object) => {
    const r = await fetch("http://127.0.0.1:" + n + "/mcp/tok", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Agentix-Session": "chat" },
      body: JSON.stringify({ jsonrpc:"2.0", id:1, method:"tools/call", params:{ name:"search_conversations", arguments:args } }),
    });
    const { result } = await r.json() as { result: { isError:boolean; content: {text:string}[] } };
    expect(result.isError,result.content[0].text).toBe(false);
    return JSON.parse(result.content[0].text);
  };
  for (const q of ["跨", "会话", "跨会话搜索", "NOtes", "NO", "会话 notes"]) {
    expect(await get("search?source=transcript&q="+encodeURIComponent(q))).toMatchObject({ hits: expect.arrayContaining([
      expect.objectContaining({ id:"other", snippet:"跨会话搜索 Release notes" }),
    ]) });
  }
  expect(await get("search?q=跨会话&source=body")).toMatchObject({ hits:[{ id:"other" }] });
  const filters = { query:"跨会话", channel:"ops", sender:"other", source:"post", after:1234, before:1235 };
  expect(await call(filters)).toMatchObject([{ source_id:"ops#7", agent:"other" }]);
  expect(await call({ ...filters, before:1234 })).toEqual([]);
  expect(await call({ query:"compaction" })).toEqual([]);
  expect(await call({ query:"compaction", include_current:true })).toMatchObject([{ source:"step", id:"chat" }]);
  expect(await call({ mode:"recent", agent:"other" })).toMatchObject([{ title:"Release", summary:"Earlier version", updated:1234 }]);
  db.exec("UPDATE posts SET text='changed' WHERE channel='ops'");
  expect(await call(filters)).toEqual([]);
  db.exec("DELETE FROM posts WHERE channel='ops'");
  expect(await call({ ...filters, query:"changed" })).toEqual([]);
});
