import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { assert, webkitPage, sendDock, sendCommand, composerState } from "./helpers";

test("question @gate", async ({ browser, baseURL }) => {
  await runQuestionTest(browser, baseURL);
});
test("swipe quote", async ({ browser, baseURL }, testInfo) => {
  await runSwipeQuoteTest(browser, baseURL, testInfo.outputDir);
});
test("press", async ({ browser, baseURL }) => {
  await runPressTest(browser, baseURL);
});
test("a host-handled click after a small drag fires only once", async ({ page }) => {
  await page.goto("/index.html?demo=none&platform=mac");
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.className = "embed-expand-btn";
    Object.assign(button.style, { position: "fixed", top: "80px", right: "80px", width: "44px", height: "44px", opacity: "1", zIndex: 50 });
    document.body.append(button);
    window.addEventListener("click", e => {
      if (!button.contains(e.target as Node)) return;
      button.dataset.clicks = String(Number(button.dataset.clicks || 0) + 1);
      e.stopPropagation();
    }, true);
  });
  const button = page.locator(".embed-expand-btn");
  await button.hover();
  await page.mouse.down();
  const box = await button.boundingBox();
  await page.mouse.move(box.x + box.width / 2 + 4, box.y + box.height / 2, { steps: 2 });
  await page.mouse.up();
  await page.waitForTimeout(160);
  assert(await button.getAttribute("data-clicks") === "1", "a captured native click must not fire again");
});
test("user bubble @gate", async ({ browser, baseURL }, testInfo) => {
  await runUserBubbleTest(browser, baseURL, testInfo.outputDir);
});
test("chat ux upgrades @gate", async ({ browser, baseURL }) => {
  await runChatUxUpgradesTest(browser, baseURL);
});

// press.js: glass buttons grow while held and cancel when dragged away; rows light after the scroll
// delay (or flash on a quick tap); a press never blocks the click.
// Swipe to quote (app.js): a block dragged left past 60 pt goes into the composer as a "> " quote,
// once; below that nothing happens; the block springs back; a vertical drag still scrolls; a code
// block, a table row and a formula give their source; a trackpad's two-finger swipe does the same.
const SWIPE_TEXT = [
  "First paragraph to quote.",
  "",
  "- list item one",
  "- list item two",
  "",
  "| Name | Value |",
  "| --- | --- |",
  "| alpha | 1 |",
  "| beta | 2 |",
  "",
  "| Stage | Cold | Warm | Cache key | Notes | Owner | Status |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  "| Local build both platforms | 180s | 18s | SourcePackages and DerivedData | Clean worktree every time | builder | done |",
  "",
  "```js",
  "const x = 1;",
  "```",
  "",
  "$$E = mc^2$$",
  "",
  "---",
  "",
  "Last paragraph.",
].join("\n");

// Answering ask_question: the live card turns into the answered card in place once swarmd has the
// answer, and the answered step grows from that card's height (no collapse, no fade), showing the pick.
async function runQuestionTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 900, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`);
  await page.waitForFunction(() => window.SwarmChat);
  const T = 1795682000;
  const items = [];
  for (let i = 0; i < 6; i += 1) {
    items.push({ id: `u${i}`, ord: i * 10, kind: "user", ts: T + i * 10, text: `hello ${i}` });
    items.push({ id: `a${i}`, ord: i * 10 + 5, kind: "agent", ts: T + i * 10 + 5, text: `reply ${i}` });
  }
  const pick = "务实长程训练环境：守住不泄题、物理隔离等硬底线";
  const ask = { id: "s9", ord: 400, kind: "tool", ts: T + 400, tool: { name: "ask_question", status: "running", icon: "help", act: ["Ask", "Ask"], detail: "Q?" } };
  items.push(ask);
  const question = { id: "rid1", title: "Q?", options: [], questions: [{ key: "q1", title: "合格标准定在哪一档？", multi: false,
    options: [{ id: "1", name: pick, recommended: true }, { id: "2", name: "标杆级多阶段" }], other: "q1_other" }] };
  const send = (m) => page.evaluate((x) => window.SwarmChat.receive(x), m);
  await send({ type: "setSession", sessionId: "q", title: "T", state: { working: true, question }, working: true, items, question });
  await page.waitForTimeout(400);
  await page.click(".question-opt");
  await page.click("[data-q-submit]");
  await send({ type: "patch", sessionId: "q", question: null });
  await page.evaluate(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const slot = document.querySelector("[data-slot='question']");
    if (slot) await Promise.allSettled(slot.getAnimations({ subtree: true }).map((a) => a.finished));
    await new Promise((r) => requestAnimationFrame(() => r()));
  });
  const mid = await page.evaluate(() => {
    const slot = document.querySelector("[data-slot='question']");
    return { hidden: slot.hidden, text: slot.textContent, h: slot.offsetHeight };
  });
  assert(!mid.hidden && mid.text.includes(pick) && !mid.text.includes("Recommended"), `answered card in place: ${JSON.stringify(mid)}`);
  const done = { ...ask, tool: { ...ask.tool, status: "done", output: `A1: (Recommended) ${pick}`,
    args: JSON.stringify({ questions: [{ question: "合格标准定在哪一档？", options: [`(Recommended) ${pick}`, "标杆级多阶段"] }] }) } };
  await send({ type: "patch", sessionId: "q", upsert: [done] });
  // A patch renders in the next animation frame (scheduleChatRender); a fixed 30 ms missed slow frames.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const after = await page.evaluate(() => {
    const el = document.querySelector('[data-block-id="s9"]');
    const slot = document.querySelector("[data-slot='question']");
    return { fade: el.classList.contains("fade-in"), h: el.getBoundingClientRect().height, slot: slot.hidden, text: el.textContent };
  });
  assert(!after.fade && after.slot && after.h > mid.h * 0.6, `answered step takes the card's place: ${JSON.stringify(after)}`);
  assert(after.text.includes(pick) && !after.text.includes("No answer") && !after.text.includes("(Recommended)"), `answer shown: ${after.text}`);

  // ⌘⏎ (native submitQueue command) while focused in a Question Card free-form input submits the
  // question card instead of queueing the composer draft.
  const q2 = { id: "rid2", title: "Q2?", options: [], questions: [{ key: "q2", title: "补充说明？", multi: false,
    options: [{ id: "1", name: "方案 A", recommended: true }], other: "q2_other" }] };
  await send({ type: "patch", sessionId: "q", question: q2 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const qCmdResult = await page.evaluate(() => {
    window.__swarmSent = [];
    const qInput = document.querySelector("[data-q-text]");
    qInput.focus();
    qInput.value = "自定义回答";
    qInput.dispatchEvent(new Event("input", { bubbles: true }));
    window.SwarmChat.receive({ type: "command", name: "submitQueue" });
    const inCard = {
      answers: window.__swarmSent.filter((m) => m.action === "answer"),
      sends: window.__swarmSent.filter((m) => m.action === "send"),
      queued: window.__swarmSent.filter((m) => m.action === "composerKey"),
    };
    // Anywhere else ⌘⏎ is the composer's: the page hands it back to the app.
    qInput.blur();
    window.SwarmChat.receive({ type: "command", name: "submitQueue" });
    inCard.outside = window.__swarmSent.filter((m) => m.action === "composerKey").map((m) => m.key);
    return inCard;
  });
  assert(qCmdResult.answers.length === 1 && qCmdResult.sends.length === 0 && qCmdResult.queued.length === 0 &&
    JSON.stringify(qCmdResult.outside) === '["queue"]',
    `⌘⏎ in Question Card submits question, never the composer's draft: ${JSON.stringify(qCmdResult)}`);

  assert(!errors.length, `page errors: ${errors}`);
  await page.close();
  console.log("question test: PASSED");
}

async function runSwipeQuoteTest(browser, baseUrl, outDir) {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true, colorScheme: "light" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(300);
  await page.evaluate((text) => {
    window.SwarmChat.receive({ type: "patch", sessionId: "demo-chat-1", upsert: [{ id: "s-swipe", ord: 991, kind: "agent", text }] });
  }, SWIPE_TEXT);
  await page.waitForTimeout(400);
  const cdp = await context.newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  const body = '[data-block-id="s-swipe"] .agent-body';
  // What the page hands the native composer (`composerQuote`), and the draft the composer makes of it:
  // each quote once (`unique`), as "> " lines, a blank line between them.
  const quotesOf = (p) => p.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "composerQuote"));
  const draftOf = (list) => {
    const seen = [];
    for (const q of list) if (!(q.unique && seen.includes(q.text))) seen.push(q.text);
    return seen.map((t) => t.split("\n").map((l) => `> ${l}`).join("\n")).join("\n\n");
  };
  const quotes = () => quotesOf(page);
  const draft = async () => draftOf(await quotes());
  // Brings the element into view above the composer and returns a point on it.
  // (The page's bottom follower may move it once more, so the point is read after it settles.)
  const pointOn = async (sel) => {
    await page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), sel);
    await page.waitForTimeout(250);
    return page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      return { x: Math.min(r.left + r.width / 2, r.right - 40), y: r.top + Math.min(r.height / 2, 10) };
    }, sel);
  };
  const transformOf = (sel) => page.evaluate((sel) => document.querySelector(sel).style.transform, sel);
  const swipeLeft = async (sel, dist, midCheck, shot) => {
    const p = await pointOn(sel);
    await touch("touchStart", p.x, p.y);
    const steps = 8;
    for (let i = 1; i <= steps; i++) { await touch("touchMove", p.x - (dist * i) / steps, p.y + i * 0.4); await page.waitForTimeout(16); }
    const mid = midCheck ? await midCheck() : null;
    if (shot) await page.screenshot({ path: path.join(outDir, `${shot}.png`) });
    await touch("touchEnd");
    await page.waitForTimeout(500);
    return mid;
  };

  const para = `${body} > p:first-child`;
  // Below the threshold: follows the finger, then springs back, no quote.
  await page.evaluate(() => { window.__swarmSent = []; });
  const short = await swipeLeft(para, 40, () => transformOf(para));
  assert(/translateX\(-\d/.test(short || ""), `the block follows the finger (${short})`);
  assert((await draft()).trim() === "", `below 60 pt nothing is quoted (${JSON.stringify(await draft())})`);
  assert((await transformOf(para)) === "", "it springs back after a short swipe");
  assert(!(await page.evaluate(() => (window.__swarmSent || []).some((m) => m.action === "haptic"))), "no haptic below the threshold");

  // Past it: the reply mark shows, one haptic, the paragraph is quoted, the keyboard stays down.
  fs.mkdirSync(outDir, { recursive: true });
  const mid = await swipeLeft(para, 100, () => page.evaluate(() => {
    const m = document.querySelector(".swipe-mark");
    return { shown: !m.hidden && parseFloat(m.style.opacity) > 0.9, armed: m.classList.contains("armed") };
  }), "swipe-iphone-light");
  assert(mid.shown && mid.armed, `the reply mark shows past the threshold (${JSON.stringify(mid)})`);
  const haptics = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "haptic").length);
  assert(haptics === 1, `one light haptic when crossing (${haptics})`);
  assert((await draft()).trim() === "> First paragraph to quote.", `the paragraph is quoted (${JSON.stringify(await draft())})`);
  assert((await transformOf(para)) === "", "it springs back after quoting");
  const firstQuote = (await quotes())[0];
  assert((await quotes()).length === 1 && firstQuote.focus === false && firstQuote.unique === true,
    `a touch swipe quotes once and does not raise the keyboard: ${JSON.stringify(firstQuote)}`);

  // Again: no duplicate (the page asks for it once only, `unique`). Then more blocks, in the order swiped.
  await swipeLeft(para, 100);
  const again = await quotes();
  assert(again.length === 2 && again[1].text === firstQuote.text && again[1].unique, `a second swipe asks for the quote once only: ${JSON.stringify(again)}`);
  await swipeLeft(`${body} li:nth-child(2)`, 100);
  await swipeLeft(`${body} tbody tr:first-child td:first-child`, 100);
  await swipeLeft(`${body} .md-code pre`, 100);
  await swipeLeft(`${body} .md-math`, 100);
  // A wide table that can still scroll left: the swipe scrolls it and quotes nothing; once at its
  // end, the row is quoted.
  await page.evaluate((sel) => document.querySelectorAll(`${sel} .md-table-wrap`)[1].setAttribute("data-wide", ""), body);
  const wide = `${body} .md-table-wrap[data-wide]`;
  const wideInfo = await page.evaluate((sel) => { const w = document.querySelector(sel); return { over: w.scrollWidth - w.clientWidth, left: w.scrollLeft }; }, wide);
  assert(wideInfo.over > 20, `the wide table scrolls sideways on the phone (${wideInfo.over}px)`);
  const midDraft = await draft();
  await swipeLeft(`${wide} tbody td:first-child`, 100);
  assert((await draft()) === midDraft, `a swipe on a table that can still scroll quotes nothing:\n${await draft()}`);
  await page.evaluate((sel) => { const w = document.querySelector(sel); w.scrollLeft = w.scrollWidth; }, wide);
  await page.waitForTimeout(100);
  await swipeLeft(`${wide} tbody td:last-child`, 100);
  const wideDraft = (await draft()).slice(midDraft.length);
  assert(/> Stage: Local build both platforms\n(> .*\n)*> Status: done/.test(wideDraft), `at its end the row is quoted:\n${wideDraft}`);
  const all = (await draft()).slice(0, midDraft.length);
  const want = [
    "> First paragraph to quote.",
    "> list item two",
    "> Name: alpha\n> Value: 1",
    "> ```js\n> const x = 1;\n> ```",
    "> $$E = mc^2$$",
  ].join("\n\n");
  assert(all.trim() === want, `quotes in the order swiped, none twice, sources kept:\n${all}\n---want---\n${want}`);

  // A vertical drag scrolls and quotes nothing.
  const before = await draft();
  const p = await pointOn(`${body} > p:last-child`);
  const y0 = await page.evaluate(() => window.scrollY);
  await touch("touchStart", p.x, p.y);
  for (let i = 1; i <= 10; i++) { await touch("touchMove", p.x - i * 2, p.y + i * 25); await page.waitForTimeout(16); }
  const vt = await transformOf(`${body} > p:last-child`);
  await touch("touchEnd");
  await page.waitForTimeout(400);
  const y1 = await page.evaluate(() => window.scrollY);
  assert(vt === "", `a vertical drag does not move the block (${vt})`);
  assert(Math.abs(y1 - y0) > 40, `a vertical drag still scrolls (${y0} -> ${y1})`);
  assert((await draft()) === before, "a vertical drag quotes nothing");

  // The 56 pt strips along both sides belong to the drawers (--edge-swipe, Space.edgeSwipe): a swipe
  // starting in them quotes nothing, right at the bezel or just inside the strip's inner edge; one
  // starting just past it quotes as anywhere else.
  const edge = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--edge-swipe")));
  assert(edge === 56, `the drawers' edge strip is 56 pt (${edge})`);
  const swipeFromX = async (x0) => {
    const e = await pointOn(`${body} > p:last-child`);
    await touch("touchStart", x0, e.y);
    for (let i = 1; i <= 8; i++) { await touch("touchMove", Math.max(1, x0 - i * 15), e.y); await page.waitForTimeout(16); }
    await touch("touchEnd");
    await page.waitForTimeout(400);
  };
  for (const x0 of [393 - 10, 393 - 50, 50, 10]) {
    await swipeFromX(x0);
    assert((await draft()) === before, `a swipe starting ${x0} pt from the left, inside an edge strip, quotes nothing`);
  }
  await swipeFromX(393 - 63);
  const pastEdge = (await draft()).slice(before.length);
  assert(pastEdge.trim() === "> Last paragraph.", `a swipe starting just past the strip quotes (${JSON.stringify(pastEdge)})`);

  // Non-block gaps & outer containers inside `.agent-body` (gap between paragraphs where
  // `target === .agent-body`, gap left by a divider, `<ul>` padding gutter, `.md-table-wrap` border)
  // must NEVER climb out of `.agent-body` to `<html>`/`#root` or quote whole containers.
  await page.evaluate(() => { window.__swarmSent = []; });
  const swipePoint = async (x, y) => {
    await touch("touchStart", x, y);
    let htmlTransformed = false;
    for (let i = 1; i <= 8; i++) {
      await touch("touchMove", x - i * 12, y);
      await page.waitForTimeout(16);
      if (i === 6) {
        htmlTransformed = await page.evaluate(() => Boolean(document.documentElement.style.transform || document.getElementById("root")?.style.transform));
      }
    }
    await touch("touchEnd");
    await page.waitForTimeout(350);
    return htmlTransformed;
  };
  await page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), `${body} > p:first-child`);
  await page.waitForTimeout(250);
  const gapPts = await page.evaluate((sel) => {
    const b = document.querySelector(sel);
    const p1 = b.querySelector(":scope > p:first-child");
    const ul = b.querySelector(":scope > ul");
    const last = b.querySelector(":scope > p:last-child");
    const math = b.querySelector(":scope > .md-math");
    const p1r = p1.getBoundingClientRect();
    const ulr = ul.getBoundingClientRect();
    const ruleY = (math.getBoundingClientRect().bottom + last.getBoundingClientRect().top) / 2;
    const gapY = (p1r.bottom + ulr.top) / 2;
    const gapX = Math.round(b.getBoundingClientRect().left + 120);
    const gapHit = document.elementFromPoint(gapX, gapY);
    const ulGutterX = Math.round(ulr.left + 4);
    const ulGutterY = Math.round(ulr.top + ulr.height / 2);
    const ulHit = document.elementFromPoint(ulGutterX, ulGutterY);
    return {
      gapX, gapY, gapIsBody: gapHit === b,
      ulGutterX, ulGutterY, ulTag: ulHit ? ulHit.tagName : "",
      ruleY, ruleGap: !b.querySelector("hr") && document.elementFromPoint(gapX, ruleY) === b,
    };
  }, body);
  assert(gapPts.gapIsBody, `gap point must hit .agent-body directly to reproduce the container climb bug: ${JSON.stringify(gapPts)}`);
  const htmlMovedOnGap = await swipePoint(gapPts.gapX, gapPts.gapY);
  assert(!htmlMovedOnGap && (await quotes()).length === 0,
    `swiping blank gap on .agent-body must not transform <html> or quote whole page (htmlMoved=${htmlMovedOnGap}, quotes=${JSON.stringify(await quotes())})`);
  assert(gapPts.ruleGap, `the former rule must be a blank gap inside the bubble: ${JSON.stringify(gapPts)}`);
  const htmlMovedOnHr = await swipePoint(gapPts.gapX, gapPts.ruleY);
  assert(!htmlMovedOnHr && (await quotes()).length === 0,
    `swiping the former divider gap must quote nothing (quotes=${JSON.stringify(await quotes())})`);
  if (gapPts.ulTag === "UL") {
    const htmlMovedOnUl = await swipePoint(gapPts.ulGutterX, gapPts.ulGutterY);
    assert(!htmlMovedOnUl && (await quotes()).length === 0,
      `swiping <ul> gutter outside <li> must not quote entire list (quotes=${JSON.stringify(await quotes())})`);
  }

  assert(errors.length === 0, `no page errors: ${errors.join("; ")}`);
  await page.emulateMedia({ colorScheme: "dark" });
  await swipeLeft(`${body} li:first-child`, 100, null, "swipe-iphone-dark");
  await context.close();

  // Mac: a two-finger swipe on the trackpad.
  const mac = await browser.newPage({ viewport: { width: 980, height: 820 }, colorScheme: "light" });
  await mac.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await sendDock(mac);
  await mac.waitForTimeout(300);
  await mac.evaluate((text) => {
    window.SwarmChat.receive({ type: "patch", sessionId: "demo-chat-1", upsert: [{ id: "s-swipe", ord: 991, kind: "agent", text }] });
  }, SWIPE_TEXT);
  await mac.waitForTimeout(400);
  await mac.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), `${body} > p:last-child`);
  await mac.waitForTimeout(250);
  const mp = await mac.evaluate((sel) => {
    const el = document.querySelector(sel);
    const r = el.getBoundingClientRect();
    return { x: r.left + 40, y: r.top + r.height / 2 };
  }, `${body} > p:last-child`);
  const clearDraft = () => mac.evaluate(() => { window.__swarmSent = []; });
  await clearDraft();
  const macDraftNow = async () => draftOf(await quotesOf(mac)).trim();
  // A trackpad sends a wheel event every frame; Playwright's mouse.wheel takes ~180 ms a call here,
  // longer than the quiet spell that ends the gesture, so the frames are sent from the page.
  const wheel = (dx, n) => mac.evaluate(({ x, y, dx, n }) => new Promise((done) => {
    const target = document.elementFromPoint(x, y);
    let i = 0;
    const tick = () => {
      if (i++ >= n) { done(); return; }
      target.dispatchEvent(new WheelEvent("wheel", { deltaX: dx, deltaY: 0, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      setTimeout(tick, 16);
    };
    tick();
  }), { x: mp.x, y: mp.y, dx, n });
  await wheel(4, 4);
  await mac.waitForTimeout(400);
  const macShort = await macDraftNow();
  await wheel(10, 12);
  await mac.waitForTimeout(400);
  const macDraft = await macDraftNow();
  assert(macShort === "", `a small trackpad swipe quotes nothing (${macShort})`);
  assert(macDraft === "> Last paragraph.", `a trackpad swipe quotes the block (${JSON.stringify(macDraft)})`);
  assert((await quotesOf(mac)).every((q) => q.focus === true), "a trackpad swipe puts the caret in the composer");
  const macT = await mac.evaluate((sel) => document.querySelector(sel).style.transform, `${body} > p:last-child`);
  assert(macT === "", `the block springs back on the Mac (${macT})`);
  // The Mac app tells the page where the fingers are (`trackpad`), read from the real events'
  // phases. Fingers held still or slowing down keep the block where they put it; it springs back
  // only when they lift, and the momentum after that moves nothing and quotes nothing more.
  await clearDraft();
  await mac.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), `${body} > p:first-child`);
  await mac.waitForTimeout(250);
  const fp = await mac.evaluate((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { x: r.left + 40, y: r.top + r.height / 2 };
  }, `${body} > p:first-child`);
  const pad = (state) => mac.evaluate((s) => window.SwarmChat.trackpad(s), state);
  const frames = (deltas) => mac.evaluate(({ x, y, deltas }) => new Promise((done) => {
    const target = document.elementFromPoint(x, y);
    let i = 0;
    const tick = () => {
      if (i >= deltas.length) { done(); return; }
      target.dispatchEvent(new WheelEvent("wheel", { deltaX: deltas[i++], deltaY: 0, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      setTimeout(tick, 16);
    };
    tick();
  }), { x: fp.x, y: fp.y, deltas });
  const shiftOf = () => mac.evaluate((sel) => {
    const m = /translateX\((-?[\d.]+)px\)/.exec(document.querySelector(sel).style.transform);
    return m ? -parseFloat(m[1]) : 0;
  }, `${body} > p:first-child`);
  const draftNow = macDraftNow;
  const momentum = [];
  for (let d = 76; d >= 1; d *= 0.94) momentum.push(Math.round(d));
  await pad("down");
  await frames([10, 30, 60, 80, 80, 40, 20, 10, 5, 2, 1]); // a hard pull that slows to a stop
  await mac.waitForTimeout(500); // and held there
  const held = await shiftOf();
  await pad("lift");
  const lifted = await shiftOf();
  await frames(momentum);
  const after = await shiftOf();
  await mac.waitForTimeout(400);
  const flickDraft = await draftNow();
  console.log(`trackpad: held ${held.toFixed(1)}px, ${lifted}px on lift, ${after}px through ${momentum.length} momentum frames`);
  assert(held > 60 && held <= 60 + 24, `fingers held still keep the block past the threshold, at most 24px over (${held})`);
  assert(lifted === 0 && after === 0, `the block springs back on lift and momentum moves nothing (${lifted}, ${after})`);
  assert((flickDraft.match(/^> /gm) || []).length === 1, `quoted once (${JSON.stringify(flickDraft)})`);
  // Fingers that stop short of the threshold: lift, then momentum, quotes nothing.
  await clearDraft();
  await pad("rest");
  await pad("down");
  await frames([4, 10, 16, 18]);
  await pad("lift");
  await frames(momentum);
  await mac.waitForTimeout(400);
  const shortDraft = await draftNow();
  assert(shortDraft === "", `momentum after a short swipe quotes nothing (${JSON.stringify(shortDraft)})`);
  // Native trackpad forward navigation claims a horizontal gesture with `cancel`: even if the
  // block was already pulled past the quote threshold, it springs back and quotes nothing.
  await clearDraft();
  await pad("rest");
  await pad("down");
  await frames([10, 30, 60, 80]);
  const beforeCancel = await shiftOf();
  await pad("cancel");
  const afterCancel = await shiftOf();
  await mac.waitForTimeout(200);
  const cancelDraft = await draftNow();
  assert(beforeCancel > 60, `swipe reached past threshold before cancel (${beforeCancel})`);
  assert(afterCancel === 0, `trackpad('cancel') springs the block back immediately (${afterCancel})`);
  assert(cancelDraft === "", `trackpad('cancel') cancels without quoting (${JSON.stringify(cancelDraft)})`);
  await pad("rest");
  await mac.close();
  console.log("swipe quote test: PASSED");
}

async function runPressTest(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true, colorScheme: "light" });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(400);
  const cdp = await context.newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  const center = async (sel) => page.evaluate((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, sel);
  const scaleOf = (sel) => page.evaluate((sel) => parseFloat((document.querySelector(sel).style.scale || "1").split(" ")[0]), sel);
  // A glass button of the page (`.embed-expand-btn`, one of press.js's liquid controls), pinned where a
  // thumb reaches it. Its clicks are counted here.
  await page.evaluate(() => {
    const b = document.createElement("button");
    b.id = "press-probe";
    b.type = "button";
    b.className = "embed-expand-btn";
    b.textContent = "+";
    Object.assign(b.style, { position: "fixed", top: "auto", right: "24px", bottom: "260px", width: "44px", height: "44px", zIndex: "60", opacity: "1" });
    document.body.append(b);
    window.__glassClicks = 0;
    window.addEventListener("click", (e) => {
      if (!e.target.closest("#press-probe")) return;
      window.__glassClicks += 1;
      e.stopPropagation();
    }, true);
  });
  await page.waitForTimeout(100);
  const clicks = () => page.evaluate(() => window.__glassClicks);
  const BTN = "#press-probe";

  // Held: grows by about 10 pt and lights up.
  const plus = await center(BTN);
  await touch("touchStart", plus.x, plus.y);
  await page.waitForTimeout(350);
  const held = await scaleOf(BTN);
  const glow = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("#press-probe .press-glow")).opacity));
  assert(held > 1.15, `a held glass button grows: scale ${held}`);
  assert(glow > 0.8, `a held glass button lights up: ${glow}`);
  await touch("touchEnd");
  await page.waitForTimeout(900);
  assert(await scaleOf(BTN) === 1, "it springs back to its size");
  assert(await clicks() === 1, "a tap on it still clicks");

  // On a busy main thread (100 ms frames, as while a long reply streams on the Mac) it springs back
  // in the same time, not in slow motion: the springs run on the clock.
  await touch("touchStart", plus.x, plus.y);
  await page.waitForTimeout(350);
  await page.evaluate(() => {
    window.__jankUntil = performance.now() + 1500;
    const jank = () => {
      const t = performance.now();
      while (performance.now() - t < 100) { /* a busy frame */ }
      if (performance.now() < window.__jankUntil) requestAnimationFrame(jank);
    };
    requestAnimationFrame(jank);
  });
  await touch("touchEnd");
  await page.waitForTimeout(1100);
  const busyScale = await scaleOf(BTN);
  await page.waitForTimeout(500);
  assert(busyScale === 1, `with 100 ms frames it is back to its size within a second: scale ${busyScale}`);

  // Dragged far away: cancels, no click.
  const before = await clicks();
  await touch("touchStart", plus.x, plus.y);
  await page.waitForTimeout(150);
  for (let i = 1; i <= 6; i++) { await touch("touchMove", plus.x + i * 40, plus.y - i * 20); await page.waitForTimeout(16); }
  await touch("touchEnd");
  await page.waitForTimeout(300);
  assert((await clicks()) === before, "releasing far from the button does not click it");

  // Mouse/trackpad press on a liquid button: grows and lights up without calling setPointerCapture,
  // clicks when released within CANCEL_MARGIN after a small drag, and cancels when dragged far away.
  await page.evaluate(() => {
    window.__pressCaptures = 0;
    window.__origSetPC = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (...args) {
      window.__pressCaptures += 1;
      return window.__origSetPC.apply(this, args);
    };
  });
  try {
    await page.mouse.move(plus.x, plus.y);
    await page.mouse.down();
    await page.waitForTimeout(300);
    const mHeld = await scaleOf(BTN);
    assert(mHeld > 1.15, `a mouse-held glass button grows: scale ${mHeld}`);
    assert((await page.evaluate(() => window.__pressCaptures)) === 0, "liquid button mouse press must not call setPointerCapture");
    // Drag slightly (within CANCEL_MARGIN = 70) and release: still clicks.
    const n0 = await clicks();
    await page.mouse.move(plus.x + 28, plus.y - 12, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    assert(await clicks() === n0 + 1, "releasing a mouse press within CANCEL_MARGIN still clicks");
    await page.waitForTimeout(600);
    // Drag far away (> 70px) and release: cancels.
    await page.mouse.move(plus.x, plus.y);
    await page.mouse.down();
    await page.waitForTimeout(120);
    await page.mouse.move(plus.x + 150, plus.y - 120, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    assert(await clicks() === n0 + 1, "dragging a mouse press far from the button cancels the click");
  } finally {
    await page.evaluate(() => {
      if (window.__origSetPC) Element.prototype.setPointerCapture = window.__origSetPC;
    });
  }

  // A row: lit after the delay while held, faded after release.
  await page.evaluate(() => { window.dispatchEvent(new Event("touchstart")); window.scrollTo(0, document.documentElement.scrollHeight); });
  await page.waitForTimeout(30);
  await page.evaluate(() => window.dispatchEvent(new Event("touchend")));
  await page.waitForTimeout(300);
  await page.evaluate(() => window.SwarmChat.receive({
    type: "patch", sessionId: "demo-chat-1", working: true, state: "working", upsert: [
      { id: "press-user", ord: 1000, kind: "user", text: "Check" },
      { id: "press-step", ord: 1001, kind: "tool", tool: { name: "read_file", status: "running", act: ["Read", "Read"], detail: "app.js" } },
    ],
  }));
  await page.waitForTimeout(150);
  await sendCommand(page, "toggleProgress");
  await page.waitForTimeout(250);
  const rowSel = ".live-card[data-open-reasoning]:not([data-open-reasoning=''])";
  const row = await page.evaluate((sel) => {
    const el = [...document.querySelectorAll(sel)].find((e) => {
      const r = e.getBoundingClientRect();
      return r.top > 80 && r.bottom < innerHeight - window.SwarmChat.getState().dock.covers && r.height > 10;
    });
    if (!el) return null;
    el.setAttribute("data-press-test", "");
    const r = el.getBoundingClientRect();
    return { x: r.left + 12, y: r.top + r.height / 2 };
  }, rowSel);
  if (row) {
    await touch("touchStart", row.x, row.y);
    await page.waitForTimeout(30);
    const early = await page.evaluate(() => document.querySelector("[data-press-test]").getAttribute("data-pressing"));
    await page.waitForTimeout(150);
    const late = await page.evaluate(() => document.querySelector("[data-press-test]").getAttribute("data-pressing"));
    await touch("touchEnd");
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => document.querySelector("[data-press-test]").getAttribute("data-pressing"));
    assert(early === null && late === "row" && after === null, `a row lights after the scroll delay and clears: ${early} ${late} ${after}`);
  } else {
    throw new Error("No interactive steps card above the composer");
  }
  await sendCommand(page, "toggleProgress");
  // WebKit's text interaction can swallow the end of a touch (no pointerup or pointercancel): a
  // control must not stay lit. A touch elsewhere lets go at once.
  await page.waitForTimeout(900);
  await page.waitForTimeout(400);
  const lostDown = (x, y, id) => page.evaluate(({ x, y, id }) => {
    const el = document.elementFromPoint(x, y);
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: id, pointerType: "touch", clientX: x, clientY: y, isPrimary: true }));
  }, { x, y, id });
  const glowOf = () => page.evaluate(() => {
    const g = document.querySelector("#press-probe > .press-glow");
    return g ? parseFloat(getComputedStyle(g).opacity) : 0;
  });
  const btn = await center(BTN);
  await lostDown(btn.x, btn.y, 901);
  await page.waitForTimeout(250);
  assert((await glowOf()) > 0.8, "a lost-touch press on a glass button lights it first");
  await lostDown(20, 300, 902);
  await page.evaluate(() => document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 902, pointerType: "touch" })));
  await page.waitForTimeout(900);
  assert((await glowOf()) < 0.02 && (await scaleOf(BTN)) === 1, "a touch elsewhere releases a press whose end was lost");

  await context.close();
  console.log("press test: PASSED");
}

// User message bubble palette (Option A Soft Mist Blue, the user 2026-12-06; DESIGN.md):
// guards against regressing to raw system --accent (#007aff/#0a84ff) + white text, and verifies
// WCAG AA (>= 4.5:1) contrast for body, Markdown links, quotes, and brief .member-ref capsules
// across Light, Dark iOS OLED, and Dark Mac Catalyst canvases.
async function runUserBubbleTest(browser, baseUrl, outDir) {
  // Observe the patch on the page's own frames. A round trip to the test driver can
  // miss the entire user-in class, or time out while the bubble is already visible.
  const patchAndWatch = ({ upsert, entrance, timeout, name }) => new Promise((resolve, reject) => {
    const id = upsert.at(-1).id;
    const block = () => document.querySelector(`[data-block-id="${id}"]`);
    const start = performance.now();
    let frame;
    function fail() {
      cancelAnimationFrame(frame);
      const el = block();
      const status = el ? `class=${el.className} height=${el.getBoundingClientRect().height} visibility=${getComputedStyle(el).visibility}` : "not attached";
      reject(new Error(`${name}: ${id} did not ${entrance ? "start user-in" : "become visible"} within ${timeout}ms (${status})`));
    }
    const timer = setTimeout(fail, timeout);
    function check() {
      const el = block();
      const rect = !entrance && el?.getBoundingClientRect();
      const ready = entrance
        ? el?.classList.contains("user-in") && el.querySelector(".user-bubble")?.getAnimations()
          .some((a) => a.animationName === "user-bubble-in")
        : rect?.width > 0 && rect.height > 0 && getComputedStyle(el).visibility === "visible";
      if (performance.now() - start > timeout) { clearTimeout(timer); return fail(); }
      if (ready) { clearTimeout(timer); return resolve(); }
      frame = requestAnimationFrame(check);
    }
    window.SwarmChat.receive({ type: "patch", sessionId: "bubble-test", upsert });
    frame = requestAnimationFrame(check);
  });

  const parseRgba = (str) => {
    const m = String(str || "").match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/);
    if (!m) throw new Error(`unparseable color: ${str}`);
    return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  };
  const blend = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  const relLum = ({ r, g, b }) => {
    const ch = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const contrast = (c1, c2) => {
    const l1 = Math.max(relLum(c1), relLum(c2));
    const l2 = Math.min(relLum(c1), relLum(c2));
    return (l1 + 0.05) / (l2 + 0.05);
  };

  const cases = [
    {
      name: "ios-light", platform: "ios", scheme: "light", viewport: { width: 393, height: 852 },
      wantBg: "rgb(229, 239, 251)", wantInk: "rgb(17, 24, 39)", wantLink: "rgb(23, 89, 184)",
    },
    {
      name: "ios-dark", platform: "ios", scheme: "dark", viewport: { width: 393, height: 852 },
      wantBg: "rgb(24, 45, 71)", wantInk: "rgb(242, 246, 252)", wantLink: "rgb(122, 184, 255)",
    },
    {
      name: "mac-dark", platform: "mac", scheme: "dark", viewport: { width: 820, height: 700 },
      wantBg: "rgb(31, 54, 84)", wantInk: "rgb(242, 246, 252)", wantLink: "rgb(132, 191, 255)",
    },
  ];

  const lead = { name: "agentix-lead", label: "总控", conversation: "conv-lead", shape: "hexagone", color: "#ff9500" };
  const release = { name: "release", label: "发版助手", conversation: "conv-rel", shape: "nuage", color: "#30b0c7" };

  for (const c of cases) {
    const page = await webkitPage(browser, { viewport: c.viewport, colorScheme: c.scheme, deviceScaleFactor: 2 });
    await page.addInitScript((looks) => {
      window.webkit = { messageHandlers: { swarm: { postMessage() {} } } };
      window.SwarmDemoComplete = (p) => {
        if (!p.startsWith("/v1/agent-labels")) return null;
        return {
          labels: Object.fromEntries(looks.map((x) => [x.name, x.label])),
          looks: Object.fromEntries(looks.flatMap((x) => [[x.name, x], [x.conversation, x]])),
        };
      };
    }, [lead, release]);
    await page.goto(`${baseUrl}/index.html?demo=none&platform=${c.platform}`, { waitUntil: "networkidle" });
    await page.evaluate(({ lead, release, platform }) => {
      window.SwarmChat.receive({ type: "init", platform });
      window.SwarmChat.receive({
        type: "setMembers",
        members: [lead, release],
      });
      window.SwarmChat.receive({
        type: "setSession",
        sessionId: "bubble-test",
        state: "idle",
        items: [
          {
            id: "u1", ord: 1, kind: "user", ts: 1796530320,
            text: "[阅读原文](https://hn-rss.example.test/read/50757517)\n> 大面积高饱和色块会削弱长对话阅读专注度\n\n帮我解读这篇文章，顺便核对 `--user-bg` 在浅色和深色下的表现，让 @agentix-lead 记录。",
          },
          {
            id: "a1", ord: 2, kind: "agent", ts: 1796530380,
            text: "这篇是 Noema 上的 [《Intellectual Debt》](https://noemamag.com)，讨论 **AI 生成内容背后的理解成本**。我们把 `--user-bg` 与 `--accent` 解耦，保持界面克制耐看。\n\n1. **行距收紧**：正文采用均衡紧凑节奏，减少中文长段多余白缝。\n2. **列表区分**：多行条目保留清晰项距与统一度量。",
          },
          {
            id: "u2", ord: 3, kind: "inbox", cite: "合入后发版", sender: "agentix-lead", ts: 1796531000,
            text: "简报：合入后通知 @release 发版，确认胶囊在柔雾蓝气泡里清晰可读。",
          },
          {
            id: "u3", ord: 4, kind: "user", ts: 1796531600,
            text: "连续气泡第一条（不应显示小揪揪）",
          },
          {
            id: "u4", ord: 5, kind: "user", ts: 1796531610,
            text: "连续气泡最后一条（应显示底部轻勾小揪揪，且右侧零溢出）",
          },
          {
            id: "u5", ord: 6, kind: "user", ts: 1796532700,
            text: Array.from({ length: 24 }, (_, idx) => `长消息折叠测试第 ${idx + 1} 行：验证折叠态自动隐藏小揪揪，展开后恢复显示。`).join("\n"),
          },
        ],
      });
    }, { lead, release, platform: c.platform });
    await page.waitForTimeout(180);

    const m = await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".block-user")];
      const u1 = blocks[0]?.querySelector(".user-text");
      const u2 = blocks[1]?.querySelector(".user-text");
      const u3 = blocks[2];
      const u4 = blocks[3];
      const u5 = blocks[4];
      const cs = (el) => el ? getComputedStyle(el) : null;
      const b1 = cs(u1);
      const agent = cs(document.querySelector(".agent-body"));
      const agentP = cs(document.querySelector(".agent-body p"));
      const agentStrong = cs(document.querySelector(".agent-body p strong"));
      const agentLi = cs(document.querySelector(".agent-body li"));
      const link = cs(u1?.querySelector(".md-src-link"));
      const quote = cs(u1?.querySelector(".md-src-quote"));
      const code = cs(u1?.querySelector(".md-src-code"));
      const mention = cs(u1?.querySelector(".mention-chip"));
      const span = cs(u2?.querySelector(".member-ref"));
      const timeSep = cs(document.querySelector(".time-sep"));
      const t3 = u3?.querySelector(".user-tail");
      const t4 = u4?.querySelector(".user-tail");
      const t5 = u5?.querySelector(".user-tail");
      const r3 = u3?.querySelector(".user-text")?.getBoundingClientRect();
      const r4 = u4?.querySelector(".user-text")?.getBoundingClientRect();
      const rt4 = t4?.getBoundingClientRect();
      const agentBubble = document.querySelector(".transcript-blocks .agent-bubble");
      const agentTailDisplay = agentBubble ? getComputedStyle(agentBubble, "::after").display : "";
      return {
        bg: b1?.backgroundColor,
        ink: b1?.color,
        link: link?.color,
        quote: quote?.color,
        codeBg: code?.backgroundColor,
        mention: mention?.color,
        spanBg: span?.backgroundColor,
        spanInk: span?.color,
        userLine: parseFloat(b1?.lineHeight || "0"),
        agentLine: parseFloat(agent?.lineHeight || "0"),
        agentPMarginBottom: parseFloat(agentP?.marginBottom || "0"),
        agentStrongWeight: parseInt(agentStrong?.fontWeight || "0", 10),
        agentLiMarginTop: parseFloat(agentLi?.marginTop || "0"),
        userWrap: b1?.textWrapMode || b1?.textWrap || "",
        agentWrap: agentP?.textWrapMode || agentP?.textWrap || "",
        userWrapStyle: b1?.textWrapStyle || "",
        agentWrapStyle: agentP?.textWrapStyle || "",
        timeSepSize: parseFloat(timeSep?.fontSize || "0"),
        userTimeCount: document.querySelectorAll(".user-time").length,
        bodyFontSize: parseFloat(b1?.fontSize || "0"),
        t3Opacity: parseFloat(cs(t3)?.opacity ?? "-1"),
        t4Opacity: parseFloat(cs(t4)?.opacity ?? "-1"),
        t4Overhang: (rt4 && r4) ? (rt4.right - r4.right) : 999,
        burstGap: (r3 && r4) ? (r4.top - r3.bottom) : 999,
        u5Clamped: Boolean(u5?.classList.contains("clamp")),
        t5Display: cs(t5)?.display,
        agentTailDisplay,
      };
    });

    assert(m.bg === c.wantBg, `${c.name}: user bubble bg got ${m.bg}, want ${c.wantBg}`);
    assert(m.ink === c.wantInk, `${c.name}: user bubble ink got ${m.ink}, want ${c.wantInk}`);
    assert(m.link === c.wantLink, `${c.name}: user bubble link got ${m.link}, want ${c.wantLink}`);
    assert(m.mention === c.wantLink, `${c.name}: user bubble mention got ${m.mention}, want ${c.wantLink}`);
    const wantUserRatio = c.platform === "mac" ? 1.48 : 1.40;
    const gotUserRatio = m.userLine / m.bodyFontSize;
    assert(Math.abs(gotUserRatio - wantUserRatio) <= 0.03, `${c.name}: user line-height ratio got ${gotUserRatio.toFixed(3)}, want ~${wantUserRatio}`);
    const wantProseRatio = c.platform === "mac" ? 1.54 : 1.40;
    const gotProseRatio = m.agentLine / m.bodyFontSize;
    assert(Math.abs(gotProseRatio - wantProseRatio) <= 0.03, `${c.name}: prose line-height ratio got ${gotProseRatio.toFixed(3)}, want ~${wantProseRatio}`);
    const wantPMb = m.bodyFontSize * 0.45;
    assert(Math.abs(m.agentPMarginBottom - wantPMb) <= 0.8, `${c.name}: .md p margin-bottom got ${m.agentPMarginBottom.toFixed(2)}px, want ~${wantPMb.toFixed(2)}px`);
    assert(m.agentStrongWeight >= 600, `${c.name}: .md strong weight got ${m.agentStrongWeight}, want >= 600`);
    const wantLiMy = c.platform === "mac" ? 5 : 6;
    assert(Math.abs(m.agentLiMarginTop - wantLiMy) <= 0.5, `${c.name}: .md li margin-top got ${m.agentLiMarginTop}px, want ${wantLiMy}px`);
    assert(m.userWrapStyle !== "pretty" && m.userWrapStyle !== "balance" && !/pretty|balance/.test(m.userWrap),
      `${c.name}: user bubble must not use text-wrap pretty/balance (got ${m.userWrap} / ${m.userWrapStyle})`);
    assert(m.agentWrapStyle !== "pretty" && m.agentWrapStyle !== "balance" && !/pretty|balance/.test(m.agentWrap),
      `${c.name}: agent paragraphs must not use text-wrap pretty/balance (got ${m.agentWrap} / ${m.agentWrapStyle})`);
    assert(m.userTimeCount === 0, `${c.name}: scattered .user-time retired in favor of centered .time-sep (got ${m.userTimeCount})`);
    assert(m.timeSepSize > 0 && m.timeSepSize <= m.bodyFontSize - 3, `${c.name}: .time-sep should be quiet sub-size (got ${m.timeSepSize} vs body ${m.bodyFontSize})`);
    if (c.platform === "mac") {
      assert(m.t5Display === "none", `${c.name}: macOS desktop bubbles omit iOS message tail (display=${m.t5Display})`);
      assert(m.agentTailDisplay === "none", `${c.name}: macOS agent bubbles omit iOS message tail (display=${m.agentTailDisplay})`);
    } else {
      assert(m.t3Opacity === 0, `${c.name}: non-final burst bubble tail should hide (opacity=${m.t3Opacity})`);
      assert(m.t4Opacity === 1, `${c.name}: final burst bubble tail should show (opacity=${m.t4Opacity})`);
      assert(m.t4Overhang <= 0.6, `${c.name}: iOS 26 bottom tail must not overhang right edge (overhang=${m.t4Overhang.toFixed(2)}px)`);
      assert(m.u5Clamped && m.t5Display !== "none", `${c.name}: standalone clamped bubble keeps tail when Show More is inside bubble (clamped=${m.u5Clamped}, display=${m.t5Display})`);
      assert(m.agentTailDisplay !== "none", `${c.name}: iOS agent bubble keeps tail (display=${m.agentTailDisplay})`);
    }
    assert(m.u5Clamped, `${c.name}: standalone long bubble should clamp`);
    assert(m.burstGap >= 2 && m.burstGap <= 6.5, `${c.name}: consecutive burst gap should be tight (~4px, got ${m.burstGap.toFixed(1)}px)`);

    //: Show More sits inside .user-card, meets WCAG AA on --user-bg, and does not break
    // the tight 4px burst gap when another user message follows right after it.
    const u5More = await page.evaluate(() => {
      const b5 = document.querySelectorAll(".block-user")[4];
      const card = b5?.querySelector(".user-card");
      const more = b5?.querySelector(".user-more");
      const cr = card?.getBoundingClientRect();
      const mr = more?.getBoundingClientRect();
      return {
        insideCard: Boolean(card && more && card.contains(more) && mr.top >= cr.top - 1 && mr.bottom <= cr.bottom + 1),
        moreColor: more ? getComputedStyle(more).color : "",
        moreSelect: more ? getComputedStyle(more).userSelect : "",
      };
    });
    assert(u5More.insideCard, `${c.name}: Show More must live inside .user-card`);
    assert(u5More.moreSelect === "none", `${c.name}: Show More must have user-select: none`);
    const moreCR = contrast(parseRgba(u5More.moreColor), parseRgba(m.bg));
    assert(moreCR >= 4.5, `${c.name}: in-bubble Show More contrast ${moreCR.toFixed(2)} < 4.5`);

    // Expanding Show More -> live patch while open -> Show Less must survive React reconciliation
    // and still collapse cleanly before the burst spacing check.
    await page.locator('[data-block-id="u5"] .user-more').click();
    await page.waitForTimeout(80);
    const u5Open = await page.evaluate(() => document.querySelector('[data-block-id="u5"] .block-user')?.classList.contains("open"));
    assert(u5Open, `${c.name}: clicking Show More should expand bubble`);

    // Live patch entrance while u5 is expanded: brand-new consecutive user message right after clamped u5
    // triggers renderChat() (re-rendering u5 because openFolds changed its signature). u5 must keep .clamp
    // and visible Show Less, u6 gets .user-in and cleans it up, and u5's tail fades out.
    await page.evaluate(patchAndWatch, {
      name: c.name, entrance: true, timeout: 1000,
      upsert: [{ id: "u6", ord: 7, kind: "user", ts: 1796532260, text: "然后这个 summary 可以用中文，这样我看的就比较轻松。" }],
    });
    // The class goes when the 300 ms entrance ends (animationend, or app.js's 360 ms fallback timer)
    // and u5's tail fades out on --t-quick: wait for both instead of a fixed sleep that a busy Mac can
    // outrun.
    await page.waitForFunction((isMac) => {
      const s6 = document.querySelector('[data-block-id="u6"]');
      const t5 = document.querySelector('[data-block-id="u5"] .user-tail');
      return s6 && !s6.classList.contains("user-in") && t5 && (isMac ? getComputedStyle(t5).display === "none" : parseFloat(getComputedStyle(t5).opacity) === 0);
    }, c.platform === "mac", { timeout: 2000 });
    const u5AfterPatch = await page.evaluate(() => {
      const b5 = document.querySelector('[data-block-id="u5"] .block-user');
      const more = b5?.querySelector(".user-more");
      return {
        clamped: Boolean(b5?.classList.contains("clamp")),
        open: Boolean(b5?.classList.contains("open")),
        moreVisible: Boolean(more && getComputedStyle(more).display !== "none" && more.getBoundingClientRect().height > 0),
      };
    });
    assert(u5AfterPatch.clamped && u5AfterPatch.open && u5AfterPatch.moreVisible,
      `${c.name}: expanded clamped bubble must keep .clamp.open and visible Show Less across live patch (got ${JSON.stringify(u5AfterPatch)})`);
    await page.locator('[data-block-id="u5"] .user-more').click();
    await page.waitForTimeout(80);
    const u5Collapsed = await page.evaluate(() => {
      const b5 = document.querySelector('[data-block-id="u5"] .block-user');
      return Boolean(b5?.classList.contains("clamp") && !b5?.classList.contains("open"));
    });
    assert(u5Collapsed, `${c.name}: clicking Show Less after live patch should collapse bubble cleanly`);
    const burstCheck = await page.evaluate(() => {
      const s6 = document.querySelector('[data-block-id="u6"]');
      const c5 = document.querySelector('[data-block-id="u5"] .user-card')?.getBoundingClientRect();
      const c6 = s6?.querySelector(".user-card")?.getBoundingClientRect();
      const t5 = document.querySelector('[data-block-id="u5"] .user-tail');
      return {
        cleanedUp: !s6?.classList.contains("user-in"),
        gap: (c5 && c6) ? (c6.top - c5.bottom) : 999,
        t5Opacity: parseFloat(getComputedStyle(t5).opacity),
      };
    });
    assert(burstCheck.cleanedUp === true, `${c.name}: .user-in must clean up after animation completes`);
    assert(burstCheck.gap >= 2 && burstCheck.gap <= 6.5, `${c.name}: clamped bubble + next burst bubble gap must stay ~4px (got ${burstCheck.gap.toFixed(1)}px)`);
    if (c.platform !== "mac") {
      assert(burstCheck.t5Opacity === 0, `${c.name}: clamped bubble followed by burst should hide tail (opacity=${burstCheck.t5Opacity})`);
    }

    //: long "> " quote followed by blank line (\n\n) + reply folds cleanly to 3 crisp
    // lines with no dead blank space underneath, keeping exact textContent and bubble tail intact;
    // standalone 16-line bubble clamps at 32% with in-bubble Show More and keeps its tail.
    const longQuoteText =
      "先核查各版本表现，回答核心问题：\n" +
      "> 「我们的 `d1` 效果比较好，但它的轨迹应该并不算很多（相比 11 月底那些合成出更多轨迹的版本）。" +
      "目前产出 279 SFT / 193 完整通关 / 102 RL 精选（中位 68.3）。下午排查时还抓出重考脚本的一个超时 bug，" +
      "改宽到 4 小时重启后，刚已经按 76.6 分捞回新一批旧题，剩下 45 道高优先待回收题正在陆续出货。」\n\n" +
      "这直接决定接下来「1万条多样环境轨迹」的 SFT 续训方向。";
    const midLongText = Array.from({ length: 16 }, (_, idx) => `中等长度气泡折叠验证第 ${idx + 1} 行：应按 32% 视口高度收起。`).join("\n");
    await page.evaluate(patchAndWatch, {
      name: c.name, entrance: false, timeout: 1500,
      upsert: [
        { id: "u7", ord: 8, kind: "user", ts: 1796533800, text: longQuoteText },
        { id: "u8", ord: 9, kind: "user", ts: 1796535000, text: midLongText },
      ],
    });
    // Measure once both entrances (300 ms, 360 ms cleanup fallback) and their height growth are over.
    await page.waitForFunction(() => ["u7", "u8"].every((id) => {
      const el = document.querySelector(`[data-block-id="${id}"]`);
      return el && !el.classList.contains("user-in") && !el.getAnimations({ subtree: true }).some((a) => a.playState === "running");
    }), null, { timeout: 2000 });

    const qm = await page.evaluate(() => {
      const b7 = document.querySelector('[data-block-id="u7"] .block-user');
      const u7Text = b7?.querySelector(".user-text");
      const fold = b7?.querySelector(".user-quote-fold");
      const qBody = fold?.querySelector(".user-quote-body");
      const qToggle = fold?.querySelector(".user-quote-toggle");
      const qGap = b7?.querySelector(".user-quote-gap");
      const tail7 = b7?.querySelector(".user-tail");
      const b8 = document.querySelector('[data-block-id="u8"] .block-user');
      const u8Text = b8?.querySelector(".user-text");
      const tail8 = b8?.querySelector(".user-tail");
      const cs = (el) => el ? getComputedStyle(el) : null;
      // Measure actual gap between quote toggle bottom and the reply line right below it
      let replyGap = 0;
      if (qToggle && qGap && qGap.nextSibling) {
        const rng = document.createRange();
        rng.selectNodeContents(qGap.nextSibling);
        const rr = rng.getBoundingClientRect();
        const tr = qToggle.getBoundingClientRect();
        replyGap = rr.top - tr.bottom;
      }
      return {
        u7Clamped: Boolean(b7?.classList.contains("clamp")),
        quoteClamped: Boolean(fold?.classList.contains("clamp")),
        quoteOpen: Boolean(fold?.classList.contains("open")),
        lineH: parseFloat(cs(u7Text)?.lineHeight || "0"),
        quoteH: qBody ? qBody.getBoundingClientRect().height : 0,
        gapHidden: qGap ? cs(qGap).display === "none" : false,
        replyGap,
        u7TextContent: u7Text?.textContent || "",
        tail7Display: cs(tail7)?.display,
        tail7Opacity: parseFloat(cs(tail7)?.opacity ?? "-1"),
        u8Clamped: Boolean(b8?.classList.contains("clamp")),
        u8Height: u8Text ? u8Text.getBoundingClientRect().height : 0,
        tail8Display: cs(tail8)?.display,
        tail8Opacity: parseFloat(cs(tail8)?.opacity ?? "-1"),
      };
    });
    assert(qm.quoteClamped && !qm.quoteOpen, `${c.name}: long quote should fold independently (clamped=${qm.quoteClamped}, open=${qm.quoteOpen})`);
    assert(qm.quoteH > 0 && qm.quoteH <= qm.lineH * 3.25, `${c.name}: folded quote height ${qm.quoteH.toFixed(1)} > 3 lines (${(qm.lineH * 3).toFixed(1)})`);
    assert(qm.gapHidden && qm.replyGap <= 12, `${c.name}: folded quote must not leave blank void above reply (gapHidden=${qm.gapHidden}, replyGap=${qm.replyGap.toFixed(1)}px)`);
    assert(!qm.u7Clamped, `${c.name}: bubble with folded quote + short reply should NOT clamp whole bubble`);
    if (c.platform === "mac") {
      assert(qm.tail7Display === "none", `${c.name}: macOS desktop bubble omits tail`);
    } else {
      assert(qm.tail7Display !== "none" && qm.tail7Opacity === 1, `${c.name}: bubble with only quote folded keeps tail`);
    }
    assert(qm.u7TextContent === longQuoteText, `${c.name}: folded quote must preserve exact textContent`);
    assert(qm.u8Clamped, `${c.name}: 16-line bubble should clamp under new 32% threshold`);
    const maxAllowedH = Math.round(c.viewport.height * 0.32) + 2;
    assert(qm.u8Height <= maxAllowedH, `${c.name}: clamped bubble height ${qm.u8Height.toFixed(1)} > 32% cap ${maxAllowedH}`);
    if (c.platform === "mac") {
      assert(qm.tail8Display === "none", `${c.name}: macOS clamped desktop bubble omits tail`);
    } else {
      assert(qm.tail8Display !== "none" && qm.tail8Opacity === 1, `${c.name}: standalone 32%-clamped bubble keeps tail with in-bubble Show More`);
    }

    // Leading "> " reply quote detaches into a quiet gray pill above .user-card.
    await page.evaluate(patchAndWatch, {
      name: c.name, entrance: false, timeout: 1500,
      upsert: [{ id: "u9", ord: 10, kind: "user", ts: 1796533400, text: "> 引用回复拆成独立灰胶囊\n\n不要暖白，保持苹果原生配色。" }],
    });
    const detachedQ = await page.evaluate(() => {
      const b9 = document.querySelector('[data-block-id="u9"] .block-user');
      const pill = b9?.querySelector(".user-quote-pill");
      const card = b9?.querySelector(".user-card");
      const text = b9?.querySelector(".user-text");
      const pr = pill?.getBoundingClientRect();
      const cr = card?.getBoundingClientRect();
      return {
        ink: getComputedStyle(pill.querySelector(".user-quote-body")).color,
        bg: getComputedStyle(pill).backgroundColor,
        above: Boolean(pr && cr && pr.bottom <= cr.top + 1),
        quote: pill?.querySelector(".user-quote-body")?.textContent?.trim() || "",
        body: text?.textContent?.trim() || "",
      };
    });
    assert(detachedQ.above && detachedQ.quote === "引用回复拆成独立灰胶囊" && detachedQ.body === "不要暖白，保持苹果原生配色。",
      `${c.name}: leading quote must render as detached pill above .user-card (${JSON.stringify(detachedQ)})`);

    if (c.name === "mac-dark") {
      const pillBg = parseRgba(detachedQ.bg);
      const pillCR = contrast(blend(parseRgba(detachedQ.ink), pillBg), pillBg);
      assert(pillCR >= 7, `${c.name}: small detached quote contrast ${pillCR.toFixed(2)} < 7`);
    }

    // Tap collapsed quote -> expands without abruptly clamping parent bubble; tap Hide Quote -> collapses back
    await page.locator('[data-block-id="u7"] .user-quote-fold').click();
    await page.waitForTimeout(80);
    const qAfterOpen = await page.evaluate(() => {
      const b7 = document.querySelector('[data-block-id="u7"] .block-user');
      const fold = b7?.querySelector(".user-quote-fold");
      return {
        open: Boolean(fold?.classList.contains("open")),
        parentClamped: Boolean(b7?.classList.contains("clamp")),
        quoteH: fold?.querySelector(".user-quote-body")?.getBoundingClientRect().height || 0,
      };
    });
    assert(qAfterOpen.open && qAfterOpen.quoteH > qm.quoteH + qm.lineH * 0.9, `${c.name}: tapping quote should expand it (${qm.quoteH.toFixed(1)} -> ${qAfterOpen.quoteH.toFixed(1)})`);
    assert(!qAfterOpen.parentClamped, `${c.name}: opening a quote inside an unclamped bubble must not clamp its reply`);

    await page.locator('[data-block-id="u7"] .user-quote-toggle').click();
    await page.waitForTimeout(80);
    const qAfterClose = await page.evaluate(() => !document.querySelector('[data-block-id="u7"] .user-quote-fold')?.classList.contains("open"));
    assert(qAfterClose, `${c.name}: tapping Hide Quote should collapse quote back`);

    const bg = parseRgba(m.bg);
    const bodyCR = contrast(parseRgba(m.ink), bg);
    const linkCR = contrast(parseRgba(m.link), bg);
    const quoteCR = contrast(blend(parseRgba(m.quote), bg), bg);
    const spanBg = blend(parseRgba(m.spanBg), bg);
    const spanCR = contrast(parseRgba(m.spanInk), spanBg);

    assert(bodyCR >= 4.5, `${c.name}: body contrast ${bodyCR.toFixed(2)} < 4.5`);
    assert(linkCR >= 4.5, `${c.name}: link contrast ${linkCR.toFixed(2)} < 4.5`);
    assert(quoteCR >= 4.5, `${c.name}: quote contrast ${quoteCR.toFixed(2)} < 4.5`);
    assert(spanCR >= 4.5, `${c.name}: brief .member-ref contrast ${spanCR.toFixed(2)} < 4.5`);
    assert(parseRgba(m.spanBg).a === 0, `${c.name}: a brief's agent name has no fill`);

    // Cited inbox messages render as soft mist-blue user bubbles (with the user's words on top and
    // forwarding agent context below in .user-relay-note), while un-cited internal inbox posts stay
    // on the collapsed .turn-source path (never a blue bubble).
    await page.evaluate(() => {
      window.SwarmChat.receive({
        type: "patch",
        sessionId: "bubble-test",
        upsert: [
          {
            id: "c1", ord: 20, kind: "inbox", sender: "agentix-lead", ts: 1796534000,
            cite: "引用我发的话，就让他自己往里面填内容就好了。",
            text: "按这个方向实现，做完通知 @release。",
          },
          {
            id: "c2", ord: 21, kind: "agent", ts: 1796534060,
            text: "明白，直接按引用原话实现并给出可见回复。",
          },
          {
            id: "c3", ord: 22, kind: "inbox", sender: "agentix-lead", ts: 1796534120,
            cite: "纯转发不带补充说明",
            text: "",
          },
          {
            id: "c4", ord: 23, kind: "inbox", sender: "agentix-lead", ts: 1796534180,
            text: "纯内部同步，无 cite，不应渲染为用户泡泡。",
          },
          {
            id: "c5", ord: 24, kind: "agent", ts: 1796534240,
            text: "内部收到。",
          },
        ],
      });
    });
    // Patches render on the next animation frame, which can take longer than
    // 120 ms. Wait for the last reply in this batch, independent of the chips under test.
    await page.waitForSelector('[data-block-id="c5"]', { state: "attached", timeout: 2000 });
    const citeCheck = await page.evaluate(() => {
      const c1 = document.querySelector('[data-block-id="c1"] .block-user');
      const c3 = document.querySelector('[data-block-id="c3"] .block-user');
      const c4User = document.querySelector('[data-block-id="c4"] .block-user');
      const c4Source = document.querySelector('[data-block-id="c4"] .turn-source');
      const citedEl = c1?.querySelector(".user-cited");
      const noteEl = c1?.querySelector(".user-relay-note");
      const fromEl = c1?.querySelector(".user-from .member-ref");
      const noteSpan = noteEl?.querySelector(".member-ref");
      return {
        c1IsBubble: Boolean(c1),
        c1HasFromChip: Boolean(fromEl),
        c1CitedText: citedEl?.textContent || "",
        c1NoteText: noteEl?.textContent || "",
        c1CitedAboveNote: Boolean(citedEl && noteEl && citedEl.getBoundingClientRect().bottom <= noteEl.getBoundingClientRect().top + 1),
        c1NoteColor: noteEl ? getComputedStyle(noteEl).color : "",
        c1NoteHasSpan: Boolean(noteSpan),
        c3IsBubble: Boolean(c3),
        c3HasNoNote: Boolean(c3 && !c3.querySelector(".user-relay-note")),
        c4IsNotBubble: !c4User,
        c4IsSource: Boolean(c4Source),
      };
    });
    assert(citeCheck.c1IsBubble && citeCheck.c1HasFromChip, `${c.name}: cited inbox must render as user bubble with .user-from chip`);
    assert(citeCheck.c1CitedText.includes("引用我发的话"), `${c.name}: .user-cited must hold the user's cited words`);
    assert(citeCheck.c1NoteText.includes("按这个方向实现") && citeCheck.c1NoteHasSpan, `${c.name}: .user-relay-note must render agent context + @agent capsule`);
    assert(citeCheck.c1CitedAboveNote, `${c.name}: the user's cited words must sit above the forwarding agent's relay note`);
    const relayNoteCR = contrast(blend(parseRgba(citeCheck.c1NoteColor), bg), bg);
    assert(relayNoteCR >= 4.5, `${c.name}: .user-relay-note contrast ${relayNoteCR.toFixed(2)} < 4.5`);
    assert(citeCheck.c3IsBubble && citeCheck.c3HasNoNote, `${c.name}: cite-only inbox renders user bubble with no empty relay divider`);
    assert(citeCheck.c4IsNotBubble && citeCheck.c4IsSource, `${c.name}: un-cited internal inbox must render as .turn-source, not .block-user`);

    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(outDir, `bubble-${c.name}.png`) });
    }
    await page.close();
  }

  //: a user bubble whose unclamped height lands inside the old 6.5px `.clamp`
  // padding-bottom delta `(threshold, threshold + 6.5px]` must never oscillate at 60fps in
  // ResizeObserver, must keep Show More / Show Less working, and must unclamp cleanly on viewport growth.
  {
    const page = await browser.newPage({ viewport: { width: 393, height: 1400 }, deviceScaleFactor: 2 });
    const roErrors = [];
    page.on("pageerror", (e) => roErrors.push(String(e)));
    await page.goto(`${baseUrl}/index.html?platform=ios`, { waitUntil: "networkidle" });
    await page.evaluate(() => {
      window.__roErrors = [];
      window.addEventListener("error", (e) => {
        if (e && e.message) window.__roErrors.push(String(e.message));
      });
    });
    const edgeText = Array.from({ length: 11 }, (_, idx) => `第 ${idx + 1} 行：气泡边界稳定验证。`).join("\n");
    await page.evaluate((edgeText) => {
      window.SwarmChat.receive({
        type: "setSession",
        sessionId: "clamp-edge-test",
        title: "Clamp Edge",
        state: "idle",
        working: false,
        hasOlder: false,
        items: [
          { id: "ue1", ord: 1, kind: "user", ts: 1796533100, text: edgeText },
          { id: "ae1", ord: 2, kind: "agent", ts: 1796533110, text: "收到。" },
        ],
      });
    }, edgeText);
    await page.waitForSelector('[data-block-id="ue1"] .user-text', { timeout: 2000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Measure natural unclamped height at tall viewport, then shrink viewport so unclamped height sits
    // ~3px above threshold (dead center of the old 6.5px padding-bottom oscillation trap).
    const natural = await page.evaluate(() => {
      const el = document.querySelector('[data-block-id="ue1"] .user-text');
      const blk = el?.closest(".block-user");
      return {
        h: el ? el.scrollHeight : 0,
        clamped: Boolean(blk?.classList.contains("clamp")),
      };
    });
    assert(!natural.clamped && natural.h > 200, `edge bubble should start unclamped at tall viewport: ${JSON.stringify(natural)}`);

    const trapViewportH = Math.round((natural.h - 3 - 44) / 0.32);
    await page.setViewportSize({ width: 393, height: trapViewportH });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Observe `.block-user` class mutations across 12 frames (~200ms at 60fps) to ensure zero flicker.
    const stability = await page.evaluate(async () => {
      const blk = document.querySelector('[data-block-id="ue1"] .block-user');
      let toggles = 0;
      const mo = new MutationObserver(() => { toggles += 1; });
      if (blk) mo.observe(blk, { attributes: true, attributeFilter: ["class"] });
      for (let i = 0; i < 12; i += 1) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      mo.disconnect();
      const more = blk?.querySelector(".user-more");
      return {
        clamped: Boolean(blk?.classList.contains("clamp")),
        open: Boolean(blk?.classList.contains("open")),
        moreVisible: Boolean(more && getComputedStyle(more).display !== "none"),
        toggles,
        winErrors: (window.__roErrors || []).slice(),
      };
    });
    assert(
      stability.clamped && !stability.open && stability.moreVisible && stability.toggles === 0 &&
        stability.winErrors.length === 0 && roErrors.length === 0,
      `boundary bubble inside old 6.5px trap must stay clamped with 0 toggles and 0 ResizeObserver errors: ${JSON.stringify({ natural, trapViewportH, stability, roErrors })}`
    );

    // Expanding Show More -> Show Less stays clamped & stable without ResizeObserver errors.
    await page.locator('[data-block-id="ue1"] .user-more').click();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const expanded = await page.evaluate(() => {
      const blk = document.querySelector('[data-block-id="ue1"] .block-user');
      return {
        clamped: Boolean(blk?.classList.contains("clamp")),
        open: Boolean(blk?.classList.contains("open")),
        winErrors: (window.__roErrors || []).slice(),
      };
    });
    assert(expanded.clamped && expanded.open && expanded.winErrors.length === 0,
      `expanding boundary bubble must keep clamp & open with 0 errors: ${JSON.stringify(expanded)}`);
    await page.locator('[data-block-id="ue1"] .user-more').click();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const spacer = await page.evaluate(() =>
      document.querySelector("#root > div[aria-hidden='true']:last-child")?.offsetHeight || 0);
    assert(spacer === 0, `folding a bubble that fits the viewport left a ${spacer}px spacer`);

    // Growing viewport past hysteresis exits `.clamp` cleanly.
    await page.setViewportSize({ width: 393, height: 1400 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const unclamped = await page.evaluate(() => {
      const blk = document.querySelector('[data-block-id="ue1"] .block-user');
      const more = blk?.querySelector(".user-more");
      return {
        clamped: Boolean(blk?.classList.contains("clamp")),
        moreHidden: !more || getComputedStyle(more).display === "none",
        winErrors: (window.__roErrors || []).slice(),
      };
    });
    assert(!unclamped.clamped && unclamped.moreHidden && unclamped.winErrors.length === 0 && roErrors.length === 0,
      `growing viewport past hysteresis must exit clamp cleanly: ${JSON.stringify({ unclamped, roErrors })}`);
    await page.close();
  }

  // A sent message reads its command highlighted; an old @[/path] stays plain text (no member chip).
  {
    const page = await browser.newPage({ viewport: { width: 393, height: 852 } });
    await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
    await page.evaluate(() => window.SwarmChat.receive({ type: "setSession", sessionId: "slash", state: "idle", hasOlder: false,
      items: [{ id: "u-slash", ord: 1, kind: "user", text: "/goal fix @[/repo/src/app/main.py] now", ts: Date.now() / 1000 }] }));
    await page.waitForTimeout(120);
    const bubble = await page.evaluate(() => {
      const el = [...document.querySelectorAll(".user-text")].pop();
      return el ? { text: el.innerText, chip: !!el.querySelector(".mention-chip"), slash: !!el.querySelector(".slash-chip") } : null;
    });
    assert(bubble && bubble.text === "/goal fix @[/repo/src/app/main.py] now" && !bubble.chip && bubble.slash, `slash bubble: ${JSON.stringify(bubble)}`);
    await page.close();
  }
  console.log("user bubble palette & polish test: PASSED");
}

async function runChatUxUpgradesTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1080, height: 760 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${baseUrl}/index.html?platform=mac`, { waitUntil: "networkidle" });
  await sendDock(page);

  const longPara = Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}: verifying long transcript scroll, turn navigation rail, and floating back-to-bottom avatar behavior.`).join("\n\n");
  const now = Math.floor(Date.now() / 1000);
  const baseItems = [
    { id: "u1", ord: 1, kind: "user", ts: now - 300, text: "First prompt about layout" },
    { id: "a1", ord: 2, kind: "agent", ts: now - 290, text: `${longPara}\n\nEnergy relation $E = mc^2$ and [repo](https://github.com/example/repo).` },
    { id: "u2", ord: 3, kind: "user", ts: now - 200, text: "Second prompt about search" },
    { id: "a2", ord: 4, kind: "agent", ts: now - 190, text: longPara },
    { id: "u3", ord: 5, kind: "user", ts: now - 100, text: "Third prompt about diffs" },
    { id: "a3", ord: 6, kind: "agent", ts: now - 90, text: "```diff\ndiff --git a/App.swift b/App.swift\n--- a/App.swift\n+++ b/App.swift\n@@ -1 +1 @@\n-let old = 1\n+let next = 2\n```" },
    { id: "u4", ord: 7, kind: "user", ts: now - 40, text: "Fourth prompt" },
    { id: "e4", ord: 8, kind: "error", ts: now - 30, text: "Upstream rate limit exceeded" },
  ];

  await page.evaluate((items) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "ux-test",
      title: "UX Test",
      working: false,
      look: { shape: "galet", color: "#007AFF", state: "waiting" },
      items,
    });
  }, baseItems);
  await page.waitForFunction(() => !document.querySelector("#root.arriving") && window.scrollY > 500, null, { timeout: 5000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  // 1. No turn rail on a wide window (the user removed it 2026-12-15); back-to-bottom is hidden at bottom; failed turn shows Continue button.
  const initState = await page.evaluate(() => ({
    railCount: document.querySelectorAll("#turn-rail, .turn-rail, .turn-rail-mark").length,
    below: window.__composerState?.below,
    canContinue: window.__composerState?.canContinue,
    diffHasKw: Boolean(document.querySelector(".md-diff-line.is-add .tok-kw")),
    linkIco: document.querySelector('.md a[href*="github.com"]')?.getAttribute("data-link-ico"),
  }));
  assert(initState.railCount === 0, `the turn rail is gone, got ${JSON.stringify(initState)}`);
  assert(initState.below == null, "the badge above the composer stays hidden at the bottom");
  assert(initState.canContinue === true, `expected Continue on failed turn, got ${JSON.stringify(initState)}`);
  assert(initState.diffHasKw, "diff code block should overlay source-language keyword highlighting");
  assert(initState.linkIco === "github", `expected github link icon, got ${initState.linkIco}`);

  // 2. The composer's Continue (`continueTurn`) sends Continue as a steer and takes Continue away.
  await sendCommand(page, "continueTurn");
  await page.waitForTimeout(60);
  const contSent = await page.evaluate(() => (window.__swarmSent || []).find((m) => m.action === "send"));
  assert(contSent && contSent.text === "Continue" && contSent.mode === "steer" && contSent.sessionId === "ux-test",
    `Continue should send Continue, got ${JSON.stringify(contSent)}`);
  assert((await composerState(page))?.canContinue === false, "Continue goes away once sent");

  // 3. ↑ / ↓ in an empty composer recall the user's earlier prompts, newest first (`composerState.history`).
  const history = (await composerState(page))?.history;
  assert(JSON.stringify(history) === JSON.stringify(["Fourth prompt", "Third prompt about diffs", "Second prompt about search", "First prompt about layout"]),
    `history lists the user's prompts newest first, got ${JSON.stringify(history)}`);

  // 4. Scroll up -> the agent's native badge shows above the composer (`composerState.below`)
  // -> a reply arriving below marks it unread -> `scrollToBottom` returns to the end and hides it. The
  // avatar under the last message never floats.
  const below = async () => (await composerState(page))?.below;
  // Scroll all the way to top with a single wheel gesture and wait for compositor commit + nav sync
  // instead of racing `mouse.wheel(0, -1400)` against a synchronous `window.scrollTo(0, 0)`.
  const wheelToTop = async () => {
    const delta = await page.evaluate(() => Math.max(2400, document.documentElement.scrollHeight + 400));
    await page.mouse.move(540, 360);
    await page.mouse.wheel(0, -delta);
    await page.waitForFunction(() => window.scrollY === 0 && window.__composerState?.below != null, null, { timeout: 5000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForTimeout(140);
  };
  await wheelToTop();
  const scrolledState = await page.evaluate(() => ({
    y: scrollY,
    below: window.__composerState?.below,
    floating: document.querySelectorAll("#back-bottom, .live-head.floated").length,
  }));
  assert(scrolledState.below === "" && scrolledState.floating === 0, `scrolled state wrong: ${JSON.stringify(scrolledState)}`);
  assert(scrolledState.y === 0, `wheel scroll was pulled back to ${scrolledState.y}`);

  await page.evaluate((ts) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "ux-test",
      working: true,
      look: { shape: "galet", color: "#007AFF", state: "working" },
      upsert: [{ id: "a5", ord: 9, kind: "agent", ts, text: "New reply arrived while reading earlier messages." }],
    });
  }, now);
  // A patch schedules renderChat on frame 1, scheduleNavSync on frame 2, and composerState on a microtask.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  // A reply not yet seen outranks the agent working.
  assert(await below() === "unread", `unread+working state wrong: ${JSON.stringify(await below())}`);

  await sendCommand(page, "scrollToBottom");
  await page.waitForFunction(
    () => Math.max(0, document.documentElement.scrollHeight - (window.scrollY + window.innerHeight)) < 20 && window.__composerState?.below === null,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  const atBottom = await page.evaluate(() => ({
    dist: Math.max(0, document.documentElement.scrollHeight - (window.scrollY + window.innerHeight)),
    below: window.__composerState?.below,
  }));
  assert(atBottom.dist < 20 && atBottom.below === null, `scrollToBottom did not settle at bottom: ${JSON.stringify(atBottom)}`);

  // Away again while the agent works: stays plain (no green working dot).
  await wheelToTop();
  assert(await below() === "", `working state should omit working dot, got: ${JSON.stringify(await below())}`);

  // Repeat the command with long frames, as on a busy Mac while a reply is streaming.
  await page.evaluate(() => {
    const until = performance.now() + 330;
    const busy = () => {
      const start = performance.now();
      while (performance.now() - start < 90) { /* a busy frame */ }
      if (performance.now() < until) requestAnimationFrame(busy);
    };
    requestAnimationFrame(busy);
    window.SwarmChat.receive({ type: "command", name: "scrollToBottom" });
  });
  await page.waitForFunction(
    () => Math.abs(document.documentElement.scrollHeight - window.scrollY - window.innerHeight) < 20,
    null,
    { timeout: 3000 },
  ).catch(() => {});
  const busyDistance = await page.evaluate(() => document.documentElement.scrollHeight - window.scrollY - innerHeight);
  assert(Math.abs(busyDistance) < 20, `busy scrollToBottom did not settle: ${busyDistance}`);

  // A slow frame can separate a wheel gesture and its scroll event by more
  // than the momentum timeout. The old bottom anchor must not undo that move.
  const delayed = await page.evaluate(async () => {
    // As in runWheelTest, the native move and wheel reach the page in one task.
    window.scrollTo(0, 0);
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -1400 }));
    const until = performance.now() + 340;
    while (performance.now() < until) { /* a busy frame */ }
    for (let i = 0; i < 3; ++i) await new Promise(requestAnimationFrame);
    return { y: scrollY, below: window.__composerState?.below };
  });
  assert(delayed.y === 0 && delayed.below != null, `late wheel scroll was pulled back: ${JSON.stringify(delayed)}`);
  // A render task ahead of the scroll callback can make its frame timestamp
  // stale. Check the actual position in that same frame, before the next paint.
  await page.evaluate(() => {
    requestAnimationFrame(() => {
      const until = performance.now() + 350;
      while (performance.now() < until) { /* long render */ }
    });
    window.SwarmChat.receive({ type: "command", name: "scrollToBottom" });
    requestAnimationFrame(() => { window.busyPaintGap = document.documentElement.scrollHeight - scrollY - innerHeight; });
  });
  await page.waitForTimeout(450);
  const paintGap = await page.evaluate(() => window.busyPaintGap);
  assert(Math.abs(paintGap) < 20, `scrollToBottom used a stale paint time: ${paintGap}`);

  // 5. Partial KaTeX formula copy recovers $E = mc^2$ TeX source.
  const copiedTex = await page.evaluate(() => {
    const katexHtml = document.querySelector(".katex .katex-html");
    if (!katexHtml) return "";
    const r = document.createRange();
    r.selectNodeContents(katexHtml);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    let out = "";
    const ev = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", {
      value: { setData: (t, v) => { if (t === "text/plain") out = v; } },
    });
    document.dispatchEvent(ev);
    sel.removeAllRanges();
    return out;
  });
  assert(copiedTex === "$E = mc^2$", `expected partial KaTeX copy to yield $E = mc^2$, got ${JSON.stringify(copiedTex)}`);

  // 6. Pending discard two-press inline confirm.
  await page.evaluate((ts) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "ux-test",
      upsert: [{ id: "local-fail-1", ord: 10, kind: "user", ts, text: "Queued message", local: "failed" }],
    });
  }, now + 5);
  await page.waitForTimeout(100);
  const discBtn = page.locator("#pending-tray .pending-discard").first();
  await discBtn.click();
  const afterFirst = await page.evaluate(() => ({
    armed: document.querySelector("#pending-tray .pending-discard")?.classList.contains("armed"),
    label: document.querySelector("#pending-tray .pending-discard")?.textContent?.trim(),
    sent: (window.__swarmSent || []).filter((m) => m.action === "discard").length,
    haptics: (window.__swarmSent || []).filter((m) => m.action === "haptic").map((m) => m.style),
  }));
  assert(afterFirst.armed && afterFirst.label === "Delete" && afterFirst.sent === 0 && afterFirst.haptics.includes("warning"), `first discard press should arm inline with warning haptic: ${JSON.stringify(afterFirst)}`);
  await discBtn.click();
  const afterSecond = await page.evaluate(() => ({
    discards: (window.__swarmSent || []).filter((m) => m.action === "discard"),
    haptics: (window.__swarmSent || []).filter((m) => m.action === "haptic").map((m) => m.style),
  }));
  assert(afterSecond.discards.length === 1 && afterSecond.discards[0].itemId === "local-fail-1" && afterSecond.haptics.includes("interrupt"), `second discard press should send discard with interrupt haptic: ${JSON.stringify(afterSecond)}`);

  // 7. File viewer PathLabel clips from left in narrow viewport.
  await page.setViewportSize({ width: 340, height: 640 });
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "setFile",
      path: "/home/ada/worktrees/deepseek-ui-study/infra/apps/swarm/ios/Swarm/ThreadsView.swift",
      name: "ThreadsView.swift",
      text: "struct ThreadsView {}\n",
      size: 22,
    });
  });
  await page.waitForTimeout(120);
  const pathState = await page.evaluate(() => ({
    clipped: document.querySelector(".fv-path-text")?.classList.contains("clipped"),
    name: document.querySelector(".fv-path-name")?.textContent,
    dir: document.querySelector(".fv-path-dir")?.textContent,
  }));
  assert(pathState.clipped && pathState.name === "ThreadsView.swift" && pathState.dir.includes("Swarm/"), `PathLabel narrow clip failed: ${JSON.stringify(pathState)}`);

  assert(errors.length === 0, `page errors: ${errors.join("; ")}`);
  await page.close();
  console.log("chat ux upgrades test: PASSED");
}


test("swipe replies stay with the original draft @gate", async ({ page }) => {
  await page.goto("/index.html?demo=chat&platform=mac", { waitUntil: "networkidle" });
  for (const phased of [true, false]) {
    for (const promote of [false, true]) {
      const result = await page.evaluate(async ({ phased, promote }) => {
        const chat = (sessionId, draftId, promotedFrom?) => window.SwarmChat.receive({
          type: "setSession", sessionId, draftId, promotedFrom,
          items: [{ id: "u1", ord: 1, kind: "user", text: "chat-" + sessionId }],
        });
        chat("a", "first");
        window.__swarmSent = [];
        if (phased) window.SwarmChat.trackpad("down");
        document.querySelector(".user-bubble").dispatchEvent(new WheelEvent("wheel", {
          deltaX: 150, bubbles: true, cancelable: true,
        }));
        const armed = document.querySelector(".swipe-mark").classList.contains("armed");
        chat("b", promote ? "first" : "second", promote ? "a" : undefined);
        if (phased) window.SwarmChat.trackpad("lift");
        await new Promise(resolve => setTimeout(resolve, 350));
        return { armed, quotes: window.__swarmSent.filter(m => m.action === "composerQuote") };
      }, { phased, promote });
      const { armed, quotes } = result;
      assert(armed && (promote
        ? quotes.length === 1 && quotes[0].draftId === "first" && quotes[0].text === "chat-a"
        : quotes.length === 0), JSON.stringify({ phased, promote, result }));
    }
  }
});

test("media pointerdown reports image drag metadata and clears on text tap @gate", async ({ page }) => {
  await page.goto("/index.html?demo=chat&platform=ios", { waitUntil: "networkidle" });
  const events = await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "drag-s",
      items: [{
        id: "u1",
        ord: 1,
        kind: "user",
        text: "look at this",
        media: [{
          kind: "image",
          mime: "image/png",
          name: "chart.png",
          url: "swarm://api/v1/media/chart.png",
          thumbUrl: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
          w: 240,
          h: 160,
        }],
      }, {
        id: "a1",
        ord: 2,
        kind: "agent",
        text: "[![badge](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7)](https://example.com)",
      }],
    });
    window.__swarmSent = [];
    const img = document.querySelector(".user-media-tile img") as HTMLElement;
    const linkedImg = document.querySelector(".md a img") as HTMLElement | null;
    const text = document.querySelector(".user-bubble") as HTMLElement;
    img.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    if (linkedImg) linkedImg.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    text.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    return {
      hasLinkedImg: !!linkedImg,
      events: (window.__swarmSent || []).filter((m) => m.action === "mediaTouch" || m.action === "mediaTouchClear"),
    };
  });
  assert(events.hasLinkedImg, "expected linked markdown image in transcript");
  assert(events.events.length === 2, `expected mediaTouch + mediaTouchClear (linked img excluded), got ${JSON.stringify(events.events)}`);
  assert(events.events[0].action === "mediaTouch" && events.events[0].url === "swarm://api/v1/media/chart.png" && events.events[0].name === "chart.png",
    `bad mediaTouch payload: ${JSON.stringify(events.events[0])}`);
  assert(events.events[1].action === "mediaTouchClear", `expected mediaTouchClear: ${JSON.stringify(events.events[1])}`);
});
