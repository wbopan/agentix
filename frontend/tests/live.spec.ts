import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { assert, webkitPage, sendDock, sendCommand, composerState } from "./helpers";

test("progress", async ({ browser, baseURL }, testInfo) => {
  await runProgressTest(browser, baseURL, testInfo.outputDir);
});
test("summary turn @gate", async ({ browser, baseURL }) => {
  await runSummaryTurnTest(browser, baseURL);
});
test("live summary @gate", async ({ browser, baseURL }, testInfo) => {
  await runLiveSummaryTest(browser, baseURL, testInfo.outputDir);
});
test("live footer redesign @gate", async ({ browser, baseURL }) => {
  await runLiveFooterRedesignTest(browser, baseURL);
});
test("status card @gate", async ({ browser, baseURL }) => {
  await runStatusCardTest(browser, baseURL);
});
test("checklist @gate", async ({ browser, baseURL }) => {
  await runChecklistTest(browser, baseURL);
});
test("turn gap @gate", async ({ browser, baseURL }) => {
  await runTurnGapTest(browser, baseURL);
});
test("turn", async ({ browser, baseURL }) => {
  await runTurnTest(browser, baseURL);
});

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
      const headEl = document.querySelector(".live-area .live-head-main");
      const head = headEl && headEl.offsetHeight > 0 ? headEl.innerText.trim() : "";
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
  assert(Object.values(samples).every((s) => s.height === (s.workingCapsule ? 36 : 0) && !s.jumps),
    "Live area stays 36px while working and collapses to 0px while idle without inline expansion or navigation");
  assert(Object.values(samples).every((s) => s.button === s.expanded && s.dockY === empty.dockY),
    "Toolbar and card agree and the composer never moves");
  assert(progress.count === "1/1" && again.count === "1/1" && next.count === "1/1", "Count follows the session");
  assert(empty.expanded === "false" && opened.expanded === "true" && hidden.expanded === "false" && first.expanded === "true", "Empty summary toggles");
  assert([first, commentary, steered].every((s) => s.rows.length === 1 && s.rows[0].includes("file2")),
    "Commentary and repeated steer preserve the live steps");
  assert([progress, again].every((s) => s.rows.length === 1 && s.rows[0].includes("核验输出")), "Progress wins for this turn");
  assert(next.head === "Reading file13" && restart.head === "Reading file19",
    `Without an engine notice the live capsule shows the concise concrete-object label, got ${JSON.stringify([next.head, restart.head])}`);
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
  assert(s1Before.capText === "Thinking" && s1Before.shellH === 36 && s1Before.noCard,
    `thought-only turn renders concise Thinking in 36px capsule before liveSummary arrives: ${JSON.stringify(s1Before)}`);

  // Once liveSummary arrives for the pure-thinking turn, it maps to concise Retrying / Working in the shimmering capsule.
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "ls-turn-1",
      liveSummary: { turnId: "u1", entries: [{ seq: 1, text: "Retrying after 429 rate limit", ts: nowSec }] },
    });
  }, { nowSec });
  await flush();
  const s1After = await page.evaluate(() => ({
    head: document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "",
    shimmer: Boolean(document.querySelector(".live-area .live-capsule-body.running")),
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
    noCard: Boolean(document.querySelector(".live-area")?.classList.contains("no-card")),
  }));
  assert(s1After.head === "Retrying" && s1After.shimmer && s1After.shellH === 36 && s1After.noCard,
    `retry liveSummary notice renders concise Retrying with shimmer inside 36px capsule without opening composer Steps: ${JSON.stringify(s1After)}`);

  // 2. Tool calls + liveSummary notice inside the 36px capsule + floating composer Steps popover.
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-turn-2", state: "working", working: true, hasOlder: false, look,
      liveSummary: {
        turnId: "u1",
        entries: [
          { seq: 1, text: "翻完接口日志，定位到超时入口", ts: nowSec - 20 },
          { seq: 2, text: "Retrying request after backoff", ts: nowSec - 5 },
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
  assert(s2First.head === "Working" && s2First.headShimmer && !s2First.noCard,
    `first unseen non-retry summary maps to Working with shimmer inside capsule: ${JSON.stringify(s2First)}`);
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

  await page.waitForFunction(() => (document.querySelector(".live-area .live-capsule-text")?.textContent || "").trim() === "Retrying", null, { timeout: 4500 });
  const singleLineGuard = await page.evaluate(() => ({
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  }));
  assert(singleLineGuard.shellH === 36 && !singleLineGuard.overflowX,
    `summary keeps single-line 36px capsule without horizontal overflow: ${JSON.stringify(singleLineGuard)}`);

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
  // 2b-menu. Right-clicking or keyboard-activating the working capsule opens Agent Detail Steps without toggling the Steps card or HTML context menu.
  await page.evaluate(() => { window.__swarmSent = []; });
  await page.locator(".live-area.working-capsule .live-shell").click({ button: "right" });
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
      afterRightClick.menus[0].tab === "steps" &&
      afterRightClick.other.length === 0 &&
      afterRightClick.collapsed &&
      !afterRightClick.htmlMenuOpen,
    `right-clicking working capsule must open Agent Detail Steps without opening HTML menu: ${JSON.stringify(afterRightClick)}`
  );

  // Idle state hides the shell completely (zero resting avatar below the last bubble).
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
  await flush();
  const restHiddenCheck = await page.evaluate(() => ({
    rest: Boolean(document.querySelector(".live-area.rest")),
    hasAvatar: Boolean(document.querySelector(".live-avatar")),
    shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
  }));
  assert(restHiddenCheck.rest && !restHiddenCheck.hasAvatar && restHiddenCheck.shellH === 0,
    `idle state renders no resting avatar and collapses shell to 0px: ${JSON.stringify(restHiddenCheck)}`);

  // 3. Re-opening the same session lands directly on the latest played entry.
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-other", state: "idle", working: false, hasOlder: false, look,
      items: [{ id: "uo", ord: 1, kind: "user", ts: nowSec - 10, text: "hi" }, { id: "ao", ord: 2, kind: "agent", ts: nowSec - 5, text: "hi" }],
    });
  }, { look, nowSec });
  await flush();
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-turn-2", state: "working", working: true, hasOlder: false, look,
      liveSummary: {
        turnId: "u1",
        entries: [
          { seq: 1, text: "翻完接口日志，定位到超时入口", ts: nowSec - 20 },
          { seq: 2, text: "Retrying request after backoff", ts: nowSec - 5 },
        ],
      },
      items: [
        { id: "u1", ord: 1, kind: "user", ts: nowSec - 40, text: "排查下超时问题" },
        { id: "t4", ord: 7, kind: "tool", ts: nowSec - 12, tool: { name: "run_command", status: "running", icon: "terminal", act: ["Run", "Run"], detail: "pytest tests/" } },
      ],
    });
  }, { look, nowSec });
  await flush();
  const reopened = await page.evaluate(() => document.querySelector(".live-area .live-capsule-text")?.textContent.trim() || "");
  assert(reopened === "Retrying", `re-opening session skips already-played seq 1 and lands on Retrying: ${JSON.stringify(reopened)}`);

  // 3b. Multi-post board wake (grouped .turn-source): liveSummary matches whether turnId is the first or last inbox post.
  await page.evaluate(({ look, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "ls-multi-inbox", state: "working", working: true, hasOlder: false, look,
      liveSummary: { turnId: "s1127p2", entries: [{ seq: 1, text: "Retrying after transient error", ts: nowSec }] },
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
  assert(multiHead === "Retrying", `multi-post board wake renders concise summary notice: ${JSON.stringify(multiHead)}`);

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
    const cap = document.querySelector(".live-capsule-body");
    const card = document.querySelector(".live-card");
    const shell = document.querySelector(".live-shell");
    return {
      rest: area.classList.contains("rest"),
      workingCapsule: area.classList.contains("working-capsule"),
      waitingCapsule: area.classList.contains("waiting-capsule"),
      hasAvatar: Boolean(area.querySelector(".live-avatar")),
      canToggle: Boolean(window.__composerState?.progress),
      collapsed: area.classList.contains("collapsed"),
      noCard: area.classList.contains("no-card"),
      statusHidden: cap.hidden,
      cardH: Math.round(card.getBoundingClientRect().height),
      shellH: Math.round(shell.getBoundingClientRect().height),
    };
  });
  assert(
    idleInit.rest && !idleInit.workingCapsule && !idleInit.waitingCapsule && !idleInit.hasAvatar &&
      idleInit.canToggle && idleInit.collapsed && idleInit.noCard &&
      idleInit.statusHidden && idleInit.cardH === 0 && idleInit.shellH === 0,
    `idle finished turn with steps must hide live shell to 0px without resting avatar while keeping composer popover: ${JSON.stringify(idleInit)}`
  );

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
  // 3. Working capsule supports tap, keyboard and right-click to open Agent Detail Steps.
  await page.evaluate(({ nowSec }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({
      type: "patch", sessionId: "lf-idle-steps", state: "working", working: true,
      upsert: [{ id: "u2", ord: 9, kind: "user", ts: nowSec - 2, text: "再检查下" }],
    });
  }, { nowSec });
  await flush();
  const capsuleStyle = await page.evaluate(() => {
    const shell = document.querySelector(".live-area.working-capsule .live-shell");
    const bubble = document.querySelector(".transcript-blocks .agent-body");
    const shellCS = shell ? getComputedStyle(shell) : null;
    const bubbleCS = bubble ? getComputedStyle(bubble) : null;
    return {
      found: Boolean(shell && bubble),
      hasGlass: shell ? shell.classList.contains("glass") : null,
      shellBg: shellCS?.backgroundColor || null,
      bubbleBg: bubbleCS?.backgroundColor || null,
      border: shellCS?.borderTopWidth || null,
      shadow: shellCS?.boxShadow || null,
      backdrop: shellCS?.backdropFilter || null,
      cursor: shellCS?.cursor || null,
    };
  });
  assert(
    capsuleStyle.found && !capsuleStyle.hasGlass &&
      capsuleStyle.shellBg === capsuleStyle.bubbleBg &&
      capsuleStyle.border === "0px" && capsuleStyle.shadow === "none" &&
      capsuleStyle.backdrop === "none" && capsuleStyle.cursor === "default",
    `working capsule must match assistant bubble surface without glass/border/shadow: ${JSON.stringify(capsuleStyle)}`
  );
  const capBtn = page.getByRole("button", { name: "Inspect live steps", exact: true });
  await capBtn.press("Enter", { timeout: 2000 });
  await capBtn.press("Space", { timeout: 2000 });
  assert(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "agentMenu" && m.tab === "steps").length === 2),
    "the working capsule retains keyboard access to Agent Detail Steps");
  await page.evaluate(() => { window.__swarmSent = []; });
  await capBtn.click();
  const capTap = await page.evaluate(() => ({
    menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
  }));
  assert(capTap.menus.length === 1 && capTap.menus[0].sessionId === "lf-idle-steps" && capTap.menus[0].tab === "steps" && capTap.collapsed,
    `short tap on working capsule opens Agent Detail Steps without toggling card: ${JSON.stringify(capTap)}`);

  await page.evaluate(() => { window.__swarmSent = []; });
  await capBtn.click({ button: "right" });
  const capRight = await page.evaluate(() => ({
    menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    collapsed: document.querySelector(".live-area")?.classList.contains("collapsed"),
  }));
  assert(capRight.menus.length === 1 && capRight.menus[0].sessionId === "lf-idle-steps" && capRight.menus[0].tab === "steps" && capRight.collapsed,
    `right-click on working capsule opens Agent Detail Steps without toggling card: ${JSON.stringify(capRight)}`);
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "patch", sessionId: "lf-idle-steps", state: "idle", working: false });
  });
  await flush();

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

    // 1. Working state is a fixed 36px avatar-free fluid Paper capsule (no inline expansion, continuous icon+text shimmer).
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
      capInit.shellH === 36 && capInit.shellRadius >= 18 && capInit.avLeft === -1 && capInit.capVisible && capInit.capHasIcon &&
      capInit.capAnim === "live-capsule-shimmer" && capInit.capText === "Thinking",
      `${cfg.name}: working state must be 36px avatar-free fluid shimmering capsule: ${JSON.stringify(capInit)}`);

    const waitMorph = () => page.evaluate(async () => {
      const shell = document.querySelector(".live-area .live-shell");
      if (!shell) return;
      await Promise.allSettled(shell.getAnimations().map((a) => a.finished));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });

    // Grow thinking + append inline tool call: capsule stays locked at 36px height with concise verb+object phrase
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
    assert(capLong.workingCapsule && capLong.shellH === 36 && capLong.capText === "Running command",
      `${cfg.name}: working capsule keeps concise verb+object label at 36px: ${JSON.stringify(capLong)}`);

    // Clicking capsule body opens Agent Detail Steps tab WITHOUT expanding inline
    await page.evaluate(() => { window.__swarmSent = []; });
    await page.locator(".live-capsule-body").click();
    await flush();
    const capAfterBody = await page.evaluate(() => ({
      stillCap: Boolean(document.querySelector(".live-area.working-capsule")),
      shellH: Math.round(document.querySelector(".live-area .live-shell")?.getBoundingClientRect().height || 0),
      menus: (window.__swarmSent || []).filter((m) => m.action === "agentMenu"),
    }));
    assert(capAfterBody.stillCap && capAfterBody.shellH === 36 && capAfterBody.menus.length === 1 && capAfterBody.menus[0].tab === "steps",
      `${cfg.name}: capsule body click opens Steps tab without expanding: ${JSON.stringify(capAfterBody)}`);

    // Verify fluid width adapts (short phrase narrower than long phrase) + concrete-object capsule rules
    const phraseChecks = [
      [{ id: "p-th", ord: 4, kind: "thought", live: true, ts: nowSec - 9, text: "**Inspecting diff statistics**\n\nChecking lines." }, "Thinking"],
      [{ id: "p-rd-uuid", ord: 5, kind: "tool", ts: nowSec - 8, tool: { name: "read_file", status: "running", icon: "description", act: ["Read", "Read"], detail: "21ab7bf8-6cee-4050-8408-89ee2b88da73.wav" } }, "Reading file"],
      [{ id: "p-rd-file", ord: 5.5, kind: "tool", ts: nowSec - 7.5, tool: { name: "read_file", status: "running", icon: "description", act: ["Read", "Read"], detail: "/repo/app/Swarm/ChatHeader.swift, lines 10–40" } }, "Reading ChatHeader.swift"],
      [{ id: "p-ed", ord: 6, kind: "tool", ts: nowSec - 7, tool: { name: "edit_file", status: "running", icon: "edit", act: ["Edit", "Edit"], detail: "ChatHeader.swift" } }, "Editing ChatHeader.swift"],
      [{ id: "p-wr", ord: 6.2, kind: "tool", ts: nowSec - 6.8, tool: { name: "write_file", status: "running", icon: "note_add", act: ["Create", "Create"], detail: "frontend/src/chat/capsule.ts" } }, "Writing capsule.ts"],
      [{ id: "p-codex-patch", ord: 6.4, kind: "tool", ts: nowSec - 6.6, tool: { name: "exec", status: "running", icon: "edit", act: ["Edit", "Edit"], detail: "ChatView.swift, Icons.swift" } }, "Editing ChatView.swift +1"],
      [{ id: "p-codex-post", ord: 6.6, kind: "tool", ts: nowSec - 6.4, tool: { name: "exec", status: "running", icon: "extension", act: ["Post to @reviewer", "Post to @reviewer"], detail: '"PR ready"' } }, "Messaging @reviewer"],
      [{ id: "p-url", ord: 6.8, kind: "tool", ts: nowSec - 6.2, tool: { name: "read_url", status: "running", icon: "globe", act: ["Read", "Read"], detail: "https://docs.swift.org/swift-book/documentation/" } }, "Reading docs.swift.org"],
      [{ id: "p-sr", ord: 7, kind: "tool", ts: nowSec - 6, tool: { name: "Grep", status: "running", icon: "search", act: ["Search code", "Search code"], detail: "BadgeRing" } }, "Searching files"],
      [{ id: "p-git", ord: 7.2, kind: "tool", ts: nowSec - 5.8, tool: { name: "Bash", status: "running", icon: "terminal", act: ["Run a command", "Run a command"], detail: "cd repo && git status --short" } }, "Running git"],
      [{ id: "p-git-cmd", ord: 7.3, kind: "tool", ts: nowSec - 5.7, tool: { name: "Bash", status: "running", icon: "terminal", act: ["Check", "Check"], detail: "working tree status", command: "git status --short" } }, "Running git"],
      [{ id: "p-test", ord: 7.4, kind: "tool", ts: nowSec - 5.6, tool: { name: "Bash", status: "running", icon: "terminal", act: ["Run a command", "Run a command"], detail: "cd frontend && npx playwright test" } }, "Running tests"],
      [{ id: "p-build", ord: 7.6, kind: "tool", ts: nowSec - 5.4, tool: { name: "Bash", status: "running", icon: "terminal", act: ["Run a command", "Run a command"], detail: "cd frontend && npm run build" } }, "Building"],
      [{ id: "p-script", ord: 7.8, kind: "tool", ts: nowSec - 5.2, tool: { name: "Bash", status: "running", icon: "terminal", act: ["Run a command", "Run a command"], detail: "python3 scripts/eval.py --split dev" } }, "Running eval.py"],
      [{ id: "p-py-inline", ord: 7.9, kind: "tool", ts: nowSec - 5.1, tool: { name: "Bash", status: "running", icon: "terminal", act: ["Run a command", "Run a command"], detail: 'python3 -c "import json; print(1)"' } }, "Running command"],
      [{ id: "p-sh", ord: 8, kind: "tool", ts: nowSec - 5, tool: { name: "node_exec", status: "running", icon: "terminal", act: ["Run on build-box", "Run on build-box"], detail: "set -euo pipefail; cd /tmp && python3 - <<'PY'" } }, "Running command"],
      [{ id: "p-mix", ord: 8.2, kind: "tool", ts: nowSec - 4.8, tool: { name: "Bash", status: "running", icon: "terminal", act: ["Run a command", "Run a command"], detail: "git status && pytest tests/" } }, "Running command"],
      [{ id: "p-bd-ch", ord: 9, kind: "tool", ts: nowSec - 4, tool: { name: "post_message", status: "running", icon: "send", act: ["Post to #release", "Post to #release"], detail: "PR ready" } }, "Messaging #release"],
      [{ id: "p-bd-to", ord: 9.5, kind: "tool", ts: nowSec - 3.5, tool: { name: "post_message", status: "running", icon: "send", act: ["Post to board", "Post to board"], to: ["agentix-lead"], detail: "PR ready" } }, "Messaging Lead"],
      [{ id: "p-rb-compact", ord: 9.7, kind: "tool", ts: nowSec - 3.3, tool: { name: "read_board", status: "done", icon: "forum", act: ["Read the board", "Read the board"], detail: "@lead:已完成修复" } }, "Reading board"],
      [{ id: "p-mcp", ord: 10, kind: "tool", ts: nowSec - 3, tool: { name: "wechat_read_chat", status: "running", icon: "extension", act: ["Read chat", "Read chat"], detail: "Team chat, last 40 messages" } }, "Reading Team chat"],
      [{ id: "p-mcp-env", ord: 10.2, kind: "tool", ts: nowSec - 2.8, tool: { name: "mcp_read_file", status: "running", icon: "extension", act: ["Read file", "Read file"], detail: "/Users/alice/.env" } }, "Reading file"],
      [{ id: "p-mcp-url", ord: 10.4, kind: "tool", ts: nowSec - 2.6, tool: { name: "mcp_read_page", status: "running", icon: "extension", act: ["Read page", "Read page"], detail: "https://x.com/secret" } }, "Reading x.com"],
    ];
    let shortW = 0;
    for (const [it, want] of phraseChecks) {
      await page.evaluate((item) => {
        window.SwarmChat.receive({ type: "patch", sessionId: "sc-1", working: true, upsert: [item] });
      }, it);
      await flush();
      if (it.id === "p-th") await waitMorph();
      const mCap = await measure();
      const capHasBadge = await page.evaluate(() => Boolean(document.querySelector(".live-capsule-body svg.badge")));
      assert(mCap.workingCapsule && !capHasBadge && mCap.capText === want && mCap.capAnim === "live-capsule-shimmer" && mCap.shellH === 36,
        `${cfg.name}: capsule phrase mismatch for ${it.id}: got ${JSON.stringify(mCap.capText)} (hasBadge=${capHasBadge}), want ${JSON.stringify(want)}`);
      if (it.id === "p-th") shortW = mCap.shellW;
    }
    assert(shortW > 0 && shortW < capLong.shellW,
      `${cfg.name}: fluid capsule width must hug short phrase (${shortW}px) narrower than long phrase (${capLong.shellW}px)`);

    // 2. Idle with running backgroundTasks: hides live shell cleanly (0px height, no avatar, no capsule, no working rim animation)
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
    const bgRing = await page.evaluate(() => Boolean(document.querySelector(".badge-ring")));
    assert(!bgRest.workingCapsule && !bgRest.waitingCapsule && !bgRest.plainLeak &&
      !bgRest.capVisible && bgRest.shellH === 0 && !bgRing,
      `${cfg.name}: idle with background tasks must hide capsule cleanly at 0px height with no badge ring: ${JSON.stringify({ bgRest, bgRing })}`);

    // 3. Truly idle (no working, no backgroundTasks) stays hidden at 0px height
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
    assert(!idle.workingCapsule && !idle.waitingCapsule && !idle.capVisible && idle.shellH === 0,
      `${cfg.name}: idle stays collapsed to 0px height: ${JSON.stringify(idle)}`);
    await page.close();
  }
  assert(errors.length === 0, `status card test errors: ${errors.join("; ")}`);
  console.log("status card test: PASSED");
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
        // Live text is held back while the turn works (app.js "Streaming text is retired"): it
        // never shows, and the frames above must not move for it.
        send({ upsert: [{ id: `live-a${k}`, ord: 1.9e9, kind: "agent", live: true, text: `It printed step${k}. `.repeat(n / 20) }] });
        await wait(125);
      }
      const a = { id: `a${k}`, ord: ord++, kind: "agent", text: `It printed step${k}. `.repeat(3) };
      items.push(a);
      send({ upsert: [a], remove: [`live-a${k}`, ...dropFirst()] });
      {
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        // The saved text arrives while the turn still works: the work area stays in the flow, resting
        // under the text (the card may still be the turn's end), instead of fading out over it.
        const area = document.querySelector("[data-slot='blocks'] > [data-block-id='live']");
        const text = document.querySelector(`[data-slot='blocks'] > [data-block-id='a${k}']`);
        handoff.push({
          k,
          rests: Boolean(area && text && area.querySelector(".live-area.rest") && area.offsetTop > text.offsetTop),
          inFlow: Boolean(area && area.style.position !== "absolute" && !area.classList.contains("leaving")),
        });
      }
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
  assert(bottom.handoff.length === 4 && reading.handoff.length === 4, `one handoff per step: ${bottom.handoff.length}/${reading.handoff.length}`);
  for (const h of bottom.handoff.concat(reading.handoff)) {
    assert(h.rests && h.inFlow, `the work area must rest under the turn's text while it still works: ${JSON.stringify(h)}`);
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

