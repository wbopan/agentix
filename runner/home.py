"""What a new machine's home gets so its agents know the board, their roles and the shared memory: the guide
(~/AGENTS.md), the working principles (~/PRINCIPLES.md), the role skills, and a Wiki of the user's own
(runner/wiki.py). All of it is written in home/ and skills/ as templates and rendered here for the
person the board works for (runner/render.py).

    python3 runner/home.py --id ada --name Ada --pronoun she --lang English

The guide and the principles are seeded once: after that they are the user's to edit, and running this again only
re-links them. The skills are rendered again on every run (into ~/.local/share/agentix/skills) so a new version of
the Core brings new skills. Nothing that is already there and not ours is replaced. Standard library only.
"""

import argparse
import os
import re
import shutil
from pathlib import Path

import render
import wiki

SWARM = Path(__file__).resolve().parents[1]
TEMPLATES = SWARM / "home"
SKILLS = SWARM / "skills"

# Where each engine reads standing instructions and skills (Codex reads ~/PRINCIPLES.md itself: codex_engine.py).
GUIDES = {
    ".codex/CODEX.md": (),
    ".gemini/AGENTS.md": (),
    "AGENTS.md": (".claude/rules/agentix.md", ".codex/AGENTS.md", ".gemini/config/rules/agentix.md"),
    "PRINCIPLES.md": (".claude/rules/principles.md", ".gemini/config/rules/principles.md"),
}
SKILL_DIRS = (".claude/skills", ".codex/skills", ".gemini/config/skills")
# The roles `noskills` takes away. The memory maintainer belongs to the Wiki (`nowiki`), and the agentix skill is the
# board's own manual, so each ablation changes one thing.
ROLES = ("everything", "orchestrate", "worker", "monitor", "swarm-maintainer")
MEMORY_LINE = re.compile(r"MEMORY-RULES|personal-wiki|memory-maintainer")


def person_of(user="user", name="the user", pronoun="they", lang=""):
    language = {"zh": "Chinese", "en": "English"}.get(lang, lang) or "the user's language"
    return {"id": user, "name": name, "Name": name[:1].upper() + name[1:], "pronoun": pronoun, "language": language}


def link(path, target, notes):
    """Point path at target unless something else already lives there."""
    if path.is_symlink() and path.readlink() == target:
        return
    if os.path.lexists(path):
        notes.append("left %s as it is" % path)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to(target)


def install(home, person, notes=None, wiki_on=True, skills_on=True):
    """wiki_on and skills_on are the paper's `nowiki` and `noskills` ablations (`agentix up --ablate`). Without the Wiki
    nothing mentions it (guide lines, the maintainer skill), but agents may keep notes in ordinary files as always."""
    notes = [] if notes is None else notes
    for name, mounts in GUIDES.items():
        own = home / name
        if not os.path.lexists(own):
            text = render.render((TEMPLATES / name).read_text(encoding="utf8"), person)
            if not wiki_on:  # the guide says nothing of a memory that is not there
                text = "".join(line for line in text.splitlines(keepends=True) if not MEMORY_LINE.search(line))
            wiki.atomic_text(own, text)
        for mount in mounts:
            link(home / mount, own, notes)
    rendered = home / ".local/share/agentix/skills"
    for skill in sorted(p for p in SKILLS.iterdir() if (p / "SKILL.md").is_file()):
        role = skill.name in ROLES
        if (role and not skills_on) or (not wiki_on and skill.name == "memory-maintainer"):
            for folder in SKILL_DIRS:
                mount = home / folder / skill.name
                if mount.is_symlink() and mount.readlink() == rendered / skill.name:
                    mount.unlink()
            continue
        out = rendered / skill.name
        if out.exists():
            shutil.rmtree(out)
        shutil.copytree(skill, out, ignore=shutil.ignore_patterns("__pycache__"))
        out_skill = out / "SKILL.md"
        out_skill.write_text(render.render(out_skill.read_text(encoding="utf8"), person), encoding="utf8")
        for folder in SKILL_DIRS:
            link(home / folder / skill.name, out, notes)
    if wiki_on:
        wiki.setup(home, "", False, person)
    return notes


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--id", default="user", help="the board id of the person agents work for")
    parser.add_argument("--name", default="the user")
    parser.add_argument("--pronoun", default="they", choices=sorted(render.PRONOUNS))
    parser.add_argument("--lang", default="", help="the language replies are written in (zh, en or a name)")
    parser.add_argument("--ablate", default="", help="the paper's ablations: nowiki, noskills (comma-separated)")
    args = parser.parse_args()
    off = set(filter(None, args.ablate.split(",")))
    for note in install(Path.home(), person_of(args.id, args.name, args.pronoun, args.lang),
                        wiki_on="nowiki" not in off, skills_on="noskills" not in off):
        print(note)
