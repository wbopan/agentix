import fs from "node:fs";
import path from "node:path";
import { test } from "./fixtures";
import { assert, sendDock } from "./helpers";

test("screenshots", async ({ browser, baseURL }, testInfo) => {
  await runScreenshots(browser, baseURL, testInfo.outputDir);
});

async function runScreenshots(browser, baseUrl, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const cases = [
    { name: "chat-mac", demo: "chat", platform: "mac", width: 980, height: 820 },
    { name: "chat-iphone", demo: "chat", platform: "ios", width: 393, height: 852 },
    { name: "streaming-mac", demo: "streaming", platform: "mac", width: 980, height: 760 },
    { name: "home-mac", demo: "home", platform: "mac", width: 980, height: 760 },
    { name: "home-iphone", demo: "home", platform: "ios", width: 393, height: 852 },
  ];

  const errors = [];
  for (const c of cases) {
    for (const scheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width: c.width, height: c.height },
        colorScheme: scheme,
        deviceScaleFactor: 2,
      });
      page.on("pageerror", (e) => errors.push(`${c.name}-${scheme}: pageerror ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`${c.name}-${scheme}: console.error ${m.text()}`);
      });

      await page.goto(`${baseUrl}/index.html?demo=${c.demo}&platform=${c.platform}`, { waitUntil: "networkidle" });
      await sendDock(page);
      await page.waitForTimeout(250);

      // Ensure no horizontal page overflow
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert(!overflow, `${c.name}-${scheme} horizontal overflow`);

      const file = path.join(outDir, `${c.name}-${scheme}.png`);
      await page.screenshot({ path: file });
      console.log("wrote", file);
      await page.close();
    }
  }

  // Dedicated quote-reply showcase shots (floating Reply pill + quoted bubble; the quote goes to the native composer)
  for (const scheme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 980, height: 820 },
      colorScheme: scheme,
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (e) => errors.push(`quote-reply-${scheme}: pageerror ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`quote-reply-${scheme}: console.error ${m.text()}`);
    });
    await page.goto(`${baseUrl}/index.html?demo=chat&platform=mac`, { waitUntil: "networkidle" });
    await sendDock(page);
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      window.SwarmChat.receive({
        type: "patch",
        sessionId: "demo-chat-1",
        upsert: [{
          id: "s-demo-quote",
          ord: 99,
          kind: "user",
          text: "> Private Liquid Glass switch with @supports fallback\n\nLooks crisp, let's ship this in build 13.",
        }],
      });
    });
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      window.SwarmChat.receive({
        type: "command",
        name: "replySelection",
        payload: "Everything inside the main column now scrolls on WKWebView.scrollView, allowing the native Liquid Glass header to sample real content.",
      });
    });
    await page.waitForFunction(() => (window.__swarmSent || []).some((m) => m.action === "composerQuote" && m.focus &&
      m.text.startsWith("Everything inside the main column")), null, { timeout: 3000 });
    await page.waitForTimeout(120);
    // The chat stays pinned to the bottom, so quote text that is on screen.
    await page.evaluate(() => {
      const onScreen = (el) => { const r = el.getBoundingClientRect(); return r.top > 0 && r.bottom < window.innerHeight - 200; };
      const all = [...document.querySelectorAll(".agent-body li.task-item span:last-child, .agent-body p")];
      const target = all.reverse().find(onScreen) || all[0];
      if (target) {
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
      }
    });
    await page.waitForSelector("#selection-reply.visible", { timeout: 3000 });
    await page.waitForTimeout(180);
    const file = path.join(outDir, `quote-reply-mac-${scheme}.png`);
    await page.screenshot({ path: file });
    console.log("wrote", file);
    await page.close();
  }
  assert(errors.length === 0, `Errors during screenshots:\n${errors.join("\n")}`);
}

