// Turn execution, session loading, ACP notifications/requests, steering, queuing, auto-compact, and midstream healing.
// Port of runner/runner.py Store turn-driving methods.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { type EngineProcess } from "../acp/engine";
import { agyPoolKey, STALE_HOST_WAIT_MS } from "../acp/pool";
import { AcpDetached, AcpError } from "../acp/rpc";
import { agyFind, agyMcpServers } from "../engines/agy";
import {
  accountMcpServers,
  claudeAccount,
  claudeConfigOptions,
  claudeFind,
  claudeGateway,
  claudeModelAfter,
  claudeModels,
  claudeSessionMeta,
  CLAUDE_NO_EFFORT,
  DEFAULT_COMPACT_AT,
  gatewayModel,
  gatewayModels,
} from "../engines/claude";
import { ClaudeSession } from "../engines/claude-session";
import {
  CODEX_DEFAULT_MODEL,
  CODEX_EFFORTS,
  CODEX_SHARED,
  codexAccount,
  codexConfigOptions,
  codexFind,
  codexMcpServers,
  codexModelAfter,
  codexModels,
  codexSystemPrompt,
  isCodexAuthError,
  recoverGatewayAuth,
} from "../engines/codex";
import { CodexSession } from "../engines/codex-session";
import { splitModel } from "../engines/common";
import { agyContextUsage } from "../engines/sqlite";
import { shuttingDown } from "../env/lifecycle";
import { log, sleep } from "../env/log";
import { DEFAULT_WORKSPACE, expandHome, HOME, STATE, UPLOADS } from "../env/paths";
import { hasWiki, loadSessionResident, pinSessionResident, residentFiles } from "../home/wiki";
import { ensureSessionWorktree, isWorktreeCwd } from "../home/worktrees";
import { agySteers, steering } from "../plugins/settings";
import { rememberAuthor } from "../transcript/board";
import * as messaging from "../transcript/messaging";
import { ANSWERED_AFTER, LIVE_STREAM_ORD, Session } from "../transcript/session";
import {
  classifyMidstream400,
  CODEX_401_HEAL_TEXT,
  DONE,
  extractTurnDbError,
  formQuestions,
  isRefusalFallbackQuestion,
  MIDSTREAM_400_HEAL_TEXT,
  MIDSTREAM_400_RETRY_DELAY_MS,
  newStreamState,
  questionTextAnswer,
  recordStreamUpdate,
  STEP_STATUS_CLEARED,
  STEP_STATUS_DONE,
  STEP_TYPE_CHECKPOINT,
  textOf,
  TRANSIENT_404_HEAL_TEXT,
  type Item,
} from "../transcript/shape";
import { cleanFilename, imageMeta, sniffMime, stripHiddenBlocks } from "../transcript/text";
import { BusyError, NotFoundError, ReadOnlyError } from "./errors";
import { type Store } from "./index";
import { switchAgyAccount, switchClaudeAccount, switchCodexAccount } from "./transfer";

const AUTO_COMPACT_SETTLE_MS = 2000;
const AUTO_COMPACT_TIMEOUT_MS = 180_000;
const AUTO_COMPACT_COOLDOWN_SEC = 1800;
const AUTO_COMPACT_FAIL_COOLDOWN_SEC = 3600;
const CODEX_RETRY_CATEGORIES = new Set(["rate_limited", "provider_error", "transport_lost", "server_overloaded"]);

function capCompactThreshold(threshold: number, window = 0): number {
  return window > 0 && window < threshold ? Math.trunc(window * 0.8) : threshold;
}

function codexRetryNotice(update: Record<string, any>, attempt = 1): string | null {
  const meta = update._meta;
  if (!meta || typeof meta !== "object") return null;
  const cm = meta.codex && typeof meta.codex === "object" ? meta.codex : {};
  const jm = meta.jetbrains && typeof meta.jetbrains === "object" ? meta.jetbrains : {};
  const cat = String(cm.errorCategory || jm.category || "").trim().toLowerCase();
  const status = String(cm.status || cm.state || "").trim().toLowerCase();
  const rawMsg = String(cm.message || jm.message || update.title || "").trim();
  const blob = `${cat} ${status} ${rawMsg}`.toLowerCase();
  if (
    !CODEX_RETRY_CATEGORIES.has(cat) &&
    !["retrying", "backoff", "rate_limited", "overloaded"].includes(status) &&
    !/server_overloaded|rate_limit|rate limit|too many requests|429|retrying|overloaded/.test(blob)
  ) {
    return null;
  }
  const n = Math.max(1, attempt);
  if (blob.includes("overload")) return n <= 1 ? "OpenAI overloaded, retrying automatically" : `OpenAI overloaded, retry ${n}`;
  if (blob.includes("rate_limit") || blob.includes("rate limit") || blob.includes("429") || blob.includes("too many requests")) {
    return n <= 1 ? "OpenAI rate limited, retrying automatically" : `OpenAI rate limited, retry ${n}`;
  }
  return n <= 1 ? "OpenAI request error, retrying automatically" : `OpenAI request error, retry ${n}`;
}

export function applyModelsFromResult(store: Store, s: Session, result: Record<string, any>, updateModel = true): string | null {
  if (s.source === "claude" && claudeGateway(claudeAccount(s.account))) {
    s.models = gatewayModels(claudeAccount(s.account));
    const [, current] = claudeModels(result.configOptions);
    if (current && updateModel) s.model = gatewayModel(current);
    s.dirty = true;
    return null;
  }
  if (s.source === "claude") {
    const [listed, current] = claudeModels(result.configOptions);
    if (listed.length) {
      s.models = listed;
      if (JSON.stringify(listed) !== JSON.stringify(store.claudeModels) || (current && !store.claudeDefault)) {
        store.claudeModels = listed;
        store.claudeDefault = store.claudeDefault || current;
        store.saveClaudeModelsCache();
      }
    }
    if (current && updateModel) s.model = current;
    s.dirty = true;
    return current;
  }
  if (s.source === "codex") {
    const [listed, current] = codexModels(result.configOptions);
    if (listed.length) {
      s.models = listed;
      if (JSON.stringify(listed) !== JSON.stringify(store.codexModels)) {
        store.codexModels = listed;
        store.saveCodexModelsCache();
      }
    }
    if (current && updateModel) s.model = current;
    s.dirty = true;
    return current;
  }
  const models = result.models ?? {};
  if (Array.isArray(models.availableModels) && models.availableModels.length) {
    if (s.loadedHost && (s.loadedHost as any).startedOffline) (s.loadedHost as any).startedOffline = false;
    s.models = models.availableModels.map((m: Record<string, any>) => ({ id: m.modelId, name: m.name }));
    if (JSON.stringify(s.models) !== JSON.stringify(store.models)) {
      store.models = s.models;
      store.defaultModel = store.defaultModel || models.currentModelId || null;
      store.saveModelsCache();
    }
    s.dirty = true;
  }
  if (models.currentModelId) {
    s.model = models.currentModelId;
    s.dirty = true;
  }
  return s.model;
}

async function applyClaudeModel(store: Store, s: Session, model: string): Promise<void> {
  const [name, effort] = splitModel(model);
  const a = store.pools.getClaude(s.account);
  await a.call("session/set_config_option", { sessionId: s.id, configId: "model", value: name }, { timeoutMs: 60_000 });
  if (effort && !CLAUDE_NO_EFFORT.test(name)) {
    await a.call("session/set_config_option", { sessionId: s.id, configId: "effort", value: effort }, { timeoutMs: 60_000 });
  }
}

async function applyCodexModel(store: Store, s: Session, model: string): Promise<void> {
  const [name, effort] = splitModel(model);
  const a = await store.pools.getCodex(s.account);
  if (name) await a.call("session/set_config_option", { sessionId: s.id, configId: "model", value: name }, { timeoutMs: 60_000 });
  if (effort && CODEX_EFFORTS.includes(effort)) {
    await a.call("session/set_config_option", { sessionId: s.id, configId: "reasoning_effort", value: effort }, { timeoutMs: 60_000 });
  }
}

async function ensureFreshAgyHost(store: Store, s: Session, acp: EngineProcess): Promise<EngineProcess> {
  await acp.ready.wait(30_000);
  if (acp.draining) {
    store.pools.unpinAgySession(s.id);
    acp = store.pools.getAgy(acp.cwd, { account: acp.account });
    await acp.ready.wait(30_000);
  }
  if (!store.agyHostIsStale(s.id, acp)) return acp;

  const deadline = Date.now() + STALE_HOST_WAIT_MS;
  while (store.acpOtherInTurn(s.id, acp) && Date.now() < deadline) await sleep(500);
  if (store.acpOtherInTurn(s.id, acp)) {
    const k = agyPoolKey(acp.cwd, acp.account);
    const keepSids = store.acpBusyOthers(s.id, acp);
    const newAcp = store.pools.rotateBusyAgyHost(k, acp, keepSids);
    if (!newAcp) throw new BusyError("Target account process is busy; cannot safely reload this conversation right now");
    if (await newAcp.ready.wait(45_000) && !newAcp.stopped) {
      delete newAcp.adopted[s.id];
      return newAcp;
    }
    throw new AcpError("Timed out starting new account process; refusing to resume from stale cache");
  }

  const oldGen = acp.generation;
  const oldPid = acp.hostPid;
  log("restarting stale agy host before loading", s.id, acp.account, acp.cwd, "old_pid", oldPid);
  acp.restart();
  const waitUntil = Date.now() + 45_000;
  while (Date.now() < waitUntil) {
    if (acp.ready.isOpen && acp.generation > oldGen && (!oldPid || acp.hostPid !== oldPid)) {
      delete acp.adopted[s.id];
      return acp;
    }
    await sleep(250);
  }
  throw new AcpError("Timed out restarting target account process; refusing to resume from stale cache");
}

const loadingPromises = new WeakMap<Session, Promise<void>>();

export async function ensureLoaded(store: Store, s: Session): Promise<void> {
  if (!["cli", "claude", "codex"].includes(s.source)) throw new ReadOnlyError();
  if (shuttingDown()) throw new AcpDetached("the runner is letting go of agy");
  if (s.loaded) return;

  const existing = loadingPromises.get(s);
  if (existing) {
    await existing;
    if (!s.loaded) {
      if (shuttingDown()) throw new AcpDetached("the runner is letting go of agy");
      throw new AcpError("Conversation is not loaded");
    }
    return;
  }

  s.loading = true;
  const p = (async () => {
    let loadedOk = false;
    let adopted = false;
    let acp: EngineProcess | null = null;
    try {
      const rawLoadCwd = s.effectiveCwd || DEFAULT_WORKSPACE;
      let healedCwd: string | null = null;
      if (isWorktreeCwd(rawLoadCwd)) {
        try { healedCwd = await ensureSessionWorktree(rawLoadCwd, { agent: store.board.get(s.id) }); } catch (e) {
          log("worktree heal on load failed", s.id, e);
        }
      }
      acp = await store.acpOf(s);
      if (s.source === "cli") acp = await ensureFreshAgyHost(store, s, acp);
      const want =
        s.source === "claude"
          ? store.wantedClaudeModel(s)
          : s.source === "codex"
            ? store.wantedCodexModel(s)
            : null;
      let result = await acp.takeAdopted(s.id);
      adopted = result !== undefined && result !== null;
      if (!adopted) {
        const mcp =
          s.source === "claude"
            ? accountMcpServers(s.account)
            : s.source === "codex"
              ? codexMcpServers(s.id)
              : agyMcpServers();
        let loadCwd = healedCwd || rawLoadCwd;
        if (!existsSync(loadCwd)) {
          mkdirSync(DEFAULT_WORKSPACE, { recursive: true });
          loadCwd = DEFAULT_WORKSPACE;
        }
        const params: Record<string, any> = { sessionId: s.id, cwd: loadCwd, mcpServers: mcp };
        const method = s.source === "claude" || s.source === "codex" ? "session/resume" : "session/load";
        if (s.source === "claude") {
          params.configOptions = claudeConfigOptions(want);
          params._meta = claudeSessionMeta(want || s.effectiveModel);
        } else if (s.source === "codex") {
          params.configOptions = codexConfigOptions(want);
          const codexWiki = loadSessionResident(HOME, "codex", s.id, STATE);
          const sp = codexSystemPrompt(codexWiki, HOME);
          if (sp) params.systemPrompt = sp;
        } else {
          const prevHost = store.agy[s.id]?.last_host;
          if (prevHost && acp.hostPid && prevHost !== acp.hostPid) store.markAgyHostStale(s.id, prevHost);
        }
        result = (await acp.call(method, params, { timeoutMs: 180_000 })) || {};
        if (s.source === "codex" && result.skippedMcpServers) {
          log("codex session/resume skippedMcpServers", s.id, result.skippedMcpServers);
        }
      }
      const current = applyModelsFromResult(store, s, result, s.source !== "claude" && s.source !== "codex" ? true : !want);
      if (s.source === "cli" && result.models?.availableModels?.length) acp.startedOffline = false;
      if (s.source === "claude") {
        s.pendingModel = null;
        if (want) {
          if (current !== want) await applyClaudeModel(store, s, want);
          s.model = want;
          store.rememberClaudeModel(s, want);
        } else if (s.model) {
          store.rememberClaudeModel(s, s.model);
        }
      } else if (s.source === "codex") {
        s.pendingModel = null;
        if (want) {
          if (current !== want) await applyCodexModel(store, s, want);
          s.model = want;
          store.rememberCodexModel(s, want);
        } else if (s.model) {
          store.rememberCodexModel(s, s.model);
        }
      } else {
        const agyWant = s.pendingModel || (s.model ? null : s.mine.model || store.defaultModel);
        if (agyWant && agyWant !== s.model) {
          try {
            await acp.call("session/set_model", { sessionId: s.id, modelId: agyWant }, { timeoutMs: 60_000 });
            s.model = agyWant;
            if (s.pendingModel === agyWant) s.pendingModel = null;
            acp.startedOffline = false;
          } catch (e) {
            if (e instanceof AcpDetached) throw e;
            s.pendingModel = agyWant;
            log("set_model failed", s.id, e);
          }
        } else if (s.pendingModel && s.pendingModel === s.model) {
          s.pendingModel = null;
        }
      }
      loadedOk = true;
      if (s.source === "cli") store.recordAgyHost(s.id, acp);
    } finally {
      if (loadedOk && acp) {
        s.loadedIn =
          s.source === "claude"
            ? s.account || "claude-code"
            : s.source === "codex"
              ? s.account || "codex"
              : agyPoolKey(acp.cwd, acp.account);
        s.bindLoadedHost(store.hostView(acp));
        if (!adopted) {
          s.bgClearedAt = Math.max(s.bgClearedAt, store.now());
          if (s.source === "cli" && (s.dbItems.length || existsSync(s.dbPath))) {
            const tMono = performance.now() / 1000;
            s.loadedAt = tMono;
            s.replayUntil = Math.max(s.replayUntil, tMono + 0.35);
            s.replayConfirmed = false;
            s.tail = [];
            s.tailOpen = false;
          }
        }
      }
      s.loading = false;
      s.dirty = true;
      loadingPromises.delete(s);
    }
  })();

  loadingPromises.set(s, p);
  await p;
}

export function onAcpNotify(store: Store, method: string, params: Record<string, any>): void {
  if (method !== "session/update") return;
  const update = params.update ?? {};
  const kind = update.sessionUpdate;
  const s = store.sessions.get(params.sessionId);
  if (!s || s.loading || s.compacting) return;

  let emitNoticeSid: string | null = null;
  let emitNoticeSnap: unknown = null;
  let retryHandled = false;

  if (s.source === "codex" && kind === "session_info_update") {
    const nextAttempt = ((s as any)._retryCount || 0) + 1;
    const msg = codexRetryNotice(update, nextAttempt);
    if (msg) {
      (s as any)._retryCount = nextAttempt;
      emitNoticeSnap = store.setNotice(s.id, msg);
      emitNoticeSid = s.id;
      s.dirty = true;
      retryHandled = true;
    }
  }

  const tMono = performance.now() / 1000;
  if (!retryHandled && s.loadedAt && tMono < s.loadedAt + 10) {
    if (kind === "user_message_chunk") {
      s.replayConfirmed = true;
      s.replayUntil = Math.min(s.loadedAt + 10, Math.max(s.replayUntil, tMono + 0.35));
      if (s.tail.length) { s.tail = []; s.tailOpen = false; s.dirty = true; }
      return;
    }
    if (kind === "available_commands_update" || kind === "session_info_update") {
      if (tMono < s.loadedAt + 5 && (!s.tail.length || tMono < s.replayUntil)) {
        s.replayUntil = Math.min(s.loadedAt + 5, Math.max(s.replayUntil, tMono + 0.35));
        if (s.tail.length) { s.tail = []; s.tailOpen = false; s.dirty = true; }
      }
      return;
    }
    if (s.replayUntil && tMono < s.replayUntil) {
      if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(kind)) {
        if (s.replayConfirmed) s.replayUntil = Math.min(s.loadedAt + 5, Math.max(s.replayUntil, tMono + 0.2));
        return;
      }
    }
  } else if (!retryHandled && ["user_message_chunk", "available_commands_update", "session_info_update"].includes(kind)) {
    return;
  }

  if (!retryHandled) {
    const text = kind === "agent_message_chunk" || kind === "agent_thought_chunk" ? textOf(update.content) : "";
    if (s.stream) {
      const t = store.now();
      s.stream.updates++;
      if (s.stream.first === null) s.stream.first = t;
      if (kind === "agent_message_chunk" && s.stream.text === null) s.stream.text = t;
      s.stream.gap = Math.max(s.stream.gap, t - (s.stream.last ?? s.stream.start));
      s.stream.last = t;
      recordStreamUpdate(s.stream, kind, update, t, text);
    }
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      if (text) {
        (s as any)._retryCount = 0;
        if (store.clearNotice(s.id)) { emitNoticeSid = s.id; emitNoticeSnap = { turn_id: "", entries: [] }; }
        s.chunk(kind === "agent_message_chunk" ? "agent" : "thought", text);
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      (s as any)._retryCount = 0;
      if (store.clearNotice(s.id)) { emitNoticeSid = s.id; emitNoticeSnap = { turn_id: "", entries: [] }; }
      if (s.tailOpen || s.tail.length) s.dirty = true;
      s.tailOpen = false;
      const maxStep = s.steps.size ? Math.max(...s.steps.keys()) : -1;
      s.waveStepBase = Math.max(s.waveStepBase, maxStep);
      if (s instanceof CodexSession && s.noteSubagentUpdate(update)) s.dirty = true;
    } else if (kind === "current_model_update" && update.modelId) {
      s.model = update.modelId;
      s.dirty = true;
    } else if (kind === "config_option_update" && s.source === "claude") {
      const model = claudeModelAfter(s.model || "", update.configOptions);
      if (model && model !== s.model) {
        s.model = model;
        s.dirty = true;
        store.rememberClaudeModel(s, model);
      }
    } else if (kind === "config_option_update" && s.source === "codex") {
      const model = codexModelAfter(s.model || "", update.configOptions);
      if (model && model !== s.model) {
        s.model = model;
        s.dirty = true;
        store.rememberCodexModel(s, model);
      }
    }
  }
  if (emitNoticeSid) store.events.emit("live_summary", { session: emitNoticeSid, live_summary: emitNoticeSnap });
}

export async function onAcpRequest(store: Store, method: string, params: Record<string, any>): Promise<unknown> {
  if (method === "elicitation/create") return elicit(store, params);
  if (method !== "session/request_permission") throw new Error(`unsupported: ${method}`);
  const options = Array.isArray(params.options) ? params.options : [];
  const allow = options.filter((o: any) => String(o?.kind || "").startsWith("allow"));
  if (allow.length) {
    const pick = allow.find((o: any) => o.kind === "allow_always") ?? allow[0];
    return { outcome: { outcome: "selected", optionId: pick.optionId } };
  }
  const call = params.toolCall ?? {};
  const title = call.title || textOf(call.content || []) || "Response needed";
  const opts = options.map((o: any) => ({ id: o.optionId, name: o.name }));
  const ans = await askQuestion(store, params.sessionId, { title, options: opts });
  if (!ans || !ans.option) return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: ans.option } };
}

async function elicit(store: Store, params: Record<string, any>): Promise<Record<string, unknown>> {
  const questions = formQuestions(params.requestedSchema ?? {});
  let title = String(params.message || "");
  if (questions.length === 1 && title && (String(questions[0].key).startsWith("question_") || questions[0].title === questions[0].key)) {
    questions[0].title = title;
  } else if (questions.length === 1 && questions[0].title) {
    title = String(questions[0].title);
  }
  const ans = await askQuestion(store, params.sessionId, {
    title: title || "Response needed",
    options: [],
    questions,
    tool_call: params.toolCallId,
  });
  if (ans === null) return { action: "cancel" };
  if (ans.decline) return { action: "decline" };
  const keys = new Set<string>();
  for (const q of questions) {
    if (q.key) keys.add(String(q.key));
    if (q.other) keys.add(String(q.other));
  }
  const content: Record<string, unknown> = {};
  for (const [k, v] of Object.entries((ans.answers as Record<string, unknown>) ?? {})) {
    if (keys.has(k) && v !== "" && v !== null && v !== undefined && !(Array.isArray(v) && !v.length)) content[k] = v;
  }
  return { action: "accept", content };
}

export async function askQuestion(store: Store, sid: string, question: Item): Promise<Record<string, unknown> | null> {
  const rid = randomUUID().replace(/-/g, "").slice(0, 12);
  question.id = rid;
  const s = store.get(sid, "cli");
  return new Promise<Record<string, unknown> | null>((resolve) => {
    store.requests.set(rid, { resolve, session: sid });
    s.question = question;
    s.dirty = true;
    const dispatch = store.notifications.prepareQuestionNotify(s, question, rid);
    if (dispatch) store.notifications.dispatchApns([dispatch]);
    store.telemetry.record("question", { session: sid, questions: (question.questions?.length ?? 0) || 1 });
    store.wake();
  }).finally(() => {
    store.requests.delete(rid);
    if (s.question === question) s.question = null;
    s.dirty = true;
    store.wake();
  });
}

export function answerQuestion(store: Store, rid: string, body: Record<string, unknown>): void {
  const slot = store.requests.get(rid);
  if (!slot) throw new NotFoundError(rid);
  const deviceId = typeof body.device_id === "string" ? body.device_id : null;
  let payload: Record<string, unknown> = body && typeof body === "object" ? body : { decline: true };
  if ("option" in payload && !("answers" in payload) && !payload.decline) payload = { option: payload.option };
  store.requests.delete(rid);
  slot.resolve(payload);
  const target = store.sessions.get(slot.session);
  if (target) store.notifications.markRead(target, deviceId, true);
}

export function dropQuestion(store: Store, s: Session, answer: Record<string, unknown> | null = null): boolean {
  const q = s.question;
  const rid = q?.id;
  if (!rid) return false;
  const slot = store.requests.get(rid);
  if (!slot) return false;
  store.requests.delete(rid);
  if (s.question === q) s.question = null;
  s.dirty = true;
  slot.resolve(answer);
  store.wake();
  return true;
}

export interface NewSessionOpts {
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

export async function newSession(store: Store, opts: NewSessionOpts): Promise<Session> {
  let cwd = expandHome(opts.cwd || HOME);
  if (opts.repo || isWorktreeCwd(cwd)) cwd = await ensureSessionWorktree(cwd, { agent: opts.agent, repo: opts.repo });
  if (normalize(cwd) === normalize(DEFAULT_WORKSPACE)) mkdirSync(cwd, { recursive: true });
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`Directory does not exist: ${cwd}`);
  const realCwd = realpathSync(cwd);
  const engine = opts.engine || "";

  if (engine === "claude" || engine.startsWith("claude-")) {
    const hit = claudeFind(engine);
    if (!hit) throw new AcpError(`Claude Code account ${engine} is not configured on this machine`);
    const aid = hit.slot;
    let want = opts.model || (store.claudeDefault && splitModel(store.claudeDefault)[0] !== "default" ? store.claudeDefault : null);
    if (claudeGateway(hit)) want = gatewayModel(want);
    const acp = store.pools.getClaude(aid);
    const result = (await acp.call(
      "session/new",
      { cwd: realCwd, mcpServers: accountMcpServers(aid), configOptions: claudeConfigOptions(want), _meta: claudeSessionMeta(want) },
      { timeoutMs: 120_000 },
    )) || {};
    const sid = String(result.sessionId);
    store.markBoard(sid, opts.agent);
    if (store.boardExplicitDefault) store.markExplicit(sid, true);
    const t = store.now();
    const entry: Record<string, any> = { cwd: realCwd, created: t };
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
    store.notifications.markUserActivity(s, t);
    const current = applyModelsFromResult(store, s, result, !want);
    if (want && current !== want) {
      try { await setModel(store, s, want); } catch (e) { log("claude set_model failed", e); }
    } else if (s.model) {
      store.rememberClaudeModel(s, s.model);
    }
    if (!opts.agent) void store.onBoard(s, aid);
    if (opts.text || opts.attachments) {
      sendMessage(store, s, { text: opts.text, attachments: opts.attachments, by: opts.by, device: opts.device, messageId: opts.messageId });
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
    const params: Record<string, any> = {
      cwd: realCwd,
      mcpServers: codexMcpServers(null, nonce),
      configOptions: codexConfigOptions(want),
    };
    const codexWiki = hasWiki(HOME) ? residentFiles(HOME, "codex") : null;
    const sp = codexSystemPrompt(codexWiki ?? {}, HOME);
    if (sp) params.systemPrompt = sp;
    const result = (await acp.call("session/new", params, { timeoutMs: 120_000 })) || {};
    const sid = String(result.sessionId);
    if (codexWiki) {
      try { pinSessionResident(STATE, sid, "codex", codexWiki); } catch (e) { log("wiki snapshot pin failed", sid, e); }
    }
    store.codexNonces.set(nonce, sid);
    store.markBoard(sid, opts.agent);
    if (store.boardExplicitDefault) store.markExplicit(sid, true);
    const t = store.now();
    const entry: Record<string, any> = { cwd: realCwd, created: t, nonce };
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
    store.notifications.markUserActivity(s, t);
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
    if (!opts.agent) void store.onBoard(s, aid);
    if (opts.text || opts.attachments) {
      sendMessage(store, s, { text: opts.text, attachments: opts.attachments, by: opts.by, device: opts.device, messageId: opts.messageId });
    }
    return s;
  }

  // Antigravity
  const hit = agyFind(engine || null);
  if (!hit) throw new AcpError(`Antigravity account ${engine} is not configured on this machine`);
  const aid = hit.slot;
  let result: Record<string, any> = {};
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
  store.notifications.markUserActivity(s, t);
  applyModelsFromResult(store, s, result);

  const available = Boolean(result.models?.availableModels?.length);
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
  if (!opts.agent) void store.onBoard(s, aid);
  if (opts.text || opts.attachments) {
    sendMessage(store, s, { text: opts.text, attachments: opts.attachments, by: opts.by, device: opts.device, messageId: opts.messageId });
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

export function sendMessage(store: Store, s: Session, opts: SendOptions): Item | null {
  if (!["cli", "claude", "codex"].includes(s.source)) throw new ReadOnlyError();
  if (s.compacting && (opts.by === "board" || opts.by === "runner")) {
    throw new BusyError("Conversation is auto-compacting context in the background; try again shortly");
  }
  rememberAuthor(s.id, opts.text, opts.by);
  const q = s.question;
  if (q && opts.text && !opts.attachments) {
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

  if (opts.attachments !== undefined && opts.attachments !== null && !Array.isArray(opts.attachments)) {
    throw new Error("attachments must be a list");
  }
  const decoded: Array<{ i: number; name: string; b64: string; data: Buffer; mime: string }> = [];
  for (let i = 0; i < ((opts.attachments as unknown[]) ?? []).length; i++) {
    const a = (opts.attachments as unknown[])[i];
    if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("invalid attachment");
    const rec = a as Record<string, unknown>;
    const name = cleanFilename(rec.name || "file", "file");
    const rawB64 = rec.data === undefined || rec.data === null ? "" : rec.data;
    if (typeof rawB64 !== "string") throw new Error("attachment data must be a base64 string");
    const b64Clean = rawB64.replace(/\s+/g, "");
    if (b64Clean && !/^[A-Za-z0-9+/]*={0,2}$/.test(b64Clean)) throw new Error("invalid base64 attachment data");
    const data = Buffer.from(b64Clean, "base64");
    const mime = String(rec.mime || "").trim() || sniffMime(data);
    decoded.push({ i, name, b64: b64Clean, data, mime });
  }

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
    const stamp = messaging.formatSentAt(store.now(), "Asia/Shanghai", opts.device || "", opts.messageId || "");
    const tailMeta = store.usesExplicitMessaging(s.id) ? `${stamp}\n${messaging.USER_MESSAGE_REMINDER}` : stamp;
    stamped = opts.text ? `${opts.text}\n\n${tailMeta}` : tailMeta;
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
    ((s.lastStep![0] === 15 && DONE.has(s.lastStep![1])) || (s as any).lastStepIsTerminalMessaging());
  const idleOpen = (s.source === "cli" && ours && !s.queue.length && (wasAnswered || wasWaitingSchedule)) || claudeAnswered;
  const activeTurn = ours && !idleOpen;
  const busy = s.source === "cli" ? wasBusy : (s.working || s.turn) && !claudeAnswered;
  const shouldQueue = activeTurn && !native;
  const showQueued = shouldQueue && !steer;

  const seq = store.nextLiveSeq();
  const liveId = `live${seq}`;
  const liveMid = !opts.by ? messaging.normalizePostRef(opts.messageId) : "";
  const item: Item = {
    id: liveId,
    ord: 2_050_000_000 + seq,
    kind: "user",
    text: opts.shown === undefined || opts.shown === null ? stripHiddenBlocks(opts.text) : opts.shown,
    ts: store.now(),
    live: true,
    base: s.userSteps,
    steer,
  };
  if (opts.by) item.by = opts.by;
  if (liveMid) item.message_id = liveMid;
  if (native && activeTurn && busy) {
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

  s.sent.set(liveId, prompt);
  if (!showQueued) {
    s.lastSend = item.ts;
    s.pending = s.pending.filter((p) => p.kind !== "error");
  }
  s.pending.push(item);
  const t = store.now();
  if (!showQueued) s.updated = t;
  store.notifications.markUserActivity(s, t);
  s.dirty = true;
  const pub: Item = { ...item };
  delete pub.base;
  delete pub.steer;

  if (shouldQueue) {
    if (showQueued) { item.queued = true; pub.queued = true; }
    s.queue.push(item);
  } else {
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
  if (s.loaded && ready) {
    try {
      const acp = await store.acpOf(s);
      const res = (await acp.call(
        "_session/steering",
        { sessionId: s.id, prompt, _meta: { steering: { idleBehavior: "promptRequired" } } },
        { timeoutMs: 30_000 },
      )) || {};
      if (res.outcome === "injected") {
        s.sent.delete(item.id);
        delete item.behind;
        item.held = true;
        if (s.source === "claude") item.ord = LIVE_STREAM_ORD + Number(String(item.id).slice(4));
        s.dirty = true;
        store.telemetry.record("steer", { session: s.id, source: s.source, outcome: "injected" });
        store.wake();
        return;
      }
      log(s.source, "_session/steering returned", res.outcome, res.reason, "for", s.id);
      store.telemetry.record("steer", { session: s.id, source: s.source, outcome: String(res.outcome || "fallback") });
    } catch (e) {
      if (e instanceof AcpDetached) return;
      log(s.source, "_session/steering failed, falling back:", s.id, e);
      store.telemetry.record("steer", { session: s.id, source: s.source, outcome: "error" });
    }
  }
  delete item.behind;
  item.turn_start = true;
  if (s.inflight > 0) {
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
  if (!s.queue.length) return [];
  let items: Item[];
  if (s.queue[0].steer) {
    let n = 0;
    while (n < s.queue.length && s.queue[n].steer) n++;
    items = s.queue.splice(0, n);
  } else {
    items = [s.queue.shift()!];
  }
  for (const it of items) delete it.held;
  return items;
}

async function ensureAgyModelBeforePrompt(store: Store, s: Session, acp: EngineProcess): Promise<void> {
  if (s.source !== "cli") return;
  let want = s.pendingModel;
  const missingModel = !s.model;
  if (!want && missingModel && s.loadedHost) want = s.mine.model || store.defaultModel;
  if (!want || (!s.pendingModel && want === s.model)) return;
  try {
    await acp.call("session/set_model", { sessionId: s.id, modelId: want }, { timeoutMs: 60_000 });
  } catch (e) {
    if (e instanceof AcpDetached) throw e;
    s.pendingModel = want;
    log("pre-prompt set_model failed", s.id, want, e);
    if (missingModel) throw e;
    return;
  }
  s.model = want;
  if (s.pendingModel === want) s.pendingModel = null;
  s.dirty = true;
  acp.startedOffline = false;
}

export async function runPromptLoop(
  store: Store,
  s: Session,
  initialItems: Item[],
  delayMs = 0,
  cancelFirst = false,
): Promise<void> {
  let items = initialItems;
  if (delayMs && !cancelFirst) await sleep(delayMs);
  let detached = false;
  let lastError: string | null = null;
  let lastStop: string | null = null;
  let healed400 = false;
  let healedCodex401 = false;

  try {
    while (items.length) {
      while (s.compacting) await sleep(250);
      if (!s.loaded) {
        const acp0 = await store.acpOf(s);
        const kind = acp0.ready.isOpen ? "load" : "agy";
        const tStart = store.now();
        for (const it of items) it.starting = kind;
        s.dirty = true;
        store.wake();
        try {
          await ensureLoaded(store, s);
          const secs = Math.round((store.now() - tStart) * 1000) / 1000;
          s.lastStart = { at: tStart, secs, kind };
          for (const it of items) {
            delete it.starting;
            it.startSecs = secs;
            it.startKind = kind;
          }
          s.dirty = true;
          store.telemetry.record("load", { session: s.id, start: kind, ms: Math.round((store.now() - tStart) * 1000) });
        } catch (e) {
          if (e instanceof AcpDetached) { detached = true; return; }
          const error = String(e instanceof Error ? e.message : e) || "Failed to load conversation";
          const allItems = [...items, ...s.queue];
          s.queue = [];
          for (const it of allItems) { delete it.queued; s.sent.delete(it.id); }
          const seq = store.nextLiveSeq();
          s.pending.push({ id: `live${seq}`, ord: 2_100_000_000 + seq, kind: "error", text: error, ts: store.now(), live: true, base: s.userSteps, planner_base: s.plannerDone });
          if (!s.inflight) {
            if (s.turn) s.turnDroppedAt = performance.now() / 1000;
            s.turn = false;
            s.tailOpen = false;
          }
          s.dirty = true;
          s.flush();
          items = [];
          return;
        }
      }

      if (cancelFirst) {
        cancelFirst = false;
        store.telemetry.record("cancel", { session: s.id, reason: "steer" });
        try {
          const acp = await store.acpOf(s);
          await acp.notify("session/cancel", { sessionId: s.id });
        } catch (e) {
          if (e instanceof AcpDetached) { detached = true; return; }
          log("cancel failed", s.id, e);
        }
        if (delayMs) await sleep(delayMs);
      }

      const stopped = items.filter((it) => (it.ts ?? 0) <= s.stoppedAt);
      for (const it of stopped) {
        s.sent.delete(it.id);
        s.pending = s.pending.filter((p) => p !== it);
      }
      items = items.filter((it) => !stopped.includes(it));
      const prompt: Item[] = [];
      if (items.length) s.pending = s.pending.filter((p) => p.kind !== "error");
      const base = s.userSteps;
      const preStepMax = s.steps.size ? Math.max(...s.steps.keys()) : -1;
      s.waveStepBase = preStepMax;
      for (const item of items) {
        delete item.queued;
        item.base = s.userSteps;
        item.ts = store.now();
        s.lastSend = item.ts;
        const blocks = s.sent.get(item.id);
        s.sent.delete(item.id);
        if (Array.isArray(blocks)) prompt.push(...blocks);
      }
      s.tailOpen = false;
      s.dirty = true;
      items = [];

      let error: string | null = null;
      let stop: string | null = null;
      let st = newStreamState(store.now());
      const t0 = store.now();
      const isCompactCmd = prompt.some((b) => b.type === "text" && String(b.text || "").trimStart().startsWith("/compact"));

      if (prompt.length) {
        s.inflight++;
        if (!s.stream || s.inflight === 1) s.stream = newStreamState(t0);
        let overlapping = 0;
        try {
          let acp = await store.acpOf(s);
          let result: Record<string, any>;
          try {
            await ensureAgyModelBeforePrompt(store, s, acp);
            result = (await acp.call("session/prompt", { sessionId: s.id, prompt }, { timeoutMs: 0 })) || {};
          } catch (e) {
            if (!(e instanceof AcpError)) throw e;
            const msg = e.message;
            const hadUpdates = Boolean(s.stream?.updates);
            if (hadUpdates || (!msg.startsWith("Resource not found") && !msg.startsWith("Session not found"))) throw e;
            log("conversation not held by its process, loading it again", s.source, s.id, "error", msg.slice(0, 120));
            store.telemetry.record("acp_session_reload", { session: s.id, source: s.source, error: msg.slice(0, 200) });
            s.loaded = false;
            delete acp.adopted[s.id];
            await ensureLoaded(store, s);
            acp = await store.acpOf(s);
            await ensureAgyModelBeforePrompt(store, s, acp);
            result = (await acp.call("session/prompt", { sessionId: s.id, prompt }, { timeoutMs: 0 })) || {};
          }
          stop = result.stopReason ?? null;
          if (stop !== null && stop !== "end_turn" && stop !== "cancelled") error = stop;
        } catch (e) {
          if (e instanceof AcpDetached) {
            detached = true;
          } else if (e instanceof AcpError) {
            if (e.message === "agy restarted" && s.stoppedAt >= t0 - 1) stop = "cancelled";
            else error = e.message;
          } else {
            log("prompt unexpected error", s.id, e);
            error = String(e instanceof Error ? e.message : e) || "Failed to send message";
          }
        } finally {
          s.inflight = Math.max(0, s.inflight - 1);
          st = s.stream ?? st;
          overlapping = s.inflight;
          if (!s.inflight) s.stream = null;
        }
        if (detached) return;
        const end = store.now();
        lastError = error;
        lastStop = stop;
        store.telemetry.record("prompt", {
          session: s.id,
          ms: (end - t0) * 1000,
          stop,
          error,
          first_update_ms: st.first && st.first >= t0 ? Math.round((st.first - t0) * 1000) : null,
          first_text_ms: st.text && st.text >= t0 ? Math.round((st.text - t0) * 1000) : null,
          max_gap_ms: Math.round(Math.max(st.gap, end - (st.last ?? st.start ?? end)) * 1000),
          updates: st.updates,
          overlapping,
        });
      }

      if (error || (prompt.length && (stop === null || stop === "end_turn") && (s.source === "cli" || s.source === "codex" || st.updates))) {
        try { s.readDb(); } catch { /* ignore */ }
      }

      const dbErr = prompt.length ? extractTurnDbError(s.steps, s.retriedSteps, preStepMax) : null;
      let effectiveError = error;
      let errorSource: string | null = error ? "rpc" : null;
      const dbPrevProgress = Boolean(dbErr?.prevProgress);
      const dbPrevNonModel = Boolean(dbErr?.prevNonModel);
      if (!effectiveError && (stop === null || stop === "end_turn") && dbErr) {
        effectiveError = dbErr.errText;
        errorSource = "db";
      }
      const cancelled = stop === "cancelled" || s.stoppedAt >= t0 - 1;
      const canHeal = Boolean(prompt.length) && !shuttingDown() && !isCompactCmd && !s.compacting && !s.inflight && !s.queue.length;

      let doHeal = false;
      let doCodex401 = false;
      let codexReusePrompt = false;
      let healMeta: Record<string, unknown> | null = null;
      let healText = MIDSTREAM_400_HEAL_TEXT;

      if (canHeal && effectiveError) {
        if (
          s.source === "codex" &&
          !healedCodex401 &&
          !cancelled &&
          isCodexAuthError(effectiveError) &&
          !dbPrevProgress &&
          !st.waveThoughtChars &&
          !st.waveTextChars &&
          !st.waveToolStarted
        ) {
          doCodex401 = true;
          codexReusePrompt = s.userSteps <= base;
        } else {
          const [shouldHeal, healReason] = classifyMidstream400(effectiveError, st, {
            prevProgress: dbPrevProgress,
            prevNonModel: dbPrevNonModel,
            stop,
            cancelled,
            detached,
            alreadyRetried: healed400,
          });
          if (shouldHeal) {
            healed400 = true;
            doHeal = true;
            healText = healReason === "transient_404" ? TRANSIENT_404_HEAL_TEXT : MIDSTREAM_400_HEAL_TEXT;
            healMeta = {
              reason: healReason,
              source: s.source,
              error_source: errorSource,
              thought_chars: st.waveThoughtChars,
              text_chars: st.waveTextChars,
              tool_started: st.waveToolStarted,
              db_prev_progress: dbPrevProgress,
              error: String(effectiveError).slice(0, 200),
            };
            s.tailOpen = false;
            s.dirty = true;
          }
        }
      }

      if (doCodex401) {
        healedCodex401 = true;
        const aid = s.account || "codex";
        const acc = codexAccount(aid);
        const recovered = await recoverGatewayAuth(acc);
        const acp = await store.acpOf(s);
        let restarted = false;
        if (recovered && !acp.stopped) {
          const otherBusy = [...store.sessions.values()].some(
            (o) => o !== s && o.source === "codex" && (o.account || "codex") === aid && (o.inflight > 0 || o.turn),
          );
          if (!otherBusy) {
            for (const o of store.sessions.values()) {
              if (o.source === "codex" && (o.account || "codex") === aid) o.loaded = false;
            }
            log("codex 401 auth recovered, restarting host and retrying turn once", aid, s.id);
            store.telemetry.record("codex_401_heal", { session: s.id, account: aid, recovered });
            acp.ready.reset();
            acp.restart();
            restarted = await acp.ready.wait(30_000);
          }
        }
        if (restarted && !shuttingDown() && s.stoppedAt < t0 - 1 && !s.queue.length && !s.inflight) {
          if (dbErr) s.retriedSteps.add(dbErr.errIdx);
          const seq = store.nextLiveSeq();
          const healId = `live${seq}`;
          const retryText = codexReusePrompt
            ? prompt.filter((b) => b.type === "text").map((b) => String(b.text || "")).join("\n")
            : CODEX_401_HEAL_TEXT;
          if (codexReusePrompt) s.sent.set(healId, [...prompt]);
          else {
            rememberAuthor(s.id, CODEX_401_HEAL_TEXT, "runner");
            s.sent.set(healId, [{ type: "text", text: CODEX_401_HEAL_TEXT }]);
          }
          items = [{ id: healId, ord: 2_050_000_000 + seq, kind: "user", text: retryText, ts: store.now(), live: true, base: s.userSteps, by: "runner", auto_heal: true }];
          lastError = null;
          s.tailOpen = false;
          s.dirty = true;
          continue;
        }
      }

      if (!doHeal) {
        if (effectiveError) {
          lastError = effectiveError;
          if (healed400) {
            store.telemetry.record("midstream_400_heal_failed", { session: s.id, source: s.source, error_source: errorSource, error: String(effectiveError).slice(0, 200) });
            log("midstream 400 auto-heal retry still failed", s.id, String(effectiveError).slice(0, 200));
          }
        }
        if (error && !(dbErr && dbErr.errText === error)) {
          const seq = store.nextLiveSeq();
          s.pending.push({ id: `live${seq}`, ord: 2_100_000_000 + seq, kind: "error", text: error, ts: store.now(), live: true, base: Math.max(base + 1, s.userSteps), planner_base: s.plannerDone });
        } else if (prompt.length && !effectiveError) {
          s.pending = s.pending.filter((p) => p.kind !== "error" || (p.ts ?? 0) > t0);
        }
        if (!s.inflight) {
          items = popQueue(s);
          if (items.length) { healed400 = false; healedCodex401 = false; }
          else {
            if (s.turn) s.turnDroppedAt = performance.now() / 1000;
            s.turn = false;
            s.tailOpen = false;
          }
        }
        s.dirty = true;
      } else {
        store.telemetry.record("midstream_400_heal", { session: s.id, ...(healMeta ?? {}) });
        log("midstream error detected, auto-retrying once", s.id, healMeta);
        rememberAuthor(s.id, healText, "runner");
        if (MIDSTREAM_400_RETRY_DELAY_MS > 0) await sleep(MIDSTREAM_400_RETRY_DELAY_MS);
        if (shuttingDown()) { detached = true; return; }
        if (s.stoppedAt >= t0 - 1) {
          lastStop = "cancelled";
          if (!s.inflight) {
            if (s.turn) s.turnDroppedAt = performance.now() / 1000;
            s.turn = false;
            s.tailOpen = false;
          }
          s.dirty = true;
        } else if (s.queue.length && !s.inflight) {
          items = popQueue(s);
          healed400 = false;
          s.dirty = true;
        } else if (!s.inflight) {
          const seq = store.nextLiveSeq();
          const healId = `live${seq}`;
          s.sent.set(healId, [{ type: "text", text: healText }]);
          items = [{ id: healId, ord: 2_050_000_000 + seq, kind: "user", text: healText, ts: store.now(), live: true, base: s.userSteps, by: "runner", auto_heal: true }];
          s.dirty = true;
        }
      }
    }
  } finally {
    if (!detached) promptDone(store, s, items, lastError, lastStop);
  }
}

function promptDone(store: Store, s: Session, items: Item[], lastError: string | null, lastStop: string | null): void {
  let turnFinishedIdle = false;
  for (const it of items) { delete it.queued; s.sent.delete(it.id); }
  if (!s.inflight) {
    if (s.queue.length) {
      const nextItems = popQueue(s);
      if (nextItems.length) {
        const t = store.now();
        s.updated = t;
        s.lastSend = t;
        for (const it of nextItems) { delete it.queued; it.base = s.userSteps; it.ts = t; }
        void runPromptLoop(store, s, nextItems);
      }
    } else {
      if (s.turn) s.turnDroppedAt = performance.now() / 1000;
      s.turn = false;
      turnFinishedIdle = true;
    }
    s.dirty = true;
  }
  (s as any)._retryCount = 0;
  if (store.clearNotice(s.id)) {
    store.events.emit("live_summary", { session: s.id, live_summary: { turn_id: "", entries: [] } });
  }
  store.wake();
  if (turnFinishedIdle && s.source === "cli" && store.pools.agyPinned.has(s.id)) store.pools.drainAgy();
  if (turnFinishedIdle && s.source === "cli" && !lastError && lastStop !== "cancelled") {
    scheduleAutoCompact(store, s);
  }
}

function scheduleAutoCompact(store: Store, s: Session): void {
  if (s.source !== "cli" || s.compacting || s.compactScheduled) return;
  const nowMono = performance.now() / 1000;
  if (nowMono < s.compactCooldownUntil) return;
  if (s.userSteps <= s.compactLastUserSteps && s.plannerDone <= s.compactLastPlannerDone) return;
  s.compactScheduled = true;
  void runAutoCompact(store, s, DEFAULT_COMPACT_AT);
}

async function runAutoCompact(store: Store, s: Session, threshold = DEFAULT_COMPACT_AT): Promise<boolean> {
  let scheduledCleared = false;
  let compactingSet = false;
  try {
    await sleep(AUTO_COMPACT_SETTLE_MS);
    s.compactScheduled = false;
    scheduledCleared = true;
    const nowMono = performance.now() / 1000;
    if (s.source !== "cli" || s.compacting || s.loading || store.inTurn(s) || s.working || s.busy || s.question || !s.loaded) return false;
    if (nowMono < s.compactCooldownUntil) return false;
    if (s.userSteps <= s.compactLastUserSteps && s.plannerDone <= s.compactLastPlannerDone) return false;

    const [used, window] = agyContextUsage(s.dbPath);
    const effective = capCompactThreshold(threshold, window);
    if (used < effective) return false;

    s.compacting = true;
    compactingSet = true;
    const preMaxStep = s.steps.size ? Math.max(...s.steps.keys()) : 0;
    let preCleared = 0;
    for (const step of s.steps.values()) if (step.status === STEP_STATUS_CLEARED) preCleared++;
    log("auto-compact triggered for", s.id, `used=${used} threshold=${effective}`);

    let failed = false;
    try {
      const acp = await store.acpOf(s);
      await acp.call("session/prompt", { sessionId: s.id, prompt: [{ type: "text", text: "/compact" }] }, { timeoutMs: AUTO_COMPACT_TIMEOUT_MS });
    } catch (e) {
      if (e instanceof AcpDetached) return false;
      failed = true;
      log("auto-compact failed for", s.id, e);
    }

    s.readDb();
    const newSteps = [...s.steps.keys()].filter((idx) => idx > preMaxStep);
    const checkpoints = newSteps.filter((idx) => {
      const st = s.steps.get(idx)!;
      return st.kind === STEP_TYPE_CHECKPOINT && (st.status === STEP_STATUS_DONE || st.status === STEP_STATUS_CLEARED);
    });
    let postCleared = 0;
    for (const step of s.steps.values()) if (step.status === STEP_STATUS_CLEARED) postCleared++;
    const dbCompacted = checkpoints.length > 0 || postCleared > preCleared;
    const [postUsed] = !failed && !dbCompacted ? agyContextUsage(s.dbPath) : [0, 0];
    const ineffective = !failed && !dbCompacted && !(postUsed > 0 && postUsed < Math.trunc(used * 0.9));
    const cooldown = failed || ineffective ? AUTO_COMPACT_FAIL_COOLDOWN_SEC : AUTO_COMPACT_COOLDOWN_SEC;

    if (newSteps.length) {
      for (const idx of newSteps) s.compactSteps.add(idx);
      const st = store.notifications.sessionState(s.id, s.updated);
      st.notified_step = Math.max(st.notified_step, Math.max(...newSteps));
      store.notifications.save();
    }
    const doneMono = performance.now() / 1000;
    s.compactLastAt = doneMono;
    s.compactCooldownUntil = doneMono + cooldown;
    s.compactLastUserSteps = s.userSteps;
    s.compactLastPlannerDone = s.plannerDone;
    s.tail = [];
    s.tailOpen = false;
    s.dirty = true;
    return !failed;
  } finally {
    if (!scheduledCleared) s.compactScheduled = false;
    if (compactingSet) {
      s.compacting = false;
      if (s.queue.length) store.wake();
    }
  }
}

export function drainIdleQueues(store: Store): void {
  for (const s of store.sessions.values()) {
    if (!s.queue.length || s.question) continue;
    if (s.source === "claude" || s.source === "codex") {
      if (s.inflight || (!s.turn && s.busy)) continue;
    } else {
      if (s.busy) continue;
      if (s.waiting && s.lastStep?.[2] === "schedule" && store.now() - s.updated < ANSWERED_AFTER) continue;
    }
    const nextItems = popQueue(s);
    if (!nextItems.length) continue;
    const t = store.now();
    s.updated = t;
    s.lastSend = t;
    s.turn = true;
    for (const it of nextItems) { delete it.queued; it.base = s.userSteps; it.ts = t; }
    s.dirty = true;
    void runPromptLoop(store, s, nextItems);
  }
}

export async function cancelSession(store: Store, s: Session): Promise<void> {
  if (!["cli", "claude", "codex"].includes(s.source)) throw new ReadOnlyError();
  s.stoppedAt = store.now();
  for (const q of s.queue) {
    s.pending = s.pending.filter((p) => p !== q);
    s.sent.delete(q.id);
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
      throw new Error(`${s.id} cannot switch to ${engine}: changing engines requires a new conversation`);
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
