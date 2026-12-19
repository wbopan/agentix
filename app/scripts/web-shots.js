#!/usr/bin/env node
// Renders Swarm WebKit pages (app/Swarm/Web) with demo snapshots
// in light/dark across iPhone and Mac widths, and runs automated interaction
// tests (the page under the native composer and keyboard via `dock`, fold persistence across
// incremental patch, sticky bottom scroll, and paced streaming text with a smooth bottom follow
// on iPhone and iPad widths, and TeX math). The composer itself is native (Composer.swift).
//
//   node app/scripts/web-shots.js [output-dir]
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

function loadPlaywright() {
  try {
    return require("playwright");
  } catch (_) {}
  for (const dir of ["/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules", "/tmp/pw/node_modules"]) {
    const candidate = path.join(dir, "playwright");
    if (fs.existsSync(candidate)) return require(candidate);
  }
  const npxRoot = path.join(os.homedir(), ".npm", "_npx");
  if (fs.existsSync(npxRoot)) {
    for (const entry of fs.readdirSync(npxRoot)) {
      const candidate = path.join(npxRoot, entry, "node_modules", "playwright");
      if (fs.existsSync(candidate)) return require(candidate);
    }
  }
  throw new Error("playwright module not found (set NODE_PATH or install playwright)");
}

const playwright = loadPlaywright();
const { chromium } = playwright;

const webRoot = path.resolve(__dirname, "../Swarm/Web");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
      const file = path.resolve(webRoot, pathname.replace(/^\/+/, ""));
      if (!file.startsWith(webRoot) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404).end("Not found");
        return;
      }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function assert(cond, message) {
  if (!cond) throw new Error(`Assertion failed: ${message}`);
}

// The app's WKWebView has no CSS scroll anchoring; Chromium does, and would silently correct every
// jump the page itself causes. Scroll tests run without it.
async function webkitPage(browser, options) {
  const page = await browser.newPage(options);
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "* { overflow-anchor: none !important; }";
      document.head.appendChild(style);
    });
  });
  return page;
}

// The composer is native (Composer.swift): the app tells the page how much of its foot the composer
// covers (`dock`), and the page reports what the composer shows (`composerState`). These stand in
// for the app. `panel` defaults to a 16 pt inset column across the window.
async function sendDock(page, opts = {}) {
  await page.evaluate((o) => {
    const msg = Object.assign({ type: "dock", height: 120, keyboard: 0 }, o);
    if (!msg.panel) msg.panel = [16, innerWidth - 32, 112];
    window.SwarmChat.receive(msg);
  }, opts);
}
async function sendCommand(page, name, payload) {
  await page.evaluate(({ name, payload }) => window.SwarmChat.receive({ type: "command", name, payload }), { name, payload });
}
// The page posts `composerState` only when it changes, so a test that empties __swarmSent would lose
// it: every page remembers the latest one in window.__composerState (`probeComposer`).
function composerProbe() {
  const watch = (arr) => {
    if (!Array.isArray(arr) || arr.__probe) return arr;
    const push = arr.push;
    Object.defineProperty(arr, "__probe", { value: true });
    arr.push = function (...items) {
      for (const m of items) if (m && m.action === "composerState") window.__composerState = m;
      return push.apply(this, items);
    };
    return arr;
  };
  let sent;
  Object.defineProperty(window, "__swarmSent", { configurable: true, get: () => sent, set: (v) => { sent = watch(v); } });
}
function probeComposer(browser) {
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...a) => { const p = await newPage(...a); await p.addInitScript(composerProbe); return p; };
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...a) => { const c = await newContext(...a); await c.addInitScript(composerProbe); return c; };
  return browser;
}
// The latest `composerState` the page posted (null before the first one).
async function composerState(page) {
  return page.evaluate(() => window.__composerState || null);
}
// The composer's top edge in page coordinates, as the dock message placed it.
async function dockTop(page) {
  return page.evaluate(() => innerHeight - window.SwarmChat.getState().dock.covers);
}

async function runScreenshots(browser, baseUrl, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const cases = [
    { name: "chat-mac", demo: "chat", platform: "mac", width: 980, height: 820 },
    { name: "chat-iphone", demo: "chat", platform: "ios", width: 393, height: 852 },
    { name: "streaming-mac", demo: "streaming", platform: "mac", width: 980, height: 760 },
    { name: "home-mac", demo: "home", platform: "mac", width: 980, height: 760 },
    { name: "home-iphone", demo: "home", platform: "ios", width: 393, height: 852 },
  ];

  const errors = [];
  for (const c of cases) {
    for (const scheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width: c.width, height: c.height },
        colorScheme: scheme,
        deviceScaleFactor: 2,
      });
      page.on("pageerror", (e) => errors.push(`${c.name}-${scheme}: pageerror ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`${c.name}-${scheme}: console.error ${m.text()}`);
      });

      await page.goto(`${baseUrl}/index.html?demo=${c.demo}&platform=${c.platform}`, { waitUntil: "networkidle" });
      await sendDock(page);
      await page.waitForTimeout(250);

      // Ensure no horizontal page overflow
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert(!overflow, `${c.name}-${scheme} horizontal overflow`);

      const file = path.join(outDir, `${c.name}-${scheme}.png`);
      await page.screenshot({ path: file });
      console.log("wrote", file);
      await page.close();
    }
  }

  // Dedicated quote-reply showcase shots (floating Reply pill + quoted bubble; the quote goes to the native composer)
  for (const scheme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 980, height: 820 },
      colorScheme: scheme,
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (e) => errors.push(`quote-reply-${scheme}: pageerror ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`quote-reply-${scheme}: console.error ${m.text()}`);
    });
    await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
    await sendDock(page);
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      window.SwarmChat.receive({
        type: "patch",
        sessionId: "demo-chat-1",
        upsert: [{
          id: "s-demo-quote",
          ord: 99,
          kind: "user",
          text: "> Private Liquid Glass switch with @supports fallback\n\nLooks crisp, let's ship this in build 13.",
        }],
      });
    });
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      window.SwarmChat.receive({
        type: "command",
        name: "replySelection",
        payload: "Everything inside the main column now scrolls on WKWebView.scrollView, allowing the native Liquid Glass header to sample real content.",
      });
    });
    await page.waitForFunction(() => (window.__swarmSent || []).some((m) => m.action === "composerQuote" && m.focus &&
      m.text.startsWith("Everything inside the main column")), null, { timeout: 3000 });
    await page.waitForTimeout(120);
    // The chat stays pinned to the bottom, so quote text that is on screen.
    await page.evaluate(() => {
      const onScreen = (el) => { const r = el.getBoundingClientRect(); return r.top > 0 && r.bottom < window.innerHeight - 200; };
      const all = [...document.querySelectorAll(".agent-body li.task-item span:last-child, .agent-body p")];
      const target = all.reverse().find(onScreen) || all[0];
      if (target) {
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
      }
    });
    await page.waitForSelector("#selection-reply.visible", { timeout: 3000 });
    await page.waitForTimeout(180);
    const file = path.join(outDir, `quote-reply-mac-${scheme}.png`);
    await page.screenshot({ path: file });
    console.log("wrote", file);
    await page.close();
  }
  assert(errors.length === 0, `Errors during screenshots:\n${errors.join("\n")}`);
}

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
    return {
      bodySelect: body.userSelect,
      btnSelect: btn.userSelect,
      btnCursor: btn.cursor,
      agentSelect: agent.userSelect,
      agentCursor: agent.cursor,
      userSelect: user.userSelect,
      codeHeadSelect: codeHead.userSelect,
    };
  });
  assert(styles.bodySelect === "none", `body userSelect should be none (got ${styles.bodySelect})`);
  assert(styles.btnSelect === "none", `button userSelect should be none (got ${styles.btnSelect})`);
  assert(styles.btnCursor === "default", `button cursor should be default (got ${styles.btnCursor})`);
  assert(styles.agentSelect === "text", `agent-body userSelect should be text (got ${styles.agentSelect})`);
  assert(styles.agentCursor === "text", `agent-body cursor should be text (got ${styles.agentCursor})`);
  assert(styles.userSelect === "text", `user-text userSelect should be text (got ${styles.userSelect})`);
  assert(styles.codeHeadSelect === "none", `md-code-head userSelect should be none (got ${styles.codeHeadSelect})`);

  // 8. Selection floating Reply pill, quote to the composer, a sent quote's bubble, & right-click Reply
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(200);
  await page.evaluate(() => { window.__swarmSent = []; });

  // Select text inside a visible agent element (scroll as a reader first so Build 47 scroll anchoring keeps it in view)
  await page.evaluate(() => {
    const bodies = document.querySelectorAll(".agent-body");
    const p = bodies[bodies.length - 1].querySelector("p");
    window.dispatchEvent(new Event("wheel"));
    p.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(80);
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
  const pillBox = await page.locator("#selection-reply").boundingBox();
  assert(pillBox && pillBox.x >= 0 && pillBox.y >= 0 && pillBox.x + pillBox.width <= 980,
    `Selection Reply pill out of viewport: ${JSON.stringify(pillBox)}`);

  // Click floating Reply pill -> the quote goes to the composer (focused), the selection clears
  const quotes = () => page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "composerQuote"));
  await page.click("#selection-reply");
  const quoted = await quotes();
  assert(quoted.length === 1 && quoted[0].focus === true && /Liquid Glass/.test(quoted[0].text) && !quoted[0].text.startsWith(">"),
    `Expected the selection as one composerQuote, got ${JSON.stringify(quoted)}`);
  const selectionCollapsed = await page.evaluate(() => window.getSelection().isCollapsed);
  assert(selectionCollapsed, "Selection should clear after clicking Reply");

  // A sent quoted message -> the bubble shows it as typed: "> " lines kept, styled, no quote box
  const sentQuote = `> ${quoted[0].text.split("\n")[0]}\nLooks crisp!`;
  await page.evaluate((sentText) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "demo-chat-1",
      upsert: [{ id: "s-quoted-1", ord: 100, kind: "user", text: sentText }],
    });
  }, sentQuote);
  await page.waitForSelector(".block-user .md-src-quote", { timeout: 3000 });
  await page.waitForTimeout(100);
  const bubbleText = await page.locator(".block-user .user-text").last().textContent();
  assert(bubbleText.startsWith("> ") && bubbleText.includes("Liquid Glass") && /[^\n]\nLooks crisp!$/.test(bubbleText),
    `Expected the reply as typed in the bubble, got ${JSON.stringify(bubbleText)}`);

  // Right-click message bubble -> Liquid Glass context menu with Reply -> quotes what the message said
  await page.locator(".block-user .user-text").last().click({ button: "right" });
  await page.waitForSelector("#msg-context-menu:not([hidden])", { timeout: 3000 });
  await page.click('#msg-context-menu [data-ctx-action="reply"]');
  const ctxQuote = (await quotes()).at(-1);
  assert((await quotes()).length === 2 && ctxQuote.text === "Looks crisp!" && ctxQuote.focus === true,
    `Context menu Reply quoted the clicked message: ${JSON.stringify(ctxQuote)}`);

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

  // 11. A wide Markdown table stays a table: it fits the Mac's reading column; on an iPhone it
  // scrolls smoothly sideways inside its own box without collapsing any column, and the page
  // itself never scrolls sideways.
  const wideTable = "| 模型 | 总步数 | 重复遍数 | 强退率 | 单步风险 | 同题配对 | 备注 |\n|---|---:|---:|---:|---:|---|---|\n| 永竞 2ep（`417477`） | 641 | **2.0 遍** | **9.1%** (3/33) | 0.46 | `+0.032`（反超） | 这是一段很长的没有空格的中文备注说明文字用来验证窄屏下不会变成几百像素不换行的单行长条 |\n";
  for (const [platform, width, scrolls] of [["ios", 393, true], ["mac", 980, false]]) {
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
    if (scrolls) {
      assert(t.overflow > 0 && t.scrolledRight, `${platform} ${width}px: table scrolls cleanly to reveal last column ${JSON.stringify(t)}`);
      assert(t.lastCellW <= 265, `${platform} ${width}px: Chinese cell wraps instead of stretching (${t.lastCellW}px)`);
    } else assert(t.overflow <= 0, `${platform} ${width}px: table scrolls sideways by ${t.overflow}px`);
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

// Non-streaming atomic pop-in (the user 2026-12-18: token-by-token streaming text is retired):
// live in-flight chunks stay hidden behind the working capsule with zero `.text-in` spans,
// and the finished reply pops in intact while keeping the bottom scroll pinned.
async function runStreamingTest(browser, baseUrl, c) {
  const page = await browser.newPage({ viewport: { width: c.width, height: c.height }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console.error: ${m.text()}`); });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=${c.platform}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(200);

  const TEXT = "看了一下推送链路，现在改为整条原子弹出：\n\n## 改动\n\n- 去掉逐字流式文本\n- 工作过程交给紧凑胶囊\n\n| 文件 | 改动 |\n|---|---|\n| app.js | 原子弹入 |\n\n```js\nconst atomic = true;\n```\n\nShip it 🚀";
  const result = await page.evaluate(async (TEXT) => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    send({ state: "working", working: true, upsert: [{ id: "u899", ord: 899, kind: "user", text: "流式去掉后怎么出泡？" }] });
    await wait(150);
    send({ upsert: [{ id: "live900", ord: 900, kind: "agent", live: true, text: TEXT.slice(0, 40) }] });
    await wait(150);
    const hiddenWhileLive = !document.querySelector('[data-block-id="live900"]') && document.querySelectorAll(".text-in").length === 0;
    send({ state: "idle", working: false, remove: ["live900"], upsert: [{ id: "s900", ord: 900, kind: "agent", text: TEXT }] });
    await wait(450);
    const el = document.querySelector('[data-block-id="s900"] .agent-body');
    const tmp = document.createElement("div");
    tmp.innerHTML = window.SwarmMarkdown.render(TEXT);
    const norm = (s) => s.replace(/\s+/g, " ").trim();
    return {
      hiddenWhileLive,
      spans: document.querySelectorAll(".text-in").length,
      same: el ? norm(el.textContent) === norm(tmp.textContent) : false,
      bottomGap: document.documentElement.scrollHeight - window.innerHeight - window.scrollY,
    };
  }, TEXT);

  assert(result.hiddenWhileLive, `${c.name}: live streaming agent text must stay hidden while working`);
  assert(result.spans === 0, `${c.name}: retired streaming must create zero .text-in spans`);
  assert(result.same, `${c.name}: atomic final reply must match full Markdown render`);
  assert(Math.abs(result.bottomGap) <= 2, `${c.name}: not at bottom after atomic reply (gap ${result.bottomGap})`);
  assert(errors.length === 0, `Atomic reply test errors:\n${errors.join("\n")}`);
  await page.close();
}

// Both progress surfaces show the session checklist: the engine's own latest list, one flat run of steps.
async function runProgressTest(browser, baseUrl, outDir) {
  // panelWidth: the native composer's column, centred under the transcript.
  for (const [name, scheme, platform, width, cardWidth, panelWidth] of [
    ["light", "light", "ios", 393, 347, 347], ["dark", "dark", "ios", 393, 347, 347],
    ["ipad", "light", "ios", 834, 420, 700], ["mac", "dark", "mac", 1050, 390, 760],
  ]) {
    const page = await browser.newPage({ viewport: { width, height: 852 }, colorScheme: scheme, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    await page.goto(`${baseUrl}/index.html?demo=chat&platform=${platform}`, { waitUntil: "networkidle" });
    const panel = [(width - panelWidth) / 2, panelWidth, 112];
    await sendDock(page, { panel });
    await page.waitForTimeout(300);
    const r = await page.evaluate(async () => {
      const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
      const wait = (ms) => new Promise((res) => setTimeout(res, ms));
      const rows = () => [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")].map((x) => x.textContent.trim());
      const progress = (third) => ({ groups: [{ steps: [
        { id: "c0", title: "冻结 Core-80 原料", status: "completed" },
        { id: "c1", title: "合成 80 个环境，@synth 负责", status: "working" },
        { id: "c2", title: "基准跑分", status: third },
        { id: "c3", title: "人工抽检 20 个", status: "cancelled" },
        { id: "c4", title: "撰写结果报告", status: "pending" },
        { id: "c5", title: "发布", status: "pending" },
      ] }] });
      send({ state: "working", members: [
        { name: "synth", conversation: "c1", color: "#3b93f0", shape: "nuage", brief: "合成环境" },
      ], upsert: [
        { id: "u950", ord: 950, kind: "user", ts: Date.now() / 1000 - 65, text: "跑一遍 Core-80" },
        { id: "t951", ord: 951, kind: "tool", tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: "pytest core80", status: "done" } },
      ] });
      await wait(200);
      window.SwarmChat.receive({ type: "command", name: "toggleProgress" });
      const before = rows();
      send({ progress: progress("working") });
      await wait(400);
      const untouched = rows();
      await wait(2200);
      const shown = [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent);
      const more = document.querySelectorAll(".progress-more").length;
      const count = window.__composerState?.progress?.count;
      const sizes = [...new Set([...document.querySelectorAll(".live-area .live-card .progress-row .glyph")].map((g) => `${g.getBoundingClientRect().width}x${g.getBoundingClientRect().height}`))];
      const progFont = getComputedStyle(document.querySelector(".live-area .live-card .progress-row")).fontSize;
      const progRowH = Math.round(document.querySelector(".live-area .live-card .progress-row").getBoundingClientRect().height);
      const tall = document.querySelector(".live-area").getBoundingClientRect().height;
      document.querySelectorAll(".live-area .live-card .progress-row")[0].click();
      await wait(300);
      const tallAfter = document.querySelector(".live-area").getBoundingClientRect().height;
      window.__swarmSent = [];
      const head = (document.querySelector(".live-area .live-head-row:not(.leaving)") || {}).textContent?.trim() || "";
      const chips = [...document.querySelectorAll(".live-area .live-card .progress-row .progress-title .member-ref")].map((x) => x.textContent.trim());
      return { before, untouched, shown, more, count, head, chips, sizes, progFont, progRowH, tall, tallAfter };
    });
    await page.screenshot({ path: path.join(outDir, `progress-${name}.png`) });
    const layout = await page.evaluate((panel) => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      return { width: rect(".live-card").width, edge: rect(".live-card").right - (panel[0] + panel[1]) };
    }, panel);
    assert(layout.width === cardWidth && Math.abs(layout.edge) <= 1, name + " checklist layout " + JSON.stringify(layout));
    await page.locator(".progress-row .progress-title .member-ref").click({ timeout: 2000 });
    const actions = await page.evaluate(() => window.__swarmSent.filter(m => m.action.startsWith("open")).map(m => [m.action, m.sessionId]));
    assert(JSON.stringify(actions) === JSON.stringify([["openMember", "c1"]]), "An @id in a step title opens that agent: " + JSON.stringify(actions));
    const after = await page.evaluate(async () => {
      const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
      send({ progress: { groups: [{ steps: [{ id: "c0", title: "done", status: "completed" }] }] } });
      await new Promise((res) => setTimeout(res, 1500));
      return [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")].map((x) => x.textContent.trim());
    });
    assert(/pytest core80/.test(r.before[0]), `the turn's step shows in the floating card: ${JSON.stringify(r.before)}`);
    assert(r.untouched.length === 6 && /Core-80 原料/.test(r.untouched[0]), "Progress is visible before the tool transcript arrives");
    assert(JSON.stringify(r.shown) === JSON.stringify(["冻结 Core-80 原料", "合成 80 个环境，synth 负责", "基准跑分", "人工抽检 20 个", "撰写结果报告", "发布"]),
      "All rows in order: " + JSON.stringify(r.shown));
    assert(JSON.stringify(r.chips) === JSON.stringify(["synth"]), "The @id in a title is an agent chip: " + JSON.stringify(r.chips));
    assert(!r.more && r.count === "1/5", "Count excludes cancelled rows: " + JSON.stringify(r));
    assert(r.sizes.length === 1 && r.sizes[0] === "16x16", `every state mark is one size: ${r.sizes}`);
    assert(r.progFont === (platform === "mac" ? "14px" : "16px") && r.progRowH === (platform === "mac" ? 30 : 36), `shared progress metrics: ${r.progFont} / ${r.progRowH}`);
    assert(r.tall === r.tallAfter, `a step does not open in the conversation, the card keeps its height: ${r.tall} ${r.tallAfter}`);
    assert(r.head.length > 0, `the avatar's head row stays populated above the progress card: ${r.head}`);
    assert(after.length === 1 && /done/.test(after[0]), `a progress with every step done still shows in the card below: ${JSON.stringify(after)}`);
    // A long list scrolls, and a status change keeps the scroll position.
    const change = async (status) => {
      await page.evaluate((status) => {
        const steps = Array.from({ length: 21 }, (_, i) => ({ id: "c" + i, title: "Queued " + i, status: "pending" }));
        steps[20].status = status;
        window.SwarmChat.receive({ type: "patch", sessionId: "demo-chat-1", progress: { groups: [{ steps }] } });
      }, status);
      await page.waitForFunction(s => document.querySelectorAll(".live-card .progress-row")[20]?.classList.contains(s), status, { timeout: 2500 });
    };
    await change("pending");
    const card = page.locator(".live-card");
    assert(await card.locator(".progress-row").count() === 21, "Every step is a row");
    await card.evaluate(c => { c.scrollTop = c.scrollHeight; });
    const scroll = await card.evaluate(c => c.scrollTop);
    await change("working");
    assert(scroll > 0 && await card.evaluate(c => c.scrollTop) === scroll, "Live status updates preserve checklist scroll");
    await page.evaluate(() => window.SwarmChat.receive({ type: "setSession", sessionId: "other", working: true, state: "working",
      items: [{ id: "t", ord: 1, kind: "tool", tool: { name: "read_file", status: "running", icon: "description", act: ["Read", "Read"], detail: "other.js" } }] }));
    await page.waitForSelector(".live-row .live-detail", { state: "attached", timeout: 2500 });
    assert(!await page.locator(".progress-row").count(), "An unrelated conversation cannot inherit the checklist");
    assert(errors.length === 0, `progress test errors:\n${errors.join("\n")}`);
    await page.close();
  }
  console.log("progress test: PASSED");
}

// The live area: the agent's avatar and six lines beside and under it, newest at the top (on the
// avatar's line), one line per entry: a send phase, a tool step, or a thought paragraph shown by its
// **heading** or first sentence. Entries come in at a steady pace whatever the real gaps: a step
// every 3 s, a thought line 5 s. An answer shows at once, without waiting for what the area still
// had queued.
// A turn that fails before saying anything ends inside its card: the error is the newest line, in
// red, on the same card that showed the steps; no separate red line under it.
async function runFailureTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const rows = () => [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")];
    send({ state: "working", working: true, upsert: [{ id: "u960", ord: 960, kind: "user", ts: Date.now() / 1000 - 5, text: "Go on" }] });
    await wait(100);
    send({ upsert: [{ id: "t961", ord: 961, kind: "tool", ts: Date.now() / 1000, tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: "make", status: "running" } }] });
    await wait(1500);
    const card = document.querySelector("[data-slot='blocks'] > [data-block-id='live']");
    // A reply with no words yet does not make the card give way.
    send({ upsert: [{ id: "live961a", ord: 1.9e9, kind: "agent", live: true, text: " " }] });
    await wait(200);
    const heldForWords = Boolean(document.querySelector(".live-area:not(.rest)")) && rows().some((x) => x.textContent.includes("make"));
    send({ remove: ["live961a"] });
    await wait(100);
    send({ state: "idle", working: false, upsert: [{ id: "live962", ord: 2100000962, kind: "error", live: true, ts: Date.now() / 1000, text: "agy restarted" }] });
    await wait(3500);
    const after = document.querySelector("[data-slot='blocks'] > [data-block-id='live']");
    const head = document.querySelector(".live-area .live-head-row:not(.leaving)");
    return {
      same: Boolean(card && after === card),
      heldForWords,
      headError: Boolean(head && head.classList.contains("live-error") && head.textContent.includes("agy restarted")),
      running: document.querySelectorAll(".live-area .running, .live-area .live-card .spinner").length,
      redLine: document.querySelectorAll(".block-failure").length,
      tool: rows().some((x) => x.textContent.includes("make")),
    };
  });
  await page.close();
  assert(errors.length === 0, `failure test errors: ${errors.join(", ")}`);
  assert(r.same, "the failed turn keeps the card it was working in");
  assert(r.heldForWords, "a reply with no words yet leaves the card working");
  assert(r.headError, `the error is the card's newest line, in red: ${JSON.stringify(r)}`);
  assert(r.tool, "the steps before the error stay in the card");
  assert(r.running === 0, "nothing in the card runs after the error");
  assert(r.redLine === 0, "no separate red line under the card");
  console.log("failure test: PASSED");
}

// Consecutive errors within a turn collapse into a single .block-failure (or one red row in the
// live card for a failed latest turn), showing the final error and a quiet ×N count badge when
// N > 1.
async function runCollapseErrorsTest(browser, baseUrl, outDir) {
  const errors = [];
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const today0 = Math.floor(todayStart.getTime() / 1000);
  const yest2345 = today0 - 15 * 60;
  const yest2353 = today0 - 7 * 60;
  const today0118 = today0 + 78 * 60;
  const today0120 = today0 + 80 * 60;

  const baseItems = () => {
    const list = [];
    let ord = 10;
    const push = (it) => list.push(Object.assign({ ord: (ord += 10) }, it));
    push({ id: "u0", kind: "user", ts: yest2345 - 600, text: "Run the overnight monitor" });
    push({ id: "a0", kind: "agent", ts: yest2345 - 590, text: "Monitoring started." });
    // Turn 1: 8 retry attempts (with folded thought/tool in between) + final 503 = 9 errors.
    push({ id: "in1", kind: "inbox", ts: yest2345, sender: "@monitor", text: "Check cluster" });
    for (let i = 1; i <= 8; i += 1) {
      push({
        id: `e1_${i}`,
        kind: "error",
        ts: yest2345 + i * 2,
        text: `API error (attempt ${i}): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high on the server: UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-high on the server`,
      });
      if (i === 3) {
        push({ id: "th1", kind: "thought", ts: yest2345 + 7, text: "Retrying after transient 503." });
        push({ id: "tl1", kind: "tool", ts: yest2345 + 7.5, tool: { name: "read_file", icon: "description", act: ["Read", "Read"], detail: "status.json", status: "done" } });
      }
    }
    push({
      id: "e1_9",
      kind: "error",
      ts: yest2345 + 20,
      text: "UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-high on the server",
    });
    // Turn 2: 3 retry errors followed by NO_REPLY.
    push({ id: "in2", kind: "inbox", ts: yest2353, sender: "@monitor", text: "Retry cluster" });
    for (let i = 1; i <= 3; i += 1) {
      push({
        id: `e2_${i}`,
        kind: "error",
        ts: yest2353 + i * 2,
        text: `API error (attempt ${i}): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high on the server`,
      });
    }
    push({ id: "a2", kind: "agent", ts: yest2353 + 10, text: "NO_REPLY" });
    // Turn 3 (today): single error, visible agent reply, then 2 identical consecutive errors.
    push({ id: "w3", kind: "wake", ts: today0118, source: "wake" });
    push({ id: "e3_1", kind: "error", ts: today0118 + 2, text: "Connection reset by peer" });
    push({ id: "a3", kind: "agent", ts: today0118 + 5, text: "Recovered once and resumed." });
    push({ id: "e3_2", kind: "error", ts: today0118 + 8, text: "Rate limited (HTTP 429)" });
    push({ id: "e3_3", kind: "error", ts: today0118 + 10, text: "Rate limited (HTTP 429)" });
    // Turn 4: normal completed turn so Turns 1-3 are historical transcript blocks.
    push({ id: "u4", kind: "user", ts: today0120, text: "Status?" });
    push({ id: "a4", kind: "agent", ts: today0120 + 5, text: "All clear now." });
    return list;
  };

  const payload = (items, platform) => ({
    type: "setSession",
    sessionId: "collapse-err-1",
    title: "Monitor",
    state: "idle",
    working: false,
    hasOlder: false,
    platform: platform || "mac",
    look: { shape: "galet", color: "#5856D6", state: "waiting", pose: "watching" },
    members: [{ id: "c-mon", name: "monitor", label: "资源监控", shape: "nuage", color: "#007AFF", state: "waiting", pose: "" }],
    items,
  });

  const page = await browser.newPage({ viewport: { width: 980, height: 820 }, colorScheme: "light", deviceScaleFactor: 2 });
  page.on("pageerror", (e) => errors.push(`collapse-errors pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?platform=mac`, { waitUntil: "networkidle" });
  await page.evaluate((snap) => window.SwarmChat.receive(snap), payload(baseItems(), "mac"));
  await page.waitForTimeout(200);

  const initial = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll(".block-failure")].map((el) => {
      const badge = el.querySelector(".block-failure-count");
      const textEl = el.querySelector(".block-failure-text");
      const rawText = textEl ? [...textEl.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("") : el.textContent;
      return { text: rawText.trim(), count: badge ? badge.textContent.trim() : "", conn: el.classList.contains("conn") };
    });
    const sources = document.querySelectorAll(".turn-source").length;
    const days = [...document.querySelectorAll(".time-sep")].map((el) => el.textContent.trim());
    return {
      blocks,
      sources,
      days,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });

  assert(initial.blocks.length === 4, `expected 4 collapsed failure blocks, got ${JSON.stringify(initial.blocks)}`);
  assert(
    initial.blocks[0].text.startsWith("UNAVAILABLE (code 503):") && initial.blocks[0].count === "×9",
    `turn 1 should show final error + ×9, got ${JSON.stringify(initial.blocks[0])}`
  );
  assert(
    initial.blocks[1].text.startsWith("API error (attempt 3):") && initial.blocks[1].count === "×3",
    `turn 2 should show attempt 3 + ×3, got ${JSON.stringify(initial.blocks[1])}`
  );
  assert(
    initial.blocks[2].text === "Cannot reach model service" && initial.blocks[2].count === "" && initial.blocks[2].conn,
    `single connection error shows as not connected without a count badge, got ${JSON.stringify(initial.blocks[2])}`
  );
  assert(!initial.blocks[0].conn && !initial.blocks[3].conn, `503 and 429 answers stay errors: ${JSON.stringify(initial.blocks)}`);
  assert(
    initial.blocks[3].text === "Rate limited (HTTP 429)" && initial.blocks[3].count === "×2",
    `duplicate consecutive errors should collapse with ×2, got ${JSON.stringify(initial.blocks[3])}`
  );
  assert(initial.sources === 3, `all 3 turn sources should stay visible, got ${initial.sources}`);
  assert(initial.days.some((d) => /^Today \d\d:\d\d$/.test(d)), `day+clock separator should stay intact, got ${JSON.stringify(initial.days)}`);
  assert(!initial.overflow, "collapsed failures must not cause horizontal overflow on mac");

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    await page.screenshot({ path: path.join(outDir, "collapse-errors-mac-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(outDir, "collapse-errors-mac-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
  }

  // DOM stability: live error -> saved error, incremental duplicate arrival, and sliding window drop.
  const domStability = await page.evaluate(async (ts) => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "collapse-err-1" }, m));
    const flush = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    send({
      upsert: [
        { id: "u5", ord: 500, kind: "user", ts, text: "Check again" },
        { id: "live-e5", ord: 510, kind: "error", live: true, ts: ts + 1, text: "Upstream 503" },
        { id: "a5", ord: 550, kind: "agent", ts: ts + 10, text: "Retried ok." },
      ],
    });
    await flush();
    const el1 = document.querySelector("[data-block-id='live-e5']");
    const count1 = el1 ? (el1.querySelector(".block-failure-count")?.textContent || "") : "missing";

    // live -> saved replacement (id changes, same text): must reuse DOM element without flicker.
    send({
      remove: ["live-e5"],
      upsert: [{ id: "s500", ord: 510, kind: "error", live: false, ts: ts + 1, text: "Upstream 503" }],
    });
    await flush();
    const el2 = document.querySelector("[data-block-id='s500']");
    const sameLiveToSaved = Boolean(el1 && el2 === el1);

    // Incremental duplicate error merges in place, updating signature & count to ×2.
    send({
      upsert: [{ id: "s501", ord: 520, kind: "error", live: false, ts: ts + 2, text: "Upstream 503" }],
    });
    await flush();
    const el3 = document.querySelector("[data-block-id='s500']");
    const sameIncremental = Boolean(el1 && el3 === el1);
    const count3 = el3 ? (el3.querySelector(".block-failure-count")?.textContent || "") : "";

    // Sliding window drops first item (s500) while a new error (s502) arrives: must reuse via shared s501.
    send({
      remove: ["s500"],
      upsert: [{ id: "s502", ord: 530, kind: "error", live: false, ts: ts + 3, text: "Final timeout" }],
    });
    await flush();
    const el4 = document.querySelector("[data-block-id='s501']");
    const sameAfterSlide = Boolean(el1 && el4 === el1);
    const count4 = el4 ? (el4.querySelector(".block-failure-count")?.textContent || "") : "";
    const text4 = el4 ? el4.textContent : "";

    // Last-turn consecutive errors inside .live-area collapse to 1 red row with ×4 while keeping tool row.
    send({
      state: "idle",
      working: false,
      upsert: [
        { id: "u6", ord: 600, kind: "user", ts: ts + 20, text: "Run build" },
        { id: "t6", ord: 610, kind: "tool", ts: ts + 21, tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: "make", status: "done" } },
        { id: "e6_1", ord: 620, kind: "error", ts: ts + 22, text: "API error (attempt 1): HTTP 503" },
        { id: "e6_2", ord: 621, kind: "error", ts: ts + 23, text: "API error (attempt 2): HTTP 503" },
        { id: "e6_3", ord: 622, kind: "error", ts: ts + 24, text: "API error (attempt 3): HTTP 503" },
        { id: "e6_4", ord: 623, kind: "error", ts: ts + 25, text: "UNAVAILABLE (code 503): No capacity available for model" },
      ],
    });
    await flush();
    const liveRows = [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")];
    const errRows = [...document.querySelectorAll(".live-area .live-capsule-body.live-error")];
    return {
      count1,
      sameLiveToSaved,
      sameIncremental,
      count3,
      sameAfterSlide,
      count4,
      text4,
      errRowCount: errRows.length,
      errRowText: errRows[0] ? errRows[0].textContent : "",
      hasToolRow: liveRows.some((r) => r.textContent.includes("make")),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  }, today0120 + 60);

  assert(domStability.count1 === "", `single live error should have no count badge, got ${JSON.stringify(domStability)}`);
  assert(domStability.sameLiveToSaved, "live -> saved error must reuse the same DOM element");
  assert(domStability.sameIncremental && domStability.count3 === "×2", `incremental duplicate error must reuse DOM node and show ×2: ${JSON.stringify(domStability)}`);
  assert(domStability.sameAfterSlide && domStability.count4 === "×2" && domStability.text4.includes("Final timeout"), `window slide must reuse DOM node and update text: ${JSON.stringify(domStability)}`);
  assert(domStability.errRowCount === 1, `live card should collapse 4 errors into 1 red row, got ${domStability.errRowCount}`);
  assert(domStability.errRowText.includes("UNAVAILABLE (code 503)") && domStability.errRowText.includes("×4"), `live error row should show final error + ×4, got ${JSON.stringify(domStability.errRowText)}`);
  assert(domStability.hasToolRow, "prior tool row must stay visible in live card below collapsed error");
  assert(!domStability.overflow, "live card collapsed error must not overflow");

  await page.close();

  // iPhone viewport check + screenshots (light & dark).
  const phone = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light", deviceScaleFactor: 2 });
  phone.on("pageerror", (e) => errors.push(`collapse-errors iphone pageerror: ${e.message}`));
  await phone.goto(`${baseUrl}/index.html?platform=ios`, { waitUntil: "networkidle" });
  const phoneSnap = payload(baseItems(), "ios");
  await phone.evaluate((snap) => window.SwarmChat.receive(snap), phoneSnap);
  await phone.waitForTimeout(200);
  const phoneCheck = await phone.evaluate(() => ({
    blocks: document.querySelectorAll(".block-failure").length,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  }));
  assert(phoneCheck.blocks === 4 && !phoneCheck.overflow, `iphone collapse-errors check failed: ${JSON.stringify(phoneCheck)}`);
  if (outDir) {
    await phone.screenshot({ path: path.join(outDir, "collapse-errors-iphone-light.png") });
    await phone.emulateMedia({ colorScheme: "dark" });
    await phone.waitForTimeout(100);
    await phone.screenshot({ path: path.join(outDir, "collapse-errors-iphone-dark.png") });
  }
  await phone.close();

  assert(errors.length === 0, `collapse-errors test errors: ${errors.join(", ")}`);
  console.log("collapse-errors test: PASSED");
}

//: agy's model calls failing on the network (EOF, TLS handshake timeout) are "not
// connected", not task errors. Nine retries and agy's own canned "network issue" reply collapse into
// one quiet line (连不上模型服务 ×10), never the raw Go HTTP chain in red; the live card's failed turn
// shows the same quiet row; and while this device's own link is down (Reconnecting pill) no send
// phase times out.
async function runConnectionTest(browser, baseUrl, outDir) {
  const errors = [];
  const now = Math.floor(Date.now() / 1000);
  const chain = 'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Post "https://oauth2.googleapis.com/token": EOF';
  const items = () => {
    const list = [];
    let ord = 10;
    const push = (it) => list.push(Object.assign({ ord: (ord += 10) }, it));
    push({ id: "u0", kind: "user", ts: now - 900, text: "Kimi 和 GLM 接好了吗" });
    push({ id: "a0", kind: "agent", ts: now - 890, text: "接好了，App 模型选择器还差一个修复。" });
    push({ id: "in1", kind: "inbox", ts: now - 600, sender: "@monitor", text: "复核结果" });
    for (let i = 1; i <= 8; i += 1) push({ id: `e${i}`, kind: "error", ts: now - 600 + i * 10, text: `API error (attempt ${i}): ${chain}` });
    push({ id: "e9", kind: "error", ts: now - 500, text: `agent executor error: generating and executing: ${chain}` });
    push({ id: "n9", kind: "agent", ts: now - 499, text: "⚠ There was a network issue connecting to the server, please try again." });
    push({ id: "u1", kind: "user", ts: now - 400, text: "额度用完了吗" });
    push({ id: "q1", kind: "error", ts: now - 395, text: "You've hit your 5-hour limit · resets 9pm (Asia/Taipei)" });
    push({ id: "u2", kind: "user", ts: now - 300, text: "继续" });
    push({ id: "a2", kind: "agent", ts: now - 290, text: "好的，已经恢复。" });
    return list;
  };
  const snap = (platform) => ({ type: "setSession", sessionId: "conn-1", title: "Agentix", state: "idle", working: false,
    hasOlder: false, platform, look: { shape: "galet", color: "#0099D4", state: "idle", pose: "" },
    members: [{ id: "c-mon", name: "monitor", label: "资源监控", shape: "nuage", color: "#007AFF", state: "idle", pose: "" }],
    items: items() });
  for (const scheme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: scheme, deviceScaleFactor: 2 });
    page.on("pageerror", (e) => errors.push(`connection pageerror: ${e.message}`));
    await page.goto(`${baseUrl}/index.html?platform=ios`, { waitUntil: "networkidle" });
    await page.evaluate((m) => window.SwarmChat.receive(m), snap("ios"));
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".block-failure")].map((el) => ({
        text: el.querySelector(".block-failure-text").firstChild.textContent.trim(),
        count: el.querySelector(".block-failure-count")?.textContent || "",
        conn: el.classList.contains("conn"),
        color: getComputedStyle(el).color,
      }));
      const danger = getComputedStyle(document.documentElement).getPropertyValue("--danger").trim();
      return { blocks, danger, raw: document.body.textContent.includes("oauth2.googleapis.com") || document.body.textContent.includes("network issue") };
    });
    assert(r.blocks.length === 2, `one quiet line for the network failure plus the real quota error: ${JSON.stringify(r)}`);
    assert(r.blocks[0].conn && r.blocks[0].text === "Cannot reach model service" && r.blocks[0].count === "×10",
      `nine retries and agy's canned notice collapse into 连不上模型服务 ×10: ${JSON.stringify(r)}`);
    assert(!r.blocks[1].conn && r.blocks[1].text.startsWith("You've hit your 5-hour limit"), `a quota error stays an error: ${JSON.stringify(r)}`);
    assert(r.blocks[0].color !== r.blocks[1].color, `the connection line is not in the error color: ${JSON.stringify(r)}`);
    assert(!r.raw, "neither the raw HTTP chain nor agy's English notice shows in the transcript");
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      await page.screenshot({ path: path.join(outDir, `connection-iphone-${scheme}.png`) });
    }
    if (scheme === "light") {
      // The latest turn fails on the network while it is still on screen: the card ends on the same quiet row.
      const live = await page.evaluate(async (ts) => {
        const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "conn-1" }, m));
        const wait = (ms) => new Promise((res) => setTimeout(res, ms));
        send({ state: "working", working: true, upsert: [{ id: "u3", ord: 900, kind: "user", ts, text: "再试一次" }] });
        await wait(300);
        send({ upsert: [
          { id: "e31", ord: 910, kind: "error", ts: ts + 1, text: "API error (attempt 1): request failed: Post \"https://x\": net/http: TLS handshake timeout" },
          { id: "e32", ord: 920, kind: "error", ts: ts + 2, text: "API error (attempt 2): request failed: Post \"https://x\": EOF" },
        ] });
        send({ state: "idle", working: false, upsert: [{ id: "n33", ord: 2100000933, kind: "agent", live: true, ts: ts + 3, text: "⚠ There was a network issue connecting to the server, please try again." }] });
        await wait(3500);
        const head = document.querySelector(".live-area .live-capsule-body");
        return {
          head: head ? head.textContent : "",
          quiet: Boolean(head && head.classList.contains("live-quiet")),
          error: Boolean(head && head.classList.contains("live-error")),
          agentText: [...document.querySelectorAll(".agent-body")].some((el) => el.textContent.includes("network issue")),
          resume: Boolean(document.querySelector(".composer-continue, [data-action='continue']")),
        };
      }, now - 30);
      assert(live.head.includes("Cannot reach model service") && live.head.includes("×3") && live.quiet && !live.error && !live.agentText,
        `a failed latest turn on the network ends its card on the quiet row: ${JSON.stringify(live)}`);
      if (outDir) await page.screenshot({ path: path.join(outDir, "connection-live-iphone-light.png") });
    }
    await page.close();
  }

  // While the phone's own link is down the send phase keeps counting instead of failing.
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  page.on("pageerror", (e) => errors.push(`connection pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const down = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const head = () => document.querySelector(".live-area .live-capsule-body");
    const look = () => { const h = head(); return { text: h ? h.textContent : "", error: Boolean(h && h.classList.contains("live-error")),
      quiet: Boolean(h && h.classList.contains("live-quiet")), pill: !document.getElementById("conn-pill").hidden }; };
    send({ connection: "Reconnecting", state: "working", working: true, upsert: [{ id: "u990", ord: 990, kind: "user", live: true, ts: Date.now() / 1000, text: "hello" }] });
    await wait(300);
    const real = Date.now;
    Date.now = () => real() + 95000;
    await wait(1200);
    const offline = look();
    send({ connection: "" });
    await wait(1200);
    const online = look();
    Date.now = real;
    return { offline, online };
  });
  await page.close();
  assert(down.offline.pill && /Preparing to handle/.test(down.offline.text) && !down.offline.error && !down.offline.quiet,
    `no send phase times out while this device reconnects: ${JSON.stringify(down)}`);
  assert(!down.online.pill && /Received, but never started/.test(down.online.text) && down.online.quiet && !down.online.error,
    `back online, the long wait shows quietly while the turn runs: ${JSON.stringify(down)}`);
  assert(errors.length === 0, `connection test errors: ${errors.join(", ")}`);
  console.log("connection test: PASSED");
}

// A send phase that runs past its limit turns red instead of counting forever, and the page asks
// for the chat again once (it may have missed the turn's progress).
async function runPhaseTimeoutTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const heads = () => [...document.querySelectorAll(".live-area .live-capsule-body")];
    const rows = () => [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")];
    const reloads = () => (window.__swarmSent || []).filter((m) => m.action === "retryLoad").length;
    send({ state: "working", working: true, upsert: [{ id: "u980", ord: 980, kind: "user", live: true, ts: Date.now() / 1000, text: "hello" }] });
    await wait(400);
    const before = { head: heads()[0] ? heads()[0].textContent : "", error: heads().some((x) => x.classList.contains("live-error")) };
    const real = Date.now;
    Date.now = () => real() + 95000;
    await wait(600);
    const head = heads()[0];
    const after = { head: head ? head.textContent : "", error: Boolean(head && head.classList.contains("live-error")),
      quiet: Boolean(head && head.classList.contains("live-quiet")),
      running: heads().filter((x) => x.classList.contains("running")).length, reloads: reloads() };
    await wait(400);
    after.reloadsLater = reloads();
    // The turn ends without having taken the message: now it failed, in red.
    send({ state: "idle", working: false });
    await wait(600);
    const idleHead = heads()[0];
    const ended = { head: idleHead ? idleHead.textContent : "", error: Boolean(idleHead && idleHead.classList.contains("live-error")) };
    send({ state: "working", working: true });
    await wait(300);
    // The turn's first step still moves the card on.
    send({ upsert: [{ id: "t981", ord: 981, kind: "tool", ts: Date.now() / 1000, tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: "ls", status: "running" } }] });
    await wait(3500);
    Date.now = real;
    return { before, after, ended, moved: rows().some((x) => x.textContent.includes("ls")) };
  });
  await page.close();
  assert(errors.length === 0, `phase timeout test errors: ${errors.join(", ")}`);
  assert(/Preparing to handle/.test(r.before.head) && !r.before.error, `a fresh send shows 准备开始处理: ${JSON.stringify(r)}`);
  assert(/Received, but never started/.test(r.after.head) && !r.after.error && r.after.quiet && r.after.running === 0,
    `Hand over past its limit stops counting in quiet ink while the turn still runs (Stop shows): ${JSON.stringify(r)}`);
  assert(/Received, but never started/.test(r.ended.head) && r.ended.error, `once nothing runs, the timed-out phase is red: ${JSON.stringify(r)}`);
  assert(r.after.reloads === 1 && r.after.reloadsLater === 1, `the page asks for the chat again once: ${JSON.stringify(r)}`);
  assert(r.moved, `a late step still comes into the card: ${JSON.stringify(r)}`);
  console.log("phase timeout test: PASSED");
}

//: a message sent into a running agy turn waits behind the running step (agy takes it in
// only at its next step, minutes away while the model writes a long tool call). The card says so and
// keeps counting from the send, through a 95 s wait, a look at another working chat and back, and a page
// that opens on the waiting message later: never "Hand over" restarting from 0, never red at 90 s.
async function runBehindStepTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const demo = (n) => JSON.parse(fs.readFileSync(path.join(webRoot, "demo", `${n}.json`), "utf8"));
  const r = await page.evaluate(async ({ A, B }) => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const head = () => {
      const row = document.querySelector(".live-area .live-capsule-body");
      return {
        text: row ? (row.querySelector(".live-capsule-text")?.textContent || row.textContent) : "",
        elapsed: row ? (row.dataset.elapsed || "") : "",
        hasTimerEl: Boolean(row && row.querySelector(".live-phase-elapsed")),
        error: Boolean(row && row.classList.contains("live-error")),
      };
    };
    const firstCard = () => {
      const row = document.querySelector(".live-area .live-card .live-row:not(.leaving)");
      return { text: row ? row.textContent : "" };
    };
    const real = Date.now;
    let skew = 0;
    Date.now = () => real() + skew;
    const sentAt = Date.now() / 1000;
    const live = { id: "live7", ord: 2050000007, kind: "user", live: true, behind: true, ts: sentAt, text: "show me first" };
    window.SwarmChat.receive({ type: "patch", sessionId: A.sessionId, state: "working", working: true, upsert: [live] });
    await wait(500);
    const fresh = head();
    skew = 95000;
    await wait(1200);
    const later = head();
    // Another working chat that has just been sent a message (its own send card), then back to this
    // one, still waiting: what the user did while it waited.
    window.SwarmChat.receive(Object.assign({}, B, { state: "working",
      items: B.items.concat([{ id: "b-u", ord: 99999, kind: "user", ts: Date.now() / 1000 - 5, text: "a post" }]) }));
    await wait(400);
    window.SwarmChat.receive(Object.assign({}, A, { state: "working", items: A.items.concat([live]) }));
    await wait(800);
    const back = head();
    // The agent takes it in: the card moves on to the model, then to the model's first step.
    window.SwarmChat.receive({ type: "patch", sessionId: A.sessionId, remove: ["live7"],
      upsert: [{ id: "s900", ord: 900, kind: "user", ts: sentAt, text: "show me first" }] });
    await wait(800);
    const taken = head();
    window.SwarmChat.receive({ type: "patch", sessionId: A.sessionId, upsert: [{ id: "s901", ord: 901, kind: "tool",
      ts: Date.now() / 1000, tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: "ls", status: "running" } }] });
    await wait(3500);
    const moved = firstCard();
    Date.now = real;
    return { fresh, later, back, taken, moved };
  }, { A: demo("chat"), B: demo("work") });
  // A page opened on the waiting message (the app relaunched) times it from the runner's copy.
  const r2 = await page.evaluate(async (A) => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const ts = Date.now() / 1000 - 150;
    window.SwarmChat.receive(Object.assign({}, A, { sessionId: "demo-chat-2", state: "working",
      items: A.items.concat([{ id: "live8", ord: 2050000008, kind: "user", live: true, behind: true, ts, text: "again" }]) }));
    await wait(800);
    const row = document.querySelector(".live-area .live-capsule-body");
    return {
      text: row ? (row.querySelector(".live-capsule-text")?.textContent || row.textContent) : "",
      elapsed: row ? (row.dataset.elapsed || "") : "",
      hasTimerEl: Boolean(row && row.querySelector(".live-phase-elapsed")),
      error: Boolean(row && row.classList.contains("live-error")),
    };
  }, demo("chat"));
  //: Claude Code and Codex take a steer in at once (held, no longer behind) but read it only
  // after the model call in flight, 5.5 min that time. 109 s on, the app came back to the foreground and
  // said 一直没接上这条消息 though the runner had the message all along. Held waits like behind; past
  // that limit it says the message was received, and only once nothing runs does it turn red.
  const r3 = await page.evaluate(async (A) => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const reloads = () => (window.__swarmSent || []).filter((m) => m.action === "retryLoad").length;
    const look = () => {
      const row = document.querySelector(".live-area .live-capsule-body");
      return { text: row ? (row.querySelector(".live-capsule-text")?.textContent || row.textContent) : "", error: Boolean(row && row.classList.contains("live-error")),
        quiet: Boolean(row && row.classList.contains("live-quiet")) };
    };
    const sid = "demo-chat-3";
    const live = { id: "live9", ord: 2000000009, kind: "user", live: true, held: true, ts: Date.now() / 1000 - 109, text: "不能牺牲成功率啊。" };
    const before = reloads();
    window.SwarmChat.receive(Object.assign({}, A, { sessionId: sid, state: "working", working: true, items: A.items.concat([live]) }));
    await wait(800);
    const waiting = Object.assign(look(), { reloads: reloads() - before });
    const real = Date.now;
    Date.now = () => real() + 600000;
    await wait(1200);
    const long = look();
    window.SwarmChat.receive({ type: "patch", sessionId: sid, state: "idle", working: false });
    await wait(800);
    const ended = look();
    Date.now = real;
    return { waiting, long, ended };
  }, demo("chat"));
  await page.close();
  const minutes = (t) => /[12]m( \d+s)?$/.test(t);
  assert(errors.length === 0, `behind-step test errors: ${errors.join(", ")}`);
  assert(r3.waiting.text === "Finishing previous step" && !r3.waiting.error && r3.waiting.reloads === 0,
    `a steer the engine took in but has not read yet waits behind the step, past 90 s: ${JSON.stringify(r3)}`);
  assert(r3.long.text.includes("Received, queued behind previous step") && r3.long.quiet && !r3.long.error,
    `past the step limit while the turn runs it says the message is received and queued, quietly: ${JSON.stringify(r3)}`);
  assert(r3.ended.text.includes("Received, but never started") && r3.ended.error,
    `once nothing runs, the untaken message turns red and still says it was received: ${JSON.stringify(r3)}`);
  assert(r.fresh.text === "Finishing previous step" && !r.fresh.hasTimerEl && !r.fresh.error,
    `a send into a running turn waits for the current step without right-side timer: ${JSON.stringify(r)}`);
  assert(r.later.text === "Finishing previous step" && !r.later.hasTimerEl && !r.later.error && minutes(r.later.elapsed),
    `95 s behind a long step is not timed-out error and hides timer: ${JSON.stringify(r)}`);
  assert(r.back.text === "Finishing previous step" && !r.back.hasTimerEl && !r.back.error && minutes(r.back.elapsed),
    `looking at another chat and back keeps the send's clock silently: ${JSON.stringify(r)}`);
  assert(r.taken.text === "Thinking" && !r.taken.hasTimerEl && !r.taken.error && /ls/.test(r.moved.text),
    `once taken, the head moves to 正在组织思路 (no timer) and the card shows its first step: ${JSON.stringify(r)}`);
  assert(r2.text === "Finishing previous step" && !r2.hasTimerEl && !r2.error && minutes(r2.elapsed),
    `a page opened on a waiting message times it from the runner's copy without visible timer: ${JSON.stringify(r2)}`);
  console.log("behind-step test: PASSED");
}

// Wait for model counts until the model itself writes something: a notice or another agent's
// message that comes in with the saved message does not end it. When the message was taken and
// answered between two looks (the app was away), it shows no time until agy's own comes, never 0ms.
async function runWaitForModelTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const text = (x) => [...x.children].filter((c) => !c.classList.contains("live-icon")).map((c) => c.textContent).join("|");
    const lines = () => [...document.querySelectorAll(".live-area .live-head-row:not(.leaving)")].map(text);
    const waitRow = () => {
      const row = [...document.querySelectorAll(".live-area .live-head-row:not(.leaving)")].find((x) => text(x).startsWith("Thinking"));
      return row ? `${text(row)}|${row.dataset.elapsed || ""}` : "";
    };
    const waitHasTimerEl = () => Boolean(document.querySelector(".live-area .live-head-row:not(.leaving) .live-time"));
    const now = () => Date.now() / 1000;
    // A send the device follows: the saved copy comes with a notice, the model is still to answer.
    send({ upsert: [{ id: "local1", ord: 3000000001, kind: "user", live: true, local: "sending", ts: now(), text: "first" }] });
    await wait(200);
    send({ state: "working", working: true, remove: ["local1"], upsert: [{ id: "live1", ord: 2050000001, kind: "user", live: true, ts: now(), text: "first" }] });
    await wait(300);
    send({ remove: ["live1"], upsert: [{ id: "u990", ord: 990, kind: "user", ts: now(), text: "first" },
      { id: "n991", ord: 991, kind: "note", ts: now(), text: "All your subagents were stopped." },
      { id: "t992", ord: 992, kind: "thought", live: true, ts: now(), text: "  " }] });
    await wait(300);
    const early = waitRow();
    const earlyTimerEl = waitHasTimerEl();
    await wait(1200);
    const later = waitRow();
    send({ state: "idle", working: false, upsert: [{ id: "a993", ord: 993, kind: "agent", ts: now(), text: "done" }] });
    await wait(400);
    // A send whose saved copy and first thought come in one update: the thought replaces Wait for
    // model in place on the single line (never leaving a "Wait for model 0ms" row behind).
    send({ upsert: [{ id: "local2", ord: 3000000002, kind: "user", live: true, local: "sending", ts: now(), text: "second" }] });
    await wait(200);
    send({ state: "working", working: true, remove: ["local2"], upsert: [{ id: "live2", ord: 2050000002, kind: "user", live: true, ts: now(), text: "second" }] });
    await wait(1100);
    send({ remove: ["live2"], upsert: [{ id: "u994", ord: 994, kind: "user", ts: now(), text: "second" },
      { id: "t995", ord: 995, kind: "thought", live: true, ts: now(), text: "**Checking the numbers**\n\nThe totals differ." }] });
    await wait(200);
    const replaced = lines();
    // A turn woken by a board post (no client-side send phases): must show Wait for model ticking
    // from the wake's timestamp until the first step arrives, then replace it cleanly.
    const wakeAt = now() - 12;
    send({ state: "working", working: true, upsert: [{ id: "i996", ord: 996, kind: "inbox", sender: "agentix-lead", seq: 42, ts: wakeAt, text: "check this" }] });
    await wait(200);
    const wakeEarly = { row: waitRow(), resting: Boolean(document.querySelector(".live-area.rest")) };
    await wait(1100);
    const wakeLater = { row: waitRow(), resting: Boolean(document.querySelector(".live-area.rest")) };
    send({ upsert: [{ id: "th997", ord: 997, kind: "thought", live: true, ts: now(), text: "**Tracing the bug**\n\nFound it." }] });
    await wait(250);
    const wakeThought = lines();
    // A timer wake with no steps returns to resting avatar once the turn goes idle.
    send({ look: { shape: "galet", color: "#3A5BD9" }, state: "working", working: true,
      upsert: [{ id: "w998", ord: 998, kind: "wake", source: "timer", ts: now() - 5, text: "" }] });
    await wait(200);
    const timerWait = { row: waitRow(), resting: Boolean(document.querySelector(".live-area.rest")) };
    send({ state: "idle", working: false });
    await wait(250);
    const timerIdle = { row: waitRow(), resting: Boolean(document.querySelector(".live-area.rest")) };
    return { early, earlyTimerEl, later, replaced, wakeEarly, wakeLater, wakeThought, timerWait, timerIdle };
  });
  await page.close();
  assert(errors.length === 0, `wait for model test errors: ${errors.join(", ")}`);
  const ms = (line) => { const m = /\|([\d.]+)(ms|s)$/.exec(line); return m ? parseFloat(m[1]) * (m[2] === "s" ? 1000 : 1) : -1; };
  assert(!r.earlyTimerEl, `Wait for model hides the right-side timer number (the user 2026-12-07): ${JSON.stringify(r)}`);
  assert(ms(r.early) >= 0 && ms(r.later) - ms(r.early) >= 900, `a notice or an empty step does not stop the clock: ${JSON.stringify(r)}`);
  assert(r.replaced.length === 1 && r.replaced[0] === "Checking the numbers",
    `thought arriving with saved message replaces Wait for model in place on one line: ${JSON.stringify(r.replaced)}`);
  assert(!r.wakeEarly.resting && ms(r.wakeEarly.row) >= 11000 && ms(r.wakeLater.row) >= ms(r.wakeEarly.row) + 800,
    `a board-woken turn shows Wait for model ticking from the wake time: ${JSON.stringify(r.wakeEarly)} -> ${JSON.stringify(r.wakeLater)}`);
  assert(r.wakeThought.some((l) => l.includes("Tracing the bug")) && !r.wakeThought.some((l) => l.startsWith("Thinking")),
    `first thought replaces the synthetic wait row: ${JSON.stringify(r.wakeThought)}`);
  assert(!r.timerWait.resting && ms(r.timerWait.row) >= 4000 && r.timerIdle.resting && !r.timerIdle.row,
    `a timer wake shows Wait for model while working and rests once idle: ${JSON.stringify(r.timerWait)} -> ${JSON.stringify(r.timerIdle)}`);
  console.log("wait for model test: PASSED");
}

async function runStopTest(browser, baseUrl, outDir) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "dark", deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const rows = () => [...document.querySelectorAll(".live-area .live-capsule-body:not([hidden])")];
    const text = (r) => (r.querySelector(".live-capsule-text")?.textContent || "").trim();
    // What the native composer shows (its Stop button spins while `stopping`).
    const composer = () => (window.__swarmSent || []).filter((m) => m.action === "composerState").at(-1) || {};
    const stops = () => (window.__swarmSent || []).filter((m) => m.action === "stop").length;
    send({ state: "working", working: true, upsert: [{ id: "u970", ord: 970, kind: "user", ts: Date.now() / 1000 - 3, text: "gdrive" }] });
    await wait(400);
    const before = { working: window.SwarmChat.getState().working, stopping: composer().stopping, stops: stops() };
    // The composer's Stop button.
    window.SwarmChat.receive({ type: "command", name: "stop" });
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    const stopping = { head: rows()[0] ? text(rows()[0]) : "", running: rows()[0] && rows()[0].classList.contains("running"),
      stopping: composer().stopping, stops: stops() - before.stops };
    const frozen = rows().slice(1).filter((x) => x.classList.contains("running")).length;
    await wait(300);
    send({ state: "idle", working: false });
    await wait(400);
    const stopped = { head: rows()[0] ? text(rows()[0]) : "", running: rows().filter((x) => x.classList.contains("running")).length,
      stopping: composer().stopping, card: Boolean(document.querySelector(".live-area:not(.rest)")) };
    return { before, stopping, frozen, stopped };
  });
  await page.screenshot({ path: path.join(outDir, "stop-stopped.png") });
  // The next message starts a turn without it, and native `stop` command (⌘.) shows 正在停下来 immediately.
  const next = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const rows = () => [...document.querySelectorAll(".live-area .live-capsule-body:not([hidden])")];
    const text = (r) => (r.querySelector(".live-capsule-text")?.textContent || "").trim();
    const composer = () => (window.__swarmSent || []).filter((m) => m.action === "composerState").at(-1) || {};
    send({ state: "working", working: true, upsert: [{ id: "u972", ord: 972, kind: "user", ts: Date.now() / 1000, text: "again" }] });
    await wait(400);
    const hadOldStop = rows().some((x) => /停/.test(x.textContent));
    window.SwarmChat.receive({ type: "command", name: "stop" });
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    const cmdStopping = {
      head: rows()[0] ? text(rows()[0]) : "",
      stopping: composer().stopping,
    };
    return { hadOldStop, cmdStopping };
  });
  await page.close();
  assert(errors.length === 0, `stop test errors: ${errors.join(", ")}`);
  assert(r.before.working && !r.before.stopping && r.before.stops === 0, `working, not yet stopping: ${JSON.stringify(r.before)}`);
  assert(/^Stopping/.test(r.stopping.head) && r.stopping.running, `pressing Stop puts 正在停下来 on the avatar's head row at once: ${JSON.stringify(r.stopping)}`);
  assert(r.stopping.stopping === true && r.stopping.stops === 1, `Stop asks the app once and the composer shows stopping: ${JSON.stringify(r.stopping)}`);
  assert(r.frozen === 0, "the send's phases stop counting");
  assert(/^Stopped/.test(r.stopped.head) && r.stopped.running === 0 && r.stopped.card, `once over the head keeps 已停下: ${JSON.stringify(r.stopped)}`);
  assert(r.stopped.stopping === false, `the composer is no longer stopping: ${JSON.stringify(r.stopped)}`);
  assert(!next.hadOldStop, "the next turn's head has no stop line");
  assert(/^Stopping/.test(next.cmdStopping.head) && next.cmdStopping.stopping === true,
    `stop command (⌘.) shows 正在停下来 immediately: ${JSON.stringify(next.cmdStopping)}`);
  console.log("stop test: PASSED");
}

async function runThinkingTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const headRows = () => [...document.querySelectorAll(".live-area .live-head-row:not(.leaving)")];
    const rows = () => [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")];
    // A row's text without its icon (a Material Symbols ligature).
    const text = (r) => [...r.children].filter((c) => !c.classList.contains("live-icon")).map((c) => c.textContent).join("").trim();
    const lines = () => rows().map(text);
    const headLine = () => (headRows()[0] ? text(headRows()[0]) : "");
    const think = (id, ord, text) => send({ upsert: [{ id, ord, kind: "thought", live: true, text }] });
    const tool = (id, ord) => send({ upsert: [{ id, ord, kind: "tool", tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: `pytest ${id}`, status: "running" } }] });
    const heights = () => rows().map((r) => Math.round(r.getBoundingClientRect().height));
    const cardVisible = () => !document.querySelector(".live-area").classList.contains("no-card");
    const cardHeight = () => {
      const c = document.querySelector(".live-area .live-card");
      return c && cardVisible() ? Math.round(c.getBoundingClientRect().height) : 0;
    };
    send({ state: "working", look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
      upsert: [{ id: "u950", ord: 950, kind: "user", ts: Date.now() / 1000 - 65, text: "Plan it" }] });
    await wait(100);
    const opened = headRows().map(text);
    const openedBorder = cardVisible();
    window.SwarmChat.receive({ type: "command", name: "toggleProgress" });
    think("live951", 951, "**Reading the request**\n\nThe user wants a plan.");
    await wait(350);
    const first = headLine();
    const singleHeight = Math.round(document.querySelector(".live-area").getBoundingClientRect().height);
    await wait(400);
    const thinkBorder = cardVisible();
    const thinkHasIcon = Boolean(headRows()[0] && headRows()[0].querySelector(".live-icon"));
    const avatar = (() => {
      const a = document.querySelector(".live-area .live-avatar svg");
      const area = document.querySelector(".live-area").getBoundingClientRect();
      if (!a) return null;
      const b = a.getBoundingClientRect();
      const label = headRows()[0].querySelector(".live-head-text").getBoundingClientRect();
      return { cx: Math.round(b.left + b.width / 2 - area.left), cy: Math.round(b.top + b.height / 2 - area.top), size: Math.round(b.width),
        right: Math.round(b.right - area.left), labelLeft: Math.round(label.left - area.left), labelY: Math.round(label.top + label.height / 2 - area.top) };
    })();
    think("live951", 951, "**Reading the request**\n\nThe user wants a plan.\n\n**Drafting the steps**\n\nFirst I'll");
    await wait(300);
    const held = headLine();
    await wait(4600);
    const second = headLine();
    const secondCount = headRows().length;
    // A paragraph without a heading shows its first sentence, once that sentence is whole.
    think("live952", 951.5, "Looking at the files first, since the configs");
    await wait(1800);
    const partial = headLine();
    think("live952", 951.5, "Looking at the files first, since the configs differ. Then I compare them line by line, which takes a while.");
    await wait(3800);
    const sentence = headLine();
    const shimmerAlone = headRows()[0].classList.contains("running") && document.querySelectorAll(".live-area .running").length === 1;
    tool("tool953", 952);
    await wait(4800);
    const withTool = lines()[0] || "";
    const toolHasSpinner = Boolean(rows()[0] && rows()[0].querySelector(".live-icon .spinner"));
    const cardThoughtHasBulb = rows().some((r) => r.querySelector(".live-thought-line") && (r.querySelector(".live-icon .sym")?.textContent || "").trim() === "lightbulb");
    const shimmerInCard = rows().some((r) => r.classList.contains("running"));
    const headStillShimmers = Boolean(headRows()[0] && headRows()[0].classList.contains("running"));
    const toolBorder = cardVisible();
    tool("tool954", 953); tool("tool955", 954); tool("tool956", 955);
    // Three at once come in 3 s apart.
    const count = () => lines().filter((t) => t.includes("pytest")).length;
    await wait(100);
    const c0 = count();
    await wait(1400);
    const oneByOne = count() - c0;
    await wait(7600);
    const pushed = lines();
    const rowHeights = heights();
    const height = Math.round(document.querySelector(".live-area").getBoundingClientRect().height);
    const cardStyle = getComputedStyle(document.querySelector(".live-area .live-card"));
    const look = { bg: cardStyle.backgroundColor, border: cardStyle.borderTopWidth, h: cardHeight() };
    // Saving the thoughts (new ids, the saved copy slimmed to one paragraph per section) keeps every line.
    send({ remove: ["live951", "live952"], upsert: [
      { id: "s951t", ord: 951, kind: "thought", text: "**Reading the request**\n\n**Drafting the steps**" },
      { id: "s952t", ord: 951.5, kind: "thought", text: "Looking at the files first, since the configs differ. Then I compare them line by line, which takes a while." }] });
    await wait(300);
    const saved = lines();
    // An answer shows at once, whatever the area still had queued.
    tool("tool957", 956); tool("tool958", 957);
    await wait(50);
    send({ upsert: [{ id: "ans959", ord: 958, kind: "agent", live: true, text: "Here is the plan." }] });
    await wait(300);
    const answer = { area: Boolean(document.querySelector(".live-area:not(.rest)")), retained: rows().length === 5 && cardVisible(), text: [...document.querySelectorAll(".agent-body")].some((el) => el.textContent.includes("Here is")) };
    return { answer, saved, opened, openedBorder, first, singleHeight, height, thinkBorder, thinkHasIcon, avatar, held, second, secondCount, partial, sentence, shimmerAlone, withTool, toolHasSpinner, cardThoughtHasBulb, shimmerInCard, headStillShimmers, toolBorder, oneByOne, pushed, rowHeights, look };
  });
  assert(r.opened.length === 1 && /^Thinking/.test(r.opened[0]) && !r.openedBorder,
    `send phases replace each other in place on one borderless head row: ${JSON.stringify(r.opened)} card=${r.openedBorder}`);
  assert(r.first === "Reading the request" && !r.thinkHasIcon && r.thinkBorder,
    `a thought heading sits beside the avatar with no lightbulb above the fixed card: ${JSON.stringify({ first: r.first, icon: r.thinkHasIcon, card: r.thinkBorder })}`);
  assert(r.singleHeight === r.height && r.height === 40,
    `single head height (${r.singleHeight}px) stays fixed with five floating rows (${r.height}px)`);
  assert(r.avatar && r.avatar.size === 32 && Math.abs(r.avatar.cx - 20) <= 2 && Math.abs(r.avatar.cy - 20) <= 2,
    `the standalone avatar sits 4 pt inside the capsule's left edge: ${JSON.stringify(r.avatar)}`);
  assert(r.avatar.labelLeft >= r.avatar.right + 8 && Math.abs(r.avatar.labelY - 20) <= 2,
    `thought text sits right of the avatar, aligned on its midline: ${JSON.stringify(r.avatar)}`);
  assert(r.held === "Reading the request" && r.second === "Drafting the steps" && r.secondCount === 1,
    `a thought line replaces in place on one head row: ${JSON.stringify({ held: r.held, second: r.second, secondCount: r.secondCount })}`);
  assert(r.partial === "Drafting the steps", `a first sentence still being written waits: ${r.partial}`);
  assert(r.sentence === "Looking at the files first, since the configs differ." && r.shimmerAlone, `a paragraph shows its first sentence, shimmering on the head row: ${JSON.stringify(r)}`);
  assert(r.withTool === "Runpytest tool953" && r.toolHasSpinner && r.cardThoughtHasBulb && !r.shimmerInCard && r.headStillShimmers && r.toolBorder,
    `first tool joins the card with running spinner, lightbulb on thoughts, and shimmer only on head row: ${JSON.stringify({ withTool: r.withTool, toolHasSpinner: r.toolHasSpinner, cardThoughtHasBulb: r.cardThoughtHasBulb, shimmerInCard: r.shimmerInCard, headStillShimmers: r.headStillShimmers, toolBorder: r.toolBorder })}`);
  assert(r.oneByOne <= 1, `tools started together come in one by one, never two within a beat: ${r.oneByOne}`);
  assert(r.rowHeights.every((h) => h === 26), `every step row matches body line-height (26px): ${JSON.stringify(r.rowHeights)}`);
  assert(r.pushed.length === 5 && r.pushed[0].includes("tool956") && r.pushed[4].includes("Looking at the files"),
    `capped at five step rows, newest on top: ${JSON.stringify(r.pushed)}`);
  assert(JSON.stringify(r.saved) === JSON.stringify(r.pushed), `saved thoughts keep one line per paragraph, in place: ${JSON.stringify(r.saved)}`);
  assert(r.look.bg !== "rgba(0, 0, 0, 0)" && parseFloat(r.look.border) > 0 && r.look.h >= 148 && r.look.h <= 156,
    `the 5-row Steps card is a hairline outline matching 5 * 26 + 20 = 150px: ${JSON.stringify(r.look)}`);
  assert(r.answer.area && r.answer.text, `streaming text appears above the active footer: ${JSON.stringify(r.answer)}`);
  assert(r.answer.retained, `the working avatar retains five steps during text: ${JSON.stringify(r.answer)}`);
  assert(errors.length === 0, errors.join("\n"));
  await page.close();
  console.log("thinking test: PASSED");
}

// The app shows the last 80 items: a new item at the bottom also drops the first one. That must
// animate like any new item and keep the bottom, not render as "older messages loaded above".
async function runWindowTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const items = [];
    for (let i = 0; i < 80; i += 1) items.push({ id: `w${i}`, ord: 1000 + i, kind: i % 2 ? "agent" : "user", text: `Message ${i} with some words to wrap the line.` });
    window.SwarmChat.receive({ type: "setSession", sessionId: "win", title: "Window", items });
    await wait(300);
    window.scrollTo(0, document.documentElement.scrollHeight);
    await wait(200);
    const samples = [];
    let on = true;
    // Each frame as painted (see runStreamingTest): what the new item grows by in a frame is
    // scrolled at once (build 271), so the reader sees the end of the conversation stay put.
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.cssText = "position:fixed;left:0;top:0;height:1px;width:1px;pointer-events:none";
    const lastShown = () => [...document.querySelectorAll("[data-slot='blocks'] > [data-block-id]:not(.leaving):not(.kept)")].pop();
    const ro = new ResizeObserver(() => {
      const end = lastShown();
      samples.push({ y: window.scrollY, h: document.documentElement.scrollHeight, max: document.documentElement.scrollHeight - window.innerHeight, end: end ? end.getBoundingClientRect().bottom : 0 });
    });
    ro.observe(probe);
    const tick = () => { probe.style.width = probe.style.width === "1px" ? "2px" : "1px"; if (on) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    window.SwarmChat.receive({ type: "patch", sessionId: "win", remove: ["w0"], upsert: [{ id: "w80", ord: 1080, kind: "user", text: "A new prompt at the bottom." }] });
    await wait(40);
    const el = document.querySelector('[data-block-id="w80"]');
    const animated = Boolean(el && el.getAnimations().length);
    await wait(600);
    on = false;
    ro.disconnect();
    probe.remove();
    let maxStep = 0;
    let shrink = 0;
    for (let i = 1; i < samples.length; i += 1) {
      maxStep = Math.max(maxStep, Math.abs(samples[i].end - samples[i - 1].end));
      shrink = Math.max(shrink, samples[i - 1].h - samples[i].h);
    }
    const last = samples[samples.length - 1];
    const kept = document.querySelectorAll('[data-block-id="w0"].kept').length;
    // Sending a three-line prompt: the composer shrinks back to one line, and the transcript must
    // not drop by that height in one frame. The app's `dock` for the three lines, then the send.
    const dock = (height) => window.SwarmChat.receive({ type: "dock", height, keyboard: 0, panel: [16, innerWidth - 32, height - 8] });
    dock(168);
    await wait(400);
    window.scrollTo(0, document.documentElement.scrollHeight);
    await wait(300);
    const lastBlock = () => [...document.querySelectorAll("[data-slot='blocks'] > div")].filter((e) => !e.classList.contains("kept")).pop();
    const ref = lastBlock();
    const tops = [];
    on = true;
    const tick2 = () => { tops.push(ref.getBoundingClientRect().top); if (on) requestAnimationFrame(tick2); };
    requestAnimationFrame(tick2);
    window.SwarmChat.receive({ type: "composerSent" });
    dock(120);
    await wait(500);
    on = false;
    let sendStep = 0;
    for (let i = 1; i < tops.length; i += 1) sendStep = Math.max(sendStep, Math.abs(tops[i] - tops[i - 1]));
    return { animated, maxStep, shrink, kept, sendStep, gap: last.max - last.y };
  });
  assert(r.shrink <= 0, `the page got ${r.shrink}px shorter above the reader when the window moved on`);
  assert(r.kept === 1, "the dropped first block stays in place");
  assert(r.sendStep < 20, `sending moved the transcript ${r.sendStep}px in one frame`);
  assert(r.animated, "a new item that moves the window on still grows in");
  assert(r.maxStep < 48, `the conversation's end moved ${r.maxStep}px on screen in one frame when the window moved on`);
  assert(Math.abs(r.gap) <= 1, `bottom kept after the window moved (gap ${r.gap})`);
  assert(errors.length === 0, errors.join("\n"));
  await page.close();
  console.log(`window test: PASSED (max end step ${r.maxStep.toFixed(1)}px, send step ${r.sendStep.toFixed(1)}px)`);
}

// At the bottom of a chat on an iPhone, the last line keeps clear of the composer.
async function runBottomLayoutTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.evaluate(() => { document.documentElement.style.setProperty("--safe-top", "116px"); document.documentElement.style.setProperty("--safe-bottom", "34px"); });
  await sendDock(page, { height: 120 });
  await page.waitForTimeout(400);
  const r = await page.evaluate(async () => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    window.scrollTo(0, document.documentElement.scrollHeight);
    await wait(400);
    const dock = document.getElementById("composer-dock");
    window.dispatchEvent(new Event("touchstart"));
    window.scrollTo(0, 0);
    await wait(30);
    window.dispatchEvent(new Event("touchend"));
    await wait(300);
    return { dockHeight: dock.getBoundingClientRect().height,
      dockVar: getComputedStyle(document.documentElement).getPropertyValue("--dock-height"),
      rootPad: parseFloat(getComputedStyle(document.getElementById("root")).paddingBottom) };
  });
  assert(Math.abs(parseFloat(r.dockVar) - r.dockHeight) < 1, `--dock-height ${r.dockVar} must follow the dock's height ${r.dockHeight} (the composer and the queued messages above it)`);
  assert(r.rootPad >= r.dockHeight + 16, `transcript bottom padding ${r.rootPad} must clear the composer (${r.dockHeight})`);
  // A pull past the bottom springs back natively: after the finger lifts, the follower leaves the
  // page alone while it still scrolls by itself, then glides to the bottom once it is still.
  const rel = await page.evaluate(async () => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const frame = () => new Promise((res) => requestAnimationFrame(res));
    const max = () => document.documentElement.scrollHeight - window.innerHeight;
    window.scrollTo(0, max());
    await wait(300);
    window.dispatchEvent(new Event("touchstart"));
    window.dispatchEvent(new Event("touchend"));
    const grow = document.createElement("div");
    grow.style.height = "1px";
    document.getElementById("root").appendChild(grow);
    let moved = 0;
    const until = performance.now() + 300;
    while (performance.now() < until) {
      const want = max() - 30;
      window.scrollTo(0, want);
      grow.style.height = `${parseFloat(grow.style.height) + 2}px`;
      await frame();
      await frame();
      moved = Math.max(moved, Math.abs(window.scrollY - want));
    }
    await wait(900);
    const left = max() - window.scrollY;
    grow.remove();
    return { moved, left };
  });
  assert(rel.moved < 1, `follower must not fight the page while it settles after a touch (moved ${rel.moved}px)`);
  assert(rel.left < 1, `follower must reach the bottom once the page is still (${rel.left}px left)`);
  console.log("bottom layout test: PASSED");
  await page.close();
}

// 到底后继续滚: on a Mac, scrolling on past the bottom rubber-bands the page. WebKit then
// reports the overshoot as both the scroll position and visualViewport.offsetTop while it keeps fixed
// boxes on screen itself, so --vv-top must leave it out or the dock (what hangs above the native
// composer, whose foot is the window's) sinks below the window.
// Chromium has no rubber band: the page gets a stand-in visualViewport and scroll position.
async function runOverscrollDockTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 1140, height: 640 }, colorScheme: "light" });
  await page.addInitScript(() => {
    const fake = new EventTarget();
    fake.offsetTop = 0;
    fake.offsetLeft = 0;
    fake.pageTop = 0;
    fake.pageLeft = 0;
    fake.scale = 1;
    Object.defineProperty(fake, "width", { get: () => window.innerWidth });
    Object.defineProperty(fake, "height", { get: () => window.innerHeight });
    Object.defineProperty(window, "visualViewport", { get: () => fake, configurable: true });
    window.__fakeVV = fake;
  });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(400);
  const r = await page.evaluate(async () => {
    const frames = async (n) => { for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res)); };
    const se = document.scrollingElement;
    const vv = window.__fakeVV;
    window.scrollTo(0, se.scrollHeight);
    await frames(10);
    const max = se.scrollHeight - window.innerHeight;
    const dock = document.getElementById("composer-dock");
    const vvTop = () => getComputedStyle(document.documentElement).getPropertyValue("--vv-top").trim() || "0px";
    const sinks = [];
    for (const over of [30, 104, 60, 0]) {
      Object.defineProperty(se, "scrollTop", { get: () => max + over, configurable: true });
      vv.offsetTop = over;
      vv.dispatchEvent(new Event("scroll"));
      await frames(3);
      sinks.push({ over, below: dock.getBoundingClientRect().bottom - window.innerHeight, vvTop: vvTop() });
    }
    delete se.scrollTop;
    vv.offsetTop = 60;
    document.dispatchEvent(new FocusEvent("focusin"));
    await frames(3);
    const reveal = vvTop();
    vv.offsetTop = 0;
    vv.dispatchEvent(new Event("scroll"));
    await frames(3);
    return { max, sinks, reveal, after: vvTop() };
  });
  assert(r.max > 0, `the demo chat must scroll (max ${r.max})`);
  for (const s of r.sinks) {
    assert(s.below <= 0.5, `scrolled ${s.over}px past the bottom, the composer must stay in the window (sank ${s.below}px, --vv-top ${s.vvTop})`);
  }
  assert(r.reveal === "60px", `a focus reveal inside the page must still be compensated (--vv-top ${r.reveal})`);
  assert(r.after === "0px", `--vv-top must return to 0 (${r.after})`);
  console.log("overscroll dock test: PASSED");
  await page.close();
}

// The keyboard, as the native composer reports it (`dock` with `keyboard` > 0 and the animation's
// `duration`): the page never resizes for it. The transcript's padding (--dock-height) changes at
// once, the page does not scroll by itself while the keyboard moves (the app moves a pinned chat's
// scroll offset in the keyboard's own animation), and afterwards a pinned chat's end sits just above
// the composer while a reader stays where they were.
async function runKeyboardMotionTest(browser, baseUrl) {
  const KB = 336;
  const REST = 120;
  const page = await webkitPage(browser, { viewport: { width: 402, height: 874 }, hasTouch: true });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "ios", phone: true });
  });
  await sendDock(page, { height: REST });
  await page.waitForTimeout(900);
  const sample = () => page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const blocks = document.querySelectorAll("[data-slot='blocks'] > [data-block-id]");
    const last = [...blocks].reverse().find((el) => el.getBoundingClientRect().height > 0);
    const bottom = last.getBoundingClientRect().bottom;
    const st = window.SwarmChat.getState();
    return {
      y: scrollY, end: document.documentElement.scrollHeight - innerHeight, bottom,
      sticky: st.stickToBottom, kbOpen: st.kbOpen,
      gap: innerHeight - st.dock.covers - bottom,
      pad: parseFloat(getComputedStyle(document.getElementById("root")).paddingBottom),
    };
  });
  const start = await sample();
  assert(start.y > 600 && start.sticky && start.end === start.y && start.bottom > 0, `expected a long chat, y=${start.y}`);
  // Native keyboard snapshots only include the web view. The transcript needs
  // its own paper behind the ink even when the surrounding host is transparent.
  const checkPaper = async (p) => {
    const backdrop = await p.locator("#root").evaluate((root) => ({
      actual: getComputedStyle(root).backgroundColor,
      // Standalone previews put --paper on the body in both appearances.
      paper: getComputedStyle(document.body).backgroundColor,
    }));
    assert(backdrop.actual === backdrop.paper && backdrop.paper.startsWith("rgb("),
      `iOS keyboard snapshot missing paper: ${JSON.stringify(backdrop)}`);
  };
  await checkPaper(page);
  const failures = [];
  for (const reading of [false, true]) {
    if (reading) {
      await page.mouse.move(180, 300);
      await page.mouse.wheel(0, -550);
      await page.waitForTimeout(350);
    }
    const before = await sample();
    if (reading) assert(!before.sticky && before.y < start.y - 400, "reader must be away from the end");
    for (const open of [true, false]) {
      // The keyboard moves for 300 ms: every frame of it the page must keep its own scroll position
      // (short of the browser clamping it to a page that got shorter), and the padding is final at once.
      const during = await page.evaluate(async ({ open, KB, REST }) => {
        const y0 = scrollY;
        const padOf = () => parseFloat(getComputedStyle(document.getElementById("root")).paddingBottom);
        const pad0 = padOf();
        window.SwarmChat.receive({ type: "dock", height: open ? REST + KB : REST, keyboard: open ? KB : 0,
          duration: 0.3, panel: [16, innerWidth - 32, 112] });
        const padDelta = padOf() - pad0;
        const kbClass = document.documentElement.classList.contains("keyboard-open");
        let moved = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < 300) {
          await new Promise((r) => requestAnimationFrame(r));
          const end = document.documentElement.scrollHeight - innerHeight;
          moved = Math.max(moved, Math.abs(scrollY - Math.min(y0, end)));
        }
        return { padDelta, kbClass, moved };
      }, { open, KB, REST });
      if (Math.abs(during.padDelta - (open ? KB : -KB)) > 0.5 || during.kbClass !== open || during.moved > 0.5) {
        failures.push({ reading, open, during: true, ...during });
      }
      // The app moves a pinned chat with the keyboard (the native scroll offset); a reader stays put.
      // Then it says the move is over (ChatWebHost `settled`).
      if (!reading) await page.evaluate((dy) => window.scrollBy(0, dy), open ? KB : 0);
      await sendDock(page, { height: open ? REST + KB : REST, keyboard: open ? KB : 0, settled: true });
      await page.waitForTimeout(500);
      const rest = await sample();
      const delta = reading ? rest.bottom - before.bottom : rest.gap - before.gap;
      if (Math.abs(delta) > 2 || rest.sticky === reading || rest.kbOpen !== open) {
        failures.push({ reading, open, settled: true, delta, rest, before });
      }
    }
  }
  await page.close();
  assert(!failures.length, `keyboard detached from transcript: ${JSON.stringify(failures)}`);

  // Reopen a short running chat as the keyboard comes up: its rows stay between the top bar and the
  // composer, both while the keyboard moves and once it is up.
  const short = await webkitPage(browser, { viewport: { width: 402, height: 874 }, hasTouch: true, colorScheme: "dark" });
  await short.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  await short.evaluate(() => {
    const send = window.SwarmChat.receive;
    send({ type: "init", platform: "ios", phone: true });
    send({ type: "inset", top: 116 });
    send({ type: "setSession", sessionId: "short-working", working: true,
      look: { shape: "cercle", color: "#2F4B9C", pose: "working" },
      items: [
        { id: "u", ord: 1, kind: "user", text: "Check the files", turnStart: true },
        { id: "a", ord: 2, kind: "commentary", text: "Checking files now" },
        { id: "s", ord: 3, kind: "user", text: "Include the archive", turnStart: false },
        { id: "b", ord: 4, kind: "commentary", text: "Reading the archive" },
        { id: "t", ord: 5, kind: "tool", tool: { name: "exec_command", status: "running" } },
      ] });
  });
  await sendDock(short, { height: REST });
  await short.waitForTimeout(450);
  await checkPaper(short);
  await sendDock(short, { height: REST + KB, keyboard: KB, duration: 0.3 });
  await short.waitForTimeout(120);
  const visible = () => short.evaluate(() => {
    const top = innerHeight - window.SwarmChat.getState().dock.covers;
    const shell = document.querySelector(".live-area .live-shell");
    const sr = shell ? shell.getBoundingClientRect() : null;
    const bodies = [...document.querySelectorAll(".agent-body")].map((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 116 && r.bottom <= top;
    });
    return {
      bodies,
      cardVisible: Boolean(sr && sr.top >= 116 && sr.bottom <= top + 2),
      cardBottomGap: sr ? Math.round(top - sr.bottom) : null,
    };
  });
  const during = await visible();
  await short.waitForTimeout(180);
  await sendDock(short, { height: REST + KB, keyboard: KB, settled: true });
  await short.waitForTimeout(360);
  const after = await visible();
  assert(during.bodies.length === 2 && during.bodies.every(Boolean) && after.cardVisible,
    `running chat stays between top bar and keyboard: ${JSON.stringify({ during, after })}`);
  await short.close();

  // iPhone Home rides up with the composer as the keyboard comes (--kb-offset), stays below the top
  // bar, and comes back to the same place when it goes down.
  const home = await webkitPage(browser, { viewport: { width: 402, height: 874 } });
  await home.goto(`${baseUrl}/index.html?demo=home&platform=ios`, { waitUntil: "networkidle" });
  await home.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "ios", phone: true });
    window.SwarmChat.receive({ type: "inset", top: 116 });
    window.SwarmChat.receive({ type: "setHome", active: [
      { id: "one", title: "First chat", preview: "One", working: true },
      { id: "two", title: "Second chat", preview: "Two", working: true },
    ] });
  });
  await sendDock(home, { height: REST });
  await home.waitForTimeout(450);
  const title = () => home.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return document.querySelector(".home-title").getBoundingClientRect().top;
  });
  const down = await title();
  await sendDock(home, { height: REST + KB, keyboard: KB, duration: 0.3 });
  await home.waitForTimeout(450);
  const up = await title();
  assert(up < down - 40 && up >= 116, `Home must ride up with the keyboard and stay below the top bar: ${JSON.stringify({ down, up })}`);
  await sendDock(home, { height: REST, keyboard: 0, duration: 0.3 });
  await home.waitForTimeout(450);
  const back = await title();
  assert(Math.abs(back - down) < 1, `Home drifted after keyboard dismissal: ${JSON.stringify({ down, up, back })}`);
  await home.close();
  console.log("keyboard motion test: PASSED");
}

// Live work / progress card collapsing at turn end (including silent timer/board wakes where the
// orphan .turn-source folds away alongside the card, tall progress cards, same-session resyncs,
// and readers scrolled near the bottom) must never drop scrollY, shrink scrollHeight, drift the
// last message on screen, or record a SwarmTrace scroll_jump / page_shrink.
async function runCollapseJumpTest(browser, baseUrl, outDir) {
  const page = await webkitPage(browser, { viewport: { width: 1140, height: 1410 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--safe-top", "52px");
    document.documentElement.style.setProperty("--vp-w", "1140px");
    document.documentElement.style.setProperty("--vp-h", "1410px");
  });

  // Anchor timestamps to local midday so the 60-minute history never accidentally straddles midnight
  // (00:00–01:00) and injects an unintended "Today" separator onto the collapsing turn; cross-midnight
  // collapse is covered explicitly in its own case below.
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const baseSec = Math.floor(noon.getTime() / 1000);
  const today0Sec = Math.floor(new Date(noon.getFullYear(), noon.getMonth(), noon.getDate(), 0, 0, 0, 0).getTime() / 1000);

  // `opts.stillWorking`: the turn is still working when the case ends, so the spacer must stay.
  const runCase = (name, setup, trigger, donePred, opts = {}) => page.evaluate(async ({ setupStr, triggerStr, doneStr, stillWorking, baseSec, today0Sec }) => {
    const afterFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    const waitUntil = async (pred, label, timeoutMs = 4000) => {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        if (pred()) return;
        await afterFrame();
      }
      throw new Error(`Timed out waiting for ${label}`);
    };
    const waitSettled = async (readyPred) => {
      let lastScrollAt = performance.now();
      const bump = () => { lastScrollAt = performance.now(); };
      window.addEventListener("scroll", bump, { passive: true });
      try {
        await waitUntil(() => !document.getElementById("root").classList.contains("arriving") && (!readyPred || readyPred()), "setup ready");
        let prevY = -1, prevSH = -1, stable = 0;
        const deadline = performance.now() + 4000;
        while (performance.now() < deadline) {
          await afterFrame();
          const y = Math.round(window.scrollY);
          const sh = document.documentElement.scrollHeight;
          const arriving = document.getElementById("root").classList.contains("arriving");
          if (!arriving && y === prevY && sh === prevSH) stable += 1;
          else { stable = 0; prevY = y; prevSH = sh; }
          // Wait past SwarmTrace's 100ms scroll debounce so session-switch scrolls flush before t0.
          if (stable >= 3 && performance.now() - lastScrollAt >= 160) break;
        }
        await afterFrame();
      } finally {
        window.removeEventListener("scroll", bump);
      }
    };
    const helpers = { afterFrame, waitUntil, waitSettled, base: baseSec, today0: today0Sec };
    const setupFn = eval(`(${setupStr})`);
    const triggerFn = eval(`(${triggerStr})`);
    const doneFn = eval(`(${doneStr})`);
    const anchorId = await setupFn(helpers);
    await waitSettled(() => Boolean(document.querySelector(`[data-block-id="${anchorId}"]`)));

    const anchor = document.querySelector(`[data-block-id="${anchorId}"]`);
    const yBefore = window.scrollY;
    const topBefore = anchor.getBoundingClientRect().top;
    const beforeTrace = window.SwarmTrace ? JSON.parse(window.SwarmTrace.dump(60)).events || [] : [];
    const lastBeforeT = beforeTrace.length ? beforeTrace[beforeTrace.length - 1].t : 0;
    const t0 = Math.max(Date.now() / 1000, lastBeforeT + 0.001);

    const painted = [];
    const scrollEvents = [];
    const easing = () => Boolean(window.SwarmChat.getState().floorEasing);
    let lastEventAt = performance.now();
    const onScroll = () => {
      lastEventAt = performance.now();
      scrollEvents.push({ y: Math.round(window.scrollY), easing: easing() });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    let stop = false;
    const frame = () => {
      setTimeout(() => {
        painted.push({
          y: Math.round(window.scrollY),
          sh: document.documentElement.scrollHeight,
          top: Math.round(anchor.getBoundingClientRect().top),
          easing: easing(),
        });
        if (!stop) requestAnimationFrame(frame);
      }, 0);
    };
    requestAnimationFrame(frame);

    await triggerFn(helpers);
    await waitUntil(() => doneFn() && document.querySelectorAll(".leaving").length === 0, "collapse transition end");
    // Through the collapse itself nothing on screen may move. What comes after it is the turn's
    // spacer easing away, measured on its own below.
    const doneFrames = painted.length;
    // Hold for 4 stable frames and past SwarmTrace's 100ms scroll debounce so any real jump is logged.
    let prevY = -1, prevSH = -1, stable = 0;
    const settleStart = performance.now();
    const settleDeadline = settleStart + 3000;
    while (performance.now() < settleDeadline) {
      await afterFrame();
      const y = Math.round(window.scrollY);
      const sh = document.documentElement.scrollHeight;
      if (y === prevY && sh === prevSH) stable += 1;
      else { stable = 0; prevY = y; prevSH = sh; }
      if (stable >= 4 && performance.now() - Math.max(settleStart, lastEventAt) >= 160) break;
    }
    // Then wait out the spacer easing away (it starts 400 ms after the content last changed), with
    // the frames still being measured: a turn that is over leaves no blank space behind it.
    // `easeFloor` steps per animation frame, and headless Chromium rAF can run ~150 ms/frame on a
    // busy Mac, so 20+ ease frames (e.g. tall card + day separator) need headroom beyond 3 s.
    const spacer = () => document.querySelector("#root > div[aria-hidden='true']:last-child");
    if (!stillWorking) await waitUntil(() => !spacer() || spacer().offsetHeight === 0, "the spacer to ease away", 8000);
    await afterFrame();
    stop = true;
    window.removeEventListener("scroll", onScroll);

    const trace = window.SwarmTrace ? JSON.parse(window.SwarmTrace.dump(10)) : { events: [] };
    const badTrace = (trace.events || []).filter((e) => e.t >= t0 && (e.kind === "scroll_jump" || e.kind === "page_shrink"));
    // The page says which frames are the ease's own (getState.floorEasing): the collapse's
    // frames are the ones before both the transition's end and the first frame of the ease, so a
    // slow machine cannot blame the ease's first step on the collapse.
    const firstEase = painted.findIndex((p) => p.easing);
    const collapseFrames = firstEase >= 0 ? Math.min(doneFrames, firstEase) : doneFrames;
    const collapsed = painted.slice(0, collapseFrames);
    const ys = collapsed.map((p) => p.y);
    const tops = collapsed.map((p) => p.top);
    // How far the page's end ever came up past the bottom of the screen: the spacer may give back
    // what is below the screen (nothing visible moves), never what is on it.
    const over = Math.max(...painted.map((p) => p.y + window.innerHeight - p.sh));
    // The ease afterwards: the most the anchor moved in one frame, and what is left under the turn.
    let easeStep = 0;
    for (let i = Math.max(1, collapseFrames); i < painted.length; i += 1) {
      easeStep = Math.max(easeStep, Math.abs(painted[i].top - painted[i - 1].top));
    }
    const floorEl = document.querySelector("#root > div[aria-hidden='true']:last-child");
    const floorEnd = floorEl ? floorEl.offsetHeight : 0;
    return {
      yBefore: Math.round(yBefore),
      yEnd: Math.round(window.scrollY),
      yDrop: Math.round(yBefore - Math.min(...ys)),
      topDrift: Math.max(...tops.map((t) => Math.abs(t - Math.round(topBefore)))),
      over: Math.round(over),
      scrollEventDrop: scrollEvents.some((e) => !e.easing)
        ? Math.round(yBefore - Math.min(...scrollEvents.filter((e) => !e.easing).map((e) => e.y)))
        : 0,
      easeStep: Math.round(easeStep),
      floorEnd,
      blankEnd: Math.round(window.scrollY + window.innerHeight - (document.documentElement.scrollHeight - floorEnd)),
      badTrace,
    };
  }, { setupStr: setup.toString(), triggerStr: trigger.toString(), doneStr: donePred.toString(), stillWorking: Boolean(opts.stillWorking), baseSec, today0Sec }).then((r) => {
    assert(r.yBefore > 500, `${name}: chat must scroll (yBefore=${r.yBefore})`);
    assert(r.yDrop <= 1, `${name}: scrollY dropped ${r.yDrop}px (${JSON.stringify(r)})`);
    assert(r.topDrift <= 1, `${name}: anchor drifted ${r.topDrift}px (${JSON.stringify(r)})`);
    assert(r.over <= 1, `${name}: the page's end came up ${r.over}px past the screen (${JSON.stringify(r)})`);
    assert(r.scrollEventDrop <= 1, `${name}: scroll event clamped by ${r.scrollEventDrop}px (${JSON.stringify(r)})`);
    assert(r.badTrace.length === 0, `${name}: SwarmTrace recorded jump/shrink: ${JSON.stringify(r.badTrace)}`);
    // Once the turn is over the spacer gives the room back, smoothly and completely.
    if (opts.stillWorking) return;
    assert(r.easeStep <= 20, `${name}: the spacer eased away in one jump of ${r.easeStep}px (${JSON.stringify(r)})`);
    assert(r.floorEnd === 0, `${name}: ${r.floorEnd}px of spacer left under the finished turn (${JSON.stringify(r)})`);
    assert(r.blankEnd <= 1, `${name}: ${r.blankEnd}px of blank left under the finished turn (${JSON.stringify(r)})`);
  });

  // 1. Exact: silent timer wake ends (working -> false, NO_REPLY, orphan .turn-source folds).
  await runCase("silent-wake-collapse",
    async ({ base: now }) => {
      const items = [];
      let ord = 1;
      for (let i = 0; i < 30; i += 1) {
        items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Check ${i}` });
        items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: 巡检平稳，推理 8/8 全绿。` });
      }
      items.push({ id: "w1", ord: ord++, kind: "wake", ts: now - 5, source: "timer" });
      items.push({ id: "t1", ord: ord++, kind: "tool", ts: now - 4, tool: { name: "run_command", act: ["Running", "Ran"], detail: "patrol", status: "done" } });
      window.SwarmChat.receive({
        type: "setSession", sessionId: "cj-1", title: "cj-1", state: "working", working: true,
        look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
        items,
      });
      return "a29";
    },
    async ({ base: now }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "cj-1", state: "idle", working: false,
        backgroundTasks: [{ id: "bg1", label: "12:52 patrol", status: "running" }],
        upsert: [
          { id: "t2", ord: 200, kind: "tool", ts: now - 1, tool: { name: "schedule", act: ["Scheduling", "Scheduled"], detail: "12:52", status: "done" } },
          { id: "nr1", ord: 201, kind: "agent", ts: now, text: "NO_REPLY" },
        ],
      });
    },
    () => !window.SwarmChat.getState().working && Boolean(document.querySelector(".live-area.rest"))
  );
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    await page.screenshot({ path: path.join(outDir, "collapse-jump-after-mac.png") });
  }

  // 2. Tall 8-step progress card collapsing on silent timer wake (197px+ -> 44px / rest-progress).
  await runCase("silent-wake-progress-collapse",
    async ({ base: now }) => {
      const items = [];
      let ord = 1;
      for (let i = 0; i < 30; i += 1) {
        items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Check ${i}` });
        items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: status ok.` });
      }
      items.push({ id: "tp0", ord: ord++, kind: "tool", ts: now - 20, tool: { name: "progress_step", act: ["Updating progress", "Updated progress"], detail: "v4", status: "done" } });
      items.push({ id: "w1", ord: ord++, kind: "wake", ts: now - 5, source: "timer" });
      items.push({ id: "t1", ord: ord++, kind: "tool", ts: now - 4, tool: { name: "run_command", act: ["Running", "Ran"], detail: "patrol", status: "done" } });
      const progress = { groups: [{ title: "Sprint", steps: Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, title: `Step ${i + 1}`, status: i < 4 ? "completed" : "working" })) }] };
      window.SwarmChat.receive({
        type: "setSession", sessionId: "cj-2", title: "cj-2", state: "working", working: true, progress,
        look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
        items,
      });
      return "a29";
    },
    async ({ base: now }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "cj-2", state: "idle", working: false,
        upsert: [{ id: "nr2", ord: 201, kind: "agent", ts: now, text: "NO_REPLY" }],
      });
    },
    () => !window.SwarmChat.getState().working
  );

  // 2b. Explicit cross-midnight variant of case 2: history ends yesterday (23:15–23:44)
  // while the silent wake lands today (00:15), so w1 carries a "Today" day separator that folds away too.
  await runCase("cross-midnight-silent-wake-progress-collapse",
    async ({ today0 }) => {
      const now = today0 + 900; // today 00:15
      const items = [];
      let ord = 1;
      for (let i = 0; i < 30; i += 1) {
        items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Check ${i}` });
        items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: status ok.` });
      }
      items.push({ id: "tp0", ord: ord++, kind: "tool", ts: now - 20, tool: { name: "progress_step", act: ["Updating progress", "Updated progress"], detail: "v4", status: "done" } });
      items.push({ id: "w1", ord: ord++, kind: "wake", ts: now - 5, source: "timer" });
      items.push({ id: "t1", ord: ord++, kind: "tool", ts: now - 4, tool: { name: "run_command", act: ["Running", "Ran"], detail: "patrol", status: "done" } });
      const progress = { groups: [{ title: "Sprint", steps: Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, title: `Step ${i + 1}`, status: i < 4 ? "completed" : "working" })) }] };
      window.SwarmChat.receive({
        type: "setSession", sessionId: "cj-2b", title: "cj-2b", state: "working", working: true, progress,
        look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
        items,
      });
      return "a29";
    },
    async ({ today0 }) => {
      const now = today0 + 900;
      window.SwarmChat.receive({
        type: "patch", sessionId: "cj-2b", state: "idle", working: false,
        upsert: [{ id: "nr2b", ord: 201, kind: "agent", ts: now, text: "NO_REPLY" }],
      });
    },
    () => !window.SwarmChat.getState().working
  );

  // 3. Same-session setSession resync (which calls scrollToBottom) followed by collapse.
  await runCase("resync-then-collapse",
    async ({ waitSettled, base: now }) => {
      const items = [];
      let ord = 1;
      for (let i = 0; i < 30; i += 1) {
        items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Msg ${i}` });
        items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: text.` });
      }
      items.push({ id: "u30", ord: ord++, kind: "user", ts: now - 10, text: "Run check" });
      items.push({ id: "t1", ord: ord++, kind: "tool", ts: now - 5, tool: { name: "run_command", act: ["Running", "Ran"], detail: "check", status: "done" } });
      const msg = {
        type: "setSession", sessionId: "cj-3", title: "cj-3", state: "working", working: true,
        look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
        items,
      };
      window.SwarmChat.receive(msg);
      await waitSettled(() => Boolean(document.querySelector('[data-block-id="u30"]')));
      window.SwarmChat.receive(msg);
      return "u30";
    },
    async ({ base: now }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "cj-3", state: "idle", working: false,
        upsert: [{ id: "nr3", ord: 200, kind: "agent", ts: now, text: "NO_REPLY" }],
      });
    },
    () => !window.SwarmChat.getState().working && Boolean(document.querySelector(".live-area.rest"))
  );

  // 4. Reader scrolled slightly above bottom (stickToBottom === false, within collapse delta of end).
  await runCase("near-bottom-unpinned-collapse",
    async ({ waitSettled, waitUntil, base: now }) => {
      const items = [];
      let ord = 1;
      for (let i = 0; i < 30; i += 1) {
        items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Msg ${i}` });
        items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: text.` });
      }
      items.push({ id: "w1", ord: ord++, kind: "wake", ts: now - 5, source: "timer" });
      items.push({ id: "t1", ord: ord++, kind: "tool", ts: now - 4, tool: { name: "run_command", act: ["Running", "Ran"], detail: "check", status: "done" } });
      window.SwarmChat.receive({
        type: "setSession", sessionId: "cj-4", title: "cj-4", state: "working", working: true,
        look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
        items,
      });
      await waitSettled(() => Boolean(document.querySelector('[data-block-id="a29"]')));
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: -25 }));
      window.scrollTo(0, window.scrollY - 25);
      await waitUntil(() => !window.SwarmChat.getState().stickToBottom, "unpinned scroll");
      return "a29";
    },
    async ({ base: now }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "cj-4", state: "idle", working: false,
        upsert: [{ id: "nr4", ord: 200, kind: "agent", ts: now, text: "NO_REPLY" }],
      });
    },
    () => !window.SwarmChat.getState().working && Boolean(document.querySelector(".live-area.rest"))
  );

  // 5. Progress list shrinking while working (8 steps -> 2 steps) never clamps or shrinks the page.
  await runCase("progress-shrink-while-working",
    async ({ base: now }) => {
      const items = [];
      let ord = 1;
      for (let i = 0; i < 30; i += 1) {
        items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Msg ${i}` });
        items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: text.` });
      }
      items.push({ id: "u30", ord: ord++, kind: "user", ts: now - 10, text: "Track" });
      items.push({ id: "tp1", ord: ord++, kind: "tool", ts: now - 5, tool: { name: "progress_step", act: ["Updating progress", "Updated progress"], detail: "8 steps", status: "done" } });
      const progress8 = { groups: [{ title: "Big", steps: Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, title: `Step ${i + 1}`, status: i < 2 ? "completed" : "pending" })) }] };
      window.SwarmChat.receive({
        type: "setSession", sessionId: "cj-5", title: "cj-5", state: "working", working: true, progress: progress8,
        look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
        items,
      });
      return "u30";
    },
    async ({ base: now }) => {
      const progress2 = { groups: [{ title: "Small", steps: [{ id: "q0", title: "Step 1", status: "working" }, { id: "q1", title: "Step 2", status: "pending" }] }] };
      window.SwarmChat.receive({
        type: "patch", sessionId: "cj-5", state: "working", working: true, progress: progress2,
        upsert: [{ id: "tp2", ord: 200, kind: "tool", ts: now, tool: { name: "progress", act: ["Updating progress", "Updated progress"], detail: "2 steps", status: "done" } }],
      });
    },
    () => document.querySelectorAll(".live-pane .live-row:not(.leaving)").length === 2,
    { stillWorking: true }
  );

  // 6. Working with 2-step progress -> rest-progress snug shrink, then all completed + visible reply -> bare rest.
  await runCase("working-to-rest-progress-shrink",
    async ({ base: now }) => {
      const items = [];
      let ord = 1;
      for (let i = 0; i < 30; i += 1) {
        items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Msg ${i}` });
        items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: text.` });
      }
      items.push({ id: "w1", ord: ord++, kind: "wake", ts: now - 8, source: "timer" });
      items.push({ id: "tp1", ord: ord++, kind: "tool", ts: now - 5, tool: { name: "progress_step", act: ["Updating progress", "Updated progress"], detail: "2 steps", status: "done" } });
      const progress2 = { groups: [{ title: "Track", steps: [{ id: "p0", title: "Step 1", status: "completed" }, { id: "p1", title: "Step 2", status: "working" }] }] };
      window.SwarmChat.receive({
        type: "setSession", sessionId: "cj-6", title: "cj-6", state: "working", working: true, progress: progress2,
        look: { shape: "cercle", color: "#5E6AD2", state: "working", pose: "" },
        items,
      });
      return "a29";
    },
    async ({ base: now }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "cj-6", state: "idle", working: false,
        upsert: [{ id: "nr6", ord: 200, kind: "agent", ts: now, text: "NO_REPLY" }],
      });
    },
    () => !window.SwarmChat.getState().working && Boolean(document.querySelector(".live-area.rest-progress"))
  );

  // The flight recorder tells the spacer handing room back from the conversation getting shorter by
  // the spacer's height when the page's size arrives, not by a flag that later work in the same frame
  // may already have reset (build 449 gate: a 25px cut below the screen was logged as page_shrink).
  const tracePage = await browser.newPage({ viewport: { width: 600, height: 800 } });
  await tracePage.setContent('<main id="root"><div id="block" style="height:300px"></div><div id="fake" style="height:100px"></div></main>');
  await tracePage.addScriptTag({ url: `${baseUrl}/trace.js` });
  const traceKinds = await tracePage.evaluate(async () => {
    const frames = (n) => new Promise((res) => {
      const step = () => (n-- <= 0 ? res() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    });
    const fake = document.getElementById("fake");
    window.SwarmTrace.spacer(false, false, () => fake.offsetHeight);
    await frames(3);
    const t0 = Date.now() / 1000;
    fake.style.height = "75px"; // the spacer gives 25px back, with the giving flag already off
    await frames(3);
    const t1 = Date.now() / 1000;
    document.getElementById("block").style.height = "270px"; // the conversation itself gets 30px shorter
    await frames(3);
    const events = JSON.parse(window.SwarmTrace.dump(10)).events || [];
    const kindIn = (a, b) => events.filter((e) => e.t >= a && (b === undefined || e.t < b) && /^page_/.test(e.kind)).map((e) => e.kind);
    return { spacerCut: kindIn(t0, t1), contentCut: kindIn(t1) };
  });
  await tracePage.close();
  assert(traceKinds.spacerCut.join() === "page_eased", `trace: a spacer-only cut must read as page_eased ${JSON.stringify(traceKinds)}`);
  assert(traceKinds.contentCut.join() === "page_shrink", `trace: content getting shorter must read as page_shrink ${JSON.stringify(traceKinds)}`);

  assert(errors.length === 0, errors.join("\n"));
  await page.close();
  console.log("collapse jump test: PASSED");
}

// (Mac build 414): 385pt of blank stood between the resting avatar and the composer.
// The spacer that keeps a turn from jumping (see runCollapseJumpTest) must never become blank space
// the reader is left with: a width reflow and a draft box give their room straight back, scrolling
// up cuts away what is below the screen (nothing visible moves, and coming back down lands on the
// conversation's end), and a turn that has finished eases the rest away.
// Earlier messages load by themselves when the reader scrolls up near the top, and the text being
// read never moves when they go in above it (, iPhone build 425: a long conversation only
// had the button, which sat under the drawer's top bar). Older items that arrive while the finger is
// still down wait until the page settles; a request that brings nothing for 8 s shows the button.
async function runOlderAutoloadTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  const r = await page.evaluate(async () => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const frame = () => new Promise((res) => requestAnimationFrame(() => res()));
    const PARA = "A paragraph long enough to wrap over several lines on an iPhone screen, so that a page of them is many screens tall.";
    const page = (from, n) => Array.from({ length: n }, (_, i) => ({
      id: `o${from + i}`, ord: from + i, kind: (from + i) % 2 ? "agent" : "user", ts: 1763700000 + from + i, text: `${from + i}. ${PARA}` }));
    const loads = () => (window.__swarmSent || []).filter((m) => m.action === "loadOlder").length;
    const slot = () => document.querySelector("[data-slot='earlier']");
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "setSession", sessionId: "older-auto", state: "idle", hasOlder: true, items: page(1000, 40) });
    await wait(400);
    const out = { startLoads: loads(), startState: slot().dataset.state, slotH: slot().offsetHeight };
    // The reader drags up through the middle: nothing loads yet.
    window.dispatchEvent(new Event("touchstart"));
    const drag = async (to) => {
      for (let i = 0; i < 30 && Math.abs(window.scrollY - to) > 1; i += 1) {
        window.scrollTo(0, window.scrollY + Math.max(-400, Math.min(400, to - window.scrollY)));
        await frame();
      }
    };
    await drag(Math.round(document.documentElement.scrollHeight / 2));
    out.midLoads = loads();
    // Near the top: one request, however many scroll events follow while it is out.
    await drag(300);
    await drag(250);
    await drag(200);
    out.nearLoads = loads();
    out.loadingState = slot().dataset.state;
    out.loadingSlotH = slot().offsetHeight;
    out.spin = getComputedStyle(slot().querySelector(".spinner")).animationName;
    // The older page arrives while the finger is still down: it waits, nothing on screen moves.
    // The block in the middle of the screen, looked up again each time (a render may replace it).
    const midId = () => {
      const cy = window.innerHeight / 2;
      for (const dy of [0, -24, 24, -48, 48]) {
        const el = document.elementFromPoint(200, cy + dy);
        const b = el && el.closest("[data-block-id]");
        if (b) return b.dataset.blockId;
      }
      return null;
    };
    const topOf = (id) => document.querySelector(`[data-block-id="${id}"]`).getBoundingClientRect().top;
    const anchorId = midId();
    const top0 = topOf(anchorId);
    out.anchorId = anchorId;
    window.SwarmChat.receive({ type: "patch", sessionId: "older-auto", upsert: page(920, 80) });
    await frame(); await frame();
    out.heldInDom = !!document.querySelector('[data-block-id="o990"]');
    out.heldMove = topOf(anchorId) - top0;
    // The finger lifts and the page settles: the older page goes in above, the anchor stays put.
    window.dispatchEvent(new Event("touchend"));
    await wait(600);
    out.releasedInDom = !!document.querySelector('[data-block-id="o990"]');
    out.releasedMove = topOf(anchorId) - top0;
    out.releasedScrollY = window.scrollY;
    // A trackpad or wheel scroll up to the top: the next page loads and goes in without a jump.
    const wheelTo = async (to) => {
      for (let i = 0; i < 40 && window.scrollY > to + 1; i += 1) {
        window.scrollTo(0, Math.max(to, window.scrollY - 300));
        window.dispatchEvent(new WheelEvent("wheel", { deltaY: -300 }));
        await frame();
      }
    };
    await wheelTo(150);
    out.wheelLoads = loads();
    await wait(300);
    const anchor2 = midId();
    const top2 = topOf(anchor2);
    window.SwarmChat.receive({ type: "patch", sessionId: "older-auto", upsert: page(840, 80) });
    await wait(300);
    out.wheelInDom = !!document.querySelector('[data-block-id="o850"]');
    out.wheelMove = topOf(anchor2) - top2;
    // A request that brings nothing: after 8 s the button shows in the same slot, and nothing more is asked.
    await wait(200);
    await wheelTo(100);
    out.stuckLoads = loads();
    const realNow = Date.now;
    Date.now = () => realNow() + 9000;
    window.scrollTo(0, window.scrollY - 20);
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    await frame(); await frame();
    window.scrollTo(0, window.scrollY - 20);
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    await frame(); await frame();
    out.timeoutState = slot().dataset.state;
    out.timeoutLoads = loads();
    out.timeoutSlotH = slot().offsetHeight;
    await wait(300);
    window.scrollTo(0, 0);
    await wait(300);
    const btn = slot().querySelector(".earlier-btn").getBoundingClientRect();
    const padTop = parseFloat(getComputedStyle(document.getElementById("root")).paddingTop);
    out.btnTop = btn.top;
    out.btnVisible = getComputedStyle(slot().querySelector(".earlier-btn")).visibility === "visible";
    out.padTop = padTop;
    slot().querySelector(".earlier-btn").click();
    out.clickLoads = loads();
    out.clickState = slot().dataset.state;
    Date.now = realNow;

    //: an 8 s timeout resets waitingFor and auto-retries with bounded backoff (max 2 retries),
    // stopping cleanly once exhausted until the user taps the button or a page arrives.
    let offset = 0;
    Date.now = () => realNow() + offset;
    window.__swarmSent = [];
    const retryLoads = () => (window.__swarmSent || []).filter((m) => m.action === "loadOlder").length;
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "older-retry",
      state: "idle",
      hasOlder: true,
      items: [{ id: "r1", ord: 100, kind: "user", ts: 1763700100, text: "short prompt" }],
    });
    await frame();
    out.retryInit = retryLoads();
    // 1st request times out (>8 s): waitingFor clears, button shows during 2 s backoff, no immediate fire.
    offset = 9000;
    window.SwarmChat.receive({ type: "patch", sessionId: "older-retry", upsert: [{ id: "r2", ord: 101, kind: "thought", ts: 1763700109, text: "step 1" }] });
    await frame();
    out.retryTimeout1Loads = retryLoads();
    out.retryTimeout1State = slot().dataset.state;
    // Past 2 s backoff: auto-retry #1 fires.
    offset = 12000;
    window.SwarmChat.receive({ type: "patch", sessionId: "older-retry", upsert: [{ id: "r3", ord: 102, kind: "thought", ts: 1763700112, text: "step 2" }] });
    await frame();
    out.retry1Loads = retryLoads();
    out.retry1State = slot().dataset.state;
    // Auto-retry #1 also times out (>8 s): enters 4 s backoff.
    offset = 21000;
    window.SwarmChat.receive({ type: "patch", sessionId: "older-retry", upsert: [{ id: "r4", ord: 103, kind: "thought", ts: 1763700121, text: "step 3" }] });
    await frame();
    out.retryTimeout2Loads = retryLoads();
    out.retryTimeout2State = slot().dataset.state;
    // Past 4 s backoff: auto-retry #2 fires.
    offset = 26000;
    window.SwarmChat.receive({ type: "patch", sessionId: "older-retry", upsert: [{ id: "r5", ord: 104, kind: "thought", ts: 1763700126, text: "step 4" }] });
    await frame();
    out.retry2Loads = retryLoads();
    // Auto-retry #2 times out (>8 s): budget exhausted, stays on button even far in the future.
    offset = 35000;
    window.SwarmChat.receive({ type: "patch", sessionId: "older-retry", upsert: [{ id: "r6", ord: 105, kind: "thought", ts: 1763700135, text: "step 5" }] });
    await frame();
    offset = 65000;
    window.SwarmChat.receive({ type: "patch", sessionId: "older-retry", upsert: [{ id: "r7", ord: 106, kind: "thought", ts: 1763700165, text: "step 6" }] });
    await frame();
    out.retryExhaustedLoads = retryLoads();
    out.retryExhaustedState = slot().dataset.state;
    // Manual tap resets retry budget and fires immediately.
    slot().querySelector(".earlier-btn").click();
    out.retryManualLoads = retryLoads();
    out.retryManualState = slot().dataset.state;
    Date.now = realNow;
    return out;
  });
  console.log(`older autoload: ${JSON.stringify(r)}`);
  assert(r.startLoads === 0 && r.startState === "button", `a long conversation at its end asks for nothing: ${JSON.stringify(r)}`);
  assert(r.midLoads === 0, `scrolling through the middle loads nothing: ${r.midLoads}`);
  assert(r.nearLoads === 1 && r.loadingState === "load", `near the top one request goes out and the spinner waits: ${JSON.stringify(r)}`);
  assert(r.spin === "apple-spin", `the waiting spinner spins: ${r.spin}`);
  assert(r.loadingSlotH === r.slotH && r.timeoutSlotH === r.slotH, `the slot keeps its height: ${r.slotH}/${r.loadingSlotH}/${r.timeoutSlotH}`);
  assert(!r.heldInDom && Math.abs(r.heldMove) < 1, `older items wait while the finger is down: inDom=${r.heldInDom} moved ${r.heldMove}`);
  assert(r.releasedInDom && Math.abs(r.releasedMove) < 1, `released older items keep the text in place: inDom=${r.releasedInDom} moved ${r.releasedMove}`);
  assert(r.wheelLoads === 2, `the wheel near the top loads the next page: ${r.wheelLoads}`);
  assert(r.wheelInDom && Math.abs(r.wheelMove) < 1, `a page after the wheel keeps the text in place: inDom=${r.wheelInDom} moved ${r.wheelMove}`);
  assert(r.stuckLoads === 3 && r.timeoutLoads === 3 && r.timeoutState === "button", `a request that brings nothing shows the button and stops asking: ${JSON.stringify(r)}`);
  assert(r.btnVisible && r.btnTop >= r.padTop - 1, `the button sits below the top inset: top ${r.btnTop}, inset ${r.padTop}`);
  assert(r.clickLoads === 4 && r.clickState === "load", `the button asks again: ${r.clickLoads} ${r.clickState}`);
  assert(
    r.retryInit === 1 && r.retryTimeout1Loads === 1 && r.retryTimeout1State === "button" &&
    r.retry1Loads === 2 && r.retry1State === "load" &&
    r.retryTimeout2Loads === 2 && r.retryTimeout2State === "button" &&
    r.retry2Loads === 3 &&
    r.retryExhaustedLoads === 3 && r.retryExhaustedState === "button" &&
    r.retryManualLoads === 4 && r.retryManualState === "load",
    `older timeout recovery bounded auto-retry failed: ${JSON.stringify(r)}`,
  );
  assert(errors.length === 0, `older autoload errors:\n${errors.join("\n")}`);
  await page.close();
}

async function runFloorSpacerTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1140, height: 1410 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  await page.addStyleTag({ content: "*{scrollbar-width:none}" });
  await sendDock(page);

  const helpers = () => page.evaluate(() => {
    window.__fs = {
      afterFrame: () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))),
      floor: () => {
        const el = document.querySelector("#root > div[aria-hidden='true']:last-child");
        return el ? el.offsetHeight : 0;
      },
      content: () => document.documentElement.scrollHeight - window.__fs.floor(),
      // The blank between the conversation's end and the bottom of the screen.
      blank: () => Math.round(window.scrollY + window.innerHeight - window.__fs.content()),
      settle: async (ms) => {
        const end = performance.now() + ms;
        while (performance.now() < end) await window.__fs.afterFrame();
      },
    };
  });

  // Anchor timestamps to local midday so the 60-minute history never straddles midnight (00:00–01:00).
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const baseSec = Math.floor(noon.getTime() / 1000);

  // A tall turn: 30 exchanges, a work card with an 8-step progress list, then the turn ends silently.
  const longTurn = (sessionId, state) => page.evaluate(({ sessionId, state, now }) => {
    const items = [];
    let ord = 1;
    for (let i = 0; i < 30; i += 1) {
      items.push({ id: `u${i}`, ord: ord++, kind: "user", ts: now - 3600 + i * 60, text: `Check ${i}` });
      items.push({ id: `a${i}`, ord: ord++, kind: "agent", ts: now - 3590 + i * 60, text: `Reply ${i}: 巡检平稳，推理 8/8 全绿，下一轮 12:52。` });
    }
    items.push({ id: "tp0", ord: ord++, kind: "tool", ts: now - 20, tool: { name: "progress_step", act: ["Updating progress", "Updated progress"], detail: "v4", status: "done" } });
    items.push({ id: "w1", ord: ord++, kind: "wake", ts: now - 5, source: "timer" });
    items.push({ id: "t1", ord: ord++, kind: "tool", ts: now - 4, tool: { name: "run_command", act: ["Running", "Ran"], detail: "patrol", status: "done" } });
    const progress = { groups: [{ title: "Sprint", steps: Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, title: `Step ${i + 1}`, status: i < 4 ? "completed" : "working" })) }] };
    window.SwarmChat.receive({
      type: "setSession", sessionId, title: sessionId, state, working: state === "working", progress,
      look: { shape: "cercle", color: "#5E6AD2", state: state === "working" ? "working" : "waiting", pose: "" },
      items,
    });
  }, { sessionId, state, now: baseSec });

  // 1. The window (or the pane) gets wider: text reflows shorter and must not leave blank space.
  await helpers();
  await longTurn("fs-1", "idle");
  await page.waitForTimeout(700);
  await page.evaluate(() => window.__fs.settle(400));
  await page.setViewportSize({ width: 1500, height: 1410 });
  await page.evaluate(() => window.__fs.settle(700));
  let r = await page.evaluate(() => ({ floor: window.__fs.floor(), blank: window.__fs.blank() }));
  assert(r.floor === 0 && r.blank <= 1, `a wider window must leave no blank space: ${JSON.stringify(r)}`);
  await page.setViewportSize({ width: 1140, height: 1410 });
  await page.evaluate(() => window.__fs.settle(700));
  r = await page.evaluate(() => ({ floor: window.__fs.floor(), blank: window.__fs.blank() }));
  assert(r.floor === 0 && r.blank <= 1, `a narrower window must leave no blank space: ${JSON.stringify(r)}`);

  // 2. A spacer standing while the turn works: scrolling up cuts away what is below the screen
  // without moving anything on it, and coming back down lands on the conversation's end.
  await longTurn("fs-2", "working");
  await page.waitForTimeout(700);
  r = await page.evaluate(async (baseSec) => {
    const { afterFrame, settle, floor, blank, content } = window.__fs;
    await settle(400);
    // Progress changes no longer shrink the footer. Exercise the same spacer
    // invariant with a reply that contracts in place (e.g. update_message) while the turn works.
    window.SwarmChat.receive({ type: "patch", sessionId: "fs-2",
      upsert: [{ id: "text", ord: 490, kind: "agent", text: "Working on it.\n\n".repeat(5) }] });
    await settle(900);
    window.SwarmChat.receive({
      type: "patch", sessionId: "fs-2", state: "working", working: true,
      progress: { groups: [{ title: "Sprint", steps: [{ id: "q0", title: "Step 1", status: "working" }] }] },
      upsert: [{ id: "text", ord: 490, kind: "agent", text: "Done." }, { id: "tp1", ord: 500, kind: "tool", ts: baseSec, tool: { name: "progress", act: ["Updating progress", "Updated progress"], detail: "1 step", status: "done" } }],
    });
    await settle(700);
    const held = floor();
    const anchor = document.querySelector('[data-block-id="a29"]');
    const topBefore = anchor.getBoundingClientRect().top;
    // The reader goes up 300px (a trackpad, as the Mac sends it: the move, then the wheel event).
    // What is on screen may only move by what the reader scrolled: the spacer being cut away below
    // the screen moves nothing (the drift is the anchor's move plus the scroll's, which cancel out).
    let drift = 0;
    for (let i = 0; i < 10; i += 1) {
      const top0 = anchor.getBoundingClientRect().top;
      const y0 = window.scrollY;
      window.scrollTo(0, y0 - 30);
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: -30 }));
      await afterFrame();
      drift = Math.max(drift, Math.abs((anchor.getBoundingClientRect().top - top0) + (window.scrollY - y0)));
    }
    await settle(400);
    const upFloor = floor();
    // Back down to the end: the conversation's end, not a blank page.
    window.scrollTo(0, document.documentElement.scrollHeight);
    await settle(400);
    return { held, drift: Math.round(drift), upFloor, backBlank: blank(), end: Math.round(document.documentElement.scrollHeight - content()) };
  }, baseSec);
  assert(r.held > 40, `the contracting reply's room must be held while the turn works (${r.held}px)`);
  assert(r.drift <= 1, `cutting the spacer moved what is on screen by ${r.drift}px (${JSON.stringify(r)})`);
  assert(r.upFloor === 0, `scrolling up must cut the spacer away at once (${r.upFloor}px left)`);
  assert(r.backBlank <= 1 && r.end <= 1, `scrolling back down must land on the conversation's end: ${JSON.stringify(r)}`);

  // 3. The (native) draft box grows and shrinks back at idle: no blank space stays under the turn.
  await longTurn("fs-3", "idle");
  await page.waitForTimeout(700);
  r = await page.evaluate(async () => {
    const { settle, floor, blank } = window.__fs;
    await settle(400);
    // The app's `dock`: four more lines in the draft, then back to one.
    const dock = (height) => window.SwarmChat.receive({ type: "dock", height, keyboard: 0, panel: [16, innerWidth - 32, height - 8] });
    dock(208);
    await settle(700);
    const grown = floor();
    dock(120);
    await settle(900);
    return { grown, floor: floor(), blank: blank() };
  });
  assert(r.grown === 0, `typing a draft must not leave a spacer (${r.grown}px)`);
  assert(r.floor === 0 && r.blank <= 1, `a draft box shrinking back must leave no blank space: ${JSON.stringify(r)}`);

  assert(errors.length === 0, errors.join("\n"));
  await page.close();
  console.log("floor spacer test: PASSED");
}

// Code blocks wrap instead of scrolling sideways, keep their copy button, and are highlighted.
// A picture in your message takes its final size before it loads (from the w/h the runner or the
// composer sends), so the conversation keeps its length while it downloads (the user, build 353).
function solidPng(w, h) {
  const zlib = require("zlib");
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x55)]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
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

// A table streaming in while the page follows the bottom must not shake. WebKit only: a new size
// container (the table's wrap) each frame put the scroll position back (build 122). Skipped when
// Playwright's WebKit is not installed.
async function runTableStreamTest(baseUrl) {
  let webkit;
  try {
    webkit = await playwright.webkit.launch();
  } catch (_) {
    console.log("table stream test: SKIPPED (no WebKit)");
    return;
  }
  try {
    const rows = Array.from({ length: 10 }, (_, i) => `| exp-${i} | 训练 ${i * 3} 步后 loss 降到 0.${40 - i} | 在 mac-mini 上跑完，日志在 ~/runs/exp-${i}/train.log，峰值显存 ${20 + i} GB | ${i % 2 ? "通过" : "待复查，需要再看一下 checkpoint 和评测集的差异"} |`).join("\n");
    const TEXT = "结果汇总如下：\n\n| 实验 | 结果 | 说明 | 状态 |\n|---|---|---|---|\n" + rows + "\n\n以上就是全部。";
    for (const c of [{ name: "mac", platform: "mac", width: 1100, height: 900 }, { name: "iphone", platform: "ios", width: 393, height: 852 }]) {
      const page = await webkit.newPage({ viewport: { width: c.width, height: c.height } });
      await page.goto(`${baseUrl}/index.html?demo=chat&platform=${c.platform}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(300);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(300);
      const back = await page.evaluate(async (TEXT) => {
        let last = window.scrollY;
        let worst = 0;
        let on = true;
        const tick = () => {
          worst = Math.max(worst, last - window.scrollY);
          last = window.scrollY;
          if (on) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        send({ state: "working", upsert: [{ id: "u899", ord: 899, kind: "user", text: "汇总一下" }] });
        await wait(300);
        for (let n = 0; n < TEXT.length;) {
          n = Math.min(TEXT.length, n + 6 + Math.floor(Math.random() * 10));
          send({ upsert: [{ id: "live900", ord: 900, kind: "agent", live: true, text: TEXT.slice(0, n) }] });
          await wait(125);
        }
        await wait(1000);
        on = false;
        return worst;
      }, TEXT);
      assert(back < 2, `table stream ${c.name}: the page jumped back ${back}px while following the bottom`);
      await page.close();
    }
    console.log("table stream test: PASSED");
  } finally {
    await webkit.close();
  }
}

// Opening another chat must land at its end without a visible scroll: no frame where the
// transcript's end sits off the bottom, even when something in the last answer finishes loading
// just after (build 126 glided there over 400 ms).
// The same agent shows the same mark wherever it appears on the page: in a chip in the text, in the
// board's rows and in the progress card, its badge follows the members' state the app sends (from
// AppModel.agentState, the one source), and no style hides the badge in one place but not another.
async function runAgentStateTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 } });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  const worker = { name: "traj-fill", label: "1129 轨迹补充", conversation: "conv-traj", shape: "flask", color: "#A24A26" };
  const marks = () => page.evaluate(() => {
    const key = "@conv-traj";
    return [...document.querySelectorAll(".badge-corner[data-bb]")].filter((b) => b.dataset.bb === key && !b.closest(".live-avatar")).map((b) => {
      const spin = b.querySelector(".badge-ring"), ask = b.querySelector(".badge-ask");
      const shown = (el) => Boolean(el) && el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== "hidden";
      const where = b.closest(".member-ref") ? "chip" : b.closest(".board-who") ? "board" : b.closest(".progress-marks") ? "progress" : "other";
      return { where, spin: shown(spin), ask: shown(ask) };
    });
  });
  await page.evaluate((w) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "coord", state: "idle", hasOlder: false,
      members: [Object.assign({ state: "working", pose: "" }, w)],
      items: [{ id: "s1", ord: 1, kind: "agent", ts: 1763700000,
        text: "已让 [1129 轨迹补充](conversation://conv-traj) 按方案 A 生成，`@traj-fill` 跑完告诉你。" }] });
  }, worker);
  await page.waitForTimeout(200);
  const working = await marks();
  assert(working.length >= 2 && working.every((m) => m.spin && !m.ask), `Working agent carries the rim arc everywhere: ${JSON.stringify(working)}`);

  await page.evaluate((w) => {
    window.SwarmChat.receive({ type: "patch", sessionId: "coord", members: [Object.assign({ state: "waiting", pose: "" }, w)] });
  }, worker);
  await page.waitForTimeout(200);
  const idle = await marks();
  assert(idle.length === working.length && idle.every((m) => !m.spin && !m.ask), `Idle agent: no mark spins: ${JSON.stringify(idle)}`);

  await page.evaluate((w) => {
    window.SwarmChat.receive({ type: "patch", sessionId: "coord", members: [Object.assign({ state: "asking", pose: "" }, w)] });
  }, worker);
  await page.waitForTimeout(200);
  const asking = await marks();
  assert(asking.every((m) => m.ask && !m.spin), `Asking agent: every mark has the dot: ${JSON.stringify(asking)}`);

  // Only the conversation's own avatar in its live card leaves the badge out (its row says what it does).
  const hiding = await page.evaluate(() => {
    const out = [];
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch (_) { continue; }
      for (const r of rules) {
        if (r.selectorText && /badge-(corner|ring|ask)/.test(r.selectorText) && /display:\s*none|visibility:\s*hidden|opacity:\s*0[;\s]/.test(r.cssText)) out.push(r.selectorText);
      }
    }
    return out;
  });
  assert(hiding.every((sel) => sel === ".live-status-mark .badge-corner"), `No place hides an agent's badge: ${JSON.stringify(hiding)}`);

  // Working after it wrote text: the capsule under the text says so (after a moment, in case the text ends
  // the turn); not working, it rests as the bare avatar.
  const look = { shape: "server", color: "#9A3550", state: "working", pose: "" };
  const card = () => page.evaluate(() => {
    const a = document.querySelector(".live-area");
    return a ? { rest: a.classList.contains("rest"), text: (a.querySelector(".live-capsule-text") || a.querySelector(".live-pane"))?.textContent.trim() || "" } : null;
  });
  await page.evaluate((look) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "after-text", state: "working", working: true, hasOlder: false, look,
      items: [{ id: "u1", ord: 1, kind: "user", ts: Date.now() / 1000 - 60, text: "go" },
              { id: "a1", ord: 2, kind: "agent", ts: Date.now() / 1000 - 30, text: "正在把新文件写入 FMG，校验完后发到群里。" }] });
  }, look);
  await page.waitForTimeout(300);
  const early = await card();
  // The work capsule replaces the resting avatar after AFTER_TEXT_MS (3 s, app.js): wait for it, bounded,
  // instead of a 3.2 s sleep that leaves a busy Mac under half a second of slack.
  await page.waitForFunction(() => {
    const a = document.querySelector(".live-area");
    return a && !a.classList.contains("rest") && /Working on your request/.test((a.querySelector(".live-capsule-text") || a).textContent);
  }, null, { timeout: 6000 }).catch(() => {});
  const later = await card();
  assert(early && early.rest && later && !later.rest && later.text.includes("Working on your request"), `Working after text shows 开始处理你的请求: ${JSON.stringify({ early, later })}`);
  await page.evaluate((look) => {
    window.SwarmChat.receive({ type: "patch", sessionId: "after-text", state: "idle", working: false, look: Object.assign({}, look, { state: "waiting" }) });
  }, look);
  await page.waitForTimeout(400);
  const ended = await card();
  assert(ended && ended.rest, `Turn ended: the card rests: ${JSON.stringify(ended)}`);
  await page.context().close();
  console.log("agent state test: PASSED");
}

// Two agents whose automatic looks hash alike (91 looks:, @usage-401 and
// @floor-spacer-gap both capsule/attentif/#B8309A) each show only their own state: one asking must
// not put the orange dot on the other's chip, nor the page's own look, nor a spinner or checkmark,
// and an agent that leaves the members rests instead of keeping its last badge.
async function runBadgeCollisionTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 } });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  const LOOK = { shape: "code", color: "#5C3C96" };
  const usage = Object.assign({ id: "conv-usage", name: "usage-401", label: "Usage 401 修复", conversation: "conv-usage" }, LOOK);
  const floor = Object.assign({ id: "conv-floor", name: "floor-spacer-gap", label: "Floor spacer", conversation: "conv-floor" }, LOOK);
  const chips = () => page.evaluate(() => [...document.querySelectorAll(".member-ref")].map((el) => {
    const b = el.querySelector(".badge-corner");
    return {
      name: el.querySelector(".member-ref-name").textContent,
      look: (el.querySelector("svg.badge") || { dataset: {} }).dataset.bk || "",
      ask: Boolean(b && b.querySelector(".badge-ask")),
      spin: Boolean(b && b.querySelector(".badge-ring")),
    };
  }));
  const send = (type, members, look) => page.evaluate(([type, members, look]) => {
    const msg = { type, sessionId: "agentix", state: "idle", hasOlder: false, members, look };
    if (type === "setSession") {
      msg.items = [{ id: "a1", ord: 1, kind: "agent", ts: Date.now() / 1000 - 5, text: "@usage-401 已归档，@floor-spacer-gap 在等你确认。" }];
    }
    window.SwarmChat.receive(msg);
  }, [type, members, look]);
  const st = (m, state, pose) => Object.assign({}, m, { state, pose: pose || "" });

  // The page's own look is the same too, and working: it lights neither chip.
  await send("setSession", [st(usage, "waiting"), st(floor, "asking")], Object.assign({ state: "working", pose: "" }, LOOK));
  await page.waitForTimeout(200);
  const first = await chips();
  const u1 = first.find((c) => c.name === "Usage 401 修复"), f1 = first.find((c) => c.name === "Floor spacer");
  assert(u1 && f1 && u1.look === f1.look, `both chips draw the same look: ${JSON.stringify(first)}`);
  assert(f1.ask && !f1.spin, `asking agent has the orange dot: ${JSON.stringify(first)}`);
  assert(!u1.ask && !u1.spin, `idle agent with the same look stays quiet with no badge: ${JSON.stringify(first)}`);

  // States swap: each chip follows its own agent.
  await send("patch", [st(usage, "working"), st(floor, "waiting")], Object.assign({ state: "waiting", pose: "" }, LOOK));
  await page.waitForTimeout(200);
  const second = await chips();
  const u2 = second.find((c) => c.name === "Usage 401 修复"), f2 = second.find((c) => c.name === "Floor spacer");
  assert(u2.spin && !u2.ask, `working agent carries the spinner: ${JSON.stringify(second)}`);
  assert(!f2.spin && !f2.ask, `idle agent with the same look shows no badge: ${JSON.stringify(second)}`);

  // Asking again, then gone from the members: its mark rests instead of keeping the dot.
  await send("patch", [st(usage, "working"), st(floor, "asking")], Object.assign({ state: "waiting", pose: "" }, LOOK));
  await page.waitForTimeout(100);
  await send("patch", [st(usage, "working")], Object.assign({ state: "waiting", pose: "" }, LOOK));
  await page.waitForTimeout(200);
  const gone = await page.evaluate((floor) => window.Badge.svg(floor, 18), floor);
  assert(!gone.includes("badge-ask") && !gone.includes("badge-ring"), `an agent that left the members keeps no badge: ${gone}`);
  await page.context().close();
  console.log("badge collision test: PASSED");
}

// Badges: the glyph, with no face, in the swatch of the stored color, still in
// every state; a working chip and the live avatar have an arc running round the rim; a
// hollow subagent is a dashed ring with no disc; dark mode darkens the disc; a color picked before
// the badges lands on its nearest swatch.
async function runBadgeRenderTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 } });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  const out = await page.evaluate(async () => {
    const tick = () => new Promise((r) => setTimeout(() => requestAnimationFrame(r), 60));
    const own = { shape: "rocket", color: "#22663A", state: "working", pose: "" };
    window.SwarmChat.receive({
      type: "setSession", sessionId: "badge-live", state: "working", working: true, hasOlder: false, look: own,
      members: [
        { id: "m-idle", name: "done-worker", label: "已完成", shape: "doc", color: "#39429E", state: "waiting", pose: "" },
        { id: "m-bg", name: "bg-worker", label: "后台任务", shape: "terminal", color: "#22663A", state: "waiting", pose: "working" },
        { id: "m-work", name: "busy-worker", label: "处理中", shape: "bug", color: "#0099D4", state: "working", pose: "speaking" },
        { id: "m-sub", name: "sub", label: "Sub", shape: "bug", color: "#0099D4", hollow: true, state: "working", pose: "" },
      ],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: Date.now() / 1000 - 20, text: "status" },
        { id: "i0", ord: 2, kind: "inbox", sender: "busy-worker", seq: 1, ts: Date.now() / 1000 - 10, text: "started" },
        { id: "a1", ord: 3, kind: "agent", ts: Date.now() / 1000 - 2, text: "@done-worker 已完成，@bg-worker 空闲带后台任务，@busy-worker 仍在运行。\n\n## @busy-worker" },
      ],
    });
    await tick();
    const live = document.querySelector(".live-avatar svg.badge");
    const chip = (id) => document.querySelector(`.agent-body .member-ref .badge-corner[data-bb="@${id}"]`);
    const svgOf = (id) => chip(id) && chip(id).parentElement.querySelector("svg.badge");
    const bgFill = (el) => el && getComputedStyle(el.querySelector(".badge-bg")).fill;
    const work = svgOf("m-work");
    const spin = chip("m-work") && chip("m-work").querySelector(".badge-ring");
    // Every working rim arc (inline body, heading, source line, live avatar) must stay concentric
    // with its badge disc and clear of the agent's name, regardless of rendered badge size.
    const ringGeometry = [...document.querySelectorAll(".badge-ring")].map((r) => {
      const mark = r.closest(".badge-mark");
      const disc = mark.querySelector("svg.badge").getBoundingClientRect();
      const rb = r.getBoundingClientRect();
      const cs = getComputedStyle(r);
      const name = mark.closest(".member-ref")?.querySelector(".member-ref-name")?.getBoundingClientRect();
      const ringW = +parseFloat(cs.width).toFixed(2);
      const ringCx = rb.left + rb.width / 2;
      return {
        host: mark.closest(".turn-source") ? "source" : mark.closest(".live-avatar") ? "live" : mark.closest("h2") ? "h2" : "body",
        discW: +disc.width.toFixed(2),
        ringW,
        ringH: +parseFloat(cs.height).toFixed(2),
        dx: +(ringCx - (disc.left + disc.width / 2)).toFixed(2),
        dy: +((rb.top + rb.height / 2) - (disc.top + disc.height / 2)).toFixed(2),
        overlap: name ? +(ringCx + ringW / 2 - name.left).toFixed(2) : null,
      };
    });
    const lightBg = bgFill(work);
    document.documentElement.setAttribute("data-theme", "dark");
    await tick();
    const darkBg = bgFill(work);
    document.documentElement.removeAttribute("data-theme");
    const hollow = document.createElement("div");
    hollow.innerHTML = window.Badge.svg({ shape: "bug", color: "#215B8B", hollow: true }, 24);
    const ring = hollow.querySelector("svg circle");
    return {
      liveKey: live && live.dataset.bk,
      liveRing: Boolean(document.querySelector(".live-avatar .badge-corner .badge-ring")),
      liveFace: live ? live.querySelectorAll("g > circle").length : -1,
      liveGlyph: live ? live.querySelectorAll("g > path").length : 0,
      idleCorner: chip("m-idle") ? chip("m-idle").innerHTML : null,
      bgCorner: chip("m-bg") ? chip("m-bg").innerHTML : null,
      workKey: work && work.dataset.bk,
      spinAnim: spin ? getComputedStyle(spin).animationName : "",
      breathAnim: spin && spin.querySelector("circle") ? getComputedStyle(spin.querySelector("circle")).animationName : "",
      ringGeometry,
      lightBg, darkBg,
      skyTint: window.Badge.swatch("#0099D4").tint,
      grayTint: window.Badge.swatch("#8E8E93").name,
      hollowDash: ring && ring.getAttribute("stroke-dasharray"),
      hollowDisc: Boolean(hollow.querySelector(".badge-bg")),
      hollowCorner: Boolean(hollow.querySelector(".badge-corner")),
    };
  });
  assert(out.liveKey === "rocket/#22663A" && out.liveRing && out.liveFace === 0 && out.liveGlyph === 2, `live avatar: the glyph with no face, and the rim arc while its agent works: ${JSON.stringify(out)}`);
  assert(out.idleCorner === "", `an idle chip shows nothing at its corner: ${JSON.stringify(out)}`);
  assert(out.bgCorner === "", `a waiting chip with legacy working pose shows nothing at its corner: ${JSON.stringify(out)}`);
  assert(out.workKey === "bug/#0099D4" && out.spinAnim === "badge-turn" && out.breathAnim === "badge-breathe", `a working chip carries the arc running and breathing round its rim: ${JSON.stringify(out)}`);
  assert(["source", "body", "h2", "live"].every((h) => out.ringGeometry.some((g) => g.host === h)) && out.ringGeometry.every((g) => Math.abs(g.ringW - g.discW) <= 0.5 && Math.abs(g.ringH - g.discW) <= 0.5 && Math.abs(g.dx) <= 0.5 && Math.abs(g.dy) <= 0.5 && (g.overlap == null || g.overlap <= 0.5)), `every working rim arc must match its disc size and stay concentric without overlapping the name: ${JSON.stringify(out.ringGeometry)}`);
  assert(out.lightBg === "rgb(217, 234, 247)" && out.darkBg && out.darkBg !== out.lightBg, `an old blue lands on sky, darker in dark mode: ${JSON.stringify(out)}`);
  assert(out.skyTint === "#D9EAF7" && out.grayTint === "slate", `old colors map to the nearest swatch: ${JSON.stringify(out)}`);
  assert(out.hollowDash === "2.2 1.6" && !out.hollowDisc && !out.hollowCorner, `a hollow badge is a dashed ring: ${JSON.stringify(out)}`);
  await page.context().close();
  console.log("badge render test: PASSED");
}

// the user never knows an agent's id: every place in the transcript names it by its label (the native
// composer's @ menu does the same, Mentions.swift).
async function runAgentNameTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 } });
  await page.addInitScript(() => {
    window.__nativePosts = [];
    window.webkit = { messageHandlers: { swarm: { postMessage(m) { window.__nativePosts.push(m); } } } };
  });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  const members = [
    { name: "notes-curator", label: "整理笔记", conversation: "conv-notes", shape: "goutte", color: "#FF9500", state: "waiting", pose: "" },
    { name: "dx-km-watch", label: "盯WikiDocs更新", conversation: "conv-dx", shape: "hexagone", color: "#34C759", state: "working", pose: "" },
  ];
  await page.evaluate((members) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "coord", state: "idle", hasOlder: false, members,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: 1763700000, text: "@notes-curator 先停一下" },
        { id: "a1", ord: 2, kind: "agent", ts: 1763700010, text: "已经让 @notes-curator 停下，@dx-km-watch 继续盯。" },
      ] });
  }, members);
  await page.waitForTimeout(250);
  const shown = await page.evaluate(() => ({
    user: [...document.querySelectorAll(".mention-chip")].map((e) => e.textContent),
    agent: [...document.querySelectorAll(".member-ref .member-ref-name")].map((e) => e.textContent),
    text: document.querySelector("[data-slot='blocks']").textContent,
  }));
  assert(shown.user.includes("@整理笔记"), `your own @id reads as the name: ${JSON.stringify(shown.user)}`);
  assert(shown.agent.includes("整理笔记") && shown.agent.includes("盯WikiDocs更新"), `an agent's @id shows the name: ${JSON.stringify(shown.agent)}`);
  assert(!/notes-curator|dx-km-watch/.test(shown.text), `no id left in the transcript: ${shown.text}`);

  await page.context().close();
  console.log("agent name test: PASSED");
}

// One agent, one mark (DESIGN.md "Agent marks"): the page never makes a mark. @id and
// conversation links and board chips all draw the shape, face and color the app sent, for members of
// this swarm and for agents of other groups alike (the user, build 331: the @ menu drew its own marks).
async function runAgentMarkTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 } });
  // The app's board table, as AppModel.look(of:) gives it: every answer the page gets comes from it.
  const board = [
    { name: "kuvub", label: "MCP 说明", session: "conv-kuvub", shape: "plug", color: "#215B8B" },
    { name: "monitor-skill", label: "监控技能设计", session: "conv-mon", shape: "eye", color: "#875A0B" },
    { name: "acme", label: "acme", session: "conv-mt", shape: "asterisk", color: "#22663A" },
  ];
  await page.addInitScript((board) => {
    window.webkit = { messageHandlers: { swarm: { postMessage() {} } } };
    window.SwarmDemoComplete = (path) => {
      if (path.startsWith("/v1/agent-labels")) {
        const looks = {};
        for (const a of board) looks[a.name] = looks[a.session] = { shape: a.shape, color: a.color, name: a.name, label: a.label, conversation: a.session };
        return { labels: Object.fromEntries(board.map((a) => [a.name, a.label])), looks };
      }
      return null;
    };
  }, board);
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  const kuvub = board[0];
  await page.evaluate((k) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "conv-lead", state: "idle", hasOlder: false,
      members: [{ name: k.name, label: k.label, conversation: k.session, shape: k.shape, color: k.color, state: "waiting", pose: "" }],
      items: [{ id: "a1", ord: 1, kind: "agent", ts: 1763700000,
        text: "@kuvub 写完了，@monitor-skill 在等审阅，[acme](conversation://conv-mt) 继续跑，`kuvub` 已合并。" }] });
  }, kuvub);
  await page.waitForTimeout(300);
  const seen = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll(".member-ref, .board-who")) {
      const name = (el.querySelector(".member-ref-name") || el).textContent.trim();
      const svg = el.querySelector("svg.badge");
      out.push({ where: el.className.split(" ")[0], name, key: svg ? svg.dataset.bk || "disc" : "none" });
    }
    return out;
  });
  for (const a of board) {
    const want = `${a.shape}/${a.color}`;
    const marks = seen.filter((m) => m.name === a.label);
    assert(marks.some((m) => m.where === "member-ref"), `${a.label} shows in the message: ${JSON.stringify(seen)}`);
    assert(marks.every((m) => m.key === want), `${a.label} has one mark everywhere (${want}): ${JSON.stringify(marks)}`);
  }
  await page.context().close();
  console.log("agent mark test: PASSED");
}

// Agent ids in text (DESIGN.md "Agent marks"): an agent's @id never shows raw. A member of the open
// group, an agent of another group and a deleted one in a reply, a board tool's row and the board pane;
// a chip never breaks between its mark and its name; inline code stays literal.
// A turn the user did not start opens with its source line: the waking agent's chip (a tap opens the
// post), an alarm or terminal glyph for its own wake-ups, a failed worker's chip; the time at its end
// and no centred time line for that turn. the user's own turns get none.
async function runTurnSourceTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 393, height: 852 } });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  const now = new Date();
  const y0 = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 0, 0).getTime() / 1000);
  const t0 = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8, 0, 0).getTime() / 1000);
  const members = [{ name: "digest", conversation: "c-d", shape: "galet", color: "#34C759", state: "waiting" },
    { name: "uploader", conversation: "c-u", shape: "hexagone", color: "#AF52DE", state: "waiting" }];
  await page.evaluate(({ y0, t0, members }) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "src", state: "idle", hasOlder: false, members, items: [
      { id: "b0", ord: 0, kind: "inbox", cite: "run the brief", sender: "digest", seq: 1, ts: y0, text: "the brief for @uploader and [Digest](conversation://c-d)" },
      { id: "u1", ord: 1, kind: "user", ts: y0 + 60, text: "go" },
      { id: "a1", ord: 2, kind: "agent", ts: y0 + 65, text: "ok" },
      // Crosses midnight into Today: centered "今天 HH:MM" heading, source line keeps HH:MM only.
      { id: "i1", ord: 3, kind: "inbox", sender: "digest", seq: 4, postTitle: "模板好了", ts: t0, text: "body" },
      { id: "i1p1", ord: 3, kind: "inbox", sender: "uploader", seq: 5, ts: t0, text: "also" },
      // Agent worked 7 min after source line before first reply (< 15m): no duplicate separator.
      { id: "a2", ord: 4, kind: "agent", ts: t0 + 420, text: "read them" },
      // Second agent reply 16 min later in same turn: gets centered HH:MM time separator (no bare arc).
      { id: "a2b", ord: 5, kind: "agent", ts: t0 + 420 + 960, text: "follow up" },
      // the user message 20 min later: gets centered HH:MM time separator, no right-aligned .user-time.
      { id: "u2", ord: 6, kind: "user", ts: t0 + 420 + 960 + 1200, text: "status?" },
      { id: "a2c", ord: 7, kind: "agent", ts: t0 + 420 + 960 + 1205, text: "all green" },
      { id: "i2", ord: 8, kind: "inbox", sender: "lead", source: "wake", seq: 6, ts: t0 + 3600, text: "check" },
      { id: "a3", ord: 9, kind: "agent", ts: t0 + 3605, text: "checked" },
      { id: "i3", ord: 10, kind: "inbox", sender: "agentix", seq: 7, ts: t0 + 4000, text: "uploader's turn failed" },
      { id: "a4", ord: 11, kind: "agent", ts: t0 + 4010, text: "retrying" },
      { id: "w1", ord: 12, kind: "wake", source: "task", text: "", ts: t0 + 5000 },
      { id: "a5", ord: 13, kind: "agent", ts: t0 + 5005, text: "done" },
      { id: "i4", ord: 14, kind: "inbox", sender: "agentix", seq: 8, ts: t0 + 6000, text: "App bug" },
      { id: "a6", ord: 15, kind: "agent", ts: t0 + 6005, text: "triaged" },
      { id: "i5", ord: 16, kind: "inbox", sender: "agentix", seq: 9, ts: t0 + 7000, text: "notice" },
      { id: "a7", ord: 17, kind: "agent", ts: t0 + 7005, text: "noted" },
      { id: "i6", ord: 18, kind: "inbox", sender: "ghost", seq: 10, ts: t0 + 8000, text: "who" },
      { id: "a8", ord: 19, kind: "agent", ts: t0 + 8005, text: "answered" },
    ] });
  }, { y0, t0, members });
  await page.waitForTimeout(500);
  const got = await page.evaluate(() => ({
    lines: [...document.querySelectorAll(".turn-source")].map((el) => ({
      who: [...el.querySelectorAll(".turn-source-who, .turn-source-system")].map((w) => w.textContent),
      glyph: [...el.querySelectorAll(".turn-source-glyph")].map((g) => g.querySelector(".turn-source-mark") ? "agentix" : g.textContent),
      dot: el.querySelectorAll(".member-ref.unknown").length,
      arcs: getComputedStyle(el, "::before").content === "none" ? 0 : 1,
      time: el.querySelector(".turn-source-time").textContent,
      bare: el.classList.contains("turn-time"),
      oneLine: el.getBoundingClientRect().height < 30,
    })),
    seps: [...document.querySelectorAll(".time-sep")].map((el) => el.textContent),
    userTimes: [...document.querySelectorAll(".block-user")].map((el) => el.querySelector(".user-time")?.textContent || ""),
    brief: [...document.querySelectorAll(".block-user")].map((el) => ({
      who: el.querySelector(".user-from .member-ref")?.textContent || "",
      time: el.querySelector(".user-from .turn-source-time")?.textContent || "",
      text: el.querySelector(".user-text")?.textContent || "",
      spans: [...el.querySelectorAll(".user-text .member-ref .member-ref-name")].map((n) => n.textContent),
    })),
    // The source line at Claude's 13 pt; the brief header keeps --font-ui; clock times at --font-sub.
    fonts: (() => {
      const px = (sel) => getComputedStyle(document.querySelector(sel)).fontSize;
      const root = getComputedStyle(document.documentElement);
      return {
        ui: root.getPropertyValue("--font-ui").trim(), sub: root.getPropertyValue("--font-sub").trim(),
        source: px(".turn-source"), sourceChip: px(".turn-source .member-ref"), from: px(".user-from"),
        sourceTime: px(".turn-source-time"), fromTime: px(".user-from .turn-source-time"),
      };
    })(),
    // The arc's horizontal end (the middle of its 1.5 px top border) is level with the sender mark's middle,
    // and its foot stops short of the bubble under it.
    arcGap: (() => {
      const line = [...document.querySelectorAll(".turn-source")].find((el) => el.querySelector(".member-ref-icon"));
      const box = line.getBoundingClientRect(), arc = getComputedStyle(line, "::before");
      const icon = line.querySelector(".member-ref-icon").getBoundingClientRect();
      return Math.abs(box.top + parseFloat(arc.top) + 0.75 - (icon.top + icon.height / 2));
    })(),
    arcToBubble: (() => {
      const line = [...document.querySelectorAll(".turn-source")].find((el) => el.querySelector(".member-ref-icon"));
      const foot = line.getBoundingClientRect().bottom - parseFloat(getComputedStyle(line, "::before").bottom);
      const bubble = line.closest("[data-block-id]").nextElementSibling.querySelector(".agent-body").getBoundingClientRect();
      return bubble.top - foot;
    })(),
    bodiesAfter: [...document.querySelectorAll(".turn-source")].map((el) => {
      return el.closest("[data-block-id]").nextElementSibling?.textContent.trim();
    }),
  }));
  assert(got.lines.length === 7, `seven source lines and zero bare time arcs, got ${JSON.stringify(got.lines)}`);
  assert(got.lines.every((l) => l.arcs === 1 && !l.bare), "each source line above a reply needs one arc and no bare time lines");
  assert(JSON.stringify(got.lines.map((l) => l.who)) === JSON.stringify([["digest", "uploader"], [], ["System"], [], ["System"], ["System"], []]), `source agents ${JSON.stringify(got.lines)}`);
  assert(JSON.stringify(got.lines.map((l) => l.glyph)) === JSON.stringify([[], ["alarm"], ["agentix"], ["terminal"], ["agentix"], ["agentix"], []]), `source glyphs ${JSON.stringify(got.lines)}`);
  assert(got.lines.every((l) => /^\d\d:\d\d$/.test(l.time) && l.oneLine), `clock-only times on one line ${JSON.stringify(got.lines)}`);
  assert(got.lines.every((l) => l.dot === 0), `no gray dot for a sender the app cannot name ${JSON.stringify(got.lines)}`);
  assert(got.seps.length >= 4 && /^Yesterday \d\d:\d\d$/.test(got.seps[0]) && /^Today \d\d:\d\d$/.test(got.seps[1]) && got.seps.slice(2).every((s) => /^\d\d:\d\d$/.test(s)),
    `centered separators hold day+clock on day boundaries and HH:MM on 15m+ gaps ${JSON.stringify(got.seps)}`);
  assert(got.userTimes.every((t) => t === ""), `scattered right-aligned .user-time retired ${JSON.stringify(got.userTimes)}`);
  assert(got.brief[0].who === "digest" && /^\d\d:\d\d$/.test(got.brief[0].time) && got.brief[0].text === "run the briefthe brief for uploader and digest" &&
    got.brief[1].who === "" && got.brief[1].text === "go" && got.brief[2].who === "" && got.brief[2].text === "status?",
    `the forwarded cite is a bubble from its sender with clock time ${JSON.stringify(got.brief)}`);
  // Agents a brief names (@id or [name](conversation://id), as spawn writes them) are agent spans, never raw links.
  assert(JSON.stringify(got.brief[0].spans) === JSON.stringify(["uploader", "digest"]), `a brief's agents are spans ${JSON.stringify(got.brief)}`);
  const f = got.fonts;
  assert(f.source === "13px" && f.sourceChip === "13px" && f.from === f.ui, `source line at 13 pt, brief header chips at --font-ui ${JSON.stringify(f)}`);
  assert(f.sourceTime === f.sub && f.fromTime === f.sub, `clock times at --font-sub ${JSON.stringify(f)}`);
  assert(got.arcGap <= 1.5, `source arc ends at the chip icon's middle, off by ${got.arcGap}px`);
  assert(got.arcToBubble >= 3 && got.arcToBubble <= 6, `source arc stops short of the bubble, gap ${got.arcToBubble}px`);
  assert(JSON.stringify(got.bodiesAfter) === JSON.stringify(["read them", "checked", "retrying", "done", "triaged", "noted", "answered"]), `lines open their turns ${JSON.stringify(got.bodiesAfter)}`);
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.click(".turn-source-who >> nth=0");
  const sent = await page.evaluate(() => (window.__swarmSent || []).map((m) => m.action === "openMember" ? `openMember:${m.sessionId}` : m.action));
  assert(sent.join() === "openMember:c-d", `tapping the chip opens that agent's conversation ${JSON.stringify(sent)}`);
  const glyphLinks = await page.evaluate(() => document.querySelectorAll(".turn-source-glyph [role], .turn-source-glyph[role]").length);
  assert(glyphLinks === 0, "a glyph source is not a link");
  // The source line and the brief's sender are the same span as an agent in the text (the user picked B, 2026-12-03).
  await assertAgentSpans(page, "turn source", 3);
  await page.close();
  console.log("turn source line: ok");
}

async function runAvatarStatusTest(browser, baseUrl, outDir) {
  const look = { shape: "cercle", color: "#2F4B9C", state: "waiting", pose: "idle" };
  const members = [
    { name: "turn-source", label: "回合来源", conversation: "c-ts", shape: "hexagone", color: "#AF52DE", state: "waiting" },
    { name: "res-mon", label: "资源监控", conversation: "c-rm", shape: "galet", color: "#5E6AD2", state: "waiting" },
  ];
  const nowSec = Math.floor(Date.now() / 1000);
  const wakeSec = nowSec + 1800;

  const page = await webkitPage(browser, { viewport: { width: 393, height: 852 }, colorScheme: "light", deviceScaleFactor: 2 });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  const flushRender = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  // A wake may never produce a visible reply. Sample the entire entrance and exit,
  // not just the final position after a temporary source row would have folded.
  await page.evaluate(({ look, members }) => window.SwarmChat.receive({
    type: "setSession", sessionId: "quiet", working: false, look, members,
    items: [{ id: "old", ord: 1, kind: "agent", text: "Ready" }],
  }), { look, members });
  await flushRender();
  await page.waitForTimeout(350);
  const motion = await page.evaluate(async (ts) => {
    const avatar = () => document.querySelector(".live-avatar").getBoundingClientRect();
    const start = avatar().top;
    let drift = 0;
    async function sample() {
      const until = performance.now() + 400;
      do {
        await new Promise(requestAnimationFrame);
        drift = Math.max(drift, Math.abs(avatar().top - start));
      } while (performance.now() < until);
    }
    window.SwarmChat.receive({ type: "patch", sessionId: "quiet", working: true,
      upsert: [{ id: "in", ord: 2, kind: "inbox", sender: "turn-source", ts, text: "check" }] });
    await sample();
    const wakeNoSource = !document.querySelector(".live-source") && !document.querySelector(".turn-source");
    // Once a step runs, the default working state is the 40px fluid Paper capsule with no `.live-source` trigger clutter.
    window.SwarmChat.receive({ type: "patch", sessionId: "quiet", working: true,
      upsert: [{ id: "step-src", ord: 2.5, kind: "tool", ts, tool: { name: "read_file", status: "running", icon: "description", act: ["Read", "Read"], detail: "/repo/app.css" } }] });
    await sample();
    const shellR = document.querySelector(".live-shell").getBoundingClientRect();
    const capText = (document.querySelector(".live-capsule-text")?.textContent || "").trim();
    const working = {
      noSource: !document.querySelector(".live-source"),
      isCapsule: Boolean(document.querySelector(".live-area.working-capsule")),
      shellH: Math.round(shellR.height),
      capText,
    };
    window.SwarmChat.receive({ type: "patch", sessionId: "quiet", working: false,
      upsert: [{ id: "end", ord: 3, kind: "agent", text: "NO_REPLY", ts }] });
    await sample();
    return { drift, wakeNoSource, working, left: !!document.querySelector(".turn-source") };
  }, nowSec);
  assert(motion.wakeNoSource && !motion.left, `silent wake omits trigger beside working capsule and leaves no orphan source row: ${JSON.stringify(motion)}`);
  assert(motion.working.noSource && motion.working.isCapsule && motion.working.shellH === 40 && motion.working.capText.includes("app.css"),
    `default working state is 40px fluid capsule showing step phrase with no trigger clutter: ${JSON.stringify(motion.working)}`);

  // Streaming text is retired: live in-flight agent text stays hidden while working,
  // and the completed bubble pops in atomically once saved.
  const entering = await page.evaluate(async () => {
    const frame = () => new Promise(requestAnimationFrame);
    const send = (items, working = true) => window.SwarmChat.receive({ type: "patch", sessionId: "quiet", working, upsert: items });
    const reply = { id: "reply", ord: 5, kind: "agent", text: "Hello", live: true };
    send([{ id: "prompt", ord: 4, kind: "user", text: "Check" }, reply], true);
    await frame();
    await frame();
    const hiddenLive = !document.querySelector('[data-block-id="reply"]');
    send([{ ...reply, live: false, text: "Hello\n\nAnother line" }], false);
    await frame();
    await frame();
    const row = document.querySelector('[data-block-id="reply"]');
    return { hiddenLive, hasRow: Boolean(row), text: row ? row.innerText.trim() : "", spans: document.querySelectorAll(".text-in").length };
  });
  assert(entering.hiddenLive && entering.hasRow && entering.spans === 0,
    `retired streaming must hold live text and pop in atomically: ${JSON.stringify(entering)}`);
  assert(entering.text === "Hello\n\nAnother line", `incomplete atomic reply: ${JSON.stringify(entering)}`);

  // Live commentary stays hidden while working; a silent finish leaves no orphan source line.
  await page.evaluate(({ look, members }) => {
    window.SwarmChat.receive({ type: "display", display: { showEvents: 1 } });
    window.SwarmChat.receive({
      type: "setSession", sessionId: "fold", working: true, look, members, hasOlder: false,
      items: [
        { id: "w", ord: 1, kind: "wake", source: "timer" },
        { id: "c", ord: 2, kind: "commentary", text: "Checking the queue", live: true },
      ],
    });
  }, { look, members });
  await flushRender();
  assert(await page.evaluate(() => !document.querySelector(".agent-body")), "live commentary should not stream");
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "fold", working: false,
      upsert: [
        { id: "c", ord: 2, kind: "commentary", text: "Checking the queue" },
        { id: "n", ord: 3, kind: "agent", text: "NO_REPLY" },
      ],
    });
  });
  await flushRender();
  await page.waitForFunction(() => !document.querySelector(".turn-source"), null, { timeout: 2000 });
  assert(!await page.evaluate(() => document.querySelector(".block-note, .agent-body, .turn-source")), "silent turn left a message");
  await page.evaluate(() => window.SwarmChat.receive({ type: "display", display: { showEvents: 0 } }));

  for (const engine of ["codex", "claude", "chat"]) {
    const sessionId = "commentary-" + engine;
    const send = async (fields) => {
      await page.evaluate((msg) => window.SwarmChat.receive(msg), { type: "patch", sessionId, ...fields });
      await flushRender();
    };
    const check = async (...expected) => {
      const rows = await page.locator(".agent-body").allTextContents();
      assert(JSON.stringify(rows.map((s) => s.trim())) === JSON.stringify(expected),
        `${engine} expected ${JSON.stringify(expected)}, got ${JSON.stringify(rows)}`);
    };
    const start = engine === "codex" ? { turnStart: true } : {};
    const history = [
      { id: "i", ord: 1, kind: "inbox", sender: "agentix", text: "Hidden task", ...start },
      { id: "p", ord: 2, kind: "commentary", text: "Earlier work" },
      { id: "n", ord: 3, kind: "agent", text: "NO_REPLY" },
    ];
    const work = [
      { id: "u", ord: 4, kind: "user", text: "Check both", ...start },
      { id: "a", ord: 5, kind: "commentary", text: "Checking files" },
      { id: "t", ord: 6, kind: "tool", tool: { name: "exec", status: "running" } },
      { id: "s", ord: 7, kind: "user", text: "Include archive", ...(engine === "codex" ? { turnStart: false } : {}) },
      { id: "b", ord: 8, kind: "commentary", text: "Checking archive" },
    ];
    const final = [
      { id: "f", ord: 9, kind: "agent", text: "Result" },
      { id: "g", ord: 10, kind: "agent", text: "All clear.\n\nArchive included." },
    ];
    const open = (items, working) => send({ type: "setSession", look, engine, items, working, hasOlder: false });
    await open(history, false);
    await send({ working: true });
    await check();
    await send({ upsert: work.slice(0, 3) });
    await check("Checking files");
    await send({ upsert: work.slice(3) });
    await check("Checking files", "Checking archive");
    await open([...history, ...work], true);
    await check("Checking files", "Checking archive");
    await send({ upsert: [{ ...final[0], kind: "commentary", live: true, text: "NO_RE" }] });
    await check("Checking files", "Checking archive");
    await send({ upsert: final });
    const answer = ["Result", "All clear.Archive included."];
    await check("Checking files", "Checking archive", ...answer);
    // The finish can arrive during the final answer's entrance.
    await send({ working: false });
    await page.waitForFunction(() => !document.querySelector(".transcript-blocks > .leaving"), null, { timeout: 2000 });
    await check(...answer);
    await open([...history, ...work, ...final], false);
    await check(...answer);
    assert(!await page.locator(".transcript-blocks > .leaving").count(), "reopening replayed the fold");
    await send({ working: true, upsert: [{ id: "next", ord: 11, kind: "wake", ...start }] });
    await check(...answer);
  }

  // An interrupted Codex task can have saved replies to individual Steers,
  // followed by tools but no final answer. A later task has its own final.
  {
    const sessionId = "saved-before-interruption";
    const send = async (fields) => {
      await page.evaluate((msg) => window.SwarmChat.receive(msg), { type: "patch", sessionId, ...fields });
      await flushRender();
      await page.waitForFunction(() => !document.querySelector(".transcript-blocks > .leaving"), null, { timeout: 2000 });
    };
    const check = async (...ids) => {
      const rows = await page.locator('[data-block-type="agent"]').evaluateAll((els) => els.map((el) => el.dataset.blockId));
      assert(JSON.stringify(rows) === JSON.stringify(ids), `saved replies expected ${ids}, got ${rows}`);
    };
    const work = [
      { id: "internal", kind: "inbox", turnStart: true, text: "Internal assignment" },
      { id: "private", kind: "commentary", text: "Internal work" },
      { id: "ask", kind: "user", turnStart: false, text: "What is included?" },
      { id: "start", kind: "commentary", text: "Checking" },
      { id: "first", kind: "commentary", text: "Local files" },
      { id: "ask2", kind: "user", turnStart: false, text: "And remote files?" },
      { id: "second", kind: "commentary", text: "Archives only" },
      { id: "tool", kind: "tool", tool: { name: "exec", status: "done" } },
    ].map((it, ord) => ({ ...it, ord }));
    const other = [
      { id: "ask3", ord: 8, kind: "user", turnStart: true, text: "Read archive" },
      { id: "third", ord: 9, kind: "commentary", text: "Two entries" },
      { id: "mail", ord: 10, kind: "inbox", turnStart: true, text: "Poll" },
      { id: "poll", ord: 11, kind: "commentary", text: "Checking queue" },
      { id: "answer", ord: 12, kind: "agent", text: "Done" },
    ];
    const open = (items, working) => send({ type: "setSession", look, engine: "codex", items, working, hasOlder: false });
    await open(work, true);
    await check("private", "start", "first", "second");
    await send({ upsert: other.slice(0, 2) });
    await check("first", "second", "third");
    await send({ upsert: other.slice(2), working: false });
    await check("first", "second", "third", "answer");
    await open([...work, ...other], false);
    await check("first", "second", "third", "answer");
    await open(work, false);
    await check("first", "second");
    await send({ upsert: [other.at(-1)] });
    await check("answer");
    await open([...work, { ...other.at(-1), text: "NO_REPLY" }], false);
    await check();
    await open([other[2], other[3]], false);
    await check();
    await open([{ ...other[2], cite: "Check again" }, other[3]], false);
    await check("poll");
  }

  // Codex can discard an interrupted stream without writing it to the rollout.
  // The saved Steer sorts before live text and can arrive with or before its removal.
  for (const batched of [false, true]) {
    const sessionId = "interrupted-" + batched;
    const send = async (fields) => {
      await page.evaluate((msg) => window.SwarmChat.receive(msg), { type: "patch", sessionId, ...fields });
      await flushRender();
    };
    const rows = async (...ids) => {
      const seen = await page.locator(".transcript-blocks > :is([data-block-type=user], [data-block-type=agent]):not(.leaving)")
        .evaluateAll((els) => els.map((el) => el.dataset.blockId));
      assert(JSON.stringify(seen) === JSON.stringify(ids), `interrupted stream expected ${ids}, got ${seen}`);
    };
    const u = { id: "input", ord: 1, kind: "user", turnStart: true, text: "Check both" };
    const draft = { id: "draft", ord: 200, kind: "commentary", live: true, text: "The first result suggests" };
    const steer = { id: "steer", ord: 2, kind: "user", turnStart: false, text: "Include archive" };
    const next = { id: "next", ord: 3, kind: "commentary", text: "Reading the archive" };
    const final = { id: "saved", ord: 4, kind: "agent", text: "All clear.\n\nArchive included." };
    const open = (items, working) => send({ type: "setSession", look, engine: "codex", items, working, hasOlder: false });
    await open([u, draft], true);
    await rows("input");
    if (!batched) {
      await send({ upsert: [steer, { ...draft, text: draft.text + " a change" }] });
      await rows("input", "steer");
    }
    await send({ remove: ["draft"], upsert: batched ? [steer, next] : [next] });
    await rows("input", "steer", "next");
    await send({ upsert: [final] });
    await rows("input", "steer", "next", "saved");
    await send({ working: false });
    await page.waitForFunction(() => !document.querySelector(".transcript-blocks > .leaving"), null, { timeout: 2000 });
    await rows("input", "steer", "saved");
    const mail = { id: "mail", ord: 5, kind: "inbox", sender: "agentix", turnStart: true, text: "New task" };
    await send({ working: true, upsert: [mail] });
    await rows("input", "steer", "saved");
    await open([u, steer, next, final, mail], true);
    await rows("input", "steer", "saved");
    assert((await page.locator(".agent-body").textContent()).trim() === "All clear.Archive included.", "lost final reply");

    // A saved continuation shows cleanly once completed (non-live).
    await open([u, draft], true);
    const saved = { ...draft, id: "continued", live: false, ord: 1.5, text: draft.text + " a retry" };
    await send({ remove: ["draft"], upsert: [saved, steer] });
    await rows("input", "continued", "steer");

    await open([u, draft], true);
    await send({ remove: ["draft"], upsert: [steer] });
    await rows("input", "steer");
    if (batched) {
      await send({ type: "setSession", sessionId: "another-chat", look, engine: "codex", items: [u, steer], working: true });
    } else {
      await send({ working: false, upsert: [{ ...final, text: "NO_REPLY" }] });
      await page.waitForFunction(() => !document.querySelector(".transcript-blocks > .leaving"), null, { timeout: 2000 });
    }
    await rows("input", "steer");
  }

  // Sample the actual layout on each painted frame. The Steer becomes a
  // neighbour of the first user bubble, removing their extra spacing too.
  for (const mode of ["short", "bottom", "history", "reduced"]) {
    const sessionId = "motion-" + mode;
    const long = mode === "bottom" || mode === "history";
    const items = Array.from({ length: long ? 36 : 0 }, (_, i) =>
      ({ id: "h" + i, kind: i % 2 ? "agent" : "user", text: "History " + i }));
    items.push(
      { id: "u", kind: "user", text: "Check both", turnStart: true },
      { id: "a", kind: "commentary", text: "Checking files" },
      { id: "t", kind: "tool", tool: { name: "exec", status: "done" } },
      { id: "s", kind: "user", text: "Include archive", turnStart: false },
      { id: "b", kind: "commentary", text: "Checking archive" },
      { id: "f", kind: "agent", text: "All clear.\n\nArchive included." },
    );
    const snapshot = { type: "setSession", sessionId, working: true, look, items: items.map((it, ord) => ({ ...it, ord })) };
    if (mode === "reduced") await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate((msg) => window.SwarmChat.receive(msg), snapshot);
    await flushRender();
    if (long) await page.waitForFunction(() => scrollY > 500 && !document.querySelector("#root.arriving"));
    if (mode === "history") {
      await page.mouse.move(160, 240);
      await page.mouse.wheel(0, -650);
      await page.waitForFunction(() => document.documentElement.scrollHeight - innerHeight - scrollY > 500);
    }
    const frames = await page.evaluate(async (msg) => {
      const row = (id) => document.querySelector(`[data-block-id="${id}"]`);
      const sample = () => [row("a")?.offsetHeight || 0, row("b")?.offsetHeight || 0,
        row("f").getBoundingClientRect().top, row("s").getBoundingClientRect().top, scrollY];
      const frames = [sample()];
      window.SwarmChat.receive(msg);
      // setSession renders synchronously, patches render in the next frame.
      // Hold the fold and its spacing transitions together at mid-flight for
      // one paint so the real scroll follower also runs at that position.
      if (msg.type === "patch" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        await new Promise(requestAnimationFrame);
      }
      const folding = document.getAnimations().filter(a => a.animationName === "fold-commentary" ||
        (a.transitionProperty && a.effect.target.closest(".joins-prev, .joins-next")));
      for (const a of folding) {
        a.pause();
        a.currentTime = a.effect.getComputedTiming().duration / 2;
      }
      const deadline = performance.now() + 2000;
      do {
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
        frames.push(sample());
        if (frames.length === 2) for (const a of folding) a.play();
      } while ((row("a") || row("b")) && performance.now() < deadline);
      return frames;
    }, mode === "bottom" ? { ...snapshot, working: false } : { type: "patch", sessionId, working: false });
    assert(frames[0][0] && frames[0][1] && !frames.at(-1)[0] && !frames.at(-1)[1], `${mode}: incomplete fold`);
    if (mode === "reduced") {
      assert(!frames[1][0] && !frames[1][1], "Reduce Motion must settle immediately");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      continue;
    }
    for (const col of mode === "short" ? [0, 1, 2, 3] : [0, 1]) {
      const values = frames.map((f) => Math.round(f[col]));
      assert(values.some((v) => v < values[0] && v > values.at(-1)),
        `${mode} fold needs intermediate positions for column ${col}: ${values}`);
      assert(values.every((v, i) => !i || v <= values[i - 1] + 1), `${mode} fold moved backwards: ${values}`);
    }
    if (long) {
      const anchor = mode === "bottom" ? 2 : 4;
      assert(frames.every((f) => Math.abs(f[anchor] - frames[0][anchor]) <= 1),
        `${mode}: reading position changed during fold: ${frames.map((f) => f[anchor])}`);
    }
  }

  // 1. Historical NO_REPLY (including looser prefix), empty timer wakes, and interrupted System wakes
  //    before a later user message are completely compressed away (zero orphan source lines).
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as1", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 900, text: "start" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 890, text: "Initial reply." },
        { id: "w1", ord: 3, kind: "wake", source: "timer", text: "", ts: nowSec - 600 },
        { id: "a2", ord: 4, kind: "agent", ts: nowSec - 595, text: "NO_REPLYContext: waiting for task-241" },
        { id: "w2", ord: 5, kind: "wake", source: "timer", text: "", ts: nowSec - 400 },
        { id: "i1", ord: 6, kind: "inbox", sender: "agentix", seq: 1, ts: nowSec - 300, text: "notice" },
        { id: "a3", ord: 7, kind: "agent", ts: nowSec - 295, text: "NO_REPLY" },
        { id: "i2", ord: 8, kind: "inbox", sender: "agentix", seq: 2, ts: nowSec - 200, text: "interrupted notice" },
        { id: "u2", ord: 9, kind: "user", ts: nowSec - 190, text: "我出现了这个 bug 两次。" },
        { id: "a4", ord: 10, kind: "agent", ts: nowSec - 180, text: "收到了，正在查。" },
      ],
    });
  }, { look, members, nowSec });
  await page.waitForTimeout(200);
  const s1 = await page.evaluate(() => ({
    sources: document.querySelectorAll(".turn-source:not(.turn-time)").length,
    agents: [...document.querySelectorAll(".agent-body")].map((el) => el.textContent.trim()),
    statusHidden: document.querySelector(".live-capsule-body")?.hidden,
  }));
  assert(s1.sources === 0, `no orphan source lines before user reply, got ${JSON.stringify(s1)}`);
  assert(JSON.stringify(s1.agents) === JSON.stringify(["Initial reply.", "收到了，正在查。"]), `NO_REPLY hidden, got ${JSON.stringify(s1.agents)}`);
  assert(s1.statusHidden === true, `truly idle leaves bare avatar, got ${JSON.stringify(s1)}`);

  // 2. Trailing empty timer wake + multi-source silent turn (System + 回合来源) stays quiet as a bare avatar
  //    (Plan B1, the user 2026-12-07: zero "刚和 X 对了一下" / "刚看了一眼" chatter), while tapping the avatar still opens silent reasoning.
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as1",
      upsert: [
        { id: "w3", ord: 11, kind: "wake", source: "timer", text: "", ts: nowSec - 120 },
        { id: "i3", ord: 12, kind: "inbox", sender: "agentix", seq: 3, ts: nowSec - 60, text: "system notice" },
        { id: "i4", ord: 13, kind: "inbox", sender: "turn-source", seq: 4, ts: nowSec - 60, text: "done" },
        { id: "t30", ord: 14, kind: "tool", ts: nowSec - 58, text: "", tool: { name: "read", status: "done", icon: "forum", act: ["Read board", "Read board"], detail: "no-reply" } },
        { id: "a5", ord: 15, kind: "agent", ts: nowSec - 55, text: "NO_REPLY" },
      ],
    });
  }, { nowSec });
  await page.waitForTimeout(200);
  const s2 = await page.evaluate(() => {
    const cap = document.querySelector(".live-capsule-body");
    const area = document.querySelector(".live-area");
    const card = document.querySelector(".live-area .live-card");
    return {
      sources: document.querySelectorAll(".turn-source:not(.turn-time)").length,
      agents: [...document.querySelectorAll(".agent-body")].map((el) => el.textContent.trim()),
      hidden: cap?.hidden,
      hasSilentSteps: area?.classList.contains("has-silent-steps"),
      canToggle: Boolean(window.__composerState?.progress),
      collapsed: area?.classList.contains("collapsed"),
      from: card?.dataset.openReasoning || "",
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  assert(s2.sources === 0, `trailing silent source lines popped, got ${JSON.stringify(s2)}`);
  assert(s2.agents.length === 2, `NO_REPLY not rendered in stream, got ${JSON.stringify(s2)}`);
  assert(s2.hidden === true && s2.hasSilentSteps && s2.canToggle && s2.collapsed && s2.from === "t30" && !s2.overflow,
    `silent-only resting turn stays quiet bare avatar with collapsed idle Steps ready to expand, got ${JSON.stringify(s2)}`);

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(outDir, "avatar-status-silent-light.png") });
  }

  // Short tap on `.live-avatar` opens native AgentMenu; the composer expands silent Steps,
  // and tapping a Step row inside opens silent turn reasoning without collapsing the card!
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.click(".live-area .live-avatar");
  const tappedAvatarMenu = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action !== "composerState").map((m) => m.action));
  assert(tappedAvatarMenu.join() === "agentMenu", `short tap on resting avatar opens AgentMenu, got ${JSON.stringify(tappedAvatarMenu)}`);
  await checkReadOnlyStatus(page, ".live-area .live-head-main");
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) > 20, null, { timeout: 2000 });
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.click(".live-area .live-card .live-row");
  const tappedReason = await page.evaluate(() => ({
    sent: (window.__swarmSent || []).filter((m) => m.action !== "composerState").map((m) => `${m.action}:${m.fromId || m.itemId || m.sessionId}`),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
  }));
  assert(tappedReason.sent.join() === "openReasoning:t30" && !tappedReason.collapsed,
    `tapping Step row inside expanded silent card opens reasoning without collapsing card, got ${JSON.stringify(tappedReason)}`);
  // The overlay covers the status line. Close it from the toolbar.
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) === 0, null, { timeout: 2000 });

  // 2b. nextWake alone (no unfinished progress) stays a quiet bare avatar.
  await page.evaluate(({ wakeSec, nowSec }) => {
    window.SwarmChat.receive({ type: "patch", sessionId: "as1", nextWake: wakeSec });
  }, { wakeSec, nowSec });
  await flushRender();
  const s2bQuiet = await page.evaluate(() => document.querySelector(".live-capsule-body")?.hidden);
  assert(s2bQuiet === true, `nextWake alone stays hidden, got ${s2bQuiet}`);
  await page.evaluate(() => { window.__swarmSent = []; });
  await checkReadOnlyStatus(page, ".live-area .live-head-main");
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) > 20, null, { timeout: 2000 });
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) === 0, null, { timeout: 2000 });

  // 3. An idle session with running background tasks rests quietly as a bare avatar (no working/waiting capsule, no badge ring).
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-bg-nocard", state: "waiting", working: false, hasOlder: false,
      look: { ...look, state: "waiting", pose: "working" }, members,
      backgroundTasks: [{ id: "s99", kind: "task", title: "Unit test execution", stepId: "t30" }],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 60, text: "run tests" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 50, text: "已启动测试。" },
      ],
    });
  }, { look, members, nowSec });
  await flushRender();
  const s3 = await page.evaluate(() => {
    const area = document.querySelector(".live-area");
    const cap = area?.querySelector(".live-capsule-body");
    return {
      workingCapsule: Boolean(area?.classList.contains("working-capsule")),
      waitingCapsule: Boolean(area?.classList.contains("waiting-capsule")),
      plainLeak: Boolean(document.querySelector(".live-status-plain")),
      capHidden: Boolean(cap?.hidden),
      liveRing: Boolean(area?.querySelector(".live-avatar .badge-ring")),
    };
  });
  assert(!s3.workingCapsule && !s3.waitingCapsule && !s3.plainLeak && s3.capHidden && !s3.liveRing,
    `idle session with bg task must rest as bare avatar without working animation, got ${JSON.stringify(s3)}`);
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area .live-avatar").click();
  const tappedIdleAvatar = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "agentMenu"));
  assert(tappedIdleAvatar.length === 1 && tappedIdleAvatar[0].tab === "status",
    `tapping resting avatar opens Agent Detail Status tab, got ${JSON.stringify(tappedIdleAvatar)}`);
  await page.evaluate(() => { window.__swarmSent = []; });
  await sendCommand(page, "toggleProgress");
  const tappedStep = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action !== "composerState").map((m) => `${m.action}:${m.itemId}`));
  assert(tappedStep.length === 0 && (await composerState(page))?.progress?.expanded === true, `composer toggles the empty card without opening a background step, got ${JSON.stringify(tappedStep)}`);

  // Multiple background tasks with subagent first -> still stays resting bare avatar.
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as-bg-nocard",
      backgroundTasks: [
        { id: "sub1", kind: "subagent", title: "Codebase Researcher", conversation: "c-sub1" },
        { id: "s99", kind: "task", title: "Unit test execution", stepId: "t30" },
      ],
    });
  });
  await flushRender();
  const s3b = await page.evaluate(() => ({
    capHidden: Boolean(document.querySelector(".live-capsule-body")?.hidden),
    workingCapsule: Boolean(document.querySelector(".live-area.working-capsule")),
    waitingCapsule: Boolean(document.querySelector(".live-area.waiting-capsule")),
  }));
  assert(s3b.capHidden && !s3b.workingCapsule && !s3b.waitingCapsule, `multi bg tasks stay resting, got ${JSON.stringify(s3b)}`);

  if (outDir) {
    await page.mouse.move(0, 0);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(outDir, "avatar-status-bg-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
  }

  await page.evaluate(() => { window.__swarmSent = []; });
  await sendCommand(page, "toggleProgress");
  const tappedSub = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action !== "composerState").map((m) => `${m.action}:${m.sessionId}`));
  assert(tappedSub.length === 0 && (await composerState(page))?.progress?.expanded === false, `composer collapses without opening subagent, got ${JSON.stringify(tappedSub)}`);

  // 4. Streaming NO_REPLY holdback: "NO_" and "NO_REPLYContext..." never flash (nor does a committed
  //    NO_REPLY while working is still true), while "No, I think" streams immediately.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as1", state: "working", working: true, hasOlder: false, look, members,
      backgroundTasks: [], nextWake: null,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 300, text: "hi" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 290, text: "Initial reply." },
        { id: "u2", ord: 9, kind: "user", ts: nowSec - 190, text: "我出现了这个 bug 两次。" },
        { id: "a4", ord: 10, kind: "agent", ts: nowSec - 180, text: "收到了，正在查。" },
        { id: "w4", ord: 19, kind: "wake", source: "timer", text: "", ts: nowSec - 2 },
        { id: "live-a", ord: 20, kind: "agent", live: true, ts: nowSec, text: "NO_" },
      ],
    });
  }, { look, members, nowSec });
  await page.waitForTimeout(120);
  assert((await page.evaluate(() => document.querySelectorAll(".agent-body").length)) === 2, "streaming NO_ held back");
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as1", working: true,
      upsert: [{ id: "live-a", ord: 20, kind: "agent", live: true, ts: nowSec, text: "NO_REPLYContext: still checking" }],
    });
  }, { nowSec });
  await page.waitForTimeout(120);
  assert((await page.evaluate(() => document.querySelectorAll(".agent-body").length)) === 2, "streaming NO_REPLYContext held back");
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as1", working: true,
      upsert: [{ id: "live-a", ord: 20, kind: "agent", live: true, ts: nowSec, text: "No, I think we should ship." }],
    });
  }, { nowSec });
  await flushRender();
  assert((await page.evaluate(() => document.querySelectorAll(".agent-body").length)) === 2, "live agent text stays held back until finished");
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as1", working: false,
      upsert: [{ id: "live-a", ord: 20, kind: "agent", live: false, ts: nowSec, text: "No, I think we should ship." }],
    });
  }, { nowSec });
  await flushRender();
  assert((await page.evaluate(() => document.querySelectorAll(".agent-body").length)) === 3, "completed 'No, ...' pops in atomically");

  // 5. Progress persistence across NO_REPLY turns, reset after a visible assistant reply.
  const prog = { updated: nowSec - 110, groups: [{ title: "Work", steps: [{ id: "s1", title: "Verify build", status: "working" }] }] };
  await page.evaluate(({ look, members, nowSec, prog }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-prog", state: "working", working: true, hasOlder: false, look, members, progress: prog,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 120, text: "ship it" },
        { id: "p1", ord: 2, kind: "tool", ts: nowSec - 110, text: "", tool: { name: "progress_step", status: "done", icon: "checklist", act: ["Update progress", "Update progress"], detail: "Verify build" } },
        { id: "a1", ord: 3, kind: "agent", ts: nowSec - 100, text: "NO_REPLY" },
        { id: "w1", ord: 4, kind: "wake", source: "timer", text: "", ts: nowSec - 30 },
        { id: "t1", ord: 5, kind: "tool", ts: nowSec - 20, text: "", tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Run"], detail: "pytest" } },
      ],
    });
  }, { look, members, nowSec, prog });
  await flushRender();
  const progKept = await page.evaluate(() => document.querySelectorAll(".live-pane .progress-row").length);
  assert(progKept === 1, `progress stays visible across NO_REPLY turn, got ${progKept}`);

  // The session checklist persists through a new turn.
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as-prog", working: true,
      upsert: [
        { id: "t1", ord: 5, kind: "tool", ts: nowSec - 20, text: "", tool: { name: "run_command", status: "done", icon: "terminal", act: ["Run", "Run"], detail: "pytest" } },
        { id: "a2", ord: 6, kind: "agent", ts: nowSec - 15, text: "Tests passed." },
        { id: "w2", ord: 7, kind: "wake", source: "timer", text: "", ts: nowSec - 5 },
        { id: "t2", ord: 8, kind: "tool", ts: nowSec - 2, text: "", tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Run"], detail: "git status" } },
      ],
    });
  }, { nowSec });
  await flushRender();
  const progReset = await page.evaluate(() => document.querySelectorAll(".live-pane .progress-row:not(.leaving)").length);
  assert(progReset === 1, `progress persists after visible assistant reply, got ${progReset}`);

  // 6a. Silent/never-replied resting worker: Progress starts closed,
  //     avatar status stays visible beside the avatar, and tapping the toolbar toggles the card.
  const silentProg = {
    updated: nowSec - 90,
    groups: [{
      title: "Fix unpinned pane",
      steps: [
        { id: "st1", title: "Confirm root cause", status: "completed" },
        { id: "st2", title: "Implement fix and tests", status: "completed" },
        { id: "st3", title: "Merge PR and rebase", status: "completed" },
        { id: "st4", title: "Ship TestFlight build", status: "working" },
      ],
    }],
  };
  await page.evaluate(({ look, members, nowSec, wakeSec, silentProg }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-silent-prog", state: "waiting", working: false, hasOlder: false,
      look: { ...look, pose: "idle" }, members, progress: silentProg, nextWake: wakeSec,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 600, text: "修一下非置顶主栏显示问题，修完发 TestFlight，进度发回给我。" },
        { id: "t1", ord: 2, kind: "tool", ts: nowSec - 500, text: "", tool: { name: "progress", status: "done", icon: "checklist", act: ["Set progress", "Set progress"], detail: "4 steps" } },
        { id: "a1", ord: 3, kind: "agent", ts: nowSec - 490, text: "NO_REPLY" },
        { id: "w1", ord: 4, kind: "wake", source: "timer", text: "", ts: nowSec - 90 },
        { id: "t2", ord: 5, kind: "tool", ts: nowSec - 85, text: "", tool: { name: "schedule", status: "done", icon: "schedule", act: ["Schedule check", "Schedule check"], detail: "in 2m" } },
        { id: "a2", ord: 6, kind: "agent", ts: nowSec - 80, text: "NO_REPLY" },
      ],
    });
  }, { look, members, nowSec, wakeSec, silentProg });
  await page.waitForTimeout(250);
  const s6a = await page.evaluate(() => {
    const area = document.querySelector(".live-area");
    const card = document.querySelector(".live-area .live-card");
    const cap = document.querySelector(".live-capsule-body");
    const progRows = [...document.querySelectorAll(".live-pane .progress-row")];
    const moreRows = [...document.querySelectorAll(".live-pane .progress-more")];
    return {
      rest: area?.classList.contains("rest"),
      restProgress: area?.classList.contains("rest-progress"),
      canToggle: Boolean(window.__composerState?.progress),
      collapsed: area?.classList.contains("collapsed"),
      noCard: area?.classList.contains("no-card"),
      cardH: Math.round(card?.getBoundingClientRect().height || 0),
      statusSiblingHidden: cap?.hidden,
      statusText: cap?.innerText.replace(/\s+/g, " ").trim() || "",
      progCount: progRows.length,
      moreCount: moreRows.length,
      hasStepsLink: Boolean(card?.querySelector(".recent-steps")),
      cardAction: card?.dataset.openReasoning,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  assert(!s6a.rest && s6a.restProgress && s6a.canToggle && s6a.collapsed && s6a.noCard && s6a.cardH === 0,
    `resting progress starts closed, got ${JSON.stringify(s6a)}`);
  assert(s6a.statusSiblingHidden === true && s6a.statusText === "",
    `idle unfinished checklist stays hidden beside resting avatar (shown in composer instead), got ${JSON.stringify(s6a)}`);
  assert(s6a.progCount === 4 && s6a.moreCount === 0 && s6a.cardAction === "" && !s6a.hasStepsLink && !s6a.overflow,
    `<=5 top-level progress steps with no sub-steps render all 4 rows without extra actions or overflow, got ${JSON.stringify(s6a)}`);

  // The composer expands the collapsed Progress card without opening Reasoning!
  await page.evaluate(() => { window.__swarmSent = []; });
  await checkReadOnlyStatus(page, ".live-area .live-head-main");
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) > 50, null, { timeout: 2000 });
  const s6aExpanded = await page.evaluate(() => ({
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
    noCard: document.querySelector(".live-area")?.classList.contains("no-card"),
    cardH: Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0),
    sent: (window.__swarmSent || []).filter((m) => m.action === "openReasoning").length,
  }));
  assert(!s6aExpanded.collapsed && !s6aExpanded.noCard && s6aExpanded.cardH > 50 && s6aExpanded.sent === 0,
    `the composer expands collapsed resting progress card without opening reasoning: ${JSON.stringify(s6aExpanded)}`);

  if (outDir) {
    await page.screenshot({ path: path.join(outDir, "avatar-progress-rest-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(outDir, "avatar-progress-rest-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForTimeout(100);
  }

  await page.evaluate(() => { window.__swarmSent = []; });
  await page.click(".live-area .live-card .progress-row");
  assert(await page.evaluate(() => !window.__swarmSent.some(m => m.action.startsWith("open"))), "Unassigned rows do not navigate");
  assert(await page.locator(".live-card").getByText("最近步骤", { exact: true }).count() === 0,
    "The resting checklist ends at its last step");

  // 6b. Coordinator resting after a visible reply while progress still has active steps starts closed
  //     (available from the composer); once all steps complete and it replies, it clears to a bare resting avatar.
  const coordProg = {
    updated: nowSec - 40,
    groups: [{
      title: "Release",
      steps: [
        { id: "c1", title: "Dispatch workers", status: "completed" },
        { id: "c2", title: "Wait for TestFlight", status: "working" },
      ],
    }],
  };
  await page.evaluate(({ look, members, nowSec, coordProg }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-coord-prog", state: "idle", working: false, hasOlder: false,
      look, members, progress: coordProg,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 60, text: "帮我安排发布" },
        { id: "p1", ord: 2, kind: "tool", ts: nowSec - 45, text: "", tool: { name: "progress", status: "done", icon: "checklist", act: ["Set progress", "Set progress"], detail: "2 steps" } },
        { id: "a1", ord: 3, kind: "agent", ts: nowSec - 35, text: "已派发，正在等 TestFlight 构建。" },
      ],
    });
  }, { look, members, nowSec, coordProg });
  await flushRender();
  const s6bActive = await page.evaluate(() => ({
    rest: document.querySelector(".live-area")?.classList.contains("rest"),
    restProgress: document.querySelector(".live-area")?.classList.contains("rest-progress"),
    canToggle: Boolean(window.__composerState?.progress),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
    progCount: document.querySelectorAll(".live-pane .progress-row").length,
    moreCount: document.querySelectorAll(".live-pane .progress-more").length,
    statusRows: document.querySelectorAll(".live-pane .live-status-row").length,
  }));
  assert(!s6bActive.rest && s6bActive.restProgress && s6bActive.canToggle && s6bActive.collapsed && s6bActive.progCount === 2 && s6bActive.moreCount === 0 && s6bActive.statusRows === 0,
    `coordinator with 2 progress steps starts closed while resting and keeps all 2 rows without expand row, got ${JSON.stringify(s6bActive)}`);

  // All steps complete + final visible reply -> folds back cleanly to bare resting avatar.
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as-coord-prog", working: false,
      progress: {
        updated: nowSec - 5,
        groups: [{
          title: "Release",
          steps: [
            { id: "c1", title: "Dispatch workers", status: "completed" },
            { id: "c2", title: "Wait for TestFlight", status: "completed" },
          ],
        }],
      },
      upsert: [
        { id: "p2", ord: 4, kind: "tool", ts: nowSec - 6, text: "", tool: { name: "progress_step", status: "done", icon: "checklist", act: ["Update progress", "Update progress"], detail: "Wait for TestFlight" } },
        { id: "a2", ord: 5, kind: "agent", ts: nowSec - 4, text: "TestFlight 已发布完成。" },
      ],
    });
  }, { nowSec });
  await flushRender();
  const s6bDone = await page.evaluate(() => {
    const area = document.querySelector(".live-area");
    const card = document.querySelector(".live-area .live-card");
    return {
      rest: area?.classList.contains("rest"),
      restProgress: area?.classList.contains("rest-progress"),
      noCard: area?.classList.contains("no-card"),
      progCount: document.querySelectorAll(".live-pane .progress-row:not(.leaving)").length,
      rowsH: card?.style.getPropertyValue("--rows-h") || "",
    };
  });
  assert(!s6bDone.rest && s6bDone.restProgress && s6bDone.noCard && s6bDone.progCount === 2,
    `completed progress stays available in the collapsed resting card, got ${JSON.stringify(s6bDone)}`);

  // 6c. Counterexample (no-reply#14): after a newer user message, if the agent only runs non-progress
  //     tools and enters waiting (Waiting on / wakes at), old active progress must NOT show; the UI
  //     reverts to the single quiet status line beside the resting avatar.
  const staleProg = {
    updated: nowSec - 300,
    groups: [{ title: "Earlier task", steps: [{ id: "old1", title: "Old active step", status: "working" }] }],
  };
  await page.evaluate(({ look, members, nowSec, wakeSec, staleProg }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-stale-after-user", state: "waiting", working: false, hasOlder: false,
      look: { ...look, pose: "working" }, members, progress: staleProg, nextWake: wakeSec,
      backgroundTasks: [{ id: "bg1", kind: "task", title: "iosdev ship swarm on mac-mini", stepId: "t2" }],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 360, text: "先做任务 A" },
        { id: "p1", ord: 2, kind: "tool", ts: nowSec - 300, text: "", tool: { name: "progress", status: "done", icon: "checklist", act: ["Set progress", "Set progress"], detail: "1 step" } },
        { id: "a1", ord: 3, kind: "agent", ts: nowSec - 290, text: "任务 A 已启动。" },
        { id: "u2", ord: 4, kind: "user", ts: nowSec - 40, text: "顺便帮我看下构建日志" },
        { id: "t2", ord: 5, kind: "tool", ts: nowSec - 30, text: "", tool: { name: "run_command", status: "done", icon: "terminal", act: ["Run", "Run"], detail: "iosdev ship swarm" } },
        { id: "a2", ord: 6, kind: "agent", ts: nowSec - 25, text: "NO_REPLY" },
      ],
    });
  }, { look, members, nowSec, wakeSec, staleProg });
  await flushRender();
  const s6c = await page.evaluate(() => {
    const cap = document.querySelector(".live-capsule-body");
    return {
      rest: document.querySelector(".live-area")?.classList.contains("rest"),
      restProgress: document.querySelector(".live-area")?.classList.contains("rest-progress"),
      workingCapsule: document.querySelector(".live-area")?.classList.contains("working-capsule"),
      waitingCapsule: document.querySelector(".live-area")?.classList.contains("waiting-capsule"),
      progCount: document.querySelectorAll(".live-pane .progress-row:not(.leaving)").length,
      statusHidden: cap?.hidden,
      liveRing: Boolean(document.querySelector(".live-avatar .badge-ring")),
    };
  });
  assert(!s6c.rest && s6c.restProgress && !s6c.workingCapsule && !s6c.waitingCapsule && s6c.progCount === 1 && s6c.statusHidden && !s6c.liveRing,
    `progress stays available in composer while idle+bg rests quietly without capsule or ring, got ${JSON.stringify(s6c)}`);

  // 6d. Pure board-only worker (no user message, !hasOlder): anchored at latest non-System inbox post;
  //     System notice does not hide active progress, while a newer board post without progress update does.
  await page.evaluate(({ look, members, nowSec, wakeSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-board-only", state: "waiting", working: false, hasOlder: false,
      look: { ...look, pose: "idle" }, members, nextWake: wakeSec,
      progress: { updated: nowSec - 150, groups: [{ title: "Board task", steps: [{ id: "b1", title: "Run checks", status: "working" }] }] },
      items: [
        { id: "i1", ord: 1, kind: "inbox", sender: "turn-source", seq: 1, ts: nowSec - 180, text: "请处理任务 1" },
        { id: "p1", ord: 2, kind: "tool", ts: nowSec - 150, text: "", tool: { name: "progress", status: "done", icon: "checklist", act: ["Set progress", "Set progress"], detail: "1 step" } },
        { id: "a1", ord: 3, kind: "agent", ts: nowSec - 140, text: "NO_REPLY" },
        { id: "i2", ord: 4, kind: "inbox", sender: "agentix", seq: 2, ts: nowSec - 80, text: "system ping" },
        { id: "a2", ord: 5, kind: "agent", ts: nowSec - 75, text: "NO_REPLY" },
      ],
    });
  }, { look, members, nowSec, wakeSec });
  await flushRender();
  const s6dKeep = await page.evaluate(() => ({
    restProgress: document.querySelector(".live-area")?.classList.contains("rest-progress"),
    progCount: document.querySelectorAll(".live-pane .progress-row:not(.leaving)").length,
  }));
  assert(s6dKeep.restProgress && s6dKeep.progCount === 1,
    `board-only worker keeps progress across System notice, got ${JSON.stringify(s6dKeep)}`);

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as-board-only", working: false,
      upsert: [
        { id: "i3", ord: 6, kind: "inbox", sender: "res-mon", seq: 3, ts: nowSec - 20, text: "换查一下监控状态" },
        { id: "t3", ord: 7, kind: "tool", ts: nowSec - 15, text: "", tool: { name: "run_command", status: "done", icon: "terminal", act: ["Run", "Run"], detail: "check" } },
        { id: "a3", ord: 8, kind: "agent", ts: nowSec - 10, text: "NO_REPLY" },
      ],
    });
  }, { nowSec });
  await flushRender();
  const s6dHide = await page.evaluate(() => ({
    rest: document.querySelector(".live-area")?.classList.contains("rest"),
    restProgress: document.querySelector(".live-area")?.classList.contains("rest-progress"),
    progCount: document.querySelectorAll(".live-pane .progress-row:not(.leaving)").length,
    statusHidden: document.querySelector(".live-capsule-body")?.hidden,
  }));
  assert(!s6dHide.rest && s6dHide.restProgress && s6dHide.progCount === 1 && s6dHide.statusHidden,
    `board-only worker retains the progress card after a newer board post, but only a turn's own progress drives the avatar line, got ${JSON.stringify(s6dHide)}`);

  // 7. Unified avatar-side typography, no lightbulb on thoughts, single-line borderless phases/thinking,
  //    border appears only when >1 line (multi-line tools), plus light/dark visual verification shots.
  const shotPair = async (name) => {
    if (!outDir) return;
    await page.mouse.move(0, 0);
    await page.waitForTimeout(120);
    await page.screenshot({ path: path.join(outDir, `${name}-light.png`) });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(120);
    await page.screenshot({ path: path.join(outDir, `${name}-dark.png`) });
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForTimeout(80);
  };

  // 7a. An idle session with a running background task rests quietly as a bare 32pt avatar (no capsule, no shimmer, no ring).
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-unify-rest", state: "waiting", working: false, hasOlder: false,
      look: { ...look, state: "waiting", pose: "working" }, members,
      backgroundTasks: [{ id: "s9", kind: "task", title: "@turn-source 的构建", since: nowSec - 30 }],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 120, text: "帮我盯着构建" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 110, text: "好的，构建完成后通知你。" },
      ],
    });
  }, { look, members, nowSec });
  await flushRender();
  const s7Rest = await page.evaluate(() => {
    const area = document.querySelector(".live-area");
    const shell = area?.querySelector(".live-shell");
    const cap = area?.querySelector(".live-capsule-body");
    const noCard = area?.classList.contains("no-card");
    return {
      rest: Boolean(area?.classList.contains("rest")),
      workingCapsule: Boolean(area?.classList.contains("working-capsule")),
      waitingCapsule: Boolean(area?.classList.contains("waiting-capsule")),
      plainLeak: Boolean(document.querySelector(".live-status-plain")),
      capHidden: Boolean(cap?.hidden),
      liveRing: Boolean(area?.querySelector(".live-avatar .badge-ring")),
      shellH: shell ? Math.round(shell.getBoundingClientRect().height) : 0,
      noCard: Boolean(noCard),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  assert(s7Rest.rest && !s7Rest.workingCapsule && !s7Rest.waitingCapsule && !s7Rest.plainLeak &&
    s7Rest.capHidden && !s7Rest.liveRing && s7Rest.shellH === 40 && s7Rest.noCard && !s7Rest.overflow,
    `idle session with background task must rest quietly as bare 32pt avatar, got ${JSON.stringify(s7Rest)}`);
  await shotPair("unify-rest");

  // 7a3. With the task finished and nothing else to report, the avatar rests bare.
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "patch", sessionId: "as-unify-rest", backgroundTasks: [] });
  });
  await flushRender();
  assert((await page.evaluate(() => document.querySelector(".live-capsule-body")?.hidden)) === true,
    "no background task and no progress hides to a quiet bare avatar");

  // 7b. Single-line phase replacement: 收到你的消息 -> 准备开始处理 -> 正在组织思路 (all on 1 borderless head row, no card).
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-unify-flow", state: "working", working: true, hasOlder: false,
      look: { ...look, state: "working", pose: "working" }, members,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 120, text: "先看一下状态" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 110, text: "一切正常。" },
        { id: "loc1", ord: 3000000001, kind: "user", live: true, local: "sending", ts: nowSec, text: "再解释一下原理" },
      ],
    });
  }, { look, members, nowSec });
  await flushRender();
  const s7Send = await page.evaluate(() => ({
    capVisible: !document.querySelector(".live-area .live-capsule-body")?.hidden,
    head: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
    noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
  }));
  assert(s7Send.capVisible && /Received your message/.test(s7Send.head) && s7Send.noCard && s7Send.shellH === 40,
    `Send renders inside default 40px working capsule with no composer overlay, got ${JSON.stringify(s7Send)}`);

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "as-unify-flow", state: "working", working: true,
      remove: ["loc1"],
      upsert: [{ id: "u2", ord: 3, kind: "user", ts: nowSec, text: "再解释一下原理" }],
    });
  }, { nowSec });
  await flushRender();
  const s7Wait = await page.evaluate(() => ({
    capVisible: !document.querySelector(".live-area .live-capsule-body")?.hidden,
    head: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
    noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
  }));
  assert(s7Wait.capVisible && /Thinking/.test(s7Wait.head) && s7Wait.noCard && s7Wait.shellH === 40,
    `Thinking replaces prior phase inside the 40px working capsule, got ${JSON.stringify(s7Wait)}`);
  await shotPair("unify-phase");

  // 7c. Thinking renders cleanly inside the 40px working capsule.
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-unify-think", state: "working", working: true, hasOlder: false,
      look: { shape: "cercle", color: "#2F4B9C", state: "working", pose: "working" }, members: [],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 15, text: "解释一下事件循环" },
        { id: "th1", ord: 2, kind: "thought", live: true, ts: nowSec - 10, text: "**Organizing the explanation**\n\nLet me break down microtasks and macrotasks." },
      ],
    });
  }, { nowSec });
  await flushRender();
  const s7Think = await page.evaluate(() => {
    const shell = document.querySelector(".live-area .live-shell");
    return {
      capText: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
      shellH: Math.round(shell?.getBoundingClientRect().height || 0),
      noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
    };
  });
  assert(s7Think.capText === "Organizing the explanation" && s7Think.shellH === 40 && s7Think.noCard,
    `thinking shows clean heading in 40px capsule without inline expansion, got ${JSON.stringify(s7Think)}`);
  await shotPair("unify-think");

  // 7d. Single working tool call renders in the 40px capsule and in the floating composer steps popover.
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-unify-work1", state: "working", working: true, hasOlder: false,
      look: { shape: "cercle", color: "#2F4B9C", state: "working", pose: "working" }, members: [],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 15, text: "读一下 app.js" },
        { id: "t1", ord: 2, kind: "tool", ts: nowSec - 10, text: "", tool: { name: "read_file", status: "running", icon: "description", act: ["Read", "Read"], detail: "app.js" } },
      ],
    });
  }, { nowSec });
  await flushRender();
  await sendCommand(page, "toggleProgress");
  const s7Work1 = await page.evaluate(() => {
    const row = document.querySelector(".live-area .live-card .live-row:not(.leaving)");
    return {
      rows: document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)").length,
      capText: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
      hasSpinner: Boolean(row?.querySelector(".live-icon .spinner")),
      rowShimmer: Boolean(row?.classList.contains("running")),
      noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
    };
  });
  assert(s7Work1.rows === 1 && !s7Work1.noCard && s7Work1.hasSpinner && !s7Work1.rowShimmer && s7Work1.capText.includes("app.js"),
    `single working tool shows spinner in composer popover and phrase in capsule, got ${JSON.stringify(s7Work1)}`);
  await shotPair("unify-work-single");

  // 7e. Multi-line tool list (>1 row -> floating steps card).
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-unify-workn", state: "working", working: true, hasOlder: false,
      look: { shape: "cercle", color: "#2F4B9C", state: "working", pose: "working" }, members: [],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 25, text: "修完测试一下" },
        { id: "t1", ord: 2, kind: "tool", ts: nowSec - 20, text: "", tool: { name: "read_file", status: "done", icon: "description", act: ["Read", "Read"], detail: "app.js" } },
        { id: "t2", ord: 3, kind: "tool", ts: nowSec - 15, text: "", tool: { name: "edit_file", status: "done", icon: "edit", act: ["Edit", "Edit"], detail: "app.css" } },
        { id: "t3", ord: 4, kind: "tool", ts: nowSec - 10, text: "", tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Run"], detail: "web-shots.js" } },
      ],
    });
  }, { nowSec });
  await flushRender();
  await sendCommand(page, "toggleProgress");
  await page.locator(".live-card").evaluate(card => Promise.all(card.getAnimations().map(a => a.finished)));
  const s7WorkN = await page.evaluate(() => {
    const card = document.querySelector(".live-area .live-card");
    const cs = card ? getComputedStyle(card) : null;
    return {
      rows: document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)").length,
      noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
      glass: card.classList.contains("glass") && cs.backdropFilter.includes("blur"),
      borderWidth: cs ? parseFloat(cs.borderTopWidth) : 0,
      rowH: Math.round(document.querySelector(".live-area .live-card .live-row:not(.leaving)")?.getBoundingClientRect().height || 0),
    };
  });
  assert(s7WorkN.rows === 3 && !s7WorkN.noCard && s7WorkN.glass && s7WorkN.borderWidth > 0 && s7WorkN.rowH === 26,
    `multi-line tools show hairline card border at 26px rows, got ${JSON.stringify(s7WorkN)}`);
  await shotPair("unify-work-multi");

  // 8. Defense in depth: NO_REPLY stripped whether standalone mid-turn, mixed as a
  //    trailing line in assistant text, or streaming on a new line, while code fences stay intact.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-mid-noreply", state: "working", working: true, hasOlder: false, look, members,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 60, text: "OK 来吧 A" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 50, text: "NO_REPLY" },
        { id: "t1", ord: 3, kind: "tool", ts: nowSec - 45, text: "", tool: { name: "run_command", status: "done", icon: "terminal", act: ["Run", "Run"], detail: "iosdev ship" } },
        { id: "a2", ord: 4, kind: "agent", ts: nowSec - 40, text: "Build 395 正在上传 TestFlight，等它跑完。\n\nNO_REPLY" },
        { id: "a3", ord: 5, kind: "agent", live: true, ts: nowSec - 5, text: "还在看日志。\n\nNO_" },
      ],
    });
  }, { look, members, nowSec });
  await flushRender();
  const s8 = await page.evaluate(() => [...document.querySelectorAll(".agent-body")].map((el) => el.textContent.trim()));
  assert(JSON.stringify(s8) === JSON.stringify(["Build 395 正在上传 TestFlight，等它跑完。"]),
    `mid-turn NO_REPLY stripped and live text held back, got ${JSON.stringify(s8)}`);

  // 9. Defense in depth: a trailing NO_REPLY in the same turn after an earlier
  //    visible reply (for example, if a hidden note failed to break the turn) must only hide the
  //    NO_REPLY block itself and NEVER swallow the earlier visible reply or pollute copy markdown.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-trailing-noreply-preserve", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 240, text: "现在状态如何" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 230, text: "两路孤立 Opus 进程都在稳步推进。" },
        { id: "n1", ord: 3, kind: "note", ts: nowSec - 60, text: "Run worker: Notification timeout reached" },
        { id: "t1", ord: 4, kind: "tool", ts: nowSec - 55, text: "", tool: { name: "run_command", status: "done", icon: "terminal", act: ["Run", "Run"], detail: "check log" } },
        { id: "a2", ord: 5, kind: "agent", ts: nowSec - 50, text: "NO_REPLY" },
      ],
    });
  }, { look, members, nowSec });
  await flushRender();
  const s9 = await page.evaluate(() => ({
    agents: [...document.querySelectorAll(".agent-body")].map((el) => el.textContent.trim()),
    copyMd: document.querySelector(".turn-meta [data-copy-md]")?.getAttribute("data-copy-md") || null,
  }));
  assert(JSON.stringify(s9.agents) === JSON.stringify(["两路孤立 Opus 进程都在稳步推进。"]),
    `trailing NO_REPLY must not swallow earlier visible reply, got ${JSON.stringify(s9)}`);
  assert(!s9.copyMd || !s9.copyMd.includes("NO_REPLY"),
    `copy markdown must not include trailing NO_REPLY, got ${JSON.stringify(s9)}`);

  // Also verify while working is still true (brief window before working flips to false).
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "as-trailing-noreply-preserve-live", state: "working", working: true, hasOlder: false, look, members,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 240, text: "现在状态如何" },
        { id: "a1", ord: 2, kind: "agent", ts: nowSec - 230, text: "两路孤立 Opus 进程都在稳步推进。" },
        { id: "n1", ord: 3, kind: "note", ts: nowSec - 60, text: "Run worker: Notification timeout reached" },
        { id: "a2", ord: 4, kind: "agent", ts: nowSec - 50, text: "NO_REPLY" },
      ],
    });
  }, { look, members, nowSec });
  await flushRender();
  const s9Live = await page.evaluate(() => [...document.querySelectorAll(".agent-body")].map((el) => el.textContent.trim()));
  assert(JSON.stringify(s9Live) === JSON.stringify(["两路孤立 Opus 进程都在稳步推进。"]),
    `trailing NO_REPLY while working must not swallow earlier visible reply, got ${JSON.stringify(s9Live)}`);

  // First internal assignment, no visible history. A timer is evidence of a wake, not its purpose.
  const silentTask = {
    sessionId: "silent-task", working: false, state: "idle", look, hasOlder: false,
    nextWake: wakeSec, nextWakeTitle: "Internal routine poll", progress: silentProg,
    items: [
      { id: "i", ord: 1, kind: "inbox", sender: "turn-source", text: "Internal assignment", ts: nowSec - 100 },
      { id: "c", ord: 2, kind: "commentary", text: "Checking records", ts: nowSec - 95 },
      { id: "a", ord: 3, kind: "agent", text: "NO_REPLY", ts: nowSec - 80 },
    ],
  };
  const taskStatus = async (fields) => {
    await page.evaluate((msg) => window.SwarmChat.receive(msg), { type: "patch", sessionId: silentTask.sessionId, ...fields });
    await flushRender();
    return page.locator(".live-capsule-body:visible").allTextContents();
  };
  const scheduled = await taskStatus({ type: "setSession", ...silentTask });
  assert(!scheduled.length, `idle silent turn with unfinished checklist stays quiet beside avatar, got ${JSON.stringify(scheduled)}`);
  assert((await composerState(page))?.progress?.count === "3/4", "composer still shows the unfinished checklist tally");
  assert(!/Internal|Checking records|NO_REPLY/.test(await page.locator("body").innerText()), "internal text stays hidden");
  assert(!(await taskStatus({ nextWake: null })).length, "without wake also stays quiet beside avatar");
  assert(!(await taskStatus({ hasOlder: true })).length, "a chat with history also stays quiet beside avatar");
  assert(!(await taskStatus({ hasOlder: false, progress: null, nextWake: wakeSec })).length, "wake alone stays quiet");
  const finished = { ...silentProg, groups: silentProg.groups.map((g) => ({
    ...g, steps: g.steps.map((step) => ({ ...step, status: "completed" })),
  })) };
  assert(!(await taskStatus({ progress: finished })).length, "finished progress stays quiet");
  assert(!(await taskStatus({ progress: silentProg, upsert: [
    { id: "a", ord: 3, kind: "agent", text: "Ready", ts: nowSec - 80 },
  ] })).length, "a visible reply needs no fallback");

  await page.close();
  console.log("avatar status & silent turns: ok");
}

// Exercise the chat bridge and the actual hit target, including a steer immediately after commentary.
async function runSummaryTurnTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "light" });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  const send = async (msg) => {
    await page.evaluate((m) => window.SwarmChat.receive({ sessionId: "summary-turn", type: "patch", ...m }), msg);
    await page.waitForTimeout(380);
  };
  const state = () => page.evaluate(() => {
    const area = document.querySelector(".live-area");
    return {
      height: area.offsetHeight,
      workingCapsule: area.classList.contains("working-capsule"),
      // The native composer's top edge, and its progress button (`composerState`).
      dockY: innerHeight - window.SwarmChat.getState().dock.covers,
      button: String(Boolean(window.__composerState?.progress?.expanded)),
      count: window.__composerState?.progress?.count,
      recent: Boolean(area.querySelector(".recent-steps")),
      expanded: String(!area.classList.contains("collapsed")),
      head: (area.querySelector(".live-capsule-text")?.textContent || "").trim(),
      rows: [...area.querySelectorAll(".live-card .live-row:not(.leaving)")].map((r) => r.textContent.trim()),
      jumps: window.__swarmSent.filter((m) => ["openReasoning", "openStep"].includes(m.action)).length,
    };
  });
  const user = (ord) => ({ id: "u" + ord, ord, kind: "user", text: "继续" });
  const step = (ord, name = "read_file") => ({ id: "t" + ord, ord, kind: "tool",
    tool: { name, status: "done", icon: "description", act: ["Read", "Read"], detail: "file" + ord } });
  const reply = (ord) => ({ id: "a" + ord, ord, kind: "agent", text: "状态更新" });
  await send({ type: "setSession", state: "working", working: true,
    look: { shape: "cercle", color: "#5E6AD2", state: "working" }, items: [user(1)] });
  await page.evaluate(() => { window.__swarmSent = []; });
  const positions = () => page.evaluate(() => [".user-text", ".live-head"].map((sel) =>
    document.querySelector(sel).getBoundingClientRect().top));
  // A preceding message can still be growing after 380 ms on a slow frame.
  // Wait only before the baseline so a shift caused by the card itself still fails.
  const waitForMessageGrowth = (lastId) => page.waitForFunction((id) => {
    const blocks = document.querySelector(".transcript-blocks");
    return blocks?.querySelector(`[data-block-id="${id}"]`) && [...blocks.children].every((block) =>
      !block.getAnimations().some((a) => a.playState !== "finished" &&
        a.effect.getKeyframes().some((frame) => "height" in frame)));
  }, lastId, { timeout: 2000 });
  const empty = await state();
  const beforeOpen = await positions();
  await sendCommand(page, "toggleProgress");
  const opened = await state();
  assert(JSON.stringify(beforeOpen) === JSON.stringify(await positions()), "Opening must not move messages or status");
  await send({ upsert: [step(2)], liveSummary: { turnId: "u1", entries: [{ seq: 1, text: "检查文件" }] } });
  const first = await state();
  await send({ upsert: [reply(3)] });
  const commentary = await state();
  await send({ upsert: [user(4), user(5)], liveSummary: null });
  const steered = await state();
  await waitForMessageGrowth("u5");
  const beforeProgress = await positions();
  await send({ upsert: [step(6, "progress_step")],
    progress: { groups: [{ steps: [{ id: "p", title: "核验输出", status: "completed" }] }] } });
  const progress = await state();
  assert(JSON.stringify(beforeProgress) === JSON.stringify(await positions()), "Switching Steps to Progress preserves all positions");
  const card = await page.locator(".live-card").boundingBox();
  assert(card && card.height > 26 && Math.abs(card.y + card.height + 8 - progress.dockY) < 1, "Progress floats directly above the composer");
  await send({ upsert: [reply(7), step(8), user(9), user(10)] });
  const again = await state();
  await send({ working: false, state: "idle", upsert: [reply(11)] });
  const idle = await state();
  await waitForMessageGrowth("a11");
  const beforeClose = await positions();
  await sendCommand(page, "toggleProgress");
  assert(JSON.stringify(beforeClose) === JSON.stringify(await positions()), "Closing does not move the chat");
  const hidden = await state();
  await sendCommand(page, "toggleProgress");
  const reopened = await state();
  await send({ working: true, state: "working", upsert: [user(12), step(13)] });
  const next = await state();
  await send({ upsert: [{ ...step(14), tool: { name: "exec", status: "done", act: ["Set progress", "Set progress"] } }],
    progress: { groups: [{ steps: [{ id: "p2", title: "检查日志", status: "working" }] }] } });
  await sendCommand(page, "toggleProgress");
  await send({ upsert: [{ ...user(15), local: "sending", live: true, ts: Date.now() / 1000 }] });
  const local = await state();
  await send({ remove: ["u15"], upsert: [user(16), step(17)] });
  const saved = await state();
  await send({ working: false, state: "idle" });
  await send({ working: true, state: "working", upsert: [user(18), step(19)] });
  const restart = await state();
  const samples = { empty, opened, hidden, first, commentary, steered, progress, again, idle, reopened, next, local, saved, restart };
  console.log("Summary turn", JSON.stringify(samples));
  assert(Object.values(samples).every((s) => s.height === 40 && !s.jumps),
    "Live area stays locked at 40px across working and idle states without inline expansion or navigation");
  assert(Object.values(samples).every((s) => s.button === s.expanded && s.dockY === empty.dockY),
    "Toolbar and card agree and the composer never moves");
  assert(progress.count === "1/1" && again.count === "1/1" && next.count === "1/1", "Count follows the session");
  assert(empty.expanded === "false" && opened.expanded === "true" && hidden.expanded === "false" && first.expanded === "true", "Empty summary toggles");
  assert([first, commentary, steered].every((s) => s.rows.length === 1 && s.rows[0].includes("file2")),
    "Commentary and repeated steer preserve the live steps");
  assert([progress, again].every((s) => s.rows.length === 1 && s.rows[0].includes("核验输出")), "Progress wins for this turn");
  assert(next.head.includes("file13") && restart.head.includes("file19"),
    `Without an engine notice the live capsule shows the current step, got ${JSON.stringify([next.head, restart.head])}`);
  assert(idle.expanded === "true" && reopened.expanded === "true" && reopened.rows.length === 1 && reopened.rows[0].includes("核验输出"),
    "Reopening the finished turn retains its completed checklist");
  assert(next.rows.length === 1 && next.rows[0].includes("核验输出") && !next.recent, "The checklist alone stays across turns");
  assert([local, saved].every((s) => s.expanded === "false" && s.rows.length === 1 && s.rows[0].includes("检查日志")),
    "A Codex progress call and manual collapse survive local-to-saved steer replacement");
  assert(restart.expanded === "false" && restart.rows.length === 1 && restart.rows[0].includes("检查日志") && !restart.recent,
    "Idle preserves the checklist without a steps link");

  // Reopen with only the persisted transcript. No running DOM state can disambiguate these snapshots.
  const cold = async (sessionId, items, hasProgress = true) => {
    await send({ type: "setSession", sessionId, working: true, state: "working", items,
      progress: hasProgress ? { groups: [{ steps: [{ id: "p", title: "核验输出", status: "working" }] }] } : null });
    return state();
  };
  const start = { ...user(1), turnStart: true };
  const steer = { ...user(9), turnStart: false };
  const newTurn = { ...user(9), turnStart: true };
  const history = [start, step(2, "progress"), step(3), reply(8)];
  const kept = await cold("cold-progress", [...history, steer, step(10)]);
  const reset = await cold("cold-next", [...history, newTurn, step(10)]);
  const interrupted = await cold("cold-abort", [...history, step(8.5), newTurn, step(10)]);
  const steps = await cold("cold-steps", [start, ...[2, 3, 4, 5, 6, 7].map((i) => step(i)), reply(8), steer], false);
  assert(kept.rows.length === 1 && kept.rows[0].includes("核验输出"), "Cold steer retains progress through commentary");
  assert([reset, interrupted].every((s) => s.rows.length === 1 && s.rows[0].includes("核验输出") && !s.recent),
    "New and aborted turns retain only progress on reload");
  assert(steps.rows.length === 5 && steps.rows.every((row, i) => row.includes("file" + (7 - i))),
    "Cold steer retains the last five steps in order");
  await cold("cold-page", [steer, step(10)]);
  await send({ sessionId: "cold-page", upsert: history });
  const paged = await state();
  assert(paged.rows.length === 1 && paged.rows[0].includes("核验输出"),
    "Loading the original opener before a steer restores the earlier progress call");
  // A list with only cancelled items still opens Progress even though it has no tally.
  // What the composer's progress button shows: the tally, 进度 for a list without one, nothing for steps alone.
  const badge = () => composerState(page).then((s) => s?.progress);
  const single = await badge();
  const updateList = async steps => send({ sessionId: "cold-page", progress: { groups: [{ steps }] } });
  await updateList(Array.from({ length: 12 }, (_, i) => ({ id: String(i), title: "Item " + i, status: "completed" })));
  const double = await badge();
  await sendCommand(page, "toggleProgress");
  await updateList([{ id: "cancel", title: "Cancelled item", status: "cancelled" }]);
  const cancelled = await badge();
  const cancelledRows = (await state()).rows;
  await updateList([]);
  const cleared = await badge();
  const restored = (await state()).rows;
  assert([single, double, cancelled, cleared].every(Boolean) && single.count === "0/1" && !single.wide &&
    double.count === "12/12" && double.wide &&
    cancelled.count === "Progress" && cancelledRows.some(r => r.includes("Cancelled item")) &&
    cleared.count === "" && restored.some(r => r.includes("file10")),
    `one fixed Progress slot through updates and clear: ${JSON.stringify({single, double, cancelled, cleared, cancelledRows, restored})}`);
  await page.close();
}

async function checkReadOnlyStatus(page, selector, expanded = false) {
  const target = page.locator(selector);
  const sent = await page.evaluate(() => window.__swarmSent.length);
  await target.click({ timeout: 2500 });
  const result = await page.evaluate((index) => {
    const right = document.querySelector(".live-head-main");
    const actions = window.__swarmSent.slice(index).filter(m => /^(open|agentMenu)/.test(m.action));
    return {
      actions, expanded: String(Boolean(window.__composerState?.progress?.expanded)),
      collapsed: right.closest(".live-area").classList.contains("collapsed"),
      interactive: [right, ...right.querySelectorAll("*")].some(el => {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || el.closest(".live-tabs")) return false;
        return el.matches("button, a, [role=button], [role=link], [tabindex], [data-open-member], [aria-expanded], [data-pressing], [data-press-fade]") ||
          cs.cursor === "pointer";
      }),
    };
  }, sent);
  assert(!result.actions.length && !result.interactive && result.expanded === String(expanded) && result.collapsed === !expanded,
    `Read-only ${selector} must leave the card ${expanded ? "open" : "closed"}: ${JSON.stringify(result)}`);
}

// Incremental Chinese live summary beside the working avatar:
// - Thought-only turns keep raw thought lines beside the avatar above the Steps card.
// - Once the first tool call arrives, liveSummary kicks in on .live-head-row with shimmer, plays unseen entries
//   smoothly without extra progress bars/dots, and persists played seq in localStorage per session.
// - Floating Steps card caps at 5 rows (26px), shows lightbulb on thinking rows, spinner on running tools, and NO shimmer.
async function runLiveSummaryTest(browser, baseUrl, outDir) {
  const page = await webkitPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "light", deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  const flush = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const look = { shape: "cercle", color: "#5E6AD2", state: "working", pose: "working" };
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Thought-only turn: shows raw thought before liveSummary arrives, then replaces with liveSummary
  //    even with zero tool calls with the thought retained in the card.
  await page.evaluate(({ look, nowSec }) => {
    localStorage.removeItem("agentix.liveSummary.played");
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-turn-1", state: "working", working: true, hasOlder: false, look,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 10, text: "解释一下锁" },
        { id: "th1", ord: 2, kind: "thought", live: true, ts: nowSec - 5, text: "**Comparing lock types**\n\nMutex vs RLock." },
      ],
    });
  }, { look, nowSec });
  await flush();
  const s1Before = await page.evaluate(() => ({
    capText: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
    noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
  }));
  assert(s1Before.capText === "Comparing lock types" && s1Before.shellH === 40 && s1Before.noCard,
    `thought-only turn renders heading in 40px capsule before liveSummary arrives: ${JSON.stringify(s1Before)}`);

  // Once liveSummary arrives for the pure-thinking turn, it shows in the shimmering capsule!
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "ls-turn-1",
      liveSummary: { turnId: "u1", entries: [{ seq: 1, text: "对比互斥锁和可重入锁的差别", ts: nowSec }] },
    });
  }, { nowSec });
  await flush();
  const s1After = await page.evaluate(() => ({
    head: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
    shimmer: Boolean(document.querySelector(".live-area .live-capsule-body.running")),
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
    noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
  }));
  assert(s1After.head === "对比互斥锁和可重入锁的差别" && s1After.shimmer && s1After.shellH === 40 && s1After.noCard,
    `liveSummary notice renders with shimmer inside 40px capsule without opening composer Steps: ${JSON.stringify(s1After)}`);

  // 2. Tool calls + liveSummary playback inside the fixed-height card + floating composer Steps popover.
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-turn-2", state: "working", working: true, hasOlder: false, look,
      liveSummary: {
        turnId: "u1",
        entries: [
          { seq: 1, text: "翻完接口日志，定位到超时入口", ts: nowSec - 20 },
          { seq: 2, text: "改完重试逻辑，准备跑单元测试", ts: nowSec - 5 },
        ],
      },
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 40, text: "排查下超时问题" },
        { id: "th1", ord: 2, kind: "thought", ts: nowSec - 35, text: "**Reading timeout logs**\n\nFound retry loop." },
        { id: "t1", ord: 3, kind: "tool", ts: nowSec - 32, tool: { name: "read_file", status: "done", icon: "description", act: ["Read", "Read"], detail: "runner.py" } },
        { id: "t2", ord: 4, kind: "tool", ts: nowSec - 28, tool: { name: "read_file", status: "done", icon: "description", act: ["Read", "Read"], detail: "live_summary.py" } },
        { id: "t3", ord: 5, kind: "tool", ts: nowSec - 24, tool: { name: "edit_file", status: "done", icon: "edit", act: ["Edit", "Edit"], detail: "app.js" } },
        { id: "th2", ord: 6, kind: "thought", ts: nowSec - 18, text: "**Checking unit tests**\n\nRun suite." },
        { id: "t4", ord: 7, kind: "tool", ts: nowSec - 12, tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Run"], detail: "pytest tests/" } },
      ],
    });
  }, { look, nowSec });
  await flush();
  await sendCommand(page, "toggleProgress");
  await page.waitForTimeout(240);
  await page.locator(".live-card").evaluate(card => Promise.all(card.getAnimations().map(a => a.finished)));
  const s2First = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")];
    const head = document.querySelector(".live-area .live-capsule-text");
    return {
      head: head?.textContent.trim() || "",
      headShimmer: Boolean(document.querySelector(".live-area .live-capsule-body.running")),
      rowCount: rows.length,
      firstHasSpinner: Boolean(rows[0]?.querySelector(".live-icon .spinner")),
      hasThoughtBulb: rows.some((r) => r.querySelector(".live-thought-line") && (r.querySelector(".live-icon .sym")?.textContent || "").trim() === "lightbulb"),
      anyCardShimmer: rows.some((r) => r.classList.contains("running")),
      rowHeights: rows.map((r) => Math.round(r.getBoundingClientRect().height)),
      noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
    };
  });
  assert(s2First.head === "翻完接口日志，定位到超时入口" && s2First.headShimmer && !s2First.noCard,
    `first unseen summary plays with shimmer inside working capsule: ${JSON.stringify(s2First)}`);
  assert(s2First.rowCount === 5 && s2First.firstHasSpinner && s2First.hasThoughtBulb && !s2First.anyCardShimmer && s2First.rowHeights.every((h) => h === 26),
    `Composer Steps popover caps at 5 rows (26px), spinner on running tool, lightbulb on thought, zero shimmer: ${JSON.stringify(s2First)}`);

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    await page.screenshot({ path: path.join(outDir, "live-summary-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(120);
    await page.screenshot({ path: path.join(outDir, "live-summary-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
  }

  await page.waitForFunction(() => (document.querySelector(".live-area .live-capsule-text")?.textContent || "").trim() === "改完重试逻辑，准备跑单元测试", null, { timeout: 4500 });
  const budgetSummary = "已核实 440469 因过滤过严丢掉四成样本";
  await page.evaluate(({ nowSec, budgetSummary }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "ls-turn-2",
      liveSummary: {
        turnId: "u1",
        entries: [
          { seq: 1, text: "翻完接口日志，定位到超时入口", ts: nowSec - 20 },
          { seq: 2, text: "改完重试逻辑，准备跑单元测试", ts: nowSec - 5 },
          { seq: 3, text: budgetSummary, ts: nowSec },
        ],
      },
    });
  }, { nowSec, budgetSummary });
  await page.waitForFunction((target) => (document.querySelector(".live-area .live-capsule-text")?.textContent || "").trim() === target, budgetSummary, { timeout: 4500 });

  const overlongSummary = "已核实 440469 确实踩中 selectType=7 配置异常并准备继续排查其余六组实验";
  await page.evaluate(({ nowSec, overlongSummary }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "ls-turn-2",
      liveSummary: {
        turnId: "u1",
        entries: [
          { seq: 1, text: "翻完接口日志，定位到超时入口", ts: nowSec - 20 },
          { seq: 2, text: "改完重试逻辑，准备跑单元测试", ts: nowSec - 5 },
          { seq: 3, text: "已核实 440469 因过滤过严丢掉四成样本", ts: nowSec - 2 },
          { seq: 4, text: overlongSummary, ts: nowSec },
        ],
      },
    });
  }, { nowSec, overlongSummary });
  await page.waitForFunction((target) => (document.querySelector(".live-area .live-capsule-text")?.textContent || "").trim() === target, overlongSummary, { timeout: 4500 });
  const singleLineGuard = await page.evaluate(() => ({
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  }));
  assert(singleLineGuard.shellH === 40 && !singleLineGuard.overflowX,
    `overlong summary keeps single-line 40px capsule without horizontal overflow: ${JSON.stringify(singleLineGuard)}`);

  // 2b. Only the composer collapses & expands the Steps card smoothly without opening Reasoning!
  await page.evaluate(() => { window.__swarmSent = []; });
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) === 0, null, { timeout: 2000 });
  const afterCollapse = await page.evaluate(() => ({
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
    noCard: document.querySelector(".live-area")?.classList.contains("no-card"),
    cardH: Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0),
    reasoningClicks: (window.__swarmSent || []).filter((m) => m.action === "openReasoning").length,
  }));
  assert(afterCollapse.collapsed && afterCollapse.noCard && afterCollapse.cardH === 0 && afterCollapse.reasoningClicks === 0,
    `the composer collapses Steps card cleanly without opening Reasoning: ${JSON.stringify(afterCollapse)}`);
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area .live-capsule-body").click();
  const afterCapTap = await page.evaluate(() => ({
    menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
    stillCapsule: document.querySelector(".live-area")?.classList.contains("working-capsule"),
    reasoningClicks: (window.__swarmSent || []).filter((m) => m.action === "openReasoning").length,
  }));
  assert(afterCapTap.menus.length === 1 && afterCapTap.menus[0].tab === "steps" && afterCapTap.stillCapsule && afterCapTap.collapsed && afterCapTap.reasoningClicks === 0,
    `tapping the working capsule opens Agent Detail Steps tab without inline expansion: ${JSON.stringify(afterCapTap)}`);
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) > 100, null, { timeout: 2000 });
  const afterExpand = await page.evaluate(() => ({
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
    noCard: document.querySelector(".live-area")?.classList.contains("no-card"),
    cardH: Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0),
  }));
  assert(!afterExpand.collapsed && !afterExpand.noCard && afterExpand.cardH > 100,
    `the composer again smoothly expands Steps card: ${JSON.stringify(afterExpand)}`);

  await sendCommand(page, "toggleProgress");
  // 2b-menu. A tap or right-click on `.live-avatar` opens the native AgentMenu, neither toggling the Steps card
  //          nor opening the HTML context menu.
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area .live-avatar").click();
  const afterShortTap = await page.evaluate(() => {
    const sent = window.__swarmSent || [];
    return {
      menus: sent.filter((m) => m.action === "agentMenu"),
      collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
      reasoningClicks: sent.filter((m) => m.action === "openReasoning").length,
    };
  });
  assert(
    afterShortTap.menus.length === 1 &&
      afterShortTap.menus[0].sessionId === "ls-turn-2" &&
      afterShortTap.menus[0].rect?.w >= 28 &&
      afterShortTap.menus[0].rect?.h >= 28 &&
      afterShortTap.collapsed &&
      afterShortTap.reasoningClicks === 0,
    `short tapping live avatar must dispatch native agentMenu without toggling Steps card: ${JSON.stringify(afterShortTap)}`
  );

  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area .live-avatar").click({ button: "right" });
  const afterRightClick = await page.evaluate(() => {
    const sent = window.__swarmSent || [];
    return {
      menus: sent.filter((m) => m.action === "agentMenu"),
      other: sent.filter((m) => m.action !== "agentMenu").map((m) => m.action),
      collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
      htmlMenuOpen: !document.getElementById("msg-context-menu")?.hidden,
    };
  });
  assert(
    afterRightClick.menus.length === 1 &&
      afterRightClick.menus[0].sessionId === "ls-turn-2" &&
      afterRightClick.other.length === 0 &&
      afterRightClick.collapsed &&
      !afterRightClick.htmlMenuOpen,
    `right-clicking live avatar must open the native AgentMenu without collapsing Steps card or opening the HTML menu: ${JSON.stringify(afterRightClick)}`
  );

  // Resting avatar (no card, `.live-area.rest`): tap and right-click both open AgentMenu.
  await page.evaluate(({ look, nowSec }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "ls-rest-menu",
      state: "idle",
      working: false,
      hasOlder: false,
      look,
      items: [
        { id: "rm1", ord: 1, kind: "user", ts: nowSec - 20, text: "done?" },
        { id: "rm2", ord: 2, kind: "agent", ts: nowSec - 10, text: "All done." },
      ],
    });
  }, { look, nowSec });
  await page.waitForFunction(() => Boolean(document.querySelector(".live-area.rest .live-avatar")), null, { timeout: 2000 });
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area.rest .live-avatar").click();
  await page.locator(".live-area.rest .live-avatar").click({ button: "right" });
  const restMenuCheck = await page.evaluate(() => {
    const sent = window.__swarmSent || [];
    return {
      menus: sent.filter((m) => m.action === "agentMenu"),
      reasoningClicks: sent.filter((m) => m.action === "openReasoning").length,
    };
  });
  assert(
    restMenuCheck.menus.length === 2 &&
      restMenuCheck.menus.every((m) => m.sessionId === "ls-rest-menu") &&
      restMenuCheck.reasoningClicks === 0,
    `resting live avatar must open AgentMenu on tap and on right-click: ${JSON.stringify(restMenuCheck)}`
  );

  // 3. Re-opening the same session skips already-played seq 1-2 and lands directly on seq 3.
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-other", state: "idle", working: false, hasOlder: false, look,
      items: [{ id: "uo", ord: 1, kind: "user", ts: nowSec - 10, text: "hi" }, { id: "ao", ord: 2, kind: "agent", ts: nowSec - 5, text: "hi" }],
    });
  }, { look, nowSec });
  await flush();
  await page.evaluate(({ look, nowSec, budgetSummary, overlongSummary }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-turn-2", state: "working", working: true, hasOlder: false, look,
      liveSummary: {
        turnId: "u1",
        entries: [
          { seq: 1, text: "翻完接口日志，定位到超时入口", ts: nowSec - 20 },
          { seq: 2, text: "改完重试逻辑，准备跑单元测试", ts: nowSec - 5 },
          { seq: 3, text: budgetSummary, ts: nowSec - 2 },
          { seq: 4, text: overlongSummary, ts: nowSec },
        ],
      },
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 40, text: "排查下超时问题" },
        { id: "t4", ord: 7, kind: "tool", ts: nowSec - 12, tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Run"], detail: "pytest tests/" } },
      ],
    });
  }, { look, nowSec, budgetSummary, overlongSummary });
  await flush();
  const reopened = await page.evaluate(() => document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "");
  assert(reopened === overlongSummary, `re-opening session skips already-played seq 1-3: ${JSON.stringify(reopened)}`);

  // 3. Multi-post board wake (grouped .turn-source): liveSummary matches whether turnId is the first or last inbox post!
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-multi-inbox", state: "working", working: true, hasOlder: false, look,
      liveSummary: { turnId: "s1127p2", entries: [{ seq: 1, text: "已核验门禁并准备合并", ts: nowSec }] },
      items: [
        { id: "s1127p0", ord: 1, kind: "inbox", sender: "agentix-lead", ts: nowSec - 20, text: "post 1" },
        { id: "s1127p1", ord: 2, kind: "inbox", sender: "bug-watch", ts: nowSec - 19, text: "post 2" },
        { id: "s1127p2", ord: 3, kind: "inbox", sender: "live-summary", ts: nowSec - 18, text: "post 3" },
        { id: "th9", ord: 4, kind: "thought", live: true, ts: nowSec - 5, text: "**English raw thought that must be replaced**" },
      ],
    });
  }, { look, nowSec });
  await flush();
  const multiHead = await page.evaluate(() => document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "");
  assert(multiHead === "已核验门禁并准备合并", `multi-post board wake renders Chinese summary notice: ${JSON.stringify(multiHead)}`);

  // 4. regression: send a message, switch away while the turn finishes in the background,
  //    return with `working: false` + stale previous-turn `liveSummary`, wait >3s (AFTER_TEXT_MS):
  //    the resting avatar must stay `.rest` with ZERO `.live-head-row.running` shimmer and ZERO stale summary!
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-bug275", state: "idle", working: false, hasOlder: false,
      look: { ...look, state: "idle", pose: "idle" },
      liveSummary: { turnId: "u0", entries: [{ seq: 1, text: "对比两波种子指标，发现过半精英已失效", ts: nowSec - 120 }] },
      items: [
        { id: "u0", ord: 1, kind: "user", ts: nowSec - 130, text: "看下这两波结果" },
        { id: "a0", ord: 2, kind: "agent", ts: nowSec - 110, text: "已整理完结论，要同步给子代理吗？" },
      ],
    });
    // User sends "可以" (records sendPhasesBy entry while working is still false)
    window.SwarmChat.receive({
      type: "patch", sessionId: "ls-bug275",
      upsert: [{ id: "local-275", ord: 3000000001, kind: "user", live: true, local: "sending", ts: nowSec - 5, text: "可以" }],
    });
  }, { look, nowSec });
  await flush();
  // User immediately switches to another chat while "可以" finishes in the background
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-other-275", state: "idle", working: false, hasOlder: false,
      look: { ...look, state: "idle", pose: "idle" },
      items: [{ id: "uo", ord: 1, kind: "user", ts: nowSec - 10, text: "hi" }, { id: "ao", ord: 2, kind: "agent", ts: nowSec - 5, text: "hi" }],
    });
  }, { look, nowSec });
  await flush();
  // User switches back to `ls-bug275` after the turn already finished (`working: false`, saved reply, stale `u0` liveSummary)
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-bug275", state: "idle", working: false, hasOlder: false,
      look: { ...look, state: "idle", pose: "idle" },
      liveSummary: { turnId: "u0", entries: [{ seq: 1, text: "对比两波种子指标，发现过半精英已失效", ts: nowSec - 120 }] },
      items: [
        { id: "u0", ord: 1, kind: "user", ts: nowSec - 130, text: "看下这两波结果" },
        { id: "a0", ord: 2, kind: "agent", ts: nowSec - 110, text: "已整理完结论，要同步给子代理吗？" },
        { id: "u1", ord: 3, kind: "user", ts: nowSec - 5, text: "可以" },
        { id: "a1", ord: 4, kind: "agent", ts: nowSec - 1, text: "已同步给子代理执行。" },
      ],
    });
  }, { look, nowSec });
  await page.waitForTimeout(3400);
  const afterReturn275 = await page.evaluate(() => ({
    rest: Boolean(document.querySelector(".live-area.rest")),
    capText: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
    workingCapsule: Boolean(document.querySelector(".live-area.working-capsule")),
    waitingCapsule: Boolean(document.querySelector(".live-area.waiting-capsule")),
  }));
  assert(
    afterReturn275.rest && !afterReturn275.workingCapsule && !afterReturn275.waitingCapsule && !afterReturn275.capText.includes("对比两波种子指标"),
    `returning to a background-finished session stays resting with no shimmer or stale summary: ${JSON.stringify(afterReturn275)}`
  );

  await page.close();
  assert(errors.length === 0, `live summary test errors: ${errors.join(", ")}`);
  console.log("live summary test: PASSED");
}

// One agent span (DESIGN.md "Agent span"): every agent named on a page is the same capsule, the
// mark and name in the span fill, wherever it sits (text, source line, bubble, tool row, board,
// live status, progress). `min`: how many spans the page must show.
async function assertAgentSpans(page, where, min) {
  const spans = await page.evaluate(() => [...document.querySelectorAll(".member-ref")].filter((el) => el.getClientRects().length).map((el) => {
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    return { where: (el.parentElement.closest("[class]") || {}).className || "", h: r.height, radius: parseFloat(cs.borderTopLeftRadius),
      fill: cs.backgroundColor, weight: cs.fontWeight, mark: !!el.querySelector(".member-ref-icon svg") };
  }));
  assert(spans.length >= min, `${where}: expected at least ${min} agent spans, saw ${spans.length}`);
  // No fill and no capsule since 2026-12-17 (the user: "都不要再使用背景，就直接内联一个图标，加一小段可以点的名字").
  const bad = spans.filter((s) => !/rgba\(0, 0, 0, 0\)|transparent/.test(s.fill) || !s.mark);
  assert(!bad.length, `${where}: an agent shows outside the inline span: ${JSON.stringify(bad)}`);
}

async function runAgentIdTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 420, height: 900 } });
  const out = { name: "onpolicy-scale-1203", label: "On-policy 蒸馏扩量冲刺", session: "conv-onp", retired: "conv-onp-old",
    shape: "sparkle", color: "#3b5bdb" };
  // An unrelated agent whose display label happens to be "Codex": `@Codex 异源审计`
  // must never hijack this agent by label or draw a ghost chip.
  const decoy = { name: "verav", label: "Codex", session: "conv-verav", shape: "shield", color: "#7950f2" };
  const mine = { name: "train-eval", label: "Swarm 停滞与异常看门狗", conversation: "conv-te", shape: "eye", color: "#e152b0" };
  await page.addInitScript(({ out, decoy }) => {
    window.webkit = { messageHandlers: { swarm: { postMessage(m) { window.__swarmSent?.push(m); } } } };
    window.SwarmDemoComplete = (path) => {
      if (!path.startsWith("/v1/agent-labels")) return null;
      const row = { shape: out.shape, color: out.color, name: out.name, label: out.label, conversation: out.session };
      const decoyRow = { shape: decoy.shape, color: decoy.color, name: decoy.name, label: decoy.label, conversation: decoy.session };
      // `Mentions.labels` keys an agent by its id, its conversation and every conversation it has left behind.
      return {
        labels: { [out.name]: out.label, [decoy.name]: decoy.label },
        looks: { [out.name]: row, [out.session]: row, [out.retired]: row, [decoy.name]: decoyRow, [decoy.session]: decoyRow },
      };
    };
  }, { out, decoy });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(200);
  const filler = "目前组内只保留在跑或常驻成员，如果这类常驻的你也想暂时收起来、";
  const sendChat = async (member) => {
    await page.evaluate(({ member, filler, out }) => {
      window.SwarmChat.receive({ type: "setSession", sessionId: "conv-lead", state: "working", hasOlder: false, members: [Object.assign({ state: "waiting", pose: "" }, member)],
        items: [
          { id: "a1", ord: 1, kind: "agent", ts: 1763700000,
            text: `${filler}@train-eval 和 @onpolicy-scale-1203 在跑，\`@train-eval\` 也是，\`@types/node\` 与 \`@gone-agent\` 原样，@gone-agent 不认识，@Codex 也不应命中别名。` },
          // A mention written straight after Chinese, and the link an older message still carries from the days
          // the runner wrote the conversation of the moment into the text.
          { id: "a5", ord: 2, kind: "agent", ts: 1763700001,
            text: `已经开了@train-eval（用 Claude），方案发在 [${out.label}](conversation://${out.retired}) 里。` },
          { id: "u2", ord: 3, kind: "user", text: "看看" },
          { id: "t3", ord: 4, kind: "tool", tool: { name: "read_conversation", status: "done", icon: "forum", act: ["Read conversation", "Read conversation"], detail: "`@onpolicy-scale-1203`" } },
          { id: "t4", ord: 5, kind: "tool", tool: { name: "post_message", status: "running", icon: "send", act: ["Post to @gone-agent", "Post to @gone-agent"], detail: "done" } },
          { id: "t5", ord: 6, kind: "tool", tool: { name: "read_conversation", status: "failed", icon: "forum", act: ["Read conversation", "Read conversation"], detail: "@Codex 异源审计" } },
          { id: "t6", ord: 7, kind: "tool", tool: { name: "read_conversation", status: "failed", icon: "forum", act: ["Read conversation", "Read conversation"], detail: "Codex 异源审计" } },
        ] });
    }, { member, filler, out });
    await page.waitForTimeout(500);
  };
  await sendChat(mine);
  const read = () => page.evaluate(() => {
    const chip = (el) => {
      const svg = el.querySelector("svg.badge");
      const icon = el.querySelector(".member-ref-icon").getBoundingClientRect();
      const name = el.querySelector(".member-ref-name").getBoundingClientRect();
      return { name: el.querySelector(".member-ref-name").textContent, key: svg ? svg.dataset.bk || "disc" : "none",
        open: el.getAttribute("data-open-member") || "", unknown: el.classList.contains("unknown"),
        oneLine: Math.abs(icon.top + icon.height / 2 - (name.top + name.height / 2)) < 6 };
    };
    const body = document.querySelector('[data-block-id="a1"]') || document.querySelector(".agent-body");
    const older = document.querySelector('[data-block-id="a5"]');
    return {
      text: [...body.querySelectorAll(".member-ref")].map(chip),
      older: [...older.querySelectorAll(".member-ref")].map(chip),
      olderRaw: older.textContent,
      code: [...body.querySelectorAll("code")].map((c) => c.textContent),
      raw: /@(train-eval|onpolicy-scale-1203)/.test(body.textContent),
      tools: [...document.querySelectorAll(".live-area .live-pane .member-ref")].map(chip),
      toolText: [...document.querySelectorAll(".live-area .live-pane .live-row")].map((r) => r.textContent),
    };
  });
  const got = await read();
  const want = `${out.shape}/${out.color}`;
  const byName = (list, n) => list.find((c) => c.name === n);
  assert(byName(got.text, mine.label) && byName(got.text, mine.label).key === `${mine.shape}/${mine.color}`, `the group's member is its chip: ${JSON.stringify(got.text)}`);
  assert(byName(got.text, out.label) && byName(got.text, out.label).key === want, `another group's agent has its own mark (${want}): ${JSON.stringify(got.text)}`);
  assert(!got.raw, "no known @id shows raw in a reply");
  assert(got.text.filter((c) => c.name === mine.label).length === 2, `a known @id alone in inline code is its chip: ${JSON.stringify(got.text)}`);
  assert(JSON.stringify(got.code) === JSON.stringify(["@types/node", "@gone-agent"]), `other inline code stays literal: ${JSON.stringify(got.code)}`);
  assert(!byName(got.text, "gone-agent"), `an unknown @word in a reply stays text: ${JSON.stringify(got.text)}`);
  assert(!byName(got.text, decoy.label), `a display label after @ does not hijack an unrelated agent in a reply: ${JSON.stringify(got.text)}`);
  assert(got.text.every((c) => c.oneLine), `no chip breaks between its mark and name: ${JSON.stringify(got.text)}`);
  assert(byName(got.tools, out.label) && byName(got.tools, out.label).key === want, `a board tool's known target is its chip: ${JSON.stringify(got.tools)} ${JSON.stringify(got.toolText)}`);
  assert(!byName(got.tools, "gone-agent"), `an unknown @id in a board tool stays plain text (no ghost chip): ${JSON.stringify(got.tools)}`);
  assert(!byName(got.tools, decoy.label), `a failed read_conversation with @Codex 异源审计 never renders a ghost/decoy chip: ${JSON.stringify(got.tools)}`);
  assert(got.tools.length === 1, `only the one known board tool target renders a chip: ${JSON.stringify(got.tools)}`);
  assert(got.toolText.every((t) => !/@onpolicy|`/.test(t)), `no raw known @id (or its backticks) in a tool row: ${JSON.stringify(got.toolText)}`);
  assert(got.toolText.some((t) => t.includes("@gone-agent")), `unknown @gone-agent stays literal in tool row: ${JSON.stringify(got.toolText)}`);
  assert(got.toolText.some((t) => t.includes("@Codex 异源审计")), `legacy @Codex 异源审计 stays literal in tool row: ${JSON.stringify(got.toolText)}`);
  assert(got.toolText.some((t) => t.includes("Codex 异源审计") && !t.includes("@Codex 异源审计")), `cleaned Codex 异源审计 stays plain text in tool row: ${JSON.stringify(got.toolText)}`);
  // An @id written straight after Chinese is the agent too: the character before it is not a word before an id.
  const afterCJK = byName(got.older, mine.label);
  assert(afterCJK && afterCJK.key === `${mine.shape}/${mine.color}` && afterCJK.open === mine.conversation,
    `an @id right after Chinese is its chip: ${JSON.stringify(got.older)} in ${JSON.stringify(got.olderRaw)}`);
  // The link an older message carries to a conversation the agent has left: its own mark, and it opens the
  // conversation the agent has now, never the retired one.
  const retired = byName(got.older, out.label);
  assert(retired && retired.key === want && !retired.unknown && retired.open === out.session,
    `a retired conversation resolves to its agent and current conversation: ${JSON.stringify(got.older)}`);
  // The agent moves to another engine: the same older message follows it to the new conversation, still in color.
  await sendChat(Object.assign({}, mine, { conversation: "conv-te-2" }));
  const moved = await read();
  const after = byName(moved.older, mine.label);
  assert(after && after.open === "conv-te-2" && after.key === `${mine.shape}/${mine.color}`,
    `a mention follows its agent to a new conversation: ${JSON.stringify(moved.older)}`);
  assert(byName(moved.text, mine.label) && byName(moved.text, mine.label).open === "conv-te-2",
    `every older mention follows it, not only the newest: ${JSON.stringify(moved.text)}`);
  await sendChat(mine);
  // The chip that wrapped in the user's screenshot: at every width, mark and name stay on one line.
  for (let w = 300; w <= 420; w += 7) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForTimeout(30);
    const broken = await page.evaluate(() => [...document.querySelectorAll(".agent-body .member-ref")].some((el) => el.getClientRects().length > 1));
    assert(!broken, `a chip broke across lines at width ${w}`);
  }
  await assertAgentSpans(page, "agent id", 5);
  await page.evaluate(({ out, decoy }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "patch", sessionId: "conv-lead", progress: { groups: [{ steps: [
      { id: "1", title: `Other team: @${out.name}`, status: "working" },
      { id: "2", title: `Reserved: @${decoy.label}`, status: "pending" },
    ] }] } });
  }, { out, decoy });
  await page.waitForTimeout(30);
  await sendDock(page);
  if (!(await composerState(page))?.progress?.expanded) await sendCommand(page, "toggleProgress");
  const assigned = page.locator(".live-card .progress-row").first();
  const unavailable = page.locator(".live-card .progress-row").last();
  await assigned.locator(".member-ref").click({ timeout: 2500 });
  await unavailable.click({ timeout: 2500 });
  const targets = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember").map(m => m.sessionId));
  assert(targets.length === 1 && targets[0] === out.session && await assigned.locator("svg.badge").getAttribute("data-bk") === want,
    "Only the real board id in a step title resolves to its worker: " + JSON.stringify(targets));
  assert(await unavailable.locator(".glyph.pending").count() === 1 && await unavailable.locator(".member-ref").count() === 0,
    "A display name in a step title stays plain text without a dead link");
  await page.context().close();
  console.log("agent id test: PASSED");
}

async function runChatSwitchTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 } });
  await page.addInitScript(() => {
    window.labelRequests = 0;
    window.SwarmDemoComplete = (path) => {
      if (path !== "/v1/agent-labels") return null;
      window.labelRequests++;
      return { labels: {}, looks: {} };
    };
  });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  const demo = (n) => JSON.parse(fs.readFileSync(path.join(webRoot, "demo", `${n}.json`), "utf8"));
  const A = demo("chat");
  const B = demo("work");
  B.state = "idle";
  for (const it of B.items) delete it.live;
  B.items = B.items.concat(A.items.map((it) => Object.assign({}, it, { id: `x${it.id}`, ord: 500 + it.ord })));
  await page.evaluate(async (m) => {
    window.SwarmChat.receive(m);
    const deadline = performance.now() + 3000;
    while (document.getElementById("root").classList.contains("arriving") && performance.now() < deadline) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, A);
  const frames = await page.evaluate(async (B) => {
    const out = [];
    const end = () => Math.round(document.querySelector("[data-slot='blocks']").getBoundingClientRect().bottom - innerHeight);
    const hidden = () => document.getElementById("root").classList.contains("arriving");
    // Sample after all rAF callbacks and ResizeObserver of each frame have run (what gets painted).
    const afterFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    window.SwarmChat.receive(B);
    window.SwarmChat.receive(B);
    let shownCount = 0;
    let appendedAt = -1;
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline) {
      await afterFrame();
      const h = hidden();
      out.push({ end: end(), hidden: h });
      if (!h) {
        shownCount += 1;
        // Simulate late-settling content (image/font) deterministically on shown frame 2 (inside snapUntil).
        if (shownCount === 2 && appendedAt < 0) {
          const last = [...document.querySelectorAll("[data-slot='blocks'] > div:not(.meta-host)")].pop();
          const img = document.createElement("div");
          img.style.height = "240px";
          last.appendChild(img);
          appendedAt = shownCount;
        }
        if (appendedAt > 0 && shownCount >= appendedAt + 10) break;
      }
    }
    return out;
  }, B);
  const labelRequests = await page.evaluate(() => window.labelRequests);
  assert(labelRequests === 1, `chat switch: expected one shared agent lookup, got ${labelRequests}`);
  const shown = frames.filter((f) => !f.hidden);
  const hiddenFrames = frames.length - shown.length;
  assert(shown.length >= 12, `chat switch: expected >= 12 shown frames, got ${shown.length}`);
  const base = shown[0].end;
  const off = shown.filter((f) => Math.abs(f.end - base) > 2).length;
  assert(hiddenFrames <= 20, `chat switch: transcript hidden for ${hiddenFrames} frames`);
  assert(off === 0, `chat switch: the end of the chat left the bottom in ${off} frames (a visible scroll)`);

  // A cached transcript being refetched (`refreshing`) stays hidden until the fetched one arrives,
  // so the switch never shows the cached text first.
  await page.evaluate(async (A) => {
    window.SwarmChat.receive(A);
    const deadline = performance.now() + 3000;
    while (document.getElementById("root").classList.contains("arriving") && performance.now() < deadline) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, A);
  const fresh = await page.evaluate(async (B) => {
    const hidden = () => document.getElementById("root").classList.contains("arriving");
    const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
    const stale = Object.assign({}, B, { refreshing: true, items: B.items.slice(0, -3) });
    window.SwarmChat.receive(stale);
    await nextFrame();
    await nextFrame();
    const whileStale = hidden();
    window.SwarmChat.receive(Object.assign({}, B, { refreshing: false }));
    const deadline = performance.now() + 2000;
    while (hidden() && performance.now() < deadline) await nextFrame();
    const afterFresh = hidden();
    window.SwarmChat.receive(Object.assign({}, B, { sessionId: "other", refreshing: true }));
    const capDeadline = performance.now() + 1500;
    while (hidden() && performance.now() < capDeadline) await nextFrame();
    return { whileStale, afterFresh, capped: hidden() };
  }, B);
  assert(fresh.whileStale, "chat switch: a refreshing transcript showed before the fetched one");
  assert(!fresh.afterFresh, "chat switch: the fetched transcript stayed hidden");
  assert(!fresh.capped, "chat switch: a refresh that never lands kept the transcript hidden past 500 ms");
  const timing = await page.evaluate(async () => {
    async function open(id, state, error) {
      window.__swarmSent = [];
      const start = performance.now();
      window.SwarmChat.receive({ type: "setSession", sessionId: id, state, items: [], error, refreshing: false });
      while (document.querySelector("#root.arriving") && performance.now() - start < 1500) {
        await new Promise(requestAnimationFrame);
      }
      const arrival = window.__swarmSent.find(m => m.action === "arrived");
      return { elapsed: Math.round(performance.now() - start), session: arrival?.sessionId };
    }
    return [await open("empty", "idle"), await open("offline", "error", "Offline")];
  });
  assert(timing.every((r, i) => r.session === ["empty", "offline"][i] && r.elapsed < 500),
    `chat switch: empty and failed chats should report their own first frame without a loading delay: ${JSON.stringify(timing)}`);
  await page.close();
  console.log(`chat switch test: PASSED (hidden ${hiddenFrames} frames)`);
}

async function runBoardTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
  // Messages between agents are hidden by default, like tool steps; Settings > Display shows them.
  const hidden = await page.evaluate(() => document.querySelectorAll(".bpanel").length);
  assert(hidden === 0, `agent messages are hidden by default: ${hidden} panels`);
  await page.evaluate(() => window.SwarmChat.receive({ type: "display", display: { showAgentMessages: 1 } }));
  await page.waitForTimeout(200);
  const r = await page.evaluate(() => {
    // Board runs only: a message delivered to the agent is its own inbox card.
    const rows = [...document.querySelectorAll(".bpanel:not(.inbox-card) .msg-row:not(.bpanel-event)")];
    return {
      dirs: rows.map((row) => [...row.classList].find((c) => c.startsWith("dir-"))),
      names: [...document.querySelectorAll(".bpanel .board-who")].map((w) => w.textContent.trim()),
      untappable: rows.filter((row) => !row.dataset.openBoardMsg).length,
      eventTaps: document.querySelectorAll(".bpanel-event[data-open-board-msg]").length,
      panelTaps: document.querySelectorAll(".bpanel[data-open-board], .bpanel[role=button]").length,
      old: document.querySelectorAll(".bcard, .board-meta").length,
    };
  });
  const spawns = r.dirs.filter((d) => d === "dir-spawn").length;
  assert(spawns === 1, `a failed add and its retry must show one spawn, not ${spawns}`);
  assert(r.names.some((n) => n.includes("ui-researcher")), "the spawned worker is named in its row");
  // Sent messages are content and stay; received ones are a tool step like any other, so a finished
  // turn shows only what was sent.
  assert(!r.dirs.includes("dir-in") && r.dirs.includes("dir-out"), `only sent posts show once the turn is over: ${r.dirs}`);
  assert(r.untappable === 0 && r.eventTaps === 0 && r.panelTaps === 0,
    `each message row opens on its own, the panel and its event rows do not: ${JSON.stringify(r)}`);
  assert(r.old === 0, "no old board cards remain");
  await assertAgentSpans(page, "board", 2);

  // A row shows the first line and "…" in place of its closing punctuation when more follows; a tap on the row sends that one
  // message, whole, to the native pane, and a member's name opens that member instead.
  const row = page.locator(".bpanel .msg-row[data-open-board-msg]", { has: page.locator(".bpanel-line", { hasText: "…" }) })
    .filter({ has: page.locator(".board-who[role=link]") }).first();
  const line = await row.locator(".bpanel-line").textContent();
  assert(line.endsWith("ChatWebHost.swift…"), `a cut message is its first line, its full stop turned into an ellipsis: ${line}`);
  await page.evaluate(() => { window.__swarmSent = []; });
  await row.locator(".board-who[role=link]").first().click();
  await page.waitForTimeout(50);
  // Only what the tap sent: the page's own `arrived` may land after the reset on a slow machine.
  const tapSent = () => page.evaluate(() => window.__swarmSent.filter((m) => m.action !== "arrived"));
  let sent = (await tapSent()).map((m) => m.action);
  assert(sent.join() === "openMember", `Tapping a name opens that member only: ${sent}`);
  await page.evaluate(() => { window.__swarmSent = []; });
  await row.locator(".bpanel-line").click();
  await page.waitForTimeout(50);
  sent = await tapSent();
  const msg = sent.length === 1 && sent[0].action === "openBoardMessage" ? sent[0].message : null;
  assert(msg && typeof msg.text === "string" && msg.text.length > line.length - 1 && Array.isArray(msg.who) && msg.who.length > 0 &&
    ["in", "out", "spawn"].includes(msg.dir) && typeof msg.seq === "number" && typeof msg.ts === "number",
    `Tapping a row opens that one message in full: ${JSON.stringify(sent).slice(0, 300)}`);
  assert(await page.locator(".bpanel.open, .bpanel .open").count() === 0, "a tap never expands the transcript");

  // On a touch screen the agent's text is selectable like any text; a selection in it tells Swift
  // the turn's actions for the system edit menu (Copy Message, View Markdown, its steps), and a pick
  // comes back as menuPick "selection". No line under the answer.
  const lp = await page.evaluate(async () => {
    window.__swarmSent = [];
    const bodies = [...document.querySelectorAll(".agent-body")];
    const el = bodies[bodies.length - 1];
    const selectable = getComputedStyle(el).webkitUserSelect !== "none";
    const ps = el.querySelectorAll("p");
    const p = ps[ps.length - 1] || el;
    window.dispatchEvent(new Event("wheel"));
    p.scrollIntoView({ block: "center" });
    await new Promise((res) => setTimeout(res, 100));
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const deadline = Date.now() + 1500;
    while (!window.__swarmSent.some((m) => m.action === "selectionState") && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 30));
    }
    const state = [...window.__swarmSent].reverse().find((m) => m.action === "selectionState") || {};
    const labels = (state.actions || []).map((a) => a.title);
    window.SwarmChat.receive({ type: "command", name: "menuPick", payload: { menu: "selection", id: "view-md" } });
    const line = document.querySelector(".meta-host .turn-meta");
    sel.removeAllRanges();
    return { selectable, canReply: state.canReply, labels, sent: window.__swarmSent.map((m) => m.action), md: (window.__swarmSent.find((m) => m.action === "showMarkdown") || {}).text || "",
      menuHidden: document.getElementById("msg-context-menu").hidden,
      lineShown: Boolean(line && getComputedStyle(line).display !== "none") };
  });
  assert(lp.selectable && lp.canReply && lp.labels.includes("View Markdown") && lp.labels.includes("Copy Message") && lp.labels.some((l) => /step/.test(l)) &&
    lp.sent.includes("showMarkdown") && lp.md.includes("WebKit") && lp.menuHidden,
    `selecting the agent's text puts the turn's actions in the edit menu and View Markdown sends the Markdown: ${JSON.stringify(lp).slice(0, 400)}`);
  assert(!lp.lineShown, "on a touch screen the line under the answer shows nothing");

  // Only what the user typed is a blue bubble. Every agent's message, its coordinator's too, is the
  // same received row and follows Show Agent Messages (2026-11-30: an agent's post was drawn as his
  // message, then a coordinator's ignored the setting). The text is the post from that report.
  const fromLead = await page.evaluate(async () => {
    const show = (on) => window.SwarmChat.receive({ type: "display", display: { showAgentMessages: on ? 1 : 0 } });
    const count = () => ({
      bubbles: [...document.querySelectorAll(".block-user")].map((e) => e.textContent.trim()),
      rows: document.querySelectorAll(".bpanel.inbox-card").length,
    });
    show(false);
    window.SwarmChat.receive({
      type: "setSession", sessionId: "worker-lead", title: "On Policy 自检", state: "idle", working: false, isWorker: true,
      members: [{ name: "coordinator", conversation: "conv-lead", state: "idle" }],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: 1796024000, text: "2ep 如何" },
        { id: "s4784", ord: 2, kind: "inbox", ts: 1796024844, sender: "coordinator", seq: 1414,
          title: "急查：433601 (2ep) / 433602 (1ep) 哪个刚完赛及终盘分数",
          text: "@selfcheck-exp-design the user 刚看到有个评测任务完成了，问是不是 `2ep`（`433601`）。\n\n回帖 @acme。" },
        { id: "s4785", ord: 3, kind: "inbox", ts: 1796024845, sender: "", text: "an input in a board format this build does not know" },
      ],
    });
    await new Promise((r) => setTimeout(r, 150));
    const hidden = count();
    show(true);
    await new Promise((r) => setTimeout(r, 150));
    const shown = count();
    return { hidden, shown };
  });
  assert(fromLead.hidden.bubbles.length === 1 && fromLead.hidden.bubbles[0].includes("2ep 如何") && fromLead.hidden.rows === 0 &&
    fromLead.shown.bubbles.length === 1 && fromLead.shown.rows === 2,
    `Only the user's own message is a bubble; every agent's message is a received row that follows Show Agent Messages: ${JSON.stringify(fromLead)}`);

  // A coordinator or a plain chat has a real user: a subagent reporting back (agy signs it
  // "<role> (<type>)"; the runner keeps the role, the member's name) is a received row, never the user's bubble, even from an older
  // swarmd.
  const report = await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "coord-report", title: "Coordinator", state: "idle", working: false, isWorker: false,
      members: [{ name: "Infra DeepSeek Fixer", conversation: "conv-self", state: "idle" }],
      items: [
        { id: "u1", ord: 1, kind: "user", ts: 1795916000, text: "Fix it and reply to him." },
        { id: "i1", ord: 2, kind: "inbox", ts: 1795916858, sender: "Infra DeepSeek Fixer", text: "Fixed and verified.\n\nDetails follow." },
        { id: "i2", ord: 3, kind: "inbox", ts: 1795916900, sender: "Infra DeepSeek Fixer (self)", text: "Second report." },
      ],
    });
    return { bubbles: document.querySelectorAll(".block-user").length - 1, rows: document.querySelectorAll(".bpanel.inbox-card").length };
  });
  assert(report.bubbles === 0 && report.rows === 2, `A subagent's report in a coordinator chat is a received row: ${JSON.stringify(report)}`);

  // Spawns in a row share one panel with a hairline between them; a long run keeps the newest
  // five rows under an "N earlier" row; worker names still open the worker; no timestamps show.
  await page.evaluate(() => {
    const mkSpawn = (id, ord, ts, member) => ({
      id, ord, kind: "tool", ts,
      tool: { name: "swarm", verb: "Spawned", icon: "robot_2", member, status: "done", summary: `worker @${member}` },
    });
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "board-multi",
      title: "Multi spawn",
      state: "idle",
      working: false,
      members: [
        { name: "gws-builder", conversation: "conv-builder", state: "working" },
        { name: "gws-plugin-ops", conversation: "conv-ops", state: "working" },
        { name: "w3", conversation: "conv-w3", state: "working" },
        { name: "w4", conversation: "conv-w4", state: "working" },
        { name: "w5", conversation: "conv-w5", state: "working" },
        { name: "w6", conversation: "conv-w6", state: "working" },
      ],
      items: [
        mkSpawn("m1", 1, 1795425590, "gws-builder"),
        mkSpawn("m2", 2, 1795425600, "gws-plugin-ops"),
        { id: "m3", ord: 3, kind: "agent", ts: 1795425605, text: "Started both workers." },
        mkSpawn("m4", 4, 1795425610, "gws-builder"),
        mkSpawn("m5", 5, 1795425615, "gws-plugin-ops"),
        mkSpawn("m6", 6, 1795425620, "w3"),
        mkSpawn("m7", 7, 1795425625, "w4"),
        mkSpawn("m8", 8, 1795425630, "w5"),
        mkSpawn("m9", 9, 1795425635, "w6"),
      ],
    });
  });
  await page.waitForTimeout(200);
  const panels = await page.evaluate(() => [...document.querySelectorAll(".bpanel")].map((el) => ({
    rows: el.querySelectorAll(".msg-row[data-open-board-msg]").length,
    more: (el.querySelector(".bpanel-more") || {}).textContent || "",
    text: el.textContent,
  })));
  assert(panels.length === 2 && panels[0].rows === 2 && panels[1].rows === 5 && panels[1].more === "1 earlier",
    `spawns group into panels of at most five rows: ${JSON.stringify(panels.map((p) => [p.rows, p.more]))}`);
  assert(panels.every((p) => !/\b\d{2}:\d{2}\b/.test(p.text)), "board panels show no timestamps");
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".bpanel").first().locator(".board-who", { hasText: "gws-plugin-ops" }).click();
  await page.waitForTimeout(50);
  const openedOps = (await tapSent()).map((m) => m.action + ":" + (m.sessionId || ""));
  assert(openedOps.join() === "openMember:conv-ops", `Tapping a worker name opens it: ${JSON.stringify(openedOps)}`);
  console.log(`board test: PASSED (${r.dirs.length} rows)`);
  await page.close();
}

// A whole turn as swarmd sends it (replayed from a probe run in the iPhone simulator): a prompt
// sent from a three-line composer, thinking, tool steps with text between them, the window of 80
// items moving on, and the turn ending, which folds its steps. WebKit has no scroll anchoring, so
// the page runs with `overflow-anchor: none` (Chromium would otherwise hide every jump). What is on
// screen must never move back (down) by more than a few pixels in a frame, in total, at the bottom
// or while reading further up.
async function runTurnTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 393, height: 852 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.evaluate(() => { document.documentElement.style.setProperty("--safe-top", "116px"); document.documentElement.style.setProperty("--safe-bottom", "34px"); });
  await sendDock(page);
  await page.waitForTimeout(300);
  const run = (reading) => page.evaluate(async (reading) => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "turn" }, m));
    const long = "A paragraph of agent text that wraps across several lines on an iPhone so the transcript has real height to it. ";
    const items = [];
    let ord = 1000;
    for (let i = 0; i < 80; i += 1) items.push({ id: `h${i}`, ord: ord++, kind: i % 2 ? "agent" : "user", text: i % 2 ? long + long : `Question ${i}` });
    window.SwarmChat.receive({ type: "setSession", sessionId: "turn", title: "Turn", state: "idle", working: false, items: items.slice(), look: { shape: "cercle", color: "#5E6AD2", state: "waiting", pose: "" } });
    await wait(400);
    window.scrollTo(0, document.documentElement.scrollHeight);
    await wait(300);
    // The native scroll view, a frame behind on the page's height, sends back a stale position
    // (measured on opening a chat: 0). It is not the reader: the page goes straight back.
    window.scrollTo(0, 0);
    await wait(60);
    const bounced = document.documentElement.scrollHeight - window.innerHeight - window.scrollY;
    if (reading) {
      window.dispatchEvent(new Event("touchstart"));
      window.scrollTo(0, window.scrollY - 1500);
      await wait(30);
      window.dispatchEvent(new Event("touchend"));
      await wait(300);
    }

    // Every frame: how far each block that was on screen last frame moved on screen (+ is down).
    const steps = [];
    let prev = new Map();
    let on = true;
    let phase = "";
    const tick = () => {
      const now = new Map();
      for (const el of document.querySelectorAll("[data-slot='blocks'] > [data-block-id]")) {
        if (el.classList.contains("leaving") || el.classList.contains("kept")) continue;
        // The agent's card trails the conversation: it goes down with what comes in above it.
        if (el.dataset.blockId === "live") continue;
        const r = el.getBoundingClientRect();
        // A block still at no height (it grows in from nothing) is not on screen yet.
        if (r.height >= 1 && r.bottom > 116 && r.top < window.innerHeight - 120) now.set(el, r.top);
      }
      let worst = 0;
      for (const [el, top] of now) if (prev.has(el)) worst = Math.max(worst, top - prev.get(el));
      // The conversation never gets shorter under the reader: the page's end may only ever come up
      // to the viewport's, never above it (that is WebKit pulling the view back). The spacer itself
      // may shrink freely below the screen (cut away when the reader scrolls up, eased away once
      // the turn is idle): `over` is how far the end rose past the bottom of the screen.
      const h = document.documentElement.scrollHeight;
      if (lastH && h < lastH - 0.5) {
        shrank.push({ phase, by: Math.round(lastH - h), over: Math.round(window.scrollY + window.innerHeight - h) });
      }
      lastH = h;
      steps.push({ phase, back: worst });
      prev = now;
      if (on) requestAnimationFrame(frame);
    };
    // Measured once the frame's callbacks have all run (the page's scroll follower among them), so
    // what is measured is what gets painted, not a state between two callbacks of the same frame.
    const frame = () => setTimeout(tick, 0);
    requestAnimationFrame(frame);

    const dropFirst = () => [items.shift().id];
    const handoff = [];
    const shrank = [];
    let lastH = 0;
    const tool = (id, status, summary) => ({ id, ord: ord++, kind: "tool", tool: { name: "run_command", verb: "Ran", icon: "terminal", summary, status } });

    phase = "send";
    if (!reading) {
      // The native composer grows to three lines (`dock`), then sends and shrinks back.
      const dock = (height) => window.SwarmChat.receive({ type: "dock", height, keyboard: 0, panel: [16, innerWidth - 32, height - 8] });
      dock(168);
      await wait(400);
      window.SwarmChat.receive({ type: "composerSent" });
      dock(120);
      await wait(20);
    }
    send({ working: true, state: "working", upsert: [{ id: "local1", ord: 3e9, kind: "user", live: true, local: "sending", text: "first line of a prompt\nsecond line\nthird line" }] });
    await wait(500);
    const u = { id: "u1", ord: ord++, kind: "user", text: "first line of a prompt\nsecond line\nthird line" };
    items.push(u);
    send({ upsert: [u], remove: ["local1", ...dropFirst()] });
    await wait(700);

    phase = "tools";
    send({ upsert: [{ id: "live-t", ord: 1.9e9, kind: "thought", live: true, text: "**Planning** the steps" }] });
    await wait(400);
    for (let k = 0; k < 4; k += 1) {
      const t = tool(`t${k}`, "running", `sleep 1; echo step${k}`);
      items.push(t);
      send({ upsert: [t], remove: ["live-t", `live-a${k - 1}`, ...dropFirst()] });
      await wait(450);
      send({ upsert: [Object.assign({}, t, { tool: Object.assign({}, t.tool, { status: "done" }) })] });
      await wait(450);
      for (let n = 20; n <= 60; n += 20) {
        send({ upsert: [{ id: `live-a${k}`, ord: 1.9e9, kind: "agent", live: true, text: `It printed step${k}. `.repeat(n / 20) }] });
        if (n === 20) {
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          // The work area gives way to the text in place: it fades out laid over the text, which
          // appears where it was without growing in from nothing.
          const area = document.querySelector("[data-slot='blocks'] > [data-block-id='live']");
          const text = document.querySelector(`[data-slot='blocks'] > [data-block-id='live-a${k}']`);
          const grows = text ? text.getAnimations().some((a) => a.effect && a.effect.getKeyframes().some((f) => "height" in f)) : true;
          // With the avatar resting at the end, the card stays under the text instead.
          const rests = Boolean(area && area.querySelector(".live-area.rest") && area.offsetTop > text.offsetTop);
          handoff.push({ overlaid: rests || Boolean(area && area.style.position === "absolute" && Math.abs(area.offsetTop - text.offsetTop) < 1), grows });
        }
        await wait(125);
      }
      const a = { id: `a${k}`, ord: ord++, kind: "agent", text: `It printed step${k}. `.repeat(3) };
      items.push(a);
      send({ upsert: [a], remove: [`live-a${k}`, ...dropFirst()] });
      await wait(450);
    }
    phase = "end";
    const fin = { id: "final", ord: ord++, kind: "agent", text: long + long + long };
    items.push(fin);
    send({ working: false, state: "idle", upsert: [fin], remove: [...dropFirst()] });
    await wait(400);
    // The turn is over and still: the spacer it left gives the room back, smoothly.
    phase = "recover";
    await wait(1400);
    on = false;
    const out = {};
    for (const s of steps) {
      const o = out[s.phase] || (out[s.phase] = { worst: 0, total: 0 });
      o.worst = Math.max(o.worst, s.back);
      if (s.back > 0.5) o.total += s.back;
    }
    out.gap = document.documentElement.scrollHeight - window.innerHeight - window.scrollY;
    out.bounced = bounced;
    out.handoff = handoff;
    out.shrank = shrank;
    // A finished turn's work area leaves its room as a spacer under the answer: the end of the
    // content, not of the spacer, is what must be in view.
    const floor = document.querySelector("#root > div[aria-hidden='true']:last-child");
    out.floor = floor ? floor.offsetHeight : 0;
    out.gap -= out.floor;
    return out;
  }, reading);

  const bottom = await run(false);
  const reading = await run(true);
  const fmt = (r) => ["send", "tools", "end", "recover"].map((p) => `${p} ${r[p].worst.toFixed(0)}/${r[p].total.toFixed(0)}px`).join(", ");
  console.log(`turn test: at the bottom (worst frame/total back) ${fmt(bottom)}; reading ${fmt(reading)}`);
  const pulled = (r) => r.shrank.filter((s) => s.over > 1);
  assert(!pulled(bottom).length && !pulled(reading).length,
    `the conversation's end must never come up past the screen: ${JSON.stringify({ bottom: pulled(bottom).slice(0, 5), reading: pulled(reading).slice(0, 5) })}`);
  for (const h of bottom.handoff.concat(reading.handoff)) {
    assert(h.overlaid && !h.grows, `the work area giving way to text must fade out over it in place: ${JSON.stringify(h)}`);
  }
  for (const p of ["send", "tools", "end"]) {
    assert(bottom[p].worst <= 3, `at the bottom, ${p}: what was on screen moved back ${bottom[p].worst.toFixed(1)}px in one frame`);
    assert(reading[p].worst <= 1, `reading further up, ${p}: what was on screen moved ${reading[p].worst.toFixed(1)}px in one frame`);
    assert(reading[p].total <= 2, `reading further up, ${p}: what was on screen moved back ${reading[p].total.toFixed(1)}px`);
  }
  // A step that ends up shorter than what it replaced (a thought line giving way to a tool) may let
  // the bottom ease down by that much, a few pixels a frame; never more than that per step.
  assert(bottom.tools.total <= 4 * 24, `at the bottom, new tool steps moved what was on screen back ${bottom.tools.total.toFixed(0)}px in all`);
  assert(bottom.end.total <= 10, `at the bottom, the turn folding moved what was on screen back ${bottom.end.total.toFixed(0)}px in all`);
  // The spacer the turn left eases away: a few points a frame, and nothing of it is left behind.
  for (const [name, r] of [["at the bottom", bottom], ["reading further up", reading]]) {
    assert(r.recover.worst <= 20, `${name}, the spacer eased away in one jump of ${r.recover.worst.toFixed(0)}px`);
    assert(r.floor === 0, `${name}, ${r.floor}px of spacer left under the finished turn`);
  }
  assert(bottom.gap <= 1, `at the bottom after the turn the answer's end is in view (gap ${bottom.gap})`);
  assert(Math.abs(bottom.bounced) <= 1, `a stale scroll position from the native side must not leave the bottom (gap ${bottom.bounced})`);
  assert(errors.length === 0, errors.join("\n"));
  await page.close();
}

// TeX math: inline $...$ and displayed $$...$$ render with the bundled KaTeX (no network), a
// displayed formula too wide for an iPhone scrolls inside its own box, a formula in a wide table's
// last column does not widen the page (KaTeX's hidden MathML copy is absolutely positioned and once
// escaped the table's scroll box, which let the whole page be dragged sideways), and while a formula
// streams in its TeX never shows as text.
const MATH_TEXT = "真正决定破损率的是两个主开关：\n\n1. **主开关 1：总更新步长积分 $\\sum \\eta_t$**（权重偏离底座的总距离）\n   - 凡是 $\\sum \\eta_t \\le 9.6\\text{e-}3$ 的实验，破损率稳定在 `4.3%–6.4%`；\n   - *Clean 为 ~22.5k 零脏尾宽池、$\\sum \\eta_t \\approx 6.25\\text{e-}3$ 退火到底。*\n\n余弦退火的学习率：\n\n$$\n\\eta_t = \\eta_{\\min} + \\frac{1}{2}(\\eta_{\\max} - \\eta_{\\min})\\left(1 + \\cos\\frac{t\\pi}{T}\\right)\n$$\n\n累计步长 $$\\sum_{t=1}^{T} \\eta_t = T\\eta_{\\min} + \\frac{T}{2}(\\eta_{\\max}-\\eta_{\\min}) + \\sum_{t=1}^{T}\\frac{\\eta_{\\max}-\\eta_{\\min}}{2}\\cos\\frac{t\\pi}{T} \\approx \\frac{T}{2}(\\eta_{\\max}+\\eta_{\\min})$$\n\n| 实验 | 起点与峰值 lr | 轮数（等效遍数） | 1ep 末 Loss | 终点 Loss | 单条看几遍 | 总步数 | **累积学习率积分 $\\sum \\eta_t$** |\n|---|---|---|---|---|---|---|---|\n| 2.1 | 1e-5 | 3 | 0.82 | 0.61 | 3 | 1200 | $9.6\\text{e-}3$ |\n\n价格 $5 和 $6 不是公式。";

// Mac trackpad and wheel while an answer streams in at the bottom. Mac Catalyst's WKWebView moves its
// native scroll view first; the page gets the wheel event and then the scroll event frames later, and
// the momentum after the fingers lift comes without wheel events. Build 50 kept following the bottom
// through all of it and put the old position back: scrolling up barely moved and shook. Emulated here
// in that order: move, then the wheel event, then (from Chromium) the scroll event.
async function runWheelTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1024, height: 768 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const frame = () => new Promise((res) => requestAnimationFrame(() => res()));
    const PARA = "Lighthouses guided ships past reefs and headlands for centuries, first with open fires and later with lamps and lenses. ";
    const TEXT = Array.from({ length: 40 }, (_, i) => `${i + 1}. ${PARA.repeat(2)}`).join("\n\n");
    send({ state: "working", upsert: [{ id: "u899", ord: 899, kind: "user", text: "Tell me about lighthouses." }] });
    let n = 0;
    let streaming = true;
    (async () => {
      while (streaming && n < TEXT.length) {
        n = Math.min(TEXT.length, n + 12);
        send({ upsert: [{ id: "live900", ord: 900, kind: "agent", live: true, text: TEXT.slice(0, n) }] });
        await wait(60);
      }
    })();
    await wait(1500);
    const max = () => document.documentElement.scrollHeight - window.innerHeight;
    const atBottomBefore = max() - window.scrollY;
    // Where the reader is, measured on the content: the scroll position less the top of the user's
    // message. Content added above it (the Earlier messages button showing once the demo's request
    // for older items times out after 8 s) moves the scroll position with it, so what is on screen
    // stays put; that is not the reader's scroll, nor a pull.
    const at = () => -document.querySelector('[data-block-id="u899"]').getBoundingClientRect().top;
    const start = at();
    // Trackpad: 12 small steps up, each a native move followed by its wheel event.
    let expect = start;
    let pulledDown = 0;
    let last = at();
    const watch = () => { if (at() > last + 1) pulledDown = Math.max(pulledDown, at() - last); last = at(); };
    for (let i = 0; i < 12; i += 1) {
      window.scrollTo(0, window.scrollY - 6);
      expect -= 6;
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: -6 }));
      last = at();
      await frame();
      watch();
    }
    // Momentum: native moves only.
    for (let i = 0; i < 10; i += 1) {
      window.scrollTo(0, window.scrollY - 4);
      expect -= 4;
      last = at();
      await frame();
      watch();
    }
    for (let i = 0; i < 60; i += 1) { await frame(); watch(); }
    const afterUp = at();
    // Back down to the end with the wheel: the bottom is followed again.
    for (let i = 0; i < 40 && max() - window.scrollY > 2; i += 1) {
      window.scrollTo(0, Math.min(max(), window.scrollY + 40));
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
      await frame();
    }
    await wait(600);
    streaming = false;
    await wait(1000);
    const gapAfter = max() - window.scrollY;
    return { atBottomBefore, start, expect, afterUp, pulledDown, gapAfter };
  });
  console.log(`wheel mac: moved up ${(r.start - r.afterUp).toFixed(0)}px of ${(r.start - r.expect).toFixed(0)}, pulled down ${r.pulledDown.toFixed(0)}px, bottom gap after ${r.gapAfter.toFixed(0)}px`);
  assert(r.atBottomBefore <= 30, `wheel: not following the bottom before scrolling (gap ${r.atBottomBefore})`);
  assert(Math.abs(r.afterUp - r.expect) <= 2, `wheel: scrolled to ${r.afterUp}, expected ${r.expect}`);
  assert(r.pulledDown <= 1, `wheel: pulled back down ${r.pulledDown}px while the reader scrolled up`);
  assert(r.gapAfter <= 2, `wheel: back at the end the bottom must be followed again (gap ${r.gapAfter})`);
  assert(errors.length === 0, `Wheel test errors:\n${errors.join("\n")}`);
  await page.close();
}

// A long reply that arrives at once, then keeps streaming in big chunks (agy on a long Markdown
// answer, or a reconnect mid-answer). Build 50 wrapped every new character in its own fading span:
// over 6,000 opacity animations ran at once on the Mac and the web view stalled with the text drawn
// as grey boxes. Now a frame's run is one span, a big jump shows without fading, and spans unwrap
// as they finish.
async function runBulkStreamTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1024, height: 768 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const row = (i) => `| ${i} | 实验 ${i} 的 RSI-Exam 分数 0.${2000 + i} | 比 base 高 0.0${i % 9} |`;
    const para = (i) => `${i}. **段落 ${i}**：永竞 midtrain 起点 3ep 填分 0.2185，低于 Base 0.2307，补填 Inference 之后再看。`;
    const parts = [];
    for (let i = 0; i < 60; i += 1) parts.push(i % 3 ? para(i) : `| a | b | c |\n|---|---|---|\n${row(i)}\n${row(i + 1)}`);
    const TEXT = parts.join("\n\n");
    let maxSpans = 0;
    let maxAnims = 0;
    let sampling = true;
    const tick = () => {
      maxSpans = Math.max(maxSpans, document.querySelectorAll(".text-in").length);
      maxAnims = Math.max(maxAnims, document.getAnimations().filter((a) => a.playState === "running").length);
      if (sampling) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    send({ state: "working", upsert: [{ id: "u899", ord: 899, kind: "user", text: "汇总一下" }] });
    let n = Math.floor(TEXT.length / 2);
    send({ upsert: [{ id: "live900", ord: 900, kind: "agent", live: true, text: TEXT.slice(0, n) }] });
    while (n < TEXT.length) {
      await wait(125);
      n = Math.min(TEXT.length, n + 60);
      send({ upsert: [{ id: "live900", ord: 900, kind: "agent", live: true, text: TEXT.slice(0, n) }] });
    }
    await wait(1500);
    const leftover = document.querySelectorAll(".text-in").length;
    sampling = false;
    return { chars: TEXT.length, maxSpans, maxAnims, leftover };
  });
  console.log(`bulk stream: ${r.chars} chars, max fading spans ${r.maxSpans}, max running animations ${r.maxAnims}, left after 1.5s ${r.leftover}`);
  assert(r.maxSpans <= 150, `bulk stream: ${r.maxSpans} fading spans at once`);
  assert(r.maxAnims <= 150, `bulk stream: ${r.maxAnims} animations running at once`);
  assert(r.leftover === 0, `bulk stream: ${r.leftover} spans left after the text caught up`);
  assert(errors.length === 0, `Bulk stream errors:\n${errors.join("\n")}`);
  await page.close();
}

async function runMathTest(browser, baseUrl, outDir) {
  const errors = [];
  const requests = [];
  for (const scheme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: scheme, deviceScaleFactor: 2 });
    page.on("pageerror", (e) => errors.push(`math-${scheme}: pageerror ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error") errors.push(`math-${scheme}: console.error ${m.text()}`); });
    page.on("request", (r) => { if (!r.url().startsWith(baseUrl)) requests.push(r.url()); });
    await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
    await page.waitForTimeout(300);
    await page.evaluate((text) => {
      window.SwarmChat.receive({ type: "patch", sessionId: "demo-chat-1", upsert: [{ id: "s-math", ord: 990, kind: "agent", text }] });
    }, MATH_TEXT);
    await page.waitForTimeout(300);
    await page.evaluate(() => document.fonts.ready);
    const r = await page.evaluate(() => {
      const body = document.querySelector('[data-block-id="s-math"] .agent-body');
      const boxes = [...body.querySelectorAll(".md-math")];
      const copy = window.SwarmMarkdown.mathToTex(body.cloneNode(true)).textContent;
      return {
        inline: body.querySelectorAll(".katex:not(.katex-display .katex)").length,
        display: boxes.length,
        errors: body.querySelectorAll(".katex-error").length,
        raw: /\$\\|\\sum|\\eta/.test([...body.querySelectorAll("p, li")].map((n) => {
          const c = n.cloneNode(true); c.querySelectorAll(".katex").forEach((k) => k.remove()); return c.textContent;
        }).join(" ")),
        dollars: body.textContent.includes("$5 和 $6"),
        scrolls: boxes.map((b) => b.scrollWidth - b.clientWidth),
        right: Math.max(...boxes.map((b) => b.getBoundingClientRect().right)),
        pageWidth: document.documentElement.clientWidth,
        bodyOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        font: document.fonts.check("16px KaTeX_Main") && [...document.fonts].some((f) => f.family.includes("KaTeX_Main") && f.status === "loaded"),
        copy,
      };
    });
    await page.evaluate(() => document.querySelector('[data-block-id="s-math"]').scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    const file = path.join(outDir, `math-iphone-${scheme}.png`);
    await page.screenshot({ path: file });
    console.log("wrote", file);
    assert(r.inline >= 3 && r.display >= 2, `formulas render (${r.inline} inline, ${r.display} displayed)`);
    assert(r.errors === 0, `no KaTeX errors (${r.errors})`);
    assert(!r.raw, "no TeX left as text");
    assert(r.dollars, "prices stay text");
    assert(Math.max(...r.scrolls) > 20, `a long displayed formula scrolls sideways (${r.scrolls})`);
    assert(r.right <= r.pageWidth + 1 && r.bodyOverflow <= 1, `formulas stay inside the page (${r.right}, ${r.bodyOverflow})`);
    assert(r.font, "KaTeX fonts load from the bundle");
    assert(r.copy.includes("$\\sum \\eta_t$") && r.copy.includes("$$\\eta_t = "), `copied text keeps the TeX (${r.copy.slice(0, 120)})`);
    await page.close();
  }
  assert(requests.length === 0, `no network outside the bundle: ${requests.join(", ")}`);

  // Streaming: the text on screen never holds TeX source, and ends equal to a plain render.
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  page.on("pageerror", (e) => errors.push(`math-stream: pageerror ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  const s = await page.evaluate(async (TEXT) => {
    const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let leaks = [];
    let sampling = true;
    const tick = () => {
      const el = document.querySelector('[data-block-id="live950"] .agent-body');
      if (el) {
        const c = el.cloneNode(true);
        c.querySelectorAll(".katex, code").forEach((k) => k.remove());
        if (/\\[a-z]+|\$\$/.test(c.textContent)) leaks.push(c.textContent.slice(-60));
      }
      if (sampling) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    send({ state: "working" });
    let n = 0;
    while (n < TEXT.length) {
      n = Math.min(TEXT.length, n + 5 + Math.floor(Math.random() * 9));
      send({ upsert: [{ id: "live950", ord: 950, kind: "agent", live: true, text: TEXT.slice(0, n) }] });
      await wait(60);
    }
    send({ state: "idle", remove: ["live950"], upsert: [{ id: "s950", ord: 950, kind: "agent", text: TEXT }] });
    await wait(1500);
    sampling = false;
    const el = document.querySelector('[data-block-id="s950"] .agent-body');
    const tmp = document.createElement("div");
    tmp.innerHTML = window.SwarmMarkdown.render(TEXT);
    const norm = (x) => x.replace(/\s+/g, " ").trim();
    return { leaks: leaks.slice(0, 3), count: leaks.length, same: el && norm(el.textContent) === norm(tmp.textContent) };
  }, MATH_TEXT);
  await page.close();
  assert(s.count === 0, `TeX showed as text while streaming (${s.count} frames): ${JSON.stringify(s.leaks)}`);
  assert(s.same, "streamed math ends equal to a plain render");
  assert(errors.length === 0, `Math test errors:\n${errors.join("\n")}`);
  console.log("math test: PASSED");
}

async function runPendingTrayTest(browser, baseUrl, outDir) {
  const errors = [];

  // 1. Visual showcase shots (Mac + iPhone, Light + Dark) with sending (quoted, inline in the transcript), queued (with thumbnail), failed, and scroll-to-bottom button clear of tray
  const shotCases = [
    { name: "pending-tray-mac", platform: "mac", width: 980, height: 820 },
    { name: "pending-tray-iphone", platform: "ios", width: 393, height: 852 },
  ];
  for (const c of shotCases) {
    for (const scheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width: c.width, height: c.height },
        colorScheme: scheme,
        deviceScaleFactor: 2,
      });
      page.on("pageerror", (e) => errors.push(`${c.name}-${scheme}: pageerror ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`${c.name}-${scheme}: console.error ${m.text()}`);
      });

      await page.goto(`${baseUrl}/index.html?demo=chat&platform=${c.platform}`, { waitUntil: "networkidle" });
      // The native composer spans the text column.
      await page.evaluate(() => {
        const root = document.getElementById("root");
        const cs = getComputedStyle(root);
        const r = root.getBoundingClientRect();
        const x = r.left + parseFloat(cs.paddingLeft);
        window.SwarmChat.receive({ type: "dock", height: 120, keyboard: 0,
          panel: [x, r.right - parseFloat(cs.paddingRight) - x, 112] });
      });
      await page.waitForTimeout(200);
      await page.evaluate(() => {
        window.SwarmChat.receive({
          type: "patch",
          sessionId: "demo-chat-1",
          working: true,
          state: "working",
          remove: ["s9"],
          upsert: [
            {
              id: "p-sending",
              ord: 3000000001,
              kind: "user",
              live: true,
              local: "sending",
              text: "> Private Liquid Glass switch with @supports fallback\n\n开始检查待发区在浅深色下的对齐细节",
            },
            {
              id: "p-queued",
              ord: 3000000002,
              kind: "user",
              queued: true,
              text: "Also check how a queued message with an attached mockup looks above the composer.",
              media: [{
                id: "pm-1",
                name: "mockup.svg",
                mime: "image/svg+xml",
                url: "demo/sample.svg",
                thumbUrl: "demo/sample.svg",
              }],
            },
            {
              id: "p-failed",
              ord: 3000000003,
              kind: "user",
              live: true,
              local: "failed",
              text: "Ship build 54 to TestFlight once Playwright passes.",
            },
          ],
        });
      });
      await page.waitForTimeout(220);

      // Scroll up: the tray stays put above the composer
      await page.evaluate(() => {
        window.dispatchEvent(new Event("touchstart"));
        window.scrollTo(0, 0);
      });
      await page.waitForTimeout(30);
      await page.evaluate(() => window.dispatchEvent(new Event("touchend")));
      await page.waitForTimeout(160);

      const layout = await page.evaluate(() => {
        const tray = document.getElementById("pending-tray");
        const cards = [...tray.querySelectorAll(".pending-card")];
        const dock = document.getElementById("composer-dock");
        const { covers, panel } = window.SwarmChat.getState().dock;
        const userBubble = document.querySelector("#root .block-user .user-text");
        const trayRect = tray.getBoundingClientRect();
        // The native composer's frame, from the app's `dock`.
        const boxRect = { top: window.innerHeight - covers, left: panel[0], right: panel[0] + panel[1] };
        const cardRects = cards.map((el) => el.getBoundingClientRect());
        const clippedCards = cards.filter((el) => el.scrollHeight > el.clientHeight + 2).length;
        const retryEl = tray.querySelector("[data-retry]");
        const discardEl = tray.querySelector("[data-discard]");
        const failedCardRect = retryEl ? retryEl.closest(".pending-card").getBoundingClientRect() : null;
        const retryRect = retryEl ? retryEl.getBoundingClientRect() : null;
        const discardRect = discardEl ? discardEl.getBoundingClientRect() : null;
        const cardStyle = getComputedStyle(cards[0]);
        const surfaceStyle = getComputedStyle(cards[0].querySelector(".pending-surface"));
        const userStyle = userBubble ? getComputedStyle(userBubble) : null;
        const root = document.getElementById("root");
        const rootStyle = getComputedStyle(root);
        const userCol = root.getBoundingClientRect().width
          - parseFloat(rootStyle.paddingLeft) - parseFloat(rootStyle.paddingRight);
        const expectedMaxWidth = userCol - Math.max(44, userCol * 0.22);
        const pendingList = tray.querySelector(".pending-list");
        const pendingListStyle = getComputedStyle(pendingList);
        const actualMaxCardWidth = parseFloat(pendingListStyle.maxWidth)
          - parseFloat(pendingListStyle.paddingLeft) - parseFloat(pendingListStyle.paddingRight);
        return {
          cardCount: cards.length,
          clippedCards,
          retryVisible: Boolean(retryRect && failedCardRect && retryRect.height >= 26 && retryRect.bottom <= failedCardRect.bottom + 1),
          discardVisible: Boolean(discardRect && failedCardRect && discardRect.height >= 26 && discardRect.bottom <= failedCardRect.bottom + 1),
          transcriptPending: document.querySelectorAll("#root .block-user").length,
          sendingInline: (() => {
            const users = [...document.querySelectorAll("#root .block-user")];
            const last = users[users.length - 1];
            return Boolean(last && /开始检查待发区/.test(last.textContent) && !/开始检查待发区/.test(tray.textContent));
          })(),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          trayTop: trayRect.top,
          trayBottom: trayRect.bottom,
          boxTop: boxRect.top,
          boxRight: boxRect.right,
          maxCardRight: Math.max(...cardRects.map((r) => r.right)),
          maxCardWidth: Math.max(...cardRects.map((r) => r.width)),
          expectedMaxWidth,
          actualMaxCardWidth,
          cardOverflow: cardStyle.overflow,
          cardRadius: cardStyle.borderRadius,
          userRadius: userStyle ? userStyle.borderRadius : null,
          surfacePadding: surfaceStyle.padding,
          userPadding: userStyle ? userStyle.padding : null,
          dockHeight: dock.getBoundingClientRect().height,
          dockVar: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dock-height")),
          rootPad: parseFloat(getComputedStyle(document.getElementById("root")).paddingBottom),
          hasSentCopy: /\bSent\b/.test(tray.textContent),
          spinnerCount: tray.querySelectorAll(".spinner, .pending-lead").length,
          pendingFontSize: parseFloat(getComputedStyle(tray.querySelector(".pending-text")).fontSize),
          bodyFontSize: parseFloat(getComputedStyle(document.body).fontSize),
          pendingColor: getComputedStyle(tray.querySelector(".pending-text")).color,
          secondaryColor: (() => {
            const probe = document.createElement("span");
            probe.style.color = "var(--ink2)";
            document.body.appendChild(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          })(),
        };
      });
      assert(layout.cardCount === 2, `${c.name}-${scheme}: expected 2 tray cards, queued and failed (got ${layout.cardCount})`);
      assert(layout.sendingInline, `${c.name}-${scheme}: a sending message must be the newest transcript bubble, not a tray card`);
      assert(layout.clippedCards === 0, `${c.name}-${scheme}: pending cards must not flex-shrink/clip (${layout.clippedCards})`);
      assert(layout.retryVisible && layout.discardVisible, `${c.name}-${scheme}: failed Retry/Discard buttons must stay fully visible inside card`);
      assert(layout.overflow <= 1, `${c.name}-${scheme}: horizontal overflow ${layout.overflow}px`);
      assert(layout.trayBottom <= layout.boxTop - 4, `${c.name}-${scheme}: tray (${layout.trayBottom}) must sit above composer (${layout.boxTop})`);
      assert(Math.abs(layout.maxCardRight - layout.boxRight) <= 2, `${c.name}-${scheme}: pending cards right edge (${layout.maxCardRight}) must align with composer (${layout.boxRight})`);
      assert(Math.abs(layout.actualMaxCardWidth - layout.expectedMaxWidth) <= 1, `${c.name}-${scheme}: pending max-width (${layout.actualMaxCardWidth}) must match .user-text max-width (${layout.expectedMaxWidth})`);
      assert(layout.cardOverflow === "visible", `${c.name}-${scheme}: .pending-card overflow must be visible for Liquid Glass (got ${layout.cardOverflow})`);
      if (layout.userRadius) {
        assert(layout.cardRadius === layout.userRadius, `${c.name}-${scheme}: .pending-card radius (${layout.cardRadius}) must match .user-text (${layout.userRadius})`);
        assert(layout.surfacePadding === layout.userPadding, `${c.name}-${scheme}: .pending-surface padding (${layout.surfacePadding}) must match .user-text (${layout.userPadding})`);
      }
      assert(Math.abs(layout.dockVar - layout.dockHeight) <= 1, `${c.name}-${scheme}: --dock-height (${layout.dockVar}) must match dock height (${layout.dockHeight})`);
      assert(layout.rootPad >= layout.dockHeight + 16, `${c.name}-${scheme}: #root padding-bottom (${layout.rootPad}) must clear dock (${layout.dockHeight})`);
      assert(!layout.hasSentCopy, `${c.name}-${scheme}: tray must not show confusing "Sent" label`);
      assert(layout.spinnerCount === 0, `${c.name}-${scheme}: pending tray must not show loading spinners (${layout.spinnerCount})`);
      assert(Math.abs(layout.pendingFontSize - layout.bodyFontSize) <= 0.5, `${c.name}-${scheme}: pending text (${layout.pendingFontSize}px) must match body font (${layout.bodyFontSize}px)`);
      assert(layout.pendingColor === layout.secondaryColor, `${c.name}-${scheme}: pending text color (${layout.pendingColor}) must use secondary color (${layout.secondaryColor})`);

      const file = path.join(outDir, `${c.name}-${scheme}.png`);
      await page.screenshot({ path: file });
      console.log("wrote", file);
      await page.close();
    }
  }

  // 2. Functional lifecycle assertions: dedup race, intentional double-send, DB commit migration, Retry/Discard/Media actions, pointer pass-through, Home hide
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  page.on("pageerror", (e) => errors.push(`pending-fn: pageerror ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`pending-fn: console.error ${m.text()}`);
  });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(160);

  // Initial demo chat has s9 (queued: true) -> must be in #pending-tray, NOT in #root
  const initState = await page.evaluate(() => ({
    trayCount: document.querySelectorAll("#pending-tray .pending-card").length,
    trayText: document.getElementById("pending-tray").textContent,
    rootUsers: [...document.querySelectorAll("#root .block-user")].map((el) => el.textContent),
  }));
  assert(initState.trayCount === 1 && initState.trayText.includes("Queued"), `demo queued item must live in #pending-tray: ${JSON.stringify(initState)}`);
  assert(!initState.rootUsers.some((t) => t.includes("queued message")), "queued item must not appear in #transcript");

  // Clear s9 and test SSE-before-HTTP race condition (the exact dual-bubble bug)
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "pending-race",
      state: "working",
      working: true,
      items: [{ id: "u0", ord: 1, kind: "user", text: "Hello" }],
    });
  });
  await page.waitForTimeout(80);

  // Step A: local "sending" arrives first: it is the newest transcript bubble at once, not a tray card
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "local1", ord: 3000000001, kind: "user", live: true, local: "sending", text: "开始" }],
    });
  });
  await page.waitForSelector('#root [data-block-id="local1"]', { timeout: 3000 });

  const raceCheck = await page.evaluate(async () => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    // Blocks still fading out (.leaving) are on their way out of the DOM; count the block elements.
    const bubbles = (text) => [...document.querySelectorAll("#root [data-block-id]")]
      .filter((el) => !el.classList.contains("leaving"))
      .filter((el) => [...el.querySelectorAll(".block-user .user-text")].some((t) => t.textContent === text));
    const lastBubbleText = () => {
      const all = [...document.querySelectorAll("#root [data-block-id]:not(.leaving) .block-user .user-text")];
      return all.length ? all[all.length - 1].textContent : null;
    };
    const firstEl = bubbles("开始").pop();
    const trayEmptyAtSend = document.getElementById("pending-tray").hidden;

    // Step B: SSE delivers swarmd's live copy BEFORE HTTP removes local1: same bubble, no second one
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "live-1", ord: 2050000001, kind: "user", live: true, text: "开始" }],
    });
    await frame();
    const afterRace = bubbles("开始");
    const reusedEl = afterRace.length === 1 && afterRace[0] === firstEl;
    const countAfterRace = afterRace.length;

    // Step C: HTTP returns and removes local1 -> still one bubble
    window.SwarmChat.receive({ type: "patch", sessionId: "pending-race", remove: ["local1"] });
    await frame();
    const countAfterHttp = bubbles("开始").length;

    // Agent steps written while the message waits for agy stay above it
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "s5", ord: 5, kind: "agent", text: "still working on the earlier request" }],
    });
    await frame();
    const staysNewest = lastBubbleText() === "开始";

    // Step D: an intentional second identical send shows two bubbles
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "local2", ord: 3000000002, kind: "user", live: true, local: "sending", text: "开始" }],
    });
    await frame();
    const countDouble = bubbles("开始").length;

    // Step E: SSE delivers live-2 -> still two (local2 dedups against live-2)
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "live-2", ord: 2050000002, kind: "user", live: true, text: "开始" }],
    });
    await frame();
    const countDoubleRace = bubbles("开始").length;

    // Step F: both are saved -> the same two bubbles, tray never used
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      remove: ["live-1", "live-2", "local2"],
      upsert: [
        { id: "db-1", ord: 6, kind: "user", text: "开始" },
        { id: "db-2", ord: 7, kind: "user", text: "开始" },
      ],
    });
    await frame();
    const countAfterCommit = bubbles("开始").length;
    const trayHiddenAfterCommit = document.getElementById("pending-tray").hidden;

    // Step G: the saved copy arrives BEFORE HTTP removes local3 -> one bubble
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "local3", ord: 3000000003, kind: "user", live: true, local: "sending", text: "快速落盘" }],
    });
    await frame();
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "db-3", ord: 8, kind: "user", text: "快速落盘" }],
    });
    await frame();
    const fastCount = bubbles("快速落盘").length;

    // Step H: an optimistic queued send (local: "sending", queued: true) goes straight to #pending-tray
    // (never flashes as a blue steer bubble in #root) and reuses the same card when live queued arrives.
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "local-q1", ord: 3000000004, kind: "user", live: true, queued: true, local: "sending", text: "排队消息" }],
    });
    await frame();
    const optQueueBubbleCount = bubbles("排队消息").length;
    const optQueueCard = document.querySelector('#pending-tray .pending-card[data-pending-id="local-q1"]');
    const optQueueInTray = Boolean(optQueueCard && optQueueCard.dataset.pendingState === "queued");
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "live-q1", ord: 2050000004, kind: "user", live: true, queued: true, text: "排队消息" }],
    });
    await frame();
    const liveQueueCard = document.querySelector('#pending-tray .pending-card[data-pending-id="live-q1"]');
    const optQueueReusedCard = Boolean(optQueueCard && liveQueueCard === optQueueCard);
    const optQueueDedupCount = document.querySelectorAll("#pending-tray .pending-card").length;
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      remove: ["local-q1"],
    });
    await frame();
    // Dequeued when turn finishes: leaves tray and becomes a blue bubble in #root.
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{ id: "live-q1", ord: 2050000004, kind: "user", live: true, queued: false, text: "排队消息" }],
    });
    await frame();
    const dequeuedBubbleCount = bubbles("排队消息").length;
    const dequeuedTrayHidden = document.getElementById("pending-tray").hidden;

    return {
      trayEmptyAtSend, countAfterRace, reusedEl, countAfterHttp, staysNewest, countDouble,
      countDoubleRace, countAfterCommit, trayHiddenAfterCommit, fastCount,
      optQueueBubbleCount, optQueueInTray, optQueueReusedCard, optQueueDedupCount,
      dequeuedBubbleCount, dequeuedTrayHidden,
    };
  });

  assert(raceCheck.trayEmptyAtSend, `a sending message must not go to the tray: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.countAfterRace === 1 && raceCheck.reusedEl, `SSE-before-HTTP race must keep a single bubble without flicker: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.countAfterHttp === 1, `HTTP cleanup keeps 1 bubble: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.staysNewest, `a message the agent has not taken in yet stays the newest bubble: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.countDouble === 2 && raceCheck.countDoubleRace === 2, `intentional second identical send shows 2 bubbles: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.countAfterCommit === 2 && raceCheck.trayHiddenAfterCommit, `saved copies replace live ones 1:1: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.fastCount === 1, `fast save suppresses the still-in-flight local item: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.optQueueBubbleCount === 0 && raceCheck.optQueueInTray, `optimistic queued send must render straight in #pending-tray without a blue bubble: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.optQueueReusedCard && raceCheck.optQueueDedupCount === 1, `server queued item must reuse optimistic tray card without flicker: ${JSON.stringify(raceCheck)}`);
  assert(raceCheck.dequeuedBubbleCount === 1 && raceCheck.dequeuedTrayHidden, `dequeued item must leave tray and appear as a transcript bubble: ${JSON.stringify(raceCheck)}`);

  // Failed item Retry / Discard + Media preview actions + HomeView hides tray
  await page.evaluate(() => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pending-race",
      upsert: [{
        id: "local-fail-1",
        ord: 3000000010,
        kind: "user",
        live: true,
        local: "failed",
        text: "Failed upload",
        media: [{ id: "fm-1", name: "shot.svg", mime: "image/svg+xml", url: "demo/sample.svg", thumbUrl: "demo/sample.svg" }],
      }],
    });
  });
  await page.waitForSelector('#pending-tray [data-retry="local-fail-1"]');
  await page.click('#pending-tray [data-media-idx="0"]');
  await page.click('#pending-tray [data-retry="local-fail-1"]');
  await page.click('#pending-tray [data-discard="local-fail-1"]');
  const actions = await page.evaluate(() => window.__swarmSent || []);
  assert(actions.some((m) => m.action === "previewImage" && m.index === 0), `pending media preview works: ${JSON.stringify(actions)}`);
  assert(actions.some((m) => m.action === "retry" && m.itemId === "local-fail-1"), `pending retry works: ${JSON.stringify(actions)}`);
  assert(actions.some((m) => m.action === "discard" && m.itemId === "local-fail-1"), `pending discard works: ${JSON.stringify(actions)}`);

  // Switching to Home hides #pending-tray and keeps empty iOS Home at exact viewport height
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--safe-top", "116px");
    document.documentElement.style.setProperty("--safe-bottom", "34px");
    window.SwarmChat.receive({ type: "setHome", mode: "chat", folders: [], models: [] });
  });
  await page.waitForTimeout(150);
  const homeCheck = await page.evaluate(() => ({
    trayHidden: document.getElementById("pending-tray").hidden,
    trayCards: document.querySelectorAll("#pending-tray .pending-card").length,
    sh: document.documentElement.scrollHeight,
    ih: window.innerHeight,
  }));
  assert(homeCheck.trayHidden && homeCheck.trayCards === 0, `HomeView must hide and clear #pending-tray: ${JSON.stringify(homeCheck)}`);
  assert(homeCheck.sh === homeCheck.ih, `Empty iOS Home must not scroll after leaving pending chat: ${JSON.stringify(homeCheck)}`);

  assert(errors.length === 0, `Pending tray test errors:\n${errors.join("\n")}`);
  await page.close();
  console.log("pending tray test: ALL PASSED");
}

// The fade under the native composer (#composer-mask): from the panel's midline to the foot of the
// page, in the page's own paper, never taking a tap, and following the panel as the app reports it.
async function runComposerMaskTest(browser, baseUrl, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const errors = [];
  const cases = [
    { name: "mac", platform: "mac", width: 980, height: 820, safeTop: 0, safeBottom: 0 },
    { name: "iphone", platform: "ios", width: 393, height: 852, safeTop: 116, safeBottom: 34 },
  ];

  for (const c of cases) {
    for (const scheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width: c.width, height: c.height },
        colorScheme: scheme,
        deviceScaleFactor: 2,
      });
      page.on("pageerror", (e) => errors.push(`mask-${c.name}-${scheme}: pageerror ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`mask-${c.name}-${scheme}: console.error ${m.text()}`);
      });

      await page.goto(`${baseUrl}/index.html?demo=chat&platform=${c.platform}`, { waitUntil: "networkidle" });
      await page.evaluate(({ safeTop, safeBottom }) => {
        if (safeTop) document.documentElement.style.setProperty("--safe-top", `${safeTop}px`);
        if (safeBottom) document.documentElement.style.setProperty("--safe-bottom", `${safeBottom}px`);
        // Append extra dense lines at the end so scrolling mid-transcript puts text directly behind & under the composer.
        window.SwarmChat.receive({
          type: "patch",
          sessionId: "demo-chat-1",
          upsert: [{
            id: "s-mask-dense",
            ord: 500,
            kind: "agent",
            text: [
              "Bottom occlusion check paragraph one: scrolling transcript text passing behind the floating Liquid Glass composer must remain legible above the composer midline and fade smoothly into the page background below the midline.",
              "Bottom occlusion check paragraph two: text tucked behind the rounded bottom corners or inside the iPhone safe-area bottom inset must be completely concealed by the solid background color mask with no stray characters peeking underneath.",
              "Bottom occlusion check paragraph three: verifying both light and dark modes across Mac Catalyst and iOS ensures zero color mismatch, zero hard gradient seam, and uninterrupted pointer pass-through.",
              "Bottom occlusion check paragraph four: keeping the composer mask synced to the composer box midline rather than the outer dock height ensures pending messages above the composer are never dimmed.",
            ].join("\n\n"),
          }],
        });
      }, { safeTop: c.safeTop, safeBottom: c.safeBottom });
      // The panel and the margin under it (the home indicator's on an iPhone).
      const dock = (ph) => sendDock(page, { height: ph + c.safeBottom + 8, panel: [16, c.width - 32, ph] });
      await dock(112);
      await page.waitForTimeout(250);

      // Scroll so dense text sits both behind the composer's upper/lower halves and under its bottom edge.
      await page.evaluate(() => {
        const dense = document.querySelector('[data-block-id="s-mask-dense"]');
        if (dense) {
          const dr = dense.getBoundingClientRect();
          const boxTop = window.innerHeight - window.SwarmChat.getState().dock.covers;
          const targetY = Math.max(0, window.scrollY + dr.top - (boxTop - 90));
          window.dispatchEvent(new Event("touchstart"));
          window.scrollTo(0, targetY);
          window.dispatchEvent(new Event("touchend"));
        }
      });
      await page.waitForTimeout(220);

      const file = path.join(outDir, `composer-mask-${c.name}-${scheme}.png`);
      await page.screenshot({ path: file });
      console.log("wrote", file);

      const baseCheck = await page.evaluate(() => {
        const mask = document.getElementById("composer-mask");
        const dock = document.getElementById("composer-dock");
        const maskCs = getComputedStyle(mask);
        const dockCs = getComputedStyle(dock);
        const maskRect = mask.getBoundingClientRect();
        // The native panel's frame, from the app's `dock`.
        const { covers, panel } = window.SwarmChat.getState().dock;
        const top = window.innerHeight - covers;
        const boxRect = { top, height: panel[2], bottom: top + panel[2] };
        const midY = boxRect.top + boxRect.height / 2;

        // Resolve --paper via a probe element so we compare exact computed rgb values.
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--paper)";
        document.body.appendChild(probe);
        const paperRgb = getComputedStyle(probe).backgroundColor;
        probe.remove();

        // Hit-test inside the mask outside the panel (under bottom margin & left corner gap).
        const underY = Math.min(window.innerHeight - 2, boxRect.bottom + 4);
        const underHit = document.elementFromPoint(Math.round(window.innerWidth / 2), Math.round(underY));
        const cornerHit = document.elementFromPoint(4, Math.round(boxRect.bottom - 2));

        return {
          exists: Boolean(mask),
          hidden: mask.hidden,
          position: maskCs.position,
          pointerEvents: maskCs.pointerEvents,
          bgImage: maskCs.backgroundImage,
          paperRgb,
          maskZ: parseInt(maskCs.zIndex, 10),
          dockZ: parseInt(dockCs.zIndex, 10),
          maskLeft: maskRect.left,
          maskRight: maskRect.right,
          maskTop: maskRect.top,
          maskBottom: maskRect.bottom,
          boxTop: boxRect.top,
          boxHeight: boxRect.height,
          midY,
          vw: window.innerWidth,
          vh: window.innerHeight,
          underHitIsMask: underHit === mask,
          cornerHitIsMask: cornerHit === mask,
        };
      });

      const expectedPaper = scheme === "light"
        ? "rgb(255, 255, 255)"
        : (c.platform === "mac" ? "rgb(30, 30, 30)" : "rgb(0, 0, 0)");

      assert(baseCheck.exists && !baseCheck.hidden, `${c.name}-${scheme}: #composer-mask must exist and be visible`);
      assert(baseCheck.position === "fixed", `${c.name}-${scheme}: mask must be position:fixed (${baseCheck.position})`);
      assert(baseCheck.pointerEvents === "none", `${c.name}-${scheme}: mask must have pointer-events:none (${baseCheck.pointerEvents})`);
      assert(Math.abs(baseCheck.maskLeft) < 0.5 && Math.abs(baseCheck.maskRight - baseCheck.vw) < 0.5,
        `${c.name}-${scheme}: mask must span full width (${baseCheck.maskLeft}..${baseCheck.maskRight} vs ${baseCheck.vw})`);
      assert(Math.abs(baseCheck.maskTop - baseCheck.midY) < 1,
        `${c.name}-${scheme}: mask top (${baseCheck.maskTop}) must align with composer midline (${baseCheck.midY})`);
      assert(Math.abs(baseCheck.maskBottom - baseCheck.vh) < 1,
        `${c.name}-${scheme}: mask bottom (${baseCheck.maskBottom}) must sit flush with viewport bottom (${baseCheck.vh})`);
      assert(baseCheck.maskZ > 1 && baseCheck.maskZ < baseCheck.dockZ,
        `${c.name}-${scheme}: z-index order must be transcript(1) < mask(${baseCheck.maskZ}) < dock(${baseCheck.dockZ})`);
      assert(baseCheck.paperRgb === expectedPaper,
        `${c.name}-${scheme}: --paper expected ${expectedPaper}, got ${baseCheck.paperRgb}`);
      assert(baseCheck.bgImage.startsWith("linear-gradient(") && baseCheck.bgImage.endsWith(`${expectedPaper} 100%)`),
        `${c.name}-${scheme}: gradient must end at exact page background ${expectedPaper}, got ${baseCheck.bgImage}`);
      assert(/(?:,\s*0|\/\s*0)\)\s*0(?:px|%)/.test(baseCheck.bgImage),
        `${c.name}-${scheme}: gradient must start at 0% opacity (100% transparent), got ${baseCheck.bgImage}`);
      assert(!baseCheck.underHitIsMask && !baseCheck.cornerHitIsMask,
        `${c.name}-${scheme}: mask must never intercept hit-testing`);

      // Dynamic checks: pending tray exclusion, a taller panel, the read-only pill
      const dynCheck = await page.evaluate(async (safeBottom) => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const measure = () => {
          const mask = document.getElementById("composer-mask");
          const mr = mask.getBoundingClientRect();
          const { covers, panel } = window.SwarmChat.getState().dock;
          return {
            hidden: mask.hidden,
            maskTop: mr.top,
            maskBottom: mr.bottom,
            elHeight: panel[2],
            midY: window.innerHeight - covers + panel[2] / 2,
            vh: window.innerHeight,
          };
        };
        const dock = (ph) => window.SwarmChat.receive({ type: "dock", height: ph + safeBottom + 8, keyboard: 0, panel: [16, innerWidth - 32, ph] });

        const before = measure();

        // 1. Add pending tray cards above composer -> mask must stay on the panel midline
        window.SwarmChat.receive({
          type: "patch",
          sessionId: "demo-chat-1",
          upsert: [
            { id: "pm-mask-1", ord: 3000000001, kind: "user", queued: true, text: "Queued above composer" },
            { id: "pm-mask-2", ord: 3000000002, kind: "user", live: true, local: "sending", text: "Sending above composer" },
          ],
        });
        await wait(140);
        const withTray = measure();

        // 2. A quote and four lines make the panel taller -> the mask midline follows
        dock(112 + 96);
        await wait(160);
        const grown = measure();

        // 3. Read-only mode: the panel is the read-only pill -> mask aligns to its midline
        window.SwarmChat.receive({
          type: "patch",
          sessionId: "demo-chat-1",
          readOnly: true,
        });
        dock(40);
        await wait(140);
        const readOnly = measure();

        return { before, withTray, grown, readOnly };
      }, c.safeBottom);

      assert(Math.abs(dynCheck.withTray.maskTop - dynCheck.withTray.midY) < 1 &&
        Math.abs(dynCheck.withTray.maskTop - dynCheck.before.maskTop) < 1,
        `${c.name}-${scheme}: #pending-tray must not shift mask above composer midline: ${JSON.stringify(dynCheck)}`);
      assert(dynCheck.grown.elHeight > dynCheck.before.elHeight + 40,
        `${c.name}-${scheme}: composer must grow with quote + multiline text: ${JSON.stringify(dynCheck)}`);
      assert(Math.abs(dynCheck.grown.maskTop - dynCheck.grown.midY) < 1 &&
        Math.abs(dynCheck.grown.maskBottom - dynCheck.grown.vh) < 1 &&
        dynCheck.grown.maskTop < dynCheck.before.maskTop - 20,
        `${c.name}-${scheme}: mask must dynamically track taller composer midline: ${JSON.stringify(dynCheck)}`);
      assert(!dynCheck.readOnly.hidden && Math.abs(dynCheck.readOnly.maskTop - dynCheck.readOnly.midY) < 1,
        `${c.name}-${scheme}: readOnly pill mask must align to pill midline: ${JSON.stringify(dynCheck.readOnly)}`);

      await page.close();
    }
  }

  assert(errors.length === 0, `Composer mask test errors:\n${errors.join("\n")}`);
  console.log("composer mask test: ALL PASSED");
}

async function runInitialWorkingTest(browser, baseUrl, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const errors = [];
  const cases = [
    { name: "mac", platform: "mac", width: 980, height: 820 },
    { name: "iphone", platform: "ios", width: 393, height: 852 },
  ];

  for (const c of cases) {
    for (const scheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width: c.width, height: c.height },
        colorScheme: scheme,
        deviceScaleFactor: 2,
      });
      page.on("pageerror", (e) => errors.push(`working-${c.name}-${scheme}: pageerror ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`working-${c.name}-${scheme}: console.error ${m.text()}`);
      });

      await page.goto(`${baseUrl}/index.html?demo=chat&platform=${c.platform}`, { waitUntil: "networkidle" });
      await sendDock(page);
      await page.waitForTimeout(200);

      // 1. Previous turn ended with an agent reply; session enters working before any new user
      //    message commits (idle wakeup / pre-commit send) -> zero trailing bottom-left spinner.
      await page.evaluate(() => {
        window.SwarmChat.receive({
          type: "patch",
          sessionId: "demo-chat-1",
          working: true,
          state: "working",
          question: null,
          remove: ["s9"],
        });
      });
      await page.waitForTimeout(160);

      await page.evaluate(() => {
        window.auditSpinners = () => {
          const tailNodes = document.querySelectorAll('.working-tail, [data-slot="working"]').length;
          const loose = [...document.querySelectorAll("#root .spinner")].filter(
            (sp) => !sp.closest(".member-ref-spin, .member-ref, .board-who, .step-state, .board-foot, .state-glyph, .empty-state, .live-row, .live-head")
          );
          // The earlier-messages loader must be the sole unowned spinner and precede the transcript.
          const header = document.querySelector("#root .transcript > .earlier-wrap:first-child");
          const loader = header?.querySelector(":scope > .earlier-wait > .spinner");
          if (!loader || !header.nextElementSibling?.matches(".transcript-blocks") || !loose.includes(loader)) {
            throw new Error("Missing earlier-messages spinner above transcript");
          }
          return { tailNodes, straySpinners: loose.filter((sp) => sp !== loader).length };
        };
      });
      const stateAfterWakeup = await page.evaluate(() => window.auditSpinners());
      assert(stateAfterWakeup.tailNodes === 0 && stateAfterWakeup.straySpinners === 0,
        `${c.name}-${scheme}: working after previous agent reply must not render trailing bottom spinner: ${JSON.stringify(stateAfterWakeup)}`);

      // 2. User sends a message (committed) and turn enters working state before any thinking/tool/agent arrives
      await page.evaluate(() => {
        window.SwarmChat.receive({
          type: "patch",
          sessionId: "demo-chat-1",
          working: true,
          state: "working",
          question: null,
          upsert: [{
            id: "u-init-work-1",
            ord: 900,
            kind: "user",
            turnStart: true, // New request after wakeup, not a Steer into the demo's pending tool calls.
            text: "Check the composer mask and initial working state.",
          }],
        });
      });
      await page.waitForTimeout(260);

      const file = path.join(outDir, `working-initial-${c.name}-${scheme}.png`);
      await page.screenshot({ path: file });
      console.log("wrote", file);

      // 3. Full working lifecycle: thinking -> streaming agent -> pending uncommitted send ->
      //    direct tool call -> between steps -> inline working worker spinner preserved.
      const transitions = await page.evaluate(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const waitFor = async (pred, timeoutMs = 2000) => {
          const deadline = performance.now() + timeoutMs;
          while (performance.now() < deadline) {
            if (pred()) return true;
            await wait(30);
          }
          return pred();
        };
        const send = (m) => window.SwarmChat.receive(Object.assign({ type: "patch", sessionId: "demo-chat-1" }, m));
        const { auditSpinners } = window;
        const initial = auditSpinners();

        send({ upsert: [{ id: "th-init-1", ord: 901, kind: "thought", live: true, text: "**Inspecting CSS**\n\nChecking the mask." }] });
        await waitFor(() => [...document.querySelectorAll(".live-head-row.running .live-head-text")].some((el) => el.textContent === "Thinking"));
        const afterThought = auditSpinners();
        const heads = [...document.querySelectorAll(".live-head-row.running .live-head-text")];
        const thoughtHeadline = heads.length ? heads[heads.length - 1].textContent : "";

        // Agent text streaming while still working -> zero bottom-left trailing spinner; inline worker spinner preserved.
        send({
          members: [{ name: "worker-alpha", conversation: "conv-alpha", state: "working" }],
          upsert: [{ id: "ag-init-1", ord: 902, kind: "agent", live: true, text: "Updated the mask while `worker-alpha` runs checks." }],
        });
        await waitFor(() => Boolean(document.querySelector('[data-block-id="ag-init-1"] .member-ref .spinner')));
        const afterAgent = auditSpinners();
        const inlineWorkerSpins = document.querySelectorAll('[data-block-id="ag-init-1"] .member-ref .spinner').length;

        // Pending uncommitted user message (still in #pending-tray) while working -> zero trailing spinner.
        send({
          working: true,
          state: "working",
          upsert: [{ id: "loc-init-2", ord: 3000000001, kind: "user", live: true, local: "sending", text: "Second turn" }],
        });
        await waitFor(() => Boolean(document.querySelector('#pending-tray [data-pending-id="loc-init-2"]')));
        const pendingTurn = auditSpinners();

        // Direct tool call -> tool finishes while turn stays working (between steps) -> zero trailing spinner.
        send({
          remove: ["loc-init-2"],
          upsert: [
            { id: "u-init-work-2", ord: 910, kind: "user", text: "Second turn" },
            { id: "tool-init-2", ord: 911, kind: "tool", tool: { name: "read_file", verb: "Read", icon: "description", summary: "app.css", status: "running" } },
          ],
        });
        await wait(80);
        const duringTool = auditSpinners();

        send({
          working: true,
          state: "working",
          upsert: [
            { id: "tool-init-2", ord: 911, kind: "tool", tool: { name: "read_file", verb: "Read", icon: "description", summary: "app.css", status: "done" } },
            { id: "ag-init-2", ord: 912, kind: "agent", text: "Done checking `app.css`." },
          ],
        });
        await wait(120);
        const betweenSteps = auditSpinners();

        return { initial, afterThought, thoughtHeadline, afterAgent, inlineWorkerSpins, pendingTurn, duringTool, betweenSteps };
      });

      for (const [phase, res] of Object.entries({
        initial: transitions.initial,
        afterThought: transitions.afterThought,
        afterAgent: transitions.afterAgent,
        pendingTurn: transitions.pendingTurn,
        duringTool: transitions.duringTool,
        betweenSteps: transitions.betweenSteps,
      })) {
        assert(res.tailNodes === 0 && res.straySpinners === 0,
          `${c.name}-${scheme} (${phase}): transcript bottom must never render .working-tail or isolated spinner: ${JSON.stringify(res)}`);
      }
      assert(transitions.thoughtHeadline === "Thinking",
        `${c.name}-${scheme}: thinking shimmer must remain visible: ${JSON.stringify(transitions)}`);

      await page.close();
    }
  }

  // 4. Regression: same-session idle reconnect / full setSession / send must NOT unmount existing
  //    blocks or replay fade-in/fade-out animations across the transcript.
  for (const c of cases) {
    const page = await browser.newPage({
      viewport: { width: c.width, height: c.height },
      colorScheme: "dark",
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (e) => errors.push(`nofade-${c.name}: pageerror ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`nofade-${c.name}: console.error ${m.text()}`);
    });

    await page.goto(`${baseUrl}/index.html?demo=chat&platform=${c.platform}`, { waitUntil: "networkidle" });
    await sendDock(page);
    await page.waitForTimeout(160);

    const fadeAudit = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const sid = "stable-fade-session";
      const baseItems = [
        { id: "u1", ord: 1, kind: "user", ts: 1763700001, text: "First prompt before idle" },
        { id: "t1", ord: 2, kind: "tool", ts: 1763700002, tool: { name: "read_file", verb: "Read", icon: "description", summary: "app.js", status: "done" } },
        { id: "a1", ord: 3, kind: "agent", ts: 1763700005, text: "First settled reply." },
      ];
      window.SwarmChat.receive({
        type: "setSession",
        sessionId: sid,
        state: "idle",
        working: false,
        hasOlder: false,
        members: [{ name: "worker-a", conversation: "conv-a", state: "waiting" }],
        items: baseItems,
      });
      await wait(80);

      // Deliver a second turn incrementally via patch (so blocks originally receive .fade-in).
      const turn2Items = [
        { id: "u2", ord: 4, kind: "user", ts: 1763700010, text: "Second prompt delivered via patch" },
        { id: "t2", ord: 5, kind: "tool", ts: 1763700011, tool: { name: "run_command", verb: "Ran", icon: "terminal", summary: "pytest", status: "done" } },
        { id: "a2", ord: 6, kind: "agent", ts: 1763700015, text: "Second reply that stays on screen while idle." },
      ];
      window.SwarmChat.receive({ type: "patch", sessionId: sid, working: true, state: "working", upsert: turn2Items.slice(0, 2) });
      await wait(60);
      window.SwarmChat.receive({ type: "patch", sessionId: sid, working: false, state: "idle", upsert: [turn2Items[2]] });
      await wait(450);

      const blocksSlot = document.querySelector("[data-slot='blocks']");
      const staleFadeClassesBefore = blocksSlot.querySelectorAll(".fade-in").length;

      // Capture exact DOM references of all existing blocks before idle reconnect + send.
      const existingEls = [...blocksSlot.querySelectorAll(":scope > [data-block-id]")];
      const existingSet = new Set(existingEls);
      const trackedIds = existingEls.map((el) => el.dataset.blockId);

      // Watch for ANY existing element being detached/re-inserted or dropping below opacity 1.
      let detachedExisting = 0;
      let minExistingOpacity = 1;
      let existingFadeClassSeen = 0;
      let existingLeavingSeen = 0;
      const mo = new MutationObserver((records) => {
        for (const rec of records) {
          for (const node of rec.removedNodes) {
            if (existingSet.has(node)) detachedExisting += 1;
          }
        }
      });
      mo.observe(blocksSlot, { childList: true });

      let sampling = true;
      const sample = () => {
        for (const el of existingEls) {
          if (!el.isConnected) detachedExisting += 1;
          const op = parseFloat(getComputedStyle(el).opacity);
          if (!Number.isNaN(op)) minExistingOpacity = Math.min(minExistingOpacity, op);
          if (el.classList.contains("fade-in")) existingFadeClassSeen += 1;
          if (el.classList.contains("leaving")) existingLeavingSeen += 1;
        }
        if (sampling) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);

      // Step A: Idle reconnect delivers full same-session setSession (with member state change
      //         and a newly synced historical item).
      const syncedItems = baseItems.concat(turn2Items, [
        { id: "a3", ord: 7, kind: "agent", ts: 1763700020, text: "Synced note after reconnect." },
      ]);
      window.SwarmChat.receive({
        type: "setSession",
        sessionId: sid,
        state: "idle",
        working: false,
        hasOlder: false,
        members: [{ name: "worker-a", conversation: "conv-a", state: "working" }],
        items: syncedItems,
      });
      await wait(120);
      const newSyncedEl = blocksSlot.querySelector('[data-block-id="a3"]');
      const newSyncedFadeClass = Boolean(newSyncedEl && newSyncedEl.classList.contains("fade-in"));
      const newSyncedOpacity = newSyncedEl ? parseFloat(getComputedStyle(newSyncedEl).opacity) : 0;

      // Step B: Working toggles true BEFORE the user message lands (which renames w:t2 -> g:t2),
      //         then pending local send enters #pending-tray (renaming g:t2 -> w:t2), then commits.
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: true,
        state: "working",
      });
      await wait(80);
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: true,
        state: "working",
        upsert: [{ id: "local1", ord: 3000000001, kind: "user", live: true, local: "sending", text: "Message after idle" }],
      });
      await wait(80);
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: true,
        state: "working",
        remove: ["local1"],
        upsert: [{ id: "u3", ord: 8, kind: "user", ts: 1763700030, text: "Message after idle" }],
      });
      await wait(160);

      // Step C: A composer send (the native composer empties: `composerSent`, its `dock` back to one line) ->
      //         local pending -> live pending -> DB commit -> live working turn -> idle,
      //         plus a bulk-patch guard check (multiple blocks entering at once must not fade).
      window.__swarmSent = [];
      window.SwarmChat.receive({ type: "composerSent" });
      window.SwarmChat.receive({ type: "dock", height: 120, keyboard: 0, panel: [16, innerWidth - 32, 112] });
      await wait(40);
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: true,
        state: "working",
        upsert: [{ id: "local-e2e", ord: 3000000002, kind: "user", live: true, local: "sending", text: "Real end-to-end prompt" }],
      });
      await wait(60);
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: true,
        state: "working",
        upsert: [{ id: "live-u-e2e", ord: 2000000002, kind: "user", live: true, text: "Real end-to-end prompt" }],
      });
      await wait(60);
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: true,
        state: "working",
        remove: ["local-e2e", "live-u-e2e"],
        upsert: [
          { id: "u4", ord: 9, kind: "user", ts: 1763700040, text: "Real end-to-end prompt" },
          { id: "live-th-e2e", ord: 2000000003, kind: "thought", live: true, text: "**Checking**\n\nInspecting state." },
        ],
      });
      await wait(80);
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: true,
        state: "working",
        remove: ["live-th-e2e"],
        upsert: [{ id: "live-ag-e2e", ord: 2000000004, kind: "agent", live: true, text: "Streaming answer cleanly." }],
      });
      await wait(80);
      // Bulk patch of 5 new blocks at once must settle without triggering full-screen fade-in.
      window.SwarmChat.receive({
        type: "patch",
        sessionId: sid,
        working: false,
        state: "idle",
        remove: ["live-ag-e2e"],
        upsert: [
          { id: "bulk-1", ord: 10, kind: "agent", ts: 1763700045, text: "Bulk settled 1" },
          { id: "bulk-2", ord: 11, kind: "user", ts: 1763700046, text: "Bulk settled 2" },
          { id: "bulk-3", ord: 12, kind: "agent", ts: 1763700047, text: "Bulk settled 3" },
          { id: "bulk-4", ord: 13, kind: "user", ts: 1763700048, text: "Bulk settled 4" },
          { id: "bulk-5", ord: 14, kind: "agent", ts: 1763700049, text: "Bulk settled 5" },
        ],
      });
      const bulkFadeClasses = blocksSlot.querySelectorAll('[data-block-id^="bulk-"].fade-in').length;
      const rootOpacity = parseFloat(getComputedStyle(document.getElementById("root")).opacity);
      const transcriptOpacity = parseFloat(getComputedStyle(document.querySelector(".transcript")).opacity);
      await wait(120);

      sampling = false;
      mo.disconnect();

      const allStillConnected = existingEls.every((el) => el.isConnected && blocksSlot.contains(el));
      const tailNodes = document.querySelectorAll('.working-tail, [data-slot="working"]').length;
      return {
        trackedCount: trackedIds.length,
        staleFadeClassesBefore,
        detachedExisting,
        minExistingOpacity,
        existingFadeClassSeen,
        existingLeavingSeen,
        allStillConnected,
        newSyncedFadeClass,
        newSyncedOpacity,
        bulkFadeClasses,
        rootOpacity,
        transcriptOpacity,
        tailNodes,
      };
    });

    assert(fadeAudit.trackedCount >= 5, `${c.name}: expected >=5 existing blocks tracked (got ${fadeAudit.trackedCount})`);
    assert(fadeAudit.staleFadeClassesBefore === 0, `${c.name}: finished blocks must not retain .fade-in class: ${JSON.stringify(fadeAudit)}`);
    assert(fadeAudit.allStillConnected && fadeAudit.detachedExisting === 0,
      `${c.name}: same-session reconnect/setSession/send must not detach or move existing blocks: ${JSON.stringify(fadeAudit)}`);
    assert(fadeAudit.minExistingOpacity >= 0.999 && fadeAudit.existingFadeClassSeen === 0 && fadeAudit.existingLeavingSeen === 0,
      `${c.name}: existing blocks must stay opacity=1 without fade-in/leaving animations: ${JSON.stringify(fadeAudit)}`);
    assert(!fadeAudit.newSyncedFadeClass && fadeAudit.newSyncedOpacity >= 0.999,
      `${c.name}: same-session setSession snapshot sync must not replay fade-in animation: ${JSON.stringify(fadeAudit)}`);
    assert(fadeAudit.bulkFadeClasses === 0 && fadeAudit.rootOpacity >= 0.999 && fadeAudit.transcriptOpacity >= 0.999,
      `${c.name}: bulk patch must not trigger full-screen fade-in or opacity dip: ${JSON.stringify(fadeAudit)}`);
    assert(fadeAudit.tailNodes === 0, `${c.name}: zero .working-tail slots after idle reconnect + send`);

    await page.close();
  }

  assert(errors.length === 0, `Initial working & no-fade test errors:\n${errors.join("\n")}`);
  console.log("initial working & no-fade test: ALL PASSED");
}

// Mobile & desktop Markdown table regression suite: reproduces the 3-col skill table
// (`技能名 | 说明 | 文件` with kebab-case `code` names and long filenames), narrow 2-col
// tables, pure-Chinese prose columns, and long unbroken paths across iPhone (393px / 360px)
// and Mac (980px), in light and dark mode.
const MOBILE_TABLE_MD = [
  "`~/.gemini/antigravity-cli/builtin/skills` 里共有 **15 个内置技能**：",
  "",
  "### 平台指南与配置管理",
  "",
  "| 技能名 | 说明 | 文件 |",
  "|---|---|---|",
  "| `antigravity-guide` | Antigravity 平台（CLI / IDE / 2.0 / SDK / 快捷键 / 自定义体系）综合指南与文档索引 | `antigravity_guide/SKILL.md` |",
  "| `agy-customizations` | Antigravity 自定义系统参考（skills、rules、plugins、hooks、MCP 的发现机制、优先级与编写指南） | `agy-customizations/SKILL.md` |",
  "| `env-task-brainstorm` | 从基准数据集与代码仓库设计长程可迭代任务与自动评分方案 | `env-task-brainstorm/SKILL.md` |",
  "",
  "### 窄两列对照",
  "",
  "| 项目 | 状态 |",
  "|---|---|",
  "| 后端 | 正常 |",
  "| 前端 | 正常 |",
  "",
  "### 纯中文说明与长路径",
  "",
  "| 标识 | 说明 | 路径 |",
  "|---|---|---|",
  "| `calendar-mcp` | 这是一段纯中文没有空格也没有英文单词的较长说明文字用来验证窄屏下不会挤压成单字竖排 | `/Users/ada/Projects/infra/apps/swarm/ios/Swarm/ChatWebHost.swift` |",
].join("\n");

async function runMobileTableTest(browser, baseUrl, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const errors = [];
  const cases = [
    { name: "table-iphone-light", platform: "ios", width: 393, height: 852, scheme: "light", narrow: true, scrolledShot: "table-iphone-light-scrolled" },
    { name: "table-iphone-dark", platform: "ios", width: 393, height: 852, scheme: "dark", narrow: true },
    { name: "table-iphone360-light", platform: "ios", width: 360, height: 780, scheme: "light", narrow: true },
    { name: "table-mac-light", platform: "mac", width: 980, height: 820, scheme: "light", narrow: false },
    { name: "table-mac-dark", platform: "mac", width: 980, height: 820, scheme: "dark", narrow: false },
  ];

  for (const c of cases) {
    const page = await browser.newPage({
      viewport: { width: c.width, height: c.height },
      colorScheme: c.scheme,
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (e) => errors.push(`${c.name}: pageerror ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error") errors.push(`${c.name}: console.error ${m.text()}`); });

    await page.goto(`${baseUrl}/index.html?demo=chat&platform=${c.platform}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(180);
    await page.evaluate((text) => {
      window.SwarmChat.receive({
        type: "setSession",
        sessionId: "mobile-table-regression",
        state: "idle",
        working: false,
        hasOlder: false,
        items: [
          { id: "u1", ord: 1, kind: "user", ts: 1763709990, text: "~/.gemini/antigravity-cli/builtin/skills 这里面有什么技能" },
          { id: "a1", ord: 2, kind: "agent", ts: 1763709995, text },
        ],
      });
    }, MOBILE_TABLE_MD);
    await page.waitForTimeout(200);
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(100);

    const m = await page.evaluate(() => {
      const wraps = [...document.querySelectorAll(".md-table-wrap")];
      const measure = (wrap) => {
        const ths = [...wrap.querySelectorAll("th")];
        const firstRowTds = [...wrap.querySelectorAll("tbody tr:first-child td")];
        const allTds = [...wrap.querySelectorAll("td")];
        const maxScroll = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
        wrap.scrollLeft = maxScroll;
        const lastTd = firstRowTds[firstRowTds.length - 1];
        const lastVisibleAtEnd = lastTd.getBoundingClientRect().right <= wrap.getBoundingClientRect().right + 2;
        const firstSticky = getComputedStyle(firstRowTds[0]).position === "sticky";
        wrap.scrollLeft = 0;
        return {
          clientW: wrap.clientWidth,
          scrollW: wrap.scrollWidth,
          overflow: wrap.scrollWidth - wrap.clientWidth,
          thHeights: ths.map((e) => Math.round(e.getBoundingClientRect().height)),
          colWidths: firstRowTds.map((e) => Math.round(e.getBoundingClientRect().width)),
          colHeights: firstRowTds.map((e) => Math.round(e.getBoundingClientRect().height)),
          maxCellOverflow: Math.max(0, ...allTds.map((e) => Math.max(0, e.scrollWidth - e.clientWidth))),
          lastVisibleAtEnd,
          firstSticky,
        };
      };
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        tables: wraps.map(measure),
      };
    });

    const shotFile = path.join(outDir, `${c.name}.png`);
    await page.screenshot({ path: shotFile });
    console.log("wrote", shotFile, JSON.stringify(m));

    if (c.scrolledShot) {
      await page.evaluate(() => {
        const w = document.querySelector(".md-table-wrap");
        w.scrollLeft = w.scrollWidth - w.clientWidth;
      });
      await page.waitForTimeout(80);
      const sFile = path.join(outDir, `${c.scrolledShot}.png`);
      await page.screenshot({ path: sFile });
      console.log("wrote", sFile);
    }

    assert(m.pageOverflow <= 0, `${c.name}: page overflows horizontally by ${m.pageOverflow}px`);
    assert(m.tables.length === 3, `${c.name}: expected 3 tables, got ${m.tables.length}`);

    const [skills, short2, cnPath] = m.tables;
    // Table 1: 技能名 | 说明 | 文件
    assert(Math.max(...skills.thHeights) <= 44, `${c.name}: skills headers wrapped vertically (${skills.thHeights})`);
    assert(skills.colWidths[0] >= 130, `${c.name}: skills col 1 squeezed (${skills.colWidths[0]}px)`);
    assert(skills.colWidths[1] >= 180, `${c.name}: skills col 2 squeezed (${skills.colWidths[1]}px)`);
    assert(skills.colWidths[2] >= 160, `${c.name}: skills col 3 squeezed (${skills.colWidths[2]}px)`);
    assert(Math.max(...skills.colHeights) <= 130, `${c.name}: skills row stretched vertically (${skills.colHeights})`);
    assert(skills.maxCellOverflow <= 1, `${c.name}: skills cell content overflows (${skills.maxCellOverflow}px)`);
    assert(skills.lastVisibleAtEnd, `${c.name}: skills col 3 clipped even after scrolling right`);
    if (c.narrow) {
      assert(!skills.firstSticky, `${c.name}: narrow mobile table should not pin col 1 sticky`);
      assert(skills.overflow > 40, `${c.name}: wide 3-col skills table should scroll horizontally on mobile (overflow=${skills.overflow})`);
      assert(skills.colWidths[1] <= 265, `${c.name}: skills description col should wrap cleanly on mobile (${skills.colWidths[1]}px)`);
    } else {
      assert(skills.overflow <= 0, `${c.name}: 3-col skills table should fit desktop without scroll (overflow=${skills.overflow})`);
    }

    // Table 2: narrow 2-col table fills 100% with zero horizontal scroll
    assert(short2.overflow <= 0, `${c.name}: short 2-col table should not scroll (overflow=${short2.overflow})`);
    assert(short2.colWidths[0] + short2.colWidths[1] >= short2.clientW - 2, `${c.name}: short 2-col table fills card width`);

    // Table 3: pure-Chinese prose + long unbroken path
    assert(Math.max(...cnPath.thHeights) <= 44, `${c.name}: cnPath headers wrapped vertically (${cnPath.thHeights})`);
    assert(cnPath.colWidths[0] >= 100, `${c.name}: cnPath col 1 squeezed (${cnPath.colWidths[0]}px)`);
    assert(cnPath.colWidths[1] >= 180, `${c.name}: cnPath pure-Chinese col 2 squeezed (${cnPath.colWidths[1]}px)`);
    assert(cnPath.colWidths[2] <= (c.narrow ? 265 : 360), `${c.name}: cnPath long path col 3 capped (${cnPath.colWidths[2]}px)`);
    assert(cnPath.maxCellOverflow <= 1, `${c.name}: cnPath cell content overflows (${cnPath.maxCellOverflow}px)`);
    assert(cnPath.lastVisibleAtEnd, `${c.name}: cnPath col 3 reachable on scroll`);

    await page.close();
  }

  assert(errors.length === 0, `Mobile table test errors:\n${errors.join("\n")}`);
  console.log("mobile table regression: ALL PASSED");
}

async function runRichArtifactsTest(browser, baseUrl, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const errors = [];

  const WIDGET_HTML = `<!DOCTYPE html>
<html>
<head>
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
</head>
<body class="bg-transparent text-[var(--foreground)] p-0 m-0">
  <div id="wrap" style="padding:12px 14px;border-radius:12px;border:1px solid var(--card-border);background:var(--card);">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;">
      <strong style="font-size:14px;">Token Throughput</strong>
      <span id="theme-readout" style="font-size:12px;color:var(--muted-foreground);">light</span>
    </div>
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;">
      <input id="workers" type="range" min="1" max="16" value="8" style="flex:1;accent-color:var(--primary);">
      <span id="val" style="font-family:ui-monospace,monospace;font-size:12px;">8 workers</span>
    </div>
    <canvas id="c" width="300" height="80" style="width:100%;height:80px;display:block;border-radius:8px;"></canvas>
  </div>
  <script>
    window.__themeEvents = 0;
    window.__stateToken = "alive-42";
    const slider = document.getElementById("workers");
    const val = document.getElementById("val");
    const readout = document.getElementById("theme-readout");
    const canvas = document.getElementById("c");
    const ctx = canvas.getContext("2d");
    function draw() {
      const isLight = document.documentElement.classList.contains("light");
      const cs = getComputedStyle(document.documentElement);
      readout.textContent = (isLight ? "light" : "dark") + " / " + window.__themeEvents;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const bars = Number(slider.value);
      const col1 = cs.getPropertyValue("--chart-1").trim() || "#007aff";
      const col2 = cs.getPropertyValue("--chart-2").trim() || "#34c759";
      for (let i = 0; i < bars; i++) {
        ctx.fillStyle = i % 2 === 0 ? col1 : col2;
        const h = 18 + ((i * 17) % 52);
        const w = Math.max(6, (canvas.width - 16) / bars - 4);
        ctx.fillRect(8 + i * (w + 4), canvas.height - h - 6, w, h);
      }
    }
    slider.addEventListener("input", () => { val.textContent = slider.value + " workers"; draw(); });
    window.addEventListener("themechange", () => { window.__themeEvents += 1; draw(); });
    draw();
  </script>
</body>
</html>`;

  const TALL_WIDGET_HTML = `<!DOCTYPE html><html><head></head><body><div style="height:1250px;padding:16px;background:var(--card);color:var(--foreground);">Tall widget content</div></body></html>`;

  const RICH_MD = [
    "## Rich Markdown & Generative UI",
    "",
    "> [!NOTE]",
    "> Standard note with `inline` code and **emphasis**.",
    "",
    "> [!TIP]",
    "> Use [implementation_plan.md](file:///Users/me/.gemini/antigravity-cli/brain/conv-rich/implementation_plan.md) or inspect [app.js](file:///Users/me/repo/apps/swarm/ios/Swarm/Web/app.js#L10-L25) and [Board #42](sidecar://swarm/swarm_board/42?channel=ui).",
    "",
    "> [!IMPORTANT]",
    "> Essential requirement for offline rendering.",
    "",
    "> [!WARNING]",
    "> Check scroll anchoring when embeds resize.",
    "",
    "> [!CAUTION]",
    "> Blocked link: [bad](javascript:alert(1)).",
    "",
    "![Architecture](/Users/me/.gemini/antigravity-cli/brain/conv-rich/arch.png)",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Coordinator] --> B[web-eng]",
    "  A --> C[swift-eng]",
    "  A --> D[backend-eng]",
    "```",
    "",
    "```mermaid",
    "sequenceDiagram",
    "  participant W as WebView",
    "  participant S as Swift",
    "  W->>S: openArtifact",
    "  S-->>W: setArtifact",
    "```",
    "",
    "```mermaid",
    "stateDiagram-v2",
    "  [*] --> Draft",
    "  Draft --> Review",
    "  Review --> Approved",
    "```",
    "",
    "```mermaid",
    "classDiagram",
    "  class Artifact {",
    "    +String name",
    "    +Bool requestFeedback",
    "  }",
    "```",
    "",
    "```mermaid",
    "erDiagram",
    "  SESSION ||--o{ ARTIFACT : produces",
    "```",
    "",
    "```mermaid",
    "xychart-beta",
    "  title \"Latency\"",
    "  x-axis [B76, B77, B78, B79]",
    "  y-axis \"ms\" 0 --> 100",
    "  bar [62, 48, 34, 22]",
    "```",
    "",
    "```mermaid",
    "this is not valid mermaid syntax ???",
    "```",
    "",
    "````carousel",
    "### Slide 1",
    "![Diagram](file:///Users/me/.gemini/antigravity-cli/brain/conv-rich/diagram.png)",
    "<!-- slide -->",
    "### Slide 2",
    "```js",
    "const ok = true;",
    "```",
    "<!-- slide -->",
    "### Slide 3",
    "| Platform | Width | Status |",
    "| --- | --- | --- |",
    "| Mac | 980px | Ready |",
    "| iPhone | 393px | Ready |",
    "````",
    "",
    '<agent-embed src="file:///Users/me/.gemini/antigravity-cli/brain/conv-rich/widget.html"></agent-embed>',
    "",
    '<agent-embed src="file:///Users/me/.gemini/antigravity-cli/brain/conv-rich/tall.html"></agent-embed>',
    "",
    '<agent-embed src="file:///Users/me/.gemini/antigravity-cli/brain/other-conv/evil.html"></agent-embed>',
  ].join("\n");

  const ARTIFACT_MD = [
    "# Implementation Plan",
    "",
    "> [!IMPORTANT]",
    "> Offline Mermaid, Alerts, Carousel, and wide tables render natively in Artifact Host mode.",
    "",
    "```mermaid",
    "graph TD",
    "  A[Chat Transcript] --> B[Artifact Card]",
    "  B --> C[ArtifactWebHost]",
    "```",
    "",
    "| Surface | Mode | Scroll | Theme |",
    "| --- | --- | --- | --- |",
    "| Mac Catalyst | Right Pane Level 2 | Document | Auto / Live |",
    "| iPhone | PhoneCoverHost | Document | Auto / Live |",
  ].join("\n");

  for (const cfg of [
    { name: "mac", platform: "mac", width: 980, height: 820 },
    { name: "iphone", platform: "ios", width: 393, height: 852 },
  ]) {
    for (const scheme of ["light", "dark"]) {
      const page = await webkitPage(browser, {
        viewport: { width: cfg.width, height: cfg.height },
        colorScheme: scheme,
        deviceScaleFactor: 2,
      });
      // Enforce 100% offline execution (block all external network requests including gstatic/CDN).
      await page.route("**/*", (route) => {
        const u = route.request().url();
        if (u.startsWith("http://127.0.0.1") || u.startsWith("data:") || u.startsWith("about:") || u.startsWith("blob:")) {
          route.continue();
        } else {
          route.abort();
        }
      });
      page.on("pageerror", (e) => errors.push(`rich-${cfg.name}-${scheme}: pageerror ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error" && !/ERR_FAILED|net::ERR_FAILED/.test(m.text())) {
          errors.push(`rich-${cfg.name}-${scheme}: console.error ${m.text()}`);
        }
      });

      await page.goto(`${baseUrl}/index.html?demo=none&platform=${cfg.platform}`, { waitUntil: "networkidle" });
      await page.evaluate(({ widgetHtml, tallHtml, richMd }) => {
        window.__swarmEmbedContent = {
          "widget.html": widgetHtml,
          "tall.html": tallHtml,
        };
        window.SwarmChat.receive({
          type: "setSession",
          sessionId: "conv-rich",
          title: "Rich Artifacts",
          state: "idle",
          working: false,
          readOnly: false,
          artifacts: [
            {
              id: "implementation_plan.md",
              name: "implementation_plan.md",
              relPath: "implementation_plan.md",
              kind: "markdown",
              userFacing: true,
              requestFeedback: true,
              approved: false,
              url: "/v1/sessions/conv-rich/brain/implementation_plan.md",
            },
            {
              id: "widget.html",
              name: "widget.html",
              relPath: "widget.html",
              kind: "html",
              userFacing: true,
              requestFeedback: false,
              approved: false,
              url: "/v1/sessions/conv-rich/brain/widget.html",
            },
          ],
          items: [
            { id: "u1", ord: 1, kind: "user", text: "Show the plan and interactive chart" },
            {
              id: "t1",
              ord: 2,
              kind: "tool",
              tool: {
                name: "write_file",
                status: "done",
                done: "Created implementation_plan.md",
                artifact: {
                  name: "implementation_plan.md",
                  relPath: "implementation_plan.md",
                  kind: "markdown",
                  userFacing: true,
                  requestFeedback: true,
                  url: "/v1/sessions/conv-rich/brain/implementation_plan.md",
                },
              },
            },
            {
              id: "t2",
              ord: 3,
              kind: "tool",
              tool: {
                name: "write_file",
                status: "done",
                done: "Created widget.html",
                args: JSON.stringify({
                  Path: "/Users/me/.gemini/antigravity-cli/brain/conv-rich/widget.html",
                  ArtifactMetadata: { UserFacing: true, RequestFeedback: false, Summary: "Widget" },
                }),
              },
            },
            { id: "a1", ord: 4, kind: "agent", text: richMd },
          ],
        });
      }, { widgetHtml: WIDGET_HTML, tallHtml: TALL_WIDGET_HTML, richMd: RICH_MD });

      // Wait for offline Mermaid lazy load + SVG render + iframe ResizeObserver height sync
      await page.waitForFunction(() => {
        const rendered = document.querySelectorAll(".md-mermaid.is-rendered svg").length;
        const frames = Array.from(document.querySelectorAll("iframe.agent-embed-frame"));
        const sized = frames.length === 2 && frames.every((f) => parseFloat(f.style.height || "0") >= 48);
        return rendered === 6 && sized;
      }, null, { timeout: 12000 });
      await page.waitForTimeout(200);

      const audit = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const alerts = ["note", "tip", "important", "warning", "caution"].map(
          (k) => document.querySelectorAll(`.md-alert-${k}`).length
        );
        const mermaidSvgs = Array.from(document.querySelectorAll(".md-mermaid.is-rendered svg")).map((svg) => {
          const r = svg.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height) };
        });
        const mermaidFallbacks = document.querySelectorAll(".md-mermaid:not(.is-rendered) .md-mermaid-fallback").length;
        const strayMermaid = Array.from(document.body.children).filter((el) => /^d?swarm-mmd-/.test(el.id)).length;
        const carousel = document.querySelector(".md-carousel");
        const carouselPos = carousel ? getComputedStyle(carousel).position : "";
        const slideCount = document.querySelectorAll(".md-carousel-slide").length;
        const brainImgs = Array.from(document.querySelectorAll("img[data-md-img]")).map((im) => im.getAttribute("src"));
        const artifactCards = Array.from(document.querySelectorAll(".artifact-card")).map((c) => ({
          name: c.querySelector(".artifact-card-name")?.textContent || "",
          hasReview: Boolean(c.querySelector(".artifact-card-review")),
          text: c.textContent || "",
        }));
        const embeds = Array.from(document.querySelectorAll(".agent-embed")).map((w) => {
          const f = w.querySelector("iframe");
          return {
            path: w.dataset.embedPath,
            sandbox: f?.getAttribute("sandbox") || "",
            height: parseFloat(f?.style.height || "0"),
            scrolling: f?.getAttribute("scrolling") || "",
            hasCsp: (f?.srcdoc || "").includes("https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"),
            hasVars: (f?.srcdoc || "").includes("--chart-6"),
          };
        });
        const badLinks = document.querySelectorAll('a[href^="javascript:"]').length;
        return { overflow, alerts, mermaidSvgs, mermaidFallbacks, strayMermaid, carouselPos, slideCount, brainImgs, artifactCards, embeds, badLinks };
      });

      assert(!audit.overflow, `rich-${cfg.name}-${scheme}: horizontal overflow`);
      assert(audit.alerts.every((n) => n === 1), `rich-${cfg.name}-${scheme}: alerts=${JSON.stringify(audit.alerts)}`);
      assert(audit.mermaidSvgs.length === 6, `rich-${cfg.name}-${scheme}: expected 6 rendered mermaid svgs, got ${audit.mermaidSvgs.length}`);
      assert(audit.mermaidSvgs.every((s) => s.w > 20 && s.h > 20), `rich-${cfg.name}-${scheme}: zero-size mermaid svg ${JSON.stringify(audit.mermaidSvgs)}`);
      assert(audit.mermaidFallbacks === 1, `rich-${cfg.name}-${scheme}: expected 1 invalid mermaid fallback`);
      assert(audit.strayMermaid === 0, `rich-${cfg.name}-${scheme}: stray mermaid nodes on body`);
      assert(audit.carouselPos === "relative", `rich-${cfg.name}-${scheme}: carousel position=${audit.carouselPos}`);
      assert(audit.slideCount === 3, `rich-${cfg.name}-${scheme}: slideCount=${audit.slideCount}`);
      assert(
        audit.brainImgs.includes("swarm://api/v1/sessions/conv-rich/brain/arch.png") &&
        audit.brainImgs.includes("swarm://api/v1/sessions/conv-rich/brain/diagram.png"),
        `rich-${cfg.name}-${scheme}: brainImgs=${JSON.stringify(audit.brainImgs)}`
      );
      assert(audit.artifactCards.length === 2, `rich-${cfg.name}-${scheme}: expected 2 artifact cards, got ${audit.artifactCards.length}`);
      assert(audit.artifactCards[0].name === "implementation_plan.md" && audit.artifactCards[0].hasReview, "plan card should show Review");
      assert(audit.artifactCards[1].name === "widget.html" && !audit.artifactCards[1].hasReview, "widget card should not show Review");
      assert(audit.artifactCards.every((c) => !/[·|｜]/.test(c.text)), "artifact card must not use forbidden separators");
      assert(audit.embeds.length === 2, `rich-${cfg.name}-${scheme}: expected 2 valid embeds (cross-session evil.html blocked), got ${audit.embeds.length}`);
      assert(audit.embeds.every((e) => e.sandbox === "allow-scripts" && e.hasCsp && e.hasVars), `embed sandbox/csp/vars invalid: ${JSON.stringify(audit.embeds)}`);
      assert(audit.embeds[0].height >= 80 && audit.embeds[0].height <= 450, `compact widget height unexpected: ${audit.embeds[0].height}`);
      assert(audit.embeds[1].height === 800 && audit.embeds[1].scrolling === "auto", `tall widget must cap at 800px with scrolling=auto: ${JSON.stringify(audit.embeds[1])}`);
      assert(audit.badLinks === 0, "javascript: link must be stripped");

      // Test interactive clicks + bridge messages + live approval patch + carousel nav + theme sync
      if (cfg.name === "mac" && scheme === "light") {
        await page.evaluate(() => {
          window.__swarmSent = [];
          document.querySelector(".artifact-card").click();
          document.querySelector("a.md-link-artifact").click();
          document.querySelector("a.md-link-file").click();
          document.querySelector("a.md-link-swarm").click();
          document.querySelector(".agent-embed .embed-expand-btn").click();
          document.querySelector("img[data-md-img]").click();
          document.querySelector('.md-carousel [data-carousel-dir="1"]').click();
        });
        // The picked slide stays current through the glide (it used to fall back to 0 for its first half).
        const glideIdx = await page.evaluate(() => new Promise((done) => {
          const seen = [];
          const t0 = performance.now();
          const tick = () => {
            seen.push(document.querySelector(".md-carousel").dataset.carouselIdx);
            if (performance.now() - t0 < 350) requestAnimationFrame(tick); else done(seen);
          };
          tick();
        }));
        assert(glideIdx.every((i) => i === "1"), `the carousel's index stays on the picked slide while it glides: ${glideIdx.join(",")}`);

        const sent = await page.evaluate(() => window.__swarmSent);
        assert(sent.some((m) => m.action === "openArtifact" && m.sessionId === "conv-rich" && m.relPath === "implementation_plan.md"), "artifact card bridge");
        assert(sent.some((m) => m.action === "openFileLink" && m.path.endsWith("app.js") && m.lineStart === 10 && m.lineEnd === 25), "file link bridge");
        assert(sent.some((m) => m.action === "openSwarmPane" && m.target === "board" && m.seq === 42 && m.channel === "ui"), "swarm sidecar bridge");
        assert(sent.some((m) => m.action === "openArtifact" && m.relPath === "widget.html"), "embed expand bridge");
        assert(sent.some((m) => m.action === "previewImage" && m.urls.some((u) => u.includes("arch.png"))), "brain image preview bridge");

        const carouselIdx = await page.evaluate(() => document.querySelector(".md-carousel")?.dataset.carouselIdx);
        assert(carouselIdx === "1", `carousel should advance to slide 1, got ${carouselIdx}`);

        // Approve artifact via patch -> Review disappears immediately
        await page.evaluate(() => {
          window.SwarmChat.receive({
            type: "patch",
            sessionId: "conv-rich",
            artifacts: [
              { id: "implementation_plan.md", name: "implementation_plan.md", relPath: "implementation_plan.md", kind: "markdown", userFacing: true, requestFeedback: true, approved: true },
            ],
          });
        });
        await page.waitForFunction(() => !document.querySelector(".artifact-card .artifact-card-review"), null, { timeout: 4000 });

        // Live theme switch -> Mermaid re-renders in dark mode
        await page.evaluate(() => window.SwarmChat.setTheme("dark"));
        await page.waitForFunction(() =>
          Array.from(document.querySelectorAll(".md-mermaid.is-rendered")).every((el) => el.dataset.mermaidTheme === "dark"),
          null,
          { timeout: 8000 }
        );
        await page.evaluate(() => window.SwarmChat.setTheme("light"));
        await page.waitForFunction(() =>
          Array.from(document.querySelectorAll(".md-mermaid.is-rendered")).every((el) => el.dataset.mermaidTheme === "light"),
          null,
          { timeout: 8000 }
        );
      }

      if (cfg.name === "mac") {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(100);
      }
      const shotPath = path.join(outDir, `rich-chat-${cfg.name}-${scheme}.png`);
      await page.screenshot({ path: shotPath });
      console.log("wrote", shotPath);
      await page.close();
    }
  }

  // Standalone Artifact Preview Host Mode (?mode=artifact): Markdown + HTML + Live Theme Sync
  for (const cfg of [
    { name: "mac", platform: "mac", width: 440, height: 820, scheme: "light" },
    { name: "mac", platform: "mac", width: 440, height: 820, scheme: "dark" },
    { name: "iphone", platform: "ios", width: 393, height: 852, scheme: "dark" },
  ]) {
    const page = await browser.newPage({
      viewport: { width: cfg.width, height: cfg.height },
      colorScheme: cfg.scheme,
      deviceScaleFactor: 2,
    });
    await page.route("**/*", (route) => {
      const u = route.request().url();
      if (u.startsWith("http://127.0.0.1") || u.startsWith("data:") || u.startsWith("about:") || u.startsWith("blob:")) {
        route.continue();
      } else {
        route.abort();
      }
    });
    page.on("pageerror", (e) => errors.push(`artifact-${cfg.name}-${cfg.scheme}: pageerror ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" && !/ERR_FAILED|net::ERR_FAILED/.test(m.text())) {
        errors.push(`artifact-${cfg.name}-${cfg.scheme}: console.error ${m.text()}`);
      }
    });

    await page.goto(`${baseUrl}/index.html?mode=artifact&platform=${cfg.platform}&theme=${cfg.scheme}`, { waitUntil: "networkidle" });
    await page.evaluate(({ md, scheme }) => {
      window.SwarmChat.receive({ type: "inset", top: 52, bottom: 72 });
      window.SwarmChat.receive({
        type: "setArtifact",
        sessionId: "conv-rich",
        relPath: "implementation_plan.md",
        name: "implementation_plan.md",
        kind: "markdown",
        content: md,
        theme: scheme,
      });
    }, { md: ARTIFACT_MD, scheme: cfg.scheme });

    await page.waitForFunction(() => document.querySelectorAll(".md-mermaid.is-rendered svg").length === 1, null, { timeout: 8000 });
    await page.waitForTimeout(150);

    const mdAudit = await page.evaluate(() => ({
      mode: document.documentElement.dataset.mode,
      dockHidden: document.getElementById("composer-dock").hidden,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      hasAlert: Boolean(document.querySelector(".md-alert-important")),
      hasTable: Boolean(document.querySelector(".md-table-wrap table")),
    }));
    assert(mdAudit.mode === "artifact" && mdAudit.dockHidden, "artifact mode must hide composer dock");
    assert(!mdAudit.overflow, `artifact-md-${cfg.name}-${cfg.scheme}: horizontal overflow`);
    assert(mdAudit.hasAlert && mdAudit.hasTable, "artifact markdown missing alert or table");

    const mdShot = path.join(outDir, `artifact-md-${cfg.name}-${cfg.scheme}.png`);
    await page.screenshot({ path: mdShot });
    console.log("wrote", mdShot);

    // Switch to standalone HTML Generative UI artifact & verify live theme sync
    await page.evaluate(({ html, scheme }) => {
      window.SwarmChat.receive({
        type: "setArtifact",
        sessionId: "conv-rich",
        relPath: "widget.html",
        name: "widget.html",
        kind: "html",
        content: html,
        theme: scheme,
      });
    }, { html: WIDGET_HTML, scheme: cfg.scheme });
    await page.waitForTimeout(250);

    const htmlAudit = await page.evaluate(() => {
      const f = document.querySelector("iframe.artifact-html-frame");
      const r = f ? f.getBoundingClientRect() : null;
      return {
        exists: Boolean(f),
        sandbox: f?.getAttribute("sandbox") || "",
        top: r ? Math.round(r.top) : -1,
        bottom: r ? Math.round(r.bottom) : -1,
        height: r ? Math.round(r.height) : 0,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    assert(
      htmlAudit.exists &&
      htmlAudit.sandbox === "allow-scripts" &&
      htmlAudit.top >= 52 &&
      htmlAudit.bottom <= cfg.height - 72 + 1 &&
      htmlAudit.height >= cfg.height - 52 - 72 - 2,
      `artifact HTML iframe must clear top/bottom insets: ${JSON.stringify(htmlAudit)}`
    );
    assert(!htmlAudit.overflow, `artifact-html-${cfg.name}-${cfg.scheme}: horizontal overflow`);

    if (cfg.name === "iphone" && cfg.scheme === "dark") {
      const htmlShot = path.join(outDir, `artifact-html-${cfg.name}-${cfg.scheme}.png`);
      await page.screenshot({ path: htmlShot });
      console.log("wrote", htmlShot);
    }

    await page.close();
  }

  assert(errors.length === 0, `Rich artifacts test errors:\n${errors.join("\n")}`);
  console.log("rich markdown, embeds & artifact host: ALL PASSED");
}

async function launchBrowser() {
  if (process.env.WEBKIT) return await playwright.webkit.launch();
  try {
    return await chromium.launch();
  } catch (_) {}
  const cacheDir = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (fs.existsSync(cacheDir)) {
    const entries = fs.readdirSync(cacheDir).sort().reverse();
    for (const dir of entries) {
      const candidates = [
        path.join(cacheDir, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
        path.join(cacheDir, dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      ];
      for (const exe of candidates) {
        if (fs.existsSync(exe)) return chromium.launch({ executablePath: exe });
      }
    }
  }
  return chromium.launch({ channel: "chrome" });
}

// update_steps: one checklist per turn, updated in place, with the live area kept below it.
// Turns that follow each other with no message of the user's between them (another agent's hidden
// message or a timer opened the next one) read like one reply: the gap between them is the gap
// between paragraphs, plus the next turn's source line (build 355). Until build 278 an empty 22 px line, left over from the time/steps/Copy row,
// made a hole between them that looked like something failed to render.
async function runTurnGapTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 393, height: 852 } });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`);
  await page.waitForFunction(() => window.SwarmChat);
  const T = 1795660000;
  const agent = (id, ord, text) => ({ id, ord, kind: "agent", ts: T + ord, text });
  const items = [{ id: "u1", ord: 1, kind: "user", ts: T, text: "go" },
    agent("a2", 2, "First turn, first paragraph."), agent("a3", 3, "First turn, second paragraph."),
    { id: "i4", ord: 4, kind: "inbox", sender: "@watcher", fromCoordinator: false, ts: T + 4, text: "progress" },
    { id: "t5", ord: 5, kind: "tool", ts: T + 5, tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: "x", status: "done" } },
    agent("a6", 6, "Second turn, first paragraph."), agent("a7", 7, "Second turn, second paragraph.")];
  await page.evaluate((m) => window.SwarmChat.receive(m), { type: "setSession", sessionId: "gap", title: "T", state: "idle", items });
  await page.waitForTimeout(300);
  const gaps = await page.evaluate(() => {
    const r = [...document.querySelectorAll(".agent-body")].map((e) => e.getBoundingClientRect());
    const src = document.querySelector(".turn-source").getBoundingClientRect();
    return { within: [r[1].top - r[0].bottom, r[3].top - r[2].bottom].map(Math.round),
      around: [src.top - r[1].bottom, r[2].top - src.bottom].map(Math.round) };
  });
  // The hidden message's turn opens with its source line: 26 px above it (matching the new-turn
  // separation) plus the 7 px the last bubble's tail takes under it, the paragraph gap below it.
  assert(gaps.within.every((g) => g === gaps.within[0]) && gaps.around[0] === 26 + 7 && gaps.around[1] === gaps.within[0],
    `paragraph gaps within turns and around the source line: ${JSON.stringify(gaps)}`);
  const waitSettled = () => page.evaluate(async () => {
    const slot = document.querySelector("[data-slot='blocks']");
    if (slot) {
      await Promise.allSettled(slot.getAnimations({ subtree: true }).map((a) => a.finished));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  // Two of the user's messages in a row cluster 4 px apart, like Messages.
  items.push({ id: "u8", ord: 8, kind: "user", ts: T + 8, text: "one" }, { id: "u9", ord: 9, kind: "user", ts: T + 9, text: "two" });
  await page.evaluate((m) => window.SwarmChat.receive(m), { type: "setSession", sessionId: "gap", title: "T", state: "idle", items });
  await waitSettled();
  const pair = await page.evaluate(() => {
    const b = [...document.querySelectorAll(".block-user")].slice(-2).map((e) => e.getBoundingClientRect());
    return Math.round(b[1].top - b[0].bottom);
  });
  assert(pair >= 2 && pair <= 6, `two messages in a row are ${pair}px apart`);
  // An agent reply 15 minutes or more after the one before it gets a centered .time-sep clock;
  // closer ones get none, and no bare left-aligned .turn-source.turn-time arc is rendered.
  assert(await page.locator(".turn-source.turn-time").count() === 0, "no bare time arc between messages a second apart");
  items.push(agent("a10", 900 + 9, "Fifteen minutes later."), agent("a11", 900 + 10, "Right after."));
  await page.evaluate((m) => window.SwarmChat.receive(m), { type: "setSession", sessionId: "gap", title: "T", state: "idle", items });
  await waitSettled();
  assert(await page.locator(".turn-source.turn-time").count() === 0, "no bare left-aligned .turn-source.turn-time arc");
  const daySeps = await page.evaluate(() => [...document.querySelectorAll(".time-sep")].map((e) => e.textContent));
  assert(daySeps.length === 2 && /\d\d:\d\d$/.test(daySeps[0]) && /^\d\d:\d\d$/.test(daySeps[1]),
    `top date+clock heading plus centered HH:MM for 15m+ gap: ${JSON.stringify(daySeps)}`);
  await page.close();
  console.log("turn gap test: PASSED");
}

async function runChecklistTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 393, height: 852 } });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`);
  await page.waitForFunction(() => window.SwarmChat);
  const T = 1795660000;
  const upd = (id, ord, list) => ({ id, ord, kind: "tool", ts: T + ord, tool: { name: "update_steps", status: "done", act: ["Update steps", "Update steps"], detail: "", steps: list.map(([status, title]) => ({ status, title })) } });
  const tool = (id, ord, status) => ({ id, ord, kind: "tool", ts: T + ord, tool: { name: "run_command", icon: "terminal", act: ["Run", "Run"], detail: `step ${id}`, status } });
  const items = [{ id: "u1", ord: 1, kind: "user", ts: T, text: "go" },
    upd("c2", 2, [["in_progress", "A"], ["pending", "B"]]), tool("t3", 3, "done")];
  const send = (state, its) => page.evaluate((m) => window.SwarmChat.receive(m), { type: "setSession", sessionId: "cl", title: "T", state, items: its });
  const look = () => page.evaluate(() => ({
    lists: document.querySelectorAll(".checklist").length,
    rows: [...document.querySelectorAll(".check-row")].map((r) => `${r.className.split(" ")[1]}:${r.querySelector(".check-title").textContent}`),
    shimmer: document.querySelectorAll(".checklist .shimmer").length,
    live: Boolean(document.querySelector(".live-area")),
    liveText: (document.querySelector(".live-capsule-text") || {}).textContent || "",
  }));
  await send("working", items);
  await page.waitForTimeout(300);
  let r = await look();
  assert(r.lists === 1 && r.shimmer === 1 && r.live, `first list: ${JSON.stringify(r)}`);
  assert(!/update.?steps/i.test(r.liveText), `update_steps showed as a live row: ${r.liveText}`);
  items.push(upd("c4", 4, [["done", "A"], ["in_progress", "B"], ["in_progress", "C"]]));
  await send("working", items);
  await page.waitForTimeout(300);
  r = await look();
  assert(r.lists === 1 && r.live && r.shimmer === 2, `second update stays one list with the live area: ${JSON.stringify(r)}`);
  assert(r.rows.join(",") === "done:A,in_progress:B,in_progress:C", `latest list shown: ${r.rows}`);
  items.push(upd("c5", 5, [["done", "A"], ["done", "B"], ["skipped", "C"]]), { id: "a6", ord: 6, kind: "agent", ts: T + 6, text: "Done." });
  await send("idle", items);
  await page.waitForTimeout(300);
  r = await look();
  assert(r.lists === 1 && !r.live && r.shimmer === 0 && r.rows.join(",") === "done:A,done:B,skipped:C", `finished turn: ${JSON.stringify(r)}`);
  await page.close();
  console.log("checklist test: PASSED");
}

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
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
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
  // `target === .agent-body`, `<hr>` divider, `<ul>` padding gutter, `.md-table-wrap` border)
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
    const hr = b.querySelector(":scope > hr");
    const p1r = p1.getBoundingClientRect();
    const ulr = ul.getBoundingClientRect();
    const hrr = hr.getBoundingClientRect();
    const gapY = (p1r.bottom + ulr.top) / 2;
    const gapX = Math.round(b.getBoundingClientRect().left + 120);
    const gapHit = document.elementFromPoint(gapX, gapY);
    const ulGutterX = Math.round(ulr.left + 4);
    const ulGutterY = Math.round(ulr.top + ulr.height / 2);
    const ulHit = document.elementFromPoint(ulGutterX, ulGutterY);
    return {
      gapX, gapY, gapIsBody: gapHit === b,
      ulGutterX, ulGutterY, ulTag: ulHit ? ulHit.tagName : "",
      hrX: Math.round(hrr.left + hrr.width / 2), hrY: Math.round(hrr.top + hrr.height / 2),
    };
  }, body);
  assert(gapPts.gapIsBody, `gap point must hit .agent-body directly to reproduce the container climb bug: ${JSON.stringify(gapPts)}`);
  const htmlMovedOnGap = await swipePoint(gapPts.gapX, gapPts.gapY);
  assert(!htmlMovedOnGap && (await quotes()).length === 0,
    `swiping blank gap on .agent-body must not transform <html> or quote whole page (htmlMoved=${htmlMovedOnGap}, quotes=${JSON.stringify(await quotes())})`);
  const htmlMovedOnHr = await swipePoint(gapPts.hrX, gapPts.hrY);
  assert(!htmlMovedOnHr && (await quotes()).length === 0,
    `swiping <hr> divider must quote nothing (quotes=${JSON.stringify(await quotes())})`);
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

// Runtime > Plugins (pages.html, page "plugins", the user 2026-12-15): one table in call order with no switches
// and nothing colored for crossing a line; a row opens its check and tools under it on wide windows and
// pushes them on the phone; the detail asks for the tool counts alone (C5: no per-call list).
async function runToolsTest(browser, baseUrl) {
  const plugin = (name, extra) => Object.assign({ name, display: name.replace("acme-", ""), version: "1.0.0", description: "", enabled: true,
    server: name.replace("acme-", ""), checkable: true, skills: [{ name: "s", description: "d" }], clis: ["c"], hooks: [], icon: false,
    check: { ts: 1796000000, ok: true, secs: 0.8, tool: "x_status", text: "ok", error: "" }, recent: [true], calls: 12, fails: 0, tools_count: 2,
    daily: [1, 2, 0, 3, 2, 2, 2] }, extra);
  const plugins = [plugin("acme-good"), plugin("acme-broken", { calls: 40, fails: 4, recent: [true, false], check: { ts: 1796000000, ok: false, secs: 45, tool: "x", text: "", error: "timed out" } }),
    plugin("acme-local", { server: null, checkable: false, check: null, calls: 0 }), plugin("acme-off", { enabled: false, calls: 0 })];
  const detail = (name) => Object.assign({}, plugins.find((p) => p.name === name), { days: 7, checks: [{ ts: 1796000000, ok: true, secs: 0.8, tool: "x", text: "ok", error: "" }],
    tools: [{ name: "x_read", calls: 10, fails: 0, p50: 1, p95: 2, tokens: 100, last: 1796000000 }, { name: "x_write", calls: 2, fails: 0, p50: 1, p95: 2, tokens: 50, last: 1796000000 }] });
  for (const vp of [{ name: "mac", platform: "mac", width: 1100, height: 720 }, { name: "iphone", platform: "ios", width: 393, height: 852 }]) {
    const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
    await page.exposeFunction("__toolsData", () => ({ plugins, details: Object.fromEntries(plugins.map((p) => [p.name, detail(p.name)])) }));
    await page.addInitScript((platform) => {
      window.__log = [];
      window.webkit = { messageHandlers: { page: { postMessage(m) {
        if (m.op === "ready") setTimeout(() => window.Page.init({ page: "plugins", tab: "plugins", theme: "light", platform, launch: {} }), 0);
        if (m.op !== "api") return;
        window.__log.push(`${m.method} ${m.path}`);
        window.__toolsData().then((d) => {
          const name = decodeURIComponent((m.path.split("/")[3] || "").split("?")[0]);
          const body = m.path === "/v1/plugins/overview" ? { plugins: d.plugins } : d.details[name];
          setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(body)), 5);
        });
      } } } };
    }, vp.platform);
    await page.goto(`${baseUrl}/pages.html`);
    await page.waitForSelector('[data-act="plugin"]');
    const order = await page.$$eval('[data-act="plugin"]', (els) => els.map((e) => e.dataset.v));
    assert(order.join() === "acme-broken,acme-good,acme-local,acme-off", `${vp.name}: plugins in call order, then local, then off: ${order}`);
    assert(!(await page.$('.sw, [data-act="toggle-tile"], .tile, .hot')), `${vp.name}: no switches, tiles or threshold colors on Plugins`);
    const fail = await page.$eval('[data-act="plugin"][data-v="acme-broken"] .fpct', (el) => el.textContent);
    assert(fail === "10%", `${vp.name}: the failed share is shown as measured: ${fail}`);
    const text = await page.evaluate(() => document.body.innerText);
    assert(!/[·|｜]/.test(text), `${vp.name}: no middle dot or bar between values`);
    await page.click('[data-act="plugin"][data-v="acme-good"]');
    if (vp.name === "mac") {
      await page.waitForSelector(".pexp table.tools, .pexp .trow");
      assert(await page.$eval("#detail", (el) => getComputedStyle(el).display === "none"), "mac: the row opens in place, no detail column");
      const asked = await page.evaluate(() => window.__log.filter((l) => l.includes("acme-good")));
      assert(asked.length && asked.every((l) => l === "GET /v1/plugins/acme-good?days=7"), `mac: the detail asks only for the counts: ${asked}`);
      await page.click('[data-act="plugin"][data-v="acme-good"]');
      await page.waitForTimeout(100);
      assert(!(await page.$(".pexp")), "mac: a second click closes the row");
    } else {
      await page.waitForSelector("table.tools, .trow");
      const asked = await page.evaluate(() => window.__log.filter((l) => l.includes("acme-good")));
      assert(asked.length && asked.every((l) => l === "GET /v1/plugins/acme-good?days=7"), `iphone: the detail asks only for the counts: ${asked}`);
    }
    assert(!(await page.$('.call, [data-act="tool"]')), `${vp.name}: no call list and no tool filter`);
    await page.close();
  }
  console.log("tools test: PASSED");
}

// Runtime > Settings:
// the old "repos" tab opens Settings; a failed clone says git's own reason; adding a repository writes the whole
// file once over the version read; a refused write reads the file again; a field is written on Enter; a plugin
// the environment lists is switched in the file, the others through the runner.
async function runEnvironmentTest(browser, baseUrl) {
  for (const vp of [{ name: "mac", platform: "mac", width: 1100, height: 720 }, { name: "iphone", platform: "ios", width: 393, height: 852 }]) {
    const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
    await page.addInitScript((platform) => {
      window.__log = []; window.__puts = []; window.__refuse = false;
      window.__env = { name: "environment", version: 3, updated: 1796000000000, by: "app", body: { machine: "cloud",
        egress: { outbounds: ["Agentix Egress exit-a"], mode: "fixed" }, accounts: [{ id: "claude-code", slot: "claude-code", engine: "claude-code", ui_name: "Claude Code 1", email: "a@b.c", auth: { op_item: "Claude setup-token a" } }],
        plugins: [{ name: "acme-infra", enabled: false }],
        repos: [{ name: "infra", url: "https://github.com/example/repo", branch: "main" }, { name: "gone", url: "https://github.com/example/gone" }] } };
      const status = { applied_version: 3, secrets: { "claude:claude-code": { state: "error", error: "[ERROR] 2026/12/03 21:40:01 could not read secret 'op://Automation/Claude setup-token a/credential': could not find item Claude setup-token a in vault Automation" } }, repos: { infra: { state: "cloned", head: "ca200937" },
        gone: { state: "error", error: "git clone https://github.com/example/gone\nremote: Repository not found.\nfatal: repository not found" } } };
      window.webkit = { messageHandlers: { page: { postMessage(m) {
        if (m.op === "ready") setTimeout(() => window.Page.init({ page: "plugins", tab: "settings", theme: "light", platform, launch: {} }), 0);
        if (m.op !== "api") return;
        window.__log.push(`${m.method} ${m.path}`);
        let code = 200, body;
        if (m.path === "/v1/configs/environment/status") body = { old: { applied_version: 1, reported_at: 1 }, cloud: status };
        else if (m.path === "/v1/configs/environment" && m.method === "PUT") {
          window.__puts.push(m.body);
          if (window.__refuse || m.body.version !== window.__env.version) { code = 409; body = { error: "environment is at version 9" }; }
          else body = window.__env = Object.assign({}, window.__env, { version: window.__env.version + 1, body: m.body.body });
        } else if (m.path === "/v1/configs/environment") body = window.__env;
        else if (m.path === "/v1/plugins/overview") body = { plugins: ["acme-infra", "acme-mac"].map((name) => ({ name, display: name, version: "1", enabled: true, server: "s", checkable: true, skills: [], clis: [], hooks: [], icon: false, check: null, recent: [], calls: 0, fails: 0, tools_count: 0 })) };
        else if (m.path.startsWith("/v1/plugins/") && m.method === "POST") body = { plugin: { enabled: m.body.enabled } };
        else { code = 404; body = { error: "no" }; }
        setTimeout(() => window.Page.reply(m.id, code, JSON.stringify(body)), 5);
      } } } };
    }, vp.platform);
    await page.goto(`${baseUrl}/pages.html`);
    await page.waitForSelector('[data-act="field"][data-v="machine"]');
    await page.waitForFunction(() => document.querySelector("#list").innerText.includes("Repository not found"), null, { timeout: 3000 }).catch(() => {});
    const set = await page.evaluate(() => document.querySelector("#list").innerText);
    assert(set.includes("Repository not found"), `${vp.name}: the old Repositories tab opens Settings, where a failed clone shows git's reason`);
    if (vp.name === "mac") assert(await page.$eval("#detail", (el) => getComputedStyle(el).display === "none"), "mac: Settings has no detail column");
    assert(set.includes("Claude Code 1") && set.includes("Agentix Egress exit-a"), `${vp.name}: Settings lists the Claude accounts and the exits`);
    assert(set.includes("Not in 1Password") && !set.includes("op://"), `${vp.name}: a secret 1Password lacks reads "Not in 1Password", not op's message`);
    const line = await page.$eval(".envline", (el) => el.textContent);
    assert(line === "Up to date on cloud", `${vp.name}: the status of the machine the file names, got "${line}"`);
    assert(!/[·|｜]/.test(set), `${vp.name}: no middle dot or bar between values`);
    // Edit shows a remove button on each repository.
    await page.click('[data-act="repos-edit"]');
    assert((await page.$$('[data-act="del-repo"]')).length === 2, `${vp.name}: Edit puts a remove button on each repository`);
    await page.click('[data-act="repos-edit"]');
    // Add: one PUT of the whole file over the version read.
    await page.evaluate(() => window.Page.command("new"));
    await page.fill("#repoin", "example/newrepo");
    await page.press("#repoin", "Enter");
    await page.waitForFunction(() => document.querySelector("#list").innerText.includes("newrepo"));
    await page.waitForTimeout(100);
    const put = await page.evaluate(() => window.__puts[0]);
    assert(put && put.version === 3 && put.body.repos.length === 3 && put.body.repos[2].url === "https://github.com/example/newrepo" && put.body.repos[2].name === "newrepo" && put.body.machine === "cloud",
      `${vp.name}: adding writes the whole file once over version 3: ${JSON.stringify(put)}`);
    // A refused write takes the change back and reads the file again.
    await page.evaluate(() => { window.__refuse = true; window.__log.length = 0; window.Page.command("new"); });
    await page.fill("#repoin", "https://github.com/example/other.git");
    await page.press("#repoin", "Enter");
    await page.waitForFunction(() => window.__log.includes("GET /v1/configs/environment/status"));
    await page.waitForFunction(() => !/\bother\b/.test(document.querySelector("#list").innerText), null, { timeout: 2000 }).catch(() => {});
    const after = await page.evaluate(() => ({ log: window.__log.slice(), shown: /\bother\b/.test(document.querySelector("#list").innerText) }));
    assert(!after.shown && after.log.includes("GET /v1/configs/environment"), `${vp.name}: a refused write is taken back and read again: ${JSON.stringify(after)}`);
    // A field is written on Enter.
    await page.evaluate(() => { window.__refuse = false; window.__puts.length = 0; });
    await page.click('[data-act="field"][data-v="machine"]');
    await page.fill("#fieldin", "cloud-2");
    await page.press("#fieldin", "Enter");
    await page.waitForTimeout(100);
    const put2 = await page.evaluate(() => window.__puts[0]);
    assert(put2 && put2.body.machine === "cloud-2" && put2.body.repos.length === 3, `${vp.name}: a field writes the file with the change: ${JSON.stringify(put2)}`);
    // Plugin switches: the environment's in the file, the rest through the runner.
    const sw = (n) => `[data-act="toggle-tile"][data-v="${n}"]`;
    await page.waitForSelector(sw("acme-infra"));
    assert(await page.$eval(sw("acme-infra"), (el) => !el.classList.contains("on")), `${vp.name}: a plugin the environment switched off shows off`);
    await page.evaluate(() => { window.__log.length = 0; window.__puts.length = 0; });
    await page.click(sw("acme-infra"));
    assert(await page.$eval(sw("acme-infra"), (el) => el.classList.contains("on")), `${vp.name}: the switch turns on in the same frame`);
    await page.waitForTimeout(150);
    const put3 = await page.evaluate(() => ({ log: window.__log.slice(), put: window.__puts[0] }));
    assert(put3.log.length === 1 && put3.log[0] === "PUT /v1/configs/environment" && put3.put.body.plugins[0].enabled === true && put3.put.body.repos.length === 3,
      `${vp.name}: an environment plugin's switch writes the file once and reloads nothing: ${JSON.stringify(put3)}`);
    await page.evaluate(() => { window.__log.length = 0; });
    await page.click(sw("acme-mac"));
    await page.waitForTimeout(150);
    const post = await page.evaluate(() => window.__log.slice());
    assert(post.length === 1 && post[0] === "POST /v1/plugins/acme-mac", `${vp.name}: a plugin the environment does not list is switched through the runner: ${post}`);
    await page.close();
  }
  console.log("environment test: PASSED");
}

// Runtime > Usage and Processes: one tile per account; each agent's share of the metered cost,
// the first twelve as bars and the rest folded into one row that opens in place; Today asks for one day. Processes:
// the machine's tiles, memory by kind, a kind opens to its processes, and a chip per machine when there are several.
async function runRuntimeTest(browser, baseUrl) {
  const agents = Array.from({ length: 15 }, (_, i) => ({ id: `s${i}`, name: `Agent ${i}`, engine: ["claude", "antigravity", "codex"][i % 3],
    cost: 100 - i * 5, plugins: i ? [] : [["acme-agentix", 30], ["acme-fleet", 4]], calls: i ? 0 : 34 }));
  const gib = 1 << 30;
  const machine = (name, n) => ({ machine: name, cpus: 8, load: [4.5, 4, 3.5], memory: { total: 64 * gib, available: 32 * gib, swap_total: 2 * gib, swap_free: gib },
    disk: { total: 500 * gib, used: 400 * gib }, groups: [
      { kind: "runner", count: 1, rss: 4 * gib, cpu: 50, items: [{ name: "Agentix runner", detail: "", count: 1, rss: 4 * gib, cpu: 50, age: 7200 }] },
      { kind: "mcp", count: n, rss: 3 * gib, cpu: 0, items: [{ name: "Notion", detail: "", count: n, rss: 3 * gib, cpu: 0, age: 86400 }] },
    ] });
  for (const vp of [{ name: "mac", platform: "mac", width: 1100, height: 720 }, { name: "iphone", platform: "ios", width: 393, height: 852 }]) {
    const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
    await page.exposeFunction("__rtData", () => ({ agents, procs: { machines: [machine("cloud", 48), machine("mac", 3)] } }));
    await page.addInitScript((platform) => {
      window.__log = [];
      window.webkit = { messageHandlers: { page: { postMessage(m) {
        if (m.op === "ready") setTimeout(() => window.Page.init({ page: "plugins", tab: "usage", theme: "light", platform, launch: {} }), 0);
        if (m.op !== "api") return;
        window.__log.push(`${m.method} ${m.path}`);
        window.__rtData().then((d) => {
          let body = { error: "no" }, code = 200;
          if (m.path === "/v1/usage") body = { accounts: [
            { name: "Claude", kind: "claude", limits: [{ id: "w", title: "Week", remaining: 0.26, reset: 1796000000, key: true }, { id: "f", title: "Fable, Week", remaining: 0.69, key: true }] },
            { name: "Antigravity", kind: "antigravity", limits: [{ id: "g", title: "Gemini, Week", remaining: 0.79, key: true }] }] };
          else if (m.path.startsWith("/v1/usage/agents")) body = { days: Number(m.path.split("=")[1]), agents: d.agents };
          else if (m.path === "/v1/processes") body = d.procs;
          else if (m.path === "/v1/plugins/overview") body = { plugins: [] };
          else code = 404;
          setTimeout(() => window.Page.reply(m.id, code, JSON.stringify(body)), 5);
        });
      } } } };
    }, vp.platform);
    await page.goto(`${baseUrl}/pages.html`);
    await page.waitForSelector(".atile .av");
    await page.waitForSelector(".ustack");
    assert((await page.$$(".atiles .atile")).length === 2, `${vp.name}: one tile per account`);
    const low = await page.$eval(".atile .av", (el) => el.textContent);
    assert(low === "26%left", `${vp.name}: an account's tile leads with its lowest limit: ${low}`);
    const rowSel = vp.name === "mac" ? ".utab tbody tr" : ".ulist .uq.agent";
    const rows = await page.$$eval(rowSel, (els) => els.map((e) => e.innerText));
    assert(rows.length === 13 && /3 other agents/.test(rows[12]), `${vp.name}: twelve agents and one row for the rest: ${rows.length} ${rows[12]}`);
    const sum = await page.$$eval(".ulegend span", (els) => els.map((e) => e.textContent));
    assert(sum.length === 3, `${vp.name}: the split names each engine: ${sum}`);
    await page.click('[data-act="usage-all"]');
    assert((await page.$$(rowSel)).length === 15, `${vp.name}: the rest opens in place`);
    await page.click('[data-act="usage-days"][data-v="1"]');
    await page.waitForFunction(() => window.__log.includes("GET /v1/usage/agents?days=1"));
    const text = await page.evaluate(() => document.body.innerText);
    assert(!/[·|｜]/.test(text), `${vp.name}: no middle dot or bar between values`);
    // Processes.
    await page.evaluate(() => window.Page.setTab("processes"));
    await page.waitForSelector('[data-act="proc-machine"]');
    const tiles = await page.$$eval(".atiles .atile .an", (els) => els.map((e) => e.textContent));
    assert(tiles.join() === "Memory,Swap,Load,Disk", `${vp.name}: the machine's tiles: ${tiles}`);
    assert((await page.$$('[data-act="proc-group"]')).length === 2, `${vp.name}: a row per kind`);
    await page.click('[data-act="proc-group"][data-v="mcp"]');
    const item = await page.$eval(".pitems .pitem", (el) => el.innerText);
    assert(/Notion/.test(item) && /×48/.test(item), `${vp.name}: a kind opens to its processes: ${item}`);
    await page.click('[data-act="proc-machine"][data-v="mac"]');
    const head = await page.$eval(".ehead span", (el) => el.textContent);
    assert(head === "mac", `${vp.name}: a machine chip shows that machine: ${head}`);
    const ptext = await page.evaluate(() => document.body.innerText);
    assert(!/[·|｜]/.test(ptext), `${vp.name}: no middle dot or bar between values on Processes`);
    await page.close();
  }
  console.log("runtime test: PASSED");
}

// Channels page (channels.html): All Channels is the default, lights and names everyone, fits the whole
// graph inside the card and runs every channel's posts; picking a channel fades the rest; switching
// the time range (24h / 3d / 7d / 30d) refetches /api/channels?hours=<N>, updates the channel list
// and heading, excludes older loaded posts from the graph, falls back to All Channels if the picked
// channel leaves the window, persists across visits, and fits on Mac and iPhone without overlap.
async function runChannelsTest(browser, baseUrl, outDir) {
  const now = 1796000000000;
  const HOUR = 3600 * 1000;
  const names = Array.from({ length: 40 }, (_, i) => `agent-${i}`);
  const dayNames = names.slice(0, 12); // active within 24h
  const allChannels = [
    { name: "alpha", last: now - 3000, recent24: 3, recent72: 3, recent720: 3, agents: ["agent-0", "agent-1", "agent-2"] },
    { name: "beta", last: now - 5000, recent24: 2, recent72: 2, recent720: 2, agents: ["agent-3", "agent-4"] },
    { name: "gamma", last: now - 48 * HOUR, recent24: 0, recent72: 1, recent720: 1, agents: ["agent-38", "agent-39"] },
    { name: "archive", last: now - 240 * HOUR, recent24: 0, recent72: 0, recent720: 1, agents: ["old-a", "old-b"] },
  ];
  const links24 = dayNames.slice(1).map((n, i) => ({ a: dayNames[i % 4], b: n, n: 1 + (i % 3), last: now - 3000, channels: [i % 2 ? "beta" : "alpha"] }));
  const links72 = names.slice(1).map((n, i) => ({ a: names[i % 7], b: n, n: 1 + (i % 3), last: i < 11 ? now - 3000 : now - 48 * HOUR, channels: [i >= 37 ? "gamma" : i % 2 ? "beta" : "alpha"] }));
  const links720 = links72.concat([{ a: "old-a", b: "old-b", n: 2, last: now - 240 * HOUR, channels: ["archive"] }]);
  const posts = [
    { seq: 1, channel: "archive", sender: "old-a", to: ["old-b"], title: "old1", text: "@old-b from 10 days ago", ts: now - 240 * HOUR },
    { seq: 2, channel: "gamma", sender: "agent-38", to: ["agent-39"], title: "g1", text: "@agent-39 from 2 days ago", ts: now - 48 * HOUR },
    { seq: 3, channel: "beta", sender: "agent-3", to: ["agent-4"], title: "b1", text: "@agent-4 hi", ts: now - 5000 },
    { seq: 4, channel: "alpha", sender: "agent-0", to: ["agent-1"], title: "a1", text: "@agent-1 go", ts: now - 4000 },
    { seq: 5, channel: "alpha", sender: "agent-1", to: ["agent-2"], title: "a2", text: "@agent-2 go", ts: now - 3000 },
  ];
  const userPosts = [
    { seq: 6, channel: "alpha", sender: "user", to: ["agent-0"], title: "", text: "按方案 1 改吧", ts: now - 2000 },
  ];
  const channelsFor = (hours, withUser = false) => {
    const chs = allChannels.map((c) => ({
      name: c.name, posts: c.recent720 + (withUser && c.name === "alpha" ? 1 : 0), last: c.last,
      agents: withUser && c.name === "alpha" ? c.agents.concat(["user"]) : c.agents,
      recent: (hours <= 24 ? c.recent24 : hours <= 168 ? c.recent72 : c.recent720) + (withUser && c.name === "alpha" ? 1 : 0),
    }));
    const baseLinks = hours <= 24 ? links24 : hours <= 168 ? links72 : links720;
    const links = withUser ? baseLinks.concat([{ a: "agent-0", b: "user", n: 1, last: now - 2000, channels: ["alpha"] }]) : baseLinks;
    const baseNames = hours <= 24 ? dayNames : hours <= 168 ? names : names.concat(["old-a", "old-b"]);
    const activeNames = withUser ? baseNames.concat(["user"]) : baseNames;
    return { now, channels: chs, links, active: activeNames.map((n, i) => ({ name: n, posts: 1 + (i % 5), last: now - 3000 })) };
  };
  const openChannels = async (vp, opts = {}) => {
    const page = await browser.newPage({ viewport: vp });
    page.on("pageerror", (e) => { throw e; });
    await page.exposeFunction("__channelsData", (pathStr) => {
      const u = new URL(pathStr, "http://x");
      const withUser = u.searchParams.get("person") === "1" || u.searchParams.get("user") === "1";
      if (pathStr.startsWith("/api/agents")) return [];
      if (pathStr.startsWith("/api/channels")) return channelsFor(Number(u.searchParams.get("hours") || 72), withUser);
      const ch = u.searchParams.get("channel");
      const since = Number(u.searchParams.get("since") || 0);
      const pool = withUser ? posts.concat(userPosts) : posts;
      return pool.filter((p) => (!ch || p.channel === ch) && p.seq > since);
    });
    await page.addInitScript((init) => {
      if (init.clearStorage && !sessionStorage.getItem("__ch_cleared")) {
        sessionStorage.setItem("__ch_cleared", "1");
        localStorage.removeItem("channels.graph");
      }
      window.__sent = []; window.__paths = [];
      window.webkit = { messageHandlers: { page: { postMessage(m) {
        window.__sent.push(m);
        if (m.op === "ready") setTimeout(() => window.Page.init({ theme: init.theme || "light", platform: init.platform || "mac", launch: {} }), 0);
        if (m.op === "looks") {
          const out = {};
          for (const id of m.ids) out[id] = { name: id, shape: "blob", color: "#34C759", known: true };
          setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(out)), 1);
        }
        if (m.op !== "api") return;
        window.__paths.push(m.path);
        window.__channelsData(m.path).then((body) => {
          setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(body)), 1);
        });
      } } } };
    }, opts);
    await page.goto(`${baseUrl}/channels.html`);
    await page.waitForSelector(".post");
    await page.waitForTimeout(300);
    return page;
  };

  const page = await openChannels({ width: 1100, height: 720 }, { theme: "light", platform: "mac", clearStorage: true });
  const state = () => page.evaluate(() => {
    const g = document.querySelector("#graph").getBoundingClientRect();
    const nodes = [...document.querySelectorAll(".node")];
    const ids = nodes.map((n) => n.dataset.id);
    const outside = nodes.filter((n) => { const b = n.querySelector(".mk").getBoundingClientRect(); return b.left < g.left || b.right > g.right || b.top < g.top || b.bottom > g.bottom; }).length;
    const sel = [...window.__sent].reverse().find((m) => m.op === "channels");
    const activeRange = document.querySelector("#grange button.on");
    return {
      nodes: nodes.length, ids, out: nodes.filter((n) => n.classList.contains("out")).length, outside,
      posts: document.querySelectorAll(".post").length, senderSpans: document.querySelectorAll(".post .hd > .member-ref").length,
      tags: document.querySelectorAll(".post .hd .chn").length, msgs: new Set([...document.querySelectorAll("#seqsvg .msg")].map((m) => m.dataset.seq)).size,
      lanes: document.querySelectorAll("#lanes .lane").length, list: [...document.querySelectorAll("#chlist .ch")].map((c) => c.dataset.ch),
      head: document.querySelector("#chlist .chhead")?.textContent,
      range: activeRange ? Number(activeRange.dataset.hours) : null,
      selected: sel && sel.selected,
      paths: window.__paths.slice(),
    };
  });
  // The graph's names: capped per viewport among the marks in
  // view, never touching each other; the graph's badges show alongside the lanes and chips.
  const graphNames = (pg) => pg.evaluate(() => {
    const g = document.querySelector("#graph"), gr = g.getBoundingClientRect();
    const cap = Math.max(12, Math.min(28, Math.round((g.clientWidth * g.clientHeight) / 10000)));
    const shown = [...document.querySelectorAll(".node.in:not(.nm-hide) .nm")];
    const rects = shown.map((e) => e.getBoundingClientRect());
    let overlaps = 0;
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps++;
    }
    const offscreen = shown.filter((e) => {
      const r = e.closest(".node").querySelector(".mk").getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
      return x < gr.left - 4 || x > gr.right + 4 || y < gr.top - 4 || y > gr.bottom + 4;
    }).length;
    return {
      cap, shown: shown.length, overlaps, offscreen, ids: shown.map((e) => e.closest(".node").dataset.id),
      marks: document.querySelectorAll("#nodes svg.badge").length,
      discs: document.querySelectorAll("#nodes svg.badge .badge-bg").length,
      others: document.querySelectorAll("#lanes svg.badge, .post .member-ref svg.badge").length,
    };
  });
  const checkNames = (nm, what) => {
    assert(nm.shown > 0 && nm.shown <= nm.cap, `channels: ${what}: 1 to ${nm.cap} names show: ${JSON.stringify(nm)}`);
    assert(nm.overlaps === 0, `channels: ${what}: no two names touch: ${JSON.stringify(nm)}`);
    assert(nm.offscreen === 0, `channels: ${what}: only marks in view are named: ${JSON.stringify(nm)}`);
    assert(nm.marks > 0 && nm.discs === nm.marks, `channels: ${what}: graph badges keep their discs: ${JSON.stringify(nm)}`);
  };

  // Three panels: the channel list and the sequence diagram on top, the graph and the posts below.
  // A range or filter change runs three bridged fetches and then a 300 ms glide: poll for the state
  // the assertions expect (bounded), instead of a fixed sleep a busy Mac can outrun.
  const settledState = async (pred, ms = 4000) => {
    const end = Date.now() + ms;
    let cur = await state();
    while (!pred(cur) && Date.now() < end) {
      await page.waitForTimeout(50);
      cur = await state();
    }
    return cur;
  };
  let st = await state();
  let nm = await graphNames(page);
  checkNames(nm, "All Channels fitted");
  assert(nm.cap === 28 && nm.shown > 18 && nm.shown < st.nodes, `channels: a Mac graph names 19–28 of its 40 agents: ${JSON.stringify(nm)}`);
  assert(nm.others > 0, `channels: the diagram's lanes and post chips draw badges too: ${JSON.stringify(nm)}`);
  // Hovering a mark whose name is hidden shows its name.
  const hidden = await page.evaluate(() => {
    const gr = document.querySelector("#graph").getBoundingClientRect();
    for (const n of document.querySelectorAll(".node.in.nm-hide")) {
      const r = n.querySelector(".mk").getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
      if (x > gr.left + 30 && x < gr.right - 30 && y > gr.top + 30 && y < gr.bottom - 60) return { id: n.dataset.id, x, y };
    }
    return null;
  });
  assert(hidden, "channels: fitted, some mark in view has its name hidden");
  await page.mouse.move(hidden.x, hidden.y);
  await page.waitForTimeout(150);
  assert(await page.evaluate((id) => !document.querySelector(`.node[data-id="${id}"]`).classList.contains("nm-hide"), hidden.id), `channels: hovering ${hidden.id} shows its name`);
  await page.mouse.move(5, 5);
  // Zoom in on the middle: still capped and apart, and agents unnamed before get their names.
  const fitIds = nm.ids;
  for (let i = 0; i < 3; i++) { await page.click('#zoom button[data-z="in"]'); await page.waitForTimeout(380); }
  await page.waitForTimeout(400);
  nm = await graphNames(page);
  checkNames(nm, "zoomed in");
  assert(nm.ids.some((id) => !fitIds.includes(id)), `channels: zooming in brings out names hidden at fit: ${JSON.stringify({ fitIds, now: nm.ids })}`);
  await page.click('#zoom button[data-z="fit"]');
  await page.waitForTimeout(500);
  nm = await graphNames(page);
  checkNames(nm, "refitted after the marks animated");
  assert(st.range === 72 && st.head === "Last 3 Days", `channels: default range is 3d (72h): ${JSON.stringify(st)}`);
  assert(st.nodes === 40 && st.out === 0, `channels: All Channels lights every in-window agent without leaking 10d-old posts: ${JSON.stringify(st)}`);
  assert(!st.ids.includes("old-a") && !st.ids.includes("old-b"), `channels: historical posts outside 72h do not leak into graph: ${st.ids}`);
  assert(st.outside === 0, `channels: All Channels fits the whole graph in the card: ${JSON.stringify(st)}`);
  assert(st.posts === 5 && st.tags === 5, `channels: All Channels shows every loaded channel's posts with their channel: ${JSON.stringify(st)}`);
  assert(st.senderSpans >= 5, `channels: each post's sender is an agent span: ${JSON.stringify(st)}`);
  assert(st.msgs === 5 && st.lanes === 9, `channels: the diagram draws each post across one lane per agent: ${JSON.stringify(st)}`);
  assert(JSON.stringify(st.list) === JSON.stringify(["", "alpha", "beta", "gamma"]), `channels: the list ranks channels by size in 3d: ${JSON.stringify(st)}`);
  assert(st.selected === "", `channels: the menu is told All Channels: ${JSON.stringify(st)}`);
  if (outDir) await page.screenshot({ path: path.join(outDir, "channels-mac-light.png") });

  await page.click('#chlist .ch[data-ch="alpha"]');
  st = await settledState((x) => x.posts === 2 && x.msgs === 2 && x.out > 30 && x.selected === "alpha");
  assert(st.posts === 2 && st.tags === 0 && st.msgs === 2 && st.out > 30 && st.selected === "alpha", `channels: picking a channel filters the posts and fades the rest: ${JSON.stringify(st)}`);

  // Pick gamma (active 2 days ago), then switch to 24h: gamma drops out, falls back to All Channels,
  // graph shrinks to 12 agents (no 2d-old or 10d-old posts leak into the graph), and refits.
  await page.click('#chlist .ch[data-ch="gamma"]');
  await page.waitForTimeout(400);
  await page.click('#grange button[data-hours="24"]');
  st = await settledState((x) => x.range === 24 && x.selected === "" && x.posts === 5 && x.nodes === 12 && x.outside === 0);
  assert(st.range === 24 && st.head === "Last 24 Hours", `channels: 24h updates heading and active button: ${JSON.stringify(st)}`);
  assert(st.paths.includes("/api/channels?hours=24"), `channels: 24h requests /api/channels?hours=24: ${st.paths}`);
  assert(JSON.stringify(st.list) === JSON.stringify(["", "alpha", "beta"]), `channels: 24h hides channels quiet for >24h: ${JSON.stringify(st.list)}`);
  assert(st.selected === "" && st.posts === 5, `channels: channel absent from 24h falls back to All Channels: ${JSON.stringify(st)}`);
  assert(st.nodes === 12 && st.out === 0 && !st.ids.includes("agent-38") && !st.ids.includes("old-a"), `channels: 24h filters graph and excludes older S.posts: ${JSON.stringify(st)}`);
  assert(st.outside === 0, `channels: 24h refits graph inside card: ${JSON.stringify(st)}`);
  if (outDir) await page.screenshot({ path: path.join(outDir, "channels-mac-24h-light.png") });

  // Switch to 30d: brings back archive channel and 10d-old agents.
  await page.click('#grange button[data-hours="720"]');
  st = await settledState((x) => x.range === 720 && x.list.includes("archive") && x.nodes === 42);
  assert(st.range === 720 && st.head === "Last 30 Days", `channels: 30d updates heading: ${JSON.stringify(st)}`);
  assert(st.paths.includes("/api/channels?hours=720"), `channels: 30d requests /api/channels?hours=720: ${st.paths}`);
  assert(st.list.includes("archive") && st.nodes === 42 && st.ids.includes("old-a"), `channels: 30d includes older active channels and agents: ${JSON.stringify(st)}`);

  // Toggle Show Me on and off: fetches with &person=1, shows person node & post, then hides again.
  await page.click("#gset");
  await page.waitForTimeout(100);
  await page.click("#g-person");
  st = await settledState((x) => x.ids.includes("user") && x.posts === 6);
  assert(st.paths.some((p) => p.includes("/api/channels?hours=720&person=1")), `channels: Show Me requests person=1: ${st.paths}`);
  assert(st.ids.includes("user") && st.posts === 6, `channels: Show Me includes person node and post: ${JSON.stringify(st)}`);
  await page.click("#g-person");
  st = await settledState((x) => !x.ids.includes("user") && x.posts === 5);
  assert(!st.ids.includes("user") && st.posts === 5, `channels: turning Show Me off hides person again: ${JSON.stringify(st)}`);
  await page.click("#gset");
  await page.waitForTimeout(100);

  // Open settings card in dark mode to verify visual layout alongside #grange.
  if (outDir) {
    await page.evaluate(() => window.Page.setTheme("dark"));
    await page.click("#gset");
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(outDir, "channels-mac-dark.png") });
  }

  // Persist selected range (24h) across reload.
  await page.click('#grange button[data-hours="24"]');
  await page.waitForTimeout(300);
  await page.reload();
  await page.waitForSelector(".post");
  await page.waitForTimeout(300);
  st = await state();
  assert(st.range === 24 && st.head === "Last 24 Hours" && st.paths[1] === "/api/channels?hours=24", `channels: selected time range persists in localStorage: ${JSON.stringify(st)}`);
  await page.close();

  // iPhone narrow layout (390px and 360px): #gset, #grange and #zoom sit cleanly with no overlap,
  // and #gcard stays inside #graph.
  for (const [w, h, theme, shot] of [[390, 844, "light", "channels-iphone-light.png"], [360, 780, "dark", "channels-iphone-dark.png"]]) {
    const mpage = await openChannels({ width: w, height: h }, { theme, platform: "ios", clearStorage: true });
    await mpage.click("#gset");
    await mpage.waitForTimeout(150);
    const geom = await mpage.evaluate(() => {
      const box = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
      return { graph: box("#graph"), gset: box("#gset"), grange: box("#grange"), zoom: box("#zoom"), gcard: box("#gcard") };
    });
    assert(geom.gset.right < geom.grange.left && geom.grange.right < geom.zoom.left, `channels iPhone ${w}px: controls do not overlap: ${JSON.stringify(geom)}`);
    assert(geom.grange.left >= geom.graph.left && geom.zoom.right <= geom.graph.right, `channels iPhone ${w}px: controls stay inside #graph: ${JSON.stringify(geom)}`);
    assert(geom.gcard.top >= geom.graph.top && geom.gcard.bottom <= geom.grange.top, `channels iPhone ${w}px: #gcard stays inside #graph above #grange: ${JSON.stringify(geom)}`);
    await mpage.click("#gset");
    await mpage.waitForTimeout(150);
    const mn = await graphNames(mpage);
    checkNames(mn, `iPhone ${w}px`);
    assert(mn.cap <= 14, `channels iPhone ${w}px: a narrow graph caps names at <= 14 agents: ${JSON.stringify(mn)}`);
    if (outDir) await mpage.screenshot({ path: path.join(outDir, shot) });
    await mpage.close();
  }
  console.log("channels test: PASSED");
}

// The Wiki page (pages.html): a day strip on top, the tree and the content as cards with no line
// between areas, a drag across days picks a range, every entry shows the day it was added (the user,
// 2026-12-03). Renamed from Memory, with the three instruction files (Agentix, Gemini, Claude) under
// Changes, each opening its editor, saving to its own target and showing a failed save with Revert
//.
async function runMemoryPageTest(browser, baseUrl) {
  const fx = {
    timeline: {
      pending: 0,
      days: [
        { day: "2026-11-30", size: 4000, commits: 2, added: 2, changed: 0 },
        { day: "2026-12-01", size: 4400, commits: 1, added: 1, changed: 1 },
        { day: "2026-12-02", size: 4400, commits: 0, added: 0, changed: 0 },
        { day: "2026-12-03", size: 4600, commits: 1, added: 1, changed: 0 },
      ],
      items: [
        { day: "2026-12-03", at: "2026-12-03T02:00:00Z", surface: "sidecar", path: "areas/swarm.md", kind: "new", text: "Memory page has a day strip" },
        { day: "2026-12-01", at: "2026-12-01T02:00:00Z", surface: "sidecar", path: "preferences.md", kind: "edit", old: "Reply in English", text: "Reply in Chinese" },
        { day: "2026-12-01", at: "2026-12-01T01:00:00Z", surface: "sidecar", path: "areas/swarm.md", kind: "new", text: "Agentix runs on swarmd" },
        { day: "2026-11-30", at: "2026-11-30T01:00:00Z", surface: "sidecar", path: "preferences.md", kind: "new", text: "No dividers" },
      ],
      born: {
        "preferences.md": [null, null, null, null, "2026-11-30", "2026-11-30"],
        "areas/swarm.md": [null, null, null, null, "2026-12-01", "2026-12-03"],
      },
    },
    files: [
      { path: "preferences.md", sha: "a", content: "---\nname: preferences\ndescription: How to work\n---\n- [stated] No dividers\n- [stated] Reply in Chinese, see [[swarm]]" },
      { path: "areas/swarm.md", sha: "b", content: "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Agentix runs on swarmd\n- [stated] Memory page has a day strip" },
    ],
    status: {
      now: Date.parse("2026-12-03T04:00:00Z"),
      stale: false,
      reported_at: Date.parse("2026-12-03T03:59:30Z"),
      dream_requested: 0,
      inbox: { pending: 0, oldest_at: null, sessions: [] },
      runner: {
        host: "workstation",
        model: "gemini-4-neon-medium",
        cadence: { every_n: 5, idle_s: 120, dream_hours: 168, dream_sessions: 5, auto_dream: true },
        last_pass_at: Math.floor(Date.parse("2026-12-03T03:58:00Z") / 1000),
        last_error: null,
        failing: [],
        counts_24h: { fed: 12, skipped: 19, writes: 3, errors: 0 },
        strip: Array.from({ length: 48 }, (_, i) => (i % 5 === 0 ? 0 : 1)),
        recent: [
          { at: Math.floor(Date.parse("2026-12-03T03:58:00Z") / 1000), session: "9c449566", turns: 3, outcome: "wrote", detail: "Updated topics/infra.md" },
        ],
        dream: {
          running: false,
          last_at: Math.floor(Date.parse("2026-12-01T12:00:00Z") / 1000),
          last_secs: 245,
          last_status: "ok",
          last_summary: "Consolidated 9 files and added wikilinks.",
          reviewed_since: 3,
          next_due_at: Math.floor(Date.parse("2026-12-08T12:00:00Z") / 1000),
        },
      },
    },
    instr: {
      agentix: "# Agentix\n\n- Persistent wake-ups.\n",
      principles: "---\ntrigger: always_on\n---\n\n# 核心工作原则\n\n- 先核验再动手。\n",
      gemini: "# Style\n\n- Short answers.\n",
      claude: "# Claude Code Notes\n\n- Use wt open.\n",
      "plugin-rule:extra/rules/guide.md": "---\ntrigger: always_on\n---\n\n# Plugin Guide\n",
    },
    customRules: [], // [{ key, title, path, engines, mounts, max, editable, deletable, text }]
    old: false,      // a runner from before dynamic `list`: legacy `items` map only
    failSave: null,  // a target whose next save fails
    posts: [],
  };
  const open = async (width, launch) => {
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    page.on("pageerror", (e) => { throw e; });
    await page.addInitScript((fx) => {
      window.__fx = fx; // the page's own copy: a test changes "the runner" through it
      // The page's days are Hong Kong days: pin "today" to the fixture's last day.
      const real = Date.now; const shift = Date.parse("2026-12-03T04:00:00Z") - real(); Date.now = () => real() + shift;
      const buildRulesList = () => [
        { key: "agentix", target: "agentix", title: "AGENTS.md", path: "~/AGENTS.md", engines: ["claude", "gemini"], mounts: ["~/AGENTS.md", "~/CLAUDE.md", "~/.gemini/config/plugins/acme-agentix/rules/AGENTS.md"], max: 24000, editable: true, deletable: false, text: fx.instr.agentix },
        { key: "principles", target: "principles", title: "PRINCIPLES.md", path: "~/PRINCIPLES.md", engines: ["claude", "gemini"], mounts: ["~/PRINCIPLES.md", "~/.claude/rules/principles.md", "~/.gemini/config/plugins/acme-agentix/rules/PRINCIPLES.md"], max: 24000, editable: true, deletable: false, text: fx.instr.principles },
        { key: "gemini", target: "gemini", title: ".gemini/AGENTS.md", path: "~/.gemini/AGENTS.md", engines: ["gemini"], mounts: ["~/.gemini/AGENTS.md"], max: 24000, editable: true, deletable: false, text: fx.instr.gemini },
        { key: "plugin-rule:extra/rules/guide.md", target: "plugin-rule:extra/rules/guide.md", title: "guide.md", path: "~/.gemini/config/plugins/extra/rules/guide.md", engines: ["gemini"], mounts: ["~/.gemini/config/plugins/extra/rules/guide.md"], max: 24000, editable: false, deletable: false, text: fx.instr["plugin-rule:extra/rules/guide.md"] },
        { key: "claude", target: "claude", title: "CLAUDE.md", path: "~/.claude/CLAUDE.md", engines: ["claude"], mounts: ["~/.claude/CLAUDE.md"], max: null, editable: true, deletable: false, text: fx.instr.claude },
        ...fx.customRules.map((c) => ({ ...c, target: c.key, text: fx.instr[c.key] ?? c.text })),
      ];
      window.webkit = { messageHandlers: { page: { postMessage: (m) => {
        if (m.op !== "api") return;
        if (m.path.startsWith("/v1/memory/timeline") && !fx.timeline) { setTimeout(() => window.Page.reply(m.id, 404, '{"error":"not found"}'), 1); return; }
        if (m.path.startsWith("/v1/instructions")) {
          const q = /[?&]target=([^&]+)/.exec(m.path);
          const qTarget = q ? decodeURIComponent(q[1]) : null;
          const target = m.method === "POST" ? (m.body.target || qTarget) : qTarget;
          const rec = (t) => buildRulesList().find((x) => x.key === t) || { target: t, key: t, text: fx.instr[t] || "", path: t, max: 24000 };
          if (m.method === "POST" && m.body && m.body.action === "create") {
            const name = m.body.name.endsWith(".md") ? m.body.name : `${m.body.name}.md`;
            const engines = m.body.engines || ["claude", "gemini"];
            const isClaudeOnly = engines.length === 1 && engines[0] === "claude";
            const key = isClaudeOnly ? `claude-rule:${name}` : `rule:${name}`;
            const path = isClaudeOnly ? `~/.claude/rules/${name}` : `~/.gemini/config/rules/${name}`;
            const text = isClaudeOnly ? `# ${name}\n\n` : `---\ntrigger: always_on\n---\n\n# ${name}\n\n`;
            const item = { key, target: key, title: name, path, engines, mounts: [path], max: isClaudeOnly ? null : 24000, editable: true, deletable: true, text };
            fx.instr[key] = text;
            fx.customRules.push(item);
            setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify({ item, list: buildRulesList() })), 1);
            return;
          }
          if (m.method === "DELETE") {
            fx.customRules = fx.customRules.filter((c) => c.key !== target);
            delete fx.instr[target];
            setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify({ deleted: target, list: buildRulesList() })), 1);
            return;
          }
          if (m.method === "POST") {
            window.__posts = (window.__posts || []).concat([{ path: m.path, body: m.body }]);
            if (fx.failSave === target) { setTimeout(() => window.Page.reply(m.id, 400, '{"error":"disk full"}'), 1); return; }
            fx.instr[target] = m.body.text;
            setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(rec(target))), 1);
            return;
          }
          const body = target
            ? rec(target)
            : { list: buildRulesList() };
          setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(body)), 1);
          return;
        }
        if (m.path.startsWith("/v1/memory/status")) {
          if (!fx.status) { setTimeout(() => window.Page.reply(m.id, 404, '{"error":"not found"}'), 1); return; }
          setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(fx.status)), 1);
          return;
        }
        if (m.path === "/v1/memory/dream" && m.method === "POST") {
          window.__dreamRequested = (window.__dreamRequested || 0) + 1;
          if (fx.status) fx.status.dream_requested = Date.now();
          setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify({ ok: true, requested_at: Date.now() })), 1);
          return;
        }
        if (m.path === "/v1/memory/write" && m.method === "POST") {
          window.__memWrites = (window.__memWrites || []).concat([m.body]);
          const idx = fx.files.findIndex((f) => f.path === m.body.path);
          const next = { path: m.body.path, sha: "v2", content: m.body.content };
          if (idx >= 0) fx.files[idx] = next; else fx.files.push(next);
          setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify({ file: next })), 1);
          return;
        }
        const body = m.path.startsWith("/v1/memory/timeline") ? fx.timeline : m.path.startsWith("/v1/memory/files") ? { files: fx.files } : {};
        setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(body)), 1);
      } } } };
    }, fx);
    await page.goto(`${baseUrl}/pages.html`);
    await page.evaluate((launch) => window.Page.init({ page: "memory", theme: "light", platform: "mac", launch }), launch || {});
    await page.waitForSelector(".frow");
    return page;
  };

  let page = await open(1060);
  const wide = await page.evaluate(() => {
    const cs = (sel) => getComputedStyle(document.querySelector(sel));
    return {
      top: document.querySelectorAll("#top .tday").length,
      title: document.querySelector(".tl-title").textContent,
      sub: document.querySelector(".tl-sub").textContent,
      border: cs("#detail").borderLeftWidth,
      radii: [cs("#list").borderTopLeftRadius, cs("#detail").borderTopLeftRadius, cs("#top .mcard").borderTopLeftRadius],
      rows: [...document.querySelectorAll(".frow .n")].slice(0, 9).map((n) => n.textContent),
      rowBox: [document.querySelector(".frow").getBoundingClientRect().height, getComputedStyle(document.querySelector(".frow")).columnGap],
      text: document.body.innerText,
    };
  });
  assert(wide.top === 4, `the day strip shows every day: ${wide.top}`);
  assert(wide.title === "Today" && /^1 new, 0 changed/.test(wide.sub), `the strip starts on today: ${wide.title} ${wide.sub}`);
  assert(wide.border === "0px", `no line between the tree and the content: ${wide.border}`);
  assert(wide.radii.every((r) => r === "24px"), `the three areas are cards: ${wide.radii}`);
  assert(wide.rowBox[0] === 28 && wide.rowBox[1] === "6px", `tree rows keep their own style (no class shared with Tools): ${wide.rowBox}`);
  assert(JSON.stringify(wide.rows) === JSON.stringify(["Changes", "Sidecar", "AGENTS.md", "PRINCIPLES.md", ".gemini/AGENTS.md", "guide.md", "CLAUDE.md", "Preferences", "Areas"]), `tree order: ${wide.rows}`);
  assert(!/[·|｜]/.test(wide.text), "no middle dot or bar between values");

  // Drag from Dec 1 to today: one range, three days on, counts for it.
  const pts = await page.evaluate(() => [...document.querySelectorAll(".tday .num")].map((c) => { const r = c.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }));
  await page.mouse.move(...pts[1]); await page.mouse.down(); await page.mouse.move(...pts[3], { steps: 6 }); await page.mouse.up();
  const ranged = await page.evaluate(() => ({
    title: document.querySelector(".tl-title").textContent,
    on: document.querySelectorAll(".tday.on").length,
    ends: document.querySelectorAll(".tday.end").length,
    folder: document.querySelector('.frow[data-v="areas"] .bdg').textContent,
    detail: document.querySelector(".c-title").textContent,
  }));
  assert(ranged.title === "Dec 1 – Today" && ranged.on === 3 && ranged.ends === 2, `drag picks a range: ${JSON.stringify(ranged)}`);
  assert(ranged.folder === "+2" && ranged.detail === "Dec 1 – Today", `the tree and the content follow the range: ${JSON.stringify(ranged)}`);
  assert(await page.evaluate(() => !!document.querySelector(".ent.chg del") && !!document.querySelector(".ent.chg ins")), "an edit shows what was removed and added");

  // Sidecar & Weekly Consolidation status view + Run Dream button.
  await page.click('.frow[data-v="sidecar"]');
  const sc = await page.evaluate(() => ({
    title: document.querySelector(".c-title")?.textContent,
    bars: document.querySelectorAll(".strip span").length,
    text: document.querySelector("#detail").innerText,
  }));
  assert(sc.title === "Sidecar" && sc.bars === 48 && /Weekly Consolidation/.test(sc.text) && /Updated topics\/infra\.md/.test(sc.text), `sidecar view: ${JSON.stringify(sc)}`);
  assert(!/[·|｜]/.test(sc.text), "no middle dot or bar in sidecar view");
  await page.click('[data-act="run-dream"]');
  await page.waitForFunction(() => window.__dreamRequested === 1);

  const mod = process.platform === "darwin" ? "Meta" : "Control";
  const replaceEditorText = async (p, sel, text) => {
    await p.click(sel);
    await p.keyboard.press(`${mod}+a`);
    await p.keyboard.press("Backspace");
    if (text) await p.keyboard.insertText(text);
  };

  // A file opens directly in the single-layer CodeMirror Markdown editor with gutter marks, wikilinks and auto-save.
  await page.click('.frow[data-v="preferences.md"]');
  const file = await page.evaluate(() => {
    const ed = document.querySelector("#mdtext");
    return {
      hasEditor: !!ed && ed.classList.contains("cm-content"),
      singleLayer: !document.querySelector(".md-backdrop") && !document.querySelector("textarea.md-ta") && !!document.querySelector(".mdedit .cm-editor"),
      val: ed?.value,
      stated: document.querySelectorAll("#mdtext .tok-stated").length,
      wlink: document.querySelectorAll("#mdtext .tok-wlink").length,
      chg: document.querySelectorAll("#mdtext .mline.ln-chg").length,
      linkChip: document.querySelector(".md-links .wchip")?.textContent,
    };
  });
  assert(file.hasEditor && file.singleLayer && file.stated === 2 && file.wlink === 1 && file.linkChip === "swarm", `markdown file editor: ${JSON.stringify(file)}`);
  // Clicking an outgoing [[wikilink]] chip jumps to the target file, which shows its backlink count.
  await page.click('.md-links .wchip');
  const jumped = await page.evaluate(() => ({
    title: document.querySelector(".c-title")?.textContent,
    newLines: document.querySelectorAll("#mdtext .mline.ln-new").length,
    back: document.querySelector('[data-act="backlinks"]')?.textContent,
  }));
  assert(jumped.title === "Swarm" && jumped.newLines === 2 && jumped.back === "1 backlink", `wikilink jump and backlink: ${JSON.stringify(jumped)}`);
  // Editing a memory file auto-saves via /v1/memory/write.
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Agentix runs on swarmd\n- [stated] Memory page edited live\n");
  await page.waitForFunction(() => /Saved/.test(document.querySelector("#filesavestate")?.textContent || ""), null, { timeout: 4000 });
  const mw = await page.evaluate(() => window.__memWrites || []);
  assert(mw.length === 1 && mw[0].path === "areas/swarm.md" && mw[0].content.includes("Memory page edited live"), `memory file auto-save: ${JSON.stringify(mw)}`);

  // Ground-truth rules list: each opens its real file with engine pills & mounts, switching reloads it, edits save.
  const editor = () => page.evaluate(() => {
    const ed = document.querySelector("#instrtext");
    return {
      title: document.querySelector(".c-title").textContent,
      text: ed && ed.value,
      file: document.querySelector(".pane-foot .mono")?.textContent,
      state: document.querySelector("#savestate")?.textContent,
      chips: [...document.querySelectorAll(".rule-meta .chip")].map((c) => c.textContent),
      mounts: document.querySelector(".rule-meta .c-sub")?.textContent || "",
    };
  });
  const files = {
    agentix: ["AGENTS.md", "~/AGENTS.md", ["Claude", "Gemini"]],
    principles: ["PRINCIPLES.md", "~/PRINCIPLES.md", ["Claude", "Gemini"]],
    gemini: [".gemini/AGENTS.md", "~/.gemini/AGENTS.md", ["Gemini"]],
    claude: ["CLAUDE.md", "~/.claude/CLAUDE.md", ["Claude"]],
  };
  for (const [k, [title, file, chips]] of Object.entries(files)) {
    await page.click(`.frow[data-v="${k}"]`);
    await page.waitForFunction((t) => document.querySelector(".c-title")?.textContent === t, title);
    const ed = await editor();
    assert(ed.text === fx.instr[k] && ed.file === file && /^Loaded/.test(ed.state) && JSON.stringify(ed.chips) === JSON.stringify(chips) && ed.mounts === "", `${title} opens ${file}: ${JSON.stringify(ed)}`);
  }
  // Read-only plugin rule renders Read-only chip and does not auto-save.
  await page.click('.frow[data-v="plugin-rule:extra/rules/guide.md"]');
  await page.waitForFunction(() => document.querySelector(".c-title")?.textContent === "guide.md");
  const ro = await editor();
  assert(ro.chips.includes("Read-only") && /^Read-only/.test(ro.state), `read-only plugin rule: ${JSON.stringify(ro)}`);

  // Creating and deleting a custom multi-engine rule inline from the Rules section header.
  await page.click('[data-act="new-rule"]');
  await page.fill("#newrule", "my-guard");
  await page.click('[data-act="create-rule"]');
  await page.waitForFunction(() => document.querySelector(".c-title")?.textContent === "my-guard.md");
  assert((await editor()).chips.join(",") === "Claude,Codex,Gemini", "new all-engine rule shows all three engine chips");
  await page.click('[data-act="rule-more"]');
  await page.click('.menu button.danger');
  await page.click('.confirm button.go.danger');
  await page.waitForFunction(() => !document.querySelector('.frow[data-v="rule:my-guard.md"]'));

  // Switching reads the file again: an edit made elsewhere (another machine, an agent) shows.
  await page.evaluate(() => { window.__fx.instr.agentix = "changed elsewhere\n"; });
  await page.click('.frow[data-v="agentix"]');
  await page.waitForFunction(() => document.querySelector("#instrtext")?.value === "changed elsewhere\n");
  await replaceEditorText(page, "#instrtext", "# Agentix\n\n- Edited here.\n");
  await page.waitForFunction(() => /Saved/.test(document.querySelector("#savestate")?.textContent || ""), null, { timeout: 4000 });
  const posts = await page.evaluate(() => window.__posts);
  assert(posts.length === 1 && posts[0].body.target === "agentix" && /target=agentix/.test(posts[0].path) && posts[0].body.text.includes("Edited here"), `an edit saves to its own target: ${JSON.stringify(posts)}`);
  await page.click('.frow[data-v="claude"]');
  await page.click('.frow[data-v="agentix"]');
  assert((await editor()).text.includes("Edited here"), "the saved text stays after switching away and back");
  // Emptying a file never saves (an empty save deletes it).
  await replaceEditorText(page, "#instrtext", "  ");
  await page.waitForTimeout(1000);
  assert((await page.evaluate(() => window.__posts.length)) === 1, "an emptied editor does not save");
  await page.close();

  // Long CJK + English + backtick + multi-level heading regression:
  // covers both Wiki file editor and Instructions editor, scrolling to the very bottom, clicking the
  // last line without losing focus, typing/backspacing/undo/redo with caret locked to the same DOM
  // layer, and light/dark appearance tokens.
  const longBody = [
    "# Communication Style",
    "",
    "像一个靠谱同事在聊天软件里发消息，不要写成汇报文档、咨询报告或说明书。",
    "",
    "## 篇幅与表达层级",
    ...Array.from({ length: 18 }, (_, i) =>
      `- [stated] 第 ${i + 1} 条中英混排长段落测试：调用 \`call_mcp_tool\` 与 \`progress_step\` 时保持 \`ServerName\` 前缀完整，参考 [[swarm]] 与 \`~/artifacts/<id>/\` 的持久化边界说明（2026-12-07）`
    ),
    "",
    "### Antigravity / Gemini 补充",
    ...Array.from({ length: 18 }, (_, i) =>
      `- [observed] 底部区域第 ${i + 1} 条测试：\`read_file\`、\`write_file\`、\`edit_file\` 一律传 \`/home/ada/...\` 绝对路径，长行自动换行时绝不能出现光标与渲染文本错层（2026-12-07）`
    ),
    "- [inferred] 末行回归校验哨兵 `final-line-sentinel`（2026-12-07）",
  ].join("\n");
  fx.files.push({
    path: "topics/long-cjk.md",
    sha: "long1",
    content: `---\nname: long-cjk\ndescription: Long CJK editor regression\n---\n${longBody}`,
  });
  fx.instr.gemini = longBody;

  const verifyLongEditor = async (openFile, editorId) => {
    const p = await open(1060, { file: openFile });
    await p.waitForSelector(`#${editorId}`);

    // Scroll to the very bottom (looping a few frames so CM6 settles wrapped-line heights) and click the final line.
    const bottomTarget = await p.evaluate(async (id) => {
      const scroller = document.querySelector(".mdedit .cm-scroller");
      if (!scroller) return { ok: false, reason: "no scroller" };
      const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await raf2();
      for (let i = 0; i < 8; i++) {
        scroller.scrollTop = scroller.scrollHeight;
        await raf2();
        const lines = [...document.querySelectorAll(`#${id} .cm-line`)];
        const hasLast = lines.some((el) => el.textContent.includes("final-line-sentinel"));
        if (hasLast && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) break;
      }
      return { ok: true, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, scrollTop: scroller.scrollTop };
    }, editorId);
    assert(bottomTarget.ok && bottomTarget.scrollHeight > bottomTarget.clientHeight + 200, `${openFile} is genuinely scrollable: ${JSON.stringify(bottomTarget)}`);

    const lastLinePt = await p.evaluate((id) => {
      const scroller = document.querySelector(".mdedit .cm-scroller");
      const lines = [...document.querySelectorAll(`#${id} .cm-line`)];
      const last = lines.find((el) => el.textContent.includes("final-line-sentinel")) || lines[lines.length - 1];
      if (!last || !scroller) return null;
      const r = last.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
      return {
        text: last.textContent,
        x: Math.min(r.right - 8, r.left + Math.min(180, r.width * 0.5)),
        y: r.top + Math.min(r.height / 2, 12),
        visible: r.top >= sr.top - 2 && r.bottom <= sr.bottom + 2,
      };
    }, editorId);
    assert(lastLinePt && lastLinePt.text.includes("final-line-sentinel") && lastLinePt.visible, `${openFile} final line visible after scrolling to bottom: ${JSON.stringify(lastLinePt)}`);

    await p.mouse.click(lastLinePt.x, lastLinePt.y);
    const caretCheck = () => p.evaluate((id) => {
      const ed = document.getElementById(id);
      const scroller = document.querySelector(".mdedit .cm-scroller");
      const sel = window.getSelection();
      const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
      let node = sel && sel.anchorNode;
      if (node && node.nodeType === 3) node = node.parentElement;
      const line = node && node.closest ? node.closest(".cm-line") : null;
      const cr = range ? (range.getClientRects()[0] || range.getBoundingClientRect()) : null;
      const lr = line ? line.getBoundingClientRect() : null;
      const sr = scroller ? scroller.getBoundingClientRect() : null;
      return {
        focusedId: document.activeElement && document.activeElement.id,
        inEditor: !!ed && ed.contains(sel && sel.anchorNode),
        collapsed: !!(sel && sel.isCollapsed),
        lineText: line ? line.textContent : null,
        sameLayerAligned: !!(cr && lr && sr && cr.top >= lr.top - 4 && cr.bottom <= lr.bottom + 4 && cr.top >= sr.top - 4 && cr.bottom <= sr.bottom + 4),
        singleLayer: !document.querySelector(".md-backdrop") && !document.querySelector("textarea.md-ta"),
      };
    }, editorId);

    const afterClick = await caretCheck();
    assert(afterClick.focusedId === editorId && afterClick.inEditor && afterClick.collapsed && afterClick.lineText?.includes("final-line-sentinel") && afterClick.sameLayerAligned && afterClick.singleLayer, `${openFile} bottom click focuses last line on same layer: ${JSON.stringify(afterClick)}`);

    // Type CJK + ASCII text and backspace on the bottom line; caret must stay aligned on that exact line.
    await p.keyboard.press("End");
    await p.keyboard.insertText(" 补丁校验");
    await p.keyboard.type("XYZ");
    await p.keyboard.press("Backspace");
    await p.keyboard.press("Backspace");
    await p.keyboard.press("Backspace");
    const afterType = await caretCheck();
    assert(afterType.focusedId === editorId && afterType.lineText?.includes("补丁校验") && !afterType.lineText.includes("XYZ") && afterType.sameLayerAligned, `${openFile} type+backspace keeps caret aligned: ${JSON.stringify(afterType)}`);

    // Undo / Redo works inside CodeMirror 6 (CM6 binds Mod-y on Linux/Win, Mod-Shift-z on macOS).
    const redoKey = process.platform === "darwin" ? "Shift+Meta+z" : "Control+y";
    await p.keyboard.press(`${mod}+z`);
    await p.keyboard.press(`${mod}+z`);
    const undone = await p.evaluate((id) => document.getElementById(id).value.includes("补丁校验"), editorId);
    assert(!undone, `${openFile} undo reverts typed text`);
    await p.keyboard.press(redoKey);
    await p.keyboard.press(redoKey);
    const redone = await p.evaluate((id) => document.getElementById(id).value.includes("补丁校验"), editorId);
    assert(redone, `${openFile} redo restores typed text`);

    // Scroll back up to a bold heading and click it: bold .tok-h stays aligned on the same layer.
    // Wait two frames so Redo's scrollIntoView measure finishes before scrolling up.
    await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await p.evaluate(() => { document.querySelector(".mdedit .cm-scroller").scrollTop = 0; });
    await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const headPt = await p.evaluate((id) => {
      const scroller = document.querySelector(".mdedit .cm-scroller");
      const h = [...document.querySelectorAll(`#${id} .tok-h`)].find((el) => el.textContent.includes("Communication Style")) || document.querySelector(`#${id} .tok-h`);
      if (!h || !scroller) return null;
      const r = h.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
      return {
        x: r.left + Math.min(60, r.width / 2),
        y: r.top + r.height / 2,
        weight: getComputedStyle(h).fontWeight,
        visible: r.top >= sr.top - 2 && r.bottom <= sr.bottom + 2,
      };
    }, editorId);
    assert(headPt && Number(headPt.weight) >= 700 && headPt.visible, `${openFile} heading is visible and bold in single layer: ${JSON.stringify(headPt)}`);
    await p.mouse.click(headPt.x, headPt.y);
    const headCaret = await caretCheck();
    assert(headCaret.focusedId === editorId && headCaret.lineText?.includes("Communication Style") && headCaret.sameLayerAligned, `${openFile} bold heading click aligned: ${JSON.stringify(headCaret)}`);

    // Wheel-scrolling moves .cm-scroller cleanly and clicking the bottom line again stays focused.
    await p.mouse.move(headPt.x, headPt.y);
    await p.mouse.wheel(0, 2400);
    await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const afterWheel = await p.evaluate(() => {
      const s = document.querySelector(".mdedit .cm-scroller");
      return { scrollTop: s.scrollTop, max: s.scrollHeight - s.clientHeight };
    });
    assert(afterWheel.scrollTop > 100, `${openFile} wheel scrolls editor: ${JSON.stringify(afterWheel)}`);

    // Light & dark theme appearance tokens on the single-layer editor.
    const appearance = await p.evaluate((id) => {
      const snap = () => {
        const content = document.getElementById(id);
        const code = document.querySelector(`#${id} .tok-code`);
        return {
          theme: document.documentElement.dataset.theme,
          color: getComputedStyle(content).color,
          caret: getComputedStyle(content).caretColor,
          codeColor: code ? getComputedStyle(code).color : null,
        };
      };
      const light = snap();
      window.Page.setTheme("dark");
      const dark = snap();
      window.Page.setTheme("light");
      return { light, dark };
    }, editorId);
    assert(appearance.light.color !== appearance.dark.color && appearance.light.caret !== appearance.dark.caret && appearance.light.codeColor !== appearance.dark.codeColor, `${openFile} light/dark editor tokens adapt: ${JSON.stringify(appearance)}`);
    await p.close();
  };

  await verifyLongEditor("topics/long-cjk.md", "mdtext");
  await verifyLongEditor("gemini", "instrtext");
  fx.files = fx.files.filter((f) => f.path !== "topics/long-cjk.md");
  fx.instr.gemini = "# Style\n\n- Short answers.\n";

  // A failed save shows the error and Revert brings back the saved file.
  fx.failSave = "claude";
  page = await open(1060, { file: "claude" });
  await page.waitForSelector("#instrtext");
  await replaceEditorText(page, "#instrtext", "broken edit");
  await page.waitForFunction(() => /disk full/.test(document.querySelector("#savestate")?.textContent || ""), null, { timeout: 4000 });
  assert(await page.evaluate(() => !!document.querySelector('#savestate [data-act="instr-revert"]')), "a failed save offers Revert");
  assert((await editor()).text === "broken edit", "a failed save keeps what was typed");
  await page.click('[data-act="instr-revert"]');
  const reverted = await editor();
  assert(reverted.text === fx.instr.claude && /^Loaded/.test(reverted.state), `Revert brings back the saved file: ${JSON.stringify(reverted)}`);
  fx.failSave = null;
  await page.close();

  // Narrow: the strip scrolls with the tree in one column, a file pushes in with the highlighted editor.
  page = await open(390, { file: "areas/swarm.md" });
  const narrow = await page.evaluate(() => ({
    top: getComputedStyle(document.querySelector("#top")).display,
    strip: !!document.querySelector("#list .dstrip"),
    pushed: document.body.classList.contains("pushed"),
    hasEditor: !!document.querySelector("#detail #mdtext.cm-content"),
    newLines: document.querySelectorAll("#detail #mdtext .mline.ln-new").length,
  }));
  assert(narrow.top === "none" && narrow.strip && narrow.pushed && narrow.hasEditor && narrow.newLines === 1, `narrow layout: ${JSON.stringify(narrow)}`);
  await page.close();

  // A runner without the timeline route still shows the files.
  fx.timeline = null;
  page = await open(1060);
  const bare = await page.evaluate(() => [document.querySelectorAll("#top .tday").length, document.querySelectorAll(".frow").length]);
  assert(bare[0] === 1 && bare[1] >= 4, `no timeline: the files still show: ${bare}`);
  await page.close();
  console.log("memory page test: PASSED");
}

async function runFileViewerTest(browser, baseUrl) {
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    window.__fvEvents = [];
    window.webkit = {
      messageHandlers: {
        swarm: { postMessage: (m) => window.__fvEvents.push(m) },
      },
    };
  });
  await page.goto(`${baseUrl}/index.html?mode=artifact`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.SwarmChat && window.SwarmFileView));

  // 1. Markdown defaults to rendered GFM (never raw '# '), toggles cleanly to source, and honors #L anchors.
  await page.evaluate(() => {
    window.SwarmChat.setFile({
      path: "/home/ada/artifacts/demo/rubric.md",
      name: "rubric.md",
      size: 240,
      source: "r2",
      text: "# Rubric Title\n\n**Bold** item\n\n## Details\n\n| Col | Val |\n| --- | --- |\n| A | 1 |\n\n## Next\n\nDone.",
    });
  });
  const mdCheck = await page.evaluate(() => ({
    h1: document.querySelector(".fv-md-article h1")?.textContent?.trim(),
    hasTable: Boolean(document.querySelector(".fv-md-article table")),
    hasR2: document.querySelector(".fv-tag-accent")?.textContent?.trim(),
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    state: window.SwarmFileView.getState(),
  }));
  if (mdCheck.h1 !== "Rubric Title" || !mdCheck.hasTable || mdCheck.hasR2 !== "Offline R2" || mdCheck.overflow || mdCheck.state.mode !== "preview") {
    throw new Error(`fileviewer markdown preview failed: ${JSON.stringify(mdCheck)}`);
  }

  // Toggle to source and verify line-numbered rows.
  await page.evaluate(() => window.SwarmChat.fileCommand({ command: "toggleMode" }));
  const srcCheck = await page.evaluate(() => ({
    mode: window.SwarmFileView.getState().mode,
    rows: document.querySelectorAll(".fv-row").length,
  }));
  if (srcCheck.mode !== "source" || srcCheck.rows < 8) {
    throw new Error(`fileviewer markdown source toggle failed: ${JSON.stringify(srcCheck)}`);
  }

  // Opening Markdown with #L2-L3 lands directly in source with marked rows.
  await page.evaluate(() => {
    window.SwarmChat.setFile({
      path: "/home/ada/artifacts/demo/rubric.md",
      name: "rubric.md",
      text: "# One\nline two\nline three\nline four",
      lineStart: 2,
      lineEnd: 3,
    });
  });
  const anchorCheck = await page.evaluate(() => ({
    mode: window.SwarmFileView.getState().mode,
    marked: Array.from(document.querySelectorAll(".fv-row.marked")).map((r) => r.id),
  }));
  if (anchorCheck.mode !== "source" || anchorCheck.marked.join(",") !== "fv-L2,fv-L3") {
    throw new Error(`fileviewer #L anchor failed: ${JSON.stringify(anchorCheck)}`);
  }

  // 2. CSV interactive table renders headers, sorts numerically, and filters.
  await page.evaluate(() => {
    window.SwarmChat.setFile({
      path: "/home/ada/artifacts/demo/scores.csv",
      name: "scores.csv",
      text: "name,score\nalpha,0.4\nbeta,0.9\ngamma,0.7\n",
    });
  });
  await page.click('th[data-fv-sort="1"]');
  const csvCheck = await page.evaluate(() => ({
    firstCell: document.querySelector(".fv-data-table tbody tr td:nth-child(2)")?.textContent?.trim(),
    rows: document.querySelectorAll(".fv-data-table tbody tr").length,
  }));
  if (csvCheck.firstCell !== "beta" || csvCheck.rows !== 3) {
    throw new Error(`fileviewer csv sort failed: ${JSON.stringify(csvCheck)}`);
  }

  // 3. JSON collapsible tree + JSONL record stream + Diff + Directory listing.
  await page.evaluate(() => {
    window.SwarmChat.setFile({
      path: "/home/ada/artifacts/demo/config.json",
      name: "config.json",
      text: JSON.stringify({ enabled: true, nested: { count: 42 } }),
    });
  });
  if (!(await page.evaluate(() => document.querySelectorAll(".fv-jnode").length >= 3))) {
    throw new Error("fileviewer json tree failed");
  }

  await page.evaluate(() => {
    window.SwarmChat.setFile({
      path: "/home/ada/artifacts/demo/trace.jsonl",
      name: "trace.jsonl",
      text: '{"step":1,"status":"ok","note":"done"}\n{"step":2,"status":"err","note":"boom"}\n',
    });
  });
  if (!(await page.evaluate(() => document.querySelectorAll(".fv-jsonl-item").length === 2))) {
    throw new Error("fileviewer jsonl stream failed");
  }

  await page.evaluate(() => {
    window.SwarmChat.setFile({
      path: "/home/ada/artifacts/demo/fix.diff",
      name: "fix.diff",
      text: "diff --git a/a.swift b/a.swift\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx\n",
    });
  });
  if (!(await page.evaluate(() => document.querySelectorAll(".fv-d-add").length === 1 && document.querySelectorAll(".fv-d-del").length === 1))) {
    throw new Error("fileviewer diff view failed");
  }

  await page.evaluate(() => {
    window.SwarmChat.setFile({
      path: "/home/ada/artifacts/demo",
      name: "demo",
      isDir: true,
      entries: [
        { name: "sub", path: "/home/ada/artifacts/demo/sub", is_dir: true, size: 0 },
        { name: "rubric.md", path: "/home/ada/artifacts/demo/rubric.md", is_dir: false, size: 240 },
      ],
    });
  });
  if (!(await page.evaluate(() => document.querySelectorAll(".fv-dir-row").length === 2))) {
    throw new Error("fileviewer directory listing failed");
  }

  await ctx.close();
  console.log("fileviewer test: PASSED");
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
    assert(m.t3Opacity === 0, `${c.name}: non-final burst bubble tail should hide (opacity=${m.t3Opacity})`);
    assert(m.t4Opacity === 1, `${c.name}: final burst bubble tail should show (opacity=${m.t4Opacity})`);
    assert(m.t4Overhang <= 0.6, `${c.name}: iOS 26 bottom tail must not overhang right edge (overhang=${m.t4Overhang.toFixed(2)}px)`);
    assert(m.burstGap >= 2 && m.burstGap <= 6.5, `${c.name}: consecutive burst gap should be tight (~4px, got ${m.burstGap.toFixed(1)}px)`);
    assert(m.u5Clamped && m.t5Display !== "none", `${c.name}: standalone clamped bubble keeps tail when Show More is inside bubble (clamped=${m.u5Clamped}, display=${m.t5Display})`);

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

    // Expanding Show More -> Show Less works cleanly inside the bubble, then re-collapse for burst check
    await page.locator('[data-block-id="u5"] .user-more').click();
    await page.waitForTimeout(80);
    const u5Open = await page.evaluate(() => document.querySelector('[data-block-id="u5"] .block-user')?.classList.contains("open"));
    assert(u5Open, `${c.name}: clicking Show More should expand bubble`);
    await page.locator('[data-block-id="u5"] .user-more').click();
    await page.waitForTimeout(80);

    // Live patch entrance: brand-new consecutive user message right after clamped u5 gets .user-in,
    // cleans it up, hides u5's tail, and keeps tight ~4px burst spacing with u5's in-bubble Show More!
    await page.evaluate(patchAndWatch, {
      name: c.name, entrance: true, timeout: 1000,
      upsert: [{ id: "u6", ord: 7, kind: "user", ts: 1796532260, text: "然后这个 summary 可以用中文，这样我看的就比较轻松。" }],
    });
    // The class goes when the 300 ms entrance ends (animationend, or app.js's 360 ms fallback timer)
    // and u5's tail fades out on --t-quick: wait for both instead of a fixed sleep that a busy Mac can
    // outrun.
    await page.waitForFunction(() => {
      const s6 = document.querySelector('[data-block-id="u6"]');
      const t5 = document.querySelector('[data-block-id="u5"] .user-tail');
      return s6 && !s6.classList.contains("user-in") && t5 && parseFloat(getComputedStyle(t5).opacity) === 0;
    }, null, { timeout: 2000 });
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
    assert(burstCheck.t5Opacity === 0, `${c.name}: clamped bubble followed by burst should hide tail (opacity=${burstCheck.t5Opacity})`);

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
    assert(qm.tail7Display !== "none" && qm.tail7Opacity === 1, `${c.name}: bubble with only quote folded keeps tail`);
    assert(qm.u7TextContent === longQuoteText, `${c.name}: folded quote must preserve exact textContent`);
    assert(qm.u8Clamped, `${c.name}: 16-line bubble should clamp under new 32% threshold`);
    const maxAllowedH = Math.round(c.viewport.height * 0.32) + 2;
    assert(qm.u8Height <= maxAllowedH, `${c.name}: clamped bubble height ${qm.u8Height.toFixed(1)} > 32% cap ${maxAllowedH}`);
    assert(qm.tail8Display !== "none" && qm.tail8Opacity === 1, `${c.name}: standalone 32%-clamped bubble keeps tail with in-bubble Show More`);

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
        above: Boolean(pr && cr && pr.bottom <= cr.top + 1),
        quote: pill?.querySelector(".user-quote-body")?.textContent?.trim() || "",
        body: text?.textContent?.trim() || "",
      };
    });
    assert(detachedQ.above && detachedQ.quote === "引用回复拆成独立灰胶囊" && detachedQ.body === "不要暖白，保持苹果原生配色。",
      `${c.name}: leading quote must render as detached pill above .user-card (${JSON.stringify(detachedQ)})`);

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
  await page.waitForTimeout(160);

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
  await page.mouse.move(540, 360);
  await page.mouse.wheel(0, -1400);
  // scrollTo changes scrollY synchronously, but the scroll event and the page's
  // scheduleNavSync callback need a rendering opportunity before we sample.
  await page.evaluate(() => new Promise((resolve) => {
    window.scrollTo(0, 0);
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  await page.waitForTimeout(140);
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
  await page.waitForTimeout(140);
  // A patch schedules renderChat on the next frame. The timer can beat it.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  // A reply not yet seen outranks the agent working.
  assert(await below() === "unread", `unread+working state wrong: ${JSON.stringify(await below())}`);

  await sendCommand(page, "scrollToBottom");
  await page.waitForTimeout(450);
  const atBottom = await page.evaluate(() => ({
    dist: Math.max(0, document.documentElement.scrollHeight - (window.scrollY + window.innerHeight)),
    below: window.__composerState?.below,
  }));
  assert(atBottom.dist < 20 && atBottom.below === null, `scrollToBottom did not settle at bottom: ${JSON.stringify(atBottom)}`);

  // Away again while the agent works: the badge above the composer carries the rim arc.
  await page.mouse.move(540, 360);
  await page.mouse.wheel(0, -1400);
  await page.evaluate(() => new Promise((resolve) => { window.scrollTo(0, 0); requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
  await page.waitForTimeout(140);
  assert(await below() === "working", `working state wrong: ${JSON.stringify(await below())}`);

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
  await page.waitForTimeout(450);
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
  }));
  assert(afterFirst.armed && afterFirst.label === "Delete" && afterFirst.sent === 0, `first discard press should arm inline: ${JSON.stringify(afterFirst)}`);
  await discBtn.click();
  const afterSecond = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "discard"));
  assert(afterSecond.length === 1 && afterSecond[0].itemId === "local-fail-1", `second discard press should send discard: ${JSON.stringify(afterSecond)}`);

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

// Pending-new chat placeholder & seamless promotion to adopted agent look.
async function runPendingNewAvatarTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${baseUrl}/index.html`, { waitUntil: "load" });
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Pending new-UUID session renders neutral .spinner placeholder (zero fake badge).
  await page.evaluate((nowSec) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "new-9C294F90",
      title: "",
      state: "working",
      working: true,
      hasOlder: false,
      look: { pending: true },
      items: [{ id: "local-1", ord: 1, kind: "user", local: "sending", ts: nowSec, text: "新建对话测试" }],
    });
  }, nowSec);
  await page.waitForFunction(() => Boolean(document.querySelector(".live-avatar.pending .spinner")), null, { timeout: 2000 });
  await page.waitForFunction(() => !document.getElementById("root")?.classList.contains("arriving"), null, { timeout: 2000 });

  const pendingState = await page.evaluate(() => {
    const av = document.querySelector(".live-avatar");
    const head = document.querySelector(".live-head-main");
    const userBlock = document.querySelector("[data-block-id='local-1']");
    const area = document.querySelector(".live-area");
    window.__pendingUserEl = userBlock;
    window.__pendingLiveArea = area;
    const avRect = av.getBoundingClientRect();
    const headRect = head.getBoundingClientRect();
    return {
      isPending: av.classList.contains("pending"),
      hasSpinner: Boolean(av.querySelector(".spinner")),
      hasBadge: Boolean(av.querySelector("svg.badge")),
      avW: Math.round(avRect.width),
      avH: Math.round(avRect.height),
      headLeft: Math.round(headRect.left),
      headText: (area.querySelector(".live-capsule-text")?.textContent || "").trim(),
      openReasoning: area.querySelector(".live-card")?.dataset.openReasoning || "",
    };
  });
  assert(
    pendingState.isPending && pendingState.hasSpinner && !pendingState.hasBadge &&
      pendingState.avW === 32 && pendingState.avH === 32 && pendingState.openReasoning === "",
    `pending new chat must show neutral 32x32 spinner placeholder without a badge: ${JSON.stringify(pendingState)}`
  );

  // Tapping or right-clicking the pending placeholder must not open AgentMenu or Details.
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-avatar.pending").click();
  await page.locator(".live-avatar.pending").click({ button: "right" });
  const pendingClicks = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "agentMenu" || m.action === "openReasoning"));
  assert(pendingClicks.length === 0, `pending placeholder must ignore click/contextmenu: ${JSON.stringify(pendingClicks)}`);

  // 2. Promote in place to the real session with its adopted board agent look.
  const finalLook = { shape: "triangle", color: "#8B5A2B", state: "working", pose: "work" };
  await page.evaluate(({ nowSec, finalLook }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "3eca2aa2-059d-4a24-b42d-80f866449ba0",
      promotedFrom: "new-9C294F90",
      title: "",
      state: "working",
      working: true,
      hasOlder: false,
      look: finalLook,
      draft: "",
      items: [{ id: "srv-1", ord: 1, kind: "user", ts: nowSec, text: "新建对话测试" }],
    });
  }, { nowSec, finalLook });

  const promotedState = await page.evaluate(() => {
    const root = document.getElementById("root");
    const av = document.querySelector(".live-avatar");
    const head = document.querySelector(".live-head-main");
    const userBlock = document.querySelector("[data-block-id='srv-1']");
    const area = document.querySelector(".live-area");
    const svg = av.querySelector("svg.badge");
    return {
      arriving: root.classList.contains("arriving"),
      sameUserEl: userBlock === window.__pendingUserEl,
      sameLiveArea: area === window.__pendingLiveArea,
      isPending: av.classList.contains("pending"),
      hasSpinner: Boolean(av.querySelector(".spinner")),
      hasBadge: Boolean(svg),
      hasBgPath: Boolean(svg && svg.querySelector(".badge-bg")),
      headLeft: Math.round(head.getBoundingClientRect().left),
    };
  });
  assert(
    !promotedState.arriving && promotedState.sameUserEl && promotedState.sameLiveArea &&
      !promotedState.isPending && !promotedState.hasSpinner && promotedState.hasBadge && promotedState.hasBgPath &&
      promotedState.headLeft === pendingState.headLeft,
    `promoting pending new chat must keep DOM intact with 0px shift and final badge: ${JSON.stringify(promotedState)} (was headLeft=${pendingState.headLeft})`
  );

  // Tap and right-click on the promoted real badge both open AgentMenu.
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-avatar").click();
  await page.locator(".live-avatar").click({ button: "right" });
  const promotedActions = await page.evaluate(() => ({
    menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
  }));
  assert(
    promotedActions.menus.length === 2 && promotedActions.menus.every((m) => m.sessionId === "3eca2aa2-059d-4a24-b42d-80f866449ba0"),
    `promoted real avatar must open AgentMenu on tap and on right-click: ${JSON.stringify(promotedActions)}`
  );

  // 3. A failed pending new chat (working=false) shows no fake resting badge.
  await page.evaluate((nowSec) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "new-FAILED",
      title: "",
      state: "idle",
      working: false,
      hasOlder: false,
      look: { pending: true },
      items: [{ id: "local-fail", ord: 1, kind: "user", local: "failed", ts: nowSec, text: "发送失败" }],
    });
  }, nowSec);
  const failedState = await page.evaluate(() => ({
    hasBadge: Boolean(document.querySelector(".live-avatar svg.badge")),
    hasLive: Boolean(document.querySelector(".live-area")),
  }));
  assert(!failedState.hasBadge && !failedState.hasLive, `failed pending new chat must not render a resting badge: ${JSON.stringify(failedState)}`);

  assert(errors.length === 0, `page errors: ${errors.join("; ")}`);
  await page.close();
  console.log("pending new avatar test: PASSED");
}

async function runLiveFooterRedesignTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${baseUrl}/index.html`, { waitUntil: "load" });
  await sendDock(page);
  const nowSec = Math.floor(Date.now() / 1000);
  const wakeSec = nowSec + 1800;
  const look = { shape: "cercle", color: "#5E6AD2", state: "idle", pose: "idle" };
  const members = [
    { name: "release", label: "Release Bot", conversation: "c-release", color: "#E152B0", shape: "triangle" },
  ];
  const flush = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  // 1. Idle finished visible-reply turn with 7 tool/thought steps and NO `.live-status` (blank right side):
  //    default collapsed; the composer expands up to 5 Steps (no running spinners);
  //    clicking a Step row opens turn Reasoning without collapsing the card; the composer also collapses it.
  await page.evaluate(({ look, members, nowSec }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "lf-idle-steps",
      state: "idle",
      working: false,
      hasOlder: false,
      look,
      members,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 120, text: "帮我排查构建超时" },
        { id: "th1", ord: 2, kind: "thought", ts: nowSec - 110, text: "**Inspect build logs**\n\nCheck timing." },
        { id: "t1", ord: 3, kind: "tool", ts: nowSec - 105, tool: { name: "read_file", status: "done", icon: "description", act: ["Read", "Read"], detail: "a.swift" } },
        { id: "t2", ord: 4, kind: "tool", ts: nowSec - 100, tool: { name: "read_file", status: "done", icon: "description", act: ["Read", "Read"], detail: "b.swift" } },
        { id: "t3", ord: 5, kind: "tool", ts: nowSec - 95, tool: { name: "read_file", status: "done", icon: "description", act: ["Read", "Read"], detail: "c.swift" } },
        { id: "t4", ord: 6, kind: "tool", ts: nowSec - 90, tool: { name: "edit_file", status: "done", icon: "edit", act: ["Edit", "Edit"], detail: "ChatView.swift" } },
        { id: "t5", ord: 7, kind: "tool", ts: nowSec - 85, tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Ran"], detail: "web-gate.sh" } },
        { id: "a1", ord: 8, kind: "agent", ts: nowSec - 80, text: "已经定位并修好了。" },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const idleInit = await page.evaluate(() => {
    const area = document.querySelector(".live-area");
    const av = document.querySelector(".live-avatar");
    const main = document.querySelector(".live-head-main");
    const cap = document.querySelector(".live-capsule-body");
    const card = document.querySelector(".live-card");
    const avR = av.getBoundingClientRect();
    const mainR = main.getBoundingClientRect();
    return {
      rest: area.classList.contains("rest"),
      workingCapsule: area.classList.contains("working-capsule"),
      waitingCapsule: area.classList.contains("waiting-capsule"),
      canToggle: Boolean(window.__composerState?.progress),
      collapsed: area.classList.contains("collapsed"),
      noCard: area.classList.contains("no-card"),
      statusHidden: cap.hidden,
      cardH: Math.round(card.getBoundingClientRect().height),
      headH: Math.round(document.querySelector(".live-head").getBoundingClientRect().height),
      avW: Math.round(avR.width),
      avH: Math.round(avR.height),
      mainLeftAfterAv: mainR.left >= avR.right,
    };
  });
  assert(
    idleInit.rest && !idleInit.workingCapsule && !idleInit.waitingCapsule && idleInit.canToggle && idleInit.collapsed && idleInit.noCard &&
      idleInit.statusHidden && idleInit.cardH === 0 && idleInit.headH === 40 && idleInit.avW === 32 &&
      idleInit.avH === 32 && idleInit.mainLeftAfterAv,
    `idle finished turn with steps must rest as bare left-aligned 32pt avatar with collapsed popover: ${JSON.stringify(idleInit)}`
  );

  // Clicking blank space beside the resting avatar must not expand idle Steps.
  const mainBox = await page.locator(".live-head-main").boundingBox();
  await page.mouse.click(mainBox.x + Math.max(20, mainBox.width - 20), mainBox.y + mainBox.height / 2);
  assert((await composerState(page))?.progress?.expanded === false, "blank status stays closed");
  // The composer's progress button, which reads 最近步骤 for steps alone (no tally).
  assert((await composerState(page))?.progress?.count === "", "steps alone have no tally");
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) > 100, null, { timeout: 2000 });
  const idleExpanded = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")];
    return {
      collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
      rowCount: rows.length,
      firstText: rows[0]?.textContent.trim() || "",
      spinners: document.querySelectorAll(".live-area .live-card .spinner").length,
    };
  });
  assert(
    !idleExpanded.collapsed && idleExpanded.rowCount === 5 && idleExpanded.firstText.includes("web-gate.sh") && idleExpanded.spinners === 0,
    `the composer expands up to 5 finished Steps newest-first without running spinners: ${JSON.stringify(idleExpanded)}`
  );

  // Clicking a Step row inside the expanded idle card opens Reasoning without collapsing the card.
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area .live-card .live-row").first().click();
  const stepClick = await page.evaluate(() => ({
    sent: (window.__swarmSent || []).filter((m) => m.action === "openReasoning"),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
  }));
  assert(
    stepClick.sent.length === 1 && stepClick.sent[0].fromId === "th1" && !stepClick.collapsed,
    `clicking Step row inside idle Steps card opens turn Reasoning without collapsing: ${JSON.stringify(stepClick)}`
  );

  // The composer button closes the overlay.
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) === 0, null, { timeout: 2000 });

  // 2. Patching backgroundTasks while idle keeps the bare resting avatar (no capsule, no working animation) and composer still toggles idle Steps.
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "lf-idle-steps",
      backgroundTasks: [{ id: "bg-release", kind: "task", title: "@release 的发版", since: nowSec - 30 }],
    });
  }, { nowSec });
  await flush();
  await page.evaluate(async () => {
    const shell = document.querySelector(".live-area .live-shell");
    if (shell) await Promise.allSettled(shell.getAnimations().map((a) => a.finished));
    window.__swarmSent = [];
  });
  const bgIdleState = await page.evaluate(() => ({
    rest: Boolean(document.querySelector(".live-area")?.classList.contains("rest")),
    workingCapsule: Boolean(document.querySelector(".live-area")?.classList.contains("working-capsule")),
    waitingCapsule: Boolean(document.querySelector(".live-area")?.classList.contains("waiting-capsule")),
    capHidden: Boolean(document.querySelector(".live-capsule-body")?.hidden),
    liveRing: Boolean(document.querySelector(".live-avatar .badge-ring")),
  }));
  assert(bgIdleState.rest && !bgIdleState.workingCapsule && !bgIdleState.waitingCapsule && bgIdleState.capHidden && !bgIdleState.liveRing,
    `idle session with backgroundTasks stays bare resting avatar: ${JSON.stringify(bgIdleState)}`);
  await sendCommand(page, "toggleProgress");
  await page.waitForFunction(() => Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0) > 100, null, { timeout: 2000 });
  const composerClick = await page.evaluate(() => ({
    members: (window.__swarmSent || []).filter((m) => m.action === "openMember"),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
  }));
  assert(
    composerClick.members.length === 0 && !composerClick.collapsed,
    `composer opens Steps without opening member: ${JSON.stringify(composerClick)}`
  );

  await sendCommand(page, "toggleProgress");
  // 3. `.live-avatar` in idle state: tap, keyboard and right-click open AgentMenu.
  await page.evaluate(() => { window.__swarmSent = []; });
  const avatar = page.getByRole("button", { name: "Agent menu", exact: true });
  await avatar.press("Enter", { timeout: 2000 });
  await avatar.press("Space", { timeout: 2000 });
  assert(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "agentMenu").length === 2),
    "the avatar retains keyboard access to its own menu");
  await page.evaluate(() => { window.__swarmSent = []; });
  await avatar.click();
  const avTap = await page.evaluate(() => ({
    menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
  }));
  assert(avTap.menus.length === 1 && avTap.menus[0].sessionId === "lf-idle-steps" && avTap.collapsed,
    `short tap on live avatar opens AgentMenu without toggling card: ${JSON.stringify(avTap)}`);

  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area .live-avatar").click({ button: "right" });
  const avRight = await page.evaluate(() => ({
    menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
  }));
  assert(avRight.menus.length === 1 && avRight.menus[0].sessionId === "lf-idle-steps" && avRight.collapsed,
    `right-click on live avatar opens AgentMenu without toggling card: ${JSON.stringify(avRight)}`);

  // 4. Full checklists, including mixed states, serial plans and substeps.
  const prog9 = {
    updated: nowSec,
    groups: [{
      title: "Rollout",
      steps: [
        { id: "s1", title: "Done item", status: "completed" },
        { id: "s2", title: "Work 1", status: "working" },
        { id: "s3", title: "Work 2", status: "working" },
        { id: "s4", title: "Work 3", status: "working" },
        { id: "s5", title: "Work 4", status: "working" },
        { id: "s6", title: "Work 5", status: "working" },
        { id: "s7", title: "Work 6", status: "working" },
        { id: "s8", title: "Pending 1", status: "pending" },
        { id: "s9", title: "Pending 2", status: "pending" },
      ],
    }],
  };
  await page.evaluate(({ look, members, nowSec, prog9 }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "lf-prog-cap",
      state: "working",
      working: true,
      hasOlder: false,
      look: { ...look, state: "working", pose: "work" },
      members,
      progress: prog9,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 30, text: "启动 9 步任务" },
        { id: "p1", ord: 2, kind: "tool", ts: nowSec - 10, tool: { name: "progress", status: "done", icon: "checklist", act: ["Set progress", "Set progress"], detail: "9 steps" } },
      ],
    });
  }, { look, members, nowSec, prog9 });
  await flush();
  await sendCommand(page, "toggleProgress");
  // Compare the settled glass frame on both sides of the tap, never a scaled entrance frame.
  await page.locator(".live-card").evaluate(card => Promise.all(card.getAnimations().map(a => a.finished)));
  const capWorking = await page.evaluate(() => {
    const progRows = [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent);
    const more = document.querySelector(".live-area .progress-more:not(.leaving)");
    const allRows = document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)").length;
    const cardH = Math.round(document.querySelector(".live-area .live-card")?.getBoundingClientRect().height || 0);
    const card = document.querySelector(".live-area .live-card");
    const rows = [...card.querySelectorAll(".live-row:not(.leaving)")].map(el => el.getBoundingClientRect());
    const marks = [...card.querySelectorAll(".progress-row .glyph")].map(el => el.getBoundingClientRect());
    const gap = marks[1].top - marks[0].bottom;
    return { progRows, moreText: more?.textContent.trim() || "", allRows, cardH, gap,
      footerFits: rows.at(-1).bottom <= card.getBoundingClientRect().bottom - 10 };
  });
  assert(
    JSON.stringify(capWorking.progRows) === JSON.stringify(["Done item", "Work 1", "Work 2", "Work 3", "Work 4", "Work 5", "Work 6", "Pending 1", "Pending 2"]) &&
      !capWorking.moreText && capWorking.allRows === 9,
    `All 9 rows stay in order: ${JSON.stringify(capWorking)}`
  );

  assert(capWorking.gap >= 4 && capWorking.footerFits,
    `open progress must leave air between rows: ${JSON.stringify(capWorking)}`);

  // No extra action or empty row below the last item, even in a scrollable checklist.
  const bottom = await page.locator(".live-card.checklist-card").evaluate(card => {
    card.scrollTop = card.scrollHeight;
    const rows = card.querySelectorAll(".progress-row:not(.leaving)");
    return { gap: card.getBoundingClientRect().bottom - rows[rows.length - 1].getBoundingClientRect().bottom,
      recent: card.textContent.includes("最近步骤"), action: card.dataset.openReasoning,
      rows: rows.length, height: Math.round(card.getBoundingClientRect().height) };
  });
  assert(!bottom.recent && !bottom.action && bottom.rows === 9 && bottom.height === capWorking.cardH &&
    bottom.gap >= 9 && bottom.gap <= 12, `checklist ends with its final row: ${JSON.stringify(bottom)}`);

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "lf-prog-cap",
      progress: {
        updated: nowSec + 1,
        groups: [{
          title: "Queue",
          steps: [
            { id: "c1", title: "Completed 1", status: "completed" },
            { id: "q1", title: "Pending 1", status: "pending" },
            { id: "q2", title: "Pending 2", status: "pending" },
            { id: "q3", title: "Pending 3", status: "pending" },
            { id: "q4", title: "Pending 4", status: "pending" },
            { id: "q5", title: "Pending 5", status: "pending" },
            { id: "q6", title: "Pending 6", status: "pending" },
          ],
        }],
      },
    });
  }, { nowSec });
  await page.waitForTimeout(350);
  const capPending = await page.evaluate(() => ({
    progRows: [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent),
    moreText: document.querySelector(".live-area .progress-more:not(.leaving)")?.textContent.trim() || "",
  }));
  assert(
    JSON.stringify(capPending.progRows) === JSON.stringify(["Completed 1", "Pending 1", "Pending 2", "Pending 3", "Pending 4", "Pending 5", "Pending 6"]) &&
      !capPending.moreText,
    `All 7 rows stay in order: ${JSON.stringify(capPending)}`
  );

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "lf-prog-cap",
      progress: {
        updated: nowSec + 2,
        groups: [{
          title: "Serial 5",
          steps: [
            { id: "s1", title: "Step 1 done", status: "completed" },
            { id: "s2", title: "Step 2 done", status: "completed" },
            { id: "s3", title: "Step 3 working", status: "working" },
            { id: "s4", title: "Step 4 pending", status: "pending" },
            { id: "s5", title: "Step 5 pending", status: "pending" },
          ],
        }],
      },
    });
  }, { nowSec });
  await page.waitForTimeout(350);
  const serial5 = await page.evaluate(() => ({
    progRows: [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent),
    moreCount: document.querySelectorAll(".live-area .progress-more:not(.leaving)").length,
  }));
  assert(
    JSON.stringify(serial5.progRows) === JSON.stringify(["Step 1 done", "Step 2 done", "Step 3 working", "Step 4 pending", "Step 5 pending"]) &&
      serial5.moreCount === 0,
    `5-step serial task with 1 working must show all 5 rows without folding: ${JSON.stringify(serial5)}`
  );

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "lf-prog-cap",
      progress: {
        updated: nowSec + 3,
        groups: [{
          title: "Serial 7 mid",
          steps: [
            { id: "m1", title: "Mid 1 done", status: "completed" },
            { id: "m2", title: "Mid 2 done", status: "completed" },
            { id: "m3", title: "Mid 3 working", status: "working" },
            { id: "m4", title: "Mid 4 pending", status: "pending" },
            { id: "m5", title: "Mid 5 pending", status: "pending" },
            { id: "m6", title: "Mid 6 pending", status: "pending" },
            { id: "m7", title: "Mid 7 pending", status: "pending" },
          ],
        }],
      },
    });
  }, { nowSec });
  await page.waitForTimeout(350);
  const serial7Mid = await page.evaluate(() => ({
    progRows: [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent),
    moreText: document.querySelector(".live-area .progress-more:not(.leaving)")?.textContent.trim() || "",
    allRows: document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)").length,
  }));
  assert(
    JSON.stringify(serial7Mid.progRows) === JSON.stringify(["Mid 1 done", "Mid 2 done", "Mid 3 working", "Mid 4 pending", "Mid 5 pending", "Mid 6 pending", "Mid 7 pending"]) &&
      !serial7Mid.moreText && serial7Mid.allRows === 7,
    `All 7 rows stay in order: ${JSON.stringify(serial7Mid)}`
  );

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "lf-prog-cap",
      progress: {
        updated: nowSec + 4,
        groups: [{
          title: "Serial 7 tail",
          steps: [
            { id: "e1", title: "End 1 done", status: "completed" },
            { id: "e2", title: "End 2 done", status: "completed" },
            { id: "e3", title: "End 3 done", status: "completed" },
            { id: "e4", title: "End 4 done", status: "completed" },
            { id: "e5", title: "End 5 cancelled", status: "cancelled" },
            { id: "e6", title: "End 6 working", status: "working" },
            { id: "e7", title: "End 7 pending", status: "pending" },
          ],
        }],
      },
    });
  }, { nowSec });
  await page.waitForTimeout(350);
  const serial7Tail = await page.evaluate(() => ({
    progRows: [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent),
    moreText: document.querySelector(".live-area .progress-more:not(.leaving)")?.textContent.trim() || "",
  }));
  assert(
    JSON.stringify(serial7Tail.progRows) === JSON.stringify(["End 1 done", "End 2 done", "End 3 done", "End 4 done", "End 5 cancelled", "End 6 working", "End 7 pending"]) &&
      !serial7Tail.moreText,
    `All 7 rows stay in order: ${JSON.stringify(serial7Tail)}`
  );

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "lf-prog-cap",
      progress: {
        updated: nowSec + 5,
        groups: [{
          title: "No working backfill",
          steps: [
            { id: "n1", title: "N1 done", status: "completed" },
            { id: "n2", title: "N2 done", status: "completed" },
            { id: "n3", title: "N3 done", status: "completed" },
            { id: "n4", title: "N4 done", status: "completed" },
            { id: "n5", title: "N5 done", status: "completed" },
            { id: "n6", title: "N6 pending", status: "pending" },
            { id: "n7", title: "N7 pending", status: "pending" },
          ],
        }],
      },
    });
  }, { nowSec });
  await page.waitForTimeout(350);
  const noWorkBackfill = await page.evaluate(() => ({
    progRows: [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent),
    moreText: document.querySelector(".live-area .progress-more:not(.leaving)")?.textContent.trim() || "",
  }));
  assert(
    JSON.stringify(noWorkBackfill.progRows) === JSON.stringify(["N1 done", "N2 done", "N3 done", "N4 done", "N5 done", "N6 pending", "N7 pending"]) &&
      !noWorkBackfill.moreText,
    `All 7 rows stay in order: ${JSON.stringify(noWorkBackfill)}`
  );

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "lf-prog-cap",
      progress: {
        updated: nowSec + 6,
        groups: [{
          steps: [
            { id: "h1", title: "Top 1", status: "completed" },
            { id: "h2", title: "Top 2", status: "working" },
            { id: "h2a", title: "Sub 2a", status: "working" },
            { id: "h3", title: "Top 3", status: "pending" },
          ],
        }],
      },
    });
  }, { nowSec });
  await page.waitForTimeout(350);
  const sub3 = await page.evaluate(() => ({
    progRows: [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent),
    moreText: document.querySelector(".live-area .progress-more:not(.leaving)")?.textContent.trim() || "",
  }));
  assert(
    JSON.stringify(sub3.progRows) === JSON.stringify(["Top 1", "Top 2", "Sub 2a", "Top 3"]) &&
      !sub3.moreText,
    `All 4 rows stay in order: ${JSON.stringify(sub3)}`
  );

  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "lf-prog-cap",
      progress: {
        updated: nowSec + 7,
        groups: [{
          steps: [
            { id: "j1", title: "J1 done", status: "completed" },
            { id: "j2", title: "J2 working", status: "working" },
            { id: "j2a", title: "Sub 2a", status: "working" },
            { id: "j3", title: "J3 pending", status: "pending" },
            { id: "j4", title: "J4 pending", status: "pending" },
            { id: "j5", title: "J5 pending", status: "pending" },
          ],
        }],
      },
    });
  }, { nowSec });
  await page.waitForTimeout(350);
  const sub5 = await page.evaluate(() => ({
    progRows: [...document.querySelectorAll(".live-area .live-card .progress-row:not(.leaving) .progress-title")].map((x) => x.textContent),
    moreText: document.querySelector(".live-area .progress-more:not(.leaving)")?.textContent.trim() || "",
    allRows: document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)").length,
  }));
  assert(
    JSON.stringify(sub5.progRows) === JSON.stringify(["J1 done", "J2 working", "Sub 2a", "J3 pending", "J4 pending", "J5 pending"]) &&
      !sub5.moreText && sub5.allRows === 6,
    `All 6 rows stay in order: ${JSON.stringify(sub5)}`
  );

  assert(errors.length === 0, `live footer redesign page errors: ${errors.join("; ")}`);
  await page.close();
  console.log("live footer redesign test: PASSED");
}

// Explicit messaging protocol (send_message / update_message / no_reply_needed, Option A cards,
// referenced_agent_ids hairline arc, multi-bubble stacking, attached_outputs, suggested_replies,
// button press receipt + reload hiding, and retired token-by-token streaming).
async function runExplicitMessagingTest(browser, baseUrl, outDir) {
  const errors = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const look = { shape: "compass", color: "#39429E", id: "lead-exp" };
  const members = [
    { name: "proto-be", label: "消息协议", conversation: "conv-be", shape: "code", color: "#215B8B", state: "idle" },
    { name: "sec-fix", label: "沙盒热修", conversation: "conv-sec", shape: "shield", color: "#1B695E", state: "idle" },
    { name: "shipper", label: "发版官", conversation: "conv-ship", shape: "rocket", color: "#A24A26", state: "idle" },
  ];

  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, colorScheme: "light" });
  page.on("pageerror", (e) => errors.push(`explicit pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`explicit console.error: ${m.text()}`); });
  const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
  await page.route("**/v1/fs/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: PNG_1X1 }));
  await page.addInitScript(() => {
    window.AGENTIX_API = location.origin;
    window.__posted = [];
    window.webkit = {
      messageHandlers: {
        swarm: { postMessage: (m) => window.__posted.push(m) },
      },
    };
  });
  await page.goto(`${baseUrl}/index.html?platform=ios`, { waitUntil: "networkidle" });
  const flush = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const futureMs = Date.now() + 145000;
  const baseItems = [
    { id: "old-u", ord: 1, kind: "user", ts: nowSec - 600, text: "旧协议测试" },
    { id: "old-a", ord: 2, kind: "agent", ts: nowSec - 595, text: "旧历史消息保持可读。" },
    { id: "u1", ord: 3, kind: "user", ts: nowSec - 120, text: "帮我核对 PR #2078 和发版进度" },
    // Running user_message must stay hidden until status === "done"
    { id: "um-run", ord: 4, kind: "tool", ts: nowSec - 115, tool: { name: "user_message", status: "running", msg: { ids: [], bubbles: ["不应渲染半截气泡"] } } },
    // Interim message + live plain text scratchpad (must not leak)
    { id: "scratch", ord: 5, kind: "agent", live: true, ts: nowSec - 112, text: "私有草稿绝不流式展示" },
    { id: "um-1", ord: 6, kind: "tool", ts: nowSec - 110, tool: {
      name: "user_message", status: "done",
      msg: {
        ids: ["msg_1", "msg_2"],
        head_id: "msg_1",
        bubbles: ["后端协议和 24 条单测已核对完。", "规格与 PR 附在下面，确认合并直接点卡片："],
        referenced_agent_ids: ["proto-be", "sec-fix", "shipper"],
        attached_outputs: [
          { kind: "file", ref: "/abs/docs/notes/duet-messaging-spec.md", title: "duet-messaging-spec.md" },
          { kind: "link", ref: "https://github.com/example/repo/pull/2078", title: "Explicit messaging (#2078)" },
          { kind: "file", ref: "/abs/artifacts/compare-mac.png", title: "Mac 对比图" },
        ],
        card: {
          blocks: [
            { type: "header", text: "合并 PR #2078 并推送 TestFlight", accessory: { type: "badge", text: "待确认", tone: "attention" } },
            { type: "fields", fields: [{ label: "目标分支", value: "main" }, { label: "测试门禁", value: "24 / 24 通过" }] },
            { type: "columns", columns: [{ label: "已用", value: "¥2,480" }, { label: "本批", value: "¥4,120" }, { label: "余量", value: "¥400" }] },
            { type: "table", headers: ["模型", "通过率", "花费"], rows: [["Opus 5.5", "64.2%", "¥1,850"], ["Neon 4", "61.7%", "¥1,190"]] },
            { type: "progress", label: "4 / 6 阶段", value: 72, max: 100 },
            { type: "route", carrier: "Metro Express", price: "$12", legs: [
              { date: "Sun\nDec 20", from: "North Station", to: "Harbor Central", dep: "09:30", arr: "10:20", duration: "50m", stops: ["Midtown", "Bayview"] },
              { from: "Harbor Central", to: "North Station", dep: "18:00", arr: "18:55", duration: "55m" },
            ] },
            { type: "time", label: "预计完成", timestamp: futureMs, style: "countdown" },
            { type: "section", text: "由 @proto-be 与 @shipper 联调确认。" },
            { type: "divider" },
            { type: "context", text: "已 rebase 最新安全热修" },
            { type: "actions", elements: [
              { type: "button", id: "merge_ship", label: "确认合并并发版", done_label: "已合并并发版", style: "primary" },
              { type: "button", id: "merge_only", label: "仅合并", done_label: "已合并", style: "default" },
              { type: "button", id: "reject", label: "退回", done_label: "已退回修改", style: "danger" },
            ] },
          ],
        },
        card_design: { layout: "decision", accent: "warn" },
        suggested_replies: ["好，按这个走", "先等等"],
        last_message: true,
        notify: true,
      },
    } },
  ];

  await page.evaluate(({ look, members, items }) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "exp-1", state: "idle", working: false, hasOlder: false, look, members, items });
  }, { look, members, items: baseItems });
  await flush();

  const initial = await page.evaluate(() => {
    const bodies = [...document.querySelectorAll(".agent-body")].map((e) => e.textContent.trim());
    const bodyEls = [...document.querySelectorAll(".agent-body")];
    const clusterGap = bodyEls.length >= 3
      ? Math.round((bodyEls[2].getBoundingClientRect().top - bodyEls[1].getBoundingClientRect().bottom) * 10) / 10
      : -1;
    const refChips = [...document.querySelectorAll('[data-block-type="ref-source"] .member-ref')].map((e) => e.textContent.trim());
    const clusterCont = document.querySelectorAll('[data-cluster-cont="1"]').length;
    const atts = document.querySelectorAll(".att-output-row").length;
    const card = document.querySelector('.icard[data-card-msg="msg_2"]');
    const qrs = [...document.querySelectorAll(".qr-chip")].map((e) => e.textContent.trim());
    return {
      bodies,
      clusterGap,
      refChips,
      clusterCont,
      atts,
      hasDecision: Boolean(card && card.classList.contains("decision")),
      fields: card ? card.querySelectorAll(".icard-field").length : 0,
      cols: card ? card.querySelectorAll(".icard-col").length : 0,
      tableRows: card ? card.querySelectorAll(".icard-table tbody tr").length : 0,
      progressW: card ? card.querySelector(".icard-progress-fill")?.style.width : "",
      routeLegs: card ? card.querySelectorAll(".icard-route-leg").length : 0,
      hasCountdown: Boolean(card && card.querySelector("[data-countdown-ts]")),
      btns: card ? card.querySelectorAll(".icard-btn").length : 0,
      primaryOnRight: (() => {
        if (!card) return false;
        const p = card.querySelector(".icard-btn.primary")?.getBoundingClientRect();
        const d = card.querySelector(".icard-btn.default")?.getBoundingClientRect();
        return Boolean(p && d && p.left > d.right);
      })(),
      qrs,
    };
  });
  assert(JSON.stringify(initial.bodies) === JSON.stringify(["旧历史消息保持可读。", "后端协议和 24 条单测已核对完。", "规格与 PR 附在下面，确认合并直接点卡片："]),
    `unexpected explicit bubbles: ${JSON.stringify(initial)}`);
  assert(JSON.stringify(initial.refChips) === JSON.stringify(["消息协议", "沙盒热修", "发版官"]),
    `referenced_agent_ids hairline arc chips mismatch: ${JSON.stringify(initial.refChips)}`);
  assert(initial.clusterCont === 1 && initial.clusterGap >= 3.5 && initial.clusterGap <= 4.5 &&
    initial.atts === 2 && initial.hasDecision && initial.fields === 2 &&
    initial.cols === 3 && initial.tableRows === 2 && initial.progressW === "72%" && initial.routeLegs === 2 &&
    initial.hasCountdown && initial.btns === 3 && initial.primaryOnRight && JSON.stringify(initial.qrs) === JSON.stringify(["好，按这个走", "先等等"]),
    `card/outputs/qr render mismatch: ${JSON.stringify(initial)}`);

  // Verify Mac platform keeps the exact same 4 px same-cluster bubble gap, Duet-aligned Mac type
  // scale (15/13.5/12/13 px), plush 10x15 bubble padding, and two-layer card/chip elevation shadows.
  const macMetrics = await page.evaluate(() => {
    document.documentElement.dataset.platform = "mac";
    const els = [...document.querySelectorAll(".agent-body")];
    const gap = els.length >= 3
      ? Math.round((els[2].getBoundingClientRect().top - els[1].getBoundingClientRect().bottom) * 10) / 10
      : -1;
    const root = getComputedStyle(document.documentElement);
    const body = els[1] ? getComputedStyle(els[1]) : null;
    const body2 = els[2] ? getComputedStyle(els[2]) : null;
    const card = document.querySelector('.icard[data-card-msg="msg_2"]');
    const chip = document.querySelector(".qr-chip");
    const att = document.querySelector(".att-output-row");
    const attSub = att ? getComputedStyle(att.querySelector(".att-output-sub")).display : "";
    const attImg = document.querySelector(".att-media-group img[data-att-img]");
    const hoverBar = document.querySelector('.transcript-blocks [data-block-type="agent"] .msg-hover-bar');
    const out = {
      gap,
      bodySize: body?.fontSize,
      maxWidth: body?.maxWidth,
      b1BL: body?.borderBottomLeftRadius,
      b2TL: body2?.borderTopLeftRadius,
      padY: body?.paddingTop,
      padX: body?.paddingLeft,
      fontUi: root.getPropertyValue("--font-ui").trim(),
      fontSub: root.getPropertyValue("--font-sub").trim(),
      fontCode: root.getPropertyValue("--font-code").trim(),
      lineCode: root.getPropertyValue("--line-code").trim(),
      cardShadow: card ? getComputedStyle(card).boxShadow : "",
      chipShadow: chip ? getComputedStyle(chip).boxShadow : "",
      attShadow: att ? getComputedStyle(att).boxShadow : "",
      attSub,
      attImgSrc: attImg ? attImg.getAttribute("src") : "",
      hasHoverBar: Boolean(hoverBar && hoverBar.querySelectorAll(".msg-hover-btn").length === 3),
    };
    document.documentElement.dataset.platform = "ios";
    return out;
  });
  assert(macMetrics.gap >= 3.5 && macMetrics.gap <= 4.5, `Mac cluster bubble gap must be ~4px, got ${macMetrics.gap}`);
  assert(macMetrics.bodySize === "15px" && macMetrics.maxWidth === "100%" &&
    macMetrics.b1BL === "8px" && macMetrics.b2TL === "8px" &&
    macMetrics.padY === "10px" && macMetrics.padX === "15px" &&
    macMetrics.fontUi === "13.5px" && macMetrics.fontSub === "12px" && macMetrics.lineCode === "1.5",
    `Mac desktop typography/bubble metrics mismatch: ${JSON.stringify(macMetrics)}`);
  assert(macMetrics.cardShadow.includes("rgba(0, 0, 0, 0.06)") && macMetrics.cardShadow.includes("rgba(0, 0, 0, 0.08)"),
    `icard must carry two-layer elevation shadow: ${macMetrics.cardShadow}`);
  assert(macMetrics.chipShadow.includes("rgba(0, 0, 0, 0.06)") && macMetrics.attShadow.includes("rgba(0, 0, 0, 0.06)"),
    `chips/outputs must carry elevation shadow: ${JSON.stringify({ chip: macMetrics.chipShadow, att: macMetrics.attShadow })}`);
  assert(macMetrics.attSub === "block" && macMetrics.attImgSrc.includes("/v1/fs/abs/artifacts/compare-mac.png") && macMetrics.hasHoverBar,
    `inline image / two-line doc card / hover bar mismatch: ${JSON.stringify(macMetrics)}`);

  // Click inline image attached_output -> posts previewImage with resolved URL
  await page.click(".att-media-tile[data-att-media-idx]");
  const imgAct = await page.evaluate(() => window.__posted.find((m) => m.action === "previewImage"));
  assert(imgAct && imgAct.urls?.[0]?.includes("/v1/fs/abs/artifacts/compare-mac.png") && imgAct.index === 0,
    `inline image click failed: ${JSON.stringify(imgAct)}`);

  if (outDir) {
    await page.waitForTimeout(260);
    fs.mkdirSync(outDir, { recursive: true });
    await page.screenshot({ path: path.join(outDir, "explicit-iphone-light.png"), fullPage: true });
  }

  // Click attachment file row -> posts openFileLink
  await page.click('.att-output-row[data-open-file-path]');
  const fileAct = await page.evaluate(() => window.__posted.find((m) => m.action === "openFileLink"));
  assert(fileAct && fileAct.path === "/abs/docs/notes/duet-messaging-spec.md", `file output click failed: ${JSON.stringify(fileAct)}`);

  // Click card primary button -> in-place receipt + exact wire message
  await page.click('.icard-btn[data-icard-action="merge_ship"]');
  await flush();
  const afterPress = await page.evaluate(() => ({
    sent: window.__posted.filter((m) => m.action === "send").map((m) => m.text),
    receipt: document.querySelector('.icard[data-card-msg="msg_2"] .icard-receipt')?.textContent.trim() || "",
    btnsLeft: document.querySelectorAll('.icard[data-card-msg="msg_2"] .icard-btn').length,
    badge: document.querySelector('.icard[data-card-msg="msg_2"] .icard-badge')?.textContent.trim() || "",
  }));
  assert(afterPress.sent.includes('Pressed the button "确认合并并发版" (action_id: merge_ship) on card msg_2.'),
    `card press wire format wrong: ${JSON.stringify(afterPress)}`);
  assert(afterPress.receipt.includes("已合并并发版") && afterPress.btnsLeft === 0 && afterPress.badge === "Confirmed",
    `card in-place receipt state wrong: ${JSON.stringify(afterPress)}`);

  // Click suggested reply -> sends chip text and dismisses chips immediately (blocking double tap)
  await page.click('.qr-chip[data-quick-reply="好，按这个走"]');
  await flush();
  const qrImmediate = await page.evaluate(() => ({
    sent: window.__posted.filter((m) => m.action === "send").map((m) => m.text),
    activeQr: document.querySelectorAll('[data-block-type="quick-replies"]:not(.leaving) .qr-chip').length,
  }));
  await page.waitForFunction(() => document.querySelectorAll(".qr-chip").length === 0, null, { timeout: 2000 }).catch(() => {});
  const qrAfterFade = await page.evaluate(() => document.querySelectorAll(".qr-chip").length);
  assert(qrImmediate.sent.includes("好，按这个走") && qrImmediate.activeQr === 0 && qrAfterFade === 0,
    `quick reply tap failed: ${JSON.stringify({ qrImmediate, qrAfterFade })}`);

  // Reload session with transcript-persisted button press + silent update_message + silent no_reply_needed wake
  const reloadedItems = [
    ...baseItems,
    { id: "u-press", ord: 7, kind: "user", ts: nowSec - 100, text: 'Pressed the button "确认合并并发版" (action_id: merge_ship) on card msg_2.' },
    { id: "upd-1", ord: 8, kind: "tool", ts: nowSec - 90, tool: {
      name: "update_message", status: "done",
      msg: {
        message_id: "msg_2",
        text: "已合并并完成原地静默更新。",
        card: {
          blocks: [
            { type: "header", text: "合并 PR #2078 并推送 TestFlight", accessory: { type: "badge", text: "已就绪", tone: "positive" } },
            { type: "progress", label: "6 / 6 阶段完成", value: 100, max: 100 },
            { type: "actions", elements: [{ type: "button", id: "merge_ship", label: "确认合并并发版", done_label: "已合并并发版", style: "primary" }] },
          ],
        },
      },
    } },
    { id: "w-silent", ord: 9, kind: "wake", source: "timer", ts: nowSec - 20, text: "" },
    { id: "nr-1", ord: 10, kind: "tool", ts: nowSec - 19, tool: { name: "no_reply_needed", status: "done", msg: { reason: "nothing_to_add" } } },
    { id: "nr-done", ord: 11, kind: "agent", ts: nowSec - 18, text: "Done." },
  ];
  await page.evaluate(({ look, members, items }) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "exp-reload", state: "idle", working: false, hasOlder: false, look, members, items });
  }, { look, members, items: reloadedItems });
  await flush();
  const reloaded = await page.evaluate(() => ({
    userTexts: [...document.querySelectorAll(".user-text")].map((e) => e.textContent.trim()),
    bodies: [...document.querySelectorAll(".agent-body")].map((e) => e.textContent.trim()),
    badge: document.querySelector('.icard[data-card-msg="msg_2"] .icard-badge')?.textContent.trim() || "",
    progressW: document.querySelector('.icard[data-card-msg="msg_2"] .icard-progress-fill')?.style.width || "",
    receipt: document.querySelector('.icard[data-card-msg="msg_2"] .icard-receipt')?.textContent.trim() || "",
    orphanWakes: document.querySelectorAll('[data-block-type="source"]').length,
    qrLeft: document.querySelectorAll(".qr-chip").length,
  }));
  assert(!reloaded.userTexts.some((t) => t.startsWith("Pressed the button")),
    `raw machine button-press user bubble must be hidden on reload: ${JSON.stringify(reloaded)}`);
  assert(!reloaded.bodies.includes("Done."),
    `no_reply_needed turn must never leak trailing plain-text Done. bubble: ${JSON.stringify(reloaded)}`);
  assert(reloaded.bodies.includes("已合并并完成原地静默更新。") && reloaded.badge === "已就绪" &&
    reloaded.progressW === "100%" && reloaded.receipt.includes("已合并并发版") && reloaded.orphanWakes === 0 && reloaded.qrLeft === 0,
    `reload receipt / update_message / no_reply_needed failed: ${JSON.stringify(reloaded)}`);

  // Working explicit-messaging session with no_reply_needed + commentary "Done.":
  // commentaryStart must stop at prior explicit tools and closeTurn must never render plain-text Done.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-working-no-done", state: "working", working: true, hasOlder: false, look, members,
      items: [
        { id: "w1", ord: 1, kind: "inbox", sender: "@worker-a", ts: nowSec - 120, text: "peer update 1" },
        { id: "nr1", ord: 2, kind: "tool", ts: nowSec - 119, tool: { name: "no_reply_needed", status: "done", msg: { reason: "nothing_to_add" } } },
        { id: "c1", ord: 3, kind: "commentary", ts: nowSec - 118, text: "Done." },
        { id: "w2", ord: 4, kind: "inbox", sender: "@worker-b", ts: nowSec - 90, text: "peer update 2" },
        { id: "nr2", ord: 5, kind: "tool", ts: nowSec - 89, tool: { name: "no_reply_needed", status: "done", msg: { reason: "duplicate" } } },
        { id: "c2", ord: 6, kind: "commentary", ts: nowSec - 88, text: "Done." },
        { id: "u3", ord: 7, kind: "user", ts: nowSec - 60, text: "看下进展" },
        { id: "um3", ord: 8, kind: "tool", ts: nowSec - 58, tool: { name: "user_message", status: "done", msg: { ids: ["msg_50"], head_id: "msg_50", bubbles: ["已核对完毕。"], last_message: true } } },
        { id: "c3", ord: 9, kind: "commentary", ts: nowSec - 57, text: "Done." },
        { id: "w4", ord: 10, kind: "inbox", sender: "@worker-c", ts: nowSec - 30, text: "silent edit trigger" },
        { id: "upd4", ord: 11, kind: "tool", ts: nowSec - 29, tool: { name: "update_message", status: "done", msg: { message_id: "msg_50", text: "已核对完毕（最新）。" } } },
        { id: "c4", ord: 12, kind: "commentary", ts: nowSec - 28, text: "Done." },
        { id: "w5", ord: 13, kind: "inbox", sender: "@worker-d", ts: nowSec - 5, text: "live wake" },
        { id: "nr5", ord: 14, kind: "tool", ts: nowSec - 4, tool: { name: "no_reply_needed", status: "done", msg: { reason: "nothing_to_add" } } },
        { id: "c5", ord: 15, kind: "commentary", ts: nowSec - 3, text: "Done." },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const workingExplicit = await page.evaluate(() => ({
    bodies: [...document.querySelectorAll(".agent-body")].map((e) => e.textContent.trim()),
  }));
  assert(
    workingExplicit.bodies.length === 1 && workingExplicit.bodies[0] === "已核对完毕（最新）。",
    `working explicit session leaked plain-text Done. bubbles: ${JSON.stringify(workingExplicit)}`,
  );

  if (outDir) {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(260);
    await page.screenshot({ path: path.join(outDir, "explicit-iphone-dark.png"), fullPage: true });
  }

  // Strict referenced_agent_ids arc rule:
  // - New-protocol user_message with NO referenced_agent_ids draws ZERO .turn-source arcs even after
  //   timer/task/System/inbox wakes or >5-min gaps.
  // - Legacy pre-cutover history (wake + plain agent reply) keeps its old .turn-source alarm arc.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-arcs", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        // Legacy pre-cutover timer wake -> keeps old alarm arc
        { id: "leg-w", ord: 1, kind: "wake", source: "timer", ts: nowSec - 1200, text: "" },
        { id: "leg-a", ord: 2, kind: "agent", ts: nowSec - 1195, text: "旧定时巡检完成。" },
        // Explicit timer wake WITHOUT referenced_agent_ids (and >5 min gap) -> ZERO arc
        { id: "exp-w1", ord: 3, kind: "wake", source: "timer", ts: nowSec - 600, text: "" },
        { id: "exp-m1", ord: 4, kind: "tool", ts: nowSec - 595, tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_10"], head_id: "msg_10", bubbles: ["定时巡检无异常。"], referenced_agent_ids: [], last_message: true },
        } },
        // Explicit System inbox wake WITHOUT referenced_agent_ids (and >5 min gap) -> ZERO arc
        { id: "exp-w2", ord: 5, kind: "inbox", sender: "agentix", ts: nowSec - 100, text: "System notice" },
        { id: "exp-m2", ord: 6, kind: "tool", ts: nowSec - 95, tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_11"], head_id: "msg_11", bubbles: ["系统状态已确认。"], last_message: true },
        } },
        // Explicit peer inbox wake WITH referenced_agent_ids -> ONLY referenced_agent_ids arc
        { id: "exp-w3", ord: 7, kind: "inbox", sender: "@sec-fix", ts: nowSec - 30, text: "peer update" },
        { id: "exp-m3", ord: 8, kind: "tool", ts: nowSec - 25, tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_12"], head_id: "msg_12", bubbles: ["已同步发版官进度。"], referenced_agent_ids: ["shipper"], last_message: true },
        } },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const arcAudit = await page.evaluate(() => {
    const els = [...document.querySelectorAll(".agent-body")];
    const separateGap = els.length >= 3
      ? Math.round((els[2].getBoundingClientRect().top - els[1].getBoundingClientRect().bottom) * 10) / 10
      : -1;
    return {
      allArcs: document.querySelectorAll(".turn-source").length,
      legacyArcs: document.querySelectorAll('[data-block-type="source"] .turn-source').length,
      timeOnlyArcs: document.querySelectorAll(".turn-source.turn-time").length,
      refArcs: document.querySelectorAll('[data-block-type="ref-source"] .turn-source').length,
      refNames: [...document.querySelectorAll('[data-block-type="ref-source"] .member-ref')].map((e) => e.textContent.trim()),
      separateGap,
    };
  });
  assert(arcAudit.allArcs === 2 && arcAudit.legacyArcs === 1 && arcAudit.timeOnlyArcs === 0 &&
    arcAudit.refArcs === 1 && JSON.stringify(arcAudit.refNames) === JSON.stringify(["发版官"]) &&
    arcAudit.separateGap >= 7.5 && arcAudit.separateGap <= 8.5,
    `strict referenced_agent_ids arc / separate-bubble gap failed: ${JSON.stringify(arcAudit)}`);

  // Standalone Markdown table / code-block / rule bubbles in multi-bubble explicit messages must
  // fill the full reading column on both iPhone (390px) and Mac (900px) instead of collapsing under
  // fit-content + container-type: inline-size (invalid nested :has regression guard), while short
  // prose bubbles continue hugging their text and wide tables scroll inside the bubble without page overflow.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-standalone-blocks", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "sb-1", ord: 1, kind: "tool", ts: nowSec - 10, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_20", "msg_21", "msg_22", "msg_23", "msg_24", "msg_25"],
            head_id: "msg_20",
            bubbles: [
              "估一下，分实测和推算。",
              "| 方式 | 单轮耗时 | 说明 |\n|---|---|---|\n| 原生思维链 | 14.5 秒 | 实测基线 |\n| 我们的方案 | 105-148 秒 | 完整解码 |\n| 洪峰的方案 | 约 4.5 分钟 | 主链最多 5 步 |",
              "| 阶段 | 模型 | 延迟 | 吞吐 | 备注 |\n|---|---|---|---|---|\n| Prefill | Gemini 4 Neon | 1.2s | 120 tok/s | 长上下文预填充阶段 |\n| Decode | Gemini 4 Neon | 14.5s | 42 tok/s | 完整思维链输出 |",
              "```bash\nwhoami\n```",
              "```python\ndef compute_latency(steps: int, base_ms: int = 14500) -> float:\n    return (base_ms + steps * 48000) / 1000.0\n```",
              "---",
            ],
            last_message: true,
          },
        } },
      ],
    });
  }, { look, members, nowSec });
  await flush();

  const measureStandalone = () => {
    const colW = Math.round(document.querySelector(".transcript-blocks").getBoundingClientRect().width);
    const slots = [...document.querySelectorAll('.transcript-blocks [data-block-type="agent"]')];
    return {
      colW,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      bubbles: slots.map((slot) => {
        const body = slot.querySelector(".agent-body");
        const tbl = slot.querySelector(".md-table-wrap");
        const code = slot.querySelector(".md-code");
        return {
          slotW: Math.round(slot.getBoundingClientRect().width),
          bodyW: body ? Math.round(body.getBoundingClientRect().width) : 0,
          tblW: tbl ? Math.round(tbl.getBoundingClientRect().width) : 0,
          tblScrollW: tbl ? tbl.scrollWidth : 0,
          codeW: code ? Math.round(code.getBoundingClientRect().width) : 0,
        };
      }),
    };
  };

  const iosStandalone = await page.evaluate(measureStandalone);
  assert(iosStandalone.pageOverflow <= 0 && iosStandalone.colW >= 340 && iosStandalone.bubbles.length === 6,
    `iPhone standalone block layout setup failed: ${JSON.stringify(iosStandalone)}`);
  assert(iosStandalone.bubbles[0].bodyW < iosStandalone.colW - 40,
    `iPhone short prose bubble should still hug its text: ${JSON.stringify(iosStandalone.bubbles[0])}`);
  assert(iosStandalone.bubbles[1].bodyW >= iosStandalone.colW - 2 && iosStandalone.bubbles[1].tblW >= iosStandalone.colW - 2,
    `iPhone standalone table bubble collapsed: ${JSON.stringify(iosStandalone.bubbles[1])} (colW=${iosStandalone.colW})`);
  assert(iosStandalone.bubbles[2].bodyW >= iosStandalone.colW - 2 && iosStandalone.bubbles[2].tblW >= iosStandalone.colW - 2 &&
    iosStandalone.bubbles[2].tblScrollW > iosStandalone.bubbles[2].tblW,
    `iPhone wide standalone table bubble failed width/scroll check: ${JSON.stringify(iosStandalone.bubbles[2])} (colW=${iosStandalone.colW})`);
  assert(iosStandalone.bubbles[3].bodyW >= iosStandalone.colW - 2 && iosStandalone.bubbles[3].codeW >= iosStandalone.colW - 2,
    `iPhone standalone short code bubble collapsed/shrank: ${JSON.stringify(iosStandalone.bubbles[3])} (colW=${iosStandalone.colW})`);
  assert(iosStandalone.bubbles[4].bodyW >= iosStandalone.colW - 2 && iosStandalone.bubbles[4].codeW >= iosStandalone.colW - 2,
    `iPhone standalone long code bubble shrank: ${JSON.stringify(iosStandalone.bubbles[4])} (colW=${iosStandalone.colW})`);
  assert(iosStandalone.bubbles[5].bodyW >= iosStandalone.colW - 2,
    `iPhone standalone hr bubble collapsed: ${JSON.stringify(iosStandalone.bubbles[5])} (colW=${iosStandalone.colW})`);

  await page.setViewportSize({ width: 900, height: 844 });
  await page.evaluate(() => { document.documentElement.dataset.platform = "mac"; });
  await flush();
  const macStandalone = await page.evaluate(measureStandalone);
  assert(macStandalone.pageOverflow <= 0 && macStandalone.colW >= 700 && macStandalone.bubbles.length === 6,
    `Mac standalone block layout setup failed: ${JSON.stringify(macStandalone)}`);
  assert(macStandalone.bubbles[0].bodyW < macStandalone.colW - 100,
    `Mac short prose bubble should still hug its text: ${JSON.stringify(macStandalone.bubbles[0])}`);
  assert(macStandalone.bubbles[1].bodyW >= macStandalone.colW - 2 && macStandalone.bubbles[1].tblW >= macStandalone.colW - 2,
    `Mac standalone table bubble collapsed: ${JSON.stringify(macStandalone.bubbles[1])} (colW=${macStandalone.colW})`);
  assert(macStandalone.bubbles[2].bodyW >= macStandalone.colW - 2 && macStandalone.bubbles[2].tblW >= macStandalone.colW - 2,
    `Mac wide standalone table bubble collapsed: ${JSON.stringify(macStandalone.bubbles[2])} (colW=${macStandalone.colW})`);
  assert(macStandalone.bubbles[3].bodyW >= macStandalone.colW - 2 && macStandalone.bubbles[3].codeW >= macStandalone.colW - 2,
    `Mac standalone short code bubble collapsed/shrank: ${JSON.stringify(macStandalone.bubbles[3])} (colW=${macStandalone.colW})`);
  assert(macStandalone.bubbles[4].bodyW >= macStandalone.colW - 2 && macStandalone.bubbles[4].codeW >= macStandalone.colW - 2,
    `Mac standalone long code bubble shrank: ${JSON.stringify(macStandalone.bubbles[4])} (colW=${macStandalone.colW})`);
  assert(macStandalone.bubbles[5].bodyW >= macStandalone.colW - 2,
    `Mac standalone hr bubble collapsed: ${JSON.stringify(macStandalone.bubbles[5])} (colW=${macStandalone.colW})`);
  await page.evaluate(() => { document.documentElement.dataset.platform = "ios"; });
  await page.setViewportSize({ width: 390, height: 844 });

  // Sequential multi-bubble entrance & zero-replay remap regression (duet-protocol-ui#29):
  // - Single explicit send_message emitting 5+ sibling blocks (ref-source + 3 bubbles + quick-replies,
  //   or 2 bubbles + card) must still animate smoothly in strictly non-decreasing top-to-bottom order.
  // - Remapping the live item id to its persisted DB id must reuse DOM nodes with zero animation replay.
  const entranceAudit = await page.evaluate(async ({ look, members, nowSec }) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-seq", state: "working", working: true, hasOlder: false, look, members,
      items: [{ id: "u-seq", ord: 1, kind: "user", ts: nowSec - 20, text: "帮我拆成几段说明" }],
    });
    await wait(350);

    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-seq", state: "idle", working: false,
      upsert: [{ id: "live-seq-1", ord: 2, kind: "tool", ts: nowSec - 10, tool: {
        name: "user_message", status: "done",
        msg: {
          ids: ["msg_30", "msg_31", "msg_32"], head_id: "msg_30",
          bubbles: ["第一段先给结论。", "第二段展开细节。", "第三段补上验证结果。"],
          referenced_agent_ids: ["proto-be"],
          suggested_replies: ["继续", "先等等"],
          last_message: true,
        },
      } }],
    });
    await raf();
    const burst5 = [...document.querySelectorAll('[data-slot="blocks"] > [data-block-id^="live-seq-1:"]')].map((el) => ({
      id: el.dataset.blockId,
      type: el.dataset.blockType,
      pop: el.classList.contains("bubble-pop"),
      delay: parseFloat(el.style.animationDelay || "0") || 0,
    }));

    await wait(700);
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-seq", state: "idle", working: false,
      remove: ["live-seq-1"],
      upsert: [{ id: "saved-seq-1", ord: 2, kind: "tool", ts: nowSec - 10, tool: {
        name: "user_message", status: "done",
        msg: {
          ids: ["msg_30", "msg_31", "msg_32"], head_id: "msg_30",
          bubbles: ["第一段先给结论。", "第二段展开细节。", "第三段补上验证结果。"],
          referenced_agent_ids: ["proto-be"],
          suggested_replies: ["继续", "先等等"],
          last_message: true,
        },
      } }],
    });
    await raf();
    const remapReplay = [...document.querySelectorAll('[data-slot="blocks"] > [data-block-id^="saved-seq-1:"]')]
      .filter((el) => el.classList.contains("bubble-pop") || el.classList.contains("fade-in")).length;

    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-seq", state: "idle", working: false,
      upsert: [{ id: "live-seq-2", ord: 3, kind: "tool", ts: nowSec - 5, tool: {
        name: "user_message", status: "done",
        msg: {
          ids: ["msg_33", "msg_34"], head_id: "msg_33",
          bubbles: ["请确认下面操作。", "点按钮即可执行："],
          card: { blocks: [{ type: "header", text: "确认发版" }, { type: "actions", elements: [{ type: "button", id: "ok", label: "确认", style: "primary" }] }] },
          last_message: true,
        },
      } }],
    });
    await raf();
    const withCard = [...document.querySelectorAll('[data-slot="blocks"] > [data-block-id^="live-seq-2:"]')].map((el) => ({
      id: el.dataset.blockId,
      type: el.dataset.blockType,
      pop: el.classList.contains("bubble-pop"),
      delay: parseFloat(el.style.animationDelay || "0") || 0,
    }));
    return { burst5, remapReplay, withCard };
  }, { look, members, nowSec });
  assert(entranceAudit.burst5.length === 5 && entranceAudit.burst5.every((b) => b.pop) &&
    entranceAudit.burst5[0].delay === 0 && entranceAudit.burst5[1].delay === 0 &&
    entranceAudit.burst5[2].delay > entranceAudit.burst5[1].delay &&
    entranceAudit.burst5[3].delay > entranceAudit.burst5[2].delay &&
    entranceAudit.burst5[4].delay > entranceAudit.burst5[3].delay,
    `5-block explicit burst must animate sequentially top-to-bottom: ${JSON.stringify(entranceAudit.burst5)}`);
  assert(entranceAudit.remapReplay === 0,
    `remapping live user_message to persisted DB id must not replay animations (replayed=${entranceAudit.remapReplay})`);
  assert(entranceAudit.withCard.length === 3 && entranceAudit.withCard.every((b) => b.pop) &&
    entranceAudit.withCard[0].delay === 0 &&
    entranceAudit.withCard[1].delay > entranceAudit.withCard[0].delay &&
    entranceAudit.withCard[2].delay > entranceAudit.withCard[1].delay,
    `bubbles + card must animate in strict top-to-bottom order: ${JSON.stringify(entranceAudit.withCard)}`);

  // Bottom-send auto-scroll regression on iPhone 390px (duet-protocol-ui#29):
  // Sending from the bottom with keyboard up (including animated composer height clearDraft dock without
  // settled:true, and even after a tiny near-bottom wheel/touch jitter) must glide the transcript up so
  // the newly sent user bubble sits completely above the composer with zero manual scroll needed.
  const sendScrollAudit = await page.evaluate(async ({ look, members, nowSec }) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const items = [];
    for (let i = 0; i < 18; i += 1) {
      items.push({ id: `su${i}`, ord: i * 2 + 1, kind: "user", ts: nowSec - 600 + i * 20, text: `用户问题 ${i} 测试底部发消息自动上移` });
      items.push({ id: `sa${i}`, ord: i * 2 + 2, kind: "agent", ts: nowSec - 590 + i * 20, text: `助手回复 ${i}：撑开多屏高度以覆盖底部滚动场景。` });
    }
    window.SwarmChat.receive({ type: "setSession", sessionId: "exp-send-scroll", state: "idle", working: false, hasOlder: false, look, members, items });
    window.SwarmChat.receive({ type: "dock", height: 420, keyboard: 300, panel: [10, 370, 110], settled: true });
    await wait(450);

    // 1. Multi-line draft grows composer -> user taps Send -> composerSent + animated dock shrink (no settled) + optimistic user bubble
    // Deterministically hold `growHeight` WAAPI at 25% (~50% eased height) so headless low-Hz rAF displays
    // still verify genuine mid-flight height unfold & scroll tracking (fails on any 0ms teleport or skipped growHeight).
    window.SwarmChat.receive({ type: "dock", height: 444, keyboard: 300, panel: [10, 370, 134], duration: 0.32 });
    await wait(40);
    const startY = Math.round(window.scrollY);
    window.SwarmChat.receive({ type: "composerSent" });
    window.SwarmChat.receive({ type: "dock", height: 420, keyboard: 300, panel: [10, 370, 110], duration: 0.32 });
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-send-scroll", state: "idle", working: false,
      upsert: [{ id: "local-send-1", ord: 3000000001, kind: "user", live: true, local: "sending", ts: nowSec, text: "刚发的这条消息必须自动顶到输入框上面\n第二行测试\n第三行拉开明显高度方便采样中间帧" }],
    });
    await new Promise((r) => requestAnimationFrame(r));
    const el1 = document.querySelector('[data-block-id="local-send-1"]');
    const growAnim = el1 ? el1.getAnimations()[0] : null;
    const animDur = growAnim ? Number(growAnim.effect.getComputedTiming().duration) || 0 : 0;
    let midH = 0;
    let midY = startY;
    if (growAnim && animDur > 0) {
      growAnim.pause();
      growAnim.currentTime = animDur * 0.25;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      midH = Math.round(el1.getBoundingClientRect().height);
      midY = Math.round(window.scrollY);
      growAnim.play();
      await Promise.allSettled([growAnim.finished]);
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await wait(120);
    const composerTop = window.innerHeight - 420;
    const r1 = el1 ? el1.getBoundingClientRect() : null;
    const finalH = r1 ? Math.round(r1.height) : 0;
    const finalY = Math.round(window.scrollY);

    // 2. Slight near-bottom upward jitter (35px, unpinning stickToBottom) -> user still visually at bottom and taps Send
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -35 }));
    window.scrollTo(0, Math.max(0, window.scrollY - 35));
    await wait(40);
    const stickyAfterJitter = window.SwarmChat.getState().stickToBottom;
    window.SwarmChat.receive({ type: "composerSent" });
    window.SwarmChat.receive({ type: "dock", height: 420, keyboard: 300, panel: [10, 370, 110], duration: 0.32 });
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-send-scroll", state: "working", working: true,
      upsert: [{ id: "local-send-2", ord: 3000000002, kind: "user", live: true, local: "sending", ts: nowSec + 2, text: "工作态连发也要完整露出" }],
    });
    // Wait for renderChat to mount local-send-2, its growHeight/user-in animations to finish, and
    // bottomJump/scrollFrame to settle (clamshell Macs throttle rAF to ~5Hz, so fixed wait(450)
    // can fire before renderChat + 280ms growHeight + 316ms bottomJump complete).
    await new Promise((r) => requestAnimationFrame(r));
    const el2 = document.querySelector('[data-block-id="local-send-2"]');
    if (el2) await Promise.allSettled(el2.getAnimations().map((a) => a.finished));
    await wait(160);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const r2 = el2?.getBoundingClientRect();
    const dist = Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight));
    return {
      composerTop,
      startY,
      animDur,
      midH,
      midY,
      finalH,
      finalY,
      b1Top: r1 ? Math.round(r1.top) : -1,
      b1Bottom: r1 ? Math.round(r1.bottom) : 9999,
      stickyAfterJitter,
      b2Top: r2 ? Math.round(r2.top) : -1,
      b2Bottom: r2 ? Math.round(r2.bottom) : 9999,
      dist,
    };
  }, { look, members, nowSec });
  assert(sendScrollAudit.b1Top >= 0 && sendScrollAudit.b1Bottom <= sendScrollAudit.composerTop,
    `sent user bubble #1 fell behind composer: ${JSON.stringify(sendScrollAudit)}`);
  assert(sendScrollAudit.animDur >= 200 &&
    sendScrollAudit.midH > 4 && sendScrollAudit.midH < sendScrollAudit.finalH - 4 &&
    sendScrollAudit.midY > sendScrollAudit.startY + 2 && sendScrollAudit.midY < sendScrollAudit.finalY - 2,
    `bottom send to idle chat must glide smoothly via growHeight instead of 0ms teleporting: ${JSON.stringify(sendScrollAudit)}`);
  assert(sendScrollAudit.stickyAfterJitter === false && sendScrollAudit.b2Top >= 0 &&
    sendScrollAudit.b2Bottom <= sendScrollAudit.composerTop && sendScrollAudit.dist <= 2,
    `sent user bubble #2 after near-bottom jitter failed to scroll into view: ${JSON.stringify(sendScrollAudit)}`);

  // Same-session setSession refresh (`refreshedSnapshot`) & interactive card morphBox regressions:
  // 1. Opening a cached chat and receiving a same-session `setSession` with newly arrived tail bubbles
  //    must animate ONLY the newly arrived tail sequentially without re-animating history.
  // 2. Clicking a card choice radio updates in place (same DOM node, no innerHTML teardown);
  //    clicking an action button morphs card height smoothly into the receipt bar via `morphBox`.
  const refreshAndMorphAudit = await page.evaluate(async ({ look, members, nowSec }) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const baseItems = [
      { id: "rf-u1", ord: 1, kind: "user", ts: nowSec - 120, text: "先查旧记录" },
      { id: "rf-a1", ord: 2, kind: "agent", ts: nowSec - 110, text: "旧回复一条" },
    ];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-refresh", state: "idle", working: false, hasOlder: false, look, members,
      items: baseItems,
    });
    await wait(360);
    // Same-session full snapshot refresh bringing 2 new bubbles + an interactive choice card
    const newItems = baseItems.concat([
      { id: "rf-new-1", ord: 3, kind: "tool", ts: nowSec - 10, tool: {
        name: "user_message", status: "done",
        msg: {
          ids: ["msg_rf1", "msg_rf2"], head_id: "msg_rf1",
          bubbles: ["离屏期间刚到的第一段消息。", "紧跟着的第二段消息，选个方案吧："],
          card: { blocks: [{ type: "header", text: "方案确认" }] },
          card_design: {
            pick_button_id: "opt_a",
            options: [
              { id: "opt_a", label: "方案 A", note: "短说明。", tradeoff: "最稳妥。" },
              { id: "opt_b", label: "方案 B", note: "这是一段明显更长、会撑高两三行的详细说明文案，用来验证卡片平滑变形高度。", tradeoff: "平滑展开更明显，且保留原 DOM 节点。" },
            ],
          },
          last_message: true,
        },
      } },
    ]);
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-refresh", state: "idle", working: false, hasOlder: false, look, members,
      items: newItems,
    });
    await raf();
    const oldReplayed = [...document.querySelectorAll('[data-block-id="rf-u1"], [data-block-id="rf-a1"]')]
      .filter((el) => el.classList.contains("bubble-pop") || el.classList.contains("user-in") || el.classList.contains("fade-in")).length;
    const newBlocks = [...document.querySelectorAll('[data-slot="blocks"] > [data-block-id^="rf-new-1:"]')].map((el) => ({
      id: el.dataset.blockId,
      type: el.dataset.blockType,
      pop: el.classList.contains("bubble-pop"),
      delay: parseFloat(el.style.animationDelay || "0") || 0,
    }));

    const waitAnims = async (el) => {
      if (!el) return;
      await Promise.allSettled(el.getAnimations().map((a) => a.finished));
      await new Promise((r) => requestAnimationFrame(r));
    };

    await wait(650);
    // Click second radio option -> must keep the exact same button DOM element (in-place update)
    const radioB = document.querySelector('.icard-radio[data-icard-choice-id="opt_b"]');
    const hBeforeRadio = document.querySelector('.icard')?.getBoundingClientRect().height || 0;
    radioB.click();
    await new Promise((r) => requestAnimationFrame(r));
    const sameRadioNode = document.querySelector('.icard-radio[data-icard-choice-id="opt_b"]') === radioB;
    const radioChecked = radioB.getAttribute("aria-checked") === "true";
    const radioMorphAnims = document.querySelector('.icard')?.getAnimations().length || 0;
    await waitAnims(document.querySelector('.icard'));
    const hAfterRadio = document.querySelector('.icard')?.getBoundingClientRect().height || 0;

    // Click confirm button -> card must morph height smoothly into receipt bar
    const primaryBtn = document.querySelector('.icard-btn.primary');
    primaryBtn.click();
    await new Promise((r) => requestAnimationFrame(r));
    const cardEl = document.querySelector('.icard');
    const receiptMorphAnims = cardEl ? cardEl.getAnimations().length : 0;
    const receiptElBeforeEcho = document.querySelector('.icard-receipt');
    const hasReceipt = Boolean(receiptElBeforeEcho);
    const receiptPrimaryBefore = Boolean(receiptElBeforeEcho && receiptElBeforeEcho.classList.contains("tone-primary"));
    const receiptLabelBefore = receiptElBeforeEcho ? receiptElBeforeEcho.textContent.trim() : "";

    // Server echo of the button press arrives mid-morph -> must NOT tear down the receipt or double-morph.
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-refresh",
      upsert: [{
        id: "live-card-press-1", ord: 4, kind: "user", ts: nowSec - 5, live: true,
        text: 'Pressed the button "方案 B" (action_id: opt_b) on card msg_rf2.',
      }],
    });
    await new Promise((r) => requestAnimationFrame(r));
    const receiptElAfterEcho = document.querySelector('.icard-receipt');
    const receiptPreservedOnEcho = receiptElAfterEcho === receiptElBeforeEcho;
    const receiptPrimaryAfter = Boolean(receiptElAfterEcho && receiptElAfterEcho.classList.contains("tone-primary"));
    const receiptLabelAfter = receiptElAfterEcho ? receiptElAfterEcho.textContent.trim() : "";
    await waitAnims(document.querySelector('.icard'));

    // Optimistic send -> rapid server echo (`local: "sending"` -> `live: true`) must NOT strip `.user-in` or rewrite DOM,
    // AND must smoothly morph `.live-shell` from resting avatar out into `.working-capsule`.
    const tUserStart = performance.now();
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-refresh",
      upsert: [{ id: "local-echo-1", ord: 5, kind: "user", ts: nowSec - 2, local: "sending", text: "Verify echo preserves send animation" }],
    });
    await new Promise((r) => requestAnimationFrame(r));
    const liveShell = document.querySelector('.live-shell');
    const liveRestToCapAnims = liveShell ? liveShell.getAnimations().map((a) => a.effect?.getKeyframes?.() || []) : [];
    const userWrapBefore = document.querySelector('[data-block-id="local-echo-1"]');
    const userBubbleBefore = userWrapBefore ? userWrapBefore.querySelector('.user-bubble') : null;
    const userInBefore = Boolean(userWrapBefore && userWrapBefore.classList.contains("user-in"));
    let userChildMutations = 0;
    const userObs = userWrapBefore ? new MutationObserver((list) => {
      for (const m of list) if (m.type === "childList") userChildMutations += 1;
    }) : null;
    if (userObs) userObs.observe(userWrapBefore, { childList: true });
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-refresh",
      upsert: [{ id: "live-echo-1", ord: 5, kind: "user", ts: nowSec - 2, live: true, text: "Verify echo preserves send animation" }],
      remove: ["local-echo-1"],
    });
    await new Promise((r) => requestAnimationFrame(r));
    if (userObs) userObs.disconnect();
    const userEchoElapsedMs = Math.round(performance.now() - tUserStart);
    const userWrapAfter = document.querySelector('[data-block-id="live-echo-1"]');
    const userBubbleAfter = userWrapAfter ? userWrapAfter.querySelector('.user-bubble') : null;
    const userSameWrap = Boolean(userWrapAfter && userWrapAfter === userWrapBefore);
    const userSameBubble = Boolean(userBubbleAfter && userBubbleAfter === userBubbleBefore);
    const userInStillPresent = Boolean(userWrapAfter && userWrapAfter.classList.contains("user-in"));
    // If throttled headless rAF exceeded the 360ms cleanup timer, DOM & childList immutability still prove no teardown.
    const userInPreservedOnEcho = userSameWrap && userSameBubble && userChildMutations === 0 &&
      (userEchoElapsedMs >= 320 || userInStillPresent);

    // Live area working-capsule tool width change morphs smoothly with clamped borderRadius;
    // clicking the capsule opens Agent Detail Steps tab without expanding inline.
    await waitAnims(liveShell);
    window.__posted.length = 0;
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-refresh", state: "working", working: true,
      upsert: [{ id: "t-morph-1", ord: 6, kind: "tool", ts: nowSec - 1, tool: { name: "shell", status: "running", title: "Running comprehensive simulator animation check" } }],
    });
    await new Promise((r) => requestAnimationFrame(r));
    const liveWidthAnims = liveShell ? liveShell.getAnimations() : [];
    const liveWidthMorphCount = liveWidthAnims.length;
    const allMorphKfs = liveRestToCapAnims.flat().concat(liveWidthAnims.flatMap((a) => a.effect?.getKeyframes?.() || []));
    const maxRadiusInMorph = allMorphKfs.reduce((m, kf) => Math.max(m, parseFloat(kf.borderRadius) || 0), 0);
    await waitAnims(liveShell);
    liveShell.click();
    await new Promise((r) => requestAnimationFrame(r));
    const capsuleOpenSteps = window.__posted.some((m) => m.action === "agentMenu" && m.tab === "steps");
    const capsuleStill40 = liveShell ? Math.round(liveShell.getBoundingClientRect().height) === 40 : false;
    await waitAnims(liveShell);

    // Explicit multi-bubble + card while working=true, followed immediately by working=false (quick-replies):
    // quick-replies must inherit positive stagger delay so it does not jump ahead of the card above it.
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-refresh",
      upsert: [{
        id: "rf-stagger-um", ord: 7, kind: "tool", ts: nowSec,
        tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_st1", "msg_st2", "msg_st3"], head_id: "msg_st1",
            bubbles: ["First explicit reply bubble.", "Second explicit reply bubble.", "Third explicit reply bubble."],
            card: { blocks: [{ type: "header", text: "Confirm release" }] },
            suggested_replies: ["Continue", "Review"],
            last_message: true,
          },
        },
      }],
    });
    await new Promise((r) => requestAnimationFrame(r));
    const tUmRendered = performance.now();
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-refresh", state: "idle", working: false,
    });
    await new Promise((r) => requestAnimationFrame(r));
    const qrWaitElapsedMs = Math.round(performance.now() - tUmRendered);
    const qrEl = document.querySelector('[data-block-id="rf-stagger-um:qr"]');
    const qrDelayMs = qrEl ? (parseFloat(qrEl.style.animationDelay || "0") || 0) : -1;

    return {
      oldReplayed, newBlocks, sameRadioNode, radioChecked, radioMorphAnims, hBeforeRadio, hAfterRadio,
      receiptMorphAnims, hasReceipt, receiptPrimaryBefore, receiptPrimaryAfter, receiptLabelBefore, receiptLabelAfter, receiptPreservedOnEcho,
      userInBefore, userSameWrap, userSameBubble, userChildMutations, userInStillPresent, userEchoElapsedMs, userInPreservedOnEcho,
      liveRestToCapCount: liveRestToCapAnims.length, liveWidthMorphCount, maxRadiusInMorph, capsuleOpenSteps, capsuleStill40,
      qrDelayMs, qrWaitElapsedMs,
    };
  }, { look, members, nowSec });
  assert(refreshAndMorphAudit.oldReplayed === 0,
    `same-session setSession refresh must not replay animations on existing history: ${JSON.stringify(refreshAndMorphAudit)}`);
  assert(refreshAndMorphAudit.newBlocks.length === 3 && refreshAndMorphAudit.newBlocks.every((b) => b.pop) &&
    refreshAndMorphAudit.newBlocks[0].delay === 0 &&
    refreshAndMorphAudit.newBlocks[1].delay > refreshAndMorphAudit.newBlocks[0].delay &&
    refreshAndMorphAudit.newBlocks[2].delay > refreshAndMorphAudit.newBlocks[1].delay,
    `same-session setSession refresh must animate newly arrived tail blocks sequentially: ${JSON.stringify(refreshAndMorphAudit.newBlocks)}`);
  assert(refreshAndMorphAudit.sameRadioNode && refreshAndMorphAudit.radioChecked && refreshAndMorphAudit.hAfterRadio > refreshAndMorphAudit.hBeforeRadio,
    `icard radio click must update DOM in place with smooth height change: ${JSON.stringify(refreshAndMorphAudit)}`);
  assert(refreshAndMorphAudit.hasReceipt && refreshAndMorphAudit.receiptMorphAnims > 0,
    `icard button -> receipt transition must animate card height via morphBox: ${JSON.stringify(refreshAndMorphAudit)}`);
  assert(refreshAndMorphAudit.receiptPreservedOnEcho && refreshAndMorphAudit.receiptPrimaryBefore &&
    refreshAndMorphAudit.receiptPrimaryAfter && refreshAndMorphAudit.receiptLabelBefore === refreshAndMorphAudit.receiptLabelAfter,
    `icard receipt must stay intact without double morph or style loss when press echo arrives: ${JSON.stringify(refreshAndMorphAudit)}`);
  assert(refreshAndMorphAudit.userInBefore && refreshAndMorphAudit.userInPreservedOnEcho,
    `server echo replacing local sending user item must not strip .user-in or rewrite DOM: ${JSON.stringify(refreshAndMorphAudit)}`);
  assert(refreshAndMorphAudit.liveRestToCapCount > 0 && refreshAndMorphAudit.liveWidthMorphCount > 0 &&
    refreshAndMorphAudit.maxRadiusInMorph <= 24 &&
    refreshAndMorphAudit.capsuleOpenSteps && refreshAndMorphAudit.capsuleStill40,
    `liveArea rest->capsule->width must morph smoothly with clamped borderRadius (<=24px) and tap opens Steps without expanding: ${JSON.stringify(refreshAndMorphAudit)}`);
  assert(refreshAndMorphAudit.qrDelayMs > 0 || refreshAndMorphAudit.qrWaitElapsedMs >= 330,
    `quick-replies arriving on trailing working=false patch must stagger after sibling card: ${JSON.stringify(refreshAndMorphAudit)}`);

  // Zero-layout-shift guard for all inline chat images:
  // Single attached_outputs image, 2-image grid, Markdown inline image, and unsized user photo
  // must reserve their exact final height BEFORE bytes arrive so opening a chat never jumps scroll.
  let releaseDelayedImgs;
  const imgGate = new Promise((r) => { releaseDelayedImgs = r; });
  const delayedShapes = {
    "att-tall.png": [700, 1200],
    "att-wide-1.png": [1600, 900],
    "att-wide-2.png": [1200, 800],
    "md-chart.png": [1400, 900],
    "user-unsized.png": [1200, 1600],
  };
  await page.route("**/v1/fs/delayed-img/*", async (route) => {
    await imgGate;
    const name = route.request().url().split("/").pop();
    const [w, h] = delayedShapes[name] || [800, 600];
    await route.fulfill({ status: 200, contentType: "image/png", body: solidPng(w, h) });
  });
  await page.evaluate(() => { try { window.localStorage.removeItem("swarm.imgDims.v1"); } catch (_) {} });
  await page.setViewportSize({ width: 768, height: 900 });
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-img-reserve", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "iu1", ord: 1, kind: "user", ts: nowSec - 40, text: "无宽高用户单图",
          media: [{ id: "um1", name: "user-unsized.png", mime: "image/png", url: `${location.origin}/v1/fs/delayed-img/user-unsized.png`, thumbUrl: `${location.origin}/v1/fs/delayed-img/user-unsized.png` }] },
        { id: "ia1", ord: 2, kind: "tool", ts: nowSec - 30, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_im1"], head_id: "msg_im1",
            bubbles: ["正文内联图：\n\n![chart](file:///delayed-img/md-chart.png)"],
            attached_outputs: [{ kind: "file", ref: "/delayed-img/att-tall.png", title: "单张附件图" }],
          },
        } },
        { id: "ia2", ord: 3, kind: "tool", ts: nowSec - 20, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_im2"], head_id: "msg_im2",
            bubbles: ["两张对比附件图："],
            attached_outputs: [
              { kind: "file", ref: "/delayed-img/att-wide-1.png", title: "左图" },
              { kind: "file", ref: "/delayed-img/att-wide-2.png", title: "右图" },
            ],
            last_message: true,
          },
        } },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const measureImgReserve = () => page.evaluate(() => {
    const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
    const imgs = [...document.querySelectorAll(".user-media-tile img, .att-media-tile img, .transcript-blocks .md img[data-md-img]")];
    return {
      scrollHeight: document.documentElement.scrollHeight,
      loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
      total: imgs.length,
      userTile: rect(document.querySelector(".user-media-tile")),
      attSingle: rect(document.querySelector(".att-media-group.single .att-media-tile")),
      attSingleImg: rect(document.querySelector(".att-media-group.single .att-media-tile img")),
      attGridImgs: [...document.querySelectorAll(".att-media-group.grid .att-media-tile img")].map(rect),
      mdImg: rect(document.querySelector(".transcript-blocks .md img[data-md-img]")),
    };
  });
  const imgBefore = await measureImgReserve();
  assert(imgBefore.total === 5 && imgBefore.loaded === 0,
    `delayed images must all be pending before release: ${JSON.stringify(imgBefore)}`);
  assert(imgBefore.userTile[1] >= 150 && imgBefore.attSingleImg[1] >= 200 && imgBefore.mdImg[1] >= 200,
    `images must reserve full height before loading: ${JSON.stringify(imgBefore)}`);
  releaseDelayedImgs();
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll(".user-media-tile img, .att-media-tile img, .transcript-blocks .md img[data-md-img]")];
    return imgs.length === 5 && imgs.every((i) => i.complete && i.naturalWidth > 0);
  });
  await page.waitForTimeout(160);
  const imgAfter = await measureImgReserve();
  assert(imgBefore.scrollHeight === imgAfter.scrollHeight,
    `inline image load shifted page scrollHeight: ${imgBefore.scrollHeight} -> ${imgAfter.scrollHeight} (${JSON.stringify({ imgBefore, imgAfter })})`);
  assert(JSON.stringify(imgBefore.attSingle) === JSON.stringify(imgAfter.attSingle) &&
    JSON.stringify(imgBefore.attSingleImg) === JSON.stringify(imgAfter.attSingleImg) &&
    JSON.stringify(imgBefore.attGridImgs) === JSON.stringify(imgAfter.attGridImgs) &&
    JSON.stringify(imgBefore.mdImg) === JSON.stringify(imgAfter.mdImg) &&
    JSON.stringify(imgBefore.userTile) === JSON.stringify(imgAfter.userTile),
    `inline image boxes changed size after load: ${JSON.stringify({ imgBefore, imgAfter })}`);

  // Re-opening the same session picks up cached natural dimensions on frame 0 (.sized)
  await page.evaluate(({ look, members }) => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "exp-other", state: "idle", working: false, hasOlder: false, look, members, items: [] });
  }, { look, members });
  await flush();
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-img-reserve", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "ia1", ord: 1, kind: "tool", ts: nowSec - 10, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_im3"], head_id: "msg_im3",
            bubbles: ["再次打开同一张竖图："],
            attached_outputs: [{ kind: "file", ref: "/delayed-img/att-tall.png", title: "单张附件图" }],
            last_message: true,
          },
        } },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const cachedAudit = await page.evaluate(() => {
    const tile = document.querySelector(".att-media-group.single .att-media-tile");
    const r = tile ? tile.getBoundingClientRect() : null;
    return { sized: Boolean(tile && tile.classList.contains("sized")), w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0 };
  });
  assert(cachedAudit.sized && cachedAudit.w === 175 && cachedAudit.h > 300,
    `reopened session should apply cached tall aspect box immediately: ${JSON.stringify(cachedAudit)}`);

  assert(errors.length === 0, `explicit messaging page errors: ${errors.join("; ")}`);
  await page.close();
  console.log("explicit messaging test: PASSED");
}

// Unified centered timeline events & time separators (the user picked Option B, 2026-12-18).
async function runChatEventsTest(browser, baseUrl, outDir) {
  const now = new Date();
  const y0 = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 21, 14, 0).getTime() / 1000);
  const t0 = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 12, 0).getTime() / 1000);
  const fixtures = [
    { id: "u1", ord: 1, kind: "user", ts: y0, text: "帮我核对一下 PR #2111 跨回收的 48h 费用聚合，旧会话有没有算漏？" },
    {
      id: "m1", ord: 2, kind: "tool", ts: y0 + 180,
      tool: {
        name: "user_message", status: "done",
        msg: { ids: ["msg_1"], head_id: "msg_1", bubbles: ["核对完了，近 48h 退役的旧会话会按 `?also=` 自动合并进来，单测和线上实测都对齐。"], last_message: true },
      },
    },
    // Raw /compact next to a native compacted event must deduplicate into one boundary event, zero blue bubble.
    { id: "ucmp", ord: 3, kind: "user", ts: y0 + 300, text: "/compact" },
    { id: "ev1", ord: 4, kind: "event", event: "compacted", ts: y0 + 305, text: "上下文已压缩", meta: { trigger: "auto" } },
    { id: "u2", ord: 5, kind: "user", ts: t0, text: "好，把发布清单发成卡片给我确认一下。" },
    {
      id: "m2", ord: 6, kind: "tool", ts: t0 + 30,
      tool: {
        name: "user_message", status: "done",
        msg: {
          ids: ["msg_2"], head_id: "msg_2", bubbles: ["合入 PR #2111 并部署上线"], last_message: true,
          card: {
            blocks: [
              { type: "header", text: "合入 PR #2111 并部署上线", accessory: { type: "badge", text: "盲审通过", tone: "positive" } },
              { type: "fields", fields: [{ label: "变更范围", value: "swarmd + runner + App" }, { label: "测试验证", value: "234 单测全绿" }] },
              { type: "actions", elements: [
                { type: "button", id: "hold", label: "暂缓", done_label: "已暂缓", style: "default" },
                { type: "button", id: "merge_ship", label: "合并并部署", done_label: "已合并并部署", style: "primary" },
              ] },
            ],
          },
        },
      },
    },
    // User taps the card 1 min later (< 15m): no extra time-sep, renders card_action event + card receipt.
    { id: "upress", ord: 7, kind: "user", ts: t0 + 75, text: 'Pressed the button "合并并部署" (action_id: merge_ship) on card msg_2.' },
    {
      id: "m3", ord: 8, kind: "tool", ts: t0 + 180,
      tool: {
        name: "user_message", status: "done",
        msg: { ids: ["msg_3"], head_id: "msg_3", bubbles: ["已合入 main 并部署 swarmd 和 cloud runner，客户端已交 release 排入下一版 TestFlight。"], last_message: true },
      },
    },
    // Bare /recycle next to a native recycled event 2 hours later: 15m+ time-sep + single recycled event.
    { id: "urec", ord: 9, kind: "user", ts: t0 + 2 * 3600 + 8 * 60, text: "/recycle" },
    { id: "ev2", ord: 10, kind: "event", event: "recycled", ts: t0 + 2 * 3600 + 8 * 60, text: "上下文已回收", meta: { trigger: "manual" } },
    {
      id: "m4", ord: 11, kind: "tool", ts: t0 + 2 * 3600 + 8 * 60 + 12,
      tool: {
        name: "user_message", status: "done",
        msg: { ids: ["msg_4"], head_id: "msg_4", bubbles: ["0.6.513 已构建完成，回收后历史聊天记录保持连续，可正常往上翻看。"], last_message: true },
      },
    },
    // Cross-engine move event + 20m late explicit agent reply with mid-turn compaction & pre-compaction
    // private scratchpad (P1 regression: scratchpad before mid-turn compacted must stay hidden!).
    { id: "ev3", ord: 12, kind: "event", event: "moved", ts: t0 + 2 * 3600 + 10 * 60, text: "已切换至 Codex GPT-5.4", meta: { to_model: "Codex GPT-5.4" } },
    { id: "u2b", ord: 12.2, kind: "user", ts: t0 + 2 * 3600 + 28 * 60, text: "帮我跑全量回归单测。" },
    { id: "draft_pre", ord: 12.4, kind: "agent", ts: t0 + 2 * 3600 + 28 * 60 + 5, text: "PRIVATE_PRE_COMPACT_SCRATCHPAD" },
    { id: "ev_mid", ord: 12.6, kind: "event", event: "compacted", ts: t0 + 2 * 3600 + 29 * 60, text: "上下文已压缩", meta: { trigger: "auto" } },
    {
      id: "m5", ord: 13, kind: "tool", ts: t0 + 2 * 3600 + 30 * 60,
      tool: {
        name: "user_message", status: "done",
        msg: { ids: ["msg_5"], head_id: "msg_5", bubbles: ["后端回归单测已跑完，234 项全部通过。"], last_message: true },
      },
    },
    // Legacy historical /compact without native event still renders as a compacted event, never a blue user bubble.
    { id: "ucmp_legacy", ord: 14, kind: "user", ts: t0 + 2 * 3600 + 32 * 60, text: "/compact" },
    { id: "u3", ord: 15, kind: "user", ts: t0 + 2 * 3600 + 33 * 60, text: "漂亮，准备合入吧。" },
  ];

  const cases = [
    { name: "ios-light", platform: "ios", scheme: "light", viewport: { width: 393, height: 852 } },
    { name: "ios-dark", platform: "ios", scheme: "dark", viewport: { width: 393, height: 852 } },
    { name: "mac-light", platform: "mac", scheme: "light", viewport: { width: 900, height: 860 } },
    { name: "mac-dark", platform: "mac", scheme: "dark", viewport: { width: 900, height: 860 } },
  ];

  for (const c of cases) {
    const page = await webkitPage(browser, { viewport: c.viewport, colorScheme: c.scheme, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      window.webkit = { messageHandlers: { swarm: { postMessage() {} } } };
    });
    await page.goto(`${baseUrl}/index.html?demo=none&platform=${c.platform}`, { waitUntil: "networkidle" });
    await page.evaluate(({ platform, items }) => {
      window.SwarmChat.receive({ type: "init", platform });
      window.SwarmChat.receive({
        type: "setSession",
        sessionId: "chat-events-test",
        state: "idle",
        hasOlder: false,
        items,
      });
    }, { platform: c.platform, items: fixtures });
    await page.waitForTimeout(200);

    const got = await page.evaluate(() => ({
      seps: [...document.querySelectorAll(".time-sep")].map((el) => el.textContent.trim()),
      userTimes: document.querySelectorAll(".user-time").length,
      bareArcs: document.querySelectorAll(".turn-source.turn-time").length,
      userTexts: [...document.querySelectorAll(".block-user .user-text")].map((el) => el.textContent.trim()),
      agentTexts: [...document.querySelectorAll(".agent-body")].map((el) => el.textContent.trim()),
      receipt: document.querySelector('.icard[data-card-msg="msg_2"] .icard-receipt')?.textContent.trim() || "",
      events: [...document.querySelectorAll(".chat-event")].map((el) => ({
        kind: el.dataset.eventKind || "",
        text: el.querySelector(".ev-label")?.textContent.trim() || "",
        boundary: el.classList.contains("is-boundary"),
        rules: el.querySelectorAll(".ev-rule").length,
        hasIcon: Boolean(el.querySelector(".ev-icon")),
      })),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }));

    assert(errors.length === 0, `${c.name}: page errors ${errors.join("; ")}`);
    assert(!got.overflow, `${c.name}: horizontal overflow detected`);
    assert(got.userTimes === 0, `${c.name}: scattered .user-time should be 0, got ${got.userTimes}`);
    assert(got.bareArcs === 0, `${c.name}: bare .turn-source.turn-time should be 0, got ${got.bareArcs}`);
    assert(got.seps.length === 4 && /^Yesterday \d\d:\d\d$/.test(got.seps[0]) && /^Today \d\d:\d\d$/.test(got.seps[1]) &&
      /^\d\d:\d\d$/.test(got.seps[2]) && /^\d\d:\d\d$/.test(got.seps[3]),
      `${c.name}: expected 4 centered time seps (yesterday, today, 2h recycle gap, 20m agent reply gap), got ${JSON.stringify(got.seps)}`);
    assert(got.userTexts.length === 4 &&
      !got.userTexts.some((t) => /^\/(compact|recycle)\b/i.test(t) || t.startsWith("Pressed the button")),
      `${c.name}: /compact, /recycle, and card press must never appear as blue user bubbles: ${JSON.stringify(got.userTexts)}`);
    assert(!got.agentTexts.some((t) => t.includes("PRIVATE_PRE_COMPACT_SCRATCHPAD")),
      `${c.name}: pre-compaction private scratchpad must stay hidden in explicit turn: ${JSON.stringify(got.agentTexts)}`);
    assert(got.receipt.includes("已合并并部署"), `${c.name}: card receipt should still show settled label: ${got.receipt}`);
    assert(got.events.length === 6, `${c.name}: expected 6 timeline events, got ${JSON.stringify(got.events)}`);
    assert(got.events[0].kind === "compacted" && got.events[0].text === "Context compacted" && got.events[0].boundary && got.events[0].rules === 2 && got.events[0].hasIcon,
      `${c.name}: compacted boundary check failed: ${JSON.stringify(got.events[0])}`);
    assert(got.events[1].kind === "card_action" && got.events[1].text === 'Selected "合并并部署"' && !got.events[1].boundary && got.events[1].rules === 0 && got.events[1].hasIcon,
      `${c.name}: card_action inline event check failed: ${JSON.stringify(got.events[1])}`);
    assert(got.events[2].kind === "recycled" && got.events[2].text === "Context recycled" && got.events[2].boundary && got.events[2].rules === 2 && got.events[2].hasIcon,
      `${c.name}: recycled boundary check failed: ${JSON.stringify(got.events[2])}`);
    assert(got.events[3].kind === "moved" && got.events[3].text === "Switched to Codex GPT-5.4" && got.events[3].boundary && got.events[3].rules === 2 && got.events[3].hasIcon,
      `${c.name}: moved boundary check failed: ${JSON.stringify(got.events[3])}`);
    assert(got.events[4].kind === "compacted" && got.events[4].text === "Context compacted" && got.events[4].boundary && got.events[4].rules === 2,
      `${c.name}: mid-turn compacted check failed: ${JSON.stringify(got.events[4])}`);
    assert(got.events[5].kind === "compacted" && got.events[5].text === "Context compacted" && got.events[5].boundary && got.events[5].rules === 2,
      `${c.name}: legacy /compact fallback check failed: ${JSON.stringify(got.events[5])}`);

    // Verify Chinese localization override (`lang: "zh"`) switches built-in labels cleanly.
    if (c.name === cases[0].name) {
      await page.evaluate(({ platform, payload }) => {
        window.SwarmChat.receive({ type: "init", platform, lang: "zh" });
        window.SwarmChat.receive(payload);
      }, { platform: c.platform, payload: { type: "setSession", sessionId: "events-demo-zh", title: "Release", state: "idle", working: false, items: fixtures } });
      await page.waitForTimeout(120);
      const zh = await page.evaluate(() => ({
        lang: document.documentElement.dataset.lang,
        seps: [...document.querySelectorAll(".time-sep")].map((el) => el.textContent.trim()),
        events: [...document.querySelectorAll(".chat-event .ev-label")].map((el) => el.textContent.trim()),
      }));
      assert(zh.lang === "zh" && /^昨天 \d\d:\d\d$/.test(zh.seps[0]) && zh.events[0] === "上下文已压缩" && zh.events[2] === "上下文已回收" && zh.events[3] === "已切换至 Codex GPT-5.4",
        `zh localization check failed: ${JSON.stringify(zh)}`);
    }

    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(80);
      await page.screenshot({ path: path.join(outDir, `chat-events-${c.name}.png`), fullPage: true });
    }
    await page.close();
  }
  console.log("chat events test: PASSED");
}

// Fixed-height Editorial Paper live status card (Option B, 2026-12-18):
// - Locked outer height (228px iPhone, 214px Mac) across streaming thinking, tool calls, Progress, and Steps
// - Agent badge anchored top-left (tap opens AgentMenu without cycling the card)
// - Full multi-paragraph thinking + chronological tool calls in `.live-stream` with NO pinned bottom tool bar
// - Whole-card tap cycles Live -> Progress -> Steps -> Live (skipping Progress when absent), direct tab jump,
//   drag-to-scroll does not cycle, and resting folds back to the bare 32pt left-aligned avatar.
async function runStatusCardTest(browser, baseUrl) {
  const errors = [];
  for (const cfg of [
    { name: "ios", platform: "ios", width: 393, height: 852, wantH: 228 },
    { name: "mac", platform: "mac", width: 1024, height: 760, wantH: 214 },
  ]) {
    const page = await webkitPage(browser, { viewport: { width: cfg.width, height: cfg.height }, colorScheme: "light", deviceScaleFactor: 2 });
    page.on("pageerror", (e) => errors.push(`${cfg.name} pageerror: ${e.message}`));
    await page.goto(`${baseUrl}/index.html?demo=none&platform=${cfg.platform}`, { waitUntil: "networkidle" });
    await sendDock(page);
    const flush = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const nowSec = Math.floor(Date.now() / 1000);
    const look = { shape: "layout", color: "#39429E", state: "working", pose: "", conversation: "sc-1" };
    const members = [{ name: "agentix-lead", label: "Lead", conversation: "c-lead", shape: "compass", color: "#215B8B", state: "waiting" }];
    const progress = {
      updated: nowSec,
      groups: [{
        steps: [
          { id: "p1", title: "查阅历史实现", status: "completed" },
          { id: "p2", title: "同步 @agentix-lead 进展", status: "working" },
          { id: "p3", title: "跑门禁回归", status: "pending" },
        ],
      }],
    };
    const measure = () => page.evaluate(() => {
      const area = document.querySelector(".live-area");
      const shell = area?.querySelector(".live-shell");
      const av = area?.querySelector(".live-avatar");
      const capBody = area?.querySelector(".live-capsule-body");
      const sr = shell?.getBoundingClientRect();
      const ar = av?.getBoundingClientRect();
      const cs = shell ? getComputedStyle(shell) : null;
      const capCs = capBody ? getComputedStyle(capBody) : null;
      return {
        workingCapsule: Boolean(area?.classList.contains("working-capsule")),
        waitingCapsule: Boolean(area?.classList.contains("waiting-capsule")),
        plainLeak: Boolean(document.querySelector(".live-status-plain")),
        shellW: sr ? Math.round(sr.width) : 0,
        shellH: sr ? Math.round(sr.height) : 0,
        shellBg: cs ? cs.backgroundColor : "",
        shellRadius: cs ? parseFloat(cs.borderTopLeftRadius) : 0,
        avLeft: sr && ar ? Math.round(ar.left - sr.left) : -1,
        avTop: sr && ar ? Math.round(ar.top - sr.top) : -1,
        hasLiveSource: Boolean(area?.querySelector(".live-source")),
        capVisible: Boolean(capBody && !capBody.hidden && capBody.getBoundingClientRect().width > 0),
        capHasIcon: Boolean(capBody?.querySelector(".live-capsule-ico")),
        capText: (capBody?.querySelector(".live-capsule-text")?.textContent || "").trim(),
        capAnim: capCs ? capCs.animationName : "",
      };
    });

    // 1. Working state is a fixed 40px fluid Paper capsule (no inline expansion, continuous icon+text shimmer).
    await page.evaluate(({ look, members, progress, nowSec }) => {
      window.__swarmSent = [];
      window.SwarmChat.receive({
        type: "setSession", sessionId: "sc-1", state: "working", working: true, hasOlder: false, look, members, progress,
        items: [
          { id: "u1", ord: 1, kind: "user", ts: nowSec - 30, text: "开始重做状态卡" },
          { id: "t1", ord: 2, kind: "thought", live: true, ts: nowSec - 20, text: "**核查数据链路**\n\n先确认 `runner.py` 是否继续推送完整思维链。" },
        ],
      });
    }, { look, members, progress, nowSec });
    await flush();
    const capInit = await measure();
    assert(capInit.workingCapsule && !capInit.waitingCapsule && !capInit.plainLeak && !capInit.hasLiveSource &&
      capInit.shellH === 40 && capInit.shellRadius >= 18 && capInit.capVisible && capInit.capHasIcon &&
      capInit.capAnim === "live-capsule-shimmer" && capInit.capText === "核查数据链路",
      `${cfg.name}: working state must be 40px fluid shimmering capsule: ${JSON.stringify(capInit)}`);

    const waitMorph = () => page.evaluate(async () => {
      const shell = document.querySelector(".live-area .live-shell");
      if (!shell) return;
      await Promise.allSettled(shell.getAnimations().map((a) => a.finished));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });

    // Grow thinking + append inline tool call: capsule stays locked at 40px height
    await page.evaluate(({ nowSec }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "sc-1", working: true,
        upsert: [
          {
            id: "t1", ord: 2, kind: "thought", live: false, ts: nowSec - 20,
            text: "**核查数据链路**\n\n先确认 `runner.py` 是否继续推送完整思维链。\n\n**确认固定高度**\n\n锁定胶囊高度避免聊天流跳动。",
          },
          { id: "tool1", ord: 3, kind: "tool", ts: nowSec - 10, tool: { name: "run_command", status: "running", icon: "terminal", act: ["Check", "Check"], detail: "how data-platform is set in Web/app.js", secs: 1.2 } },
        ],
      });
    }, { nowSec });
    await flush();
    await waitMorph();
    const capLong = await measure();
    assert(capLong.workingCapsule && capLong.shellH === 40 && capLong.capText === "Check how data-platform is set in Web/app.js",
      `${cfg.name}: working capsule keeps full natural summary at 40px: ${JSON.stringify(capLong)}`);

    // Clicking avatar inside capsule opens Agent Detail Status tab WITHOUT expanding capsule
    await page.evaluate(() => { window.__swarmSent = []; });
    await page.locator(".live-area .live-avatar").click();
    await flush();
    const capAfterAv = await page.evaluate(() => ({
      stillCap: Boolean(document.querySelector(".live-area.working-capsule")),
      shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
      menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    }));
    assert(capAfterAv.stillCap && capAfterAv.shellH === 40 && capAfterAv.menus.length === 1 && capAfterAv.menus[0].tab === "status",
      `${cfg.name}: avatar click in capsule opens Status tab without expanding: ${JSON.stringify(capAfterAv)}`);

    // Clicking capsule body opens Agent Detail Steps tab WITHOUT expanding inline
    await page.evaluate(() => { window.__swarmSent = []; });
    await page.locator(".live-capsule-body").click();
    await flush();
    const capAfterBody = await page.evaluate(() => ({
      stillCap: Boolean(document.querySelector(".live-area.working-capsule")),
      shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
      menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    }));
    assert(capAfterBody.stillCap && capAfterBody.shellH === 40 && capAfterBody.menus.length === 1 && capAfterBody.menus[0].tab === "steps",
      `${cfg.name}: capsule body click opens Steps tab without expanding: ${JSON.stringify(capAfterBody)}`);

    // Verify fluid width adapts (short phrase narrower than long phrase) + domain-agnostic general phrase rules
    const phraseChecks = [
      [{ id: "p-th", ord: 4, kind: "thought", live: true, ts: nowSec - 9, text: "**Inspecting diff statistics**\n\nChecking lines." }, "Inspecting diff statistics"],
      [{ id: "p-em", ord: 5, kind: "thought", live: true, ts: nowSec - 8, text: "**MAJOR FINDING.**\n\nDetails." }, "Thinking"],
      [{ id: "p-if", ord: 6, kind: "tool", ts: nowSec - 7, tool: { name: "run_command", status: "running", icon: "terminal", act: ["Check", "Check"], detail: "if origin/main moved" } }, "Check if origin/main moved"],
      [{ id: "p-zh", ord: 7, kind: "tool", ts: nowSec - 6, tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Run"], detail: "核对等价性实验日志中的数字" } }, "核对等价性实验日志中的数字"],
      [{ id: "p-sh", ord: 8, kind: "tool", ts: nowSec - 5, tool: { name: "node_exec", status: "running", icon: "terminal", act: ["Run on build-box", "Run on build-box"], detail: "set -euo pipefail; cd /tmp && python3 - <<'PY'" } }, "Run Python on build-box"],
      [{ id: "p-uu", ord: 9, kind: "tool", ts: nowSec - 4, tool: { name: "read_file", status: "running", icon: "description", act: ["Read", "Read"], detail: "21ab7bf8-6cee-4050-8408-89ee2b88da73.wav" } }, "Read audio"],
      [{ id: "p-b1", ord: 10, kind: "tool", ts: nowSec - 3, tool: { name: "check", status: "running", icon: "terminal", act: ["Check a command", "Check a command"], detail: "+1" } }, "Check command"],
    ];
    let shortW = 0;
    for (const [it, want] of phraseChecks) {
      await page.evaluate((item) => {
        window.SwarmChat.receive({ type: "patch", sessionId: "sc-1", working: true, upsert: [item] });
      }, it);
      await flush();
      if (it.id === "p-em") await waitMorph();
      const mCap = await measure();
      assert(mCap.workingCapsule && mCap.capText === want && mCap.capAnim === "live-capsule-shimmer" && mCap.shellH === 40,
        `${cfg.name}: capsule phrase mismatch for ${it.id}: got ${JSON.stringify(mCap.capText)}, want ${JSON.stringify(want)}`);
      if (it.id === "p-em") shortW = mCap.shellW;
    }
    assert(shortW > 0 && shortW < capLong.shellW,
      `${cfg.name}: fluid capsule width must hug short phrase (${shortW}px) narrower than long phrase (${capLong.shellW}px)`);

    // 2. Idle with running backgroundTasks: folds cleanly back to bare 32pt resting avatar (no capsule, no working rim animation)
    await page.evaluate(({ look, nowSec }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "sc-1", state: "waiting", working: false,
        look: Object.assign({}, look, { state: "waiting", pose: "working" }),
        backgroundTasks: [{ id: "bg-1", kind: "task", title: "Run auto-compact, test_link" }],
        upsert: [{ id: "a1", ord: 11, kind: "agent", ts: nowSec, text: "已启动后台验证。" }],
      });
    }, { look, nowSec });
    await flush();
    await waitMorph();
    const bgRest = await measure();
    const bgRing = await page.evaluate(() => Boolean(document.querySelector(".live-avatar .badge-ring")));
    assert(!bgRest.workingCapsule && !bgRest.waitingCapsule && !bgRest.plainLeak &&
      !bgRest.capVisible && bgRest.shellH === 40 && !bgRing,
      `${cfg.name}: idle with background tasks must rest as bare 32pt avatar without capsule or badge ring: ${JSON.stringify({ bgRest, bgRing })}`);
    await page.evaluate(() => { window.__swarmSent = []; });
    await page.locator(".live-area .live-avatar").click();
    await flush();
    const bgTap = await page.evaluate(() => (window.__swarmSent || []).filter((m) => m.action === "agentMenu"));
    assert(bgTap.length === 1 && bgTap[0].tab === "status",
      `${cfg.name}: tapping resting avatar opens Status tab: ${JSON.stringify(bgTap)}`);

    // 3. Truly idle (no working, no backgroundTasks) folds cleanly back to bare 32pt left-aligned avatar
    await page.evaluate(({ look }) => {
      window.SwarmChat.receive({
        type: "patch", sessionId: "sc-1", state: "idle", working: false,
        look: Object.assign({}, look, { state: "idle" }),
        backgroundTasks: [],
      });
    }, { look });
    await flush();
    await waitMorph();
    const idle = await measure();
    assert(!idle.workingCapsule && !idle.waitingCapsule && !idle.capVisible && idle.shellH === 40,
      `${cfg.name}: idle folds cleanly to 40px bare resting avatar: ${JSON.stringify(idle)}`);
    await page.close();
  }
  assert(errors.length === 0, `status card test errors: ${errors.join("; ")}`);
  console.log("status card test: PASSED");
}

// Unified App WebView motion regression test (`ONLY=motion` / `ONLY=gate`):
// Verifies shared SwarmMotion primitives across index.html (chat), pages.html (Wiki & Runtime),
// and channels.html (Channels):
// 1. Chat: live capsule rest -> capsule -> rest morph (catching PR #10's missing collapse),
//    question card (qSlot) entrance/exit, user Show More/Less height morph, floating overlays
//    (conn-pill, drop-ring, msg-context-menu) enter + exit ghost animations, and reduced-motion skip.
// 2. Wiki / Runtime: wide detail swap arrival, Runtime plugin expansion reveal, folder reveal, menu pop.
// 3. Channels: #gcard popover enter + exit ghost, channel switch #posts arrival.
async function runUnifiedMotionTest(browser, baseUrl) {
  // 1. Chat surface (index.html)
  const chatPage = await browser.newPage({ viewport: { width: 393, height: 852 } });
  await chatPage.addInitScript(() => {
    window.__swarmSent = [];
    window.webkit = { messageHandlers: { swarm: { postMessage(m) { window.__swarmSent.push(m); } } } };
  });
  await chatPage.goto(`${baseUrl}/index.html`);
  await chatPage.waitForFunction(() => Boolean(window.SwarmChat && window.SwarmMotion));

  const chatRes = await chatPage.evaluate(async () => {
    const waitRaf = () => new Promise((r) => requestAnimationFrame(() => r()));
    const look = { conversation: "mot-1", shape: "bolt", color: "#215B8B" };
    const longUser = Array.from({ length: 18 }, (_, i) => `Line ${i + 1}: checking unified fold and expand height morph in chat.`).join("\n");
    window.SwarmChat.receive({ type: "init", platform: "ios", lang: "en", phone: true, hardwareKeyboard: false });
    window.SwarmChat.receive({ type: "inset", top: 0, bottom: 0 });
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "mot-1",
      title: "Motion Test",
      working: false,
      look,
      items: [
        { id: "u1", ord: 1, kind: "user", role: "user", status: "done", text: longUser, ts: 1700000100 },
        { id: "a1", ord: 2, kind: "agent", role: "assistant", status: "done", text: "Initial reply.", ts: 1700000105 },
      ],
    });
    await waitRaf();
    await waitRaf();

    // A. Live capsule rest -> capsule -> phrase update (shimmer continuity) -> rest morph
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "mot-1",
      working: true,
      upsert: [
        { id: "t1", ord: 3, kind: "tool", role: "tool", status: "running", ts: 1700000110,
          tool: { name: "read_file", status: "running", running: true, verb: "Read", summary: "motion.js", doing: "Reading motion.js" } },
      ],
      remove: [],
    });
    await waitRaf();
    const shell = document.querySelector(".live-shell");
    const capBody = document.querySelector(".live-capsule-body");
    const icoBefore = capBody && capBody.querySelector(".live-capsule-ico");
    const textBefore = capBody && capBody.querySelector(".live-capsule-text");
    const shimmerBefore = capBody ? capBody.getAnimations().find((a) => a.animationName === "live-capsule-shimmer") : null;
    const csCap = capBody ? getComputedStyle(capBody) : null;
    const maskSize = csCap ? (csCap.maskSize || csCap.webkitMaskSize || "") : "";
    const maskRepeat = csCap ? (csCap.maskRepeat || csCap.webkitMaskRepeat || "") : "";
    const kf = shimmerBefore && shimmerBefore.effect ? shimmerBefore.effect.getKeyframes() : [];
    const pickPos = (frame) => frame ? (frame.maskPositionX || frame.webkitMaskPositionX || frame.maskPosition || frame.webkitMaskPosition || "") : "";
    const kfStart = pickPos(kf[0]);
    const kfEnd = kf.length > 1 ? pickPos(kf[kf.length - 1]) : "";
    const openAnims = shell ? shell.getAnimations().length : 0;
    const capWidth = shell ? shell.getBoundingClientRect().width : 0;

    if (shell) await Promise.allSettled(shell.getAnimations().map((a) => a.finished));
    const shimmerTimeBefore = shimmerBefore ? Number(shimmerBefore.currentTime || 0) : -1;
    await new Promise((r) => setTimeout(r, 40));

    // Phrase update while still working: must update child nodes in place and keep the exact same shimmer animation phase
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "mot-1",
      working: true,
      upsert: [
        { id: "t1", ord: 3, kind: "tool", role: "tool", status: "done", ts: 1700000111,
          tool: { name: "read_file", status: "done", running: false, verb: "Read", summary: "motion.js", done: "Read motion.js" } },
        { id: "t2", ord: 4, kind: "tool", role: "tool", status: "running", ts: 1700000111.5,
          tool: { name: "run_command", status: "running", running: true, verb: "Run", summary: "Test nh exec and venv python paths", doing: "Test nh exec and venv python paths" } },
      ],
      remove: [],
    });
    await waitRaf();
    const icoAfter = capBody && capBody.querySelector(".live-capsule-ico");
    const textAfter = capBody && capBody.querySelector(".live-capsule-text");
    const shimmerAfter = capBody ? capBody.getAnimations().find((a) => a.animationName === "live-capsule-shimmer") : null;
    const shimmerSameAnim = Boolean(shimmerBefore && shimmerAfter && shimmerBefore === shimmerAfter);
    const shimmerTimeAfter = shimmerAfter ? Number(shimmerAfter.currentTime || 0) : -1;
    const shimmerSameNodes = Boolean(icoBefore && icoBefore === icoAfter && textBefore && textBefore === textAfter);
    const shimmerHasMorphInClass = Boolean(capBody && capBody.classList.contains("morph-in"));

    if (shell) await Promise.allSettled(shell.getAnimations().map((a) => a.finished));
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "mot-1",
      working: false,
      upsert: [
        { id: "t2", ord: 4, kind: "tool", role: "tool", status: "done", ts: 1700000112,
          tool: { name: "run_command", status: "done", running: false, verb: "Run", summary: "Test nh exec and venv python paths", done: "Tested nh exec and venv python paths" } },
      ],
      remove: [],
    });
    await waitRaf();
    const closeAnims = shell ? shell.getAnimations().length : 0;

    // B. Question card (qSlot) entrance & exit ghost
    const qSlot = document.querySelector('[data-slot="question"]');
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "mot-1",
      question: { id: "q-mot-1", title: "Pick mode", questions: [{ question: "Which phase?", options: [{ label: "Phase 1" }, { label: "Phase 2" }] }] },
    });
    await waitRaf();
    const qEnterAnims = qSlot ? qSlot.getAnimations().length : 0;
    const qHasPop = Boolean(qSlot && qSlot.classList.contains("bubble-pop"));
    if (qSlot) await Promise.allSettled(qSlot.getAnimations().map((a) => a.finished));

    window.SwarmChat.receive({
      type: "patch",
      sessionId: "mot-1",
      question: null,
    });
    await waitRaf();
    const qExitGhostAnims = document.querySelectorAll('[data-motion-ghost="1"]').length;
    const qHiddenImmediate = Boolean(qSlot && qSlot.hidden);

    // C. Long user bubble Show More -> height morph
    const moreBtn = document.querySelector("[data-user-more]");
    const userCard = moreBtn && moreBtn.closest(".block-user")?.querySelector(".user-card");
    if (moreBtn) moreBtn.click();
    const clampAnims = userCard ? userCard.getAnimations().length : 0;

    // D. Floating overlays: conn-pill & drop-ring enter + exit ghost
    const connPill = document.getElementById("conn-pill");
    window.SwarmChat.receive({ type: "patch", sessionId: "mot-1", connection: "Reconnecting" });
    const connEnterAnims = connPill ? connPill.getAnimations().length : 0;
    window.SwarmChat.receive({ type: "patch", sessionId: "mot-1", connection: "" });
    const connHiddenImmediate = Boolean(connPill && connPill.hidden);
    const connExitGhosts = document.querySelectorAll('.conn-pill[data-motion-ghost="1"]').length;

    const dt = new DataTransfer();
    dt.items.add(new File(["x"], "a.txt", { type: "text/plain" }));
    window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt }));
    const dropRing = document.getElementById("drop-ring");
    const dropEnterAnims = dropRing ? dropRing.getAnimations().length : 0;
    window.dispatchEvent(new DragEvent("dragleave", { relatedTarget: null }));
    const dropHiddenImmediate = Boolean(dropRing && dropRing.hidden);
    const dropExitGhosts = document.querySelectorAll('.drop-ring[data-motion-ghost="1"]').length;

    return {
      openAnims, capWidth, closeAnims,
      maskSize, maskRepeat, kfStart, kfEnd,
      shimmerSameAnim, shimmerTimeBefore, shimmerTimeAfter, shimmerSameNodes, shimmerHasMorphInClass,
      qEnterAnims, qHasPop, qExitGhostAnims, qHiddenImmediate,
      clampAnims,
      connEnterAnims, connHiddenImmediate, connExitGhosts,
      dropEnterAnims, dropHiddenImmediate, dropExitGhosts,
    };
  });

  assert(chatRes.openAnims > 0 && chatRes.capWidth > 44, `chat capsule rest->capsule must morph: ${JSON.stringify(chatRes)}`);
  assert(
    chatRes.maskSize.startsWith("300%") && chatRes.maskRepeat.includes("repeat") &&
    chatRes.kfStart.startsWith("100%") && chatRes.kfEnd.startsWith("-50%"),
    `capsule shimmer must travel one exact 300% tile period (100% -> -50%) for seamless loop wrap: ${JSON.stringify(chatRes)}`
  );
  assert(
    chatRes.shimmerSameAnim && chatRes.shimmerSameNodes && !chatRes.shimmerHasMorphInClass &&
    chatRes.shimmerTimeAfter > chatRes.shimmerTimeBefore,
    `capsule phrase update must preserve child nodes and continuous shimmer phase: ${JSON.stringify(chatRes)}`
  );
  assert(chatRes.closeAnims > 0, `chat capsule->rest collapse must morph cleanly: ${JSON.stringify(chatRes)}`);
  assert(chatRes.qEnterAnims > 0 && chatRes.qHasPop, `chat question card must animate in: ${JSON.stringify(chatRes)}`);
  assert(chatRes.qHiddenImmediate && chatRes.qExitGhostAnims > 0, `chat question card dismiss must hide immediately with exit ghost: ${JSON.stringify(chatRes)}`);
  assert(chatRes.clampAnims > 0, `chat user Show More must morph height: ${JSON.stringify(chatRes)}`);
  assert(chatRes.connEnterAnims > 0 && chatRes.connHiddenImmediate && chatRes.connExitGhosts > 0, `conn-pill must animate in and out via SwarmMotion: ${JSON.stringify(chatRes)}`);
  assert(chatRes.dropEnterAnims > 0 && chatRes.dropHiddenImmediate && chatRes.dropExitGhosts > 0, `drop-ring must animate in and out via SwarmMotion: ${JSON.stringify(chatRes)}`);

  // HTML context menu fallback (when nativeHandler is absent): open + Escape exit ghost
  const ctxPage = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await ctxPage.goto(`${baseUrl}/index.html`);
  await ctxPage.waitForFunction(() => Boolean(window.SwarmChat && window.SwarmMotion));
  const ctxRes = await ctxPage.evaluate(async () => {
    window.SwarmChat.receive({ type: "init", platform: "mac", lang: "en", phone: false, hardwareKeyboard: true });
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "mot-ctx",
      title: "Ctx",
      working: false,
      items: [{ id: "u1", ord: 1, kind: "user", role: "user", status: "done", text: "Hello menu", ts: 1700000100 }],
    });
    await new Promise((r) => requestAnimationFrame(() => r()));
    const msgEl = document.querySelector(".block-user .user-text");
    msgEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 140, clientY: 160 }));
    const ctxMenu = document.getElementById("msg-context-menu");
    const ctxEnterAnims = ctxMenu ? ctxMenu.getAnimations().length : 0;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const ctxHiddenImmediate = Boolean(ctxMenu && ctxMenu.hidden);
    const ctxExitGhosts = document.querySelectorAll('.msg-context-menu[data-motion-ghost="1"]').length;
    return { ctxEnterAnims, ctxHiddenImmediate, ctxExitGhosts };
  });
  assert(ctxRes.ctxEnterAnims > 0 && ctxRes.ctxHiddenImmediate && ctxRes.ctxExitGhosts > 0, `msg-context-menu must animate in and out via SwarmMotion: ${JSON.stringify(ctxRes)}`);
  await ctxPage.close();

  // Typing / multi-line composer dock stability regression:
  // 1. Steady-state duplicate dock at the same height keeps a pinned chat motionless.
  // 2. Same-frame dock dip+recovery (e.g. rapid shrink+grow between frames) recovers scrollY
  //    in the very next scrollFrame instead of creeping 1px/frame across multiple frames.
  // 3. Multi-line composer growth (240 -> 263) tracks upward in one frame without jitter.
  const dockPage = await browser.newPage({ viewport: { width: 958, height: 700 } });
  await dockPage.goto(`${baseUrl}/index.html?demo=none&platform=mac`);
  await dockPage.waitForFunction(() => Boolean(window.SwarmChat && window.SwarmMotion));
  const dockRes = await dockPage.evaluate(async () => {
    const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
    const dist = () => Math.max(0, document.documentElement.scrollHeight - window.innerHeight - window.scrollY);
    window.SwarmChat.receive({ type: "init", platform: "mac", lang: "en", phone: false, hardwareKeyboard: true });
    const items = [];
    for (let i = 0; i < 24; i++) {
      items.push({ id: `m${i}`, ord: i + 1, kind: i % 2 ? "agent" : "user", role: i % 2 ? "assistant" : "user", status: "done", text: `Line ${i} with enough copy to fill the scrollable transcript cleanly.`, ts: 1700000100 + i * 5 });
    }
    window.SwarmChat.receive({ type: "setSession", sessionId: "mot-dock", title: "Dock", working: false, items });
    window.SwarmChat.receive({ type: "dock", height: 240, keyboard: 0, panel: [101, 756, 226] });
    await raf(); await raf(); await raf();
    const y0 = window.scrollY;
    const d0 = dist();
    // 1. Redundant same-height dock pushes
    window.SwarmChat.receive({ type: "dock", height: 240, keyboard: 0, panel: [101, 756, 226], duration: 0.28 });
    window.SwarmChat.receive({ type: "dock", height: 240, keyboard: 0, panel: [101, 756, 226], duration: 0.28 });
    await raf();
    const yAfterDup = window.scrollY;
    const dAfterDup = dist();
    // 2. Same-frame dip+recovery (240 -> 231 -> 240): must recover in 1 scrollFrame (no 5-frame crawl)
    window.SwarmChat.receive({ type: "dock", height: 231, keyboard: 0, panel: [101, 756, 217], duration: 0.28 });
    window.SwarmChat.receive({ type: "dock", height: 240, keyboard: 0, panel: [101, 756, 226], duration: 0.28 });
    await raf();
    const dAfterDipOneFrame = dist();
    // 3. Real new line growth (240 -> 263)
    window.SwarmChat.receive({ type: "dock", height: 263, keyboard: 0, panel: [101, 756, 249], duration: 0.28 });
    await raf(); await raf();
    const yAfterGrow = window.scrollY;
    const dAfterGrow = dist();
    return { y0, d0, yAfterDup, dAfterDup, dAfterDipOneFrame, yAfterGrow, dAfterGrow };
  });
  assert(dockRes.y0 > 200 && dockRes.d0 <= 2, `dock test chat must start scrollable and pinned at bottom: ${JSON.stringify(dockRes)}`);
  assert(Math.abs(dockRes.yAfterDup - dockRes.y0) <= 1 && dockRes.dAfterDup <= 2, `redundant same-height dock must not move scrollY: ${JSON.stringify(dockRes)}`);
  assert(dockRes.dAfterDipOneFrame <= 2, `same-frame dock shrink+grow must recover in one frame (no multi-frame crawl): ${JSON.stringify(dockRes)}`);
  assert(dockRes.yAfterGrow > dockRes.y0 + 18 && dockRes.dAfterGrow <= 2, `multi-line composer growth must keep chat pinned at bottom: ${JSON.stringify(dockRes)}`);
  await dockPage.close();

  // Reduced-motion verification: no WAAPI animations fire when prefers-reduced-motion: reduce is active
  await chatPage.emulateMedia({ reducedMotion: "reduce" });
  const rmRes = await chatPage.evaluate(() => {
    const connPill = document.getElementById("conn-pill");
    window.SwarmChat.receive({ type: "patch", sessionId: "mot-1", connection: "Offline" });
    const enterAnims = connPill ? connPill.getAnimations().length : 0;
    window.SwarmChat.receive({ type: "patch", sessionId: "mot-1", connection: "" });
    const exitGhosts = document.querySelectorAll('.conn-pill[data-motion-ghost="1"]').length;
    return { reduced: window.SwarmMotion.reduced(), enterAnims, exitGhosts, hidden: connPill.hidden };
  });
  assert(rmRes.reduced && rmRes.enterAnims === 0 && rmRes.exitGhosts === 0 && rmRes.hidden, `reduced motion must skip overlay animations: ${JSON.stringify(rmRes)}`);
  await chatPage.close();

  // 2. Wiki & Runtime surface (pages.html)
  const pagesPage = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  await pagesPage.addInitScript(() => {
    window.webkit = { messageHandlers: { page: { postMessage(m) {
      if (m.op === "ready") setTimeout(() => window.Page.init({ page: "memory", theme: "light", platform: "mac", launch: {} }), 0);
      if (m.op !== "api") return;
      let body = {};
      if (m.path.startsWith("/v1/memory/timeline")) {
        body = {
          pending: 0,
          days: [{ day: "2026-12-19", size: 2000, commits: 1, added: 1, changed: 0 }],
          items: [{ day: "2026-12-19", at: "2026-12-19T02:00:00Z", surface: "sidecar", path: "topics/a.md", kind: "new", text: "Note A" }],
          born: { "topics/a.md": ["2026-12-19"] },
        };
      } else if (m.path === "/v1/memory/files") {
        body = { files: [
          { path: "topics/a.md", sha: "1", content: "# A\n- alpha" },
          { path: "topics/b.md", sha: "2", content: "# B\n- beta" },
        ] };
      } else if (m.path === "/v1/plugins/overview") {
        body = { plugins: [
          { name: "alpha-plug", display: "Alpha", version: "1.0", enabled: true, server: "alpha", calls: 12, fails: 0, daily: [1, 2, 3, 2, 1, 2, 1], recent: [true], checkable: true },
        ] };
      } else if (m.path.startsWith("/v1/plugins/alpha-plug")) {
        body = { name: "alpha-plug", display: "Alpha", enabled: true, server: "alpha", tools: [{ name: "alpha_ping", calls: 12, fails: 0, p50: 0.1, p95: 0.2, tokens: 100 }], check: { ok: true, ts: 1700000100, text: "ok", tool: "alpha_ping" } };
      } else if (m.path === "/v1/usage") {
        body = { accounts: [] };
      } else if (m.path.startsWith("/v1/usage/agents")) {
        body = { days: 7, agents: [] };
      }
      setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(body)), 5);
    } } } };
  });
  await pagesPage.goto(`${baseUrl}/pages.html`);
  await pagesPage.waitForSelector('.frow[data-act="folder"]');
  const pagesRes = await pagesPage.evaluate(async () => {
    const folder = document.querySelector('.frow[data-act="folder"]');
    // Folders with recent changes start open; collapse first if needed, then reopen to verify reveal.
    if (document.querySelector('.frow.kid[data-act="pick"]')) folder.click();
    document.querySelector('.frow[data-act="folder"]').click();
    const kid = document.querySelector('.frow.kid[data-act="pick"]');
    const kidAnims = kid ? kid.getAnimations().length : 0;
    const detail = document.getElementById("detail");
    kid.click();
    const swappedArrive = detail.classList.contains("arrive");
    const more = document.querySelector('[data-act="file-more"]');
    more.click();
    const menuEl = document.querySelector(".menu");
    const menuAnims = menuEl ? menuEl.getAnimations().length : 0;
    window.Page.init({ page: "plugins", tab: "plugins", theme: "light", platform: "mac", launch: {} });
    await new Promise((r) => setTimeout(r, 40));
    const prow = document.querySelector('tr.prow[data-act="plugin"]');
    if (prow) prow.click();
    const expIn = document.querySelector(".pexp .pexp-in");
    const expAnims = expIn ? expIn.getAnimations().length : 0;
    return { kidAnims, swappedArrive, menuAnims, expAnims };
  });
  assert(pagesRes.kidAnims > 0, `Wiki folder open must reveal child rows: ${JSON.stringify(pagesRes)}`);
  assert(pagesRes.swappedArrive, `Wiki document switch on wide pane must trigger .arrive swap: ${JSON.stringify(pagesRes)}`);
  assert(pagesRes.menuAnims > 0, `Wiki floating menu must animate via SwarmMotion: ${JSON.stringify(pagesRes)}`);
  assert(pagesRes.expAnims > 0, `Runtime plugin row expand must reveal .pexp-in: ${JSON.stringify(pagesRes)}`);
  await pagesPage.close();

  // 3. Channels surface (channels.html)
  const chPage = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  await chPage.addInitScript(() => {
    const now = 1796000000000;
    window.webkit = { messageHandlers: { page: { postMessage(m) {
      if (m.op === "ready") setTimeout(() => window.Page.init({ page: "channels", theme: "light", platform: "mac", launch: {} }), 0);
      if (m.op === "looks") {
        const out = {};
        for (const id of m.ids || []) out[id] = { name: id, shape: "bolt", color: "#215B8B", known: true };
        setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(out)), 5);
        return;
      }
      if (m.op !== "api") return;
      let body = [];
      if (m.path === "/api/agents") body = [{ name: "a0", pin: "toplevel" }, { name: "a1", pin: "toplevel" }];
      else if (m.path.startsWith("/api/channels")) body = {
        now,
        channels: [
          { name: "alpha", posts: 2, recent: 2, last: now - 1000, agents: ["a0", "a1"] },
          { name: "beta", posts: 1, recent: 1, last: now - 2000, agents: ["a0", "a1"] },
        ],
        links: [{ a: "a0", b: "a1", n: 2, last: now - 1000, channels: ["alpha", "beta"] }],
        active: [{ name: "a0", posts: 2, last: now - 1000 }, { name: "a1", posts: 1, last: now - 2000 }],
      };
      else if (m.path.startsWith("/api/posts")) {
        const isBeta = m.path.includes("channel=beta");
        body = isBeta
          ? [{ seq: 2, channel: "beta", sender: "a1", to: ["a0"], title: "Beta post", text: "hi", ts: now - 2000 }]
          : [{ seq: 1, channel: "alpha", sender: "a0", to: ["a1"], title: "Alpha post", text: "go", ts: now - 1000 }];
      }
      setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(body)), 5);
    } } } };
  });
  await chPage.goto(`${baseUrl}/channels.html`);
  await chPage.waitForSelector(".ch[data-ch='beta']");
  const chRes = await chPage.evaluate(async () => {
    const gset = document.getElementById("gset");
    const gcard = document.getElementById("gcard");
    gset.click();
    const cardEnterAnims = gcard.getAnimations().length;
    gset.click();
    const cardHiddenImmediate = gcard.hidden;
    const cardExitGhosts = document.querySelectorAll('[data-motion-ghost="1"]').length;
    document.querySelector(".ch[data-ch='beta']").click();
    await new Promise((r) => setTimeout(r, 40));
    const postsArrived = document.getElementById("posts").classList.contains("arrive");
    return { cardEnterAnims, cardHiddenImmediate, cardExitGhosts, postsArrived };
  });
  assert(chRes.cardEnterAnims > 0 && chRes.cardHiddenImmediate && chRes.cardExitGhosts > 0, `Channels #gcard must animate in and out via SwarmMotion: ${JSON.stringify(chRes)}`);
  assert(chRes.postsArrived, `Channels switch must trigger .arrive on #posts: ${JSON.stringify(chRes)}`);
  await chPage.close();

  console.log("unified motion test: PASSED");
}

(async () => {
  const outDir = process.argv[2] || path.join(os.tmpdir(), "swarm-web-shots");
  const { server, port } = await startServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = probeComposer(await launchBrowser());
  try {
    if (process.env.ONLY) {
      const only = new Set(process.env.ONLY.split(",").map((s) => s.trim()).filter(Boolean));
      if (only.has("gate")) {
        // Pre-ship regression gate (run by testflight.sh): fast, deterministic checks covering
        // the user's highest-impact regressions (spinners/avatars, timestamps, @id chips, the page under
        // the native composer and keyboard, overscroll dock, stop, progress, board, switch). Skip PNG writes.
        const noopShot = async () => Buffer.alloc(0);
        const origNewPage = browser.newPage.bind(browser);
        browser.newPage = async (...a) => { const p = await origNewPage(...a); p.screenshot = noopShot; return p; };
        const origNewContext = browser.newContext.bind(browser);
        browser.newContext = async (...a) => {
          const ctx = await origNewContext(...a);
          const ctxNewPage = ctx.newPage.bind(ctx);
          ctx.newPage = async (...b) => { const p = await ctxNewPage(...b); p.screenshot = noopShot; return p; };
          return ctx;
        };
        await runTurnSourceTest(browser, baseUrl);
        await runTurnGapTest(browser, baseUrl);
        await runAgentStateTest(browser, baseUrl);
        await runBadgeRenderTest(browser, baseUrl);
        await runBadgeCollisionTest(browser, baseUrl);
        await runAgentNameTest(browser, baseUrl);
        await runAgentMarkTest(browser, baseUrl);
        await runAgentIdTest(browser, baseUrl);
        await runAvatarStatusTest(browser, baseUrl, outDir);
        await runSummaryTurnTest(browser, baseUrl);
        await runLiveSummaryTest(browser, baseUrl, outDir);
        await runOverscrollDockTest(browser, baseUrl);
        await runKeyboardMotionTest(browser, baseUrl);
        await runCollapseJumpTest(browser, baseUrl);
        await runFloorSpacerTest(browser, baseUrl);
        await runOlderAutoloadTest(browser, baseUrl);
        await runStopTest(browser, baseUrl, outDir);
        await runCollapseErrorsTest(browser, baseUrl, outDir);
        await runConnectionTest(browser, baseUrl, outDir);
        await runBoardTest(browser, baseUrl);
        await runChecklistTest(browser, baseUrl);
        await runChatSwitchTest(browser, baseUrl);
        await runQuestionTest(browser, baseUrl);
        await runToolsTest(browser, baseUrl);
        await runEnvironmentTest(browser, baseUrl);
        await runRuntimeTest(browser, baseUrl);
        await runChannelsTest(browser, baseUrl);
        await runMemoryPageTest(browser, baseUrl);
        await runFileViewerTest(browser, baseUrl);
        await runUserBubbleTest(browser, baseUrl);
        await runPhaseTimeoutTest(browser, baseUrl);
        await runBehindStepTest(browser, baseUrl);
        await runChatUxUpgradesTest(browser, baseUrl);
        await runPendingNewAvatarTest(browser, baseUrl);
        await runLiveFooterRedesignTest(browser, baseUrl);
        await runExplicitMessagingTest(browser, baseUrl);
        await runChatEventsTest(browser, baseUrl);
        await runStatusCardTest(browser, baseUrl);
        await runUnifiedMotionTest(browser, baseUrl);
        console.log("web-shots gate: ALL PASSED");
        return;
      }
      if (only.has("motion")) await runUnifiedMotionTest(browser, baseUrl);
      if (only.has("chatevents")) await runChatEventsTest(browser, baseUrl, outDir);
      if (only.has("statuscard")) await runStatusCardTest(browser, baseUrl);
      if (only.has("explicit")) await runExplicitMessagingTest(browser, baseUrl, outDir);
      if (only.has("livefooter")) await runLiveFooterRedesignTest(browser, baseUrl);
      if (only.has("newavatar")) await runPendingNewAvatarTest(browser, baseUrl);
      if (only.has("chatux")) await runChatUxUpgradesTest(browser, baseUrl);
      if (only.has("bubble")) await runUserBubbleTest(browser, baseUrl, outDir);
      if (only.has("summaryturn")) await runSummaryTurnTest(browser, baseUrl);
      if (only.has("summary")) await runLiveSummaryTest(browser, baseUrl, outDir);
      if (only.has("fileviewer")) await runFileViewerTest(browser, baseUrl);
      if (only.has("memory")) await runMemoryPageTest(browser, baseUrl);
      if (only.has("shots")) await runScreenshots(browser, baseUrl, outDir);
      if (only.has("tools")) await runToolsTest(browser, baseUrl);
      if (only.has("environment")) await runEnvironmentTest(browser, baseUrl);
      if (only.has("runtime")) await runRuntimeTest(browser, baseUrl);
      if (only.has("channels")) await runChannelsTest(browser, baseUrl, outDir);
      if (only.has("mask")) await runComposerMaskTest(browser, baseUrl, outDir);
      if (only.has("working")) await runInitialWorkingTest(browser, baseUrl, outDir);
      if (only.has("pending")) await runPendingTrayTest(browser, baseUrl, outDir);
      if (only.has("interaction")) await runInteractionTests(browser, baseUrl);
      if (only.has("streaming")) {
        await runStreamingTest(browser, baseUrl, { name: "iphone", platform: "ios", width: 393, height: 852 });
        await runStreamingTest(browser, baseUrl, { name: "ipad", platform: "ios", width: 1024, height: 1366 });
        console.log("streaming tests: ALL PASSED");
      }
      if (only.has("thinking")) await runThinkingTest(browser, baseUrl);
      if (only.has("failure")) {
        await runFailureTest(browser, baseUrl);
        await runCollapseErrorsTest(browser, baseUrl, outDir);
      }
      if (only.has("collapseerrors")) await runCollapseErrorsTest(browser, baseUrl, outDir);
      if (only.has("connection")) await runConnectionTest(browser, baseUrl, outDir);
      if (only.has("stop")) await runStopTest(browser, baseUrl, outDir);
      if (only.has("timeout")) await runPhaseTimeoutTest(browser, baseUrl);
      if (only.has("behind")) await runBehindStepTest(browser, baseUrl);
      if (only.has("waitmodel")) await runWaitForModelTest(browser, baseUrl);
      if (only.has("window")) await runWindowTest(browser, baseUrl);
      if (only.has("progress")) await runProgressTest(browser, baseUrl, outDir);
      if (only.has("turn")) await runTurnTest(browser, baseUrl);
      if (only.has("board")) await runBoardTest(browser, baseUrl);
      if (only.has("switch")) await runChatSwitchTest(browser, baseUrl);
      if (only.has("agentstate")) await runAgentStateTest(browser, baseUrl);
      if (only.has("badge")) await runBadgeRenderTest(browser, baseUrl);
      if (only.has("collision")) await runBadgeCollisionTest(browser, baseUrl);
      if (only.has("agentname")) await runAgentNameTest(browser, baseUrl);
      if (only.has("agentmark")) await runAgentMarkTest(browser, baseUrl);
      if (only.has("agentid")) await runAgentIdTest(browser, baseUrl);
      if (only.has("turnsource")) await runTurnSourceTest(browser, baseUrl);
      if (only.has("avatarstatus")) await runAvatarStatusTest(browser, baseUrl, outDir);
      if (only.has("tablestream")) await runTableStreamTest(baseUrl);
      if (only.has("blank")) await runBlankResyncTest(browser, baseUrl);
      if (only.has("checklist")) await runChecklistTest(browser, baseUrl);
      if (only.has("gap")) await runTurnGapTest(browser, baseUrl);
      if (only.has("imagebox")) await runImageBoxTest(browser, baseUrl, outDir);
      if (only.has("question")) await runQuestionTest(browser, baseUrl);
      if (only.has("press")) await runPressTest(browser, baseUrl);
      if (only.has("swipe")) await runSwipeQuoteTest(browser, baseUrl, outDir);
      if (only.has("math")) await runMathTest(browser, baseUrl, outDir);
      if (only.has("tables")) await runMobileTableTest(browser, baseUrl, outDir);
      if (only.has("artifacts")) await runRichArtifactsTest(browser, baseUrl, outDir);
      if (only.has("wheel")) await runWheelTest(browser, baseUrl);
      if (only.has("overscroll")) await runOverscrollDockTest(browser, baseUrl);
      if (only.has("keyboardmotion")) await runKeyboardMotionTest(browser, baseUrl);
      if (only.has("collapsejump")) await runCollapseJumpTest(browser, baseUrl, outDir);
      if (only.has("floor")) await runFloorSpacerTest(browser, baseUrl);
      if (only.has("older")) await runOlderAutoloadTest(browser, baseUrl);
      if (only.has("scroll")) {
        await runWheelTest(browser, baseUrl);
        await runBulkStreamTest(browser, baseUrl);
        await runStreamingTest(browser, baseUrl, { name: "iphone", platform: "ios", width: 393, height: 852 });
        await runWindowTest(browser, baseUrl);
        await runBottomLayoutTest(browser, baseUrl);
        await runOverscrollDockTest(browser, baseUrl);
        await runKeyboardMotionTest(browser, baseUrl);
        await runCollapseJumpTest(browser, baseUrl, outDir);
        await runFloorSpacerTest(browser, baseUrl);
        await runTurnTest(browser, baseUrl);
      }
      return;
    }
    await runScreenshots(browser, baseUrl, outDir);
    await runComposerMaskTest(browser, baseUrl, outDir);
    await runInitialWorkingTest(browser, baseUrl, outDir);
    await runPendingTrayTest(browser, baseUrl, outDir);
    await runInteractionTests(browser, baseUrl);
    await runStreamingTest(browser, baseUrl, { name: "iphone", platform: "ios", width: 393, height: 852 });
    await runStreamingTest(browser, baseUrl, { name: "ipad", platform: "ios", width: 1024, height: 1366 });
    console.log("streaming tests: ALL PASSED");
    await runThinkingTest(browser, baseUrl);
    await runFailureTest(browser, baseUrl);
    await runCollapseErrorsTest(browser, baseUrl, outDir);
    await runStopTest(browser, baseUrl, outDir);
    await runPhaseTimeoutTest(browser, baseUrl);
    await runBehindStepTest(browser, baseUrl);
    await runWaitForModelTest(browser, baseUrl);
    await runWindowTest(browser, baseUrl);
    await runBottomLayoutTest(browser, baseUrl);
    await runOverscrollDockTest(browser, baseUrl);
    await runKeyboardMotionTest(browser, baseUrl);
    await runCollapseJumpTest(browser, baseUrl, outDir);
    await runFloorSpacerTest(browser, baseUrl);
    await runCodeBlockTest(browser, baseUrl);
    await runImageBoxTest(browser, baseUrl, outDir);
    await runMathTest(browser, baseUrl, outDir);
    await runMobileTableTest(browser, baseUrl, outDir);
    await runRichArtifactsTest(browser, baseUrl, outDir);
    await runBoardTest(browser, baseUrl);
    await runChatSwitchTest(browser, baseUrl);
    await runAgentStateTest(browser, baseUrl);
    await runBadgeRenderTest(browser, baseUrl);
    await runBadgeCollisionTest(browser, baseUrl);
    await runAgentNameTest(browser, baseUrl);
    await runAgentMarkTest(browser, baseUrl);
    await runTurnSourceTest(browser, baseUrl);
    await runAvatarStatusTest(browser, baseUrl, outDir);
    await runTableStreamTest(baseUrl);
    await runBlankResyncTest(browser, baseUrl);
    await runChecklistTest(browser, baseUrl);
    await runTurnGapTest(browser, baseUrl);
    await runQuestionTest(browser, baseUrl);
    await runPressTest(browser, baseUrl);
    await runSwipeQuoteTest(browser, baseUrl, outDir);
    await runTurnTest(browser, baseUrl);
    await runWheelTest(browser, baseUrl);
    await runBulkStreamTest(browser, baseUrl);
  } finally {
    await browser.close();
    server.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
