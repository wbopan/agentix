// From the repository root after building the frontend and hub (build:node):
// node frontend/tests/decision-loopback.mjs
import assert from "node:assert/strict";
import { checkLocalCards } from "./local-cards.mjs";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { start } = require("../../hub/dist/hub-node.cjs");
const data = mkdtempSync(join(tmpdir(), "decision-smoke-"));
await build({
  entryPoints: { transcript: "runner-ts/src/engines/jsonl-session.ts", engine: "hub/test/local-engine.ts" },
  bundle: true, platform: "node", outdir: data, outExtension: { ".js": ".cjs" },
});
const { claudeTool } = require(join(data, "transcript.cjs"));
const { TestEngine } = require(join(data, "engine.cjs"));
const local = new TestEngine("local", { home: "~" });
const { turns } = local;
const transcripts = new Map();
local.hasTranscript = id => transcripts.has(id);
local.items = id => transcripts.get(id);
local.summary = id => transcripts.has(id) ? { id } : undefined;
local.request = async (_method, path) => {
  if (!path.startsWith("/v1/sessions")) return new Response(null, { status: 404 });
  const id = path.split("?")[0].split("/")[3];
  return Response.json(id ? { session: { id, items: transcripts.get(id) } } : { sessions: [...transcripts.keys()].map(id => ({ id })) });
};
const host = start({ port: 0, host: "127.0.0.1", data, credentials: {}, local });
await once(host.server, "listening");
local.callbacks.change({ type: "reset", boot: "test-boot", seq: 0 });
const base = "http://127.0.0.1:" + host.server.address().port;
const headers = { Authorization: "Bearer " + host.token, "Content-Type": "application/json" };
let browser;
try {
  const board = host.hub.board;
  for (const name of ["child", "lead"]) {
    board.create(name, { machine: "local", path: "~" }, { engine: "codex", model: "test" }, null);
    board.adopt("local", { name, session_id: name });
  }
  const call = async (agent, name, args, error = false) => {
    const response = await fetch(base + "/mcp/" + host.token, {
      method: "POST", headers: { ...headers, "X-Agentix-Session": agent },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = await response.json();
    const output = result.content[0].text;
    assert.equal(result.isError, error, output);
    if (args.last_message && !error) assert.equal(result._meta["claude/endTurn"], true);
    return error || !Object.keys(args).length ? output : claudeTool("mcp__agentix__" + name, args, 3, output);
  };
  assert.match(await call("child", "post_widget", {}), /<ui-card>/);
  assert.equal(board.userMessages("child").length, 0);
  const ask = (question, extra = {}) => call("child", "request_decision", {
    question, recommended: 0, reason: "Time", see_more: "[Details](https://example.com)",
    options: [{ label: "A", consequence: "Visible immediately", warn: "Final" }, { label: "B" }], ...extra,
  });
  const startTurn = async (name, text) => {
    const res = await fetch(base + "/api/agents/" + name + "/messages", {
      method: "POST", headers, body: JSON.stringify({ text }),
    });
    assert.equal(res.status, 200);
  };
  const finish = async agent => {
    local.receive({ type: "turn_end", agent, turn: board.agent(agent).turn, stop: "end_turn" });
    await expect.poll(() => board.agent(agent).working).toBe(0);
    assert.equal(board.agent(agent).turn_nudge_count, 0);
  };
  await startTurn("child", "Ask me");
  await call("lead", "subscribe", { channel: "child", from: "child" });
  await expect.poll(() => turns.length).toBe(1);
  const originals = [await ask("First?"), await ask("Second?", { last_message: true })];
  // Simulate a historical card alongside one created with the current input schema.
  board.sql.exec(`UPDATE user_messages SET card_design = json_set(card_design,
    '$.options[0].pro', 'Fast', '$.options[0].con', 'Cost') WHERE id = ?`, originals[0].msg.head_id);
  assert.equal(turns.length, 1);
  await finish("child");
  await expect.poll(() => turns.length).toBe(2);
  assert.equal(turns[1].agent, "lead");
  const ids = [...turns[1].text.matchAll(/Open decision: (msg_\d+)/g)].map(m => m[1]);
  assert.deepEqual(ids, originals.map(t => t.msg.head_id));
  const projected = await call("lead", "send_message", { text: "Two choices", decision_ids: ids, last_message: true });
  await finish("lead");
  turns.length = 0;
  console.log("PASS subscribed turn-end delivery and terminal decision without bounce");
  browser = await chromium.launch();
  const show = async (sid, tools, shell = false) => {
    const context = await browser.newContext();
    await context.addCookies([{ name: "agentix_web", value: host.token, url: base }]);
    const page = await context.newPage();
    page.on("pageerror", error => console.error(error));
    const items = tools.map((tool, i) => ({ id: "t" + i, ord: i + 1, ts: Date.now()/1000, kind: "tool", tool }));
    if (shell) {
      transcripts.set(sid, items);
      await page.goto(base + "/#/chat/" + sid);
      return (await page.waitForSelector('iframe[title="chat"]', { timeout: 5000 })).contentFrame();
    }
    await page.goto(base + "/app/index.html?demo=none");
    await page.evaluate(({ sid, items }) => {
      window.SwarmChat.receive({ type: "init", platform: "mac", lang: "en", theme: "light" });
      window.SwarmChat.receive({ type: "setSession", sessionId: sid, state: "idle", working: false, hasOlder: false,
        members: [], items });
    }, { sid, items });
    return page;
  };
  const source = await show("child", originals);
  const live = await show("lead", [originals[0]], true);
  await expect(live.locator(".live-decision")).toHaveCount(1);
  // Keep the card outside the viewport without suspending the frame's render loop.
  const style = await live.addStyleTag({ content: ".decision-stack { transform: translateX(200vw); }" });
  const item = { id: "projection", ord: 2, ts: Date.now()/1000, kind: "tool", tool: projected };
  host.hub.broadcastEvent({ type: "items", session: "lead", remove: ["t0"], upsert: [item] });
  await expect(live.locator(".decision-stack").last()).toContainText("Second?");
  await style.evaluate(el => el.remove());
  await expect(live.locator(".live-decision")).toHaveCount(2);
  const switchTo = (sessionId, items) => live.evaluate(({ sessionId, items }) => {
    window.SwarmChat.receive({ type: "setSession", sessionId, items, state: "idle", working: false, hasOlder: false });
  }, { sessionId, items });
  await switchTo("other", []);
  await expect(live.locator(".decision-stack")).toHaveCount(0);
  const hidden = await live.addStyleTag({ content: ".decision-stack { transform: translateX(200vw); }" });
  const reads = [];
  live.page().on("request", req => {
    if (req.url().includes("/v1/decisions/")) reads.push(req.url().split("/").at(-1));
  });
  const older = originals.map((tool, i) => ({ ...item, id: "older" + i, ord: i + 1, tool }));
  await switchTo("lead", [...older, { ...item, ord: 3 }]);
  await expect(live.locator(".decision-stack").last()).toContainText("Second?");
  assert.deepEqual(reads, [projected.msg.head_id]);
  await hidden.evaluate(el => el.remove());
  await live.locator(".decision-stack").last().hover();
  await live.page().mouse.wheel(0, -2000);
  await expect(live.locator(".live-decision")).toHaveCount(4);
  await switchTo("other", []);
  await expect(live.locator(".decision-stack")).toHaveCount(0);
  const lookup = "**/v1/decisions/" + projected.msg.head_id;
  await live.page().route(lookup, route => route.abort(), { times: 1 });
  await switchTo("lead", [item]);
  await expect(live.getByRole("alert")).toContainText("Decision unavailable");
  await live.getByRole("button", { name: "Retry" }).click();
  await expect(live.locator(".live-decision")).toHaveCount(2);
  const missing = { ...projected, msg: { ...projected.msg, ids: ["msg_999"], head_id: "msg_999" } };
  await switchTo("other", [{ ...item, tool: missing }]);
  await expect(live.getByRole("alert")).toContainText("Decision unavailable");
  await expect(live.locator(".live-decision")).toHaveCount(0);
  await switchTo("lead", [item]);
  await expect(live.locator(".live-decision")).toHaveCount(2);
  await live.page().close();
  console.log("PASS offscreen live projection, session switch, retry and missing projection");
  const lead = await show("lead", [projected], true);
  const card = (page, id) => page.locator('[data-card-msg="' + id + '"]');
  await expect(lead.locator(".live-decision")).toHaveCount(2);
  const first = card(lead, ids[0]);
  await expect(first).toContainText("@child");
  await expect(first.locator(".icard-note-tag")).toHaveCount(3);
  await expect(card(lead, ids[1]).locator(".icard-note-tag")).toHaveText(["! Final"]);
  await expect(card(lead, ids[1]).locator(".icard-radio-conseq")).toHaveText("Visible immediately");
  await first.locator("summary").click();
  await expect(first.locator("details a")).toBeVisible();
  await expect(card(source, ids[0]).locator(".icard-radio")).toHaveCount(2);
  // Hold a background refresh with the old options until the receipt is visible.
  let heldRead;
  await lead.page().route(lookup, async route => {
    const response = await route.fetch();
    heldRead = () => route.fulfill({ response });
  }, { times: 1 });
  await lead.evaluate(() => window.SwarmChat.receive({ type: "decisionChanged" }));
  await expect.poll(() => Boolean(heldRead)).toBe(true);
  const tapped = Date.now();
  await first.locator(".icard-radio").last().click();
  await expect(card(source, ids[0]).locator(".decision-pill-ans")).toContainText("B", { timeout: 1500 });
  console.log("PASS independent origin folded in", Date.now() - tapped, "ms");
  await expect(first.locator(".decision-pill-ans")).toContainText("B");
  await heldRead();
  await expect(first.locator(".icard-radio")).toHaveCount(0);
  await expect.poll(() => turns.length).toBe(1);
  assert.equal(turns[0].agent, "child");
  assert.equal(turns[0].person_turn, true);
  assert.match(turns[0].text, /opt_2/);
  const close = (id, patch = {}, who = "child", error = false) =>
    call(who, "close_decision", { message_id: id, ...patch }, error);
  assert.match(await close(ids[0], {}, "child", true), /chose=1/);
  await startTurn("lead", "Review the remaining choices");
  assert.match(await close(ids[1], {}, "lead", true), /Only @child/);
  console.log("PASS stacked projection, rich details, direct owner wake, both receipts, overwrite and ownership checks");
  await card(source, ids[1]).locator("textarea").fill("A third option");
  const submitted = Date.now();
  await card(source, ids[1]).getByText("Send", { exact: true }).click();
  await expect(card(lead, ids[1]).locator(".decision-pill-ans")).toContainText("A third option", { timeout: 1500 });
  console.log("PASS independent shell projection folded in", Date.now() - submitted, "ms");
  await card(lead, ids[1]).locator("summary").click();
  await card(lead, ids[1]).locator(".decision-jump-btn").click();
  await expect(card(lead, ids[1]).locator("blockquote")).toContainText("A third option");
  const more = [await ask("Prose?"), await ask("Withdraw?"), await ask("Old?")];
  const stack = await call("lead", "send_message", { text: "Review", decision_ids: ["msg_6", "msg_4"] });
  const copy = await show("lead", [stack]);
  await expect(card(copy, "msg_6")).toContainText("Old?");
  await card(copy, "msg_6").locator("textarea").fill("Reply to the old question");
  await card(copy, "msg_6").getByRole("button", { name: "Not now" }).click();
  await expect(card(copy, "msg_6").locator("textarea")).toHaveCount(0);
  await card(copy, "msg_6").getByRole("button", { name: "Resume" }).click();
  await expect(card(copy, "msg_6").locator("textarea")).toHaveValue("Reply to the old question");
  const draft = card(copy, "msg_4").locator("textarea");
  await draft.fill("Keep this reply");
  more.push(await ask("New?", { revises_message_id: "msg_6" }));
  const stale = await fetch(base + "/v1/decisions/msg_6", { method: "POST", headers, body: JSON.stringify({ chose: 0 }) });
  assert.equal(stale.status, 400);
  await expect(card(copy, "msg_8")).toContainText("New?", { timeout: 8000 });
  await expect(card(copy, "msg_8")).toContainText("Updated");
  await expect(card(copy, "msg_8").locator("textarea")).toHaveValue("");
  await card(copy, "msg_8").getByText("Unsent reply to the previous question").click();
  await card(copy, "msg_8").getByRole("button", { name: "Use this reply" }).click();
  await expect(card(copy, "msg_8").locator("textarea")).toHaveValue("Reply to the old question");
  await expect(card(copy, "msg_6")).toHaveCount(0);
  assert.deepEqual(board.userMessages("lead").at(-1).decision_ids, ["msg_8", "msg_4"]);
  const updated = { ...stack, msg: { ...stack.msg, bubbles: ["Updated choices"], decision_ids: ["msg_8", "msg_4"] } };
  await copy.evaluate(tool => window.SwarmChat.receive({
    type: "patch", sessionId: "lead",
    upsert: [{ id: "t0", ord: 1, ts: Date.now()/1000, kind: "tool", tool }],
  }), updated);
  await expect(copy.getByText("Updated choices")).toBeVisible();
  await expect(draft).toHaveValue("Keep this reply");
  const page = await show("child", more);
  await expect(card(page, "msg_6").locator(".decision-pill-ans")).toContainText("Updated");
  await startTurn("child", "Use a different time");
  const ref = "child#" + board.head("child");
  await close("msg_4", { answer_message_id: ref });
  await close("msg_5");
  await card(page, "msg_4").locator("summary").click({ timeout: 8000 });
  await card(page, "msg_4").locator(".decision-jump-btn").click();
  await expect(card(page, "msg_4").locator("blockquote")).toHaveText("Use a different time");
  await card(page, "msg_5").locator("summary").click();
  await card(page, "msg_5").getByText(/Answer anyway/).click();
  await card(page, "msg_5").locator(".icard-radio").first().click();
  await expect(card(page, "msg_5").locator(".decision-pill-ans")).toContainText("A");
  const before = board.head("child");
  await close("msg_8", { chose: 0, answer_message_id: ref });
  assert.equal(board.head("child"), before);
  await expect(card(page, "msg_8")).toContainText("Agent note");
  await expect(card(copy, "msg_8")).toContainText("Agent note");
  console.log("PASS custom reply, prose link, withdrawal and later choice, revision and agent note");

  const originalId = (await ask("First version?")).msg.head_id;
  const relay = await call("lead", "send_message", { text: "Check", decision_ids: [originalId] });
  const nextId = (await ask("Second version?", { revises_message_id: originalId })).msg.head_id;
  const current = await ask("Third version?", {
    revises_message_id: nextId, options: [{ label: "Wait" }, { label: "Proceed" }],
  });
  const replacement = card(await show("lead", [relay]), current.msg.head_id);
  await replacement.getByText("Proceed", { exact: true }).click({ timeout: 8000 });
  await expect(replacement.locator(".decision-pill-ans")).toContainText("Proceed");
  assert.match(await close(current.msg.head_id, {}, "child", true), /chose=1 \(Proceed\)/);
  console.log("PASS projected choices follow successive revisions and submit against the current ID");

  const interrupted = await ask("While offline?");
  const offlineId = interrupted.msg.head_id;
  const remote = card(await show("lead", [await call("lead", "send_message", {
    text: "Review once connected", decision_ids: [offlineId],
  })], true), offlineId);
  await expect(remote.locator(".icard-radio")).toHaveCount(2);
  const feeds = [...host.hub.feeds];
  assert.ok(feeds.length >= 2);
  for (const socket of feeds) socket.close(1001, "Going Away");
  await close(offlineId);
  await expect(remote).toContainText("Withdrawn", { timeout: 8000 });
  console.log("PASS shell reconnect reconciles a withdrawal during disconnection");

  // Hold historical GETs open so a switch must not wait for the old page to drain.
  const past = (await ask("Past?")).msg.head_id;
  const history = [];
  for (let i = 0; i < 40; i++) {
    const tool = await call("lead", "send_message", { text: "Past " + i, decision_ids: [past] });
    history.push({ ...item, id: "past" + i, ord: i + 1, tool });
  }
  await close(past, { chose: 0, answer_message_id: ref });
  const slow = await show("lead", []);
  const held = [];
  const historyIds = new Set(history.map(it => it.tool.msg.head_id));
  await slow.route("**/v1/decisions/*", route => {
    if (historyIds.has(route.request().url().split("/").at(-1))) held.push(route);
    else return route.continue();
  });
  const load = (sessionId, items) => slow.evaluate(({ sessionId, items }) =>
    window.SwarmChat.receive({ type: "setSession", sessionId, items, working: false, state: "idle" }),
    { sessionId, items });
  await load("lead", history);
  await expect(slow.locator(".decision-stack")).toHaveCount(history.length);
  await expect.poll(() => held.length).toBeGreaterThan(1);
  await load("other", [item]);
  await expect(slow.locator(".live-decision")).toHaveCount(2);
  assert.ok(held.length <= 4, "Only the newest stack and three historical reads may start");
  await Promise.all(held.map(route => route.continue()));
  await slow.close();
  console.log("PASS switching away from blocked decision history keeps reads bounded");

  const latest = await ask("Final?", { allow_custom_reply: false, last_message: true });
  const id = latest.msg.head_id;
  const post = args => fetch(base + "/v1/decisions/" + id, { method: "POST", headers, body: JSON.stringify(args) });
  for (const args of [{ chose: 3 }, { text: "Other" }, { chose: 0, text: "Other" }]) {
    assert.equal((await post(args)).status, 400);
  }
  const responses = await Promise.all([post({ chose: 0 }), post({ chose: 1 })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  const widget = { type: "ui-card", widget_code: "<ui-card>Done</ui-card>" };
  await call("lead", "post_widget", { text: "Done", widget, last_message: true });
  assert.equal(board.agent("child").turn_outcome, "answered");
  assert.equal(board.agent("lead").turn_outcome, "answered");
  await finish("lead");
  console.log("PASS validation, concurrent answers, terminal decision and widget MCP receipts");
  await checkLocalCards({ board, startTurn, finish, turns, call, show, headers, base });
} finally {
  await browser?.close();
  await host.close();
  rmSync(data, { recursive: true, force: true });
}
