// The browser shell (web/), driven through a real hub that serves it the way production does. A stand-in
// runner answers the hub at its protocol (support/hub.ts), so the shell, the hub and the app pages in its
// frames all run their real code.
import { expect, test, type Page } from "@playwright/test";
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

// A conversation made the way the app makes one (POST /v1/sessions through the hub, which pins it).
async function newConversation(text: string): Promise<string> {
  const r = await fetch(`${hub.url}/v1/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text, engine: "claude-code", model: "opus" }),
  });
  expect(r.ok).toBeTruthy();
  return (await r.json()).session.id;
}

async function signIn(page: Page, route = "") {
  await page.goto(`${hub.url}/?token=${encodeURIComponent(hub.token)}`);
  await expect(page.locator("#shell")).toBeVisible();
  if (route) await page.evaluate((h) => { location.hash = h; }, route);
}

const chatFrame = (page: Page) => page.frameLocator('#frames iframe[src="/app/index.html"]');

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
  await expect(page.locator("#draft")).toHaveValue("");
  await page.goto(hub.url + "/#/chat/home-everything");
  await expect(page).toHaveURL(new RegExp("#/chat/" + id + "$"));
  await expect(page.locator("#side .row-title", { hasText: "Everything" })).toHaveCount(1);
  expect(hub.sessions.size).toBe(1);
});

test("a message in a chat reaches the hub and shows in the transcript @gate", async ({ page }) => {
  const id = await newConversation("Check the nightly build");
  await signIn(page, `#/chat/${id}`);
  await expect(chatFrame(page).locator(".block-user").first()).toContainText("Check the nightly build");
  await expect(page.locator("#draft")).toHaveAttribute("placeholder", "Ask anything");
  await page.fill("#draft", "And the iPad one");
  await page.click("#send");
  await expect.poll(() => hub.seen.find((r) => r.path === `/v1/sessions/${id}/messages`)?.body).toMatchObject({ text: "And the iPad one", device: "Web" });
  await expect(chatFrame(page).locator(".block-user")).toHaveCount(2);
  // The chat's own engine's models.
  await expect(page.locator("#model option")).toHaveText(["Opus", "Sonnet"]);
  await page.selectOption("#model", "sonnet");
  await expect.poll(() => hub.seen.find((r) => r.path === `/v1/sessions/${id}/model`)?.body).toEqual({ model: "sonnet" });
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

test("single-quote embedded pill in the composer @gate", async ({ page }) => {
  const id = await newConversation("First message");
  const other = await newConversation("Second session");
  hub.sessions.get(id)!.items.push({ id: `${id}-a1`, ord: 5, kind: "agent", text: "Line one\nLine two", ts: Date.now() / 1000 });
  await signIn(page, `#/chat/${id}`);
  await expect(chatFrame(page).locator(".agent-body").first()).toContainText("Line one");

  // Trigger composerQuote from the chat iframe (as swipe-to-quote / selection Reply / context menu does).
  const sendQuote = (text: string) => page.evaluate((q) => {
    const win = (document.querySelector('#frames iframe[src="/app/index.html"]') as HTMLIFrameElement).contentWindow as any;
    win.webkit.messageHandlers.swarm.postMessage({ action: "composerQuote", text: q, focus: true });
  }, text);

  await sendQuote("Line one\nLine two");
  await expect(page.locator(".composer-quote")).toBeVisible();
  await expect(page.locator(".composer-quote-text")).toHaveText("Line one Line two");
  // Bare quote cannot send by accident.
  await expect(page.locator("#send")).toBeDisabled();

  // Typing draft text keeps the quote; quoting again replaces it without touching the draft.
  await page.fill("#draft", "Looks good");
  await expect(page.locator("#send")).toBeEnabled();
  await sendQuote("Replaced excerpt");
  await expect(page.locator(".composer-quote-text")).toHaveText("Replaced excerpt");
  await expect(page.locator("#draft")).toHaveValue("Looks good");

  // Switching sessions preserves per-session draft + quote cleanly.
  await page.click(`#agents a[href="#/chat/${encodeURIComponent(other)}"]`);
  await expect(page.locator(".composer-quote")).toHaveCount(0);
  await expect(page.locator("#draft")).toHaveValue("");
  await page.click(`#agents a[href="#/chat/${encodeURIComponent(id)}"]`);
  await expect(page.locator(".composer-quote-text")).toHaveText("Replaced excerpt");
  await expect(page.locator("#draft")).toHaveValue("Looks good");

  // Clearing with × removes the quote without touching draft text.
  await page.click(".composer-quote-clear");
  await expect(page.locator(".composer-quote")).toHaveCount(0);
  await expect(page.locator("#draft")).toHaveValue("Looks good");

  // Quote again with leading/trailing blank lines + blank interior line and send:
  // normalizes edges, emits `>` for blank interior lines, and renders the sent user quote pill.
  await sendQuote("\n  Line one\n\nLine two  \n");
  await expect(page.locator(".composer-quote-text")).toHaveText("Line one Line two");
  await page.click("#send");
  await expect.poll(() => hub.seen.filter((r) => r.path === `/v1/sessions/${id}/messages`).at(-1)?.body).toMatchObject({
    text: "> Line one\n>\n> Line two\n\nLooks good",
    device: "Web",
  });
  await expect(page.locator(".composer-quote")).toHaveCount(0);
  await expect(page.locator("#draft")).toHaveValue("");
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
