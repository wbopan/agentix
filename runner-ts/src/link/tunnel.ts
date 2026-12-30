// In-process HTTP/SSE tunnel and raw-deflate framing for Link.
// Extracted from link/index.ts to keep modules cohesive and under 1,000 LOC.

import { createDeflateRaw, deflateRawSync, constants as zlibConstants, type DeflateRaw } from "node:zlib";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import type WebSocket from "ws";
import { encodeHttpBody, type HubMessage, type RunnerMessage } from "@agentix/protocol";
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

const WINDOW_FRAMES = 8;
const CHUNK = 64 * 1024;
const SYNC_DEFLATE_LIMIT = 16 * 1024;

export function compressible(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0].trim().toLowerCase();
  return mime === "image/svg+xml" || !/^(?:(?:image|video|audio)\/|application\/(?:pdf|zip|gzip|x-gzip|x-7z-compressed|x-rar-compressed|zstd|epub\+zip)$)/.test(mime);
}

// bufferedAmount can't see the kernel or proxy queues. Limit large binary
// transfers together to eight outstanding frames on this connection. Small
// responses and SSE can pass while file transfers wait for Hub receipts.
export class TunnelWindow {
  private outstanding = 0;
  private waiters = new Set<() => void>();

  ack(): void {
    if (this.outstanding > 0) this.outstanding--;
    this.waiters.values().next().value?.();
  }

  async send(ws: WebSocket, id: number, data: Buffer, binary: boolean, z: boolean, bulk: boolean, signal: AbortSignal) {
    if (bulk) {
      await setImmediate();
      while (!signal.aborted && ws.readyState === ws.OPEN) {
        if (ws.bufferedAmount >= 4 * CHUNK) {
          await delay(5);
        } else if (binary && this.outstanding >= WINDOW_FRAMES) {
          await new Promise<void>(resolve => {
            const wake = () => {
              this.waiters.delete(wake);
              signal.removeEventListener("abort", wake);
              resolve();
            };
            this.waiters.add(wake);
            signal.addEventListener("abort", wake);
          });
        } else break;
      }
    }
    if (ws.readyState !== ws.OPEN) return;
    if (signal.aborted) {
      // An ACK may have selected us just before an abort in the same tick.
      // Pass unused credit on even when no more ACKs are in flight.
      if (binary && bulk && this.outstanding < WINDOW_FRAMES) this.waiters.values().next().value?.();
      return;
    }
    if (binary) {
      ws.send(encodeHttpBody(id, data, bulk));
      if (bulk) this.outstanding++;
    } else {
      ws.send(JSON.stringify({ type: "http_body", id, data: data.toString("base64"), ...(z ? { z: 1 } : {}) }));
    }
  }
}

export interface TunnelHost {
  readonly socket: WebSocket;
  readonly window: TunnelWindow;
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

  if (m.if_none_match) headers["if-none-match"] = m.if_none_match;
  const active = () => !ac.signal.aborted && !host.isHalted() && host.socket.readyState === host.socket.OPEN;
  let deflate: DeflateRaw | null = null;
  try {
    const res = await host.router.handle({
      viaHub: true,
      method: m.method,
      url: m.path,
      headers,
      body,
      signal: ac.signal,
    });
    if (!active()) return;

    const filteredHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (KEEP_HEADERS.has(k.toLowerCase())) filteredHeaders[k] = v;
    }
    const contentType = Object.entries(res.headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
    const isSse = contentType.startsWith("text/event-stream");
    const useDeflate = Boolean(m.z) && res.status !== 204 && res.status !== 304 && compressible(contentType);
    const bulk = !isSse && (!Buffer.isBuffer(res.body) || res.body.length > CHUNK);
    const sendBody = async (data: Buffer) => {
      for (let off = 0; off < data.length && active(); off += CHUNK) {
        await host.window.send(host.socket, m.id, data.subarray(off, off + CHUNK), !!m.binary, useDeflate, bulk, ac.signal);
      }
    };
    const sendCompressed = async (chunk: Buffer, syncFlush: boolean) => {
      if (!chunk.length || !active()) return;
      if (!useDeflate) return sendBody(chunk);
      deflate ??= createDeflateRaw({ level: 6 });
      await sendBody(await deflateChunk(deflate, chunk, syncFlush));
    };
    host.sendMessage({
      type: "http_head",
      id: m.id,
      status: res.status,
      headers: filteredHeaders,
      ...(useDeflate ? { z: 1 } : {}),
    });

    let recycleRespBody: Buffer | null = null;
    if (Buffer.isBuffer(res.body)) {
      if (isUserRecycle && res.status === 200) recycleRespBody = res.body;
      // Finish small buffered replies in the same turn as their headers.
      // A streaming deflater needs several callbacks between history reads.
      if (useDeflate && res.body.length <= SYNC_DEFLATE_LIMIT) {
        await sendBody(deflateRawSync(res.body));
      } else {
        for (let off = 0; off < res.body.length && active(); off += CHUNK) {
          await sendCompressed(res.body.subarray(off, Math.min(res.body.length, off + CHUNK)), false);
        }
      }
    } else if (isSse) {
      await pourSse(res.body, ac.signal, () => !active(), (data) => sendCompressed(data, true));
    } else {
      for await (const chunk of res.body) {
        if (!active()) break;
        await sendCompressed(chunk, false);
      }
    }

    if (deflate && active()) {
      const tail = await deflateFinish(deflate);
      if (tail.length && active()) {
        await sendBody(tail);
      }
    }

    if (active()) {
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
    if (active()) {
      host.sendMessage({ type: "http_end", id: m.id, error: `runner: ${e instanceof Error ? e.message : String(e)}` });
    }
  } finally {
    const d = deflate as DeflateRaw | null;
    if (d) { try { d.destroy(); } catch { /* ignore */ } }
    if (host.carrying.get(m.id) === ac) host.carrying.delete(m.id);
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
