import { buildSync } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { tables, type Manifest } from "../src/export";

it("copies a real SQLite DO through the Worker, verifies pages and sequences and boots the Node CLI", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hub-transfer-"));
  const data = join(directory, "data");
  const target = join(data, "hub.db");
  const script = buildSync({
    stdin: { resolveDir: process.cwd(), contents: `
      import { Hub } from "./src/hub";
      import worker from "./src/index";
      export class SeedHub extends Hub {
        async fetch(req) {
          if (new URL(req.url).pathname === "/api/seed") {
            await super.fetch(req);
            this.mirror; this.pusher; this.events; this.configs; this.artifacts; this.telemetry;
            this.ctx.storage.sql.exec(\`
              INSERT INTO later (id,sender,channel,title,text,recipients,at) VALUES(9,'a','c','t','test','[]',4102444800000);
              INSERT INTO posts(seq,channel,sender,text,ts) VALUES(7,'c','a','hello',0),(1001,'c','a','gone',0);
              DELETE FROM posts WHERE seq=1001;
              WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1002)
                INSERT INTO steps(agent,step,role,text,ts) SELECT 'a',i,'assistant','🌅'||i,0 FROM seq;
              INSERT INTO mentions VALUES('a',7);
              INSERT INTO client_sends VALUES('cid-1','s-new','messages:agent:a:abc',200,'{"ok":true,"recycled_to":"s-new"}',1800000000000);
              INSERT INTO mirror_versioned_writers VALUES('m');
              INSERT INTO agents(name,token,channel,machine,cwd,engine,model,delivered,created)
                VALUES ('a','test','a','m','.','codex','test',1,1);
              INSERT INTO user_messages(id,seq,agent,channel,text,created_at,updated_at)
                VALUES ('msg_1',1,'a','a','Choose',1,1),('msg_2',2,'a','a','See below',2,2);
              INSERT INTO decisions(message_id,owner) VALUES ('msg_1','a');
              INSERT INTO decision_projections VALUES ('msg_2','msg_1',0);
              INSERT INTO routines(id,agent,text,at,timezone) VALUES ('once','a','Report',123,'UTC');
              INSERT INTO webhooks(id,agent) VALUES ('hook','a');
              INSERT INTO conversation_fts(rowid,body,source,source_id) VALUES (-1,'测试中文搜索','post','7');
              UPDATE steps SET text='x'||char(0)||'y' WHERE step=1001;
              INSERT INTO shared VALUES('a','hash','text',0,1);
            \`);
            const hits = this.ctx.storage.sql.exec("SELECT body FROM conversation_fts WHERE conversation_fts MATCH '中文搜'").toArray();
            return new Response(hits.length === 1 ? "ok" : "missing search result");
          }
          if (new URL(req.url).pathname === "/api/legacy") {
            this.ctx.storage.sql.exec(\`
              CREATE TABLE meta (machine TEXT PRIMARY KEY, body TEXT NOT NULL);
              CREATE TABLE plans (lead TEXT PRIMARY KEY, body TEXT NOT NULL);
              CREATE TABLE progress (agent TEXT PRIMARY KEY, body TEXT NOT NULL);
              INSERT INTO meta(rowid,machine,body) VALUES(12,'m','{"old":true}');
              INSERT INTO plans VALUES('a','["plan"]');
              INSERT INTO progress VALUES('a','[]');
              INSERT INTO later(sender,channel,title,text,recipients,at)
                VALUES('a','c','scheduled','J'||char(0)||'K','[]',4102444800001);
            \`);
            return new Response("ok");
          }
          if (new URL(req.url).pathname === "/api/invalid-sequence") {
            this.ctx.storage.sql.exec("INSERT INTO sqlite_sequence VALUES ('agents',99)");
            return new Response("ok");
          }
          if (new URL(req.url).pathname === "/api/nonfinite") {
            this.ctx.storage.sql.exec("INSERT INTO telemetry(t,src,kind,ms) VALUES (1,'test','test',1e999)");
            return new Response("ok");
          }
          if (new URL(req.url).pathname === "/api/invalid-text") {
            this.ctx.storage.sql.exec("UPDATE shared SET body=CAST(x'418042' AS TEXT)");
            return new Response("ok");
          }
          if (new URL(req.url).pathname === "/api/lag") {
            this.ctx.storage.sql.exec("DELETE FROM sqlite_sequence WHERE name='agents'");
            this.ctx.storage.sql.exec("UPDATE sqlite_sequence SET seq=1 WHERE name='posts'");
            return new Response("ok");
          }
          if (new URL(req.url).pathname === "/api/drift") {
            this.ctx.storage.sql.exec(\`
              UPDATE sqlite_sequence SET seq=1001 WHERE name='posts';
              DROP TABLE plans;
              CREATE TABLE plans (lead TEXT PRIMARY KEY, body INTEGER NOT NULL);
              INSERT INTO plans VALUES ('a',42);
            \`);
            return new Response("ok");
          }
          if (new URL(req.url).pathname === "/api/unknown") {
            this.ctx.storage.sql.exec("CREATE TABLE unknown (id INTEGER)");
            return new Response("ok");
          }
          if (new URL(req.url).pathname === "/api/interrupt") {
            this.interrupt = true;
            return new Response("ok");
          }
          if (this.interrupt && new URL(req.url).searchParams.get("table") === "steps") {
            this.interrupt = false;
            this.ctx.storage.sql.exec("UPDATE shared SET ts=ts+1");
          }
          if (new URL(req.url).pathname === "/api/change") {
            this.ctx.storage.sql.exec("UPDATE shared SET ts=ts+1");
            return new Response("ok");
          }
          return super.fetch(req);
        }
      }
      export default worker;
    ` },
    bundle: true, write: false, format: "esm", treeShaking: true, external: ["cloudflare:*"],
  }).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, script, compatibilityDate: "2026-01-01",
    bindings: { HUB_KEY: "admin", APP_KEY: "app", RUNNER_KEY: "runner" },
    durableObjects: { HUB: { className: "SeedHub", useSQLite: true } },
  }));
  try {
    for (const [name, entry] of [["hub-node", "node"], ["import-hub", "import-hub"]]) {
      buildSync({ entryPoints: ["src/" + entry + ".ts"], bundle: true, platform: "node", target: "node22",
        outfile: join(directory, name + ".cjs") });
    }
    const origin = (await mf.ready).origin;
    const headers = { Authorization: "Bearer admin" };
    const url = origin + "/api/admin/export";
    expect(await (await fetch(origin + "/api/seed", { headers })).text()).toBe("ok");
    const shared = { hash: "value", body: "a\0b🌅\ufffd", exec: false };
    const endpoint = "/sync/shared?machine=m";
    expect((await fetch(origin + endpoint, { method: "POST", headers: { Authorization: "Bearer runner" },
      body: JSON.stringify({ put: { file: shared } }) })).status).toBe(200);
    for (const auth of [new Headers({ Authorization: "Bearer app" }), new Headers({ Cookie: "agentix_web=admin" })]) {
      expect((await fetch(url, { headers: auth })).status).toBe(401);
    }
    expect((await fetch(url + "?table=sqlite_master", { headers })).status).toBe(400);
    expect((await fetch(url + "?table=steps&after=1", { headers })).status).toBe(400);
    const posts = await (await fetch(url + "?table=posts&after=0&limit=1", { headers })).json();
    expect(posts).toMatchObject({ next: "7" });
    const manifest = await (await fetch(url, { headers })).json() as Manifest;
    expect(Object.keys(manifest.counts).sort()).toEqual([...tables].sort());
    await fetch(origin + "/api/change", { headers });
    expect((await fetch(url + "?table=posts&revision=" + manifest.revision, { headers })).status).toBe(409);
    const run = (key: string) => promisify(execFile)(process.execPath, [join(directory, "import-hub.cjs"), origin, data],
      { env: { HUB_KEY: key }, timeout: 12000 });
    await expect(run("app")).rejects.toThrow("HTTP 401");
    expect(existsSync(target)).toBe(false);
    await fetch(origin + "/api/interrupt", { headers });
    await expect(run("admin")).rejects.toThrow("steps: HTTP 409");
    expect(existsSync(target)).toBe(false);
    const { stdout } = await run("admin");
    for (const [table, n] of Object.entries(manifest.counts)) expect(stdout).toContain(`${table}: ${n}/${n}\n`);
    await expect(run("admin")).rejects.toThrow("Refusing to replace");
    const db = new DatabaseSync(target);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('meta','plans','progress')").all()).toEqual([]);
    expect(db.prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name").all()).toEqual(manifest.sequences);
    expect(db.prepare("SELECT text FROM steps WHERE step=1002").get()?.text).toBe("🌅1002");
    expect(db.prepare("SELECT session, fingerprint, status, body FROM client_sends WHERE id='cid-1'").get())
      .toEqual({ session: "s-new", fingerprint: "messages:agent:a:abc", status: 200, body: '{"ok":true,"recycled_to":"s-new"}' });
    expect(db.prepare("SELECT at FROM host_alarm").get()?.at).toBe(4102444800000);
    db.exec("DELETE FROM host_alarm");
    db.close();
    const child = spawn(process.execPath, [join(directory, "hub-node.cjs"), "--data", data, "--port", "0"],
      { env: { AGENTIX_TOKEN: "local" }, timeout: 10000 });
    try {
      const [line] = await once(child.stdout, "data");
      const base = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)![0];
      const auth = { Authorization: "Bearer local" };
      expect(await (await fetch(base + "/health")).text()).toBe("agentix\n");
      expect((await fetch(base + "/api/agents", { headers: auth })).status).toBe(200);
      expect(await (await fetch(base + endpoint, { method: "POST", headers: auth,
        body: JSON.stringify({ get: ["file"] }) })).json()).toEqual({ files: { file: shared } });
      expect(await (await fetch(base + "/api/agents/a/steps?from=1001", { headers: auth })).json())
        .toMatchObject([{ text: "x\0y" }, { text: "🌅1002" }]);
      const search = async (q: string) => (await fetch(base + "/v1/search?q=" + q, { headers: auth })).json();
      expect(await search("choose")).toMatchObject({ hits: [{ source: "message", snippet: "Choose" }] });
      expect(await search("中文搜")).toEqual({ hits: [] });
      const sockets = ["/exec/m", "/v1/events"].map(path => new WebSocket(base.replace("http", "ws") + path, { headers: auth }));
      await Promise.all(sockets.map(s => once(s, "open")));
      const closed = sockets.map(s => once(s, "close"));
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      for (const [code, reason] of await Promise.all(closed)) {
        expect(code).toBe(1001);
        expect(String(reason)).toBe("Going Away");
      }
      expect(await exited).toEqual([0, null]);
      const live = new DatabaseSync(target);
      expect(live.prepare("SELECT at FROM host_alarm").get()?.at).toBe(4102444800000);
      expect(live.prepare("INSERT INTO posts(channel,sender,text,ts) VALUES('c','a','next',1)").run().lastInsertRowid).toBe(1002);
      live.close();
    } finally { if (child.exitCode === null) child.kill("SIGKILL"); }

    expect((await fetch(origin + "/api/legacy", { headers })).status).toBe(200);
    const legacy = await fetch(url, { headers });
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ counts: { meta: 1, plans: 1, progress: 1 } });
    const upgraded = join(directory, "upgraded");
    await promisify(execFile)(process.execPath, [join(directory, "import-hub.cjs"), origin, upgraded],
      { env: { HUB_KEY: "admin" }, timeout: 12000 });
    const old = new DatabaseSync(join(upgraded, "hub.db"), { readOnly: true });
    try {
      expect(old.prepare("SELECT rowid,* FROM meta").all()).toEqual([{ rowid: 12, machine: "m", body: '{"old":true}' }]);
      expect(old.prepare("SELECT * FROM plans").all()).toEqual([{ lead: "a", body: '["plan"]' }]);
      expect(old.prepare("SELECT * FROM progress").all()).toEqual([{ agent: "a", body: "[]" }]);
    } finally { old.close(); }
    // Advance only the imported deadline. The source and the existing posts have no NUL in posts.text.
    const due = new DatabaseSync(join(upgraded, "hub.db"));
    due.exec("UPDATE later SET at=1 WHERE title='scheduled'; DELETE FROM host_alarm");
    due.close();
    for (let boot = 0; boot < 2; boot++) {
      const server = spawn(process.execPath, [join(directory, "hub-node.cjs"), "--data", upgraded, "--port", "0"],
        { env: { AGENTIX_TOKEN: "local" }, timeout: 10000 });
      try {
        const [line] = await once(server.stdout, "data");
        const base = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)![0];
        const posts = await vi.waitFor(async () => {
          const res = await fetch(base + "/api/posts?channel=c&limit=3", { headers: { Authorization: "Bearer local" } });
          const rows = await res.json() as { seq: number; text: string }[];
          expect(rows.map(p => p.seq)).toEqual([7, 1002]);
          return rows;
        });
        expect(posts[1].text).toBe("J\0K");
      } finally {
        const exit = once(server, "exit");
        server.kill("SIGTERM");
        expect(await exit).toEqual([0, null]);
      }
    }
    const verifyFailure = async (scenario: string, reason: string) => {
      const folder = join(directory, scenario);
      await expect(promisify(execFile)(process.execPath, [join(directory, "import-hub.cjs"), origin, folder],
        { env: { HUB_KEY: "admin" }, timeout: 12000 })).rejects.toThrow(reason);
      expect(existsSync(join(folder, "hub.db"))).toBe(false);
    };
    expect((await fetch(origin + "/api/invalid-sequence", { headers })).status).toBe(200);
    await verifyFailure("invalid-sequence", "Invalid sequence");
    expect((await fetch(origin + "/api/lag", { headers })).status).toBe(200);
    await verifyFailure("lag", "Sequence behind imported rows in posts");
    // The target TEXT column would silently coerce the exported number to a string.
    expect((await fetch(origin + "/api/drift", { headers })).status).toBe(200);
    expect(await (await fetch(url + "?table=plans", { headers })).json()).toMatchObject({ rows: [[1, "a", 42]] });
    await verifyFailure("drift", "Content mismatch in plans");
    expect((await fetch(origin + "/api/nonfinite", { headers })).status).toBe(200);
    expect((await fetch(url + "?table=telemetry", { headers })).status).toBe(422);
    expect((await fetch(origin + "/api/invalid-text", { headers })).status).toBe(200);
    expect((await fetch(url + "?table=shared", { headers })).status).toBe(422);
    expect((await fetch(origin + "/api/unknown", { headers })).status).toBe(200);
    expect((await fetch(url, { headers })).status).toBe(409);
    expect((await fetch(url + "?table=unknown", { headers })).status).toBe(400);
  } finally {
    await mf.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);
