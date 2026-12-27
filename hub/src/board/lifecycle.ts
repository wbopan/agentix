import type { Board } from "./board";
import { refuse, type Row } from "./base";
import { writePin } from "./pins";

export function archive(b: Board, a: Row, self: boolean) {
  if (a.name === b.link.homeAgent?.()) refuse("cannot archive home");
  if (b.userRecycling.has(a.name)) refuse("wait for the current recycle to finish before archiving");
  const current = b.existing(a.name);
  const write = () => {
    const result = clearWork(b, current, true);
    b.sql.exec("UPDATE agents SET archived_at = ? WHERE name = ?", b.now(), current.name);
    return { result, publish: writePin(b, current.name, "none") };
  };
  const { result, publish } = b.link.transaction ? b.link.transaction(write) : write();
  // Cancellation, subscriber wakes and pin broadcasts cannot be rolled back.
  stopTurn(b, current, self);
  publish();
  return result;
}

export function kill(b: Board, a: Row) {
  const current = b.existing(a.name);
  stopTurn(b, current, false);
  const result = clearWork(b, current, false);
  b.names();
  return result;
}

function stopTurn(b: Board, current: Row, self: boolean) {
  if (current.working && !self) {
    b.link.send(current.machine, { type: "cancel", agent: current.name, session_id: current.session_id });
  }
  b.finishChat(current.name);
}

function clearWork(b: Board, current: Row, archiving: boolean) {
  const subs = Number(b.one("SELECT count(*) AS n FROM subscriptions WHERE agent = ?", current.name)?.n) || 0;
  const later = Number(b.one("SELECT count(*) AS n FROM later WHERE sender = ?", current.name)?.n) || 0;
  const inbox = Number(b.one("SELECT count(*) AS n FROM inbox WHERE agent = ?", current.name)?.n) || 0;
  b.sql.exec("DELETE FROM ci_watches WHERE agent = ?", current.name);
  b.sql.exec("DELETE FROM subscriptions WHERE agent = ?", current.name);
  b.sql.exec("DELETE FROM later WHERE sender = ?", current.name);
  b.sql.exec("DELETE FROM inbox WHERE agent = ?", current.name);
  // Keep another sender's scheduled post and other recipients, but do not let a
  // pre-archive timer wake this agent after it has reopened.
  if (archiving) {
    for (const row of b.all("SELECT id, recipients FROM later")) {
      const targets: string[] = JSON.parse(row.recipients);
      const kept = targets.filter(ref => b.find(ref.replace(/^@/, "").trim())?.name !== current.name);
      if (kept.length !== targets.length) {
        b.sql.exec("UPDATE later SET recipients = ? WHERE id = ?", JSON.stringify(kept), row.id);
      }
    }
  }
  b.sql.exec(
    "UPDATE agents SET working = 0, turn_message_id = '', retries = 0, retry_at = 0, taken = NULL, turn_targets = '[]', holding_due = 0, holding_max = 0, turn_outcome = 'idle', turn_nudge_count = 0, turn_last_send_err = '', closed_turn = 0, local_busy = 0, recycle_pending = '', last_idle_at = ?, stopped_at = ?, delivered = ? WHERE name = ?",
    b.now(), b.now(), b.one("SELECT max(seq) AS seq FROM posts")?.seq ?? 0, current.name,
  );
  b.step(current.name, "system", null, archiving ? "Agent archived." : "Agent killed (turn stopped; subscriptions, scheduled wakes, and queued inputs cleared).", null);
  return { ok: true as const, cleared: { subs, later, inbox } };
}
