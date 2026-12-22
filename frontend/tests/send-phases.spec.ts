import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { webRoot, assert, sendDock, composerState } from "./helpers";

test("failure", async ({ browser, baseURL }) => {
  await runFailureTest(browser, baseURL);
});
test("collapse errors @gate", async ({ browser, baseURL }, testInfo) => {
  await runCollapseErrorsTest(browser, baseURL, testInfo.outputDir);
});
test("connection @gate", async ({ browser, baseURL }, testInfo) => {
  await runConnectionTest(browser, baseURL, testInfo.outputDir);
});
test("phase timeout @gate", async ({ browser, baseURL }) => {
  await runPhaseTimeoutTest(browser, baseURL);
});
test("behind step @gate", async ({ browser, baseURL }) => {
  await runBehindStepTest(browser, baseURL);
});
test("wait for model", async ({ browser, baseURL }) => {
  await runWaitForModelTest(browser, baseURL);
});
test("stop @gate", async ({ browser, baseURL }, testInfo) => {
  await runStopTest(browser, baseURL, testInfo.outputDir);
});
test("pending tray", async ({ browser, baseURL }, testInfo) => {
  await runPendingTrayTest(browser, baseURL, testInfo.outputDir);
});
test("composer mask", async ({ browser, baseURL }, testInfo) => {
  await runComposerMaskTest(browser, baseURL, testInfo.outputDir);
});
test("initial working", async ({ browser, baseURL }, testInfo) => {
  await runInitialWorkingTest(browser, baseURL, testInfo.outputDir);
});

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
    const head = document.querySelector(".live-area .live-capsule-body");
    return {
      same: Boolean(card && after === card),
      heldForWords,
      headError: Boolean(head && !head.hidden && head.classList.contains("live-error") && head.textContent.includes("agy restarted")),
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
    const text = (x) => (x.querySelector(".live-capsule-text")?.textContent || "").trim();
    const lines = () => [...document.querySelectorAll(".live-area .live-capsule-body:not([hidden])")].map(text).filter(Boolean);
    const waitRow = () => {
      const row = [...document.querySelectorAll(".live-area .live-capsule-body:not([hidden])")].find((x) => text(x).startsWith("Thinking"));
      return row ? `${text(row)}|${row.dataset.elapsed || ""}` : "";
    };
    const waitHasTimerEl = () => Boolean(document.querySelector(".live-area .live-capsule-body:not([hidden]) .live-time"));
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
    send({ state: "idle", working: false, upsert: [{ id: "a995", ord: 995.5, kind: "agent", ts: now(), text: "checked" }] });
    await wait(200);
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
    send({ state: "idle", working: false, upsert: [{ id: "a997", ord: 997.5, kind: "agent", ts: now(), text: "traced" }] });
    await wait(200);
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

async function runPendingTrayTest(browser, baseUrl, outDir) {
  const errors = [];

  // 1. Visual showcase shots (Mac + iPhone, Light + Dark) with sending (quoted, inline in the transcript), queued (with thumbnail), failed, and scroll-to-bottom button clear of tray
  const shotCases = [
    { name: "pending-tray-mac", platform: "mac", width: 980, height: 820 },
    { name: "pending-tray-ipad", platform: "ios", width: 890, height: 834 },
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
        // .user-bubble caps at 540px on wide stages or leaves a max(52px, 24%) left gutter (tokens.css).
        const expectedMaxWidth = Math.min(540, userCol - Math.max(52, userCol * 0.24));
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
          // The bubble's shape is on .user-card, which wraps .user-text (app.css .user-card).
          userRadius: userBubble && userBubble.closest(".user-card") ? getComputedStyle(userBubble.closest(".user-card")).borderRadius : null,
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
        assert(layout.cardRadius === layout.userRadius, `${c.name}-${scheme}: .pending-card radius (${layout.cardRadius}) must match .user-card (${layout.userRadius})`);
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

  // Failed item Retry / Discard + Media preview actions + Everything hides tray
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
  // Discard asks once more before it deletes (app.js handleDiscardClick): the first tap arms it.
  await page.click('#pending-tray [data-discard="local-fail-1"]');
  const armed = await page.evaluate(() => ({
    armed: document.querySelector('#pending-tray [data-discard="local-fail-1"]')?.dataset.armed === "1",
    sent: (window.__swarmSent || []).some((m) => m.action === "discard"),
  }));
  assert(armed.armed && !armed.sent, `the first Discard tap only arms it: ${JSON.stringify(armed)}`);
  await page.click('#pending-tray [data-discard="local-fail-1"]');
  const actions = await page.evaluate(() => window.__swarmSent || []);
  assert(actions.some((m) => m.action === "previewImage" && m.index === 0), `pending media preview works: ${JSON.stringify(actions)}`);
  assert(actions.some((m) => m.action === "retry" && m.itemId === "local-fail-1"), `pending retry works: ${JSON.stringify(actions)}`);
  assert(actions.some((m) => m.action === "discard" && m.itemId === "local-fail-1"), `pending discard works: ${JSON.stringify(actions)}`);

  // Switching to Home hides #pending-tray and keeps empty iOS Home at exact viewport height
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--safe-top", "116px");
    document.documentElement.style.setProperty("--safe-bottom", "34px");
    window.SwarmChat.receive({ type: "setSession", sessionId: "home-everything", title: "Everything", items: [] });
  });
  await page.waitForTimeout(150);
  const homeCheck = await page.evaluate(() => ({
    trayHidden: document.getElementById("pending-tray").hidden,
    trayCards: document.querySelectorAll("#pending-tray .pending-card").length,
    sh: document.documentElement.scrollHeight,
    ih: window.innerHeight,
  }));
  assert(homeCheck.trayHidden && homeCheck.trayCards === 0, `Everything must hide and clear #pending-tray: ${JSON.stringify(homeCheck)}`);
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
        // The head is one shimmering capsule beside the avatar (app.js renderCapsule): a thought shows its
        // heading there, as in streaming.spec "thinking".
        await waitFor(() => [...document.querySelectorAll(".live-capsule-body.running .live-capsule-text")].some((el) => el.textContent === "Inspecting CSS"));
        const afterThought = auditSpinners();
        const heads = [...document.querySelectorAll(".live-capsule-body.running .live-capsule-text")];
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
      assert(transitions.thoughtHeadline === "Inspecting CSS",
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

