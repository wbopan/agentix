// Drive the shell and app pages through a real Node Hub with a controlled local engine.
import { expect, test, webkit, type Page } from "@playwright/test";
import { composeQuoted, MAX_QUOTE_LENGTH, normalizeQuote, previewQuote, quoteLines, splitQuotedDraft } from "../src/shell/quote";
import { buildHub, startHub, type TestHub } from "./support/hub";

test.describe.configure({ mode: "serial" });

let hub: TestHub;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  buildHub();
  hub = await startHub();
});
test.afterAll(async () => { await hub?.close(); });

// Start a pinned worker through the board, then send its first user message.
let worker = 0;
async function newConversation(text: string, board = hub, pin = "toplevel", creator = "everything"): Promise<string> {
  const id = `worker-${++worker}`;
  const headers = { Authorization: `Bearer ${board.token}`, "Content-Type": "application/json" };
  const spawn = await fetch(`${board.url}/api/agents/${creator}/call`, {
    method: "POST", headers,
    body: JSON.stringify({ tool: "spawn", args: {
      id, name: text, channel: id, brief_title: text, brief: text, repo: "none", pin, model: "claude-code/opus",
    } }),
  });
  expect(await spawn.json()).toMatchObject({ isError: false });
  const agent = async () => (await fetch(`${board.url}/api/agents/${id}`, { headers })).json();
  await expect.poll(agent).toMatchObject({ session_id: expect.any(String), state: "idle" });
  const sid = (await agent()).session_id;
  const message = await fetch(`${board.url}/v1/sessions/${sid}/messages`, {
    method: "POST", headers, body: JSON.stringify({ text }),
  });
  expect(message.ok).toBeTruthy();
  return sid;
}

async function signIn(page: Page, route = "") {
  await page.goto(`${hub.url}/?token=${encodeURIComponent(hub.token)}`);
  await expect(page.locator("#shell")).toBeVisible();
  if (route) await page.evaluate((h) => { location.hash = h; }, route);
}

const chatFrame = (page: Page) => page.frameLocator('#frames iframe[src="/app/index.html"]');

test("home promotion keeps the sending tab mounted and the other tab's draft and quote @gate", async ({ page, context }) => {
  const fresh = await startHub();
  const other = await context.newPage();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    for (const tab of [page, other]) {
      await tab.goto(fresh.url + "/?token=" + encodeURIComponent(fresh.token));
      await expect(tab).toHaveURL(/#\/chat\/home-everything$/);
      await expect(tab.locator("#bar-title")).toHaveText("Everything");
    }
    await other.fill("#draft", "Second question");
    await chatFrame(other).locator("body").evaluate(() => {
      window.webkit!.messageHandlers!.swarm.postMessage({ action: "composerQuote", text: "An excerpt" });
    });
    await expect(other.locator(".composer-quote-text")).toHaveText("An excerpt");

    // Let the real list event reach both tabs before the first POST response.
    await page.route("**/v1/sessions/home-everything/messages", async route => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    });
    const listed = page.waitForResponse(r => new URL(r.url()).pathname === "/v1/sessions");
    await page.fill("#draft", "First question");
    await page.click("#send");
    const bubble = await chatFrame(page).locator(".block-user").elementHandle();
    await page.fill("#draft", "Follow-up");
    await listed;
    await expect(other).toHaveURL(/#\/chat\/conv-\d+$/);
    await expect.soft(other.locator("#draft")).toHaveValue("Second question");
    await expect.soft(other.locator(".composer-quote-text")).toHaveText("An excerpt");
    expect.soft(await bubble.evaluate(el => el.isConnected)).toBe(true);
    release();
    await expect(page).toHaveURL(other.url());
    await expect(page.locator("#send")).toBeEnabled();
    await expect(page.locator("#draft")).toHaveValue("Follow-up");
    expect(await bubble.evaluate(el => el.isConnected)).toBe(true);
    await expect(chatFrame(page).locator(".block-user")).toHaveCount(1);

    // The other tab keeps its composer even if a later recycle happens while it is on a different page.
    const id = page.url().split("#/chat/")[1];
    fresh.makeRecycleEligible(id);
    await other.click('a[href="#/channels"]');
    await expect(other).toHaveURL(/#\/channels$/);
    await page.click("#send");
    await expect(page).not.toHaveURL(new RegExp("#/chat/" + id + "$"));
    const next = new URL(page.url()).hash;
    await expect(other.locator("#side nav > a.agent").first()).toHaveAttribute("href", next);
    await expect(other).toHaveURL(/#\/channels$/);
    await other.click(`a[href="${next}"]`);
    await expect(other.locator("#draft")).toHaveValue("Second question");
    await expect(other.locator(".composer-quote-text")).toHaveText("An excerpt");
  } finally {
    release();
    await other.close();
    await fresh.close();
  }
});

test("sign-in page, then the shell @gate", async ({ page }) => {
  await page.goto(hub.url);
  await expect(page.locator('input[name="token"]')).toBeVisible();
  await page.fill('input[name="token"]', "not-the-token");
  await page.click('button[type="submit"]');
  await expect(page.locator(".failed")).toBeVisible();
  await page.fill('input[name="token"]', hub.token);
  await page.click('button[type="submit"]');
  await expect(page.locator("#shell")).toBeVisible();
  await expect(page.locator("#bar-title")).toHaveText("Everything");
  await expect(page).toHaveTitle("Everything - Agentix");
  const frame = page.locator("#frames iframe");
  await expect(frame).toHaveAttribute("src", "/app/index.html");
  await expect.poll(() => page.evaluate(() => {
    const w = (document.querySelector("#frames iframe") as HTMLIFrameElement).contentWindow as any;
    return Boolean(w.webkit?.messageHandlers?.swarm && w.AGENTIX_API === location.origin);
  })).toBe(true);
});

test("legacy links open the single ready home without starting an engine @gate", async ({ page }) => {
  await signIn(page, "#/new");
  await expect(page).toHaveURL(/#\/chat\/home-everything$/);
  await expect(page.locator("#new-chat")).toHaveCount(0);
  await expect(page.locator("#side nav > a").first()).toContainText("Everything");
  await expect(page.locator("#side .row-title", { hasText: "Everything" })).toHaveCount(1);
  await expect(page.locator("#draft")).toHaveAttribute("placeholder", "Ask anything");
  await expect(page.locator("#send")).toBeDisabled();
  await page.reload();
  await expect(page.locator("#bar-title")).toHaveText("Everything");
  expect(hub.sessions.size).toBe(0);
});

test("first send binds the home agent and keeps its row selected @gate", async ({ page }) => {
  await signIn(page, "#/new");
  await page.fill("#draft", "Plan the release notes");
  await expect(page.locator("#send")).toBeEnabled();
  await page.press("#draft", "Enter");
  await expect(page).toHaveURL(/#\/chat\/conv-\d+$/);
  const id = decodeURIComponent(page.url().split("#/chat/")[1]);
  const made = hub.seen.find((r) => r.method === "POST" && r.path === "/v1/sessions");
  expect(made?.body).toMatchObject({ text: expect.stringContaining("Plan the release notes"), agent: "everything", engine: "claude", model: "opus", device: "Web" });
  expect(made?.body.text).toContain("Load the everything skill");
  const row = page.locator('#side nav > a.agent').first();
  await expect(row).toHaveAttribute("href", "#/chat/" + id);
  await expect(row).toHaveClass(/\bon\b/);
  await expect(row.locator(".row-title")).toHaveText("Everything");
  await expect(row.locator(".row-sub")).toHaveText("Plan the release notes");
  await expect(row.locator(".row-mark svg.badge")).toHaveCount(1);
  await expect(page.locator("#bar-title")).toHaveText("Everything");
  await expect(page.locator("#bar-mark svg.badge")).toHaveCount(1);
  await expect(chatFrame(page).locator(".block-user").first()).toContainText("Plan the release notes");
  await expect(chatFrame(page).locator(".block-user").first()).not.toContainText("agentix-handoff");
  await expect(chatFrame(page).locator(".block-user")).toHaveCount(1);
  await expect(chatFrame(page).locator('[data-event-kind="recycled"]')).toHaveCount(0);
  await expect(page.locator("#draft")).toHaveValue("");
  await page.goto(hub.url + "/#/chat/home-everything");
  await expect(page).toHaveURL(new RegExp("#/chat/" + id + "$"));
  await expect(page.locator("#side .row-title", { hasText: "Everything" })).toHaveCount(1);
  expect(hub.sessions.size).toBe(1);
});

test("Command-N follows the first send after leaving and reopening Everything @gate", async ({ page }) => {
  const fresh = await startHub();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const workerID = await newConversation("Other chat", fresh);
    await page.goto(fresh.url + "/?token=" + encodeURIComponent(fresh.token));
    await expect(page).toHaveURL(/#\/chat\/home-everything$/);
    const draft = page.locator("#draft");
    let started!: (id: string) => void;
    const loading = new Promise<string>(resolve => { started = resolve; });
    await page.route(/\/v1\/sessions\/conv-\d+\?limit=80$/, async route => {
      const id = new URL(route.request().url()).pathname.split("/").pop()!;
      if (id === workerID) return route.continue();
      const response = await route.fetch();
      started(id);
      await held;
      await route.fulfill({ response });
    });
    await draft.fill("First question");
    await page.click("#send");
    const home = await loading;
    await draft.fill("Follow-up");
    await page.click(`a[href="#/chat/${workerID}"]`);
    await expect(chatFrame(page).locator(".block-user").first()).toContainText("Other chat");
    await chatFrame(page).locator("body").click({ position: { x: 10, y: 10 } });
    await page.keyboard.press("Meta+n");
    await expect(draft).toHaveValue("Follow-up");
    release();
    await expect(page).toHaveURL(fresh.url + "/#/chat/" + home);
    await expect(draft).toHaveValue("Follow-up");
    await expect(draft).toBeFocused();
    await expect(chatFrame(page).locator(".block-user").first()).toContainText("First question");
  } finally {
    release();
    await fresh.close();
  }
});

test("Command-N returns to Everything and focuses its draft @gate", async ({ page }) => {
  const sid = await newConversation("Shortcut target");
  await signIn(page);
  const draft = page.locator("#draft");
  await expect(page.locator("#bar-title")).toHaveText("Everything");
  const home = page.url();
  await draft.fill("Home draft");
  await page.click(`a[href="#/chat/${sid}"]`);
  await expect(draft).toHaveValue("");
  await draft.fill("Other draft");
  await page.keyboard.press("Meta+Shift+n");
  await expect(draft).toHaveValue("Other draft");
  await page.keyboard.press("Meta+n");
  await expect(page).toHaveURL(home);
  await expect(draft).toHaveValue("Home draft");
  await expect(draft).toBeFocused();

  await chatFrame(page).locator("body").click({ position: { x: 10, y: 10 } });
  await expect(draft).not.toBeFocused();
  await page.keyboard.press("Meta+n");
  await expect(draft).toBeFocused();
  await page.click('a[href="#/channels"]');
  await expect(draft).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#menu");
  await expect(page.locator("#scrim")).toBeVisible();
  await page.keyboard.press("Meta+n");
  await expect(page.locator("#scrim")).toBeHidden();
  await expect(draft).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click(`a[href="#/chat/${sid}"]`);
  await expect(draft).toHaveValue("Other draft");
});

test("a message in a chat reaches the hub and shows in the transcript @gate", async ({ page }) => {
  const id = await newConversation("Check the nightly build");
  await signIn(page, `#/chat/${id}`);
  await expect(chatFrame(page).locator(".block-user").first()).toContainText("Check the nightly build");
  await expect(page.locator("#draft")).toHaveAttribute("placeholder", "Ask anything");
  await page.fill("#draft", "And the iPad one");
  await page.click("#send");
  await expect.poll(() => hub.seen.filter((r) => r.path === `/v1/sessions/${id}/messages`).at(-1)?.body).toMatchObject({ text: "And the iPad one", device: "Web" });
  await expect(chatFrame(page).locator(".block-user")).toHaveCount(2);
  // The chat's own engine's models.
  await expect(page.locator("#model option")).toHaveText(["Opus", "Sonnet"]);
  await page.selectOption("#model", "sonnet");
  await expect.poll(() => hub.seen.find((r) => r.path === `/v1/sessions/${id}/model`)?.body).toEqual({ model: "sonnet" });
});

test("a hidden chat discards an old detail that finishes after reset", async ({ page }) => {
  const id = await newConversation("Old snapshot");
  const socket = page.waitForEvent("websocket");
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { started = resolve; });
  const path = `/v1/sessions/${id}?limit=80`;
  await page.route("**" + path, async route => {
    const response = await route.fetch();
    started();
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await signIn(page, `#/chat/${id}`);
    await requested;
    await page.fill("#draft", "Unsaved text");
    await page.evaluate(() => { location.hash = "#/channels"; });
    await expect(page.locator("#draft")).toBeHidden();
    hub.sessions.get(id)!.items[0].text = "Latest snapshot";
    const reset = (await socket).waitForEvent("framereceived", frame => String(frame.payload).includes("reset"));
    hub.emit({ type: "reset", boot: "test-boot" });
    await reset;
    await page.waitForTimeout(700);
    const finished = page.waitForResponse(r => r.url().endsWith(path));
    release();
    await (await finished).finished();
    await page.evaluate(sid => { location.hash = "#/chat/" + sid; }, id);
    await expect(chatFrame(page).locator(".block-user").first()).toContainText("Latest snapshot");
    await expect(page.locator("#draft")).toHaveValue("Unsaved text");
  } finally { release(); }
});

test("a delayed reset cannot reopen a chat after navigation", async ({ page }) => {
  const a = await newConversation("First transcript");
  const b = await newConversation("Second transcript");
  const socket = page.waitForEvent("websocket");
  await signIn(page, `#/chat/${a}`);
  const first = chatFrame(page).locator(".block-user").first();
  await expect(first).toContainText("First transcript");
  const feed = await socket;
  const reset = async () => {
    const received = feed.waitForEvent("framereceived", frame => String(frame.payload).includes("reset"));
    hub.emit({ type: "reset", boot: "test-boot" });
    await received;
  };
  await reset();
  await page.evaluate(id => { location.hash = "#/chat/" + id; }, b);
  await page.fill("#draft", "Reply to second");
  await expect(first).toContainText("Second transcript");
  // Let the delayed reload and its HTTP request finish before checking the target.
  await page.waitForTimeout(700);
  await expect(first).toContainText("Second transcript");
  await expect(page.locator("#draft")).toHaveValue("Reply to second");
  await page.click("#send");
  await expect.poll(() => hub.seen.find(r => r.body?.text === "Reply to second")?.path).toBe(`/v1/sessions/${b}/messages`);
});

test("sending a message that triggers auto-recycle never swallows the bubble or reloads the page @gate", async ({ page }) => {
  const oldId = await newConversation("Old turn before cold gap");
  hub.sessions.get(oldId)!.items.push({
    id: `${oldId}-a1`,
    ord: 2,
    kind: "agent",
    text: "Prior reply stays mounted.",
    ts: Date.now() / 1000 - 3600,
  });
  hub.makeRecycleEligible(oldId);

  await signIn(page, `#/chat/${oldId}`);
  const frame = chatFrame(page);
  await expect(frame.locator(".agent-body").first()).toContainText("Prior reply stays mounted.");
  await expect.poll(() => page.evaluate(() => {
    const doc = (document.querySelector('#frames iframe[src="/app/index.html"]') as HTMLIFrameElement).contentDocument!;
    return !doc.getElementById("root")?.classList.contains("arriving");
  })).toBe(true);

  // Add controlled latency to both POST /messages (recycle) and GET /v1/sessions/<newId> (stitched fetch)
  // so any mid-flight swallow or loading-placeholder blanking is deterministically caught.
  await page.route(`**/v1/sessions/${oldId}/messages`, async (route) => {
    await new Promise((r) => setTimeout(r, 150));
    await route.continue();
  });
  await page.route(/\/v1\/sessions\/conv-\d+\?limit=80/, async (route) => {
    if (!route.request().url().includes(oldId)) {
      await new Promise((r) => setTimeout(r, 150));
    }
    await route.continue();
  });

  // Watch the chat iframe DOM continuously across the entire send -> recycle -> stitched load sequence.
  await page.evaluate(() => {
    const doc = (document.querySelector('#frames iframe[src="/app/index.html"]') as HTMLIFrameElement).contentDocument!;
    const root = doc.getElementById("root")!;
    const priorUserEl = doc.querySelector<HTMLElement>('[data-block-type="user"]')!;
    const priorAgentEl = doc.querySelector<HTMLElement>('[data-block-type="agent"]')!;
    const audit = {
      arrivingSeen: false,
      placeholderSeen: false,
      priorUnmounted: false,
      sentSeen: false,
      sentSwallowedAfterSeen: false,
      priorUserEl,
      priorAgentEl,
      sentEl: null as HTMLElement | null,
      obs: null as MutationObserver | null,
    };
    const obs = new MutationObserver(() => {
      if (root.classList.contains("arriving")) audit.arrivingSeen = true;
      if (doc.querySelector(".chat-placeholder")) audit.placeholderSeen = true;
      if (!priorUserEl.isConnected || !priorAgentEl.isConnected) audit.priorUnmounted = true;
      const users = Array.from(doc.querySelectorAll<HTMLElement>('[data-block-type="user"]'));
      const sent = users.find((el) => (el.textContent || "").includes("Message that triggers recycle"));
      if (sent) {
        audit.sentSeen = true;
        if (!audit.sentEl) audit.sentEl = sent;
      } else if (audit.sentSeen) {
        audit.sentSwallowedAfterSeen = true;
      }
    });
    obs.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "data-block-id"] });
    audit.obs = obs;
    (window as unknown as { __shellRecycleAudit: typeof audit }).__shellRecycleAudit = audit;
  });

  await page.fill("#draft", "Message that triggers recycle");
  await page.click("#send");

  // Optimistic bubble must appear immediately while POST /messages is still delayed in flight.
  await expect(frame.locator('[data-block-type="user"]').last()).toContainText("Message that triggers recycle");

  // Wait for the recycled session promotion to complete.
  await expect(page).not.toHaveURL(new RegExp(`#/chat/${oldId}$`));
  await expect(frame.locator('[data-event-kind="recycled"]')).toBeVisible();
  await expect(frame.locator('[data-block-type="user"]').last()).toContainText("Message that triggers recycle");

  const newId = decodeURIComponent(page.url().split("#/chat/")[1]);
  expect(newId).not.toBe(oldId);

  const summary = await page.evaluate(({ oldId }) => {
    const doc = (document.querySelector('#frames iframe[src="/app/index.html"]') as HTMLIFrameElement).contentDocument!;
    const a = (window as unknown as {
      __shellRecycleAudit: {
        arrivingSeen: boolean;
        placeholderSeen: boolean;
        priorUnmounted: boolean;
        sentSeen: boolean;
        sentSwallowedAfterSeen: boolean;
        priorUserEl: HTMLElement;
        priorAgentEl: HTMLElement;
        sentEl: HTMLElement | null;
        obs: MutationObserver | null;
      };
    }).__shellRecycleAudit;
    a.obs?.disconnect();
    const blocks = Array.from(doc.querySelectorAll<HTMLElement>("[data-slot='blocks'] > [data-block-id]"));
    const divIdx = blocks.findIndex((el) => el.dataset.blockId === `sh~${oldId}~ev:boundary`);
    const sentBlock = blocks.find((el) => el.dataset.blockType === "user" && (el.textContent || "").includes("Message that triggers recycle")) || null;
    const sentIdx = sentBlock ? blocks.indexOf(sentBlock) : -1;
    return {
      arrivingSeen: a.arrivingSeen,
      placeholderSeen: a.placeholderSeen,
      priorUnmounted: a.priorUnmounted,
      sentSeen: a.sentSeen,
      sentSwallowedAfterSeen: a.sentSwallowedAfterSeen,
      samePriorUser: doc.querySelector(`[data-block-id="sh~${oldId}~${oldId}-u1"]`) === a.priorUserEl,
      samePriorAgent: doc.querySelector(`[data-block-id="sh~${oldId}~${oldId}-a1"]`) === a.priorAgentEl,
      sameSentBubble: sentBlock === a.sentEl,
      dividerRightBeforeSent: divIdx >= 0 && sentIdx === divIdx + 1,
    };
  }, { oldId });

  expect(summary).toEqual({
    arrivingSeen: false,
    placeholderSeen: false,
    priorUnmounted: false,
    sentSeen: true,
    sentSwallowedAfterSeen: false,
    samePriorUser: true,
    samePriorAgent: true,
    sameSentBubble: true,
    dividerRightBeforeSent: true,
  });

  // Follow-up agent reply on the new session renders cleanly below the recycled turn.
  hub.emit({
    type: "items",
    session: newId,
    upsert: [{ id: `${newId}-a1`, ord: 2, kind: "agent", text: "Continued in recycled session.", ts: Date.now() / 1000 }],
    remove: [],
  });
  await expect(frame.locator(".agent-body").last()).toContainText("Continued in recycled session.");
});

test("changes on the stream reach the open chat @gate", async ({ page }) => {
  const id = await newConversation("Summarize the logs");
  await signIn(page, `#/chat/${id}`);
  await expect(chatFrame(page).locator(".block-user").first()).toContainText("Summarize the logs");
  await expect(page.locator("#stop")).toBeHidden();
  hub.emit({ type: "state", session: id, state: { id, title: "Summarize the logs", working: true } });
  await expect(page.locator("#stop")).toBeVisible();
  hub.emit({ type: "items", session: id, upsert: [{ id: `${id}-a1`, ord: 5, kind: "agent", text: "The logs are clean.", ts: Date.now() / 1000 }], remove: [] });
  await expect(chatFrame(page).locator(".agent-body").first()).toContainText("The logs are clean.");
  hub.emit({ type: "state", session: id, state: { id, working: false } });
  await expect(page.locator("#stop")).toBeHidden();
});

test("Channels and the Wiki load their app pages @gate", async ({ page }) => {
  await signIn(page);
  await page.click('#side a[data-route="channels"]');
  await expect(page.locator('#side a[data-route="channels"]')).toHaveClass(/\bon\b/);
  await expect(page.locator("#bar-title")).toHaveText("Channels");
  await expect(page.locator("#composer")).toBeHidden();
  const channels = page.frameLocator('#frames iframe[src="/app/channels.html"]');
  // Page.init came from the shell and the page's first /api call came back through it.
  await expect(channels.locator("#chlist .ch.all")).toHaveText("All Channels");
  await page.click('#side a[data-route="wiki"]');
  await expect(page.locator("#bar-title")).toHaveText("Wiki");
  await expect(page.locator('#frames iframe[src="/app/channels.html"]')).toBeHidden();
  await expect(page.locator('#frames iframe[src="/app/pages.html"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const w = (document.querySelector('#frames iframe[src="/app/pages.html"]') as HTMLIFrameElement).contentWindow as any;
    return document.documentElement && w.document.documentElement.dataset.platform;
  })).toBe("mac");
  await page.click("#side nav > a.agent");
  await expect(page.locator("#bar-title")).toHaveText("Everything");
  await expect(page.locator("#composer")).toBeVisible();
});

test("quoting selected code preserves indentation in the outgoing message @gate", async ({ page }) => {
  const id = await newConversation("Question");
  hub.sessions.get(id)!.items.push({ id: "py", ord: 5, kind: "agent", text: "```python\n    foo()\n    bar()\n```", ts: Date.now() / 1000 });
  await signIn(page, `#/chat/${id}`);
  const chat = chatFrame(page);
  await chat.locator("pre code").evaluate(el => getSelection()!.selectAllChildren(el));
  await expect(chat.locator("#selection-reply.visible")).toBeVisible();
  await chat.locator('#selection-reply [data-sel-action="quote"]').click();
  await page.fill("#draft", "Reply");
  await page.click("#send");
  await expect.poll(() => hub.seen.filter((r) => r.path === `/v1/sessions/${id}/messages`).at(-1)?.body).toMatchObject({
    text: ">     foo()\n>     bar()\n\nReply",
  });
});

test("multi-annotation wrapping capsule shelf in the composer @gate", async ({ page }) => {
  const id = await newConversation("First message");
  const other = await newConversation("Second session");
  hub.sessions.get(id)!.items.push({ id: `${id}-a1`, ord: 5, kind: "agent", text: "Line one\nLine two", ts: Date.now() / 1000 });
  await signIn(page, `#/chat/${id}`);
  await expect(chatFrame(page).locator(".agent-body").first()).toContainText("Line one");

  const sendQuote = (text: string, note = "") => page.evaluate(({ q, n }) => {
    const win = (document.querySelector('#frames iframe[src="/app/index.html"]') as HTMLIFrameElement).contentWindow as any;
    win.webkit.messageHandlers.swarm.postMessage({ action: "composerQuote", text: q, note: n || undefined, focus: false });
  }, { q: text, n: note });

  await sendQuote("Line one\nLine two");
  await expect(page.locator(".composer-quote")).toHaveCount(1);
  await expect(page.locator(".composer-quote-text").first()).toHaveText("Line one Line two");
  // An accumulated annotation enables sending even without extra body text.
  await expect(page.locator("#send")).toBeEnabled();

  // Adding a second annotation accumulates capsules without touching draft text and keeps the quoted target visible.
  await page.fill("#draft", "Looks good");
  await sendQuote("Second excerpt", "Tighten wording");
  await expect(page.locator(".composer-quote")).toHaveCount(2);
  await expect(page.locator(".composer-quote").nth(1).locator(".composer-quote-ref")).toHaveText("Second excerpt");
  await expect(page.locator(".composer-quote").nth(1).locator(".composer-quote-note")).toHaveText("Tighten wording");
  await expect(page.locator("#draft")).toHaveValue("Looks good");

  // Clicking a capsule opens the inspector popover to edit its note.
  await page.locator(".composer-quote").nth(1).click();
  await expect(page.locator(".composer-ann-inspector")).toBeVisible();
  await page.fill(".composer-ann-insp-input", "Use exact SE");
  await page.click(".composer-ann-insp-btn.primary");
  await expect(page.locator(".composer-quote").nth(1).locator(".composer-quote-ref")).toHaveText("Second excerpt");
  await expect(page.locator(".composer-quote").nth(1).locator(".composer-quote-note")).toHaveText("Use exact SE");

  // Switching sessions preserves per-session draft + accumulated capsules cleanly.
  await page.click(`#agents a[href="#/chat/${encodeURIComponent(other)}"]`);
  await expect(page.locator(".composer-quote")).toHaveCount(0);
  await expect(page.locator("#draft")).toHaveValue("");
  await page.click(`#agents a[href="#/chat/${encodeURIComponent(id)}"]`);
  await expect(page.locator(".composer-quote")).toHaveCount(2);
  await expect(page.locator("#draft")).toHaveValue("Looks good");

  // Sending multiple annotations serializes <annotations> and renders paired quote + bubble groups in chat.
  await page.click("#send");
  await expect.poll(() => hub.seen.filter((r) => r.path === `/v1/sessions/${id}/messages`).at(-1)?.body).toMatchObject({
    text: "<annotations>\n[1] text (Chat)\nQuote: Line one\n  Line two\n\n[2] text (Chat)\nQuote: Second excerpt\nNote: Use exact SE\n</annotations>\n\nLooks good",
    device: "Web",
  });
  await expect(page.locator(".composer-quote")).toHaveCount(0);
  await expect(page.locator("#draft")).toHaveValue("");
  await expect(chatFrame(page).locator(".user-ann-chip")).toHaveCount(0);
  const sentPairs = chatFrame(page).locator(".block-user").last().locator(".user-reply-pair");
  await expect(sentPairs).toHaveCount(2);
  await expect(sentPairs.nth(0).locator(".user-quote-pill")).toContainText("Line one");
  await expect(sentPairs.nth(1).locator(".user-quote-pill")).toContainText("Second excerpt");
  await expect(sentPairs.nth(1).locator(".user-bubble .user-text")).toHaveText("Use exact SE");
  await expect(chatFrame(page).locator(".block-user").last().locator(".user-bubble .user-text").last()).toHaveText("Looks good");

  // Single bare quote stays standard leading `> ` Markdown for zero clutter.
  await page.fill("#draft", "Follow up");
  await sendQuote("\n  Line one\n\nLine two  \n");
  await expect(page.locator(".composer-quote-text")).toHaveText("Line one Line two");
  await page.click("#send");
  await expect.poll(() => hub.seen.filter((r) => r.path === `/v1/sessions/${id}/messages`).at(-1)?.body).toMatchObject({
    text: "> Line one\n>\n> Line two\n\nFollow up",
    device: "Web",
  });
  await expect(chatFrame(page).locator(".user-quote-pill").last()).toContainText("Line one");

  // Helper parity with app/Swarm/ComposerQuote.swift (normalization, preview, quoteLines, compose, splitDraft).
  expect(normalizeQuote("   \n\n  ")).toBeNull();
  expect(normalizeQuote("\n\r\n  first line \r\n\r\n  second line  \n\n")).toBe("first line \n\n  second line");
  expect(normalizeQuote("a".repeat(4500))?.length).toBe(MAX_QUOTE_LENGTH);
  expect(previewQuote("line one\n\n  line   two\tthree")).toBe("line one line two three");
  expect(previewQuote("   ")).toBe("");
  expect(quoteLines("hello")).toBe("> hello");
  expect(quoteLines("first\n\nsecond")).toBe("> first\n>\n> second");
  expect(composeQuoted(null, "reply")).toBe("reply");
  expect(composeQuoted("quoted text", "reply")).toBe("> quoted text\n\nreply");
  expect(composeQuoted("quoted text", "")).toBe("> quoted text");
  expect(splitQuotedDraft(composeQuoted("alpha", "beta"))).toEqual({ quote: "alpha", body: "beta" });
  expect(splitQuotedDraft(composeQuoted("line 1\n\nline 2", "my reply\nsecond line"))).toEqual({
    quote: "line 1\n\nline 2",
    body: "my reply\nsecond line",
  });
  expect(splitQuotedDraft(composeQuoted("only quote", ""))).toEqual({ quote: "only quote", body: "" });
  expect(splitQuotedDraft(">>> 1 + 1\n2")).toEqual({ quote: null, body: ">>> 1 + 1\n2" });
  expect(splitQuotedDraft(">no-space\nbody")).toEqual({ quote: null, body: ">no-space\nbody" });
  expect(splitQuotedDraft("plain draft")).toEqual({ quote: null, body: "plain draft" });
});

test("on a phone the agents are a drawer @gate", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = await newConversation("Phone drawer");
  await signIn(page);
  await expect(page.locator("#menu")).toBeVisible();
  await page.click("#menu");
  await expect(page.locator("body")).toHaveClass(/drawer-open/);
  await expect(page.locator("#scrim")).toBeVisible();
  await page.click(`#agents a[href="#/chat/${id}"]`);
  await expect(page.locator("body")).not.toHaveClass(/drawer-open/);
  await expect(page.locator("#scrim")).toBeHidden();
  await expect(page.locator("#bar-title")).toHaveText("Phone drawer");
});

test("a drawer opened before chat loads delays read receipts until it closes @gate", async ({ page }) => {
  const safari = await webkit.launch();
  try {
    for (const tab of [page, await safari.newPage()]) {
      const id = await newConversation("Open the drawer");
      const reads = () => hub.seen.filter(r => r.method === "POST" && r.path === "/v1/sessions/" + id + "/read");
      await tab.setViewportSize({ width: 393, height: 832 });
      await tab.context().addCookies([{ name: "agentix_web", value: hub.token, url: hub.url }]);
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      await tab.route("**/app/index.html", async route => { await hold; await route.continue(); });
      try {
        const loading = tab.waitForRequest("**/app/index.html");
        await tab.goto(hub.url + "/#/chat/" + id, { waitUntil: "domcontentloaded" });
        await loading;
        await tab.getByRole("button", { name: "Show navigation" }).click();
        await expect(tab.locator("#scrim")).toBeVisible();
      } finally { release(); }
      const frame = chatFrame(tab);
      await expect(frame.locator("#root:not(.arriving) .user-text")).toContainText("Open the drawer");
      hub.emit({ type: "items", session: id, remove: [], upsert: [
        { id: id + "-reply", ord: 2, kind: "agent", text: "Behind the drawer", ts: Date.now() / 1000 },
      ] });
      await expect(frame.getByText("Behind the drawer")).toBeAttached();
      await tab.waitForTimeout(900);
      expect.soft(reads()).toHaveLength(0);
      await tab.locator("#scrim").click({ position: { x: 380, y: 200 } });
      await expect(frame.getByText("Behind the drawer")).toBeInViewport();
      await expect.poll(reads).toHaveLength(1);
    }
  } finally { await safari.close(); }
});

test("previewImage blocks HTML/javascript URLs and opens safe images in the inline lightbox @gate", async ({ page }) => {
  const id = await newConversation("Lightbox chat");
  await signIn(page, `#/chat/${id}`);
  await expect(chatFrame(page).locator("#root")).toBeVisible();
  const opened: string[] = [];
  await page.exposeFunction("__recordOpen", (u: string) => { opened.push(u); });
  await page.evaluate(() => {
    window.open = ((u?: string | URL) => { (window as any).__recordOpen(String(u || "")); return null; }) as any;
  });
  const sendPreview = (url: string) => page.evaluate((u) => {
    const frame = document.querySelector<HTMLIFrameElement>('#frames iframe[src^="/app/index.html"]');
    (window as any).AgentixHost.receive("swarm", { action: "previewImage", urls: [u], index: 0 }, frame!.contentWindow);
  }, url);

  await sendPreview(`${hub.url}/v1/fs/evil.html`);
  await expect(page.locator("#lightbox")).toHaveCount(0);
  await sendPreview("javascript:alert(1)");
  await expect(page.locator("#lightbox")).toHaveCount(0);
  expect(opened).toEqual([]);

  const svgUrl = `${hub.url}/v1/fs/diagram.svg`;
  await sendPreview(svgUrl);
  await expect(page.locator("#lightbox")).toBeVisible();
  await expect(page.locator("#lightbox img")).toHaveAttribute("src", svgUrl);
  expect(opened).toEqual([]);
  await page.click("#lightbox .lightbox-close");
  await expect(page.locator("#lightbox")).toHaveCount(0);
});

test("the draft shares the composer background in both color schemes @gate", async ({ page }) => {
  await signIn(page);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator(".composer-field")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(page.locator("#draft")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }
});

test("web shell composer stays flush with chat stage across desktop and phone widths @gate", async ({ page }) => {
  const id = await newConversation("Stage alignment");
  hub.sessions.get(id)!.items.push({ id: `${id}-a1`, ord: 5, kind: "agent", text: "Alignment check reply.", ts: Date.now() / 1000 });
  await page.setViewportSize({ width: 1440, height: 860 });
  await signIn(page, `#/chat/${id}`);
  await expect(chatFrame(page).locator(".agent-body").first()).toContainText("Alignment check reply.");
  for (const w of [1440, 1280, 1200, 1040, 920, 800, 799, 680, 390]) {
    await page.setViewportSize({ width: w, height: 860 });
    await expect.poll(async () => {
      return page.evaluate(() => {
        const comp = document.querySelector(".composer-box")?.getBoundingClientRect();
        const iframe = document.querySelector<HTMLIFrameElement>('#frames iframe[src^="/app/index.html"]');
        const blocks = iframe?.contentDocument?.querySelector(".transcript-blocks")?.getBoundingClientRect();
        if (!comp || !iframe || !blocks) return null;
        const ir = iframe.getBoundingClientRect();
        const stageLeft = ir.left + blocks.left;
        const stageRight = ir.left + blocks.right;
        return {
          leftAligned: Math.abs(comp.left - stageLeft) <= 0.5,
          rightAligned: Math.abs(comp.right - stageRight) <= 0.5,
          widthAligned: Math.abs(comp.width - blocks.width) <= 0.5,
        };
      });
    }, { timeout: 5000 }).toEqual({ leftAligned: true, rightAligned: true, widthAligned: true });
  }
});

test("screenshots", async ({ page }, info) => {
  const id = await newConversation("Screenshot chat");
  hub.sessions.get(id)!.items.push({ id: `${id}-a1`, ord: 5, kind: "agent", text: "Here is **the plan**:\n\n1. Build\n2. Ship", ts: Date.now() / 1000 });
  for (const [w, h, name] of [[1280, 800, "desktop"], [390, 844, "phone"]] as const) {
    for (const scheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: scheme });
      await signIn(page, `#/chat/${id}`);
      await expect(chatFrame(page).locator(".agent-body").first()).toContainText("the plan");
      await page.waitForTimeout(400);
      await page.screenshot({ path: info.outputPath(`shell-${name}-${scheme}.png`) });
      if (name === "phone") {
        await page.click("#menu");
        await page.waitForTimeout(300);
        await page.screenshot({ path: info.outputPath(`shell-${name}-drawer-${scheme}.png`) });
      }
    }
  }
});

test("Overview archives and reopens a real thread without restoring its pin", async ({ page }) => {
  const id = await newConversation("Archive example");
  await signIn(page, `#/chat/${id}`);
  await expect(page.locator("#bar-title")).toHaveText("Archive example");
  await page.locator("#bar-mark").click();
  const dialog = page.getByRole("dialog", { name: "Agent Detail" });
  await dialog.getByRole("button", { name: "Overview", exact: true }).click();
  const archive = dialog.getByRole("button", { name: "Archive", exact: true });
  const unarchive = dialog.getByRole("button", { name: "Unarchive", exact: true });
  await archive.click();
  await expect(unarchive).toBeEnabled();
  await expect(page.locator("#recycle")).toBeHidden();
  await expect(page.locator(`#agents a[href="#/chat/${id}"]`)).toHaveCount(0);
  await unarchive.click();
  await expect(archive).toBeEnabled();
  await expect(page.locator("#recycle")).toBeVisible();
  await expect(page.locator(`#agents a[href="#/chat/${id}"]`)).toHaveCount(0);
  await archive.click();
  await expect(unarchive).toBeEnabled();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.fill("#draft", "Resume this goal");
  await page.press("#draft", "Enter");
  await expect.poll(async () => {
    const response = await page.request.get(hub.url + "/v1/sessions");
    expect(response.ok()).toBeTruthy();
    return (await response.json()).archived_sessions;
  }).not.toContain(id);
});

test("Agent Detail keeps live state on the active turn and renders queued messages separately below it", async ({ page }) => {
  const id = await newConversation("Queued trace check");
  const now = Math.floor(Date.now() / 1000);
  const s = hub.sessions.get(id)!;
  s.working = true;
  s.items.push(
    { id: `${id}-th1`, ord: 5, kind: "thought", text: "Inspecting active turn", ts: now - 5 },
    { id: `${id}-q1`, ord: 2_050_000_001, kind: "user", text: "Queued follow-up", ts: now - 30, live: true, queued: true },
    { id: `${id}-q2`, ord: 2_050_000_002, kind: "inbox", text: "Queued peer post", sender: "reviewer", ts: now - 20, live: true, queued: true },
  );
  await page.setViewportSize({ width: 1280, height: 860 });
  await signIn(page, `#/chat/${id}`);
  await page.locator("#bar-mark").click();
  const dialog = page.getByRole("dialog", { name: "Agent Detail" });
  await expect(dialog).toBeVisible();

  const liveTurns = dialog.locator(".ad-turn.live");
  await expect(liveTurns).toHaveCount(1);
  await expect(liveTurns.first()).toContainText("Queued trace check");
  await expect(liveTurns.first()).toContainText("Inspecting active turn");
  await expect(liveTurns.first()).not.toContainText("Queued follow-up");
  await expect(liveTurns.first()).not.toContainText("Queued peer post");

  const pendingCard = dialog.locator('.ad-turn.pending[data-ad-pending="1"]');
  await expect(pendingCard).toHaveCount(1);
  await expect(pendingCard).toContainText("Queued");
  await expect(pendingCard).toContainText("Queued follow-up");
  await expect(pendingCard).toContainText("@reviewer Queued peer post");

  // Pending card must appear strictly after the running turn in DOM order and never carry .live.
  const order = await dialog.evaluate((el) => {
    const turns = [...el.querySelectorAll(".ad-turns > .ad-turn")];
    return turns.map((t) => ({
      live: t.classList.contains("live"),
      pending: t.dataset.adPending === "1",
    }));
  });
  expect(order).toEqual([
    { live: true, pending: false },
    { live: false, pending: true },
  ]);
});

test("Agent Detail timeline drops out-of-window lifecycle markers and clamps near-edge badges", async ({ page }) => {
  const id = await newConversation("Timeline window check");
  const now = Math.floor(Date.now() / 1000);
  const start6h = now - 6 * 3600;
  const start72h = now - 72 * 3600;
  await page.route(`**/v1/sessions/${id}/info`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        model: "test-model",
        context: { used: 120_000, max: 500_000 },
        timeline_72h: {
          start: start72h,
          end: now,
          fine_start: now - 24 * 3600,
          fine_bucket_seconds: 900,
          spend_5m_start: start6h,
          hourly_spend: Array.from({ length: 72 }, () => 0.1),
          spend_15m: Array.from({ length: 96 }, () => 0.05),
          spend_5m: Array.from({ length: 72 }, () => 0.02),
          context_series: [[start6h, 100_000], [now - 60, 200_000]],
          // Historical markers before the 6h window must not appear as ghost markers at x=0 in 5m view.
          recycles: [now - 20 * 3600],
          compactions: [now - 10 * 3600, start6h + 20],
          call_dots: [],
          spend_24h: 1.2,
          working_seconds_24h: 600,
        },
      }),
    });
  });

  await page.setViewportSize({ width: 1280, height: 860 });
  await signIn(page, `#/chat/${id}`);
  await page.locator("#bar-mark").click();
  const dialog = page.getByRole("dialog", { name: "Agent Detail" });
  await expect(dialog).toBeVisible();

  // Switch to 5m grain (6h window): out-of-window R and C must be dropped, leaving only the in-window C clamped >= 6px.
  await dialog.getByRole("button", { name: "5m", exact: true }).click();
  await expect.poll(async () => dialog.evaluate((el) => {
    const texts = [...el.querySelectorAll(".ad-tl-band svg text")];
    return texts
      .filter((t) => t.textContent === "R" || t.textContent === "C")
      .map((t) => ({ label: t.textContent, x: Number(t.getAttribute("x")) }));
  })).toEqual([{ label: "C", x: 6 }]);
});

test("Agent Detail renders thinking uncollapsed and gives raw tool output half-screen height", async ({ page }) => {
  const id = await newConversation("Detail expand check");
  const now = Math.floor(Date.now() / 1000);
  const s = hub.sessions.get(id)!;
  const longThought = "Thinking paragraph.\n".repeat(520) + "TAIL-THOUGHT-MARKER";
  const longOutput = "raw stdout line\n".repeat(120) + "TAIL-RAW-MARKER";
  const longPluginPost = "Plugin prose paragraph.\n".repeat(40) + "TAIL-PLUGIN-PROSE";
  s.items.push(
    { id: `${id}-th1`, ord: 5, kind: "thought", text: longThought, ts: now - 15 },
    {
      id: `${id}-plugin-prose`,
      ord: 6,
      kind: "tool",
      text: "",
      ts: now - 10,
      tool: { name: "mcp__plugin_demo_board__post", status: "done", post: longPluginPost },
    },
    {
      id: `${id}-tool1`,
      ord: 7,
      kind: "tool",
      text: "",
      ts: now - 5,
      tool: { name: "run_command", status: "done", command: "npm test", output: longOutput, exit: 0 },
    },
  );

  // Narrow mode: thinking and plugin-prefixed prose tools show in full with no max-height; raw tool gets ~half-screen (50vh).
  await page.setViewportSize({ width: 640, height: 840 });
  await signIn(page, `#/chat/${id}`);
  await page.locator("#bar-mark").click();
  const dialog = page.getByRole("dialog", { name: "Agent Detail" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: "Steps" }).click();

  await dialog.locator(".ad-step", { hasText: "Thinking paragraph." }).click();
  const thoughtPre = dialog.locator(".ad-step-pre.ad-step-prose");
  await expect(thoughtPre).toContainText("TAIL-THOUGHT-MARKER");
  expect(await thoughtPre.evaluate((el) => getComputedStyle(el).maxHeight)).toBe("none");

  await dialog.locator(".ad-step", { hasText: "Plugin prose paragraph." }).click();
  const pluginPre = dialog.locator(".ad-step-pre.ad-step-prose");
  await expect(pluginPre).toContainText("TAIL-PLUGIN-PROSE");
  expect(await pluginPre.evaluate((el) => getComputedStyle(el).maxHeight)).toBe("none");

  await dialog.locator(".ad-step", { hasText: "npm test" }).click();
  const rawPre = dialog.locator(".ad-step-pre:not(.ad-step-prose)");
  await expect(rawPre).toContainText("TAIL-RAW-MARKER");
  const rawMaxH = await rawPre.evaluate((el) => parseFloat(getComputedStyle(el).maxHeight));
  expect(rawMaxH).toBeGreaterThanOrEqual(400);

  // Wide mode: split detail pane never gets capped by narrow .ad-step-pre and keeps .ad-reader-head pinned on long prose.
  await page.setViewportSize({ width: 1280, height: 860 });
  await dialog.locator(".ad-step", { hasText: "Thinking paragraph." }).click();
  const panePre = dialog.locator(".ad-pane-pre.ad-step-prose");
  await expect(panePre).toBeVisible();
  const wideMetrics = await dialog.evaluate(() => {
    const head = document.querySelector("#agent-detail-modal .ad-reader-head") as HTMLElement;
    const pre = document.querySelector("#agent-detail-modal .ad-pane-pre") as HTMLElement;
    const col = document.querySelector("#agent-detail-modal .ad-detail-col") as HTMLElement;
    const beforeTop = head.getBoundingClientRect().top;
    pre.scrollTop = 400;
    const afterTop = head.getBoundingClientRect().top;
    const cs = getComputedStyle(pre);
    return {
      maxHeight: cs.maxHeight,
      overflowY: cs.overflowY,
      scrolledPre: pre.scrollTop,
      colScrollTop: col.scrollTop,
      headDelta: Math.abs(afterTop - beforeTop),
    };
  });
  expect(wideMetrics.maxHeight).toBe("none");
  expect(wideMetrics.overflowY).toBe("auto");
  expect(wideMetrics.scrolledPre).toBeGreaterThan(0);
  expect(wideMetrics.colScrollTop).toBe(0);
  expect(wideMetrics.headDelta).toBe(0);
});

test("web drafts survive reload with quotes and prompt recall restores the typed message", async ({ page }) => {
  const id = await newConversation("Earlier request");
  await signIn(page, "#/chat/" + id);
  const draft = page.locator("#draft");
  await expect(chatFrame(page).locator(".block-user").first()).toBeVisible();
  await draft.fill("Work in progress");
  await draft.press("Home");
  await draft.press("ArrowUp");
  await expect(draft).toHaveValue("Earlier request");
  await draft.press("ArrowDown");
  await expect(draft).toHaveValue("Work in progress");
  await chatFrame(page).locator("body").evaluate(() => {
    window.webkit!.messageHandlers!.swarm.postMessage({ action: "composerQuote", text: "Part of the plan" });
  });
  await expect(page.locator(".composer-quote-text")).toHaveText("Part of the plan");
  await page.reload();
  await expect(draft).toHaveValue("Work in progress");
  await expect(page.locator(".composer-quote-text")).toHaveText("Part of the plan");
});

test("a long draft expands in place and recalling an earlier request never replaces it on disk", async ({ page }) => {
  const id = await newConversation("Earlier message");
  await signIn(page, "#/chat/" + id);
  await expect(chatFrame(page).locator(".block-user").first()).toBeVisible();
  const draft = page.locator("#draft");
  const message = Array.from({ length: 80 }, (_, i) => "Line " + i).join("\n");
  await draft.fill(message);
  const height = await draft.evaluate(el => el.clientHeight);
  await page.getByRole("button", { name: "Expand message" }).click();
  await expect(draft).toBeFocused();
  expect(await draft.evaluate(el => el.clientHeight)).toBeGreaterThan(height);
  await expect(page.locator("#send")).toBeInViewport();
  await draft.press("Escape");
  expect(await draft.evaluate(el => el.clientHeight)).toBe(height);
  await draft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  await draft.press("ArrowUp");
  await expect(draft).toHaveValue("Earlier message");
  await page.reload();
  await expect(draft).toHaveValue(message);
  await draft.fill("Queue this");
  await draft.press("Control+Enter");
  await expect.poll(() => hub.seen.filter(r => r.path === "/v1/sessions/" + id + "/messages").at(-1)?.body)
    .toMatchObject({ text: "Queue this", invert: true });
});

test("offline recovery uses the real feed, retains drafts and supports retry when the list fails", async ({ page, context }) => {
  const id = await newConversation("Connection check");
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.getByText("Connection check").first()).toBeVisible();
  const draft = page.locator("#draft");
  await draft.fill("Retain this");
  const pill = frame.locator("#conn-pill");
  await context.setOffline(true);
  await expect(pill).toHaveText("Offline");
  let fail = true;
  await page.route("**/v1/sessions", route => fail ? route.abort() : route.continue());
  await context.setOffline(false);
  const retry = pill.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  fail = false;
  await retry.click();
  await expect(pill).toBeHidden();
  await expect(draft).toHaveValue("Retain this");
  await expect(frame.getByText("Connection check").first()).toBeVisible();
  hub.emit({ type: "items", session: id, remove: [], upsert: [
    { id: "online", ord: 50, kind: "agent", ts: 120, text: "Feed resumed" },
  ] });
  await expect(frame.getByText("Feed resumed")).toBeVisible();
});

test("in-chat Find and Jump to latest work with replies arriving over the Hub stream", async ({ page }) => {
  const id = await newConversation("Review changes");
  const messages = Array.from({ length: 24 }, (_, n) => ({
    id: id + "-reply-" + n, ord: 5 + n, kind: "agent", text: "Paragraph **number** " + n, ts: 50 + n,
  }));
  hub.sessions.get(id)!.items.push(...messages);
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.locator("#root:not(.arriving) .agent-body").last()).toHaveText("Paragraph number 23");
  await page.locator("#draft").fill("Do not replace me");
  await page.keyboard.press("Control+Shift+f");
  const find = page.locator("#find-text");
  await expect(find).toBeFocused();
  await find.fill("paragraph number");
  const count = page.locator(".chat-find [role=status]");
  await expect(count).toHaveText("1 / 24");
  await find.press("Enter");
  await expect(count).toHaveText("2 / 24");
  await find.press("Shift+Enter");
  await expect(count).toHaveText("1 / 24");
  await find.press("Escape");
  await expect(find).toHaveCount(0);
  await expect(page.locator("#find")).toBeFocused();
  await expect(frame.locator(".agent-body").first()).toBeInViewport();
  const upsert = [1, 2].map(n => ({ id: "new-" + n, ord: 40 + n, kind: "agent", text: "Incoming " + n, ts: 100 + n }));
  hub.emit({ type: "items", session: id, upsert, remove: [] });
  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toHaveText("2");
  const reads = () => hub.seen.filter(r => r.method === "POST" && r.path === "/v1/sessions/" + id + "/read");
  expect(reads()).toHaveLength(0);
  await jump.click();
  await expect(frame.getByText("Incoming 2")).toBeInViewport();
  await expect.poll(reads).toHaveLength(1);
  await expect(jump).toHaveCount(0);
  await expect(page.locator("#draft")).toHaveValue("Do not replace me");
  await page.locator("#find").click();
  await find.fill("Incoming");
  await expect(count).toHaveText("1 / 2");
  await page.evaluate(() => { location.hash = "#/channels"; });
  await expect(find).toHaveCount(0);
});

test("failure and context links reveal their exact steps without sending or replaying a turn", async ({ page }) => {
  const id = await newConversation("Run a task");
  const text = "Request timed out\nThe full trace";
  hub.sessions.get(id)!.items.push(
    { id: "err", kind: "error", text, ord: 5, ts: 105 },
    { id: "event", kind: "event", event: "recycled", text: "Context recycled", ord: 6, ts: 106 },
    ...Array.from({ length: 30 }, (_, i) => ({
      id: "next" + i, kind: "user", text: "Another message " + i, ord: i + 7, ts: 107 + i,
    })),
    { id: "last", kind: "error", text: "No results", ord: 37, ts: 137 },
  );
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  const posts = () => hub.seen.filter(r => r.method === "POST" && r.path === "/v1/sessions/" + id + "/messages");
  const before = posts().length;
  // Start at the latest turn and navigate to the earlier failure as a reader.
  await expect(frame.locator("#root:not(.arriving) .working-capsule")).toBeVisible();
  await page.mouse.move(600, 300);
  await page.mouse.wheel(0, -5000);
  await expect(frame.locator(".failure-details")).toBeInViewport();
  await frame.locator(".failure-details").click();
  await expect(page.locator(".ad-step.selected")).toBeInViewport();
  await expect(page.locator(".ad-pane-pre")).toHaveText(text);
  await page.locator(".ad-search").fill("Another message");
  await page.locator(".ad-close").click();
  await frame.locator(".boundary-details").click();
  await expect(page.locator(".ad-event")).toBeInViewport();
  await expect(page.locator(".ad-event")).toContainText("Context recycled");
  await page.locator(".ad-close").click();
  await page.setViewportSize({ width: 610, height: 700 });
  const capsule = frame.locator(".working-capsule .live-shell");
  await expect(capsule).not.toBeInViewport();
  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect(capsule).toBeInViewport();
  await capsule.click();
  await expect(page.locator(".ad-step.selected")).toBeInViewport();
  await expect(page.locator(".ad-step.selected .ad-step-pre")).toHaveText("No results");
  await page.locator(".ad-close").click();
  expect(posts()).toHaveLength(before);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect.poll(posts).toHaveLength(before + 1);
  expect(posts().at(-1)?.body).toMatchObject({ text: "Continue" });
});

test("inserting a suggestion retains the current text and quote, while direct send leaves both intact", async ({ page }) => {
  const id = await newConversation("Choose a day");
  hub.sessions.get(id)!.items.push({ id: "ask", kind: "tool", ord: 5, ts: 105,
    tool: { name: "user_message", status: "done", msg: {
      ids: ["msg_1"], head_id: "msg_1", bubbles: ["What day?"], suggested_replies: ["Friday", "Saturday"],
    } },
  });
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  const field = page.locator("#draft");
  await expect(frame.locator(".qr-chip")).toHaveCount(2);
  await frame.locator("body").evaluate(() => {
    window.webkit!.messageHandlers!.swarm.postMessage({ action: "composerQuote", text: "What day?" });
  });
  await field.fill("Already typed");
  const posts = () => hub.seen.filter(r => r.method === "POST" && r.path === "/v1/sessions/" + id + "/messages");
  const before = posts().length;
  await frame.locator(".qr-chip").first().click({ modifiers: ["Alt"] });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Already typed\nFriday");
  expect(posts()).toHaveLength(before);
  await frame.locator(".qr-chip").last().click();
  await expect.poll(posts).toHaveLength(before + 1);
  expect(posts().at(-1)?.body).toMatchObject({ text: "Saturday" });
  await expect(field).toHaveValue("Already typed\nFriday");
  await expect(page.locator(".composer-quote-text")).toHaveText("What day?");
});
test("a delayed refresh reconciles newer stream edits, removals and working state", async ({ page }) => {
  const id = await newConversation("Before refresh");
  const original = hub.sessions.get(id)!;
  const reply = { id: id + "-a1", ord: 5, kind: "agent", text: "Earlier reply", ts: Date.now() / 1000 };
  original.items.push(reply, { ...reply, id: id + "-a2", ord: 6, text: "Withdrawn reply" });
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.getByText("Withdrawn reply")).toBeVisible();
  const path = "/v1/sessions/" + id + "?limit=80";
  let fetched!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { fetched = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname + url.search === path, async route => {
    const response = await route.fetch();
    fetched();
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    original.items[0].text = "Refreshed snapshot";
    hub.emit({ type: "reset", boot: "test-boot" });
    await ready;
    await expect(frame.getByText("Before refresh")).toBeVisible();
    hub.emit({ type: "items", session: id, remove: [id + "-a2"], upsert: [{ ...reply, text: "Revised reply" }] });
    hub.emit({ type: "state", session: id, state: { id, working: true } });
    await expect(frame.getByText("Revised reply")).toBeVisible();
    await expect(page.locator("#stop")).toBeVisible();
    release();
    await expect(frame.getByText("Refreshed snapshot")).toBeVisible();
    await expect.soft(frame.getByText("Revised reply")).toBeVisible();
    await expect.soft(frame.getByText("Withdrawn reply")).toHaveCount(0);
    await expect.soft(page.locator("#stop")).toBeVisible();
  } finally { release(); }
});

test("a failed refresh keeps live edits and provides a retry without losing the draft", async ({ page }) => {
  const id = await newConversation("Last known snapshot");
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.getByText("Last known snapshot")).toBeVisible();
  await page.fill("#draft", "Keep this");
  const path = "/v1/sessions/" + id + "?limit=80";
  let fetched!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { fetched = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname + url.search === path, async route => {
    fetched();
    await hold;
    await route.abort();
  }, { times: 1 });
  try {
    hub.emit({ type: "reset", boot: "test-boot" });
    await ready;
    const newReply = { id: id + "-a1", ord: 5, kind: "agent", text: "Live reply", ts: Date.now() / 1000 };
    hub.sessions.get(id)!.items.push(newReply);
    hub.emit({ type: "items", session: id, remove: [], upsert: [newReply] });
    await expect(frame.getByText("Live reply")).toBeVisible();
    release();
    const retry = frame.locator("#conn-pill").getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    await expect(frame.getByText("Last known snapshot")).toBeVisible();
    await expect(frame.getByText("Live reply")).toBeVisible();
    hub.sessions.get(id)!.items[0].text = "Recovered snapshot";
    await retry.click();
    await expect(frame.getByText("Recovered snapshot")).toBeVisible();
    await expect(retry).toBeHidden();
    await expect(frame.getByText("Live reply")).toBeVisible();
    await expect(page.locator("#draft")).toHaveValue("Keep this");
  } finally { release(); }
});

test("a tab storage quota error still saves the latest edit for reload", async ({ page }) => {
  const id = await newConversation("Storage fallback");
  await signIn(page, "#/chat/" + id);
  const field = page.locator("#draft");
  await field.fill("Previous text");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage) throw new DOMException("Full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  await field.fill("Most recent edit");
  await page.reload();
  await expect(field).toHaveValue("Most recent edit");
});

test("a missing network hint still allows the feed to connect and reconnect", async ({ page }) => {
  const safari = await webkit.launch();
  try {
    for (const tab of [page, await safari.newPage()]) {
      const id = await newConversation("Watch the feed");
      await tab.addInitScript(() => { Object.defineProperty(navigator, "onLine", { value: undefined }); });
      let sockets = 0;
      await tab.routeWebSocket(/\/v1\/events\?/, ws => {
        const server = ws.connectToServer();
        if (++sockets === 1) {
          // Disconnect the first real feed when its handshake arrives.
          server.onMessage(() => { void ws.close(); });
        }
      });
      await signIn(tab, "#/chat/" + id);
      const frame = chatFrame(tab);
      await expect(frame.getByText("Watch the feed", { exact: true })).toBeVisible();
      await expect.poll(() => sockets).toBe(2);
      await expect(frame.locator("#conn-pill")).toBeHidden();
      hub.emit({ type: "items", session: id, remove: [], upsert: [
        { id: id + "-reply", ord: 5, kind: "agent", text: "Feed restored", ts: Date.now() / 1000 },
      ] });
      await expect(frame.getByText("Feed restored")).toBeVisible();
    }
  } finally { await safari.close(); }
});

// Stop the clock before each timeout. A slow click must never race the
// automatic retry, and both paths must receive a new event from the Hub.
for (const recovery of ["manual", "automatic"]) test.describe(recovery + " recovery", () => {
  async function recover(page: Page) {
    const pill = chatFrame(page).locator("#conn-pill");
    const retry = pill.getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    if (recovery === "manual") {
      await retry.click();
      // The iframe bridge delivers the click on a zero-delay timer.
      await page.clock.runFor(16);
    } else await page.clock.fastForward(1500);
    await expect(retry).toBeHidden();
    await page.clock.resume();
    await expect(pill).toBeHidden();
  }

  test("a stalled list refresh still times out and retries without AbortSignal.timeout", async ({ page, context }) => {
    const id = await newConversation("Track reconnects");
    await page.clock.install();
    await signIn(page, "#/chat/" + id);
    const frame = chatFrame(page);
    await expect(frame.getByText("Track reconnects")).toBeVisible();
    expect(await page.evaluate(() => {
      Object.defineProperty(AbortSignal, "timeout", { value: undefined });
      return typeof AbortSignal.timeout;
    })).toBe("undefined");
    const pill = frame.locator("#conn-pill");
    await context.setOffline(true);
    await expect(pill).toHaveText("Offline");
    let waiting = false;
    await page.route(url => url.pathname === "/v1/sessions", () => { waiting = true; }, { times: 1 });
    await context.setOffline(false);
    await expect.poll(() => waiting).toBe(true);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.clock.fastForward(15_000);
    await expect(pill.getByRole("button", { name: "Retry" })).toBeHidden();
    await page.clock.fastForward(6_000);
    await recover(page);
    hub.emit({ type: "items", session: id, remove: [], upsert: [
      { id: id + "-reply", ord: 5, kind: "agent", text: "Caught up", ts: Date.now() / 1000 },
    ] });
    await expect(frame.getByText("Caught up")).toBeVisible();
  });

  for (const loss of ["handshake", "heartbeat"]) test(`a silent socket ${loss} times out and the next real feed replaces it`, async ({ page }) => {
    const id = await newConversation("Handshake");
    let first = true, intercepted!: () => void;
    const held = new Promise<void>(resolve => { intercepted = resolve; });
    await page.routeWebSocket(/\/v1\/events\?/, ws => {
      const server = ws.connectToServer();
      if (!first) return;
      first = false;
      server.onMessage(data => {
        if (loss === "handshake" || data === "pong") intercepted();
        else ws.send(data);
      });
    });
    await page.clock.install();
    await signIn(page, "#/chat/" + id);
    const frame = chatFrame(page);
    await expect(frame.getByText("Handshake", { exact: true })).toBeVisible();
    if (loss === "heartbeat") {
      hub.emit({ type: "items", session: id, remove: [], upsert: [
        { id: id + "-a1", ord: 5, kind: "agent", text: "First feed", ts: Date.now() / 1000 },
      ] });
      await expect(frame.getByText("First feed")).toBeVisible();
      await page.clock.fastForward(26_000);
    }
    await held;
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.clock.fastForward(21_000);
    await recover(page);
    hub.emit({ type: "items", session: id, remove: [], upsert: [
      { id: id + "-a1", ord: 5, kind: "agent", text: "Fresh feed", ts: Date.now() / 1000 },
    ] });
    await expect(frame.getByText("Fresh feed")).toBeVisible();
  });
});

test("web links open outside the transcript and retain the unsent reply", async ({ page, context }) => {
  const id = await newConversation("Follow a link");
  const url = hub.url + "/manifest.webmanifest";
  hub.sessions.get(id)!.items.push({ id: id + "-a1", ord: 5, kind: "agent",
    text: "[Read the manifest](" + url + ")", ts: Date.now() / 1000 });
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  const link = frame.getByRole("link", { name: "Read the manifest" });
  await page.fill("#draft", "Stay in this conversation");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  const opened = context.waitForEvent("page");
  await link.click();
  const other = await opened;
  try {
    await expect(other).toHaveURL(url);
    expect(await other.evaluate(() => window.opener === null)).toBe(true);
  } finally { await other.close(); }
  await expect(link).toBeVisible();
  await expect(page.locator("#draft")).toHaveValue("Stay in this conversation");
});

test("browser copy writes the actual table and offers manual selection if unavailable", async ({ page, context }) => {
  const id = await newConversation("Copy values");
  hub.sessions.get(id)!.items.push({ id: id + "-a1", ord: 5, kind: "agent",
    text: "| Region | Count |\n| --- | --- |\n| North | 12 |", ts: Date.now() / 1000 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  const copy = frame.locator(".md-table-wrap").getByRole("button", { name: "Copy", exact: true });
  const expected = "Region\tCount\nNorth\t12";
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  await expect(frame.getByRole("dialog")).toHaveCount(0);
  await frame.locator("body").evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await copy.click();
  const prompt = frame.getByRole("dialog", { name: "Copy manually" });
  const field = prompt.getByRole("textbox");
  await expect(field).toBeFocused();
  expect(await field.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(expected);
  await expect(frame.locator(".md-table-wrap button[aria-label=Copied]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await expect(copy).toBeFocused();
});
test("manual copy selects an entire long listing and shows its start", async ({ page }) => {
  const id = await newConversation("Read the listing");
  const src = Array.from({ length: 60 }, (_, i) => "line " + i + " " + "example ".repeat(20)).join("\n");
  hub.sessions.get(id)!.items.push({ id: id + "-a1", ord: 5, kind: "agent",
    text: ["```text", src, "```"].join("\n"), ts: Date.now() / 1000 });
  const safari = await webkit.launch();
  try {
    for (const tab of [page, await safari.newPage()]) {
      await tab.setViewportSize({ width: 320, height: 640 });
      await signIn(tab, "#/chat/" + id);
      const frame = chatFrame(tab);
      const copy = frame.locator(".md-code-head").getByRole("button", { name: "Copy", exact: true });
      await expect(copy).toBeVisible();
      await expect(frame.locator("#root:not(.arriving)")).toBeVisible();
      // A reader scroll releases the tail anchor before accessing the header.
      await tab.mouse.move(155, 300);
      await tab.mouse.wheel(0, -900);
      await expect(copy).toBeInViewport();
      await frame.getByRole("button", { name: "Show 60 lines" }).click();
      const jump = tab.getByRole("button", { name: "Jump to latest" });
      await expect(jump).toBeVisible();
      await frame.locator("body").evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined });
      });
      await copy.click({ timeout: 8000 });
      const prompt = frame.getByRole("dialog", { name: "Copy manually" });
      const field = prompt.getByRole("textbox");
      await expect(field).toBeFocused();
      await expect(jump).toBeHidden();
      expect(await field.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd).trimEnd())).toBe(src.trimEnd());
      expect(await field.evaluate(el => [el.scrollLeft, el.scrollTop])).toEqual([0, 0]);
      await prompt.getByRole("button", { name: "Done" }).click();
      await expect(prompt).toHaveCount(0);
      await expect(copy).toBeFocused();
      await expect(jump).toBeVisible();
      const draft = tab.locator("#draft");
      await draft.fill(src);
      await tab.getByRole("button", { name: "Expand message" }).click();
      await expect(jump).toBeHidden();
      await draft.press("Escape");
      await expect(jump).toBeVisible();
    }
  } finally { await safari.close(); }
});
test("mentions of an unpinned conversation reflect the live feed without replacing the reply", async ({ page }) => {
  const peer = await newConversation("Review partner", hub, "none");
  const name = "worker-" + worker;
  const id = await newConversation("Watch the review");
  hub.sessions.get(id)!.items.push({ id: id + "-a1", ord: 5, kind: "agent",
    text: "Discuss the result with @" + name + ".", ts: Date.now() / 1000 });
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  const link = frame.locator(".agent-body [data-open-member='" + peer + "']");
  await expect(link).toBeVisible();
  await expect(page.locator("#agents a[href='#/chat/" + peer + "']")).toHaveCount(0);
  const element = await link.elementHandle();
  const update = (working: boolean, waiting_on_you = false) =>
    hub.emit({ type: "state", session: peer, state: { id: peer, working, waiting_on_you, pin: "none" } });
  update(true);
  await expect(link.locator(".badge-ring")).toBeVisible();
  update(false, true);
  await expect(link.locator(".badge-ask")).toBeVisible();
  await link.hover();
  await expect(link).toHaveAttribute("title", "@" + name + "\nNeeds input");
  update(false);
  await expect(link.locator(".badge-ask, .badge-ring")).toHaveCount(0);
  expect(await element.evaluate(el => el.isConnected)).toBe(true);
  await link.click();
  await expect(page).toHaveURL(hub.url + "/#/chat/" + peer);
  await expect(frame.getByText("Review partner", { exact: true })).toBeVisible();
});

test("Search earlier brings a first hit from a previous page into view", async ({ page }) => {
  const id = await newConversation("Search the report");
  const target = "A cobalt sample";
  const replies = hub.sessions.get(id)!.items;
  for (let i = 1; i <= 112; i++) {
    replies.push({ id: "entry-" + i, ord: i + 1, kind: "agent", ts: 100 + i,
      text: i === 14 ? target : "Sample number " + i });
  }
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.getByText("Sample number 112", { exact: true })).toBeVisible();
  await expect(frame.getByText(target)).toHaveCount(0);
  await page.getByRole("button", { name: "Find in conversation" }).click();
  const field = page.locator("#find-text");
  await field.fill("cobalt");
  const earlier = page.getByRole("button", { name: "Search earlier" });
  await expect(earlier).toBeVisible();
  await earlier.click();
  await expect(page.locator(".chat-find [role=status]")).toHaveText("1 / 1");
  await expect(frame.getByText(target)).toBeInViewport();
  await expect(earlier).toHaveCount(0);
  await expect(field).toBeFocused();
});

test("a slow history page never restores a removed reply or overwrites a correction", async ({ page }) => {
  const id = await newConversation("Check the earlier result");
  const rows = Array.from({ length: 104 }, (_, i) => ({
    id: "history-" + i, ord: i + 2, kind: "agent", text: "Record " + i, ts: 100 + i,
  }));
  hub.sessions.get(id)!.items.push(...rows);
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  const record = (n: number) => frame.getByText("Record " + n, { exact: true });
  await expect(record(103)).toBeVisible();
  await expect(record(14)).toHaveCount(0);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === "/v1/sessions/" + id && url.searchParams.has("before"), async route => {
    const response = await route.fetch();
    hub.emit({ type: "items", session: id, remove: [rows[15].id], upsert: [{ ...rows[14], text: "Corrected" }] });
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByRole("button", { name: "Find in conversation" }).click();
  await page.locator("#find-text").fill("Record 16");
  try {
    await page.getByRole("button", { name: "Search earlier" }).click();
    await expect(frame.getByText("Corrected")).toBeVisible();
  } finally { release(); }
  await expect(record(16)).toBeVisible();
  await expect.soft(record(14)).toHaveCount(0);
  await expect.soft(record(15)).toHaveCount(0);
  await expect(frame.getByText("Corrected")).toBeVisible();
});

test("a failed history search offers an immediate retry without clearing the query", async ({ page }) => {
  const id = await newConversation("A paged history");
  const target = "The initial proposal";
  const rows = Array.from({ length: 100 }, (_, n) => ({
    id: "part-" + n, ord: n + 2, kind: "agent", text: n === 9 ? target : "Record " + n, ts: 100 + n,
  }));
  hub.sessions.get(id)!.items.push(...rows);
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.getByText("Record 99", { exact: true })).toBeVisible();
  await page.route(url => url.pathname === "/v1/sessions/" + id && url.searchParams.has("before"),
    route => route.fulfill({ status: 503, json: { error: "History unavailable" } }), { times: 1 });
  await page.getByRole("button", { name: "Find in conversation" }).click();
  const field = page.locator("#find-text");
  await field.fill("proposal");
  await page.getByRole("button", { name: "Search earlier" }).click();
  const retry = page.getByRole("button", { name: "Retry search" });
  await expect(retry).toBeVisible();
  await expect(field).toHaveValue("proposal");
  await expect(frame.getByText(target)).toHaveCount(0);
  await retry.click();
  await expect(frame.getByText(target)).toBeInViewport();
  await expect(page.locator(".chat-find [role=status]")).toHaveText("1 / 1");
});

test("a list refresh can clear a manual mark while the conversation stays open", async ({ page }) => {
  const id = await newConversation("Follow the updates");
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.getByText("Follow the updates")).toBeVisible();
  const reads = () => hub.seen.filter(r => r.path === "/v1/sessions/" + id + "/read" && r.method === "POST");
  const showReply = async (index: number) => {
    const message = { id: "incoming" + index, ord: 2 + index, kind: "agent", ts: Date.now() / 1000, text: "Update " + index };
    hub.sessions.get(id)!.items.push(message);
    hub.emit({ type: "items", session: id, upsert: [message], remove: [] });
    await expect(frame.getByText(message.text)).toBeInViewport();
  };
  hub.emit({ type: "state", session: id, state: { id, manual_unread: true } });
  await showReply(1);
  await page.waitForTimeout(900);
  expect(reads()).toHaveLength(0);
  const list = page.waitForResponse(r => new URL(r.url()).pathname === "/v1/sessions", { timeout: 5000 });
  hub.emit({ type: "list" });
  await list;
  await showReply(2);
  await expect.poll(reads).toHaveLength(1);
});

test("an in-flight read receipt cannot clear a newer manual mark", async ({ page }) => {
  const id = await newConversation("Stay unread");
  await signIn(page, "#/chat/" + id);
  const frame = chatFrame(page);
  await expect(frame.getByText("Stay unread")).toBeVisible();
  const path = "/v1/sessions/" + id + "/read";
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === path, async route => {
    const response = await route.fetch();
    hub.emit({ type: "state", session: id, state: { id, working: true, manual_unread: true } });
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  const acknowledged = page.waitForResponse(r => new URL(r.url()).pathname === path, { timeout: 8000 });
  const emit = (n: number) => hub.emit({ type: "items", session: id, remove: [], upsert: [
    { id: "item-" + n, ord: n + 2, kind: "agent", text: "Incoming reply " + n, ts: Date.now() / 1000 },
  ] });
  try {
    emit(1);
    await expect(page.locator("#stop")).toBeVisible();
  } finally { release(); }
  await acknowledged;
  emit(2);
  await expect(frame.getByText("Incoming reply 2")).toBeInViewport();
  await page.waitForTimeout(900);
  expect(hub.seen.filter(r => r.path === path && r.method === "POST")).toHaveLength(1);
});

test("first-run setup opens the chosen engine and stays dismissed on return", async ({ page }) => {
  const fresh = await startHub();
  try {
    await page.goto(fresh.url + "/?token=" + encodeURIComponent(fresh.token));
    const setup = page.getByRole("region", { name: "First run" });
    await expect(setup).toContainText("automatic memory updates use your coding engine’s quota");
    await setup.getByLabel("Name").fill("Ada");
    await setup.getByLabel("Language").selectOption("zh-Hant");
    await setup.getByLabel("Engine").selectOption("codex");
    await setup.getByRole("button", { name: "Launch Setup Agent" }).click();
    await expect(page).toHaveURL(/#\/chat\/conv-\d+$/);
    expect(fresh.sessions.get(page.url().split("#/chat/")[1])?.engine).toBe("codex");
    const response = page.waitForResponse(r => r.url().endsWith("/v1/onboarding"));
    await page.goto(fresh.url + "/#/chat/home-everything");
    expect(await (await response).json()).toMatchObject({ completed: true, person: { name: "Ada", lang: "zh-Hant", lang_auto: false } });
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
    await expect(setup).toHaveCount(0);
  } finally { await fresh.close(); }
});

test("a failed first-run status request after Skip does not bring the welcome back", async ({ page }) => {
  const fresh = await startHub();
  try {
    await page.goto(fresh.url + "/?token=" + encodeURIComponent(fresh.token));
    const setup = page.getByRole("region", { name: "First run" });
    await setup.getByRole("button", { name: "Skip" }).click();
    await expect(setup).toHaveCount(0);
    await page.route("**/v1/onboarding", route => route.abort());
    const failure = page.waitForEvent("requestfailed", r => r.url().endsWith("/v1/onboarding"));
    await page.reload();
    await failure;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(setup).toHaveCount(0);
  } finally { await fresh.close(); }
});

test("the client follows the browser's language unless the person chose one", async ({ browser }) => {
  const open = async (lang: string, langAuto: boolean) => {
    const board = await startHub({ id: "ada", name: "Ada", lang, langAuto });
    const context = await browser.newContext({ locale: "fr-FR" });
    const page = await context.newPage();
    try {
      // The sign-in page comes from the Hub, before any script.
      await page.goto(board.url);
      const signInButton = await page.getByRole("button").first().innerText();
      await page.goto(board.url + "/?token=" + encodeURIComponent(board.token));
      await expect(page.locator("#draft")).toBeVisible();
      return { signInButton, lang: await page.locator("html").getAttribute("lang"), placeholder: await page.locator("#draft").getAttribute("placeholder") };
    } finally { await context.close(); await board.close(); }
  };
  expect(await open("ja", true)).toEqual({ signInButton: "Se connecter", lang: "fr", placeholder: "Posez votre question" });
  expect(await open("ja", false)).toEqual({ signInButton: "サインイン", lang: "ja", placeholder: "何でも聞いてください" });
});

test("setup leaves language detection on until the person picks a language", async ({ page }) => {
  for (const pick of [undefined, "ja"]) {
    const board = await startHub({ id: "user", name: "the user", lang: "ja", langAuto: true });
    try {
      await page.goto(board.url + "/?token=" + encodeURIComponent(board.token));
      const setup = page.getByRole("region", { name: "First run" });
      const language = setup.getByLabel("Language");
      await expect(language.locator("option:checked")).toHaveText("Automatic (日本語)");
      if (pick) await language.selectOption(pick);
      await setup.getByRole("button", { name: "Skip" }).click();
      await expect(setup).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("lang", pick ?? "en");
      expect(await (await page.request.get(board.url + "/person.json")).json()).toMatchObject({ lang: "ja", lang_auto: !pick });
    } finally { await board.close(); }
  }
});

test("a language chosen during setup reaches the pages already open and keeps what they show", async ({ browser }) => {
  const board = await startHub({ id: "user", name: "the user", lang: "zh-Hant", langAuto: true });
  const context = await browser.newContext({ locale: "fr-FR" });
  const page = await context.newPage();
  try {
    await page.goto(board.url + "/?token=" + encodeURIComponent(board.token));
    const channels = page.frameLocator('#frames iframe[src="/app/channels.html"]');
    const wiki = page.frameLocator('#frames iframe[src="/app/pages.html"]');
    await page.click('a[href="#/channels"]');
    await expect(channels.locator("#chans")).toHaveAttribute("aria-label", "Canaux");
    await channels.locator("#gset").click();
    await expect(channels.locator("#gcard")).toBeVisible();
    await page.click('a[href="#/wiki"]');
    await expect(wiki.locator("html")).toHaveAttribute("lang", "fr");
    await wiki.locator("body").evaluate(() => { (window as any).kept = true; });
    await page.evaluate(() => { location.hash = "#/chat/home-everything"; });
    const setup = page.locator("section.setup");
    await setup.locator('select[name="lang"]').selectOption("de");
    await setup.getByRole("button", { name: "Passer" }).click();
    await expect(setup).toHaveCount(0);
    for (const root of [page.locator("html"), chatFrame(page).locator("html"), channels.locator("html"), wiki.locator("html")]) {
      await expect(root).toHaveAttribute("lang", "de");
    }
    await page.click('a[href="#/channels"]');
    await expect(channels.locator("#chans")).toHaveAttribute("aria-label", "Kanäle");
    await expect(channels.locator("#gcard")).toBeVisible();
    expect(await wiki.locator("body").evaluate(() => (window as any).kept)).toBe(true);
  } finally { await context.close(); await board.close(); }
});

test("manual pins from a child or unpinned creator appear once in the sidebar @gate", async ({ page }) => {
  const root = await newConversation("Group");
  const names = async () => (await (await page.request.get(hub.url + "/v1/sessions")).json()).agents;
  await signIn(page, `#/chat/${root}`);
  const host = (await names())[root];
  const child = await newConversation("Member", hub, host, host);
  const creator = (await names())[child];
  const row = (id: string) => page.locator(`#agents a[href="#/chat/${id}"]`);
  // The shell has no Pin button. Exercise the app endpoint in the signed-in page.
  const organize = (id: string, data: object) => page.evaluate(async ({ id, data }) => {
    const response = await fetch(`/v1/sessions/${id}/organize`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  }, { id, data });
  await row(child).click();
  for (const pinned of [true, false]) {
    if (!pinned) {
      await organize(child, { pin: "none" });
      await expect(row(child)).toHaveCount(0);
    }
    const id = await newConversation("New pin", hub, "none", creator);
    await expect(page).toHaveURL(new RegExp("#/chat/" + child + "$"));
    expect(await organize(id, { pin_default: true })).toMatchObject({ pin: pinned ? host : "toplevel" });
    await expect(row(id)).toBeVisible();
    if (pinned) {
      await expect(row(id)).toHaveClass(/child/);
      await expect(page.locator(`#agents a[href="#/chat/${child}"] + a`)).toHaveAttribute("href", "#/chat/" + id);
    } else {
      await expect(row(id)).not.toHaveClass(/child/);
    }
  }
});
