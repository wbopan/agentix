import { shouldRecycle } from "../src/board/recycle";
import { startAgent } from "./fixtures";
// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Hub } from "../src/hub";
import { setAblation } from "../src/ablation";
import * as mcp from "../src/hub/mcp";
import { TOOL_USE_RETRY } from "../src/hub/mcp";
import { person, setPerson } from "../src/text";

if (typeof (globalThis as any).WebSocketRequestResponsePair === "undefined") {
  (globalThis as any).WebSocketRequestResponsePair = class {
    constructor(public request: string, public response: string) {}
  };
}

interface CapturedHttp {
  machine: string;
  method: string;
  path: string;
  contentType: string | null;
  body: string;
}

function makeHub(env: Record<string, unknown> = {}) {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };

  const sockets: { ws: any; tags: string[] }[] = [];
  let alarmAt: number | null = null;
  const ctx = {
    storage: {
      sql,
      async getAlarm() { return alarmAt; },
      async setAlarm(at: number) { alarmAt = at; },
    },
    setWebSocketAutoResponse() {},
    acceptWebSocket(ws: any, tags: string[] = []) {
      sockets.push({ ws, tags });
    },
    getWebSockets(tag?: string) {
      return (tag ? sockets.filter((s) => s.tags.includes(tag)) : sockets).map((s) => s.ws);
    },
    getTags(ws: any) {
      return sockets.find((s) => s.ws === ws)?.tags ?? [];
    },
    getWebSocketAutoResponseTimestamp() { return new Date(); },
    waitUntil(_p: Promise<unknown>) {},
  };

  const hub = new Hub(ctx as any, env as any);
  const requests: CapturedHttp[] = [];

  function connectRunner(
    machine: string,
    hello: Record<string, unknown>,
    handler: (req: CapturedHttp) => { status?: number; body?: unknown },
  ) {
    let attachment: unknown = null;
    const pending = new Map<number, { method: string; path: string; contentType: string | null; chunks: number; parts: string[] }>();
    const ws = {
      readyState: 1,
      serializeAttachment(v: unknown) { attachment = v; },
      deserializeAttachment() { return attachment; },
      close() {
        ws.readyState = 3;
        const idx = sockets.findIndex((s) => s.ws === ws);
        if (idx >= 0) sockets.splice(idx, 1);
      },
      send(raw: string) {
        const m = JSON.parse(raw);
        if (m.type === "http") {
          // Ignore background event-stream follows and shared-state pushes in these tests.
          if (m.path.startsWith("/v1/events")) return;
          if (m.chunks === 0) {
            respond(m.id, { machine, method: m.method, path: m.path, contentType: m.content_type ?? null, body: "" });
          } else {
            pending.set(m.id, { method: m.method, path: m.path, contentType: m.content_type ?? null, chunks: m.chunks, parts: [] });
          }
        } else if (m.type === "http_data") {
          const p = pending.get(m.id);
          if (!p) return;
          p.parts.push(Buffer.from(m.data, "base64").toString("utf8"));
          if (p.parts.length >= p.chunks) {
            pending.delete(m.id);
            respond(m.id, { machine, method: p.method, path: p.path, contentType: p.contentType, body: p.parts.join("") });
          }
        }
      },
    };
    function respond(id: number, req: CapturedHttp) {
      requests.push(req);
      const out = handler(req);
      const status = out.status ?? 200;
      const text = JSON.stringify(out.body ?? {});
      queueMicrotask(() => {
        hub.webSocketMessage(ws as any, JSON.stringify({ type: "http_head", id, status, headers: { "Content-Type": "application/json" } }));
        hub.webSocketMessage(ws as any, JSON.stringify({ type: "http_body", id, data: Buffer.from(text).toString("base64") }));
        hub.webSocketMessage(ws as any, JSON.stringify({ type: "http_end", id }));
      });
    }
    // Replace any existing socket for the same machine name.
    for (let i = sockets.length - 1; i >= 0; i--) {
      if (sockets[i].tags[0] === machine) sockets.splice(i, 1);
    }
    sockets.push({ ws, tags: [machine] });
    hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", home: "~", engines: {}, busy: [], ...hello }));
    return ws;
  }

  return { hub, requests, connectRunner, sockets };
}

describe("Hub /v1/sessions and /v1/meta", () => {
  it("does not ask for an uninstalled home skill when skills are disabled", async () => {
    const { hub, connectRunner, requests } = makeHub();
    setAblation("noskills");
    try {
      connectRunner("local", { recycle: 2, message_id: 2, engines: { codex: { default: "m", models: ["m"] } } },
        () => ({ body: { session: { id: "first" } } }));
      const sent = await hub.fetch(new Request("https://hub.test/v1/sessions/home-everything/messages", {
        method: "POST", body: JSON.stringify({ text: "Hello" }), headers: { "Content-Type": "application/json" },
      }));
      expect(sent.status).toBe(200);
      const start = requests.find(r => r.method === "POST" && r.path === "/v1/sessions")!;
      expect(JSON.parse(start.body).text).toBe("Hello");
    } finally {
      setAblation("");
    }
  });

  it("backfills home once on list reads after an upgrade with a live runner", async () => {
    const { hub, connectRunner, requests } = makeHub();
    connectRunner("local", { default: false, engines: { codex: { default: "m", models: ["m"] } } },
      () => ({ body: { sessions: [] } }));
    // Restore the pre-upgrade database shape while leaving the socket ready.
    hub.board.sql.exec("DELETE FROM agents WHERE name = 'everything'");
    hub.board.sql.exec("DELETE FROM app_state WHERE key = 'home_agent'");
    for (let read = 0; read < 2; read++) {
      const response = await hub.fetch(new Request("https://hub.test/v1/sessions"));
      expect(await response.json()).toMatchObject({ home_agent: "everything",
        sessions: [{ id: "home-everything", is_home: true, model: "m" }] });
    }
    expect(requests.filter(r => r.method === "POST" && r.path === "/v1/sessions")).toEqual([]);
  });

  it("opens home on an ordinary runner and prefers a later default until the first send", async () => {
    const { hub, connectRunner } = makeHub();
    const engines = { codex: { default: "m", models: ["m"] } };
    const connect = (name: string, fixed: boolean) => connectRunner(name, { default: fixed, engines },
      () => ({ body: { sessions: [] } }));
    connect("local", false);
    expect(hub.appState.defaultMachine()).toBeUndefined();
    expect(hub.board.agent("everything")).toMatchObject({ machine: "local", engine: "codex" });
    connect("cloud", true);
    connect("other", false);
    expect(hub.board.agent("everything")).toMatchObject({ machine: "cloud", session_id: "home-everything" });
  });

  it("keeps home messages out of existing channels and active, retired or mirrored sessions", async () => {
    const { hub, connectRunner } = makeHub();
    const b = hub.board;
    b.post("owner", "everything", "Existing thread", "Keep separate", []);
    const owner = b.adopt("local", { session_id: "home-everything-2" });
    b.retireSession("home-everything-3", "local", owner.name);
    await hub.fetch(new Request("https://hub.test/v1/sessions"));
    hub.mirror.push({ machine: "local", id: "home-everything-4", summary: {}, detail: {}, stamp: "1", first: true, items: [] });
    b.sql.exec("INSERT INTO subscriptions (agent, channel, since, created) VALUES (?, 'everything-5', 0, 1)", owner.name);
    connectRunner("local", { default: true, recycle: 2, message_id: 2, engines: { codex: { default: "m", models: ["m"] } } },
      () => ({ body: { session: { id: "first" } } }));
    expect(hub.appState.homeAgent()).toBe("everything-6");
    const sent = await hub.fetch(new Request("https://hub.test/v1/sessions/home-everything-6/messages", {
      method: "POST", body: JSON.stringify({ text: "Private question" }), headers: { "Content-Type": "application/json" },
    }));
    expect(sent.status).toBe(200);
    expect(b.bySession("first")?.name).toBe("everything-6");
    expect(b.head("everything-6")).toBe(1);
    expect(b.head("everything")).toBe(1);
    expect(b.head("everything-5")).toBe(0);
    expect(b.bySession("home-everything-2")?.name).toBe(owner.name);
    expect(b.isRetired("home-everything-3")).toBe(true);
  });

  it("skips home names used only by a read marker, a scheduled post or an agent channel", () => {
    const { hub, connectRunner } = makeHub();
    const b = hub.board;
    const owner = b.adopt("local", { session_id: "existing" });
    b.sql.exec("INSERT INTO seen (agent, channel) VALUES (?, 'everything')", owner.name);
    b.sql.exec("INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, 'everything-2', 'title', 'later', '[]', ?)",
      owner.name, Date.now() + 60000);
    b.sql.exec("UPDATE agents SET channel = 'everything-3' WHERE name = ?", owner.name);
    connectRunner("local", { engines: { codex: { default: "m", models: ["m"] } } }, () => ({ body: { sessions: [] } }));
    expect(hub.appState.homeAgent()).toBe("everything-4");
  });

  it("keeps a dormant home through engine discovery, name collisions and model changes", async () => {
    const { hub, requests, connectRunner } = makeHub();
    hub.board.create("everything", { machine: "local", path: "~" }, { engine: "codex", model: "m" }, null);
    connectRunner("cloud", { default: true }, () => ({ body: {} }));
    const name = hub.appState.homeAgent()!;
    expect(name).toBe("everything-2");
    expect(hub.board.agent("everything")?.pin).toBe("none");
    expect(hub.board.agent(name)?.session_id).toBe("home-everything-2");
    connectRunner("cloud", { default: true, engines: {
      codex: { models: ["m"], default: "m" }, "claude-code": { models: ["n", "p"], default: "n" },
    } }, () => ({ body: {} }));
    for (const [route, body] of [["engine", { engine: "claude-code", model: "n" }], ["model", { model: "p" }]]) {
      const result = await hub.fetch(new Request("https://hub.test/v1/sessions/home-" + name + "/" + route, {
        method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
      }));
      expect(result.status).toBe(200);
    }
    expect(hub.board.agent(name)).toMatchObject({ engine: "claude-code", model: "p", working: 0, session_id: "home-everything-2" });
    expect(requests.filter(r => r.method === "POST" && r.path === "/v1/sessions")).toEqual([]);
  });

  it("reserves one permanent home, binds the first send and preserves its identity across cold recycle", async () => {
    const { hub, requests, connectRunner } = makeHub();
    const hello = { default: true, recycle: 2, message_id: 2, engines: { codex: { default: "m", models: ["m"] } } };
    let starts = 0;
    const connect = () => connectRunner("cloud", hello, req => {
      if (req.method === "POST" && req.path === "/v1/sessions") return { body: { session: { id: "real-" + ++starts } } };
      return { body: { sessions: [] } };
    });
    connect();
    connect();
    const post = (path: string, body: object) => hub.fetch(new Request("https://hub.test/v1/sessions/" + path,
      { method: "POST", body: JSON.stringify(body), headers: { "X-Agentix-Recycle": "1", "Content-Type": "application/json" } }));
    const list = async () => (await hub.fetch(new Request("https://hub.test/v1/sessions"))).json();
    expect(await list()).toMatchObject({ home_agent: "everything", sessions: [
      { id: "home-everything", title: "Everything", is_home: true, shape: "sparkle", color: "#39429E" },
    ] });
    expect(starts).toBe(0);
    expect((await post("home-everything/messages", { text: " " })).status).toBe(400);
    expect((await post("home-everything/kill", { unpin: true })).status).toBe(409);
    expect((await post("home-everything/organize", { pin: "none" })).status).toBe(400);
    expect(hub.board.agent("everything")).toMatchObject({ stopped_at: 0, pin: "toplevel" });
    const [first, second] = await Promise.all(["hello", "next"].map(text => post("home-everything/messages", { text })));
    expect(first.ok && second.ok).toBe(true);
    expect(starts).toBe(1);
    expect(requests.some(r => r.path === "/v1/sessions/real-1/messages")).toBe(true);
    expect(await list()).toMatchObject({ home_agent: "everything", sessions: [{ id: "real-1", is_home: true }] });
    expect(hub.board.retiredLineage("real-1")).toEqual([]);
    hub.board.call(hub.board.agent("everything")!, "send_message", { text: "ok", last_message: true });
    hub.board.receive("cloud", { type: "own_end", session_id: "real-1", stop: "end_turn" });
    hub.board.sql.exec("UPDATE agents SET context_used = 180000, last_idle_at = ? WHERE name = 'everything'", Date.now() - 61 * 60000);
    expect(await (await post("real-1/messages", { text: "again" })).json()).toMatchObject({ agent: "everything", recycled_to: "real-2" });
    expect(JSON.parse(requests.filter(r => r.method === "POST" && r.path === "/v1/sessions").at(-1)!.body).text).toContain("load the `everything` skill");
    expect(await list()).toMatchObject({ home_agent: "everything", sessions: [{ id: "real-2", is_home: true }] });
    const worker = hub.board.adopt("cloud", { session_id: "w" });
    hub.board.sql.exec("UPDATE agents SET spawned_by = 'everything' WHERE name = ?", worker.name);
    expect(hub.board.pinByCreator(hub.board.agent(worker.name)!).pin).toBe("toplevel");
    expect(hub.board.reorderPins("toplevel", ["real-2", "w"]).order).toEqual([worker.name]);
    expect(() => hub.board.setPin("everything", worker.name)).toThrow(/permanently pinned/);
  });

  it("rejects legacy creation before relaying, even with a supplied agent or folder", async () => {
    const { hub, requests, connectRunner } = makeHub();
    const post = (path: string, body: object) => hub.fetch(new Request("https://hub.test" + path, {
      method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
    }));
    expect((await post("/v1/sessions", { text: "offline" })).status).toBe(405);
    connectRunner("mac", { default: false }, () => ({ status: 500 }));
    connectRunner("cloud", { default: true }, () => ({ status: 500 }));
    const before = hub.board.list();
    for (const extra of [{}, { cwd: "" }, { cwd: "~" }, { cwd: "mac:~/Projects/infra" },
      { cwd: "/Users/ada/Projects/infra" }, { agent: "everything", recycle_from: "home-everything" }]) {
      const res = await post("/v1/sessions", { text: "hello", ...extra });
      expect(res.status).toBe(405);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("spawn") });
    }
    expect((await post("/api/agents", { name: "manual", text: "hi" })).status).toBe(404);
    expect((await post("/sync/agent?machine=cloud", { session_id: "unknown" })).status).toBe(404);
    expect(hub.board.list()).toEqual(before);
    expect(requests.filter(r => r.path === "/v1/sessions")).toEqual([]);
  });

  it("starts Everything on the default machine during on_demand fallback and lists its bound id", async () => {
    const { hub, requests, connectRunner } = makeHub();
    const engines = { codex: { default: "m", models: ["m"] } };
    connectRunner("mac", { default: false, engines }, () => ({ status: 404 }));
    connectRunner("cloud", { always_on: true, default: true, engines }, () => ({ status: 404 }));
    connectRunner("cloud", { always_on: true, default: false, on_demand: true, engines }, req =>
      req.method === "POST" ? { body: { session: { id: "cloud-od" } } } : { body: { sessions: [] } });
    const res = await hub.fetch(new Request("https://hub.test/v1/sessions/home-everything/messages", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "fallback chat", cwd: "mac:~/Projects/infra" }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      agent: "everything", session: { id: "cloud-od", pin: "toplevel", pin_folded: false },
    });
    const starts = requests.filter(r => r.path === "/v1/sessions" && r.method === "POST");
    expect(starts).toHaveLength(1);
    expect(starts[0].machine).toBe("cloud");
    expect(JSON.parse(starts[0].body)).toMatchObject({ text: expect.stringContaining("fallback chat"), cwd: "~/workspace" });
    const list = await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"));
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ agents: { "cloud-od": "everything" } });
  });

  it("rejects pinning a session without a board agent", async () => {
    const { hub, requests } = makeHub();
    for (const body of [{ pin: "toplevel" }, { pin_default: true }]) {
      const res = await hub.fetch(new Request("https://hub.test/v1/sessions/unknown/organize", {
        method: "POST", body: JSON.stringify(body),
      }));
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "No agent for this session" });
    }
    expect(hub.board.list()).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("GET /v1/meta queries only the default cloud machine", async () => {
    const { hub, requests, connectRunner } = makeHub();
    connectRunner("mac", { always_on: false, default: false }, () => ({
      body: { models: ["mac-m"] },
    }));
    connectRunner("cloud", { always_on: true, default: true }, () => ({
      body: { models: ["cloud-m"] },
    }));

    const res = await hub.fetch(new Request("https://hub.test/v1/meta"));
    expect(res.status).toBe(200);
    const meta: any = await res.json();
    expect(meta).toEqual({ models: ["cloud-m"], machine: "cloud" });
    const metaReqs = requests.filter((r) => r.path === "/v1/meta");
    expect(metaReqs).toHaveLength(1);
    expect(metaReqs[0].machine).toBe("cloud");
  });
});

describe("Hub /v1/usage", () => {
  it("merges accounts across runners, prefers healthy OAuth over 429, drops unsigned placeholders, and caches", async () => {
    const { hub, requests, connectRunner } = makeHub();
    connectRunner("cloud", { always_on: true, default: true }, () => ({
      body: {
        groups: [{ name: "Gemini Models", models: "Gemini 4 Neon", buckets: [{ id: "gemini-weekly", window: "weekly", remaining: 0.45, reset: 100 }] }],
        note: "quota note",
        accounts: [
          { name: "Claude 1", kind: "claude", plan: null, limits: [], note: "a@example.com", error: "Claude usage answered 429" },
          { name: "Antigravity", kind: "antigravity", email: "g@example.com", plan: "Google AI Ultra", limits: [{ id: "gemini-weekly", title: "Gemini, Week", remaining: 0.45, reset: 100, key: true }], note: "Gemini 4 Neon" },
        ],
      },
    }));
    connectRunner("mac", { always_on: false, default: false }, () => ({
      body: {
        groups: [{ name: "Gemini Models", models: "Gemini 4 Neon", buckets: [{ id: "gemini-weekly", window: "weekly", remaining: 0.53, reset: 100 }] }],
        note: "quota note",
        accounts: [
          { name: "Claude 1", kind: "claude", plan: "Max 5x", limits: [{ id: "weekly_all", title: "Week", remaining: 0.75, reset: 200, key: true }], note: "a@example.com", updated: 1000 },
          { name: "Claude 2", kind: "claude", plan: "Max 20x", limits: [{ id: "weekly_all", title: "Week", remaining: 0.9, reset: 200, key: true }], note: "b@example.com", updated: 1000 },
          { name: "Antigravity", kind: "antigravity", email: "g@example.com", plan: "Google AI Ultra", limits: [{ id: "gemini-weekly", title: "Gemini, Week", remaining: 0.53, reset: 100, key: true }], note: "Gemini 4 Neon" },
        ],
      },
    }));
    connectRunner("codelab", { always_on: true, default: false }, () => ({
      body: {
        groups: [],
        note: "",
        accounts: [
          { name: "Claude", kind: "claude", plan: null, limits: [], note: "", error: "Claude Code is not signed in" },
          { name: "Antigravity", kind: "antigravity", email: "g@example.com", plan: null, limits: [], note: "", error: "Antigravity quota unavailable: agy is not running" },
        ],
      },
    }));

    const res1 = await hub.fetch(new Request("https://hub.test/v1/usage"));
    expect(res1.status).toBe(200);
    const body1: any = await res1.json();
    expect(body1.accounts.map((a: any) => [a.name, a.plan, a.limits[0]?.remaining, a.error ?? null])).toEqual([
      ["Claude 1", "Max 5x", 0.75, null],
      ["Claude 2", "Max 20x", 0.9, null],
      ["Antigravity", "Google AI Ultra", 0.45, null],
    ]);
    const usageCountAfterFirst = requests.filter((r) => r.path === "/v1/usage").length;
    expect(usageCountAfterFirst).toBe(3);

    // Second request immediately uses hub cache without polling any runner again.
    const res2 = await hub.fetch(new Request("https://hub.test/v1/usage"));
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual(body1);
    expect(requests.filter((r) => r.path === "/v1/usage")).toHaveLength(usageCountAfterFirst);
  });

  it("falls back to persisted snapshot when Mac goes offline and cloud still answers 429", async () => {
    const { hub, connectRunner } = makeHub();
    let cloudAg = 0.45;
    connectRunner("cloud", { always_on: true, default: true }, () => ({
      body: {
        groups: [],
        note: "",
        accounts: [
          { name: "Claude 1", kind: "claude", plan: null, limits: [], note: "a@example.com", error: "Claude usage answered 429" },
          { name: "Antigravity", kind: "antigravity", email: "g@example.com", plan: "Google AI Ultra", limits: [{ id: "gemini-weekly", title: "Gemini, Week", remaining: cloudAg, reset: 100, key: true }], note: "Gemini 4 Neon" },
        ],
      },
    }));
    const macWs = connectRunner("mac", { always_on: false, default: false }, () => ({
      body: {
        groups: [],
        note: "",
        accounts: [
          { name: "Claude 1", kind: "claude", plan: "Max 5x", limits: [{ id: "weekly_all", title: "Week", remaining: 0.75, reset: 200, key: true }], note: "a@example.com", updated: 1000 },
          { name: "Claude 2", kind: "claude", plan: "Max 20x", limits: [{ id: "weekly_all", title: "Week", remaining: 0.9, reset: 200, key: true }], note: "b@example.com", updated: 1000 },
        ],
      },
    }));

    const first = await hub.fetch(new Request("https://hub.test/v1/usage"));
    expect(first.status).toBe(200);

    // Mac disconnects, cloud reconnects (clearing short-term memory cache) and still returns 429 for Claude 1.
    macWs.close();
    cloudAg = 0.44;
    connectRunner("cloud", { always_on: true, default: true }, () => ({
      body: {
        groups: [],
        note: "",
        accounts: [
          { name: "Claude 1", kind: "claude", plan: null, limits: [], note: "a@example.com", error: "Claude usage answered 429" },
          { name: "Antigravity", kind: "antigravity", email: "g@example.com", plan: "Google AI Ultra", limits: [{ id: "gemini-weekly", title: "Gemini, Week", remaining: cloudAg, reset: 100, key: true }], note: "Gemini 4 Neon" },
        ],
      },
    }));

    const second = await hub.fetch(new Request("https://hub.test/v1/usage"));
    expect(second.status).toBe(200);
    const body2: any = await second.json();
    expect(body2.accounts.map((a: any) => [a.name, a.plan, a.limits[0]?.remaining, a.error ?? null])).toEqual([
      ["Claude 1", "Max 5x", 0.75, null],
      ["Claude 2", "Max 20x", 0.9, null],
      ["Antigravity", "Google AI Ultra", 0.44, null],
    ]);
  });

  it("POST /v1/sessions/<id>/cancel marks the agent stopped so an immediate runner restart never auto-resumes it", async () => {
    const { hub, connectRunner } = makeHub();
    const received: any[] = [];
    const ws = connectRunner("cloud", { always_on: true, default: true }, (req) => {
      if (req.path === "/v1/sessions/S-TOP/cancel") return { status: 200, body: { ok: true } };
      return { status: 200, body: {} };
    });
    const origSend = ws.send.bind(ws);
    ws.send = (data: string) => {
      try { received.push(JSON.parse(data)); } catch { /* ignore */ }
      origSend(data);
    };

    // Adopt top-level chat and start an app turn (working=2)
    hub.board.adopt("cloud", { session_id: "S-TOP", cwd: "~", engine: "antigravity", model: "gemini-4-neon-high" });
    hub.webSocketMessage(ws as any, JSON.stringify({ type: "own_turn", session_id: "S-TOP" }));

    // Ada clicks Stop in the app
    const res = await hub.fetch(new Request("https://hub.test/v1/sessions/S-TOP/cancel", { method: "POST" }));
    expect(res.status).toBe(200);

    // Runner immediately reconnects with empty busy/own
    const before = received.length;
    hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", home: "~", engines: {}, busy: [], own: [], always_on: true, default: true }));
    const sends = received.slice(before).filter((m) => m.type === "send");
    expect(sends).toEqual([]);
  });

  it("POST /v1/sessions/<id>/engine switches a board agent through the board and forwards other conversations", async () => {
    const { hub, requests, connectRunner } = makeHub();
    const received: any[] = [];
    const engines = {
      "claude-code": { models: ["opus", "haiku"], default: "opus", family: "claude-code" },
      "claude-code-2": { models: ["opus", "haiku"], default: "opus", family: "claude-code" },
    };
    const ws = connectRunner("cloud", { always_on: true, default: true, engines }, (req) => {
      if (req.path === "/v1/sessions/LONE/model") return { status: 200, body: { ok: true } };
      return { status: 200, body: {} };
    });
    const origSend = ws.send.bind(ws);
    ws.send = (data: string) => {
      try { received.push(JSON.parse(data)); } catch { /* ignore */ }
      origSend(data);
    };
    hub.board.adopt("cloud", { session_id: "S-AG", cwd: "~", engine: "claude-code", model: "opus" });
    const before = received.length;
    const res = await hub.fetch(new Request("https://hub.test/v1/sessions/S-AG/engine", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ engine: "claude-code-2", model: "haiku" }),
    }));
    const got: any = await res.json();
    expect(got.error ?? null).toBeNull();
    expect(got).toMatchObject({ engine: "claude-code-2", model: "haiku", moved: false });
    expect(received.slice(before)).toContainEqual({ type: "set_engine", session_id: "S-AG", engine: "claude-code-2", model: "haiku" });

    const lone = await hub.fetch(new Request("https://hub.test/v1/sessions/LONE/engine", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ engine: "claude-code-2", model: "opus" }),
    }));
    expect(lone.status).toBe(200);
    const fwd = requests.find((r: any) => r.path === "/v1/sessions/LONE/model");
    expect(fwd && JSON.parse(fwd.body)).toEqual({ model: "opus", engine: "claude-code-2" });
  });

  it("forwards /v1/instructions?target=... and preserves raw string values for instructions:* in settings", async () => {
    const { hub, requests, connectRunner } = makeHub();
    const stored: Record<string, string> = {
      agentix: "shared",
      gemini: "gemini style",
      claude: "claude notes",
    };
    connectRunner("cloud", { always_on: true, default: true }, (req) => {
      if (req.path.startsWith("/v1/instructions")) {
        const u = new URL("https://x" + req.path);
        const target = u.searchParams.get("target") ?? "gemini";
        if (req.method === "POST") {
          const body = JSON.parse(req.body || "{}");
          stored[body.target ?? target] = body.text;
          return { status: 200, body: { target: body.target ?? target, text: body.text, max: 24000 } };
        }
        return { status: 200, body: { target, text: stored[target] ?? "", max: 24000 } };
      }
      if (req.path === "/v1/control") {
        if (req.method === "POST") {
          const body = JSON.parse(req.body || "{}");
          const key = body.key === "instructions" ? "instructions:gemini" : body.key;
          const target = key.replace(/^instructions:/, "");
          stored[target] = body.value;
          return { status: 200, body: { key, group: "Instructions", label: target, value: body.value } };
        }
        return {
          status: 200,
          body: {
            settings: [
              { key: "instructions:agentix", group: "Instructions", label: "agentix", value: stored.agentix },
              { key: "instructions:gemini", group: "Instructions", label: "gemini", value: stored.gemini },
              { key: "instructions:claude", group: "Instructions", label: "claude", value: stored.claude },
            ],
          },
        };
      }
      return { status: 200, body: {} };
    });

    const getRes = await hub.fetch(new Request("https://hub.test/v1/instructions?target=agentix"));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ target: "agentix", text: "shared", max: 24000 });
    expect(requests.some((r) => r.method === "GET" && r.path === "/v1/instructions?target=agentix")).toBe(true);

    // MCP `settings` read with canonical `instructions:gemini` key.
    const readGemini: any = await mcp.settings(hub, { key: "instructions:gemini" });
    expect(readGemini.isError).toBe(false);
    expect(readGemini.text).toContain("instructions:gemini");
    expect(readGemini.text).toContain("gemini style");

    // MCP `settings` write to `instructions:agentix` keeps `"true"` as a string (not JSON-parsed to boolean).
    const writeAgentix: any = await mcp.settings(hub, { key: "instructions:agentix", value: "true" });
    expect(writeAgentix.isError).toBe(false);
    expect(stored.agentix).toBe("true");
    expect(typeof stored.agentix).toBe("string");
  });
});

describe("Hub MCP caller", () => {
  async function mcp(hub: any, body: Record<string, unknown>, session?: string): Promise<{ session: string; json: any }> {
    const res = await hub.fetch(new Request("https://hub.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(session ? { "Mcp-Session-Id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    }));
    return { session: res.headers.get("Mcp-Session-Id") ?? session ?? "", json: await res.json() };
  }

  function answering(hub: any, ws: any, answer: (m: any) => Record<string, unknown>) {
    const send = ws.send;
    ws.send = (raw: string) => {
      const m = JSON.parse(raw);
      if (m.type !== "whose") return send(raw);
      queueMicrotask(() => hub.webSocketMessage(ws, JSON.stringify({ type: "whose_answer", id: m.id, ...answer(m) })));
    };
  }

  it("exposes scheduled actions and filtered headers through the MCP endpoint", async () => {
    const { hub, connectRunner } = makeHub();
    connectRunner("cloud", { always_on: true, default: true, engines: { "claude-code": { default: "opus", models: ["opus"] } } }, () => ({ body: {} }));
    startAgent(hub.board, { name: "lead", text: "hello", model: "claude-code/opus" });
    hub.board.receive("cloud", { type: "session", agent: "lead", session_id: "s-lead" });
    const call = async (name: string, args: Record<string, unknown>) => {
      const { json } = await mcp(hub, { id: 1, method: "tools/call", params: {
        name, arguments: args, _meta: { "agentix/session_id": "s-lead" },
      } });
      expect(json.result.isError).toBe(false);
      return json.result.content[0].text;
    };
    const base = { channel: "lead", title: "Alert", text: "hidden" };
    const timer = { ...base, to: ["lead"], at: new Date(Date.now() + 3600_000).toISOString(), replace_key: "watch" };
    expect(await call("post", timer)).toContain("Will post");
    expect(await call("post", { ...timer, private: true })).toContain("privately");
    expect(await call("cancel_scheduled", { replace_key: "watch" })).toContain("Cancelled");
    expect(hub.board.due()).toBeNull();
    await call("post", base);
    const headers = await call("read", { channel: "lead", titles_only: true, limit: 1, query: "hidden" });
    expect(headers).toContain("## #2 Alert");
    expect(headers).not.toContain("hidden");
  });

  it("a call alongside one that found its conversation keeps that agent instead of making an outside one", async () => {
    const { hub, connectRunner } = makeHub();
    const saved = TOOL_USE_RETRY.splice(0, Infinity, 1, 1, 1, 1);
    try {
      const ws = connectRunner("cloud", { always_on: true, default: true }, () => ({ body: {} }));
      // Claude Code writes parallel tool calls to its transcript one after another: only the first is there yet.
      answering(hub, ws, (m) => (m.tool_use_id === "toolA" ? { session_id: "S-CC" } : {}));
      const name = (hub as any).board.adopt("cloud", { session_id: "S-CC", engine: "claude-code", model: "opus", cwd: "~" }).name;
      const { session } = await mcp(hub, { id: 1, method: "initialize", params: { clientInfo: { name: "claude-code", title: "Claude Code" } } });
      const call = (id: number, tool: string) => mcp(hub, { id, method: "tools/call", params: { name: "agents", arguments: {}, _meta: { "claudecode/toolUseId": tool } } }, session);
      const [a, b] = await Promise.all([call(2, "toolA"), call(3, "toolB")]);
      expect(a.json.result.content[0].text).toContain(`@${name} (you)`);
      expect(b.json.result.content[0].text).toContain(`@${name} (you)`);
      expect((hub as any).board.list().filter((x: any) => x.machine === "external")).toHaveLength(0);
    } finally {
      TOOL_USE_RETRY.splice(0, Infinity, ...saved);
    }
  });

  it("a retired conversation's calls are refused and never take its agent back (app-bugs#155)", async () => {
    const { hub, connectRunner } = makeHub();
    const ws = connectRunner("cloud", { always_on: true, default: true }, () => ({ body: {} }));
    const board = (hub as any).board;
    const name = board.adopt("cloud", { session_id: "OLD", engine: "antigravity-2", model: "gemini-4-neon-medium", cwd: "~" }).name;
    // The runner still maps the old conversation to the agent.
    answering(hub, ws, () => ({ session_id: "OLD", engine: "antigravity-2", model: "gemini-4-neon-medium", agent: name }));
    const sql = (hub as any).ctx.storage.sql;
    sql.exec("UPDATE agents SET engine = 'claude-code', model = 'sonnet@low', session_id = NULL WHERE name = ?", name);
    sql.exec("INSERT INTO retired (session, machine, at, agent) VALUES ('OLD', 'cloud', ?, ?)", Date.now(), name);
    const { session } = await mcp(hub, { id: 1, method: "initialize", params: { clientInfo: { name: "antigravity" } } });
    const res = await mcp(hub, { id: 2, method: "tools/call", params: { name: "agents", arguments: {}, _meta: { "antigravity.google/conversation_id": "OLD" } } }, session);
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toContain("retired");
    expect(board.agent(name)).toMatchObject({ engine: "claude-code", model: "sonnet@low", session_id: null });
  });
});

describe("Hub WebSocket close resilience", () => {
  it("Hub.live() skips closing/closed sockets, preferring an open socket or falling back offline", async () => {
    const { hub, connectRunner, sockets } = makeHub();
    connectRunner("cloud", { always_on: true, default: true }, () => ({ body: { models: ["m1"], folders: [] } }));
    // Append a stale CLOSING socket after the open one (as getWebSockets() can retain during close handshake).
    let staleSent = 0;
    sockets.push({
      ws: {
        readyState: 2,
        deserializeAttachment: () => ({ always_on: true, default: true }),
        serializeAttachment() {},
        send() { staleSent += 1; throw new TypeError("Can't call WebSocket send() after close()."); },
        close() {},
      },
      tags: ["cloud"],
    });

    const okRes = await hub.fetch(new Request("https://hub.test/v1/meta"));
    expect(okRes.status).toBe(200);
    expect(staleSent).toBe(0);

    // When the only socket is CLOSED, /v1/meta returns 503 offline instead of 500.
    sockets.splice(0, 1);
    sockets[0].ws.readyState = 3;
    const offlineRes = await hub.fetch(new Request("https://hub.test/v1/meta"));
    expect(offlineRes.status).toBe(503);
    expect(staleSent).toBe(0);
  });

  it("Hub.carry() catches send() after close and falls back to copied() instead of throwing 500", async () => {
    const { hub, connectRunner } = makeHub();
    const ws = connectRunner("cloud", { always_on: true, default: true }, () => ({ body: { sessions: [], archived: [] } }));
    // Simulate a socket whose readyState still looks OPEN at selection time, then throws on send().
    ws.send = () => { throw new TypeError("Can't call WebSocket send() after close()."); };

    const listRes = await hub.fetch(new Request("https://hub.test/v1/sessions"));
    expect(listRes.status).toBe(200);
    const listBody: any = await listRes.json();
    expect(Array.isArray(listBody.sessions)).toBe(true);

    // Re-attach a socket that throws on send() for an unmirrored POST endpoint: must fall back to 503, not 500.
    const ws2 = connectRunner("cloud", { always_on: true, default: true }, () => ({ body: {} }));
    ws2.send = () => { throw new TypeError("Can't call WebSocket send() after close()."); };
    const presRes = await hub.fetch(new Request("https://hub.test/v1/presence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: true }),
    }));
    expect(presRes.status).toBe(503);
  });

  it("POST /sync/shared ignores a peer socket that throws on send() and still notifies healthy peers", async () => {
    const { hub, connectRunner } = makeHub();
    connectRunner("cloud", { always_on: true, default: true }, () => ({ body: {} }));
    const brokenPeer = connectRunner("mac", { always_on: false, default: false }, () => ({ body: {} }));
    brokenPeer.send = () => { throw new TypeError("Can't call WebSocket send() after close()."); };
    const healthyPeer = connectRunner("linux", { always_on: false, default: false }, () => ({ body: {} }));
    const received: any[] = [];
    const origSend = healthyPeer.send.bind(healthyPeer);
    healthyPeer.send = (raw: string) => {
      received.push(JSON.parse(raw));
      origSend(raw);
    };

    const res = await hub.fetch(new Request("https://hub.test/sync/shared?machine=cloud", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ put: { "a.txt": { hash: "h1", body: "aGk=", exec: false } }, gone: [] }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(received.some((m) => m.type === "shared")).toBe(true);
  });

  it("GET /exec/<machine> requires Upgrade: websocket (400) and handoff survives a dead on-demand socket", async () => {
    const { hub, connectRunner } = makeHub();
    const badRes = await hub.fetch(new Request("https://hub.test/exec/cloud"));
    expect(badRes.status).toBe(400);

    // On-demand runner whose serializeAttachment throws because the socket died mid-handoff.
    const onDemand = connectRunner("cloud", { always_on: true, default: false, on_demand: true }, () => ({ body: {} }));
    onDemand.serializeAttachment = () => { throw new TypeError("WebSocket is closed"); };
    const savedPair = (globalThis as any).WebSocketPair;
    const savedResp = globalThis.Response;
    let accepted = false;
    (globalThis as any).WebSocketPair = class {
      0 = { client: true };
      1 = { readyState: 1, close() {}, send() {}, serializeAttachment() {}, deserializeAttachment: () => null };
    };
    (globalThis as any).Response = class FakeResponse {
      constructor(public body: any, public init: any) {
        if (init?.status === 101 && init?.webSocket) accepted = true;
      }
      get status() { return this.init?.status ?? 200; }
    };
    try {
      const res = await hub.fetch(new Request("https://hub.test/exec/cloud", {
        headers: { Upgrade: "websocket" },
      }));
      expect(res.status).toBe(101);
      expect(accepted).toBe(true);
    } finally {
      (globalThis as any).WebSocketPair = savedPair;
      (globalThis as any).Response = savedResp;
    }
  });

  it("feeds environment.repos from configs into board spawn and agents", async () => {
    const { hub, connectRunner } = makeHub();
    const sent: any[] = [];
    const ws = connectRunner("cloud", { always_on: true, default: true }, () => ({ body: {} }));
    const origSend = ws.send.bind(ws);
    ws.send = (raw: string) => {
      sent.push(JSON.parse(raw));
      origSend(raw);
    };
    hub.webSocketMessage(ws as any, JSON.stringify({
      type: "hello",
      home: "~",
      default: true,
      engines: { "claude-code": { models: ["opus"], default: "opus" } },
      busy: [],
    }));

    // Seed environment config with both named and URL-only repos.
    const putRes = await hub.fetch(new Request("https://hub.test/v1/configs/environment", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        body: {
          machine: "cloud",
          repos: [
            { name: "infra", url: "https://github.com/ada/infra", branch: "main" },
            { url: "https://github.com/ada/bigrepo.git", branch: "main" },
          ],
        },
      }),
    }));
    expect(putRes.status).toBe(200);

    // Adopt a top-level agent and call spawn via admin /board/tool (same Board instance).
    const adopted = hub.board.adopt("cloud", { session_id: "S-TOP", cwd: "~/workspace", engine: "claude-code", model: "opus" });

    const agentsRes = await (await hub.fetch(new Request(`https://hub.test/api/agents/${adopted.name}/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "agents", args: {} }),
    }))).json() as { text: string; isError: boolean };
    expect(agentsRes.isError).toBe(false);
    expect(agentsRes.text).toContain("## Repos (repo)");
    expect(agentsRes.text).toContain("- infra");
    expect(agentsRes.text).toContain("- bigrepo");

    const spawnRes = await (await hub.fetch(new Request(`https://hub.test/api/agents/${adopted.name}/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "spawn",
        args: { id: "worker-1", name: "Worker 1", channel: "ch-1", brief_title: "Do", brief: "Work", repo: "bigrepo" },
      }),
    }))).json() as { text: string; isError: boolean };
    expect(spawnRes.isError).toBe(false);
    expect(spawnRes.text).toContain("cloud:~/worktrees/worker-1/bigrepo");
    expect(sent.some((m) => m.type === "send" && m.agent === "worker-1" && m.cwd === "~/worktrees/worker-1/bigrepo" && m.repo === "bigrepo")).toBe(true);
  });
});

describe("Hub offline mirror fallback and organize (app-bugs#304)", () => {
  async function seedMirrored(hub: Hub, machine: string, id: string, opts: { title?: string; unread?: boolean; worker?: boolean; archived?: boolean } = {}) {
    const res = await hub.fetch(new Request(`https://hub.test/sync/session?machine=${encodeURIComponent(machine)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        machine,
        id,
        summary: {
          id,
          title: opts.title ?? "Offline Chat",
          updated: 1000,
          sort_at: 1000,
          unread_at: opts.unread ? 1050 : 0,
          read_at: opts.unread ? 900 : 1000,
          pinned: false,
          pinned_at: 0,
          section: null,
        },
        detail: {
          id,
          title: opts.title ?? "Offline Chat",
          updated: 1000,
          sort_at: 1000,
          unread_at: opts.unread ? 1050 : 0,
          read_at: opts.unread ? 900 : 1000,
          pinned: false,
          pinned_at: 0,
          section: null,
        },
        archived: opts.archived ?? false,
        worker: opts.worker ?? false,
        stamp: "s1",
        first: true,
        items: [
          { id: "m1", ord: 1, kind: "user", text: "first" },
          { id: "m2", ord: 2, kind: "agent", text: "second" },
          { id: "m3", ord: 3, kind: "user", text: "third" },
          { id: "m4", ord: 4, kind: "agent", text: "fourth" },
        ],
      }),
    }));
    expect(res.status).toBe(200);
  }

  it("falls back to Mirror on GET /v1/sessions/<id> (and pagination/item) when another machine is online and returns 404", async () => {
    const { hub, connectRunner } = makeHub();
    connectRunner("cloud", { always_on: true, default: true }, (req) => {
      if (req.path === "/v1/sessions") return { status: 200, body: { boot: "c1", seq: 1, sessions: [], archived: [] } };
      return { status: 404, body: { error: "not found" } };
    });
    await seedMirrored(hub, "work-mac", "S-OFFLINE", { title: "资源监控" });

    // Full / paginated GET falls back to Mirror instead of returning cloud's 404.
    const page1Res = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OFFLINE?limit=2"));
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers.get("X-Agentix-Machine")).toBeNull();
    const page1: any = await page1Res.json();
    expect(page1.has_older).toBe(true);
    expect(page1.oldest_id).toBe("m3");
    expect(page1.session).toMatchObject({ id: "S-OFFLINE", title: "资源监控", offline: true, can_send: false });
    expect(page1.session.items.map((i: any) => i.id)).toEqual(["m3", "m4"]);

    const page2Res = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OFFLINE?limit=2&before=m3"));
    expect(page2Res.status).toBe(200);
    const page2: any = await page2Res.json();
    expect(page2.has_older).toBe(false);
    expect(page2.session.items.map((i: any) => i.id)).toEqual(["m1", "m2"]);

    // Item expansion falls back to Mirror too.
    const itemRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OFFLINE/items/m2"));
    expect(itemRes.status).toBe(200);
    expect(await itemRes.json()).toEqual({ item: { id: "m2", ord: 2, kind: "agent", text: "second" } });

    // Unsupported mutation on an offline mirrored session returns 503 (machine offline), not 404.
    const sendRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OFFLINE/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }));
    expect(sendRes.status).toBe(503);

    // Truly nonexistent session still returns 404.
    const missingRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-UNKNOWN?limit=10"));
    expect(missingRes.status).toBe(404);
  });

  it("returns fast 503 without probing unrelated online runners when a session's known owner is offline (app-bugs#505)", async () => {
    const { hub, connectRunner } = makeHub();
    const otherReqs: string[] = [];
    connectRunner("work-laptop", { always_on: false, default: false }, (req) => {
      otherReqs.push(`${req.method} ${req.path}`);
      return { status: 404, body: { error: "not found" } };
    });

    // 1) Mirrored session owned by offline `cloud`: POST /messages returns 503 with zero probes to `work-laptop`.
    await seedMirrored(hub, "cloud", "S-MIRROR-OFF", { title: "Restarting" });
    const mirrorSend = await hub.fetch(new Request("https://hub.test/v1/sessions/S-MIRROR-OFF/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }));
    expect(mirrorSend.status).toBe(503);
    expect(otherReqs).toEqual([]);

    // 2) Unmirrored Board-owned session on offline `cloud`: also returns 503 with zero probes (never 404).
    const owner = hub.board.adopt("cloud", { session_id: "S-BOARD-OFF", cwd: "~/workspace", engine: "claude-code", model: "opus" });
    expect(hub.board.bySession("S-BOARD-OFF")?.name).toBe(owner.name);
    const boardSend = await hub.fetch(new Request("https://hub.test/v1/sessions/S-BOARD-OFF/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "still there?" }),
    }));
    expect(boardSend.status).toBe(503);
    expect(otherReqs).toEqual([]);
  });

  it("supports POST /v1/sessions/<id>/organize (pin/rename) and /read on offline Mirror sessions while another runner is online, emitting pins/list events", async () => {
    const { hub, connectRunner, sockets } = makeHub();
    connectRunner("cloud", { always_on: true, default: true }, (req) => {
      if (req.path === "/v1/sessions" || req.path.startsWith("/v1/sessions?")) return { status: 200, body: { boot: "c1", seq: 1, sessions: [], archived: [] } };
      return { status: 404, body: { error: "not found" } };
    });
    await seedMirrored(hub, "codelab-neo", "S-PONG", { title: "Reply with just the word pong", unread: true });

    hub.board.adopt("codelab-neo", { session_id: "S-PONG" });
    // Attach a fake app feed socket to verify sidebar refresh events.
    const feedEvents: any[] = [];
    sockets.push({
      ws: {
        readyState: 1,
        send(raw: string) { feedEvents.push(JSON.parse(raw)); },
        close() {},
      },
      tags: ["feed"],
    });

    // Pin + rename offline mirror session brings it into the pin sidebar and broadcasts pins/list.
    const renameRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-PONG/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Old Pong", pin: "toplevel" }),
    }));
    expect(renameRes.status).toBe(200);
    expect(await renameRes.json()).toEqual({ ok: true });
    expect(feedEvents.some((e) => typeof e.e === "string" && e.e.includes('"type":"pins"'))).toBe(true);

    let list: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
    expect(list.sessions.map((s: any) => s.id)).toEqual(["home-everything", "S-PONG"]);
    expect(list.sessions[1]).toMatchObject({ id: "S-PONG", title: "Old Pong", pin: "toplevel", pin_order: 1000 });
    expect(list.sessions[1].unread_at).toBeGreaterThan(list.sessions[1].read_at);

    // Marking read clears unread dot and broadcasts list.
    feedEvents.length = 0;
    const readRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-PONG/read", { method: "POST" }));
    expect(readRes.status).toBe(200);
    expect(feedEvents.some((e) => typeof e.e === "string" && e.e.includes('"type":"list"'))).toBe(true);
    list = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
    expect(list.sessions[1].read_at).toBeGreaterThanOrEqual(list.sessions[1].unread_at);

    // Unpin removes it from the sidebar.
    feedEvents.length = 0;
    const unpinRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-PONG/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "none" }),
    }));
    expect(unpinRes.status).toBe(200);
    expect(await unpinRes.json()).toEqual({ ok: true });
    expect(feedEvents.some((e) => typeof e.e === "string" && e.e.includes('"type":"pins"'))).toBe(true);

    list = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
    expect(list.sessions.map((s: { id: string }) => s.id)).toEqual(["home-everything"]);
  });

  it("excludes unpinned retired sessions from pin sidebar while still allowing direct Mirror reads", async () => {
    const { hub, connectRunner } = makeHub();
    const ws = connectRunner("cloud", { always_on: true, default: true }, (req) => {
      if (req.path === "/v1/sessions" || req.path.startsWith("/v1/sessions?")) return { status: 200, body: { boot: "c1", seq: 1, sessions: [{ id: "S-LEAD", title: "大项目", updated: 2000 }], archived: [] } };
      return { status: 404, body: { error: "not found" } };
    });
    hub.webSocketMessage(ws as any, JSON.stringify({
      type: "hello", home: "~", default: true,
      engines: { antigravity: { models: ["gemini-4-neon-high"], default: "gemini-4-neon-high" } },
      busy: [],
    }));

    const board = (hub as any).board;
    const pinned = board.adopt("cloud", { session_id: "S-LEAD", cwd: "~/workspace", engine: "antigravity", model: "gemini-4-neon-high" });
    board.setPin(pinned.name, "toplevel");
    const sql = (hub as any).ctx.storage.sql;
    sql.exec(
      "INSERT INTO retired (session, machine, at, agent) VALUES ('S-OLD-RW', 'work-mac', ?, 'resource-watch')",
      Date.now(),
    );
    await seedMirrored(hub, "work-mac", "S-OLD-RW", { title: "资源监控", worker: false, archived: false });

    // Pin sidebar only lists pinned sessions.
    const list: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
    expect(list.sessions.map((s: any) => s.id)).toEqual(["home-everything", "S-LEAD"]);

    // Opening the retired session directly still serves Mirror instead of 404.
    const detailRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD-RW?limit=10"));
    expect(detailRes.status).toBe(200);
    const detail: any = await detailRes.json();
    expect(detail.session).toMatchObject({ id: "S-OLD-RW", title: "资源监控", offline: true, can_send: false });
  });

  it("supports POST /v1/sessions/<id>/organize even when every runner is offline", async () => {
    const { hub } = makeHub();
    await seedMirrored(hub, "work-mac", "S-SOLO", { title: "Solo Offline" });

    hub.board.adopt("work-mac", { session_id: "S-SOLO" });
    const pinRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-SOLO/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "toplevel" }),
    }));
    expect(pinRes.status).toBe(200);
    expect(await pinRes.json()).toEqual({ ok: true });

    let list: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
    expect(list.sessions.map((s: any) => s.id)).toEqual(["S-SOLO"]);

    const unpinRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-SOLO/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "none" }),
    }));
    expect(unpinRes.status).toBe(200);
    list = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
    expect(list.sessions).toEqual([]);
  });

  it("never routes requests into a pre-hello runner socket and routes immediately once hello completes", async () => {
    const { hub, sockets } = makeHub();
    const savedPair = (globalThis as any).WebSocketPair;
    const savedResp = globalThis.Response;
    let serverWs: any = null;
    const sent: any[] = [];
    (globalThis as any).WebSocketPair = class {
      0: any;
      1: any;
      constructor() {
        let attachment: unknown = null;
        const pending = new Map<number, { path: string }>();
        this[0] = {};
        this[1] = {
          readyState: 1,
          serializeAttachment(v: unknown) { attachment = v; },
          deserializeAttachment() { return attachment; },
          send(raw: string) {
            const msg = JSON.parse(raw);
            sent.push(msg);
            if (msg.type === "http") {
              pending.set(msg.id, { path: msg.path });
              if (msg.path === "/v1/meta") {
                const wsSelf = this;
                queueMicrotask(() => {
                  hub.webSocketMessage(wsSelf as any, JSON.stringify({
                    type: "http_head", id: msg.id, status: 200, headers: { "Content-Type": "application/json" },
                  }));
                  hub.webSocketMessage(wsSelf as any, JSON.stringify({
                    type: "http_body", id: msg.id, data: Buffer.from(JSON.stringify({ models: ["m1"], folders: [] })).toString("base64"),
                  }));
                  hub.webSocketMessage(wsSelf as any, JSON.stringify({ type: "http_end", id: msg.id }));
                });
              }
            }
          },
          close() { this.readyState = 3; },
        };
        serverWs = this[1];
      }
    };
    (globalThis as any).Response = class extends savedResp {
      constructor(body: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
      }
    };
    try {
      const up = await hub.fetch(new Request("https://hub.test/exec/cloud", { headers: { Upgrade: "websocket" } }));
      expect(up.status).toBe(200);
      expect(sockets.length).toBe(1);
      expect(serverWs.deserializeAttachment()).toMatchObject({ ready: false });

      // Before `hello`, Hub must NOT tunnel /v1/meta into the half-open socket (no hang; returns 503 immediately).
      const beforeMeta = await hub.fetch(new Request("https://hub.test/v1/meta"));
      expect(beforeMeta.status).toBe(503);
      expect(sent.filter((m) => m.type === "http")).toEqual([]);

      // Once `hello` arrives, Hub calls `follow(ws)` and marks the socket ready for routing.
      hub.webSocketMessage(serverWs, JSON.stringify({
        type: "hello", home: "~", engines: {}, busy: [], own: [], always_on: true, default: true,
      }));
      expect(serverWs.deserializeAttachment()).toMatchObject({ ready: true });
      expect(sent.some((m) => m.type === "http" && String(m.path).startsWith("/v1/events"))).toBe(true);

      const afterMeta = await hub.fetch(new Request("https://hub.test/v1/meta"));
      expect(afterMeta.status).toBe(200);
      expect(await afterMeta.json()).toMatchObject({ models: ["m1"] });
    } finally {
      (globalThis as any).WebSocketPair = savedPair;
      (globalThis as any).Response = savedResp;
    }
  });

  it("auto-recycles cold direct POST /v1/sessions/<id>/messages with capability gates, 409 fallback, concurrent queuing, and retired redirect", async () => {
    const { hub } = makeHub();
    const savedPair = (globalThis as any).WebSocketPair;
    const savedResp = globalThis.Response;
    let serverWs: any = null;
    const httpCalls: { method: string; path: string; body: any }[] = [];
    let nextCreateMode: "ok" | "busy" | "defer" = "ok";
    let releaseDeferredCreate: (() => void) | null = null;
    let createdSeq = 0;
    (globalThis as any).WebSocketPair = class {
      0: any;
      1: any;
      constructor() {
        let attachment: unknown = null;
        const pending = new Map<number, { method: string; path: string; chunks: number; parts: string[] }>();
        this[0] = {};
        this[1] = {
          readyState: 1,
          serializeAttachment(v: unknown) { attachment = v; },
          deserializeAttachment() { return attachment; },
          send(raw: string) {
            const msg = JSON.parse(raw);
            const wsSelf = this;
            const respond = (id: number, status: number, payload: unknown) => {
              queueMicrotask(() => {
                hub.webSocketMessage(wsSelf as any, JSON.stringify({
                  type: "http_head", id, status, headers: { "Content-Type": "application/json" },
                }));
                hub.webSocketMessage(wsSelf as any, JSON.stringify({
                  type: "http_body", id, data: Buffer.from(JSON.stringify(payload)).toString("base64"),
                }));
                hub.webSocketMessage(wsSelf as any, JSON.stringify({ type: "http_end", id }));
              });
            };
            const finish = (id: number, req: { method: string; path: string; parts: string[] }) => {
              const rawBody = Buffer.concat(req.parts.map((p) => Buffer.from(p, "base64"))).toString("utf8");
              const decoded = rawBody ? JSON.parse(rawBody) : null;
              httpCalls.push({ method: req.method, path: req.path, body: decoded });
              if (req.method === "POST" && req.path === "/v1/sessions") {
                if (nextCreateMode === "busy") {
                  respond(id, 409, { error: "recycle_busy", working: false, held: true });
                } else {
                  createdSeq += 1;
                  const newId = createdSeq === 1 ? "S-NEW" : `S-NEW-${createdSeq}`;
                  const reply = () => respond(id, 200, {
                    session: { id: newId, title: "Lead", working: true, waiting_on_you: false, updated: Date.now() / 1000, preview: "继续推进" },
                    item: { id: `live${createdSeq}`, kind: "user", text: "继续推进" },
                  });
                  if (nextCreateMode === "defer") {
                    releaseDeferredCreate = reply;
                  } else {
                    reply();
                  }
                }
              } else if (req.method === "POST" && req.path.endsWith("/messages")) {
                respond(id, 202, { ok: true, item: { id: "live-msg", kind: "user", text: decoded?.text ?? "" } });
              }
            };
            if (msg.type === "http") {
              const req = { method: msg.method, path: msg.path, chunks: Number(msg.chunks || 0), parts: [] as string[] };
              if (req.chunks === 0) finish(msg.id, req);
              else pending.set(msg.id, req);
            } else if (msg.type === "http_data") {
              const req = pending.get(msg.id);
              if (req) {
                req.parts.push(msg.data);
                if (req.parts.length >= req.chunks) {
                  pending.delete(msg.id);
                  finish(msg.id, req);
                }
              }
            }
          },
          close() { this.readyState = 3; },
        };
        serverWs = this[1];
      }
    };
    (globalThis as any).Response = class extends savedResp {
      constructor(body: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
      }
    };
    try {
      await hub.fetch(new Request("https://hub.test/exec/cloud", { headers: { Upgrade: "websocket" } }));
      // First connect with legacy runner capability recycle=1 (P1-1).
      hub.webSocketMessage(serverWs, JSON.stringify({
        type: "hello",
        home: "~",
        engines: { "claude-code": { models: ["opus@high"], default: "opus@high" } },
        busy: [],
        own: [],
        held: [],
        always_on: true,
        default: true,
        recycle: 1,
      }));
      const board = (hub as any).board;
      const sql = (hub as any).ctx.storage.sql;
      board.adopt("cloud", {
        session_id: "S-OLD",
        cwd: "~/workspace",
        engine: "claude-code",
        model: "opus@high",
      });
      const ag = board.bySession("S-OLD");
      board.setPin(ag.name, "toplevel");
      const oldIdleAt = Date.now() - 150 * 60_000;
      sql.exec(
        "UPDATE agents SET last_idle_at = ?, context_used = 210000, look = ? WHERE name = ?",
        oldIdleAt,
        JSON.stringify({ color: "#3b82f6", shape: "rocket" }),
        ag.name,
      );

      // 0a) P1-1: Legacy runner (recycle=1) MUST NOT trigger direct-message recycle even with X-Agentix-Recycle: 1.
      const legRunnerRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
        body: JSON.stringify({ text: "旧 runner", device: "Mac" }),
      }));
      expect(legRunnerRes.status).toBe(202);
      expect(httpCalls.some((c) => c.path === "/v1/sessions")).toBe(false);

      // Upgrade runner capability to recycle=2.
      hub.webSocketMessage(serverWs, JSON.stringify({
        type: "hello",
        home: "~",
        engines: { "claude-code": { models: ["opus@high"], default: "opus@high" } },
        busy: [],
        own: [],
        held: [],
        always_on: true,
        default: true,
        recycle: 2,
      }));

      // 0b) P0-3: Legacy client WITHOUT X-Agentix-Recycle: 1 MUST NOT trigger direct-message recycle.
      const legClientRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "旧 App", device: "iPhone" }),
      }));
      expect(legClientRes.status).toBe(202);
      expect(httpCalls.some((c) => c.path === "/v1/sessions")).toBe(false);

      // 1) Slash command must NOT trigger user recycle.
      const slashRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
        body: JSON.stringify({ text: "/compact", device: "Mac" }),
      }));
      expect(slashRes.status).toBe(202);
      expect(httpCalls.some((c) => c.path === "/v1/sessions")).toBe(false);

      // 2) 409 recycle_busy (held) sets local_busy and transparently falls back to /v1/sessions/S-OLD/messages.
      nextCreateMode = "busy";
      const busyRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
        body: JSON.stringify({ text: "看看进展", device: "Mac" }),
      }));
      expect(busyRes.status).toBe(202);
      expect(board.agent(ag.name).local_busy).toBe(1);
      expect(board.agent(ag.name).session_id).toBe("S-OLD");
      expect(httpCalls.some((c) => c.path === "/v1/sessions/S-OLD/messages" && c.body?.text === "看看进展")).toBe(true);

      // 3) P0-1 + P0-2 + P2-1: Concurrent double-send during in-flight recycle queues msg2 and redirects it to S-NEW!
      board.markLocalBusy(ag.name, false);
      nextCreateMode = "defer";
      const msg1Promise = hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
        body: JSON.stringify({ text: "继续推进", device: "Mac" }),
      }));
      for (let i = 0; i < 10 && !releaseDeferredCreate; i++) await Promise.resolve();
      expect(typeof releaseDeferredCreate).toBe("function");
      const msg2Promise = hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
        body: JSON.stringify({ text: "顺便看下日志", device: "Mac" }),
      }));
      for (let i = 0; i < 5; i++) await Promise.resolve();
      // Neither msg2 nor anything else should have hit S-OLD while msg1 is recycling.
      expect(httpCalls.some((c) => c.path === "/v1/sessions/S-OLD/messages" && c.body?.text === "顺便看下日志")).toBe(false);
      releaseDeferredCreate!();
      const [recRes, msg2Res] = await Promise.all([msg1Promise, msg2Promise]);

      expect(recRes.status).toBe(200);
      const recBody: any = await recRes.json();
      expect(recBody.recycled_to).toBe("S-NEW");
      expect(recBody.agent).toBe(ag.name);
      expect(recBody.session.id).toBe("S-NEW");
      expect(recBody.session.pin).toBe("toplevel");
      expect(recBody.session.color).toBe("#3b82f6");
      expect(recBody.session.shape).toBe("rocket");
      expect(recBody.item.text).toBe("继续推进");
      const createReq = httpCalls.filter((c) => c.path === "/v1/sessions").at(-1)!;
      expect(createReq.body.recycle_from).toBe("S-OLD");
      expect(createReq.body.engine).toBe("claude");
      expect(createReq.body.device).toBe("Mac");
      expect(createReq.body.text).toMatch(/^<agentix-handoff>\n[\s\S]*<\/agentix-handoff>\n\n继续推进$/);
      expect(board.agent(ag.name).session_id).toBe("S-NEW");
      expect(board.agent(ag.name).context_used).toBe(0);
      expect(board.agent(ag.name).working).toBe(2);

      // msg2 was redirected to S-NEW (never S-OLD) and returns recycled_to: S-NEW!
      expect(msg2Res.status).toBe(202);
      const msg2Body: any = await msg2Res.json();
      expect(msg2Body.recycled_to).toBe("S-NEW");
      expect(msg2Body.agent).toBe(ag.name);
      expect(httpCalls.some((c) => c.path === "/v1/sessions/S-NEW/messages" && c.body?.text === "顺便看下日志")).toBe(true);
      expect(httpCalls.some((c) => c.path === "/v1/sessions/S-OLD/messages" && c.body?.text === "顺便看下日志")).toBe(false);

      // 4) P0-1: Post-retire message sent to S-OLD from another stale device redirects to S-NEW!
      const msg3Res = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "旧设备补发", device: "iPhone" }),
      }));
      expect(msg3Res.status).toBe(202);
      const msg3Body: any = await msg3Res.json();
      expect(msg3Body.recycled_to).toBe("S-NEW");
      expect(httpCalls.some((c) => c.path === "/v1/sessions/S-NEW/messages" && c.body?.text === "旧设备补发")).toBe(true);
      expect(httpCalls.some((c) => c.path === "/v1/sessions/S-OLD/messages" && c.body?.text === "旧设备补发")).toBe(false);

      // 5) Attachment-only (empty text) cold message also recycles cleanly.
      sql.exec("UPDATE agents SET working = 0, last_idle_at = ?, context_used = 220000 WHERE name = ?", oldIdleAt, ag.name);
      nextCreateMode = "ok";
      const attRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-NEW/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
        body: JSON.stringify({ text: "", attachments: [{ name: "shot.png", mime: "image/png", data: "AA==" }], device: "iPhone" }),
      }));
      expect(attRes.status).toBe(200);
      const attBody: any = await attRes.json();
      expect(attBody.recycled_to).toBe("S-NEW-2");
      const attCreate = httpCalls.filter((c) => c.path === "/v1/sessions").at(-1)!;
      expect(attCreate.body.attachments).toHaveLength(1);
      expect(attCreate.body.text).toMatch(/^<agentix-handoff>\n[\s\S]*<\/agentix-handoff>$/);
    } finally {
      (globalThis as any).WebSocketPair = savedPair;
      (globalThis as any).Response = savedResp;
    }
  });
});

describe("the person the board works for", () => {
  it("uses the configured identity, and the channels page shows their posts with ?person=1", async () => {
    try {
      setPerson("grace", "Grace", "he");
      const { hub } = makeHub();
      expect(person).toMatchObject({ id: "grace", name: "Grace", him: "him", his: "his" });
      const shown: boolean[] = [];
      (hub as any).board.channels = (_hours: number, withPerson: boolean) => (shown.push(withPerson), {});
      for (const query of ["", "?person=1", "?grace=1", "?ada=1"]) await hub.fetch(new Request(`https://hub.test/api/channels${query}`));
      expect(shown).toEqual([false, true, false, false]);
    } finally {
      setPerson("ada", "Ada", "she", "zh");
    }
  });
});

describe("MCP explicit messaging _meta forwarding", () => {
  it.each([
    ["request_decision", { question: "Choose", options: [{ label: "A" }, { label: "B" }], recommended: 0, reason: "Cost" }],
    ["post_widget", { text: "Results", widget: { type: "ui-card", widget_code: "<ui-card>Results</ui-card>" } }],
  ] as const)("closes a runner turn through MCP %s without a reply gate bounce", async (name, args) => {
    const { hub, connectRunner } = makeHub();
    connectRunner("cloud", { always_on: true, default: true, messaging: 2, engines: { "claude-code": { default: "opus", models: ["opus"] } } }, () => ({ body: { ok: true } }));
    startAgent(hub.board, { name: "lead", text: "hi", model: "claude-code/opus" });
    hub.board.receive("cloud", { type: "session", agent: "lead", session_id: "sess-lead" });
    const turn = hub.board.agent("lead")!.turn;
    const res = await hub.fetch(new Request("https://hub.test/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Agentix-Session": "sess-lead" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...args, last_message: true } } }),
    }));
    expect(await res.json()).toMatchObject({ result: { isError: false, _meta: { "claude/endTurn": true } } });
    expect(hub.board.userMessages("lead")).toMatchObject([{ last_message: true }]);
    expect(hub.board.agent("lead")).toMatchObject({ turn_outcome: "answered", closed_turn: turn, closed_at: expect.any(Number) });
    hub.board.receive("cloud", { type: "turn_end", agent: "lead", turn, stop: "end_turn" });
    expect(hub.board.agent("lead")).toMatchObject({ turn, working: 0, turn_nudge_count: 0 });
  });

  it("forwards _meta['claude/endTurn']=true on send_message(last_message=true) and no_reply_needed, and omits it on interim or errors", async () => {
    const { hub, connectRunner } = makeHub();
    connectRunner("cloud", { always_on: true, default: true, messaging: 2, engines: { "claude-code": { default: "opus", models: ["opus"] } } }, () => ({ body: { ok: true } }));
    startAgent(hub.board, { name: "lead", text: "hi", model: "claude-code/opus" });
    (hub as any).board.receive("cloud", { type: "session", agent: "lead", session_id: "sess-lead" });

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await hub.fetch(new Request("https://hub.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Session": "sess-lead" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      }));
      expect(res.status).toBe(200);
      return ((await res.json()) as any).result;
    };

    const listTools = async (id: number, session?: string) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session) headers["X-Agentix-Session"] = session;
      const res = await hub.fetch(new Request("https://hub.test/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
      }));
      expect(res.status).toBe(200);
      return (((await res.json()) as any).result.tools as any[]).map((t) => t.name);
    };

    // Explicit messaging tools are always exposed in tools/list.
    const defaultNames = await listTools(10, "sess-lead");
    expect(await listTools(11)).toEqual(defaultNames);
    expect(defaultNames).toContain("send_message");
    expect(defaultNames).toContain("post_widget");
    expect(defaultNames).toContain("request_decision");
    expect(defaultNames).toContain("no_reply_needed");
    expect(defaultNames).toContain("update_message");
    expect(defaultNames).toContain("report_issue");

    const interim = await callTool(1, "send_message", { text: "先看一眼。" });
    expect(interim.isError).toBe(false);
    expect(interim._meta).toBeUndefined();

    const bad = await callTool(2, "send_message", { text: "   ", last_message: true });
    expect(bad.isError).toBe(true);
    expect(bad._meta).toBeUndefined();

    const finalMsg = await callTool(3, "send_message", { text: "看完了。", last_message: true });
    expect(finalMsg.isError).toBe(false);
    expect(finalMsg._meta).toEqual({ "claude/endTurn": true });

    const badSilent = await callTool(4, "no_reply_needed", { reason: "unknown_reason" });
    expect(badSilent.isError).toBe(true);
    expect(badSilent._meta).toBeUndefined();

    const silent = await callTool(5, "no_reply_needed", { reason: "duplicate" });
    expect(silent.isError).toBe(false);
    expect(silent._meta).toEqual({ "claude/endTurn": true });

    const issue1 = await callTool(6, "report_issue", { component: "mcp:calendar", summary: "401 expired" });
    expect(issue1.isError).toBe(false);
    expect(issue1.content[0].text).toBe("Recorded (issues#1). No reply will arrive during this run.");

    const issue2 = await callTool(7, "report_issue", { component: "mcp:calendar", summary: "401 expired", details: "second hit" });
    expect(issue2.isError).toBe(false);
    expect(issue2.content[0].text).toBe("Recorded (duplicate #2, issues#1). No reply will arrive during this run.");
  });
});

describe("manual context recycle (HTTP /recycle, slash /recycle, /v1/complete/commands, MCP update.recycle)", () => {
  it("supports POST /v1/sessions/<id>/recycle, /recycle slash command, command autocomplete, and MCP update(recycle=true)", async () => {
    const { hub, connectRunner } = makeHub({ EXPLICIT_MESSAGING: "1" });
    const runnerCalls: { method: string; path: string; body: any }[] = [];
    let createMode: "ok" | "busy_held" | "busy_working" = "ok";
    let seq = 0;

    connectRunner(
      "cloud",
      {
        always_on: true,
        default: true,
        messaging: 2,
        recycle: 2,
        engines: {
          "claude-code": { default: "opus@high", models: ["opus@high"] },
          codex: { default: "gpt-6.3-astra@high", models: ["gpt-6.3-astra@high"] },
        },
      },
      (req) => {
        const { method, path } = req;
        const body = req.body ? JSON.parse(req.body) : null;
        runnerCalls.push({ method, path, body });
        if (method === "GET" && path.startsWith("/v1/complete/commands")) {
          return { body: { commands: [{ name: "compact", description: "Compact context", hint: "" }] } };
        }
        if (method === "GET" && /^\/v1\/sessions\/[^/]+\/info/.test(path)) {
          const nowSec = Date.now() / 1000;
          return {
            body: {
              id: "S-MANUAL-3",
              messages: 1,
              steps: 0,
              activity48h: { start: nowSec - 48 * 3600, end: nowSec, workingSeconds: 120, intervals: [[nowSec - 600, nowSec - 480]], compactions: [] },
              cost48h: { start: nowSec - 48 * 3600, end: nowSec, total: 1.25, estimated: false, calls: 2, cacheHit: 0.8, models: [], groups: [], buckets: Array(24).fill(0) },
            },
          };
        }
        if (method === "POST" && path === "/v1/sessions") {
          if (createMode === "busy_held") {
            return { status: 409, body: { error: "recycle_busy", working: false, held: true } };
          }
          if (createMode === "busy_working") {
            return { status: 409, body: { error: "recycle_busy", working: true, held: false } };
          }
          seq += 1;
          const newId = `S-MANUAL-${seq}`;
          return {
            status: 200,
            body: {
              session: { id: newId, title: "Ops", working: true, waiting_on_you: false, updated: Date.now() / 1000 },
              item: { id: `m-${seq}`, kind: "user", text: "/recycle" },
            },
          };
        }
        if (method === "POST" && path.endsWith("/messages")) {
          return { status: 202, body: { ok: true, item: { id: "msg-pass", kind: "user", text: body?.text ?? "" } } };
        }
        return { body: { ok: true } };
      },
    );

    const board = (hub as any).board;
    const sql = (hub as any).ctx.storage.sql;
    startAgent(hub.board, { name: "lead", text: "coordinate team", model: "claude-code/opus@high" });
    board.receive("cloud", { type: "session", agent: "lead", session_id: "S-LEAD-1" });
    startAgent(hub.board, { name: "ops", text: "watch deploys", model: "claude-code/opus@high" });
    board.receive("cloud", { type: "session", agent: "ops", session_id: "S-OPS-1" });
    // Finish initial turn cleanly so ops is idle with small context (10k) and 0 idle time.
    board.call(board.agent("ops"), "no_reply_needed", { reason: "nothing_to_add" });
    board.receive("cloud", { type: "turn_end", agent: "ops", turn: board.agent("ops").turn, stop: "end_turn", context_used: 10_000 });
    expect(board.agent("ops").working).toBe(0);

    // 1) /v1/complete/commands injects `recycle` only when ?session=... is present.
    const cmdWithSession: any = await (await hub.fetch(new Request("https://hub.test/v1/complete/commands?session=S-OPS-1"))).json();
    expect(cmdWithSession.commands.map((c: any) => c.name)).toEqual(["recycle", "compact"]);
    const cmdNewChat: any = await (await hub.fetch(new Request("https://hub.test/v1/complete/commands"))).json();
    expect(cmdNewChat.commands.map((c: any) => c.name)).toEqual(["compact"]);

    // 2) Runner 409 recycle_busy (held) blocks manual /recycle with 409 and NEVER forwards `/recycle` to engine.
    createMode = "busy_held";
    const heldSlashRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OPS-1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "/recycle", device: "Mac" }),
    }));
    expect(heldSlashRes.status).toBe(409);
    expect(board.agent("ops").local_busy).toBe(1);
    expect(runnerCalls.some((c) => c.path === "/v1/sessions/S-OPS-1/messages")).toBe(false);

    // 3) Clear local_busy -> POST /v1/sessions/S-OPS-1/recycle succeeds even at 0m idle & 10k tokens, upgrades messaging_active, and records recycle step.
    board.markLocalBusy("ops", false);
    createMode = "ok";
    const httpRecRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OPS-1/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "Mac" }),
    }));
    expect(httpRecRes.status).toBe(200);
    const httpRecBody: any = await httpRecRes.json();
    expect(httpRecBody.recycled_to).toBe("S-MANUAL-1");
    expect(httpRecBody.agent).toBe("ops");
    expect(board.agent("ops").session_id).toBe("S-MANUAL-1");
    expect(board.agent("ops").messaging_active).toBe(1);
    expect(board.agent("ops").working).toBe(2);
    expect(board.agent("ops").turn_source).toBe("person");
    expect(board.recycleTimestamps("S-MANUAL-1", 0).length).toBe(1);
    const firstCreate = runnerCalls.filter((c) => c.path === "/v1/sessions").at(-1)!;
    expect(firstCreate.body.recycle_from).toBe("S-OPS-1");
    expect(firstCreate.body.text).toMatch(/^<agentix-handoff>\n[\s\S]*<\/agentix-handoff>\n\n\/recycle$/);

    // Clicking recycle again on the already-retired S-OPS-1 is idempotent and points to S-MANUAL-1.
    const repeatRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OPS-1/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }));
    expect(repeatRes.status).toBe(200);
    expect(await repeatRes.json()).toMatchObject({ ok: true, recycled_to: "S-MANUAL-1", already_recycled: true });

    // While ops is working (working=2), manual recycle returns 409.
    const workingRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-MANUAL-1/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }));
    expect(workingRes.status).toBe(409);

    // Finish turn via explicit send_message + own_end so ops becomes idle without Reply Gate nudge.
    board.call(board.agent("ops"), "send_message", { text: "上下文已回收，继续跟进部署。", last_message: true });
    board.receive("cloud", { type: "own_end", session_id: "S-MANUAL-1", stop: "end_turn" });
    expect(board.agent("ops").working).toBe(0);

    // 4) `/recycle <follow-up>` via POST /v1/sessions/<id>/messages strips `/recycle` and passes follow-up cleanly.
    const slashFollowRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-MANUAL-1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "/recycle 查一下云端健康度", device: "iPhone" }),
    }));
    expect(slashFollowRes.status).toBe(200);
    const slashFollowBody: any = await slashFollowRes.json();
    expect(slashFollowBody.recycled_to).toBe("S-MANUAL-2");
    const followCreate = runnerCalls.filter((c) => c.path === "/v1/sessions").at(-1)!;
    expect(followCreate.body.text).toMatch(/^<agentix-handoff>\n[\s\S]*<\/agentix-handoff>\n\n查一下云端健康度$/);

    // Old client without X-Agentix-Recycle header gets a clear 400 instead of forwarding raw `/recycle`.
    board.call(board.agent("ops"), "send_message", { text: "云端健康度正常。", last_message: true });
    board.receive("cloud", { type: "own_end", session_id: "S-MANUAL-2", stop: "end_turn" });
    const oldClientSlash = await hub.fetch(new Request("https://hub.test/v1/sessions/S-MANUAL-2/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "/recycle" }),
    }));
    expect(oldClientSlash.status).toBe(400);
    expect(runnerCalls.some((c) => c.path === "/v1/sessions/S-MANUAL-2/messages")).toBe(false);

    // 5) MCP update(agent, recycle=true): refuses self-recycle and invalid combos, succeeds on idle peer with companion edits.
    const callMcp = async (id: number, args: Record<string, unknown>) => {
      const res = await hub.fetch(new Request("https://hub.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agentix-Session": "S-LEAD-1" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "update", arguments: args } }),
      }));
      expect(res.status).toBe(200);
      return ((await res.json()) as any).result;
    };

    const selfRefusal = await callMcp(1, { recycle: true });
    expect(selfRefusal.isError).toBe(true);

    const comboRefusal = await callMcp(2, { agent: "ops", kill: true, recycle: true });
    expect(comboRefusal.isError).toBe(true);

    const moveComboRefusal = await callMcp(3, { agent: "ops", model: "codex/gpt-6.3-astra@high", recycle: true });
    expect(moveComboRefusal.isError).toBe(true);

    const peerRec = await callMcp(4, { agent: "ops", name: "运维值班", recycle: true });
    expect(peerRec.isError).toBe(false);
    expect(peerRec.content[0].text).toContain("recycled conversation S-MANUAL-2 -> S-MANUAL-3");
    expect(board.agent("ops").session_id).toBe("S-MANUAL-3");
    expect(board.agent("ops").display_name).toBe("运维值班");
    expect(board.agent("ops").working).toBe(2);
    expect(board.agent("ops").turn_source).toBe("board");
    const peerCreate = runnerCalls.filter((c) => c.path === "/v1/sessions").at(-1)!;
    expect(peerCreate.body.by).toBe("board");
    expect(peerCreate.body.title).toBe("运维值班");
    expect(peerCreate.body.text).toContain('no_reply_needed(reason="nothing_to_add")');

    // 6) GET /v1/sessions/<id>/info attaches same-machine 72h retired sessions via `?also=` (excluding >72h stale retired), injects recycles, and attaches triggers.
    sql.exec("INSERT INTO retired (session, machine, at, agent) VALUES (?, ?, ?, ?)", "S-ANCIENT", "cloud", Date.now() - 96 * 3600_000, "ops");
    const infoRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-MANUAL-3/info"));
    expect(infoRes.status).toBe(200);
    const infoBody: any = await infoRes.json();
    const infoCall = runnerCalls.filter((c) => c.method === "GET" && c.path.includes("/v1/sessions/S-MANUAL-3/info")).at(-1)!;
    const alsoParam = new URL(`https://hub.test${infoCall.path}`).searchParams.get("also") ?? "";
    const alsoList = alsoParam.split(",").filter(Boolean);
    expect(alsoList).toContain("S-MANUAL-2");
    expect(alsoList).toContain("S-MANUAL-1");
    expect(alsoList).toContain("S-OPS-1");
    expect(alsoList).not.toContain("S-ANCIENT");
    expect(infoBody.activity48h.recycles.length).toBe(3);
    expect(infoBody.cost48h.total).toBe(1.25);
    expect(Array.isArray(infoBody.triggers.scheduledWakes)).toBe(true);
    expect(Array.isArray(infoBody.triggers.subscriptions)).toBe(true);
  });

  it("stitches retired predecessor transcripts seamlessly across recycles, pagination, item expansion, and offline Mirror", async () => {
    const { hub, connectRunner } = makeHub();
    const runnerCalls: string[] = [];

    const store: Record<string, { title: string; items: Array<Record<string, any>> }> = {
      "S-PREV-0": {
        title: "Lead",
        items: [
          { id: "s0", ord: 0, kind: "user", text: "gen0-u0" },
          { id: "s1", ord: 4, kind: "agent", text: "gen0-a1" },
          { id: "s2", ord: 8, kind: "user", text: "gen0-u2" },
          { id: "s3", ord: 12, kind: "agent", text: "gen0-a3" },
        ],
      },
      "S-PREV-1": {
        title: "Lead",
        items: [
          { id: "s10", ord: 40, kind: "user", text: "gen1-u10" },
          { id: "s11", ord: 44, kind: "tool", tool: { name: "user_message", status: "done", detail: "full-detail-s11" } },
          { id: "s12", ord: 48, kind: "agent", text: "gen1-a12" },
          { id: "live99", ord: 2_100_000_001, kind: "error", live: true, text: "stale-live-error" },
        ],
      },
      "S-CUR": {
        title: "Lead",
        items: [
          { id: "s0", ord: 0, kind: "user", text: "/recycle" },
          { id: "s1", ord: 4, kind: "agent", text: "gen2-a1" },
        ],
      },
      "S-UNRELATED": {
        title: "Secret",
        items: [{ id: "s0", ord: 0, kind: "user", text: "top-secret-other-agent" }],
      },
    };

    const paginate = (sid: string, rawUrl: string) => {
      const rec = store[sid];
      if (!rec) return { status: 404, body: { error: "not found" } };
      const u = new URL(`https://runner.local${rawUrl}`);
      const limitParam = u.searchParams.get("limit");
      const limit = limitParam ? Number(limitParam) : null;
      const before = u.searchParams.get("before");
      let win = rec.items;
      if (before) {
        const idx = win.findIndex((it) => it.id === before);
        win = idx >= 0 ? win.slice(0, idx) : [];
      }
      let slice = win;
      let hasOlder = false;
      if (limit !== null && limit > 0) {
        if (limit === 1) {
          slice = win.slice(-1);
          hasOlder = win.length > 1;
        } else {
          // Simple visible-item tail slice matching runner.py behavior for test items.
          let vis = 0;
          let start = win.length;
          for (let i = win.length - 1; i >= 0; i -= 1) {
            start = i;
            if (!win[i].live) vis += 1;
            if (vis >= limit) break;
          }
          slice = win.slice(start);
          hasOlder = start > 0;
        }
      }
      return {
        status: 200,
        body: {
          boot: "runner-boot",
          seq: 42,
          has_older: hasOlder,
          oldest_id: slice.length ? slice[0].id : null,
          session: {
            id: sid,
            title: rec.title,
            working: sid === "S-CUR",
            waiting_on_you: false,
            updated: 1700000000,
            preview: slice.at(-1)?.text ?? "",
            items: slice,
          },
        },
      };
    };

    connectRunner(
      "cloud",
      { always_on: true, default: true, messaging: 2, recycle: 2 },
      (req) => {
        runnerCalls.push(`${req.method} ${req.path}`);
        const itemMatch = /^\/v1\/sessions\/([^/]+)\/items\/([^/?]+)/.exec(req.path);
        if (req.method === "GET" && itemMatch) {
          const [, sid, itemId] = itemMatch;
          const found = store[decodeURIComponent(sid)]?.items.find((it) => it.id === decodeURIComponent(itemId));
          return found ? { status: 200, body: { item: found } } : { status: 404, body: { error: "not found" } };
        }
        const detailMatch = /^\/v1\/sessions\/([^/?]+)/.exec(req.path);
        if (req.method === "GET" && detailMatch) {
          return paginate(decodeURIComponent(detailMatch[1]), req.path);
        }
        return { status: 404, body: { error: "not found" } };
      },
    );

    const board = (hub as any).board;
    const sql = (hub as any).ctx.storage.sql;
    const now = Date.now();

    const adopted = board.adopt("cloud", { session_id: "S-CUR", cwd: "~/workspace", engine: "antigravity", model: "gemini-4-neon-high", title: "Lead" });
    const agentName = String(adopted.name);
    // Lineage newest-first: S-PREV-1 (d=1) -> S-GONE (d=2, 404) -> S-PREV-0 (d=3) -> S-OFFLINE (d=4, offline machine in Mirror).
    sql.exec("INSERT INTO retired (session, machine, at, agent) VALUES (?, ?, ?, ?)", "S-OFFLINE", "mac-off", now - 4000, agentName);
    sql.exec("INSERT INTO retired (session, machine, at, agent) VALUES (?, ?, ?, ?)", "S-PREV-0", "cloud", now - 3000, agentName);
    sql.exec("INSERT INTO retired (session, machine, at, agent) VALUES (?, ?, ?, ?)", "S-GONE", "cloud", now - 2000, agentName);
    sql.exec("INSERT INTO retired (session, machine, at, agent) VALUES (?, ?, ?, ?)", "S-PREV-1", "cloud", now - 1000, agentName);

    // Seed offline predecessor into Mirror via the real /sync/session endpoint so offline-machine history still loads seamlessly.
    const syncRes = await hub.fetch(new Request("https://hub.test/sync/session?machine=mac-off", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        machine: "mac-off",
        id: "S-OFFLINE",
        stamp: "st-off-1",
        first: true,
        summary: { id: "S-OFFLINE", title: "Lead", working: false, waiting_on_you: false, updated: 1699999000, preview: "offline-mirror-u0" },
        detail: { id: "S-OFFLINE", title: "Lead", working: false, waiting_on_you: false, updated: 1699999000, preview: "offline-mirror-u0" },
        items: [{ id: "s0", ord: 0, kind: "user", text: "offline-mirror-u0" }],
      }),
    }));
    expect(syncRes.status).toBe(200);

    // Seed a move step for S-PREV-0 so its boundary event classifies as `moved`, while S-PREV-1 defaults to `recycled`.
    sql.exec(
      "INSERT INTO steps (agent, step, role, text, key, ts) VALUES (?, 10, 'system', ?, ?, ?)",
      agentName,
      "Moved from claude/claude-opus-5-5 (conversation S-PREV-0) to codex/gpt-5.4.",
      `move:${now - 3000}`,
      now - 3000,
    );
    sql.exec(
      "INSERT INTO steps (agent, step, role, text, key, ts) VALUES (?, 11, 'system', ?, ?, ?)",
      agentName,
      "Manually recycled conversation S-PREV-1.",
      `recycle:S-PREV-1:${now - 1000}`,
      now - 1000,
    );

    // 1) Initial load with limit=5 pulls S-CUR (2 visible) + S-PREV-1 (3 visible) + recycled boundary event, strips live99.
    const r1 = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR?limit=5"));
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Agentix-Machine")).toBe("cloud");
    const d1: any = await r1.json();
    expect(d1.session.id).toBe("S-CUR");
    expect(d1.session.working).toBe(true);
    expect(d1.has_older).toBe(true);
    expect(d1.oldest_id).toBe("sh~S-PREV-1~s10");
    expect(d1.session.items.map((it: any) => it.id)).toEqual([
      "sh~S-PREV-1~s10",
      "sh~S-PREV-1~s11",
      "sh~S-PREV-1~s12",
      "sh~S-PREV-1~ev:boundary",
      "s0",
      "s1",
    ]);
    const b1 = d1.session.items[3];
    expect(b1.kind).toBe("event");
    expect(b1.event).toBe("recycled");
    expect(b1.text).toBe("上下文已回收");
    expect(b1.meta).toEqual({ trigger: "manual", from_session: "S-PREV-1" });
    // Every stitched item starts with "s" (for native tool expansion) and has strictly monotonic negative ord < current session.
    const ords1: number[] = d1.session.items.map((it: any) => it.ord);
    expect(ords1.slice(0, 4).every((o) => o < 0)).toBe(true);
    expect(ords1.slice(4).every((o) => o >= 0)).toBe(true);
    for (let i = 1; i < ords1.length; i++) expect(ords1[i]).toBeGreaterThan(ords1[i - 1]);

    // 2) Scroll-up pagination skips 404 S-GONE and lands on S-PREV-0 (d=3) with its `moved` boundary event and strictly older negative ord.
    const r2 = await hub.fetch(new Request(`https://hub.test/v1/sessions/S-CUR?limit=3&before=${encodeURIComponent(d1.oldest_id)}`));
    expect(r2.status).toBe(200);
    const d2: any = await r2.json();
    expect(d2.session.id).toBe("S-CUR");
    expect(d2.has_older).toBe(true);
    expect(d2.oldest_id).toBe("sh~S-PREV-0~s1");
    expect(d2.session.items.map((it: any) => it.id)).toEqual([
      "sh~S-PREV-0~s1",
      "sh~S-PREV-0~s2",
      "sh~S-PREV-0~s3",
      "sh~S-PREV-0~ev:boundary",
    ]);
    const b2 = d2.session.items[3];
    expect(b2.kind).toBe("event");
    expect(b2.event).toBe("moved");
    expect(b2.text).toBe("已切换至 gpt-5.4");
    expect(b2.meta).toEqual({ from_session: "S-PREV-0", to_engine: "codex", to_model: "gpt-5.4" });
    expect(d2.session.items.at(-1).ord).toBeLessThan(d1.session.items[0].ord);

    // 3) Next scroll-up finishes S-PREV-0 (1 visible, no duplicate boundary) and spills into offline Mirror predecessor S-OFFLINE (d=4)!
    const r3 = await hub.fetch(new Request(`https://hub.test/v1/sessions/S-CUR?limit=3&before=${encodeURIComponent(d2.oldest_id)}`));
    expect(r3.status).toBe(200);
    const d3: any = await r3.json();
    expect(d3.has_older).toBe(false);
    expect(d3.oldest_id).toBe("sh~S-OFFLINE~s0");
    expect(d3.session.items.map((it: any) => it.id)).toEqual([
      "sh~S-OFFLINE~s0",
      "sh~S-OFFLINE~ev:boundary",
      "sh~S-PREV-0~s0",
    ]);
    expect(d3.session.items[0].ord).toBeLessThan(d3.session.items[1].ord);
    expect(d3.session.items[1].ord).toBeLessThan(d3.session.items[2].ord);
    expect(d3.session.items[2].ord).toBeLessThan(d2.session.items[0].ord);

    // 4) Exact budget boundary: limit=2 filled by S-CUR flips has_older=true without querying predecessors; next before=s0 crosses into S-PREV-1.
    const callsBeforeBoundary = runnerCalls.length;
    const rBound = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR?limit=2"));
    const dBound: any = await rBound.json();
    expect(dBound.session.items.map((it: any) => it.id)).toEqual(["s0", "s1"]);
    expect(dBound.has_older).toBe(true);
    expect(dBound.oldest_id).toBe("s0");
    expect(runnerCalls.slice(callsBeforeBoundary).some((c) => c.includes("S-PREV-1"))).toBe(false);

    const rCross = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR?limit=2&before=s0"));
    const dCross: any = await rCross.json();
    expect(dCross.session.items.map((it: any) => it.id)).toEqual(["sh~S-PREV-1~s11", "sh~S-PREV-1~s12", "sh~S-PREV-1~ev:boundary"]);
    expect(dCross.has_older).toBe(true);

    // 5) limit=1 probe skips stitching completely.
    const callsBeforeProbe = runnerCalls.length;
    const rProbe = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR?limit=1"));
    const dProbe: any = await rProbe.json();
    expect(dProbe.session.items.map((it: any) => it.id)).toEqual(["s1"]);
    expect(runnerCalls.slice(callsBeforeProbe).some((c) => c.includes("S-PREV-1"))).toBe(false);

    // 6) Item expansion routes sh~<prevSid>~<origId> to prevSid and rejects unrelated sessions (strict isolation).
    const rItem = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR/items/sh~S-PREV-1~s11"));
    expect(rItem.status).toBe(200);
    const dItem: any = await rItem.json();
    expect(dItem.item.id).toBe("sh~S-PREV-1~s11");
    expect(dItem.item.ord).toBe(-10_000_000_000 + 44);
    expect(dItem.item.tool.detail).toBe("full-detail-s11");

    const callsBeforeIso = runnerCalls.length;
    const rBadItem = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR/items/sh~S-UNRELATED~s0"));
    expect(rBadItem.status).toBe(404);
    const rBadPage = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR?limit=5&before=sh~S-UNRELATED~s0"));
    expect(rBadPage.status).toBe(404);
    expect(runnerCalls.slice(callsBeforeIso).some((c) => c.includes("S-UNRELATED"))).toBe(false);

    // 7) P1-1 regression: an offline predecessor absent from Mirror MUST NOT fall back to the parent session's Mirror page.
    const syncCur = await hub.fetch(new Request("https://hub.test/sync/session?machine=cloud", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        machine: "cloud",
        id: "S-CUR",
        stamp: "st-cur-1",
        first: true,
        summary: { id: "S-CUR", title: "Lead", working: false, waiting_on_you: false, updated: 1700000000, preview: "gen2-a1" },
        detail: { id: "S-CUR", title: "Lead", working: false, waiting_on_you: false, updated: 1700000000, preview: "gen2-a1" },
        items: [
          { id: "s0", ord: 0, kind: "user", text: "/recycle" },
          { id: "s1", ord: 4, kind: "agent", text: "gen2-a1" },
        ],
      }),
    }));
    expect(syncCur.status).toBe(200);
    // Insert S-OFF-MISSING as the newest retired session on an offline machine NOT present in Mirror.
    sql.exec("INSERT INTO retired (session, machine, at, agent) VALUES (?, ?, ?, ?)", "S-OFF-MISSING", "mac-off", now - 500, agentName);
    const rOffSkip = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR?limit=5"));
    expect(rOffSkip.status).toBe(200);
    const dOffSkip: any = await rOffSkip.json();
    // S-OFF-MISSING must be skipped cleanly; S-CUR items must NOT be duplicated under sh~S-OFF-MISSING~...
    expect(dOffSkip.session.items.map((it: any) => it.id)).toEqual([
      "sh~S-PREV-1~s10",
      "sh~S-PREV-1~s11",
      "sh~S-PREV-1~s12",
      "sh~S-PREV-1~ev:boundary",
      "s0",
      "s1",
    ]);
    expect(dOffSkip.session.items.some((it: any) => String(it.id).startsWith("sh~S-OFF-MISSING~"))).toBe(false);
    // /items on an offline unmirrored predecessor must return 503 (never leak S-CUR's mirrored item).
    const rOffItem = await hub.fetch(new Request("https://hub.test/v1/sessions/S-CUR/items/sh~S-OFF-MISSING~s0"));
    expect(rOffItem.status).toBe(503);
  });

  it("only starts a turn for an accepted immediate user item and handles own_turn before the acknowledgement", async () => {
    const { hub, connectRunner } = makeHub();
    const sid = "direct";
    connectRunner("local", { message_id: 2 }, req => {
      const { text, message_id } = JSON.parse(req.body);
      if (text === "immediate" || text === "finished") hub.board.receive("local", { type: "own_turn", session_id: sid });
      if (text === "finished") hub.board.receive("local", { type: "own_end", session_id: sid, stop: "cancelled" });
      const item = text === "answer" ? null : { kind: "user", text, message_id, queued: text === "queued" };
      return { status: 202, body: { ok: true, item } };
    });
    const { name } = hub.board.adopt("local", { session_id: sid });
    async function submit(text: string) {
      const res = await hub.fetch(new Request("https://hub.test/v1/sessions/direct/messages", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
      }));
      expect(res.status).toBe(202);
      await res.json();
    }
    for (const text of ["queued", "answer", "finished"]) {
      await submit(text);
      expect(hub.board.agent(name)).toMatchObject({ working: 0, turn_message_id: "" });
    }
    await submit("immediate");
    expect(hub.board.agent(name)).toMatchObject({ working: 2, turn_message_id: `${name}#4` });
    for (const text of ["queued", "answer", "steer"]) {
      await submit(text);
      expect(hub.board.agent(name)).toMatchObject({ working: 2, turn_message_id: `${name}#4` });
    }
  });

  it("pre-records direct user messages and injects message_id into runner requests when caps.message_id>=2, rolling back on failure", async () => {
    const { hub, connectRunner } = makeHub();
    const receivedBodies: any[] = [];
    let failNext = false;

    connectRunner(
      "cloud",
      { always_on: true, default: true, messaging: 2, recycle: 2, message_id: 2 },
      (req) => {
        if (req.method === "POST" && req.path === "/v1/sessions/S-LEAD/messages") {
          const parsed = JSON.parse(req.body || "{}");
          receivedBodies.push(parsed);
          if (failNext) return { status: 400, body: { error: "bad input" } };
          return { status: 202, body: { ok: true, item: { id: "live1", kind: "user", text: parsed?.text } } };
        }
        return { status: 404, body: { error: "not found" } };
      },
    );

    const board = (hub as any).board;
    const sql = (hub as any).ctx.storage.sql;
    const adopted = board.adopt("cloud", { session_id: "S-LEAD", cwd: "~/workspace", engine: "claude-code", model: "opus" });
    board.setPin(adopted.name, "toplevel");
    const leadName = String(adopted.name);
    const postsOf = () => sql.exec("SELECT * FROM posts WHERE channel = ? ORDER BY n", leadName).toArray();

    // 1) Normal direct user message: Hub reserves post, injects message_id, and commits on 202.
    const r1 = await hub.fetch(new Request("https://hub.test/v1/sessions/S-LEAD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "把 forward 删掉改成 context_message_ids", device: "Mac" }),
    }));
    expect(r1.status).toBe(202);
    expect(receivedBodies).toHaveLength(1);
    expect(receivedBodies[0].message_id).toBe(`${leadName}#1`);
    const postsAfter1 = postsOf();
    expect(postsAfter1).toHaveLength(1);
    expect(postsAfter1[0].text).toBe("把 forward 删掉改成 context_message_ids");

    // 2) When runner fails (400), Hub rolls back the reserved post cleanly.
    failNext = true;
    const r2 = await hub.fetch(new Request("https://hub.test/v1/sessions/S-LEAD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "这条会失败", device: "Mac" }),
    }));
    expect(r2.status).toBe(400);
    expect(receivedBodies).toHaveLength(2);
    expect(receivedBodies[1].message_id).toBe(`${leadName}#2`);
    expect(postsOf()).toHaveLength(1);

    // 3) Slash commands are never pre-recorded or given a message_id.
    failNext = false;
    const r3 = await hub.fetch(new Request("https://hub.test/v1/sessions/S-LEAD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "/compact", device: "Mac" }),
    }));
    expect(r3.status).toBe(202);
    expect(receivedBodies[2].message_id).toBeUndefined();
    expect(postsOf()).toHaveLength(1);

    // 4) Legacy runner without caps.message_id>=2 (including v1 runners that don't echo message_id on step)
    //    does NOT pre-record or inject message_id, preventing rolling-upgrade duplicates.
    const legacyBodies: any[] = [];
    connectRunner(
      "legacy",
      { always_on: false, default: false, messaging: 2, recycle: 2, message_id: 1 },
      (req) => {
        if (req.method === "POST" && req.path === "/v1/sessions/S-OLD/messages") {
          legacyBodies.push(JSON.parse(req.body || "{}"));
          return { status: 202, body: { ok: true } };
        }
        return { status: 404, body: { error: "not found" } };
      },
    );
    const oldAdopted = board.adopt("legacy", { session_id: "S-OLD", cwd: "~/workspace", engine: "claude-code", model: "opus" });
    const oldName = String(oldAdopted.name);
    const rOld = await hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "旧 runner 消息", device: "Mac" }),
    }));
    expect(rOld.status).toBe(202);
    expect(legacyBodies).toHaveLength(1);
    expect(legacyBodies[0].message_id).toBeUndefined();
    expect(sql.exec("SELECT * FROM posts WHERE channel = ?", oldName).toArray()).toHaveLength(0);
  });

  it("pre-records and injects message_id on recycle path, rolling back on recycle_busy fallback so only one post exists", async () => {
    const { hub, connectRunner } = makeHub();
    const createBodies: any[] = [];
    const msgBodies: any[] = [];
    let returnBusy = true;

    connectRunner(
      "cloud",
      { always_on: true, default: true, messaging: 2, recycle: 2, message_id: 2 },
      (req) => {
        if (req.method === "POST" && req.path === "/v1/sessions") {
          createBodies.push(JSON.parse(req.body || "{}"));
          if (returnBusy) return { status: 409, body: { error: "recycle_busy", working: false, held: true } };
          return { status: 200, body: { session: { id: "S-REC-2", model: "opus" } } };
        }
        if (req.method === "POST" && req.path === "/v1/sessions/S-REC-1/messages") {
          msgBodies.push(JSON.parse(req.body || "{}"));
          return { status: 202, body: { ok: true } };
        }
        return { status: 404, body: { error: "not found" } };
      },
    );

    const board = (hub as any).board;
    const sql = (hub as any).ctx.storage.sql;
    const adopted = board.adopt("cloud", { session_id: "S-REC-1", cwd: "~/workspace", engine: "claude-code", model: "opus" });
    board.setPin(adopted.name, "toplevel");
    const name = String(adopted.name);
    sql.exec("UPDATE agents SET context_used = 200000, last_idle_at = ? WHERE name = ?", Date.now() - 3 * 3600_000, name);

    // 1) Auto-recycle hits recycle_busy -> rolls back reserved post, falls through to /messages -> exactly 1 post.
    const rBusy = await hub.fetch(new Request("https://hub.test/v1/sessions/S-REC-1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "回退直发消息", device: "Mac" }),
    }));
    expect(rBusy.status).toBe(202);
    expect(createBodies).toHaveLength(1);
    expect(createBodies[0].message_id).toBe(`${name}#1`);
    expect(msgBodies).toHaveLength(1);
    expect(msgBodies[0].message_id).toBe(`${name}#1`);
    expect(sql.exec("SELECT * FROM posts WHERE channel = ?", name).toArray()).toHaveLength(1);

    // 2) Auto-recycle succeeds -> commits reserved post with message_id injected into POST /v1/sessions.
    returnBusy = false;
    sql.exec("UPDATE agents SET local_busy = 0, working = 0, context_used = 200000, last_idle_at = ? WHERE name = ?", Date.now() - 3 * 3600_000, name);
    const rOk = await hub.fetch(new Request("https://hub.test/v1/sessions/S-REC-1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "成功回收消息", device: "Mac" }),
    }));
    expect(rOk.status).toBe(200);
    expect(createBodies).toHaveLength(2);
    expect(createBodies[1].message_id).toBe(`${name}#2`);
    expect(hub.board.agent(name)?.turn_message_id).toBe(`${name}#2`);
    const allPosts = sql.exec("SELECT n, text FROM posts WHERE channel = ? ORDER BY n", name).toArray();
    expect(allPosts).toEqual([
      { n: 1, text: "回退直发消息" },
      { n: 2, text: "成功回收消息" },
    ]);
  });

  it("never schedules or starts the retired CLOUD container on default machine disconnect or alarm", async () => {
    const startCalls: string[] = [];
    const cloudNs = {
      idFromName: (name: string) => name,
      get: (id: string) => ({ start: async () => { startCalls.push(id); } }),
    };
    const { hub, connectRunner } = makeHub({ CLOUD: cloudNs as any });
    const runner = connectRunner("cloud", { always_on: true, default: true, engines: { agy: { default: "g", models: ["g"] } } }, () => ({ body: {} }));
    // Seed a stale legacy fallback_at row as if left over from an earlier deployment.
    hub.appState.setFallbackAt(Date.now() - 10_000);
    await hub.alarm();
    expect(startCalls).toEqual([]);
    expect(hub.appState.fallbackAt()).toBeUndefined();

    // Disconnecting the default machine must NOT schedule fallback_at or start CLOUD.
    hub.webSocketClose(runner as any);
    expect(hub.appState.fallbackAt()).toBeUndefined();
    expect(await hub.ctx.storage.getAlarm()).toBeNull();
    await hub.alarm();
    expect(startCalls).toEqual([]);
  });
});

describe("client_msg_id idempotency", () => {
  function setupIdemHub() {
    const { hub, sockets } = makeHub();
    let clock = 1_800_000_000_000;
    (hub.board as unknown as { now: () => number }).now = () => clock;
    const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
    let createdSeq = 0;
    let nextMode: "ok" | "defer" | "503" | "drop-body" | "slow-body" = "ok";
    let releaseDeferred: (() => void) | null = null;

    let attachment: unknown = null;
    const pending = new Map<number, { method: string; path: string; chunks: number; parts: string[] }>();
    const ws = {
      readyState: 1,
      serializeAttachment(v: unknown) { attachment = v; },
      deserializeAttachment() { return attachment; },
      close() { ws.readyState = 3; },
      send(raw: string) {
        const m = JSON.parse(raw);
        if (m.type === "http") {
          if (m.path.startsWith("/v1/events")) return;
          if (m.chunks === 0) handle(m.id, m.method, m.path, "");
          else pending.set(m.id, { method: m.method, path: m.path, chunks: m.chunks, parts: [] });
        } else if (m.type === "http_data") {
          const p = pending.get(m.id);
          if (!p) return;
          p.parts.push(Buffer.from(m.data, "base64").toString("utf8"));
          if (p.parts.length >= p.chunks) {
            pending.delete(m.id);
            handle(m.id, p.method, p.path, p.parts.join(""));
          }
        }
      },
    };
    const sendHttp = (id: number, status: number, payload: unknown) => {
      const text = JSON.stringify(payload);
      queueMicrotask(() => {
        hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
          type: "http_head", id, status, headers: { "Content-Type": "application/json" },
        }));
        hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
          type: "http_body", id, data: Buffer.from(text).toString("base64"),
        }));
        hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "http_end", id }));
      });
    };
    const handle = (id: number, method: string, path: string, raw: string) => {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      calls.push({ method, path, body });
      if (nextMode === "503") {
        sendHttp(id, 503, { error: "runner restarting" });
        return;
      }
      if (method === "POST" && path === "/v1/sessions") {
        if (nextMode === "drop-body") {
          queueMicrotask(() => {
            hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
              type: "http_head", id, status: 200, headers: { "Content-Type": "application/json" },
            }));
            hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
              type: "http_end", id, error: "response stream lost",
            }));
          });
          return;
        }
        createdSeq += 1;
        const newSid = `S-NEW-${createdSeq}`;
        const emit = () => sendHttp(id, 200, {
          session: { id: newSid, title: "Icons", working: true, waiting_on_you: false, updated: clock / 1000, preview: "ok" },
          item: { id: `live-${createdSeq}`, kind: "user", text: String(body?.text ?? "") },
        });
        if (nextMode === "defer") releaseDeferred = emit;
        else emit();
        return;
      }
      if (method === "POST" && path.endsWith("/messages")) {
        if (nextMode === "drop-body") {
          queueMicrotask(() => {
            hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
              type: "http_head", id, status: 202, headers: { "Content-Type": "application/json" },
            }));
            hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
              type: "http_end", id, error: "response stream lost",
            }));
          });
          return;
        }
        if (nextMode === "slow-body") {
          const payloadText = JSON.stringify({ ok: true, item: { id: `msg-${calls.length}`, kind: "user", text: String(body?.text ?? "") } });
          queueMicrotask(() => {
            hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
              type: "http_head", id, status: 202, headers: { "Content-Type": "application/json" },
            }));
          });
          releaseDeferred = () => {
            hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
              type: "http_body", id, data: Buffer.from(payloadText).toString("base64"),
            }));
            hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "http_end", id }));
          };
          return;
        }
        sendHttp(id, 202, { ok: true, item: { id: `msg-${calls.length}`, kind: "user", text: String(body?.text ?? "") } });
      }
    };

    sockets.push({ ws, tags: ["cloud"] });
    hub.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
      type: "hello",
      home: "~",
      engines: { antigravity: { models: ["gemini-4-neon-high"], default: "gemini-4-neon-high" } },
      busy: [],
      own: [],
      held: [],
      always_on: true,
      default: true,
      messaging: 2,
      recycle: 2,
      message_id: 2,
    }));

    const board = hub.board;
    const sql = hub.ctx.storage.sql;
    board.adopt("cloud", {
      session_id: "S-OLD",
      cwd: "~/workspace",
      engine: "antigravity",
      model: "gemini-4-neon-high",
    });
    const ag = board.bySession("S-OLD")!;
    const makeCold = (sid: string) => {
      sql.exec(
        "UPDATE agents SET working = 0, local_busy = 0, context_used = 205000, last_idle_at = ?, session_id = ? WHERE name = ?",
        clock - 65 * 60_000,
        sid,
        ag.name,
      );
    };
    makeCold("S-OLD");

    return {
      hub,
      board,
      sql,
      agentName: String(ag.name),
      calls,
      setMode: (m: "ok" | "defer" | "503" | "drop-body" | "slow-body") => { nextMode = m; },
      release: () => { const fn = releaseDeferred; releaseDeferred = null; fn?.(); },
      hasDeferred: () => typeof releaseDeferred === "function",
      advance: (ms: number) => { clock += ms; },
      makeCold,
    };
  }

  it("replays auto-recycle response on a 2h-late retry to the retired old session without duplicating posts or runner calls", async () => {
    const t = setupIdemHub();
    const voiceText = "add 20 icons\n\n<voice-recording>\n/tmp/rec.wav\n</voice-recording>";

    // 1) Initial send triggers cold auto-recycle S-OLD -> S-NEW-1 and records one board post.
    const r1 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: voiceText, device: "iPhone", client_msg_id: "cid-voice-1" }),
    }));
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Agentix-Idempotent-Replay")).toBeNull();
    const b1 = await r1.json() as Record<string, unknown>;
    expect(b1.recycled_to).toBe("S-NEW-1");
    expect(b1.agent).toBe(t.agentName);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].path).toBe("/v1/sessions");
    expect(t.sql.exec("SELECT n, text FROM posts WHERE channel = ?", t.agentName).toArray()).toHaveLength(1);

    // 2) Simulate user stopping the agent and 2h19m passing before iPhone wakes and retries S-OLD.
    t.board.markStopped("S-NEW-1");
    const stoppedBefore = Number(t.board.agent(t.agentName)!.stopped_at);
    expect(stoppedBefore).toBeGreaterThan(0);
    t.advance(2 * 3600_000 + 19 * 60_000);

    const rLate = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: voiceText, device: "iPhone", client_msg_id: "cid-voice-1" }),
    }));
    expect(rLate.status).toBe(200);
    expect(rLate.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await rLate.json()).toEqual(b1);

    // Zero new runner calls, zero new posts, and stopped_at stayed untouched.
    expect(t.calls).toHaveLength(1);
    expect(t.sql.exec("SELECT n, text FROM posts WHERE channel = ?", t.agentName).toArray()).toHaveLength(1);
    expect(Number(t.board.agent(t.agentName)!.stopped_at)).toBe(stoppedBefore);

    // 3) Even retrying the same client_msg_id directly against S-NEW-1 replays idempotently.
    const rNewSid = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-NEW-1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: voiceText, device: "iPhone", client_msg_id: "cid-voice-1" }),
    }));
    expect(rNewSid.status).toBe(200);
    expect(rNewSid.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await rNewSid.json()).toEqual(b1);
    expect(t.calls).toHaveLength(1);
  });

  it("coalesces concurrent in-flight duplicate client_msg_id retries during a slow recycle", async () => {
    const t = setupIdemHub();
    t.setMode("defer");

    const p1 = t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "hello slow recycle", device: "iPhone", client_msg_id: "cid-race-1" }),
    }));
    for (let i = 0; i < 10 && !t.hasDeferred(); i++) await Promise.resolve();
    expect(t.hasDeferred()).toBe(true);

    // Concurrent retry with the exact same client_msg_id while first request is still awaiting Runner.
    const p2 = t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "hello slow recycle", device: "iPhone", client_msg_id: "cid-race-1" }),
    }));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(t.calls).toHaveLength(1);

    t.release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await r2.json()).toEqual(await r1.json());
    expect(t.calls).toHaveLength(1);
    expect(t.sql.exec("SELECT n FROM posts WHERE channel = ?", t.agentName).toArray()).toHaveLength(1);
  });

  it("deduplicates normal sends, retired-session redirects, and /recycle without caching 503s, and prunes expired rows", async () => {
    const t = setupIdemHub();

    // 1) Transient 503 failure is NOT cached; retrying the same client_msg_id succeeds once runner recovers.
    t.setMode("503");
    const r503 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "retry after 503", device: "iPhone", client_msg_id: "cid-503" }),
    }));
    expect(r503.status).toBe(503);
    expect(t.sql.exec("SELECT * FROM client_sends WHERE id = ?", "cid-503").toArray()).toHaveLength(0);

    t.setMode("ok");
    const rOk = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "retry after 503", device: "iPhone", client_msg_id: "cid-503" }),
    }));
    expect(rOk.status).toBe(202);
    const bOk = await rOk.json();
    const callsAfterOk = t.calls.length;

    const rDup = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "retry after 503", device: "iPhone", client_msg_id: "cid-503" }),
    }));
    expect(rDup.status).toBe(202);
    expect(rDup.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await rDup.json()).toEqual(bOk);
    expect(t.calls).toHaveLength(callsAfterOk);

    // 2) Manual POST /v1/sessions/<id>/recycle is deduplicated by client_msg_id.
    t.sql.exec("UPDATE agents SET working = 0, local_busy = 0 WHERE name = ?", t.agentName);
    const rec1 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "Web", client_msg_id: "cid-manual-rec" }),
    }));
    expect(rec1.status).toBe(200);
    const recBody = await rec1.json() as Record<string, unknown>;
    expect(recBody.recycled_to).toBe("S-NEW-1");
    const callsAfterRec = t.calls.length;

    const rec2 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "Web", client_msg_id: "cid-manual-rec" }),
    }));
    expect(rec2.status).toBe(200);
    expect(rec2.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await rec2.json()).toEqual(recBody);
    expect(t.calls).toHaveLength(callsAfterRec);

    // 3) New message sent to retired S-OLD with client_msg_id redirects cleanly (no deadlock) and deduplicates repeats.
    const redir1 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "from stale device", device: "iPhone", client_msg_id: "cid-redir-1" }),
    }));
    expect(redir1.status).toBe(202);
    const redirBody = await redir1.json() as Record<string, unknown>;
    expect(redirBody.recycled_to).toBe("S-NEW-1");
    const callsAfterRedir = t.calls.length;

    const redir2 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "from stale device", device: "iPhone", client_msg_id: "cid-redir-1" }),
    }));
    expect(redir2.status).toBe(202);
    expect(redir2.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await redir2.json()).toEqual(redirBody);
    expect(t.calls).toHaveLength(callsAfterRedir);

    // 4) Advancing clock past 7d TTL prunes old client_sends rows on the next committed write.
    t.advance(8 * 86_400_000);
    const fresh = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-NEW-1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "after 8 days", device: "Mac", client_msg_id: "cid-fresh" }),
    }));
    expect(fresh.status).toBe(202);
    const remaining = t.sql.exec("SELECT id FROM client_sends ORDER BY id").toArray();
    expect(remaining).toEqual([{ id: "cid-fresh" }]);
  });

  it("prevents duplicate runner dispatch when response stream drops after a 202 head", async () => {
    const t = setupIdemHub();
    t.setMode("drop-body");

    const r1 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "lost stream after 202", device: "iPhone", client_msg_id: "cid-drop-1" }),
    }));
    expect(r1.status).toBe(502);
    expect(t.calls).toHaveLength(1);
    expect(t.sql.exec("SELECT n FROM posts WHERE channel = ?", t.agentName).toArray()).toHaveLength(1);

    // Retry with the same client_msg_id must replay 202 without forwarding to Runner a second time.
    t.setMode("ok");
    const r2 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "lost stream after 202", device: "iPhone", client_msg_id: "cid-drop-1" }),
    }));
    expect(r2.status).toBe(202);
    expect(r2.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await r2.json()).toEqual({ ok: true });
    expect(t.calls).toHaveLength(1);
    expect(t.sql.exec("SELECT n FROM posts WHERE channel = ?", t.agentName).toArray()).toHaveLength(1);
  });

  it("rejects conflicting client_msg_id reuse across sessions, payloads, and operations, and rejects blank IDs", async () => {
    const t = setupIdemHub();
    t.board.adopt("cloud", {
      session_id: "S-OTHER",
      cwd: "~/workspace",
      engine: "antigravity",
      model: "gemini-4-neon-high",
    });

    // Blank/whitespace client_msg_id is rejected with 400 on both endpoints.
    for (const [path, body] of [
      ["/v1/sessions/S-OLD/messages", { text: "hi", client_msg_id: "   " }],
      ["/v1/sessions/S-OLD/recycle", { client_msg_id: "   " }],
    ] as const) {
      const bad = await t.hub.fetch(new Request(`https://hub.test${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }));
      expect(bad.status).toBe(400);
    }
    expect(t.calls).toHaveLength(0);

    // Commit cid-conflict on S-OLD/messages.
    const r1 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "original", device: "iPhone", client_msg_id: "cid-conflict" }),
    }));
    expect(r1.status).toBe(202);
    expect(t.calls).toHaveLength(1);

    // Reusing cid-conflict on a different session, different text, or different endpoint returns 409.
    const diffSession = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OTHER/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "original", device: "iPhone", client_msg_id: "cid-conflict" }),
    }));
    expect(diffSession.status).toBe(409);

    const diffText = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "different payload", device: "iPhone", client_msg_id: "cid-conflict" }),
    }));
    expect(diffText.status).toBe(409);

    const diffOp = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "iPhone", client_msg_id: "cid-conflict" }),
    }));
    expect(diffOp.status).toBe(409);
    expect(t.calls).toHaveLength(1);

    // In-flight conflict also returns 409 immediately without waiting or replaying.
    t.makeCold("S-OLD");
    t.setMode("defer");
    const pSlow = t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "first slow", device: "iPhone", client_msg_id: "cid-inflight-conflict" }),
    }));
    for (let i = 0; i < 10 && !t.hasDeferred(); i++) await Promise.resolve();
    expect(t.hasDeferred()).toBe(true);

    const pConflict = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "other payload", device: "iPhone", client_msg_id: "cid-inflight-conflict" }),
    }));
    expect(pConflict.status).toBe(409);

    t.release();
    expect((await pSlow).status).toBe(200);
  });

  it("performs zero client_sends queries and no duplicate routing queries when client_msg_id is omitted", async () => {
    const t = setupIdemHub();
    const queries: string[] = [];
    const origExec = t.sql.exec.bind(t.sql);
    t.sql.exec = ((query: string, ...bindings: unknown[]) => {
      queries.push(query);
      return origExec(query, ...bindings);
    }) as typeof t.sql.exec;

    const r = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "plain legacy message", device: "Mac" }),
    }));
    expect(r.status).toBe(202);
    expect(queries.filter((q) => q.includes("client_sends"))).toHaveLength(0);
    expect(queries.filter((q) => q.includes("GROUP BY machine"))).toHaveLength(1);
  });

  it("never fabricates 200, auto-upgrades from unrelated recycles, or returns retryable 502 on unconfirmed recycle stream loss", async () => {
    const t = setupIdemHub();
    t.setMode("drop-body");

    // 1) Legacy client WITHOUT client_msg_id gets non-retryable 409 (never 502) and no leaked internal header.
    const legDrop = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "legacy cold drop", device: "iPhone" }),
    }));
    expect(legDrop.status).toBe(409);
    expect(legDrop.headers.get("X-Agentix-Persist-Outcome")).toBeNull();
    expect((await legDrop.json() as Record<string, unknown>).unconfirmed).toBe(true);
    expect(t.calls).toHaveLength(1);

    // 2) Cold auto-recycle with client_msg_id dropping body after 200 head returns 409 unconfirmed and blocks second creation.
    const r1 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "cold recycle drop", device: "iPhone", client_msg_id: "cid-rec-drop" }),
    }));
    expect(r1.status).toBe(409);
    expect(r1.headers.get("X-Agentix-Persist-Outcome")).toBeNull();
    const b1 = await r1.json() as Record<string, unknown>;
    expect(b1.unconfirmed).toBe(true);
    expect(String(b1.error)).toContain("response stream lost");
    expect(t.calls.map((c) => c.path)).toEqual(["/v1/sessions", "/v1/sessions"]);
    expect(t.board.agent(t.agentName)!.session_id).toBe("S-OLD");
    expect(t.sql.exec("SELECT n FROM posts WHERE channel = ?", t.agentName).toArray()).toHaveLength(0);

    // Retry while still unconfirmed replays 409 without calling POST /v1/sessions again.
    t.setMode("ok");
    const r2 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "cold recycle drop", device: "iPhone", client_msg_id: "cid-rec-drop" }),
    }));
    expect(r2.status).toBe(409);
    expect(r2.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await r2.json()).toEqual(b1);
    expect(t.calls).toHaveLength(2);

    // A later UNRELATED request B succeeds and recycles S-OLD -> S-NEW-1.
    const rOther = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "unrelated message B", device: "iPhone", client_msg_id: "cid-unrelated-b" }),
    }));
    expect(rOther.status).toBe(200);
    expect((await rOther.json() as Record<string, unknown>).recycled_to).toBe("S-NEW-1");
    expect(t.calls).toHaveLength(3);

    // Retrying A MUST STILL replay 409 unconfirmed — never falsely upgraded to 200 by unrelated B!
    const r3 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agentix-Recycle": "1" },
      body: JSON.stringify({ text: "cold recycle drop", device: "iPhone", client_msg_id: "cid-rec-drop" }),
    }));
    expect(r3.status).toBe(409);
    expect(r3.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await r3.json()).toEqual(b1);
    expect(t.calls).toHaveLength(3);
    expect(t.sql.exec("SELECT text FROM posts WHERE channel = ?", t.agentName).toArray())
      .toEqual([{ text: "unrelated message B" }]);

    // 3) Explicit POST /v1/sessions/<id>/recycle dropping body after 200 head behaves identically even after an unrelated recycle.
    t.sql.exec("UPDATE agents SET working = 0, local_busy = 0 WHERE name = ?", t.agentName);
    t.setMode("drop-body");
    const m1 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-NEW-1/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "manual drop follow-up", device: "Web", client_msg_id: "cid-manual-drop" }),
    }));
    expect(m1.status).toBe(409);
    expect(m1.headers.get("X-Agentix-Persist-Outcome")).toBeNull();
    const mb1 = await m1.json() as Record<string, unknown>;
    expect(mb1.unconfirmed).toBe(true);
    expect(t.calls).toHaveLength(4);

    t.setMode("ok");
    const mOther = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-NEW-1/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "unrelated manual recycle", device: "Web", client_msg_id: "cid-manual-other" }),
    }));
    expect(mOther.status).toBe(200);
    expect(t.calls).toHaveLength(5);

    const m2 = await t.hub.fetch(new Request("https://hub.test/v1/sessions/S-NEW-1/recycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "manual drop follow-up", device: "Web", client_msg_id: "cid-manual-drop" }),
    }));
    expect(m2.status).toBe(409);
    expect(m2.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    expect(await m2.json()).toEqual(mb1);
    expect(t.calls).toHaveLength(5);
  });

  it("awaits the in-flight response body so concurrent retries receive the full payload instead of an intermediate fallback", async () => {
    const t = setupIdemHub();
    t.setMode("slow-body");

    const p1 = t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "slow body payload", device: "iPhone", client_msg_id: "cid-slow-body" }),
    }));
    // Wait until http_head 202 has been handled and the intermediate fallback row is already in SQLite.
    for (let i = 0; i < 15 && (!t.hasDeferred() || !t.sql.exec("SELECT id FROM client_sends WHERE id = ?", "cid-slow-body").toArray().length); i++) {
      await Promise.resolve();
    }
    expect(t.hasDeferred()).toBe(true);
    expect(t.sql.exec("SELECT body FROM client_sends WHERE id = ?", "cid-slow-body").toArray()).toEqual([{ body: '{"ok":true}' }]);

    // Concurrent retry arrives while body is still streaming: must wait for in-flight promise, not return '{"ok":true}'.
    const p2 = t.hub.fetch(new Request("https://hub.test/v1/sessions/S-OLD/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "slow body payload", device: "iPhone", client_msg_id: "cid-slow-body" }),
    }));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(t.calls).toHaveLength(1);

    t.release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    expect(r2.headers.get("X-Agentix-Idempotent-Replay")).toBe("1");
    const b1 = await r1.json() as { ok: boolean; item?: { id: string; text: string } };
    const b2 = await r2.json() as { ok: boolean; item?: { id: string; text: string } };
    expect(b1.item?.id).toBe("msg-1");
    expect(b2).toEqual(b1);
    expect(t.calls).toHaveLength(1);
  });

  it("POST /v1/sessions/<id>/organize forwards resolved automatic shape/color without conflicting null writes", async () => {
    const { hub, connectRunner } = makeHub();
    const runnerOrganizeBodies: Record<string, unknown>[] = [];
    const runner = connectRunner("mac", { always_on: true, default: true }, (req) => {
      if (req.path === "/v1/sessions" || req.path.startsWith("/v1/sessions?")) {
        return {
          status: 200,
          body: {
            boot: "m1",
            seq: 1,
            sessions: [{ id: "S-ORG", title: "Old", engine: "codex", model: "gpt-5", state: "idle", updated_at: 1000 }],
            archived: [],
          },
        };
      }
      if (req.path === "/v1/sessions/S-ORG/organize" && req.method === "POST") {
        runnerOrganizeBodies.push(JSON.parse(req.body || "{}"));
        return { status: 200, body: { ok: true } };
      }
      return { status: 404, body: { error: "not found" } };
    });

    const wsSent: Record<string, unknown>[] = [];
    const origSend = runner.send.bind(runner);
    runner.send = (raw: string) => {
      try { wsSent.push(JSON.parse(raw)); } catch { /* ignore */ }
      origSend(raw);
    };

    const adopted = hub.board.adopt("mac", { session_id: "S-ORG", cwd: "~", engine: "codex", model: "gpt-5" });
    hub.board.setPin(String(adopted.name), "toplevel");
    hub.board.restyle(hub.board.agent(String(adopted.name))!, { shape: "rocket", color: "#9A3550" });
    wsSent.length = 0;

    // Combined rename + Automatic reset: runner receives resolved `passport` and sibling color, never raw null.
    const res1 = await hub.fetch(new Request("https://hub.test/v1/sessions/S-ORG/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Visa Passport", shape: null, color: null }),
    }));
    expect(res1.status).toBe(200);
    expect(runnerOrganizeBodies).toHaveLength(1);
    expect(runnerOrganizeBodies[0].title).toBe("Visa Passport");
    expect(runnerOrganizeBodies[0].shape).toBe("passport");
    expect(typeof runnerOrganizeBodies[0].color).toBe("string");
    expect(String(runnerOrganizeBodies[0].color)).toMatch(/^#[0-9A-F]{6}$/);
    // No separate WS organize echo races against the forwarded HTTP organize request.
    expect(wsSent.filter((m) => m.type === "organize")).toHaveLength(0);

    // Subsequent title-only rename on an automatic glyph atomically forwards the updated shape too.
    const res2 = await hub.fetch(new Request("https://hub.test/v1/sessions/S-ORG/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Keynote Slides" }),
    }));
    expect(res2.status).toBe(200);
    expect(runnerOrganizeBodies).toHaveLength(2);
    expect(runnerOrganizeBodies[1]).toEqual({ title: "Keynote Slides", shape: "slides" });
    expect(wsSent.filter((m) => m.type === "organize")).toHaveLength(0);

    // Combined rename + manual color (without explicit shape) still refreshes the automatic glyph and forwards all three.
    const res3 = await hub.fetch(new Request("https://hub.test/v1/sessions/S-ORG/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Visa Passport", color: "#9A3550" }),
    }));
    expect(res3.status).toBe(200);
    expect(runnerOrganizeBodies).toHaveLength(3);
    expect(runnerOrganizeBodies[2]).toEqual({ title: "Visa Passport", color: "#9A3550", shape: "passport" });
    expect(JSON.parse(String(hub.board.agent(String(adopted.name))!.look))).toMatchObject({
      shape: "passport",
      color: "#9A3550",
      manualShape: false,
      manualColor: true,
    });
    expect(wsSent.filter((m) => m.type === "organize")).toHaveLength(0);
  });
});

it("applies config edits from HTTP and MCP to subsequent board decisions", async () => {
  const { hub } = makeHub();
  const api = (method: string, body?: unknown) => hub.fetch(new Request("https://hub.test/v1/configs/policies", {
    method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  }));
  expect(shouldRecycle(hub.board, 60 * 60_000, 180_000)).toBe(true);
  expect((await api("PUT", { version: 0, body: { recycleIdleMinutes: 61 } })).status).toBe(200);
  expect(shouldRecycle(hub.board, 60 * 60_000, 180_000)).toBe(false);
  expect(shouldRecycle(hub.board, 61 * 60_000, 180_000)).toBe(true);
  expect((await api("PUT", { version: 0, body: {} })).status).toBe(409);
  expect((await api("PUT", { version: 1, body: { maxBubbles: -1 } })).status).toBe(400);
  expect(mcp.configsTool(hub, "test", { name: "policies", version: 1, body: { recycleEnabled: false } }).isError).toBe(false);
  expect(shouldRecycle(hub.board, 90 * 60_000, 200_000)).toBe(false);
  expect((await api("DELETE")).status).toBe(200);
  expect(shouldRecycle(hub.board, 60 * 60_000, 180_000)).toBe(true);
  expect(await (await api("GET")).json()).toMatchObject({ version: 3, body: {}, defaults: { maxBubbles: 4 } });
});
