// The pages speak the browser's language until the host names one.
import { expect, test } from "@playwright/test";

const BROWSERS = [
  ["en-GB", "en", "Context compacted", "Copy"],
  ["zh-CN", "zh-Hans", "上下文已压缩", "复制"],
  ["zh-HK", "zh-Hant", "上下文已壓縮", "複製"],
  ["ja-JP", "ja", "コンテキストを圧縮しました", "コピー"],
  ["ko-KR", "ko", "컨텍스트 압축됨", "복사"],
  ["es-MX", "es", "Contexto compactado", "Copiar"],
  ["fr-CA", "fr", "Contexte compacté", "Copier"],
  ["de-AT", "de", "Kontext komprimiert", "Kopieren"],
  ["pt-BR", "en", "Context compacted", "Copy"],
] as const;

const session = {
  type: "setSession", sessionId: "i18n", title: "Release", state: "idle", working: false, hasOlder: false,
  items: [
    { id: "u", ord: 1, kind: "user", ts: 1_760_000_000, text: "Ship it" },
    { id: "e", ord: 2, kind: "event", event: "compacted", ts: 1_760_000_010, text: "Context compacted" },
    { id: "a", ord: 3, kind: "agent", ts: 1_760_000_020, text: "Done.\n\n```js\nship()\n```" },
  ],
};

for (const [locale, tag, label, copy] of BROWSERS) {
  test(`a ${locale} browser reads the transcript in ${tag} @gate`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${baseURL}/index.html?demo=none&platform=mac`);
    const show = (lang?: string) => page.evaluate(({ lang, session }) => {
      (window as any).SwarmChat.receive({ type: "init", platform: "mac", lang });
      (window as any).SwarmChat.receive(session);
    }, { lang, session });
    await show();
    await expect(page.locator("html")).toHaveAttribute("lang", tag);
    await expect(page.locator(".chat-event .ev-label").first()).toHaveText(label);
    await expect(page.locator(".md-copy-btn > span:last-child")).toHaveText(copy);
    // A language the host names goes before the browser's, and redraws what is there.
    await show("de");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.locator(".chat-event .ev-label").first()).toHaveText("Kontext komprimiert");
    await expect(page.locator(".md-copy-btn > span:last-child")).toHaveText("Kopieren");
    expect(errors).toEqual([]);
    await context.close();
  });
}
