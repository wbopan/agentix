import { seedObject } from "./history-fixtures";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { testHub } from "./node-host";
import { hardenFileHeaders } from "../src/fspage";
import { WEB_COOKIE, matchesKey, safeEqual, web, withoutKey } from "../src/web";

const APP_KEY = "app-secret-key-0123456789abcdef";
const HUB_KEY = "hub-secret-key-0123456789abcdef";
const RUNNER_KEY = "runner-secret-key-0123456789ab";

const credentials = { APP_KEY, HUB_KEY, RUNNER_KEY };
const cookie = WEB_COOKIE + "=" + APP_KEY;

describe("Node web security", () => {
  it("uses an unconditional GET for the login page after a failed POST", async () => {
    const asset = vi.fn(async (_path: string, _request: Request) => new Response('<html><body><form action="/login"></form></body></html>'));
    const url = new URL("https://hub.example/login");
    const res = await web(new Request(url, {
      method: "POST", body: new URLSearchParams({ token: "wrong" }), headers: { "If-None-Match": '"v1"' },
    }), url, { keys: [APP_KEY, HUB_KEY], asset });
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain('data-failed="1"');
    expect(html).toContain("<form");
    expect(asset.mock.calls.map(([file, req]) => [file, req.method, req.headers.get("If-None-Match")]))
      .toEqual([["/login.html", "GET", null]]);
  });

  it("GET /manifest.webmanifest never embeds APP_KEY or HUB_KEY even when signed in", async () => {
    const { base, web } = await testHub(credentials);
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, "manifest.webmanifest"), JSON.stringify({ name: "Agentix", start_url: "/" }));
    const res = await fetch(base + "/manifest.webmanifest", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(APP_KEY);
    expect(body).not.toContain(HUB_KEY);
    expect(body).not.toContain("token=");
    expect(JSON.parse(body).start_url).toBe("/");
  });

  it("blocks open redirects via double-slash or backslash paths on /?token=", async () => {
    const { base } = await testHub(credentials);
    for (const bad of ["//evil.com?token=" + APP_KEY, "///evil.com?token=" + APP_KEY]) {
      const res = await fetch(base + bad, { redirect: "manual" });
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe("/");
    }
    expect(withoutKey(new URL("https://hub.example//evil.com?token=abc"))).toBe("/");
    expect(withoutKey(new URL("https://hub.example/\\evil.com?token=abc"))).toBe("/");
    expect(withoutKey(new URL("https://hub.example/chat?token=abc&tab=1"))).toBe("/chat?tab=1");
  });

  it("enforces Origin and Sec-Fetch-Site on cookie writes and upgrades while allowing Bearer", async () => {
    const { base, hub } = await testHub(credentials);
    const calls = vi.spyOn(hub, "fetch");
    const post = async (headers: Record<string, string>) =>
      (await fetch(base + "/v1/prefs", { method: "POST", headers, body: "{}" })).status;
    const upgrade = (route: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(base.replace("http", "ws") + route, { headers });
      ws.once("error", reject);
      ws.once("open", () => { ws.close(); resolve(101); });
      ws.once("unexpected-response", (_, res) => { res.resume(); resolve(res.statusCode!); });
    });
    const cross = { Cookie: cookie, Origin: "https://other.example", "Sec-Fetch-Site": "same-site" };
    const same = { Cookie: cookie, Origin: base, "Sec-Fetch-Site": "same-origin" };
    expect(await post(cross)).toBe(403);
    expect(await post({ Cookie: cookie })).toBe(403);
    expect(await post({ Cookie: cookie, Origin: "null" })).toBe(403);
    expect(await post({ ...same, "Sec-Fetch-Site": "same-site" })).toBe(403);
    expect(await post(same)).toBe(200);
    expect(await upgrade("/v1/events", cross)).toBe(403);
    expect(await upgrade("/v1/events", { Cookie: cookie })).toBe(403);
    expect(await upgrade("/v1/events", same)).toBe(101);
    expect(await post({ Authorization: "Bearer " + APP_KEY })).toBe(200);
    const runner = { Cookie: WEB_COOKIE + "=" + RUNNER_KEY, Origin: base };
    expect(await upgrade("/exec/m1", runner)).toBe(401);
    expect((await fetch(base + "/sync/m1", { headers: runner })).status).toBe(401);
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("requires POST + same-origin for /logout and sets Secure over HTTPS", async () => {
    const { base } = await testHub(credentials);
    const url = base + "/logout";
    expect((await fetch(url)).status).toBe(405);
    expect((await fetch(url, { method: "POST", headers: { Origin: "https://evil.example" } })).status).toBe(403);
    const ok = await fetch(url, {
      method: "POST", redirect: "manual",
      headers: { Origin: base.replace("http:", "https:"), "Sec-Fetch-Site": "same-origin", "X-Forwarded-Proto": "https" },
    });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(ok.headers.get("Set-Cookie")).toContain("Secure");
  });

  it("hardens restored files according to their content type and route", async () => {
    const { base, data } = await testHub(credentials);
    const html = "<html><script>alert(1)</script></html>";
    seedObject(path.join(data, "state"), "artifacts/s1/x.html", html);
    seedObject(path.join(data, "state"), "durable/s1/x.svg", "<svg/>");
    const get = async (route: string, body: string) => {
      const res = await fetch(base + route, { headers: { Authorization: "Bearer " + APP_KEY } });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(body);
      return res;
    };
    const fsHtml = await get("/v1/fs/home/ada/artifacts/s1/x.html", html);
    expect(fsHtml.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(fsHtml.headers.get("Content-Disposition")).toBe("attachment");
    expect(fsHtml.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const brainHtml = await get("/v1/sessions/s1/brain/x.html", html);
    expect(brainHtml.headers.get("Content-Security-Policy")).toBe("sandbox allow-scripts allow-forms");
    expect(brainHtml.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
    expect(brainHtml.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const brainSvg = await get("/v1/sessions/s1/brain/x.svg", "<svg/>");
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

    for (const id of ["agents", "frames", "bar-title", "bar-sub", "bar-mark", "composer", "draft", "model", "model-name", "send", "stop", "composer-note", "scrim", "menu"]) {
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
    host.attachFrame("chat", env.fakeChatWin);

    // Send previewImage messages from the chat frame.
    host.receive("swarm", { action: "previewImage", urls: ["https://hub.example/v1/fs/evil.html"], index: 0 }, env.fakeChatWin);
    expect(env.openedWindows).toEqual([]);
    expect(host.getState().lightbox).toBe("");

    host.receive("swarm", { action: "previewImage", urls: ["javascript:alert(1)"], index: 0 }, env.fakeChatWin);
    expect(env.openedWindows).toEqual([]);
    expect(host.getState().lightbox).toBe("");

    host.receive("swarm", { action: "previewImage", urls: ["https://hub.example/v1/fs/diagram.svg"], index: 0 }, env.fakeChatWin);
    expect(env.openedWindows).toEqual([]);
    expect(host.getState().lightbox).toBe("https://hub.example/v1/fs/diagram.svg");
  });
});
