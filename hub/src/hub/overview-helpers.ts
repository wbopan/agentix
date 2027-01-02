// Helpers for Overview ownership traversal, URL filtering, path canonicalization, and deliverable merging.

import type { OverviewDeliverable, OverviewDeliverableKind, OverviewWaitKind } from "@agentix/protocol";
import type { Hub } from "./hub";
import { person } from "../text";
import { WORK, type Row } from "../board";
import { stripHiddenBlocks } from "../messages";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "heic", "heif", "bmp", "tif", "tiff"]);
const HTML_EXTS = new Set(["html", "htm", "svg"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const CODE_EXTS = new Set([
  "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "c", "h", "cpp", "hpp",
  "java", "kt", "rb", "sh", "zsh", "bash", "json", "jsonl", "yaml", "yml", "toml", "css", "sql", "diff", "patch",
]);

// Stop URLs before whitespace, brackets, quotes, Markdown emphasis, em-dash, ellipsis, and CJK
// full-width punctuation, while permitting single-level balanced parentheses (e.g. Wikipedia URLs)
// in strictly linear time (no nested quantifiers).
const URL_CLASS = "[^\\s<>()[\\]\"'`*\\u2014\\u2018-\\u201F\\u2026\\u3000-\\u303F\\uFF00-\\uFFEF]";
const URL_BODY = `${URL_CLASS}+(?:\\(${URL_CLASS}+\\)${URL_CLASS}*)*`;
export const URL_RE = new RegExp(`https?:\\/\\/${URL_BODY}`, "g");
export const MD_LINK_RE = new RegExp(`\\[([^\\]\\n]{1,120})\\]\\((https?:\\/\\/${URL_BODY})[)）]`, "g");

/** Non-live status signals (unanswered cards, pending approvals, unread replies) expire after 24h. */
export const STALE_SIGNAL_SEC = 24 * 3600;
export const STALE_SIGNAL_MS = STALE_SIGNAL_SEC * 1000;

const GITHUB_PIPELINE_PATH_RE = /^\/[^/]+\/[^/]+\/(?:pull\/\d+|pulls|actions|runs|commits?|compare|blob|tree|checks)(?:\/|$)/i;
const DOC_HOST_RE = /^(?:docs|developer|developers|dev|help|guide|guides|wiki|blog)\./i;
const MACHINE_ENDPOINT_PATH_RE = /(?:^\/v\d+(?:\/(?:chat|completions|models|messages|responses|embeddings|audio|images|files|batches|moderations|assistants|threads|runs|realtime)(?:\/|$)|\/?$)|^\/(?:health|metrics)\/?$|\/(?:healthz|readyz|livez)(?:\/|$)|^\/api\/(?:v\d+|health|healthz|readyz|livez|metrics|status)(?:\/|$))/i;

function extOf(nameOrPath: string): string {
  const clean = nameOrPath.split("?")[0].split("#")[0];
  const base = clean.split("/").pop() ?? clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function basenameOf(pathStr: string): string {
  const clean = pathStr.replace(/\/+$/, "");
  return clean.split("/").pop() || clean;
}

export function inferDeliverableKind(pathOrName: string): OverviewDeliverableKind {
  const ext = extOf(pathOrName);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (HTML_EXTS.has(ext)) return "html";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (ext === "pdf") return "pdf";
  if (CODE_EXTS.has(ext)) return "code";
  return "file";
}

export function fsUrl(pathStr: string, machine?: string | null): string {
  const encodedPath = pathStr
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const base = `/v1/fs${encodedPath.startsWith("/") ? encodedPath : `/${encodedPath}`}`;
  return machine ? `${base}?machine=${encodeURIComponent(machine)}` : base;
}

export function cleanLine(text: unknown, maxLen = 140): string {
  if (typeof text !== "string") return "";
  const first = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("```") && !l.startsWith("---")) ?? "";
  const plain = first
    .replace(/^#+\s+/, "")
    .replace(/^>\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
    .replace(/(?<!\w)__(?=\S)([^_\n]*[\s\u4e00-\u9fff][^_\n]*)(?<=\S)__(?!\w)/g, "$1")
    .replace(/(^|\s)\*(?=\S)|(?<=\S)\*(?=\s|$|[.,!?;:，。！？；：）)])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > maxLen ? `${plain.slice(0, maxLen - 1).trimEnd()}…` : plain;
}

export function parseLook(raw: unknown): { shape: string | null; color: string | null } {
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

export function cardHasActionButtons(rawCard: unknown, design?: unknown): boolean {
  if (typeof rawCard !== "string" || !rawCard.trim()) return false;
  try {
    if (typeof design === "string" && design && JSON.parse(design)?.options?.length) return true;
    const parsed = JSON.parse(rawCard) as { blocks?: Array<{ type?: unknown; elements?: unknown }> };
    if (!Array.isArray(parsed?.blocks)) return false;
    return parsed.blocks.some(
      (b) => b && b.type === "actions" && Array.isArray(b.elements) && b.elements.length > 0,
    );
  } catch {
    return false;
  }
}

export function labelForLink(urlStr: string): { name: string; badge: string } {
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

export function cleanLinkTitle(raw: string): string {
  const cleaned = raw.replace(/[*_`#]+/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned || /^https?:\/\//i.test(cleaned)) return "";
  if (/^(link|here|url|链接|这里|点此|点击查看)$/i.test(cleaned)) return "";
  return cleaned.length > 72 ? `${cleaned.slice(0, 71).trimEnd()}…` : cleaned;
}

export function isExcludedReferenceUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== "http:" && u.protocol !== "https:") return true;
    const host = u.host.toLowerCase().replace(/^www\./, "");
    if (host === "github.com" && GITHUB_PIPELINE_PATH_RE.test(u.pathname)) {
      return true;
    }
    if (!DOC_HOST_RE.test(host) && MACHINE_ENDPOINT_PATH_RE.test(u.pathname)) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function isBrainUrl(urlStr: string | null | undefined): boolean {
  return typeof urlStr === "string" && (urlStr.includes("/brain/") || urlStr.includes("/artifacts/"));
}

export function canonicalArtifactPath(pathStr: string): string | null {
  const cleaned = pathStr.trim().replace(/^file:\/\//i, "").split("#")[0].split("?")[0];
  const m = /^(?:~\/|\/(?:home|Users)\/[^/]+\/)artifacts\/([A-Za-z0-9._-]+)\/(.+)$/.exec(cleaned);
  if (!m) return null;
  const rel = m[2].replace(/^\/+/, "").replace(/\/+$/, "");
  return rel ? `${m[1]}/${rel}` : null;
}

export function relDedupKey(item: OverviewDeliverable): string | null {
  if (item.kind === "link" || !item.rel_path || !item.session) return null;
  const rel = item.rel_path.replace(/^\/+/, "").replace(/\/+$/, "");
  return rel ? `rel:${item.session}:${rel}` : null;
}

export function normalizeDedupKey(item: OverviewDeliverable): string {
  if (item.kind === "link" && item.url) return `link:${item.url}`;
  if (item.path) {
    const canonArt = canonicalArtifactPath(item.path);
    if (canonArt) return `artifact:${item.machine ?? ""}:${canonArt}`;
    return `path:${item.machine ?? ""}:${item.path}`;
  }
  const relKey = relDedupKey(item);
  if (relKey) return relKey;
  return `id:${item.id}`;
}

export function mergeDeliverable(prev: OverviewDeliverable, incoming: OverviewDeliverable): void {
  if (incoming.needs_review) prev.needs_review = true;
  if ((incoming.mtime ?? 0) > (prev.mtime ?? 0)) prev.mtime = incoming.mtime;
  if (!prev.rel_path && incoming.rel_path) prev.rel_path = incoming.rel_path;
  if (!prev.summary && incoming.summary) prev.summary = incoming.summary;
  if (prev.size == null && incoming.size != null) prev.size = incoming.size;
  if (!prev.owner_name && incoming.owner_name) prev.owner_name = incoming.owner_name;
  if (!prev.owner_label && incoming.owner_label) prev.owner_label = incoming.owner_label;
  if (!prev.session && incoming.session) prev.session = incoming.session;
  if (!prev.path && incoming.path) {
    prev.path = incoming.path;
  } else if (prev.path?.startsWith("~/") && incoming.path?.startsWith("/")) {
    prev.path = incoming.path;
  }
  if (isBrainUrl(incoming.url) && !isBrainUrl(prev.url)) {
    prev.url = incoming.url;
    prev.id = incoming.id;
  } else if (!prev.url && incoming.url) {
    prev.url = incoming.url;
  }
  if (incoming.kind === "link" && incoming.url) {
    const fallback = labelForLink(incoming.url).name;
    if (prev.name === fallback && incoming.name !== fallback) {
      prev.name = incoming.name;
    }
  }
}

export function scoreForInlineThumb(item: OverviewDeliverable): number {
  switch (item.kind) {
    case "image": return 0;
    case "html": return 1;
    case "pdf": return 2;
    case "markdown": return 3;
    default: return 4;
  }
}

const MAX_OWNED_DEPTH = 8;

export function isUnpinnedAgent(row: Row): boolean {
  const pin = typeof row.pin === "string" ? row.pin.trim() : "";
  return !pin || pin === "none";
}

/**
 * Collects all board agents owned by `myName` for Overview:
 * 1) Direct children (`spawned_by = myName`) and directly pinned tracks (`pin = myName`).
 * 2) Legacy pre-`spawned_by` agents (`spawned_by` NULL/empty, unpinned) living in `myName`'s
 *    namesake channel when `myName` owns that channel (root or pinned coordinator).
 * 3) Transitive descendants spawned through unpinned intermediaries (`pin = 'none'`), stopping at
 *    any pinned sub-coordinator so its own tracks remain scoped to its own Overview and excluding
 *    descendants explicitly pinned to `toplevel` or another coordinator.
 */
export function collectOwnedRows(
  board: { all(query: string, ...bindings: unknown[]): Row[] },
  me: Row | undefined,
  myName: string | null,
): Row[] {
  if (!me || !myName) return [];
  const myChannel = typeof me.channel === "string" ? me.channel.trim() : "";
  const mySpawnedBy = typeof me.spawned_by === "string" ? me.spawned_by.trim() : "";
  const ownsNamesakeChannel =
    (myChannel === "" || myChannel === myName)
    && (!mySpawnedBy || !isUnpinnedAgent(me));

  const directRows = board.all(
    `SELECT *, ${WORK} FROM agents
     WHERE name != ?
       AND (
         spawned_by = ?
         OR pin = ?
         OR (? = 1 AND COALESCE(spawned_by, '') = '' AND COALESCE(NULLIF(trim(pin), ''), 'none') = 'none' AND channel = ?)
       )`,
    myName,
    myName,
    myName,
    ownsNamesakeChannel ? 1 : 0,
    myName,
  );

  const owned: Row[] = [];
  const seen = new Set<string>([myName]);
  let frontier: string[] = [];
  for (const row of directRows) {
    const name = String(row.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    owned.push(row);
    if (isUnpinnedAgent(row)) frontier.push(name);
  }

  for (let depth = 0; depth < MAX_OWNED_DEPTH && frontier.length > 0; depth += 1) {
    const childRows = board.all(
      `SELECT *, ${WORK} FROM agents
       WHERE spawned_by IN (SELECT value FROM json_each(?))
         AND name != ?
         AND COALESCE(NULLIF(trim(pin), ''), 'none') IN ('none', ?)`,
      JSON.stringify(frontier),
      myName,
      myName,
    );
    const nextFrontier: string[] = [];
    for (const row of childRows) {
      const name = String(row.name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      owned.push(row);
      if (isUnpinnedAgent(row)) nextFrontier.push(name);
    }
    frontier = nextFrontier;
  }

  return owned;
}

/**
 * Within the configured expiry window, live decisions have independent status.
 * Only legacy cards infer an answer from the latest reply to that agent.
 */
export function findPendingCardAgents(h: Hub, agentNames: string[], nowMs: number): Set<string> {
  const out = new Set<string>();
  if (!agentNames.length) return out;
  const minCreatedAt = nowMs - h.board.policies.overviewExpiryHours * 3600_000;
  for (const r of h.board.all(`SELECT DISTINCT um.agent FROM user_messages um
      WHERE um.agent IN (SELECT value FROM json_each(?)) AND um.created_at>=? AND um.widget!=''
      AND CASE WHEN json_valid(um.widget) THEN json_extract(um.widget,'$.type') END='draft'
      AND NOT EXISTS (SELECT 1 FROM draft_receipts r WHERE r.id=um.id)`, JSON.stringify(agentNames), minCreatedAt)) {
    out.add(r.agent);
  }
  for (const r of h.board.all(
    `SELECT um.agent, um.card, um.card_design
     FROM user_messages um
     JOIN agents a ON a.name = um.agent
     LEFT JOIN decisions d ON d.message_id = um.id
     WHERE um.card != ''
       AND um.created_at >= ?
       AND um.agent IN (SELECT value FROM json_each(?))
       AND (d.status = 'open' OR (d.status IS NULL AND um.created_at > COALESCE((
         SELECT max(p.ts)
         FROM posts p
         JOIN mentions m ON m.seq = p.seq
         WHERE p.channel = COALESCE(NULLIF(a.channel, ''), a.name)
           AND p.sender = ?
           AND m.name = a.name
       ), 0)))`,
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

export interface UpcomingWakeInfo {
  at: number;
  title: string;
  text: string;
}

export interface ActiveCiWatchInfo {
  detail: string;
  expires: number;
}

function shortRepoName(repo: string): string {
  const parts = repo.split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : repo;
}

/** Deterministic concise single-line label for an active `ci_watches` row. */
export function formatCiWatchDetail(row: Row): string {
  const repo = shortRepoName(String(row.repo ?? "").trim());
  const rawTarget = String(row.target ?? "").trim();
  const target = rawTarget.startsWith("#") ? rawTarget : rawTarget.slice(0, 7);
  let pendingCount = 0;
  try {
    const parsed = JSON.parse(String(row.pending || "[]"));
    if (Array.isArray(parsed)) pendingCount = parsed.length;
  } catch { /* ignore malformed pending JSON */ }
  const failureOnly = Boolean(Number(row.failure_only));
  const base = ["CI", repo, target].filter(Boolean).join(" ");
  if (pendingCount > 0) return `${base} (${pendingCount} left)`;
  if (failureOnly) return `${base} (on failure)`;
  return base;
}

/** Earliest-expiring active GitHub CI watch per agent name. */
export function collectActiveCiWatches(
  board: { all(query: string, ...bindings: unknown[]): Row[]; now(): number },
): Map<string, ActiveCiWatchInfo> {
  const out = new Map<string, ActiveCiWatchInfo>();
  for (const row of board.all(
    "SELECT agent, repo, target, pending, failure_only, expires FROM ci_watches WHERE expires > ? ORDER BY expires ASC",
    board.now(),
  )) {
    const agent = String(row.agent ?? "").trim();
    if (!agent || out.has(agent)) continue;
    const detail = formatCiWatchDetail(row);
    if (detail) {
      out.set(agent, { detail, expires: Math.round(Number(row.expires) / 1000) });
    }
  }
  return out;
}

/** Batch-fetches the latest turn-opening `role = 'user'` step (`turn_start != 0`, excluding mid-turn steers) per agent. */
export function findLatestUserSteps(
  board: { all(query: string, ...bindings: unknown[]): Row[] },
  agentNames: string[],
): Map<string, { text: string; ts: number }> {
  const out = new Map<string, { text: string; ts: number }>();
  if (!agentNames.length) return out;
  for (const r of board.all(
    `SELECT s.agent, s.text, s.ts
     FROM steps s
     JOIN (
       SELECT agent, max(step) AS max_step
       FROM steps
       WHERE agent IN (SELECT value FROM json_each(?))
         AND role = 'user'
         AND turn_start != 0
       GROUP BY agent
     ) latest ON s.agent = latest.agent AND s.step = latest.max_step`,
    JSON.stringify(agentNames),
  )) {
    out.set(String(r.agent), { text: String(r.text ?? ""), ts: Number(r.ts) || 0 });
  }
  return out;
}

const BOARD_POST_HEAD_RE = /^##[ \t]+(?:[a-z0-9][a-z0-9-]*)?#\d+(?:[ \t]+([^\n]*))?\nFrom [^\n]+, \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/gmi;
const PRIVATE_WAKE_HEAD_RE = /^##[ \t]+Private wake in [^\n:]+:[ \t]*([^\n]*)$/gmi;
const CI_WAKE_RE = /^\[agentix\] GitHub CI ([^\s]+)\s+([a-f0-9]{7,40})\s+[^\s]+\s+\d+:\s*([a-z_]+)/i;

/** Extracts the triggering post or private/CI wake title from a board-delivered user step;
 *  returns empty string for direct human chat turns or untitled posts so stale/unrelated headings are never reused. */
export function extractTurnTriggerTitle(stepText: string): string {
  if (!stepText) return "";
  const visible = stripHiddenBlocks(stepText)
    .replace(/\r\n/g, "\n")
    .replace(/<cited\b[^>]*>[\s\S]*?<\/cited>/gi, "")
    .trimStart();
  if (!visible) return "";

  if (visible.startsWith("[agentix] GitHub CI ")) {
    const ci = CI_WAKE_RE.exec(visible);
    return ci ? cleanLine(`CI ${shortRepoName(ci[1])} ${ci[2].slice(0, 7)}: ${ci[3]}`) : "";
  }

  const isBoardEnvelope = visible.startsWith("New posts for you on the board,");
  const isRawPrivateWake = visible.startsWith("## Private wake in ");
  if (!isBoardEnvelope && !isRawPrivateWake) return "";

  let lastPost = "";
  if (isBoardEnvelope) {
    for (const m of visible.matchAll(BOARD_POST_HEAD_RE)) {
      const candidate = cleanLine(m[1] ?? "");
      if (candidate) lastPost = candidate;
    }
    if (lastPost) return lastPost;
  }

  let lastPrivate = "";
  for (const m of visible.matchAll(PRIVATE_WAKE_HEAD_RE)) {
    const candidate = cleanLine(m[1] ?? "");
    if (candidate) lastPrivate = candidate;
  }
  return lastPrivate;
}

export interface LiveActiveStep {
  title: string;
  snapshotAtMs: number;
  stepAtMs: number;
  integerSec: boolean;
}

/** Collects current-turn active checklist steps from live `/v1/board` answers, converting runner-clock
 *  step timestamps into Hub-clock timestamps (`snapshotAtMs - stepAgeMs`) to avoid cross-machine skew. */
export function collectLiveActiveSteps(
  liveAnswers: [string, Row][],
  cache: Map<string, { at: number; data: Row }>,
  fallbackNowMs: number,
): Map<string, LiveActiveStep> {
  const out = new Map<string, LiveActiveStep>();
  for (const [machineName, data] of liveAnswers) {
    if (!data?.active_steps || typeof data.active_steps !== "object") continue;
    const snapshotAtMs = cache.get(machineName)?.at ?? fallbackNowMs;
    const runnerNowSec = typeof data?.now === "number" && data.now > 0 ? data.now : 0;
    const stepTsMap = data?.active_step_ts && typeof data.active_step_ts === "object"
      ? (data.active_step_ts as Record<string, unknown>)
      : null;
    for (const [sid, step] of Object.entries(data.active_steps as Record<string, unknown>)) {
      const cleaned = cleanLine(step);
      if (!cleaned) continue;
      const rawStepTs = stepTsMap ? Number(stepTsMap[sid]) : NaN;
      let stepAtMs = 0;
      let integerSec = false;
      if (runnerNowSec > 0 && Number.isFinite(rawStepTs) && rawStepTs > 0) {
        stepAtMs = Math.max(1, snapshotAtMs - Math.max(0, Math.round((runnerNowSec - rawStepTs) * 1000)));
        integerSec = Number.isInteger(rawStepTs);
      }
      out.set(String(sid), { title: cleaned, snapshotAtMs, stepAtMs, integerSec });
    }
  }
  return out;
}

/** Deterministic 4-tier single-line description for an actively executing track:
 *  1) Current-turn in_progress checklist step (from Runner `/v1/board`, turn-gated by snapshot + step timestamps),
 *  2) Current-turn `send_message` first line (plain Markdown stripped, no filler heuristics),
 *  3) Current-turn outgoing titled post or inbound board/wake trigger title,
 *  4) `brief_title` fallback. */
export function resolveWorkingDetail(opts: {
  activeStep: string | null;
  activeStepSnapshotAtMs?: number;
  activeStepAtMs?: number;
  activeStepIntegerSec?: boolean;
  latestMessageText: string;
  latestMessageAtMs: number;
  latestPostTitle: string;
  latestTitledPostTsMs: number;
  latestUserStep: { text: string; ts: number } | null;
  lastIdleAtMs: number;
  briefTitle: string;
}): string | null {
  const userStepTs = opts.latestUserStep?.ts ?? 0;
  const lastIdleAt = opts.lastIdleAtMs > 0 ? opts.lastIdleAtMs : 0;
  const hasCurrentTurnUserStep = userStepTs > 0 && userStepTs >= lastIdleAt;
  const inCurrentTurn = (tsMs: number): boolean => {
    if (tsMs <= 0) return false;
    if (hasCurrentTurnUserStep) return tsMs >= userStepTs;
    if (lastIdleAt > 0) return tsMs > lastIdleAt;
    return true;
  };
  const inCurrentTurnWholeSec = (tsMs: number): boolean => {
    if (tsMs <= 0) return false;
    if (hasCurrentTurnUserStep) return tsMs >= Math.floor(userStepTs / 1000) * 1000;
    if (lastIdleAt > 0) return tsMs >= Math.floor(lastIdleAt / 1000) * 1000;
    return true;
  };

  const step = cleanLine(opts.activeStep);
  const snapAt = opts.activeStepSnapshotAtMs ?? 0;
  const stepAt = opts.activeStepAtMs ?? 0;
  const snapOk = snapAt <= 0 || inCurrentTurn(snapAt);
  const stepOk = stepAt <= 0 || (opts.activeStepIntegerSec ? inCurrentTurnWholeSec(stepAt) : inCurrentTurn(stepAt));
  if (step && snapOk && stepOk) return step;

  if (opts.latestMessageText && inCurrentTurn(opts.latestMessageAtMs)) {
    return opts.latestMessageText;
  }
  if (opts.latestPostTitle && inCurrentTurn(opts.latestTitledPostTsMs)) {
    return opts.latestPostTitle;
  }
  if (hasCurrentTurnUserStep && opts.latestUserStep?.text) {
    const triggerTitle = extractTurnTriggerTitle(opts.latestUserStep.text);
    if (triggerTitle) return triggerTitle;
  }
  return opts.briefTitle || null;
}

/** Deterministic single-line description for an idle track waiting on a CI watch or scheduled wake. */
export function resolveWaitingDetail(opts: {
  ciWatch: ActiveCiWatchInfo | null;
  wake: UpcomingWakeInfo | null;
  briefTitle: string;
}): { waitKind: OverviewWaitKind | null; waitingDetail: string | null } {
  if (opts.ciWatch) {
    return { waitKind: "ci", waitingDetail: opts.ciWatch.detail };
  }
  if (opts.wake) {
    return {
      waitKind: "schedule",
      waitingDetail: opts.wake.title || opts.wake.text || opts.briefTitle || null,
    };
  }
  return { waitKind: null, waitingDetail: null };
}
