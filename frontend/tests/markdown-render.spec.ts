import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { assert, webkitPage } from "./helpers";

test("math", async ({ browser, baseURL }, testInfo) => {
  await runMathTest(browser, baseURL, testInfo.outputDir);
});
test("mobile table", async ({ browser, baseURL }, testInfo) => {
  await runMobileTableTest(browser, baseURL, testInfo.outputDir);
});
test("rich artifacts", async ({ browser, baseURL }, testInfo) => {
  await runRichArtifactsTest(browser, baseURL, testInfo.outputDir);
});
test("inline fs image thumb and full-res preview", async ({ browser, baseURL }) => {
  await runFsImageThumbTest(browser, baseURL);
});

// TeX math: inline $...$ and displayed $$...$$ render with the bundled KaTeX (no network), a
// displayed formula too wide for an iPhone scrolls inside its own box, a formula in a wide table's
// last column does not widen the page (KaTeX's hidden MathML copy is absolutely positioned and once
// escaped the table's scroll box, which let the whole page be dragged sideways), and while a formula
// streams in its TeX never shows as text.
const MATH_TEXT = "真正决定破损率的是两个主开关：\n\n1. **主开关 1：总更新步长积分 $\\sum \\eta_t$**（权重偏离底座的总距离）\n   - 凡是 $\\sum \\eta_t \\le 9.6\\text{e-}3$ 的实验，破损率稳定在 `4.3%–6.4%`；\n   - *Clean 为 ~22.5k 零脏尾宽池、$\\sum \\eta_t \\approx 6.25\\text{e-}3$ 退火到底。*\n\n余弦退火的学习率：\n\n$$\n\\eta_t = \\eta_{\\min} + \\frac{1}{2}(\\eta_{\\max} - \\eta_{\\min})\\left(1 + \\cos\\frac{t\\pi}{T}\\right)\n$$\n\n累计步长 $$\\sum_{t=1}^{T} \\eta_t = T\\eta_{\\min} + \\frac{T}{2}(\\eta_{\\max}-\\eta_{\\min}) + \\sum_{t=1}^{T}\\frac{\\eta_{\\max}-\\eta_{\\min}}{2}\\cos\\frac{t\\pi}{T} \\approx \\frac{T}{2}(\\eta_{\\max}+\\eta_{\\min})$$\n\n| 实验 | 起点与峰值 lr | 轮数（等效遍数） | 1ep 末 Loss | 终点 Loss | 单条看几遍 | 总步数 | **累积学习率积分 $\\sum \\eta_t$** |\n|---|---|---|---|---|---|---|---|\n| 2.1 | 1e-5 | 3 | 0.82 | 0.61 | 3 | 1200 | $9.6\\text{e-}3$ |\n\n价格 $5 和 $6 不是公式。";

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
                // What the runner makes of the step's ArtifactMetadata (runner.py): the page reads tool.artifact.
                artifact: {
                  name: "widget.html",
                  relPath: "widget.html",
                  kind: "html",
                  summary: "Widget",
                  userFacing: true,
                  requestFeedback: false,
                  url: "/v1/sessions/conv-rich/brain/widget.html",
                },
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

async function runFsImageThumbTest(browser, baseUrl) {
  const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=",
    "base64"
  );
  const page = await browser.newPage({ viewport: { width: 1024, height: 760 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.route("**/v1/fs/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: PNG_1X1 }));
  await page.addInitScript(() => {
    window.__swarmSent = [];
    window.webkit = {
      messageHandlers: {
        swarm: { postMessage(msg) { window.__swarmSent.push(msg); } },
      },
    };
  });
  await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "conv-fs-thumb",
      platform: "mac",
      items: [
        {
          id: "i1",
          kind: "agent",
          ts: 1730000000,
          text: [
            "![chart](file://cloud/home/ada/plots/chart.png)",
            "![diagram](file://cloud/home/ada/plots/diagram.svg)",
          ].join("\n\n"),
        },
      ],
    });
  });

  await page.waitForFunction(() => document.querySelectorAll("img[data-md-img]").length === 2, null, { timeout: 5000 });
  const imgs = await page.evaluate(() =>
    Array.from(document.querySelectorAll("img[data-md-img]")).map((im) => ({
      src: im.getAttribute("src") || "",
      fullSrc: im.dataset.fullSrc || "",
    }))
  );
  assert(
    imgs[0].src === "swarm://api/v1/fs/home/ada/plots/chart.png?machine=cloud&thumb=1",
    `expected raster /v1/fs image src to request thumb=1, got ${JSON.stringify(imgs[0])}`
  );
  assert(
    imgs[0].fullSrc === "swarm://api/v1/fs/home/ada/plots/chart.png?machine=cloud",
    `expected data-full-src without thumb=1, got ${JSON.stringify(imgs[0])}`
  );
  assert(
    imgs[1].src === "swarm://api/v1/fs/home/ada/plots/diagram.svg?machine=cloud" && !imgs[1].fullSrc,
    `expected svg to skip thumb=1, got ${JSON.stringify(imgs[1])}`
  );

  await page.evaluate(() => {
    window.__swarmSent = [];
    document.querySelector("img[data-md-img]").click();
  });
  const preview = await page.evaluate(() => window.__swarmSent.find((m) => m.action === "previewImage"));
  assert(
    preview &&
    preview.urls?.[0] === "swarm://api/v1/fs/home/ada/plots/chart.png?machine=cloud" &&
    preview.urls?.[1] === "swarm://api/v1/fs/home/ada/plots/diagram.svg?machine=cloud" &&
    preview.index === 0,
    `clicking inline markdown image must preview full-res URL without thumb=1: ${JSON.stringify(preview)}`
  );
  await page.close();
  assert(errors.length === 0, `fs image thumb test errors:\n${errors.join("\n")}`);
}

