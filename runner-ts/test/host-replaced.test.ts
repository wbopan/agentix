import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { setup, wait } from "./cli-fixture";

describe("unexpected ACP host replacement", () => {
  it("exits in-place instead of staying a zombie so the supervisor can recover the host", async () => {
    const f = setup();
    const { e, sessionId } = await f.engine(false);
    e.detach();
    const first = await f.runner();
    await vi.waitFor(() => expect(f.output()).toContain("claude acp taken over"), wait);

    // Simulate an external client displacing the live agyhost socket while the runner is active.
    const intruder = createConnection(f.socketPath);
    await new Promise<void>((resolve, reject) => {
      intruder.once("connect", () => resolve());
      intruder.once("error", reject);
    });
    intruder.end();

    await vi.waitFor(() => expect(first.child.exitCode, f.output()).not.toBeNull(), { timeout: 10_000 });
    expect(first.child.exitCode).toBe(0);
    expect(f.output()).toContain("replaced unexpectedly");

    // Supervisor restarts a fresh runner, which adopts the surviving host and serves prompts normally.
    const recovered = await f.runner();
    const res = await recovered.post(`/v1/sessions/${sessionId}/messages`, { text: "after-self-heal" });
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("after-self-heal"), wait);
  });

  it("preserves an in-flight turn without killing the engine host when unexpectedly replaced", async () => {
    const f = setup();
    const { e, sessionId } = await f.engine(false);
    e.detach();
    const first = await f.runner();
    await vi.waitFor(() => expect(f.output()).toContain("claude acp taken over"), wait);

    const startRes = await first.post(`/v1/sessions/${sessionId}/messages`, { text: "SLOW" });
    expect(startRes.status).toBe(202);
    await vi.waitFor(() => expect(readFileSync(f.log, "utf8")).toContain("SLOW"), wait);

    const intruder = createConnection(f.socketPath);
    await new Promise<void>((resolve, reject) => {
      intruder.once("connect", () => resolve());
      intruder.once("error", reject);
    });
    intruder.end();

    await vi.waitFor(() => expect(first.child.exitCode, f.output()).not.toBeNull(), { timeout: 10_000 });
    expect(first.child.exitCode).toBe(0);

    // Fresh runner adopts the surviving host with the same engine pid, lets SLOW finish, and drains the queued turn.
    const recovered = await f.runner();
    const nextRes = await recovered.post(`/v1/sessions/${sessionId}/messages`, { text: "after-inflight-heal", invert: true });
    expect(nextRes.status).toBe(202);
    await vi.waitFor(() => {
      const calls = readFileSync(f.log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const slow = calls.find((c) => c.method === "session/prompt" && JSON.stringify(c.params.prompt).includes("SLOW"));
      const next = calls.find((c) => c.method === "session/prompt" && JSON.stringify(c.params.prompt).includes("after-inflight-heal"));
      expect(slow).toBeDefined();
      expect(next).toBeDefined();
      expect(next.pid).toBe(slow.pid);
    }, { timeout: 10_000 });
  });
});
