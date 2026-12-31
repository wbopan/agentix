import { describe, expect, it } from "vitest";
import { testHub } from "./node-host";
import { seedHistory } from "./history-fixtures";
import type { Row } from "../src/board";
import { search } from "../src/board/search";

describe("Search in imported sessions", () => {
  it("finds matching user and agent messages across ALL chats (flat peers), skipping tool noise", async () => {
    const { hub } = await testHub();
    const { board } = hub;
    seedHistory(board.sql, {
      machine: "m1",
      id: "chat-a",
      summary: { id: "chat-a", title: "Deploy Notes", updated: 500 },
      detail: { id: "chat-a" },
      stamp: "1",
      items: [
        { id: "1", ord: 1, kind: "user", ts: 410, text: "怎么排查 Cloudflare 缓存超时" },
        { id: "2", ord: 2, kind: "tool", ts: 420, text: "Cloudflare 缓存超时 raw tool dump" },
        { id: "3", ord: 3, kind: "agent", ts: 430, text: "先看 Cloudflare 缓存超时时的响应头和回源日志" },
      ],
    });
    seedHistory(board.sql, {
      machine: "m1",
      id: "chat-archived",
      summary: { id: "chat-archived", title: "Old Cloudflare Debug", updated: 300 },
      detail: { id: "chat-archived" },
      stamp: "1",
      items: [
        { id: "1", ord: 1, kind: "agent", ts: 290, text: "当时也是 Cloudflare 缓存超时导致的" },
      ],
    });
    seedHistory(board.sql, {
      machine: "m1",
      id: "worker-1",
      summary: { id: "worker-1", title: "Flat Peer", updated: 900 },
      detail: { id: "worker-1" },
      stamp: "1",
      items: [
        { id: "1", ord: 1, kind: "agent", ts: 890, text: "Cloudflare 缓存超时 worker hit" },
      ],
    });

    const hits: Row[] = await search(board, { q: "cloudflare 缓存超时", limit: 10 }, new AbortController().signal);
    expect(hits.map((h) => h.id)).toEqual(["worker-1", "chat-a", "chat-archived"]);
    expect(hits[1].title).toBe("Deploy Notes");
    expect(hits[1].ts).toBe(430);
    expect(hits[1].snippet).toContain("响应头");
    const older: Row[] = await search(board, { q: "cloudflare 缓存超时", before: 400 }, new AbortController().signal);
    expect(older.map(h => h.id)).toEqual(["chat-archived"]);
  });

  it("finds a conversation by its title before message matches, archived ones included", async () => {
    const { hub } = await testHub();
    const { board } = hub;
    const seed = (id: string, title: string, updated: number, text: string) => seedHistory(board.sql, {
      machine: "m1", id, archived: id === "titled", summary: { id, title, updated, preview: text }, detail: { id },
      items: [{ id: "1", ord: 1, kind: "agent", ts: updated, text }],
    });
    seed("body-only", "Something Else", 900, "we talked about the release train");
    seed("titled", "Release Train Notes", 100, "nothing here");
    const hits: Row[] = await search(board, { q: "release train", limit: 10 }, new AbortController().signal);
    expect(hits.map((h) => h.id)).toEqual(["titled", "body-only"]);
    expect(hits[0]).toMatchObject({ source: "title", id: "titled", title: "Release Train Notes", snippet: "nothing here", ts: 100 });
    const others: Row[] = await search(board, { q: "train release" }, new AbortController().signal,
      { name: "reader", session_id: "titled" });
    expect(others.map(h => h.id)).toEqual(["body-only"]);
  });

  it("ignores tool-only matches and handles empty queries", async () => {
    const { hub } = await testHub();
    const { board } = hub;
    seedHistory(board.sql, {
      machine: "m1",
      id: "chat-tool",
      summary: { id: "chat-tool", title: "Tool Chat", updated: 100 },
      detail: { id: "chat-tool" },
      stamp: "1",
      items: [
        { id: "1", ord: 1, kind: "tool", ts: 90, text: "unique-secret-token-xyz" },
      ],
    });
    expect(await search(board, { q: "unique-secret-token-xyz" }, new AbortController().signal)).toEqual([]);
    expect(await search(board, { q: "   " }, new AbortController().signal)).toEqual([]);
  });
});

describe("ArchivedSessions.organize, item and markRead", () => {
  it("updates title and visual look without altering the original transcript", async () => {
    const { hub } = await testHub();
    const { archive, board } = hub;
    seedHistory(board.sql, {
      machine: "work-mac",
      id: "old-chat",
      summary: { id: "old-chat", title: "Old", updated: 500, sort_at: 500, unread_at: 600, read_at: 400 },
      detail: { id: "old-chat", title: "Old", updated: 500, sort_at: 500, unread_at: 600, read_at: 400 },
      stamp: "orig-stamp",
      items: [
        { id: "i1", ord: 1, kind: "user", text: "hello" },
        { id: "i2", ord: 2, kind: "agent", text: "world" },
      ],
    });

    // Rename and set visual look
    expect(archive.organize("old-chat", { title: "Renamed", shape: "nuage", color: "#2BA159" })).toBe(true);
    const summaries = archive.allSummaries();
    expect(summaries.get("old-chat")).toMatchObject({ id: "old-chat", title: "Renamed", shape: "nuage", color: "#2BA159" });
    const page = archive.page("old-chat", null, null)!;
    expect(page.session).toMatchObject({ title: "Renamed", shape: "nuage", color: "#2BA159", offline: true, can_send: false });

    // Unknown session returns false
    expect(archive.organize("missing", { title: "Nope" })).toBe(false);

    // Item lookup and markRead
    expect(archive.item("old-chat", "i2")).toEqual({ id: "i2", ord: 2, kind: "agent", text: "world" });
    expect(archive.item("old-chat", "nope")).toBeNull();
    expect(archive.markRead("old-chat", 1500)).toEqual({ read_at: 1500, changed: true });
    expect(archive.sessionItems("old-chat")).toEqual(page.session.items);
    expect(board.one("SELECT stamp FROM sessions WHERE id='old-chat'")?.stamp).toBe("orig-stamp");
  });
});

describe("ArchivedSessions.page visible-turn pagination (app-bugs#335)", () => {
  it("loads a heavy tool-only session (442 raw items, 1 visible cited inbox) in a single page", async () => {
    const { hub } = await testHub();
    const { archive, board } = hub;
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

    seedHistory(board.sql, {
      machine: "cloud",
      id: "heavy-1",
      summary: { id: "heavy-1", title: "Heavy", updated: 100 },
      detail: { id: "heavy-1", title: "Heavy" },
      stamp: "1",
      items,
    });

    const p1 = archive.page("heavy-1", 80, null)!;
    expect(p1.has_older).toBe(false);
    expect(p1.oldest_id).toBe("s0");
    expect(p1.session.items.length).toBe(442);

    // limit=1 stays a lightweight 1-item metadata probe
    const probe = archive.page("heavy-1", 1, null)!;
    expect(probe.has_older).toBe(true);
    expect(probe.session.items.map((x: any) => x.id)).toEqual(["s531a"]);
  });

  it("paginates multi-turn heavy sessions seamlessly across before cursors and respects raw cap", async () => {
    const { hub } = await testHub();
    const { archive, board } = hub;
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

    seedHistory(board.sql, {
      machine: "cloud",
      id: "multi-1",
      summary: { id: "multi-1", title: "Multi", updated: 200 },
      detail: { id: "multi-1", title: "Multi" },
      stamp: "1",
      items,
    });

    // Walk backward with limit=2: every page keeps full turns and concatenates cleanly
    const collected: string[] = [];
    let before: string | null = null;
    let guard = 0;
    while (guard++ < 10) {
      const p: any = archive.page("multi-1", 2, before)!;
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
    seedHistory(board.sql, {
      machine: "cloud",
      id: "giant-1",
      summary: { id: "giant-1", title: "Giant", updated: 300 },
      detail: { id: "giant-1", title: "Giant" },
      stamp: "1",
      items: giant,
    });

    const g1 = archive.page("giant-1", 80, null)!;
    expect(g1.session.items.length).toBe(800);
    expect(g1.has_older).toBe(true);
    const g2 = archive.page("giant-1", 80, g1.oldest_id)!;
    expect(g2.session.items.length).toBe(800);
    expect(g2.has_older).toBe(true);
    const g3 = archive.page("giant-1", 80, g2.oldest_id)!;
    expect(g3.session.items.length).toBe(302);
    expect(g3.has_older).toBe(false);
    expect([...g3.session.items, ...g2.session.items, ...g1.session.items].map((x: any) => x.id))
      .toEqual(giant.map((x) => x.id));
  });

  it("treats cited inbox items as visible page items and indexes cited text in search", async () => {
    const { hub } = await testHub();
    const { archive, board } = hub;
    seedHistory(board.sql, {
      machine: "cloud",
      id: "cite-sess-1",
      summary: { id: "cite-sess-1", title: "Cite Worker", updated: 500 },
      detail: { id: "cite-sess-1", title: "Cite Worker" },
      stamp: "1",
      items: [
        { id: "s0", ord: 0, kind: "inbox", sender: "lead", cite: "把蓝泡泡统一渲染做好", text: "先改 app.js", ts: 490 },
        { id: "s1", ord: 1, kind: "agent", text: "好的，这就处理", ts: 500 },
      ],
    });
    const page: any = archive.page("cite-sess-1", 2, null);
    expect(page.session.items.map((x: any) => x.id)).toEqual(["s0", "s1"]);
    const hits: Row[] = await search(board, { q: "蓝泡泡统一渲染", limit: 10 }, new AbortController().signal);
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe("cite-sess-1");
    expect(hits[0].snippet).toContain("蓝泡泡统一渲染");
  });
});

it("refuses retired state and transcript routes without changing imported data", async () => {
  const { hub, base, token } = await testHub();
  const headers = { Authorization: "Bearer " + token };
  const original = { id: "old", ord: 1, kind: "agent", text: "saved" };
  seedHistory(hub.board.sql, { machine: "m", id: "s", summary: {}, detail: { id: "s" }, items: [original] });
  for (const path of ["/sync/manifest", "/sync/census", "/state/m/", "/state/m/conv/s"]) {
    expect((await fetch(base + path + "?machine=m", { headers })).status).toBe(404);
  }
  const body = JSON.stringify({ machine: "m", id: "s", first: true, stamp: "new", summary: {}, detail: {}, items: [] });
  for (const path of ["/sync/session", "/sync/session-delta"]) {
    expect((await fetch(base + path + "?machine=m", { method: "POST", headers, body })).status).toBe(404);
  }
  const page = await fetch(base + "/v1/sessions/s", { headers });
  expect(page.status).toBe(200);
  expect(await page.json()).toMatchObject({ session: { id: "s", offline: true, can_send: false, items: [original] } });
});
