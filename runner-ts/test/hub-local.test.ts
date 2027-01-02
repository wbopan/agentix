import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";
import { waitForSessionDirectory } from "../src/local";
import { Store } from "../src/store/index";
import { dist, port, setup, wait } from "./cli-fixture";

async function launch({ signedOutCodex = false, cold = false } = {}) {
  const f = setup();
  const accounts = (slots: string[]) => writeFileSync(join(f.state, "accounts.json"),
    JSON.stringify({ accounts: slots.map((slot, i) => ({
      id: "claude:" + i, engine: "claude-code", slot, label: slot, default: !i,
      auth: { kind: "claude-oauth-dir", dir: join(f.home, slot) },
    })) }));
  accounts(["claude-code"]);
  f.installClaude();
  if (signedOutCodex) {
    const bin = join(f.state, "codex-acp/node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "codex-acp"), "", { mode: 0o755 });
    writeFileSync(join(bin, "codex"), "#!/bin/sh\necho 'Not logged in' >&2\n", { mode: 0o755 });
    writeFileSync(join(f.state, "codex-models.json"), JSON.stringify({ models: [{ id: "cached" }] }));
  }
  if (!cold) writeFileSync(join(f.state, "claude-models.json"), JSON.stringify({ models: [{ id: "m1", name: "Test" }], default: "m1" }));
  writeFileSync(join(f.home, ".config/agentix/machine"), "m1");
  mkdirSync(join(f.home, "runner-ts"));
  symlinkSync(dist, join(f.home, "runner-ts/dist"));
  const hub = join(f.home, "hub/dist/hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const child = f.launch([hub, "--local", "--port", String(n)], { AGENTIX_TOKEN: "tok", RUNNER_PORT: String(await port()) });
  const api = (path: string, body?: object) => fetch("http://127.0.0.1:" + n + path, {
    headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  await vi.waitFor(async () => {
    expect(child.exitCode, f.output()).toBeNull();
    expect(await (await api("/api/machines")).text(), f.output()).toContain("claude-code");
  }, wait);
  return { ...f, api, child, accounts };
}

it("keeps the runner event cursor private when a client adds slashes", async () => {
  const { api } = await launch();
  const { boot } = await (await api("/v1/sessions")).json() as { boot: string };
  expect(boot).toMatch(/^hub-/);
  for (const path of ["/v1/events", "/v1/events/", "/v1//events"]) {
    const response = await api(path + "?since=-1&boot=other");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      if (path === "/v1/events") {
        expect(response.status).toBe(200);
        let text = "";
        while (!text.includes("\n")) {
          const { done, value } = await reader.read();
          if (done) break;
          text += value;
        }
        expect(JSON.parse(text.split("\n")[0].slice(6))).toMatchObject({ type: "reset", boot });
      } else {
        expect.soft(response.status, path).toBe(400);
      }
    } finally { await reader.cancel(); }
  }
});

it("refreshes the board's engine choices after an account is added", async () => {
  const f = await launch();
  f.accounts(["claude-code", "claude-code-2"]);
  expect(await (await f.api("/v1/meta")).text()).toContain("claude-code-2");
  await vi.waitFor(async () => {
    expect(await (await f.api("/api/machines")).text(), f.output()).toContain("claude-code-2");
  }, { timeout: 24000, interval: 500 });
  const result = await f.api("/v1/sessions/home-everything/engine", { engine: "claude-code-2", model: "m1" });
  expect(result.status, await result.text()).toBe(200);
});

it("keeps the board alive and retries a failed directory cache write", async () => {
  const f = await launch();
  const file = join(f.state, "board.json");
  await vi.waitFor(() => expect(readFileSync(file, "utf8")).toContain("everything"), wait);
  renameSync(file, file + ".initial");
  mkdirSync(file);
  const result = await f.api("/api/agents/everything/call", { tool: "update", args: { name: "New label" } });
  expect(result.status, await result.text()).toBe(200);
  await vi.waitFor(() => expect(f.output()).toContain("board cache save failed"), wait);
  renameSync(file, file + ".blocked");
  expect((await f.api("/health")).status).toBe(200);
  await vi.waitFor(() => expect(readFileSync(file, "utf8")).toContain("New label"), { timeout: 24000, interval: 500 });
  expect(f.child.exitCode, f.output()).toBeNull();
});

it("allows a slow initial scan but times out at 15 minutes", async () => {
  const store = new Store({ readOnly: true });
  vi.useFakeTimers();
  try {
    const ready = waitForSessionDirectory(store);
    vi.advanceTimersByTime(110_000);
    store.booting = false;
    store.events.emit("reset");
    await expect(ready).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    const stalled = waitForSessionDirectory(new Store({ readOnly: true }));
    vi.advanceTimersByTime(899_999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(stalled).rejects.toThrow("Session directory did not become ready");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps signed-out accounts in settings without advertising cached or curated models", async () => {
  const f = await launch({ signedOutCodex: true });
  const meta = await (await f.api("/v1/meta")).json() as Record<string, unknown>;
  const unavailable = expect.objectContaining({ id: "codex", models: [], model: null });
  expect(meta.codexEngines).toEqual([unavailable]);
  expect(meta.engines).toContainEqual(unavailable);
  expect(meta.codexModels).toEqual([]);
  expect(meta.claudeEngines).toMatchObject([{ id: "claude-code", models: [{ id: "m1" }] }]);
  expect(await (await f.api("/v1/onboarding")).json()).toMatchObject({ engines: [{ id: "claude-code" }] });
});

it("offers a verified login in the model picker before the first model cache", async () => {
  const f = await launch({ cold: true });
  const meta = await (await f.api("/v1/meta")).json();
  const claude = expect.objectContaining({ id: "claude-code", models: expect.arrayContaining([{ id: "opus" }]) });
  expect(meta).toMatchObject({ claudeEngines: [claude], engines: expect.arrayContaining([claude]) });
});
