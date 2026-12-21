import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { buildRouter } from "../src/api/routes";
import { acctCli } from "../src/cli/acct";
import { buildTempAgyHome, buildTempCodexHome, enforceQuotaGuard, QuotaGuardError } from "../src/cli/headless";
import { ClaudeSession } from "../src/engines/claude-session";
import { Link } from "../src/link/index";
import { runUplink, toSend } from "../src/link/uplink";
import { PluginStats } from "../src/plugins/pluginstats";
import { Store } from "../src/store/index";
import { AgentUse } from "../src/usage/agentuse";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-link-test-"));
  temps.push(d);
  return d;
};

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("Link (in-process tunnel + event-driven watch) & Uplink", () => {
  it("connects via WS, sends hello, tunnels HTTP with raw deflate in-process, answers whose, and runs incremental uplink", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const sid = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const jsonl = join(root, `${sid}.jsonl`);
    writeFileSync(
      jsonl,
      [
        JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-19T12:00:00Z", message: { role: "user", content: "Ping" } }),
        JSON.stringify({
          type: "assistant",
          sessionId: sid,
          cwd: root,
          timestamp: "2026-12-19T12:00:01Z",
          message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Pong" }] },
        }),
      ].join("\n") + "\n",
    );

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.claude[sid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();
    store.booting = false;
    store.scanned = true;

    const pluginStats = new PluginStats({ state, convDirs: [agyDir], claudeDir: null, codexDir: null, enabled: () => ({}) });
    const agentUse = new AgentUse(join(state, "usage.db"), [agyDir], undefined, "", "");
    const router = buildRouter({ store, pluginStats, agentUse, startedAt: Date.now() / 1000, readOnly: true });

    // Real HTTP + WebSocket mock Hub
    const syncedSessions: any[] = [];
    const order: string[] = [];
    const httpSrv = createServer((req, res) => {
      if (req.url?.startsWith("/sync/manifest")) {
        order.push("manifest");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stamps: {}, counts: {} }));
        return;
      }
      if (req.url?.startsWith("/sync/session")) {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          order.push("push");
          syncedSessions.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: httpSrv });
    const received: any[] = [];
    let hubSocket: WebSocket | null = null;
    const waiters: Array<() => void> = [];
    const waitFor = (pred: () => boolean, timeoutMs = 4000) =>
      new Promise<void>((resolve, reject) => {
        if (pred()) return resolve();
        const timer = setTimeout(() => reject(new Error("timeout waiting for WS message")), timeoutMs);
        const check = () => {
          if (pred()) {
            clearTimeout(timer);
            resolve();
          }
        };
        waiters.push(check);
      });

    wss.on("connection", (ws) => {
      hubSocket = ws;
      ws.on("message", (d) => {
        const txt = d.toString("utf8");
        if (txt === "ping") {
          ws.send("pong");
          return;
        }
        received.push(JSON.parse(txt));
        for (const fn of [...waiters]) fn();
      });
    });

    await new Promise<void>((resolve) => httpSrv.listen(0, "127.0.0.1", resolve));
    const port = (httpSrv.address() as AddressInfo).port;
    const link = new Link(store, router, {
      machine: "test-box",
      key: "test-secret",
      hubUrl: `http://127.0.0.1:${port}`,
      enableServices: false,
      enableR2: false,
      enableMirror: false,
      stateDir: state,
    });
    cleanups.push(async () => {
      link.halt();
      wss.close();
      await new Promise<void>((r) => httpSrv.close(() => r()));
      pluginStats.stop();
      agentUse.stop();
      store.telemetry.close();
    });

    void link.run();
    await waitFor(() => received.some((m) => m.type === "hello"));
    const hello = received.find((m) => m.type === "hello");
    expect(hello.messaging).toBe(2);
    expect(hello.recycle).toBe(2);

    // Send tunneled GET /v1/sessions with z=1 (raw deflate) — zero loopback HTTP!
    hubSocket!.send(JSON.stringify({ type: "http", id: 7, method: "GET", path: "/v1/sessions", content_type: null, chunks: 0, z: 1 }));
    await waitFor(() => received.some((m) => m.type === "http_end" && m.id === 7));
    const head = received.find((m) => m.type === "http_head" && m.id === 7);
    expect(head.status).toBe(200);
    expect(head.z).toBe(1);
    const bodyRaw = Buffer.concat(
      received.filter((m) => m.type === "http_body" && m.id === 7).map((m) => Buffer.from(m.data, "base64")),
    );
    const bodyJson = JSON.parse(inflateRawSync(bodyRaw).toString("utf8"));
    expect(bodyJson.sessions.length).toBe(1);
    expect(bodyJson.sessions[0].id).toBe(sid);

    // Send `whose`
    hubSocket!.send(JSON.stringify({ type: "whose", id: 9, conversation_id: sid }));
    await waitFor(() => received.some((m) => m.type === "whose_answer" && m.id === 9));
    const whose = received.find((m) => m.type === "whose_answer" && m.id === 9);
    expect(whose.session_id).toBe(sid);

    // Send `names` and verify boardDirectory updated
    hubSocket!.send(
      JSON.stringify({
        type: "names",
        agents: { w: { session: sid, label: "W", notify: true, explicit_messaging: true } },
        explicit_messaging_default: true,
        caps: { recycle: 2 },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(store.boardNames.get("w")).toBe(sid);

    // Run in-process Uplink against mock hub HTTP
    const up = await runUplink(store, "test-box", {
      stateDir: state,
      hubUrl: `http://127.0.0.1:${port}`,
      token: "test-secret",
    });
    expect(up.pushed).toBe(1);
    expect(syncedSessions.length).toBe(1);
    expect(syncedSessions[0].id).toBe(sid);
    const upload = () => runUplink(store, "test-box", {
      stateDir: state, hubUrl: `http://127.0.0.1:${port}`, token: "test-secret",
    });
    const results = await Promise.all([upload(), upload()]);
    expect(results.map(r => r.pushed)).toEqual([1, 1]);
    expect(order).toEqual(["manifest", "push", "manifest", "push", "manifest", "push"]);
    expect(new Set(syncedSessions.map(p => p.upload_id)).size).toBe(3);
    for (const push of syncedSessions) expect(push).toMatchObject({ upload_id: expect.any(String), batch: 0 });
  });
});

describe("headless & acct CLI guards", () => {
  it("builds isolated ephemeral Agy and Codex homes, blocks bare -p guard, and fails closed on quota guard", async () => {
    const fakeHome = makeTemp();
    mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok-agy");
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(join(fakeHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "tok-codex" } }));

    const agyTmp = makeTemp();
    buildTempAgyHome(
      { id: "agy:a", engine: "antigravity", slot: "antigravity", label: "A", ui_name: "A", email: "a@example.com", default: true, auth: { kind: "agy-home" } },
      agyTmp,
      { realHome: fakeHome },
    );
    expect(existsSync(join(agyTmp, ".gemini", "antigravity-cli", "antigravity-oauth-token"))).toBe(true);

    const codexTmp = makeTemp();
    await buildTempCodexHome(
      { id: "codex:a", engine: "codex", slot: "codex", label: "C", ui_name: "C", email: "c@example.com", default: true, auth: { kind: "codex-oauth-dir" } },
      codexTmp,
      { realHome: fakeHome },
    );
    expect(existsSync(join(codexTmp, "config.toml"))).toBe(true);

    // Guard blocks bare `claude -p`
    const prevAllow = process.env.AGENTIX_ALLOW_RAW_EXEC;
    delete process.env.AGENTIX_ALLOW_RAW_EXEC;
    const rc = await acctCli(["guard", "claude", "-p", "hello"]);
    if (prevAllow !== undefined) process.env.AGENTIX_ALLOW_RAW_EXEC = prevAllow;
    expect(rc).toBe(2);

    // Quota guard fails closed when unreachable
    await expect(
      enforceQuotaGuard(
        { id: "claude:missing", engine: "claude-code", slot: "claude-code", label: "M", ui_name: "M", email: "", default: true, auth: { kind: "claude-oauth-dir", dir: join(fakeHome, "nonexistent") } },
        { minWeekly: 20, live: true, realHome: fakeHome },
      ),
    ).rejects.toThrow(QuotaGuardError);
  });

  it("uplink toSend emits removedIds incrementally instead of forcing whole rewrites, and runUplink skips live items", async () => {
    const items: Array<[Record<string, unknown>, number]> = [
      [{ id: "s1" }, 11],
      [{ id: "s2" }, 22],
      [{ id: "s3" }, 33],
    ];
    const inc = toSend(items, { s1: 11, s2: 20, live9: 99 }, 3, true);
    expect(inc.first).toBe(false);
    expect(inc.items.map((it) => it.id)).toEqual(["s2", "s3"]);
    expect(inc.removedIds).toEqual(["live9"]);

    const empty = toSend([[{ id: "s1" }, 11]], {}, undefined, true);
    expect(empty.first).toBe(false);
    expect(empty.items.map((it) => it.id)).toEqual(["s1"]);
    expect(empty.removedIds).toEqual([]);

    // Verify runUplink filters out transient live:true streaming items.
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    const sid = "cccccccc-dddd-eeee-ffff-111111111111";
    const jsonl = join(root, `${sid}.jsonl`);
    writeFileSync(
      jsonl,
      JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:00Z", message: { role: "user", content: "Hello" } }) + "\n",
    );
    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.claude[sid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();
    sess.tail.push({ id: "live1", ord: 2_000_000_001, kind: "agent", text: "streaming...", ts: Date.now() / 1000, live: true, base: -1, group: 1 });

    const pushed: Array<{ items: Array<{ id: string }>; first: boolean; removed_ids?: string[] }> = [];
    const srv = createServer((req, res) => {
      if (req.url?.startsWith("/sync/manifest")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stamps: {}, counts: {}, versions: {} }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        pushed.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: body.items.length }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as AddressInfo).port;
    const res = await runUplink(store, "cloud", { stateDir: state, hubUrl: `http://127.0.0.1:${port}`, token: "tok" });
    expect(res.pushed).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].items.some((it) => it.id === "live1")).toBe(false);
  });

  it.each([false, true])("uplink gates removed_ids on manifest.delete_ids=%s when a session shrinks", async (hubSupportsDelete) => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    const sid = "dddddddd-eeee-ffff-0000-111111111111";
    const jsonl = join(root, `${sid}.jsonl`);
    const lines = [
      JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:00Z", message: { role: "user", content: "one" } }),
      JSON.stringify({ type: "assistant", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:01Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "two" }] } }),
      JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:02Z", message: { role: "user", content: "three" } }),
    ];
    writeFileSync(jsonl, lines.join("\n") + "\n");

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.claude[sid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();

    // Stateful Hub double: when hubSupportsDelete=false, mimics old Hub (omits delete_ids, 404 on session-delta, ignores removed_ids).
    const stored = new Map<string, Record<string, unknown>>();
    let curStamp = "";
    let version = 0;
    const pushes: Array<{ url: string; first: boolean; items: Array<{ id: string }>; removed_ids?: string[] }> = [];
    const srv = createServer((req, res) => {
      if (req.url?.startsWith("/sync/manifest")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          stamps: curStamp ? { [sid]: curStamp } : {},
          counts: stored.size ? { [sid]: stored.size } : {},
          versions: version ? { [sid]: version } : {},
          ...(hubSupportsDelete ? { delete_ids: true } : {}),
        }));
        return;
      }
      if (req.url?.startsWith("/sync/session-delta") && !hubSupportsDelete) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        pushes.push({ url: req.url || "", ...body });
        if (body.first) stored.clear();
        else if (hubSupportsDelete && Array.isArray(body.removed_ids)) {
          for (const id of body.removed_ids) stored.delete(id);
        }
        for (const it of body.items) stored.set(String(it.id), it);
        if (body.stamp) { curStamp = body.stamp; version += 1; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: stored.size }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as AddressInfo).port;
    const opts = { stateDir: state, hubUrl: `http://127.0.0.1:${port}`, token: "tok" };

    // Round 1: initial 3 items.
    const r1 = await runUplink(store, "cloud", opts);
    expect(r1).toMatchObject({ pushed: 1, whole: 1, failed: 0 });
    expect(stored.size).toBe(3);

    // Truncate JSONL from 3 items down to 2 items.
    writeFileSync(jsonl, lines.slice(0, 2).join("\n") + "\n");
    const r2 = await runUplink(store, "cloud", opts);
    expect(r2).toMatchObject({ pushed: 1, failed: 0 });
    expect(stored.size).toBe(2);
    if (hubSupportsDelete) {
      expect(r2.whole).toBe(0);
      expect(pushes[1].url).toContain("/sync/session-delta");
      expect(pushes[1].first).toBe(false);
      expect(pushes[1].removed_ids).toHaveLength(1);
    } else {
      // Old Hub without delete_ids: must fall back to full replace (`first: true`) so no orphaned 3rd item remains.
      expect(r2.whole).toBe(1);
      expect(pushes[1].url).toContain("/sync/session?");
      expect(pushes[1].first).toBe(true);
      expect(pushes[1].removed_ids).toBeUndefined();
    }
  });

  it("uplink recovers cleanly via /sync/session-delta 404 when Hub rolls back mid-sync after manifest", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    const sid = "eeeeeeee-ffff-0000-1111-222222222222";
    const jsonl = join(root, `${sid}.jsonl`);
    const lines = [
      JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:00Z", message: { role: "user", content: "one" } }),
      JSON.stringify({ type: "assistant", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:01Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "two" }] } }),
      JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:02Z", message: { role: "user", content: "three" } }),
    ];
    writeFileSync(jsonl, lines.join("\n") + "\n");

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.claude[sid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();

    const stored = new Map<string, Record<string, unknown>>();
    let curStamp = "";
    let version = 0;
    let rolledBack = false;
    let manifestCalls = 0;
    const seenUrls: string[] = [];
    const srv = createServer((req, res) => {
      seenUrls.push(req.url || "");
      if (req.url?.startsWith("/sync/manifest")) {
        manifestCalls += 1;
        // Manifest #1 (initial) and #2 (start of round 2) are served by the new Hub with delete_ids=true.
        // Immediately after manifest #2 is returned, flip to rolled-back old Hub before POST arrives.
        const advertiseDelete = !rolledBack;
        if (manifestCalls === 2) rolledBack = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          stamps: curStamp ? { [sid]: curStamp } : {},
          counts: stored.size ? { [sid]: stored.size } : {},
          versions: version ? { [sid]: version } : {},
          ...(advertiseDelete ? { delete_ids: true } : {}),
        }));
        return;
      }
      if (req.url?.startsWith("/sync/session-delta") && rolledBack) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body.first) stored.clear();
        else if (!rolledBack && Array.isArray(body.removed_ids)) {
          for (const id of body.removed_ids) stored.delete(id);
        }
        for (const it of body.items) stored.set(String(it.id), it);
        if (body.stamp) { curStamp = body.stamp; version += 1; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: stored.size }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as AddressInfo).port;
    const opts = { stateDir: state, hubUrl: `http://127.0.0.1:${port}`, token: "tok" };

    expect(await runUplink(store, "cloud", opts)).toMatchObject({ pushed: 1, whole: 1, failed: 0 });
    expect(stored.size).toBe(3);

    // Truncate to 2 items; manifest #2 advertises delete_ids=true, then Hub rolls back before POST.
    writeFileSync(jsonl, lines.slice(0, 2).join("\n") + "\n");
    const r2 = await runUplink(store, "cloud", opts);
    expect(r2).toMatchObject({ pushed: 1, whole: 1, failed: 0 });
    expect(stored.size).toBe(2);
    expect(seenUrls.some((u) => u.startsWith("/sync/session-delta"))).toBe(true);
    expect(manifestCalls).toBe(2);

    // Round 3: unchanged -> cleanly skipped with 2 items still in mirror.
    const r3 = await runUplink(store, "cloud", opts);
    expect(r3).toMatchObject({ pushed: 0, skipped: 1, failed: 0 });
    expect(stored.size).toBe(2);
  });

  it("uplink 404 fallback preserves original base_version and yields 409 if a concurrent writer won", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    const sid = "ffffffff-0000-1111-2222-333333333333";
    const jsonl = join(root, `${sid}.jsonl`);
    const lines = [
      JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:00Z", message: { role: "user", content: "one" } }),
      JSON.stringify({ type: "assistant", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:01Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "two" }] } }),
      JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-20T00:00:02Z", message: { role: "user", content: "three" } }),
    ];
    writeFileSync(jsonl, lines.join("\n") + "\n");

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.claude[sid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();

    const stored = new Map<string, Record<string, unknown>>();
    let curStamp = "";
    let version = 0;
    let rolledBack = false;
    let manifestCalls = 0;
    const srv = createServer((req, res) => {
      if (req.url?.startsWith("/sync/manifest")) {
        manifestCalls += 1;
        const advertiseDelete = !rolledBack;
        const respBody = JSON.stringify({
          stamps: curStamp ? { [sid]: curStamp } : {},
          counts: stored.size ? { [sid]: stored.size } : {},
          versions: version ? { [sid]: version } : {},
          ...(advertiseDelete ? { delete_ids: true } : {}),
        });
        if (manifestCalls === 2) {
          // After manifest #2 returns v1+delete_ids=true, Hub rolls back AND concurrent writer B commits 4 items / v2.
          rolledBack = true;
          stored.set("concurrent-4", { id: "concurrent-4", ord: 4, kind: "user", text: "four" });
          version += 1;
          curStamp = "concurrent-stamp";
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(respBody);
        return;
      }
      if (req.url?.startsWith("/sync/session-delta") && rolledBack) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body.base_version !== version) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "stale version" }));
          return;
        }
        if (body.first) stored.clear();
        for (const it of body.items) stored.set(String(it.id), it);
        if (body.stamp) { curStamp = body.stamp; version += 1; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: stored.size }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as AddressInfo).port;
    const opts = { stateDir: state, hubUrl: `http://127.0.0.1:${port}`, token: "tok" };

    expect(await runUplink(store, "cloud", opts)).toMatchObject({ pushed: 1, whole: 1, failed: 0 });
    expect(stored.size).toBe(3);

    // Truncate locally to 2 items, while manifest #2 returns v1+delete_ids=true right before B commits v2 (4 items).
    // Fallback MUST keep base_version=1, receive 409, and preserve B's 4 items.
    writeFileSync(jsonl, lines.slice(0, 2).join("\n") + "\n");
    const r2 = await runUplink(store, "cloud", opts);
    expect(r2).toMatchObject({ pushed: 0, failed: 1 });
    expect(stored.size).toBe(4);
    expect(version).toBe(2);
  });

  it("uplink skips registered sessions whose transcript file does not exist on disk without failing", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const missingSid = "missing-transcript-session";
    const liveSid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const liveJsonl = join(root, `${liveSid}.jsonl`);
    writeFileSync(
      liveJsonl,
      JSON.stringify({ type: "user", sessionId: liveSid, cwd: root, timestamp: "2026-12-20T00:00:00Z", message: { role: "user", content: "hi" } }) + "\n",
    );

    const store = new Store({ agyDir, stateDir: state, readOnly: true });
    store.claude[missingSid] = { cwd: join(root, "gone"), created: Date.now() / 1000, account: "claude-code" };
    store.claude[liveSid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const missingSess = new ClaudeSession(missingSid, store.sessionBridge(), join(root, "gone"), "claude-code");
    (missingSess as any).filePath = join(root, "gone", `${missingSid}.jsonl`);
    const liveSess = new ClaudeSession(liveSid, store.sessionBridge(), root, "claude-code");
    (liveSess as any).filePath = liveJsonl;
    store.sessions.set(missingSid, missingSess);
    store.sessions.set(liveSid, liveSess);

    const srv = createServer((req, res) => {
      if (req.url?.startsWith("/sync/manifest")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stamps: {}, counts: {}, versions: {} }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: body.items.length }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as AddressInfo).port;

    const res = await runUplink(store, "cloud", { stateDir: state, hubUrl: `http://127.0.0.1:${port}`, token: "tok" });
    expect(res).toMatchObject({ pushed: 1, skipped: 1, failed: 0 });
    store.telemetry.close();
  });
});
