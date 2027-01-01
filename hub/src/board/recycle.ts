// Handoffs and recycling: what a fresh conversation is told about the one it replaces, and when a cold one is replaced.

import { reserved } from "./home";
import type { Board } from "./board";
import { ablation } from "../ablation";
import { stripHiddenBlocks, wrapHandoff } from "../messages";
import { person, sameEngineFamily, say, stamp } from "../text";
import { MAX_TURN_REPLIES, MAX_TURN_TOOLS, ManualRecycleError, refuse, type Row, type UserRecyclePlan } from "./base";
import * as format from "./format";

export function shouldRecycle(b: Board, idleMs: number, used: number): boolean {
  const { recycleEnabled, recycleIdleMinutes, recycleTokens } = b.policies;
  return recycleEnabled && idleMs >= recycleIdleMinutes * 60_000 && used >= recycleTokens;
}

const ROLE_NAMES = "everything|orchestrate|worker|monitor|memory-maintainer|swarm-maintainer|notes-maintainer";
const ROLE_SKILL_RE = new RegExp(`\\b(?:[a-z0-9_-]+:)?(${ROLE_NAMES})\\b`, "i");
const INSTALLED_ROLE_PATH_RE = new RegExp(
  `(?:^|[\\s"'(\\[=:])(?:~|/home/[^/\\s"'()\\[\\],{}]+|/Users/[^/\\s"'()\\[\\],{}]+|/root)/(?:\\.gemini|\\.claude|\\.codex|\\.agy-accounts/[^/\\s"'()\\[\\],{}]+/\\.gemini)/(?:[^\\s"'()\\[\\],{}]*/)?skills/(${ROLE_NAMES})/SKILL\\.md\\b`,
  "i",
);
const ROLE_LEADING_CMD_RE = new RegExp(
  `(?:^|\\n)\\s*(?:/(${ROLE_NAMES})\\b|load the \`?(${ROLE_NAMES})\`? skill\\b)`,
  "i",
);
const ROLE_CMD_RE = new RegExp(
  `(?:^|\\s)/(${ROLE_NAMES})\\b|load the \`?(${ROLE_NAMES})\`? skill\\b`,
  "i",
);

function matchRoleDirective(raw: string, leadingOnly = false): string | null {
  const clean = stripHiddenBlocks(raw);
  if (leadingOnly) {
    const lead = ROLE_LEADING_CMD_RE.exec(clean);
    return lead ? (lead[1] || lead[2]).toLowerCase() : null;
  }
  // In the original step-1 brief, take the earliest directive anywhere in the text so an inline
  // "Please Load the orchestrate skill..." is never overridden by a later line-start worker template.
  const first = ROLE_CMD_RE.exec(clean);
  return first ? (first[1] || first[2]).toLowerCase() : null;
}

/** Compact live board snapshot for a recycled or moved agent: armed scheduled wakes, active subscriptions,
 *  and owned active/pinned peers. Pure SQLite projection (zero LLM cost). */
export function boardSnapshot(b: Board, a: Row): string {
  const name = String(a.name);
  const now = b.now();
  const parts: string[] = [];

  const subs = b.subsOf(name);
  if (subs.length) {
    parts.push(`## Active subscriptions (still armed)\n${subs.slice(0, 12).map((s) => `- ${format.formatSub(s)}`).join("\n")}`);
  }

  const watches = b.all("SELECT * FROM ci_watches WHERE agent=? AND expires>? ORDER BY expires LIMIT 12", name, now);
  if (watches.length) {
    parts.push("## Active CI watches\n" + watches.map(w =>
      `- ${w.repo} ${w.target} ${w.event} ${w.pending === "[]" ? "next match" : w.pending}${w.failure_only ? " (failure only)" : ""}`
    ).join("\n"));
  }

  const armedWakes = b.all("SELECT channel, title, sender, recipients, at, replace_key, private_wake FROM later WHERE at > ? ORDER BY at", now)
    .filter((w) => {
      if (String(w.sender) === name) return true;
      try { return JSON.parse(String(w.recipients || "[]")).includes(name); } catch { return false; }
    })
    .slice(0, 8);
  if (armedWakes.length) {
    const lines = armedWakes.map((w) => {
      const options = [];
      if (w.private_wake) options.push("private=true");
      if (w.sender === name && w.replace_key) options.push(`replace_key=${JSON.stringify(w.replace_key)}`);
      const suffix = options.length ? ` (${options.join(", ")})` : "";
      return `- ${stamp(Number(w.at))} (UTC+8) in ${w.channel}${suffix}: ${w.title}`;
    });
    parts.push(`## Armed scheduled wakes (still pending)\n${lines.join("\n")}`);
  }

  const routines = b.all(`SELECT id,title,cron,timezone,next_run_at,consecutive_failures
    FROM routines WHERE agent=? AND enabled=1 ORDER BY next_run_at LIMIT 12`, name);
  const hooks = b.all("SELECT id,title,last_received_at FROM webhooks WHERE agent=? AND enabled=1 ORDER BY id LIMIT 12", name);
  const active = [
    ...routines.map(r => `- ${r.id} ${r.title} (${r.cron || "once"}, ${r.timezone}, next ${new Date(r.next_run_at).toISOString()}, failures ${r.consecutive_failures})`),
    ...hooks.map(h => `- ${h.id} ${h.title} (last event: ${h.last_received_at ? new Date(h.last_received_at).toISOString() : "none"})`),
  ];
  if (active.length) parts.push("## Active routines and webhooks\n" + active.join("\n"));

  const decisions = b.all(`SELECT d.owner,d.message_id,substr(u.text,1,140) AS question
    FROM decisions d JOIN agents a ON a.name=d.owner JOIN user_messages u ON u.id=d.message_id
    WHERE d.status='open' AND (a.name=? OR (a.spawned_by=? AND a.archived_at=0))
    ORDER BY (a.name=?) DESC,u.seq DESC LIMIT 12`, name, name, name);
  if (decisions.length) parts.push("## Open decisions\n" + decisions.map(d =>
    `- @${d.owner} ${d.message_id}: ${JSON.stringify(d.question)}`).join("\n"));
  const drafts = b.all(`SELECT u.id FROM user_messages u WHERE u.agent=? AND u.widget!=''
    AND CASE WHEN json_valid(u.widget) THEN json_extract(u.widget,'$.type') END='draft'
    AND NOT EXISTS (SELECT 1 FROM draft_receipts r WHERE r.id=u.id) ORDER BY u.seq DESC LIMIT 12`, name);
  if (drafts.length) parts.push("## Drafts awaiting user action\n" + drafts.map(d => d.id).join(", "));

  const subsSet = b.subscribedAgents();
  const wakesMap = b.upcomingWakes();
  const owned = b.all("SELECT * FROM agents WHERE name != ? AND (pin = ? OR spawned_by = ?)", name, name, name)
    .filter((p) => Boolean(p.working) || String(p.pin || "none") !== "none" || subsSet.has(String(p.name)) || wakesMap.has(String(p.name)) || (now - (Number(p.created) || 0) <= 48 * 3600_000))
    .sort((x, y) => (Number(!x.working) - Number(!y.working)) || (Number(y.created) - Number(x.created)))
    .slice(0, 25);
  if (owned.length) {
    const peerLines = owned.map((p) => {
      const wake = wakesMap.get(String(p.name));
      const pinTag = String(p.pin || "none") !== "none" ? `, pin:${p.pin}` : "";
      return `- @${p.name} (${b.state(p)}, ${p.engine}/${p.model}${pinTag}): ${p.brief_title || p.display_name || "no title"}${wake ? ` [wake ${stamp(wake.at * 1000)} UTC+8]` : ""}`;
    });
    parts.push(`## Active & pinned peers\n${peerLines.join("\n")}`);
  }
  return parts.join("\n\n");
}

/** Detect the most recent Agentix role skill loaded by this agent (`everything`, `orchestrate`, `worker`, `monitor`,
 *  `memory-maintainer`, `swarm-maintainer`, `notes-maintainer`) across the full conversation history (no step-count cutoff).
 *  Only matches explicit Skill tool invocations, read-only reads of installed plugin SKILL.md paths (never
 *  repo edits like `apps/swarm/skills/...`), direct human `/role` or line-leading `Load the <role> skill`
 *  directives (excluding peer board posts and handoff wrappers), or the original step-1 brief. */
export function detectRoleSkill(b: Board, name: string): string | null {
  const toolRows = b.all(
    "SELECT tool, text FROM steps WHERE agent = ? AND role = 'tool' AND lower(coalesce(tool, '')) IN ('skill', 'load_skill', 'read_file', 'view_file', 'read') ORDER BY step DESC",
    name,
  ) as Row[];
  for (const r of toolRows) {
    const tool = String(r.tool || "").toLowerCase();
    const text = String(r.text || "");
    if (tool === "skill" || tool === "load_skill") {
      const m = ROLE_SKILL_RE.exec(text);
      if (m) return m[1].toLowerCase();
    } else {
      const pm = INSTALLED_ROLE_PATH_RE.exec(text);
      if (pm) return pm[1].toLowerCase();
    }
  }
  const userRows = b.all(
    `SELECT text FROM steps
     WHERE agent = ? AND role = 'user'
       AND ltrim(text) NOT LIKE 'New posts for you%'
       AND ltrim(text) NOT LIKE '[agentix]%'
       AND ltrim(text) NOT LIKE '[System check]%'
       AND (lower(text) LIKE '%skill%' OR lower(text) LIKE '%/orchestrate%' OR lower(text) LIKE '%/everything%' OR lower(text) LIKE '%/worker%' OR lower(text) LIKE '%/monitor%' OR lower(text) LIKE '%/memory-maintainer%' OR lower(text) LIKE '%/swarm-maintainer%' OR lower(text) LIKE '%/notes-maintainer%')
     ORDER BY step DESC LIMIT 20`,
    name,
  ) as Row[];
  for (const r of userRows) {
    const clean = stripHiddenBlocks(String(r.text || ""));
    if (b.isSystemInput(clean)) continue;
    const role = matchRoleDirective(clean, true);
    if (role) return role;
  }
  const firstUser = b.one("SELECT text FROM steps WHERE agent = ? AND role = 'user' ORDER BY step ASC LIMIT 1", name);
  if (firstUser) {
    const role = matchRoleDirective(String(firstUser.text || ""), false);
    if (role) return role;
  }
  return null;
}

export function runnerPostEngine(engine: string): string | null {
  const eng = String(engine || "").trim();
  if (eng === "claude-code") return "claude";
  if (eng === "claude" || eng === "codex" || eng.startsWith("claude-") || eng.startsWith("codex-") || eng.startsWith("antigravity-")) {
    return eng;
  }
  return null;
}

/** Idle duration in ms for cold-session recycle eligibility. Uses `last_idle_at` when set,
 *  falling back to `stopped_at` or the latest recorded step timestamp so dormant/migrated
 *  agents with `last_idle_at = 0` do not miss recycling on their first wake. */
export function idleDurationMs(b: Board, a: Row, now: number): number {
  let idleAt = Number(a.last_idle_at) || 0;
  if (idleAt <= 0) idleAt = Number(a.stopped_at) || 0;
  if (idleAt <= 0 && a.name) {
    const lastStep = b.one("SELECT ts FROM steps WHERE agent = ? ORDER BY step DESC LIMIT 1", a.name);
    idleAt = Number(lastStep?.ts) || 0;
  }
  return idleAt > 0 && now > idleAt ? now - idleAt : 0;
}

/** Evaluates whether a direct App/Web message to `sessionId` should auto-recycle after a long cold gap. */
export function planUserRecycle(b: Board, sessionId: string, text: string, hasAttachments = false): UserRecyclePlan | null {
  if (ablation.has("fresh")) return null;
  const trimmed = text.trim();
  if (!trimmed && !hasAttachments) return null;
  if (trimmed.startsWith("/")) return null;
  const a = b.bySession(sessionId);
  if (!a || !a.session_id || String(a.session_id) !== sessionId) return null;
  const name = String(a.name);
  if (a.working || b.userRecycling.has(name)) return null;
  if (Number(a.local_busy) || String(a.turn_outcome || "") === "held") return null;
  if (!b.machineSupportsRecycle(String(a.machine), 2)) return null;
  const idleMs = idleDurationMs(b, a, b.now());
  if (!shouldRecycle(b, idleMs, Number(a.context_used))) return null;
  const summary = `Recycled idle conversation ${sessionId} (${Math.round(Number(a.context_used) / 1000)}k tokens, idle ${Math.round(idleMs / 60_000)}m) on user message to keep context lean.`;
  const displayName = String(a.display_name || a.brief_title || "").trim() || null;
  const handoffText = handoff(b, a, summary, { silent: true, userMessage: true });
  const wrappedText = trimmed
    ? `${wrapHandoff(handoffText)}\n\n${text}`
    : wrapHandoff(handoffText);
  return {
    agent: name,
    oldSid: sessionId,
    machine: String(a.machine),
    cwd: String(a.cwd || "~/workspace"),
    model: String(a.model || ""),
    postEngine: runnerPostEngine(String(a.engine || "")),
    repo: a.repo ? String(a.repo) : null,
    displayName,
    summary,
    handoffText,
    wrappedText,
    turnSource: "person",
  };
}

/** Builds a manual recycle plan for `/recycle`, `POST /v1/sessions/<id>/recycle`, or MCP `update(recycle=true)`.
 *  Bypasses idle-time and context-size minimums while still enforcing working / local_busy / held / cap guards. */
export interface ManualRecycleOptions { followUp?: string; hasAttachments?: boolean; initiator?: "user" | "peer"; requester?: string }

export function planManualRecycle(
  b: Board,
  target: string,
  opts: ManualRecycleOptions = {},
): UserRecyclePlan {
  const a = b.bySession(target) ?? b.agent(target);
  if (!a || !a.session_id) {
    throw new ManualRecycleError(
      404,
      say("当前对话未接入看板或尚无活跃会话，无法回收上下文", "conversation is not an active board agent"),
    );
  }
  const name = String(a.name);
  const oldSid = String(a.session_id);
  if (a.archived_at) throw new ManualRecycleError(409, "unarchive before recycling");
  if (opts.requester && opts.requester === name) {
    throw new ManualRecycleError(
      409,
      say(
        "不能在当前回合中自行回收自己，请由其他 Agent 或用户触发",
        `cannot recycle yourself (${name}); ask a peer or ${person.Name} once idle`,
      ),
    );
  }
  if (a.working) {
    throw new ManualRecycleError(
      409,
      say(
        "该 Agent 正在执行当前回合，请先停止或等待完成后再回收上下文",
        `${name} is in a turn; stop it or wait for it to finish before recycling`,
      ),
    );
  }
  if (b.userRecycling.has(name)) {
    throw new ManualRecycleError(
      409,
      say("该 Agent 正在回收上下文，请稍候", `${name} is already recycling`),
    );
  }
  if (Number(a.local_busy) || String(a.turn_outcome || "") === "held") {
    throw new ManualRecycleError(
      409,
      say(
        "该 Agent 有正在运行的后台任务、子代理或未回复提问，暂不能回收上下文",
        `${name} has running background tasks, subagents, or a pending question`,
      ),
    );
  }
  if (!b.link.connected(String(a.machine))) {
    throw new ManualRecycleError(
      503,
      say("机器离线，暂无法回收上下文", `machine ${a.machine} is offline`),
    );
  }
  if (!b.machineSupportsRecycle(String(a.machine), 2)) {
    throw new ManualRecycleError(
      400,
      say(
        "当前节点 Runner 版本不支持手动回收，请先升级 Runner",
        `machine ${a.machine} runner does not support manual recycle (requires recycle >= 2)`,
      ),
    );
  }
  const ctxK = Math.round(Number(a.context_used) / 1000);
  const ctxNote = ctxK > 0 ? ` (${ctxK}k tokens)` : "";
  const followUp = (opts.followUp ?? "").trim();
  const hasAttachments = Boolean(opts.hasAttachments);
  const displayName = String(a.display_name || a.brief_title || "").trim() || null;

  let summary: string;
  let handoffText: string;
  let wrappedText: string;
  let turnSource: "person" | "board";
  let by: string | undefined;

  if (opts.initiator === "peer") {
    summary = `Manually recycled conversation ${oldSid}${ctxNote}${opts.requester ? ` by @${opts.requester}` : ""} to keep context lean.`;
    handoffText = handoff(b, a, summary, { silent: true, peerManual: true });
    wrappedText = handoffText;
    turnSource = "board";
    by = "board";
  } else {
    summary = `Manually recycled conversation ${oldSid}${ctxNote} by ${person.Name} to keep context lean.`;
    if (followUp || hasAttachments) {
      handoffText = handoff(b, a, summary, { silent: true, userMessage: true, manual: true });
      wrappedText = followUp ? `${wrapHandoff(handoffText)}\n\n${followUp}` : wrapHandoff(handoffText);
    } else {
      handoffText = handoff(b, a, summary, { silent: true, manualAck: true });
      wrappedText = `${wrapHandoff(handoffText)}\n\n/recycle`;
    }
    turnSource = "person";
  }
  return {
    agent: name,
    oldSid,
    machine: String(a.machine),
    cwd: String(a.cwd || "~/workspace"),
    model: String(a.model || ""),
    postEngine: runnerPostEngine(String(a.engine || "")),
    repo: a.repo ? String(a.repo) : null,
    displayName,
    summary,
    handoffText,
    wrappedText,
    turnSource,
    ...(by ? { by } : {}),
  };
}

/** Validates an MCP `update(..., recycle=true)` call before any companion fields are applied, applies
 *  any companion updates cleanly, and returns the live `UserRecyclePlan` for Hub execution. */
export function prepareUpdateRecycle(b: Board, me: Row, args: Row): { plan: UserRecyclePlan; companionChanges: string } {
  const a = args.agent ? b.existing(args.agent) : me;
  if (args.archived !== undefined) refuse("cannot combine recycle with archive or unarchive");
  const killed = args.kill === true || args.kill === "true";
  const stopped = args.stop === true || args.stop === "true";
  if (killed || stopped) {
    refuse("cannot combine recycle with stop or kill; stop the turn first, then recycle once idle");
  }
  const model = args.model !== undefined ? b.model(args.model, a, a.machine) : undefined;
  if (model) {
    const engineChanged = model.engine !== a.engine;
    const machEngines = b.machines()[String(a.machine)]?.engines;
    if (engineChanged && !sameEngineFamily(a.engine, model.engine, machEngines)) {
      refuse("cannot combine recycle with a cross-engine model move (engine move already starts a fresh conversation)");
    }
  }
  // Validate recycle preconditions before mutating companion fields (runner-side busy/held checks still happen on execution).
  try {
    b.planManualRecycle(String(a.name), { initiator: "peer", requester: String(me.name) });
  } catch (e) {
    if (e instanceof ManualRecycleError) refuse(e.message);
    throw e;
  }
  const companionArgs: Row = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== "recycle") companionArgs[k] = v;
  }
  const hasCompanion = Object.keys(companionArgs).some((k) => k !== "agent");
  let companionChanges = "";
  if (hasCompanion) {
    const res = b.call(me, "update", companionArgs);
    if (res.isError) refuse(res.text);
    const firstLine = res.text.split("\n")[0] || "";
    const prefix = `Updated ${a.name}: `;
    if (firstLine.startsWith(prefix)) {
      companionChanges = firstLine.slice(prefix.length).replace(/\.$/, "");
    }
  }
  // Re-plan after companion edits so display_name / model / look reflect updated values.
  try {
    const plan = b.planManualRecycle(String(a.name), { initiator: "peer", requester: String(me.name) });
    return { plan, companionChanges };
  } catch (e) {
    if (e instanceof ManualRecycleError) refuse(e.message);
    throw e;
  }
}

/** Renders a final MCP `update` response after Hub has completed a manual recycle. */
export function formatUpdateRecycleResult(b: Board, me: Row, agentName: string, oldSid: string, newSid: string, companionChanges: string): string {
  const parts: string[] = [];
  if (companionChanges) parts.push(companionChanges);
  parts.push(`recycled conversation ${oldSid} -> ${newSid} (fresh lean session seeded with handoff)`);
  return `Updated ${agentName}: ${parts.join("; ")}.\n\n${b.record(b.agent(agentName)!, me)}`;
}

/** Keep a reminder attached to the conversation when its engine session is replaced.
 *  A mark already made on the new session takes precedence. */
export function carryUnread(b: Board, oldSid: string, newSid: string): void {
  b.sql.exec("UPDATE OR IGNORE manual_unread SET session=? WHERE session=?", newSid, oldSid);
  b.sql.exec("DELETE FROM manual_unread WHERE session=?", oldSid);
}

/** Commits a completed hub-initiated recycle once the runner has created `newSid`. */
export function commitUserRecycle(
  b: Board,
  agentName: string,
  oldSid: string,
  newSid: string,
  summary: string,
  turnSource: "person" | "board" = "person",
  messageId = "",
): Row | undefined {
  const a = b.agent(agentName);
  if (!a || String(a.session_id || "") !== oldSid || !newSid || newSid === oldSid) return a;
  const machine = String(a.machine);
  b.finishChat(agentName);
  if (!reserved(b, a)) b.retireSession(oldSid, machine, agentName);
  // Atomically enter the new turn (working=2, matching link.py carry's own_turn/own_end lifecycle) so
  // concurrent pump() cannot collide and a fast send_message(last_message=true) cannot be overwritten.
  b.sql.exec(
    "UPDATE agents SET session_id = ?, context_used = 0, local_busy = 0, recycle_pending = '', messaging_active = 1, working = 2, stopped_at = 0, closed_turn = 0, closed_at = NULL, turn_targets = '[]', turn_outcome = 'pending', turn_nudge_count = 0, turn_last_send_err = '', turn_source = ?, turn_message_id = ? WHERE name = ?",
    newSid, turnSource, messageId, agentName,
  );
  carryUnread(b, oldSid, newSid);
  b.step(agentName, "system", null, summary, `recycle:${oldSid}:${b.now()}`);
  b.dress(a, machine, newSid);
  if (a.display_name) b.retitle(agentName);
  b.names();
  return b.agent(agentName);
}

export function handoff(
  b: Board,
  a: Row,
  summary: string,
  opts: { silent?: boolean; userMessage?: boolean; manual?: boolean; manualAck?: boolean; peerManual?: boolean } = {},
): string {
  const record = opts.silent
    ? b.transcript(a.name, 24_000, 16_000, 8, 1200, { explicitOnly: true, maxTurnTools: 10, toolTurnsLimit: 2 })
    : b.transcript(a.name, 40_000, 30_000, 12, 3000, { explicitOnly: true, maxTurnTools: MAX_TURN_TOOLS });
  const snapshot = boardSnapshot(b, a);
  const roleSkill = a.name === b.link.homeAgent?.() ? "everything" : detectRoleSkill(b, String(a.name));
  const roleLine = roleSkill && !ablation.has("noskills")
    ? `Role requirement: load the \`${roleSkill}\` skill before taking any other action${
      roleSkill === "orchestrate"
        ? " (board-only orchestrator: delegate all file, shell, web, and non-board MCP work to peers)"
        : ""
    }.`
    : "";
  const isPinned = Boolean(a.pin && String(a.pin) !== "none");
  const omitLine = record.omitted
    ? `Older steps (1 to ${record.omitted}) and raw tool outputs were omitted; call read_conversation(agent="${a.name}", query="...") or read_conversation(agent="${a.name}", steps=[...]) or read(channel=...) if you need exact earlier details. `
    : `Raw tool outputs were omitted; call read_conversation(agent="${a.name}", query="...") or read_conversation(agent="${a.name}", steps=[...]) or read(channel=...) if you need exact earlier details. `;
  if (opts.manualAck) {
    const replyLine = `Reply briefly to ${person.Name} in 1–2 concise lines via send_message(last_message=true) confirming context has been recycled and noting what open work you hold, then wait for ${person.his} next instruction.`;
    return [
      `[agentix] You are ${a.name}${a.display_name ? ` (${a.display_name})` : ""} on the board: ${a.brief_title || "no brief title yet"}. ${summary} `
        + `This conversation was manually recycled by ${person.Name} to start a fresh lean session: intermediate tool outputs from the previous conversation were dropped, while resident shared memory (~/personal-wiki/), workspace files, board subscriptions, and scheduled wakes remain intact.`,
      ...(roleLine ? [roleLine] : []),
      omitLine + replyLine,
      ...(snapshot ? [snapshot] : []),
      record.text,
    ].join("\n\n");
  }
  if (opts.peerManual) {
    const closeLine = `Load your role skill if required above, verify you are ready to continue, and close this turn with no_reply_needed(reason="nothing_to_add") unless ${person.Name} needs to hear from you via send_message(last_message=true).`;
    return [
      `[agentix] You are ${a.name}${a.display_name ? ` (${a.display_name})` : ""} on the board: ${a.brief_title || "no brief title yet"}. ${summary} `
        + "This conversation was manually recycled into a fresh lean session: intermediate tool outputs from the previous conversation were dropped, while resident shared memory (~/personal-wiki/), workspace files, board subscriptions, and scheduled wakes remain intact.",
      ...(roleLine ? [roleLine] : []),
      `${person.Name} did not initiate a chat turn here: do not greet or repost earlier messages. ` + omitLine + closeLine,
      ...(snapshot ? [snapshot] : []),
      record.text,
    ].join("\n\n");
  }
  if (opts.silent) {
    const reasonLine = opts.manual
      ? `This conversation was manually recycled by ${person.Name} to start a fresh lean session: intermediate tool outputs from the previous conversation were dropped, while resident shared memory (~/personal-wiki/), workspace files, board subscriptions, and scheduled wakes remain intact.`
      : "This is a fresh conversation automatically recycled after an idle period to keep context lean: intermediate tool outputs from the previous conversation were dropped, while resident shared memory (~/personal-wiki/), workspace files, board subscriptions, and scheduled wakes remain intact.";
    return [
      `[agentix] You are ${a.name}${a.display_name ? ` (${a.display_name})` : ""} on the board: ${a.brief_title || "no brief title yet"}. ${summary} `
        + reasonLine,
      ...(roleLine ? [roleLine] : []),
      (opts.manual ? "" : `${person.Name} does not see this recycle: do not greet, announce the handover, or repost earlier messages. `)
        + omitLine
        + (opts.userMessage
          ? `Respond to ${person.Name}'s message below seamlessly.`
          : "Handle the incoming wake below seamlessly."),
      ...(snapshot ? [snapshot] : []),
      record.text,
    ].join("\n\n");
  }
  const ending = isPinned
    ? `Anything addressed to you meanwhile arrives in your next turn. Send two or three lines to ${person.name} with send_message(last_message=true): what you hold and what comes next.`
    : `Anything addressed to you meanwhile arrives in your next turn. You are an unpinned background agent: handle any needed board posts or schedules and end this turn with no_reply_needed unless ${person.name} needs to hear from you via send_message(last_message=true).`;
  return [
    `[agentix] You are ${a.name}${a.display_name ? ` (${a.display_name})` : ""} on the board: ${a.brief_title || "no brief title yet"}. ${summary} `
      + "This is a new conversation that takes over from the old one: you do not remember it, but its record is below and the work is yours now.",
    ...(roleLine ? [roleLine] : []),
    "Take over its role, the open work and every promise it made. Resident shared memory (~/personal-wiki/), workspace files, board subscriptions, and scheduled wakes stay intact; engine-local timers and background waits of the old conversation stopped with it. Where it used tools you do not have, use your own equivalents. "
      + (record.omitted
        ? `The record leaves out tool results and the oldest steps (1 to ${record.omitted}); read_conversation(agent="${a.name}", steps=[...]) fetches any step in full when you need it.`
        : `The record leaves out tool results; read_conversation(agent="${a.name}", steps=[...]) fetches any step in full when you need it.`),
    ending,
    ...(snapshot ? [snapshot] : []),
    record.text,
  ].join("\n\n");
}

export interface TranscriptOptions { explicitOnly?: boolean; maxTurnTools?: number; toolTurnsLimit?: number }

export function transcript(
  b: Board,
  name: string,
  full = 40_000,
  short = 30_000,
  postLimit = 12,
  postChars = 3000,
  opts: TranscriptOptions = {},
): { text: string; omitted: number } {
  const rows = b.all("SELECT step, role, tool, text, ts, key FROM steps WHERE agent = ? ORDER BY step", name) as Row[];
  const turns: Row[][] = [];
  for (const r of rows) {
    if (r.role === "system" && String(r.key || "").startsWith("recycle:")) continue;
    if (r.role === "user" || r.role === "system" || !turns.length) turns.push([r]);
    else turns[turns.length - 1].push(r);
  }
  const clip = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit)} … (step cut, ${text.length} characters in full)`;
  const input = (r: Row, limit: number) => {
    const t = String(r.text);
    if (t.startsWith("[agentix]")) return clip(t, 400);
    return clip(t, t.startsWith("New posts for you") ? limit : limit * 2);
  };
  const explicitOnly = Boolean(opts.explicitOnly);
  const maxTurnTools = opts.maxTurnTools ?? MAX_TURN_TOOLS;
  const toolTurnsLimit = opts.toolTurnsLimit ?? Number.POSITIVE_INFINITY;
  const isUserMsg = (r: Row) => r.role === "tool" && r.tool === "user_message";
  const isMsgEdit = (r: Row) => r.role === "tool" && r.tool === "update_message";
  // When an agent upgraded from legacy plain-text to explicit messaging mid-history, only treat assistant
  // text as private scratchpad from the first turn that emitted an explicit messaging tool call onward.
  const explicitStartStep = explicitOnly
    ? Number(rows.find((r) => r.role === "tool" && (r.tool === "user_message" || r.tool === "no_reply_needed" || r.tool === "update_message"))?.step ?? 0)
    : 0;
  const isExplicitTurn = (turn: Row[]) => explicitOnly && explicitStartStep > 0 && (
    turn.some((r) => r.role === "tool" && (r.tool === "user_message" || r.tool === "no_reply_needed" || r.tool === "update_message"))
    || Number(turn[0]?.step ?? 0) >= explicitStartStep
  );
  const isReplyIn = (r: Row, expTurn: boolean) => expTurn ? isUserMsg(r) : (r.role === "assistant" || isUserMsg(r));
  const isScratchpadIn = (r: Row, expTurn: boolean) => expTurn && r.role === "assistant";
  const head = (r: Row, expTurn: boolean) => `### step ${r.step}, ${r.role === "user" ? (String(r.text).startsWith("New posts for you") || String(r.text).startsWith("[agentix]") ? "board" : person.Name) : isReplyIn(r, expTurn) ? "assistant" : r.role}, ${stamp(r.ts)}`;
  const whole = (turn: Row[], includeTools: boolean) => {
    const expTurn = isExplicitTurn(turn);
    const visible = turn.filter((r) => !isScratchpadIn(r, expTurn));
    const toolIndices: number[] = [];
    const replyIndices: number[] = [];
    for (let idx = 0; idx < visible.length; idx++) {
      if (visible[idx].role === "tool" && !isReplyIn(visible[idx], expTurn) && !isMsgEdit(visible[idx])) {
        toolIndices.push(idx);
      } else if (isReplyIn(visible[idx], expTurn)) {
        replyIndices.push(idx);
      }
    }
    const keepTools = includeTools ? maxTurnTools : 0;
    const droppedTools = Math.max(0, toolIndices.length - keepTools);
    const dropToolSet = droppedTools > 0 ? new Set(toolIndices.slice(0, droppedTools)) : null;
    const droppedReplies = Math.max(0, replyIndices.length - MAX_TURN_REPLIES);
    const dropReplySet = droppedReplies > 0 ? new Set(replyIndices.slice(0, droppedReplies)) : null;
    const lines: string[] = [];
    let omittedToolsAdded = false;
    let omittedRepliesAdded = false;
    for (let idx = 0; idx < visible.length; idx++) {
      if (dropToolSet?.has(idx)) {
        if (!omittedToolsAdded) {
          lines.push(keepTools === 0
            ? `- … (${droppedTools} tool calls omitted from this turn)`
            : `- … (${droppedTools} earlier tool calls omitted from this turn)`);
          omittedToolsAdded = true;
        }
        continue;
      }
      if (dropReplySet?.has(idx)) {
        if (!omittedRepliesAdded) {
          lines.push(`- … (${droppedReplies} earlier assistant replies omitted from this turn)`);
          omittedRepliesAdded = true;
        }
        continue;
      }
      const r = visible[idx];
      if (isMsgEdit(r)) {
        lines.push(`- update_message (step ${r.step}): ${clip(String(r.text).replace(/\s+/g, " "), 1500)}`);
      } else if (r.role === "tool" && !isReplyIn(r, expTurn)) {
        lines.push(`- ${r.tool ?? "tool"} (step ${r.step}): ${clip(String(r.text).replace(/\s+/g, " "), 180)}`);
      } else {
        lines.push(`${head(r, expTurn)}\n${r.role === "user" ? input(r, 4000) : clip(String(r.text), 4000)}`);
      }
    }
    return lines.join("\n\n");
  };
  const brief = (turn: Row[]) => {
    const expTurn = isExplicitTurn(turn);
    const said = turn.filter((r) => isReplyIn(r, expTurn));
    const tools = turn.filter((r) => r.role === "tool" && !isReplyIn(r, expTurn)).length;
    const first = turn[0];
    const parts = [`${head(first, expTurn)}\n${first.role === "user" ? input(first, 1200) : clip(String(first.text), 1200)}`];
    if (said.length) parts.push(`${head(said[said.length - 1], expTurn)}${tools ? ` (after ${tools} tool calls)` : ""}\n${clip(String(said[said.length - 1].text), 1500)}`);
    return parts.join("\n\n");
  };
  const recent: string[] = [], earlier: string[] = [];
  let used = 0, i = turns.length - 1;
  for (; i >= 0; i--) {
    const text = whole(turns[i], recent.length < toolTurnsLimit);
    if (used + text.length > full && recent.length) break;
    recent.unshift(text);
    used += text.length;
  }
  used = 0;
  for (; i >= 0; i--) {
    const text = brief(turns[i]);
    if (used + text.length > short) break;
    earlier.unshift(text);
    used += text.length;
  }
  const omitted = i >= 0 ? turns[i][turns[i].length - 1].step : 0;
  const firstUser = omitted > 0 ? rows.find((r) => r.role === "user" && Number(r.step) <= omitted) : undefined;
  const posts = b.all("SELECT * FROM posts WHERE sender = ? ORDER BY seq DESC LIMIT ?", name, postLimit).reverse()
    .map((p) => ({ ...p, text: clip(String(p.text), postChars) }));
  const text = [
    `# Record of the old conversation (${rows.length} steps)`,
    ...(omitted ? [`Steps 1 to ${omitted} are left out here.`] : []),
    ...(firstUser ? [`## Original assignment (step ${firstUser.step})\n\n${clip(String(firstUser.text), 2000)}`] : []),
    ...(earlier.length ? ["## Earlier turns: input and final reply", ...earlier] : []),
    "## The latest turns in full", ...recent,
    ...(posts.length ? ["## Its latest posts on the board", format.posts(b, posts, "")] : []),
  ].join("\n\n");
  return { text, omitted };
}
