// Copy a stopped board into a new database. Never execute SQL supplied by the server.
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { legacyTables, tables, type Manifest, type Page } from "./export";
import { decodeText, ensureAlarm, restoreAlarm, sqlOver, textQuery } from "./node-db";
import { SCHEMA, migrate } from "./board/schema";
import { Artifacts } from "./artifacts";
import { Configs } from "./configs";
import { EventLog } from "./events";
import { ensureMcpSessions } from "./hub/mcp";
import { Mirror } from "./mirror";
import { Pusher } from "./push";
import { Shared } from "./shared";
import { Telemetry } from "./telemetry";

function schema(db: DatabaseSync) {
  const sql = sqlOver(db);
  db.exec(SCHEMA);
  migrate(sql);
  ensureMcpSessions(sql);
  new Artifacts(sql);
  new Configs(sql);
  new EventLog(sql);
  new Mirror(sql);
  new Pusher(sql, undefined, () => {});
  new Shared(sql);
  new Telemetry(sql);
  ensureAlarm(db);
}

function restoreSequences(db: DatabaseSync, sequences: Manifest["sequences"]) {
  const watermarks = new Map(sequences.map(({ name, seq }) => [name, seq]));
  if (watermarks.size !== sequences.length) throw new Error("Duplicate sequence");
  for (const row of db.prepare("SELECT name,seq FROM sqlite_sequence").all()) {
    if ((watermarks.get(String(row.name)) ?? 0) < Number(row.seq)) {
      throw new Error(`Sequence behind imported rows in ${row.name}`);
    }
  }
  const counters = new Set(db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND upper(sql) LIKE '%AUTOINCREMENT%'",
  ).all().map(row => row.name));
  db.exec("DELETE FROM sqlite_sequence");
  for (const { name, seq } of sequences) {
    if (!counters.has(name) || !Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid sequence");
    db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)").run(name, seq);
  }
  const restored = db.prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name").all();
  if (restored.length !== sequences.length || restored.some(r => watermarks.get(String(r.name)) !== r.seq)) {
    throw new Error("Sequence mismatch");
  }
}

async function copy(db: DatabaseSync, origin: URL, key: string) {
  async function read<T>(params: Record<string, string> = {}): Promise<T> {
    const url = new URL("/api/admin/export", origin);
    url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, { headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Export ${params.table ?? "manifest"}: HTTP ${response.status}`);
    return await response.json() as T;
  }

  const manifest = await read<Manifest>();
  const { revision, counts, sequences } = manifest;
  if (!revision || !("agents" in counts && "posts" in counts && "later" in counts)) throw new Error("Incomplete manifest");
  db.exec("BEGIN IMMEDIATE");
  try {
    schema(db);
    const nul = new Set<string>();
    for (const [table, expected] of Object.entries(counts)) {
      const legacy = legacyTables.get(table);
      if (legacy) db.exec(legacy);
      else if (!tables.includes(table)) throw new Error("Unsupported source table");
      const info = db.prepare(`PRAGMA table_info("${table}")`).all();
      const local = info.map(r => String(r.name));
      const source = createHash("sha256");
      let fields: string[] | undefined;
      let after: string | null = null;
      let copied = 0;
      do {
        const page: Page = await read<Page>({ table, revision, limit: "1000", ...(after === null ? {} : { after }) });
        fields ??= page.columns;
        if (!fields.length || new Set(fields).size !== fields.length || JSON.stringify(fields) !== JSON.stringify(page.columns)) {
          throw new Error(`Inconsistent columns in ${table}`);
        }
        if (legacy && (page.columns.length !== local.length + 1 || !page.columns.includes("__rid")
          || local.some(name => !page.columns.includes(String(name))))) throw new Error(`Incompatible columns in ${table}`);
        const columns = page.columns.map(name => {
          if (name === "__rid") return "rowid";
          if (!local.includes(name)) throw new Error(`Incompatible columns in ${table}`);
          return `"${name}"`;
        });
        const insert = db.prepare(`INSERT INTO "${table}" (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
        for (const row of page.rows) {
          if (row.length !== fields.length) throw new Error(`Invalid row in ${table}`);
          for (const [i, value] of row.entries()) {
            if (typeof value === "string" && value.includes("\0")) nul.add(`${table}.${fields[i]}`);
          }
          source.update(JSON.stringify(row) + "\n");
          insert.run(...row);
        }
        copied += page.rows.length;
        if (copied > expected || (page.next !== null && (!page.rows.length || page.next === after))) throw new Error(`Invalid page in ${table}`);
        after = page.next;
      } while (after !== null);
      const actual = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()!.n;
      if (actual !== expected) throw new Error(`${table}: expected ${expected}, got ${actual}`);
      // Replay the export's indexed order and original column projection. Newer
      // schema defaults aren't source data. Stream the rows even for large histories.
      const order = fields.includes("__rid") ? ["rowid"] : info.filter(r => r.pk)
        .sort((a, b) => Number(a.pk) - Number(b.pk)).map(r => `"${r.name}"`);
      if (!order.length) throw new Error(`Missing ordering key in ${table}`);
      const projection = fields.map(name => name === "__rid" ? "rowid AS __rid" : `"${name}"`);
      const select = `SELECT ${projection.join(",")} FROM "${table}" ORDER BY ${order.join(",")}`;
      const { statement, binary } = textQuery(db, select, nul);
      const target = createHash("sha256");
      for (const row of statement.iterate()) {
        if (binary) decodeText(row);
        target.update(JSON.stringify(fields.map(name => row[name])) + "\n");
      }
      if (!source.digest().equals(target.digest())) throw new Error(`Content mismatch in ${table}`);
      console.log(`${table}: ${actual}/${expected}`);
    }
    if (nul.size) {
      db.exec("CREATE TABLE host_nul_columns(field TEXT PRIMARY KEY)");
      for (const field of nul) db.prepare("INSERT INTO host_nul_columns VALUES(?)").run(field);
    }
    restoreSequences(db, sequences);
    restoreAlarm(db);
    const integrity = db.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("Imported database failed integrity checks");
    }
    if (JSON.stringify(await read<Manifest>()) !== JSON.stringify(manifest)) throw new Error("Source changed during export");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

async function main() {
  const [, , source, data] = process.argv;
  const key = process.env.HUB_KEY;
  if (!source || !data || !key) throw new Error("Set HUB_KEY and run import-hub.cjs <source-origin> <data>");
  const origin = new URL(source);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname))) {
    throw new Error("HTTPS required outside loopback");
  }
  process.umask(0o077);
  mkdirSync(data, { recursive: true });
  const target = join(data, "hub.db");
  if (existsSync(target)) throw new Error("Refusing to replace hub.db");
  const staging = mkdtempSync(join(data, ".import-"));
  const file = join(staging, "hub.db");
  try {
    const db = new DatabaseSync(file);
    try { await copy(db, origin, key); } finally { db.close(); }
    linkSync(file, target); // Atomic publication, fails even if another host just created the DB.
    console.log("Import verified and committed");
  } finally {
    rmSync(staging, { recursive: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
