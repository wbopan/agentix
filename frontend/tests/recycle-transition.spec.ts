// Regression tests for continuous cold-boundary context recycle transitions in the chat transcript
// (shared by both the native App WKWebView and the browser Web Shell iframe):
//   - Prior history DOM nodes stay mounted without full-page reload or .arriving fade flash.
//   - The user's newly sent optimistic bubble is never swallowed and keeps DOM identity across the
//     old -> new recycled session promotion.
//   - The "Context recycled" divider smoothly enters directly above the newly sent user message.
//   - Multi-generation recycles and manual recycles preserve DOM continuity as well.
import { expect, test, type Page } from "@playwright/test";

async function openChat(page: Page, opts: { platform?: "ios" | "mac"; lang?: "en" | "zh" } = {}) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const platform = opts.platform || "ios";
  const lang = opts.lang || "en";
  await page.goto(`/index.html?demo=none&platform=${platform}&lang=${lang}`);
  await page.waitForFunction(() => Boolean(window.SwarmChat), null, { timeout: 5000 });
  return { errors };
}

interface TransitionAudit {
  arrivingSeen: boolean;
  userSwallowed: boolean;
  oldBlockUnmounted: boolean;
  oldBlockReanimated: boolean;
  sameOldUserEl: boolean;
  sameOldAgentEl: boolean;
  sameOldChecklistEl: boolean;
  sameSentUserEl: boolean;
  sentUserReanimated: boolean;
  dividerPresent: boolean;
  dividerAnimated: boolean;
  dividerRightBeforeSent: boolean;
  dividerText: string;
  sessionId: string | null;
  blockOrder: string[];
}

async function waitForSettled(page: Page) {
  await page.waitForFunction(() => {
    const root = document.getElementById("root");
    return Boolean(root && !root.classList.contains("arriving") && document.querySelectorAll("[data-block-id]").length > 0);
  }, null, { timeout: 5000 });
}

test("send-triggered auto recycle keeps history & optimistic bubble mounted and smoothly inserts divider @gate", async ({ page }) => {
  const { errors } = await openChat(page, { platform: "ios", lang: "en" });
  const oldSid = "sess-old-auto";
  const newSid = "sess-new-auto";
  const baseTs = Math.floor(Date.now() / 1000) - 3600;
  const nowTs = Math.floor(Date.now() / 1000);
  const look = { shape: "circle", color: "#215B8B", state: "still" };

  // 1. Load an idle conversation with existing history (including a checklist and an identical-text earlier user message).
  await page.evaluate(({ oldSid, baseTs, look }) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: oldSid,
      title: "Recycle UX",
      state: "idle",
      working: false,
      hasOlder: false,
      look,
      items: [
        { id: "u1", ord: 1, kind: "user", ts: baseTs, text: "Continue" },
        { id: "cl1", ord: 2, kind: "tool", ts: baseTs + 2, tool: { name: "update_steps", status: "done", steps: [{ title: "Step one", status: "done" }] } },
        { id: "a1", ord: 3, kind: "agent", ts: baseTs + 5, text: "Previous answer before idle gap." },
      ],
    });
  }, { oldSid, baseTs, look });
  await waitForSettled(page);

  // 2. User sends a new message (intentionally same text "Continue" to guard against false history matching).
  await page.evaluate(({ oldSid, nowTs, look }) => {
    window.SwarmChat.receive({ type: "composerSent" });
    window.SwarmChat.receive({
      type: "patch",
      sessionId: oldSid,
      working: false,
      look: { ...look, state: "working", pose: "work" },
      upsert: [
        { id: "local1", ord: 3_000_000_001, kind: "user", ts: nowTs, text: "Continue", live: true, local: "sending" },
      ],
      remove: [],
    });
  }, { oldSid, nowTs, look });

  await expect(page.locator('[data-block-id="local1"]')).toBeVisible();
  // Let initial user-in entrance settle so we can assert it never replays on recycle promotion.
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-block-id="local1"]');
    return Boolean(el && !el.classList.contains("user-in"));
  }, null, { timeout: 2000 });

  // 3. Install observers and capture DOM element identities before the recycle promotion lands.
  await page.evaluate(() => {
    const root = document.getElementById("root")!;
    const oldUserEl = document.querySelector<HTMLElement>('[data-block-id="u1"]')!;
    const oldChecklistEl = document.querySelector<HTMLElement>('[data-block-id="cl:cl1"]')!;
    const oldAgentEl = document.querySelector<HTMLElement>('[data-block-id="a1"]')!;
    const sentUserEl = document.querySelector<HTMLElement>('[data-block-id="local1"]')!;
    const priorEls = [oldUserEl, oldChecklistEl, oldAgentEl];

    const state = {
      arrivingSeen: false,
      userSwallowed: false,
      oldBlockUnmounted: false,
      oldBlockReanimated: false,
      sentUserReanimated: false,
      dividerAnimated: false,
      oldUserEl,
      oldChecklistEl,
      oldAgentEl,
      sentUserEl,
      observer: null as MutationObserver | null,
    };

    const obs = new MutationObserver(() => {
      if (root.classList.contains("arriving")) state.arrivingSeen = true;
      if (!sentUserEl.isConnected) state.userSwallowed = true;
      if (sentUserEl.classList.contains("user-in") || sentUserEl.classList.contains("fade-in")) {
        state.sentUserReanimated = true;
      }
      for (const el of priorEls) {
        if (!el.isConnected) state.oldBlockUnmounted = true;
        if (el.classList.contains("fade-in") || el.classList.contains("bubble-pop") || el.classList.contains("user-in") || el.classList.contains("leaving")) {
          state.oldBlockReanimated = true;
        }
      }
      const divBlock = document.querySelector<HTMLElement>('[data-block-id$="~ev:boundary"]');
      if (divBlock && divBlock.classList.contains("fade-in")) state.dividerAnimated = true;
    });
    obs.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "data-block-id"] });
    state.observer = obs;
    (window as unknown as { __recycleAudit: typeof state }).__recycleAudit = state;
  });

  // 4. Hub finishes recycle and delivers setSession with promotedFrom = oldSid, stitched sh~<oldSid>~* items,
  //    the recycled boundary divider, and the newly persisted user message s1.
  await page.evaluate(({ oldSid, newSid, baseTs, nowTs, look }) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: newSid,
      promotedFrom: oldSid,
      title: "Recycle UX",
      state: "working",
      working: true,
      hasOlder: false,
      look: { ...look, state: "working", pose: "work" },
      items: [
        { id: `sh~${oldSid}~u1`, ord: -9_999_999_999, kind: "user", ts: baseTs, text: "Continue" },
        { id: `sh~${oldSid}~cl1`, ord: -9_999_999_998, kind: "tool", ts: baseTs + 2, tool: { name: "update_steps", status: "done", steps: [{ title: "Step one", status: "done" }] } },
        { id: `sh~${oldSid}~a1`, ord: -9_999_999_997, kind: "agent", ts: baseTs + 5, text: "Previous answer before idle gap." },
        { id: `sh~${oldSid}~ev:boundary`, ord: -500_000_000, kind: "event", event: "recycled", ts: nowTs, text: "Context recycled", meta: { trigger: "auto" } },
        { id: "s1", ord: 1, kind: "user", ts: nowTs, text: "Continue" },
      ],
    });
  }, { oldSid, newSid, baseTs, nowTs, look });

  const audit: TransitionAudit = await page.evaluate(({ oldSid }) => {
    const st = (window as unknown as {
      __recycleAudit: {
        arrivingSeen: boolean;
        userSwallowed: boolean;
        oldBlockUnmounted: boolean;
        oldBlockReanimated: boolean;
        sentUserReanimated: boolean;
        dividerAnimated: boolean;
        oldUserEl: HTMLElement;
        oldChecklistEl: HTMLElement;
        oldAgentEl: HTMLElement;
        sentUserEl: HTMLElement;
        observer: MutationObserver | null;
      };
    }).__recycleAudit;
    const divId = `sh~${oldSid}~ev:boundary`;
    const divBlock = document.querySelector<HTMLElement>(`[data-block-id="${divId}"]`);
    const sentBlock = document.querySelector<HTMLElement>('[data-block-id="s1"]');
    const blocks = Array.from(document.querySelectorAll<HTMLElement>("[data-slot='blocks'] > [data-block-id]"))
      .map((el) => el.dataset.blockId || "");
    const divIdx = blocks.indexOf(divId);
    const sentIdx = blocks.indexOf("s1");
    st.observer?.disconnect();
    return {
      arrivingSeen: st.arrivingSeen,
      userSwallowed: st.userSwallowed,
      oldBlockUnmounted: st.oldBlockUnmounted,
      oldBlockReanimated: st.oldBlockReanimated,
      sameOldUserEl: document.querySelector(`[data-block-id="sh~${oldSid}~u1"]`) === st.oldUserEl,
      sameOldAgentEl: document.querySelector(`[data-block-id="sh~${oldSid}~a1"]`) === st.oldAgentEl,
      sameOldChecklistEl: document.querySelector(`[data-block-id="cl:sh~${oldSid}~cl1"]`) === st.oldChecklistEl,
      sameSentUserEl: sentBlock === st.sentUserEl,
      sentUserReanimated: st.sentUserReanimated,
      dividerPresent: Boolean(divBlock && divBlock.querySelector('[data-event-kind="recycled"]')),
      dividerAnimated: Boolean(st.dividerAnimated || divBlock?.classList.contains("fade-in")),
      dividerRightBeforeSent: divIdx >= 0 && sentIdx === divIdx + 1,
      dividerText: (divBlock?.querySelector(".ev-label")?.textContent || "").trim(),
      sessionId: window.SwarmChat.getState().sessionId,
      blockOrder: blocks,
    };
  }, { oldSid });

  expect(audit, JSON.stringify(audit, null, 2)).toMatchObject({
    sessionId: newSid,
    arrivingSeen: false,
    userSwallowed: false,
    oldBlockUnmounted: false,
    oldBlockReanimated: false,
    sameOldUserEl: true,
    sameOldAgentEl: true,
    sameOldChecklistEl: true,
    sameSentUserEl: true,
    sentUserReanimated: false,
    dividerPresent: true,
    dividerAnimated: true,
    dividerRightBeforeSent: true,
    dividerText: "Context recycled",
  });

  // 5. Agent reply arrives in the new session without disturbing prior blocks or the divider.
  await page.evaluate(({ newSid, nowTs, look }) => {
    window.SwarmChat.receive({
      type: "patch",
      sessionId: newSid,
      working: false,
      look: { ...look, state: "still" },
      upsert: [{ id: "a2", ord: 2, kind: "agent", ts: nowTs + 2, text: "Picked up seamlessly." }],
      remove: [],
    });
  }, { newSid, nowTs, look });
  await expect(page.locator('[data-block-id="a2"]')).toContainText("Picked up seamlessly.");
  expect(errors).toEqual([]);
});

test("multi-generation recycle preserves both older sh~ blocks and current-generation blocks in place @gate", async ({ page }) => {
  const { errors } = await openChat(page, { platform: "mac", lang: "en" });
  const gen1 = "sess-gen1";
  const gen2 = "sess-gen2";
  const gen3 = "sess-gen3";
  const ts = Math.floor(Date.now() / 1000) - 7200;
  const nowTs = Math.floor(Date.now() / 1000);
  const look = { shape: "diamond", color: "#8B5A2B", state: "still" };

  // Load gen2 which already contains stitched gen1 items.
  await page.evaluate(({ gen1, gen2, ts, look }) => {
    window.SwarmChat.receive({
      type: "setSession",
      sessionId: gen2,
      title: "Multi-gen",
      state: "idle",
      working: false,
      hasOlder: false,
      look,
      items: [
        { id: `sh~${gen1}~u0`, ord: -9_999_999_999, kind: "user", ts, text: "Gen 1 prompt" },
        { id: `sh~${gen1}~ev:boundary`, ord: -500_000_000, kind: "event", event: "recycled", ts: ts + 600, text: "Context recycled" },
        { id: "u2", ord: 1, kind: "user", ts: ts + 601, text: "Gen 2 prompt" },
        { id: "a2", ord: 2, kind: "agent", ts: ts + 605, text: "Gen 2 answer" },
      ],
    });
  }, { gen1, gen2, ts, look });
  await waitForSettled(page);

  // Manual recycle (no new user message): promote gen2 -> gen3.
  const result = await page.evaluate(({ gen1, gen2, gen3, ts, nowTs, look }) => {
    const gen1El = document.querySelector(`[data-block-id="sh~${gen1}~u0"]`);
    const gen1Div = document.querySelector(`[data-block-id="sh~${gen1}~ev:boundary"]`);
    const gen2User = document.querySelector('[data-block-id="u2"]');
    const gen2Agent = document.querySelector('[data-block-id="a2"]');

    window.SwarmChat.receive({
      type: "setSession",
      sessionId: gen3,
      promotedFrom: gen2,
      title: "Multi-gen",
      state: "working",
      working: true,
      hasOlder: false,
      look: { ...look, state: "working", pose: "work" },
      items: [
        { id: `sh~${gen1}~u0`, ord: -19_999_999_999, kind: "user", ts, text: "Gen 1 prompt" },
        { id: `sh~${gen1}~ev:boundary`, ord: -10_500_000_000, kind: "event", event: "recycled", ts: ts + 600, text: "Context recycled" },
        { id: `sh~${gen2}~u2`, ord: -9_999_999_999, kind: "user", ts: ts + 601, text: "Gen 2 prompt" },
        { id: `sh~${gen2}~a2`, ord: -9_999_999_998, kind: "agent", ts: ts + 605, text: "Gen 2 answer" },
        { id: `sh~${gen2}~ev:boundary`, ord: -500_000_000, kind: "event", event: "recycled", ts: nowTs, text: "Context recycled", meta: { trigger: "manual" } },
      ],
    });

    const newDiv = document.querySelector<HTMLElement>(`[data-block-id="sh~${gen2}~ev:boundary"]`);
    return {
      arriving: document.getElementById("root")!.classList.contains("arriving"),
      sameGen1El: document.querySelector(`[data-block-id="sh~${gen1}~u0"]`) === gen1El,
      sameGen1Div: document.querySelector(`[data-block-id="sh~${gen1}~ev:boundary"]`) === gen1Div,
      sameGen2User: document.querySelector(`[data-block-id="sh~${gen2}~u2"]`) === gen2User,
      sameGen2Agent: document.querySelector(`[data-block-id="sh~${gen2}~a2"]`) === gen2Agent,
      newDivPresent: Boolean(newDiv && newDiv.querySelector('[data-event-kind="recycled"]')),
      newDivAnimated: Boolean(newDiv?.classList.contains("fade-in")),
    };
  }, { gen1, gen2, gen3, ts, nowTs, look });

  expect(result.arriving).toBe(false);
  expect(result.sameGen1El).toBe(true);
  expect(result.sameGen1Div).toBe(true);
  expect(result.sameGen2User).toBe(true);
  expect(result.sameGen2Agent).toBe(true);
  expect(result.newDivPresent).toBe(true);
  expect(result.newDivAnimated).toBe(true);
  expect(errors).toEqual([]);
});
