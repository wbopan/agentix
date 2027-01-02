import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hasWiki,
  loadSessionResident,
  residentFiles,
  wikiApi,
  WikiConflict,
  wikiRoot,
} from "../src/home/wiki";
import { installHome, personOf, savePerson, setupWiki } from "../src/home/home";
import { render } from "../src/text/render";
import { codexSystemPrompt } from "../src/engines/codex";
import {
  defaultInstructionPaths,
  deleteInstructionRule,
  getInstructions,
  INSTRUCTIONS_MAX,
  writeInstructions,
} from "../src/home/instructions";

const temps: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-wiki-inst-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("wiki & home bootstrap", () => {
  it("seeds a real Git Wiki, pins session resident files, and serves Wiki API with conflict detection", async () => {
    const fakeHome = makeTemp();
    const state = join(fakeHome, ".local", "share", "agentix");
    mkdirSync(state, { recursive: true });

    const templates = join(fakeHome, "templates");
    mkdirSync(join(templates, "wiki"), { recursive: true });
    for (const f of ["profile.md", "preferences.md", "MEMORY.md", "recent.md"]) {
      writeFileSync(join(templates, "wiki", f), `# ${f}\nHello {{id}}\n`);
    }

    setupWiki(fakeHome, personOf("alice"), templates);
    expect(hasWiki(fakeHome)).toBe(true);

    const root = wikiRoot(fakeHome);
    // Ensure git author is set for commit in wikiApi("write")
    execFileSync("git", ["config", "user.name", "Alice"], { cwd: root });
    execFileSync("git", ["config", "user.email", "alice@example.com"], { cwd: root });

    const res = residentFiles(fakeHome, "claude");
    expect(res["profile.md"]).toContain("Hello alice");

    const pinned = loadSessionResident(fakeHome, "claude", "sess-1", state);
    expect(pinned["profile.md"]).toContain("Hello alice");

    // Mutate disk file; pinned session should still receive its pinned copy
    writeFileSync(join(root, "profile.md"), "# profile.md\nChanged\n");
    const pinnedAgain = loadSessionResident(fakeHome, "claude", "sess-1", state);
    expect(pinnedAgain["profile.md"]).toContain("Hello alice");

    const files = (await wikiApi("files", {}, new URLSearchParams(), fakeHome)) as any;
    expect(files.files.some((f: any) => f.path === "profile.md")).toBe(true);

    const status = (await wikiApi("status", {}, new URLSearchParams(), fakeHome)) as any;
    expect(status.mode).toBe("git");

    // Write succeeds, stale base hash throws WikiConflict
    const wrote = (await wikiApi(
      "write",
      { path: "topics/note.md", content: "# Note\nContent\n", if_version: "new", message: "add note" },
      new URLSearchParams(),
      fakeHome,
    )) as any;
    expect(wrote.file.path).toBe("topics/note.md");
    expect(existsSync(join(root, "topics", "note.md"))).toBe(true);

    await expect(
      wikiApi(
        "write",
        { path: "topics/note.md", content: "# Stale\n", if_version: "0000000000000000" },
        new URLSearchParams(),
        fakeHome,
      ),
    ).rejects.toThrow(WikiConflict);
  });

  it.each([".claude/rules/memory-rules.md", ".codex/rules/wiki-0-profile.md"])(
    "keeps a local file or unrelated symlink at %s and reports the conflict",
    (mount) => {
      for (const kind of ["file", "link"]) {
        const home = makeTemp();
        const path = join(home, mount);
        mkdirSync(dirname(path), { recursive: true });
        if (kind === "file") writeFileSync(path, "local rule");
        else symlinkSync("other-rule", path);
        expect(() => installHome(home)).toThrow(`Wiki rule path already in use: ${path}`);
        if (kind === "file") expect(readFileSync(path, "utf8")).toBe("local rule");
        else expect(readlinkSync(path)).toBe("other-rule");
      }
    },
  );

  it("installs standing guides into a fresh home directory", () => {
    const fakeHome = makeTemp();
    installHome(fakeHome, personOf("ada", "en"));
    expect(existsSync(join(fakeHome, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(fakeHome, "PRINCIPLES.md"))).toBe(true);
    const agents = readFileSync(join(fakeHome, "AGENTS.md"), "utf8");
    expect(agents).toContain('from="ada"');
    expect(agents).toContain("Always write step titles in English");
    expect(agents).toContain("ToolSearch");
    expect(agents).toContain("## Conversation style");
    expect(agents).toContain("Write to the user in English");
    expect(agents).toContain("one to three sentences");
    expect(agents).toContain("never truncate error stack traces");
    expect(agents).toContain("Skip unnecessary backticks");
    expect(Buffer.byteLength(agents, "utf8")).toBeLessThan(INSTRUCTIONS_MAX);
    for (const mount of [".claude/rules/agentix.md", ".codex/AGENTS.md", ".gemini/config/rules/agentix.md"]) {
      expect(readFileSync(join(fakeHome, mount), "utf8")).toBe(agents);
    }
    const skill = (name: string) => readFileSync(join(fakeHome, ".codex/skills", name, "SKILL.md"), "utf8");
    expect(skill("monitor")).toContain('cancel_scheduled(replace_key="watch")');
    expect(skill("monitor")).toContain("private=true");
    expect(skill("worker")).toContain("non-blocking `Approve` or `VALID`");
    expect(skill("worker").toLowerCase()).not.toContain("internal reports");
    expect(skill("notes-maintainer")).toContain("experience verified through real execution");
    expect(skill("notes-maintainer")).toContain("the user");
    expect(skill("orchestrate")).toContain("notes-maintainer");
    expect(skill("orchestrate")).toContain('rather than `"none"`');
    expect(skill("orchestrate")).toContain("Set `auto_attach: false`\n  for blind reviews.");
    expect(skill("orchestrate").toLowerCase()).not.toContain("internal coordination");
    expect(agents).toContain("Set `auto_attach: false` for blind reviews.");
    expect(agents.toLowerCase()).not.toContain("internal work");
    expect(readFileSync(join(fakeHome, "MEMORY-RULES.md"), "utf8")).toContain("notes-maintainer");
    for (const name of ["agentix", "orchestrate"]) expect(skill(name)).toContain("`cancel_scheduled`");
    const noRolesHome = makeTemp();
    installHome(noRolesHome, personOf("ada", "en"), { skillsOn: false });
    expect(existsSync(join(noRolesHome, ".codex/skills/notes-maintainer"))).toBe(false);
    const root = wikiRoot(fakeHome);
    for (const folder of ["people", "areas", "topics"]) expect(existsSync(join(root, folder))).toBe(true);
    expect(readFileSync(join(root, "SPEC.md"), "utf8")).toContain("proj-<name>/<slug>.md");
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain("the user");
    expect(Object.keys(residentFiles(fakeHome, "codex"))).toEqual(["profile.md", "preferences.md", "MEMORY.md", "recent.md"]);
    const blocks = codexSystemPrompt(undefined, fakeHome)!.content;
    expect(blocks.filter(b => b.text.includes("Reply to the user in English"))).toHaveLength(1);
    expect(blocks.some(b => b.text.includes("always write step titles in English") && b.text.includes("literal step titles"))).toBe(true);
    const gemini = join(fakeHome, ".gemini", "AGENTS.md");
    const geminiText = readFileSync(gemini, "utf8");
    expect(geminiText).toContain("# Antigravity on Agentix");
    expect(geminiText).not.toContain("Conversation style");
    expect(geminiText).not.toContain("Write to the user in English");
    expect(geminiText).toContain("Always write short step titles in English");
    expect(geminiText).toContain("Keep file links selective");
    expect(geminiText).toContain("<appDataDir>/mcp/<server>/<tool>.json");
    const claude = join(fakeHome, ".claude", "CLAUDE.md");
    const claudeText = readFileSync(claude, "utf8");
    expect(claudeText).toContain("# Claude Code on Agentix");
    expect(claudeText).toContain("select:TodoWrite");
    expect(claudeText).toContain("Always write short step titles in English");
    writeFileSync(gemini, "Local instructions");
    writeFileSync(claude, "Local Claude instructions");
    writeFileSync(join(root, "SPEC.md"), "Custom format");
    installHome(fakeHome);
    expect(readFileSync(gemini, "utf8")).toBe("Local instructions");
    expect(readFileSync(claude, "utf8")).toBe("Local Claude instructions");
    expect(readFileSync(join(root, "SPEC.md"), "utf8")).toBe("Custom format");
  });

  it("renders shared conversation style across all engines in every language", () => {
    for (const [lang, expectedLanguage] of [["en", "English"], ["zh", "Chinese"], ["zh-Hant", "Traditional Chinese"], ["ja", "Japanese"]] as const) {
      const fakeHome = makeTemp();
      installHome(fakeHome, personOf("ada", lang));
      const agents = readFileSync(join(fakeHome, "AGENTS.md"), "utf8");
      expect(agents).toContain("## Conversation style");
      expect(agents).toContain(`Write to the user in ${expectedLanguage}`);
      expect(agents).toContain(`Always write step titles in ${expectedLanguage}`);
      expect(Buffer.byteLength(agents, "utf8")).toBeLessThan(INSTRUCTIONS_MAX);
      for (const mount of [".claude/rules/agentix.md", ".codex/AGENTS.md", ".gemini/config/rules/agentix.md"]) {
        expect(readFileSync(join(fakeHome, mount), "utf8")).toBe(agents);
      }
      const gemini = readFileSync(join(fakeHome, ".gemini", "AGENTS.md"), "utf8");
      expect(gemini).toContain("# Antigravity on Agentix");
      expect(gemini).toContain(`Always write short step titles in ${expectedLanguage}`);
      expect(gemini).not.toContain("Conversation style");
      const codex = readFileSync(join(fakeHome, ".codex", "CODEX.md"), "utf8");
      expect(codex).toContain(`Reply to the user in ${expectedLanguage}`);
      expect(codex).toContain(`always write step titles in ${expectedLanguage}`);
      expect(codex).toContain("mcp__codex_apps__*");
      expect(codex).toContain("collaboration.spawn_agent");
      expect(codex).toContain("attached_outputs");
      expect(codex).toContain("post_widget");
      expect(codex).toContain("like a friend in chat");
      const claude = readFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "utf8");
      expect(claude).toContain("# Claude Code on Agentix");
      expect(claude).toContain(`Always write short step titles in ${expectedLanguage}`);
    }
  });
});

describe("standing instructions scanner & CRUD", () => {
  it("lists, creates, updates, and deletes instruction rules", () => {
    const fakeHome = makeTemp();
    const cfg = defaultInstructionPaths(fakeHome);
    mkdirSync(cfg.rulesDir, { recursive: true });
    writeFileSync(join(cfg.rulesDir, "style.md"), "---\ntrigger: always_on\n---\nKeep it short.\n");

    const listed = getInstructions(cfg) as { list: any[] };
    expect(listed.list.some((r) => r.target.includes("style"))).toBe(true);

    const created = writeInstructions(
      { create: true, name: "testing", text: "Write real tests." },
      cfg,
    ) as any;
    expect(created.item.target).toBe("rule:testing.md");

    const updated = writeInstructions({ text: "Write real tests always." }, cfg, "rule:testing.md") as any;
    expect(updated.text).toContain("Write real tests always.");

    const deleted = deleteInstructionRule("rule:testing.md", cfg);
    expect(deleted.deleted).toBe("rule:testing.md");
    expect(existsSync(join(cfg.rulesDir, "testing.md"))).toBe(false);
  });
});

it("updates rendered home rules on onboarding and subsequent launches without replacing custom lines", () => {
  const home = makeTemp();
  installHome(home, personOf("user", "en"));
  const path = join(home, "AGENTS.md");
  const edited = readFileSync(path, "utf8").replace("# Agentix", "# Private notes for the user");
  writeFileSync(path, edited + "\nKeep the user's English notes intact.\n");
  savePerson({ user: "user", name: "Ada", pronoun: "they", lang: "zh" }, home);
  expect(readFileSync(path, "utf8")).toContain("Write to the user in Chinese");
  expect(JSON.parse(readFileSync(join(home, ".config/agentix/person"), "utf8"))).toMatchObject({ name: "Ada", lang: "zh", lang_auto: false });
  installHome(home, personOf("user", "en"));
  for (const guide of ["AGENTS.md", "PRINCIPLES.md", "MEMORY-RULES.md", ".claude/CLAUDE.md", ".codex/CODEX.md", ".gemini/AGENTS.md"]) {
    const content = readFileSync(join(home, guide), "utf8");
    if (guide === ".claude/CLAUDE.md") expect(content).toContain("Always write short step titles in English");
    else expect(content).toContain("the user");
    expect(content).not.toMatch(/Ada|Bea/);
  }
  const text = readFileSync(path, "utf8");
  expect(text).toContain("# Private notes for the user");
  expect(text).toContain("Keep the user's English notes intact.");
  expect(text).toContain("Write to the user in English");
});

it("switches installed guides and role skills to a language chosen during setup", () => {
  const home = makeTemp();
  installHome(home, personOf("user", "en"));
  savePerson({ user: "user", name: "the user", pronoun: "they", lang: "zh-Hant", langAuto: true }, home);
  const files = ["AGENTS.md", ".codex/CODEX.md", ".gemini/AGENTS.md", ".local/share/agentix/skills/worker/SKILL.md", ".claude/skills/orchestrate/SKILL.md"];
  const skill = join(home, files[3]);
  writeFileSync(skill, readFileSync(skill, "utf8") + "\nAnswer notes in Traditional Chinese.\n");
  savePerson({ user: "user", name: "the user", pronoun: "they", lang: "de" }, home);
  for (const file of files) expect(readFileSync(join(home, file), "utf8"), file).toContain("in German");
  const text = readFileSync(skill, "utf8");
  expect(text).toContain("Answer notes in Traditional Chinese.");
  expect(text.match(/Traditional Chinese/g)).toHaveLength(1);
});

it("preserves a guide line manually restored to the default wording", () => {
  const home = makeTemp();
  installHome(home, personOf("user", "en"));
  savePerson({ user: "user", name: "Ada Smith", pronoun: "they", lang: "zh" }, home);
  const path = join(home, "AGENTS.md");
  const custom = readFileSync(path, "utf8").replace("Write to the user in Chinese", "Write to the user in English");
  expect(custom).toContain("Write to the user in English");
  writeFileSync(path, custom);
  installHome(home, personOf("user", "zh"));
  expect(readFileSync(path, "utf8")).toBe(custom);
  installHome(home, personOf("user", "en"));
  expect(readFileSync(path, "utf8")).toContain("Write to the user in English");
});

it("limits templates to deployment fields even with extra overlay values", () => {
  const fields = { id: "owner", prefix: "org:", other_tools: "mail", name: "Ada", pronoun: "she" };
  expect(render("{{prefix}}worker {{id}} {{other_tools}}", fields)).toBe("org:worker owner mail");
  for (const field of ["name", "Name", "he", "him", "his", "himself", "pronoun", "drops|drop", "unknown"]) {
    expect(() => render(`{{${field}}}`, fields)).toThrow(`unknown template field: ${field}`);
  }
});

it("migrates only exact legacy lines when the display name, sender and language change", () => {
  const home = makeTemp();
  mkdirSync(join(home, ".config/agentix"), { recursive: true });
  writeFileSync(join(home, ".config/agentix/person"), JSON.stringify({
    user: "owner", name: "Ada", pronoun: "she", lang: "en",
  }));
  const path = join(home, "AGENTS.md");
  const legacy = "- **Ordinary conversation**: help Ada directly and reply to her.";
  writeFileSync(path, legacy + "\n" + legacy + " Keep this custom rule.\n");
  installHome(home, personOf("next", "zh"));
  expect(readFileSync(path, "utf8")).toBe(
    "- **Ordinary conversation**: help the user directly and reply to them.\n" + legacy + " Keep this custom rule.\n",
  );
});

it("preserves an edit to neutral wording during a legacy install's language change", () => {
  const home = makeTemp();
  const profile = { user: "owner", name: "Grace Stone", pronoun: "she", lang: "en" } as const;
  mkdirSync(join(home, ".config/agentix"), { recursive: true });
  writeFileSync(join(home, ".config/agentix/person"), JSON.stringify(profile));
  const template = readFileSync(join(__dirname, "../../home/AGENTS.md"), "utf8");
  const edited = render(template, personOf("owner", "en")).split("\n").find(line => line.startsWith("Write to "))!;
  expect(edited).toContain("Write to the user in English");
  const path = join(home, "AGENTS.md");
  writeFileSync(path, edited + "\n- **Ordinary conversation**: help Grace Stone directly and reply to her.\n");
  installHome(home, personOf("owner", "zh"));
  expect(readFileSync(path, "utf8")).toBe(edited + "\n- **Ordinary conversation**: help the user directly and reply to them.\n");
});

it("preserves a manual display name on fresh installs across restarts and onboarding", () => {
  const home = makeTemp();
  const profile = { user: "owner", name: "Grace Stone", pronoun: "she", lang: "zh" } as const;
  installHome(home, personOf("owner", "zh"));
  savePerson(profile, home);
  const path = join(home, "AGENTS.md");
  const edited = readFileSync(path, "utf8").replace("Write to the user in Chinese", "Write to Grace Stone in Chinese");
  expect(edited).toContain("Write to Grace Stone in Chinese");
  writeFileSync(path, edited);
  installHome(home, personOf("owner", "zh"));
  expect(readFileSync(path, "utf8")).toBe(edited);
  savePerson({ ...profile, lang: "en" }, home);
  expect(readFileSync(path, "utf8")).toContain("Write to Grace Stone in Chinese");
  expect(readFileSync(path, "utf8")).toContain("Always write step titles in English");
});
