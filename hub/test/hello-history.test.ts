import { once } from "node:events";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { testHub } from "./node-host";

it("runner hello skips unrelated history after user mentions and dormant subscriptions", async () => {
  const { hub, base, token } = await testHub();
  const { sql } = hub.board;
  sql.exec(`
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
  `);
  const socket = new WebSocket(base.replace("http", "ws") + "/exec/mac", { headers: { Authorization: "Bearer " + token } });
  await once(socket, "open");
  try {
    const sent: string[] = [];
    const directory = new Promise<void>(resolve => socket.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === "send") sent.push(msg.agent);
      if (msg.type === "names") resolve();
    }));
    const calls = vi.spyOn(sql, "exec");
    socket.send(JSON.stringify({ type: "hello", engines: {}, busy: [] }));
    await directory;
    expect(sent).toEqual(["a1"]);
    // Node exposes result rows, not SQLite page visits. Check the plans as well
    // so a query scanning unrelated posts and returning one match still fails.
    const queries = calls.mock.calls.slice();
    const rows = calls.mock.results.reduce((n, r) => n + (r.type === "return" ? r.value.toArray().length : 0), 0);
    calls.mockRestore();
    expect(rows).toBeGreaterThanOrEqual(200);
    expect(rows).toBeLessThan(25000);
    const plans = queries.flatMap(([query, ...args]) => {
      if (!/\bposts\b/i.test(query)) return [];
      return sql.exec("EXPLAIN QUERY PLAN " + query, ...args).toArray();
    });
    // A scan of a partial index (e.g. pending messages) can be inexpensive.
    // Measure its cardinality after capturing the plans so ANALYZE cannot change them.
    sql.exec("ANALYZE posts");
    const stats = sql.exec("SELECT idx, stat FROM sqlite_stat1 WHERE tbl='posts'").toArray();
    const sizes = new Map(stats.map(r => [r.idx, parseInt(r.stat, 10)]));
    let scanned = 0;
    for (const { detail } of plans) {
      if (!/^SCAN (posts|p)\b/i.test(detail)) continue;
      const index = /USING (?:COVERING )?INDEX (\w+)/i.exec(detail)?.[1];
      expect(index, detail).toBeDefined();
      // Empty indexes have no sqlite_stat1 entry.
      scanned += sizes.get(index) ?? 0;
    }
    expect(scanned).toBeLessThan(25000);
  } finally { socket.close(); }
}, 15000);
