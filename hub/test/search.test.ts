import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedHistory, seedItems } from "./history-fixtures";
import { once } from "node:events";
import { expect, it, onTestFinished } from "vitest";
import { start } from "../src/node";

it("repairs derived search drift and follows edits, recent activity and recycled conversations", async () => {
  const data = mkdtempSync(join(tmpdir(), "hub-search-"));
  const open = async () => {
    const host = start({ data, host: "127.0.0.1", port: 0, token: "test" });
    await once(host.server, "listening");
    return host;
  };
  let host = await open();
  const db = new DatabaseSync(join(data, "hub.db"));
  onTestFinished(async () => {
    db.close();
    if (host.server.listening) await host.close();
    rmSync(data, { recursive: true, force: true });
  });
  const base = () => "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  const search = async (q: string, extra = "") => {
    const r = await fetch(base() + "/v1/search?q=" + encodeURIComponent(q) + extra, { headers: { Authorization: "Bearer test" } });
    expect(r.status).toBe(200);
    return (await r.json() as { hits: unknown[] }).hits;
  };
  const call = async (name: string, args: object) => {
    const r = await fetch(base() + "/mcp/test", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Agentix-Session": "current" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = await r.json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(result.isError, result.content[0].text).toBe(false);
    return result.content[0].text;
  };
  db.exec(`INSERT INTO agents(name,session_id,channel,token,machine,cwd,engine,model,delivered,created)
    VALUES ('peer','current','ops','fixture','m','','claude','test',0,1000);
    INSERT INTO retired(session,machine,at,agent) VALUES('past','m',2000,'peer');
    INSERT INTO sessions(id,machine,summary,detail,archived,worker,sort,stamp) VALUES
      ('past','m','{"title":"archive","updated":500}','{}',1,0,500,''),
      ('current','m','{"title":"current","updated":2500}','{}',0,0,2500,'');
    INSERT INTO items VALUES ('past','a',1,'{"kind":"user","text":"旧记 one two three four five"}')`);
  const hit = [{ id: "past" }];
  expect(await search("旧记")).toMatchObject(hit);
  expect.soft(await search("one two three four five missing")).toEqual([]);
  expect.soft(await search("", "&mode=recent&channel=ops")).toMatchObject([{ id: "current" }, ...hit]);
  for (const change of ["UPDATE conversation_fts SET body='obsolete' WHERE source='transcript'",
    "DELETE FROM conversation_fts; DELETE FROM search_keys; DELETE FROM search_local"]) {
    await host.close();
    db.exec(change);
    host = await open();
    expect.soft(await search("旧记")).toMatchObject(hit);
    expect.soft(await search("obsolete")).toEqual([]);
  }
  expect(await call("send_message", { text: "oldmarker" })).toContain("msg_1");
  db.exec(`INSERT INTO items VALUES ('current','tool',1,
    '{"kind":"tool","tool":{"name":"user_message","status":"done","msg":{"ids":["msg_1"],"bubbles":["oldmarker"]}}}')`);
  expect(await call("update_message", { message_id: "msg_1", text: "newmarker" })).toContain("Updated");
  expect.soft(await search("", "&mode=recent&after=3001")).toMatchObject([{ id: "current" }]);
  for (const source of ["body", "chat"]) {
    expect.soft(await search("oldmarker", "&source=" + source)).toEqual([]);
    expect.soft(await search("newmarker", "&source=" + source)).toMatchObject([{ id: "current" }]);
  }
  expect(await search("oldmarker", "&source=post")).toMatchObject([{ source: "post" }]);

  // Winners for the same conversation can span multiple search pages.
  db.exec(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<2100)
    INSERT INTO posts(channel,n,sender,text,ts)
    SELECT 'work',i,'peer','weekly report '||i,i FROM rows;
    INSERT INTO items VALUES ('past','b',2,'{"kind":"user","text":"weekly report archive","ts":1}')`);
  for (const q of ["weekly", "we"]) {
    expect(await search(q, "&source=body")).toMatchObject([
      { id: "current", source_id: "work#2100" }, { id: "past", source_id: "b" },
    ]);
  }
  expect(JSON.parse(await call("search_conversations", { query: "weekly", include_current: true, limit: 2 })))
    .toMatchObject([{ source_id: "work#2100" }, { source_id: "work#2099" }]);
  // The MCP tool identifies partial matches. HTTP search stays literal.
  const partial = { query: "weekly report missing", include_current: true, source: "post", limit: 1 };
  expect(await search(partial.query)).toEqual([]);
  expect(JSON.parse(await call("search_conversations", partial))).toMatchObject([
    { source_id: "work#2100", matched_terms: ["weekly", "report"], partial: true },
  ]);
  expect(JSON.parse(await call("search_conversations", { ...partial, query: "旧记 missing", source: "transcript" })))
    .toMatchObject([{ id: "past", matched_terms: ["旧记"] }]);
  expect(JSON.parse(await call("search_conversations", { ...partial, channel: "elsewhere" }))).toEqual([]);
  db.exec(`UPDATE sessions SET summary=json_set(summary,'$.title','weekly') WHERE id='past'`);
  expect(JSON.parse(await call("search_conversations", {
    query: partial.query, include_current: true, limit: 1,
  }))).toMatchObject([{ source_id: "work#2100", matched_terms: ["weekly", "report"] }]);
  await call("request_decision", { question: "Plan?", options: [{ label: "Orchard" }, { label: "Grove" }],
    attached_outputs: [{ kind: "file", title: "Appendix", ref: "~/gardening.pdf" }] });
  await call("post_widget", { text: "Review", widget: { type: "draft", channel: "Email",
    recipient: "Nursery", subject: "Seedlings", body: "privateletter" } });
  for (const q of ["Orchard", "Appendix", "gardening", "Nursery", "Seedlings"]) {
    expect(await search(q, "&source=body")).toMatchObject([{ id: "current", source: "message" }]);
  }
  expect(await search("privateletter", "&source=body")).toEqual([]);
  const keys = () => db.prepare("SELECT doc,key FROM search_keys ORDER BY doc").all();
  const before = keys();
  await host.close();
  host = await open();
  expect(keys()).toEqual(before);
  // Losing local metadata must not leave orphaned file hits on a new host.
  await host.close();
  db.exec(`INSERT INTO search_keys(kind,scope,key) VALUES ('local','gone','file');
    INSERT INTO conversation_fts(rowid,body,source,source_id,session)
      VALUES(last_insert_rowid(),'stale local','transcript','file','gone')`);
  host = await open();
  expect(await search("stale local")).toEqual([]);
  expect(await search("oldmarker", "&source=body")).toEqual([]);
});

it("indexes the visible bubbles of offline conversations across database changes and restart", async () => {
  const data = mkdtempSync(join(tmpdir(), "hub-mirror-"));
  const open = async () => {
    const host = start({ data, host: "127.0.0.1", port: 0, token: "test" });
    await once(host.server, "listening");
    return host;
  };
  let host = await open();
  onTestFinished(async () => {
    if (host.server.listening) await host.close();
    rmSync(data, { recursive: true, force: true });
  });
  const base = () => "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
  const hits = async (q: string, source = "body") => {
    const r = await fetch(base() + "/v1/search?" + new URLSearchParams({ q, source }), { headers });
    expect(r.status).toBe(200);
    return (await r.json() as { hits: unknown[] }).hits;
  };
  const tool = (ord: number, name: string, msg: object, status = "done") =>
    ({ id: String(ord), ord, kind: "tool", tool: { name, status, msg } });
  const edit = (ord: number, text: string) => tool(ord, "update_message", { message_id: "msg_99", text });
  const seed = (id: string, items: object[]) => seedHistory(host.hub.board.sql, { machine: "m1", id, detail: { id }, summary: { title: id, updated: 100 }, items });
  seed("history", [
    tool(1, "user_message", { ids: [], head_id: "", bubbles: ["standalonehit"] }),
    tool(2, "user_message", { ids: ["msg_98", "msg_99"], head_id: "msg_98", bubbles: ["stable", "oldone"] }),
    edit(3, "newone"),
  ]);
  for (const source of ["body", "chat", "transcript"]) {
    expect.soft(await hits("standalonehit", source)).toMatchObject([{ id: "history" }]);
    expect.soft(await hits("oldone", source)).toEqual([]);
    expect.soft(await hits("newone", source)).toMatchObject([{ id: "history", source_id: "2" }]);
  }
  seed("other", [tool(1, "user_message", { headId: "msg_99", bubbles: ["elsewhere"] })]);
  seedItems(host.hub.board.sql, "history", [edit(4, "latest"), tool(5, "update_message", { message_id: "msg_99" }),
    tool(6, "update_message", { messageId: "msg_99", text: "failededit" }, "failed")]);
  expect(await hits("newone")).toEqual([]);
  expect(await hits("latest")).toMatchObject([{ id: "history" }]);
  expect(await hits("stable")).toMatchObject([{ id: "history" }]);
  expect(await hits("failededit")).toEqual([]);
  expect(await hits("elsewhere")).toMatchObject([{ id: "other" }]);
  await host.close();
  host = await open();
  expect(await hits("latest")).toMatchObject([{ id: "history" }]);
  host.hub.board.sql.exec("DELETE FROM items WHERE session='history' AND id='4'");
  expect(await hits("latest")).toEqual([]);
  expect(await hits("newone")).toMatchObject([{ id: "history" }]);
  host.hub.board.sql.exec("DELETE FROM items WHERE session='history'");
  expect(await hits("newone")).toEqual([]);
});
