import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RECENT } from "../src/env/log";
import { json } from "../src/api/http";
import { buildRouter } from "../src/api/routes";
import { listen } from "../src/api/server";
import { ClaudeSession } from "../src/engines/claude-session";
import { PluginStats } from "../src/plugins/pluginstats";
import { Store } from "../src/store/index";
import { boardInput } from "../src/transcript/board";
import { AgentUse } from "../src/usage/agentuse";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-api-test-"));
  temps.push(d);
  return d;
};

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("Store + Router + real HTTP/SSE server", () => {
  it("logs a slow HTTP request once while still pending and omits private URL data", async () => {
    const state = makeTemp();
    const store = new Store({ agyDir: state, stateDir: state, artifactsDir: join(state, "artifacts"), readOnly: true });
    const pluginStats = new PluginStats({ state, convDirs: [state], claudeDir: null, codexDir: null, enabled: () => ({}) });
    const agentUse = new AgentUse(join(state, "usage.db"), [state], undefined, "", "");
    const router = buildRouter({ store, pluginStats, agentUse, startedAt: Date.now() / 1000, readOnly: true });
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    router.get("/v1/requests/:id", async () => {
      started();
      await pending;
      return json(200, {});
    });
    const server = await listen(req => router.handle(req), 0);
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const first = RECENT.length;
    const warnings = () => RECENT.slice(first).filter(([, , data]) => String(data.text).startsWith("http_inflight "));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      expect((await fetch(base + "/v1/meta")).status).toBe(200);
      const response = fetch(base + "/v1/requests/private-id?token=secret");
      await entered;
      // A cancelled request can leave its handler pending. Its warning must be disarmed immediately.
      const ac = new AbortController();
      const count = vi.getTimerCount();
      const cancelled = router.handle({
        method: "GET", url: "/v1/requests/cancelled", headers: {}, body: Buffer.alloc(0), signal: ac.signal,
      });
      expect(vi.getTimerCount()).toBe(count + 1);
      ac.abort();
      expect(vi.getTimerCount()).toBe(count);
      vi.advanceTimersByTime(19_999);
      expect(warnings()).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(warnings().map(([, , data]) => data.text)).toEqual([
        'http_inflight {"method":"GET","path":"/v1/requests/*","ms":20000}',
      ]);
      vi.advanceTimersByTime(20_000);
      release();
      await cancelled;
      expect((await response).status).toBe(200);
      expect(warnings()).toHaveLength(1);
      expect(JSON.stringify(RECENT.slice(first))).not.toMatch(/private-id|secret/);
    } finally {
      release();
      vi.useRealTimers();
      await new Promise<void>(r => server.close(() => r()));
      pluginStats.stop();
      agentUse.stop();
      store.telemetry.close();
    }
  });

  it("serves sessions, organize, board directory, artifacts/brain security headers, local files, archives, and live SSE", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(join(agyDir, "brain"), { recursive: true });

    const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const jsonl = join(root, `${sid}.jsonl`);
    writeFileSync(
      jsonl,
      [
        JSON.stringify({ type: "user", sessionId: sid, cwd: root, timestamp: "2026-12-19T12:00:00Z", message: { role: "user", content: "Hello" } }),
        JSON.stringify({
          type: "assistant",
          sessionId: sid,
          cwd: root,
          timestamp: "2026-12-19T12:00:01Z",
          message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Hi there!" }] },
        }),
      ].join("\n") + "\n",
    );

    const artifactsDir = join(root, "artifacts");
    const store = new Store({ agyDir, stateDir: state, artifactsDir, readOnly: true });
    store.claude[sid] = { cwd: root, created: Date.now() / 1000, account: "claude-code" };
    const sess = new ClaudeSession(sid, store.sessionBridge(), root, "claude-code");
    (sess as any).filePath = jsonl;
    store.sessions.set(sid, sess);
    sess.readDb();
    store.booting = false;

    // Create a brain file and a standalone artifact file under the board agent's key (`worker`)
    const brainDir = join(agyDir, "brain", sid);
    mkdirSync(brainDir, { recursive: true });
    writeFileSync(join(brainDir, "report.html"), "<html><body><h1>Demo</h1></body></html>");
    const ownArtDir = join(artifactsDir, "worker");
    mkdirSync(ownArtDir, { recursive: true });
    writeFileSync(join(ownArtDir, "plan.md"), "# Plan\nStep 1\n");

    // Local text file and tar.gz archive for /v1/file and /v1/archive
    const sampleTxt = join(root, "notes.txt");
    writeFileSync(sampleTxt, "line 1\nline 2\nline 3\n");
    const sampleArchive = join(root, "bundle.tar.gz");
    writeFileSync(join(root, "inside.txt"), "archive content");
    execFileSync("tar", ["-czf", sampleArchive, "-C", root, "inside.txt"]);

    const pluginStats = new PluginStats({ state, convDirs: [agyDir], claudeDir: null, codexDir: null, enabled: () => ({}) });
    const agentUse = new AgentUse(join(state, "usage.db"), [agyDir], undefined, "", "");
    const router = buildRouter({ store, pluginStats, agentUse, startedAt: Date.now() / 1000, readOnly: true });

    const server = await listen((req) => router.handle(req), 0, "127.0.0.1");
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((r) => server.close(() => r()));
      pluginStats.stop();
      agentUse.stop();
      store.telemetry.close();
    });

    // 1. GET /v1/sessions
    const listRes = await fetch(`${base}/v1/sessions`);
    expect(listRes.status).toBe(200);
    const listJson: any = await listRes.json();
    expect(listJson.sessions.length).toBe(1);
    expect(listJson.sessions[0].id).toBe(sid);

    // 2. GET /v1/sessions/:id with limit
    const pageRes = await fetch(`${base}/v1/sessions/${sid}?limit=10`);
    expect(pageRes.status).toBe(200);
    const pageJson: any = await pageRes.json();
    expect(pageJson.session.items.length).toBeGreaterThanOrEqual(2);

    // 3. POST /v1/sessions/:id/organize
    const orgRes = await fetch(`${base}/v1/sessions/${sid}/organize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Custom Title", color: "blue" }),
    });
    expect(orgRes.status).toBe(200);
    expect(store.org.sessions[sid].title).toBe("Custom Title");

    // 4. POST /v1/board/names & GET /v1/board & GET /v1/board/whose
    // Pre-cutover legacy session (omitted explicit_messaging) keeps its visible plain-text assistant reply even when
    // explicit_messaging_default is true.
    const legacyNamesRes = await fetch(`${base}/v1/board/names`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agents: { worker: { session: sid, label: "Worker", notify: true } },
        explicit_messaging_default: true,
        caps: { recycle: 2 },
      }),
    });
    expect(legacyNamesRes.status).toBe(200);
    const legacyChat: any = await (await fetch(`${base}/v1/sessions/${sid}?limit=10`)).json();
    expect(legacyChat.session.items.some((it: any) => it.kind === "agent")).toBe(true);

    const namesRes = await fetch(`${base}/v1/board/names`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agents: { worker: { session: sid, label: "Worker", notify: true, explicit_messaging: true }, remote: { session: "elsewhere" } },
        explicit_messaging_default: true,
        caps: { recycle: 2 },
      }),
    });
    expect(namesRes.status).toBe(200);
    expect(store.boardNames.get("worker")).toBe(sid);
    expect(store.usesExplicitMessaging(sid)).toBe(true);

    const boardRes: any = await (await fetch(`${base}/v1/board`)).json();
    expect(boardRes.poses[sid]).toBe("idle");

    const whoseRes: any = await (await fetch(`${base}/v1/board/whose?conversation_id=${sid}`)).json();
    expect(whoseRes.session_id).toBe(sid);
    expect(whoseRes.agent).toBe("worker");
    expect(store.board.has("elsewhere")).toBe(false);

    // 5. Artifacts & brain serving with ETag 304 + CSP sandbox header
    const artsJson: any = await (await fetch(`${base}/v1/sessions/${sid}/artifacts`)).json();
    expect(artsJson.artifacts.some((a: any) => a.name === "plan.md")).toBe(true);

    const brainRes = await fetch(`${base}/v1/sessions/${sid}/brain/report.html`);
    expect(brainRes.status).toBe(200);
    expect(brainRes.headers.get("content-security-policy")).toContain("sandbox");
    const etag = brainRes.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const notMod = await fetch(`${base}/v1/sessions/${sid}/brain/report.html`, { headers: { "If-None-Match": etag } });
    expect(notMod.status).toBe(304);

    // 6. Local file & archive endpoints
    const fileJson: any = await (await fetch(`${base}/v1/file?path=${encodeURIComponent(sampleTxt)}`)).json();
    expect(fileJson.text).toContain("line 2");
    const archJson: any = await (await fetch(`${base}/v1/archive?path=${encodeURIComponent(sampleArchive)}`)).json();
    expect(archJson.entries.some((e: any) => e.path === "inside.txt")).toBe(true);
    const memberJson: any = await (
      await fetch(`${base}/v1/archive?path=${encodeURIComponent(sampleArchive)}&member=inside.txt`)
    ).json();
    expect(memberJson.text).toBe("archive content");

    // 7. Live SSE /v1/events
    const since = store.events.seq;
    const readEvents = async (onOpen?: () => void) => {
      const res = await fetch(`${base}/v1/events?since=${since}&boot=${store.events.boot}`, {
        signal: AbortSignal.timeout(3000),
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      onOpen?.();
      let received = "";
      while (!received.includes("after_reset")) {
        const { value, done } = await reader.read();
        expect(done).toBe(false);
        received += Buffer.from(value!).toString("utf8");
      }
      await reader.cancel();
      expect(received).toContain('"type":"custom_ping"');
      return received.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    };
    // The pump can publish its reset after wait() snapshots the first batch
    // but before the HTTP handler resumes. All three events must reach the wire.
    const delivered = await readEvents(() => {
      store.events.emit("custom_ping", { ok: true });
      queueMicrotask(() => store.events.emit("reset", { boot: store.events.boot }));
      setImmediate(() => store.events.emit("after_reset"));
    });
    expect(delivered.map(e => e.type)).toEqual(["custom_ping", "reset", "after_reset"]);
    expect(delivered.map(e => e.seq)).toEqual([since + 1, since + 2, since + 3]);
    expect(await readEvents()).toEqual(delivered);

    // 8. Pending save & restore round-trip
    sess.pending.push({ id: "live99", ord: 2_100_000_099, kind: "user", text: "queued msg", ts: Date.now() / 1000 });
    sess.queue.push(sess.pending[0]);
    sess.sent.set("live99", { text: "queued msg" });
    store.savePending();
    expect(existsSync(join(state, "pending.json"))).toBe(true);
    sess.pending = [];
    sess.queue = [];
    sess.sent.clear();
    store.restorePending();
    expect(sess.pending.some((p) => p.id === "live99")).toBe(true);
    expect(sess.queue.length).toBe(1);
  });

  it("returns gateway account models on unloaded Claude sessions over HTTP and first SSE state", async () => {
    const root = makeTemp();
    const state = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(state, { recursive: true });
    mkdirSync(join(agyDir, "brain"), { recursive: true });

    writeFileSync(
      join(state, "claude-accounts.json"),
      JSON.stringify([
        { id: "claude-code", name: "Claude Code", default: true, account_id: "claude:default" },
        {
          id: "claude-acme",
          name: "Acme Model",
          default: false,
          account_id: "claude:acme",
          gateway: { base_url: "https://gateway.example.test/v1", key_env: "ACME_KEY", model: "acme/model-1" },
        },
      ]),
    );
    writeFileSync(
      join(state, "claude-models.json"),
      JSON.stringify({
        models: [
          { id: "opus@low", name: "Opus 5.5 (Low)" },
          { id: "opus@high", name: "Opus 5.5 (High)" },
          { id: "opus@xhigh", name: "Opus 5.5 (Xhigh)" },
          { id: "sonnet@medium", name: "Sonnet 5.5 (Medium)" },
        ],
        model: "sonnet@medium",
      }),
    );

    const gwSid = "11111111-2222-3333-4444-555555555555";
    const gwDefaultSid = "11111111-2222-3333-4444-666666666666";
    const stdSid = "11111111-2222-3333-4444-777777777777";
    const now = Date.now() / 1000;
    writeFileSync(
      join(state, "claude.json"),
      JSON.stringify({
        [gwSid]: { cwd: root, created: now, account: "claude-acme", model: "opus@xhigh" },
        [gwDefaultSid]: { cwd: root, created: now, account: "claude-acme" },
        [stdSid]: { cwd: root, created: now, account: "claude-code", model: "opus@high" },
      }),
    );

    const store = new Store({ agyDir, stateDir: state, artifactsDir: join(root, "artifacts"), readOnly: true });
    store.booting = false;
    for (const sid of [gwSid, gwDefaultSid, stdSid]) store.catalogSession(sid);

    const pluginStats = new PluginStats({ state, convDirs: [agyDir], claudeDir: null, codexDir: null, enabled: () => ({}) });
    const agentUse = new AgentUse(join(state, "usage.db"), [agyDir], undefined, "", "");
    const router = buildRouter({ store, pluginStats, agentUse, startedAt: now, readOnly: true });

    const server = await listen((req) => router.handle(req), 0, "127.0.0.1");
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((r) => server.close(() => r()));
      pluginStats.stop();
      agentUse.stop();
      store.telemetry.close();
    });

    // Unloaded gateway session returns gateway models (not global claude-models.json)
    const gwRes: any = await (await fetch(`${base}/v1/sessions/${gwSid}?limit=10`)).json();
    expect(gwRes.session.account).toBe("claude-acme");
    expect(gwRes.session.model).toBe("opus@xhigh");
    expect(gwRes.session.models).toEqual([
      { id: "opus@low", name: "Acme Model (Low)" },
      { id: "opus@medium", name: "Acme Model (Medium)" },
      { id: "opus@high", name: "Acme Model (High)" },
      { id: "opus@xhigh", name: "Acme Model (Xhigh)" },
    ]);

    // Gateway session without a saved model defaults to opus@high rather than claude-models.json default
    const gwDefRes: any = await (await fetch(`${base}/v1/sessions/${gwDefaultSid}?limit=10`)).json();
    expect(gwDefRes.session.model).toBe("opus@high");
    expect(gwDefRes.session.models[2]).toEqual({ id: "opus@high", name: "Acme Model (High)" });

    // Standard Claude account still resolves global claude-models.json
    const stdRes: any = await (await fetch(`${base}/v1/sessions/${stdSid}?limit=10`)).json();
    expect(stdRes.session.account).toBe("claude-code");
    expect(stdRes.session.models.some((m: any) => m.name === "Opus 5.5 (High)")).toBe(true);

    // Session list summaries include account so clients resolve gateway models before detail loads
    const listRes: any = await (await fetch(`${base}/v1/sessions?all=1`)).json();
    const byId = Object.fromEntries(listRes.sessions.map((s: any) => [s.id, s]));
    expect(byId[gwSid].account).toBe("claude-acme");
    expect(byId[stdSid].account).toBe("claude-code");

    // First SSE state event includes gateway models (distinct from claudeModels), while standard stays thin
    const since = store.events.seq;
    store.sessions.get(gwSid)!.sendState(false);
    store.sessions.get(stdSid)!.sendState(false);
    const events = store.events.since(since) ?? [];
    const gwEv = events.find((e) => e.type === "state" && e.session === gwSid);
    const stdEv = events.find((e) => e.type === "state" && e.session === stdSid);
    expect((gwEv?.state as { models?: unknown } | undefined)?.models).toEqual([
      { id: "opus@low", name: "Acme Model (Low)" },
      { id: "opus@medium", name: "Acme Model (Medium)" },
      { id: "opus@high", name: "Acme Model (High)" },
      { id: "opus@xhigh", name: "Acme Model (Xhigh)" },
    ]);
    expect((stdEv?.state as { models?: unknown } | undefined)?.models).toBeUndefined();
  });
});

async function notificationApi() {
  const state = makeTemp();
  const store = new Store({ agyDir: state, stateDir: state, readOnly: false });
  const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const start = Date.now() / 1000;
  store.now = () => start;
  store.claude[sid] = { cwd: state, created: start - 10 };
  const s = store.get(sid);
  const pluginStats = new PluginStats({ state, convDirs: [state], claudeDir: null, codexDir: null, enabled: () => ({}) });
  const agentUse = new AgentUse(join(state, "usage.db"), [state], undefined, "", "");
  const router = buildRouter({ store, pluginStats, agentUse, startedAt: start });
  const server = await listen(req => router.handle(req), 0);
  cleanups.push(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    pluginStats.stop();
    agentUse.stop();
    store.telemetry.close();
  });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  store.boardNotify.set(sid, true);
  const n = store.notifications;
  return { store, s, sid, state, start, base, n };
}

it.each([
  ["board", false], ["runner", false], [null, false], ["board", true], ["runner", true],
] as const)("preserves deferred replies across background HTTP sends by %s (hidden=%s)", async (by, hidden) => {
  const { store, s, sid, start, base, n } = await notificationApi();
  const st = n.sessionState(sid, start - 10);
  n.updatePresence("phone", "another", true);
  s.steps.set(1, { kind: 132, status: 3, size: 1, items: [{
    id: "s1", kind: "tool", ts: start, tool: { name: "user_message", status: "done", msg: { bubbles: ["Done"] } },
  }] });
  n.process(false, 1);
  expect(n.process(false, 4)[0]).toEqual([]);
  expect(st.deferred_until).toBe(start + 90);
  s.turn = true; // Queue against a running turn without starting an engine.
  store.now = () => start + 20;
  const visible = hidden ? "follow up " + by : "follow up";
  const text = hidden ? "<agentix-handoff>context</agentix-handoff>" + visible + "<sent-at>now</sent-at>" : visible;
  const response = await fetch(base + "/v1/sessions/" + sid + "/messages", {
    method: "POST", body: JSON.stringify({ text, by, invert: true }),
  });
  expect(response.status).toBe(202);
  expect(st.unread_at > st.read_at).toBe(Boolean(by));
  expect(st.deferred_until).toBe(by ? start + 90 : undefined);
  if (by) {
    const items = boardInput({ id: "s2", kind: "user", text: visible }, sid);
    expect(items[0].kind).toBe("inbox");
    s.steps.set(2, { kind: 14, status: 3, size: 1, items });
    s.steps.set(3, { kind: 132, status: 3, size: 1, items: [{
      id: "s3", kind: "tool", tool: { name: "no_reply_needed", status: "done" },
    }] });
    s.turn = false;
    expect(n.process(false, 25)[0]).toEqual([]);
    expect(st.unread_at).toBeGreaterThan(st.read_at);
    expect(st.deferred_until).toBe(start + 90);
  }
  store.now = () => start + 91;
  n.updatePresence("phone", "another", true);
  expect(n.process(false, 95)[0].map(j => j.body)).toEqual(by ? ["Done"] : []);
});

it.each(["read", "quiet", "answer"])("consumes replies loaded by GET before the notification poll (%s)", async mode => {
  const { store, s, sid, state, start, base, n } = await notificationApi();
  const url = base + "/v1/sessions/" + sid;
  const filePath = join(state, sid + ".jsonl");
  Object.assign(s, { filePath, turn: true });
  const send = { type: "tool_use", id: "call1", name: "mcp__agentix__send_message", input: {
    text: "Visible reply", notify: mode !== "quiet", last_message: false,
  } };
  const result = { type: "tool_result", tool_use_id: send.id, content: "Sent msg_42" };
  writeFileSync(filePath, [
    { type: "assistant", message: { id: "a1", role: "assistant", content: [send] } },
    { type: "user", message: { role: "user", content: [result] } },
  ].map(row => JSON.stringify({ ...row, sessionId: sid, timestamp: new Date(start * 1000).toISOString() })).join("\n") + "\n");
  store.now = () => start + 1;
  const page = await fetch(url);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Visible reply");
  expect(s.dbItems.some(it => it.tool?.msg?.head_id === "msg_42")).toBe(true);
  if (mode === "answer") {
    s.question = { id: "q", questions: [{ key: "name" }] };
    const answer = vi.fn();
    store.requests.set("q", { session: sid, resolve: answer });
    expect((await fetch(url + "/messages", { method: "POST", body: JSON.stringify({ text: "Alice" }) })).status).toBe(202);
    expect(answer).toHaveBeenCalledWith({ answers: { name: "Alice" } });
  } else {
    expect((await fetch(url + "/read", { method: "POST", body: "{}" })).status).toBe(200);
  }
  expect(n.process(false, 1)[0]).toEqual([]);
  expect(n.unreadCount()).toBe(0);
  s.turn = false;
  store.now = () => start + 370;
  expect(n.process(false, 370)[0]).toEqual([]);
  expect(n.process(false, 373)[0]).toEqual([]);
  expect(n.unreadCount()).toBe(0);
});
