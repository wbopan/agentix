import { describe, expect, it } from "vitest";
import { systemLang } from "../src/env/lang";

const none = () => [];

describe("the system's language", () => {
  it.each([
    [{ LANG: "ja_JP.UTF-8" }, "ja"],
    [{ LANG: "zh_CN.UTF-8" }, "zh"],
    [{ LANG: "zh_TW.UTF-8" }, "zh-Hant"],
    [{ LANG: "de_AT.UTF-8@euro" }, "de"],
    [{ LANG: "en_US.UTF-8", LC_MESSAGES: "fr_FR.UTF-8" }, "fr"],
    [{ LANG: "ja_JP.UTF-8", LC_ALL: "ko_KR.UTF-8" }, "ko"],
    [{ LANG: "ja_JP.UTF-8", LC_ALL: "C" }, "en"],
    [{ LANG: "pt_BR.UTF-8" }, "en"],
    [{}, "en"],
  ])("reads %j as %s", (env, lang) => {
    expect(systemLang(env, none)).toBe(lang);
  });

  it("asks macOS for its languages before LANG, which there only follows the region", () => {
    expect(systemLang({ LANG: "en_US.UTF-8" }, () => ["zh-Hant-HK", "en-HK"])).toBe("zh-Hant");
    expect(systemLang({ LANG: "en_US.UTF-8" }, () => ["pt-BR", "es-MX"])).toBe("es");
    expect(systemLang({ LC_ALL: "de_DE.UTF-8" }, () => ["zh-Hans-CN"])).toBe("de");
  });
});
