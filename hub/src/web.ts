// The web client, served by src/node.ts: the shell
// (../web: a sidebar of channels, the Wiki and the agents, with a composer) at the root and the app's own pages
// (the transcript, Channels and the Wiki, ../ios/Swarm/Web) under /app/. scripts/web.mjs builds both into public/.
//
// Signing in: the address `/?token=<key>` (what `agentix up --expose` prints as a QR code) or the form on the
// sign-in page sets an HttpOnly cookie holding the key and drops the key from the address. The same cookie then
// reaches /v1 and /api, so the pages call the hub as the app does with its bearer token. A wrong key answers 401.
// Write requests and WebSocket upgrades authenticated by the cookie require a matching same-origin Origin header
// (and Sec-Fetch-Site: same-origin when present) to prevent same-site CSRF and CSWSH.

import { matchLang, translate } from "@agentix/protocol";
import { catalogs } from "./locales";
import { person } from "./text";

export const WEB_COOKIE = "agentix_web";
// Browsers keep a cookie at most 400 days.
const COOKIE_SECONDS = 400 * 86400;
// Keep retired API prefixes out of the web client fallback.
const API = ["/v1/", "/api/", "/mcp/", "/exec/", "/sync/", "/state/", "/__fs/"];
// What a browser fetches without the cookie: the install icons (manifest is handled separately below).
const OPEN = new Set(["/icon.svg", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"]);

const UTF8 = new TextEncoder();

export interface WebHost {
  /** The app and hub keys, or the shared token on a single-key host. */
  keys: string[];
  /** A file of public/ by its path ("/index.html"), 404 when there is none. */
  asset(path: string, request: Request): Promise<Response>;
}

export const isApi = (path: string): boolean => API.some((prefix) => path.startsWith(prefix));

/** Constant-time string comparison over UTF-8 bytes. */
export function safeEqual(a: string, b: string): boolean {
  const ab = UTF8.encode(a);
  const bb = UTF8.encode(b);
  const max = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < max; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

/** Whether `candidate` matches any non-empty key in `keys` in constant time. */
export function matchesKey(candidate: string, keys: readonly string[]): boolean {
  if (!candidate) return false;
  let matched = false;
  for (const key of keys) {
    if (key && safeEqual(candidate, key)) matched = true;
  }
  return matched;
}

export function cookieOf(request: Request, name = WEB_COOKIE): string {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ""; }
    }
  }
  return "";
}

/** Bearer token from the Authorization header, or "" when absent. */
export function bearerOf(request: Request): string {
  const auth = request.headers.get("Authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

/** The key a request carries: its bearer token, else the web client's cookie. */
export function keyOf(request: Request): string {
  return bearerOf(request) || cookieOf(request);
}

function secure(request: Request, url: URL): boolean {
  const proto = (request.headers.get("X-Forwarded-Proto") ?? "").split(",")[0].trim().toLowerCase();
  return url.protocol === "https:" || proto === "https";
}

function expectedOrigin(request: Request, url: URL): string {
  return secure(request, url) && url.protocol === "http:" ? `https://${url.host}` : url.origin;
}

/** Strict same-origin check for cookie-authenticated writes, WebSocket upgrades and logout. */
export function sameOrigin(request: Request, url: URL): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site.toLowerCase() !== "same-origin") return false;
  const origin = request.headers.get("Origin");
  if (!origin || origin === "null") return false;
  return origin === expectedOrigin(request, url);
}

/** Authorizes an API request. Returns null when allowed, or a 401/403 Response when refused.
 *  Cookie-authenticated writes and WebSocket upgrades must pass `sameOrigin`. */
export function authorizeApi(
  request: Request,
  url: URL,
  keys: readonly string[],
  isUpgrade = false,
): Response | null {
  const bearer = bearerOf(request);
  if (bearer) {
    return matchesKey(bearer, keys) ? null : new Response("unauthorized\n", { status: 401 });
  }
  if (!matchesKey(cookieOf(request), keys)) return new Response("unauthorized\n", { status: 401 });
  const write = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
  const ws = isUpgrade || request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if ((write || ws) && !sameOrigin(request, url)) return new Response("forbidden\n", { status: 403 });
  return null;
}

function signIn(request: Request, url: URL, key: string, to: string): Response {
  const flags = `Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; SameSite=Lax${secure(request, url) ? "; Secure" : ""}`;
  return new Response(null, {
    status: 303,
    headers: { Location: to, "Cache-Control": "no-store", "Set-Cookie": `${WEB_COOKIE}=${encodeURIComponent(key)}; ${flags}` },
  });
}

/** The sign-in page in the chosen language, else the browser's. Its `{{English}}` holes are keys in `locales/*.json`. */
async function signInPage(host: WebHost, request: Request, url: URL, failed: boolean): Promise<Response> {
  // Always fetch /login.html with a clean GET (no POST method or conditional headers that Assets would reject or 304).
  const page = await host.asset("/login.html", new Request(new URL("/login.html", url), { method: "GET" }));
  const accepted = (request.headers.get("Accept-Language") ?? "").split(",").map(tag => tag.split(";")[0].trim());
  const lang = person.langAuto ? matchLang(accepted) : person.lang;
  const html = (await page.text()).replace("<html", failed ? '<html data-failed="1"' : "<html")
    .replace(/\{\{(.+?)\}\}/g, (_, en: string) => (en === "lang" ? lang : translate(catalogs, lang, en)));
  return new Response(html, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/** Where a signed-in address goes once the key is out of it: a single-slash relative path on this origin. */
export function withoutKey(url: URL): string {
  const next = new URL(url.toString());
  next.searchParams.delete("token");
  const target = next.pathname + next.search;
  if (!target.startsWith("/") || target.startsWith("//") || target.startsWith("/\\")) return "/";
  return target;
}

/** Answers every request outside the API paths. */
export async function web(request: Request, url: URL, host: WebHost): Promise<Response> {
  const path = url.pathname;
  if (path === "/health") return new Response("agentix\n", { headers: { "Content-Type": "text/plain" } });
  const has = (key: string) => matchesKey(key, host.keys);

  if (path === "/login" && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const key = String(form?.get("token") ?? "").trim();
    return has(key) ? signIn(request, url, key, "/") : signInPage(host, request, url, true);
  }
  if (path === "/logout") {
    if (request.method !== "POST") return new Response("method not allowed\n", { status: 405, headers: { Allow: "POST" } });
    if (!sameOrigin(request, url)) return new Response("forbidden\n", { status: 403 });
    const flags = `Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure(request, url) ? "; Secure" : ""}`;
    return new Response(null, {
      status: 303,
      headers: { Location: "/", "Cache-Control": "no-store", "Set-Cookie": `${WEB_COOKIE}=; ${flags}` },
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed\n", { status: 405 });

  const given = url.searchParams.get("token");
  if (given !== null) return has(given.trim()) ? signIn(request, url, given.trim(), withoutKey(url)) : signInPage(host, request, url, true);
  if (OPEN.has(path)) return host.asset(path, request);
  if (path === "/manifest.webmanifest") return manifest(host, url, request.method === "HEAD");

  const key = keyOf(request);
  if (!has(key)) {
    const page = path === "/" || path.endsWith(".html") || (request.headers.get("Accept") ?? "").includes("text/html");
    return page ? signInPage(host, request, url, false) : new Response("unauthorized\n", { status: 401 });
  }
  if (path === "/login.html") return new Response(null, { status: 303, headers: { Location: "/" } });
  // Who the board works for: the pages name and mark the person's own posts.
  if (path === "/person.json") return Response.json({ id: person.id, name: person.Name, lang: person.lang, lang_auto: person.langAuto }, { headers: { "Cache-Control": "no-store" } });
  return host.asset(path === "/" ? "/index.html" : path, request);
}

/** The install manifest. Never embeds any key or token: `start_url` is always "/". */
async function manifest(host: WebHost, url: URL, head: boolean): Promise<Response> {
  const file = await host.asset("/manifest.webmanifest", new Request(new URL("/manifest.webmanifest", url), { method: "GET" }));
  if (!file.ok) return file;
  const body = (await file.json()) as Record<string, unknown>;
  body.start_url = "/";
  return new Response(head ? null : JSON.stringify(body), {
    headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
