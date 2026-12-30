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
    }] } }) + "\n");
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home } }));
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
});
