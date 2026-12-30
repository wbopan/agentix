import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { agyCommand } from "../src/acp/host";
import { claudeConfigOptions, claudeSessionMeta, claudeEnv } from "../src/engines/claude";
import { codexConfigOptions, codexEnv } from "../src/engines/codex";
import { STATE } from "../src/env/paths";
import { buildAsrHotwords } from "../src/plugins/settings";
import { applyPolicies, policies, requiresReview } from "../src/policies";
import { Supervisor } from "../src/sync/services";

afterEach(() => { applyPolicies({}); });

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
