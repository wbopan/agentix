// The app's stream of changes, numbered here for every machine (2026-12-03, mac-free).
//
// Each runner numbers its own changes; the app follows one numbering and resumes from it after a drop. Until now that
// was the main machine's, so another machine's changes carried no number and a resumed stream could not bring back
// what the app missed from it. Now the Hub follows every runner's stream itself, from where it last stopped on that
// runner (the runner keeps its last 4000 changes), and gives each change a number of its own, kept here for the app
// to resume from. Numbers start at 1e12, above anything a runner numbers, so that an app still holding a runner's
// number reloads once and a detail's number (rewritten here too) stays comparable with the stream's.

import type { Row, Sql } from "./board";

const FIRST = 1e12;
/** How many numbered changes are kept in hub_events (also used by `number()` to map runner snapshots). */
const KEEP = 20_000;
/** Maximum missed events replayed on SSE resume; larger gaps or an intervening reset send one reset at head. */
export const MAX_REPLAY = 300;

function isResetBody(body: string): boolean {
  if (!body.includes('"type":"reset"')) return false;
  try {
    return JSON.parse(body)?.type === "reset";
  } catch {
    return false;
  }
}

export interface Cursor { boot: string; seq: number }

export class EventLog {
  /** Bytes of a runner's stream that end mid-change, until the rest comes. */
  private partial = new Map<string, string>();

  constructor(private sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS hub_events (g INTEGER PRIMARY KEY, machine TEXT NOT NULL, rseq INTEGER, body TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0)");
    sql.exec("CREATE TABLE IF NOT EXISTS hub_cursors (machine TEXT PRIMARY KEY, boot TEXT NOT NULL, seq INTEGER NOT NULL, epoch INTEGER NOT NULL DEFAULT 0)");
    sql.exec("CREATE TABLE IF NOT EXISTS hub_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (const stmt of [
      "ALTER TABLE hub_events ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE hub_cursors ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0",
    ]) {
      try { sql.exec(stmt); } catch (e) { if (!/duplicate column/i.test(String(e))) throw e; }
    }
    sql.exec("CREATE INDEX IF NOT EXISTS hub_events_machine_epoch_rseq ON hub_events (machine, epoch, rseq, g)");
  }

  /** This log's identity: an app holding another boot (a runner's, from before) starts over. */
  boot(): string {
    const row = this.sql.exec("SELECT value FROM hub_meta WHERE key = 'boot'").toArray()[0] as Row | undefined;
    if (row) return String(row.value);
    const boot = `hub-${crypto.randomUUID().slice(0, 8)}`;
    this.sql.exec("INSERT INTO hub_meta (key, value) VALUES ('boot', ?)", boot);
    return boot;
  }

  /** The number of the latest change. */
  head(): number {
    const row = this.sql.exec("SELECT max(g) AS g FROM hub_events").toArray()[0] as Row | undefined;
    return row?.g == null ? FIRST - 1 : Number(row.g);
  }

  private oldest(): number {
    const row = this.sql.exec("SELECT min(g) AS g FROM hub_events").toArray()[0] as Row | undefined;
    return row?.g == null ? FIRST : Number(row.g);
  }

  /** Read-only snapshots can outlive both the outage and this Hub instance. Coalesce them per owner. */
  noteOfflineRead(machine: string): void {
    this.sql.exec("INSERT OR IGNORE INTO hub_meta (key, value) VALUES (?, '1')", "offline:" + machine);
  }

  takeOfflineReads(machine: string): boolean {
    return this.sql.exec("DELETE FROM hub_meta WHERE key = ? RETURNING key", "offline:" + machine).toArray().length > 0;
  }

  /** Where this log stopped on a machine's own stream, or null when it never followed it. */
  cursor(machine: string): Cursor | null {
    const row = this.cursorRow(machine);
    return row ? { boot: row.boot, seq: row.seq } : null;
  }

  private cursorRow(machine: string): { boot: string; seq: number; epoch: number } | null {
    const row = this.sql.exec("SELECT boot, seq, epoch FROM hub_cursors WHERE machine = ?", machine).toArray()[0] as Row | undefined;
    return row ? { boot: String(row.boot), seq: Number(row.seq), epoch: Number(row.epoch) || 0 } : null;
  }

  /** The runner request that follows a machine's stream from where it stopped. */
  path(machine: string): string {
    const at = this.cursor(machine);
    // A cursor without a boot cannot tell the runner that it restarted since: it starts over (a reset, the app reloads).
    return at?.boot ? `/v1/events?since=${at.seq}&boot=${encodeURIComponent(at.boot)}` : "/v1/events?since=-1";
  }

  /** Bytes of a machine's stream: returns the changes numbered from them, as the app reads them. */
  take(machine: string, text: string): string[] {
    text = (this.partial.get(machine) ?? "") + text;
    const changes: Record<string, unknown>[] = [];
    for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
      const block = text.slice(0, end);
      text = text.slice(end + 2);
      if (!block.startsWith("data: ")) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(block.slice(6));
      } catch {
        continue;  // the start of it was lost (this object restarted halfway)
      }
      changes.push(event);
    }
    if (text) this.partial.set(machine, text);
    else this.partial.delete(machine);
    return this.append(machine, changes);
  }

  append(machine: string, changes: Record<string, unknown>[]): string[] {
    const out: string[] = [];
    let at = this.cursorRow(machine);
    let g = this.head();
    for (let event of changes) {
      const rseq = Number(event.seq) || 0;
      if (event.type === "reset") {
        // The runner restarted, or this log fell behind it: what the app has of that machine may be stale, so it
        // reloads. Not the first time a machine is followed: there was nothing to miss.
        // A reset the runner sends mid-stream (its agy restarted) carries no boot: the runner is the same, so the boot
        // stays. Taking "" here made the next follow after a runner restart ask without one, the runner kept the old
        // number and sent nothing until it got past it: 20 minutes of a machine's changes lost (2026-12-03).
        // Bumping epoch isolates pre-reset rseqs in O(1) without rewriting all rows in hub_events.
        // Taking max(g + 1, cursor.epoch + 1, max stored epoch + 1) guarantees uniqueness even after
        // a rollback to an older Hub that resets hub_cursors.epoch back to 0.
        const first = at === null;
        const maxEpoch = Number(
          this.sql.exec("SELECT epoch FROM hub_events WHERE machine = ? ORDER BY epoch DESC LIMIT 1", machine).toArray()[0]?.epoch ?? 0,
        );
        const nextEpoch = Math.max(g + 1, (at?.epoch ?? 0) + 1, maxEpoch + 1);
        at = { boot: String(event.boot || at?.boot || ""), seq: rseq, epoch: nextEpoch };
        if (first) continue;
        event = { type: "reset", boot: this.boot() };
      } else {
        if (at && rseq <= at.seq) continue;  // already numbered
        at = { boot: at?.boot ?? "", seq: rseq, epoch: at?.epoch ?? 0 };
      }
      const body = JSON.stringify({ ...event, seq: ++g });
      this.sql.exec("INSERT INTO hub_events (g, machine, rseq, body, epoch) VALUES (?, ?, ?, ?, ?)", g, machine, event.type === "reset" ? null : rseq, body, at.epoch);
      out.push(`data: ${body}\n\n`);
    }
    if (at) this.sql.exec("INSERT OR REPLACE INTO hub_cursors (machine, boot, seq, epoch) VALUES (?, ?, ?, ?)", machine, at.boot, at.seq, at.epoch);
    if (out.length && g % 500 < out.length) this.sql.exec("DELETE FROM hub_events WHERE g <= ?", g - KEEP);
    return out;
  }

  /** A change of swarmd's own (a config file written), numbered like a machine's. */
  emit(event: Record<string, unknown>): string {
    const g = this.head() + 1;
    const body = JSON.stringify({ ...event, seq: g });
    this.sql.exec("INSERT INTO hub_events (g, machine, rseq, body) VALUES (?, '', NULL, ?)", g, body);
    return `data: ${body}\n\n`;
  }

  /** A machine's stream ended: whatever half change it left is dropped. */
  ended(machine: string): void {
    this.partial.delete(machine);
  }

  /** What an app resuming from `since` under `boot` missed, or null when it must reload. */
  since(since: number, boot: string): string[] | null {
    const head = this.head();
    if (boot !== this.boot() || since < this.oldest() - 1 || since > head) return null;
    if (head - since > MAX_REPLAY) return null;
    const rows = this.sql.exec("SELECT body FROM hub_events WHERE g > ? ORDER BY g LIMIT ?", since, MAX_REPLAY + 1).toArray();
    if (rows.length > MAX_REPLAY) return null;
    const out: string[] = [];
    for (const r of rows) {
      const body = String(r.body);
      if (isResetBody(body)) return null;
      out.push(`data: ${body}\n\n`);
    }
    return out;
  }

  /** The reset that makes an app reload, at the current number. */
  reset(): string {
    return `data: ${JSON.stringify({ type: "reset", boot: this.boot(), seq: this.head() })}\n\n`;
  }

  /** A runner's number for a snapshot (a conversation's detail), in this log's numbering: the changes after it are
   *  the ones numbered after the result. One not numbered here yet maps to the head; one older than the log to 0. */
  number(machine: string, rseq: number): number {
    const at = this.cursorRow(machine);
    if (!at || rseq >= at.seq) return this.head();
    const row = this.sql.exec(
      "SELECT g FROM hub_events WHERE machine = ? AND epoch = ? AND rseq <= ? ORDER BY rseq DESC LIMIT 1",
      machine, at.epoch, rseq,
    ).toArray()[0] as Row | undefined;
    return row?.g == null ? 0 : Number(row.g);
  }
}
