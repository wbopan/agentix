import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { setup, wait } from "./cli-fixture";

it.each(["fresh", "restored", "queued"])("preserves AGY delivery mode across adoption (%s)", async mode => {
  const f = setup();
  const { e, sessionId } = await f.engine(mode !== "queued", { FAKE_SLOW_MS: mode === "queued" ? "1800" : "20000" }, "agy");
  const dir = join(f.home, ".gemini/antigravity-cli");
  mkdirSync(join(dir, "conversations"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ queuedMessages: "send-immediately" }));
  const db = new DatabaseSync(join(dir, "conversations", sessionId + ".db"));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  db.exec("INSERT INTO steps VALUES (0,14,3,X'9a010412026869'), (1,15,3,X'')");
  db.close();
  const pending = e.call("session/prompt", { sessionId, prompt: [{ text: "SLOW" }] }).catch(String);
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  await vi.waitFor(() => expect(calls().at(-1).method).toBe("session/prompt"), wait);
  e.detach();
  await pending;
  const path = join(f.state, "pending.json");
  if (mode === "restored") {
    writeFileSync(path, JSON.stringify({ [sessionId]: [{ id: "live1", kind: "user", text: "next",
      queued: true, steer: true, behind: true, ts: Date.now() / 1000, ord: 2e9, live: true,
      _queue: [{ type: "text", text: "next" }] }] }));
  }
  const { post } = await f.runner();
  if (mode !== "restored") {
    const res = await post("/v1/sessions/" + sessionId + "/messages", { text: "next", invert: mode === "queued" });
    expect(res.status, f.output()).toBe(202);
    if (mode === "queued") expect(await res.json()).toMatchObject({ item: { queued: true } });
  }
  await vi.waitFor(() => expect(calls().filter(c => c.method === "session/prompt"), f.output()).toHaveLength(2), wait);
  const events = calls().map(c => c.method).filter(m => ["session/prompt", "finished", "session/cancel"].includes(m));
  const expected = mode === "queued" ? ["session/prompt", "finished", "session/prompt"] : ["session/prompt", "session/prompt"];
  expect(events.slice(0, expected.length)).toEqual(expected);
  expect(events).not.toContain("session/cancel");
  await vi.waitFor(() => expect(readFileSync(path, "utf8")).not.toContain("_queue"), wait);
  expect(calls().filter(c => JSON.stringify(c.params.prompt || []).includes("next"))).toHaveLength(1);
});
