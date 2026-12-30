// Board directory, live board state, recycle source checks, whose() lookup, and look carrying.
// Extracted from store/index.ts to keep modules cohesive and under 1,000 LOC.

import { ClaudeSession } from "../engines/claude-session";
import { CodexSession } from "../engines/codex-session";
import { log } from "../env/log";
import { type Session } from "../transcript/session";
import { type Item } from "../transcript/shape";
import { currentTurnActiveStepInfo, validSid, type ActiveStepInfo } from "../transcript/text";
import { boardCwd, claudeSessionOf, type Store } from "./index";

function activeTurnStepForSession(s: Session): ActiveStepInfo | null {
  const livePlan = s.livePlanItem();
  if (livePlan) return currentTurnActiveStepInfo([livePlan]);
  const inQ = s.queue.length ? new Set(s.queue) : null;
  for (const p of s.pending) {
    if (p.kind !== "user") continue;
    if (p.queued || inQ?.has(p) || p.turn_start === false) continue;
    if (!s.pendingCommitted(p)) return null;
  }
  return currentTurnActiveStepInfo(s.dbItems);
}

export async function computeBoardState(store: Store): Promise<Record<string, unknown>> {
  await store.waitScanned(2000);
  const hosts = [
    ...store.pools.agyProcs(),
    ...store.pools.claudeByAccount.values(),
    ...store.pools.codexByAccount.values(),
  ];
  for (const a of hosts) {
    if (a.wasAdopted && !a.stopped && !a.ready.isOpen) {
      await a.ready.wait(2000);
    }
  }
  const adoptedActive = new Set<string>();
  for (const a of hosts) {
    const sids = Object.keys(a.activePrompts || {});
    if (sids.length && a.alive()) {
      for (const sid of sids) adoptedActive.add(sid);
    }
  }
  const boardList: Array<[string, Session | undefined]> = [...store.board.keys()].map((sid) => [
    sid,
    store.sessions.get(sid),
  ]);
  const asking: string[] = [];
  const poses: Record<string, string> = {};
  const unread: Record<string, [number, number]> = {};
  const subagents: Record<string, Item[]> = {};
  for (const [sid, s] of store.sessions) {
    if (s.question) asking.push(sid);
    const p = s.pose;
    if (p) poses[sid] = p;
    if (!s.subagentOf) {
      const [, uAt, rAt] = store.notifications.notifyFields(sid, s.updated);
      if (uAt > 0) unread[sid] = [uAt, rAt];
    }
    const parentSid = s.subagentOf;
    if (parentSid && parentSid !== s.id && (s.busy || s.question)) {
      const tool = [...s.dbItems].reverse().find((i) => i.kind === "tool");
      const t = tool?.tool || {};
      const doing = t.doing || `${t.verb || t.name || ""} ${t.summary || ""}`.trim();
      const since = s.dbItems.find((i) => i.ts)?.ts ?? null;
      const steps = s.dbItems.filter((i) => i.kind === "tool").length;
      const subStep = s.busy ? activeTurnStepForSession(s) : null;
      (subagents[parentSid] ??= []).push({
        id: s.id,
        title: s.title || "Subagent",
        working: Boolean(s.busy),
        pose: s.pose || (s.busy ? "working" : "idle"),
        updated: Number(s.updated || 0),
        since,
        steps,
        activity: doing || null,
        active_step: subStep?.title ?? null,
        parent_conversation: parentSid,
      });
    }
    if ((s instanceof ClaudeSession || s instanceof CodexSession) && s.hasSubagents) {
      for (const live of s.liveSubagents()) {
        const subId = live.conversation || live.name || "";
        if (!subId) continue;
        (subagents[s.id] ??= []).push({
          id: subId,
          title: live.name || "Subagent",
          working: true,
          pose: "working",
          updated: Number(live.since || s.updated || 0),
          since: live.since ?? null,
          steps: live.steps ?? null,
          activity: live.doing || null,
          parent_conversation: s.id,
        });
      }
    }
  }
  const working: string[] = [];
  const titles: Record<string, string> = {};
  const models: Record<string, string> = {};
  const held: string[] = [];
  const active_steps: Record<string, string> = {};
  const active_step_ts: Record<string, number> = {};
  for (const [sid, s] of boardList) {
    const isWorking = (s && s.busy && !s.compacting) || (!s && adoptedActive.has(sid));
    if (isWorking) {
      working.push(sid);
      if (s) {
        const step = activeTurnStepForSession(s);
        if (step) {
          active_steps[sid] = step.title;
          if (step.ts > 0) active_step_ts[sid] = step.ts;
        }
      }
    }
    if (s && s.recycleHeld) held.push(sid);
    const title = s ? s.mine.title || s.meta.title : null;
    if (title) titles[sid] = title;
    if (s && (s.source === "claude" || s.source === "cli" || s.source === "codex") && s.model && !s.loading) {
      models[sid] = s.model;
    }
  }
  return { now: store.now(), working, titles, models, asking, held, poses, unread, subagents, active_steps, active_step_ts };
}

export function checkRecycleSourceFor(store: Store, oldSid?: string | null): { working: boolean; held: boolean } | null {
  if (!oldSid) return null;
  const hosts = [
    ...store.pools.agyProcs(),
    ...store.pools.claudeByAccount.values(),
    ...store.pools.codexByAccount.values(),
  ];
  const adoptedActive = new Set<string>();
  for (const a of hosts) {
    const sids = Object.keys(a.activePrompts || {});
    if (sids.length && a.alive()) {
      for (const sid of sids) adoptedActive.add(sid);
    }
  }
  // Catalog entries can exist before their transcript and pending queue are
  // loaded. Recycle also depends on the state of any child conversations.
  const s = store.sessions.has(oldSid) ? store.get(oldSid) : undefined;
  let unready = store.pendingRestore.has(oldSid) || (store.booting && (!s || s.dbStamp === null));
  for (const child of store.children.get(oldSid) ?? []) {
    const sub = store.sessions.has(child) ? store.get(child) : undefined;
    if (store.pendingRestore.has(child) || (store.booting && (!sub || sub.dbStamp === null))) unready = true;
  }
  const working = Boolean(
    unready || (s && (s.busy || s.working || s.pending.length > 0 || store.inTurn(s))) || adoptedActive.has(oldSid),
  );
  const held = Boolean(s && s.recycleHeld);
  if (working || held) return { working, held };
  return null;
}

export function resolveWhose(
  store: Store,
  conversationId?: string | null,
  toolUseId?: string | null,
  nonce?: string | null,
): Record<string, unknown> {
  let sid: string | null = null;
  if (nonce) sid = store.codexNonces.get(String(nonce)) ?? null;
  if (!sid && validSid(conversationId)) sid = conversationId!;
  if (!sid && toolUseId) sid = claudeSessionOf(toolUseId);
  const s = sid ? store.sessions.get(sid) : undefined;
  let agent: string | null = sid ? store.board.get(sid) || null : null;
  if (agent && (agent.includes("://") || (store.boardNames.get(agent) ?? sid) !== sid)) {
    agent = null;
  }
  if (!s && sid && (toolUseId || nonce || sid in store.codex)) {
    if (sid in store.codex) {
      const aid = store.codex[sid]?.account || "codex";
      return { session_id: sid, engine: aid, agent };
    }
    const aid = store.claude[sid]?.account || "claude-code";
    return { session_id: sid, engine: aid, agent };
  }
  if (!s || !sid) return {};
  const eng =
    s.source === "claude"
      ? s.account || "claude-code"
      : s.source === "codex"
        ? s.account || "codex"
        : store.agyAccountOf(sid);
  return {
    session_id: sid,
    cwd: boardCwd(s.effectiveCwd || s.cwd),
    engine: eng,
    model: s.model || "",
    agent,
  };
}

export function applyBoardDirectory(store: Store, body: Record<string, unknown>): void {
  const agents = (body.agents && typeof body.agents === "object" ? body.agents : {}) as Record<string, Record<string, unknown>>;
  const names = new Map<string, string>();
  let boundLocal = false;
  const labels = new Map<string, string>();
  const wakes = new Map<string, number>();
  const wakeTitles = new Map<string, string>();
  const notify = new Map<string, boolean>();
  const archiveReplies = new Map<string, string>();
  const explicitSids = new Set<string>();
  const explicitDefault =
    "explicit_messaging_default" in body ? Boolean(body.explicit_messaging_default) : store.boardExplicitDefault;

  for (const [name, a] of Object.entries(agents)) {
    if (!a || typeof a !== "object") continue;
    if (a.session) {
      const sid = String(a.session);
      names.set(name, sid);
      // Local discovery can finish after the first copy of this directory arrives.
      if (store.sessions.has(sid) && !store.board.has(sid)) {
        store.board.set(sid, name);
        boundLocal = true;
      }
      if (typeof a.wake === "number") wakes.set(sid, a.wake);
      if (typeof a.wake_title === "string" && a.wake_title.trim()) wakeTitles.set(sid, a.wake_title.trim());
      if (typeof a.archive_reply === "string" && a.archive_reply) archiveReplies.set(sid, a.archive_reply);
      if ("notify" in a) notify.set(sid, Boolean(a.notify));
      if (a.explicit_messaging) explicitSids.add(sid);
    }
    if (a.label) labels.set(name, String(a.label));
  }

  const activeSids = new Set(names.values());
  const mergedExplicit = new Set<string>();
  for (const sid of store.boardExplicit) if (!activeSids.has(sid)) mergedExplicit.add(sid);
  for (const sid of explicitSids) mergedExplicit.add(sid);
  const mergedExplicitOrigin = new Set<string>();
  for (const sid of store.boardExplicitOrigin) {
    if (!activeSids.has(sid) || explicitSids.has(sid)) mergedExplicitOrigin.add(sid);
  }

  const mapEq = <T>(a: Map<string, T>, b: Map<string, T>) =>
    a.size === b.size && [...a.entries()].every(([k, v]) => b.get(k) === v);
  const setEq = (a: Set<string>, b: Set<string>) =>
    a.size === b.size && [...a].every((v) => b.has(v));

  if (
    !boundLocal &&
    !store.boardSavePending &&
    !store.lookSavePending &&
    mapEq(names, store.boardNames) &&
    mapEq(labels, store.boardLabels) &&
    mapEq(wakes, store.boardWakes) &&
    mapEq(wakeTitles, store.boardWakeTitles) &&
    mapEq(notify, store.boardNotify) &&
    mapEq(archiveReplies, store.notifications.archiveReplies) &&
    setEq(mergedExplicit, store.boardExplicit) &&
    setEq(mergedExplicitOrigin, store.boardExplicitOrigin) &&
    explicitDefault === store.boardExplicitDefault
  ) {
    return;
  }

  const changedWakes = new Set<string>();
  for (const sid of new Set([...store.boardWakes.keys(), ...wakes.keys(), ...store.boardWakeTitles.keys(), ...wakeTitles.keys()])) {
    if (store.boardWakes.get(sid) !== wakes.get(sid) || store.boardWakeTitles.get(sid) !== wakeTitles.get(sid)) {
      changedWakes.add(sid);
    }
  }
  const changedExplicit = new Set<string>();
  for (const sid of new Set([...mergedExplicit, ...store.boardExplicit])) {
    if (mergedExplicit.has(sid) !== store.boardExplicit.has(sid)) changedExplicit.add(sid);
  }
  for (const sid of new Set([...mergedExplicitOrigin, ...store.boardExplicitOrigin])) {
    if (mergedExplicitOrigin.has(sid) !== store.boardExplicitOrigin.has(sid)) changedExplicit.add(sid);
  }
  const changedNotify = new Set<string>();
  for (const sid of new Set([...store.boardNotify.keys(), ...notify.keys()])) {
    if (Boolean(store.boardNotify.get(sid)) !== Boolean(notify.get(sid))) {
      changedNotify.add(sid);
    }
  }

  carryBoardLooks(store, names);
  store.boardNames = names;
  store.boardLabels = labels;
  store.boardWakes = wakes;
  store.boardWakeTitles = wakeTitles;
  const archiveChanged = !mapEq(archiveReplies, store.notifications.archiveReplies);
  store.notifications.archiveReplies = archiveReplies;
  store.boardNotify = notify;
  store.boardExplicit = mergedExplicit;
  store.boardExplicitOrigin = mergedExplicitOrigin;
  store.boardExplicitDefault = explicitDefault;
  store.saveBoardSessions();

  let listDirty = false;
  for (const sid of new Set([...changedWakes, ...changedExplicit])) {
    const s = store.sessions.get(sid);
    if (s) {
      s.dirty = true;
      listDirty = true;
    }
  }
  if (listDirty) store.emitList();
  if (changedWakes.size || changedExplicit.size || changedNotify.size || archiveChanged) store.wake();
}

function carryBoardLooks(store: Store, names: Map<string, string>): void {
  const orgs = store.org.sessions;
  let changed = false;
  for (const [name, nextSid] of names) {
    const oldSid = store.boardNames.get(name);
    if (!oldSid || oldSid === nextSid) continue;
    const oldOrg = orgs[oldSid] || {};
    const mine = (orgs[nextSid] ??= {});
    for (const k of ["shape", "color"] as const) {
      if (oldOrg[k] && !mine[k]) {
        mine[k] = oldOrg[k];
        changed = true;
        const s = store.sessions.get(nextSid);
        if (s) s.dirty = true;
      }
    }
  }
  if (changed || store.lookSavePending) {
    try {
      store.saveOrg();
      store.lookSavePending = false;
    } catch (e: unknown) {
      if (!(e as NodeJS.ErrnoException)?.syscall && (e as NodeJS.ErrnoException)?.code !== "ENOSPC") throw e;
      store.lookSavePending = true;
      log("carried look save failed", e);
    }
  }
  if (changed) store.emitList();
}
