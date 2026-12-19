import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireRunnerLock, lockPath } from "../src/env/lock";

const pyHold = (path: string) => spawn("python3", ["-c", `
import fcntl, sys, time
f = open(sys.argv[1], "a+")
fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
print("held", flush=True)
time.sleep(30)`, path], { stdio: ["ignore", "pipe", "inherit"] });

describe("runner lock", () => {
  it("excludes a second holder and frees on release", async () => {
    const state = mkdtempSync(join(tmpdir(), "rl-"));
    const a = await acquireRunnerLock(41999, 1, state);
    expect(a).not.toBeNull();
    expect(readFileSync(lockPath(41999, state), "utf8").trim()).toBe(String(process.pid));
    expect(await acquireRunnerLock(41999, 0.5, state)).toBeNull();
    a!.kill();
    await new Promise((r) => a!.once("exit", r));
    const b = await acquireRunnerLock(41999, 1, state);
    expect(b).not.toBeNull();
    b!.kill();
  });

  it("is the same lock the Python runner takes", async () => {
    const state = mkdtempSync(join(tmpdir(), "rl-"));
    const py = pyHold(lockPath(41120, state));
    await new Promise((r) => py.stdout!.once("data", r));
    expect(await acquireRunnerLock(41120, 0.5, state)).toBeNull();
    py.kill();
    await new Promise((r) => py.once("exit", r));
    const ours = await acquireRunnerLock(41120, 1, state);
    expect(ours).not.toBeNull();
    ours!.kill();
  });
});
