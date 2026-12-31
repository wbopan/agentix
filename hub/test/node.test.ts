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
  it.each(["never pinged", "stopped pinging", "ping during GET", "shutdown"])("handles relay timeouts (%s)", async mode => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
    const headers = { Authorization: "Bearer tok" };
    const ws = new WebSocket(base.replace("http", "ws") + "/exec/m1", { headers });
    const closed = new Promise(resolve => ws.once("close", (code, reason) => resolve([code, String(reason)])));
    const send = (frame: object) => ws.send(JSON.stringify(frame));
    const frame = (type: string, path?: string) => new Promise<number>(resolve => {
      const receive = (data: WebSocket.RawData) => {
        const m = String(data) === "pong" ? { type: "pong" } : JSON.parse(String(data));
        if (m.type !== type || (path && m.path !== path)) return;
        ws.off("message", receive);
        resolve(m.id);
      };
      ws.on("message", receive);
    });
    const ping = () => {
      const pong = frame("pong");
      ws.send("ping");
      return pong;
    };
    const get = (path: string) => {
      const id = frame("http", path);
      const response = fetch(base + path, { headers });
      return { id, response };
    };
    let stopped = false;
    const warn = vi.spyOn(console, "warn");
    try {
      await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      send({ type: "hello", engines: {}, busy: [] });
      if (mode === "stopped pinging") {
        await ping();
        const slow = get("/v1/fs/private/file?token=secret");
        const slowId = await slow.id;
        vi.advanceTimersByTime(40_000);
        await ping();
        const other = get("/v1/settings");
        const otherId = await other.id;
        const abort = frame("http_abort");
        vi.advanceTimersByTime(5_000);
        const res = await slow.response;
        expect(res.status).toBe(504);
        expect(await res.json()).toEqual({ error: "runner request timed out" });
        expect(await abort).toBe(slowId);
        const log = warn.mock.calls.find(([kind]) => kind === "no_answer");
        expect(JSON.parse(log?.[1])).toMatchObject({
          machine: "m1", id: slowId, method: "GET", path: "/v1/fs/*", ms: 45_000,
        });
        send({ type: "http_head", id: slowId, status: 200 });
        send({ type: "http_head", id: otherId, status: 204 });
        send({ type: "http_end", id: otherId });
        expect((await other.response).status).toBe(204);
        await ping();

        vi.advanceTimersByTime(30_000);
      } else {
        await frame("names");
      }
      if (mode === "shutdown") {
        const requests = Array.from({ length: 5 }, (_, i) => get("/v1/settings?i=" + i));
        await Promise.all(requests.map(r => r.id));
        vi.advanceTimersByTime(45_000);
        expect(await Promise.all(requests.map(async r => (await r.response).status))).toEqual(Array(5).fill(504));
        const pending = vi.getTimerCount();
        await host.close();
        stopped = true;
        const live = vi.spyOn(host.hub, "live");
        vi.advanceTimersByTime(80_000);
        expect({ pending, afterClose: live.mock.calls.length }).toEqual({ pending: 1, afterClose: 0 });
        return;
      }
      const lost = get("/v1/settings");
      await lost.id;
      if (mode === "ping during GET") {
        vi.advanceTimersByTime(10_000);
        await ping();
        vi.advanceTimersByTime(35_000);
      } else {
        vi.advanceTimersByTime(45_000);
      }
      expect((await lost.response).status).toBe(504);
      if (mode !== "stopped pinging") {
        expect(ws.readyState).toBe(WebSocket.OPEN);
        vi.advanceTimersByTime(mode === "never pinged" ? 25_001 : 35_001);
      }
      // runners() observes raw registration without triggering the lazy heartbeat check in live().
      expect(host.hub.runners()).toHaveLength(0);
      expect(await closed).toEqual([1011, "silent"]);
      expect(host.hub.live("m1")).toBeUndefined();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
      ws.close();
      if (!stopped) await host.close();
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
    const connect = async (machine: string) => {
      const socket = open("/exec/" + machine);
      const paths: string[] = [];
      socket.on("message", data => {
        const m = JSON.parse(String(data));
        if (m.type !== "http") return;
        paths.push(m.path);
        socket.send(JSON.stringify({ type: "http_head", id: m.id, status: 200 }));
        if (m.path.startsWith("/v1/events")) return;
        const body = { boot: "same", seq: 7, session: { id: "chat", can_send: true, items: [] } };
        socket.send(JSON.stringify({ type: "http_body", id: m.id, data: Buffer.from(JSON.stringify(body)).toString("base64") }));
        socket.send(JSON.stringify({ type: "http_end", id: m.id }));
      });
      await new Promise((r, j) => { socket.once("open", r); socket.once("error", j); });
      socket.send(JSON.stringify({ type: "hello", engines: {}, busy: [] }));
      await vi.waitFor(() => expect(paths.some(p => p.startsWith("/v1/events"))).toBe(true));
      return paths;
    };
    try {
      const seed = await fetch(base + "/sync/session?machine=m1", {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ machine: "m1", id: "chat", summary: {}, detail: { id: "chat" }, stamp: "s", first: true, items: [] }),
      });
      expect(seed.status).toBe(200);
      const { events } = host.hub;
      events.take("m1", 'data: {"type":"reset","boot":"same","seq":7}\n\n');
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
      await connect("m2");
      expect(resets).toEqual([]);
      expect(await connect("m1")).toContain("/v1/events?since=7&boot=same");
      await vi.waitFor(() => expect(resets).toHaveLength(1));
      expect(resets[0]).toBeGreaterThan(since);
      expect(events.since(since, boot)).toBeNull();
      expect(await detail()).toMatchObject({ session: { id: "chat", can_send: true } });
      await connect("m1");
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
    const address = host.server.address();
    if (!address || typeof address === "string") throw Error("missing port");
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/exec/m1`, { headers: { Authorization: "Bearer tok" } });
    try {
      await new Promise((r, j) => { socket.once("open", r); socket.once("error", j); });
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
      const deliveries: string[] = [];
      const calls = vi.spyOn(sql, "exec");
      const directory = new Promise<string[]>(resolve => socket.on("message", raw => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "send") deliveries.push(frame.agent);
        if (frame.type === "names") resolve(frame.missing_titles ?? []);
      }));
      socket.send(JSON.stringify({ type: "hello", held: ["s-idle-5"] }));
      const missing = await directory;
      expect(deliveries.sort()).toEqual(["direct", "mention", "move", "resume", "running", "sub"]);
      expect(calls.mock.calls.length).toBeLessThan(300);
      expect(board.agent("idle-5")?.local_busy).toBe(1);
      expect(missing).toContain("s-idle-5");
      expect(missing).not.toContain("s-named");
      expect(missing).not.toContain("s-other");
      socket.send(JSON.stringify({ type: "titles", entries: [["s-other", "Wrong"], ["s-named", "Wrong"], ["s-idle-5", "First"]] }));
      socket.send(JSON.stringify({ type: "title", session_id: "s-idle-6", title: "Legacy" }));
      await vi.waitFor(() => expect(board.agent("idle-6")?.brief_title).toBe("Legacy"));
      expect(board.agent("idle-5")?.brief_title).toBe("First");
      expect(board.agent("named")?.brief_title).toBe("Keep");
      expect(board.agent("other")?.brief_title).toBe("");
    } finally {
      if (socket.readyState === WebSocket.OPEN) await new Promise(r => { socket.once("close", r); socket.close(); });
      await host.close();
    }
  });

  it("recovers completed tool details and visible chat over the runner socket and MCP", async () => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const address = host.server.address();
    if (!address || typeof address === "string") throw Error("missing address");
    const base = `http://127.0.0.1:${address.port}`;
    const runner = new WebSocket(base.replace("http", "ws") + "/exec/m1", { headers: { Authorization: "Bearer tok" } });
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
      await new Promise((r, j) => { runner.once("open", r); runner.once("error", j); });
      runner.send(JSON.stringify({ type: "hello", home: "~", engines: {}, busy: [] }));
      const sync = async () => {
        const pong = new Promise(r => runner.on("message", d => String(d) === "pong" && r(true)));
        runner.send("ping");
        await pong;
      };
      await sync();
      host.hub.board.adopt("m1", { session_id: "sess" });
      const agent = host.hub.board.bySession("sess")!.name;
      const step = { type: "step", session_id: "sess", role: "tool", tool: "Bash", text: "Bash\nexit 7\nexit 7", key: "h-sess:2" };
      runner.send(JSON.stringify({ ...step, role: "user", tool: null, key: "h-sess:1", text: "check it" }));
      runner.send(JSON.stringify(step));
      runner.send(JSON.stringify({ ...step, tool_io: { input: "exit 7", exit_code: 7, output: "failed here" } }));
      await sync();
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
      runner.close();
      await host.close();
    }
  });

  it("rejects every board tool after closure until new runner input", async () => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
    const runner = new WebSocket(base.replace("http", "ws") + "/exec/m1", { headers: { Authorization: "Bearer tok" } });
    const send = async (frame: object) => {
      runner.send(JSON.stringify(frame));
      await new Promise<void>(resolve => {
        function pong(data: WebSocket.RawData) {
          if (String(data) !== "pong") return;
          runner.off("message", pong);
          resolve();
        }
        runner.on("message", pong);
        runner.send("ping");
      });
    };
    const call = async (name: string, args: object = {}) => {
      const res = await fetch(base + "/mcp/tok", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { _meta: { "antigravity.google/conversation_id": "sess" }, name, arguments: args } }),
      });
      return (await res.json() as { result: { isError: boolean; content: { text: string }[] } }).result;
    };
    try {
      await new Promise((r, j) => { runner.once("open", r); runner.once("error", j); });
      await send({ type: "hello", home: "~", engines: {}, busy: [] });
      const board = host.hub.board;
      const agent = board.adopt("m1", { session_id: "sess" }).name;
      const post = { channel: agent, title: "Report", text: "Ready" };
      await send({ type: "own_turn", session_id: "sess" });
      expect((await call("no_reply_needed")).isError).toBe(false);
      await send({ type: "step", session_id: "sess", role: "user", key: "u1", text: "Start" });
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
      await send({ type: "step", session_id: "sess", role: "user", key: "u2", text: "Continue", turn_start: false });
      expect((await call("no_reply_needed")).isError).toBe(false);
      const clock = vi.spyOn(board, "now").mockReturnValue(Date.now() + 4000);
      const steer = { type: "step", session_id: "sess", role: "user", turn_start: false };
      await send({ ...steer, key: "u3", text: "/compact earlier notes" });
      expect((await call("post", post)).isError).toBe(true);
      await send({ ...steer, key: "u4", text: "/plan new work" });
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
      runner.close();
      await host.close();
    }
  }, 10000);

  it("passes user requests downstream through MCP and blocks circular citations", async () => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
    await new Promise(r => host.server.once("listening", r));
    const address = host.server.address();
    if (!address || typeof address === "string") throw Error("missing address");
    const base = `http://127.0.0.1:${address.port}`;
    const runner = new WebSocket(base.replace("http", "ws") + "/exec/m1", { headers: { Authorization: "Bearer tok" } });
    const frames: { type: string; agent: string; text: string }[] = [];
    runner.on("message", d => { if (String(d) !== "pong") frames.push(JSON.parse(String(d))); });
    async function send(...messages: object[]) {
      for (const m of messages) runner.send(JSON.stringify(m));
      await new Promise<void>(resolve => {
        function pong(data: WebSocket.RawData) {
          if (String(data) !== "pong") return;
          runner.off("message", pong);
          resolve();
        }
        runner.on("message", pong);
        runner.send("ping");
      });
    }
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
      await new Promise((r, j) => { runner.once("open", r); runner.once("error", j); });
      const engines = { "claude-code": { models: ["opus"], default: "opus" } };
      await send({ type: "hello", home: "~", engines, busy: [], message_id: 2, recycle: 2 });
      const lead = host.hub.board.adopt("m1", { engine: "claude-code", model: "opus", session_id: "root" }).name;
      const paths = new Map<number, string>();
      runner.on("message", data => {
        if (String(data) === "pong") return;
        const m = JSON.parse(String(data));
        if (m.type === "http") paths.set(m.id, m.path);
        if (m.type !== "http_data") return;
        const input = JSON.parse(Buffer.from(m.data, "base64").toString());
        const recycle = paths.get(m.id) === "/v1/sessions";
        const item = { kind: "user", id: "live1", text: input.text, message_id: input.message_id };
        const body = JSON.stringify({ ok: true, item, ...(recycle && { session: { id: "fresh" } }) });
        runner.send(JSON.stringify({ type: "http_head", id: m.id, status: recycle ? 200 : 202, headers: {} }));
        runner.send(JSON.stringify({ type: "http_body", id: m.id, data: Buffer.from(body).toString("base64") }));
        runner.send(JSON.stringify({ type: "http_end", id: m.id }));
      });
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
      await send({ type: "own_turn", session_id: "root" });
      expect(host.hub.board.agent(lead)?.turn_message_id).toBe(`${lead}#1`);
      expect(await call("root", "post", { channel: "draft", title: "First", text: "", to: ["writer"],
        auto_attach: null, context_message_ids: null })).toContain(`auto-attached ${lead}#1`);
      await send({ type: "step", session_id: "root", role: "user", text: "Check the draft", key: "u1", message_id: `${lead}#1` });
      expect(host.hub.board.head(lead)).toBe(1);
      await send({ type: "session", agent: "writer", session_id: "s-w" });
      const post = { title: "Check", text: "review", channel: "draft", to: [lead] };
      expect(frames.find(f => f.type === "send" && f.agent === "writer")?.text)
        .toContain(`ref="${lead}#1" lines="1">\nCheck the draft\n</cited>`);
      expect(await call("s-w", "post", post)).toContain("Posted draft#3.");
      expect(await call("s-w", "post", { ...post, auto_attach: false })).toContain("Posted draft#4.");
      expect(await call("s-w", "post", { ...post, to: [] })).toContain("Posted draft#5.");
      expect(await call("s-w", "post", { ...post, at: "2099-01-01T00:00Z" })).toContain("Will post");
      expect(await call("s-w", "spawn", { ...task, id: "blind", name: "Blind", auto_attach: false }))
        .toContain("Its brief is draft#6.");
      const downstream = { ...task, channel: "checks", id: "editor", name: "Editor" };
      expect(await call("s-w", "spawn", downstream)).toContain(`auto-attached ${lead}#1`);
      await send({ type: "session", agent: "editor", session_id: "s-e" });
      expect(frames.find(f => f.type === "send" && f.agent === "editor")?.text)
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
      await send({ type: "own_end", session_id: "root", stop: "end_turn" });
      const wake = frames.find(f => f.type === "send" && f.agent === lead);
      expect(wake?.text).toContain("[Message from other agent(s)]");
      expect(wake?.text).not.toContain("<cited");
      await call("root", "no_reply_needed", {});
      await send({ type: "turn_end", agent: lead, turn: 1, stop: "end_turn" });
      expect(host.hub.board.agent(lead)?.turn_message_id).toBe("");
      await call("s-w", "post", { ...post, auto_attach: false });
      await call("s-w", "no_reply_needed", {});
      await send({ type: "turn_end", agent: "writer", turn: 1, stop: "end_turn" });
      expect(frames.filter(f => f.type === "send" && f.agent === lead).at(-1)?.text).toContain("[Message from other agent(s)]");
      expect(await call("root", "post", { ...post, to: ["writer"] })).toContain("Posted draft#8.");
      await call("root", "no_reply_needed", {});
      await send({ type: "turn_end", agent: lead, turn: 2, stop: "end_turn" });
      expect(await submit("recycle", "Check again", 200)).toMatchObject({ recycled_to: "fresh" });
      expect(await call("fresh", "post", { ...post, to: ["writer"] })).toContain(`auto-attached ${lead}#2`);
    } finally {
      runner.close();
      await host.close();
    }
  });

  it("serves the board with one token, takes a runner over WebSocket and answers MCP", async () => {
    const host = start({ port: 0, host: "127.0.0.1", data: tmp(), token: "tok" });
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

      const runner = new WebSocket(base.replace("http", "ws") + "/exec/m1", { headers: { Authorization: "Bearer tok" } });
      await new Promise((r, j) => { runner.once("open", r); runner.once("error", j); });
      const pong = new Promise((r) => runner.on("message", (d) => String(d) === "pong" && r(true)));
      runner.send("ping");
      expect(await pong).toBe(true);
      runner.send(JSON.stringify({ type: "hello", home: "~", engines: {}, busy: [] }));
      await new Promise((r) => setTimeout(r, 50));
      const machines = await (await fetch(base + "/api/machines", { headers: { Authorization: "Bearer tok" } })).json();
      expect(Object.keys(machines as object)).toContain("m1");
      runner.close();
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
      expect(await (await get("/person.json", { Cookie: cookie })).json()).toEqual({ id: "ada", name: "Ada", lang: "en" });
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

      // Cookie CSRF protection on writes, plus Bearer bypasses Origin check; no ?token= on API; /exec & /sync Bearer-only.
      expect((await fetch(base + "/v1/sessions", { method: "POST", headers: { Cookie: cookie, Origin: "http://127.0.0.1:9999" }, body: "{}" })).status).toBe(403);
      expect((await fetch(base + "/v1/sessions", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status).toBe(403);
      expect((await get("/api/machines?token=tok")).status).toBe(401);
      const execCookie = new WebSocket(base.replace("http", "ws") + "/exec/m-bad", { headers: { Cookie: cookie, Origin: base } });
      expect(await new Promise((r) => execCookie.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(401);
      const execQuery = new WebSocket(base.replace("http", "ws") + "/exec/m-bad?token=tok");
      expect(await new Promise((r) => execQuery.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(401);
      expect((await get("/sync/m-bad", { Cookie: cookie })).status).toBe(401);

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
    const hub = { alarm: async () => void fired.push(Date.now()), webSocketMessage() {}, webSocketClose() {} };
    const first = new DatabaseSync(file);
    const before = hostState(first, () => hub as any);
    await before.storage.setAlarm(Date.now() + 80);
    before.stop();
    first.close(); // the process stops before the alarm is due
    const second = new DatabaseSync(file);
    const state = hostState(second, () => hub as any);
    expect(await state.storage.getAlarm()).not.toBeNull();
    await new Promise((r) => setTimeout(r, 200));
    expect(fired.length).toBe(1);
    expect(await state.storage.getAlarm()).toBeNull();
    state.stop();
    second.close();
  });
});

it("rolls back an interrupted mirror replacement", async () => {
  const data = tmp();
  const host = start({ port: 0, host: "127.0.0.1", data, token: "tok" });
  await new Promise((r) => host.server.once("listening", r));
  const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  const db = new DatabaseSync(path.join(data, "hub.db"));
  const post = (route: string, body: unknown) => fetch(base + route, {
    method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const push = (stamp: string, prefix: string) => post("/sync/session?machine=m1", {
    machine: "m1", id: "chat", summary: {}, detail: {}, stamp, first: true,
    items: [1, 2].map(ord => ({ id: prefix + ord, ord })),
  });
  try {
    expect((await push("before", "old")).status).toBe(200);
    db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON items WHEN NEW.id='new2' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    expect((await push("after", "new")).status).toBe(500);
    expect(db.prepare("SELECT stamp FROM sessions").get()).toEqual({ stamp: "before" });
    expect(db.prepare("SELECT id FROM items ORDER BY ord").all()).toEqual([{ id: "old1" }, { id: "old2" }]);
    expect((await push("recovered", "next")).status).toBe(200);
    expect(db.prepare("SELECT stamp FROM sessions").get()).toEqual({ stamp: "recovered" });
  } finally {
    db.close();
    await host.close();
  }
});

it.each(["legacy", "versioned"])("publishes only a complete multi-batch mirror (%s)", async mode => {
  const data = tmp();
  const host = start({ port: 0, host: "127.0.0.1", data, token: "tok" });
  await new Promise(r => host.server.once("listening", r));
  const url = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  const db = new DatabaseSync(path.join(data, "hub.db"));
  const push = async (stamp: string, first: boolean, ids: string[], batch: number, upload: string) => {
    const response = await fetch(url + "/sync/session?machine=m1", {
      method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify({
        machine: "m1", id: "chat", summary: { title: upload }, detail: {}, stamp, first,
        items: ids.map(id => ({ id, ord: Number(id.slice(-1)) })),
        ...(mode === "versioned" ? { upload_id: upload, batch, base_version: upload === "old" ? 0 : upload === "delta" ? 2 : 1 } : {}),
      }),
    });
    await response.text();
    return response.status;
  };
  const snapshot = () => ({
    session: db.prepare("SELECT stamp, summary FROM sessions WHERE id='chat'").get(),
    items: db.prepare("SELECT id FROM items WHERE session='chat' ORDER BY ord").all(),
  });
  try {
    expect(await push("before", true, ["old1", "old2"], 0, "old")).toBe(200);
    const before = snapshot();
    db.exec("CREATE TRIGGER fail_final BEFORE INSERT ON items WHEN NEW.id='new2' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    expect(await push("", true, ["new1"], 0, "new")).toBe(200);
    expect.soft(snapshot()).toEqual(before);
    expect(await push("after", false, ["new2"], 1, "new")).toBe(500);
    expect.soft(snapshot()).toEqual(before);
    expect(await push("", true, ["next1"], 0, "next")).toBe(200);
    expect(await push("complete", false, ["next2"], 1, "next")).toBe(200);
    expect(snapshot()).toEqual({
      session: { stamp: "complete", summary: '{"title":"next"}' },
      items: [{ id: "next1" }, { id: "next2" }],
    });
    const complete = snapshot();
    expect(await push("", false, ["extra3"], 0, "delta")).toBe(200);
    if (mode === "versioned") {
      expect(await push("bad", false, ["bad4"], 1, "new")).toBe(409);
      expect(await push("gap", false, ["bad5"], 2, "delta")).toBe(409);
      expect(await push("", false, ["extra3"], 0, "delta")).toBe(200);
    }
    expect(snapshot()).toEqual(complete);
    expect(await push("updated", false, ["extra4"], 1, "delta")).toBe(200);
    expect(await push("updated", false, ["extra4"], 1, "delta")).toBe(200);
    if (mode === "versioned") expect(await push("", false, ["stale1"], 0, "delta")).toBe(409);
    expect(snapshot()).toEqual({
      session: { stamp: "updated", summary: '{"title":"delta"}' },
      items: [{ id: "next1" }, { id: "next2" }, { id: "extra3" }, { id: "extra4" }],
    });
  } finally {
    db.close();
    await host.close();
  }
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

it("rejects replayed mirror starts and invalid item IDs without disturbing a newer upload", async () => {
  const data = tmp();
  const host = start({ port: 0, host: "127.0.0.1", data, token: "tok" });
  await new Promise(r => host.server.once("listening", r));
  const url = "http://127.0.0.1:" + (host.server.address() as { port: number }).port + "/sync/";
  const headers = { Authorization: "Bearer tok", "Content-Type": "application/json" };
  const db = new DatabaseSync(path.join(data, "hub.db"));
  const post = async (body: object) => {
    const response = await fetch(url + "session?machine=m", { method: "POST", headers, body: JSON.stringify(body) });
    await response.text();
    return response.status;
  };
  const manifest = async () => (await fetch(url + "manifest?machine=m", { headers })).json();
  const items = () => db.prepare("SELECT id FROM items WHERE session='s' ORDER BY id").all().map(r => r.id);
  const base = { machine: "m", id: "s", summary: {}, detail: {}, first: true };
  const a = { ...base, upload_id: "a", batch: 0, base_version: 0, stamp: "old", items: [{ id: "old" }] };
  try {
    expect(await post(a)).toBe(200);
    expect(await post(a)).toBe(200);
    expect.soft(await manifest()).toMatchObject({ versions: { s: 1 } });
    const b = { ...base, upload_id: "b", batch: 0, base_version: 1, stamp: "", items: [{ id: "new1" }] };
    expect(await post(b)).toBe(200);
    expect(await manifest()).toMatchObject({ stamps: { s: "old" }, versions: { s: 1 } });
    expect.soft(await post(a)).toBe(409);
    expect.soft(await post({ ...b, first: false, batch: 1, stamp: "new", items: [{ id: "new2" }] })).toBe(200);
    expect.soft(await post(a)).toBe(409);
    expect.soft(items()).toEqual(["new1", "new2"]);
    for (const invalid of [[{ text: "a" }, { text: "b" }], [{ id: "" }], [{ id: null }], [{ id: {} }]]) {
      expect.soft(await post({ ...base, stamp: "broken", items: invalid })).toBe(400);
    }
    expect.soft(items()).toEqual(["new1", "new2"]);
    expect.soft(await manifest()).toEqual({ stamps: { s: "new" }, counts: {}, versions: { s: 2 } });
    expect.soft(await post({ ...base, first: false, stamp: "stale", items: [{ id: "wrong" }] })).toBe(409);
    expect.soft(items()).toEqual(["new1", "new2"]);
    // Refresh the legacy cache before testing interruption of an incremental upload.
    expect(await post({ ...base, stamp: "legacy", items: [{ id: "new1" }, { id: "new2" }] })).toBe(200);
    expect(await manifest()).toEqual({ stamps: { s: "legacy" }, counts: { s: 2 }, versions: { s: 3 } });
    expect(await post({ ...base, first: false, stamp: "", items: [{ id: "abandoned" }] })).toBe(200);
    // The next manifest must require a full legacy snapshot. Even a late tail
    // of the previous upload cannot be mistaken for the new run's delta.
    expect.soft(await manifest()).toEqual({ stamps: { s: "legacy" }, counts: {}, versions: { s: 3 } });
    expect.soft(await post({ ...base, first: false, stamp: "late", items: [{ id: "tail" }] })).toBe(409);
    expect.soft(items()).toEqual(["new1", "new2"]);
    expect(await post({ ...base, stamp: "final", items: [{ id: "fresh" }, { id: "new1" }, { id: "new2" }] })).toBe(200);
    expect.soft(items()).toEqual(["fresh", "new1", "new2"]);
  } finally {
    db.close();
    await host.close();
  }
});

it.each(["before", "during", "after"])("rejects legacy retries %s versioned publication", async timing => {
  const data = tmp();
  const host = start({ port: 0, host: "127.0.0.1", data, token: "tok" });
  await new Promise(r => host.server.once("listening", r));
  const url = "http://127.0.0.1:" + (host.server.address() as { port: number }).port + "/sync/";
  const headers = { Authorization: "Bearer tok", "Content-Type": "application/json" };
  const db = new DatabaseSync(path.join(data, "hub.db"));
  const post = async (first: boolean, stamp: string, text: string, batch?: number) => {
    const body = {
      machine: "m", id: "chat", summary: { title: stamp }, detail: {}, first, stamp,
      items: [{ id: first ? "one" : "two", text }],
      ...(batch === undefined ? {} : { batch, base_version: 0, upload_id: "next" }),
    };
    const res = await fetch(url + "session?machine=m", { method: "POST", headers, body: JSON.stringify(body) });
    await res.text();
    return res.status;
  };
  const manifest = async () => (await fetch(url + "manifest?machine=m", { headers })).json();
  const texts = () => db.prepare("SELECT body FROM items WHERE session = 'chat' ORDER BY id").all()
    .map(row => JSON.parse(String(row.body)).text);
  try {
    const modern = async () => (await fetch(url + "manifest?machine=m&versioned=1", { headers })).json();
    await manifest();
    expect(await post(true, "", "original")).toBe(200);
    await modern();
    if (timing === "before") expect.soft(await post(true, "", "original")).toBe(409);
    expect(await post(true, "", "new", 0)).toBe(200);
    if (timing === "during") {
      expect.soft(await post(true, "", "original")).toBe(409);
      expect.soft(await post(false, "old", "stale")).toBe(409);
    }
    expect.soft(await post(false, "v1", "correct", 1)).toBe(200);
    if (timing === "after") {
      expect.soft(await post(true, "", "original")).toBe(409);
      expect.soft(await post(false, "old", "stale")).toBe(409);
    }
    expect.soft(await modern()).toEqual({ counts: { chat: 2 }, stamps: { chat: "v1" }, versions: { chat: 1 }, delete_ids: true });
    expect.soft(texts()).toEqual(["new", "correct"]);
    expect.soft(await manifest()).toEqual({ counts: {}, stamps: { chat: "v1" }, versions: { chat: 1 } });
    expect.soft(await post(false, "old", "stale")).toBe(409);
    expect.soft(texts()).toEqual(["new", "correct"]);
    expect(await post(true, "", "replacement")).toBe(200);
    expect(await post(false, "v2", "complete")).toBe(200);
    expect(texts()).toEqual(["replacement", "complete"]);
    expect(await manifest()).toEqual({ counts: { chat: 2 }, stamps: { chat: "v2" }, versions: { chat: 2 } });
  } finally {
    db.close();
    await host.close();
  }
});

it("invalidates legacy digests after a versioned edit with the same item count", async () => {
  const data = tmp();
  const host = start({ port: 0, host: "127.0.0.1", data, token: "tok" });
  await new Promise(r => host.server.once("listening", r));
  const url = "http://127.0.0.1:" + (host.server.address() as { port: number }).port + "/sync/";
  const headers = { Authorization: "Bearer tok", "Content-Type": "application/json" };
  const db = new DatabaseSync(path.join(data, "hub.db"));
  const manifest = async (versioned = false) => (
    await fetch(url + "manifest?machine=m" + (versioned ? "&versioned=1" : ""), { headers })
  ).json();
  const post = async (stamp: string, first: boolean, items: object[], extra = {}) => {
    const body = { machine: "m", id: "chat", summary: {}, detail: {}, first, stamp, items, ...extra };
    const res = await fetch(url + "session?machine=m", { method: "POST", headers, body: JSON.stringify(body) });
    await res.text();
    return res.status;
  };
  const texts = () => db.prepare("SELECT body FROM items WHERE session = 'chat' ORDER BY id").all()
    .map(row => JSON.parse(String(row.body)).text);
  const original = { id: "one", text: "original" };
  const added = { id: "two", text: "added" };
  try {
    await manifest();
    expect(await post("initial", true, [original])).toBe(200);
    expect(await manifest(true)).toMatchObject({ counts: { chat: 1 }, versions: { chat: 1 } });
    const edit = { upload_id: "edit", batch: 0, base_version: 1 };
    db.exec("CREATE TRIGGER fail_edit BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    expect(await post("edited", false, [{ id: "one", text: "edited" }], edit)).toBe(500);
    expect(await manifest()).toEqual({ counts: { chat: 1 }, stamps: { chat: "initial" }, versions: { chat: 1 } });
    expect(texts()).toEqual(["original"]);
    db.exec("DROP TRIGGER fail_edit");
    expect(await post("edited", false, [{ id: "one", text: "edited" }], edit)).toBe(200);
    expect(await manifest(true)).toMatchObject({ counts: { chat: 1 }, versions: { chat: 2 } });
    for (let i = 0; i < 2; ++i) {
      expect.soft(await manifest()).toEqual({ counts: {}, stamps: { chat: "edited" }, versions: { chat: 2 } });
    }
    expect.soft(await post("stale", false, [added])).toBe(409);
    expect.soft(texts()).toEqual(["edited"]);
    expect(await post("restored", true, [original, added])).toBe(200);
    expect(texts()).toEqual(["original", "added"]);
    expect(await manifest()).toEqual({ counts: { chat: 2 }, stamps: { chat: "restored" }, versions: { chat: 3 } });
    expect(await post("delta", false, [{ id: "z", text: "last" }])).toBe(200);
    expect(texts()).toEqual(["original", "added", "last"]);
    // /sync/session-delta applies removed_ids atomically on the final incremental batch.
    const deltaRes = await fetch(url + "session-delta?machine=m", {
      method: "POST", headers,
      body: JSON.stringify({
        machine: "m", id: "chat", summary: {}, detail: {}, first: false, stamp: "pruned",
        upload_id: "del1", batch: 0, base_version: 4, items: [], removed_ids: ["z"],
      }),
    });
    expect(deltaRes.status).toBe(200);
    expect(await deltaRes.json()).toEqual({ items: 2 });
    expect(texts()).toEqual(["original", "added"]);
  } finally {
    db.close();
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
    for (const key of ["card", "card_design", "card_as_is"]) {
      expect(fields).not.toHaveProperty(key);
      expect((await call("send_message", { text: "Report", [key]: {} })).isError).toBe(true);
    }
    expect((await call("request_decision", { ...decision, recommended: 2 })).isError).toBe(true);
    expect((await call("post_widget", { text: "x", widget: { ...widget, widget_code: "<ui-card><script></script></ui-card>" } })).isError).toBe(true);
    expect((await call("post_widget", { text: "x", widget, last_message: "true" })).isError).toBe(true);
    for (const [i, [tool, args]] of ([
      ["request_decision", decision], ["post_widget", { text: "A\n\nB", widget }],
      ["post_widget", { text: "Details", widget: visual }], ["send_message", { text: dense.text }],
    ] as const).entries()) {
      const res = await call(tool, args);
      expect(res.isError, res.content[0].text).toBe(false);
      expect(res._meta).toBeUndefined();
      expect(res.content[0].text).toContain("Sent interim msg_" + (i + 1));
    }
    const edit = { ...dense, message_id: "msg_4", card_design: design };
    const warning = await call("update_message", edit);
    expect(warning.isError).toBe(true);
    expect(warning.content[0].text).toContain("card_as_is");
    expect((await call("update_message", { ...edit, text: "x".repeat(2049), card_as_is: true })).isError).toBe(true);
    expect((await call("update_message", { ...edit, card_as_is: true })).isError).toBe(false);
    for (const key of ["warn", "pro", "con"]) {
      const options = [{ ...design.options[0], [key]: "Unsupported note" }, design.options[1]];
      const result = await call("update_message", {
        message_id: "msg_4", text: "Should not persist", card_design: { ...design, options }, card_as_is: true,
      });
      expect(result.isError, result.content[0].text).toBe(true);
      expect(result.content[0].text).toContain(key);
    }
    const text = "Intro\n- item\n\nSummary\n\nNext";
    const sent = await call("send_message", { text });
    expect(sent.content[0].text).toContain("msg_5, msg_6 (2 bubbles, lists grouped)");
    expect((await call("update_message", { message_id: "msg_6", text: "Edited" })).isError).toBe(false);
    for (const body of [
      "Intro:\n- parent\n\n  - child 1\n  - child 2\n\nClosing",
      "1. Step one\n\n   Detail for step one.\n\n2. Step two\n\nClosing",
    ]) {
      const result = await call("send_message", { text: body });
      expect(result.isError).toBe(false);
      const row = host.hub.board.one("SELECT text FROM user_messages ORDER BY seq DESC LIMIT 1");
      expect(row!.text).toBe(body);
    }
    agent = String(host.hub.board.one("SELECT agent FROM user_messages WHERE id = 'msg_1'")!.agent);
    expect(host.hub.board.agent(agent)!.turn_outcome).toBe("interim_sent");
  } finally {
    await host.close();
  }
  const reopened = start(options);
  try {
    await new Promise(resolve => reopened.server.once("listening", resolve));
    expect(reopened.hub.board.userMessages(agent)).toMatchObject([
      { id: "msg_1", card_design: { layout: "decision", pick_button_id: "opt_2" } },
      { id: "msg_2", text: "A\n\nB", widget },
      { id: "msg_3", widget: visual },
      { id: "msg_4", ...dense, card_design: design },
      { id: "msg_5", text: "Intro\n- item\n\nSummary" },
      { id: "msg_6", text: "Edited" },
      { id: "msg_7" },
      { id: "msg_8" },
    ]);
  } finally {
    await reopened.close();
  }
});
