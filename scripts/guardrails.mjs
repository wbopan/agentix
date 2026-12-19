#!/usr/bin/env node
// Ratchets CI holds the code to (scripts/guardrails.json keeps the ceilings):
//
//   any         explicit `any` in hub/ and protocol/ TypeScript: no file may have more than its ceiling, new files none.
//   reflection  Objective-C runtime reflection in any Swift under app/ (private classes and selectors looked up by name,
//               swizzled methods): no file may have more than its ceiling, new files none.
//   lines       hub/ and protocol/ TypeScript files stay under a line limit; a file already over it may not grow.
//
//   node scripts/guardrails.mjs            check, and say where a ceiling can come down
//   node scripts/guardrails.mjs --update   write the current counts as the new ceilings (lowering is the point;
//                                          raising one needs a reason in the PR)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const baselineFile = path.join(root, "scripts", "guardrails.json");

const ANY = /:\s*any\b|\bas any\b|<any\b|\bany\[\]|,\s*any\s*>|\bany\s*\|/g;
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
  any: { dirs: ["hub/src", "protocol/src"], ext: [".ts"], count: (text) => (stripComments(text).match(ANY) ?? []).length },
  reflection: { dirs: ["app"], ext: [".swift"], count: (text) => (stripComments(text).match(REFLECTION) ?? []).length },
  lines: { dirs: ["hub/src", "protocol/src"], ext: [".ts"], count: (text) => text.split("\n").length, limit: 1000 },
};

/** Drops `//` line comments and block comments, so prose that mentions a pattern does not count. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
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
