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

async function checkKeyboardCopy(page: Page, expected: string) {
  await page.evaluate(() => {
    document.addEventListener("copy", e => {
      document.body.dataset.copied = e.clipboardData?.getData("text/plain");
    }, { once: true });
  });
  await page.keyboard.press("ControlOrMeta+c");
  await expect(page.locator("body")).toHaveAttribute("data-copied", expected);
}

async function expectReplyCapsuleReady(page: Page) {
  const pill = page.locator("#selection-reply.visible");
  await expect(pill).toBeVisible();
  await expect(pill.locator(".sel-reply-input")).toBeFocused();
  await expect(pill.locator('[data-sel-action="voice"]')).toBeVisible();
  await expect(pill.locator('[data-sel-action="quote"]')).toBeVisible();
  await expect(pill.locator('[data-sel-action="copy"]')).toHaveCount(0);
  await page.evaluate(async () => {
    const el = document.getElementById("selection-reply");
    if (el) await Promise.allSettled(el.getAnimations().map((a) => a.finished));
  });
  return pill;
}

async function checkActions(page: Page, text: string) {
  await expectReplyCapsuleReady(page);
  await checkKeyboardCopy(page, text);
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").at(-1)?.text)).toBe(text);
  await page.locator('#selection-reply [data-sel-action="quote"]').click();
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)?.text)).toBe(text);
}

for (const [selector, text] of [[".user-text", user], [".agent-body p", agent]]) {
  test(`triple click in ${selector} keeps the pill and quote on the message @gate`, async ({ page }) => {
    const target = page.locator(selector).first();
    await target.click({ clickCount: 3, position: { x: 24, y: 12 } });
    const pill = await expectReplyCapsuleReady(page);
    const box = (await target.boundingBox())!;
    const bar = (await pill.boundingBox())!;
    expect(bar.x).toBeGreaterThanOrEqual(box.x - 14);
    expect(bar.x).toBeLessThanOrEqual(box.x + box.width);
    expect(Math.min(Math.abs(bar.y - box.y - box.height), Math.abs(box.y - bar.y - bar.height))).toBeLessThan(14);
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
  await checkKeyboardCopy(page, expected);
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
  const pill = await expectReplyCapsuleReady(page);
  const bar = (await pill.boundingBox())!;
  const box = (await page.locator(".user-text").first().boundingBox())!;
  expect(bar.x).toBeGreaterThanOrEqual(box.x - 14);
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
  await expectReplyCapsuleReady(page);
  await page.locator('#selection-reply [data-sel-action="quote"]').click();
  const quote = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)?.text);
  expect(quote).toMatch(/^Example\n+print\(42\)$/);
});

test("Claude Duet inline Reply capsule opens above selection, auto-focuses for immediate typing, preserves Cmd+C, and submits note @gate", async ({ page }) => {
  const target = page.locator(".agent-body p").first();
  await target.click({ clickCount: 3, position: { x: 24, y: 12 } });
  const pill = await expectReplyCapsuleReady(page);

  const targetBox = (await target.boundingBox())!;
  const capsuleBox = (await pill.boundingBox())!;
  // Full Claude Duet Reply capsule sits directly above selection's top-left edge without hover/click.
  expect(capsuleBox.width).toBeGreaterThanOrEqual(200);
  expect(capsuleBox.width).toBeLessThanOrEqual(320);
  expect(capsuleBox.y + capsuleBox.height).toBeLessThanOrEqual(targetBox.y + 2);
  expect(Math.abs(capsuleBox.x - targetBox.x)).toBeLessThan(14);

  // Cmd+C copies the selected transcript text even while the Reply input is auto-focused.
  await checkKeyboardCopy(page, agent);

  // Typing immediately without clicking the capsule enters directly into the Reply input.
  await page.keyboard.type("Recompute with exact SE");
  await expect(pill).toHaveClass(/\bhas-note\b/);

  // Highlighting text inside the Reply input itself lets Cmd+C copy the input text instead of the quote.
  await page.locator("#selection-reply .sel-reply-input").evaluate((el: HTMLInputElement) => el.setSelectionRange(0, 9));
  await page.evaluate(() => {
    delete document.body.dataset.copied;
    document.addEventListener("copy", (e) => {
      document.body.dataset.copied = e.clipboardData?.getData("text/plain") || "";
    }, { once: true });
  });
  await page.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => page.evaluate(() => document.body.dataset.copied)).not.toBe(agent);

  // Enter submits the quote + note.
  await page.keyboard.press("Enter");
  await expect(pill).toBeHidden();
  const committed = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1));
  expect(committed).toMatchObject({ text: agent, note: "Recompute with exact SE", sourceKind: "chat" });

  // Human-paced triple-click (with an 80ms gap between click 2 and click 3) still selects the full paragraph.
  const box = (await target.boundingBox())!;
  const clickX = box.x + 24;
  const clickY = box.y + 12;
  await page.mouse.click(clickX, clickY, { clickCount: 1 });
  await page.waitForTimeout(50);
  await page.mouse.click(clickX, clickY, { clickCount: 2 });
  await page.waitForTimeout(80);
  await page.mouse.click(clickX, clickY, { clickCount: 3 });
  await expectReplyCapsuleReady(page);
  await page.locator('#selection-reply [data-sel-action="quote"]').click();
  const pacedCommit = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1));
  expect(pacedCommit?.text).toBe(agent);
});

test("double-click keeps Reply clickable for the selected word @gate", async ({ page }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.locator(".agent-body p").first().dblclick({ position: { x: 44, y: 10 } });
  // The first click can already have queued a selection frame before the second mouseup.
  await page.clock.runFor(80);
  await expect(page.locator("#selection-reply")).toBeHidden();
  await page.clock.resume();
  const pill = await expectReplyCapsuleReady(page);
  await pill.locator(".sel-reply-input").click();
  await page.keyboard.type("Why?");
  await pill.locator('[data-sel-action="quote"]').click();
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)))
    .toMatchObject({ text: "first", note: "Why?" });
});

test("leaving WebKit before double-click settles cancels native Reply @gate", async ({ page }) => {
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true, nativeAnnotator: true });
  });
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  const target = page.locator(".agent-body p").first();
  await target.dblclick({ position: { x: 44, y: 10 } });
  await page.clock.runFor(80);
  expect(await page.evaluate(() => String(getSelection()).trim())).toBe("first");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.clock.runFor(400);
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor" && m.visible))).toEqual([]);
  await page.clock.resume();
  await target.dblclick({ position: { x: 90, y: 10 } });
  await expect.poll(() => page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)))
    .toMatchObject({ visible: true, text: "approach" });
});

test("Mac double-click keeps the native Reply anchor through scroll and focus transfer @gate", async ({ page }) => {
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true, lang: "en", nativeAnnotator: true });
    window.SwarmChat.receive({ type: "patch", sessionId: "selection", upsert: Array.from({ length: 30 }, (_, i) =>
      ({ id: "pad" + i, ord: 10 + i, kind: "agent", text: "Another paragraph " + i })) });
  });
  const target = page.locator(".agent-body p").first();
  await expect(page.locator(".agent-body")).toHaveCount(31);
  await page.evaluate(() => {
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    window.scrollTo(0, 0);
  });
  await target.dblclick({ position: { x: 44, y: 10 } });
  const anchors = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor"));
  await expect.poll(async () => (await anchors()).at(-1)).toMatchObject({ visible: true, text: "first" });
  const initialY = (await anchors()).at(-1).rect.y;
  await page.evaluate(async () => {
    const scrolled = new Promise(resolve => window.addEventListener("scroll", resolve, { once: true }));
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: 2 }));
    window.scrollBy(0, 2);
    await scrolled;
    window.dispatchEvent(new Event("blur"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  expect(await page.evaluate(() => String(getSelection()).trim())).toBe("first");
  expect((await anchors()).filter(m => !m.visible && m.reason !== "blur")).toEqual([]);
  expect((await anchors()).filter(m => m.visible).at(-1)).toMatchObject({ text: "first", rect: { y: initialY - 2 } });
  await target.click();
  await expect.poll(async () => (await anchors()).at(-1)).toEqual({ action: "selectionAnchor", visible: false, reason: "outside" });
});

test("nativeAnnotator mode hides DOM pill and bridges selectionAnchor, typing keys, blur, and clearSelection @gate", async ({ page }) => {
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true, lang: "en", nativeAnnotator: true });
  });
  const target = page.locator(".agent-body p").first();
  await target.click({ clickCount: 3, position: { x: 24, y: 12 } });
  await expect(page.locator("#selection-reply")).toBeHidden();
  await expect.poll(async () =>
    page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)?.visible)
  ).toBe(true);

  const anchor = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1));
  expect(anchor).toMatchObject({
    visible: true,
    text: agent,
    sourceKind: "chat",
    sourceLabel: "Chat",
    sessionId: "selection",
  });
  expect(anchor.rect.w).toBeGreaterThan(20);
  expect(anchor.firstLineHeight).toBeGreaterThanOrEqual(12);

  // Typing a printable key directly forwards selectionAnchorKey to native overlay and must NOT resurrect via keyup rAF after blur.
  await page.keyboard.press("x");
  const keyMsg = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchorKey").at(-1));
  expect(keyMsg).toMatchObject({ action: "selectionAnchorKey", key: "x" });

  // Blurring WKWebView cancels pending rAF, sends reason="blur", and activates persistent CSS highlight
  // so the selected text stays clearly highlighted while typing in the native Reply capsule.
  await page.evaluate(async () => {
    window.dispatchEvent(new Event("blur"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const blurMsg = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1));
  expect(blurMsg).toMatchObject({ action: "selectionAnchor", visible: false, reason: "blur" });
  const blurHighlight = await page.evaluate(() => ({
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
    textIntact: document.querySelector(".agent-body p")?.textContent?.trim() || "",
  }));
  expect(blurHighlight).toEqual({ hasCssHighlight: true, hasClass: true, textIntact: agent });

  // Explicit selectionHighlight(false) and selectionHighlight(true) commands toggle the highlight cleanly.
  await page.evaluate(() => window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: false }));
  expect(await page.evaluate(() => ({
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
  }))).toEqual({ hasCssHighlight: false, hasClass: false });
  await page.evaluate(() => window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: true }));
  expect(await page.evaluate(() => ({
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
  }))).toEqual({ hasCssHighlight: true, hasClass: true });

  // On macOS, resigning WKWebView first responder to the native Reply field clears DOM selection
  // while selectionHighlight(true) is active; keep the persistent highlight and anchor alive.
  await page.evaluate(async () => {
    window.__swarmSent = [];
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor" && !m.visible))).toEqual([]);
  expect(await page.evaluate(() => ({
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
  }))).toEqual({ hasCssHighlight: true, hasClass: true });

  // Once native Reply releases its highlight, clearing DOM selection emits an unconditional visible=false.
  await page.evaluate(async () => {
    window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: false });
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const uncondHide = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1));
  expect(uncondHide).toEqual({ action: "selectionAnchor", visible: false });
  expect(await page.evaluate(() => ({
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
  }))).toEqual({ hasCssHighlight: false, hasClass: false });

  // Re-select, activate persistent highlight via blur, and verify clearSelection clears BOTH highlight and DOM selection.
  await target.click({ clickCount: 3, position: { x: 24, y: 12 } });
  await expect.poll(async () =>
    page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)?.visible)
  ).toBe(true);
  await page.evaluate(async () => {
    window.dispatchEvent(new Event("blur"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  expect(await page.evaluate(() =>
    Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply"))
  )).toBe(true);
  await page.evaluate(() => window.SwarmChat.receive({ type: "command", name: "clearSelection" }));
  expect(await page.evaluate(() => ({
    collapsed: window.getSelection()?.isCollapsed ?? true,
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
  }))).toEqual({ collapsed: true, hasCssHighlight: false, hasClass: false });

  // Re-select and verify setHidden(true) resets native anchor and persistent highlight.
  await target.click({ clickCount: 3, position: { x: 24, y: 12 } });
  await expect.poll(async () =>
    page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)?.visible)
  ).toBe(true);
  await page.evaluate(async () => {
    window.SwarmChat.receive({ type: "setHidden", hidden: true });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const hiddenHide = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1));
  expect(hiddenHide).toEqual({ action: "selectionAnchor", visible: false });
  await page.evaluate(() => window.SwarmChat.receive({ type: "setHidden", hidden: false }));

  // Structured FileViewer code surface bridges sourceKind="file" cleanly.
  await page.goto("/index.html?mode=artifact&demo=none&platform=mac", { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true, lang: "en", nativeAnnotator: true });
    window.SwarmFileView!.set({
      path: "/home/ada/Theme.swift",
      name: "Theme.swift",
      text: "let veryLongPrefixIdentifier = computeValue(targetToken)\n",
    });
  });
  await expect(page.locator("#fv-L1 .fv-code")).toBeVisible();
  await page.evaluate(async () => {
    const el = document.querySelector("#fv-L1 .fv-code")!;
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  });
  const codeAnchor = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1));
  expect(codeAnchor).toMatchObject({ visible: true, sourceKind: "file" });

  // On iOS document surfaces (FileViewer / Artifact), WKWebView resignFirstResponder also clears
  // DOM selection when tapping into the native Reply box:
  // 1) Keep persistent highlight and anchor alive while selectionHighlight(true) is active;
  // 2) Touch scrolling (drag >= 10px) must NOT dismiss the Reply box;
  // 3) A quick single-finger tap outside MUST dismiss with explicit reason: "outside";
  // 4) Even if passive empty selectionchange raced ahead of selectionHighlight(true), a later
  //    outside tap still emits reason: "outside" (no stale mightBeOpen / lastSent lockup).
  await page.goto("/index.html?mode=artifact&demo=none&platform=ios", { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "init", platform: "ios", hardwareKeyboard: false, lang: "en", nativeAnnotator: true });
    window.SwarmFileView!.set({
      path: "/home/ada/Notes.swift",
      name: "Notes.swift",
      text: "let summary = \"First line in iOS document viewer for inline annotation\"\n",
    });
  });
  await expect(page.locator("#fv-L1 .fv-code")).toBeVisible();
  await page.evaluate(async () => {
    const el = document.querySelector("#fv-L1 .fv-code")!;
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  });
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)))
    .toMatchObject({ visible: true, sourceKind: "file" });

  await page.evaluate(async () => {
    window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: true });
    window.__swarmSent = [];
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  });
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor" && !m.visible))).toEqual([]);
  expect(await page.evaluate(() => ({
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
  }))).toEqual({ hasCssHighlight: true, hasClass: true });

  // Touch drag (scroll gesture, >= 10px) must NOT send visible: false or clear highlight.
  await page.evaluate(async () => {
    window.__swarmSent = [];
    const targetEl = document.querySelector("#fv-L1 .fv-code")!;
    const makeTouch = (type: string, x: number, y: number, active: boolean) => {
      const ev = new Event(type, { bubbles: true }) as unknown as Record<string, unknown>;
      const point = { clientX: x, clientY: y, target: targetEl };
      ev.touches = active ? [point] : [];
      ev.changedTouches = [point];
      return ev as unknown as Event;
    };
    targetEl.dispatchEvent(makeTouch("touchstart", 120, 200, true));
    targetEl.dispatchEvent(makeTouch("touchmove", 120, 140, true));
    targetEl.dispatchEvent(makeTouch("touchend", 120, 140, false));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  });
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor" && !m.visible))).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.classList.contains("native-reply-highlight"))).toBe(true);

  // Quick single-finger tap outside (< 10px) dismisses with explicit reason: "outside".
  await page.evaluate(async () => {
    window.__swarmSent = [];
    const targetEl = document.querySelector("#fv-L1 .fv-code")!;
    const makeTouch = (type: string, x: number, y: number, active: boolean) => {
      const ev = new Event(type, { bubbles: true }) as unknown as Record<string, unknown>;
      const point = { clientX: x, clientY: y, target: targetEl };
      ev.touches = active ? [point] : [];
      ev.changedTouches = [point];
      return ev as unknown as Event;
    };
    targetEl.dispatchEvent(makeTouch("touchstart", 120, 200, true));
    targetEl.dispatchEvent(makeTouch("touchend", 122, 201, false));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  });
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)))
    .toEqual({ action: "selectionAnchor", visible: false, reason: "outside" });

  // Focus-transfer race recovery: passive empty selectionchange arrives BEFORE selectionHighlight(true)
  // (sending visible: false and resetting mightBeOpen); once selectionHighlight(true) lands, a later
  // outside tap MUST still send { visible: false, reason: "outside" } instead of getting deduped.
  await page.evaluate(async () => {
    window.__swarmSent = [];
    const el = document.querySelector("#fv-L1 .fv-code")!;
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    // Race: DOM selection clears before selectionHighlight(true) reaches WebKit.
    sel.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    // Swift kept the capsule via focus-transfer grace and sends selectionHighlight(true).
    window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: true });
    window.__swarmSent = [];
    // Subsequent outside tap must still reach Swift with reason: "outside".
    const makeTouch = (type: string, x: number, y: number, active: boolean) => {
      const ev = new Event(type, { bubbles: true }) as unknown as Record<string, unknown>;
      const point = { clientX: x, clientY: y, target: el };
      ev.touches = active ? [point] : [];
      ev.changedTouches = [point];
      return ev as unknown as Event;
    };
    el.dispatchEvent(makeTouch("touchstart", 80, 180, true));
    el.dispatchEvent(makeTouch("touchend", 80, 180, false));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  });
  expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)))
    .toEqual({ action: "selectionAnchor", visible: false, reason: "outside" });
});

test("Mac triple-click paragraph survives WKWebView resignFirstResponder selection clear, tracks scroll, and clears on click @gate", async ({ page }) => {
  const listItem = "Triple-clicking this list paragraph should keep the highlight and Reply capsule open.";
  await page.evaluate(({ listItem }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true, lang: "en", nativeAnnotator: true });
    const filler = Array.from({ length: 24 }, (_, i) => ({
      id: `tri-pad-${i}`, ord: 20 + i, kind: "agent", text: `Trailing paragraph ${i + 1} for scroll verification.`,
    }));
    window.SwarmChat.receive({
      type: "patch", sessionId: "selection",
      upsert: [
        { id: "tri-list", ord: 10, kind: "agent", text: `1. Lead item:\n   - ${listItem}\n   - Following sibling item.` },
        ...filler,
      ],
    });
  }, { listItem });
  const target = page.locator('[data-block-id="tri-list"] ul li').first();
  await expect(target).toBeVisible();
  await page.evaluate(async () => {
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    document.querySelector('[data-block-id="tri-list"]')?.scrollIntoView({ block: "center" });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  // Human-paced triple-click on the nested list item.
  const box = (await target.boundingBox())!;
  const cx = box.x + 28;
  const cy = box.y + 10;
  await page.mouse.click(cx, cy, { clickCount: 1 });
  await page.waitForTimeout(50);
  await page.mouse.click(cx, cy, { clickCount: 2 });
  await page.waitForTimeout(70);
  await page.mouse.click(cx, cy, { clickCount: 3 });

  const anchors = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor"));
  await expect.poll(async () => (await anchors()).at(-1)).toMatchObject({ visible: true, text: listItem });
  const initialY = (await anchors()).at(-1).rect.y;

  // Simulate macOS native Reply focus transfer: Swift sends selectionHighlight(true) right before
  // makeFirstResponder(InlineReplyNSTextView), then -[WKWebView resignFirstResponder] clears DOM
  // selection (rangeCount = 0) and fires selectionchange without firing window.blur.
  await page.evaluate(async () => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: true });
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  expect(await page.evaluate(() => ({
    hiddenAnchors: window.__swarmSent.filter(m => m.action === "selectionAnchor" && !m.visible),
    disabledStates: window.__swarmSent.filter(m => m.action === "selectionState" && !m.canReply),
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
    hasSelectionClass: document.documentElement.classList.contains("has-selection"),
  }))).toEqual({
    hiddenAnchors: [],
    disabledStates: [],
    hasCssHighlight: true,
    hasClass: true,
    hasSelectionClass: true,
  });

  // Scrolling while DOM selection is cleared still repositions the native Reply capsule from savedSelectionRange.
  await page.evaluate(async () => {
    const scrolled = new Promise(resolve => window.addEventListener("scroll", resolve, { once: true }));
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
    window.scrollBy(0, 20);
    await scrolled;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const afterScroll = await anchors();
  expect(afterScroll.filter(m => !m.visible)).toEqual([]);
  expect(afterScroll.at(-1)).toMatchObject({ visible: true, text: listItem, rect: { y: initialY - 20 } });

  // Scrolling completely off-screen sends scrolling:true (preserving active Reply draft & highlight),
  // and scrolling back on-screen re-emits visible:true.
  await page.evaluate(async () => {
    window.__swarmSent = [];
    const scrolled = new Promise(resolve => window.addEventListener("scroll", resolve, { once: true }));
    window.scrollTo(0, document.documentElement.scrollHeight);
    await scrolled;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  expect(await page.evaluate(() => ({
    anchors: window.__swarmSent.filter(m => m.action === "selectionAnchor"),
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
  }))).toEqual({
    anchors: [{ action: "selectionAnchor", visible: false, scrolling: true }],
    hasCssHighlight: true,
  });

  await page.evaluate(async () => {
    window.__swarmSent = [];
    const scrolled = new Promise(resolve => window.addEventListener("scroll", resolve, { once: true }));
    document.querySelector('[data-block-id="tri-list"]')?.scrollIntoView({ block: "center" });
    await scrolled;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await expect.poll(async () => (await anchors()).at(-1)).toMatchObject({ visible: true, text: listItem });

  // Single-clicking the transcript clears both the persistent highlight and the native Reply capsule.
  const boxAfter = (await target.boundingBox())!;
  await page.mouse.click(boxAfter.x + 28, boxAfter.y + 10);
  await expect.poll(async () => (await anchors()).at(-1)).toEqual({ action: "selectionAnchor", visible: false, reason: "outside" });
  expect(await page.evaluate(() => ({
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    hasClass: document.documentElement.classList.contains("native-reply-highlight"),
  }))).toEqual({ hasCssHighlight: false, hasClass: false });

  // When Swift releases selectionHighlight(false) after an empty draft scrolls off-screen (without
  // calling clearSelection), JS must immediately clear html.has-selection and selectionState.
  await page.mouse.click(boxAfter.x + 28, boxAfter.y + 10, { clickCount: 1 });
  await page.waitForTimeout(50);
  await page.mouse.click(boxAfter.x + 28, boxAfter.y + 10, { clickCount: 2 });
  await page.waitForTimeout(70);
  await page.mouse.click(boxAfter.x + 28, boxAfter.y + 10, { clickCount: 3 });
  await expect.poll(async () => (await anchors()).at(-1)).toMatchObject({ visible: true, text: listItem });
  await page.evaluate(async () => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: true });
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.SwarmChat.receive({ type: "command", name: "selectionHighlight", payload: false });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  expect(await page.evaluate(() => ({
    hasSelectionClass: document.documentElement.classList.contains("has-selection"),
    hasCssHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
    lastState: window.__swarmSent.filter(m => m.action === "selectionState").at(-1)?.canReply,
    lastAnchor: window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1),
  }))).toEqual({
    hasSelectionClass: false,
    hasCssHighlight: false,
    lastState: false,
    lastAnchor: { action: "selectionAnchor", visible: false },
  });
});

test("sent <annotations> renders paired quote attachments and user message bubbles with region lightbox @gate", async ({ page }) => {
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "selection",
      upsert: [{
        id: "u-ann", ord: 10, kind: "user",
        media: [
          { name: "image-1.jpg", mime: "image/jpeg", url: "https://hub.test/media/regular.jpg", isImage: true },
          { name: "image-2.jpg", mime: "image/jpeg", url: "https://hub.test/media/crop1.jpg", isImage: true },
          { name: "image-3.jpg", mime: "image/jpeg", url: "https://hub.test/media/crop2.jpg", isImage: true },
        ],
        text: "<annotations>\n[1] text (Chat)\nQuote: The first approach is easier to maintain.\n\n  Second paragraph stays intact.\nNote: Recompute with exact SE\n\n[2] region (fig2.png)\nBBox: 0.10,0.20,0.30,0.40\nImage: snip-fig2-a1b2.jpg\nNote: Shift legend left\n\n[3] region (dashboard.test)\nSource: https://dashboard.test\nBBox: 0.20,0.10,0.30,0.20\nImage: snip-dashboard-c3d4.jpg\nDOM: header > button.cta \"Deploy\"\nNote: Use capsule radius\n</annotations>\n\nPlease update all.",
      }],
    });
  });
  const block = page.locator('[data-block-id="u-ann"]');
  await expect(block.locator(".user-ann-chip")).toHaveCount(0);
  const pairs = block.locator(".user-reply-pair");
  await expect(pairs).toHaveCount(3);
  // Pair 1: text quote pill (preserving multiline blank line) paired with its own user message bubble.
  await expect(pairs.nth(0).locator(".user-quote-pill .user-quote-body")).toContainText("The first approach is easier to maintain.");
  await expect(pairs.nth(0).locator(".user-quote-pill .user-quote-body")).toContainText("Second paragraph stays intact.");
  await expect(pairs.nth(0).locator(".user-bubble .user-text")).toHaveText("Recompute with exact SE");
  // Pair 2 & 3: region crop thumbnail paired with its own user message bubble.
  await expect(pairs.nth(1).locator(".user-quote-media img")).toHaveAttribute("src", "https://hub.test/media/crop1.jpg");
  await expect(pairs.nth(1).locator(".user-quote-media-label")).toHaveText("fig2.png");
  await expect(pairs.nth(1).locator(".user-bubble .user-text")).toHaveText("Shift legend left");
  await expect(pairs.nth(2).locator(".user-quote-media img")).toHaveAttribute("src", "https://hub.test/media/crop2.jpg");
  await expect(pairs.nth(2).locator(".user-quote-media-label")).toHaveText("dashboard.test");
  await expect(pairs.nth(2).locator(".user-bubble .user-text")).toHaveText("Use capsule radius");
  // Only the regular attachment (image-1.jpg) remains in the photo grid; crops claimed by pairs 2 and 3.
  await expect(block.locator(".user-media-grid img")).toHaveCount(1);
  // Clicking region thumbnail opens lightbox.
  await pairs.nth(2).locator(".user-quote-media").click();
  const preview = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "previewImage").at(-1));
  expect(preview).toMatchObject({ action: "previewImage", urls: ["https://hub.test/media/crop2.jpg"], index: 0 });
  // Trailing general body renders as its own final user bubble.
  await expect(block.locator(".user-bubble .user-text")).toHaveCount(4);
  await expect(block.locator(".user-bubble .user-text").last()).toHaveText("Please update all.");

  // PendingTray renders queued <annotations> cleanly without exposing raw XML tags.
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "selection", working: true,
      upsert: [{
        id: "p-ann", ord: 11, kind: "user", queued: true,
        text: "<annotations>\n[1] text (Chat)\nQuote: Quoted excerpt here\nNote: Pending note\n</annotations>\n\nExtra body",
      }],
    });
  });
  const pendingCard = page.locator(".pending-card").last();
  await expect(pendingCard).toBeVisible();
  await expect(pendingCard).not.toContainText("<annotations>");
  await expect(pendingCard).toContainText("Quoted excerpt here");
  await expect(pendingCard).toContainText("Pending note");
});

test("paired bubbles match single-bubble width and clamp independently per bubble @gate", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const sample = "Compare both approaches and explain which one is easier to maintain.";
  const longNote = Array.from({ length: 24 }, (_, i) => `Detailed note paragraph ${i + 1} checking per-bubble clamping.`).join("\n  \n  ");
  await page.evaluate(({ sample, longNote }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "selection",
      upsert: [
        { id: "u-single-w", ord: 20, kind: "user", text: sample },
        {
          id: "u-paired-w", ord: 21, kind: "user",
          text: `<annotations>\n[1] text (Chat)\nQuote: Target phrase\nNote: ${sample}\n</annotations>`,
        },
        {
          id: "u-multi-clamp", ord: 22, kind: "user",
          text: `<annotations>\n[1] text (Chat)\nQuote: First excerpt\nNote: ${longNote}\n\n[2] text (Chat)\nQuote: Second excerpt\nNote: OK\n</annotations>`,
        },
      ],
    });
  }, { sample, longNote });

  // Paired bubble must NOT shrink recursively relative to an identical standalone single bubble.
  await expect(page.locator('[data-block-id="u-paired-w"] .user-bubble')).toBeVisible();
  const widths = await page.evaluate(() => {
    const single = document.querySelector('[data-block-id="u-single-w"] .user-bubble')!.getBoundingClientRect();
    const paired = document.querySelector('[data-block-id="u-paired-w"] .user-bubble')!.getBoundingClientRect();
    return { sw: Math.round(single.width), sh: Math.round(single.height), pw: Math.round(paired.width), ph: Math.round(paired.height) };
  });
  expect(Math.abs(widths.pw - widths.sw)).toBeLessThanOrEqual(2);
  expect(Math.abs(widths.ph - widths.sh)).toBeLessThanOrEqual(2);

  // Per-bubble clamping: Pair 1 (24 paragraphs) clamps and shows Show More; Pair 2 ("OK") stays unclamped.
  const multiBlock = page.locator('[data-block-id="u-multi-clamp"]');
  const pair1Bubble = multiBlock.locator(".user-reply-pair").nth(0).locator(".user-bubble");
  const pair2Bubble = multiBlock.locator(".user-reply-pair").nth(1).locator(".user-bubble");
  await expect(pair1Bubble).toHaveClass(/\bclamp\b/);
  await expect(pair1Bubble.locator(".user-more")).toBeVisible();
  await expect(pair2Bubble).not.toHaveClass(/\bclamp\b/);
  await expect(pair2Bubble.locator(".user-more")).toBeHidden();
  await pair1Bubble.locator(".user-more").click();
  await expect(pair1Bubble).toHaveClass(/\bopen\b/);
  await expect(pair2Bubble).not.toHaveClass(/\bopen\b/);
});

test("persistent CSS highlight excludes non-selectable chrome and offscreen scroll preserves active native draft @gate", async ({ page }) => {
  await page.evaluate(() => {
    const filler = Array.from({ length: 28 }, (_, i) => ({
      id: `pad-${i}`, ord: 30 + i, kind: "agent", text: `Filler paragraph ${i + 1} so the transcript scrolls past the selection.`,
    }));
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true, lang: "en", nativeAnnotator: true });
    window.SwarmChat.receive({ type: "patch", sessionId: "selection", upsert: filler });
  });
  await expect(page.locator(".agent-body")).toHaveCount(29);
  // Select across first user message and agent message (spanning .turn-source / .time-sep chrome).
  await page.evaluate(async () => {
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    window.scrollTo(0, 0);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.scrollTo(0, 0);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const start = document.querySelector(".user-text")!.firstChild!;
    const end = document.querySelectorAll(".user-text")[1].firstChild!;
    window.getSelection()!.setBaseAndExtent(start, 0, end, end.textContent!.length);
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await expect.poll(async () =>
    page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1)?.visible)
  ).toBe(true);
  await page.evaluate(async () => {
    window.dispatchEvent(new Event("blur"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const chatChromeLeak = await page.evaluate(() => {
    const hl = (globalThis as unknown as { CSS?: { highlights?: Map<string, Iterable<Range>> } }).CSS?.highlights?.get("selection-reply");
    const ranges = hl ? Array.from(hl) : [];
    const timeSep = document.querySelector(".time-sep");
    const turnSource = document.querySelector(".turn-source");
    return {
      count: ranges.length,
      intersectsTimeSep: Boolean(timeSep && ranges.some((r) => r.intersectsNode(timeSep))),
      intersectsTurnSource: Boolean(turnSource && ranges.some((r) => r.intersectsNode(turnSource))),
    };
  });
  expect(chatChromeLeak.count).toBeGreaterThan(0);
  expect(chatChromeLeak.intersectsTimeSep).toBe(false);
  expect(chatChromeLeak.intersectsTurnSource).toBe(false);

  // Scrolling the selected text completely offscreen in nativeAnnotator mode must send scrolling:true,
  // NOT an unconditional visible:false after the 100ms scroll settle timer, and keep highlight alive.
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.scrollTo(0, document.documentElement.scrollHeight);
  });
  await page.waitForTimeout(240);
  const offscreenMsgs = await page.evaluate(() => ({
    anchors: window.__swarmSent.filter((m) => m.action === "selectionAnchor"),
    hasHighlight: Boolean((globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights?.has("selection-reply")),
  }));
  expect(offscreenMsgs.anchors.some((m) => m.visible === false && m.scrolling === true)).toBe(true);
  expect(offscreenMsgs.anchors.some((m) => m.visible === false && !m.scrolling && !m.reason)).toBe(false);
  expect(offscreenMsgs.hasHighlight).toBe(true);

  // FileViewer multi-line selection highlight must NOT intersect line-number gutter cells (.fv-ln).
  await page.goto("/index.html?mode=artifact&demo=none&platform=mac", { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.SwarmFileView!.set({
      path: "/home/ada/Theme.swift",
      name: "Theme.swift",
      text: "line 1\nline 2\nline 3\nline 4\n",
    });
  });
  await expect(page.locator("#fv-L4 .fv-code")).toBeVisible();
  await page.evaluate(async () => {
    const start = document.querySelector("#fv-L1 .fv-code")!;
    const end = document.querySelector("#fv-L4 .fv-code")!;
    const r = document.createRange();
    r.setStart(start, 0);
    r.setEnd(end, end.childNodes.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  });
  const fvLeak = await page.evaluate(() => {
    const hl = (globalThis as unknown as { CSS?: { highlights?: Map<string, Iterable<Range>> } }).CSS?.highlights?.get("selection-reply");
    const ranges = hl ? Array.from(hl) : [];
    const ln2 = document.querySelector("#fv-L2 .fv-ln");
    const ln3 = document.querySelector("#fv-L3 .fv-ln");
    return {
      count: ranges.length,
      intersectsLn2: Boolean(ln2 && ranges.some((r) => r.intersectsNode(ln2))),
      intersectsLn3: Boolean(ln3 && ranges.some((r) => r.intersectsNode(ln3))),
    };
  });
  expect(fvLeak.count).toBeGreaterThanOrEqual(4);
  expect(fvLeak.intersectsLn2).toBe(false);
  expect(fvLeak.intersectsLn3).toBe(false);
});

test("FileViewer code, JSON tree, and Diff selections open inline Reply capsule @gate", async ({ page }) => {
  await page.goto("/index.html?mode=artifact&demo=none&platform=mac", { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.SwarmFileView!.set({
      path: "/home/ada/Theme.swift",
      name: "Theme.swift",
      text: "enum Corner {\n  static let tile: CGFloat = 12\n  static let row: CGFloat = 10\n}\n",
    });
  });
  await expect(page.locator("#fv-L2 .fv-code")).toBeVisible();
  await page.evaluate(() => {
    const start = document.querySelector("#fv-L2 .fv-code")!;
    const end = document.querySelector("#fv-L3 .fv-code")!;
    const r = document.createRange();
    r.setStart(start, 0);
    r.setEnd(end, end.childNodes.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await expectReplyCapsuleReady(page);
  await page.keyboard.type("Keep concentric");
  await page.keyboard.press("Enter");
  const committed = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1));
  expect(committed).toMatchObject({
    note: "Keep concentric",
    sourceKind: "file",
    sourceLabel: "Theme.swift#L2-L3",
    sourceLocation: "/home/ada/Theme.swift",
    sourceLines: "2-3",
  });

  // JSON tree view (.fv-tree-card)
  await page.evaluate(() => {
    window.SwarmFileView!.set({
      path: "/home/ada/config.json",
      name: "config.json",
      text: JSON.stringify({ model: "gemini-pro", retries: 3 }, null, 2),
    });
  });
  await expect(page.locator(".fv-tree-card")).toBeVisible();
  await page.evaluate(() => {
    const el = document.querySelector(".fv-tree-card .fv-jrow")!;
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await expectReplyCapsuleReady(page);
  await page.keyboard.type("Bump retries");
  await page.keyboard.press("Enter");
  const jsonCommit = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1));
  expect(jsonCommit).toMatchObject({ note: "Bump retries", sourceKind: "file", sourceLocation: "/home/ada/config.json" });

  // Diff view (.fv-diff-table td.fv-d-code)
  await page.evaluate(() => {
    window.SwarmFileView!.set({
      path: "/home/ada/change.diff",
      name: "change.diff",
      text: "--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n",
    });
  });
  await expect(page.locator(".fv-diff-table td.fv-d-code").first()).toBeVisible();
  await page.evaluate(() => {
    const el = document.querySelector(".fv-diff-table td.fv-d-code")!;
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await expectReplyCapsuleReady(page);
  await page.keyboard.type("Explain delta");
  await page.keyboard.press("Enter");
  const diffCommit = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1));
  expect(diffCommit).toMatchObject({ note: "Explain delta", sourceKind: "file", sourceLocation: "/home/ada/change.diff" });
});

async function showCard(page: Page) {
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "card-selection", state: "idle",
      items: [
        { id: "card", ord: 1, kind: "tool", tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_card"], head_id: "msg_card", bubbles: ["Before"], last_message: true,
            card: { blocks: [
              { type: "header", text: "Status", accessory: { type: "badge", text: "Pending" } },
              { type: "section", text: "Read `sample`\n\n```js\nlet cardCode = 4;\n```" },
              { type: "table", headers: ["Key", "Value"], rows: [["Result", "Four"]] },
              { type: "time", timestamp: 1700000000 },
              { type: "actions", elements: [{ id: "accept", label: "Approve" }] },
            ] },
          },
        } },
        { id: "after", ord: 2, kind: "user", text: "After" },
      ],
    });
  });
  await expect(page.locator(".icard-btn")).toBeVisible();
}

test("card body code is selectable, card controls and metadata are not @gate", async ({ page }) => {
  await showCard(page);
  const styles = await page.evaluate(() =>
    [".icard-title", ".icard-badge", ".icard-time", ".icard-btn", ".icard-section-body p", ".icard-table td"].map(selector =>
      getComputedStyle(document.querySelector(selector)!).webkitUserSelect));
  expect.soft(styles).toEqual(["none", "none", "none", "none", "text", "text"]);
  await page.locator(".icard-section-body pre code").click({ clickCount: 3, position: { x: 10, y: 8 } });
  await checkActions(page, "let cardCode = 4;");
});

test("a selection across a card includes section text, code and table cells only @gate", async ({ page }) => {
  await showCard(page);
  await page.evaluate(() => {
    const start = document.querySelector(".agent-body p")!;
    const end = document.querySelector(".user-text")!;
    getSelection()!.setBaseAndExtent(start, 0, end, end.childNodes.length);
  });
  const expected = "Before\nRead sample\n\nlet cardCode = 4;\nKey\tValue\nResult\tFour\nAfter";
  await checkKeyboardCopy(page, expected);
  await checkActions(page, expected);
});

for (const cross of [false, true]) {
  test(`indented code survives keyboard copy, Copy and Quote ${cross ? "across messages" : "within pre"} @gate`, async ({ page }) => {
    const code = "    foo()\n    bar()";
    await page.evaluate(code => {
      window.SwarmChat.receive({
        type: "setSession", sessionId: "code-selection", state: "idle",
        items: [
          { id: "py", ord: 1, kind: "agent", text: "```python\n" + code + "\n```" },
          { id: "after", ord: 2, kind: "user", text: "After" },
        ],
      });
    }, code);
    await expect(page.locator("pre code")).toBeVisible();
    await page.evaluate(cross => {
      const start = document.querySelector("pre code")!;
      const end = cross ? document.querySelector(".user-text")! : start;
      getSelection()!.setBaseAndExtent(start, 0, end, end.childNodes.length);
    }, cross);
    const expected = cross ? code + "\nAfter" : code;
    await checkKeyboardCopy(page, expected);
    await checkActions(page, expected);
  });
}

test("multi-line selection starting mid-line anchors strictly above line 1 without overlapping line 2 @gate", async ({ page }) => {
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "multiline-anchor", state: "idle",
      items: [
        { id: "pad1", ord: 1, kind: "user", text: "Preceding prompt so the target message has clear vertical room above line 1." },
        { id: "pad2", ord: 2, kind: "agent", text: "Short acknowledgement paragraph.\n\nSecond spacer line before the target block." },
        {
          id: "m1", ord: 3, kind: "agent",
          text: "First paragraph prefix before the mid-line selection starts right here and wraps cleanly across multiple lines so line two and line three are all part of the selected range.\n\n- Bullet item two continues the multi-line selection cleanly across the full column width.\n- Bullet item three completes the multi-line block.",
        },
      ],
    });
  });
  await expect(page.locator(".agent-body li").last()).toBeVisible();

  const metrics = await page.evaluate(() => {
    const bodies = document.querySelectorAll(".agent-body");
    const targetBody = bodies[bodies.length - 1]!;
    const p = targetBody.querySelector("p")!;
    const pText = p.firstChild as Text;
    const lastLi = targetBody.querySelector("li:last-child")!;
    const liText = lastLi.firstChild as Text;
    const startIdx = Math.max(0, pText.data.indexOf("starts right here"));
    const r = document.createRange();
    r.setStart(pText, startIdx);
    r.setEnd(liText, liText.data.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    const rects = Array.from(r.getClientRects()).filter((rr) => rr.width > 1 && rr.height > 4);
    const line1Top = Math.min(...rects.map((rr) => rr.top));
    const lastBottom = Math.max(...rects.map((rr) => rr.bottom));
    return { line1Top, lastBottom, rectCount: rects.length };
  });

  await expectReplyCapsuleReady(page);
  const pillBox = await page.locator("#selection-reply").boundingBox();
  expect(pillBox).not.toBeNull();
  expect(metrics.rectCount).toBeGreaterThanOrEqual(3);
  expect(metrics.line1Top).toBeGreaterThan(80);
  // Capsule bottom must sit strictly above line 1 top by at least the 8px gap (rounding tolerance 1px).
  expect(pillBox!.y + pillBox!.height).toBeLessThanOrEqual(metrics.line1Top - 7);

  // Also verify nativeAnnotator IPC payload reports rect.y = firstLine.top and rect.y + rect.h = lastLine.bottom.
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    window.__swarmSent.length = 0;
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true, lang: "en", nativeAnnotator: true });
    const bodies = document.querySelectorAll(".agent-body");
    const targetBody = bodies[bodies.length - 1]!;
    const p = targetBody.querySelector("p")!;
    const pText = p.firstChild as Text;
    const lastLi = targetBody.querySelector("li:last-child")!;
    const liText = lastLi.firstChild as Text;
    const startIdx = Math.max(0, pText.data.indexOf("starts right here"));
    const r = document.createRange();
    r.setStart(pText, startIdx);
    r.setEnd(liText, liText.data.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await expect.poll(async () => page.evaluate(() =>
    window.__swarmSent.some((m) => m.action === "selectionAnchor" && m.visible === true)
  )).toBe(true);
  const anchor = await page.evaluate(() =>
    window.__swarmSent.filter((m) => m.action === "selectionAnchor" && m.visible === true).at(-1)
  );
  const rect = anchor?.rect as { x: number; y: number; w: number; h: number };
  expect(Math.abs(rect.y - Math.round(metrics.line1Top))).toBeLessThanOrEqual(1);
  expect(Math.abs((rect.y + rect.h) - Math.round(metrics.lastBottom))).toBeLessThanOrEqual(2);
});

test("pageKeyFocus tracks inputs, iframes, and keyboard-focused controls @gate", async ({ page }) => {
  await page.evaluate(() => {
    window.__swarmSent.length = 0;
    const root = document.getElementById("root")!;
    const ta = Object.assign(document.createElement("textarea"), { id: "test-dom-input" });
    const pad = Object.assign(document.createElement("div"), { id: "test-dom-pad", tabIndex: -1 });
    const btn = Object.assign(document.createElement("button"), { id: "test-dom-btn", textContent: "Act" });
    const frame = Object.assign(document.createElement("iframe"), { id: "test-dom-frame", srcdoc: "<input id='inner'>" });
    frame.setAttribute("sandbox", "allow-scripts");
    root.append(ta, pad, btn, frame);
    ta.focus();
  });
  const ownedEvents = () => page.evaluate(() => window.__swarmSent.filter((m) => m.action === "pageKeyFocus").map((m) => m.owned));
  await expect.poll(ownedEvents).toEqual([true]);
  await page.locator("#test-dom-btn").click();
  await expect.poll(ownedEvents).toEqual([true, false]);
  await page.evaluate(() => { (document.getElementById("test-dom-pad") as HTMLElement).focus(); });
  await page.keyboard.press("Tab");
  await expect.poll(ownedEvents).toEqual([true, false, true]);
  await page.evaluate(() => { (document.getElementById("test-dom-pad") as HTMLElement).focus(); });
  await expect.poll(ownedEvents).toEqual([true, false, true, false]);
  await page.evaluate(() => { (document.getElementById("test-dom-frame") as HTMLIFrameElement).focus(); window.dispatchEvent(new Event("blur")); });
  await expect.poll(ownedEvents).toEqual([true, false, true, false, true]);
  await page.evaluate(() => { (document.getElementById("test-dom-frame") as HTMLIFrameElement).blur(); window.dispatchEvent(new Event("focus")); });
  await expect.poll(ownedEvents).toEqual([true, false, true, false, true, false]);
  const colors = await page.evaluate(() => {
    const pill = document.getElementById("selection-reply")!, btn = pill.querySelector<HTMLElement>(".sel-pill-submit")!;
    const idleBg = getComputedStyle(btn).backgroundColor;
    pill.classList.add("has-note");
    const activeBg = getComputedStyle(btn).backgroundColor, activeFg = getComputedStyle(btn).color;
    pill.classList.remove("has-note");
    return { idleBg, activeBg, activeFg };
  });
  expect(colors.activeBg).not.toBe(colors.idleBg);
  expect(colors.activeFg).toBe("rgb(255, 255, 255)");
});

test("cited inbox messages render <annotations> and legacy leading quotes as detached quote pills @gate", async ({ page }) => {
  const ts = Math.floor(Date.now() / 1000);
  const longExcerpt = Array.from({ length: 6 }, (_, i) => `Quoted requirement line ${i + 1} with enough detail to exceed three visual lines in the pill.`).join("\n  ");
  const longRelay = Array.from({ length: 24 }, (_, i) => `Coordinator context paragraph ${i + 1} for independent bubble clamping verification.`).join("\n\n");
  await page.evaluate(({ ts, longExcerpt, longRelay }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "selection",
      upsert: [
        {
          id: "c-ann-relay", ord: 30, kind: "inbox", sender: "review", ts: ts + 700,
          cite: "<annotations>\n[1] text (Chat)\nQuote: Disallow forwarding received citations to downstream workers.\nNote: Allow chain forwarding from A to B to C, and only block circular loops.\n</annotations>",
          text: "Follow up on this and report back to @review.",
        },
        {
          id: "c-ann-pure", ord: 31, kind: "inbox", sender: "review", ts: ts + 710,
          cite: "<annotations>\n[1] text (report.pdf)\nPage: 3\nQuote: Baseline latency stayed under 40ms.\nNote: Include this chart in the appendix.\n</annotations>",
          text: "",
        },
        {
          id: "c-ann-quote-only", ord: 32, kind: "inbox", sender: "review", ts: ts + 720,
          cite: "<annotations>\n[1] text (Chat)\nQuote: Keep the retry timeout at 15 seconds.\n</annotations>",
          text: "Check the retry helper before changing it.",
        },
        {
          id: "c-ann-multi", ord: 33, kind: "inbox", sender: "review", ts: ts + 730,
          cite: "First plain user message.\n\n<annotations>\n[1] text (Chat)\nQuote: Second quoted snippet\nNote: Second annotated note\n</annotations>",
          text: "Handle both messages in one PR.",
        },
        {
          id: "c-legacy-quote", ord: 34, kind: "inbox", sender: "review", ts: ts + 740,
          cite: "> Legacy quoted line\n\nUpdate the handler accordingly.",
          text: "Ping @review once verified.",
        },
        {
          id: "c-code-fence", ord: 35, kind: "inbox", sender: "review", ts: ts + 750,
          cite: "Example wire format:\n```\n<annotations>\n[1] text (Chat)\nQuote: literal inside fence\nNote: keep literal\n</annotations>\n```",
          text: "",
        },
        {
          id: "c-ann-clamp", ord: 36, kind: "inbox", sender: "review", ts: ts + 760,
          cite: `<annotations>\n[1] text (Chat)\nQuote: ${longExcerpt}\nNote: Short note from user.\n</annotations>`,
          text: longRelay,
        },
        {
          id: "c-unclosed-nested", ord: 37, kind: "inbox", sender: "review", ts: ts + 770,
          cite: "<annotations>\nIMPORTANT: Do not deploy yet!\n\n<annotations>\n[1] text (Chat)\nQuote: Real quote\nNote: Real note\n</annotations>",
          text: "",
        },
        {
          id: "c-malformed-prefix", ord: 38, kind: "inbox", sender: "review", ts: ts + 780,
          cite: "<annotations>\nProse warning:\n[1] text (Chat)\nQuote: Foo\nNote: Bar\n</annotations>",
          text: "",
        },
        {
          id: "c-fence-longer-close", ord: 39, kind: "inbox", sender: "review", ts: ts + 790,
          cite: "```\ncode example\n````\n\n<annotations>\n[1] text (Chat)\nQuote: After longer fence\nNote: Parsed cleanly\n</annotations>",
          text: "",
        },
        {
          id: "c-inline-ticks", ord: 40, kind: "inbox", sender: "review", ts: ts + 800,
          cite: "```<annotations>``` is the tag.\n\n<annotations>\n[1] text (Chat)\nQuote: After inline span\nNote: Also parsed cleanly\n</annotations>",
          text: "",
        },
        {
          id: "c-empty-ann", ord: 41, kind: "inbox", sender: "review", ts: ts + 810,
          cite: "<annotations>\n[1] text (Chat)\nContext: only context\n</annotations>",
          text: "",
        },
        {
          id: "c-region-fallback", ord: 42, kind: "inbox", sender: "review", ts: ts + 820,
          cite: "<annotations>\n[1] region (diagram.pdf)\nPage: 4\nNote: Check axis labels\n</annotations>",
          text: "",
        },
      ],
    });
  }, { ts, longExcerpt, longRelay });

  // 1. Primary reported case: cited <annotations> + coordinator relay note.
  const b1 = page.locator('[data-block-id="c-ann-relay"]');
  await expect(b1.locator(".user-from .member-ref")).toBeVisible();
  await expect(b1).not.toContainText("<annotations>");
  await expect(b1).not.toContainText("</annotations>");
  await expect(b1.locator(".user-reply-pair")).toHaveCount(1);
  await expect(b1.locator(".user-quote-pill .user-quote-body")).toContainText("Disallow forwarding received citations to downstream workers.");
  await expect(b1.locator(".user-bubble .user-text.has-cite .user-cited")).toHaveText("Allow chain forwarding from A to B to C, and only block circular loops.");
  await expect(b1.locator(".user-bubble .user-text.has-cite .user-relay-note")).toContainText("Follow up on this and report back to");
  await expect(b1.locator(".user-bubble .user-relay-note .member-ref")).toBeVisible();
  const order1 = await b1.evaluate((el) => {
    const q = el.querySelector(".user-quote-pill")!.getBoundingClientRect();
    const c = el.querySelector(".user-cited")!.getBoundingClientRect();
    const n = el.querySelector(".user-relay-note")!.getBoundingClientRect();
    return { quoteAboveCited: q.bottom <= c.top + 1, citedAboveNote: c.bottom <= n.top + 1 };
  });
  expect(order1.quoteAboveCited).toBe(true);
  expect(order1.citedAboveNote).toBe(true);

  // 2. Pure cited <annotations> without relay note, preserving non-chat source + page label.
  const b2 = page.locator('[data-block-id="c-ann-pure"]');
  await expect(b2).not.toContainText("<annotations>");
  await expect(b2.locator(".user-quote-pill .user-quote-source")).toHaveText("report.pdf p.3");
  await expect(b2.locator(".user-quote-pill .user-quote-body")).toContainText("Baseline latency stayed under 40ms.");
  await expect(b2.locator(".user-bubble .user-cited")).toHaveText("Include this chart in the appendix.");
  await expect(b2.locator(".user-relay-note")).toHaveCount(0);

  // 3. Quote-only cited <annotations> + relay note: no empty .user-cited and no orphan top divider.
  const b3 = page.locator('[data-block-id="c-ann-quote-only"]');
  await expect(b3).not.toContainText("<annotations>");
  await expect(b3.locator(".user-quote-pill .user-quote-body")).toContainText("Keep the retry timeout at 15 seconds.");
  await expect(b3.locator(".user-cited")).toHaveCount(0);
  await expect(b3.locator(".user-bubble .user-relay-note")).toHaveText("Check the retry helper before changing it.");
  const b3Divider = await b3.locator(".user-relay-note").evaluate((el) => {
    const cs = getComputedStyle(el);
    return { borderTopWidth: cs.borderTopWidth, marginTop: cs.marginTop };
  });
  expect(b3Divider.borderTopWidth).toBe("0px");
  expect(b3Divider.marginTop).toBe("0px");

  // 4. Multi-message citation (plain text + <annotations> + relay note).
  const b4 = page.locator('[data-block-id="c-ann-multi"]');
  await expect(b4).not.toContainText("<annotations>");
  await expect(b4.locator(".user-bubble")).toHaveCount(2);
  await expect(b4.locator(".user-bubble").nth(0).locator(".user-cited")).toHaveText("First plain user message.");
  await expect(b4.locator(".user-reply-pair .user-quote-pill .user-quote-body")).toContainText("Second quoted snippet");
  await expect(b4.locator(".user-bubble").nth(1).locator(".user-cited")).toHaveText("Second annotated note");
  await expect(b4.locator(".user-bubble").nth(1).locator(".user-relay-note")).toHaveText("Handle both messages in one PR.");

  // 5. Cited legacy leading `> ` quote detaches cleanly into a quote pill above the cited bubble.
  const b5 = page.locator('[data-block-id="c-legacy-quote"]');
  await expect(b5.locator(".user-quote-pill .user-quote-body")).toHaveText("Legacy quoted line");
  await expect(b5.locator(".user-card .user-cited")).toHaveText("Update the handler accordingly.");
  await expect(b5.locator(".user-card .user-relay-note .member-ref")).toBeVisible();

  // 6. <annotations> inside a fenced code block stays literal.
  const b6 = page.locator('[data-block-id="c-code-fence"]');
  await expect(b6.locator(".user-quote-pill")).toHaveCount(0);
  await expect(b6.locator(".user-cited")).toContainText("<annotations>");
  await expect(b6.locator(".user-cited")).toContainText("literal inside fence");

  // 7. Long quote fold and bubble Show More both work on cited <annotations>.
  const b7 = page.locator('[data-block-id="c-ann-clamp"]');
  await expect(b7.locator(".user-quote-fold")).toHaveClass(/\bclamp\b/);
  await b7.locator(".user-quote-toggle").click();
  await expect(b7.locator(".user-quote-fold")).toHaveClass(/\bopen\b/);
  await expect(b7.locator(".user-bubble")).toHaveClass(/\bclamp\b/);
  await b7.locator(".user-more").click();
  await expect(b7.locator(".user-bubble")).toHaveClass(/\bopen\b/);

  // 8. Unclosed outer <annotations> preserves intervening prose and still parses the inner valid block.
  const b8 = page.locator('[data-block-id="c-unclosed-nested"]');
  await expect(b8.locator(".user-bubble").nth(0).locator(".user-cited")).toContainText("IMPORTANT: Do not deploy yet!");
  await expect(b8.locator(".user-reply-pair .user-quote-pill .user-quote-body")).toHaveText("Real quote");
  await expect(b8.locator(".user-reply-pair .user-bubble .user-cited")).toHaveText("Real note");

  // 9. Malformed <annotations> with leading prose before entry header falls back to plain text without dropping prose.
  const b9 = page.locator('[data-block-id="c-malformed-prefix"]');
  await expect(b9.locator(".user-quote-pill")).toHaveCount(0);
  await expect(b9.locator(".user-cited")).toContainText("Prose warning:");
  await expect(b9.locator(".user-cited")).toContainText("<annotations>");

  // 10. CommonMark longer closing fence (```` closing ```) closes the fence so following <annotations> parses cleanly.
  const b10 = page.locator('[data-block-id="c-fence-longer-close"]');
  await expect(b10.locator(".user-reply-pair .user-quote-pill .user-quote-body")).toHaveText("After longer fence");
  await expect(b10.locator(".user-reply-pair .user-bubble .user-cited")).toHaveText("Parsed cleanly");
  await expect(b10).not.toContainText("<annotations>");

  // 11. Leading inline triple-backtick code span does not open a code fence, so following <annotations> parses cleanly.
  const b11 = page.locator('[data-block-id="c-inline-ticks"]');
  await expect(b11.locator(".user-reply-pair .user-quote-pill .user-quote-body")).toHaveText("After inline span");
  await expect(b11.locator(".user-reply-pair .user-bubble .user-cited")).toHaveText("Also parsed cleanly");
  await expect(b11.locator(".user-bubble").nth(0).locator(".user-cited")).toContainText("is the tag.");

  // 12. Unrenderable <annotations> block (no quote, note, or non-chat source) falls back to plain text instead of an empty bubble.
  const b12 = page.locator('[data-block-id="c-empty-ann"]');
  await expect(b12.locator(".user-reply-pair")).toHaveCount(0);
  await expect(b12.locator(".user-cited")).toContainText("only context");

  // 13. Cited region fallback pill without an attached crop image does not truncate a short source label.
  const b13 = page.locator('[data-block-id="c-region-fallback"]');
  const regionSource = b13.locator(".user-quote-media-wrap .user-quote-pill .user-quote-source");
  await expect(regionSource).toHaveText("diagram.pdf p.4");
  const regionFit = await regionSource.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    marginBottom: getComputedStyle(el).marginBottom,
  }));
  expect(regionFit.scrollWidth).toBeLessThanOrEqual(regionFit.clientWidth);
  expect(regionFit.marginBottom).toBe("0px");
  await expect(b13.locator(".user-bubble .user-cited")).toHaveText("Check axis labels");
});
