import fs from "node:fs";
import path from "node:path";
import { expect } from "@playwright/test";
import { test } from "./fixtures";
import { assert, webkitPage, solidPng } from "./helpers";

test("explicit messaging @gate", async ({ browser, baseURL }, testInfo) => {
  await runExplicitMessagingTest(browser, baseURL, testInfo.outputDir);
});
test("chat events @gate", async ({ browser, baseURL }, testInfo) => {
  await runChatEventsTest(browser, baseURL, testInfo.outputDir);
});
test("unified motion @gate", async ({ browser, baseURL }) => {
  await runUnifiedMotionTest(browser, baseURL);
});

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
  assert(macMetrics.attSub === "block" && macMetrics.attImgSrc.includes("/v1/fs/abs/artifacts/compare-mac.png?thumb=1") && macMetrics.hasHoverBar,
    `inline image / two-line doc card / hover bar mismatch: ${JSON.stringify(macMetrics)}`);

  // A native scroll back to the earlier attachments releases the bottom
  // anchor before the browser tries to click a tile above the viewport.
  await expect(page.locator("#root:not(.arriving)")).toBeVisible();
  await page.mouse.move(8, 400);
  await page.mouse.wheel(0, -2000);
  await expect(page.locator(".att-media-tile[data-att-media-idx]")).toBeInViewport({ ratio: 1 });
  // Click inline image attached_output -> posts previewImage with full-resolution URL (no thumb=1)
  await page.click(".att-media-tile[data-att-media-idx]");
  const imgAct = await page.evaluate(() => window.__posted.find((m) => m.action === "previewImage"));
  assert(imgAct && imgAct.urls?.[0]?.includes("/v1/fs/abs/artifacts/compare-mac.png") && !imgAct.urls?.[0]?.includes("thumb=1") && imgAct.index === 0,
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
  await page.mouse.wheel(0, 2000);
  await expect(page.locator('.icard-btn[data-icard-action="merge_ship"]')).toBeInViewport({ ratio: 1 });
  await page.click('.icard-btn[data-icard-action="merge_ship"]');
  await flush();
  const afterPress = await page.evaluate(() => ({
    sent: window.__posted.filter((m) => m.action === "send").map((m) => m.text),
    haptics: window.__posted.filter((m) => m.action === "haptic").map((m) => m.style),
    receipt: document.querySelector('.icard[data-card-msg="msg_2"] .icard-receipt')?.textContent.trim() || "",
    btnsLeft: document.querySelectorAll('.icard[data-card-msg="msg_2"] .icard-btn').length,
    badge: document.querySelector('.icard[data-card-msg="msg_2"] .icard-badge')?.textContent.trim() || "",
  }));
  assert(afterPress.sent.includes('Pressed the button "确认合并并发版" (action_id: merge_ship) on card msg_2.') && !afterPress.haptics.includes("send"),
    `card press wire format or unexpected send haptic: ${JSON.stringify(afterPress)}`);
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
  // Measure adjacent bubbles on the same day. A midnight crossing adds
  // a date heading between them, which we check separately below.
  const showArcs = (hour: number) => page.evaluate(({ look, members, hour }) => {
    const nowSec = new Date(2025, 0, 15, hour, 3).getTime() / 1000;
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-arcs-" + hour, state: "idle", working: false, hasOlder: false, look, members,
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
  }, { look, members, hour });
  await showArcs(12);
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
  const dateHeading = page.locator('[data-block-id="exp-m2:b0"] .time-sep');
  await expect(dateHeading).toHaveCount(0);
  await showArcs(0);
  await flush();
  await expect(dateHeading).toBeVisible();
  await expect(page.locator(".turn-source")).toHaveCount(2);

  // Standalone Markdown table / code-block bubbles in multi-bubble explicit messages must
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
      divider: Boolean(document.querySelector('[data-block-id="sb-1:b5"], .agent-body hr')),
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
  assert(iosStandalone.pageOverflow <= 0 && iosStandalone.colW >= 340 && iosStandalone.bubbles.length === 5,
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
  assert(!iosStandalone.divider, "iPhone should omit the standalone rule and its slot");

  await page.setViewportSize({ width: 900, height: 844 });
  await page.evaluate(() => { document.documentElement.dataset.platform = "mac"; });
  await flush();
  const macStandalone = await page.evaluate(measureStandalone);
  const macExpectedColW = Math.round(Math.min(960, 900 - 2 * Math.min(80, Math.max(32, 900 * 0.08))));
  const macExpectedAiW = Math.round(Math.min(640, macStandalone.colW - 64));
  assert(macStandalone.pageOverflow <= 0 && Math.abs(macStandalone.colW - macExpectedColW) <= 2 && macStandalone.bubbles.length === 5,
    `Mac standalone block layout setup failed: ${JSON.stringify(macStandalone)} (expectedColW=${macExpectedColW})`);
  assert(macStandalone.bubbles[0].bodyW < macExpectedAiW - 100,
    `Mac short prose bubble should still hug its text: ${JSON.stringify(macStandalone.bubbles[0])}`);
  assert(Math.abs(macStandalone.bubbles[1].bodyW - macExpectedAiW) <= 2 && Math.abs(macStandalone.bubbles[1].tblW - macExpectedAiW) <= 2,
    `Mac standalone table bubble width mismatch: ${JSON.stringify(macStandalone.bubbles[1])} (expectedAiW=${macExpectedAiW})`);
  assert(Math.abs(macStandalone.bubbles[2].bodyW - macExpectedAiW) <= 2 && Math.abs(macStandalone.bubbles[2].tblW - macExpectedAiW) <= 2,
    `Mac wide standalone table bubble width mismatch: ${JSON.stringify(macStandalone.bubbles[2])} (expectedAiW=${macExpectedAiW})`);
  assert(Math.abs(macStandalone.bubbles[3].bodyW - macExpectedAiW) <= 2 && Math.abs(macStandalone.bubbles[3].codeW - macExpectedAiW) <= 2,
    `Mac standalone short code bubble width mismatch: ${JSON.stringify(macStandalone.bubbles[3])} (expectedAiW=${macExpectedAiW})`);
  assert(Math.abs(macStandalone.bubbles[4].bodyW - macExpectedAiW) <= 2 && Math.abs(macStandalone.bubbles[4].codeW - macExpectedAiW) <= 2,
    `Mac standalone long code bubble width mismatch: ${JSON.stringify(macStandalone.bubbles[4])} (expectedAiW=${macExpectedAiW})`);
  assert(!macStandalone.divider, "Mac should omit the standalone rule and its slot");

  // Wide desktop staggered chat layout (Option A: 960px stage, 640px AI bubble, 540px user bubble,
  // 320px stagger corridor, centered time-sep across full 960px stage, hover bar anchored to bubble).
  await page.setViewportSize({ width: 1200, height: 844 });
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-wide-stagger", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "ws-u1", ord: 1, kind: "user", ts: nowSec - 3600, text: "A very long user prompt that should wrap comfortably inside the 540px right-aligned user bubble lane without stretching all the way across the 960px desktop conversation stage." },
        { id: "ws-a1", ord: 2, kind: "agent", ts: nowSec - 10, text: "A detailed assistant reply that wraps across multiple lines inside the 640px left-aligned AI bubble lane, leaving a clean 320px stagger corridor against the right edge of the 960px stage." },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const wideStagger = await page.evaluate(() => {
    const blocks = document.querySelector(".transcript-blocks")!.getBoundingClientRect();
    const userBubble = document.querySelector(".block-user .user-bubble")!.getBoundingClientRect();
    const agentBubble = document.querySelector('[data-block-type="agent"] .agent-bubble')!.getBoundingClientRect();
    const agentBody = document.querySelector('[data-block-type="agent"] .agent-body')!.getBoundingClientRect();
    const hoverBar = document.querySelector('[data-block-type="agent"] .msg-hover-bar')!.getBoundingClientRect();
    const sep = document.querySelector('[data-block-type="agent"] .time-sep')?.getBoundingClientRect() || null;
    return {
      stageW: Math.round(blocks.width),
      stageLeft: Math.round(blocks.left),
      stageRight: Math.round(blocks.right),
      userW: Math.round(userBubble.width),
      userRight: Math.round(userBubble.right),
      aiW: Math.round(agentBody.width),
      aiLeft: Math.round(agentBody.left),
      aiRight: Math.round(agentBody.right),
      stagger: Math.round(blocks.right - agentBody.right),
      hoverLeftDiff: Math.round(Math.abs(hoverBar.left - (agentBubble.right + 10))),
      sepCenterDiff: sep ? Math.round(Math.abs((sep.left + sep.right) / 2 - (blocks.left + blocks.right) / 2)) : -1,
    };
  });
  assert(
    Math.abs(wideStagger.stageW - 960) <= 2 &&
    Math.abs(wideStagger.aiW - 640) <= 2 &&
    Math.abs(wideStagger.userW - 540) <= 2 &&
    Math.abs(wideStagger.stagger - 320) <= 2 &&
    Math.abs(wideStagger.aiLeft - wideStagger.stageLeft) <= 2 &&
    Math.abs(wideStagger.userRight - wideStagger.stageRight) <= 2 &&
    wideStagger.hoverLeftDiff <= 2 &&
    wideStagger.sepCenterDiff >= 0 && wideStagger.sepCenterDiff <= 2,
    `Wide desktop 960/640/540 staggered layout mismatch: ${JSON.stringify(wideStagger)}`,
  );

  // Continuous Mac sweep (500..1120px, including 558/559/560/561 boundary): smooth 8% side
  // breathing room (clamp 32..80px), strictly monotonic AI bubble growth with zero cliff at 560px
  // or 820px, and native 0.5pt-snapped dock right-edge alignment within <= 0.35pt of CSS stage.
  const snapHalf = (v: number) => Math.round(v * 2) / 2;
  let prevAiW = 0;
  for (const w of [500, 558, 559, 560, 561, 600, 636, 680, 760, 820, 920, 1024, 1120]) {
    const pad = Math.min(80, Math.max(32, w * 0.08));
    const rawStage = Math.min(960, Math.max(0, w - 2 * pad));
    const rawLead = (w - rawStage) / 2;
    const colX = snapHalf(rawLead);
    const colW = Math.max(0, snapHalf(w - rawLead) - colX);
    await page.setViewportSize({ width: w, height: 844 });
    await page.evaluate(({ colX, colW }) => {
      window.SwarmChat.receive({ type: "dock", height: 96, keyboard: 0, panel: [colX, colW, 84] });
    }, { colX, colW });
    await flush();
    const medStagger = await page.evaluate((vw) => {
      const blocks = document.querySelector(".transcript-blocks")!.getBoundingClientRect();
      const agentBody = document.querySelector('[data-block-type="agent"] .agent-body')!.getBoundingClientRect();
      const dock = document.querySelector(".composer-dock")!.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        sideL: blocks.left,
        sideR: vw - blocks.right,
        stageW: blocks.width,
        aiW: agentBody.width,
        stagger: blocks.right - agentBody.right,
        dockLeftDiff: Math.abs(dock.left - blocks.left),
        dockRightDiff: Math.abs(dock.right - blocks.right),
      };
    }, w);
    const expectedAi = Math.min(640, Math.max(Math.min(rawStage, 470), rawStage - 64));
    assert(
      medStagger.overflow <= 0 &&
      Math.abs(medStagger.sideL - rawLead) <= 0.5 &&
      Math.abs(medStagger.sideR - rawLead) <= 0.5 &&
      Math.abs(medStagger.stageW - rawStage) <= 0.5 &&
      Math.abs(medStagger.aiW - expectedAi) <= 0.6 &&
      medStagger.aiW >= prevAiW - 0.1 &&
      medStagger.dockLeftDiff <= 0.35 &&
      medStagger.dockRightDiff <= 0.35 &&
      (w < 636 || medStagger.stagger >= 63.5),
      `Mac continuous padding/stagger/dock mismatch at ${w}px: ${JSON.stringify(medStagger)} (expectedSide=${rawLead}, expectedStage=${rawStage}, expectedAi=${expectedAi}, prevAiW=${prevAiW})`,
    );
    prevAiW = medStagger.aiW;
  }

  // Short reply hover bar hit-testing (PR #90 review fix): short bubbles ("I" with time-sep,
  // "OK" without) stay text-hugging while clamping .msg-hover-bar to the bubble's left edge so
  // Copy never clips off-screen and real pointer clicks succeed across Mac widths.
  await page.evaluate(({ look, members, nowSec }) => {
    window.__posted = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-short-hover", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "sh-u0", ord: 1, kind: "user", ts: nowSec - 7200, text: "earlier" },
        { id: "sh-a1", ord: 2, kind: "agent", ts: nowSec - 60, text: "I" },
        { id: "sh-u1", ord: 3, kind: "user", ts: nowSec - 30, text: "ping" },
        { id: "sh-a2", ord: 4, kind: "agent", ts: nowSec - 10, text: "OK" },
      ],
    });
  }, { look, members, nowSec });
  for (const w of [920, 680]) {
    await page.setViewportSize({ width: w, height: 844 });
    await flush();
    for (const [blockId, expectedText] of [["sh-a1", "I"], ["sh-a2", "OK"]] as const) {
      const bubble = page.locator(`[data-block-id="${blockId}"] .agent-bubble`);
      const copyBtn = page.locator(`[data-block-id="${blockId}"] .msg-hover-btn[data-hover-action="copy"]`);
      await bubble.hover();
      const geom = await page.evaluate((id) => {
        const b = document.querySelector(`[data-block-id="${id}"] .agent-bubble`)!.getBoundingClientRect();
        const bar = document.querySelector(`[data-block-id="${id}"] .msg-hover-bar`)!.getBoundingClientRect();
        const cp = document.querySelector(`[data-block-id="${id}"] .msg-hover-btn[data-hover-action="copy"]`)!.getBoundingClientRect();
        return {
          bubbleW: Math.round(b.width),
          bubbleLeft: Math.round(b.left),
          barLeft: Math.round(bar.left),
          copyLeft: Math.round(cp.left),
          copyRight: Math.round(cp.right),
        };
      }, blockId);
      assert(
        geom.bubbleW < 90 && geom.barLeft >= geom.bubbleLeft - 1 && geom.copyLeft >= 0 && geom.copyRight <= w,
        `Short reply hover bar clipped at ${w}px (${blockId}): ${JSON.stringify(geom)}`,
      );
      await page.evaluate(() => { window.__posted = []; });
      await copyBtn.click();
      const copied = await page.evaluate(() => window.__posted.find((m) => m.action === "copyText"));
      assert(copied && copied.text === expectedText,
        `Short reply Copy click failed at ${w}px (${blockId}): ${JSON.stringify(copied)}`);
    }
  }

  // Claude Duet hover actions & built-in timestamp pill (Option A):
  // per-block right-side action bar in multi-block bubbles, inset vs outside anti-overlap
  // timestamp pill, symmetric left-side user bubble hover bar, narrow-pane tuck fallback,
  // and iOS touch suppression.
  await page.setViewportSize({ width: 1120, height: 860 });
  await page.evaluate(({ look, members, nowSec }) => {
    window.__posted = [];
    document.documentElement.dataset.platform = "mac";
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-hover", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "dh-u1", ord: 1, kind: "user", ts: nowSec - 120, text: "Check both rollout options and report back." },
        {
          id: "dh-a1", ord: 2, kind: "agent", ts: nowSec - 60,
          text: [
            "1. **Ship hotfix**: patch one line and restart in four minutes. Tested in isolation.",
            "2. **Roll back**: revert the four files and keep the older build running.",
            "",
            "The restart step is waiting on your confirmation. Reply to pick one.",
          ].join("\n"),
        },
        { id: "dh-a2", ord: 3, kind: "agent", ts: nowSec - 30, text: "OK" },
        {
          id: "dh-a3", ord: 4, kind: "agent", ts: nowSec - 20,
          text: "Closing with a fenced snippet:\n\n```ts\nexport const ready = true;\n```",
        },
      ],
    });
  }, { look, members, nowSec });
  await flush();

  // Hover list item 1 -> right-side bar aligns with li#1, highlights li#1, Reply quotes ONLY li#1
  const li1 = page.locator('[data-block-id="dh-a1"] .agent-body li').nth(0);
  const p3 = page.locator('[data-block-id="dh-a1"] .agent-body p').last();
  await li1.hover();
  const hoverLi1 = await page.evaluate(() => {
    const bubble = document.querySelector('[data-block-id="dh-a1"] .agent-bubble')!;
    const li = bubble.querySelectorAll("li")[0];
    const bar = bubble.querySelector<HTMLElement>(".msg-hover-bar")!;
    const pill = bar.querySelector<HTMLElement>(":scope > .msg-hover-pill")!;
    const userBar = document.querySelector<HTMLElement>('[data-block-id="dh-u1"] .msg-hover-bar')!;
    const userPill = userBar.querySelector<HTMLElement>(":scope > .msg-hover-pill")!;
    const ts = bubble.querySelector<HTMLElement>(".msg-hover-ts")!;
    const br = bubble.getBoundingClientRect();
    const lr = li.getBoundingClientRect();
    const barR = bar.getBoundingClientRect();
    const pillR = pill.getBoundingClientRect();
    return {
      liActive: li.classList.contains("hover-unit-active"),
      barLeftDiff: Math.round(barR.left - (br.right + 10)),
      barCenterDiff: Math.round(Math.abs((barR.top + barR.bottom) / 2 - (lr.top + lr.bottom) / 2)),
      tucked: bar.classList.contains("is-tucked"),
      barHasGlass: bar.classList.contains("glass") || userBar.classList.contains("glass"),
      pillHasGlass: pill.classList.contains("glass") && userPill.classList.contains("glass"),
      pillBeforeContent: getComputedStyle(pill, "::before").content,
      pillAfterContent: getComputedStyle(pill, "::after").content,
      pillW: Math.round(pillR.width),
      pillH: Math.round(pillR.height),
      pillMatchesBar: Math.abs(pillR.width - barR.width) <= 1 && Math.abs(pillR.height - barR.height) <= 1,
      tsText: ts.dataset.tsLabel || "",
      tsDomText: ts.textContent || "",
      tsOutside: ts.dataset.tsOutside || "",
    };
  });
  assert(
    hoverLi1.liActive && !hoverLi1.tucked && Math.abs(hoverLi1.barLeftDiff) <= 2 &&
    hoverLi1.barCenterDiff <= 6 && /^Today \d{2}:\d{2}$/.test(hoverLi1.tsText) &&
    hoverLi1.tsDomText === "" && hoverLi1.tsOutside === "" &&
    !hoverLi1.barHasGlass && hoverLi1.pillHasGlass &&
    hoverLi1.pillBeforeContent === "none" && hoverLi1.pillAfterContent === "none" &&
    hoverLi1.pillMatchesBar && hoverLi1.pillH >= 32 && hoverLi1.pillH <= 36 && hoverLi1.pillW <= 100,
    `Duet hover li#1 geometry/glass/timestamp mismatch: ${JSON.stringify(hoverLi1)}`,
  );
  await page.evaluate(() => { window.__posted = []; });
  await page.locator('[data-block-id="dh-a1"] .msg-hover-btn[data-hover-action="reply"]').click();
  const li1Quote = await page.evaluate(() => window.__posted.find((m) => m.action === "composerQuote"));
  assert(
    li1Quote && li1Quote.text.includes("Ship hotfix") && !li1Quote.text.includes("Roll back") && !li1Quote.text.includes("waiting on your confirmation"),
    `Per-block hover Reply should quote ONLY li#1, got ${JSON.stringify(li1Quote)}`,
  );

  // Hover paragraph 3 -> bar moves down beside p3, li#1 unhighlights, Copy copies ONLY p3
  await p3.hover();
  const hoverP3 = await page.evaluate(() => {
    const bubble = document.querySelector('[data-block-id="dh-a1"] .agent-bubble')!;
    const li = bubble.querySelectorAll("li")[0];
    const p = bubble.querySelector<HTMLElement>(".agent-body > p:last-of-type")!;
    const barR = bubble.querySelector<HTMLElement>(".msg-hover-bar")!.getBoundingClientRect();
    const pr = p.getBoundingClientRect();
    return {
      liActive: li.classList.contains("hover-unit-active"),
      pActive: p.classList.contains("hover-unit-active"),
      barTop: Math.round(barR.top),
      pCenterDiff: Math.round(Math.abs((barR.top + barR.bottom) / 2 - (pr.top + pr.bottom) / 2)),
    };
  });
  assert(!hoverP3.liActive && hoverP3.pActive && hoverP3.pCenterDiff <= 6,
    `Duet hover p3 transition mismatch: ${JSON.stringify(hoverP3)}`);
  await page.evaluate(() => { window.__posted = []; });
  await page.locator('[data-block-id="dh-a1"] .msg-hover-btn[data-hover-action="copy"]').click();
  const p3Copy = await page.evaluate(() => window.__posted.find((m) => m.action === "copyText"));
  assert(
    p3Copy && p3Copy.text.includes("waiting on your confirmation") && !p3Copy.text.includes("Ship hotfix"),
    `Per-block hover Copy should copy ONLY p3, got ${JSON.stringify(p3Copy)}`,
  );

  // Pixel-by-pixel horizontal pointer travel across equal-height list items -> right padding -> 10px gap -> Copy click:
  // hovering the middle item must never jump to an adjacent item while crossing .agent-body padding or the 10px gap.
  await page.evaluate(({ look, members, nowSec }) => {
    window.__posted = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-sweep", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "sw-a1", ord: 1, kind: "agent", ts: nowSec - 60, text: "1. First\n2. Second\n3. Third\n\nTail paragraph." },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const sweepGeom = await page.evaluate(() => {
    const bub = document.querySelector<HTMLElement>('[data-block-id="sw-a1"] .agent-bubble')!.getBoundingClientRect();
    const li2 = document.querySelectorAll<HTMLElement>('[data-block-id="sw-a1"] li')[1].getBoundingClientRect();
    return { startX: Math.round(li2.left + 12), endX: Math.round(bub.right + 48), y: Math.round((li2.top + li2.bottom) / 2) };
  });
  let lockedTop = "";
  for (let x = sweepGeom.startX; x <= sweepGeom.endX; x += 2) {
    await page.mouse.move(x, sweepGeom.y);
    const snap = await page.evaluate(() => {
      const active = document.querySelector<HTMLElement>('[data-block-id="sw-a1"] .hover-unit-active')?.textContent?.trim() || "";
      const bar = document.querySelector<HTMLElement>('[data-block-id="sw-a1"] .msg-hover-bar')!;
      return { active, top: bar.style.getPropertyValue("--hover-bar-top"), vis: getComputedStyle(bar).visibility };
    });
    if (!lockedTop) lockedTop = snap.top;
    assert(snap.active === "Second" && snap.top === lockedTop && snap.vis === "visible",
      `Horizontal sweep jumped at x=${x}, y=${sweepGeom.y}: ${JSON.stringify(snap)} (expected lockedTop=${lockedTop})`);
  }
  const copyCenter = await page.locator('[data-block-id="sw-a1"] .msg-hover-btn[data-hover-action="copy"]').boundingBox();
  assert(copyCenter && copyCenter.width > 0, "Copy button must be clickable after horizontal sweep");
  await page.evaluate(() => { window.__posted = []; });
  await page.mouse.click(copyCenter!.x + copyCenter!.width / 2, copyCenter!.y + copyCenter!.height / 2);
  const sweptCopy = await page.evaluate(() => window.__posted.find((m) => m.action === "copyText"));
  assert(sweptCopy && sweptCopy.text === "Second",
    `Copy after horizontal sweep must copy Second, got ${JSON.stringify(sweptCopy)}`);

  // Restore exp-duet-hover session for remaining timestamp, user-bubble, and narrow-pane checks.
  await page.evaluate(({ look, members, nowSec }) => {
    window.__posted = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-hover-2", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "dh-u1", ord: 1, kind: "user", ts: nowSec - 120, text: "Check both rollout options and report back." },
        {
          id: "dh-a1", ord: 2, kind: "agent", ts: nowSec - 60,
          text: [
            "1. **Ship hotfix**: patch one line and restart in four minutes. Tested in isolation.",
            "2. **Roll back**: revert the four files and keep the older build running.",
            "",
            "The restart step is waiting on your confirmation. Reply to pick one.",
          ].join("\n"),
        },
        { id: "dh-a2", ord: 3, kind: "agent", ts: nowSec - 30, text: "OK" },
        {
          id: "dh-a3", ord: 4, kind: "agent", ts: nowSec - 20,
          text: "Closing with a fenced snippet:\n\n```ts\nexport const ready = true;\n```",
        },
      ],
    });
  }, { look, members, nowSec });
  await flush();

  // Short bubble & clustered follow-up: timestamp moves to the right corridor (never overlaps next bubble)
  await page.locator('[data-block-id="dh-a2"] .agent-bubble').hover();
  const shortTs = await page.evaluate(() => {
    const bub = document.querySelector<HTMLElement>('[data-block-id="dh-a2"] .agent-bubble')!;
    const ts = bub.querySelector<HTMLElement>(".msg-hover-ts")!;
    const next = document.querySelector<HTMLElement>('[data-block-id="dh-a3"] .agent-bubble')!;
    const tr = ts.getBoundingClientRect();
    const nr = next.getBoundingClientRect();
    const overlapY = Math.min(tr.bottom, nr.bottom) - Math.max(tr.top, nr.top);
    const overlapX = Math.min(tr.right, nr.right) - Math.max(tr.left, nr.left);
    return {
      pos: ts.dataset.tsPos || "",
      outside: ts.dataset.tsOutside || "",
      overlapsNext: overlapY > 0 && overlapX > 0,
    };
  });
  assert((shortTs.pos === "after-bar" || shortTs.pos === "right") && !shortTs.overlapsNext,
    `Short bubble timestamp must sit in right corridor without overlapping next bubble: ${JSON.stringify(shortTs)}`);

  await page.locator('[data-block-id="dh-a3"] .md-code').hover();
  const codeHover = await page.evaluate(() => {
    const ts = document.querySelector<HTMLElement>('[data-block-id="dh-a3"] .msg-hover-ts')!;
    return { pos: ts.dataset.tsPos || "", outside: ts.dataset.tsOutside || "" };
  });
  assert(Boolean(codeHover.pos || codeHover.outside === "1"),
    `Bubble ending with code band must move timestamp out of code area: ${JSON.stringify(codeHover)}`);

  // Clustered explicit user_message bubbles ("OK" + "Second text underneath" 4px apart):
  // hovering the first short bubble must never paint its timestamp over the second bubble.
  await page.evaluate(({ look, members, nowSec }) => {
    window.__posted = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-cluster-ts", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        {
          id: "cl-um", ord: 1, kind: "tool", ts: nowSec - 30,
          tool: { name: "user_message", status: "done", msg: { ids: ["m1", "m2"], head_id: "m1", bubbles: ["OK", "Second text underneath"], last_message: true } },
        },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  await page.locator('[data-block-id="cl-um:b0"] .agent-bubble').hover();
  const clusterTs = await page.evaluate(() => {
    const ts = document.querySelector<HTMLElement>('[data-block-id="cl-um:b0"] .msg-hover-ts')!.getBoundingClientRect();
    const b2 = document.querySelector<HTMLElement>('[data-block-id="cl-um:b1"] .agent-body')!.getBoundingClientRect();
    const ox = Math.min(ts.right, b2.right) - Math.max(ts.left, b2.left);
    const oy = Math.min(ts.bottom, b2.bottom) - Math.max(ts.top, b2.top);
    return { ox: Math.round(ox), oy: Math.round(oy) };
  });
  assert(!(clusterTs.ox > 0 && clusterTs.oy > 0),
    `Clustered bubble timestamp must not overlap next bubble: ${JSON.stringify(clusterTs)}`);

  // Clicking Copy then moving cursor away must not leave focus-stuck hover bar/timestamp visible.
  await page.locator('[data-block-id="cl-um:b0"] .msg-hover-btn[data-hover-action="copy"]').click();
  await page.mouse.move(10, 10);
  await page.waitForTimeout(320);
  const afterLeave = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-block-id="cl-um:b0"] .msg-hover-bar')!;
    const ts = document.querySelector<HTMLElement>('[data-block-id="cl-um:b0"] .msg-hover-ts')!;
    return { barVis: getComputedStyle(bar).visibility, tsVis: getComputedStyle(ts).visibility };
  });
  assert(afterLeave.barVis === "hidden" && afterLeave.tsVis === "hidden",
    `Hover bar and timestamp must hide after clicking Copy and leaving: ${JSON.stringify(afterLeave)}`);

  // Restore multi-block + user session for user-bubble, narrow-pane straight-line sweep, and readOnly checks.
  await page.evaluate(({ look, members, nowSec }) => {
    window.__posted = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-hover-3", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "dh-u1", ord: 1, kind: "user", ts: nowSec - 120, text: "Check both rollout options and report back." },
        {
          id: "dh-a1", ord: 2, kind: "agent", ts: nowSec - 60,
          text: [
            "1. **Ship hotfix**: patch one line and restart in four minutes. Tested in isolation.",
            "2. **Roll back**: revert the four files and keep the older build running.",
            "",
            "The restart step is waiting on your confirmation. Reply to pick one.",
          ].join("\n"),
        },
      ],
    });
  }, { look, members, nowSec });
  await flush();

  // User blue bubble hover: left-side Reply/Copy bar + outside timestamp
  await page.locator('[data-block-id="dh-u1"] .user-bubble').hover();
  const userHover = await page.evaluate(() => {
    const ub = document.querySelector<HTMLElement>('[data-block-id="dh-u1"] .user-bubble')!;
    const bar = ub.querySelector<HTMLElement>(".user-hover-bar")!;
    const ts = ub.querySelector<HTMLElement>(".msg-hover-ts")!;
    const ubr = ub.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    return {
      barRightDiff: Math.round(br.right - (ubr.left - 10)),
      btnCount: bar.querySelectorAll(".msg-hover-btn").length,
      tsOutside: ts.dataset.tsOutside || "",
    };
  });
  assert(Math.abs(userHover.barRightDiff) <= 2 && userHover.btnCount === 2 && userHover.tsOutside === "1",
    `User bubble left-side hover bar mismatch: ${JSON.stringify(userHover)}`);
  await page.evaluate(() => { window.__posted = []; });
  await page.locator('[data-block-id="dh-u1"] .user-hover-bar [data-hover-action="reply"]').click();
  const userQuote = await page.evaluate(() => window.__posted.find((m) => m.action === "composerQuote"));
  assert(userQuote && userQuote.text === "Check both rollout options and report back.",
    `User hover Reply failed: ${JSON.stringify(userQuote)}`);

  // Narrow Mac pane (440px): compact vertical right-gutter rail sits completely outside .agent-body
  // (never blocking end-of-line links or selection), and straight 22-step sweeps to Copy/Reply stay locked.
  await page.setViewportSize({ width: 440, height: 680 });
  await flush();
  for (const [sel, expectedSubstr] of [
    ['[data-block-id="dh-a1"] .agent-body li >> nth=1', "Roll back"],
    ['[data-block-id="dh-a1"] .agent-body p >> nth=-1', "waiting on your confirmation"],
  ] as const) {
    const targetLoc = page.locator(sel);
    const tBox = (await targetLoc.boundingBox())!;
    await page.mouse.move(tBox.x + tBox.width * 0.35, tBox.y + tBox.height / 2);
    const barInfo = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>('[data-block-id="dh-a1"] .agent-body')!.getBoundingClientRect();
      const bar = document.querySelector<HTMLElement>('[data-block-id="dh-a1"] .msg-hover-bar')!;
      const cp = bar.querySelector<HTMLElement>('[data-hover-action="copy"]')!.getBoundingClientRect();
      const rp = bar.querySelector<HTMLElement>('[data-hover-action="reply"]')!.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      return {
        rail: bar.classList.contains("is-rail"),
        bodyRight: Math.round(body.right),
        left: Math.round(br.left),
        right: Math.round(br.right),
        top: Math.round(br.top),
        cx: cp.left + cp.width / 2,
        cy: cp.top + cp.height / 2,
        rx: rp.left + rp.width / 2,
        ry: rp.top + rp.height / 2,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert(barInfo.rail && barInfo.left >= barInfo.bodyRight && barInfo.right <= 440 && barInfo.top >= 0 && barInfo.overflow <= 0,
      `Narrow Mac pane right-gutter rail failed for ${sel}: ${JSON.stringify(barInfo)}`);
    // Walk straight from unit body to Copy center in 22 steps, then click.
    await page.mouse.move(barInfo.cx, barInfo.cy, { steps: 22 });
    await page.evaluate(() => { window.__posted = []; });
    await page.mouse.click(barInfo.cx, barInfo.cy);
    const narrowCopied = await page.evaluate(() => window.__posted.find((m) => m.action === "copyText"));
    assert(narrowCopied && narrowCopied.text.includes(expectedSubstr),
      `Narrow Mac pane straight-line Copy for ${sel} got wrong text: ${JSON.stringify(narrowCopied)}`);
    // Diagonal 22-step sweep from unit body to top Reply button also stays locked via aim-triangle.
    await page.mouse.move(tBox.x + tBox.width * 0.35, tBox.y + tBox.height / 2);
    await page.mouse.move(barInfo.rx, barInfo.ry, { steps: 22 });
    await page.evaluate(() => { window.__posted = []; });
    await page.mouse.click(barInfo.rx, barInfo.ry);
    const narrowQuoted = await page.evaluate(() => window.__posted.find((m) => m.action === "composerQuote"));
    assert(narrowQuoted && narrowQuoted.text.includes(expectedSubstr),
      `Narrow Mac pane diagonal Reply for ${sel} got wrong text: ${JSON.stringify(narrowQuoted)}`);
  }

  // Narrow Mac pane (440x680): end-of-line links stay 100% unobstructed, and 3 consecutive
  // long-line clustered bubbles keep timestamps & rails clear of text, each other, and viewport edges.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-narrow-edges", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        {
          id: "ne-link", ord: 1, kind: "agent", ts: nowSec - 90,
          text: "First paragraph above.\n\nSecond paragraph has a different [answer](#details).\n\nThird paragraph below.",
        },
        { id: "ne-u2", ord: 2, kind: "user", ts: nowSec - 75, text: "Cluster next" },
        {
          id: "ne-cluster", ord: 3, kind: "tool", ts: nowSec - 60,
          tool: {
            name: "user_message", status: "done",
            msg: {
              ids: ["nc_1", "nc_2", "nc_3"], head_id: "nc_1", last_message: true,
              bubbles: [
                "This is a sentence with a long final line.",
                "This is a sentence with a long final line.",
                "This is a sentence with a long final line.",
              ],
            },
          },
        },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  await page.evaluate(() => { window.scrollTo(0, 0); });
  await flush();
  const linkCheck = await page.evaluate(() => {
    const a = document.querySelector<HTMLElement>('[data-block-id="ne-link"] a[href="#details"]')!;
    const ar = a.getBoundingClientRect();
    return { x: ar.left + ar.width / 2, y: ar.top + ar.height / 2 };
  });
  await page.mouse.move(120, linkCheck.y);
  await page.mouse.move(linkCheck.x, linkCheck.y, { steps: 10 });
  const linkHit = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    return { tag: el?.tagName || null, text: el?.textContent?.trim() || null, inBar: Boolean(el?.closest(".msg-hover-bar")) };
  }, linkCheck);
  assert(linkHit.tag === "A" && linkHit.text === "answer" && !linkHit.inBar,
    `Narrow-pane end-of-line link must never be obstructed by hover bar: ${JSON.stringify(linkHit)}`);

  for (const bid of ["ne-cluster:b0", "ne-cluster:b1", "ne-cluster:b2"]) {
    const box = (await page.locator(`[data-block-id="${bid}"] .agent-body`).boundingBox())!;
    await page.mouse.move(box.x + 80, box.y + box.height / 2);
    const geom = await page.evaluate((id) => {
      const bubble = document.querySelector<HTMLElement>(`[data-block-id="${id}"] .agent-bubble`)!;
      const bar = bubble.querySelector<HTMLElement>(":scope > .msg-hover-bar")!.getBoundingClientRect();
      const tsEl = bubble.querySelector<HTMLElement>(":scope > .msg-hover-ts")!;
      const ts = tsEl.getBoundingClientRect();
      const tsHidden = tsEl.dataset.tsHidden === "1";
      const ov = (a: DOMRect, b: DOMRect) =>
        Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
        Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      const allPs = Array.from(document.querySelectorAll<HTMLElement>('[data-block-id^="ne-cluster:"] .agent-body p')).map((p) => p.getBoundingClientRect());
      return {
        barTop: Math.round(bar.top),
        barRight: Math.round(bar.right),
        tsTop: Math.round(ts.top),
        tsBottom: Math.round(ts.bottom),
        tsRight: Math.round(ts.right),
        tsHidden,
        tsPos: tsEl.dataset.tsPos || tsEl.dataset.tsOutside || "inside",
        tsBarOverlap: tsHidden ? 0 : Math.round(ov(ts, bar)),
        tsTextOverlap: tsHidden ? 0 : Math.round(allPs.reduce((s, r) => s + ov(ts, r), 0)),
        barTextOverlap: Math.round(allPs.reduce((s, r) => s + ov(bar, r), 0)),
      };
    }, bid);
    assert(
      geom.barTop >= 0 && geom.barRight <= 440 && geom.barTextOverlap === 0 &&
      (geom.tsHidden || (geom.tsTop >= 0 && geom.tsBottom <= 680 && geom.tsRight <= 440 && geom.tsBarOverlap === 0 && geom.tsTextOverlap === 0)),
      `Narrow-pane clustered hover geometry overlap for ${bid}: ${JSON.stringify(geom)}`,
    );
  }

  // Read-only session omits dead Reply buttons from both agent and user hover bars,
  // and dynamic patch(readOnly / state.canSend) toggles them cleanly without needing upsert.
  await page.setViewportSize({ width: 1120, height: 860 });
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-readonly", state: "idle", working: false, readOnly: true, hasOlder: false, look, members,
      items: [
        { id: "ro-u1", ord: 1, kind: "user", ts: nowSec - 60, text: "Read-only prompt" },
        { id: "ro-a1", ord: 2, kind: "agent", ts: nowSec - 30, text: "Read-only reply" },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  const roState = await page.evaluate(() => ({
    replyBtns: document.querySelectorAll('.msg-hover-btn[data-hover-action="reply"]').length,
    agentBtns: document.querySelectorAll('[data-block-id="ro-a1"] .msg-hover-btn').length,
    userBtns: document.querySelectorAll('[data-block-id="ro-u1"] .msg-hover-btn').length,
  }));
  assert(roState.replyBtns === 0 && roState.agentBtns === 2 && roState.userBtns === 1,
    `Read-only session must omit Reply hover buttons: ${JSON.stringify(roState)}`);
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "patch", sessionId: "exp-duet-readonly", readOnly: false });
  });
  await flush();
  const rwAfterPatch = await page.evaluate(() => document.querySelectorAll('.msg-hover-btn[data-hover-action="reply"]').length);
  assert(rwAfterPatch === 2, `patch(readOnly:false) must restore Reply buttons without upsert, got ${rwAfterPatch}`);
  await page.evaluate(() => {
    window.SwarmChat.receive({ type: "patch", sessionId: "exp-duet-readonly", state: { canSend: false } });
  });
  await flush();
  const roAfterCanSend = await page.evaluate(() => document.querySelectorAll('.msg-hover-btn[data-hover-action="reply"]').length);
  assert(roAfterCanSend === 0, `patch(state.canSend:false) must remove Reply buttons without upsert, got ${roAfterCanSend}`);

  // Multi-paragraph list item, separate user_message bubbles in one turn, in-place patch while
  // hovered, and tall 70-line code block visibility (PR #259 review regressions).
  await page.evaluate(({ look, members, nowSec }) => {
    window.__posted = [];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-review-reg", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        { id: "rr-u1", ord: 1, kind: "user", ts: nowSec - 120, text: "Check regressions" },
        {
          id: "rr-m1", ord: 2, kind: "tool", ts: nowSec - 100,
          tool: { name: "user_message", status: "done", msg: { ids: ["rm_1"], head_id: "rm_1", bubbles: ["Progress only."], last_message: false } },
        },
        {
          id: "rr-m2", ord: 3, kind: "tool", ts: nowSec - 90,
          tool: { name: "user_message", status: "done", msg: { ids: ["rm_2"], head_id: "rm_2", bubbles: ["Final answer."], last_message: true } },
        },
        { id: "rr-u2", ord: 4, kind: "user", ts: nowSec - 60, text: "List test" },
        {
          id: "rr-a2", ord: 5, kind: "agent", ts: nowSec - 50,
          text: "1. First item\n\n   Second paragraph of first item.\n2. Second item",
        },
      ],
    });
  }, { look, members, nowSec });
  await flush();

  // Separate user_message bubbles in the same turn must copy ONLY that bubble, never the whole turn.
  await page.locator('[data-block-id="rr-m1:b0"] .agent-bubble').hover();
  await page.evaluate(() => { window.__posted = []; });
  await page.locator('[data-block-id="rr-m1:b0"] .msg-hover-btn[data-hover-action="copy"]').click();
  const singleBubbleCopy = await page.evaluate(() => window.__posted.find((m) => m.action === "copyText"));
  assert(singleBubbleCopy && singleBubbleCopy.text === "Progress only.",
    `Single bubble Copy must not concatenate sibling user_message bubbles: ${JSON.stringify(singleBubbleCopy)}`);

  // Multi-paragraph list item: hovering the second <p> inside <li> must quote ONLY that second <p>.
  await page.locator('[data-block-id="rr-a2"] .agent-body li p').first().hover();
  await page.evaluate(() => { window.__posted = []; });
  await page.locator('[data-block-id="rr-a2"] .msg-hover-btn[data-hover-action="reply"]').click();
  const listParaQuote = await page.evaluate(() => window.__posted.find((m) => m.action === "composerQuote"));
  assert(listParaQuote && listParaQuote.text === "Second paragraph of first item.",
    `Hover Reply on 2nd paragraph of <li> must quote only that paragraph: ${JSON.stringify(listParaQuote)}`);

  // Same-ID in-place patch while cursor is parked on bubble: highlight/timestamp refresh and Copy click works.
  await page.locator('[data-block-id="rr-a2"] .agent-body li p').first().hover();
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-duet-review-reg",
      upsert: [{ id: "rr-a2", ord: 5, kind: "agent", ts: nowSec - 40, text: "1. Updated first\n\n   Updated second paragraph.\n2. Updated item" }],
    });
  }, { nowSec });
  await flush();
  await page.evaluate(() => { window.__posted = []; });
  const patchedCopyBtn = page.locator('[data-block-id="rr-a2"] .msg-hover-btn[data-hover-action="copy"]');
  const patchedBox = (await patchedCopyBtn.boundingBox())!;
  await page.mouse.click(patchedBox.x + patchedBox.width / 2, patchedBox.y + patchedBox.height / 2);
  const patchedCopy = await page.evaluate(() => window.__posted.find((m) => m.action === "copyText"));
  assert(patchedCopy && patchedCopy.text.includes("Updated"),
    `In-place patch while hovered must keep Copy clickable with fresh text: ${JSON.stringify(patchedCopy)}`);

  // Tall 70-line code block scrolled halfway down in both wide (1120x680) and narrow (440x680)
  // viewports: hover bar stays visible inside viewport without drifting offscreen.
  const longCode = "```ts\n" + Array.from({ length: 70 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n") + "\n```";
  await page.evaluate(({ look, members, nowSec, longCode }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-tall-code", state: "idle", working: false, hasOlder: false, look, members,
      items: [{ id: "tc-a1", ord: 1, kind: "agent", ts: nowSec - 10, text: longCode }],
    });
  }, { look, members, nowSec, longCode });
  for (const [vw, ptrX] of [[1120, 300], [440, 200]] as const) {
    await page.setViewportSize({ width: vw, height: 680 });
    await flush();
    await page.evaluate(() => { window.scrollTo(0, 786); });
    await flush();
    await page.mouse.move(ptrX, 300);
    const tallBar = await page.evaluate(() => {
      const r = document.querySelector<HTMLElement>('[data-block-id="tc-a1"] .msg-hover-bar')!.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), right: Math.round(r.right) };
    });
    assert(tallBar.top >= 0 && tallBar.bottom <= 680 && tallBar.right <= vw,
      `Tall 70-line code block hover bar (${vw}x680) must stay visible inside viewport: ${JSON.stringify(tallBar)}`);
  }

  // Stationary pointer + wheel scroll in 440x680: scrolling across paragraphs and across bubbles
  // without moving the mouse must update the active unit and switch the newly hovered bubble into .is-rail.
  await page.setViewportSize({ width: 440, height: 680 });
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-wheel-scroll", state: "idle", working: false, hasOlder: false, look, members,
      items: [
        {
          id: "ws-a1", ord: 1, kind: "agent", ts: nowSec - 90,
          text: Array.from({ length: 10 }, (_, i) => `Paragraph ${i + 1} with enough words to make a steady vertical block for scrolling.`).join("\n\n"),
        },
        { id: "ws-u1", ord: 2, kind: "user", ts: nowSec - 60, text: "Next message please" },
        {
          id: "ws-a2", ord: 3, kind: "agent", ts: nowSec - 30,
          text: Array.from({ length: 10 }, (_, i) => `Second bubble paragraph ${i + 1} with enough words to fill the narrow pane cleanly.`).join("\n\n"),
        },
      ],
    });
  }, { look, members, nowSec });
  await flush();
  await page.mouse.move(180, 120);
  await page.mouse.wheel(0, -4000);
  await page.waitForTimeout(100);
  await page.evaluate(() => { window.scrollTo(0, 0); });
  await flush();
  await page.mouse.move(180, 120);
  const beforeWheelText = await page.evaluate(() =>
    document.querySelector<HTMLElement>('[data-block-id="ws-a1"] .hover-unit-active')?.textContent?.slice(0, 24) || "",
  );
  await page.mouse.wheel(0, 220);
  await page.waitForTimeout(60);
  await flush();
  const scrollSameBubble = await page.evaluate(() => {
    const active = document.querySelector<HTMLElement>('[data-block-id="ws-a1"] .hover-unit-active');
    const bar = document.querySelector<HTMLElement>('[data-block-id="ws-a1"] .msg-hover-bar')!;
    const br = bar.getBoundingClientRect();
    const ar = active ? active.getBoundingClientRect() : null;
    return {
      activeText: active?.textContent?.slice(0, 24) || "",
      inRange: Boolean(ar && ar.top <= 148 && ar.bottom >= 92),
      rail: bar.classList.contains("is-rail"),
      right: Math.round(br.right),
    };
  });
  assert(
    Boolean(scrollSameBubble.activeText) && scrollSameBubble.activeText !== beforeWheelText &&
      scrollSameBubble.inRange && scrollSameBubble.rail && scrollSameBubble.right <= 440,
    `Stationary-pointer wheel scroll across paragraphs must update unit & rail: before=${beforeWheelText} after=${JSON.stringify(scrollSameBubble)}`,
  );
  for (let i = 0; i < 6; i++) {
    const wsA2Top = await page.evaluate(() => document.querySelector<HTMLElement>('[data-block-id="ws-a2"]')!.getBoundingClientRect().top);
    if (wsA2Top <= 60) break;
    await page.mouse.wheel(0, Math.min(300, Math.round(wsA2Top - 20)));
    await page.waitForTimeout(60);
    await flush();
  }
  const scrollNextBubble = await page.evaluate(() => {
    const active = document.querySelector<HTMLElement>('[data-block-id="ws-a2"] .hover-unit-active');
    const bar = document.querySelector<HTMLElement>('[data-block-id="ws-a2"] .msg-hover-bar')!;
    const br = bar.getBoundingClientRect();
    return {
      hasActive: Boolean(active),
      rail: bar.classList.contains("is-rail"),
      right: Math.round(br.right),
      top: Math.round(br.top),
    };
  });
  assert(scrollNextBubble.hasActive && scrollNextBubble.rail && scrollNextBubble.right <= 440 && scrollNextBubble.top >= 0,
    `Stationary-pointer wheel scroll across bubbles must activate .is-rail on new bubble: ${JSON.stringify(scrollNextBubble)}`);

  // Pointer leaving #root clears pointer tracking so subsequent patch / session switch never resurrects stale highlights.
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-leave-1", state: "idle", working: false, hasOlder: false, look, members,
      items: [{ id: "lv-a1", ord: 1, kind: "agent", ts: nowSec - 60, text: "- First\n- Second\n- Third" }],
    });
  }, { look, members, nowSec });
  await flush();
  const lvItem2 = (await page.locator('[data-block-id="lv-a1"] .agent-body li').nth(1).boundingBox())!;
  await page.mouse.move(lvItem2.x + 20, lvItem2.y + lvItem2.height / 2);
  assert((await page.locator('[data-block-id="lv-a1"] .hover-unit-active').count()) === 1,
    "Expected hover highlight before pointerleave");
  // Move pointer outside the 440px viewport to trigger pointerleave on #root.
  await page.mouse.move(470, lvItem2.y + lvItem2.height / 2);
  await flush();
  await page.evaluate(({ nowSec }) => {
    window.SwarmChat.receive({
      type: "patch", sessionId: "exp-duet-leave-1",
      upsert: [{ id: "lv-a2", ord: 2, kind: "agent", ts: nowSec - 30, text: "Appended message" }],
    });
  }, { nowSec });
  await flush();
  assert((await page.locator(".hover-unit-active").count()) === 0,
    "Appending a message after pointerleave must not restore stale hover highlight");
  await page.evaluate(({ look, members, nowSec }) => {
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-duet-leave-2", state: "idle", working: false, hasOlder: false, look, members,
      items: [{ id: "lv-b1", ord: 1, kind: "agent", ts: nowSec - 10, text: "- New first\n- New second\n- New third" }],
    });
  }, { look, members, nowSec });
  await flush();
  assert((await page.locator(".hover-unit-active").count()) === 0,
    "Switching sessions after pointerleave must not highlight at stale coordinates");
  await page.setViewportSize({ width: 1120, height: 860 });

  // iPad independent centered reading column (640px stage, 100% AI bubbles with zero horizontal
  // stagger, right-aligned user bubbles inside the same 640px column, full-column question card,
  // centered time-sep, generous left/right breathing margins — matching Claude Duet on iPad).
  await page.evaluate(({ look, members, nowSec }) => {
    document.documentElement.dataset.platform = "ios";
    document.documentElement.dataset.phone = "0";
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-ipad-centered", state: "idle", working: false, hasOlder: false, look, members,
      question: {
        id: "q-ipad-1",
        title: "Confirm iPad rollout",
        questions: [{ question: "Ship centered 640pt layout?", options: [{ label: "Ship it" }, { label: "Wait" }] }],
      },
      items: [
        { id: "ip-u1", ord: 1, kind: "user", ts: nowSec - 3600, text: "为什么似乎大多数人没有对即将到来的超级智能时代有足够的认识。看到现在的前沿模型能力，我感觉未来五年我们再回看今天，会觉得一切都是如此难以想象。" },
        { id: "ip-a1", ord: 2, kind: "agent", ts: nowSec - 120, text: "这种眩晕很正常，你每天站在前沿往前看，看到的坡度本来就比大多数人陡。在 iPad 上居中保持 640pt 适中阅读列，两侧自然留白，AI 气泡占满整列不错开，阅读和扫视都会稳很多。" },
        { id: "ip-a2", ord: 3, kind: "agent", ts: nowSec - 60, text: "收到" },
        { id: "ip-a3", ord: 4, kind: "agent", ts: nowSec - 30, text: "```ts\nconst readWidth = 640;\n```" },
        { id: "ip-u2", ord: 5, kind: "user", ts: nowSec - 20, text: "卡片也看一下" },
        {
          id: "ip-card", ord: 6, kind: "tool", ts: nowSec - 10,
          tool: {
            name: "user_message", status: "done",
            msg: {
              ids: ["msg_ip_1"], head_id: "msg_ip_1", bubbles: [""], last_message: true,
              card: {
                blocks: [
                  { type: "header", text: "iPad layout check" },
                  { type: "fields", fields: [{ label: "Column", value: "640pt" }, { label: "Stagger", value: "None" }] },
                ],
              },
            },
          },
        },
      ],
    });
  }, { look, members, nowSec });
  for (const w of [375, 560, 640, 680, 820, 1024]) {
    const pad = Math.min(48, Math.max(16, w * 0.12 - 32));
    const rawStage = Math.min(640, Math.max(0, w - 2 * pad));
    const rawLead = (w - rawStage) / 2;
    const colX = snapHalf(rawLead);
    const colW = Math.max(0, snapHalf(w - rawLead) - colX);
    await page.setViewportSize({ width: w, height: 1180 });
    await page.evaluate(({ colX, colW }) => {
      window.SwarmChat.receive({ type: "dock", height: 96, keyboard: 0, panel: [colX, colW, 84] });
    }, { colX, colW });
    await flush();
    const ipad = await page.evaluate((vw) => {
      const blocks = document.querySelector(".transcript-blocks")!.getBoundingClientRect();
      const userBubble = document.querySelector('[data-block-id="ip-u1"] .user-bubble')!.getBoundingClientRect();
      const longAi = document.querySelector('[data-block-id="ip-a1"] .agent-body')!.getBoundingClientRect();
      const shortAi = document.querySelector('[data-block-id="ip-a2"] .agent-body')!.getBoundingClientRect();
      const codeAi = document.querySelector('[data-block-id="ip-a3"] .agent-body')!.getBoundingClientRect();
      const icard = document.querySelector(".icard")!.getBoundingClientRect();
      const qcard = document.querySelector(".question-card")!.getBoundingClientRect();
      const dock = document.querySelector(".composer-dock")!.getBoundingClientRect();
      const sep = document.querySelector('[data-block-id="ip-a1"] .time-sep')?.getBoundingClientRect() || null;
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        stageW: blocks.width,
        stageLeft: blocks.left,
        stageRightGap: vw - blocks.right,
        aiW: longAi.width,
        aiStagger: blocks.right - longAi.right,
        shortAiW: shortAi.width,
        codeAiW: codeAi.width,
        userW: userBubble.width,
        userRightDiff: Math.abs(userBubble.right - blocks.right),
        icardW: icard.width,
        qcardW: qcard.width,
        dockLeftDiff: Math.abs(dock.left - blocks.left),
        dockRightDiff: Math.abs(dock.right - blocks.right),
        sepCenterDiff: sep ? Math.abs((sep.left + sep.right) / 2 - (blocks.left + blocks.right) / 2) : -1,
      };
    }, w);
    const expectedUserW = rawStage - Math.max(52, rawStage * 0.24);
    const expectedIcardW = Math.min(460, rawStage);
    assert(
      ipad.overflow <= 0 &&
      Math.abs(ipad.stageW - rawStage) <= 0.6 &&
      Math.abs(ipad.stageLeft - rawLead) <= 0.5 &&
      Math.abs(ipad.stageRightGap - rawLead) <= 0.5 &&
      Math.abs(ipad.aiW - rawStage) <= 0.6 &&
      Math.abs(ipad.aiStagger) <= 0.6 &&
      ipad.shortAiW < 120 &&
      Math.abs(ipad.codeAiW - rawStage) <= 0.6 &&
      Math.abs(ipad.userW - expectedUserW) <= 1.2 &&
      ipad.userRightDiff <= 0.6 &&
      Math.abs(ipad.icardW - expectedIcardW) <= 0.6 &&
      Math.abs(ipad.qcardW - rawStage) <= 0.6 &&
      ipad.dockLeftDiff <= 0.35 &&
      ipad.dockRightDiff <= 0.35 &&
      ipad.sepCenterDiff >= 0 && ipad.sepCenterDiff <= 1.0,
      `iPad responsive centered layout mismatch at ${w}px: ${JSON.stringify(ipad)} (expectedStage=${rawStage}, expectedSide=${rawLead})`,
    );
  }

  await page.evaluate(() => {
    document.documentElement.dataset.platform = "ios";
    document.documentElement.dataset.phone = "1";
  });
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

    await wait(950);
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
    const waitUntil = async (pred, timeoutMs = 4000) => {
      const deadline = performance.now() + timeoutMs;
      while (!pred() && performance.now() < deadline) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    };
    const baseItems = [
      { id: "rf-u1", ord: 1, kind: "user", ts: nowSec - 120, text: "先查旧记录" },
      { id: "rf-a1", ord: 2, kind: "agent", ts: nowSec - 110, text: "旧回复一条" },
    ];
    window.SwarmChat.receive({
      type: "setSession", sessionId: "exp-refresh", state: "idle", working: false, hasOlder: false, look, members,
      items: baseItems,
    });
    // Wait deterministically for initial arrival to finish (`#root.arriving` removed via scrollFrame rAF)
    // rather than sleeping a fixed 360ms, which can race throttled headless rAF frames.
    await waitUntil(() => !document.getElementById("root")?.classList.contains("arriving"));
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
    // `setSession` renders synchronously via reconciler.renderChat + portals.flush(); sample entrance
    // classes and stagger delays immediately before any delayed rAF could outlast the cleanup timer.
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

    await waitUntil(() => !document.querySelector('[data-block-id^="rf-new-1:"].bubble-pop'));
    await waitAnims(document.querySelector('.icard'));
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
    const capsuleStillFixed = liveShell ? Math.round(liveShell.getBoundingClientRect().height) === 36 : false;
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
      liveRestToCapCount: liveRestToCapAnims.length, liveWidthMorphCount, maxRadiusInMorph, capsuleOpenSteps, capsuleStillFixed,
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
    refreshAndMorphAudit.capsuleOpenSteps && refreshAndMorphAudit.capsuleStillFixed,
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
    const name = new URL(route.request().url()).pathname.split("/").pop();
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
    if (shell) await Promise.allSettled(shell.getAnimations().map((a) => a.finished));
    // Where the morph lands. Measured mid-morph it may still sit at its first frame: SwarmMotion.syncStart
    // holds an animation at its start (backwards fill) until the frame it was started in has painted.
    const capWidth = shell ? shell.getBoundingClientRect().width : 0;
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
    const closeHeight = shell ? Math.round(shell.getBoundingClientRect().height) : -1;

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
      openAnims, capWidth, closeHeight,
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
  assert(chatRes.closeHeight === 0, `chat capsule->rest hides cleanly at 0px height: ${JSON.stringify(chatRes)}`);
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

  // WebKit bubble polish regressions:
  // 1. Entering bubble growHeight always sets fill="backwards" even when syncStart lag <= 4ms (no Frame-0 height jump).
  // 2. Tall bubble (>420px) receives .bubble-pop.tall with adaptive duration (>280ms) and strips classes on animationend.
  // 3. Explicit update_message animates height change and applies .morph-in.
  // 4. Historical .icard-receipt does not replay entrance animation on initial session load.
  // 5. #selection-reply animates in and spawns an exit ghost via SwarmMotion.present("pill").
  const polishPage = await browser.newPage({ viewport: { width: 742, height: 949 } });
  await polishPage.goto(`${baseUrl}/index.html?demo=none&platform=mac`);
  await polishPage.waitForFunction(() => Boolean(window.SwarmChat && window.SwarmMotion));
  const polishRes = await polishPage.evaluate(async () => {
    const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
    const look = { conversation: "pol-1", shape: "bolt", color: "#215B8B" };
    window.SwarmChat.receive({ type: "init", platform: "mac", lang: "en", phone: false, hardwareKeyboard: true });
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "pol-1",
      title: "Polish",
      working: false,
      look,
      items: [
        {
          id: "hist-um", ord: 1, kind: "tool", ts: 1700000100,
          tool: {
            name: "user_message", status: "done",
            msg: {
              ids: ["msg_901"], head_id: "msg_901",
              bubbles: ["Historical card already answered."],
              card: { blocks: [{ type: "header", text: "Deploy" }, { type: "actions", elements: [{ type: "button", id: "go", label: "Deploy", done_label: "Deployed", style: "primary" }] }] },
              last_message: true,
            },
          },
        },
        { id: "hist-press", ord: 2, kind: "user", ts: 1700000105, text: 'Pressed the button "Deploy" (action_id: go) on card msg_901.' },
      ],
    });
    await raf(); await raf();
    const histReceipt = document.querySelector(".icard-receipt");
    const histReceiptAnims = histReceipt ? histReceipt.getAnimations().length : -1;

    // Wait for initial arrive to settle before testing live patch entrances.
    await new Promise((r) => setTimeout(r, 340));

    // Simulate a fast 120Hz Mac where syncStart lag <= 4ms (no-op) and deliver a tall explicit bubble.
    const origSync = window.SwarmMotion.syncStart;
    window.SwarmMotion.syncStart = () => {};
    const tallText = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}: verifying backwards-filled growHeight and bottom-anchored tall bubble entrance.`).join("\n\n");
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pol-1",
      working: false,
      upsert: [{
        id: "tall-um", ord: 3, kind: "tool", ts: 1700000200,
        tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_tall_1"], head_id: "msg_tall_1", bubbles: [tallText], last_message: true },
        },
      }],
    });
    await raf();
    window.SwarmMotion.syncStart = origSync;

    const tallEl = document.querySelector('[data-block-id="tall-um:b0"]');
    const tallHasPop = Boolean(tallEl && tallEl.classList.contains("bubble-pop"));
    const tallHasTall = Boolean(tallEl && tallEl.classList.contains("tall"));
    const tallAnims = tallEl ? tallEl.getAnimations() : [];
    const growAnim = tallAnims.find((a) => !a.animationName);
    const growFill = growAnim ? growAnim.effect?.getTiming?.().fill : "";
    const growDur = growAnim ? Number(growAnim.effect?.getComputedTiming?.().duration || 0) : 0;
    // While .bubble-pop's translateY animates alongside growHeight, holdPin must track layout
    // position (not visual transform) so scrollY stays pinned to content bottom without lagging.
    let maxMidGap = 0;
    let midSamples = 0;
    const sampleMidGap = () => {
      if (!tallEl || !tallEl.classList.contains("bubble-pop")) return;
      const rootEl = document.getElementById("root");
      const target = Math.max(0, (rootEl ? rootEl.offsetHeight : 0) - window.innerHeight);
      if (target > 20) {
        maxMidGap = Math.max(maxMidGap, Math.max(0, target - window.scrollY));
        midSamples += 1;
      }
      requestAnimationFrame(sampleMidGap);
    };
    requestAnimationFrame(sampleMidGap);
    if (tallEl) await Promise.allSettled(tallEl.getAnimations().map((a) => a.finished));
    await raf();
    const tallCleaned = Boolean(tallEl && !tallEl.classList.contains("bubble-pop") && !tallEl.classList.contains("tall"));

    // Explicit update_message growing an existing bubble must run growHeight + .morph-in.
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pol-1",
      working: false,
      upsert: [{
        id: "upd-um", ord: 4, kind: "tool", ts: 1700000210,
        tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_upd_1"], head_id: "msg_upd_1", bubbles: ["Short initial line."], last_message: true },
        },
      }],
    });
    await raf();
    const updEl = document.querySelector('[data-block-id="upd-um:b0"]');
    if (updEl) await Promise.allSettled(updEl.getAnimations().map((a) => a.finished));
    window.SwarmChat.receive({
      type: "patch",
      sessionId: "pol-1",
      working: false,
      upsert: [{
        id: "upd-patch", ord: 5, kind: "tool", ts: 1700000215,
        tool: {
          name: "update_message", status: "done",
          msg: { message_id: "msg_upd_1", text: "Updated message line 1.\n\nLine 2 expands the bubble height cleanly.\n\nLine 3 confirms morph-in and growHeight." },
        },
      }],
    });
    await raf();
    const updGrowAnims = updEl ? updEl.getAnimations().filter((a) => !a.animationName).length : 0;
    const updMorphIn = Boolean(updEl?.querySelector(".agent-body.morph-in"));

    // Selection pill enters and hides with SwarmMotion.present("pill") exit ghost.
    const bodyText = updEl?.querySelector(".agent-body p")?.firstChild;
    let selEnterAnims = 0;
    let selHiddenImmediate = false;
    let selExitGhosts = 0;
    if (bodyText) {
      const range = document.createRange();
      range.setStart(bodyText, 0);
      range.setEnd(bodyText, Math.min(12, bodyText.textContent?.length || 0));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await raf(); await raf();
      const pill = document.getElementById("selection-reply");
      selEnterAnims = pill ? pill.getAnimations().length : 0;
      sel.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      await raf(); await raf();
      selHiddenImmediate = Boolean(pill && pill.hidden);
      selExitGhosts = document.querySelectorAll('.selection-reply[data-motion-ghost="1"]').length;
    }

    return {
      histReceiptAnims,
      tallHasPop, tallHasTall, growFill, growDur, tallCleaned, midSamples, maxMidGap,
      updGrowAnims, updMorphIn,
      selEnterAnims, selHiddenImmediate, selExitGhosts,
    };
  });
  assert(polishRes.histReceiptAnims === 0, `historical .icard-receipt must not replay entrance animation on load: ${JSON.stringify(polishRes)}`);
  assert(polishRes.tallHasPop && polishRes.tallHasTall && polishRes.growFill === "backwards" && polishRes.growDur > 400 && polishRes.tallCleaned,
    `tall bubble entrance must use backwards-filled adaptive growHeight (0.7x speed) + .bubble-pop.tall and clean up: ${JSON.stringify(polishRes)}`);
  assert(polishRes.midSamples > 0 && polishRes.maxMidGap <= 2,
    `scrollY must not lag behind content bottom during .bubble-pop + growHeight entrance: ${JSON.stringify(polishRes)}`);
  assert(polishRes.updGrowAnims > 0 && polishRes.updMorphIn,
    `update_message must animate height delta and apply .morph-in: ${JSON.stringify(polishRes)}`);
  assert(polishRes.selEnterAnims > 0 && polishRes.selHiddenImmediate && polishRes.selExitGhosts > 0,
    `#selection-reply must animate in and out with exit ghost via SwarmMotion.present: ${JSON.stringify(polishRes)}`);
  await polishPage.close();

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


test("chat omits thematic breaks without shifting historical edits @gate", async ({ page }) => {
  await page.goto("/index.html?platform=ios");
  const result = await page.evaluate(async () => {
    const bubbles = ["***", "First", "---", "Second", "___\n\n<hr>", "> ---", "1. ---", "- ***", "- <hr>"];
    const ids = bubbles.map((_, i) => "msg_" + (i + 1));
    const items = [
      { id: "u", kind: "user", text: "History" },
      { id: "m", kind: "tool", tool: { name: "user_message", status: "done", msg: { ids, bubbles, head_id: ids[0] } } },
      { id: "e", kind: "tool", tool: { name: "update_message", status: "done", msg: {
        message_id: "msg_4", text: "Edited\n\n---\n\nMore\n<hr />\nEnd\n\n```\n---\n```",
      } } },
      { id: "a", kind: "tool", tool: { name: "user_message", status: "done", msg: {
        ids: ["msg_10"], bubbles: ["---"], attached_outputs: [{ kind: "link", ref: "https://example.org" }],
      } } },
    ].map((item, ord) => ({ ...item, ord: ord + 1, ts: (item.id === "a" ? 87400 : 1000) + ord }));
    window.SwarmChat.receive({ type: "setSession", sessionId: "rules", state: "idle", working: false, items });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      blocks: [...document.querySelectorAll('[data-block-type="agent"]')].map(el => el.dataset.clusterCont || "0"),
      paragraphs: [...document.querySelectorAll(".agent-body p")].map(el => el.textContent),
      rules: document.querySelectorAll(".agent-body hr").length,
      code: document.querySelector(".agent-body .md-code")?.textContent,
      outputs: document.querySelectorAll(".att-output-row").length,
      outputTime: !!document.querySelector('[data-block-type="outputs"] .time-sep'),
      carousel: window.SwarmMarkdown.renderBubble("~~~carousel\nA\n\n***\n\nB\n~~~"),
      fenced: window.SwarmMarkdown.renderBubble("---\n~~~yaml\nkey: value\n---\nkey: next\n~~~"),
      documentHtml: window.SwarmMarkdown.render("Edited\n\n---\n\nMore"),
      chatHtml: window.SwarmMarkdown.renderBubble("Edited\n\n---\n\nMore"),
      status: window.SwarmMarkdown.renderBubble("---\nStatus: OK\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n---\n\nDone"),
      title: window.SwarmMarkdown.renderBubble("---\nResult: OK\n\nTitle\n---\nBody"),
      heading: window.SwarmMarkdown.renderBubble("Title\n---"),
      yaml: window.SwarmMarkdown.renderBubble("---\ntitle: Title\n---\nBody"),
      table: window.SwarmMarkdown.renderBubble("| A | B |\n|---|---|\n| 1 | 2 |"),
    };
  });
  assert(result.status.includes("<table>") && result.title.includes("<h2>Title</h2>"), result.status + result.title);
  assert(result.outputTime && !result.carousel.includes("<hr") && result.carousel.includes("<p>A</p><p>B</p>") &&
    result.fenced.split("<pre>").length === 2 && result.fenced.includes("---"), JSON.stringify(result));
  assert(result.chatHtml === "<p>Edited</p><p>More</p>" && result.heading === "<h2>Title</h2>" &&
    result.yaml.includes("---") && result.table.includes("<table>"), JSON.stringify(result));
  assert(result.blocks.join() === "0,1" && result.paragraphs.join() === "First,Edited,More,End" &&
    !result.rules && result.code?.includes("---") && result.outputs === 1 && result.documentHtml.includes("<hr"),
    "unexpected chat divider rendering " + JSON.stringify(result));
});

test("status prose before indented Markdown stays outside code and metadata @gate", async ({ page }) => {
  await page.goto("/index.html?platform=mac");
  const code = "  ~~~yaml\n  key: value\n---\n***\n---\n  ~~~";
  const prefix = "---\nStatus: OK\n\n";
  await page.evaluate(({ prefix, code }) => {
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "setSession", sessionId: "metadata", state: "idle", working: false, items: [
      { id: "u", kind: "user", ts: 1000, ord: 1, text: "History" },
      { id: "m", kind: "agent", ts: 1001, ord: 2, text: prefix + code },
    ] });
  }, { prefix, code });
  const pre = page.locator(".agent-body pre code");
  await pre.first().waitFor();
  assert(await pre.count() === 1 && await pre.textContent() === "key: value\n---\n***\n---", "fenced source was split or modified");
  await page.locator('[data-block-id="m"] [data-hover-action="copy"]').evaluate(button => button.click());
  const copied = await page.evaluate(() => window.__swarmSent.find(m => m.action === "copyText")?.text);
  assert(copied === prefix + code, JSON.stringify(copied));
  const html = await page.evaluate(prefix => [
    window.SwarmMarkdown.renderBubble(prefix + "  Title\n---\nBody"),
    window.SwarmMarkdown.renderBubble(prefix + "  | A | B |\n  |---|---|\n  | 1 | 2 |\n\n---"),
  ], prefix);
  assert(html[0].includes("<h2>Title</h2>") && html[1].includes("<table>"), JSON.stringify(html));
});
