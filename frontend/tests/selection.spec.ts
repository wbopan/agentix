import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures";

const user = "Compare both approaches and explain which one is easier to maintain in a large project.";
const agent = "The first approach is easier to maintain.";
const next = "Another message.";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto("/index.html?demo=none&platform=mac", { waitUntil: "networkidle" });
  await page.evaluate(({ user, agent, next }) => {
    const ts = Math.floor(Date.now() / 1000);
    window.SwarmChat.receive({
      type: "setSession", sessionId: "selection", state: "idle",
      members: [{ name: "review", label: "Project review", shape: "code", color: "#215B8B", state: "idle" }],
      items: [
        { id: "u", ord: 1, kind: "user", ts, text: user },
        { id: "a", ord: 2, kind: "tool", ts: ts + 1, tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_1"], head_id: "msg_1", bubbles: [agent], referenced_agent_ids: ["review"], last_message: true },
        } },
        { id: "u2", ord: 3, kind: "user", ts: ts + 600, text: "> Prior quote\n" + next },
      ],
    });
  }, { user, agent, next });
  await expect(page.locator(".turn-source-time")).toBeVisible();
});

async function checkActions(page: Page, text: string) {
  for (const [button, action] of [["copy", "copyText"], ["quote", "composerQuote"]]) {
    await page.locator(`#selection-reply [data-sel-action="${button}"]`).click();
    expect(await page.evaluate((action) => window.__swarmSent.filter(m => m.action === action).at(-1)?.text, action)).toBe(text);
  }
}

for (const [selector, text] of [[".user-text", user], [".agent-body p", agent]]) {
  test(`triple click in ${selector} keeps the pill and quote on the message @gate`, async ({ page }) => {
    const target = page.locator(selector).first();
    await target.click({ clickCount: 3, position: { x: 24, y: 12 } });
    const pill = page.locator("#selection-reply.visible");
    await expect(pill).toBeVisible();
    const box = (await target.boundingBox())!;
    const bar = (await pill.boundingBox())!;
    expect(await page.evaluate(() => getSelection()!.getRangeAt(0).toString().trim())).toBe(text);
    expect(bar.x + bar.width / 2).toBeGreaterThanOrEqual(box.x);
    expect(bar.x + bar.width / 2).toBeLessThanOrEqual(box.x + box.width);
    expect(Math.min(Math.abs(bar.y - box.y - box.height), Math.abs(box.y - bar.y - bar.height))).toBeLessThan(12);
    expect(await page.evaluate(() => getSelection()!.toString().trim())).toBe(text);
    await checkActions(page, text);
  });
}

test("cross-message selection skips attribution and quote headers @gate", async ({ page }) => {
  await page.evaluate(() => {
    const start = document.querySelector(".user-text")!.firstChild!;
    const end = document.querySelectorAll(".user-text")[1].firstChild!;
    getSelection()!.setBaseAndExtent(start, 0, end, end.textContent!.length);
  });
  const expected = [user, agent, next].join("\n");
  await page.evaluate(() => {
    document.addEventListener("copy", e => {
      document.body.dataset.copied = e.clipboardData?.getData("text/plain");
    }, { once: true });
  });
  await page.keyboard.press("ControlOrMeta+c");
  await expect(page.locator("body")).toHaveAttribute("data-copied", expected);
  await checkActions(page, expected);
});

test("a drag across the source row includes both messages only @gate", async ({ page }) => {
  const [start, end] = await page.evaluate(() => [".user-text", ".agent-body p"].map(selector => {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector(selector)!);
    const rects = r.getClientRects();
    const first = selector === ".user-text";
    const line = rects[first ? 0 : rects.length - 1];
    return { x: first ? line.left + 1 : line.right - 1, y: line.top + line.height / 2 };
  }));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 10 });
  await page.mouse.up();
  await checkActions(page, user + "\n" + agent);
});

test("a range ending at the next paragraph start ignores intervening labels @gate", async ({ page }) => {
  await page.evaluate(() => {
    const start = document.querySelector(".user-text")!.firstChild!;
    const end = document.querySelector(".agent-body p")!.firstChild!;
    getSelection()!.setBaseAndExtent(start, 0, end, 0);
  });
  const pill = page.locator("#selection-reply.visible");
  await expect(pill).toBeVisible();
  const bar = (await pill.boundingBox())!;
  const box = (await page.locator(".user-text").first().boundingBox())!;
  expect(bar.x + bar.width / 2).toBeGreaterThanOrEqual(box.x);
  expect(bar.y).toBeLessThan(box.y + box.height + 12);
  await checkActions(page, user);
});

test("code labels and controls stay out of selected markdown @gate", async ({ page }) => {
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "selection",
      upsert: [{ id: "code", ord: 4, kind: "agent", text: "Example\n\n\x60\x60\x60python\nprint(42)\n\x60\x60\x60" }],
    });
  });
  await expect(page.locator(".md-code-lang")).toBeVisible();
  const styles = await page.evaluate(() => {
    const body = document.querySelector(".md-code")!.closest(".agent-body")!;
    getSelection()!.selectAllChildren(body);
    return [".turn-source-time", ".user-quote-body", ".md-code-lang", ".md-copy-btn", "pre code"].map(selector =>
      getComputedStyle(document.querySelector(selector)!).webkitUserSelect);
  });
  expect(styles).toEqual(["none", "none", "none", "none", "text"]);
  const pill = page.locator("#selection-reply.visible");
  await expect(pill).toBeVisible();
  await page.locator('#selection-reply [data-sel-action="quote"]').click();
  const quote = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)?.text);
  expect(quote).toMatch(/^Example\n+print\(42\)$/);
});
