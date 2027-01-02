import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, inject, it, onTestFinished } from "vitest";
import { stepItems } from "../src/engines/agy-steps";
import { loadOverlay, resetOverlay } from "../src/overlay";
import { PluginStats } from "../src/plugins/pluginstats";

function uint(n: number): number[] {
  return n < 128 ? [n] : [128 | (n & 127), ...uint(Math.floor(n / 128))];
}
function field(k: number, bytes: number[]) {
  return [...uint(8 * k + 2), ...uint(bytes.length), ...bytes];
}
function step(tool: string, args: object, fallback = "", output = "done") {
  const ts = Math.floor(Date.now() / 1000) - 10;
  const call = [...field(2, [...Buffer.from(tool)]), ...field(3, [...Buffer.from(JSON.stringify(args))])];
  return Buffer.from([
    ...field(5, [...field(4, call), ...field(6, [8, ...uint(ts)]), ...field(8, [8, ...uint(ts + 2)])]),
    ...field(133, field(2, field(6, [...Buffer.from(fallback)]))),
    ...field(140, field(2, field(1, [...Buffer.from(output)]))),
  ]);
}

const args = { node_id: "builder", command: "pwd" };
const direct = "mcp_acme-machines_machines_run_remote";
const lazy = { ServerName: "acme-machines_machines", ToolName: "run_remote", Arguments: args };

it("renders eager and lazy AGY calls with the same plugin icon, action and detail", async () => {
  const path = join(mkdtempSync(join(inject("dist" as never) as string, "agy-render-")), "overlay.mjs");
  writeFileSync(path, `export default {
    plugins: ["machines"],
    toolRows: { run_remote: (a, h) => [h.A("run", "on " + a.node_id), h.cmd(a.command)] },
  }`);
  onTestFinished(resetOverlay);
  await loadOverlay(path);
  const expected = { icon: "plugin:machines", doing: "Run on builder pwd", secs: 2 };
  for (const data of [step("call_mcp_tool", lazy), step(direct, args), step("mcp", args, direct)]) {
    expect(stepItems(1, 132, 3, data)[0].tool).toMatchObject(expected);
  }
  expect(stepItems(2, 132, 3, step("mcp_run_remote", args))[0].tool).toMatchObject({ doing: expected.doing });
});

it("counts eager AGY calls with lazy calls, including failed and fallback-name steps, only once", async () => {
  const home = mkdtempSync(join(inject("dist" as never) as string, "agy-stats-"));
  const conversations = join(home, "conversations");
  mkdirSync(conversations);
  for (const name of ["machines", "agentix"]) {
    const dir = join(home, ".gemini/config/plugins", "acme-" + name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.json"), "{}");
    writeFileSync(join(dir, "mcp_config.json"), JSON.stringify({ mcpServers: { [name]: {} } }));
  }
  const db = new DatabaseSync(join(conversations, "test.db"));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const add = db.prepare("INSERT INTO steps VALUES (?,132,?,?)");
  add.run(1, 3, step("call_mcp_tool", lazy));
  add.run(2, 3, step(direct, args));
  add.run(3, 7, step("mcp", args, direct));
  add.run(4, 3, step("mcp_acme-agentix_agentix_read_conversation", {}));
  add.run(5, 3, step("run_command", args));
  add.run(6, 3, step("mcp_acme-agentix_agentix_agents", {}));
  add.run(7, 3, step("mcp__machines__run_remote", args));
  db.close();
  const stats = new PluginStats({ state: home, home, convDirs: [home] });
  onTestFinished(() => stats.close());
  await stats.scanAgy();
  await stats.scanAgy();
  expect(stats.detail("acme-machines")).toMatchObject({
    calls: 3, fails: 1, tools: [{ name: "run_remote", calls: 3, fails: 1, p50: 2, p95: 2 }],
  });
  expect(stats.detail("acme-agentix")).toMatchObject({
    calls: 2, tools: [{ name: "agents", calls: 1 }, { name: "read_conversation", calls: 1 }],
  });
});

it("discards stale receipts when a completed step also records an error", () => {
  const args = { question: "Choose?", options: [{ label: "A" }, { label: "B" }], recommended: 0, reason: "Cost" };
  const ok = step("mcp__agentix__request_decision", args, "", "Sent interim msg_99.");
  const bad = Buffer.concat([ok, Buffer.from(field(31, field(2, [...Buffer.from("Failed via transport")])))]);
  const failed = stepItems(1, 132, 3, bad)[0].tool;
  expect(failed.status).toBe("failed");
  expect(failed.msg).toBeUndefined();
  expect(stepItems(1, 132, 3, ok)[0].tool).toMatchObject({ detail: "Choose?", msg: { head_id: "msg_99" } });
});
