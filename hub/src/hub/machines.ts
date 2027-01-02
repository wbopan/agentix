import type { Hub } from "./hub";
import { api as wire, policyDefaults } from "@agentix/protocol";
import { type Row } from "../board";
import { AppState } from "../appstate";
import { Conflict } from "../configs";
import { say } from "../text";
import { limitOf, mergeEvents, mergeSummaries } from "../telemetry";
import { mergeDetail, mergeOverview, type Plugin } from "../plugins";
import { mergeUsage, USAGE_CACHE_MS } from "../usage";
import { bodyOf, json, objectOf, offline } from "./base";
import * as relay from "./relay";

/** The config files (src/configs.ts): `GET /v1/configs` lists them (`?export=1` with their bodies), `GET` and
 *  `PUT /v1/configs/<name>` ({body, version?}) read and write one, `/history` its earlier versions, and
 *  `POST /v1/configs/import` ({configs: {name: body}}) writes an export back. */
export async function configsApi(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const name = parts[1];
  const runtime = () => name === "policies" ? { memoryWatcherState: h.memoryWatcher?.state ?? "unavailable" } : {};
  if (request.method === "GET" && !name) {
    return json(url.searchParams.get("export") ? { configs: h.configs.export() } : { configs: h.configs.list() });
  }
  if (request.method === "POST" && name === "import" && parts.length === 2) {
    const body = await bodyOf(request, wire.ConfigImport);
    const changed = h.configs.import(body.configs, "app");
    for (const file of changed) h.configChanged(file);
    return json({ changed: changed.map(({ body: _, ...rest }) => rest) });
  }
  if (request.method === "GET" && name && parts.length === 2) {
    const file = h.configs.get(name);
    return file ? json({ ...file, ...runtime(), ...(name === "policies" ? { defaults: policyDefaults } : {}), status: h.configs.status(name) }) : json({ error: `no config named ${name}` }, 404);
  }
  if (request.method === "GET" && name && parts[2] === "history") return json({ history: h.configs.history(name) });
  if (request.method === "GET" && name && parts[2] === "status") return json(h.configs.status(name));
  if (request.method === "DELETE" && name && parts.length === 2) {
    if (name !== "policies") return json({ deleted: h.configs.delete(name) });
    const before = h.configs.get(name)?.version;
    const file = h.configs.put(name, {}, "app");
    if (before !== file.version) h.configChanged(file);
    return json({ deleted: before !== file.version });
  }
  if (request.method === "PUT" && name && parts.length === 2) {
    const body = await bodyOf(request, wire.ConfigPut);
    const before = h.configs.get(name)?.version;
    try {
      const file = h.configs.put(name, body.body, "app", typeof body.version === "number" ? body.version : undefined);
      if (file.version !== before) h.configChanged(file);
      return json({ ...file, ...runtime() });
    } catch (e) {
      if (e instanceof Conflict) return json({ error: e.message, current: h.configs.get(name) }, 409);
      throw e;
    }
  }
  return json({ error: "not found" }, 404);
}

/** Keep the machine label in app payloads and cached snapshots. */
export async function askLocal<T = Row>(h: Hub, method: string, path: string, sent = new Uint8Array(), type: string | null = null): Promise<[string, T][]> {
  const engine = h.local;
  if (!engine) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<[]>(resolve => { timer = setTimeout(() => resolve([]), 8000); });
  try {
    return await Promise.race([late, relay.carry(h, engine, method, path, type, sent).then(async (r): Promise<[string, T][]> => {
      if (r.ok) return [[engine.machine, await r.json() as T]];
      await r.body?.cancel();
      return [];
    })]);
  } catch { return []; }
  finally { clearTimeout(timer); }
}

/** `POST /v1/telemetry` is stored here; reads include local events (src/telemetry.ts). */
export async function telemetryApi(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  if (request.method === "POST" && parts.length === 1) {
    return json({ stored: h.telemetry.add(await objectOf(request)) });
  }
  if (request.method === "GET" && parts.length === 1) {
    const answers = await askLocal(h, "GET", url.pathname + url.search);
    return json({ events: mergeEvents(h.telemetry.query(url.searchParams), answers.map(([m, a]) => [m, a.events ?? []]), limitOf(url.searchParams)) });
  }
  if (request.method === "GET" && parts.length === 2 && parts[1] === "summary") {
    const hours = Number(url.searchParams.get("hours")) || 24;
    const answers = await askLocal(h, "GET", `/v1/telemetry/summary?hours=${hours}`);
    return json({ hours, kinds: mergeSummaries(h.telemetry.summary(hours), answers.map(([m, a]) => [m, a.kinds ?? []])) });
  }
  return json({ error: "not found" }, 404);
}

/** Settings > Usage: merge local accounts and persisted usage snapshots, and cache briefly so multiple devices share one read (src/usage.ts). */
export async function usageApi(h: Hub, copied: () => Response): Promise<Response> {
  const now = Date.now();
  if (h.usageCache && now - h.usageCache.at < USAGE_CACHE_MS) {
    return json(h.usageCache.payload);
  }
  if (h.usageInFlight) {
    return (await h.usageInFlight).clone();
  }
  const work = (async () => {
    const answers = await askLocal(h, "GET", "/v1/usage");
    const prev = h.appState.usageCache();
    const at = Date.now();
    const { payload, stored } = mergeUsage(answers, prev, at);
    if (!answers.length && !payload.accounts.length) return copied();
    h.appState.setUsageCache(stored);
    h.usageCache = { at, payload };
    return json(payload);
  })();
  h.usageInFlight = work;
  try {
    return (await work).clone();
  } finally {
    if (h.usageInFlight === work) h.usageInFlight = undefined;
  }
}

export async function pluginsApi(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const path = url.pathname + url.search;
  if (request.method === "GET" && parts.length === 2 && parts[1] === "overview") {
    return json({ plugins: mergeOverview((await askLocal(h, "GET", path)).map(([m, a]) => [m, a.plugins ?? []])) });
  }
  if (request.method === "GET" && parts.length === 3 && parts[2] === "icon") {
    return h.local ? relay.carry(h, h.local, "GET", path, null, new Uint8Array(), request.headers) : offline();
  }
  if (request.method === "GET" && parts.length === 2) {
    const merged = mergeDetail(await askLocal<Plugin>(h, "GET", path));
    return merged ? json(merged) : json({ error: "not found" }, 404);
  }
  if (request.method === "POST" && parts.length === 3 && parts[2] === "check") {
    return h.local ? relay.carry(h, h.local, "POST", path, request.headers.get("Content-Type"), new Uint8Array(await request.arrayBuffer())) : offline();
  }
  if (request.method === "POST" && parts.length === 2) {
    const answers = await askLocal(h, "POST", path, new Uint8Array(await request.arrayBuffer()), request.headers.get("Content-Type"));
    const [row] = mergeOverview(answers.map(([m, a]) => [m, a.plugin ? [a.plugin] : []]));
    return row ? json({ plugin: row }) : offline();
  }
  return json({ error: "not found" }, 404);
}

/** Save an app report with recent Hub events and post its location to the board. */
export async function report(h: Hub, request: Request, url: URL, copied: () => Response): Promise<Response> {
  const engine = h.local;
  if (!engine) return copied();
  const { machine } = engine;
  const body: Row = JSON.parse(new TextDecoder().decode(new Uint8Array(await request.arrayBuffer())) || "{}");
  const t = Number(body.t) || Date.now() / 1000;
  const device = String(body.device ?? "app").replace(/[^a-z0-9-]/gi, "").slice(0, 20) || "app";
  // Hong Kong time, as the reports are read.
  const stamp = new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  body.id = `${stamp}-${device}`;
  body.hub = {
    now: Date.now() / 1000,
    machines: [machine],
    feeds: h.feeds.size,
    events: h.recent.filter((e) => (e.t as number) >= t - 20 && (e.t as number) <= t + 3),
  };
  const response = await relay.carry(h, engine, "POST", url.pathname, "application/json", new TextEncoder().encode(JSON.stringify(body)));
  if (!response.ok) return response;
  const saved = (await response.json()) as Row;
  const note = String(body.note ?? "").trim();
  const ctx = body.context ?? {};
  const lines = [
    note ? note.split("\n").map((l: string) => `> ${l}`).join("\n") : "> (no note)",
    "",
    `${device}, build ${body.build}${ctx.chat ? `, chat ${ctx.chat}` : ""}`,
    `Report: ${machine}:${saved.path}/ (read timeline.txt first, then screenshot.jpg; report.json has everything)`,
  ];
  // Addressed to bug-watch so a report wakes it at once (a channel wait alone missed #43–#45).
  h.board.post("agentix", "app-bugs", `App bug: ${note.split("\n")[0].slice(0, 40) || say("没有备注", "no note")}`, lines.join("\n"), ["bug-watch"]);
  return json(saved);
}

/** Forward a persisted preference to the local runtime without delaying the app indefinitely. */
export async function updateLocal(h: Hub, path: string, body: unknown, timeout = 10_000): Promise<void> {
  if (!h.local) return;
  const sent = new TextEncoder().encode(JSON.stringify(body));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>(resolve => { timer = setTimeout(resolve, timeout); });
  try {
    await Promise.race([relay.carry(h, h.local, "POST", path, "application/json", sent).then(r => r.body?.cancel()), late]);
  } catch { /* Persisted preferences are applied again at startup. */ }
  finally { clearTimeout(timer); }
}

export async function control(h: Hub, body?: Record<string, unknown>): Promise<Response> {
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  if (body && AppState.owns(key)) {
    try {
      const { row, path, body: sent } = h.appState.change(key, body.value);
      await updateLocal(h, path, sent);
      return json(row);
    } catch (error) {
      return json({ error: (error as Error).message }, 400);
    }
  }
  const engine = h.local;
  const sent = body ? new TextEncoder().encode(JSON.stringify({ ...body, key })) : new Uint8Array();
  const offline = () => json({ error: "no machine is connected, so only the app's shared settings can be read or changed now" }, 503);
  if (!engine) return body ? offline() : json({ settings: h.appState.rows(), offline: true });
  const response = await relay.carry(h, engine, body ? "POST" : "GET", "/v1/control", body ? "application/json" : null, sent);
  if (body || !response.ok) return response;
  const theirs = (((await response.json().catch(() => ({}))) as Row).settings ?? []) as Row[];
  const agents = theirs.filter((r) => r.group === "Agents");
  return json({ settings: [...agents, ...h.appState.rows(), ...theirs.filter((r) => r.group !== "Agents")] });
}

/** Apply saved app preferences when the local engine starts. */
export async function giveShared(h: Hub): Promise<void> {
  const prefs = h.appState.prefs();
  if (prefs) await updateLocal(h, "/v1/prefs", prefs, 15_000);
}
