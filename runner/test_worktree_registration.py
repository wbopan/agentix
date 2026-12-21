"""A pruned worktree's admin ID can be reused by another thread."""

from pathlib import Path
import tempfile
import unittest

import worktrees


class WorktreeRegistrationTest(unittest.TestCase):
    def test_reused_registration(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        base = home / "projects" / "demo"
        old = home / "worktrees" / "old" / "demo"
        owner = home / "worktrees" / "owner" / "demo"
        base.mkdir(parents=True)
        git = worktrees.run_git
        git(base, "init", "-b", "main")
        git(base, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init")
        git(base, "worktree", "add", "-b", "old", str(old))
        (old / "local").write_text("unsaved")
        old.rename(home / "hidden")
        git(base, "worktree", "prune", "--expire", "now")
        (home / "hidden").rename(old)
        self.assertFalse(worktrees.has_mismatched_registration(old))
        git(base, "worktree", "add", "-b", "owner", str(owner))
        self.assertFalse(worktrees.has_mismatched_registration(owner))
        self.assertTrue(worktrees.has_mismatched_registration(old))

        self.assertEqual(git(old, "branch", "--show-current").stdout.strip(), "owner")
        with self.assertRaisesRegex(worktrees.WorktreeError, "not a valid worktree"):
            worktrees.ensure_worktree("old", "demo", home=home, fetch=False)
        info = worktrees.inspect_worktree(old, "old")
        self.assertFalse(info.valid)
        self.assertIsNone(info.branch)
        with self.assertRaisesRegex(worktrees.WorktreeError, "refusing to close"):
            worktrees.close_worktree_path(old, home=home, force=True, fetch_before_check=False)
        self.assertEqual((old / "local").read_text(), "unsaved")
        self.assertTrue(worktrees.ensure_worktree("owner", "demo", home=home, fetch=False)[1])
        self.assertEqual(worktrees.inspect_worktree(owner, "owner").branch, "owner")
        self.assertTrue(worktrees.inspect_worktree(base, "base").valid)
