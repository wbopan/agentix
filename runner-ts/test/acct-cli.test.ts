import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { dist, node, setup } from "./cli-fixture";

function cli() {
  const { home, state } = setup();
  const runner = join(dist, "runner.mjs");
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, AGENTIX_RUNNER_URL: "http://127.0.0.1:0" };
  const opts = {
    cwd: home, encoding: "utf8" as const, timeout: 8000, maxBuffer: 4 * 1024 * 1024,
    env,
  };
  const run = (...args: string[]) => spawnSync(node, [runner, ...args], opts);
  // Use an OS pipe. Node's child_process pipes can be socket pairs with much larger buffers.
  const slow = (...args: string[]) => spawnSync("python3", ["-c", `
import select, subprocess, sys, time
with subprocess.Popen(sys.argv[1:], stdout=subprocess.PIPE) as child:
    select.select([child.stdout], [], [], 2)
    time.sleep(0.45)
    try:
        data, _ = child.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        raise
    sys.stdout.buffer.write(data)
    sys.exit(child.returncode)
`, node, runner, ...args], opts);
  return { home, state, runner, run, slow, opts };
}

it("delivers complete account JSON to a slow pipe reader", () => {
  const { state, slow, opts } = cli();
  const accounts = Array.from({ length: 600 }, (_, i) => ({
    id: "codex:t" + i, engine: "codex", slot: "codex-" + i, auth: { dir: "~/example/" + i },
  }));
  writeFileSync(join(state, "accounts.json"), JSON.stringify(accounts));
  const overlay = join(state, "overlay.mjs");
  writeFileSync(overlay, "setInterval(() => {}, 1000); export default {};");
  // A long-lived overlay handle must not delay exit once the pipe is drained.
  opts.env.AGENTIX_RUNNER_OVERLAY = overlay;
  const result = slow("acct", "list", "--engine", "codex", "--json");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("overlay: " + overlay);
  expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(65536);
  expect(JSON.parse(result.stdout).accounts.map((a: { id: string }) => a.id)).toEqual(accounts.map(a => a.id));
});

it("delivers long headless responses through the same pipe", () => {
  const { home, slow } = cli();
  const bin = join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\ncat\n", { mode: 0o755 });
  const raw = JSON.stringify({ result: "abc".repeat(70000) }) + "\n";
  writeFileSync(join(home, "prompt"), raw);
  const result = slow("headless", "-a", "claude:default", "-f", "prompt", "--output-format", "stream-json");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.length).toBe(raw.length);
  expect(result.stdout).toBe(raw);
});

it.each([
  ["acct", "--help"], ["acct", "list", "-h"], ["acct", "usage", "--help"],
  ["acct", "exec", "-h"], ["acct", "guard", "--help"], ["acct", "run", "-a", "agy:default", "-h"],
  ["headless", "--account", "agy:default", "--help"],
])("shows help without running an engine for %s %s", (...args) => {
  const result = cli().run(...args);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(/^usage: agentix-acct/);
  expect(result.stderr).toBe("");
});

it.each(["agentix-acct", "agentix-headless"])("accepts -h through the %s alias", alias => {
  const { home, runner, opts } = cli();
  const file = join(home, alias);
  symlinkSync(runner, file);
  const result = spawnSync(node, [file, "-h"], opts);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(/^usage: agentix-acct/);
  expect(result.stderr).toBe("");
});

it.each([
  ["acct", "list", "--engine", "--json"], ["acct", "list", "-e"],
  ["acct", "usage", "--engine", "--account", "agy:default"],
  ["acct", "guard", "claude", "--account", "--print"],
  ["headless", "--account", "--quiet", "text"], ["acct", "exec", "--account", "--"],
])("rejects a missing value in %s %s %s", (...args) => {
  const result = cli().run(...args);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("expected one argument");
});

it("respects the end of options for prompts and raw engine arguments", () => {
  const { home, run } = cli();
  const bin = join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), '#!/bin/sh\nif [ "$1" = "-p" ]; then cat; else echo "$@"; fi\n', { mode: 0o755 });
  for (const args of [["headless", "-q"], ["acct", "exec"]]) {
    const result = run(...args, "--account=claude:default", "--", "--help", "--quiet");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("--help --quiet\n");
  }
});
