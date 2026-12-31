import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { assert, webkitPage, sendDock, solidPng } from "./helpers";

test("window", async ({ browser, baseURL }) => {
  await runWindowTest(browser, baseURL);
});
test("bottom layout", async ({ browser, baseURL }) => {
  await runBottomLayoutTest(browser, baseURL);
});
test("overscroll dock @gate", async ({ browser, baseURL }) => {
  await runOverscrollDockTest(browser, baseURL);
});
test("keyboard motion @gate", async ({ browser, baseURL }) => {
  await runKeyboardMotionTest(browser, baseURL);
});
test("collapse jump @gate", async ({ browser, baseURL }, testInfo) => {
  await runCollapseJumpTest(browser, baseURL, testInfo.outputDir);
});
test("floor spacer @gate", async ({ browser, baseURL }) => {
  await runFloorSpacerTest(browser, baseURL);
});
test("older autoload @gate", async ({ browser, baseURL }) => {
  await runOlderAutoloadTest(browser, baseURL);
});
test("wheel", async ({ browser, baseURL }) => {
  await runWheelTest(browser, baseURL);
});
test("the dock rides the panel's spring, and the Mac shows a ready chat without a fade @gate", async ({ browser, baseURL }) => {
  const page = await webkitPage(browser, { viewport: { width: 900, height: 700 } });
  await page.goto(`${baseURL}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  await sendDock(page, { height: 120 });
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "setSession", sessionId: "dock-spring", state: "idle", items: [{ id: "a", ord: 1, kind: "agent", text: "Hello" }] });
  });
  const curve = () => page.evaluate(() => {
    const dock = document.getElementById("composer-dock")!;
    const names = getComputedStyle(dock).transitionProperty.split(",").map((n) => n.trim());
    const anims = dock.getAnimations().filter((a) => (a as CSSTransition).transitionProperty === "--dock-float-a");
    return { names, easing: anims.map((a) => a.effect!.getTiming().easing), duration: anims.map((a) => a.effect!.getTiming().duration) };
  });
  // The native panel grew by an attachment strip: its own spring, sampled as `linear()`.
  await sendDock(page, { height: 188, duration: 0.42, spring: true });
  const spring = await curve();
  assert(spring.easing.length === 1 && spring.easing[0].startsWith("linear(") && spring.duration[0] === 420,
    `Panel growth must use --ease-surface: ${JSON.stringify(spring)}`);
  await page.waitForFunction(() => document.getElementById("composer-dock")!.getAnimations().length === 0, null, { timeout: 3000 });
  // The keyboard keeps its own curve.
  await sendDock(page, { height: 500, keyboard: 300, duration: 0.25, keyboardMoving: true });
  const keyboard = await curve();
  assert(keyboard.easing.length === 1 && keyboard.easing[0].startsWith("cubic-bezier("),
    `A keyboard move must use --ease-keyboard: ${JSON.stringify(keyboard)}`);
  const fade = await page.evaluate(() => {
    const root = document.getElementById("root")!;
    const mac = getComputedStyle(root).transitionDuration;
    document.documentElement.dataset.platform = "ios";
    const ios = getComputedStyle(root).transitionDuration;
    document.documentElement.dataset.platform = "mac";
    return { mac, ios };
  });
  assert(fade.mac === "0s" && fade.ios !== "0s", `Only the Mac shows a chat without a fade: ${JSON.stringify(fade)}`);
  await page.close();
});
test("iOS composer growth during keyboard motion or drag stays deferred until settled @gate", async ({ browser, baseURL }) => {
  const page = await webkitPage(browser, { viewport: { width: 402, height: 874 }, hasTouch: true });
  await page.goto(`${baseURL}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await sendDock(page, { height: 120, keyboard: 0, panel: [16, 370, 112] });
  const snapshot = () => page.evaluate(() => {
    const st = getComputedStyle(document.documentElement);
    const dock = document.getElementById("composer-dock")!;
    const anims = dock.getAnimations().filter((a) => (a as CSSTransition).transitionProperty === "--dock-float-a");
    return {
      dockHeight: st.getPropertyValue("--dock-height").trim(),
      nativeDock: st.getPropertyValue("--native-dock").trim(),
      dockFloat: st.getPropertyValue("--dock-float").trim(),
      dockDur: st.getPropertyValue("--dock-dur").trim(),
      easing: anims.map((a) => a.effect!.getTiming().easing),
      scrollHeight: document.documentElement.scrollHeight,
    };
  });
  const initial = await snapshot();
  // Keyboard starts rising (300 ms).
  await sendDock(page, { height: 456, keyboard: 336, duration: 0.30, keyboardMoving: true, panel: [16, 370, 112] });
  await page.waitForTimeout(100);
  const midKeyboard = await snapshot();
  assert(midKeyboard.dockHeight === initial.dockHeight && midKeyboard.nativeDock === initial.nativeDock && midKeyboard.scrollHeight === initial.scrollHeight,
    `Keyboard rise must defer layout before settled: initial=${JSON.stringify(initial)} mid=${JSON.stringify(midKeyboard)}`);
  // Image attaches mid-flight: native reuses remaining keyboard duration and keeps keyboardMoving=true.
  await sendDock(page, { height: 524, keyboard: 336, duration: 0.20, keyboardMoving: true, panel: [16, 370, 180] });
  const midAttach = await snapshot();
  assert(midAttach.dockHeight === initial.dockHeight && midAttach.nativeDock === initial.nativeDock && midAttach.scrollHeight === initial.scrollHeight,
    `Mid-keyboard attachment must not commit layout before settled: initial=${JSON.stringify(initial)} midAttach=${JSON.stringify(midAttach)}`);
  assert(parseFloat(midAttach.dockFloat) - parseFloat(initial.dockFloat) === 404 && midAttach.dockDur === "200ms",
    `Mid-keyboard attachment must update --dock-float (+404px) with remaining keyboard duration: initial=${JSON.stringify(initial)} midAttach=${JSON.stringify(midAttach)}`);
  assert(midAttach.easing.every((e) => !e.startsWith("linear(")),
    `Mid-keyboard attachment must keep keyboard easing rather than panel spring: ${JSON.stringify(midAttach)}`);
  // Even an untagged non-settled dock (without keyboardMoving) while keyboard defer is active stays deferred.
  await sendDock(page, { height: 532, keyboard: 336, duration: 0.42, spring: true, panel: [16, 370, 188] });
  const midUntagged = await snapshot();
  assert(midUntagged.dockHeight === initial.dockHeight && midUntagged.nativeDock === initial.nativeDock && midUntagged.scrollHeight === initial.scrollHeight,
    `Untagged mid-keyboard dock must stay deferred before settled: initial=${JSON.stringify(initial)} midUntagged=${JSON.stringify(midUntagged)}`);
  // Interactive keyboard drag (duration 0, keyboardMoving=true) + panel resize also keeps deferring,
  // including when the finger pauses motionless past 800 ms while native sends keepalive heartbeats.
  await sendDock(page, { height: 392, keyboard: 204, keyboardMoving: true, panel: [16, 370, 180] });
  const duringDrag = await snapshot();
  assert(duringDrag.dockHeight === initial.dockHeight && duringDrag.nativeDock === initial.nativeDock && duringDrag.scrollHeight === initial.scrollHeight,
    `Interactive keyboard drag must keep layout deferred before settled: ${JSON.stringify(duringDrag)}`);
  await page.waitForTimeout(350);
  await sendDock(page, { height: 392, keyboard: 204, keyboardMoving: true, panel: [16, 370, 180] });
  await page.waitForTimeout(350);
  await sendDock(page, { height: 392, keyboard: 204, keyboardMoving: true, panel: [16, 370, 180] });
  await page.waitForTimeout(260);
  const heldDrag = await snapshot();
  assert(heldDrag.dockHeight === initial.dockHeight && heldDrag.nativeDock === initial.nativeDock && heldDrag.scrollHeight === initial.scrollHeight,
    `Motionless keyboard drag with keepalive heartbeats must stay deferred past 950 ms: initial=${JSON.stringify(initial)} heldDrag=${JSON.stringify(heldDrag)}`);
  // Native settles and requests dockApplied ACK.
  await page.evaluate(() => { window.__swarmSent = []; });
  await sendDock(page, { height: 524, keyboard: 336, settled: true, dockSeq: 77, panel: [16, 370, 180] });
  await page.waitForFunction(() => (window.__swarmSent || []).some((m) => m.action === "dockApplied" && m.seq === 77), null, { timeout: 3000 });
  const settled = await snapshot();
  assert(settled.nativeDock === "524px" && settled.scrollHeight > initial.scrollHeight,
    `Settled dock must commit final panel+keyboard height: ${JSON.stringify(settled)}`);
  // Without keepalives or settled (dropped native settle), the 800 ms self-heal still unblocks layout.
  await sendDock(page, { height: 392, keyboard: 204, keyboardMoving: true, panel: [16, 370, 180] });
  await page.waitForTimeout(950);
  const selfHealed = await snapshot();
  assert(selfHealed.nativeDock === "392px",
    `Dropped settle without keepalives must still self-heal via dockDeferTimer: ${JSON.stringify(selfHealed)}`);
  await page.close();
});
test("width reflow keeps the reader's first visible block in place after an idle scroll", async ({ browser, baseURL }) => {
  const page = await webkitPage(browser, { viewport: { width: 700, height: 640 } });
  await page.goto(`${baseURL}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  const snapEnd = await page.evaluate(() => {
    const items = Array.from({ length: 32 }, (_, i) => ({
      id: `line-${i}`, ord: i, kind: "agent", text: `Paragraph ${i} wraps onto more lines when the chat window narrows to half its width.`,
    }));
    window.SwarmChat.receive({ type: "setSession", sessionId: "reader-reflow", state: "idle", items });
    return performance.now() + 800;
  });
  // Scroll after the arrival loop stops refreshing the visible anchors.
  await page.waitForFunction((end) => performance.now() >= end && !document.querySelector("#root.arriving") &&
    Math.abs(document.documentElement.scrollHeight - innerHeight - scrollY) < 1, snapEnd, { timeout: 3000 });
  const target = page.locator('[data-block-id="line-10"]');
  const readerEnd = await target.evaluate((el) => {
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    el.scrollIntoView({ block: "start" });
    return performance.now() + 300;
  });
  await page.waitForFunction((end) => performance.now() >= end && !window.SwarmChat.getState().stickToBottom,
    readerEnd, { timeout: 3000 });
  const before = await target.evaluate((el) => el.getBoundingClientRect().top);
  await page.setViewportSize({ width: 380, height: 640 });
  await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--vp-w") === "380px");
  const after = await target.evaluate(async (el) => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return el.getBoundingClientRect().top;
  });
  assert(Math.abs(before) < 1 && Math.abs(after - before) < 1, `Reader's first block moved from ${before} to ${after}`);
  await page.close();
});
test("image open stability @gate", async ({ browser, baseURL }) => {
  await runImageOpenStabilityTest(browser, baseURL);
});
test("ios white-screen and single-layer reveal @gate", async ({ browser, baseURL }) => {
  await runWhiteScreenAndRevealTest(browser, baseURL);
});
test("mac composer dock and pending tray motion @gate", async ({ browser, baseURL }) => {
  await runMacComposerMotionTest(browser, baseURL);
});
test("top fade suppression for native Mac header @gate", async ({ browser, baseURL }) => {
  await runTopFadeSuppressionTest(browser, baseURL);
});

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
// `duration`): the page never resizes for it. During the keyboard animation (`duration > 0` before
// `settled`), `#root` padding (--dock-height) stays frozen so WebKit never commits a mid-animation
// layout that interrupts native scroll tracking; fixed chrome (--dock-float, --kb-offset, mask)
// glides immediately, and on `settled` the page commits `--dock-height` and replies `dockApplied`.
async function runKeyboardMotionTest(browser, baseUrl) {
  const KB = 336;
  const REST = 120;
  const page = await webkitPage(browser, { viewport: { width: 402, height: 874 }, hasTouch: true });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=ios`, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "ios", phone: true });
  });
  await sendDock(page, { height: REST });
  await page.waitForFunction(() => {
    const st = window.SwarmChat?.getState?.();
    const end = document.documentElement.scrollHeight - window.innerHeight;
    return Boolean(st && st.stickToBottom && !document.querySelector("#root.arriving") && window.scrollY > 600 && Math.abs(window.scrollY - end) < 1);
  }, null, { timeout: 5000 });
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
      // Wait deterministically for Chromium's compositor wheel scroll to unstick and settle
      // away from the end before sampling and measuring zero movement during keyboard motion.
      await page.waitForFunction((threshold) => {
        const st = window.SwarmChat?.getState?.();
        return Boolean(st && !st.stickToBottom && window.scrollY < threshold);
      }, start.y - 400, { timeout: 5000 });
      await page.evaluate(() => new Promise((resolve) => {
        let lastY = window.scrollY;
        let stable = 0;
        const deadline = performance.now() + 2000;
        const step = () => {
          if (Math.abs(window.scrollY - lastY) < 0.5) stable += 1;
          else { stable = 0; lastY = window.scrollY; }
          if (stable >= 2 || performance.now() >= deadline) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }));
    }
    const before = await sample();
    if (reading) assert(!before.sticky && before.y < start.y - 400, "reader must be away from the end");
    for (const open of [true, false]) {
      // The keyboard moves for 300 ms: every frame of it the page must keep its own padding and
      // scroll position unchanged (zero WebContent reflow while native drives `contentOffset`),
      // while fixed chrome tracks the keyboard via `--kb-offset` and `--dock-float`.
      const during = await page.evaluate(async ({ open, KB, REST }) => {
        const y0 = scrollY;
        const padOf = () => parseFloat(getComputedStyle(document.getElementById("root")).paddingBottom);
        const floatOf = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dock-float"));
        const pad0 = padOf();
        const float0 = floatOf();
        window.SwarmChat.receive({ type: "dock", height: open ? REST + KB : REST, keyboard: open ? KB : 0,
          duration: 0.3, keyboardMoving: true, panel: [16, innerWidth - 32, 112] });
        const padDelta = padOf() - pad0;
        const dockFloatDelta = floatOf() - float0;
        const kbClass = document.documentElement.classList.contains("keyboard-open");
        let moved = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < 300) {
          await new Promise((r) => requestAnimationFrame(r));
          const end = document.documentElement.scrollHeight - innerHeight;
          moved = Math.max(moved, Math.abs(scrollY - Math.min(y0, end)));
        }
        return { padDelta, kbClass, dockFloatDelta, moved };
      }, { open, KB, REST });
      if (Math.abs(during.padDelta) > 0.5 || during.kbClass !== open || Math.abs(during.dockFloatDelta - (open ? KB : -KB)) > 1 || during.moved > 0.5) {
        failures.push({ reading, open, during: true, ...during });
      }
      // Once native finishes moving the scroll offset, it sends `settled` (with `dockSeq` on show);
      // the page commits `--dock-height`, replies `dockApplied`, and a pinned chat lands cleanly.
      await page.evaluate(() => { window.__swarmSent = []; });
      const seq = open ? 42 : undefined;
      await sendDock(page, { height: open ? REST + KB : REST, keyboard: open ? KB : 0, settled: true, ...(seq ? { dockSeq: seq } : {}) });
      if (!reading) await page.evaluate((dy) => window.scrollBy(0, dy), open ? KB : 0);
      if (seq) {
        await page.waitForFunction((s) => (window.__swarmSent || []).some((m) => m.action === "dockApplied" && m.seq === s), seq, { timeout: 5000 }).catch(() => {});
      }
      await page.waitForTimeout(350);
      if (seq) {
        const acked = await page.evaluate((s) => (window.__swarmSent || []).some((m) => m.action === "dockApplied" && m.seq === s), seq);
        if (!acked) failures.push({ reading, open, missingDockAck: seq });
      }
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

  // The empty home thread keeps the dock above the keyboard and returns without drift.
  const home = await webkitPage(browser, { viewport: { width: 402, height: 874 } });
  await home.goto(`${baseUrl}/index.html?demo=home&platform=ios`, { waitUntil: "networkidle" });
  await home.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "ios", phone: true });
    window.SwarmChat.receive({ type: "inset", top: 116 });
    window.SwarmChat.receive({ type: "setSession", sessionId: "home-everything", title: "Everything", items: [] });
  });
  await sendDock(home, { height: REST });
  await home.waitForTimeout(450);
  const homeDock = () => home.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return innerHeight - window.SwarmChat.getState().dock.covers;
  });
  const down = await homeDock();
  await sendDock(home, { height: REST + KB, keyboard: KB, duration: 0.3 });
  await home.waitForTimeout(450);
  const up = await homeDock();
  assert(up < down - 40 && up >= 116, `Home must ride up with the keyboard and stay below the top bar: ${JSON.stringify({ down, up })}`);
  await sendDock(home, { height: REST, keyboard: 0, duration: 0.3 });
  await home.waitForTimeout(450);
  const back = await homeDock();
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
    out.spinWidth = slot().querySelector(".spinner").offsetWidth;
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
  assert(r.spinWidth === 16, `earlier messages should keep the inline spinner: ${r.spinWidth}px`);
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

// Opening a tool-heavy conversation whose newest page has only a couple of visible messages while
// older pages carry image grids must hold `.arriving` until initial `fillOlder()` finishes, reveal
// once at the bottom with zero visible jump, and keep inline Markdown images (including 404s)
// locked to their reserved 4:3 frame without shifting scrollHeight.
async function runImageOpenStabilityTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 960, height: 800 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  let releaseImgs;
  const imgGate = new Promise((r) => { releaseImgs = r; });
  const shapes = {
    "p1.png": [1600, 900],
    "p2.png": [390, 844],
    "p3.png": [700, 1400],
    "p4.png": [1440, 900],
    "md-tall.png": [700, 1400],
  };
  await page.route("**/v1/fs/img-open/*", async (route) => {
    await imgGate;
    const name = new URL(route.request().url()).pathname.split("/").pop();
    if (name === "md-missing.png") {
      await route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
      return;
    }
    const [w, h] = shapes[name] || [800, 600];
    await route.fulfill({ status: 200, contentType: "image/png", body: solidPng(w, h) });
  });
  await page.addInitScript(() => {
    window.AGENTIX_API = location.origin;
  });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  await sendDock(page, { height: 120 });

  // 1. Short tail with `hasOlder: true`: hold `.arriving` while fillOlder pulls in two older pages
  // containing image grids and inline Markdown images, then reveal once already parked at bottom.
  const openRes = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const now = Math.floor(Date.now() / 1000);
    window.__swarmSent = [];
    const samples = [];
    let running = true;
    const tick = () => {
      const blocks = [...document.querySelectorAll("[data-slot='blocks'] > [data-block-id]:not(.meta-host)")];
      const last = blocks.at(-1);
      samples.push({
        arriving: document.getElementById("root").classList.contains("arriving"),
        y: Math.round(window.scrollY),
        h: document.documentElement.scrollHeight,
        gap: Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight)),
        lastBot: last ? Math.round(last.getBoundingClientRect().bottom) : null,
      });
      if (running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "img-open-short",
      title: "Overview Redesign",
      state: "idle",
      working: false,
      hasOlder: true,
      items: [
        { id: "u-tail", ord: 450, kind: "user", ts: now - 100, text: "Check the compact tab layout." },
        { id: "m-tail", ord: 454, kind: "tool", ts: now - 90, tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_tail"], head_id: "msg_tail", bubbles: ["Looking at the tab bar layout now."], last_message: true },
        } },
      ],
    });
    await wait(120);
    // Page 2 arrives via loadOlder while still arriving
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "img-open-short",
      hasOlder: true,
      upsert: [
        { id: "u-mid", ord: 200, kind: "user", ts: now - 4000, text: "Use Option A + Tab 1" },
        { id: "m-mid", ord: 210, kind: "tool", ts: now - 3900, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_mid"], head_id: "msg_mid",
            bubbles: ["Inline check:\n\n![tall](file:///img-open/md-tall.png)\n\n![missing](file:///img-open/md-missing.png)"],
            attached_outputs: [
              { kind: "file", ref: "/img-open/p1.png", title: "Proposal A Mac" },
              { kind: "file", ref: "/img-open/p2.png", title: "Proposal A iPhone" },
            ],
            last_message: true,
          },
        } },
      ],
    });
    await wait(120);
    // Page 3 completes autoload
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "img-open-short",
      hasOlder: false,
      upsert: [
        { id: "u-old", ord: 100, kind: "user", ts: now - 8000, text: "Design three options." },
        { id: "m-old", ord: 110, kind: "tool", ts: now - 7900, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_old"], head_id: "msg_old",
            bubbles: ["Here are the mockups:"],
            attached_outputs: [
              { kind: "file", ref: "/img-open/p1.png", title: "Mac" },
              { kind: "file", ref: "/img-open/p2.png", title: "iPhone" },
              { kind: "file", ref: "/img-open/p3.png", title: "Tall" },
              { kind: "file", ref: "/img-open/p4.png", title: "Dark" },
            ],
            last_message: true,
          },
        } },
      ],
    });
    // Wait for `arrived` and at least 4 post-reveal visible rAF samples before stopping `tick`,
    // avoiding a race under heavy concurrent Playwright load where `running = false` stops `tick`
    // before it observes `!arriving`.
    const revealDeadline = performance.now() + 4000;
    while (performance.now() < revealDeadline) {
      const arrived = window.__swarmSent.filter((m) => m.action === "arrived").length;
      const vis = samples.filter((s) => !s.arriving && s.lastBot !== null).length;
      if (arrived >= 1 && vis >= 4) break;
      await wait(50);
    }
    running = false;
    const visible = samples.filter((s) => !s.arriving && s.lastBot !== null);
    let maxBotJump = 0;
    let maxScrollJump = 0;
    for (let i = 1; i < visible.length; i += 1) {
      maxBotJump = Math.max(maxBotJump, Math.abs(visible[i].lastBot - visible[i - 1].lastBot));
      maxScrollJump = Math.max(maxScrollJump, Math.abs(visible[i].y - visible[i - 1].y));
    }
    const last = visible.at(-1);
    const mdFrames = [...document.querySelectorAll(".transcript-blocks .md .md-img-frame")].map((el) => {
      const r = el.getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.height)];
    });
    return {
      visibleCount: visible.length,
      maxBotJump,
      maxScrollJump,
      finalGap: last ? last.gap : -1,
      finalH: document.documentElement.scrollHeight,
      arrivedCount: window.__swarmSent.filter((m) => m.action === "arrived").length,
      loadOlderCount: window.__swarmSent.filter((m) => m.action === "loadOlder").length,
      mdFrames,
    };
  });
  assert(openRes.visibleCount > 0 && openRes.arrivedCount === 1,
    `short-tail chat must reveal once after fillOlder finishes: ${JSON.stringify(openRes)}`);
  assert(openRes.maxBotJump <= 1 && openRes.maxScrollJump <= 1,
    `visible transcript jumped after reveal (bot=${openRes.maxBotJump}px, y=${openRes.maxScrollJump}px): ${JSON.stringify(openRes)}`);
  assert(Math.abs(openRes.finalGap) <= 1,
    `revealed chat must rest at bottom (gap=${openRes.finalGap}): ${JSON.stringify(openRes)}`);
  assert(openRes.mdFrames.length === 2 && openRes.mdFrames.every(([w, h]) => w > 300 && h > 200),
    `inline markdown images must be wrapped in steady 4:3 frames: ${JSON.stringify(openRes.mdFrames)}`);

  // 2. Release delayed images (including 404 md-missing.png) and verify zero scrollHeight/rect shift.
  releaseImgs();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll(".att-media-tile img, .transcript-blocks .md img[data-md-img]")];
    return imgs.length === 8 && imgs.every((i) => i.complete);
  });
  await page.waitForTimeout(160);
  const afterLoad = await page.evaluate(() => ({
    scrollH: document.documentElement.scrollHeight,
    mdFrames: [...document.querySelectorAll(".transcript-blocks .md .md-img-frame")].map((el) => {
      const r = el.getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.height)];
    }),
    mdImgs: [...document.querySelectorAll(".transcript-blocks .md img[data-md-img]")].map((el) => {
      const r = el.getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.height), el.naturalWidth];
    }),
  }));
  assert(afterLoad.scrollH === openRes.finalH,
    `delayed/broken image arrival shifted scrollHeight: ${openRes.finalH} -> ${afterLoad.scrollH}`);
  assert(JSON.stringify(afterLoad.mdFrames) === JSON.stringify(openRes.mdFrames),
    `md-img-frame changed size after load/404: ${JSON.stringify({ before: openRes.mdFrames, after: afterLoad.mdFrames })}`);
  assert(afterLoad.mdImgs.some(([, , nw]) => nw === 0) && afterLoad.mdImgs.every(([w, h], idx) =>
    w === openRes.mdFrames[idx][0] && h === openRes.mdFrames[idx][1]),
    `broken or loaded md img deviated from its frame: ${JSON.stringify(afterLoad.mdImgs)}`);

  // 3. Late loadOlder prepend while stuck to bottom (past snapUntil) must snap synchronously with zero drift.
  const lateRes = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const now = Math.floor(Date.now() / 1000);
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "img-late-prepend",
      title: "Late Prepend",
      state: "idle",
      working: false,
      hasOlder: true,
      items: [
        { id: "lu1", ord: 400, kind: "user", ts: now - 100, text: "Check mockups" },
        { id: "lm1", ord: 401, kind: "tool", ts: now - 90, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["lmsg1"], head_id: "lmsg1",
            bubbles: ["Six images:"],
            attached_outputs: [
              { kind: "file", ref: "/img-open/p1.png", title: "1" },
              { kind: "file", ref: "/img-open/p2.png", title: "2" },
              { kind: "file", ref: "/img-open/p3.png", title: "3" },
              { kind: "file", ref: "/img-open/p4.png", title: "4" },
              { kind: "file", ref: "/img-open/p1.png", title: "5" },
              { kind: "file", ref: "/img-open/p2.png", title: "6" },
            ],
            last_message: true,
          },
        } },
      ],
    });
    // Wait past snapUntil (800ms) and arriveUntil (900ms), and confirm `.arriving` has cleared.
    await wait(1050);
    const lateArriveDeadline = performance.now() + 2000;
    while (document.getElementById("root").classList.contains("arriving") && performance.now() < lateArriveDeadline) {
      await wait(50);
    }
    const lastEl = () => [...document.querySelectorAll("[data-slot='blocks'] > [data-block-id]:not(.meta-host)")].at(-1);
    const beforeBot = Math.round(lastEl().getBoundingClientRect().bottom);
    const bots = [];
    let watching = true;
    const watch = () => {
      bots.push(Math.round(lastEl().getBoundingClientRect().bottom));
      if (watching) requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "img-late-prepend",
      hasOlder: false,
      upsert: [
        { id: "lu0", ord: 100, kind: "user", ts: now - 9000, text: "Earlier prompt" },
        { id: "lm0", ord: 101, kind: "tool", ts: now - 8900, tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["lmsg0"], head_id: "lmsg0",
            bubbles: ["Earlier images:"],
            attached_outputs: [
              { kind: "file", ref: "/img-open/p1.png", title: "o1" },
              { kind: "file", ref: "/img-open/p2.png", title: "o2" },
            ],
            last_message: true,
          },
        } },
      ],
    });
    const lateStart = performance.now();
    const lateDeadline = lateStart + 3000;
    while ((performance.now() - lateStart < 350 || bots.length < 4) && performance.now() < lateDeadline) {
      await wait(50);
    }
    watching = false;
    const maxDrift = Math.max(0, ...bots.map((b) => Math.abs(b - beforeBot)));
    const gap = Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight));
    return { beforeBot, maxDrift, gap };
  });
  assert(lateRes.maxDrift <= 1 && Math.abs(lateRes.gap) <= 1,
    `late prepend while stuck to bottom drifted (${JSON.stringify(lateRes)})`);

  assert(errors.length === 0, `image open stability errors:\n${errors.join("\n")}`);
  await page.close();
  console.log("image open stability test: PASSED");
}

// iPhone regression gate for:
// 1) White-screen scroll-away prevention: with keyboard open during a working turn, a large block
//    contraction + new message must keep `floorEl` capped so messages always remain visible above
//    the dock/keyboard, and must eventually ease back to 0 even while `working: true`.
// 2) Single-layer reveal: `nativeCover: true` skips redundant `#root.arriving` opacity hiding while
//    still parking at bottom and posting `arrived`; loading placeholder -> real items applies
//    `.arriving` before painting blocks (zero 1-frame flash).
async function runWhiteScreenAndRevealTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 402, height: 874 }, hasTouch: true, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=none&platform=ios`, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "ios", phone: true });
  });
  await sendDock(page, { height: 120 + 336, keyboard: 336, settled: true });

  // 1. White-screen prevention on iPhone with keyboard open while working.
  const ws = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const floorH = () => {
      const el = document.querySelector("#root > div[aria-hidden='true']:last-child");
      return el ? el.offsetHeight : 0;
    };
    const now = Math.floor(Date.now() / 1000);
    const items = [];
    for (let i = 0; i < 16; i += 1) {
      items.push({ id: `u${i}`, ord: i * 2 + 1, kind: "user", ts: now - 500 + i * 10, text: `Turn ${i}` });
      items.push({ id: `a${i}`, ord: i * 2 + 2, kind: "agent", ts: now - 495 + i * 10, text: `Reply ${i}: steady content.` });
    }
    items.push({ id: "tall", ord: 100, kind: "agent", ts: now - 2, text: "Paragraph line.\n\n".repeat(18) });
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ws-kb", title: "WS", state: "working", working: true, items,
    });
    const wsArriveDeadline = performance.now() + 2000;
    while (document.getElementById("root").classList.contains("arriving") && performance.now() < wsArriveDeadline) {
      await wait(50);
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    // Contract the tall reply drastically while still working (simulating turn rewrite / collapse).
    window.SwarmChat.receive({
      type: "patch", sessionId: "ws-kb", state: "working", working: true,
      upsert: [{ id: "tall", ord: 100, kind: "agent", ts: now - 1, text: "Short." }],
    });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const peakFloor = floorH();
    const visibleBlocks = [...document.querySelectorAll("[data-slot='blocks'] > [data-block-id]:not(.meta-host)")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.bottom > 0 && r.top < (window.innerHeight - 456);
      }).length;
    // Wait past the 1800ms working hold window and verify floor eases away even while working.
    // `easeFloor` steps per rAF frame (<= 18px/frame), and headless Chromium rAF on a busy Mac can
    // throttle past 100ms/frame, so poll up to 8s instead of relying on a fixed 2400ms sleep.
    const easeDeadline = performance.now() + 8000;
    while (floorH() > 0 && performance.now() < easeDeadline) {
      await wait(100);
    }
    const easedFloor = floorH();
    return { peakFloor, visibleBlocks, easedFloor, cap: Math.round((window.innerHeight - 456) * 0.45) };
  });
  assert(ws.peakFloor <= ws.cap + 2, `floor spacer exceeded safe viewport cap with keyboard open: ${JSON.stringify(ws)}`);
  assert(ws.visibleBlocks >= 1, `transcript was pushed completely off-screen into white space: ${JSON.stringify(ws)}`);
  assert(ws.easedFloor === 0, `floor spacer remained frozen while working: ${JSON.stringify(ws)}`);

  // 2. Single-layer reveal with `nativeCover: true` skips `.arriving` opacity hiding.
  const nativeRev = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__swarmSent = [];
    let sawArriving = false;
    const root = document.getElementById("root");
    const mo = new MutationObserver(() => {
      if (root.classList.contains("arriving")) sawArriving = true;
    });
    mo.observe(root, { attributes: true, attributeFilter: ["class"] });
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: `nc${i}`, ord: i + 1, kind: i % 2 ? "agent" : "user", text: `Native cover row ${i}`,
    }));
    window.SwarmChat.receive({
      type: "setSession", sessionId: "native-cover-chat", title: "NC", state: "idle",
      working: false, nativeCover: true, items,
    });
    const arrivedCount = () => (window.__swarmSent || [])
      .filter((m) => m.action === "arrived" && m.sessionId === "native-cover-chat").length;
    const revDeadline = performance.now() + 2000;
    while (arrivedCount() < 1 && performance.now() < revDeadline) await wait(50);
    await wait(50);
    mo.disconnect();
    const arrived = arrivedCount();
    const gap = Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight));
    return { sawArriving, arrived, gap };
  });
  assert(!nativeRev.sawArriving, `nativeCover switch must not double-hide #root with .arriving: ${JSON.stringify(nativeRev)}`);
  assert(nativeRev.arrived === 1 && Math.abs(nativeRev.gap) <= 2,
    `nativeCover switch must park at bottom and report arrived once: ${JSON.stringify(nativeRev)}`);

  // 3. Loading placeholder -> real items applies `.arriving` synchronously before rendering blocks.
  const placeholderRev = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const root = document.getElementById("root");
    window.SwarmChat.receive({
      type: "setSession", sessionId: "cold-placeholder", title: "Cold", state: "loading",
      loading: true, items: [],
    });
    // Let loading placeholder settle past its 1000ms arriveUntil with `.arriving` removed.
    const coldDeadline = performance.now() + 3000;
    while (root.classList.contains("arriving") && performance.now() < coldDeadline) await wait(50);
    const spinner = root.querySelector(".empty-state > .spinner");
    const spinnerSize = [spinner?.offsetWidth, spinner?.offsetHeight];
    const rect = spinner.getBoundingClientRect();
    const centered = Math.abs(rect.left + rect.right - innerWidth) <= 1 &&
      Math.abs(rect.top + rect.bottom - (innerHeight - 456)) <= 1;
    // Interactive dismissal updates the floating controls before the transcript layout settles.
    window.SwarmChat.receive({ type: "dock", height: 300, keyboard: 180, keyboardMoving: true });
    const moving = spinner.getBoundingClientRect();
    const followsDock = Math.abs(moving.top + moving.bottom - (innerHeight - 300)) <= 1;
    window.SwarmChat.receive({ type: "dock", height: 456, keyboard: 336, settled: true });
    let flashedVisibleBlock = false;
    const mo = new MutationObserver(() => {
      if (root.querySelector("[data-block-id]") && !root.classList.contains("arriving")) {
        flashedVisibleBlock = true;
      }
    });
    mo.observe(root, { childList: true, subtree: true });
    window.SwarmChat.receive({
      type: "setSession", sessionId: "cold-placeholder", title: "Cold", state: "idle",
      loading: false, items: Array.from({ length: 12 }, (_, i) => ({
        id: `cp${i}`, ord: i + 1, kind: i % 2 ? "agent" : "user", text: `Cold item ${i}`,
      })),
    });
    const arrivingImmediately = root.classList.contains("arriving");
    mo.disconnect();
    const revDeadline = performance.now() + 2000;
    while (root.classList.contains("arriving") && performance.now() < revDeadline) await wait(50);
    const revealed = !root.classList.contains("arriving");
    const gap = Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight));
    return { flashedVisibleBlock, arrivingImmediately, revealed, gap, spinnerSize, centered, followsDock };
  });
  assert(placeholderRev.spinnerSize.every(size => size === 32),
    `empty chat should show a 32px spinner: ${JSON.stringify(placeholderRev.spinnerSize)}`);
  assert(placeholderRev.centered, "loading spinner should center above the keyboard and composer");
  assert(placeholderRev.followsDock, "loading spinner should follow the moving keyboard before layout settles");
  assert(!placeholderRev.flashedVisibleBlock && placeholderRev.arrivingImmediately,
    `placeholder -> transcript flashed visible block before .arriving: ${JSON.stringify(placeholderRev)}`);
  assert(placeholderRev.revealed && Math.abs(placeholderRev.gap) <= 2,
    `placeholder -> transcript failed to reveal parked at bottom: ${JSON.stringify(placeholderRev)}`);

  // 4. Self-healing dock deferral latch: if native sends `keyboardMoving: true` and drops `settled`,
  // `--dock-height` must recover automatically after the busy timeout instead of sticking forever.
  // Also verify short chats report real `#root` `contentHeight` (< innerHeight) to Swift so native
  // keyboard tracking never confuses `body { min-height: 100dvh }` for a full-screen transcript.
  const recovery = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "short-self-heal", title: "Short", state: "idle",
      working: false, items: [{ id: "su1", ord: 1, kind: "user", text: "Hi" }],
    });
    const arrivedHeightsOf = () => (window.__swarmSent || [])
      .filter((m) => m.action === "arrived" && m.sessionId === "short-self-heal" && typeof m.contentHeight === "number")
      .map((m) => m.contentHeight);
    const arriveDeadline = performance.now() + 2000;
    while (arrivedHeightsOf().length === 0 && performance.now() < arriveDeadline) await wait(50);
    const arrivedHeights = arrivedHeightsOf();
    const stateHeight = window.SwarmChat.getState().contentHeight;
    const padOf = () => parseFloat(getComputedStyle(document.getElementById("root")).paddingBottom);
    const dockVar = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dock-height"));
    // Keyboard starts dismissing with `keyboardMoving: true`, then `settled` is intentionally dropped.
    window.SwarmChat.receive({
      type: "dock", height: 120, keyboard: 0, duration: 0.25, keyboardMoving: true,
      panel: [16, innerWidth - 32, 112],
    });
    const duringDockVar = dockVar();
    const healDeadline = performance.now() + 2500; // past max(250, 300) + 500ms self-heal window
    while (Math.abs(dockVar() - 120) > 1 && performance.now() < healDeadline) await wait(50);
    const healedDockVar = dockVar();
    const healedPad = padOf();
    return { arrivedHeights, stateHeight, duringDockVar, healedDockVar, healedPad };
  });
  assert(recovery.arrivedHeights.length > 0 && recovery.arrivedHeights.at(-1) < 700 && recovery.stateHeight < 700,
    `short chat must report real #root contentHeight (< viewport 874px): ${JSON.stringify(recovery)}`);
  assert(recovery.duringDockVar > 400 && Math.abs(recovery.healedDockVar - 120) <= 1,
    `dockLayoutDeferred latch failed to self-heal after dropped settled: ${JSON.stringify(recovery)}`);

  assert(errors.length === 0, `white-screen & reveal test errors:\n${errors.join("\n")}`);
  await page.close();
  console.log("ios white-screen and single-layer reveal test: PASSED");
}

// Regression gate for Mac animated composer dock height changes (`duration > 0`, `keyboard: 0`)
// and pending tray smooth exit ghost + state-change morph.
async function runMacComposerMotionTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 1140, height: 760 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "init", platform: "mac", hardwareKeyboard: true });
    const now = Math.floor(Date.now() / 1000);
    const items = [];
    for (let i = 0; i < 24; i += 1) {
      items.push({ id: `mu${i}`, ord: i * 2 + 1, kind: "user", ts: now - 400 + i * 10, text: `Mac turn ${i}` });
      items.push({ id: `ma${i}`, ord: i * 2 + 2, kind: "agent", ts: now - 395 + i * 10, text: `Reply ${i}: steady content across lines.` });
    }
    window.SwarmChat.receive({ type: "setSession", sessionId: "mac-motion", title: "Mac Motion", state: "idle", working: false, items });
  });
  await sendDock(page, { height: 104, keyboard: 0, panel: [90, 960, 90] });
  await page.waitForFunction(() => !document.getElementById("root").classList.contains("arriving"), null, { timeout: 2500 });
  await page.waitForTimeout(900); // past snapUntil

  const res = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const floorH = () => {
      const el = document.querySelector("#root > div[aria-hidden='true']:last-child");
      return el ? el.offsetHeight : 0;
    };
    window.scrollTo(0, document.documentElement.scrollHeight);
    await frame();
    await frame();

    // 1. Animated composer growth (+68px, e.g. adding attachments or quote + lines):
    //    must glide smoothly rather than teleporting the full delta on the very first frame.
    const y0 = window.scrollY;
    window.SwarmChat.receive({ type: "dock", height: 172, keyboard: 0, duration: 0.28, panel: [90, 960, 158] });
    await frame();
    const afterOneFrame = window.scrollY - y0;
    const growDeadline = performance.now() + 2500;
    while (document.documentElement.scrollHeight - (window.scrollY + window.innerHeight) > 1 && performance.now() < growDeadline) {
      await wait(40);
    }
    const growGap = Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight));

    // 2. Animated non-send composer shrink (-68px, e.g. dismissing quote or attachments):
    //    preserves floor momentarily so transcript does not snap down in 1 frame, then eases to 0.
    window.SwarmChat.receive({ type: "dock", height: 104, keyboard: 0, duration: 0.28, panel: [90, 960, 90] });
    const peakShrinkFloor = floorH();
    const shrinkDeadline = performance.now() + 3000;
    while (floorH() > 0 && performance.now() < shrinkDeadline) {
      await wait(40);
    }
    const finalShrinkFloor = floorH();

    // 3. Pending tray sending -> failed state morph & smooth exit ghost on clear.
    const pollUntil = async (pred: () => boolean, timeoutMs = 1500) => {
      const deadline = performance.now() + timeoutMs;
      while (!pred() && performance.now() < deadline) {
        await frame();
      }
    };
    const now = Math.floor(Date.now() / 1000);
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "mac-motion",
      upsert: [{ id: "loc-p1", ord: 200, kind: "user", ts: now, text: "Queued note", local: "sending", queued: true }],
    });
    const trayEl = document.getElementById("pending-tray");
    await pollUntil(() => Boolean(trayEl && !trayEl.hidden && trayEl.getBoundingClientRect().height > 1));
    const trayVisible = Boolean(trayEl && !trayEl.hidden);
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "mac-motion",
      upsert: [{ id: "loc-p1", ord: 200, kind: "user", ts: now, text: "Queued note", local: "failed" }],
    });
    await pollUntil(() => {
      const card = document.querySelector('#pending-tray .pending-card[data-pending-id="loc-p1"]');
      return Boolean(card && card.querySelector(".pending-failed-bar") && trayEl && trayEl.getBoundingClientRect().height > 1);
    });
    const failedCard = document.querySelector('#pending-tray .pending-card[data-pending-id="loc-p1"]');
    const failedHasBar = Boolean(failedCard && failedCard.querySelector(".pending-failed-bar"));
    const beforeExitRect = failedCard ? failedCard.getBoundingClientRect().toJSON() : null;
    window.SwarmChat.receive({ type: "patch", sessionId: "mac-motion", remove: ["loc-p1"] });
    await frame();
    const trayHiddenSync = Boolean(trayEl && trayEl.hidden);
    const ghostEl = document.querySelector<HTMLElement>('[data-motion-ghost="1"]');
    const ghostCardEl = ghostEl ? ghostEl.querySelector<HTMLElement>(".pending-card") : null;
    const ghostSpawned = document.querySelectorAll('[data-motion-ghost="1"]').length;
    const ghostCardRect = ghostCardEl ? ghostCardEl.getBoundingClientRect().toJSON() : null;
    await pollUntil(() => document.querySelectorAll('[data-motion-ghost="1"]').length === 0, 1500);
    const ghostLeft = document.querySelectorAll('[data-motion-ghost="1"]').length;
    return {
      afterOneFrame,
      growGap,
      peakShrinkFloor,
      finalShrinkFloor,
      trayVisible,
      failedHasBar,
      beforeExitRect,
      ghostCardRect,
      trayHiddenSync,
      ghostSpawned,
      ghostLeft,
    };
  });

  assert(res.afterOneFrame < 64, `animated dock growth teleported in 1 frame: ${JSON.stringify(res)}`);
  assert(Math.abs(res.growGap) <= 1, `animated dock growth did not land at bottom: ${JSON.stringify(res)}`);
  assert(res.peakShrinkFloor >= 40 && res.finalShrinkFloor === 0,
    `animated dock shrink did not preserve and ease floor cleanly: ${JSON.stringify(res)}`);
  assert(res.trayVisible && res.failedHasBar && res.trayHiddenSync && res.ghostSpawned === 1 && res.ghostLeft === 0,
    `pending tray state/exit motion failed: ${JSON.stringify(res)}`);
  assert(
    res.beforeExitRect && res.ghostCardRect &&
    Math.abs(res.ghostCardRect.right - res.beforeExitRect.right) <= 14 &&
    res.beforeExitRect.left >= 90 && Math.abs(res.beforeExitRect.right - 1050) <= 2,
    `pending card / exit ghost geometry misaligned on Mac: ${JSON.stringify({ before: res.beforeExitRect, ghost: res.ghostCardRect })}`,
  );

  // 4. Pending tray horizontal alignment across Mac wide (1400), iPad (890), and iPhone (393):
  //    must stay inside the centered stage column before dock arrives, on zero-width panel, on
  //    narrow-to-wide panel updates, and never stick to x = 0.
  const alignCases = [
    { name: "mac-wide", platform: "mac", width: 1400, height: 820, expectedLeft: 220, expectedRight: 1180, narrowPanel: [45, 470, 88] },
    { name: "ipad", platform: "ios", width: 890, height: 834, expectedLeft: 125, expectedRight: 765, narrowPanel: null },
    { name: "iphone", platform: "ios", width: 393, height: 852, expectedLeft: 16, expectedRight: 377, narrowPanel: null },
  ];
  for (const c of alignCases) {
    const p = await browser.newPage({ viewport: { width: c.width, height: c.height } });
    p.on("pageerror", (e) => errors.push(`${c.name}: pageerror ${e.message}`));
    await p.goto(`${baseUrl}/index.html?demo=none&platform=${c.platform}`, { waitUntil: "networkidle" });
    const geom = await p.evaluate(async (cfg) => {
      const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const now = Math.floor(Date.now() / 1000);
      const quoteItem = {
        id: "loc-align",
        ord: 10,
        kind: "user",
        ts: now,
        local: "sending",
        queued: true,
        text: "> Quoted context line that should truncate cleanly inside the pending card max-width without overflowing\n\nAlignment check",
      };
      // Pre-dock / zero-panel fallback: dock must default to centered stage column, never x = 0 / negative.
      window.SwarmChat.receive({ type: "dock", height: 104, keyboard: 0, panel: [0, 0, 88] });
      window.SwarmChat.receive({ type: "setSession", sessionId: "align", working: true, items: [quoteItem] });
      await frame();
      const measure = () => {
        const dock = document.getElementById("composer-dock")!.getBoundingClientRect();
        const card = document.querySelector("#pending-tray .pending-card")!.getBoundingClientRect();
        return {
          dockLeft: dock.left,
          dockRight: dock.right,
          cardLeft: card.left,
          cardRight: card.right,
          cardWidth: card.width,
        };
      };
      const fallback = measure();
      let narrow = null;
      if (cfg.narrowPanel) {
        window.SwarmChat.receive({ type: "dock", height: 104, keyboard: 0, panel: cfg.narrowPanel });
        await frame();
        narrow = measure();
      }
      window.SwarmChat.receive({
        type: "dock",
        height: 104,
        keyboard: 0,
        panel: [cfg.expectedLeft, cfg.expectedRight - cfg.expectedLeft, 88],
      });
      await frame();
      const settled = measure();
      return { fallback, narrow, settled };
    }, c);
    assert(
      Math.abs(geom.fallback.cardRight - c.expectedRight) <= 2 && geom.fallback.cardLeft >= c.expectedLeft - 1,
      `${c.name} zero-panel fallback misaligned: ${JSON.stringify(geom.fallback)}`,
    );
    if (geom.narrow && c.narrowPanel) {
      assert(
        geom.narrow.cardLeft >= c.narrowPanel[0] - 1 &&
        Math.abs(geom.narrow.cardRight - (c.narrowPanel[0] + c.narrowPanel[1])) <= 2,
        `${c.name} narrow dock overflowed composer left edge: ${JSON.stringify(geom.narrow)}`,
      );
    }
    assert(
      Math.abs(geom.settled.cardRight - c.expectedRight) <= 2 && geom.settled.cardLeft >= c.expectedLeft - 1,
      `${c.name} settled dock misaligned: ${JSON.stringify(geom.settled)}`,
    );
    await p.close();
  }
  assert(errors.length === 0, `mac composer motion errors:\n${errors.join("\n")}`);
  await page.close();
  console.log("mac composer dock and pending tray motion test: PASSED");
}

async function runTopFadeSuppressionTest(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 960, height: 700 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await sendDock(page);
  await page.waitForTimeout(200);
  const res = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const items = [];
    for (let i = 0; i < 40; i += 1) {
      items.push({ id: `tf${i}`, ord: 100 + i, kind: i % 2 ? "agent" : "user", text: `Line ${i} with enough copy to scroll cleanly under the header.` });
    }
    window.SwarmChat.receive({ type: "setSession", sessionId: "tf", title: "Header", items });
    await wait(150);
    window.scrollTo(0, 200);
    window.dispatchEvent(new Event("scroll"));
    await wait(60);
    const fade = document.getElementById("top-fade");
    const defaultOn = Boolean(fade && fade.classList.contains("on") && getComputedStyle(fade).display !== "none");

    window.SwarmChat.receive({ type: "inset", top: 58, bottom: 0, topFade: false });
    window.dispatchEvent(new Event("scroll"));
    await wait(60);
    const suppressedOff = Boolean(
      fade &&
      !fade.classList.contains("on") &&
      document.documentElement.dataset.topFade === "off" &&
      getComputedStyle(fade).display === "none",
    );
    const rootPadTop = parseFloat(getComputedStyle(document.getElementById("root")!).paddingTop);

    window.SwarmChat.receive({ type: "inset", top: 6, topFade: true });
    window.dispatchEvent(new Event("scroll"));
    await wait(60);
    const restoredOn = Boolean(
      fade &&
      fade.classList.contains("on") &&
      !("topFade" in document.documentElement.dataset) &&
      getComputedStyle(fade).display !== "none",
    );
    return { defaultOn, suppressedOff, restoredOn, rootPadTop };
  });
  assert(res.defaultOn, `expected .top-fade active by default when scrolled: ${JSON.stringify(res)}`);
  assert(res.suppressedOff, `expected topFade: false to hide .top-fade: ${JSON.stringify(res)}`);
  assert(res.rootPadTop >= 69, `expected --inset-top: 58px + 12px root padding, got ${res.rootPadTop}`);
  assert(res.restoredOn, `expected topFade: true to restore .top-fade: ${JSON.stringify(res)}`);
  assert(errors.length === 0, `top fade suppression errors:\n${errors.join("\n")}`);
  await page.close();
  console.log("top fade suppression test: PASSED");
}

