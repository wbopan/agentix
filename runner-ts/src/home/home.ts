// Seeding a machine's home with ~/AGENTS.md, ~/PRINCIPLES.md, role skills, and a local Git Wiki.
// Port of runner/home.py + runner/wiki.py setup().

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomic } from "../env/fsx";
import { HOME } from "../env/paths";
import { type Person, type Pronoun, render } from "../text/render";
import { RESIDENT } from "./wiki";

const GUIDES: Record<string, readonly string[]> = {
  "AGENTS.md": [".claude/rules/agentix.md", ".codex/AGENTS.md", ".gemini/config/rules/agentix.md"],
  "PRINCIPLES.md": [".claude/rules/principles.md", ".gemini/config/rules/principles.md"],
};
const SKILL_DIRS = [".claude/skills", ".codex/skills", ".gemini/config/skills"] as const;
const ROLES = new Set(["orchestrate", "worker", "monitor", "swarm-maintainer"]);
const MEMORY_LINE = /MEMORY-RULES|personal-wiki|memory-maintainer/;

export function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works from both runner-ts/src/home/ and runner-ts/dist/
  for (const rel of ["../../..", "../.."]) {
    const cand = resolve(here, rel);
    if (existsSync(join(cand, "home", "AGENTS.md")) && existsSync(join(cand, "skills"))) return cand;
  }
  return resolve(here, "../../..");
}

export function personOf(user = "user", name = "the user", pronoun: Pronoun = "they", lang = ""): Partial<Person> {
  const map: Record<string, string> = { zh: "Chinese", en: "English" };
  const language = map[lang] || lang || "the user's language";
  return { id: user, name, Name: name.slice(0, 1).toUpperCase() + name.slice(1), pronoun, language };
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

export function seedWiki(root: string, person: Partial<Person>, templatesDir = join(repoRoot(), "home")): void {
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const name of RESIDENT) {
    const raw = readFileSync(join(templatesDir, "wiki", name), "utf8");
    writeAtomic(join(root, name), render(raw, person));
  }
  execFileSync("git", ["add", "--", ...RESIDENT], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=agentix", "-c", "user.email=agentix@localhost", "commit", "--quiet", "-m", "New Wiki"],
    { cwd: root },
  );
}

export function setupWiki(home: string, person?: Partial<Person>, templatesDir = join(repoRoot(), "home")): void {
  const root = join(home, "personal-wiki");
  try {
    if (lstatSync(root).isSymbolicLink()) throw new Error("Refusing to migrate a symlinked Wiki");
  } catch (e: unknown) {
    if (e instanceof Error && e.message.includes("symlinked")) throw e;
  }
  if (!existsSync(root)) {
    seedWiki(root, person ?? {}, templatesDir);
  }
}

export function installHome(
  home = HOME,
  person: Partial<Person> = personOf(),
  opts: { wikiOn?: boolean; skillsOn?: boolean; repoDir?: string; notes?: string[] } = {},
): string[] {
  const notes = opts.notes ?? [];
  const wikiOn = opts.wikiOn ?? true;
  const skillsOn = opts.skillsOn ?? true;
  const root = opts.repoDir ?? repoRoot();
  const templates = join(root, "home");
  const skillsRoot = join(root, "skills");

  for (const [name, mounts] of Object.entries(GUIDES)) {
    const own = join(home, name);
    let exists = false;
    try { lstatSync(own); exists = true; } catch { exists = false; }
    if (!exists) {
      let text = render(readFileSync(join(templates, name), "utf8"), person);
      if (!wikiOn) {
        text = text.split(/(?<=\n)/).filter((line) => !MEMORY_LINE.test(line)).join("");
      }
      writeAtomic(own, text);
    }
    for (const mount of mounts) linkIfAbsent(join(home, mount), own, notes);
  }

  const rendered = join(home, ".local", "share", "agentix", "skills");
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

  if (wikiOn) setupWiki(home, person, templates);
  return notes;
}
