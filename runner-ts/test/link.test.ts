import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRouter } from "../src/api/routes";
import { acctCli } from "../src/cli/acct";
import { buildTempAgyHome, buildTempCodexHome, enforceQuotaGuard, QuotaGuardError } from "../src/cli/headless";
import { ClaudeSession } from "../src/engines/claude-session";
import { Link } from "../src/link/index";
import { PluginStats } from "../src/plugins/pluginstats";
import { Store } from "../src/store/index";
import { AgentUse } from "../src/usage/agentuse";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-link-test-"));
  temps.push(d);
  return d;
};

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("Embedded Link", () => {
  it("reports local capabilities, sessions, ownership and directory changes", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const sid = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const jsonl = join(root, `${sid}.jsonl`);
    writeFileSync(
      jsonl,
      [
        JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-19T12:00:00Z", message: { role: "user", content: "Ping" } }),
        JSON.stringify({
          type: "assistant",
          sessionId: sid,
          cwd: root,
          timestamp: "2026-12-19T12:00:01Z",
          message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Pong" }] },
        }),
      ].join("\n") + "\n",
    );

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.claude[sid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();
    store.booting = false;
    store.scanned = true;

    const pluginStats = new PluginStats({ state, convDirs: [agyDir], claudeDir: null, codexDir: null, enabled: () => ({}) });
    const agentUse = new AgentUse(join(state, "usage.db"), [agyDir], undefined, "", "");
    const router = buildRouter({ store, pluginStats, agentUse, startedAt: Date.now() / 1000, readOnly: true });

    const link = new Link(store, { enableServices: false, stateDir: state });
    cleanups.push(() => {
      link.halt();
      pluginStats.stop();
      agentUse.stop();
      store.telemetry.close();
    });
    const received: import("@agentix/protocol").RunnerMessage[] = [];
    const hello = await link.prepareLocal(msg => received.push(msg));
    link.activateLocal();
    expect(hello.messaging).toBe(2);
    expect(hello.recycle).toBe(2);
    const response = await router.handle({
      method: "GET", url: "/v1/sessions", headers: {}, body: Buffer.alloc(0),
      signal: new AbortController().signal, viaHub: true,
    });
    expect(response.status).toBe(200);
    if (!Buffer.isBuffer(response.body)) throw new Error("Expected a session list");
    expect(JSON.parse(response.body.toString()).sessions).toMatchObject([{ id: sid }]);
    link.handleHubMessage({ type: "whose", id: 9, conversation_id: sid });
    expect(received).toContainEqual(expect.objectContaining({ type: "whose_answer", id: 9, session_id: sid }));
    link.handleHubMessage({
      type: "names", agents: { w: { session: sid, label: "W", notify: true, explicit_messaging: true } },
      missing_titles: [], explicit_messaging_default: true, caps: { recycle: 2 },
    });
    expect(store.boardNames.get("w")).toBe(sid);
  });
});

describe("headless & acct CLI guards", () => {
  it("builds isolated ephemeral Agy and Codex homes, blocks bare -p guard, and fails closed on quota guard", async () => {
    const fakeHome = makeTemp();
    mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok-agy");
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(join(fakeHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "tok-codex" } }));

    const agyTmp = makeTemp();
    buildTempAgyHome(
      { id: "agy:a", engine: "antigravity", slot: "antigravity", label: "A", ui_name: "A", email: "a@example.com", default: true, auth: { kind: "agy-home" } },
      agyTmp,
      { realHome: fakeHome },
    );
    expect(existsSync(join(agyTmp, ".gemini", "antigravity-cli", "antigravity-oauth-token"))).toBe(true);

    const codexTmp = makeTemp();
    await buildTempCodexHome(
      { id: "codex:a", engine: "codex", slot: "codex", label: "C", ui_name: "C", email: "c@example.com", default: true, auth: { kind: "codex-oauth-dir" } },
      codexTmp,
      { realHome: fakeHome },
    );
    expect(existsSync(join(codexTmp, "config.toml"))).toBe(true);

    // Guard blocks bare `claude -p`
    const prevAllow = process.env.AGENTIX_ALLOW_RAW_EXEC;
    delete process.env.AGENTIX_ALLOW_RAW_EXEC;
    const rc = await acctCli(["guard", "claude", "-p", "hello"]);
    if (prevAllow !== undefined) process.env.AGENTIX_ALLOW_RAW_EXEC = prevAllow;
    expect(rc).toBe(2);

    // Quota guard fails closed when unreachable
    await expect(
      enforceQuotaGuard(
        { id: "claude:missing", engine: "claude-code", slot: "claude-code", label: "M", ui_name: "M", email: "", default: true, auth: { kind: "claude-oauth-dir", dir: join(fakeHome, "nonexistent") } },
        { minWeekly: 20, live: true, realHome: fakeHome },
      ),
    ).rejects.toThrow(QuotaGuardError);
  });
});
