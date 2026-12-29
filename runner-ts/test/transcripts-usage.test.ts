import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildRouter } from "../src/api/routes";
import { listen } from "../src/api/server";
import { DETAIL_FULL, stepItems } from "../src/engines/agy-steps";
import { currentTurnActiveStep, serializeBoundedJson } from "../src/transcript/text";
import { newStreamState } from "../src/transcript/shape";
import { PluginStats } from "../src/plugins/pluginstats";
import { claudeFind, claudeGateway, claudeSessionMeta } from "../src/engines/claude";
import { ClaudeSession } from "../src/engines/claude-session";
import { CODEX_SHARED } from "../src/engines/codex";
import { findCodexSubagents, findCodexSubagentsStatus } from "../src/engines/codex-rollout";
import { CodexSession } from "../src/engines/codex-session";
import { stepFrame } from "../src/link/env-ops";
import { runUplink } from "../src/link/uplink";
import { Store } from "../src/store/index";
import { AgentUse } from "../src/usage/agentuse";
import { Cost, priceKey, unitCost } from "../src/usage/cost";
import { claudeInfo, perfSummary, sessionInfo, timeline72h } from "../src/usage/info";

const temps: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-tx-test-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function writeClaudeTranscript(path: string, sid: string, cwd: string) {
  const lines = [
    {
      type: "user",
      sessionId: sid,
      cwd,
      timestamp: "2026-12-19T10:00:00.000Z",
      message: { role: "user", content: "Explain the test" },
    },
    {
      type: "assistant",
      sessionId: sid,
      cwd,
      timestamp: "2026-12-19T10:00:02.000Z",
      message: {
        id: "msg_a1",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [
          { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "sleep 60", run_in_background: true } },
          { type: "text", text: "Started background task and finished explaining." },
        ],
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 2000,
          cache_read_input_tokens: 5000,
          output_tokens: 300,
        },
      },
    },
    {
      type: "user",
      sessionId: sid,
      cwd,
      timestamp: "2026-12-19T10:00:03.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: "Command running in background with ID: bg1" }],
      },
    },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function writeCodexRollout(path: string, sid: string, cwd: string) {
  const lines = [
    { type: "session_meta", payload: { id: sid, cwd, timestamp: "2026-12-19T11:00:00.000Z" } },
    { type: "turn_context", payload: { model: "gpt-6.3-astra", effort: "high", cwd } },
    {
      type: "response_item",
      timestamp: "2026-12-19T11:00:01.000Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check repo" }] },
    },
    {
      type: "response_item",
      timestamp: "2026-12-19T11:00:03.000Z",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "All clean." }] },
    },
    {
      type: "event_msg",
      timestamp: "2026-12-19T11:00:03.500Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 2500, cached_input_tokens: 500, output_tokens: 200 },
          total_token_usage: { input_tokens: 2500, cached_input_tokens: 500, output_tokens: 200 },
        },
      },
    },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

describe("transcript readers (Claude, Codex, Agy) & PR #26 idle pose", () => {
  it("reads a real Claude JSONL session, parses tools/text/usage, and keeps pose=idle when not busy", () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const sid = "11111111-2222-3333-4444-555555555555";
    const jsonl = join(root, `${sid}.jsonl`);
    writeClaudeTranscript(jsonl, sid, root);

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    expect(sess.readDb()).toBe(true);
    expect(sess.dbItems.some((i) => i.kind === "user" && String(i.text).includes("Explain the test"))).toBe(true);
    expect(sess.dbItems.some((i) => i.kind === "agent" && String(i.text).includes("finished explaining"))).toBe(true);

    // PR #26: idle session with background tasks MUST have pose === "idle"
    expect(sess.busy).toBe(false);
    expect(sess.pose).toBe("idle");

    const info = claudeInfo(jsonl);
    expect(info.calls.length).toBe(1);
    expect((info.info.context as { used: number }).used).toBeGreaterThan(0);

    const sInfo = sessionInfo(sess);
    expect((sInfo.context as any).used).toBeGreaterThan(0);
    store.telemetry.close();
  });

  it.each([
    [undefined, 500_000, 500_000],
    [1_000_000, 500_000, 500_000],
    [200_000, 160_000, 160_000],
    [64_000, 100_000, 64_000],
  ] as const)("reports the active Claude gateway window for context %s", (context, compact, max) => {
    const state = makeTemp();
    const gateway = { base_url: "https://gateway.example", model: "acme/model", context };
    writeFileSync(join(state, "claude-accounts.json"), JSON.stringify([
      { id: "claude-code" }, { id: "claude-acme", gateway },
    ]));
    const store = new Store({ stateDir: state, agyDir: state, readOnly: true });
    const sess = new ClaudeSession("demo", store.sessionBridge(), state, "claude-acme", "opus@high");
    const filePath = join(state, "demo.jsonl");
    Object.assign(sess, { filePath });
    writeClaudeTranscript(filePath, sess.id, state);
    expect(sessionInfo(sess).context).toMatchObject({ used: 8000, max });
    const window = claudeGateway(claudeFind(sess.account, { state }))?.context;
    expect(window).toBe(context ?? 500_000);
    expect(claudeSessionMeta(sess.model, window).claudeCode.options.extraArgs.autocompact).toBe(String(compact));
    store.telemetry.close();
  });

  it("reads a real Codex rollout JSONL session and indexes costs in AgentUse", () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    const claudeDir = join(root, "claude-proj");
    const codexDir = join(root, "codex-sessions", "2026", "12", "19");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    mkdirSync(join(claudeDir, "proj1"), { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const cSid = "22222222-3333-4444-5555-666666666666";
    const cPath = join(claudeDir, "proj1", `${cSid}.jsonl`);
    writeClaudeTranscript(cPath, cSid, root);

    const xSid = "33333333-4444-5555-6666-777777777777";
    const xPath = join(codexDir, `rollout-2026-12-19T11-00-00-${xSid}.jsonl`);
    writeCodexRollout(xPath, xSid, root);

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const xSess = new CodexSession(xSid, store.sessionBridge(), root, "codex");
    (xSess as any).filePath = xPath;
    expect(xSess.readDb()).toBe(true);
    expect(xSess.dbItems.some((i) => i.kind === "agent" && String(i.text).includes("All clean."))).toBe(true);

    const au = new AgentUse(join(state, "usage.db"), [agyDir], unitCost, claudeDir, join(root, "codex-sessions"));
    onTestFinished(() => { vi.useRealTimers(); });
    // Both transcripts are from December 19. Query just before and after they age out.
    vi.setSystemTime(new Date("2026-12-26T09:00:00Z"));
    au.scan();
    const titles = { [cSid]: "Claude Demo", [xSid]: "Codex Demo" };
    const rows = au.agents(7, {}, titles);
    expect(rows.length).toBe(2);
    expect(rows.some((r) => r.id === cSid && r.engine === "claude" && r.cost > 0)).toBe(true);
    expect(rows.some((r) => r.id === xSid && r.engine === "codex" && r.cost > 0)).toBe(true);
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
    expect(au.agents(7, {}, titles)).toHaveLength(0);
    au.stop();
    store.telemetry.close();
  });

  it("opens an Antigravity SQLite conversation DB cleanly", () => {
    const root = makeTemp();
    const agyDir = join(root, "agy");
    const state = join(root, "state");
    mkdirSync(join(agyDir, "conversations"), { recursive: true });
    mkdirSync(state, { recursive: true });
    const sid = "44444444-5555-6666-7777-888888888888";
    const dbPath = join(agyDir, "conversations", `${sid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, data BLOB, metadata BLOB)");
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    db.close();

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.catalog();
    const s = store.get(sid);
    expect(s.source).toBe("cli");
    expect(s.pose).toBe("idle");
    store.telemetry.close();
  });

  it("drops completed tool _use payloads in ClaudeSession and CodexSession while fullItem re-reads unclipped data on demand", () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const longCmd = "echo " + "A".repeat(4000);
    const longOut = "OUT:" + "B".repeat(4000);
    const cSid = "55555555-6666-7777-8888-999999999999";
    const cPath = join(root, `${cSid}.jsonl`);
    writeFileSync(
      cPath,
      [
        { type: "user", sessionId: cSid, cwd: root, timestamp: "2026-12-20T00:00:00Z", message: { role: "user", content: "run big cmd" } },
        {
          type: "assistant",
          sessionId: cSid,
          cwd: root,
          timestamp: "2026-12-20T00:00:01Z",
          message: {
            id: "m1",
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_big", name: "Bash", input: { command: longCmd } }],
          },
        },
        {
          type: "user",
          sessionId: cSid,
          cwd: root,
          timestamp: "2026-12-20T00:00:02Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_big", content: longOut }] },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const xSid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const xPath = join(root, `rollout-${xSid}.jsonl`);
    writeFileSync(
      xPath,
      [
        { type: "session_meta", payload: { id: xSid, cwd: root, timestamp: "2026-12-20T00:00:00Z" } },
        {
          type: "response_item",
          timestamp: "2026-12-20T00:00:01Z",
          payload: { type: "function_call", name: "shell_command", call_id: "cx_big", arguments: JSON.stringify({ command: longCmd }) },
        },
        {
          type: "response_item",
          timestamp: "2026-12-20T00:00:02Z",
          payload: { type: "function_call_output", call_id: "cx_big", output: longOut },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const cSess = new ClaudeSession(cSid, store.sessionBridge(), root, "claude-code");
    (cSess as any).filePath = cPath;
    expect(cSess.readDb()).toBe(true);
    const cTool = cSess.dbItems.find((i) => i.kind === "tool");
    expect(cTool).toBeDefined();
    for (const step of cSess.steps.values()) {
      for (const it of step.items) expect(it._use).toBeUndefined();
    }
    expect(String(cTool!.tool.output).length).toBeLessThan(longOut.length);
    const preview = cSess.fullItem(String(cTool!.id), "board")?.tool.io;
    expect(preview.input).toMatch(/^echo A+\n…\nA+$/);
    expect(preview.output).toMatch(/^OUT:B+\n…\nB+$/);
    expect(preview.exit_code).toBeUndefined();
    const cFull = cSess.fullItem(String(cTool!.id));
    expect(String(cFull?.tool?.command)).toBe(longCmd);
    expect(String(cFull?.tool?.output)).toBe(longOut);
    expect(JSON.parse(String(cFull?.tool?.args || "{}"))).toMatchObject({ command: longCmd });

    const xSess = new CodexSession(xSid, store.sessionBridge(), root, "codex");
    (xSess as any).filePath = xPath;
    expect(xSess.readDb()).toBe(true);
    const xTool = xSess.dbItems.find((i) => i.kind === "tool");
    expect(xTool).toBeDefined();
    for (const step of xSess.steps.values()) {
      for (const it of step.items) expect(it._use).toBeUndefined();
    }
    expect(String(xTool!.tool.output).length).toBeLessThan(longOut.length);
    const xFull = xSess.fullItem(String(xTool!.id));
    expect(String(xFull?.tool?.command)).toBe(longCmd);
    expect(String(xFull?.tool?.output)).toBe(longOut);
    expect(JSON.parse(String(xFull?.tool?.args || "{}"))).toMatchObject({ command: longCmd });
    store.telemetry.close();
  });

  it("caches findCodexSubagents by state_5.sqlite stamp and invalidates summary cache on org/notify edits", () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    const codexHome = join(root, "codex");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });

    const dbPath = join(codexHome, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, agent_path TEXT, agent_nickname TEXT, agent_role TEXT, rollout_path TEXT, created_at REAL, updated_at REAL, attached_thread_parent_id TEXT, source TEXT);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT);
    `);
    db.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)").run("child-1", "a/worker1", "", "", "/tmp/c1.jsonl", 10, 10, "", "{}");
    db.prepare("INSERT INTO thread_spawn_edges VALUES (?,?,?)").run("parent-1", "child-1", "running");
    db.close();

    expect(findCodexSubagents("parent-1", codexHome).map((s) => s.id)).toEqual(["child-1"]);
    expect(findCodexSubagents("parent-other", codexHome)).toEqual([]);

    const db2 = new DatabaseSync(dbPath);
    db2.prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)").run("child-2", "a/worker2", "", "", "/tmp/c2.jsonl", 20, 20, "", "{}");
    db2.prepare("INSERT INTO thread_spawn_edges VALUES (?,?,?)").run("parent-1", "child-2", "running");
    db2.close();
    expect(findCodexSubagents("parent-1", codexHome).map((s) => s.id)).toEqual(["child-1", "child-2"]);

    const sid = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    const jsonl = join(root, `${sid}.jsonl`);
    writeClaudeTranscript(jsonl, sid, root);
    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();
    sess.updated = 1_000_000;
    sess.dirty = false;

    const first = store.listed().find((r) => r.id === sid);
    expect(first?.title).toBe("Explain the test");
    store.org.sessions[sid] = { title: "Renamed Title", color: "blue" };
    const second = store.listed().find((r) => r.id === sid);
    expect(second?.title).toBe("Renamed Title");
    expect(second?.color).toBe("blue");
    store.telemetry.close();
  });

  it("retries Codex subagent discovery after a transient SQLite exclusive lock without touching the DB", () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    mkdirSync(join(CODEX_SHARED, "sessions"), { recursive: true });

    const parentSid = "88888888-1111-2222-3333-444444444444";
    const childSid = "88888888-1111-2222-3333-555555555555";
    const parentRollout = join(CODEX_SHARED, "sessions", `rollout-${parentSid}.jsonl`);
    const childRollout = join(CODEX_SHARED, "sessions", `rollout-${childSid}.jsonl`);
    const dbPath = join(CODEX_SHARED, "state_5.sqlite");

    writeFileSync(
      parentRollout,
      JSON.stringify({ type: "session_meta", payload: { id: parentSid, cwd: root, timestamp: "2026-12-21T00:00:00Z" } }) + "\n",
    );
    writeFileSync(
      childRollout,
      [
        { type: "session_meta", payload: { id: childSid, cwd: root, timestamp: "2026-12-21T00:00:01Z" } },
        { type: "event_msg", timestamp: "2026-12-21T00:00:02Z", payload: { type: "task_started" } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const sess = new CodexSession(parentSid, store.sessionBridge(), root, "codex");
    sess.readDb();
    expect(sess.liveSubagents()).toEqual([]);

    const nowSec = Math.floor(Date.now() / 1000);
    const setupDb = new DatabaseSync(dbPath);
    setupDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        agent_path TEXT,
        agent_nickname TEXT,
        agent_role TEXT,
        rollout_path TEXT,
        created_at REAL,
        updated_at REAL,
        attached_thread_parent_id TEXT,
        source TEXT
      );
    `);
    setupDb
      .prepare("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)")
      .run(childSid, "worker/child", "", "", childRollout, nowSec, nowSec, parentSid, "{}");
    setupDb.close();

    // Hold an exclusive lock across one poll; neither subagentsDbCache nor CodexSession.subDbStamp may commit it.
    const locker = new DatabaseSync(dbPath);
    locker.exec("BEGIN EXCLUSIVE");
    try {
      const locked = findCodexSubagentsStatus(parentSid, CODEX_SHARED);
      expect(locked.ok).toBe(false);
      expect(locked.items).toEqual([]);
      sess.readDb();
      expect(sess.liveSubagents()).toEqual([]);
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }

    // Without modifying or touching state_5.sqlite, the next poll must discover the child immediately.
    sess.readDb();
    expect(sess.liveSubagents().map((s) => s.id)).toEqual([childSid]);
    expect(sess.backgroundTasks.map((t) => t.id)).toEqual([childSid]);
    expect(sess.recycleHeld).toBe(true);
    store.telemetry.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    rmSync(parentRollout, { force: true });
    rmSync(childRollout, { force: true });
  });

  it("rebuilds JSONL index on same-size atomic replace or in-place rewrite and verifies tool detail identity", () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const makeCodexFile = (ch: string) =>
      [
        { type: "session_meta", payload: { id: "99999999-1111-2222-3333-444444444444", cwd: root, timestamp: "2026-12-21T00:00:00Z" } },
        { type: "event_msg", timestamp: "2026-12-21T00:00:01Z", payload: { type: "user_message", message: `run ${ch}` } },
        {
          type: "response_item",
          timestamp: "2026-12-21T00:00:02Z",
          payload: { type: "function_call", name: "exec_command", call_id: `call_${ch}`, arguments: JSON.stringify({ cmd: ch.repeat(4500) }) },
        },
        {
          type: "response_item",
          timestamp: "2026-12-21T00:00:03Z",
          payload: { type: "function_call_output", call_id: `call_${ch}`, output: ch.repeat(70001) },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n";

    const xSid = "99999999-1111-2222-3333-444444444444";
    const xPath = join(root, `rollout-${xSid}.jsonl`);
    const contentA = makeCodexFile("A");
    const contentB = makeCodexFile("B");
    const contentC = makeCodexFile("C");
    expect(Buffer.byteLength(contentA)).toBe(Buffer.byteLength(contentB));
    expect(Buffer.byteLength(contentB)).toBe(Buffer.byteLength(contentC));
    writeFileSync(xPath, contentA);

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const xSess = new CodexSession(xSid, store.sessionBridge(), root, "codex");
    (xSess as any).filePath = xPath;
    expect(xSess.readDb()).toBe(true);
    expect(String(xSess.dbItems.find((i) => i.id === "s2")?.tool?.command)).toContain("AAAA");
    expect(String(xSess.fullItem("s2")?.tool?.command)).toBe("A".repeat(4500));

    // Same-size atomic replacement: before readDb(), fullItem must not leak B into cached A;
    // after readDb(), both summary and fullItem reflect B.
    const tmpPath = `${xPath}.tmp`;
    writeFileSync(tmpPath, contentB);
    renameSync(tmpPath, xPath);
    expect(String(xSess.fullItem("s2")?.tool?.command)).not.toContain("BBBB");
    expect(xSess.readDb()).toBe(true);
    expect(String(xSess.dbItems.find((i) => i.id === "s2")?.tool?.command)).toContain("BBBB");
    expect(String(xSess.fullItem("s2")?.tool?.command)).toBe("B".repeat(4500));

    // Same-size in-place overwrite (same inode, bumped mtime): readDb() detects CRC mismatch and rebuilds to C.
    writeFileSync(xPath, contentC);
    const future = new Date(Date.now() + 5000);
    utimesSync(xPath, future, future);
    expect(xSess.readDb()).toBe(true);
    expect(String(xSess.dbItems.find((i) => i.id === "s2")?.tool?.command)).toContain("CCCC");
    expect(String(xSess.fullItem("s2")?.tool?.command)).toBe("C".repeat(4500));

    // ClaudeSession: same-size atomic replacement rebuilds, and unmatched tool_result must not attach foreign toolUseResult.
    const cSid = "99999999-1111-2222-3333-555555555555";
    const cPath = join(root, `${cSid}.jsonl`);
    const makeClaudeFile = (ch: string) =>
      [
        { type: "user", sessionId: cSid, cwd: root, timestamp: "2026-12-21T00:00:00Z", message: { role: "user", content: `ask ${ch}` } },
        {
          type: "assistant",
          sessionId: cSid,
          cwd: root,
          timestamp: "2026-12-21T00:00:01Z",
          message: {
            id: `m_${ch}`,
            role: "assistant",
            content: [{ type: "tool_use", id: `tu_${ch}`, name: "AskUserQuestion", input: { questions: [{ question: "Pick one?" }] } }],
          },
        },
        {
          type: "user",
          sessionId: cSid,
          cwd: root,
          timestamp: "2026-12-21T00:00:02Z",
          toolUseResult: { answers: { "Pick one?": `answer_${ch}` } },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${ch}`, content: `ok_${ch}` }] },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n";

    writeFileSync(cPath, makeClaudeFile("A"));
    const cSess = new ClaudeSession(cSid, store.sessionBridge(), root, "claude-code");
    (cSess as any).filePath = cPath;
    expect(cSess.readDb()).toBe(true);
    expect(String(cSess.fullItem("s2")?.tool?.output)).toBe("A1: answer_A");

    // Corrupt only the result line's tool_use_id in place (keeping call line intact): fullItem must not attach mismatched toolUseResult.
    const rawLines = readFileSync(cPath, "utf8").trim().split("\n");
    const foreignRes = JSON.parse(rawLines[2]);
    foreignRes.toolUseResult = { answers: { "Pick one?": "FOREIGN_LEAK" } };
    foreignRes.message.content[0].tool_use_id = "tu_OTHER";
    writeFileSync(cPath, [rawLines[0], rawLines[1], JSON.stringify(foreignRes)].join("\n") + "\n");
    expect(String(cSess.fullItem("s2")?.tool?.output)).toBe("A1: answer_A");

    // Atomic replace with same-size B file: readDb() rebuilds cleanly.
    writeFileSync(`${cPath}.tmp`, makeClaudeFile("B"));
    renameSync(`${cPath}.tmp`, cPath);
    expect(cSess.readDb()).toBe(true);
    expect(String(cSess.fullItem("s2")?.tool?.output)).toBe("A1: answer_B");

    // Mid-file in-place reorder + append (preserving >4KB head and >4KB tail of old prefix):
    // 1) Codex web_search_call without call_id (ABZ -> BAZX + Y) must never cross-read B into cached A,
    //    and invalidating the stale index lets the next readDb() converge to consistent B/B.
    const wsSid = "99999999-1111-2222-3333-666666666666";
    const wsPath = join(root, `rollout-${wsSid}.jsonl`);
    const wsHeader = JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-21T00:00:00Z",
      payload: { type: "user_message", message: "H".repeat(5200) },
    });
    const wsLine = (ch: string, sec: number) =>
      JSON.stringify({
        type: "response_item",
        timestamp: `2026-12-21T00:00:0${sec}Z`,
        payload: { type: "web_search_call", status: "completed", action: { type: "search", query: ch.repeat(5000) } },
      });
    writeFileSync(wsPath, [wsHeader, wsLine("A", 1), wsLine("B", 2), wsLine("Z", 3)].join("\n") + "\n");
    const wsSess = new CodexSession(wsSid, store.sessionBridge(), root, "codex");
    (wsSess as any).filePath = wsPath;
    expect(wsSess.readDb()).toBe(true);
    expect(wsSess.dbItems.length).toBe(4);
    expect(String(wsSess.fullItem("s2")?.tool?.args)).toContain("A".repeat(5000));

    // Rewrite ABZ -> BAZX in place (same inode, head > 4KB and tail Z > 4KB unchanged).
    writeFileSync(wsPath, [wsHeader, wsLine("B", 1), wsLine("A", 2), wsLine("Z", 3), wsLine("X", 4)].join("\n") + "\n");
    expect(wsSess.readDb()).toBe(true);
    expect(wsSess.dbItems.length).toBe(5);
    expect(String(wsSess.dbItems.find((i) => i.id === "s2")?.tool?.summary)).toContain("AAAA");
    // On-demand detail detects line CRC mismatch, falls back to cached A (no cross-read of B), and invalidates index.
    const wsDetail = wsSess.fullItem("s2");
    expect(String(wsDetail?.tool?.args)).toContain("AAAA");
    expect(String(wsDetail?.tool?.args)).not.toContain("BBBB");
    // Appending Y triggers full rebuild from invalidated index -> summary and fullItem converge to B/B.
    writeFileSync(wsPath, [wsHeader, wsLine("B", 1), wsLine("A", 2), wsLine("Z", 3), wsLine("X", 4), wsLine("Y", 5)].join("\n") + "\n");
    expect(wsSess.readDb()).toBe(true);
    expect(wsSess.dbItems.length).toBe(6);
    expect(String(wsSess.dbItems.find((i) => i.id === "s2")?.tool?.summary)).toContain("BBBB");
    expect(String(wsSess.fullItem("s2")?.tool?.args)).toContain("B".repeat(5000));

    // 2) Codex shell_command keeping the SAME call_id and name, rewritten mid-file + appended.
    const shSid = "99999999-1111-2222-3333-777777777777";
    const shPath = join(root, `rollout-${shSid}.jsonl`);
    const shTail = JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-21T00:00:05Z",
      payload: { type: "user_message", message: "T".repeat(5200) },
    });
    const shPair = (ch: string) => [
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-21T00:00:01Z",
        payload: { type: "function_call", name: "shell_command", call_id: "same_cid", arguments: JSON.stringify({ command: ch.repeat(4500) }) },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-21T00:00:02Z",
        payload: { type: "function_call_output", call_id: "same_cid", output: ch.repeat(5000) },
      }),
    ];
    writeFileSync(shPath, [wsHeader, ...shPair("A"), shTail].join("\n") + "\n");
    const shSess = new CodexSession(shSid, store.sessionBridge(), root, "codex");
    (shSess as any).filePath = shPath;
    expect(shSess.readDb()).toBe(true);
    expect(String(shSess.fullItem("s2")?.tool?.command)).toBe("A".repeat(4500));
    const shExtra = JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-21T00:00:06Z",
      payload: { type: "user_message", message: "extra append" },
    });
    writeFileSync(shPath, [wsHeader, ...shPair("B"), shTail, shExtra].join("\n") + "\n");
    expect(shSess.readDb()).toBe(true);
    expect(String(shSess.dbItems.find((i) => i.id === "s2")?.tool?.command)).toContain("AAAA");
    // Same call_id & name, but line CRC mismatch blocks B from leaking into cached A.
    expect(String(shSess.fullItem("s2")?.tool?.command)).toContain("AAAA");
    expect(String(shSess.fullItem("s2")?.tool?.command)).not.toContain("BBBB");
    // Next readDb() rebuilds cleanly to consistent B/B.
    expect(shSess.readDb()).toBe(true);
    expect(String(shSess.dbItems.find((i) => i.id === "s2")?.tool?.command)).toContain("BBBB");
    expect(String(shSess.fullItem("s2")?.tool?.command)).toBe("B".repeat(4500));

    store.telemetry.close();
  });

  it("preserves full web_search_call and shell details in .jsonl.zst after multibyte UTF-8 prefixes", () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const sid = "aaaaaaaa-1111-2222-3333-666666666666";
    const query = "Q".repeat(5000);
    const cmd = "echo " + "S".repeat(4500);
    const plain = join(root, `rollout-${sid}.jsonl`);
    const zst = `${plain}.zst`;
    writeFileSync(
      plain,
      [
        { type: "session_meta", payload: { id: sid, cwd: root, timestamp: "2026-12-21T00:00:00Z" } },
        { type: "event_msg", timestamp: "2026-12-21T00:00:01Z", payload: { type: "user_message", message: "你好世界🚀多字节前缀" } },
        {
          type: "response_item",
          timestamp: "2026-12-21T00:00:02Z",
          payload: { type: "web_search_call", status: "completed", action: { type: "search", query } },
        },
        {
          type: "response_item",
          timestamp: "2026-12-21T00:00:03Z",
          payload: { type: "function_call", name: "shell_command", call_id: "cx_mb", arguments: JSON.stringify({ command: cmd }) },
        },
        {
          type: "response_item",
          timestamp: "2026-12-21T00:00:04Z",
          payload: { type: "function_call_output", call_id: "cx_mb", output: "R".repeat(5000) },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    execFileSync("zstd", ["-q", "-f", plain, "-o", zst]);

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const sPlain = new CodexSession(sid, store.sessionBridge(), root, "codex");
    (sPlain as any).filePath = plain;
    sPlain.readDb();
    const sZst = new CodexSession(sid, store.sessionBridge(), root, "codex");
    (sZst as any).filePath = zst;
    sZst.readDb();

    const plainSearch = sPlain.fullItem("s2");
    const zstSearch = sZst.fullItem("s2");
    expect(JSON.stringify(zstSearch?.tool)).toBe(JSON.stringify(plainSearch?.tool));
    expect(String(zstSearch?.tool?.args)).toContain(query);
    expect(String(sZst.fullItem("s3")?.tool?.command)).toBe(cmd);
    store.telemetry.close();
  });

  it("bypasses the 10s missing-file negative cache on direct reads and runUplink while throttling background polls", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    mkdirSync(join(CODEX_SHARED, "sessions"), { recursive: true });

    const sidDirect = "bbbbbbbb-1111-2222-3333-444444444444";
    const sidUplink = "bbbbbbbb-1111-2222-3333-555555555555";
    const rolloutDirect = join(CODEX_SHARED, "sessions", `rollout-${sidDirect}.jsonl`);
    const rolloutUplink = join(CODEX_SHARED, "sessions", `rollout-${sidUplink}.jsonl`);

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    const sDirect = new CodexSession(sidDirect, store.sessionBridge(), root, "codex");
    const sUplink = new CodexSession(sidUplink, store.sessionBridge(), root, "codex");
    store.sessions.set(sidDirect, sDirect);
    store.sessions.set(sidUplink, sUplink);

    // Prime missingScanAt on both sessions before files exist.
    expect(sDirect.readDb(true)).toBe(false);
    expect(sUplink.readDb(true)).toBe(false);
    expect(sDirect.dbItems).toEqual([]);

    const lines = (sid: string) =>
      [
        { type: "session_meta", payload: { id: sid, cwd: root, timestamp: "2026-12-21T00:00:00Z" } },
        { type: "event_msg", timestamp: "2026-12-21T00:00:01Z", payload: { type: "user_message", message: "hello" } },
        {
          type: "response_item",
          timestamp: "2026-12-21T00:00:02Z",
          payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "world" }] },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n";

    writeFileSync(rolloutDirect, lines(sidDirect));
    writeFileSync(rolloutUplink, lines(sidUplink));
    try {
      // Background poll still throttles within 10s, whereas direct readDb() immediately finds the rollout.
      expect(sDirect.readDb(true)).toBe(false);
      expect(sDirect.readDb()).toBe(true);
      expect(sDirect.dbItems.length).toBe(2);

      // runUplink bypasses the negative cache and immediately discovers + pushes sUplink.
      const res = await runUplink(store, "box", { dry: true, stateDir: state });
      expect(res.failed).toBe(0);
      expect(res.pushed).toBe(2);
      expect(sUplink.dbItems.length).toBe(2);
    } finally {
      store.telemetry.close();
      rmSync(rolloutDirect, { force: true });
      rmSync(rolloutUplink, { force: true });
    }
  });

  it("invalidates ArtifactsManager boardNames cache immediately across async scanAll slices", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    const artifactsDir = join(root, "artifacts");
    const brainRoot = join(agyDir, "brain");
    mkdirSync(state, { recursive: true });
    mkdirSync(brainRoot, { recursive: true });

    const sid = "cccccccc-1111-2222-3333-444444444444";
    for (let i = 0; i < 800; i++) {
      mkdirSync(join(brainRoot, `conv-${String(i).padStart(4, "0")}`), { recursive: true });
    }
    mkdirSync(join(brainRoot, sid), { recursive: true });
    mkdirSync(join(artifactsDir, "before"), { recursive: true });
    mkdirSync(join(artifactsDir, "after"), { recursive: true });
    writeFileSync(join(artifactsDir, "before", "test.html"), "before");
    writeFileSync(join(artifactsDir, "after", "test.html"), "after");

    const store = new Store({ agyDir, stateDir: state, artifactsDir, readOnly: true });
    store.boardDirectory({ agents: { before: { session: sid, label: "Before" } } });
    expect(readFileSync(store.artifacts.resolveBrainFile(sid, ["test.html"]).safePath, "utf8")).toBe("before");

    // Start scanAll() (yields across 800 dirs), update boardDirectory mid-scan, and read immediately.
    const scanning = store.artifacts.scanAll();
    store.boardDirectory({ agents: { after: { session: sid, label: "After" } } });
    expect(readFileSync(store.artifacts.resolveBrainFile(sid, ["test.html"]).safePath, "utf8")).toBe("after");
    await scanning;
    expect(readFileSync(store.artifacts.resolveBrainFile(sid, ["test.html"]).safePath, "utf8")).toBe("after");
    store.telemetry.close();
  });
});

describe("cost pricing & 72h timeline", () => {
  it("computes metered cost, 72h timeline buckets, and perf summary", () => {
    expect(priceKey("antigravity/gemini-4-neon-high")).toBe("gemini-4-neon");
    expect(priceKey("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    const c = new Cost("claude-opus-5-5");
    c.add("claude-opus-5-5", { input: 10_000, cacheRead: 100_000, output: 2_000 });
    const res = c.result();
    expect(res).not.toBeNull();
    expect(res!.total).toBeGreaterThan(0);
    expect(res!.models.length).toBe(1);

    const now = Date.now() / 1000;
    const records = [
      { at: now - 3600, model: "claude-opus-5-5", input: 5000, output: 1000, cached: 20000, streaming: 2.0, ttft: 0.4 },
      { at: now - 600, model: "claude-opus-5-5", input: 4000, output: 800, cached: 15000, streaming: 1.5, ttft: 0.3 },
    ];
    const tl = timeline72h(records, { end: now }, now, "claude-opus-5-5");
    expect(tl.hourlySpend.length).toBe(72);
    expect(tl.hourlySpend.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(tl.spend1m.length).toBe(60);
    expect(tl.calls1m.length).toBe(60);
    expect(tl.spend1m.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(tl.calls1m.reduce((a, b) => a + b, 0)).toBe(1);
    const perf = perfSummary(records);
    expect(perf).not.toBeNull();
    expect(perf!.sampleCalls).toBe(2);
    expect(perf!.ttftAvg).toBe(0.35);
    expect(perf!.ttftP50).toBe(0.4);
    expect(perf!.decode).toBeGreaterThan(500);
    expect(perf!.prefill).toBeGreaterThan(10_000);
  });

  it("serializeBoundedJson preserves in-budget args losslessly and truncates oversized args as valid JSON", () => {
    // 50,000-char command fits comfortably inside DETAIL_FULL (60,000) without truncation
    const bigButFits = "a".repeat(50_000);
    const outFull = serializeBoundedJson({ command: bigButFits }, DETAIL_FULL);
    expect(outFull.length).toBeLessThanOrEqual(DETAIL_FULL);
    expect((JSON.parse(outFull) as Record<string, unknown>).command).toBe(bigButFits);

    // 500-char Write content fits inside DETAIL_SHORT (600) without truncation
    const writeContent = "w".repeat(500);
    const outShort = serializeBoundedJson({ content: writeContent }, 600);
    expect(outShort.length).toBeLessThanOrEqual(600);
    expect((JSON.parse(outShort) as Record<string, unknown>).content).toBe(writeContent);

    // Short 81-item array fits well inside limit and must NOT be clipped at 80 items
    const shortArr = Array.from({ length: 81 }, (_, i) => i);
    const outArr = serializeBoundedJson({ items: shortArr }, DETAIL_FULL);
    const parsedArr = JSON.parse(outArr) as Record<string, unknown>;
    expect(parsedArr.items).toEqual(shortArr);

    const hugeCmd = "x".repeat(60_005);
    const out = serializeBoundedJson({ cmd: hugeCmd, workdir: "/tmp/demo" }, DETAIL_FULL);
    expect(out.length).toBeLessThanOrEqual(DETAIL_FULL);
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed.workdir).toBe("/tmp/demo");
    expect(typeof parsed.cmd).toBe("string");
    expect((parsed.cmd as string).endsWith("\n…")).toBe(true);

    // Oversized array + deep nesting exceeding limit fall back to bounded valid JSON
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 18; i++) deep = { next: deep };
    const oversizedItems = Array.from({ length: 120 }, (_, i) => `item-${i}-${"z".repeat(40)}`);
    const boundedRaw = serializeBoundedJson({ deep, items: oversizedItems }, 4000);
    expect(boundedRaw.length).toBeLessThanOrEqual(4000);
    const boundedDeep = JSON.parse(boundedRaw) as Record<string, unknown>;
    expect(Array.isArray(boundedDeep.items)).toBe(true);
    expect((boundedDeep.items as unknown[]).length).toBe(81);
  });
});

it("recovers AGY command, exit and output before UI clipping, including failed commands", () => {
  // Protobuf step_payload: 140.2.3.10.3 is the rendered command.
  const field = (id: number, bytes: number[]) => {
    const tag = id * 8 + 2;
    return [...(tag < 128 ? [tag] : [128 | (tag & 127), tag >> 7]), bytes.length, ...bytes];
  };
  const command = [...field(1, [...Buffer.from("exit 3")]), 24, 3, ...field(4, [...Buffer.from("error")])];
  const payload = Buffer.from(field(140, field(2, field(3, field(10, field(3, command))))));
  expect(stepItems(1, 132, 7, payload, "board")[0].tool).toEqual({ io: { input: "exit 3", exit_code: 3, output: "error" } });
  const args = field(3, [...Buffer.from(JSON.stringify({ Path: "runtime.env" }))]);
  const read = Buffer.from([...field(5, field(4, [...field(2, [...Buffer.from("read_file")]), ...args])),
    ...field(140, field(2, field(1, [...Buffer.from("local fixture")])))]);
  expect(stepItems(1, 132, 3, read)[0].tool.output).toBe("local fixture");
  expect(stepItems(1, 132, 3, read, "board")[0].tool.io).toEqual({ input: "runtime.env" });
  expect(stepItems(1, 132, 7, payload)[0].tool.io).toBeUndefined();
});

it("currentTurnActiveStep returns only the latest in_progress step from the current turn", () => {
  // Latest in_progress step in current turn (respecting ord order and picking the newest in_progress).
  expect(
    currentTurnActiveStep([
      { id: "u1", ord: 10, kind: "user", text: "Start work" },
      {
        id: "t2",
        ord: 25,
        kind: "tool",
        tool: {
          name: "update_steps",
          steps: [
            { title: "Read files", status: "done" },
            { title: "Edit Hub", status: "in_progress" },
            { title: "Verify Swift", status: "in_progress" },
          ],
        },
      },
      { id: "t1", ord: 20, kind: "tool", tool: { name: "update_steps", steps: [{ title: "Older step", status: "in_progress" }] } },
      { id: "t3", ord: 30, kind: "tool", tool: { name: "run_command", doing: "npm test" } },
    ]),
  ).toBe("Verify Swift");

  // Unclosed in_progress step from an earlier turn must NOT leak across a user/inbox/wake boundary.
  expect(
    currentTurnActiveStep([
      { id: "u1", ord: 10, kind: "user", text: "Turn 1" },
      { id: "t1", ord: 20, kind: "tool", tool: { name: "update_steps", steps: [{ title: "Stale step from 4h ago", status: "in_progress" }] } },
      { id: "w2", ord: 30, kind: "wake", text: "Turn 2 wake" },
      { id: "t2", ord: 40, kind: "tool", tool: { name: "read_file" } },
    ]),
  ).toBeNull();

  // When the latest checklist in this turn has all steps completed, do NOT fall back to an earlier in_progress checklist.
  expect(
    currentTurnActiveStep([
      { id: "u1", ord: 10, kind: "inbox", text: "Task brief" },
      { id: "t1", ord: 20, kind: "tool", tool: { name: "update_steps", steps: [{ title: "Step A", status: "in_progress" }] } },
      { id: "t2", ord: 30, kind: "tool", tool: { name: "update_steps", steps: [{ title: "Step A", status: "done" }] } },
    ]),
  ).toBeNull();

  // Mid-turn steer (`turn_start: false`) and queued future-turn messages (`queued: true`) do NOT cut off the current turn's active step.
  expect(
    currentTurnActiveStep([
      { id: "u1", ord: 10, kind: "user", text: "Start turn" },
      { id: "t1", ord: 20, kind: "tool", tool: { name: "update_plan", steps: [{ title: "Verify", status: "in_progress" }] } },
      { id: "u2", ord: 30, kind: "user", turn_start: false, text: "Mid-turn steer" },
      { id: "u3", ord: 40, kind: "user", queued: true, text: "Queued for next turn" },
    ]),
  ).toBe("Verify");

  // A genuine new turn (`turn_start: true` or omitted without queued) still cuts off the prior turn's step.
  expect(
    currentTurnActiveStep([
      { id: "u1", ord: 10, kind: "user", text: "Turn 1" },
      { id: "t1", ord: 20, kind: "tool", tool: { name: "update_plan", steps: [{ title: "Verify", status: "in_progress" }] } },
      { id: "u2", ord: 30, kind: "user", turn_start: true, text: "Turn 2" },
    ]),
  ).toBeNull();
});

it("GET /v1/board exposes Codex live ACP plan and preserves rollout steps across mid-turn steers and queued inputs", async () => {
  const root = makeTemp();
  const state = join(root, "state");
  const agyDir = join(root, "agy");
  mkdirSync(state, { recursive: true });
  mkdirSync(agyDir, { recursive: true });

  const store = new Store({ agyDir, stateDir: state, readOnly: true });
  const sidAcp = "cccccccc-1111-2222-3333-444444444444";
  const sidRollout = "dddddddd-1111-2222-3333-444444444444";

  // 1) Codex session with live ACP `notePlan` (not yet in rollout JSONL).
  const sAcp = new CodexSession(sidAcp, store.sessionBridge(), root, "codex");
  store.sessions.set(sidAcp, sAcp);
  store.board.set(sidAcp, "codex-acp");
  sAcp.turn = true;
  sAcp.stream = newStreamState(store.now());
  const filePath = join(root, "rollout.jsonl");
  Object.assign(sAcp, { filePath });
  writeCodexRollout(filePath, sidAcp, root);
  sAcp.readDb();
  sAcp.flushItems(true);
  const since = store.events.seq;
  sAcp.notePlan({
    sessionUpdate: "plan",
    entries: [
      { content: "Inspect diff", status: "completed" },
      { content: "Build", status: "in_progress" },
    ],
  });

  // 2) Codex session with rollout-backed update_plan + same-turn steer (`turn_start: false`) + queued next-turn user item.
  const sRoll = new CodexSession(sidRollout, store.sessionBridge(), root, "codex");
  store.sessions.set(sidRollout, sRoll);
  store.board.set(sidRollout, "codex-rollout");
  sRoll.turn = true;
  const stepTs = Math.floor(store.now()) - 1;
  sRoll.dbItems = [
    { id: "u1", ord: 10, kind: "user", turn_start: true, text: "Run verification" },
    { id: "p1", ord: 20, kind: "tool", ts: stepTs, tool: { name: "update_plan", steps: [{ title: "Verify", status: "in_progress" }] } },
    { id: "u2", ord: 30, kind: "user", turn_start: false, text: "Check edge case too" },
  ];
  const queuedPending = { id: "live1", ord: 2_050_000_001, kind: "user", queued: true, text: "Follow-up after turn", ts: store.now(), base: 1 };
  sRoll.pending.push(queuedPending);
  sRoll.queue.push(queuedPending);
  store.scanned = true;

  const pluginStats = new PluginStats({ state, convDirs: [agyDir], claudeDir: null, codexDir: null, enabled: () => ({}) });
  const agentUse = new AgentUse(join(state, "usage.db"), [agyDir], undefined, "", "");
  const router = buildRouter({ store, pluginStats, agentUse, startedAt: Date.now() / 1000, readOnly: true });
  const server = await listen((req) => router.handle(req), 0, "127.0.0.1");
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    pluginStats.stop();
    agentUse.stop();
    store.telemetry.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const board = (await (await fetch(`${base}/v1/board`)).json()) as {
    now: number;
    working: string[];
    active_steps: Record<string, string>;
    active_step_ts: Record<string, number>;
  };
  expect(board.now).toBeGreaterThan(0);
  expect(board.working).toContain(sidAcp);
  expect(board.working).toContain(sidRollout);
  expect(board.active_steps[sidAcp]).toBe("Build");
  expect(board.active_step_ts[sidAcp]).toBeGreaterThan(0);
  expect(board.active_steps[sidRollout]).toBe("Verify");
  expect(board.active_step_ts[sidRollout]).toBe(stepTs);

  sAcp.flushItems(false);
  const url = `${base}/v1/sessions/${sidAcp}`;
  const { session } = await (await fetch(url + "?limit=1")).json() as {
    session: { items: { id: string }[]; progress: unknown };
  };
  const latest = session.items.at(-1)!.id;
  expect.soft(latest).toBe(sAcp.dbItems.at(-1)!.id);
  expect.soft((await fetch(`${url}/items/${latest}`)).status).toBe(200);
  expect(session.progress).toMatchObject({ groups: [{ steps: [{ title: "Inspect diff" }, { title: "Build" }] }] });
  sAcp.notePlan({ sessionUpdate: "plan_removed" });
  sAcp.flushItems(false);
  store.events.emit("end_of_test");
  const response = await fetch(`${base}/v1/events?since=${since}`, { signal: AbortSignal.timeout(3000) });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let data = "";
  while (!data.includes("end_of_test")) {
    const { value, done } = await reader.read();
    expect(done).toBe(false);
    data += value;
  }
  await reader.cancel();
  const events = data.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  expect(events.filter(e => e.session === sidAcp)).toMatchObject([
    { type: "progress", progress: session.progress }, { type: "progress", progress: null },
  ]);

  // Once a genuine uncommitted new-turn user prompt arrives, prior rollout step is cleared.
  sRoll.pending.push({ id: "live2", ord: 2_050_000_002, kind: "user", turn_start: true, text: "Brand new turn", ts: store.now(), base: 99 });
  const boardAfterNewTurn = (await (await fetch(`${base}/v1/board`)).json()) as {
    active_steps: Record<string, string>;
  };
  expect(boardAfterNewTurn.active_steps[sidAcp]).toBeUndefined();
  expect(boardAfterNewTurn.active_steps[sidRollout]).toBeUndefined();

  // stepFrame preserves `turn_start: false` on mid-turn steers so Hub does not treat them as new turn boundaries.
  const steerFrame = stepFrame(sRoll, { id: "u2", kind: "user", turn_start: false, text: "Also check app" }, "Also check app");
  expect(steerFrame.turn_start).toBe(false);
  const openerFrame = stepFrame(sRoll, { id: "u1", kind: "user", turn_start: true, text: "Run verification" }, "Run verification");
  expect(openerFrame.turn_start).toBeUndefined();
});

it("computeBoardState exposes active_steps only for currently working board sessions", async () => {
  const root = makeTemp();
  const state = join(root, "state");
  const agyDir = join(root, "agy");
  mkdirSync(state, { recursive: true });
  mkdirSync(agyDir, { recursive: true });

  const store = new Store({ agyDir, stateDir: state, readOnly: true });
  const sidWork = "aaaaaaaa-1111-2222-3333-444444444444";
  const sidIdle = "bbbbbbbb-1111-2222-3333-444444444444";
  const sWork = store.catalogSession(sidWork, "cli");
  const sIdle = store.catalogSession(sidIdle, "cli");
  store.board.set(sidWork, "worker-a");
  store.board.set(sidIdle, "worker-b");

  sWork.turn = true;
  sWork.dbItems = [
    { id: "u1", ord: 1, kind: "user", text: "Implement feature" },
    { id: "s2", ord: 2, kind: "tool", tool: { name: "update_steps", steps: [{ title: "Run end-to-end checks", status: "in_progress" }] } },
  ];
  sIdle.turn = false;
  sIdle.dbItems = [
    { id: "u1", ord: 1, kind: "user", text: "Old turn" },
    { id: "s2", ord: 2, kind: "tool", tool: { name: "update_steps", steps: [{ title: "Abandoned step", status: "in_progress" }] } },
  ];
  store.scanned = true;

  const board = await store.boardState();
  expect(board.working).toContain(sidWork);
  expect(board.active_steps).toEqual({ [sidWork]: "Run end-to-end checks" });
  store.telemetry.close();
});

function pbVarint(n: number): number[] {
  const out: number[] = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
}
function pbFieldVarint(fno: number, val: number): Buffer {
  return Buffer.from([...pbVarint((fno << 3) | 0), ...pbVarint(val)]);
}
function pbFieldBytes(fno: number, body: Buffer): Buffer {
  return Buffer.from([...pbVarint((fno << 3) | 2), ...pbVarint(body.length), ...body]);
}
function pbTimestamp(secs: number): Buffer {
  return pbFieldVarint(1, secs);
}
function pbStepMetadata(created: number, completed = 0): Buffer {
  const parts = [pbFieldBytes(1, pbTimestamp(created))];
  if (completed > 0) parts.push(pbFieldBytes(8, pbTimestamp(completed)));
  return Buffer.concat(parts);
}
function pbStepPayload(created: number, completed = 0): Buffer {
  return pbFieldBytes(5, pbStepMetadata(created, completed));
}
function pbGenMetadata(stepIndices: number[], input: number, cacheRead: number, output: number): Buffer {
  const usage = Buffer.concat([pbFieldVarint(2, input), pbFieldVarint(3, output), pbFieldVarint(5, cacheRead)]);
  const chatModel = pbFieldBytes(4, usage);
  const packed = Buffer.from(stepIndices.flatMap(pbVarint));
  return Buffer.concat([pbFieldBytes(1, chatModel), pbFieldBytes(2, packed)]);
}

it("emits one compaction timestamp per Antigravity checkpoint even when compaction takes >60s", () => {
  const root = makeTemp();
  const state = join(root, "state");
  const agyDir = join(root, "agy");
  mkdirSync(state, { recursive: true });
  mkdirSync(agyDir, { recursive: true });

  const sid = "cccccccc-1111-2222-3333-444444444444";
  mkdirSync(join(agyDir, "conversations"), { recursive: true });
  const dbPath = join(agyDir, "conversations", `${sid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      metadata BLOB,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB,
      size INTEGER NOT NULL DEFAULT 0
    );
  `);

  const now = Math.floor(Date.now() / 1000);
  const c1Start = now - 4200;
  const c1End = c1Start + 102; // >60s dedup window
  const c2Start = now - 900;
  const c2End = c2Start + 80;  // >60s dedup window
  const failedStart = now - 300;
  const failedEnd = failedStart + 90;

  const insertStep = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)");
  insertStep.run(1, 15, 3, pbStepMetadata(c1Start - 60, c1Start - 55), pbStepPayload(c1Start - 60, c1Start - 55));
  insertStep.run(2, 23, 3, pbStepMetadata(c1Start, c1End), pbStepPayload(c1Start, c1End));
  insertStep.run(3, 15, 3, pbStepMetadata(c1End, c1End + 5), pbStepPayload(c1End, c1End + 5));
  insertStep.run(4, 23, 5, pbStepMetadata(c2Start, c2End), pbStepPayload(c2Start, c2End)); // CLEARED status
  insertStep.run(5, 15, 3, pbStepMetadata(c2End, c2End + 5), pbStepPayload(c2End, c2End + 5));
  insertStep.run(6, 23, 7, pbStepMetadata(failedStart, failedEnd), pbStepPayload(failedStart, failedEnd)); // FAILED checkpoint must not emit

  const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)");
  const g1 = pbGenMetadata([1], 12_000, 498_000, 400);
  const g2 = pbGenMetadata([3], 80_000, 0, 300);
  const g3 = pbGenMetadata([5], 82_000, 0, 300);
  insertGen.run(0, g1, g1.length);
  insertGen.run(1, g2, g2.length);
  insertGen.run(2, g3, g3.length);
  db.close();

  const store = new Store({ agyDir, stateDir: state, readOnly: true });
  const sess = store.catalogSession(sid, "cli");
  sess.readDb();
  expect(sess.stepTimes.get(2)).toBe(c1End);
  expect(sess.stepTimes.get(4)).toBe(c2End);
  const info = sessionInfo(sess) as {
    activity48h: { compactions: number[] };
    timeline72h: { compactions: number[] };
  };

  expect(info.activity48h.compactions).toEqual([c1Start, c2Start]);
  expect(info.timeline72h.compactions).toEqual([c1Start, c2Start]);
  store.telemetry.close();
});
