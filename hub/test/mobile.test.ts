import { expect, it, vi } from "vitest";
import { ValidatedSessionList } from "@agentix/protocol";
import { testHub } from "./node-host";
import { seedHistory } from "./history-fixtures";

async function setup() {
  const { base, hub, token } = await testHub();
  const get = (path: string, etag?: string) => fetch(base + path, {
    headers: { Authorization: "Bearer " + token, ...(etag && { "If-None-Match": etag }) },
    signal: AbortSignal.timeout(5000),
  });
  hub.board.sql.exec(`INSERT INTO agents(name,token,channel,session_id,machine,cwd,engine,model,delivered,created,pin)
    VALUES ('alpha','example','alpha','chat','local','~','codex','default',0,1,'toplevel')`);
  return { hub, get };
}

it("validates only the requested directory and still sends current pins and cursor", async () => {
  const { hub, get } = await setup();
  const list = "/v1/sessions?v=2";
  const legacy = await (await get(list)).json();
  expect(legacy).not.toHaveProperty("directory_version");
  expect(legacy.agents.chat).toBe("alpha");
  const read = async (version: string) => ValidatedSessionList.parse(
    await (await get(list + "&directory=" + version)).json());
  const first = await read("new");
  expect(first.agents).toEqual(legacy.agents);
  expect(first.archived_sessions).toEqual([]);
  hub.board.sql.exec("UPDATE agents SET pin_folded=1 WHERE name='alpha'");
  hub.events.emit({ type: "pins" });
  const next = await read(first.directory_version);
  expect(next).not.toHaveProperty("agents");
  expect(next).not.toHaveProperty("archived_sessions");
  expect(next.seq).toBeGreaterThan(first.seq);
  expect(next.sessions[0].pin_folded).toBe(true);
  hub.board.sql.exec("UPDATE agents SET archived_at=123 WHERE name='alpha'");
  const archived = await read(first.directory_version);
  expect(archived.archived_sessions).toEqual(["chat"]);
  expect(archived.agents).toEqual(first.agents);
  hub.board.sql.exec("UPDATE agents SET session_id='other' WHERE name='alpha'");
  expect((await read(archived.directory_version)).agents).toEqual({ other: "alpha" });
});

it("returns bodyless conditional hits, times them and invalidates the projected directory", async () => {
  const { get, hub } = await setup();
  const mentions = "/api/agents?view=mentions";
  const [projected] = await (await get(mentions)).json();
  expect(projected.name).toBe("alpha");
  expect(projected).not.toHaveProperty("token");
  expect(projected).not.toHaveProperty("cwd");
  for (const path of [mentions, "/v1/sessions/chat/overview"]) {
    const original = await get(path);
    expect(original.status).toBe(200);
    await original.json();
    const tag = original.headers.get("etag")!;
    expect(tag).toMatch(/^W\//);
    const hit = await get(path, tag);
    expect(hit.status).toBe(304);
    expect(hit.headers.get("server-timing")).toMatch(/^hub;dur=\d+\.\d$/);
    expect(hit.headers.get("etag")).toBe(tag);
    expect(await hit.text()).toBe("");
    if (path === mentions) {
      hub.board.sql.exec("UPDATE agents SET display_name='Changed' WHERE name='alpha'");
      expect((await (await get(path, tag)).json())[0].display_name).toBe("Changed");
    }
  }
});

it("marks replay completion for mobile even on empty replay and reset", async () => {
  const { get, hub } = await setup();
  const boot = hub.events.boot();
  const since = hub.events.head();
  async function replay(cursor: string) {
    const response = await get(`/v1/events?since=${since}&boot=${cursor}&resume=1`);
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes(": caught-up")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader.cancel();
    return text;
  }
  expect(await replay(boot)).toBe(": caught-up\n\n");
  hub.events.emit({ type: "items", session: "chat" });
  expect(await replay(boot)).toMatch(/"items".*\n\n: caught-up/);
  expect(await replay("previous")).toMatch(/"reset".*\n\n: caught-up/);
});

it("joins a short first page and older page without losing or duplicating items", async () => {
  const { get, hub } = await setup();
  const items = Array.from({ length: 100 }, (_, ord) => ({ id: "s" + ord, ord, kind: "user", text: "hello" }));
  seedHistory(hub.board.sql, { id: "chat", machine: "local", summary: { id: "chat" }, detail: { id: "chat" }, items });
  const first = await (await get("/v1/sessions/chat?limit=20")).json();
  expect(first.has_older).toBe(true);
  expect(first.oldest_id).toBe("s80");
  const older = await (await get("/v1/sessions/chat?limit=80&before=" + first.oldest_id)).json();
  expect(older.has_older).toBe(false);
  expect([...older.session.items, ...first.session.items]).toEqual(items);
});

it("reads only pinned history for the sidebar and keeps unpinned agents in the directory", async () => {
  const { hub, get } = await setup();
  hub.board.sql.exec(`INSERT INTO agents(name,token,channel,session_id,machine,cwd,engine,model,delivered,created,pin)
    VALUES ('beta','other','beta','other','local','~','codex','default',0,2,'none')`);
  for (const id of ["chat", "other"]) {
    seedHistory(hub.board.sql, { id, machine: "local", summary: { id, title: "Imported " + id }, detail: { id }, items: [] });
  }
  const all = vi.spyOn(hub.archive, "allSummaries");
  const list = await (await get("/v1/sessions")).json();
  expect(list.sessions.map((row: { title: string }) => row.title)).toEqual(["Imported chat"]);
  expect(list.agents).toEqual({ chat: "alpha", other: "beta" });
  expect(all).not.toHaveBeenCalled();
});

it("projects mention rows without constructing the full agent list", async () => {
  const { hub, get } = await setup();
  hub.board.sql.exec("INSERT INTO retired(session,machine,at,agent) VALUES ('old','local',10,'alpha')");
  hub.board.sql.exec(`INSERT INTO steps(agent,step,role,text,ts) VALUES
    ('alpha',1,'assistant','answer',1200), ('alpha',2,'user','input',2400)`);
  const full = vi.spyOn(hub.board, "list");
  const rows = await (await get("/api/agents?view=mentions")).json();
  expect(rows).toEqual([{
    name: "alpha", display_name: "", brief_title: "", session_id: "chat", pin: "toplevel",
    retired: ["old"], spawned_by: null, last_work: 1.2, archived_at: 0, state: "offline",
  }]);
  expect(full).not.toHaveBeenCalled();
});
