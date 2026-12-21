// AGY can finish a failed generation but keep session/prompt waiting for
// immediate inputs that it has already accepted. Silence alone is normal.
import { existsSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { type LegacyPromptCheck } from "../acp/engine";
import { agyLogDir } from "../engines/agy";
import { Msg } from "../engines/agy-proto";
import { isDbBusy, withDbInfo } from "../engines/sqlite";
import { clock, log } from "../env/log";
import { type Session } from "../transcript/session";
import { DONE } from "../transcript/shape";
import { type Store } from "./index";

const probes = new WeakMap<Session, { step: number; due: number }>();
const exhausted = /generation error\s+Output retries exhausted after \d+ attempts\s*$/;
const LEGACY_IDLE_GRACE_SEC = 5;

// Sandboxed servers can share a PID suffix. Match the session, error time
// and missing input count, never just a PID or an IDLE line during startup.
async function waitingForInputs(dir: string, sid: string, at: number, count: number): Promise<number | null> {
  const stamps = [0, 1].map(offset => {
    const d = new Date((at + offset) * 1000);
    const date = [d.getMonth() + 1, d.getDate()].map(x => String(x).padStart(2, "0")).join("");
    return "I" + date + " " + clock(d) + ".";
  });
  const marker = `] Session ${sid}: IDLE while ${count} of the turn's `;
  const names = (await readdir(dir)).filter(n => /^acp-server-.*\.log$/.test(n));
  for (const name of names.reverse()) {
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.mtimeMs < at * 1000) continue;
    const file = await open(path, "r").catch(() => null);
    if (!file) continue;
    try {
      const tail = Buffer.alloc(Math.min(info.size, 128 * 1024));
      const { bytesRead } = await file.read(tail, 0, tail.length, info.size - tail.length);
      for (const line of tail.toString("utf8", 0, bytesRead).split("\n")) {
        if (!line.includes(marker)) continue;
        const offset = stamps.findIndex(stamp => line.startsWith(stamp));
        if (offset < 0) continue;
        const match = /\.(\d{6})\s+\d+ prompt\.go:\d+\] Session \S+: IDLE while \d+ of the turn's (\d+) user inputs are still to arrive; waiting for the turn's run$/.exec(line);
        if (match && Number(match[2]) > count) return at + offset + Number(match[1]) / 1e6;
      }
    } finally { await file.close(); }
  }
  return null;
}

// A cached transcript can lag the WAL or miss a same-size update. Check the
// terminal error and every unfinished step in one fresh snapshot before cancel.
function stillFailed(s: Session, step: number, idle: number, after: number): boolean {
  const [ok, immutable] = withDbInfo(s.dbPath, db => {
    const last = db.prepare(`SELECT step_payload FROM steps
      WHERE idx=? AND step_type=17 AND status=3
      AND NOT EXISTS (SELECT 1 FROM steps WHERE idx>? OR status NOT IN (${[...DONE].join(",")}))`).get(step, step);
    if (!last) return false;
    const m = new Msg(last.step_payload);
    const time = m.int(5, 1, 1) + m.int(5, 1, 2) / 1e9;
    return time >= after && idle >= time && idle - time < 1 && exhausted.test(m.str(24, 3, 2));
  }, 0);
  return !immutable && ok;
}

// A cancellation reaches the whole cascade. The catalog and the individual
// transcripts can independently retain stale idle snapshots during a write.
function descendantsIdle(store: Store, s: Session): boolean {
  const ids = new Set(store.children.get(s.id));
  const index = join(store.agyDir, "conversation_summaries.db");
  if (existsSync(index)) {
    const [rows, immutable] = withDbInfo(index, db => {
      const columns = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map(r => r.name));
      const status = columns.has("status") ? "status" : "NULL";
      const active = columns.has("not_fully_idle") ? "not_fully_idle" : "0";
      return db.prepare(`
      WITH RECURSIVE descendants(id) AS (
        SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id=?
        UNION
        SELECT conversation_id FROM conversation_summaries JOIN descendants ON parent_conversation_id=descendants.id
      ) SELECT conversation_id, ${status} AS state, ${active} AS active FROM conversation_summaries
        WHERE conversation_id IN descendants`).all(s.id);
    }, 0);
    if (immutable) return false;
    for (const row of rows) {
      if (row.active || (row.state && row.state !== "CASCADE_RUN_STATUS_IDLE")) return false;
      ids.add(String(row.conversation_id));
    }
  }
  for (const id of ids) {
    const child = store.sessions.get(id);
    if (!child || child.dbStamp === null || child.working || child.recycleHeld || child.loading || child.streaming) return false;
    for (const sub of store.children.get(id) ?? []) ids.add(sub);
    const [snapshot, immutable] = withDbInfo(child.dbPath, db => db.prepare(`
      SELECT count(*) AS n, sum(status NOT IN (${[...DONE].join(",")})) AS active FROM steps`).get(), 0);
    if (immutable || !snapshot || snapshot.n !== child.steps.size || snapshot.active !== 0) return false;
  }
  return true;
}

function candidate(store: Store, s: Session) {
  if (s.question || s.compacting || s.loading || s.promptReceipt || s.streaming || s.running || s.backgroundTasks.length) return;
  const host = store.hostAcpSync(s);
  if (!host || host.handingOff() || host.stopped || !host.ready.isOpen) return;
  const adopted = host.activePrompts[s.id];
  // Older hosts dropped updates while disconnected. Never guess what happened
  // during that gap, even when the transcript still ends with a failure.
  if (adopted && !host.hello?.guarded_cancel) return;
  if (adopted ? s.inflight || s.turn : s.inflight !== 1) return;
  const started = adopted ?? s.stream?.start;
  if (!started || s.stoppedAt >= started) return;
  const inputs = s.pending.filter(p => p.kind === "user" && !p.queued && !s.queue.includes(p) && !s.pendingCommitted(p));
  if (!inputs.length || inputs.some(p => s.sent.has(p.id) || !p.ts)) return;
  let step = -1;
  for (const idx of s.steps.keys()) step = Math.max(step, idx);
  const at = s.stepTimes.get(step);
  const after = Math.max(started, s.lastSend, ...inputs.map(p => Number(p.ts)));
  if (!at || after >= at + 1 || !exhausted.test(s.steps.get(step)?.items[0]?.text || "")) return;
  return { host, step, at, after, count: inputs.length };
}

export function checkAgyInputStall(store: Store, s: Session): void {
  if (s.source !== "cli" || s.lastStep?.[0] !== 17 || !s.pending.length) return;
  const suspect = candidate(store, s);
  if (!suspect) return;
  const { host, step, at, count } = suspect;
  const probe = probes.get(s);
  if (!probe || probe.step !== step) {
    probes.set(s, { step, due: performance.now() + 5000 });
    return;
  }
  if (performance.now() < probe.due) return;
  probe.due = Infinity;
  const generation = host.generation;
  void waitingForInputs(agyLogDir(host.account), s.id, at, count).then(async idle => {
    if (!idle || store.sessions.get(s.id) !== s || host.generation !== generation ||
        s.lastAgyUpdate >= idle) return;
    const current = candidate(store, s);
    if (!current || current.host !== host || current.step !== step || current.count !== count) return;
    try {
      if (!descendantsIdle(store, s)) {
        probe.due = performance.now() + 5000;
        return;
      }
      if (!stillFailed(s, step, idle, current.after)) return;
    } catch (e) {
      // Only a failed read may retry. Never retry an ambiguous cancellation.
      if (!isDbBusy(e)) throw e;
      probe.due = performance.now() + 2000;
      return;
    }
    // Do not use cancelSession: it drops queued messages. Let the real RPC
    // response release the queue. AGY owns accepted inputs, never resend them.
    if (host.hello?.guarded_cancel) {
      const result = await host.call("agentix/cancel_idle", { sessionId: s.id, idle }, { ready: false, timeoutMs: 5000 });
      if (!result?.sent) return;
    } else {
      await host.notify("session/cancel", { sessionId: s.id });
    }
    store.telemetry.record("cancel", { session: s.id, reason: "agy_idle_after_error", step, count });
    log("requested cancellation of stalled AGY prompt after generation failure", s.id, step);
  }).catch(e => log("AGY stalled prompt check failed", s.id, e));
}

// Legacy AGY hosts suppress prompt_done when an inherited prompt ends while a
// newer local prompt is still open, and EngineProcess.whenIdle() can starve on
// a shared host while sibling sessions remain busy. Once the local prompt ends
// and AGY's own SQLite state confirms zero unfinished steps, committed user
// inputs, and an idle summary, clear the stale barrier without disturbing
// sibling RPCs.
function legacySessionIdle(store: Store, s: Session, started: number, check: LegacyPromptCheck): boolean {
  const index = join(store.agyDir, "conversation_summaries.db");
  if (!existsSync(s.dbPath) || !existsSync(index)) return false;
  const [stepsSnap, stepsImm] = withDbInfo(s.dbPath, db => {
    const row = db.prepare(`
      SELECT count(*) AS n,
             sum(status NOT IN (${[...DONE].join(",")})) AS active,
             sum(step_type = 14) AS user_steps
      FROM steps`).get() as { n: number; active: number | null; user_steps: number | null } | undefined;
    const last = db.prepare("SELECT step_type, status, step_payload FROM steps ORDER BY idx DESC LIMIT 1").get() as
      { step_type: number; status: number; step_payload?: Uint8Array } | undefined;
    return { row, last };
  }, 0);
  if (stepsImm || !stepsSnap.row || stepsSnap.row.n <= 0 || stepsSnap.row.active !== 0 || !stepsSnap.last) return false;
  if (check.minUserSteps > 0 && (stepsSnap.row.user_steps ?? 0) < check.minUserSteps) return false;
  const m = new Msg(stepsSnap.last.step_payload ?? new Uint8Array(0));
  const end = m.msg(5, 8);
  const stepTime = Math.max(
    m.int(5, 1, 1) + m.int(5, 1, 2) / 1e9,
    end.int(1) ? end.int(1) + end.int(2) / 1e9 : 0,
  );
  if (stepTime <= started || stepTime < check.startedAt - 1) return false;

  const [sumRow, sumImm] = withDbInfo(index, db => {
    const columns = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map(r => r.name));
    if (!columns.has("status") || !columns.has("not_fully_idle") || !columns.has("step_count")) return null;
    return db.prepare(`SELECT status AS state, not_fully_idle AS active, step_count AS n
      FROM conversation_summaries WHERE conversation_id=?`).get(s.id) as
      { state: unknown; active: unknown; n: unknown } | undefined;
  }, 0);
  if (sumImm || !sumRow || sumRow.state !== "CASCADE_RUN_STATUS_IDLE" || sumRow.active !== 0 || sumRow.n !== stepsSnap.row.n) {
    return false;
  }
  return descendantsIdle(store, s);
}

function hasLegacyPromptCheck(store: Store, sid: string): boolean {
  const pinned = store.pools.agyPinned.get(sid);
  if (pinned?.legacyPromptChecks.has(sid)) return true;
  for (const h of store.pools.agyByKey.values()) {
    if (h.legacyPromptChecks.size && h.legacyPromptChecks.has(sid)) return true;
  }
  for (const h of store.pools.agyDraining) {
    if (h.legacyPromptChecks.size && h.legacyPromptChecks.has(sid)) return true;
  }
  return false;
}

export function reconcileLegacyAdoptedPrompt(store: Store, s: Session, notifyDone = true): boolean {
  if (s.source !== "cli" || !hasLegacyPromptCheck(store, s.id)) return false;
  const host = store.hostAcpSync(s);
  if (!host || host.handingOff() || host.stopped || !host.ready.isOpen || host.hello?.inherited_prompt_done) return false;
  const started = host.activePrompts[s.id];
  const check = host.legacyPromptChecks.get(s.id);
  if (started === undefined || !check || check.doneAt === null) return false;
  if (s.inflight > 0 || s.loading || s.streaming || s.question || s.compacting || s.promptReceipt) return false;
  const quietSince = Math.max(check.doneAt, s.lastAgyUpdate);
  if (store.now() - quietSince < LEGACY_IDLE_GRACE_SEC) return false;
  try { s.readDb(); } catch { /* verified below via fresh SQLite snapshot */ }
  if (s.running || s.backgroundTasks.length > 0 || s.subagentsLive > 0) return false;
  if (check.minUserSteps > 0 && s.userSteps < check.minUserSteps) return false;
  const inFlightUser = s.pending.some(p => p.kind === "user" && !p.queued && !s.queue.includes(p) &&
    !s.sent.has(p.id) && !s.pendingCommitted(p));
  if (inFlightUser) return false;
  try {
    if (!legacySessionIdle(store, s, started, check)) return false;
  } catch (e) {
    if (isDbBusy(e)) return false;
    throw e;
  }
  if (!host.clearLegacyActivePrompt(s.id)) return false;
  log("cleared stale legacy adopted prompt after local completion", s.id);
  store.telemetry.record("legacy_adopted_cleared", { session: s.id });
  if (notifyDone) store.onAdoptedPromptDone(s.id);
  return true;
}
