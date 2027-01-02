// Session creation, message dispatch, native steering, queue draining, cancellation, and model/account switching.
// Extracted from store/turns.ts to keep modules cohesive and under 1,000 LOC.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { api, parseOr } from "@agentix/protocol";
import { type EngineProcess } from "../acp/engine";
import { AcpDetached, AcpError } from "../acp/rpc";
import { agyFind, agyMcpServers } from "../engines/agy";
import {
  accountMcpServers,
  claudeConfigOptions,
  claudeFind,
  claudeGateway,
  claudeSessionMeta,
  gatewayModel,
} from "../engines/claude";
import { ClaudeSession } from "../engines/claude-session";
import {
  CODEX_DEFAULT_MODEL,
  codexConfigOptions,
  codexFind,
  codexMcpServers,
  codexSystemPrompt,
} from "../engines/codex";
import { CodexSession } from "../engines/codex-session";
import { splitModel } from "../engines/common";
import { log, sleep } from "../env/log";
import { DEFAULT_WORKSPACE, expandHome, HOME, STATE, UPLOADS } from "../env/paths";
import { hasWiki, pinSessionResident, residentFiles } from "../home/wiki";
import { ensureSessionWorktree, isWorktreeCwd } from "../home/worktrees";
import { overlay } from "../overlay";
import { agySteers, steering } from "../plugins/settings";
import { rememberAuthor } from "../transcript/board";
import * as messaging from "../transcript/messaging";
import { ANSWERED_AFTER, LIVE_STREAM_ORD, Session } from "../transcript/session";
import { DONE, isRefusalFallbackQuestion, questionTextAnswer, type Item } from "../transcript/shape";
import { cleanFilename, imageMeta, sniffMime, stripHiddenBlocks } from "../transcript/text";
import { checkBoardCwd } from "./catalog";
import { reconcileLegacyAdoptedPrompt } from "./agy-recovery";
import { BusyError, ReadOnlyError, ValidationError } from "./errors";
import { type Store } from "./index";
import { switchAgyAccount, switchClaudeAccount, switchCodexAccount } from "./transfer";
import {
  applyClaudeModel,
  applyCodexModel,
  applyModelsFromResult,
  dropQuestion,
  ensureLoaded,
  runPromptLoop,
} from "./turns";

export interface NewSessionOpts {
  cancelled?: () => boolean;
  text: string;
  cwd?: string | null;
  model?: string | null;
  attachments?: unknown;
  engine?: string | null;
  agent?: string | null;
  by?: string | null;
  title?: string | null;
  repo?: string | null;
  device?: string | null;
  messageId?: string | null;
}

function checkedAttachments(raw: unknown) {
  if (raw == null) return null;
  return parseOr(api.SessionAttachments, raw, message => { throw new ValidationError(message); });
}

export async function newSession(store: Store, opts: NewSessionOpts): Promise<Session> {
  if (store.readOnly) throw new ReadOnlyError();
  const attachments = checkedAttachments(opts.attachments);
  let cwd = expandHome(opts.cwd || HOME);
  if (opts.repo || isWorktreeCwd(cwd)) cwd = await ensureSessionWorktree(cwd, { agent: opts.agent, repo: opts.repo });
  if (normalize(cwd) === normalize(DEFAULT_WORKSPACE)) mkdirSync(cwd, { recursive: true });
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new ValidationError(`Directory does not exist: ${cwd}`);
  const realCwd = realpathSync(cwd);
  const engine = opts.engine || "";

  if (engine === "claude" || engine.startsWith("claude-")) {
    const hit = claudeFind(engine);
    if (!hit) throw new AcpError(`Claude Code account ${engine} is not configured on this machine`);
    const aid = hit.slot;
    let want = opts.model || (store.claudeDefault && splitModel(store.claudeDefault)[0] !== "default" ? store.claudeDefault : null);
    const gateway = claudeGateway(hit);
    if (gateway) want = gatewayModel(want);
    const acp = store.pools.getClaude(aid);
    const result = (await acp.call(
      "session/new",
      { cwd: realCwd, mcpServers: accountMcpServers(aid), configOptions: claudeConfigOptions(want), _meta: claudeSessionMeta(want, gateway?.context) },
      { timeoutMs: 120_000 },
    )) || {};
    if (opts.cancelled?.()) throw new Error("Session creation cancelled");
    const sid = String(result.sessionId);
    store.markBoard(sid, opts.agent);
    if (store.boardExplicitDefault) store.markExplicit(sid, true);
    const t = store.now();
    const entry: Record<string, unknown> = { cwd: realCwd, created: t };
    if (aid !== "claude-code") entry.account = aid;
    if (want && splitModel(want)[0] !== "default") entry.model = want;
    store.claude[sid] = entry;
    store.saveClaudeSessions();
    const s = new ClaudeSession(sid, store.sessionBridge(), realCwd, aid, want);
    store.sessions.set(sid, s);
    s.loaded = true;
    s.bindLoadedHost(store.hostView(acp));
    s.updated = t;
    store.recordInitialTitle(sid, opts.title);
    if (!opts.by) store.notifications.markUserActivity(s, t);
    const current = applyModelsFromResult(store, s, result, !want);
    if (want && current !== want) {
      try { await setModel(store, s, want); } catch (e) { log("claude set_model failed", e); }
    } else if (s.model) {
      store.rememberClaudeModel(s, s.model);
    }
    if (opts.text || attachments?.length) {
      sendMessage(store, s, { text: opts.text, attachments, by: opts.by, device: opts.device, messageId: opts.messageId });
    }
    return s;
  }

  if (engine === "codex" || engine.startsWith("codex-")) {
    const hit = codexFind(engine);
    if (!hit) throw new AcpError(`Codex account ${engine} is not configured on this machine`);
    const aid = hit.slot;
    const want = opts.model || store.codexDefault || CODEX_DEFAULT_MODEL;
    const nonce = randomUUID().replace(/-/g, "");
    const acp = await store.pools.getCodex(aid);
    const params: Record<string, unknown> = {
      cwd: realCwd,
      mcpServers: codexMcpServers(null, nonce),
      configOptions: codexConfigOptions(want),
    };
    const codexWiki = hasWiki(HOME) ? residentFiles(HOME, "codex") : null;
    const sp = codexSystemPrompt(codexWiki ?? {}, HOME);
    if (sp) params.systemPrompt = sp;
    const result = (await acp.call("session/new", params, { timeoutMs: 120_000 })) || {};
    if (opts.cancelled?.()) throw new Error("Session creation cancelled");
    const sid = String(result.sessionId);
    if (codexWiki) {
      try { pinSessionResident(STATE, sid, "codex", codexWiki); } catch (e) { log("wiki snapshot pin failed", sid, e); }
    }
    store.codexNonces.set(nonce, sid);
    store.markBoard(sid, opts.agent);
    if (store.boardExplicitDefault) store.markExplicit(sid, true);
    const t = store.now();
    const entry: Record<string, unknown> = { cwd: realCwd, created: t, nonce };
    if (aid !== "codex") entry.account = aid;
    if (want) entry.model = want;
    store.codex[sid] = entry;
    store.saveCodexSessions();
    const s = new CodexSession(sid, store.sessionBridge(), realCwd, aid, want);
    store.sessions.set(sid, s);
    s.loaded = true;
    s.bindLoadedHost(store.hostView(acp));
    s.updated = t;
    store.recordInitialTitle(sid, opts.title);
    if (!opts.by) store.notifications.markUserActivity(s, t);
    const current = applyModelsFromResult(store, s, result, !want);
    if (want && current !== want) {
      try {
        await applyCodexModel(store, s, want);
        s.model = want;
        store.rememberCodexModel(s, want);
      } catch (e) { log("codex set_model failed", e); }
    } else if (s.model) {
      store.rememberCodexModel(s, s.model);
    }
    if (opts.text || attachments?.length) {
      sendMessage(store, s, { text: opts.text, attachments, by: opts.by, device: opts.device, messageId: opts.messageId });
    }
    return s;
  }

  // Antigravity
  const hit = agyFind(engine || null);
  if (!hit) throw new AcpError(`Antigravity account ${engine} is not configured on this machine`);
  const aid = hit.slot;
  let result: Record<string, unknown> = {};
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const acp0 = store.pools.getAgy(realCwd, { account: aid });
      result = (await acp0.call("session/new", { cwd: realCwd, mcpServers: agyMcpServers() }, { timeoutMs: 120_000 })) || {};
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      if (!(e instanceof AcpError)) throw e;
      await sleep(3000);
    }
  }
  if (lastErr) throw lastErr;
  if (opts.cancelled?.()) throw new Error("Session creation cancelled");
  const sid = String(result.sessionId);
  store.setAgyAccount(sid, aid);
  const acp = store.pools.getAgy(realCwd, { account: aid });
  store.recordAgyHost(sid, acp);
  store.markBoard(sid, opts.agent);
  if (store.boardExplicitDefault) store.markExplicit(sid, true);
  const t = store.now();
  const s = new Session(sid, "cli", store.sessionBridge());
  s.cwd = realCwd;
  s.loaded = true;
  s.bindLoadedHost(store.hostView(acp));
  s.updated = t;
  store.sessions.set(sid, s);
  store.recordInitialTitle(sid, opts.title);
  if (!opts.by) store.notifications.markUserActivity(s, t);
  applyModelsFromResult(store, s, result as Record<string, unknown>);

  const resModels = result.models as { availableModels?: unknown[] } | undefined;
  const available = Boolean(resModels?.availableModels?.length);
  const explicitModel = opts.model;
  const want = opts.model || store.defaultModel;
  let setModelErr: unknown = null;
  if (want && want !== s.model) {
    try {
      await setModel(store, s, want);
    } catch (e) {
      if (!(e instanceof AcpError)) throw e;
      setModelErr = e;
      log("set_model failed", s.id, e);
      const knownIds = new Set((s.models ?? []).map((m) => m.id));
      if (!available || acp.startedOffline || !s.model || knownIds.has(want)) {
        s.pendingModel = want;
      } else if (explicitModel) {
        cleanupFailedNewAgySession(store, sid, acp);
        throw new Error(`Antigravity does not support model ${explicitModel} (${e.message})`);
      }
    }
  }
  if (!s.model && (setModelErr || (acp.startedOffline && !available))) {
    acp.startedOffline = true;
    cleanupFailedNewAgySession(store, sid, acp);
    const detail = setModelErr ? String(setModelErr) : "availableModels empty";
    store.telemetry.record("agy_new_session_offline", { session: sid, error: detail.slice(0, 200) });
    throw new BusyError(`Antigravity host is offline and cannot fetch available models (${detail}); try again later`);
  }
  if (opts.text || attachments?.length) {
    sendMessage(store, s, { text: opts.text, attachments, by: opts.by, device: opts.device, messageId: opts.messageId });
  }
  return s;
}

function cleanupFailedNewAgySession(store: Store, sid: string, acp: EngineProcess): void {
  store.sessions.delete(sid);
  if (store.board.has(sid) || store.boardExplicit.has(sid)) {
    store.board.delete(sid);
    store.boardExplicit.delete(sid);
    store.boardExplicitOrigin.delete(sid);
    store.saveBoardSessions();
  }
  if (sid in store.agy) {
    delete store.agy[sid];
    store.saveAgySessions();
  }
  delete store.org.sessions[sid];
  const otherUsing = [...store.sessions.values()].some((o) => o.source === "cli" && o.loadedHost === store.hostView(acp));
  if (!otherUsing && !Object.keys(acp.activePrompts).length) {
    log("restarting offline agy host after model-less session/new", acp.cwd);
    acp.restart();
  } else {
    void acp.call("session/close", { sessionId: sid }, { timeoutMs: 10_000 }).catch(() => undefined);
  }
}

export interface SendOptions {
  text: string;
  attachments?: unknown;
  invert?: boolean;
  shown?: string | null;
  by?: string | null;
  device?: string | null;
  messageId?: string | null;
}

function publicMessage(item: Item): Item {
  const pub = { ...item };
  delete pub.base;
  delete pub.steer;
  return pub;
}

export function sendMessage(store: Store, s: Session, opts: SendOptions): Item | null {
  if (store.readOnly) throw new ReadOnlyError();
  if (!["cli", "claude", "codex"].includes(s.source)) throw new ReadOnlyError();
  if (s.compacting && (opts.by === "board" || opts.by === "runner")) {
    throw new BusyError("Conversation is auto-compacting context in the background; try again shortly");
  }
  // Direct sends can arrive before the next transcript poll.
  const adopted = store.hasAdoptedPrompt(s);
  if (s.source === "cli" && (s.turn || adopted)) s.readDb();
  const liveMid = !opts.by ? messaging.normalizePostRef(opts.messageId) : "";
  if (liveMid) {
    const existing = s.pending.find(item => item.message_id === liveMid);
    if (existing) return publicMessage(existing);
    if (s.hasMessageId(liveMid)) return null;
  }
  checkBoardCwd(store, s);
  const attachments = checkedAttachments(opts.attachments) ?? [];
  const visibleText = stripHiddenBlocks(opts.text);
  rememberAuthor(s.id, visibleText, opts.by);
  const q = opts.by ? null : s.question;
  if (q && opts.text && !attachments.length) {
    const answers = questionTextAnswer(q, opts.text);
    if (answers !== null) {
      if (dropQuestion(store, s, { answers })) {
        store.telemetry.record("send", { session: s.id, answered: true, chars: opts.text.length });
        store.notifications.markUserActivity(s);
        return null;
      }
    } else {
      dropQuestion(store, s, { decline: true });
    }
  } else if (q) {
    dropQuestion(store, s, { decline: true });
  }

  const decoded = attachments.map((attachment, i) => {
    const name = cleanFilename(attachment.name || "file", "file");
    const data = Buffer.from(attachment.data, "base64");
    const mime = attachment.mime?.trim() || sniffMime(data);
    return { i, name, b64: attachment.data, data, mime };
  });

  const blocks: Item[] = [];
  const names: string[] = [];
  const savedImages: Item[] = [];
  const writtenPaths: string[] = [];
  try {
    for (const d of decoded) {
      const folder = join(UPLOADS, s.id);
      mkdirSync(folder, { recursive: true });
      const stored = `${Math.trunc(store.now())}-${d.i}-${randomUUID().slice(0, 6)}-${d.name}`;
      const path = join(folder, stored);
      writeFileSync(path, d.data);
      writtenPaths.push(path);
      names.push(d.name);
      const isImg = d.mime.toLowerCase().startsWith("image/");
      if (isImg) {
        const url = `/v1/sessions/${encodeURIComponent(s.id)}/uploads/${encodeURIComponent(stored)}`;
        savedImages.push({ name: d.name, mime: d.mime, url, thumbUrl: url, ...imageMeta(d.data) });
      }
      if (isImg && (s.source === "claude" || s.source === "codex" || store.pools.agyCaps.image)) {
        blocks.push({ type: "image", mimeType: d.mime, data: d.b64 });
      } else {
        blocks.push({ type: "text", text: `Attachment ${d.name} saved to ${path}` });
      }
    }
  } catch (e) {
    for (const p of writtenPaths) try { unlinkSync(p); } catch { /* ignore */ }
    throw e;
  }

  let stamped = opts.text;
  if (!opts.by && !opts.text.trimStart().startsWith("/")) {
    const tz = process.env.TZ || overlay.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const stamp = messaging.formatSentAt(store.now(), tz, opts.device || "", opts.messageId || "");
    stamped = opts.text ? `${opts.text}\n\n${stamp}` : stamp;
  }
  const prompt: Item[] = [...(stamped ? [{ type: "text", text: stamped }] : []), ...blocks];

  const steer = steering() !== Boolean(opts.invert);
  const nativeSteer = steer && (s.source === "claude" || s.source === "codex");
  const native = (steer && s.source === "cli" && agySteers()) || nativeSteer;

  const wasBusy = s.busy;
  const wasAnswered = s.answered;
  const wasWaitingSchedule = Boolean(s.turn && s.waiting && store.now() - s.updated >= ANSWERED_AFTER);
  const ours = s.turn;
  const loaded = s.loaded;
  const claudeAnswered =
    (s.source === "claude" || s.source === "codex") &&
    ours &&
    !s.queue.length &&
    !s.streaming &&
    Boolean(s.lastStep) &&
    ((s.lastStep![0] === 15 && DONE.has(s.lastStep![1])) || (s as unknown as { lastStepIsTerminalMessaging(): boolean }).lastStepIsTerminalMessaging());
  const idleOpen = (s.source === "cli" && ours && !s.queue.length && (wasAnswered || wasWaitingSchedule)) || claudeAnswered;
  // A prompt inherited from the previous runner has no local turn or inflight counter.
  const activeTurn = adopted || (ours && !idleOpen);
  const busy = adopted || (s.source === "cli" ? wasBusy : (s.working || s.turn) && !claudeAnswered);
  // AGY can acknowledge input between attempts but never consume it when
  // retries run out. Preserve immediate delivery intent across handoffs.
  const deferImmediate = native && activeTurn && s.agyAttemptFailed;
  const shouldQueue = deferImmediate || (!native && (activeTurn || s.queue.length > 0));
  const showQueued = shouldQueue && (!steer || deferImmediate);

  const seq = store.nextLiveSeq();
  const liveId = `live${seq}`;
  const item: Item = {
    id: liveId,
    ord: 2_050_000_000 + seq,
    kind: "user",
    text: opts.shown ?? visibleText,
    ts: store.now(),
    live: true,
    base: s.userSteps,
    steer,
  };
  if (opts.by) item.by = opts.by;
  if (liveMid) item.message_id = liveMid;
  if (native && activeTurn && busy && !deferImmediate) {
    item.behind = true;
    item.turn_start = false;
    if (s.source === "claude") {
      for (const p of s.pending) {
        if (p.kind === "user" && !s.queue.includes(p)) item.base = Math.max(item.base, (p.base ?? 0) + 1);
      }
    }
  }
  if (names.length) item.attachments = names;
  if (savedImages.length) item.media = savedImages.map((m, idx) => ({ ...m, id: `${liveId}-${idx}` }));

  if (showQueued) item.queued = true;
  s.sent.set(liveId, prompt);
  s.pending.push(item);
  // Persist the replayable request before returning 202 or starting any engine work.
  if (!store.savePending()) {
    s.pending.pop();
    s.sent.delete(liveId);
    throw new BusyError("Could not save pending message");
  }
  if (!showQueued) {
    s.lastSend = item.ts;
    s.pending = s.pending.filter((p) => p.kind !== "error");
  }
  const t = store.now();
  if (!showQueued) s.updated = t;
  if (!opts.by) store.notifications.markUserActivity(s, t);
  s.dirty = true;
  const pub = publicMessage(item);

  if (shouldQueue) {
    s.queue.push(item);
  } else if (!(adopted && nativeSteer && busy)) {
    s.turn = true;
  }

  store.wake();
  store.telemetry.record("send", {
    session: s.id,
    busy,
    steer,
    native,
    queued: showQueued,
    chars: (opts.shown ?? opts.text).length,
    attachments: decoded.length,
  });

  let cancelLater = false;
  if (steer && busy && !native) {
    store.telemetry.record("cancel", { session: s.id, reason: "steer" });
    const readyNow =
      s.source === "claude"
        ? store.pools.claudeReadyFor(s.account)
        : s.source === "codex"
          ? store.pools.codexReadyFor(s.account)
          : store.pools.agyReady;
    if (loaded && readyNow) {
      void store.acpOf(s).then((a) => a.notify("session/cancel", { sessionId: s.id })).catch((e) => log("cancel failed", s.id, e));
    } else if (!activeTurn) {
      cancelLater = true;
    }
  }

  if (!shouldQueue) {
    if (nativeSteer && activeTurn && busy) {
      void runNativeSteer(store, s, item);
    } else {
      void runPromptLoop(store, s, [item], steer && busy && !native ? 1000 : 0, cancelLater);
    }
  }
  return pub;
}

async function runNativeSteer(store: Store, s: Session, item: Item): Promise<void> {
  const prompt = s.sent.get(item.id);
  if (!prompt) return;
  const ready = s.source === "claude" ? store.pools.claudeReadyFor(s.account) : store.pools.codexReadyFor(s.account);
  if ((s.loaded || store.hasAdoptedPrompt(s)) && ready) {
    let acp: EngineProcess | undefined;
    let id = "";
    try {
      acp = await store.acpOf(s);
      const receipts = acp.hello?.steering_receipts;
      id = receipts ? randomUUID() : "";
      s.deliveries.set(item.id, { id, host: acp.hostPid, steer: true });
      if (!store.savePending()) throw new AcpError("Could not save steering delivery");
      if (receipts) receipts[id] = "pending";
      const res = (await acp.call(
        "_session/steering",
        { sessionId: s.id, prompt, _meta: { steering: { idleBehavior: "promptRequired" } } },
        { timeoutMs: 30_000, delivery: { id } },
      )) || {};
      s.deliveries.delete(item.id);
      if (res.outcome === "injected") {
        s.sent.delete(item.id);
        delete item.behind;
        item.held = true;
        if (s.source === "claude") item.ord = LIVE_STREAM_ORD + Number(String(item.id).slice(4));
        s.dirty = true;
        if (store.savePending()) acp.forgetSteering(id);
        store.telemetry.record("steer", { session: s.id, source: s.source, outcome: "injected" });
        store.wake();
        return;
      }
      log(s.source, "_session/steering returned", res.outcome, res.reason, "for", s.id);
      store.telemetry.record("steer", { session: s.id, source: s.source, outcome: String(res.outcome || "fallback") });
    } catch (e) {
      if (e instanceof AcpDetached) return;
      if (acp?.hello?.steering_receipts?.[id] === "pending" || (e instanceof AcpError && e.message === "_session/steering timed out")) {
        // A timeout is not a refusal. Wait for the host event or a fresh hello.
        s.queue.push(item);
        store.wake();
        return;
      }
      s.deliveries.delete(item.id);
      log(s.source, "_session/steering failed, falling back:", s.id, e);
      store.telemetry.record("steer", { session: s.id, source: s.source, outcome: "error" });
    }
    if (acp && store.savePending()) acp.forgetSteering(id);
  }
  delete item.behind;
  item.turn_start = true;
  if (s.inflight > 0 || store.hasAdoptedPrompt(s) || s.queue.length) {
    item.held = true;
    s.queue.push(item);
    s.dirty = true;
    store.wake();
  } else {
    s.turn = true;
    s.dirty = true;
    store.wake();
    await runPromptLoop(store, s, [item]);
  }
}

export function popQueue(s: Session): Item[] {
  if (!s.queue.length || s.queue.some(it => s.deliveries.get(it.id)?.steer)) return [];
  let items: Item[];
  if (s.queue[0].steer && !s.queue[0].queued) {
    let n = 0;
    while (n < s.queue.length && s.queue[n].steer && !s.queue[n].queued) n++;
    items = s.queue.splice(0, n);
  } else {
    items = [s.queue.shift()!];
  }
  for (const it of items) delete it.held;
  return items;
}

function reconcileSteering(store: Store, s: Session): void {
  for (const item of [...s.queue]) {
    const delivery = s.deliveries.get(item.id);
    if (!delivery?.steer) continue;
    const host = store.hostAcpSync(s);
    const receipts = host?.hostPid === delivery.host ? host?.hello?.steering_receipts : undefined;
    const outcome = receipts?.[delivery.id];
    if (outcome === "pending") continue;
    s.deliveries.delete(item.id);
    delete item.behind;
    // A matching host can also prove it never saw this request. If we have
    // neither that evidence nor an explicit refusal, never inject a second time.
    if (!receipts || !delivery.id || outcome === "injected" || (item.message_id && s.hasMessageId(item.message_id))) {
      s.queue = s.queue.filter(q => q !== item);
      s.sent.delete(item.id);
      item.held = true;
    } else {
      item.turn_start = true;
    }
    s.dirty = true;
    if (receipts && store.savePending()) host?.forgetSteering(delivery.id);
  }
}

// A queued immediate input was held during an AGY retry. An inherited
// prompt can stay open for background work after a successful answer.
export function immediateAgyMessage(s: Session, item: Item): boolean {
  return s.source === "cli" && Boolean(item.steer) && agySteers() && (!item.queued || s.answered);
}

export function drainIdleQueues(store: Store): void {
  for (const s of store.sessions.values()) {
    if (s.queue.length && s.deliveries.size) reconcileSteering(store, s);
    if (!s.queue.length || s.question || s.loading) continue;
    if (store.hasAdoptedPrompt(s)) {
      reconcileLegacyAdoptedPrompt(store, s, false);
      if (store.hasAdoptedPrompt(s) && !immediateAgyMessage(s, s.queue[0])) continue;
    } else if (s.source === "claude" || s.source === "codex") {
      if (s.inflight || (!s.turn && s.busy)) continue;
    } else {
      if (s.busy) continue;
      if (s.waiting && s.lastStep?.[2] === "schedule" && store.now() - s.updated < ANSWERED_AFTER) continue;
    }
    startQueuedPrompt(store, s);
  }
}

export function startQueuedPrompt(store: Store, s: Session): void {
  const nextItems = popQueue(s);
  if (!nextItems.length) return;
  const t = store.now();
  s.updated = t;
  s.lastSend = t;
  s.turn = true;
  for (const it of nextItems) { delete it.queued; it.base = s.userSteps; it.ts = t; }
  s.dirty = true;
  void runPromptLoop(store, s, nextItems);
}

export async function cancelSession(store: Store, s: Session): Promise<void> {
  if (!["cli", "claude", "codex"].includes(s.source)) throw new ReadOnlyError();
  s.stoppedAt = store.now();
  for (const q of s.queue) {
    s.pending = s.pending.filter((p) => p !== q);
    s.sent.delete(q.id);
    s.deliveries.delete(q.id);
  }
  s.queue = [];
  s.dirty = true;
  const sent = s.inflight > 0;
  store.telemetry.record("cancel", { session: s.id, reason: "stop" });
  dropQuestion(store, s);
  const host = store.hostAcpSync(s);
  if (host && !host.stopped && host.ready.isOpen) {
    try { await host.notify("session/cancel", { sessionId: s.id }); } catch (e) { if (sent) throw e; }
  } else if (sent) {
    const acp = await store.acpOf(s);
    await acp.notify("session/cancel", { sessionId: s.id });
  }
  store.wake();
}

export async function setModel(store: Store, s: Session, model?: string | null, engine?: string | null, lazy = false): Promise<void> {
  if (engine) {
    const engFamily =
      engine === "claude" || engine.startsWith("claude-")
        ? "claude"
        : engine === "codex" || engine.startsWith("codex-")
          ? "codex"
          : "cli";
    if (engFamily !== s.source) {
      throw new ValidationError(`${s.id} cannot switch to ${engine}: changing engines requires a new conversation`);
    }
  }
  if (s.source === "claude" && engine) await switchClaudeAccount(store, s, engine);
  if (s.source === "codex" && engine) await switchCodexAccount(store, s, engine);
  if (s.source === "cli" && engine) await switchAgyAccount(store, s, engine);

  if (lazy && !s.loaded) {
    if (model) {
      s.pendingModel = model;
      s.model = model;
      if (s.source === "claude") store.rememberClaudeModel(s, model);
      if (s.source === "codex") store.rememberCodexModel(s, model);
    }
    s.dirty = true;
    return;
  }

  const wasLoaded = s.loaded;
  if (s.source === "claude" || s.source === "codex") s.pendingModel = !wasLoaded && model ? model : null;
  await ensureLoaded(store, s);
  if (!model) return;
  if (s.source === "claude") {
    if (wasLoaded || s.model !== model) await applyClaudeModel(store, s, model);
    store.rememberClaudeModel(s, model);
  } else if (s.source === "codex") {
    if (wasLoaded || s.model !== model) await applyCodexModel(store, s, model);
    store.rememberCodexModel(s, model);
  } else {
    const acp = await store.acpOf(s);
    await acp.call("session/set_model", { sessionId: s.id, modelId: model }, { timeoutMs: 60_000 });
    acp.startedOffline = false;
  }
  s.model = model;
  if (s.pendingModel === model) s.pendingModel = null;
  s.dirty = true;
  if (isRefusalFallbackQuestion(s.question)) dropQuestion(store, s, { decline: true });
}
