// What the app reads of the board: agents, posts, channels, peers, a conversation's triggers and recycled lineage.

import { DecisionState } from "@agentix/protocol";
import type { Board } from "./board";
import { scheduledRecipients } from "./triggers";
import { person, say } from "../text";
import { LAST_STEP, RETIRED_PER_AGENT_MAX, SYSTEM, WORK, type PeerAgent, type Row } from "./base";

/** Interacted peers of an agent (direct @/reply pairs prioritized + same-channel co-participants). */
export function peersOf(b: Board, sessionOrName: string): PeerAgent[] {
  const me = b.bySession(sessionOrName) ?? b.agent(sessionOrName);
  if (!me) return [];
  const myName = String(me.name);
  const agg = new Map<string, { direct: boolean; lastTs: number }>();
  const record = (peer: string, ts: number, direct: boolean) => {
    if (!peer || peer === myName || peer === person.id || peer === SYSTEM) return;
    const prev = agg.get(peer);
    if (!prev) agg.set(peer, { direct, lastTs: ts });
    else {
      if (direct) prev.direct = true;
      if (ts > prev.lastTs) prev.lastTs = ts;
    }
  };

  // 1) Direct interactions: posts from me mentioning peer, or posts from peer mentioning me.
  for (const r of b.all(
    `SELECT m.name AS peer, max(p.ts) AS ts
     FROM posts p JOIN mentions m ON m.seq = p.seq
     WHERE p.sender = ? AND m.name NOT IN (?, ?, ?)
     GROUP BY m.name`,
    myName, myName, person.id, SYSTEM,
  )) {
    record(String(r.peer), Number(r.ts) || 0, true);
  }
  for (const r of b.all(
    `SELECT p.sender AS peer, max(p.ts) AS ts
     FROM posts p JOIN mentions m ON m.seq = p.seq
     WHERE m.name = ? AND p.sender NOT IN (?, ?, ?)
     GROUP BY p.sender`,
    myName, myName, person.id, SYSTEM,
  )) {
    record(String(r.peer), Number(r.ts) || 0, true);
  }

  // 2) Same-channel co-participants across channels where `me` posted or was addressed.
  const channels = b.all(
    `SELECT DISTINCT channel FROM posts WHERE sender = ?
     UNION
     SELECT DISTINCT p.channel FROM posts p JOIN mentions m ON m.seq = p.seq WHERE m.name = ?`,
    myName, myName,
  ).map((r) => String(r.channel)).filter(Boolean);
  if (channels.length) {
    const chJson = JSON.stringify(channels);
    for (const r of b.all(
      `SELECT sender AS peer, max(ts) AS ts FROM posts
       WHERE channel IN (SELECT value FROM json_each(?)) AND sender NOT IN (?, ?, ?)
       GROUP BY sender`,
      chJson, myName, person.id, SYSTEM,
    )) {
      record(String(r.peer), Number(r.ts) || 0, false);
    }
    for (const r of b.all(
      `SELECT m.name AS peer, max(p.ts) AS ts
       FROM posts p JOIN mentions m ON m.seq = p.seq
       WHERE p.channel IN (SELECT value FROM json_each(?)) AND m.name NOT IN (?, ?, ?)
       GROUP BY m.name`,
      chJson, myName, person.id, SYSTEM,
    )) {
      record(String(r.peer), Number(r.ts) || 0, false);
    }
  }

  if (!agg.size) return [];
  const peerNames = [...agg.keys()];
  const agentRows = b.all(
    `SELECT name, display_name, brief_title, session_id, archived_at, look, machine, working, spawned_by, ${WORK}
     FROM agents WHERE name IN (SELECT value FROM json_each(?))`,
    JSON.stringify(peerNames),
  );
  const out: PeerAgent[] = [];
  for (const p of agentRows) {
    const meta = agg.get(String(p.name));
    if (!meta) continue;
    let look: Row = {};
    try { look = JSON.parse(String(p.look || "{}")); } catch { /* empty */ }
    const state = b.state(p);
    out.push({
      name: String(p.name),
      display_name: String(p.display_name || p.name),
      brief_title: String(p.brief_title || ""),
      session: p.session_id ? String(p.session_id) : null,
      archived_at: p.archived_at,
      state,
      pose: state === "working" ? "working" : "idle",
      shape: look.shape ? String(look.shape) : null,
      color: look.color ? String(look.color) : null,
      last_ts: Math.round(meta.lastTs / 1000),
      spawned_by: p.spawned_by,
      last_work: p.last_work,
      direct: meta.direct,
      subagent: false,
    });
  }
  return b.orderPeers(out, myName);
}

/** Apply the same priority before the response cap, after runner state has been overlaid. */
export function orderPeers(b: Board, peers: PeerAgent[], owner: string): PeerAgent[] {
  const now = b.now() / 1000;
  const tier = (p: PeerAgent) => {
    const own = p.subagent || p.spawned_by === owner;
    const unread = (p.unread_at ?? 0) > (p.read_at ?? 0);
    if (p.state === "asking" || p.state === "working") return own ? 0 : 2;
    if (unread || (p.last_work && now - p.last_work <= 600)) return own ? 1 : 3;
    return 4;
  };
  return peers.sort((x, y) =>
    (tier(x) - tier(y))
    || (tier(x) < 4 ? (y.last_work ?? 0) - (x.last_work ?? 0) : 0)
    || (Number(!x.direct) - Number(!y.direct))
    || (y.last_ts - x.last_ts)
    || x.name.localeCompare(y.name),
  );
}


/** If `sid` was retired and its owning agent now lives on a different active session, returns that target. */
export function activeSessionForRetired(b: Board, sid: string): { agent: string; sessionId: string } | null {
  const row = b.one("SELECT agent FROM retired WHERE session = ?", sid);
  if (!row?.agent) return null;
  const a = b.agent(String(row.agent));
  if (!a?.session_id || String(a.session_id) === sid) return null;
  return { agent: String(a.name), sessionId: String(a.session_id) };
}

/** The mention picker needs history aliases and last output, but no scheduling or turn payloads. */
export function mentionList(b: Board): Row[] {
  const retired = b.retiredByAgent();
  const home = b.link.homeAgent?.();
  return b.all(`SELECT name, display_name, brief_title, session_id, pin, spawned_by, archived_at,
      machine, working, ${WORK} FROM agents ORDER BY channel, created`).map(a => ({
    ...(a.name === home && { is_home: true }),
    name: a.name, display_name: a.display_name, brief_title: a.brief_title, session_id: a.session_id,
    pin: a.pin || "none", retired: retired[a.name] ?? [], spawned_by: a.spawned_by,
    last_work: a.last_work, archived_at: a.archived_at, state: b.state(a),
  }));
}

export function list(b: Board): Row[] {
  const retired = b.retiredByAgent();
  const subs = b.subscribedAgents();
  const wakes = b.upcomingWakes();
  const lastPost = new Map<string, number>();
  for (const r of b.all("SELECT a.name, p.ts FROM agents a JOIN posts p ON p.seq = a.last_post")) {
    lastPost.set(String(r.name), Number(r.ts) || 0);
  }
  const home = b.link.homeAgent?.();
  return b.all(`SELECT *, ${WORK}, ${LAST_STEP} FROM agents ORDER BY channel, created`).map((a) => {
    const name = String(a.name);
    const pin = String(a.pin || "none");
    const lastActiveMs = Math.max(Number(a.created) || 0, Number(a.last_step_at) || 0, lastPost.get(name) ?? 0);
    const { last_step_at: _ls, ...rest } = a;
    return {
      ...rest,
      ...(name === home && { is_home: true }),
      pin,
      pin_order: Number(a.pin_order) || 0,
      pin_folded: Boolean(a.pin_folded),
      has_subs: subs.has(name),
      next_wake: wakes.get(name)?.at ?? null,
      last_active: Math.round(lastActiveMs / 1000),
      state: b.state(a),
      retired: retired[name] ?? [],
    };
  });
}

/** The conversations each agent left behind (newest first), by agent id. */
export function retiredByAgent(b: Board): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of b.all("SELECT agent, session FROM retired WHERE agent IS NOT NULL ORDER BY at DESC")) {
    (out[String(r.agent)] ??= []).push(String(r.session));
  }
  return out;
}

/** Idle-recycle timestamps (Unix seconds, ascending) since `sinceMs` for the agent owning `sessionId`. */
export function recycleTimestamps(b: Board, sessionId: string, sinceMs: number): number[] {
  const agent = b.bySession(sessionId)?.name
    ?? b.one("SELECT agent FROM retired WHERE session = ?", sessionId)?.agent;
  if (!agent) return [];
  return b.all(
    "SELECT ts FROM steps WHERE agent = ? AND key LIKE 'recycle:%' AND ts >= ? ORDER BY ts ASC",
    agent, sinceMs,
  ).map((r) => Math.round(Number(r.ts) / 100) / 10);
}

/** Recently retired sessions (within `[sinceMs, now]`) belonging to the same agent as `sessionId`,
 *  so `/v1/sessions/<id>/info` can merge 48h/72h activity and cost seamlessly across recycles. */
export function recentRetiredSessions(b: Board, sessionId: string, sinceMs: number, limit = 12): { session: string; machine: string }[] {
  const agent = b.bySession(sessionId)?.name
    ?? b.one("SELECT agent FROM retired WHERE session = ?", sessionId)?.agent;
  if (!agent) return [];
  return b.all(
    "SELECT session, machine FROM retired WHERE agent = ? AND session != ? AND at >= ? ORDER BY at DESC, rowid DESC LIMIT ?",
    agent, sessionId, sinceMs, limit,
  ).map((r) => ({ session: String(r.session), machine: String(r.machine) }));
}

/** Upcoming scheduled check-ins (`later`) and active channel subscriptions (`subscriptions`)
 *  for the agent owning `sessionId`, surfaced on `GET /v1/sessions/<id>/info`. */
export function triggersFor(b: Board, sessionId: string): {
  activeTriggers?: number;
  scheduledWakes: { id: number; at: number; channel: string; title: string; sender: string; selfWake: boolean }[];
  subscriptions: { channel: string; sender: string; once: boolean; created: number }[];
} {
  const me = b.bySession(sessionId) ?? b.agent(sessionId);
  const agentName = me ? String(me.name) : "";
  if (!agentName) return { scheduledWakes: [], subscriptions: [] };
  const scheduledWakes: { id: number; at: number; channel: string; title: string; sender: string; selfWake: boolean }[] = [];
  for (const row of b.all("SELECT id, sender, channel, title, recipients, at FROM later WHERE at > ? ORDER BY at, id", b.now())) {
    if (!scheduledRecipients(b, row.recipients).has(agentName)) continue;
    const sender = String(row.sender ?? "").trim();
    scheduledWakes.push({
      id: Number(row.id) || 0,
      at: Math.round(Number(row.at) / 1000),
      channel: String(row.channel ?? "").trim(),
      title: String(row.title ?? "").trim(),
      sender,
      selfWake: sender === agentName,
    });
  }
  const subscriptions = b.all(
    "SELECT channel, sender, once, created FROM subscriptions WHERE agent = ? ORDER BY created DESC, channel ASC, sender ASC",
    agentName,
  ).map((r) => ({
    channel: String(r.channel ?? ""),
    sender: String(r.sender ?? ""),
    once: Number(r.once) === 1,
    created: Math.round(Number(r.created) / 1000),
  }));
  const activeTriggers = b.one(`SELECT (SELECT count(*) FROM routines WHERE agent=? AND enabled=1)
    + (SELECT count(*) FROM webhooks WHERE agent=? AND enabled=1) AS n`, agentName, agentName)!.n;
  return { scheduledWakes, subscriptions, activeTriggers };
}

/** Ordered lineage of retired predecessor sessions belonging to `sessionId`'s agent, newest-retired first.
 *  When `sessionId` itself is retired, returns only predecessors retired strictly earlier so lineage never cycles. */
export function retiredLineage(b: Board, sessionId: string, limit = RETIRED_PER_AGENT_MAX): { session: string; machine: string; at: number }[] {
  const active = b.bySession(sessionId);
  if (active?.name) {
    return b.all(
      "SELECT session, machine, at FROM retired WHERE agent = ? AND session != ? ORDER BY at DESC, rowid DESC LIMIT ?",
      active.name, sessionId, limit,
    ).map((r) => ({ session: String(r.session), machine: String(r.machine), at: Number(r.at) || 0 }));
  }
  const selfRow = b.one("SELECT agent, at, rowid FROM retired WHERE session = ?", sessionId);
  if (!selfRow?.agent) return [];
  const at = Number(selfRow.at) || 0;
  const rowid = Number(selfRow.rowid) || 0;
  return b.all(
    "SELECT session, machine, at FROM retired WHERE agent = ? AND session != ? AND (at < ? OR (at = ? AND rowid < ?)) ORDER BY at DESC, rowid DESC LIMIT ?",
    selfRow.agent, sessionId, at, at, rowid, limit,
  ).map((r) => ({ session: String(r.session), machine: String(r.machine), at: Number(r.at) || 0 }));
}

/** Classifies the transition boundary immediately after retired session `prevSid` (recycle vs cross-engine move)
 *  so `GET /v1/sessions/<id>` can emit a unified `kind: "event"` divider between stitched generations. */
export function retiredBoundaryEvent(
  b: Board,
  sessionId: string,
  prevSid: string,
  retiredAtMs: number,
): { event: "recycled" | "moved"; text: string; ts: number; meta: Record<string, string> } {
  const agent = b.bySession(sessionId)?.name
    ?? b.one("SELECT agent FROM retired WHERE session = ?", sessionId)?.agent
    ?? b.one("SELECT agent FROM retired WHERE session = ?", prevSid)?.agent;
  const fallbackTs = Math.round((retiredAtMs || 0) / 1000);
  if (agent) {
    const recStep = b.one(
      "SELECT text, ts FROM steps WHERE agent = ? AND key LIKE ? ORDER BY step DESC LIMIT 1",
      agent, `recycle:${prevSid}:%`,
    );
    if (recStep) {
      const summary = String(recStep.text || "");
      const trigger = /manually recycled/i.test(summary) ? "manual" : "auto";
      return {
        event: "recycled",
        text: say("上下文已回收", "Context recycled"),
        ts: Math.round((Number(recStep.ts) || retiredAtMs || 0) / 1000),
        meta: { trigger, from_session: prevSid },
      };
    }
    const moveStep = b.one(
      "SELECT text, ts FROM steps WHERE agent = ? AND key LIKE 'move:%' AND instr(text, ?) > 0 ORDER BY step DESC LIMIT 1",
      agent, `conversation ${prevSid})`,
    );
    if (moveStep) {
      const summary = String(moveStep.text || "");
      const toMatch = /\bto (?:[^(]+\()?([a-z0-9_-]+)\/([^)\s]+?)\)?\.?\s*$/i.exec(summary);
      const toEngine = toMatch?.[1] || "";
      const toModel = toMatch?.[2] || "";
      const target = toModel || toEngine;
      return {
        event: "moved",
        text: target
          ? say(`已切换至 ${target}`, `Switched to ${target}`)
          : say("已切换会话引擎", "Switched session engine"),
        ts: Math.round((Number(moveStep.ts) || retiredAtMs || 0) / 1000),
        meta: {
          from_session: prevSid,
          ...(toEngine ? { to_engine: toEngine } : {}),
          ...(toModel ? { to_model: toModel } : {}),
        },
      };
    }
  }
  return {
    event: "recycled",
    text: say("上下文已回收", "Context recycled"),
    ts: fallbackTs,
    meta: { from_session: prevSid },
  };
}

/** Posts after `since` and, with `before`, before that seq (one channel's, or every channel's), each with `to`. */
export function feed(b: Board, channel: string, since: number, limit = 0, before = 0, includePerson = true): Row[] {
  let where = "seq > ?";
  const args: unknown[] = [since];
  if (before > 0) { where += " AND seq < ?"; args.push(before); }
  if (channel) { where += " AND channel = ?"; args.push(channel); }
  if (!includePerson) {
    where += " AND sender != ? AND NOT EXISTS (SELECT 1 FROM mentions m WHERE m.seq = posts.seq AND m.name = ?)";
    args.push(person.id, person.id);
  }
  const rows = limit > 0
    ? b.all(`SELECT * FROM (SELECT * FROM posts WHERE ${where} ORDER BY seq DESC LIMIT ?) ORDER BY seq`, ...args, limit)
    : b.all(`SELECT * FROM posts WHERE ${where} ORDER BY seq`, ...args);
  const to = new Map<number, string[]>();
  if (rows.length) {
    for (const m of b.all("SELECT name, seq FROM mentions WHERE seq >= ? AND seq <= ? ORDER BY name", rows[0].seq, rows[rows.length - 1].seq)) {
      if (!to.has(m.seq)) to.set(m.seq, []);
      to.get(m.seq)!.push(m.name);
    }
  }
  return rows.map((p) => ({ ...p, to: to.get(p.seq) ?? [] }));
}

/** The Channels page: every channel, recent activity, and pairwise links. */
export function channels(b: Board, hours: number, includePerson = false): Row {
  const filter = includePerson
    ? ""
    : " AND p.sender != ? AND NOT EXISTS (SELECT 1 FROM mentions mw WHERE mw.seq = p.seq AND mw.name = ?)";
  const fargs = includePerson ? [] : [person.id, person.id];
  const channels = b.all(
    `SELECT p.channel AS name, count(*) AS posts, max(p.ts) AS last FROM posts p WHERE 1=1${filter} GROUP BY p.channel ORDER BY last DESC`,
    ...fargs,
  );
  const people = new Map<string, Set<string>>();
  const add = (channel: string, name: string) => { if (!people.has(channel)) people.set(channel, new Set()); people.get(channel)!.add(name); };
  for (const r of b.all(`SELECT DISTINCT p.channel, p.sender FROM posts p WHERE 1=1${filter}`, ...fargs)) add(r.channel, r.sender);
  for (const r of b.all(`SELECT DISTINCT p.channel, m.name FROM mentions m JOIN posts p ON p.seq = m.seq WHERE 1=1${filter}`, ...fargs)) add(r.channel, r.name);
  const since = b.now() - hours * 3_600_000;
  const links = new Map<string, { a: string; b: string; n: number; last: number; channels: Set<string> }>();
  for (const r of b.all(`SELECT p.sender, m.name, p.channel, p.ts FROM posts p JOIN mentions m ON m.seq = p.seq WHERE p.ts >= ? AND m.name != p.sender${filter}`, since, ...fargs)) {
    const [a, b] = [r.sender, r.name].sort();
    const key = `${a}\u0000${b}`;
    const l = links.get(key) ?? { a, b, n: 0, last: 0, channels: new Set<string>() };
    l.n += 1;
    l.last = Math.max(l.last, r.ts);
    l.channels.add(r.channel);
    links.set(key, l);
  }
  const active = b.all(`SELECT p.sender AS name, count(*) AS posts, max(p.ts) AS last FROM posts p WHERE p.ts >= ?${filter} GROUP BY p.sender`, since, ...fargs);
  const recent = new Map(b.all(`SELECT p.channel, count(*) AS n FROM posts p WHERE p.ts >= ?${filter} GROUP BY p.channel`, since, ...fargs).map((r) => [r.channel, r.n]));
  return {
    now: b.now(),
    channels: channels.map((c) => ({ ...c, recent: recent.get(c.name) ?? 0, agents: [...(people.get(c.name) ?? [])].sort() })),
    links: [...links.values()].map((l) => ({ ...l, channels: [...l.channels].sort() })),
    active,
  };
}

export function conversation(b: Board, name: string, from: number): Row[] {
  return b.all("SELECT step, role, tool, text, ts FROM steps WHERE agent = ? AND step >= ? ORDER BY step", name, from);
}


/** User-facing messages stored by `send_message` / `update_message` for an agent (oldest first). */
export function userMessages(b: Board, agent: string, limit = 100): Row[] {
  const a = b.find(agent);
  if (!a) return [];
  const rows = b.all(
    `SELECT u.*, d.*, (SELECT json_group_array(decision_id ORDER BY position)
       FROM decision_projections WHERE message_id=u.id) AS projections
     FROM (SELECT * FROM user_messages WHERE agent = ? ORDER BY seq DESC LIMIT ?) u
     LEFT JOIN decisions d ON u.id=d.message_id ORDER BY u.seq ASC`,
    a.name, Math.max(1, Math.min(limit, 500)),
  );
  return rows.map((r) => ({
    id: r.id,
    head_id: r.head_id || r.id,
    seq_in_batch: r.seq_in_batch,
    text: r.text,
    referenced_agent_ids: JSON.parse(String(r.referenced_agent_ids || "[]")),
    suggested_replies: JSON.parse(String(r.suggested_replies || "[]")),
    attached_outputs: JSON.parse(String(r.attached_outputs || "[]")),
    card: r.card ? JSON.parse(String(r.card)) : null,
    card_design: r.card_design ? JSON.parse(String(r.card_design)) : null,
    ...(r.message_id ? { decision: DecisionState.parse(r), see_more: r.see_more ?? undefined,
      allow_custom_reply: r.allow_custom_reply !== 0 } : {}),
    ...(r.projections !== "[]" ? { decision_ids: JSON.parse(r.projections) } : {}),
    ...(r.widget ? { widget: JSON.parse(String(r.widget)) } : {}),
    last_message: Boolean(r.last_message),
    notify: Boolean(r.notify),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}
