// swarmd on Node: the same Hub object that runs as a Cloudflare Durable Object, hosted by one Node process.
//
// The Hub only uses a small part of the Durable Object runtime: SQLite (`ctx.storage.sql`), one alarm, WebSockets it
// accepts with tags (dispatched back to `webSocketMessage`/`webSocketClose`), a ping/pong auto-response and
// `WebSocketPair` with 101 responses. This file supplies exactly that, so `hub.ts` and `board.ts` run unchanged:
// one process with local SQLite for the board and object store. APNs is optional.
//
//   node dist/hub-node.cjs [--port 41100] [--host 127.0.0.1] [--data ~/.agentix/hub] [--user id --name Name --pronoun they]
//
// By default one token (AGENTIX_TOKEN, or `<data>/token`, created on first start) stands in for the Worker's keys: runners,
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
import { WebSocketServer, type WebSocket as NodeSocket } from "ws";
import { ensureAlarm, restoreAlarm, sqlOver } from "./node-db";
import { localCards } from "./local-cards";
import { Hub } from "./hub";
import { feedResponse } from "./feed";
import { setPerson } from "./text";
import { setAblation } from "./ablation";
import { authorizeApi, isApi, matchesKey, web } from "./web";
import { fsPage, hardenResponse, mimeOf } from "./fspage";
import { state } from "./state";
import { DiskBucket, StaleArchive } from "./disk-bucket";
import { NodeApns } from "./node-apns";
import type { LocalEngine } from "@agentix/protocol";
import { attach } from "./hub/local";
import { FEED } from "./hub/base";

/** What a pair end's listeners get: `data` on a message, `code` and `reason` on a close. */
type PairEvent = { data?: string | ArrayBuffer; code?: number; reason?: string };
type Listener = (event: PairEvent) => void;
const OPEN = 1;
const CLOSED = 3;

/** One end of an in-process `WebSocketPair`. What one end sends, the other end receives. */
class PairEnd {
  peer!: PairEnd;
  readyState = OPEN;
  private attachment: unknown = null;
  private listeners = new Map<string, Listener[]>();
  /** Set by `acceptWebSocket` on the end the Hub keeps: where its incoming messages and remote close go. */
  onMessage?: (data: string | ArrayBuffer) => void;
  onRemoteClose?: (code: number, reason: string) => void;

  private accepted = false;
  private early: (string | ArrayBuffer)[] = [];

  /** As in Workers, what arrives before `accept()` waits, and is handed over once listeners can be attached. */
  accept(): void {
    if (this.accepted) return;
    this.accepted = true;
    queueMicrotask(() => {
      for (const data of this.early.splice(0)) this.emit("message", { data });
    });
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  private emit(type: string, event: PairEvent): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: string | ArrayBuffer): void {
    if (this.readyState !== OPEN) throw new Error("WebSocket is closed");
    this.peer.receive(data);
  }
  private receive(data: string | ArrayBuffer): void {
    if (this.readyState !== OPEN) return;
    if (this.onMessage) this.onMessage(data);
    else if (this.accepted) this.emit("message", { data });
    else this.early.push(data);
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.emit("close", { code, reason });
    this.peer.closedByPeer(code, reason);
  }
  private closedByPeer(code: number, reason: string): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.emit("close", { code, reason });
    this.onRemoteClose?.(code, reason);
  }
  serializeAttachment(value: unknown): void {
    this.attachment = value === undefined ? undefined : structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

// Where this host meets the Workers types the Hub is written against: a Node Request for a Workers one, a pair end
// for a Workers WebSocket, and the end a 101 answer carries back.
const asWorkerRequest = (request: Request) => request as unknown as Parameters<Hub["fetch"]>[0];
const asWorkerSocket = (ws: PairEnd) => ws as unknown as WebSocket;
const upgradedEnd = (answer: Response) => (answer as Response & { webSocket?: unknown }).webSocket as PairEnd | null ?? null;

function installRuntime(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  g.WebSocketPair ??= function WebSocketPair() {
    const a = new PairEnd();
    const b = new PairEnd();
    a.peer = b;
    b.peer = a;
    return { 0: a, 1: b };
  };
  g.WebSocketRequestResponsePair ??= class {
    constructor(public request: string, public response: string) {}
  };
  // Node's Response refuses status 101. A 101 here only carries the client end of a pair back to this host.
  const Base = g.Response as typeof Response & { agentix?: boolean };
  if (!Base.agentix) {
    class HostResponse extends Base {
      static agentix = true;
      private upgraded?: { webSocket: PairEnd };
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: PairEnd }) {
        const upgrade = init?.status === 101;
        super(body, upgrade ? { ...init, status: 200 } : init);
        if (upgrade) this.upgraded = { webSocket: init!.webSocket! };
      }
      get status(): number {
        return this.upgraded ? 101 : super.status;
      }
      get webSocket(): WebSocket | null {
        return this.upgraded ? asWorkerSocket(this.upgraded.webSocket) : null;
      }
    }
    g.Response = HostResponse;
  }
}

/** The Durable Object state the Hub sees: storage, tagged WebSockets, auto-response, waitUntil. */
export function hostState(db: DatabaseSync, getHub: () => Pick<Hub, "alarm" | "webSocketMessage" | "webSocketClose">) {
  const sql = sqlOver(db);
  ensureAlarm(db);
  const sockets: { ws: PairEnd; tags: string[]; pong: Date | null }[] = [];
  let auto: { request: string; response: string } | null = null;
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

  const drop = (ws: PairEnd): void => {
    const i = sockets.findIndex((s) => s.ws === ws);
    if (i >= 0) sockets.splice(i, 1);
  };

  const state = {
    storage: {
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
    },
    setWebSocketAutoResponse(pair: { request: string; response: string }) { auto = pair; },
    acceptWebSocket(ws: PairEnd, tags: string[] = []) {
      const entry = { ws, tags, pong: null as Date | null };
      sockets.push(entry);
      ws.onMessage = (data) => {
        if (auto && data === auto.request) {
          entry.pong = new Date();
          try { ws.send(auto.response); } catch { /* closed */ }
          return;
        }
        try {
          getHub().webSocketMessage(asWorkerSocket(ws), data);
        } catch (e) {
          console.error("webSocketMessage failed", e);
        }
      };
      ws.onRemoteClose = () => {
        // The close handler still needs the tags to distinguish a feed from the default runner.
        try { getHub().webSocketClose(asWorkerSocket(ws)); } catch (e) { console.error("webSocketClose failed", e); }
        finally { drop(ws); }
      };
      // The Hub closing its own end: forget it without telling the Hub, as the Workers runtime does.
      const close = ws.close.bind(ws);
      ws.close = (code?: number, reason?: string) => {
        if (ws.readyState !== CLOSED) drop(ws);
        close(code, reason);
      };
    },
    getWebSockets(tag?: string) {
      return sockets.filter((s) => s.ws.readyState === OPEN && (!tag || s.tags.includes(tag))).map((s) => s.ws);
    },
    getTags(ws: PairEnd) { return sockets.find((s) => s.ws === ws)?.tags ?? []; },
    getWebSocketAutoResponseTimestamp(ws: PairEnd) { return sockets.find((s) => s.ws === ws)?.pong ?? null; },
    waitUntil(promise: Promise<unknown>) { promise.catch((e) => console.error("waitUntil failed", e)); },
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

/** Joins a real WebSocket from the network to the client end the Hub handed back. */
function bridge(real: NodeSocket, end: PairEnd): void {
  end.addEventListener("message", (event) => {
    if (real.readyState === real.OPEN && event.data !== undefined) real.send(event.data);
  });
  end.addEventListener("close", (event) => {
    if (real.readyState === real.OPEN || real.readyState === real.CONNECTING) real.close(event.code ?? 1000, event.reason ?? "");
  });
  real.on("message", (data, isBinary) => {
    if (end.readyState !== OPEN) return;
    const payload = isBinary ? new Uint8Array(data as Buffer).buffer : data.toString();
    try { end.send(payload); } catch { /* closed */ }
  });
  real.on("close", (code, reason) => end.close(code || 1000, reason.toString()));
  real.on("error", () => end.close(1011, "error"));
  end.accept();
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

async function reply(res: http.ServerResponse, answer: Response): Promise<void> {
  const headers: Record<string, string> = {};
  // The Hub rewrites some runner answers (a conversation's page, src/hub.ts) and keeps the runner's Content-Length,
  // which Workers ignores; here Node would cut the body short or the browser would refuse it. Node counts it itself.
  answer.headers.forEach((value, key) => { if (key !== "content-length") headers[key] = value; });
  res.writeHead(answer.status, headers);
  if (!answer.body) return void res.end();
  const stream = Readable.fromWeb(answer.body as import("node:stream/web").ReadableStream<Uint8Array>);
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.end());
  stream.pipe(res);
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
    const headers = { "Content-Type": mimeOf(full), ETag: etag, "Cache-Control": "no-cache" };
    if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
    return new Response(request.method === "HEAD" ? null : fs.readFileSync(full), { headers });
  };
}

/** Starts swarmd on Node. Returns the server and the token clients must present. */
export function start(options: HostOptions): { server: http.Server; token: string; hub: Hub; close(signal?: string): Promise<void> } {
  installRuntime();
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
  const runnerKey = credentials.RUNNER_KEY || token;
  const pluginKey = credentials.PLUGIN_KEY || token;
  const env = {
    STATE: bucket as unknown as R2Bucket,
    APP_KEY: credentials.APP_KEY || credentials.HUB_KEY || token,
    HUB_KEY: credentials.HUB_KEY || token,
  };
  let hub!: Hub;
  const ctx = hostState(db, () => hub);
  hub = new Hub(ctx as unknown as ConstructorParameters<typeof Hub>[0], {
    GITHUB_WEBHOOK_SECRET: credentials.GITHUB_WEBHOOK_SECRET,
    STATE: env.STATE, APNS: credentials.APNS, APNS_TOPIC: credentials.APNS_TOPIC, pushPost: apns.post,
  });
  if (options.local) ctx.stop();
  else ctx.restoreAlarm();
  const base = `http://${hostForUrl(options.host)}:${options.port}`;
  const sockets = new WebSocketServer({ noServer: true });

  const root = path.resolve(options.web ?? path.join(typeof __dirname === "string" ? __dirname : process.cwd(), "..", "public"));
  const cards = localCards(hub.board);
  const site = { keys: [env.HUB_KEY, env.APP_KEY], asset: assetFrom(root) };

  const handle = async (request: Request, upgrading: boolean): Promise<Response> => {
    const url = new URL(request.url);
    const p = url.pathname;
    if ((p === GITHUB_PATH || hookPath.test(p)) && !upgrading) return hub.fetch(asWorkerRequest(request));
    const plugin = /^\/mcp\/([^/]+)$/.exec(p);
    if (plugin) {
      if (upgrading) return new Response("bad request\n", { status: 400 });
      if (!matchesKey(plugin[1], [pluginKey])) return new Response("unauthorized\n", { status: 401 });
      url.pathname = "/mcp";
      return hub.fetch(asWorkerRequest(new Request(url, request)));
    }
    if (!isApi(p)) {
      if (upgrading) return new Response("bad request\n", { status: 400 });
      return web(request, url, site);
    }
    if (p.startsWith("/__fs/") && !upgrading) return fsPage(request, env, url, (inner) => hub.fetch(asWorkerRequest(inner)));
    if (p.startsWith("/__fs/") || p.startsWith("/mcp/")) return new Response("not available on this host\n", { status: 404 });
    const runnerPath = p.startsWith("/exec/") || p.startsWith("/sync/") || p.startsWith("/state/");
    if (options.local && runnerPath) return new Response(null, { status: 404 });
    const denied = authorizeApi(request, url, runnerPath ? [runnerKey] : site.keys, { allowCookie: !runnerPath, isUpgrade: upgrading });
    if (denied) return denied;
    if (!upgrading && (p === "/v1/drafts" || p === "/v1/artifact-state")) return cards(request, p);
    if (p.startsWith("/exec/") && !upgrading) return new Response("websocket upgrade required\n", { status: 400 });
    if (request.method === "GET" && p === "/v1/events") {
      // Only a real WebSocket upgrade takes the Hub's feed socket directly (a plain HTTP request with a spoofed
      // Upgrade header must not return 101 and leak a FEED socket).
      if (upgrading && request.headers.get("Upgrade")?.toLowerCase() === "websocket") return hub.fetch(asWorkerRequest(request));
      if (upgrading) return new Response("bad request\n", { status: 400 });
      const headers = new Headers(request.headers);
      headers.set("Upgrade", "websocket");
      const answer = await hub.fetch(asWorkerRequest(new Request(url, { headers })));
      const end = upgradedEnd(answer);
      return end ? feedResponse(end) : answer;
    }
    if (upgrading && !p.startsWith("/exec/")) return new Response("bad request\n", { status: 400 });
    if (p.startsWith("/state/")) {
      try { return await state(request, env, p); }
      catch (e) {
        if (e instanceof StaleArchive) return Response.json({ error: e.message, version: e.version }, { status: 409 });
        throw e;
      }
    }
    return hardenResponse(p, await hub.fetch(asWorkerRequest(request)));
  };

  const safePath = (raw: string | undefined) => (raw ?? "/").split("?")[0].replace(/^\/(mcp|__fs)\/.*/, "/$1/…");

  const server = http.createServer((req, res) => {
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    const request = toRequest(req, base, controller.signal);
    handle(request, false)
      .then((answer) => {
        if (!req.complete && new URL(request.url).pathname === GITHUB_PATH) res.setHeader("Connection", "close");
        return reply(res, answer);
      })
      .catch((e) => {
        console.error("request failed", req.method, safePath(req.url), e);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("internal error\n");
      });
  });

  // Runners dial /exec/<machine> and web clients dial /v1/events: the Hub accepts its end of a pair, this side joins it to the network.
  server.on("upgrade", (req, socket, head) => {
    const request = toRequest(req, base);
    handle(request, true)
      .then((answer) => {
        const end = upgradedEnd(answer);
        if (answer.status !== 101 || !end) {
          socket.end(`HTTP/1.1 ${answer.status} ${http.STATUS_CODES[answer.status] ?? ""}\r\nConnection: close\r\n\r\n`);
          return;
        }
        sockets.handleUpgrade(req, socket, head, (real) => bridge(real, end));
      })
      .catch((e) => {
        console.error("upgrade failed", safePath(req.url), e);
        socket.destroy();
      });
  });

  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  if (options.local) {
    const local = options.local;
    server.once("listening", () => {
      attach(hub, local);
      ctx.restoreAlarm();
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
      for (const feed of ctx.getWebSockets(FEED)) feed.close(1001, "Going Away");
      const deadline = setTimeout(() => {
        for (const client of sockets.clients) client.terminate();
        server.closeAllConnections();
      }, 3000);
      await Promise.all([stopped, disconnected]);
      clearTimeout(deadline);
      ctx.stop();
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
