import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DecisionState, Routine, UserMessage, Webhook } from "@agentix/protocol";
import { Board } from "../src/board";
import { SCHEMA } from "../src/board/schema";
import { sqlOver } from "../src/node-db";

it.each(["fresh", "legacy"])("reopens a %s board without rewriting data or losing index entries", kind => {
  const db = new DatabaseSync(":memory:");
  const sql = sqlOver(db);
  const open = () => new Board(sql, { connected: () => false, send: () => false, transaction: sql.transaction });
  const card = { blocks: [{ type: "section", text: "Earlier report" }] };
  try {
    if (kind === "legacy") {
      db.exec(SCHEMA.split("CREATE TABLE IF NOT EXISTS decisions")[0]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('decisions','conversation_fts','routines','webhooks')").all()).toEqual([]);
    } else open();
    sql.exec(`INSERT INTO agents(name,token,channel,machine,cwd,engine,model,delivered,created,archived_at)
      VALUES ('a','test','a','m','.','codex','default',0,1,2)`);
    sql.exec(`INSERT INTO user_messages(id,seq,agent,channel,text,card,created_at,updated_at)
      VALUES ('msg_1',1,'a','a','Preview',?,1,1)`, JSON.stringify(card));
    const board = open();
    expect(UserMessage.parse(board.userMessages("a")[0]).card).toEqual(card);
    sql.exec("INSERT INTO decisions(message_id,owner) VALUES ('msg_1','a')");
    sql.exec("INSERT INTO conversation_fts(body,source,source_id,agent) VALUES ('历史中文检索','message','msg_1','a')");
    sql.exec("INSERT INTO routines(id,agent,text,cron,timezone) VALUES ('r','a','Report','0 8 * * *','UTC')");
    sql.exec("INSERT INTO webhooks(id,agent) VALUES ('h','a'),('i','a')");
    expect(() => sql.exec("UPDATE routines SET agent='missing'")).toThrow(/FOREIGN KEY/);
    expect(() => sql.exec("UPDATE webhooks SET agent='missing'")).toThrow(/FOREIGN KEY/);
    expect(() => sql.exec("UPDATE routines SET at=123")).toThrow(/CHECK/);
    expect(() => sql.exec("UPDATE decisions SET status='unknown'")).toThrow(/CHECK/);
    const tokens = board.all("SELECT token FROM webhooks ORDER BY id");
    expect(new Set(tokens.map(r => r.token)).size).toBe(2);
    const reopened = open();
    expect(reopened.all("SELECT token FROM webhooks ORDER BY id")).toEqual(tokens);
    expect(reopened.all("SELECT source_id FROM conversation_fts WHERE conversation_fts MATCH '中文检'")).toEqual([{ source_id: "msg_1" }]);
    expect(reopened.userMessages("a")).toMatchObject([{ id: "msg_1", card }]);
    expect(DecisionState.parse(reopened.one("SELECT * FROM decisions")).status).toBe("open");
    const routine = reopened.one("SELECT * FROM routines")!;
    const hook = reopened.one("SELECT * FROM webhooks")!;
    expect(Routine.parse({ ...routine, enabled: Boolean(routine.enabled) })).toMatchObject({ agent: "a", enabled: true });
    const status = Webhook.parse({ ...hook, enabled: Boolean(hook.enabled) });
    expect(status).toMatchObject({ agent: "a", enabled: true });
    expect(status).not.toHaveProperty("token");
  } finally { db.close(); }
});
