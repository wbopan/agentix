import { describe, expect, it } from "vitest";
import { LANGS, matchLang, translate, type Catalogs } from "../src/lang";

describe("matchLang", () => {
  it.each([
    [["en-US"], "en"], [["zh-CN"], "zh"], [["zh"], "zh"], [["zh-Hans-HK"], "zh"], [["zh_SG.UTF-8"], "zh"],
    [["zh-Hant"], "zh-Hant"], [["zh_TW.UTF-8"], "zh-Hant"], [["zh-HK"], "zh-Hant"], [["zh-Hant-CN"], "zh-Hant"],
    [["ja_JP.UTF-8"], "ja"], [["ko-KR"], "ko"], [["es_MX"], "es"], [["fr-CA"], "fr"], [["de_DE@euro"], "de"],
  ])("%j is %s", (tags, lang) => expect(matchLang(tags)).toBe(lang));

  it("takes the first supported preference, else English", () => {
    expect(matchLang(["pt-BR", "es", "fr"])).toBe("es");
    for (const tags of [[], ["pt-BR"], ["C.UTF-8"], ["POSIX"], ["", null, undefined], ["constructor"], ["__proto__"]]) expect(matchLang(tags)).toBe("en");
    for (const lang of LANGS) expect(matchLang([lang])).toBe(lang);
  });
});

it("translate fills holes once and falls back to English", () => {
  const catalogs = { zh: { "{a} to {b}": "{b} 来自 {a}" } } as unknown as Catalogs;
  expect(translate(catalogs, "zh", "{a} to {b}", { a: "{b}", b: "$&" })).toBe("$& 来自 {b}");
  expect(translate(catalogs, "zh", "Missing {n}", { n: 2 })).toBe("Missing 2");
  expect(translate(catalogs, "zh", "toString")).toBe("toString");
  expect(translate(catalogs, "en", "{x}", {})).toBe("{x}");
});
