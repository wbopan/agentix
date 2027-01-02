#!/usr/bin/env node
// Every string shown to the person has a translation in every language, with the same {holes}, and no catalog keeps
// a string nothing uses. Needs no packages.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const files = (dir, ext) => fs.readdirSync(path.join(root, dir), { recursive: true }).filter((f) => ext.test(f)).map((f) => path.join(dir, f));
const unescape = (literal) => JSON.parse(`"${literal}"`);
const problems = [];

// protocol/src/lang.ts is the list of languages. The launcher (Python) and Xcode need their own copies.
const LANGS = [...read("protocol/src/lang.ts").matchAll(/^ {2}"?([\w-]+)"?: \{ name:/gm)].map((m) => m[1]);
const OTHERS = LANGS.filter((lang) => lang !== "en");
const launcher = [...read("agentix").match(/^LANGS = \((.*)\)$/m)[1].matchAll(/"([\w-]+)"/g)].map((m) => m[1]);
if (String(launcher) !== String(LANGS)) problems.push(`agentix: LANGS is ${launcher}, protocol/src/lang.ts has ${LANGS}`);

const holes = (text) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort().join(" ");

// Calls with a literal key: t("…"), say("…") and either side of t(one ? "…" : "…"). Keys reached through a table
// (`t(meta.label)`) are only checked for being some string in the source.
function keysIn(source, name) {
  const call = new RegExp(String.raw`(?<![\w.$])${name}\((?:"((?:[^"\\]|\\.)*)"|[^"()]*\? "((?:[^"\\]|\\.)*)" : "((?:[^"\\]|\\.)*)")`, "g");
  return [...source.matchAll(call)].flatMap((m) => [m[1], m[2], m[3]]).filter((key) => key !== undefined).map(unescape);
}

function check(dir, name, sources, pages = []) {
  const text = sources.map(read).join("\n");
  const used = new Set(keysIn(text, name));
  for (const page of pages) for (const m of read(page).matchAll(/\{\{(.+?)\}\}/g)) if (m[1] !== "lang") used.add(m[1]);
  const literals = new Set([...used, ...[...text.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].flatMap((m) => { try { return [unescape(m[1])]; } catch { return []; } })]);
  const catalogs = Object.fromEntries(OTHERS.map((lang) => [lang, JSON.parse(read(`${dir}/${lang}.json`))]));
  const all = new Set([...used, ...OTHERS.flatMap((lang) => Object.keys(catalogs[lang]))]);
  for (const key of all) {
    if (!literals.has(key)) problems.push(`${dir}: nothing uses ${JSON.stringify(key)}`);
    for (const lang of OTHERS) {
      const text = catalogs[lang][key];
      if (!text) problems.push(`${dir}/${lang}.json: missing ${JSON.stringify(key)}`);
      else if (holes(text) !== holes(key)) problems.push(`${dir}/${lang}.json: {holes} differ in ${JSON.stringify(key)}`);
    }
  }
  return all.size;
}

const web = check("frontend/src/locales", "t", files("frontend/src", /\.tsx?$/));
const hub = check("hub/src/locales", "say", files("hub/src", /\.ts$/), ["web/login.html"]);

// The app's String Catalog. SwiftUI looks up the literals given to its own views, and the app's rows do the same
// with `.localized`. Interpolated text is not checked: Xcode derives those keys from the types.
function checkApp() {
  const text = files("app/Swarm", /\.swift$/).concat(files("app/Packages/AgentixCore/Sources", /\.swift$/)).map(read).join("\n").replace(/^\s*\/\/.*$/gm, "");
  const literal = String.raw`"((?:[^"\\\n]|\\.)*)"`;
  const views = "Button|Text|Label|Picker|Section|Toggle|Menu|CommandMenu|LabeledContent|ContentUnavailableView|TextField|SecureField|accessibilityLabel|accessibilityHint|help|navigationTitle|alert|confirmationDialog|SettingsToggleRow|SettingsFootnote|sectionHeader|ModalGlass\\w+|RuntimeEmptyState|RuntimeGroupCard|quickAction|Action|ActionError|reportActionError|show|offerUndo";
  const call = new RegExp(String.raw`(?<!\w)(?:${views})\(\s*(?:title: )?(?:${literal}|[^"()\n]{1,70}\? ${literal} : ${literal})`, "g");
  // Literals with `.localized`, the command table, and the second string of an error or an undo.
  const marked = new RegExp(String.raw`${literal}\.localized|make\("\w+", ${literal}|name: \{[^}\n]*\? ${literal} : ${literal}|(?:name|message): ${literal}`, "g");
  const shown = new Set([...text.matchAll(call), ...text.matchAll(marked)].flatMap((m) => m.slice(1)).filter((key) => key && !key.includes("\\(") && /^[A-Z0-9].*[a-z]{2}/.test(key)));
  const literals = new Set([...text.matchAll(new RegExp(literal, "g"))].map((m) => m[1].replace(/\\\([^()]*\)/g, "%@")));
  const strings = JSON.parse(read("app/Swarm/Localizable.xcstrings")).strings;
  const tags = OTHERS.map((lang) => (lang === "zh" ? "zh-Hans" : lang));
  const count = (s) => (s.match(/%@/g) ?? []).length;
  // AppKit and UIKit take a String and never look it up.
  const plain = new RegExp(String.raw`(?:SettingsValueRow\(|MenuAction\.item\(|(?:NSMenuItem|UIAction|UIMenu|UIAlertAction|UIAlertController)\(title: |\.textPrompt\(|setAccessibilityLabel\(|(?:accessibilityLabel|placeholder|toolTip) = )${literal}(?!\.localized)`, "g");
  for (const [, key] of text.matchAll(plain)) if (/[A-Za-z]{2}/.test(key.replace(/\\\([^()]*\)/g, ""))) problems.push(`app/Swarm: ${JSON.stringify(key)} needs .localized`);
  for (const key of shown) if (!strings[key]) problems.push(`app/Swarm/Localizable.xcstrings: missing ${JSON.stringify(key)}`);
  for (const [key, entry] of Object.entries(strings)) {
    if (!literals.has(key)) problems.push(`app/Swarm/Localizable.xcstrings: nothing uses ${JSON.stringify(key)}`);
    if (entry.shouldTranslate === false) continue;
    for (const tag of tags) {
      const value = entry.localizations?.[tag]?.stringUnit?.value;
      if (!value) problems.push(`app/Swarm/Localizable.xcstrings: missing ${tag} for ${JSON.stringify(key)}`);
      else if (count(value) !== count(key)) problems.push(`app/Swarm/Localizable.xcstrings: %@ differs in ${tag} for ${JSON.stringify(key)}`);
    }
  }
  return Object.keys(strings).length;
}

const app = checkApp();

if (problems.length) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
} else console.log(`locales: ${LANGS.length} languages, ${web} web, ${hub} hub and ${app} app strings`);
