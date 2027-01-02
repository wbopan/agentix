import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { dist, node, setup } from "./cli-fixture";

it("checks all three PATH logins without a model cache or an auth.json heuristic", () => {
  const { home, state } = setup();
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const [name, args, yes, no] of [
    ["claude", "auth status --json", '{"loggedIn":true}', '{"loggedIn":false}'],
    ["codex", "login status", "Logged in using ChatGPT", "Not logged in"],
    ["agy", "login --status", "Signed in as ada@example.com", "Not signed in"],
  ]) {
    writeFileSync(join(bin, name), `#!/bin/sh
[ "$*" = "${args}" ] || exit 1
if [ "$SIGNED_IN" = yes ]; then echo '${yes}'; else echo '${no}'; fi
`, { mode: 0o755 });
  }
  for (const adapter of ["claude-acp/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    "codex-acp/node_modules/.bin/codex-acp"]) {
    const file = join(state, adapter);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "", { mode: 0o755 });
  }
  for (const signed of ["no", "yes"]) {
    const output = execFileSync(node, [join(dist, "runner.mjs"), "engines", "--login"], {
      env: { HOME: home, PATH: bin, SIGNED_IN: signed }, encoding: "utf8", timeout: 10000,
    });
    const entries = JSON.parse(output) as { command: string; ready: boolean }[];
    expect(entries.map(e => e.command).sort()).toEqual(["agy", "claude", "codex"]);
    expect(entries.map(e => e.ready)).toEqual(Array(3).fill(signed === "yes"));
    expect(output).not.toContain("ada@example.com");
  }
});
