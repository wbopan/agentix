// Conversations: the list, a page of one (stitched across recycles), its peers, recycling, and requests about one.

import { api as wire, parseJsonOr } from "@agentix/protocol";
import type { Hub, Target } from "./hub";
import { refuse, ManualRecycleError, parseManualRecycleCommand, type PeerAgent, type ReservedUserChat, type Row, type UserRecyclePlan } from "../board";
import { sessionSummary } from "./history";
import { isVisiblePageItem } from "../mirror";
import { homeRole, reservationID } from "../board/home";
import { acceptDirectInput } from "../board/runner";
import { runnerPostEngine } from "../board/recycle";
import { wrapHandoff } from "../messages";
import { say } from "../text";
import { artifactKeysFor, collectLiveUnread, json, objectOf, offline, resolveSessionUnread, withMachine } from "./base";
import { withClientSendIdempotency } from "./idempotency";
import * as machines from "./machines";
import * as relay from "./relay";

/** Prefix for stitched items from retired predecessor sessions.
 *  Starts with `"s"` so existing native clients still expand tool details via `/items/<id>`,
 *  while the non-digit `"h"` keeps turn-stat lookups from querying the new session's step numbers. */
export const HIST_ITEM_PREFIX = "sh~";
/** Per-generation ord stride (1e10). Depth d >= 1 maps to [-d*1e10, -d*1e10 + 9e9], strictly below current session ord >= 0. */
export const HIST_ORD_STRIDE = 10_000_000_000;
export const HIST_ORD_MAX = HIST_ORD_STRIDE - 1_000_000_000;
export const HIST_BOUNDARY_ORIG_ID = "ev:boundary";
export const HIST_BOUNDARY_ORD_OFFSET = HIST_ORD_MAX + 500_000_000;
export const DEFAULT_STITCH_LIMIT = 80;
export const MAX_LINEAGE_HOPS = 6;
export const MAX_LINEAGE_ATTEMPTS = 12;

export function parseHistoryItemId(raw: string): { prevSid: string; origId: string } | null {
  if (!raw.startsWith(HIST_ITEM_PREFIX)) return null;
  const rest = raw.slice(HIST_ITEM_PREFIX.length);
  const sep = rest.indexOf("~");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return { prevSid: rest.slice(0, sep), origId: rest.slice(sep + 1) };
}

export function mapHistoryItem(item: Row, prevSid: string, depth: number): Row {
  const rawOrd = typeof item.ord === "number" && Number.isFinite(item.ord) ? item.ord : 0;
  const clampedOrd = Math.max(0, Math.min(rawOrd, HIST_ORD_MAX));
  return {
    ...item,
    id: `${HIST_ITEM_PREFIX}${prevSid}~${String(item.id ?? "")}`,
    ord: -depth * HIST_ORD_STRIDE + clampedOrd,
  };
}

/** Live `/v1/board` snapshot freshness, bounded wait for `/peers`, and max stale fallback age on timeout. */
export const BOARD_LIVE_FRESH_MS = 1_500;
export const BOARD_LIVE_WAIT_MS = 1_500;
export const BOARD_LIVE_STALE_MAX_MS = 30_000;

/** Builds the sidebar session list from Board's authoritative pin tree, enriched with live runner summaries and Mirror fallback. */
export function buildSessionList(h: Hub, runnerLists: Row[], answered: string[], head: number): Row {
  const summaryById = new Map<string, Row>();
  for (const list of runnerLists) {
    if (!Array.isArray(list?.sessions)) continue;
    for (const row of list.sessions) {
      const id = typeof row?.id === "string" ? row.id : "";
      if (id && !summaryById.has(id)) summaryById.set(id, row);
    }
  }
  for (const [id, sum] of h.mirror.allSummaries(h.local ? [] : answered)) {
    if (!summaryById.has(id) || (h.local && !h.local.hasTranscript(id))) summaryById.set(id, sum);
  }

  const home = h.appState.homeAgent();
  const pinned = h.board.pinnedAgents();
  const subsSet = h.board.subscribedAgents();
  const wakesMap = h.board.upcomingWakes();
  const idsBySession = h.board.idsBySession();

  const flatSessions: Row[] = [];
  const byHost = new Map<string, Row[]>();
  const topMeta: Row[] = [];

  for (const a of pinned) {
    const sid = a.session_id ? String(a.session_id) : "";
    if (!sid) continue;
    const base = summaryById.get(sid) ?? {};
    let look: Row = {};
    try { look = JSON.parse(String(a.look || "{}")); } catch { /* empty */ }
    const pin = String(a.pin || "none");
    const pinOrder = Number(a.pin_order) || 0;
    const pinFolded = pin === "toplevel" ? Boolean(a.pin_folded) : false;
    const updated = Number(base.updated) || Math.round((Number(a.created) || 0) / 1000);
    const sortAt = Number(base.sort_at) || updated;
    const working = typeof base.working === "boolean" ? base.working : Boolean(a.working);
    const waitingOnYou = Boolean(base.waiting_on_you);
    const row: Row = {
      ...base,
      ...(a.name === home && { is_home: true }),
      id: sid,
      title: String(base.title || a.display_name || a.name),
      cwd: base.cwd ?? a.cwd ?? "~/workspace",
      source: base.source ?? (String(a.engine || "").startsWith("claude") ? "claude" : String(a.engine || "").startsWith("codex") ? "codex" : "cli"),
      account: base.account ?? (a.engine || null),
      working,
      pose: base.pose ?? (working ? "working" : "idle"),
      waiting_on_you: waitingOnYou,
      updated,
      sort_at: sortAt,
      unread_at: Number(base.unread_at) || 0,
      read_at: Number(base.read_at) || 0,
      preview: String(base.preview ?? a.brief_title ?? ""),
      model: base.model ?? a.model ?? null,
      shape: base.shape ?? look.shape ?? null,
      color: base.color ?? look.color ?? null,
      pin,
      pin_order: pinOrder,
      pin_folded: pinFolded,
      has_subs: subsSet.has(String(a.name)),
      next_wake: wakesMap.get(String(a.name))?.at ?? base.next_wake ?? null,
    };
    flatSessions.push(row);
    if (pin === "toplevel") {
      topMeta.push({ agent: String(a.name), session: sid, pin_order: pinOrder, pin_folded: pinFolded, children: [] });
    } else if (pin !== "none") {
      const arr = byHost.get(pin) ?? [];
      arr.push({ agent: String(a.name), session: sid, pin_order: pinOrder });
      byHost.set(pin, arr);
    }
  }

  for (const t of topMeta) {
    t.children = byHost.get(t.agent) ?? [];
  }

  const pins = { toplevel: topMeta };
  const appPrefs = h.appState.prefs() ?? {};
  const boot = h.events.boot();
  const archived_sessions = h.board.all("SELECT session_id FROM agents WHERE archived_at > 0 AND session_id IS NOT NULL").map(r => r.session_id);
  return { boot, seq: head, archived_sessions, home_agent: home, sessions: flatSessions, pins, agents: idsBySession, appPrefs };
}

/** Fetches `/v1/board` across online runners with singleflight dedupe, short fresh cache, and
 *  last-known-good per-machine snapshot fallback so slow runners never clear live subagents. */
export async function liveBoard(h: Hub, waitMs = BOARD_LIVE_WAIT_MS): Promise<[string, Row][]> {
  const runners = machines.liveRunners(h);
  if (!runners.length) return [];
  const now = h.board.now();
  const cachedSnapshot = (maxAgeMs: number): [string, Row][] => {
    const refNow = h.board.now();
    const out: [string, Row][] = [];
    for (const [name] of runners) {
      const entry = h.boardLiveCache.get(name);
      if (entry && refNow - entry.at <= maxAgeMs) out.push([name, entry.data]);
    }
    return out;
  };
  if (h.boardLiveAt > 0 && now - h.boardLiveAt < BOARD_LIVE_FRESH_MS) {
    const fresh = cachedSnapshot(BOARD_LIVE_FRESH_MS);
    if (fresh.length === runners.length) return fresh;
  }
  if (!h.boardLiveInFlight) {
    const gen = h.boardLiveGen;
    const req = machines.askAll(h, "GET", "/v1/board")
      .then((answers) => {
        if (h.boardLiveGen === gen) {
          const doneAt = h.board.now();
          for (const [name, data] of answers) {
            h.boardLiveCache.set(name, { at: doneAt, data });
          }
          if (answers.length > 0) h.boardLiveAt = doneAt;
        }
        return answers;
      })
      .finally(() => {
        if (h.boardLiveInFlight === req) h.boardLiveInFlight = undefined;
      });
    h.boardLiveInFlight = req;
  }
  const TIMED_OUT = Symbol("board_live_timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), waitMs);
  });
  const res = await Promise.race([h.boardLiveInFlight, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  if (res === TIMED_OUT) {
    return cachedSnapshot(BOARD_LIVE_STALE_MAX_MS);
  }
  const byMachine = new Map<string, Row>(res);
  const merged: [string, Row][] = [];
  const mergedNow = h.board.now();
  for (const [name] of runners) {
    const live = byMachine.get(name);
    if (live) {
      merged.push([name, live]);
    } else {
      const stale = h.boardLiveCache.get(name);
      if (stale && mergedNow - stale.at <= BOARD_LIVE_STALE_MAX_MS) {
        merged.push([name, stale.data]);
      }
    }
  }
  return merged;
}

/** Computes interacted peers for a session, enriched with live runner pose/asking/subagents. */
export async function sessionPeers(h: Hub, id: string): Promise<PeerAgent[]> {
  const peers = h.board.peersOf(id);
  const liveAnswers = await liveBoard(h);
  const askingSet = new Set<string>();
  const workingSet = new Set<string>();
  const poses = new Map<string, string>();
  const liveUnread = collectLiveUnread(liveAnswers);
  const liveSubagents: PeerAgent[] = [];
  const seenSub = new Set<string>();

  for (const [, data] of liveAnswers) {
    for (const sid of Array.isArray(data?.asking) ? data.asking : []) askingSet.add(String(sid));
    for (const sid of Array.isArray(data?.working) ? data.working : []) workingSet.add(String(sid));
    if (data?.poses && typeof data.poses === "object") {
      for (const [sid, pose] of Object.entries(data.poses)) poses.set(String(sid), String(pose));
    }
    const subs = data?.subagents && typeof data.subagents === "object" ? data.subagents[id] : undefined;
    if (Array.isArray(subs)) {
      for (const sub of subs) {
        const subId = String(sub?.id ?? "");
        if (!subId || seenSub.has(subId)) continue;
        seenSub.add(subId);
        const working = Boolean(sub?.working);
        liveSubagents.push({
          name: subId,
          display_name: String(sub?.title || sub?.name || "Subagent"),
          brief_title: String(sub?.brief_title || ""),
          session: subId,
          state: askingSet.has(subId) ? "asking" : working ? "working" : "idle",
          pose: String(sub?.pose || (working ? "working" : "idle")),
          shape: null,
          color: null,
          last_ts: Math.round(Number(sub?.updated) || Date.now() / 1000),
          direct: true,
          subagent: true,
          ...(typeof sub?.since === "number" ? { since: sub.since } : {}),
          ...(typeof sub?.steps === "number" ? { steps: sub.steps } : {}),
          ...(typeof sub?.activity === "string" && sub.activity ? { activity: sub.activity } : {}),
          parent_conversation: String(sub?.parent_conversation || id),
        });
      }
    }
  }

  for (const p of peers) {
    if (!p.session || p.archived_at) continue;
    if (askingSet.has(p.session)) {
      p.state = "asking";
      p.pose = "asking";
    } else if (workingSet.has(p.session)) {
      p.state = "working";
      p.pose = poses.get(p.session) ?? "working";
    } else if (poses.has(p.session)) {
      p.pose = poses.get(p.session)!;
    }
    const owner = h.board.machineOf(p.session) ?? h.found.get(p.session);
    const pair = resolveSessionUnread(p.session, owner, liveUnread, sessionSummary(h, p.session), h.local);
    if (pair) {
      p.unread_at = pair[0];
      p.read_at = pair[1];
    }
  }

  const merged = [...liveSubagents, ...peers];
  return h.board.orderPeers(merged, h.board.bySession(id)?.name ?? id).slice(0, 200);
}

/** Formats a user/peer-facing 409 error when a manual recycle is blocked by active work or local tasks. */
export function busyRecycleMessage(h: Hub, agent: string, working: boolean): string {
  return working
    ? say(
      "该 Agent 正在执行当前回合，请先停止或等待完成后再回收上下文",
      `${agent} is in a turn; stop it or wait for it to finish before recycling`,
    )
    : say(
      "该 Agent 有正在运行的后台任务、子代理或未回复提问，暂不能回收上下文",
      `${agent} has running background tasks, subagents, or a pending question`,
    );
}

/** Executes a planned session recycle atomically against the owning runner via `POST /v1/sessions(recycle_from)`.
 *  Shared by automatic cold-interval user recycles, manual `/recycle` slash commands, `POST /v1/sessions/<id>/recycle`,
 *  and MCP `update(agent, recycle=true)`. */
export async function executeSessionRecycle(
  h: Hub,
  plan: UserRecyclePlan,
  opts: { attachments?: unknown; device?: string; userText?: string; copied: () => Response },
): Promise<
  | { kind: "ok"; newSid: string; agent: string; session: Row; item?: Row }
  | { kind: "busy"; working: boolean; held: boolean }
  | { kind: "response"; response: Response }
> {
  const recycleSock = h.live(plan.machine);
  if (!recycleSock) {
    return {
      kind: "response",
      response: json({ error: say("机器离线，暂无法回收上下文", `machine ${plan.machine} is offline`) }, 503),
    };
  }
  let resolveRecycle!: (res: { newSid: string; agent: string } | null) => void;
  const pendingPromise = new Promise<{ newSid: string; agent: string } | null>((resolve) => {
    resolveRecycle = resolve;
  });
  let settledResult: { newSid: string; agent: string } | null = null;
  let reservedChat: ReservedUserChat | null = null;
  h.userRecycleInFlight.set(plan.oldSid, pendingPromise);
  h.board.beginUserRecycle(plan.agent);
  try {
    if (!plan.by && opts.userText && h.board.machineSupportsMessageId(plan.machine)) {
      reservedChat = h.board.reserveUserChat(plan.oldSid, opts.userText);
    }
    const createBody: Record<string, unknown> = {
      text: plan.wrappedText,
      cwd: plan.cwd,
      engine: plan.postEngine,
      agent: plan.agent,
      recycle_from: plan.oldSid,
    };
    if (plan.model) createBody.model = plan.model;
    if (plan.displayName) createBody.title = plan.displayName;
    if (plan.repo) createBody.repo = plan.repo;
    if (plan.by) createBody.by = plan.by;
    if (opts.attachments) createBody.attachments = opts.attachments;
    if (opts.device) createBody.device = opts.device;
    if (reservedChat) createBody.message_id = reservedChat.ref;
    const recResp = await relay.carry(h, 
      recycleSock,
      "POST",
      "/v1/sessions",
      "application/json",
      new TextEncoder().encode(JSON.stringify(createBody)),
      opts.copied,
    );
    if (recResp.status === 409) {
      const errBody = await objectOf(recResp);
      if (errBody?.error === "recycle_busy") {
        if (errBody.held && !errBody.working) h.board.markLocalBusy(plan.agent, true);
        return { kind: "busy", working: Boolean(errBody.working), held: Boolean(errBody.held) };
      }
      return { kind: "response", response: json(errBody ?? { error: "conflict" }, 409) };
    }
    if (recResp.ok) {
      let made: Row | null = null;
      let readError = "";
      try {
        const raw = await recResp.text();
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          made = parsed as Row;
        }
      } catch (e) {
        readError = e instanceof Error ? e.message : String(e);
      }
      const newSid = typeof made?.session?.id === "string" ? made.session.id : "";
      if (made && newSid && newSid !== plan.oldSid) {
        const updated = h.board.commitUserRecycle(plan.agent, plan.oldSid, newSid, plan.summary, plan.turnSource, reservedChat?.ref);
        h.board.commitUserChat(reservedChat);
        reservedChat = null;
        h.found.set(newSid, plan.machine);
        if (updated && made.session && typeof made.session === "object") {
          if (updated.name === h.appState.homeAgent()) made.session.is_home = true;
          made.session.pin = updated.pin ?? "none";
          made.session.pin_order = Number(updated.pin_order) || 0;
          made.session.pin_folded = Boolean(updated.pin_folded);
          if (updated.display_name && !made.session.title) made.session.title = updated.display_name;
          try {
            const look = JSON.parse(String(updated.look || "{}"));
            if (look.color) made.session.color = look.color;
            if (look.shape) made.session.shape = look.shape;
          } catch { /* ignore malformed look */ }
        }
        settledResult = { newSid, agent: plan.agent };
        h.broadcastEvent({ type: "list" });
        return {
          kind: "ok",
          newSid,
          agent: plan.agent,
          session: made.session,
          ...(made.item ? { item: made.item } : {}),
        };
      }
      const detail = readError || "runner returned 2xx without a new session id";
      return {
        kind: "response",
        response: new Response(
          JSON.stringify({ error: `recycle outcome unconfirmed: ${detail}`, unconfirmed: true }),
          {
            // Use 409 (not retryable 502) so legacy clients without client_msg_id do not
            // auto-retry and create a second session after Runner already sent a 200 head.
            status: 409,
            headers: {
              "Content-Type": "application/json",
              "X-Agentix-Persist-Outcome": "1",
            },
          },
        ),
      };
    }
    return { kind: "response", response: recResp };
  } finally {
    if (reservedChat) h.board.rollbackUserChat(reservedChat);
    h.userRecycleInFlight.delete(plan.oldSid);
    h.board.endUserRecycle(plan.agent);
    resolveRecycle(settledResult);
  }
}

/** Fetches a single retired predecessor session page via `one()` (online runner or offline Mirror).
 *  Uses an isolated offline fallback so a missing predecessor NEVER falls back to the parent session's Mirror page. */
export async function fetchLineagePage(
  h: Hub,
  prevSid: string,
  baseUrl: URL,
  limit: number,
  before: string | null,
): Promise<Row | null> {
  const subUrl = new URL(baseUrl.toString());
  subUrl.pathname = `/v1/sessions/${encodeURIComponent(prevSid)}`;
  subUrl.search = "";
  // Never pass limit=1 to a predecessor: runner/mirror treat limit=1 as a raw 1-item tail probe instead of visible turns.
  subUrl.searchParams.set("limit", String(Math.max(2, limit)));
  if (before) subUrl.searchParams.set("before", before);
  const subReq = new Request(subUrl.toString(), { method: "GET" });
  const res = await one(h, subReq, prevSid, subUrl, offline);
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const page = await objectOf(res);
  return page?.session ? page : null;
}

/** Walks retired predecessor sessions backward from `startIdx`, namespacing item IDs (`sh~<prevSid>~<origId>`)
 *  and mapping `ord` into strictly-ordered negative bands so transcripts remain continuous across recycles.
 *  Deleted or unmirrored offline predecessors are skipped cleanly so a missing generation never breaks loading. */
export async function walkRetiredLineage(
  h: Hub,
  sid: string,
  lineage: { session: string; machine: string; at: number }[],
  startIdx: number,
  firstBefore: string | null,
  budget: number,
  baseUrl: URL,
): Promise<{ items: Row[]; hasOlder: boolean; baseSession: Row | null }> {
  let remaining = Math.max(1, budget);
  let stitched: Row[] = [];
  let hasOlder = false;
  let baseSession: Row | null = null;
  let nonEmptyHops = 0;
  let attempts = 0;

  for (let idx = startIdx; idx < lineage.length; idx += 1) {
    if (nonEmptyHops >= MAX_LINEAGE_HOPS || attempts >= MAX_LINEAGE_ATTEMPTS) {
      if (stitched.length > 0) hasOlder = true;
      break;
    }
    attempts += 1;
    const prev = lineage[idx];
    const before = idx === startIdx ? firstBefore : null;
    const prevPage = await fetchLineagePage(h, prev.session, baseUrl, remaining, before);
    if (!prevPage?.session) continue;
    if (!baseSession) baseSession = prevPage.session;
    const rawItems: Row[] = Array.isArray(prevPage.session.items) ? prevPage.session.items : [];
    const depth = idx + 1;
    const mapped: Row[] = [];
    let visibleAdded = 0;
    for (const it of rawItems) {
      if (!it || it.live === true) continue;
      const m = mapHistoryItem(it, prev.session, depth);
      mapped.push(m);
      if (isVisiblePageItem(m)) visibleAdded += 1;
    }
    if (mapped.length > 0) {
      // When stitching the tail end of a retired predecessor (`!before`), append a unified
      // `recycled` / `moved` boundary event strictly between `prev`'s items and the next generation.
      if (!before) {
        const bEv = h.board.retiredBoundaryEvent(sid, prev.session, prev.at);
        mapped.push({
          id: `${HIST_ITEM_PREFIX}${prev.session}~${HIST_BOUNDARY_ORIG_ID}`,
          ord: -depth * HIST_ORD_STRIDE + HIST_BOUNDARY_ORD_OFFSET,
          kind: "event",
          event: bEv.event,
          ts: bEv.ts,
          text: bEv.text,
          meta: bEv.meta,
        });
      }
      stitched = [...mapped, ...stitched];
      nonEmptyHops += 1;
    }
    remaining -= visibleAdded;
    if (prevPage.has_older) {
      if (stitched.length > 0) hasOlder = true;
      break;
    }
    if (remaining <= 0) {
      if (idx + 1 < lineage.length && stitched.length > 0) hasOlder = true;
      break;
    }
  }
  return { items: stitched, hasOlder, baseSession };
}

/** Serves `GET /v1/sessions/<sid>` with seamless cross-recycle transcript stitching and scroll-up pagination. */
export async function sessionDetail(h: Hub, request: Request, sid: string, url: URL, copied: () => Response): Promise<Response> {
  if (sid.startsWith("home-") && sid === reservationID(h.appState.homeAgent() ?? "")) {
    const session = buildSessionList(h, [], [], h.events.head()).sessions.find((s: Row) => s.id === sid && s.is_home);
    const agent = h.board.bySession(sid);
    if (session && agent) return json({ boot: h.events.boot(), seq: h.events.head(), has_older: false,
      session: { ...session, account: agent.engine, can_send: true, items: [] } });
  }
  const rawLimit = url.searchParams.get("limit");
  const parsedLimit = rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : null;
  const limit = parsedLimit !== null && Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : null;
  const before = (url.searchParams.get("before") ?? "").trim();

  if (before) {
    const parsedBefore = parseHistoryItemId(before);
    if (parsedBefore) {
      const lineage = h.board.retiredLineage(sid);
      const startIdx = lineage.findIndex((r) => r.session === parsedBefore.prevSid);
      if (startIdx < 0) return json({ error: "not found" }, 404);
      const budget = limit !== null && limit > 0 ? limit : DEFAULT_STITCH_LIMIT;
      const origBefore = parsedBefore.origId === HIST_BOUNDARY_ORIG_ID ? null : parsedBefore.origId;
      const { items, hasOlder, baseSession } = await walkRetiredLineage(h, 
        sid, lineage, startIdx, origBefore, budget, url,
      );
      const shell: Row = baseSession
        ? { ...baseSession, id: sid, items }
        : { id: sid, title: "", working: false, waiting_on_you: false, updated: 0, preview: "", items: [] };
      return json({
        boot: "hub",
        seq: 0,
        has_older: items.length > 0 ? hasOlder : false,
        oldest_id: items.length > 0 ? String(items[0].id) : null,
        session: shell,
      });
    }
  }

  const response = await one(h, request, sid, url, copied);
  if (!response.ok) return response;

  const machineHdr = response.headers.get("X-Agentix-Machine");
  if (!machineHdr && !before) {
    const owner = h.board.machineOf(sid) ?? h.found.get(sid) ?? h.mirror.owner(sid);
    if (owner && !h.live(owner)) h.events.noteOfflineRead(owner);
  }
  const needsOfflineArtifacts = !machineHdr && Boolean(h.env.STATE);
  const lineage = limit === 1 ? [] : h.board.retiredLineage(sid);

  if (!needsOfflineArtifacts && lineage.length === 0) return response;

  const page = await objectOf(response);
  if (!page?.session) return json(page ?? {}, response.status);

  if (needsOfflineArtifacts) {
    const arts = await h.artifacts.listArtifacts(sid, artifactKeysFor(h, sid));
    if (arts.length) page.session.artifacts = arts;
  }

  if (lineage.length > 0 && !page.has_older && (limit === null || limit > 1)) {
    const curItems: Row[] = Array.isArray(page.session.items) ? page.session.items : [];
    let curVisible = 0;
    for (const it of curItems) {
      if (it && isVisiblePageItem(it)) curVisible += 1;
    }
    const target = limit !== null ? limit : DEFAULT_STITCH_LIMIT;
    const remaining = target - curVisible;
    if (remaining <= 0) {
      if (curItems.length > 0) {
        page.has_older = true;
        if (!page.oldest_id) page.oldest_id = String(curItems[0].id);
      }
    } else {
      const { items: prefix, hasOlder } = await walkRetiredLineage(h, 
        sid, lineage, 0, null, remaining, url,
      );
      if (prefix.length > 0) {
        const combined = [...prefix, ...curItems];
        page.session.items = combined;
        page.has_older = hasOlder;
        page.oldest_id = String(combined[0].id);
      }
    }
  }

  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("Content-Length");
  return new Response(JSON.stringify(page), { status: response.status, statusText: response.statusText, headers });
}

/** Serves `GET /v1/sessions/<sid>/items/sh~<prevSid>~<origId>` by validating lineage membership and proxying to `<prevSid>`. */
export async function historySessionItem(
  h: Hub,
  sid: string,
  prevSid: string,
  origId: string,
  baseUrl: URL,
): Promise<Response> {
  if (origId === HIST_BOUNDARY_ORIG_ID) return json({ error: "not found" }, 404);
  const lineage = h.board.retiredLineage(sid);
  const idx = lineage.findIndex((r) => r.session === prevSid);
  if (idx < 0) return json({ error: "not found" }, 404);
  const subUrl = new URL(baseUrl.toString());
  subUrl.pathname = `/v1/sessions/${encodeURIComponent(prevSid)}/items/${encodeURIComponent(origId)}`;
  subUrl.search = "";
  const subReq = new Request(subUrl.toString(), { method: "GET" });
  const res = await one(h, subReq, prevSid, subUrl, offline);
  if (!res.ok) return res;
  const data = await objectOf(res);
  if (!data?.item) return json(data ?? {}, res.status);
  const mapped = mapHistoryItem(data.item, prevSid, idx + 1);
  const headers = new Headers(res.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("Content-Length");
  return new Response(JSON.stringify({ ...data, item: mapped }), { status: res.status, statusText: res.statusText, headers });
}

/** A request about one conversation, to the machine that has it. The board, the copies and the last answer say which
 *  one that is; when none knows (a conversation just started on another machine) or that machine says 404, the
 *  others are asked in turn. When no online machine has it (either all are offline or every online runner answers
 *  404), mirrored sessions fall back to Mirror (read-only transcript/item reads, plus local organize/read updates). */
export async function one(h: Hub, request: Request, id: string, url: URL, copied: () => Response): Promise<Response> {
  const sent = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const isSession = parts[0] === "v1" && parts[1] === "sessions" && parts[2] === id;

  const homeName = id.startsWith("home-") && h.appState.homeAgent();
  const home = homeName && id === reservationID(homeName) ? h.board.agent(homeName) : undefined;
  if (home?.session_id === id && request.method === "POST" && parts[3] === "read") return json({ ok: true });

  if (request.method === "POST" && isSession && parts.length === 4 && parts[3] === "messages") {
    const msgBody = parseJsonOr(wire.SessionMessage, new TextDecoder().decode(sent), refuse);
    const rawText = msgBody.text ?? "";
    const hasAttachments = !!msgBody.attachments?.length;
    if (!rawText.trim() && !hasAttachments) return json({ error: "text is empty" }, 400);
    let accepted: ReservedUserChat | undefined;
    const response = await withClientSendIdempotency(
      h,
      msgBody.client_msg_id,
      {
        op: "messages",
        sessionId: id,
        home,
        text: msgBody.text,
        invert: msgBody.invert,
        attachments: msgBody.attachments,
      },
      () => sendSessionMessage(h, request, id, url, sent, msgBody, home, copied, chat => { accepted = chat; }),
    );
    // Let idempotency persist the 2xx head before reading the item. Replays have no new reservation.
    if (accepted && response.ok) acceptDirectInput(h.board, accepted, (await objectOf(response.clone()))?.item);
    return response;
  }

  const hint = h.board.machineOf(id) ?? h.found.get(id) ?? h.mirror.owner(id);
  const order = [...new Set([hint, ...h.mirror.machines(), ...h.runners().map((ws) => h.machine(ws))])];
  const sockets = order.map((name) => h.live(name ?? undefined)).filter((ws): ws is Target => !!ws);

  if (request.method === "POST" && isSession && parts.length === 4 && parts[3] === "model") {
    const body = parseJsonOr(wire.SessionEngine, new TextDecoder().decode(sent), refuse);
    if (home?.session_id === id) {
      if (!body.model) return json({ error: "model is required" }, 400);
      return json(h.board.setModel(home.name, home.engine + "/" + body.model));
    }
  }
  let organizeChange: Row | undefined;
  let forwardSent: Uint8Array = sent;
  if (request.method === "POST" && isSession && parts.length === 4 && parts[3] === "organize") {
    organizeChange = parseJsonOr(wire.SessionOrganize, new TextDecoder().decode(sent), refuse);
    if (organizeChange) {
      const ag = h.board.bySession(id);
      let placement: Row | undefined;
      if ("pin" in organizeChange) {
        const target = organizeChange.pin;
        const isUnpin = target === null || target === undefined || String(target).trim().toLowerCase() === "none" || String(target).trim() === "";
        if (!ag && !isUnpin) return json({ error: "No agent for this session" }, 404);
        if (ag) {
          const ord = typeof organizeChange.pin_order === "number" ? organizeChange.pin_order : undefined;
          h.board.setPin(String(ag.name), isUnpin ? "none" : target, ord);
        }
      } else if (organizeChange.pin_default === true) {
        if (!ag) return json({ error: "No agent for this session" }, 404);
        const { pin, pin_order } = h.board.pinByCreator(ag);
        placement = { pin, pin_order };
      }
      if ("pin_folded" in organizeChange) {
        if (ag) h.board.setPinFolded(String(ag.name), organizeChange.pin_folded === true);
      }

      const passthrough: Row = {};
      for (const k of ["title", "shape", "color"] as const) {
        if (k in organizeChange) passthrough[k] = organizeChange[k];
      }
      if (Object.keys(passthrough).length) {
        const resolved = h.board.restyleConversation(id, passthrough, { sendEcho: false });
        if (home?.session_id === id) { h.broadcastEvent({ type: "list" }); return json({ ok: true }); }
        forwardSent = new TextEncoder().encode(JSON.stringify(resolved));
        organizeChange = resolved;
      } else {
        // Pin/fold/deprecated-only organize handled authoritatively in Hub DO.
        return json({ ok: true, ...placement });
      }
    }
  }
  if (request.method === "POST" && isSession && parts.length === 4 && parts[3] === "cancel") {
    h.board.markStopped(id);
  }

  const mirrorFallback = (fallbackResponse?: Response): Response => {
    if (isSession && request.method === "GET" && parts.length === 3) {
      const limit = url.searchParams.get("limit");
      const page = h.mirror.page(id, limit ? Number(limit) : null, url.searchParams.get("before"));
      if (page) return json(page);
    }
    if (isSession && request.method === "GET" && parts.length === 5 && parts[3] === "items") {
      const item = h.mirror.item(id, parts[4]);
      if (item) return json({ item });
    }
    if (isSession && request.method === "POST" && parts.length === 4 && parts[3] === "organize" && h.mirror.owner(id)) {
      if (!organizeChange) return json({ error: "invalid json" }, 400);
      h.mirror.organize(id, organizeChange);
      h.broadcastEvent({ type: "list" });
      return json({ ok: true });
    }
    if (isSession && request.method === "POST" && parts.length === 4 && parts[3] === "read" && h.mirror.owner(id)) {
      const res = h.mirror.markRead(id);
      if (res) {
        if (res.changed) h.broadcastEvent({ type: "list" });
        return json({ ok: true, session_id: id, read_at: res.read_at });
      }
    }
    const owner = h.board.machineOf(id) ?? h.found.get(id) ?? h.mirror.owner(id);
    if (owner && owner !== "external" && !h.live(owner)) return copied();
    return fallbackResponse ?? copied();
  };

  // Skip unrelated machines and local placeholders when only an imported copy is available.
  const imported = isSession && h.local && !h.local.hasTranscript(id) && h.mirror.owner(id);
  if (imported || (isSession && hint && hint !== "external" && !h.live(hint))) return mirrorFallback();
  if (!sockets.length) return mirrorFallback();
  const fileHeaders = isSession && request.method === "GET" && parts[3] === "brain" ? request.headers : undefined;
  let response: Response | undefined;
  for (const [i, socket] of sockets.entries()) {
    response = await relay.carry(h, socket, request.method, url.pathname + url.search, request.headers.get("Content-Type"), forwardSent, copied, fileHeaders);
    if (response.status !== 404) {
      const machine = h.machine(socket);
      h.found.set(id, machine);
      if (isSession && request.method === "POST" && parts.length === 4 && parts[3] === "read" && response.ok) {
        h.boardLiveGen += 1;
        h.boardLiveInFlight = undefined;
        h.boardLiveCache.delete(machine);
        h.boardLiveAt = 0;
        if (h.mirror.owner(id)) h.mirror.markRead(id);
      }
      // A conversation's detail is a snapshot at the runner's number: the app keeps the changes the stream brought
      // while it loaded that are numbered after it, in this object's numbering.
      if (request.method === "GET" && response.ok && /^\/v1\/sessions\/[^/]+$/.test(url.pathname)) {
        const detail = (await response.json()) as Row;
        if (typeof detail.seq === "number") detail.seq = h.events.number(machine, detail.seq);
        if (typeof detail.boot === "string") detail.boot = h.events.boot();
        return withMachine(new Response(JSON.stringify(detail), { status: response.status, headers: response.headers }), machine);
      }
      return withMachine(response, machine);
    }
    // The last 404 stays readable if mirrorFallback returns it ("Body has already been used", 2026-12-02).
    if (i < sockets.length - 1) await response.body?.cancel();
  }
  const fallback = mirrorFallback(response);
  if (fallback !== response) await response?.body?.cancel();
  return fallback;
}

/** Handles `POST /v1/sessions/<id>/messages` inside `withClientSendIdempotency`. */
async function sendSessionMessage(
  h: Hub,
  request: Request,
  id: string,
  url: URL,
  sent: Uint8Array,
  msgBody: wire.SessionMessage,
  home: Row | undefined,
  copied: () => Response,
  onAccepted: (chat: ReservedUserChat) => void,
): Promise<Response> {
  const rawText = msgBody.text ?? "";
  const hasAttachments = !!msgBody.attachments?.length;
  const manualCmd = !msgBody.by ? parseManualRecycleCommand(rawText) : { matched: false as const };
  if (!manualCmd.matched) h.board.clearStopped(id);
  const redirectToActive = async (targetSid: string, targetAgent: string, overrideText?: string): Promise<Response> => {
    const redirUrl = new URL(url.toString());
    redirUrl.pathname = `/v1/sessions/${encodeURIComponent(targetSid)}/messages`;
    const redirHeaders = new Headers(request.headers);
    redirHeaders.delete("X-Agentix-Recycle");
    // Strip `client_msg_id` on internal redirect so the nested `one()` call does not wait on the outer in-flight entry.
    const { client_msg_id: _omit, ...redirMsgBody } = msgBody;
    const redirBody = new TextEncoder().encode(JSON.stringify(
      overrideText !== undefined ? { ...redirMsgBody, text: overrideText } : redirMsgBody,
    ));
    const redirReq = new Request(redirUrl.toString(), {
      method: "POST",
      headers: redirHeaders,
      body: redirBody,
    });
    const redirResp = await one(h, redirReq, targetSid, redirUrl, copied);
    if (!redirResp.ok) return redirResp;
    const payload = await objectOf(redirResp);
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      return json({ ...payload, recycled_to: targetSid, agent: targetAgent }, redirResp.status);
    }
    return json({ ok: true, recycled_to: targetSid, agent: targetAgent }, redirResp.status);
  };
  // P0-1: If a recycle for this session is already in flight, wait for it and route into the new session.
  let skipAutoRecycle = false;
  const inFlight = h.userRecycleInFlight.get(id);
  if (inFlight) {
    const settled = await inFlight;
    if (settled && settled.newSid !== id) {
      if (manualCmd.matched) {
        if (!manualCmd.followUp && !hasAttachments) {
          return json({ ok: true, recycled_to: settled.newSid, agent: settled.agent, already_recycled: true }, 200);
        }
        return redirectToActive(settled.newSid, settled.agent, manualCmd.followUp);
      }
      return redirectToActive(settled.newSid, settled.agent);
    }
    skipAutoRecycle = true;
  }
  if (home) {
    const current = h.board.agent(home.name);
    if (current?.session_id && current.session_id !== id) return redirectToActive(current.session_id, home.name);
    if (!home.engine) return json({ error: "Configure a runner engine to start Everything." }, 503);
    if (current?.working || h.userRecycleInFlight.has(id)) return json({ error: "home is starting" }, 409);
    const handoffText = homeRole();
    const res = await executeSessionRecycle(h, {
      agent: home.name, oldSid: id, machine: home.machine, cwd: home.cwd, repo: null,
      postEngine: runnerPostEngine(home.engine), model: home.model, displayName: home.display_name,
      summary: "Opened the home conversation.", handoffText, turnSource: "person",
      wrappedText: handoffText ? `${wrapHandoff(handoffText)}\n\n${rawText}` : rawText,
    }, { attachments: msgBody.attachments, userText: rawText, copied,
      device: String(msgBody.device || request.headers.get("X-Agentix-Device") || "") });
    if (res.kind === "response") return res.response;
    if (res.kind === "busy") return json({ error: "home is busy" }, 409);
    return json({ ok: true, recycled_to: res.newSid, agent: res.agent, session: res.session, item: res.item });
  }
  // P0-1: Never deliver a user message into a retired session when its agent already moved to a newer session.
  const retiredActive = h.board.activeSessionForRetired(id);
  if (retiredActive) {
    if (manualCmd.matched) {
      if (!manualCmd.followUp && !hasAttachments) {
        return json({ ok: true, recycled_to: retiredActive.sessionId, agent: retiredActive.agent, already_recycled: true }, 200);
      }
      return redirectToActive(retiredActive.sessionId, retiredActive.agent, manualCmd.followUp);
    }
    return redirectToActive(retiredActive.sessionId, retiredActive.agent);
  }
  // P0-3: Only trigger direct-message recycle when the client declares support for `recycled_to`.
  const headerSupportsRecycle = request.headers.get("X-Agentix-Recycle") === "1" || msgBody.supports_recycle === true;
  const device = (typeof msgBody.device === "string" ? msgBody.device : request.headers.get("X-Agentix-Device") || "").trim();
  if (manualCmd.matched) {
    if (!headerSupportsRecycle) {
      return json({
        error: say(
          "当前客户端版本不支持 /recycle 切换新会话，请更新 App 后重试",
          "client version does not support /recycle session switch; please update the app",
        ),
      }, 400);
    }
    let plan: UserRecyclePlan;
    try {
      plan = h.board.planManualRecycle(id, { followUp: manualCmd.followUp, hasAttachments, initiator: "user" });
    } catch (e) {
      if (e instanceof ManualRecycleError) return json({ error: e.message }, e.status);
      throw e;
    }
    const res = await executeSessionRecycle(h, plan, {
      attachments: hasAttachments ? msgBody.attachments : undefined,
      device,
      userText: manualCmd.followUp || undefined,
      copied,
    });
    if (res.kind === "ok") {
      return json({
        ok: true,
        recycled_to: res.newSid,
        agent: res.agent,
        session: res.session,
        ...(res.item ? { item: res.item } : {}),
      }, 200);
    }
    if (res.kind === "busy") {
      return json({ error: busyRecycleMessage(h, plan.agent, res.working) }, 409);
    }
    return res.response;
  }
  const clientSupportsAutoRecycle = !skipAutoRecycle && headerSupportsRecycle;
  if (clientSupportsAutoRecycle && !msgBody.by) {
    const plan = h.board.planUserRecycle(id, rawText, hasAttachments);
    if (plan && h.live(plan.machine)) {
      const res = await executeSessionRecycle(h, plan, {
        attachments: hasAttachments ? msgBody.attachments : undefined,
        device,
        userText: rawText,
        copied,
      });
      if (res.kind === "ok") {
        return json({
          ok: true,
          recycled_to: res.newSid,
          agent: res.agent,
          session: res.session,
          ...(res.item ? { item: res.item } : {}),
        }, 200);
      }
      if (res.kind === "busy") {
        // Fall through cleanly to proxy the original POST /v1/sessions/<id>/messages.
      } else if (res.response.status === 400) {
        await res.response.body?.cancel();
        // Fall through to the existing session if session creation rejected input/cwd before starting.
      } else {
        return res.response;
      }
    }
  }

  const hint = h.board.machineOf(id) ?? h.found.get(id) ?? h.mirror.owner(id);
  const order = [...new Set([hint, ...h.mirror.machines(), ...h.runners().map((ws) => h.machine(ws))])];
  const sockets = order.map((name) => h.live(name ?? undefined)).filter((ws): ws is Target => !!ws);
  if (hint && hint !== "external" && !h.live(hint)) return copied();
  if (!sockets.length) return copied();

  let forwardSent: Uint8Array = sent;
  let reservedChat: ReservedUserChat | null = null;
  if (!msgBody.by && rawText.trim() && !rawText.trimStart().startsWith("/")) {
    const targetMachine = h.board.machineOf(id) ?? hint;
    if (targetMachine && h.board.machineSupportsMessageId(targetMachine)) {
      reservedChat = h.board.reserveUserChat(id, rawText);
      if (reservedChat) {
        forwardSent = new TextEncoder().encode(JSON.stringify({ ...msgBody, message_id: reservedChat.ref }));
      }
    }
  }

  let response: Response | undefined;
  try {
    for (const [i, socket] of sockets.entries()) {
      response = await relay.carry(h, socket, request.method, url.pathname + url.search, request.headers.get("Content-Type"), forwardSent, copied);
      if (response.status !== 404) {
        if (reservedChat) {
          if (response.ok) {
            h.board.commitUserChat(reservedChat);
            if (reservedChat.idle || reservedChat.closedAt != null) onAccepted(reservedChat);
          } else h.board.rollbackUserChat(reservedChat);
          reservedChat = null;
        }
        const machine = h.machine(socket);
        h.found.set(id, machine);
        return withMachine(response, machine);
      }
      if (i < sockets.length - 1) await response.body?.cancel();
    }
  } finally {
    if (reservedChat) h.board.rollbackUserChat(reservedChat);
  }
  const owner = h.board.machineOf(id) ?? h.found.get(id) ?? h.mirror.owner(id);
  if (owner && owner !== "external" && !h.live(owner)) {
    await response?.body?.cancel();
    return copied();
  }
  return response ?? copied();
}

/** Best-effort background cancel forwarded to the owning runner after `/kill` has updated Board state. */
export async function forwardKillCancel(h: Hub, a: Row | undefined, targetSid: string, cancelUrl: URL): Promise<void> {
  const owner = (a?.machine ? String(a.machine) : undefined) ?? h.board.machineOf(targetSid) ?? h.found.get(targetSid) ?? h.mirror.owner(targetSid);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5000); });
  try {
    const response = owner
      ? (() => {
          const ws = h.live(owner);
          return ws ? Promise.race([relay.carry(h, ws, "POST", cancelUrl.pathname, null, new Uint8Array(), () => json({ ok: true })), late]) : Promise.resolve(null);
        })()
      : Promise.race([
          one(h, new Request(cancelUrl.toString(), { method: "POST" }), targetSid, cancelUrl, () => json({ ok: true })),
          late,
        ]);
    const r = await response;
    await r?.body?.cancel();
  } catch {
    /* best-effort runner cancel */
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
