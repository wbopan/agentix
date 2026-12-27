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

async function expandOrb(page: Page) {
  const pill = page.locator("#selection-reply.visible");
  await expect(pill).toBeVisible();
  await pill.hover();
  await expect(pill).toHaveClass(/\bexpanded\b/);
  await page.evaluate(async () => {
    const el = document.getElementById("selection-reply");
    if (el) await Promise.allSettled(el.getAnimations().map((a) => a.finished));
  });
}

async function checkActions(page: Page, text: string) {
  await expandOrb(page);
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
  await expandOrb(page);
  await page.locator('#selection-reply [data-sel-action="quote"]').click();
  const quote = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1)?.text);
  expect(quote).toMatch(/^Example\n+print\(42\)$/);
});

test("V2-B Liquid Glass orb anchors at top-left edge, expands rightward on hover, and submits inline note @gate", async ({ page }) => {
  const target = page.locator(".agent-body p").first();
  await target.click({ clickCount: 3, position: { x: 24, y: 12 } });
  const pill = page.locator("#selection-reply.visible");
  await expect(pill).toBeVisible();

  const targetBox = (await target.boundingBox())!;
  const restBox = (await pill.boundingBox())!;
  // Resting state: quiet 34px circular orb anchored at top-left edge above first line
  expect(restBox.width).toBeLessThanOrEqual(40);
  expect(restBox.y + restBox.height).toBeLessThanOrEqual(targetBox.y + 2);
  expect(Math.abs(restBox.x - targetBox.x)).toBeLessThan(14);
  await expect(pill).not.toHaveClass(/\bexpanded\b/);

  // Hover smoothly expands rightward; clicking locks open and Enter commits note
  await pill.hover();
  await expect(pill).toHaveClass(/\bexpanded\b/);
  await pill.click();
  await page.locator("#selection-reply .sel-ann-input").fill("Recompute with exact SE");
  await page.keyboard.press("Enter");
  const committed = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerQuote").at(-1));
  expect(committed).toMatchObject({ text: agent, note: "Recompute with exact SE", sourceKind: "chat" });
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
    preferLeftGutter: true,
    sessionId: "selection",
  });
  expect(anchor.rect.w).toBeGreaterThan(20);
  expect(anchor.firstLineHeight).toBeGreaterThanOrEqual(12);
  // gutterEdgeX is aligned to the enclosing bubble's left edge (<= selection rect.x).
  expect(anchor.gutterEdgeX).toBeLessThanOrEqual(anchor.rect.x);

  // Typing a printable key directly forwards selectionAnchorKey to native overlay and must NOT resurrect via keyup rAF after blur.
  await page.keyboard.press("x");
  const keyMsg = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchorKey").at(-1));
  expect(keyMsg).toMatchObject({ action: "selectionAnchorKey", key: "x" });

  // Blurring WKWebView cancels pending rAF and sends reason="blur" so native host can keep editing open.
  await page.evaluate(async () => {
    window.dispatchEvent(new Event("blur"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const blurMsg = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1));
  expect(blurMsg).toMatchObject({ action: "selectionAnchor", visible: false, reason: "blur" });

  // Clearing DOM selection AFTER blur must still emit an unconditional visible=false (not swallowed by blur state).
  await page.evaluate(async () => {
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const uncondHide = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "selectionAnchor").at(-1));
  expect(uncondHide).toEqual({ action: "selectionAnchor", visible: false });

  // Re-select and verify setHidden(true) resets native anchor, and clearSelection clears DOM selection.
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
  await page.evaluate(() => window.SwarmChat.receive({ type: "command", name: "clearSelection" }));
  expect(await page.evaluate(() => window.getSelection()?.isCollapsed ?? true)).toBe(true);

  // Structured FileViewer code surface must emit preferLeftGutter: false so mid-line selections never cover left code.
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
  expect(codeAnchor).toMatchObject({ visible: true, sourceKind: "file", preferLeftGutter: false });
});

test("sent <annotations> chips deduplicate synthesized image names and separate thumb lightbox from body expand @gate", async ({ page }) => {
  // Sent <annotations> block renders compact .user-ann-chip pills cleanly above .user-card,
  // deduplicates engine-synthesized filenames (image-1.jpg, image-2.jpg, image-3.jpg) by tail order,
  // opens lightbox on thumbnail click, and expands domHint/full note on chip body click.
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
        text: "<annotations>\n[1] text (Chat)\nQuote: The first approach is easier to maintain.\nNote: Recompute with exact SE\n\n[2] region (fig2.png)\nBBox: 0.10,0.20,0.30,0.40\nImage: snip-fig2-a1b2.jpg\nNote: Shift legend left\n\n[3] region (dashboard.test)\nSource: https://dashboard.test\nBBox: 0.20,0.10,0.30,0.20\nImage: snip-dashboard-c3d4.jpg\nDOM: header > button.cta \"Deploy\"\nNote: Use capsule radius\n</annotations>\n\nPlease update all.",
      }],
    });
  });
  const block = page.locator('[data-block-id="u-ann"]');
  const chips = block.locator(".user-ann-chip");
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(0)).toContainText("Recompute with exact SE");
  await expect(chips.nth(1)).toContainText("Shift legend left");
  await expect(chips.nth(2)).toContainText("Use capsule radius");
  // Only the regular attachment (image-1.jpg) remains in the photo grid; crops claimed by chips 2 and 3.
  await expect(block.locator(".user-media-grid img")).toHaveCount(1);
  await expect(chips.nth(1).locator(".user-ann-thumb img")).toHaveAttribute("src", "https://hub.test/media/crop1.jpg");
  await expect(chips.nth(2).locator(".user-ann-thumb img")).toHaveAttribute("src", "https://hub.test/media/crop2.jpg");
  // Thumbnail click opens lightbox; body click toggles .open and reveals .user-ann-dom.
  await expect(chips.nth(2).locator(".user-ann-dom")).toBeHidden();
  await chips.nth(2).locator(".user-ann-body").click();
  await expect(chips.nth(2)).toHaveClass(/\bopen\b/);
  await expect(chips.nth(2).locator(".user-ann-dom")).toBeVisible();
  await expect(chips.nth(2).locator(".user-ann-dom")).toContainText("header > button.cta");
  await chips.nth(2).locator(".user-ann-thumb").click();
  const preview = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "previewImage").at(-1));
  expect(preview).toMatchObject({ action: "previewImage", urls: ["https://hub.test/media/crop2.jpg"], index: 0 });
  await expect(block.locator(".user-text")).toHaveText("Please update all.");
});

test("FileViewer code, JSON tree, and Diff selections open Liquid Glass orb @gate", async ({ page }) => {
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
  await expandOrb(page);
  await page.locator("#selection-reply .sel-ann-input").fill("Keep concentric");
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
  await expandOrb(page);
  await page.locator("#selection-reply .sel-ann-input").fill("Bump retries");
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
  await expandOrb(page);
  await page.locator("#selection-reply .sel-ann-input").fill("Explain delta");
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
  expect(await page.evaluate(() => getSelection()!.toString().trim())).toBe("let cardCode = 4;");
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
