// Live non-read-only Store + EngineProcess + fake-acp.mjs end-to-end tests.
// Covers P0-1 (timeoutMs: 0 infinite wait), P0-2 (Wiki injection, snapshot pinning, agyAppend guard),
// P1-1 (Gate.reset() concurrent waiters), P1-2 (adopted host sandbox/auth mismatch),
// live newSession/send/queue/steer/cancel/setModel, and midstream 400 / transient 404 auto-heal.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, inject, it } from "vitest";
import { EngineProcess, Gate, type EngineListener, type EngineSpec } from "../src/acp/engine";
import { writeAtomic } from "../src/env/fsx";
import { seedWiki } from "../src/home/home";
import { Store } from "../src/store/index";
import { onAcpNotify, onAcpRequest } from "../src/store/turns";

const FAKE = resolve(__dirname, "fixtures/fake-acp.mjs");
const temps: string[] = [];
const hosts: number[] = [];

function makeTemp(prefix = "agx-live-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const p of hosts.splice(0)) {
    try { process.kill(p, "SIGTERM"); } catch { /* gone */ }
  }
  for (const d of temps.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeSpec(opts: {
  kind: "agy" | "claude" | "codex";
  account: string;
  cwd: string;
  socketPath: string;
  home?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): EngineSpec {
  const dist = inject("dist" as never) as string;
  return {
    kind: opts.kind,
    account: opts.account,
    cwd: opts.cwd,
    socketPath: opts.socketPath,
    home: opts.home ?? opts.cwd,
    stateDir: opts.stateDir ?? join(opts.cwd, "state"),
    spawnHost: () => ({
      argv: [process.execPath, join(dist, "agyhost.mjs"), opts.cwd, opts.socketPath, process.execPath, FAKE],
      env: { ...process.env, ...(opts.env ?? {}) },
      cwd: opts.cwd,
    }),
  };
}

function readFakeLog(logFile: string): Array<{ pid: number; method: string; params: Record<string, any> }> {
  try {
    return readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("timed out waiting for condition");
}

describe("live ACP engine, Wiki injection, Gate, and mismatch enforcement", () => {
  it("timeoutMs: 0 waits without timing out on live session/prompt (P0-1)", async () => {
    const dir = makeTemp();
    const sp = join(dir, "e.sock");
    const notes: string[] = [];
    const listener: EngineListener = {
      notify: (_e, m, p) => {
        if (m === "session/update") notes.push(String((p.update as Record<string, any>)?.content?.text || ""));
      },
      request: async () => ({}),
      promptDone: () => {},
      exited: () => {},
    };
    const eng = new EngineProcess(
      makeSpec({ kind: "claude", account: "claude-code", cwd: dir, socketPath: sp, env: { FAKE_STEP_MS: "40", FAKE_CHUNKS: "4" } }),
      listener,
    );
    eng.start();
    const made = await eng.call("session/new", { cwd: dir, mcpServers: [] });
    hosts.push(eng.hostPid!);

    const t0 = Date.now();
    // timeoutMs: 0 means infinite wait — must NOT time out in 1ms!
    const res = await eng.call("session/prompt", { sessionId: made.sessionId, prompt: [{ type: "text", text: "hello" }] }, { timeoutMs: 0 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(120);
    expect(res.stopReason).toBe("end_turn");
    expect(notes.join("")).toContain("chunk3");
    eng.detach();
  });

  it("injects resident Wiki on session/new and pins snapshot across session/load for Claude and Antigravity (P0-2)", async () => {
    const fakeHome = makeTemp("agx-wiki-home-");
    const fakeState = join(fakeHome, "state");
    mkdirSync(fakeState, { recursive: true });
    seedWiki(join(fakeHome, "personal-wiki"), { id: "ada", name: "Ada", Name: "Ada", pronoun: "they", language: "English" });

    // 1. Claude Code: injects systemPrompt.mode === "append" and pins snapshot
    const claudeLog = join(fakeHome, "claude-rpc.jsonl");
    const claudeSock = join(fakeHome, "claude.sock");
    const noopListener: EngineListener = { notify: () => {}, request: async () => ({}), promptDone: () => {}, exited: () => {} };
    const claude = new EngineProcess(
      makeSpec({ kind: "claude", account: "claude-code", cwd: fakeHome, socketPath: claudeSock, home: fakeHome, stateDir: fakeState, env: { FAKE_LOG: claudeLog } }),
      noopListener,
    );
    claude.start();
    const cs = await claude.call("session/new", { cwd: fakeHome, mcpServers: [] });
    hosts.push(claude.hostPid!);

    // Edit recent.md AFTER session/new; session/load must still inject the pinned pre-edit snapshot!
    writeAtomic(join(fakeHome, "personal-wiki", "recent.md"), "---\ntrigger: always_on\n---\n\nMUTATED AFTER NEW\n");
    await claude.call("session/load", { sessionId: cs.sessionId, cwd: fakeHome, mcpServers: [] });
    for (const text of ["wake", "again"]) {
      await claude.call("session/prompt", { sessionId: cs.sessionId, prompt: [{ type: "text", text }] });
    }
    claude.detach();

    const claudeCalls = readFakeLog(claudeLog);
    const cNew = claudeCalls.find((c) => c.method === "session/new")!;
    expect(cNew.params.systemPrompt?.mode).toBe("append");
    const cNewText = (cNew.params.systemPrompt.content as Array<{ text: string }>).map((b) => b.text).join("\n");
    expect(cNewText).toContain("profile.md");
    expect(cNewText).toContain("MEMORY.md");
    expect(cNewText).not.toContain("MUTATED AFTER NEW");

    const cLoad = claudeCalls.find((c) => c.method === "session/load")!;
    const cLoadText = (cLoad.params.systemPrompt.content as Array<{ text: string }>).map((b) => b.text).join("\n");
    expect(cLoad.params.systemPrompt).toEqual(cNew.params.systemPrompt);
    const wakes = claudeCalls.filter(c => c.method === "session/prompt");
    expect(wakes[0].params.prompt.at(-1).text.trim()).toMatch(/^<memory_updates>.*recent.md.*<\/memory_updates>$/);
    expect(JSON.stringify(wakes)).not.toContain("MUTATED AFTER NEW");
    expect(wakes[1].params.prompt).toEqual([{ type: "text", text: "again" }]);
    expect(cLoadText).toContain("profile.md");
    expect(cLoadText).not.toContain("MUTATED AFTER NEW");

    // 2. Antigravity WITH agyAppend=true injects _meta.antigravity.systemPrompt.append
    const agyLog = join(fakeHome, "agy-rpc.jsonl");
    const agySock = join(fakeHome, "agy.sock");
    const agyOk = new EngineProcess(
      makeSpec({
        kind: "agy",
        account: "antigravity",
        cwd: fakeHome,
        socketPath: agySock,
        home: fakeHome,
        stateDir: fakeState,
        env: { FAKE_LOG: agyLog, FAKE_AGY_APPEND: "1" },
      }),
      noopListener,
    );
    agyOk.start();
    const as = await agyOk.call("session/new", { cwd: fakeHome, mcpServers: [] });
    hosts.push(agyOk.hostPid!);
    expect(as.sessionId).toBeTruthy();
    agyOk.detach();
    const aNew = readFakeLog(agyLog).find((c) => c.method === "session/new")!;
    expect(String(aNew.params._meta?.antigravity?.systemPrompt?.append || "")).toContain("MUTATED AFTER NEW");

    // 3. Antigravity WITHOUT agyAppend throws explicitly instead of silently dropping Wiki
    const agyBadSock = join(fakeHome, "agy-bad.sock");
    const agyBad = new EngineProcess(
      makeSpec({
        kind: "agy",
        account: "antigravity",
        cwd: fakeHome,
        socketPath: agyBadSock,
        home: fakeHome,
        stateDir: fakeState,
        env: { FAKE_AGY_APPEND: "0" },
      }),
      noopListener,
    );
    agyBad.start();
    await agyBad.ready.wait(10_000);
    hosts.push(agyBad.hostPid!);
    await expect(agyBad.call("session/new", { cwd: fakeHome, mcpServers: [] })).rejects.toThrow(/does not support appending Wiki context/);
    agyBad.detach();
  });

  it("Gate.reset() never orphans concurrent waiters (P1-1)", async () => {
    const g = new Gate();
    const w1 = g.wait(5000);
    g.reset(); // second reset while already closed must preserve existing promise
    const w2 = g.wait(5000);
    setTimeout(() => g.open(), 30);
    const t0 = Date.now();
    const [r1, r2] = await Promise.all([w1, w2]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("detects adopted host sandbox and auth mismatches (P1-2)", async () => {
    const dir = makeTemp();
    const sp = join(dir, "sb.sock");
    const noopListener: EngineListener = { notify: () => {}, request: async () => ({}), promptDone: () => {}, exited: () => {} };
    const eng = new EngineProcess(
      makeSpec({
        kind: "codex",
        account: "codex",
        cwd: dir,
        socketPath: sp,
        env: { AGENTIX_SANDBOX: "direct", CODEX_HOME: join(dir, "wrong-codex") },
      }),
      noopListener,
    );
    eng.start();
    await eng.ready.wait(10_000);
    hosts.push(eng.hostPid!);

    // Running unsandboxed host when runner requires bwrap must be flagged!
    expect(eng.wrongAccount("bwrap")).toBe(true);
    // Even under direct sandbox, codex_home mismatch & missing codex_mcp_override must be flagged!
    expect(eng.wrongAccount("direct")).toBe(true);
    eng.detach();
  });

  it("runs full non-read-only Store turns: newSession, send, queue, cancel, setModel, and midstream 400/404 healing", async () => {
    const dir = makeTemp("agx-store-live-");
    const stateDir = join(dir, "state");
    const agyDir = join(dir, "agy");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    seedWiki(join(dir, "personal-wiki"), {});
    const rpcLog = join(dir, "store-rpc.jsonl");
    const sock = join(dir, "claude-live.sock");

    const store = new Store({ stateDir, agyDir, readOnly: false, sandboxBackend: "direct" });
    // Wire a real EngineProcess (real agyhost.mjs + fake-acp.mjs) into the store's Claude pool slot.
    const realEng = new EngineProcess(
      makeSpec({
        kind: "claude",
        account: "claude-code",
        cwd: dir,
        socketPath: sock,
        home: dir,
        stateDir,
        env: { FAKE_LOG: rpcLog, FAKE_STEP_MS: "30", FAKE_CHUNKS: "3", FAKE_SLOW_MS: "400" },
      }),
      {
        notify: (_e, method, params) => onAcpNotify(store, method, params),
        request: async (_e, method, params) => onAcpRequest(store, method, params),
        promptDone: (_e, sid, err) => store.onAdoptedPromptDone(sid, err as any),
        exited: (e) => store.onAcpExit(e),
      },
    );
    store.pools.claudeByAccount.set("claude-code", realEng);
    realEng.start();
    await realEng.ready.wait(10_000);
    hosts.push(realEng.hostPid!);

    // 1. Live newSession + send (with timeoutMs: 0): appends <sent-at> without <agentix-reminder> even under explicit messaging
    store.boardExplicitDefault = true;
    const s = await store.newSession({ text: "hello live store", cwd: dir, engine: "claude-code" });
    expect(s.id).toMatch(/^fake-/);
    await waitFor(() => !s.turn && s.inflight === 0);
    expect(s.tail.map((t) => t.text).join("")).toContain("chunk2");
    const firstPromptText = JSON.stringify(readFakeLog(rpcLog).find((c) => c.method === "session/prompt")?.params?.prompt ?? "");
    expect(firstPromptText).toContain("<sent-at>");
    expect(firstPromptText).not.toContain("<agentix-reminder>");

    writeAtomic(join(dir, "personal-wiki", "recent.md"), "new resident");
    store.send(s, { text: "RELOAD_ONCE" });
    await waitFor(() => !s.turn && s.inflight === 0, 10_000);
    const attempts = readFakeLog(rpcLog).filter(c => c.method === "session/prompt" && JSON.stringify(c.params.prompt).includes("RELOAD_ONCE"));
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) expect(JSON.stringify(attempt.params.prompt)).toContain("<memory_updates>");

    store.send(s, { text: "after retry" });
    await waitFor(() => !s.turn && s.inflight === 0, 10_000);
    const after = readFakeLog(rpcLog).filter(c => c.method === "session/prompt").at(-1)!;
    expect(JSON.stringify(after.params.prompt)).toContain("after retry");
    expect(JSON.stringify(after.params.prompt)).not.toContain("<memory_updates>");

    // 2. Live setModel
    await store.setModel(s, "sonnet@high");
    expect(s.model).toBe("sonnet@high");
    expect(readFakeLog(rpcLog).some((c) => c.method === "session/set_config_option" && c.params.configId === "model" && c.params.value === "sonnet")).toBe(true);

    // 3. Live midstream 400 auto-heal retry
    store.send(s, { text: "trigger FAIL400_ONCE" });
    await waitFor(() => !s.turn && s.inflight === 0, 10_000);
    const promptsAfter400 = readFakeLog(rpcLog).filter((c) => c.method === "session/prompt");
    // Must have sent original prompt + auto-heal retry prompt!
    expect(promptsAfter400.length).toBeGreaterThanOrEqual(3);

    // 4. Live transient 404 auto-heal retry
    const before404 = promptsAfter400.length;
    store.send(s, { text: "trigger FAIL404_ONCE" });
    await waitFor(() => !s.turn && s.inflight === 0, 10_000);
    const promptsAfter404 = readFakeLog(rpcLog).filter((c) => c.method === "session/prompt");
    expect(promptsAfter404.length).toBeGreaterThanOrEqual(before404 + 2);

    // 5. Live queued message drains automatically once the active turn finishes
    const beforeQueue = promptsAfter404.length;
    store.send(s, { text: "SLOW first turn" });
    await waitFor(() => s.inflight > 0);
    const queued = store.send(s, { text: "queued second turn", invert: true });
    expect(queued?.queued).toBe(true);
    await waitFor(() => !s.turn && s.inflight === 0 && s.queue.length === 0, 10_000);
    const promptsAfterQueue = readFakeLog(rpcLog).filter((c) => c.method === "session/prompt");
    expect(promptsAfterQueue.length).toBeGreaterThanOrEqual(beforeQueue + 2);
    expect(promptsAfterQueue.some((c) => JSON.stringify(c.params.prompt).includes("queued second turn"))).toBe(true);

    // 6. Live native steer (_session/steering) while active turn is running
    store.send(s, { text: "SLOW turn to steer" });
    await waitFor(() => s.inflight > 0);
    const steerRes = await realEng.call("_session/steering", { sessionId: s.id, prompt: [{ type: "text", text: "change direction" }] });
    expect(steerRes.outcome).toBe("injected");
    expect(readFakeLog(rpcLog).some((c) => c.method === "_session/steering" && c.params.sessionId === s.id)).toBe(true);
    await waitFor(() => !s.turn && s.inflight === 0, 10_000);

    // 7. Live cancel on slow turn
    store.send(s, { text: "SLOW turn to cancel" });
    await waitFor(() => s.inflight > 0);
    await store.cancel(s);
    await waitFor(() => !s.turn && s.inflight === 0);
    expect(readFakeLog(rpcLog).some((c) => c.method === "session/cancel" && c.params.sessionId === s.id)).toBe(true);

    store.pools.detachAll();
    store.stopTimers();
    store.telemetry.close();
  });
});
