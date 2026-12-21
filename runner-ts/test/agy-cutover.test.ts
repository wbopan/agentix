import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { ANSWERED_AFTER } from "../src/transcript/session";
import { setup, wait } from "./cli-fixture";

it.each(["fresh", "restored", "queued", "mixed", "stale", "progress", "receipts", "overlap"])("preserves AGY delivery mode across adoption (%s)", async mode => {
  const f = setup();
  const stale = mode === "stale" || mode === "progress";
  const active = mode === "queued" || mode === "mixed" || stale;
  const { e, sessionId } = await f.engine(!active, { FAKE_SLOW_MS: active ? "2000" : mode === "overlap" ? "14500" : "20000" }, "agy");
  const dir = join(f.home, ".gemini/antigravity-cli");
  mkdirSync(join(dir, "conversations"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ queuedMessages: "send-immediately" }));
  function writeHistory() {
    const db = new DatabaseSync(join(dir, "conversations", sessionId + ".db"));
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
    db.exec("INSERT INTO steps VALUES (0,14,3,X'9a010412026869'), (1,15,3,X'')");
    if (!active || stale) {
      // An open run_command followed by a completed planner step, with protobuf timestamps.
      const timestamp = (t: number): number[] => t < 128 ? [t] : [(t & 127) | 128, ...timestamp(t >>> 7)];
      const now = Math.floor(Date.now() / 1000);
      const insert = db.prepare("INSERT OR REPLACE INTO steps VALUES (?,?,?,?)");
      insert.run(1, 132, 1, Buffer.from([42, 23, 10, 6, 8, ...timestamp(now), 34, 13, 18, 11, ...Buffer.from("run_command")]));
      const ended = stale ? (now - 15) * 1000 : Date.now();
      const end = [8, ...timestamp(Math.floor(ended / 1000)), 16, ...timestamp((ended % 1000) * 1e6)];
      insert.run(2, 15, 3, Buffer.from([42, 2 + end.length, 66, end.length, ...end, 162, 1, 6, 10, 4, ...Buffer.from("done")]));
    }
    db.close();
  }
  if (stale) {
    writeHistory();
    // The transcript must predate the adopted prompt. Its sub-millisecond
    // mtime can otherwise land after the host's millisecond start timestamp.
    const before = new Date(Date.now() - 1000);
    utimesSync(join(dir, "conversations", sessionId + ".db"), before, before);
  }
  const first = active && !stale ? "SLOW" : "PARKED";
  const pending = e.call("session/prompt", { sessionId, prompt: [{ text: first }] }).catch(String);
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  await vi.waitFor(() => expect(calls().at(-1).method).toBe("session/prompt"), wait);
  e.detach();
  await pending;
  if (!stale) writeHistory();
  if (!active) await delay(ANSWERED_AFTER * 1000);
  const path = join(f.state, "pending.json");
  if (mode === "progress") {
    // A background tool progresses while the foreground prompt has no transcript step yet.
    const db = new DatabaseSync(join(dir, "conversations", sessionId + ".db"));
    db.exec("UPDATE steps SET step_payload=CAST(step_payload || X'900301' AS BLOB) WHERE idx=1");
    db.close();
    writeFileSync(path, JSON.stringify({ [sessionId]: [{ id: "live1", kind: "user", text: first,
      base: 1, ts: Date.now() / 1000, ord: 2e9, live: true }] }));
  }
  if (mode === "restored") {
    writeFileSync(path, JSON.stringify({ [sessionId]: [{ id: "live1", kind: "user", text: "next",
      queued: true, steer: true, behind: true, ts: Date.now() / 1000, ord: 2e9, live: true,
      _queue: [{ type: "text", text: "next" }] }] }));
  }
  const { post, child, base } = await f.runner();
  const url = "/v1/sessions/" + sessionId;
  const send = (text: string, invert = false) => post(url + "/messages", { text, invert });
  const eventsOf = () => calls().filter(c => ["finished", "session/prompt"].includes(c.method))
    .map(c => c.method === "finished" ? "done" : c.params.prompt[0].text.split("\n")[0]);
  if (mode === "mixed" || stale) {
    if (stale) expect(await (await fetch(base + url)).json()).toMatchObject({
      session: { working: true, background: false, background_tasks: [{ kind: "task" }] },
    });
    for (const text of ["second", "third"]) expect(await (await send(text, true)).json()).toMatchObject({ item: { queued: true } });
    const immediateRes = await send("interrupt");
    expect(immediateRes.status).toBe(202);
    expect((await immediateRes.json() as { item?: { queued?: boolean } }).item?.queued).not.toBe(true);
    await vi.waitFor(() => expect(eventsOf()).toEqual([first, "interrupt", "done", "done", "second", "done", "third", "done"]), wait);
    return;
  }
  if (mode === "overlap") {
    expect((await send("busy2")).status).toBe(202);
    await vi.waitFor(() => expect(eventsOf()).toEqual(["PARKED", "busy2"]), wait);
    expect(await (await send("second", true)).json()).toMatchObject({ item: { queued: true } });
    child.kill("SIGUSR1");
    await vi.waitFor(() => expect(child.exitCode).toBe(0), wait);
    const next = await f.runner();
    const messages = url + "/messages";
    expect(await (await next.post(messages, { text: "third", invert: true })).json()).toMatchObject({ item: { queued: true } });
    expect((await next.post(messages, { text: "interrupt" })).status).toBe(202);
    await vi.waitFor(() => expect(eventsOf()).toEqual([
      "PARKED", "busy2", "interrupt", "done", "done", "done", "second", "done", "third", "done",
    ]), wait);
    return;
  }
  if (mode === "receipts") {
    expect((await (await fetch(base + url)).json())).toMatchObject({ session: { working: false, background: true } });
    process.kill(e.hostPid!, "SIGSTOP");
    try {
      expect((await send("alpha")).status).toBe(202);
      expect((await send("bravo")).status).toBe(202);
      await vi.waitFor(() => expect(readFileSync(path, "utf8")).toContain("_delivery"), wait);
      child.kill("SIGUSR1");
      await vi.waitFor(() => expect(child.exitCode).toBe(0), wait);
    } finally { process.kill(e.hostPid!, "SIGCONT"); }
    await vi.waitFor(() => expect(eventsOf()).toContain("alpha"), wait);
    await f.runner();
    await vi.waitFor(() => expect(readFileSync(path, "utf8")).not.toContain("_queue"), wait);
    await vi.waitFor(() => expect(eventsOf().filter(x => x !== "done")).toEqual(["PARKED", "alpha", "bravo"]), wait);
    return;
  }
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
