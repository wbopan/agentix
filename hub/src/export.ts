import { bearerOf, matchesKey } from "./web";

export const PAUSED = "agentix:export-only";

export const tables = [
  "agents", "user_messages", "app_state", "posts", "post_citations", "mentions", "subscriptions", "steps", "inbox", "seen",
  "later", "retired", "machines", "issues", "client_sends", "push_devices", "push_unread", "push_jwt", "artifact_approvals",
  "shared", "configs", "config_status", "config_history", "telemetry", "mcp_sessions", "hub_cursors", "hub_meta",
  "hub_events", "sessions", "items", "mirror_versions", "mirror_versioned_writers", "mirror_legacy_reset",
  "mirror_uploads", "mirror_stage", "ci_watches", "ci_receipts",
  "decisions", "decision_projections", "routines", "webhooks", "webhook_receipts",
];

// Older boards can retain the offline machine metadata and two planning tables.
// Preserve their contents without creating them on boards that never used them.
export const legacyTables = new Map([
  ["meta", "CREATE TABLE meta (machine TEXT PRIMARY KEY, body TEXT NOT NULL)"],
  ["plans", "CREATE TABLE plans (lead TEXT PRIMARY KEY, body TEXT NOT NULL)"],
  ["progress", "CREATE TABLE progress (agent TEXT PRIMARY KEY, body TEXT NOT NULL)"],
]);
const supported = (name: string) => tables.includes(name) || legacyTables.has(name);

export interface Manifest {
  revision: string;
  counts: Record<string, number>;
  sequences: { name: string; seq: number }[];
}

export interface Page {
  columns: string[];
  rows: (string | number | null)[][];
  next: string | null;
}

const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

// total_changes includes updates that would be invisible to row counts. A different DO instance
// means a different SQLite connection, so fail closed on eviction as well as on writes.
export function exportPage(request: Request, key: string | undefined, sql: SqlStorage, instance: string): Response {
  if (!key || !matchesKey(bearerOf(request), [key])) return reply({ error: "unauthorized" }, 401);
  if (request.method !== "GET") return reply({ error: "GET required" }, 405);
  const params = new URL(request.url).searchParams;
  const table = params.get("table");
  const revision = instance + ":" + sql.exec("SELECT total_changes() AS n").one().n;
  if (!table) {
    const counts: Record<string, number> = {};
    for (const { name } of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")) {
      if (name.startsWith("_cf_") || name.startsWith("sqlite_")) continue;
      if (name === "search_keys" || name === "search_local" || name === "search_pending") continue;
      // FTS5 is derived from the exported source rows. Its shadow tables contain binary pages.
      if (/^conversation_fts(?:_(?:data|idx|content|docsize|config))?$/.test(name)) continue;
      if (!supported(name)) return reply({ error: "unrecognized table", name }, 409);
      counts[name] = Number(sql.exec(`SELECT count(*) AS n FROM "${name}"`).one().n);
    }
    const sequences = sql.exec<{ name: string; seq: number }>("SELECT name,seq FROM sqlite_sequence ORDER BY name").toArray();
    return reply({ revision, counts, sequences } satisfies Manifest);
  }
  if (params.has("revision") && params.get("revision") !== revision) return reply({ error: "source changed" }, 409);
  const limit = Number(params.get("limit") ?? 1000);
  if (!supported(table) || !Number.isInteger(limit) || limit < 1 || limit > 1000) return reply({ error: "invalid page" }, 400);
  const ddl = sql.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", table).toArray()[0];
  if (!ddl) return reply({ error: "table not initialized" }, 404);
  const rowid = !/WITHOUT\s+ROWID/i.test(String(ddl.sql));
  const keys = rowid ? ["rowid"] : sql.exec(`PRAGMA table_info("${table}")`).toArray()
    .filter(r => r.pk).sort((a, b) => Number(a.pk) - Number(b.pk)).map(r => String(r.name));
  const after = params.get("after");
  let values: (string | number)[] = [];
  if (after !== null) {
    try { values = rowid ? [JSON.parse(after)] : JSON.parse(after); }
    catch { return reply({ error: "invalid cursor" }, 400); }
    if (!Array.isArray(values) || values.length !== keys.length || values.some(v => typeof v !== "string" && !Number.isSafeInteger(v))
      || (rowid && !Number.isSafeInteger(values[0]))) return reply({ error: "invalid cursor" }, 400);
  }
  const order = keys.map(k => `"${k}"`).join(",");
  const where = values.length ? `WHERE (${order}) > (${keys.map(() => "?").join(",")})` : "";
  const result = sql.exec(`SELECT ${rowid ? "rowid AS __rid," : ""} * FROM "${table}" ${where} ORDER BY ${order} LIMIT ?`, ...values, limit);
  const columns = result.columnNames;
  const rows = [];
  let size = 0;
  for (const row of result.raw()) {
    if (row.some(v => v instanceof ArrayBuffer || (typeof v === "number"
      && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)))))) {
      return reply({ error: "unsupported value" }, 422);
    }
    rows.push(row);
    for (const [i, value] of row.entries()) {
      if (typeof value !== "string") continue;
      size += value.length;
      // The Worker may decode invalid UTF-8 with replacement. Distinguish that
      // from a real replacement character by checking the original SQLite bytes.
      if (value.includes("\ufffd")) {
        const column = columns[i].replaceAll('"', '""');
        const key = rowid ? [row[0]] : keys.map(k => row[columns.indexOf(k)]);
        const match = sql.exec(`SELECT 1 FROM "${table}" WHERE (${order}) = (${keys.map(() => "?").join(",")})
          AND CAST("${column}" AS BLOB) = CAST(? AS BLOB)`, ...key, value);
        if (!match.toArray().length) return reply({ error: "invalid text" }, 422);
      }
    }
    if (size >= 2_000_000) break;
  }
  const last = rows.at(-1);
  const next = last && (rows.length === limit || size >= 2_000_000)
    ? JSON.stringify(rowid ? last[0] : keys.map(k => last[columns.indexOf(k)])) : null;
  return reply({ columns, rows, next });
}
