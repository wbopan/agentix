// Discover list membership without installing a partial transcript. A prefix can
// prove a session has visible items, never that it is empty. Ambiguous prefixes
// go through the normal reader before the directory is exposed.
import { createReadStream, statSync } from "node:fs";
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
export async function inSlices<T>(rows: Iterable<T>, visit: (row: T) => void | Promise<void>): Promise<void> {
  let deadline = performance.now() + 12;
  for (const row of rows) {
    if (shuttingDown()) return;
    const task = visit(row);
    if (task) await task;
    if (performance.now() >= deadline) {
      await setImmediate();
      deadline = performance.now() + 12;
    }
  }
}

// Instructions and attachments can span many chunks. Only parse complete
// lines, and stop at the original file size even if the writer keeps appending.
async function firstJsonlMessage(s: ClaudeSession | CodexSession, path: string, size: number): Promise<Item | undefined> {
  if (path.endsWith(".zst")) return;
  const preview = s.createCatalogPreview();
  const input = createReadStream(path, { encoding: "utf8", end: size - 1 });
  let tail = "";
  for await (const chunk of input) {
    if (shuttingDown() || s.dbStamp !== null) return;
    const lines = String(chunk).split("\n");
    lines[0] = tail + lines[0];
    tail = lines.pop()!;
    for (const line of lines) {
      let row: unknown;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== "object") continue;
      const item = preview(row as Record<string, unknown>);
      if (item) return item;
    }
  }
}

function firstAgyMessage(s: Session, path: string): Item | undefined {
  const [item, immutable] = withDbInfo(path, db => {
    // A hidden prompt can precede the first visible step. Errors alone are
    // inconclusive because the full reader removes retried errors.
    const rows = db.prepare(
      "SELECT idx, step_type, status, step_payload FROM steps WHERE step_type IN (14,15,101,132) ORDER BY idx",
    ).iterate();
    for (const row of rows) {
      if (!(row.step_payload instanceof Uint8Array)) continue;
      const first = stepItems(Number(row.idx), Number(row.step_type), Number(row.status), row.step_payload, false, s.id)[0];
      if (first) return first;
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
export function refreshHistory(s: Session, background = false): boolean {
  try {
    if (s.readDb(background)) s.dirty = true;
    if (s.dbStamp === null) {
      const path = background ? s.peekDbPath() : s.dbPath;
      if (!path || !statSync(path, { throwIfNoEntry: false })?.size) return true;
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
  await inSlices([...store.sessions.values()], async s => {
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
      const item = s instanceof ClaudeSession || s instanceof CodexSession
        ? await firstJsonlMessage(s, path, st.size)
        : firstAgyMessage(s, path);
      // A direct request may have loaded or removed the session during I/O.
      if (shuttingDown() || store.sessions.get(s.id) !== s || s.dbStamp !== null) return;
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

const COLD_POLL_INTERVAL_SEC = 5.0;
const WARM_SESSION_AGE_SEC = 300;
const lastColdRead = new WeakMap<Store, number>();

export async function readFiles(store: Store, boot: boolean): Promise<void> {
  const sessions = [...store.sessions.values()];
  if (boot) {
    sessions.sort((a, b) => b.updated - a.updated);
    lastColdRead.set(store, performance.now() / 1000);
    await inSlices(sessions, s => {
      if (store.sessions.get(s.id) === s) refreshHistory(s);
    });
    return;
  }
  const monoNow = performance.now() / 1000;
  const wallNow = store.now();
  const pollCold = monoNow - (lastColdRead.get(store) ?? 0) >= COLD_POLL_INTERVAL_SEC;
  if (pollCold) lastColdRead.set(store, monoNow);
  await inSlices(sessions, s => {
    if (store.sessions.get(s.id) !== s) return;
    if (
      !pollCold &&
      s.dbStamp !== null &&
      !s.busy &&
      !s.turn &&
      !s.loaded &&
      !s.dirty &&
      !s.pending.length &&
      !s.tail.length &&
      !(s.hasSubagents && s.liveSubagents().length > 0) &&
      wallNow - s.updated >= WARM_SESSION_AGE_SEC
    ) {
      return;
    }
    refreshHistory(s, true);
  });
}
