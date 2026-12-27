import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { webRoot, assert, webkitPage, assertAgentSpans } from "./helpers";

test("chat switch @gate", async ({ browser, baseURL }) => {
  await runChatSwitchTest(browser, baseURL);
});
test("mac switch zero white-flash and bubble stability @gate", async ({ browser, baseURL }) => {
  await runMacSwitchStabilityTest(browser, baseURL);
});
test("board @gate", async ({ browser, baseURL }) => {
  await runBoardTest(browser, baseURL);
});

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

// Mac session-switch regression gate:
// 1. Switching between ready cached chats (including rapid A -> B -> C) swaps synchronously with
//    zero `#root.arriving` blank white frames, parks at bottom on frame 1, and emits `arrived`.
// 2. Trailing `patch({ members })` and board-wide `/v1/agent-labels` updates never replay
//    `.morph-in` / `growHeight` on unchanged explicit agent bubbles (including bubbles with
//    backticks or `@mentions`) or `.icard-receipt.morph-in` on already-answered cards, while
//    still updating resolved mention labels in place and animating genuine `update_message` edits.
// 3. During a `nativeCover: true` switch, `scroll.isArriving()` suppresses premature patch
//    entrance animations before arrival completes.
async function runMacSwitchStabilityTest(browser, baseUrl) {
  const page = await webkitPage(browser, { viewport: { width: 1100, height: 900 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    window.__looksSeq = 0;
    window.SwarmDemoComplete = (reqPath) => {
      if (reqPath !== "/v1/agent-labels") return null;
      window.__looksSeq += 1;
      if (window.__looksSeq === 1) {
        return {
          labels: { lead: "Lead" },
          looks: { lead: { name: "lead", label: "Lead", shape: "bolt", color: "#215B8B" } },
          pending: true,
        };
      }
      return {
        labels: { lead: "Lead", peer2: "Peer Two" },
        looks: {
          lead: { name: "lead", label: "Lead", shape: "bolt", color: "#215B8B" },
          peer2: { name: "peer2", label: "Peer Two", shape: "spark", color: "#2E7D32" },
        },
      };
    };
  });
  await page.goto(`${baseUrl}/index.html?demo=none&platform=mac`, { waitUntil: "networkidle" });

  const res = await page.evaluate(async () => {
    const raf = () => new Promise((r) => requestAnimationFrame(r));
    const pollUntil = async (pred, timeoutMs = 2000) => {
      const deadline = performance.now() + timeoutMs;
      while (!pred() && performance.now() < deadline) await raf();
      return pred();
    };
    const makeItems = (prefix) => Array.from({ length: 12 }, (_, i) => ([
      { id: `${prefix}-u${i}`, ord: i * 2 + 1, kind: "user", ts: 1700000000 + i * 20, text: `Turn ${prefix} ${i}` },
      {
        id: `${prefix}-m${i}`, ord: i * 2 + 2, kind: "tool", ts: 1700000005 + i * 20,
        tool: {
          name: "user_message", status: "done",
          msg: {
            ids: [`msg_${prefix === "a" ? 100 : prefix === "b" ? 200 : 300}${i}`],
            head_id: `msg_${prefix === "a" ? 100 : prefix === "b" ? 200 : 300}${i}`,
            bubbles: [i % 2 === 0
              ? `Reply ${prefix} ${i} mentioning \`ChatWebHost.swift\` and @lead`
              : `Reply ${prefix} ${i} with only \`inline_code\` and no mentions.`],
            last_message: true,
          },
        },
      },
    ])).flat();

    const itemsA = makeItems("a");
    const itemsB = makeItems("b").concat([
      {
        id: "b-card", ord: 100, kind: "tool", ts: 1700001000,
        tool: {
          name: "user_message", status: "done",
          msg: {
            ids: ["msg_501"], head_id: "msg_501",
            bubbles: ["Decision card intro with `code`."],
            card: {
              blocks: [
                { type: "header", text: "Deploy check" },
                { type: "actions", elements: [{ type: "button", id: "ok", label: "Deploy", done_label: "Deployed", style: "primary" }] },
              ],
            },
            last_message: true,
          },
        },
      },
      { id: "b-press", ord: 101, kind: "user", ts: 1700001005, text: 'Pressed the button "Deploy" (action_id: ok) on card msg_501.' },
    ]);
    const itemsC = makeItems("c");

    // 1. Seed initial visible chat A and wait for cold arrival to finish.
    window.SwarmChat.receive({ type: "setSession", sessionId: "A", title: "A", working: false, items: itemsA, members: [] });
    await pollUntil(() => !document.getElementById("root").classList.contains("arriving"));

    const root = document.getElementById("root");
    let sawArrivingOnReadySwitch = false;
    let spuriousAgentMorphs = 0;
    let spuriousReceiptMorphs = 0;
    let spuriousBubblePops = 0;
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.target === root && root.classList.contains("arriving")) {
          sawArrivingOnReadySwitch = true;
        }
        if (r.target instanceof HTMLElement) {
          if (r.target.classList.contains("morph-in") && r.target.classList.contains("agent-body")) {
            spuriousAgentMorphs += 1;
          }
          if (r.target.classList.contains("morph-in") && r.target.classList.contains("icard-receipt")) {
            spuriousReceiptMorphs += 1;
          }
          if (r.target.classList.contains("bubble-pop")) {
            spuriousBubblePops += 1;
          }
        }
      }
    });
    mo.observe(root, { attributes: true, attributeFilter: ["class"], subtree: true });

    // 2. Rapid A -> C -> B switch between ready cached chats: zero .arriving white frames.
    window.__swarmSent = [];
    window.SwarmChat.receive({ type: "setSession", sessionId: "C", title: "C", working: false, items: itemsC, members: [] });
    window.SwarmChat.receive({ type: "setSession", sessionId: "B", title: "B", working: false, items: itemsB, members: [] });
    const frame1Gap = Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight));
    const arrivedB = await pollUntil(() => (window.__swarmSent || []).some((m) => m.action === "arrived" && m.sessionId === "B"));
    const codeOnlyBubbleBefore = document.querySelector('[data-block-id="b-m1:b0"] .agent-body');

    // 3. Deliver two trailing member patches (simulating model.load inline peers + model.loadPeers).
    window.SwarmChat.receive({
      type: "patch", sessionId: "B",
      members: [{ id: "lead", name: "lead", label: "Lead", conversation: "c-lead", shape: "bolt", color: "#215B8B", state: "idle" }],
    });
    await raf(); await raf();
    window.SwarmChat.receive({
      type: "patch", sessionId: "B",
      members: [
        { id: "lead", name: "lead", label: "Lead Updated", conversation: "c-lead", shape: "bolt", color: "#215B8B", state: "idle" },
        { id: "peer2", name: "peer2", label: "Peer Two", conversation: "c-p2", shape: "spark", color: "#2E7D32", state: "working" },
      ],
    });
    await raf(); await raf();
    mo.disconnect();

    const codeOnlyBubbleAfter = document.querySelector('[data-block-id="b-m1:b0"] .agent-body');
    const leadLabel = document.querySelector('[data-block-id="b-m0:b0"] .member-ref-name')?.textContent || "";
    const histReceiptText = document.querySelector('[data-block-id="b-card:card"] .icard-receipt')?.textContent || "";

    // 4. Genuine `update_message` text edit still runs .morph-in + growHeight.
    window.SwarmChat.receive({
      type: "patch", sessionId: "B",
      upsert: [{
        id: "b-upd", ord: 200, kind: "tool", ts: 1700001200,
        tool: {
          name: "update_message", status: "done",
          msg: { message_id: "msg_20011", text: "Edited reply line 1.\n\nEdited reply line 2 grows height." },
        },
      }],
    });
    await raf();
    const editedEl = document.querySelector('[data-block-id="b-m11:b0"]');
    const editedHasMorphIn = Boolean(editedEl?.querySelector(".agent-body.morph-in"));
    const editedHasGrow = Boolean(editedEl && editedEl.getAnimations().some((a) => !a.animationName));

    // 5. nativeCover: true switch keeps scroll.isArriving() active until arrival settles,
    //    suppressing premature .bubble-pop on a trailing patch delivered mid-arrival.
    window.__swarmSent = [];
    let midArrivalPop = false;
    const ncMo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.target instanceof HTMLElement && r.target.classList.contains("bubble-pop")) midArrivalPop = true;
      }
    });
    ncMo.observe(root, { attributes: true, attributeFilter: ["class"], subtree: true });
    window.SwarmChat.receive({
      type: "setSession", sessionId: "NC", title: "NC", working: false,
      refreshing: true, nativeCover: true, items: itemsA,
    });
    window.SwarmChat.receive({
      type: "patch", sessionId: "NC",
      upsert: [{
        id: "nc-extra", ord: 999, kind: "tool", ts: 1700002000,
        tool: {
          name: "user_message", status: "done",
          msg: { ids: ["msg_999"], head_id: "msg_999", bubbles: ["Arrived while nativeCover held arrival."], last_message: true },
        },
      }],
    });
    await raf(); await raf();
    window.SwarmChat.receive({ type: "patch", sessionId: "NC", refreshing: false });
    await pollUntil(() => (window.__swarmSent || []).some((m) => m.action === "arrived" && m.sessionId === "NC"));
    ncMo.disconnect();

    return {
      sawArrivingOnReadySwitch,
      frame1Gap,
      arrivedB,
      spuriousAgentMorphs,
      spuriousReceiptMorphs,
      spuriousBubblePops,
      codeOnlyStableNode: codeOnlyBubbleBefore === codeOnlyBubbleAfter,
      leadLabel,
      histReceiptText,
      editedHasMorphIn,
      editedHasGrow,
      midArrivalPop,
    };
  });

  assert(errors.length === 0, `unexpected page errors: ${errors.join("; ")}`);
  assert(!res.sawArrivingOnReadySwitch, `ready cached chat switch must not flash #root.arriving: ${JSON.stringify(res)}`);
  assert(res.arrivedB && Math.abs(res.frame1Gap) <= 2,
    `ready cached chat switch must park at bottom on frame 1 and emit arrived: ${JSON.stringify(res)}`);
  assert(res.spuriousAgentMorphs === 0 && res.spuriousReceiptMorphs === 0 && res.spuriousBubblePops === 0,
    `trailing members/looks patches must never replay bubble/receipt animations: ${JSON.stringify(res)}`);
  assert(res.codeOnlyStableNode && res.leadLabel === "Lead Updated" && res.histReceiptText.includes("Deployed"),
    `mention labels must update silently without touching code-only bubbles or card receipts: ${JSON.stringify(res)}`);
  assert(res.editedHasMorphIn && res.editedHasGrow,
    `genuine update_message edits must still animate .morph-in + growHeight: ${JSON.stringify(res)}`);
  assert(!res.midArrivalPop,
    `nativeCover switch must suppress premature patch bubble-pop while arriving: ${JSON.stringify(res)}`);
  await page.close();
  console.log("mac switch zero white-flash and bubble stability test: PASSED");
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

