import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { listen, setup, wait } from "./cli-fixture";

const env = { AGENTIX_STATE: "r2" };
const root = "/state/artifacts/";
const marker = () => JSON.stringify({ machine_restored: true, artifacts_restored: true, ts: Date.now() / 1000 });

it("backs up excluded entries before pruning and never scans, transfers or deletes excluded files", async () => {
  const f = setup();
  const index = join(f.state, "r2-versions.json");
  const original = JSON.stringify({
    "artifacts/demo/cache/missing": { sha256: "old" },
    "artifacts/demo/cache/stale": { sha256: "old" },
    "artifacts/other/stale": { sha256: "old" },
    "files/service": { version: 3 },
  });
  writeFileSync(index, original);
  const journal = '["artifacts/demo/cache/extra",{"size":99}]\n';
  writeFileSync(index + ".jsonl", journal);
  const dir = join(f.home, "artifacts/demo");
  mkdirSync(join(dir, "cache"), { recursive: true });
  writeFileSync(join(dir, "cache/local"), "local");
  writeFileSync(join(dir, "cache-more"), "included");
  symlinkSync("cache", join(dir, "alias"));
  // Observe real directory reads, including traversal that produces no requests.
  const probe = join(f.home, "probe.cjs");
  writeFileSync(probe, `
    const fs = require("node:fs"), read = fs.readdirSync;
    fs.readdirSync = function(path, ...args) {
      if (String(path).endsWith("/demo/cache")) console.error("entered cache");
      return read(path, ...args);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    requests.push(req.method + " " + req.url);
    const keys = ["demo/cache/missing", "demo/cache/local", "demo/alias/new", "other/new", "demo/remote"];
    if (req.url === root) res.end(JSON.stringify({ items: keys.map(key => ({ key })) }));
    else if (req.url?.startsWith(root)) res.end("remote");
    else res.end('{"items":[]}');
  });
  const ws = new WebSocketServer({ server });
  onTestFinished(() => { ws.close(); });
  const { child } = await f.runner("http://127.0.0.1:" + await listen(server), {
    ...env, AGENTIX_R2_EXCLUDE: '["demo/cache","other"]', NODE_OPTIONS: "--require=" + probe,
  });
  await vi.waitFor(() => {
    expect(ws.clients.size).toBe(1);
    expect(requests).toContain("GET " + root + "demo/remote");
  }, wait);
  for (const peer of ws.clients) peer.send('{"type":"handoff"}');
  await vi.waitFor(() => expect(child.exitCode, f.output()).toBe(0), wait);
  expect(requests.filter(r => r.includes(root))).toEqual([
    "GET " + root, "GET " + root + "demo/remote", "PUT " + root + "demo/cache-more",
  ]);
  expect(f.output()).not.toContain("entered cache");
  expect(readFileSync(join(dir, "cache/local"), "utf8")).toBe("local");
  expect(readdirSync(join(dir, "cache"))).toEqual(["local"]);
  const backups = readdirSync(f.state).filter(name => name.endsWith(".bak"));
  expect(backups).toHaveLength(1);
  expect(readFileSync(join(f.state, backups[0]), "utf8")).toBe(original);
  expect(readFileSync(join(f.state, backups[0]) + ".jsonl", "utf8")).toBe(journal);
  const saved = JSON.parse(readFileSync(index, "utf8"));
  expect(saved["files/service"]).toEqual({ version: 3 });
  expect(Object.keys(saved).filter(k => k.startsWith("artifacts/")).sort())
    .toEqual(["artifacts/demo/cache-more", "artifacts/demo/remote"]);
});

it("replays completed PUTs after SIGKILL mid-round, ignoring only a torn final append", async () => {
  const f = setup();
  const index = join(f.state, "r2-versions.json");
  writeFileSync(index, "{}");
  writeFileSync(join(f.state, "in-place-restart.json"), marker());
  const dir = join(f.home, "artifacts/demo");
  mkdirSync(dir, { recursive: true });
  for (const key of ["a", "b"]) writeFileSync(join(dir, key), key);
  const puts: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === "PUT" && req.url?.startsWith(root)) {
      puts.push(req.url);
      if (puts.length === 2) return;
    }
    res.end('{"items":[]}');
  });
  const hub = "http://127.0.0.1:" + await listen(server);
  const first = await f.runner(hub, env);
  await vi.waitFor(() => expect(puts).toHaveLength(2), wait);
  first.child.kill("SIGKILL");
  await once(first.child, "exit");
  expect(readFileSync(index, "utf8")).not.toContain("artifacts/demo/a");
  expect(readFileSync(index + ".jsonl", "utf8")).toContain("artifacts/demo/a");
  appendFileSync(index + ".jsonl", '["artifacts/demo/b",');
  writeFileSync(join(f.state, "in-place-restart.json"), marker());
  const second = await f.runner(hub, env);
  await vi.waitFor(() => expect(second.child.exitCode ?? f.output()).toContain("uploaded=1"), wait);
  expect(puts).toEqual(["demo/a", "demo/b", "demo/b"].map(key => root + key));
  const saved = JSON.parse(readFileSync(index, "utf8"));
  expect(saved["artifacts/demo/a"].size).toBe(1);
  expect(saved["artifacts/demo/b"].size).toBe(1);
  expect(readFileSync(index + ".jsonl", "utf8")).toBe("");
});

it("serves sessions during a large checkpoint and writes one snapshot for a batch", async () => {
  const f = setup();
  const index = join(f.state, "r2-versions.json");
  const entry = { sha256: "a".repeat(64), size: 123, mtime_ns: 1, mtime: 1 };
  const data: Record<string, unknown> = {};
  for (let i = 0; i < 100_000; i++) data["files/sample/" + i] = entry;
  writeFileSync(index, JSON.stringify(data));
  writeFileSync(join(f.state, "in-place-restart.json"), marker());
  const dir = join(f.home, "artifacts/demo");
  mkdirSync(dir, { recursive: true });
  for (const key of ["a", "b", "c"]) writeFileSync(join(dir, key), key);
  let uploading = false;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    req.resume();
    if (req.url?.startsWith(root)) {
      uploading = true;
      await ready;
    }
    res.end('{"items":[]}');
  });
  const { base, child } = await f.runner("http://127.0.0.1:" + await listen(server), env);
  const writing = () => readdirSync(f.state).find(n => n.startsWith("r2-versions.json.") && n.endsWith(".tmp"));
  // The initial organization PUT is a separate checkpoint.
  await vi.waitFor(() => expect(uploading).toBe(true), wait);
  release();
  const snapshots = new Set<string>();
  let concurrent = 0;
  const deadline = Date.now() + 8000;
  while (!f.output().includes("uploaded=3") && Date.now() < deadline) {
    const before = writing();
    const response = await fetch(base + "/v1/sessions", { signal: AbortSignal.timeout(5000) });
    expect(response.status).toBe(200);
    await response.json();
    if (before && existsSync(join(f.state, before))) {
      snapshots.add(before);
      concurrent++;
    }
  }
  expect(child.exitCode, f.output()).toBeNull();
  expect(f.output()).toContain("uploaded=3");
  expect(concurrent).toBeGreaterThan(0);
  expect(snapshots.size).toBe(1);
  expect(Object.keys(JSON.parse(readFileSync(index, "utf8")))).toHaveLength(100_004);
});

it("finishes the last restored record when SIGUSR1 arrives during its append", async () => {
  const f = setup();
  const probe = join(f.home, "slow-disk.cjs");
  writeFileSync(probe, `
    const fs = require("node:fs/promises"), append = fs.appendFile;
    fs.appendFile = async function(path, data, ...args) {
      if (String(path).endsWith(".jsonl") && String(data).includes("artifacts/demo/last")) {
        process.kill(process.pid, "SIGUSR1");
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      return append(path, data, ...args);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  let downloading = false;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    req.resume();
    if (req.url === root) res.end('{"items":[{"key":"demo/last"}]}');
    else if (req.url === root + "demo/last") {
      downloading = true;
      await ready;
      res.end("content");
    } else res.end('{"items":[]}');
  });
  const ws = new WebSocketServer({ server });
  onTestFinished(() => { ws.close(); });
  const { child } = await f.runner("http://127.0.0.1:" + await listen(server), {
    ...env, NODE_OPTIONS: "--require=" + probe,
  });
  await vi.waitFor(() => {
    expect(downloading).toBe(true);
    expect(ws.clients.size).toBe(1);
  }, wait);
  release();
  await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
  expect(child.exitCode, f.output()).toBe(0);
  expect(JSON.parse(readFileSync(join(f.state, "r2-versions.json"), "utf8"))["artifacts/demo/last"].size).toBe(7);
  expect(JSON.parse(readFileSync(join(f.state, "in-place-restart.json"), "utf8")).artifacts_restored).toBe(true);
});
