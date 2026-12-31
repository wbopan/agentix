import { expect, test as base, type Page } from "@playwright/test";

const question = "Which plan?";
const decision = {
  message_id: "msg_1", owner: "child", question,
  card: { blocks: [{ type: "section", text: question }] },
  card_design: { layout: "decision", options: [
    { id: "a", label: "First", pro: "Quick", con: "Expensive" }, { id: "b", label: "Second" },
  ] },
  allow_custom_reply: true, chose: null, revised_by: null, answer_message_id: null,
};

type Kind = "direct" | "projection" | "draft";
async function setup(page: Page, kind: Kind, middle: boolean, closed = false) {
  let status = closed ? (kind === "draft" ? "submitted" : "answered_tap") : "open";
  await page.route("**/v1/decisions/*", route => {
    if (route.request().method() === "POST") status = "answered_tap";
    return route.fulfill({ json: [{ ...decision, status, ...(status === "answered_tap" && { chose: 0, answer_message_id: "child#4" }) }] });
  });
  await page.route("**/v1/drafts", route => {
    const { action } = route.request().postDataJSON();
    if (action !== "read") status = action === "send" ? "submitted" : "cancelled";
    return route.fulfill({ json: { owner: "writer", channel: "Email", recipient: "team@example.com", body: "Review", status } });
  });
  await page.goto("/index.html?demo=none");
  const id = kind === "direct" ? "msg_1" : "msg_2";
  const msg = { ids: [id], head_id: id, bubbles: ["Review"],
    ...(kind === "draft" ? { widget: { type: "draft" } } : { decision_ids: ["msg_1"] }),
    ...(kind === "direct" && { card: decision.card, card_design: decision.card_design }) };
  const items = Array.from({ length: middle ? 51 : 26 }, (_, ord) =>
    ord === 25 ? { id: "card", ord, kind: "tool", tool: { name: "user_message", status: "done", msg } }
      : { id: "u" + ord, ord, kind: "user", text: "Message " + ord });
  await page.evaluate(items => {
    window.SwarmChat.receive({ type: "init", platform: "mac", lang: "en", theme: "light" });
    window.SwarmChat.receive({ type: "setSession", sessionId: "one", state: "idle", items });
  }, items);
  return items;
}

const selector = ".live-decision, .widget-draft";
for (const browserName of ["chromium", "webkit"] as const) base.describe(browserName, () => {
  const test = base.extend({ page: async ({ playwright, baseURL }, use) => {
    const browser = await playwright[browserName].launch();
    try { await use(await browser.newPage({ baseURL, viewport: { width: 600, height: 720 } })); }
    finally { await browser.close(); }
  } });
  test("history, chat switches and pagination render receipts without folding @gate", async ({ page }) => {
    await page.addInitScript(() => {
      const inspect = () => {
        for (const el of document.querySelectorAll(".live-decision, .widget-draft")) {
          if (el.querySelector("button") || el.getAnimations().length) document.body.dataset.unexpectedFold = "yes";
        }
        requestAnimationFrame(inspect);
      };
      requestAnimationFrame(inspect);
    });
    const items = await setup(page, "direct", false, true);
    const card = page.locator(selector);
    await expect(card).toContainText("child#4");
    const session = (sessionId: string, rows: typeof items) => page.evaluate(({ sessionId, rows }) =>
      window.SwarmChat.receive({ type: "setSession", sessionId, state: "idle", items: rows }), { sessionId, rows });
    await session("two", items);
    await expect(card).toContainText("child#4");
    const tail = [{ id: "tail", ord: 26, kind: "user", text: "Latest" }];
    await session("three", tail);
    await expect(card).toHaveCount(0);
    await session("three", [...items, ...tail]);
    await expect(card).toContainText("child#4");
    await page.waitForTimeout(450);
    await expect(page.locator("body")).not.toHaveAttribute("data-unexpected-fold", "yes");
  });

  test("reduced motion completes immediately @gate", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await setup(page, "projection", false);
    const card = page.locator(selector);
    await card.getByRole("button", { name: /First/ }).click();
    await expect(card).toContainText("child#4");
    expect(await card.evaluate(el => el.getAnimations().length)).toBe(0);
  });

  for (const [kind, middle] of [["direct", false], ["projection", true], ["draft", false], ["draft", true]] as const) {
    test(`${kind} live fold at ${middle ? "middle" : "bottom"} @gate`, async ({ page }) => {
      await setup(page, kind, middle);
      const card = page.locator(selector);
      if (middle) {
        await page.mouse.wheel(0, -250);
        await page.waitForFunction(() => !window.SwarmChat.getState().stickToBottom);
        await page.locator('[data-block-id="card:card"], [data-block-id="card:widget"]').evaluate(el => el.scrollIntoView({ block: "center" }));
      }
      const button = card.getByRole("button", { name: kind === "draft" ? (middle ? "Cancel" : "Send") : /First/ });
      await expect(button).toBeInViewport();
      await page.waitForFunction(middle => middle || Math.abs(document.documentElement.scrollHeight - innerHeight - scrollY) <= 1, middle);
      await page.waitForTimeout(250); // let reader momentum settle
      const samples = await button.evaluate(button => new Promise<number[][]>(resolve => {
        const box = button.closest(".live-decision, .widget-draft")!;
        const start = performance.now();
        const frames: number[][] = [];
        function frame() {
          const rect = box.getBoundingClientRect();
          frames.push([rect.height, scrollY, rect.top, document.documentElement.scrollHeight - innerHeight - scrollY]);
          if (frames.length === 1) button.click();
          if (performance.now() - start < 850) requestAnimationFrame(frame);
          else resolve(frames);
        }
        frame();
      }));
      await expect(card).toContainText(kind === "draft" ? (middle ? "Cancelled" : "Submitted") : "child#4");
      const first = samples[0], last = samples.at(-1)!;
      const delta = first[0] - last[0];
      expect(delta).toBeGreaterThan(10);
      const trace = JSON.stringify(samples.filter((s, i) => !i || s[0] !== samples[i - 1][0] || s[1] !== samples[i - 1][1]));
      expect(new Set(samples.map(s => s[0])).size, trace).toBeGreaterThan(4);
      samples.forEach(([h, y, top, gap], i) => {
        const prev = samples[Math.max(0, i - 1)];
        expect(prev[0] - h, trace).toBeGreaterThanOrEqual(-1);
        expect(Math.max(prev[0] - h, Math.abs(prev[1] - y)), trace).toBeLessThan(delta * 0.65);
        expect(Math.abs(middle ? top - first[2] : gap), trace).toBeLessThanOrEqual(2);
        expect(Math.abs(y - first[1] - (middle ? 0 : h - first[0])), trace).toBeLessThanOrEqual(2);
      });
    });
  }
});
