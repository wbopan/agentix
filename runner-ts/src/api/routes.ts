import { runtimeSettings, writeRuntimeSetting } from "../plugins/runtime-settings";
// All /v1 HTTP and SSE routes mounted on the shared Router (used by both the localhost HTTP server and the embedded Hub).
// Port of runner/runner.py Handler (skipping dead /v1/health and /v1/telemetry(/summary) per ARCHITECTURE.md).

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { api as wire, requestLogPath } from "@agentix/protocol";
import { AcpDetached, AcpError } from "../acp/rpc";
import { shuttingDown } from "../env/lifecycle";
import { log, now as nowSec, RECENT, remember } from "../env/log";
import { HOME, STATE, UPLOADS } from "../env/paths";
import { snapshot as processesSnapshot } from "../env/processes";
import {
  defaultInstructionPaths,
  deleteInstructionRule,
  getInstructions,
  RuleNotFoundError,
  writeInstructions,
} from "../home/instructions";
import { wikiApi, WikiConflict, WikiError } from "../home/wiki";
import { iconPath as pluginIconPath, PluginStats, UnknownPlugin } from "../plugins/pluginstats";
import {
  asrDirectConfig,
  getAppPrefs,
  getControl,
  getSettings,
  PluginNotFoundError,
  pluginsEnabled,
  saveReport,
  setPlugin,
  steering,
  VOICE_RECORDING_MAX_BYTES,
  writeAppPrefs,
  writeControl,
  writeSettings,
  type AsrStoreView,
  type SettingsStoreView,
} from "../plugins/settings";
import { WorktreeRegistrationError } from "../home/worktrees";
import { BodyTooLargeError, BusyError, ConflictError, ForbiddenError, NotFoundError, ReadOnlyError, ValidationError } from "../store/errors";
import { type Store } from "../store/index";
import type { EngineMetaEntry } from "../store/persist";
import { sniffMime, validSid, withinDir } from "../transcript/text";
import { AgentUse, dayStart } from "../usage/agentuse";
import { sessionCalls, sessionInfo, turnStats } from "../usage/info";
import { allUsage } from "../usage/probes";
import { serveFile, statNs } from "./files";
import { badRequest, bodyObject, requestBody, bytes, HttpError, intParam, json, notFound, truthy, type ApiRequest, type ApiResponse } from "./http";
import {
  archiveInfo,
  FileNotFoundError,
  guessMime,
  legacyDurableToArtifacts,
  localFile,
  makeThumbnail,
  saveVoiceRecording,
} from "./local-files";
import { Router } from "./router";

export interface RouteDeps {
  store: Store;
  pluginStats: PluginStats;
  agentUse: AgentUse;
  startedAt: number;
  machineName?: string;
  readOnly?: boolean;
}

async function* sseStream(
  store: Store,
  initialSince: number,
  bootParam: string,
  signal: AbortSignal,
): AsyncIterable<Buffer> {
  const events = store.events;
  let since = initialSince;
  if ((bootParam && bootParam !== events.boot) || since > events.seq) since = -1;
  const start = nowSec();
  let sent = 0;
  let ended = "rotated";
  try {
    yield Buffer.from(`retry: 2000\n: ${" ".repeat(2048)}\n\n`, "utf8");
    while (nowSec() - start < 600) {
      if (signal.aborted) {
        ended = "aborted";
        break;
      }
      if (shuttingDown()) {
        ended = "shutdown";
        break;
      }
      const batch = since < 0 ? null : await events.wait(since, 15_000, signal);
      if (signal.aborted) {
        ended = "aborted";
        break;
      }
      if (shuttingDown()) {
        ended = "shutdown";
        break;
      }
      if (batch === null) {
        since = events.seq;
        const resetEv: Record<string, unknown> = { type: "reset", boot: events.boot, seq: since };
        if (store.models) resetEv.models = store.models;
        yield Buffer.from(`data: ${JSON.stringify(resetEv)}\n\n`, "utf8");
      } else if (!batch.length) {
        yield Buffer.from(": ping\n\n", "utf8");
      } else {
        for (const ev of batch) {
          yield Buffer.from(`data: ${JSON.stringify(ev)}\n\n`, "utf8");
        }
        // wait() snapshots the batch before this continuation runs. A newer
        // event (including the boot reset) may already be at the head.
        since = batch[batch.length - 1].seq;
        sent += batch.length;
      }
    }
  } catch (e: unknown) {
    ended = e instanceof Error ? e.name : "Error";
  } finally {
    store.telemetry.record("sse_end", { ms: (nowSec() - start) * 1000, ended, events: sent });
  }
}

export function buildRouter(deps: RouteDeps): Router {
  const { store, pluginStats, agentUse, startedAt } = deps;
  const router = new Router();

  const settingsView: SettingsStoreView = {
    get models() { return store.models as Array<{ id: string; name?: string }> | undefined; },
    get defaultModel() { return store.defaultModel ?? undefined; },
    setDefaultModel: (model: string) => {
      store.defaultModel = model;
      store.saveModelsCache();
    },
    onAppPrefsChanged: () => {
      for (const s of store.sessions.values()) s.dirty = true;
      store.emitList();
      store.wake();
    },
  };

  const asrView: AsrStoreView = {
    get sessions() { return store.sessions; },
    get models() { return store.models as Array<{ id: string; name?: string }> | undefined; },
    get board() { return store.board; },
  };

  const instPaths = () =>
    defaultInstructionPaths(
      HOME,
      STATE,
      () => Object.entries(pluginsEnabled()).filter(([, en]) => en).map(([n]) => n),
    );

  router.onError = (e: unknown, req: ApiRequest): ApiResponse => {
    if (e instanceof BodyTooLargeError) return json(413, { error: e.message });
    if (e instanceof ForbiddenError) return json(403, { error: e.message });
    if (e instanceof NotFoundError || e instanceof FileNotFoundError || e instanceof PluginNotFoundError || e instanceof RuleNotFoundError || e instanceof UnknownPlugin) {
      return json(404, { error: "not found" });
    }
    if (e instanceof ReadOnlyError) return json(409, { error: "This conversation is read-only" });
    if (e instanceof ConflictError || e instanceof WikiConflict || e instanceof WorktreeRegistrationError) return json(409, { error: e.message });
    if (e instanceof BusyError) return json(503, { error: e.message });
    if (e instanceof AcpDetached) return json(503, { error: e.message });
    if (e instanceof AcpError) return json(502, { error: e.message });
    if (e instanceof ValidationError || e instanceof WikiError || e instanceof RangeError || e instanceof SyntaxError || e instanceof TypeError) {
      return json(400, { error: e.message });
    }
    const err = e as { code?: string; message?: string };
    if (err?.code === "ENOENT") return json(404, { error: "not found" });
    if (err?.code === "EACCES" || err?.code === "EPERM") return json(403, { error: String(err.message || err) });
    log(req.method, requestLogPath(req.url), "failed", e);
    return json(500, { error: String(err?.message ?? e) });
  };

  // Wrap handle to check shutdown & record request timing/telemetry.
  const origHandle = router.handle.bind(router);
  router.handle = async (req: ApiRequest): Promise<ApiResponse> => {
    if (shuttingDown()) return json(503, { error: "runner restarting" });
    const started = Date.now();
    const path = requestLogPath(req.url);
    const timed = path !== "/v1/events" && !path.startsWith("/v1/telemetry");
    const warning = timed && !req.signal.aborted ? setTimeout(() => {
      if (shuttingDown()) return;
      log("http_inflight", JSON.stringify({ method: req.method, path, ms: Date.now() - started }));
    }, 20_000) : undefined;
    const disarm = () => clearTimeout(warning);
    warning?.unref();
    if (warning) req.signal.addEventListener("abort", disarm, { once: true });
    let res: ApiResponse;
    try {
      res = await origHandle(req);
    } finally {
      if (warning) req.signal.removeEventListener("abort", disarm);
      disarm();
    }
    const ms = Date.now() - started;
    if (!path.startsWith("/v1/telemetry")) {
      remember("http", { method: req.method, path, status: res.status, ms });
    }
    if (!shuttingDown() && timed && (ms > 1000 || res.status >= 500)) {
      store.telemetry.record("http_slow", {
        ms,
        method: req.method,
        path,
        status: res.status,
      });
    }
    return res;
  };

  // ---- GET /v1/fs/* -----------------------------------------------------------------------

  router.get("/v1/fs/*rest", async ({ req, path, query }) => {
    const rawPath = (() => {
      try { return decodeURIComponent(path.slice("/v1/fs".length)) || "/"; } catch { return path.slice("/v1/fs".length) || "/"; }
    })();
    let target = existsSync(rawPath) ? realpathSync(rawPath) : rawPath;
    if (!existsSync(target)) {
      const alt = legacyDurableToArtifacts(rawPath);
      if (alt && existsSync(alt)) target = realpathSync(alt);
    }
    if (!existsSync(target)) throw notFound(target);
    let st = statSync(target);
    if (st.isDirectory()) {
      if (!path.endsWith("/")) {
        return { status: 301, headers: { Location: `${path}/`, "Content-Length": "0" }, body: Buffer.alloc(0) };
      }
      target = join(target, "index.html");
      if (!existsSync(target)) throw notFound(target);
      st = statSync(target);
    }
    if (!st.isFile()) throw notFound(target);
    let ct = guessMime(target);
    if (ct.startsWith("text/") || ct === "application/javascript" || ct === "application/json") {
      ct += "; charset=utf-8";
    }
    return serveFile(target, statNs(target), ct, req.headers, { cache: "no-cache", signal: req.signal, thumb: truthy(query.get("thumb")) }, makeThumbnail);
  });

  // ---- Notifications & Board --------------------------------------------------------------

  router.get("/v1/notifications/state", () => json(200, store.notifications.syncState()));

  router.get("/v1/board/whose", ({ query }) =>
    json(
      200,
      store.whose(
        query.get("conversation_id") || null,
        query.get("tool_use_id") || null,
        query.get("nonce") || null,
      ),
    ),
  );

  router.get("/v1/board", async () => json(200, await store.boardState()));

  // ---- Sessions ---------------------------------------------------------------------------

  router.get("/v1/sessions", async ({ query }) => {
    if (!await store.directoryReady) {
      return json(503, { error: "Session directory is still loading" }, { "Retry-After": "1" });
    }
    const wantAll = truthy(query.get("all"));
    const rows = wantAll
      ? [...store.sessions.values()].filter((s) => !s.subagentOf).map((s) => s.summary())
      : store.listed();
    return json(200, {
      boot: store.events.boot,
      seq: store.events.seq,
      sessions: rows,
      appPrefs: getAppPrefs(),
    });
  });

  router.get("/v1/sessions/:id", ({ params, query }) => {
    const s = store.get(params.id);
    const limitRaw = (query.get("limit") || "").trim();
    let limit: number | null = null;
    if (limitRaw) {
      limit = intParam(limitRaw, 0);
      if (limit <= 0) throw badRequest("limit must be positive");
    }
    const before = (query.get("before") || "").trim() || null;
    s.readDb();
    if (store.booting && !s.snapshotReady) {
      s.flushItems(true);
      s.dirty = true;
    }
    const [detail, hasOlder, oldestId] = s.page(limit, before);
    return json(200, {
      boot: store.events.boot,
      seq: store.events.seq,
      has_older: hasOlder,
      oldest_id: oldestId,
      session: detail,
    });
  });

  router.get("/v1/sessions/:id/turn", ({ params, query }) =>
    json(200, turnStats(store.get(params.id), intParam(query.get("step"), 0))),
  );

  router.get("/v1/sessions/:id/info", ({ params, query }) => {
    const alsoRaw = query.get("also") || "";
    const alsoIds = alsoRaw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 8);
    return json(200, sessionInfo(store.get(params.id), alsoIds));
  });

  router.get("/v1/sessions/:id/calls", ({ params }) => json(200, sessionCalls(store.get(params.id))));

  router.get("/v1/sessions/:id/artifacts", ({ params }) => {
    if (!validSid(params.id)) throw notFound(params.id);
    const arts = store.artifacts.sessionArtifacts(params.id, true);
    return json(200, { boot: store.events.boot, seq: store.events.seq, session: params.id, artifacts: arts });
  });

  router.get("/v1/sessions/:id/artifacts/*rest", ({ params, rest }) =>
    json(200, store.artifacts.detail(params.id, rest)),
  );

  router.get("/v1/sessions/:id/brain/*rest", async ({ req, params, rest, query }) => {
    const thumb = truthy(query.get("thumb"));
    const resolved = store.artifacts.resolveBrainFile(params.id, rest);
    return serveFile(
      resolved.safePath,
      statNs(resolved.safePath),
      resolved.contentType,
      req.headers,
      { thumb, signal: req.signal, cache: "private, max-age=3600", htmlScripts: true, attachHtml: false, attachSvg: true },
      makeThumbnail,
    );
  });

  router.get("/v1/sessions/:id/items/:itemId", ({ params }) => {
    const item = store.get(params.id).fullItem(params.itemId);
    return json(item ? 200 : 404, { item });
  });

  router.get("/v1/sessions/:id/media/:step/:idx", ({ params, query }) => {
    const s = store.get(params.id);
    const stepM = /^s?(\d+)$/.exec(params.step);
    if (!stepM || !/^\d+$/.test(params.idx)) throw badRequest("invalid media path");
    const thumb = truthy(query.get("thumb"));
    const [data, mime] = s.mediaBytes(Number.parseInt(stepM[1], 10), Number.parseInt(params.idx, 10), thumb);
    return bytes(200, data, mime, { "Cache-Control": "private, max-age=86400, immutable" });
  });

  router.get("/v1/sessions/:id/uploads/:filename", ({ params }) => {
    const s = store.get(params.id);
    const filename = params.filename;
    if (
      !filename ||
      filename.includes("/") ||
      filename.includes("\\") ||
      filename.includes("\0") ||
      filename === "." ||
      filename === ".." ||
      basename(filename) !== filename
    ) {
      throw badRequest("invalid filename");
    }
    const folder = join(UPLOADS, s.id);
    const safePath = withinDir(folder, join(folder, filename));
    if (!safePath || !existsSync(safePath) || !statSync(safePath).isFile()) throw notFound(filename);
    const data = readFileSync(safePath);
    const mime = sniffMime(data, "") || guessMime(filename);
    return bytes(200, data, mime, { "Cache-Control": "private, max-age=86400, immutable" });
  });

  // ---- Plugins, Wiki, Commands, Meta, Usage, Settings, Files, Events, ASR -----------------

  router.get("/v1/plugins/overview", () => json(200, { plugins: pluginStats.overview() }));

  router.get("/v1/plugins/:name", ({ params, query }) => {
    const days = Math.max(1, Math.min(intParam(query.get("days"), 7), 90));
    return json(200, pluginStats.detail(params.name, days));
  });

  router.get("/v1/plugins/:name/icon", async ({ req, params }) => {
    const icon = pluginIconPath(params.name);
    if (!icon || !existsSync(icon)) throw notFound(params.name);
    return serveFile(icon, statNs(icon), "image/png", req.headers, { cache: "private, max-age=86400" });
  });

  router.get("/v1/memory/timeline", async ({ query }) => json(200, await wikiApi("timeline", {}, query)));
  router.get("/v1/memory/files", async () => json(200, await wikiApi("files")));
  router.get("/v1/memory/status", async () => json(200, await wikiApi("status")));

  router.get("/v1/complete/commands", ({ query }) => {
    const sid = (query.get("session") || "").trim() || null;
    const folder = (query.get("folder") || "").trim() || null;
    return json(200, { commands: store.pools.agyCommands(sid, folder) });
  });

  router.get("/v1/meta", () => {
    // Keep configured accounts visible in settings, but only offer models for verified logins.
    const { offered } = store;
    const catalog = (entries: EngineMetaEntry[]) => entries.map(e => {
      if (!offered) return e;
      const slot = Object.hasOwn(offered, e.id) ? offered[e.id] : undefined;
      if (!slot) return { ...e, models: [], model: null };
      // New installations have no learned models yet. Use the Hub's initial choices.
      return e.models.length ? e : { ...e, models: slot.models.map(id => ({ id })), model: slot.default };
    });
    const agyEngines = catalog(store.agyEnginesMeta());
    const claudeEngines = catalog(store.claudeEnginesMeta());
    const codexEngines = catalog(store.codexEnginesMeta());
    const agy = agyEngines.some(e => e.models.length);
    const claude = claudeEngines.some(e => e.family === "claude-code" && e.models.length);
    const codex = codexEngines.some(e => e.models.length);
    return json(200, {
      models: agy ? store.models || [] : [],
      model: agy ? store.defaultModel : null,
      claudeModels: claude ? store.claudeModels || [] : [],
      claudeModel: claude ? store.claudeDefault : null,
      codexModels: codex ? store.codexModels || [] : [],
      codexModel: codex ? store.codexDefault : null,
      claudeEngines, agyEngines, codexEngines,
      engines: [...agyEngines, ...claudeEngines, ...codexEngines],
      steering: steering(),
    });
  });

  router.get("/v1/control", () => json(200, getControl(instPaths(), settingsView)));
  router.get("/v1/usage", async () => json(200, await allUsage(deps.readOnly)));

  router.get("/v1/usage/agents", ({ query }) => {
    const days = Math.max(1, Math.min(intParam(query.get("days"), 7), 14));
    const titles: Record<string, string> = {};
    for (const [sid, s] of store.sessions) titles[sid] = s.title;
    return json(200, {
      days,
      agents: agentUse.agents(days, pluginStats.byConversation(dayStart(days)), titles),
    });
  });

  router.get("/v1/processes", async () => json(200, await processesSnapshot(deps.machineName || "")));
  router.get("/v1/settings", async () => json(200, { ...getSettings(settingsView), runtime: await runtimeSettings(store.sandboxBackend) }));

  router.get("/v1/instructions", ({ query }) =>
    json(200, getInstructions(instPaths(), (query.get("target") || "").trim() || null)),
  );

  router.get("/v1/file", ({ query }) => {
    const off = intParam(query.get("offset"), 0);
    const limRaw = (query.get("limit") || "").trim();
    const lim = limRaw ? intParam(limRaw, 0) : null;
    const tail = truthy(query.get("tail"));
    return json(200, localFile(query.get("path") || "", off, lim, tail));
  });

  router.get("/v1/archive", ({ query }) => {
    const member = (query.get("member") || "").trim() || null;
    return json(200, archiveInfo(query.get("path") || "", member));
  });

  router.get("/v1/events", ({ req, query }) => {
    const since = intParam(query.get("since"), 0);
    const boot = query.get("boot") || "";
    return {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
      body: sseStream(store, since, boot, req.signal),
    };
  });

  router.get("/v1/asr/direct", ({ query }) => {
    const cfg = asrDirectConfig((query.get("session_id") || "").trim() || null, asrView,
      query.get("device") === "1", query.get("context") === "1");
    if (!cfg) return json(503, { error: "Volcengine ASR is not configured (missing volcengine.json api_key)" });
    return json(200, cfg);
  });

  // ---- POST routes ------------------------------------------------------------------------

  router.post("/v1/asr/recordings/:name", ({ req, params }) => {
    if (req.body.length > VOICE_RECORDING_MAX_BYTES) {
      throw new HttpError(413, `request body too large (max ${VOICE_RECORDING_MAX_BYTES} bytes)`);
    }
    if (!req.body.length) throw badRequest("empty recording");
    return json(200, { path: saveVoiceRecording(params.name, req.body) });
  });

  router.post("/v1/sessions", async ({ req }) => {
    const body = requestBody(req, wire.SessionCreate);
    const recycleFrom = body.recycle_from?.trim() || null;
    if (recycleFrom) {
      const blocked = store.checkRecycleSource(recycleFrom);
      if (blocked) return json(409, { error: "recycle_busy", ...blocked });
    }
    const device = (body.device || req.headers["x-agentix-device"] || "").trim() || null;
    const s = await store.newSession({
      text: (body.text ?? "").trim(),
      cwd: body.cwd ?? null,
      model: body.model ?? null,
      attachments: body.attachments ?? null,
      engine: body.engine ?? null,
      agent: body.agent ?? null,
      by: body.by ?? null,
      title: body.title ?? null,
      repo: body.repo ?? null,
      device,
      messageId: body.message_id ?? null,
    });
    const sentItem = [...s.pending].reverse().find((p) => p.kind === "user");
    const res: Record<string, unknown> = { session: s.summary() };
    if (sentItem) res.item = { ...sentItem };
    return json(200, res);
  });

  router.post("/v1/sessions/:id/artifacts/*rest", ({ req, params, rest }) => {
    if (!rest.length || rest[rest.length - 1] !== "feedback") throw notFound();
    const body = bodyObject(req);
    return json(200, store.artifacts.feedback(params.id, rest.slice(0, -1), body.action, body.text));
  });

  router.post("/v1/sessions/:id/notifications/dismiss", ({ req, params }) => {
    const body = bodyObject(req);
    const s = store.get(params.id);
    return json(200, store.notifications.dismissNotifications(s, typeof body.device_id === "string" ? body.device_id : null));
  });

  router.post("/v1/sessions/:id/messages", async ({ req, params }) => {
    const body = requestBody(req, wire.SessionMessage);
    const text = (body.text ?? "").trim();
    const attachments = body.attachments ?? null;
    if (!text && !attachments?.length) return json(400, { error: "text is empty" });
    const s = store.get(params.id);
    store.markBoard(s.id, body.agent ?? null);
    const device = (body.device || req.headers["x-agentix-device"] || "").trim() || null;
    const item = store.send(s, {
      text,
      attachments,
      invert: body.invert ?? false,
      by: body.by ?? null,
      device,
      messageId: body.message_id ?? null,
    });
    return json(202, { ok: true, item });
  });

  router.post("/v1/sessions/:id/error", ({ req, params }) => {
    const body = requestBody(req, wire.TextBody);
    const s = store.get(params.id);
    const text = (body.text ?? "").trim();
    if (!text) return json(400, { error: "text is empty" });
    store.recordError(s, text);
    return json(200, { ok: true });
  });

  router.post("/v1/sessions/:id/read", ({ req, params }) => {
    const body = bodyObject(req);
    const s = store.get(params.id);
    return json(200, store.notifications.markRead(s, typeof body.device_id === "string" ? body.device_id : null));
  });

  router.post("/v1/sessions/:id/organize", ({ req, params }) => {
    const body = requestBody(req, wire.SessionOrganize);
    store.organize(store.get(params.id), body);
    return json(200, { ok: true });
  });

  router.post("/v1/sessions/:id/cancel", async ({ params }) => {
    await store.cancel(store.get(params.id));
    return json(200, { ok: true });
  });

  router.post("/v1/sessions/:id/model", async ({ req, params }) => {
    const body = requestBody(req, wire.SessionEngine);
    await store.setModel(
      store.get(params.id),
      body.model ?? null,
      body.engine ?? null,
      body.lazy ?? false,
    );
    return json(200, { ok: true });
  });

  router.post("/v1/board/names", ({ req }) => {
    store.boardDirectory(bodyObject(req));
    return json(200, { ok: true });
  });

  router.post("/v1/presence", ({ req }) => {
    const body = bodyObject(req);
    return json(
      200,
      store.notifications.updatePresence(body.device_id ?? null, body.active_session ?? null, Boolean(body.active)),
    );
  });

  router.post("/v1/reports", ({ req }) => {
    const acpReady = store.pools.agyProcs().some((p) => p.ready.isOpen);
    return json(
      200,
      saveReport(bodyObject(req), {
        started: startedAt,
        acpReady,
        boot: store.events.boot,
        seq: store.events.seq,
        recent: RECENT.map(([t, kind, data]) => ({ t, kind, ...data })),
        telemetryQuery: (since, until) => store.telemetry.query(since, until),
      }),
    );
  });

  router.post("/v1/prefs", ({ req }) => json(200, writeAppPrefs(bodyObject(req), { store: settingsView })));

  router.post("/v1/control", ({ req }) => {
    const body = requestBody(req, wire.ControlChange);
    return json(200, writeControl(typeof body.key === "string" ? body.key : "", body.value, instPaths(), settingsView));
  });

  router.post("/v1/settings", async ({ req }) => {
    const body = bodyObject(req);
    if ("sandbox" in body || "resetEgressGuard" in body) {
      if (!req.viaHub || deps.readOnly) throw new ForbiddenError("Use the authenticated Hub on a writable runner");
      await writeRuntimeSetting(body);
    } else {
      writeSettings(body, { store: settingsView });
    }
    return json(200, { ...getSettings(settingsView), runtime: await runtimeSettings(store.sandboxBackend) });
  });

  router.post("/v1/instructions", ({ req, query }) =>
    json(200, writeInstructions(bodyObject(req), instPaths(), (query.get("target") || "").trim() || null)),
  );

  router.post("/v1/plugins/:name/check", async ({ params }) => {
    const r = await pluginStats.check(params.name);
    return json(200, { check: r || pluginStats.lastCheck(params.name) });
  });

  router.post("/v1/plugins/:name", ({ req, params }) => {
    const body = bodyObject(req);
    setPlugin(params.name, Boolean(body.enabled));
    return json(200, { plugin: pluginStats.row(params.name) });
  });

  router.post("/v1/memory/write", async ({ req }) => json(200, await wikiApi("write", bodyObject(req))));
  router.post("/v1/memory/dream", async ({ req }) => json(200, await wikiApi("dream", bodyObject(req))));

  router.post("/v1/requests/:rid", ({ req, params }) => {
    store.answer(params.rid, bodyObject(req));
    return json(200, { ok: true });
  });

  // ---- DELETE routes ----------------------------------------------------------------------

  router.delete("/v1/instructions", ({ query }) =>
    json(200, deleteInstructionRule((query.get("target") || "").trim(), instPaths())),
  );

  return router;
}
