import type { Board } from "./board";
import type { Row } from "./base";

export function stopAndClear(b: Board, a: Row, archiving: boolean, self: boolean) {
  const current = b.existing(a.name);
  if (current.working && !self) {
    b.link.send(current.machine, { type: "cancel", agent: current.name, session_id: current.session_id });
  }
  b.finishChat(current.name);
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
    "UPDATE agents SET working = 0, retries = 0, retry_at = 0, taken = NULL, turn_targets = '[]', holding_due = 0, holding_max = 0, turn_outcome = 'idle', turn_nudge_count = 0, turn_last_send_err = '', closed_turn = 0, local_busy = 0, recycle_pending = '', last_idle_at = ?, stopped_at = ?, delivered = ? WHERE name = ?",
    b.now(), b.now(), b.one("SELECT max(seq) AS seq FROM posts")?.seq ?? 0, current.name,
  );
  b.step(current.name, "system", null, archiving ? "Agent archived." : "Agent killed (turn stopped; subscriptions, scheduled wakes, and queued inputs cleared).", null);
  if (!archiving) b.names();
  return { ok: true as const, cleared: { subs, later, inbox } };
}
