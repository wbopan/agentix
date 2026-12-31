// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { SessionOverview } from "@agentix/protocol";
import { describe, expect, it, vi } from "vitest";
import { Hub } from "../src/hub";
import * as overview from "../src/hub/overview";
import { person } from "../src/text";

// Seed historical cards via the supported legacy edit path.
function legacyCard(hub: Hub, agent: string, { card, ...args }: Record<string, unknown>) {
  const me = hub.board.agent(agent)!;
  const sent = hub.board.call(me, "send_message", args);
  expect(sent.isError).toBe(false);
  const message_id = sent.text.match(/msg_\d+/)![0];
  expect(hub.board.call(me, "update_message", { message_id, card }).isError).toBe(false);
}

function makeSql() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      const args = bindings as never[];
      const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? statement.all(...args) : (statement.run(...args), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  };
  return { db, sql };
}

function makeHub(liveBoardData?: Record<string, unknown>, extraEnv?: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).WebSocketRequestResponsePair ??= class {
    constructor(public req: string, public res: string) {}
  };
  const { sql } = makeSql();
  const sockets: { ws: Record<string, unknown>; tags: string[] }[] = [];
  const ctx = {
    storage: { sql, async getAlarm() { return null; }, setAlarm() {} },
    setWebSocketAutoResponse() {},
    getWebSocketAutoResponseTimestamp() { return null; },
    acceptWebSocket(ws: Record<string, unknown>, tags: string[]) { sockets.push({ ws, tags }); },
    getWebSockets(tag?: string) { return (tag ? sockets.filter((s) => s.tags.includes(tag)) : sockets).map((s) => s.ws); },
    getTags(ws: Record<string, unknown>) { return sockets.find((s) => s.ws === ws)?.tags ?? []; },
    waitUntil(p: Promise<unknown>) { void p; },
  };
  const env = { HUB_KEY: "hub-secret", APP_KEY: "app-secret", ...extraEnv };
  const hub = new Hub(ctx as never, env as never);

  const ws = {
    readyState: 1,
    sent: [] as string[],
    send(raw: string) {
      this.sent.push(raw);
      const msg = JSON.parse(raw) as { type?: string; id?: number; path?: string };
      if (msg.type === "http" && msg.path === "/v1/board" && msg.id != null) {
        const bytes = new TextEncoder().encode(
          JSON.stringify(liveBoardData ?? { asking: [], working: [], poses: {}, subagents: {} }),
        );
        queueMicrotask(() => {
          void hub.webSocketMessage(this as never, JSON.stringify({
            type: "http_head", id: msg.id, status: 200, headers: { "Content-Type": "application/json" },
          }));
          void hub.webSocketMessage(this as never, JSON.stringify({
            type: "http_body", id: msg.id, data: Buffer.from(bytes).toString("base64"),
          }));
          void hub.webSocketMessage(this as never, JSON.stringify({
            type: "http_end", id: msg.id,
          }));
        });
      }
    },
    deserializeAttachment() { return { ready: true, default: true }; },
    serializeAttachment() {},
  };
  ctx.acceptWebSocket(ws, ["cloud"]);
  hub.board.receive("cloud", {
    type: "hello",
    home: "~",
    engines: { antigravity: { models: ["gemini-pro"], default: "gemini-pro" } },
    busy: [],
    default: true,
  });
  return { hub, sql };
}

function seedAgent(
  hub: Hub,
  opts: {
    name: string;
    displayName: string;
    sessionId: string;
    channel?: string;
    spawnedBy?: string | null;
    pin?: string;
    working?: number;
    repo?: string;
    briefTitle?: string;
  },
) {
  const place = { machine: "cloud", path: "~/workspace" };
  const model = { engine: "antigravity", model: "gemini-pro" };
  hub.board.create(opts.name, place, model, opts.channel ?? opts.name, opts.repo ?? "");
  hub.board.sql.exec(
    "UPDATE agents SET display_name = ?, brief_title = ?, session_id = ?, spawned_by = ?, pin = ?, working = ? WHERE name = ?",
    opts.displayName,
    opts.briefTitle ?? "",
    opts.sessionId,
    opts.spawnedBy ?? null,
    opts.pin ?? "none",
    opts.working ?? 0,
    opts.name,
  );
}

describe("GET /v1/sessions/:id/overview", () => {
  it("scopes coordinator tracks strictly to owned agents and derives real statuses without fake completed", async () => {
    const { hub } = makeHub({
      asking: ["sess-ask"],
      working: ["sess-work"],
      poses: { "sess-work": "working" },
      subagents: {},
    });

    seedAgent(hub, { name: "proj-a", displayName: "Project A", sessionId: "sess-a", pin: "toplevel" });
    seedAgent(hub, { name: "proj-b", displayName: "Unrelated Project B", sessionId: "sess-b", pin: "toplevel" });
    seedAgent(hub, { name: "track-ask", displayName: "Layout Track", sessionId: "sess-ask", spawnedBy: "proj-a", briefTitle: "Checking padding" });
    seedAgent(hub, { name: "track-card", displayName: "Card Track", sessionId: "sess-card", spawnedBy: "proj-a" });
    seedAgent(hub, { name: "track-work", displayName: "Build Track", sessionId: "sess-work", pin: "proj-a", working: 1, briefTitle: "Compiling Swift" });
    seedAgent(hub, { name: "track-ready", displayName: "Report Track", sessionId: "sess-ready", spawnedBy: "proj-a", briefTitle: "Report done" });
    seedAgent(hub, { name: "track-watch", displayName: "Nightly Watch", sessionId: "sess-watch", spawnedBy: "proj-a" });

    // Even if proj-a once posted to proj-b, proj-b must NOT leak into proj-a's owned tracks.
    hub.board.post("proj-a", "proj-a", "FYI", "hello @proj-b", ["proj-b"]);

    // track-card sends an interactive card with buttons + attached mockup screenshot & PR link.
    legacyCard(hub, "track-card", {
      text: "Three options ready for review",
      last_message: true,
      card: {
        blocks: [
          { type: "section", text: "Pick a direction" },
          { type: "actions", elements: [{ type: "button", id: "opt_a", label: "Option A", style: "primary" }] },
        ],
      },
      attached_outputs: [
        { kind: "file", ref: "/home/ada/artifacts/track-card/mockup.png", title: "Mockup A" },
        { kind: "link", ref: "https://docs.example.com/design/spec", title: "Design Spec" },
      ],
    });

    // track-ready has a fresh (<24h) unread mirrored reply.
    const nowSec = Math.round(Date.now() / 1000);
    hub.mirror.push({
      machine: "cloud",
      id: "sess-ready",
      first: true,
      stamp: "s1",
      summary: { id: "sess-ready", title: "Report Track", unread_at: nowSec - 60, read_at: nowSec - 600, updated: nowSec - 60, working: false },
      detail: { id: "sess-ready", title: "Report Track", working: false },
      items: [],
    });

    // Scheduled wakes: one for track-watch (owned) and one for proj-b (unrelated).
    const futureMs = Date.now() + 3600_000;
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "track-watch", "track-watch", "Check queue", "check", JSON.stringify(["track-watch"]), futureMs,
    );
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "proj-b", "proj-b", "Unrelated check", "check", JSON.stringify(["proj-b"]), futureMs,
    );

    const data = await overview.sessionOverview(hub, "sess-a");
    const parsed = SessionOverview.parse(data);

    expect(parsed.is_coordinator).toBe(true);
    const names = parsed.tracks.map((t) => t.name);
    expect(names).not.toContain("proj-b");
    expect(names).toEqual(expect.arrayContaining(["track-ask", "track-card", "track-work", "track-ready", "track-watch"]));

    const byName = new Map(parsed.tracks.map((t) => [t.name, t]));
    expect(byName.get("track-ask")?.status).toBe("needs_input");
    expect(byName.get("track-ask")?.status_reason).toBe("question");
    expect(byName.get("track-card")?.status).toBe("needs_input");
    expect(byName.get("track-card")?.status_reason).toBe("card");
    expect(byName.get("track-card")?.artifacts.map((a) => a.name)).toContain("Mockup A");
    expect(byName.get("track-work")?.status).toBe("working");
    expect(byName.get("track-ready")?.status).toBe("ready");
    expect(byName.get("track-ready")?.unread).toBe(true);
    expect(byName.get("track-watch")?.status).toBe("idle");
    expect(byName.get("track-watch")?.next_wake).toBeGreaterThan(0);

    // Deliverables and references aggregated from tracks.
    expect(parsed.deliverables.some((d) => d.name === "Mockup A" && d.kind === "image")).toBe(true);
    expect(parsed.references.some((r) => r.name === "Design Spec" && r.kind === "link")).toBe(true);

    // Scheduled wakes scoped only to proj-a + owned tracks.
    expect(parsed.scheduled.map((s) => s.agent)).toEqual(["track-watch"]);

    const statuses = await overview.agentStatuses(hub, hub.board.agent("proj-a")!);
    for (const t of parsed.tracks) expect(statuses.get(t.name)).toBe(t.status);
    for (const name of ["track-card", "track-ask", "track-ready"]) hub.board.archive(hub.board.agent(name)!);
    const after = await overview.sessionOverview(hub, "sess-a");
    for (const name of ["track-card", "track-ask", "track-ready"]) {
      expect(after.tracks.find(t => t.name === name)).toMatchObject({ status: "archived", unread: false });
      hub.board.reopen(hub.board.agent(name)!);
    }

    // Once user replies to track-card, pending card clears needs_input.
    hub.board.recordChat(person.id, "track-card", "Go with Option A", ["track-card"]);
    const afterReply = await overview.sessionOverview(hub, "sess-a");
    const cardTrackAfter = afterReply.tracks.find((t) => t.name === "track-card");
    expect(cardTrackAfter?.status).not.toBe("needs_input");
  });

  it("returns worker workspace context, touched files, deliverables, and parent coordinator", async () => {
    const { hub } = makeHub();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });
    seedAgent(hub, {
      name: "ui-worker",
      displayName: "UI Worker",
      sessionId: "sess-ui",
      spawnedBy: "lead",
      repo: "agentix",
    });

    hub.mirror.push({
      machine: "cloud",
      id: "sess-ui",
      first: true,
      stamp: "s1",
      summary: { id: "sess-ui", title: "UI Worker", updated: 3000, working: false },
      detail: { id: "sess-ui", title: "UI Worker", working: false },
      items: [
        {
          id: "t1",
          ord: 1,
          ts: 2500,
          kind: "tool",
          tool: { name: "edit_file", path: "/home/ada/worktrees/ui-worker/agentix/app/Swarm/PaneOverviewView.swift", status: "done" },
        },
        {
          id: "t2",
          ord: 2,
          ts: 2600,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: { name: "Prototype", relPath: "index.html", kind: "html", userFacing: true, requestFeedback: true },
          },
        },
      ],
    });

    const res = await hub.fetch(new Request("https://hub.test/v1/sessions/sess-ui/overview", {
      headers: { Authorization: "Bearer app-secret" },
    }));
    expect(res.status).toBe(200);
    const parsed = SessionOverview.parse(await res.json());

    expect(parsed.is_coordinator).toBe(false);
    expect(parsed.workspace.repo).toBe("agentix");
    expect(parsed.workspace.branch).toBe("ui-worker");
    expect(parsed.workspace.files.map((f) => f.name)).toContain("PaneOverviewView.swift");
    expect(parsed.deliverables.some((d) => d.rel_path === "index.html" && d.needs_review === true)).toBe(true);
    expect(parsed.connected.map((c) => c.name)).toEqual(["lead"]);
    expect(parsed.connected[0].relation).toBe("parent");
  });

  it("keeps artifact_approvals strictly read-only, selects newest mirrored write, separates same path across machines, and handles multi-recipient schedules", async () => {
    const { hub, sql } = makeHub();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    // Seed 8 owned tracks so track-7 (8th) exercises the non-R2 mirrored fallback path.
    for (let i = 0; i < 8; i += 1) {
      const name = `worker-${i}`;
      const machine = i === 0 ? "machine-a" : i === 1 ? "machine-b" : "cloud";
      const place = { machine, path: "~/workspace" };
      const model = { engine: "antigravity", model: "gemini-pro" };
      hub.board.create(name, place, model, name, "");
      hub.board.sql.exec(
        "UPDATE agents SET display_name = ?, session_id = ?, spawned_by = ?, created = ? WHERE name = ?",
        `Worker ${i}`,
        `sess-w${i}`,
        "lead",
        10_000 - i * 100, // worker-7 is oldest, so it ranks 8th (> top 6)
        name,
      );
    }

    // Track 7 has two mirrored writes to result.md and an approved mtime row (all fresh within 24h).
    const nowSec = Math.round(Date.now() / 1000);
    const tsV1 = nowSec - 400;
    const tsV2 = nowSec - 300;
    const tsApproved = nowSec - 200;
    const tsV3 = nowSec - 60;
    hub.mirror.push({
      machine: "cloud",
      id: "sess-w7",
      first: true,
      stamp: "s1",
      summary: { id: "sess-w7", title: "Worker 7", updated: tsV2, working: false },
      detail: { id: "sess-w7", title: "Worker 7", working: false },
      items: [
        {
          id: "w1",
          ord: 1,
          ts: tsV1,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: { name: "Result v1", relPath: "result.md", kind: "markdown", userFacing: true, requestFeedback: true },
          },
        },
        {
          id: "w2",
          ord: 2,
          ts: tsV2,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: { name: "Result v2", relPath: "result.md", kind: "markdown", userFacing: true, requestFeedback: true },
          },
        },
      ],
    });
    hub.artifacts.approve("sess-w7", "result.md", tsApproved, tsV2);

    // Two tracks on different machines attach the exact same path `/tmp/a.png`.
    hub.board.call(hub.board.agent("worker-0")!, "send_message", {
      text: "Image from machine A",
      last_message: true,
      attached_outputs: [{ kind: "file", ref: "/tmp/a.png", title: "a.png (A)" }],
    });
    hub.board.call(hub.board.agent("worker-1")!, "send_message", {
      text: "Image from machine B",
      last_message: true,
      attached_outputs: [{ kind: "file", ref: "/tmp/a.png", title: "a.png (B)" }],
    });

    // One scheduled `later` post addressed to both worker-0 and worker-1.
    const futureMs = Date.now() + 3600_000;
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "lead", "lead", "Sync both", "check", JSON.stringify(["worker-0", "worker-1", "worker-0"]), futureMs,
    );

    const beforeApprovals = sql.exec("SELECT session, rel_path, approved_at, mtime FROM artifact_approvals").toArray();
    expect(beforeApprovals).toHaveLength(1);

    const res = await hub.fetch(new Request("https://hub.test/v1/sessions/sess-lead/overview", {
      headers: { Authorization: "Bearer app-secret" },
    }));
    expect(res.status).toBe(200);
    const parsed = SessionOverview.parse(await res.json());

    // 1) GET /overview must NEVER delete or mutate artifact_approvals, and must pick latest version (v2, ts 200) as approved.
    const afterApprovals = sql.exec("SELECT session, rel_path, approved_at, mtime FROM artifact_approvals").toArray();
    expect(afterApprovals).toEqual(beforeApprovals);

    const w7 = parsed.tracks.find((t) => t.name === "worker-7");
    expect(w7?.status).toBe("idle");
    expect(w7?.status_reason).toBeNull();
    expect(w7?.artifacts).toHaveLength(1);
    expect(w7?.artifacts[0].name).toBe("Result v2");
    expect(w7?.artifacts[0].mtime).toBe(tsV2);
    expect(w7?.artifacts[0].needs_review).toBe(false);

    // 2) Same path `/tmp/a.png` on machine-a and machine-b must both survive dedup with distinct ids.
    const tmpImages = parsed.deliverables.filter((d) => d.path === "/tmp/a.png");
    expect(tmpImages).toHaveLength(2);
    expect(new Set(tmpImages.map((d) => d.machine))).toEqual(new Set(["machine-a", "machine-b"]));
    expect(new Set(tmpImages.map((d) => d.id)).size).toBe(2);

    // 3) Multi-recipient scheduled post emits one row per unique recipient (no duplicate for repeated worker-0).
    expect(parsed.scheduled.map((s) => s.agent)).toEqual(["worker-0", "worker-1"]);

    // 4) Writing a newer revision (tsV3 > tsApproved) re-flags needs_review/needs_input while STILL keeping artifact_approvals untouched.
    hub.mirror.push({
      machine: "cloud",
      id: "sess-w7",
      first: true,
      stamp: "s2",
      summary: { id: "sess-w7", title: "Worker 7", updated: tsV3, working: false },
      detail: { id: "sess-w7", title: "Worker 7", working: false },
      items: [
        {
          id: "w1",
          ord: 1,
          ts: tsV1,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: { name: "Result v1", relPath: "result.md", kind: "markdown", userFacing: true, requestFeedback: true },
          },
        },
        {
          id: "w2",
          ord: 2,
          ts: tsV2,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: { name: "Result v2", relPath: "result.md", kind: "markdown", userFacing: true, requestFeedback: true },
          },
        },
        {
          id: "w3",
          ord: 3,
          ts: tsV3,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: { name: "Result v3", relPath: "result.md", kind: "markdown", userFacing: true, requestFeedback: true },
          },
        },
      ],
    });
    const resAfterRewrite = await hub.fetch(new Request("https://hub.test/v1/sessions/sess-lead/overview", {
      headers: { Authorization: "Bearer app-secret" },
    }));
    expect(resAfterRewrite.status).toBe(200);
    const parsedAfterRewrite = SessionOverview.parse(await resAfterRewrite.json());
    const afterRewriteApprovals = sql.exec("SELECT session, rel_path, approved_at, mtime FROM artifact_approvals").toArray();
    expect(afterRewriteApprovals).toEqual(beforeApprovals);
    const w7After = parsedAfterRewrite.tracks.find((t) => t.name === "worker-7");
    expect(w7After?.status).toBe("needs_input");
    expect(w7After?.status_reason).toBe("approval");
    expect(w7After?.artifacts[0].name).toBe("Result v3");
    expect(w7After?.artifacts[0].mtime).toBe(tsV3);
    expect(w7After?.artifacts[0].needs_review).toBe(true);
  });

  it("isolates pending action cards per agent in shared channels, preserves earlier unanswered cards, and normalizes last_work vs created units", async () => {
    const { hub } = makeHub();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });
    seedAgent(hub, { name: "a2", displayName: "Agent Two", sessionId: "sess-a2", channel: "shared", spawnedBy: "lead" });
    seedAgent(hub, { name: "a3", displayName: "Agent Three", sessionId: "sess-a3", channel: "shared", spawnedBy: "lead" });

    // Make a2 older in created (ms) than a3, but give a2 a newer assistant step (last_work in seconds).
    const baseMs = 1_700_000_000_000;
    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", baseMs, "a2");
    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", baseMs + 10_000, "a3");
    hub.board.sql.exec(
      "INSERT INTO steps (agent, step, role, tool, text, ts) VALUES (?, ?, ?, ?, ?, ?)",
      "a2", 1, "assistant", null, "working", baseMs + 60_000,
    );

    // a2 sends an interactive action card, then follows up with a plain text note.
    legacyCard(hub, "a2", {
      text: "Approve deploy?",
      last_message: false,
      card: {
        blocks: [
          { type: "section", text: "Deploy now?" },
          { type: "actions", elements: [{ type: "button", id: "go", label: "Deploy", style: "primary" }] },
        ],
      },
    });
    hub.board.call(hub.board.agent("a2")!, "send_message", {
      text: "Standing by for your click.",
      last_message: true,
    });

    // User replies ONLY to a3 in the shared channel; a2's card must stay needs_input.
    hub.board.recordChat(person.id, "shared", "Hey a3, check logs", ["a3"]);
    const afterA3Reply = await overview.sessionOverview(hub, "sess-lead");
    const a2Before = afterA3Reply.tracks.find((t) => t.name === "a2");
    expect(a2Before?.status).toBe("needs_input");
    expect(a2Before?.status_reason).toBe("card");

    // Once user replies specifically to a2, a2's card clears.
    hub.board.recordChat(person.id, "shared", "Pressed Deploy", ["a2"]);
    const afterA2Reply = await overview.sessionOverview(hub, "sess-lead");
    const a2After = afterA2Reply.tracks.find((t) => t.name === "a2");
    expect(a2After?.status).not.toBe("needs_input");
    // Verify a2 (with newer last_work in seconds) sorts ahead of a3 (no last_work, newer created in ms).
    expect(afterA2Reply.tracks.map((t) => t.name)).toEqual(["a2", "a3"]);
  });

  it("preserves pending-card tracks and scheduled agent_session across 80 owned tracks under the 60-track cap", async () => {
    const { hub } = makeHub();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    for (let i = 0; i < 80; i += 1) {
      const name = `a${i}`;
      seedAgent(hub, { name, displayName: `Agent ${i}`, sessionId: `sess-a${i}`, spawnedBy: "lead" });
      // Make a0, a1, a2 the OLDEST tracks (ranks 78–80 by created time).
      hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", 1_700_000_000_000 + i * 1000, name);
    }

    // Oldest track a2 has an unanswered button card.
    legacyCard(hub, "a2", {
      text: "Need decision on a2",
      last_message: true,
      card: {
        blocks: [
          { type: "section", text: "Confirm?" },
          { type: "actions", elements: [{ type: "button", id: "ok", label: "OK", style: "primary" }] },
        ],
      },
    });

    // All 60 newer tracks (a20..a79) had button cards that were ALREADY answered by the user;
    // answered historical cards must NOT crowd out a2's genuinely unanswered card.
    for (let i = 20; i < 80; i += 1) {
      const name = `a${i}`;
      legacyCard(hub, name, {
        text: `Old card on ${name}`,
        last_message: true,
        card: {
          blocks: [
            { type: "section", text: "Done?" },
            { type: "actions", elements: [{ type: "button", id: "go", label: "Go", style: "primary" }] },
          ],
        },
      });
      hub.board.recordChat(person.id, name, "Answered", [name]);
    }

    // Oldest tracks a0 and a1 (outside the 60 idle tracks) have scheduled wakes.
    const futureMs = Date.now() + 3600_000;
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "lead", "lead", "Check oldest", "check", JSON.stringify(["a0", "a1"]), futureMs,
    );

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(parsed.tracks).toHaveLength(60);
    const a2 = parsed.tracks.find((t) => t.name === "a2");
    expect(a2?.status).toBe("needs_input");
    expect(a2?.status_reason).toBe("card");
    expect(parsed.scheduled.map((s) => [s.agent, s.agent_session])).toEqual([
      ["a0", "sess-a0"],
      ["a1", "sess-a1"],
    ]);

    // Sending 15 follow-up plain notes after the unanswered card must NOT dismiss a2's needs_input status.
    for (let n = 0; n < 15; n += 1) {
      hub.board.call(hub.board.agent("a2")!, "send_message", {
        text: `Follow-up note ${n}`,
        last_message: true,
      });
    }
    const afterNotes = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const a2AfterNotes = afterNotes.tracks.find((t) => t.name === "a2");
    expect(a2AfterNotes?.status).toBe("needs_input");
    expect(a2AfterNotes?.status_reason).toBe("card");
    expect(a2AfterNotes?.summary).toBe("Follow-up note 14");

    // Once the user replies mentioning a2 after the card, a2 is no longer needs_input
    // (and as one of the oldest idle tracks, it drops behind the 60 newer tracks).
    hub.board.recordChat(person.id, "a2", "Approved", ["a2"]);
    const afterReply = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(afterReply.tracks.find((t) => t.name === "a2")).toBeUndefined();
    expect(afterReply.tracks.some((t) => t.status === "needs_input")).toBe(false);
  });

  it("keeps unanswered action cards active even after >12 follow-up plain notes on small boards", async () => {
    const { hub } = makeHub();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead" });
    seedAgent(hub, { name: "worker", displayName: "Worker", sessionId: "sess-w", spawnedBy: "lead" });

    legacyCard(hub, "worker", {
      text: "Approve deploy?",
      last_message: true,
      card: {
        blocks: [
          { type: "section", text: "Deploy now?" },
          { type: "actions", elements: [{ type: "button", id: "go", label: "Deploy", style: "primary" }] },
        ],
      },
    });
    for (let n = 0; n < 15; n += 1) {
      hub.board.call(hub.board.agent("worker")!, "send_message", {
        text: `Extra note ${n}`,
        last_message: true,
      });
    }

    const beforeReply = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const w1 = beforeReply.tracks.find((t) => t.name === "worker");
    expect(w1?.status).toBe("needs_input");
    expect(w1?.status_reason).toBe("card");
    expect(w1?.summary).toBe("Extra note 14");

    hub.board.recordChat(person.id, "worker", "Go ahead", ["worker"]);
    const afterReply = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const w2 = afterReply.tracks.find((t) => t.name === "worker");
    expect(w2?.status).toBe("idle");
    expect(w2?.status_reason).toBeNull();
  });

  it("expires >24h unread/card/approval signals, sorts fresh unread chronologically with recent idle, and never expires live ask_question", async () => {
    const { hub } = makeHub({
      asking: ["sess-live-ask"],
      working: [],
      poses: {},
      subagents: {},
    });
    const nowMs = Date.now();
    const nowSec = Math.round(nowMs / 1000);
    const sixDaysAgoSec = nowSec - 6 * 86_400;
    const sixDaysAgoMs = sixDaysAgoSec * 1000;
    const stale26hSec = nowSec - 26 * 3600;
    const stale26hMs = stale26hSec * 1000;

    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });
    seedAgent(hub, { name: "live-ask", displayName: "Live Ask", sessionId: "sess-live-ask", spawnedBy: "lead" });
    seedAgent(hub, { name: "stale-unread", displayName: "Stale Unread", sessionId: "sess-stale-unread", spawnedBy: "lead" });
    seedAgent(hub, { name: "stale-card", displayName: "Stale Card", sessionId: "sess-stale-card", spawnedBy: "lead" });
    seedAgent(hub, { name: "stale-approval", displayName: "Stale Approval", sessionId: "sess-stale-approval", spawnedBy: "lead" });
    seedAgent(hub, { name: "fresh-unread", displayName: "Fresh Unread", sessionId: "sess-fresh-unread", spawnedBy: "lead" });
    seedAgent(hub, { name: "recent-idle", displayName: "Recent Idle", sessionId: "sess-recent-idle", spawnedBy: "lead" });

    // Backdate created timestamps so recency comes strictly from each track's real event.
    for (const n of ["live-ask", "stale-unread", "stale-card", "stale-approval", "fresh-unread", "recent-idle"]) {
      hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", sixDaysAgoMs, n);
    }

    // 1) Stale 6-day unread must expire to idle (unread=false).
    hub.mirror.push({
      machine: "cloud",
      id: "sess-stale-unread",
      first: true,
      stamp: "s1",
      summary: { id: "sess-stale-unread", title: "Stale Unread", unread_at: sixDaysAgoSec, read_at: sixDaysAgoSec - 100, updated: sixDaysAgoSec, working: false },
      detail: { id: "sess-stale-unread", title: "Stale Unread", working: false },
      items: [],
    });

    // 2) Stale 26h unanswered action card must expire out of needs_input.
    legacyCard(hub, "stale-card", {
      text: "Old decision",
      last_message: true,
      card: { blocks: [{ type: "actions", elements: [{ type: "button", id: "ok", label: "OK" }] }] },
    });
    hub.board.sql.exec("UPDATE user_messages SET created_at = ? WHERE agent = ?", stale26hMs, "stale-card");

    // 3) Stale 26h pending approval artifact must expire out of needs_input.
    hub.mirror.push({
      machine: "cloud",
      id: "sess-stale-approval",
      first: true,
      stamp: "s1",
      summary: { id: "sess-stale-approval", title: "Stale Approval", updated: stale26hSec, working: false },
      detail: { id: "sess-stale-approval", title: "Stale Approval", working: false },
      items: [
        {
          id: "old-art",
          ord: 1,
          ts: stale26hSec,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: { name: "Old Draft", relPath: "draft.md", kind: "markdown", userFacing: true, requestFeedback: true },
          },
        },
      ],
    });

    // 4) Fresh 10h unread stays `ready`, while a 10m-ago idle track sorts ABOVE it chronologically.
    hub.mirror.push({
      machine: "cloud",
      id: "sess-fresh-unread",
      first: true,
      stamp: "s1",
      summary: { id: "sess-fresh-unread", title: "Fresh Unread", unread_at: nowSec - 10 * 3600, read_at: nowSec - 12 * 3600, updated: nowSec - 10 * 3600, working: false },
      detail: { id: "sess-fresh-unread", title: "Fresh Unread", working: false },
      items: [],
    });
    hub.mirror.push({
      machine: "cloud",
      id: "sess-recent-idle",
      first: true,
      stamp: "s1",
      summary: { id: "sess-recent-idle", title: "Recent Idle", updated: nowSec - 600, working: false },
      detail: { id: "sess-recent-idle", title: "Recent Idle", working: false },
      items: [],
    });

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const byName = new Map(parsed.tracks.map((t) => [t.name, t]));

    expect(byName.get("live-ask")?.status).toBe("needs_input");
    expect(byName.get("live-ask")?.status_reason).toBe("question");
    expect(byName.get("stale-unread")?.status).toBe("idle");
    expect(byName.get("stale-unread")?.unread).toBe(false);
    expect(byName.get("stale-card")?.status).toBe("idle");
    expect(byName.get("stale-approval")?.status).toBe("idle");
    expect(byName.get("fresh-unread")?.status).toBe("ready");
    expect(byName.get("fresh-unread")?.unread).toBe(true);

    // Ordering: Needs Attention (fresh-unread, live-ask — both same created, name asc) -> Done (recent-idle)
    // -> Earlier sorted by last_ts desc (26h stale-approval/stale-card ahead of 6d stale-unread).
    const order = parsed.tracks.map((t) => t.name);
    expect(order.slice(0, 2).sort()).toEqual(["fresh-unread", "live-ask"]);
    expect(order.indexOf("fresh-unread")).toBeLessThan(order.indexOf("recent-idle"));
    expect(order.indexOf("recent-idle")).toBeLessThan(order.indexOf("stale-approval"));
    expect(order.indexOf("stale-card")).toBeLessThan(order.indexOf("stale-unread"));
  });

  it("filters dev-pipeline PR/CI/commit and machine API URLs from references without false-positiving human docs, preserves Markdown titles and balanced parens, and trims CJK/Markdown punctuation", async () => {
    const { hub } = makeHub();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });
    seedAgent(hub, { name: "worker", displayName: "Worker", sessionId: "sess-w", spawnedBy: "lead" });

    hub.board.call(hub.board.agent("worker")!, "send_message", {
      text: [
        "Merged https://github.com/org/repo/pull/103#discussion_r1），checks passed",
        "CI log: https://github.com/org/repo/actions/runs/999/job/123 and https://github.com/org/repo/runs/555 and https://github.com/org/repo/pulls",
        "Commit: https://github.com/org/repo/commit/abc1234 and https://github.com/org/repo/compare/main...feat",
        "File: https://github.com/org/repo/blob/main/README.md and https://github.com/org/repo/tree/main/src",
        "API endpoints: https://api.example.test/v1/chat/completions and https://svc.example.test/health and https://svc.example.test/metrics and https://svc.example.test/internal/healthz and https://svc.example.test/api/v1/items",
        "Human docs: [Q4 Review Doc](https://docs.example.test/doc/12345678），also **https://docs.example.test/guide** and https://docs.example.test/page/99887766——updated…",
        "Balanced parens: [Python](https://en.wikipedia.org/wiki/Python_(programming_language))",
        "Non-API human pages: https://www.nytimes.com/section/health https://developer.apple.com/health/ https://web.dev/articles/metrics https://docs.datadoghq.com/metrics/overview https://svc.example.test/api/status-page https://pydantic.dev/v2/concepts/models/",
        "Repo & issue: https://github.com/org/repo and https://github.com/org/repo/issues/12",
      ].join("\n"),
      last_message: true,
      attached_outputs: [
        { kind: "link", ref: "https://github.com/org/repo/pull/104", title: "PR #104" },
        { kind: "link", ref: "https://api.example.test/v1", title: "v1" },
        { kind: "link", ref: "https://blog.example.test/post/design", title: "Design Notes" },
        { kind: "link", ref: "https://docs.example.test/doc/12345678", title: "link" },
      ],
    });

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const urls = parsed.references.map((r) => r.url);

    // Filtered out: GitHub pipeline URLs + machine API / probe endpoints.
    expect(urls.some((u) => u?.includes("/pull/"))).toBe(false);
    expect(urls.some((u) => u?.includes("/pulls"))).toBe(false);
    expect(urls.some((u) => u?.includes("/actions/"))).toBe(false);
    expect(urls.some((u) => u?.includes("/runs/"))).toBe(false);
    expect(urls.some((u) => u?.includes("/commit/"))).toBe(false);
    expect(urls.some((u) => u?.includes("/compare/"))).toBe(false);
    expect(urls.some((u) => u?.includes("/blob/"))).toBe(false);
    expect(urls.some((u) => u?.includes("/tree/"))).toBe(false);
    expect(urls.some((u) => u === "https://api.example.test/v1")).toBe(false);
    expect(urls.some((u) => u?.includes("/v1/chat/completions"))).toBe(false);
    expect(urls.some((u) => u === "https://svc.example.test/health")).toBe(false);
    expect(urls.some((u) => u === "https://svc.example.test/metrics")).toBe(false);
    expect(urls.some((u) => u?.includes("/healthz"))).toBe(false);
    expect(urls.some((u) => u?.includes("/api/v1/"))).toBe(false);

    // Kept: human docs, balanced-paren Wikipedia link, non-API health/metrics/v2 docs, repo homepage, issue.
    const byUrl = new Map(parsed.references.map((r) => [r.url, r]));
    expect(byUrl.get("https://docs.example.test/doc/12345678")?.name).toBe("Q4 Review Doc");
    expect(byUrl.get("https://docs.example.test/guide")?.name).toBe("guide");
    expect(byUrl.get("https://docs.example.test/page/99887766")?.name).toBe("99887766");
    expect(byUrl.get("https://en.wikipedia.org/wiki/Python_(programming_language)")?.name).toBe("Python");
    expect(byUrl.has("https://www.nytimes.com/section/health")).toBe(true);
    expect(byUrl.has("https://developer.apple.com/health/")).toBe(true);
    expect(byUrl.has("https://web.dev/articles/metrics")).toBe(true);
    expect(byUrl.has("https://docs.datadoghq.com/metrics/overview")).toBe(true);
    expect(byUrl.has("https://svc.example.test/api/status-page")).toBe(true);
    expect(byUrl.has("https://pydantic.dev/v2/concepts/models/")).toBe(true);
    expect(byUrl.get("https://github.com/org/repo")?.name).toBe("repo");
    expect(byUrl.get("https://github.com/org/repo/issues/12")?.name).toBe("Issue #12");
    expect(byUrl.get("https://blog.example.test/post/design")?.name).toBe("Design Notes");
  });

  it("drops >24h stale cards and unread during >60 owned-track pre-ranking so expired tracks do not crowd out newer work", async () => {
    const { hub } = makeHub();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    const nowMs = Date.now();
    const staleMs = nowMs - 48 * 3600 * 1000;
    const staleSec = Math.round(staleMs / 1000);

    for (let i = 0; i < 65; i += 1) {
      const name = `t${i}`;
      seedAgent(hub, { name, displayName: `Track ${i}`, sessionId: `sess-t${i}`, spawnedBy: "lead" });
      // t0..t4 are 48h old; t5..t64 (60 tracks) are fresh within the last hour.
      const tsMs = i < 5 ? staleMs + i * 1000 : nowMs - (65 - i) * 10_000;
      hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", tsMs, name);
    }

    // Give oldest t0 a 48h-old unanswered card and t1 a 48h-old unread mirror summary.
    legacyCard(hub, "t0", {
      text: "Old expired card",
      last_message: true,
      card: { blocks: [{ type: "actions", elements: [{ type: "button", id: "ok", label: "OK" }] }] },
    });
    hub.board.sql.exec("UPDATE user_messages SET created_at = ? WHERE agent = ?", staleMs, "t0");

    hub.mirror.push({
      machine: "cloud",
      id: "sess-t1",
      first: true,
      stamp: "s1",
      summary: { id: "sess-t1", title: "Track 1", unread_at: staleSec, read_at: staleSec - 60, updated: staleSec, working: false },
      detail: { id: "sess-t1", title: "Track 1", working: false },
      items: [],
    });

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(parsed.tracks).toHaveLength(60);
    const names = new Set(parsed.tracks.map((t) => t.name));
    expect(names.has("t0")).toBe(false);
    expect(names.has("t1")).toBe(false);
    expect(names.has("t64")).toBe(true);
    expect(names.has("t5")).toBe(true);
  });

  it("anchors last_ts on real posts/messages to prevent jitter, prefers board post titles, preserves scheduled watches under cap, and deduplicates tilde vs expanded artifact paths", async () => {
    const { hub } = makeHub();
    const nowMs = Date.now();
    const nowSec = Math.round(nowMs / 1000);
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });
    seedAgent(hub, { name: "older-msg", displayName: "Older Msg", sessionId: "sess-older", spawnedBy: "lead", briefTitle: "Audit old evals" });
    seedAgent(hub, { name: "newer-msg", displayName: "Newer Msg", sessionId: "sess-newer", spawnedBy: "lead", briefTitle: "Run new evals" });
    seedAgent(hub, { name: "mission-only", displayName: "Mission Only", sessionId: "sess-mission", spawnedBy: "lead", briefTitle: "Track queue health" });

    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = 'older-msg'", nowMs - 7200_000);
    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = 'newer-msg'", nowMs - 3600_000);
    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = 'mission-only'", nowMs - 1800_000);

    // older-msg posted 20m ago; newer-msg posted 5m ago.
    hub.board.post("older-msg", "older-msg", "Old milestone finished", "body", []);
    hub.board.sql.exec("UPDATE posts SET ts = ? WHERE sender = 'older-msg'", nowMs - 20 * 60_000);
    hub.board.post("newer-msg", "newer-msg", "New milestone finished", "body", []);
    hub.board.sql.exec("UPDATE posts SET ts = ? WHERE sender = 'newer-msg'", nowMs - 5 * 60_000);

    // newer-msg also sent a conversational bubble 10s earlier; board post title should still win.
    hub.board.call(hub.board.agent("newer-msg")!, "send_message", {
      text: "Take a quick look whenever you have a minute.",
      last_message: true,
      attached_outputs: [
        { kind: "file", ref: "~/artifacts/lead/chart.png", title: "chart.png" },
        { kind: "file", ref: "/home/ada/artifacts/lead/chart.png", title: "chart.png" },
      ],
    });
    hub.board.sql.exec("UPDATE user_messages SET created_at = ? WHERE agent = 'newer-msg'", nowMs - 5 * 60_000 - 10_000);

    // Silent background tool step + transcript file mtime bump on older-msg must NOT jump it above newer-msg.
    hub.board.sql.exec(
      "INSERT INTO steps (agent, step, role, tool, text, ts) VALUES (?, ?, ?, ?, ?, ?)",
      "older-msg", 1, "tool", "read_file", "silent check", nowMs - 10_000,
    );
    hub.mirror.push({
      machine: "cloud",
      id: "sess-older",
      first: true,
      stamp: "s1",
      summary: { id: "sess-older", title: "Older Msg", updated: nowSec - 5, working: false },
      detail: { id: "sess-older", title: "Older Msg", working: false },
      items: [],
    });

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const byName = new Map(parsed.tracks.map((t) => [t.name, t]));
    const order = parsed.tracks.map((t) => t.name);

    // Within Done, order is strictly by last_ts desc (newer-msg 5m > older-msg 20m > mission-only 30m),
    // immune to older-msg's fresh silent tool step & transcript file mtime bump; `created` is emitted on every track.
    expect(order).toEqual(["newer-msg", "older-msg", "mission-only"]);
    expect(byName.get("mission-only")?.created).toBe(Math.round((nowMs - 1800_000) / 1000));
    expect(byName.get("newer-msg")?.created).toBe(Math.round((nowMs - 3600_000) / 1000));
    expect(byName.get("older-msg")?.created).toBe(Math.round((nowMs - 7200_000) / 1000));
    expect(byName.get("older-msg")?.last_ts).toBe(Math.round((nowMs - 20 * 60_000) / 1000));

    // Board post title wins over conversational closing text; brief_title is never duplicated into summary.
    expect(byName.get("newer-msg")?.summary).toBe("New milestone finished");
    expect(byName.get("mission-only")?.brief_title).toBe("Track queue health");
    expect(byName.get("mission-only")?.summary).toBe("");

    // Tilde and expanded home artifact paths deduplicate to a single deliverable.
    const charts = parsed.deliverables.filter((d) => d.name === "chart.png");
    expect(charts).toHaveLength(1);
  });

  it("merges attached_outputs with mirror artifacts without swallowing needs_review or /brain/ URLs, and keeps both unread hydration and >60 scheduled watches intact", async () => {
    const { hub } = makeHub();
    const nowMs = Date.now();
    const nowSec = Math.round(nowMs / 1000);
    const staleMs = nowMs - 48 * 3600 * 1000;
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    // Create 65 owned tracks: t0 is an old scheduled watch; t1..t8 are old idle monitors;
    // t9 is a fresh unread track with an artifact attached in user_messages AND mirrored with needs_review;
    // t10..t64 are 55 old quiet idle tracks.
    for (let i = 0; i < 65; i += 1) {
      const name = `t${i}`;
      seedAgent(hub, { name, displayName: `Track ${i}`, sessionId: `sess-t${i}`, spawnedBy: "lead" });
      hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", staleMs + i * 1000, name);
    }

    // Schedule watches on t0..t8 (9 idle monitors) so >6 monitors exist.
    const futureMs = nowMs + 3600_000;
    for (let i = 0; i <= 8; i += 1) {
      hub.board.sql.exec(
        "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
        `t${i}`, `t${i}`, `Watch ${i}`, "check", JSON.stringify([`t${i}`]), futureMs + i * 60_000,
      );
    }

    // t9 has a fresh unread reply AND sends an attached_output referencing ~/artifacts/t9/spec.html
    // BEFORE mirror reports tool.artifact with requestFeedback: true and /brain/ URL.
    hub.board.call(hub.board.agent("t9")!, "send_message", {
      text: "Review the spec please.",
      last_message: true,
      attached_outputs: [
        { kind: "file", ref: "~/artifacts/t9/spec.html", title: "spec.html" },
      ],
    });
    hub.mirror.push({
      machine: "cloud",
      id: "sess-t9",
      first: true,
      stamp: "s1",
      summary: { id: "sess-t9", title: "Track 9", unread_at: nowSec - 30, read_at: nowSec - 600, updated: nowSec - 30, working: false },
      detail: { id: "sess-t9", title: "Track 9", working: false },
      items: [
        {
          id: "art-1",
          ord: 1,
          ts: nowSec - 40,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: {
              name: "spec.html",
              relPath: "spec.html",
              kind: "html",
              url: "/v1/sessions/sess-t9/brain/spec.html",
              summary: "Interactive spec",
              userFacing: true,
              requestFeedback: true,
            },
          },
        },
        {
          id: "msg-1",
          ord: 2,
          ts: nowSec - 35,
          kind: "agent",
          text: "Wrote ~/artifacts/t9/spec.html for review.",
        },
      ],
    });

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(parsed.tracks).toHaveLength(60);

    // 1) Old scheduled watch t0 survives the 60-track cap (preRank 3 beats recent/quiet idle),
    //    and Working tracks (t0..t8) stay locked by created desc (t8..t0) rather than next_wake.
    expect(parsed.tracks.some((t) => t.name === "t0")).toBe(true);
    const watchNames = parsed.tracks.filter((t) => (t.next_wake ?? 0) > 0).map((t) => t.name);
    expect(watchNames).toEqual(["t8", "t7", "t6", "t5", "t4", "t3", "t2", "t1", "t0"]);

    // 2) Fresh unread t9 ranks ahead of the 9 idle monitors and gets mirror/R2 hydration, so its
    //    needs_review approval + /brain/ URL + summary are merged (NOT swallowed by attached_outputs).
    const t9 = parsed.tracks.find((t) => t.name === "t9");
    expect(t9?.status).toBe("needs_input");
    expect(t9?.status_reason).toBe("approval");
    const specs = parsed.deliverables.filter((d) => d.name === "spec.html");
    expect(specs).toHaveLength(1);
    expect(specs[0].needs_review).toBe(true);
    expect(specs[0].rel_path).toBe("spec.html");
    expect(specs[0].url).toBe("/v1/sessions/sess-t9/brain/spec.html");
    expect(specs[0].summary).toBe("Interactive spec");
  });

  it("includes legacy unparented agents in a coordinator's namesake channel without leaking promoted peers or into regular workers", async () => {
    const { hub } = makeHub();
    const futureMs = Date.now() + 3600_000;

    // Coordinator owns its namesake channel with empty channel column (same as migrated top-level coordinators).
    seedAgent(hub, { name: "coord", displayName: "Coordinator", sessionId: "sess-coord", channel: "", pin: "toplevel" });
    seedAgent(hub, { name: "legacy-watch", displayName: "Legacy Watch", sessionId: "sess-legacy", channel: "coord", spawnedBy: null, pin: "none" });
    seedAgent(hub, { name: "legacy-promoted", displayName: "Promoted", sessionId: "sess-promoted", channel: "coord", spawnedBy: null, pin: "toplevel" });
    seedAgent(hub, { name: "other-watch", displayName: "Other Watch", sessionId: "sess-other", channel: "other", spawnedBy: null, pin: "none" });
    seedAgent(hub, { name: "worker-a", displayName: "Worker A", sessionId: "sess-wa", channel: "worker-a", spawnedBy: "coord", pin: "none" });
    seedAgent(hub, { name: "stray-peer", displayName: "Stray Peer", sessionId: "sess-stray", channel: "worker-a", spawnedBy: null, pin: "none" });

    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "legacy-watch", "coord", "Hourly watch", "check", JSON.stringify(["legacy-watch"]), futureMs,
    );
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "other-watch", "other", "Other watch", "check", JSON.stringify(["other-watch"]), futureMs,
    );

    const coordOv = SessionOverview.parse(await overview.sessionOverview(hub, "sess-coord"));
    const coordTrackNames = coordOv.tracks.map((t) => t.name);
    expect(coordTrackNames).toContain("legacy-watch");
    expect(coordTrackNames).toContain("worker-a");
    expect(coordTrackNames).not.toContain("legacy-promoted");
    expect(coordTrackNames).not.toContain("other-watch");

    const legacyTrack = coordOv.tracks.find((t) => t.name === "legacy-watch");
    expect(legacyTrack?.relation).toBe("spawned");
    expect(legacyTrack?.next_wake).toBeGreaterThan(0);
    expect(coordOv.scheduled.map((s) => [s.agent, s.agent_session])).toEqual([
      ["legacy-watch", "sess-legacy"],
    ]);

    // A regular spawned unpinned worker must NOT adopt unparented agents in its channel.
    const workerOv = SessionOverview.parse(await overview.sessionOverview(hub, "sess-wa"));
    expect(workerOv.is_coordinator).toBe(false);
    expect(workerOv.tracks).toEqual([]);
  });

  it("traverses unpinned descendant tracks, stops at pinned sub-coordinators, excludes repinned descendants, and handles cycles safely", async () => {
    const { hub } = makeHub();
    const futureMs = Date.now() + 3600_000;

    seedAgent(hub, { name: "coord", displayName: "Coordinator", sessionId: "sess-coord", channel: "coord", pin: "toplevel" });
    seedAgent(hub, { name: "other-coord", displayName: "Other Coord", sessionId: "sess-other", channel: "other-coord", pin: "toplevel" });

    // Unpinned multi-hop chain: coord -> mid -> grandchild-watch -> great-grandchild.
    seedAgent(hub, { name: "mid", displayName: "Middle Worker", sessionId: "sess-mid", channel: "coord", spawnedBy: "coord", pin: "none" });
    seedAgent(hub, { name: "grandchild-watch", displayName: "Grandchild Watch", sessionId: "sess-gc", channel: "coord", spawnedBy: "mid", pin: "none" });
    seedAgent(hub, { name: "great-grandchild", displayName: "Great Grandchild", sessionId: "sess-ggc", channel: "coord", spawnedBy: "grandchild-watch", pin: "none" });

    // Pinned sub-coordinator boundary: coord -> pinned-sub (pin=coord) -> sub-worker (must stay inside pinned-sub).
    seedAgent(hub, { name: "pinned-sub", displayName: "Pinned Sub", sessionId: "sess-sub", channel: "pinned-sub", spawnedBy: "coord", pin: "coord" });
    seedAgent(hub, { name: "sub-worker", displayName: "Sub Worker", sessionId: "sess-sub-w", channel: "pinned-sub", spawnedBy: "pinned-sub", pin: "none" });

    // Descendants explicitly pinned to toplevel or another coordinator must NOT roll up to coord.
    seedAgent(hub, { name: "promoted-gc", displayName: "Promoted GC", sessionId: "sess-pgc", channel: "promoted-gc", spawnedBy: "mid", pin: "toplevel" });
    seedAgent(hub, { name: "promoted-child", displayName: "Promoted Child", sessionId: "sess-pchild", channel: "promoted-gc", spawnedBy: "promoted-gc", pin: "none" });
    seedAgent(hub, { name: "repinned-gc", displayName: "Repinned GC", sessionId: "sess-rgc", channel: "other-coord", spawnedBy: "mid", pin: "other-coord" });

    // Corrupted cycle reaching back to coord (coord -> cyc-a -> cyc-b -> coord) must terminate without duplicates or self-inclusion.
    seedAgent(hub, { name: "cyc-a", displayName: "Cycle A", sessionId: "sess-ca", channel: "coord", spawnedBy: "coord", pin: "none" });
    seedAgent(hub, { name: "cyc-b", displayName: "Cycle B", sessionId: "sess-cb", channel: "coord", spawnedBy: "cyc-a", pin: "none" });
    hub.board.sql.exec("UPDATE agents SET spawned_by = 'cyc-b' WHERE name = 'coord'");

    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "grandchild-watch", "coord", "Grandchild check", "check", JSON.stringify(["grandchild-watch"]), futureMs,
    );
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "sub-worker", "pinned-sub", "Sub check", "check", JSON.stringify(["sub-worker"]), futureMs + 60_000,
    );

    const res = await hub.fetch(new Request("https://hub.test/v1/sessions/sess-coord/overview", {
      headers: { Authorization: "Bearer app-secret" },
    }));
    expect(res.status).toBe(200);
    const coordOv = SessionOverview.parse(await res.json());
    const coordNames = coordOv.tracks.map((t) => t.name);
    expect(coordNames).toEqual(expect.arrayContaining(["mid", "grandchild-watch", "great-grandchild", "pinned-sub", "cyc-a", "cyc-b"]));
    expect(coordNames).not.toContain("coord");
    expect(coordNames).not.toContain("sub-worker");
    expect(coordNames).not.toContain("promoted-gc");
    expect(coordNames).not.toContain("promoted-child");
    expect(coordNames).not.toContain("repinned-gc");
    expect(new Set(coordNames).size).toBe(coordNames.length);

    const gcTrack = coordOv.tracks.find((t) => t.name === "grandchild-watch");
    expect(gcTrack?.relation).toBe("spawned");
    expect(gcTrack?.next_wake).toBeGreaterThan(0);
    expect(coordOv.scheduled.map((s) => s.agent)).toEqual(["grandchild-watch"]);

    // Pinned sub-coordinator retains its own worker and schedule cleanly.
    const subOv = SessionOverview.parse(await overview.sessionOverview(hub, "sess-sub"));
    expect(subOv.tracks.map((t) => t.name)).toEqual(["sub-worker"]);
    expect(subOv.scheduled.map((s) => s.agent)).toEqual(["sub-worker"]);
  });

  it("ranks scheduled watches ahead of >60 recent Done tracks during pre-ranking so monitors never vanish from Working", async () => {
    const { hub } = makeHub();
    const nowMs = Date.now();
    const staleMs = nowMs - 48 * 3600 * 1000;
    const futureMs = nowMs + 3600_000;

    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    // 65 fresh idle Done tracks created within the last hour.
    for (let i = 0; i < 65; i += 1) {
      const name = `fresh-${i}`;
      seedAgent(hub, { name, displayName: `Fresh ${i}`, sessionId: `sess-fresh-${i}`, spawnedBy: "lead" });
      hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", nowMs - (65 - i) * 10_000, name);
    }

    // 1 older (48h) idle monitor with an active future scheduled wake.
    seedAgent(hub, { name: "old-watch", displayName: "Old Watch", sessionId: "sess-old-watch", spawnedBy: "lead" });
    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = 'old-watch'", staleMs);
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "old-watch", "old-watch", "Daily watch", "check", JSON.stringify(["old-watch"]), futureMs,
    );

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(parsed.tracks).toHaveLength(60);
    const oldWatch = parsed.tracks.find((t) => t.name === "old-watch");
    expect(oldWatch).toBeDefined();
    expect(oldWatch?.next_wake).toBeGreaterThan(0);
    expect(parsed.scheduled.map((s) => s.agent)).toEqual(["old-watch"]);
  });

  it("decouples R2/Mirror artifact hydration from scheduled-watch preRank so >=12 working+watches do not crowd out recent Done deliverables or approvals", async () => {
    const nowMs = Date.now();
    const nowSec = Math.round(nowMs / 1000);
    const futureMs = nowMs + 3600_000;

    // Minimal in-memory R2 bucket hosting `chart.png` for `done-r2` (and its metadata).
    const r2Objects = new Map<string, { body: Uint8Array; customMetadata: Record<string, string>; uploaded: Date }>();
    const putR2 = (key: string, data: string, meta: Record<string, string> = {}) => {
      const bytes = new TextEncoder().encode(data);
      r2Objects.set(key, {
        body: bytes,
        customMetadata: { size: String(bytes.byteLength), ...meta },
        uploaded: new Date(nowMs - 120_000),
      });
    };
    putR2("artifacts/sess-done-r2/chart.png", "PNG", { mtime: String(nowSec - 120) });
    putR2(
      "artifacts/sess-done-r2/chart.png.metadata.json",
      JSON.stringify({ name: "chart.png", userFacing: true, requestFeedback: true, summary: "Fresh R2 chart" }),
    );
    const fakeState = {
      async list({ prefix }: { prefix: string }) {
        const objects = [...r2Objects.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, o]) => ({ key, size: o.body.byteLength, uploaded: o.uploaded, customMetadata: o.customMetadata }));
        return { objects, truncated: false };
      },
      async get(key: string) {
        const o = r2Objects.get(key);
        if (!o) return null;
        return {
          key,
          size: o.body.byteLength,
          uploaded: o.uploaded,
          customMetadata: o.customMetadata,
          async text() { return new TextDecoder().decode(o.body); },
        };
      },
      async head(key: string) {
        const o = r2Objects.get(key);
        return o ? { key, size: o.body.byteLength, uploaded: o.uploaded, customMetadata: o.customMetadata } : null;
      },
    };

    const { hub } = makeHub(
      { asking: [], working: ["sess-work-0", "sess-work-1"], poses: {}, subagents: {} },
      { STATE: fakeState },
    );
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    // 2 live working tracks + 10 idle scheduled watches = 12 tracks ahead of Done in preRank.
    for (let i = 0; i < 2; i += 1) {
      seedAgent(hub, { name: `work-${i}`, displayName: `Work ${i}`, sessionId: `sess-work-${i}`, spawnedBy: "lead", working: 1 });
    }
    for (let i = 0; i < 10; i += 1) {
      const name = `watch-${i}`;
      seedAgent(hub, { name, displayName: `Watch ${i}`, sessionId: `sess-watch-${i}`, spawnedBy: "lead" });
      hub.board.sql.exec(
        "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
        name, name, `Watch ${i}`, "check", JSON.stringify([name]), futureMs + i * 60_000,
      );
    }

    // 5 recent read Done tracks: newest (`done-r2`) sits in artifactRank top-6 (R2),
    // and 5th (`done-mirror`, behind 2 working + 4 newer Done -> artifact index 6) sits in top-12 (Mirror).
    seedAgent(hub, { name: "done-r2", displayName: "Done R2", sessionId: "sess-done-r2", spawnedBy: "lead" });
    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = 'done-r2'", nowMs - 120_000);
    hub.mirror.push({
      machine: "cloud",
      id: "sess-done-r2",
      first: true,
      stamp: "s1",
      summary: { id: "sess-done-r2", title: "Done R2", unread_at: nowSec - 120, read_at: nowSec - 60, updated: nowSec - 120, working: false },
      detail: { id: "sess-done-r2", title: "Done R2", working: false },
      items: [],
    });

    for (let i = 0; i < 3; i += 1) {
      const name = `done-mid-${i}`;
      seedAgent(hub, { name, displayName: `Done Mid ${i}`, sessionId: `sess-${name}`, spawnedBy: "lead" });
      hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", nowMs - (180 + i * 30) * 1000, name);
    }

    seedAgent(hub, { name: "done-mirror", displayName: "Done Mirror", sessionId: "sess-done-mirror", spawnedBy: "lead" });
    hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = 'done-mirror'", nowMs - 300_000);
    hub.mirror.push({
      machine: "cloud",
      id: "sess-done-mirror",
      first: true,
      stamp: "s1",
      summary: { id: "sess-done-mirror", title: "Done Mirror", unread_at: nowSec - 300, read_at: nowSec - 60, updated: nowSec - 300, working: false },
      detail: { id: "sess-done-mirror", title: "Done Mirror", working: false },
      items: [
        {
          id: "m1",
          ord: 1,
          ts: nowSec - 300,
          kind: "tool",
          tool: {
            name: "write_file",
            status: "done",
            artifact: {
              name: "Proposal",
              relPath: "proposal.md",
              kind: "markdown",
              userFacing: true,
              requestFeedback: true,
            },
          },
        },
      ],
    });

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));

    // All 10 idle watches survive in tracks and scheduled.
    expect(parsed.scheduled).toHaveLength(10);
    expect(parsed.tracks.filter((t) => (t.next_wake ?? 0) > 0)).toHaveLength(10);

    // Recent read Done `done-r2` retains R2 deliverable + approval signal despite 12 working+watch tracks.
    const doneR2 = parsed.tracks.find((t) => t.name === "done-r2");
    expect(doneR2?.status).toBe("needs_input");
    expect(doneR2?.status_reason).toBe("approval");
    expect(doneR2?.artifacts.map((a) => a.name)).toContain("chart.png");
    expect(parsed.deliverables.some((d) => d.name === "chart.png")).toBe(true);

    // 5th recent read Done `done-mirror` (artifactRank index 6) retains Mirror deliverable + approval signal.
    const doneMirror = parsed.tracks.find((t) => t.name === "done-mirror");
    expect(doneMirror?.status).toBe("needs_input");
    expect(doneMirror?.status_reason).toBe("approval");
    expect(doneMirror?.artifacts.map((a) => a.name)).toContain("Proposal");
    expect(parsed.deliverables.some((d) => d.name === "Proposal")).toBe(true);
  });

  it("computes single-line working_detail with strict current-turn gating and cleanLine preservation", async () => {
    const { hub } = makeHub({
      asking: [],
      working: ["sess-step", "sess-msg", "sess-stale-msg", "sess-trigger", "sess-priv", "sess-ci-wake", "sess-direct"],
      poses: {},
      active_steps: {
        "sess-step": "Verify PR #159 builds and oneshot_plan tests",
      },
      subagents: {},
    });

    const nowMs = Date.now();
    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    // 1) Tier 1: Runner active_step beats current-turn send_message, post title, and brief_title.
    seedAgent(hub, { name: "w-step", displayName: "Step Worker", sessionId: "sess-step", spawnedBy: "lead", working: 1, briefTitle: "Initial brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-step'", nowMs - 60_000);
    hub.board.step("w-step", "user", null, "New posts for you on the board, w-step.\n\n## ch#1 Inbound title\nFrom lead", null);
    hub.board.call(hub.board.agent("w-step")!, "send_message", { text: "Interim **update** on `foo_bar`", last_message: false });

    // 2) Tier 2: Current-turn send_message first line preserves underscores and `#159` and keeps prose intact.
    seedAgent(hub, { name: "w-msg", displayName: "Msg Worker", sessionId: "sess-msg", spawnedBy: "lead", working: 1, briefTitle: "Fallback brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-msg'", nowMs - 60_000);
    hub.board.step("w-msg", "user", null, "Continue working on this", null);
    hub.board.call(hub.board.agent("w-msg")!, "send_message", {
      text: "Starting **PR #159** verification for `oneshot_plan` via [CI](https://example.com/ci).\nSecond line ignored.",
      last_message: false,
    });

    // 3) Stale prior-turn send_message must NOT leak into a brand-new turn; falls back to brief_title.
    seedAgent(hub, { name: "w-stale-msg", displayName: "Stale Msg", sessionId: "sess-stale-msg", spawnedBy: "lead", working: 1, briefTitle: "Daily ledger audit" });
    hub.board.call(hub.board.agent("w-stale-msg")!, "send_message", { text: "Old message from yesterday's turn", last_message: true });
    hub.board.sql.exec("UPDATE user_messages SET created_at = ? WHERE agent = 'w-stale-msg'", nowMs - 3_600_000);
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-stale-msg'", nowMs - 1_800_000);
    hub.board.step("w-stale-msg", "user", null, "Direct prompt for the new turn", null);

    // 4) Tier 3a/3b: Background worker woken by board post uses trigger post title (and ignores old turn posts).
    seedAgent(hub, { name: "w-trigger", displayName: "Trigger Worker", sessionId: "sess-trigger", spawnedBy: "lead", working: 1, briefTitle: "Old brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-trigger'", nowMs - 60_000);
    hub.board.step(
      "w-trigger",
      "user",
      null,
      "New posts for you on the board, w-trigger.\n\n## agentix#42 Audit `oneshot_plan` and #164\nFrom lead to w-trigger, 2026-12-27 21:00\n<cited from=\"user\">\n## #999 Quoted heading inside cited must be ignored\n</cited>\n\nPlease audit.",
      null,
    );

    // 5) Private scheduled wake trigger title (`## Private wake in <ch>: <title>`).
    seedAgent(hub, { name: "w-priv", displayName: "Private Wake", sessionId: "sess-priv", spawnedBy: "lead", working: 1, briefTitle: "Monitor brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-priv'", nowMs - 60_000);
    hub.board.step(
      "w-priv",
      "user",
      null,
      "New posts for you on the board, w-priv (scheduled wake-up).\n\n## Private wake in ops: Verify 512-card run_v2\n\nCheck job health.",
      null,
    );

    // 6) GitHub CI wake trigger extracts concise CI summary.
    seedAgent(hub, { name: "w-ci-wake", displayName: "CI Woken", sessionId: "sess-ci-wake", spawnedBy: "lead", working: 1, briefTitle: "PR worker" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-ci-wake'", nowMs - 60_000);
    hub.board.step(
      "w-ci-wake",
      "user",
      null,
      "[agentix] GitHub CI org/agentix abcdef1234567890abcdef1234567890abcdef12 workflow_run 99: failure. Verify HEAD.",
      null,
    );

    // 7) Direct human turn with no checklist/message ignores hidden handoff blocks and falls back to brief_title.
    seedAgent(hub, { name: "w-direct", displayName: "Direct Worker", sessionId: "sess-direct", spawnedBy: "lead", working: 1, briefTitle: "Fix #165 overview_row" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-direct'", nowMs - 60_000);
    hub.board.step(
      "w-direct",
      "user",
      null,
      "<agentix-handoff>\n## old#1 Handoff heading\n</agentix-handoff>\n\nPlease continue directly.",
      null,
    );

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const byName = new Map(parsed.tracks.map((t) => [t.name, t]));

    expect(byName.get("w-step")?.working_detail).toBe("Verify PR #159 builds and oneshot_plan tests");
    expect(byName.get("w-msg")?.working_detail).toBe("Starting PR #159 verification for oneshot_plan via CI.");
    expect(byName.get("w-stale-msg")?.working_detail).toBe("Daily ledger audit");
    expect(byName.get("w-trigger")?.working_detail).toBe("Audit oneshot_plan and #164");
    expect(byName.get("w-priv")?.working_detail).toBe("Verify 512-card run_v2");
    expect(byName.get("w-ci-wake")?.working_detail).toBe("CI agentix abcdef1: failure");
    expect(byName.get("w-direct")?.working_detail).toBe("Fix #165 overview_row");
  });

  it("surfaces active ci_watches and scheduled waiting_detail in Working and excludes expired CI watches", async () => {
    const { hub } = makeHub();
    const nowMs = Date.now();
    const futureMs = nowMs + 3_600_000;

    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    // Active CI watch on PR with 2 pending IDs -> kept in Working with wait_kind="ci".
    seedAgent(hub, { name: "w-ci-pr", displayName: "CI PR Worker", sessionId: "sess-ci-pr", spawnedBy: "lead", briefTitle: "Implement #159" });
    hub.board.sql.exec(
      "INSERT INTO ci_watches (agent, repo, target, sha, event, ids, pending, failure_only, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "w-ci-pr", "org/agentix", "#159", "", "workflow_run", "[101,102]", "[101,102]", 0, futureMs,
    );

    // Active CI watch on SHA with failure_only=1.
    seedAgent(hub, { name: "w-ci-sha", displayName: "CI SHA Worker", sessionId: "sess-ci-sha", spawnedBy: "lead", briefTitle: "Deploy check" });
    hub.board.sql.exec(
      "INSERT INTO ci_watches (agent, repo, target, sha, event, ids, pending, failure_only, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "w-ci-sha", "org/infra", "1234567890abcdef1234567890abcdef12345678", "1234567890abcdef1234567890abcdef12345678", "check_suite", "[]", "[]", 1, futureMs,
    );

    // Expired CI watch -> must NOT appear as waiting.
    seedAgent(hub, { name: "w-ci-expired", displayName: "Expired CI", sessionId: "sess-ci-expired", spawnedBy: "lead", briefTitle: "Old PR" });
    hub.board.sql.exec(
      "INSERT INTO ci_watches (agent, repo, target, sha, event, ids, pending, failure_only, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "w-ci-expired", "org/agentix", "#88", "", "workflow_run", "[]", "[]", 0, nowMs - 10_000,
    );

    // Scheduled wake with title vs empty title falling back to wake text.
    seedAgent(hub, { name: "w-sched", displayName: "Scheduled Watch", sessionId: "sess-sched", spawnedBy: "lead", briefTitle: "Long-lived brief" });
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "w-sched", "w-sched", "Check `eval_v2` #12", "Body text", JSON.stringify(["w-sched"]), futureMs,
    );
    seedAgent(hub, { name: "w-sched-notitle", displayName: "Untitled Wake", sessionId: "sess-sched-notitle", spawnedBy: "lead", briefTitle: "Fallback brief" });
    hub.board.sql.exec(
      "INSERT INTO later (sender, channel, title, text, recipients, at) VALUES (?, ?, ?, ?, ?, ?)",
      "w-sched-notitle", "w-sched-notitle", "", "Verify **batch_01** completion\nMore details", JSON.stringify(["w-sched-notitle"]), futureMs,
    );

    // Flood with 62 recent Done tracks to confirm ci_watches survive preRank's 60-track cap.
    for (let i = 0; i < 62; i += 1) {
      const name = `done-flood-${i}`;
      seedAgent(hub, { name, displayName: `Done ${i}`, sessionId: `sess-${name}`, spawnedBy: "lead" });
      hub.board.sql.exec("UPDATE agents SET created = ? WHERE name = ?", nowMs - (i + 1) * 1000, name);
    }

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const byName = new Map(parsed.tracks.map((t) => [t.name, t]));

    expect(byName.get("w-ci-pr")?.wait_kind).toBe("ci");
    expect(byName.get("w-ci-pr")?.waiting_detail).toBe("CI agentix #159 (2 left)");
    expect(byName.get("w-ci-sha")?.wait_kind).toBe("ci");
    expect(byName.get("w-ci-sha")?.waiting_detail).toBe("CI infra 1234567 (on failure)");
    expect(byName.get("w-ci-expired")?.wait_kind ?? null).toBeNull();
    expect(byName.get("w-sched")?.wait_kind).toBe("schedule");
    expect(byName.get("w-sched")?.waiting_detail).toBe("Check eval_v2 #12");
    expect(byName.get("w-sched-notitle")?.wait_kind).toBe("schedule");
    expect(byName.get("w-sched-notitle")?.waiting_detail).toBe("Verify batch_01 completion");
  });

  it("rejects stale liveBoard cached active_steps across turn boundaries, guards untitled/user headings, preserves __ identifiers, and avoids subagent tool churn", async () => {
    const nowMs = Date.now();
    const runnerNowSec = nowMs / 1000;
    const { hub } = makeHub({
      now: runnerNowSec,
      asking: [],
      working: ["sess-stale-snap", "sess-stale-step", "sess-codex-int", "sess-untitled", "sess-human-md", "sess-dunder"],
      poses: {},
      active_steps: {
        "sess-stale-step": "Old step A from previous turn",
        "sess-codex-int": "Run __init__.py and foo__bar checks",
      },
      active_step_ts: {
        "sess-stale-step": runnerNowSec - 30,
        "sess-codex-int": Math.floor(runnerNowSec),
      },
      subagents: {
        "sess-lead": [
          {
            id: "sub-1",
            title: "Codebase Researcher",
            working: true,
            pose: "working",
            updated: runnerNowSec,
            since: runnerNowSec - 10,
            activity: "Read /tmp/random_file.ts",
          },
        ],
      },
    });

    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });

    // 1) Stale step timestamp (emitted 30s ago, before this turn started 2s ago) must NOT leak.
    seedAgent(hub, { name: "w-stale-step", displayName: "Stale Step", sessionId: "sess-stale-step", spawnedBy: "lead", working: 1, briefTitle: "Turn 2 mission" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-stale-step'", nowMs - 5_000);
    hub.board.sql.exec(
      "INSERT INTO steps (agent, step, role, text, ts) VALUES (?, 1, 'user', ?, ?)",
      "w-stale-step", "New turn started", nowMs - 2_000,
    );

    // 2) Whole-second Codex rollout active_step_ts in the current turn IS accepted, and preserves __init__.py & foo__bar.
    seedAgent(hub, { name: "w-codex-int", displayName: "Codex Int", sessionId: "sess-codex-int", spawnedBy: "lead", working: 1, briefTitle: "Codex task" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-codex-int'", nowMs - 5_000);
    hub.board.sql.exec(
      "INSERT INTO steps (agent, step, role, text, ts) VALUES (?, 1, 'user', ?, ?)",
      "w-codex-int", "Continue task", nowMs - 100,
    );

    // 3) Untitled board post `## lead#2\nFrom lead, 2026-12-27 20:00` must NOT capture the `From ...` line.
    seedAgent(hub, { name: "w-untitled", displayName: "Untitled Post", sessionId: "sess-untitled", spawnedBy: "lead", working: 1, briefTitle: "Fallback brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-untitled'", nowMs - 5_000);
    hub.board.sql.exec(
      "INSERT INTO steps (agent, step, role, text, ts) VALUES (?, 1, 'user', ?, ?)",
      "w-untitled",
      "New posts for you on the board, w-untitled. [Message from other agent(s)]\n\n## lead#2\nFrom lead, 2026-12-27 20:00\n\nBody text",
      nowMs - 1_000,
    );

    // 4) Direct human message containing a Markdown heading `## #123 prior iteration` must NOT be parsed as a board post title.
    seedAgent(hub, { name: "w-human-md", displayName: "Human MD", sessionId: "sess-human-md", spawnedBy: "lead", working: 1, briefTitle: "Human task brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-human-md'", nowMs - 5_000);
    hub.board.sql.exec(
      "INSERT INTO steps (agent, step, role, text, ts) VALUES (?, 1, 'user', ?, ?)",
      "w-human-md",
      "Please compare:\n\n## #123 prior iteration\nDetails here",
      nowMs - 1_000,
    );

    // 5) cleanLine strips prose `__bold phrase__` while keeping `__init__.py` and `foo__bar` verbatim.
    seedAgent(hub, { name: "w-dunder", displayName: "Dunder", sessionId: "sess-dunder", spawnedBy: "lead", working: 1, briefTitle: "Brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-dunder'", nowMs - 5_000);
    hub.board.sql.exec(
      "INSERT INTO user_messages (id, agent, channel, seq, text, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
      "msg_dunder", "w-dunder", "w-dunder", "__Important check__ on __init__.py and foo__bar (#12)", nowMs - 500, nowMs - 500,
    );

    const parsed = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const byName = new Map(parsed.tracks.map((t) => [t.name, t]));

    expect(byName.get("w-stale-step")?.working_detail).toBe("Turn 2 mission");
    expect(byName.get("w-codex-int")?.working_detail).toBe("Run __init__.py and foo__bar checks");
    expect(byName.get("w-untitled")?.working_detail).toBe("Fallback brief");
    expect(byName.get("w-human-md")?.working_detail).toBe("Human task brief");
    expect(byName.get("w-dunder")?.working_detail).toBe("Important check on __init__.py and foo__bar (#12)");
    // Live subagent must not leak volatile `activity` into `working_detail` or `summary`.
    expect(byName.get("sub-1")?.working_detail).toBeNull();
    expect(byName.get("sub-1")?.summary).toBe("");

    // 6) Cached liveBoard snapshot predating a new turn must NOT leak its old active_steps either.
    seedAgent(hub, { name: "w-stale-snap", displayName: "Stale Snap", sessionId: "sess-stale-snap", spawnedBy: "lead", working: 1, briefTitle: "Fresh turn brief" });
    const cachedAt = nowMs - 800;
    hub.boardLiveCache.set("cloud", {
      at: cachedAt,
      data: {
        asking: [],
        working: ["sess-stale-snap"],
        poses: {},
        active_steps: { "sess-stale-snap": "Turn 1 step A" },
        subagents: {},
      },
    });
    hub.boardLiveAt = cachedAt;
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-stale-snap'", cachedAt + 100);
    hub.board.sql.exec(
      "INSERT INTO steps (agent, step, role, text, ts) VALUES (?, 1, 'user', ?, ?)",
      "w-stale-snap", "Turn 2 start", cachedAt + 200,
    );

    const parsedCached = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    const snapTrack = parsedCached.tracks.find((t) => t.name === "w-stale-snap");
    expect(snapTrack?.working_detail).toBe("Fresh turn brief");
  });

  it("keeps current-turn working_detail across mid-turn steer (turn_start=false) and invalidates boardLiveAt on progress SSE", async () => {
    let fakeNow = Date.now();
    let liveStep = "Build";
    let liveStepTsSec = fakeNow / 1000;
    const { sql } = makeSql();
    const sockets: { ws: Record<string, unknown>; tags: string[] }[] = [];
    let eventsTunnelId: number | null = null;
    const ctx = {
      storage: { sql, async getAlarm() { return null; }, setAlarm() {} },
      setWebSocketAutoResponse() {},
      getWebSocketAutoResponseTimestamp() { return null; },
      acceptWebSocket(ws: Record<string, unknown>, tags: string[]) { sockets.push({ ws, tags }); },
      getWebSockets(tag?: string) { return (tag ? sockets.filter((s) => s.tags.includes(tag)) : sockets).map((s) => s.ws); },
      getTags(ws: Record<string, unknown>) { return sockets.find((s) => s.ws === ws)?.tags ?? []; },
      waitUntil(p: Promise<unknown>) { void p; },
    };
    const hub = new Hub(ctx as never, { HUB_KEY: "hub-secret", APP_KEY: "app-secret" } as never);
    vi.spyOn(hub.board, "now").mockImplementation(() => fakeNow);
    let attachment: Record<string, unknown> = { ready: true, default: true };
    const ws = {
      readyState: 1,
      send(raw: string) {
        const msg = JSON.parse(raw) as { type?: string; id?: number; path?: string };
        if (msg.type === "http" && msg.path?.startsWith("/v1/events") && msg.id != null) {
          eventsTunnelId = msg.id;
          queueMicrotask(() => {
            void hub.webSocketMessage(this as never, JSON.stringify({
              type: "http_head", id: msg.id, status: 200, headers: { "Content-Type": "text/event-stream" },
            }));
          });
        } else if (msg.type === "http" && msg.path === "/v1/board" && msg.id != null) {
          const bytes = new TextEncoder().encode(JSON.stringify({
            now: fakeNow / 1000,
            asking: [],
            working: ["sess-steer"],
            poses: { "sess-steer": "working" },
            active_steps: { "sess-steer": liveStep },
            active_step_ts: { "sess-steer": liveStepTsSec },
            subagents: {},
          }));
          queueMicrotask(() => {
            void hub.webSocketMessage(this as never, JSON.stringify({
              type: "http_head", id: msg.id, status: 200, headers: { "Content-Type": "application/json" },
            }));
            void hub.webSocketMessage(this as never, JSON.stringify({
              type: "http_body", id: msg.id, data: Buffer.from(bytes).toString("base64"),
            }));
            void hub.webSocketMessage(this as never, JSON.stringify({
              type: "http_end", id: msg.id,
            }));
          });
        }
      },
      deserializeAttachment() { return attachment; },
      serializeAttachment(next: Record<string, unknown>) { attachment = next; },
    };
    ctx.acceptWebSocket(ws, ["cloud"]);
    hub.webSocketMessage(ws as never, JSON.stringify({
      type: "hello",
      home: "~",
      engines: { codex: { models: ["gpt-6.3"], default: "gpt-6.3" } },
      busy: [],
      default: true,
    }));

    seedAgent(hub, { name: "lead", displayName: "Lead", sessionId: "sess-lead", pin: "toplevel" });
    seedAgent(hub, { name: "w-steer", displayName: "Steer Worker", sessionId: "sess-steer", spawnedBy: "lead", working: 1, briefTitle: "Brief" });
    hub.board.sql.exec("UPDATE agents SET last_idle_at = ? WHERE name = 'w-steer'", fakeNow - 10_000);

    // Turn 1 opens at fakeNow - 5000; step "Build" emitted at fakeNow - 4000.
    fakeNow -= 5_000;
    hub.webSocketMessage(ws as never, JSON.stringify({
      type: "step", agent: "w-steer", session_id: "sess-steer", role: "user", text: "Start turn 1", key: "h-sess-steer:u1",
    }));
    fakeNow += 1_000;
    liveStep = "Build";
    liveStepTsSec = fakeNow / 1000;

    // Initial overview caches "Build" inside boardLiveCache.
    const first = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(first.tracks.find((t) => t.name === "w-steer")?.working_detail).toBe("Build");

    // 260ms later (< 1.5s BOARD_LIVE_FRESH_MS), runner updates plan to "Verify" and emits SSE progress.
    fakeNow += 260;
    liveStep = "Verify";
    liveStepTsSec = fakeNow / 1000;
    expect(eventsTunnelId).not.toBeNull();
    const sseChunk = `data: ${JSON.stringify({ type: "progress", seq: 1, session: "sess-steer", progress: { groups: [{ steps: [{ id: "c0", title: "Verify", status: "working" }] }] } })}\n\n`;
    hub.webSocketMessage(ws as never, JSON.stringify({
      type: "http_body",
      id: eventsTunnelId,
      data: Buffer.from(sseChunk).toString("base64"),
    }));

    const afterProgress = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(afterProgress.tracks.find((t) => t.name === "w-steer")?.working_detail).toBe("Verify");

    // 2s later, mid-turn steer (`turn_start: false`) arrives: must NOT wipe out "Verify" (step emitted before steer).
    fakeNow += 2_000;
    hub.webSocketMessage(ws as never, JSON.stringify({
      type: "step", agent: "w-steer", session_id: "sess-steer", role: "user", text: "Also check app", key: "h-sess-steer:u2", turn_start: false,
    }));
    const afterSteer = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(afterSteer.tracks.find((t) => t.name === "w-steer")?.working_detail).toBe("Verify");

    // 2s later, a genuine new turn (`turn_start` omitted / true) arrives: old "Verify" IS cleared back to "Brief".
    fakeNow += 2_000;
    hub.webSocketMessage(ws as never, JSON.stringify({
      type: "step", agent: "w-steer", session_id: "sess-steer", role: "user", text: "Turn 2 start", key: "h-sess-steer:u3",
    }));
    const afterNewTurn = SessionOverview.parse(await overview.sessionOverview(hub, "sess-lead"));
    expect(afterNewTurn.tracks.find((t) => t.name === "w-steer")?.working_detail).toBe("Brief");
  });
});

it("keeps each live decision pending until that card receives an answer", async () => {
  const { hub } = makeHub();
  seedAgent(hub, { name: "owner", displayName: "Owner", sessionId: "s-owner", pin: "toplevel" });
  seedAgent(hub, { name: "worker", displayName: "Worker", sessionId: "s-worker", spawnedBy: "owner" });
  const result = hub.board.call(hub.board.agent("worker")!, "request_decision", {
    question: "Choose?", options: [{ label: "A" }, { label: "B" }], recommended: 0, reason: "Cost",
  });
  expect(result.isError).toBe(false);
  const track = async () => (await overview.sessionOverview(hub, "s-owner")).tracks.find(t => t.name === "worker");
  const status = async () => (await track())?.status;
  expect((await track())?.summary).toBe("Choose?");
  expect(await status()).toBe("needs_input");
  const answer = async (id: string) => {
    const response = await hub.fetch(new Request("https://hub.test/v1/decisions/" + id, {
      method: "POST", body: JSON.stringify({ chose: 0 }),
    }));
    expect(response.status).toBe(200);
  };
  expect(hub.board.call(hub.board.agent("worker")!, "request_decision", {
    question: "Next?", options: [{ label: "C" }, { label: "D" }], recommended: 1, reason: "Time",
  }).isError).toBe(false);
  await answer("msg_2");
  expect(await status()).toBe("needs_input");
  await answer("msg_1");
  expect(await status()).not.toBe("needs_input");
});
