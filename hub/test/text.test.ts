import { describe, expect, it, vi } from "vitest";
import { sameEngineFamily } from "../src/text";
import { retried } from "../src/text";

describe("retried", () => {
  it("asks again after each delay until there is an answer", async () => {
    const answers = [undefined, undefined, "c1"];
    const slept: number[] = [];
    const found = await retried(async () => answers.shift(), [500, 1500], async (ms) => { slept.push(ms); });
    expect(found).toBe("c1");
    expect(slept).toEqual([500, 1500]);
  });

  it("stops at the first answer and gives up after the last delay", async () => {
    const slept: number[] = [];
    expect(await retried(async () => "now", [500], async (ms) => { slept.push(ms); })).toBe("now");
    expect(slept).toEqual([]);
    expect(await retried(async () => undefined, [1, 2], async (ms) => { slept.push(ms); })).toBeUndefined();
    expect(slept).toEqual([1, 2]);
  });
});

describe("sameEngineFamily", () => {
  it("groups the accounts of one engine, so switching between them keeps the conversation", () => {
    expect(sameEngineFamily("claude-code", "claude-code-2")).toBe(true);
    expect(sameEngineFamily("antigravity", "antigravity-2")).toBe(true);
    expect(sameEngineFamily("antigravity-2", "antigravity")).toBe(true);
  });

  it("keeps the two engines apart, so moving across them opens a new conversation", () => {
    expect(sameEngineFamily("antigravity", "claude-code")).toBe(false);
    expect(sameEngineFamily("antigravity-2", "claude-code-2")).toBe(false);
  });

  it("prefers explicit family reported by the runner over slot prefix guessing", () => {
    const engines = {
      "agy:ada1": { models: ["gemini-4-neon-high"], default: "gemini-4-neon-high", family: "antigravity" },
      "agy:ada2": { models: ["gemini-4-neon-high"], default: "gemini-4-neon-high", family: "antigravity" },
      "claude:ada2": { models: ["opus"], default: "opus", family: "claude-code" },
    };
    expect(sameEngineFamily("agy:ada1", "agy:ada2", engines)).toBe(true);
    expect(sameEngineFamily("agy:ada2", "claude:ada2", engines)).toBe(false);
  });

  it("keeps codex in its own family apart from antigravity and claude", () => {
    expect(sameEngineFamily("codex", "codex-2")).toBe(true);
    expect(sameEngineFamily("codex", "antigravity")).toBe(false);
    expect(sameEngineFamily("codex", "claude-code")).toBe(false);
    const engines = {
      codex: { models: ["gpt-6.3-astra@high"], default: "gpt-6.3-astra@high", family: "codex" },
      "codex-2": { models: ["gpt-6.3-astra@high"], default: "gpt-6.3-astra@high", family: "codex" },
      "claude-code": { models: ["opus"], default: "opus", family: "claude-code" },
    };
    expect(sameEngineFamily("codex", "codex-2", engines)).toBe(true);
    expect(sameEngineFamily("codex", "claude-code", engines)).toBe(false);
  });
});

describe("the person the board works for", () => {
  it("is the user by default and can be set once per deployment", async () => {
    vi.resetModules();  // a fresh copy, without what test/setup.ts set
    const { person, setPerson, say, RESERVED } = await import("../src/text");
    const { instructions, tools } = await import("../src/prompts");
    expect(person).toEqual({ id: "user", name: "the user", Name: "The user", he: "they", him: "them", his: "their", lang: "en", langAuto: false });
    expect(RESERVED.has("user")).toBe(true);
    expect(instructions(null)).toContain('<cited from="user">');
    expect(instructions(null)).toContain("notify them");
    expect(JSON.stringify(tools())).toContain("(Found the cause of the login timeout)");
    expect(say("{name}'s turn failed", { name: "Ada" })).toBe("Ada's turn failed");
    setPerson("Grace", "Grace", "he");
    expect(RESERVED.has("grace")).toBe(true);
    expect(RESERVED.has("user")).toBe(false);
    const text = instructions(null) + JSON.stringify(tools());
    expect(text).not.toMatch(/the user/i);
    expect(instructions(null)).toContain('<cited from="grace">');
    expect(text).toContain("notify him");
    expect(JSON.stringify(tools())).toContain("Grace's language");
    setPerson("grace", "Grace", "he", "zh");
    expect(say("{name}'s turn failed", { name: "Ada" })).toBe("Ada 的回合失败");
    setPerson("grace", "Grace", "he", "ja");
    expect(say("{name}'s turn failed", { name: "Ada" })).toBe("Ada のターンが失敗しました");
    setPerson("grace", "Grace", "he", "pt");
    expect(person.lang).toBe("en");
    expect(JSON.stringify(tools())).toContain("(Found the cause of the login timeout)");
    expect(JSON.stringify(tools())).toContain("(Parser, Login check)");
    expect(JSON.stringify(tools())).toContain("(Finding why logins time out)");
    vi.resetModules();
  });
});
