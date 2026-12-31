import { extractSnippet, searchTerms } from "../mirror";
import { person } from "../text";
import { refuse, type Row } from "./base";
import type { Board } from "./board";

function seconds(value: unknown): number {
  const n = typeof value === "number" || /^\d+$/.test(String(value)) ? Number(value) : Date.parse(String(value)) / 1000;
  return Number.isFinite(n) ? n : refuse("Expected an ISO date or Unix seconds");
}

const summaries = `
  SELECT id,title,preview,updated FROM search_local
  UNION ALL
  SELECT id, json_extract(summary,'$.title'), json_extract(summary,'$.preview'),
    coalesce(json_extract(summary,'$.updated'),sort) FROM sessions s
    WHERE json_valid(summary) AND NOT EXISTS (SELECT 1 FROM search_local WHERE id=s.id)`;

// Recent browse reads only conversation metadata. Include agents that have
// board history but no engine summary, e.g. external MCP clients.
const recent = `WITH history AS (${summaries}), results AS (
  SELECT h.id, coalesce(nullif(h.title,''),nullif(a.display_name,''),a.name,h.id) title,
    coalesce(nullif(h.preview,''),a.brief_title,'') snippet, h.updated ts,
    coalesce(a.name,r.agent) agent,a.channel FROM history h
    LEFT JOIN agents a ON a.session_id=h.id LEFT JOIN retired r ON r.session=h.id
  UNION ALL
  SELECT coalesce(a.session_id,a.name),coalesce(nullif(a.display_name,''),a.name),a.brief_title,
    max(a.created,a.last_idle_at,
      coalesce((SELECT ts FROM steps WHERE agent=a.name ORDER BY step DESC LIMIT 1),0),
      coalesce((SELECT updated_at FROM user_messages WHERE agent=a.name ORDER BY seq DESC LIMIT 1),0),
      coalesce((SELECT ts FROM posts WHERE sender=a.name ORDER BY seq DESC LIMIT 1),0))/1000.0,
    a.name,a.channel FROM agents a WHERE NOT EXISTS (SELECT 1 FROM history WHERE id=a.session_id)
) SELECT * FROM results`;

export function search(b: Board, args: Row, caller?: Row) {
  b.link.syncSearch?.();
  const browse = args.mode === "recent" || args.recent === true;
  if (args.mode && !["recent","search"].includes(args.mode)) refuse("Unknown search mode");
  const terms = searchTerms(args.query ?? args.q ?? "");
  const limit = Math.min(50, Math.max(1, Math.floor(Number(args.limit) || 20)));
  const filters: string[] = [];
  const values: unknown[] = [];
  const filter = (expr: string, value: unknown) => { filters.push(expr); values.push(value); };
  if (args.agent) filter("agent=?", String(args.agent).replace(/^@/, ""));
  if (args.channel) filter("channel=?", args.channel);
  if (args.after != null) filter("ts>=?", seconds(args.after));
  if (args.before != null) filter("ts<?", seconds(args.before));
  if (caller && args.include_current !== true && args.include_current !== "true") {
    filter("coalesce(agent,'')<>?", caller.name);
    if (caller.session_id) filter("id<>?", caller.session_id);
  }
  const where = () => filters.length ? " WHERE "+filters.join(" AND ") : "";
  if (browse) {
    if (terms.length || args.sender || args.source) refuse("Recent mode accepts agent, channel and time filters only");
    return b.all(recent+where()+" ORDER BY ts DESC,id LIMIT ?", ...values, limit)
      .map(r => ({ ...r, summary: extractSnippet(String(r.snippet), []), snippet: extractSnippet(String(r.snippet), []), updated: r.ts }));
  }
  if (!terms.length) return caller ? refuse("Provide a query or use mode=recent") : [];
  if (terms.some(t => t.includes("\0") || t.length > 1024)) refuse("Invalid search term");
  if (args.sender) filter("sender=?", String(args.sender).replace(/^@/, ""));
  if (args.source) {
    if (args.source === "body") filters.push("source NOT IN ('title','step') AND navigable");
    else if (args.source === "chat") filters.push("source<>'step' AND navigable");
    else filter("source=?", args.source);
  }
  const long = terms.filter(t => [...t].length >= 3);
  const short = terms.filter(t => [...t].length < 3);
  const predicates = short.map(() => "instr(lower(f.body),?)>0");
  const bindings: unknown[] = [...short];
  if (long.length) {
    predicates.unshift("conversation_fts MATCH ?");
    bindings.unshift(long.map(t => '"'+t.replaceAll('"','""')+'"').join(" AND "));
  }
  // Keep payloads out of the window sort. Rejoin only the winning rows.
  const order = "(source='title') DESC, score, ts DESC, doc DESC";
  const partition = caller ? "doc" : "id";
  const rows = b.all(`WITH candidates AS (
    SELECT k.doc, f.source, f.source_id, f.channel, f.sender,
      coalesce(f.ts,l.updated,s.sort,0) ts, ${long.length ? "f.rank" : "0"} score,
      f.session, coalesce(f.agent,a.name,r.agent,CASE WHEN f.source='post' THEN
        CASE WHEN f.sender=? THEN (SELECT name FROM mentions WHERE seq=CAST(k.key AS INTEGER) ORDER BY name LIMIT 1)
        ELSE f.sender END END) owner
    FROM conversation_fts f CROSS JOIN search_keys k ON f.rowid=k.doc
      LEFT JOIN search_local l ON l.id=f.session LEFT JOIN sessions s ON s.id=f.session
      LEFT JOIN agents a ON a.session_id=f.session LEFT JOIN retired r ON r.session=f.session
    WHERE ${predicates.join(" AND ")} AND (l.id IS NULL OR k.kind='local')
  ), results AS (
    SELECT doc,source,source_id,score,ts,owner agent,coalesce(c.channel,a.channel) channel,
      CASE WHEN c.source='title' THEN NULL WHEN c.sender IS NULL THEN ? ELSE coalesce(nullif(c.sender,''),owner,c.session) END sender,
      coalesce(c.session,a.session_id,owner,c.source_id) id,coalesce(c.session,a.session_id) IS NOT NULL navigable
    FROM candidates c LEFT JOIN agents a ON a.name=c.owner
  ), ranked AS (
    SELECT *,row_number() OVER(PARTITION BY ${partition} ORDER BY ${order}) AS pos FROM results${where()}
  ) SELECT * FROM ranked WHERE pos=1 ORDER BY ${order} LIMIT ?`,
    person.id, ...bindings, person.id, ...values, limit);
  return rows.map(({ doc,id,agent,channel,sender,source,source_id,ts }) => {
    const row = b.one(`SELECT f.body,l.title,l.preview,s.summary,a.display_name,a.brief_title
      FROM conversation_fts f LEFT JOIN search_local l ON l.id=? LEFT JOIN sessions s ON s.id=?
      LEFT JOIN agents a ON a.name=? WHERE f.rowid=?`, id,id,agent,doc)!;
    let summary: Row = {};
    if (!row.title && row.summary) {
      try { summary = JSON.parse(row.summary) || {}; } catch { /* malformed import */ }
    }
    const title = row.title || summary.title || row.display_name || agent || id;
    const text = source === "title" ? row.preview || summary.preview || row.brief_title || "" : row.body;
    return { id, title, snippet: extractSnippet(String(text), terms), ts, agent, channel, sender, source, source_id };
  });
}
