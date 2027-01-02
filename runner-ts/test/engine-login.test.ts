import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { dist, node, setup } from "./cli-fixture";

it("discovers Codex in version manager shims before installing ACP but excludes Agentix guards", () => {
  const { home, state } = setup();
  const bin = join(home, "bin");
  const asdf = join(home, ".asdf/shims");
  const guards = join(state, "shims");
  const links = join(home, "links");
  for (const dir of [bin, asdf, guards, links]) mkdirSync(dir, { recursive: true });
  for (const dir of [bin, asdf, guards]) writeFileSync(join(dir, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  symlinkSync(join(guards, "codex"), join(links, "codex"));
  const find = (path: string) => JSON.parse(execFileSync(node, [join(dist, "runner.mjs"), "engines"], {
    env: { HOME: home, PATH: path }, encoding: "utf8", timeout: 10000,
  }));
  const detected = [{ command: "codex", slot: "codex", adapter: false, ready: false }];
  expect(find(bin)).toEqual(detected);
  expect(find(guards)).toEqual([]);
  expect(find(links)).toEqual([]);
  expect(find(asdf)).toEqual(detected);
  expect(find([guards, asdf].join(":"))).toEqual(detected);
});

it("checks all three PATH logins without a model cache or an auth.json heuristic", () => {
  const { home, state } = setup();
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const [name, args, yes, no] of [
    ["claude", "auth status --json", '{"loggedIn":true}', '{"loggedIn":false}'],
    ["codex", '-c forced_login_method="chatgpt" -c cli_auth_credentials_store="file" login status', "Logged in using ChatGPT", "Not logged in"],
    ["agy", "login --status", "Signed in as ada@example.com", "Not signed in"],
  ]) {
    writeFileSync(join(bin, name), `#!/bin/sh
[ "$*" = '${args}' ] || exit 1
[ -z "$PRIVATE_ENV$PRIVATE_FILE" ] || exit 1
if [ -f "$HOME/signed" ]; then echo '${yes}'; else echo '${no}'; fi
`, { mode: 0o755 });
  }
  for (const adapter of ["claude-acp/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    "codex-acp/node_modules/.bin/codex-acp"]) {
    const file = join(state, adapter);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "", { mode: 0o755 });
  }
  writeFileSync(join(home, ".env"), "PRIVATE_FILE=example");
  for (const signed of ["no", "yes"]) {
    if (signed === "yes") writeFileSync(join(home, "signed"), "");
    const output = execFileSync(node, [join(dist, "runner.mjs"), "engines", "--login"], {
      env: { HOME: home, PATH: bin, PRIVATE_ENV: "example" }, encoding: "utf8", timeout: 10000,
    });
    const entries = JSON.parse(output) as { command: string; ready: boolean }[];
    expect(entries.map(e => e.command).sort()).toEqual(["agy", "claude", "codex"]);
    expect(entries.map(e => e.ready)).toEqual(Array(3).fill(signed === "yes"));
    expect(output).not.toContain("ada@example.com");
  }
});

it("checks the Codex executable used by ACP, ignores relative PATH and rejects API-key logins", () => {
  const { home, state } = setup();
  const bin = join(state, "codex-acp/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex-acp"), "", { mode: 0o755 });
  writeFileSync(join(bin, "codex"), "#!/bin/sh\necho 'Logged in using an API key' >&2\n", { mode: 0o755 });
  writeFileSync(join(home, "codex"), "#!/bin/sh\necho 'Logged in using ChatGPT'\n", { mode: 0o755 });
  writeFileSync(join(home, "agy"), "#!/bin/sh\necho 'Signed in as ada@example.com'\n", { mode: 0o755 });
  const run = (path: string) => JSON.parse(execFileSync(node, [join(dist, "runner.mjs"), "engines", "--login"], {
    cwd: home, env: { HOME: home, PATH: path }, encoding: "utf8", timeout: 10000,
  }));
  expect(run(".")).toEqual([{ command: "codex", slot: "codex", ready: false, adapter: true }]);
  expect(run(home)).toContainEqual({ command: "codex", slot: "codex", ready: false, adapter: true });
});

it("requires gateway configuration without fetching credentials during discovery", () => {
  const f = setup();
  f.installClaude();
  const bin = join(f.state, "codex-acp/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["codex", "codex-acp"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(f.state, "accounts.json"), JSON.stringify([
    { slot: "claude-remote", engine: "claude-code", auth: { kind: "anthropic-gateway",
      base_url: "https://gateway.example.test", key_env: "EXAMPLE_KEY", model: "sample" } },
    { slot: "codex-remote", engine: "codex", auth: { kind: "codex-gateway-token",
      dir: join(f.home, "remote"), gateway_url: "https://gateway.example.test" } },
  ]));
  const check = () => {
    const output = execFileSync(node, [join(dist, "runner.mjs"), "engines", "--login"], {
      env: { HOME: f.home, PATH: "" }, encoding: "utf8", timeout: 10000,
    });
    return (JSON.parse(output) as { ready: boolean }[]).map(e => e.ready);
  };
  expect(check()).toEqual([false, false]);
  writeFileSync(join(f.home, ".env"), "EXAMPLE_KEY=fixture");
  expect(check()).toEqual([true, false]);
  writeFileSync(join(f.state, "llm.json"), JSON.stringify({ api_key: "fixture" }));
  expect(check()).toEqual([true, true]);
});
