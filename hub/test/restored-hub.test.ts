import { buildSync } from "esbuild";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { SCHEMA } from "../src/board/schema";
import { sqlOver } from "../src/node-db";

it("boots a restored SQLite board, rebuilds search and delivers a pending post exactly once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hub-restore-"));
  const data = join(directory, "data");
  const target = join(data, "hub.db");
  const bundle = join(directory, "hub/dist/hub-node.cjs");
  const launch = () => spawn(process.execPath, [bundle, "--local", "--data", data, "--port", "0"],
    { env: { HOME: directory, AGENTIX_TOKEN: "local" }, timeout: 10000 });
  try {
    buildSync({ entryPoints: ["src/node.ts"], bundle: true, platform: "node", target: "node22",
      outfile: bundle });
    buildSync({ entryPoints: ["test/local-cli.ts"], bundle: true, platform: "node", format: "esm",
      outfile: join(directory, "runner-ts/dist/local.mjs") });
    mkdirSync(data);
    // Existing imports may include embedded NULs, high-water marks above the
    // largest surviving sequence and no derived search or host alarm tables.
    const db = new DatabaseSync(target);
    db.exec(SCHEMA);
    db.exec(`
      CREATE TABLE host_nul_text (enabled INTEGER PRIMARY KEY);
      INSERT INTO host_nul_text VALUES (1);
      INSERT INTO later (id,sender,channel,title,text,recipients,at) VALUES(9,'a','c','t','test','[]',4102444800000);
      INSERT INTO posts(seq,channel,sender,text,ts) VALUES(7,'c','a','hello',0),(1001,'c','a','gone',0);
      DELETE FROM posts WHERE seq=1001;
      WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1002)
        INSERT INTO steps(agent,step,role,text,ts) SELECT 'a',i,'assistant','🌅'||i,0 FROM seq;
      INSERT INTO mentions VALUES('a',7);
      INSERT INTO client_sends VALUES('cid-1','s-new','messages:agent:a:abc',200,'{"ok":true,"recycled_to":"s-new"}',1800000000000);
      INSERT INTO agents(name,token,channel,machine,cwd,engine,model,delivered,created)
        VALUES ('a','test','a','m','.','codex','test',1,1);
      INSERT INTO user_messages(id,seq,agent,channel,text,created_at,updated_at)
        VALUES ('msg_1',1,'a','a','Choose',1,1),('msg_2',2,'a','a','See below',2,2);
      INSERT INTO decisions(message_id,owner) VALUES ('msg_1','a');
      INSERT INTO decision_projections VALUES ('msg_2','msg_1',0);
      INSERT INTO routines(id,agent,text,at,timezone) VALUES ('once','a','Report',123,'UTC');
      INSERT INTO webhooks(id,agent) VALUES ('hook','a');
      UPDATE steps SET text='x'||char(0)||'y' WHERE step=1001;
      INSERT INTO later(sender,channel,title,text,recipients,at)
        VALUES('a','c','scheduled','J'||char(0)||'K','[]',4102444800001);
    `);
    const shared = { hash: "value", body: "a\0b🌅\ufffd", exec: false };
    const endpoint = "/sync/shared?machine=m";
    db.exec("CREATE TABLE shared (path TEXT PRIMARY KEY, hash TEXT NOT NULL, body TEXT NOT NULL, exec INTEGER NOT NULL, ts INTEGER NOT NULL)");
    db.prepare("INSERT INTO shared VALUES ('file', ?, ?, 0, 1)").run(shared.hash, shared.body);
    db.close();
    const child = launch();
    try {
      const [line] = await once(child.stdout, "data");
      const base = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)![0];
      const auth = { Authorization: "Bearer local" };
      expect((await fetch(base + "/api/admin/export", { headers: auth })).status).toBe(404);
      expect(await (await fetch(base + "/health")).text()).toBe("agentix\n");
      expect((await fetch(base + "/api/agents", { headers: auth })).status).toBe(200);
      expect((await fetch(base + endpoint, { method: "POST", headers: auth,
        body: JSON.stringify({ get: ["file"] }) })).status).toBe(404);
      expect(await (await fetch(base + "/api/agents/a/steps?from=1001", { headers: auth })).json())
        .toMatchObject([{ text: "x\0y" }, { text: "🌅1002" }]);
      const search = async (q: string) => (await fetch(base + "/v1/search?q=" + q, { headers: auth })).json();
      expect(await search("choose")).toMatchObject({ hits: [{ source: "message", snippet: "Choose" }] });
      expect(await search("中文搜")).toEqual({ hits: [] });
      const sockets = ["/v1/events", "/v1/events?since=0"].map(path => new WebSocket(base.replace("http", "ws") + path, { headers: auth }));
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
      expect(sqlOver(live).exec("SELECT * FROM shared").toArray()).toEqual([{ path: "file", ...shared, exec: 0, ts: 1 }]);
      expect(live.prepare("SELECT at FROM host_alarm").get()?.at).toBe(4102444800000);
      expect(live.prepare("SELECT text FROM steps WHERE step=1002").get()?.text).toBe("🌅1002");
      expect(live.prepare("SELECT session, fingerprint, status, body FROM client_sends WHERE id='cid-1'").get())
        .toEqual({ session: "s-new", fingerprint: "messages:agent:a:abc", status: 200, body: '{"ok":true,"recycled_to":"s-new"}' });
      expect(live.prepare("SELECT * FROM decision_projections").all()).toHaveLength(1);
      expect(live.prepare("SELECT * FROM routines").all()).toHaveLength(1);
      expect(live.prepare("SELECT * FROM webhooks").all()).toHaveLength(1);
      expect(live.prepare("SELECT seq FROM sqlite_sequence WHERE name='posts'").get()?.seq).toBe(1001);
      live.exec("BEGIN");
      expect(live.prepare("INSERT INTO posts(channel,sender,text,ts) VALUES('c','a','next',1)").run().lastInsertRowid).toBe(1002);
      live.exec("ROLLBACK");
      live.close();
    } finally { if (child.exitCode === null) child.kill("SIGKILL"); }

    // Advance only the imported deadline. The source and the existing posts have no NUL in posts.text.
    const due = new DatabaseSync(target);
    due.exec("UPDATE later SET at=1 WHERE title='scheduled'; DELETE FROM host_alarm");
    due.close();
    for (let boot = 0; boot < 2; boot++) {
      const server = launch();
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
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);
