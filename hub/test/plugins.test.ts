import { describe, expect, it } from "vitest";
import { keepersFirst, mergeDetail, mergeOverview } from "../src/plugins";

// 2026-12-03: the Tools page counted only the main machine's calls, so a GCE agent's calls never showed.
describe("plugin numbers across machines", () => {
  it("adds the calls and keeps the newest check", () => {
    const rows = mergeOverview([
      ["gce", [{ name: "acme-infra", calls: 3, fails: 1, tools_count: 20, check: { ts: 10, ok: true }, recent: [true] }]],
      ["mac", [{ name: "acme-infra", calls: 4, fails: 0, tools_count: 21, check: { ts: 20, ok: false }, recent: [false] }, { name: "only-mac", calls: 1 }]],
    ]);
    expect(rows).toEqual([{ name: "acme-infra", calls: 7, fails: 1, tools_count: 21, check: { ts: 20, ok: false }, recent: [false], machines: { gce: 3, mac: 4 } }]);
  });

  it("puts one plugin's tools together", () => {
    const tool = (o: Record<string, any>) => ({ description: "", offered: true, p50: 1, p95: 2, tokens: 100, max_tokens: 200, last: 1, ...o });
    const merged = mergeDetail([
      ["gce", { name: "p", calls: 5, fails: 1, check: { ts: 1, ok: true }, checks: ["g"], tools: [tool({ name: "a", calls: 5, fails: 1, p50: 0.5, p95: 3, tokens: 100 })] }],
      ["mac", { name: "p", calls: 3, fails: 0, check: { ts: 2, ok: true }, checks: ["m"], tools: [tool({ name: "a", calls: 1, fails: 0, p50: 9, p95: 9, tokens: 500, last: 7 }), tool({ name: "b", calls: 2, fails: 0 })] }],
    ])!;
    expect(merged.calls).toBe(8);
    expect(merged.checks).toEqual(["m"]);
    expect(merged.tools.map((t: any) => [t.name, t.calls, t.fails, t.p50, t.p95, t.tokens, t.last])).toEqual([
      ["a", 6, 1, 0.5, 9, 180, 7],
      ["b", 2, 0, 1, 2, 100, 1],
    ]);
  });
});

// 2026-12-03: the first bug report stored on "the machine that stays on" went to a remote training container (it says
// always_on too, but has a handful of conversations and is suspended at times) rather than the cloud machine.
describe("which machine keeps reports", () => {
  it("takes the always-on machine with the most conversations", () => {
    const byConversations = [["mac", false], ["gce", true], ["codelab", true]] as [string, boolean][];
    expect(keepersFirst(byConversations, ([, on]) => on).map(([m]) => m)).toEqual(["gce", "codelab", "mac"]);
  });
});
