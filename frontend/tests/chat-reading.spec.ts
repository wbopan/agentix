import { expect, test as base, type Page } from "@playwright/test";

const items = Array.from({ length: 25 }, (_, ord) => ({
  id: "r" + ord, ord, ts: 100 + ord, kind: "agent",
  text: "Reply **number** " + ord + ".\n\nA second paragraph for testing.",
}));
async function receive(page: Page, msg: Record<string, unknown>) {
  await page.evaluate(msg => window.SwarmChat!.receive(msg), msg);
}
async function open(page: Page, extra: Record<string, unknown> = {}) {
  await page.goto("/index.html?demo=none");
  await receive(page, { type: "init", platform: "mac", lang: "en" });
  await receive(page, { type: "dock", height: 100, keyboard: 0 });
  await receive(page, { type: "setSession", state: "idle", sessionId: "chat", items, ...extra });
  await page.waitForSelector("#root:not(.arriving)");
}
const reads = (page: Page) => page.evaluate(() => window.__swarmSent.filter(m => m.action === "markReadReached"));
const copied = (page: Page) => page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").at(-1)?.text);
const fence = (lang: string, text: string) => ["```" + lang, text, "```"].join("\n");
base.describe.configure({ mode: "default" });
for (const browserName of ["chromium", "webkit"] as const) base.describe(browserName, () => {
  const test = base.extend({ browserName, viewport: { width: 920, height: 620 } });
  const west = test.extend({ timezoneId: "America/Los_Angeles" });
  test("a long frame during table layout catches up without replaying the entrance @gate", async ({ page }) => {
    await page.clock.install();
    await open(page);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2000));
    const gap = () => page.evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY);
    expect(Math.abs(await gap())).toBeLessThanOrEqual(2);
    const text = "| Step | Result |\n|---|---|\n" +
      Array.from({ length: 25 }, (_, i) => `| ${i} | Ready |`).join("\n");
    await receive(page, { type: "patch", sessionId: "chat",
      upsert: [{ id: "table", ord: 25, ts: 125, kind: "agent", text }] });
    // Let the compositor finish the entrance while the page misses its frames.
    await page.clock.runFor(16);
    await expect(page.locator(".md-table-wrap tbody tr")).toHaveCount(25);
    await page.waitForTimeout(850);
    expect(await gap()).toBeGreaterThan(300);
    await page.clock.fastForward(850);
    expect(Math.abs(await gap())).toBeLessThanOrEqual(2);
    await page.clock.resume();
  });
  west("local clock hints honor the date and leave code, links and ambiguous zones alone", async ({ page }) => {
    await page.clock.setFixedTime(new Date("2027-01-15T12:00:00Z"));
    const text = "Winter **2027-01-02 17:30 UTC**. Summer 2027-07-02 17:30 UTC. Check 1:30 HKT.\n\n" +
      "Skip 09:00 CST, 25:00 GMT, 08:30 UTC+8, 2027-02-30 02:00 UTC and 12:34:56 UTC.\n\n" +
      "[10:00 EST](https://example.test) and `10:00 PST`. <i>09:30 EDT</i>";
    await open(page, { items: [{ ...items[0], text }] });
    const body = page.locator(".agent-body");
    const times = body.locator("time[data-offset]");
    await expect(times).toHaveCount(4);
    for (const [index, expected] of ["2027-01-02 09:30", "2027-07-02 10:30", "09:30 previous day", "05:30"].entries()) {
      await times.nth(index).hover();
      await expect(times.nth(index)).toHaveAttribute("title", "Local time " + expected);
    }
    await expect(body.locator("strong")).toHaveText("2027-01-02 17:30 UTC");
    await expect(body.locator("code")).toHaveText("10:00 PST");
    await expect(body.locator("a time, code time, i")).toHaveCount(0);
    await expect(body).toContainText("<i>09:30 EDT</i>");
  });
  test("quiet updates stay visible outside the New divider and read receipt", async ({ page }) => {
    const reply = (ts: number, notify: boolean) => ({
      id: "reply" + ts, ord: ts, ts, kind: "tool", tool: { name: "user_message", status: "done",
        msg: { ids: ["msg_" + ts], bubbles: ["Update " + ts], notify } },
    });
    await open(page, { unreadBoundary: 99, items: [reply(100, false), reply(101, true), reply(102, false)] });
    await expect(page.locator(".agent-body")).toHaveText(["Update 100", "Update 101", "Update 102"]);
    await expect(page.locator(".unread-sep + *")).toContainText("Update 101");
    await expect.poll(() => reads(page)).toEqual([{ action: "markReadReached", sessionId: "chat", ts: 101 }]);
  });
  test("a long unread visit starts at New, holds until the tail and retains its marker", async ({ page }) => {
    await open(page, { unreadBoundary: 109 });
    const mark = page.locator(".unread-sep");
    await expect(mark).toBeInViewport();
    expect(await mark.evaluate(el => el.nextElementSibling?.getAttribute("data-block-id"))).toBe("r10");
    await page.waitForTimeout(750);
    expect(await reads(page)).toEqual([]);
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerState").at(-1).belowUnreadCount)).toBeGreaterThan(1);
    await receive(page, { type: "command", name: "scrollToBottom" });
    await expect.poll(() => reads(page)).toEqual([{ action: "markReadReached", sessionId: "chat", ts: 124 }]);
    await expect(mark).toHaveCount(1);
    await receive(page, { type: "composerSent" });
    await expect(mark).toHaveCount(0);
  });
  test("inactive, hidden and replaced visits cannot acknowledge a short tail", async ({ page }) => {
    await open(page, { unreadBoundary: 122 });
    await receive(page, { type: "setWindowActive", active: false });
    await expect(page.locator(".unread-sep")).toBeInViewport();
    await page.waitForTimeout(750);
    expect(await reads(page)).toEqual([]);
    await receive(page, { type: "setHidden", hidden: true });
    await receive(page, { type: "setWindowActive", active: true });
    await page.waitForTimeout(750);
    expect(await reads(page)).toEqual([]);
    await receive(page, { type: "setHidden", hidden: false });
    await receive(page, { type: "setSession", sessionId: "next", state: "idle", items, unreadBoundary: 123 });
    await expect.poll(() => reads(page)).toEqual([{ action: "markReadReached", sessionId: "next", ts: 124 }]);
  });
  test("the read timer starts only after reconnecting and closing an expanded view", async ({ page }) => {
    await open(page, { unreadBoundary: 99, connection: { state: "offline" },
      items: [{ ...items[0], text: fence("text", "Unseen while offline") }] });
    await expect(page.locator(".unread-sep")).toBeInViewport();
    await page.waitForTimeout(750);
    expect(await reads(page)).toEqual([]);
    await page.getByRole("button", { name: "Expand", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await receive(page, { type: "patch", sessionId: "chat", connection: "" });
    await page.waitForTimeout(750);
    expect(await reads(page)).toEqual([]);
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.waitForTimeout(250);
    expect(await reads(page)).toEqual([]);
    await expect.poll(() => reads(page)).toEqual([{ action: "markReadReached", sessionId: "chat", ts: 100 }]);
  });
  test("pending messages above the composer reduce the area for reading and finding replies @gate", async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 740 });
    await page.goto("/index.html?demo=none");
    await receive(page, { type: "init", platform: "ios", phone: true, lang: "en" });
    await receive(page, { type: "dock", height: 120, keyboard: 0, panel: [18, 357, 100] });
    const pending = { id: "pending", ord: 0, ts: 95, kind: "user", local: "failed",
      text: "Start with the release notes and ask another reviewer for feedback." };
    const replies = items.map((it, i) => ({ ...it, ord: i + 1,
      text: i === 12 ? "Unique target" : "This is the latest update for you." }));
    await receive(page, { type: "setSession", sessionId: "chat", state: "idle", unreadBoundary: 99, items: [pending, ...replies] });
    await expect(page.locator("#root:not(.arriving)")).toBeVisible();
    const tray = page.locator(".pending-card");
    await expect(tray).toBeVisible();
    const tail = page.locator('[data-block-id="r24"] .agent-body');
    const overlap = () => tail.evaluate(el => {
      const a = el.getBoundingClientRect(), b = document.querySelector(".pending-card")!.getBoundingClientRect();
      const x = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2, y = a.top + a.height / 2;
      return { distance: y - (b.top + b.height / 2), covered: !!document.elementFromPoint(x, y)?.closest(".pending-card") };
    });
    await page.mouse.move(74, 130);
    await page.mouse.wheel(0, Math.round((await overlap()).distance));
    await expect.poll(async () => (await overlap()).covered).toBe(true);
    await page.waitForTimeout(900);
    expect((await overlap()).covered).toBe(true);
    expect.soft(await reads(page)).toEqual([]);
    const offset = await page.evaluate(() => {
      window.ChatFind!.find("Unique target");
      const match = ([...CSS.highlights.get("chat-find-active")!][0] as Range).getBoundingClientRect();
      return match.top + match.height / 2 - document.querySelector(".pending-card")!.getBoundingClientRect().top / 2;
    });
    expect.soft(Math.abs(offset)).toBeLessThan(2);
    await receive(page, { type: "command", name: "scrollToBottom" });
    await expect.poll(async () => (await overlap()).covered).toBe(false);
    await expect.poll(() => reads(page)).toEqual([{ action: "markReadReached", sessionId: "chat", ts: 124 }]);
  });
  for (const kind of ["text", "draft"]) test(`quiet ${kind} leaves the jump-to-latest badge unchanged while reading history`, async ({ page }) => {
    const reply = (ts: number, notify: boolean, draft = false) => ({
      id: "new" + ts, ts, ord: ts, kind: "tool", tool: { name: "user_message", status: "done",
        msg: { ids: ["msg_" + ts], bubbles: ["Reply " + ts + ".\n\nA second paragraph."], notify,
          widget: draft ? { type: "draft", channel: "Email", recipient: "Team", body: "Hello" } : undefined } },
    });
    await open(page, { readTracking: true, items: items.map(item => reply(item.ts, true)) });
    await page.mouse.wheel(0, -920);
    await page.waitForFunction(() => !window.SwarmChat!.getState!().stickToBottom);
    const badge = () => page.evaluate(() => {
      const state = window.__swarmSent.filter(m => m.action === "composerState").at(-1);
      return { tail: state?.below, count: state?.belowUnreadCount, dividers: document.querySelectorAll(".unread-sep").length };
    });
    const append = async (ts: number, notify: boolean) => {
      await receive(page, { type: "patch", sessionId: "chat", upsert: [reply(ts, notify, kind === "draft")] });
      await expect(page.locator(`[data-block-id="new${ts}:${kind === "draft" ? "widget" : "b0"}"]`)).toBeAttached();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    };
    const clear = { tail: "", count: 0, dividers: 0 };
    const unread = { tail: "unread", count: 1, dividers: 1 };
    await expect.poll(badge).toEqual(clear);
    await append(125, false);
    expect(await badge()).toEqual(clear);
    await append(126, true);
    await expect.poll(badge).toEqual(unread);
    await append(127, false);
    expect(await badge()).toEqual(unread);
    expect(await reads(page)).toEqual([]);
  });
  test("an already read chat tracks incoming replies without repositioning the reader", async ({ page }) => {
    await open(page, { readTracking: true });
    await expect(page.locator(".unread-sep")).toHaveCount(0);
    const anchor = await page.evaluate(() => scrollY - 920);
    await page.mouse.wheel(0, -920);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(anchor, 0);
    await page.waitForFunction(() => !window.SwarmChat!.getState!().stickToBottom);
    await receive(page, { type: "patch", upsert: [
      { id: "new", ts: 125, ord: 25, kind: "agent", text: "Just arrived" },
      { id: "new2", ts: 126, ord: 26, kind: "agent", text: "And another" },
    ] });
    await expect(page.locator(".unread-sep")).toHaveCount(1);
    await page.waitForTimeout(750);
    expect(await reads(page)).toEqual([]);
    expect(await page.evaluate(() => scrollY)).toBeCloseTo(anchor, 0);
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerState").at(-1).belowUnreadCount)).toBe(2);
    await receive(page, { type: "command", name: "scrollToBottom" });
    await expect.poll(() => reads(page)).toHaveLength(1);
    await receive(page, { type: "patch", upsert: [{ ...items[0], id: "third", ord: 27, ts: 127 }] });
    await expect.poll(() => reads(page)).toEqual([126, 127].map(ts => ({ action: "markReadReached", sessionId: "chat", ts })));
  });
  test("a short reply starts its read timer when the entrance opens from zero height", async ({ page }) => {
    await open(page, { readTracking: true, items: [{ ...items[0], kind: "user", text: "Hello" }] });
    await page.evaluate(() => {
      // Hold the real entrance at its first frame, before the read check runs.
      const observer = new MutationObserver(() => {
        const row = document.querySelector('[data-block-id="incoming"]');
        const opening = row?.getAnimations().find(a => a.effect instanceof KeyframeEffect &&
          a.effect.getKeyframes().some(k => k.height === "0px"));
        if (!opening) return;
        observer.disconnect();
        opening.pause();
        opening.currentTime = 0;
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    await receive(page, { type: "patch", upsert: [{ ...items[1], id: "incoming", text: "Hello back" }] });
    const row = page.locator('[data-block-id="incoming"]');
    await expect(row).toBeAttached();
    await expect.poll(() => row.evaluate(el => el.getBoundingClientRect().height)).toBe(0);
    await page.waitForTimeout(700);
    expect(await reads(page)).toEqual([]);
    await row.evaluate(el => el.getAnimations().filter(a => a.playState === "paused").forEach(a => a.play()));
    await expect(row).toBeInViewport();
    await expect.poll(() => reads(page)).toEqual([{ action: "markReadReached", sessionId: "chat", ts: 101 }]);
  });
  test("a loading placeholder lands once on the unread boundary and refresh preserves the reader", async ({ page }) => {
    await open(page, { unreadBoundary: 106, items: [], state: "loading" });
    await receive(page, { type: "patch", state: "idle", loading: false, upsert: items });
    await expect(page.locator(".unread-sep")).toBeInViewport();
    await page.mouse.wheel(0, 380);
    await expect(page.locator(".unread-sep")).not.toBeInViewport();
    await receive(page, { type: "setSession", sessionId: "chat", items, state: "idle", unreadBoundary: 106 });
    await expect(page.locator(".unread-sep")).not.toBeInViewport();
    expect(await reads(page)).toEqual([]);
  });
  test("Find searches across markup, keeps position across paging and leaves text intact", async ({ page }) => {
    await open(page, { hasOlder: true });
    const html = await page.locator('[data-block-id="r0"] .agent-body').innerHTML();
    const result = await page.evaluate(() => window.ChatFind!.find("REPLY number"));
    expect(result).toEqual({ index: 1, total: 25, hasOlder: true });
    await expect(page.locator('[data-block-id="r0"]')).toBeInViewport();
    expect(await page.evaluate(() => window.ChatFind!.findStep(-1).index)).toBe(25);
    await page.evaluate(() => window.ChatFind!.searchEarlier());
    expect(await page.evaluate(() => window.__swarmSent.some(m => m.action === "loadOlder"))).toBe(true);
    await receive(page, { type: "patch", hasOlder: false, upsert: [{ ...items[0], id: "older", ord: -1, ts: 90 }] });
    await expect.poll(() => page.evaluate(() => window.ChatFind!.findJump())).toEqual({ index: 26, total: 26, hasOlder: false });
    expect(await page.evaluate(() => [...CSS.highlights.get("chat-find-active")!][0].toString())).toBe("Reply number");
    expect(await page.evaluate(() => window.ChatFind!.find(".*[").total)).toBe(0);
    await page.evaluate(() => window.ChatFind!.findClear());
    expect(await page.locator('[data-block-id="r0"] .agent-body').innerHTML()).toBe(html);
    expect(await page.evaluate(() => window.SwarmChat!.scrollToItem!("missing"))).toBe(false);
    expect(await page.evaluate(() => window.SwarmChat!.scrollToItem!("r10"))).toBe(true);
    await expect(page.locator('[data-block-id="r10"]')).toBeInViewport();
  });
  test("Search earlier reveals a first hit without chasing new messages or a cleared query", async ({ page }) => {
    await open(page, { hasOlder: true });
    await page.evaluate(() => {
      window.ChatFind!.find("blue marble");
      window.ChatFind!.searchEarlier();
    });
    const first = { ...items[0], id: "first", text: "The blue marble", ord: -1 };
    await receive(page, { type: "patch", upsert: [first], hasOlder: true });
    await expect(page.getByText(first.text)).toBeInViewport();
    await page.evaluate(() => {
      window.ChatFind!.find("last page");
      window.ChatFind!.searchEarlier();
      window.ChatFind!.findClear();
    });
    await receive(page, { type: "patch", upsert: [
      { ...first, id: "early", text: "The last page", ord: -2 },
      { ...first, id: "new", text: "A live update on the last page", ord: 50 },
    ], hasOlder: false });
    await expect(page.getByText("The last page", { exact: true })).toBeVisible();
    await expect(page.getByText(first.text)).toBeInViewport();
    expect(await page.evaluate(() => CSS.highlights.has("chat-find-active"))).toBe(false);
  });
  test("explicit message IDs resolve to the correct bubble without guessing step numbers", async ({ page }) => {
    const msg = { ids: ["msg_1", "msg_2"], head_id: "msg_1", bubbles: ["First", "Second"] };
    await open(page, { items: [
      { id: "original", ord: 0, ts: 100, kind: "tool", tool: { status: "done", name: "user_message", msg } },
      { id: "input", ord: 1, ts: 101, kind: "user", text: "Next", message_id: "peer#9" },
    ] });
    expect(await page.evaluate(() => ["original", "msg_1", "msg_2", "peer#9", "1", "other#9"].map(id =>
      window.SwarmChat!.scrollToItem!(id, false)))).toEqual([true, true, true, true, false, false]);
  });
  test("Find reveals clamped text and never stitches together separate lines, controls or cells", async ({ page }) => {
    const prompt = Array.from({ length: 80 }, (_, i) => "Instruction " + i).join("\n") + "\nHidden target";
    await open(page, { items: [
      { id: "ask", kind: "user", ord: 0, ts: 101, text: prompt },
      { id: "reply", kind: "agent", ord: 1, ts: 102, text: "A **green** forest\nBranch\n\n|North|Side|\n|---|---|\n|A|B|" },
    ] });
    const find = (q: string) => page.evaluate(q => window.ChatFind!.find(q).total, q);
    await expect(page.locator(".user-bubble")).toHaveClass(/clamp/);
    expect(await find("green forest")).toBe(1);
    expect(await find("forestBranch")).toBe(0);
    expect(await find("NorthSide")).toBe(0);
    expect(await find("Show More")).toBe(0);
    expect(await find("hidden target")).toBe(1);
    await expect(page.locator(".user-bubble")).toHaveClass(/open/);
    await expect.poll(() => page.evaluate(() => {
      const range = [...CSS.highlights.get("chat-find-active")!][0] as Range;
      const box = range.getBoundingClientRect();
      return box.top > 0 && box.bottom <= innerHeight - 100 && range.toString() === "Hidden target";
    })).toBe(true);
  });
  test("resizing the reading pane preserves the first visible reply across reflow", async ({ page }) => {
    const body = "Each observation is preliminary and the remainder is checked in sequence. ".repeat(5);
    const replies = items.map(item => ({ ...item, text: "Entry " + item.ord + "\n\n" + body }));
    await open(page, { items: replies });
    await page.evaluate(() => window.SwarmChat!.scrollToItem!("r12", false));
    await expect(page.locator('[data-block-id="r12"]')).toBeInViewport();
    const anchor = await page.locator(".transcript-blocks [data-block-id]").evaluateAll(els => {
      const el = els.find(e => e.getBoundingClientRect().bottom > 0)!;
      return { id: el.getAttribute("data-block-id"), top: el.getBoundingClientRect().top };
    });
    const row = page.locator(`[data-block-id="${anchor.id}"]`);
    for (const width of [672, 500, 980, 370, 920]) {
      await page.setViewportSize({ width, height: 620 });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const top = await row.evaluate(el => el.getBoundingClientRect().top);
      expect(Math.abs(top - anchor.top), "reading position at " + width).toBeLessThan(4);
    }
  });
  test("transcript edge keys preserve a reader's position across incoming replies and restore tail following", async ({ page }) => {
    await open(page);
    const atBottom = () => page.evaluate(() => document.documentElement.scrollHeight - scrollY - innerHeight < 2);
    await expect.poll(atBottom).toBe(true);
    await page.keyboard.press("Meta+ArrowUp");
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
    await receive(page, { type: "patch", upsert: [{ ...items[1], id: "later", ord: 27, text: "Later" }] });
    await expect(page.getByText("Later", { exact: true })).toHaveCount(1);
    await expect(page.locator('[data-block-id="r0"]')).toBeInViewport();
    await page.keyboard.press("End");
    await expect.poll(atBottom).toBe(true);
    await page.keyboard.press("Home");
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
    await page.keyboard.press("Meta+ArrowDown");
    await expect.poll(atBottom).toBe(true);
    await receive(page, { type: "patch", upsert: [{ ...items[1], id: "new", ord: 28, text: "At the end" }] });
    await expect(page.getByText("At the end")).toBeInViewport();
    await expect.poll(atBottom).toBe(true);
  });
  test("tablet pointer hover waits for travel after scrolling and clears on touch", async ({ page }) => {
    await open(page);
    await receive(page, { type: "init", platform: "ios", phone: false });
    const bubble = page.locator(".agent-bubble").nth(22);
    await bubble.hover();
    await expect(bubble.locator(".msg-hover-bar")).toBeVisible();
    await page.mouse.wheel(0, -200);
    await expect(page.locator(".msg-hover-bar:visible")).toHaveCount(0);
    const next = page.locator(".agent-bubble").nth(20);
    await expect(next).toBeInViewport();
    await next.hover({ position: { x: 30, y: 20 } });
    await expect(page.locator(".msg-hover-bar:visible")).toHaveCount(1);
    await page.locator("#root").dispatchEvent("pointerdown", { pointerType: "touch" });
    await expect(page.locator(".msg-hover-bar:visible")).toHaveCount(0);
  });

  const phone = base.extend({ browserName, isMobile: true, hasTouch: true, viewport: { width: 393, height: 852 } });
  test("a checklist resolves a delayed member and follows reassignment without a title change", async ({ page }) => {
    const progress = { groups: [{ steps: [{ id: "c1", title: "Verify with @reader", status: "working" }] }] };
    await open(page, { state: "working", progress, items: [{ id: "question", ord: 1, kind: "user", ts: 100, text: "Review" }] });
    await receive(page, { type: "command", name: "toggleProgress" });
    const row = page.locator(".live-card .progress-title");
    await expect(row).toHaveText("Verify with @reader");
    for (const conversation of ["one", "two"]) {
      await receive(page, { type: "patch", members: [{ name: "reader", label: "Reader", conversation }] });
      await expect(row.getByRole("link", { name: "Reader" })).toHaveAttribute("data-open-member", conversation);
    }
    await row.getByRole("link").click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember").map(m => m.sessionId))).toEqual(["two"]);
    await receive(page, { type: "patch", members: [] });
    await expect(row).toHaveText("Verify with @reader");
    await expect(row.getByRole("link")).toHaveCount(0);
  });

  phone("a trailing checklist link can be tapped at its center on a narrow phone @gate", async ({ page }) => {
    expect(page.viewportSize()).toEqual({ width: 393, height: 852 });
    await page.goto("/index.html?demo=none");
    await receive(page, { type: "init", platform: "ios", phone: true, lang: "en" });
    await receive(page, { type: "dock", height: 120, keyboard: 0, panel: [23, 347, 112] });
    const progress = { groups: [{ steps: [
      { id: "c0", title: "Record baseline.md", status: "completed" },
      { id: "c1", title: "Verify device click flows with @ui-builder", status: "working" },
      { id: "c2", title: "Check iPad layout", status: "working" },
    ] }] };
    await receive(page, { type: "setSession", state: "working", sessionId: "chat", progress,
      members: [{ name: "ui-builder", conversation: "worker-demo-1", shape: "asterisk", color: "#405060" }],
      items: [{ id: "request", ord: 1, kind: "user", ts: 100, text: "Verify the layout" }] });
    await page.waitForSelector("#root:not(.arriving)");
    await receive(page, { type: "command", name: "toggleProgress" });
    const card = page.locator(".live-card.checklist-card");
    const link = card.getByRole("link", { name: "ui-builder" });
    await expect(link).toBeVisible();
    const opens = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember").map(m => m.sessionId));
    for (const width of [393, 320]) {
      await page.setViewportSize({ width, height: 852 });
      await receive(page, { type: "dock", height: 120, keyboard: 0, panel: [23, width - 46, 112] });
      await expect.poll(() => card.evaluate(el => Math.round(el.getBoundingClientRect().width))).toBe(width - 46);
      // Hit the center reported to accessibility, without scrolling the clipped title into view.
      const point = await link.evaluate(el => {
        const r = el.getBoundingClientRect(), title = el.parentElement!.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return { x, y, right: r.right, edge: title.right, hit: el.contains(document.elementFromPoint(x, y)) };
      });
      expect(point.hit, "Center hit at " + width + ": " + JSON.stringify(point)).toBe(true);
      expect(point.right).toBeLessThanOrEqual(point.edge + 1);
      await expect(card.getByText("Check iPad layout")).toBeInViewport();
      await page.touchscreen.tap(point.x, point.y);
      await expect.poll(opens).toEqual(width === 393 ? ["worker-demo-1"] : ["worker-demo-1", "worker-demo-1"]);
    }
  });

  test("an incremental unread boundary never moves a reader or splits the source from a reply", async ({ page }) => {
    // Start a fresh turn. Explicit messages hide raw assistant prose in the same turn.
    await open(page, { items: [...items, { id: "question", ord: 25, kind: "user", ts: 124, text: "Review" }] });
    const anchor = await page.evaluate(() => scrollY - 800);
    await page.mouse.wheel(0, -800);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(anchor, 0);
    await expect(page.locator('[data-block-id="r24"]')).not.toBeInViewport();
    const upsert = [{ id: "answer", ord: 26, kind: "tool", ts: 125, tool: {
      name: "user_message", status: "done", msg: {
        ids: ["msg_1"], head_id: "msg_1", bubbles: ["Message from @reader"], referenced_agent_ids: ["reader"],
        attached_outputs: [{ name: "Checklist", ref: "checklist.md", kind: "file" }],
      },
    } }];
    await receive(page, { type: "patch", sessionId: "chat", upsert, unreadBoundary: 124,
      members: [{ name: "reader", label: "Reader", conversation: "review", color: "#405060", shape: "asterisk" }] });
    await page.evaluate(() => window.SwarmChat!.setUnreadBoundary!(124, false));
    await expect(page.locator(".unread-sep + [data-block-type=ref-source]")).toHaveCount(1);
    await expect(page.locator(".unread-sep")).not.toBeInViewport();
    await page.waitForTimeout(720);
    expect(await reads(page)).toEqual([]);
    expect(Math.abs(await page.evaluate(() => scrollY) - anchor)).toBeLessThan(2);
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerState").at(-1).belowUnreadCount)).toBe(1);
    await receive(page, { type: "command", name: "scrollToBottom" });
    await expect.poll(() => reads(page)).toEqual([{ action: "markReadReached", sessionId: "chat", ts: 125 }]);
  });

  test("a prolonged wait for the first step remains legible and returns to normal on activity", async ({ page }) => {
    await page.clock.install();
    const now = Date.now() / 1000;
    await open(page, { working: true, state: "working", items: [
      { id: "wake", ord: 1, kind: "inbox", sender: "reviewer", seq: 1, text: "Check this", ts: now - 31 },
    ] });
    const capsule = page.locator(".working-capsule");
    const time = capsule.locator(".live-elapsed");
    await expect(capsule).toContainText("Thinking");
    await expect(time).toHaveText(/\d+s/);
    const height = await capsule.evaluate(el => el.clientHeight);
    await page.clock.fastForward(16_000);
    await expect(capsule).toContainText("Still working");
    await expect(time).toHaveText(/\d+s/);
    expect(await capsule.evaluate(el => el.clientHeight)).toBe(height);
    await receive(page, { type: "patch", upsert: [
      { id: "first", ord: 2, kind: "thought", live: true, ts: now + 16, text: "Checking the report." },
    ] });
    await expect(capsule).not.toContainText("Still working");
    await expect(time).toHaveText("");
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "retryLoad"))).toEqual([]);
  });

  test("a working capsule adds time only for long tools and clears it on a terminal error", async ({ page }) => {
    const now = Date.now() / 1000;
    const tool = { id: "task", ord: 2, kind: "tool", ts: now - 30, tool: { name: "run_command", status: "running", detail: "Run checks" } };
    await open(page, { working: true, state: "working", items: [
      { id: "ask", ord: 1, kind: "user", text: "Check", ts: now - 45 }, tool,
    ] });
    const capsule = page.locator(".working-capsule");
    const time = capsule.locator(".live-elapsed");
    await expect(time).toHaveText(/\d+s/);
    const height = await capsule.evaluate(el => el.clientHeight);
    await receive(page, { type: "patch", upsert: [{ ...tool, id: "next", ord: 3, ts: Date.now() / 1000 }] });
    await expect(time).toBeHidden();
    expect(await capsule.evaluate(el => el.clientHeight)).toBe(height);
    await receive(page, { type: "patch", working: false, state: "idle", upsert: [
      { id: "failure", ord: 4, kind: "error", text: "Rate limited (HTTP 429)", ts: now + 5 },
    ] });
    await expect(capsule.locator(".live-error").first()).toBeVisible();
    await expect(capsule.locator(".live-capsule-body")).toContainText("Rate limited");
    await expect(time).toBeHidden();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerState").at(-1).canContinue)).toBe(true);
    await capsule.locator(".live-shell").click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "agentMenu").at(-1)))
      .toMatchObject({ sessionId: "chat", tab: "steps", itemId: "failure" });
  });

  test("an earlier control keeps keyboard focus in view through subsequent replies", async ({ page }) => {
    const history = [
      { id: "failure", ord: 1, kind: "error", text: "Request timed out\nTry again", ts: 1 },
      ...items.map((item, i) => ({ ...item, ord: i + 2 })),
    ];
    await open(page, { items: history });
    const details = page.locator(".failure-details");
    await expect(details).not.toBeInViewport();
    await details.focus();
    await expect(details).toBeFocused();
    await receive(page, { type: "patch", sessionId: "chat", upsert: [
      { id: "later", ord: 100, ts: 160, kind: "agent", text: "A later reply" },
    ] });
    await expect(page.getByText("A later reply")).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerState").at(-1)?.below))
      .toEqual(expect.any(String));
    await expect(details).toBeInViewport();
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "agentMenu").at(-1)?.itemId)).toBe("failure");
  });

  test("the full error and the exact context boundary remain reachable after a later turn", async ({ page }) => {
    const error = "Context length exceeded\n" + "line 1\n".repeat(40) + "last line";
    await open(page, { items: [
      { id: "ask", ord: 1, kind: "user", text: "Check", ts: 101 },
      { id: "previous-error", ord: 2, kind: "error", text: error, ts: 102 },
      { id: "later", ord: 3, kind: "user", text: "New request", ts: 103 },
      { id: "event", ord: 4, kind: "event", event: "recycled", text: "Context recycled", meta: { trigger: "manual" }, ts: 104 },
      { id: "reply", ord: 5, kind: "agent", text: "Done", ts: 105 },
    ] });
    const failure = page.locator(".block-failure");
    await expect(failure.locator("summary")).toHaveText("Context limit reached");
    await expect(failure.locator(".failure-body")).toBeHidden();
    await failure.locator("summary").click();
    expect(await failure.locator(".failure-body").textContent()).toBe(error);
    await expect(failure.locator("summary")).toBeInViewport();
    await failure.getByRole("button", { name: "Details" }).click();
    const boundary = page.locator(".boundary-details");
    await expect(boundary).toContainText("Manual");
    await boundary.press("Enter");
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "agentMenu").map(m => m.itemId)))
      .toEqual(["previous-error", "event"]);
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "send"))).toEqual([]);
  });

  test("a referenced peer's status follows patches and disappears when the peer is idle", async ({ page }) => {
    const peer = { name: "reader", label: "Reader", conversation: "review", color: "#405060", shape: "asterisk" };
    const members = (state: string) => [{ ...peer, state }];
    await open(page, { members: members("working"), items: [{ id: "answer", ord: 1, ts: 110, kind: "tool", tool: {
      name: "user_message", status: "done", msg: {
        ids: ["msg_1"], head_id: "msg_1", bubbles: ["Ask @reader"], referenced_agent_ids: ["reader"], last_message: true,
      },
    } }] });
    const source = page.locator(".turn-source-who");
    const caption = () => source.evaluate(el => getComputedStyle(el, "::after").content);
    await expect.poll(caption).toContain("Working");
    await receive(page, { type: "patch", members: members("asking") });
    await expect.poll(caption).toContain("Needs input");
    const chip = page.locator(".agent-body .member-ref");
    await chip.hover();
    await expect(chip).toHaveAttribute("title", "@reader\nNeeds input");
    await expect(chip).toHaveAttribute("tabindex", "0");
    await chip.focus();
    await receive(page, { type: "patch", members: members("failed") });
    await expect.poll(caption).toContain("Failed");
    await expect(chip).toHaveAttribute("title", "@reader\nFailed");
    await expect(chip).toBeFocused();
    await receive(page, { type: "patch", members: members("still") });
    await expect.poll(caption).toBe("none");
    await expect(chip).toHaveAttribute("title", "@reader\nIdle");
    await chip.press("Enter");
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember" && m.sessionId === "review"))).toHaveLength(1);
    await source.locator(".member-ref").click();
    expect(await page.evaluate(() => window.__swarmSent.some(m => m.action === "openMember" && m.sessionId === "review"))).toBe(true);
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember" && m.sessionId === "review"))).toHaveLength(2);
  });

  test("a narrow listing keeps the language and all controls on one line", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const src = Array.from({ length: 48 }, (_, i) => "const line" + i + " = " + i + ";").join("\n");
    await open(page, { items: [{ ...items[0], text: fence("typescript", src) }] });
    const header = page.locator(".agent-body .md-code-head");
    await expect(header).toBeVisible();
    const shape = await header.evaluate(el => {
      const lang = el.querySelector<HTMLElement>(".md-code-lang")!;
      const buttons = Array.from(el.querySelectorAll("button"), b => b.getBoundingClientRect());
      return {
        clipped: lang.scrollWidth > lang.clientWidth + 1 || el.scrollWidth > el.clientWidth + 1,
        lines: Math.round(lang.clientHeight / parseFloat(getComputedStyle(lang).lineHeight)),
        buttons: buttons.length,
        aligned: Math.max(...buttons.map(r => r.top)) < Math.min(...buttons.map(r => r.bottom)),
      };
    });
    expect(shape).toEqual({ clipped: false, lines: 1, buttons: 3, aligned: true });
    await header.getByRole("button", { name: "Copy", exact: true }).click();
    expect((await copied(page)).trimEnd()).toBe(src);
    await expect(header.getByRole("button", { name: "Copied" })).toBeVisible();
  });

  test("folded listings keep their full source and Find reveals a hidden line", async ({ page }) => {
    const src = Array.from({ length: 48 }, (_, i) => "const line" + i + " = " + i + ";").join("\n");
    await open(page, { items: [{ ...items[0], text: fence("javascript", src) }] });
    const block = page.locator(".agent-body .md-code");
    const fold = block.getByRole("button", { name: "Show 48 lines" });
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(await block.locator("pre").evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    const expand = block.getByRole("button", { name: "Expand" });
    await expand.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("line47");
    await dialog.getByRole("button", { name: "Copy" }).click();
    expect((await copied(page)).trimEnd()).toBe(src);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(expand).toBeFocused();
    await expect(fold).toBeVisible();
    expect(await page.evaluate(() => window.ChatFind!.find("line47").total)).toBe(1);
    await expect(block.getByRole("button", { name: "Collapse" })).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => page.evaluate(() => {
      const rect = ([...CSS.highlights.get("chat-find-active")!][0] as Range).getBoundingClientRect();
      return rect.top > 0 && rect.bottom < innerHeight - 100;
    })).toBe(true);
    // Scroll as a reader. A script-only scroll to the button would fight the tail anchor.
    await page.mouse.wheel(0, -900);
    await expect(block.getByRole("button", { name: "Collapse" })).toBeInViewport();
    await block.getByRole("button", { name: "Collapse" }).click();
    await expect(fold).toBeVisible();
  });

  test("a wide table shows the remaining edges and copies rows without control labels", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 760 });
    const header = Array.from({ length: 14 }, (_, i) => "Field" + i);
    const row = header.map((_, i) => "value" + i);
    const text = [header, header.map(() => "---"), row].map(r => "| " + r.join(" | ") + " |").join("\n");
    await open(page, { items: [{ ...items[0], text }] });
    const table = page.locator(".agent-body .md-table-wrap");
    await expect(table).toHaveClass(/more-right/);
    await expect(table).not.toHaveClass(/more-left/);
    await table.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await expect(table).toHaveClass(/more-left/);
    await expect(table).not.toHaveClass(/more-right/);
    await table.hover();
    await table.getByRole("button", { name: "Copy" }).click();
    expect(await copied(page)).toBe(header.join("\t") + "\n" + row.join("\t"));
    await table.getByRole("button", { name: "Expand" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("table")).toBeVisible();
    expect(await dialog.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight - 100)).toBe(true);
    const geometry = await dialog.evaluate(el => {
      const wrap = el.querySelector(".md-table-wrap")!;
      const grid = wrap.querySelector("table")!;
      return {
        allColumns: grid.scrollWidth <= wrap.clientWidth + 1,
        scrollable: wrap.parentElement!.scrollWidth > wrap.parentElement!.clientWidth,
        fitted: el.clientHeight < innerHeight / 2,
      };
    });
    expect(geometry).toEqual({ allColumns: true, scrollable: true, fitted: true });
    await receive(page, { type: "setSession", sessionId: "next", state: "idle", items });
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test("reply to a single diagram quotes only the source in both views @gate", async ({ page }) => {
    const src = "graph TD\n  Start --> Finish";
    await open(page, { items: [{ ...items[0], text: fence("mermaid", src) }] });
    const diagram = page.locator(".agent-body .md-mermaid");
    await expect(diagram.locator("svg")).toBeVisible();
    await diagram.hover();
    await page.locator('.agent-bubble [data-hover-action="reply"]').click();
    const quotes = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").map(m => m.text));
    expect(await quotes()).toEqual([src]);
    await diagram.getByRole("button", { name: "Show code" }).click();
    await diagram.locator("pre").click({ button: "right" });
    await page.locator('#msg-context-menu [data-ctx-action="reply"]').click();
    expect(await quotes()).toEqual([src, src]);
    await diagram.getByRole("button", { name: "Show diagram" }).click();
    await expect(diagram.locator("svg")).toBeVisible();
  });

  test("a whole message quote preserves the text around a rendered diagram", async ({ page }) => {
    const src = "graph TD\n  Start --> Finish";
    const text = ["Before the graph.", fence("mermaid", src), "After the graph."].join("\n\n");
    await open(page, { items: [{ ...items[0], text }] });
    await expect(page.locator(".agent-body .md-mermaid svg")).toBeVisible();
    await page.getByText("Before the graph.").click({ button: "right" });
    await page.locator('#msg-context-menu [data-ctx-action="reply"]').click();
    const quote = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)?.text);
    expect(quote?.split(/\n+/)).toEqual(["Before the graph.", ...src.split("\n"), "After the graph."]);
  });

  test("the context menu keeps paragraphs and line breaks in a whole message", async ({ page }) => {
    const text = "First **point**.\n\nSecond point.  \nContinued.\n\n- One\n- Two";
    await open(page, { items: [{ ...items[0], text }] });
    await page.getByText("Continued.", { exact: false }).click({ button: "right" });
    await page.locator('#msg-context-menu [data-ctx-action="reply"]').click();
    const quote = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)?.text);
    expect(quote?.split(/\n+/)).toEqual(["First point.", "Second point.", "Continued.", "One", "Two"]);
  });

  test("selection across a diagram includes its source once, partial code stays partial", async ({ page }) => {
    const src = "graph TD\n  Start --> Finish";
    const text = ["Before.", fence("mermaid", src), "After."].join("\n\n");
    await open(page, { items: [{ ...items[0], text }] });
    const diagram = page.locator(".agent-body .md-mermaid");
    await expect(diagram.locator("svg")).toBeVisible();
    const selectedQuote = async () => {
      await page.locator('#selection-reply.visible [data-sel-action="quote"]').click();
      return page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)?.text);
    };
    await page.locator(".agent-body").evaluate(el => getSelection()!.selectAllChildren(el));
    expect((await selectedQuote())?.split(/\n+/)).toEqual(["Before.", ...src.split("\n"), "After."]);
    await diagram.getByRole("button", { name: "Show code" }).click();
    await diagram.locator("pre code").evaluate(el => {
      const node = el.firstChild!;
      const offset = node.textContent!.indexOf("Start");
      getSelection()!.setBaseAndExtent(node, offset, node, offset + 5);
    });
    expect(await selectedQuote()).toBe("Start");
    await diagram.locator("pre code").evaluate(el => {
      const from = el.closest(".agent-body")!.querySelector("p")!.firstChild!;
      const to = el.firstChild!;
      getSelection()!.setBaseAndExtent(from, 0, to, to.textContent!.indexOf("Start") + 5);
    });
    expect((await selectedQuote())?.split(/\n+/)).toEqual(["Before.", "graph TD", "  Start"]);
  });

  test("diagram source stays intact through theme switches and malformed input stays readable", async ({ page }) => {
    const src = "graph TD\n  Start --> Finish";
    const bad = "invalid diagram";
    await open(page, { items: [src, bad].map((s, i) => ({ ...items[i], text: fence("mermaid", s) })) });
    const diagram = page.locator(".agent-body .md-mermaid").first();
    await expect(diagram.locator("svg")).toBeVisible();
    await diagram.getByRole("button", { name: "Show code" }).click();
    await expect(diagram.locator("pre")).toHaveText(src);
    await expect(diagram.locator("svg")).toBeHidden();
    await receive(page, { type: "setTheme", theme: "dark" });
    await expect(diagram).toHaveAttribute("data-mermaid-theme", "dark");
    await diagram.getByRole("button", { name: "Copy" }).click();
    expect((await copied(page)).trimEnd()).toBe(src);
    await diagram.getByRole("button", { name: "Show diagram" }).click();
    await expect(diagram.locator("svg")).toBeVisible();
    await diagram.getByRole("button", { name: "Expand" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator("svg")).toBeVisible();
    expect(await dialog.locator("svg").getAttribute("id")).not.toBe(await diagram.locator("svg").getAttribute("id"));
    await receive(page, { type: "setTheme", theme: "light" });
    await expect(dialog.locator(".md-mermaid")).toHaveAttribute("data-mermaid-theme", "light");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(diagram.locator("svg")).toBeVisible();
    const fallback = page.locator(".agent-body .md-mermaid").last();
    await expect(fallback.locator("pre")).toBeVisible();
    await expect(fallback.getByRole("button", { name: "Show code" })).toHaveCount(0);
    await fallback.getByRole("button", { name: "Copy" }).click();
    expect((await copied(page)).trimEnd()).toBe(bad);
  });

  test("a failed inline image retries once on request without shifting the transcript or opening a preview", async ({ page }) => {
    let loads = 0;
    await page.route("**/example.png", route => {
      loads++;
      if (loads === 1) return route.fulfill({ status: 404, body: "Unavailable" });
      const body = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
      return route.fulfill({ status: 200, contentType: "image/png", body });
    });
    await open(page, { items: [{ ...items[0], text: "![The chart](/example.png)\n\nNext paragraph" }] });
    const image = page.locator("[data-md-img]");
    const retry = page.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible();
    const before = await image.boundingBox();
    expect(loads).toBe(1);
    await retry.click();
    await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    await expect(retry).toHaveCount(0);
    expect(loads).toBe(2);
    expect(await image.boundingBox()).toEqual(before);
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "previewImage"))).toEqual([]);
    await image.click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "previewImage"))).toHaveLength(1);
  });

  test("only advertised connection recovery actions are available, and old hosts can use plain text", async ({ page }) => {
    await open(page);
    const pill = page.locator("#conn-pill");
    const connection = (connection: unknown) => receive(page, { type: "patch", sessionId: "chat", connection });
    await connection("Network unavailable");
    await expect(pill).toHaveText("Network unavailable");
    await expect(pill.getByRole("button")).toHaveCount(0);
    await connection({ state: "offline" });
    await expect(pill).toHaveText("Offline");
    await connection({ state: "stalled" });
    await expect(pill.getByRole("button")).toHaveCount(1);
    await connection({ state: "stalled", canSwitchRoute: true, alternateLabel: "Backup" });
    await pill.getByRole("button", { name: "Retry" }).click();
    await pill.getByRole("button", { name: "Backup" }).click();
    await connection({ state: "authFailed" });
    await pill.getByRole("button", { name: "Settings" }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m =>
      ["retryConnection", "switchRoute", "openSettings"].includes(m.action)).map(m => m.action)))
      .toEqual(["retryConnection", "switchRoute", "openSettings"]);
    await connection("");
    await expect(pill).toBeHidden();
    await expect(page.locator(".conn-pill:visible")).toHaveCount(0);
  });

  phone("a second tap stays on the same pending action when its label changes @gate", async ({ page }) => {
    const pending = { id: "local", kind: "user", local: "failed", text: "Prepare the release notes.", ts: 75, ord: 0 };
    await page.goto("/index.html?demo=none");
    await receive(page, { type: "init", platform: "ios", phone: true, lang: "en", editPending: true });
    await receive(page, { type: "dock", height: 96, keyboard: 0, panel: [18, 357, 80] });
    await receive(page, { type: "setSession", sessionId: "chat", state: "idle", items: [pending, items[1]] });
    await expect(page.locator("#root:not(.arriving)")).toBeVisible();
    const buttons = page.locator(".pending-failed-bar button");
    await expect(buttons).toHaveCount(3);
    const centers = await buttons.evaluateAll(nodes => nodes.map(el => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }));
    const sent = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "retry" || m.action === "discard"));
    const expected: { action: string; itemId: string }[] = [];
    for (const [index, action, label] of [[1, "retry", "Send anyway"], [2, "discard", "Delete"]] as const) {
      const { x, y } = centers[index];
      await page.touchscreen.tap(x, y);
      await expect(buttons.nth(index)).toHaveText(label);
      expect(await sent()).toEqual(expected);
      expect(await buttons.evaluateAll((nodes, points) => nodes.every((el, i) =>
        el.contains(document.elementFromPoint(points[i].x, points[i].y))), centers)).toBe(true);
      await page.touchscreen.tap(x, y);
      expected.push({ action, itemId: "local" });
      expect(await sent()).toEqual(expected);
    }
  });
  phone("retry and delete cannot confirm each other or a replacement message @gate", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    const pending = { id: "first", kind: "user", local: "failed", text: "Review the release notes.", ts: 75, ord: 0 };
    await page.goto("/index.html?demo=none");
    await receive(page, { type: "init", platform: "ios", phone: true, lang: "en", editPending: true });
    await receive(page, { type: "dock", height: 96, keyboard: 0, panel: [18, 284, 80] });
    await receive(page, { type: "setSession", sessionId: "chat", state: "idle", items: [pending, items[1]] });
    await expect(page.locator("#root:not(.arriving)")).toBeVisible();
    const tray = page.locator("#pending-tray .pending-card");
    const retry = tray.locator(".pending-retry"), discard = tray.locator(".pending-discard");
    const actions = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "retry" || m.action === "discard"));
    await retry.tap();
    await expect(retry).toHaveText("Send anyway");
    await discard.tap();
    await expect(discard).toHaveAccessibleName("Confirm delete");
    expect.soft(await retry.textContent()).toBe("Retry");
    expect.soft(await tray.evaluate(el => {
      const card = el.getBoundingClientRect();
      return [...el.querySelectorAll("button")].every(button => {
        const r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return r.left >= card.left && r.right <= card.right && button.contains(hit);
      });
    })).toBe(true);
    await retry.tap();
    expect.soft(await actions()).toEqual([]);
    expect.soft(await discard.getAttribute("data-armed")).toBeNull();
    await discard.tap();
    await expect(discard).toHaveAccessibleName("Confirm delete");
    // A server identifier can replace the local one without replaying the entrance.
    await receive(page, { type: "patch", sessionId: "chat", remove: ["first"], upsert: [{ ...pending, id: "next" }] });
    await expect(tray).toHaveAttribute("data-pending-id", "next");
    await discard.tap();
    expect.soft(await actions()).toEqual([]);
    await receive(page, { type: "setHidden", hidden: true });
    await receive(page, { type: "setHidden", hidden: false });
    await expect(discard).toHaveAccessibleName("Delete");
    await discard.tap();
    expect(await actions()).toEqual([]);
    await discard.tap();
    expect(await actions()).toEqual([{ action: "discard", itemId: "next" }]);
  });
  test("a failed message overtaken by replies requires an explicit retry and edit support", async ({ page }) => {
    const pending = { id: "pending", kind: "user", local: "failed", text: "Review", ts: 75, ord: 0 };
    await open(page, { items: [pending, items[1]] });
    const tray = page.locator("#pending-tray");
    await expect(tray.getByRole("button", { name: "Edit" })).toHaveCount(0);
    await receive(page, { type: "init", platform: "mac", editPending: true });
    await receive(page, { type: "patch", upsert: [items[2]] });
    await tray.getByRole("button", { name: "Edit" }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "editPending")))
      .toEqual([{ action: "editPending", sessionId: "chat", itemId: "pending", id: "pending" }]);
    await tray.getByRole("button", { name: "Retry" }).click();
    await expect(tray.getByRole("button", { name: "Send anyway" })).toBeVisible();
    const retries = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "retry"));
    expect(await retries()).toEqual([]);
    await receive(page, { type: "patch", upsert: [items[3]] });
    await tray.getByRole("button", { name: "Retry" }).click();
    await tray.getByRole("button", { name: "Send anyway" }).click();
    expect(await retries()).toEqual([{ action: "retry", itemId: "pending" }]);
  });
  test("light to dark theme switch snaps working capsule and controls without frozen CSS transitions @gate", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await open(page, {
      state: "working",
      working: true,
      hasOlder: true,
      look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "working" },
      items: [
        { id: "u1", ord: 1, ts: 100, kind: "user", text: "Check theme switch contrast" },
        {
          id: "a1",
          ord: 2,
          ts: 101,
          kind: "agent",
          text: `${fence("bash", "app/scripts/web-gate.sh")}\n\n| Stage | Time |\n| - | - |\n| Build | 18s |`,
        },
        { id: "th1", ord: 3, ts: 102, kind: "thought", live: true, text: "Running web-gate.sh" },
      ],
    });
    await receive(page, { type: "olderFailed", sessionId: "chat" });
    await receive(page, { type: "setTheme", theme: "light" });
    await expect(page.locator(".live-area.working-capsule .live-shell")).toBeVisible();
    await expect(page.locator(".md-copy-btn")).toBeVisible();
    await expect(page.locator(".earlier-btn")).toBeVisible();

    // Switch light -> dark and inspect synchronously before any animation frame advances
    // (matches an occluded macOS WKWebView where document.visibilityState === "hidden").
    const darkCheck = await page.evaluate(() => {
      const snap = () => {
        const live = document.querySelector<HTMLElement>(".live-area.working-capsule .live-shell")!;
        const copy = document.querySelector<HTMLElement>(".md-copy-btn")!;
        const tableCopy = document.querySelector<HTMLElement>(".md-table-wrap .md-tools button")!;
        const earlier = document.querySelector<HTMLElement>(".earlier-btn")!;
        return {
          liveBg: getComputedStyle(live).backgroundColor,
          copyColor: getComputedStyle(copy).color,
          tableCopyColor: getComputedStyle(tableCopy).color,
          earlierBg: getComputedStyle(earlier).backgroundColor,
        };
      };
      const light = snap();
      window.SwarmChat!.receive({ type: "setTheme", theme: "dark" });
      const dark = snap();
      const transitions = document.getAnimations({ subtree: true })
        .filter((a): a is CSSTransition => a instanceof CSSTransition)
        .map(a => ({ el: (a.effect as KeyframeEffect | null)?.target?.className || "", prop: a.transitionProperty }));
      // Normal interaction transitions must remain intact right after the theme switch.
      const copy = document.querySelector<HTMLElement>(".md-copy-btn")!;
      copy.classList.add("copied");
      void copy.offsetHeight;
      const copiedTransitions = copy.getAnimations()
        .filter((a): a is CSSTransition => a instanceof CSSTransition)
        .map(a => a.transitionProperty);
      copy.classList.remove("copied");
      void copy.offsetHeight;
      return { light, dark, transitions, copiedTransitions };
    });

    expect(darkCheck.transitions).toEqual([]);
    expect(darkCheck.dark.liveBg).not.toBe(darkCheck.light.liveBg);
    expect(darkCheck.dark.copyColor).toBe(darkCheck.dark.tableCopyColor);
    expect(darkCheck.dark.copyColor).not.toBe(darkCheck.light.copyColor);
    expect(darkCheck.dark.earlierBg).not.toBe(darkCheck.light.earlierBg);
    expect(darkCheck.copiedTransitions).toContain("color");

    // Switching to auto and toggling prefers-color-scheme also stays transition-free once
    // the media query change event fires (well before a 150-200ms transition could complete).
    const autoTransitions = await page.evaluate(() => {
      window.SwarmChat!.receive({ type: "setTheme", theme: "auto" });
      return document.getAnimations({ subtree: true })
        .filter((a): a is CSSTransition => a instanceof CSSTransition)
        .map(a => a.transitionProperty);
    });
    expect(autoTransitions).toEqual([]);

    await page.evaluate(() => {
      (window as unknown as { __darkMediaDone?: Promise<void> }).__darkMediaDone = new Promise<void>(resolve => {
        const mq = window.matchMedia("(prefers-color-scheme: dark)");
        if (mq.matches) { resolve(); return; }
        mq.addEventListener("change", () => resolve(), { once: true });
      });
    });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => (window as unknown as { __darkMediaDone?: Promise<void> }).__darkMediaDone);
    const mediaDarkCheck = await page.evaluate(() => {
      const live = document.querySelector<HTMLElement>(".live-area.working-capsule .live-shell")!;
      const copy = document.querySelector<HTMLElement>(".md-copy-btn")!;
      const tableCopy = document.querySelector<HTMLElement>(".md-table-wrap .md-tools button")!;
      return {
        liveBg: getComputedStyle(live).backgroundColor,
        copyColor: getComputedStyle(copy).color,
        tableCopyColor: getComputedStyle(tableCopy).color,
        transitions: document.getAnimations({ subtree: true })
          .filter((a): a is CSSTransition => a instanceof CSSTransition)
          .map(a => ({ el: (a.effect as KeyframeEffect | null)?.target?.className || "", prop: a.transitionProperty })),
      };
    });
    expect(mediaDarkCheck.transitions).toEqual([]);
    expect(mediaDarkCheck.liveBg).toBe(darkCheck.dark.liveBg);
    expect(mediaDarkCheck.copyColor).toBe(mediaDarkCheck.tableCopyColor);
  });
});
