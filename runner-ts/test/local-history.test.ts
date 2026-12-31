import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { listen, setup, wait } from "./cli-fixture";

describe("local history", () => {
  it("leaves old sync state untouched and keeps edits local through a handoff", async () => {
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
    const ws = new WebSocketServer({ server });
    onTestFinished(() => { ws.close(); });
    const frames: string[] = [];
    ws.on("connection", peer => peer.on("message", data => frames.push(JSON.parse(String(data)).type)));
    const { child, base } = await f.runner(hub);
    await vi.waitFor(() => expect(frames, f.output()).toContain("hello"), wait);
    mkdirSync(join(f.home, "artifacts/demo"), { recursive: true });
    writeFileSync(join(f.home, "artifacts/demo/item.txt"), "example");
    const edit = await fetch(base + "/v1/sessions/chat/organize", { method: "POST", body: '{"title":"edited"}' });
    expect(edit.status).toBe(200);
    for (const peer of ws.clients) peer.send('{"type":"handoff"}');
    await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
    expect(requests.filter(path => /^\/(state\/|sync\/(manifest|session|census))/.test(path))).toEqual([]);
    expect(readFileSync(join(f.state, "r2-versions.json"), "utf8")).toBe('{"conv/chat":{"pending":true}}');
    expect(readFileSync(join(f.home, "artifacts/demo/item.txt"), "utf8")).toBe("example");
    expect(readFileSync(local, "utf8")).toBe(transcript);
    expect(frames).toContain("handed_off");
    expect(child.exitCode, f.output()).toBe(0);
  });
});
