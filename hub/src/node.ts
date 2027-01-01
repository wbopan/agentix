// The Node Hub hosts the board and object store in local SQLite, with optional APNs.
//
//   node dist/hub-node.cjs [--port 41100] [--host 127.0.0.1] [--data ~/.agentix/hub] [--user id --name Name --pronoun they]
//
// By default one token (AGENTIX_TOKEN, or `<data>/token`, created on first start) is shared by all clients:
// the app, the MCP address (/mcp/<token>) and the web client (src/web.ts, files from ../public) all use it.

import { hookPath } from "./hub/triggers";
import { GITHUB_PATH } from "./github";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import { ensureAlarm, restoreAlarm, sqlOver } from "./node-db";
import { localCards } from "./local-cards";
import { Hub } from "./hub";
import { etagMatches } from "./artifacts";
import { reply } from "./node-reply";
import { feedResponse, socketFeed } from "./feed";
import { setPerson } from "./text";
import { setAblation } from "./ablation";
import { authorizeApi, isApi, matchesKey, web } from "./web";
import { fsPage, hardenResponse, mimeOf } from "./fspage";
import { DiskBucket } from "./disk-bucket";
import { NodeApns } from "./node-apns";
import type { LocalEngine } from "@agentix/protocol";
import { attach } from "./hub/local";
export function hostState(db: DatabaseSync, getHub: () => Pick<Hub, "alarm">) {
  const sql = sqlOver(db);
  ensureAlarm(db);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const alarmAt = (): number | null => {
    const at = db.prepare("SELECT at FROM host_alarm WHERE id = 1").get()?.at;
    return at === undefined || at === null ? null : Number(at);
  };
  const arm = (): void => {
    clearTimeout(timer);
    const at = alarmAt();
    if (at === null) return;
    // setTimeout tops out near 24.8 days; a later alarm re-arms when this one wakes.
    timer = setTimeout(fire, Math.min(Math.max(0, at - Date.now()), 2 ** 31 - 1));
  };
  const fire = async (): Promise<void> => {
    const at = alarmAt();
    if (at === null) return;
    if (at > Date.now()) return arm();
    db.prepare("DELETE FROM host_alarm WHERE id = 1").run();
    try {
      await getHub().alarm();
    } catch (e) {
      console.error("alarm failed", e);
    }
    arm();
  };

  const state = {
    sql,
    transactionSync: sql.transaction,
    async getAlarm() { return alarmAt(); },
    async setAlarm(at: number | Date) {
      db.prepare("INSERT INTO host_alarm (id, at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at").run(Number(at));
      arm();
    },
    async deleteAlarm() {
      db.prepare("DELETE FROM host_alarm WHERE id = 1").run();
      arm();
    },
    restoreAlarm() {
      restoreAlarm(db);
      arm();
    },
    /** Host only: stop the alarm timer before the database closes. */
    stop() { clearTimeout(timer); },
  };
  arm();
  return state;
}

function hostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const HOST_VALUE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

function firstHeader(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value ?? "").split(",")[0].trim();
}

/** The origin the browser sees. `tailscale serve` rewrites Host to the upstream `127.0.0.1:<port>` and puts the
 *  public name in X-Forwarded-Host, so a request from a local proxy (loopback peer) is placed at that name; any
 *  other peer gets its Host header. Without this every cookie write and feed socket over `--expose tailscale`
 *  fails the same-origin check. */
export function originOf(headers: http.IncomingHttpHeaders, peer: string | undefined, base: string): string {
  const forwarded = peer && LOOPBACK_PEERS.has(peer) ? firstHeader(headers["x-forwarded-host"]) : "";
  const host = forwarded && HOST_VALUE.test(forwarded) ? forwarded : typeof headers.host === "string" ? headers.host.trim() : "";
  if (!host) return base;
  const proto = firstHeader(headers["x-forwarded-proto"]).toLowerCase() === "https" ? "https" : "http";
  try { return new URL(`${proto}://${host}`).origin; } catch { return base; }
}

function toRequest(req: http.IncomingMessage, base: string, signal?: AbortSignal): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(key, v);
  }
  const origin = originOf(req.headers, req.socket.remoteAddress, base);
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", origin);
  let body = method === "GET" || method === "HEAD" ? undefined : (Readable.toWeb(req) as ReadableStream<Uint8Array>);
  // Cancelling a Node request stream destroys the socket before the 408/413 can be sent.
  if (url.pathname === GITHUB_PATH && body) body = body.pipeThrough(new TransformStream(), { preventCancel: true });
  // `duplex` is required by Node's fetch for a streamed body and missing from the DOM RequestInit type.
  const init: RequestInit & { duplex: "half" } = { method, headers, body, signal, duplex: "half" };
  return new Request(url, init);
}

export interface HostOptions {
  local?: LocalEngine;
  credentials?: NodeJS.ProcessEnv;
  port: number;
  host: string;
  data: string;
  token?: string;
  /** The person the board works for: id (what agents write in `from=`), name, pronoun (he, she, they). */
  person?: { id: string; name: string; pronoun?: string; lang?: string };
  /** The paper's ablation switches, comma-separated (src/ablation.ts). */
  ablate?: string;
  /** The web client's files (scripts/web.mjs); default public/ beside dist/. */
  web?: string;
}

/** A file of the web client from disk, with an ETag so a phone over a tunnel does not fetch it again. */
function assetFrom(root: string) {
  return async (file: string, request: Request): Promise<Response> => {
    let decoded: string;
    try { decoded = decodeURIComponent(file); } catch { return new Response("bad request\n", { status: 400 }); }
    const full = path.resolve(root, "." + decoded);
    if (!full.startsWith(root + path.sep)) return new Response("not found\n", { status: 404 });
    let stat: fs.Stats;
    try { stat = fs.statSync(full); } catch { return new Response("not found\n", { status: 404 }); }
    if (!stat.isFile()) return new Response("not found\n", { status: 404 });
    const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    const headers = { "Content-Type": mimeOf(full), "Content-Length": String(stat.size), ETag: etag, "Cache-Control": "no-cache" };
    if (etagMatches(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });
    return new Response(request.method === "HEAD" ? null : fs.readFileSync(full), { headers });
  };
}

/** Starts swarmd on Node. Returns the server and the token clients must present. */
export function start(options: HostOptions): { server: http.Server; token: string; hub: Hub; close(signal?: string): Promise<void> } {
  const who = options.person ?? { id: "user", name: "the user", pronoun: "they" };
  setPerson(who.id, who.name, who.pronoun, who.lang);
  setAblation(options.ablate);
  fs.mkdirSync(options.data, { recursive: true });
  const tokenFile = path.join(options.data, "token");
  const credentials = options.credentials ?? process.env;
  let token = options.token ?? credentials.AGENTIX_TOKEN ?? (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "");
  if (!token) {
    token = crypto.randomBytes(24).toString("base64url");
    fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  }
  const db = new DatabaseSync(path.join(options.data, "hub.db"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000");
  const bucket = new DiskBucket(path.join(options.data, "state"));
  const apns = new NodeApns();
  const pluginKey = credentials.PLUGIN_KEY || token;
  const env = {
    STATE: bucket,
    APP_KEY: credentials.APP_KEY || credentials.HUB_KEY || token,
    HUB_KEY: credentials.HUB_KEY || token,
  };
  let hub!: Hub;
  const storage = hostState(db, () => hub);
  hub = new Hub(storage, {
    GITHUB_WEBHOOK_SECRET: credentials.GITHUB_WEBHOOK_SECRET,
    STATE: env.STATE, APNS: credentials.APNS, APNS_TOPIC: credentials.APNS_TOPIC, pushPost: apns.post,
  });
  // Preserve name/language set during first-run onboarding when restarted with default CLI person flags.
  const savedOnboarding = hub.appState.onboarding();
  if (who.name === "the user" && (savedOnboarding?.person_name || savedOnboarding?.person_lang)) {
    setPerson(
      who.id,
      savedOnboarding.person_name ?? who.name,
      who.pronoun,
      savedOnboarding.person_lang ?? who.lang,
    );
  }
  if (options.local) storage.stop();
  else storage.restoreAlarm();
  const base = `http://${hostForUrl(options.host)}:${options.port}`;
  const sockets = new WebSocketServer({ noServer: true });

  const root = path.resolve(options.web ?? path.join(typeof __dirname === "string" ? __dirname : process.cwd(), "..", "public"));
  const cards = localCards(hub.board);
  const site = { keys: [env.HUB_KEY, env.APP_KEY], asset: assetFrom(root) };

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p === GITHUB_PATH || hookPath.test(p)) return hub.fetch(request);
    const plugin = /^\/mcp\/([^/]+)$/.exec(p);
    if (plugin) {
      if (!matchesKey(plugin[1], [pluginKey])) return new Response("unauthorized\n", { status: 401 });
      url.pathname = "/mcp";
      return hub.fetch(new Request(url, request));
    }
    if (!isApi(p)) {
      return web(request, url, site);
    }
    if (p.startsWith("/__fs/")) return fsPage(request, env, url, (inner) => hub.fetch(inner));
    if (p.startsWith("/mcp/")) return new Response("not available on this host\n", { status: 404 });
    if (/^\/(state|exec|sync)\//.test(p)) return new Response(null, { status: 404 });
    const denied = authorizeApi(request, url, site.keys);
    if (denied) return denied;
    if (p === "/v1/drafts" || p === "/v1/artifact-state") return cards(request, p);
    if (request.method === "GET" && p === "/v1/events") return feedResponse(hub, url);
    return hardenResponse(p, await hub.fetch(request));
  };

  const safePath = (raw: string | undefined) => (raw ?? "/").split("?")[0].replace(/^\/(mcp|__fs)\/.*/, "/$1/…");

  const server = http.createServer((req, res) => {
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    const request = toRequest(req, base, controller.signal);
    const started = performance.now();
    handle(request)
      .then((answer) => {
        // Time to response creation, excluding compression, streaming and network transit.
        res.setHeader("Server-Timing", `hub;dur=${(performance.now() - started).toFixed(1)}`);
        if (!req.complete && new URL(request.url).pathname === GITHUB_PATH) res.setHeader("Connection", "close");
        return reply(res, answer);
      })
      .catch((e) => {
        console.error("request failed", req.method, safePath(req.url), e);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain", Vary: "Accept-Encoding" });
        res.end("internal error\n");
      });
  });

  // The app event feed is the only WebSocket endpoint.
  server.on("upgrade", (req, socket, head) => {
    try {
      const request = toRequest(req, base);
      const url = new URL(request.url);
      const status = url.pathname !== "/v1/events" ? 404
        : request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket" ? 400
        : authorizeApi(request, url, site.keys, true)?.status;
      if (status) {
        socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ""}\r\nConnection: close\r\n\r\n`);
        return;
      }
      sockets.handleUpgrade(req, socket, head, real => socketFeed(hub, url, real));
    } catch (e) {
      console.error("upgrade failed", safePath(req.url), e);
      socket.destroy();
    }
  });

  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  if (options.local) {
    const local = options.local;
    server.once("listening", () => {
      attach(hub, local);
      storage.restoreAlarm();
    });
  }
  server.listen(options.port, options.host);
  return {
    server,
    token,
    hub,
    async close(signal = "SIGTERM") {
      const stopped = new Promise<void>((done) => server.close(() => done()));
      const disconnected = new Promise<void>((done) => sockets.close(() => done()));
      for (const client of sockets.clients) client.close(1001, "Going Away");
      for (const feed of hub.feeds) feed.close(1001, "Going Away");
      const deadline = setTimeout(() => {
        for (const client of sockets.clients) client.terminate();
        server.closeAllConnections();
      }, 3000);
      await Promise.all([stopped, disconnected]);
      clearTimeout(deadline);
      storage.stop();
      await options.local?.shutdown(signal, signal !== "SIGUSR1");
      apns.close();
      bucket.close();
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();
    },
  };
}

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

if (typeof require !== "undefined" && require.main === module) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("usage: hub-node.cjs [--local [--runner-lock-fd FD]] [--port 41100] [--host 127.0.0.1] [--data ~/.agentix/hub] [--user id] [--name name] [--pronoun he|she|they] [--lang en|zh] [--ablate broadcast,fresh] [--web public-dir]");
    process.exit(0);
  }
  const data = arg("data", path.join(os.homedir(), ".agentix", "hub"));
  const options = {
    port: Number(arg("port", "41100")), host: arg("host", "127.0.0.1"), data,
    person: { id: arg("user", "user"), name: arg("name", "the user"), pronoun: arg("pronoun", "they"), lang: arg("lang", "en") },
    ablate: arg("ablate", ""),
    web: process.argv.includes("--web") ? arg("web", "") : undefined,
  };
  void launch(options).catch(error => {
    console.error("Hub startup failed", error);
    process.exit(1);
  });
}

async function launch(options: HostOptions) {
  const { data } = options;
  const flags = process.argv.filter(v => v === "--runner-lock-fd" || v.startsWith("--runner-lock-fd="));
  let lockFd: number | undefined;
  if (flags.length) {
    const value = arg("runner-lock-fd", "");
    lockFd = Number(value);
    if (!process.argv.includes("--local") || flags.length !== 1 || !/^\d+$/.test(value)
        || !Number.isSafeInteger(lockFd) || lockFd < 3) {
      throw new Error("Expected --local --runner-lock-fd FD with an inherited descriptor >= 3");
    }
  }
  if (process.argv.includes("--local")) {
    // Never hand the server's credentials to engine hosts or their child processes.
    const credentials: NodeJS.ProcessEnv = {};
    for (const name of ["AGENTIX_TOKEN", "HUB_KEY", "APP_KEY", "RUNNER_KEY", "PLUGIN_KEY", "GITHUB_WEBHOOK_SECRET", "APNS"]) {
      credentials[name] = process.env[name];
      delete process.env[name];
    }
    credentials.APNS_TOPIC = process.env.APNS_TOPIC;
    options.credentials = credentials;
    const file = path.resolve(__dirname, "../../runner-ts/dist/local.mjs");
    const runtime: { open(fd?: number): Promise<LocalEngine> } = await import(file);
    options.local = await runtime.open(lockFd);
  }
  const host = start(options);
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    host.close(signal).then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  if (options.local) process.on("SIGUSR1", shutdown);
  host.server.once("listening", () => {
    const address = host.server.address();
    const port = address && typeof address === "object" ? address.port : options.port;
    console.log(`swarmd listening on http://${hostForUrl(options.host)}:${port} (data ${data})`);
    const keys = options.credentials ?? process.env;
    if (!keys.AGENTIX_TOKEN && !keys.HUB_KEY) console.log(`token in ${path.join(data, "token")}`);
  });
}
