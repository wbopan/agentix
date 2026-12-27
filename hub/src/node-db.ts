import type { DatabaseSync, SQLInputValue } from "node:sqlite";

/** `ctx.storage.sql` over node:sqlite, with the Durable Object's `exec(...).toArray()` shape. */
export function sqlOver(db: DatabaseSync) {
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
      const statement = db.prepare(query);
      // The Hub binds only what SQLite takes (strings, numbers, null); node:sqlite checks each value itself.
      const values = bindings as SQLInputValue[];
      const rows = statement.columns().length ? statement.all(...values) : (statement.run(...values), []);
      return { toArray: () => rows };
    },
  };
}

export function ensureAlarm(db: DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS host_alarm (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)");
}

export function restoreAlarm(db: DatabaseSync) {
  db.exec(`INSERT OR IGNORE INTO host_alarm(id, at)
    SELECT 1, min(at) FROM (SELECT at FROM later UNION ALL SELECT expires FROM ci_watches
      UNION ALL SELECT min(expires) FROM ci_receipts UNION ALL SELECT retry_at FROM agents WHERE retry_at > 0
      UNION ALL SELECT holding_due FROM agents WHERE holding_due > 0) HAVING min(at) IS NOT NULL`);
}
