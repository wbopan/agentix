// Companion task Overview (`GET /v1/sessions/<id>/overview`): owned tracks with real status signals,
// aggregated deliverables & references, scheduled watches, and workspace context.

import type {
  OverviewDeliverable,
  OverviewDeliverableKind,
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
import { artifactKeysFor } from "./base";
import type { Hub } from "./hub";
import { liveBoard } from "./sessions";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "heic", "heif", "bmp", "tif", "tiff"]);
const HTML_EXTS = new Set(["html", "htm", "svg"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const CODE_EXTS = new Set([
  "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "c", "h", "cpp", "hpp",
  "java", "kt", "rb", "sh", "zsh", "bash", "json", "jsonl", "yaml", "yml", "toml", "css", "sql", "diff", "patch",
]);
const URL_RE = /https?:\/\/[^\s<>()[\]"'`]+/g;

function extOf(nameOrPath: string): string {
  const clean = nameOrPath.split("?")[0].split("#")[0];
  const base = clean.split("/").pop() ?? clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function basenameOf(pathStr: string): string {
  const clean = pathStr.replace(/\/+$/, "");
  return clean.split("/").pop() || clean;
}

function inferDeliverableKind(pathOrName: string): OverviewDeliverableKind {
  const ext = extOf(pathOrName);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (HTML_EXTS.has(ext)) return "html";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (ext === "pdf") return "pdf";
  if (CODE_EXTS.has(ext)) return "code";
  return "file";
}

function fsUrl(pathStr: string, machine?: string | null): string {
  const encodedPath = pathStr
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const base = `/v1/fs${encodedPath.startsWith("/") ? encodedPath : `/${encodedPath}`}`;
  return machine ? `${base}?machine=${encodeURIComponent(machine)}` : base;
}

function cleanLine(text: unknown, maxLen = 140): string {
  if (typeof text !== "string") return "";
  const first = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("```") && !l.startsWith("---")) ?? "";
  const plain = first
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > maxLen ? `${plain.slice(0, maxLen - 1).trimEnd()}…` : plain;
}

function parseLook(raw: unknown): { shape: string | null; color: string | null } {
  try {
    const parsed = JSON.parse(String(raw || "{}")) as Record<string, unknown>;
    return {
      shape: typeof parsed.shape === "string" && parsed.shape ? parsed.shape : null,
      color: typeof parsed.color === "string" && parsed.color ? parsed.color : null,
    };
  } catch {
    return { shape: null, color: null };
  }
}

function cardHasActionButtons(rawCard: unknown): boolean {
  if (typeof rawCard !== "string" || !rawCard.trim()) return false;
  try {
    const parsed = JSON.parse(rawCard) as { blocks?: Array<{ type?: unknown; elements?: unknown }> };
    if (!Array.isArray(parsed?.blocks)) return false;
    return parsed.blocks.some(
      (b) => b && b.type === "actions" && Array.isArray(b.elements) && b.elements.length > 0,
    );
  } catch {
    return false;
  }
}

function labelForLink(urlStr: string): { name: string; badge: string } {
  try {
    const u = new URL(urlStr);
    const host = u.host.replace(/^www\./, "");
    const ghPr = /^\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(u.pathname);
    if (host === "github.com" && ghPr) {
      return { name: `PR #${ghPr[2]}`, badge: ghPr[1] };
    }
    const ghIssue = /^\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(u.pathname);
    if (host === "github.com" && ghIssue) {
      return { name: `Issue #${ghIssue[2]}`, badge: ghIssue[1] };
    }
    const seg = u.pathname.split("/").filter(Boolean).pop();
    return { name: seg ? decodeURIComponent(seg).slice(0, 64) : host, badge: host };
  } catch {
    return { name: urlStr.slice(0, 64), badge: "Link" };
  }
}

function isLocalhostOrInternalLink(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.protocol !== "http:" && u.protocol !== "https:";
  } catch {
    return true;
  }
}

function normalizeDedupKey(item: OverviewDeliverable): string {
  if (item.kind === "link" && item.url) return `link:${item.url}`;
  if (item.path) return `path:${item.machine ?? ""}:${item.path}`;
  if (item.rel_path) return `rel:${item.session ?? ""}:${item.rel_path}`;
  return `id:${item.id}`;
}

function scoreForInlineThumb(item: OverviewDeliverable): number {
  switch (item.kind) {
    case "image": return 0;
    case "html": return 1;
    case "pdf": return 2;
    case "markdown": return 3;
    default: return 4;
  }
}

interface AgentCollectResult {
  deliverables: OverviewDeliverable[];
  references: OverviewDeliverable[];
  hasPendingApproval: boolean;
  latestMessageText: string;
  latestMessageAtMs: number;
  hasPendingCard: boolean;
}

async function collectForAgent(
  h: Hub,
  opts: {
    agentName: string | null;
    agentLabel: string | null;
    sessionId: string | null;
    channel: string | null;
    machine: string | null;
    includeR2: boolean;
    includeMirror: boolean;
  },
): Promise<AgentCollectResult> {
  const deliverables: OverviewDeliverable[] = [];
  const references: OverviewDeliverable[] = [];
  const seen = new Set<string>();
  let hasPendingApproval = false;
  let latestMessageText = "";
  let latestMessageAtMs = 0;
  let hasPendingCard = false;

  const pushDeliverable = (d: OverviewDeliverable) => {
    const key = normalizeDedupKey(d);
    if (seen.has(key)) return;
    seen.add(key);
    if (d.needs_review) hasPendingApproval = true;
    deliverables.push(d);
  };

  const pushReference = (r: OverviewDeliverable) => {
    const key = normalizeDedupKey(r);
    if (seen.has(key)) return;
    seen.add(key);
    references.push(r);
  };

  // 1) User-facing messages from `user_messages` (attached_outputs, interactive cards, links).
  if (opts.agentName) {
    // Scope user replies strictly to posts mentioning THIS agent so shared channels never dismiss another agent's card.
    const lastUserPostTs = opts.channel
      ? Number(
          h.board.one(
            `SELECT max(p.ts) AS ts
             FROM posts p
             JOIN mentions m ON m.seq = p.seq
             WHERE p.channel = ? AND p.sender = ? AND m.name = ?`,
            opts.channel,
            person.id,
            opts.agentName,
          )?.ts ?? 0,
        )
      : 0;
    const msgs = h.board.all(
      `SELECT id, text, attached_outputs, card, created_at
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
      // Check all recent messages after the user's last reply to this agent so a follow-up plain note
      // does not hide an earlier unanswered interactive action card.
      if (!hasPendingCard && createdAtMs > lastUserPostTs && cardHasActionButtons(m.card)) {
        hasPendingCard = true;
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
              if (isLocalhostOrInternalLink(ref)) continue;
              const linkMeta = labelForLink(ref);
              pushReference({
                id: `link:${ref}`,
                name: title || linkMeta.name,
                kind: "link",
                url: ref,
                session: opts.sessionId,
                owner_name: opts.agentName,
                owner_label: opts.agentLabel,
                mtime,
                badge: linkMeta.badge,
              });
            } else if (out.kind === "file") {
              const kind = inferDeliverableKind(ref);
              const name = title || basenameOf(ref);
              pushDeliverable({
                id: `file:${opts.machine ?? ""}:${ref}`,
                name,
                kind,
                path: ref,
                url: kind === "image" || kind === "html" ? fsUrl(ref, opts.machine) : null,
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
      // Extract external reference links from the 4 newest messages.
      if (i < 4 && typeof m.text === "string") {
        for (const match of m.text.matchAll(URL_RE)) {
          const rawUrl = match[0].replace(/[),.;:!?]+$/, "");
          if (isLocalhostOrInternalLink(rawUrl)) continue;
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

  // 2) R2 / durable artifacts stored on Hub (strictly read-only check of approval state).
  if (opts.includeR2 && opts.sessionId && h.env.STATE) {
    const keys = artifactKeysFor(h, opts.sessionId);
    const items = h.mirror.sessionItems(opts.sessionId);
    const arts = await h.artifacts.listArtifacts(opts.sessionId, keys, items, { readOnly: true });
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
    // 3) Read-only extraction from mirrored transcript items: walk newest-first so the latest
    //    version of each artifact wins, and never use tool timestamps to invalidate file approvals.
    const items = h.mirror.sessionItems(opts.sessionId);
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
        pushDeliverable({
          id: `art:${opts.sessionId}:${relPath}`,
          name,
          kind,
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
      pushDeliverable({
        id: `file:${opts.machine ?? ""}:${ref.rawPath}`,
        name: basenameOf(ref.rel),
        kind,
        path: ref.rawPath,
        url: kind === "image" || kind === "html" ? fsUrl(ref.rawPath, opts.machine) : null,
        machine: opts.machine,
        session: opts.sessionId,
        owner_name: opts.agentName,
        owner_label: opts.agentLabel,
      });
    }
  }

  return { deliverables, references, hasPendingApproval, latestMessageText, latestMessageAtMs, hasPendingCard };
}

/** Extracts up to `limit` recently edited or read workspace files from mirrored transcript items. */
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
    case "needs_input": return 0;
    case "working": return 1;
    case "ready": return 2;
    case "idle": return 3;
  }
}

/** Computes the companion task overview for `id` (session id or board agent name). */
export async function sessionOverview(h: Hub, id: string): Promise<SessionOverview> {
  const me = h.board.bySession(id) ?? h.board.agent(id);
  const myName = me ? String(me.name) : null;
  const myLabel = me ? String(me.display_name || me.name) : null;
  const mySession = me?.session_id ? String(me.session_id) : id;
  const myMachine = me?.machine ? String(me.machine) : (h.board.machineOf(id) ?? h.mirror.owner(id) ?? null);
  const myRepo = me?.repo && String(me.repo) !== "none" ? String(me.repo) : null;
  const myCwd = me?.cwd ? String(me.cwd) : (h.mirror.summary(mySession)?.cwd ? String(h.mirror.summary(mySession)?.cwd) : null);

  const liveAnswers = await liveBoard(h);
  const askingSet = new Set<string>();
  const workingSet = new Set<string>();
  const poses = new Map<string, string>();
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
        liveSubagents.push({
          name: subId,
          display_name: String(sub?.title || sub?.name || "Subagent"),
          brief_title: String(sub?.brief_title || ""),
          session: subId,
          shape: null,
          color: null,
          relation: "subagent",
          state,
          pose: String(sub?.pose || (isWorking ? "working" : "idle")),
          status,
          status_reason: statusReason,
          summary: cleanLine(sub?.activity || sub?.brief_title || ""),
          last_ts: Math.round(Number(sub?.updated) || Date.now() / 1000),
          last_work: Math.round(Number(sub?.updated) || Date.now() / 1000),
          unread: false,
          next_wake: null,
          next_wake_title: null,
          subagent: true,
          ...(typeof sub?.since === "number" ? { since: sub.since } : {}),
          artifacts: [],
        });
      }
    }
  }

  const wakesMap = h.board.upcomingWakes();

  // Helper to hydrate a board agent row into an OverviewTrack + its deliverables/references.
  const hydrateAgentTrack = async (
    row: Row,
    relation: OverviewTrackRelation,
    includeR2: boolean,
    includeMirror: boolean,
  ): Promise<{ track: OverviewTrack; collected: AgentCollectResult }> => {
    const name = String(row.name);
    const displayName = String(row.display_name || name);
    const briefTitle = String(row.brief_title || "");
    const sid = row.session_id ? String(row.session_id) : null;
    const channel = String(row.channel || name);
    const machine = row.machine ? String(row.machine) : null;
    const look = parseLook(row.look);

    const baseState = h.board.state(row);
    const isAsking = Boolean(sid && askingSet.has(sid));
    const isWorking = baseState === "working" || Boolean(sid && workingSet.has(sid));
    const state = isAsking ? "asking" : isWorking ? "working" : baseState;
    const pose = isAsking ? "asking" : (sid && poses.get(sid)) || (isWorking ? "working" : "idle");

    const sum = sid ? h.mirror.summary(sid) : null;
    const unreadAt = Number(sum?.unread_at) || 0;
    const readAt = Number(sum?.read_at) || 0;
    const unread = unreadAt > readAt;

    const collected = await collectForAgent(h, {
      agentName: name,
      agentLabel: displayName,
      sessionId: sid,
      channel,
      machine,
      includeR2,
      includeMirror,
    });

    // Latest board post title by this agent as fallback summary.
    let latestPostTitle = "";
    let latestPostTsMs = 0;
    if (row.last_post) {
      const lp = h.board.one("SELECT title, text, ts FROM posts WHERE seq = ?", row.last_post);
      if (lp) {
        latestPostTitle = cleanLine(lp.title || lp.text);
        latestPostTsMs = Number(lp.ts) || 0;
      }
    }

    const summary = collected.latestMessageText || latestPostTitle || cleanLine(briefTitle);
    const lastWorkSec = typeof row.last_work === "number" && row.last_work > 0 ? row.last_work : null;
    const lastTs = Math.max(
      Math.round((Number(row.created) || 0) / 1000),
      Math.round(latestPostTsMs / 1000),
      Math.round(collected.latestMessageAtMs / 1000),
      lastWorkSec ? Math.round(lastWorkSec) : 0,
      Number(sum?.updated) || 0,
    );

    let status: OverviewTrackStatus = "idle";
    let statusReason: OverviewStatusReason | null = null;
    if (isAsking) {
      status = "needs_input";
      statusReason = "question";
    } else if (collected.hasPendingCard) {
      status = "needs_input";
      statusReason = "card";
    } else if (collected.hasPendingApproval) {
      status = "needs_input";
      statusReason = "approval";
    } else if (isWorking) {
      status = "working";
      statusReason = "working";
    } else if (unread) {
      status = "ready";
      statusReason = "unread";
    }

    const wake = wakesMap.get(name);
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
        last_ts: lastTs,
        last_work: lastWorkSec,
        unread,
        next_wake: wake?.at ?? null,
        next_wake_title: wake?.title || null,
        subagent: false,
        artifacts: inlineArts,
      },
      collected,
    };
  };

  // 1) Owned tracks (spawned_by == myName OR pin == myName).
  const ownedRows: Row[] = myName
    ? h.board.all(
        `SELECT *, ${WORK} FROM agents WHERE name != ? AND (spawned_by = ? OR pin = ?)`,
        myName,
        myName,
        myName,
      )
    : [];

  // Collect self deliverables, references, and workspace files.
  const selfCollected = await collectForAgent(h, {
    agentName: myName,
    agentLabel: myLabel,
    sessionId: mySession,
    channel: me ? String(me.channel || me.name) : null,
    machine: myMachine,
    includeR2: true,
    includeMirror: true,
  });

  const allDeliverables: OverviewDeliverable[] = [...selfCollected.deliverables];
  const allReferences: OverviewDeliverable[] = [...selfCollected.references];
  const ownedTracks: OverviewTrack[] = [...liveSubagents];
  const ownedNames = new Set<string>(myName ? [myName] : []);

  // Lightweight pre-rank across ALL ownedRows so the 60-track hydration cap never drops
  // active/asking/unread tracks or agents with potential interactive cards.
  const recencySec = (row: Row): number => {
    const lw = Number(row.last_work) || 0;
    const cr = Math.round((Number(row.created) || 0) / 1000);
    return Math.max(lw, cr);
  };
  const allOwnedNamesList = ownedRows.map((r) => String(r.name));
  const cardAgents = new Set<string>();
  const unreadSessions = new Set<string>();
  if (ownedRows.length > 60) {
    if (allOwnedNamesList.length) {
      // Only promote agents that actually have an UNANSWERED interactive action card (never answered or display-only cards).
      for (const r of h.board.all(
        `SELECT um.agent, um.card
         FROM user_messages um
         JOIN agents a ON a.name = um.agent
         WHERE um.card != ''
           AND um.agent IN (SELECT value FROM json_each(?))
           AND um.created_at > COALESCE((
             SELECT max(p.ts)
             FROM posts p
             JOIN mentions m ON m.seq = p.seq
             WHERE p.channel = COALESCE(NULLIF(a.channel, ''), a.name)
               AND p.sender = ?
               AND m.name = a.name
           ), 0)`,
        JSON.stringify(allOwnedNamesList),
        person.id,
      )) {
        if (cardHasActionButtons(r.card)) {
          cardAgents.add(String(r.agent));
        }
      }
    }
    const allOwnedSids = ownedRows.map((r) => (r.session_id ? String(r.session_id) : "")).filter(Boolean);
    if (allOwnedSids.length) {
      for (const r of h.board.all(
        `SELECT id, summary FROM sessions WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(allOwnedSids),
      )) {
        try {
          const sum = JSON.parse(String(r.summary || "{}")) as Record<string, unknown>;
          if ((Number(sum.unread_at) || 0) > (Number(sum.read_at) || 0)) {
            unreadSessions.add(String(r.id));
          }
        } catch {
          // Ignore malformed mirrored summary JSON.
        }
      }
    }
  }
  const preRank = (row: Row): number => {
    const name = String(row.name);
    const sid = row.session_id ? String(row.session_id) : null;
    if ((sid && askingSet.has(sid)) || cardAgents.has(name)) return 0;
    if (h.board.state(row) === "working" || (sid && workingSet.has(sid))) return 1;
    if (sid && unreadSessions.has(sid)) return 2;
    return 3;
  };
  ownedRows.sort((a, b) =>
    (preRank(a) - preRank(b))
    || (recencySec(b) - recencySec(a))
    || String(a.name).localeCompare(String(b.name)),
  );

  for (let i = 0; i < ownedRows.length; i += 1) {
    const row = ownedRows[i];
    const name = String(row.name);
    ownedNames.add(name);
    if (i >= 60) continue;
    const relation: OverviewTrackRelation = String(row.spawned_by || "") === myName ? "spawned" : "pinned";
    const { track, collected } = await hydrateAgentTrack(row, relation, i < 6, i < 12);
    ownedTracks.push(track);
    for (const d of collected.deliverables) allDeliverables.push(d);
    for (const r of collected.references) allReferences.push(r);
  }

  ownedTracks.sort((a, b) =>
    (trackPriority(a) - trackPriority(b))
    || (b.last_ts - a.last_ts)
    || a.name.localeCompare(b.name),
  );

  // 2) Connected peers (parent coordinator, plus channel collaborators when not a coordinator).
  const connected: OverviewTrack[] = [];
  const connectedSeen = new Set<string>(ownedNames);
  if (me) {
    const parentCandidates = [
      typeof me.spawned_by === "string" ? me.spawned_by : "",
      typeof me.pin === "string" && me.pin !== "none" && me.pin !== "toplevel" ? me.pin : "",
    ].filter((c) => c && !connectedSeen.has(c));
    for (const pName of parentCandidates) {
      if (connectedSeen.has(pName)) continue;
      const pRow = h.board.one(`SELECT *, ${WORK} FROM agents WHERE name = ?`, pName);
      if (!pRow) continue;
      connectedSeen.add(pName);
      const { track } = await hydrateAgentTrack(pRow, "parent", false, false);
      connected.push(track);
    }

    if (ownedTracks.length === 0 && me.channel) {
      const collabRows = h.board.all(
        `SELECT p.sender AS peer, max(p.ts) AS ts
         FROM posts p
         WHERE p.channel = ? AND p.sender NOT IN (?, ?, ?)
         GROUP BY p.sender
         ORDER BY ts DESC LIMIT 4`,
        me.channel,
        myName,
        person.id,
        SYSTEM,
      );
      for (const c of collabRows) {
        const cName = String(c.peer || "");
        if (!cName || connectedSeen.has(cName)) continue;
        const cRow = h.board.one(`SELECT *, ${WORK} FROM agents WHERE name = ?`, cName);
        if (!cRow) continue;
        connectedSeen.add(cName);
        const { track } = await hydrateAgentTrack(cRow, "collaborator", false, false);
        connected.push(track);
      }
    }
  }

  // 3) Deduplicate deliverables & references.
  const dedupList = (list: OverviewDeliverable[], cap: number): OverviewDeliverable[] => {
    const seen = new Set<string>();
    const out: OverviewDeliverable[] = [];
    for (const item of list) {
      const key = normalizeDedupKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    out.sort((a, b) => ((b.mtime ?? 0) - (a.mtime ?? 0)) || a.name.localeCompare(b.name));
    return out.slice(0, cap);
  };

  // 4) Scheduled wakes for self + ALL owned tracks (populate metadata from all ownedRows so
  //    scheduled rows for tracks outside the 60-track hydration cap still carry agent_session).
  const scheduled: OverviewScheduled[] = [];
  if (ownedNames.size > 0) {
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

  const selfItems = h.mirror.sessionItems(mySession);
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
    tracks: ownedTracks.slice(0, 60),
    connected,
    deliverables: dedupList(allDeliverables, 40),
    references: dedupList(allReferences, 16),
    scheduled: scheduled.slice(0, 40),
  };
}
