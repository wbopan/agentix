#!/usr/bin/env python3
"""Unit tests for runner/worktrees.py and wt_cleanup.py."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

RUNTIME_DIR = Path(__file__).resolve().parent
for _p in (str(RUNTIME_DIR.parent / "runner"), str(RUNTIME_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import worktrees  # noqa: E402
import wt_cleanup  # noqa: E402


def _git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    if res.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed in {cwd}: {res.stderr or res.stdout}")
    return res.stdout.strip()


class WorktreeTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        (self.home / "projects").mkdir()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _make_repo(self, name: str = "sample", default_branch: str = "main") -> tuple[Path, Path]:
        origin = self.root / f"origin-{name}.git"
        subprocess.run(["git", "init", "--bare", "-b", default_branch, str(origin)], check=True, capture_output=True)

        seed = self.root / f"seed-{name}"
        subprocess.run(["git", "clone", str(origin), str(seed)], check=True, capture_output=True)
        _git(seed, "config", "user.name", "Test User")
        _git(seed, "config", "user.email", "test@example.com")
        (seed / "README.md").write_text(f"# {name}\n", encoding="utf-8")
        _git(seed, "add", "README.md")
        _git(seed, "commit", "-m", "init")
        _git(seed, "push", "-u", "origin", default_branch)

        base = self.home / "projects" / name
        subprocess.run(["git", "clone", "--filter=blob:none", str(origin), str(base)], check=True, capture_output=True)
        _git(base, "config", "user.name", "Test User")
        _git(base, "config", "user.email", "test@example.com")
        _git(base, "checkout", "--detach", f"origin/{default_branch}")
        return base, origin

    def test_wt_cleanup_removes_idle_clean_only_and_warns_stale_dirty(self) -> None:
        self._make_repo("sample")
        p_old_clean, _ = worktrees.ensure_worktree("old-clean", "sample", home=self.home)
        p_fresh_clean, _ = worktrees.ensure_worktree("fresh-clean", "sample", home=self.home)
        p_dirty_old, _ = worktrees.ensure_worktree("dirty-old", "sample", home=self.home)
        (p_dirty_old / "untracked.txt").write_text("keep me\n", encoding="utf-8")

        now_ts = 2_000_000_000.0

        def _set_age(p: Path, days_ago: float) -> None:
            ts = now_ts - days_ago * 86400
            for root, _dirs, files in os.walk(p):
                os.utime(root, (ts, ts))
                for fn in files:
                    os.utime(os.path.join(root, fn), (ts, ts))
            gd = worktrees._git_dir(p)
            if gd:
                for rel in ("HEAD", "logs/HEAD"):
                    fp = gd / rel
                    if fp.exists():
                        os.utime(fp, (ts, ts))

        _set_age(p_old_clean, 8.0)    # clean + pushed >= 7d -> remove
        _set_age(p_fresh_clean, 3.0)  # clean + pushed < 7d -> keep
        _set_age(p_dirty_old, 20.0)   # dirty >= 14d -> NEVER delete, warn in pending_attention

        report = wt_cleanup.run_cleanup(days=7.0, warn_days=14.0, home=self.home, now=now_ts)
        self.assertEqual([c["agent"] for c in report["cleaned"]], ["old-clean"])
        self.assertEqual([p["agent"] for p in report["pending_attention"]], ["dirty-old"])
        self.assertEqual([k["agent"] for k in report["kept"]], ["fresh-clean"])
        self.assertFalse(p_old_clean.exists())
        self.assertTrue(p_fresh_clean.exists())
        self.assertTrue(p_dirty_old.exists())


if __name__ == "__main__":
    unittest.main()
