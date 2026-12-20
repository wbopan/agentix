// Account switching (Antigravity / Claude Code / Codex) and conversation export/import for R2 & moves.
// Port of runner/runner.py switch_*_account, export_conversation, import_conversation.

import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { agyPoolKey } from "../acp/pool";
import { AcpError } from "../acp/rpc";
import { AGY_DEFAULT, agyFind } from "../engines/agy";
import { claudeAccount, claudeFamily, claudeFind, claudeProjectDir } from "../engines/claude";
import { ClaudeSession, ClaudeSubagent } from "../engines/claude-session";
import { CODEX_SHARED, codexAccount, codexFind } from "../engines/codex";
import { readRolloutBytes } from "../engines/codex-rollout";
import { CodexSession, CodexSubagent } from "../engines/codex-session";
import { splitModel } from "../engines/common";
import { withDb } from "../engines/sqlite";
import { log, sleep } from "../env/log";
import { expandHome, HOME } from "../env/paths";
import { isWorktreeCwd } from "../home/worktrees";
import { pack, packAgy, packCodex, readMeta, unpack, unpackAgy, unpackCodex } from "../sync/moving";
import { type Session } from "../transcript/session";
import { validSid } from "../transcript/text";
import { BusyError, NotFoundError } from "./errors";
import { type Store } from "./index";

const EXPORT_WAIT_MS = 45_000;

export function agyDbStepCount(dbPath: string | null | undefined): number {
  if (!dbPath || !existsSync(dbPath)) return 0;
  try {
    const row = withDb(dbPath, (db) => db.prepare("SELECT count(*) AS n FROM steps").get() as { n?: number } | undefined);
    return Number(row?.n) || 0;
  } catch {
    return 0;
  }
}

export async function switchCodexAccount(store: Store, s: Session, engine: string): Promise<boolean> {
  if (s.source !== "codex" || !engine) return false;
  const hit = codexFind(engine);
  if (!hit) throw new AcpError(`Codex account ${engine} is not configured on this machine`);
  const aid = hit.slot;
  const oldAid = s.account || "codex";
  if (aid === oldAid) return false;
  if (store.inTurn(s)) throw new BusyError("Conversation is busy (including background tasks); switch accounts later");
  const wasLoaded = s.loadedIn === oldAid;
  s.account = aid;
  s.loaded = false;
  const entry = { ...(store.codex[s.id] ?? { cwd: s.effectiveCwd || HOME, created: store.now() }) };
  if (aid !== "codex") entry.account = aid;
  else delete entry.account;
  store.codex[s.id] = entry;
  store.saveCodexSessions();
  s.dirty = true;

  const oldAcp = store.pools.codexByAccount.get(oldAid);
  if (oldAcp && !oldAcp.stopped && oldAcp.ready.isOpen) {
    const wasAdopted = s.id in oldAcp.adopted;
    delete oldAcp.adopted[s.id];
    if (wasLoaded || wasAdopted) {
      try { await oldAcp.call("session/close", { sessionId: s.id }, { timeoutMs: 10_000 }); } catch (e) {
        log("codex session/close failed", s.id, oldAid, e);
      }
    }
  }
  return true;
}

export async function switchClaudeAccount(store: Store, s: Session, engine: string): Promise<boolean> {
  if (s.source !== "claude" || !engine) return false;
  const hit = claudeFind(engine);
  if (!hit) throw new AcpError(`Claude Code account ${engine} is not configured on this machine`);
  const aid = hit.slot;
  const oldAid = s.account || "claude-code";
  if (aid === oldAid) return false;
  if (claudeFamily(hit) !== claudeFamily(claudeAccount(oldAid))) {
    throw new Error(`${s.id} cannot switch in place to ${engine}: changing providers requires a new conversation`);
  }
  if (store.inTurn(s)) throw new BusyError("Conversation is busy (including background tasks); switch accounts later");
  const wasLoaded = s.loadedIn === oldAid;
  s.account = aid;
  s.loaded = false;
  const entry = { ...(store.claude[s.id] ?? { cwd: s.effectiveCwd || HOME, created: store.now() }) };
  if (aid !== "claude-code") entry.account = aid;
  else delete entry.account;
  store.claude[s.id] = entry;
  store.saveClaudeSessions();
  s.dirty = true;

  const oldAcp = store.pools.claudeByAccount.get(oldAid);
  if (oldAcp && !oldAcp.stopped && oldAcp.ready.isOpen) {
    const wasAdopted = s.id in oldAcp.adopted;
    delete oldAcp.adopted[s.id];
    if (wasLoaded || wasAdopted) {
      try { await oldAcp.call("session/close", { sessionId: s.id }, { timeoutMs: 10_000 }); } catch (e) {
        log("claude session/close failed", s.id, oldAid, e);
      }
    }
  }
  return true;
}

export async function switchAgyAccount(store: Store, s: Session, engine: string): Promise<boolean> {
  if (s.source !== "cli" || !engine) return false;
  const hit = agyFind(engine);
  if (!hit) throw new AcpError(`Antigravity account ${engine} is not configured on this machine`);
  const aid = hit.slot;
  const oldAid = store.agyAccountOf(s.id);
  if (aid === oldAid) {
    if (store.agy[s.id]?.account && store.agy[s.id].account !== aid) store.setAgyAccount(s.id, aid);
    return false;
  }
  if (store.inTurn(s)) throw new BusyError("Conversation is busy (including background tasks); switch accounts later");
  const oldAcp = store.pools.unpinAgySession(s.id) ?? store.pools.agyByKey.get(agyPoolKey(store.acpFolder(s.id), oldAid)) ?? null;
  const wasLoaded = s.loaded;
  s.loaded = false;
  s.dirty = true;
  store.setAgyAccount(s.id, aid);
  if (oldAcp && !oldAcp.stopped && oldAcp.ready.isOpen) {
    const wasAdopted = s.id in oldAcp.adopted;
    delete oldAcp.adopted[s.id];
    if (wasLoaded || wasAdopted) {
      try { await oldAcp.call("session/close", { sessionId: s.id }, { timeoutMs: 10_000 }); } catch (e) {
        log("agy session/close failed", s.id, oldAid, e);
      }
    }
  }
  log("antigravity conversation switched account", s.id, oldAid, "->", aid);
  return true;
}

export async function exportConversation(store: Store, s: Session): Promise<Buffer> {
  if (s instanceof ClaudeSubagent || s instanceof CodexSubagent || !["claude", "cli", "codex"].includes(s.source)) {
    throw new Error("only a Claude Code, Antigravity or Codex conversation can be packed");
  }
  const isBusy = () =>
    store.inTurn(s) ||
    s.working ||
    s.pending.some((p) => !p || typeof p !== "object" || p.kind !== "error");
  const deadline = Date.now() + EXPORT_WAIT_MS;
  while (isBusy() && Date.now() < deadline) await sleep(1000);
  if (isBusy()) throw new AcpError("the conversation is at work");

  const cwd = s.effectiveCwd || s.cwd || HOME;
  let realCwd = cwd;
  try { realCwd = realpathSync(cwd); } catch { /* keep */ }
  const entry = (s.source === "codex" ? store.codex[s.id] : store.claude[s.id]) ?? {};
  const agyEntry = store.agy[s.id] ?? {};
  const agyAid = agyEntry.account || AGY_DEFAULT;
  const agyLastHost = agyEntry.last_host;
  const acct =
    s.source === "cli"
      ? agyAid
      : s.source === "codex"
        ? entry.account || "codex"
        : entry.account || "claude-code";
  const meta: Record<string, unknown> = {
    session_id: s.id,
    cwd: realCwd,
    created: entry.created || store.now(),
    account: acct,
    model: s.model || entry.model || null,
    agent: store.board.get(s.id) || null,
    org: { ...(store.org.sessions[s.id] ?? {}) },
    notify: { ...(store.notifications.sessionsMeta[s.id] ?? {}) },
  };

  if (s.source === "cli") {
    const dbPath = join(store.agyDir, "conversations", `${s.id}.db`);
    if (!existsSync(dbPath)) throw new NotFoundError(s.id);
    if (agyLastHost) {
      meta.host_pid = agyLastHost;
      const hostAcp = store.pools.agyProcs().find((a) => a.hostPid === agyLastHost);
      if (hostAcp?.started) meta.host_started = Math.round(hostAcp.started * 1000) / 1000;
    }
    meta.db_steps = agyDbStepCount(dbPath);
    return packAgy(store.agyDir, s.id, meta);
  }
  if (s.source === "codex") {
    const path = s.dbPath;
    if (!path || !existsSync(path)) throw new NotFoundError(s.id);
    const rawBytes = readRolloutBytes(path);
    const acc = codexAccount(s.account);
    const sessionsDir = join(acc?.auth.dir || CODEX_SHARED, "sessions");
    let rel = relative(sessionsDir, path).split(sep).join("/");
    if (rel.startsWith("..")) rel = basename(path);
    return packCodex(rawBytes, { ...meta, engine: "codex" }, rel);
  }
  const path = s.dbPath;
  if (!existsSync(path)) throw new NotFoundError(s.id);
  return pack(path, path.slice(0, -".jsonl".length), { ...meta, engine: "claude-code" });
}

export async function importConversation(
  store: Store,
  sid: string,
  blob: Buffer,
  opts: { cwd?: string | null; engine?: string | null; agent?: string | null; restore?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (!validSid(sid)) throw new Error("bad conversation id");
  const meta = readMeta(blob);
  const metaCwd = typeof meta.cwd === "string" ? meta.cwd : "";
  const metaAgent = typeof meta.agent === "string" ? meta.agent : undefined;
  const metaAccount = typeof meta.account === "string" ? meta.account : undefined;
  const metaModel = typeof meta.model === "string" ? meta.model : undefined;
  const metaCreated = typeof meta.created === "number" ? meta.created : undefined;
  const rawCwd = expandHome(opts.cwd || metaCwd || HOME);
  let cwd = rawCwd;
  try { cwd = realpathSync(rawCwd); } catch { /* may not exist yet */ }
  const restore = Boolean(opts.restore);
  const existing = store.sessions.has(sid) ? store.get(sid) : undefined;
  if (existing && (store.inTurn(existing) || existing.working || existing.pending.length)) {
    throw new AcpError("the conversation is at work here");
  }

  const adopt = () => {
    const agent = opts.agent || metaAgent;
    const org = meta.org && typeof meta.org === "object" ? (meta.org as Record<string, unknown>) : {};
    if (Object.keys(org).length || !restore) {
      store.org.sessions[sid] = { ...(store.org.sessions[sid] ?? {}), ...org };
      store.saveOrg();
    }
    if (meta.notify && typeof meta.notify === "object" && Object.keys(meta.notify).length) {
      store.notifications.sessionsMeta[sid] = meta.notify as typeof store.notifications.sessionsMeta[string];
      store.notifications.save();
    }
    const sess = store.sessions.get(sid);
    if (sess) sess.dirty = true;
    store.markBoard(sid, agent);
    store.wake();
  };

  if (meta.engine === "antigravity") {
    if (!restore && (cwd !== meta.cwd || !existsSync(cwd))) {
      throw new AcpError(`an Antigravity conversation can only go to the same folder (${meta.cwd}), which is not here`);
    }
    const dbPath = join(store.agyDir, "conversations", `${sid}.db`);
    const prevLastHost = store.agy[sid]?.last_host;
    if (restore && existsSync(dbPath) && meta.host_pid && meta.host_started !== undefined && meta.host_started !== null) {
      const mPid = Number(meta.host_pid);
      const mStarted = Number(meta.host_started) || 0;
      const liveOwner = store.pools
        .agyProcs()
        .find((a) => a.hostPid === mPid && a.alive() && Math.abs((a.started || 0) - mStarted) < 2.0);
      if (liveOwner && prevLastHost === mPid && agyDbStepCount(dbPath) >= Number(meta.db_steps || 0)) {
        log("skipping redundant R2 restore of own live agy host", sid, "host_pid", mPid);
        const wantAcc = opts.engine || metaAccount;
        store.setAgyAccount(sid, wantAcc && agyFind(wantAcc) ? wantAcc : AGY_DEFAULT);
        adopt();
        return meta;
      }
    }
    store.pools.unpinAgySession(sid);
    if (existing && (existing.loaded || existing.loading)) {
      const acp = store.pools.agyHostFor(sid);
      if (acp && !acp.stopped && acp.ready.isOpen) {
        try { await acp.call("session/close", { sessionId: sid }, { timeoutMs: 20_000 }); } catch { /* ignore */ }
        delete acp.adopted[sid];
      }
    }
    unpackAgy(blob, store.agyDir, sid);
    if (store.agy[sid]?.last_host !== undefined) {
      delete store.agy[sid].last_host;
      if (!Object.keys(store.agy[sid]).length) delete store.agy[sid];
      store.saveAgySessions();
    }
    for (const a of store.pools.agyProcs()) {
      const wasAdopted = sid in a.adopted;
      delete a.adopted[sid];
      const wasTouched = a.touchedSessions.has(sid);
      if (wasTouched || wasAdopted || (a.hostPid && a.hostPid === prevLastHost)) {
        if (a.hostPid) store.markAgyHostStale(sid, a.hostPid);
        a.staleSessions.add(sid);
      }
    }
    const wantAcc = opts.engine || metaAccount;
    store.setAgyAccount(sid, wantAcc && agyFind(wantAcc) ? wantAcc : AGY_DEFAULT);
    store.sessions.delete(sid);
    adopt();
    return meta;
  }

  if (meta.engine === "codex") {
    const wtRestore = restore && isWorktreeCwd(cwd);
    if (restore && !existsSync(cwd) && !wtRestore) cwd = HOME;
    if (!wtRestore) mkdirSync(cwd, { recursive: true });
    const acc = codexAccount(opts.engine || metaAccount);
    const aid = acc?.slot || "codex";
    const codexHome = acc?.auth.dir || CODEX_SHARED;
    unpackCodex(blob, join(codexHome, "sessions"), sid, cwd);
    const entry: { cwd: string; created: number; account?: string; model?: string } = { cwd, created: metaCreated || store.now() };
    if (aid !== "codex") entry.account = aid;
    if (metaModel) entry.model = metaModel;
    store.codex[sid] = entry;
    store.saveCodexSessions();
    const old = store.sessions.get(sid);
    const fresh = new CodexSession(sid, store.sessionBridge(), cwd, aid, entry.model);
    fresh.updated = old?.updated || store.now();
    store.sessions.set(sid, fresh);
    adopt();
    return meta;
  }

  const wtRestore = restore && isWorktreeCwd(cwd);
  if (restore && !existsSync(cwd) && !wtRestore) cwd = HOME;
  if (!wtRestore) mkdirSync(cwd, { recursive: true });
  const aid = claudeAccount(opts.engine || metaAccount).slot;
  unpack(blob, claudeProjectDir(cwd), sid, cwd);
  const entry: { cwd: string; created: number; account?: string; model?: string } = { cwd, created: metaCreated || store.now() };
  if (aid !== "claude-code") entry.account = aid;
  if (metaModel && splitModel(metaModel)[0] !== "default") entry.model = metaModel;
  store.claude[sid] = entry;
  store.saveClaudeSessions();
  const old = store.sessions.get(sid);
  const fresh = new ClaudeSession(sid, store.sessionBridge(), cwd, aid, entry.model);
  fresh.updated = old?.updated || store.now();
  store.sessions.set(sid, fresh);
  adopt();
  return meta;
}
