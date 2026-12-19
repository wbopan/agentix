// Timings and failures from the runner and the engines, in one SQLite table kept 15 days
// (~/.local/share/agentix/telemetry.db, the same table the Python runner writes). Rows are buffered and written in
// batches. Bug reports read the recent ones from the flight recorder (env/log.ts).

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { log, now, remember } from "./env/log";

const KEEP_DAYS = 15;
const FLUSH_BATCH = 50;
const FLUSH_INTERVAL_MS = 5000;
const MAX_BUFFER = 5000;

type Row = [t: number, src: string, kind: string, session: string | null, ms: number | null, data: Record<string, unknown> | null];

export class Telemetry {
  private db: DatabaseSync | null = null;
  private buffer: Row[] = [];
  private lastFlush = Date.now();
  private lastPrune = 0;

  constructor(readonly path: string) {}

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path, { timeout: 5000 } as ConstructorParameters<typeof DatabaseSync>[1]);
    const av = db.prepare("pragma auto_vacuum").get() as { auto_vacuum: number } | undefined;
    if (av?.auto_vacuum !== 2) {
      db.exec("pragma auto_vacuum=INCREMENTAL");
      const av2 = db.prepare("pragma auto_vacuum").get() as { auto_vacuum: number } | undefined;
      if (av2?.auto_vacuum !== 2) {
        try { db.exec("vacuum"); } catch (e) { log("telemetry vacuum failed", e); }
      }
    }
    db.exec("pragma journal_mode=wal");
    db.exec("create table if not exists events (id integer primary key, t real not null, src text not null, kind text not null, session text, ms real, data text)");
    db.exec("create index if not exists events_t on events(t)");
    db.exec("create index if not exists events_kind on events(kind, t)");
    this.db = db;
    return db;
  }

  flush(): void {
    if (!this.buffer.length) { this.lastFlush = Date.now(); return; }
    const rows = this.buffer;
    this.buffer = [];
    let db: DatabaseSync | null = null;
    try {
      db = this.open();
      db.exec("begin");
      const ins = db.prepare("insert into events (t, src, kind, session, ms, data) values (?, ?, ?, ?, ?, ?)");
      for (const [t, src, kind, session, ms, data] of rows) {
        ins.run(t, src, kind, session, ms, data && Object.keys(data).length ? JSON.stringify(data) : null);
      }
      db.exec("commit");
      this.lastFlush = Date.now();
      if (now() - this.lastPrune > 3600) {
        this.lastPrune = now();
        const r = db.prepare("delete from events where t < ?").run(now() - KEEP_DAYS * 86400);
        if (r.changes) db.exec("pragma incremental_vacuum(200)");
      }
    } catch (e) {
      if (db?.isTransaction) { try { db.exec("rollback"); } catch { /* already rolled back */ } }
      this.buffer = [...rows, ...this.buffer].slice(-MAX_BUFFER);
      log("telemetry write failed", e);
    }
  }

  record(kind: string, opts: { session?: string | null; ms?: number | null; src?: string } & Record<string, unknown> = {}): void {
    const { session = null, ms = null, src = "runner", ...data } = opts;
    const rounded = ms == null ? null : Math.round(ms * 10) / 10;
    remember(kind, { ...data, src, session, ms: rounded });
    this.buffer.push([now(), src, kind, session, rounded, data]);
    if (this.buffer.length > MAX_BUFFER) this.buffer.splice(0, this.buffer.length - MAX_BUFFER);
    if (this.buffer.length >= FLUSH_BATCH || Date.now() - this.lastFlush >= FLUSH_INTERVAL_MS) this.flush();
  }

  query(since: number, until: number, limit = 3000): Array<Record<string, unknown>> {
    this.flush();
    try {
      const db = this.open();
      const rows = db
        .prepare("select t, src, kind, session, ms, data from events where t >= ? and t <= ? order by t desc limit ?")
        .all(since, until, limit) as Array<{
          t: number;
          src: string;
          kind: string;
          session: string | null;
          ms: number | null;
          data: string | null;
        }>;
      return rows.map((r) => {
        const extra = r.data ? (() => { try { return JSON.parse(r.data); } catch { return {}; } })() : {};
        return {
          t: r.t,
          src: r.src,
          kind: r.kind,
          ...(r.session ? { session: r.session } : {}),
          ...(r.ms != null ? { ms: r.ms } : {}),
          ...(extra && typeof extra === "object" ? extra : {}),
        };
      });
    } catch (e) {
      log("telemetry query failed", e);
      return [];
    }
  }

  close(): void {
    this.flush();
    try { this.db?.close(); } catch { /* closing anyway */ }
    this.db = null;
  }
}
