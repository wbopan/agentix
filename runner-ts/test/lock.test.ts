import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { acquireRunnerLock } from "../src/env/lock";
import { dist, port, setup } from "./cli-fixture";

describe("runner lock", () => {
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

  it.each(["Node", "Python"])("keeps a %s writer in control when another port is used", async engine => {
    const f = setup();
    const owner = engine === "Python" ? await f.pythonRunner() : await f.runner();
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
