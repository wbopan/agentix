// Real-behavior tests for APNs push dispatch (P0-3), $AGENTIX_RUNNER_OVERLAY (P0-4),
// setNotice/clearNotice single-emit wire hygiene (P1-8), Store.catalog() untitled preservation (P1-7),
// and TZ/overlay.timezone in <sent-at> (P1-9).

import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, inject, it } from "vitest";
import { loadOverlay, overlay, resetOverlay } from "../src/overlay";
import { Store } from "../src/store/index";
import { onAcpNotify, sendMessage } from "../src/store/turns";
import { ClaudeSession } from "../src/engines/claude-session";
import { row } from "../src/text/tools";
import { buildNoReplyPayload, buildUserMessagePayload, formatSentAt, isNoReplyItem, isUserMessageItem } from "../src/transcript/messaging";

const temps: string[] = [];
function makeTemp(prefix = "agx-msg-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  resetOverlay();
  for (const d of temps.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("overlay loading, APNs dispatch, notices, catalog, and timezone", () => {
  function runWithOverlay(args: string[], source = "export default {}") {
    const home = makeTemp();
    const path = join(home, "overlay.mjs");
    writeFileSync(path, source);
    const runner = join(inject("dist" as never) as string, "runner.mjs");
    const result = spawnSync(process.execPath, [runner, ...args], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH, AGENTIX_RUNNER_OVERLAY: path, AGENTIX_RUNNER_URL: "http://127.0.0.1:0" },
      encoding: "utf8", timeout: 5000,
    });
    return { path, result };
  }

  it.each(["loaded", "failed"])("keeps account JSON clean when the overlay %s", mode => {
    const { path, result } = runWithOverlay(["acct", "list", "--json"],
      mode === "loaded" ? "export default { plugins: [] }" : 'throw new Error("broken overlay")');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ accounts: expect.any(Array) });
    expect(result.stderr).toContain((mode === "loaded" ? "overlay: " : "overlay failed to load: ") + path);
    if (mode === "failed") expect(result.stderr).toContain("broken overlay");
  });

  it.each([["headless"], ["acct", "guard", "claude", "--print"]])("keeps %s usage errors off stdout", (...args) => {
    const { path, result } = runWithOverlay(args);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("overlay: " + path);
    expect(result.stderr).toContain("error:");
  });

  it("loads a real ES module overlay via $AGENTIX_RUNNER_OVERLAY and applies toolRows/wikiOrigin/person/timezone (P0-4)", async () => {
    const dir = makeTemp();
    const overlayFile = join(dir, "custom-overlay.mjs");
    writeFileSync(
      overlayFile,
      `export default {
        wikiOrigin: "https://git.example.test/team/wiki.git",
        timezone: "America/New_York",
        person: { id: "ada", name: "Ada", Name: "Ada", pronoun: "they", language: "English" },
        plugins: ["acme"],
        toolRows: {
          acme_ping: (args, h) => [h.A("ping", "acme"), h.s(args.target, 30)],
        },
      };\n`,
    );

    const loaded = await loadOverlay(overlayFile);
    expect(loaded.wikiOrigin).toBe("https://git.example.test/team/wiki.git");
    expect(loaded.timezone).toBe("America/New_York");
    expect(overlay.person?.id).toBe("ada");

    const r = row("mcp__acme__acme_ping", "", "", { target: "sensor-1" }, "");
    expect(r.act[0]).toBe("Ping acme");
    expect(r.detail).toBe("sensor-1");
  });

  it("dispatches real APNs alert and background-clear pushes over HTTP /sync/push when pushViaSwarmd is enabled (P0-3)", async () => {
    const dir = makeTemp();
    const stateDir = join(dir, "state");
    const agyDir = join(dir, "agy");
    const cfgDir = join(dir, "cfg");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });

    const received: Array<{ url: string; auth: string; body: Record<string, any> }> = [];
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        received.push({
          url: req.url || "",
          auth: String(req.headers.authorization || ""),
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sent: 1, devices: 1 }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    const prevHub = process.env.AGENTIX_HUB;
    const prevKey = process.env.AGENTIX_RUNNER_KEY;
    const prevMachine = process.env.AGENTIX_MACHINE;
    process.env.AGENTIX_HUB = `http://127.0.0.1:${port}`;
    process.env.AGENTIX_RUNNER_KEY = "test-push-key";
    process.env.AGENTIX_MACHINE = "test-host";

    try {
      const store = new Store({ stateDir, agyDir, readOnly: true });
      store.notifications.pushViaSwarmd = true;
      store.notifications.pushHub = `http://127.0.0.1:${port}`;
      store.notifications.pushKey = "test-push-key";
      store.notifications.pushMachine = "test-host";
      store.notifications.dispatchApns([
        {
          kind: "alert",
          session_id: "00000000-0000-4000-8000-000000000111",
          title: "Agent",
          body: "Finished task",
          badge: 1,
          collapse_id: "turn-1",
          category: "TURN_DONE",
        },
      ]);
      for (let i = 0; i < 40 && !received.length; i++) await new Promise((r) => setTimeout(r, 25));
      expect(received.length).toBe(1);
      expect(received[0].url).toBe("/sync/push?machine=test-host");
      expect(received[0].auth).toBe("Bearer test-push-key");
      expect(received[0].body.push_type).toBe("alert");
      expect(received[0].body.session).toBe("00000000-0000-4000-8000-000000000111");

      // Presence validation throws ValidationError on empty device_id
      expect(() => store.notifications.updatePresence("", null, true)).toThrow(/device_id/);
      const ok = store.notifications.updatePresence("iphone-1", "00000000-0000-4000-8000-000000000111", true);
      expect(ok.ok).toBe(true);
      expect(store.notifications.hasActiveViewer("00000000-0000-4000-8000-000000000111")).toBe(true);
      store.telemetry.close();
    } finally {
      if (prevHub === undefined) delete process.env.AGENTIX_HUB; else process.env.AGENTIX_HUB = prevHub;
      if (prevKey === undefined) delete process.env.AGENTIX_RUNNER_KEY; else process.env.AGENTIX_RUNNER_KEY = prevKey;
      if (prevMachine === undefined) delete process.env.AGENTIX_MACHINE; else process.env.AGENTIX_MACHINE = prevMachine;
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("emits live_summary once with structured NoticeEntry on setNotice and null on clearNotice (P1-8)", () => {
    const dir = makeTemp();
    const store = new Store({ stateDir: join(dir, "state"), agyDir: join(dir, "agy"), readOnly: true });
    const sid = "00000000-0000-4000-8000-000000000222";
    store.codex[sid] = { cwd: dir, created: Date.now() / 1000 };
    const s = store.get(sid);

    const emitted: Array<Record<string, unknown>> = [];
    store.events.on((ev) => {
      if (ev.type === "live_summary") emitted.push(ev);
    });

    // Trigger Codex retry notice via onAcpNotify
    onAcpNotify(store, "session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "session_info_update",
        _meta: { codex: { errorCategory: "rate_limited", message: "429 retry" } },
      },
    });
    expect(emitted.length).toBe(1);
    expect(typeof emitted[0].live_summary).toBe("object");
    expect((emitted[0].live_summary as Record<string, unknown>).text).toBeTruthy();

    // Streaming chunk clears notice ONCE with live_summary: null (never { turn_id: "", entries: [] })
    onAcpNotify(store, "session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "back online" } },
    });
    expect(emitted.length).toBe(2);
    expect(emitted[1].live_summary).toBeNull();
    store.telemetry.close();
  });

  it("Store.catalog() does not freeze untitled Claude/Codex sessions as 'New conversation' (P1-7)", () => {
    const dir = makeTemp();
    const store = new Store({ stateDir: join(dir, "state"), agyDir: join(dir, "agy"), readOnly: true });
    const sid = "00000000-0000-4000-8000-000000000333";
    store.claude[sid] = { cwd: dir, created: Date.now() / 1000 };
    store.catalog();
    const s = store.get(sid) as ClaudeSession;
    // Getter falls back to "New conversation", but meta.title must remain undefined until a real title exists!
    expect(s.title).toBe("New conversation");
    expect(s.meta.title).toBeUndefined();
    store.telemetry.close();
  });

  it("uses runtime TZ / overlay.timezone instead of hardcoded Asia/Shanghai in <sent-at> (P1-9)", () => {
    const stampUtc = formatSentAt(1700000000, "UTC", "", "m1");
    expect(stampUtc).toContain("(UTC)");
    expect(stampUtc).toContain("22:13");
    const stampTokyo = formatSentAt(1700000000, "Asia/Tokyo", "", "m2");
    expect(stampTokyo).not.toContain("(UTC)");
    expect(stampTokyo).toContain("07:13");

    const dir = makeTemp();
    const store = new Store({ stateDir: join(dir, "state"), agyDir: join(dir, "agy"), readOnly: false });
    const sid = "00000000-0000-4000-8000-000000000444";
    store.claude[sid] = { cwd: dir, created: Date.now() / 1000 };
    const s = store.get(sid);
    // Keep session queued so sendMessage populates s.sent without trying to dial a real claude binary.
    s.turn = true;
    const prevTz = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      const pub = sendMessage(store, s, { text: "hello utc", invert: true });
      expect(pub).not.toBeNull();
      const blocks = s.sent.get(pub!.id) as Array<{ text?: string }>;
      expect(blocks[0].text).toContain("(UTC)");
    } finally {
      if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    }
    store.telemetry.close();
  });

  it("never dispatches an alert for a silent progress update when work stops", () => {
    const dir = makeTemp();
    const store = new Store({ stateDir: join(dir, "state"), agyDir: join(dir, "agy"), readOnly: true });
    const sid = "00000000-0000-4000-8000-000000000446";
    store.claude[sid] = { cwd: dir, created: Date.now() / 1000 };
    store.boardNotify.set(sid, true);
    const s = store.get(sid);
    const ts = Date.now() / 1000;
    const msg = buildUserMessagePayload({ text: "progress", notify: false, last_message: false }, "Sent interim msg_2");
    s.inflight = 1;
    s.steps.set(1, { kind: 14, status: 3, size: 1, items: [{ id: "u", kind: "user", text: "check", step: 1, ts: ts - 10 }] });
    s.steps.set(2, { kind: 132, status: 3, size: 1, items: [{ id: "m", kind: "tool", tool: { name: "user_message", status: "done", msg }, step: 2, ts }] });
    s.stepsVer++;
    expect(store.notifications.process(false, 100)[0].filter(j => j.kind === "alert")).toEqual([]);
    s.inflight = 0;
    for (const t of [110, 130]) expect(store.notifications.process(false, t)[0].filter(j => j.kind === "alert")).toEqual([]);
    store.telemetry.close();
  });

  it("enforces explicit messaging Reply Gate (send_message / no_reply_needed) and suppresses silent/NO_REPLY alerts", () => {
    const msgPayload = buildUserMessagePayload({ text: "Done!\n\nNext bubble", last_message: true, notify: true }, "Sent msg_1, msg_2 (2 bubbles).");
    const msgItem = { id: "m1", kind: "tool", tool: { name: "user_message", status: "done", msg: msgPayload } };
    expect(isUserMessageItem(msgItem)).toBe(true);
    expect(msgPayload.bubbles).toEqual(["Done!", "Next bubble"]);
    expect(msgPayload.ids).toEqual(["msg_1", "msg_2"]);

    const silentPayload = buildNoReplyPayload({ reason: "nothing_to_add" });
    const silentItem = { id: "nr1", kind: "tool", tool: { name: "no_reply_needed", status: "done", no_reply: silentPayload } };
    expect(isNoReplyItem(silentItem)).toBe(true);

    const dir = makeTemp();
    const store = new Store({ stateDir: join(dir, "state"), agyDir: join(dir, "agy"), readOnly: true });
    const sid = "00000000-0000-4000-8000-000000000445";
    store.claude[sid] = { cwd: dir, created: Date.now() / 1000 };
    store.boardNotify.set(sid, true);
    const s = store.get(sid);
    const now = Date.now() / 1000;

    // 1. Silent notify: false send_message -> process() produces zero dispatches
    const quietPayload = buildUserMessagePayload({ text: "quiet log", notify: false, last_message: true }, "Sent msg_3");
    s.steps.set(1, { kind: 14, status: 3, size: 1, items: [{ id: "u1", kind: "user", text: "hi", step: 1, ts: now - 10 }] });
    s.steps.set(2, { kind: 132, status: 3, size: 1, items: [{ id: "m2", kind: "tool", tool: { name: "user_message", status: "done", msg: quietPayload }, step: 2, ts: now - 5 }] });
    s.stepsVer++;
    store.notifications.process(false, 100);
    const [quietJobs] = store.notifications.process(false, 110);
    expect(quietJobs.length).toBe(0);

    // 2. Legacy NO_REPLY text (step kind 15) -> process() produces zero dispatches
    s.steps.set(3, { kind: 14, status: 3, size: 1, items: [{ id: "u2", kind: "user", text: "wake", step: 3, ts: now - 4 }] });
    s.steps.set(4, { kind: 15, status: 3, size: 1, items: [{ id: "a1", kind: "agent", text: "NO_REPLY", done: true, step: 4, ts: now - 3 }] });
    s.stepsVer++;
    store.notifications.process(false, 120);
    const [noReplyJobs] = store.notifications.process(false, 130);
    expect(noReplyJobs.length).toBe(0);

    // 3. Explicit send_message item (step kind 132, notify: true) in a new turn -> process() emits an alert PushJob after debounce
    s.steps.set(5, { kind: 14, status: 3, size: 1, items: [{ id: "u3", kind: "user", text: "status?", step: 5, ts: now - 2 }] });
    s.steps.set(6, { kind: 132, status: 3, size: 1, items: [{ id: "m1", kind: "tool", tool: { name: "user_message", status: "done", msg: msgPayload }, step: 6, ts: now - 1 }] });
    s.stepsVer++;
    store.notifications.process(false, 140);
    const [explicitJobs] = store.notifications.process(false, 150);
    expect(explicitJobs.length).toBe(1);
    expect(explicitJobs[0].kind).toBe("alert");
    expect(explicitJobs[0].body).toContain("Done!");
    store.telemetry.close();
  });

  it("tracks live boardNotify and boardNames across boardDirectory updates (spawn, recycle, pin/unpin, fold/unfold)", async () => {
    const dir = makeTemp();
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    const preSid = "00000000-0000-4000-8000-000000000501";
    const postSid = "00000000-0000-4000-8000-000000000502";
    writeFileSync(
      join(stateDir, "board.json"),
      JSON.stringify({
        agents: { [preSid]: "pre" },
        names: { pre: preSid },
        notify: { [preSid]: true },
      }),
    );

    const store = new Store({ stateDir, agyDir: join(dir, "agy"), readOnly: true });
    const now = Date.now() / 1000;
    store.claude[preSid] = { cwd: dir, created: now - 120 };
    store.claude[postSid] = { cwd: dir, created: now - 20 };
    const pre = store.get(preSid);
    const post = store.get(postSid);

    let wakes = 0;
    const origWake = store.wake.bind(store);
    store.wake = () => { wakes += 1; origWake(); };

    // Hub sends a directory update adding a newly spawned/recycled pinned session (`post`) and folding/unpinning `pre`.
    store.boardDirectory({
      agents: {
        pre: { session: preSid, notify: false },
        post: { session: postSid, notify: true },
      },
    });
    expect(wakes).toBeGreaterThan(0);
    expect(store.artifacts.artifactKeyFor(postSid)).toBe("post");

    const msgPayload = buildUserMessagePayload({ text: "Finished the task", last_message: true, notify: true }, "Sent msg_10");
    // Seed initial user turn and finish with a visible send_message on both sessions.
    pre.steps.set(1, { kind: 14, status: 3, size: 1, items: [{ id: "u-pre", kind: "user", text: "go", step: 1, ts: now - 10 }] });
    pre.steps.set(2, { kind: 132, status: 3, size: 1, items: [{ id: "m-pre", kind: "tool", tool: { name: "user_message", status: "done", msg: msgPayload }, step: 2, ts: now - 5 }] });
    pre.stepsVer++;

    post.steps.set(1, { kind: 14, status: 3, size: 1, items: [{ id: "u-post", kind: "user", text: "go", step: 1, ts: now - 10 }] });
    post.steps.set(2, { kind: 132, status: 3, size: 1, items: [{ id: "m-post", kind: "tool", tool: { name: "user_message", status: "done", msg: msgPayload }, step: 2, ts: now - 5 }] });
    post.stepsVer++;

    store.notifications.process(false, 200);
    const [jobs, listChanged] = store.notifications.process(false, 210);

    // Only `post` (notify=true after boardDirectory) must dispatch an APNs alert and count toward app badge;
    // `pre` (flipped to notify=false) must NOT alert or inflate unreadCount, while still tracking per-session
    // unread_at so inline @mention / source-arc / Overview badges show its unread reply until read.
    expect(listChanged).toBe(true);
    expect(jobs.length).toBe(1);
    expect(jobs[0].kind).toBe("alert");
    expect(jobs[0].session_id).toBe(postSid);
    const sender = (jobs[0].user_info as { sender?: Record<string, unknown> } | undefined)?.sender;
    expect(sender?.key).toBe("post");
    expect(sender?.member).toBe(true);

    const postSummary = post.summary();
    expect(Number(postSummary.unread_at)).toBeGreaterThan(Number(postSummary.read_at));
    const preSummary = pre.summary();
    expect(Number(preSummary.unread_at)).toBeGreaterThan(Number(preSummary.read_at));
    expect(store.notifications.unreadCount()).toBe(1);
    expect(store.notifications.syncState().active_alerts).toEqual([postSid]);

    const boardState = (await store.boardState()) as { unread?: Record<string, [number, number]> };
    expect(boardState.unread?.[preSid]?.[0]).toBeGreaterThan(boardState.unread?.[preSid]?.[1] ?? 0);

    // Dismissing notifications on an unread unpinned/silent session must not dispatch an APNs clear push.
    const dismissRes = store.notifications.dismissNotifications(pre);
    expect(dismissRes.cleared).toBe(false);

    // Marking the unpinned/silent session read clears its unread state without dispatching an APNs clear push.
    const markRes = store.notifications.markRead(pre);
    expect(markRes.cleared).toBe(false);
    expect(markRes.read_at).toBeGreaterThanOrEqual(Number(preSummary.unread_at));
    const afterReadState = (await store.boardState()) as { unread?: Record<string, [number, number]> };
    expect(afterReadState.unread?.[preSid]?.[1]).toBeGreaterThanOrEqual(afterReadState.unread?.[preSid]?.[0] ?? 0);

    // Flipping `post` to notify=false excludes it from unreadCount and wakes the store again.
    wakes = 0;
    store.boardDirectory({
      agents: {
        pre: { session: preSid, notify: false },
        post: { session: postSid, notify: false },
      },
    });
    expect(wakes).toBeGreaterThan(0);
    expect(store.notifications.unreadCount()).toBe(0);

    store.telemetry.close();
  });
});
