import { TestEngine } from "./local-engine";
import { attach } from "../src/hub/local";
import type { RunnerMessage } from "@agentix/protocol";
import { seedHistory } from "./history-fixtures";
// @ts-ignore: node:sqlite has no types here.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { hostState, originOf, start } from "../src/node";

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "agentix-node-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe("swarmd on Node", () => {
  it("rejects inactive move targets without detaching sessions and can move an imported agent here", async () => {
    const engines = { codex: { models: ["default"], default: "default" }, "claude-code": { models: ["opus"], default: "opus" } };
    const local = new TestEngine("current", { engines });
    const host = start({ local, port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    try {
      await new Promise(r => host.server.once("listening", r));
      const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
      const headers = { Authorization: "Bearer tok", "Content-Type": "application/json" };
      const post = (path: string, body: object) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
      const move = (name: string, body: object) => post("/api/agents/" + name + "/move", body);
      const { board } = host.hub;
      board.sql.exec("INSERT INTO machines(name,home,engines,seen) VALUES ('retired','~',?,1)", JSON.stringify(engines));
      for (const machine of ["current", "retired"]) {
        board.sql.exec(`INSERT INTO agents(name,token,channel,session_id,machine,cwd,engine,model,delivered,created,pin)
          VALUES (?,?,?,?,?,'~','codex','default',0,1,'toplevel')`, machine, machine, machine, "sid-" + machine, machine);
      }
      const snapshot = () => ({
        agents: board.all("SELECT * FROM agents ORDER BY name"), retired: board.all("SELECT * FROM retired"),
        steps: board.all("SELECT * FROM steps"), posts: board.all("SELECT * FROM posts"), frames: local.frames.length,
      });
      const before = snapshot();
      for (const machine of [null, 1, " "]) expect((await move("current", { machine })).status).toBe(400);
      for (const name of ["current", "everything", "retired"]) {
        for (const machine of ["retired", " unknown "]) {
          const response = await move(name, { machine, cwd: "~/other", model: "claude-code/opus" });
          expect(response.status).toBe(404);
        }
      }
      expect((await move("retired", { cwd: "~/other" })).status).toBe(404);
      expect((await post("/v1/sessions/sid-retired/engine", { engine: "claude-code", model: "opus" })).status).toBe(404);
      const update = await post("/api/agents/current/call", { tool: "update", args: {
        agent: "retired", name: "Should not persist", model: "claude-code/opus",
      } });
      expect(await update.json()).toMatchObject({ isError: true });
      expect(snapshot()).toEqual(before);
      expect((await (await fetch(base + "/v1/sessions", { headers })).json()).sessions)
        .toContainEqual(expect.objectContaining({ is_home: true, id: "home-everything" }));

      const restored = await move("retired", { machine: "current", cwd: "~/workspace", model: "claude-code/opus" });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({ machine: "current", cwd: "~/workspace", engine: "claude-code", session_id: null });
      expect(board.isRetired("sid-retired")).toBe(true);
      expect(local.turns).toContainEqual(expect.objectContaining({ agent: "retired", engine: "claude-code", session_id: null }));
    } finally { await host.close(); }
  });

  it("aborts only the slow local GET and keeps private paths out of the timeout log", async () => {
    const engine = new TestEngine("m1");
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    let aborted = false;
    engine.request = async (_method, path, _headers, _body, controller) => {
      if (!path.startsWith("/v1/fs/")) return new Response(null, { status: 204 });
      return new Promise(resolve => {
        controller.signal.addEventListener("abort", () => {
          aborted = true;
          resolve(new Response(null, { status: 503 }));
        });
        started();
      });
    };
    const host = start({ local: engine, port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
    const get = (path: string) => fetch(base + path, { headers: { Authorization: "Bearer tok" } });
    const warn = vi.spyOn(console, "warn");
    try {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const response = get("/v1/fs/private/file?token=secret");
      await pending;
      vi.advanceTimersByTime(44_999);
      expect(aborted).toBe(false);
      expect((await get("/v1/settings")).status).toBe(204);
      vi.advanceTimersByTime(1);
      const result = await response;
      expect(result.status).toBe(504);
      expect(await result.json()).toEqual({ error: "runner request timed out" });
      expect(aborted).toBe(true);
      const log = warn.mock.calls.find(([kind]) => kind === "no_answer");
      expect(JSON.parse(log?.[1])).toMatchObject({ machine: "m1", method: "GET", path: "/v1/fs/*", ms: 45_000 });
      expect(JSON.stringify(log)).not.toMatch(/private|secret/);
      expect((await get("/v1/settings")).status).toBe(204);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
      await host.close();
    }
  });

  it("invalidates read-only snapshots when an idle runner resumes the same event stream", async () => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
    const headers = { Authorization: "Bearer tok" };
    const sockets: WebSocket[] = [];
    const open = (path: string) => {
      const socket = new WebSocket(base.replace("http", "ws") + path, { headers });
      sockets.push(socket);
      return socket;
    };
    const detail = () => fetch(base + "/v1/sessions/chat?limit=80", { headers }).then(r => r.json());
    const connect = (machine: string) => {
      const engine = new TestEngine(machine);
      engine.hasTranscript = id => machine === "m1" && id === "chat";
      engine.request = async () => Response.json({ boot: "same", seq: 7, session: { id: "chat", can_send: true, items: [] } });
      attach(host.hub, engine);
    };
    try {
      seedHistory(host.hub.board.sql, { machine: "m1", id: "chat", summary: {}, detail: { id: "chat" }, items: [] });
      const { events } = host.hub;
      events.append("m1", [{ type: "reset", boot: "same", seq: 7 }]);
      const since = events.head(), boot = events.boot();
      const feed = open("/v1/events?since=" + since + "&boot=" + boot);
      const resets: number[] = [];
      feed.on("message", data => {
        const text = JSON.parse(String(data)).e ?? "";
        for (const block of text.split("\n\n")) {
          if (!block.startsWith("data: ")) continue;
          const event = JSON.parse(block.slice(6));
          if (event.type === "reset" && event.boot === boot) resets.push(event.seq);
        }
      });
      await new Promise((r, j) => { feed.once("open", r); feed.once("error", j); });
      for (let i = 0; i < 2; i++) {
        expect(await detail()).toMatchObject({ session: { offline: true, can_send: false } });
      }
      connect("m2");
      expect(resets).toEqual([]);
      connect("m1");
      expect(events.cursor("m1")).toEqual({ seq: 7, boot: "same" });
      await vi.waitFor(() => expect(resets).toHaveLength(1));
      expect(resets[0]).toBeGreaterThan(since);
      expect(events.since(since, boot)).toBeNull();
      expect(await detail()).toMatchObject({ session: { id: "chat", can_send: true } });
      connect("m1");
      expect(events.since(resets[0], boot)).not.toBeNull();
    } finally {
      await Promise.all(sockets.filter(s => s.readyState !== WebSocket.CLOSED).map(s =>
        new Promise(r => { s.once("close", r); s.close(); })));
      await host.close();
    }
  });

  it("checks idle agents together on hello without losing offline deliveries or overwriting briefs", async () => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const { board } = host.hub;
    const { sql } = board;
    const engine = new TestEngine("m1", { held: ["s-idle-5"] });
    try {
      const names = ["direct", "sub", "mention", "move", "resume", "running", "other", "named",
        ...Array.from({ length: 835 }, (_, i) => "idle-" + i)];
      sql.exec("BEGIN");
      for (const name of names) sql.exec(`INSERT INTO agents(name, token, channel, machine, session_id, cwd, engine, model, delivered, created)
        VALUES (?, ?, ?, ?, ?, '~', 'test', 'model', 0, 0)`, name, name, name, name === "other" ? "m2" : "m1", name === "move" ? null : "s-" + name);
      sql.exec("UPDATE agents SET working = 1 WHERE name = 'running'");
      sql.exec("UPDATE agents SET brief_title = 'Keep' WHERE name = 'named'");
      sql.exec("INSERT INTO inbox (agent, text, ts) VALUES ('direct', 'inbox', 1)");
      sql.exec("INSERT INTO subscriptions(agent, channel, since, created) VALUES ('sub', 'news', 0, 1)");
      sql.exec("INSERT INTO posts(channel, sender, text, ts) VALUES ('news', 'other', 'update', 1)");
      sql.exec("INSERT INTO mentions(name, seq) VALUES ('mention', 1)");
      for (const a of ["move", "resume"]) sql.exec("INSERT INTO steps(agent, step, role, text, ts, key) VALUES (?, 1, 'system', 'resume work', 1, ?)", a, a + ":1");
      sql.exec("COMMIT");
      const calls = vi.spyOn(sql, "exec");
      attach(host.hub, engine);
      const missing = engine.frames.find(f => f.type === "names")?.missing_titles;
      expect(engine.turns.map(f => f.agent).sort()).toEqual(["direct", "mention", "move", "resume", "running", "sub"]);
      expect(calls.mock.calls.length).toBeLessThan(300);
      expect(board.agent("idle-5")?.local_busy).toBe(1);
      expect(missing).toContain("s-idle-5");
      expect(missing).not.toContain("s-named");
      expect(missing).not.toContain("s-other");
      engine.receive({ type: "titles", entries: [["s-other", "Wrong"], ["s-named", "Wrong"], ["s-idle-5", "First"]] });
      engine.receive({ type: "titles", entries: [["s-idle-6", "Legacy"]] });
      await vi.waitFor(() => expect(board.agent("idle-6")?.brief_title).toBe("Legacy"));
      expect(board.agent("idle-5")?.brief_title).toBe("First");
      expect(board.agent("named")?.brief_title).toBe("Keep");
      expect(board.agent("other")?.brief_title).toBe("");
    } finally {
      await host.close();
    }
  });

  it("recovers completed tool details and visible chat through the local engine and MCP", async () => {
    const engine = new TestEngine("m1", { home: "~" });
    const host = start({ local: engine, port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const address = host.server.address();
    if (!address || typeof address === "string") throw Error("missing address");
    const base = `http://127.0.0.1:${address.port}`;
    const call = async (name: string, args: object) => {
      const res = await fetch(base + "/mcp/tok", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Agentix-Session": "sess" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const { result } = await res.json() as { result: { isError: boolean; content: { text: string }[] } };
      expect(result.isError).toBe(false);
      return result.content[0].text;
    };
    try {
      host.hub.board.adopt("m1", { session_id: "sess" });
      const agent = host.hub.board.bySession("sess")!.name;
      const step = { type: "step", session_id: "sess", role: "tool", tool: "Bash", text: "Bash\nexit 7\nexit 7", key: "h-sess:2" } as const;
      engine.receive({ ...step, role: "user", tool: null, key: "h-sess:1", text: "check it" });
      engine.receive(step);
      engine.receive({ ...step, tool_io: { input: "exit 7", exit_code: 7, output: "failed here" } });
      await call("send_message", { text: "done" });
      const full = await call("read_conversation", { agent, steps: [2] });
      expect(full).toMatch(/exit 7[\s\S]*Exit code: 7[\s\S]*failed here/);
      expect(full.match(/exit 7/g)).toHaveLength(1);
      expect(await call("read_conversation", { agent, query: "Bash" })).not.toContain("failed here");
      expect(await call("read_conversation", { agent })).not.toContain("failed here");
      const messages = await call("read_conversation", { agent, only_messages: true });
      expect(messages).toContain(agent + "#1");
      expect(messages).toContain(agent + "#2");
      expect(messages).toContain("done");
      expect(messages).not.toContain("Bash");
    } finally {
      await host.close();
    }
  });

  it("rejects every board tool after closure until new runner input", async () => {
    const engine = new TestEngine("m1", { home: "~" });
    const host = start({ local: engine, port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
    const send = (message: RunnerMessage) => engine.receive(message);
    const call = async (name: string, args: object = {}) => {
      const res = await fetch(base + "/mcp/tok", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { _meta: { "antigravity.google/conversation_id": "sess" }, name, arguments: args } }),
      });
      return (await res.json() as { result: { isError: boolean; content: { text: string }[] } }).result;
    };
    try {
      const board = host.hub.board;
      const agent = board.adopt("m1", { session_id: "sess" }).name;
      const post = { channel: agent, title: "Report", text: "Ready" };
      send({ type: "own_turn", session_id: "sess" });
      expect((await call("no_reply_needed")).isError).toBe(false);
      send({ type: "step", session_id: "sess", role: "user", key: "u1", text: "Start" });
      expect((await call("post", post)).isError).toBe(false);
      const closed = board.agent(agent);
      await new Promise(r => setTimeout(r, 3050));
      for (const [name, args] of [
        ["post", post], ["send_message", { text: "late", last_message: true }], ["no_reply_needed", {}],
        ["spawn", { id: "late" }], ["update", { archived: true }], ["update", { recycle: true }],
        ["agents", {}], ["read", { channel: agent }], ["configs", {}], ["settings", { value: "x" }],
      ] as const) {
        const result = await call(name, args);
        expect(result.isError, name).toBe(true);
        expect(result.content[0].text).toContain("turn is closed");
      }
      const api = await fetch(base + "/api/agents/" + agent + "/call", {
        method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "post", args: post }),
      });
      expect(await api.json()).toMatchObject({ isError: true, text: expect.stringContaining("turn is closed") });
      expect(board.agent(agent)).toEqual(closed);
      expect(board.head(agent)).toBe(2);
      expect(board.all("SELECT id FROM user_messages")).toEqual([]);
      expect(board.agent("late")).toBeUndefined();
      send({ type: "step", session_id: "sess", role: "user", key: "u2", text: "Continue", turn_start: false });
      expect((await call("no_reply_needed")).isError).toBe(false);
      const clock = vi.spyOn(board, "now").mockReturnValue(Date.now() + 4000);
      const steer = { type: "step", session_id: "sess", role: "user", turn_start: false } as const;
      send({ ...steer, key: "u3", text: "/compact earlier notes" });
      expect((await call("post", post)).isError).toBe(true);
      send({ ...steer, key: "u4", text: "/plan new work" });
      expect((await call("post", post)).isError).toBe(false);
      expect(board.agent(agent)?.turn_message_id).toBe("");
      clock.mockRestore();
      expect((await call("send_message", { text: "done", last_message: true })).isError).toBe(false);
      expect((await call("post", post)).isError).toBe(false);
      expect((await call("update", { archived: true })).isError).toBe(false);
      expect(board.agent(agent)?.archived_at).toBeGreaterThan(0);
      const now = vi.spyOn(board, "now").mockReturnValue(Date.now() + 4000);
      expect((await call("post", post)).content[0].text).toContain("turn is closed");
      board.reopen(board.agent(agent)!);
      expect((await call("post", post)).isError).toBe(false);
      now.mockRestore();
    } finally {
      await host.close();
    }
  }, 10000);

  it("passes user requests downstream through MCP and blocks circular citations", async () => {
    const engines = { "claude-code": { models: ["opus"], default: "opus" } };
    const engine = new TestEngine("m1", { home: "~", engines, message_id: 2, recycle: 2 });
    engine.request = async (method, path, _headers, bytes) => {
      if (method !== "POST" || !bytes.length) return new Response(null, { status: 404 });
      const input = JSON.parse(Buffer.from(bytes).toString());
      const recycle = path === "/v1/sessions";
      const item = { kind: "user", id: "live1", text: input.text, message_id: input.message_id };
      return Response.json({ ok: true, item, ...(recycle && { session: { id: "fresh" } }) }, { status: recycle ? 200 : 202 });
    };
    const host = start({ local: engine, port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const address = host.server.address();
    if (!address || typeof address === "string") throw Error("missing address");
    const base = `http://127.0.0.1:${address.port}`;
    const frames = engine.turns;
    const send = (message: RunnerMessage) => engine.receive(message);
    async function call(session: string, name: string, args: object, expectError = false) {
      const res = await fetch(base + "/mcp/tok", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Agentix-Session": session },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const { result } = await res.json() as { result: { isError: boolean; content: { text: string }[] } };
      expect(result.isError, result.content[0].text).toBe(expectError);
      return result.content[0].text;
    }
    try {
      const lead = host.hub.board.adopt("m1", { engine: "claude-code", model: "opus", session_id: "root" }).name;
      async function submit(route: string, text: string, status: number) {
        const res = await fetch(base + "/v1/sessions/root/" + route, {
          method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });
        expect(res.status).toBe(status);
        return res.json();
      }
      expect(await submit("messages", "Check the draft", 202)).toMatchObject({ item: { message_id: `${lead}#1` } });
      const task = { id: "writer", name: "Writer", brief: "Read it", brief_title: "Draft", channel: "draft", repo: "none" };
      expect(await call("root", "spawn", task)).toContain(`auto-attached ${lead}#1`);
      send({ type: "own_turn", session_id: "root" });
      expect(host.hub.board.agent(lead)?.turn_message_id).toBe(`${lead}#1`);
      expect(await call("root", "post", { channel: "draft", title: "First", text: "", to: ["writer"],
        auto_attach: null, context_message_ids: null })).toContain(`auto-attached ${lead}#1`);
      send({ type: "step", session_id: "root", role: "user", text: "Check the draft", key: "u1", message_id: `${lead}#1` });
      expect(host.hub.board.head(lead)).toBe(1);
      send({ type: "session", agent: "writer", session_id: "s-w" });
      const post = { title: "Check", text: "review", channel: "draft", to: [lead] };
      expect(frames.find(f => f.agent === "writer")?.text)
        .toContain(`ref="${lead}#1" lines="1">\nCheck the draft\n</cited>`);
      expect(await call("s-w", "post", post)).toContain("Posted draft#3.");
      expect(await call("s-w", "post", { ...post, auto_attach: false })).toContain("Posted draft#4.");
      expect(await call("s-w", "post", { ...post, to: [] })).toContain("Posted draft#5.");
      expect(await call("s-w", "post", { ...post, at: "2099-01-01T00:00Z" })).toContain("Will post");
      expect(await call("s-w", "spawn", { ...task, id: "blind", name: "Blind", auto_attach: false }))
        .toContain("Its brief is draft#6.");
      const downstream = { ...task, channel: "checks", id: "editor", name: "Editor" };
      expect(await call("s-w", "spawn", downstream)).toContain(`auto-attached ${lead}#1`);
      send({ type: "session", agent: "editor", session_id: "s-e" });
      expect(frames.find(f => f.agent === "editor")?.text)
        .toContain(`ref="${lead}#1" lines="1">\nCheck the draft\n</cited>`);
      const context_message_ids = [`${lead}#1`];
      for (const to of [[lead], ["writer"]]) {
        expect(await call("s-e", "post", { ...post, channel: "checks", to, context_message_ids }, true)).toContain("circular");
      }
      expect(host.hub.board.head("checks")).toBe(1);
      expect(await call("s-e", "post", { ...post, channel: "checks", auto_attach: true })).toContain("Posted checks#2.");
      expect(await call("s-e", "spawn", { ...downstream, id: "proof", name: "Proof", context_message_ids }))
        .toContain(`citing ${lead}#1`);
      await call("root", "no_reply_needed", {});
      send({ type: "own_end", session_id: "root", stop: "end_turn" });
      const wake = frames.find(f => f.agent === lead);
      expect(wake?.text).toContain("[Message from other agent(s)]");
      expect(wake?.text).not.toContain("<cited");
      await call("root", "no_reply_needed", {});
      send({ type: "turn_end", agent: lead, turn: 1, stop: "end_turn" });
      expect(host.hub.board.agent(lead)?.turn_message_id).toBe("");
      await call("s-w", "post", { ...post, auto_attach: false });
      await call("s-w", "no_reply_needed", {});
      send({ type: "turn_end", agent: "writer", turn: 1, stop: "end_turn" });
      expect(frames.filter(f => f.agent === lead).at(-1)?.text).toContain("[Message from other agent(s)]");
      expect(await call("root", "post", { ...post, to: ["writer"] })).toContain("Posted draft#8.");
      await call("root", "no_reply_needed", {});
      send({ type: "turn_end", agent: lead, turn: 2, stop: "end_turn" });
      expect(await submit("recycle", "Check again", 200)).toMatchObject({ recycled_to: "fresh" });
      expect(await call("fresh", "post", { ...post, to: ["writer"] })).toContain(`auto-attached ${lead}#2`);
    } finally {
      await host.close();
    }
  });

  it("serves the board with one token, attaches a local engine and answers MCP", async () => {
    const engine = new TestEngine("m1", { home: "~" });
    const host = start({ local: engine, port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise((r) => host.server.once("listening", r));
    const base = `http://127.0.0.1:${(host.server.address() as any).port}`;
    try {
      expect(await (await fetch(base + "/health")).text()).toBe("agentix\n");
      expect((await fetch(base + "/api/machines")).status).toBe(401);
      const mcp = await fetch(base + "/mcp/tok", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const tools = ((await mcp.json()) as any).result.tools.map((t: any) => t.name);
      expect(tools).toEqual(expect.arrayContaining([
        "post", "spawn", "read", "subscribe",
        "send_message", "no_reply_needed", "update_message",
      ]));
      expect(tools).not.toContain("forward");
      expect((await fetch(base + "/mcp/wrong", { method: "POST", body: "{}" })).status).toBe(401);

      expect(host.hub.live("m1")).toBe(engine);
      const machines = await (await fetch(base + "/api/machines", { headers: { Authorization: "Bearer tok" } })).json();
      expect(Object.keys(machines as object)).toContain("m1");
    } finally {
      await host.close();
    }
  });

  it("serves the web client behind the token: ?token= and the sign-in form set the cookie, a wrong one is 401", async () => {
    const web = tmp();
    fs.writeFileSync(path.join(web, "index.html"), "<html>shell</html>");
    fs.writeFileSync(path.join(web, "login.html"), "<html>sign in</html>");
    fs.writeFileSync(path.join(web, "icon.svg"), "<svg/>");
    fs.writeFileSync(path.join(web, "manifest.webmanifest"), JSON.stringify({ name: "Agentix", start_url: "/" }));
    fs.mkdirSync(path.join(web, "app"));
    fs.writeFileSync(path.join(web, "app", "app.js"), "// app");
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok", web, person: { id: "ada", name: "Ada" } });
    await new Promise((r) => host.server.once("listening", r));
    const base = `http://127.0.0.1:${(host.server.address() as any).port}`;
    const get = (p: string, headers: Record<string, string> = {}) => fetch(base + p, { headers, redirect: "manual" });
    try {
      // Signed out: the sign-in page for a page, a bare 401 for a file, the icon for anyone.
      const out = await get("/");
      expect(out.status).toBe(401);
      expect(await out.text()).toContain("sign in");
      expect((await get("/app/app.js")).status).toBe(401);
      expect((await get("/icon.svg")).status).toBe(200);
      const wrong = await get("/?token=nope");
      expect(wrong.status).toBe(401);
      expect(await wrong.text()).toContain('data-failed="1"');
      expect(wrong.headers.get("set-cookie")).toBeNull();

      // The address with the token signs in and drops the token from the address.
      const ok = await get("/?token=tok&x=1");
      expect(ok.status).toBe(303);
      expect(ok.headers.get("location")).toBe("/?x=1");
      const cookie = ok.headers.get("set-cookie")!.split(";")[0];
      expect(ok.headers.get("set-cookie")).toContain("HttpOnly");
      expect(await (await get("/", { Cookie: cookie })).text()).toBe("<html>shell</html>");
      expect(await (await get("/app/app.js", { Cookie: cookie })).text()).toBe("// app");
      expect((await get("/app/../../token", { Cookie: cookie })).status).toBe(404);
      // The cookie reaches the API as a bearer token would; a forwarded HTTPS request gets a Secure cookie.
      expect((await get("/api/machines", { Cookie: cookie })).status).toBe(200);
      expect((await get("/api/machines", { Cookie: "agentix_web=nope" })).status).toBe(401);
      expect((await get("/?token=tok", { "X-Forwarded-Proto": "https" })).headers.get("set-cookie")).toContain("Secure");
      expect(await (await get("/person.json", { Cookie: cookie })).json()).toEqual({ id: "ada", name: "Ada", lang: "en", lang_auto: false });
      // The change stream as the Hub's feed socket, signed in by the cookie: requires matching Origin (prevents CSWSH).
      const crossOriginFeed = new WebSocket(base.replace("http", "ws") + "/v1/events?since=-1", {
        headers: { Cookie: cookie, Origin: "http://127.0.0.1:9999" },
      });
      expect(await new Promise((r) => crossOriginFeed.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(403);
      const noOriginFeed = new WebSocket(base.replace("http", "ws") + "/v1/events?since=-1", { headers: { Cookie: cookie } });
      expect(await new Promise((r) => noOriginFeed.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(403);

      const frames: string[] = [];
      const feed = new WebSocket(base.replace("http", "ws") + "/v1/events?since=-1", { headers: { Cookie: cookie, Origin: base } });
      feed.on("message", (data) => frames.push(data.toString()));
      await new Promise((r, j) => { feed.once("open", r); feed.once("error", j); });
      feed.send("ping");
      await vi.waitFor(() => expect(frames).toContain("pong"));
      expect(JSON.parse(frames[0]).h).toBe(200);
      expect(frames.some((f) => f.startsWith("{\"e\"") && JSON.parse(f).e.includes("\"type\":\"reset\""))).toBe(true);
      feed.close();
      const refused = new WebSocket(base.replace("http", "ws") + "/v1/events");
      expect(await new Promise((r) => refused.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(401);
      // Manifest never embeds the token even when signed in.
      expect(((await (await get("/manifest.webmanifest", { Cookie: cookie })).json()) as any).start_url).toBe("/");
      expect(((await (await get("/manifest.webmanifest")).json()) as any).start_url).toBe("/");

      // Cookie CSRF protection on writes, plus Bearer bypasses Origin check; no ?token= on API; retired routes always return 404.
      expect((await fetch(base + "/v1/sessions", { method: "POST", headers: { Cookie: cookie, Origin: "http://127.0.0.1:9999" }, body: "{}" })).status).toBe(403);
      expect((await fetch(base + "/v1/sessions", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status).toBe(403);
      expect((await get("/api/machines?token=tok")).status).toBe(401);
      const execCookie = new WebSocket(base.replace("http", "ws") + "/exec/m-bad", { headers: { Cookie: cookie, Origin: base } });
      expect(await new Promise((r) => execCookie.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(404);
      const execQuery = new WebSocket(base.replace("http", "ws") + "/exec/m-bad?token=tok");
      expect(await new Promise((r) => execQuery.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(404);
      expect((await get("/sync/m-bad", { Cookie: cookie })).status).toBe(404);

      // Edge cases: double-slash open redirect blocked, malformed URI returns 400 (not 500), plain HTTP Upgrade does not leak FEED socket.
      const redir = await get("//evil.com?token=tok");
      expect(redir.status).toBe(303);
      expect(redir.headers.get("location")).toBe("/");
      expect((await get("/%ZZ", { Cookie: cookie })).status).toBe(400);
      const spoofStatus = await new Promise<{ status: number; type: string }>((resolve, reject) => {
        const req = http.request(base + "/v1/events?since=-1", {
          method: "GET",
          headers: { Authorization: "Bearer tok", Upgrade: "websocket" },
        }, (res) => {
          resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? "") });
          res.destroy();
        });
        req.on("error", reject);
        req.end();
      });
      expect(spoofStatus.status).toBe(200);
      expect(spoofStatus.type).toContain("text/event-stream");

      // POST /logout with Origin works; GET /logout is 405.
      expect((await get("/logout", { Cookie: cookie })).status).toBe(405);
      expect((await fetch(base + "/logout", { method: "POST", headers: { Cookie: cookie, Origin: "http://127.0.0.1:9999" }, redirect: "manual" })).status).toBe(403);
      const loggedOut = await fetch(base + "/logout", { method: "POST", headers: { Cookie: cookie, Origin: base }, redirect: "manual" });
      expect(loggedOut.status).toBe(303);
      expect(loggedOut.headers.get("set-cookie")).toContain("Max-Age=0");

      // The form.
      const form = (token: string) => fetch(base + "/login", { method: "POST", body: new URLSearchParams({ token }), redirect: "manual" });
      expect((await form("nope")).status).toBe(401);
      const signed = await form("tok");
      expect(signed.status).toBe(303);
      expect(signed.headers.get("set-cookie")).toContain("agentix_web=tok");
    } finally {
      await host.close();
    }
  });

  it("places a request from a local proxy (tailscale serve) at its X-Forwarded-Host, so cookie writes and the feed work", async () => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok", web: tmp() });
    await new Promise((r) => host.server.once("listening", r));
    const port = (host.server.address() as any).port;
    const base = `http://127.0.0.1:${port}`;
    // What `tailscale serve` sends: Host rewritten to the upstream, the public name in X-Forwarded-Host.
    const proxied = { Host: `127.0.0.1:${port}`, "X-Forwarded-Host": "box.ts.net", "X-Forwarded-Proto": "https", Cookie: "agentix_web=tok" };
    const raw = (method: string, p: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const req = http.request(base + p, { method, headers }, (res) => { resolve(res.statusCode ?? 0); res.destroy(); });
      req.on("error", reject);
      req.end();
    });
    const feedStatus = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(base.replace("http", "ws") + "/v1/events?since=-1", { headers });
      ws.once("open", () => { ws.close(); resolve(101); });
      ws.once("unexpected-response", (_q, res) => resolve(res.statusCode ?? 0));
      ws.once("error", reject);
    });
    try {
      expect(await raw("POST", "/logout", { ...proxied, Origin: "https://box.ts.net" })).toBe(303);
      expect(await feedStatus({ ...proxied, Origin: "https://box.ts.net" })).toBe(101);
      // The proxy's name does not stand in for any other origin.
      expect(await raw("POST", "/logout", { ...proxied, Origin: "https://evil.example" })).toBe(403);
      expect(await raw("POST", "/logout", { ...proxied, Origin: `https://127.0.0.1:${port}` })).toBe(403);
      expect(await feedStatus({ ...proxied, Origin: "https://evil.example" })).toBe(403);
      // A comma list takes the first name; a value that is not a host name falls back to Host.
      expect(await raw("POST", "/logout", { ...proxied, "X-Forwarded-Host": "box.ts.net, evil.example", Origin: "https://box.ts.net" })).toBe(303);
      expect(await raw("POST", "/logout", { ...proxied, "X-Forwarded-Host": "evil.example/x", Origin: "https://evil.example" })).toBe(403);
    } finally {
      await host.close();
    }
  });

  it("trusts X-Forwarded-Host only from a loopback peer", () => {
    const headers = { host: "127.0.0.1:41100", "x-forwarded-host": "box.ts.net", "x-forwarded-proto": "https" };
    const base = "http://127.0.0.1:41100";
    expect(originOf(headers, "127.0.0.1", base)).toBe("https://box.ts.net");
    expect(originOf(headers, "::1", base)).toBe("https://box.ts.net");
    expect(originOf(headers, "::ffff:127.0.0.1", base)).toBe("https://box.ts.net");
    // A phone on the LAN (`--host 0.0.0.0`) cannot name another site through the header.
    expect(originOf(headers, "192.168.1.20", base)).toBe("https://127.0.0.1:41100");
    expect(originOf({ ...headers, "x-forwarded-host": "a b" }, "127.0.0.1", base)).toBe("https://127.0.0.1:41100");
    expect(originOf({ host: "box.lan:41100" }, "192.168.1.20", base)).toBe("http://box.lan:41100");
    expect(originOf({}, "127.0.0.1", base)).toBe(base);
  });

  it("listens on IPv6 (::1) with bracketed base URL", async () => {
    const host = start({ port: 0, host: "::1", data: tmp(), token: "tok" });
    await new Promise((r) => host.server.once("listening", r));
    const port = (host.server.address() as any).port;
    try {
      expect(await (await fetch(`http://[::1]:${port}/health`)).text()).toBe("agentix\n");
    } finally {
      await host.close();
    }
  });

  it("keeps its alarm across a restart of the process", async () => {
    const file = path.join(tmp(), "hub.db");
    const fired: number[] = [];
    const hub = { alarm: async () => void fired.push(Date.now()) };
    const first = new DatabaseSync(file);
    const before = hostState(first, () => hub);
    await before.setAlarm(Date.now() + 80);
    before.stop();
    first.close(); // the process stops before the alarm is due
    const second = new DatabaseSync(file);
    const state = hostState(second, () => hub);
    expect(await state.getAlarm()).not.toBeNull();
    await new Promise((r) => setTimeout(r, 200));
    expect(fired.length).toBe(1);
    expect(await state.getAlarm()).toBeNull();
    state.stop();
    second.close();
  });
});

it("validates organize before changing pins", async () => {
  const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
  await new Promise((r) => host.server.once("listening", r));
  const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  const post = (route: string, body: unknown) => fetch(base + route, {
    method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const route = "/v1/sessions/chat/organize";
    expect((await post(route, { pin: "toplevel" })).status).toBe(404);
    host.hub.board.adopt("m1", { session_id: "chat" });
    expect((await post(route, { pin: "toplevel", pin_folded: false })).status).toBe(200);
    expect.soft((await post(route, { pin_folded: "false" })).status).toBe(400);
    const agents = await (await fetch(base + "/api/agents", { headers: { Authorization: "Bearer tok" } })).json();
    expect(agents).toMatchObject([{ pin_folded: false }]);
  } finally {
    await host.close();
  }
});

it("publishes non-terminal cards and widgets over MCP and restores them after restart", async () => {
  const options = { port: 0, host: "127.0.0.1", data: tmp(), token: "tok" };
  const host = start(options);
  await new Promise(resolve => host.server.once("listening", resolve));
  const port = (host.server.address() as { port: number }).port;
  const headers = new Headers({ "Content-Type": "application/json" });
  const rpc = async (method: string, params: object) => {
    const response = await fetch("http://127.0.0.1:" + port + "/mcp/tok", {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    if (method === "initialize") headers.set("Mcp-Session-Id", response.headers.get("Mcp-Session-Id")!);
    return (await response.json() as { result: {
      tools: { name: string; _meta?: object; inputSchema: { properties: Record<string, object> } }[];
      content: { text: string }[]; isError: boolean; _meta?: object;
    } }).result;
  };
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
  const widget = { type: "ui-card", widget_code: '<ui-card><ui-meter value="1"></ui-meter></ui-card>' };
  const design = { pick_button_id: "a", options: [{ id: "a", label: "One", line: "Visible" }, { id: "b", label: "Two" }] };
  const dense = { text: "Report", card: { blocks: [{ type: "section", text: "x".repeat(241) }] } };
  const visual = { type: "visualize", widget_code: '<button onclick="sendPrompt(\'More\')">More</button>' };
  const decision = { question: "Which?", options: [{ label: "A" }, { label: "B" }], recommended: 1, reason: "Lower cost" };
  let agent = "";
  try {
    await rpc("initialize", { clientInfo: { name: "demo" } });
    const { tools } = await rpc("tools/list", {});
    for (const name of ["send_message", "request_decision", "post_widget"]) {
      const tool = tools.find(t => t.name === name)!;
      expect(tool._meta).toMatchObject({ "antigravity/alwaysLoad": true });
      expect(tool.inputSchema.properties.last_message).toMatchObject({ type: "boolean" });
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/"(oneOf|anyOf|const)":|"additionalProperties":\{/);
    }
    for (const name of ["routines", "webhooks"]) {
      const matches = tools.filter(t => t.name === name);
      expect(matches).toHaveLength(1);
      expect(matches[0].inputSchema.properties.action).toMatchObject({
        enum: name === "routines" ? ["list", "create", "update", "pause", "resume", "run", "delete"]
          : ["list", "create", "pause", "resume", "delete"],
      });
      expect(matches[0].inputSchema.properties).not.toHaveProperty("token");
    }
    expect(tools.find(t => t.name === "close_decision")?.inputSchema.properties).toHaveProperty("chose");
    for (const [name, field] of [["search_conversations", "include_current"], ["search_wiki", "query"]]) {
      const matches = tools.filter(t => t.name === name);
      expect(matches).toHaveLength(1);
      expect(matches[0].inputSchema.properties).toHaveProperty(field);
    }
    const fields = tools.find(t => t.name === "send_message")!.inputSchema.properties;
    expect(fields).toHaveProperty("decision_ids");
    expect((await call("send_message", { text: "Report", decision_ids: {} })).isError).toBe(true);
    expect((await call("send_message", { text: "---", last_message: true })).isError).toBe(true);
    for (const key of ["card", "card_design", "card_as_is"]) {
      expect(fields).not.toHaveProperty(key);
      expect((await call("send_message", { text: "Report", [key]: {} })).isError).toBe(true);
    }
    expect((await call("request_decision", { ...decision, recommended: 2 })).isError).toBe(true);
    for (const invalid of [{ pro: "Fast" }, { con: "Cost" }, { consequence: "月".repeat(67) }, { warn: "月".repeat(27) }]) {
      const options = [{ label: "A", ...invalid }, { label: "B" }];
      expect((await call("request_decision", { ...decision, options })).isError).toBe(true);
    }
    const decisionFields = tools.find(t => t.name === "request_decision")!.inputSchema.properties;
    expect(decisionFields.context).toMatchObject({ description: expect.stringMatching(/omit/i) });
    expect(decisionFields.options).toMatchObject({ items: { additionalProperties: false, properties: {
      consequence: { description: expect.stringContaining("200 UTF-8 bytes") },
      warn: { description: expect.stringContaining("80 UTF-8 bytes") },
    } } });
    for (const key of ["pro", "con"]) expect(decisionFields.options).not.toHaveProperty("items.properties." + key);
    expect((await call("post_widget", { text: "x", widget: { ...widget, widget_code: "<ui-card><script></script></ui-card>" } })).isError).toBe(true);
    expect((await call("post_widget", { text: "x", widget, last_message: "true" })).isError).toBe(true);
    for (const [i, [tool, args]] of ([
      ["request_decision", decision], ["post_widget", { text: "A\n\nB", widget }],
      ["post_widget", { text: "Details", widget: visual, notify: true }], ["send_message", { text: dense.text }],
    ] as const).entries()) {
      const res = await call(tool, args);
      expect(res.isError, res.content[0].text).toBe(false);
      expect(res._meta).toBeUndefined();
      expect(res.content[0].text).toContain("Sent interim msg_" + (i + 1));
    }
    expect(host.hub.board.all("SELECT notify FROM user_messages ORDER BY seq").map(row => row.notify))
      .toEqual([1, 0, 1, 0]);
    const editFields = tools.find(t => t.name === "update_message")!.inputSchema.properties;
    expect(Object.keys(editFields)).toEqual(["message_id", "text"]);
    const edit = (message_id: string, args: object) => call("update_message", { message_id, ...args });
    const original = host.hub.board.one("SELECT * FROM user_messages WHERE id='msg_4'");
    for (const [key, value] of Object.entries({ card: dense.card, card_design: design, card_as_is: true })) {
      const result = await edit("msg_4", { text: "Should not persist", [key]: value });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("update_message does not accept " + key);
    }
    expect((await edit("msg_4", { ...dense, card_design: design, card_as_is: true })).isError).toBe(true);
    for (const key of ["warn", "pro", "con"]) {
      const options = [{ ...design.options[0], [key]: "Unsupported note" }, design.options[1]];
      const result = await edit("msg_4", { text: "Should not persist", card_design: { ...design, options } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("does not accept card_design");
    }
    expect(host.hub.board.one("SELECT * FROM user_messages WHERE id='msg_4'")).toEqual(original);
    host.hub.board.sql.exec("UPDATE user_messages SET card=?, card_design=? WHERE id='msg_4'",
      JSON.stringify(dense.card), JSON.stringify(design));
    expect((await edit("msg_4", { text: "x".repeat(2049) })).isError).toBe(true);
    expect((await edit("msg_4", { text: "Edited preview" })).isError).toBe(false);
    const refused = await edit("msg_1", { text: "Replace question" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("revises_message_id");
    expect((await edit("msg_2", { text: "x".repeat(1025) })).isError).toBe(true);
    expect((await edit("msg_3", { text: "Updated details" })).isError).toBe(false);
    const text = "Intro\n- item\n\nSummary\n\nNext";
    const sent = await call("send_message", { text });
    expect(sent.content[0].text).toContain("msg_5, msg_6 (2 bubbles, lists grouped)");
    expect((await call("update_message", { message_id: "msg_6", text: "Edited" })).isError).toBe(false);
    for (const [raw, expected] of [
      ["- ~~~yaml\n  ---\n  key: value\n  ~~~", "- ~~~yaml\n  ---\n  key: value\n  ~~~"],
      ["---\n```yaml\nkey: value\n---\n***\n---\n```", "```yaml\nkey: value\n---\n***\n---\n```"],
      ["- parent\n\n  Title\n  ---", "- parent\n\n  Title\n  ---"],
    ]) {
      const result = await call("send_message", { text: raw });
      expect(result.isError).toBe(false);
      const row = host.hub.board.one("SELECT text FROM user_messages ORDER BY seq DESC LIMIT 1");
      expect(row!.text).toBe(expected);
    }
    for (const body of [
      "Intro:\n- parent\n\n  - child 1\n  - child 2\n\nClosing",
      "1. Step one\n\n   Detail for step one.\n\n2. Step two\n\nClosing",
    ]) {
      const result = await call("send_message", { text: body });
      expect(result.isError).toBe(false);
      const row = host.hub.board.one("SELECT text FROM user_messages ORDER BY seq DESC LIMIT 1");
      expect(row!.text).toBe(body);
    }
    const code = "  ~~~yaml\n  key: value\n---\n***\n---\n  ~~~";
    const withStatus = await call("send_message", { text: "---\nStatus: OK\n\n" + code });
    expect(withStatus.isError).toBe(false);
    expect(host.hub.board.one("SELECT text FROM user_messages ORDER BY seq DESC LIMIT 1")!.text).toBe(code.trim());
    agent = String(host.hub.board.one("SELECT agent FROM user_messages WHERE id = 'msg_1'")!.agent);
    expect(host.hub.board.agent(agent)!.turn_outcome).toBe("interim_sent");
  } finally {
    await host.close();
  }
  const reopened = start(options);
  try {
    await new Promise(resolve => reopened.server.once("listening", resolve));
    expect(reopened.hub.board.userMessages(agent)).toMatchObject([
      { id: "msg_1", text: decision.question, card_design: { layout: "decision", pick_button_id: "opt_2" } },
      { id: "msg_2", text: "A\n\nB", widget },
      { id: "msg_3", text: "Updated details", widget: visual },
      { id: "msg_4", text: "Edited preview", card: dense.card, card_design: design },
      { id: "msg_5", text: "Intro\n- item\n\nSummary" },
      { id: "msg_6", text: "Edited" },
      { id: "msg_7" },
      { id: "msg_8" },
      { id: "msg_9" },
      { id: "msg_10" },
      { id: "msg_11" },
      { id: "msg_12", text: "Status: OK" },
      { id: "msg_13" },
    ]);
  } finally {
    await reopened.close();
  }
});
