// Agent replies have two orders. A user message can overtake an open reply, and peers can
// finish out of order. chat_after bounds original post ids, chat_since tracks released batches.
import type { Board } from "./board";
import { PAGE, type Row } from "./base";
import { person } from "../text";

// Allow a local runner to report own_turn after the first tool call. Only idle orphans expire.
export const CHAT_GRACE = 10_000;

export function flushIdle(b: Board, now: number): number | null {
  let next: number | null = null;
  for (const row of b.all(`SELECT p.sender, min(p.ts) AS ts FROM posts p JOIN agents a ON a.name = p.sender
      WHERE p.chat_batch = -1 AND a.working = 0 GROUP BY p.sender`)) {
    const at = Number(row.ts) + CHAT_GRACE;
    if (at <= now) b.finishChat(row.sender);
    else next = Math.min(next ?? at, at);
  }
  return next;
}

export function matchesChat(s: Row, p: Row): boolean {
  return p.sender !== s.agent && (s.channel === p.channel || s.channel === "*") && (!s.sender || s.sender === p.sender)
    && p.seq > s.chat_after && p.chat_batch > s.chat_since;
}

/** Collect completed turns across subscriptions, counting a whole turn as one unit for pagination. */
export function nextChat(b: Board, name: string, subs: Row[], pending: Set<number>): Row[] {
  const eligible = subs.filter(s => s.sender !== person.id && s.sender !== name);
  const batches = new Set<number>();
  if (pending.size) {
    for (const row of b.all("SELECT DISTINCT chat_batch FROM posts WHERE seq IN (SELECT value FROM json_each(?))",
      JSON.stringify([...pending]))) batches.add(row.chat_batch);
  }
  for (const s of eligible) {
    const where = ["chat_batch > 0", "chat_batch > ?", "seq > ?", "sender != ?"];
    const args: unknown[] = [s.chat_since, s.chat_after, name];
    if (s.channel !== "*") { where.push("channel = ?"); args.push(s.channel); }
    if (s.sender) { where.push("sender = ?"); args.push(s.sender); }
    const ids = b.all(`SELECT DISTINCT chat_batch FROM posts WHERE ${where.join(" AND ")} ORDER BY chat_batch LIMIT ?`, ...args, PAGE);
    for (const row of ids) batches.add(row.chat_batch);
  }
  if (!batches.size) return [];
  const ids = [...batches].sort((a, b) => a - b).slice(0, PAGE);
  // Older chat posts stored their decision id in the title. Join this exact
  // delivery so an unreleased card from a newer turn cannot leak into it.
  const rows = b.all(`SELECT p.*, d.message_id AS open_decision FROM posts p
      LEFT JOIN decisions d ON d.message_id=coalesce(p.decision_id,p.title) AND d.owner=p.sender AND d.status='open'
      WHERE p.chat_batch>0 AND p.chat_batch IN (SELECT value FROM json_each(?)) ORDER BY p.seq`, JSON.stringify(ids))
    .filter(p => pending.has(p.seq) || eligible.some(s => matchesChat(s, p)));
  const seen = new Set<string>();
  for (const row of rows) {
    row.title = "";
    if (seen.has(row.sender)) continue;
    seen.add(row.sender);
    row.user_chat_at = b.one(`SELECT p.ts FROM mentions m JOIN posts p ON p.seq=m.seq
      WHERE m.name=? AND p.sender=? AND p.channel=? ORDER BY m.seq DESC LIMIT 1`,
      row.sender, person.id, row.channel)?.ts;
  }
  return rows;
}

/** Make replies eligible before posting an error so a direct error report and its partial work travel together. */
export function releaseChat(b: Board, sender: string): Set<string> {
  const wake = new Set<string>();
  const pending = b.all("SELECT DISTINCT channel FROM posts WHERE sender = ? AND chat_batch = -1", sender);
  if (pending.length) {
    b.sql.exec("UPDATE posts SET chat_batch = ? WHERE sender = ? AND chat_batch = -1", b.latestChatBatch() + 1, sender);
    for (const p of pending) {
      for (const s of b.all(`SELECT agent FROM subscriptions WHERE (channel = ? OR channel = '*')
        AND (sender = '' OR sender = ?) AND agent != ?`, p.channel, sender, sender)) wake.add(s.agent);
    }
  }
  // A direct report stays a mention even when the spawner has since unsubscribed.
  const report = b.one(`SELECT a.name FROM agents w JOIN agents a ON a.name = w.spawned_by
    JOIN mentions m ON m.name = a.name AND m.seq > a.delivered JOIN posts p ON p.seq = m.seq
    WHERE w.name = ? AND p.sender = w.name LIMIT 1`, sender);
  if (report) wake.add(report.name);
  return wake;
}
