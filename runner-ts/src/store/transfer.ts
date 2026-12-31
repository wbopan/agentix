// Account switching (Antigravity / Claude Code / Codex).

import { agyPoolKey } from "../acp/pool";
import { AcpError } from "../acp/rpc";
import { agyFind } from "../engines/agy";
import { claudeAccount, claudeFamily, claudeFind } from "../engines/claude";
import { codexFind } from "../engines/codex";
import { log } from "../env/log";
import { HOME } from "../env/paths";
import { type Session } from "../transcript/session";
import { BusyError } from "./errors";
import { type Store } from "./index";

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
