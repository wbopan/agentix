// The FTS table is derived. Keep stable source keys separately because FTS5
// cannot index its UNINDEXED columns for updates or deletes.
import type { LocalEngine } from "@agentix/protocol";
import { messageText } from "../archive";
import type { Board } from "./board";
import type { Row } from "./base";

// Only completed sends and edits need to be interpreted together, in transcript order.
const editable = `CASE WHEN json_valid(body) THEN json_extract(body,'$.kind')='tool'
  AND json_extract(body,'$.tool.status')='done'
  AND json_extract(body,'$.tool.name') IN ('user_message','update_message') END`;

const schema = `
CREATE TABLE IF NOT EXISTS search_keys(
  doc INTEGER PRIMARY KEY, kind TEXT, scope TEXT, key TEXT, replica TEXT, UNIQUE(kind,scope,key));
CREATE TABLE IF NOT EXISTS search_local(id TEXT PRIMARY KEY, stamp TEXT, title TEXT, preview TEXT, updated REAL);
CREATE TABLE IF NOT EXISTS search_pending(session TEXT PRIMARY KEY);
CREATE INDEX IF NOT EXISTS items_search_messages ON items(session,ord) WHERE ${editable};
CREATE INDEX IF NOT EXISTS messages_search_updated ON user_messages(agent,updated_at);
CREATE INDEX IF NOT EXISTS agents_search_session ON agents(session_id);
`;

const json = (field: string) => `json_extract(s.body,'$.${field}')`;
const itemText = `CASE WHEN json_valid(s.body) THEN CASE
  WHEN ${json("kind")} IN ('agent','user','inbox') THEN
    trim(coalesce(${json("cite")},'')||char(10)||coalesce(${json("text")},''))
  END END`;
// Index only visible labels and destinations, never draft bodies or raw widget code.
const messageBody = `s.text
  || CASE WHEN s.card_design!='' AND json_valid(s.card_design) THEN
    coalesce((SELECT char(10)||group_concat(json_extract(value,'$.label'),char(10))
      FROM json_each(s.card_design,'$.options') WHERE type='object'),'') ELSE '' END
  || CASE WHEN json_valid(s.widget) THEN CASE WHEN json_extract(s.widget,'$.type')='draft'
    THEN char(10)||coalesce(json_extract(s.widget,'$.recipient'),'')||char(10)||coalesce(json_extract(s.widget,'$.subject'),'')
    ELSE '' END ELSE '' END
  || CASE WHEN s.attached_outputs!='[]' AND json_valid(s.attached_outputs) THEN
    coalesce((SELECT char(10)||group_concat(coalesce(json_extract(value,'$.title'),'')||char(10)||coalesce(json_extract(value,'$.ref'),''),char(10))
      FROM json_each(s.attached_outputs) WHERE type='object'),'') ELSE '' END`;

const sources = [
  { table: "posts", key: "seq", body: "trim(s.title||char(10)||s.text)", source: "post",
    replica: "CASE WHEN s.chat_batch<>0 THEN '' END",
    ref: "s.channel||'#'||s.n", channel: "s.channel", sender: "s.sender", ts: "s.ts/1000.0" },
  { table: "user_messages", key: "id", body: messageBody, source: "message",
    agent: "s.agent", channel: "s.channel", sender: "s.agent", ts: "s.updated_at/1000.0" },
  { table: "steps", key: "step", scope: "agent", body: "CASE WHEN s.role IN ('user','assistant') THEN s.text END",
    source: "step", agent: "s.agent", sender: "CASE WHEN s.role='assistant' THEN s.agent ELSE 'input' END", ts: "s.ts/1000.0" },
  { table: "sessions", key: "id", body: "CASE WHEN json_valid(s.summary) THEN json_extract(s.summary,'$.title') END",
    source: "title", session: "s.id", ts: "s.sort" },
  { table: "items", key: "id", scope: "session", body: itemText, source: "transcript", session: "s.session",
    sender: `CASE WHEN ${json("kind")}='user' THEN NULL ELSE '' END`, ts: json("ts") },
];

type Source = typeof sources[number];
const match = ({ table, scope, key }: Source, alias: string) =>
  `kind='${table}' AND scope=${scope ? alias+"."+scope : "''"} AND search_keys.key=CAST(${alias}.${key} AS TEXT)`;

// The key map and FTS can both be empty after import, or drift without
// changing size. Check the indexed projection against the source of truth.
function current(b: Board) {
  const installed = b.one("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name GLOB 'search_v3_*'")?.n;
  if (installed !== sources.length * 3) return false;
  const counts = b.one(`SELECT count(*) total,count(CASE
      WHEN kind='bubble' THEN 1 WHEN kind='local' AND scope IN (SELECT id FROM search_local) THEN 1 END) local,
    (SELECT count(*) FROM conversation_fts) fts_count FROM search_keys`)!;
  if (counts.total !== counts.fts_count) return false;
  let expected = counts.local;
  for (const spec of sources) {
    const { table, key, body, source, ref, session, agent, channel, sender, ts, replica } = spec;
    const row = b.one(`SELECT count(*) n, sum(CASE WHEN f.body IS NOT ${body} OR f.source IS NOT '${source}'
      OR f.source_id IS NOT ${ref ?? "s."+key} OR f.session IS NOT ${session ?? "NULL"}
      OR f.agent IS NOT ${agent ?? "NULL"} OR f.channel IS NOT ${channel ?? "NULL"}
      OR f.sender IS NOT ${sender ?? "NULL"} OR f.ts IS NOT ${ts} OR replica IS NOT ${replica ?? "NULL"}
      THEN 1 ELSE 0 END) stale
      FROM ${table} s LEFT JOIN search_keys ON ${match(spec,"s")}
      LEFT JOIN conversation_fts f ON f.rowid=doc WHERE length(${body})>0`)!;
    if (row.stale) return false;
    expected += row.n;
  }
  return expected === counts.total;
}

// Rebuild the search index without changing the source tables.
export function installSearch(b: Board) {
  installTriggers(b);
  // Revalidate both the source sessions and any orphaned derived entries.
  b.sql.exec(`INSERT OR IGNORE INTO search_pending
    SELECT session FROM items WHERE ${editable} UNION SELECT scope FROM search_keys WHERE kind='bubble'`);
  indexImportedMessages(b);
}

function installTriggers(b: Board) {
  const sql = b.sql;
  sql.exec(schema);
  if (!b.one("SELECT 1 FROM sqlite_master WHERE name='search_keys' AND sql LIKE '%replica TEXT%'")) {
    sql.exec("ALTER TABLE search_keys ADD COLUMN replica TEXT");
  } else if (current(b)) {
    // Reconcile file-backed items once on local engine attachment, too.
    sql.exec("UPDATE search_local SET stamp=NULL");
    return;
  }
  sql.exec("DELETE FROM conversation_fts; DELETE FROM search_keys; DELETE FROM search_local;");
  for (const spec of sources) {
    const { table, key, scope, body, source, ref, session, agent, channel, sender, ts, replica } = spec;
    const where = (alias: string) => `${alias}.${key}=NEW.${key}${scope ? " AND "+alias+"."+scope+"=NEW."+scope : ""}`;
    const remove = (alias: string) => `
      DELETE FROM conversation_fts WHERE rowid=(SELECT doc FROM search_keys WHERE ${match(spec,alias)});
      DELETE FROM search_keys WHERE ${match(spec,alias)};`;
    const insert = (one: boolean) => `
      INSERT INTO search_keys(kind,scope,key,replica)
        SELECT '${table}',${scope ? "s."+scope : "''"},s.${key},${replica ?? "NULL"} FROM ${table} s
        WHERE ${one ? where("s")+" AND " : ""}length(${body})>0;
      INSERT INTO conversation_fts(rowid,body,source,source_id,session,agent,channel,sender,ts)
        SELECT doc,${body},'${source}',${ref ?? "s."+key},${session ?? "NULL"},${agent ?? "NULL"},
          ${channel ?? "NULL"},${sender ?? "NULL"},${ts}
        FROM ${table} s CROSS JOIN search_keys ON ${match(spec,"s")}${one ? " WHERE "+where("s") : ""};`;
    sql.exec(insert(false));
    for (const op of ["insert", "update", "delete"]) {
      const name = `search_v3_${table}_${op}`;
      // A replacement can remove an earlier edit, even if the new item
      // isn't a tool. Queue each affected session once per batch.
      const enqueue = (alias: string) => table === "items"
        ? `INSERT INTO search_pending VALUES(${alias}.session) ON CONFLICT DO NOTHING;` : "";
      sql.exec(`DROP TRIGGER IF EXISTS search_v1_${table}_${op}; DROP TRIGGER IF EXISTS search_v2_${table}_${op}; DROP TRIGGER IF EXISTS ${name};
        CREATE TRIGGER ${name} AFTER ${op} ON ${table} BEGIN
        ${op === "insert" ? remove("NEW") : remove("OLD")}
        ${op === "delete" ? "" : insert(true)}
        ${op === "insert" ? "" : enqueue("OLD")}
        ${op === "delete" ? "" : enqueue("NEW")}
        END;`);
    }
  }
}

// Local files and imported sessions use the same visible text. A later
// successful text edit replaces just its bubble, never a sibling or a message
// with the same id in another conversation.
function reconcile(b: Board, id: string, kind: "bubble" | "local", items: Iterable<Row>,
    summary?: { title: string; updated: number }) {
  const exec = (q: string, ...args: unknown[]) => b.sql.exec(q, ...args);
  const old = new Map(b.all(`SELECT doc,key,body,ts,sender,replica,source,source_id,session,agent,channel
    FROM search_keys LEFT JOIN conversation_fts ON conversation_fts.rowid=doc
    WHERE kind=? AND scope=?`, kind, id).map(r => [r.key, r]));
  const put = (key: string, ref: string, body: string, ts: number | null, sender: string | null, replica: string | null = null) => {
    if (!body) return;
    const prev = old.get(key);
    old.delete(key);
    const source = key ? "transcript" : "title";
    if (prev && prev.body === body && prev.ts === ts && prev.sender === sender && prev.replica === replica &&
        prev.source === source && prev.source_id === ref && prev.session === id &&
        prev.agent == null && prev.channel == null) return;
    const doc = prev?.doc ?? b.one("INSERT INTO search_keys(kind,scope,key,replica) VALUES(?,?,?,?) RETURNING doc",
      kind, id, key, replica)!.doc;
    if (prev && prev.replica !== replica) exec("UPDATE search_keys SET replica=? WHERE doc=?", replica, doc);
    exec(`INSERT OR REPLACE INTO conversation_fts(rowid,body,source,source_id,session,sender,ts)
      VALUES(?,?,?,?,?,?,?)`, doc, body, source, ref, id, sender, ts);
  };
  if (summary) put("", id, summary.title, summary.updated, "");
  const edits = new Map<string,string>();
  const sends: { ref: string; msg: Row; ts: number | null }[] = [];
  let n = 0;
  for (const item of items) {
    const ref = String(item.id || ++n);
    const ts = Number(item.ts) || summary?.updated || null;
    if (item.kind !== "tool") {
      put(JSON.stringify([ref]), ref, messageText(item), ts, item.kind === "user" ? null : "");
      continue;
    }
    if (item.tool?.status !== "done" || !item.tool.msg) continue;
    const msg = item.tool.msg;
    if (item.tool.name === "user_message") sends.push({ ref, msg, ts });
    if (item.tool.name === "update_message" && typeof msg.text === "string") {
      const target = String(msg.message_id || msg.messageId || "").trim();
      if (target) edits.set(target, msg.text);
    }
  }
  for (const { ref, msg, ts } of sends) {
    const ids: string[] = Array.isArray(msg.ids) ? msg.ids.map(String).filter(Boolean) : [];
    const head = String(msg.head_id || msg.headId || ids[0] || "");
    if (!ids.length && head) ids.push(head);
    const bubbles: string[] = Array.isArray(msg.bubbles) ? msg.bubbles.map((v: unknown) => String(v || "").trim()).filter(Boolean) : [];
    for (const [i, target] of ids.entries()) {
      const text = edits.get(target);
      if (text !== undefined && (i === 0 || i < bubbles.length)) bubbles[i] = text;
    }
    if (head && !ids.includes(head) && bubbles.length) bubbles[0] = edits.get(head) ?? bubbles[0];
    bubbles.forEach((body, i) => put(JSON.stringify([ref, i]), ref, body, ts, "", ids[i] || null));
  }
  for (const { doc } of old.values()) {
    exec("DELETE FROM conversation_fts WHERE rowid=?", doc);
    exec("DELETE FROM search_keys WHERE doc=?", doc);
  }
}

function indexImportedMessages(b: Board) {
  for (const { session } of b.all("SELECT session FROM search_pending")) {
    const rows = b.all(`SELECT id,body FROM items WHERE session=? AND ${editable} ORDER BY ord,id`, session);
    reconcile(b, session, "bubble", rows.map(r => ({ ...JSON.parse(r.body), id: r.id })));
  }
  b.sql.exec("DELETE FROM search_pending");
}

// Local transcripts never enter the archive. A changed file can truncate or
// rewrite older items, so reconcile the affected session by stable item id.
export function syncSearch(b: Board, local?: LocalEngine) {
  const known = new Map(b.all("SELECT id,stamp FROM search_local").map(r => [r.id, r]));
  const changed: { id: string; s: Record<string, unknown>; stamp: string }[] = [];
  for (const [id, stamp] of local?.searchVersions() ?? []) {
    const old = known.get(id);
    known.delete(id);
    if (stamp === old?.stamp) continue;
    const s = local?.summary(id);
    if (s) changed.push({ id, s, stamp });
  }
  const pending = b.one("SELECT 1 FROM search_pending LIMIT 1");
  if (!changed.length && !known.size && !pending) return;
  const write = () => {
    if (pending) indexImportedMessages(b);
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
      reconcile(b, id, "local", local!.messages(id) ?? [], { title: String(s.title || id), updated });
    }
  };
  if (b.link.transaction) b.link.transaction(write);
  else write();
}
