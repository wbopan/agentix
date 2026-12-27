import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it, vi } from "vitest";
import { SCHEMA } from "../src/board/schema";
import { start } from "../src/node";

const legacy = SCHEMA.replace("archived_at INTEGER NOT NULL DEFAULT 0,", "") + `
  INSERT INTO agents(name,token,channel,machine,cwd,engine,model,session_id,delivered,created)
    SELECT value,value,value,'m','~','codex','default','sid-'||value,0,123 FROM json_each(
      '["lead","old","busy","timer","recipient","watch","queued","recent","pinned","listener"]');
  INSERT INTO posts(channel,n,sender,text,ts) VALUES ('lead',1,'lead','start',123);
  UPDATE agents SET pin='toplevel' WHERE name IN ('lead','pinned');
  UPDATE agents SET spawned_by='lead' WHERE name != 'lead';
  UPDATE agents SET working=1 WHERE name='busy';
  INSERT INTO steps(agent,step,role,text,ts) VALUES ('old',1,'assistant','past work',234);
  INSERT INTO steps(agent,step,role,text,ts) VALUES ('recent',1,'assistant','current',${Date.now()});
  INSERT INTO subscriptions(agent,channel,since,created,chat_only) VALUES
    ('listener','*',0,123,0), ('old','lead',0,123,1);
  INSERT INTO later(sender,channel,title,text,recipients,at) VALUES ('timer','timer','','','[" @Recipient "]',${Date.now()+86400000});
  INSERT INTO ci_watches VALUES ('watch','org/repo','pr','sha','check','','',0,${Date.now()+86400000});
  INSERT INTO inbox(agent,text,ts) VALUES ('queued','input',123);
`;

it("initializes only dormant agents once in Durable Object SQLite", async () => {
  const script = buildSync({
    stdin: { resolveDir: process.cwd(), contents: `
      import { Board } from "./src/board";
      export class Migration {
        constructor(ctx) { this.ctx = ctx }
        fetch() {
          const storage = this.ctx.storage;
          storage.sql.exec(${JSON.stringify(legacy)});
          const open = () => new Board(storage.sql, {
            connected: () => false, send: () => false, transaction: fn => storage.transactionSync(fn)
          });
          const b = open();
          const rows = b.all("SELECT name, archived_at FROM agents WHERE archived_at>0");
          b.reopen(b.agent("old"));
          return Response.json([rows, open().agent("old").archived_at]);
        }
      }
      export default { fetch(req, env) { return env.HUB.get(env.HUB.idFromName("test")).fetch(req); } };
    ` }, bundle: true, write: false, format: "esm",
  }).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, script, compatibilityDate: "2026-01-01",
    durableObjects: { HUB: { className: "Migration", useSQLite: true } },
  }));
  try {
    const response = await mf.dispatchFetch("http://hub.test/");
    expect(await response.text()).toBe(JSON.stringify([[{ name: "old", archived_at: 234 }], 0]));
  } finally { await mf.dispose(); }
}, 15000);

it("shares archive state across Node HTTP, MCP, Overview and direct messages", async () => {
  const data = mkdtempSync(join(tmpdir(), "archive-test-"));
  const db = new DatabaseSync(join(data, "hub.db"));
  db.exec(legacy);
  db.close();
  const host = start({ data, token: "test", host: "127.0.0.1", port: 0 });
  try {
    await new Promise(r => host.server.once("listening", r));
    const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
    const request = async <T = unknown>(path: string, body?: object, status = 200) => {
      const res = await fetch(base + path, {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { Authorization: "Bearer test", "Content-Type": "application/json", "X-Agentix-Session": "sid-lead" },
      });
      const json = await res.json();
      expect(res.status, JSON.stringify(json)).toBe(status);
      return json as T;
    };
    const call = async (name: string, args: object = {}, expectError = false) => {
      const { result } = await request<{ result: { isError: boolean; content: { text: string }[] } }>("/mcp/test", { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } });
      expect(result.isError, result.content[0].text).toBe(expectError);
      return result.content[0].text;
    };
    const archived = async () => (await request<{ archived_sessions: string[] }>("/v1/sessions")).archived_sessions;
    expect(await archived()).toEqual(["sid-old"]);
    expect(host.hub.board.subsOf("listener")).toHaveLength(1);
    expect(host.hub.board.subsOf("old")).toHaveLength(0);
    expect(await request("/api/agents/old/call", { tool: "spawn", args: { id: "child" } }))
      .toMatchObject({ isError: true, text: expect.stringContaining("unarchive") });
    expect(await call("agents")).not.toContain("@old");
    expect(await call("agents", { all: true })).toContain("@old: archived");
    expect(await call("read_conversation", { agent: "old" })).toContain("past work");
    expect(await request("/v1/sessions/sid-old/recycle", {}, 409)).toMatchObject({ error: expect.stringContaining("unarchive") });
    expect(await call("update", { agent: "old", recycle: true }, true)).toContain("unarchive");
    await request("/v1/sessions/sid-old/messages", { text: "/recycle", supports_recycle: true }, 409);
    expect(await archived()).toEqual(["sid-old"]);
    await call("post", { channel: "lead", to: ["old"], title: "Resume", text: "continue" });
    expect(await archived()).toEqual([]);
    await call("update", { agent: "pinned", kill: true });
    expect(await archived()).toEqual([]);
    await call("update", { agent: "pinned", archived: true });
    expect(await archived()).toEqual(["sid-pinned"]);
    expect(host.hub.board.agent("pinned")?.pin).toBe("none");
    host.hub.board.sql.exec("INSERT INTO machines(name,home,engines,seen) VALUES ('m','~',?,0)",
      JSON.stringify({ codex: { models: ["default"] }, "claude-code": { models: ["opus"] } }));
    const change = { engine: "claude-code", model: "opus" };
    await request("/v1/sessions/sid-pinned/engine", change, 400);
    await request("/api/agents/pinned/move", { cwd: "~/other" }, 400);
    expect(await call("update", { agent: "pinned", name: "Changed", model: "claude-code/opus" }, true)).toContain("unarchive");
    expect(host.hub.board.agent("pinned")).toMatchObject({ session_id: "sid-pinned", display_name: "", engine: "codex" });
    const { tracks } = await request<{ tracks: unknown[] }>("/v1/sessions/sid-lead/overview");
    expect(tracks).toContainEqual(expect.objectContaining({ name: "pinned", status: "archived", unread: false }));
    expect(tracks).toContainEqual(expect.objectContaining({ name: "old", status: "idle" }));
    await request("/v1/sessions/sid-pinned/archive", { archived: false });
    expect(await archived()).toEqual([]);
    for (const [name, table, key] of [["queued","inbox","agent"], ["timer","later","sender"], ["watch","ci_watches","agent"]]) {
      await request("/v1/sessions/sid-" + name + "/archive", { archived: true });
      expect(host.hub.board.one(`SELECT 1 FROM ${table} WHERE ${key}=?`, name)).toBeUndefined();
    }
    await request("/api/agents/queued/messages", { text: "resume" });
    await call("update", { agent: "timer", archived: false });
    expect(await archived()).toEqual(["sid-watch"]);
    const b = host.hub.board;
    const scheduled = await call("post", { channel: "lead", title: "Later", text: "resume",
      to: ["watch"], at: new Date(Date.now() + 60000).toISOString() });
    expect(scheduled).toContain("wake watch");
    expect(await archived()).toEqual(["sid-watch"]);
    b.sql.exec("UPDATE later SET at=1 WHERE sender='lead'");
    b.due();
    expect(await archived()).toEqual([]);
    expect(b.one("SELECT count(*) AS n FROM mentions WHERE name='watch'")?.n).toBe(1);
    b.sql.exec("UPDATE agents SET turn_outcome='failed' WHERE name='recent'");
    expect(await call("agents")).toContain("@recent: failed");
    b.sql.exec("INSERT INTO subscriptions(agent,channel,since,created) VALUES ('recent','lead',0,123)");
    b.sql.exec("INSERT INTO later(sender,channel,title,text,recipients,at) VALUES ('lead','lead','','',?,?)",
      JSON.stringify(["recent","busy"]), Date.now() + 60000);
    b.sql.exec("CREATE TRIGGER fail_archive BEFORE UPDATE OF archived_at ON agents BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    b.sql.exec("UPDATE agents SET working=1, turn_message_id='lead#1' WHERE name='recent'");
    const sent = vi.spyOn(b.link, "send");
    expect(() => b.archive(b.agent("recent")!)).toThrow("interrupted");
    expect(sent).not.toHaveBeenCalled();
    expect(b.agent("recent")?.turn_message_id).toBe("lead#1");
    sent.mockRestore();
    expect(b.subsOf("recent")).toHaveLength(1);
    expect(b.upcomingWakes().has("recent")).toBe(true);
    b.sql.exec("DROP TRIGGER fail_archive");
    b.beginUserRecycle("recent");
    expect(await call("update", { agent: "recent", archived: true }, true)).toContain("recycle");
    b.endUserRecycle("recent");
    await call("update", { agent: "recent", archived: true });
    expect(b.agent("recent")?.turn_message_id).toBe("");
    expect(b.subsOf("recent")).toHaveLength(0);
    expect(b.upcomingWakes().has("recent")).toBe(false);
    expect(b.upcomingWakes().has("busy")).toBe(true);
    await call("update", { agent: "recent", pin: "toplevel" });
    expect(b.agent("recent")).toMatchObject({ archived_at: 0, stopped_at: 0, pin: "toplevel" });
  } finally {
    await host.close();
    rmSync(data, { recursive: true, force: true });
  }
});
