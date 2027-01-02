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
async function setup(page: Page, kind: Kind, middle: boolean, closed = false, count = 1, details = false) {
  let status = closed ? (kind === "draft" ? "submitted" : "answered_tap") : "open";
  let closing = 1;
  const cards = Array.from({ length: count }, (_, i) => ({ ...decision, ...(details && { see_more: "More details. ".repeat(242) }), message_id: "msg_" + (i + 1), status: "open" }));
  await page.route("**/v1/decisions/*", route => {
    if (route.request().method() === "POST") status = "answered_tap";
    return route.fulfill({ json: cards.map((card, i) => i < closing && status === "answered_tap"
      ? { ...card, status, chose: 0, answer_message_id: "child#4" } : card) });
  });
  await page.route("**/v1/drafts", route => {
    const { action } = route.request().postDataJSON();
    if (action !== "read") status = action === "send" ? "submitted" : "cancelled";
    return route.fulfill({ json: { owner: "writer", channel: "Email", recipient: "team@example.com", body: "Review", status } });
  });
  await page.goto("/index.html?demo=none");
  const id = kind === "direct" ? "msg_1" : "msg_9";
  const msg = { ids: [id], head_id: id, bubbles: ["Review"],
    ...(kind === "draft" ? { widget: { type: "draft" } } : { decision_ids: cards.map(card => card.message_id) }),
    ...(kind === "direct" && { card: decision.card, card_design: decision.card_design }) };
  const items = Array.from({ length: middle ? 51 : 26 }, (_, ord) =>
    ord === 25 ? { id: "card", ord, kind: "tool", tool: { name: "user_message", status: "done", msg } }
      : { id: "u" + ord, ord, kind: "user", text: "Message " + ord });
  await page.evaluate(items => {
    window.SwarmChat.receive({ type: "init", platform: "mac", lang: "en", theme: "light" });
    window.SwarmChat.receive({ type: "setSession", sessionId: "one", state: "idle", items });
  }, items);
  if (middle) {
    await page.waitForSelector("#root:not(.arriving)");
    const block = page.locator('[data-block-id="card:card"], [data-block-id="card:widget"]');
    await page.mouse.wheel(0, await block.evaluate(el => Math.floor(el.getBoundingClientRect().top - 160)));
    await page.waitForFunction(() => !window.SwarmChat.getState().stickToBottom);
    await expect(block).toBeInViewport();
  }
  return { items, closeFirst: (n: number) => { closing = n; status = "answered_tap"; } };
}

const selector = ".live-decision, .widget-draft";
// Reuse a browser per engine. Concurrent cold launches can starve the compositor
// while another case is measuring real requestAnimationFrame intervals.
base.describe.configure({ mode: "default" });
base.use({ viewport: { width: 600, height: 720 } });
for (const browserName of ["chromium", "webkit"] as const) base.describe(browserName, () => {
  const test = base.extend({ browserName });
  test.beforeEach(async ({ browser }) => {
    expect(browser.browserType().name()).toBe(browserName);
  });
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
    const { items } = await setup(page, "direct", false, true);
    const card = page.locator(selector);
    await expect(card).toHaveClass(/is-settled/);
    await expect(card).toContainText("First");
    await expect(card).not.toContainText("child#4");
    const session = (sessionId: string, rows: typeof items) => page.evaluate(({ sessionId, rows }) =>
      window.SwarmChat.receive({ type: "setSession", sessionId, state: "idle", items: rows }), { sessionId, rows });
    await session("two", items);
    await expect(card).toHaveClass(/is-settled/);
    await expect(card).toContainText("First");
    const tail = [{ id: "tail", ord: 26, kind: "user", text: "Latest" }];
    await session("three", tail);
    await expect(card).toHaveCount(0);
    await session("three", [...items, ...tail]);
    await expect(card).toHaveClass(/is-settled/);
    await expect(card).toContainText("First");
    await page.waitForTimeout(450);
    await expect(page.locator("body")).not.toHaveAttribute("data-unexpected-fold", "yes");
  });

  for (const destination of ["middle", "top", "bottom", "near bottom", "middle with consecutive inputs", "bottom after reversal"]) {
    test(`a delayed wheel scroll to the ${destination} @gate`, async ({ page }) => {
      const { items } = await setup(page, "projection", false, false, 3);
      if (destination === "top") {
        await page.evaluate(items => {
          // Keep the transcript long enough to avoid loading history during initial layout.
          for (let ord = 26; ord <= 50; ord++) items.push({ id: "u" + ord, ord, kind: "user", text: "Message " + ord });
          window.__swarmSent = [];
          window.SwarmChat.receive({ type: "setSession", sessionId: "older", state: "idle", items, hasOlder: true });
        }, items);
      }
      await expect(page.locator(".live-decision")).toHaveCount(3);
      await page.waitForSelector("#root:not(.arriving)");
      await page.waitForFunction(() => Math.abs(document.documentElement.scrollHeight - innerHeight - scrollY) <= 1);
      const result = await page.evaluate(async destination => {
        const scroll = (pixels: number) => new Promise<void>(resolve => {
          window.addEventListener("scroll", () => resolve(), { once: true });
          window.scrollBy(0, pixels);
        });
        const end = scrollY;
        const down = destination.includes("bottom");
        if (down) {
          window.dispatchEvent(new WheelEvent("wheel", { deltaY: destination === "bottom after reversal" ? -900 : -820 }));
          await scroll(-820);
        }
        const target = destination === "top" ? 0 : down ? end - (destination === "near bottom" ? 20 : 0) : end - 600;
        const inputs = destination === "middle with consecutive inputs" ? 3 : 1;
        const deltaY = (target - scrollY) / inputs;
        for (let i = 0; i < inputs; i++) {
          window.dispatchEvent(new WheelEvent("wheel", { deltaY }));
          await scroll(down ? 100 : -100);
        }
        // WebKit can deliver the rest of one wheel gesture after the 300 ms input window.
        await new Promise(resolve => setTimeout(resolve, 400));
        const before = window.__swarmSent.filter(m => m.action === "loadOlder").length;
        await scroll(target - scrollY);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { target, before, actual: scrollY, sticky: window.SwarmChat.getState().stickToBottom,
          loads: window.__swarmSent.filter(m => m.action === "loadOlder").length };
      }, destination);
      expect(result.before).toBe(0);
      expect(result.actual).toBe(result.target);
      expect(result.sticky).toBe(destination.includes("bottom"));
      expect(result.loads).toBe(destination === "top" ? 1 : 0);
      if (destination.includes("bottom")) {
        await page.evaluate(() => window.SwarmChat.receive({ type: "patch", sessionId: "one",
          upsert: [{ id: "next", ord: 26, kind: "user", text: "Next message" }] }));
        await expect(page.locator('[data-block-id="next"]')).toBeInViewport();
        await page.waitForFunction(() => Math.abs(document.documentElement.scrollHeight - innerHeight - scrollY) <= 1);
      }
    });
  }

  test("reduced motion completes immediately @gate", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await setup(page, "projection", false);
    const card = page.locator(selector);
    await card.getByRole("button", { name: /First/ }).click();
    await expect(card).toHaveClass(/is-settled/);
    await expect(card).toContainText("First");
    await expect(card).not.toContainText("child#4");
    expect(await card.evaluate(el => el.getAnimations().length)).toBe(0);
  });

  for (const scenario of ["stacked decisions", "simultaneous decisions", "overlapping decisions", "keyboard motion", "expanded details"]) {
    test(`keep visible content anchored during a fold with ${scenario} @gate`, async ({ page }) => {
      const simultaneous = scenario === "simultaneous decisions";
      const overlapping = scenario === "overlapping decisions";
      const stack = simultaneous || overlapping || scenario === "stacked decisions";
      const details = scenario === "expanded details";
      const { closeFirst } = await setup(page, "projection", true, false, stack ? 3 : 1, details);
      const first = page.locator(".live-decision").first();
      await expect(first.locator(".icard-radio")).toHaveCount(2);
      if (details) await first.locator("summary").click();
      await page.waitForTimeout(250);
      const lastClosing = page.locator(".live-decision").nth(simultaneous || overlapping ? 1 : 0);
      const bottom = await lastClosing.evaluate(el => Math.ceil(el.getBoundingClientRect().bottom));
      await page.mouse.wheel(0, bottom - (details ? 300 : overlapping ? 32 : -32));
      await page.waitForTimeout(450); // let wheel momentum settle before the remote update
      const target = stack ? '[data-card-msg="msg_3"]' : '[data-block-id="u28"]';
      const anchor = page.locator(simultaneous || overlapping ? target + " .icard-actions" : target);
      await expect(anchor).toBeInViewport();
      if (details) {
        await expect(first.locator("summary")).not.toBeInViewport();
        await expect(first.locator(".icard-radio").first()).toBeInViewport();
      } else {
        await expect(first).not.toBeInViewport();
        if (simultaneous) await expect(lastClosing).not.toBeInViewport();
        if (overlapping) {
          await expect(lastClosing).toBeInViewport();
          expect(await lastClosing.evaluate(el => el.getBoundingClientRect().top)).toBeLessThan(0);
          await page.exposeFunction("closeSecond", () => closeFirst(2));
        }
        closeFirst(simultaneous ? 2 : 1);
      }
      const frames = await anchor.evaluate(async (anchor, scenario) => {
        const box = document.querySelector(".live-decision")!;
        const second = document.querySelector('[data-card-msg="msg_2"]');
        const start = performance.now();
        let moving = false;
        let requested = false;
        let overlapped = false;
        const samples = [];
        do {
          const height = box.getBoundingClientRect().height;
          samples.push([height, anchor.getBoundingClientRect().top, Math.round(performance.now() - start),
            Number(box.getAnimations()[0]?.currentTime ?? -1)]);
          if (samples.length === 1) {
            if (scenario === "expanded details") box.querySelector("button")!.click();
            else window.SwarmChat.receive({ type: "decisionChanged", id: "msg_1" });
          }
          if (scenario === "keyboard motion" && !moving && height < samples[0][0] - 5 && box.getAnimations().length) {
            moving = true;
            const dock = { type: "dock", height: 290, keyboard: 210 };
            window.SwarmChat.receive({ ...dock, duration: 0.25, keyboardMoving: true });
            setTimeout(() => window.SwarmChat.receive({ ...dock, settled: true }), 250);
          }
          if (scenario === "overlapping decisions" && box.getAnimations().length) {
            if (!requested && height < samples[0][0] - 5) {
              requested = true;
              await (window as Window & { closeSecond(): Promise<void> }).closeSecond();
              window.SwarmChat.receive({ type: "decisionChanged", id: "msg_2" });
            }
            if (second?.getAnimations().length) overlapped = true;
          }
          // Sample after the transcript's scroll frame has applied its pin.
          await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        } while (performance.now() - start < 850 || ((box.getAnimations().length || second?.getAnimations().length) && performance.now() - start < 3000));
        return { samples, moving, overlapped };
      }, scenario);
      await expect(first).toHaveClass(/is-settled/);
      await expect(first).toContainText("First");
      if (simultaneous || overlapping) {
        await expect(lastClosing).toHaveClass(/is-settled/);
        await expect(lastClosing).toContainText("First");
        expect(await lastClosing.evaluate(el => el.getAnimations().length)).toBe(0);
      }
      if (overlapping) expect(frames.overlapped, JSON.stringify(frames.samples)).toBe(true);
      expect(await first.evaluate(el => el.getAnimations().length), JSON.stringify(frames.samples)).toBe(0);
      expect(frames.moving).toBe(scenario === "keyboard motion");
      const tops = frames.samples.map(([, y]) => y);
      expect(Math.max(...tops) - Math.min(...tops), JSON.stringify(frames.samples)).toBeLessThanOrEqual(2);
    });
  }

  for (const [kind, middle] of [["direct", false], ["projection", true], ["draft", false], ["draft", true]] as const) {
    test(`${kind} live fold at ${middle ? "middle" : "bottom"} @gate`, async ({ page }) => {
      await setup(page, kind, middle);
      const card = page.locator(selector);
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
          frames.push([rect.height, scrollY, rect.top, document.documentElement.scrollHeight - innerHeight - scrollY,
            Math.round(performance.now() - start), Number(box.getAnimations()[0]?.currentTime ?? -1)]);
          if (frames.length === 1) button.click();
          const elapsed = performance.now() - start;
          if (elapsed < 850 || (box.getAnimations().length && elapsed < 3000)) requestAnimationFrame(frame);
          else resolve(frames);
        }
        frame();
      }));
      await expect(card).toContainText(kind === "draft" ? (middle ? "Cancelled" : "Submitted") : "First");
      if (kind !== "draft") await expect(card).toHaveClass(/is-settled/);
      // Keep the original 850ms motion checks even if a slow browser needs more
      // frames to settle. Check continuity through the final return to auto height.
      const end = samples.findIndex(s => s[4] >= 850);
      const initial = end < 0 ? samples : samples.slice(0, end + 1);
      const first = samples[0];
      expect(samples.at(-1)![5]).toBe(-1);
      const delta = first[0] - initial.at(-1)![0];
      expect(delta).toBeGreaterThan(10);
      const trace = JSON.stringify(samples.filter((s, i) => !i || s[0] !== samples[i - 1][0] || s[1] !== samples[i - 1][1]));
      expect(new Set(initial.map(s => s[0])).size, trace).toBeGreaterThan(4);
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
