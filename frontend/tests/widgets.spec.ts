// Unit & Playwright rendering regressions for request_decision, card_design layouts,
// declarative <ui-card> widgets, and sandboxed visualize HTML/SVG widgets.
import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { assert } from "./helpers";
import { parseUiAction, parseUiCard, parseUiInlineText } from "../src/chat/ui-card-parser";
import { buildWidgetSandboxedHtml, widgetThemeVars } from "../src/chat/widget-sandbox";

const SHOTS_DIR = process.env.WIDGET_SHOTS_DIR || "";

test("ui-card parser and widget sandbox unit checks @gate", () => {
  // 1. Valid multi-tag document (both explicit and self-closing, case-insensitive attrs, bare flags)
  const sample = `
    <ui-card accent="d2" fallback="Release ready">
      <ui-header title="Release **v2.4**" sub="Staging checks" badge="Ready" tone="positive"></ui-header>
      <ui-chart kind="bars" max="100" mark="80" markLabel="SLO">
        <ui-point value="72" label="Mon"></ui-point>
        <ui-point value="94" label="Tue" show="94%" now="true"></ui-point>
      </ui-chart>
      <ui-divider/>
      <ui-actions>
        <ui-button kind="primary" action="copy: REL-204">Copy ID</ui-button>
      </ui-actions>
    </ui-card>
  `;
  const parsed = parseUiCard(sample);
  assert(parsed.root !== null && parsed.root.tag === "ui-card", "expected parsed ui-card root");
  assert(parsed.root!.attrs.accent === "d2", `accent mismatch: ${parsed.root!.attrs.accent}`);
  assert(parsed.root!.children.length === 4, `expected 4 children, got ${parsed.root!.children.length}`);
  assert(parsed.root!.children[1].attrs.marklabel === "SLO", "camelCase attr should normalize to lowercase");

  // 2. XSS / disallowed tags and attributes stripped
  const hostile = `
    <ui-card accent="d1" onclick="alert(1)" style="background:red">
      <script>window.__pwned = true;</script>
      <style>body { display:none; }</style>
      <img src="x" onerror="alert(2)">
      <ui-header title="Safe &lt;script&gt;" href="javascript:alert(3)" onmouseover="alert(4)"></ui-header>
      <ui-actions>
        <ui-button kind="primary" action="javascript:alert(5)">Bad</ui-button>
        <ui-button kind="secondary" action="copy: OK-123">Good</ui-button>
      </ui-actions>
    </ui-card>
  `;
  const clean = parseUiCard(hostile);
  assert(clean.root !== null, "hostile ui-card should parse safely with stripped elements");
  assert(!("onclick" in clean.root!.attrs) && !("style" in clean.root!.attrs), "event/style attrs must be stripped");
  assert(clean.root!.children.every((c) => c.tag.startsWith("ui-")), "non-ui-* tags must be stripped");
  assert(clean.root!.children[0].attrs.title === "Safe <script>", "XML entities decoded safely as data");
  assert(!("href" in clean.root!.children[0].attrs) && !("onmouseover" in clean.root!.children[0].attrs), "href/on* stripped");
  const badAct = parseUiAction(clean.root!.children[1].children[0].attrs.action);
  const goodAct = parseUiAction(clean.root!.children[1].children[1].attrs.action);
  assert(badAct === null, "javascript: action must be rejected");
  assert(goodAct?.kind === "copy" && goodAct.value === "OK-123", "valid copy action parsed");

  // 3. Variable substitution, fixed press IDs, and post-substitution URL/entity rejection
  const subAct = parseUiAction("prompt: Book $slot with $items", { slot: "11:00 AM", items: "a,b" });
  assert(subAct?.kind === "prompt" && subAct.value === "Book 11:00 AM with a,b", `unexpected substitution: ${JSON.stringify(subAct)}`);
  assert(parseUiAction("press: snooze_tls")?.value === "snooze_tls", "valid fixed press id accepted");
  assert(parseUiAction("press: book $slot", { slot: "m10" }) === null, "press must reject $var / spaces");
  assert(parseUiAction("press: javascript&colon;alert(1)") === null, "HTML entity bypass in press rejected");
  assert(parseUiAction("prompt: Visit $url", { url: "https://evil.example" }) === null, "post-substitution URL in prompt rejected");
  assert(parseUiAction("prompt: Run $cmd", { cmd: "javascript:alert(1)" }) === null, "post-substitution scheme in prompt rejected");
  assert(parseUiAction("copy: java\tscript:alert(1)") === null, "control char split scheme in copy rejected");
  const segs = parseUiInlineText("**Why:** faster\\nnext line\\\\tail");
  assert(
    segs.length === 4 && segs[0].kind === "bold" && segs[0].text === "Why:" && segs[2].kind === "br" && segs[3].kind === "text" && segs[3].text === "next line\\tail",
    `unexpected inline segments: ${JSON.stringify(segs)}`,
  );

  // 4. Empty / invalid root rejected
  assert(parseUiCard("").root === null, "empty string rejected");
  assert(parseUiCard("<div>hello</div>").root === null, "non-ui-card root rejected");

  // 5. Sandboxed widget HTML includes strict CSP + light/dark semantic variables
  const lightVars = widgetThemeVars("light", "mac");
  const darkVars = widgetThemeVars("dark", "mac");
  assert(lightVars["--text-primary"] !== darkVars["--text-primary"], "light/dark text tokens must differ");
  assert(Boolean(lightVars["--surface-1"] && lightVars["--border"] && lightVars["--accent"]), "core tokens present");
  const doc = buildWidgetSandboxedHtml("<svg viewBox='0 0 680 120'></svg>", { theme: "dark", platform: "mac", embedId: "wid-1" });
  assert(doc.includes("connect-src 'none'") && doc.includes("frame-src 'none'"), "CSP must block connect/frame");
  assert(doc.includes('data-mode="dark"') && doc.includes("window.sendPrompt="), "dark mode and sendPrompt bridge injected");
});

async function setupChatPage(page: import("@playwright/test").Page, theme: "light" | "dark", platform: "mac" | "ios" = "mac") {
  await page.addInitScript(() => {
    (window as unknown as { __posted: unknown[]; webkit: unknown }).__posted = [];
    (window as unknown as { webkit: unknown }).webkit = {
      messageHandlers: {
        swarm: {
          postMessage(m: unknown) {
            (window as unknown as { __posted: unknown[] }).__posted.push(m);
          },
        },
      },
    };
  });
  await page.setViewportSize(platform === "mac" ? { width: 880, height: 900 } : { width: 412, height: 860 });
  await page.goto("/index.html?demo=none", { waitUntil: "load" });
  await page.evaluate(({ theme, platform }) => {
    window.SwarmChat.receive({ type: "init", platform, lang: "en", theme, hardwareKeyboard: platform === "mac" });
    window.SwarmChat.receive({ type: "inset", top: 16, bottom: 20, topFade: false });
  }, { theme, platform });
}

test("request_decision and card_design layouts render, dedupe section, and emit receipt @gate", async ({ page }) => {
  await setupChatPage(page, "light", "mac");
  const nowSec = Math.floor(Date.now() / 1000);

  await page.evaluate((ts) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "wid-dec-1",
      state: "idle",
      working: false,
      hasOlder: false,
      look: { shape: "spark", color: "#007aff" },
      members: [],
      items: [
        {
          id: "dec-1",
          ord: 1,
          kind: "tool",
          ts: ts - 60,
          tool: {
            name: "user_message",
            status: "done",
            msg: {
              ids: ["msg_10"],
              head_id: "msg_10",
              bubbles: ["Which rollout strategy should we use for v2.4?"],
              card: {
                blocks: [
                  { type: "section", text: "You asked to ship v2.4 with minimal downtime." },
                  { type: "section", text: "Which rollout strategy should we use for v2.4?" },
                  { type: "context", text: "Canary catches regressions on 5% traffic before full rollout." },
                ],
              },
              card_design: {
                layout: "decision",
                date: "2026-12-30",
                answers_heading: "Rollout options",
                pick_button_id: "opt_canary",
                options: [
                  {
                    id: "opt_canary",
                    label: "5% canary for 2 hours",
                    consequence: "Slows full rollout by 2 hours, limits blast radius to 5%.",
                    notes: [{ kind: "pro", text: "Auto-rollback on 5xx spike" }],
                  },
                  {
                    id: "opt_bluegreen",
                    label: "Instant blue-green cutover",
                    consequence: "Fastest switch, requires warm standby capacity.",
                    notes: [{ kind: "warn", text: "Doubles peak memory briefly" }],
                  },
                ],
              },
              last_message: false,
            },
          },
        },
        {
          id: "chips-1",
          ord: 2,
          kind: "tool",
          ts: ts - 40,
          tool: {
            name: "user_message",
            status: "done",
            msg: {
              ids: ["msg_11"],
              head_id: "msg_11",
              bubbles: ["Pick a meeting slot"],
              card: { blocks: [{ type: "header", text: "Pick a meeting slot" }] },
              card_design: {
                answers: "chips",
                answers_heading: "Tuesday slots",
                pick_button_id: "slot_11",
                options: [
                  { id: "slot_10", label: "10:00 AM", line: "Alex is tight after 10:30" },
                  { id: "slot_11", label: "11:00 AM", line: "Everyone is free for 45 min" },
                  { id: "slot_14", label: "2:00 PM", line: "Overlaps office hours" },
                ],
              },
              last_message: false,
            },
          },
        },
        {
          id: "step-1",
          ord: 3,
          kind: "tool",
          ts: ts - 20,
          tool: {
            name: "user_message",
            status: "done",
            msg: {
              ids: ["msg_12"],
              head_id: "msg_12",
              bubbles: ["Resolve calendar clash"],
              card: { blocks: [{ type: "header", text: "Resolve calendar clash" }] },
              card_design: {
                answers: "one_by_one",
                pick_button_id: "fix_1",
                options: [
                  { id: "fix_1", label: "Move 1:1 to 3:30 PM", line: "Both attendees free at 3:30 PM" },
                  { id: "fix_2", label: "Decline vendor sync", line: "Optional invite with no agenda" },
                ],
              },
              last_message: false,
            },
          },
        },
        {
          id: "btns-1",
          ord: 4,
          kind: "tool",
          ts: ts - 10,
          tool: {
            name: "user_message",
            status: "done",
            msg: {
              ids: ["msg_13"],
              head_id: "msg_13",
              bubbles: ["Archive old branches?"],
              card: { blocks: [{ type: "header", text: "Archive old branches?" }] },
              card_design: {
                answers: "buttons",
                pick_button_id: "yes_archive",
                options: [
                  { id: "keep", label: "Keep branches" },
                  { id: "yes_archive", label: "Archive 6 branches" },
                ],
              },
              last_message: true,
            },
          },
        },
      ],
    });
  }, nowSec);

  await page.waitForSelector('.icard[data-card-msg="msg_10"]');

  const initial = await page.evaluate(() => {
    const dec = document.querySelector('.icard[data-card-msg="msg_10"]');
    return {
      agentBubbles: document.querySelectorAll('[data-block-type="agent"]').length,
      decKeys: dec ? [...dec.querySelectorAll(".icard-decision-key")].map((el) => el.textContent?.trim()) : [],
      recPills: dec ? dec.querySelectorAll(".icard-rec-pill").length : 0,
      conseqs: dec ? dec.querySelectorAll(".icard-radio-conseq").length : 0,
      dateText: dec?.querySelector(".icard-date-eyebrow")?.textContent?.trim() || "",
      chipsCount: document.querySelectorAll('.icard[data-card-msg="msg_11"] .icard-chip-opt').length,
      stepperCount: document.querySelector('.icard[data-card-msg="msg_12"] .icard-step-count')?.textContent?.trim() || "",
      directBtns: document.querySelectorAll('.icard[data-card-msg="msg_13"] .icard-btn').length,
    };
  });

  assert(initial.agentBubbles === 0, `decision section and card headers should dedupe bubbles, got ${initial.agentBubbles}`);
  assert(initial.decKeys.join(",") === "A,B", `expected A,B keys, got ${initial.decKeys.join(",")}`);
  assert(initial.recPills === 1 && initial.conseqs === 2, `expected 1 recommended pill and 2 consequences: ${JSON.stringify(initial)}`);
  assert(initial.dateText === "2026-12-30", `date eyebrow missing: ${initial.dateText}`);
  assert(initial.chipsCount === 3, `expected 3 chip options, got ${initial.chipsCount}`);
  assert(initial.stepperCount === "1 / 2", `expected 1 / 2 stepper, got ${initial.stepperCount}`);
  assert(initial.directBtns === 2, `expected 2 direct buttons, got ${initial.directBtns}`);

  if (SHOTS_DIR) {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS_DIR, "01-decisions-light.png"), fullPage: true });
  }

  // Switch option B on decision card and confirm -> posts action_id and shows receipt
  await page.click('.icard[data-card-msg="msg_10"] .icard-radio[data-icard-choice-id="opt_bluegreen"]');
  await page.click('.icard[data-card-msg="msg_10"] .icard-btn.primary');

  // Advance stepper on one_by_one card
  await page.click('.icard[data-card-msg="msg_12"] .icard-step-btn[aria-label="Next option"]');

  const after = await page.evaluate(() => {
    const sent = ((window as unknown as { __posted: { action?: string; text?: string }[] }).__posted || [])
      .filter((m) => m.action === "send")
      .map((m) => m.text || "");
    return {
      sent,
      receipt: document.querySelector('.icard[data-card-msg="msg_10"] .icard-receipt')?.textContent?.trim() || "",
      stepCount: document.querySelector('.icard[data-card-msg="msg_12"] .icard-step-count')?.textContent?.trim() || "",
    };
  });

  assert(
    after.sent.some((t) => t.includes('action_id: opt_bluegreen') && t.includes('on card msg_10')),
    `expected decision send payload, got ${JSON.stringify(after.sent)}`,
  );
  assert(after.receipt.includes("Instant blue-green cutover"), `expected receipt label, got ${after.receipt}`);
  assert(after.stepCount === "2 / 2", `expected stepper to advance to 2 / 2, got ${after.stepCount}`);
});

test("declarative ui-card renders full tag set, interactive actions, and blocks XSS in light & dark @gate", async ({ page }) => {
  await setupChatPage(page, "light", "mac");
  const nowSec = Math.floor(Date.now() / 1000);

  const card1 = `<ui-card accent="d1" fallback="$248 spent this week">
    <ui-topline value="$248" label="This week, Mon to Fri" delta="$32 less than last week" tone="positive"></ui-topline>
    <ui-chart kind="bars" size="md" mark="70" markLabel="Daily cap">
      <ui-point value="62" label="Mon"></ui-point>
      <ui-point value="44" label="Tue"></ui-point>
      <ui-point value="18" label="Wed"></ui-point>
      <ui-point value="76" label="Thu"></ui-point>
      <ui-point value="48" label="Fri" show="$48" now="true"></ui-point>
    </ui-chart>
    <ui-list divider="none">
      <ui-kv label="Groceries" value="$112"></ui-kv>
      <ui-kv label="Dining" value="$84"></ui-kv>
      <ui-total label="Total" value="$248"></ui-total>
    </ui-list>
  </ui-card>`;

  const card2 = `<ui-card accent="d7" fallback="18 of 25 km logged this week">
    <ui-header title="On track this week" sub="Half-marathon block" icon="bolt" badge="Week 4" tone="accent"></ui-header>
    <ui-goal value="18 of 25 km" amount="18" max="25" mark="20" sub="7 km left"></ui-goal>
    <ui-days>
      <ui-day label="Mon" dot="fill" value="5 km"></ui-day>
      <ui-day label="Tue" dot="fill" value="6 km"></ui-day>
      <ui-day label="Wed" dot="off" value="0 km"></ui-day>
      <ui-day label="Thu" dot="fill" value="7 km"></ui-day>
      <ui-day label="Fri" dot="outline" value="4 km" now="true"></ui-day>
    </ui-days>
    <ui-timeline>
      <ui-event title="Base phase" state="done" time="Weeks 1-3"></ui-event>
      <ui-event title="Tempo build" state="now" sub="Threshold intervals" time="Week 4"></ui-event>
      <ui-event title="Taper" state="next" time="Week 9"></ui-event>
    </ui-timeline>
  </ui-card>`;

  const card3 = `<ui-card accent="d2" fallback="Flight SFO to YVR and model matchup">
    <ui-route from="SFO" to="YVR" fromSub="2:40 PM" toSub="5:05 PM" note="2h 25m" icon="plane"></ui-route>
    <ui-tear></ui-tear>
    <ui-meter kind="bar" size="lg" label="Split">
      <ui-seg value="20" tone="faint"></ui-seg>
      <ui-seg value="60" tone="accent"></ui-seg>
      <ui-seg value="20" tone="positive"></ui-seg>
    </ui-meter>
    <ui-versus home="Model A" away="Model B" score="74 - 69" note="Pass %" homeTone="accent" homeSub="148/200" awaySub="138/200"></ui-versus>
    <ui-group label="Follow-up window" name="win">
      <ui-option value="today">Today</ui-option>
      <ui-option value="tomorrow" selected="true">Tomorrow</ui-option>
    </ui-group>
    <ui-actions>
      <ui-button kind="secondary" action="copy: GATE-B27">Copy gate</ui-button>
      <ui-button kind="primary" action="prompt: Send flight summary for $win">Send summary</ui-button>
    </ui-actions>
  </ui-card>`;

  const xssCard = `<ui-card accent="d5" onclick="window.__xss=1" fallback="Safe fallback">
    <script>window.__xss=2;</script>
    <img src="x" onerror="window.__xss=3">
    <ui-header title="Clean &lt;img onerror=alert(1)&gt;" sub="XSS test"></ui-header>
    <ui-score value="88" max="100" caption="Safety score"></ui-score>
  </ui-card>`;

  const brokenCard = `<not-a-card>broken</not-a-card>`;

  await page.evaluate(({ ts, card1, card2, card3, xssCard, brokenCard }) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "wid-uic-1",
      state: "idle",
      working: false,
      hasOlder: false,
      look: { shape: "spark", color: "#007aff" },
      members: [],
      items: [
        { id: "u1", ord: 1, kind: "tool", ts: ts - 50, tool: { name: "user_message", status: "done", msg: { ids: ["msg_20"], head_id: "msg_20", bubbles: ["$248 spent this week"], widget: { type: "ui-card", widget_code: card1 }, last_message: false } } },
        { id: "u2", ord: 2, kind: "tool", ts: ts - 40, tool: { name: "user_message", status: "done", msg: { ids: ["msg_21"], head_id: "msg_21", bubbles: ["18 of 25 km logged"], widget: { type: "ui-card", widget_code: card2 }, last_message: false } } },
        { id: "u3", ord: 3, kind: "tool", ts: ts - 30, tool: { name: "user_message", status: "done", msg: { ids: ["msg_22"], head_id: "msg_22", bubbles: ["Flight pass"], widget: { type: "ui-card", widget_code: card3 }, last_message: false } } },
        { id: "u4", ord: 4, kind: "tool", ts: ts - 20, tool: { name: "user_message", status: "done", msg: { ids: ["msg_23"], head_id: "msg_23", bubbles: ["Safe fallback"], widget: { type: "ui-card", widget_code: xssCard }, last_message: false } } },
        { id: "u5", ord: 5, kind: "tool", ts: ts - 10, tool: { name: "user_message", status: "done", msg: { ids: ["msg_24"], head_id: "msg_24", bubbles: ["Fallback bubble text"], widget: { type: "ui-card", widget_code: brokenCard }, last_message: true } } },
      ],
    });
  }, { ts: nowSec, card1, card2, card3, xssCard, brokenCard });

  await page.waitForSelector('.uic-card[data-widget-msg="msg_20"]');

  const audit = await page.evaluate(() => ({
    uiCards: document.querySelectorAll(".uic-card").length,
    bars: document.querySelectorAll(".uic-bar-col").length,
    days: document.querySelectorAll(".uic-day").length,
    events: document.querySelectorAll(".uic-event").length,
    routes: document.querySelectorAll(".uic-route").length,
    versus: document.querySelectorAll(".uic-versus").length,
    scores: document.querySelectorAll(".uic-score").length,
    segs: document.querySelectorAll(".uic-seg").length,
    fallbackText: document.querySelector('[data-block-id="u5:widget"] .agent-body')?.textContent?.trim() || "",
    xssFlag: (window as unknown as { __xss?: unknown }).__xss,
    escapedTitle: document.querySelector('.uic-card[data-widget-msg="msg_23"] .uic-title')?.textContent?.trim() || "",
    thuAboveCap: (() => {
      const card = document.querySelector('.uic-card[data-widget-msg="msg_20"]');
      const mark = card?.querySelector(".uic-bars-mark")?.getBoundingClientRect();
      const thuBar = card?.querySelectorAll(".uic-bar-fill")[3]?.getBoundingClientRect();
      return Boolean(mark && thuBar && thuBar.top < mark.top);
    })(),
  }));

  assert(audit.uiCards === 4, `expected 4 valid ui-cards, got ${audit.uiCards}`);
  assert(audit.bars === 5 && audit.days === 5 && audit.events === 3, `missing child elements: ${JSON.stringify(audit)}`);
  assert(audit.routes === 1 && audit.versus === 1 && audit.scores === 1 && audit.segs === 3, `missing components: ${JSON.stringify(audit)}`);
  assert(audit.thuAboveCap, "Thu (76) bar must rise above Daily cap (70) mark line");
  assert(audit.fallbackText === "Fallback bubble text", `broken ui-card should render fallback text, got "${audit.fallbackText}"`);
  assert(audit.xssFlag === undefined, `XSS executed: ${String(audit.xssFlag)}`);
  assert(audit.escapedTitle === "Clean <img onerror=alert(1)>", `expected escaped title text, got "${audit.escapedTitle}"`);

  if (SHOTS_DIR) {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS_DIR, "02-ui-cards-light.png"), fullPage: true });
    await page.evaluate(() => window.SwarmChat.receive({ type: "setTheme", theme: "dark" }));
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(SHOTS_DIR, "03-ui-cards-dark.png"), fullPage: true });
    await page.evaluate(() => window.SwarmChat.receive({ type: "setTheme", theme: "light" }));
  }

  // Test copy button & prompt confirmation with $win substitution
  await page.click('.uic-card[data-widget-msg="msg_22"] .uic-btn.kind-secondary');
  await page.click('.uic-card[data-widget-msg="msg_22"] .uic-chip:has-text("Today")');
  await page.click('.uic-card[data-widget-msg="msg_22"] .uic-btn.kind-primary');
  await page.waitForSelector('.uic-card[data-widget-msg="msg_22"] .widget-confirm');
  const confirmText = await page.locator('.uic-card[data-widget-msg="msg_22"] .widget-confirm-text').textContent();
  assert(confirmText?.trim() === "Send flight summary for today", `expected substituted prompt, got "${confirmText}"`);
  await page.click('.uic-card[data-widget-msg="msg_22"] .widget-confirm-btn.primary');

  const posted = await page.evaluate(() => (window as unknown as { __posted: { action?: string; text?: string }[] }).__posted);
  assert(posted.some((m) => m.action === "copyText" && m.text === "GATE-B27"), `copyText missing: ${JSON.stringify(posted)}`);
  assert(posted.some((m) => m.action === "send" && m.text === "Send flight summary for today"), `sendPrompt missing: ${JSON.stringify(posted)}`);
});

test("sandboxed visualize HTML/SVG widgets inject theme tokens, auto-size, and gate sendPrompt @gate", async ({ page }) => {
  await setupChatPage(page, "light", "mac");
  const nowSec = Math.floor(Date.now() / 1000);

  const svgWidget = `<svg width="100%" viewBox="0 0 680 156" role="img">
    <title>Request pipeline</title>
    <desc>Three stages from client to worker</desc>
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </marker>
    </defs>
    <g class="node c-gray" id="node-client" onclick="sendPrompt('Inspect client auth')">
      <rect x="30" y="42" width="164" height="64" rx="8" stroke-width="0.5"/>
      <text class="th" x="112" y="66" text-anchor="middle" dominant-baseline="central">Client</text>
      <text class="ts" x="112" y="88" text-anchor="middle" dominant-baseline="central">HTTPS request</text>
    </g>
    <line x1="194" y1="74" x2="254" y2="74" class="arr" marker-end="url(#arrow)"/>
    <g class="node c-blue" id="node-router" onclick="sendPrompt('Inspect edge router')">
      <rect x="258" y="42" width="164" height="64" rx="8" stroke-width="0.5"/>
      <text class="th" x="340" y="66" text-anchor="middle" dominant-baseline="central">Edge router</text>
      <text class="ts" x="340" y="88" text-anchor="middle" dominant-baseline="central">Auth + rate limit</text>
    </g>
    <line x1="422" y1="74" x2="482" y2="74" class="arr" marker-end="url(#arrow)"/>
    <g class="node c-teal" id="node-worker" onclick="sendPrompt('Inspect worker pool')">
      <rect x="486" y="42" width="164" height="64" rx="8" stroke-width="0.5"/>
      <text class="th" x="568" y="66" text-anchor="middle" dominant-baseline="central">Worker pool</text>
      <text class="ts" x="568" y="88" text-anchor="middle" dominant-baseline="central">Sandboxed tasks</text>
    </g>
  </svg>`;

  const htmlWidget = `<div style="display:flex;flex-direction:column;gap:12px;">
    <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;">
      <div style="background:var(--bg-neutral);border-radius:var(--radius);padding:10px 12px;">
        <div style="font-size:12px;color:var(--text-secondary);">Projected</div>
        <div id="val" style="font-size:22px;font-weight:500;">$16,289</div>
      </div>
      <div style="background:var(--bg-neutral);border-radius:var(--radius);padding:10px 12px;">
        <div style="font-size:12px;color:var(--text-secondary);">Status</div>
        <div id="mode-readout" style="font-size:14px;font-weight:500;color:var(--text-accent);">ready</div>
      </div>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
      <span id="isolation-check" style="font-size:12px;color:var(--text-muted);">checking</span>
      <button id="ask-btn" type="button" onclick="sendPrompt('Explain the 10-year projection')">Ask follow-up</button>
    </div>
  </div>
  <script>
    window.sendPrompt('unsolicited-attack-must-be-blocked');
    let isolated = false;
    try { void window.parent.document.title; } catch (_) { isolated = true; }
    document.getElementById('isolation-check').textContent = isolated ? 'sandboxed' : 'leaked';
    function syncMode() {
      document.getElementById('mode-readout').textContent = document.documentElement.dataset.mode + ':' + getComputedStyle(document.documentElement).getPropertyValue('--text-primary').trim();
    }
    window.addEventListener('themechange', syncMode);
    syncMode();
  </script>`;

  await page.evaluate(({ ts, svgWidget, htmlWidget }) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: "wid-vis-1",
      state: "idle",
      working: false,
      hasOlder: false,
      look: { shape: "spark", color: "#007aff" },
      members: [],
      items: [
        { id: "v1", ord: 1, kind: "tool", ts: ts - 20, tool: { name: "user_message", status: "done", msg: { ids: ["msg_30"], head_id: "msg_30", bubbles: ["Pipeline diagram"], widget: { type: "visualize", title: "Pipeline", widget_code: svgWidget }, last_message: false } } },
        { id: "v2", ord: 2, kind: "tool", ts: ts - 10, tool: { name: "user_message", status: "done", msg: { ids: ["msg_31"], head_id: "msg_31", bubbles: ["Growth calculator"], widget: { type: "visualize", title: "Calculator", widget_code: htmlWidget }, last_message: true } } },
      ],
    });
  }, { ts: nowSec, svgWidget, htmlWidget });

  await page.waitForSelector('.widget-vis[data-widget-msg="msg_31"] iframe');
  const htmlFrame = page.frameLocator('.widget-vis[data-widget-msg="msg_31"] iframe');
  await htmlFrame.locator("#isolation-check").waitFor({ state: "visible" });

  // Verify iframe isolation, auto-sizing, light mode vars, and that unsolicited sendPrompt was blocked
  await page.waitForFunction(() => {
    const f = document.querySelector<HTMLIFrameElement>('.widget-vis[data-widget-msg="msg_30"] iframe');
    return Boolean(f && parseInt(f.style.height || "0", 10) >= 130);
  });

  const isoText = await htmlFrame.locator("#isolation-check").textContent();
  const lightModeText = await htmlFrame.locator("#mode-readout").textContent();
  const preConfirmCount = await page.locator(".widget-confirm").count();
  assert(isoText === "sandboxed", `iframe must be origin-isolated from parent, got "${isoText}"`);
  assert(lightModeText?.startsWith("light:#"), `expected light theme vars, got "${lightModeText}"`);
  assert(preConfirmCount === 0, `unsolicited sendPrompt on load must be blocked, saw ${preConfirmCount} confirm bars`);

  if (SHOTS_DIR) {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS_DIR, "04-visualize-light.png"), fullPage: true });
  }

  // Live dark theme toggle propagates into sandboxed iframe
  await page.evaluate(() => window.SwarmChat.receive({ type: "setTheme", theme: "dark" }));
  await htmlFrame.locator("#mode-readout").waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const frames = document.querySelectorAll("iframe.widget-vis-frame");
    return frames.length === 2;
  });
  const darkModeText = await htmlFrame.locator("#mode-readout").textContent();
  assert(darkModeText?.startsWith("dark:#"), `expected dark theme vars after toggle, got "${darkModeText}"`);

  if (SHOTS_DIR) {
    await page.screenshot({ path: path.join(SHOTS_DIR, "05-visualize-dark.png"), fullPage: true });
  }

  // User click inside HTML widget -> opens inline confirmation -> Cancel does not send -> click again + Send sends normal message
  await htmlFrame.locator("#ask-btn").click();
  await page.waitForSelector('.widget-vis[data-widget-msg="msg_31"] .widget-confirm');
  const preview = await page.locator('.widget-vis[data-widget-msg="msg_31"] .widget-confirm-text').textContent();
  assert(preview?.trim() === "Explain the 10-year projection", `unexpected prompt preview: "${preview}"`);

  await page.click('.widget-vis[data-widget-msg="msg_31"] [data-widget-confirm-cancel]');
  assert((await page.locator('.widget-vis[data-widget-msg="msg_31"] .widget-confirm').count()) === 0, "cancel should dismiss confirm bar");

  // Click SVG node inside first widget -> confirm -> sends normal user message
  const svgFrame = page.frameLocator('.widget-vis[data-widget-msg="msg_30"] iframe');
  await svgFrame.locator("#node-router").click();
  await page.waitForSelector('.widget-vis[data-widget-msg="msg_30"] .widget-confirm');
  await page.click('.widget-vis[data-widget-msg="msg_30"] [data-widget-confirm-send]');

  const sentMsgs = await page.evaluate(() =>
    ((window as unknown as { __posted: { action?: string; text?: string }[] }).__posted || [])
      .filter((m) => m.action === "send")
      .map((m) => m.text || ""),
  );
  assert(sentMsgs.length === 1 && sentMsgs[0] === "Inspect edge router", `expected single confirmed sendPrompt, got ${JSON.stringify(sentMsgs)}`);
});
