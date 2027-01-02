import path from "node:path";
import { test } from "./fixtures";
import { assert } from "./helpers";

test("tools @gate", async ({ browser, baseURL }) => {
  await runToolsTest(browser, baseURL);
});
test("environment @gate", async ({ browser, baseURL }) => {
  await runEnvironmentTest(browser, baseURL);
});
test("runtime @gate", async ({ browser, baseURL }) => {
  await runRuntimeTest(browser, baseURL);
});
test("memory page @gate", async ({ browser, baseURL }) => {
  await runMemoryPageTest(browser, baseURL);
});
test("file viewer @gate", async ({ browser, baseURL }) => {
  await runFileViewerTest(browser, baseURL);
});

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
    const cornerCheck = await page.evaluate(() => {
      const atile = document.querySelector(".atile");
      const ecard = document.querySelector(".ecard");
      const atileCS = atile ? getComputedStyle(atile) : null;
      const ecardCS = ecard ? getComputedStyle(ecard) : null;
      return {
        atileCorner: atileCS ? atileCS.getPropertyValue("corner-shape").trim() : null,
        ecardCorner: ecardCS ? ecardCS.getPropertyValue("corner-shape").trim() : null,
        atileRadius: atileCS ? atileCS.borderTopLeftRadius : null,
        ecardRadius: ecardCS ? ecardCS.borderTopLeftRadius : null,
        atileMask: atileCS ? atileCS.getPropertyValue("-webkit-mask-box-image").trim() : null,
        ecardMask: ecardCS ? ecardCS.getPropertyValue("-webkit-mask-box-image").trim() : null,
      };
    });
    assert(
      !/squircle|superellipse\(2\)/.test(cornerCheck.atileCorner || "") &&
        !/squircle|superellipse\(2\)/.test(cornerCheck.ecardCorner || ""),
      `${vp.name}: .atile and .ecard must never use CSS corner-shape squircle: ${JSON.stringify(cornerCheck)}`
    );
    assert(
      cornerCheck.atileMask && /data:image\/svg\+xml/.test(cornerCheck.atileMask) &&
        cornerCheck.ecardMask && /data:image\/svg\+xml/.test(cornerCheck.ecardMask),
      `${vp.name}: .atile and .ecard must apply corners.js UIKit SVG masks: ${JSON.stringify(cornerCheck)}`
    );
    const expectedTileRadius = vp.name === "mac" ? "12px" : "24px";
    assert(
      cornerCheck.atileRadius === expectedTileRadius && cornerCheck.ecardRadius === expectedTileRadius,
      `${vp.name}: .atile and .ecard radius must be ${expectedTileRadius}: ${JSON.stringify(cornerCheck)}`
    );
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
  const open = async (width, launch, ready = ".frow") => {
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
        if (m.op === "copy") { window.__copied = (window.__copied || []).concat([m.text]); return; }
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
          const finishWrite = () => {
            window.__memWrites = (window.__memWrites || []).concat([m.body]);
            const idx = fx.files.findIndex((f) => f.path === m.body.path);
            if (m.body.if_version && m.body.if_version !== "new" && (idx < 0 || fx.files[idx].sha !== m.body.if_version)) {
              setTimeout(() => window.Page.reply(m.id, 409, '{"error":"conflict"}'), 1);
              return;
            }
            const next = { path: m.body.path, sha: `v${window.__memWrites.length + 1}`, content: m.body.content };
            if (idx >= 0) fx.files[idx] = next; else fx.files.push(next);
            setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify({ file: next })), 1);
          };
          if (window.__holdNextMemWrite) {
            window.__holdNextMemWrite = false;
            window.__releaseMemWrite = finishWrite;
            return;
          }
          finishWrite();
          return;
        }
        const body = m.path.startsWith("/v1/memory/timeline") ? fx.timeline : m.path.startsWith("/v1/memory/files") ? { files: fx.files } : {};
        setTimeout(() => window.Page.reply(m.id, 200, JSON.stringify(body)), 1);
      } } } };
    }, fx);
    await page.goto(`${baseUrl}/pages.html`);
    await page.evaluate((launch) => window.Page.init({ page: "memory", theme: "light", platform: "mac", launch }), launch || {});
    await page.waitForSelector(ready);
    return page;
  };

  let page = await open(1060);
  const wide = await page.evaluate(() => {
    const cs = (sel) => getComputedStyle(document.querySelector(sel));
    const bodyCS = cs("body");
    return {
      top: document.querySelectorAll("#top .tday").length,
      title: document.querySelector(".tl-title").textContent,
      sub: document.querySelector(".tl-sub").textContent,
      border: cs("#detail").borderLeftWidth,
      radii: [cs("#list").borderTopLeftRadius, cs("#detail").borderTopLeftRadius, cs("#top .mcard").borderTopLeftRadius],
      macTokens: Object.fromEntries(
        ["card", "bubble", "media", "menu", "block", "tile", "row", "small", "mark"].map((k) => [
          k,
          getComputedStyle(document.documentElement).getPropertyValue(`--r-${k}`).trim(),
        ])
      ),
      rows: [...document.querySelectorAll(".frow .n")].slice(0, 9).map((n) => n.textContent),
      rowBox: [document.querySelector(".frow").getBoundingClientRect().height, getComputedStyle(document.querySelector(".frow")).columnGap],
      text: document.body.innerText,
      lightSmooth: bodyCS.webkitFontSmoothing,
      fontSynthesis: bodyCS.fontSynthesisWeight + "/" + bodyCS.fontSynthesisStyle,
      optical: bodyCS.fontOpticalSizing,
    };
  });
  assert(wide.lightSmooth === "auto", `pages light mode font-smoothing should be auto (got ${wide.lightSmooth})`);
  assert(wide.fontSynthesis === "none/none" && wide.optical === "auto", `pages typography flags: ${wide.fontSynthesis} ${wide.optical}`);
  assert(wide.top === 4, `the day strip shows every day: ${wide.top}`);
  assert(wide.title === "Today" && /^1 new, 0 changed/.test(wide.sub), `the strip starts on today: ${wide.title} ${wide.sub}`);
  assert(wide.border === "0px", `no line between the tree and the content: ${wide.border}`);
  assert(wide.radii.every((r) => r === "24px"), `the three areas are unified 24px cards: ${wide.radii}`);
  assert(
    JSON.stringify(wide.macTokens) === JSON.stringify({
      card: "24px",
      bubble: "22px",
      media: "18px",
      menu: "16px",
      block: "14px",
      tile: "12px",
      row: "10px",
      small: "8px",
      mark: "5px",
    }),
    `macOS corner tokens stay unified with iOS: ${JSON.stringify(wide.macTokens)}`
  );
  assert(wide.rowBox[0] === 28 && wide.rowBox[1] === "6px", `tree rows keep their own style (no class shared with Tools): ${wide.rowBox}`);
  assert(JSON.stringify(wide.rows) === JSON.stringify(["Changes", "AGENTS.md", "PRINCIPLES.md", ".gemini/AGENTS.md", "guide.md", "CLAUDE.md", "Preferences", "Areas", "Swarm"]), `tree order: ${wide.rows}`);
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

  // Retired Sidecar row must not appear in the Wiki tree.
  assert(await page.evaluate(() => !document.querySelector('.frow[data-v="sidecar"]')), "retired Sidecar row must be absent");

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

  // Pre-close flush (macOS Cmd+W / Shift+Cmd+W):
  // 1) Empty instruction blocks close (ok: false) and never auto-deletes.
  const emptyInstrFlush = await page.evaluate(() => window.Page.flushPendingSaves());
  assert(emptyInstrFlush.ok === false && emptyInstrFlush.pending.includes("agentix"), `empty instruction blocks close: ${JSON.stringify(emptyInstrFlush)}`);
  assert((await page.evaluate(() => window.__posts.length)) === 1, "flushPendingSaves must not POST an emptied instruction");

  // 2) Valid instruction edit flushes immediately (within 100ms, before 700ms autosave) and confirms save.
  await replaceEditorText(page, "#instrtext", "# Agentix\n\n- Flushed on close.\n");
  await page.waitForTimeout(100);
  const instrFlush = await page.evaluate(() => window.Page.flushPendingSaves());
  assert(instrFlush.ok === true && instrFlush.pending.length === 0, `instruction flush succeeds: ${JSON.stringify(instrFlush)}`);
  const postsAfterFlush = await page.evaluate(() => window.__posts);
  assert(postsAfterFlush.length === 2 && postsAfterFlush[1].body.text.includes("Flushed on close"), `instruction flush posted new text: ${JSON.stringify(postsAfterFlush)}`);

  // 3) Valid Wiki file edit flushes immediately before the 700ms timer; empty Wiki file blocks close with 0 writes.
  await page.click('.frow[data-v="areas/swarm.md"]');
  await page.waitForSelector("#mdtext");
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Flushed wiki edit\n");
  await page.waitForTimeout(100);
  const wikiFlush = await page.evaluate(() => window.Page.flushPendingSaves());
  assert(wikiFlush.ok === true && wikiFlush.pending.length === 0, `wiki file flush succeeds: ${JSON.stringify(wikiFlush)}`);
  const mwAfterFlush = await page.evaluate(() => window.__memWrites || []);
  assert(mwAfterFlush.length === 2 && mwAfterFlush[1].content.includes("Flushed wiki edit"), `wiki flush posted new content: ${JSON.stringify(mwAfterFlush)}`);

  await replaceEditorText(page, "#mdtext", "   ");
  await page.waitForTimeout(100);
  const emptyWikiFlush = await page.evaluate(() => window.Page.flushPendingSaves());
  assert(emptyWikiFlush.ok === false && emptyWikiFlush.pending.includes("areas/swarm.md"), `empty wiki file blocks close: ${JSON.stringify(emptyWikiFlush)}`);
  assert((await page.evaluate(() => (window.__memWrites || []).length)) === 2, "flushPendingSaves must not POST an emptied wiki file");

  // 4) Conflict (409) on Wiki write keeps draft and returns ok: false so the window stays open.
  await page.evaluate(() => { window.__fx.files.find((f) => f.path === "areas/swarm.md").sha = "newer-sha-elsewhere"; });
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Conflicting wiki edit\n");
  await page.waitForTimeout(100);
  const conflictFlush = await page.evaluate(() => window.Page.flushPendingSaves());
  assert(conflictFlush.ok === false && conflictFlush.pending.includes("areas/swarm.md"), `conflict blocks close: ${JSON.stringify(conflictFlush)}`);
  const conflictState = await page.evaluate(() => document.querySelector("#filesavestate")?.textContent || "");
  assert(/Changed elsewhere/i.test(conflictState), `conflict preserves error state: ${conflictState}`);

  // 5) Server error on instruction save keeps draft and returns ok: false.
  await page.click('.frow[data-v="agentix"]');
  await page.waitForSelector("#instrtext");
  await page.evaluate(() => { window.__fx.failSave = "agentix"; });
  await replaceEditorText(page, "#instrtext", "# Agentix\n\n- Failing save.\n");
  await page.waitForTimeout(100);
  const failInstrFlush = await page.evaluate(() => window.Page.flushPendingSaves());
  assert(failInstrFlush.ok === false && failInstrFlush.pending.includes("agentix"), `failed instruction save blocks close: ${JSON.stringify(failInstrFlush)}`);
  const failInstrState = await page.evaluate(() => document.querySelector("#savestate")?.textContent || "");
  assert(/disk full/i.test(failInstrState), `failed instruction save preserves error state: ${failInstrState}`);
  await page.evaluate(() => { window.__fx.failSave = null; });
  await page.click('[data-act="instr-revert"]');

  // 6) In-flight 409 conflict while user keeps typing in the same file: conflict latches, never
  // retries with the reloaded external SHA, preserves external server content + user's new draft.
  await page.click('.frow[data-v="areas/swarm.md"]');
  await page.waitForSelector("#mdtext");
  await page.click('[data-act="file-revert"]');
  await page.evaluate(() => {
    const f = window.__fx.files.find((x) => x.path === "areas/swarm.md");
    f.sha = "external-sha-2";
    f.content = "---\nname: swarm\ndescription: Agentix\n---\n- [stated] External server content\n";
    window.__holdNextMemWrite = true;
    window.__memWritesBeforeConflict = (window.__memWrites || []).length;
  });
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Old edit before 409\n");
  const conflictInFlightPromise = page.evaluate(() => window.Page.flushPendingSaves());
  await page.waitForFunction(() => typeof window.__releaseMemWrite === "function");
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Newer edit during 409\n");
  await page.evaluate(() => { const fn = window.__releaseMemWrite; window.__releaseMemWrite = null; fn(); });
  const latchedConflict = await conflictInFlightPromise;
  await page.waitForTimeout(900); // wait past 700ms autosave to ensure no silent retry overwrites external content
  const conflictCheck = await page.evaluate(() => ({
    writesAdded: (window.__memWrites || []).length - window.__memWritesBeforeConflict,
    serverContent: window.__fx.files.find((x) => x.path === "areas/swarm.md").content,
    draftText: document.querySelector("#mdtext")?.value,
    state: document.querySelector("#filesavestate")?.textContent || "",
  }));
  assert(
    latchedConflict.ok === false && latchedConflict.pending.includes("areas/swarm.md")
      && conflictCheck.writesAdded === 1
      && conflictCheck.serverContent.includes("External server content")
      && conflictCheck.draftText.includes("Newer edit during 409")
      && /Changed elsewhere/i.test(conflictCheck.state),
    `in-flight 409 conflict must latch and never overwrite external version: ${JSON.stringify({ latchedConflict, conflictCheck })}`
  );
  await page.click('[data-act="file-revert"]');

  // 7) Switching to another file and editing while first file's flush is in flight invalidates close.
  await page.evaluate(() => { window.__holdNextMemWrite = true; });
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] First file in flight\n");
  const switchFlushPromise = page.evaluate(() => window.Page.flushPendingSaves());
  await page.waitForFunction(() => typeof window.__releaseMemWrite === "function");
  await page.click('.frow[data-v="preferences.md"]');
  await page.waitForSelector("#mdtext");
  await replaceEditorText(page, "#mdtext", "---\nname: preferences\ndescription: Preferences\n---\n- [stated] Second file edited mid-close\n");
  await page.evaluate(() => { const fn = window.__releaseMemWrite; window.__releaseMemWrite = null; fn(); });
  const switchResult = await switchFlushPromise;
  assert(
    switchResult.ok === false && switchResult.pending.includes("preferences.md"),
    `editing another file during flush must cancel close: ${JSON.stringify(switchResult)}`
  );

  // 8) Control: same file, no conflict, continuing to type during flush saves both edits and allows close.
  await page.evaluate(() => { window.__holdNextMemWrite = true; });
  await replaceEditorText(page, "#mdtext", "---\nname: preferences\ndescription: Preferences\n---\n- [stated] Same file first edit\n");
  const sameFileFlushPromise = page.evaluate(() => window.Page.flushPendingSaves());
  await page.waitForFunction(() => typeof window.__releaseMemWrite === "function");
  await replaceEditorText(page, "#mdtext", "---\nname: preferences\ndescription: Preferences\n---\n- [stated] Same file second edit\n");
  await page.evaluate(() => { const fn = window.__releaseMemWrite; window.__releaseMemWrite = null; fn(); });
  const sameFileResult = await sameFileFlushPromise;
  const savedPref = await page.evaluate(() => window.__fx.files.find((x) => x.path === "preferences.md").content);
  assert(
    sameFileResult.ok === true && sameFileResult.pending.length === 0 && savedPref.includes("Same file second edit"),
    `same-file non-conflicting edit during flush saves cleanly: ${JSON.stringify({ sameFileResult, savedPref })}`
  );

  // 9) Dual-file simultaneous external modification: A's 409 reloads the file list, but B keeps
  // its original edit baseSha so B also gets 409 instead of silently overwriting remote B.
  await page.click('.frow[data-v="areas/swarm.md"]');
  await page.waitForSelector("#mdtext");
  await page.evaluate(() => {
    const a = window.__fx.files.find((x) => x.path === "areas/swarm.md");
    const b = window.__fx.files.find((x) => x.path === "preferences.md");
    a.sha = "remote-a-sha";
    a.content = "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Remote A content\n";
    b.sha = "remote-b-sha";
    b.content = "---\nname: preferences\ndescription: Preferences\n---\n- [stated] Remote B content\n";
    // Hold A's 700ms autosave write while switching to and editing B so a slow run cannot
    // reload S.files with remote-b-sha before B's draft locks its original baseSha.
    window.__holdNextMemWrite = true;
    window.__releaseMemWrite = null;
  });
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Local A edit\n");
  await page.click('.frow[data-v="preferences.md"]');
  await page.waitForSelector("#mdtext");
  await replaceEditorText(page, "#mdtext", "---\nname: preferences\ndescription: Preferences\n---\n- [stated] Local B edit\n");
  const dualFlush = await page.evaluate(() => {
    window.__holdNextMemWrite = false;
    const fn = window.__releaseMemWrite;
    window.__releaseMemWrite = null;
    if (fn) fn();
    return window.Page.flushPendingSaves();
  });
  await page.waitForTimeout(900); // verify B's autosave timer does not retry with reloaded remote-b-sha
  const dualState = await page.evaluate(() => ({
    aContent: window.__fx.files.find((x) => x.path === "areas/swarm.md").content,
    bContent: window.__fx.files.find((x) => x.path === "preferences.md").content,
  }));
  assert(
    dualFlush.ok === false
      && dualFlush.pending.includes("areas/swarm.md")
      && dualFlush.pending.includes("preferences.md")
      && dualState.aContent.includes("Remote A content")
      && dualState.bContent.includes("Remote B content"),
    `dual-file conflict must reject both without overwriting B: ${JSON.stringify({ dualFlush, dualState })}`
  );
  await page.click('[data-act="file-revert"]');
  await page.click('.frow[data-v="areas/swarm.md"]');
  await page.waitForSelector("#mdtext");
  await page.click('[data-act="file-revert"]');

  // 10) Externally deleted/moved file: 409 reload removes it from S.files, but the local draft
  // stays accessible in the sidebar and detail view with Copy + Discard recovery actions.
  await page.evaluate(() => {
    window.__copied = [];
    window.__fx.files = window.__fx.files.filter((x) => x.path !== "areas/swarm.md");
  });
  await replaceEditorText(page, "#mdtext", "---\nname: swarm\ndescription: Agentix\n---\n- [stated] Draft for externally deleted file\n");
  const delFlush = await page.evaluate(() => window.Page.flushPendingSaves());
  const delView = await page.evaluate(() => ({
    editorText: document.querySelector("#mdtext")?.value || "",
    hasCopy: !!document.querySelector('[data-act="file-copy-draft"]'),
    hasDiscard: !!document.querySelector('[data-act="file-revert"]'),
    state: document.querySelector("#filesavestate")?.textContent || "",
    sidebarRow: !!document.querySelector('.frow[data-v="areas/swarm.md"]'),
  }));
  assert(
    delFlush.ok === false && delFlush.pending.includes("areas/swarm.md")
      && delView.editorText.includes("Draft for externally deleted file")
      && delView.hasCopy && delView.hasDiscard && delView.sidebarRow
      && /Deleted elsewhere/i.test(delView.state),
    `deleted file draft must remain recoverable with Copy and Discard: ${JSON.stringify({ delFlush, delView })}`
  );
  // Can navigate away to another file and return via the sidebar row to copy/discard the draft.
  await page.click('.frow[data-v="preferences.md"]');
  await page.waitForSelector("#mdtext");
  await page.click('.frow[data-v="areas/swarm.md"]');
  await page.waitForSelector('[data-act="file-copy-draft"]');
  await page.click('[data-act="file-copy-draft"]');
  const copied = await page.evaluate(() => window.__copied || []);
  assert(copied.some((t) => t.includes("Draft for externally deleted file")), `copy button copied deleted draft: ${JSON.stringify(copied)}`);
  await page.click('[data-act="file-revert"]');
  const afterDiscard = await page.evaluate(() => window.Page.flushPendingSaves());
  assert(
    afterDiscard.ok === true && afterDiscard.pending.length === 0,
    `discarding deleted file draft unblocks close: ${JSON.stringify(afterDiscard)}`
  );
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
  // A direct file launch hides the tree after the push animation. Check
  // its rows on the way back, when the reader can actually see them.
  page = await open(390, { file: "areas/swarm.md" }, "body.pushed #detail #mdtext.cm-content");
  const narrow = await page.evaluate(() => ({
    top: getComputedStyle(document.querySelector("#top")).display,
    strip: !!document.querySelector("#list .dstrip"),
    pushed: document.body.classList.contains("pushed"),
    hasEditor: !!document.querySelector("#detail #mdtext.cm-content"),
    newLines: document.querySelectorAll("#detail #mdtext .mline.ln-new").length,
  }));
  assert(narrow.top === "none" && narrow.strip && narrow.pushed && narrow.hasEditor && narrow.newLines === 1, `narrow layout: ${JSON.stringify(narrow)}`);
  await page.evaluate(() => window.Page.command("back"));
  await page.waitForSelector("body:not(.pushed) .frow");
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
  const mdCheck = await page.evaluate(() => {
    const doc = document.querySelector(".fv-md-article");
    const docCS = doc ? getComputedStyle(doc) : null;
    return {
      h1: document.querySelector(".fv-md-article h1")?.textContent?.trim(),
      hasTable: Boolean(document.querySelector(".fv-md-article table")),
      attachmentLabel: document.querySelector(".fv-tag-accent")?.textContent?.trim(),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      docTextWrap: docCS?.textWrap || null,
      state: window.SwarmFileView.getState(),
    };
  });
  if (mdCheck.h1 !== "Rubric Title" || !mdCheck.hasTable || mdCheck.attachmentLabel !== "Imported attachment" || mdCheck.overflow || mdCheck.state.mode !== "preview" || mdCheck.docTextWrap !== "pretty") {
    throw new Error(`fileviewer markdown preview failed: ${JSON.stringify(mdCheck)}`);
  }

  // Find bar and outline overlays carry native .glass surface class.
  await page.evaluate(() => {
    window.SwarmChat.fileCommand({ command: "find" });
    window.SwarmChat.fileCommand({ command: "toc" });
  });
  const fvGlass = await page.evaluate(() => ({
    findGlass: document.getElementById("fv-find-bar")?.classList.contains("glass"),
    tocGlass: document.getElementById("fv-toc-card")?.classList.contains("glass"),
  }));
  if (!fvGlass.findGlass || !fvGlass.tocGlass) {
    throw new Error(`fileviewer overlays should use .glass: ${JSON.stringify(fvGlass)}`);
  }
  await page.evaluate(() => {
    window.SwarmChat.fileCommand({ command: "closeFind" });
    window.SwarmChat.fileCommand({ command: "toc" });
  });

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

