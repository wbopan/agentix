import { memoryHub } from "./memory-hub";
import { TestEngine } from "./local-engine";
import { attach } from "../src/hub/local";
import { push as deliverPush } from "../src/hub/routes";
// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { startAgent } from "./fixtures";
import { Board } from "../src/board";
import { Hub } from "../src/hub";
import * as sessions from "../src/hub/sessions";
import { ArchivedSessions } from "../src/archive";
import { RESERVED, uniqueName } from "../src/text";

function makeSql() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      if (bindings.length > 100) throw new Error(`too many SQL variables (${bindings.length} > 100)`);
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
  return { db, sql };
}

function makeBoard(configuredRepos: string[] = ["infra"]) {
  const { db, sql } = makeSql();
  new ArchivedSessions(sql);
  const sent: any[] = [];
  const named: any[] = [];
  const pinEvents: number[] = [];
  const online = new Set(["cloud"]);
  let clock = 1_800_000_000_000;
  const alarms: number[] = [];
  const board = new Board(sql, {
    connected: (m) => online.has(m),
    send: (m, msg: any) => online.has(m) && ((msg.type === "names" ? named : sent).push(msg), true),
    defaultMachine: () => "cloud",
    repos: () => configuredRepos,
    alarm: (at) => alarms.push(at),
    onPinsChanged: () => pinEvents.push(clock),
  }, () => (clock += 1000));
  const engines = {
    antigravity: { models: ["gemini-3.8-pro-high"], default: "gemini-3.8-pro-high" },
    "claude-code": { models: ["opus", "haiku"], default: "opus" },
  };
  board.receive("cloud", { type: "hello", home: "~", engines, busy: [] });
  const call = (agent: string, tool: string, args: any = {}) => board.call(board.agent(agent)!, tool, args);
  const end = (agent: string, stop = "end_turn", error?: string) =>
    board.receive("cloud", { type: "turn_end", agent, turn: board.agent(agent)!.turn, stop, error });
  const tick = (ms: number) => { clock += ms; };
  return { db, sql, board, sent, named, pinEvents, online, engines, call, end, alarms, tick, now: () => clock };
}

function makeHub() {
  const hub = memoryHub();
  const sql = hub.board.sql;
  const connectRunner = (
    machine: string,
    onHttp: (req: { method: string; path: string; body: any }) => { status?: number; body: any } | Promise<{ status?: number; body: any }>,
  ) => {
    const engine = new TestEngine(machine, { home: "~", engines: { "claude-code": { models: ["opus"], default: "opus" } } });
    engine.request = async (method, path, _headers, bytes) => {
      let body;
      if (bytes.length) {
        const raw = new TextDecoder().decode(bytes);
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      const reply = await onHttp({ method, path, body });
      return Response.json(reply.body, { status: reply.status ?? 200 });
    };
    attach(hub, engine);
    return engine.frames;
  };
  return { hub, sql, connectRunner };
}

describe("App default pin", () => {
  function setup() {
    const { hub, sql } = makeHub();
    const board: Board = (hub as any).board;
    const add = (id: string, creator?: string) => {
      const name = String(board.adopt("cloud", { session_id: id }).name);
      if (creator) sql.exec("UPDATE agents SET spawned_by = ? WHERE name = ?", creator, name);
      return name;
    };
    const organize = async (id: string, change: object = { pin_default: true }) => {
      const res = await hub.fetch(new Request(`https://hub.test/v1/sessions/${id}/organize`, {
        method: "POST", body: JSON.stringify(change),
      }));
      expect(res.status).toBe(200);
      return res.json();
    };
    const tree = async () => {
      const list: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
      return list.pins.toplevel.map((h: any) => [h.session, ...h.children.map((c: any) => c.session)]);
    };
    return { hub, board, add, organize, tree };
  }

  it("keeps a temporary sidebar row out of top-level operations and respects its real host's fold", async () => {
    const { hub, board, add, organize, tree } = setup();
    add("root");
    await organize("root", { pin: "toplevel" });
    const starting = board.adopt("cloud", {}).name;
    board.setPin(starting, "toplevel");
    board.setPinFolded(starting, true);
    const temp = add("temp");
    await organize("temp", { pin: starting });
    expect((await tree()).flat()).toContain("temp");
    const list = await (await hub.fetch(new Request("https://hub.test/v1/sessions"))).json();
    expect(list.sessions).toContainEqual(expect.objectContaining({ id: "temp", pin: starting, pin_host_notifiable: false }));
    expect(board.notifiable(board.agent(temp))).toBe(false);
    expect(() => board.setPin(board.bySession("root")!.name, temp)).toThrow(/not pinned at top level/);
    const reorder = await hub.fetch(new Request("https://hub.test/v1/pins/reorder", {
      method: "POST", body: JSON.stringify({ host: "toplevel", order: ["temp", "root"] }),
    }));
    expect(reorder.status).toBe(400);
    expect(board.agent(temp)!.pin).toBe(starting);
    board.setPinFolded(starting, false);
    const expanded = await (await hub.fetch(new Request("https://hub.test/v1/sessions"))).json();
    expect(expanded.sessions).toContainEqual(expect.objectContaining({ id: "temp", pin: starting, pin_host_notifiable: true }));
  });

  it("does not use an archived host with a stale pin", async () => {
    const { board, add, organize, tree } = setup();
    const old = add("old");
    await organize("old", { pin: "toplevel" });
    board.sql.exec("UPDATE agents SET archived_at = 1 WHERE name = ?", old);
    const target = add("target", old);
    expect(() => board.setPin(target, old)).toThrow(/not pinned at top level/);
    await organize("target");
    expect(board.agent(target)!.pin).toBe("toplevel");
    expect(await tree()).toEqual([["target"]]);
  });

  it("reopens a stale archived pin through the default Pin action and resolves its creator again", async () => {
    const { hub, board, add, organize, tree } = setup();
    const root = add("root");
    const stale = add("stale");
    const child = add("child", root);
    for (const id of ["root", "stale", "child"]) await organize(id, { pin: "toplevel" });
    board.sql.exec("UPDATE agents SET archived_at = 1 WHERE name IN (?, ?)", stale, child);
    expect(await tree()).toEqual([["root"]]);
    await organize("stale");
    await organize("child");
    expect(board.agent(stale)).toMatchObject({ archived_at: 0, pin: "toplevel" });
    expect(board.agent(child)).toMatchObject({ archived_at: 0, pin: root });
    expect(await tree()).toEqual([["stale"], ["root", "child"]]);
    const list = await (await hub.fetch(new Request("https://hub.test/v1/sessions"))).json();
    expect(list.archived_sessions).toEqual([]);
  });

  it("keeps pins visible when a stored host is a child, unpinned, missing or still starting", async () => {
    const { hub, board, add, organize, tree } = setup();
    const root = add("root");
    const child = add("child");
    const loose = add("loose");
    const starting = board.adopt("cloud", {}).name;
    await organize("root", { pin: "toplevel" });
    await organize("child", { pin: root });
    board.setPin(starting, "toplevel");
    for (const [id, host] of [["nested", child], ["orphan", loose], ["lost", "missing"], ["pending", starting]]) {
      const name = add(id);
      board.sql.exec("UPDATE agents SET pin = ? WHERE name = ?", host, name);
    }
    const response = await hub.fetch(new Request("https://hub.test/v1/sessions"));
    const list = await response.json();
    const pins = Object.fromEntries(list.sessions.map((s: {id: string; pin: string}) => [s.id, s.pin]));
    expect(pins).toMatchObject({ child: root, nested: child, orphan: loose, lost: "missing", pending: starting });
    for (const id of ["nested", "lost", "orphan"]) {
      expect(list.sessions).toContainEqual(expect.objectContaining({ id, pin_host_notifiable: false }));
    }
    const groups = await tree();
    expect(groups.flat().sort()).toEqual(["child", "lost", "nested", "orphan", "pending", "root"]);
    expect(groups.find((group: string[]) => group[0] === "root").slice(1).sort()).toEqual(["child", "nested"]);
    expect(board.bySession("pending")!.pin).toBe(starting);
  });

  it("rejects explicit HTTP and MCP moves under non-root agents without changing the pin", async () => {
    const { hub, board, add, organize } = setup();
    const root = add("root");
    const child = add("child");
    const loose = add("loose");
    const target = add("target");
    await organize("root", { pin: "toplevel" });
    await organize("child", { pin: root });
    for (const host of [child, loose]) {
      const res = await hub.fetch(new Request("https://hub.test/v1/sessions/target/organize", {
        method: "POST", body: JSON.stringify({ pin: host }),
      }));
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("not pinned at top level");
      const result = board.call(board.agent(root)!, "update", { agent: target, pin: host });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("not pinned at top level");
      expect(board.agent(target)!.pin).toBe("none");
    }
  });

  it("uses the creator group without moving existing pins or building a third level", async () => {
    const { board, add, organize, tree } = setup();
    const root = add("root");
    const kid = add("kid", root);
    add("other", root);
    add("grandkid", kid);
    await organize("root", { pin: "toplevel" });
    await organize("root", { pin_folded: true });
    const placed = await organize("kid");
    expect(board.agent(kid)!.pin).toBe(root);
    expect(placed).toEqual({ ok: true, pin: root, pin_order: board.agent(kid)!.pin_order });
    await organize("other");
    await organize("grandkid");
    expect(await tree()).toEqual([["root", "kid", "grandkid", "other"]]);
    expect(board.agent(root)!.pin_folded).toBe(1);
    await organize("grandkid", { pin: "none" });
    expect(await tree()).toEqual([["root", "kid", "other"]]);
    await organize("kid", { pin: "toplevel" });
    await organize("kid"); // a stale Pin button must not undo an explicit move
    expect(await tree()).toEqual([["root", "other"], ["kid"]]);
    await organize("grandkid", { pin: root, pin_order: 7 });
    expect(await tree()).toEqual([["root", "grandkid", "other"], ["kid"]]);
    await organize("root", { pin: "none" });
    expect(await tree()).toEqual([["kid"], ["grandkid"], ["other"]]);
  });

  it("inserts after a child even when its rank ties the next sibling", async () => {
    const { board, add, organize, tree } = setup();
    const root = add("root");
    await organize("root", { pin: "toplevel" });
    for (const id of ["first", "second"]) {
      add(id);
      await organize(id, { pin: root, pin_order: 7 });
    }
    const [, left, right] = (await tree())[0];
    add("grandkid", board.bySession(left)!.name);
    expect(await organize("grandkid")).toEqual({ ok: true, pin: root, pin_order: 1500 });
    expect(await tree()).toEqual([["root", left, "grandkid", right]]);
  });

  it("prepends if there is no visible pinned creator", async () => {
    const { board, add, organize, tree } = setup();
    const root = add("root");
    add("existing");
    await organize("existing", { pin: "toplevel" });
    const hidden = board.adopt("cloud", {}).name;
    board.setPin(hidden, "toplevel");
    add("hidden-parent", hidden);
    await organize("hidden-parent");
    expect((await tree())[0]).toEqual(["hidden-parent"]);
    await organize("hidden-parent", { pin: "none" });
    add("unpinned", root);
    add("missing", "unknown");
    await organize("unpinned");
    await organize("missing");
    add("no-creator");
    await organize("no-creator");
    expect(await tree()).toEqual([["no-creator"], ["missing"], ["unpinned"], ["existing"]]);
  });
});

describe("flat-arch reserved names", () => {
  it("reserves none and toplevel so no agent can collide with pin keywords", () => {
    expect(RESERVED.has("none")).toBe(true);
    expect(RESERVED.has("toplevel")).toBe(true);
    expect(uniqueName("none", () => false)).toBe("none-2");
    expect(uniqueName("toplevel", () => false)).toBe("toplevel-2");
  });
});

describe("flat-arch pin invariants, cascade promotion, reorder & fold-aware notifications", () => {
  it("enforces max 1 layer nesting, cascades children to toplevel tail on host unpin/demote, and syncs notify", () => {
    const t = makeBoard();
    startAgent(t.board, { name: "host-a", text: "hi a", model: "claude-code/opus" });
    t.board.receive("cloud", { type: "session", agent: "host-a", session_id: "S-A" });
    startAgent(t.board, { name: "host-b", text: "hi b", model: "claude-code/opus" });
    t.board.receive("cloud", { type: "session", agent: "host-b", session_id: "S-B" });
    t.call("host-a", "spawn", { id: "c1", name: "C1", channel: "ch", brief_title: "C1", brief: "b", repo: "none", pin: "host-a" });
    t.board.receive("cloud", { type: "session", agent: "c1", session_id: "S-C1" });
    t.call("host-a", "spawn", { id: "c2", name: "C2", channel: "ch", brief_title: "C2", brief: "b", repo: "none", pin: "host-a" });
    t.board.receive("cloud", { type: "session", agent: "c2", session_id: "S-C2" });
    t.call("host-a", "spawn", { id: "bg", name: "BG", channel: "ch", brief_title: "BG", brief: "b", repo: "none" });
    t.board.receive("cloud", { type: "session", agent: "bg", session_id: "S-BG" });

    // Refuses self-pin and 2nd-level pin under child or unpinned agent.
    expect(() => t.board.setPin("host-a", "host-a")).toThrow(/under itself/);
    expect(() => t.board.setPin("bg", "c1")).toThrow(/not pinned at top level/);
    expect(() => t.board.setPin("c1", "bg")).toThrow(/not pinned at top level/);

    // Reorder children under host-a: c2 before c1
    t.board.reorderPins("host-a", ["S-C2", "S-C1"]);
    expect(t.board.agent("c2")!.pin_order).toBe(1000);
    expect(t.board.agent("c1")!.pin_order).toBe(2000);

    // Folding host-a suppresses notify for its children while keeping host-a notifiable.
    const notify = (n: string) => t.board.notifiable(t.board.agent(n)!);
    expect(notify("host-a")).toBe(true);
    expect(notify("c1")).toBe(true);
    expect(notify("bg")).toBe(false);
    t.board.setPinFolded("host-a", true);
    expect(notify("host-a")).toBe(true);
    expect(notify("c1")).toBe(false);
    expect(notify("c2")).toBe(false);
    expect(t.named.at(-1).agents["host-a"].notify).toBe(true);
    expect(t.named.at(-1).agents.c1.notify).toBe(false);
    expect(t.named.at(-1).agents.bg.notify).toBe(false);
    expect(t.board.setPinFolded("c1", true).pin_folded).toBe(0);

    // Unfolding restores child notifications.
    t.board.setPinFolded("host-a", false);
    expect(notify("c1")).toBe(true);
    expect(t.named.at(-1).agents.c1.notify).toBe(true);

    // Unpinning host-a cascades children (in their order: c2 then c1) to toplevel tail after host-b.
    const res = t.board.setPin("host-a", "none");
    expect(res.promoted).toEqual(["c2", "c1"]);
    expect(t.board.agent("host-a")).toMatchObject({ pin: "none", pin_order: 0, pin_folded: 0 });
    expect(t.board.agent("c2")!.pin).toBe("toplevel");
    expect(t.board.agent("c1")!.pin).toBe("toplevel");
    expect(t.board.agent("c2")!.pin_order).toBeGreaterThan(t.board.agent("host-b")!.pin_order);
    expect(t.board.agent("c1")!.pin_order).toBeGreaterThan(t.board.agent("c2")!.pin_order);
    expect(notify("host-a")).toBe(false);
    expect(notify("c1")).toBe(true);

    // Reorder toplevel
    t.board.reorderPins("toplevel", ["S-C1", "S-B", "S-C2"]);
    expect(t.board.pinnedAgents().map((a) => [a.name, a.pin_order])).toEqual([
      ["c1", 1000],
      ["host-b", 2000],
      ["c2", 3000],
    ]);

    // Demoting a host with children under another toplevel also cascades its children to toplevel tail.
    t.board.setPin("c2", "c1");
    const demote = t.board.setPin("c1", "host-b");
    expect(demote.promoted).toEqual(["c2"]);
    expect(t.board.agent("c1")!.pin).toBe("host-b");
    expect(t.board.agent("c2")!.pin).toBe("toplevel");
  });
});

describe("flat-arch stop vs kill, pure channel bounce, and peersOf", () => {
  it("distinguishes pure turn Stop from thorough Kill", () => {
    const t = makeBoard();
    startAgent(t.board, { name: "a", text: "go", model: "claude-code/opus" });
    t.board.receive("cloud", { type: "session", agent: "a", session_id: "S-A" });
    t.call("a", "spawn", { id: "mon", name: "Monitor", channel: "ops", brief_title: "Watch", brief: "watch", repo: "none", pin: "a" });
    t.board.receive("cloud", { type: "session", agent: "mon", session_id: "S-MON" });
    t.call("mon", "subscribe", { channel: "ops", from: "a" });
    const at = new Date(t.now() + 300_000).toISOString();
    t.call("mon", "post", { channel: "ops", title: "Wake", text: "check", to: ["mon"], at });

    // Pure Stop cancels turn ONLY: keeps subscriptions, later wake, and pin.
    const stopRes = t.call("a", "update", { agent: "mon", stop: true });
    expect(stopRes.isError).toBe(false);
    expect(t.sent.at(-1)).toMatchObject({ type: "cancel", agent: "mon" });
    expect(t.call("mon", "subscribe").text).toContain("ops (from a)");
    expect(t.named.at(-1).agents.mon.wake).toBeTypeOf("number");
    expect(t.board.agent("mon")!.pin).toBe("a");

    // Kill cancels turn AND clears subscriptions, scheduled later wakes, and queued inbox, while keeping pin.
    t.sql.exec("INSERT INTO inbox (agent, text, ts) VALUES ('mon', 'queued', ?)", t.now());
    const killRes = t.call("a", "update", { agent: "mon", kill: true });
    expect(killRes.isError).toBe(false);
    expect(killRes.text).toContain("killed");
    expect(t.call("mon", "subscribe").text).toBe("No active subscriptions.");
    expect(t.named.at(-1).agents.mon.wake).toBeUndefined();
    expect(t.sql.exec("SELECT count(*) AS n FROM inbox WHERE agent = 'mon'").toArray()[0].n).toBe(0);
    expect(t.board.agent("mon")!.pin).toBe("a");
    expect(t.board.agent("mon")!.working).toBe(0);
  });

  it("bounces turn errors strictly on direct-to triggering channels and never on subscriptions or self-wakes", () => {
    const t = makeBoard();
    startAgent(t.board, { name: "alice", text: "hi", model: "claude-code/opus" });
    startAgent(t.board, { name: "bob", text: "hi", model: "claude-code/opus" });
    t.call("alice", "spawn", { id: "worker", name: "Worker", channel: "ch-a", brief_title: "Work", brief: "init", repo: "none" });
    t.end("alice");
    t.end("bob");
    t.end("worker");

    // 1) Direct @ in ch-a from bob -> worker fails -> bounces to bob on ch-a ONLY (not alice!).
    t.call("bob", "read", { channel: "ch-a" });
    const before1 = t.sent.length;
    t.call("bob", "post", { channel: "ch-a", title: "Do X", to: ["worker"], text: "please do X" });
    t.end("worker", "error", "boom");
    const after1 = t.sent.slice(before1).filter((m) => m.type === "send");
    expect(after1.some((m) => m.agent === "bob" && m.text.includes("worker's turn failed"))).toBe(true);
    expect(after1.some((m) => m.agent === "alice")).toBe(false);
    t.end("bob");

    // 2) Subscription-only wake -> worker fails -> NO bounce!
    t.call("worker", "subscribe", { channel: "ch-a" });
    const before2 = t.sent.length;
    t.call("alice", "post", { channel: "ch-a", title: "FYI", text: "no direct to" });
    expect(t.board.agent("worker")!.working).toBe(1);
    t.end("worker", "error", "sub boom");
    const after2 = t.sent.slice(before2).filter((m) => m.type === "send" && m.agent !== "worker");
    expect(after2).toEqual([]);

    // 3) Scheduled self-wake -> worker fails -> NO bounce!
    const at = new Date(t.now() + 60_000).toISOString();
    t.call("worker", "post", { channel: "ch-a", title: "Tick", to: ["worker"], text: "self check", at });
    t.tick(60_000);
    const before3 = t.sent.length;
    t.board.due();
    expect(t.board.agent("worker")!.working).toBe(1);
    t.end("worker", "error", "self boom");
    const after3 = t.sent.slice(before3).filter((m) => m.type === "send" && m.agent !== "worker");
    expect(after3).toEqual([]);
  });

  it("expires the creator boost without treating mentions or incoming messages as work", () => {
    const t = makeBoard();
    startAgent(t.board, { name: "lead", text: "go", model: "claude-code/opus" });
    const spawn = (by: string, id: string) =>
      t.call(by, "spawn", { id, name: id, channel: "team", brief_title: id, brief: "go", repo: "none" });
    spawn("lead", "mine");
    spawn("mine", "other");
    t.board.receive("cloud", { type: "step", agent: "mine", role: "assistant", text: "done" });
    t.end("mine");
    const output = t.board.peersOf("lead").find(p => p.name === "mine")!.last_work;
    expect(output).toBeGreaterThan(0);
    expect(t.board.peersOf("lead").map(p => p.name)).toEqual(["mine", "other"]);
    t.tick(601_000);
    t.board.receive("cloud", { type: "step", agent: "mine", role: "user", text: "follow up" });
    t.board.receive("cloud", { type: "step", agent: "other", role: "tool", text: "read", tool: "read" });
    t.end("other");
    const peers = t.board.peersOf("lead");
    expect(peers.map(p => p.name)).toEqual(["other", "mine"]);
    expect(peers[1].last_work).toBe(output);
    expect(t.board.list().find(a => a.name === "mine")?.last_work).toBe(output);
  });

  it("computes peersOf with direct-interaction priority and channel deduplication", () => {
    const t = makeBoard();
    startAgent(t.board, { name: "a", text: "hi", model: "claude-code/opus" });
    t.board.receive("cloud", { type: "session", agent: "a", session_id: "S-A" });
    t.call("a", "spawn", { id: "direct-p", name: "Direct Peer", channel: "ch-1", brief_title: "D", brief: "do", repo: "none" });
    t.board.receive("cloud", { type: "session", agent: "direct-p", session_id: "S-D" });
    t.call("direct-p", "spawn", { id: "same-ch", name: "Same Ch", channel: "ch-1", brief_title: "S", brief: "also in ch-1", repo: "none" });
    t.board.receive("cloud", { type: "session", agent: "same-ch", session_id: "S-S" });
    t.end("a");
    t.end("direct-p");
    t.end("same-ch");

    // same-ch posts newer unaddressed message in ch-1; direct-p had direct interaction with a.
    t.tick(10_000);
    t.call("same-ch", "post", { channel: "ch-1", title: "Note", text: "status update" });

    const peers = t.board.peersOf("S-A");
    expect(peers[0]).toMatchObject({ spawned_by: "a", last_work: null });
    expect(peers[1]).toMatchObject({ spawned_by: "direct-p", last_work: null });
    expect(peers.map((p) => [p.name, p.direct])).toEqual([
      ["direct-p", true],
      ["same-ch", false],
    ]);
  });
});

describe("flat-arch Hub HTTP, SSE pins & push gating", () => {
  it("serves flat pin tree, reorder, kill, peers, push gating and rejects removed legacy routes", async () => {
    const { hub, connectRunner } = makeHub();
    connectRunner("cloud", (req) => {
      if (req.path === "/v1/sessions" || req.path.startsWith("/v1/sessions?")) {
        return {
          status: 200,
          body: {
            boot: "b1",
            seq: 1,
            sessions: [
              { id: "S-HOST", title: "Host", updated: 3000, working: false, unread_at: 3000, read_at: 2000 },
              { id: "S-KID", title: "Kid", updated: 3100, working: true, unread_at: 3100, read_at: 2000 },
            ],
            archived: [],
          },
        };
      }
      if (req.path === "/v1/board") {
        return {
          status: 200,
          body: {
            working: ["S-KID"],
            asking: ["S-KID"],
            poses: { "S-KID": "asking" },
            subagents: {
              "S-HOST": [{ id: "S-SUB", title: "Researcher", working: true, pose: "working", updated: 3200, since: 3150, steps: 4, activity: "grep", parent_conversation: "S-HOST" }],
            },
          },
        };
      }
      if (req.path === "/v1/board/organize") {
        return { status: 200, body: { sessions: {} } };
      }
      if (req.path === "/v1/sessions" && req.method === "POST") {
        return { status: 200, body: { id: "S-MANUAL", title: "New Chat", cwd: "~/workspace", model: "opus", source: "claude" } };
      }
      if (req.path.endsWith("/cancel") && req.method === "POST") {
        return { status: 200, body: { ok: true } };
      }
      return { status: 404, body: { error: "not found" } };
    });

    const board: Board = (hub as any).board;
    const host = board.adopt("cloud", { session_id: "S-HOST", engine: "claude-code", model: "opus" }).name;
    board.setPin(host, "toplevel");
    const spawn = await hub.fetch(new Request(`https://hub.test/api/agents/${host}/call`, {
      method: "POST",
      body: JSON.stringify({ tool: "spawn", args: {
        id: "kid", name: "Kid", channel: "team", brief_title: "Help", brief: "help", repo: "none", pin: host,
      } }),
    }));
    expect(await spawn.json()).toMatchObject({ isError: false });
    board.receive("cloud", { type: "session", agent: "kid", session_id: "S-KID" });
    board.call(board.agent("kid")!, "subscribe", { channel: "team" });

    // Attach SSE feed
    const feedEvents: string[] = [];
    hub.feeds.add({ send: text => feedEvents.push(text), close() {} });

    // 1) GET /v1/sessions (with or without ?v=2) returns flat pinned list (host + kid)
    const v2: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions?v=2"))).json();
    expect(v2.sessions.map((s: any) => [s.id, s.pin, s.has_subs])).toEqual([
      ["home-everything", "toplevel", false],
      ["S-HOST", "toplevel", true],
      ["S-KID", host, true],
    ]);
    expect(v2.pins.toplevel[0].children).toHaveLength(0);
    expect(v2.pins.toplevel[1].children).toHaveLength(1);
    const plain: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions"))).json();
    expect(plain.sessions.map((s: any) => s.id)).toEqual(["home-everything", "S-HOST", "S-KID"]);
    expect(plain.archived).toBeUndefined();
    expect(plain.sections).toBeUndefined();

    // 2) POST /v1/sessions/<host>/organize pin_folded=true suppresses alert push for kid, allows background clear
    await hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST/organize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin_folded: true }),
    }));
    expect(feedEvents.some((e) => e.includes('"type":"pins"'))).toBe(true);
    expect(feedEvents.some((e) => e.includes('"type":"list"'))).toBe(false);
    const suppressed = await (await deliverPush(hub, "cloud", { push_type: "alert", session: "S-KID", title: "Kid", body: "done", badge: 1 })).json();
    expect(suppressed).toMatchObject({ sent: 0, suppressed: true });

    const bgClear = await (await deliverPush(hub, "cloud", { push_type: "background", session: "S-KID", badge: 0 })).json();
    expect(bgClear).not.toHaveProperty("suppressed");

    const agents = async () => (await hub.fetch(new Request("https://hub.test/api/agents"))).json() as Promise<any[]>;
    const before = await agents();
    expect(before.find(a => a.name === host).spawned_by).toBeNull();
    expect(before.find(a => a.name === "kid").spawned_by).toBe(host);
    expect(before.find(a => a.name === "kid").last_work).toBeNull();
    board.receive("cloud", { type: "step", agent: "kid", role: "tool", tool: "read", text: "reading" });
    const work = (await agents()).find(a => a.name === "kid").last_work;
    expect(work).toBeCloseTo(Date.now() / 1000, -1);
    board.receive("cloud", { type: "step", agent: "kid", role: "system", text: "notice" });

    // 3) GET /v1/sessions/S-HOST/peers returns kid (enriched with asking) + live subagent S-SUB
    const peersRes: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST/peers"))).json();
    expect(peersRes.peers.map((p: any) => [p.name, p.state, p.subagent])).toEqual([
      ["kid", "asking", false],
      ["S-SUB", "working", true],
    ]);
    expect(peersRes.peers[0]).toMatchObject({ spawned_by: host, last_work: work });
    expect(peersRes.peers[1]).toMatchObject({ since: 3150, steps: 4, activity: "grep", parent_conversation: "S-HOST" });

    // 4) POST /v1/sessions/S-KID/kill clears subs and keeps pin
    const killRes: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions/S-KID/kill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }))).json();
    expect(killRes).toEqual({ ok: true, cleared: { subs: 1, later: 0, inbox: 0 } });
    expect(board.agent("kid")!.pin).toBe(host);

    // 5) POST /v1/pins/reorder works and broadcasts pins
    feedEvents.length = 0;
    const reorderRes: any = await (await hub.fetch(new Request("https://hub.test/v1/pins/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: "toplevel", order: ["S-HOST"] }),
    }))).json();
    expect(reorderRes.ok).toBe(true);
    expect(feedEvents.some((e) => e.includes('"type":"pins"'))).toBe(true);

    // 6) Removed legacy routes return 404
    const swarmRes = await hub.fetch(new Request("https://hub.test/v1/swarms/S-HOST"));
    expect(swarmRes.status).toBe(404);
    const secRes = await hub.fetch(new Request("https://hub.test/v1/sections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sections: ["Work"] }),
    }));
    expect(secRes.status).toBe(404);
    const previewRes = await hub.fetch(new Request("https://hub.test/api/admin/flat-arch-preview", {
      headers: { Authorization: "Bearer hub-secret" },
    }));
    expect(previewRes.status).toBe(404);
  });

  it("dedupes concurrent /v1/board calls and falls back to last valid snapshot on /peers timeout (app-bugs#449)", async () => {
    const { hub, connectRunner } = makeHub();
    let boardCalls = 0;
    let releaseSlow: (() => void) | null = null;
    let slowMode = false;
    let subTitle = "Inventory 1";
    connectRunner("cloud", async (req) => {
      if (req.path === "/v1/board") {
        boardCalls += 1;
        if (slowMode) {
          await new Promise<void>((resolve) => { releaseSlow = resolve; });
        }
        return {
          status: 200,
          body: {
            working: ["S-HOST"],
            asking: [],
            poses: { "S-HOST": "working" },
            subagents: {
              "S-HOST": [{
                id: "S-SUB-1",
                title: subTitle,
                working: true,
                pose: "working",
                updated: 4000,
                since: 3900,
                steps: 3,
                activity: "grep",
                parent_conversation: "S-HOST",
              }],
            },
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });
    const board: Board = hub.board;
    const pinned = board.adopt("cloud", { session_id: "S-HOST", engine: "claude-code", model: "opus" });
    board.setPin(pinned.name, "toplevel");

    // 1) Concurrent /peers calls while /v1/board is slow share ONE in-flight /v1/board RPC.
    slowMode = true;
    const p1 = hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST/peers"));
    const p2 = hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST/peers"));
    await new Promise((r) => setTimeout(r, 20));
    expect(boardCalls).toBe(1);
    releaseSlow!();
    releaseSlow = null;
    const [r1, r2]: any[] = await Promise.all([p1.then((r) => r.json()), p2.then((r) => r.json())]);
    expect(r1.peers.map((p: any) => [p.name, p.display_name, p.subagent])).toEqual([["S-SUB-1", "Inventory 1", true]]);
    expect(r2.peers.map((p: any) => [p.name, p.display_name, p.subagent])).toEqual([["S-SUB-1", "Inventory 1", true]]);

    // 2) Expire fresh TTL so next call hits /v1/board again, but keep it within stale fallback window.
    (hub as any).boardLiveAt = Date.now() - 5_000;
    const entry = (hub as any).boardLiveCache.get("cloud");
    entry.at = Date.now() - 5_000;
    subTitle = "Inventory 2";
    slowMode = true;

    // Call liveBoard with a short 25ms wait: must fall back to last valid snapshot (Inventory 1) instead of [].
    const staleAnswers: any[] = await sessions.liveBoard(hub, 25);
    expect(boardCalls).toBe(2);
    expect(staleAnswers).toHaveLength(1);
    expect(staleAnswers[0][1].subagents["S-HOST"][0].title).toBe("Inventory 1");

    // 3) Once the in-flight /v1/board finally resolves in the background, cache is refreshed to Inventory 2.
    releaseSlow!();
    releaseSlow = null;
    await new Promise((r) => setTimeout(r, 20));
    const freshRes: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST/peers"))).json();
    expect(boardCalls).toBe(2); // served from newly populated fresh cache
    expect(freshRes.peers.map((p: any) => [p.name, p.display_name, p.subagent])).toEqual([["S-SUB-1", "Inventory 2", true]]);
  });

  it("POST /v1/sessions/:id/kill supports atomic unpin and never blocks on slow runner /cancel", async () => {
    const { hub, connectRunner } = makeHub();
    const feedEvents: string[] = [];
    hub.feeds.add({ send: text => feedEvents.push(text), close() {} });
    let cancelReceived = 0;
    let releaseCancel: (() => void) | null = null;
    connectRunner("cloud", async (req) => {
      if (req.path.endsWith("/cancel")) {
        cancelReceived += 1;
        await new Promise<void>((r) => { releaseCancel = r; });
        return { status: 200, body: { ok: true } };
      }
      return { status: 404, body: { error: "not found" } };
    });
    const board: Board = hub.board;
    const host = board.adopt("cloud", { session_id: "S-ARCH-HOST", engine: "claude-code", model: "opus" }).name;
    board.setPin(host, "toplevel");
    const kid = board.adopt("cloud", { session_id: "S-ARCH-KID", engine: "claude-code", model: "opus" }).name;
    board.setPin(kid, host);
    board.post(kid, "ops", "hi", "hi", []);
    board.call(board.agent(host)!, "subscribe", { channel: "ops" });

    feedEvents.length = 0;
    const t0 = Date.now();
    const killRes: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions/S-ARCH-HOST/kill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unpin: true }),
    }))).json();
    const elapsed = Date.now() - t0;

    // Must return immediately without waiting for the hanging runner /cancel, atomically kill + unpin + promote child.
    expect(elapsed).toBeLessThan(500);
    expect(killRes).toEqual({ ok: true, cleared: { subs: 1, later: 0, inbox: 0 }, unpinned: true });
    expect(board.agent(host)!.pin).toBe("none");
    expect(board.agent(kid)!.pin).toBe("toplevel");
    expect(feedEvents.some((e) => e.includes('"type":"pins"'))).toBe(true);

    // Runner still received the background /cancel asynchronously.
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelReceived).toBe(1);
    (releaseCancel as (() => void) | null)?.();
  });

  it("enriches GET /v1/sessions/:id/peers with live unread_at/read_at for unpinned peers and clears on POST /read", async () => {
    const { hub, connectRunner } = makeHub();
    let unreadPair: [number, number] = [4000, 3000];
    let holdBoard = false;
    let releaseBoard: (() => void) | null = null;
    connectRunner("cloud", async (req) => {
      if (req.path === "/v1/board") {
        const snapshot = [...unreadPair] as [number, number];
        if (holdBoard) {
          await new Promise<void>((r) => { releaseBoard = r; });
        }
        return {
          status: 200,
          body: {
            working: [],
            asking: [],
            poses: {},
            unread: { "S-UNPINNED": snapshot },
            subagents: {},
          },
        };
      }
      if (req.method === "POST" && req.path === "/v1/sessions/S-UNPINNED/read") {
        unreadPair = [4000, 4050];
        return { status: 200, body: { ok: true, session_id: "S-UNPINNED", read_at: 4050 } };
      }
      return { status: 404, body: { error: "not found" } };
    });
    const board: Board = hub.board;
    const host = board.adopt("cloud", { session_id: "S-HOST-U", engine: "claude-code", model: "opus" }).name;
    board.setPin(host, "toplevel");
    const worker = board.adopt("cloud", { session_id: "S-UNPINNED", engine: "claude-code", model: "opus" }).name;
    // Unpinned peer (`pin == "none"`) that interacted with host.
    board.post(host, "work", "delegate", "please check", [worker]);

    const beforeRes: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST-U/peers"))).json();
    const beforePeer = beforeRes.peers.find((p: any) => p.session === "S-UNPINNED");
    expect(beforePeer).toMatchObject({ name: worker, unread_at: 4000, read_at: 3000 });

    // Start a slow in-flight /v1/board BEFORE POST /read, then resolve it AFTER POST /read:
    // its stale pre-read snapshot must not overwrite boardLiveCache (boardLiveGen guard).
    (hub as any).boardLiveAt = 0;
    holdBoard = true;
    const stalePeersReq = hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST-U/peers"));
    await new Promise((r) => setTimeout(r, 10));

    // POST /read invalidates boardLiveCache & bumps boardLiveGen.
    const readRes = await hub.fetch(new Request("https://hub.test/v1/sessions/S-UNPINNED/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }));
    expect(readRes.status).toBe(200);

    // Release the stale in-flight /v1/board; subsequent /peers must still fetch fresh read state.
    holdBoard = false;
    (releaseBoard as (() => void) | null)?.();
    await stalePeersReq;

    const afterRes: any = await (await hub.fetch(new Request("https://hub.test/v1/sessions/S-HOST-U/peers"))).json();
    const afterPeer = afterRes.peers.find((p: any) => p.session === "S-UNPINNED");
    expect(afterPeer).toMatchObject({ name: worker, unread_at: 4000, read_at: 4050 });
  });
});

it.each(["before", "after", "manual", "unpinned", "quiet", "before-mixed", "after-mixed", "reopen"])("gates self-archive push delivery (%s)", async mode => {
  const { hub, connectRunner } = makeHub();
  const inbound = connectRunner("cloud", () => ({ body: {} }));
  const board: Board = hub.board;
  const sid = "S-DELIVERY";
  const name = board.adopt("cloud", { session_id: sid }).name;
  if (mode !== "unpinned") board.setPin(name, "toplevel");
  const call = (tool: string, args: object) => {
    const response = board.call(board.agent(name)!, tool, args);
    expect(response.isError, response.text).toBe(false);
    return response.text;
  };
  if (mode === "quiet") {
    board.receive("cloud", { type: "own_turn", session_id: sid });
    call("send_message", { text: "Previous turn", last_message: true });
    board.receive("cloud", { type: "own_end", session_id: sid, stop: "end_turn" });
  }
  board.receive("cloud", { type: "own_turn", session_id: sid });
  const before = mode.startsWith("before");
  const mixed = mode.endsWith("-mixed");
  if (before) call("update", { archived: true });
  const receipt = call("send_message", { text: "Finished", notify: mode !== "quiet", last_message: !mixed });
  const id = receipt.match(/msg_\d+/)![0];
  if (mixed) call("send_message", { text: "Quiet follow-up\n\nSecond bubble", notify: false, last_message: true });
  if (mode === "manual") board.archive(board.agent(name)!, false);
  else if (!before) call("update", { archived: true });
  board.receive("cloud", { type: "own_end", session_id: sid, stop: "end_turn" });
  const late = call("send_message", { text: "After the turn" }).match(/msg_\d+/)![0];
  if (mode === "reopen") {
    board.reopen(board.agent(name)!);
    expect(board.archiveReplies.has(sid)).toBe(false);
  }
  const allowed = before || mode === "after" || mixed;
  const entry = inbound.filter(m => m.type === "names").at(-1)!.agents[name];
  expect(entry.notify).toBe(false);
  expect(entry.archive_reply).toBe(allowed || mode === "reopen" ? id : undefined);
  const push = async (message_id: string) => {
    const res = await deliverPush(hub, "cloud", {
      push_type: "alert", session: sid, message_id, payload: { aps: {} }, badge: 0,
    });
    expect(res.status).toBe(200);
    return await res.json() as { suppressed?: boolean };
  };
  expect((await push(late)).suppressed).toBe(true);
  expect(Boolean((await push(id)).suppressed)).toBe(!allowed);
  expect((await push(id)).suppressed).toBe(true);
  expect(board.agent(name)!.pin).toBe("none");
});
