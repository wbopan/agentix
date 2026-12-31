import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { listen, setup, wait } from "./cli-fixture";

describe("local history", () => {
  it("leaves old sync state untouched and keeps edits local through a restart", async () => {
    const f = setup();
    const dir = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    const local = join(dir, "chat.jsonl");
    const transcript = '{"type":"user","message":{"role":"user","content":"local edit"}}\n';
    writeFileSync(local, transcript);
    writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home, created: 1 } }));
    writeFileSync(join(f.state, "r2-versions.json"), '{"conv/chat":{"pending":true}}');
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(new URL(req.url!, "http://hub.test").pathname);
      req.resume();
      res.end("{}");
    });
    const hub = "http://127.0.0.1:" + await listen(server);
    server.on("upgrade", (req, socket) => { requests.push(req.url!); socket.destroy(); });
    writeFileSync(join(f.home, ".config/agentix/machine"), "test");
    writeFileSync(join(f.home, ".config/agentix/runner.key"), "test-key");
    const { child, base } = await f.runner({ AGENTIX_SWARMD_HTTP: hub });
    mkdirSync(join(f.home, "artifacts/demo"), { recursive: true });
    writeFileSync(join(f.home, "artifacts/demo/item.txt"), "example");
    const edit = await fetch(base + "/v1/sessions/chat/organize", { method: "POST", body: '{"title":"edited"}' });
    expect(edit.status).toBe(200);
    child.kill("SIGUSR1");
    await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
    expect(requests).toEqual([]);
    expect(readFileSync(join(f.state, "r2-versions.json"), "utf8")).toBe('{"conv/chat":{"pending":true}}');
    expect(readFileSync(join(f.home, "artifacts/demo/item.txt"), "utf8")).toBe("example");
    expect(readFileSync(local, "utf8")).toBe(transcript);
    expect(child.exitCode, f.output()).toBe(0);
  });
});
