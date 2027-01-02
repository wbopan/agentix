// The page's language, shared by all of its scripts through i18n.js. It follows the browser (in the app, the app's
// own language) until the host names one. `t("Show {n} more", { n })` looks the English up in `locales/<lang>.json`.
// Call it while rendering, not at module load: the host names the language after the scripts run.
import { type Catalogs, type Lang, matchLang, translate, type Vars } from "@agentix/protocol/lang";

export interface I18nGlobal { catalogs: Catalogs; lang: Lang }

export const lang = (): Lang => window.AgentixI18n.lang;

/** What the host chose, or the browser's language for nothing. */
export function setLang(tag?: unknown) {
  const next = window.AgentixI18n.lang = matchLang(tag ? [tag] : navigator.languages);
  document.documentElement.lang = next === "zh" ? "zh-Hans" : next;
}

export const t = (en: string, vars?: Vars): string => translate(window.AgentixI18n.catalogs, lang(), en, vars);

/** "Dec 3" or "12月3日", or the parts asked for. */
export const date = (d: Date, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" }): string =>
  new Intl.DateTimeFormat(lang(), options).format(d);
