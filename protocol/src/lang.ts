/** The languages Agentix speaks to the person, by the code stored in `person.lang`. English is the source text and
 *  the fallback. `zh` is Simplified Chinese. `name` is what prompts call the language, `label` its own name. */
export const LANGUAGES = {
  en: { name: "English", label: "English" },
  zh: { name: "Chinese", label: "简体中文" },
  "zh-Hant": { name: "Traditional Chinese", label: "繁體中文" },
  ja: { name: "Japanese", label: "日本語" },
  ko: { name: "Korean", label: "한국어" },
  es: { name: "Spanish", label: "Español" },
  fr: { name: "French", label: "Français" },
  de: { name: "German", label: "Deutsch" },
} as const;

export type Lang = keyof typeof LANGUAGES;
export const LANGS = Object.keys(LANGUAGES) as [Lang, ...Lang[]];

/** The first tag that names a supported language, from BCP 47 (`zh-Hant-HK`) or POSIX (`zh_TW.UTF-8`) spellings. */
export function matchLang(tags: readonly unknown[]): Lang {
  for (const tag of tags) {
    const [base, ...rest] = String(tag ?? "").split(/[.@]/)[0].toLowerCase().split(/[-_]/);
    if (base === "zh") {
      const hant = rest.includes("hant") || (!rest.includes("hans") && rest.some(r => r === "tw" || r === "hk" || r === "mo"));
      return hant ? "zh-Hant" : "zh";
    }
    if (Object.hasOwn(LANGUAGES, base)) return base as Lang;
  }
  return "en";
}

export type Vars = Record<string, unknown>;
export type Catalogs = Record<Exclude<Lang, "en">, Record<string, string>>;

/** `en` in `lang`, or as it is when the catalog lacks it, with each `{name}` filled from `vars`. */
export function translate(catalogs: Catalogs, lang: Lang, en: string, vars?: Vars): string {
  const text = (lang !== "en" && Object.hasOwn(catalogs[lang], en) && catalogs[lang][en]) || en;
  return vars ? text.replace(/\{(\w+)\}/g, (hole, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : hole)) : text;
}
