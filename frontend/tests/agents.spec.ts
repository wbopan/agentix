import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { assert, webkitPage, sendDock, sendCommand, composerState, checkReadOnlyStatus, assertAgentSpans } from "./helpers";

test("agent state @gate", async ({ browser, baseURL }) => {
  await runAgentStateTest(browser, baseURL);
});
test("badge collision @gate", async ({ browser, baseURL }) => {
  await runBadgeCollisionTest(browser, baseURL);
});
test("badge render @gate", async ({ browser, baseURL }) => {
  await runBadgeRenderTest(browser, baseURL);
});
test("agent name @gate", async ({ browser, baseURL }) => {
  await runAgentNameTest(browser, baseURL);
});
test("agent mark @gate", async ({ browser, baseURL }) => {
  await runAgentMarkTest(browser, baseURL);
});
test("agent id @gate", async ({ browser, baseURL }) => {
  await runAgentIdTest(browser, baseURL);
});
test("turn source @gate", async ({ browser, baseURL }) => {
  await runTurnSourceTest(browser, baseURL);
});
test("avatar status @gate", async ({ browser, baseURL }, testInfo) => {
  await runAvatarStatusTest(browser, baseURL, testInfo.outputDir);
});
test("pending new avatar @gate", async ({ browser, baseURL }) => {
  await runPendingNewAvatarTest(browser, baseURL);
});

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

