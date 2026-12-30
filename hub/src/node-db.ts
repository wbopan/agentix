import { ALARM_TIMES } from "./board/schema";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

// Node 22 reads TEXT as a C string. Use byte reads for imported columns with
// embedded NULs, keeping the original SQLite storage class and the query's order.
export function textQuery(db: DatabaseSync, query: string, nul: Set<string>) {
  const statement = db.prepare(query);
  const columns = statement.columns();
  const plain = { statement, columns, binary: false };
  if (!nul.size || !/^\s*(SELECT|WITH)\b/i.test(query)) return plain;
  const convert = columns.map(c => nul.has(`${c.table}.${c.column}`));
  if (!convert.includes(true)) return plain;
  const names = columns.map((_, i) => "v" + i);
  const projection = columns.map((c, i) => {
    const v = names[i];
    const value = convert[i]
      ? `CASE WHEN typeof(${v})='text' AND instr(${v},char(0))>0 THEN CAST(${v} AS BLOB) ELSE ${v} END` : v;
    return value + ' AS "' + c.name.replaceAll('"', '""') + '"';
  });
  const wrapped = db.prepare(`WITH hub_read(${names.join(",")}) AS (${query.trim().replace(/;$/, "")})
    SELECT ${projection.join(",")} FROM hub_read`);
  return { statement: wrapped, columns, binary: true };
}

export function decodeText(row: Record<string, unknown>) {
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array) row[key] = Buffer.from(value).toString("utf8");
  }
}

/** `ctx.storage.sql` over node:sqlite, with the Durable Object's `exec(...).toArray()` shape. */
export function sqlOver(db: DatabaseSync) {
  const nul = new Set<string>();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='host_nul_columns'").get()) {
    for (const row of db.prepare("SELECT field FROM host_nul_columns").all()) nul.add(String(row.field));
  }
  return {
    transaction<T>(run: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* SQLite may have rolled back already. */ }
        throw error;
      }
    },
    exec(query: string, ...bindings: unknown[]) {
      if (!bindings.length && query.trim().replace(/;\s*$/, "").includes(";")) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const { statement, columns, binary } = textQuery(db, query, nul);
      // The Hub binds only what SQLite takes (strings, numbers, null); node:sqlite checks each value itself.
      const values = bindings as SQLInputValue[];
      const rows = columns.length ? statement.all(...values) : (statement.run(...values), []);
      if (binary) rows.forEach(decodeText);
      return { toArray: () => rows };
    },
  };
}

export function ensureAlarm(db: DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS host_alarm (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)");
}

export function restoreAlarm(db: DatabaseSync) {
  db.exec(`INSERT OR IGNORE INTO host_alarm(id, at)
    SELECT 1, min(at) FROM (${ALARM_TIMES}) HAVING min(at) IS NOT NULL`);
}
