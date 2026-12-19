#!/usr/bin/env node
// Ratchets CI holds the code to (scripts/guardrails.json keeps the ceilings):
//
//   any         explicit `any` in hub/, protocol/, frontend/ and runner-ts/ TypeScript: no file may have more than its ceiling, new files none.
//   reflection  Objective-C runtime reflection in any Swift under app/ (private classes and selectors looked up by name,
//               swizzled methods): no file may have more than its ceiling, new files none.
//   lines       hub/, protocol/, frontend/ and runner-ts/ TypeScript files stay under a line limit; a file already over it may not grow.
//
//   node scripts/guardrails.mjs            check, and say where a ceiling can come down
//   node scripts/guardrails.mjs --update   write the current counts as the new ceilings (lowering is the point;
//                                          raising one needs a reason in the PR)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const baselineFile = path.join(root, "scripts", "guardrails.json");

// Any standalone `any` left once comments and string contents are gone is a type position (`: any`, `as any`,
// `[string, any]`, `A | any`, ...); `z.any()` is counted too while property accesses like `Promise.any` are not.
const ANY = /(?<!\.)\bany\b|\bz\.any\b/g;
const REFLECTION = new RegExp([
  String.raw`\bNSClassFromString\(`,
  String.raw`\bNSSelectorFromString\(`,
  String.raw`\bSelector\(\("`,
  String.raw`\bobjc_getClass\(`,
  String.raw`\bobjc_msgSend\b`,
  String.raw`\bobject_getClass\(`,
  String.raw`\bclass_getInstanceMethod\(`,
  String.raw`\bclass_getClassMethod\(`,
  String.raw`\bclass_addMethod\(`,
  String.raw`\bclass_replaceMethod\(`,
  String.raw`\bmethod_getImplementation\(`,
  String.raw`\bmethod_setImplementation\(`,
  String.raw`\bmethod_exchangeImplementations\(`,
  String.raw`\bforKey:\s*"_`,
].join("|"), "g");

const RULES = {
  any: { dirs: ["hub/src", "protocol/src", "frontend/src", "runner-ts/src"], ext: [".ts", ".tsx"], count: (text) => (strip(text, { strings: true }).match(ANY) ?? []).length },
  reflection: { dirs: ["app"], ext: [".swift"], count: (text) => (strip(text, { strings: false }).match(REFLECTION) ?? []).length },
  lines: { dirs: ["hub/src", "protocol/src", "frontend/src", "runner-ts/src"], ext: [".ts", ".tsx"], count: (text) => text.split("\n").length, limit: 1000 },
};

/** Drops `//` and block comments (so prose that mentions a pattern does not count) and, with `strings`, the contents
 *  of string and template literals. Quotes and comment markers inside strings and regex literals are respected; a
 *  quoted string or regex ends at the end of its line at the latest, so a misread can only confuse that line. */
function strip(text, { strings }) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const skipped = text.slice(i, end < 0 ? text.length : end + 2);
      out += skipped.replace(/[^\n]/g, "");
      i = end < 0 ? text.length : end + 1;
    } else if (c === "/" && /[(,=:[!&|?{};]$|^$/.test(out.trimEnd().slice(-1))) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== "\n" && (inClass || text[j] !== "/")) {
        if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        j += text[j] === "\\" ? 2 : 1;
      }
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      out += strings ? c + c : text.slice(i, j + 1);
      i = j;
    } else {
      out += c;
    }
  }
  return out;
}

function walk(dir, ext) {
  const full = path.join(root, dir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && ext.includes(path.extname(e.name)))
    .map((e) => path.relative(root, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"))
    .sort();
}

function measure() {
  const counts = {};
  for (const [name, rule] of Object.entries(RULES)) {
    counts[name] = {};
    for (const dir of rule.dirs) {
      for (const file of walk(dir, rule.ext)) {
        const n = rule.count(fs.readFileSync(path.join(root, file), "utf8"));
        if (rule.limit ? n > rule.limit : n > 0) counts[name][file] = n;
      }
    }
  }
  return counts;
}

const counts = measure();
if (process.argv.includes("--update")) {
  fs.writeFileSync(baselineFile, JSON.stringify(counts, null, 2) + "\n");
  console.log(`wrote ${path.relative(root, baselineFile)}`);
  process.exit(0);
}

const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
const failures = [];
const lower = [];
for (const [name, rule] of Object.entries(RULES)) {
  const ceilings = baseline[name] ?? {};
  for (const [file, n] of Object.entries(counts[name])) {
    const ceiling = ceilings[file] ?? (rule.limit ?? 0);
    if (n > ceiling) {
      failures.push(rule.limit
        ? `${file}: ${n} lines, over ${ceiling} (split it rather than raise the ceiling)`
        : `${file}: ${n} ${name === "any" ? "explicit any" : "reflection call(s)"}, ceiling ${ceiling}`);
    }
  }
  for (const [file, ceiling] of Object.entries(ceilings)) {
    const n = counts[name][file] ?? 0;
    if (n < ceiling) lower.push(`${name} ${file}: ${ceiling} -> ${n}`);
  }
}

if (lower.length) console.log(`Ceilings that can come down (run with --update):\n  ${lower.join("\n  ")}`);
if (failures.length) {
  console.error(`Guardrails failed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("Guardrails hold.");
