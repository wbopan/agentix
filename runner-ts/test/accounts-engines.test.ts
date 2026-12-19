import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountError,
  loadAccounts,
  normalizeEngine,
  resolveAccount,
  scrubEngineEnv,
} from "../src/engines/accounts";
import { agySocket, agySocketAccount, ensureShim } from "../src/engines/agy";
import { claudeConfigOptions, claudeModelAfter, claudeModels, claudeProjectDir } from "../src/engines/claude";
import { codexCuratedModels, codexModels } from "../src/engines/codex";
import { parseCodexUsage } from "../src/engines/codex-rollout";

const temps: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-acct-test-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("accounts registry", () => {
  it("loads accounts.json, normalizes engines, resolves fail-closed, and scrubs env", () => {
    const root = makeTemp();
    const state = join(root, ".local", "share", "agentix");
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(state, "accounts.json"),
      JSON.stringify({
        accounts: [
          { id: "agy:alice", engine: "antigravity", slot: "antigravity", label: "Alice", email: "alice@example.com", default: true, auth: { kind: "agy-home" } },
          { id: "agy:bob", engine: "antigravity", slot: "antigravity-2", label: "Bob", email: "bob@example.com", auth: { kind: "agy-home", home: join(root, ".agy-accounts", "bob") } },
          { id: "claude:alice", engine: "claude-code", slot: "claude-code", label: "Claude", email: "alice@example.com", default: true, auth: { kind: "claude-oauth-dir", dir: join(root, ".claude-a") } },
        ],
      }),
    );

    const list = loadAccounts({ state, home: root });
    expect(list.length).toBe(3);
    expect(normalizeEngine("agy")).toBe("antigravity");
    expect(normalizeEngine("claude")).toBe("claude-code");

    const hit = resolveAccount("agy:bob", null, { allowDefault: false, accounts: list });
    expect(hit.slot).toBe("antigravity-2");

    // Ambiguous email across antigravity and claude-code fails closed without engine
    expect(() => resolveAccount("alice@example.com", null, { allowDefault: false, accounts: list })).toThrow(AccountError);
    expect(resolveAccount("alice@example.com", "claude", { allowDefault: false, accounts: list }).id).toBe("claude:alice");
    expect(() => resolveAccount(null, "antigravity", { allowDefault: false, accounts: list })).toThrow(AccountError);

    const scrubbed = scrubEngineEnv({
      PATH: "/usr/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "secret",
      ANTIGRAVITY_FOO: "bar",
      CODEX_THREAD_ID: "tid",
      KEEP_ME: "yes",
    });
    expect(scrubbed.KEEP_ME).toBe("yes");
    expect(scrubbed.CLAUDECODE).toBeUndefined();
    expect(scrubbed.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(scrubbed.ANTIGRAVITY_FOO).toBeUndefined();
    expect(scrubbed.CODEX_THREAD_ID).toBeUndefined();
  });
});

describe("engine adapters (agy, claude, codex)", () => {
  it("builds isolated agy HOME shims preserving private login dirs and sharing conversations", () => {
    const real = makeTemp();
    const shim = join(real, ".agy-accounts", "secondary");
    mkdirSync(join(real, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(join(real, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "primary-token");
    writeFileSync(join(real, ".gitconfig"), "[user]\nname=Alice\n");

    const acc = {
      id: "agy:secondary",
      engine: "antigravity" as const,
      slot: "antigravity-2",
      label: "Secondary",
      ui_name: "Secondary",
      email: "sec@example.com",
      default: false,
      auth: { kind: "agy-home", home: shim },
    };
    expect(ensureShim(acc, real)).toBe(shim);
    expect(lstatSync(join(shim, ".gitconfig")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(shim, ".gitconfig"))).toBe(join(real, ".gitconfig"));
    expect(lstatSync(join(shim, ".gemini", "antigravity-cli", "conversations")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(shim, ".gemini", "antigravity-cli", "log")).isDirectory()).toBe(true);
    expect(lstatSync(join(shim, ".gemini", "antigravity-cli", "log")).isSymbolicLink()).toBe(false);

    const sock = agySocket("/tmp/project", "antigravity");
    expect(agySocketAccount(sock, "/tmp/project")).toBe("antigravity");
  });

  it("parses Claude config options, models, and project dir hashing", () => {
    const [models, def] = claudeModels([
      {
        id: "model",
        currentValue: "opus",
        options: [
          { value: "opus", name: "Opus 5.5" },
          { value: "haiku", name: "Haiku 5.5" },
        ],
      },
      {
        id: "thought_level",
        currentValue: "high",
        options: [{ value: "low" }, { value: "high" }],
      },
    ]);
    expect(def).toBe("opus@high");
    expect(models.some((m) => m.id === "opus@high")).toBe(true);
    expect(models.some((m) => m.id === "haiku")).toBe(true);
    expect(claudeConfigOptions("opus@high")).toEqual([
      { configId: "mode", value: "bypassPermissions" },
      { configId: "model", value: "opus" },
      { configId: "effort", value: "high" },
    ]);
    expect(claudeModelAfter("opus", [{ id: "model", currentValue: "opus" }, { id: "effort", currentValue: "medium" }])).toBe("opus@medium");
    expect(claudeProjectDir("/home/ada/proj")).toContain("-home-ada-proj");
  });

  it("curates Codex models and parses Codex usage limits", () => {
    const curated = codexCuratedModels();
    expect(curated.length).toBeGreaterThan(0);
    const [models, def] = codexModels([{ id: "model", currentValue: "gpt-6.3-astra" }, { id: "reasoning_effort", currentValue: "high" }]);
    expect(models.length).toBeGreaterThan(0);
    expect(def).toBe("gpt-6.3-astra@high");

    const [plan, limits] = parseCodexUsage({
      plan_type: "pro",
      rate_limit: {
        primary_window: { used_percent: 25, reset_at: 1800000000, limit_window_seconds: 18000 },
        secondary_window: { used_percent: 40, reset_at: 1800500000, limit_window_seconds: 604800 },
      },
    });
    expect(plan).toBe("ChatGPT Pro");
    expect(limits.find((l) => l.id === "five_hour")?.remaining).toBeCloseTo(0.75);
    expect(limits.find((l) => l.id === "weekly_all")?.remaining).toBeCloseTo(0.6);
  });
});
