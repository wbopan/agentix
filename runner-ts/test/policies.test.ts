import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { agyCommand } from "../src/acp/host";
import { claudeConfigOptions, claudeSessionMeta, claudeEnv } from "../src/engines/claude";
import { codexConfigOptions, codexEnv } from "../src/engines/codex";
import { HOME, STATE } from "../src/env/paths";
import { buildAsrHotwords } from "../src/plugins/settings";
import { applyPolicies, policies, requiresReview } from "../src/policies";
import { buildOfferedEngines } from "../src/link/env-ops";
import { overlay, resetOverlay } from "../src/overlay";
import { runtimeSettings, writeRuntimeSetting } from "../src/plugins/runtime-settings";
import { Store } from "../src/store/index";
import { applyModelsFromResult } from "../src/store/turns";
import { buildUserMessagePayload } from "../src/transcript/messaging";
import { Session } from "../src/transcript/session";
import { Supervisor } from "../src/sync/services";

afterEach(() => { resetOverlay(); applyPolicies({}); });

it("uses the latest validated snapshot for engine launches, review and ASR", async () => {
  const body = {
    agyReviewPermissions: true, claudeThinkingDisplay: "omitted", codexFilterMcpConflicts: true,
    claudeMode: "acceptEdits", claudeDefaultModel: "opus@high", codexMode: "read-only",
    compactTokens: 360000, codexCompactTokens: 150000, codexProjectDocBytes: 20000,
    claudeDialogMinutes: 2, asrHotwords: ["Term", "term"], asrDynamic: false,
  };
  expect(applyPolicies(body)).toBe(true);
  expect(applyPolicies({ codexMode: true })).toBe(false);
  expect(JSON.parse(readFileSync(join(STATE, "policies.json"), "utf8"))).toEqual(body);
  expect(agyCommand()).not.toContain("--dangerously-skip-permissions");
  expect(requiresReview("agy")).toBe(true);
  expect(claudeConfigOptions(policies.claudeDefaultModel)).toEqual([
    { configId: "mode", value: "acceptEdits" }, { configId: "model", value: "opus" }, { configId: "effort", value: "high" },
  ]);
  expect(claudeSessionMeta().claudeCode.options).toMatchObject({
    extraArgs: { autocompact: "360000" }, env: { CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS: "120000" },
  });
  expect(claudeSessionMeta("haiku").claudeCode.options.extraArgs.autocompact).toBe("160000");
  expect(claudeEnv().CLAUDE_CODE_THINKING_DISPLAY).toBe("omitted");
  expect((await codexEnv()).DISABLE_MCP_CONFIG_FILTERING).toBe("false");
  expect(codexConfigOptions()[0].value).toBe("read-only");
  expect(JSON.parse((await codexEnv()).CODEX_CONFIG!)).toMatchObject({
    project_doc_max_bytes: 20000, model_auto_compact_token_limit: 150000, forced_login_method: "chatgpt",
  });
  expect(requiresReview("claude")).toBe(true);
  expect(requiresReview("codex")).toBe(true);
  expect(buildAsrHotwords().filter(t => t.toLowerCase() === "term")).toEqual(["Term"]);
  applyPolicies({});
  expect(agyCommand()).toContain("--dangerously-skip-permissions");
  expect(requiresReview("claude")).toBe(false);
  expect(requiresReview("codex")).toBe(false);
  expect(claudeSessionMeta().claudeCode.options.extraArgs.autocompact).toBe("500000");
  expect(JSON.parse((await codexEnv()).CODEX_CONFIG!)).not.toHaveProperty("model_auto_compact_token_limit");
});

it("stops a live managed service on disable without disclosing the command", async () => {
  const file = join(STATE, "environment.json");
  applyPolicies({});
  const save = (enabled: boolean) => writeFileSync(file, JSON.stringify({ services: [{ name: "timer", command: "sleep 30", enabled }] }));
  const supervisor = new Supervisor({ configPath: file, startAfterMs: 0 });
  save(true);
  supervisor.connected();
  try {
    await supervisor.tick();
    expect(supervisor.status()).toEqual([{ name: "timer", running: true }]);
    save(false);
    await supervisor.tick();
    expect(supervisor.status()).toEqual([{ name: "timer", running: false }]);
  } finally { await supervisor.halt(true); }
});

it("keeps completed bubbles aligned to Hub message IDs across policy changes", () => {
  const blocks = ["First", "Second", "Third", "Fourth", "Fifth"];
  const text = blocks.join("\n\n");
  const ids = blocks.map((_, i) => "msg_" + (i + 1));
  applyPolicies({ maxBubbles: 1 });
  expect(buildUserMessagePayload({ text }).bubbles).toEqual([text]);
  const historical = buildUserMessagePayload({ text }, "Sent " + ids.join(", "));
  expect(historical.ids).toEqual(ids);
  expect(historical.bubbles).toEqual(blocks);
  expect(historical.bubbles[historical.ids.indexOf("msg_5")]).toBe("Fifth");
  applyPolicies({ maxBubbles: 6 });
  expect(buildUserMessagePayload({ text }).bubbles).toEqual(blocks);
  expect(buildUserMessagePayload({ text }, "Sent msg_1").bubbles).toEqual([text]);
});

it("isolates unavailable runtime probes and rejects a reset without a guard status", async () => {
  const fail = () => { throw new Error("probe failed"); };
  overlay.egressGuardStatus = fail;
  overlay.driveMounted = fail;
  overlay.resetEgressGuard = fail;
  expect(await runtimeSettings("direct")).toMatchObject({ egress_guard: { available: false }, drive: { mounted: false } });
  await expect(writeRuntimeSetting({ resetEgressGuard: true })).rejects.toThrow("Egress guard unavailable");
});

it("offers the configured Claude model before the first catalog arrives", () => {
  applyPolicies({ claudeDefaultModel: "opus@high" });
  mkdirSync(join(HOME, ".local/bin"), { recursive: true });
  writeFileSync(join(HOME, ".local/bin/claude"), "", { flag: "wx", mode: 0o755 });
  const store = new Store();
  try {
    const offered = buildOfferedEngines([{
      id: "claude", family: "claude-code", models: [], model: store.claudeDefault, account_id: "", name: "", email: "",
    }]);
    expect(offered.claude.default).toBe("opus@high");
    expect(offered.claude.models).toContain("opus@high");
  } finally { store.telemetry.close(); }
});

it("remembers Claude's first reported model even under an override", () => {
  applyPolicies({ claudeDefaultModel: "opus@high" });
  const store = new Store();
  try {
    const session = new Session("example", "claude", store.sessionBridge());
    applyModelsFromResult(store, session, { configOptions: [
      { id: "model", currentValue: "haiku", options: [{ value: "haiku", name: "Haiku" }] },
    ] });
    expect(store.claudeDefault).toBe("opus@high");
    applyPolicies({});
    expect(store.claudeDefault).toBe("haiku");
    expect(JSON.parse(readFileSync(store.stateFile("claude-models.json"), "utf8")).model).toBe("haiku");
  } finally { store.telemetry.close(); }
});

it("stops the last disabled service after adopting it on restart", async () => {
  const configPath = join(STATE, "services-test.json");
  const options = { configPath, startAfterMs: 0 };
  const save = (enabled: boolean) => writeFileSync(configPath, JSON.stringify({ services: [{ name: "timer", command: "sleep 30", enabled }] }));
  const original = new Supervisor(options);
  save(true);
  original.connected();
  try {
    await original.tick();
    save(false);
    const restarted = new Supervisor(options);
    try {
      expect(restarted.status()).toEqual([{ name: "timer", running: true }]);
      restarted.connected();
      await restarted.tick();
      expect(restarted.status()).toEqual([{ name: "timer", running: false }]);
    } finally { await restarted.halt(true); }
  } finally { await original.halt(true); }
});
