// Use the packaged preview and a disposable, loopback-only Hub.
import { chromium } from "@playwright/test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import hub from "../../hub/dist/hub-node.cjs";

const [, , file, screenshots] = process.argv;
if (!file) throw new Error("Usage: node frontend/scripts/check-artifact.mjs file.html [screenshot-directory]");
const content = readFileSync(file, "utf8");
if (screenshots) mkdirSync(screenshots, { recursive: true });
const data = mkdtempSync(join(tmpdir(), "artifact-check-"));
const host = hub.start({ host: "127.0.0.1", port: 0, data, credentials: {} });
let browser;
try {
  await once(host.server, "listening");
  const base = "http://127.0.0.1:" + host.server.address().port;
  browser = await chromium.launch();
  for (const [device, width, height] of [["desktop", 1366, 900], ["mobile", 390, 844]]) {
    for (const theme of ["light", "dark"]) {
      const name = device + "-" + theme;
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, isMobile: device === "mobile" });
      await page.context().addCookies([{ name: "agentix_web", value: host.token, url: base }]);
      const issues = [];
      page.on("pageerror", error => issues.push(error.message));
      page.on("console", message => { if (message.type() === "error") issues.push(message.text()); });
      await page.goto(base + "/app/index.html?mode=artifact");
      await page.evaluate(({ theme, device, content }) => {
        window.SwarmChat.receive({ type: "init", platform: device === "desktop" ? "mac" : "ios", theme });
        window.SwarmChat.setArtifact({ sessionId: "preview", relPath: device + "-" + theme + ".html", kind: "html", content, theme });
      }, { theme, device, content });
      const frame = page.frameLocator(".artifact-html-frame");
      await frame.locator("script[data-swarm-embed-boot]").waitFor({ state: "attached", timeout: 5000 });
      await page.waitForTimeout(350);
      issues.push(...await frame.locator("html").evaluate(async root => {
        await document.fonts.ready;
        const errors = [];
        if (root.scrollWidth > root.clientWidth + 1) errors.push("horizontal overflow");
        // Fixed content and negative offsets can fall outside the viewport
        // without increasing the document's scrollWidth.
        function outside(el, rect) {
          if (!rect.width || !rect.height || rect.left >= -1 && rect.right <= root.clientWidth + 1) return false;
          for (let node = el; node && node !== root; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (node !== el && ["scroll", "auto"].includes(style.overflowX) && node.scrollWidth > node.clientWidth) {
              const box = node.getBoundingClientRect();
              if (box.left >= -1 && box.right <= root.clientWidth + 1 &&
                  rect.left >= box.left - node.scrollLeft - 1 &&
                  rect.right <= box.left - node.scrollLeft + node.scrollWidth + 1) return false;
            }
            if (style.position === "fixed") break;
          }
          return true;
        }
        const range = document.createRange();
        for (const el of document.querySelectorAll("*")) {
          const css = getComputedStyle(el);
          if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
          const label = el.tagName + (el.id ? "#" + el.id : "");
          if (["hidden", "clip"].includes(css.overflowX) && el.scrollWidth > el.clientWidth + 1 ||
              ["hidden", "clip"].includes(css.overflowY) && el.scrollHeight > el.clientHeight + 1) {
            errors.push("clipped " + label);
          }
          if (el.matches("button, input, textarea, select, [role=button], a[href], img, canvas")) {
            if (outside(el, el.getBoundingClientRect())) errors.push("offscreen " + label);
          } else {
            for (const child of el.childNodes) {
              if (child.nodeType !== Node.TEXT_NODE || !child.textContent.trim()) continue;
              range.selectNodeContents(child);
              if (outside(el, range.getBoundingClientRect())) {
                errors.push("offscreen text in " + label);
                break;
              }
            }
          }
        }
        return errors;
      }));
      if (screenshots) await page.screenshot({ path: join(screenshots, name + ".png") });
      console.log(name, issues.length ? "FAIL " + issues.join(", ") : "PASS");
      if (issues.length) process.exitCode = 1;
      await page.close();
    }
  }
} finally {
  await browser?.close();
  await host.close();
  rmSync(data, { recursive: true, force: true });
}
