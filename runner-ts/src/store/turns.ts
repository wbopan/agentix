// Turn execution, session loading, ACP notifications/requests, steering, queuing, auto-compact, and midstream healing.
// Port of runner/runner.py Store turn-driving methods.

import { requiresReview } from "../policies";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { type EngineProcess } from "../acp/engine";
import { agyPoolKey, fileMtimeSec, STALE_HOST_WAIT_MS } from "../acp/pool";
import { AcpDetached, AcpError } from "../acp/rpc";
import { agyMcpServers } from "../engines/agy";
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
  gatewayModel,
  gatewayModels,
} from "../engines/claude";
import {
  CODEX_EFFORTS,
  CODEX_SHARED,
  codexAccount,
  codexConfigOptions,
  codexMcpServers,
  codexModelAfter,
  codexModels,
  codexSystemPrompt,
  isCodexAuthError,
  recoverGatewayAuth,
} from "../engines/codex";
import { CodexSession } from "../engines/codex-session";
import { splitModel } from "../engines/common";
import { shuttingDown } from "../env/lifecycle";
import { log, sleep } from "../env/log";
import { DEFAULT_WORKSPACE, HOME, STATE } from "../env/paths";
import { hasWiki, loadSessionResident } from "../home/wiki";
import { ensureSessionWorktree, isWorktreeCwd } from "../home/worktrees";
import { rememberAuthor } from "../transcript/board";
import { type Session } from "../transcript/session";
import {
  classifyMidstream400,
  CODEX_401_HEAL_TEXT,
  DONE,
  extractTurnDbError,
  formQuestions,
  MIDSTREAM_400_HEAL_TEXT,
  MIDSTREAM_400_RETRY_DELAY_MS,
  newStreamState,
  recordStreamUpdate,
  STEP_STATUS_CLEARED,
  STEP_STATUS_DONE,
  STEP_TYPE_CHECKPOINT,
  textOf,
  TRANSIENT_404_HEAL_TEXT,
  type Item,
} from "../transcript/shape";
import { scheduleAutoCompact } from "./auto-compact";
import { reconcileLegacyAdoptedPrompt } from "./agy-recovery";
import { checkBoardCwd } from "./catalog";
import { BusyError, NotFoundError, ReadOnlyError } from "./errors";
import { type Store } from "./index";
import {
  cancelSession,
  drainIdleQueues,
  immediateAgyMessage,
  newSession,
  popQueue,
  sendMessage,
  setModel,
  type NewSessionOpts,
  type SendOptions,
} from "./turns-send";

export { cancelSession, drainIdleQueues, newSession, popQueue, sendMessage, setModel, type NewSessionOpts, type SendOptions };

const CODEX_RETRY_CATEGORIES = new Set(["rate_limited", "provider_error", "transport_lost", "server_overloaded"]);

function codexRetryNotice(update: Record<string, unknown>, attempt = 1): string | null {
  const meta = update._meta;
  if (!meta || typeof meta !== "object") return null;
  const metaObj = meta as Record<string, unknown>;
  const cm = (metaObj.codex && typeof metaObj.codex === "object" ? metaObj.codex : {}) as Record<string, unknown>;
  const jm = (metaObj.jetbrains && typeof metaObj.jetbrains === "object" ? metaObj.jetbrains : {}) as Record<string, unknown>;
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

export function applyModelsFromResult(store: Store, s: Session, result: Record<string, unknown>, updateModel = true): string | null {
  const acc = s.source === "claude" ? claudeAccount(s.account, { state: store.stateDir }) : null;
  if (acc && claudeGateway(acc)) {
    s.models = gatewayModels(acc);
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
        store.claudeDefault ||= current;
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
  const models = (result.models && typeof result.models === "object" ? result.models : {}) as {
    availableModels?: Array<{ modelId?: string; name?: string }>;
    currentModelId?: string;
  };
  if (Array.isArray(models.availableModels) && models.availableModels.length) {
    if (s.loadedHost && s.loadedHost.startedOffline) s.loadedHost.startedOffline = false;
    s.models = models.availableModels.map((m) => ({ id: m.modelId, name: m.name }));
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

export async function applyClaudeModel(store: Store, s: Session, model: string): Promise<void> {
  const [name, effort] = splitModel(model);
  const a = store.pools.getClaude(s.account);
  await a.call("session/set_config_option", { sessionId: s.id, configId: "model", value: name }, { timeoutMs: 60_000 });
  if (effort && !CLAUDE_NO_EFFORT.test(name)) {
    await a.call("session/set_config_option", { sessionId: s.id, configId: "effort", value: effort }, { timeoutMs: 60_000 });
  }
}

export async function applyCodexModel(store: Store, s: Session, model: string): Promise<void> {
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
      checkBoardCwd(store, s);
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
        const migrated = checkBoardCwd(store, s);
        let loadCwd = migrated || healedCwd || rawLoadCwd;
        if (!migrated && !existsSync(loadCwd)) {
          mkdirSync(DEFAULT_WORKSPACE, { recursive: true });
          loadCwd = DEFAULT_WORKSPACE;
        }
        const params: Record<string, unknown> = { sessionId: s.id, cwd: loadCwd, mcpServers: mcp };
        const method = s.source === "claude" || s.source === "codex" ? "session/resume" : "session/load";
        if (s.source === "claude") {
          params.configOptions = claudeConfigOptions(want);
          params._meta = claudeSessionMeta(want || s.effectiveModel, s.bridge.claudeGatewayWindow?.(s.account));
        } else if (s.source === "codex") {
          params.configOptions = codexConfigOptions(want);
          const codexWiki = loadSessionResident(HOME, "codex", s.id, STATE);
          const sp = codexSystemPrompt(codexWiki, HOME);
          if (sp) params.systemPrompt = sp;
        } else {
          const prevHost = store.agy[s.id]?.last_host;
          if (prevHost && acp.hostPid && prevHost !== acp.hostPid) store.markAgyHostStale(s.id, prevHost);
        }
        result = ((await acp.call(method, params, { timeoutMs: 180_000 })) || {}) as Record<string, unknown>;
        if (s.source === "codex" && result.skippedMcpServers) {
          log("codex session/resume skippedMcpServers", s.id, result.skippedMcpServers);
        }
      }
      const resObj = (result ?? {}) as Record<string, unknown>;
      const current = applyModelsFromResult(store, s, resObj, s.source !== "claude" && s.source !== "codex" ? true : !want);
      const resModels = resObj.models && typeof resObj.models === "object" ? (resObj.models as { availableModels?: unknown[] }) : null;
      if (s.source === "cli" && Array.isArray(resModels?.availableModels) && resModels.availableModels.length) acp.startedOffline = false;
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

export function onAcpNotify(store: Store, method: string, params: Record<string, unknown>): void {
  if (method !== "session/update") return;
  const update = (params.update && typeof params.update === "object" ? params.update : {}) as Record<string, unknown>;
  const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  const sid = typeof params.sessionId === "string" ? params.sessionId : "";
  const s = store.sessions.get(sid);
  if (!s || s.loading || s.compacting) return;
  if (s.source === "cli") s.lastAgyUpdate = store.now();

  let retryHandled = false;
  if (s.source === "codex" && kind === "session_info_update") {
    const nextAttempt = s.retryCount + 1;
    const msg = codexRetryNotice(update, nextAttempt);
    if (msg) {
      s.retryCount = nextAttempt;
      store.setNotice(s.id, msg);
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
      if (s instanceof CodexSession && ["plan", "plan_update", "plan_removed"].includes(kind)) s.notePlan(update);
    }
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      if (text) {
        s.retryCount = 0;
        store.clearNotice(s.id);
        s.chunk(kind === "agent_message_chunk" ? "agent" : "thought", text);
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      s.retryCount = 0;
      store.clearNotice(s.id);
      if (s.tailOpen || s.tail.length) s.dirty = true;
      s.tailOpen = false;
      const maxStep = s.steps.size ? Math.max(...s.steps.keys()) : -1;
      s.waveStepBase = Math.max(s.waveStepBase, maxStep);
      if (s instanceof CodexSession && s.noteSubagentUpdate(update)) s.dirty = true;
    } else if (kind === "current_model_update" && typeof update.modelId === "string" && update.modelId) {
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
}

export async function onAcpRequest(store: Store, method: string, params: Record<string, unknown>, engine?: string): Promise<unknown> {
  if (method === "elicitation/create") return elicit(store, params);
  if (method !== "session/request_permission") throw new Error(`unsupported: ${method}`);
  const options = (Array.isArray(params.options) ? params.options : []).filter((o): o is { kind?: string; optionId?: string; name?: string } => Boolean(o && typeof o === "object"));
  const allow = options.filter((o) => String(o.kind || "").startsWith("allow"));
  if (allow.length && !requiresReview(engine ?? store.sessions.get(String(params.sessionId || ""))?.source)) {
    const pick = allow.find((o) => o.kind === "allow_always") ?? allow[0];
    return { outcome: { outcome: "selected", optionId: pick.optionId } };
  }
  const call = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as { title?: string; content?: unknown };
  const title = call.title || textOf(call.content || []) || "Response needed";
  const opts = options.map((o) => ({ id: o.optionId, name: o.name }));
  const ans = await askQuestion(store, String(params.sessionId || ""), { title, options: opts });
  if (!ans || !ans.option) return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: ans.option } };
}

async function elicit(store: Store, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const questions = formQuestions(params.requestedSchema ?? {});
  let title = String(params.message || "");
  if (questions.length === 1 && title && (String(questions[0].key).startsWith("question_") || questions[0].title === questions[0].key)) {
    questions[0].title = title;
  } else if (questions.length === 1 && questions[0].title) {
    title = String(questions[0].title);
  }
  const ans = await askQuestion(store, String(params.sessionId || ""), {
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
        try {
          const acp0 = await store.acpOf(s);
          const kind = acp0.ready.isOpen ? "load" : "agy";
          const tStart = store.now();
          for (const it of items) it.starting = kind;
          s.dirty = true;
          store.wake();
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

      // Loading can reconnect to a host with a turn already in progress.
      // Keep the prompt blocks until prompt_done wakes the queue pump.
      if (store.hasAdoptedPrompt(s)) reconcileLegacyAdoptedPrompt(store, s, false);
      if (store.hasAdoptedPrompt(s) && !immediateAgyMessage(s, items[0])) {
        for (const item of items) {
          if (!item.steer) item.queued = true;
        }
        s.queue.unshift(...items);
        if (!s.inflight) s.turn = false;
        s.dirty = true;
        store.wake();
        detached = true;
        return;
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
        if (Array.isArray(blocks)) prompt.push(...blocks);
      }
      s.tailOpen = false;
      s.dirty = true;
      const sending = items;
      const originalBlocks = sending.map(it => s.sent.get(it.id));
      items = [];
      const dispatch = async (acp: EngineProcess) => {
        // Hosts retain only the most recent receipt per session. Never overwrite
        // it while an earlier socket write still needs recovery evidence.
        while (s.promptReceipt) {
          await s.promptReceipt;
          if (sending.some(it => (it.ts ?? 0) <= s.stoppedAt)) return { stopReason: "cancelled" };
        }
        if (shuttingDown()) throw new AcpDetached("detaching");
        if (s.source === "cli" && (s.inflight > 1 || store.hasAdoptedPrompt(s))) {
          // Two immediate prompts can be accepted before SQLite records either.
          // Reserve one user step per RPC, including across a runner handoff
          // and after s.pending prunes an earlier uncommitted local prompt.
          let next = Math.max(s.userSteps, acp.legacyPromptChecks.get(s.id)?.minUserSteps ?? 0);
          for (const p of s.pending) {
            if (p.kind === "user" && !s.sent.has(p.id) && !s.queue.includes(p) && !s.pendingCommitted(p)) {
              next = Math.max(next, (p.base ?? -1) + 1);
            }
          }
          for (const item of sending) item.base = next;
        }
        const id = acp.hello?.prompt_receipts ? randomUUID() : "";
        const delivery = { id, host: acp.hostPid };
        for (const it of sending) s.deliveries.set(it.id, delivery);
        // A restart between the socket write and the receipt must see the same delivery ID.
        if (!store.savePending()) throw new AcpError("Could not save prompt delivery");
        let resolve!: () => void;
        const receipt = new Promise<void>(done => { resolve = done; });
        s.promptReceipt = receipt;
        const release = () => {
          if (s.promptReceipt === receipt) s.promptReceipt = null;
          resolve();
        };
        const accepted = () => {
          for (const it of sending) s.sent.delete(it.id);
          if (s.source === "cli" && !acp.hello?.inherited_prompt_done && s.id in acp.activePrompts) {
            const minUserSteps = Math.max(base + 1, ...sending.map(it => (it.base ?? base) + 1));
            acp.recordLegacyPromptUserSteps(s.id, store.now(), minUserSteps);
          }
          release();
          store.wake();
        };
        return acp.call<{ stopReason?: string }>("session/prompt", { sessionId: s.id, prompt }, {
          timeoutMs: 0, delivery: { id, accepted },
        }).finally(release);
      };

      let error: string | null = null;
      let stop: string | null = null;
      let st = newStreamState(store.now());
      const t0 = store.now();
      const isCompactCmd = prompt.some((b) => b.type === "text" && String(b.text || "").trimStart().startsWith("/compact"));

      if (!prompt.length) for (const it of sending) s.sent.delete(it.id);
      if (prompt.length) {
        s.inflight++;
        if (!s.stream || s.inflight === 1) s.stream = newStreamState(t0);
        let overlapping = 0;
        try {
          let acp = await store.acpOf(s);
          let result: { stopReason?: string };
          try {
            await ensureAgyModelBeforePrompt(store, s, acp);
            result = (await dispatch(acp)) || {};
          } catch (e) {
            if (!(e instanceof AcpError)) throw e;
            const msg = e.message;
            const hadUpdates = Boolean(s.stream?.updates);
            if (hadUpdates || (!msg.startsWith("Resource not found") && !msg.startsWith("Session not found"))) throw e;
            log("conversation not held by its process, loading it again", s.source, s.id, "error", msg.slice(0, 120));
            store.telemetry.record("acp_session_reload", { session: s.id, source: s.source, error: msg.slice(0, 200) });
            s.loaded = false;
            delete acp.adopted[s.id];
            // The engine rejected this attempt before starting a turn. Keep the retry replayable during load.
            sending.forEach((it, index) => {
              s.deliveries.delete(it.id);
              const blocks = originalBlocks[index];
              if (blocks) s.sent.set(it.id, blocks);
            });
            await ensureLoaded(store, s);
            acp = await store.acpOf(s);
            await ensureAgyModelBeforePrompt(store, s, acp);
            result = (await dispatch(acp)) || {};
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
          if (!detached) {
            for (const it of sending) {
              s.sent.delete(it.id);
              s.deliveries.delete(it.id);
            }
          }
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
        const authPath = join(acc?.auth.dir || CODEX_SHARED, "auth.json");
        const curAuthMtime = fileMtimeSec(authPath);
        const hostStale = Boolean(curAuthMtime && acp.hello?.codex_auth_mtime && curAuthMtime > acp.hello.codex_auth_mtime);
        let restarted = false;
        if ((recovered || hostStale) && !acp.stopped) {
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
          if (dbErr) {
            s.retriedSteps = new Set([...s.retriedSteps, dbErr.errIdx]);
            s.stepsVer++;
          }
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
        log("midstream error detected, auto-retrying once", s.id, JSON.stringify(healMeta));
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
  s.retryCount = 0;
  store.clearNotice(s.id);
  store.wake();
  if (turnFinishedIdle && s.source === "cli" && store.pools.agyPinned.has(s.id)) store.pools.drainAgy();
  if (turnFinishedIdle && s.source === "cli" && !lastError && lastStop !== "cancelled") {
    scheduleAutoCompact(store, s);
  }
}
