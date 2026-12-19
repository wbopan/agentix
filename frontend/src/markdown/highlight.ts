// Syntax highlighting through highlight.js (a curated set of languages, offline), drawn with the app's
// own token classes (tok-kw, tok-str, ...) so the colors stay in app.css and fileview's line view.
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { escapeHtml, Lru } from "./settings";

const LANGS = { bash, c, cpp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin, makefile, markdown, plaintext, python, ruby, rust, sql, swift, typescript, xml, yaml };
for (const [name, lang] of Object.entries(LANGS)) hljs.registerLanguage(name, lang);
// Names agents use that highlight.js does not know as such.
hljs.registerAliases(["zsh", "sh", "shell", "console"], { languageName: "bash" });
hljs.registerAliases(["scss", "less"], { languageName: "css" });
hljs.registerAliases(["jsonc", "jsonl", "ndjson"], { languageName: "json" });
hljs.registerAliases(["text", "txt", "plain", "log"], { languageName: "plaintext" });
hljs.registerAliases(["toml"], { languageName: "ini" });
hljs.registerAliases(["patch"], { languageName: "diff" });
hljs.registerAliases(["mdx"], { languageName: "markdown" });

// highlight.js scopes (the class after `hljs-`, sub-scopes joined by a space) to the app's token classes.
// A scope not listed takes the class of the one around it.
const TOK: Record<string, string> = {
  keyword: "tok-kw", literal: "tok-kw", built_in: "tok-kw", meta: "tok-kw", name: "tok-kw",
  "selector-tag": "tok-kw", "variable language_": "tok-kw", strong: "tok-kw",
  string: "tok-str", regexp: "tok-str", char: "tok-str", symbol: "tok-str", code: "tok-str",
  "meta string": "tok-str",
  comment: "tok-com", quote: "tok-com", doctag: "tok-com", bullet: "tok-com",
  number: "tok-num",
  type: "tok-type", "title class_": "tok-type", "title class_ inherited__": "tok-type", section: "tok-type",
  title: "tok-fn", "title function_": "tok-fn",
  attr: "tok-prop", attribute: "tok-prop", property: "tok-prop", "selector-attr": "tok-prop",
  addition: "tok-add", deletion: "tok-del",
};

interface Token { cls: string; text: string }

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'", "#39": "'" };

// The highlighted code as runs of text with one class each (or none).
function tokenize(code: string, lang: string): Token[] {
  const l = String(lang || "").toLowerCase().trim();
  if (!l || !hljs.getLanguage(l)) return [{ cls: "", text: code }];
  const html = hljs.highlight(code, { language: l, ignoreIllegals: true }).value;
  const tokens: Token[] = [];
  const stack: string[] = [];
  const re = /<span class="([^"]+)">|<\/span>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) stack.push(TOK[m[1].replace(/^hljs-/, "")] ?? stack[stack.length - 1] ?? "");
    else if (m[2] !== undefined) {
      const text = m[2].replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_, e) => ENTITY[e]);
      tokens.push({ cls: stack[stack.length - 1] ?? "", text });
    } else stack.pop();
  }
  return tokens;
}

const span = (cls: string, text: string) => (cls ? `<span class="${cls}">${escapeHtml(text)}</span>` : escapeHtml(text));

const MAX_LEN = 50000;
const cache = new Lru<string>(256);

export function highlight(code: string, lang?: string): string {
  const l = String(lang || "").toLowerCase().trim();
  if (code.length > MAX_LEN) return tokenize(code, l).map((t) => span(t.cls, t.text)).join("");
  const key = `${l}\u0000${code}`;
  let html = cache.get(key);
  if (html === undefined) {
    html = tokenize(code, l).map((t) => span(t.cls, t.text)).join("");
    cache.set(key, html);
  }
  return html;
}

// The whole document highlighted at once (so comments and strings that span lines stay right), then
// split into lines, each with its spans closed.
export function highlightLines(code: unknown, lang?: string): string[] {
  const lines: string[][] = [[]];
  for (const tok of tokenize(String(code ?? ""), String(lang || ""))) {
    const parts = tok.text.split("\n");
    parts.forEach((p, i) => {
      if (i > 0) lines.push([]);
      if (p) lines[lines.length - 1].push(span(tok.cls, p));
    });
  }
  return lines.map((parts) => parts.join(""));
}

const EXT_LANG: Record<string, string> = {
  swift: "swift", ts: "ts", tsx: "ts", js: "js", jsx: "js", mjs: "js", cjs: "js",
  py: "py", rs: "rust", go: "go", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp",
  java: "java", kt: "kotlin", rb: "ruby", sh: "sh", bash: "bash", zsh: "zsh",
  css: "css", scss: "css", html: "html", htm: "html", xml: "xml", svg: "xml",
  json: "json", yaml: "yaml", yml: "yaml", toml: "toml", sql: "sql", md: "md", mdx: "md",
};

function inferLangFromFilePath(path: string): string {
  const clean = String(path || "").trim().replace(/^["']|["']$/g, "");
  if (!clean || clean === "/dev/null") return "";
  const base = clean.split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : EXT_LANG[base.slice(dot + 1).toLowerCase()] || "";
}

// A diff, each changed line marked and its code highlighted in the language of the file it changes
// (from the diff's headers, or the fence's hint: ```diff-ts). Newlines stay in the text for Copy.
export function highlightDiffBlock(code: string, hintLang: string): string {
  const lines = String(code ?? "").split("\n");
  let curLang = hintLang || "";
  return lines.map((line, idx) => {
    const nl = idx < lines.length - 1 ? '<span class="md-diff-nl" aria-hidden="true">\n</span>' : "";
    if (/^(diff --git|index |--- |\+\+\+ )/.test(line)) {
      const gitM = line.match(/^diff --git\s+a\/.+?\s+b\/(.+)$/);
      const hdrM = !gitM && line.match(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/);
      const inferred = inferLangFromFilePath(gitM ? gitM[1] : (hdrM ? hdrM[1] : ""));
      if (inferred) curLang = inferred;
      return `<span class="md-diff-line is-meta">${escapeHtml(line)}</span>${nl}`;
    }
    if (line.startsWith("@@")) return `<span class="md-diff-line is-hunk">${escapeHtml(line)}</span>${nl}`;
    if (line.startsWith("+") || line.startsWith("-")) {
      const sign = line[0];
      const body = line.slice(1);
      const bodyHtml = curLang ? highlight(body, curLang) : escapeHtml(body);
      return `<span class="md-diff-line ${sign === "+" ? "is-add" : "is-del"}"><span class="md-diff-sign">${sign}</span>${bodyHtml}</span>${nl}`;
    }
    if (curLang && line.startsWith(" ")) {
      return `<span class="md-diff-line"><span class="md-diff-sign"> </span>${highlight(line.slice(1), curLang)}</span>${nl}`;
    }
    return `<span class="md-diff-line">${curLang ? highlight(line, curLang) : escapeHtml(line)}</span>${nl}`;
  }).join("");
}
