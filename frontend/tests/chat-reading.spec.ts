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
base.use({ viewport: { width: 920, height: 620 } });
for (const browserName of ["chromium", "webkit"] as const) base.describe(browserName, () => {
  const test = base.extend({ browserName });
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
  test("explicit message IDs resolve to the correct bubble without guessing step numbers", async ({ page }) => {
    const msg = { ids: ["msg_1", "msg_2"], head_id: "msg_1", bubbles: ["First", "Second"] };
    await open(page, { items: [
      { id: "original", ord: 0, ts: 100, kind: "tool", tool: { status: "done", name: "user_message", msg } },
      { id: "input", ord: 1, ts: 101, kind: "user", text: "Next", message_id: "peer#9" },
    ] });
    expect(await page.evaluate(() => ["original", "msg_1", "msg_2", "peer#9", "1", "other#9"].map(id =>
      window.SwarmChat!.scrollToItem!(id, false)))).toEqual([true, true, true, true, false, false]);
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
    await expect(time).toBeHidden();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerState").at(-1).canContinue)).toBe(true);
    await capsule.locator(".live-shell").click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "agentMenu").at(-1)))
      .toMatchObject({ sessionId: "chat", tab: "steps" });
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
    await receive(page, { type: "patch", members: members("still") });
    await expect.poll(caption).toBe("none");
    await source.locator(".member-ref").click();
    expect(await page.evaluate(() => window.__swarmSent.some(m => m.action === "openMember" && m.sessionId === "review"))).toBe(true);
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
    await receive(page, { type: "setSession", sessionId: "next", state: "idle", items });
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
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
    const fallback = page.locator(".agent-body .md-mermaid").last();
    await expect(fallback.locator("pre")).toBeVisible();
    await expect(fallback.getByRole("button", { name: "Show code" })).toHaveCount(0);
    await fallback.getByRole("button", { name: "Copy" }).click();
    expect((await copied(page)).trimEnd()).toBe(bad);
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
});
