// What runners report: hello, sessions, steps and the end of turns, and resuming turns a restart cut short.

import type { HubMessage, BoardMessage, Hello, OwnEnd, TurnEnd } from "@agentix/protocol";
import { carryUnread } from "./recycle";
import { activeTrigger, finishTrigger, retryableTrigger } from "./triggers";
import type { Board } from "./board";
import { buildReplyGateBounce, extractSentAtMessageId, stripHiddenBlocks } from "../messages";
import { cut, person, say } from "../text";
import { AUTO_RESUME_MAX, AUTO_RESUME_WINDOW, RETRY_BASE, RETRY_MAX, STOP_GRACE, type ReservedUserChat, type Row } from "./base";

/** Only the hub can attest to a real user input or a successful messaging call. */
export function progress(b: Board, a: Row, event: Extract<HubMessage, { type: "progress" }>["event"]): void {
  if (a.session_id && (event === "person" || a.turn_source === "person") && b.machineCap(a.machine, "progress")) {
    b.link.send(a.machine, { type: "progress", session: a.session_id, event });
  }
}

/** Reply Gate: when an agent ends a turn cleanly without calling `send_message(last_message=true)`
 *  or `no_reply_needed`, injects a bounce check (capped by wake source) so plain-text drafts are never silently dropped. */
export function maybeNudgeUnclosedTurn(b: Board, a: Row, stop: string): boolean {
  if (stop === "cancelled" || stop === "error") return false;
  if (Number(a.turn) > 0 && Number(a.closed_turn) === Number(a.turn)) return false;
  const outcome = String(a.turn_outcome || "idle");
  if (outcome !== "pending" && outcome !== "interim_sent") return false;
  if (!a.session_id || !b.link.connected(String(a.machine))) return false;
  const source = String(a.turn_source || "");
  const maxAsks = source === "person" ? b.policies.replyGateMax : Math.min(1, b.policies.replyGateMax);
  const nudges = Number(a.turn_nudge_count) || 0;
  if (nudges >= maxAsks) {
    b.sql.exec("UPDATE agents SET turn_outcome = 'not_given' WHERE name = ?", a.name);
    return false;
  }
  const lastErr = String(a.turn_last_send_err || "").trim();
  const kind = lastErr ? "reply_errored" : outcome === "interim_sent" ? "interim_sent" : "silent_turn";
  const bounce = buildReplyGateBounce(kind, person.name, lastErr);
  // Clear `taken` before sending the bounce so an undelivered bounce never rewinds already-consumed posts/inbox.
  b.sql.exec("UPDATE agents SET taken = NULL WHERE name = ?", a.name);
  const sent = b.link.send(String(a.machine), {
    type: "send", agent: a.name, turn: Number(a.turn) + 1, engine: a.engine, cwd: a.cwd, model: a.model,
    ...(a.repo ? { repo: a.repo } : {}),
    session_id: a.session_id, text: bounce, by: "board",
  });
  if (!sent) return false;
  b.sql.exec(
    "UPDATE agents SET working = 1, turn = turn + 1, stopped_at = 0, taken = NULL, closed_turn = 0, closed_at = NULL, turn_nudge_count = ?, turn_last_send_err = '' WHERE name = ?",
    nudges + 1, a.name,
  );
  b.step(String(a.name), "system", null, bounce, null);
  return true;
}

export function scopeStepKey(key: unknown, sessionId: unknown): string | null {
  if (key === undefined || key === null) return null;
  const raw = String(key);
  if (!raw) return null;
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (sid && raw.startsWith("h-") && raw.length > 2 && !raw.includes(":")) {
    return `h-${sid}:${raw.slice(2)}`;
  }
  return raw;
}

export function isRestartError(error: unknown): boolean {
  return String(error ?? "").trim().toLowerCase() === "agy restarted";
}

export function parseWindow(raw: unknown, now: number, windowMs: number): number[] {
  try {
    const parsed = JSON.parse(String(raw || "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.map(Number).filter((ts) => Number.isFinite(ts) && ts > now - windowMs);
  } catch {
    return [];
  }
}

export function parseResumes(raw: unknown, now: number): number[] {
  return parseWindow(raw, now, AUTO_RESUME_WINDOW);
}

export function restoreTaken(b: Board, agent: string, raw: unknown): void {
  const t = JSON.parse(String(raw));
  // Preserve only the restart notice and its delivery context. The original
  // input may have triggered external actions before the interruption.
  if (t.resume) {
    const { text, trigger, ...context } = t.resume;
    b.sql.exec("INSERT INTO inbox (agent, text, ts, private_wake, trigger_id, resume) VALUES (?, ?, ?, 1, ?, ?)",
      agent, text, b.now(), trigger, JSON.stringify(context));
    return;
  }
  b.sql.exec("UPDATE agents SET delivered = ? WHERE name = ?", t.delivered, agent);
  if (t.chatIds?.length) {
    const pending = new Set<number>(JSON.parse(b.agent(agent)!.pending_chat));
    for (const id of t.chatIds) pending.add(id);
    b.sql.exec("UPDATE agents SET pending_chat = ? WHERE name = ?", JSON.stringify([...pending]), agent);
  }
  if (Array.isArray(t.subs)) {
    for (const s of t.subs) {
      // A lifecycle change can retire a follow while this delivery is in flight.
      // Rewind cursors in place so a retry cannot recreate it or undo an explicit subscription.
      if (!s.once && !s.loopRemoved) {
        b.sql.exec(`UPDATE subscriptions SET since = ?, chat_since = ?, wakes = ?
          WHERE agent = ? AND channel = ? AND sender = ? AND created = ?`,
          s.since, s.chat_since ?? 0, s.wakes ?? "[]", agent, s.channel, s.sender ?? "", s.created);
        continue;
      }
      if (s.sender && b.agent(s.sender)?.archived_at) continue;
      b.sql.exec(
        "INSERT OR IGNORE INTO subscriptions (agent, channel, sender, since, chat_after, chat_since, chat_only, once, created, wakes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        agent, s.channel, s.sender ?? "", s.since ?? 0, s.chat_after ?? 0, s.chat_since ?? 0, s.chat_only ?? 0, s.once ? 1 : 0, s.created ?? b.now(), s.wakes ?? "[]",
      );
    }
  }
  for (const entry of t.inbox ?? []) {
    const text = typeof entry === "string" ? entry : String(entry?.text ?? "");
    const messageId = typeof entry === "object" && entry ? String(entry.message_id ?? "") : "";
    // Trigger turns take exactly one private input. Its ID lives on the durable turn snapshot.
    b.sql.exec("INSERT INTO inbox (agent, text, message_id, ts, private_wake, trigger_id) VALUES (?, ?, ?, ?, ?, ?)",
      agent, text, messageId, b.now(), entry?.private_wake ? 1 : 0, t.trigger_id ?? "");
  }
}

export function resumeNotice(reason: "runner_restart" | "agy_restart", attempt: number, limit = AUTO_RESUME_MAX): string {
  const engine = reason === "agy_restart";
  return say(
    `[agentix] 上一轮因${engine ? "引擎进程（agy/Claude）重启" : "机器或服务重启"}中途中断，系统已自动续跑（30 分钟内第 ${attempt}/${limit} 次）。请先核对重启前已完成到哪一步、避免重复发帖或重复执行对外操作，未完成的部分接着做完；若重启前刚好已做完，直接收尾即可。`,
    `[agentix] The last turn was cut short by ${engine ? "a restart of the engine process" : "a restart of the machine or service"} and resumes automatically (${attempt} of ${limit} within 30 minutes). First check how far it got before the restart, so that no post or outside action happens twice, then finish what is left; if it had already finished, just wrap up.`,
  );
}

/** Handles a turn cut short by a runner/machine restart or an engine (`agy restarted`) crash.
 *  Manually stopped turns are never resumed; exceeding AUTO_RESUME_MAX within AUTO_RESUME_WINDOW
 *  stops auto-resuming, records a visible error, and bounces back only to `turn_targets`. */
export function handleInterruptedTurn(b: Board, a: Row, reason: "runner_restart" | "agy_restart"): boolean {
  b.sql.exec("UPDATE agents SET working = 0, stopped_at = 0, turn_message_id = '' WHERE name = ?", a.name);
  if (Number(a.stopped_at) > 0) {
    finishTrigger(b, activeTrigger(a), "cancelled");
    b.finishChat(a.name);
    b.sql.exec("UPDATE agents SET turn_targets = '[]' WHERE name = ?", a.name);
    return false;
  }
  const now = b.now();
  const recent = parseResumes(a.resumes, now);
  const limit = b.policies.autoResumeMax;
  if (recent.length >= limit) {
    finishTrigger(b, activeTrigger(a), "interrupted");
    b.sql.exec("UPDATE agents SET turn_outcome = 'failed', resumes = ? WHERE name = ?", JSON.stringify(recent), a.name);
    const why = reason === "agy_restart" ? say("引擎进程重启", "an engine restart") : say("机器或服务重启", "a machine or service restart");
    const msg = limit === 0 ? say(
      `回合因${why}中断，自动续跑已关闭。请检查当前进度后手动继续。`,
      `The turn was cut short by ${why}. Automatic resume is disabled. Check progress and continue manually.`,
    ) : say(
      `回合因${why}中断，30 分钟内已自动续跑 ${limit} 次，已停止自动续跑。请检查当前进度后手动继续。`,
      `The turn was cut short by ${why} and already resumed ${limit} times within 30 minutes, so it no longer resumes on its own. Check its progress and continue by hand.`,
    );
    b.step(a.name, "system", null, msg, null);
    if (a.session_id && b.link.connected(a.machine)) {
      b.link.send(a.machine, { type: "error", session: a.session_id, text: msg });
    }
    b.bounceError(
      a,
      limit === 0 ? say(`${a.name} 的回合中断`, `${a.name}'s turn was interrupted`)
        : say(`${a.name} 的回合多次被中断`, `${a.name}'s turn was cut short again and again`),
      limit === 0 ? `@${a.name} ${msg}` : say(
        `@${a.name} 的回合因${why}中断，30 分钟内已达到自动续跑上限（${limit} 次），已停止自动续跑。请检查其进度后决定是否继续。`,
        `@${a.name}'s turn was cut short by ${why} and reached the limit of ${limit} automatic resumes within 30 minutes, so it stopped resuming. Check its progress and decide whether to continue.`,
      ),
    );
    return false;
  }
  b.finishChat(a.name);
  recent.push(now);
  // Only a restart resuming the same session keeps the original user request.
  b.sql.exec("UPDATE agents SET resumes = ?, turn_message_id = ? WHERE name = ?",
    JSON.stringify(recent), a.session_id ? a.turn_message_id : "", a.name);
  if (!a.session_id && a.taken) {
    restoreTaken(b, a.name, a.taken);
    b.step(a.name, "system", null, `Turn interrupted before session started (${reason}), retrying (${recent.length}/${limit}).`, null);
    return true;
  }
  if (!a.session_id) return false;
  b.step(a.name, "system", null, resumeNotice(reason, recent.length, limit), `resume:${now}:${a.turn}:${recent.length}`);
  return true;
}

/** An accepted immediate send can reach MCP before own_turn or the first transcript step.
 *  An older acknowledgement must never reopen a finished turn or replace a different one. */
export function acceptDirectInput(b: Board, reserved: ReservedUserChat, item?: Row): void {
  if (item?.kind !== "user" || item.queued || (item.message_id && item.message_id !== reserved.ref)) return;
  const idle = reserved.idle;
  if (!idle) {
    // Immediate steers can be marked behind the current output. A late receipt must
    // not unlock a subsequent close, or change the runner's ownership of this turn.
    if (reserved.closedAt != null && (!item.behind || item.turn_start === false)) {
      b.sql.exec("UPDATE agents SET closed_at = NULL, turn_source = 'person', turn_message_id = ? WHERE name = ? AND working != 0 AND closed_at = ?", reserved.ref, reserved.agentName, reserved.closedAt);
    }
    return;
  }
  if (item.behind) return;
  const a = b.agent(reserved.agentName);
  if (!a || a.session_id !== idle.sessionId || a.turn !== idle.turn || a.last_idle_at !== idle.lastIdleAt) return;
  if (!a.working) {
    startOwnTurn(b, a, reserved.ref);
  } else if (a.working === 2 && !a.turn_message_id && (a.turn_outcome === "pending" || a.closed_at != null)) {
    // own_turn arrived while the HTTP acknowledgement was in flight.
    b.sql.exec("UPDATE agents SET turn_message_id = ? WHERE name = ?", reserved.ref, a.name);
  }
  if (!a.working || (a.working === 2 && a.turn_outcome === "pending")) progress(b, a, "person");
}

function startOwnTurn(b: Board, a: Row, messageId = ""): void {
  const keepStop = Number(a.stopped_at) > 0 && b.now() - Number(a.stopped_at) < STOP_GRACE;
  b.sql.exec(
    "UPDATE agents SET working = 2, last_error = '', turn_message_id = ?, stopped_at = ?, closed_turn = 0, closed_at = NULL, turn_targets = '[]', turn_outcome = 'pending', turn_nudge_count = 0, turn_last_send_err = '', turn_source = 'person' WHERE name = ?",
    messageId, keepStop ? a.stopped_at : 0, a.name,
  );
}

/** A runner connected: remember what it offers, resume turns cut short by a restart, deliver what waited. */
export function hello(b: Board, machine: string, m: Hello): void {
  const caps = JSON.stringify({
    progress: Number(m.progress) || 0,
    messaging: Number(m.messaging) || 0,
    recycle: Number(m.recycle) || 0,
    message_id: Number(m.message_id) || 0,
  });
  b.sql.exec("UPDATE machines SET is_default = 0 WHERE name != ?", machine);
  b.sql.exec(
    "INSERT INTO machines (name, home, engines, seen, is_default, caps) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT (name) DO UPDATE SET home = excluded.home, engines = excluded.engines, seen = excluded.seen, is_default = 1, caps = excluded.caps",
    machine, m.home ?? "~", JSON.stringify(m.engines ?? {}), b.now(), caps,
  );
  const busyOnly = new Set<string>(m.busy ?? []);
  const ownSet = new Set<string>(m.own ?? []);
  const heldSet = Array.isArray(m.held) ? new Set<string>(m.held.map(String)) : null;
  // Skip the individual pump queries only when there is no possible input.
  // Keep the full pump for all interrupted turns, subscriptions (including
  // wildcards), inbox entries, mentions and pending handoffs or resumes.
  const pending = new Set(b.all("SELECT DISTINCT sender FROM posts WHERE chat_batch = -1").map(p => p.sender));
  const machineAgents = b.all(`SELECT a.*,
    (a.working != 0 OR a.pending_chat != '[]' OR a.name IN (SELECT agent FROM inbox)
      OR EXISTS (SELECT 1 FROM subscriptions WHERE agent = a.name)
      OR EXISTS (SELECT 1 FROM mentions m WHERE m.name = a.name AND m.seq > a.delivered)
      OR (SELECT key LIKE 'move:%' OR key LIKE 'resume:%' FROM steps WHERE agent = a.name ORDER BY step DESC LIMIT 1)
    ) AS needs_pump
    FROM agents a WHERE a.machine = ?`, machine);
  for (const a of machineAgents) {
    if (heldSet !== null) {
      const nextBusy = a.session_id && heldSet.has(String(a.session_id)) ? 1 : 0;
      if (Number(a.local_busy) !== nextBusy) {
        b.sql.exec("UPDATE agents SET local_busy = ? WHERE name = ?", nextBusy, a.name);
      }
    }
    let retrying = false;
    if (a.working === 1 && !busyOnly.has(a.name) && a.session_id && ownSet.has(a.session_id)) {
      b.sql.exec("UPDATE agents SET working = 2 WHERE name = ?", a.name);
    } else if ((a.working === 1 || a.working === 2) && !busyOnly.has(a.name) && !(a.session_id && ownSet.has(a.session_id))) {
      retrying = handleInterruptedTurn(b, a, "runner_restart");
    } else if (!a.working && pending.has(a.name)) {
      // The first MCP call may have reached the hub before the runner reported its active turn.
      if (busyOnly.has(a.name) || ownSet.has(a.session_id)) {
        b.sql.exec("UPDATE agents SET working = ? WHERE name = ?", busyOnly.has(a.name) ? 1 : 2, a.name);
      } else b.finishChat(a.name);
    }
    if (a.needs_pump) b.pump(a.name, retrying);
  }
  b.sql.exec(
    "DELETE FROM retired WHERE at <= ? AND (agent IS NULL OR agent NOT IN (SELECT name FROM agents))",
    b.now() - 7 * 86400_000,
  );
  b.names(machine);
}

export function receive(b: Board, machine: string, m: BoardMessage): void {
  if (m.type === "hello") return b.hello(machine, m);
  if (m.type === "titles") {
    // Ownership, the current session and the brief can all change after names was sent.
    b.sql.exec(`UPDATE agents SET brief_title = t.value FROM json_each(?) AS t
      WHERE machine = ? AND session_id = t.key AND brief_title = ''`, JSON.stringify(Object.fromEntries(m.entries)), machine);
    return;
  }
  if (m.type === "engines") {
    b.sql.exec("UPDATE machines SET engines = ? WHERE name = ?", JSON.stringify(m.engines), machine);
    return;
  }
  const a = m.agent ? b.agent(m.agent) : b.one("SELECT * FROM agents WHERE session_id = ? AND machine = ?", m.session_id, machine);
  if (!a || a.machine !== machine) return;
  if (m.type === "model") {
    const model = String(m.model ?? "");
    if (model === a.model || !b.machines()[machine]?.engines?.[a.engine]?.models.includes(model)) return;
    b.sql.exec("UPDATE agents SET model = ? WHERE name = ?", model, a.name);
    return;
  }
  if (m.type === "session_held") {
    b.sql.exec("UPDATE agents SET local_busy = ? WHERE name = ?", m.held ? 1 : 0, a.name);
    return;
  }
  if (m.type === "session_context") {
    const ctx = Number(m.context_used);
    if (Number.isFinite(ctx) && ctx >= 0) {
      b.sql.exec("UPDATE agents SET context_used = ? WHERE name = ?", Math.round(ctx), a.name);
    }
    return;
  }
  if (a.archived_at && (!m.agent || m.type === "turn_end")) {
    const reply = b.archiveReplies.get(a.session_id);
    if (reply && (m.type === "own_end" || (m.type === "turn_end" && m.turn === a.turn))) reply.closed = true;
    return;
  }
  // A direct turn reuses the last board turn number. Check ownership before
  // dispatching even a session-only frame, so a replay cannot open or end it.
  if (m.type === "turn_end" && (a.working !== 1 || m.turn !== a.turn)) return;
  if (!m.agent) {
    if (m.type === "own_end") {
      if (!a.working) return b.finishChat(a.name);
      if (a.working !== 2) return;
      if (!(m.stop === "error" && isRestartError(m.error))) {
        finishTrigger(b, activeTrigger(a), m.stop === "error" || m.stop === "cancelled" ? m.stop : "ok");
      }
      let retrying = false;
      let nudged = false;
      if (m.stop === "error" && isRestartError(m.error)) {
        retrying = handleInterruptedTurn(b, a, "agy_restart");
      } else {
        b.sql.exec("UPDATE agents SET working = 0, turn_message_id = '', stopped_at = 0, retries = 0, retry_at = 0, taken = NULL, turn_targets = '[]', recycle_pending = '' WHERE name = ?", a.name);
        recordTurnStats(b, String(a.name), m);
        const fresh = b.agent(a.name)!;
        if (m.stop !== "error" && m.stop !== "cancelled") {
          nudged = maybeNudgeUnclosedTurn(b, fresh, String(m.stop ?? "end_turn"));
        } else {
          b.sql.exec("UPDATE agents SET turn_outcome = ? WHERE name = ?", m.stop === "cancelled" ? "stopped" : "failed", a.name);
          if (m.stop === "error") {
            b.bounceError(a, `@${a.name}'s turn failed`, `@${a.name}'s turn failed: ${cut(String(m.error ?? "unknown error"), 300)}`);
          }
        }
      }
      if (!nudged) {
        b.finishChat(a.name);
        b.pump(a.name, retrying);
      }
      return;
    }
    // After closure, a trailing step may be a replay. Wait for step-key
    // deduplication and a real input before opening another own turn.
    if (!a.working && !(m.type === "step" && a.closed_at != null)) {
      if (m.adopted) {
        const keepStop = Number(a.stopped_at) > 0 && b.now() - Number(a.stopped_at) < STOP_GRACE;
        // Adopted turn (post-restart tail or trailing watch() pickup after an already-finished turn):
        // set working = 2 without arming Reply Gate. Reset stale 'answered'/'no_reply' from a prior
        // finished turn to 'idle' so a genuine new user step arriving mid-turn still arms Reply Gate
        // below (instead of being skipped by alreadyClosedInFlight), while preserving 'held'.
        const nextOutcome = a.turn_outcome === "held" ? "held" : "idle";
        b.sql.exec("UPDATE agents SET working = 2, turn_message_id = '', stopped_at = ?, turn_outcome = ? WHERE name = ?", keepStop ? a.stopped_at : 0, nextOutcome, a.name);
      } else {
        startOwnTurn(b, a);
      }
    }
    if (m.type === "own_turn" && a.working === 2 && a.turn_source === "person" && a.turn_message_id && a.turn_outcome === "pending") {
      progress(b, a, "person");
    }
    if (m.type !== "step") return;
  }
  if (m.type === "session") {
    const recycledFrom = typeof m.recycled_from === "string" && m.recycled_from && m.recycled_from !== m.session_id
      ? m.recycled_from
      : "";
    const changed = a.session_id !== m.session_id;
    if (recycledFrom) {
      const summary = String(a.recycle_pending || "").trim()
        || `Recycled idle conversation ${recycledFrom} to keep context lean.`;
      b.retireSession(recycledFrom, machine, String(a.name));
      b.sql.exec(
        "UPDATE agents SET session_id = ?, context_used = 0, local_busy = 0, recycle_pending = '', messaging_active = 1 WHERE name = ?",
        m.session_id, a.name,
      );
      if (a.session_id === recycledFrom) carryUnread(b, recycledFrom, m.session_id);
      b.step(a.name, "system", null, summary, `recycle:${recycledFrom}:${b.now()}`);
    } else {
      b.sql.exec(
        changed
          ? "UPDATE agents SET session_id = ?, context_used = 0, local_busy = 0, recycle_pending = '' WHERE name = ?"
          : "UPDATE agents SET session_id = ?, recycle_pending = '' WHERE name = ?",
        m.session_id, a.name,
      );
    }
    if (changed || recycledFrom) b.dress(a, machine, m.session_id);
    if (a.display_name) b.retitle(a.name);
    b.names();
  } else if (m.type === "step") {
    const text = String(m.text ?? "");
    const toolName = String(m.tool ?? "");
    const io = m.role === "tool" && m.tool_io;
    const preview = io && [
      io.input && `Input: ${io.input}`,
      io.exit_code !== undefined && `Exit code: ${io.exit_code}`,
      io.output && `Output:\n${io.output}`,
    ].filter(Boolean).join("\n");
    const inserted = b.step(a.name, m.role, m.tool ?? null, text, scopeStepKey(m.key, m.session_id ?? a.session_id), preview || null, m.turn_start !== false);
    if (inserted && m.role === "wake" && a.closed_at != null) {
      if (!m.agent && !a.working) startOwnTurn(b, a);
      // A local callback can arrive while the engine still holds the same prompt.
      b.sql.exec("UPDATE agents SET closed_at = NULL, closed_turn = 0, turn_outcome = 'idle', turn_source = 'board', turn_message_id = '' WHERE name = ?", a.name);
    } else if (inserted && m.role === "user") {
      const cleanUser = stripHiddenBlocks(text);
      if (b.isSystemInput(cleanUser)) return;
      // Direct turns can close before their opening transcript step arrives.
      const opener = a.working === 2 && a.turn_source === "person" && !a.turn_message_id && m.turn_start !== false;
      if (cleanUser.startsWith("/")) {
        // Slash commands have no chat post. Never carry an old citation into a steer.
        if (a.working && a.closed_at != null && !opener && !/^\/compact(?:\s|$)/i.test(cleanUser)) {
          b.sql.exec("UPDATE agents SET closed_at = NULL, turn_message_id = '', turn_source = 'board' WHERE name = ?", a.name);
        }
        return;
      }
      if (!m.agent && !a.working && a.closed_at != null) startOwnTurn(b, a);
      const explicitId = typeof m.message_id === "string" ? m.message_id.trim() : "";
      const existingId = explicitId || extractSentAtMessageId(text);
      const chatChannel = b.chatChannel(a);
      const triggerId = existingId && b.hasDirectUserPost(existingId, a)
        ? existingId : b.recordChat(person.id, chatChannel, cleanUser, [a.name], a.name);
      // Slide the quiet timer after this user message without extending the original deadline.
      const holdingDue = Number(a.holding_due) || 0;
      const holdingCap = Number(a.holding_max) || holdingDue;
      const nextHolding = holdingDue > 0 ? Math.min(holdingCap, b.now() + b.policies.holdingQuietMinutes * 60_000) : 0;
      // Do not overwrite an already-closed in-flight turn's outcome (prevents false Reply Gate bounce on a concurrent turn_end).
      const alreadyClosedInFlight = Number(a.working) > 0 && (a.turn_outcome === "answered" || a.turn_outcome === "no_reply");
      if (alreadyClosedInFlight) {
        // A new steer can use tools without bouncing the preceding reply on a concurrent
        // turn_end. A late transcript echo of the original direct input cannot reopen it.
        if (opener) {
          b.sql.exec("UPDATE agents SET turn_message_id = ?, holding_due = ? WHERE name = ?", triggerId, nextHolding, a.name);
        } else if (triggerId !== a.turn_message_id) {
          b.sql.exec("UPDATE agents SET closed_at = NULL, turn_source = 'person', turn_message_id = ?, holding_due = ? WHERE name = ?", triggerId, nextHolding, a.name);
        } else if (holdingDue > 0) b.sql.exec("UPDATE agents SET holding_due = ? WHERE name = ?", nextHolding, a.name);
      } else {
        b.sql.exec(
          "UPDATE agents SET closed_turn = 0, closed_at = NULL, turn_outcome = 'pending', turn_nudge_count = 0, turn_last_send_err = '', turn_source = 'person', turn_message_id = ?, holding_due = ? WHERE name = ?",
          triggerId, nextHolding, a.name,
        );
      }
      if (!alreadyClosedInFlight) progress(b, a, "person");
      if (nextHolding > 0) b.link.alarm?.(nextHolding);
    } else if (inserted && m.role === "tool" && (toolName === "ask_question" || toolName === "AskUserQuestion")) {
      if (a.turn_outcome === "pending") {
        progress(b, a, "held");
        b.sql.exec("UPDATE agents SET turn_outcome = 'held' WHERE name = ?", a.name);
      }
    } else if (inserted && a.turn_outcome === "held" && (m.role === "assistant" || (m.role === "tool" && toolName !== "ask_question" && toolName !== "AskUserQuestion"))) {
      progress(b, a, "resume");
      // The agent resumed generating/acting after ask_question was answered in the same turn: re-arm Reply Gate.
      b.sql.exec("UPDATE agents SET turn_outcome = 'pending' WHERE name = ?", a.name);
    }
  } else if (m.type === "turn_end") {
    let retrying = false;
    if (m.stop === "cancelled") b.finishChat(a.name);
    const trigger = activeTrigger(a);
    // Routine delivery failures count toward the breaker. Accepted events and
    // breaker notices still need delivery when the runner refused the turn.
    if (m.stop === "error" && m.undelivered && a.taken && (!trigger || retryableTrigger(b, trigger))) {
      b.sql.exec("UPDATE agents SET working = 0, taken = NULL, turn_message_id = '', stopped_at = 0, recycle_pending = '' WHERE name = ?", a.name);
      restoreTaken(b, a.name, a.taken);
      const retries = Number(a.retries) + 1;
      const error = cut(String(m.error ?? "unknown error"), 300);
      if (retries > RETRY_MAX) {
        b.sql.exec("UPDATE agents SET turn_outcome = 'failed', retries = 0, retry_at = 0 WHERE name = ?", a.name);
        const errMsg = `Not delivered after ${RETRY_MAX} tries, stopped retrying: ${error}`;
        b.step(a.name, "system", null, errMsg, null);
        if (a.session_id && b.link.connected(a.machine)) {
          b.link.send(a.machine, { type: "error", session: a.session_id, text: errMsg });
        }
        b.bounceError(
          a,
          say(`${a.name} 的输入送不进去`, `${a.name} could not be given its input`),
          `@${a.name} could not be given its input after ${RETRY_MAX} tries and stopped retrying; it is kept and goes with the next post to it: ${error}`,
        );
      } else {
        const at = b.now() + RETRY_BASE * 2 ** (retries - 1);
        b.sql.exec("UPDATE agents SET retries = ?, retry_at = ? WHERE name = ?", retries, at, a.name);
        if (retries === 1) b.step(a.name, "system", null, `Not delivered, sending again shortly: ${error}`, null);
        b.finishChat(a.name);
        b.link.alarm?.(at);
        return;
      }
      return;
    }
    if (trigger && !(m.stop === "error" && isRestartError(m.error))) {
      finishTrigger(b, trigger, m.stop === "error" || m.stop === "cancelled" ? m.stop : "ok");
    }
    if (Number(a.retries) || Number(a.retry_at)) b.sql.exec("UPDATE agents SET retries = 0, retry_at = 0 WHERE name = ?", a.name);
    if (m.stop === "error" && isRestartError(m.error)) {
      b.sql.exec("UPDATE agents SET recycle_pending = '' WHERE name = ?", a.name);
      retrying = handleInterruptedTurn(b, a, "agy_restart");
    } else if (m.stop === "error") {
      b.sql.exec("UPDATE agents SET turn_outcome = 'failed', working = 0, turn_message_id = '', stopped_at = 0, taken = NULL, recycle_pending = '' WHERE name = ?", a.name);
      recordTurnStats(b, String(a.name), m);
      const errText = `Turn failed: ${m.error ?? "unknown error"}`;
      b.step(a.name, "system", null, errText, null);
      if (a.session_id && b.link.connected(a.machine)) {
        b.link.send(a.machine, { type: "error", session: a.session_id, text: errText });
      }
      b.bounceError(
        a,
        say(`${a.name} 的回合失败`, `${a.name}'s turn failed`),
        `@${a.name}'s turn failed and what it was given was not resent: ${cut(String(m.error ?? "unknown error"), 300)}`,
      );
    } else {
      b.sql.exec("UPDATE agents SET working = 0, turn_message_id = '', stopped_at = 0, taken = NULL, turn_targets = '[]', recycle_pending = '' WHERE name = ?", a.name);
      recordTurnStats(b, String(a.name), m);
      const fresh = b.agent(a.name)!;
      if (m.stop !== "cancelled") {
        const nudged = maybeNudgeUnclosedTurn(b, fresh, String(m.stop ?? "end_turn"));
        if (nudged) return;
        b.finishChat(a.name);
      } else {
        b.sql.exec("UPDATE agents SET turn_outcome = 'stopped' WHERE name = ?", a.name);
      }
    }
    b.pump(a.name, retrying);
  }
}

/** Record end-of-turn idle timestamp and optional context size (`local_busy` is driven exclusively by `hello.held`
 *  and `session_held` to avoid cross-thread out-of-order races). */
export function recordTurnStats(b: Board, name: string, m: OwnEnd | TurnEnd): void {
  const now = b.now();
  const sets = ["last_idle_at = ?"];
  const args: unknown[] = [now];
  if (m.context_used !== undefined && m.context_used !== null) {
    const ctx = Number(m.context_used);
    if (Number.isFinite(ctx) && ctx >= 0) {
      sets.push("context_used = ?");
      args.push(Math.round(ctx));
    }
  }
  args.push(name);
  b.sql.exec(`UPDATE agents SET ${sets.join(", ")} WHERE name = ?`, ...args);
}
