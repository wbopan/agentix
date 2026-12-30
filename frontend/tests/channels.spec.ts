import path from "node:path";
import { test } from "./fixtures";
import { assert } from "./helpers";

test("channels @gate", async ({ browser, baseURL }, testInfo) => {
  await runChannelsTest(browser, baseURL, testInfo.outputDir);
});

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
    { seq: 4, channel: "alpha", sender: "agent-0", to: ["agent-1"], title: "a1", cite: "<annotations>\n[1] text (Chat)\nQuote: Disallow circular citations\nNote: Allow chain forwarding\n</annotations>", text: "@agent-1 go", ts: now - 4000 },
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
  const blurCheck = await page.evaluate(() => {
    window.Page.setWindowActive(false);
    const blurred = document.documentElement.classList.contains("window-blurred");
    window.Page.setWindowActive(true);
    const active = !document.documentElement.classList.contains("window-blurred");
    return { blurred, active };
  });
  assert(blurCheck.blurred && blurCheck.active, `channels: setWindowActive toggles html.window-blurred: ${JSON.stringify(blurCheck)}`);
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
  const citeRender = await page.evaluate(() => {
    const el = document.querySelector('.post[data-seq="4"] .post-cite');
    const bq = el?.querySelector("blockquote");
    return { text: el?.textContent || "", bq: bq?.textContent || "" };
  });
  assert(!citeRender.text.includes("<annotations>") && citeRender.bq.includes("Disallow circular citations") && citeRender.text.includes("Allow chain forwarding"),
    `channels: .post-cite renders <annotations> as blockquote + note without raw tags: ${JSON.stringify(citeRender)}`);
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

