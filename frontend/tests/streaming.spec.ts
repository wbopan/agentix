import { webkit } from "@playwright/test";
import { test } from "./fixtures";
import { assert, webkitPage, sendDock } from "./helpers";

test("streaming iphone", async ({ browser, baseURL }) => {
  await runStreamingTest(browser, baseURL, { name: "iphone", platform: "ios", width: 393, height: 852 });
});
test("streaming ipad", async ({ browser, baseURL }) => {
  await runStreamingTest(browser, baseURL, { name: "ipad", platform: "ios", width: 1024, height: 1366 });
});
test("bulk stream", async ({ browser, baseURL }) => {
  await runBulkStreamTest(browser, baseURL);
});
test("table stream", async ({ browser, baseURL }) => {
  await runTableStreamTest(baseURL);
});
test("thinking", async ({ browser, baseURL }) => {
  await runThinkingTest(browser, baseURL);
});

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

// A table streaming in while the page follows the bottom must not shake. WebKit only: a new size
// container (the table's wrap) each frame put the scroll position back (build 122). Skipped when
// Playwright's WebKit is not installed.
async function runTableStreamTest(baseUrl) {
  let webkit;
  try {
    webkit = await webkit.launch();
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
    const headRows = () => [...document.querySelectorAll(".live-area .live-capsule-body:not([hidden])")];
    const rows = () => [...document.querySelectorAll(".live-area .live-card .live-row:not(.leaving)")];
    // A row's text without its icon (a Material Symbols ligature).
    const text = (r) => (r.classList.contains("live-capsule-body")
      ? (r.querySelector(".live-capsule-text")?.textContent || "").trim()
      : [...r.children].filter((c) => !c.classList.contains("live-icon")).map((c) => c.textContent).join("").trim());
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
    const thinkHasIcon = Boolean(headRows()[0] && headRows()[0].querySelector(".live-capsule-ico .sym"));
    const avatar = (() => {
      const a = document.querySelector(".live-area .live-avatar svg");
      const area = document.querySelector(".live-area").getBoundingClientRect();
      if (!a) return null;
      const b = a.getBoundingClientRect();
      const label = headRows()[0].querySelector(".live-capsule-text").getBoundingClientRect();
      return { cx: Math.round(b.left + b.width / 2 - area.left), cy: Math.round(b.top + b.height / 2 - area.top), size: Math.round(b.width),
        right: Math.round(b.right - area.left), labelLeft: Math.round(label.left - area.left), labelY: Math.round(label.top + label.height / 2 - area.top) };
    })();
    think("live951", 951, "**Reading the request**\n\nThe user wants a plan.\n\n**Drafting the steps**\n\nFirst I'll");
    await wait(300);
    const second = headLine();
    const secondCount = headRows().length;
    // A paragraph without a bold heading keeps the capsule concise ("Thinking") while the full
    // first sentence appears in the expanded Steps card once complete.
    think("live952", 951.5, "Looking at the files first, since the configs");
    await wait(300);
    const partialCard = lines()[0] || "";
    think("live952", 951.5, "Looking at the files first, since the configs differ. Then I compare them line by line, which takes a while.");
    await wait(300);
    const sentence = headLine();
    const cardSentence = lines()[0] || "";
    const shimmerAlone = headRows()[0].classList.contains("running") && document.querySelectorAll(".live-area .running").length === 1;
    tool("tool953", 952);
    await wait(350);
    const withTool = lines()[0] || "";
    const toolHasSpinner = Boolean(rows()[0] && rows()[0].querySelector(".live-icon .spinner"));
    const cardThoughtHasBulb = rows().some((r) => r.querySelector(".live-thought-line") && (r.querySelector(".live-icon .sym")?.textContent || "").trim() === "lightbulb");
    const shimmerInCard = rows().some((r) => r.classList.contains("running"));
    const headStillShimmers = Boolean(headRows()[0] && headRows()[0].classList.contains("running"));
    const toolBorder = cardVisible();
    tool("tool954", 953); tool("tool955", 954); tool("tool956", 955);
    await wait(350);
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
    // Explicit/final answer shows at once; live-only tokens are held back (streaming text retired).
    send({ upsert: [{ id: "ans959", ord: 958, kind: "agent", live: false, text: "Here is the plan." }] });
    await wait(300);
    const answer = { area: Boolean(document.querySelector(".live-area")), retained: rows().length === 5 && cardVisible(), text: [...document.querySelectorAll(".agent-body")].some((el) => el.textContent.includes("Here is")) };
    return { answer, saved, opened, openedBorder, first, singleHeight, height, thinkBorder, thinkHasIcon, avatar, second, secondCount, partialCard, sentence, cardSentence, shimmerAlone, withTool, toolHasSpinner, cardThoughtHasBulb, shimmerInCard, headStillShimmers, toolBorder, pushed, rowHeights, look };
  });
  assert(r.opened.length === 1 && /^Thinking/.test(r.opened[0]) && !r.openedBorder,
    `send phases replace each other in place on one borderless head row: ${JSON.stringify(r.opened)} card=${r.openedBorder}`);
  assert(r.first === "Reading the request" && r.thinkHasIcon && r.thinkBorder,
    `a thought heading sits in the capsule beside the avatar above the fixed card: ${JSON.stringify({ first: r.first, icon: r.thinkHasIcon, card: r.thinkBorder })}`);
  assert(r.singleHeight === r.height && r.height === 40,
    `single head height (${r.singleHeight}px) stays fixed with five floating rows (${r.height}px)`);
  assert(r.avatar && r.avatar.size === 32 && Math.abs(r.avatar.cx - 20) <= 2 && Math.abs(r.avatar.cy - 20) <= 2,
    `the standalone avatar sits 4 pt inside the capsule's left edge: ${JSON.stringify(r.avatar)}`);
  assert(r.avatar.labelLeft >= r.avatar.right + 8 && Math.abs(r.avatar.labelY - 20) <= 2,
    `thought text sits right of the avatar, aligned on its midline: ${JSON.stringify(r.avatar)}`);
  assert(r.second === "Drafting the steps" && r.secondCount === 1,
    `a thought line replaces in place on one capsule row: ${JSON.stringify({ second: r.second, secondCount: r.secondCount })}`);
  assert(!r.partialCard.includes("Looking at the files"), `a first sentence still being written waits: ${r.partialCard}`);
  assert(r.sentence === "Thinking" && r.cardSentence === "Looking at the files first, since the configs differ." && r.shimmerAlone,
    `a paragraph without a heading stays "Thinking" in the capsule and shows its first sentence in Steps, shimmering only on the capsule: ${JSON.stringify(r)}`);
  assert(r.withTool === "Runpytest tool953" && r.toolHasSpinner && r.cardThoughtHasBulb && !r.shimmerInCard && r.headStillShimmers && r.toolBorder,
    `first tool joins the card with running spinner, lightbulb on thoughts, and shimmer only on capsule: ${JSON.stringify({ withTool: r.withTool, toolHasSpinner: r.toolHasSpinner, cardThoughtHasBulb: r.cardThoughtHasBulb, shimmerInCard: r.shimmerInCard, headStillShimmers: r.headStillShimmers, toolBorder: r.toolBorder })}`);
  assert(r.rowHeights.every((h) => h === 26), `every step row matches body line-height (26px): ${JSON.stringify(r.rowHeights)}`);
  assert(r.pushed.length === 5 && r.pushed[0].includes("tool956") && r.pushed[4].includes("Looking at the files"),
    `capped at five step rows, newest on top: ${JSON.stringify(r.pushed)}`);
  assert(JSON.stringify(r.saved) === JSON.stringify(r.pushed), `saved thoughts keep one line per paragraph, in place: ${JSON.stringify(r.saved)}`);
  assert(r.look.bg !== "rgba(0, 0, 0, 0)" && parseFloat(r.look.border) > 0 && r.look.h >= 148 && r.look.h <= 156,
    `the 5-row Steps card is a hairline outline matching 5 * 26 + 20 = 150px: ${JSON.stringify(r.look)}`);
  assert(r.answer.area && r.answer.text, `answer appears above the footer: ${JSON.stringify(r.answer)}`);
  assert(r.answer.retained, `the Steps card retains five steps during the answer: ${JSON.stringify(r.answer)}`);
  assert(errors.length === 0, errors.join("\n"));
  await page.close();
  console.log("thinking test: PASSED");
}

