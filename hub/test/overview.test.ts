// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { SessionOverview } from "@agentix/protocol";
import { describe, expect, it } from "vitest";
import { Hub } from "../src/hub";
import * as overview from "../src/hub/overview";
import { person } from "../src/text";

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

function makeHub(liveBoardData?: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).WebSocketRequestResponsePair ??= class {
    constructor(public req: string, public res: string) {}
  };
  const { sql } = makeSql();
  const sockets: { ws: Record<string, unknown>; tags: string[] }[] = [];
  const ctx = {
    storage: { sql, setAlarm() {} },
    setWebSocketAutoResponse() {},
    getWebSocketAutoResponseTimestamp() { return null; },
    acceptWebSocket(ws: Record<string, unknown>, tags: string[]) { sockets.push({ ws, tags }); },
    getWebSockets(tag?: string) { return (tag ? sockets.filter((s) => s.tags.includes(tag)) : sockets).map((s) => s.ws); },
    getTags(ws: Record<string, unknown>) { return sockets.find((s) => s.ws === ws)?.tags ?? []; },
    waitUntil(p: Promise<unknown>) { void p; },
  };
  const env = { HUB_KEY: "hub-secret", APP_KEY: "app-secret" };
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
    const cardAgent = hub.board.agent("track-card")!;
    hub.board.call(cardAgent, "send_message", {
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
        { kind: "link", ref: "https://github.com/example/repo/pull/42", title: "PR #42" },
      ],
    });

    // track-ready has an unread mirrored reply.
    hub.mirror.push({
      machine: "cloud",
      id: "sess-ready",
      first: true,
      stamp: "s1",
      summary: { id: "sess-ready", title: "Report Track", unread_at: 2000, read_at: 1000, updated: 2000, working: false },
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
    expect(parsed.references.some((r) => r.name === "PR #42" && r.kind === "link")).toBe(true);

    // Scheduled wakes scoped only to proj-a + owned tracks.
    expect(parsed.scheduled.map((s) => s.agent)).toEqual(["track-watch"]);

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
});
