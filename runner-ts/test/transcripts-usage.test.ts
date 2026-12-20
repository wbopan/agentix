import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { claudeFind, claudeGateway, claudeSessionMeta } from "../src/engines/claude";
import { ClaudeSession } from "../src/engines/claude-session";
import { CodexSession } from "../src/engines/codex-session";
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
    au.scan();
    const rows = au.agents(7, {}, { [cSid]: "Claude Demo", [xSid]: "Codex Demo" });
    expect(rows.length).toBe(2);
    expect(rows.some((r) => r.id === cSid && r.engine === "claude" && r.cost > 0)).toBe(true);
    expect(rows.some((r) => r.id === xSid && r.engine === "codex" && r.cost > 0)).toBe(true);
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
    const perf = perfSummary(records);
    expect(perf).not.toBeNull();
    expect(perf!.sampleCalls).toBe(2);
    expect(perf!.ttftAvg).toBe(0.35);
    expect(perf!.ttftP50).toBe(0.4);
    expect(perf!.decode).toBeGreaterThan(500);
    expect(perf!.prefill).toBeGreaterThan(10_000);
  });
});
