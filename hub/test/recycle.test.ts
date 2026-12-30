import { startAgent } from "./fixtures";
// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  Board,
  ManualRecycleError,
  RECYCLE_CTX_MIN,
  RECYCLE_IDLE_MS,
  RETIRED_PER_AGENT_MAX,
  parseManualRecycleCommand,
} from "../src/board";
import { stripHiddenBlocks, wrapHandoff } from "../src/messages";
import { tools } from "../src/prompts";

function setup(opts: { messaging?: number; recycleCap?: number } = {}) {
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
  const sent: any[] = [];
  const namesMsgs: any[] = [];
  const alarms: number[] = [];
  let clock = 1_800_000_000_000;
  const board = new Board(sql, {
    connected: () => true,
    send: (_m, message: any) => {
      if (message.type === "names") namesMsgs.push(message);
      else sent.push(message);
      return true;
    },
    repos: () => ["infra"],
    alarm: (at) => alarms.push(at),
  }, () => (clock += 1000));
  const engines = {
    antigravity: { models: ["gemini-4-neon-high"], default: "gemini-4-neon-high" },
    "claude-code": { models: ["opus"], default: "opus" },
    codex: { models: ["gpt-6.3-astra@high"], default: "gpt-6.3-astra@high" },
  };
  const recycleCap = opts.recycleCap ?? 2;
  board.receive("mac", {
    type: "hello",
    home: "~",
    engines,
    busy: [],
    held: [],
    messaging: opts.messaging ?? 2,
    ...(recycleCap ? { recycle: recycleCap } : {}),
  });
  const end = (
    agent: string,
    extra: { stop?: string; error?: string; undelivered?: boolean; context_used?: number } = {},
  ) => {
    const a = board.agent(agent);
    const stop = extra.stop ?? "end_turn";
    if (a && stop === "end_turn" && (a.turn_outcome === "pending" || a.turn_outcome === "interim_sent")) {
      board.call(a, "no_reply_needed", { reason: "nothing_to_add" });
    }
    board.receive("mac", {
      type: "turn_end",
      agent,
      turn: board.agent(agent)!.turn,
      stop,
      error: extra.error,
      undelivered: extra.undelivered ?? false,
      ...(extra.context_used !== undefined ? { context_used: extra.context_used } : {}),
    });
  };
  const call = (agent: string, tool: string, args: any = {}) => board.call(board.agent(agent)!, tool, args);
  const tick = (ms: number) => { clock += ms; };
  return { board, db, sql, sent, namesMsgs, alarms, end, call, tick, now: () => clock, engines };
}

function seedAgent(
  t: ReturnType<typeof setup>,
  name: string,
  model: string,
  sid: string,
  contextUsed: number,
  held = false,
) {
  startAgent(t.board, { name, text: `Initial assignment for ${name}: own the release pipeline.`, model });
  t.board.receive("mac", { type: "session", agent: name, session_id: sid });
  t.board.receive("mac", { type: "step", agent: name, role: "assistant", text: "Acknowledged, watching pipeline." });
  t.end(name);
  t.board.receive("mac", { type: "session_context", session_id: sid, context_used: contextUsed });
  if (held) t.board.receive("mac", { type: "session_held", session_id: sid, held: true });
}

describe("idle cold-session recycle", () => {
  it("P0-1: advertises recycle capability in names and gates recycle on machine recycle cap", () => {
    const tNew = setup({ recycleCap: 1 });
    expect(tNew.namesMsgs.at(-1).caps).toEqual({ recycle: 1 });

    // Old runner without recycle: 1 cap must NOT receive recycle_from even if idle >= 60m and ctx >= 180k.
    const tOld = setup({ recycleCap: 0 });
    seedAgent(tOld, "lead", "antigravity/gemini-4-neon-high", "s-old-1", 180_000);
    seedAgent(tOld, "peer", "codex/gpt-6.3-astra@high", "s-peer-1", 10_000);
    tOld.call("peer", "post", { channel: "peer", title: "Init", text: "init" });
    tOld.tick(RECYCLE_IDLE_MS + 60_000);
    const before = tOld.sent.length;
    tOld.call("peer", "post", { channel: "peer", title: "Ping", text: "hello", to: ["lead"] });
    const send = tOld.sent.slice(before).find((m) => m.type === "send" && m.agent === "lead");
    expect(send.session_id).toBe("s-old-1");
    expect(send.recycle_from).toBeUndefined();
  });

  it("recycles Antigravity/Codex via guarded recycle_from handshake, retiring only when new session confirms", () => {
    const t = setup();
    seedAgent(t, "lead", "antigravity/gemini-4-neon-high", "s-lead-1", 185_000);
    seedAgent(t, "peer", "codex/gpt-6.3-astra@high", "s-peer-1", 40_000);

    // Spawn a child peer and arm a subscription + future wake so boardSnapshot has real state to carry.
    t.call("lead", "spawn", {
      id: "worker-a", name: "Worker A", brief_title: "Fix metrics", channel: "ops", brief: "Fix metrics", repo: "infra", pin: "lead",
    });
    t.board.receive("mac", { type: "session", agent: "worker-a", session_id: "s-wa" });
    t.call("lead", "subscribe", { channel: "ops" });
    const futureAt = new Date(t.now() + 4 * 3600_000).toISOString();
    t.call("lead", "post", { channel: "ops", title: "Evening check", text: "Check pipeline", to: ["lead"], at: futureAt });

    // Add enough intermediate turns so earlier steps are omitted and Original assignment anchor triggers (>40k chars).
    for (let i = 0; i < 16; i++) {
      t.board.step("lead", "user", null, `Turn ${i}: ${"x".repeat(2000)}`, null);
      t.board.step("lead", "assistant", null, `Reply ${i}: ${"y".repeat(2000)}`, null);
    }

    // The test clock advances on every read, including setup and tool closures.
    // Measure the 59m idle interval from the actual turn end.
    const lastIdle = t.board.agent("lead")!.last_idle_at;
    t.tick(lastIdle + RECYCLE_IDLE_MS - 60_000 - t.now());
    expect(t.now() - lastIdle).toBe(59 * 60_000);
    const beforeWarm = t.sent.length;
    t.call("peer", "post", { channel: "ops", title: "Warm ping", text: "Quick update", to: ["lead"] });
    const warmSend = t.sent.slice(beforeWarm).find((m) => m.type === "send" && m.agent === "lead");
    expect(warmSend.session_id).toBe("s-lead-1");
    expect(warmSend.recycle_from).toBeUndefined();
    t.end("lead");
    t.board.receive("mac", { type: "session_context", session_id: "s-lead-1", context_used: 195_000 });

    // Idle 61m (>= 60m) with 195k context: sends guarded recycle_from WITHOUT premature cancel or retirement.
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const beforeCold = t.sent.length;
    t.call("peer", "post", { channel: "ops", title: "Cold ping", text: "Deploy finished on build 42", to: ["lead"] });
    const delta = t.sent.slice(beforeCold).filter((m) => m.agent === "lead");
    expect(delta.some((m) => m.type === "cancel")).toBe(false); // P1-3: never sends destructive cancel!
    const coldSend = delta.find((m) => m.type === "send")!;
    expect(coldSend.session_id).toBeNull();
    expect(coldSend.recycle_from).toBe("s-lead-1");
    expect(coldSend.fallback_text).toContain("Deploy finished on build 42");
    expect(coldSend.fallback_text).not.toContain("Recycled idle conversation");
    expect(coldSend.text).toContain("Recycled idle conversation s-lead-1");
    expect(coldSend.text).toContain("do not greet, announce the handover, or repost earlier messages");
    expect(coldSend.text).toContain("## Active subscriptions (still armed)");
    expect(coldSend.text).toContain("## Armed scheduled wakes (still pending)");
    expect(coldSend.text).toContain("## Active & pinned peers");
    expect(coldSend.text).toContain("@worker-a");
    expect(coldSend.text).toContain("## Original assignment (step 1)");
    expect(coldSend.text).toContain("Initial assignment for lead: own the release pipeline.");
    expect(coldSend.text).toContain("Deploy finished on build 42");
    expect(coldSend.text).not.toContain("profile.md");

    // Before runner confirms new session, old session is NOT retired yet (race-safe!).
    expect(t.board.agent("lead")!.session_id).toBe("s-lead-1");
    expect(t.sql.exec("SELECT * FROM retired WHERE session = 's-lead-1'").toArray()).toHaveLength(0);

    // Runner confirms new session with recycled_from -> retires old session, writes recycle system step, resets ctx.
    t.board.receive("mac", { type: "session", agent: "lead", session_id: "s-lead-2", recycled_from: "s-lead-1" });
    expect(t.board.agent("lead")!.session_id).toBe("s-lead-2");
    expect(t.board.agent("lead")!.context_used).toBe(0);
    expect(t.board.agent("lead")!.recycle_pending).toBe("");
    expect(t.sql.exec("SELECT * FROM retired WHERE session = 's-lead-1'").toArray()).toHaveLength(1);
    expect(t.sql.exec("SELECT key FROM steps WHERE agent = 'lead' AND key LIKE 'recycle:%'").toArray()).toHaveLength(1);

    // User step stores ONLY clean wake text (no handoff bloat).
    const lastUserStep = t.sql.exec("SELECT text FROM steps WHERE agent = 'lead' AND role = 'user' ORDER BY step DESC LIMIT 1").toArray()[0];
    expect(lastUserStep.text).toContain("Deploy finished on build 42");
    expect(lastUserStep.text).not.toContain("Recycled idle conversation");
  });

  it("P1-2: detects loaded role skill (orchestrate/monitor/worker) and injects reload requirement in handoff", () => {
    const t = setup();
    seedAgent(t, "coord", "antigravity/gemini-4-neon-high", "s-coord-1", 190_000);
    seedAgent(t, "peer", "codex/gpt-6.3-astra@high", "s-peer-1", 10_000);
    // Simulate Claude/Antigravity loading the orchestrate skill earlier in the session.
    t.board.step("coord", "tool", "read_file", "read /home/user/.gemini/config/plugins/agentix/skills/orchestrate/SKILL.md", null);
    for (let i = 0; i < 10; i++) {
      t.board.step("coord", "user", null, `Turn ${i}: ${"a".repeat(1600)}`, null);
      t.board.step("coord", "assistant", null, `Reply ${i}: ${"b".repeat(1600)}`, null);
    }
    t.call("peer", "post", { channel: "peer", title: "Init", text: "init" });
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const before = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Status", text: "Worker finished", to: ["coord"] });
    const send = t.sent.slice(before).find((m) => m.type === "send" && m.agent === "coord");
    expect(send.text).toContain("Role requirement: load the `orchestrate` skill before taking any other action");
    expect(send.text).toContain("board-only orchestrator");

    // Also works for Claude Code Skill tool call (`monitor`).
    seedAgent(t, "mon", "claude-code/opus", "s-mon-1", 190_000);
    t.board.step("mon", "tool", "Skill", "agentix:monitor", null);
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const beforeMon = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Ping", text: "check", to: ["mon"] });
    const monSend = t.sent.slice(beforeMon).find((m) => m.type === "send" && m.agent === "mon");
    expect(monSend.text).toContain("Role requirement: load the `monitor` skill before taking any other action");

    // P1-A: a worker that edits/reads repo `apps/swarm/skills/orchestrate/SKILL.md` MUST stay `worker` (never misclassified as orchestrator).
    seedAgent(t, "wk", "antigravity/gemini-4-neon-high", "s-wk-1", 190_000);
    t.board.step("wk", "tool", "Skill", "agentix:worker", null);
    t.board.step("wk", "tool", "edit_file", "apps/swarm/skills/orchestrate/SKILL.md", null);
    t.board.step("wk", "tool", "read_file", "/home/user/worktrees/wk/infra/apps/swarm/skills/orchestrate/SKILL.md", null);
    t.board.step("wk", "tool", "run_command", "git diff apps/swarm/skills/orchestrate/SKILL.md", null);
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const beforeWk = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Review", text: "Check PR", to: ["wk"] });
    const wkSend = t.sent.slice(beforeWk).find((m) => m.type === "send" && m.agent === "wk");
    expect(wkSend.text).toContain("Role requirement: load the `worker` skill before taking any other action");
    expect(wkSend.text).not.toContain("board-only orchestrator");

    // P1-B: long-lived agent with 450+ steps after loading role skill STILL detects role skill (no LIMIT 400 cutoff).
    seedAgent(t, "longlived", "antigravity/gemini-4-neon-high", "s-ll-1", 200_000);
    t.board.step("longlived", "tool", "Skill", "agentix:worker", null);
    for (let i = 0; i < 460; i++) {
      t.board.step("longlived", "tool", "run_command", `step ${i}`, null);
    }
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const beforeLL = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Next", text: "Continue", to: ["longlived"] });
    const llSend = t.sent.slice(beforeLL).find((m) => m.type === "send" && m.agent === "longlived");
    expect(llSend.text).toContain("Role requirement: load the `worker` skill before taking any other action");
  });

  it("P1-3: keeps old session intact when runner aborts recycle (undelivered recycle_busy) and delivers normally after own_turn", () => {
    const t = setup();
    seedAgent(t, "lead", "antigravity/gemini-4-neon-high", "s-lead-1", 180_000);
    seedAgent(t, "peer", "codex/gpt-6.3-astra@high", "s-peer-1", 10_000);
    t.call("peer", "post", { channel: "peer", title: "Init", text: "init" });

    t.tick(RECYCLE_IDLE_MS + 60_000);
    t.call("peer", "post", { channel: "peer", title: "Alert", text: "Disk 90%", to: ["lead"] });
    expect(t.board.agent("lead")!.session_id).toBe("s-lead-1");

    // Runner saw a concurrent user own_turn on s-lead-1 -> returns undelivered recycle_busy.
    t.end("lead", { stop: "error", error: "recycle_busy", undelivered: true });
    expect(t.board.agent("lead")!.session_id).toBe("s-lead-1");
    expect(t.board.agent("lead")!.recycle_pending).toBe("");
    expect(t.sql.exec("SELECT * FROM retired WHERE session = 's-lead-1'").toArray()).toHaveLength(0);

    // User's own_turn completes on s-lead-1 -> last_idle_at resets to now, and queued Alert delivers cleanly to s-lead-1!
    t.board.receive("mac", { type: "own_turn", session_id: "s-lead-1" });
    t.call("lead", "send_message", { text: "done", last_message: true });
    const beforeOwnEnd = t.sent.length;
    t.board.receive("mac", { type: "own_end", session_id: "s-lead-1", stop: "end_turn" });
    const followSend = t.sent.slice(beforeOwnEnd).find((m) => m.type === "send" && m.agent === "lead");
    expect(followSend.session_id).toBe("s-lead-1");
    expect(followSend.recycle_from).toBeUndefined();
    expect(followSend.text).toContain("Disk 90%");
  });

  it.each([false, true])("uses unified 60m / 180k threshold for Claude Code on scheduled self-wake (private=%s)", (privateWake) => {
    expect(RECYCLE_IDLE_MS).toBe(60 * 60_000);
    const t = setup();
    seedAgent(t, "watch", "claude-code/opus", "s-watch-1", RECYCLE_CTX_MIN);
    t.call("watch", "post", { channel: "watch", title: "Init", text: "Channel created" });

    // Schedule first wake at 50m (< 60m): stays in warm session, NO recycle.
    const t50 = t.now() + 50 * 60_000;
    t.call("watch", "post", { channel: "watch", title: "Check 1", text: "Check queue", to: ["watch"], private: privateWake, at: new Date(t50).toISOString() });
    t.tick(50 * 60_000 + 5000);
    const before50 = t.sent.length;
    t.board.due();
    const send50 = t.sent.slice(before50).find((m) => m.type === "send" && m.agent === "watch");
    expect(send50.session_id).toBe("s-watch-1");
    t.end("watch");
    t.board.receive("mac", { type: "session_context", session_id: "s-watch-1", context_used: RECYCLE_CTX_MIN });

    // Schedule next wake at 61m (>= 60m): unified threshold reached, MUST recycle.
    const t61 = t.now() + RECYCLE_IDLE_MS + 60_000;
    t.call("watch", "post", { channel: "watch", title: "Overnight check", text: "Check queue after night", to: ["watch"], private: privateWake, at: new Date(t61).toISOString() });
    t.tick(RECYCLE_IDLE_MS + 65_000);
    const before61 = t.sent.length;
    t.board.due();
    const send61 = t.sent.slice(before61).find((m) => m.type === "send" && m.agent === "watch");
    expect(send61.session_id).toBeNull();
    expect(send61.recycle_from).toBe("s-watch-1");
    expect(send61.text).toContain("Recycled idle conversation s-watch-1");
    expect(send61.text).toContain("Check queue after night");
  });

  it("recycles on subscription overhear when idle >=60m and context >=180k, but skips below 180k", () => {
    const t = setup();
    seedAgent(t, "small", "antigravity/gemini-4-neon-high", "s-small-1", RECYCLE_CTX_MIN - 1);
    seedAgent(t, "big", "antigravity/gemini-4-neon-high", "s-big-1", RECYCLE_CTX_MIN);
    seedAgent(t, "speaker", "codex/gpt-6.3-astra@high", "s-spk-1", 10_000);

    t.call("speaker", "post", { channel: "speaker", title: "Open", text: "Feed open" });
    t.call("small", "subscribe", { channel: "speaker" });
    t.call("big", "subscribe", { channel: "speaker" });

    t.tick(RECYCLE_IDLE_MS + 60_000);
    const before = t.sent.length;
    t.call("speaker", "post", { channel: "speaker", title: "Event", text: "New release cut" });
    const sends = t.sent.slice(before).filter((m) => m.type === "send");
    const smallSend = sends.find((m) => m.agent === "small");
    const bigSend = sends.find((m) => m.agent === "big");
    expect(smallSend.session_id).toBe("s-small-1");
    expect(bigSend.session_id).toBeNull();
    expect(bigSend.recycle_from).toBe("s-big-1");
  });

  it("recycles direct say() and cited posts using the unified 60m / 180k threshold, never on slash commands", () => {
    const t = setup();
    seedAgent(t, "main", "antigravity/gemini-4-neon-high", "s-main-1", 170_000);
    seedAgent(t, "router", "antigravity/gemini-4-neon-high", "s-router-1", 20_000);

    // 90m idle + 170k ctx (below unified 180k gate) -> stays on s-main-1.
    t.tick(90 * 60_000);
    let before = t.sent.length;
    t.board.say("main", "Below 180k check");
    let saySend = t.sent.slice(before).find((m) => m.type === "send" && m.agent === "main");
    expect(saySend.session_id).toBe("s-main-1");
    expect(saySend.recycle_from).toBeUndefined();
    t.end("main");
    t.board.receive("mac", { type: "session_context", session_id: "s-main-1", context_used: 320_000 });

    // Even at 320k ctx, 55m idle (< 60m) must NOT recycle direct say().
    t.tick(RECYCLE_IDLE_MS - 5 * 60_000);
    before = t.sent.length;
    t.board.say("main", "Still under 60m");
    saySend = t.sent.slice(before).find((m) => m.type === "send" && m.agent === "main");
    expect(saySend.session_id).toBe("s-main-1");
    expect(saySend.recycle_from).toBeUndefined();
    t.end("main");
    t.board.receive("mac", { type: "session_context", session_id: "s-main-1", context_used: 320_000 });

    // Slash commands NEVER recycle even after 3h idle + 320k ctx.
    t.tick(3 * 3600_000);
    before = t.sent.length;
    t.board.say("main", "/compact");
    saySend = t.sent.slice(before).find((m) => m.type === "send" && m.agent === "main");
    expect(saySend.session_id).toBe("s-main-1");
    expect(saySend.recycle_from).toBeUndefined();
    t.end("main");
    t.board.receive("mac", { type: "session_context", session_id: "s-main-1", context_used: 320_000 });

    // >= 60m idle + >= 180k ctx -> direct say() recycles with leading <agentix-handoff> wrapper and clean fallback.
    t.tick(RECYCLE_IDLE_MS + 60_000);
    before = t.sent.length;
    t.board.say("main", "Hey, what is the status?");
    saySend = t.sent.slice(before).find((m) => m.type === "send" && m.agent === "main");
    expect(saySend.session_id).toBeNull();
    expect(saySend.recycle_from).toBe("s-main-1");
    expect(saySend.by).toBeNull();
    expect(saySend.text).toMatch(/^<agentix-handoff>\n/);
    expect(stripHiddenBlocks(saySend.text)).toBe("Hey, what is the status?");
    expect(saySend.fallback_text).toBe("Hey, what is the status?");
    t.board.receive("mac", { type: "session", agent: "main", session_id: "s-main-2", recycled_from: "s-main-1" });
    t.end("main");
    t.board.receive("mac", { type: "session_context", session_id: "s-main-2", context_used: RECYCLE_CTX_MIN });

    // >= 60m idle + >= 180k ctx -> cited post (context_message_ids) also recycles cleanly as user message.
    t.board.say("router", "Please summarize the report.");
    t.end("router");
    const routerHead = t.board.head("router");
    t.tick(RECYCLE_IDLE_MS + 60_000);
    before = t.sent.length;
    const citedPost = t.call("router", "post", {
      channel: "main", title: "Summarize report", text: "Handle directly", to: ["main"], context_message_ids: [`router#${routerHead}`],
    });
    expect(citedPost.isError).toBe(false);
    const fwdSend = t.sent.slice(before).find((m) => m.type === "send" && m.agent === "main");
    expect(fwdSend.session_id).toBeNull();
    expect(fwdSend.recycle_from).toBe("s-main-2");
    expect(fwdSend.text).toContain("Please summarize the report.");
    expect(fwdSend.fallback_text).toContain("[Message from");
  });

  it("plans, guards against concurrent pump(), and commits App user-message cold recycles", () => {
    const t = setup();
    seedAgent(t, "chat", "claude-code/opus", "s-chat-1", 180_000);
    seedAgent(t, "peer", "antigravity/gemini-4-neon-high", "s-peer-1", 20_000);

    // Below 60m idle -> null.
    t.tick(RECYCLE_IDLE_MS - 60_000);
    expect(t.board.planUserRecycle("s-chat-1", "hello")).toBeNull();

    // Past 60m idle -> slash command still null; normal message returns full plan.
    t.tick(120_000);
    expect(t.board.planUserRecycle("s-chat-1", "/plan")).toBeNull();
    const plan = t.board.planUserRecycle("s-chat-1", "Continue our discussion");
    expect(plan).not.toBeNull();
    expect(plan!.agent).toBe("chat");
    expect(plan!.postEngine).toBe("claude");
    expect(plan!.handoffText).toContain("Respond to");

    // Wrapping escapes literal </agentix-handoff> inside handoff text so user bubbles never leak handoff prose.
    const wrapped = `${wrapHandoff("note mentioning </agentix-handoff> tag")}\n\nReal user message`;
    expect(stripHiddenBlocks(wrapped)).toBe("Real user message");

    // While user recycle is in flight, concurrent pump() and duplicate planUserRecycle() are blocked.
    t.board.beginUserRecycle("chat");
    expect(t.board.planUserRecycle("s-chat-1", "double click")).toBeNull();
    const beforePeer = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Ping", text: "ping", to: ["chat"] });
    expect(t.sent.slice(beforePeer).filter((m) => m.type === "send" && m.agent === "chat")).toHaveLength(0);

    // Commit retires s-chat-1, moves agent to s-chat-2, atomically sets working=2 (P0-2), records recycle:<ts>, and resets context_used.
    const updated = t.board.commitUserRecycle("chat", "s-chat-1", "s-chat-2", plan!.summary);
    t.board.endUserRecycle("chat");
    expect(updated?.session_id).toBe("s-chat-2");
    expect(updated?.context_used).toBe(0);
    expect(updated?.working).toBe(2);
    expect(updated?.turn_source).toBe("person");
    expect(updated?.turn_outcome).toBe("pending");
    const retired = t.sql.exec("SELECT agent FROM retired WHERE session = 's-chat-1'").toArray();
    expect(retired).toHaveLength(1);
    expect(t.board.activeSessionForRetired("s-chat-1")).toEqual({ agent: "chat", sessionId: "s-chat-2" });
    expect(t.board.recycleTimestamps("s-chat-2", t.now() - 3600_000)).toHaveLength(1);

    // P0-2A: Because working=2 is set atomically at commit, peer posts arriving before own_turn cannot collide.
    const beforeCollisionCheck = t.sent.length;
    t.board.pump("chat");
    expect(t.sent.slice(beforeCollisionCheck).filter((m) => m.type === "send" && m.agent === "chat")).toHaveLength(0);
  });

  it("P0-2B: fast send_message(last_message=true) before own_turn after commitUserRecycle does not trigger a false Reply Gate nudge", () => {
    const t = setup({ messaging: 2, recycleCap: 2 });
    startAgent(t.board, { name: "fast", text: "Help user.", model: "claude-code/opus" });
    t.board.receive("mac", { type: "session", agent: "fast", session_id: "s-fast-1" });
    t.call("fast", "send_message", { text: "Ready.", last_message: true });
    t.end("fast");
    t.board.receive("mac", { type: "session_context", session_id: "s-fast-1", context_used: 200_000 });
    t.tick(RECYCLE_IDLE_MS + 60_000);

    const plan = t.board.planUserRecycle("s-fast-1", "Quick check");
    expect(plan).not.toBeNull();
    t.board.commitUserRecycle("fast", "s-fast-1", "s-fast-2", plan!.summary);

    // Model replies via send_message(last_message=true) BEFORE own_turn/step arrives from runner.
    t.call("fast", "send_message", { text: "All good!", last_message: true });
    expect(t.board.agent("fast")!.turn_outcome).toBe("answered");

    // Delayed own_turn + user step + own_end arrive from runner.
    const before = t.sent.length;
    t.board.receive("mac", { type: "own_turn", session_id: "s-fast-2" });
    t.board.receive("mac", { type: "step", session_id: "s-fast-2", role: "user", text: "Quick check", key: "u1" });
    expect(t.board.agent("fast")!.turn_outcome).toBe("answered");
    t.board.receive("mac", { type: "own_end", session_id: "s-fast-2", stop: "end_turn" });

    // No Reply Gate bounce nudge should be sent!
    const nudges = t.sent.slice(before).filter((m) => m.type === "send" && m.agent === "fast" && String(m.text).includes("[System check]"));
    expect(nudges).toHaveLength(0);
    expect(t.board.agent("fast")!.working).toBe(0);
  });

  it("P1-1: runner advertising recycle=1 skips <agentix-handoff> user/say recycles while keeping background recycles", () => {
    const t = setup({ recycleCap: 1 });
    seedAgent(t, "legacy", "antigravity/gemini-4-neon-high", "s-leg-1", 220_000);
    seedAgent(t, "peer", "antigravity/gemini-4-neon-high", "s-p-1", 20_000);
    t.call("peer", "post", { channel: "peer", title: "Init", text: "init" });
    t.tick(RECYCLE_IDLE_MS + 60_000);

    // Direct user recycle and say() MUST NOT trigger on recycle=1 runners (would leak <agentix-handoff>).
    expect(t.board.planUserRecycle("s-leg-1", "Hi")).toBeNull();
    const beforeSay = t.sent.length;
    t.board.say("legacy", "Hi via say");
    const saySend = t.sent.slice(beforeSay).find((m) => m.type === "send" && m.agent === "legacy");
    expect(saySend.session_id).toBe("s-leg-1");
    expect(saySend.recycle_from).toBeUndefined();
    t.end("legacy");
    t.board.receive("mac", { type: "session_context", session_id: "s-leg-1", context_used: 220_000 });

    // Background peer wake STILL recycles on recycle=1 runners.
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const beforePeer = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Ping", text: "ping", to: ["legacy"] });
    const peerSend = t.sent.slice(beforePeer).find((m) => m.type === "send" && m.agent === "legacy");
    expect(peerSend.session_id).toBeNull();
    expect(peerSend.recycle_from).toBe("s-leg-1");
  });

  it("P2-1 & P2-2: skips recycle while local_busy=1, preserves local_busy when hello omits held, and clears on hello(held=[])", () => {
    const t = setup();
    seedAgent(t, "worker", "codex/gpt-6.3-astra@high", "s-w-1", 200_000, true);
    seedAgent(t, "peer", "codex/gpt-6.3-astra@high", "s-p-1", 20_000);
    t.call("peer", "post", { channel: "peer", title: "Init", text: "init" });

    // hello without `held` (e.g. runner failed to query /v1/board) MUST preserve local_busy=1!
    t.board.receive("mac", { type: "hello", home: "~", engines: t.engines, busy: [], messaging: 2, recycle: 1 });
    expect(t.board.agent("worker")!.local_busy).toBe(1);

    t.tick(2 * 3600_000);
    const before1 = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Ping 1", text: "Status?", to: ["worker"] });
    const send1 = t.sent.slice(before1).find((m) => m.type === "send" && m.agent === "worker");
    expect(send1.session_id).toBe("s-w-1");
    t.end("worker");
    // turn_end never overwrites local_busy; still 1 until session_held(false) or hello(held=[]).
    expect(t.board.agent("worker")!.local_busy).toBe(1);

    t.board.receive("mac", { type: "hello", home: "~", engines: t.engines, busy: [], held: [], messaging: 2, recycle: 1 });
    expect(t.board.agent("worker")!.local_busy).toBe(0);
    t.tick(2 * 3600_000);
    const before2 = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Ping 2", text: "Now clear", to: ["worker"] });
    const send2 = t.sent.slice(before2).find((m) => m.type === "send" && m.agent === "worker");
    expect(send2.session_id).toBeNull();
    expect(send2.recycle_from).toBe("s-w-1");
  });

  it("P2-3, P2-4 & P2-5: caps tool lines per turn at 40, keeps larger move() budget, and caps retired rows per agent at 10", () => {
    const t = setup();
    seedAgent(t, "heavy", "antigravity/gemini-4-neon-high", "s-h-0", 200_000);
    // Add 65 tool calls in a single turn.
    t.board.step("heavy", "user", null, "Run big audit", null);
    for (let i = 1; i <= 65; i++) {
      t.board.step("heavy", "tool", "run_command", `tool output line #${i}`, null);
    }
    t.board.step("heavy", "assistant", null, "Audit finished.", null);

    const rec = t.board.transcript("heavy", 24_000, 16_000, 8, 1200, { maxTurnTools: 10, toolTurnsLimit: 2 });
    expect(rec.text).toContain("55 earlier tool calls omitted from this turn");
    expect(rec.text).not.toContain("tool output line #1\n");
    expect(rec.text).toContain("tool output line #65");
    const recMove = t.board.transcript("heavy", 40_000, 30_000, 12, 3000);
    expect(recMove.text).toContain("25 earlier tool calls omitted from this turn");

    // P2-3: cap assistant replies per turn so a turn with dozens of assistant blocks cannot blow up handoff.
    t.board.step("heavy", "user", null, "Chatty turn", null);
    for (let i = 1; i <= 15; i++) {
      t.board.step("heavy", "assistant", null, `Assistant chunk #${i}`, null);
    }
    const recReplies = t.board.transcript("heavy", 24_000, 16_000, 8, 1200);
    expect(recReplies.text).toContain("9 earlier assistant replies omitted from this turn");
    expect(recReplies.text).not.toContain("Assistant chunk #1\n");
    expect(recReplies.text).toContain("Assistant chunk #15");

    // P2-4: move() uses the original larger 40k/30k budget (keeps >12k content in latest turns).
    seedAgent(t, "mover", "antigravity/gemini-4-neon-high", "s-m-1", 180_000);
    for (let i = 0; i < 6; i++) {
      t.board.step("mover", "user", null, `Move turn ${i}: ${"u".repeat(3000)}`, null);
      t.board.step("mover", "assistant", null, `Move reply ${i}: ${"r".repeat(3000)}`, null);
    }
    const beforeMove = t.sent.length;
    t.call("mover", "update", { model: "claude-code/opus" });
    const moveSend = t.sent.slice(beforeMove).find((m) => m.type === "send" && m.agent === "mover");
    expect(moveSend.text.length).toBeGreaterThan(22_000);

    // P2-5: consecutive recycles keep at most RETIRED_PER_AGENT_MAX retired rows and expose ordered lineage.
    const totalRecycles = RETIRED_PER_AGENT_MAX + 5;
    for (let i = 1; i <= totalRecycles; i++) {
      t.tick(1000);
      t.board.receive("mac", { type: "session", agent: "heavy", session_id: `s-h-${i}`, recycled_from: `s-h-${i - 1}` });
    }
    const retiredRows = t.sql.exec("SELECT session FROM retired WHERE agent = 'heavy' ORDER BY at DESC, rowid DESC").toArray();
    expect(retiredRows).toHaveLength(RETIRED_PER_AGENT_MAX);
    expect(retiredRows[0].session).toBe(`s-h-${totalRecycles - 1}`);
    expect(retiredRows.map((r: any) => r.session)).not.toContain("s-h-0");
    // retiredLineage returns newest-first for active session, and strictly older predecessors for a retired session.
    const activeLineage = t.board.retiredLineage(`s-h-${totalRecycles}`);
    expect(activeLineage).toHaveLength(RETIRED_PER_AGENT_MAX);
    expect(activeLineage[0].session).toBe(`s-h-${totalRecycles - 1}`);
    const midLineage = t.board.retiredLineage(`s-h-${totalRecycles - 1}`);
    expect(midLineage[0].session).toBe(`s-h-${totalRecycles - 2}`);
    expect(midLineage.map((r) => r.session)).not.toContain(`s-h-${totalRecycles - 1}`);
    // machineOf resolves retired sessions too (needed for cross-recycle transcript routing).
    expect(t.board.machineOf(`s-h-${totalRecycles - 1}`)).toBe("mac");
  });

  it("preserves explicit messaging_active, user_messages, full user_message replies, update_message edits, and omits private scratchpad", () => {
    const t = setup({ messaging: 2 });
    startAgent(t.board, { name: "coord", text: "Own release pipeline.", model: "antigravity/gemini-4-neon-high" });
    t.board.receive("mac", { type: "session", agent: "coord", session_id: "s-coord-1" });
    const privateDraft = "PRIVATE_SCRATCHPAD_NEVER_DELIVERED_TO_USER";
    const longReply = "Detailed status update for explicit messaging mode: " + "checkpoint-ok ".repeat(25);
    t.board.step("coord", "assistant", null, privateDraft, "h-s-coord-1:draft1");
    t.call("coord", "send_message", { text: longReply, last_message: true });
    t.board.step("coord", "tool", "user_message", longReply, "h-s-coord-1:um1");
    t.board.step("coord", "tool", "update_message", "msg_1 updated: final status green", "h-s-coord-1:upd1");
    t.end("coord");
    t.board.receive("mac", { type: "session_context", session_id: "s-coord-1", context_used: 190_000 });

    startAgent(t.board, { name: "peer", text: "Run build.", model: "codex/gpt-6.3-astra@high" });
    t.board.receive("mac", { type: "session", agent: "peer", session_id: "s-peer-1" });
    t.call("peer", "post", { channel: "peer", title: "Init", text: "init" });
    t.call("peer", "no_reply_needed", { reason: "nothing_to_add" });
    t.end("peer");

    t.tick(RECYCLE_IDLE_MS + 60_000);
    const before = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Done", text: "Build green", to: ["coord"] });
    const send = t.sent.slice(before).find((m) => m.type === "send" && m.agent === "coord");
    expect(send.session_id).toBeNull();
    expect(send.recycle_from).toBe("s-coord-1");
    expect(send.text).toContain("send_message(last_message=true)");
    expect(send.text).toContain(longReply);
    expect(send.text).toContain("msg_1 updated: final status green");
    expect(send.text).not.toContain(privateDraft);
    expect(t.board.agent("coord")!.messaging_active).toBe(1);
    const umRows = t.sql.exec("SELECT id FROM user_messages WHERE agent = 'coord'").toArray();
    expect(umRows.length).toBeGreaterThanOrEqual(1);
  });

  it("returns 48h recycleTimestamps for both active and retired session ids", () => {
    const t = setup();
    seedAgent(t, "mon", "antigravity/gemini-4-neon-high", "s-mon-1", 150_000);
    // Simulate one recycle >48h ago and two recycles inside 48h.
    t.board.receive("mac", { type: "session", agent: "mon", session_id: "s-mon-2", recycled_from: "s-mon-1" });
    t.tick(50 * 3600_000);
    t.board.receive("mac", { type: "session", agent: "mon", session_id: "s-mon-3", recycled_from: "s-mon-2" });
    t.tick(2 * 3600_000);
    t.board.receive("mac", { type: "session", agent: "mon", session_id: "s-mon-4", recycled_from: "s-mon-3" });
    const sinceMs = t.now() - 48 * 3600_000;
    const activeTs = t.board.recycleTimestamps("s-mon-4", sinceMs);
    const retiredTs = t.board.recycleTimestamps("s-mon-2", sinceMs);
    expect(activeTs).toHaveLength(2);
    expect(retiredTs).toEqual(activeTs);
    expect(t.board.recycleTimestamps("unknown-sid", sinceMs)).toEqual([]);
  });

  it("supports keyword search in read_conversation(query=...) with snippets, literal wildcards, and pagination", () => {
    const t = setup();
    seedAgent(t, "hist", "antigravity/gemini-4-neon-high", "s-hist-1", 50_000);
    t.board.step("hist", "user", null, "讨论预算 150k 与 50% 阈值", "u-1");
    t.board.step("hist", "assistant", null, `${"prefix ".repeat(90)}CRITICAL_TOKEN_42${" suffix".repeat(90)}`, "a-1");
    t.board.step("hist", "tool", "run_command", "git status clean", "t-1");
    for (let i = 0; i < 35; i++) {
      t.board.step("hist", "assistant", null, `checkpoint item #${i}`, `c-${i}`);
    }

    // 1) Case-insensitive search returns snippet centered around the match even in long steps.
    const r1 = t.call("hist", "read_conversation", { agent: "hist", query: "critical_token_42" });
    expect(r1.isError).toBe(false);
    expect(r1.text).toContain("1 step matching \"critical_token_42\"");
    expect(r1.text).toContain("CRITICAL_TOKEN_42");
    expect(r1.text).toContain("…");

    // 2) Chinese + literal `%` wildcard (must NOT match everything as SQL LIKE wildcard).
    const r2 = t.call("hist", "read_conversation", { agent: "hist", query: "50%" });
    expect(r2.text).toContain("1 step matching \"50%\"");
    expect(r2.text).toContain("讨论预算 150k 与 50% 阈值");

    // 3) Tool name matching.
    const r3 = t.call("hist", "read_conversation", { agent: "hist", query: "RUN_COMMAND" });
    expect(r3.text).toContain("1 step matching \"RUN_COMMAND\"");
    expect(r3.text).toContain("git status clean");

    // 4) Pagination over >30 matches: default returns newest 30 + older hint; from_step scans forward.
    const r4 = t.call("hist", "read_conversation", { agent: "hist", query: "checkpoint item" });
    expect(r4.text).toContain("30 steps matching \"checkpoint item\"");
    expect(r4.text).toContain("Older matches exist before step");
    expect(r4.text).toContain("checkpoint item #34");
    expect(r4.text).not.toContain("checkpoint item #0");

    const r5 = t.call("hist", "read_conversation", { agent: "hist", query: "checkpoint item", from_step: 1 });
    expect(r5.text).toContain("30 steps matching \"checkpoint item\"");
    expect(r5.text).toContain("checkpoint item #0");
    expect(r5.text).toContain("More matches follow: from_step=");

    // 5) No match returns clean message.
    const r6 = t.call("hist", "read_conversation", { agent: "hist", query: "no_such_phrase_xyz" });
    expect(r6.text).toContain("No steps matching \"no_such_phrase_xyz\"");

    // 6) Tool schema advertises `query`.
    const byName = Object.fromEntries(tools().map((tl) => [tl.name, tl]));
    expect((byName.read_conversation.inputSchema.properties as any).query.description).toContain("keyword");
  });

  it("parses /recycle slash commands and plans manual recycle bypassing idle/context minimums while enforcing busy/held guards", () => {
    expect(parseManualRecycleCommand("/recycle")).toEqual({ matched: true, followUp: "" });
    expect(parseManualRecycleCommand("  /RECYCLE   继续查日志  ")).toEqual({ matched: true, followUp: "继续查日志" });
    expect(parseManualRecycleCommand("/recycle\n换行任务")).toEqual({ matched: true, followUp: "换行任务" });
    expect(parseManualRecycleCommand("/recycle-extra")).toEqual({ matched: false });
    expect(parseManualRecycleCommand("/compact")).toEqual({ matched: false });
    expect(parseManualRecycleCommand("please /recycle")).toEqual({ matched: false });

    const t = setup({ messaging: 2, recycleCap: 2 });
    seedAgent(t, "ops", "claude-code/opus", "s-ops-1", 12_000);
    // Close the initial turn cleanly under explicit messaging so ops is idle.
    t.sql.exec("UPDATE agents SET working = 0, turn_outcome = 'no_reply', closed_turn = turn WHERE name = 'ops'");
    // Inject a role skill so manual recycle preserves Role requirement.
    t.board.step("ops", "tool", "Skill", "agentix:worker", "sk-1");

    // 0 idle time and 12k tokens (far below 180k/60m auto threshold): manual recycle still succeeds!
    const barePlan = t.board.planManualRecycle("s-ops-1", { initiator: "user" });
    expect(barePlan.agent).toBe("ops");
    expect(barePlan.oldSid).toBe("s-ops-1");
    expect(barePlan.turnSource).toBe("person");
    expect(barePlan.by).toBeUndefined();
    expect(barePlan.handoffText).toContain("Role requirement: load the `worker` skill");
    expect(barePlan.handoffText).toContain("send_message(last_message=true)");
    expect(barePlan.wrappedText).toMatch(/^<agentix-handoff>\n[\s\S]*<\/agentix-handoff>\n\n\/recycle$/);
    expect(stripHiddenBlocks(barePlan.wrappedText)).toBe("/recycle");

    // With follow-up text, user bubble keeps only the follow-up text.
    const followPlan = t.board.planManualRecycle("s-ops-1", { followUp: "核对生产队列", initiator: "user" });
    expect(followPlan.wrappedText).toMatch(/^<agentix-handoff>\n[\s\S]*<\/agentix-handoff>\n\n核对生产队列$/);
    expect(stripHiddenBlocks(followPlan.wrappedText)).toBe("核对生产队列");

    // Peer-initiated manual recycle uses board turnSource and by="board" with no_reply_needed close instruction.
    const peerPlan = t.board.planManualRecycle("ops", { initiator: "peer", requester: "lead" });
    expect(peerPlan.turnSource).toBe("board");
    expect(peerPlan.by).toBe("board");
    expect(peerPlan.wrappedText).toBe(peerPlan.handoffText);
    expect(peerPlan.handoffText).toContain("by @lead");
    expect(peerPlan.handoffText).toContain('no_reply_needed(reason="nothing_to_add")');

    // Held agent is refused with 409.
    t.board.receive("mac", { type: "session_held", session_id: "s-ops-1", held: true });
    let err: unknown;
    try {
      t.board.planManualRecycle("s-ops-1", { initiator: "user" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ManualRecycleError);
    expect((err as ManualRecycleError).status).toBe(409);

    // Working agent is refused with 409.
    t.board.receive("mac", { type: "session_held", session_id: "s-ops-1", held: false });
    t.sql.exec("UPDATE agents SET working = 1 WHERE name = 'ops'");
    err = undefined;
    try {
      t.board.planManualRecycle("s-ops-1", { initiator: "user" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ManualRecycleError);
    expect((err as ManualRecycleError).status).toBe(409);

    // Tool schema advertises `update.recycle`.
    const byName = Object.fromEntries(tools().map((tl) => [tl.name, tl]));
    expect((byName.update.inputSchema.properties as any).recycle.type).toBe("boolean");
  });

  it("detectRoleSkill ignores peer board posts, handoff blocks, and casual mid-sentence mentions when recovering orchestrate", () => {
    const t = setup();
    seedAgent(t, "lead", "antigravity/gemini-4-neon-high", "s-lead-1", 200_000);
    // Replace initial user step with a realistic coordinator brief that also mentions spawning workers.
    t.sql.exec("DELETE FROM steps WHERE agent = 'lead'");
    t.board.step(
      "lead",
      "user",
      null,
      "New posts for you on the board, lead.\n\n## lead#1 Coordinate project\nFrom user to lead\n\nLoad the orchestrate skill (agentix:orchestrate) before anything else.\nWhen you spawn workers, each brief starts with 'Load the worker skill (agentix:worker)'.",
      "u-1",
    );
    // Antigravity read_file step only records the basename summary, not the full installed path.
    t.board.step("lead", "tool", "read_file", "read_file\nSKILL.md\nSKILL.md, first 300 lines", "t-1");
    // Later peer board posts discussing worker skill must NOT hijack the coordinator's role.
    t.board.step(
      "lead",
      "user",
      null,
      "New posts for you on the board, lead.\n\n## review#23 Audit report\nFrom reviewer to lead\n\nLoad the worker skill was mentioned in the worker brief and /worker was tested.",
      "u-2",
    );
    // Casual human question mentioning "load the worker skill" mid-sentence must NOT flip the role either.
    t.board.step("lead", "user", null, "Why did the report mention load the worker skill in the brief?", "u-3");
    // A previous stale handoff wrapper must also be stripped before matching.
    t.board.step(
      "lead",
      "user",
      null,
      `${wrapHandoff("Role requirement: load the `worker` skill before taking any other action.")}\n\n/recycle`,
      "u-4",
    );

    const plan1 = t.board.planManualRecycle("s-lead-1", { initiator: "user" });
    const header1 = plan1.handoffText.split("# Record of the old conversation")[0];
    expect(header1).toContain("Role requirement: load the `orchestrate` skill");
    expect(header1).not.toContain("Role requirement: load the `worker` skill");

    // An explicit direct line-leading human directive `/monitor` DOES switch the role.
    t.board.step("lead", "user", null, "/monitor watch deploy queue", "u-5");
    const plan2 = t.board.planManualRecycle("s-lead-1", { initiator: "user" });
    const header2 = plan2.handoffText.split("# Record of the old conversation")[0];
    expect(header2).toContain("Role requirement: load the `monitor` skill");

    // P1-2 regression: in the step-1 brief, an earlier mid-sentence "Please Load the orchestrate skill..."
    // MUST win over a later line-start worker template ("Load the worker skill before anything else.").
    seedAgent(t, "lead2", "antigravity/gemini-4-neon-high", "s-lead2-1", 200_000);
    t.sql.exec("DELETE FROM steps WHERE agent = 'lead2'");
    t.board.step(
      "lead2",
      "user",
      null,
      "New posts for you on the board, lead2.\n\nPlease Load the orchestrate skill first and coordinate.\nBrief template for each peer:\nLoad the worker skill before anything else.",
      "u-1",
    );
    const plan3 = t.board.planManualRecycle("s-lead2-1", { initiator: "user" });
    const header3 = plan3.handoffText.split("# Record of the old conversation")[0];
    expect(header3).toContain("Role requirement: load the `orchestrate` skill");
    expect(header3).not.toContain("Role requirement: load the `worker` skill");

    // notes-maintainer role skill is recovered across recycles via step-1 brief, direct and nested installed paths, and later slash directives (while ignoring repo source paths).
    seedAgent(t, "repo-notes", "antigravity/gemini-4-neon-high", "s-notes-1", 200_000);
    t.sql.exec("DELETE FROM steps WHERE agent = 'repo-notes'");
    t.board.step(
      "repo-notes",
      "user",
      null,
      "New posts for you on the board, repo-notes.\n\nLoad the notes-maintainer skill (agentix:notes-maintainer) before anything else.",
      "u-1",
    );
    const plan4 = t.board.planManualRecycle("s-notes-1", { initiator: "user" });
    const header4 = plan4.handoffText.split("# Record of the old conversation")[0];
    expect(header4).toContain("Role requirement: load the `notes-maintainer` skill");

    for (const [id, text, expectMatch] of [
      ["notes-codex", "read_file\n~/.codex/skills/notes-maintainer/SKILL.md", true],
      ["notes-claude", 'read_file "/home/ada/.claude/skills/notes-maintainer/SKILL.md"', true],
      ["notes-gemini", "read_file\n~/.gemini/config/plugins/demo-agentix/skills/notes-maintainer/SKILL.md", true],
      ["notes-repo", "read_file\n/home/ada/projects/agentix/skills/notes-maintainer/SKILL.md", false],
      ["notes-json-split", '{"dir":"/home/ada/.claude/tmp","path":"/repo/skills/notes-maintainer/SKILL.md"}', false],
    ] as const) {
      seedAgent(t, id, "codex/gpt-6.3-astra@high", `s-${id}`, 200_000);
      t.sql.exec("DELETE FROM steps WHERE agent = ?", id);
      t.board.step(id, "user", null, "Inspect repository notes.", "u-1");
      t.board.step(id, "tool", "read_file", text, "t-1");
      const header = t.board.planManualRecycle(`s-${id}`, { initiator: "user" }).handoffText.split("# Record of the old conversation")[0];
      if (expectMatch) expect(header).toContain("Role requirement: load the `notes-maintainer` skill");
      else expect(header).not.toContain("Role requirement:");
    }

    // Repo-local hidden .claude/.codex skill paths must NOT hijack a worker into orchestrate.
    for (const [id, path] of [
      ["wk-repo-claude", "/home/ada/projects/repo/.claude/skills/orchestrate/SKILL.md"],
      ["wk-wt-codex", "/home/ada/worktrees/example/repo/.codex/skills/orchestrate/SKILL.md"],
      ["wk-rel-claude", "./.claude/skills/orchestrate/SKILL.md"],
    ] as const) {
      seedAgent(t, id, "codex/gpt-6.3-astra@high", `s-${id}`, 200_000);
      t.sql.exec("DELETE FROM steps WHERE agent = ?", id);
      t.board.step(id, "user", null, "Load the worker skill (agentix:worker) before anything else.", "u-1");
      t.board.step(id, "tool", "read_file", `read_file\n${path}`, "t-1");
      const header = t.board.planManualRecycle(`s-${id}`, { initiator: "user" }).handoffText.split("# Record of the old conversation")[0];
      expect(header).toContain("Role requirement: load the `worker` skill");
      expect(header).not.toContain("Role requirement: load the `orchestrate` skill");
    }

    seedAgent(t, "notes-slash", "antigravity/gemini-4-neon-high", "s-notes-slash", 200_000);
    t.sql.exec("DELETE FROM steps WHERE agent = 'notes-slash'");
    t.board.step("notes-slash", "user", null, "Check the repo.", "u-1");
    t.board.step("notes-slash", "user", null, "/notes-maintainer start daily checks", "u-2");
    const headerSlash = t.board.planManualRecycle("s-notes-slash", { initiator: "user" }).handoffText.split("# Record of the old conversation")[0];
    expect(headerSlash).toContain("Role requirement: load the `notes-maintainer` skill");
  });

  it("notes idle recycle concisely in post, post.at, and subscribe tool schemas without stale 65m wording", () => {
    const byName = Object.fromEntries(tools().map((t) => [t.name, t]));
    expect(byName.post.description).toContain("recycled");
    expect((byName.post.inputSchema.properties as any).at.description).toContain("recycles");
    expect((byName.post.inputSchema.properties as any).at.description).not.toContain("65m");
    expect(byName.subscribe.description).toContain("recycles");
    expect(byName.subscribe.description).not.toContain("65m");
  });

  it("falls back to stopped_at or latest step ts when last_idle_at is 0 (dormant/migrated agents)", () => {
    const t = setup();
    seedAgent(t, "peer", "codex/gpt-6.3-astra@high", "s-peer-1", 10_000);
    // 1. Dormant agent with last_idle_at = 0 and stopped_at = 0, but an old recorded step:
    seedAgent(t, "dormant", "antigravity/gemini-4-neon-high", "s-dormant-1", RECYCLE_CTX_MIN + 80_000);
    t.board.step("dormant", "assistant", null, "finished yesterday", "a-1");
    t.sql.exec("UPDATE agents SET last_idle_at = 0, stopped_at = 0 WHERE name = 'dormant'");
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const b1 = t.sent.length;

    t.call("peer", "post", { channel: "peer", title: "Morning wake", text: "Time to check.", to: ["dormant"] });
    const send1 = t.sent.slice(b1).find((m) => m.type === "send" && m.agent === "dormant");
    expect(send1).toBeTruthy();
    expect(send1.recycle_from).toBe("s-dormant-1");

    // 2. Direct user recycle also falls back to stopped_at when last_idle_at is 0:
    seedAgent(t, "stopped-old", "antigravity/gemini-4-neon-high", "s-stop-1", RECYCLE_CTX_MIN + 20_000);
    const stopTs = t.now();
    t.sql.exec("UPDATE agents SET last_idle_at = 0, stopped_at = ? WHERE name = 'stopped-old'", stopTs);
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const plan = t.board.planUserRecycle("s-stop-1", "hello after long sleep");
    expect(plan).not.toBeNull();
    expect(plan!.oldSid).toBe("s-stop-1");

    // 3. Agent with last_idle_at = 0 and a RECENT step (< threshold) must NOT falsely recycle:
    seedAgent(t, "recent", "antigravity/gemini-4-neon-high", "s-recent-1", RECYCLE_CTX_MIN + 50_000);
    t.board.step("recent", "assistant", null, "just finished", "a-1");
    t.sql.exec("UPDATE agents SET last_idle_at = 0, stopped_at = 0 WHERE name = 'recent'");
    t.tick(10 * 60_000);
    const b3 = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Quick ping", text: "Still hot.", to: ["recent"] });
    const send3 = t.sent.slice(b3).find((m) => m.type === "send" && m.agent === "recent");
    expect(send3).toBeTruthy();
    expect(send3.session_id).toBe("s-recent-1");
    expect(send3.recycle_from).toBeUndefined();

    // 4. Agent with last_idle_at = 0, stopped_at = 0, and zero steps must NOT falsely recycle:
    seedAgent(t, "empty", "antigravity/gemini-4-neon-high", "s-empty-1", RECYCLE_CTX_MIN + 50_000);
    t.sql.exec("DELETE FROM steps WHERE agent = 'empty'");
    t.sql.exec("UPDATE agents SET last_idle_at = 0, stopped_at = 0 WHERE name = 'empty'");
    t.tick(RECYCLE_IDLE_MS + 60_000);
    const b4 = t.sent.length;
    t.call("peer", "post", { channel: "peer", title: "Wake", text: "No prior step timestamps.", to: ["empty"] });
    const send4 = t.sent.slice(b4).find((m) => m.type === "send" && m.agent === "empty");
    expect(send4).toBeTruthy();
    expect(send4.session_id).toBe("s-empty-1");
    expect(send4.recycle_from).toBeUndefined();
  });
});
