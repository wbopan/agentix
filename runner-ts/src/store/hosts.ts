// Antigravity account/host staleness tracking, idle release, and ACP host exit/prompt-done handlers.
// Extracted from store/index.ts to keep modules cohesive and under 1,000 LOC.

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { type EngineProcess } from "../acp/engine";
import { agyPoolKey } from "../acp/pool";
import { AcpError } from "../acp/rpc";
import { AGY_DEFAULT, agyFind } from "../engines/agy";
import { ClaudeSession } from "../engines/claude-session";
import { log } from "../env/log";
import { DEFAULT_WORKSPACE, expandHome, HOME } from "../env/paths";
import { DEPS_IDLE } from "../sandbox/index";
import { type Session } from "../transcript/session";
import { RELEASE_IDLE_SEC, type Store } from "./index";
import { startQueuedPrompt } from "./turns-send";

export function agyAccountOfSession(store: Store, sid: string | null | undefined): string {
  if (!sid) return AGY_DEFAULT;
  const entry = store.agy[sid];
  if (store.board.has(sid) || (entry && "account" in entry)) {
    return entry?.account || AGY_DEFAULT;
  }
  const first = store.sessions.get(sid);
  if (!first || !first.meta.parent || first.meta.parent === first.id) return entry?.account || AGY_DEFAULT;
  let cur: Session = first;
  let seen: Set<string> | null = null;
  while (cur.meta.parent && cur.meta.parent !== cur.id) {
    const parent: Session | undefined = store.sessions.get(cur.meta.parent);
    if (!parent) break;
    if (!seen) seen = new Set<string>([cur.id]);
    if (seen.has(parent.id)) break;
    seen.add(parent.id);
    cur = parent;
    if (store.board.has(cur.id) || (store.agy[cur.id] && "account" in store.agy[cur.id])) break;
  }
  return store.agy[cur.id]?.account || AGY_DEFAULT;
}

export function setAgyAccountFor(store: Store, sid: string, account?: string | null): string {
  const hit = agyFind(account);
  let aid: string;
  if (!hit) {
    if (account) throw new AcpError(`Antigravity account ${account} is not configured on this machine`);
    aid = AGY_DEFAULT;
  } else {
    aid = hit.slot;
  }
  const entry = { ...(store.agy[sid] || {}) };
  const s = store.sessions.get(sid);
  const isNonBoardChild = !store.board.has(sid) && Boolean(s?.meta.parent);
  if (aid === AGY_DEFAULT && !isNonBoardChild) {
    if (!("account" in entry)) return aid;
    delete entry.account;
    if (Object.keys(entry).length) store.agy[sid] = entry;
    else delete store.agy[sid];
  } else {
    if (entry.account === aid) return aid;
    entry.account = aid;
    store.agy[sid] = entry;
  }
  store.saveAgySessions();
  return aid;
}

export function markAgyHostStaleFor(store: Store, sid: string, hostPid?: number | null): void {
  if (!sid || !hostPid) return;
  const entry = { ...(store.agy[sid] || {}) };
  let changed = false;
  if (entry.last_host === hostPid) {
    delete entry.last_host;
    changed = true;
  }
  const stale: number[] = Array.isArray(entry.stale_hosts) ? [...entry.stale_hosts] : [];
  if (!stale.includes(hostPid)) {
    stale.push(hostPid);
    entry.stale_hosts = stale.slice(-16);
    changed = true;
  }
  if (changed) {
    store.agy[sid] = entry;
    store.saveAgySessions();
  }
  for (const a of store.pools.agyProcs()) {
    if (a.hostPid === hostPid) a.staleSessions.add(sid);
  }
}

export function recordAgyHostFor(store: Store, sid: string, acp: EngineProcess): void {
  const hostPid = acp.hostPid;
  if (!sid || !hostPid) return;
  const entry = { ...(store.agy[sid] || {}) };
  const prevPid: number | undefined = entry.last_host;
  let changed = prevPid !== hostPid;
  let stale: number[] = Array.isArray(entry.stale_hosts) ? [...entry.stale_hosts] : [];
  if (prevPid && prevPid !== hostPid && !stale.includes(prevPid)) {
    stale.push(prevPid);
    stale = stale.slice(-16);
    changed = true;
  }
  if (stale.includes(hostPid)) {
    stale = stale.filter((p) => p !== hostPid);
    changed = true;
  }
  if (changed) {
    entry.last_host = hostPid;
    if (stale.length) entry.stale_hosts = stale;
    else delete entry.stale_hosts;
    store.agy[sid] = entry;
    store.saveAgySessions();
  }
  acp.touchedSessions.add(sid);
  acp.staleSessions.delete(sid);
  if (prevPid && prevPid !== hostPid) {
    for (const a of store.pools.agyProcs()) {
      if (a.hostPid === prevPid) a.staleSessions.add(sid);
    }
  }
}

export function isAgyHostStale(store: Store, sid: string, acp: EngineProcess | null | undefined): boolean {
  if (!sid || !acp) return false;
  const hostPid = acp.hostPid;
  if (acp.staleSessions.has(sid)) return true;
  const touched = acp.touchedSessions.has(sid) || sid in acp.adopted;
  const entry = store.agy[sid] || {};
  const lastHost = entry.last_host;
  const staleHosts: number[] = Array.isArray(entry.stale_hosts) ? entry.stale_hosts : [];
  if (hostPid && staleHosts.includes(hostPid) && lastHost !== hostPid) return true;
  if (lastHost && hostPid && lastHost !== hostPid) {
    if (touched) return true;
    const dbPath = join(store.agyDir, "conversations", `${sid}.db`);
    if (acp.wasAdopted && !acp.knowsTouched && acp.started && existsSync(dbPath)) {
      try {
        if (statSync(dbPath).mtimeMs / 1000 > acp.started) return true;
      } catch { /* ignore */ }
    }
  }
  return false;
}

export function acpBusyOthersFor(store: Store, sid: string, acp: EngineProcess): Set<string> {
  const k = agyPoolKey(acp.cwd, acp.account);
  const pooled = store.pools.agyProcs().includes(acp);
  const busy = new Set<string>();
  for (const s of store.sessions.values()) {
    if (s.id === sid || s.source !== "cli") continue;
    if (pooled ? store.hostAcpSync(s) !== acp : store.acpKey(s.id) !== k) continue;
    if (
      store.inTurn(s) ||
      s.working ||
      s.pending.length > 0 ||
      s.question ||
      s.loading ||
      s.backgroundTasks.length > 0 ||
      s.subagentsLive > 0
    ) {
      busy.add(s.id);
    }
  }
  for (const otherSid of Object.keys(acp.activePrompts || {})) {
    if (otherSid && otherSid !== sid) busy.add(otherSid);
  }
  return busy;
}

export function acpOtherInTurnFor(store: Store, sid: string, acp: EngineProcess): boolean {
  const k = agyPoolKey(acp.cwd, acp.account);
  const pooled = store.pools.agyProcs().includes(acp);
  for (const s of store.sessions.values()) {
    if (s.id === sid || s.source !== "cli" || !store.inTurn(s)) continue;
    if (pooled ? store.hostAcpSync(s) === acp : store.acpKey(s.id) === k) return true;
  }
  for (const otherSid of Object.keys(acp.activePrompts || {})) {
    if (otherSid && otherSid !== sid) return true;
  }
  return false;
}

export function adoptedPromptSinceFor(store: Store, sid: string): number | null {
  const check = (acp: EngineProcess | undefined): number | null => {
    if (!acp?.alive()) return null;
    const v = acp.activePrompts?.[sid];
    return typeof v === "number" ? v : null;
  };
  const pinned = check(store.pools.agyPinned.get(sid));
  if (pinned !== null) return pinned;
  for (const a of store.pools.agyByKey.values()) { const v = check(a); if (v !== null) return v; }
  for (const a of store.pools.claudeByAccount.values()) { const v = check(a); if (v !== null) return v; }
  for (const a of store.pools.codexByAccount.values()) { const v = check(a); if (v !== null) return v; }
  return null;
}

export function resolveAcpFolder(store: Store, sid: string | null | undefined, cwd?: string | null): string {
  const start = sid ? store.sessions.get(sid) : undefined;
  if (!start) {
    const f = cwd || HOME;
    return existsSync(expandHome(f)) ? f : DEFAULT_WORKSPACE;
  }
  let cur: Session = start;
  const ownCwd = cur.cwd || cur.meta.cwd;
  let folder: string;
  if (ownCwd && store.board.has(cur.id)) {
    folder = ownCwd;
  } else {
    let seen: Set<string> | null = null;
    while (cur.meta.parent && cur.meta.parent !== cur.id) {
      const parent: Session | undefined = store.sessions.get(cur.meta.parent);
      if (!parent) break;
      if (!seen) seen = new Set<string>([cur.id]);
      if (seen.has(parent.id)) break;
      seen.add(parent.id);
      cur = parent;
      if ((cur.cwd || cur.meta.cwd) && store.board.has(cur.id)) break;
    }
    folder = cur.cwd || cur.meta.cwd || cwd || HOME;
  }
  if (cur.meta.migratedFrom) return folder;
  try {
    return statSync(expandHome(folder)).isDirectory() ? folder : DEFAULT_WORKSPACE;
  } catch {
    return DEFAULT_WORKSPACE;
  }
}

export async function releaseIdleSessions(store: Store): Promise<number> {
  const t = store.now();
  let closed = 0;
  let adoptedAny: Set<string> | null = null;
  for (const h of store.pools.allHosts()) {
    if (h.stopped || !h.ready.isOpen || !h.adopted) continue;
    for (const sid in h.adopted) {
      if (!adoptedAny) adoptedAny = new Set<string>();
      adoptedAny.add(sid);
    }
  }
  for (const s of [...store.sessions.values()]) {
    if (s.source !== "cli" && s.source !== "claude" && s.source !== "codex") continue;
    if (!s.loaded && !adoptedAny?.has(s.id)) continue;
    const acp = store.hostAcpSync(s);
    if (!acp || acp.stopped || !acp.ready.isOpen) continue;
    const adopted = s.id in acp.adopted;
    if (!(s.loaded || adopted) || !store.releasable(s, t)) continue;
    s.releasing = true;
    try {
      await acp.call("session/close", { sessionId: s.id }, { timeoutMs: 20_000 });
      delete acp.adopted[s.id];
      s.loaded = false;
      closed += 1;
    } catch (e) {
      log("session/close failed", s.id, e);
    } finally {
      s.releasing = false;
    }
  }
  if (closed) {
    log("released", closed, "idle conversations");
    store.telemetry.record("acp_release", { conversations: closed });
  }
  return closed;
}

export function isReleasable(store: Store, s: Session, t: number): boolean {
  if ((s.source !== "cli" && s.source !== "claude" && s.source !== "codex") || s.releasing || s.loading) {
    return false;
  }
  if (store.inTurn(s) || s.working || s.pending.length > 0 || s.question) return false;
  if (t - (s.updated || 0) < RELEASE_IDLE_SEC || t - (s.used || 0) < RELEASE_IDLE_SEC) return false;
  if (s.backgroundTasks.length > 0 || s.subagentsLive > 0) return false;
  return true;
}

export function collectSandboxBusyDirs(store: Store): string[] {
  const t = store.now();
  const out: string[] = [];
  for (const s of store.sessions.values()) {
    try {
      const cwd = s.effectiveCwd;
      const active =
        s.busy ||
        s.working ||
        s.pending.length > 0 ||
        !!s.question ||
        s.queue.length > 0 ||
        s.backgroundTasks.length > 0 ||
        s.subagentsLive > 0 ||
        store.inTurn(s) ||
        t - (s.updated || 0) < DEPS_IDLE;
      if (cwd && active) out.push(cwd);
    } catch {
      if (s.cwd) out.push(s.cwd);
    }
  }
  return out;
}

export function handleAdoptedPromptDone(store: Store, sid: string, error?: Record<string, unknown> | string | null): void {
  const s = store.sessions.get(sid);
  if (s) {
    if (error && !(s.stoppedAt > s.lastSend)) {
      const msg = typeof error === "object" && error ? String((error as Record<string, unknown>).message || "") : String(error);
      if (msg && msg.trim().toLowerCase() !== "cancelled") {
        const seq = store.nextLiveSeq();
        s.pending.push({
          id: `live${seq}`,
          ord: 2_100_000_000 + seq,
          kind: "error",
          text: msg,
          ts: store.now(),
          live: true,
          base: s.userSteps,
          planner_base: s.plannerDone,
        });
      }
    }
    // A completed inherited prompt has no local prompt loop to close its stream
    // or drain its queue. The transcript may still show the previous input as busy.
    if (s.source === "cli" && !s.inflight && !store.hasAdoptedPrompt(s)) {
      s.tailOpen = false;
      if (!store.readOnly && !s.turn && !s.question && !s.loading) startQueuedPrompt(store, s);
    }
    s.dirty = true;
  }
  store.wake();
  if (store.pools.agyPinned.has(sid)) store.pools.drainAgy();
}

export function handleAcpExit(store: Store, acp: EngineProcess): void {
  const k = agyPoolKey(acp.cwd, acp.account);
  const acpView = store.hostView(acp);
  const mine = new Set<string>();
  if (acp.kind === "claude") {
    const aid = acp.account || "claude-code";
    const cur = store.pools.claudeByAccount.get(aid);
    if (cur && cur !== acp) {
      for (const [sid, s] of store.sessions) if (s.source === "claude" && s.loadedHost === acpView) mine.add(sid);
    } else {
      for (const [sid, s] of store.sessions) {
        if (s.source === "claude" && (s.account || "claude-code") === aid) mine.add(sid);
      }
    }
  } else if (acp.kind === "codex") {
    const aid = acp.account || "codex";
    const cur = store.pools.codexByAccount.get(aid);
    if (cur && cur !== acp) {
      for (const [sid, s] of store.sessions) if (s.source === "codex" && s.loadedHost === acpView) mine.add(sid);
    } else {
      for (const [sid, s] of store.sessions) {
        if (s.source === "codex" && (s.account || "codex") === aid) mine.add(sid);
      }
    }
  } else if (acp.draining) {
    for (const sid of store.pools.unpinAgyHost(acp)) mine.add(sid);
    for (const [sid, s] of store.sessions) if (s.source === "cli" && s.loadedHost === acpView) mine.add(sid);
  } else {
    const cur = store.pools.agyByKey.get(k);
    if (cur && cur !== acp) {
      for (const sid of store.pools.unpinAgyHost(acp)) mine.add(sid);
      for (const [sid, s] of store.sessions) if (s.source === "cli" && s.loadedHost === acpView) mine.add(sid);
    } else {
      for (const [sid, s] of store.sessions) {
        if (s.source === "cli" && store.acpKey(sid) === k && !store.pools.agyPinned.has(sid)) mine.add(sid);
      }
    }
  }

  for (const [rid, slot] of [...store.requests.entries()]) {
    if (mine.has(slot.session)) {
      slot.answer = null;
      slot.resolve(null);
      store.requests.delete(rid);
    }
  }
  for (const sid of mine) {
    const s = store.sessions.get(sid);
    if (!s) continue;
    s.loaded = false;
    s.loadedAt = 0;
    s.replayUntil = 0;
    s.replayConfirmed = false;
    s.turn = false;
    s.running = false;
    s.question = null;
    s.bgClearedAt = Math.max(s.bgClearedAt, store.now());
    if (s instanceof ClaudeSession) s.clearRuntimeState();
    s.dirty = true;
  }
  // Clean up every time, but refresh clients only once per ready host.
  if (acp.consumeReadyExit()) {
    store.events.emit("reset", { boot: store.events.boot, ...(store.models ? { models: store.models } : {}) });
  }
}
