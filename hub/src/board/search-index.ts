// The FTS table is derived. Keep stable source keys separately because FTS5
// cannot index its UNINDEXED columns for updates or deletes.
import type { LocalEngine } from "@agentix/protocol";
import { messageText } from "../mirror";
import type { Board } from "./board";

const schema = `
CREATE TABLE IF NOT EXISTS search_keys(
  doc INTEGER PRIMARY KEY, kind TEXT, scope TEXT, key TEXT, UNIQUE(kind,scope,key));
CREATE TABLE IF NOT EXISTS search_local(id TEXT PRIMARY KEY, stamp TEXT, title TEXT, preview TEXT, updated REAL);
CREATE INDEX IF NOT EXISTS agents_search_session ON agents(session_id);
`;

const json = (field: string) => `json_extract(s.body,'$.${field}')`;
const itemText = `CASE WHEN json_valid(s.body) THEN CASE
  WHEN ${json("kind")} IN ('agent','user','inbox') THEN
    trim(coalesce(${json("cite")},'')||char(10)||coalesce(${json("text")},''))
  WHEN ${json("kind")}='tool' AND ${json("tool.name")}='user_message' AND ${json("tool.status")}='done'
    THEN (SELECT group_concat(value,char(10)) FROM json_each(s.body,'$.tool.msg.bubbles'))
  END END`;
const sources = [
  { table: "posts", key: "seq", body: "trim(s.title||char(10)||s.text)", source: "post",
    ref: "s.channel||'#'||s.n", channel: "s.channel", sender: "s.sender", ts: "s.ts/1000.0" },
  { table: "user_messages", key: "id", body: "s.text", source: "message",
    agent: "s.agent", channel: "s.channel", sender: "s.agent", ts: "s.updated_at/1000.0" },
  { table: "steps", key: "step", scope: "agent", body: "CASE WHEN s.role IN ('user','assistant') THEN s.text END",
    source: "step", agent: "s.agent", sender: "CASE WHEN s.role='assistant' THEN s.agent ELSE 'input' END", ts: "s.ts/1000.0" },
  { table: "sessions", key: "id", body: "CASE WHEN json_valid(s.summary) THEN json_extract(s.summary,'$.title') END",
    source: "title", session: "s.id", ts: "s.sort" },
  { table: "items", key: "id", scope: "session", body: itemText, source: "transcript", session: "s.session",
    sender: `CASE WHEN ${json("kind")}='user' THEN NULL ELSE '' END`, ts: json("ts") },
];

// Use the same projection for initial import and ongoing writes, including
// mirror replacements. No writes to the source tables during a rebuild.
export function installSearch(b: Board) {
  const sql = b.sql;
  sql.exec(schema);
  const stale = b.one(`SELECT (SELECT count(*) FROM search_keys) !=
    (SELECT count(*) FROM conversation_fts) AS mismatch`)?.mismatch;
  const installed = b.one("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name GLOB 'search_v1_*'")?.n;
  if (!stale && installed === sources.length * 3) return;
  sql.exec("DELETE FROM conversation_fts; DELETE FROM search_keys; DELETE FROM search_local;");
  for (const { table, key, scope, body, source, ref, session, agent, channel, sender, ts } of sources) {
    const match = (alias: string) =>
      `kind='${table}' AND scope=${scope ? alias+"."+scope : "''"} AND search_keys.key=CAST(${alias}.${key} AS TEXT)`;
    const where = (alias: string) => `${alias}.${key}=NEW.${key}${scope ? " AND "+alias+"."+scope+"=NEW."+scope : ""}`;
    const remove = (alias: string) => `
      DELETE FROM conversation_fts WHERE rowid=(SELECT doc FROM search_keys WHERE ${match(alias)});
      DELETE FROM search_keys WHERE ${match(alias)};`;
    const insert = (one: boolean) => `
      INSERT INTO search_keys(kind,scope,key)
        SELECT '${table}',${scope ? "s."+scope : "''"},s.${key} FROM ${table} s
        WHERE ${one ? where("s")+" AND " : ""}length(${body})>0;
      INSERT INTO conversation_fts(rowid,body,source,source_id,session,agent,channel,sender,ts)
        SELECT doc,${body},'${source}',${ref ?? "s."+key},${session ?? "NULL"},${agent ?? "NULL"},
          ${channel ?? "NULL"},${sender ?? "NULL"},${ts}
        FROM ${table} s CROSS JOIN search_keys ON ${match("s")}${one ? " WHERE "+where("s") : ""};`;
    sql.exec(insert(false));
    for (const op of ["insert", "update", "delete"]) {
      const name = `search_v1_${table}_${op}`;
      sql.exec(`DROP TRIGGER IF EXISTS ${name};
        CREATE TRIGGER ${name} AFTER ${op} ON ${table} BEGIN
        ${op === "insert" ? remove("NEW") : remove("OLD")}
        ${op === "delete" ? "" : insert(true)}
        END;`);
    }
  }
}

// Local transcripts never enter the mirror. A changed file can truncate or
// rewrite older items, so reconcile the affected session by stable item id.
export function syncLocal(b: Board, local?: LocalEngine) {
  const known = new Map(b.all("SELECT id,stamp FROM search_local").map(r => [r.id, r]));
  const changed: { id: string; s: Record<string, unknown>; stamp: string }[] = [];
  for (const [id, stamp] of local?.searchVersions() ?? []) {
    const old = known.get(id);
    known.delete(id);
    if (stamp === old?.stamp) continue;
    const s = local?.summary(id);
    if (s) changed.push({ id, s, stamp });
  }
  if (!changed.length && !known.size) return;
  const write = () => {
    const exec = (q: string, ...args: unknown[]) => b.sql.exec(q, ...args);
    const clear = (id: string) => {
      exec("DELETE FROM conversation_fts WHERE rowid IN (SELECT doc FROM search_keys WHERE kind='local' AND scope=?)", id);
      exec("DELETE FROM search_keys WHERE kind='local' AND scope=?", id);
      exec("DELETE FROM search_local WHERE id=?", id);
    };
    for (const id of known.keys()) clear(id);
    for (const { id, s, stamp } of changed) {
      const updated = Number(s.updated || s.sort_at) || 0;
      exec("INSERT OR REPLACE INTO search_local VALUES(?,?,?,?,?)", id, stamp, s.title || id, s.preview || "", updated);
      const old = new Map(b.all(`SELECT doc,key,body,ts,sender FROM search_keys JOIN conversation_fts ON conversation_fts.rowid=doc
        WHERE kind='local' AND scope=?`, id).map(r => [r.key, r]));
      const put = (key: string, body: string, ts: number, sender: string | null) => {
        const prev = old.get(key);
        old.delete(key);
        if (prev && prev.body === body && prev.ts === ts && prev.sender === sender) return;
        const doc = prev?.doc ?? b.one("INSERT INTO search_keys(kind,scope,key) VALUES('local',?,?) RETURNING doc", id, key)!.doc;
        exec(`INSERT OR REPLACE INTO conversation_fts(rowid,body,source,source_id,session,sender,ts)
          VALUES(?,?,?,?,?,?,?)`, doc, body, key ? "transcript" : "title", key || id, id, sender, ts);
      };
      put("", String(s.title || id), updated, "");
      let n = 0;
      for (const item of local!.messages(id) ?? []) {
        const body = messageText(item);
        if (body) put(String(item.id || ++n), body, Number(item.ts) || updated, item.kind === "user" ? null : "");
      }
      for (const { doc } of old.values()) {
        exec("DELETE FROM conversation_fts WHERE rowid=?", doc);
        exec("DELETE FROM search_keys WHERE doc=?", doc);
      }
    }
  };
  if (b.link.transaction) b.link.transaction(write);
  else write();
}
