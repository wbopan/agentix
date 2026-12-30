import { describe, expect, it } from "vitest";
import { HubMessage, PoliciesConfig, policyDefaults } from "../src";

describe("board policies", () => {
  it("supports partial overrides, explicit zero, and default snapshots", () => {
    expect(PoliciesConfig.parse({})).toEqual({});
    expect(PoliciesConfig.parse(policyDefaults)).toEqual(policyDefaults);
    const body = { maxBubbles: 6, replyGateMax: 0, asrHotwords: ["Echo"], notificationDelaySeconds: 0 };
    expect(PoliciesConfig.parse(body)).toEqual(body);
    expect(HubMessage.parse({ type: "config", name: "policies", version: 1, body })).toMatchObject({ body });
  });

  it("matches the runner's progress reminder presets", () => {
    expect(policyDefaults.progressNudge).toBe("standard");
    for (const progressNudge of ["off", "active", "standard", "relaxed"]) {
      expect(PoliciesConfig.parse({ progressNudge })).toEqual({ progressNudge });
    }
  });

  it.each([
    { progressNudge: "fast" }, { progressNudge: false },
    { unexpected: 1 }, { recycleEnabled: 1 }, { recycleTokens: "180000" }, { recycleIdleMinutes: 0 },
    { maxBubbles: 7 }, { worktreeDays: 1.2 }, { diskHighPercent: 101 }, { holdingQuietMinutes: 11 },
    { holdingMaxMinutes: 4, holdingQuietMinutes: 5 }, { notificationDelaySeconds: 300 },
    { claudeMode: "invalid" }, { codexMode: "invalid" }, { codexDefaultModel: "slug@fake" },
    { asrHotwords: Array(101).fill("term") }, { asrHotwords: ["  "] }, { asrHotwords: ["w".repeat(65)] },
  ])("rejects invalid policy %j", value => {
    expect(PoliciesConfig.safeParse(value).success).toBe(false);
  });
});
