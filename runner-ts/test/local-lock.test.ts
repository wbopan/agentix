import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";
import { dist, node, port, setup } from "./cli-fixture";

// An external service acquires exclusive ownership before preparing any shared state,
// then replaces itself with the actual CLI. Never pass the descriptor to other children.
const bootstrap = `
import fcntl, os, sys
path, mode, node, hub, port = sys.argv[1:]
fd = os.open(path + (".other" if mode == "other" else ""), os.O_CREAT | os.O_RDWR, 0o600)
if mode != "unlocked":
    fcntl.flock(fd, (fcntl.LOCK_SH if mode == "shared" else fcntl.LOCK_EX) | fcntl.LOCK_NB)
if mode == "second":
    fd = os.open(path, os.O_RDWR)
os.set_inheritable(fd, True)
print("prepared", flush=True)
sys.stdin.readline()
os.execv(node, [node, hub, "--local", "--port", port, "--runner-lock-fd", str(fd)])
`;

function fixture() {
  const f = setup();
  writeFileSync(join(f.home, ".config/agentix/machine"), "local");
  mkdirSync(join(f.home, "runner-ts"));
  symlinkSync(dist, join(f.home, "runner-ts/dist"));
  const hub = join(f.home, "hub/dist/hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const file = join(f.state, "runner.lock");
  writeFileSync(file, "original\n");
  function busy() {
    const r = spawnSync("python3", ["-I", "-c", `
import fcntl, sys
with open(sys.argv[1], "r+") as f:
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(3)
`, file], { timeout: 2000 });
    expect([0, 3]).toContain(r.status);
    return r.status === 3;
  }
  async function prepare(mode: string) {
    const n = await port();
    const child = f.launch(["-I", "-c", bootstrap, file, mode, node, hub, String(n)],
      { AGENTIX_TOKEN: "test", RUNNER_PORT: String(await port()) }, "python3");
    await vi.waitFor(() => expect(f.output()).toContain("prepared"), { timeout: 5000 });
    return { child, url: "http://127.0.0.1:" + n };
  }
  return { ...f, prepare, busy, file };
}

it.each(["SIGTERM", "SIGKILL"] as const)("adopts the preparation lock and holds it through %s", async signal => {
  const f = fixture();
  const { child, url } = await f.prepare("locked");
  expect(f.busy()).toBe(true);
  child.stdin.end("\n");
  await vi.waitFor(() => {
    expect(child.exitCode, f.output()).toBeNull();
    expect(f.output()).toContain("swarmd listening");
  }, { timeout: 6500 });
  expect((await fetch(url + "/health")).status).toBe(200);
  expect(readFileSync(f.file, "utf8").trim()).toBe(String(child.pid));
  expect(f.busy()).toBe(true);
  const exit = once(child, "exit");
  child.kill(signal);
  expect(await exit).toEqual(signal === "SIGTERM" ? [0, null] : [null, signal]);
  expect(f.busy()).toBe(false);
});

it.each(["unlocked", "other", "shared", "second"])("rejects an invalid descriptor (%s) before opening the board", async mode => {
  const f = fixture();
  const { child } = await f.prepare(mode);
  child.stdin.end("\n");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(1), { timeout: 5000 });
  expect(f.output()).toContain("Invalid inherited runner lock");
  expect(readFileSync(f.file, "utf8")).toBe("original\n");
  expect(existsSync(join(f.home, ".agentix/hub/hub.db"))).toBe(false);
  expect(f.busy()).toBe(false);
});
