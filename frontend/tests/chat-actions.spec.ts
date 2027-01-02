import { expect, test as base, type Page } from "@playwright/test";

const members = [
  { name: "owner", label: "Planner", conversation: "planner", shape: "asterisk", color: "#405060", state: "working" },
  { name: "peer", label: "Reviewer", conversation: "review", shape: "asterisk", color: "#405060", state: "asking" },
];
function tool(msg: Record<string, unknown>) {
  return { id: "tool", ord: 1, ts: 100, kind: "tool", tool: { name: "user_message", status: "done",
    msg: { ids: ["msg_1"], head_id: "msg_1", bubbles: ["Review"], ...msg } } };
}
async function visit(page: Page, items: unknown[], sessionId = "project", draftScope = "account", unreadBoundary?: number) {
  await page.goto("/index.html?demo=none");
  await page.evaluate(({ sessionId, draftScope, items, members, unreadBoundary }) => {
    window.SwarmChat!.receive({ type: "init", platform: "mac", lang: "en", draftScope });
    window.SwarmChat!.receive({ type: "setSession", sessionId, state: "idle", items, members, unreadBoundary });
  }, { sessionId, draftScope, items, members, unreadBoundary });
  await page.waitForSelector("#root:not(.arriving)");
}

const draft = { owner: "owner", channel: "Email", recipient: "test@example.com", subject: "Schedule", body: "Tomorrow", status: "open" };
const draftItems = [tool({ widget: { type: "draft" } }), {
  ...tool({ ids: ["msg_2"], head_id: "msg_2", bubbles: ["One more thing."] }), id: "reply", ord: 2, ts: 102,
}];
const decision = {
  owner: "owner", message_id: "msg_1", question: "Choose", status: "open", allow_custom_reply: true,
  card: { blocks: [{ type: "section", text: "Choose" }] },
  card_design: { options: [{ id: "a", label: "Ask @peer" }, { id: "b", label: "Wait" }] },
};

base.describe.configure({ mode: "default" });
for (const browserName of ["chromium", "webkit"] as const) base.describe(browserName, () => {
  const test = base.extend({ browserName, viewport: { width: 560, height: 840 } });
  const phone = base.extend({ browserName, viewport: { width: 393, height: 680 }, hasTouch: true, isMobile: true });

  for (const scenario of ["long", "short", "navigated", "end", "immediate", "find", "item", "miss"] as const) {
    phone("opening an unread decision respects its loaded height and the reader: " + scenario + " @gate", async ({ page }) => {
      const text = scenario === "short" ? "Brief" : "Many lines of background.\n\n".repeat(30).trim();
      const card = { blocks: [{ type: "section", text }, ...decision.card.blocks] };
      const history = Array.from({ length: 15 }, (_, i) => ({
        id: "history-" + i, kind: "user", text: "Earlier request " + i, ord: i, ts: i + 1,
      }));
      const hasTarget = scenario === "find" || scenario === "item" || scenario === "miss";
      const items = [...history, { ...tool({ bubbles: [], decision_ids: ["msg_1"] }), ord: 16 }];
      if (hasTarget) items.push({
        ...tool({ ids: ["msg_2"], head_id: "msg_2", bubbles: ["Last landmark"] }), id: "ending", ord: 17, ts: 101,
      });
      const target = page.getByText("Last landmark", { exact: true });
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/v1/decisions/msg_1", async route => {
        if (scenario !== "immediate") await held;
        await route.fulfill({ json: [{ ...decision, card }] });
      });
      const marker = page.locator(".unread-sep");
      const reads = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "markReadReached").map(m => m.ts));
      const position = () => page.evaluate(() => scrollY);
      await page.goto("/index.html?demo=none");
      expect(page.viewportSize()).toEqual({ width: 393, height: 680 });
      await page.evaluate(items => {
        window.SwarmChat!.receive({ type: "init", platform: "ios", phone: true });
        window.SwarmChat!.receive({ type: "setSession", sessionId: "trial", state: "idle", items, unreadBoundary: 99 });
      }, items);
      let top = 0;
      try {
        await expect(page.locator("#root:not(.arriving)")).toBeVisible();
        if (scenario !== "immediate") {
          await expect(marker).toBeInViewport();
          await expect(page.locator(".decision-stack [role=status]")).toBeVisible();
          if (scenario === "navigated") {
            const initial = await position();
            expect(await page.evaluate(() => window.SwarmChat!.scrollToItem!("history-1", false))).toBe(true);
            top = await position();
            expect(top).toBeLessThan(initial);
          } else if (scenario === "end") await page.keyboard.press("End");
          else if (hasTarget) {
            // The destination is at the temporary bottom while the card loads.
            if (scenario === "find") expect(await page.evaluate(() => window.ChatFind!.find("Last landmark").total)).toBe(1);
            if (scenario === "item") expect(await page.evaluate(() => window.SwarmChat!.scrollToItem!("ending", false))).toBe(true);
            if (scenario === "miss") {
              expect(await page.evaluate(() => window.ChatFind!.find("missing").total)).toBe(0);
              expect(await page.evaluate(() => window.SwarmChat!.scrollToItem!("missing", false))).toBe(false);
            }
            await expect(target).toBeInViewport();
          }
          await page.waitForTimeout(850);
          expect(await reads()).toEqual([]);
        }
      } finally { release(); }
      const lastChoice = page.locator(".live-decision .icard-radio").last();
      await expect(lastChoice).toBeVisible();
      if (scenario === "find" || scenario === "item") {
        await expect.poll(reads).toEqual([101]);
        await expect(marker).not.toBeInViewport();
        await expect(target).toBeInViewport({ ratio: 1 });
        return;
      }
      if (scenario !== "short" && scenario !== "end") {
        await page.waitForTimeout(1050);
        expect.soft(await reads()).toEqual([]);
        if (scenario === "navigated") expect(Math.abs(await position() - top)).toBeLessThan(2);
        else await expect(marker).toBeInViewport();
        await expect(lastChoice).not.toBeInViewport();
        if (hasTarget) await expect(target).not.toBeInViewport();
        await page.evaluate(() => window.SwarmChat!.receive({ type: "command", name: "scrollToBottom" }));
      }
      await expect(lastChoice).toBeInViewport();
      await expect.poll(reads).toEqual([hasTarget ? 101 : 100]);
    });
  }

  for (const action of ["wait", "scroll", "jump", "revise"] as const) {
    test("Search earlier follows only the requested page while a decision loads: " + action + " @gate", async ({ page }) => {
      const card = { blocks: [{ type: "section", text: "Review the checklist before publishing." }, ...decision.card.blocks] };
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/v1/decisions/msg_1", async route => {
        await held;
        await route.fulfill({ json: [{ ...decision, card }] });
      });
      const rows = Array.from({ length: 60 }, (_, i) => ({
        id: "later-" + i, ord: i + 2, ts: 102 + i, kind: "user", text: "Report " + i,
      }));
      const tail = page.getByText("Report 59", { exact: true });
      const match = page.getByText("Review the checklist before publishing.", { exact: true });
      try {
        await visit(page, rows);
        await expect(tail).toBeInViewport();
        await page.evaluate(() => {
          window.SwarmChat!.receive({ type: "patch", hasOlder: true });
          window.ChatFind!.find("checklist");
          window.ChatFind!.searchEarlier();
        });
        await expect.poll(() => page.evaluate(() => window.__swarmSent.filter(m => m.action === "loadOlder").length)).toBe(1);
        await page.evaluate(item => window.SwarmChat!.receive({ type: "patch", hasOlder: false, upsert: [item] }),
          tool({ bubbles: [], decision_ids: ["msg_1"] }));
        await expect(page.locator("[data-read-pending]")).toHaveCount(1);
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        if (action === "scroll") {
          await page.mouse.move(210, 310);
          await page.mouse.wheel(0, -490);
          await expect(tail).not.toBeInViewport();
        } else if (action === "jump") {
          expect(await page.evaluate(() => window.SwarmChat!.scrollToItem!("later-33", false))).toBe(true);
        } else if (action === "revise") {
          await page.evaluate(() => window.ChatFind!.find("checklis"));
        }
      } finally { release(); }
      await expect(match).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.__swarmSent.findLast(m => m.action === "findResult")?.total)).toBe(1);
      await page.waitForTimeout(350);
      if (action === "wait") {
        await expect(match).toBeInViewport();
      } else {
        await expect(match).not.toBeInViewport();
        if (action === "jump") await expect(page.getByText("Report 33", { exact: true })).toBeInViewport();
        if (action === "revise") await expect(tail).toBeInViewport();
        await page.evaluate(() => window.ChatFind!.findJump());
        await expect(match).toBeInViewport();
      }
    });
  }

  for (const mode of ["match", "cancel", "loaded", "both"] as const) {
    test("Find reads offscreen decisions through the history queue: " + mode + " @gate", async ({ page }) => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const fetched: string[] = [];
      await page.route("**/v1/decisions/*", async route => {
        const id = route.request().url().split("/").at(-1)!;
        if (id !== "msg_99") {
          fetched.push(id);
          await held;
        }
        const text = id === "msg_1" ? "Archived sample" : "Request " + id;
        const card = { blocks: [{ type: "section", text }, ...decision.card.blocks] };
        await route.fulfill({ json: [{ ...decision, message_id: id, card }] });
      });
      const row = (n: number) => {
        const id = "msg_" + n;
        return { ...tool({ ids: [id], head_id: id, bubbles: [], decision_ids: [id] }), id: "tool-" + n, ord: n, ts: n };
      };
      const later = Array.from({ length: 50 }, (_, i) => ({
        id: "reply-" + i, ord: i + 40, ts: i + 40, kind: "user", text: "Note " + i,
      }));
      try {
        const loaded = mode === "loaded" || mode === "both";
        if (mode === "both") later.at(-1)!.text = "Archived sample message";
        await visit(page, [...(loaded ? [row(1)] : []), ...later, row(99)]);
        await expect(page.getByText("Request msg_99")).toBeInViewport();
        if (loaded) {
          await expect(page.locator(".decision-stack[data-read-pending]")).toHaveCount(1);
          expect(fetched).toEqual([]);
          const count = await page.evaluate(() => window.ChatFind!.find("Archived sample").total);
          expect(count).toBe(mode === "both" ? 1 : 0);
        } else {
          const items = Array.from({ length: mode === "match" ? 1 : 9 }, (_, i) => row(i + 1));
          await page.evaluate(upsert => {
            window.SwarmChat!.receive({ type: "patch", hasOlder: true });
            window.ChatFind!.find("Archived sample");
            window.ChatFind!.searchEarlier();
            window.SwarmChat!.receive({ type: "patch", hasOlder: false, upsert });
          }, items);
        }
        await expect.poll(() => fetched.length).toBe(mode === "cancel" ? 3 : 1);
        if (mode === "cancel") await page.evaluate(() => window.ChatFind!.findClear());
      } finally { release(); }
      const target = page.getByText("Archived sample", { exact: true });
      await expect(target).toBeVisible();
      if (mode === "both") {
        await expect.poll(() => page.evaluate(() => {
          const last = window.__swarmSent.findLast(m => m.action === "findResult");
          return [last?.index, last?.total];
        })).toEqual([2, 2]);
        await expect(page.getByText("Archived sample message")).toBeInViewport();
        await expect(target).not.toBeInViewport();
        await page.evaluate(() => window.ChatFind!.findStep(-1));
        await expect(target).toBeInViewport();
      } else if (mode === "match" || mode === "loaded") await expect(target).toBeInViewport();
      else {
        await expect(page.locator(".decision-stack[data-read-pending]")).toHaveCount(6);
        await page.waitForTimeout(350);
        expect(fetched).toHaveLength(3);
        await expect(target).not.toBeInViewport();
      }
    });
  }

  test("Find waits for the first match in a decision that was already loading @gate", async ({ page }) => {
    const card = { blocks: [{ type: "section", text: "Select an account" }, ...decision.card.blocks] };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/v1/decisions/msg_1", async route => {
      await held;
      await route.fulfill({ json: [{ ...decision, card }] });
    });
    const later = Array.from({ length: 36 }, (_, i) => ({
      id: "note-" + i, ord: i + 2, ts: 101 + i, kind: "user", text: "Note " + i,
    }));
    try {
      await visit(page, [tool({ bubbles: [], decision_ids: ["msg_1"] }), ...later]);
      await expect(page.locator("[data-read-pending]")).toHaveCount(1);
      await expect(page.getByText("Note 35")).toBeInViewport();
      expect(await page.evaluate(() => window.ChatFind!.find("account").total)).toBe(0);
      expect(await page.evaluate(() => window.ChatFind!.findStep(1).total)).toBe(0);
    } finally { release(); }
    await expect(page.getByText("Select an account")).toBeInViewport();
    await expect.poll(() => page.evaluate(() => [...CSS.highlights.get("chat-find-active")!][0].toString())).toBe("account");
  });

  test("Find updates as a decision loads, defers and resumes @gate", async ({ page }) => {
    const card = { blocks: [{ type: "section", text: "Review the checklist before publishing." }, ...decision.card.blocks] };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/v1/decisions/msg_1", async route => {
      await held;
      await route.fulfill({ json: [{ ...decision, card }] });
    });
    const result = () => page.evaluate(() => {
      const latest = window.__swarmSent.findLast(m => m.action === "findResult");
      const active = CSS.highlights.get("chat-find-active");
      return [latest.index, latest.total, active ? [...active][0].toString() : null];
    });
    try {
      await visit(page, [tool({ bubbles: [], decision_ids: ["msg_1"] })]);
      await expect(page.locator("[data-read-pending]")).toHaveCount(1);
      expect(await page.evaluate(() => window.ChatFind!.find("checklist").total)).toBe(0);
    } finally { release(); }
    await expect.poll(result).toEqual([1, 1, "checklist"]);
    expect(await page.evaluate(() => window.ChatFind!.findStep(1).total)).toBe(1);
    const defer = page.getByRole("button", { name: "Not now" });
    await defer.click();
    await expect.poll(result).toEqual([0, 0, null]);
    await page.getByRole("button", { name: "Resume" }).click();
    await expect.poll(result).toEqual([1, 1, "checklist"]);
    // The native bar may advance as soon as React commits, before the next frame.
    const step = await defer.evaluate(button => new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (button.getAttribute("aria-expanded") !== "false") return;
        observer.disconnect();
        const before = window.__swarmSent.length;
        const status = window.ChatFind!.findStep(1);
        resolve([status.total, window.__swarmSent.slice(before).filter(m => m.action === "findResult").length]);
      });
      observer.observe(button, { attributeFilter: ["aria-expanded"] });
      button.click();
    }));
    expect(step).toEqual([0, 1]);
    await page.evaluate(() => window.ChatFind!.findClear());
    await page.getByRole("button", { name: "Resume" }).click();
    await expect(defer).toBeVisible();
    expect(await result()).toEqual([0, 0, null]);
  });

  test("Find keeps the active match when a previous decision folds @gate", async ({ page }) => {
    const cards = ["First", "Second"].map((label, i) => ({
      ...decision, message_id: "msg_" + (i + 1),
      card: { blocks: [{ type: "section", text: label + " checklist" }, ...decision.card.blocks] },
    }));
    await page.route("**/v1/decisions/msg_1", route => route.fulfill({ json: cards }));
    await visit(page, [tool({ bubbles: [], decision_ids: ["msg_1", "msg_2"] })]);
    const first = page.locator(".live-decision").first();
    const position = () => page.evaluate(() => {
      const latest = window.__swarmSent.findLast(m => m.action === "findResult");
      const active = CSS.highlights.get("chat-find-active");
      const container = active && ([...active][0] as Range).startContainer.parentElement;
      return [latest.index, latest.total, container?.closest("[data-card-msg]")?.getAttribute("data-card-msg")];
    });
    await expect(page.locator(".live-decision")).toHaveCount(2);
    expect(await page.evaluate(() => window.ChatFind!.find("checklist").total)).toBe(2);
    await page.evaluate(() => window.ChatFind!.findStep(1));
    await expect.poll(position).toEqual([2, 2, "msg_2"]);
    await first.getByRole("button", { name: "Not now" }).click();
    await expect.poll(position).toEqual([1, 1, "msg_2"]);
    await first.getByRole("button", { name: "Resume" }).click();
    await expect.poll(position).toEqual([2, 2, "msg_2"]);
  });

  for (const kind of ["Find", "item"] as const) {
    test(kind + " navigation during a decision fold keeps the destination in view @gate", async ({ page }) => {
      const card = { blocks: [{ type: "section", text: "Check this list first. ".repeat(5) }, ...decision.card.blocks] };
      await page.route("**/v1/decisions/msg_1", route => route.fulfill({ json: [{ ...decision, card }] }));
      const messages = Array.from({ length: 36 }, (_, i) => ({
        id: "target-" + i, ord: i + 2, ts: 101 + i, kind: "user", text: "Later request " + i,
      }));
      await visit(page, [tool({ bubbles: [], decision_ids: ["msg_1"] }), ...messages]);
      const defer = page.getByRole("button", { name: "Not now" });
      await expect(defer).toBeVisible();
      await page.keyboard.press("Home");
      await expect(defer).toBeInViewport();
      await page.waitForTimeout(720);
      const text = page.getByText("Later request 18", { exact: true });
      const target = page.locator(".user-bubble").filter({ has: text });
      await expect(target).not.toBeInViewport();
      const selected = await defer.evaluate(async (button, kind) => {
        button.click();
        await new Promise<number>(resolve => requestAnimationFrame(resolve));
        const moving = document.querySelector(".live-decision")!.getAnimations().length;
        const found = kind === "Find" ? window.ChatFind!.find("Later request 18").total === 1 :
          window.SwarmChat!.scrollToItem!("target-18", false);
        return { moving, found, y: scrollY };
      }, kind);
      expect(selected.found).toBe(true);
      expect(selected.moving).toBeGreaterThan(0);
      expect(selected.y).toBeGreaterThan(0);
      await page.waitForTimeout(580);
      await expect(target).toBeInViewport({ ratio: 1 });
      const position = await text.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return { visible: rect.top >= 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
          distance: Math.abs((rect.top + rect.bottom) / 2 - innerHeight / 2) };
      });
      expect(position.visible).toBe(true);
      expect(position.distance).toBeLessThan(2);
    });
  }

  test("suggestions respect blocked composers and only insert on supported hosts", async ({ page }) => {
    const items = [tool({ suggested_replies: ["Review first", "Send this"] })];
    await visit(page, items);
    const chip = page.locator(".qr-chip").first();
    const actions = () => page.evaluate(() => window.__swarmSent.filter(m => ["fillReply", "send"].includes(m.action))
      .map(m => [m.action, m.sessionId, m.text]));
    await expect(chip).toBeEnabled();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", quickRepliesDisabled: true }));
    await expect(chip).toBeDisabled();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", quickRepliesDisabled: false, readOnly: true }));
    await expect(chip).toBeDisabled();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", readOnly: false }));
    await expect(chip).toBeEnabled();
    expect(await actions()).toEqual([]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "init", platform: "mac", fillReply: true }));
    await chip.click({ modifiers: ["Alt"] });
    expect(await actions()).toEqual([["fillReply", "project", "Review first"]]);
    await page.locator(".qr-chip").last().click();
    expect(await actions()).toEqual([["fillReply", "project", "Review first"], ["send", "project", "Send this"]]);
    await expect(chip).toHaveCount(0);
  });

  test("a custom reply can be deferred, recovered and confirmed without resending after a lost response", async ({ page }) => {
    const items = [tool({ decision_ids: ["msg_1"] })];
    const posts: unknown[] = [];
    let confirmed = false;
    await page.route("**/v1/decisions/msg_1", route => {
      if (route.request().method() === "POST") {
        posts.push(route.request().postDataJSON());
        if (posts.length === 1) return route.abort();
        confirmed = true;
      }
      const response = confirmed ? { ...decision, status: "answered_text", answer_text: "Other", answer_message_id: "owner#4" } : decision;
      return route.fulfill({ json: [response] });
    });
    await visit(page, items);
    const card = page.locator(".live-decision");
    const field = card.getByRole("textbox");
    const owner = card.locator(".decision-meta .member-ref");
    await expect(owner).toHaveText("Planner");
    await owner.hover();
    await expect(owner).toHaveAttribute("title", "@owner\nWorking");
    await expect(card.locator(".icard-radio .member-ref")).toHaveText("Reviewer");
    await expect(card.locator(".icard-radio [role=link]")).toHaveCount(0);
    await card.locator(".icard-radio").first().press("2");
    await expect(card.locator(".icard-radio").last()).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(card.locator(".icard-radio").first()).toBeFocused();
    await field.fill("Other");
    await field.press("Escape");
    await expect(field).not.toBeFocused();
    await card.getByRole("button", { name: "Not now" }).click();
    await expect(field).toHaveCount(0);
    await card.getByRole("button", { name: "Resume" }).click();
    await expect(field).toHaveValue("Other");
    expect(posts).toEqual([]);
    await visit(page, items, "another");
    await expect(field).toHaveValue("");
    await visit(page, items);
    await expect(field).toHaveValue("Other");
    await field.press("Control+Enter");
    await expect(card.getByRole("alert")).toContainText("Could not confirm reply");
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue("Other");
    expect(posts).toEqual([{ text: "Other" }]);
    await field.press("Meta+Enter");
    await expect(card).toHaveClass(/is-settled/);
    await expect(card.locator(".decision-pill-ans")).toHaveText("Other");
    await expect(card).not.toContainText("owner#4");
    await card.locator("summary").click();
    await expect(card.locator(".decision-receipt")).toContainText("Other");
    expect(posts).toEqual([{ text: "Other" }, { text: "Other" }]);
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("chat-edit:")))).toEqual([]);
  });

  test("edited subjects are capability gated, account scoped and included in the exact submission", async ({ page }) => {
    const requests: Record<string, string>[] = [];
    let editable = false, submitted = false;
    await page.route("**/v1/drafts", route => {
      const data = route.request().postDataJSON();
      if (data.action !== "read") {
        requests.push(data);
        submitted = true;
        // The Hub accepted the submission but its response was lost.
        return route.abort();
      }
      return route.fulfill({ json: {
        ...draft, ...(editable && { canEditSubject: true }),
        ...(submitted && { status: "submitted", subject: requests[0].subject, body: requests[0].body }),
      } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    const body = card.getByRole("textbox", { name: "Message" });
    const title = card.getByRole("textbox", { name: "Subject" });
    await expect(body).toHaveValue(draft.body);
    await expect(title).toHaveCount(0);
    await expect(card.locator(".member-ref")).toHaveText("Planner");
    await expect(card).toContainText("Newer messages");
    editable = true;
    await visit(page, draftItems);
    await title.fill("Reschedule");
    await body.fill("  At 09:00\n\nThanks");
    await expect(card).toContainText("Edited");
    await card.getByRole("button", { name: "Copy" }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").at(-1)?.text))
      .toBe("Reschedule\n\n  At 09:00\n\nThanks");
    await visit(page, draftItems, "project", "another-account");
    await expect(title).toHaveValue(draft.subject);
    await expect(body).toHaveValue(draft.body);
    await visit(page, draftItems);
    await expect(title).toHaveValue("Reschedule");
    await expect(body).toHaveValue("  At 09:00\n\nThanks");
    await body.press("Control+Enter");
    const undo = card.getByRole("button", { name: "Undo" });
    await expect(undo).toBeFocused();
    await expect(card).toContainText("Submitting in");
    await page.keyboard.press("Escape");
    await expect(body).toBeFocused();
    await page.waitForTimeout(3100);
    expect(requests).toEqual([]);
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card).toContainText("Submitted to Planner");
    await expect(body).toBeDisabled();
    expect(requests).toEqual([{ id: "msg_1", action: "send", subject: "Reschedule", body: "  At 09:00\n\nThanks" }]);
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("chat-edit:")))).toEqual([]);
  });

  for (const type of ["decision", "draft"] as const) {
    const question = type === "decision";
    const items = [tool(question ? { bubbles: [], decision_ids: ["msg_1"] } : { widget: { type: "draft" } })];
    const url = question ? "**/v1/decisions/msg_1" : "**/v1/drafts";
    const selector = question ? ".live-decision" : ".widget-draft";
    const initial = question ? [decision] : draft;

    test(type + " submits once without AbortSignal.timeout and reconciles a late response", async ({ page }) => {
      await page.clock.install();
      await page.addInitScript(() => addEventListener("DOMContentLoaded", () => {
        Object.defineProperty(AbortSignal, "timeout", { value: undefined });
      }));
      const posts: unknown[] = [];
      const settled = question ? [{ ...decision, status: "answered_text", answer_message_id: "owner#4", answer_text: "Review" }] :
        { ...draft, status: "submitted", body: "Review" };
      let acknowledged = 0;
      await page.route(url, async route => {
        const payload = route.request().postDataJSON();
        if (payload && payload.action !== "read") {
          posts.push(payload);
          return; // The server handled the request, but the response never arrives.
        }
        if (posts.length) acknowledged++;
        await route.fulfill({ json: posts.length ? settled : initial });
      });
      await visit(page, items);
      expect(await page.evaluate(() => typeof AbortSignal.timeout)).toBe("undefined");
      const card = page.locator(selector);
      await expect(card.locator("textarea")).toBeVisible();
      await card.locator("textarea").fill("Review");
      await card.locator("textarea").press("Control+Enter");
      if (!question) await card.getByRole("button", { name: "Send now" }).click();
      await expect.poll(() => posts.length).toBe(1);
      await expect(card.locator("textarea")).toBeDisabled();
      expect(acknowledged).toBe(0);
      await page.clock.fastForward(16_000);
      await expect.poll(() => acknowledged).toBeGreaterThan(0);
      await expect(card).toContainText(question ? "Review" : "Submitted to Planner");
      if (question) await expect(card).toHaveClass(/is-settled/);
      expect(posts).toEqual([question ? { text: "Review" } : { id: "msg_1", action: "send", body: "Review" }]);
    });

    test(type + " edits stay in their tab across reloads and clear on confirmation @gate", async ({ page, context }) => {
      const posts: unknown[] = [];
      await context.route(url, route => {
        const data = route.request().postDataJSON();
        if (data && data.action !== "read") posts.push(data);
        const settled = question ? [{ ...decision, status: "answered_text", answer_message_id: "owner#4", answer_text: "First tab" }] :
          { ...draft, status: "submitted", body: "First tab" };
        return route.fulfill({ json: posts.length ? settled : initial });
      });
      const field = (tab: Page) => tab.locator(selector + " textarea");
      await visit(page, items);
      await field(page).fill("First tab");
      const other = await context.newPage();
      await visit(other, items);
      await expect(field(other)).toHaveValue(question ? "" : draft.body);
      await field(other).fill("Second tab");
      await visit(page, items);
      await expect(field(page)).toHaveValue("First tab");
      await visit(other, items);
      await expect(field(other)).toHaveValue("Second tab");
      await page.bringToFront();
      await field(page).press("Control+Enter");
      if (!question) await page.getByRole("button", { name: "Send now" }).click();
      await expect(page.locator(selector)).toContainText(question ? "First tab" : "Submitted to Planner");
      expect(posts).toEqual([question ? { text: "First tab" } : { id: "msg_1", action: "send", body: "First tab" }]);
      await visit(other, items);
      await expect(other.locator(selector)).toContainText(question ? "First tab" : "Submitted to Planner");
      for (const tab of [page, other]) {
        expect(await tab.evaluate(() => [localStorage, sessionStorage].flatMap(s =>
          Object.keys(s).filter(k => k.startsWith("chat-edit:"))))).toEqual([]);
      }
    });

    test(type + " loading and failure hold the read receipt until the retried content is visible @gate", async ({ page }) => {
      let release!: () => void;
      const delayed = new Promise<void>(resolve => { release = resolve; });
      let tries = 0;
      await page.route(url, async route => {
        if (++tries > 1) return route.fulfill({ json: initial });
        await delayed;
        return route.fulfill({ status: 503 });
      });
      const reads = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "markReadReached"));
      await visit(page, items, "project", "account", 99);
      await expect(page.locator(".unread-sep")).toBeInViewport();
      await expect.poll(() => tries).toBe(1);
      await page.waitForTimeout(1050);
      const loading = await reads();
      release();
      const retry = page.getByRole("button", { name: question ? "Retry" : "Refresh" });
      await expect(retry).toBeVisible();
      await page.waitForTimeout(750);
      expect.soft(loading, "A placeholder is not a reply").toEqual([]);
      expect.soft(await reads(), "The card is still unavailable").toEqual([]);
      await retry.click();
      await expect(page.locator(selector + " textarea")).toBeVisible();
      expect(await reads()).toEqual([]);
      await expect.poll(reads).toEqual([{ action: "markReadReached", sessionId: "project", ts: 100 }]);
    });
  }

  test("holding Return never confirms a retry or discards edits @gate", async ({ page }) => {
    const actions: string[] = [];
    await page.route("**/v1/drafts", route => {
      actions.push(route.request().postDataJSON().action);
      return route.fulfill({ json: { ...draft, status: actions.includes("cancel") ? "cancelled" : "open" } });
    });
    const pending = { id: "local", kind: "user", local: "failed", text: "Review", ts: 75, ord: 0 };
    await visit(page, [pending, ...draftItems]);
    const card = page.locator(".widget-draft");
    await card.locator("textarea").fill("Keep my edit");
    const buttons = [
      [page.locator(".pending-retry"), "Send anyway"],
      [page.locator(".pending-discard"), "Delete"],
      [card.getByRole("button", { name: /Cancel|Discard edits/ }), "Discard edits?"],
    ] as const;
    for (const [button, question] of buttons) {
      await button.focus();
      await page.keyboard.down("Enter");
      await expect(button).toHaveText(question);
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
      expect.soft(await button.allTextContents()).toEqual([question]);
      await page.keyboard.press("Escape");
      await expect.soft(button).not.toHaveText(question);
    }
    expect.soft(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "retry" || m.action === "discard"))).toEqual([]);
    expect.soft(actions).toEqual(["read"]);
    await expect(card.locator("textarea")).toHaveValue("Keep my edit");
  });

  test("a copy-only reply keeps its context and closes separately from copying", async ({ page }) => {
    const actions: string[] = [];
    await page.route("**/v1/drafts", route => {
      actions.push(route.request().postDataJSON().action);
      return route.fulfill({ json: { ...draft, paste_only: true, canEditSubject: true, status: actions.includes("cancel") ? "cancelled" : "open",
        reply_to: { from: "Teammate", at: "14:00", snippet: "<button>Earlier message</button>" } } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await expect(card.locator("blockquote")).toContainText("<button>Earlier message</button>");
    await expect(card.locator("blockquote button")).toHaveCount(0);
    await expect(card.getByRole("button")).toHaveCount(2);
    await expect(card.getByRole("button", { name: /Send/ })).toHaveCount(0);
    await card.getByRole("textbox", { name: "Subject" }).fill("");
    await card.locator("textarea").fill("New message");
    await card.locator("textarea").press("Meta+Enter");
    await expect(card.getByRole("button", { name: "Undo" })).toHaveCount(0);
    await card.getByRole("button", { name: "Copy", exact: true }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").at(-1)?.text)).toBe("New message");
    expect(actions).toEqual(["read"]);
    await card.getByRole("button", { name: "Close" }).click();
    await expect(card.getByRole("button", { name: "Discard edits?" })).toBeVisible();
    await expect(card.locator("textarea")).toHaveValue("New message");
    expect(actions).toEqual(["read"]);
    await card.getByRole("button", { name: "Discard edits?" }).click();
    await expect(card.getByRole("status")).toContainText("Closed");
    await expect(card.getByRole("button")).toHaveCount(1);
    await expect(card.getByRole("button", { name: /Cop/ })).toBeVisible();
    expect(actions).toEqual(["read", "cancel"]);
  });

  test("clearing a subject is explicit and only an owner report updates the submission receipt", async ({ page }) => {
    let status = "open";
    let delivery = "sending";
    const submissions: unknown[] = [];
    await page.route("**/v1/drafts", route => {
      const data = route.request().postDataJSON();
      if (data.action !== "read") {
        submissions.push(data);
        status = "submitted";
      }
      return route.fulfill({ json: { ...draft, status, canEditSubject: true,
        ...(status === "submitted" && { subject: "", delivery_status: delivery }) } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await card.getByRole("textbox", { name: "Subject" }).fill("");
    await card.locator("textarea").press("Meta+Enter");
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card.getByRole("status")).toContainText("Submitted to Planner");
    delivery = "failed";
    await card.getByRole("button", { name: "Check status" }).click();
    await expect(card.getByRole("status")).toContainText("Planner reported a send failure");
    await expect(card.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
    expect(submissions).toEqual([{ action: "send", body: draft.body, subject: "", id: "msg_1" }]);
    delivery = "sent";
    await visit(page, draftItems, "separate");
    await expect(card.getByRole("status")).toContainText("Planner reported sending this message");
  });

  for (const mode of ["shortcut", "host"] as const) {
    phone("a draft reveals Undo and restores its subject above the composer: " + mode + " @gate", async ({ page }) => {
      const requests: string[] = [];
      await page.route("**/v1/drafts", route => {
        requests.push(route.request().postDataJSON().action);
        return route.fulfill({ json: { ...draft, canEditSubject: true,
          reply_to: { from: "Teammate", snippet: "Can we move our weekly meeting to Friday? Please confirm the new time." },
        } });
      });
      const later = Array.from({ length: 20 }, (_, i) => ({
        id: "later-" + i, ord: i + 3, ts: 103 + i, kind: "user", text: "Update " + i,
      }));
      await page.emulateMedia({ reducedMotion: mode === "shortcut" ? "no-preference" : "reduce" });
      await visit(page, [...draftItems, ...later]);
      await page.evaluate(() => {
        window.SwarmChat!.receive({ type: "init", platform: "ios", phone: true });
        window.SwarmChat!.receive({ type: "dock", height: 390, settled: true });
      });
      const card = page.locator(".widget-draft");
      const subject = card.getByRole("textbox", { name: "Subject" });
      const undo = card.getByRole("button", { name: "Undo" });
      const available = (el: Element) => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight - 390 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      };
      await expect(subject).toBeEnabled();
      await page.keyboard.press("Home");
      await expect.poll(() => subject.evaluate(available)).toBe(true);
      await subject.fill("Reschedule");
      if (mode === "shortcut") await subject.press("Meta+Enter");
      else await page.evaluate(() => window.SwarmChat!.receive({ type: "command", name: "submitQueue" }));
      await expect(undo).toBeFocused();
      await page.waitForTimeout(450);
      expect(await undo.evaluate(available)).toBe(true);
      // The native jump button sits 10 points above the dock. Its 36-point
      // face and four-point hit outset must clear the full action row.
      expect(await undo.evaluate(button => {
        const state = window.__swarmSent.findLast(m => m.action === "composerState");
        const row = button.closest(".widget-confirm-actions")!.getBoundingClientRect();
        return state?.below != null && row.bottom <= innerHeight - 390 - 50;
      })).toBe(true);
      if (mode === "shortcut") await undo.tap();
      else await page.keyboard.press("Escape");
      await expect(subject).toBeFocused();
      await expect(subject).toHaveValue("Reschedule");
      await expect.poll(() => subject.evaluate(available)).toBe(true);
      await page.waitForTimeout(3000);
      expect(requests).toEqual(["read"]);
    });
  }

  for (const mode of ["phone during folding", "phone", "desktop"]) {
    const mobile = mode !== "desktop";
    (mobile ? phone : test)("Undo reveals the draft caret on " + mode, async ({ page }) => {
      await page.setViewportSize({ width: mobile ? 390 : 1024, height: 844 });
      const body = Array.from({ length: 120 }, (_, i) => "Line " + (i + 1)).join("\n");
      await page.route("**/v1/drafts", route => route.fulfill({ json: { ...draft, body } }));
      await visit(page, [draftItems[0]]);
      if (mobile) await page.evaluate(() => window.SwarmChat!.receive({ type: "init", platform: "ios", phone: true }));
      const field = page.locator(".widget-draft textarea");
      await expect(field).toHaveValue(body);
      const line = mobile ? 60 : 120;
      const offset = body.indexOf("Line " + line) + ("Line " + line).length;
      await field.focus();
      await field.evaluate((el: HTMLTextAreaElement, i) => el.setSelectionRange(i, i), offset);
      await page.keyboard.type("!");
      await page.keyboard.press("Control+Enter");
      const undo = page.getByRole("button", { name: "Undo" });
      await expect(undo).toBeFocused();
      if (mode !== "phone during folding") await page.waitForTimeout(500);
      if (mobile) await page.keyboard.press("Escape");
      else await undo.click();
      await expect(field).toBeFocused();
      expect(await page.locator(".widget-draft").evaluate(el => el.getAnimations().length)).toBe(0);
      await page.keyboard.type("HELLO");
      await expect(field).toHaveValue(body.slice(0, offset) + "!HELLO" + body.slice(offset));
      await page.waitForTimeout(500);
      // Each numbered line fits without wrapping at either width.
      const bounds = await field.evaluate((el, line) => {
        const style = getComputedStyle(el);
        const h = parseFloat(style.lineHeight);
        const y = el.getBoundingClientRect().top + el.clientTop + parseFloat(style.paddingTop) - el.scrollTop;
        return [y + (line - 1) * h, y + line * h];
      }, line);
      expect(bounds[0]).toBeGreaterThanOrEqual(0);
      expect(bounds[1]).toBeLessThanOrEqual(844);
    });
  }

  for (const mobile of [true, false]) {
    (mobile ? phone : test)("draft body fits wrapped text and edits on " + (mobile ? "phone" : "desktop"), async ({ page }) => {
      const width = mobile ? 390 : 1024;
      await page.setViewportSize({ width, height: 844 });
      const body = [
        "大家好，", "", "周五下午的讨论会改到三点，会议室和线上链接保持不变。",
        "https://example.com/meetings/weekly-review/agenda-and-discussion-notes", "",
        "这次主要讨论三件事：", "1. 上周的反馈", "2. 新版时间表", "3. 下周的安排", "", "周五见！",
      ].join("\n");
      await page.route("**/v1/drafts", route => route.fulfill({ json: { ...draft, body } }));
      await visit(page, [draftItems[0]]);
      if (mobile) await page.evaluate(() => window.SwarmChat!.receive({ type: "init", platform: "ios", phone: true }));
      const field = page.locator(".widget-draft textarea");
      await expect(field).toHaveValue(body);
      const fittedHeight = async () => {
        const box = await field.evaluate(el => ({
          height: el.clientHeight, content: el.scrollHeight, scroll: el.scrollTop,
        }));
        expect(box.content).toBeLessThanOrEqual(box.height + 1);
        expect(box.scroll).toBe(0);
        return box.height;
      };
      const initial = await fittedHeight();
      await field.selectText();
      await page.keyboard.press("ControlOrMeta+c");
      await page.keyboard.press("ArrowRight");
      const y = await page.evaluate(() => window.scrollY);
      await page.keyboard.press("Enter");
      await page.keyboard.type("PS");
      const typed = await fittedHeight();
      expect(typed).toBeGreaterThan(initial);
      expect(await page.evaluate(() => window.scrollY)).toBe(y);

      await page.keyboard.press("ControlOrMeta+v");
      await expect(field).toHaveValue(body + "\nPS" + body);
      const expanded = await fittedHeight();
      expect(expanded).toBeGreaterThan(typed);
      await expect(field).toBeFocused();
      await page.setViewportSize({ width: mobile ? 1024 : 390, height: 844 });
      if (mobile) expect(await fittedHeight()).toBeLessThan(expanded);
      else expect(await fittedHeight()).toBeGreaterThan(expanded);

      await field.fill("Line\n".repeat(100));
      expect(await fittedHeight()).toBeGreaterThan(expanded);
      await field.fill("Short");
      expect(await fittedHeight()).toBeLessThan(initial);
    });
  }

  test("an oversized draft stays editable and navigation cancels a pending submission", async ({ page }) => {
    const requests: string[] = [];
    await page.route("**/v1/drafts", route => {
      requests.push(route.request().postDataJSON().action);
      return route.fulfill({ json: draft });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await card.locator("textarea").fill("€".repeat(2800));
    await expect(card.getByRole("alert")).toContainText("8192 UTF-8 bytes");
    await expect(card.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await card.locator("textarea").fill("Review later");
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(card.getByRole("button", { name: "Discard edits?" })).toBeVisible();
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await expect(card.getByRole("button", { name: "Undo" })).toBeVisible();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "setSession", sessionId: "next", items: [] }));
    await page.waitForTimeout(3150);
    expect(requests).toEqual(["read"]);
    await visit(page, draftItems);
    await expect(card.locator("textarea")).toHaveValue("Review later");
  });

  test("host queue shortcuts stay inside cards and hiding the chat cancels an outstanding Undo window", async ({ page }) => {
    const requests: string[] = [];
    await page.route("**/v1/drafts", route => {
      requests.push(route.request().postDataJSON().action);
      return route.fulfill({ json: draft });
    });
    const command = () => page.evaluate(() => window.SwarmChat!.receive({ type: "command", name: "submitQueue" }));
    const queues = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerKey"));
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    const field = card.locator("textarea");
    await field.fill("");
    await command();
    await expect(field).toBeEnabled();
    await field.fill("Edited here");
    await command();
    await expect(card.getByRole("button", { name: "Undo" })).toBeFocused();
    await command();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "setHidden", hidden: true }));
    await page.waitForTimeout(3150);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "setHidden", hidden: false }));
    expect(requests).toEqual(["read"]);
    expect(await queues()).toEqual([]);
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue("Edited here");
    const answers: unknown[] = [];
    await page.route("**/v1/decisions/msg_1", route => {
      if (route.request().method() === "POST") answers.push(route.request().postDataJSON());
      return route.fulfill({ json: [answers.length ? {
        ...decision, status: "answered_text", answer_message_id: "owner#4", answer_text: "Confirmed",
      } : decision] });
    });
    await visit(page, [tool({ decision_ids: ["msg_1"] })]);
    const custom = page.locator(".live-decision textarea");
    await custom.focus();
    await command();
    expect(answers).toEqual([]);
    await custom.fill("Deferred");
    await custom.press("Escape");
    await custom.fill("Confirmed");
    await command();
    await expect(page.locator(".live-decision")).toHaveClass(/is-settled/);
    await expect(page.locator(".live-decision .decision-pill-ans")).toHaveText("Confirmed");
    expect(answers).toEqual([{ text: "Confirmed" }]);
    expect(await queues()).toEqual([]);
  });

  test("losing the submission and status responses keeps edits until a confirmed refresh", async ({ page }) => {
    const attempts: string[] = [];
    let available = false;
    await page.route("**/v1/drafts", route => {
      const { action } = route.request().postDataJSON();
      attempts.push(action);
      if (attempts.length === 1) return route.fulfill({ json: draft });
      if (!available) return route.abort();
      return route.fulfill({ json: { ...draft, body: "Edited here", status: "submitted" } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await card.locator("textarea").fill("Edited here");
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card.getByRole("alert")).toContainText("Could not confirm");
    await expect(card.locator("textarea")).toHaveValue("Edited here");
    await expect(card.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Cancel" })).toBeDisabled();
    available = true;
    await card.getByRole("button", { name: "Refresh" }).click();
    await expect(card.getByRole("status")).toContainText("Submitted to Planner");
    expect(attempts).toEqual(["read", "send", "read", "read"]);
  });

  test("a receipt jumps to the exact reply and stays there as the chat updates @gate", async ({ page }) => {
    const ref = "owner#4";
    const answer = "Confirm the final version.";
    const messages = Array.from({ length: 36 }, (_, i) => ({
      id: "q" + i, ord: i + 2, ts: i + 101, kind: "user", text: i === 23 ? answer : "Update " + i,
      message_id: i === 23 ? ref : "other#" + i,
    }));
    await page.route("**/v1/decisions/msg_1", route => route.fulfill({ json: [
      { ...decision, status: "answered_text", answer_message_id: ref, answer_text: answer },
    ] }));
    await visit(page, [tool({ bubbles: [], decision_ids: ["msg_1"] }), ...messages]);
    const card = page.locator(".live-decision");
    const pill = card.locator("summary.decision-pill");
    const target = page.locator('[data-message-ref="owner#4"]');
    await expect(pill).toBeVisible();
    await expect(card).not.toContainText("owner#4");
    await expect(card.locator("a")).toHaveCount(0);
    await page.keyboard.press("Home");
    await expect(pill).toBeInViewport();
    await expect(target).not.toBeInViewport();
    // The jump should work even after any keyboard scroll has settled.
    await page.waitForTimeout(720);
    await pill.click();
    await card.locator('button.decision-jump-btn[data-answer-ref="owner#4"]').click();
    await expect(target).toBeInViewport();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", upsert: [
      { id: "next", ord: 40, ts: 140, kind: "agent", text: "Another reply" },
    ] }));
    await expect(page.getByText("Another reply")).toBeVisible();
    await expect(target).toBeInViewport();
    await expect(page.locator(".live-decision blockquote")).toHaveCount(0);
  });

  for (const type of ["ui-card", "visualize"] as const) {
    phone(type + " keeps long prompts readable above the composer @gate", async ({ page }) => {
      const prompt = "Summarize the current version. ".repeat(22) + "Use the final section.";
      const widget_code = type === "ui-card"
        ? '<ui-card><ui-actions><ui-button action="prompt: ' + prompt + '">Review</ui-button></ui-actions>' +
          "<ui-text>Review the selected entries.</ui-text>".repeat(24) + "</ui-card>"
        : '<button onclick="sendPrompt(\'' + prompt + '\')">Review</button><div style="height:720px">Results</div>';
      const history = Array.from({ length: 20 }, (_, i) => ({
        id: "q" + i, ord: i + 2, ts: i + 101, kind: "user", text: "Update " + i,
      }));
      await visit(page, [tool({ bubbles: [], widget: { type, widget_code } }), ...history]);
      await page.evaluate(() => {
        window.SwarmChat!.receive({ type: "init", lang: "en", platform: "ios", phone: true });
        window.SwarmChat!.receive({ type: "dock", height: 115, settled: true });
        window.SwarmChat!.scrollToItem!("tool", false);
      });
      const trigger = type === "ui-card" ? page.locator(".uic-actions button") : page.frameLocator(".widget-vis-frame").locator("button");
      await expect(trigger).toBeInViewport();
      await trigger.tap();
      const region = page.getByRole("region", { name: "Confirm message" });
      const preview = region.locator(".widget-confirm-text");
      await expect(preview).toHaveText(prompt);
      await expect.poll(() => region.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight - 115;
      })).toBe(true);
      const visibleMatch = () => preview.evaluate(el => {
        const active = CSS.highlights.get("chat-find-active");
        if (!active) return false;
        const hit = [...active][0].getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return hit.top >= Math.max(0, box.top) && hit.bottom <= Math.min(innerHeight - 115, box.bottom) &&
          el.contains(document.elementFromPoint(hit.x + hit.width / 2, hit.y + hit.height / 2));
      });
      expect(await page.evaluate(() => window.ChatFind!.find("final section").total)).toBe(1);
      await expect.poll(visibleMatch).toBe(true);
      await preview.evaluate(el => { el.scrollTop = 0; });
      await page.evaluate(() => window.ChatFind!.findStep(1));
      await expect.poll(visibleMatch).toBe(true);
      await page.evaluate(() => window.ChatFind!.findClear());
      expect(await preview.evaluate(el => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop > 0 && getComputedStyle(el).overflowY === "auto" &&
          Math.abs(el.scrollTop + el.clientHeight - el.scrollHeight) <= 1;
      })).toBe(true);
      await region.getByRole("button", { name: "Cancel" }).tap();
      await expect(region).toHaveCount(0);
      if (type === "ui-card") {
        await expect(trigger).toBeFocused();
        await expect(trigger).toBeInViewport();
        await page.keyboard.press("Enter");
        await expect(region).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(preview).toBeFocused();
        expect(await preview.evaluate(el => el.scrollTop)).toBe(0);
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
        await expect(trigger).toBeInViewport();
      }
      expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "send"))).toEqual([]);
    });
  }

  test("answered decisions keep member names and the receipt pill has just one target", async ({ page }) => {
    await page.route("**/v1/decisions/msg_1", route => route.fulfill({ json: [
      { ...decision, status: "answered_tap", chose: 0, answer_text: "Ask @peer", answer_message_id: "owner#4" },
    ] }));
    await visit(page, [tool({ decision_ids: ["msg_1"] })]);
    const card = page.locator(".live-decision");
    await expect(card).toHaveClass(/is-settled/);
    const answer = card.locator(".decision-pill-ans");
    await expect(answer).toHaveText("Ask Reviewer");
    await expect(card).not.toContainText("owner#4");
    await expect(card.locator("a")).toHaveCount(0);
    await expect(answer.locator(".member-ref")).toHaveText("Reviewer");
    await expect(card.locator("summary [role=link]")).toHaveCount(0);
    await card.locator("summary").click();
    await expect(card.locator(".decision-receipt-meta .member-ref")).toHaveText("Planner");
    await expect(card.locator(".decision-receipt-opts .member-ref")).toHaveText("Reviewer");
    await card.locator('button.decision-jump-btn[data-answer-ref="owner#4"]').click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember"))).toEqual([]);
    const peer = card.locator("blockquote").getByRole("link", { name: "Reviewer" });
    await peer.click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember").map(m => m.sessionId))).toEqual(["review"]);
  });

  test("settled decisions fold into single-row pills, suppress duplicate card_action, and handle terminal states @gate", async ({ page }) => {
    const crossCard = {
      ...decision,
      message_id: "msg_1",
      owner: "owner",
      question: "Allow Teams virtual mic in simulator?",
      card_design: { layout: "decision", options: [
        { id: "allow_teams", label: "Allow Teams mic" },
        { id: "skip", label: "Skip voice checks" },
      ] },
      status: "answered_tap",
      chose: 0,
      answer_message_id: "owner#10",
      answer_text: 'Pressed the button "Allow Teams mic" (action_id: allow_teams) on card msg_1.',
    };
    const selfCard = {
      ...decision,
      message_id: "msg_2",
      owner: "self-agent",
      question: "Switch simulator to Jump Desktop Microphone?",
      card_design: { layout: "decision", options: [
        { id: "allow_jump", label: "Allow Jump mic" },
        { id: "skip", label: "Skip voice checks" },
      ] },
      status: "answered_tap",
      chose: 0,
      answer_message_id: "self-agent#12",
      answer_text: 'Pressed the button "Allow Jump mic" (action_id: allow_jump) on card msg_2.',
    };
    const withdrawnCard = {
      ...decision,
      message_id: "msg_3",
      owner: "self-agent",
      question: "Still need to run audio check?",
      card_design: { layout: "decision", options: [
        { id: "run", label: "Run check", line: "Re-runs audio suite", pro: "Confirms mic path", con: "Adds 2 min" },
        { id: "skip", label: "Skip check", warn: "Leaves voice untested" },
      ] },
      status: "withdrawn",
    };
    const revisedCard = {
      ...decision,
      message_id: "msg_4",
      owner: "owner",
      question: "Old wording?",
      status: "revised",
      revised_by: "msg_99",
    };
    await page.route("**/v1/decisions/msg_1", route => route.fulfill({ json: [crossCard, selfCard, withdrawnCard, revisedCard] }));
    const items = [
      tool({ ids: ["msg_1"], head_id: "msg_1", decision_ids: ["msg_1", "msg_2", "msg_3", "msg_4"], bubbles: ["Please approve below:"] }),
      // Local press for msg_2 MUST be suppressed because msg_2 is rendered by DecisionStack above.
      { id: "u-press-self", ord: 2, ts: 102, kind: "user", text: 'Pressed the button "Allow Jump mic" (action_id: allow_jump) on card msg_2.' },
      // Follow-up agent reply MUST still be its own separate turn after the suppressed press.
      { id: "m-after", ord: 3, ts: 103, kind: "tool", tool: { name: "user_message", status: "done", msg: { ids: ["msg_5"], head_id: "msg_5", bubbles: ["Forwarded approval."], last_message: true } } },
      // Press for an unloaded older card msg_900 MUST keep fallback card_action visibility.
      { id: "u-press-unloaded", ord: 4, ts: 104, kind: "user", text: 'Pressed the button "Older pick" (action_id: old_pick) on card msg_900.' },
    ];
    await page.goto("/index.html?demo=none&platform=ios");
    await page.evaluate(({ items }) => {
      window.SwarmChat!.receive({ type: "init", platform: "ios", phone: true, lang: "en" });
      window.SwarmChat!.receive({
        type: "setSession",
        sessionId: "project",
        state: "idle",
        look: { name: "self-agent", shape: "bulb", color: "#0d9488" },
        members: [
          { name: "owner", label: "Planner", conversation: "plan", shape: "spark", color: "#8b5cf6", state: "idle" },
          { name: "self-agent", label: "Current", conversation: "project", shape: "bulb", color: "#0d9488", state: "idle" },
        ],
        items,
      });
    }, { items });

    const cards = page.locator(".live-decision");
    await expect(cards).toHaveCount(4);

    // 1. Cross-thread settled card: single-row pill, shadowless, shows peer icon only, no raw @id/#seq/blue link.
    const cross = cards.nth(0);
    await expect(cross).toHaveClass(/is-settled/);
    await expect(cross.locator(".decision-pill-who")).toHaveCount(1);
    await expect(cross.locator(".decision-pill-ans")).toHaveText("Allow Teams mic");
    await expect(cross).not.toContainText("@owner");
    await expect(cross).not.toContainText("owner#10");
    await expect(cross.locator("a")).toHaveCount(0);
    expect(await cross.evaluate(el => getComputedStyle(el).boxShadow)).toBe("none");

    // 2. Local-thread settled card: omits redundant self-owner icon, strips boilerplate protocol text on expand.
    const self = cards.nth(1);
    await expect(self).toHaveClass(/is-settled/);
    await expect(self.locator(".decision-pill-who")).toHaveCount(0);
    await expect(self.locator(".decision-pill-ans")).toHaveText("Allow Jump mic");
    await self.locator("summary").click();
    await expect(self.locator(".decision-receipt-q")).toHaveText("Switch simulator to Jump Desktop Microphone?");
    await expect(self.locator(".decision-receipt-opt.is-chosen")).toContainText("Allow Jump mic");
    await expect(self).not.toContainText("Pressed the button");
    await expect(self.locator(".decision-jump-btn")).toHaveCount(0);

    // 3. Withdrawn card: muted pill, expands to offer Answer anyway which reopens options.
    const withdrawn = cards.nth(2);
    await expect(withdrawn).toHaveClass(/is-settled/);
    await expect(withdrawn.locator(".decision-pill-ans")).toHaveText("Withdrawn");
    await withdrawn.locator("summary").click();
    await withdrawn.getByRole("button", { name: "Answer anyway" }).click();
    await expect(withdrawn).not.toHaveClass(/is-settled/);
    await expect(withdrawn.locator(".icard-radio")).toHaveCount(2);
    // Open option pro/con notes stay quiet plain text (no loud green/red pill fill); warn keeps subtle amber tint.
    const openNoteStyles = await withdrawn.evaluate(el => ({
      proBg: getComputedStyle(el.querySelector(".icard-note-tag.kind-pro")!).backgroundColor,
      conBg: getComputedStyle(el.querySelector(".icard-note-tag.kind-con")!).backgroundColor,
      warnBg: getComputedStyle(el.querySelector(".icard-note-tag.kind-warn")!).backgroundColor,
    }));
    expect(openNoteStyles.proBg).toBe("rgba(0, 0, 0, 0)");
    expect(openNoteStyles.conBg).toBe("rgba(0, 0, 0, 0)");
    expect(openNoteStyles.warnBg).not.toBe("rgba(0, 0, 0, 0)");

    // 4. Revised card: muted pill, no leaked msg_99 ID.
    const revised = cards.nth(3);
    await expect(revised).toHaveClass(/is-settled/);
    await expect(revised.locator(".decision-pill-ans")).toHaveText("Updated");
    await expect(revised).not.toContainText("msg_99");

    // 5. Duplicate card_action for msg_2 is suppressed; fallback for unloaded msg_900 remains; follow-up reply stays visible.
    const events = page.locator('.chat-event[data-event-kind="card_action"]');
    await expect(events).toHaveCount(1);
    await expect(events.first()).toContainText('Selected "Older pick"');
    await expect(page.getByText("Forwarded approval.")).toBeVisible();
  });

  test("card prose links members, while mentions in actions keep the original target", async ({ page }) => {
    const widget_code = '<ui-card><ui-text>Ask **@peer** or @unknown for &lt;details&gt;</ui-text>' +
      '<ui-item title="Send to @peer" action="copy: Ask @peer"></ui-item>' +
      '<ui-actions><ui-button action="prompt: Ask @peer">Ask @peer</ui-button></ui-actions></ui-card>';
    await visit(page, [tool({ widget: { type: "ui-card", widget_code } })]);
    const card = page.locator(".uic-card");
    await expect(card.locator(".uic-text")).toHaveText("Ask Reviewer or @unknown for <details>");
    await expect(card.locator(".uic-text details")).toHaveCount(0);
    await card.locator("strong").getByRole("link", { name: "Reviewer" }).press("Enter");
    await expect(card.locator("button [role=link]")).toHaveCount(0);
    await card.getByRole("button", { name: "Send to Reviewer" }).click();
    expect(await page.evaluate(() => window.__swarmSent.findLast(m => m.action === "copyText")?.text)).toBe("Ask @peer");
    await card.getByRole("button", { name: "Ask Reviewer" }).click();
    await expect(card.getByRole("region", { name: "Confirm message" })).toContainText("Ask @peer");
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember").map(m => m.sessionId))).toEqual(["review"]);
  });

  test("card badges, facts, values and captions resolve people without changing action data @gate", async ({ page }) => {
    const widget_code = '<ui-card><ui-header title="Ask @peer" badge="@peer"/><ui-badge>@peer</ui-badge>' +
      '<ui-fact label="Lead" value="@peer"/><ui-kv label="Owner" value="@peer"/>' +
      '<ui-item title="Review" value="@peer"/><ui-item title="Copy" value="@peer" action="copy: Notify @peer"/>' +
      '<ui-total label="Notify" value="@peer"/><ui-faces names="@peer"><ui-face name="@peer"/></ui-faces>' +
      '<ui-chart caption="Results for @peer"><ui-point label="@peer" value="3"/></ui-chart>' +
      '<ui-route from="@peer" to="@unknown" names="true"/><ui-versus home="@peer" away="Guest"/></ui-card>';
    await visit(page, [tool({ widget: { type: "ui-card", widget_code } })]);
    const card = page.locator(".uic-card");
    await expect(card.locator(".uic-title")).toHaveText("Ask Reviewer");
    expect(await card.innerText()).not.toContain("@peer");
    await expect(card.locator(".uic-badge .member-ref")).toHaveText(["Reviewer", "Reviewer"]);
    await expect(card.locator(".uic-fact-val .member-ref, .uic-kv-v .member-ref, .uic-item-val .member-ref"))
      .toHaveText(["Reviewer", "Reviewer", "Reviewer", "Reviewer"]);
    await expect(card.locator(".uic-route")).toContainText("@unknown");
    await expect(card.locator(".uic-face-chip")).toHaveAttribute("title", "Reviewer");
    await expect(card.locator(".uic-chart")).toHaveAccessibleName("Results for Reviewer");
    await expect(card.locator("button [role=link]")).toHaveCount(0);
    await card.locator(".uic-kv-v").getByRole("link", { name: "Reviewer" }).click();
    await card.getByRole("button", { name: "Copy Reviewer" }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember").map(m => m.sessionId))).toEqual(["review"]);
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").map(m => m.text))).toEqual(["Notify @peer"]);
  });

  phone("badges and trailing values keep both the label and the named person visible @gate", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    const widget_code = '<ui-card><ui-header title="Assigned" badge="@peer"/><ui-badge>@peer</ui-badge>' +
      '<ui-fact label="Lead" value="@peer"/><ui-kv label="Owner" value="@peer"/>' +
      '<ui-item title="Review" value="@peer"/><ui-total label="Notify" value="@peer"/></ui-card>';
    await visit(page, [tool({ widget: { type: "ui-card", widget_code } })]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "init", platform: "ios", phone: true }));
    const label = "Release planning and verification team";
    await page.evaluate(members => window.SwarmChat!.receive({ type: "patch", members }),
      [members[0], { ...members[1], label }]);
    const people = page.locator(".uic-card .member-ref");
    await expect(people).toHaveText(Array(6).fill(label));
    const spills = await page.locator(".uic-card, .uic-card .member-ref, .uic-card .uic-item-title, .uic-card .uic-kv-k, .uic-card .uic-title")
      .evaluateAll(nodes => nodes.filter(el => {
        const rect = el.getBoundingClientRect();
        const card = el.closest(".uic-card")!.getBoundingClientRect();
        return rect.left < card.left - 1 || rect.right > card.right + 1 || rect.right > innerWidth ||
          el.scrollWidth > el.clientWidth + 1 || rect.width === 0;
      }).map(el => el.className));
    expect(spills).toEqual([]);
  });

  test("compact card fields and reply chips resolve names while sending original text @gate", async ({ page }) => {
    const card = { blocks: [
      { type: "fields", fields: [{ label: "@peer", value: "Member" }] },
      { type: "columns", columns: [{ label: "Owner", value: "@peer" }, { label: "@peer", value: "Assigned" }] },
      { type: "table", headers: ["@peer", "Status"], rows: [["@peer", "Active"]] },
      { type: "progress", label: "Ask @peer", value: 16 },
    ] };
    await visit(page, [tool({ card, suggested_replies: ["Ask @peer"] })]);
    const chip = page.locator(".qr-chip");
    await expect(page.locator(".icard-col-val").first()).toHaveText("Reviewer");
    await expect(page.locator(".icard")).not.toContainText("@peer");
    await expect(chip).toHaveText("Ask Reviewer");
    await expect(chip.getByRole("link")).toHaveCount(0);
    const label = "Planning <Team> & Review";
    await page.evaluate(members => window.SwarmChat!.receive({ type: "patch", members }),
      [members[0], { ...members[1], label }]);
    await expect(page.locator(".icard-table td").first()).toHaveText(label);
    await expect(chip).toHaveText("Ask " + label);
    await expect(page.locator("team")).toHaveCount(0);
    await chip.click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "send").map(m => m.text))).toEqual(["Ask @peer"]);
  });

  test("Find places a waiting question after matching messages and clears hidden choices @gate", async ({ page }) => {
    const title = "Use the compact layout?";
    const question = { id: "ticket", title, options: [{ id: "later", name: "Not yet" }, { id: "now", name: "Continue" }] };
    const rows = Array.from({ length: 26 }, (_, i) => ({
      id: "note-" + i, ord: i + 1, ts: 103 + i, kind: "user", text: i === 0 ? title : "Note " + i,
    }));
    await visit(page, rows);
    await page.evaluate(question => window.SwarmChat!.receive({ type: "patch", question }), question);
    const card = page.locator(".question-card.live");
    await expect(card).toBeVisible();
    const first = page.locator('[data-block-id="note-0"]');
    expect(await page.evaluate(() => window.ChatFind!.find("compact layout").total)).toBe(2);
    await expect(first).toBeInViewport();
    expect(await page.evaluate(() => window.ChatFind!.findStep(1).index)).toBe(2);
    await expect(card).toBeInViewport();
    expect(await page.evaluate(() => window.ChatFind!.find("Not yet").total)).toBe(1);
    await expect(card.getByRole("button", { name: "Not yet" })).toBeInViewport();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "answer"))).toEqual([]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", question: null }));
    await expect(card).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.__swarmSent.findLast(m => m.action === "findResult")?.total)).toBe(0);
    expect(await page.evaluate(() => CSS.highlights.has("chat-find-active"))).toBe(false);
  });

  phone("Find keeps a single match as a question becomes a receipt and then history @gate", async ({ page }) => {
    const title = "Keep the detailed view?";
    const question = { id: "form", questions: [{ key: "layout", title, options: [
      { id: "keep", name: "Keep it" }, { id: "change", name: "Change it" },
    ] }] };
    const ask = { id: "ask", ord: 2, ts: 103, kind: "tool", tool: { name: "ask_question", status: "running",
      args: JSON.stringify({ questions: [{ question: title }] }) } };
    await visit(page, [{ id: "start", ord: 1, ts: 101, kind: "user", text: "Review these changes." }, ask]);
    await page.evaluate(() => window.ChatFind!.find("detailed view"));
    const current = () => page.evaluate(() => {
      const range = [...(CSS.highlights.get("chat-find-active") ?? [])][0];
      const slot = range?.startContainer.parentElement?.closest("[data-slot]");
      return [window.__swarmSent.findLast(m => m.action === "findResult")?.total,
        range?.toString() ?? null, slot?.getAttribute("data-slot") ?? null];
    });
    await page.evaluate(question => window.SwarmChat!.receive({ type: "patch", question }), question);
    const card = page.locator(".question-card.live");
    await expect.poll(current).toEqual([1, "detailed view", "question"]);
    await card.getByRole("button", { name: "Keep it" }).tap();
    await card.getByRole("button", { name: "Submit" }).tap();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "answer").map(m => m.payload)))
      .toEqual([JSON.stringify({ answers: { layout: "keep" } })]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", question: null }));
    await expect(page.locator('[data-slot="question"] .question-card.answered')).toContainText("Keep it");
    await expect.poll(current).toEqual([1, "detailed view", "question"]);
    const done = { ...ask, tool: { ...ask.tool, status: "done", output: "A1: Keep it" } };
    await page.evaluate(done => window.SwarmChat!.receive({ type: "patch", upsert: [done] }), done);
    await expect.poll(current).toEqual([1, "detailed view", "blocks"]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", remove: ["ask"] }));
    await expect.poll(current).toEqual([0, null, null]);
  });

  for (const selected of [2, 3]) {
    test("Find keeps occurrence " + selected + " when a repeated question moves into history @gate", async ({ page }) => {
      const title = "Keep the compact layout?";
      const question = { id: "form", questions: [{ key: "layout", title, options: [
        { id: "keep", name: "Keep it" }, { id: "change", name: "Change it" },
      ] }] };
      const rows = Array.from({ length: 35 }, (_, i) => ({
        id: "note-" + i, ord: i + 1, ts: 103 + i, kind: "user", text: i === 0 || i === 12 ? title : "Note " + i,
      }));
      const ask = { id: "ask", ord: 36, ts: 138, kind: "tool", tool: { name: "ask_question", status: "running",
        args: JSON.stringify({ questions: [{ question: title }] }) } };
      await visit(page, [...rows, ask]);
      await page.evaluate(question => window.SwarmChat!.receive({ type: "patch", question }), question);
      const card = page.locator(".question-card.live");
      await expect(card).toBeVisible();
      expect(await page.evaluate(() => window.ChatFind!.find("compact layout").total)).toBe(3);
      expect(await page.evaluate(selected => window.ChatFind!.findStep(selected === 3 ? -1 : 1).index, selected)).toBe(selected);
      if (selected === 2) await page.evaluate(() => window.SwarmChat!.receive({ type: "command", name: "scrollToBottom" }));
      await expect(card).toBeInViewport();
      await card.getByRole("button", { name: "Keep it" }).click();
      await card.getByRole("button", { name: "Submit" }).click();
      const current = () => page.evaluate(() => {
        const range = [...(CSS.highlights.get("chat-find-active") ?? [])][0];
        const target = range?.startContainer.parentElement?.closest<HTMLElement>("[data-block-id], [data-slot]");
        const last = window.__swarmSent.findLast(m => m.action === "findResult");
        return [last?.index, last?.total, range?.toString(), target?.dataset.blockId || target?.dataset.slot];
      });
      await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", question: null }));
      await expect(page.locator('[data-slot="question"] .question-card.answered')).toContainText("Keep it");
      await expect.poll(current).toEqual([selected, 3, "compact layout", selected === 2 ? "note-12" : "question"]);
      const done = { ...ask, tool: { ...ask.tool, status: "done", output: "A1: Keep it" } };
      await page.evaluate(done => window.SwarmChat!.receive({ type: "patch", upsert: [done] }), done);
      await expect(page.locator('[data-block-id="ask"] .question-answer')).toHaveText("Keep it");
      await expect.poll(current).toEqual([selected, 3, "compact layout", selected === 2 ? "note-12" : "ask"]);
      if (selected === 3) await expect(page.locator('[data-block-id="ask"] .question-title')).toBeInViewport();
      expect(await page.evaluate(() => window.ChatFind!.findStep(1).index)).toBe(selected === 3 ? 1 : 3);
    });
  }

  test("question choices keep IDs and typed answers through a member rename", async ({ page }) => {
    const question = { id: "question", questions: [
      { key: "reviewer", title: "Ask @peer?", options: [{ id: "select", name: "Ask @peer" }], other: "reason" },
    ] };
    await visit(page, [tool({})]);
    await page.evaluate(question => window.SwarmChat!.receive({ type: "patch", question }), question);
    const card = page.locator(".question-card.live");
    await expect(card.locator(".question-title")).toHaveText("Ask Reviewer?");
    const pick = card.locator(".question-opt");
    await expect(pick.getByRole("link")).toHaveCount(0);
    await pick.click();
    await card.locator("textarea").fill("Discuss with @peer");
    await page.evaluate(members => window.SwarmChat!.receive({ type: "patch", members }),
      [members[0], { ...members[1], label: "Editor" }]);
    await expect(pick.locator(".question-opt-name")).toHaveText("Ask Editor");
    await expect(pick).toHaveAccessibleName("Ask Editor");
    await expect(pick.locator(".question-mark .sym")).toHaveText("radio_button_checked");
    await expect(pick).toHaveAttribute("aria-pressed", "true");
    await expect(card.locator("textarea")).toHaveValue("Discuss with @peer");
    await card.getByRole("button", { name: "Submit" }).click();
    const replies = await page.evaluate(() => window.__swarmSent.filter(m => m.action === "answer").map(m => m.payload));
    expect(replies).toEqual([JSON.stringify({ answers: { reviewer: "select", reason: "Discuss with @peer" } })]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", question: null }));
    await expect(page.locator(".question-card.answered .question-answer")).toHaveText("Ask Editor, Discuss with Editor");
  });

  test("pending quotes and completed checklists update when a member becomes known", async ({ page }) => {
    const pending = { id: "pending", kind: "user", local: "failed", text: "> Ask @worker\n\nReview @worker", ts: 75, ord: 0 };
    const plan = { id: "steps", ord: 1, ts: 76, kind: "tool", tool: { name: "update_steps", status: "done",
      steps: [{ title: "Ask @worker", status: "completed" }] } };
    await visit(page, [pending, plan, { ...tool({}), id: "final", ord: 2 }]);
    const quote = page.locator(".pending-quote-text"), check = page.locator(".check-title");
    await expect(quote).toHaveText("Ask @worker");
    await expect(check).toHaveText("Ask @worker");
    await page.evaluate(members => window.SwarmChat!.receive({ type: "patch", members }),
      [...members, { ...members[1], name: "worker", label: "Editor" }]);
    await expect(quote).toHaveText("Ask Editor");
    await expect(check).toHaveText("Ask Editor");
    await expect(check.getByRole("link")).toHaveCount(0);
    await expect(page.locator(".pending-text")).toContainText("Editor");
  });

  test("long member names fit decision choices, prose and buttons at phone width @gate", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 852 });
    await page.route("**/v1/decisions/msg_1", route => route.fulfill({ json: [decision] }));
    const widget_code = '<ui-card><ui-text>Review by @peer</ui-text>' +
      '<ui-actions><ui-button action="copy: Ask @peer">Ask @peer</ui-button></ui-actions></ui-card>';
    await visit(page, [
      tool({ decision_ids: ["msg_1"] }),
      { ...tool({ ids: ["msg_2"], head_id: "msg_2", widget: { type: "ui-card", widget_code } }), id: "later", ord: 2, ts: 101 },
    ]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "init", platform: "ios", lang: "en", phone: true }));
    const label = "Release planning and verification team";
    await page.evaluate(members => window.SwarmChat!.receive({ type: "patch", members }), [members[0], { ...members[1], label }]);
    const names = page.locator(".icard-radio .member-ref, .uic-card .member-ref");
    await expect(names).toHaveText([label, label, label]);
    expect(await names.evaluateAll(chips => chips.map(el => {
      const rect = el.getBoundingClientRect();
      const outer = el.closest("button, .uic-card")!.getBoundingClientRect();
      return rect.left >= outer.left && rect.right <= outer.right + 1 &&
        outer.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
    }))).toEqual([true, true, true]);
    await page.getByRole("link", { name: label }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "openMember").map(m => m.sessionId))).toEqual(["review"]);
  });

  test("a local card can copy metadata and confirm a news prompt without enabling links @gate", async ({ page }) => {
    const widget_code = '<ui-card><ui-actions>' +
      '<ui-button action="copy: metadata: abc">Copy label</ui-button>' +
      '<ui-button action="prompt: News: item">Review news</ui-button>' +
      '</ui-actions><ui-actions>' +
      '<ui-button action="copy: https://example.com">Address</ui-button>' +
      '<ui-button action="prompt: x_javascript:run">Blocked</ui-button>' +
      '</ui-actions></ui-card>';
    await visit(page, [tool({ widget: { type: "ui-card", widget_code } })]);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const sent = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "send").map(m => m.text));
    await expect(button("Address")).toBeDisabled();
    await expect(button("Blocked")).toBeDisabled();
    await expect(button("Copy label")).toBeEnabled();
    await button("Copy label").click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").map(m => m.text))).toEqual(["metadata: abc"]);
    await button("Review news").click();
    const confirmation = page.getByRole("region", { name: "Confirm message" });
    await expect(confirmation).toContainText("News: item");
    expect(await sent()).toEqual([]);
    await confirmation.getByRole("button", { name: "Send" }).click();
    expect(await sent()).toEqual(["News: item"]);
  });

  test("chart inspection stays local and a prompt waits for keyboard confirmation", async ({ page }) => {
    const widget_code = '<ui-card><ui-chart kind="bars"><ui-point label="One" value="17.25"></ui-point><ui-point label="Two" value="31"></ui-point></ui-chart>' +
      '<ui-chart kind="line"><ui-point label="Low" value="-12.5"></ui-point><ui-point label="High" value="10"></ui-point></ui-chart>' +
      '<ui-actions><ui-button action="prompt: Review the chart">Review chart</ui-button></ui-actions></ui-card>';
    await visit(page, [tool({ widget: { type: "ui-card", widget_code } })]);
    const chart = page.locator(".uic-chart.is-bars");
    await chart.hover({ position: { x: 22, y: 36 } });
    await expect(chart.getByRole("status")).toHaveText("One 17.25");
    await chart.press("ArrowRight");
    await expect(chart.getByRole("status")).toHaveText("Two 31");
    await chart.press("Escape");
    await expect(chart.getByRole("status")).toHaveCount(0);
    const line = page.locator(".uic-chart.is-line");
    await line.press("ArrowRight");
    await expect(line.getByRole("status")).toHaveText("Low -12.5");
    const press = page.getByRole("button", { name: "Review chart" });
    const confirmation = page.getByRole("region", { name: "Confirm message" });
    await press.click();
    await expect(confirmation).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(confirmation).toHaveCount(0);
    const sends = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "send").map(m => m.text));
    expect(await sends()).toEqual([]);
    await press.click();
    await expect(confirmation).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(confirmation).toHaveCount(0);
    expect(await sends()).toEqual(["Review the chart"]);
  });
});
