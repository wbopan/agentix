import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildSync } from "esbuild";
import { expect, it, onTestFinished, vi } from "vitest";
import { acquireRunnerLock } from "../src/env/lock";
import { CodexSession } from "../src/engines/codex-session";
import { Progress } from "../src/link/progress";
import { Store } from "../src/store/index";
import { boardInput } from "../src/transcript/board";
import { Session } from "../src/transcript/session";
import { port, setup, wait } from "./cli-fixture";

const minute = 60_000;

function fixture(source: string, person = true) {
  const f = setup();
  const store = new Store({ stateDir: f.state, agyDir: f.home });
  const s = source === "codex" ? new CodexSession("main", store.sessionBridge(), f.home) : new Session("main", source, store.sessionBridge());
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  s.inflight = 1;
  const tracker = new Progress(store, s, f.state, person);
  const token = join(f.state, "nudge/main.json");
  const advance = (ms: number) => { clock.mockReturnValue(Date.now() + ms); tracker.tick(); };
  const calls = (n: number) => {
    for (let i = 0; i < n; i++) {
      const idx = s.steps.size + 1;
      s.steps.set(idx, { kind: 132, status: 3, size: 1, items: [{ kind: "tool", ts: (Date.now() - n + i) / 1000 }] });
      s.stepsVer++;
    }
    tracker.tick();
  };
  const events = () => store.telemetry.query(0, Date.now() / 1000 + 10).filter(r => String(r.kind).startsWith("progress_"));
  onTestFinished(() => { tracker.close(); clock.mockRestore(); store.telemetry.close(); });
  return { ...f, store, s, tracker, token, advance, calls, events };
}

function install(home: string) {
  const env = { HOME: home, PATH: process.env.PATH };
  execFileSync("python3", [resolve(__dirname, "../../runtime/plugin.py"), "--install-progress-hooks"], { env });
  const config = (path: string) => JSON.parse(readFileSync(join(home, path), "utf8"));
  const agy = config(".gemini/config/hooks.json")["agentix-progress"].PreInvocation[0].command;
  const claude = config(".claude/settings.json").hooks.PostToolUse[0].hooks[0].command;
  return (source: string, extra = {}, sid = "main") => {
    const event = source === "cli" ? { conversationId: sid, invocationNum: 1 } : { session_id: sid, hook_event_name: "PostToolUse" };
    return JSON.parse(execFileSync("sh", ["-c", source === "cli" ? agy : claude],
      { env, input: JSON.stringify({ ...event, ...extra }), encoding: "utf8", timeout: 3000 }));
  };
}

it.each(["cli", "claude"])("delivers the %s hook once at three minutes and measures a second-step reply", async source => {
  const f = fixture(source);
  const hook = install(f.home);
  const lock = await acquireRunnerLock(f.state);
  expect(lock).toBeTruthy();
  onTestFinished(() => { lock?.stdin?.end(); });
  f.advance(3 * minute - 1);
  expect(existsSync(f.token)).toBe(false);
  f.advance(1);
  expect(existsSync(f.token)).toBe(true);
  expect(hook(source, source === "cli" ? { parentConversationId: "root" } : { agent_id: "child" })).toEqual({});
  if (source === "cli") expect(hook(source, { invocationNum: 0 })).toEqual({});
  if (source === "claude") {
    for (const prefix of ["agentix", "claude_ai_agentix", "plugin_agentix_agentix"]) {
      for (const tool of ["send_message", "request_decision", "post_widget", "no_reply_needed"]) {
        expect(hook(source, { tool_name: `mcp__${prefix}__${tool}` })).toEqual({});
      }
    }
  }
  const result = hook(source);
  const text = source === "cli" ? result.injectSteps[0].systemMessage.systemMessage : result.hookSpecificOutput.additionalContext;
  expect(text).toContain("send_message(last_message=false, notify=false)");
  expect(hook(source)).toEqual({});
  f.advance(500);
  f.calls(1);
  f.tracker.event("interim");
  expect(f.events()).toHaveLength(2);
  expect(f.events()).toContainEqual(expect.objectContaining({ kind: "progress_nudge_outcome", compliant: true, step: 2 }));
  expect(existsSync(f.token + ".sent")).toBe(false);
});

it.each(["cli", "claude", "codex"])("excludes background work, holds, compaction and child sessions for %s", source => {
  const f = fixture(source, false);
  f.advance(30 * minute);
  f.tracker.event("person");
  f.tracker.event("held");
  f.advance(4 * minute);
  f.s.question = {};
  f.tracker.event("resume");
  f.tracker.tick();
  f.s.question = null;
  f.s.compacting = true;
  f.tracker.tick();
  f.advance(4 * minute);
  expect(existsSync(f.token)).toBe(false);
  f.s.compacting = false;
  f.s.meta.parent = "parent";
  f.tracker.tick();
  expect(existsSync(f.token)).toBe(false);
  delete f.s.meta.parent;
  f.s.inflight = 0;
  f.tracker.tick();
  expect(existsSync(f.token)).toBe(false);
  expect(f.events()).toEqual([]);
});

it.each(["no_reply", "answered", "interim", "held"] as const)("withdraws unconsumed hooks on %s", event => {
  const f = fixture("claude");
  f.advance(3 * minute);
  expect(existsSync(f.token)).toBe(true);
  f.tracker.event(event);
  expect(existsSync(f.token)).toBe(false);
  f.advance(30 * minute);
  expect(existsSync(f.token)).toBe(false);
  expect(f.events()).toEqual([]);
});

it.each([
  ["standard", "injected", [10, 20, 60, 120, 120, 120]],
  ["active", "injected", [5, 10, 30, 60, 60, 60]],
  ["relaxed", "injected", [15, 30, 90, 180, 180, 180]],
  ["standard", "promptRequired", [10]],
] as const)("steers Codex on %s with outcome %s and no idle fallback", async (preset, outcome, intervals) => {
  const f = fixture("codex");
  writeFileSync(join(f.state, "policies.json"), JSON.stringify({ progressNudge: preset }));
  const { e, sessionId } = await f.engine({ FAKE_STEER_OUTCOME: outcome }, "codex");
  f.store.pools.codexByAccount.set("codex", e);
  Object.assign(f.s, { id: sessionId });
  f.tracker.event("interim");
  const commands = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const calls = vi.spyOn(e, "call");
  const steers = () => calls.mock.calls.filter(([method]) => method === "_session/steering");
  for (const [i, minutes] of intervals.entries()) {
    // The two calls that missed reminder #2 also count toward the third threshold.
    if (i === 2) {
      f.advance(minutes * minute - 101);
      f.calls(1);
      expect(steers()).toHaveLength(i);
      f.advance(1);
    } else {
      f.advance(minutes * minute - 1);
      f.calls(2);
      f.advance(1);
      expect(steers()).toHaveLength(i);
      f.calls(1);
    }
    const kind = outcome === "injected" ? "progress_nudge_sent" : "progress_nudge_failed";
    await vi.waitFor(() => expect(f.events().filter(r => r.kind === kind)).toHaveLength(i + 1), wait);
    expect(f.events()[0]).toMatchObject({ stage: Math.min(i + 1, 4) });
    expect(commands().at(-1)).toMatchObject({ method: "_session/steering", params: {
      sessionId, _meta: { steering: { idleBehavior: "promptRequired" } },
      prompt: [{ type: "text", text: expect.stringContaining("notify=false") }],
    } });
    if (outcome !== "injected") break;
    expect(f.events()[0]).toMatchObject({ minutes, preset });
    expect(commands().at(-1).params.prompt[0].text).toContain(`at least ${minutes} minutes`);
    f.advance(100);
    if (i === 1) f.calls(2);
    else f.tracker.event("interim");
  }
  f.advance(24 * 60 * minute);
  f.calls(2);
  expect(steers()).toHaveLength(intervals.length);
  if (outcome !== "injected") {
    f.calls(2);
    expect(steers()).toHaveLength(1);
  }
  expect(commands().filter(c => c.method === "session/prompt")).toEqual([]);
  expect(commands().filter(c => c.method === "_session/steering")).toHaveLength(intervals.length);
  if (outcome === "injected") {
    expect(f.events().filter(r => r.kind === "progress_nudge_sent")).toHaveLength(intervals.length);
    expect(f.events().filter(r => r.compliant === false)).toHaveLength(1);
    expect(f.events().filter(r => r.compliant === true && r.step === 1)).toHaveLength(intervals.length - 1);
  } else expect(f.events()).toMatchObject([{ kind: "progress_nudge_failed" }]);
});

it("runs a user turn through the HTTP hub, runner CLI, installed hook, MCP receipt and telemetry DB", async () => {
  const f = setup();
  const hook = install(f.home);
  const hub = join(f.home, "hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const url = "http://127.0.0.1:" + n;
  f.launch([hub, "--port", String(n)], { AGENTIX_TOKEN: "tok" });
  await vi.waitFor(async () => expect((await fetch(url + "/health")).ok).toBe(true), wait);
  const { e, sessionId } = await f.engine({ FAKE_SLOW_MS: "15000" });
  e.detach();
  const db = new DatabaseSync(join(f.home, ".agentix/hub/hub.db"));
  onTestFinished(() => db.close());
  db.prepare(`INSERT INTO agents(name,token,channel,machine,cwd,engine,model,session_id,delivered,created)
    VALUES ('demo','fixture','demo','m1',?,'claude-code','m1',?,0,?)`).run(f.home, sessionId, Date.now());
  writeFileSync(join(f.state, "claude-models.json"), JSON.stringify({ models: [{ id: "m1", name: "Test" }], default: "m1" }));
  // Advance only the runner's wall clock, after its real prompt has started.
  const preload = join(f.home, "clock.cjs");
  writeFileSync(preload, 'const now = Date.now, fs = require("node:fs"); Date.now = () => now() + (fs.existsSync("advance") ? 181000 : 0);');
  const runner = await f.runner(url, { NODE_OPTIONS: "--require=" + preload });
  await vi.waitFor(() => expect(f.output()).toContain("claude acp taken over"), wait);
  await vi.waitFor(() => expect(db.prepare("SELECT name FROM machines WHERE name='m1'").get()).toBeTruthy(), wait);
  const headers = { Authorization: "Bearer tok", "Content-Type": "application/json", "X-Agentix-Session": sessionId };
  const response = await fetch(url + "/api/agents/demo/messages", { method: "POST", headers, body: JSON.stringify({ text: "SLOW" }) });
  expect(response.status, await response.text()).toBe(200);
  await vi.waitFor(() => expect(readFileSync(f.log, "utf8"), f.output()).toContain("SLOW"), wait);
  writeFileSync(join(f.home, "advance"), "");
  const token = join(f.state, "nudge", sessionId + ".json");
  await vi.waitFor(() => expect(existsSync(token), f.output()).toBe(true), wait);
  expect(hook("claude", {}, sessionId).hookSpecificOutput.additionalContext).toContain("notify=false");
  const reply = await fetch(url + "/mcp/tok", { method: "POST", headers, body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_message", arguments: {
      text: "Checking logs", last_message: false, notify: false,
    } },
  }) });
  expect(await reply.json()).toMatchObject({ result: { isError: false } });
  expect(db.prepare("SELECT notify, last_message FROM user_messages WHERE agent='demo'").get()).toMatchObject({ notify: 0, last_message: 0 });
  await vi.waitFor(() => expect(existsSync(token + ".sent")).toBe(false), wait);
  runner.child.kill("SIGTERM");
  await vi.waitFor(() => expect(runner.child.exitCode, f.output()).toBe(0), wait);
  const telemetry = new DatabaseSync(join(f.state, "telemetry.db"), { readOnly: true });
  onTestFinished(() => telemetry.close());
  const events = telemetry.prepare("SELECT kind, data FROM events WHERE session=? AND kind LIKE 'progress_%' ORDER BY id").all(sessionId);
  expect(events.map(r => r.kind)).toEqual(["progress_nudge_sent", "progress_nudge_outcome"]);
  expect(JSON.parse(String(events[1].data))).toMatchObject({ engine: "claude", compliant: true, step: 1 });
});

it.each([
  ["active", 2, 5],
  ["standard", 3, 10],
  ["relaxed", 5, 15],
  ["unknown", 3, 10],
] as const)("honors %s before and after acknowledgement and withdraws on off", (preset, first, next) => {
  const f = fixture("cli");
  const set = (progressNudge: string) => writeFileSync(join(f.state, "policies.json"), JSON.stringify({ progressNudge }));
  set(preset);
  f.advance(first * minute - 1);
  expect(existsSync(f.token)).toBe(false);
  f.advance(1);
  expect(readFileSync(f.token, "utf8")).toContain(`at least ${first} minutes`);
  f.tracker.event("interim");
  f.advance(next * minute - 1);
  f.calls(3);
  expect(existsSync(f.token)).toBe(false);
  f.advance(1);
  expect(readFileSync(f.token, "utf8")).toContain(`at least ${next} minutes`);
  set("off");
  f.advance(1000);
  expect(existsSync(f.token)).toBe(false);
  f.advance(60 * minute);
  expect(existsSync(f.token)).toBe(false);
  expect(f.events()).toEqual([]);
});

it.each([2, 3])("restarts silence and tool counting after an interim send followed by %i calls", n => {
  const f = fixture("claude");
  f.tracker.event("interim");
  f.advance(9 * minute);
  f.calls(3);
  f.tracker.event("interim");
  f.advance(10 * minute - 1);
  f.calls(n);
  expect(existsSync(f.token)).toBe(false);
  f.advance(1);
  if (n === 2) {
    f.advance(120 * minute);
    expect(existsSync(f.token)).toBe(false);
    f.calls(1);
  }
  expect(readFileSync(f.token, "utf8")).toContain("at least 10 minutes");
});

it("keeps Codex steering off for an entire silent request", () => {
  const f = fixture("codex");
  writeFileSync(join(f.state, "policies.json"), '{"progressNudge":"off"}');
  f.advance(60 * minute);
  f.calls(4);
  expect(f.events()).toEqual([]);
});

it.each(["held", "question", "both"])("starts a fresh silence interval after a %s wait", mode => {
  const f = fixture("claude");
  if (mode !== "held") f.tracker.event("interim");
  f.advance(10_000);
  f.calls(3);
  if (mode !== "question") f.tracker.event("held");
  if (mode !== "held") f.s.question = {};
  f.advance(10 * minute);
  expect(existsSync(f.token)).toBe(false);
  if (mode !== "question") f.tracker.event("resume");
  f.tracker.tick();
  f.s.question = null;
  f.tracker.tick();
  expect(existsSync(f.token)).toBe(false);
  f.advance((mode === "held" ? 3 : 10) * minute - 1);
  f.calls(3);
  expect(existsSync(f.token)).toBe(false);
  f.advance(1);
  expect(existsSync(f.token)).toBe(true);
});

it("hides indented nudge markers in board inputs", () => {
  expect(boardInput({ text: "  [agentix] <agentix-nudge>hidden</agentix-nudge>" })).toEqual([]);
});

it("cleans orphaned reminders only on exclusive runner startup", async () => {
  const f = setup();
  const dir = join(f.state, "nudge");
  mkdirSync(dir);
  const paths = ["old.json", "used.json.sent"].map(name => join(dir, name));
  for (const path of paths) writeFileSync(path, JSON.stringify({ source: "cli", text: "[agentix] <agentix-nudge>old</agentix-nudge>", pid: 123 }));
  writeFileSync(join(dir, "other.json"), "{}");
  await f.runner("", { RUNNER_NO_AGY: "1" });
  expect(paths.map(path => existsSync(path))).toEqual([true, true]);
  await f.runner();
  expect(paths.map(path => existsSync(path))).toEqual([false, false]);
  expect(existsSync(join(dir, "other.json"))).toBe(true);
});
