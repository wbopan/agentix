// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Configs } from "../src/configs";

function makeConfigs() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
  return new Configs(sql);
}

const env = { machine: "box", plugins: ["acme-infra"], repos: [{ url: "https://github.com/ada/infra", path: "~/Projects/infra" }], secrets: [{ item: "Cloudflare", field: "account_id", env: "CLOUDFLARE_ACCOUNT_ID" }] };

describe("Configs", () => {
  it("keeps each machine's report on a file", () => {
    const c = makeConfigs();
    c.report("environment", "box", { applied_version: 3 });
    expect(c.status("environment").box.applied_version).toBe(3);
    expect(() => c.report("environment", "box", [1])).toThrow(/JSON object/);
  });

  it("writes versions, keeps the earlier ones and refuses an edit of an old copy", () => {
    const c = makeConfigs();
    expect(c.put("environment", env, "app").version).toBe(1);
    expect(c.put("environment", env, "app").version).toBe(1);  // the same body is no new version
    const v2 = c.put("environment", { ...env, timezone: "Asia/Hong_Kong" }, "mac-free", 1);
    expect(v2.version).toBe(2);
    expect(c.history("environment").map((f) => f.version)).toEqual([1]);
    expect(() => c.put("environment", env, "app", 1)).toThrow(/version 2, not 1/);
    expect(c.list()).toEqual([{ name: "environment", version: 2, updated: v2.updated, by: "mac-free" }]);
  });

  it("checks the shape of environment and the name of any file", () => {
    const c = makeConfigs();
    expect(() => c.put("environment", { machine: "a b" }, "app")).toThrow(/machine/);
    expect(() => c.put("environment", { machine: "cloud", marketplaces: { "\"anthropic-agent-skills\"": "anthropics/skills" } }, "agy")).toThrow(/marketplaces key/);
    expect(() => c.put("environment", { machine: "cloud", marketplaces: { "anthropic-agent-skills": "" } }, "app")).toThrow(/non-empty/);
    expect(c.put("environment", { machine: "cloud", marketplaces: { "anthropic-agent-skills": "anthropics/skills" } }, "app").version).toBe(1);
    expect(c.put("environment", { machine: "cloud", marketplaces: [{ name: "anthropic-agent-skills", repo: "anthropics/skills" }] }, "app").version).toBe(2);
    expect(c.put("environment", { plugins: [{ name: "acme-infra", enabled: true }], egress: { outbounds: ["egress1"] } }, "app").version).toBe(3);
    expect(() => c.put("Bad Name", {}, "app")).toThrow(/name/);
    expect(() => c.put("notes", [1], "app")).toThrow(/JSON object/);
    expect(c.put("notes", { anything: [1] }, "app").version).toBe(1);
  });

  it("exports every body and imports them back", () => {
    const a = makeConfigs();
    a.put("environment", env, "app");
    a.put("notes", { x: 1 }, "app");
    const b = makeConfigs();
    expect(b.import(a.export(), "app").map((f) => f.name)).toEqual(["environment", "notes"]);
    expect(b.export()).toEqual(a.export());
    expect(b.import(a.export(), "app")).toEqual([]);
  });
});

it("validates before imports, normalizes defaults and keeps 50 policy revisions", () => {
  const c = makeConfigs();
  expect(c.get("policies")).toMatchObject({ version: 0, body: {} });
  expect(() => c.import({ notes: {}, policies: { loop: 0 } }, "app")).toThrow(/policies/);
  expect(c.get("notes")).toBeNull();
  expect(c.put("policies", { maxBubbles: 4, worktreeDays: 14 }, "app", 0).body).toEqual({ worktreeDays: 14 });
  for (let i = 1; i <= 53; i++) c.put("policies", { uploadDays: i }, "app", i);
  expect(c.history("policies")).toHaveLength(50);
  expect(c.history("policies")[0].version).toBe(53);
  expect(() => c.put("environment", { services: [{ enabled: "no" }] }, "app")).toThrow(/enabled/);
});
