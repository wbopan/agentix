import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { tarGzip } from "../src/sync/moving";
import { listen, setup, wait } from "./cli-fixture";

describe.each(["python", "node"])("local history on %s", runtime => {
  it.each(["remote", "pending", "restart"])("preserves other state on %s recovery", async mode => {
    const f = setup();
    const dir = join(f.home, ".claude/projects", f.home.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    const local = join(dir, "chat.jsonl");
    const transcript = '{"type":"user","message":{"role":"user","content":"local edit"}}\n';
    writeFileSync(local, transcript);
    writeFileSync(join(f.state, "claude.json"), JSON.stringify({ chat: { cwd: f.home, created: 1 } }));
    writeFileSync(join(f.state, "r2-versions.json"), '{"conv/chat":{"pending":true}}');
    writeFileSync(join(f.state, "in-place-restart.json"), JSON.stringify({
      ts: Date.now() / 1000, pending_saves: ["chat"], machine_restored: mode === "restart", artifacts_restored: true,
    }));
    writeFileSync(join(f.home, "personal.py"), "SYNC_CONVERSATIONS = False\n");
    const overlay = join(f.home, "overlay.mjs");
    writeFileSync(overlay, "export default { syncConversations: false };");
    const folder = join(f.home, "service");
    const archive = tarGzip([{ name: "files/cursor", data: Buffer.from("saved") }]);
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.method + " " + req.url);
      req.resume();
      if (req.url === "/state/m1/files" + folder) {
        res.end(archive);
        return;
      }
      const items = req.url === "/state/m1/" ? [{ key: "files" + folder, version: 1 }] : [];
      if (items.length && mode === "remote") items.push({ key: "conv/remote", version: 2 });
      res.end(JSON.stringify({ items, files: {} }));
    });
    const hub = "http://127.0.0.1:" + await listen(server);
    const ws = new WebSocketServer({ server });
    onTestFinished(() => { ws.close(); });
    const frames: string[] = [];
    ws.on("connection", peer => peer.on("message", data => frames.push(JSON.parse(String(data)).type)));
    const { child, base } = runtime === "python"
      ? await f.pythonRunner(hub, { PYTHONPATH: f.home })
      : await f.runner(hub, { AGENTIX_STATE: "r2", AGENTIX_RUNNER_OVERLAY: overlay });
    await vi.waitFor(() => expect(frames, f.output()).toContain("hello"), wait);
    mkdirSync(join(f.home, "artifacts/demo"), { recursive: true });
    writeFileSync(join(f.home, "artifacts/demo/item.txt"), "example");
    const edit = await fetch(base + "/v1/sessions/chat/organize", { method: "POST", body: '{"title":"edited"}' });
    expect(edit.status).toBe(200);
    for (const peer of ws.clients) peer.send('{"type":"handoff"}');
    await vi.waitFor(() => expect(child.exitCode, f.output()).not.toBeNull(), wait);
    expect(requests.filter(r => r.includes("/conv/"))).toEqual([]);
    expect(requests.includes("GET /state/m1/")).toBe(mode !== "restart");
    expect(requests.includes("GET /state/artifacts/")).toBe(mode !== "restart");
    expect(requests).toEqual(expect.arrayContaining([
      "PUT /state/m1/org", "PUT /state/artifacts/demo/item.txt",
    ]));
    if (mode !== "restart") expect(readFileSync(join(folder, "cursor"), "utf8")).toBe("saved");
    expect(readFileSync(local, "utf8")).toBe(transcript);
    expect(frames).toContain("handed_off");
    expect(child.exitCode, f.output()).toBe(0);
  });
});
