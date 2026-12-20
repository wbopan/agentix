// Discover list membership without installing a partial transcript. A prefix can
// prove a session has visible items, never that it is empty. Ambiguous prefixes
// go through the normal reader before the directory is exposed.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { stepItems } from "../engines/agy-steps";
import { ClaudeSession } from "../engines/claude-session";
import { CodexSession } from "../engines/codex-session";
import { isDbBusy, withDbInfo } from "../engines/sqlite";
import { shuttingDown } from "../env/lifecycle";
import { log } from "../env/log";
import type { Session } from "../transcript/session";
import type { Item } from "../transcript/shape";
import type { Store } from "./index";

// Yield to sockets, signal handlers and timers, not just the microtask queue.
export async function inSlices<T>(rows: Iterable<T>, visit: (row: T) => void): Promise<void> {
  let deadline = performance.now() + 12;
  for (const row of rows) {
    if (shuttingDown()) return;
    visit(row);
    if (performance.now() >= deadline) {
      await setImmediate();
      deadline = performance.now() + 12;
    }
  }
}

function firstMessage(s: Session, path: string): Item | undefined {
  if (s instanceof ClaudeSession || s instanceof CodexSession) {
    if (path.endsWith(".zst")) return;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      const chunk = buf.subarray(0, readSync(fd, buf));
      const end = chunk.lastIndexOf(10);
      if (end < 0) return;
      for (const line of chunk.toString("utf8", 0, end).split("\n")) {
        let row: unknown;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row !== "object") continue;
        const item = s.previewUser(row as Record<string, unknown>);
        if (item) return item;
      }
    } finally { closeSync(fd); }
    return;
  }
  const [item, immutable] = withDbInfo(path, db => {
    const row = db.prepare("SELECT idx, status, step_payload FROM steps WHERE step_type = 14 ORDER BY idx LIMIT 1").get();
    if (row?.step_payload instanceof Uint8Array) {
      return stepItems(Number(row.idx), 14, Number(row.status), row.step_payload, false, s.id)[0];
    }
  }, 0);
  if (immutable && statSync(path + "-wal", { throwIfNoEntry: false })?.size) return;
  return item;
}

// A newly created DB may not have tables yet. Older schemas can have a
// steps table without step_payload. Only a normal SQLite read can prove
// either is empty. This is a directory check, never a mirror stamp.
function emptyAgyHistory(path: string): boolean {
  try {
    const [empty, immutable] = withDbInfo(path, db => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) return true;
      return !db.prepare("SELECT 1 FROM steps LIMIT 1").get();
    }, 0);
    return !immutable && empty;
  } catch {
    return false;
  }
}

// readDb() reports changes. Only a successful stamp or an absent/empty
// transcript establishes that the session can be used during discovery.
export function refreshHistory(s: Session): boolean {
  try {
    if (s.readDb()) s.dirty = true;
    if (s.dbStamp === null) {
      const path = s.dbPath;
      if (!statSync(path, { throwIfNoEntry: false })?.size) return true;
      return s.source === "cli" && emptyAgyHistory(path);
    }
    s.catalogItem = null;
    return true;
  } catch (e) {
    log("read failed", s.id, e);
    return false;
  }
}

export async function indexHistory(store: Store): Promise<boolean> {
  let ready = true;
  await inSlices([...store.sessions.values()], s => {
    if (store.sessions.get(s.id) !== s) return;
    if (store.pendingRestore.has(s.id)) {
      ready = false;
      return;
    }
    if (s.subagentOf || s.dbStamp !== null || s.catalogItem) return;
    try {
      const path = s.dbPath;
      const st = statSync(path, { throwIfNoEntry: false });
      if (!st?.size) return;
      const item = firstMessage(s, path);
      if (item) {
        s.catalogItem = item;
        s.updated = Math.max(s.updated, st.mtimeMs / 1000);
        return;
      }
    } catch (e) {
      if (isDbBusy(e)) {
        ready = false;
        return;
      }
      // An inconclusive preview still needs the full reader.
    }
    if (!refreshHistory(s)) ready = false;
  });
  return ready && !shuttingDown();
}

export async function readFiles(store: Store, boot: boolean): Promise<void> {
  const sessions = [...store.sessions.values()];
  if (boot) sessions.sort((a, b) => b.updated - a.updated);
  await inSlices(sessions, s => {
    if (store.sessions.get(s.id) === s) refreshHistory(s);
  });
}
