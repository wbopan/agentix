// The specs' `test`: Playwright's, with every page the specs open remembering the latest `composerState`
// it posted to the native side (window.__composerState). The page posts it only when it changes, so a
// spec that empties __swarmSent would otherwise lose it.
import { test as base, type Browser } from "@playwright/test";

function composerProbe() {
  const watch = (arr: any) => {
    if (!Array.isArray(arr) || (arr as any).__probe) return arr;
    const push = arr.push;
    Object.defineProperty(arr, "__probe", { value: true });
    arr.push = function (...items: any[]) {
      for (const m of items) if (m && m.action === "composerState") (window as any).__composerState = m;
      return push.apply(this, items);
    };
    return arr;
  };
  let sent: any;
  Object.defineProperty(window, "__swarmSent", { configurable: true, get: () => sent, set: (v) => { sent = watch(v); } });
}

function probeComposer(browser: Browser): Browser {
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...a) => { const p = await newPage(...a); await p.addInitScript(composerProbe); return p; };
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...a) => { const c = await newContext(...a); await c.addInitScript(composerProbe); return c; };
  return browser;
}

export const test = base.extend<{}, {}>({
  browser: [async ({ browser }, use) => { await use(probeComposer(browser)); }, { scope: "worker" }],
});
