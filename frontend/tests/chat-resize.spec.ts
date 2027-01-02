import { expect } from "@playwright/test";
import { test as base } from "./fixtures";
import { sendDock, solidPng, webkitPage } from "./helpers";

for (const browserName of ["chromium", "webkit"] as const) base.describe(browserName, () => {
  const test = base.extend({ browserName });
  for (const scenario of ["history", "bottom", "inset"] as const) {
    const history = scenario !== "bottom";
    const inset = scenario === "inset" ? 116 : 0;
    for (const kind of ["visualize", "ui-card", "images", "decision", "draft"] as const) {
      if (inset && kind !== "draft" && kind !== "decision") continue;
      test(`late ${kind} resize preserves ${scenario} @gate`, async ({ browser, baseURL }) => {
        expect(browser.browserType().name()).toBe(browserName);
        const options = { viewport: { width: 390, height: 700 }, hasTouch: true };
        const page = inset ? await browser.newPage(options) : await webkitPage(browser, options);
        await page.addInitScript(() => { window.AGENTIX_API = location.origin; });
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        await page.route("**/v1/fs/slow/*", async route => {
          await gate;
          await route.fulfill({ contentType: "image/png", body: solidPng(80, 240) });
        });
        await page.route("**/v1/decisions/*", async route => {
          await gate;
          await route.fulfill({ json: [{
            message_id: "msg_2", owner: "writer", status: "open", question: "Which plan?",
            card: { blocks: [{ type: "section", text: "Which plan?" }] },
            card_design: { layout: "decision", options: [{ id: "a", label: "First" }, { id: "b", label: "Second" }] },
            allow_custom_reply: true,
          }] });
        });
        await page.route("**/v1/drafts", async route => {
          await gate;
          await route.fulfill({ json: { owner: "writer", channel: "Email", recipient: "team@example.com",
            body: "Report details. ".repeat(20), status: "open" } });
        });
        await page.goto(`${baseURL}/index.html?demo=none&platform=ios`);
        await sendDock(page, { height: 100 });
        if (inset) await page.evaluate(top => window.SwarmChat.receive({ type: "inset", top }), inset);
        await page.evaluate(({ history, kind }) => {
          const rows = (start: number) => Array.from({ length: 28 }, (_, i) => ({
            kind: "user", ord: i + start, id: "row" + (i + start), text: "Reading row " + (i + start),
          }));
          const item = (large: boolean) => ({
            id: "slow", ord: 40, kind: "tool", tool: { name: "user_message", status: "done", msg: {
              ids: ["msg_1"], head_id: "msg_1", last_message: true,
              bubbles: [kind === "images" ? "![inline](file:///slow/inline.png)" : "Report"],
              ...(kind === "decision" ? { decision_ids: ["msg_2"] } :
                kind === "draft" ? { widget: { type: "draft" } } :
                kind === "images" ? { attached_outputs: [{ kind: "file", ref: "/slow/photo.png", title: "Photo" }] } : {
                widget: { type: kind, widget_code: kind === "visualize"
                  ? `<div style="height:90px"></div><script>addEventListener("message", e => {
                      if (typeof e.data === "number") document.querySelector("div").style.height = e.data + "px";
                    })</script>`
                  : `<ui-card><ui-header title="Report"/>${large ? "<ui-section>Expanded row</ui-section>".repeat(10) : ""}</ui-card>` },
              }),
            } },
          });
          window.SwarmChat.receive({ type: "setSession", sessionId: "resize", state: "idle",
            items: [...rows(1), item(false), ...(history ? rows(50) : [])] });
          window.resizeReport = (large: boolean) => {
            if (kind === "visualize") document.querySelector("iframe")!.contentWindow!.postMessage(large ? 460 : 90, "*");
            if (kind === "ui-card") window.SwarmChat.receive({ type: "patch", sessionId: "resize", upsert: [item(large)] });
          };
        }, { history, kind });
        const target = page.locator(kind === "decision" ? ".decision-stack" : kind === "images" ? ".att-media-tile" : "[data-widget-msg]");
        await expect(target).toHaveCount(1);
        if (kind === "visualize") await expect(page.locator(".widget-vis-frame")).toHaveCSS("height", "94px");
        // Let the initial arrival snap window expire.
        await page.waitForTimeout(950);
        if (inset) {
          // The loading card and the row above it both sit behind the native header.
          const bottom = () => target.evaluate(el => Math.round(el.closest("[data-block-id]")!.getBoundingClientRect().bottom));
          await page.mouse.wheel(0, await bottom() - (inset - 8));
          await expect.poll(bottom).toBe(inset - 8);
          await page.waitForTimeout(350);
        } else if (history) {
          await page.mouse.wheel(0, -350);
          await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY)).toBeGreaterThan(300);
          await page.waitForTimeout(350);
          expect(await target.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(0);
        }
        const initial = await target.evaluate(el => el.clientHeight);
        await page.evaluate(({ history, inset }) => {
          const marker = [...document.querySelectorAll("[data-slot='blocks'] > [data-block-id]")]
            .find(el => el.getBoundingClientRect().height > 10 && el.getBoundingClientRect().top >= inset && el.getBoundingClientRect().top < innerHeight)!;
          const position = () => history ? marker.getBoundingClientRect().top : document.documentElement.scrollHeight - innerHeight - scrollY;
          const start = history ? position() : 0;
          window.sampleShift = () => Math.abs(position() - start);
          window.shifts = [window.sampleShift()];
          new ResizeObserver(() => window.shifts.push(window.sampleShift())).observe(document.getElementById("root")!);
          // Hold the transcript still with a finger while content above it settles.
          if (history && !inset) window.dispatchEvent(new Event("touchstart"));
          window.resizeReport(true);
        }, { history, inset });
        const reversible = history && (kind === "visualize" || kind === "ui-card");
        release();
        if (kind === "images") {
          const images = page.locator(".att-media-tile img, img[data-md-img]");
          await expect(images).toHaveCount(2);
          await expect.poll(() => images.evaluateAll(imgs => imgs.every(img => img.naturalWidth === 80))).toBe(true);
        } else {
          await expect.poll(() => target.evaluate(el => el.clientHeight)).toBeGreaterThan(initial + 100);
          if (reversible) {
            await page.evaluate(() => window.resizeReport(false));
          }
        }
        if (reversible || kind === "images") {
          await expect.poll(() => target.evaluate(el => el.clientHeight)).toBe(initial);
        }
        if (history && !inset) await page.evaluate(() => window.dispatchEvent(new Event("touchend")));
        await page.waitForTimeout(350);
        const shifts = await page.evaluate(() => [...window.shifts, window.sampleShift()]);
        expect(shifts.length).toBeGreaterThanOrEqual(kind === "images" ? 2 : 3);
        expect(Math.max(...shifts), JSON.stringify(shifts)).toBeLessThanOrEqual(2);
        await page.close();
      });
    }
  }

  for (const desktop of [false, true]) {
    test(`resize at the top edge and inside a tall widget on ${desktop ? "desktop" : "mobile"} @gate`, async ({ browser, baseURL }) => {
      const viewport = desktop ? { width: 1120, height: 820 } : { width: 390, height: 700 };
      const page = await webkitPage(browser, { viewport, hasTouch: !desktop });
      await page.goto(`${baseURL}/index.html?demo=none&platform=${desktop ? "mac" : "ios"}`);
      await sendDock(page, { height: 100 });
      await page.evaluate(() => {
        const widget = (ord: number) => ({
          id: "w" + ord, ord, kind: "tool", tool: { name: "user_message", status: "done", msg: {
            ids: ["msg_" + ord], head_id: "msg_" + ord, bubbles: ["Chart"], last_message: true,
            widget: { type: "visualize", widget_code: `<div style="height:90px"></div>
              <script>addEventListener("message", e => {
                if (typeof e.data === "number") document.querySelector("div").style.height = e.data + "px";
              })</script>` },
          } },
        });
        const items = Array.from({ length: 70 }, (_, ord) => ord === 30 || ord === 31 ? widget(ord)
          : { id: "m" + ord, ord, kind: "user", text: "Message " + ord });
        window.SwarmChat.receive({ type: "setSession", sessionId: "edge", state: "idle", items });
      });
      const frames = page.locator(".widget-vis-frame");
      const block = page.locator('[data-block-id="w31:widget"]');
      const row = page.locator('[data-block-id="m32"]');
      await expect(frames).toHaveCount(2);
      await expect(frames.last()).toHaveCSS("height", "94px");
      await page.waitForTimeout(950);
      const place = async (edge: "top" | "bottom", y: number) => {
        const position = () => block.evaluate((el, edge) => el.getBoundingClientRect()[edge], edge);
        await page.mouse.wheel(0, Math.round(await position()) - y);
        await expect.poll(async () => Math.abs(await position() - y)).toBeLessThan(1);
        await page.waitForTimeout(350);
      };
      const resize = async (height: number, both = false) => {
        await frames.evaluateAll((els, { height, both }) => {
          for (const frame of both ? els : els.slice(-1)) frame.contentWindow!.postMessage(height, "*");
        }, { height, both });
        await expect(frames.last()).toHaveCSS("height", (height + 4) + "px");
        if (both) await expect(frames.first()).toHaveCSS("height", (height + 4) + "px");
        await page.waitForTimeout(500);
      };
      for (const tail of [1, 8]) {
        await place("bottom", tail);
        const samples = await row.evaluateHandle(el => {
          const positions = [el.getBoundingClientRect().top];
          const observer = new ResizeObserver(() => positions.push(el.getBoundingClientRect().top));
          observer.observe(document.getElementById("root")!);
          return { positions, observer };
        });
        for (const height of [460, 90]) {
          await resize(height, tail === 8);
          const positions = await samples.evaluate(s => s.positions);
          positions.push(await row.evaluate(el => el.getBoundingClientRect().top));
          const drift = Math.max(...positions.map(y => Math.abs(y - positions[0])));
          expect(drift, `tail ${tail}px: row positions ${positions}`).toBeLessThanOrEqual(2);
        }
        await samples.evaluate(s => s.observer.disconnect());
        await samples.dispose();
      }
      await resize(900);
      await place("top", -200);
      await resize(1150);
      expect(Math.abs(await block.evaluate(el => el.getBoundingClientRect().top) + 200)).toBeLessThanOrEqual(2);
      await page.close();
    });
  }
});
