import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { attach } from "../src/hub/local";
import { TestEngine } from "./local-engine";
import { start } from "../src/node";

async function drafts() {
  const data = mkdtempSync(join(tmpdir(), "drafts-"));
  const open = async () => {
    const host = start({ data, host: "127.0.0.1", port: 0, token: "test" });
    await once(host.server, "listening");
    return host;
  };
  let host = await open();
  onTestFinished(async () => {
    if (host.server.listening) await host.close();
    rmSync(data, { recursive: true, force: true });
  });
  for (const name of ["author", "peer"]) {
    host.hub.board.create(name, { machine: "local", path: "." }, { engine: "codex", model: "default" }, name);
    host.hub.board.sql.exec("UPDATE agents SET session_id=? WHERE name=?", name, name);
  }
  const post = (path: string, body: object, session = "author") =>
    fetch("http://127.0.0.1:" + (host.server.address() as { port: number }).port + path, {
      method: "POST", headers: { Authorization: "Bearer test", "Content-Type": "application/json", "X-Agentix-Session": session },
      body: JSON.stringify(body),
    });
  const call = async (name: string, args: object, session = "author") => {
    const response = await post("/mcp/test", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, session);
    expect(response.status).toBe(200);
    return (await response.json() as { result: { isError: boolean; content: { text: string }[] } }).result;
  };
  const create = async (fields: object = {}) => {
    const result = await call("post_widget", { text: "Please review", widget: {
      type: "draft", channel: "Email", recipient: "team@example.com", subject: "Old", body: "Original", ...fields,
    } });
    expect(result.isError, result.content[0].text).toBe(false);
    return result.content[0].text.match(/msg_\d+/)![0];
  };
  return {
    call, create,
    board: () => host.hub.board,
    deliver() {
      const engine = new TestEngine("local");
      attach(host.hub, engine);
      return engine;
    },
    request: (body: object) => post("/v1/drafts", body),
    queue: () => host.hub.board.all("SELECT agent,text,message_id FROM inbox ORDER BY id"),
    restart: async () => { await host.close(); host = await open(); },
  };
}

it("filters live decision and draft owners through the agents MCP tool", async () => {
  const f = await drafts();
  const list = async (status: string) => {
    const result = await f.call("agents", { status }, "peer");
    expect(result.isError, result.content[0].text).toBe(false);
    return result.content[0].text;
  };
  const result = await f.call("request_decision", {
    question: "Which venue?", options: [{ label: "Library" }, { label: "Cafe" }],
  });
  expect(result.isError, result.content[0].text).toBe(false);
  const id = result.content[0].text.match(/msg_\d+/)![0];
  expect(await list("needs_input")).toContain(`@author: needs_input, open_decision: ${id}`);
  expect(await list("idle")).not.toContain("@author:");
  expect((await f.call("close_decision", { message_id: id })).isError).toBe(false);
  expect(await list("needs_input")).not.toContain("@author:");
  const draft = await f.create();
  expect(await list("needs_input")).toContain("@author: needs_input");
  expect((await f.request({ action: "cancel", id: draft })).status).toBe(200);
  expect(await list("needs_input")).not.toContain("@author:");
});

it("submits one reviewed subject and body, preserving them across competing devices and restart", async () => {
  const f = await drafts();
  const id = await f.create();
  const read = async () => (await f.request({ id, action: "read" })).json();
  expect(await read()).toMatchObject({ subject: "Old", canEditSubject: true, status: "open" });
  const send = { id, action: "send", body: "  Reviewed\n", subject: "Re: Details" };
  for (const patch of [{ subject: "Line\nbreak" }, { subject: "s".repeat(257) }, { recipient: "other@example.com" }]) {
    expect((await f.request({ ...send, ...patch })).status).toBe(400);
  }
  const attempts = await Promise.all([f.request(send), f.request(send)]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 400]);
  const view = { subject: send.subject, body: send.body, status: "submitted", delivery_status: "sending" };
  expect(await attempts.find(r => r.ok)!.json()).toMatchObject(view);
  expect(f.queue()).toHaveLength(1);
  expect(f.queue()[0].agent).toBe("author");
  expect(JSON.parse(f.queue()[0].text.split("\n").at(-1))).toEqual({
    channel: "Email", recipient: "team@example.com", subject: send.subject, body: send.body,
  });
  await f.restart();
  expect(await read()).toMatchObject(view);
  expect((await f.request({ ...send, subject: "Other" })).status).toBe(400);
  expect(f.queue()).toHaveLength(1);
});

it("distinguishes an omitted subject from clearing one and never submits a copy-only draft", async () => {
  const f = await drafts();
  const reply_to = { from: "Alex", at: "Friday", snippet: "Quoted text" };
  const copy = await f.create({ paste_only: true, reply_to });
  expect(await (await f.request({ id: copy, action: "read" })).json()).toMatchObject({ paste_only: true, reply_to });
  expect((await f.request({ id: copy, action: "send", body: "Blocked" })).status).toBe(400);
  expect((await f.request({ id: copy, action: "cancel" })).status).toBe(200);
  expect(f.queue()).toEqual([]);
  for (const patch of [{}, { subject: "" }]) {
    const id = await f.create({ reply_to });
    const response = await f.request({ id, action: "send", body: "Edited", ...patch });
    expect(response.status).toBe(200);
    const subject = "subject" in patch ? "" : "Old";
    expect(await response.json()).toMatchObject({ subject, reply_to });
    expect(await (await f.request({ id, action: "read" })).json()).toMatchObject({ subject });
    expect(JSON.parse(f.queue().at(-1)!.text.split("\n").at(-1))).toEqual({
      channel: "Email", recipient: "team@example.com", subject, body: "Edited",
    });
  }
});

it("preserves historical receipts without guessing a delivery result", async () => {
  const f = await drafts();
  const id = await f.create();
  f.board().sql.exec("INSERT INTO draft_receipts VALUES(?,?,?)", id, "submitted", "Old submission");
  await f.restart();
  const receipt = await (await f.request({ id, action: "read" })).json();
  expect(receipt).toMatchObject({ status: "submitted", subject: "Old", body: "Old submission" });
  expect(receipt).not.toHaveProperty("delivery_status");
  expect((await f.call("report_draft_result", { message_id: id, status: "sent" })).isError).toBe(true);
});

it("cancels only still-queued submissions on archive and rejects a subsequent claim of delivery", async () => {
  const f = await drafts();
  const id = await f.create();
  const queued = { id, action: "send", body: "Final", subject: "Revised" };
  expect((await f.request(queued)).status).toBe(200);
  f.board().archive(f.board().agent("author")!);
  expect(f.queue()).toEqual([]);
  const receipt = await (await f.request({ id, action: "read" })).json();
  expect(receipt).toMatchObject({ status: "cancelled", subject: "Revised", body: "Final" });
  expect(receipt).not.toHaveProperty("delivery_status");
  f.board().reopen(f.board().agent("author")!);
  expect((await f.call("report_draft_result", { message_id: id, status: "sent" })).isError).toBe(true);
  expect((await f.request(queued)).status).toBe(400);
});

it.each(["sent", "failed"])("records an explicit owner report of %s without silently retrying", async status => {
  const f = await drafts();
  const id = await f.create();
  const report = (value = status, session = "author") => f.call("report_draft_result", { message_id: id, status: value }, session);
  expect((await report()).isError).toBe(true);
  const send = { id, action: "send", body: "Final text" };
  expect((await f.request(send)).status).toBe(200);
  expect((await report()).isError).toBe(true);
  const engine = f.deliver();
  expect(engine.turns).toEqual([expect.objectContaining({ agent: "author", text: expect.stringContaining(id) })]);
  expect((await report(status, "peer")).isError).toBe(true);
  expect((await report("unknown")).isError).toBe(true);
  expect((await report()).isError).toBe(false);
  expect((await report()).isError).toBe(false);
  expect((await report(status === "sent" ? "failed" : "sent")).isError).toBe(true);
  expect(engine.turns).toHaveLength(1);
  await f.restart();
  expect(await (await f.request({ id, action: "read" })).json()).toMatchObject({ status: "submitted", delivery_status: status });
  expect((await f.request(send)).status).toBe(400);
  expect(f.queue()).toEqual([]);
});
