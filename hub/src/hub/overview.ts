// Companion task Overview (`GET /v1/sessions/<id>/overview`): owned tracks with real status signals,
// aggregated deliverables & references, scheduled watches, and workspace context.

import type {
  OverviewDeliverable,
  OverviewScheduled,
  OverviewStatusReason,
  OverviewTrack,
  OverviewTrackRelation,
  OverviewTrackStatus,
  SessionOverview,
} from "@agentix/protocol";
import { extractArtifactKeysFromItems } from "../artifacts";
import { SYSTEM, WORK, type Row } from "../board";
import { person } from "../text";
import { collectLiveUnread, resolveSessionUnread } from "./base";
import type { Hub } from "./hub";
import { overviewArtifacts, sessionItems, sessionSummary, workspaceOf } from "./history";
import {
  basenameOf,
  cardHasActionButtons,
  cleanLine,
  cleanLinkTitle,
  collectActiveCiWatches,
  collectLiveActiveSteps,
  collectOwnedRows,
  collectUpcomingWakes,
  findLatestUserSteps,
  fsUrl,
  inferDeliverableKind,
  isExcludedReferenceUrl,
  labelForLink,
  MD_LINK_RE,
  mergeDeliverable,
  normalizeDedupKey,
  parseLook,
  relDedupKey,
  resolveWaitingDetail,
  resolveWorkingDetail,
  scoreForInlineThumb,
  URL_RE,
} from "./overview-helpers";
import { liveBoard } from "./sessions";

/** Batch-fetches the latest titled board post per agent in one query (avoiding per-agent N+1). */
function findLatestTitledPosts(h: Hub, agentNames: string[]): Map<string, { title: string; ts: number }> {
  const out = new Map<string, { title: string; ts: number }>();
  if (!agentNames.length) return out;
  for (const r of h.board.all(
    `SELECT p.sender, p.title, p.ts
     FROM posts p
     JOIN (
       SELECT sender, max(seq) AS max_seq
       FROM posts
       WHERE sender IN (SELECT value FROM json_each(?))
         AND title != ''
       GROUP BY sender
     ) latest ON p.sender = latest.sender AND p.seq = latest.max_seq`,
    JSON.stringify(agentNames),
  )) {
    const title = cleanLine(r.title);
    if (title) {
      out.set(String(r.sender), { title, ts: Number(r.ts) || 0 });
    }
  }
  return out;
}

/**
 * Returns the subset of `agentNames` that currently have at least one unanswered interactive
 * action card sent within the last 24h (after the user's latest reply mentioning that agent in its
 * channel). Unbounded by the 12-message deliverable window so follow-up notes never silently dismiss
 * a fresh card, while stale >24h cards expire naturally instead of pinning old tracks forever.
 */
function findPendingCardAgents(h: Hub, agentNames: string[], nowMs: number): Set<string> {
  const out = new Set<string>();
  if (!agentNames.length) return out;
  const minCreatedAt = nowMs - h.board.policies.overviewExpiryHours * 3600_000;
  for (const r of h.board.all(
    `SELECT um.agent, um.card, um.card_design
     FROM user_messages um
     JOIN agents a ON a.name = um.agent
     LEFT JOIN decisions d ON d.message_id = um.id
     WHERE um.card != '' AND (d.status IS NULL OR d.status = 'open')
       AND um.created_at >= ?
       AND um.agent IN (SELECT value FROM json_each(?))
       AND um.created_at > COALESCE((
         SELECT max(p.ts)
         FROM posts p
         JOIN mentions m ON m.seq = p.seq
         WHERE p.channel = COALESCE(NULLIF(a.channel, ''), a.name)
           AND p.sender = ?
           AND m.name = a.name
       ), 0)`,
    minCreatedAt,
    JSON.stringify(agentNames),
    person.id,
  )) {
    if (cardHasActionButtons(r.card, r.card_design)) {
      out.add(String(r.agent));
    }
  }
  return out;
}

interface AgentCollectResult {
  deliverables: OverviewDeliverable[];
  references: OverviewDeliverable[];
  hasPendingApproval: boolean;
  latestPendingApprovalTs: number;
  latestMessageText: string;
  latestMessageAtMs: number;
  hasPendingCard: boolean;
}

function emptyCollection(): AgentCollectResult {
  return { deliverables: [], references: [], hasPendingApproval: false, latestPendingApprovalTs: 0,
    latestMessageText: "", latestMessageAtMs: 0, hasPendingCard: false };
}

async function collectForAgent(
  h: Hub,
  opts: {
    agentName: string | null;
    agentLabel: string | null;
    sessionId: string | null;
    channel: string | null;
    machine: string | null;
    imported?: Row[];
    includeR2: boolean;
    includeMirror: boolean;
    hasPendingCard?: boolean;
    archived?: boolean;
    nowMs: number;
  },
): Promise<AgentCollectResult> {
  const deliverables: OverviewDeliverable[] = [];
  const references: OverviewDeliverable[] = [];
  const delivByKey = new Map<string, OverviewDeliverable>();
  const delivByRelKey = new Map<string, OverviewDeliverable>();
  const refByKey = new Map<string, OverviewDeliverable>();
  let hasPendingApproval = false;
  let latestPendingApprovalTs = 0;
  let latestMessageText = "";
  let latestMessageAtMs = 0;
  const hasPendingCard = opts.agentName
    ? (opts.hasPendingCard ?? findPendingCardAgents(h, [opts.agentName], opts.nowMs).has(opts.agentName))
    : false;

  const pushDeliverable = (d: OverviewDeliverable) => {
    if (opts.archived) d.needs_review = false;
    if (d.needs_review) {
      hasPendingApproval = true;
      if (d.mtime && d.mtime > latestPendingApprovalTs) {
        latestPendingApprovalTs = d.mtime;
      }
    }
    const key = normalizeDedupKey(d);
    const rKey = relDedupKey(d);
    const existing = delivByKey.get(key) ?? (rKey ? delivByRelKey.get(rKey) : undefined);
    if (existing) {
      mergeDeliverable(existing, d);
      delivByKey.set(key, existing);
      const mergedRel = relDedupKey(existing);
      if (mergedRel) delivByRelKey.set(mergedRel, existing);
      return;
    }
    const copy = { ...d };
    delivByKey.set(key, copy);
    if (rKey) delivByRelKey.set(rKey, copy);
    deliverables.push(copy);
  };

  const pushReference = (r: OverviewDeliverable, hasExplicitTitle = false) => {
    const key = normalizeDedupKey(r);
    const prev = refByKey.get(key);
    if (prev) {
      if (hasExplicitTitle && r.url && prev.name === labelForLink(r.url).name && r.name !== prev.name) {
        prev.name = r.name;
      }
      return;
    }
    refByKey.set(key, r);
    references.push(r);
  };

  // 1) User-facing messages from `user_messages` (recent 12 for summary, attached_outputs, and links;
  //    unanswered interactive cards are resolved via `findPendingCardAgents` without a row cap).
  if (opts.agentName) {
    const msgs = h.board.all(
      `SELECT id, text, attached_outputs, created_at
       FROM user_messages WHERE agent = ? ORDER BY seq DESC LIMIT 12`,
      opts.agentName,
    );
    for (let i = 0; i < msgs.length; i += 1) {
      const m = msgs[i];
      const createdAtMs = Number(m.created_at) || 0;
      const mtime = createdAtMs > 0 ? Math.round(createdAtMs / 1000) : null;
      if (i === 0) {
        latestMessageText = cleanLine(m.text);
        latestMessageAtMs = createdAtMs;
      }
      // Attached outputs (files and links explicitly sent by the agent).
      try {
        const outputs = JSON.parse(String(m.attached_outputs || "[]")) as Array<{
          kind?: unknown;
          ref?: unknown;
          title?: unknown;
        }>;
        if (Array.isArray(outputs)) {
          for (const out of outputs) {
            const ref = typeof out?.ref === "string" ? out.ref.trim() : "";
            if (!ref) continue;
            const title = typeof out?.title === "string" ? out.title.trim() : "";
            if (out.kind === "link") {
              if (isExcludedReferenceUrl(ref)) continue;
              const linkMeta = labelForLink(ref);
              const cleanedTitle = cleanLinkTitle(title);
              pushReference({
                id: `link:${ref}`,
                name: cleanedTitle || linkMeta.name,
                kind: "link",
                url: ref,
                session: opts.sessionId,
                owner_name: opts.agentName,
                owner_label: opts.agentLabel,
                mtime,
                badge: linkMeta.badge,
              }, Boolean(cleanedTitle));
            } else if (out.kind === "file") {
              const kind = inferDeliverableKind(ref);
              const name = title || basenameOf(ref);
              const isAbs = ref.startsWith("/");
              pushDeliverable({
                id: `file:${opts.machine ?? ""}:${ref}`,
                name,
                kind,
                path: ref,
                url: isAbs && (kind === "image" || kind === "html") ? fsUrl(ref, opts.machine) : null,
                machine: opts.machine,
                session: opts.sessionId,
                owner_name: opts.agentName,
                owner_label: opts.agentLabel,
                mtime,
                badge: basenameOf(ref) !== name ? basenameOf(ref) : null,
              });
            }
          }
        }
      } catch {
        // Ignore malformed attached_outputs JSON.
      }
      // Extract external reference links from the 4 newest messages (Markdown links first so
      // human-readable anchor text wins over bare numeric path segments).
      if (i < 4 && typeof m.text === "string") {
        for (const match of m.text.matchAll(MD_LINK_RE)) {
          const rawUrl = match[2].replace(/[,.;:!?~]+$/, "");
          if (isExcludedReferenceUrl(rawUrl)) continue;
          const linkMeta = labelForLink(rawUrl);
          const mdTitle = cleanLinkTitle(match[1]);
          pushReference({
            id: `link:${rawUrl}`,
            name: mdTitle || linkMeta.name,
            kind: "link",
            url: rawUrl,
            session: opts.sessionId,
            owner_name: opts.agentName,
            owner_label: opts.agentLabel,
            mtime,
            badge: linkMeta.badge,
          }, Boolean(mdTitle));
        }
        for (const match of m.text.matchAll(URL_RE)) {
          const rawUrl = match[0].replace(/[,.;:!?~]+$/, "");
          if (isExcludedReferenceUrl(rawUrl)) continue;
          const linkMeta = labelForLink(rawUrl);
          pushReference({
            id: `link:${rawUrl}`,
            name: linkMeta.name,
            kind: "link",
            url: rawUrl,
            session: opts.sessionId,
            owner_name: opts.agentName,
            owner_label: opts.agentLabel,
            mtime,
            badge: linkMeta.badge,
          });
        }
      }
    }
  }

  // 2) Local or imported files. Checking approvals must never modify them.
  if (opts.includeR2 && opts.sessionId && (h.local || h.env.STATE)) {
    const arts = await overviewArtifacts(h, opts.sessionId, opts.imported);
    for (const a of arts) {
      if (!a.userFacing) continue;
      const needsReview = Boolean(a.requestFeedback && !a.approved);
      const kind = inferDeliverableKind(a.relPath || a.name);
      pushDeliverable({
        id: `art:${opts.sessionId}:${a.relPath}`,
        name: a.name,
        kind,
        path: a.path ?? null,
        rel_path: a.relPath,
        url: a.url,
        machine: opts.machine,
        session: opts.sessionId,
        owner_name: opts.agentName,
        owner_label: opts.agentLabel,
        summary: a.summary || null,
        mtime: a.mtime || null,
        size: a.size || null,
        needs_review: needsReview,
      });
    }
  } else if (opts.includeMirror && opts.sessionId) {
    // 3) Read-only extraction from transcript items: walk newest-first so the latest
    //    version of each artifact wins, and never use tool timestamps to invalidate file approvals.
    const items = opts.imported ?? await sessionItems(h, opts.sessionId);
    for (let idx = items.length - 1; idx >= 0; idx -= 1) {
      const it = items[idx];
      if (it?.kind !== "tool") continue;
      const tool = it.tool as Record<string, unknown> | undefined;
      const art = tool?.artifact as Record<string, unknown> | undefined;
      if (art && art.userFacing !== false && typeof art.relPath === "string" && art.relPath) {
        const relPath = art.relPath;
        const mtime = typeof it.ts === "number" ? it.ts : 0;
        const approval = h.artifacts.peekApproval(opts.sessionId, relPath);
        const writtenAfterApproval =
          approval.approved &&
          approval.approvedAt != null &&
          mtime > 0 &&
          mtime > approval.approvedAt;
        const needsReview = Boolean(art.requestFeedback) && (!approval.approved || writtenAfterApproval);
        const name = typeof art.name === "string" && art.name ? art.name : basenameOf(relPath);
        const kind = inferDeliverableKind(relPath);
        const artifactScope = opts.agentName || opts.sessionId;
        pushDeliverable({
          id: `art:${opts.sessionId}:${relPath}`,
          name,
          kind,
          path: artifactScope ? `~/artifacts/${artifactScope}/${relPath}` : null,
          rel_path: relPath,
          url: typeof art.url === "string" ? art.url : null,
          machine: opts.machine,
          session: opts.sessionId,
          owner_name: opts.agentName,
          owner_label: opts.agentLabel,
          summary: typeof art.summary === "string" ? art.summary : null,
          mtime: mtime || null,
          needs_review: needsReview,
        });
      }
    }
    for (const ref of extractArtifactKeysFromItems(items)) {
      const kind = inferDeliverableKind(ref.rel);
      const matchesOwnScope = ref.scope === opts.agentName || ref.scope === opts.sessionId;
      pushDeliverable({
        id: `file:${opts.machine ?? ""}:${ref.rawPath}`,
        name: basenameOf(ref.rel),
        kind,
        path: ref.rawPath,
        rel_path: matchesOwnScope ? ref.rel : null,
        url: null,
        machine: opts.machine,
        session: opts.sessionId,
        owner_name: opts.agentName,
        owner_label: opts.agentLabel,
      });
    }
  }

  return {
    deliverables,
    references,
    hasPendingApproval,
    latestPendingApprovalTs,
    latestMessageText,
    latestMessageAtMs,
    hasPendingCard,
  };
}

/** Extracts up to `limit` recently edited or read workspace files from transcript items. */
function extractWorkspaceFiles(
  items: Row[],
  machine: string | null,
  sessionId: string,
  limit = 8,
): OverviewDeliverable[] {
  const edited = new Map<string, { path: string; badge: string; mtime: number }>();
  const read = new Map<string, { path: string; badge: string; mtime: number }>();

  for (const it of items) {
    if (it?.kind !== "tool") continue;
    const tool = it.tool as Record<string, unknown> | undefined;
    const name = String(tool?.name ?? "");
    const rawPath = typeof tool?.path === "string" ? tool.path.trim() : "";
    if (!rawPath || !rawPath.startsWith("/")) continue;
    if (rawPath.includes("/artifacts/") || rawPath.includes("/.gemini/") || rawPath.includes("/.claude/")) continue;
    const mtime = typeof it.ts === "number" ? it.ts : 0;

    if (name === "edit_file" || name === "Edit" || name === "multi_replace_file_content") {
      edited.set(rawPath, { path: rawPath, badge: "Modified", mtime });
    } else if (name === "write_file" || name === "Write") {
      edited.set(rawPath, { path: rawPath, badge: "Written", mtime });
    } else if (name === "read_file" || name === "Read") {
      if (!edited.has(rawPath)) {
        read.set(rawPath, { path: rawPath, badge: "Referenced", mtime });
      }
    }
  }

  const ordered = [
    ...[...edited.values()].sort((a, b) => b.mtime - a.mtime),
    ...[...read.values()].sort((a, b) => b.mtime - a.mtime),
  ].slice(0, limit);

  return ordered.map((entry) => {
    const fileName = basenameOf(entry.path);
    const dir = entry.path.slice(0, Math.max(0, entry.path.length - fileName.length)).replace(/\/$/, "");
    const shortDir = dir.split("/").slice(-2).join("/");
    return {
      id: `ws:${machine ?? ""}:${entry.path}`,
      name: fileName,
      kind: inferDeliverableKind(entry.path),
      path: entry.path,
      machine,
      session: sessionId,
      summary: shortDir || null,
      mtime: entry.mtime || null,
      badge: entry.badge,
    };
  });
}

function trackPriority(t: OverviewTrack): number {
  switch (t.status) {
    case "failed":
    case "needs_input":
    case "ready": return 0;
    case "working": return 1;
    case "idle": return ((t.next_wake ?? 0) > 0 || t.wait_kind != null) ? 1 : 2;
    case "archived": return 3;
  }
}

function classify(row: Row, asking: boolean, card: boolean, approval: boolean, working: boolean, unread: boolean):
  [OverviewTrackStatus, OverviewStatusReason | null] {
  if (row.archived_at) return ["archived", null];
  if (asking) return ["needs_input", "question"];
  if (card) return ["needs_input", "card"];
  if (approval) return ["needs_input", "approval"];
  if (working) return ["working", "working"];
  if (row.turn_outcome === "failed") return ["failed", null];
  return unread ? ["ready", "unread"] : ["idle", null];
}

/** Use the caller's Overview for its bounded artifact checks. Elsewhere on the board
 *  resolve live signals and fresh cards without listing every peer's files. */
export async function agentStatuses(h: Hub, me: Row) {
  const statuses = new Map<string, OverviewTrackStatus>();
  await sessionOverview(h, me.session_id || me.name, statuses);
  return statuses;
}

/** Computes the companion task overview for `id` (session id or board agent name). */
export async function sessionOverview(h: Hub, id: string, statuses?: Map<string, OverviewTrackStatus>): Promise<SessionOverview> {
  const expirySeconds = h.board.policies.overviewExpiryHours * 3600;
  const nowMs = h.board.now();
  const nowSec = Math.round(nowMs / 1000);
  const me = h.board.bySession(id) ?? h.board.agent(id);
  const myName = me ? String(me.name) : null;
  const myLabel = me ? String(me.display_name || me.name) : null;
  const mySession = me?.session_id ? String(me.session_id) : id;
  const { machine: myMachine, cwd: myCwd } = workspaceOf(h, me, mySession);
  const myRepo = me?.repo && String(me.repo) !== "none" ? String(me.repo) : null;

  const liveAnswers = await liveBoard(h);
  const askingSet = new Set<string>();
  const workingSet = new Set<string>();
  const poses = new Map<string, string>();
  const activeSteps = collectLiveActiveSteps(liveAnswers, h.boardLiveCache, nowMs);
  const liveUnread = collectLiveUnread(liveAnswers);
  const liveSubagents: OverviewTrack[] = [];
  const seenSub = new Set<string>();

  for (const [, data] of liveAnswers) {
    for (const sid of Array.isArray(data?.asking) ? data.asking : []) askingSet.add(String(sid));
    for (const sid of Array.isArray(data?.working) ? data.working : []) workingSet.add(String(sid));
    if (data?.poses && typeof data.poses === "object") {
      for (const [sid, pose] of Object.entries(data.poses as Record<string, unknown>)) {
        poses.set(String(sid), String(pose));
      }
    }
    const subs = data?.subagents && typeof data.subagents === "object"
      ? (data.subagents as Record<string, unknown>)[mySession]
      : undefined;
    if (Array.isArray(subs)) {
      for (const raw of subs) {
        const sub = raw as Record<string, unknown>;
        const subId = String(sub?.id ?? "");
        if (!subId || seenSub.has(subId)) continue;
        seenSub.add(subId);
        const isAsking = askingSet.has(subId);
        const isWorking = Boolean(sub?.working) || workingSet.has(subId);
        const state = isAsking ? "asking" : isWorking ? "working" : "idle";
        const status: OverviewTrackStatus = isAsking ? "needs_input" : isWorking ? "working" : "idle";
        const statusReason: OverviewStatusReason | null = isAsking ? "question" : isWorking ? "working" : null;
        const subCreated = typeof sub?.since === "number" && sub.since > 0
          ? Math.round(sub.since)
          : Math.round(Number(sub?.updated) || Date.now() / 1000);
        const subBrief = cleanLine(sub?.brief_title || "");
        const subStep = cleanLine(sub?.active_step || "");
        liveSubagents.push({
          name: subId,
          display_name: String(sub?.title || sub?.name || "Subagent"),
          brief_title: subBrief,
          session: subId,
          shape: null,
          color: null,
          relation: "subagent",
          state,
          pose: String(sub?.pose || (isWorking ? "working" : "idle")),
          status,
          status_reason: statusReason,
          summary: subBrief,
          created: subCreated,
          last_ts: Math.round(Number(sub?.updated) || Date.now() / 1000),
          last_work: Math.round(Number(sub?.updated) || Date.now() / 1000),
          unread: false,
          next_wake: null,
          next_wake_title: null,
          working_detail: isWorking ? (subStep || subBrief || null) : null,
          waiting_detail: null,
          wait_kind: null,
          subagent: true,
          ...(typeof sub?.since === "number" ? { since: sub.since } : {}),
          artifacts: [],
        });
      }
    }
  }

  const wakesMap = collectUpcomingWakes(h.board);
  const ciWatchesMap = collectActiveCiWatches(h.board);

  // Helper to hydrate a board agent row into an OverviewTrack + its deliverables/references.
  const hydrateAgentTrack = async (
    row: Row,
    relation: OverviewTrackRelation,
    includeR2: boolean,
    includeMirror: boolean,
    hasPendingCard?: boolean,
    batchedTitledPost?: { title: string; ts: number } | null,
    batchedUserStep?: { text: string; ts: number } | null,
  ): Promise<{ track: OverviewTrack; collected: AgentCollectResult }> => {
    const name = String(row.name);
    const displayName = String(row.display_name || name);
    const briefTitle = String(row.brief_title || "");
    const sid = row.session_id ? String(row.session_id) : null;
    const channel = String(row.channel || name);
    const machine = row.machine ? String(row.machine) : null;
    const look = parseLook(row.look);

    if (row.archived_at) {
      return {
        track: {
          name, display_name: displayName, brief_title: briefTitle, session: sid, relation,
          shape: look.shape, color: look.color, state: "idle", pose: "idle",
          status: "archived", archived_at: row.archived_at, unread: false, summary: "",
          created: Math.round(row.created / 1000), last_ts: Math.round(row.archived_at / 1000),
          subagent: false, artifacts: [],
        },
        collected: emptyCollection(),
      };
    }
    const baseState = h.board.state(row);
    const isAsking = Boolean(sid && askingSet.has(sid));
    const isWorking = baseState === "working" || Boolean(sid && workingSet.has(sid));
    const state = isAsking ? "asking" : isWorking ? "working" : baseState;
    const pose = isAsking ? "asking" : (sid && poses.get(sid)) || (isWorking ? "working" : "idle");

    const sum = sid ? sessionSummary(h, sid) : null;
    const [unreadAt, readAt] = (sid ? resolveSessionUnread(sid, machine, liveUnread, sum, h.local) : null) ?? [0, 0];
    const rawUnread = unreadAt > readAt;

    const collected = await collectForAgent(h, {
      agentName: name,
      agentLabel: displayName,
      sessionId: sid,
      channel,
      machine,
      includeR2,
      includeMirror,
      hasPendingCard,
      nowMs,
    });

    // Latest titled board post (commit-subject milestone summary) plus latest post timestamp
    // (remember `send_message` also records an untitled post and updates `agents.last_post`).
    let latestPostTitle = "";
    let latestTitledPostTsMs = 0;
    let latestPostTsMs = 0;
    if (row.last_post) {
      const lp = h.board.one("SELECT title, text, ts FROM posts WHERE seq = ?", row.last_post);
      if (lp) {
        latestPostTsMs = Number(lp.ts) || 0;
        const rawTitle = cleanLine(lp.title);
        if (rawTitle) {
          latestPostTitle = rawTitle;
          latestTitledPostTsMs = latestPostTsMs;
        }
      }
    }
    if (!latestPostTitle) {
      const titled = batchedTitledPost !== undefined
        ? batchedTitledPost
        : findLatestTitledPosts(h, [name]).get(name) ?? null;
      if (titled) {
        latestPostTitle = titled.title;
        latestTitledPostTsMs = titled.ts;
        if (latestTitledPostTsMs > latestPostTsMs) latestPostTsMs = latestTitledPostTsMs;
      }
    }

    const cleanedBrief = cleanLine(briefTitle);
    // Prefer concise board post title when it is at least as recent as (or accompanies within 2m)
    // the latest user-facing bubble; otherwise fall back to the newest direct message line.
    // Never duplicate `briefTitle` into `summary` because the UI renders `briefTitle` separately
    // as the thread's mission line.
    let rawSummary = "";
    if (latestPostTitle && (!collected.latestMessageText || latestTitledPostTsMs >= collected.latestMessageAtMs - 120_000)) {
      rawSummary = latestPostTitle;
    } else if (collected.latestMessageText) {
      rawSummary = collected.latestMessageText;
    }
    const summary = rawSummary && rawSummary !== cleanedBrief ? rawSummary : "";

    const lastWorkSec = typeof row.last_work === "number" && row.last_work > 0 ? row.last_work : null;
    const createdSec = Math.round((Number(row.created) || 0) / 1000);
    const postSec = Math.round(latestPostTsMs / 1000);
    const msgSec = Math.round(collected.latestMessageAtMs / 1000);
    const unreadSec = rawUnread && unreadAt > 0 ? Math.round(unreadAt) : 0;
    const meaningfulTs = Math.max(postSec, msgSec, unreadSec);
    // Anchor sort timestamp on real communication/milestone events so silent background tool steps
    // (`last_work`) and transcript file mtime updates (`sum.updated`) never shuffle idle tracks.
    // Fall back to `last_work` / `sum.updated` only when a track has no posts or user messages yet.
    const lastTs = meaningfulTs > 0
      ? Math.max(createdSec, meaningfulTs)
      : Math.max(createdSec, lastWorkSec ? Math.round(lastWorkSec) : 0, Number(sum?.updated) || 0);

    const unreadTs = unreadAt > 0 ? unreadAt : lastTs;
    const freshUnread = rawUnread && unreadTs > 0 && (nowSec - unreadTs) <= expirySeconds;
    const approvalTs = collected.latestPendingApprovalTs > 0 ? collected.latestPendingApprovalTs : lastTs;
    const freshApproval = collected.hasPendingApproval && approvalTs > 0 && (nowSec - approvalTs) <= expirySeconds;

    const [status, statusReason] = classify(row, isAsking, collected.hasPendingCard, freshApproval, isWorking, freshUnread);

    const wake = status === "archived" ? null : (wakesMap.get(name) ?? null);
    const ciWatch = status === "archived" ? null : (ciWatchesMap.get(name) ?? null);
    const { waitKind, waitingDetail } = resolveWaitingDetail({ ciWatch, wake, briefTitle: cleanedBrief });
    let workingDetail: string | null = null;
    if (status === "working") {
      const latestUserStep = batchedUserStep !== undefined
        ? batchedUserStep
        : (findLatestUserSteps(h.board, [name]).get(name) ?? null);
      const stepInfo = sid ? (activeSteps.get(sid) ?? null) : null;
      workingDetail = resolveWorkingDetail({
        activeStep: stepInfo?.title ?? null, activeStepSnapshotAtMs: stepInfo?.snapshotAtMs,
        activeStepAtMs: stepInfo?.stepAtMs, activeStepIntegerSec: stepInfo?.integerSec,
        latestMessageText: collected.latestMessageText, latestMessageAtMs: collected.latestMessageAtMs,
        latestPostTitle, latestTitledPostTsMs, latestUserStep,
        lastIdleAtMs: Number(row.last_idle_at) || 0, briefTitle: cleanedBrief,
      });
    }
    const inlineArts = [...collected.deliverables]
      .sort((a, b) => (scoreForInlineThumb(a) - scoreForInlineThumb(b)) || ((b.mtime ?? 0) - (a.mtime ?? 0)))
      .slice(0, 3);

    return {
      track: {
        name,
        display_name: displayName,
        brief_title: briefTitle,
        session: sid,
        shape: look.shape,
        color: look.color,
        relation,
        state,
        pose,
        status,
        status_reason: statusReason,
        summary,
        created: createdSec,
        last_ts: lastTs,
        last_work: lastWorkSec,
        unread: freshUnread,
        next_wake: wake?.at ?? null,
        next_wake_title: wake?.title || null,
        working_detail: workingDetail,
        waiting_detail: waitingDetail,
        wait_kind: waitKind,
        subagent: false,
        artifacts: inlineArts,
      },
      collected,
    };
  };

  // 1) Owned tracks: direct children/pins, legacy unparented agents in our namesake channel,
  //    and transitive descendants beneath unpinned intermediaries.
  const ownedRows: Row[] = collectOwnedRows(h.board, me, myName);

  // Collect self deliverables, references, and workspace files.
  const imported = !statuses && h.local && !h.local.hasTranscript(mySession) ? await sessionItems(h, mySession) : undefined;
  const selfCollected = statuses ? emptyCollection() : await collectForAgent(h, {
    agentName: myName, imported,
    archived: !!me?.archived_at,
    agentLabel: myLabel,
    sessionId: mySession,
    channel: me ? String(me.channel || me.name) : null,
    machine: myMachine,
    includeR2: true,
    includeMirror: true,
    hasPendingCard: false,
    nowMs,
  });

  const allDeliverables: OverviewDeliverable[] = [...selfCollected.deliverables];
  const allReferences: OverviewDeliverable[] = [...selfCollected.references];
  const ownedTracks: OverviewTrack[] = [...liveSubagents];
  const ownedNames = new Set<string>(myName ? [myName] : []);

  // Compute fresh (<24h) unanswered interactive action cards ONCE across ALL ownedRows (for all
  // sizes) so both pre-ranking and final track status stay accurate even after >12 follow-up notes.
  const recencySec = (row: Row): number => {
    const lw = Number(row.last_work) || 0;
    const cr = Math.round((Number(row.created) || 0) / 1000);
    return Math.max(lw, cr);
  };
  const statusRows = statuses ? h.board.all("SELECT name, session_id, machine, working, turn_outcome, archived_at FROM agents") : ownedRows;
  const allOwnedNamesList = statusRows.filter(r => !r.archived_at).map((r) => String(r.name));
  const cardAgents = findPendingCardAgents(h, allOwnedNamesList, nowMs);
  const unreadSessions = new Set<string>();
  const allOwnedSids = statusRows.filter(r => !r.archived_at).map((r) => (r.session_id ? String(r.session_id) : "")).filter(Boolean);
  const mirrorBySid = new Map<string, Row>();
  if (allOwnedSids.length) {
    for (const r of h.board.all(
      `SELECT id, summary FROM sessions WHERE id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(allOwnedSids),
    )) {
      try {
        mirrorBySid.set(String(r.id), JSON.parse(String(r.summary || "{}")) as Row);
      } catch {
        // Ignore malformed mirrored summary JSON.
      }
    }
  }
  for (const row of statusRows) {
    const sid = row.session_id ? String(row.session_id) : "";
    const machine = row.machine ? String(row.machine) : null;
    const [uAt, rAt] = (sid && resolveSessionUnread(sid, machine, liveUnread, h.local?.summary(sid) ?? mirrorBySid.get(sid), h.local)) || [0, 0];
    if (uAt > rAt && (nowSec - uAt) <= expirySeconds) {
      unreadSessions.add(sid);
    }
    statuses?.set(row.name, classify(row, askingSet.has(sid), cardAgents.has(row.name), false,
      h.board.state(row) === "working" || workingSet.has(sid), unreadSessions.has(sid))[0]);
  }
  // Decouple 60-track truncation (`preRank`: scheduled watches beat `<=24h` idle threads so monitors never
  // vanish from `Working`) from top-6 R2 / top-12 Mirror deliverable & approval hydration
  // (`artifactRank`: `<=24h` idle work beats idle scheduled watches so monitors never crowd out fresh
  // deliverables or pending approval signals).
  const preRank = (row: Row): number => {
    const name = String(row.name);
    const sid = row.session_id ? String(row.session_id) : null;
    if (row.archived_at) return 6;
    if ((sid && askingSet.has(sid)) || cardAgents.has(name) || row.turn_outcome === "failed") return 0;
    if (sid && unreadSessions.has(sid)) return 1;
    if (h.board.state(row) === "working" || (sid && workingSet.has(sid))) return 2;
    if (wakesMap.has(name) || ciWatchesMap.has(name)) return 3;
    const rec = recencySec(row);
    if (rec > 0 && (nowSec - rec) <= expirySeconds) return 4;
    return 5;
  };
  const artifactRank = (row: Row): number => {
    const name = String(row.name);
    const sid = row.session_id ? String(row.session_id) : null;
    if (row.archived_at) return 6;
    if ((sid && askingSet.has(sid)) || cardAgents.has(name) || row.turn_outcome === "failed") return 0;
    if (sid && unreadSessions.has(sid)) return 1;
    if (h.board.state(row) === "working" || (sid && workingSet.has(sid))) return 2;
    if (wakesMap.has(name) || ciWatchesMap.has(name)) return 4;
    const rec = recencySec(row);
    if (rec > 0 && (nowSec - rec) <= expirySeconds) return 3;
    return 5;
  };
  const sortByRank = (rows: Row[], rankFn: (row: Row) => number): Row[] =>
    rows.sort((a, b) =>
      (rankFn(a) - rankFn(b))
      || (recencySec(b) - recencySec(a))
      || String(a.name).localeCompare(String(b.name)),
    );
  sortByRank(ownedRows, preRank);

  const hydratedRows = ownedRows.filter(r => !r.archived_at).slice(0, 60);
  const hydratedNames = hydratedRows.map((r) => String(r.name));
  const workingNames = hydratedRows
    .filter((r) => h.board.state(r) === "working" || (r.session_id && workingSet.has(String(r.session_id))))
    .map((r) => String(r.name));
  const artifactOrdered = sortByRank([...hydratedRows], artifactRank);
  const r2Agents = new Set(artifactOrdered.slice(0, 6).map((r) => String(r.name)));
  const mirrorAgents = new Set(artifactOrdered.slice(0, 12).map((r) => String(r.name)));
  const titledPostsByAgent = findLatestTitledPosts(h, hydratedNames);
  const userStepsByAgent = findLatestUserSteps(h.board, workingNames);

  for (let i = 0; i < ownedRows.length; i += 1) {
    const row = ownedRows[i];
    const name = String(row.name);
    ownedNames.add(name);
    if (statuses && (row.archived_at || !mirrorAgents.has(name))) continue;
    if (i >= 60 && !row.archived_at) continue;
    const relation: OverviewTrackRelation =
      String(row.pin || "").trim() === myName && String(row.spawned_by || "").trim() !== myName ? "pinned" : "spawned";
    const { track, collected } = await hydrateAgentTrack(
      row,
      relation,
      r2Agents.has(name),
      mirrorAgents.has(name),
      cardAgents.has(name),
      titledPostsByAgent.get(name) ?? null,
      userStepsByAgent.get(name) ?? null,
    );
    statuses?.set(name, track.status);
    ownedTracks.push(track);
    for (const d of collected.deliverables) allDeliverables.push(d);
    for (const r of collected.references) allReferences.push(r);
  }

  ownedTracks.sort((a, b) => {
    const pa = trackPriority(a);
    const pb = trackPriority(b);
    if (pa !== pb) return pa - pb;
    if (pa === 1) {
      return ((b.created ?? b.last_ts) - (a.created ?? a.last_ts)) || a.name.localeCompare(b.name);
    }
    return (b.last_ts - a.last_ts) || a.name.localeCompare(b.name);
  });

  // 2) Connected peers (parent coordinator, plus channel collaborators when not a coordinator).
  const connected: OverviewTrack[] = [];
  const connectedSeen = new Set<string>(ownedNames);
  const connectedRows: Array<{ row: Row; relation: OverviewTrackRelation }> = [];
  if (me && !statuses) {
    const parentCandidates = [
      typeof me.spawned_by === "string" ? me.spawned_by : "",
      typeof me.pin === "string" && me.pin !== "none" && me.pin !== "toplevel" ? me.pin : "",
    ].filter((c) => c && !connectedSeen.has(c));
    for (const pName of parentCandidates) {
      if (connectedSeen.has(pName)) continue;
      const pRow = h.board.one(`SELECT *, ${WORK} FROM agents WHERE name = ?`, pName);
      if (!pRow) continue;
      connectedSeen.add(pName);
      connectedRows.push({ row: pRow, relation: "parent" });
    }
    if (ownedTracks.length === 0 && me.channel) {
      const collabRows = h.board.all(
        `SELECT p.sender AS peer, max(p.ts) AS ts
         FROM posts p
         WHERE p.channel = ? AND p.sender NOT IN (?, ?, ?)
         GROUP BY p.sender
         ORDER BY ts DESC LIMIT 4`,
        me.channel, myName, person.id, SYSTEM,
      );
      for (const c of collabRows) {
        const cName = String(c.peer || "");
        if (!cName || connectedSeen.has(cName)) continue;
        const cRow = h.board.one(`SELECT *, ${WORK} FROM agents WHERE name = ?`, cName);
        if (!cRow) continue;
        connectedSeen.add(cName);
        connectedRows.push({ row: cRow, relation: "collaborator" });
      }
    }
  }
  if (connectedRows.length) {
    const cNames = connectedRows.map(({ row }) => String(row.name));
    const cWorking = connectedRows
      .filter(({ row }) => h.board.state(row) === "working" || (row.session_id && workingSet.has(String(row.session_id))))
      .map(({ row }) => String(row.name));
    const cTitled = findLatestTitledPosts(h, cNames);
    const cSteps = findLatestUserSteps(h.board, cWorking);
    for (const { row, relation } of connectedRows) {
      const n = String(row.name);
      const { track } = await hydrateAgentTrack(row, relation, false, false, undefined, cTitled.get(n) ?? null, cSteps.get(n) ?? null);
      connected.push(track);
    }
  }

  // 3) Deduplicate deliverables & references with merge semantics so approval flags, rel_path,
  //    summary, size, and offline `/brain/` URLs are never swallowed by earlier `attached_outputs`.
  const dedupList = (list: OverviewDeliverable[], cap: number): OverviewDeliverable[] => {
    const byKey = new Map<string, OverviewDeliverable>();
    const byRelKey = new Map<string, OverviewDeliverable>();
    const out: OverviewDeliverable[] = [];
    for (const item of list) {
      const key = normalizeDedupKey(item);
      const rKey = relDedupKey(item);
      const prev = byKey.get(key) ?? (rKey ? byRelKey.get(rKey) : undefined);
      if (prev) {
        mergeDeliverable(prev, item);
        byKey.set(key, prev);
        const mergedRel = relDedupKey(prev);
        if (mergedRel) byRelKey.set(mergedRel, prev);
        continue;
      }
      const copy = { ...item };
      byKey.set(key, copy);
      if (rKey) byRelKey.set(rKey, copy);
      out.push(copy);
    }
    out.sort((a, b) => ((b.mtime ?? 0) - (a.mtime ?? 0)) || a.name.localeCompare(b.name));
    return out.slice(0, cap);
  };

  // 4) Scheduled wakes for self + ALL owned tracks (populate metadata from all ownedRows so
  //    scheduled rows for tracks outside the 60-track hydration cap still carry agent_session).
  const scheduled: OverviewScheduled[] = [];
  if (!statuses && ownedNames.size > 0) {
    const agentMeta = new Map<string, { label: string; session: string | null; shape: string | null; color: string | null }>();
    if (me && myName) {
      const lk = parseLook(me.look);
      agentMeta.set(myName, { label: myLabel ?? myName, session: mySession, shape: lk.shape, color: lk.color });
    }
    for (const row of ownedRows) {
      const name = String(row.name);
      const lk = parseLook(row.look);
      agentMeta.set(name, {
        label: String(row.display_name || name),
        session: row.session_id ? String(row.session_id) : null,
        shape: lk.shape,
        color: lk.color,
      });
    }
    for (const t of ownedTracks) {
      if (!agentMeta.has(t.name)) {
        agentMeta.set(t.name, { label: t.display_name, session: t.session, shape: t.shape, color: t.color });
      }
    }
    for (const row of h.board.all("SELECT id, sender, channel, title, recipients, at FROM later WHERE at > ? ORDER BY at ASC", h.board.now())) {
      let recipients: string[] = [];
      try { recipients = JSON.parse(String(row.recipients)); } catch { continue; }
      const sender = String(row.sender ?? "").trim();
      const rowId = Number(row.id) || 0;
      const seenTargets = new Set<string>();
      for (const raw of recipients) {
        const cleaned = String(raw).replace(/^@/, "").trim();
        const resolved = h.board.find(cleaned)?.name ?? cleaned;
        if (!ownedNames.has(resolved) || seenTargets.has(resolved)) continue;
        seenTargets.add(resolved);
        const meta = agentMeta.get(resolved);
        scheduled.push({
          id: rowId,
          at: Math.round(Number(row.at) / 1000),
          channel: String(row.channel ?? "").trim(),
          title: String(row.title ?? "").trim() || String(row.channel ?? "Scheduled check"),
          sender,
          agent: resolved,
          agent_label: meta?.label ?? resolved,
          agent_session: meta?.session ?? null,
          agent_shape: meta?.shape ?? null,
          agent_color: meta?.color ?? null,
          self_wake: sender === resolved,
        });
      }
    }
  }

  const selfItems = statuses ? [] : imported ?? h.local?.items(mySession, true) ?? h.mirror.sessionItems(mySession);
  const workspaceFiles = extractWorkspaceFiles(selfItems, myMachine, mySession, 8);

  return {
    session: mySession,
    agent: myName,
    is_coordinator: ownedTracks.length > 0,
    workspace: {
      repo: myRepo,
      branch: myRepo && myName ? myName : null,
      cwd: myCwd,
      machine: myMachine,
      files: workspaceFiles,
    },
    tracks: ownedTracks.filter((t, i) => i < 60 || t.archived_at),
    connected,
    deliverables: dedupList(allDeliverables, 40),
    references: dedupList(allReferences, 16),
    scheduled: scheduled.slice(0, 40),
  };
}
