import { CI_PREFIX } from "./ci";
import { api, parseOr, Routine, Webhook } from "@agentix/protocol";
import { CronExpressionParser } from "cron-parser/dist/CronExpressionParser.js";
import type { Board } from "./board";
import { refuse, type Row } from "./base";
import { SCHEDULED } from "./schema";
import { reserved } from "./home";

export type Kind = "routines" | "webhooks";

function next(cron: string, timezone: string, now: number): number {
  const fields = cron.split(/\s+/);
  const numeric = (field: string) => /^[0-9*,/-]+$/.test(field);
  if (fields.length !== 5 || !fields.slice(0, 3).every(numeric)
    || !numeric(fields[3].replace(/jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec/gi, "1"))
    || !numeric(fields[4].replace(/sun|mon|tue|wed|thu|fri|sat/gi, "1"))) refuse("Expected five standard cron fields");
  try {
    return CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(now) }).next().getTime();
  } catch { return refuse("Invalid cron or timezone"); }
}

export function target(b: Board, name: string) {
  const a = b.agent(name);
  return a?.session_id && !a.archived_at && !reserved(b, a) ? a : undefined;
}

// Keep trigger wakes isolated from direct input, other timers and each other.
// Only a single trigger can own the result of a turn.
function privateBatch(inbox: Row[]) {
  const trigger = inbox.findIndex(r => r.trigger_id);
  return trigger < 0 ? inbox : inbox.slice(0, trigger || 1);
}

export function enqueue(b: Board, agent: string, id: string, text: string) {
  b.sql.exec("INSERT INTO inbox(agent, text, ts, private_wake, trigger_id) VALUES (?, ?, ?, 1, ?)",
    agent, text.replace(/<(\/?cited)(?=[\s>])/gi, "&lt;$1"), b.now(), id);
}

function result(b: Board, id: string, status: string) {
  const row = b.one("SELECT * FROM routines WHERE id=? AND last_status='pending'", id);
  if (!row) return;
  const failures = status === "ok" ? 0 : row.consecutive_failures + 1;
  const trip = failures >= 3 ? 1 : 0;
  b.sql.exec(`UPDATE routines SET last_status=?, consecutive_failures=?,
    enabled=CASE WHEN ? THEN 0 ELSE enabled END, next_run_at=CASE WHEN ? THEN NULL ELSE next_run_at END WHERE id=?`,
    status, failures, trip, trip, id);
  if (!trip && row.at && row.enabled && row.next_run_at) b.link.alarm?.(row.next_run_at);
  if (failures === 3) enqueue(b, row.agent, "alert:" + id,
    `Routine ${id} paused after 3 consecutive failures (last: ${status}). Check the cause before resuming.`);
}

// A deletion or resume may race a runner's negative acknowledgement.
export function retryableTrigger(b: Board, id: string) {
  if (id.startsWith("alert:")) {
    return !!b.one("SELECT 1 FROM routines WHERE id=? AND enabled=0 AND consecutive_failures>=3", id.slice(6));
  }
  return id.startsWith("h_") && !!b.one("SELECT 1 FROM webhooks WHERE id=?", id);
}

export function activeTrigger(a: Row): string {
  return a.taken ? JSON.parse(a.taken).trigger_id || "" : "";
}

export function finishTrigger(b: Board, id: string, status: string) {
  if (id.startsWith("r_")) b.atomic(() => result(b, id, status));
  if (id.startsWith("h_")) b.sql.exec("UPDATE webhooks SET last_status=? WHERE id=?", status, id);
}

function run(b: Board, row: Row, scheduled: boolean) {
  const now = b.now();
  if (!scheduled && row.last_status === "pending") refuse("Routine already pending");
  b.atomic(() => {
    let invalid = false;
    if (scheduled) {
      let due: number | null = null;
      if (row.cron) {
        try { due = next(row.cron, row.timezone, now); }
        catch { invalid = true; due = now + 60_000; }
      }
      b.sql.exec("UPDATE routines SET enabled=?,next_run_at=? WHERE id=?", due ? 1 : 0, due, row.id);
    }
    if (row.last_status === "pending") return; // coalesce overlapping ticks
    b.sql.exec("UPDATE routines SET last_status='pending',last_run_at=? WHERE id=?", now, row.id);
    if (invalid) return result(b, row.id, "invalid schedule");
    const a = target(b, row.agent);
    if (!a) return result(b, row.id, "unavailable");
    // A restored alarm can fire before runner hello. Keep scheduled input durable.
    if (!scheduled && !b.link.connected(a.machine)) return result(b, row.id, "offline");
    enqueue(b, row.agent, row.id, `Routine ${row.id}\n\n${row.text}`);
  });
  b.pump(row.agent);
}

export function runDue(b: Board, now: number) {
  for (const r of b.all(`SELECT * FROM routines WHERE ${SCHEDULED} AND next_run_at<=? ORDER BY next_run_at`, now)) run(b, r, true);
}

function token() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function manage(b: Board, kind: Kind, raw: Row, caller?: string) {
  const cmd = parseOr(api.TriggerCommand, raw, refuse);
  const { action } = cmd;
  const routine = kind === "routines";
  const project = (r: Row) => (routine ? Routine : Webhook).parse({ ...r, enabled: !!r.enabled });
  const agent = cmd.agent ?? caller;
  if (caller && caller !== agent) refuse("Manage your own triggers only");
  if (action === "list") {
    const rows = agent ? b.all(`SELECT * FROM ${kind} WHERE agent=? ORDER BY id`, agent) : b.all(`SELECT * FROM ${kind} ORDER BY agent,id`);
    return { [kind]: rows.map(project) };
  }
  const creating = action === "create";
  if (creating && cmd.id) refuse("IDs are assigned by the hub");
  const id = creating ? (routine ? "r_" : "h_") + crypto.randomUUID() : cmd.id ?? refuse("Missing id");
  const read = () => b.one(`SELECT * FROM ${kind} WHERE id=?`, id) ?? refuse("Unknown trigger");
  const old = creating ? undefined : read();
  const owner = old?.agent ?? agent ?? refuse("Missing agent");
  if (agent && owner !== agent) refuse("Trigger belongs to another agent");
  if (action === "delete") {
    b.atomic(() => {
      if (!routine) b.sql.exec("DELETE FROM webhook_receipts WHERE hook=?", id);
      b.sql.exec(`DELETE FROM ${kind} WHERE id=?`, id);
      b.sql.exec("DELETE FROM inbox WHERE trigger_id IN (?,?)", id, "alert:" + id);
    });
    return { deleted: id };
  }
  if (action === "run") {
    if (!routine) refuse("Only routines support Run Now");
    if (!target(b, owner)) refuse("An existing unarchived agent session is required");
    run(b, old!, false);
    return project(read());
  }
  if (action === "rotate") {
    if (routine || caller) refuse("Rotate webhook secrets through the authenticated HTTP API");
    const secret = token();
    b.sql.exec("UPDATE webhooks SET token=? WHERE id=?", secret, id);
    return { ...project(read()), token: secret };
  }
  const enabled = action === "pause" ? false : action === "resume" ? true : cmd.enabled ?? (creating || !!old?.enabled);
  if ((creating || enabled) && !target(b, owner)) refuse("An existing unarchived agent session is required");
  if (!routine) {
    if (cmd.text || cmd.cron || cmd.at || cmd.timezone) refuse("Schedule fields are only valid for routines");
    if (creating) {
      const secret = token();
      b.sql.exec("INSERT INTO webhooks(id,agent,token,enabled) VALUES(?,?,?,?)", id, owner, secret, Number(enabled));
      // MCP results can become transcript steps. Issue credentials only over authenticated HTTP.
      return caller ? { ...project(read()), issue_token: `POST /v1/webhooks/${id}/rotate` } : { ...project(read()), token: secret };
    }
    b.sql.exec("UPDATE webhooks SET enabled=? WHERE id=?", Number(enabled), id);
  } else {
    if (old?.last_status === "pending" && (cmd.at || cmd.cron || cmd.timezone)) {
      refuse("Wait for the pending run to finish before replacing its schedule");
    }
    if (cmd.cron && cmd.at) refuse("Specify only one schedule");
    const text = cmd.text ?? old?.text ?? refuse("Missing text");
    const cron = cmd.cron ?? (cmd.at ? null : old?.cron ?? null);
    const at = cmd.at ? (typeof cmd.at === "number" ? cmd.at : Date.parse(cmd.at)) : cmd.cron ? null : old?.at ?? null;
    const zone = cmd.timezone ?? old?.timezone ?? "UTC";
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); }
    catch { refuse("Invalid timezone"); }
    const now = b.now();
    if (!cron && !at) refuse("Specify cron or at");
    if (at && (enabled || cmd.at) && (at <= now || !Number.isFinite(new Date(at).getTime()))) refuse("Set a future timestamp");
    const due = cron ? next(cron, zone, now) : at;
    const deadline = enabled ? (old?.enabled && !cmd.cron && !cmd.at && !cmd.timezone ? old.next_run_at : due) : null;
    b.atomic(() => {
      b.sql.exec(`INSERT INTO routines(id,agent,text,cron,at,timezone,enabled,next_run_at) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET text=excluded.text,cron=excluded.cron,at=excluded.at,timezone=excluded.timezone,
        consecutive_failures=CASE WHEN enabled=0 AND excluded.enabled=1 THEN 0 ELSE consecutive_failures END,
        enabled=excluded.enabled,next_run_at=excluded.next_run_at`, id, owner, text, cron, at, zone, Number(enabled), deadline);
      if (enabled && !old?.enabled) b.sql.exec("DELETE FROM inbox WHERE trigger_id=?", "alert:" + id);
    });
    if (deadline) b.link.alarm?.(deadline);
  }
  return project(read());
}

export function deliveryFailed(b: Board, input: Row) {
  if (!input.trigger_id.startsWith("r_")) return;
  b.atomic(() => {
    b.sql.exec("DELETE FROM inbox WHERE id=?", input.id);
    result(b, input.trigger_id, "undelivered");
  });
}

export function inputs(b: Board, name: string) {
  // Deliver direct input first. CI and scheduled wakes must not inherit a user's message id.
  const inbox = b.all("SELECT id, text, message_id, private_wake, trigger_id FROM inbox WHERE agent = ? ORDER BY id", name);
  const nonTimers = inbox.filter(d => !d.private_wake);
  const input = nonTimers.filter(d => !String(d.text).startsWith(CI_PREFIX));
  const privateWake = inbox.length > 0 && !nonTimers.length;
  const ciWake = nonTimers.length > 0 && !input.length;
  const direct = privateWake ? privateBatch(inbox) : ciWake ? nonTimers : input;
  return { direct, privateWake, ciWake };
}
