import { buildSync } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { expect, it } from "vitest";

it("runner hello skips unrelated history after user mentions and dormant subscriptions", async () => {
  const script = buildSync({
    stdin: { resolveDir: process.cwd(), contents: `
      import { Hub } from "./src/hub/hub";
      export class TestHub extends Hub {
        async fetch(req) {
          const sql = this.ctx.storage.sql;
          sql.exec(\`
            WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<200)
            INSERT INTO agents (name, token, channel, machine, cwd, engine, model, created, delivered, session_id)
              SELECT 'a'||i, 't'||i, 'c'||i, 'mac', '~', 'antigravity', 'm', 0, 0, 's'||i FROM ids;
            INSERT INTO posts(channel, sender, text, ts) SELECT channel, 'user', 'already delivered', 0 FROM agents;
            INSERT INTO mentions(name, seq) SELECT name, seq FROM agents JOIN posts USING(channel);
            INSERT INTO subscriptions(agent, channel, sender, since, created)
              SELECT name, channel, 'user', 0, 0 FROM agents;
            WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<25000)
            INSERT INTO posts(channel, sender, text, ts) SELECT 'other', 'user', 'unrelated', i FROM ids;
            INSERT INTO subscriptions(agent, channel, sender, since, created, chat_only)
              SELECT name, 'shared', 'worker-'||name, 0, 0, 1 FROM agents;
            INSERT INTO posts(channel, sender, text, ts, chat_batch)
              SELECT 'shared', 'another', 'unrelated reply', ts, seq FROM posts WHERE channel='other';
            INSERT INTO posts(channel, sender, text, ts) VALUES ('c1','user','new post',26000);
          \`);
          return super.fetch(req);
        }
        webSocketMessage(ws, data) {
          const sql = this.board.sql;
          // Read counters only after the real handler has consumed each SQLite cursor.
          const cursors = [];
          this.board.sql = { exec(query, ...args) {
            const cursor = sql.exec(query, ...args);
            cursors.push(cursor);
            return cursor;
          }};
          try { super.webSocketMessage(ws, data); }
          finally { this.board.sql = sql; }
          const reads = cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0);
          ws.send(JSON.stringify({ type: "stats", reads }));
        }
      }
      export default { fetch(req, env) { return env.HUB.get(env.HUB.idFromName("test")).fetch(req); } };
    ` },
    bundle: true, write: false, format: "esm",
  }).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, script, compatibilityDate: "2026-01-01",
    durableObjects: { HUB: { className: "TestHub", useSQLite: true } },
  }));
  try {
    const res = await mf.dispatchFetch("http://hub.test/exec/mac", { headers: { Upgrade: "websocket" } });
    if (!res.webSocket) throw new Error(await res.text());
    const ws = res.webSocket;
    const sent: string[] = [];
    const reads = new Promise<number>((resolve, reject) => {
      ws.addEventListener("message", event => {
        const msg = JSON.parse(String(event.data));
        if (msg.type === "send") sent.push(msg.agent);
        if (msg.type === "stats") resolve(msg.reads);
      });
      ws.addEventListener("close", () => reject(new Error("closed before hello completed")));
    });
    ws.accept();
    ws.send(JSON.stringify({ type: "hello", engines: {}, busy: [] }));
    const rows = await reads;
    console.log("Board rows read", rows);
    ws.close();
    expect(sent).toEqual(["a1"]);
    // The directory alone reads all 200 agents. A single scan of unrelated posts exceeds the budget.
    expect(rows).toBeGreaterThanOrEqual(200);
    expect(rows).toBeLessThan(25000);
  } finally {
    await mf.dispose();
  }
}, 15000);
