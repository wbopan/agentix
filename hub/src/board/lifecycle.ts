import type { Board } from "./board";
import { refuse, type Row } from "./base";
import { releaseChat } from "./chat";
import { writePin } from "./pins";

export function archive(b: Board, a: Row, self: boolean) {
  if (a.name === b.link.homeAgent?.()) refuse("cannot archive home");
  if (b.userRecycling.has(a.name)) refuse("wait for the current recycle to finish before archiving");
  return stopWork(b, a, true, self);
}

export function kill(b: Board, a: Row) {
  return stopWork(b, a, false, false);
}

// A self-archive can precede or follow send_message. Only the closing turn may
// finish delivery, once, without making an archived session badge-eligible.
// This short-lived exception deliberately fails closed across hub restarts.
export function archiveReply(b: Board, a: Row) {
  const reply = b.archiveReplies.get(a.session_id);
  if (!reply) return;
  if (reply.archivedAt === a.archived_at && b.now() - reply.archivedAt < 300_000) return reply;
  b.archiveReplies.delete(a.session_id);
}

export function takeArchiveReply(b: Board, machine: string, sid: string, id?: string): boolean {
  if (!id || !b.archiveReplies.has(sid)) return false;
  const a = b.bySession(sid);
  if (!a || a.machine !== machine) return false;
  const reply = archiveReply(b, a);
  if (!reply || reply.delivered || reply.id !== id) return false;
  reply.delivered = true;
  return true;
}

function stopWork(b: Board, a: Row, archiving: boolean, self: boolean) {
  const current = b.existing(a.name);
  const eligible = archiving && self && current.working && current.session_id && b.notifiable(current);
  // Each send_message adds one pending chat post and one head, even
  // when it splits into multiple bubbles. Limit to this turn before
  // filtering out quiet follow-ups so an older turn cannot qualify.
  const last = eligible ? b.one(`SELECT head_id FROM (
    SELECT head_id, notify, seq FROM user_messages WHERE agent = ? AND seq_in_batch = 0
    ORDER BY seq DESC LIMIT (SELECT count(*) FROM posts WHERE sender = ? AND chat_batch = -1)
  ) WHERE notify = 1 ORDER BY seq DESC LIMIT 1`, current.name, current.name) : undefined;
  const archivedAt = archiving ? b.now() : 0;
  const write = () => {
    const wake = releaseChat(b, current.name);
    const result = clearWork(b, current, archiving);
    if (!archiving) return { result, wake, publish: () => b.names() };
    b.sql.exec("UPDATE agents SET archived_at = ? WHERE name = ?", archivedAt, current.name);
    return { result, wake, publish: writePin(b, current.name, "none") };
  };
  const { result, wake, publish } = b.link.transaction ? b.link.transaction(write) : write();
  if (eligible) {
    b.archiveReplies.set(current.session_id, { archivedAt, id: last?.head_id });
  }
  // Cancellation, subscriber wakes and pin broadcasts cannot be rolled back.
  if (current.working && !self) {
    b.link.send(current.machine, { type: "cancel", agent: current.name, session_id: current.session_id });
  }
  for (const name of wake) b.pump(name);
  publish();
  return result;
}

function clearWork(b: Board, current: Row, archiving: boolean) {
  const subs = Number(b.one("SELECT count(*) AS n FROM subscriptions WHERE agent = ?", current.name)?.n) || 0;
  const later = Number(b.one("SELECT count(*) AS n FROM later WHERE sender = ?", current.name)?.n) || 0;
  const inbox = Number(b.one("SELECT count(*) AS n FROM inbox WHERE agent = ?", current.name)?.n) || 0;
  b.sql.exec("DELETE FROM inbox WHERE trigger_id IN (SELECT 'alert:' || id FROM routines WHERE agent=?)", current.name);
  b.sql.exec("UPDATE routines SET enabled=0, next_run_at=NULL, last_status=CASE WHEN last_status='pending' THEN 'cancelled' ELSE last_status END WHERE agent=?", current.name);
  b.sql.exec("UPDATE webhooks SET enabled=0 WHERE agent=?", current.name);
  b.sql.exec("DELETE FROM ci_watches WHERE agent = ?", current.name);
  // Retain only already-released replies for busy/offline followers. They remain
  // subscription deliveries, never direct mentions or authority to cite the user.
  for (const row of b.all(`SELECT s.agent, json_group_array(DISTINCT p.seq) AS ids, a.pending_chat
      FROM subscriptions s JOIN agents a ON a.name = s.agent JOIN posts p ON p.sender = s.sender
      WHERE s.sender = ? AND s.agent != s.sender AND (s.channel = '*' OR s.channel = p.channel)
        AND p.chat_batch > 0 AND p.chat_batch > s.chat_since AND p.seq > s.chat_after
      GROUP BY s.agent`, current.name)) {
    const ids = [...JSON.parse(row.pending_chat), ...JSON.parse(row.ids)];
    b.sql.exec("UPDATE agents SET pending_chat = ? WHERE name = ?", JSON.stringify(ids), row.agent);
  }
  b.sql.exec("DELETE FROM subscriptions WHERE agent = ? OR sender = ?", current.name, current.name);
  // Several parents may share a channel. Retire all automatic user follows
  // together when the last member leaves, including namesake conversations.
  const channel = b.chatChannel(current);
  b.sql.exec(`DELETE FROM subscriptions WHERE channel = ? AND spawn_user = 1
    AND NOT EXISTS (SELECT 1 FROM agents WHERE archived_at = 0 AND name != ?
      AND coalesce(nullif(channel, ''), name) = ?)`, channel, current.name, channel);
  b.sql.exec("DELETE FROM later WHERE sender = ?", current.name);
  // A draft removed from the queue was never given to its sender. A dispatched
  // draft may already have been sent, so leave that outcome to the owner.
  if (inbox) b.sql.exec(`UPDATE draft_receipts SET status='cancelled' WHERE id IN (
    SELECT d.id FROM draft_delivery d JOIN user_messages u ON u.id=d.id
    JOIN inbox i ON i.message_id=d.message_ref AND i.agent=u.agent
    WHERE i.agent=? AND d.status='sending')`, current.name);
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
    "UPDATE agents SET working = 0, turn_message_id = '', retries = 0, retry_at = 0, pending_chat = '[]', taken = NULL, turn_targets = '[]', holding_due = 0, holding_max = 0, turn_outcome = 'idle', turn_nudge_count = 0, turn_last_send_err = '', closed_turn = 0, local_busy = 0, recycle_pending = '', last_idle_at = ?, stopped_at = ?, delivered = ? WHERE name = ?",
    b.now(), b.now(), b.one("SELECT max(seq) AS seq FROM posts")?.seq ?? 0, current.name,
  );
  b.step(current.name, "system", null, archiving ? "Agent archived." : "Agent killed (turn stopped; subscriptions, scheduled wakes, and queued inputs cleared).", null);
  return { ok: true as const, cleared: { subs, later, inbox } };
}
