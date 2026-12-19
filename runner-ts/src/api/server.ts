// The localhost listener (127.0.0.1:$RUNNER_PORT). The app reaches the runner through the hub tunnel, which calls the
// router in process; this listener serves local tools (the headless CLI, health checks of a deployment) and tests.

import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { ApiRequest, ApiResponse, HttpError } from "./http";

export const MAX_BODY_BYTES = 25 * 1024 * 1024;
const BODY_READ_TIMEOUT_MS = 30_000;

export function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<Buffer> {
  const declared = req.headers["content-length"];
  if (declared !== undefined && (!/^\d+$/.test(declared))) return Promise.reject(new HttpError(400, "invalid Content-Length"));
  if (declared !== undefined && Number(declared) > max) return Promise.reject(new HttpError(413, `request body too large (max ${max} bytes)`));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => { reject(new HttpError(408, "request body read timed out")); req.destroy(); }, BODY_READ_TIMEOUT_MS);
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) { clearTimeout(timer); reject(new HttpError(413, `request body too large (max ${max} bytes)`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

export async function writeResponse(res: ServerResponse, r: ApiResponse, signal: AbortSignal): Promise<void> {
  if (Buffer.isBuffer(r.body)) {
    res.writeHead(r.status, { ...r.headers, "Content-Length": String(r.body.length) });
    res.end(r.body);
    return;
  }
  res.writeHead(r.status, r.headers);
  res.flushHeaders();
  try {
    for await (const chunk of r.body) {
      if (signal.aborted) break;
      if (!res.write(chunk)) await new Promise<void>((ok) => { res.once("drain", ok); res.once("close", ok); });
    }
  } finally { res.end(); }
}

export type ApiHandler = (req: ApiRequest) => Promise<ApiResponse>;

export function listen(handle: ApiHandler, port: number, host = "127.0.0.1"): Promise<Server> {
  const server = createServer(async (req, res) => {
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    let body: Buffer;
    try {
      body = req.method === "GET" || req.method === "HEAD" ? Buffer.alloc(0) : await readBody(req, req.url?.startsWith("/v1/asr/recordings/") ? 64 * 1024 * 1024 : MAX_BODY_BYTES);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      const out = Buffer.from(JSON.stringify({ error: String((e as Error).message) }));
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(out.length), Connection: "close" });
      res.end(out);
      return;
    }
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
    const r = await handle({ method: req.method || "GET", url: req.url || "/", headers, body, signal: ac.signal });
    await writeResponse(res, r, ac.signal).catch(() => res.destroy());
  });
  server.keepAliveTimeout = 5_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host, backlog: 511 }, () => { server.off("error", reject); resolve(server); });
  });
}
