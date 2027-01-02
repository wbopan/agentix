// Real CLI processes, isolated homes and ephemeral loopback ports. Only the ACP provider is a fixture.
import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { expect, inject, onTestFinished, vi } from "vitest";
import { EngineProcess } from "../src/acp/engine";
import { agySocket, AGY_DEFAULT } from "../src/engines/agy";
import { socketRoot } from "../src/env/paths";

export const dist = inject("dist" as never) as string;
export const node = process.execPath;
export const wait = { timeout: 5000 };

export async function listen(server: Server | TcpServer) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  return (server.address() as { port: number }).port;
}

export async function port() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const n = (server.address() as { port: number }).port;
  await new Promise<void>(r => server.close(() => r()));
  return n;
}

export function setup() {
  const home = mkdtempSync(join(tmpdir(), "ax-"));
  const state = join(home, ".local/share/agentix");
  const config = join(home, ".config/agentix");
  const log = join(home, "calls");
  for (const dir of [state, config]) mkdirSync(dir, { recursive: true });
  // Cached catalogs alone no longer make a new local engine usable.
  function installClaude() {
    const bin = join(home, ".local/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "claude"), `#!/bin/sh
[ "$*" = "auth status --json" ] || exit 1
echo '{"loggedIn":true}'
`, { mode: 0o755 });
    const adapter = join(state, "claude-acp/node_modules/@agentclientprotocol/claude-agent-acp/dist");
    mkdirSync(adapter, { recursive: true });
    symlinkSync(resolve(__dirname, "fixtures/fake-acp.mjs"), join(adapter, "index.js"));
  }
  const socketPath = join(socketRoot(state), "claude-acp.sock");
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH, AGENTIX_SANDBOX: "direct", FAKE_LOG: log, FAKE_RECORD_DONE: "1" };
  let output = "";
  function track<T extends ChildProcess>(child: T): T {
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", d => { output += d; });
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    });
    return child;
  }
  const launch = (args: string[], extra: NodeJS.ProcessEnv = {}, executable = node) =>
    track(spawn(executable, args, { cwd: home, env: { ...env, ...extra } }));

  // Observe the built local engine at its Hub callback boundary in an isolated process.
  async function embedded(receive: (msg: import("@agentix/protocol").RunnerMessage) => void,
    initial?: import("@agentix/protocol").HubMessage) {
    writeFileSync(join(config, "machine"), "m1");
    const n = await port();
    const child = track(fork(resolve(__dirname, "fixtures/embedded.mjs"), [join(dist, "local.mjs")], {
      cwd: home, env: { ...env, RUNNER_PORT: String(n) }, execArgv: [], silent: true,
    }));
    child.on("message", (msg: import("@agentix/protocol").RunnerMessage) => {
      receive(msg);
      if (msg.type === "hello" && initial) child.send(initial);
    });
    return { child, base: "http://127.0.0.1:" + n };
  }
  async function local(extra: NodeJS.ProcessEnv = {}, onListening?: (url: string) => Promise<void>) {
    writeFileSync(join(config, "machine"), "m1");
    writeFileSync(join(config, "runner.key"), "tok");
    const n = await port();
    let internal = await port();
    while (internal === n) internal = await port();
    const url = "http://127.0.0.1:" + n;
    const base = "http://127.0.0.1:" + internal;
    writeFileSync(join(config, "hub"), url);
    const child = launch([join(dist, "../../hub/dist/hub-node.cjs"), "--local", "--port", String(n)],
      { RUNNER_PORT: String(internal), AGENTIX_TOKEN: "tok", ...extra });
    // The local CLI scans existing transcripts before binding. The test deadline
    // bounds that cold scan. Measure HTTP readiness from the actual listen event.
    await new Promise<void>((resolve, reject) => {
      const closed = () => reject(new Error("Hub exited before listening: " + output));
      function listening() {
        if (!output.includes("swarmd listening on " + url + " ")) return;
        child.stdout.off("data", listening);
        child.off("close", closed);
        resolve();
      }
      child.once("close", closed);
      child.stdout.on("data", listening);
    });
    await Promise.all([
      onListening?.(url),
      vi.waitFor(async () => {
        expect(child.exitCode, output).toBeNull();
        expect((await fetch(url + "/health")).ok).toBe(true);
        expect((await fetch(base + "/v1/sessions")).status).toBe(200);
      }, wait),
    ]);
    return { child, url, base };
  }
  async function runner(extra: NodeJS.ProcessEnv = {}) {
    const n = await port();
    const base = "http://127.0.0.1:" + n;
    const child = launch([join(dist, "runner.mjs")], { RUNNER_PORT: String(n), ...extra });
    await vi.waitFor(async () => {
      expect(child.exitCode, output).toBeNull();
      expect((await fetch(base + "/v1/sessions")).status).toBe(200);
    }, wait);
    const post = (path: string, body: unknown) => fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { child, base, post };
  }
  async function engine(extra: NodeJS.ProcessEnv = {}, kind: "claude" | "agy" | "codex" = "claude") {
    const path = kind === "agy" ? join(socketRoot(state), "acp", basename(agySocket(home, AGY_DEFAULT)))
      : kind === "codex" ? join(socketRoot(state), "codex-acp.sock") : socketPath;
    const argv = [node, join(dist, "agyhost.mjs")];
    const e = new EngineProcess({
      kind, cwd: home, home, stateDir: state, account: kind === "agy" ? AGY_DEFAULT : kind === "codex" ? "codex" : "claude-code", socketPath: path,
      spawnHost: () => ({ argv: [...argv, home, path, node, resolve(__dirname, "fixtures/fake-acp.mjs")], cwd: home, env: { ...env, ...extra } }),
    }, { notify() {}, request: async () => ({}), promptDone() {}, exited() {} });
    e.start();
    const { sessionId } = await e.call<{ sessionId: string }>("session/new", {});
    const pid = e.hostPid!;
    onTestFinished(() => { e.detach(); try { process.kill(pid); } catch { /* exited */ } });
    writeFileSync(join(state, kind + ".json"), JSON.stringify({ [sessionId]: { cwd: home, created: Date.now() / 1000 } }));
    return { e, sessionId };
  }
  return { home, state, installClaude, socketPath, launch, local, embedded, runner, engine, log, output: () => output };
}
