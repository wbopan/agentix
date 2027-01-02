// Seeding a machine's home with ~/AGENTS.md, ~/PRINCIPLES.md, ~/MEMORY-RULES.md, role skills, and a local Git Wiki.
// Port of runner/home.py + runner/wiki.py setup() and install_rules().

import { execFileSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readObject, writeAtomic } from "../env/fsx";
import { marketplace } from "../env/identity";
import { HOME } from "../env/paths";
import { LANGUAGES } from "@agentix/protocol";
import { overlay } from "../overlay";
import { type TemplateFields, render } from "../text/render";
import { RESIDENT, residentFiles, residentText, WikiError } from "./wiki";

const GUIDES: Record<string, readonly string[]> = {
  ".claude/CLAUDE.md": [],
  ".codex/CODEX.md": [],
  ".gemini/AGENTS.md": [],
  "AGENTS.md": [".claude/rules/agentix.md", ".codex/AGENTS.md", ".gemini/config/rules/agentix.md"],
  "PRINCIPLES.md": [".claude/rules/principles.md", ".gemini/config/rules/principles.md"],
};
const RULES = "MEMORY-RULES.md";
const SKILL_DIRS = [".claude/skills", ".codex/skills", ".gemini/config/skills"] as const;
const ROLES = new Set(["everything", "onboarding", "orchestrate", "worker", "monitor", "swarm-maintainer", "notes-maintainer"]);
const MEMORY_LINE = /MEMORY-RULES|personal-wiki|memory-maintainer/;

export function repoRoot(): string {
  const fromEnv = (process.env.AGENTIX_REPO_ROOT || "").trim();
  if (fromEnv && existsSync(join(fromEnv, "home", "AGENTS.md")) && existsSync(join(fromEnv, "skills"))) return fromEnv;
  const here = dirname(fileURLToPath(import.meta.url));
  // Works from both runner-ts/src/home/ and runner-ts/dist/
  for (const rel of ["../../..", "../.."]) {
    const cand = resolve(here, rel);
    if (existsSync(join(cand, "home", "AGENTS.md")) && existsSync(join(cand, "skills"))) return cand;
  }
  return resolve(here, "../../..");
}

export function personOf(user = "user", lang = ""): TemplateFields {
  const language = (LANGUAGES as Record<string, { name: string } | undefined>)[lang]?.name || lang || "the user's language";
  return { id: user, language };
}

function defaultPerson(person?: TemplateFields): TemplateFields {
  if (person && Object.keys(person).length > 0) return person;
  if (overlay.person && Object.keys(overlay.person).length > 0) return overlay.person;
  return {};
}

function linkIfAbsent(path: string, target: string, notes: string[]): void {
  try {
    const ls = lstatSync(path);
    if (ls.isSymbolicLink() && readlinkSync(path) === target) return;
    notes.push(`left ${path} as it is`);
    return;
  } catch { /* absent */ }
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

function linkWikiRule(path: string, target: string): void {
  if (isLink(path) && readlinkSync(path) === target) return;
  if (lexists(path)) throw new WikiError(`Wiki rule path already in use: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

function lexists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

function isDir(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

function withWikiLock<T>(home: string, fn: () => T): T {
  const cacheDir = join(home, ".cache");
  mkdirSync(cacheDir, { recursive: true });
  const lockFile = join(cacheDir, "personal-wiki.lock");
  // Touch lock file for parity with Python's fcntl.flock file path.
  try { const fd = openSync(lockFile, "a"); closeSync(fd); } catch { /* best effort */ }
  const lockDir = `${lockFile}.d`;
  const pidFile = join(lockDir, "pid");
  const deadline = Date.now() + 30_000;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir);
      writeFileSync(pidFile, `${process.pid}\n`);
      acquired = true;
      break;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      // Clear stale lock if holder PID is no longer alive.
      try {
        const owner = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(owner) && owner > 0) {
          try { process.kill(owner, 0); } catch (ke) {
            if ((ke as NodeJS.ErrnoException)?.code === "ESRCH") {
              rmSync(lockDir, { recursive: true, force: true });
              continue;
            }
          }
        }
      } catch { /* retry */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  if (!acquired) throw new WikiError("Timed out waiting for personal-wiki lock");
  try {
    return fn();
  } finally {
    try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["--literal-pathspecs", "-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
}

export function seedWiki(root: string, person: TemplateFields, templatesDir = join(repoRoot(), "home")): void {
  mkdirSync(root, { recursive: true });
  gitSync(root, "init", "--quiet");
  for (const folder of ["people", "areas", "topics"]) mkdirSync(join(root, folder), { recursive: true });
  const guides = ["README.md", "SPEC.md"].filter(name => existsSync(join(templatesDir, "wiki", name)));
  const pages = [...RESIDENT, ...guides];
  for (const name of pages) {
    const raw = readFileSync(join(templatesDir, "wiki", name), "utf8");
    writeAtomic(join(root, name), render(raw, person));
  }
  gitSync(root, "add", "--", ...pages);
  gitSync(root, "-c", "user.name=agentix", "-c", "user.email=agentix@localhost", "commit", "--quiet", "-m", "New Wiki");
}

export function installRules(home: string, person?: TemplateFields, templatesDir = join(repoRoot(), "home")): void {
  const rules = join(home, RULES);
  if (!lexists(rules)) {
    const tpl = join(templatesDir, RULES);
    if (existsSync(tpl)) {
      const text = render(readFileSync(tpl, "utf8"), defaultPerson(person));
      writeAtomic(rules, text);
    }
  }
  if (!lexists(rules)) return;
  const mounts = [
    `.gemini/config/plugins/${marketplace()}-agentix/rules/${RULES}`,
    ".codex/rules/memory-rules.md",
    ".claude/rules/memory-rules.md",
  ];
  for (const mount of mounts) linkWikiRule(join(home, mount), rules);
}

export interface SetupWikiOptions {
  origin?: string;
  cold?: boolean;
  person?: TemplateFields;
  templatesDir?: string;
}

export function setupWiki(
  home: string,
  personOrOpts?: TemplateFields | SetupWikiOptions,
  templatesDirArg?: string,
): void {
  let origin = overlay.wikiOrigin || "";
  let cold = false;
  let person: TemplateFields | undefined;
  let templatesDir = templatesDirArg ?? join(repoRoot(), "home");

  if (personOrOpts && ("origin" in personOrOpts || "cold" in personOrOpts || "templatesDir" in personOrOpts || "person" in personOrOpts)) {
    const o = personOrOpts as SetupWikiOptions;
    if (o.origin !== undefined) origin = o.origin;
    cold = Boolean(o.cold);
    person = o.person;
    if (o.templatesDir) templatesDir = o.templatesDir;
  } else if (personOrOpts) {
    person = personOrOpts as TemplateFields;
  }

  const root = join(home, "personal-wiki");
  withWikiLock(home, () => {
    if (isLink(root)) throw new WikiError("Refusing to migrate a symlinked Wiki");
    if (!origin && !lexists(root)) {
      seedWiki(root, defaultPerson(person), templatesDir);
    }
    if (!isDir(join(root, ".git"))) {
      if (!cold || !origin) {
        throw new WikiError("Switching to the Git Wiki requires a cold start after disabling legacy hooks");
      }
      if (existsSync(root)) {
        const st = statSync(root);
        if (!st.isDirectory() || (st.mode & 0o222) !== 0) {
          throw new WikiError("Refusing to replace an unmanaged writable Wiki");
        }
      }
      const tmp = mkdtempSync(join(home, ".wiki-"));
      try {
        gitSync(tmp, "clone", "--quiet", "--", origin, "checkout");
        const checkout = join(tmp, "checkout");
        for (const name of RESIDENT) {
          const source = join(checkout, name);
          if (isLink(source) || (name !== "recent.md" && !isFile(source))) {
            throw new WikiError(`Missing or invalid Wiki file: ${name}`);
          }
          const content = existsSync(source) ? readFileSync(source, "utf8") : "# Recent changes\n";
          const updated = residentText(content);
          if (updated !== content) writeAtomic(source, updated);
        }
        if (existsSync(root)) {
          const backup = join(home, ".personal-wiki-mirror-backup");
          if (lexists(backup)) throw new WikiError("Wiki mirror backup already exists");
          renameSync(root, backup);
        }
        renameSync(checkout, root);
      } finally {
        try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    if (origin) {
      const actual = gitSync(root, "remote", "get-url", "origin").trim().replace(/\.git$/, "");
      if (actual !== origin.replace(/\.git$/, "")) {
        throw new WikiError("Unexpected Wiki origin");
      }
    }
    try {
      accessSync(root, constants.W_OK);
    } catch {
      throw new WikiError("Wiki is read-only");
    }
    // Verify all sources and the visibility policy before completing setup.
    residentFiles(home, "claude");
    for (let index = 0; index < RESIDENT.length; index++) {
      const name = RESIDENT[index];
      linkWikiRule(join(home, ".codex", "rules", `wiki-${index}-${name}`), join(root, name));
    }
    installRules(home, person, templatesDir);
  });
}

const identityFile = (home: string) => join(home, ".config", "agentix", "person");

// Reconstruct a lookup key for guides installed before neutral wording. Apply these
// substitutions to the repository template only, never to text from a user's file.
function legacyGuideLine(line: string, saved: Record<string, unknown>): string {
  const name = typeof saved.name === "string" ? saved.name : "the user";
  const subject = saved.pronoun === "he" || saved.pronoun === "she" ? saved.pronoun : "they";
  const object = subject === "he" ? "him" : subject === "she" ? "her" : "them";
  const possessive = subject === "he" ? "his" : subject === "she" ? "her" : "their";
  return line
    .replace("they explicitly clear", `${subject} explicitly clears`)
    .replace("people they know", `people ${subject} knows`)
    .replace("When they say", `When ${subject} says`)
    .replace("who they are", `who ${subject} is`)
    .replace(/\bthey (?=did not state|can make)/g, subject + " ")
    .replace(/(reply to|asking) them\b/g, `$1 ${object}`)
    .replace(/\btheir (?=message|submitted|intent|words)/g, possessive + " ")
    .replace(/\bthe user\b/g, () => name);
}

const renderedSkills = (home: string) => join(home, ".local", "share", "agentix", "skills");

// A generated guide or skill can also contain handwritten rules. Only replace whole lines
// matching a known rendering, never arbitrary occurrences of a name or pronoun.
function refreshRendered(home: string, root: string, next: TemplateFields): void {
  // The launcher rewrites the profile on every start. Keep the installed guide
  // format separately so a manual edit matching the other format stays intact.
  const marker = join(home, ".local", "share", "agentix", "neutral-guides");
  const migrating = !existsSync(marker);
  const saved = readObject(identityFile(home));
  const previous = personOf(
    typeof saved.user === "string" ? saved.user : undefined,
    typeof saved.lang === "string" ? saved.lang : "en",
  );
  const skills = renderedSkills(home);
  const files = [...Object.keys(GUIDES), RULES].map((name) => [join(root, "home", name), join(home, name)]);
  for (const name of existsSync(skills) ? readdirSync(skills) : []) {
    files.push([join(root, "skills", name, "SKILL.md"), join(skills, name, "SKILL.md")]);
  }
  for (const [template, file] of files) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || !existsSync(template)) continue;
    const replacements = new Map<string, string>();
    for (const line of readFileSync(template, "utf8").split("\n")) {
      const old = render(line, previous);
      const updated = render(line, next);
      replacements.set(migrating ? legacyGuideLine(old, saved) : old, updated);
    }
    const text = readFileSync(file, "utf8");
    const updated = text.replace(/[^\r\n]+/g, line => replacements.get(line) ?? line);
    if (text !== updated) writeAtomic(file, updated, stat.mode & 0o777);
  }
  if (migrating) writeAtomic(marker, "1\n", 0o600);
}

export function savePerson(identity: { user: string; name: string; pronoun: "he" | "she" | "they"; lang: string; langAuto?: boolean }, home = HOME): void {
  refreshRendered(home, repoRoot(), personOf(identity.user, identity.lang));
  const { langAuto = false, ...saved } = identity;
  writeAtomic(identityFile(home), JSON.stringify({ ...readObject(identityFile(home)), ...saved, lang_auto: langAuto }) + "\n", 0o600);
}

export function installHome(
  home = HOME,
  person: TemplateFields = personOf(),
  opts: { wikiOn?: boolean; skillsOn?: boolean; repoDir?: string; notes?: string[] } = {},
): string[] {
  const notes = opts.notes ?? [];
  const wikiOn = opts.wikiOn ?? true;
  const skillsOn = opts.skillsOn ?? true;
  const root = opts.repoDir ?? repoRoot();
  const templates = join(root, "home");
  const skillsRoot = join(root, "skills");
  refreshRendered(home, root, person);

  for (const [name, mounts] of Object.entries(GUIDES)) {
    const own = join(home, name);
    if (!lexists(own)) {
      let text = render(readFileSync(join(templates, name), "utf8"), person);
      if (!wikiOn) {
        text = text.split(/(?<=\n)/).filter((line) => !MEMORY_LINE.test(line)).join("");
      }
      writeAtomic(own, text);
    }
    for (const mount of mounts) linkIfAbsent(join(home, mount), own, notes);
  }

  const rendered = renderedSkills(home);
  if (existsSync(skillsRoot)) {
    const skillNames = readdirSync(skillsRoot).sort();
    for (const skillName of skillNames) {
      const skillDir = join(skillsRoot, skillName);
      if (!existsSync(join(skillDir, "SKILL.md"))) continue;
      const isRole = ROLES.has(skillName);
      if ((isRole && !skillsOn) || (!wikiOn && skillName === "memory-maintainer")) {
        for (const folder of SKILL_DIRS) {
          const mount = join(home, folder, skillName);
          try {
            if (lstatSync(mount).isSymbolicLink() && readlinkSync(mount) === join(rendered, skillName)) {
              unlinkSync(mount);
            }
          } catch { /* ignore */ }
        }
        continue;
      }
      const out = join(rendered, skillName);
      if (existsSync(out)) rmSync(out, { recursive: true, force: true });
      mkdirSync(rendered, { recursive: true });
      cpSync(skillDir, out, {
        recursive: true,
        filter: (src) => !src.includes("__pycache__"),
      });
      const outSkill = join(out, "SKILL.md");
      writeAtomic(outSkill, render(readFileSync(outSkill, "utf8"), person));
      for (const folder of SKILL_DIRS) linkIfAbsent(join(home, folder, skillName), out, notes);
    }
  }

  if (wikiOn) setupWiki(home, { person, templatesDir: templates });
  return notes;
}
