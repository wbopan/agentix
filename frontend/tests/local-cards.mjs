import assert from "node:assert/strict";
import { expect } from "@playwright/test";

// Runs in decision-loopback's authenticated Hub and Chromium session.
export async function checkLocalCards({ board, startTurn, finish, turns, call, show, headers, base }) {
  board.create("writer", { machine: "local", path: "~" }, { engine: "codex", model: "test" }, null);
  board.adopt("local", { name: "writer", session_id: "writer" });
  await startTurn("writer", "Draft a reply");
  const widget = { type: "draft", channel: "Email", recipient: "team@example.com", subject: "Meeting", body: "Tomorrow?" };
  const drafts = [
    await call("writer", "post_widget", { text: "Review", widget }),
    await call("writer", "post_widget", { text: "Alternative", widget, last_message: true }),
  ];
  await finish("writer");
  const page = await show("writer", drafts);
  const cards = page.locator(".widget-draft");
  await expect(cards.first()).toContainText(widget.recipient);
  const appearance = () => cards.first().locator("textarea").evaluate(el => {
    const card = el.closest(".widget-draft");
    return { color: getComputedStyle(el).color, fits: card.scrollWidth <= card.clientWidth };
  });
  const light = await appearance();
  assert.ok(light.fits);
  const before = board.head("writer");
  await cards.last().getByText("Cancel").click();
  await expect(cards.last()).toContainText("Cancelled");
  assert.equal(board.head("writer"), before);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.SwarmChat.receive({ type: "setTheme", theme: "dark" }));
  await expect.poll(async () => (await appearance()).color).not.toBe(light.color);
  assert.ok((await appearance()).fits);
  const body = '  Friday?\n\n"Yes" ✓  ';
  const field = cards.first().locator("textarea");
  await field.fill(body);
  await expect(cards.first()).toContainText("Edited");
  await cards.first().getByRole("button", { name: "Cancel" }).click();
  await expect(cards.first().getByRole("button", { name: "Discard edits?" })).toBeVisible();
  await field.press("Control+Enter");
  await expect(cards.first().getByRole("button", { name: "Undo" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(body);
  await page.evaluate(tools => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "other", items: [] });
    window.SwarmChat.receive({
      type: "setSession", sessionId: "writer", state: "idle",
      items: tools.map((tool, i) => ({ id: "t" + i, ord: i + 1, ts: Date.now() / 1000, kind: "tool", tool })),
    });
  }, drafts);
  await expect(field).toHaveValue(body);
  assert.equal(board.head("writer"), before);
  await cards.first().getByRole("button", { name: "Send" }).dblclick();
  await expect(cards.first()).toContainText("Submitted to @writer");
  await expect(field).toBeDisabled();
  const sent = () => turns.filter(t => t.agent === "writer" && t.text.includes("Send this exact draft"));
  await expect.poll(() => sent().length).toBe(1);
  assert.ok(sent()[0].text.includes(JSON.stringify(body)));
  assert.ok(sent()[0].text.includes(widget.recipient));
  assert.ok(sent()[0].text.includes(widget.subject));
  await cards.first().getByRole("button", { name: "Copy" }).click();
  assert.equal(await page.evaluate(() => window.__swarmSent.findLast(m => m.action === "copyText").text),
    widget.subject + "\n\n" + body);
  const post = (route, input) => fetch(base + "/v1/" + route, { method: "POST", headers, body: JSON.stringify(input) });
  for (const tool of drafts) {
    assert.equal((await post("drafts", { id: tool.msg.head_id, action: "send", body })).status, 400);
  }
  assert.equal(board.head("writer"), before + 1);
  const restored = await show("writer", drafts);
  await expect(restored.locator(".widget-draft textarea:disabled")).toHaveCount(2);
  await expect(restored.locator(".widget-draft textarea").first()).toHaveValue(body);
  console.log("PASS editable draft, exact owner delivery, cancel, double click, stale submit and persisted receipts");

  const open = async path => {
    await page.goto(base + "/app/index.html?mode=artifact");
    await page.evaluate(relPath => window.SwarmChat.setArtifact({
      sessionId: "writer", relPath, kind: "html", content: "<h1>Review</h1>",
    }), path);
    const heading = page.frameLocator(".artifact-html-frame").locator("h1");
    await expect(heading).toBeVisible();
    return heading;
  };
  const path = "review/demo.html";
  const value = { edits: ["yes", false, 7] };
  await (await open(path)).evaluate((_, data) => window.artifactState.set("form", data), value);
  const read = async path => (await open(path)).evaluate(() => window.artifactState.get("form"));
  assert.deepEqual(await read(path), value);
  assert.equal(await read("other.html"), null);
  const state = patch => post("artifact-state", { session: "writer", path, key: "form", ...patch });
  for (const patch of [{ path: "../x.html" }, { path: "/x.html" }, { path: "%2e%2e/x.html" }, { path: "x.js" },
    { key: "a/b" }, { key: "a".repeat(65) }, { json: "{" }, { json: JSON.stringify("a".repeat(16383)) }]) {
    assert.equal((await state(patch)).status, 400);
  }
  assert.equal((await state({ json: JSON.stringify("a".repeat(65536)) })).status, 413);
  assert.deepEqual(await (await state({ session: "other" })).json(), { json: null });
  assert.deepEqual(await read(path), value);
  for (let i = 0; i < 63; ++i) assert.equal((await state({ key: "k" + i, json: "true" })).status, 200);
  assert.equal((await state({ key: "extra", json: "true" })).status, 400);
  assert.equal((await state({ json: "false" })).status, 200);
  assert.equal(await read(path), false);
  console.log("PASS artifact reload, session and path isolation, invalid keys, paths, JSON and size limits");
}
