// Copy a stopped board into a new database. Never execute SQL supplied by the server.
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { legacyTables, tables, type Manifest, type Page } from "./export";
import { ensureAlarm, restoreAlarm, sqlOver } from "./node-db";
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
    for (const [table, expected] of Object.entries(counts)) {
      const legacy = legacyTables.get(table);
      if (legacy) db.exec(legacy);
      else if (!tables.includes(table)) throw new Error("Unsupported source table");
      const local = db.prepare(`PRAGMA table_info("${table}")`).all().map(r => r.name);
      let after: string | null = null;
      let copied = 0;
      do {
        const page: Page = await read<Page>({ table, revision, limit: "1000", ...(after === null ? {} : { after }) });
        if (legacy && (page.columns.length !== local.length + 1 || !page.columns.includes("__rid")
          || local.some(name => !page.columns.includes(String(name))))) throw new Error(`Incompatible columns in ${table}`);
        const columns = page.columns.map(name => {
          if (name === "__rid") return "rowid";
          if (!local.includes(name)) throw new Error(`Incompatible columns in ${table}`);
          return `"${name}"`;
        });
        const insert = db.prepare(`INSERT INTO "${table}" (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
        for (const row of page.rows) insert.run(...row);
        copied += page.rows.length;
        if (copied > expected || (page.next !== null && (!page.rows.length || page.next === after))) throw new Error(`Invalid page in ${table}`);
        after = page.next;
      } while (after !== null);
      const actual = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()!.n;
      if (actual !== expected) throw new Error(`${table}: expected ${expected}, got ${actual}`);
      console.log(`${table}: ${actual}/${expected}`);
    }
    db.exec("DELETE FROM sqlite_sequence");
    for (const { name, seq } of sequences) {
      if (!tables.includes(name) || !Number.isSafeInteger(seq)) throw new Error("Invalid sequence");
      db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)").run(name, seq);
    }
    restoreAlarm(db);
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
