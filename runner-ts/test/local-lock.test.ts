import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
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
if mode in ("high", "duplicate"):
    os.dup2(fd, 64)
    if mode == "high":
        os.close(fd)
        fd = 64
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
    const runnerPort = await port();
    const child = f.launch(["-I", "-c", bootstrap, file, mode, node, hub, String(n)],
      { AGENTIX_TOKEN: "test", RUNNER_PORT: String(runnerPort),
        TAR_OPTIONS: "--checkpoint=1 --checkpoint-action=sleep=2" }, "python3");
    await vi.waitFor(() => expect(f.output()).toContain("prepared"), { timeout: 5000 });
    return { child, url: "http://127.0.0.1:" + n, runner: "http://127.0.0.1:" + runnerPort };
  }
  return { ...f, prepare, busy, file };
}

it.each(["SIGTERM", "SIGKILL"] as const)("adopts the preparation lock and holds it through %s", async signal => {
  const f = fixture();
  const { child, url, runner } = await f.prepare("locked");
  expect(f.busy()).toBe(true);
  child.stdin.end("\n");
  if (process.platform !== "linux") {
    await vi.waitFor(() => expect(child.exitCode).toBe(1), { timeout: 5000 });
    expect(f.output()).toContain("Invalid inherited runner lock");
    expect(f.busy()).toBe(false);
    return;
  }
  await vi.waitFor(() => {
    expect(child.exitCode, f.output()).toBeNull();
    expect(f.output()).toContain("swarmd listening");
  }, { timeout: 6500 });
  expect((await fetch(url + "/health")).status).toBe(200);
  expect(readFileSync(f.file, "utf8").trim()).toBe(String(child.pid));
  expect(f.busy()).toBe(true);
  let tar: string | undefined;
  if (signal === "SIGKILL") {
    // Observe a real subprocess while it is listing an archive, then kill only the Hub.
    const path = join(f.home, "test.tar.xz");
    execFileSync("tar", ["-cJf", path, "-C", f.state, "runner.lock"], { timeout: 5000 });
    void fetch(runner + "/v1/archive?path=" + encodeURIComponent(path), { signal: AbortSignal.timeout(5000) })
      .catch(() => {}); // Killing the server closes this request.
    tar = await vi.waitFor(() => {
      const pids = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim().split(/\s+/);
      const pid = pids.find(p => p && readFileSync(`/proc/${p}/comm`, "utf8").trim() === "tar");
      expect(pid).toBeTruthy();
      return pid;
    }, { timeout: 4000 });
    const dir = `/proc/${tar}/fd`;
    expect(readdirSync(dir).map(fd => readlinkSync(join(dir, fd)))).not.toContain(f.file);
  }
  const exit = once(child, "exit");
  child.kill(signal);
  expect(await exit).toEqual(signal === "SIGTERM" ? [0, null] : [null, signal]);
  if (tar) expect(readFileSync(`/proc/${tar}/comm`, "utf8").trim()).toBe("tar");
  expect(f.busy()).toBe(false);
});

it.each(["unlocked", "other", "shared", "second", "high", "duplicate"])("rejects an invalid descriptor (%s) before opening the board", async mode => {
  const f = fixture();
  const { child } = await f.prepare(mode);
  child.stdin.end("\n");
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(1), { timeout: 5000 });
  expect(f.output()).toContain("Invalid inherited runner lock");
  expect(readFileSync(f.file, "utf8")).toBe("original\n");
  expect(existsSync(join(f.home, ".agentix/hub/hub.db"))).toBe(false);
  expect(f.busy()).toBe(false);
});
