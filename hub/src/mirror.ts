// A copy of every machine's conversations as the runners serve them (summaries and slim transcript items),
// so they can be read while the machine is off. Filled by server/uplink.py.

import type { api } from "@agentix/protocol";
import type { Row, Sql } from "./board";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, machine TEXT NOT NULL, summary TEXT NOT NULL, detail TEXT NOT NULL,
  archived INTEGER NOT NULL, worker INTEGER NOT NULL, sort REAL NOT NULL, stamp TEXT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT -1, item_count_version INTEGER NOT NULL DEFAULT -1);
CREATE TABLE IF NOT EXISTS items (session TEXT NOT NULL, id TEXT NOT NULL, ord REAL NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session, id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS items_ord ON items (session, ord);
CREATE TABLE IF NOT EXISTS mirror_versions (
  machine TEXT NOT NULL, session TEXT NOT NULL, version INTEGER NOT NULL,
  PRIMARY KEY (machine, session)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mirror_versioned_writers (
  machine TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mirror_legacy_reset (
  machine TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY (machine, session)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mirror_uploads (
  session TEXT PRIMARY KEY, machine TEXT NOT NULL, upload TEXT NOT NULL,
  batch INTEGER NOT NULL, replace_all INTEGER NOT NULL, stamp TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mirror_stage (
  session TEXT NOT NULL, id TEXT NOT NULL, ord REAL NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (session, id)) WITHOUT ROWID;
`;

/** One request of the uplink: a conversation's record and a run of its items. `first` starts the conversation over. */
export type Push = api.SyncSession;

export interface SearchHit {
  id: string;
  title: string;
  snippet: string;
  ts: number;
}

const PAGE_RAW_MIN = 800;
const PAGE_RAW_MAX = 1600;

function isNoReply(text: unknown): boolean {
  return typeof text === "string" && text.replace(/^[ \t\r\n`*_]+/, "").startsWith("NO_REPLY");
}

/** Whether a mirrored item renders as a visible block in the chat transcript (matches runner.py & app.js). */
export function isVisiblePageItem(item: Row): boolean {
  const kind = item?.kind;
  if (kind === "user") return true;
  if (kind === "agent") {
    const text = item?.text;
    return typeof text === "string" && text.trim().length > 0 && !isNoReply(text);
  }
  if (kind === "inbox") return Boolean(typeof item?.cite === "string" && item.cite.trim());
  if (kind === "error" || kind === "question" || kind === "event") return true;
  if (kind === "tool") {
    const tool = item?.tool;
    if (!tool || typeof tool !== "object") return false;
    if (tool.name === "user_message" && tool.status === "done") return true;
    if (tool.name === "ask_question" && tool.status === "done") return true;
    const art = tool.artifact;
    if (
      art && typeof art === "object" && art.userFacing !== false &&
      (art.relPath || art.name) && tool.status !== "failed" && tool.status !== "canceled"
    ) {
      return true;
    }
  }
  return false;
}

function isPageTurnOpener(item: Row): boolean {
  const kind = item?.kind;
  return kind === "user" || kind === "inbox" || kind === "wake" || kind === "turn-break";
}

function isInternalInbox(item: Row): boolean {
  return item?.kind === "inbox" && !(typeof item?.cite === "string" && item.cite.trim());
}

function pageRawCap(limit: number): number {
  return Math.max(limit, Math.min(Math.max(limit * 10, PAGE_RAW_MIN), PAGE_RAW_MAX));
}

export function selectPageItems(window: Row[], limit: number | null): { items: Row[]; hasOlder: boolean } {
  if (limit === null) return { items: window, hasOlder: false };
  if (limit <= 0 || window.length === 0) return { items: [], hasOlder: false };
  if (limit === 1) return { items: window.slice(-1), hasOlder: window.length > 1 };

  const rawCap = pageRawCap(limit);
  const n = window.length;
  let visible = 0;
  let start = n;

  for (let i = n - 1; i >= 0; i -= 1) {
    start = i;
    if (isVisiblePageItem(window[i])) visible += 1;
    if (visible >= limit || (n - start) >= rawCap) break;
  }

  if (start > 0 && (n - start) < rawCap) {
    if (isInternalInbox(window[start])) {
      while (start > 0 && (n - start) < rawCap && isInternalInbox(window[start - 1])) {
        start -= 1;
      }
    } else if (!isPageTurnOpener(window[start])) {
      let j = start - 1;
      while (j >= 0 && (n - j) <= rawCap) {
        const it = window[j];
        if (isPageTurnOpener(it)) {
          start = j;
          if (isInternalInbox(it)) {
            while (start > 0 && (n - start) < rawCap && isInternalInbox(window[start - 1])) {
              start -= 1;
            }
          }
          break;
        }
        if (isVisiblePageItem(it)) break;
        start = j;
        j -= 1;
      }
    }
  }

  return { items: window.slice(start), hasOlder: start > 0 };
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

export function messageText(item: Row): string {
  let combined = "";
  if (item.kind === "user" || item.kind === "agent" || item.kind === "inbox") {
    const rawCite = typeof item.cite === "string" ? item.cite : "";
    const rawText = typeof item.text === "string" ? item.text : "";
    combined = rawCite && rawText ? `${rawCite}\n${rawText}` : (rawCite || rawText);
  } else if (item.kind === "tool" && item.tool?.name === "user_message" && item.tool?.status === "done") {
    const bubbles = Array.isArray(item.tool?.msg?.bubbles) ? item.tool.msg.bubbles : [];
    combined = bubbles.map((b: unknown) => String(b ?? "")).filter(Boolean).join("\n\n");
  } else {
    return "";
  }
  return combined;
}

export function searchTerms(query: string): string[] {
  return String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
}

export function extractSnippet(text: string, terms: string[], maxLen = 110): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  const low = clean.toLowerCase();
  let first = clean.length;
  for (const t of terms) {
    const idx = low.indexOf(t);
    if (idx >= 0 && idx < first) first = idx;
  }
  if (first >= clean.length) first = 0;
  const start = Math.max(0, first - 28);
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

export class Mirror {
  constructor(private sql: Sql, private transaction?: <T>(run: () => T) => T) {
    sql.exec(SCHEMA);
    for (const stmt of [
      "ALTER TABLE sessions ADD COLUMN item_count INTEGER NOT NULL DEFAULT -1",
      "ALTER TABLE sessions ADD COLUMN item_count_version INTEGER NOT NULL DEFAULT -1",
    ]) {
      try {
        sql.exec(stmt);
      } catch (e) {
        if (!/duplicate column/i.test(String(e))) throw e;
      }
    }
  }

  private all(query: string, ...bindings: unknown[]): Row[] { return this.sql.exec(query, ...bindings).toArray(); }

  /** What is stored of a machine, for the uplink to skip conversations that have not changed. */
  manifest(machine: string): Record<string, string> {
    return Object.fromEntries(this.all("SELECT id, stamp FROM sessions WHERE machine = ?", machine).map((s) => [s.id, s.stamp]));
  }

  /** Legacy clients start every run by reading the manifest. They cannot identify an
   * abandoned delta otherwise. Versioned uploads can span any number of manifest reads. */
  beginSync(machine: string, versioned: boolean) {
    return this.atomic(() => {
      // A legacy retry carries no upload ID, even when it repeats the first batch.
      // Only a fresh legacy manifest can reopen writes after a versioned takeover.
      if (versioned) this.claimVersioned(machine);
      else this.sql.exec("DELETE FROM mirror_versioned_writers WHERE machine = ?", machine);
      for (const row of this.all("SELECT session FROM mirror_uploads WHERE machine = ? AND upload = '' AND stamp = ''", machine)) {
        this.interruptLegacy(machine, row.session);
      }
      // A missing count forces the legacy uploader to send a complete replacement.
      const counts = this.counts(machine);
      if (!versioned) {
        for (const row of this.all("SELECT session FROM mirror_legacy_reset WHERE machine = ?", machine)) {
          delete counts[row.session];
        }
      }
      const versions = Object.fromEntries(this.all("SELECT session, version FROM mirror_versions WHERE machine = ?", machine)
        .map(row => [row.session, row.version]));
      return versioned
        ? { stamps: this.manifest(machine), counts, versions, delete_ids: true }
        : { stamps: this.manifest(machine), counts, versions };
    });
  }

  private claimVersioned(machine: string): void {
    this.sql.exec("INSERT OR IGNORE INTO mirror_versioned_writers (machine) VALUES (?)", machine);
  }

  private invalidateLegacyCache(machine: string, session: string): void {
    // Legacy clients only compare counts. A versioned edit can change the text
    // without changing the count, invalidating the old client's cached digests.
    this.sql.exec("INSERT OR IGNORE INTO mirror_legacy_reset (machine, session) VALUES (?, ?)", machine, session);
  }

  private interruptLegacy(machine: string, session: string): void {
    this.invalidateLegacyCache(machine, session);
    this.sql.exec("DELETE FROM mirror_stage WHERE session = ?", session);
    this.sql.exec("DELETE FROM mirror_uploads WHERE session = ?", session);
  }

  push(p: Push): { items: number } | null {
    return this.atomic(() => this.writeBatch(p));
  }

  private atomic<T>(run: () => T): T {
    if (this.transaction) return this.transaction(run);
    // Standalone SQLite callers only have exec. Both hosts supply transactionSync.
    this.sql.exec("SAVEPOINT mirror_batch");
    try {
      return run();
    } catch (e) {
      this.sql.exec("ROLLBACK TO mirror_batch");
      throw e;
    } finally {
      this.sql.exec("RELEASE mirror_batch");
    }
  }

  private writeBatch(p: Push): { items: number } | null {
    // Exactly one staging slot per conversation. A new upload supersedes abandoned batches.
    if (p.removed_ids?.length && (!p.stamp || p.first)) return null;
    const prev = this.all("SELECT * FROM mirror_uploads WHERE session = ?", p.id)[0];
    const upload = p.upload_id ?? "";
    if (!upload && this.all("SELECT 1 FROM mirror_versioned_writers WHERE machine = ?", p.machine).length) return null;
    const same = prev && prev.machine === p.machine && prev.upload === upload;
    const version = this.all("SELECT version FROM mirror_versions WHERE machine = ? AND session = ?", p.machine, p.id)[0]?.version ?? 0;
    const cachedCount = (): number => {
      const row = this.all("SELECT item_count, item_count_version FROM sessions WHERE id = ?", p.id)[0];
      return row && Number(row.item_count) >= 0 && Number(row.item_count_version) === version ? Number(row.item_count) : -1;
    };
    const count = () => {
      const n = cachedCount();
      return { items: n >= 0 ? n : Number(this.all("SELECT count(*) AS n FROM items WHERE session = ?", p.id)[0].n) };
    };
    if (upload && same && p.batch !== undefined && p.batch <= prev.batch) {
      // A retry after a lost HTTP response must not restart or republish the upload.
      const expected = p.stamp ? version - 1 : version;
      return p.base_version === expected && p.batch === prev.batch && p.stamp === prev.stamp ? count() : null;
    }
    // Check the writer's snapshot before touching the staging slot, including on batch zero.
    if (upload && p.base_version !== version) return null;
    // Legacy runners only signal replacement and the final stamp, without batch numbers.
    const continuingFull = same && prev.replace_all && !prev.stamp;
    if (!upload && !p.first && !continuingFull &&
        this.all("SELECT 1 FROM mirror_legacy_reset WHERE machine = ? AND session = ?", p.machine, p.id).length) return null;
    const start = p.batch === undefined ? p.first || !same || !!prev.stamp : p.batch === 0;
    if (!start && (!same || prev.stamp || (upload && p.batch !== prev.batch + 1))) return null;
    // A versioned writer may have read its manifest before a legacy run started.
    if (upload) this.claimVersioned(p.machine);
    const hadStaged = Boolean(prev && !prev.stamp);
    if (start && prev?.upload === "" && !prev.stamp && !same) {
      this.interruptLegacy(prev.machine, p.id);
    } else if (start && hadStaged) {
      this.sql.exec("DELETE FROM mirror_stage WHERE session = ?", p.id);
    }
    const replace = start ? Number(p.first) : prev.replace_all;
    const singleBatch = start && Boolean(p.stamp);
    this.sql.exec(
      "INSERT OR REPLACE INTO mirror_uploads (session, machine, upload, batch, replace_all, stamp) VALUES (?, ?, ?, ?, ?, ?)",
      p.id, p.machine, upload, p.batch ?? 0, replace, p.stamp,
    );
    if (!singleBatch) {
      for (const item of p.items) {
        this.sql.exec("INSERT OR REPLACE INTO mirror_stage (session, id, ord, body) VALUES (?, ?, ?, ?)", p.id, String(item.id), Number(item.ord) || 0, JSON.stringify(item));
      }
      if (!p.stamp) return count();
    }
    if (upload) this.invalidateLegacyCache(p.machine, p.id);
    else if (replace) this.sql.exec("DELETE FROM mirror_legacy_reset WHERE machine = ? AND session = ?", p.machine, p.id);
    this.sql.exec("INSERT OR REPLACE INTO mirror_versions (machine, session, version) VALUES (?, ?, ?)", p.machine, p.id, version + 1);
    const removedIds = !replace && p.removed_ids?.length ? [...new Set(p.removed_ids)] : [];
    let nextCount: number;
    if (singleBatch) {
      // Single-batch uploads are already atomic inside transactionSync/SAVEPOINT: write directly to items
      // without the 3x mirror_stage copy-and-delete round trip.
      if (replace) {
        this.sql.exec("DELETE FROM items WHERE session = ?", p.id);
        const seen = new Set<string>();
        for (const item of p.items) {
          const itemId = String(item.id);
          seen.add(itemId);
          this.sql.exec("INSERT OR REPLACE INTO items (session, id, ord, body) VALUES (?, ?, ?, ?)", p.id, itemId, Number(item.ord) || 0, JSON.stringify(item));
        }
        nextCount = seen.size;
      } else {
        const existingCount = cachedCount();
        let deleted = 0;
        if (removedIds.length) {
          const remJson = JSON.stringify(removedIds);
          if (existingCount >= 0) {
            deleted = this.all("SELECT id FROM items WHERE session = ? AND id IN (SELECT value FROM json_each(?))", p.id, remJson).length;
          }
          this.sql.exec("DELETE FROM items WHERE session = ? AND id IN (SELECT value FROM json_each(?))", p.id, remJson);
        }
        const uniqueIds = [...new Set(p.items.map((item) => String(item.id)))];
        let existed = 0;
        if (existingCount >= 0 && uniqueIds.length) {
          existed = this.all("SELECT id FROM items WHERE session = ? AND id IN (SELECT value FROM json_each(?))", p.id, JSON.stringify(uniqueIds)).length;
        }
        for (const item of p.items) {
          this.sql.exec("INSERT OR REPLACE INTO items (session, id, ord, body) VALUES (?, ?, ?, ?)", p.id, String(item.id), Number(item.ord) || 0, JSON.stringify(item));
        }
        nextCount = existingCount >= 0
          ? Math.max(0, existingCount - deleted + (uniqueIds.length - existed))
          : Number(this.all("SELECT count(*) AS n FROM items WHERE session = ?", p.id)[0].n);
      }
    } else {
      if (replace) this.sql.exec("DELETE FROM items WHERE session = ?", p.id);
      else if (removedIds.length) {
        this.sql.exec("DELETE FROM items WHERE session = ? AND id IN (SELECT value FROM json_each(?))", p.id, JSON.stringify(removedIds));
      }
      this.sql.exec("INSERT OR REPLACE INTO items (session, id, ord, body) SELECT session, id, ord, body FROM mirror_stage WHERE session = ?", p.id);
      this.sql.exec("DELETE FROM mirror_stage WHERE session = ?", p.id);
      nextCount = Number(this.all("SELECT count(*) AS n FROM items WHERE session = ?", p.id)[0].n);
    }
    this.sql.exec(
      `INSERT INTO sessions (id, machine, summary, detail, archived, worker, sort, stamp, item_count, item_count_version) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET machine = excluded.machine, summary = excluded.summary, detail = excluded.detail,
         sort = excluded.sort, stamp = excluded.stamp, item_count = excluded.item_count, item_count_version = excluded.item_count_version`,
      p.id, p.machine, JSON.stringify(p.summary), JSON.stringify(p.detail),
      Number(p.summary.sort_at ?? p.summary.updated) || 0, p.stamp, nextCount, version + 1,
    );
    return { items: nextCount };
  }

  // The same answers a runner gives, from the copy, for when its machine is off -----------------------

  /** All mirrored session summaries for machines not in `except`. */
  allSummaries(except: string[] = []): Map<string, Row> {
    const out = new Map<string, Row>();
    const rows = this.all("SELECT id, summary, machine FROM sessions ORDER BY sort DESC")
      .filter((r) => !except.includes(r.machine));
    for (const r of rows) {
      out.set(String(r.id), JSON.parse(r.summary));
    }
    return out;
  }

  /** One mirrored session summary by id, or null if absent. */
  summary(id: string): Row | null {
    const row = this.all("SELECT summary FROM sessions WHERE id = ?", id)[0];
    if (!row?.summary) return null;
    try {
      return JSON.parse(String(row.summary)) as Row;
    } catch {
      return null;
    }
  }

  /** One conversation with the newest `limit` visible items older than `before` (an item id or an ord), as a runner pages them. */
  page(id: string, limit: number | null, before: string | null): Row | null {
    const session = this.all("SELECT detail FROM sessions WHERE id = ?", id)[0];
    if (!session) return null;
    let cutoff = Infinity;
    if (before) {
      const at = this.all("SELECT ord FROM items WHERE session = ? AND id = ?", id, before)[0];
      cutoff = at ? at.ord : Number.isFinite(Number(before)) ? Number(before) : -Infinity;
    }
    const bound = Number.isFinite(cutoff) ? cutoff : cutoff > 0 ? 1e300 : -1e300;
    let items: Row[] = [];
    let hasOlder = false;
    if (limit === null) {
      const rows = this.all("SELECT body FROM items WHERE session = ? AND ord < ? ORDER BY ord DESC", id, bound);
      items = rows.reverse().map((r) => JSON.parse(r.body));
    } else if (limit > 0) {
      const fetchCap = limit === 1 ? 1 : pageRawCap(limit);
      const rows = this.all(
        "SELECT body FROM items WHERE session = ? AND ord < ? ORDER BY ord DESC LIMIT ?",
        id, bound, fetchCap + 1,
      );
      const moreBeyondCap = rows.length > fetchCap;
      const window = rows.slice(0, fetchCap).reverse().map((r) => JSON.parse(r.body));
      const paged = selectPageItems(window, limit);
      items = paged.items;
      hasOlder = moreBeyondCap || paged.hasOlder;
    }
    return {
      boot: "hub", seq: 0, has_older: hasOlder, oldest_id: items[0]?.id ?? null,
      // Nothing can be sent while the machine that runs this conversation is off.
      session: { ...JSON.parse(session.detail), working: false, pose: "idle", question: null, can_send: false, offline: true, items },
    };
  }

  /** All slimmed transcript items for a session in ascending order (used for offline heuristic artifact extraction). */
  sessionItems(id: string): Row[] {
    return this.all("SELECT body FROM items WHERE session = ? ORDER BY ord ASC", id).map((r) => {
      try { return JSON.parse(String(r.body)); } catch { return null; }
    }).filter((x): x is Row => Boolean(x));
  }

  /** One slimmed transcript item as mirrored here, for expanding an item while its machine is offline. */
  item(sessionId: string, itemId: string): Row | null {
    const row = this.all("SELECT body FROM items WHERE session = ? AND id = ?", sessionId, itemId)[0];
    return row ? JSON.parse(row.body) : null;
  }

  /** Updates a mirrored conversation's visual/title fields in place when its owning machine is offline
   *  (or retired) and no online runner holds it. Pin state lives authoritatively in `agents` (Board). */
  organize(id: string, body: Row): boolean {
    const row = this.all("SELECT summary, detail FROM sessions WHERE id = ?", id)[0];
    if (!row) return false;
    const summary: Row = JSON.parse(String(row.summary));
    const detail: Row = JSON.parse(String(row.detail));

    if ("title" in body) {
      const val = typeof body.title === "string" ? body.title.trim() : "";
      if (val) {
        summary.title = val;
        detail.title = val;
      }
    }

    for (const key of ["shape", "color"] as const) {
      if (key in body) {
        const val = typeof body[key] === "string" ? body[key].trim() : "";
        summary[key] = val || null;
        detail[key] = val || null;
      }
    }

    this.sql.exec(
      "UPDATE sessions SET summary = ?, detail = ?, stamp = '' WHERE id = ?",
      JSON.stringify(summary),
      JSON.stringify(detail),
      id,
    );
    return true;
  }

  /** Marks a mirrored conversation read when its owning machine is offline so stale unread dots clear. */
  markRead(id: string, nowSec = Date.now() / 1000): { read_at: number; changed: boolean } | null {
    const row = this.all("SELECT summary, detail FROM sessions WHERE id = ?", id)[0];
    if (!row) return null;
    const summary: Row = JSON.parse(String(row.summary));
    const detail: Row = JSON.parse(String(row.detail));
    const prevReadAt = Number(summary.read_at) || 0;
    const unreadAt = Number(summary.unread_at) || 0;
    const readAt = Math.max(prevReadAt, unreadAt, Number(summary.sort_at) || 0, nowSec);
    const changed = unreadAt > prevReadAt;
    summary.read_at = readAt;
    detail.read_at = readAt;
    this.sql.exec(
      "UPDATE sessions SET summary = ?, detail = ?, stamp = '' WHERE id = ?",
      JSON.stringify(summary),
      JSON.stringify(detail),
      id,
    );
    return { read_at: readAt, changed };
  }

  /** The machine a conversation lives on, as far as the copies here know. */
  owner(id: string): string | undefined {
    return this.sql.exec("SELECT machine FROM sessions WHERE id = ?", id).toArray()[0]?.machine as string | undefined;
  }

  /** Machines by how many conversations they have copied here, most first. */
  machines(): string[] {
    return this.sql.exec("SELECT machine, count(*) AS n FROM sessions GROUP BY machine ORDER BY n DESC").toArray().map((r: Row) => String(r.machine));
  }

  census(): Row {
    return {
      sessions: this.all("SELECT machine, count(*) AS sessions FROM sessions GROUP BY machine"),
      items: this.all("SELECT count(*) AS items, sum(length(body)) AS characters FROM items")[0],
    };
  }

  counts(machine: string): Record<string, number> {
    const out: Record<string, number> = {};
    const stale: Array<{ id: string; version: number }> = [];
    for (const r of this.all(
      `SELECT s.id, s.item_count, s.item_count_version, coalesce(v.version, 0) AS cur_version
       FROM sessions s
       LEFT JOIN mirror_versions v ON v.machine = s.machine AND v.session = s.id
       WHERE s.machine = ?`,
      machine,
    )) {
      const id = String(r.id);
      const n = Number(r.item_count);
      const curVer = Number(r.cur_version) || 0;
      if (n < 0 || Number(r.item_count_version) !== curVer) stale.push({ id, version: curVer });
      else if (n > 0) out[id] = n;
    }
    if (stale.length) {
      const actual = new Map<string, number>();
      for (const r of this.all(
        "SELECT session, count(*) AS n FROM items WHERE session IN (SELECT value FROM json_each(?)) GROUP BY session",
        JSON.stringify(stale.map((s) => s.id)),
      )) {
        actual.set(String(r.session), Number(r.n) || 0);
      }
      for (const { id, version } of stale) {
        const n = actual.get(id) ?? 0;
        this.sql.exec("UPDATE sessions SET item_count = ?, item_count_version = ? WHERE id = ?", n, version, id);
        if (n > 0) out[id] = n;
      }
    }
    return out;
  }

  /** Search across ALL mirrored conversations: titles first, then messages (user/agent/inbox), newest match per chat. */
  search(query: string, limit = 20, excludeIds?: Set<string>): SearchHit[] {
    const terms = searchTerms(query);
    if (!terms.length || limit <= 0) return [];
    const hits: SearchHit[] = [];
    const seen = new Set<string>();
    // Exclude superseded rows before applying either scan budget.
    const excluded = excludeIds?.size ? [JSON.stringify([...excludeIds])] : [];
    const skip = excluded.length ? "NOT IN (SELECT value FROM json_each(?))" : "";
    const titled = this.all(
      `SELECT id, summary FROM sessions WHERE ${skip ? "id " + skip + " AND " : ""}${terms.map(() => "summary LIKE ? ESCAPE '\\'").join(" AND ")} ORDER BY sort DESC LIMIT ?`,
      ...excluded, ...terms.map((t) => `%${escapeLike(t)}%`), limit * 4,
    );
    for (const r of titled) {
      const sid = String(r.id || "");
      if (!sid) continue;
      let sum: Row;
      try { sum = JSON.parse(String(r.summary || "{}")); } catch { continue; }
      const title = typeof sum.title === "string" ? sum.title.trim() : "";
      if (!title || !terms.every((t) => title.toLowerCase().includes(t))) continue;
      seen.add(sid);
      hits.push({ id: sid, title, snippet: typeof sum.preview === "string" ? sum.preview : "", ts: Number(sum.updated) || 0 });
      if (hits.length >= limit) return hits;
    }
    const where = terms.map(() => "i.body LIKE ? ESCAPE '\\'").join(" AND ");
    const bindings: unknown[] = terms.map((t) => `%${escapeLike(t)}%`);
    const scanLimit = Math.max(limit * 10, 160);
    bindings.push(scanLimit);
    const rows = this.all(
      `SELECT i.session, i.body, s.summary, s.sort
       FROM items i
       JOIN sessions s ON s.id = i.session
       WHERE ${skip ? "i.session " + skip + " AND " : ""}${where}
       ORDER BY s.sort DESC, i.ord DESC
       LIMIT ?`,
      ...excluded, ...bindings,
    );
    for (const r of rows) {
      const sid = String(r.session || "");
      if (!sid || seen.has(sid)) continue;
      let item: Row | null;
      try { item = JSON.parse(String(r.body || "{}")); } catch { continue; }
      if (!item) continue;
      const combined = messageText(item);
      if (!combined) continue;
      const low = combined.toLowerCase();
      if (!terms.every((t) => low.includes(t))) continue;
      let title = sid;
      let fallbackTs = Number(r.sort) || 0;
      try {
        const sum = JSON.parse(String(r.summary || "{}"));
        if (typeof sum.title === "string" && sum.title.trim()) title = sum.title;
        if (typeof sum.updated === "number" && sum.updated > 0) fallbackTs = sum.updated;
      } catch {}
      const ts = typeof item.ts === "number" && item.ts > 0 ? item.ts : fallbackTs;
      seen.add(sid);
      hits.push({
        id: sid,
        title,
        snippet: extractSnippet(combined, terms),
        ts,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }
}
