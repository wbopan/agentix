"""A new machine of the public Core: `runner/home.py` gives its home the guide, the principles, the role skills and a
Wiki of the user's own. Run from a copy laid out like the export (no personal.py, no owner's runtime)."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SWARM = Path(__file__).resolve().parents[1]


class NewHomeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        core = self.tmp / "core"
        shutil.copytree(SWARM / "runner", core / "runner",
                        ignore=shutil.ignore_patterns("personal.py", "test_*", "recall*", "__pycache__"))
        shutil.copytree(SWARM / "home", core / "home")
        shutil.copytree(SWARM / "skills", core / "skills")
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.cmd = [sys.executable, str(core / "runner/home.py"), "--id", "ada", "--name", "Ada", "--pronoun", "she",
                    "--lang", "en"]
        self.env = {"PATH": os.environ["PATH"], "HOME": str(self.home), "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_CONFIG_GLOBAL": os.devnull}

    def run_home(self):
        return subprocess.run(self.cmd, env=self.env, capture_output=True, text=True, timeout=60, check=True).stdout

    def test_a_new_home_knows_the_board_its_roles_and_the_memory(self):
        self.assertEqual(self.run_home(), "")
        home = self.home
        guide = (home / "AGENTS.md").read_text()
        self.assertIn("You are an agent on Ada's Agentix board", guide)
        self.assertIn('<cited from="ada">', guide)
        self.assertIn("in English", guide)
        for path in (".codex/CODEX.md", ".gemini/AGENTS.md"):
            supplement = (home / path).read_text()
            self.assertIn("Ada in English", supplement)
            self.assertNotIn("{{", supplement)
        for mount in (".claude/rules/agentix.md", ".codex/AGENTS.md", ".gemini/config/rules/agentix.md"):
            self.assertEqual((home / mount).resolve(), (home / "AGENTS.md").resolve())
        self.assertEqual((home / ".claude/rules/principles.md").resolve(), (home / "PRINCIPLES.md").resolve())
        # Every role skill, rendered for Ada, where each engine looks for skills.
        skills = sorted(p.name for p in (SWARM / "skills").iterdir() if (p / "SKILL.md").is_file())
        self.assertIn("memory-maintainer", skills)
        for folder in (".claude/skills", ".codex/skills", ".gemini/config/skills"):
            self.assertEqual(sorted(p.name for p in (home / folder).iterdir()), skills)
        maintainer = (home / ".claude/skills/memory-maintainer/SKILL.md").read_text()
        self.assertIn('subscribe(channel="*", from="ada")', maintainer)
        self.assertIn("Every message she sends", maintainer)
        for skill in skills:
            self.assertNotIn("{{", (home / ".codex/skills" / skill / "SKILL.md").read_text())
        # A Wiki of her own, with the memory rules mounted for every engine.
        root = home / "personal-wiki"
        log = subprocess.check_output(["git", "log", "--format=%s"], cwd=root, text=True, env=self.env)
        self.assertEqual(log.strip(), "New Wiki")
        for folder in ("areas", "people", "topics"):
            self.assertTrue((root / folder).is_dir())
        for name in ("README.md", "SPEC.md"):
            page = subprocess.check_output(["git", "show", "HEAD:" + name], cwd=root, text=True, env=self.env)
            self.assertIn("Ada", page)
            self.assertNotIn("trigger: always_on", page)
        manual = (home / ".codex/skills/agentix/SKILL.md").read_text()
        self.assertIn("`everything`", manual)
        self.assertNotIn("scripts/agentix", manual)
        self.assertNotIn("references/tools.md", manual)
        self.assertIn("How Ada wants agents to work", (root / "preferences.md").read_text())
        rules = (home / "MEMORY-RULES.md").read_text()
        self.assertIn("her life or work", rules)
        self.assertNotIn("{{", rules + guide + (home / "PRINCIPLES.md").read_text())
        self.assertEqual((home / ".claude/rules/memory-rules.md").resolve(), (home / "MEMORY-RULES.md").resolve())
        self.assertEqual((home / ".codex/rules/wiki-0-profile.md").resolve(), (root / "profile.md").resolve())

    def test_running_again_keeps_what_the_user_made(self):
        (self.home / ".codex").mkdir()
        (self.home / ".codex/AGENTS.md").write_text("my codex notes\n")
        (self.home / ".codex/CODEX.md").write_text("local codex\n")
        (self.home / ".gemini").mkdir()
        (self.home / ".gemini/AGENTS.md").symlink_to(self.home / "external.md")
        self.assertIn("left %s as it is" % (self.home / ".codex/AGENTS.md"), self.run_home())
        (self.home / "AGENTS.md").write_text("edited guide\n")
        (self.home / "personal-wiki/profile.md").write_text("mine\n")
        self.run_home()
        self.assertEqual((self.home / "AGENTS.md").read_text(), "edited guide\n")
        self.assertEqual((self.home / ".codex/AGENTS.md").read_text(), "my codex notes\n")
        self.assertEqual((self.home / ".codex/CODEX.md").read_text(), "local codex\n")
        self.assertEqual((self.home / ".gemini/AGENTS.md").readlink(), self.home / "external.md")
        self.assertFalse((self.home / "external.md").exists())
        self.assertEqual((self.home / "personal-wiki/profile.md").read_text(), "mine\n")


    def test_ablations_leave_out_the_wiki_and_the_skills(self):
        self.run_home()
        self.assertTrue((self.home / ".claude/skills/worker").is_symlink())
        subprocess.run(self.cmd + ["--ablate", "noskills"], env=self.env, check=True, timeout=60)
        for folder in (".claude/skills", ".codex/skills", ".gemini/config/skills"):
            self.assertEqual(sorted(p.name for p in (self.home / folder).iterdir()), ["agentix", "memory-maintainer"])
        subprocess.run(self.cmd + ["--ablate", "nowiki,noskills"], env=self.env, check=True, timeout=60)
        for folder in (".claude/skills", ".codex/skills", ".gemini/config/skills"):
            self.assertEqual(sorted(p.name for p in (self.home / folder).iterdir()), ["agentix"])
        fresh = self.tmp / "fresh"
        fresh.mkdir()
        subprocess.run(self.cmd + ["--ablate", "nowiki"], env={**self.env, "HOME": str(fresh)}, check=True, timeout=60)
        self.assertFalse((fresh / "personal-wiki").exists())
        self.assertFalse((fresh / "MEMORY-RULES.md").exists())
        self.assertTrue((fresh / ".claude/skills/worker/SKILL.md").is_file())
        self.assertFalse((fresh / ".claude/skills/memory-maintainer").exists())
        guide = (fresh / "AGENTS.md").read_text()
        self.assertIn("PRINCIPLES.md", guide)
        self.assertNotRegex(guide, "MEMORY-RULES|personal-wiki|memory-maintainer")


if __name__ == "__main__":
    unittest.main()
