// Proxy-aware fetch wrapper for Node 22: honors http_proxy / https_proxy / no_proxy (both cases) dynamically
// per request, matching Python's urllib.request proxy behavior without external dependencies or experimental flags.

import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";

const nativeFetch: typeof globalThis.fetch = globalThis.fetch.bind(globalThis);
let installed = false;

export function shouldBypassProxy(hostname: string, noProxyRaw = process.env.no_proxy || process.env.NO_PROXY || ""): boolean {
  if (!noProxyRaw.trim()) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  for (const raw of noProxyRaw.split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const pat = entry.replace(/:\d+$/, "");
    if (pat.startsWith(".")) {
      if (host === pat.slice(1) || host.endsWith(pat)) return true;
    } else if (host === pat || host.endsWith(`.${pat}`)) {
      return true;
    }
  }
  return false;
}

export function proxyForUrl(target: URL, env: NodeJS.ProcessEnv = process.env): URL | null {
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;
  if (shouldBypassProxy(target.hostname, env.no_proxy || env.NO_PROXY || "")) return null;
  const raw =
    target.protocol === "https:"
      ? env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY || ""
      : env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY || "";
  if (!raw.trim()) return null;
  try {
    const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u;
  } catch {
    return null;
  }
}

function proxyAuthHeader(proxy: URL): string | null {
  if (!proxy.username && !proxy.password) return null;
  const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(cred).toString("base64")}`;
}

function connectTunnel(proxy: URL, targetHost: string, targetPort: number, signal?: AbortSignal | null): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80);
    const sock: net.Socket =
      proxy.protocol === "https:"
        ? tls.connect({ host: proxy.hostname, port: proxyPort, servername: net.isIP(proxy.hostname) ? undefined : proxy.hostname })
        : net.connect({ host: proxy.hostname, port: proxyPort });
    let done = false;
    const finish = (err: Error | null) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        resolve(sock);
      }
    };
    const onAbort = () => finish(new Error("aborted"));
    if (signal) {
      if (signal.aborted) { finish(new Error("aborted")); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    sock.on("error", (e) => finish(e));
    sock.once("close", () => finish(new Error("proxy closed connection before CONNECT completed")));
    const onConnect = () => {
      const auth = proxyAuthHeader(proxy);
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        ...(auth ? [`Proxy-Authorization: ${auth}`] : []),
        "Proxy-Connection: Keep-Alive",
        "",
        "",
      ];
      sock.write(lines.join("\r\n"));
    };
    sock.once(proxy.protocol === "https:" ? "secureConnect" : "connect", onConnect);
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buf.length > 65536) {
          sock.off("data", onData);
          finish(new Error("proxy CONNECT header too large"));
        }
        return;
      }
      sock.off("data", onData);
      const statusLine = buf.subarray(0, end).toString("latin1").split("\r\n")[0] || "";
      const m = /^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine);
      if (!m || Number(m[1]) < 200 || Number(m[1]) >= 300) {
        finish(new Error(`proxy CONNECT failed: ${statusLine}`));
        return;
      }
      const leftover = buf.subarray(end + 4);
      if (leftover.length) sock.unshift(leftover);
      finish(null);
    };
    sock.on("data", onData);
  });
}

async function normalizeBody(body: RequestInit["body"] | null | undefined): Promise<Buffer | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof (body as Blob).arrayBuffer === "function") return Buffer.from(await (body as Blob).arrayBuffer());
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  return Buffer.from(String(body), "utf8");
}

async function sendProxied(target: URL, proxy: URL, init: RequestInit, redirectsLeft = 5): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  const headers: Record<string, string> = {};
  const inHeaders = new Headers(init.headers);
  inHeaders.forEach((v, k) => { headers[k] = v; });
  const bodyBuf = await normalizeBody(init.body ?? null);
  if (bodyBuf !== null && !inHeaders.has("content-length")) {
    headers["content-length"] = String(bodyBuf.length);
  }
  const signal = init.signal ?? null;

  let res: http.IncomingMessage;
  if (target.protocol === "https:") {
    const port = Number(target.port) || 443;
    const tunnel = await connectTunnel(proxy, target.hostname, port, signal);
    const tlsSock = tls.connect({ socket: tunnel, servername: net.isIP(target.hostname) ? undefined : target.hostname });
    res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        tlsSock.destroy();
        reject(e);
      };
      tlsSock.once("error", fail);
      // Use http.request with our already-established TLSSocket (and omit `agent`, because `agent: false`
      // makes Node construct a fresh Agent that ignores `options.createConnection` and dials target directly).
      // Send `connection: "close"` so the single-use CONNECT tunnel closes cleanly instead of lingering in globalAgent.
      const req = http.request(
        {
          host: target.hostname,
          port,
          path: `${target.pathname}${target.search}`,
          method,
          headers: { connection: "close", ...headers, host: target.host },
          createConnection: () => tlsSock,
          signal: signal ?? undefined,
        },
        (r) => {
          if (settled) return;
          settled = true;
          resolve(r);
        },
      );
      req.on("error", fail);
      if (bodyBuf !== null) req.write(bodyBuf);
      req.end();
    });
  } else {
    const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80);
    const auth = proxyAuthHeader(proxy);
    const reqHeaders: Record<string, string> = { host: target.host, ...headers };
    if (auth) reqHeaders["proxy-authorization"] = auth;
    const mod = proxy.protocol === "https:" ? https : http;
    res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = mod.request(
        {
          host: proxy.hostname,
          port: proxyPort,
          path: target.href,
          method,
          headers: reqHeaders,
          agent: false,
          signal: signal ?? undefined,
        },
        resolve,
      );
      req.on("error", reject);
      if (bodyBuf !== null) req.write(bodyBuf);
      req.end();
    });
  }

  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => resolve());
    res.on("error", reject);
  });
  if (target.protocol === "https:") res.socket?.destroy();

  const status = res.statusCode ?? 502;
  const respHeaders = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) { for (const one of v) respHeaders.append(k, one); }
    else respHeaders.set(k, v);
  }

  if (
    init.redirect !== "manual" &&
    redirectsLeft > 0 &&
    [301, 302, 303, 307, 308].includes(status) &&
    respHeaders.has("location")
  ) {
    const nextUrl = new URL(respHeaders.get("location")!, target);
    const nextMethod = status === 303 || ((status === 301 || status === 302) && method === "POST") ? "GET" : method;
    const nextInit: RequestInit = {
      ...init,
      method: nextMethod,
      body: nextMethod === "GET" ? undefined : init.body,
    };
    return proxyFetch(nextUrl, nextInit, redirectsLeft - 1);
  }

  const noBody = status === 204 || status === 205 || status === 304 || method === "HEAD";
  return new Response(noBody ? null : Buffer.concat(chunks), {
    status,
    statusText: res.statusMessage || "",
    headers: respHeaders,
  });
}

export async function proxyFetch(input: string | URL | Request, init?: RequestInit, redirectsLeft = 5): Promise<Response> {
  let urlStr: string;
  let mergedInit: RequestInit = init ? { ...init } : {};
  if (input instanceof Request) {
    urlStr = input.url;
    mergedInit = {
      method: input.method,
      headers: input.headers,
      body: input.body ? Buffer.from(await input.arrayBuffer()) : undefined,
      signal: input.signal,
      redirect: input.redirect,
      ...init,
    };
  } else {
    urlStr = input instanceof URL ? input.href : String(input);
  }
  let target: URL;
  try {
    target = new URL(urlStr);
  } catch {
    return nativeFetch(input, init);
  }
  const proxy = proxyForUrl(target);
  if (!proxy) return nativeFetch(input, init);
  return sendProxied(target, proxy, mergedInit, redirectsLeft);
}

/** Installs `proxyFetch` as `globalThis.fetch` once so all runner HTTP clients honor http_proxy/https_proxy/no_proxy. */
export function installEnvProxyFetch(): void {
  if (installed) return;
  installed = true;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => proxyFetch(input, init)) as typeof globalThis.fetch;
}
