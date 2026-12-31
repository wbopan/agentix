import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Row, Sql } from "../src/board";

// Reproduce rows from a restored database without adding a write API to the Hub.
export function seedItems(sql: Sql, session: string, items: Row[]) {
  for (const item of items) {
    sql.exec("INSERT INTO items(session,id,ord,body) VALUES(?,?,?,?)",
      session, String(item.id), Number(item.ord) || 0, JSON.stringify(item));
  }
}

export function seedHistory(sql: Sql, row: {
  id: string; machine: string; summary: Row; detail: Row; items: Row[];
  archived?: boolean; worker?: boolean; stamp?: string;
}) {
  sql.exec(`INSERT INTO sessions(id,machine,summary,detail,archived,worker,sort,stamp,item_count,item_count_version)
    VALUES(?,?,?,?,?,?,?,?,?,1)`, row.id, row.machine, JSON.stringify(row.summary), JSON.stringify(row.detail),
    Number(!!row.archived), Number(!!row.worker), Number(row.summary.sort_at ?? row.summary.updated) || 0,
    row.stamp ?? "restored", row.items.length);
  seedItems(sql, row.id, row.items);
}

export function seedObject(directory: string, key: string, data: string | Buffer, metadata: object = {}) {
  const db = new DatabaseSync(join(directory, "objects.db"));
  try {
    db.prepare("INSERT INTO objects(key,uploaded,metadata,body) VALUES(?,?,?,coalesce(?,zeroblob(0)))")
      .run(key, Date.now(), JSON.stringify(metadata), Buffer.from(data));
  } finally { db.close(); }
}
