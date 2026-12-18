import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
vi.mock("../src/cloud", () => ({ Cloud: class {} }));
import worker, { type Env } from "../src/index";
import { hardenFileHeaders } from "../src/fspage";
import { WEB_COOKIE, matchesKey, safeEqual, withoutKey } from "../src/web";

const APP_KEY = "app-secret-key-0123456789abcdef";
const HUB_KEY = "hub-secret-key-0123456789abcdef";
const RUNNER_KEY = "runner-secret-key-0123456789ab";
const PLUGIN_KEY = "plugin-secret-key-0123456789ab";

const STATIC: Record<string, { body: string; type: string }> = {
  "/index.html": { body: "<html><body>shell</body></html>", type: "text/html; charset=utf-8" },
  "/login.html": { body: '<!doctype html><html lang="en"><body><form action="/login"></form></body></html>', type: "text/html; charset=utf-8" },
  "/manifest.webmanifest": { body: JSON.stringify({ name: "Agentix", start_url: "/" }), type: "application/manifest+json" },
  "/icon.svg": { body: "<svg/>", type: "image/svg+xml" },
  "/app/app.js": { body: "// app", type: "text/javascript; charset=utf-8" },
};

function makeEnv(hubHandler?: (req: Request) => Promise<Response> | Response) {
  const hubCalls: { method: string; path: string; upgrade: string | null }[] = [];
  const assetCalls: { method: string; path: string; inm: string | null }[] = [];
  const env: Env = {
    APP_KEY,
    HUB_KEY,
    RUNNER_KEY,
    PLUGIN_KEY,
    PERSON: "ada/Ada/she/en",
    STATE: {} as R2Bucket,
    ASSETS: {
      async fetch(req: Request) {
        const u = new URL(req.url);
        assetCalls.push({ method: req.method, path: u.pathname, inm: req.headers.get("If-None-Match") });
        // Cloudflare Workers Static Assets rejects POST/PUT/DELETE with 405 and empty body.
        if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
        const f = STATIC[u.pathname];
        if (!f) return new Response("not found\n", { status: 404 });
        if (req.headers.get("If-None-Match") === '"v1"') return new Response(null, { status: 304 });
        return new Response(req.method === "HEAD" ? null : f.body, { status: 200, headers: { "Content-Type": f.type, ETag: '"v1"' } });
      },
    } as unknown as Fetcher,
    HUB: {
      idFromName: () => "hub" as unknown as DurableObjectId,
      get: () => ({
        async fetch(req: Request) {
          const u = new URL(req.url);
          hubCalls.push({ method: req.method, path: u.pathname, upgrade: req.headers.get("Upgrade") });
          if (hubHandler) return await hubHandler(req);
          return Response.json({ ok: true, path: u.pathname });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
  return { env, hubCalls, assetCalls };
}

describe("Workers index.ts + web.ts security", () => {
  it("POST /login with wrong token fetches /login.html with GET (not POST) so Workers Assets never 405-blanks", async () => {
    const { env, assetCalls } = makeEnv();
    const res = await worker.fetch(
      new Request("https://hub.example/login", {
        method: "POST",
        body: new URLSearchParams({ token: "wrong" }),
        headers: { "If-None-Match": '"v1"' },
      }),
      env,
    );
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain('data-failed="1"');
    expect(html).toContain("<form");
    expect(assetCalls).toEqual([{ method: "GET", path: "/login.html", inm: null }]);
  });

  it("GET /manifest.webmanifest never embeds APP_KEY or HUB_KEY even when signed in", async () => {
    const { env } = makeEnv();
    const cookie = `${WEB_COOKIE}=${APP_KEY}`;
    const res = await worker.fetch(new Request("https://hub.example/manifest.webmanifest", { headers: { Cookie: cookie } }), env);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(APP_KEY);
    expect(body).not.toContain(HUB_KEY);
    expect(body).not.toContain("token=");
    expect(JSON.parse(body).start_url).toBe("/");
  });

  it("blocks open redirects via double-slash or backslash paths on /?token=", async () => {
    const { env } = makeEnv();
    for (const bad of ["https://hub.example//evil.com?token=" + APP_KEY, "https://hub.example///evil.com?token=" + APP_KEY]) {
      const res = await worker.fetch(new Request(bad), env);
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe("/");
    }
    expect(withoutKey(new URL("https://hub.example//evil.com?token=abc"))).toBe("/");
    expect(withoutKey(new URL("https://hub.example/\\evil.com?token=abc"))).toBe("/");
    expect(withoutKey(new URL("https://hub.example/chat?token=abc&tab=1"))).toBe("/chat?tab=1");
  });

  it("enforces Origin and Sec-Fetch-Site on cookie-authenticated writes and WS upgrades, while allowing Bearer", async () => {
    const { env, hubCalls } = makeEnv();
    const cookie = `${WEB_COOKIE}=${APP_KEY}`;

    // Cross-origin same-site POST with Cookie -> 403
    expect((await worker.fetch(new Request("https://hub.example/v1/sessions", {
      method: "POST",
      headers: { Cookie: cookie, Origin: "https://other.example", "Sec-Fetch-Site": "same-site" },
      body: "{}",
    }), env)).status).toBe(403);

    // Missing Origin POST with Cookie -> 403
    expect((await worker.fetch(new Request("https://hub.example/v1/sessions", {
      method: "POST",
      headers: { Cookie: cookie },
      body: "{}",
    }), env)).status).toBe(403);

    // Opaque sandboxed Origin: null POST with Cookie -> 403
    expect((await worker.fetch(new Request("https://hub.example/v1/sessions", {
      method: "POST",
      headers: { Cookie: cookie, Origin: "null" },
      body: "{}",
    }), env)).status).toBe(403);

    // Matching Origin + Sec-Fetch-Site: same-origin POST with Cookie -> allowed
    expect((await worker.fetch(new Request("https://hub.example/v1/sessions", {
      method: "POST",
      headers: { Cookie: cookie, Origin: "https://hub.example", "Sec-Fetch-Site": "same-origin" },
      body: "{}",
    }), env)).status).toBe(200);

    // Cross-origin WS upgrade /v1/events with Cookie -> 403 (CSWSH blocked)
    expect((await worker.fetch(new Request("https://hub.example/v1/events", {
      headers: { Cookie: cookie, Upgrade: "websocket", Origin: "https://other.example", "Sec-Fetch-Site": "same-site" },
    }), env)).status).toBe(403);

    // Missing Origin WS upgrade /v1/events with Cookie -> 403
    expect((await worker.fetch(new Request("https://hub.example/v1/events", {
      headers: { Cookie: cookie, Upgrade: "websocket" },
    }), env)).status).toBe(403);

    // Matching Origin WS upgrade /v1/events with Cookie -> forwarded to Hub
    expect((await worker.fetch(new Request("https://hub.example/v1/events", {
      headers: { Cookie: cookie, Upgrade: "websocket", Origin: "https://hub.example", "Sec-Fetch-Site": "same-origin" },
    }), env)).status).toBe(200);

    // Native App / CLI Bearer POST without Origin -> allowed
    expect((await worker.fetch(new Request("https://hub.example/v1/sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${APP_KEY}` },
      body: "{}",
    }), env)).status).toBe(200);

    // Runner endpoints reject Cookie even with valid APP_KEY or RUNNER_KEY cookie
    expect((await worker.fetch(new Request("https://hub.example/exec/m1", {
      headers: { Cookie: `${WEB_COOKIE}=${RUNNER_KEY}`, Origin: "https://hub.example", Upgrade: "websocket" },
    }), env)).status).toBe(401);
    expect((await worker.fetch(new Request("https://hub.example/sync/m1", {
      headers: { Cookie: `${WEB_COOKIE}=${RUNNER_KEY}` },
    }), env)).status).toBe(401);

    expect(hubCalls.length).toBe(3);
  });

  it("requires POST + same-origin for /logout and sets Secure over HTTPS", async () => {
    const { env } = makeEnv();
    expect((await worker.fetch(new Request("https://hub.example/logout"), env)).status).toBe(405);
    expect((await worker.fetch(new Request("https://hub.example/logout", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    }), env)).status).toBe(403);
    const ok = await worker.fetch(new Request("https://hub.example/logout", {
      method: "POST",
      headers: { Origin: "https://hub.example", "Sec-Fetch-Site": "same-origin" },
    }), env);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(ok.headers.get("Set-Cookie")).toContain("Secure");
  });

  it("hardens /v1/fs/* and /v1/sessions/*/brain/* responses at the Worker edge even if the Hub DO has not rotated", async () => {
    const { env } = makeEnv((req) => {
      const p = new URL(req.url).pathname;
      if (p.endsWith(".html")) return new Response("<html><script>alert(1)</script></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
      if (p.endsWith(".svg")) return new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } });
      return new Response("ok");
    });
    const auth = { Authorization: `Bearer ${APP_KEY}` };
    const fsHtml = await worker.fetch(new Request("https://hub.example/v1/fs/tmp/x.html", { headers: auth }), env);
    expect(fsHtml.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(fsHtml.headers.get("Content-Disposition")).toBe("attachment");
    expect(fsHtml.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const brainHtml = await worker.fetch(new Request("https://hub.example/v1/sessions/s1/brain/x.html", { headers: auth }), env);
    expect(brainHtml.headers.get("Content-Security-Policy")).toBe("sandbox allow-scripts allow-forms");
    expect(brainHtml.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
    expect(brainHtml.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const brainSvg = await worker.fetch(new Request("https://hub.example/v1/sessions/s1/brain/x.svg", { headers: auth }), env);
    expect(brainSvg.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(brainSvg.headers.get("Content-Disposition")).toBe("attachment");
  });

  it("constant-time key matcher handles lengths and empty strings", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(matchesKey("", [""])).toBe(false);
    expect(matchesKey("k2", ["k1", "k2"])).toBe(true);
    expect(matchesKey("k3", ["k1", "k2"])).toBe(false);
  });
});

describe("hardenFileHeaders", () => {
  it("isolates HTML and SVG with opaque-origin CSP sandbox (never allow-same-origin) and forces attachment where required", () => {
    const htmlFs = new Headers({ "Content-Type": "text/html; charset=utf-8" });
    hardenFileHeaders(htmlFs, { htmlScripts: false, attachHtml: true, attachSvg: true });
    expect(htmlFs.get("X-Content-Type-Options")).toBe("nosniff");
    expect(htmlFs.get("Content-Security-Policy")).toBe("sandbox");
    expect(htmlFs.get("Content-Disposition")).toBe("attachment");

    const htmlPreview = new Headers({ "Content-Type": "text/html; charset=utf-8", "Content-Disposition": "attachment" });
    hardenFileHeaders(htmlPreview, { htmlScripts: true, attachHtml: false, attachSvg: false });
    expect(htmlPreview.get("Content-Security-Policy")).toBe("sandbox allow-scripts allow-forms");
    expect(htmlPreview.get("Content-Security-Policy")).not.toContain("allow-same-origin");
    expect(htmlPreview.get("Content-Disposition")).toBeNull();

    const svg = new Headers({ "Content-Type": "image/svg+xml" });
    hardenFileHeaders(svg, { htmlScripts: true, attachHtml: false, attachSvg: true });
    expect(svg.get("Content-Security-Policy")).toBe("sandbox");
    expect(svg.get("Content-Disposition")).toBe("attachment");

    const zip = new Headers({ "Content-Type": "application/zip" });
    hardenFileHeaders(zip, { htmlScripts: true, attachHtml: false, attachSvg: false });
    expect(zip.get("X-Content-Type-Options")).toBe("nosniff");
    expect(zip.get("Content-Disposition")).toBe("attachment");
  });
});

describe("web/shell.js reconnect and previewImage safety", () => {
  function bootShell(opts: { listFailCount?: number } = {}) {
    const src = fs.readFileSync(path.resolve(__dirname, "../../web/shell.js"), "utf8");
    const timers: { id: number; fn: () => void; ms: number; cleared: boolean }[] = [];
    let nextTimer = 1;
    let listCalls = 0;
    let listFails = opts.listFailCount ?? 0;
    const sockets: any[] = [];
    const openedWindows: string[] = [];
    const elements = new Map<string, any>();

    const makeEl = (id = "") => {
      const el: any = {
        id,
        hidden: false,
        disabled: false,
        value: "",
        options: [] as any[],
        selectedOptions: [] as any[],
        selectedIndex: -1,
        parentElement: { hidden: false },
        innerHTML: "",
        textContent: "",
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        children: [] as any[],
        listeners: new Map<string, ((e: any) => void)[]>(),
        setAttribute() {},
        addEventListener(ev: string, fn: (e: any) => void) {
          const list = this.listeners.get(ev) ?? [];
          list.push(fn);
          this.listeners.set(ev, list);
        },
        appendChild(c: any) { this.children.push(c); if (c.id) elements.set(c.id, c); return c; },
        querySelector(sel: string) {
          if (sel === "img") {
            if (!this._img) this._img = makeEl();
            return this._img;
          }
          return makeEl();
        },
        querySelectorAll() { return []; },
        focus() {},
      };
      if (id) elements.set(id, el);
      return el;
    };

    for (const id of ["agents", "frames", "bar-title", "bar-sub", "bar-mark", "composer", "draft", "model", "model-name", "send", "stop", "composer-note", "scrim", "menu", "new-chat"]) {
      makeEl(id);
    }

    const fakeChatWin = { SwarmChat: { receive() {} } };
    const framesEl = elements.get("frames");
    framesEl.appendChild = (c: any) => { c.contentWindow = fakeChatWin; framesEl.children.push(c); return c; };

    class FakeWebSocket {
      url: string;
      onopen: (() => void) | null = null;
      onmessage: ((e: any) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) { this.url = url; sockets.push(this); }
      send() {}
      close() {}
    }

    const sandbox: any = {
      URL,
      Set,
      Map,
      Promise,
      JSON,
      Math,
      Date,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      encodeURIComponent,
      decodeURIComponent,
      console,
      WebSocket: FakeWebSocket,
      navigator: { clipboard: { writeText: async () => {} } },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      location: { origin: "https://hub.example", host: "hub.example", protocol: "https:", href: "https://hub.example/", hash: "" },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      window: null as any,
      document: {
        title: "",
        body: { classList: { add() {}, remove() {} }, appendChild: (c: any) => { if (c.id) elements.set(c.id, c); return c; } },
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => makeEl(),
        addEventListener() {},
      },
      setTimeout(fn: () => void, ms = 0) {
        const t = { id: nextTimer++, fn, ms, cleared: false };
        timers.push(t);
        return t.id;
      },
      clearTimeout(id: number) {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
      setInterval: () => 1,
      clearInterval() {},
      fetch: async (url: string) => {
        if (url.startsWith("/v1/sessions")) {
          listCalls++;
          if (listFails > 0) {
            listFails--;
            throw new Error("network down");
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ boot: "b1", seq: 1, sessions: [], pins: [], agents: {} }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: "ada", name: "Ada" }) };
      },
    };
    sandbox.window = sandbox;
    sandbox.window.open = (u: string) => { openedWindows.push(u); };
    sandbox.window.addEventListener = () => {};
    sandbox.window.Badge = { svg: () => "", setMembers: () => {}, mount: () => {} };

    const ctx = vm.createContext(sandbox);
    vm.runInContext(src, ctx);
    return {
      sandbox: ctx,
      sockets,
      timers,
      openedWindows,
      elements,
      fakeChatWin,
      getListCalls: () => listCalls,
      flushMicrotasks: () => new Promise<void>((r) => setImmediate(() => setImmediate(r))),
    };
  }

  it("keeps reconnecting with exponential backoff after loadList() fails repeatedly, then recovers", async () => {
    const env = bootShell({ listFailCount: 0 });
    await env.flushMicrotasks();
    expect(env.sockets.length).toBe(1);

    // Now make the next 3 loadList() attempts fail when the socket drops.
    let remainingFails = 3;
    const origFetch = env.sandbox.fetch;
    env.sandbox.fetch = async (url: string) => {
      if (url.startsWith("/v1/sessions") && remainingFails > 0) {
        remainingFails--;
        throw new Error("offline");
      }
      return origFetch(url);
    };

    // Simulate WebSocket drop.
    env.sockets[0].onclose();
    const runNextTimer = async () => {
      const pending = env.timers.filter((t) => !t.cleared);
      expect(pending.length).toBeGreaterThan(0);
      const t = pending[pending.length - 1];
      t.cleared = true;
      t.fn();
      await env.flushMicrotasks();
      return t.ms;
    };

    const d1 = await runNextTimer(); // fail #1
    const d2 = await runNextTimer(); // fail #2
    const d3 = await runNextTimer(); // fail #3
    expect(d1).toBe(1000);
    expect(d2).toBe(2000);
    expect(d3).toBe(4000);
    expect(env.sockets.length).toBe(1);

    // 4th retry succeeds and opens a new WebSocket!
    const d4 = await runNextTimer();
    expect(d4).toBe(8000);
    expect(env.sockets.length).toBe(2);
  });

  it("previewImage never calls window.open on same-origin SVG/HTML and uses inline lightbox for safe images", async () => {
    const env = bootShell();
    await env.flushMicrotasks();
    const host = env.sandbox.window.AgentixHost;

    // Trigger chat frame creation and send previewImage messages.
    host.receive("swarm", { action: "previewImage", urls: ["https://hub.example/v1/fs/evil.html"], index: 0 }, env.fakeChatWin);
    expect(env.openedWindows).toEqual([]);
    expect(env.elements.get("lightbox")).toBeUndefined();

    host.receive("swarm", { action: "previewImage", urls: ["javascript:alert(1)"], index: 0 }, env.fakeChatWin);
    expect(env.openedWindows).toEqual([]);
    expect(env.elements.get("lightbox")).toBeUndefined();

    host.receive("swarm", { action: "previewImage", urls: ["https://hub.example/v1/fs/diagram.svg"], index: 0 }, env.fakeChatWin);
    expect(env.openedWindows).toEqual([]);
    const box = env.elements.get("lightbox");
    expect(box).toBeDefined();
    expect(box.hidden).toBe(false);
    expect(box._img.src).toBe("https://hub.example/v1/fs/diagram.svg");
  });
});
