// The app's telemetry (timings and failures it batches to `POST /v1/telemetry`), kept here rather than on whichever
// machine was the main one, so every device's events land in one place whatever machines are up (2026-12-03,
// nomain-telemetry). The runners keep their own events (`runner`, `agy` sources) in their telemetry.db; the read
// endpoints add those, each row named with its machine. About 3500 app events a day; 15 days are kept.

import type { Row, Sql } from "./board";

const KEEP_DAYS = 15;

export type Event = Record<string, unknown> & { t: number; src: string; kind: string };
type Query = { get(name: string): string | null };

export class Telemetry {
  private pruned = 0;

  constructor(private sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS telemetry (id INTEGER PRIMARY KEY, t REAL NOT NULL, src TEXT NOT NULL, kind TEXT NOT NULL, session TEXT, ms REAL, data TEXT)");
    sql.exec("CREATE INDEX IF NOT EXISTS telemetry_t ON telemetry (t)");
  }

  /** A batch from the app, as the runner took it: {device, build, events: [{t, kind, session?, ms?, src?, ...}]}. */
  add(body: Row | null | undefined, now = Date.now() / 1000): number {
    const device = String(body?.device || "app").slice(0, 20);
    const build = body?.build;
    let stored = 0;
    for (const raw of (Array.isArray(body?.events) ? body.events : []).slice(0, 2000)) {
      if (!raw || typeof raw !== "object" || !raw.kind) continue;
      const { t, kind, session, ms, src, ...rest } = raw;
      if (build) rest.build = build;
      const time = Number.isFinite(Number(t)) && t !== null && t !== "" ? Number(t) : now;
      const millis = ms === null || ms === undefined || !Number.isFinite(Number(ms)) ? null : Math.round(Number(ms) * 10) / 10;
      this.sql.exec("INSERT INTO telemetry (t, src, kind, session, ms, data) VALUES (?, ?, ?, ?, ?, ?)",
        time, `${device}/${String(src ?? "app").slice(0, 10)}`, String(kind).slice(0, 40),
        typeof session === "string" ? session : null, millis, Object.keys(rest).length ? JSON.stringify(rest) : null);
      stored++;
    }
    if (now - this.pruned > 3600) {
      this.pruned = now;
      this.sql.exec("DELETE FROM telemetry WHERE t < ?", now - KEEP_DAYS * 86400);
    }
    return stored;
  }

  /** Stored events, newest first, with the runner's filters: kind, session, src (a prefix), since, until, limit. */
  query(q: Query, now = Date.now() / 1000): Event[] {
    const where = ["t >= ?"];
    const args: unknown[] = [Number(q.get("since")) || now - 86400];
    if (q.get("until")) { where.push("t < ?"); args.push(Number(q.get("until"))); }
    for (const col of ["kind", "session"]) if (q.get(col)) { where.push(`${col} = ?`); args.push(q.get(col)); }
    if (q.get("src")) { where.push("src LIKE ?"); args.push(`${q.get("src")}%`); }
    const rows = this.sql.exec(`SELECT t, src, kind, session, ms, data FROM telemetry WHERE ${where.join(" AND ")} ORDER BY t DESC LIMIT ?`,
      ...args, limitOf(q)).toArray() as Row[];
    return rows.map((r) => ({ t: Number(r.t), src: String(r.src), kind: String(r.kind), session: r.session ?? null, ms: r.ms ?? null, ...JSON.parse(String(r.data ?? "{}")) }));
  }

  /** Per device and kind over the last hours: count, and the median, p95 and max of ms (the runner's summary). */
  summary(hours: number, now = Date.now() / 1000): SummaryRow[] {
    const rows = this.sql.exec("SELECT src, kind, ms FROM telemetry WHERE t >= ?", now - hours * 3600).toArray() as Row[];
    return summarize(rows.map((r) => ({ src: String(r.src), kind: String(r.kind), ms: r.ms === null ? null : Number(r.ms) })));
  }
}

export type SummaryRow = { src: string; kind: string; count: number; p50?: number; p95?: number; max?: number; machine?: string };

export function limitOf(q: Query): number {
  return Math.min(Number(q.get("limit")) || 500, 5000);
}

function summarize(rows: { src: string; kind: string; ms: number | null }[]): SummaryRow[] {
  const groups = new Map<string, { src: string; kind: string; count: number; values: number[] }>();
  for (const { src, kind, ms } of rows) {
    const device = src.split("/")[0];
    const key = `${device}\n${kind}`;
    const g = groups.get(key) ?? { src: device, kind, count: 0, values: [] };
    g.count++;
    if (ms !== null) g.values.push(ms);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.src.localeCompare(b.src) || a.kind.localeCompare(b.kind)).map(({ src, kind, count, values }) => {
    const row: SummaryRow = { src, kind, count };
    if (values.length) {
      values.sort((a, b) => a - b);
      row.p50 = values[Math.floor(values.length / 2)];
      row.p95 = values[Math.min(values.length - 1, Math.floor(values.length * 0.95))];
      row.max = values[values.length - 1];
    }
    return row;
  });
}

/** The events here and each machine's own (its runner and agy; app events it stored before 2026-12-03 too), newest
 *  first, cut to the limit. A machine's rows carry `machine`. */
export function mergeEvents(here: Event[], machines: [string, Event[]][], limit: number): Event[] {
  const all = [...here];
  for (const [machine, events] of machines) for (const e of events) all.push({ ...e, machine });
  return all.sort((a, b) => b.t - a.t).slice(0, limit);
}

/** The app's rows from here, each machine's runner and agy rows from its own summary. A runner's summary names an
 *  app row by its device ("mac"), its own by "runner" or "agy"; the app's rows it still has from before are left out,
 *  as their numbers cannot be put together with these. */
export function mergeSummaries(here: SummaryRow[], machines: [string, SummaryRow[]][]): SummaryRow[] {
  const out = [...here];
  for (const [machine, rows] of machines) for (const r of rows) if (r.src === "runner" || r.src === "agy") out.push({ ...r, machine });
  return out;
}
