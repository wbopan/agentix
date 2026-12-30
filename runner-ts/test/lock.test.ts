import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { acquireRunnerLock, withUploadLock } from "../src/env/lock";
import { cleanupUploads } from "../src/store/catalog";
import { dist, port, setup } from "./cli-fixture";

describe("runner lock", () => {
  it("retains the kernel lock in Node after the flock helper has exited", async () => {
    const f = setup();
    const path = join(f.state, "uploads.lock");
    const tryBackup = () => execFileSync("python3", ["-I", "-c", `
import fcntl, sys
with open(sys.argv[1], 'a') as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print("free")
    except BlockingIOError:
        print("busy")
`, path], { encoding: "utf8", timeout: 3000 }).trim();
    expect(await withUploadLock(f.state, () => {
      expect(tryBackup()).toBe("busy");
      return 1;
    })).toBe(1);
    expect(tryBackup()).toBe("free");
    await expect(withUploadLock(f.state, () => { throw new Error("cleanup failed"); })).rejects.toThrow("cleanup failed");
    expect(tryBackup()).toBe("free");
  });

  it("skips a FIFO lock without waiting for a reader", async () => {
    const f = setup();
    execFileSync("mkfifo", [join(f.state, "uploads.lock")]);
    expect(await withUploadLock(f.state, () => 1)).toBe(0);
  });

  it("defers expired upload removal while the snapshot owner stages files", async () => {
    const f = setup();
    const uploads = join(f.state, "uploads");
    mkdirSync(uploads);
    const file = join(uploads, "old");
    writeFileSync(file, "keep");
    utimesSync(file, 1, 1);
    const backup = f.launch(["-I", "-c", `
import fcntl, sys
with open(sys.argv[1], 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    print("locked", flush=True)
    sys.stdin.read()
`, join(f.state, "uploads.lock")], {}, "python3");
    await vi.waitFor(() => expect(f.output()).toContain("locked"));
    expect(await cleanupUploads(uploads)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("keep");
    const exited = once(backup, "exit");
    backup.stdin.end();
    expect(await exited).toEqual([0, null]);
    await f.runner();
    await vi.waitFor(() => expect(existsSync(file), f.output()).toBe(false));
  });

  it("isolates different state directories and frees the lock on release", async () => {
    const a = setup(), b = setup();
    const first = await acquireRunnerLock(a.state, 0);
    const other = await acquireRunnerLock(b.state, 0);
    try {
      expect(first).not.toBeNull();
      expect(other).not.toBeNull();
      expect(readFileSync(join(a.state, "runner.lock"), "utf8").trim()).toBe(String(process.pid));
      expect(await acquireRunnerLock(a.state, 0)).toBeNull();
    } finally {
      other?.kill();
      if (first) {
        const exited = once(first, "exit");
        first.kill();
        await exited;
      }
    }
    const next = await acquireRunnerLock(a.state, 0);
    next?.kill();
    expect(next).not.toBeNull();
  });

  it("keeps the active writer in control when another port is used", async () => {
    const f = setup();
    const owner = await f.runner();
    const n = await port();
    const second = f.launch([join(dist, "runner.mjs")], { RUNNER_PORT: String(n) });
    await vi.waitFor(() => expect(second.exitCode, f.output()).toBe(1), { timeout: 8000 });
    expect(f.output()).toContain("another runner holds the runner lock");
    const reader = await f.runner("", { RUNNER_NO_AGY: "1" });
    expect((await reader.post("/v1/sessions", {})).status).toBe(403);
    expect((await fetch(owner.base + "/v1/sessions")).status).toBe(200);
    expect(readFileSync(join(f.state, "runner.lock"), "utf8").trim()).toBe(String(owner.child.pid));
  });
});
