import path from "node:path";
import { test } from "./fixtures";
import { assert, webkitPage, sendDock, sendCommand, solidPng } from "./helpers";

test("interaction", async ({ browser, baseURL }) => {
  await runInteractionTests(browser, baseURL);
});
test("code block", async ({ browser, baseURL }) => {
  await runCodeBlockTest(browser, baseURL);
});
test("blank resync", async ({ browser, baseURL }) => {
  await runBlankResyncTest(browser, baseURL);
});
test("image box", async ({ browser, baseURL }, testInfo) => {
  await runImageBoxTest(browser, baseURL, testInfo.outputDir);
});

async function runInteractionTests(browser, baseUrl) {
  const page = await browser.newPage({
    viewport: { width: 980, height: 720 },
    colorScheme: "light",
    deviceScaleFactor: 2,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
  });

  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await page.waitForTimeout(200);

  await sendDock(page);

  // 3. A finished turn's steps button and a running turn's live area open the Reasoning sheet for
  //    that turn, and no step folds open in the transcript.
  // No line under a finished turn: its steps are in the message menu.
  assert(await page.locator(".meta-host .turn-meta, .turn-meta-steps").count() === 0, "no footer line under a finished turn");
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".agent-body").last().click({ button: "right" });
  await page.click('#msg-context-menu [data-ctx-action="reasoning"]');
  let reasoned = await page.evaluate(() => window.__swarmSent.filter((m) => m.action === "openReasoning").map((m) => m.fromId));
  assert(reasoned.length === 1 && reasoned[0], `the menu's steps item opens the turn: ${JSON.stringify(reasoned)}`);
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "demo-chat-1", state: "working",
      upsert: [
        { id: "u-live", ord: 9, kind: "user", text: "Go" },
        { id: "t-live", ord: 9.5, kind: "tool", tool: { name: "read_file", status: "running", icon: "description", act: ["Read", "Read"], detail: "app.js" } },
      ],
    });
  });
  await page.waitForTimeout(150);
  await page.evaluate(() => { window.__swarmSent = []; });
  await sendCommand(page, "toggleProgress");
  await page.locator(".live-card .live-row").first().click();
  await sendCommand(page, "toggleProgress");
  reasoned = await page.evaluate(() => window.__swarmSent.filter((m) => m.action === "openReasoning").map((m) => m.fromId));
  assert(reasoned.join() === "t-live", `the live area opens the running turn: ${JSON.stringify(reasoned)}`);

  // 4. Smart sticky bottom scroll: scrolling up prevents auto-scroll yank & keeps the reader's place
  await page.evaluate(() => {
    const items = [];
    for (let i = 20; i < 45; i += 1) {
      items.push({ id: `pad-${i}`, ord: i, kind: "agent", text: `Paragraph ${i}\n\nLine two of message ${i} to ensure scrollable height.` });
    }
    window.SwarmChat.receive({ type: "patch", sessionId: "demo-chat-1", upsert: items });
  });
  await page.waitForTimeout(120);

  // A finger scrolls (the page only lets go of the bottom for the reader, not for any scroll).
  await page.evaluate(() => { window.dispatchEvent(new Event("touchstart")); window.scrollTo(0, 0); });
  await page.waitForTimeout(30);
  await page.evaluate(() => window.dispatchEvent(new Event("touchend")));
  await page.waitForTimeout(120);
  const yBefore = await page.evaluate(() => window.scrollY);
  assert(yBefore === 0, "Scrolled to top");
  assert(await page.locator("#scroll-bottom").count() === 0, "No jump-to-bottom button");

  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "demo-chat-1",
      upsert: [{ id: "pad-46", ord: 46, kind: "agent", live: true, text: "Another streamed chunk while user reads history." }],
    });
  });
  await page.waitForTimeout(120);
  const yAfter = await page.evaluate(() => window.scrollY);
  assert(yAfter === 0, `Patch must not yank scroll when user scrolled up (scrollY=${yAfter})`);

  // Scrolling back to the end re-sticks to bottom
  await page.evaluate(() => {
    window.dispatchEvent(new Event("touchstart"));
    window.scrollTo(0, document.documentElement.scrollHeight);
    window.dispatchEvent(new Event("touchend"));
  });
  await page.waitForFunction(
    () => Math.max(0, document.documentElement.scrollHeight - (window.scrollY + window.innerHeight)) <= 60,
    null,
    { timeout: 3000 }
  );

  // 5. Code copy button emits copyText action
  await page.locator("[data-copy-code]").first().click();
  const copies = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "copyText"));
  assert(copies.length === 1 && copies[0].text.includes("_setUseSystemAppearance"), "Code copy sends copyText");

  // 6. Native typography, selectability, and cursor invariants
  const styles = await page.evaluate(() => {
    const cs = (sel) => getComputedStyle(document.querySelector(sel));
    const body = cs("body");
    const btn = cs("[data-copy-code]");
    const agent = cs(".agent-body");
    const user = cs(".user-text");
    const codeHead = cs(".md-code-head");
    const code = cs(".md-code pre code");
    const hoverBtn = document.querySelector(".msg-hover-btn") ? cs(".msg-hover-btn") : null;
    return {
      bodySelect: body.userSelect,
      bodyFontSynthesis: body.fontSynthesisWeight + "/" + body.fontSynthesisStyle,
      bodyOptical: body.fontOpticalSizing,
      btnSelect: btn.userSelect,
      btnCursor: btn.cursor,
      agentSelect: agent.userSelect,
      agentCursor: agent.cursor,
      userSelect: user.userSelect,
      codeHeadSelect: codeHead.userSelect,
      codeTextWrap: code.textWrap,
      hoverBtnCursor: hoverBtn ? hoverBtn.cursor : null,
    };
  });
  assert(styles.bodySelect === "none", `body userSelect should be none (got ${styles.bodySelect})`);
  assert(styles.bodyFontSynthesis === "none/none", `body font-synthesis should disable weight and style synthesis (got ${styles.bodyFontSynthesis})`);
  assert(styles.bodyOptical === "auto", `body font-optical-sizing should be auto (got ${styles.bodyOptical})`);
  assert(styles.btnSelect === "none", `button userSelect should be none (got ${styles.btnSelect})`);
  assert(styles.btnCursor === "default", `button cursor should be default (got ${styles.btnCursor})`);
  assert(styles.agentSelect === "text", `agent-body userSelect should be text (got ${styles.agentSelect})`);
  assert(styles.agentCursor === "text", `agent-body cursor should be text (got ${styles.agentCursor})`);
  assert(styles.userSelect === "text", `user-text userSelect should be text (got ${styles.userSelect})`);
  assert(styles.codeHeadSelect === "none", `md-code-head userSelect should be none (got ${styles.codeHeadSelect})`);
  assert(styles.codeTextWrap !== "pretty" && styles.codeTextWrap !== "balance",
    `code blocks must not inherit pretty/balance wrapping (got ${styles.codeTextWrap})`);
  assert(styles.hoverBtnCursor === "default", `mac hover bar buttons must exist and use native default cursor (got ${styles.hoverBtnCursor})`);
  const linkCursor = await page.evaluate(() => {
    const a = document.querySelector(".md a") || (() => {
      const host = document.querySelector(".agent-body.md p");
      if (!host) return null;
      const el = document.createElement("a");
      el.href = "https://example.com";
      el.textContent = "link";
      el.dataset.testTmpLink = "1";
      host.appendChild(el);
      return el;
    })();
    const cur = a ? getComputedStyle(a).cursor : null;
    if (a?.dataset.testTmpLink) a.remove();
    return cur;
  });
  assert(linkCursor === "pointer", `markdown links should keep pointer cursor (got ${linkCursor})`);

  // 7. Native macOS window focus dimming (window-blurred class synced from Swift) & prefers-contrast in auto theme
  const blurCheck = await page.evaluate(() => {
    window.SwarmChat.setWindowActive(false);
    const blurred = document.documentElement.classList.contains("window-blurred");
    window.SwarmChat.setWindowActive(true);
    const active = !document.documentElement.classList.contains("window-blurred");
    return { blurred, active };
  });
  assert(blurCheck.blurred && blurCheck.active, `setWindowActive should toggle html.window-blurred: ${JSON.stringify(blurCheck)}`);

  const prevTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
  await page.evaluate(() => { window.SwarmChat.setTheme("auto"); });
  await page.emulateMedia({ contrast: "more", colorScheme: "light" });
  const hiLight = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return {
      hasAttr: document.documentElement.hasAttribute("data-theme"),
      line: cs.getPropertyValue("--line").trim(),
      icardLine: cs.getPropertyValue("--icard-line").trim(),
    };
  });
  assert(!hiLight.hasAttr && hiLight.line === "rgba(0, 0, 0, .34)" && hiLight.icardLine === "rgba(0, 0, 0, .28)",
    `auto light prefers-contrast:more must boost --line and --icard-line: ${JSON.stringify(hiLight)}`);
  await page.emulateMedia({ contrast: "more", colorScheme: "dark" });
  const hiDark = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return {
      line: cs.getPropertyValue("--line").trim(),
      icardLine: cs.getPropertyValue("--icard-line").trim(),
    };
  });
  assert(hiDark.line === "rgba(255, 255, 255, .36)" && hiDark.icardLine === "rgba(255, 255, 255, .30)",
    `auto dark prefers-contrast:more must boost --line and --icard-line: ${JSON.stringify(hiDark)}`);
  await page.emulateMedia({ contrast: "no-preference", colorScheme: "light" });
  await page.evaluate((t) => { window.SwarmChat.setTheme(t || "auto"); }, prevTheme);

  // 8. Selection floating Reply pill, quote to the composer, a sent quote's bubble, & right-click Reply
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(200);
  await page.evaluate(() => { window.__swarmSent = []; });

  // Select text inside a visible agent element (scroll as a reader first so Build 47 scroll anchoring keeps it in view)
  await page.evaluate(async () => {
    const bodies = document.querySelectorAll(".agent-body");
    const p = bodies[bodies.length - 1].querySelector("p");
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    p.scrollIntoView({ block: "center" });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await page.evaluate(() => {
    const bodies = document.querySelectorAll(".agent-body");
    const p = bodies[bodies.length - 1].querySelector("p");
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.waitForSelector("#selection-reply.visible", { timeout: 3000 });
  const pillState = await page.evaluate(() => {
    const bodies = document.querySelectorAll(".agent-body");
    const p = bodies[bodies.length - 1].querySelector("p");
    const r = document.createRange();
    r.selectNodeContents(p);
    const firstRect = [...r.getClientRects()].find((rect) => rect.width > 0.5 && rect.height > 0.5);
    const pill = document.getElementById("selection-reply");
    const input = pill?.querySelector(".sel-reply-input");
    const hoverBar = document.querySelector('.transcript-blocks [data-block-type="agent"] .msg-hover-bar');
    const hoverPill = hoverBar?.querySelector('.msg-hover-pill');
    const hbStyle = hoverBar ? getComputedStyle(hoverBar) : null;
    return {
      hasSelClass: document.documentElement.classList.contains("has-selection"),
      pillGlass: Boolean(pill?.classList.contains("glass")),
      hoverGlass: Boolean(hoverPill?.classList.contains("glass")) && !hoverBar?.classList.contains("glass"),
      inputFocused: Boolean(input && document.activeElement === input),
      hoverVisibility: hbStyle?.visibility,
      hoverOpacity: hbStyle?.opacity,
      pillBottom: pill ? pill.getBoundingClientRect().bottom : -1,
      pillLeft: pill ? pill.getBoundingClientRect().left : -1,
      firstTop: firstRect ? firstRect.top : -1,
      firstLeft: firstRect ? firstRect.left : -1,
    };
  });
  assert(pillState.hasSelClass && pillState.pillGlass && pillState.hoverGlass && pillState.inputFocused,
    `Selection Reply capsule must share Liquid Glass, set has-selection, and auto-focus input: ${JSON.stringify(pillState)}`);
  assert(pillState.hoverVisibility === "hidden" && pillState.hoverOpacity === "0",
    `Bubble hover bar must hide while text is selected: ${JSON.stringify(pillState)}`);
  assert(pillState.pillBottom <= pillState.firstTop + 1 && Math.abs(pillState.pillLeft - pillState.firstLeft) <= 12,
    `Selection Reply capsule should anchor at top-left edge above selection start: ${JSON.stringify(pillState)}`);
  const pillBox = await page.locator("#selection-reply").boundingBox();
  assert(pillBox && pillBox.x >= 0 && pillBox.y >= 0 && pillBox.x + pillBox.width <= 980,
    `Selection Reply pill out of viewport: ${JSON.stringify(pillBox)}`);

  // Cmd/Ctrl+C copies the selected text even while the Reply capsule input is auto-focused
  await page.keyboard.press("ControlOrMeta+c");
  const copiedSel = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "copyText"));
  assert(copiedSel.length === 1 && /Liquid Glass/.test(copiedSel[0].text),
    `Cmd+C while Reply capsule focused must copy selected text, got ${JSON.stringify(copiedSel)}`);

  // Click submit arrow on the Reply capsule -> sends composerQuote, selection & has-selection clear
  const quotes = () => page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "composerQuote"));
  await page.click('#selection-reply [data-sel-action="quote"]');
  const quoted = await quotes();
  assert(quoted.length === 1 && /Liquid Glass/.test(quoted[0].text) && !quoted[0].text.startsWith(">"),
    `Expected the selection as one composerQuote, got ${JSON.stringify(quoted)}`);
  const afterQuote = await page.evaluate(() => ({
    collapsed: window.getSelection().isCollapsed,
    hasSelClass: document.documentElement.classList.contains("has-selection"),
  }));
  assert(afterQuote.collapsed && !afterQuote.hasSelClass,
    `Selection and has-selection class should clear after clicking Quote: ${JSON.stringify(afterQuote)}`);

  // A sent quoted message -> the leading "> " quote detaches into the gray pill above the bubble
  // (gestures.spec "user bubble"), and the bubble holds only the reply
  const sentQuote = `> ${quoted[0].text.split("\n")[0]}\nLooks crisp!`;
  await page.evaluate((sentText) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "demo-chat-1",
      upsert: [{ id: "s-quoted-1", ord: 100, kind: "user", text: sentText }],
    });
  }, sentQuote);
  await page.waitForSelector('[data-block-id="s-quoted-1"] .user-quote-pill', { timeout: 3000 });
  await page.waitForTimeout(100);
  const sentBubble = await page.evaluate(() => {
    const b = document.querySelector('[data-block-id="s-quoted-1"] .block-user');
    return {
      quote: b?.querySelector(".user-quote-pill .user-quote-body")?.textContent || "",
      body: b?.querySelector(".user-text")?.textContent || "",
    };
  });
  assert(sentBubble.quote.includes("Liquid Glass") && !sentBubble.quote.startsWith(">") && sentBubble.body === "Looks crisp!",
    `Expected the quote in the pill and the reply in the bubble, got ${JSON.stringify(sentBubble)}`);

  // Right-click message bubble -> Liquid Glass context menu with Reply -> quotes what the message said
  await page.locator(".block-user .user-text").last().click({ button: "right" });
  await page.waitForSelector("#msg-context-menu:not([hidden])", { timeout: 3000 });
  await page.click('#msg-context-menu [data-ctx-action="reply"]');
  const ctxQuote = (await quotes()).at(-1);
  assert((await quotes()).length === 2 && ctxQuote.text === "Looks crisp!" && ctxQuote.focus === true,
    `Context menu Reply quoted the clicked message: ${JSON.stringify(ctxQuote)}`);

  // Cross-bubble drag selection: mid-drag hides pill & hover bar; mouseup shows pill anchored below Bubble 3 end (never covering Bubble 1)
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "demo-chat-1",
      upsert: [
        { id: "cb-1", ord: 101, kind: "agent", headId: "cb-h", text: "First stacked bubble above with 64.0%~83.9% numbers." },
        { id: "cb-2", ord: 102, kind: "agent", headId: "cb-h", text: "Second bubble middle selection start across two lines." },
        { id: "cb-3", ord: 103, kind: "agent", headId: "cb-h", text: "Third bubble selection end here. Trailing text." },
        { id: "cb-4", ord: 104, kind: "agent", text: Array.from({ length: 14 }, (_, i) => `Trailing paragraph ${i + 1} so the stacked cluster above can scroll into the upper viewport.`).join("\n\n") },
      ],
    });
  });
  await page.waitForSelector('[data-block-id="cb-4"] .agent-body p', { timeout: 3000 });
  // Wait for staggered growHeight / bubble-pop entrance animations on cb-1..cb-4 to settle
  // before scrolling and positioning the fixed selection pill.
  await page.evaluate(async () => {
    const slots = [...document.querySelectorAll('[data-block-id^="cb-"]')];
    await Promise.allSettled(slots.flatMap((el) => el.getAnimations({ subtree: true }).map((a) => a.finished)));
    const b1 = document.querySelector('[data-block-id="cb-1"] .agent-body');
    window.dispatchEvent(new Event("wheel"));
    b1.scrollIntoView({ block: "start" });
    window.scrollBy(0, -40);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await page.waitForTimeout(80);
  await page.evaluate(() => {
    const b1 = document.querySelector('[data-block-id="cb-1"] .agent-body');
    const b2 = document.querySelector('[data-block-id="cb-2"] .agent-body');
    const b3 = document.querySelector('[data-block-id="cb-3"] .agent-body');
    const p2 = b2.querySelector("p");
    const p3 = b3.querySelector("p");
    const r2 = b2.getBoundingClientRect();
    b2.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: r2.left + 12, clientY: r2.top + 12 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, button: 0, buttons: 1, clientX: r2.left + 60, clientY: r2.top + 48 }));
    const range = document.createRange();
    range.setStart(p2.firstChild, 0);
    range.setEnd(p3.firstChild, 25);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    window.__midDragCheck = {
      isSelecting: document.documentElement.classList.contains("is-selecting"),
      b1Bottom: b1.getBoundingClientRect().bottom,
      b3Bottom: b3.getBoundingClientRect().bottom,
    };
  });
  await page.waitForTimeout(50);
  const midDragHidden = await page.evaluate(() => ({
    hidden: document.getElementById("selection-reply").hidden,
    isSelecting: window.__midDragCheck.isSelecting,
  }));
  assert(midDragHidden.isSelecting && midDragHidden.hidden,
    `Selection pill must stay hidden while actively dragging: ${JSON.stringify(midDragHidden)}`);
  await page.evaluate(() => {
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, buttons: 0 }));
  });
  await page.waitForSelector("#selection-reply.visible", { timeout: 3000 });
  const crossCheck = await page.evaluate(() => {
    const pill = document.getElementById("selection-reply").getBoundingClientRect();
    const b2 = document.querySelector('[data-block-id="cb-2"] .agent-body').getBoundingClientRect();
    const b2Hover = getComputedStyle(document.querySelector('[data-block-id="cb-2"] .msg-hover-bar'));
    return {
      pillBottom: pill.bottom,
      pillLeft: pill.left,
      b2Top: b2.top,
      b2Left: b2.left,
      hoverVis: b2Hover.visibility,
    };
  });
  assert(crossCheck.pillBottom <= crossCheck.b2Top + 16 && crossCheck.pillLeft >= crossCheck.b2Left - 8 && crossCheck.hoverVis === "hidden",
    `Cross-bubble orb must anchor at top-left edge of start bubble and keep hover bar hidden: ${JSON.stringify(crossCheck)}`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(50);

  // 9. iOS Home (393px): no overflow, and an empty Home is one screen tall
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto(`${baseUrl}/index.html?demo=home&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(150);
  const iosHomeOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert(!iosHomeOverflow, "iOS Home 393px must not overflow horizontally");
  // With an iPhone's safe areas (transparent nav bar on top, home indicator below) an empty Home is exactly one screen tall.
  await page.evaluate(() => { document.documentElement.style.setProperty("--safe-top", "116px"); document.documentElement.style.setProperty("--safe-bottom", "34px"); });
  await page.waitForTimeout(150);
  const homeFit = await page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ih: window.innerHeight }));
  assert(homeFit.sh === homeFit.ih, `Empty iOS Home must not scroll: scrollHeight ${homeFit.sh} vs viewport ${homeFit.ih}`);
  // 12. A transcript shorter than two screens loads earlier messages by itself; a long one waits for the button.
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(150);
  const fill = async (count, text) => page.evaluate(({ count, text }) => {
    window.__swarmSent = [];
    const items = [];
    for (let i = 0; i < count; i++) items.push({ id: `f${count}-${i}`, ord: i + 1, kind: i % 2 ? "agent" : "user", ts: 1763700000 + i, text });
    window.SwarmChat.receive({ type: "setSession", sessionId: `fill-${count}`, state: "idle", hasOlder: true, items });
    const slot = document.querySelector("[data-slot='earlier']");
    return { loads: window.__swarmSent.filter((m) => m.action === "loadOlder").length,
      button: !slot.hidden && slot.dataset.state === "button" };
  }, { count, text });
  const shortFill = await fill(3, "short");
  assert(shortFill.loads === 1 && !shortFill.button, `Short transcript loads older itself, no button: ${JSON.stringify(shortFill)}`);
  const longFill = await fill(40, "A paragraph long enough to wrap over several lines on an iPhone screen, so forty of them fill many screens.");
  assert(longFill.loads === 0 && longFill.button, `Long transcript keeps the button: ${JSON.stringify(longFill)}`);

  // 13. A member's @id links to that member; inline code stays literal, a member's name in it too.
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "setSession", sessionId: "refs", state: "idle", hasOlder: false,
      members: [{ name: "train-eval", conversation: "conv-train", state: "idle" }],
      items: [{ id: "r1", ord: 1, kind: "agent", ts: 1763700000, text: "Ask @train-eval (`train-eval`) about `foo.py`." }] });
  });
  await page.waitForTimeout(100);
  const refs = await page.evaluate(() => ({
    links: [...document.querySelectorAll(".agent-body .member-ref .member-ref-name")].map((e) => e.textContent),
    codes: [...document.querySelectorAll(".agent-body code")].map((e) => e.textContent),
    idleSpins: document.querySelectorAll(".agent-body .member-ref .spinner").length,
  }));
  assert(refs.links.join() === "train-eval" && refs.codes.join() === "train-eval,foo.py" && refs.idleSpins === 0, `Member refs: ${JSON.stringify(refs)}`);
  await page.click(".agent-body .member-ref");
  const opened = await page.evaluate(() => window.__swarmSent.filter((m) => m.action === "openMember").map((m) => m.sessionId));
  assert(opened.join() === "conv-train", `Tapping a member ref opens it: ${opened}`);

  // 13b. [name](conversation://<id>) (agy's worker link) shows as that member and opens it.
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "setSession", sessionId: "conv-links", state: "idle", hasOlder: false,
      members: [{ name: "sandbox-quota-guard", conversation: "e0f189e9-8cc2-4508-8b28-0ac612a406a5", state: "idle", icon: "shield" }],
      items: [{ id: "c1", ord: 1, kind: "agent", ts: 1763700000,
        text: "Started [sandbox-quota-guard](conversation://e0f189e9-8cc2-4508-8b28-0ac612a406a5) and [old](conversation://abc-123). See [docs](https://example.com)." }] });
  });
  await page.waitForTimeout(100);
  const convRefs = await page.evaluate(() => ({
    names: [...document.querySelectorAll(".agent-body .member-ref .member-ref-name")].map((e) => e.textContent),
    icons: document.querySelectorAll(".agent-body .member-ref .member-ref-icon").length,
    raw: document.querySelector(".agent-body").textContent.includes("conversation://"),
    links: [...document.querySelectorAll(".agent-body a[href]")].map((a) => a.getAttribute("href")),
    callout: getComputedStyle(document.querySelector(".agent-body a[href]")).webkitTouchCallout || "default",
  }));
  assert(convRefs.names.join() === "sandbox-quota-guard,old" && convRefs.icons === 2 && !convRefs.raw
    && convRefs.links.join() === "https://example.com" && convRefs.callout !== "none", `Conversation links: ${JSON.stringify(convRefs)}`);
  // Copying text across agent chips gives each agent's name as plain text.
  const chipCopy = await page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector(".agent-body p"));
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    const dt = new DataTransfer();
    document.dispatchEvent(new ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true }));
    s.removeAllRanges();
    return dt.getData("text/plain");
  });
  assert(chipCopy === "Started sandbox-quota-guard and old. See docs.", `Copy across agent chips: ${JSON.stringify(chipCopy)}`);
  await page.click(".agent-body .member-ref");
  const convOpened = await page.evaluate(() => window.__swarmSent.filter((m) => m.action === "openMember").map((m) => m.sessionId));
  assert(convOpened.join() === "e0f189e9-8cc2-4508-8b28-0ac612a406a5", `Tapping a conversation link opens it: ${convOpened}`);

  // 13c. An answer 15+ minutes after the message before it gets a centered .time-sep clock (no bare
  // left-aligned .turn-source.turn-time); a quick one (< 15m) gets none.
  const agentSeps = await page.evaluate(() => {
    const d0 = new Date();
    d0.setHours(11, 0, 0, 0);
    const t0 = Math.floor(d0.getTime() / 1000);
    window.SwarmChat.receive({ type: "setSession", sessionId: "agent-gap", state: "idle", hasOlder: false,
      items: [
        { id: "g0", ord: 1, kind: "user", ts: t0, text: "go" },
        { id: "g1", ord: 2, kind: "agent", ts: t0 + 60, text: "First answer." },
        { id: "g2", ord: 3, kind: "tool", ts: t0 + 120, tool: { name: "read_file", verb: "Read", icon: "description", summary: "a.txt", status: "done" } },
        { id: "g3", ord: 4, kind: "agent", ts: t0 + 300, text: "Quick follow-up." },
        { id: "g4", ord: 5, kind: "agent", ts: t0 + 300 + 20 * 60, text: "Much later." },
      ] });
    return {
      left: document.querySelectorAll(".turn-source.turn-time").length,
      centered: [...document.querySelectorAll("[data-block-id]")].filter((el) => el.querySelector(".time-sep"))
        .map((el) => ({ sep: el.querySelector(".time-sep").textContent, body: (el.querySelector(".agent-body") || {}).textContent || "user" })),
    };
  });
  assert(agentSeps.left === 0, `No bare left-aligned .turn-source.turn-time: ${JSON.stringify(agentSeps)}`);
  assert(agentSeps.centered.length === 1 && agentSeps.centered[0].body === "Much later." && /^\d\d:\d\d$/.test(agentSeps.centered[0].sep),
    `Centered HH:MM separator only over the 20m-late answer: ${JSON.stringify(agentSeps)}`);

  // 14. A thought followed by a step stays above it; the thought going on now shows.
  const thoughtRows = async (items) => page.evaluate((items) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: `think-${items.length}`, state: "working", working: true, hasOlder: false, items });
    const text = (document.querySelector(".live-area .live-pane:not(.live-pane-out)") || {}).textContent || "";
    return text.includes("Mid-run") + "/" + text.includes("right now");
  }, items);
  const tool = (id, ord) => ({ id, ord, kind: "tool", ts: 1763700000 + ord, tool: { name: "read_file", verb: "Read", icon: "description", summary: "a.txt", status: "done" } });
  const base = [{ id: "u", ord: 1, kind: "user", ts: 1763700000, text: "go" }, tool("t1", 2),
    { id: "th1", ord: 3, kind: "thought", ts: 1763700003, text: "Mid-run thought" }, tool("t2", 4)];
  const midOnly = await thoughtRows(base);
  assert(midOnly === "true/false", `A thought stays above the step that follows it (got ${midOnly})`);
  const withNow = await thoughtRows(base.concat([{ id: "th2", ord: 5, kind: "thought", ts: 1763700005, text: "Thinking right now" }]));
  assert(withNow.endsWith("/true"), `The current thought shows (got ${withNow})`);

  // 11. A wide 7-column Markdown table stays a table: inside both the iPhone column and the 640px
  // desktop AI bubble lane, it scrolls smoothly sideways inside its own box without collapsing any
  // column or stretching cells into a single giant line, and the page itself never scrolls sideways.
  const wideTable = "| 模型 | 总步数 | 重复遍数 | 强退率 | 单步风险 | 同题配对 | 备注 |\n|---|---:|---:|---:|---:|---|---|\n| 永竞 2ep（`417477`） | 641 | **2.0 遍** | **9.1%** (3/33) | 0.46 | `+0.032`（反超） | 这是一段很长的没有空格的中文备注说明文字用来验证窄屏下不会变成几百像素不换行的单行长条 |\n";
  for (const [platform, width, maxLastCellW] of [["ios", 393, 265], ["mac", 980, 285]]) {
    await page.setViewportSize({ width, height: 852 });
    await page.goto(`${baseUrl}/index.html?demo=chat&platform=${platform}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(150);
    await page.evaluate((text) => SwarmChat.receive({ type: "patch", sessionId: SwarmChat.getState().sessionId,
      upsert: [{ id: "wide-table", ord: 99999999, kind: "agent", ts: 1763709999, text }] }), wideTable);
    await page.waitForTimeout(150);
    const t = await page.evaluate(() => {
      const wrap = [...document.querySelectorAll(".md-table-wrap")].pop();
      wrap.scrollIntoView();
      const ths = [...wrap.querySelectorAll("th")];
      const tds = [...wrap.querySelectorAll("tbody tr:first-child td")];
      const first = tds[0];
      const last = tds[tds.length - 1];
      const maxScroll = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
      wrap.scrollLeft = maxScroll;
      const scrolledRight = last.getBoundingClientRect().right <= wrap.getBoundingClientRect().right + 2;
      wrap.scrollLeft = 0;
      return { overflow: wrap.scrollWidth - wrap.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth,
        header: getComputedStyle(wrap.querySelector("thead")).display, headLines: ths.map((th) => Math.round(th.getBoundingClientRect().height)),
        firstW: Math.round(first.getBoundingClientRect().width), lastCellW: Math.round(last.getBoundingClientRect().width),
        minColW: Math.min(...tds.map((td) => Math.round(td.getBoundingClientRect().width))), scrolledRight };
    });
    assert(t.header === "table-header-group", `${platform} ${width}px: table keeps its header row`);
    assert(t.page <= 0, `${platform} ${width}px: page scrolls sideways by ${t.page}px`);
    assert(new Set(t.headLines).size === 1, `${platform} ${width}px: header cells keep one line (${t.headLines})`);
    assert(t.minColW >= 55 && t.firstW >= 95, `${platform} ${width}px: no column collapses (${JSON.stringify(t)})`);
    assert(t.overflow > 0 && t.scrolledRight, `${platform} ${width}px: table scrolls cleanly to reveal last column ${JSON.stringify(t)}`);
    assert(t.lastCellW <= maxLastCellW, `${platform} ${width}px: Chinese cell wraps instead of stretching (${t.lastCellW}px)`);
  }

  // 15. Link safety (no swarm:/data:/blob:/relative / links) & single-escaped & query strings
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(120);
  const linkCheck = await page.evaluate(() => {
    const md = [
      "Safe: [Query](https://example.com/path?a=1&b=2&c=3) and https://example.com/bare?x=1&y=2.",
      "Blocked: [Rel](/README.md) [Swarm](swarm://app/index.html) [Data](data:text/html,hi) [Blob](blob:https://x/1) [JS](javascript:alert(1))",
      "Img: ![ok](https://example.com/i.png?w=10&h=20)",
      "- [x] https://example.com/super/long/unbroken/task/item/url/that/must/wrap/cleanly/without/horizontal/overflow/at/393px",
    ].join("\n\n");
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "link-safety",
      state: "idle",
      items: [
        { id: "m1", ord: 1, kind: "agent", text: md },
        { id: "f1", ord: 2, kind: "error", text: "Error: https://example.com/very/long/unbroken/error/detail/without/any/spaces/at/all/1234567890" },
        { id: "t3", ord: 3, kind: "agent", text: "| File | Status | Note |\n|---|---|---|\n| /Users/ada/Projects/infra/apps/swarm/ios/Swarm/ChatWebHost.swift | Updated | Fixed WebView bridge lifecycle and safe-area clamping |" },
      ],
    });
    const links = [...document.querySelectorAll(".agent-body a")].map((a) => ({
      href: a.getAttribute("href"),
      text: a.textContent,
    }));
    const img = document.querySelector(".agent-body img");
    const bodyText = document.querySelector(".agent-body").textContent;
    const tWrap = document.querySelector(".md-table-wrap");
    const firstTd = tWrap.querySelector("td");
    return {
      links,
      imgSrc: img ? img.getAttribute("src") : null,
      bodyText,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      col1Width: Math.round(firstTd.getBoundingClientRect().width),
      col1CellOverflow: Math.max(0, firstTd.scrollWidth - firstTd.clientWidth),
    };
  });
  assert(linkCheck.links.length === 3, `Only https links become <a> (got ${JSON.stringify(linkCheck.links)})`);
  assert(linkCheck.links[0].href === "https://example.com/path?a=1&b=2&c=3", `Markdown link & uncorrupted: ${linkCheck.links[0].href}`);
  assert(linkCheck.links[1].href === "https://example.com/bare?x=1&y=2", `Bare link & uncorrupted: ${linkCheck.links[1].href}`);
  assert(linkCheck.imgSrc === "https://example.com/i.png?w=10&h=20", `Img src & uncorrupted: ${linkCheck.imgSrc}`);
  assert(linkCheck.bodyText.includes("Rel") && linkCheck.bodyText.includes("Swarm") && linkCheck.bodyText.includes("Data") && linkCheck.bodyText.includes("Blob"),
    "Blocked links keep readable label text");
  assert(linkCheck.pageOverflow <= 0, `Long task/error URLs must not overflow 393px (got ${linkCheck.pageOverflow}px)`);
  assert(linkCheck.col1Width >= 120 && linkCheck.col1Width <= 265 && linkCheck.col1CellOverflow <= 1,
    `3-col table long path wraps cleanly inside capped cell (got width=${linkCheck.col1Width}px, overflow=${linkCheck.col1CellOverflow}px)`);

  // 17. Document-level layered Esc (even when focus is on a button), IME Escape guard, dragDepth reset
  await page.setViewportSize({ width: 980, height: 720 });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "demo-chat-1",
      working: true,
      target: { id: "w1", name: "worker-1" },
    });
    window.SwarmChat.receive({ type: "command", name: "replySelection", payload: "quoted line" });
  });
  // A selection + open context menu
  await page.locator(".block-user .user-text").first().click({ button: "right" });
  await page.waitForSelector("#msg-context-menu:not([hidden])");
  const keys = () => page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "composerKey").map((m) => m.key));

  // Esc 1: closes msgContextMenu
  await page.keyboard.press("Escape");
  assert(await page.locator("#msg-context-menu").isHidden(), "Esc 1 closes msgContextMenu");
  // Esc 2: clears the selection the right-click made (if any); the next one is the composer's
  if (await page.evaluate(() => !window.getSelection().isCollapsed)) await page.keyboard.press("Escape");
  assert(await page.evaluate(() => window.getSelection().isCollapsed), "Esc clears the selection");
  assert((await keys()).length === 0, "Esc that closed the page's own menu or selection stays on the page");
  // Then Escape and Enter belong to the composer: the page hands them to the app, and never stops by itself
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  assert(JSON.stringify(await keys()) === '["escape","enter"]', `Escape and Enter go to the composer: ${JSON.stringify(await keys())}`);
  assert((await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "stop").length)) === 0, "Escape does not stop the agent from the page");
  // A page button with the focus keeps its own keys
  await page.locator("[data-copy-code]").first().focus();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  assert((await keys()).length === 2, `a focused page button keeps Escape and Enter: ${JSON.stringify(await keys())}`);
  await page.evaluate(() => document.activeElement.blur());

  // Focused ARIA interactive controls (e.g. [role="button"] such as working capsule / quote toggle),
  // key-repeat Enter events, and already defaultPrevented Enter events must never trigger composerKey enter.
  const ariaAndRepeatKeys = await page.evaluate(() => {
    window.__swarmSent = [];
    const roleBtn = document.createElement("span");
    roleBtn.setAttribute("role", "button");
    roleBtn.tabIndex = 0;
    roleBtn.textContent = "ARIA toggle";
    document.body.appendChild(roleBtn);
    roleBtn.focus();
    roleBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    roleBtn.blur();
    roleBtn.remove();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true }));

    const prevented = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    prevented.preventDefault();
    document.dispatchEvent(prevented);

    return (window.__swarmSent || []).filter((m) => m.action === "composerKey").map((m) => m.key);
  });
  assert(ariaAndRepeatKeys.length === 0, `ARIA role=button, repeat Enter, and defaultPrevented Enter must not fire composerKey: ${JSON.stringify(ariaAndRepeatKeys)}`);

  // dragDepth reset on dragleave(relatedTarget==null) and window.blur
  const dragReset = await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["x"], "a.txt", { type: "text/plain" }));
    window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt }));
    window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt }));
    const shown = !document.getElementById("drop-ring").hidden;
    window.dispatchEvent(new DragEvent("dragleave", { relatedTarget: null }));
    const hiddenAfterLeave = document.getElementById("drop-ring").hidden;
    window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt }));
    window.dispatchEvent(new Event("blur"));
    const hiddenAfterBlur = document.getElementById("drop-ring").hidden;
    return { shown, hiddenAfterLeave, hiddenAfterBlur };
  });
  assert(dragReset.shown && dragReset.hiddenAfterLeave && dragReset.hiddenAfterBlur, `dragDepth reset failed: ${JSON.stringify(dragReset)}`);
  // Files dropped anywhere on the page go to the composer (`composerFiles`).
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["hello"], "note.txt", { type: "text/plain" }));
    window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt }));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, cancelable: true }));
  });
  await page.waitForFunction(() => (window.__swarmSent || []).some((m) => m.action === "composerFiles"), null, { timeout: 2000 });
  const dropped = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "composerFiles").map((m) => m.files));
  assert(dropped.length === 1 && dropped[0].length === 1 && dropped[0][0].name === "note.txt" && dropped[0][0].mime === "text/plain" &&
    dropped[0][0].data === Buffer.from("hello").toString("base64") && await page.locator("#drop-ring").isHidden(),
    `a dropped file goes to the composer once: ${JSON.stringify(dropped)}`);

  // 18. Right-click message B while message A is selected targets B + Copy Code on code blocks + safe-top clamping
  await page.evaluate(() => {
    window.__swarmSent = [];
    document.documentElement.style.setProperty("--safe-top", "88px");
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "ctx-test",
      state: "idle",
      items: [
        { id: "uA", ord: 1, kind: "user", text: "Message Alpha" },
        { id: "uB", ord: 2, kind: "user", text: "Message Beta" },
        { id: "aC", ord: 3, kind: "agent", text: "Snippet:\n\n```js\nconst answer = 42;\n```" },
      ],
    });
  });
  await page.waitForTimeout(100);
  // Select text in Message Alpha
  await page.evaluate(() => {
    const a = document.querySelectorAll(".block-user .user-text")[0];
    const range = document.createRange();
    range.selectNodeContents(a);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  // Right-click Message Beta -> clears Alpha selection, quotes Beta
  await page.locator(".block-user .user-text").nth(1).click({ button: "right" });
  await page.waitForSelector("#msg-context-menu:not([hidden])");
  await page.click('#msg-context-menu [data-ctx-action="reply"]');
  const betaQuote = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "composerQuote").pop());
  assert(betaQuote && betaQuote.text === "Message Beta", `Right-click B while A selected must target B: ${JSON.stringify(betaQuote)}`);
  // Right-click code block -> Copy Code copies only the code
  await page.locator(".md-code pre").first().click({ button: "right" });
  await page.waitForSelector('#msg-context-menu [data-ctx-action="copy-code"]');
  await page.click('#msg-context-menu [data-ctx-action="copy-code"]');
  const copiedCode = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "copyText").pop()?.text);
  assert(copiedCode && copiedCode.trim() === "const answer = 42;", `Copy Code copied wrong text: ${JSON.stringify(copiedCode)}`);
  // Safe-top clamping for context menu & drop-ring
  const safeTopCheck = await page.evaluate(() => {
    const u = document.querySelector(".block-user .user-text");
    u.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 10 }));
    const ctxTop = document.getElementById("msg-context-menu").getBoundingClientRect().top;
    const ring = document.getElementById("drop-ring");
    ring.hidden = false;
    const ringTop = ring.getBoundingClientRect().top;
    ring.hidden = true;
    return { ctxTop, ringTop };
  });
  assert(safeTopCheck.ctxTop >= 96 && safeTopCheck.ringTop >= 94, `Safe-top violated: ${JSON.stringify(safeTopCheck)}`);

  // 19. Couldn't load empty state Retry button
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "setSession", sessionId: "err-1", error: "Connection timed out", items: [] });
  });
  await page.waitForSelector("[data-retry-load]");
  await page.click("[data-retry-load]");
  const retryLoads = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "retryLoad"));
  assert(retryLoads.length === 1, "Retry button must post {action: 'retryLoad'}");

  // 21. Native iOS selection pill suppression + perf.js visibilitychange filtering
  const nativePage = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  await nativePage.addInitScript(() => {
    window.__nativeSent = [];
    window.webkit = { messageHandlers: { swarm: { postMessage(m) { window.__nativeSent.push(m); } } } };
  });
  await nativePage.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  await nativePage.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "ios" });
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "ios-native",
      state: "idle",
      // The agent's text is not selectable on a touch screen (a long press opens its menu); yours is.
      items: [{ id: "u1", ord: 1, kind: "user", text: "Native iOS selection test text." }],
    });
    const p = document.querySelector(".user-text");
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await nativePage.waitForTimeout(100);
  const nativeSel = await nativePage.evaluate(() => ({
    pillHidden: document.getElementById("selection-reply").hidden,
    notifiedSwift: window.__nativeSent.some((m) => m.action === "selectionState" && m.canReply === true),
  }));
  assert(nativeSel.pillHidden && nativeSel.notifiedSwift, `Native iOS must hide web selection pill while notifying Swift: ${JSON.stringify(nativeSel)}`);

  // The keyboard is what the app says (`dock`): a shorter viewport is a layout change (the pane
  // under its tab row), never a keyboard.
  await nativePage.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "ios", phone: false });
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "ios-kb",
      state: "idle",
      items: [{ id: "u1", ord: 1, kind: "user", text: "hi" }],
    });
  });
  await sendDock(nativePage);
  const fullSize = nativePage.viewportSize();
  await nativePage.setViewportSize({ width: fullSize.width, height: fullSize.height - 160 });
  await nativePage.waitForTimeout(150);
  assert(!(await nativePage.evaluate(() => document.documentElement.classList.contains("keyboard-open") || window.SwarmChat.getState().kbOpen)),
    "A shorter viewport must not count as a keyboard");
  await nativePage.setViewportSize(fullSize);
  await nativePage.waitForTimeout(150);

  // 22. The keyboard going down always zeroes --kb-offset and puts the mask back on the composer's
  // midline at the foot of the page, even when WKWebView's visualViewport lags behind (e.g. a 134px
  // stale gap after an interactive or IME dismiss).
  const nativeKbDismiss = await nativePage.evaluate(async () => {
    const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const dock = (height, keyboard) => window.SwarmChat.receive({ type: "dock", height, keyboard, panel: [16, innerWidth - 32, 112] });
    const read = () => {
      const mask = document.getElementById("composer-mask").getBoundingClientRect();
      const covers = window.SwarmChat.getState().dock.covers;
      return {
        kbOpen: document.documentElement.classList.contains("keyboard-open"),
        kbOffset: getComputedStyle(document.documentElement).getPropertyValue("--kb-offset").trim(),
        maskBottomGap: Math.round(window.innerHeight - mask.bottom),
        // The mask fades the transcript out from the panel's midline down.
        maskTopDiff: Math.abs(mask.top - (window.innerHeight - covers + 112 / 2)),
      };
    };
    // Simulate a lagging WKWebView visualViewport whose height trails innerHeight by 134px.
    const fakeVvListeners = new Map();
    const fakeVv = {
      width: window.innerWidth,
      height: window.innerHeight - 134,
      offsetTop: 0,
      addEventListener(type, fn) {
        if (!fakeVvListeners.has(type)) fakeVvListeners.set(type, new Set());
        fakeVvListeners.get(type).add(fn);
      },
      dispatch(type) {
        for (const fn of (fakeVvListeners.get(type) || [])) fn();
      },
    };
    const origVvDesc = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fakeVv });
    try {
      window.SwarmChat.receive({ type: "init", platform: "ios", phone: false });
      window.dispatchEvent(new Event("resize"));
      await waitFrame();
      const afterInit = read();
      dock(120 + 336, 336);
      await waitFrame();
      const whileOpen = read();
      dock(120, 0);
      window.dispatchEvent(new Event("resize"));
      await waitFrame();
      const afterDismiss = read();
      return { afterInit, whileOpen, afterDismiss };
    } finally {
      if (origVvDesc) Object.defineProperty(window, "visualViewport", origVvDesc);
      else delete window.visualViewport;
    }
  });
  const atRest = (r) => !r.kbOpen && r.kbOffset === "0px" && Math.abs(r.maskBottomGap) <= 1 && r.maskTopDiff <= 1;
  assert(atRest(nativeKbDismiss.afterInit), `A lagging visualViewport must not count as a keyboard: ${JSON.stringify(nativeKbDismiss.afterInit)}`);
  assert(nativeKbDismiss.whileOpen.kbOpen && nativeKbDismiss.whileOpen.kbOffset === "336px" && nativeKbDismiss.whileOpen.maskTopDiff <= 1,
    `The keyboard comes from the dock message: ${JSON.stringify(nativeKbDismiss.whileOpen)}`);
  assert(atRest(nativeKbDismiss.afterDismiss),
    `The keyboard going down returns the mask to the foot even with a stale visualViewport: ${JSON.stringify(nativeKbDismiss.afterDismiss)}`);

  // perf.js filters timings across visibilitychange
  const perfVis = await nativePage.evaluate(async () => {
    window.__nativeSent = [];
    window.SwarmChat.receive({ type: "patch", sessionId: "ios-kb", upsert: [{ id: "p2", ord: 2, kind: "agent", text: "test" }] });
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 120));
    const telemetry = window.__nativeSent.filter((m) => m.action === "telemetry").flatMap((m) => m.events || []);
    return telemetry.filter((e) => e.kind === "render").length;
  });
  assert(perfVis === 0, `perf.js must drop render timings across visibilitychange (got ${perfVis})`);
  await nativePage.close();

  await page.close();
  assert(errors.length === 0, `Interaction test errors:\n${errors.join("\n")}`);
  console.log("interaction tests: ALL PASSED");
}

async function runCodeBlockTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll(".md-code")];
    const pres = blocks.map((b) => b.querySelector("pre"));
    return {
      blocks: blocks.length,
      overflow: Math.max(...pres.map((p) => p.scrollWidth - p.clientWidth)),
      wide: Math.max(...blocks.map((b) => b.getBoundingClientRect().right)),
      pageWidth: document.documentElement.clientWidth,
      bodyOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      copies: document.querySelectorAll(".md-code [data-copy-code]").length,
      tokens: document.querySelectorAll(".md-code .tok-kw, .md-code .tok-str, .md-code .tok-com").length,
      lines: pres.map((p) => p.getBoundingClientRect().height),
    };
  });
  assert(r.blocks >= 2, `the demo transcript needs code blocks to check (${r.blocks})`);
  assert(r.overflow <= 1, `code must wrap, not scroll sideways (${r.overflow}px of overflow)`);
  assert(r.wide <= r.pageWidth + 1, `a code block must stay inside the page (${r.wide} > ${r.pageWidth})`);
  assert(r.bodyOverflow <= 1, `the page must not scroll sideways (${r.bodyOverflow}px)`);
  assert(r.copies === r.blocks, `every code block keeps its copy button (${r.copies} of ${r.blocks})`);
  assert(r.tokens > 0, "code is highlighted");
  console.log(`code block test: PASSED (${r.blocks} blocks, no sideways scroll)`);
  await page.close();
}

// Board runs: a failed call never renders as a post, so a worker whose first `add` failed and
// was tried again shows once, not twice.
// A working chat that a same-session resync shortens by thousands of points must never end up
// scrolled into the spacer: build 109 showed an empty chat until another chat was opened.
async function runBlankResyncTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 } });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`);
  await page.waitForFunction(() => window.SwarmChat);
  const para = Array.from({ length: 4 }, (_, i) => `段落 ${i}：这是一段很长的回复文本，用来撑高页面。`.repeat(3)).join("\n\n");
  const items = [];
  for (let o = 1; o <= 80; o += 1) {
    items.push(o % 2 ? { id: `u${o}`, ord: o, kind: "user", ts: 1795660000 + o * 10, text: `继续 ${o}` }
      : { id: `a${o}`, ord: o, kind: "agent", ts: 1795660005 + o * 10, text: para });
  }
  const session = (its) => ({ type: "setSession", sessionId: "blank", title: "T", state: "working", hasOlder: true, items: its });
  const measure = () => page.evaluate(() => {
    const floor = document.querySelector("#root > div[aria-hidden='true']:last-child");
    const content = document.documentElement.scrollHeight - (floor ? floor.offsetHeight : 0);
    const shown = [...document.querySelectorAll("[data-slot='blocks'] > div")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.bottom > 0 && r.top < innerHeight;
    }).length;
    return { blank: Math.round(scrollY + innerHeight - content), floor: floor ? floor.offsetHeight : 0, shown };
  });
  await page.evaluate((m) => window.SwarmChat.receive(m), session(items));
  await page.waitForTimeout(500);
  for (const its of [items.slice(0, 40), items.slice(0, 40), items.slice(0, 41)]) {
    await page.evaluate((m) => window.SwarmChat.receive(m), session(its));
    await page.waitForTimeout(500);
    const m = await measure();
    assert(m.shown > 0 && m.blank < 450, `resync left the chat blank: ${JSON.stringify(m)}`);
    assert(m.floor <= 900 * 0.4 + 1, `spacer taller than 40% of the screen: ${JSON.stringify(m)}`);
  }
  await page.close();
  console.log("blank resync test: PASSED");
}

async function runImageBoxTest(browser, baseUrl, outDir) {
  for (const scheme of ["light", "dark"]) {
    const page = await webkitPage(browser, { viewport: { width: 393, height: 852 }, colorScheme: scheme });
    let release;
    const gate = new Promise((r) => { release = r; });
    const shapes = { "tall.png": [1206, 1370], "wide.png": [1600, 900], "small.png": [120, 90] };
    await page.route("**/slow/*.png", async (route) => {
      await gate;
      const name = route.request().url().split("/").pop();
      const [w, h] = shapes[name];
      await route.fulfill({ status: 200, contentType: "image/png", body: solidPng(w, h) });
    });
    await page.goto(`${baseUrl}/index.html?demo=none&platform=ios&theme=${scheme}`);
    await page.waitForFunction(() => window.SwarmChat);
    const items = [];
    Object.entries(shapes).forEach(([name, [w, h]], i) => {
      items.push({ id: `u${i}`, ord: i * 2 + 1, kind: "user", ts: 1795660000 + i * 20, text: `图 ${name}`,
        media: [{ id: `m${i}`, name, mime: "image/png", url: `slow/${name}`, thumbUrl: `slow/${name}`, w, h }] });
      items.push({ id: `a${i}`, ord: i * 2 + 2, kind: "agent", ts: 1795660010 + i * 20, text: "收到。".repeat(30) });
    });
    await page.evaluate((m) => window.SwarmChat.receive(m),
      { type: "setSession", sessionId: "img", title: "T", state: "idle", items });
    await page.waitForTimeout(400);
    const measure = () => page.evaluate(() => ({
      height: document.documentElement.scrollHeight,
      tiles: [...document.querySelectorAll(".user-media-tile")].map((t) => {
        const r = t.getBoundingClientRect();
        return [Math.round(r.width), Math.round(r.height)];
      }),
      loaded: [...document.querySelectorAll(".user-media-tile img")].filter((i) => i.complete && i.naturalWidth > 0).length,
    }));
    const before = await measure();
    assert(before.loaded === 0, `pictures must still be loading for this test (${before.loaded})`);
    release();
    await page.waitForFunction(() => [...document.querySelectorAll(".user-media-tile img")].every((i) => i.complete && i.naturalWidth > 0));
    await page.waitForTimeout(200);
    const after = await measure();
    assert(JSON.stringify(before.tiles) === JSON.stringify([[229, 260], [280, 158], [120, 90]]),
      `boxes take the picture's shape before it loads: ${JSON.stringify(before.tiles)}`);
    assert(JSON.stringify(before.tiles) === JSON.stringify(after.tiles),
      `boxes keep their size when the picture comes: ${JSON.stringify(before.tiles)} -> ${JSON.stringify(after.tiles)}`);
    assert(before.height === after.height, `the conversation keeps its length: ${before.height} -> ${after.height}`);
    if (outDir) await page.screenshot({ path: path.join(outDir, `image-box-${scheme}.png`) });
    await page.close();
  }
  console.log("image box test: PASSED (sized before loading, same length after)");
}


test("transcript drops follow the draft through promotion but never switch chats @gate", async ({ page }) => {
  await page.goto("/index.html?demo=chat&platform=mac");
  await page.waitForFunction(() => Boolean(window.SwarmChat));
  await page.evaluate(async () => {
    // Observe actual FileReader completion so a late rejected drop cannot evade the assertion.
    const reads: Promise<void>[] = [];
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (file) {
      reads.push(new Promise(resolve => this.addEventListener("loadend", () => resolve(), { once: true })));
      return read.call(this, file);
    };
    const open = (sessionId, draftId, promotedFrom?) =>
      window.SwarmChat.receive({ type: "setSession", sessionId, draftId, promotedFrom, items: [] });
    const drop = (name) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["hello"], name, { type: "text/plain" }));
      window.dispatchEvent(new DragEvent("drop", { dataTransfer, cancelable: true }));
    };
    window.__swarmSent = [];
    open("a", "first");
    drop("old.txt");
    open("b", "second");
    drop("promoted.txt");
    open("c", "second", "b");
    drop("current.txt");
    await Promise.all(reads);
    FileReader.prototype.readAsDataURL = read;
  });
  await page.waitForFunction(() => window.__swarmSent.filter(m => m.action === "composerFiles").length >= 2);
  const files = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerFiles")
    .map(m => [m.files[0].name, m.draftId]).sort());
  assert(JSON.stringify(files) === JSON.stringify([["current.txt", "second"], ["promoted.txt", "second"]]), JSON.stringify(files));
});

test("selection quote pill anchors tightly across list/code, boundaries, scroll, reverse drag, and dock flip @gate", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto("/index.html?demo=none&platform=mac", { waitUntil: "networkidle" });
  await page.waitForFunction(() => Boolean(window.SwarmChat));

  const listMarkdown = [
    "- First bullet with `wave20a-20e` and `rew > 0` metrics wrapping across several lines so it sits well above the selected list items (total 1,497 items, about 1,400–1,450 after filtering).",
    "- `hs300` 282 benchmark pass: added 258 hard tasks (`rew > 0`, including 174 at `>= 0.5` and 154 at `>= 0.6`), all trajectories exportable.",
    "- `hs30` smoke control group: added 28 hard tasks (`rew > 0`).",
    "- Newly launched `hs500`, `hs2000`, `hs4000` currently feed Gemini distillation directly, without DS-1214 trajectories yet.",
  ].join("\n");

  const filler = Array.from({ length: 10 }, (_, i) => ({
    id: `pad-top-${i}`,
    ord: i + 1,
    kind: i % 2 ? "agent" : "user",
    text: `Earlier context message ${i + 1} with enough content to push the list bubble well below scrollY=0 for scrolled selection testing.`,
  }));
  const tail = Array.from({ length: 24 }, (_, i) => ({
    id: `pad-bot-${i}`,
    ord: 30 + i,
    kind: "agent",
    text: `Trailing message ${i + 1} so the list bubble can scroll cleanly near both the top bar and the bottom composer dock.`,
  }));

  await page.evaluate(({ filler, listMarkdown, tail }) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "sel-pos-regression",
      state: "idle",
      items: [
        ...filler,
        { id: "list-msg", ord: 20, kind: "agent", headId: "list-cluster", text: listMarkdown },
        { id: "list-next", ord: 21, kind: "agent", headId: "list-cluster", text: "Tightly stacked sibling bubble directly below the list bubble (4px gap)." },
        ...tail,
      ],
    });
    window.SwarmChat.receive({ type: "dock", height: 76, keyboard: 0, panel: [100, 700, 60] });
  }, { filler, listMarkdown, tail });

  await page.waitForSelector('[data-block-id="list-msg"] li', { timeout: 3000 });
  await page.evaluate(async () => {
    const slots = [...document.querySelectorAll("[data-block-id]")];
    await Promise.allSettled(slots.flatMap((el) => el.getAnimations({ subtree: true }).map((a) => a.finished)));
    window.dispatchEvent(new Event("wheel"));
  });

  const settlePill = async () => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForSelector("#selection-reply.visible", { timeout: 3000 });
    return page.evaluate(async () => {
      const pill = document.getElementById("selection-reply") as HTMLElement;
      await Promise.allSettled(pill.getAnimations().map((a) => a.finished));
      const r = pill.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    });
  };

  // Scroll down so window.scrollY > 300 and list-msg sits in the upper-middle viewport.
  const scrollY = await page.evaluate(async () => {
    const b = document.querySelector('[data-block-id="list-msg"]') as HTMLElement;
    window.dispatchEvent(new Event("wheel"));
    b.scrollIntoView({ block: "center" });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return window.scrollY;
  });
  assert(scrollY > 300, `Expected scrolled transcript (scrollY > 300), got ${scrollY}`);

  // 1. WebKit bullet-margin start: start=(li[0] lastText, length) -> end=(li[3] lastText, 38)
  // Collapsed boundary caret on li[0] must NOT drag the V2-B orb up onto li[0]; it must sit
  // cleanly 6px above li[1]'s first selected line at its left edge.
  const boundaryCase = await page.evaluate(() => {
    const lis = [...document.querySelectorAll('[data-block-id="list-msg"] li')];
    const firstText = (el: Element) => document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Text;
    const lastText = (el: Element) => {
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n: Node | null;
      let last: Text | null = null;
      while ((n = w.nextNode())) last = n as Text;
      return last!;
    };
    const a = lastText(lis[0]);
    const b = lastText(lis[3]);
    const r = document.createRange();
    r.setStart(a, a.length);
    r.setEnd(b, Math.min(38, b.length));
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    const startSub = document.createRange();
    startSub.setStart(firstText(lis[1]), 0);
    startSub.setEnd(firstText(lis[1]), firstText(lis[1]).length);
    const firstLine = [...startSub.getClientRects()].filter((x) => x.width > 0.5 && x.height > 4)[0];
    return {
      li0Top: lis[0].getBoundingClientRect().top,
      li1Top: Math.min(lis[1].getBoundingClientRect().top, firstLine.top),
      firstLineLeft: Math.min(lis[1].getBoundingClientRect().left, firstLine.left),
    };
  });
  const pill1 = await settlePill();
  assert(
    Math.abs(pill1.bottom - (boundaryCase.li1Top - 6)) <= 3 &&
      pill1.top >= boundaryCase.li0Top - 4 &&
      Math.abs(pill1.left - boundaryCase.firstLineLeft) <= 6,
    `WebKit boundary-start V2-B orb drifted away from li[1] top-left edge: pill=${JSON.stringify(pill1)} expected=${JSON.stringify(boundaryCase)}`,
  );

  // 2. Triple-click / end-boundary: start=(li[1] firstText, 0) -> end=(li[2] firstText, 0)
  // Orb must anchor 6px above li[1]'s top-left edge (never drifting down to li[2]).
  const endBoundaryCase = await page.evaluate(() => {
    const lis = [...document.querySelectorAll('[data-block-id="list-msg"] li')];
    const firstText = (el: Element) => document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Text;
    const r = document.createRange();
    r.setStart(firstText(lis[1]), 0);
    r.setEnd(firstText(lis[2]), 0);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    const firstSub = document.createRange();
    firstSub.setStart(firstText(lis[1]), 0);
    firstSub.setEnd(firstText(lis[1]), firstText(lis[1]).length);
    const firstLine = [...firstSub.getClientRects()].filter((x) => x.width > 0.5 && x.height > 4)[0];
    return {
      li1FirstTop: Math.min(lis[1].getBoundingClientRect().top, firstLine.top),
      li1FirstLeft: firstLine.left,
      li2Top: lis[2].getBoundingClientRect().top,
    };
  });
  const pill2 = await settlePill();
  assert(
    Math.abs(pill2.bottom - (endBoundaryCase.li1FirstTop - 6)) <= 3 &&
      pill2.bottom < endBoundaryCase.li2Top &&
      Math.abs(pill2.left - endBoundaryCase.li1FirstLeft) <= 4,
    `End-boundary selection orb must hug li[1] top-left edge: pill=${JSON.stringify(pill2)} expected=${JSON.stringify(endBoundaryCase)}`,
  );

  // 3. Near-bottom composer dock flip with WebKit boundary start:
  // Scroll so li[3] sits right above the composer dock -> pill must flip cleanly 6px above li[1]
  // (never 2-3 lines higher onto li[0]).
  const dockFlipCase = await page.evaluate(async () => {
    const lis = [...document.querySelectorAll('[data-block-id="list-msg"] li')];
    const dockTop = document.getElementById("composer-dock")!.getBoundingClientRect().top;
    const li3Bottom = lis[3].getBoundingClientRect().bottom;
    window.dispatchEvent(new Event("wheel"));
    window.scrollBy(0, li3Bottom - (dockTop - 16));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const lastText = (el: Element) => {
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n: Node | null;
      let last: Text | null = null;
      while ((n = w.nextNode())) last = n as Text;
      return last!;
    };
    const firstText = (el: Element) => document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Text;
    const a = lastText(lis[0]);
    const b = lastText(lis[3]);
    const r = document.createRange();
    r.setStart(a, a.length);
    r.setEnd(b, Math.min(38, b.length));
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    const firstSub = document.createRange();
    firstSub.setStart(firstText(lis[1]), 0);
    firstSub.setEnd(firstText(lis[1]), firstText(lis[1]).length);
    const li1FirstRect = [...firstSub.getClientRects()].filter((x) => x.width > 0.5 && x.height > 4)[0];
    return {
      dockTop,
      li1Top: Math.min(lis[1].getBoundingClientRect().top, li1FirstRect.top),
      li0Top: lis[0].getBoundingClientRect().top,
    };
  });
  const pill3 = await settlePill();
  assert(
    pill3.bottom <= dockFlipCase.li1Top - 4 &&
      pill3.bottom >= dockFlipCase.li1Top - 12 &&
      pill3.top >= dockFlipCase.li0Top &&
      pill3.bottom <= dockFlipCase.dockTop,
    `Near-dock flipped pill must sit 6px directly above li[1], not 2-3 lines higher: pill=${JSON.stringify(pill3)} expected=${JSON.stringify(dockFlipCase)}`,
  );

  // 4. Near-top viewport selection: pill anchors cleanly below the line and stays in view.
  const nearTopCase = await page.evaluate(async () => {
    const li1 = document.querySelectorAll('[data-block-id="list-msg"] li')[1] as HTMLElement;
    window.dispatchEvent(new Event("wheel"));
    window.scrollBy(0, li1.getBoundingClientRect().top - 22);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const r = document.createRange();
    r.selectNodeContents(li1);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    return { li1Top: li1.getBoundingClientRect().top, li1Bottom: li1.getBoundingClientRect().bottom };
  });
  const pill4 = await settlePill();
  assert(
    nearTopCase.li1Top < 60 &&
      pill4.top >= nearTopCase.li1Bottom &&
      pill4.top <= nearTopCase.li1Bottom + 10,
    `Near-top selection pill must anchor directly below li[1]: pill=${JSON.stringify(pill4)} expected=${JSON.stringify(nearTopCase)}`,
  );

  // 5. Reverse mouse drag (from li[3] UP to li[1]) + dragstart recovery:
  // First verify dragstart never leaves isPointerSelecting stuck.
  await page.evaluate(async () => {
    const b = document.querySelector('[data-block-id="list-msg"]') as HTMLElement;
    window.dispatchEvent(new Event("wheel"));
    b.scrollIntoView({ block: "start" });
    window.scrollBy(0, -40);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    b.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 200, clientY: 200 }));
    document.dispatchEvent(new Event("dragstart", { bubbles: true }));
  });
  const reverseBoxes = await page.evaluate(() => {
    const lis = [...document.querySelectorAll('[data-block-id="list-msg"] li')];
    return [lis[1].getBoundingClientRect(), lis[3].getBoundingClientRect()].map((r) => ({
      top: r.top, bottom: r.bottom, left: r.left, right: r.right,
    }));
  });
  await page.mouse.move(reverseBoxes[1].left + 220, reverseBoxes[1].bottom - 6);
  await page.mouse.down();
  await page.mouse.move(reverseBoxes[0].left + 6, reverseBoxes[0].top + 6, { steps: 10 });
  await page.mouse.up();
  const pill5 = await settlePill();
  assert(
    pill5.bottom <= reverseBoxes[0].top + 4 && pill5.bottom >= reverseBoxes[0].top - 16,
    `Reverse upward drag must still show orb tightly at top-left edge of li[1]: pill=${JSON.stringify(pill5)} li1=${JSON.stringify(reverseBoxes[0])}`,
  );
});

test("selection pill hides on horizontal table scroll, stays hidden when clipped out, and tracks viewport/dock round-trips @gate", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 640 });
  await page.goto("/index.html?demo=none&platform=mac", { waitUntil: "networkidle" });
  await page.waitForFunction(() => Boolean(window.SwarmChat));

  const cols = Array.from({ length: 18 }, (_, i) => `Col${i}`);
  const header = `| ${cols.join(" | ")} |`;
  const sep = `| ${cols.map(() => "---").join(" | ")} |`;
  const row = `| ${cols.map((_, i) => `Column${i}value`).join(" | ")} |`;
  const tableMd = `${header}\n${sep}\n${row}`;

  const filler = Array.from({ length: 6 }, (_, i) => ({
    id: `rt-pad-${i}`,
    ord: i + 1,
    kind: i % 2 ? "agent" : "user",
    text: `Spacer paragraph ${i + 1} to position the table and target message in the lower half of a 700x640 viewport.`,
  }));

  const belowFiller = Array.from({ length: 8 }, (_, i) => ({
    id: `rt-bot-${i}`,
    ord: 30 + i,
    kind: "agent",
    text: `Trailing spacer ${i + 1} so dock-target stays away from the bottom edge and off-screen when height shrinks to 390px.`,
  }));

  await page.evaluate(({ filler, tableMd, belowFiller }) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "sel-scroll-dock-rt",
      state: "idle",
      items: [
        { id: "wide-table-msg", ord: 0, kind: "agent", text: tableMd },
        ...filler,
        { id: "dock-target", ord: 20, kind: "agent", text: "Target sentence for viewport shrink-restore and standalone dock height change verification." },
        ...belowFiller,
      ],
    });
    window.SwarmChat.receive({ type: "dock", height: 70, keyboard: 0, panel: [10, 680, 60] });
  }, { filler, tableMd, belowFiller });

  await page.waitForSelector('[data-block-id="wide-table-msg"] .md-table-wrap td', { timeout: 3000 });
  await page.evaluate(async () => {
    const slots = [...document.querySelectorAll("[data-block-id]")];
    await Promise.allSettled(slots.flatMap((el) => el.getAnimations({ subtree: true }).map((a) => a.finished)));
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    document.querySelector('[data-block-id="wide-table-msg"]')!.scrollIntoView({ block: "start" });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  const settlePill = async () => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForSelector("#selection-reply.visible", { timeout: 3000 });
    return page.evaluate(async () => {
      const pill = document.getElementById("selection-reply") as HTMLElement;
      await Promise.allSettled(pill.getAnimations().map((a) => a.finished));
      const r = pill.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    });
  };

  // 1. Horizontal scroll inside .md-table-wrap hides the pill immediately, and once the selected
  // cell scrolls completely past the left clip edge, even selectionchange + swarm:viewport must
  // keep the pill hidden (never clamp an unclipped off-screen rect to left=12).
  const cellBox = await page.evaluate(() => {
    const td = document.querySelectorAll('[data-block-id="wide-table-msg"] tbody td')[4] as HTMLElement;
    const r = td.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right };
  });
  await page.mouse.dblclick(cellBox.x, cellBox.y);
  const tablePill = await settlePill();
  assert(tablePill.left < cellBox.right && tablePill.right > cellBox.left,
    `Table selection pill should align with Column4value: pill=${JSON.stringify(tablePill)} cell=${JSON.stringify(cellBox)}`);

  await page.mouse.move(cellBox.x, cellBox.y);
  await page.mouse.wheel(320, 0);
  // Wait for the browser to commit the compositor wheel scroll and fire its scroll event
  // (on macOS Chromium under parallel load, wheel commits can take > 80ms).
  await page.waitForFunction(() => {
    const wrap = document.querySelector('[data-block-id="wide-table-msg"] .md-table-wrap') as HTMLElement | null;
    return Boolean(wrap && wrap.scrollLeft > 0);
  }, null, { timeout: 3000 });
  const afterScroll1 = await page.evaluate(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const wrap = document.querySelector('[data-block-id="wide-table-msg"] .md-table-wrap') as HTMLElement;
    return { scrollLeft: wrap.scrollLeft, hidden: document.getElementById("selection-reply")!.hidden };
  });
  assert(afterScroll1.scrollLeft > 0 && afterScroll1.hidden,
    `Horizontal table scroll must hide the floating pill immediately: ${JSON.stringify(afterScroll1)}`);

  await page.mouse.wheel(500, 0);
  await page.waitForFunction(() => {
    const wrap = document.querySelector('[data-block-id="wide-table-msg"] .md-table-wrap') as HTMLElement | null;
    const td = document.querySelectorAll('[data-block-id="wide-table-msg"] tbody td')[4] as HTMLElement | undefined;
    return Boolean(wrap && td && td.getBoundingClientRect().right <= wrap.getBoundingClientRect().left + 1);
  }, null, { timeout: 3000 });
  const afterClipOut = await page.evaluate(async () => {
    const wrap = document.querySelector('[data-block-id="wide-table-msg"] .md-table-wrap') as HTMLElement;
    const td = document.querySelectorAll('[data-block-id="wide-table-msg"] tbody td')[4] as HTMLElement;
    document.dispatchEvent(new Event("selectionchange"));
    window.dispatchEvent(new Event("swarm:viewport"));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      cellRight: td.getBoundingClientRect().right,
      wrapLeft: wrap.getBoundingClientRect().left,
      hidden: document.getElementById("selection-reply")!.hidden,
    };
  });
  assert(afterClipOut.cellRight <= afterClipOut.wrapLeft + 1 && afterClipOut.hidden,
    `Clipped-out horizontal selection must stay hidden after selectionchange/swarm:viewport: ${JSON.stringify(afterClipOut)}`);

  const waitViewportSize = async (w: number, h: number) => {
    await page.setViewportSize({ width: w, height: h });
    // On macOS Chromium headless, setViewportSize updates innerHeight before BeginMainFrame
    // dispatches resize / ResizeObserver (--vp-w / --vp-h); wait for viewport.js to observe it
    // and two RAFs for gestures' scheduled selection sync.
    await page.waitForFunction(({ w, h }) => {
      const cs = getComputedStyle(document.documentElement);
      return Math.round(parseFloat(cs.getPropertyValue("--vp-w"))) === w &&
        Math.round(parseFloat(cs.getPropertyValue("--vp-h"))) === h;
    }, { w, h }, { timeout: 3000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  };

  // 2. Viewport shrink -> restore (640 -> 390 -> 640): pill hides while selection is off-screen
  // and recovers cleanly when viewport restores, while active window scroll stays dismissed.
  const targetBox = await page.evaluate(async () => {
    const p = document.querySelector('[data-block-id="dock-target"] p') as HTMLElement;
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    window.scrollBy(0, p.getBoundingClientRect().top - 435);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const r = document.createRange();
    r.selectNodeContents(p);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    const b = p.getBoundingClientRect();
    return { top: b.top, bottom: b.bottom };
  });
  assert(targetBox.top > 400 && targetBox.bottom < 540, `Expected target in lower viewport: ${JSON.stringify(targetBox)}`);
  await settlePill();

  await waitViewportSize(700, 390);
  const shrunkHidden = await page.evaluate(() => document.getElementById("selection-reply")!.hidden);
  assert(shrunkHidden, "Pill must hide when viewport shrinks above selection");

  await waitViewportSize(700, 640);
  const restoredPill = await settlePill();
  assert(restoredPill.bottom <= targetBox.top && restoredPill.bottom >= targetBox.top - 12,
    `Orb must recover cleanly at top-left edge after viewport height restores: pill=${JSON.stringify(restoredPill)} target=${JSON.stringify(targetBox)}`);

  // 3. Standalone dock expansion (height 70 -> 161 without viewport resize) keeps orb clear of dock.
  await page.evaluate(async () => {
    window.SwarmChat.receive({ type: "dock", height: 161, keyboard: 0, panel: [10, 680, 151] });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const dockRaised = await page.evaluate(async () => {
    const pill = document.getElementById("selection-reply") as HTMLElement;
    await Promise.allSettled(pill.getAnimations().map((a) => a.finished));
    const p = document.querySelector('[data-block-id="dock-target"] p') as HTMLElement;
    return {
      hidden: pill.hidden,
      pill: pill.getBoundingClientRect().toJSON(),
      text: p.getBoundingClientRect().toJSON(),
      dockTop: document.getElementById("composer-dock")!.getBoundingClientRect().top,
    };
  });
  assert(!dockRaised.hidden && dockRaised.pill.bottom <= dockRaised.text.top - 2 && dockRaised.pill.bottom <= dockRaised.dockTop,
    `Standalone dock growth must keep orb above selection clear of dock: ${JSON.stringify(dockRaised)}`);

  await page.evaluate(async () => {
    window.SwarmChat.receive({ type: "dock", height: 70, keyboard: 0, panel: [10, 680, 60] });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const dockRestored = await settlePill();
  assert(dockRestored.bottom <= dockRaised.text.top && dockRestored.bottom >= dockRaised.text.top - 12,
    `Shrinking dock back keeps orb anchored at top-left edge: ${JSON.stringify(dockRestored)} text=${JSON.stringify(dockRaised.text)}`);

  // 4. Width reflow round-trip (700 -> 380 -> 700, height fixed): reflow-induced document scroll
  // must NOT suppress the pill; pill tracks the visible selection and Copy remains clickable.
  await page.evaluate(() => {
    const wrapping = Array.from({ length: 11 }, (_, i) => ({
      id: `wrap-top-${i}`,
      ord: i + 1,
      kind: "agent",
      text: `Short wrapping line ${i + 1} that stays one line at 700px and wraps at 380px.`,
    }));
    const after = Array.from({ length: 10 }, (_, i) => ({
      id: `wrap-bot-${i}`,
      ord: 30 + i,
      kind: "agent",
      text: `Trailing filler ${i + 1} below the target phrase so the page remains scrollable at every width.`,
    }));
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "sel-width-reflow",
      state: "idle",
      items: [
        ...wrapping,
        { id: "short-target", ord: 20, kind: "agent", text: "A short target phrase" },
        ...after,
      ],
    });
    window.SwarmChat.receive({ type: "dock", height: 70, keyboard: 0, panel: [10, 680, 60] });
  });
  await page.waitForSelector('[data-block-id="short-target"] p', { timeout: 3000 });
  await page.evaluate(async () => {
    const slots = [...document.querySelectorAll("[data-block-id]")];
    await Promise.allSettled(slots.flatMap((el) => el.getAnimations({ subtree: true }).map((a) => a.finished)));
    const p = document.querySelector('[data-block-id="short-target"] p') as HTMLElement;
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    window.scrollBy(0, p.getBoundingClientRect().top - 220);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  // Wait past the 300ms reader-scroll window so subsequent reflow scroll is strictly layout-driven.
  await page.waitForTimeout(400);
  const shortWordPos = await page.evaluate(() => {
    const p = document.querySelector('[data-block-id="short-target"] p') as HTMLElement;
    const tn = p.firstChild as Text;
    const idx = (tn.data || "").indexOf("short");
    const r = document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + 5);
    const b = r.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  });
  await page.mouse.dblclick(shortWordPos.x, shortWordPos.y);
  await settlePill();

  for (const w of [380, 700]) {
    await waitViewportSize(w, 640);
    const reflowPill = await settlePill();
    const selRect = await page.evaluate(() => {
      const p = document.querySelector('[data-block-id="short-target"] p') as HTMLElement;
      const tn = p.firstChild as Text;
      const idx = (tn.data || "").indexOf("short");
      const r = document.createRange();
      r.setStart(tn, idx);
      r.setEnd(tn, idx + 5);
      return r.getBoundingClientRect().toJSON();
    });
    assert(
      Math.abs(reflowPill.bottom - (selRect.top - 8)) <= 3,
      `Width resize to ${w}px must keep Reply capsule anchored above visible selection: pill=${JSON.stringify(reflowPill)} sel=${JSON.stringify(selRect)}`,
    );
  }
  await page.keyboard.press("ControlOrMeta+c");
  const reflowCopied = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "copyText").map((m) => m.text));
  assert(reflowCopied.length === 1 && reflowCopied[0].trim() === "short",
    `Cmd+C copy after width reflow must copy "short": ${JSON.stringify(reflowCopied)}`);

  // 5. Active user scroll dismisses the pill and viewport resize must NOT resurrect it.
  await page.evaluate(async () => {
    window.dispatchEvent(new Event("wheel"));
    window.scrollBy(0, -10);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await waitViewportSize(700, 620);
  const staysHiddenAfterScroll = await page.evaluate(() => document.getElementById("selection-reply")!.hidden);
  assert(staysHiddenAfterScroll, "Viewport resize must not resurrect a pill dismissed by active user scroll");
});
