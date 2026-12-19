// Requests every machine answers: telemetry, usage, plugins, settings, bug reports, notification state.

import type { Hub } from "./hub";
import { api as wire } from "@agentix/protocol";
import { type Row } from "../board";
import { AppState } from "../appstate";
import { Conflict } from "../configs";
import { say } from "../text";
import { limitOf, mergeEvents, mergeSummaries } from "../telemetry";
import { keepersFirst, mergeDetail, mergeOverview, type Plugin } from "../plugins";
import { mergeUsage, USAGE_CACHE_MS } from "../usage";
import { FEED, bodyOf, json, objectOf, type RunnerState } from "./base";
import * as relay from "./relay";

/** The app's stream of changes (`GET /v1/events?since=&boot=`), every machine's in this object's numbering. The
 *  Worker holds the app's request (src/feed.ts) and takes the stream over a WebSocket this object accepts as
 *  hibernatable, so nothing stays open in here: what was missed since `since` first, then each change as it comes. */
/** The config files (src/configs.ts): `GET /v1/configs` lists them (`?export=1` with their bodies), `GET` and
 *  `PUT /v1/configs/<name>` ({body, version?}) read and write one, `/history` its earlier versions, and
 *  `POST /v1/configs/import` ({configs: {name: body}}) writes an export back. */
export async function configsApi(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const name = parts[1];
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
    return file ? json({ ...file, status: h.configs.status(name) }) : json({ error: `no config named ${name}` }, 404);
  }
  if (request.method === "GET" && name && parts[2] === "history") return json({ history: h.configs.history(name) });
  if (request.method === "GET" && name && parts[2] === "status") return json(h.configs.status(name));
  if (request.method === "DELETE" && name && parts.length === 2) return json({ deleted: h.configs.delete(name) });
  if (request.method === "PUT" && name && parts.length === 2) {
    const body = await bodyOf(request, wire.ConfigPut);
    const before = h.configs.get(name)?.version;
    try {
      const file = h.configs.put(name, body.body, "app", typeof body.version === "number" ? body.version : undefined);
      if (file.version !== before) h.configChanged(file);
      return json(file);
    } catch (e) {
      if (e instanceof Conflict) return json({ error: e.message, current: h.configs.get(name) }, 409);
      throw e;
    }
  }
  return json({ error: "not found" }, 404);
}

/** A request every connected machine gets (a device's push token, its presence); the main machine's answer is the
 *  answer, the others get 10 s. */
export async function everywhere(h: Hub, main: WebSocket, request: Request, url: URL, copied: () => Response): Promise<Response> {
  const sent = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
  const path = url.pathname + url.search;
  const type = request.headers.get("Content-Type");
  const mainName = h.ctx.getTags(main)[0];
  const others = [...new Set(h.runners().map((ws) => h.ctx.getTags(ws)[0]))]
    .filter((name) => name !== mainName).map((name) => h.live(name)).filter((ws): ws is WebSocket => !!ws);
  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000));
  const [answer] = await Promise.all([
    relay.carry(h, main, request.method, path, type, sent, copied),
    ...others.map((ws) => Promise.race([relay.carry(h, ws, request.method, path, type, sent, copied).then((r) => r.body?.cancel()), late])),
  ]);
  return answer;
}

/** Every connected machine's `/v1/notifications/state`, as one: the ids put together, the unread counts added. */
export async function notificationState(h: Hub, url: URL, copied: () => Response): Promise<Response> {
  const sockets = [...new Set(h.runners().map((ws) => h.ctx.getTags(ws)[0]))].map((name) => h.live(name)).filter((ws): ws is WebSocket => !!ws);
  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
  const answers = await Promise.all(sockets.map((ws) => Promise.race([
    relay.carry(h, ws, "GET", url.pathname + url.search, null, new Uint8Array(), copied).then(async (r) => (r.ok ? await objectOf(r) : null)).catch(() => null),
    late,
  ])));
  const merged: Row = {};
  for (const answer of answers) {
    if (!answer) continue;
    for (const [key, value] of Object.entries(answer)) {
      if (Array.isArray(value)) merged[key] = [...new Set([...(merged[key] ?? []), ...value])];
      else if (typeof value === "number") merged[key] = (merged[key] ?? 0) + value;
      else if (!(key in merged)) merged[key] = value;
    }
  }
  return json(merged);
}

/** Each online runner, named: the machines that stay on (their hello said `always_on`) first, and among either kind
 *  the one with the most conversations first. A CodeLab container also says `always_on` but holds a few
 *  conversations and is suspended at times; the first bug report after 2026-12-03 landed on it. */
export function liveRunners(h: Hub): [string, WebSocket][] {
  // The mirror lists the machines by how many conversations each has.
  const names = [...new Set([...h.mirror.machines(), ...h.runners().map((ws) => h.ctx.getTags(ws)[0])])];
  const live = names.map((name) => [name, h.live(name)] as [string, WebSocket | undefined]).filter((e): e is [string, WebSocket] => !!e[1]);
  return keepersFirst(live, ([, ws]) => Boolean((ws.deserializeAttachment() as RunnerState | null)?.always_on));
}

/** Every online runner's JSON answer to one request, in `liveRunners` order; one that fails or takes over 8 s is
 *  left out. `T` is the answer's shape as the runner gives it (not checked here). */
export async function askAll<T = Row>(h: Hub, method: string, path: string, sent = new Uint8Array(), type: string | null = null): Promise<[string, T][]> {
  const offline = () => json({ error: say("机器离线", "machine offline") }, 503);
  const late = () => new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
  const answers = await Promise.all(liveRunners(h).map(([name, ws]) => Promise.race([
    relay.carry(h, ws, method, path, type, sent, offline)
      .then(async (r) => (r.ok ? [name, (await r.json()) as T] as [string, T] : (await r.body?.cancel(), null))).catch(() => null),
    late(),
  ])));
  return answers.filter((a): a is [string, T] => !!a);
}

/** `POST /v1/telemetry` is stored here; the reads add every online machine's own events (src/telemetry.ts). */
export async function telemetryApi(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  if (request.method === "POST" && parts.length === 1) {
    return json({ stored: h.telemetry.add(await request.json().catch(() => ({}))) });
  }
  if (request.method === "GET" && parts.length === 1) {
    const answers = await askAll(h, "GET", url.pathname + url.search);
    return json({ events: mergeEvents(h.telemetry.query(url.searchParams), answers.map(([m, a]) => [m, a.events ?? []]), limitOf(url.searchParams)) });
  }
  if (request.method === "GET" && parts.length === 2 && parts[1] === "summary") {
    const hours = Number(url.searchParams.get("hours")) || 24;
    const answers = await askAll(h, "GET", `/v1/telemetry/summary?hours=${hours}`);
    return json({ hours, kinds: mergeSummaries(h.telemetry.summary(hours), answers.map(([m, a]) => [m, a.kinds ?? []])) });
  }
  return json({ error: "not found" }, 404);
}

/** Settings > Usage: ask every online runner, merge accounts (healthy OAuth over setup-token 429, keep asleep
 *  machines' last valid snapshot), and cache briefly so multiple devices share one read (src/usage.ts). */
export async function usageApi(h: Hub, copied: () => Response): Promise<Response> {
  const now = Date.now();
  if (h.usageCache && now - h.usageCache.at < USAGE_CACHE_MS) {
    return json(h.usageCache.payload);
  }
  if (h.usageInFlight) {
    return (await h.usageInFlight).clone();
  }
  const work = (async () => {
    const answers = await askAll(h, "GET", "/v1/usage");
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

/** The Tools page: every machine's plugin numbers put together (src/plugins.ts). A check runs on the machine that
 *  stays on; a switch is flipped on every machine. */
export async function pluginsApi(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const path = url.pathname + url.search;
  const none = () => json({ error: say("机器离线", "machine offline") }, 503);
  if (request.method === "GET" && parts.length === 2 && parts[1] === "overview") {
    return json({ plugins: mergeOverview((await askAll(h, "GET", path)).map(([m, a]) => [m, a.plugins ?? []])) });
  }
  if (request.method === "GET" && parts.length === 3 && parts[2] === "icon") {
    let response: Response | undefined;
    for (const [, ws] of liveRunners(h)) {
      if (response) await response.body?.cancel();
      response = await relay.carry(h, ws, "GET", path, null, new Uint8Array(), none);
      if (response.ok) return response;
    }
    return response ?? none();
  }
  if (request.method === "GET" && parts.length === 2) {
    const merged = mergeDetail(await askAll<Plugin>(h, "GET", path));
    return merged ? json(merged) : json({ error: "not found" }, 404);
  }
  if (request.method === "POST" && parts.length === 3 && parts[2] === "check") {
    const keeper = liveRunners(h)[0];
    return keeper ? relay.carry(h, keeper[1], "POST", path, request.headers.get("Content-Type"), new Uint8Array(await request.arrayBuffer()), none) : none();
  }
  if (request.method === "POST" && parts.length === 2) {
    const answers = await askAll(h, "POST", path, new Uint8Array(await request.arrayBuffer()), request.headers.get("Content-Type"));
    const [row] = mergeOverview(answers.map(([m, a]) => [m, a.plugin ? [a.plugin] : []]));
    return row ? json({ plugin: row }) : none();
  }
  return json({ error: "not found" }, 404);
}

/** A bug report from the app: what this object saw in the same seconds is added, and a machine that stays on saves
 *  it all in its runner's reports folder (no longer the main machine: 2026-12-03); the board posts it in `app-bugs`
 *  to bug-watch with the path as `machine:path`. */
export async function report(h: Hub, request: Request, url: URL, copied: () => Response): Promise<Response> {
  const keeper = liveRunners(h)[0];
  if (!keeper) return copied();
  const [machine, socket] = keeper;
  const body: Row = JSON.parse(new TextDecoder().decode(new Uint8Array(await request.arrayBuffer())) || "{}");
  const t = Number(body.t) || Date.now() / 1000;
  const device = String(body.device ?? "app").replace(/[^a-z0-9-]/gi, "").slice(0, 20) || "app";
  // Hong Kong time, as the reports are read.
  const stamp = new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  body.id = `${stamp}-${device}`;
  body.hub = {
    now: Date.now() / 1000,
    machines: [...new Set(h.runners().map((ws) => h.ctx.getTags(ws)[0]))],
    feeds: h.ctx.getWebSockets(FEED).length,
    tunnels: h.tunnels.size,
    events: h.recent.filter((e) => (e.t as number) >= t - 20 && (e.t as number) <= t + 3),
  };
  const response = await relay.carry(h, socket, "POST", url.pathname, "application/json", new TextEncoder().encode(JSON.stringify(body)), copied);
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

/** A machine to read and write the settings that are files every machine shares (agy's settings, plugins,
 *  instructions, rules): any connected one, one that stays on first. The shared sync takes a change to the rest. */
export function settingsSocket(h: Hub): WebSocket | undefined {
  const sockets = [...new Set(h.runners().map((ws) => h.ctx.getTags(ws)[0]))].map((name) => h.live(name)).filter((ws): ws is WebSocket => !!ws);
  return sockets.find((ws) => Boolean((ws.deserializeAttachment() as { always_on?: boolean } | null)?.always_on)) ?? sockets[0];
}

/** Writes one of the app's settings on every connected machine, which tells its open apps. */
export async function toEveryMachine(h: Hub, path: string, body: unknown): Promise<void> {
  const sent = new TextEncoder().encode(JSON.stringify(body));
  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000));
  const sockets = [...new Set(h.runners().map((ws) => h.ctx.getTags(ws)[0]))].map((name) => h.live(name)).filter((ws): ws is WebSocket => !!ws);
  await Promise.all(sockets.map((ws) => Promise.race([
    relay.carry(h, ws, "POST", path, "application/json", sent, () => json({ error: "no answer" }, 503)).then((r) => r.body?.cancel()).catch(() => undefined),
    late,
  ])));
}

/** `GET /v1/control`: every setting the app offers, in one list; `POST {key, value}` changes one and answers its
 *  row. The app's shared settings are answered here; the rest by one machine (`settingsSocket`). */
export async function control(h: Hub, body?: Record<string, unknown>): Promise<Response> {
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  if (body && AppState.owns(key)) {
    try {
      const { row, path, body: sent } = h.appState.change(key, body.value);
      await toEveryMachine(h, path, sent);
      return json(row);
    } catch (error) {
      return json({ error: (error as Error).message }, 400);
    }
  }
  const socket = settingsSocket(h);
  const sent = body ? new TextEncoder().encode(JSON.stringify({ ...body, key })) : new Uint8Array();
  const offline = () => json({ error: "no machine is connected, so only the app's shared settings can be read or changed now" }, 503);
  if (!socket) return body ? offline() : json({ settings: h.appState.rows(), offline: true });
  const response = await relay.carry(h, socket, body ? "POST" : "GET", "/v1/control", body ? "application/json" : null, sent, offline);
  if (body || !response.ok) return response;
  const theirs = (((await response.json().catch(() => ({}))) as Row).settings ?? []) as Row[];
  const agents = theirs.filter((r) => r.group === "Agents");
  return json({ settings: [...agents, ...h.appState.rows(), ...theirs.filter((r) => r.group !== "Agents")] });
}

/** What the app shares, written on one machine (one that connected). */
export async function giveShared(h: Hub, ws: WebSocket): Promise<void> {
  const no = () => json({ error: "no answer" }, 503);
  const send = async (path: string, body: unknown) => {
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000));
    const response = await Promise.race([relay.carry(h, ws, "POST", path, "application/json", new TextEncoder().encode(JSON.stringify(body)), no), late]);
    await response?.body?.cancel();
  };
  try {
    const prefs = h.appState.prefs();
    if (prefs) await send("/v1/prefs", prefs);
  } catch { /* it left again; the next hello brings it */ }
}
