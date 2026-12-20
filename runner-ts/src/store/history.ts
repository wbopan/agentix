// Discover list membership without installing a partial transcript. A prefix can
// prove a session has visible items, never that it is empty. Ambiguous prefixes
// go through the normal reader before the directory is exposed.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { stepItems } from "../engines/agy-steps";
import { ClaudeSession } from "../engines/claude-session";
import { CodexSession } from "../engines/codex-session";
import { withDb } from "../engines/sqlite";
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
  return withDb(path, db => {
    const row = db.prepare("SELECT idx, status, step_payload FROM steps WHERE step_type = 14 ORDER BY idx LIMIT 1").get();
    if (row?.step_payload instanceof Uint8Array) {
      return stepItems(Number(row.idx), 14, Number(row.status), row.step_payload, false, s.id)[0];
    }
  });
}

export function refreshHistory(s: Session): void {
  try {
    if (s.readDb()) s.dirty = true;
    if (s.dbStamp !== null) s.catalogItem = null;
  } catch (e) {
    log("read failed", s.id, e);
  }
}

export async function indexHistory(store: Store): Promise<void> {
  await inSlices([...store.sessions.values()], s => {
    if (store.sessions.get(s.id) !== s || s.subagentOf || s.dbStamp !== null) return;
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
    } catch { /* use the full reader */ }
    refreshHistory(s);
  });
}

export async function readFiles(store: Store, boot: boolean): Promise<void> {
  const sessions = [...store.sessions.values()];
  if (boot) sessions.sort((a, b) => b.updated - a.updated);
  await inSlices(sessions, s => {
    if (store.sessions.get(s.id) === s) refreshHistory(s);
  });
}
