description: Read before changing user-facing strings, translation catalogs, language detection, or the saved language.
updated: 2027-01-02

# Localization

- **The English text is the key.** `t()` (`frontend/src/shared/i18n.ts`) and `say()` (`hub/src/text.ts`) look it up in `locales/<lang>.json` and fall back to it. Changing English copy orphans its translations, which `scripts/check-locales.mjs` reports. The same English word with two meanings needs two keys ("Archive" the action, "Archive file" the type).
- **Translate while drawing.** Scripts load before the host names a language, so `t()` in a module-level table freezes the browser's language. Keep English in tables and call `t(row.label)` in the component. The check cannot see such dynamic keys missing from every catalog.
- **In the app, a literal given to a SwiftUI view translates itself, a `String` does not.** Add `.localized` to the literal or where a shared view draws it. AppKit and UIKit menus, alerts and accessibility labels take a `String` too. Leave it off where the type is `LocalizedStringKey`. Do that in the caller when the view also shows names the person chose: a repository called Archive must not be translated. First check that nothing compares the value: `connectionNotice` stays English because `ChatWebHostDelivery` matches on it.
- **One language per page, many bundles.** `index.html` loads separately built scripts. State inside a bundled module would exist once per bundle, so `i18n.js` owns `window.AgentixI18n` and must load first. Scripts run outside a page (`app/scripts/markdown-cases.js`) load it too.
- **A language switch must redraw cached rows.** The transcript reconciler skips blocks whose signature is unchanged, so the signature starts with the language.
- **`lang` and `lang_auto`.** `lang_auto: true` means the Hub's machine was asked, so clients prefer their own locale. Installs saved before detection have `lang` alone and count as chosen.
- **Codes.** `protocol/src/lang.ts` is the list. The launcher's `LANGS` copies it (checked). `zh` is Simplified Chinese everywhere except Apple's catalogs and `<html lang>`, which use `zh-Hans`. Guides call it "Chinese", because `refreshRendered` recognizes lines rendered under that name.
- **macOS `LANG` follows the region, not the language**, and is unset outside a terminal. `systemLang` reads `AppleLanguages` first unless `LC_ALL` is set.
- **Playwright reuses whatever listens on port 4173**, including another worktree's pages. A suite can pass without loading your build. Set `WEB_PORT` when other checkouts are active.

To add a language: `protocol/src/lang.ts`, `LANGS` in `agentix`, a JSON file in both `locales/` folders and their `index.ts`, and the String Catalogs.
