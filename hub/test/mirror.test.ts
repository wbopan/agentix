// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Mirror } from "../src/mirror";

function makeMirror() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
  return new Mirror(sql);
}

describe("Mirror.search", () => {
  it("finds matching user and agent messages across ALL chats (flat peers), skipping tool noise", () => {
    const mirror = makeMirror();
    mirror.push({
      machine: "m1",
      id: "chat-a",
      summary: { id: "chat-a", title: "Deploy Notes", updated: 500 },
      detail: { id: "chat-a" },
      stamp: "1",
      first: true,
      items: [
        { id: "1", ord: 1, kind: "user", ts: 410, text: "怎么排查 Cloudflare 缓存超时" },
        { id: "2", ord: 2, kind: "tool", ts: 420, text: "Cloudflare 缓存超时 raw tool dump" },
        { id: "3", ord: 3, kind: "agent", ts: 430, text: "先看 Cloudflare 缓存超时时的响应头和回源日志" },
      ],
    });
    mirror.push({
      machine: "m1",
      id: "chat-archived",
      summary: { id: "chat-archived", title: "Old Cloudflare Debug", updated: 300 },
      detail: { id: "chat-archived" },
      stamp: "1",
      first: true,
      items: [
        { id: "1", ord: 1, kind: "agent", ts: 290, text: "当时也是 Cloudflare 缓存超时导致的" },
      ],
    });
    mirror.push({
      machine: "m1",
      id: "worker-1",
      summary: { id: "worker-1", title: "Flat Peer", updated: 900 },
      detail: { id: "worker-1" },
      stamp: "1",
      first: true,
      items: [
        { id: "1", ord: 1, kind: "agent", ts: 890, text: "Cloudflare 缓存超时 worker hit" },
      ],
    });

    const hits = mirror.search("cloudflare 缓存超时", 10);
    expect(hits.map((h) => h.id)).toEqual(["worker-1", "chat-a", "chat-archived"]);
    expect(hits[1].title).toBe("Deploy Notes");
    expect(hits[1].ts).toBe(430);
    expect(hits[1].snippet).toContain("响应头");

    const excluded = mirror.search("cloudflare", 10, new Set(["chat-a", "worker-1"]));
    expect(excluded.map((h) => h.id)).toEqual(["chat-archived"]);
  });

  it("finds a conversation by its title before message matches, archived ones included", () => {
    const mirror = makeMirror();
    const push = (id: string, title: string, updated: number, text: string) => mirror.push({
      machine: "m1", id, summary: { id, title, updated, preview: text }, detail: { id },
      stamp: "1", first: true, items: [{ id: "1", ord: 1, kind: "agent", ts: updated, text }],
    });
    push("body-only", "Something Else", 900, "we talked about the release train");
    push("titled", "Release Train Notes", 100, "nothing here");
    const hits = mirror.search("release train", 10);
    expect(hits.map((h) => h.id)).toEqual(["titled", "body-only"]);
    expect(hits[0]).toEqual({ id: "titled", title: "Release Train Notes", snippet: "nothing here", ts: 100 });
    expect(mirror.search("train release", 10, new Set(["titled"])).map((h) => h.id)).toEqual(["body-only"]);
  });

  it("ignores tool-only matches and handles empty queries", () => {
    const mirror = makeMirror();
    mirror.push({
      machine: "m1",
      id: "chat-tool",
      summary: { id: "chat-tool", title: "Tool Chat", updated: 100 },
      detail: { id: "chat-tool" },
      stamp: "1",
      first: true,
      items: [
        { id: "1", ord: 1, kind: "tool", ts: 90, text: "unique-secret-token-xyz" },
      ],
    });
    expect(mirror.search("unique-secret-token-xyz")).toEqual([]);
    expect(mirror.search("   ")).toEqual([]);
  });
});

describe("Mirror.organize, item and markRead", () => {
  it("updates title and visual look, clears stamp, and reconciles cleanly on re-push", () => {
    const mirror = makeMirror();
    mirror.push({
      machine: "work-mac",
      id: "old-chat",
      summary: { id: "old-chat", title: "Old", updated: 500, sort_at: 500, unread_at: 600, read_at: 400 },
      detail: { id: "old-chat", title: "Old", updated: 500, sort_at: 500, unread_at: 600, read_at: 400 },
      stamp: "orig-stamp",
      first: true,
      items: [
        { id: "i1", ord: 1, kind: "user", text: "hello" },
        { id: "i2", ord: 2, kind: "agent", text: "world" },
      ],
    });

    // Rename and set visual look
    expect(mirror.organize("old-chat", { title: "Renamed", shape: "nuage", color: "#2BA159" })).toBe(true);
    expect(mirror.manifest("work-mac")["old-chat"]).toBe("");
    const summaries = mirror.allSummaries();
    expect(summaries.get("old-chat")).toMatchObject({ id: "old-chat", title: "Renamed", shape: "nuage", color: "#2BA159" });
    const page = mirror.page("old-chat", null, null)!;
    expect(page.session).toMatchObject({ title: "Renamed", shape: "nuage", color: "#2BA159", offline: true, can_send: false });

    // Unknown session returns false
    expect(mirror.organize("missing", { title: "Nope" })).toBe(false);

    // Item lookup and markRead
    expect(mirror.item("old-chat", "i2")).toEqual({ id: "i2", ord: 2, kind: "agent", text: "world" });
    expect(mirror.item("old-chat", "nope")).toBeNull();
    expect(mirror.markRead("old-chat", 1500)).toEqual({ read_at: 1500, changed: true });

    // Subsequent metadata-only re-push (first: false, items: []) reconciles stamp without losing items
    const res = mirror.push({
      machine: "work-mac",
      id: "old-chat",
      summary: { id: "old-chat", title: "Live Title", updated: 500 },
      detail: { id: "old-chat", title: "Live Title", updated: 500 },
      stamp: "new-stamp",
      first: false,
      items: [],
    });
    expect(res).toEqual({ items: 2 });
    expect(mirror.manifest("work-mac")["old-chat"]).toBe("new-stamp");
    expect(mirror.allSummaries().get("old-chat")?.title).toBe("Live Title");
  });
});

describe("Mirror.page visible-turn pagination (app-bugs#335)", () => {
  it("loads a heavy tool-only session (442 raw items, 1 visible cited inbox) in a single page", () => {
    const mirror = makeMirror();
    const items: any[] = [{ id: "s0", ord: 0, kind: "inbox", cite: "Fix bug", sender: "lead", text: "" }];
    for (let i = 1; i <= 438; i += 1) {
      items.push({
        id: `s${i}`,
        ord: i * 4,
        kind: i % 6 === 0 ? "thought" : i % 19 === 0 ? "note" : "tool",
        text: "step",
        tool: i % 6 !== 0 && i % 19 !== 0 ? { name: "run_command", status: "done" } : undefined,
      });
    }
    items.push({ id: "s529a", ord: 2117, kind: "agent", text: "NO_REPLY" });
    items.push({ id: "s530", ord: 2120, kind: "inbox", sender: "peer", text: "sync check" });
    items.push({ id: "s531a", ord: 2125, kind: "agent", text: "NO_REPLY" });

    mirror.push({
      machine: "cloud",
      id: "heavy-1",
      summary: { id: "heavy-1", title: "Heavy", updated: 100 },
      detail: { id: "heavy-1", title: "Heavy" },
      stamp: "1",
      first: true,
      items,
    });

    const p1 = mirror.page("heavy-1", 80, null)!;
    expect(p1.has_older).toBe(false);
    expect(p1.oldest_id).toBe("s0");
    expect(p1.session.items.length).toBe(442);

    // limit=1 stays a lightweight 1-item metadata probe
    const probe = mirror.page("heavy-1", 1, null)!;
    expect(probe.has_older).toBe(true);
    expect(probe.session.items.map((x: any) => x.id)).toEqual(["s531a"]);
  });

  it("paginates multi-turn heavy sessions seamlessly across before cursors and respects raw cap", () => {
    const mirror = makeMirror();
    const items: any[] = [];
    let ord = 0;
    // 3 visible turns with heavy tools + 1 interleaved silent NO_REPLY turn
    for (let t = 1; t <= 3; t += 1) {
      items.push({ id: `u${t}`, ord: ord++, kind: "user", text: `Prompt ${t}` });
      for (let k = 0; k < 25; k += 1) {
        items.push({ id: `t${t}_${k}`, ord: ord++, kind: "tool", tool: { name: "read_file", status: "done" } });
      }
      items.push({ id: `a${t}`, ord: ord++, kind: "agent", text: `Answer ${t}` });
      if (t === 2) {
        items.push({ id: "si1", ord: ord++, kind: "inbox", sender: "bot", text: "ping" });
        for (let k = 0; k < 15; k += 1) {
          items.push({ id: `st_${k}`, ord: ord++, kind: "tool", tool: { name: "read_file", status: "done" } });
        }
        items.push({ id: "sa1", ord: ord++, kind: "agent", text: "NO_REPLY" });
      }
    }

    mirror.push({
      machine: "cloud",
      id: "multi-1",
      summary: { id: "multi-1", title: "Multi", updated: 200 },
      detail: { id: "multi-1", title: "Multi" },
      stamp: "1",
      first: true,
      items,
    });

    // Walk backward with limit=2: every page keeps full turns and concatenates cleanly
    const collected: string[] = [];
    let before: string | null = null;
    let guard = 0;
    while (guard++ < 10) {
      const p: any = mirror.page("multi-1", 2, before)!;
      collected.unshift(...p.session.items.map((x: any) => x.id));
      if (!p.has_older) break;
      before = p.oldest_id;
    }
    expect(collected).toEqual(items.map((x) => x.id));

    // Extreme 1,900-tool single turn caps each page at 800 raw items and pages cleanly to the start
    const giant: any[] = [{ id: "g_u", ord: 0, kind: "user", text: "huge task" }];
    for (let i = 1; i <= 1900; i += 1) {
      giant.push({ id: `g_${i}`, ord: i, kind: "tool", tool: { name: "run_command", status: "done" } });
    }
    giant.push({ id: "g_a", ord: 1901, kind: "agent", text: "done" });
    mirror.push({
      machine: "cloud",
      id: "giant-1",
      summary: { id: "giant-1", title: "Giant", updated: 300 },
      detail: { id: "giant-1", title: "Giant" },
      stamp: "1",
      first: true,
      items: giant,
    });

    const g1 = mirror.page("giant-1", 80, null)!;
    expect(g1.session.items.length).toBe(800);
    expect(g1.has_older).toBe(true);
    const g2 = mirror.page("giant-1", 80, g1.oldest_id)!;
    expect(g2.session.items.length).toBe(800);
    expect(g2.has_older).toBe(true);
    const g3 = mirror.page("giant-1", 80, g2.oldest_id)!;
    expect(g3.session.items.length).toBe(302);
    expect(g3.has_older).toBe(false);
    expect([...g3.session.items, ...g2.session.items, ...g1.session.items].map((x: any) => x.id))
      .toEqual(giant.map((x) => x.id));
  });

  it("treats cited inbox items as visible page items and indexes cited text in search", () => {
    const mirror = makeMirror();
    mirror.push({
      machine: "cloud",
      id: "cite-sess-1",
      summary: { id: "cite-sess-1", title: "Cite Worker", updated: 500 },
      detail: { id: "cite-sess-1", title: "Cite Worker" },
      stamp: "1",
      first: true,
      items: [
        { id: "s0", ord: 0, kind: "inbox", sender: "lead", cite: "把蓝泡泡统一渲染做好", text: "先改 app.js", ts: 490 },
        { id: "s1", ord: 1, kind: "agent", text: "好的，这就处理", ts: 500 },
      ],
    });
    const page: any = mirror.page("cite-sess-1", 2, null);
    expect(page.session.items.map((x: any) => x.id)).toEqual(["s0", "s1"]);
    const hits = mirror.search("蓝泡泡统一渲染", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe("cite-sess-1");
    expect(hits[0].snippet).toContain("蓝泡泡统一渲染");
  });
});

describe("Mirror cost and write-amplification regression", () => {
  it("bypasses mirror_stage on single-batch pushes, supports incremental removed_ids, and caches item_count", () => {
    const db = new DatabaseSync(":memory:");
    const queries: string[] = [];
    let totalRowChanges = 0;
    const sql = {
      exec(query: string, ...bindings: any[]) {
        queries.push(query);
        if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
        const statement = db.prepare(query);
        if (/^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query)) {
          return { toArray: () => statement.all(...bindings) as any[] };
        }
        const info = statement.run(...bindings);
        totalRowChanges += Number(info.changes) || 0;
        return { toArray: () => [] };
      },
    };
    const mirror = new Mirror(sql);

    // Seed 200 items in a single batch (simulating initial upload).
    const initial = Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, ord: i, kind: "agent", text: `msg ${i}` }));
    queries.length = 0;
    const res1 = mirror.push({
      machine: "cloud", id: "sess-1", summary: { id: "sess-1", updated: 10 }, detail: { id: "sess-1" },
      upload_id: "u1", batch: 0, base_version: 0, stamp: "st1", first: true, items: initial,
    });
    expect(res1).toEqual({ items: 200 });
    expect(queries.some((q) => q.includes("mirror_stage"))).toBe(false);
    expect(mirror.counts("cloud")).toEqual({ "sess-1": 200 });

    // Incremental update: 1 transient item removed + 2 items added/updated -> NO mirror_stage, NO full rewrite.
    queries.length = 0;
    totalRowChanges = 0;
    const res2 = mirror.push({
      machine: "cloud", id: "sess-1", summary: { id: "sess-1", updated: 20 }, detail: { id: "sess-1" },
      upload_id: "u2", batch: 0, base_version: 1, stamp: "st2", first: false,
      items: [
        { id: "s199", ord: 199, kind: "agent", text: "updated 199" },
        { id: "s200", ord: 200, kind: "agent", text: "new 200" },
      ],
      removed_ids: ["s198"],
    });
    expect(res2).toEqual({ items: 200 });
    expect(queries.some((q) => q.includes("mirror_stage"))).toBe(false);
    // 1 mirror_uploads + 1 legacy_reset + 1 mirror_versions + 1 deleted item + 2 upserted items + 1 sessions = 7 row writes!
    expect(totalRowChanges).toBeLessThanOrEqual(10);
    expect(mirror.item("sess-1", "s198")).toBeNull();
    expect(mirror.item("sess-1", "s199")?.text).toBe("updated 199");
    expect(mirror.item("sess-1", "s200")?.text).toBe("new 200");
    expect(mirror.counts("cloud")).toEqual({ "sess-1": 200 });

    // Legacy rows with item_count = -1 backfill once on counts(), then read only from sessions (never scanning items).
    db.exec("UPDATE sessions SET item_count = -1 WHERE id = 'sess-1'");
    expect(mirror.counts("cloud")).toEqual({ "sess-1": 200 });
    queries.length = 0;
    expect(mirror.counts("cloud")).toEqual({ "sess-1": 200 });
    expect(queries.some((q) => /\bFROM\s+items\b/i.test(q))).toBe(false);

    // Rollback to older Hub: older Hub appends a 201st item and bumps mirror_versions without updating item_count/item_count_version.
    db.exec("INSERT INTO items (session, id, ord, body) VALUES ('sess-1', 'old-hub-item', 201, '{}')");
    db.exec("UPDATE mirror_versions SET version = version + 1 WHERE machine = 'cloud' AND session = 'sess-1'");
    db.exec("UPDATE sessions SET stamp = 'old-hub-stamp' WHERE id = 'sess-1'");
    expect(mirror.counts("cloud")).toEqual({ "sess-1": 201 });
    queries.length = 0;
    expect(mirror.counts("cloud")).toEqual({ "sess-1": 201 });
    expect(queries.some((q) => /\bFROM\s+items\b/i.test(q))).toBe(false);

    // Non-final batch with removed_ids must be rejected even on direct push().
    expect(mirror.push({
      machine: "cloud", id: "sess-1", summary: {}, detail: {},
      upload_id: "u-bad", batch: 0, base_version: 3, stamp: "", first: false,
      items: [], removed_ids: ["old-hub-item"],
    })).toBeNull();
  });

  it("handles 850-session manifest and incremental ticks with minimal SQLite row writes and zero items full-scans", () => {
    const db = new DatabaseSync(":memory:");
    let changes = 0;
    const sql = {
      exec(query: string, ...bindings: any[]) {
        if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
        const statement = db.prepare(query);
        if (/^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query)) {
          return { toArray: () => statement.all(...bindings) as any[] };
        }
        const info = statement.run(...bindings);
        changes += Number(info.changes) || 0;
        return { toArray: () => [] };
      },
    };
    const mirror = new Mirror(sql);
    // Seed 850 sessions × 20 items each = 17,000 items.
    db.exec("BEGIN");
    const insSess = db.prepare("INSERT INTO sessions (id, machine, summary, detail, archived, worker, sort, stamp, item_count, item_count_version) VALUES (?, 'cloud', '{}', '{}', 0, 0, ?, ?, 20, 0)");
    const insItem = db.prepare("INSERT INTO items (session, id, ord, body) VALUES (?, ?, ?, '{}')");
    for (let s = 0; s < 850; s++) {
      const sid = `s-${s}`;
      insSess.run(sid, s, `st-${s}`);
      for (let i = 0; i < 20; i++) insItem.run(sid, `i-${i}`, i);
    }
    db.exec("COMMIT");

    // 1) Manifest read across 850 sessions does NOT touch the items table.
    const counts = mirror.counts("cloud");
    expect(Object.keys(counts)).toHaveLength(850);
    expect(counts["s-0"]).toBe(20);
    const plan = db.prepare(
      "EXPLAIN QUERY PLAN SELECT s.id, s.item_count, s.item_count_version, coalesce(v.version, 0) AS cur_version FROM sessions s LEFT JOIN mirror_versions v ON v.machine = s.machine AND v.session = s.id WHERE s.machine = ?",
    ).all("cloud");
    expect(JSON.stringify(plan)).not.toContain("items");

    // 2) Simulated 10-min tick: 9 active sessions each drop 1 transient item and append 2 items.
    changes = 0;
    for (let s = 0; s < 9; s++) {
      mirror.push({
        machine: "cloud", id: `s-${s}`, summary: { id: `s-${s}`, updated: 1000 }, detail: { id: `s-${s}` },
        upload_id: `u-${s}`, batch: 0, base_version: 0, stamp: `st-${s}-v2`, first: false,
        items: [{ id: "i-20", ord: 20, text: "a" }, { id: "i-21", ord: 21, text: "b" }],
        removed_ids: ["i-19"],
      });
    }
    // 9 sessions × ~7 row writes = ~63 writes (vs 9 × (20×6) ≈ 1,080+ writes with whole + mirror_stage).
    expect(changes).toBeLessThan(90);
  });
});
