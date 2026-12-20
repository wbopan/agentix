// In-process HTTP/SSE tunnel, raw-deflate framing, and HTTP CONNECT proxy helpers for Link.
// Extracted from link/index.ts to keep modules cohesive and under 1,000 LOC.

import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { createDeflateRaw, constants as zlibConstants, type DeflateRaw } from "node:zlib";
import { type HubMessage, type RunnerMessage } from "@agentix/protocol";
import { type Router } from "../api/router";

const SSE_BATCH_MS = 500;
const KEEPALIVE_RE = /^(?:(?::|retry:)[^\n]*\n)+\n/gm;

export const KEEP_HEADERS = new Set([
  "content-type",
  "cache-control",
  "content-disposition",
  "etag",
  "last-modified",
  "accept-ranges",
  "content-range",
  "content-length",
  "location",
]);

export function proxyFor(host: string): { host: string; port: number } | null {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (!raw) return null;
  const noProxy = (process.env.no_proxy || process.env.NO_PROXY || "").split(",");
  for (const item of noProxy) {
    const entry = item.trim().replace(/^\.+/, "");
    if (entry && (host === entry || host.endsWith("." + entry))) return null;
  }
  try {
    const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
    return { host: u.hostname, port: Number(u.port) || 8080 };
  } catch {
    return null;
  }
}

export function connectViaProxy(
  proxy: { host: string; port: number },
  targetHost: string,
  targetPort: number,
  secure: boolean,
  timeoutMs = 20_000,
): Promise<import("node:stream").Duplex> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(proxy.port, proxy.host);
    let stream = sock;
    let head = Buffer.alloc(0);
    const fail = (error: Error) => {
      clearTimeout(timer);
      stream.destroy();
      reject(error);
    };
    const closed = () => fail(new Error("proxy closed during handshake"));
    const timer = setTimeout(() => fail(new Error("proxy CONNECT timed out")), timeoutMs);
    const watch = () => {
      stream.once("error", fail);
      stream.once("end", closed);
      stream.once("close", closed);
    };
    const unwatch = () => {
      stream.off("error", fail);
      stream.off("end", closed);
      stream.off("close", closed);
    };
    const ready = () => {
      clearTimeout(timer);
      unwatch();
      resolve(stream);
    };
    watch();
    sock.once("connect", () => {
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx < 0) return;
      sock.off("data", onData);

      const statusLine = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      if (!(`${statusLine} `).includes(" 200 ")) {
        fail(new Error(`proxy refused: ${statusLine}`));
        return;
      }
      if (secure) {
        unwatch();
        stream = tlsConnect({ socket: sock, servername: targetHost });
        watch();
        stream.once("secureConnect", ready);
      } else {
        ready();
      }
    };
    sock.on("data", onData);
  });
}

export function deflateChunk(d: DeflateRaw, data: Buffer, syncFlush: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (c: Buffer) => chunks.push(c);
    const onErr = (e: Error) => {
      d.off("data", onData);
      reject(e);
    };
    d.on("data", onData);
    d.once("error", onErr);
    const finish = () => {
      d.off("data", onData);
      d.off("error", onErr);
      resolve(Buffer.concat(chunks));
    };
    if (syncFlush) {
      d.write(data, () => d.flush(zlibConstants.Z_SYNC_FLUSH, finish));
    } else {
      d.write(data, finish);
    }
  });
}

export function deflateFinish(d: DeflateRaw): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    d.on("data", (c: Buffer) => chunks.push(c));
    d.once("error", reject);
    d.once("end", () => resolve(Buffer.concat(chunks)));
    d.end();
  });
}

export interface TunnelHost {
  readonly router: Router;
  readonly carrying: Map<number, AbortController>;
  isHalted(): boolean;
  sendMessage(msg: RunnerMessage): void;
  adoptRecycledSession(sid: string): void;
}

export async function runTunnelRequest(
  host: TunnelHost,
  m: Extract<HubMessage, { type: "http" }>,
  body: Buffer,
): Promise<void> {
  if (host.isHalted()) return;
  const ac = new AbortController();
  host.carrying.set(m.id, ac);

  let isUserRecycle = false;
  if (m.method === "POST" && m.path === "/v1/sessions" && body.length) {
    try {
      const parsed = JSON.parse(body.toString("utf8"));
      isUserRecycle = Boolean(parsed && typeof parsed === "object" && parsed.recycle_from);
    } catch { /* ignore */ }
  }

  const headers: Record<string, string | undefined> = {};
  if (body.length) headers["content-type"] = m.content_type || "application/json";
  if (m.range) headers.range = String(m.range);

  const useDeflate = Boolean(m.z);
  let deflate: DeflateRaw | null = null;
  const sendCompressed = async (chunk: Buffer, syncFlush: boolean) => {
    if (!chunk.length || ac.signal.aborted || host.isHalted()) return;
    if (!useDeflate) {
      host.sendMessage({ type: "http_body", id: m.id, data: chunk.toString("base64") });
      return;
    }
    if (!deflate) deflate = createDeflateRaw({ level: 6 });
    const out = await deflateChunk(deflate, chunk, syncFlush);
    if (out.length && !ac.signal.aborted && !host.isHalted()) {
      host.sendMessage({ type: "http_body", id: m.id, data: out.toString("base64"), z: 1 });
    }
  };

  try {
    const res = await host.router.handle({
      method: m.method,
      url: m.path,
      headers,
      body,
      signal: ac.signal,
    });
    if (ac.signal.aborted || host.isHalted()) return;

    const filteredHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (KEEP_HEADERS.has(k.toLowerCase())) filteredHeaders[k] = v;
    }
    host.sendMessage({
      type: "http_head",
      id: m.id,
      status: res.status,
      headers: filteredHeaders,
      ...(useDeflate ? { z: 1 } : {}),
    });

    const isSse = Object.entries(res.headers).some(
      ([k, v]) => k.toLowerCase() === "content-type" && v.startsWith("text/event-stream"),
    );

    let recycleRespBody: Buffer | null = null;
    if (Buffer.isBuffer(res.body)) {
      if (isUserRecycle && res.status === 200) recycleRespBody = res.body;
      const CHUNK = 256 * 1024;
      for (let off = 0; off < res.body.length && !ac.signal.aborted && !host.isHalted(); off += CHUNK) {
        await sendCompressed(res.body.subarray(off, Math.min(res.body.length, off + CHUNK)), false);
      }
    } else if (isSse) {
      await pourSse(res.body, ac.signal, () => host.isHalted(), (data) => sendCompressed(data, true));
    } else {
      for await (const chunk of res.body) {
        if (ac.signal.aborted || host.isHalted()) break;
        await sendCompressed(chunk, false);
      }
    }

    if (deflate && !ac.signal.aborted && !host.isHalted()) {
      const tail = await deflateFinish(deflate);
      if (tail.length && !ac.signal.aborted && !host.isHalted()) {
        host.sendMessage({ type: "http_body", id: m.id, data: tail.toString("base64"), z: 1 });
      }
    }

    if (!ac.signal.aborted && !host.isHalted()) {
      host.sendMessage({ type: "http_end", id: m.id });
      if (recycleRespBody) {
        try {
          const made = JSON.parse(recycleRespBody.toString("utf8"));
          const newSid = made?.session?.id;
          if (typeof newSid === "string" && newSid) host.adoptRecycledSession(newSid);
        } catch { /* ignore */ }
      }
    }
  } catch (e: unknown) {
    if (!ac.signal.aborted && !host.isHalted()) {
      host.sendMessage({ type: "http_end", id: m.id, error: `runner: ${e instanceof Error ? e.message : String(e)}` });
    }
  } finally {
    const d = deflate as DeflateRaw | null;
    if (d) { try { d.destroy(); } catch { /* ignore */ } }
    host.carrying.delete(m.id);
  }
}

async function pourSse(
  stream: AsyncIterable<Buffer>,
  signal: AbortSignal,
  isHalted: () => boolean,
  send: (data: Buffer) => Promise<void>,
): Promise<void> {
  let pending: Buffer[] = [];
  let timer: NodeJS.Timeout | null = null;
  let flushing: Promise<void> = Promise.resolve();

  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!pending.length) return;
    const merged = Buffer.concat(pending).toString("utf8").replace(KEEPALIVE_RE, "");
    pending = [];
    if (merged && !signal.aborted && !isHalted()) {
      flushing = flushing.then(() => send(Buffer.from(merged, "utf8")));
    }
  };

  try {
    for await (const chunk of stream) {
      if (signal.aborted || isHalted()) break;
      if (!chunk.length) continue;
      pending.push(chunk);
      if (!timer) {
        timer = setTimeout(flush, SSE_BATCH_MS);
        timer.unref?.();
      }
    }
  } finally {
    flush();
    await flushing;
  }
}
